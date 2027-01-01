/**
 * Storage quotas and retention (at-rest phase 2, §5), the way zCloud treats a plan that ran out: the data is kept for a
 * grace period, and only then purged, oldest first.
 *
 * - **Usage** of an account: its message database (the pages in use), its media (./media-usage.js: its own files in
 *   every folder it saves to, each once, also in a folder other accounts use) and its webhook outbox. Measured by
 *   the daemon on its timer and after a purge; `db usage`, `account status`, `zalo_profile` and the admin API's
 *   `/zalo/admin/usage` show it. A daemon never walks its folders on its event loop: it keeps the figure in memory
 *   (`createUsageCache`), walks them with async calls in the background when it is older than 10 minutes, and moves it
 *   by the bytes downloads and purges write or remove in between.
 * - **Limits**: `quota.account.limit`, a user's `quota.user.limit` (its share, summed over the accounts it owns; a
 *   tenant's file sets the default per user), and a tenant's `quota.tenant.limit` shared by the accounts its
 *   `quota.tenant.accounts` lists. On one host the engine sums only the accounts it runs: for a tenant spread over
 *   several hosts the console is the source of truth (it reads `/zalo/admin/usage` and the `storage_quota` events,
 *   and pushes per-account caps). A member that cannot be measured (its config file does not parse) makes the sum
 *   unknown: its clock stands still and nothing is deleted for it, while the other limits go on.
 * - **Over the limit, caching goes on.** The state turns `over` (with `overSince`) and `storage_quota` events go to the
 *   webhook: `warn` (at `quota.warnAt`), `over`, `grace_ending` (7 days and 1 day before the purge), `purged`, and `ok`
 *   when usage is back under the limit (a raised limit, a renewal), which clears the grace clock.
 * - **After `quota.graceDays`** the purge removes stored media until usage is at or under the limit, as Zalo frees space:
 *   files that are also in the account's zCloud first (./cloud-proof.js), then the rest, the oldest first in each, and
 *   media without a date last. Never a file of the last `quota.keepMediaDays` (14) days, and never a message, unless
 *   `quota.purgeMessages` is on: then the oldest messages follow (their search entries and row MACs go with them,
 *   `secure_delete` zeroes the pages, the WAL is checkpointed), those of the last days again excepted. An account that
 *   stays over its limit says why (`overReason`). For a tenant, each account gives up its share of the excess, in
 *   proportion to its usage.
 * - **Age rules** (optional): `retention.messages` / `retention.media` = `keep` | `<N>d`, and `retention.outboxDead`
 *   (dead webhook deliveries, 30 days). The same purge applies them on the same timer (`retention.purgeEvery`, 6h).
 * - **Leftover files** (no message uses them) are counted once a day, and removed only with `retention.leftovers`
 *   (./media-leftovers.js).
 * - **The floor.** A purge raises `sync_state.retentionFloor`; no writer stores a message at or before it again, so a
 *   sync or a history fetch cannot bring back what was purged (src/core/db.js).
 *
 * The purge is delete-only (plus the prune marker that keeps a purged media file from being fetched again), and runs
 * only in the process that holds the account's daemon.lock: the daemon's timer, or `db purge` (through the daemon's
 * channel when one runs, else under the lock itself).
 *
 * Settings, lowest first: built-in defaults, `storage.json` (`quota`, `retention`, and `accounts.<ownId>` over them),
 * `ZALO_RETENTION_MESSAGES[_<ownId>]` / `ZALO_RETENTION_MEDIA[_<ownId>]`, then the runtime policy (./policy-store.js).
 */
import {
    copyFileSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    statfsSync,
} from "node:fs";
import { copyFile, lstat, mkdtemp, opendir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir, resolveMediaRoot } from "./credentials.js";
import { readStorageFile } from "./keystore/config.js";
import { isRepairCopy } from "./keystore/media-seal.js";
import {
    MEDIA_RULE,
    accountOfFile,
    accountOfFileAsync,
    anothersFile,
    drain,
    hostMediaRootsSteps,
    mediaWalks,
    otherMediaRoots,
} from "./media-usage.js";
import { accountMCPConfig } from "../mcp/mcp-config.js";
import { cloudProof } from "./cloud-proof.js";
import { createLeftoverJob, leftoverOf } from "./media-leftovers.js";
import { policyFor, policyProblem } from "./policy-layer.js";
import { parseBytes, parseDays } from "./policy-schema.js";
import { durationMs, resolveUploads } from "./deploy-policy.js";
import { getUploadStore } from "./upload-store.js";
import { knownAccountFileLimit } from "./zalo-file-limit.js";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import * as cacheDb from "./db.js";
import { checkLock } from "./lock.js";
import { hasOpenConnection, openDatabase } from "./sqlite.js";
import { purgeKeptGoneGroups, purgeKeptGoneGroupsSync } from "./group-exit.js";
import { STORE_SLICE_MS, stepPause } from "./sync-v2/slices.js";
import { performance } from "node:perf_hooks";
import { working } from "./loop-work.js";

const DAY_MS = 86_400_000;
/** The built-in defaults. */
export const QUOTA_DEFAULTS = Object.freeze({
    graceDays: 45,
    warnAt: 0.8,
    purgeOrder: "media-first",
    purgeMessages: false,
    keepMediaDays: 14,
    outboxDeadDays: 30,
    purgeEveryMs: 6 * 3_600_000,
});
/** The file a daemon keeps its quota state and last usage in (sizes and times only). */
export const QUOTA_STATE_FILE = "quota-state.json";

// ── Usage ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The size of a file, 0 when there is none. */
function fileSize(file) {
    try {
        return statSync(file).size;
    } catch {
        return 0;
    }
}

/**
 * The bytes of every file under a folder (no links followed).
 *
 * @param {string} dir
 * @param {{skipDir?: (dir: string) => boolean, skipFilesOf?: (dir: string) => boolean,
 *   counts?: (account: string|null) => boolean, skipRepairs?: boolean}} [walk] - what to leave out (./media-usage.js
 *   mediaWalks); `skipRepairs`, for media: the copy of a file under repair, which takes the file's place in a moment and
 *   must not bring a purge about
 * @returns {number}
 */
export function folderSize(dir, walk = {}) {
    const { skipDir, skipFilesOf, counts, skipRepairs } = walk;
    if (skipDir?.(dir)) return 0;
    const noFiles = skipFilesOf?.(dir) === true;
    let total = 0;
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) total += folderSize(p, walk);
        else if (!e.isFile() || noFiles || (skipRepairs && isRepairCopy(e.name))) continue;
        else if (!counts || counts(accountOfFile(p))) total += fileSize(p);
    }
    return total;
}

/** The bytes of a SQLite file with its WAL and shared-memory files, or its rollback journal (network filesystems). */
function sqliteSize(file) {
    return fileSize(file) + fileSize(`${file}-wal`) + fileSize(`${file}-shm`) + fileSize(`${file}-journal`);
}

/** The size of a file, 0 when there is none, without holding the event loop. */
async function fileSizeAsync(file) {
    try {
        return (await stat(file)).size;
    } catch {
        return 0;
    }
}

async function sqliteSizeAsync(file) {
    const parts = await Promise.all(["", "-wal", "-shm", "-journal"].map((x) => fileSizeAsync(`${file}${x}`)));
    return parts.reduce((a, b) => a + b, 0);
}

/**
 * {@link folderSize} without holding the event loop: every directory read and every `lstat` is an async call, and at
 * most `concurrency` folders are read at once, one file at a time each (so the walk never queues more than that many
 * requests ahead of the daemon's own file work). A folder or file that vanishes mid-walk counts 0. No links followed.
 *
 * @param {string} dir
 * @param {{concurrency?: number, skipDir?: (dir: string) => boolean, skipFilesOf?: (dir: string) => boolean,
 *   counts?: (account: string|null) => boolean, skipRepairs?: boolean, stopped?: () => boolean}} [opts] - `skipDir`
 *   to `skipRepairs` as {@link folderSize}; `stopped`: true ends the walk early, with what it had counted
 * @returns {Promise<number>}
 */
export async function folderSizeAsync(
    dir,
    { concurrency = 4, skipDir, skipFilesOf, counts, skipRepairs, stopped } = {},
) {
    let total = 0;
    const pending = [dir];
    let busy = 0;
    let done;
    const finished = new Promise((resolve) => {
        done = resolve;
    });
    const scan = async (d) => {
        if (stopped?.() || skipDir?.(d)) return;
        const noFiles = skipFilesOf?.(d) === true;
        let handle;
        try {
            handle = await opendir(d);
        } catch {
            return;
        }
        try {
            for await (const e of handle) {
                if (stopped?.()) return;
                const p = join(d, e.name);
                if (e.isDirectory()) {
                    pending.push(p);
                    pump();
                } else if (e.isFile() && !noFiles && !(skipRepairs && isRepairCopy(e.name))) {
                    if (counts && !counts(await accountOfFileAsync(p))) continue;
                    try {
                        // Read the size first: `total += await …` would add to the total as it was before the wait,
                        // dropping what the other folders added meanwhile.
                        const size = (await lstat(p)).size;
                        total += size;
                    } catch {
                        /* gone since the listing */
                    }
                }
            }
        } catch {
            /* the folder went away mid-read: what was counted stays */
        }
    };
    const pump = () => {
        while (busy < concurrency && pending.length) {
            busy++;
            scan(pending.pop()).finally(() => {
                busy--;
                if (!busy && !pending.length) done();
                else pump();
            });
        }
    };
    pump();
    await finished;
    return total;
}

/** Run steps to their end, the event loop handed back in between. */
async function drainAsync(steps) {
    for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
        await stepPause();
    }
}

/**
 * One account's storage, by part. Its media is what ./media-usage.js counts as its own.
 *
 * @param {string} ownId
 * @param {{mediaRoot?: string|null, dbBytes?: number|null, host?: Map<string, object>}} [opts] - `dbBytes`: the
 *   database's used bytes when the caller holds it open (the pages in use, which a purge lowers at once; the file keeps
 *   its size until a VACUUM); otherwise the file sizes. `mediaRoot`: the folder the caller's server saves into, or null.
 *   Left out, the account's config names it, and has to be readable. `host`: every account's folders
 *   (./media-usage.js hostMediaRootsSteps), for a caller that measures several
 * @returns {{accountId: string, db: number, media: number, outbox: number, uploads: number, total: number,
 *   measuredAt: number, mediaRule: number}}
 * @throws {Error} `mediaRoot` was left out and the account's config cannot be read
 */
export function measureUsage(ownId, { mediaRoot, dbBytes = null, host = drain(hostMediaRootsSteps()) } = {}) {
    const dir = getAccountDir(String(ownId));
    const media = mediaWalks(ownId, { mediaRoot, host }).reduce((sum, w) => sum + folderSize(w.dir, w), 0);
    const db = Number.isFinite(dbBytes) ? dbBytes : sqliteSize(join(dir, "zalo.db"));
    const outbox = sqliteSize(join(dir, "webhook-outbox.db"));
    // Files callers uploaded for sends (src/core/upload-store.js): kept a day, under their own quota, counted here too.
    const uploads = folderSize(join(dir, "uploads"));
    return {
        accountId: String(ownId),
        db,
        media,
        outbox,
        uploads,
        total: db + media + outbox + uploads,
        measuredAt: Date.now(),
        mediaRule: MEDIA_RULE,
    };
}

