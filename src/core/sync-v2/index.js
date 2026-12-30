/**
 * transfer-sync-v2 — restore mobile message history into zalo.db.
 *
 * This is the real, phone-backed sync (as opposed to the empty cmd 510/511
 * socket backfill). Flow, all over the listener's one WebSocket:
 *
 *   1. cmd 590 CONVERSATION round (priority 0, partition "") — prompts the
 *      owner's phone once (transfer_status 3 -> 4 on tap). Decrypts to the full
 *      conversation list (opaque `convId`s + type).
 *   2. cmd 590 MESSAGE round(s) (priority 2), sharded at <=30 partitions each
 *      (`oneone/<convId>` / `group/<convId>`). Sent right after the confirm, so
 *      they inherit it (status 5, no extra tap). Each upload_batch carries a
 *      signed msgUrl.
 *   3. Fetch each msgUrl, strip the [u32 LE len] frame, decrypt via libzproto
 *      (metadata -> sessionRecord, then messages), Zstd-decompress, protobuf-
 *      decode, map the opaque convId to the real numeric threadId (+ name) via
 *      the friend/group lists, and write into zalo.db.
 *   4. cmd 591 dispose every session (clears the phone's sync banner).
 *
 * See tests/HANDOFF.md / agent/work/transfer-sync-v2 for the protocol notes.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";
import { getGroupInfoWatched } from "../group-exit.js";
import crypto from "node:crypto";
import { basename, resolve } from "node:path";
import {
    initDb,
    setSyncState,
    runInTransaction,
    getPendingSyncGaps,
    resolveSyncGap,
    getRecentThreads,
    countSyncRanges,
    deleteSyncRanges,
    getSyncRanges,
    markSyncRangesPending,
    setSyncRangeStatus,
} from "../db.js";
import { forgetSynced } from "../history-holes.js";
import { ensureAssets, loadCodecs } from "../../zalo/transfer-sync/assets.js";
import { CONFIG_DIR } from "../credentials.js";
import { lookupUserNames, resolveNonFriendDms } from "../../zalo/custom/gid.js";
import {
    addDecodeStats,
    countDecryptPath,
    decodeChunk,
    decodeFailedSystematically,
    emptyDecodeStats,
    errorText,
    splitChunks,
} from "../../zalo/transfer-sync/decode.js";
import { DEFAULT_DECODE_WORKERS, createDecodePool } from "../../zalo/transfer-sync/decode-pool.js";
import { createSenderResolver } from "./senders.js";
import { createInlineStore, createWorkerStore } from "./store-client.js";
import { runNameWrites } from "./store-core.js";
import { assertLeaseCurrent } from "../fleet-lease.js";
import { fillDeferredNames, queueDeferredNames } from "./deferred-names.js";
import { readUserAliases, currentUserName, resolveCurrentUserNames } from "../current-user-names.js";
import { sessionSettings } from "../account-limits.js";
import { noteProfiles } from "../contact-names.js";
import { parkedFile, refreshProfiles } from "../name-refresh.js";
import { startKeepAlive } from "../../zalo/listener/keepalive.js";
import { DEVICE_LABEL } from "../../zalo/profile.js";
import { decodeFrame } from "../../zalo/listener/frames.js";
import {
    REQUEST_FAILURE,
    SyncRequestError,
    createSessionStore,
    createSyncChannel,
} from "../../zalo/transfer-sync/channel.js";
import { createBatchDownloader } from "../../zalo/transfer-sync/download.js";
import { createDownloadFetch } from "../../zalo/download-fetch.js";
import { coveredAfter, planRanges, rangeStatusAfter } from "./ranges.js";
import { RUN_BEAT_MS, createSyncProgress, recordRun } from "./progress.js";
import {
    CONFIRM_WAIT_MS,
    DISPOSE_REASON,
    applyControl,
    createTransferSession,
    declineError,
    PARTITION_NOT_FOUND,
    isConfirmed,
    isIdleTooLong,
    isStalledIdle,
    isTransferSessionComplete,
    judgeConversationRound,
    recordDownloadFailure,
    readTransferControls,
    shouldAbortOnFailures,
    STALL_IDLE_MS,
} from "../../zalo/transfer-sync/transfer.js";
import { attachLiveStore } from "../live-store.js";
import { codecForDir } from "../keystore/index.js";

// The slice helpers moved to ./slices.js (deferred-names.js uses them too); still exported from here.
export { STORE_SLICE, STORE_SLICE_MS, writeInSlices } from "./slices.js";

/**
 * Lower bound of a "full history" sync: the beginning of time.
 *
 * This used to be pinned at 2024-01-01, which quietly made "full history" mean
 * "the last couple of years" — an account with messages from 2018 never had
 * them requested from the phone at all, with nothing in the output saying so.
 * Zalo itself asks for 14/30 days and the bound is just the `from` field of the
 * cmd 590 query, so there is no protocol reason to stop at any particular year.
 *
 * Use `--from` (see {@link resolveSyncWindow}) to raise it deliberately when a
 * narrower window is actually wanted.
 */
export const FULL_HISTORY_FROM = 0;

/** Zalo launched in 2012; nothing can predate it. Used only to sanity-check `--from`. */
const EARLIEST_PLAUSIBLE = 1325376000000; // 2012-01-01
const MAX_TS = 9007199254740991;
/**
 * Wait allowance per message shard. The phone serves shards sequentially,
 * so the overall budget scales with how many were sent rather than being a
 * flat number that is either too small for a full history or absurd for a
 * one-shard run.
 */
const PER_SHARD_BUDGET_MS = 30000;
/**
 * When Zalo leaves a sync request (cmd 590) unanswered, it is asked again, as a new session, after each of these
 * pauses. Only once every try went unanswered does the run stop asking, and then it keeps what it has (partial): the
 * sessions already taken are still consumed, and the next run asks for what is left.
 */
export const REQUEST_RETRY_DELAYS_MS = Object.freeze([2_000, 5_000]);
/** How long a session may be waited for before the restore says what it is still missing. */
const STALL_NOTE_MS = 60_000;
/** Seconds between two askings of the phone by the owner, when Zalo's settings do not say. */
const RESEND_AFTER_S = 10;
/**
 * How many message sessions are asked for ahead of the ones being consumed.
 *
 * Requests go out one after the other, each after the previous one was acknowledged (Y4b): fifty at once, with no
 * waiting for acks, once got our socket dropped with no error frame. Up to this many sessions are requested and not yet
 * consumed at any time; each one consumed lets the next request go out. At most 30, which is also a full shard's
 * partition count. Every session stays open until the end of the run, where all are released together, as Zalo does.
 */
const DEFAULT_WAVE_SIZE = 30;
/** Message sessions consumed (waited for, downloaded, decoded, stored) at once, as Zalo does. */
export const DEFAULT_CONCURRENCY = 4;
/** The most sessions a caller may have consumed at once (Zalo allows 1 to 5). */
const MAX_CONCURRENCY = 5;
/**
 * The recent round, as Zalo runs it before the full history: the most recent conversations, a page of messages
 * each, asked for first and at priority 0, so recent chats are usable within seconds. The full rounds then store the
 * same messages again, which changes nothing.
 */
export const RECENT_CONVERSATIONS = 10;
/** Messages per conversation in the recent round. */
export const RECENT_MESSAGES = 100;
/** How finely the restore's event-loop watchdog samples (ms). */
const LOOP_RESOLUTION_MS = 20;
/** A restore that held the event loop this long says so as a warning. */
export const LOOP_WARN_MS = 200;

/**
 * What an event-loop delay histogram saw, in whole ms: the longest wait and the 99th percentile.
 *
 * @param {import("node:perf_hooks").IntervalHistogram} h
 * @returns {{maxMs: number, p99Ms: number}}
 */
export function loopDelayOf(h) {
    if (!h?.count) return { maxMs: 0, p99Ms: 0 };
    return { maxMs: Math.round(h.max / 1e6), p99Ms: Math.round(h.percentile(99) / 1e6) };
}

/** Batches of one session downloaded and decoded ahead of the one being stored. */
const DECODE_AHEAD = 4;
/**
 * How many times a dropped socket may be reconnected inside one restore.
 *
 * Three, as in a daemon. It was one, on the argument that a reconnect may cost the person a second tap if the server
 * does not carry the phone's confirmation across it. Live, 2026-10-28, none of a dozen or so reconnects on the
 * test account prompted the phone again, and each cost about three seconds (a two second pause, then the dead
 * socket's sessions released). A restore that dies on its second drop throws away a run that a phone tap bought.
 */
const MAX_RESUMES = 3;
/** The most reconnects a caller may ask a single restore to attempt. */
const MAX_RESUMES_CAP = 5;

/**
 * How many reconnects a restore may spend: the caller's `maxResumes` (a whole number, capped), else three.
 *
 * @param {unknown} requested
 * @returns {number}
 */
export function resolveMaxResumes(requested) {
    return Number.isInteger(requested) ? Math.min(MAX_RESUMES_CAP, Math.max(0, requested)) : MAX_RESUMES;
}
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Turn the `--days` option into the `from`/`to` bounds carried by every
 * cmd 590 query — the conversation round as well as the message rounds, so a
 * narrow window also means fewer conversations, fewer shards and a shorter run.
 *
 * A falsy `days` (the default) means full history. A window reaching further
 * back than {@link FULL_HISTORY_FROM} is clamped to it, so `--days 9999` is
 * exactly the default rather than a wider request never tested against the
 * server.
 *
 * @param {number|null|undefined} days - how many days back to sync.
 * @param {number} [now=Date.now()] - injectable for tests.
 * @returns {{days: number|null, from: number, to: number, clamped: boolean, label: string}}
 */
/**
 * Record that a restore settled the window it asked about.
 *
 * Two things made the freshness debounce -- the guard that stops a run from
 * re-pinging the phone -- effectively disabled:
 *
 *  - a CONFIRMED empty window (the phone answered: nothing in this range was
 *    missed) returned before the success markers were written, so it never
 *    counted. That is the common case over any window a listener was
 *    connected for: the phone hands a sync only what this client's session missed.
 *  - checkSyncFreshness never skips while any gap is pending, and nothing
 *    resolved gaps (resolveSyncGap had only test callers), so after the first
 *    listener reconnect every later run pinged the phone forever.
 *
 * Only a gap lying wholly inside the window is resolved: a --days 1 run says
 * nothing about a gap from last week. A partial run resolves none.
 *
 * @param {{from: number}} win - the window the restore asked for
 * @param {{resolveGaps?: boolean, now?: number}} [opts]
 * @returns {{resolvedGaps: number}}
 */
export function recordRestoreSuccess(win, opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    setSyncState("lastSyncOkAt", now);
    setSyncState("lastSyncOkKind", "transfer");
    // How far back this run actually covered, so a later, WIDER sync is not
    // silently skipped by the freshness debounce.
    setSyncState("lastSyncOkFrom", String(win.from));
    // The last run may be a short window; that everything was fetched once is remembered by itself.
    if (Number(win.from) <= FULL_HISTORY_FROM) setSyncState("fullSyncOkAt", now);
    forgetSynced(win.from, now);
    let resolvedGaps = 0;
    if (opts.resolveGaps) {
        for (const g of getPendingSyncGaps()) {
            if (Number(g.fromTs) >= Number(win.from) && Number(g.toTs) <= now) {
                resolveSyncGap(g.id);
                resolvedGaps++;
            }
        }
    }
    return { resolvedGaps };
}

/**
 * The error text for a restore whose batches did not decode.
 *
 * @param {"conversations"|"messages"} what
 * @param {string|null|undefined} firstError
 * @param {string|null|undefined} buildId
 * @param {boolean} [nothingOpened] - the first block of every conversation could not be decrypted
 * @returns {string}
 */
export function decodeFailureText(what, firstError, buildId, nothingOpened = false) {
    const subject = what === "conversations" ? "your conversation list" : "the messages your phone sent";
    return (
        `${subject} arrived but could not be decoded` +
        ` (${firstError || "unknown error"}; Zalo's sync protocol build ${buildId || "unknown"})` +
        (nothingOpened
            ? " — the first block of every conversation could not be decrypted, so Zalo has changed how a sync is " +
              "encrypted and your phone was not asked again; messages already saved stay"
            : "") +
        " — nothing was restored and nothing is marked as synced; update zalo-agent-cli"
    );
}

export function resolveSyncWindow(days, now = Date.now(), fromTs = undefined) {
    const since = (ts) => (ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "the beginning");

    // An explicit --from wins over --days: it is the more specific request.
    if (fromTs !== undefined && fromTs !== null && fromTs !== "") {
        const t = typeof fromTs === "number" ? fromTs : Date.parse(fromTs);
        if (Number.isFinite(t) && t >= EARLIEST_PLAUSIBLE && t <= now) {
            return { days: null, from: t, to: MAX_TS, clamped: false, label: `everything since ${since(t)}` };
        }
        return {
            days: null,
            from: FULL_HISTORY_FROM,
            to: MAX_TS,
            clamped: true,
            label: `full history (--from was not a usable date, so: everything)`,
        };
    }

    const n = Number(days);
    const full = { days: null, from: FULL_HISTORY_FROM, to: MAX_TS, clamped: false };
    if (!Number.isFinite(n) || n <= 0) return { ...full, label: "full history (everything your phone still holds)" };

    const wanted = now - n * DAY_MS;
    if (wanted <= FULL_HISTORY_FROM) {
        return { ...full, days: n, clamped: true, label: `the last ${n} days — which is all of it, so: full history` };
    }
    return {
        days: n,
        from: wanted,
        to: MAX_TS,
        clamped: false,
        label: `the last ${n} day${n === 1 ? "" : "s"} (since ${since(wanted)})`,
    };
}

