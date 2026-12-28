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
 * - **The purge** ({@link purgeOldestMedia}) removes files of messages before a day, oldest first, and stops once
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
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { getAccountDbPath, getAccountDir } from "./credentials.js";
import * as cacheDb from "./db.js";
import { mediaFileState, readMediaHeader } from "./keystore/media-seal.js";
import { acquireLock, releaseLock } from "./lock.js";
import { checkMediaPurge } from "./media-purge-args.js";
import { describeStorageAsync, dropSavedUsage, measureUsageAsync, recordMediaPurge } from "./storage-quota.js";
import { STORE_SLICE_MS, stepPause, yieldLoop } from "./sync-v2/slices.js";

/** Rows read per step: a page of an index, so a step stays short on the daemon's thread. */
const PAGE = 200;
/** Files sized at once by {@link mediaByDay}. */
const STATS_AT_ONCE = 16;
/** How often a running purge says how far it is. */
const PROGRESS_EVERY_MS = 1000;
/** A purge nobody has asked about for this long stops: whoever started it is gone, and would call it failed. */
const ABANDONED_MS = 60_000;
/** For how long the same request gets the report of a purge its caller lost, instead of a second purge. */
const LOST_MS = 3_600_000;

/** A path as a small number: a set of every media path of a large account stays a few MB. */
const pathKey = (p) => createHash("md5").update(String(p)).digest().readUIntBE(0, 6);

/** The name of a message's extra file (./sync-v2/media.js `destPath`): its time, the end of its id, its number. */
const EXTRA_NAME = /^(?:\d{4}-\d\d-\d\d-\d\d-\d\d|unknown)_.{1,10}_([1-9]\d*)_/;

