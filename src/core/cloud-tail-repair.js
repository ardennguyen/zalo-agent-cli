/**
 * The one-time repair of files fetched from zCloud by an engine before 4.1.0: it ran the cipher over the short last
 * block too, which Zalo leaves plain (../zalo/zcloud-e2ee.js `openBlocks`), so a file whose size is no multiple of 4096
 * was saved with its last bytes scrambled. The same step once more undoes it.
 *
 * - **Proof or nothing.** Which stored file came from zCloud is not written anywhere, and one from Zalo's file servers
 *   must stay as it is. So a file is changed only when its MD5 is not the one zCloud's index has for it, and the MD5 of
 *   the repaired bytes is.
 * - **Offline**, in the daemon that holds the account's database, a slice at a time with a rest between two, with async
 *   reads and writes. The repaired copy is made beside the file while everything else goes on; only the last look and
 *   the rename wait for their turn among the purges (./keystore/media-seal.js `copyWithNewEnd`).
 * - **Each file is read once.** A message whose files were proven right, repaired or proven to be something else is
 *   remembered (`cloud_tails_settled`), so another pass asks the database about the rest and reads no file again.
 *
 * When it is over. A pass goes over all stored files, newest first. What it could not settle waits for the one thing that
 * can change it, and only that brings another pass:
 *
 * - the stored cloud key does not open the item: another key is stored. Without an end, for it costs nothing;
 * - the item has no checksum, or the index does not list the file: the index was read to its end after the repair began.
 *   That holds once: a file an old engine fetched from zCloud was listed there, so a whole index without it proves nothing
 *   later either;
 * - the file is not there, and nothing shows that its media root is the real one (a drive not mounted): the root or one
 *   of its files is back. Without an end: a few looks each time. The root is the real one when it has its index
 *   (./media-store.js `mediaRootThere`) and the pass finds an older file in it: a download while the drive is away writes
 *   an index and new files into the empty mount point;
 * - the file is not there though its root is the real one: looked for once a day, and given up {@link LOST_MS} after the
 *   first pass that missed it;
 * - it could not be read or written: once a day, {@link MOST_FAILED} passes at most.
 *
 * No room on the disk, a stop and a database or keystore that does not answer end no pass: it goes on where it was. What the
 * database did not answer says nothing about a file, so it never counts as one that could not be written.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import {
    ALGO_BLOCK,
    BLOCK_SIZE,
    CloudKeyError,
    importCloudPrivateKey,
    unscrambleLastBlock,
    unwrapCloudKey,
} from "../zalo/zcloud-e2ee.js";
import { loadCloudKey } from "./cloud-key-store.js";
import { getAccountDir } from "./credentials.js";
import * as cacheDb from "./db.js";
import { KeystoreError } from "./keystore/container.js";
import { scopeOfDir } from "./keystore/keyring.js";
import { copyWithNewEnd, dropRepairCopy, mediaFileState, openMediaAsync } from "./keystore/media-seal.js";
import { working } from "./loop-work.js";
import { extrasFinder } from "./media-purge.js";
import { mediaRootThere } from "./media-store.js";
import { isHdCopy } from "./photo-copies.js";
import { checkDiskRoom } from "./storage-quota.js";
import { cloudEncryptInfo, lookupCloudBackup, messageZKey } from "./sync-v2/zcloud.js";

/** Set once it is over. */
export const TAILS_DONE = "cloudTailsRepaired";
/** Where it stands ({@link freshState}). */
export const TAILS_AT = "cloudTailsAt";
/** When the local zCloud index was last read to its end (./cloud-proof.js). */
const INDEX_AT = "cloudIndexAt";
const PAGE = 50;
/** Messages looked up in one go. */
const LOOK_UP = 10;
/** Missing files remembered of a root, to tell that it is back. */
const SAMPLES = 5;
/** Passes with a file that cannot be read or written after which it is left at that. */
const MOST_FAILED = 3;
/** Tries of one file that changes or goes while it is worked on. */
const TRIES = 3;
const DAY_MS = 86_400_000;
/** How long a file that is missing in its real root is looked for. */
export const LOST_MS = 7 * DAY_MS;
/** How often the place in a pass and the messages done with are written down, besides at a stop and after a repair. */
const SETTLE_MS = 10_000;
/** The MD5 of the file before it was encrypted. */
const MD5 = /^[0-9a-f]{32}$/;