/**
 * {@link measureUsage} without holding the event loop: the media and upload folders are walked with
 * {@link folderSizeAsync}, and the database and outbox files are sized with async calls. What a daemon measures with
 * ({@link createUsageCache}): on a shared network volume the synchronous walk held a daemon's loop for seconds.
 *
 * @param {string} ownId
 * @param {{mediaRoot?: string|null, dbBytes?: number|null, concurrency?: number, host?: Map<string, object>,
 *   stopped?: () => boolean}} [opts] - `stopped`: true ends the walks early; the figure is then too low, not to be kept
 * @returns {Promise<ReturnType<typeof measureUsage>>}
 */
export async function measureUsageAsync(ownId, { mediaRoot, dbBytes = null, concurrency, host = null, stopped } = {}) {
    const dir = getAccountDir(String(ownId));
    const walks = mediaWalks(ownId, { mediaRoot, host: host ?? (await drainAsync(hostMediaRootsSteps())) });
    const mediaBytes = async () => {
        let sum = 0;
        for (const w of walks) sum += await folderSizeAsync(w.dir, { ...w, concurrency, stopped });
        return sum;
    };
    const [db, media, outbox, uploads] = await Promise.all([
        Number.isFinite(dbBytes) ? dbBytes : sqliteSizeAsync(join(dir, "zalo.db")),
        mediaBytes(),
        sqliteSizeAsync(join(dir, "webhook-outbox.db")),
        folderSizeAsync(join(dir, "uploads"), { concurrency, stopped }),
    ]);
    return {
        accountId: String(ownId),
        db,
        media,
        outbox,
        uploads,
        total: db + media + outbox + uploads,
        measuredAt: Date.now(),
        mediaRule: MEDIA_RULE,
    };
}

// ── The daemon's usage cache ────────────────────────────────────────────────────────────────────────────────────────

/** How old a daemon's measured usage may be before a reader starts a new walk in the background. */
export const USAGE_TTL_MS = 10 * 60_000;

/** The usage caches of the daemons in this process, by account ({@link startUsageCache}). */
const usageCaches = new Map();

/**
 * The running daemon's usage cache for an account in this process, or null (a CLI process has none). Without an id,
 * the one cache when exactly one is registered (a daemon runs one account).
 *
 * @param {string} [ownId]
 * @returns {object|null}
 */
export function usageCacheFor(ownId) {
    if (ownId !== undefined && ownId !== null) return usageCaches.get(String(ownId)) ?? null;
    return usageCaches.size === 1 ? [...usageCaches.values()][0] : null;
}

/**
 * Move a daemon's cached usage by bytes just written or removed (a media download, a purge), so the figure stays honest
 * between walks; the next walk sets it exactly. Nothing happens in a process without a cache (the CLI).
 *
 * @param {number} delta - bytes added (positive) or removed (negative)
 * @param {{ownId?: string, part?: "media"|"uploads"|"outbox"}} [opts]
 */
