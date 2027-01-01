/**
 * The one-time repair of files fetched from zCloud by an engine before 4.1.0: it ran the cipher over the short last
 * block too, which Zalo leaves plain (../zalo/zcloud-e2ee.js `openBlocks`), so a file whose size is no multiple of 4096
 * was saved with its last bytes scrambled. The same step once more undoes it.
 *
 * - **Proof or nothing.** Which stored file came from zCloud is not written anywhere, and one from Zalo's file servers
 *   must stay as it is. So a file is changed only when its MD5 is not the one zCloud's index has for it, and the MD5 of
 *   the repaired bytes is.
 * - **Offline**, in the daemon that holds the account's database, a slice at a time with a rest between two; a file is
 *   read and written in chunks (./keystore/media-seal.js `replaceMediaEndSteps`), the writing apart from the purges.
 * - **Once.** Where it stands is kept after each repaired file and each page, so a stopped run goes on there. Without
 *   the account's cloud key nothing is looked at and nothing is marked done: it looks for the key again later.
 */
import { createHash } from "node:crypto";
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
import { MEDIA_CHUNK, mediaFileState, openMedia, replaceMediaEndSteps } from "./keystore/media-seal.js";
import { working } from "./loop-work.js";
import { extrasFinder } from "./media-purge.js";
import { isHdCopy } from "./photo-copies.js";
import { checkDiskRoom } from "./storage-quota.js";
import { cloudEncryptInfo, lookupCloudBackup, messageZKey } from "./sync-v2/zcloud.js";

/** Set once a whole pass is over. */
export const TAILS_DONE = "cloudTailsRepaired";
/** Where a pass stands: `{below, runs, counts}`. */
export const TAILS_AT = "cloudTailsAt";
const PAGE = 50;
/** Passes with a failure after which it is left at that: a file that never opens would bring one back at every start. */
const MOST_RUNS = 3;
/** Tries of one file that changes or goes while it is worked on. */
const TRIES = 3;
const MD5 = /^[0-9a-f]{32}$/;

const noCounts = () => ({ checked: 0, repaired: 0, right: 0, noChecksum: 0, noMatch: 0, failed: 0 });

/**
 * Look at one stored file against its zCloud item.
 *
 * @returns {Promise<"right"|"noChecksum"|"noMatch"|"stopped"|null|{from: number, end: Buffer, md5: string}>} null: it
 *   cannot have the damage; the object: what puts it right
 */
async function examine({ file, scope, item, encryptKey, privateKey, step, stopped }) {
    // A file still unsealed is from 2.x, which had no zCloud source.
    if (mediaFileState(file) !== "sealed") return null;
    const media = openMedia(file, scope);
    try {
        const from = media.size - (media.size % BLOCK_SIZE);
        if (from === media.size) return null;
        const md5 = String(item.checksum ?? "").toLowerCase();
        if (!MD5.test(md5)) return "noChecksum";
        const hash = createHash("md5");
        for (let at = 0; at < from; at += MEDIA_CHUNK) {
            hash.update(media.read(at, Math.min(from, at + MEDIA_CHUNK) - 1));
            await step();
            if (stopped()) return "stopped";
        }
        const last = media.read(from, media.size - 1);
        if (hash.copy().update(last).digest("hex") === md5) return "right";
        let end;
        try {
            end = unscrambleLastBlock(unwrapCloudKey(encryptKey, privateKey), last);
        } catch (e) {
            if (e instanceof CloudKeyError) return "noMatch"; // another key than the one stored here
            throw e;
        }
        return hash.update(end).digest("hex") === md5 ? { from, end, md5 } : "noMatch";
    } finally {
        media.close();
    }
}

/**
 * One pass over the account's stored files, or the rest of one that was stopped.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {import("node:crypto").KeyObject} args.privateKey - the account's cloud key
 * @param {string|null} [args.mediaRoot]
 * @param {(fn: () => Promise<any>) => Promise<any>} [args.exclusive] - runs the rewriting of a file apart from the purges
 * @param {() => boolean} [args.stopped]
 * @param {() => Promise<void>} [args.pause] - between two slices
 * @param {number} [args.sliceMs]
 * @param {object} [args.db]
 * @param {typeof checkDiskRoom} [args.room]
 * @returns {Promise<{finished: boolean, counts: ReturnType<typeof noCounts>}>}
 * @throws {Error} when the database or the keystore does not answer: nothing is marked, and the pass goes on later
 */