const noneOpen = () => ({ keyClosed: 0, noChecksum: 0, notListed: 0, away: 0, lost: 0, failed: 0 });
/**
 * `below`, `running`: the pass under way; `settled`: files, over all passes; `open`: files of the last pass, or of this
 * one so far; `since`: when the first pass began; `key`, `indexAt`: what the pass had; `roots`: of the files
 * `away`, by folder: some of them (`files`), how many were missed beside an index while no older file was found yet
 * (`unproven`), and without an index (`bare`); `told`: by message not done with, how many of its files put right are
 * counted in `settled` already; `copy`: the file a copy is being made of.
 */
const freshState = (now) => ({
    below: null,
    running: false,
    since: now,
    passAt: null,
    key: null,
    indexAt: 0,
    settled: { repaired: 0, right: 0, noMatch: 0 },
    open: noneOpen(),
    roots: {},
    told: {},
    lostSince: null,
    failedPasses: 0,
    copy: null,
});

function readState(db, now) {
    try {
        return { ...freshState(now), ...JSON.parse(db.getSyncState(TAILS_AT) ?? "{}") };
    } catch {
        return freshState(now);
    }
}

const indexWalkedAt = (db) => Number(db.getSyncState(INDEX_AT)) || 0;

/** The media root a stored file lies under. */
const rootOf = (file) => dirname(dirname(file));

/** Whether a root whose files were away may be back. */
const isBack = ({ files, bare }) => files.some((f) => existsSync(f)) || (bare > 0 && mediaRootThere(files[0]));

/** Whether a pass could say anything new. What {@link isOver} has given up brings none. */
function passIsDue(state, { db, keyMark, now }) {
    if (state.running || state.passAt === null) return true;
    const { open } = state;
    return (
        (open.keyClosed > 0 && keyMark !== state.key) ||
        (open.noChecksum + open.notListed > 0 && state.indexAt <= state.since && indexWalkedAt(db) > state.since) ||
        Object.values(state.roots).some(isBack) ||
        (now - state.passAt >= DAY_MS &&
            ((open.lost > 0 && state.passAt - state.lostSince < LOST_MS) ||
                (open.failed > 0 && state.failedPasses < MOST_FAILED)))
    );
}

/** Whether nothing of a finished pass can still change ({@link passIsDue}; the top of this file). */
function isOver(state, now) {
    const { open } = state;
    return (
        !open.keyClosed &&
        !open.away &&
        (!(open.noChecksum + open.notListed) || state.indexAt > state.since) &&
        (!open.lost || now - state.lostSince >= LOST_MS) &&
        (!open.failed || state.failedPasses >= MOST_FAILED)
    );
}

/**
 * Look at one stored file against its zCloud item.
 *
 * @returns {Promise<"right"|"noMatch"|"noChecksum"|"keyClosed"|"noRoom"|"stopped"|null|{from: number, end: Buffer,
 *   md5: string}>} null: it cannot have the damage; the object: what puts it right
 */
async function examine({ file, scope, item, encryptKey, privateKey, hasRoom, step, stopped }) {
    // A file still unsealed is from 2.x, which had no zCloud source.
    if (mediaFileState(file) !== "sealed") return null;
    const media = await openMediaAsync(file, scope);
    try {
        const from = media.size - (media.size % BLOCK_SIZE);
        if (from === media.size) return null;
        const md5 = String(item.checksum ?? "").toLowerCase();
        if (!MD5.test(md5)) return "noChecksum";
        let key;
        try {
            key = unwrapCloudKey(encryptKey, privateKey);
        } catch (e) {
            if (e instanceof CloudKeyError) return "keyClosed"; // another key than the one stored here
            throw e;
        }
        if (!hasRoom(media.size)) return "noRoom";
        const hash = createHash("md5");
        for (let i = 0; i < media.chunks - 1; i++) {
            hash.update(await media.chunk(i));
            await step();
            if (stopped()) return "stopped";
        }
        // A chunk is a whole number of blocks: the short block lies in the last one.
        const tail = await media.chunk(media.chunks - 1);
        const cut = tail.length - (media.size - from);
        hash.update(tail.subarray(0, cut));
        const last = tail.subarray(cut);
        if (hash.copy().update(last).digest("hex") === md5) return "right";
        const end = unscrambleLastBlock(key, last);
        return hash.update(end).digest("hex") === md5 ? { from, end, md5 } : "noMatch";
    } finally {
        await media.close();
    }
}