export function noteUsageBytes(delta, { ownId, part = "media" } = {}) {
    usageCacheFor(ownId)?.adjust(part, delta);
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
/**
 * The usage a daemon saved, when its media was counted by today's rule. 4.8 and older counted whole folders, which is the
 * same figure only for an account that saves nowhere but in its own folder, alone.
 *
 * @param {string} ownId
 * @param {object|null} usage - from {@link readQuotaState}
 * @param {string|null} [mediaRoot] - as {@link measureUsage}
 * @param {() => Map<string, object>} [host] - {@link hostMediaRootsSteps}, read when it is needed
 * @returns {object|null} null: measure it
 */
function savedUsage(ownId, usage, mediaRoot, host = () => drain(hostMediaRootsSteps())) {
    if (!Number.isFinite(usage?.total)) return null;
    if (usage.mediaRule === MEDIA_RULE) return usage;
    try {
        const walks = mediaWalks(ownId, { mediaRoot, host: host() });
        return walks.length === 1 && !walks[0].counts ? usage : null;
    } catch {
        return null; // its config cannot be read: which folder that figure counted is not known
    }
}

/** A usage without its `stale` flag (what is saved, and what the pass reports). */
const withoutStale = (u) => {
    const plain = { ...u };
    delete plain.stale;
    return plain;
};

/**
 * A daemon's storage usage, answered at once from memory. The database's bytes are live (`dbBytes()`, the pages in
 * use: cheap); media, uploads and the outbox come from the last walk ({@link measureUsageAsync}), moved by
 * {@link noteUsageBytes} as downloads and purges go. A reader of a figure older than `ttlMs` starts one walk in the
 * background (never two at once) and gets the figure it has, marked `stale: true`. The first figure is the one the
 * daemon left in `quota-state.json`; each walk writes its result back there (the fleet controller, `fleet purge` and a
 * tenant's other members read it).
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {string|null} [args.mediaRoot] - as {@link measureUsage}: left out, the account's config names it
 * @param {(() => number)|null} [args.dbBytes] - the open database's used bytes
 * @param {number} [args.ttlMs]
 * @param {() => number} [args.now]
 * @param {(opts: object) => Promise<object>} [args.measure] - the walk (tests)
 * @param {boolean} [args.persist=true] - write each walk's figure into quota-state.json
 * @param {(line: string) => void} [args.log]
 * @returns {object} the cache: `snapshot`, `refresh`, `adjust`, `measured`, `measuring`, `walks`, `settled`
 */
export function createUsageCache({
    ownId,
    mediaRoot,
    dbBytes = null,
    ttlMs = USAGE_TTL_MS,
    now = Date.now,
    measure = null,
    persist = true,
    log = () => {},
}) {
    const id = String(ownId);
    const dir = getAccountDir(id);
    const seed = savedUsage(id, readQuotaState(dir).usage, mediaRoot);
    let figure =
        seed !== null
            ? {
                  db: num(seed.db),
                  media: num(seed.media),
                  outbox: num(seed.outbox),
                  uploads: num(seed.uploads),
                  measuredAt: num(seed.measuredAt),
              }
            : null;
    let inflight = null;
    let walks = 0;
    const walk = measure ?? ((o) => measureUsageAsync(id, o));
    const liveDb = () => {
        try {
            const n = typeof dbBytes === "function" ? dbBytes() : null;
            return Number.isFinite(n) ? n : null;
        } catch {
            return null;
        }
    };
    const cache = {
        ownId: id,
        /** How many walks this cache started. */
        walks: () => walks,
        /** Whether a walk is running. */
        measuring: () => inflight !== null,
        /** Whether there is any figure yet. */
        measured: () => figure !== null,
        /** Walk now, or join the walk already running; resolves to the new figure. */
        refresh() {
            if (inflight) return inflight;
            walks++;
            const started = now();
            inflight = (async () => {
                try {
                    const u = await working("measuring the storage", () => walk({ mediaRoot, dbBytes: liveDb() }));
                    figure = {
                        db: num(u.db),
                        media: num(u.media),
                        outbox: num(u.outbox),
                        uploads: num(u.uploads),
                        measuredAt: now(),
                    };
                    const took = now() - started;
                    if (took >= 5000)
                        log(`[storage] measured usage in ${Math.round(took / 1000)} s (in the background)`);
                    if (persist) {
                        try {
                            saveUsage(dir, cache.snapshot({ refresh: false }));
                        } catch (e) {
                            log(`[storage] could not save the measured usage: ${e.message}`);
                        }
                    }
                    return figure;
                } finally {
                    inflight = null;
                }
            })();
            return inflight;
        },
        /**
         * The usage now, from memory, or null before any figure exists. A stale or missing figure starts one
         * background walk unless `refresh` is false.
         *
         * @param {{dbBytes?: number|null, refresh?: boolean}} [opts] - `dbBytes`: the caller's own reading
         * @returns {{accountId: string, db: number, media: number, outbox: number, uploads: number, total: number,
         *   measuredAt: number, stale: boolean}|null}
         */
        snapshot({ dbBytes: given = null, refresh = true } = {}) {
            const stale = !figure || now() - figure.measuredAt > ttlMs;
            if (stale && refresh && !inflight) {
                cache.refresh().catch((e) => log(`[storage] measuring usage failed: ${e.message}`));
            }
            if (!figure) return null;
            const db = Number.isFinite(given) ? given : (liveDb() ?? figure.db);
            return {
                accountId: id,
                db,
                media: figure.media,
                outbox: figure.outbox,
                uploads: figure.uploads,
                total: db + figure.media + figure.outbox + figure.uploads,
                measuredAt: figure.measuredAt,
                mediaRule: MEDIA_RULE,
                stale,
            };
        },
        /**
         * Move one part by bytes written or removed.
         *
         * @param {"media"|"uploads"|"outbox"} part
         * @param {number} delta
         */
        adjust(part, delta) {
            const d = Number(delta);
            if (!figure || !Number.isFinite(d) || !["media", "uploads", "outbox"].includes(part)) return;
            figure[part] = Math.max(0, figure[part] + d);
        },
        /** The running walk, or the current figure. */
        settled: () => inflight ?? Promise.resolve(figure),
    };
    return cache;
}

/**
 * Start a daemon's usage cache ({@link createUsageCache}) and register it, so every reader in this process
 * ({@link describeStorage}, {@link checkDiskRoom}, the storage pass; downloads and purges through
 * {@link noteUsageBytes}) uses it instead of walking the disk on the event loop. With no figure yet, a first walk
 * starts in the background, and a figure older than the TTL is walked again on a timer. `stop()` unregisters it and
 * stops the timer.
 *
 * @param {Parameters<typeof createUsageCache>[0] & {checkEveryMs?: number}} args - `checkEveryMs`: how often the
 *   timer looks (default the TTL; 0: no timer)
 * @returns {object} the cache, with `stop()`
 */
export function startUsageCache(args) {
    const cache = createUsageCache(args);
    usageCaches.set(cache.ownId, cache);
    if (!cache.measured()) cache.refresh().catch((e) => args.log?.(`[storage] measuring usage failed: ${e.message}`));
    // A figure older than the TTL is walked again on its own, not only when someone reads it: the fleet controller
    // and SAGENT read the saved figure (quota-state.json), never the cache, so files written beside the daemon (a
    // `sync-media` run from the CLI) were not counted until an account's usage page was opened (2026-12-21: 84 MB
    // shown for 138 MB). `snapshot()` starts the walk when the figure is stale; the timer only asks.
    const every = Number.isFinite(args.checkEveryMs) ? args.checkEveryMs : USAGE_TTL_MS;
    const timer = every > 0 ? setInterval(() => cache.snapshot(), every) : null;
    timer?.unref?.();
    cache.stop = () => {
        if (timer) clearInterval(timer);
        if (usageCaches.get(cache.ownId) === cache) usageCaches.delete(cache.ownId);
    };
    return cache;
}

/** Write a measured usage into quota-state.json, keeping the rest (read and written in one synchronous step). */
function saveUsage(accountDir, usage) {
    if (!usage) return;
    let raw = {};
    try {
        raw = JSON.parse(readFileSync(join(accountDir, QUOTA_STATE_FILE), "utf8")) ?? {};
    } catch {
        raw = {};
    }
    writeQuotaState(accountDir, { ...raw, usage: withoutStale(usage) });
}

/**
 * Forget the usage a daemon saved, keeping the rest of the state: {@link hostUsage} then measures the account's files.
 *
 * @param {string} ownId
 */
export function dropSavedUsage(ownId) {
    const dir = getAccountDir(String(ownId));
    if (existsSync(join(dir, QUOTA_STATE_FILE))) writeQuotaState(dir, { ...readQuotaState(dir), usage: null });
}

/**
 * Keep what a media purge (./media-purge.js) did: `lastPurge`, and the usage measured after it. The quota clocks are
 * not touched.
 *
 * @param {string} ownId
 * @param {{freedBytes: number, now?: number, usage?: object|null}} o - `usage`: absent, the saved one stays
 */
export function recordMediaPurge(ownId, { freedBytes, now = Date.now(), usage = null }) {
    const dir = getAccountDir(String(ownId));
    const state = readQuotaState(dir);
    writeQuotaState(dir, {
        ...state,
        usage: usage ?? state.usage,
        lastPurge: freedBytes > 0 ? { at: new Date(now).toISOString(), freedBytes } : state.lastPurge,
    });
}

/** The bytes in use of a database file, by a read-only connection. */
function usedBytesOf(file, accountDir) {
    const db = openDatabase(file, { readonly: true, accountDir });
    try {
        const pages = Number(db.pragma("page_count", { simple: true })) || 0;
        const free = Number(db.pragma("freelist_count", { simple: true })) || 0;
        return Math.max(0, pages - free) * (Number(db.pragma("page_size", { simple: true })) || 0);
    } finally {
        db.close();
    }
}

/** {@link usedBytesFromCopy} with the copy made by async calls (the files sit on the shared volume). */
async function usedBytesFromCopyAsync(dir, scratch) {
    if (hasOpenConnection(join(dir, "zalo.db"))) return usedBytesOf(join(dir, "zalo.db"));
    const tmp = await mkdtemp(join(scratch, ".usage-"));
    try {
        const copy = join(tmp, "zalo.db");
        await copyFile(join(dir, "zalo.db"), copy);
        await copyFile(join(dir, "zalo.db-wal"), `${copy}-wal`).catch(() => {});
        return usedBytesOf(copy, dir);
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

/** What a sum gets for a member that cannot be measured: no figure (`total: null`), and one line that names it. */
function unknownMember(id, who, e, log) {
    const error = e?.message ?? String(e);
    log(`[storage] ${who} cannot be measured (${error}): its shared limit is not judged and deletes nothing this time`);
    return { accountId: String(id), db: 0, media: 0, outbox: 0, uploads: 0, total: null, method: "unknown", error };
}

/** The figure of a running member whose saved media was counted by an older rule: that part measured again. */
const withMedia = (usage, { media }) => ({
    ...usage,
    media,
    total: num(usage.db) + media + num(usage.outbox) + num(usage.uploads),
    method: "daemon",
});

/**
 * {@link memberUsage} without holding the event loop (the copy and the media walk are async), for a daemon's pass.
 *
 * @param {string} id
 * @param {{log?: (line: string) => void, context?: string, scratch?: string, host?: Map<string, object>}} [opts]
 * @returns {Promise<object>}
 */
export async function memberUsageAsync(id, { log = () => {}, context = "", scratch = tmpdir(), host } = {}) {
    const dir = getAccountDir(String(id));
    const state = readQuotaState(dir);
    const running = checkLock(dir).locked && Number.isFinite(state.usage?.total);
    const who = `${context ? `${context}: ` : ""}account ${id}`;
    try {
        // Its config reads. Before any figure is taken, a saved one too: another account's data may go by the sum.
        otherMediaRoots(id);
        const saved = running ? savedUsage(id, state.usage, undefined, host && (() => host)) : null;
        if (saved) return { ...saved, method: "daemon" };
        if (running) return withMedia(state.usage, await measureUsageAsync(id, { host }));
    } catch (e) {
        return unknownMember(id, who, e, log);
    }
    let dbBytes;
    try {
        dbBytes = await usedBytesFromCopyAsync(dir, scratch);
    } catch (e) {
        const error = e?.code || e?.message || String(e);
        log(`[storage] ${who}: its daemon is not running and its database did not open (${error}); counted file sizes`);
        return { ...(await measureUsageAsync(id, { host })), method: "files", error };
    }
    log(`[storage] ${who}: its daemon is not running; measured its database read-only and its media folder`);
    return { ...(await measureUsageAsync(id, { dbBytes, host })), method: "db" };
}

/**
 * The usage of the other members of the account's user and tenants, measured without holding the loop, for
 * {@link runStoragePass}'s `peers` (a daemon's timer measures them first, then runs the pass).
 *
 * @param {string} ownId
 * @param {{log?: (line: string) => void, scratch?: string}} [opts]
 * @returns {Promise<Map<string, object>>}
 */
export async function measurePeersAsync(ownId, { log = () => {}, scratch } = {}) {
    const quota = resolveQuota(ownId);
    const own = String(ownId);
    const groups = [
        ...(quota.user ? [[`user ${quota.user.id}`, quota.user.accounts]] : []),
        ...quota.tenants.map((t) => [`tenant ${t.id}`, t.accounts]),
    ];
    const peers = new Map();
    let host = null;
    for (const [context, ids] of groups) {
        for (const id of ids.map(String)) {
            if (id === own || peers.has(id) || !existsSync(getAccountDir(id))) continue;
            host ??= await drainAsync(hostMediaRootsSteps());
            try {
                const opts = { log, context, scratch: scratch ?? getAccountDir(own), host };
                peers.set(id, await memberUsageAsync(id, opts));
            } catch (e) {
                peers.set(id, unknownMember(id, `${context}: account ${id}`, e, log));
            }
        }
    }
    return peers;
}

/**
 * The bytes in use of an account's database, read from a copy: a reader opening the database itself in WAL mode
 * creates its `-wal` / `-shm` files, which would be a write into the other account's folder. The copy (the file and
 * its WAL, still encrypted) goes into a private temporary folder, is opened read-only with the account's own keys
 * (same host, same provider), and is removed. One this process has open is asked itself: copying it would drop the
 * process's locks on it (./sqlite.js).
 *
 * @param {string} dir - the account's folder
 * @param {string} scratch - where the temporary folder goes
 * @returns {number}
 */
function usedBytesFromCopy(dir, scratch) {
    if (hasOpenConnection(join(dir, "zalo.db"))) return usedBytesOf(join(dir, "zalo.db"));
    const tmp = mkdtempSync(join(scratch, ".usage-"));
    try {
        const copy = join(tmp, "zalo.db");
        copyFileSync(join(dir, "zalo.db"), copy);
        if (existsSync(join(dir, "zalo.db-wal"))) copyFileSync(join(dir, "zalo.db-wal"), `${copy}-wal`);
        return usedBytesOf(copy, dir);
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

/**
 * The usage of another account of a tenant, on this host, for the tenant's sum.
 *
 * - Its daemon runs (it holds daemon.lock) and published a measurement: that (`method: "daemon"`).
 * - Otherwise its last `quota-state.json` may be days old, so it is measured now the way a daemon measures: the pages
 *   in use of its `zalo.db`, opened read-only with its own keys (from a copy, {@link usedBytesFromCopy}), plus its
 *   media and outbox (`method: "db"`). When that fails (no key here, `IN_USE`, a plaintext or damaged file), the file
 *   sizes (`method: "files"`, with `error`).
 * - Its config cannot be read, so where its media lies is not known: no figure (`method: "unknown"`, `total: null`).
 *
 * Nothing in the other account's folder is written, created or removed.
 *
 * @param {string} id
 * @param {{log?: (line: string) => void, context?: string, scratch?: string, host?: Map<string, object>}} [opts] -
 *   `context` names the caller in the log line; `scratch` is where the temporary copy goes (the caller's own account
 *   folder; else the OS temp folder); `host` as {@link measureUsage}
 * @returns {{accountId: string, db: number, media: number, outbox: number, total: number|null, measuredAt: number,
 *   method: "daemon"|"db"|"files"|"unknown", error?: string}}
 */
export function memberUsage(id, { log = () => {}, context = "", scratch = tmpdir(), host } = {}) {
    const dir = getAccountDir(String(id));
    const state = readQuotaState(dir);
    const running = checkLock(dir).locked && Number.isFinite(state.usage?.total);
    const who = `${context ? `${context}: ` : ""}account ${id}`;
    try {
        // Its config reads. Before any figure is taken, a saved one too: another account's data may go by the sum.
        otherMediaRoots(id);
        const saved = running ? savedUsage(id, state.usage, undefined, host && (() => host)) : null;
        if (saved) return { ...saved, method: "daemon" };
        if (running) return withMedia(state.usage, measureUsage(id, { host }));
    } catch (e) {
        return unknownMember(id, who, e, log);
    }
    let dbBytes;
    try {
        dbBytes = usedBytesFromCopy(dir, scratch);
    } catch (e) {
        const error = e?.code || e?.message || String(e);
        log(`[storage] ${who}: its daemon is not running and its database did not open (${error}); counted file sizes`);
        return { ...measureUsage(id, { host }), method: "files", error };
    }
    log(`[storage] ${who}: its daemon is not running; measured its database read-only and its media folder`);
    return { ...measureUsage(id, { dbBytes, host }), method: "db" };
}

// ── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Whether a number of days that protects data is one: what is not would fall back to fewer days than were meant. */
const isDays = (v) => (Number.isInteger(v) && v >= 0) || (typeof v === "string" && /^\d+$/.test(v.trim()));

/**
 * Why the storage rules of an account are not all known now: storage.json, or a file of the runtime policy, cannot be
 * read, or storage.json holds something else than days where days protect data. The defaults would then stand in for a
 * longer grace period or more days kept, so nothing is deleted by any rule until it is mended. A policy file that a
 * daemon has read before keeps counting as it was.
 *
 * @param {string} ownId
 * @param {{policy?: object|null}} [opts] - `policy`: pin the live policy (tests)
 * @returns {string|null}
 */
export function storageRulesProblem(ownId, { policy } = {}) {
    let file;
    try {
        file = readStorageFile();
    } catch (e) {
        return e.message;
    }
    const isObject = (v) => v === undefined || v === null || (typeof v === "object" && !Array.isArray(v));
    const own = isObject(file.accounts) ? file.accounts?.[String(ownId)] : null;
    if (!isObject(file.accounts) || !isObject(own)) return "storage.json `accounts` is not an object per account";
    for (const [at, layer] of [
        ["", file],
        [`accounts.${ownId}.`, own ?? {}],
    ]) {
        for (const part of ["quota", "retention"])
            if (!isObject(layer[part])) return `storage.json ${at}${part} is not an object`;
        for (const key of ["graceDays", "keepMediaDays"]) {
            const v = layer.quota?.[key];
            const fits = key === "graceDays" ? isDays(v) : Number.isInteger(v) && v >= 0;
            if (v !== undefined && v !== null && v !== "" && !fits)
                return `storage.json ${at}quota.${key} ${JSON.stringify(v)} is not a whole number of days`;
        }
    }
    return policy === undefined ? policyProblem(ownId) : null;
}

/**
 * Stop before anything is deleted while {@link storageRulesProblem} names a problem.
 *
 * @param {string} ownId
 * @param {{policy?: object|null}} [opts]
 * @throws {Error} code `CONFIG_UNREADABLE`
 */
export function assertStorageRules(ownId, opts) {
    const problem = storageRulesProblem(ownId, opts);
    if (problem) throw Object.assign(new Error(`${problem}: nothing was deleted`), { code: "CONFIG_UNREADABLE" });
}

/** storage.json's settings for one account (`accounts.<ownId>` over the top level); {} when it cannot be read. */
function storageSettings(ownId) {
    let file = {};
    try {
        file = readStorageFile();
    } catch {
        return {};
    }
    const own = file.accounts?.[String(ownId)] ?? {};
    return {
        quota: { ...(file.quota ?? {}), ...(own.quota ?? {}) },
        retention: { ...(file.retention ?? {}), ...(own.retention ?? {}) },
    };
}

const pick = (...layers) => {
    for (const [value, source] of layers)
        if (value !== undefined && value !== null && value !== "") return [value, source];
    return [undefined, "default"];
};
const limitOf = (value) => {
    const b = parseBytes(value);
    return b === "unlimited" || b === null ? null : b;
};

/**
 * The quota of one account, and its tenants' (on this host).
 *
 * @param {string} ownId
 * @param {{policy?: object|null}} [opts] - `policy`: pin the live policy (tests); null for none
 * @returns {{accountLimit: number|null, source: string, graceDays: number, warnAt: number, purgeOrder: string,
 *   purgeMessages: boolean, keepMediaDays: number,
 *   tenants: Array<{id: string, limit: number|null, accounts: string[]}>,
 *   user: {id: string, limit: number, accounts: string[]}|null}}
 */
export function resolveQuota(ownId, { policy } = {}) {
    const live = policy === undefined ? policyFor(ownId) : policy;
    const file = storageSettings(ownId).quota ?? {};
    const lq = live?.quota ?? {};
    const [limit, source] = pick([lq.account?.limit, "policy"], [file.account?.limit, "storage.json"]);
    const [grace] = pick([lq.graceDays, "policy"], [file.graceDays, "storage.json"]);
    const [warn] = pick([lq.warnAt, "policy"], [file.warnAt, "storage.json"]);
    const graceDays = Number.isInteger(Number(grace)) && Number(grace) >= 0 ? Number(grace) : QUOTA_DEFAULTS.graceDays;
    const warnAt = Number(warn) > 0 && Number(warn) <= 1 ? Number(warn) : QUOTA_DEFAULTS.warnAt;
    const [messages, from] = pick([lq.purgeMessages, "policy"], [file.purgeMessages, "storage.json"]);
    const [keep, keepFrom] = pick([lq.keepMediaDays, "policy"], [file.keepMediaDays, "storage.json"]);
    // A value that is not understood deletes nothing more than the default does.
    const bad = (src, key, v, what) => console.error(`[quota] ${src} quota.${key} ${JSON.stringify(v)} is not ${what}`);
    if (messages !== undefined && typeof messages !== "boolean")
        bad(from, "purgeMessages", messages, "true or false; messages stay");
    const wholeDays = Number.isInteger(keep) && keep >= 0;
    if (keep !== undefined && !wholeDays)
        bad(keepFrom, "keepMediaDays", keep, `a whole number of days; ${QUOTA_DEFAULTS.keepMediaDays} are kept`);
    return {
        accountLimit: limitOf(limit),
        source,
        graceDays,
        warnAt,
        purgeOrder: "media-first",
        purgeMessages: messages === true,
        keepMediaDays: wholeDays ? keep : QUOTA_DEFAULTS.keepMediaDays,
        tenants: tenantQuotas(ownId),
        user: userQuota(ownId),
    };
}

/** The free space kept on the account's disk when nothing sets one: restores and downloads stop short of it. */
export const DEFAULT_MIN_FREE = "2GB";

/**
 * The free space a restore or a download must leave on the account's disk: `ZALO_STORAGE_MIN_FREE`, else the policy's
 * or storage.json's `quota.minFree` (`accounts.<ownId>` over the top level), else {@link DEFAULT_MIN_FREE}. `0` turns the check off.
 *
 * @param {string} ownId
 * @param {{env?: object}} [opts]
 * @returns {number} bytes
 */
export function resolveMinFree(ownId, { env = process.env } = {}) {
    const [value] = pick(
        [env.ZALO_STORAGE_MIN_FREE, "env"],
        [policyFor(ownId)?.quota?.minFree, "policy"],
        [storageSettings(ownId).quota?.minFree, "storage.json"],
    );
    if (value === undefined) return parseBytes(DEFAULT_MIN_FREE);
    if (String(value).trim() === "0") return 0;
    const b = parseBytes(value);
    return typeof b === "number" ? b : parseBytes(DEFAULT_MIN_FREE);
}

/**
 * Whether there is room to store more for an account: the disk keeps its reserve ({@link resolveMinFree}) after
 * `addedBytes`, and the account stays within its quota when one is set. Used before a login's restore and while
 * media downloads, so neither fills the disk.
 *
 * @param {string} ownId
 * @param {object} [opts]
 * @param {string|null} [opts.mediaRoot] - where media goes, when not under the account folder
 * @param {number} [opts.addedBytes=0] - bytes about to be (or already) written since `usedBytes` was measured
 * @param {number|null} [opts.usedBytes] - the account's usage, when the caller measured it (else measured here, only
 *   when a quota is set)
 * @param {object} [opts.env]
 * @param {(dir: string) => {bavail: number|bigint, bsize: number|bigint}} [opts.statfs] - (tests)
 * @returns {{ok: boolean, reason: "disk"|"quota"|null, freeBytes: number|null, minFreeBytes: number,
 *   limitBytes: number|null, usedBytes: number|null, message: string|null}}
 */
export function checkDiskRoom(
    ownId,
    { mediaRoot = null, addedBytes = 0, usedBytes = null, env = process.env, statfs = statfsSync } = {},
) {
    const dir = getAccountDir(String(ownId));
    const minFreeBytes = resolveMinFree(ownId, { env });
    let freeBytes = null;
    for (const d of new Set([dir, resolveMediaRoot(dir, mediaRoot)])) {
        try {
            const fs = statfs(existsSync(d) ? d : dir);
            const free = Number(fs.bavail) * Number(fs.bsize);
            freeBytes = freeBytes === null ? free : Math.min(freeBytes, free);
        } catch {
            /* statfs unsupported here: no disk check */
        }
    }
    const added = Math.max(0, Number(addedBytes) || 0);
    const mb = (n) => `${Math.floor(n / 1e6)} MB`;
    if (freeBytes !== null && minFreeBytes > 0 && freeBytes - added < minFreeBytes) {
        return {
            ok: false,
            reason: "disk",
            freeBytes,
            minFreeBytes,
            limitBytes: null,
            usedBytes,
            message: `the disk has ${mb(freeBytes)} free and ${mb(minFreeBytes)} is kept free (quota.minFree)`,
        };
    }
    const limitBytes = resolveQuota(ownId).accountLimit;
    if (limitBytes !== null) {
        // A daemon answers from its usage cache (no walk on its event loop); the CLI measures.
        const cached = Number.isFinite(usedBytes) ? null : usageCacheFor(ownId)?.snapshot();
        const used = Number.isFinite(usedBytes)
            ? usedBytes
            : Number.isFinite(cached?.total)
              ? cached.total
              : measureUsage(ownId, { mediaRoot }).total;
        if (used + added >= limitBytes) {
            return {
                ok: false,
                reason: "quota",
                freeBytes,
                minFreeBytes,
                limitBytes,
                usedBytes: used,
                message: `the account uses ${mb(used + added)} of its ${mb(limitBytes)} quota`,
            };
        }
        return { ok: true, reason: null, freeBytes, minFreeBytes, limitBytes, usedBytes: used, message: null };
    }
    return { ok: true, reason: null, freeBytes, minFreeBytes, limitBytes: null, usedBytes, message: null };
}

/** The tenants (from the policy store) that list this account and set a limit. Loaded lazily to keep imports light. */
let tenantLookup = () => [];
/**
 * Install the lookup of an account's tenants (the policy store does, when loaded).
 *
 * @param {(ownId: string) => Array<{id: string, policy: object}>} fn
 */
export function setTenantLookup(fn) {
    tenantLookup = typeof fn === "function" ? fn : () => [];
}
/** The owning user's share (from the policy store), or null. */
let userLookup = () => null;
/**
 * Install the lookup of an account's owning user and its `quota.user.limit` (the policy store does, when loaded).
 *
 * @param {(ownId: string) => ({id: string, limit: unknown, accounts: string[]}|null)} fn
 */
export function setUserLookup(fn) {
    userLookup = typeof fn === "function" ? fn : () => null;
}
function userQuota(ownId) {
    const u = userLookup(String(ownId));
    const limit = u ? limitOf(u.limit) : null;
    return u && limit !== null ? { id: u.id, limit, accounts: (u.accounts ?? []).map(String) } : null;
}
function tenantQuotas(ownId) {
    return tenantLookup(String(ownId))
        .map((t) => ({
            id: t.id,
            limit: limitOf(t.policy?.quota?.tenant?.limit),
            // The tenant's whole membership: its users' accounts (quota counts toward the owner) and the legacy list.
            accounts: (t.accounts ?? t.policy?.quota?.tenant?.accounts ?? []).map(String),
        }))
        .filter((t) => t.limit !== null);
}

/**
 * The retention rules of one account.
 *
 * @param {string} ownId
 * @param {{env?: NodeJS.ProcessEnv, policy?: object|null}} [opts]
 * @returns {{messagesDays: number|null, mediaDays: number|null, leftoverDays: number|null, outboxDeadDays: number|null,
 *   purgeEveryMs: number,
 *   sources: Record<string, string>}} `null` days: keep
 */
export function resolveRetention(ownId, { env = process.env, policy } = {}) {
    const live = policy === undefined ? policyFor(ownId) : policy;
    const lr = live?.retention ?? {};
    const file = storageSettings(ownId).retention ?? {};
    const id = String(ownId);
    const envOf = (name) => [
        [env?.[`${name}_${id}`], `${name}_${id}`],
        [env?.[name], name],
    ];
    const keepOr = (value) => (String(value).trim().toLowerCase() === "keep" ? null : parseDays(value));
    const sources = {};
    const rule = (key, envName) => {
        const [v, src] = pick([lr[key], "policy"], ...(envName ? envOf(envName) : []), [file[key], "storage.json"]);
        sources[key] = src;
        if (v === undefined) return undefined;
        const r = keepOr(v);
        if (r === null && String(v).trim().toLowerCase() !== "keep") {
            console.error(`[retention] ${src} retention.${key} "${v}" is not "keep" or <N>d; keeping everything`);
        }
        return r;
    };
    const messagesDays = rule("messages", "ZALO_RETENTION_MESSAGES") ?? null;
    const mediaDays = rule("media", "ZALO_RETENTION_MEDIA") ?? null;
    const leftoverDays = rule("leftovers") ?? null;
    const outbox = rule("outboxDead");
    const [every, everySrc] = pick([lr.purgeEvery, "policy"], [file.purgeEvery, "storage.json"]);
    sources.purgeEvery = everySrc;
    const everyMs = durationMs(every);
    return {
        messagesDays,
        mediaDays,
        leftoverDays,
        outboxDeadDays: outbox === undefined ? QUOTA_DEFAULTS.outboxDeadDays : outbox,
        purgeEveryMs: everyMs && everyMs >= 60_000 ? everyMs : QUOTA_DEFAULTS.purgeEveryMs,
        sources,
    };
}

// ── State and events ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The quota state a daemon left (its last usage and level), or an empty one.
 *
 * @param {string} accountDir
 * @returns {{usage: object|null, account: object, tenants: Record<string, object>, users: Record<string, object>,
 *   lastPurge: object|null,
 *   lastPass: {at: string}|null}} `lastPass`: the last pass that ran (`fleet purge` asks a daemon whose timer is behind)
 */
export function readQuotaState(accountDir) {
    try {
        const s = JSON.parse(readFileSync(join(accountDir, QUOTA_STATE_FILE), "utf8"));
        return {
            usage: s.usage ?? null,
            account: s.account ?? {},
            tenants: s.tenants ?? {},
            users: s.users ?? {},
            lastPurge: s.lastPurge ?? null,
            lastPass: s.lastPass ?? null,
        };
    } catch {
        return { usage: null, account: {}, tenants: {}, users: {}, lastPurge: null, lastPass: null };
    }
}

function writeQuotaState(accountDir, state) {
    writeFileAtomic(join(accountDir, QUOTA_STATE_FILE), JSON.stringify(state, null, 2), { mode: 0o600 });
}

/**
 * Step one scope's quota clock (pure): its level now, and the events it owes.
 *
 * @param {object} args
 * @param {{level?: string, overSince?: number|null, notified?: string[]}} args.prev
 * @param {number} args.used
 * @param {number|null} args.limit
 * @param {number} args.graceDays
 * @param {number} args.warnAt
 * @param {number} args.now
 * @returns {{next: {level: string, overSince: number|null, notified: string[], purgeAt: number|null},
 *   events: Array<{level: string, daysLeft?: number}>, purgeDue: boolean}}
 */
export function stepQuota({ prev = {}, used, limit, graceDays, warnAt, now }) {
    const notified = new Set(prev.notified ?? []);
    const events = [];
    if (!limit) {
        const was = prev.level && prev.level !== "ok";
        return {
            next: { level: "ok", overSince: null, notified: [], purgeAt: null },
            events: was ? [{ level: "ok" }] : [],
            purgeDue: false,
        };
    }
    if (used <= limit) {
        const level = used >= warnAt * limit ? "warn" : "ok";
        if (prev.level === "over") {
            // Back under the limit (a raise, a renewal, a purge): the grace clock is cleared.
            events.push({ level: "ok" });
            notified.clear();
        }
        if (level === "warn" && !notified.has("warn")) {
            events.push({ level: "warn" });
            notified.add("warn");
        }
        if (level === "ok" && prev.level === "warn") {
            events.push({ level: "ok" });
            notified.clear();
        }
        return { next: { level, overSince: null, notified: [...notified], purgeAt: null }, events, purgeDue: false };
    }
    const overSince = prev.level === "over" && prev.overSince ? prev.overSince : now;
    const purgeAt = overSince + graceDays * DAY_MS;
    if (!notified.has("over")) {
        events.push({ level: "over" });
        notified.add("over");
    }
    for (const days of [7, 1]) {
        const key = `grace${days}`;
        if (purgeAt - now <= days * DAY_MS && now < purgeAt && !notified.has(key) && graceDays > days) {
            events.push({ level: "grace_ending", daysLeft: days });
            notified.add(key);
        }
    }
    return {
        next: { level: "over", overSince, notified: [...notified], purgeAt },
        events,
        purgeDue: now >= purgeAt,
    };
}

// ── The purge ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Which downloaded files more than one message points at, read once per pass (a page a step).
 *
 * @param {object} db - the db module's functions
 * @returns {Generator<void, (file: string) => boolean>} whether another message may use the file: one of the rows
 *   there were, or one stored since
 */
function* fileUses(db) {
    let { last } = db.mediaPointersAfter();
    const seen = new Set();
    const many = new Set(db.undatedMediaPaths());
    let below = null;
    for (;;) {
        const rows = db.storedMediaNewestFirst({ below, limit: 200 });
        if (!rows.length) break;
        below = rows[rows.length - 1];
        for (const { localPath } of rows) {
            if (seen.has(localPath)) many.add(localPath);
            else seen.add(localPath);
        }
        yield;
    }
    seen.clear();
    return (file) => {
        const since = db.mediaPointersAfter(last);
        last = since.last;
        for (const row of since.rows) many.add(row.localPath);
        return many.has(file);
    };
}

/**
 * Remove the media files of messages older than `before`, until `wanted` bytes are freed (or all of them, `wanted`
 * Infinity): those `inCloud` proves first, then the rest, the oldest first in each; with `undated`, files of messages
 * without a date at the very end, when the file itself is from before that time. Each file's message keeps its row; the
 * prune marker keeps it from being fetched again. A file several messages use goes with the newest of them, and stays
 * when one of them is not to go; a file of another account stays. Rows and file go together: the check and the removal
 * are one transaction.
 */
function* purgeMedia(
    db,
    { ownId, before, wanted = Infinity, dryRun, now, usageCache = null, uses, inCloud = null, undated = false },
) {
    const out = { files: 0, bytes: 0, inCloud: 0 };
    const at = (r) => Number(r.timestamp) || 0;
    const dated = db.getDownloadedMediaBefore(before).filter((r) => at(r) > 0);
    const phases = [
        ...(inCloud ? [{ rows: dated, cloud: true }] : []),
        { rows: dated },
        ...(undated ? [{ rows: db.undatedMedia(), undated: true }] : []),
    ];
    const slice = sliceClock();
    const gone = new Set();
    /** The messages that lose this file with `row`, or null when it stays (for now, or for good). */
    const usersOf = (row, phase) => {
        const others = uses(row.localPath) ? db.messagesWithFile(row.localPath) : [];
        const users = [row, ...others.filter((r) => r.msgId !== row.msgId)];
        const newer = (r) => at(r) > at(row) || (at(r) === at(row) && r.msgId > row.msgId);
        const goes = (r) =>
            (at(r) > 0 ? at(r) < before : Boolean(phase.undated)) &&
            (phase.undated || !newer(r)) &&
            (!phase.cloud || inCloud(r.msgId));
        return users.every(goes) ? users : null;
    };
    for (const phase of phases) {
        for (const row of phase.rows) {
            if (out.bytes >= wanted) return out;
            if (slice.due()) yield;
            if (gone.has(row.localPath) || (phase.cloud && !inCloud(row.msgId))) continue;
            const size = fileSize(row.localPath);
            try {
                if (anothersFile(row.localPath, ownId)) continue;
                if (phase.undated && !(statSync(row.localPath).mtimeMs < before)) continue;
                if (dryRun) {
                    if (!usersOf(row, phase)) continue;
                } else {
                    db.runInTransaction(() => {
                        // The write first: it takes the database's one write lock, so no use is added after the check.
                        const same = db.clearMessageLocalPath(row.msgId, now, row.localPath).changes > 0;
                        const users = same && usersOf(row, phase);
                        if (!users) throw new Error("in use");
                        for (const r of users) db.clearMessageLocalPath(r.msgId, now, row.localPath);
                        rmSync(row.localPath, { force: true });
                    });
                }
            } catch {
                continue; // the row still points at its file
            }
            gone.add(row.localPath);
            out.files++;
            out.bytes += size;
            if (phase.cloud) out.inCloud++;
            if (!dryRun) usageCache?.adjust("media", -size);
        }
    }
    return out;
}

/** Delete message files after their rows went, but none that a message still here uses, nor another account's. */
function* removeFiles(db, files, { ownId, uses, usageCache = null }) {
    let bytes = 0;
    const slice = sliceClock();
    for (const f of new Set(files)) {
        if (slice.due()) yield;
        try {
            if (anothersFile(f, ownId) || (uses(f) && db.messagesWithFile(f).length)) continue;
            const size = fileSize(f);
            rmSync(f, { force: true });
            bytes += size;
        } catch {
            /* it stays: nothing was freed */
        }
    }
    usageCache?.adjust("media", -bytes);
    return bytes;
}

/**
 * Remove the oldest messages, a chunk of whole timestamps at a time, until `wanted` bytes of the database are freed, but
 * none from `before` on (their media would go with them).
 */
function* purgeOldestMessages(db, { ownId, uses, before, wanted, dryRun, chunk = PURGE_CHUNK, usageCache = null }) {
    const out = { rows: 0, mediaFiles: 0, floor: db.getRetentionFloor() };
    if (dryRun) {
        // Estimate with the average row: count the oldest rows that would cover `wanted`.
        const total = Number(db.countMessagesThrough(Number.MAX_SAFE_INTEGER).rows) || 0;
        if (!total) return out;
        const perRow = Math.max(1, db.dbUsedBytes() / total);
        const n = Math.min(total, Math.ceil(wanted / perRow));
        const oldest = db.nthOldestMessageTimestamp(n);
        if (oldest === null) return out;
        const cutoff = Math.min(oldest, before - 1);
        const c = db.countMessagesThrough(cutoff);
        return { rows: c.rows, mediaFiles: c.files, floor: cutoff, estimated: true };
    }
    const start = db.dbUsedBytes();
    // Counted once, then kept by what each step removed: a count over every row per step held the loop for nothing.
    let total = Number(db.countMessagesThrough(Number.MAX_SAFE_INTEGER).rows) || 0;
    while (start - db.dbUsedBytes() < wanted) {
        if (total <= 0) break;
        // About as many rows as the bytes still wanted take, at the average row's size (at most `chunk`): a step
        // never removes much more than needed, and a live writer waits for one short transaction at a time.
        const used = db.dbUsedBytes();
        const left = wanted - (start - used);
        const rows = Math.max(1, Math.min(chunk, total, Math.ceil(left / Math.max(1, used / total))));
        const through = Math.min(db.nthOldestMessageTimestamp(rows), before - 1);
        // Nothing older is left: a purge that removes nothing must not raise the retention floor either.
        if (!db.countMessagesThrough(through).rows) break;
        const r = db.purgeMessagesThrough(through);
        if (!r.rows) break;
        total -= r.rows;
        out.rows += r.rows;
        out.mediaFiles += r.files.length;
        yield* removeFiles(db, r.files, { ownId, uses, usageCache });
        out.floor = r.floor;
        yield;
    }
    return out;
}

/**
 * Remove every message at or before `cutoff` (the age rule), the oldest first, at most {@link PURGE_CHUNK} rows per
 * transaction: one DELETE over a year of a large account held the loop for tens of seconds. The retention floor
 * rises with each step and stands at `cutoff` at the end.
 */
function* purgeThrough(db, cutoff, { ownId, uses, chunk = PURGE_CHUNK, usageCache = null }) {
    const out = { rows: 0, files: [], floor: db.getRetentionFloor() };
    for (;;) {
        const step = db.nthOldestMessageTimestamp(chunk);
        const at = step === null || step >= cutoff ? cutoff : step;
        const r = db.purgeMessagesThrough(at);
        out.rows += r.rows;
        out.files.push(...r.files);
        out.floor = r.floor;
        yield* removeFiles(db, r.files, { ownId, uses, usageCache });
        if (at === cutoff) break;
        yield;
    }
    return out;
}

/** Rows one purge step deletes, at most: a live writer waits for one short transaction at a time. */
export const PURGE_CHUNK = 500;

/** Says when a step has held the loop long enough to hand it back (./sync-v2/slices.js `STORE_SLICE_MS`). */
function sliceClock() {
    let since = performance.now();
    return {
        due() {
            if (performance.now() - since < STORE_SLICE_MS) return false;
            since = performance.now();
            return true;
        },
    };
}

/**
 * Run the quota and retention purge for one account, in the process that holds its daemon.lock and its open database.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {object} [args.db] - the db module's functions (src/core/db.js), on the open database
 * @param {string|null} [args.mediaRoot] - as {@link measureUsage}: left out, a config that cannot be read stops the
 *   pass before it deletes by age or by quota
 * @param {boolean} [args.dryRun] - count only
 * @param {number} [args.now]
 * @param {(event: object) => void} [args.emit] - a `storage_quota` event (webhook, listener)
 * @param {(line: string) => void} [args.log]
 * @param {(cutoff: number) => number} [args.purgeOutboxDead] - delete dead deliveries older than the cutoff
 * @param {object|null} [args.policy] - pin the live policy (tests)
 * @param {"sync"|"skip"} [args.goneGroups] - the gone groups kept so far that `groups.onLeave: purge` now applies to
 *   (./group-exit.js): purged here at once, or skipped (the daemon's timer purges them sliced first)
 * @param {object|null} [args.usageCache] - a daemon's usage cache ({@link createUsageCache}): usage is read from it
 *   (the caller refreshed it first, without holding the loop) and the files this pass removes move it, so the pass
 *   walks no folder; without one (the CLI) each measurement walks the folders
 * @param {Map<string, object>|null} [args.peers] - the other members' usage, measured already
 *   ({@link measurePeersAsync}); a member missing from it is measured here
 * @returns {object} the report
 */
export function runStoragePass(args) {
    const steps = storagePass(args);
    for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
    }
}

/**
 * {@link runStoragePass} for a daemon: the same pass, with the event loop handed back between its steps (a slice of
 * files, a chunk of rows), so the socket, live messages and MCP calls are served while it runs. Gone groups the
 * policy now purges are purged sliced first (`goneGroups: "sync"` becomes the sliced purge), and the database is
 * checkpointed without waiting for another writer (the restore's store worker may be writing).
 *
 * @param {object} args - as {@link runStoragePass}
 * @returns {Promise<object>} the report
 */
export async function runStoragePassSliced({ goneGroups = "sync", ...args }) {
    assertStorageRules(args.ownId, { policy: args.policy });
    let gone = goneGroups;
    let goneReport = null;
    // (A pinned policy, a test's, keeps the one-step purge: the sliced one reads the live policy.)
    if (gone === "sync" && !args.dryRun && !args.policy) {
        try {
            const events = await purgeKeptGoneGroups(args.ownId);
            goneReport = { groups: events.length, messages: 0, files: 0 };
            for (const e of events) {
                goneReport.messages += Number(e?.purged?.messages) || 0;
                goneReport.files += Number(e?.purged?.files) || 0;
            }
        } catch (e) {
            args.log?.(`[storage] purging gone groups failed: ${e.message}`);
        }
        gone = "skip";
    }
    const steps = storagePass({ ...args, goneGroups: gone, checkpoint: "PASSIVE", goneReport });
    for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
        await stepPause();
    }
}

/** The pass itself, as steps: {@link runStoragePass} runs them at once, {@link runStoragePassSliced} with yields. */
function* storagePass({
    ownId,
    db = cacheDb,
    mediaRoot,
    dryRun = false,
    now = Date.now(),
    emit = () => {},
    log = () => {},
    purgeOutboxDead = null,
    policy,
    goneGroups = "sync",
    usageCache = null,
    peers: knownPeers = null,
    checkpoint = "TRUNCATE",
    goneReport = null,
}) {
    const accountDir = getAccountDir(String(ownId));
    assertStorageRules(ownId, { policy });
    otherMediaRoots(ownId, mediaRoot); // throws: the usage in memory may be of before its config broke
    const retention = resolveRetention(ownId, { policy });
    const quota = resolveQuota(ownId, { policy });
    const measure = () => {
        const dbBytes = db.dbUsedBytes();
        const cached = usageCache?.snapshot({ dbBytes, refresh: false });
        if (cached) return withoutStale(cached);
        return measureUsage(ownId, { mediaRoot, dbBytes });
    };
    const before = measure();
    const report = {
        accountId: String(ownId),
        dryRun,
        usageBefore: before,
        retention: { media: { files: 0, bytes: 0 }, messages: { rows: 0, mediaFiles: 0 }, outboxDead: 0 },
        quota: { media: { files: 0, bytes: 0, inCloud: 0 }, messages: { rows: 0, mediaFiles: 0 } },
        goneGroups: goneReport ?? { groups: 0, messages: 0, files: 0 },
        events: [],
    };

    // 0. Groups kept as gone (groups.onLeave was keep) that the policy now says to purge: the normal order otherwise.
    if (goneGroups === "sync") {
        try {
            report.goneGroups = purgeKeptGoneGroupsSync(ownId, { dryRun, policy });
        } catch (e) {
            log(`[storage] purging gone groups failed: ${e.message}`);
        }
    }

    // Read once, when something may go.
    let known = null;
    const fileUse = function* () {
        return (known ??= yield* fileUses(db));
    };

    // 1. Age rules.
    if (retention.mediaDays) {
        report.retention.media = yield* purgeMedia(db, {
            ownId,
            uses: yield* fileUse(),
            before: now - retention.mediaDays * DAY_MS,
            dryRun,
            now,
            usageCache,
        });
    }
    if (retention.messagesDays) {
        const cutoff = now - retention.messagesDays * DAY_MS;
        if (dryRun) {
            const c = db.countMessagesThrough(cutoff);
            report.retention.messages = { rows: c.rows, mediaFiles: c.files };
        } else {
            const r = yield* purgeThrough(db, cutoff, { ownId, uses: yield* fileUse(), usageCache });
            report.retention.messages = { rows: r.rows, mediaFiles: r.files.length, floor: r.floor };
        }
    }
    if (purgeOutboxDead && retention.outboxDeadDays !== null && !dryRun)
        report.retention.outboxDead = purgeOutboxDead(now - retention.outboxDeadDays * DAY_MS);

    // 2. Quotas: the clock of the account and of each tenant it is in.
    const state = readQuotaState(accountDir);
    let usage = dryRun ? before : measure();
    const scopes = [];
    if (quota.accountLimit)
        scopes.push({ key: "account", scope: "account", limit: quota.accountLimit, used: () => usage.total });
    // The other members' usage, measured once per pass (memberUsage: the daemon's figure, or a read-only count).
    const peers = new Map(knownPeers ?? []);
    let host = null;
    const peerTotal = (id, context) => {
        if (!peers.has(id)) {
            host ??= drain(hostMediaRootsSteps());
            try {
                peers.set(id, memberUsage(id, { log, context, scratch: accountDir, host }));
            } catch (e) {
                peers.set(id, unknownMember(id, `${context}: account ${id}`, e, log));
            }
        }
        return peers.get(id).total;
    };
    /** The sum with the other members, or null when one of them cannot be measured. */
    const sumWith = (members, context) => {
        const totals = members.filter((id) => id !== String(ownId)).map((id) => peerTotal(id, context));
        return totals.every(Number.isFinite) ? totals.reduce((sum, n) => sum + n, usage.total) : null;
    };
    // The owning user's share: the sum over its accounts on this host, given up in proportion like a tenant's.
    if (quota.user) {
        const u = quota.user;
        const members = u.accounts.filter((id) => id === String(ownId) || existsSync(getAccountDir(id)));
        scopes.push({
            key: `user:${u.id}`,
            scope: "user",
            userId: u.id,
            limit: u.limit,
            used: () => sumWith(members, `user ${u.id}`),
        });
    }
    for (const t of quota.tenants) {
        const members = t.accounts.filter((id) => id === String(ownId) || existsSync(getAccountDir(id)));
        scopes.push({
            key: `tenant:${t.id}`,
            scope: "tenant",
            tenantId: t.id,
            limit: t.limit,
            used: () => sumWith(members, `tenant ${t.id}`),
        });
    }
    const nextState = {
        usage: null,
        account: {},
        tenants: {},
        users: {},
        lastPurge: state.lastPurge,
        lastPass: dryRun ? state.lastPass : { at: new Date(now).toISOString() },
    };
    let target = Infinity;
    const prevOf = (s) =>
        (s.scope === "account"
            ? state.account
            : s.scope === "user"
              ? state.users?.[s.userId]
              : state.tenants[s.tenantId]) ?? {};
    const steps = scopes.map((s) => {
        const used = s.used();
        // A sum that is not known: its clock stays as it was, and it deletes nothing.
        if (used === null) return { s, step: null, own: null };
        const step = stepQuota({
            prev: prevOf(s),
            used,
            limit: s.limit,
            graceDays: quota.graceDays,
            warnAt: quota.warnAt,
            now,
        });
        let own = null;
        if (step.purgeDue) {
            // This account's own cap: the account limit, or for a tenant its share of the excess.
            if (s.scope === "account") own = s.limit;
            else {
                const excess = used - s.limit;
                const share = used > 0 ? Math.ceil((excess * usage.total) / used) : excess;
                own = Math.max(0, usage.total - share);
            }
            target = Math.min(target, own);
        }
        return { s, step, own };
    });
    // A scope that has no limit any more was cleared: announce it once.
    for (const [key, prev] of [
        ["account", state.account],
        ...Object.entries(state.tenants).map(([id, v]) => [`tenant:${id}`, v]),
        ...Object.entries(state.users ?? {}).map(([id, v]) => [`user:${id}`, v]),
    ]) {
        if (prev?.level && prev.level !== "ok" && !scopes.some((s) => s.key === key)) {
            report.events.push({
                level: "ok",
                scope: key === "account" ? "account" : key.startsWith("user:") ? "user" : "tenant",
                ...(key.startsWith("tenant:") ? { tenantId: key.slice(7) } : {}),
                ...(key.startsWith("user:") ? { userId: key.slice(5) } : {}),
            });
        }
    }

    // 3. The purge itself, once a grace period has run out: media, and message content only where that is switched on.
    const keptFrom = quota.keepMediaDays > 0 ? now - quota.keepMediaDays * DAY_MS : Number.MAX_SAFE_INTEGER;
    if (Number.isFinite(target) && usage.total > target) {
        const want = usage.total - target;
        const uses = yield* fileUse();
        const inCloud = cloudProof(ownId, { db, now });
        const how = { ownId, uses, before: keptFrom, wanted: want, dryRun, now, usageCache, inCloud, undated: true };
        report.quota.media = yield* purgeMedia(db, how);
        if (!dryRun) usage = measure();
        // Never more than was asked for: a purged file the figure did not count (./media-usage.js) freed its bytes too.
        const unfreed = want - report.quota.media.bytes;
        const left = dryRun ? unfreed : Math.min(unfreed, usage.total - target);
        if (left > 0 && quota.purgeMessages) {
            const o = { ownId, uses, before: keptFrom, wanted: left, dryRun, usageCache };
            report.quota.messages = yield* purgeOldestMessages(db, o);
        }
    }
    const freed =
        report.goneGroups.messages +
        report.goneGroups.files +
        report.retention.media.files +
        report.retention.messages.rows +
        report.quota.media.files +
        report.quota.messages.rows;
    if (!dryRun && freed) {
        db.checkpointDb(checkpoint);
        usage = measure();
    }
    report.usageAfter = usage;

    // 4. The clocks again, on the usage after the purge, and the events they owe.
    const keepClock = (s, clock) => {
        if (s.scope === "account") nextState.account = clock;
        else if (s.scope === "user") nextState.users[s.userId] = clock;
        else nextState.tenants[s.tenantId] = clock;
    };
    /** Why a scope is over its limit after the purge that was due. */
    const reasonOver = (s, own) => {
        if (s.scope !== "account" && usage.total <= own) return "other-accounts";
        if (usage.media >= usage.total - own && quota.keepMediaDays > 0 && db.hasStoredMediaSince(keptFrom))
            return "recent-media";
        return quota.purgeMessages ? "recent-messages" : "messages";
    };
    for (const { s, step, own } of steps) {
        if (!step) {
            keepClock(s, prevOf(s));
            continue;
        }
        let next = step.next;
        let events = step.events;
        if (!dryRun && Number.isFinite(target) && (report.quota.media.files || report.quota.messages.rows)) {
            events = [...events, { level: "purged" }];
            const again = stepQuota({
                prev: next,
                used: s.used(),
                limit: s.limit,
                graceDays: quota.graceDays,
                warnAt: quota.warnAt,
                now,
            });
            next = again.next;
            events = [...events, ...again.events.filter((e) => e.level === "ok")];
        }
        const overReason = next.level !== "over" ? null : own === null ? "grace" : dryRun ? null : reasonOver(s, own);
        // The purge was due and could not reach the limit: said once more, with the reason.
        if (own !== null && overReason && !next.notified.includes("stuck")) {
            next = { ...next, notified: [...next.notified, "stuck"] };
            if (!events.some((e) => e.level === "over")) events = [...events, { level: "over" }];
        }
        keepClock(s, { ...next, overReason });
        for (const e of events) {
            report.events.push({
                ...e,
                scope: s.scope,
                ...(s.tenantId ? { tenantId: s.tenantId } : {}),
                ...(s.userId ? { userId: s.userId } : {}),
                usedBytes: s.used(),
                limitBytes: s.limit,
                overReason,
                overSince: next.overSince ? new Date(next.overSince).toISOString() : null,
                purgeAt: next.purgeAt ? new Date(next.purgeAt).toISOString() : null,
            });
        }
    }
    if (!dryRun) {
        nextState.usage = usage;
        if (freed)
            nextState.lastPurge = {
                at: new Date(now).toISOString(),
                freedBytes: Math.max(0, before.total - usage.total),
            };
        writeQuotaState(accountDir, nextState);
        for (const e of report.events) {
            const event = { event: "storage_quota", accountId: String(ownId), ...e };
            if (e.level === "purged")
                Object.assign(event, {
                    freedBytes: Math.max(0, before.total - usage.total),
                    media: report.quota.media.files,
                    messages: report.quota.messages.rows,
                });
            emit(event);
        }
        if (freed)
            log(
                `[storage] purged ${report.retention.media.files + report.quota.media.files} media file(s) and ` +
                    `${report.retention.messages.rows + report.quota.messages.rows} message(s); ` +
                    `${Math.round((before.total - usage.total) / 1024)} KiB freed, floor ${new Date(db.getRetentionFloor()).toISOString()}`,
            );
    }
    report.state = dryRun ? state : nextState;
    return report;
}

/**
 * The storage of every account on this host (the fleet controller's `GET /zalo/admin/usage`), with the sums per user
 * and per tenant against their limits, and the disk. Each account's figure is the last one its daemon measured
 * (`method: "daemon"` while it runs, `"last"` when it stopped) or, when none was ever measured, its file sizes now
 * (`"files"`). Nothing is opened for writing in an account's folder. An account whose config cannot be read and that has
 * no figure counts its own folder only, with the reason in `error`; one such account never fails the whole answer.
 *
 * @param {string[]} ownIds
 * @param {{statfs?: typeof statfsSync, now?: number, measured?: Map<string, object>|null}} [opts] - `measured`: the
 *   file sizes of accounts with no figure, measured already ({@link hostUsageAsync})
 * @returns {{measuredAt: string, totalBytes: number, disk: {freeBytes: number|null, totalBytes: number|null},
 *   accounts: Array<object>, users: Array<object>, tenants: Array<object>}}
 */
export function hostUsage(ownIds, { statfs = statfsSync, now = Date.now(), measured = null } = {}) {
    const accounts = [];
    const users = new Map();
    const tenants = new Map();
    let host = null;
    for (const raw of ownIds) {
        const id = String(raw);
        const dir = getAccountDir(id);
        const state = readQuotaState(dir);
        let usage = savedUsage(id, state.usage, undefined, () => (host ??= drain(hostMediaRootsSteps())));
        let method;
        if (usage) method = checkLock(dir).locked ? "daemon" : "last";
        else {
            usage = measured?.get(id);
            if (!usage) {
                host ??= drain(hostMediaRootsSteps());
                try {
                    usage = measureUsage(id, { host });
                } catch (e) {
                    usage = { ...measureUsage(id, { host, mediaRoot: null }), error: e.message };
                }
            }
            method = "files";
        }
        const quota = resolveQuota(id);
        const user = userLookup(id);
        accounts.push({
            accountId: id,
            userId: user?.id ?? null,
            db: usage.db,
            media: usage.media,
            outbox: usage.outbox,
            totalBytes: usage.total,
            measuredAt: usage.measuredAt ? new Date(usage.measuredAt).toISOString() : null,
            method,
            limitBytes: quota.accountLimit,
            level: state.account?.level ?? null,
            overReason: state.account?.overReason ?? null,
            leftover: leftoverOf(id),
            ...(usage.error ? { error: usage.error } : {}),
        });
        if (user) {
            const u = users.get(user.id) ?? {
                userId: user.id,
                totalBytes: 0,
                limitBytes: limitOf(user.limit),
                accounts: [],
            };
            u.totalBytes += usage.total;
            u.accounts.push(id);
            users.set(user.id, u);
        }
        for (const t of tenantLookup(id)) {
            const row = tenants.get(t.id) ?? {
                tenantId: t.id,
                totalBytes: 0,
                limitBytes: limitOf(t.policy?.quota?.tenant?.limit),
                accounts: [],
            };
            row.totalBytes += usage.total;
            row.accounts.push(id);
            tenants.set(t.id, row);
        }
    }
    let disk = { freeBytes: null, totalBytes: null };
    try {
        const st = statfs(CONFIG_DIR);
        disk = { freeBytes: Number(st.bavail) * Number(st.bsize), totalBytes: Number(st.blocks) * Number(st.bsize) };
    } catch {
        /* no figure on this platform */
    }
    const byId = (a, b, k) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0);
    return {
        measuredAt: new Date(now).toISOString(),
        totalBytes: accounts.reduce((sum, a) => sum + a.totalBytes, 0),
        disk,
        accounts: accounts.sort((a, b) => byId(a, b, "accountId")),
        users: [...users.values()].sort((a, b) => byId(a, b, "userId")),
        tenants: [...tenants.values()].sort((a, b) => byId(a, b, "tenantId")),
    };
}

/**
 * {@link hostUsage} for a long-running process (the fleet controller): an account with no figure yet is measured
 * with {@link measureUsageAsync}, so its folders are not walked on the event loop.
 *
 * @param {string[]} ownIds
 * @param {Parameters<typeof hostUsage>[1]} [opts]
 * @returns {Promise<ReturnType<typeof hostUsage>>}
 */
export async function hostUsageAsync(ownIds, opts = {}) {
    const measured = new Map();
    let host = null;
    for (const raw of ownIds) {
        const id = String(raw);
        const saved = readQuotaState(getAccountDir(id)).usage;
        if (savedUsage(id, saved, undefined, () => (host ??= drain(hostMediaRootsSteps())))) continue;
        host ??= await drainAsync(hostMediaRootsSteps());
        try {
            measured.set(id, await measureUsageAsync(id, { host }));
        } catch (e) {
            measured.set(id, { ...(await measureUsageAsync(id, { host, mediaRoot: null })), error: e.message });
        }
    }
    return hostUsage(ownIds, { ...opts, measured });
}

/** A usage with the database only, before a daemon's first walk finished (media, outbox, uploads not known yet). */
function unmeasuredUsage(ownId, dbBytes) {
    const db = Number.isFinite(dbBytes) ? dbBytes : 0;
    return { accountId: String(ownId), db, media: 0, outbox: 0, uploads: 0, total: db, measuredAt: null, stale: true };
}

/**
 * What `db usage`, `account status` and `zalo_profile` show: the usage, the limits and rules in effect, and the quota
 * level. In a daemon (a usage cache is registered, {@link startUsageCache}) the usage is the cache's figure, at once
 * (`measuredAt`, and `stale: true` while a background walk refreshes an old one); no folder is walked. Elsewhere (the
 * CLI) it is the last usage a daemon measured, or the file sizes now.
 *
 * @param {string} ownId
 * @param {{mediaRoot?: string|null, dbBytes?: number|null, config?: object|null}} [opts]
 * @returns {object}
 */
export function describeStorage(ownId, { mediaRoot, dbBytes = null, config = null } = {}) {
    const dir = getAccountDir(String(ownId));
    const state = readQuotaState(dir);
    const cache = usageCacheFor(ownId);
    const usage = cache
        ? (cache.snapshot({ dbBytes }) ?? unmeasuredUsage(ownId, dbBytes))
        : ((Number.isFinite(dbBytes) ? null : savedUsage(ownId, state.usage, mediaRoot)) ??
          measureUsage(ownId, { mediaRoot, dbBytes }));
    const quota = resolveQuota(ownId);
    const retention = resolveRetention(ownId);
    return {
        usage,
        leftover: leftoverOf(ownId),
        quota: {
            accountLimit: quota.accountLimit,
            percent: quota.accountLimit ? Math.round((usage.total / quota.accountLimit) * 1000) / 10 : null,
            level: state.account?.level ?? (quota.accountLimit ? null : "ok"),
            overSince: state.account?.overSince ? new Date(state.account.overSince).toISOString() : null,
            purgeAt: state.account?.purgeAt ? new Date(state.account.purgeAt).toISOString() : null,
            overReason: state.account?.overReason ?? null,
            graceDays: quota.graceDays,
            warnAt: quota.warnAt,
            purgeMessages: quota.purgeMessages,
            keepMediaDays: quota.keepMediaDays,
            tenants: quota.tenants.map((t) => ({
                id: t.id,
                limit: t.limit,
                level: state.tenants?.[t.id]?.level ?? null,
                overReason: state.tenants?.[t.id]?.overReason ?? null,
                overSince: state.tenants?.[t.id]?.overSince
                    ? new Date(state.tenants[t.id].overSince).toISOString()
                    : null,
            })),
            user: quota.user
                ? {
                      id: quota.user.id,
                      limit: quota.user.limit,
                      level: state.users?.[quota.user.id]?.level ?? null,
                      overReason: state.users?.[quota.user.id]?.overReason ?? null,
                      overSince: state.users?.[quota.user.id]?.overSince
                          ? new Date(state.users[quota.user.id].overSince).toISOString()
                          : null,
                  }
                : null,
        },
        retention: {
            messages: retention.messagesDays ? `${retention.messagesDays}d` : "keep",
            media: retention.mediaDays ? `${retention.mediaDays}d` : "keep",
            leftovers: retention.leftoverDays ? `${retention.leftoverDays}d` : "keep",
            outboxDead: retention.outboxDeadDays === null ? "keep" : `${retention.outboxDeadDays}d`,
            purgeEvery: `${Math.round(retention.purgeEveryMs / 60_000)}m`,
        },
        lastPurge: state.lastPurge,
        uploads: describeUploads(dir, ownId, config),
    };
}

/**
 * {@link describeStorage} for a reader that can wait: in a daemon whose cache has no figure yet, it waits for the
 * first walk (async, the loop stays free) instead of answering with the database alone. The admin API's `usage`
 * route, `zalo_profile` `usage` and `account status` use it.
 *
 * @param {string} ownId
 * @param {Parameters<typeof describeStorage>[1]} [opts]
 * @returns {Promise<object>}
 */
export async function describeStorageAsync(ownId, opts = {}) {
    const cache = usageCacheFor(ownId);
    if (cache && !cache.measured()) await cache.refresh().catch(() => {});
    return describeStorage(ownId, opts);
}

/**
 * The account's upload store against its own quota (`uploads.quota`): `level` is "ok", "warn" (at `uploads.warnAt`,
 * 80% by default) or "full", for a console's notice.
 *
 * @param {string} dir - the account's folder
 * @param {string} ownId
 * @param {object|null} config - the MCP config, for its `uploads` block
 * @returns {{bytes: number, files: number, quotaBytes: number, percent: number, level: "ok"|"warn"|"full",
 *   warnAt: number, ttlMs: number}}
 */
export function describeUploads(dir, ownId, config = null) {
    const policy = resolveUploads({
        config: config || {},
        accountId: String(ownId),
        zaloLimitBytes: knownAccountFileLimit(dir)?.bytes ?? null,
    });
    const u = getUploadStore(dir).usage();
    const ratio = u.bytes / policy.quotaBytes;
    return {
        bytes: u.bytes,
        files: u.files,
        quotaBytes: policy.quotaBytes,
        percent: Math.round(ratio * 1000) / 10,
        level: ratio >= 1 ? "full" : ratio >= policy.warnAt ? "warn" : "ok",
        warnAt: policy.warnAt,
        ttlMs: policy.ttlMs,
    };
}

/**
 * The leftover files of an account (./media-leftovers.js) by the retention rules in effect, in the process that holds
 * its daemon.lock and its open database.
 *
 * @param {{ownId: string, mediaRoot?: string|null, usageCache?: object|null, log?: (line: string) => void,
 *   policy?: object|null, stopped?: () => boolean}} args
 * @returns {ReturnType<typeof createLeftoverJob>}
 */
export function storageLeftovers({ ownId, mediaRoot, usageCache, log, policy, stopped }) {
    const days = () => {
        assertStorageRules(ownId, { policy });
        return resolveRetention(ownId, { policy }).leftoverDays;
    };
    return createLeftoverJob({ ownId, mediaRoot, usageCache, log, stopped, days });
}

/**
 * The daemon's timer: one pass shortly after start, then every `retention.purgeEvery`; `reschedule()` after a policy
 * change, `runNow()` for `db purge` over the daemon channel.
 *
 * With `args.usageCache` (the daemon's, {@link startUsageCache}) each pass first re-measures the folders and the other
 * members of the account's user and tenants without holding the event loop, then runs on those figures: the pass
 * itself walks no folder.
 *
 * @param {object} args - as {@link runStoragePass}, without `dryRun` and `now`
 * @param {number} [args.firstDelayMs]
 * @param {() => string|null} [args.configProblem] - why the account's config cannot be read now: no pass runs then
 * @returns {{runNow: (o?: {dryRun?: boolean}) => Promise<object>, reschedule: () => void, stop: () => void,
 *   exclusive: (fn: () => Promise<any>) => Promise<any>}} `exclusive`: run something apart from the passes (a media
 *   purge, ./media-purge.js), so two purges never each free the same excess
 */
export function startStorageJobs({
    firstDelayMs = 60_000,
    configProblem: ownProblem = () => accountMCPConfig(args.ownId).problem,
    ...args
}) {
    const configProblem = () => ownProblem() ?? storageRulesProblem(args.ownId, { policy: args.policy });
    let timer = null;
    let stopped = false;
    let last = Promise.resolve();
    const exclusive = (fn) => {
        const run = last.then(fn);
        last = run.catch(() => {});
        return run;
    };
    const pass = async ({ dryRun = false, goneGroups = "sync" } = {}) => {
        // The figures in memory may be of before the config broke: nothing is deleted until it reads again.
        const problem = configProblem();
        if (problem) throw Object.assign(new Error(problem), { code: "CONFIG_UNREADABLE" });
        let peers = null;
        if (args.usageCache) {
            try {
                await args.usageCache.refresh();
            } catch (e) {
                args.log?.(`[storage] measuring usage failed: ${e.message}`);
            }
            try {
                peers = await measurePeersAsync(args.ownId, { log: args.log });
            } catch (e) {
                args.log?.(`[storage] measuring the other members failed: ${e.message}`);
            }
        }
        // Leftovers first, where their clean-up is on: nothing anybody can see makes room before a photo does.
        const leftovers = await leftoverJob.clean({ dryRun });
        const report = await runStoragePassSliced({ ...args, dryRun, goneGroups, peers });
        return { ...report, leftovers };
    };
    const leftoverJob = storageLeftovers({ ...args, stopped: () => stopped });
    const tick = async () => {
        // Gone groups first, sliced: the socket is served on this thread (each one a group_gone event).
        try {
            if (!configProblem()) await purgeKeptGoneGroups(args.ownId);
        } catch (e) {
            args.log?.(`[storage] purging gone groups failed: ${e.message}`);
        }
        try {
            await exclusive(() => working("the storage pass", () => pass({ goneGroups: "skip" })));
        } catch (e) {
            args.log?.(`[storage] the quota/retention pass failed: ${e.message}`);
        }
        // Beside the purges, and not waited for: it only reads, for minutes on a slow disk.
        if (!configProblem()) void working("counting leftovers", () => leftoverJob.count());
        schedule(resolveRetention(args.ownId).purgeEveryMs);
    };
    const schedule = (ms) => {
        if (stopped) return;
        clearTimeout(timer);
        timer = setTimeout(tick, ms);
        timer.unref?.();
    };
    schedule(firstDelayMs);
    return {
        runNow: (o) => exclusive(() => pass(o)),
        exclusive,
        // A changed quota is checked at once; a changed interval counts from now.
        reschedule: () => schedule(1000),
        stop() {
            stopped = true;
            clearTimeout(timer);
        },
    };
}

const mib = (n) => `${(Number(n) / 1024 / 1024).toFixed(1)} MiB`;

/**
 * One `storage_quota` event as the MCP server's live buffer carries it to `zalo_get_messages` /
 * `zalo_wait_for_message` (and GET /events/wait): the event's fields, `type: "storage_quota"` and the line a person
 * reads as `text`. Sizes, levels and dates only: no content.
 *
 * @param {object} e - the event `runStoragePass` emits
 * @returns {object}
 */
export function quotaSystemEvent(e) {
    return { type: "storage_quota", ...e, text: describeQuotaEvent(e) };
}

/** Why an account is still over its limit after the purge that was due (`overReason`), for a person. */
export const OVER_REASONS = Object.freeze({
    grace: "nothing is removed before the grace period ends",
    messages: "no stored file is left to remove, and messages are kept (quota.purgeMessages is off)",
    "recent-media": "the files left are of the last days, which are kept (quota.keepMediaDays)",
    "recent-messages": "what is left is of the last days, which are kept (quota.keepMediaDays)",
    "other-accounts": "this account has given up its share; the other accounts of this limit have not",
});

/**
 * One `storage_quota` event as a line for a person (the daemon's log, `listen`'s output).
 *
 * @param {object} e
 * @returns {string}
 */
export function describeQuotaEvent(e) {
    const who =
        e.scope === "tenant"
            ? `tenant ${e.tenantId}`
            : e.scope === "user"
              ? `user ${e.userId}`
              : `account ${e.accountId}`;
    const use = e.limitBytes ? `${mib(e.usedBytes)} of ${mib(e.limitBytes)}` : "";
    switch (e.level) {
        case "warn":
            return `Storage: ${who} is near its limit (${use})`;
        case "over":
            return e.overReason && e.overReason !== "grace"
                ? `Storage: ${who} stays over its limit (${use}): ${OVER_REASONS[e.overReason] ?? e.overReason}`
                : `Storage: ${who} is over its limit (${use}); caching goes on, and the oldest stored files are purged at ${e.purgeAt}`;
        case "grace_ending":
            return `Storage: ${who} is still over its limit (${use}); the purge starts in ${e.daysLeft} day(s), at ${e.purgeAt}`;
        case "purged":
            return `Storage: purged ${e.media ?? 0} media file(s) and ${e.messages ?? 0} message(s) of ${who} (${mib(e.freedBytes ?? 0)} freed)`;
        default:
            return `Storage: ${who} is within its limit again${use ? ` (${use})` : ""}`;
    }
}