/**
 * A wake-up for loops that wait on each other: `wait()` resolves at the next `fire()`.
 *
 * @returns {{wait: () => Promise<void>, fire: () => void}}
 */
function createSignal() {
    let waiters = [];
    return {
        wait: () => new Promise((r) => waiters.push(r)),
        fire: () => {
            const w = waiters;
            waiters = [];
            for (const r of w) r();
        },
    };
}

/**
 * One lookup at a time: profile lookups that run beside a restore go through here, one after another, so moving them
 * off the restore's critical path does not also make them run in parallel and meet Zalo's limit (221) sooner.
 *
 * @returns {{run: <T>(fn: () => Promise<T>) => Promise<T>, idle: () => Promise<void>}}
 */
export function createLookupLane() {
    let tail = Promise.resolve();
    return {
        run(fn) {
            const next = tail.then(fn, fn);
            tail = next.then(
                () => {},
                () => {},
            );
            return next;
        },
        idle: async () => {
            let seen;
            do {
                seen = tail;
                await seen;
            } while (seen !== tail);
        },
    };
}

const randId = (n = 32) =>
    [...crypto.randomBytes(n)]
        .map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62])
        .join("");
const b64 = (u8) => Buffer.from(u8).toString("base64");

/** Split a downloaded batch blob into its length-prefixed payload chunks (../../zalo/transfer-sync/decode.js). */
export { splitChunks };

/**
 * Decode a WebSocket frame body from Zalo (the `{encrypt, data}` envelope) with the per-session cipher key (the `key`
 * of the cmd 1/1 handshake frame): encrypt 0 plain JSON, 1 inflate only, 2 AES-GCM then inflate, 3 AES-GCM only. The
 * decoder lives with the listener (src/zalo/listener/frames.js) and is re-exported here, so the listener, the raw tap
 * and sync-v2 share one copy.
 */
export { decodeFrame };

/**
 * Has a sync session delivered everything it was asked for?
 *
 * `isLast` looks like the end marker and mostly is, but a run can
 * end its final message session with `isLast=0` and dispose it anyway. What
 * actually completes a message session is coverage: every partition in the
 * cmd 590 request has come back inside some batch's `scopes`. The conversation
 * round asks for the empty partition and its batches carry no scopes, so there
 * `isLast` is the only signal available.
 *
 * @param {{want: Set<string>, covered: Set<string>, sawLast: boolean}} state
 * @returns {boolean}
 */
/**
 * Resolve a wait budget, refusing to produce something that means "do not wait".
 *
 * This exists because of a real regression: a call site that forgot to pass the
 * budget produced `Date.now() + undefined` = NaN, every comparison against NaN
 * is false, and the wait loop exited on its first check -- so a sync round that
 * should have waited three minutes for a phone confirmation returned instantly
 * and reported "not confirmed in time".
 *
 * @param {number|undefined} budgetMs - the requested budget
 * @param {number} fallbackMs - used when the request is missing or nonsensical
 * @returns {number} a finite, positive number of milliseconds
 */
export function resolveWaitBudget(budgetMs, fallbackMs) {
    if (Number.isFinite(budgetMs) && budgetMs > 0) return budgetMs;
    if (Number.isFinite(fallbackMs) && fallbackMs > 0) return fallbackMs;
    return 30000;
}

/**
 * The api a `reconnect` callback handed back, if it handed one.
 *
 * `true` means "the same listener is live again" (the CLI re-opens the socket on
 * the api it already has). `{api}` means the caller recovered by building a new
 * api, as a daemon does after logging in again, and the restore has to carry on
 * over that api's listener instead.
 *
 * @param {unknown} back - what `opts.reconnect()` resolved
 * @returns {object|null} the new api, or null when the old one is still the one
 */
export function reconnectedApi(back) {
    return back && typeof back === "object" && back.api?.listener ? back.api : null;
}

/**
 * Which shards still have to go out, and whether a dropped socket is worth one
 * more reconnect.
 *
 * Pulled out of the wave loop because this is the part that has to stay right
 * across a disconnect: a shard the phone already served must never be asked for
 * again (it would re-fetch, and in the worst case re-prompt), and a shard that
 * was in flight when the wire died must go out again or its messages are simply
 * lost. Mixing that bookkeeping in with the decrypt/decode/store body is how it
 * gets broken quietly.
 *
 * @param {number} shardCount - how many message rounds the run needs
 * @param {object} [opts]
 * @param {number} [opts.waveSize=DEFAULT_WAVE_SIZE] sessions in flight at once
 * @param {number} [opts.maxResumes=0] reconnects allowed; 0 disables resuming
 * @returns {{remaining: () => number, resumes: () => number, done: () => boolean,
 *   pending: () => number[], nextWave: () => number[], settle: (i: number) => boolean,
 *   useResume: () => boolean}}
 */
export function createShardSchedule(shardCount, opts = {}) {
    const waveSize = Math.max(1, opts.waveSize || DEFAULT_WAVE_SIZE);
    let resumesLeft = Number.isFinite(opts.maxResumes) && opts.maxResumes > 0 ? opts.maxResumes : 0;
    let resumes = 0;
    const pending = [];
    for (let i = 0; i < Math.max(0, shardCount); i++) pending.push(i);

    return {
        remaining: () => pending.length,
        resumes: () => resumes,
        done: () => pending.length === 0,
        pending: () => pending.slice(),
        /** The shard indexes to send next -- never more than one wave at a time. */
        nextWave: () => pending.slice(0, waveSize),
        /**
         * Mark a shard settled: served, or refused by the phone. Either way it
         * is finished with, and a resume must not send it again.
         *
         * @param {number} idx - shard index
         * @returns {boolean} true when it was still pending
         */
        settle(idx) {
            const at = pending.indexOf(idx);
            if (at >= 0) pending.splice(at, 1);
            return at >= 0;
        },
        /**
         * Spend one reconnect allowance.
         *
         * @returns {boolean} true when a reconnect may be attempted
         */
        useResume() {
            if (resumesLeft <= 0) return false;
            resumesLeft--;
            resumes++;
            return true;
        },
    };
}

/**
 * Turn the end state of a restore into a `reason` and, when it failed outright,
 * the message to throw.
 *
 * These two failures need opposite advice and used to read identically:
 *
 * - **the socket died** -- nothing is wrong with the phone, and if it had
 *   already confirmed, that tap is spent; the user needs to know a re-run costs
 *   them another one.
 * - **the phone never answered** -- the connection was fine the whole time, so
 *   the only thing to do differently is confirm the prompt.
 *
 * @param {object} st
 * @param {boolean} st.socketDied - the wire dropped and could not be resumed
 * @param {boolean} st.timedOut - the wait budget ran out with the socket up
 * @param {boolean} st.confirmed - the phone answered (transfer_status >= 4)
 * @param {number} st.messagesSaved
 * @param {number} st.finished - shards served
 * @param {number} st.total - shards requested
 * @param {number} [st.resumes=0] - reconnects used
 * @param {number} [st.waitMs] - the budget, for the timeout wording
 * @param {number} [st.failedBatches] - batches the phone could not serve
 * @param {number} [st.rowErrors] - rows that could not be written to the cache
 * @param {boolean} [st.tooManyFailures] - the run was stopped because too many batches failed
 * @param {number} [st.decodeFailedSessions] - sessions whose chunks did not decode (all, or most of them)
 * @param {string} [st.decodeError] - the first reason a chunk did not decode
 * @param {boolean} [st.nothingOpened] - no session's first block could be decrypted
 * @param {string} [st.buildId] - the sync protocol build the codecs came from
 * @returns {{reason: string, error: string|null}}
 */
export function describeRestoreOutcome(st) {
    const resumes = st.resumes || 0;
    const secs = Number.isFinite(st.waitMs) ? Math.round(st.waitMs / 1000) : null;

    // What arrived could not be read: never an empty or a settled window. With nothing saved it is a failure.
    if (st.decodeFailedSessions > 0) {
        return {
            reason: st.messagesSaved ? "partial" : "decode-failed",
            error: st.messagesSaved
                ? null
                : decodeFailureText("messages", st.decodeError, st.buildId, st.nothingOpened),
        };
    }

    if (st.tooManyFailures) {
        return {
            reason: "too-many-failures",
            error: st.messagesSaved
                ? null
                : "the phone could not serve most of the batches and none arrived — nothing was restored; try again later",
        };
    }

    if (st.socketDied && !st.messagesSaved) {
        return {
            reason: "socket-lost",
            error:
                (resumes ? `the connection dropped again after ${resumes} reconnect(s)` : "the connection dropped") +
                " before any messages arrived" +
                (st.confirmed
                    ? " — your phone had already confirmed, so re-running will prompt it again"
                    : " — your phone was never prompted, so nothing was spent"),
        };
    }
    if (st.timedOut && !st.messagesSaved) {
        return {
            reason: "timeout",
            error: st.confirmed
                ? `your phone confirmed but served no messages within ${secs ?? "the"}${secs ? "s" : " budget"} — the connection stayed up the whole time`
                : `your phone did not answer the sync prompt${secs ? ` within ${secs}s` : ""} — the connection stayed up, so nothing was lost; re-run and confirm it`,
        };
    }
    if (st.finished < st.total) return { reason: st.socketDied ? "socket-lost" : "partial", error: null };
    // Every shard came back, but some of what the phone was asked for did not: that is not complete.
    if (st.failedBatches > 0) return { reason: "partial", error: null };
    // Every shard came back and was asked for in full, but a row did not reach the cache: a hole is not complete.
    if (st.rowErrors > 0) return { reason: "partial", error: null };
    return { reason: "complete", error: null };
}

export function isSessionComplete(state) {
    return isTransferSessionComplete(state);
}

export class SyncV2 {
    /**
     * @param {object} api - a logged-in session (from getApi()).
     * @param {string} accountName - ownId; picks the account data dir.
     */
    constructor(api, accountName) {
        this.api = api;
        this.accountName = accountName;
        const dataRoot =
            process.env.ZALO_DATA_DIR ||
            process.env.ZALO_DB_DIR ||
            resolve(
                process.env.ZALO_CONFIG_DIR ||
                    resolve(process.env.USERPROFILE || process.env.HOME || "", ".zalo-agent-cli"),
                "accounts",
            );
        this.accountDir = resolve(dataRoot, accountName);
    }

    /** Build opaque-globalId -> {id, name, type} from the friend + group lists. */
    async _buildThreadMap(log) {
        const map = new Map();
        this.userAliases = await readUserAliases(this.api, log);
        try {
            const friends = await this.api.getAllFriends();
            const arr = Array.isArray(friends) ? friends : friends?.data || [];
            noteProfiles(arr);
            for (const f of arr)
                if (f.globalId)
                    map.set(f.globalId, {
                        id: String(f.userId),
                        name: currentUserName(f.userId, f, this.userAliases).name,
                        zaloName: f.zaloName || "",
                        snapshotName: f.zaloName || f.displayName || "",
                        type: "dm",
                    });
        } catch (e) {
            log(`friend list unavailable (${e.message}); DM names/ids may be missing`);
        }
        try {
            const groups = await this.api.getAllGroups();
            const gridVer = groups?.gridVerMap || groups?.data?.gridVerMap || {};
            const gids = Object.keys(gridVer);
            for (let i = 0; i < gids.length; i += 50) {
                // Watched: a group the fetch lists as removed was disbanded (src/core/group-exit.js).
                const own = /^[1-9][0-9]*$/.test(String(this.accountName || "")) ? String(this.accountName) : null;
                const info = await getGroupInfoWatched(this.api, own, gids.slice(i, i + 50)).catch(() => ({}));
                const gi = info?.gridInfoMap || info?.data?.gridInfoMap || {};
                for (const g of Object.values(gi))
                    if (g.globalId) map.set(g.globalId, { id: String(g.groupId), name: g.name || "", type: "group" });
            }
        } catch (e) {
            log(`group list unavailable (${e.message}); group names/ids may be missing`);
        }
        return map;
    }

    /**
     * Refresh already-cached titles even if this restore window has no messages for them.
     *
     * One entry per friend and group (thousands on a large account): written in bounded transactions with the event
     * loop handed back between them (./slices.js). One commit per entry held the loop for 8 s and then 30 s on a shared
     * disk, long enough for a leased daemon to stop on its own lease.
     *
     * @param {Map<string, object>|Iterable<{id: string, type: string, name: string}>} threads - the thread map, or
     *   some of its entries
     * @returns {Promise<void>}
     */
    async _refreshThreadNames(threads) {
        const list = [...(threads instanceof Map ? threads.values() : threads)]
            .filter(Boolean)
            .map((t) => ({ id: t.id, type: t.type, name: t.name }));
        await this._nameWrites("threadTitles", list);
    }

