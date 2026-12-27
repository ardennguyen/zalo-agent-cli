/**
 * How far a phone-backed restore is, as data: what a client draws its notice from (`zalo_sync_status` and an account
 * job's `progress`), beside the progress sentences.
 *
 * `percent` is counted, never guessed: the conversations the phone has answered for, of the conversations this run asked
 * for. It is null until that number is known, stays below 100 until the run has settled its window, and never goes back
 * (a reconnect asks again only for what is missing).
 *
 * The record of the last run (`sync_state` `lastRestoreRun`) is kept here too, so a run that ended before it was
 * finished, or was killed, can be told from one that was never started (src/core/coverage.js).
 */
import { getSyncState, setSyncState } from "../db.js";
import { progressEnded } from "../job-progress.js";
import { reasonCode } from "../reason-codes.js";

/**
 * Follow one restore.
 *
 * @param {object} [o]
 * @param {(progress: object) => void} [o.onChange] - called with a copy each time something a client shows changed
 * @param {() => number} [o.now]
 * @returns {object} the steps, each called as it happens, and `snapshot()`
 */
export function createSyncProgress({ onChange = () => {}, now = Date.now } = {}) {
    const p = {
        phase: "waiting-for-phone",
        percent: null,
        done: null,
        total: null,
        askedAt: null,
        askEndsAt: null,
        resendAt: null,
        confirmedAt: null,
        pausedAt: null,
        complete: null,
        code: null,
        reason: null,
        updatedAt: now(),
    };
    /** The conversations this run asked for, once known, and those the phone has answered for (delivered or failed). */
    let asked = null;
    const answered = new Set();
    /** The phase a pause interrupted. */
    let before = null;
    /** A phone may prompt once more after a reconnect: until it answers, a "waiting" status means a new prompt. */
    let mayPrompt = true;

    const change = (fields) => {
        if (progressEnded(p)) return;
        if (Object.entries(fields).every(([k, v]) => p[k] === v)) return;
        Object.assign(p, fields, { updatedAt: now() });
        onChange({ ...p });
    };
    const accepted = () => {
        mayPrompt = false;
        const phase = p.phase === "waiting-for-phone" ? (asked ? "running" : "preparing") : p.phase;
        change({ phase, confirmedAt: p.confirmedAt ?? now(), askEndsAt: null, resendAt: null });
    };
    const resume = () => {
        if (p.phase === "paused") change({ phase: before ?? "running", pausedAt: null });
    };
    const count = () => {
        if (!asked?.size) return;
        change({ done: answered.size, percent: Math.min(99, Math.floor((100 * answered.size) / asked.size)) });
    };

    return {
        /**
         * Zalo took the request the phone prompts for; it is waited for `waitMs` from now.
         *
         * @param {number} waitMs
         * @param {number} [at] - when it was sent (the phone may have answered before Zalo's own ack was read)
         * @param {number|null} [resendAt] - from when the phone may be asked again
         */
        asked(waitMs, at = now(), resendAt = null) {
            if (p.phase === "waiting-for-phone") change({ askedAt: at, askEndsAt: now() + waitMs, resendAt });
            else if (p.askedAt === null) change({ askedAt: at });
        },
        /**
         * The phone said something about itself (`classifyTransferStatus`).
         *
         * @param {string} kind
         */
        phoneStatus(kind) {
            if (kind === "confirmed") {
                resume();
                accepted();
            } else if (kind === "waiting") {
                // Before the first answer this is the prompt `asked` dates; after a reconnect it is a new one, whose
                // end is not a fixed time (it shares the run's budget).
                if (mayPrompt && p.confirmedAt !== null)
                    change({ phase: "waiting-for-phone", askedAt: now(), askEndsAt: null, pausedAt: null });
            } else if (kind === "idle") {
                if (p.phase === "preparing" || p.phase === "running") {
                    before = p.phase;
                    change({ phase: "paused", pausedAt: now() });
                }
            } else if (kind === "active") resume();
        },
        /**
         * A batch arrived, or the phone said it cannot serve some conversations.
         *
         * @param {Iterable<string>} partitions
         * @param {{counts?: boolean}} [o] - counts false: they come again later (the round of recent messages)
         */
        arrived(partitions, { counts = true } = {}) {
            resume();
            if (p.phase === "waiting-for-phone") accepted();
            if (!counts || !asked) return;
            for (const id of partitions) if (asked.has(id)) answered.add(id);
            count();
        },
        /**
         * The conversations this run asks for are known: the messages start.
         *
         * @param {string[]} partitions
         */
        messages(partitions) {
            asked = new Set(partitions);
            const running = { done: 0, percent: 0, total: asked.size };
            if (p.phase === "paused") before = "running";
            change(p.phase === "paused" ? running : { ...running, phase: "running" });
        },
        /** The socket came back: the phone may ask for its confirmation again. */
        reconnected() {
            mayPrompt = true;
            resume();
        },
        /**
         * The run returned.
         *
         * @param {{reason: string, firstRowError?: string|null, requestFailure?: string}} result
         * @param {{nothing?: boolean}} [o] - nothing: there was nothing to ask the phone for
         */
        ended(result, { nothing = false } = {}) {
            const reason = result?.reason ?? null;
            const over = { askEndsAt: null, resendAt: null, pausedAt: null, reason };
            if (reason === "cancelled") return change({ ...over, phase: "cancelled", complete: false });
            if (reason === "empty-window" || (reason === "complete" && nothing))
                return change({ ...over, phase: "nothing-to-do", complete: true });
            if (reason === "complete")
                return change({ ...over, phase: "done", complete: true, percent: 100, done: p.total });
            if (reason === "no-conversations")
                return change({ ...over, phase: "failed", complete: false, code: "STAGE_FAILED" });
            const why = [result?.firstRowError, result?.requestFailure].filter(Boolean).join("; ");
            const known = { "socket-lost": "CONNECTION_LOST", timeout: "TIMED_OUT" }[reason];
            change({ ...over, phase: "done", complete: false, code: known ?? reasonCode(reason, why) });
        },
        /**
         * The run threw.
         *
         * @param {Error} error
         */
        failed(error) {
            change({
                askEndsAt: null,
                resendAt: null,
                pausedAt: null,
                phase: "failed",
                complete: false,
                code: reasonCode("failed", error?.message ?? error),
                reason: typeof error?.reason === "string" ? error.reason : null,
            });
        },
        snapshot: () => ({ ...p }),
    };
}

