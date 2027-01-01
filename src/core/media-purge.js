/**
 * An account's stored media by day, and the purge that removes the oldest of it and nothing else: what a console that
 * keeps its own storage limits works with (`GET /zalo/admin/usage?media=days`, the `purge-media` job, `db purge-media`).
 *
 * - **Stored media** is a message's downloaded file (`messages.localPath`), on the UTC day of the message, the order the
 *   quota purge uses too. A file several messages point at counts once, on the day of the newest of them. A file whose
 *   message has no date is neither counted nor removed.
 * - **A message's extra files** ({@link extraFiles}) go and count with its main one. Zalo sends each picture of an album
 *   as a message of its own, with its own file, so there are few: a restored message with several attachments, and the
 *   thumbnails of `sync-media --thumbs`, which nothing here shows. No row names them; the sealed header does, with the
 *   account and the whole message id. The file name (the end of the id) only says which headers to read, never decides.
 * - **The purge** ({@link purgeOldestMedia}) removes files of messages before a day, those that are also in the account's
 *   zCloud first (./cloud-proof.js), then the rest, the oldest first in each, and stops once
 *   `maxBytes` are freed (the file that reaches it is the last one). It never removes a message, never looks at a quota,
 *   its grace clock or a retention rule, and moves none of them. What stays of a removed file is what the quota purge
 *   leaves: the message, without `localPath`, with `mediaPrunedAt`, so no automatic download fetches it again.
 * - **What it leaves alone:** a file that a message from `before` on, or one without a date, still uses (with every older
 *   pointer to it), and a file sealed for another account (a media folder may be shared by several).
 * - **Messages go on arriving meanwhile.** Zalo's echo of an own message takes over the file of the row it replaces, so
 *   each file's rows are checked again in the transaction that clears them, and so are the messages stored since.
 * - **Stopping halfway is safe:** each file goes before its cleared pointer is committed. A pointer left without its file is
 *   cleared by the next run, and frees nothing there.
 * - **One at a time per account:** the daemon that holds the account runs it ({@link createMediaPurgeRunner}, over its
 *   channel), else `db purge-media` under `daemon.lock` ({@link purgeMediaHere}). Neither needs a Zalo session.
 * - **Asked for twice, done once:** the caller names a purge (`operationId`) and the account's folder remembers it
 *   (./media-purge-ledger.js). The same name again joins the run, gets its report, or goes on where it was cut short with
 *   what is left of the target, also after a restart. A purge without a name is one of its own each time.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { getAccountDbPath, getAccountDir } from "./credentials.js";
import * as cacheDb from "./db.js";
import { isRepairCopy, readMediaHeader } from "./keystore/media-seal.js";
import { acquireLock, releaseLock } from "./lock.js";
import { checkMediaPurge } from "./media-purge-args.js";
import { cloudProof } from "./cloud-proof.js";
import { beginMediaPurge, recordedMediaPurge } from "./media-purge-ledger.js";
import { anothersFile } from "./media-usage.js";
import { isHdCopy } from "./photo-copies.js";
import { accountMCPConfig } from "../mcp/mcp-config.js";
import {
    assertStorageRules,
    describeStorageAsync,
    dropSavedUsage,
    measureUsageAsync,
    recordMediaPurge,
} from "./storage-quota.js";
import { STORE_SLICE_MS, stepPause, yieldLoop } from "./sync-v2/slices.js";

/** Rows read per step: a page of an index, so a step stays short on the daemon's thread. */
const PAGE = 200;
/** Files sized at once by {@link mediaByDay}. */
const STATS_AT_ONCE = 16;
/** How often a running purge says how far it is. */
const PROGRESS_EVERY_MS = 1000;
/** A purge nobody has asked about for this long stops: whoever started it is gone, and would call it failed. */
const ABANDONED_MS = 60_000;
/** Purges that ended whose answers stay in memory (a count's is nowhere else). */
const ENDED_KEPT = 20;