    /**
     * Run one of the restore's name writes (./store-core.js `NAME_WRITES`): in the store worker while the restore has
     * one, so thousands of titles never hold this thread; else here, in bounded transactions.
     *
     * @param {string} name
     * @param {unknown[]} items
     * @returns {Promise<void>}
     */
    async _nameWrites(name, items) {
        if (!items.length) return;
        const store = this._store?.alive() ? this._store : null;
        const r = store ? await store.names(name, items) : await runNameWrites(name, items);
        if (r?.errors) this._log?.(`${r.errors} name write(s) failed (${name}): ${r.firstError}`);
    }

    /**
     * Refresh existing DM peers outside the requested message window, including non-friends.
     *
     * Every non-friend DM peer in the cache is looked up: up to 500 uids per
     * request, one request at a time (../name-refresh.js). Peers whose cached title is missing or just their id go
     * first, because those are the ones a restore can actually improve. When Zalo answers 221 (too many requests)
     * the refresh stops for this run, the refused request's uids are parked for an hour (or until the server's
     * `nextTs`), and the result says how many were left. ZALO_SYNC_NAME_REFRESH_MAX, when set, is an opt-in cap.
     *
     * @param {Map<string, object>} threadMap
     * @param {(message: string) => void} [log]
     * @returns {Promise<object>} what ../name-refresh.js `refreshProfiles` reported
     */
    async _refreshDmNames(threadMap, log = () => {}) {
        const profiles = new Map(
            [...threadMap.values()]
                .filter((t) => t.type === "dm" && t.zaloName)
                .map((t) => [t.id, { zaloName: t.zaloName }]),
        );
        const peers = getRecentThreads(-1, "dm");
        const unknown = (t) => !t.name || String(t.name) === String(t.threadId);
        const wanted = peers.filter((t) => !profiles.has(String(t.threadId)));
        wanted.sort((a, b) => Number(unknown(b)) - Number(unknown(a)));
        const envCap = Number.parseInt(process.env.ZALO_SYNC_NAME_REFRESH_MAX ?? "", 10);
        const chosen = Number.isFinite(envCap) && envCap >= 0 ? wanted.slice(0, envCap) : wanted;
        if (wanted.length) {
            log(
                `refreshing ${chosen.length} of ${wanted.length} non-friend DM peer name(s)` +
                    (chosen.length < wanted.length ? ` (ZALO_SYNC_NAME_REFRESH_MAX=${envCap})` : ""),
            );
        }
        const chosenIds = chosen.map((t) => String(t.threadId));
        let canLookup = false;
        try {
            canLookup = typeof this.api?.getUserInfo === "function";
        } catch {
            /* a live-API proxy throws while the session re-logs in */
        }
        const refresh = canLookup
            ? await refreshProfiles(
                  this.api,
                  chosenIds.filter((id) => /^[1-9][0-9]*$/.test(id)),
                  { stateFile: parkedFile(this.accountDir), log },
              )
            : { profiles: new Map(), asked: 0, left: 0, parkedSkipped: 0, stoppedBy: null, parkedUntil: null };
        for (const [id, profile] of refresh.profiles) profiles.set(id, profile);
        const aliases = this.userAliases || new Map();
        // A peer whose profile was not fetched keeps its cached title, unless the owner gave it an alias.
        const names = new Map(
            [...profiles.keys(), ...chosenIds.filter((id) => aliases.has(id))].map((id) => [
                id,
                currentUserName(id, profiles.get(id), aliases),
            ]),
        );
        this.nameRefresh =
            refresh.stoppedBy || refresh.parkedSkipped
                ? {
                      peers: chosenIds.length,
                      refreshed: refresh.asked,
                      left: refresh.left,
                      parked: refresh.parkedSkipped,
                      stoppedBy: refresh.stoppedBy,
                      parkedUntil: refresh.parkedUntil,
                  }
                : null;
        // Hundreds to thousands of titles: in bounded transactions, the loop handed back between them (./slices.js).
        await this._nameWrites(
            "dmTitles",
            [...names].map(([id, current]) => [id, current.name]),
        );
        return refresh;
    }

    /**
     * The names of the non-friend DM peers the tier-3 resolve found ids for, looked up after their messages were
     * stored: each takes its title (alias first), and its rows stored without a sender name take the name. What a
     * rate limit or a cancel kept from being looked up is queued for the fill-in (./deferred-names.js).
     *
     * @param {Map<string, {id: string}>} extra - opaque conversation id -> user id
     * @param {Map<string, object>} threadMap
     * @param {(m: string) => void} log
     * @param {AbortSignal} [signal]
     */
    async _nameResolved(extra, threadMap, log, signal) {
        const uids = [...new Set([...extra.values()].map((v) => String(v.id)))];
        const { names, zaloNames, stoppedBy } = await lookupUserNames(this.api, uids, log, { signal });
        const writes = [];
        for (const [gid, v] of extra) {
            const uid = String(v.id);
            const name = names.get(uid) || "";
            if (!name) {
                if (stoppedBy) this._deferredUids?.add(uid);
                continue;
            }
            const zaloName = zaloNames.get(uid) || "";
            const current = currentUserName(uid, { zaloName }, this.userAliases).name;
            const entry = threadMap.get(gid);
            if (entry) Object.assign(entry, { name: current, zaloName, snapshotName: name });
            // A thread already stored takes the title now (and its rows stored without a sender name take the name);
            // one stored later takes it from the thread map.
            writes.push({ uid, name, current });
        }
        // Two writes per conversation, hundreds of conversations: in the store worker, or in bounded transactions.
        await this._nameWrites("resolvedNames", writes);
        this._senders?.refresh?.();
    }

    /**
     * The account's own global id, user id and name, from its profile. It is in neither the friend nor the group list, so
     * without it the account's own messages wait for a sender lookup, and keep the opaque id when Zalo limits those.
     *
     * @param {(m: string) => void} log
     * @returns {Promise<{globalId: string, id: string, name: string}|null>}
     */
    async _selfIdentity(log) {
        if (typeof this.api?.fetchAccountInfo !== "function") return null;
        try {
            const p = (await this.api.fetchAccountInfo())?.profile;
            const id = String(p?.userId || this.accountName || "");
            return p?.globalId ? { globalId: String(p.globalId), id, name: p.zaloName || p.displayName || "" } : null;
        } catch (e) {
            log(`own profile unavailable (${e?.message || e}); own messages wait for the sender lookup`);
            return null;
        }
    }

    /** Refresh the active account's own display name via onSelfName if provided. */
    async _refreshSelfName(onSelfName) {
        if (typeof onSelfName !== "function") return;
        const ownId = String(this.accountName || "");
        if (!/^[1-9][0-9]*$/.test(ownId)) return;
        try {
            const names = await resolveCurrentUserNames(this.api, [ownId], { aliases: new Map() });
            const self = names.get(ownId);
            if (self && self.source === "zalo" && self.name) {
                await onSelfName(self.name);
            }
        } catch {
            /* best-effort registry sync */
        }
    }

    /**
     * Run the full restore. Assumes the caller holds the account lock AND has
     * already started the listener: this adds and removes its own socket taps,
     * it never starts or stops the listener itself.
     *
     * @param {object} [opts]
     * @param {number|null} [opts.days=null] only sync the last N days; falsy = full history.
     * @param {string|number} [opts.from] explicit lower bound (date string or epoch ms); beats `days`.
     * @param {number} [opts.shardSize=30] partitions per message round (server caps ~30).
     * @param {number} [opts.waveSize=30] message sessions requested ahead of the ones being consumed (at most 30).
     * @param {number} [opts.concurrency=4] message sessions consumed at once (1 to 5), as Zalo does.
     * @param {number} [opts.recentConversations=10] conversations in the recent round asked for first (0: none).
     * @param {number} [opts.recentMessages=100] messages per conversation in the recent round.
     * @param {number} [opts.decodeWorkers=2] decode worker threads (0: decode on the main thread).
     * @param {{url: URL|string, data?: object}} [opts.decodeWorker] with `codecs`: a decode worker entry that brings
     *   its own stand-in codecs, and what it is started with (tests only; without it a test's codecs decode on the
     *   main thread)
     * @param {number} [opts.waitMs=120000] per-phase wait budget.
     * @param {(s: {phase: string, detail?: string}) => void} [opts.onStatus]
     * @param {boolean} [opts.liveStore=true] false when the caller already taps live traffic
     * @param {number|false} [opts.keepAlive] heartbeat interval in ms, or false when the
     *   caller already pings this socket for the whole window it owns.
     * @param {number} [opts.settleMs] pause before the first request (default 1200; tests only)
     * @param {number} [opts.pollMs] how often a wait looks at its session (default 300; tests only)
     * @param {string} [opts.tempKey] the `temp_key` of a `transfer_after_login` control, to ask for the sync without a
     *   tap on the phone (Y8); empty by default
     * @param {{resend?: (() => {waiting: boolean, waitMs?: number})|null}} [opts.control] filled while the phone's
     *   answer is waited for: `resend()` asks the phone again, or says that nothing waits, or how long to wait first
     * @param {AbortSignal} [opts.signal] cancel the run: it stops asking, keeps what already arrived, releases every
     *   open session with reason 0 (cancelled) and resolves with `reason: "cancelled"`
     * @param {boolean} [opts.fullResync] forget what earlier runs settled and ask for every conversation in full
     * @param {{zproto: object, M: object, C: object}} [opts.codecs] decryption and decoding stand-ins (tests only)
     * @param {number} [opts.stallNoteMs=60000] how long a session may be waited for before the run says what it lacks
     * @param {number} [opts.stallIdleMs=60000] how long an incomplete session may sit with the phone idle before it is failed
     * @param {number} [opts.maxResumes] reconnects this run may spend (default 3, at most 5); each one
     *   that needs the phone's confirmation again costs the owner a tap.
     * @param {() => Promise<boolean|{api: object}>} [opts.reconnect] re-open the listener socket
     *   after a drop and resolve true once it is live. Supplied by the caller because this class
     *   never starts or stops the listener itself. Without it a dropped socket ends the run.
     *   A caller that cannot reuse the old listener (a daemon, which re-logs-in and builds a new
     *   api) resolves `{api}` instead: the restore carries on over that api's listener.
     * @returns {Promise<{conversations:number, messagesSaved:number, threadsMapped:number, threadsUnmapped:number, reason:string, days:number|null, from:number, confirmed:boolean, resumes:number, rePrompted:boolean}>}
     */
    async restore(opts = {}) {
        this._senders = null;
        this.nameRefresh = null;
        this._background = [];
        this._deferredUids = new Set();
        this._store = null;
        // The watchdog: how long this thread's event loop was held while the restore ran (it should never be: the
        // decoding and storing run in worker threads). Said in the result, in the progress events and in the log.
        const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
        loopDelay.enable();
        this._loopDelay = loopDelay;
        // Where the run is, as data beside the sentences (./progress.js): an event of its own, with no sentence, each
        // time it changes. The record of the run follows each phase, and is refreshed while the run lives, so a killed
        // one can be told.
        let recorded = null;
        const progress = createSyncProgress({
            onChange: (p) => {
                if (recorded?.phase !== p.phase || recorded.askedAt !== p.askedAt) recordRun(p);
                recorded = p;
                opts.onStatus?.({ phase: "state", detail: "", progress: p });
            },
        });
        const beat = setInterval(() => recordRun(progress.snapshot()), RUN_BEAT_MS);
        beat.unref?.();
        this._progress = progress;
        this._nothingToAsk = false;
        opts.onStatus?.({ phase: "state", detail: "", progress: progress.snapshot() });
        let res;
        try {
            res = await this._restoreRun(opts);
            progress.ended(res, { nothing: this._nothingToAsk });
        } catch (e) {
            loopDelay.disable();
            progress.failed(e);
            throw e;
        } finally {
            clearInterval(beat);
            // The name lookups that ran beside the restore (never in its way): finished before it reports. A cancel
            // or a rate limit ends them quickly; what they did not get is queued below.
            // A finished task may queue another (the tier-3 ids queue their names), so wait until none is added.
            for (let seen = 0; seen < this._background.length;) {
                const batch = this._background.slice(seen);
                seen = this._background.length;
                await Promise.allSettled(batch);
            }
            try {
                await this._senders?.settle?.();
            } catch {
                /* the lookups never throw; this is belt and braces */
            }
            // What a rate limit (or a cancel) kept this run from looking up: queued for the fill-in.
            // Every name write is in: the store worker can go.
            try {
                await this._store?.close();
            } catch {
                /* it is ending anyway */
            }
            this._store = null;
            const deferred = this._senders?.deferred?.() ?? { opaque: [], uids: [] };
            deferred.uids = [...new Set([...deferred.uids, ...this._deferredUids])];
            if (deferred.opaque.length || deferred.uids.length) {
                try {
                    queueDeferredNames(this.accountDir, deferred);
                } catch {
                    /* the queue is best-effort: the next replay resolves these too */
                }
            }
        }
        // The fill-in, when the cool-down is over by now (a long restore outlasts it).
        let fill = null;
        try {
            fill = await fillDeferredNames(this.api, this.accountDir, { log: () => {}, signal: opts.signal });
        } catch {
            /* best-effort */
        }
        const queued = fill?.left ?? 0;
        loopDelay.disable();
        const eventLoop = loopDelayOf(loopDelay);
        opts.onStatus?.({
            phase: eventLoop.maxMs >= LOOP_WARN_MS ? "warn" : "info",
            detail:
                `event loop: the longest wait while this restore ran was ${eventLoop.maxMs} ms ` +
                `(p99 ${eventLoop.p99Ms} ms)`,
            eventLoop,
        });
        // The non-friend name refresh ran beside the restore, so its report may have come after the result was built.
        if (this.nameRefresh && !res.nameRefresh) res = { ...res, nameRefresh: this.nameRefresh };
        res = { ...res, eventLoop };
        return queued ? { ...res, namesDeferred: queued } : res;
    }