/** The `sync_state` key of the last run. */
export const LAST_RUN_KEY = "lastRestoreRun";
/** How often a run says it is still alive. */
export const RUN_BEAT_MS = 60_000;
/** How long after its last sign of life a run is taken for dead. */
export const RUN_DEAD_MS = 3 * RUN_BEAT_MS;

/**
 * Keep the record of the run a progress describes. A run that never reached the phone writes nothing. Best effort: a
 * busy database never disturbs a restore.
 *
 * @param {object} progress - {@link createSyncProgress} `snapshot()`
 * @param {number} [now]
 */
export function recordRun(progress, now = Date.now()) {
    if (!progress?.askedAt && !progress?.confirmedAt) return;
    try {
        const { phase, percent, askedAt, confirmedAt, complete, code, reason } = progress;
        const endedAt = progressEnded(progress) ? now : null;
        const kept = { askedAt, confirmedAt, seenAt: now, endedAt, phase, percent, complete, code, reason };
        setSyncState(LAST_RUN_KEY, JSON.stringify(kept));
    } catch {
        /* the record is for a notice only */
    }
}

/**
 * The last run, as kept: `state` is `running`, `ended` or `interrupted` (it stopped saying it was alive: its process
 * was killed). `unfinished`: the phone had accepted and the run did not get everything it asked for.
 *
 * @param {number} [now]
 * @returns {{state: string, unfinished: boolean, askedAt: string|null, endedAt: string|null, phase: string|null,
 *   percent: number|null, complete: boolean|null, code: string|null, reason: string|null}|null}
 */
export function lastRun(now = Date.now()) {
    let r = null;
    try {
        r = JSON.parse(getSyncState(LAST_RUN_KEY) ?? "null");
    } catch {
        return null;
    }
    if (!r || typeof r !== "object") return null;
    const state = r.endedAt ? "ended" : now - Number(r.seenAt) < RUN_DEAD_MS ? "running" : "interrupted";
    const iso = (t) => (Number(t) > 0 ? new Date(Number(t)).toISOString() : null);
    return {
        state,
        unfinished: state !== "running" && Boolean(r.confirmedAt) && r.complete !== true,
        askedAt: iso(r.askedAt),
        endedAt: iso(r.endedAt),
        phase: r.phase ?? null,
        percent: r.percent ?? null,
        complete: r.complete ?? null,
        code: r.code ?? null,
        reason: r.reason ?? null,
    };
}