/** A path as a small number: a set of every media path of a large account stays a few MB. */
export const pathKey = (p) => createHash("md5").update(String(p)).digest().readUIntBE(0, 6);

/** The name of a message's extra file (./sync-v2/media.js `destPath`): its time, the end of its id, its number. */
const EXTRA_NAME = /^(?:\d{4}-\d\d-\d\d-\d\d-\d\d|unknown)_.{1,10}_([1-9]\d*)_/;
/** The number of the attachment a file is an extra one of, or null: 0 for the HD copy of a message's one photo. */
const extraNumber = (name) => {
    const n = EXTRA_NAME.exec(name)?.[1];
    return n ? Number(n) : isHdCopy(name) ? 0 : null;
};

/**
 * The extra files in a conversation's folder, by message: second and later attachments, thumbnails and HD copies. Only a file
 * whose sealed header names this account, the message and the number in its name is one; any other stays unknown, a
 * main file whose own name looks alike too.
 *
 * @param {string} dir
 * @param {string} ownId
 * @param {() => Promise<void>} [pause]
 * @returns {Promise<Map<string, string[]>>} msgId -> its extra files
 */
export async function extraFiles(dir, ownId, pause = yieldLoop) {
    const out = new Map();
    const names = await readdir(dir).catch(() => []);
    let sliceStart = performance.now();
    for (const name of names) {
        const n = extraNumber(name);
        if (n === null || isRepairCopy(name)) continue;
        const file = join(dir, name);
        try {
            const { meta } = readMediaHeader(file);
            if (String(meta.acct) === String(ownId) && meta.msgId && meta.att === n && (n > 0 || meta.hd)) {
                const id = String(meta.msgId);
                out.set(id, [...(out.get(id) ?? []), file]);
            }
        } catch {
            /* not sealed, damaged or gone: nobody's extra file */
        }
        if (performance.now() - sliceStart >= STORE_SLICE_MS) {
            await pause();
            sliceStart = performance.now();
        }
    }
    return out;
}

/** {@link extraFiles} of a main file's message, each folder read once. */
export function extrasFinder(ownId, pause) {
    const folders = new Map();
    return async (row) => {
        const dir = dirname(row.localPath);
        if (!folders.has(dir)) folders.set(dir, await extraFiles(dir, ownId, pause));
        return folders.get(dir).get(String(row.msgId)) ?? [];
    };
}

/**
 * The bytes and files of an account's stored media per UTC day, oldest first. Reads the index of rows that point at a
 * file, never the other messages, and sizes those files with async calls, a page at a time: the daemon's loop stays free.
 *
 * @param {{ownId: string, db?: object, pause?: () => Promise<void>}} opts
 * @returns {Promise<Array<{day: string, bytes: number, files: number}>>}
 */