/**
 * The extra files in a conversation's folder, by message: second and later attachments, and thumbnails. Only a file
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
        const n = EXTRA_NAME.exec(name)?.[1];
        if (!n) continue;
        const file = join(dir, name);
        try {
            const { meta } = readMediaHeader(file);
            if (String(meta.acct) === String(ownId) && meta.msgId && meta.att === Number(n)) {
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
function extrasFinder(ownId, pause) {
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
async function sharedFiles(db, { pause, stopped }) {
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

/** Whether a file is not this account's to remove: sealed for another account, or not provably its own. */
function notOurs(file, ownId) {
    try {
        if (mediaFileState(file) !== "sealed") return false;
        return String(readMediaHeader(file).meta.acct) !== String(ownId);
    } catch {
        // A header that cannot be read names nobody: only what lies in the account's own folder is certainly its own.
        return !resolve(file).startsWith(resolve(getAccountDir(String(ownId)), "media") + sep);
    }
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
 * @param {() => Promise<void>} [args.pause]
 * @returns {Promise<{accountId: string, before: string, maxBytes: number, dryRun: boolean, files: number, bytes: number,
 *   missing: number, kept: number, failed: number, reachedMax: boolean, stopped: boolean}>} `missing`: files that were
 *   gone already; `kept`: files left because another message uses them or another account owns them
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
        files: 0,
        bytes: 0,
        missing: 0,
        kept: 0,
        failed: 0,
        reachedMax: false,
        stopped: false,
    };
    // Read before the rows are counted: a message stored from here on is looked at again before each removal.
    let { last } = db.mediaPointersAfter();
    const { uses, all } = await sharedFiles(db, { pause, stopped });
    const undated = new Set(db.undatedMediaPaths().map(pathKey));
    const arrived = new Map(); // path key -> the messages stored since the start that point at it
    const extrasOf = extrasFinder(ownId, pause);
    const waiting = new Map(); // path key -> the older rows of a shared file, until its newest one is reached

    /** Whether a message this purge does not count uses the file: one without a date, or one stored since the start. */
    const usedBesides = (file, rows) => {
        const since = db.mediaPointersAfter(last);
        last = since.last;
        for (const r of since.rows) {
            const k = pathKey(r.localPath);
            arrived.set(k, [...(arrived.get(k) ?? []), r.msgId]);
        }
        const k = pathKey(file);
        return undated.has(k) || (arrived.get(k) ?? []).some((id) => !rows.some((r) => r.msgId === id));
    };

    /** Remove one file with its messages' extra files, and clear the rows that point at it: all of it or none. */
    const remove = (file, rows, extras) => {
        let size = null;
        try {
            const st = lstatSync(file);
            if (!st.isFile() || notOurs(file, ownId)) {
                out.kept++;
                return;
            }
            size = st.size;
        } catch (e) {
            if (e.code !== "ENOENT") {
                out.failed++;
                return;
            }
        }
        const gone = (bytes) => {
            out.files++;
            out.bytes += bytes;
            if (!dryRun) usageCache?.adjust("media", -bytes);
        };
        const drop = () => {
            // The extra files first: while the main one is there, its row leads the next run to what is left.
            for (const x of extras) {
                if (all.has(pathKey(x)) || usedBesides(x, [])) continue;
                const st = lstatSync(x, { throwIfNoEntry: false });
                if (!st?.isFile()) continue;
                if (!dryRun) rmSync(x, { force: true });
                gone(st.size);
            }
            if (!dryRun) rmSync(file, { force: true });
            if (size !== null) gone(size);
            else out.missing++;
        };
        if (dryRun) {
            if (usedBesides(file, rows)) out.kept++;
            else drop();
            return;
        }
        let keep = false;
        try {
            db.runInTransaction(() => {
                // The first write takes the database's one write lock: no other connection adds a use after the check.
                const same = rows.every((r) =>
                    db.clearMediaPointer({ msgId: r.msgId, localPath: file, before: beforeMs, prunedAt: now }),
                );
                keep = !same || usedBesides(file, rows);
                if (keep) throw new Error("in use");
                drop();
            });
        } catch {
            if (keep) out.kept++;
            else out.failed++;
        }
    };

    let after = null;
    let sliceStart = performance.now();
    let told = 0;
    walk: for (;;) {
        const rows = stopped() ? [] : db.storedMediaOldestFirst({ after, before: beforeMs, limit: PAGE });
        if (!rows.length) break;
        after = rows[rows.length - 1];
        for (const row of rows) {
            if (out.bytes >= maxBytes || stopped()) break walk;
            const k = pathKey(row.localPath);
            let group = [row];
            if (uses.has(k)) {
                group = [...(waiting.get(k) ?? []), row];
                if (group.length < uses.get(k)) {
                    waiting.set(k, group);
                    continue;
                }
                waiting.delete(k);
            }
            for (const file of new Set(group.map((r) => r.localPath))) {
                const users = group.filter((r) => r.localPath === file);
                const extras = [];
                for (const r of users) extras.push(...(await extrasOf(r)));
                remove(file, users, extras);
            }
            if (performance.now() - sliceStart >= STORE_SLICE_MS) {
                if (Date.now() - told >= PROGRESS_EVERY_MS) {
                    told = Date.now();
                    onProgress({ done: Math.min(out.bytes, maxBytes), total: maxBytes });
                }
                await pause();
                sliceStart = performance.now();
            }
        }
        await pause();
        sliceStart = performance.now();
    }
    out.reachedMax = out.bytes >= maxBytes;
    out.stopped = !out.reachedMax && stopped();
    // Every row before the day was seen: what still waits is used by a message from that day on.
    if (!out.reachedMax && !out.stopped) out.kept += waiting.size;
    onProgress({ done: Math.min(out.bytes, maxBytes), total: maxBytes });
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
 * starts, asks about and may cancel. A purge nobody asks about for a minute stops. Its caller may have lost it (no answer
 * for a while) and start again: with the same bounds within an hour, it gets that purge's report instead of a second one
 * with the whole byte target again.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {object|null} [args.usageCache]
 * @param {(fn: () => Promise<any>) => Promise<any>} [args.exclusive] - runs it apart from the quota/retention pass
 *   (./storage-quota.js startStorageJobs)
 * @param {(line: string) => void} [args.log]
 * @param {() => number} [args.now]
 * @param {typeof purgeOldestMedia} [args.purge] - (tests)
 * @returns {{serve: (p: object) => {run: object}, idle: () => Promise<void>}}
 */