    /** The restore itself; see {@link SyncV2#restore}. */
    async _restoreRun(opts = {}) {
        // The server decides whether this account may sync from the phone at all:
        // `settings.features.sync_2_web.enable` false means no sync. (Live, 2026-10-28: true on a paid
        // and on a free account alike, with the same 300 s timeouts; the block does not depend on the zCloud plan.)
        if (this.api.getContext?.()?.settings?.features?.sync_2_web?.enable === false) {
            throw new Error(
                "Zalo has turned the phone-backed sync off for this account (the server's sync_2_web setting is off). " +
                    "Nothing was asked of the phone.",
            );
        }
        const shardSize = Math.min(30, Math.max(1, opts.shardSize || 30));
        const waveSize = Math.min(30, Math.max(1, opts.waveSize || DEFAULT_WAVE_SIZE));
        const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, opts.concurrency || DEFAULT_CONCURRENCY));
        const recentConversations = Number.isInteger(opts.recentConversations)
            ? Math.max(0, opts.recentConversations)
            : RECENT_CONVERSATIONS;
        const recentMessages = Math.max(
            1,
            Number.isInteger(opts.recentMessages) ? opts.recentMessages : RECENT_MESSAGES,
        );
        const stallNoteMs = opts.stallNoteMs ?? STALL_NOTE_MS;
        const stallIdleMs = opts.stallIdleMs ?? STALL_IDLE_MS;
        const waitMs = Math.max(30000, opts.waitMs || CONFIRM_WAIT_MS);
        // How long the socket is given to settle before the first request, and how often a wait looks at its session.
        // Both only ever change in a test.
        const settleMs = Number.isFinite(opts.settleMs) ? opts.settleMs : 1200;
        const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 300;
        // How long a request waits for Zalo's ack, and the pauses before it is asked again. Only a test changes them.
        const requestAckMs = Number.isFinite(opts.requestAckMs) ? opts.requestAckMs : undefined;
        const requestRetryDelaysMs = Array.isArray(opts.requestRetryDelaysMs)
            ? opts.requestRetryDelaysMs
            : REQUEST_RETRY_DELAYS_MS;
        const onStatus = typeof opts.onStatus === "function" ? opts.onStatus : () => {};
        const log = (m) => onStatus({ phase: "info", detail: m });
        const progress = this._progress ?? createSyncProgress();
        // The key the phone offered at a QR login with auto sync ticked (a `transfer_after_login` control), when the
        // caller has one. Sent with the conversation request only.
        const tempKey = typeof opts.tempKey === "string" ? opts.tempKey : "";
        /** Has the caller asked to stop? Looked at between waits, never inside one request. */
        const aborted = () => opts.signal?.aborted === true;
        /** Set once the run was cut short on purpose: decides the reason sessions are released with. */
        let cancelled = false;
        const cancelError = () => Object.assign(new Error("cancelled"), { reason: "cancelled", cancelled: true });
        // The caller announces the window (it also decides the debounce on it);
        // it comes back on the result too, so no status line is emitted here.
        const win = resolveSyncWindow(opts.days, Date.now(), opts.from);

        // `opts.codecs` stands in for the decryption assets: a test runs the whole restore against a fake phone
        // with codecs of its own. The product never passes it.
        let codecs = opts.codecs;
        let assets = null;
        if (!codecs) {
            onStatus({ phase: "assets", detail: "loading decryption assets" });
            // One cache for every account of the host; an account's own older cache is read only as a fallback.
            assets = await ensureAssets(resolve(CONFIG_DIR, "sync-assets"), log, {
                fallbackDirs: [resolve(this.accountDir, "sync", "zproto-cache")],
            });
            // Our own loader and schema, the downloaded ones as fallback; the choice is said once, here.
            codecs = await loadCodecs(assets, { log });
        }
        const { zproto } = codecs;
        /** The sync protocol build the codecs came from, for the report. */
        const buildId = codecs.buildId ?? (assets?.dir ? basename(assets.dir) : null);
        // Decrypting and decoding a message session runs in worker threads. A test's stand-in codecs reach the
        // workers only through a worker entry of their own (`decodeWorker`).
        const decodeWorkers = Number.isInteger(opts.decodeWorkers)
            ? Math.max(0, opts.decodeWorkers)
            : DEFAULT_DECODE_WORKERS;
        // Storing runs in the store worker (./store-worker.js), on a database connection of its own, so this thread
        // (the socket, live messages, every MCP call) never waits on a sync. A test whose codecs cannot cross to a
        // thread stores here (`storeWorker: false`), unless it names a codecs module the worker can load
        // (`storeWorker: {codecs: URL, data}`).
        const workerCodecs = opts.storeWorker && typeof opts.storeWorker === "object" ? opts.storeWorker.codecs : null;
        const useStoreWorker = opts.storeWorker !== false && (Boolean(assets) || Boolean(workerCodecs));
        const pool =
            !useStoreWorker && decodeWorkers > 0 && (assets || opts.decodeWorker?.url)
                ? createDecodePool({
                      size: decodeWorkers,
                      assets,
                      workerUrl: opts.decodeWorker?.url,
                      workerData: opts.decodeWorker?.data,
                      log,
                  })
                : null;

        initDb(resolve(this.accountDir, "zalo.db"));
        /** Where batches are decoded and stored (./store-client.js). */
        let store;
        if (useStoreWorker) {
            store = createWorkerStore({
                assets,
                codecsModule: workerCodecs,
                codecsData: opts.storeWorker?.data,
                decodeWorkers,
                decodeWorkerUrl: opts.decodeWorker?.url,
                decodeWorkerData: opts.decodeWorker?.data,
                log,
            });
        } else {
            store = createInlineStore({ decode: (blob, ctx, cls) => decodeBlob(blob, ctx, cls), aborted });
        }
        this._store = store;
        this._log = log;
        // A cancel stops the store in progress before its next transaction.
        const onAbort = () => store.abort();
        opts.signal?.addEventListener?.("abort", onAbort, { once: true });
        // A full resync trusts nothing an earlier run settled (Y5c).
        if (opts.fullResync) deleteSyncRanges();
        // The friend and group lists map a conversation to its thread. They are read while the phone is asked for
        // the conversation list, and waited for only once that list is in.
        onStatus({ phase: "contacts", detail: "reading friend/group lists for thread mapping" });
        const threadMapReady = this._buildThreadMap(log).catch((e) => {
            log(`friend/group lists unavailable (${e?.message || e}); names/ids may be missing`);
            return new Map();
        });
        /** @type {Map<string, object>} filled in once the lists are read */
        let threadMap = new Map();
        /** Created with the thread map; stores read senders from it, the lookups run in the background. */
        let senders = null;
        // Profile lookups beside the restore go one at a time (see createLookupLane).
        const lane = createLookupLane();
        /** Run name work beside the restore: never awaited by the text path, awaited by restore() before it reports. */
        const background = (label, fn) => {
            const p = lane.run(fn).catch((e) => log(`${label}: ${e?.message || e}`));
            this._background.push(p);
            return p;
        };
        /** Wait for the thread map, then build what reads it (the sender resolver). Done once. */
        let mapped = null;
        const awaitThreadMap = () =>
            (mapped ??= (async () => {
                threadMap = await threadMapReady;
                senders = createSenderResolver(this.api, threadMap, {
                    self: await this._selfIdentity(log),
                    log,
                    signal: opts.signal,
                    resolveUsers: (...a) => lane.run(() => resolveNonFriendDms(...a)),
                    // Senders resolved after their rows were stored: they take the user id (and name, where blank),
                    // in bounded transactions (./slices.js); a round can resolve thousands of senders.
                    onResolvedAll: (fills) =>
                        this._nameWrites(
                            "opaqueSenders",
                            fills.map(([opaque, user]) => [opaque, { id: user.id, name: user.name }]),
                        ),
                });
                this._senders = senders;
                // Beside the restore, not in its way: the stores write the same titles for what they store.
                this._background.push(
                    this._refreshThreadNames(threadMap.values()).catch((e) => log(`thread titles: ${e?.message || e}`)),
                );
            })());
        /**
         * Names an earlier restore left for later because Zalo was limiting lookups (./deferred-names.js), the
         * non-friend DM titles, and the account's own name: all beside the restore, none in its way. Queued after the
         * tier-3 ids, which stores may wait for.
         */
        const startNameWork = () => {
            background("deferred names", () =>
                fillDeferredNames(this.api, this.accountDir, { log, signal: opts.signal }),
            );
            background("name refresh", () => this._refreshDmNames(threadMap, log));
            background("own name", () => this._refreshSelfName(opts.onSelfName));
        };

        // `let`: a daemon recovers a lost socket by logging in again, which builds a new api and a new
        // listener, and `opts.reconnect` can hand that api back (see `reconnect` below).
        let L = this.api.listener;
        const sessions = new Map(); // syncId -> {kind, batches:[], statuses:[], done, err}
        // Sending a request, reading its ack, releasing a session and remembering the open ones (Y4a, Y6, Y7).
        // It follows `L`, so a reconnect that replaces the listener is followed too.
        const channel = createSyncChannel({
            getListener: () => L,
            decode: (parsed) => decodeFrame(parsed, L.cipherKey),
            // The phone's session ids, sealed under the account's data key (src/core/keystore/).
            store: createSessionStore(resolve(this.accountDir, "sync", "open-sessions.json"), {
                codec: codecForDir(this.accountDir),
            }),
            log,
            ...(requestAckMs !== undefined && { ackTimeoutMs: requestAckMs }),
        });
        // A batch is fetched the moment the phone announces it, two at a time (Y3), not when its turn to be
        // decoded comes.
        // In the account's own identity and over its proxy (plan item ZP-01), not the global fetch.
        const downloader = createBatchDownloader({ fetchImpl: createDownloadFetch(this.api) });
        const onMsg = async (buf) => {
            channel.handleFrame(buf);
            for (const ctl of readTransferControls(buf, (parsed) => decodeFrame(parsed, L.cipherKey))) {
                const s = sessions.get(ctl.syncId);
                // A session whose request went unanswered was given up and asked for again as a new one: whatever
                // the phone still sends for it is not fetched.
                if (!s || s.abandoned) continue;
                const ev = applyControl(s, { act: ctl.act, data: ctl.data });
                if (ev.type === "batch" && ev.batch.msgUrl) downloader.start(ev.batch.msgUrl);
                if (ev.type === "status") progress.phoneStatus(ev.cls.kind);
                else if (ev.type === "batch" || ev.type === "failure")
                    progress.arrived([...s.covered, ...s.failed], { counts: !s.recent });
                if (ev.type === "status") {
                    if (ev.cls.status === 3) {
                        onStatus({
                            phase: "confirm",
                            detail: "Confirm the sync request on your phone (tap ĐỒNG BỘ NGAY)",
                        });
                    } else if (ev.cls.fatal) {
                        onStatus({ phase: "warn", detail: `your phone ended the sync: ${ev.cls.message}` });
                    }
                } else if (ev.type === "failure") {
                    onStatus({
                        phase: "warn",
                        detail:
                            `the phone could not serve ${ev.partitions.length} partition(s)` +
                            (ev.code !== null ? ` (error ${ev.code})` : ""),
                    });
                }
            }
        };

        // A sync does not freeze the socket: new messages keep arriving
        // on the same socket and keep being stored. A full-history run holds this
        // socket for many minutes, so without this everything that landed during
        // it was dropped -- a hole precisely where the sync promises completeness.
        // A caller holding the socket across several stages (`zalo-agent sync`)
        // attaches one tap for its whole window and passes liveStore:false, so
        // no live event is stored twice.
        const detachLive =
            opts.liveStore === false
                ? () => {}
                : attachLiveStore(L, (what, detail) =>
                      onStatus({
                          phase: "live",
                          detail: `stored a live ${what}${detail?.threadId ? ` in ${detail.threadId}` : ""}`,
                      }),
                  );

        // Why the socket went away matters: Zalo's 3000 means "another session
        // took the account", anything else points elsewhere. Without this the
        // only symptom is a silent stall, which is what made the first two
        // runs so hard to diagnose.
        let closeInfo = null;
        // Declared before the close handler that reads it: the handler reports
        // how long the heartbeat had gone unanswered when the wire died.
        let keeper = null;
        const onClose = (code, reason) => {
            closeInfo = { code, reason: String(reason || "") };
            // A 1006 carries no close frame, so the only thing that can say
            // whether the wire had already gone quiet is our own heartbeat.
            // Zalo echoes every cmd 2/1 straight back, so a ping count well
            // ahead of the echo count is a half-open socket we noticed late --
            // the one piece of evidence a bare 1006 otherwise never leaves.
            const hb = keeper?.stats();
            closeInfo.heartbeat = hb?.sent
                ? `${hb.echoed}/${hb.sent} echoed, last ${Math.round(hb.silentMs / 1000)}s ago`
                : "";
            onStatus({
                phase: "warn",
                detail:
                    `socket closed (code ${code}${closeInfo.reason ? ": " + closeInfo.reason : ""})` +
                    (closeInfo.heartbeat ? ` — heartbeat ${closeInfo.heartbeat}` : ""),
            });
        };
        const onSockErr = (e) => {
            closeInfo = closeInfo || { code: "error", reason: e?.message || String(e) };
            onStatus({ phase: "warn", detail: `socket error: ${closeInfo.reason}` });
        };

        // Everything below is attached to the RAW socket, so all of it has to be
        // re-attached after a reconnect -- `L.ws` is a different object then, and
        // the listener nulls the old one. (`attachLiveStore` taps the Listener, which
        // outlives the socket, so it is deliberately not in here.)
        const attachSocketTaps = () => {
            try {
                L.ws.on("message", onMsg);
                L.ws.on("close", onClose);
                L.ws.on("error", onSockErr);
            } catch {
                /* an older ws shape without these events is not fatal */
            }
            if (opts.keepAlive !== false) {
                keeper = startKeepAlive(L, {
                    intervalMs: typeof opts.keepAlive === "number" ? opts.keepAlive : undefined,
                    // The interval the server gave this session at login.
                    advisedMs: Number(this.api.getContext?.()?.settings?.features?.socket?.ping_interval),
                });
            }
        };
        const detachSocketTaps = () => {
            try {
                keeper?.stop();
            } catch {
                /* already stopped */
            }
            keeper = null;
            for (const [ev, fn] of [
                ["message", onMsg],
                ["close", onClose],
                ["error", onSockErr],
            ]) {
                try {
                    L.ws?.removeListener?.(ev, fn);
                } catch {
                    /* the socket may already be gone */
                }
            }
        };
        attachSocketTaps();

        /**
         * One reconnect attempt, then re-arm every raw-socket tap on the new
         * wire. The caller owns starting the listener (this class never does),
         * so it supplies `opts.reconnect`; without one a dropped socket stays
         * dropped, exactly as before.
         *
         * @returns {Promise<boolean>} true when a live socket is back
         */
        const reconnect = async () => {
            if (typeof opts.reconnect !== "function") return false;
            detachSocketTaps();
            let ok = false;
            try {
                const back = await opts.reconnect();
                ok = Boolean(back);
                // A new api means a new listener: the old one's socket is gone for good.
                const next = ok ? reconnectedApi(back) : null;
                if (next) {
                    this.api = next;
                    L = next.listener;
                }
            } catch (e) {
                onStatus({ phase: "warn", detail: `reconnect failed: ${e?.message || e}` });
                return false;
            }
            if (!ok || !L.ws || L.ws.readyState > 1) return false;
            closeInfo = null;
            attachSocketTaps();
            progress.reconnected();
            return true;
        };

        const newSession = (kind, wantPartitions = [], recentRound = false) => {
            const id = randId();
            // Completion is measured by coverage: every partition asked for has to come back in some
            // batch's `scopes`, or be reported as failed (see ../../zalo/transfer-sync/transfer.js).
            const session = createTransferSession({ kind, want: wantPartitions });
            // What the recent round brings comes again in the full rounds: it is not counted as progress.
            if (recentRound) session.recent = true;
            sessions.set(id, session);
            return id;
        };

        /**
         * Wait for one session to finish.
         *
         * `isLast` is NOT a reliable end marker -- a run can end
         * its final message session with isLast=0 and dispose it anyway. What
         * actually marks a message session complete is that every requested
         * partition has appeared in a batch's `scopes`. The conversation round
         * asks for the empty partition and carries no scopes, so it still falls
         * back to isLast.
         *
         * Returns why it stopped, so the caller can tell "no data" from
         * "the socket died" from "the phone never answered", and "halted" when `halted()` says another session
         * stopped the run while this one was waited for.
         */
        const waitDone = async (id, budgetMs, halted = () => false) => {
            const dl = Date.now() + resolveWaitBudget(budgetMs, waitMs);
            const s = sessions.get(id);
            let noted = Date.now();
            while (!s.done && !s.err && !s.fatal && Date.now() < dl) {
                if (aborted()) return "cancelled";
                // Another session of the pipeline stopped the run (a "no", a timeout, a dead socket).
                if (halted()) return "halted";
                // A minute of waiting says what the session has and what it lacks: without it a phone that went
                // quiet looks exactly like work in progress (seen live, 2026-10-28: ten minutes of nothing).
                if (Date.now() - noted >= stallNoteMs) {
                    noted = Date.now();
                    onStatus({ phase: "wait", detail: describeWait(s) });
                }
                // A phone that says it is idle and stays so is not coming back.
                // A message session the phone left incomplete and idle: failed for this run, asked again at the end.
                if (s.kind === "msg" && isStalledIdle(s, { afterMs: stallIdleMs })) return "stalled";
                if (isIdleTooLong(s)) return "idle-timeout";
                // A closed socket can never deliver the rest, so stop now
                // instead of burning the whole budget waiting on a dead wire.
                // The listener sets `ws = null` on close, so an absent socket is
                // just as dead as one reporting CLOSING/CLOSED -- checking only
                // readyState missed every real disconnect.
                if (!L.ws || L.ws.readyState > 1) return "socket-closed";
                await new Promise((r) => setTimeout(r, pollMs));
            }
            // The phone ended the sync (rejected, cancelled, busy, low on storage, signed out).
            if (s.fatal) return "declined";
            if (s.err) return "error";
            if (s.done) return "done";
            return "timeout";
        };

        /** What a session that is still waited for has: batches, conversations covered of those asked, phone statuses. */
        const describeWait = (s) => {
            const status = `phone status ${s.statuses.length ? s.statuses.slice(-4).join(",") : "none"}`;
            if (s.kind === "conv")
                return `still waiting for the phone: ${s.batches.length} batch(es) of the conversation list so far, ${status}`;
            return (
                `still waiting for the phone: ${s.batches.length} batch(es) so far, ${s.covered.size} of ${s.want.size} ` +
                `conversation(s) covered, ${s.failed.size} failed, last batch ${s.sawLast ? "seen" : "not seen"}, ${status}`
            );
        };

        /**
         * Send one cmd 590 and wait until Zalo acknowledges it (Y4a): requests are paced by their acks, so a
         * request is never sent into a queue that has not taken the one before it.
         *
         * No request waits on a release: every session is released together at the end of the run.
         *
         * @returns {Promise<{socketClosed: boolean}>} `socketClosed` when the wire died before the ack; any other
         *   failure throws with words the person can act on
         */
        const sendRequest = async (kind, id, ek, req, tempKey = "") => {
            try {
                await channel.request({
                    tempKey,
                    kind,
                    syncId: id,
                    ek: b64(ek.publicKey),
                    ik: b64(ik.publicKey),
                    req,
                    deviceName: DEVICE_LABEL,
                });
                return { socketClosed: false };
            } catch (e) {
                if (!(e instanceof SyncRequestError)) throw e;
                if (e.failure === REQUEST_FAILURE.SOCKET_CLOSED) return { socketClosed: true };
                if (e.failure === REQUEST_FAILURE.NOT_SUPPORTED) {
                    throw Object.assign(
                        new Error(
                            `Zalo refused the sync request: this client's protocol version is not supported (${e.message})`,
                        ),
                        { reason: "client-not-supported" },
                    );
                }
                throw Object.assign(new Error(`Zalo did not take the sync request: ${e.message}`), {
                    reason: e.failure,
                });
            }
        };

        /** The first request Zalo left unanswered through every try: the run stops asking and keeps what it has. */
        let requestFailure = null;
        /**
         * Ask for one session; while Zalo leaves the request unanswered, ask again as a new session (a fresh id and
         * key) after each pause of `delays`. The session given up on stays written down and is released at the end of
         * the run (failed); what the phone may still send for it is ignored. The conversation round passes no pauses:
         * its request is the one the phone prompts for, and asking twice could prompt twice.
         *
         * @returns {Promise<{socketClosed: boolean, sid: string, ek: object, unanswered?: Error}>} `unanswered`: no
         *   try was answered; any other failure throws, as {@link sendRequest} does
         */
        const requestSession = async (kind, wantPartitions, req, tempKey = "", delays = requestRetryDelaysMs) => {
            for (let attempt = 0; ; attempt++) {
                const ek = zproto.generateKeyPair();
                const sid = newSession(kind, wantPartitions, kind === "msg" && req.priority === 0);
                try {
                    const sent = await sendRequest(kind, sid, ek, req, tempKey);
                    return { ...sent, sid, ek };
                } catch (e) {
                    if (e?.reason !== REQUEST_FAILURE.TIMEOUT) throw e;
                    const s = sessions.get(sid);
                    s.abandoned = true;
                    s.disposeReason ??= DISPOSE_REASON.ERROR;
                    const tries = delays.length + 1;
                    if (attempt >= delays.length || aborted()) {
                        return { socketClosed: false, sid, ek, unanswered: e };
                    }
                    const wait = delays[attempt];
                    onStatus({
                        phase: "warn",
                        detail: `${e.message} — asking again in ${Math.round(wait / 100) / 10} s (try ${attempt + 2} of ${tries})`,
                    });
                    await new Promise((r) => setTimeout(r, wait));
                    if (!L.ws || L.ws.readyState > 1) return { socketClosed: true, sid, ek };
                }
            }
        };

        /**
         * Ask for the conversation list, the request the phone prompts for, and wait for it. While the phone has not
         * answered, the caller may have it asked again (`opts.control.resend`): as Zalo does, that is a new session,
         * and the one before it is given up.
         *
         * @returns {Promise<{ek: object, why: string, session: object}>} `why`: {@link waitDone}'s
         */
        const askForList = async (req) => {
            let nextAt = 0;
            for (;;) {
                const askedAt = Date.now();
                const sent = await requestSession("conv", [], req, tempKey, []);
                // Without the conversation list there is nothing to keep: an unanswered request ends the run here.
                if (sent.unanswered) throw sent.unanswered;
                const session = sessions.get(sent.sid);
                if (sent.socketClosed) return { ek: sent.ek, why: "socket-closed", session };
                progress.asked(waitMs, askedAt, Math.max(nextAt, askedAt));
                let again = false;
                const waiting = () => !session.done && !isConfirmed(session.statuses);
                if (opts.control) {
                    opts.control.resend = () => {
                        if (!waiting()) return { waiting: false };
                        const left = again ? resendAfterMs : nextAt - Date.now();
                        if (left > 0) return { waiting: true, waitMs: left };
                        again = true;
                        return { waiting: true, waitMs: 0 };
                    };
                }
                let why;
                try {
                    why = await waitDone(sent.sid, waitMs, () => again && waiting());
                } finally {
                    if (opts.control) opts.control.resend = null;
                }
                if (why === "cancelled") throw cancelError();
                if (why !== "halted") return { ek: sent.ek, why, session };
                session.abandoned = true;
                session.disposeReason ??= DISPOSE_REASON.CANCELLED;
                nextAt = Date.now() + resendAfterMs;
                onStatus({ phase: "conversation", detail: "asking your phone again" });
            }
        };
        const crossSetting = sessionSettings(this.api).features?.cross_setting;
        const resendAfterMs = 1000 * (Number(crossSetting?.retrySendCf) || RESEND_AFTER_S);

        const ik = zproto.generateKeyPair();
        let conversations = 0,
            messagesSaved = 0,
            attachmentsSaved = 0,
            rowErrors = 0;
        /** The first reason a row could not be written, for the report. */
        let firstRowError = null;
        /** Partitions with a row that could not be written: they are not settled as done, so the next run asks again. */
        const writeFailed = new Set();
        const mappedThreads = new Set(),
            unmappedThreads = new Set();
        /** Account for one listed conversation (`oneone/<gid>` or `group/<gid>`) under its thread id. */
        const noteThread = (partition) => {
            const gid = /^(?:oneone|group)\/(.+)$/.exec(partition)?.[1];
            const hit = gid ? threadMap.get(gid) : undefined;
            const threadId = hit ? hit.id : partition;
            (hit ? mappedThreads : unmappedThreads).add(threadId);
            return { gid, hit, threadId };
        };
        /** type name -> count, for the command's summary line. */
        const typeCounts = Object.create(null);
        /** Where the batches were stored, and how long the longest write transaction held the database. */
        const storeStats = { where: store.mode, batches: 0, transactions: 0, longestTxMs: 0 };
        let reason = "complete";
        /** Chunks decoded over the whole run, and how many sessions did not decode at all (they settle nothing). */
        const decodeStats = emptyDecodeStats();
        let decodeFailedSessions = 0;
        // Message sessions whose first block (the one that opens the rest) decrypted, and those whose did not. When
        // none opens, asking the phone again brings the same: the run stops and says an update is needed.
        const opened = { yes: 0, no: 0 };
        const nothingOpens = (atLeast = 1) => opened.yes === 0 && opened.no >= atLeast;
        /** Partitions of a session sealed by another identity than the phone's: not asked for again in this run. */
        const strangers = new Set();
        /** What ended the run, when it threw: decides the reason sessions are released with. */
        let runError = null;
        // Did the phone actually answer? transfer_status 4 = Confirmed,
        // 5 = Authorized. Needed to tell "empty window" from "never tapped".
        let confirmed = false;
        // Set by the message rounds; read by done(), which can run before them.
        let resumeInfo = { resumes: 0, rePrompted: false };
        /** Said once per run: which decryptor read the chunks (counts only, never content). */
        let decryptSaid = false;
        const sayDecrypt = () => {
            if (decryptSaid || !decodeStats.decrypt) return;
            decryptSaid = true;
            const { own, fallback } = decodeStats.decrypt;
            log(`sync decrypt: ${own} chunk(s) by the built-in decryptor, ${fallback} by the downloaded module`);
        };
        const done = (r) =>
            sayDecrypt() ||
            this._result(conversations, messagesSaved, mappedThreads, unmappedThreads, r, {
                days: win.days,
                from: win.from,
                confirmed,
                ...resumeInfo,
                attachmentsSaved,
                rowErrors,
                firstRowError,
                typeCounts: { ...typeCounts },
                decode: { ...decodeStats, failedSessions: decodeFailedSessions, buildId },
                ...(requestFailure && { requestFailure: requestFailure.message }),
                store: { ...storeStats, longestTxMs: Math.round(storeStats.longestTxMs) },
                eventLoop: loopDelayOf(this._loopDelay),
                // Every threadId the conversation round accounted for. Anything
                // cached outside this list is orphaned.
                liveThreadIds: [...mappedThreads, ...unmappedThreads],
            });

        /** Decode one downloaded batch: in a decode worker when there is one, else here, chunk by chunk. */
        const decodeBlob = async (blob, ctx, cls) => {
            if (pool && !pool.broken()) {
                try {
                    return await pool.decode(blob, ctx, cls);
                } catch (e) {
                    if (!pool.broken())
                        log(`a batch could not be decoded in a worker (${e?.message || e}); decoding here`);
                }
            }
            // On this thread: hand the event loop back before each chunk. A single shard can carry tens of thousands of
            // messages, and a blocked loop misses the socket's pings, after which Zalo drops the connection.
            // A bad chunk is skipped, but counted: a batch none of whose chunks decode must not read as empty.
            let sessionRecord = ctx.sessionRecord ?? null;
            const objs = [];
            const stats = emptyDecodeStats();
            for (const chunk of splitChunks(blob)) {
                if (aborted()) break;
                await new Promise((r) => setImmediate(r));
                stats.chunks++;
                let error = null;
                try {
                    const out = decodeChunk(chunk, { ...ctx, sessionRecord }, codecs, cls);
                    sessionRecord = out.sessionRecord;
                    countDecryptPath(stats, out.path);
                    if (out.obj) objs.push(out.obj);
                    else error = out.error || "the chunk did not decode";
                } catch (e) {
                    error = errorText(e);
                }
                if (error !== null) {
                    stats.failed++;
                    stats.firstError ??= error;
                }
            }
            return { sessionRecord, objs, stats };
        };

        // Decrypt one session's batches, in order, each handed to `onBatch` once decoded. The metadata batch goes
        // first (it carries the session record); the message batches are downloaded and decoded a few ahead of the
        // one being stored. A batch that cannot be downloaded fails its scopes (Y3) instead of being skipped: they are
        // returned, so the caller can count them.
        //
        // A conversation-list batch ("C") comes back as its decoded objects (`objs`). A message batch ("M") stays
        // where it was decoded (the store worker): what comes back is a handle and a summary (its partitions and
        // senders), and `storeBatch` stores it there.
        const eachBatch = async (s, ek, cls, onBatch) => {
            const keep = cls === "M";
            const downloadFailures = [];
            // This session's decode statistics. A session whose chunks did not decode (all, or most) has not been
            // read: it is marked (`s.decodeFailed`), so its partitions are not settled and the run is not a success.
            const decode = emptyDecodeStats();
            const finish = () => {
                addDecodeStats(decodeStats, decode);
                if (decodeFailedSystematically(decode)) {
                    s.decodeFailed = true;
                    if (/UnexpectedSenderIdentity/.test(decode.firstError ?? "")) s.stranger = true;
                    decodeFailedSessions++;
                    onStatus({
                        phase: "warn",
                        detail:
                            `${decode.failed} of ${decode.chunks} chunk(s) of a session could not be decoded ` +
                            `(${decode.firstError}; sync protocol build ${buildId ?? "unknown"})`,
                    });
                } else if (decode.failed) {
                    log(`${decode.failed} of ${decode.chunks} chunk(s) of a session could not be decoded; skipped`);
                }
                return { downloadFailures, decode };
            };
            const keys = { ikPub: ik.publicKey, ikPriv: ik.privateKey, ekPriv: ek.privateKey };
            const usable = s.batches.filter((b) => b.msgUrl);
            const meta = usable.filter((b) => b.batchType === 2).sort((a, b) => a.idx - b.idx);
            const rest = usable.filter((b) => b.batchType !== 2).sort((a, b) => a.idx - b.idx);
            /** Download one batch; null (and the failure recorded) when it cannot be. */
            const fetchBlob = async (bt) => {
                try {
                    return await downloader.get(bt.msgUrl);
                } catch (e) {
                    recordDownloadFailure(s, bt, e);
                    downloadFailures.push({ batch: bt, error: e });
                    onStatus({
                        phase: "warn",
                        detail: `could not download a batch (${e.kind ?? "error"}: ${e.message}) — its conversations are marked failed`,
                    });
                    return null;
                }
            };
            /** A decoded batch that will not be stored (a cancel): let the worker drop it. */
            const drop = (out) => {
                if (out?.handle) store.drop(out.handle);
            };
            let sessionRecord = null;
            for (const bt of meta) {
                if (aborted()) return finish();
                const blob = await fetchBlob(bt);
                if (!blob) continue;
                const out = await store.decode(blob, { batchType: 2, keys, sessionRecord }, cls, { keep });
                sessionRecord = out.sessionRecord;
                addDecodeStats(decode, out.stats);
                if (aborted()) {
                    drop(out);
                    return finish();
                }
                await onBatch(out);
            }
            if (keep && (sessionRecord || decode.failed)) opened[sessionRecord ? "yes" : "no"]++;
            // Without a session record nothing decrypts, but every batch is still fetched: one that cannot be
            // fails its scopes, as above.
            const decodeOf = (bt) =>
                fetchBlob(bt).then((blob) =>
                    blob ? store.decode(blob, { batchType: bt.batchType, keys, sessionRecord }, cls, { keep }) : null,
                );
            const ahead = [];
            for (let i = 0; i < rest.length; i++) {
                while (ahead.length < DECODE_AHEAD && i + ahead.length < rest.length) {
                    ahead.push(decodeOf(rest[i + ahead.length]));
                }
                const out = await ahead.shift();
                if (aborted()) {
                    drop(out);
                    break;
                }
                addDecodeStats(decode, out?.stats);
                if (out) await onBatch(out);
            }
            // A cancel leaves batches decoding ahead: let them settle, so none runs past the run, and drop them.
            for (const r of await Promise.allSettled(ahead)) if (r.status === "fulfilled") drop(r.value);
            return finish();
        };

        try {
            await new Promise((r) => setTimeout(r, settleMs));
            if (aborted()) throw cancelError();

            // A run that died left its sessions open on the phone; release them before starting
            // anything, so the phone's banner and its queue start clean (Y6b).
            const leftover = await channel.cleanLeftovers();
            if (leftover) log(`released ${leftover} sync session(s) an earlier run left open`);

            // ---- conversation round ----
            // `ek` is fresh per session and `ik` is stable across them (see
            // FINDINGS.md § cmd 590 request envelope), so a retried round needs
            // its OWN ek -- and the decrypt then has to use that one.
            onStatus({ phase: "conversation", detail: "requesting your conversation list" });
            const convRequest = {
                type: "conversation",
                priority: 0,
                batchSize: 2000,
                queries: [{ partition: "", from: win.from, to: win.to, limit: 2147483647 }],
            };
            let { ek: ekConv, why: convWhy, session: convSession } = await askForList(convRequest);
            confirmed = isConfirmed(convSession.statuses);

            // A socket that dies here loses the conversation list outright --
            // it only ever arrives on the socket that asked for it. Reconnect
            // and ask again rather than ending the run: if the phone already
            // confirmed, the server carries that authorization and the resent
            // round goes straight through; if it had not, the prompt the user
            // sees is the one a manual re-run would have shown them anyway.
            if (convWhy === "socket-closed" && (await reconnect())) {
                onStatus({
                    phase: "reconnect",
                    detail: confirmed
                        ? "reconnected — asking for your conversation list again (your phone already confirmed)"
                        : "reconnected — asking for your conversation list again; your phone may prompt once more",
                });
                // A new socket starts with the dead one's sessions released with reason 3, counting from 0.
                await channel.releaseAbandoned();
                channel.resetUssidx(0);
                ({ ek: ekConv, why: convWhy, session: convSession } = await askForList(convRequest));
                confirmed = confirmed || isConfirmed(convSession.statuses);
            }

            // What the conversation round ended in (see judgeConversationRound): a phone that said no is
            // not a window that was settled, so it ends here and nothing is recorded.
            const verdict = judgeConversationRound({ why: convWhy, session: convSession, waitMs, confirmed });
            if (verdict.error) throw verdict.error;

            const convs = [];
            const convRead = await eachBatch(convSession, ekConv, "C", (out) => {
                for (const obj of out.objs || []) for (const c of obj.conversationsList || []) convs.push(c);
            });
            // A conversation list with a hole in it is not a list: say so rather than restore a part of it.
            if (convRead.downloadFailures.length) {
                const first = convRead.downloadFailures[0].error;
                throw Object.assign(
                    new Error(
                        `your conversation list could not be downloaded (${first.kind ?? "error"}: ${first.message}) — nothing was restored`,
                    ),
                    { reason: "download-failed" },
                );
            }
            // A list that arrived but did not decode is not an empty list: say so, and settle nothing.
            if (convSession.decodeFailed) {
                throw Object.assign(
                    new Error(decodeFailureText("conversations", convRead.decode.firstError, buildId)),
                    {
                        reason: "decode-failed",
                        buildId,
                        decode: { ...convRead.decode },
                    },
                );
            }
            // The conversation session stays open with the others: every session of the run is released together at
            // the end, as Zalo does.
            conversations = convs.length;
            // The friend and group lists were read while the phone answered; they are needed from here on.
            await awaitThreadMap();
            // The conversation round carries per-thread state the message
            // rounds never repeat (whether you have replied, and the ids of the
            // newest message). Keep it keyed by the opaque convId so the
            // message loop can attach it once the real threadId is known.
            const convMeta = new Map();
            for (const c of convs) {
                convMeta.set(c.convId, {
                    respondedByMe: c.respondedByMe,
                    lastGlobalId: c.lastGlobalId,
                    lastClientId: c.lastClientId,
                    lastTs: Number(c.lastTs) || 0,
                });
            }
            if (!conversations) {
                // With --days an empty result is expected when nothing happened
                // in the window, so separate that from a prompt that was never
                // confirmed — the two need opposite advice from the caller.
                reason = confirmed ? "empty-window" : "no-conversations";
                startNameWork();
                // The phone answered and had nothing for this window: that IS
                // the window settled. Only an unconfirmed prompt is a non-result.
                if (confirmed) recordRestoreSuccess(win, { resolveGaps: true });
                return done(reason);
            }

            // Tier 3: resolve 1-1 conversations not in the friend list (non-friends, OA) to real ids via
            // /api/gid/decrypt. Left groups have no per-item endpoint, so they stay opaque. This runs beside the
            // message requests: only a chunk holding one of these conversations waits for it, and only for the ids
            // (a chunk is stored under its thread id); the names are looked up after, beside the restore.
            const unresolved = convs.filter((c) => c.convType !== 2 && !threadMap.has(c.convId)).map((c) => c.convId);
            /** Conversations whose thread id is still being resolved. */
            const awaitingIds = new Set(unresolved);
            let idsReady = Promise.resolve();
            if (unresolved.length) {
                onStatus({ phase: "resolve", detail: `resolving ${unresolved.length} non-friend conversation(s)` });
                idsReady = lane
                    .run(() => resolveNonFriendDms(this.api, unresolved, log, { signal: opts.signal, names: false }))
                    .then((extra) => {
                        for (const [gid, v] of extra)
                            threadMap.set(gid, {
                                id: v.id,
                                name: currentUserName(v.id, { zaloName: "" }, this.userAliases).name,
                                zaloName: "",
                                snapshotName: "",
                                type: "dm",
                            });
                        senders.refresh();
                        onStatus({
                            phase: "resolve",
                            detail: `resolved ${extra.size}/${unresolved.length} via gid/decrypt`,
                        });
                        return extra;
                    })
                    .catch((e) => {
                        log(`tier-3 resolve failed (${e?.message || e})`);
                        return null;
                    })
                    .finally(() => awaitingIds.clear());
                this._background.push(idsReady);
                // The chunks waiting for these ids go on at once; the titles of the conversations just resolved are
                // written beside them (only these: every other entry was refreshed when the map was read), then their
                // names are looked up.
                this._background.push(
                    idsReady
                        .then(async (extra) => {
                            if (!extra?.size) return;
                            await this._refreshThreadNames([...extra.keys()].map((gid) => threadMap.get(gid)));
                            background("non-friend names", () =>
                                this._nameResolved(extra, threadMap, log, opts.signal),
                            );
                        })
                        .catch((e) => log(`thread titles: ${e?.message || e}`)),
                );
            }
            startNameWork();
            /** Wait for the tier-3 ids when a chunk holds a conversation they are still being looked up for. */
            const idsFor = async (parts) => {
                if (!awaitingIds.size) return;
                if (parts.some((p) => awaitingIds.has(/^(?:oneone|group)\/(.+)$/.exec(p.id)?.[1]))) await idsReady;
            };

            // `to` is per conversation, not a global bound. Each partition is
            // sent its own conversation's `lastTs` (30 partitions, 30 distinct
            // `to` values), and an unbounded `to` is asked for only on the
            // conversation round, where the latest message is not yet known. Sending MAX_SAFE_INTEGER
            // per partition asks the phone to scan to the year 285428 for a
            // conversation that has been quiet since 2024.
            const askedTo = Math.min(win.to, Date.now());
            const partitions = convs.map((c) => {
                const lastTs = Number(c.lastTs) || 0;
                return {
                    partition: (c.convType === 2 ? "group/" : "oneone/") + c.convId,
                    from: win.from,
                    // Never past what the caller asked for, and never past now.
                    to: lastTs > 0 ? Math.min(lastTs, askedTo) : askedTo,
                    limit: 2147483647,
                };
            });
            // Every listed conversation is on the account, whether this run asks for it, asks only for what came
            // after an earlier run, or skips it as settled. Only the ones that returned messages used to be
            // accounted for, so a run that skipped 2,247 settled conversations reported them as "returned no
            // messages" and could not prove anything gone.
            for (const q of partitions) noteThread(q.partition);
            // What earlier runs settled is not asked for again, and what they got part of is asked for from
            // there (Y5): a killed run resumes, and a later run only fetches what came after the last one.
            const plan = planRanges({
                asked: partitions.map(({ partition, from, to }) => ({ partition, from, to })),
                prior: getSyncRanges(),
                fullResync: Boolean(opts.fullResync),
            });
            if (plan.orphans.length) deleteSyncRanges(plan.orphans);
            const askOf = new Map(partitions.map((q) => [q.partition, q]));
            const priorOf = new Map(getSyncRanges().map((r) => [r.partition, r]));
            const incrementalOf = new Map(plan.todo.map((q) => [q.partition, q.incremental]));
            const todo = plan.todo.map((q) => ({
                partition: q.partition,
                from: q.from,
                to: q.to,
                limit: askOf.get(q.partition).limit,
            }));
            markSyncRangesPending(
                plan.todo
                    .filter((q) => !q.incremental)
                    .map((q) => ({ partition: q.partition, fromTs: q.from, toTs: q.to })),
            );
            const rangeInfo = {
                skipped: plan.skipped.length,
                incremental: plan.todo.filter((q) => q.incremental).length,
                retried: 0,
                recovered: 0,
            };
            /** partition -> why it failed, for the ranges that stand failed right now in this run */
            const failedRanges = new Map();
            if (plan.skipped.length || rangeInfo.incremental) {
                onStatus({
                    phase: "messages",
                    detail:
                        `${plan.skipped.length} conversation(s) already settled by an earlier run are not asked for again` +
                        (rangeInfo.incremental
                            ? `; ${rangeInfo.incremental} are asked for only from where that run stopped`
                            : ""),
                });
            }
            // Settle each partition of a served shard: done, failed (with why), or still pending (the session ended early).
            // One transaction for a shard's (at most 30) partitions rather than a commit each.
            const settleRanges = (queries, session) => runInTransaction(() => settleRangesNow(queries, session));
            const settleRangesNow = (queries, session) => {
                for (const q of queries) {
                    const status = rangeStatusAfter(q.partition, session);
                    if (status === "done" && session.decodeFailed) {
                        // The phone served it, but what it served could not be read: ask again next run.
                        setSyncRangeStatus(q.partition, "failed", { reason: "decode-failed" });
                        failedRanges.set(q.partition, "decode-failed");
                        if (session.stranger) strangers.add(q.partition);
                        continue;
                    }
                    if (status === "done" && writeFailed.has(q.partition)) {
                        setSyncRangeStatus(q.partition, "failed", { reason: "write-error" });
                        failedRanges.set(q.partition, "write-error");
                        continue;
                    }
                    if (status === "done") {
                        setSyncRangeStatus(
                            q.partition,
                            "done",
                            coveredAfter(
                                askOf.get(q.partition),
                                priorOf.get(q.partition),
                                incrementalOf.get(q.partition),
                            ),
                        );
                        failedRanges.delete(q.partition);
                    } else if (status === "failed") {
                        const f = session.failures.find((x) => x.partition === q.partition);
                        if (Number(f?.code) === PARTITION_NOT_FOUND) {
                            // The phone no longer has this conversation: there is nothing to ask for again.
                            deleteSyncRanges([q.partition]);
                            failedRanges.delete(q.partition);
                            rangeInfo.gone = (rangeInfo.gone ?? 0) + 1;
                            continue;
                        }
                        const why = f?.download ? `download:${f.download}` : `error:${f?.code ?? "unknown"}`;
                        setSyncRangeStatus(q.partition, "failed", { reason: why });
                        failedRanges.set(q.partition, why);
                    }
                }
            };
            if (!todo.length) {
                // Everything was settled by earlier runs: nothing to ask, and nothing left unfinished.
                onStatus({ phase: "messages", detail: "every conversation was already settled by an earlier run" });
                this._nothingToAsk = true;
                reason = "complete";
                recordRestoreSuccess(win, { resolveGaps: true });
                resumeInfo = { resumes: 0, rePrompted: false, ranges: { ...rangeInfo, ...countSyncRanges() } };
                return done(reason);
            }
            const shards = [];
            for (let i = 0; i < todo.length; i += shardSize) shards.push(todo.slice(i, i + shardSize));
            onStatus({ phase: "messages", detail: `${todo.length} conversations in ${shards.length} batch(es)` });
            progress.messages(todo.map((q) => q.partition));

            // ---- the recent round ----
            // As Zalo does before the full history: the most recent conversations, a page of messages each, at
            // priority 0, so the newest chats are usable within seconds. Its messages come again in the full rounds
            // (the store is idempotent, and they are counted once); it settles no range. Not worth a session when the
            // whole run is no bigger than it.
            const recent =
                recentConversations > 0 && todo.length > recentConversations
                    ? {
                          kind: "recent",
                          queries: todo
                              .slice()
                              .sort(
                                  (a, b) =>
                                      (convMeta.get(b.partition.split("/")[1])?.lastTs ?? 0) -
                                      (convMeta.get(a.partition.split("/")[1])?.lastTs ?? 0),
                              )
                              .slice(0, recentConversations)
                              .map((q) => ({ ...q, limit: recentMessages })),
                          sent: false,
                      }
                    : null;
            onStatus({
                phase: "messages",
                detail:
                    `${concurrency} session(s) consumed at once, up to ${waveSize} requested ahead` +
                    (recent
                        ? `; recent round first: ${recent.queries.length} conversation(s) x ${recentMessages} message(s)`
                        : ""),
            });

            // One budget for the whole run, not one per shard: a per-shard
            // budget multiplies (50 shards x 10 min = eight hours of waiting on
            // a phone that already went quiet). It scales with the shard count
            // because the phone serves them one at a time -- a full-history run
            // is 50 shards and genuinely needs longer than a one-shard run --
            // and a dropped socket aborts immediately regardless, so a long
            // budget costs nothing when something actually breaks.
            const shardBudget = (n) => Math.max(waitMs, n * PER_SHARD_BUDGET_MS);
            let runDeadline = Date.now() + shardBudget(shards.length);
            onStatus({
                phase: "messages",
                detail: `waiting up to ${Math.round(shardBudget(shards.length) / 60000)} min for the phone to serve ${shards.length} batch(es)`,
            });
            let finished = 0;
            let socketDied = false;
            let timedOut = false;
            let stop = false;
            let declined = null;
            let failedBatches = 0;
            let tooManyFailures = false;
            const batchStats = { failed: 0, total: 0 };
            let rePrompted = false;
            /** batches that failed as a whole (no scope named): they are not a range to ask for again */
            let sessionErrors = 0;
            // A reconnect is only on the table when the caller handed us a way
            // to reconnect -- this class never starts the listener itself.
            const schedule = createShardSchedule(shards.length, {
                waveSize,
                maxResumes: typeof opts.reconnect === "function" ? resolveMaxResumes(opts.maxResumes) : 0,
            });

            /**
             * The recent round and a full round store some messages twice (they may run at once): the messages of the
             * recent round's conversations are counted the first time only (by the store, ./store-core.js).
             */
            const recentParts = new Set(recent ? recent.queries.map((q) => q.partition) : []);
            // Store one decoded batch: the same for the recent round, a first ask and the one retry. Returns how many
            // new messages it stored.
            const storeBatch = async (out) => {
                if (!out?.handle) return 0;
                const { partitions, senders: senderIds } = out.summary;
                // A batch is stored at once with what is known: senders it does not know are looked up in the
                // background and filled in afterwards (./senders.js). Only a conversation whose thread id is still
                // being resolved waits, for the id alone.
                senders.note(senderIds.map((senderId) => ({ senderId })));
                await idsFor(partitions.map((id) => ({ id })));
                // Leased mode (src/core/fleet-lease.js): a holder whose pool lease ended stores nothing more.
                try {
                    assertLeaseCurrent();
                } catch (e) {
                    store.drop(out.handle);
                    throw e;
                }
                // The plan: the thread of each partition and the identity of each sender, as known now.
                const plan = { threads: {}, senders: {} };
                for (const id of partitions) {
                    const { gid, hit, threadId } = noteThread(id);
                    const isGroup = id.startsWith("group/");
                    const type = hit ? hit.type : isGroup ? "group" : "dm";
                    const cm = (gid && convMeta.get(gid)) || {};
                    plan.threads[id] = {
                        threadId,
                        type,
                        authoritative: type === (isGroup ? "group" : "dm"),
                        name: hit ? hit.name : "",
                        cm: {
                            respondedByMe: cm.respondedByMe,
                            lastGlobalId: cm.lastGlobalId,
                            lastClientId: cm.lastClientId,
                        },
                        recent: recentParts.has(id),
                    };
                }
                for (const id of senderIds) plan.senders[id] = senders.get(id);
                // Written in short transactions where the store runs (./store-core.js `storeChunks`); a cancel stops
                // the writing (what is stored stays).
                const r = await store.store(out.handle, plan);
                messagesSaved += r.saved;
                attachmentsSaved += r.attachments;
                for (const [type, n] of Object.entries(r.typeCounts)) typeCounts[type] = (typeCounts[type] || 0) + n;
                rowErrors += r.rowErrors;
                for (const p of r.failedPartitions) writeFailed.add(p);
                if (r.firstRowError) firstRowError ??= r.firstRowError;
                storeStats.batches++;
                storeStats.transactions += r.transactions;
                storeStats.longestTxMs = Math.max(storeStats.longestTxMs, r.longestTxMs);
                if (r.holdOff) storeStats.heldOffForMain = r.holdOff;
                return r.saved;
            };

            /**
             * Consume one requested session: wait for it, then download, decode and store what it brought, and settle
             * its ranges. Up to `concurrency` of these run at once (see runPipeline).
             *
             * @param {{kind: "recent"|"shard", idx?: number, queries: object[], sid: string, ek: object}} m
             * @param {() => boolean} halted
             * @param {{lost: boolean}} round - set `lost` when the socket died under this session
             */
            const consumeOne = async (m, halted, round) => {
                const left = runDeadline - Date.now();
                const why = left > 0 ? await waitDone(m.sid, left, halted) : "timeout";
                // Another session stopped the run first: this one is left as it is (released at the end).
                if (why === "halted") return;
                if (why === "socket-closed") {
                    round.lost = true;
                    return;
                }
                if (why === "cancelled") {
                    cancelled = true;
                    stop = true;
                    return;
                }
                if (why === "declined") {
                    // Same rule as the conversation round: the phone's no ends the run.
                    declined = sessions.get(m.sid).fatal;
                    stop = true;
                    return;
                }
                if (why === "idle-timeout" || why === "timeout") {
                    stop = true;
                    timedOut = true;
                    onStatus({
                        phase: "warn",
                        detail: `timed out after ${finished}/${shards.length} batch(es) — keeping what arrived`,
                    });
                    return;
                }
                const served = sessions.get(m.sid);
                if (m.kind === "recent") {
                    // The recent round settles nothing: what it brought is stored, the full rounds bring it all.
                    if (served.err || served.failures.length || why === "stalled")
                        served.disposeReason ??= DISPOSE_REASON.ERROR;
                    let saved = 0;
                    await eachBatch(served, m.ek, "M", async (out) => {
                        saved += await storeBatch(out);
                    });
                    onStatus({
                        phase: "progress",
                        detail: `recent round — ${saved} message(s) from the ${m.queries.length} most recent conversation(s)`,
                    });
                    return;
                }
                const shard = shards[m.idx];
                if (why === "stalled") {
                    // Fail this session alone (an idle timeout fails the session, not the run):
                    // what arrived is stored, and the conversations it never delivered are asked for once more at
                    // the end of the run, in sessions of their own.
                    const missing = shard.filter(
                        (q) => !served.covered.has(q.partition) && !served.failed.has(q.partition),
                    );
                    for (const q of missing) {
                        served.failed.add(q.partition);
                        served.failures.push({ partition: q.partition, code: "stalled" });
                    }
                    served.disposeReason ??= DISPOSE_REASON.ERROR;
                    onStatus({
                        phase: "warn",
                        detail:
                            `the phone went idle with ${shard.length - missing.length} of ` +
                            `${shard.length} conversation(s) of batch ${m.idx + 1} delivered — ` +
                            `keeping those, and asking for the other ${missing.length} again at the end`,
                    });
                }
                // Served or refused, this shard is settled: a resume must not ask the phone for it again.
                schedule.settle(m.idx);
                // A message session that was prompted (status 3) rather than
                // authorized outright (5) cost the user a second tap.
                if (schedule.resumes() && served.statuses.some((st) => Number(st) === 3)) rePrompted = true;
                if (why === "error") {
                    // Keep the part that did arrive: one bad frame must not drop a whole shard.
                    onStatus({
                        phase: "warn",
                        detail: `batch failed: ${JSON.stringify(served.err)} — keeping the part that arrived`,
                    });
                }
                const failedHere = served.failures.length + (served.err ? 1 : 0);
                failedBatches += failedHere;
                batchStats.failed += failedHere;
                batchStats.total += served.batches.length + failedHere;
                if (shouldAbortOnFailures(batchStats) && !tooManyFailures) {
                    stop = true;
                    tooManyFailures = true;
                    onStatus({
                        phase: "warn",
                        detail: `${batchStats.failed} of ${batchStats.total} batches failed — stopping and keeping what arrived`,
                    });
                }

                let saved = 0;
                const read = await eachBatch(served, m.ek, "M", async (out) => {
                    saved += await storeBatch(out);
                });

                if (nothingOpens(2) && !stop) {
                    stop = true;
                    onStatus({
                        phase: "warn",
                        detail:
                            "the first block of every conversation so far could not be decrypted — stopping; your " +
                            "phone is not asked again, and zalo-agent-cli needs an update",
                    });
                }

                // Batches that could not be downloaded count as failed ones, and can stop the run like any other.
                if (read.downloadFailures.length) {
                    failedBatches += read.downloadFailures.length;
                    batchStats.failed += read.downloadFailures.length;
                    if (shouldAbortOnFailures(batchStats) && !tooManyFailures) {
                        stop = true;
                        tooManyFailures = true;
                        onStatus({
                            phase: "warn",
                            detail: `${batchStats.failed} of ${batchStats.total} batches failed — stopping and keeping what arrived`,
                        });
                    }
                }

                // The partitions of this shard now stand done, failed, or (a session that ended early) pending.
                if (served.err) sessionErrors++;
                settleRanges(shard, served);
                // The session stays open until the end of the run, where every session is released together; how it
                // ended decides the reason it is released with.
                if (served.err || served.failures.length) served.disposeReason ??= DISPOSE_REASON.ERROR;

                finished++;
                // Per-shard progress: without it a 50-shard run prints nothing
                // between "50 batch(es)" and the final total, so a stall looks
                // exactly like work in progress.
                onStatus({
                    phase: "progress",
                    detail: `batch ${finished}/${shards.length} — ${saved} new message(s), ${messagesSaved} total`,
                    eventLoop: loopDelayOf(this._loopDelay),
                });
            };

            /**
             * One socket's worth of the message rounds: the requests go out one after the other, each after the
             * previous ack (Y4b), at most `waveSize` ahead of the sessions consumed; `concurrency` sessions are
             * consumed at once, in the order they were asked for. The phone serves while we decode and store.
             *
             * @returns {Promise<boolean>} true when the socket died under it
             */
            const runPipeline = async () => {
                const jobs = [];
                if (recent && !recent.sent) jobs.push(recent);
                for (const idx of schedule.pending()) jobs.push({ kind: "shard", idx, queries: shards[idx] });
                const requested = [];
                const round = { lost: false };
                const wake = createSignal();
                let taken = 0;
                let consumed = 0;
                let requesting = true;
                /** The first unexpected error of a request or a consumer: thrown once every loop has stopped. */
                let failure = null;
                const halted = () => {
                    if (aborted()) {
                        cancelled = true;
                        stop = true;
                    }
                    return stop || round.lost || failure !== null;
                };
                const requester = async () => {
                    try {
                        for (const job of jobs) {
                            while (!halted() && requested.length - consumed >= waveSize) await wake.wait();
                            if (halted()) break;
                            if (job.kind === "recent") job.sent = true;
                            const sent = await requestSession(
                                "msg",
                                job.queries.map((q) => q.partition),
                                {
                                    type: "message",
                                    priority: job.kind === "recent" ? 0 : 2,
                                    batchSize: 2000,
                                    queries: job.queries,
                                },
                            );
                            if (sent.socketClosed) {
                                round.lost = true;
                                break;
                            }
                            if (sent.unanswered) {
                                // Stop asking; the sessions already taken are still consumed (nothing is halted), and
                                // what was not asked for stays pending for the next run.
                                requestFailure ??= sent.unanswered;
                                break;
                            }
                            const { sid, ek } = sent;
                            requested.push({ ...job, sid, ek });
                            wake.fire();
                        }
                    } catch (e) {
                        failure ??= e;
                    } finally {
                        requesting = false;
                        wake.fire();
                    }
                };
                const consumer = async () => {
                    for (;;) {
                        if (halted()) return;
                        if (taken < requested.length) {
                            const m = requested[taken++];
                            try {
                                await consumeOne(m, halted, round);
                            } catch (e) {
                                failure ??= e;
                            } finally {
                                consumed++;
                                // A session ended: the requester may send the next one, a stop reaches every loop.
                                wake.fire();
                            }
                            continue;
                        }
                        if (!requesting) return;
                        await wake.wait();
                    }
                };
                await Promise.all([requester(), ...Array.from({ length: concurrency }, consumer)]);
                if (failure) throw failure;
                return round.lost;
            };

            // ---- the pipeline, and a resume when the socket dies under it ----
            // What is stored per session stays stored: an interrupted run keeps what it already pulled.
            while (!schedule.done() && !stop) {
                if (aborted()) {
                    cancelled = true;
                    stop = true;
                    break;
                }
                const lostSocket = await runPipeline();
                if (requestFailure) {
                    onStatus({
                        phase: "warn",
                        detail:
                            `Zalo did not take a sync request after ${requestRetryDelaysMs.length + 1} tries ` +
                            `(${requestFailure.message}) — keeping the ${finished}/${shards.length} batch(es) that ` +
                            `arrived; the next run asks for the other ${schedule.remaining()}`,
                    });
                }
                if (!lostSocket || requestFailure) break;
                socketDied = true;
                onStatus({
                    phase: "warn",
                    detail:
                        `connection lost after ${finished}/${shards.length} batch(es) — keeping what arrived` +
                        (closeInfo
                            ? ` [close ${closeInfo.code}${closeInfo.reason ? ": " + closeInfo.reason : ""}]`
                            : " [no close event seen]"),
                });
                // Re-tapping the phone is the expensive part of this command, so
                // a dropped wire is worth a few reconnects before giving the tap
                // up. The shards already served stay served; only what is still
                // pending goes out again. Worst case the phone prompts once more
                // -- which is exactly what a manual re-run would have cost, and
                // that run would have had to re-fetch everything as well.
                if (schedule.useResume() && (await reconnect())) {
                    socketDied = false;
                    // First on a new socket: release, with reason 3, every session the previous socket left
                    // open, and count sessions from 0 again, as a new sync does. The sessions of the dead socket are
                    // gone with it; asking on without releasing them left up to 39 of them open on the phone.
                    await channel.releaseAbandoned();
                    channel.resetUssidx(1); // 0 is the conversation round, which a resume does not repeat
                    // The remaining shards still need their own time; the
                    // reconnect must not eat the budget they were owed.
                    runDeadline = Date.now() + shardBudget(schedule.remaining());
                    onStatus({
                        phase: "reconnect",
                        detail: `reconnected — re-requesting the ${schedule.remaining()} batch(es) that never arrived (attempt ${schedule.resumes()} of ${resolveMaxResumes(opts.maxResumes)})`,
                    });
                    continue;
                }
                stop = true;
            }
            // A range the phone could not serve is asked for once more, in sessions of its own (Y2b). One that
            // fails again stays failed for the next run: the phone may simply not have it ready.
            const again = todo.filter((q) => failedRanges.has(q.partition) && !strangers.has(q.partition));
            if (!stop && !declined && !requestFailure && again.length && !nothingOpens()) {
                runDeadline = Date.now() + shardBudget(Math.ceil(again.length / shardSize));
                onStatus({
                    phase: "messages",
                    detail: `asking once more for ${again.length} conversation(s) the phone could not serve`,
                });
                for (let i = 0; i < again.length; i += shardSize) {
                    const queries = again.slice(i, i + shardSize);
                    const sent = await requestSession(
                        "msg",
                        queries.map((q) => q.partition),
                        {
                            type: "message",
                            priority: 2,
                            batchSize: 2000,
                            queries,
                        },
                    );
                    if (sent.socketClosed) break;
                    if (sent.unanswered) {
                        requestFailure ??= sent.unanswered;
                        break;
                    }
                    const { sid, ek } = sent;
                    rangeInfo.retried += queries.length;
                    const left = runDeadline - Date.now();
                    const why = left > 0 ? await waitDone(sid, left) : "timeout";
                    if (why === "cancelled") cancelled = true;
                    if (
                        why === "cancelled" ||
                        why === "socket-closed" ||
                        why === "declined" ||
                        why === "stalled" ||
                        why === "idle-timeout" ||
                        why === "timeout"
                    )
                        break;
                    const retried = sessions.get(sid);
                    await eachBatch(retried, ek, "M", storeBatch);
                    const had = new Set(failedRanges.keys());
                    settleRanges(queries, retried);
                    if (retried.err || retried.failures.length) retried.disposeReason ??= DISPOSE_REASON.ERROR;
                    rangeInfo.recovered += queries.filter(
                        (q) => had.has(q.partition) && !failedRanges.has(q.partition),
                    ).length;
                }
            }
            if (rePrompted) {
                onStatus({
                    phase: "warn",
                    detail:
                        "the resumed request needed a fresh confirmation — " +
                        "the reconnect did not inherit the first one",
                });
            }
            resumeInfo = { resumes: schedule.resumes(), rePrompted, ranges: { ...rangeInfo, ...countSyncRanges() } };
            if (declined) throw declineError(declined);
            // A cut-short run is not a failure and not a settled window: what arrived is kept, nothing is recorded.
            if (cancelled) throw cancelError();
            const outcome = describeRestoreOutcome({
                // A range that failed and was recovered by the retry is not a failed batch any more.
                failedBatches: failedRanges.size || sessionErrors || tooManyFailures ? failedBatches : 0,
                tooManyFailures,
                socketDied,
                timedOut,
                confirmed,
                messagesSaved,
                rowErrors,
                finished,
                total: shards.length,
                resumes: schedule.resumes(),
                waitMs,
                decodeFailedSessions,
                decodeError: decodeStats.firstError,
                nothingOpened: nothingOpens(),
                buildId,
            });
            if (outcome.error) {
                throw Object.assign(
                    new Error(outcome.error),
                    outcome.reason === "decode-failed" ? { reason: "decode-failed", buildId } : {},
                );
            }
            reason = outcome.reason;
            // Only a run that settled its window counts as a success (Y5a). A partial one records none: the
            // next run asks again, and (with the ranges kept above) only for what it did not get.
            if (reason === "complete") recordRestoreSuccess(win, { resolveGaps: true });
        } catch (e) {
            if (e?.cancelled) {
                cancelled = true;
                reason = "cancelled";
            } else {
                runError = e;
                throw e;
            }
        } finally {
            // Every session of the run is released here, together, as Zalo does: one burst of releases, then one more
            // try, one at a time, for each that was not acknowledged (./channel.js `releaseAll`). The reason fits how
            // the run ended: the phone's own reason when it ended the session (a "no" has one), cancelled for a run
            // the person stopped, finished for a run that settled its window, failed for one that did not (Y6a). On a
            // dead wire this fails fast.
            const settled = !runError && (reason === "complete" || reason === "empty-window");
            await channel.releaseAll((id) => {
                const s = sessions.get(id);
                if (Number.isInteger(s?.disposeReason)) return s.disposeReason;
                // A session that delivered everything it was asked for is finished, however the run ended; only the
                // ones still waiting take the run's reason: cancelled for a stop, failed for a run that did not settle.
                if (s?.done) return DISPOSE_REASON.SUCCESS;
                if (cancelled) return DISPOSE_REASON.CANCELLED;
                return settled ? undefined : DISPOSE_REASON.ERROR;
            });
            detachSocketTaps();
            try {
                detachLive();
            } catch {}
            opts.signal?.removeEventListener?.("abort", onAbort);
            await pool?.close();
            // A run that ended before it needed the lists still lets their read finish, so nothing outlives it.
            await threadMapReady;
        }
        return done(reason);
    }

    _result(conversations, messagesSaved, mapped, unmapped, reason, extra = {}) {
        return {
            conversations,
            messagesSaved,
            threadsMapped: mapped.size,
            threadsUnmapped: unmapped.size,
            reason,
            ...(this.nameRefresh && { nameRefresh: this.nameRefresh }),
            ...extra,
        };
    }
}