export async function mediaByDay({ ownId, db = cacheDb, pause = yieldLoop }) {
    const extrasOf = extrasFinder(ownId, pause);
    const days = new Map();
    const seen = new Set();
    let below = null;
    for (;;) {
        const rows = db.storedMediaNewestFirst({ below, limit: PAGE });
        if (!rows.length) break;
        below = rows[rows.length - 1];
        // Newest first: a file several messages use is counted with the newest, the one that keeps it.
        const fresh = [];
        for (const r of rows) {
            for (const file of [r.localPath, ...(await extrasOf(r))]) {
                const k = pathKey(file);
                if (seen.has(k)) continue;
                seen.add(k);
                fresh.push({ file, timestamp: r.timestamp });
            }
        }
        for (let i = 0; i < fresh.length; i += STATS_AT_ONCE) {
            await Promise.all(
                fresh.slice(i, i + STATS_AT_ONCE).map(async (r) => {
                    const st = await stat(r.file).catch(() => null);
                    if (!st?.isFile()) return;
                    const day = new Date(r.timestamp).toISOString().slice(0, 10);
                    const d = days.get(day) ?? { day, bytes: 0, files: 0 };
                    d.bytes += st.size;
                    d.files++;
                    days.set(day, d);
                }),
            );
        }
        await pause();
    }
    return [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/**
 * {@link mediaByDay} for a server: callers that ask while a count runs share it.
 *
 * @param {string} ownId
 * @returns {() => Promise<Array<{day: string, bytes: number, files: number}>>}
 */
export function createMediaDays(ownId) {
    let running = null;
    return () => (running ??= mediaByDay({ ownId }).finally(() => (running = null)));
}

/**
 * A daemon's answer about its account's storage, for its admin API and for the fleet controller: from the usage cache,
 * at once (`usage.measuredAt` / `usage.stale` say how old), with the days when they are asked for.
 *
 * @param {{ownId: string, mediaRoot: string|null, config?: object|null}} args
 * @returns {(o?: {mediaDays?: boolean}) => Promise<object>}
 */
export function createUsageAnswer({ ownId, mediaRoot, config = null }) {
    const days = createMediaDays(ownId);
    return async ({ mediaDays = false } = {}) => ({
        accountId: ownId,
        ...(await describeStorageAsync(ownId, { mediaRoot, dbBytes: cacheDb.dbUsedBytes(), config })),
        ...(mediaDays === true ? { mediaByDay: await days() } : {}),
    });
}

/**
 * How the dated rows use the files, by {@link pathKey}: `uses`, how many rows point at each file that more than one row
 * points at, and `all`, every file a row points at.
 */
export async function sharedFiles(db, { pause, stopped }) {
    const seen = new Set();
    const uses = new Map();
    let below = null;
    while (!stopped()) {
        const rows = db.storedMediaNewestFirst({ below, limit: PAGE });
        if (!rows.length) break;
        below = rows[rows.length - 1];
        for (const r of rows) {
            const k = pathKey(r.localPath);
            if (seen.has(k)) uses.set(k, (uses.get(k) ?? 1) + 1);
            else seen.add(k);
        }
        await pause();
    }
    return { uses, all: seen };
}

/**
 * What removes a stored file for every purge and clean-up here, one file at a time: the file with its messages' extra files, and the
 * pointers of the rows, all of it or none.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {object} args.db - the db module's functions
 * @param {boolean} [args.dryRun]
 * @param {number} args.last - `mediaPointersAfter().last` from before `all` was read: later messages are looked at here
 * @param {Set<number>} args.all - {@link sharedFiles}: every file a dated row points at
 * @param {Array<{msgId: string, localPath: string}>} args.undated - the rows without a date
 * @param {object|null} [args.usageCache] - the daemon's usage figure, moved as files go
 * @returns {{remove: (file: string, rows: Array<{msgId: string}>, extras: string[], how: {clear: (row: object) => boolean,
 *   reserve?: (bytes: number) => void, same?: (st: object|null) => boolean, settle?: (gone: "removed"|"missing") => void})
 *   => {outcome: "removed"|"missing"|"used"|"changed"|"foreign"|"failed", files: number, bytes: number}}} `clear`: clears
 *   one row's pointer, false when the row is another by now; `reserve`: told the bytes first, and may throw; `same`:
 *   whether the file (null: it is gone) is the one that was meant; `settle`: written with the pointers
 */
export function createFileRemover({ ownId, db, dryRun = false, last, all, undated, usageCache = null }) {
    // path key -> the messages that point at it and are not in `all`: those without a date, and those stored since
    const besides = new Map();
    const note = (r) => besides.set(pathKey(r.localPath), [...(besides.get(pathKey(r.localPath)) ?? []), r.msgId]);
    undated.forEach(note);

    /** Whether a message other than `rows` uses the file that the caller did not count. */
    const usedBesides = (file, rows) => {
        const since = db.mediaPointersAfter(last);
        last = since.last;
        since.rows.forEach(note);
        return (besides.get(pathKey(file)) ?? []).some((id) => !rows.some((r) => r.msgId === id));
    };

    const remove = (file, rows, extras, { clear, reserve = () => {}, same = () => true, settle = () => {} }) => {
        const done = { outcome: "removed", files: 0, bytes: 0 };
        const end = (outcome) => ({ ...done, outcome });
        let st = null;
        try {
            st = lstatSync(file);
            if (!st.isFile() || anothersFile(file, ownId)) return end("foreign");
        } catch (e) {
            if (e.code !== "ENOENT") return end("failed");
            st = null;
        }
        const gone = (bytes) => {
            done.files++;
            done.bytes += bytes;
            if (!dryRun) usageCache?.adjust("media", -bytes);
        };
        const drop = () => {
            // The extra files first: while the main one is there, its row leads the next run to what is left.
            for (const x of extras) {
                if (all.has(pathKey(x)) || usedBesides(x, [])) continue;
                const xst = lstatSync(x, { throwIfNoEntry: false });
                if (!xst?.isFile()) continue;
                if (!dryRun) rmSync(x, { force: true });
                gone(xst.size);
            }
            if (!dryRun) rmSync(file, { force: true });
            if (st) gone(st.size);
        };
        const outcome = st ? "removed" : "missing";
        if (dryRun) {
            if (usedBesides(file, rows)) return end("used");
            drop();
            return end(outcome);
        }
        reserve(
            extras.reduce((sum, x) => sum + (lstatSync(x, { throwIfNoEntry: false })?.size ?? 0), st ? st.size : 0),
        );
        let keep = null;
        try {
            db.runInTransaction(() => {
                // The first write takes the database's one write lock: no other connection adds a use after the check.
                if (!rows.every((r) => clear(r))) keep = "changed";
                else if (usedBesides(file, rows)) keep = "used";
                else if (!same(st)) keep = "changed";
                if (keep) throw new Error("in use");
                settle(outcome);
                drop();
            });
        } catch {
            return end(keep ?? "failed");
        }
        return end(outcome);
    };
    return { remove };
}

/**
 * Remove an account's oldest stored media (see the top of this file), in the process that holds its `daemon.lock` and
 * its open database.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {string} args.before - UTC day, exclusive
 * @param {number} args.maxBytes
 * @param {boolean} [args.dryRun] - count only
 * @param {object} [args.db] - the db module's functions, on the open database
 * @param {number} [args.now]
 * @param {object|null} [args.usageCache] - the daemon's usage figure, moved as files go
 * @param {(p: {done: number, total: number}) => void} [args.onProgress] - bytes freed, of `maxBytes`
 * @param {() => boolean} [args.stopped] - end before the next file
 * @param {{files: number, bytes: number, missing: number, uncounted: number}|null} [args.resume] - what the same purge
 *   did before it was cut short: it counts toward `maxBytes` and in the report
 * @param {(done: object, next: number) => void} [args.reserve] - told before `next` more bytes are removed; when it
 *   throws, nothing more is
 * @param {() => Promise<void>} [args.pause]
 * @returns {Promise<{accountId: string, before: string, maxBytes: number, dryRun: boolean, files: number, bytes: number,
 *   missing: number, kept: number, failed: number, reachedMax: boolean, stopped: boolean, resumed?: boolean,
 *   uncounted?: number}>} `missing`: files that were gone already; `kept`: files left because another message uses them
 *   or another account owns them; with `resumed`, `uncounted`: bytes the part that was cut short may have freed besides
 * @throws {Error} code INVALID_MEDIA_PURGE: nothing was looked at
 */
export async function purgeOldestMedia({
    ownId,
    before,
    maxBytes,
    dryRun = false,
    db = cacheDb,
    now = Date.now(),
    usageCache = null,
    onProgress = () => {},
    stopped = () => false,
    resume = null,
    reserve = () => {},
    pause = stepPause,
}) {
    const checked = checkMediaPurge({ before, maxBytes, dryRun }, now);
    if (checked.error) throw Object.assign(new Error(checked.error), { code: "INVALID_MEDIA_PURGE" });
    const { beforeMs } = checked.value;
    const out = {
        accountId: String(ownId),
        before,
        maxBytes,
        dryRun,
        files: resume?.files ?? 0,
        bytes: resume?.bytes ?? 0,
        missing: resume?.missing ?? 0,
        kept: 0,
        failed: 0,
        reachedMax: false,
        stopped: false,
        ...(resume ? { resumed: true, uncounted: resume.uncounted } : {}),
    };
    /** What counts toward `maxBytes`. */
    const freed = () => out.bytes + (resume?.uncounted ?? 0);
    const progress = () => ({ done: Math.min(freed(), maxBytes), total: maxBytes });
    // Read before the rows are counted: a message stored from here on is looked at again before each removal.
    const { last } = db.mediaPointersAfter();
    const { uses, all } = await sharedFiles(db, { pause, stopped });
    const undated = db.undatedMedia();
    const extrasOf = extrasFinder(ownId, pause);
    // Only when something can be proven are the files walked twice.
    const inCloud = cloudProof(ownId, { db, now });
    const tried = new Set(); // path key -> settled while the files in the cloud were taken
    const waiting = new Map(); // path key -> the older rows of a shared file, until its newest one is reached

    const remover = createFileRemover({ ownId, db, dryRun, last, all, undated, usageCache });

    /** Remove one file with its messages' extra files, and clear the rows that point at it: all of it or none. */
    const remove = (file, rows, extras) => {
        const r = remover.remove(file, rows, extras, {
            clear: (row) =>
                db.clearMediaPointer({ msgId: row.msgId, localPath: file, before: beforeMs, prunedAt: now }),
            // A purge that cannot be recorded ends here, before the file goes.
            reserve: (next) => reserve(out, next),
        });
        out.files += r.files;
        out.bytes += r.bytes;
        if (r.outcome === "missing") out.missing++;
        if (r.outcome === "failed") out.failed++;
        if (["used", "changed", "foreign"].includes(r.outcome)) out.kept++;
    };

    let after = null;
    let sliceStart = performance.now();
    let told = 0;
    let cloudOnly = inCloud !== null;
    walk: for (;;) {
        const rows = stopped() ? [] : db.storedMediaOldestFirst({ after, before: beforeMs, limit: PAGE });
        if (!rows.length && cloudOnly && !stopped()) {
            cloudOnly = false;
            after = null;
            waiting.clear();
            continue;
        }
        if (!rows.length) break;
        after = rows[rows.length - 1];
        for (const row of rows) {
            if (freed() >= maxBytes || stopped()) break walk;
            const k = pathKey(row.localPath);
            if (tried.has(k)) continue;
            let group = [row];
            if (uses.has(k)) {
                group = [...(waiting.get(k) ?? []), row];
                if (group.length < uses.get(k)) {
                    waiting.set(k, group);
                    continue;
                }
                waiting.delete(k);
            }
            const proven = !cloudOnly || group.every((r) => inCloud(r.msgId));
            for (const file of proven ? new Set(group.map((r) => r.localPath)) : []) {
                const users = group.filter((r) => r.localPath === file);
                const extras = [];
                for (const r of users) extras.push(...(await extrasOf(r)));
                if (cloudOnly) {
                    // The cloud keeps one file of a message: with extra ones beside it, it is not all there. An HD copy is
                    // the same photo again.
                    if (extras.some((x) => !isHdCopy(x))) continue;
                    tried.add(k);
                }
                remove(file, users, extras);
            }
            if (performance.now() - sliceStart >= STORE_SLICE_MS) {
                if (Date.now() - told >= PROGRESS_EVERY_MS) {
                    told = Date.now();
                    onProgress(progress());
                }
                await pause();
                sliceStart = performance.now();
            }
        }
        await pause();
        sliceStart = performance.now();
    }
    out.reachedMax = freed() >= maxBytes;
    out.stopped = !out.reachedMax && stopped();
    // Every row before the day was seen: what still waits is used by a message from that day on.
    if (!out.reachedMax && !out.stopped) out.kept += waiting.size;
    onProgress(progress());
    return out;
}

/** The log line of a purge that ended: counts only. */
export function describeMediaPurge(r) {
    return (
        `${r.dryRun ? "would remove" : "removed"} ${r.files} media file(s) of before ${r.before}, ` +
        `${Math.round(r.bytes / 1024)} KiB of at most ${Math.round(r.maxBytes / 1024)} KiB` +
        `${r.stopped ? "; stopped before the end" : ""}${r.failed ? `; ${r.failed} could not be removed` : ""}`
    );
}

/**
 * The daemon's side of `db purge-media` (`POST /purge-media` on its channel): one purge at a time, which the caller
 * starts, asks about and may cancel. A purge nobody asks about for a minute stops.
 *
 * A start with an `operationId` seen before never begins a second purge (./media-purge-ledger.js): it joins the one that
 * runs, answers with the report of the one that ended, or goes on with the rest of one that was cut short. A start
 * without one is a purge of its own; its `run.id` may be used as the id from then on. A count (`dryRun`) is no purge: it
 * is not recorded and takes nothing from one.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {object|null} [args.usageCache]
 * @param {(fn: () => Promise<any>) => Promise<any>} [args.exclusive] - runs it apart from the quota/retention pass
 *   (./storage-quota.js startStorageJobs)
 * @param {() => string|null} [args.configProblem] - why the account's config cannot be read now; nothing is deleted then
 * @param {(line: string) => void} [args.log]
 * @param {() => number} [args.now]
 * @param {typeof purgeOldestMedia} [args.purge] - (tests)
 * @returns {{serve: (p: object) => {run: object}, idle: () => Promise<void>}}
 */
export function createMediaPurgeRunner({
    ownId,
    usageCache = null,
    exclusive = (fn) => fn(),
    configProblem = () => accountMCPConfig(ownId).problem,
    log = () => {},
    now = Date.now,
    purge = purgeOldestMedia,
}) {
    const runs = new Map(); // run id -> the purges and counts of this process, the oldest first
    let current = null;
    const refuse = (code, message) => Object.assign(new Error(message), { code });
    const view = ({ id, state, progress, report, error }) => ({ run: { id, state, progress, report, error } });
    const recorded = ({ id, maxBytes, report }) =>
        view({ id, state: "done", progress: { done: maxBytes, total: maxBytes }, report, error: null });

    const work = async (mine, { before, maxBytes, dryRun }, record) => {
        const stopped = () => mine.cancelled || now() - mine.askedAt > ABANDONED_MS;
        try {
            const report = await purge({
                ownId,
                before,
                maxBytes,
                dryRun,
                usageCache,
                stopped,
                resume: record?.resume,
                reserve: record?.reserve,
                onProgress: (p) => (mine.progress = p),
            });
            // First of all: from here on the same id never deletes again.
            record?.end(!report.stopped ? "done" : mine.cancelled ? "cancelled" : "stopped", report);
            if (!dryRun) {
                cacheDb.checkpointDb("PASSIVE");
                // A walk that began before files went would put the old figure back: let it end, then measure again.
                await usageCache?.settled().catch(() => {});
                await usageCache?.refresh().catch(() => {});
                recordMediaPurge(ownId, { freedBytes: report.bytes, now: now() });
            }
            log(`[storage] ${describeMediaPurge(report)}`);
            mine.report = report;
            mine.state = "done";
        } catch (e) {
            mine.error = e?.message ?? String(e);
            mine.state = "failed";
            log(`[storage] a media purge failed: ${mine.error}`);
        }
    };

    const start = (p) => {
        const checked = checkMediaPurge(p, now());
        if (checked.error) throw refuse("INVALID_MEDIA_PURGE", checked.error);
        const { before, maxBytes, dryRun, operationId } = checked.value;
        if (current?.state === "running") {
            const same = !dryRun && !current.dryRun && operationId !== null && current.id === operationId;
            if (!same) throw refuse("PURGE_RUNNING", "a media purge runs for this account already");
            if (current.before !== before || current.maxBytes !== maxBytes)
                throw refuse("PURGE_ID_USED", "this operation id belongs to the purge that runs, with other bounds");
            current.askedAt = now();
            return view(current);
        }
        const id = dryRun || operationId === null ? randomBytes(9).toString("base64url") : operationId;
        let record = null;
        if (!dryRun) {
            const known = recordedMediaPurge(ownId, id, now());
            const problem = known?.report ? null : configProblem();
            if (problem) throw refuse("CONFIG_UNREADABLE", `${problem}: nothing was deleted`);
            if (!known?.report) assertStorageRules(ownId);
            record = beginMediaPurge(ownId, { id, before, maxBytes }, now);
            if (record.report) return recorded({ id, maxBytes, report: record.report });
        }
        const mine = {
            id,
            before,
            maxBytes,
            dryRun,
            state: "running",
            progress: { done: 0, total: maxBytes },
            report: null,
            error: null,
            cancelled: false,
            askedAt: now(),
        };
        current = mine;
        runs.delete(id);
        runs.set(id, mine);
        for (const old of runs.keys()) {
            if (runs.size <= ENDED_KEPT) break;
            runs.delete(old);
        }
        mine.promise = exclusive(() => work(mine, checked.value, record));
        return view(mine);
    };

    return {
        serve(p = {}) {
            if (p.action === "start") return start(p);
            if (p.action !== "status" && p.action !== "cancel")
                throw refuse("INVALID_MEDIA_PURGE", "action is start, status or cancel");
            const run = runs.get(p.runId);
            if (!run) {
                // Ended before this daemon started, or cut short with the last one: only a start goes on with it.
                const known = typeof p.runId === "string" ? recordedMediaPurge(ownId, p.runId, now()) : null;
                if (known?.report && known.state !== "stopped") return recorded(known);
                throw refuse("PURGE_NOT_FOUND", "no such media purge on this daemon");
            }
            run.askedAt = now();
            if (p.action === "cancel") run.cancelled = true;
            return view(run);
        },
        /** Wait for the purge that runs (tests). */
        idle: async () => current?.promise,
    };
}

/** An id for a purge whose caller gave none, so that its own retries are known. */
export const newOperationId = () => randomBytes(12).toString("base64url");

/**
 * Run a purge on the account's daemon and wait for it. A request the daemon did not answer is sent again under the same
 * id, and so is the start when the daemon was restarted meanwhile: it goes on with what is left.
 *
 * @param {(params: object) => Promise<object|null>} call - `POST /purge-media` on the daemon's channel
 * @param {{before: string, maxBytes: number, dryRun?: boolean, operationId?: string}} args
 * @param {{onProgress?: (p: object) => void, stopped?: () => boolean, everyMs?: number}} [opts]
 * @returns {Promise<object|null>} the report; null when no daemon runs
 * @throws {Error} when the daemon refuses, fails or is too old to know this request; code PURGE_UNCONFIRMED when it
 *   stopped answering, so what became of the purge is not known
 */
export async function purgeMediaViaDaemon(
    call,
    { before, maxBytes, dryRun = false, operationId = newOperationId() },
    { onProgress = () => {}, stopped = () => false, everyMs = 1000 } = {},
) {
    const failed = (r) => Object.assign(new Error(r.error), r.code ? { code: r.code } : {});
    const wait = () => new Promise((r) => setTimeout(r, everyMs));
    const begin = { action: "start", before, maxBytes, dryRun, operationId };
    let run = null;
    let misses = 0;
    let asked = false; // whether a daemon may have taken the request
    let cancelSent = false;
    while (run?.state !== "done") {
        if (run) {
            onProgress(run.progress);
            await wait();
        }
        const cancel = run !== null && stopped() && !cancelSent;
        const r = await call(run ? { action: cancel ? "cancel" : "status", runId: run.id } : begin);
        if (r === null && !asked) return null;
        asked = true;
        if (r?.ok) {
            cancelSent ||= cancel;
            misses = 0;
            run = r.run;
            if (run.state === "failed") throw failed(run);
        } else if (r?.code === "PURGE_NOT_FOUND" && run && !dryRun && !cancelSent && !stopped()) {
            run = null; // another daemon now: ask it for the same purge
        } else if (r && !r.unanswered && (!run || r.code)) {
            throw failed(r);
        } else {
            if (++misses >= 5) break;
            if (!run) await wait();
        }
    }
    if (run?.state !== "done") {
        const known = dryRun
            ? "The account's daemon stopped answering; nothing was to be deleted"
            : "The account's daemon stopped answering, so what became of this media purge is not known: it may still be " +
              `deleting, within the bytes asked for. Ask again with operation id ${operationId} to learn its result or ` +
              "finish it";
        throw Object.assign(new Error(known), { code: "PURGE_UNCONFIRMED" });
    }
    onProgress(run.progress);
    return run.report;
}

/**
 * Run a purge here, for an account whose daemon is stopped: under its `daemon.lock`, on its database, without a Zalo
 * session. The usage a daemon saved is dropped first and measured again at the end, so nobody plans the next deletion
 * by a figure from before this one, even when this process is killed.
 *
 * @param {object} args - as {@link purgeOldestMedia}, without `db`; `mediaRoot`: where media goes, when not under the
 *   account's folder; `operationId`: as {@link createMediaPurgeRunner} takes it
 * @returns {Promise<object>} the report
 */
export async function purgeMediaHere(args) {
    const { ownId, mediaRoot, dryRun = false, now = Date.now(), before, maxBytes } = args;
    const checked = checkMediaPurge(args, now);
    if (checked.error) throw Object.assign(new Error(checked.error), { code: "INVALID_MEDIA_PURGE" });
    const dir = getAccountDir(String(ownId));
    const file = getAccountDbPath(String(ownId));
    if (!existsSync(file)) throw new Error("There is no message database for this account here.");
    if (!dryRun && !acquireLock(dir))
        throw new Error("Another process holds this account but does not answer on its channel; stop it first.");
    try {
        cacheDb.initDb(file);
        if (dryRun) return await purgeOldestMedia(args);
        const id = checked.value.operationId ?? newOperationId();
        if (!recordedMediaPurge(ownId, id, now)?.report) assertStorageRules(ownId);
        const record = beginMediaPurge(ownId, { id, before, maxBytes });
        if (record.report) return record.report;
        dropSavedUsage(ownId);
        const report = await purgeOldestMedia({ ...args, resume: record.resume, reserve: record.reserve });
        record.end(report.stopped ? "cancelled" : "done", report);
        cacheDb.checkpointDb();
        const usage = await measureUsageAsync(ownId, { mediaRoot, dbBytes: cacheDb.dbUsedBytes() });
        recordMediaPurge(ownId, { freedBytes: report.bytes, now, usage });
        return report;
    } finally {
        cacheDb.closeDb();
        if (!dryRun) releaseLock(dir);
    }
}

/** The channel path of {@link createMediaPurgeRunner}. An older daemon answers 404, never another kind of purge. */
export const MEDIA_PURGE_ROUTE = "/purge-media";
