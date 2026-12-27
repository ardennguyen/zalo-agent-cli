/**
 * The `progress` of a sync job: the same object for a `zalo_sync` job (src/mcp/sync-jobs.js) and an account job of the
 * fleet (./fleet-jobs.js). A restore makes it (./sync-v2/progress.js); the stages that count files or conversations
 * make the short form here.
 */

/**
 * Where a sync is (the counting stages use `running` and the last four):
 *
 * | phase | |
 * |---|---|
 * | `waiting-for-phone` | the phone is being asked, or shows the prompt (`askedAt`, `askEndsAt`; from `resendAt` it may be asked again) |
 * | `preparing` | the phone accepted; the conversation list is coming |
 * | `running` | messages are coming (`percent`) |
 * | `paused` | the phone says Zalo is idle there; it goes on when Zalo is opened on the phone |
 * | `done` | the run ended and kept what came; `complete` says whether it got everything it asked for |
 * | `nothing-to-do` | the phone had nothing this cache lacks |
 * | `cancelled` | stopped from this side; what came is kept |
 * | `failed` | it ended with nothing restored; `code` says why |
 */
export const SYNC_PROGRESS_PHASES = Object.freeze([
    "waiting-for-phone",
    "preparing",
    "running",
    "paused",
    "done",
    "nothing-to-do",
    "cancelled",
    "failed",
]);

/** The phases after which nothing more comes. */
const ENDED = new Set(["done", "nothing-to-do", "cancelled", "failed"]);

/**
 * Has the run a progress describes ended?
 *
 * @param {{phase?: string}|null|undefined} progress
 * @returns {boolean}
 */
export const progressEnded = (progress) => ENDED.has(progress?.phase);

const NUMBERS = [
    "percent",
    "done",
    "total",
    "askedAt",
    "askEndsAt",
    "resendAt",
    "confirmedAt",
    "pausedAt",
    "updatedAt",
];

/**
 * A progress that came over a channel, checked: the known fields only, each a number, a boolean, a short word or null.
 *
 * @param {unknown} p
 * @returns {object|null} null when it is not one
 */
export function cleanProgress(p) {
    if (!p || typeof p !== "object" || !SYNC_PROGRESS_PHASES.includes(p.phase)) return null;
    const out = { phase: p.phase };
    for (const k of NUMBERS) out[k] = typeof p[k] === "number" && Number.isFinite(p[k]) ? p[k] : null;
    out.complete = typeof p.complete === "boolean" ? p.complete : null;
    out.code = typeof p.code === "string" && /^[A-Z_]{2,40}$/.test(p.code) ? p.code : null;
    out.reason = typeof p.reason === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(p.reason) ? p.reason : null;
    return out;
}

/**
 * The progress of a stage that counts: `done` of `total`.
 *
 * @param {number} done
 * @param {number} total
 * @param {number} [now]
 * @returns {object}
 */
export function countedProgress(done, total, now = Date.now()) {
    const percent = total > 0 ? Math.min(100, Math.floor((100 * done) / total)) : null;
    return { phase: "running", percent, done, total, updatedAt: now };
}

/**
 * The progress of a job that has ended: one its stage left open (its process was killed, or the stage has no last word
 * of its own) takes the job's end; one that ended by itself stays as it is.
 *
 * @param {object} progress
 * @param {"done"|"cancelled"|"failed"} phase
 * @param {string|null} [reason]
 * @param {string|null} [code]
 * @param {number} [now]
 * @returns {object}
 */
export function closeProgress(progress, phase, reason = null, code = null, now = Date.now()) {
    if (progressEnded(progress)) return progress;
    return {
        ...progress,
        phase,
        askEndsAt: null,
        resendAt: null,
        pausedAt: null,
        complete: phase === "done" ? (progress.complete ?? null) : false,
        code: phase === "failed" ? (code ?? progress.code ?? null) : (progress.code ?? null),
        reason: reason ?? progress.reason ?? null,
        updatedAt: now,
    };
}