/**
 * One pass over the account's stored files, or the rest of one that was cut short.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {import("node:crypto").KeyObject} args.privateKey - the account's cloud key
 * @param {string} [args.keyMark] - tells this key from another one
 * @param {(fn: () => Promise<any>) => Promise<any>} [args.exclusive] - runs the swap of a file apart from the purges
 * @param {() => boolean} [args.stopped]
 * @param {() => Promise<void>} [args.pause] - between two slices
 * @param {number} [args.sliceMs]
 * @param {object} [args.db]
 * @param {typeof checkDiskRoom} [args.room]
 * @param {() => number} [args.now]
 * @returns {Promise<{finished: boolean, over: boolean, noRoom: boolean, settled: object, open: object}>} `finished`: the
 *   pass reached its end; `over`: there is nothing more to do, ever; `noRoom`: it waits for room on the disk
 * @throws {Error} when the database or the keystore does not answer: the pass goes on later
 */
export async function repairCloudTails({
    ownId,
    privateKey,
    keyMark = "",
    exclusive = (fn) => fn(),
    stopped = () => false,
    pause = () => new Promise((r) => setImmediate(r)),
    sliceMs = 10,
    db = cacheDb,
    room = checkDiskRoom,
    now = Date.now,
}) {
    const scope = scopeOfDir(getAccountDir(String(ownId)));
    const extrasOf = extrasFinder(ownId, pause);
    const state = readState(db, now());
    // What a process that died in the middle of a copy left.
    if (state.copy) dropRepairCopy(state.copy);
    if (!state.running) {
        Object.assign(state, { running: true, below: null, open: noneOpen(), roots: {} });
        Object.assign(state, { key: keyMark, indexAt: indexWalkedAt(db) });
    }
    /** Messages done with since the last save. */
    let done = [];
    let savedAt = performance.now();
    const save = (more = {}) => {
        db.runInTransaction(() => {
            db.settleTails(done);
            db.setSyncState(TAILS_AT, JSON.stringify({ ...state, ...more }));
        });
        done = [];
        savedAt = performance.now();
    };
    state.copy = null;
    save();

    let sliceStart = performance.now();
    const step = async () => {
        if (performance.now() - sliceStart < sliceMs) return;
        await pause();
        sliceStart = performance.now();
    };

    /** Errors of the database, not of the file being worked on. */
    const ofDatabase = new WeakSet();
    const ask = (fn) => {
        try {
            return fn();
        } catch (e) {
            ofDatabase.add(e);
            throw e;
        }
    };

    /** The row still has its file: nobody cleaned, replaced or deleted it meanwhile. */
    const stillHeld = ({ msgId, localPath }) => {
        const row = ask(() => db.getMessageById(msgId));
        return row?.localPath === localPath && !row.mediaPrunedAt;
    };

    const rewrite = async (file, row, change, keep) => {
        state.copy = file;
        ask(keep);
        const copy = await copyWithNewEnd(file, scope, change, { step, stopped });
        if (!copy) return "stopped";
        try {
            // Runs to its end without a pause: a purge, a clean-up and a rekey of this process come before it or after.
            return await exclusive(async () => (stopped() ? "stopped" : stillHeld(row) ? copy.commit() : "changed"));
        } finally {
            copy.discard();
            state.copy = null;
        }
    };

    /** What became of one file: a field of the counts, null for one that is no candidate, or what ends the pass. */
    const treat = async (file, { row, item, encryptKey }, keep) => {
        const hasRoom = (size) =>
            room(ownId, { mediaRoot: rootOf(file), addedBytes: size, usedBytes: 0 }).reason !== "disk";
        for (let i = 0; i < TRIES; i++) {
            try {
                if (!stillHeld(row)) return null;
                if (mediaFileState(file) === "absent") {
                    return file === row.localPath ? "away" : null;
                }
                const found = await examine({ file, scope, item, encryptKey, privateKey, hasRoom, step, stopped });
                if (found === null || typeof found === "string") return found;
                const r = await rewrite(file, row, found, keep);
                if (r === "replaced") return "repaired";
                if (r === "stopped") return r;
            } catch (e) {
                if (e instanceof KeystoreError || ofDatabase.has(e)) throw e;
                if (e.code === "ENOSPC") return "noRoom";
                // Gone meanwhile (looked at again), or not readable or writable.
            }
        }
        return "failed";
    };

    /** Count the files put right of a message that is looked at again: the next time they are found right. */
    const tell = (msgId, results) => {
        const put = results.filter((what) => what === "repaired").length;
        if (!put) return;
        state.settled.repaired += put;
        state.told[msgId] = (state.told[msgId] ?? 0) + put;
    };

    /** Count a missing file to its root. */
    const noteAway = (file) => {
        const root = (state.roots[rootOf(file)] ??= { files: [], unproven: 0, bare: 0 });
        if (root.files.length < SAMPLES) root.files.push(file);
        root[mediaRootThere(file) ? "unproven" : "bare"]++;
    };

    /** A file that is there proves its root for the newer ones missed in it: those are lost, not away. */
    const proveRoot = (file) => {
        const root = state.roots[rootOf(file)];
        if (!root?.unproven || !existsSync(file)) return;
        state.open.away -= root.unproven;
        state.open.lost += root.unproven;
        root.unproven = 0;
        if (!root.bare) delete state.roots[rootOf(file)];
    };

    /** The zCloud item a row's file may have come from, when it is of the kind that was opened wrongly. */
    const itemOf = ({ msgId }) => {
        const row = db.getMessageById(msgId);
        // My Cloud is not encrypted.
        if (!row?.localPath || String(row.threadId) === String(ownId)) return null;
        const { found, item } = lookupCloudBackup(row.msgId, messageZKey(row, ownId));
        if (!found) return "notListed";
        const info = cloudEncryptInfo(item);
        if (!info?.encryptKey || String(info.algoVersion) !== ALGO_BLOCK) return null;
        return { row, item, encryptKey: String(info.encryptKey) };
    };

    /**
     * @param {Array<object>} rows
     * @param {{open: object, roots: object}|null} [before] - for the rows without a date: they have no place in the
     *   pass, so one cut short among them counts them all anew, from these
     * @returns {Promise<"stopped"|"noRoom"|null>} what cut it short
     */
    const page = async (rows, before = null) => {
        const keep = () => save(before ?? {});
        let items = [];
        for (const [i, r] of rows.entries()) {
            if (i % LOOK_UP === 0) {
                const some = rows.slice(i, i + LOOK_UP);
                items = db.readTogether(() => {
                    const settled = db.settledTails(some.map((x) => x.msgId));
                    return some.map((x) => (settled.has(String(x.msgId)) ? null : itemOf(x)));
                });
            }
            const c = items[i % LOOK_UP];
            proveRoot(r.localPath);
            let repaired = false;
            if (c === "notListed") state.open.notListed++;
            else if (c) {
                const files = [c.row.localPath, ...(await extrasOf(c.row)).filter((f) => !isHdCopy(f))];
                const results = [];
                for (const file of files) {
                    const what = await treat(file, c, keep);
                    if (what === "stopped" || what === "noRoom") {
                        tell(r.msgId, results);
                        keep();
                        return what;
                    }
                    if (what !== null) results.push(what);
                }
                repaired = results.includes("repaired");
                // A message with a file still open is looked at again as a whole, and counted then.
                const open = results.filter((what) => what in state.open);
                if (open.length) {
                    for (const what of open) state.open[what]++;
                    if (open.includes("away")) noteAway(c.row.localPath);
                    tell(r.msgId, results);
                } else if (results.length) {
                    for (const what of results) state.settled[what]++;
                    const right = results.filter((what) => what === "right").length;
                    state.settled.right -= Math.min(right, state.told[r.msgId] ?? 0);
                    delete state.told[r.msgId];
                    done.push(r.msgId);
                }
            }
            if (!before) state.below = { timestamp: r.timestamp, r: r.r };
            if (repaired || performance.now() - savedAt > SETTLE_MS) keep();
            await step();
            if (stopped()) {
                keep();
                return "stopped";
            }
        }
        return null;
    };
    const result = (more) => ({
        ...{ finished: false, over: false, noRoom: false, settled: state.settled, open: state.open },
        ...more,
    });

    for (;;) {
        const rows = db.storedMediaNewestFirst({ below: state.below, limit: PAGE });
        if (!rows.length) break;
        const why = await page(rows);
        if (why) return result({ noRoom: why === "noRoom" });
    }
    const undated = db.undatedMedia();
    const before = structuredClone({ open: state.open, roots: state.roots });
    for (let at = 0; at < undated.length; at += PAGE) {
        const why = await page(undated.slice(at, at + PAGE), before);
        if (why) return result({ noRoom: why === "noRoom" });
    }

    const { open } = state;
    Object.assign(state, { running: false, below: null, passAt: now() });
    state.lostSince = open.lost ? (state.lostSince ?? state.passAt) : null;
    state.failedPasses = open.failed ? state.failedPasses + 1 : 0;
    const over = isOver(state, state.passAt);
    if (over) {
        db.runInTransaction(() => {
            db.setSyncState(TAILS_DONE, "1");
            db.clearSyncState(TAILS_AT);
            db.forgetSettledTails();
        });
    } else save();
    return result({ finished: true, over });
}