export function createMediaPurgeRunner({
    ownId,
    usageCache = null,
    exclusive = (fn) => fn(),
    log = () => {},
    now = Date.now,
    purge = purgeOldestMedia,
}) {
    let run = null;
    const refuse = (code, message) => Object.assign(new Error(message), { code });
    const view = () => {
        if (run.state !== "running") run.told = true;
        return { run: { id: run.id, state: run.state, progress: run.progress, report: run.report, error: run.error } };
    };
    /** Whether the last purge deleted something and ended with nobody told, and this start asks for the same again. */
    const lost = ({ before, maxBytes, dryRun }) =>
        run?.state === "done" &&
        run.report.bytes > 0 &&
        !run.told &&
        !run.cancelled &&
        !dryRun &&
        !run.bounds.dryRun &&
        run.bounds.before === before &&
        run.bounds.maxBytes === maxBytes &&
        now() - run.askedAt <= LOST_MS;

    const work = async (mine, { before, maxBytes, dryRun }) => {
        const stopped = () => mine.cancelled || now() - mine.askedAt > ABANDONED_MS;
        try {
            const report = await purge({
                ownId,
                before,
                maxBytes,
                dryRun,
                usageCache,
                stopped,
                onProgress: (p) => (mine.progress = p),
            });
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

    return {
        serve(p = {}) {
            if (p.action === "start") {
                const checked = checkMediaPurge(p, now());
                if (checked.error) throw refuse("INVALID_MEDIA_PURGE", checked.error);
                if (run?.state === "running")
                    throw refuse("PURGE_RUNNING", "a media purge runs for this account already");
                if (lost(checked.value)) return view();
                const mine = {
                    id: randomBytes(9).toString("base64url"),
                    state: "running",
                    progress: { done: 0, total: checked.value.maxBytes },
                    report: null,
                    error: null,
                    cancelled: false,
                    told: false,
                    bounds: checked.value,
                    askedAt: now(),
                };
                run = mine;
                mine.promise = exclusive(() => work(mine, checked.value));
                return view();
            }
            if (p.action !== "status" && p.action !== "cancel")
                throw refuse("INVALID_MEDIA_PURGE", "action is start, status or cancel");
            if (!run || run.id !== p.runId) throw refuse("PURGE_NOT_FOUND", "no such media purge on this daemon");
            run.askedAt = now();
            if (p.action === "cancel") run.cancelled = true;
            return view();
        },
        /** Wait for the purge that runs (tests). */
        idle: async () => run?.promise,
    };
}

/**
 * Run a purge on the account's daemon and wait for it.
 *
 * @param {(params: object) => Promise<object|null>} call - `POST /purge-media` on the daemon's channel
 * @param {{before: string, maxBytes: number, dryRun?: boolean}} args
 * @param {{onProgress?: (p: object) => void, stopped?: () => boolean, everyMs?: number}} [opts]
 * @returns {Promise<object|null>} the report; null when no daemon runs
 * @throws {Error} when the daemon refuses, fails, is too old to know this request, or stops answering
 */
export async function purgeMediaViaDaemon(
    call,
    { before, maxBytes, dryRun = false },
    { onProgress = () => {}, stopped = () => false, everyMs = 1000 } = {},
) {
    const failed = (r) => Object.assign(new Error(r?.error ?? "the daemon stopped"), r?.code ? { code: r.code } : {});
    const started = await call({ action: "start", before, maxBytes, dryRun });
    if (started === null) return null;
    if (!started.ok) throw failed(started);
    let run = started.run;
    let misses = 0;
    let cancelSent = false;
    while (run.state === "running") {
        onProgress(run.progress);
        await new Promise((r) => setTimeout(r, everyMs));
        const cancel = stopped() && !cancelSent;
        const r = await call({ action: cancel ? "cancel" : "status", runId: run.id });
        if (r?.ok) {
            cancelSent ||= cancel;
            misses = 0;
            run = r.run;
        } else if (r?.code || ++misses >= 5) throw failed(r);
    }
    if (run.state !== "done") throw failed(run);
    onProgress(run.progress);
    return run.report;
}

/**
 * Run a purge here, for an account whose daemon is stopped: under its `daemon.lock`, on its database, without a Zalo
 * session. The usage a daemon saved is dropped first and measured again at the end, so nobody plans the next deletion
 * by a figure from before this one, even when this process is killed.
 *
 * @param {object} args - as {@link purgeOldestMedia}, without `db`; `mediaRoot`: where media goes, when not under the
 *   account's folder
 * @returns {Promise<object>} the report
 */
export async function purgeMediaHere(args) {
    const { ownId, mediaRoot, dryRun = false, now = Date.now() } = args;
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
        dropSavedUsage(ownId);
        const report = await purgeOldestMedia(args);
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