export async function repairCloudTails({
    ownId,
    privateKey,
    mediaRoot = null,
    exclusive = (fn) => fn(),
    stopped = () => false,
    pause = () => new Promise((r) => setImmediate(r)),
    sliceMs = 10,
    db = cacheDb,
    room = checkDiskRoom,
}) {
    const scope = scopeOfDir(getAccountDir(String(ownId)));
    const extrasOf = extrasFinder(ownId, pause);
    let state = { below: null, runs: 0, counts: noCounts() };
    try {
        state = { ...state, ...JSON.parse(db.getSyncState(TAILS_AT) ?? "{}") };
    } catch {
        /* from the start */
    }
    const { counts } = state;
    const save = () => db.setSyncState(TAILS_AT, JSON.stringify(state));
    let sliceStart = performance.now();
    const step = async () => {
        if (performance.now() - sliceStart < sliceMs) return;
        await pause();
        sliceStart = performance.now();
    };

    const rewrite = (file, size, change) =>
        exclusive(async () => {
            if (stopped()) return "stopped";
            const { reason, message } = room(ownId, { mediaRoot, addedBytes: size, usedBytes: 0 });
            if (reason === "disk") throw new Error(message);
            const steps = replaceMediaEndSteps(file, scope, change);
            try {
                for (;;) {
                    const r = steps.next();
                    if (r.done) return r.value;
                    await step();
                    if (stopped()) return "stopped";
                }
            } finally {
                steps.return();
            }
        });

    /** What became of one file: a field of the counts, null for one that is no candidate, or "stopped". */
    const treat = async (file, item, encryptKey) => {
        for (let i = 0; i < TRIES; i++) {
            try {
                const found = await examine({ file, scope, item, encryptKey, privateKey, step, stopped });
                if (found === null || typeof found === "string") return found;
                const r = await rewrite(file, found.from + found.end.length, found);
                if (r === "replaced") return "repaired";
                if (r === "stopped") return r;
            } catch (e) {
                if (e instanceof KeystoreError) throw e;
                // Gone meanwhile (looked at again), or not readable or writable.
            }
        }
        return "failed";
    };

    /** The zCloud item a row's file may have come from, when it is of the kind that was opened wrongly. */
    const itemOf = ({ msgId }) => {
        const row = db.getMessageById(msgId);
        // My Cloud is not encrypted.
        if (!row?.localPath || String(row.threadId) === String(ownId)) return null;
        const { found, item } = lookupCloudBackup(row.msgId, messageZKey(row, ownId));
        const info = found ? cloudEncryptInfo(item) : null;
        if (!info?.encryptKey || String(info.algoVersion) !== ALGO_BLOCK) return null;
        return { row, item, encryptKey: String(info.encryptKey) };
    };

    /** @returns {Promise<boolean>} false: stopped */
    const page = async (rows, dated) => {
        const items = db.readTogether(() => rows.map(itemOf));
        for (const [i, r] of rows.entries()) {
            const c = items[i];
            const files = c ? [c.row.localPath, ...(await extrasOf(c.row)).filter((f) => !isHdCopy(f))] : [];
            let repaired = false;
            for (const file of files) {
                const what = await treat(file, c.item, c.encryptKey);
                if (what === "stopped") return false;
                if (what === null) continue;
                counts.checked++;
                counts[what]++;
                repaired ||= what === "repaired";
            }
            if (dated) state.below = { timestamp: r.timestamp, r: r.r };
            if (repaired && dated) save();
            await step();
            if (stopped()) return false;
        }
        if (dated) save();
        return true;
    };

    while (!stopped()) {
        const rows = db.storedMediaNewestFirst({ below: state.below, limit: PAGE });
        if (!rows.length) break;
        if (!(await page(rows, true))) return { finished: false, counts };
    }
    // The few without a date have no place in that order: a stopped run looks at them again.
    const undated = stopped() ? [] : db.undatedMedia();
    for (let at = 0; at < undated.length; at += PAGE) {
        if (!(await page(undated.slice(at, at + PAGE), false))) return { finished: false, counts };
    }
    if (stopped()) return { finished: false, counts };
    const runs = state.runs + 1;
    if (!counts.failed || runs >= MOST_RUNS) {
        db.setSyncState(TAILS_DONE, "1");
        db.clearSyncState(TAILS_AT);
    } else {
        // Another look at the next start: a disk that was full or not there may be back.
        db.setSyncState(TAILS_AT, JSON.stringify({ runs }));
    }
    return { finished: true, counts };
}

/**
 * Run the repair beside a daemon, unless it was done. It never keeps the process alive.
 *
 * @param {object} args - as {@link repairCloudTails}, without `privateKey`, `stopped` and `pause`
 * @param {(line: string) => void} [args.log]
 * @param {number} [args.firstDelayMs]
 * @param {number} [args.retryMs] - how long until it looks again for a cloud key, or after an error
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
            return stored?.privateKeyPkcs8Base64 ? importCloudPrivateKey(stored.privateKeyPkcs8Base64) : null;
        } catch {
            return null;
        }
    };
    async function tick() {
        try {
            if (stopped || db.getSyncState(TAILS_DONE) === "1") return;
            const privateKey = key();
            if (!privateKey) return later(retryMs);
            const { finished, counts: c } = await working("the repair of zCloud files", () =>
                repairCloudTails({
                    ...rest,
                    ownId,
                    db,
                    privateKey,
                    stopped: () => stopped,
                    pause: () => new Promise((r) => setTimeout(r, restMs).unref?.()),
                }),
            );
            if (!finished) return;
            log(
                `[media] files fetched from zCloud: ${c.checked} checked, ${c.repaired} repaired at their end, ` +
                    `${c.right} already right, ${c.noChecksum + c.noMatch} without proof and left ` +
                    `(${c.noChecksum} with no checksum, ${c.noMatch} that match neither way), ${c.failed} failed`,
            );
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