/** What one pass came to, in numbers only. */
function reportOf({ settled: s, open: o, over }) {
    const waits = [
        [o.keyClosed, "need another cloud key"],
        [o.noChecksum, "have no checksum in the zCloud index"],
        [o.notListed, "are not in the zCloud index"],
        [o.away, "are missing with no sign of their drive"],
        [o.lost, "are missing"],
        [o.failed, "could not be read or written"],
    ].filter(([n]) => n);
    return (
        `[media] files fetched from zCloud: ${s.repaired + s.right + s.noMatch} checked, ${s.repaired} repaired at their end, ` +
        `${s.right} already right, ${s.noMatch} that match neither way and stay` +
        (waits.length ? `; not checked: ${waits.map(([n, why]) => `${n} ${why}`).join(", ")}` : "") +
        (over ? "; done" : "; the rest is looked at again when that changes")
    );
}

/**
 * Run the repair beside a daemon, unless it is over. It never keeps the process alive.
 *
 * @param {object} args - as {@link repairCloudTails}, without `privateKey`, `keyMark`, `stopped` and `pause`
 * @param {(line: string) => void} [args.log]
 * @param {number} [args.firstDelayMs]
 * @param {number} [args.retryMs] - how long until it looks again whether there is a cloud key, room, or a reason for
 *   another pass
 * @param {number} [args.restMs] - the rest between two slices
 * @param {typeof loadCloudKey} [args.loadKey]
 * @returns {{stop: () => void}}
 */
export function startCloudTailRepair({
    ownId,
    log = () => {},
    firstDelayMs = 120_000,
    retryMs = 10 * 60_000,
    restMs = 40,
    loadKey = loadCloudKey,
    db = cacheDb,
    now = Date.now,
    ...rest
}) {
    let timer = null;
    let stopped = false;
    const later = (ms) => {
        if (stopped) return;
        timer = setTimeout(tick, ms);
        timer.unref?.();
    };
    /** The stored cloud key, or null: none yet, or it cannot be opened now. */
    const key = () => {
        try {
            const stored = loadKey(ownId);
            if (!stored?.privateKeyPkcs8Base64) return null;
            const keyMark = `${stored.keyVersion ?? ""}:${stored.savedAt ?? ""}`;
            return { privateKey: importCloudPrivateKey(stored.privateKeyPkcs8Base64), keyMark };
        } catch {
            return null;
        }
    };
    async function tick() {
        try {
            if (stopped || db.getSyncState(TAILS_DONE) === "1") return;
            const held = key();
            const before = readState(db, now());
            if (!held || !passIsDue(before, { db, keyMark: held.keyMark, now: now() })) return later(retryMs);
            const r = await working("the repair of zCloud files", () =>
                repairCloudTails({
                    ...rest,
                    ...held,
                    ownId,
                    db,
                    now,
                    stopped: () => stopped,
                    pause: () => new Promise((done) => setTimeout(done, restMs).unref?.()),
                }),
            );
            if (r.finished && (r.over || before.passAt === null || r.settled.repaired > before.settled.repaired))
                log(reportOf(r));
            if (!r.over) later(retryMs);
        } catch (e) {
            if (!stopped) log(`[media] the repair of zCloud files waits (${e?.code ?? e?.name ?? "error"})`);
            later(retryMs);
        }
    }
    later(firstDelayMs);
    return {
        stop() {
            stopped = true;
            clearTimeout(timer);
        },
    };
}
