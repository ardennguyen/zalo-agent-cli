/**
 * Account-local tracking for explicitly requested MCP sync stages. The daemon owns this object, not an HTTP request's
 * short-lived McpServer. The runners own all sync work; this module only tracks bounded progress and the result.
 *
 * The jobs are kept in a small file in the account folder (`mcp-sync-jobs.json`), so a job's result survives a restart
 * of the server; a job that was running when the server stopped is reported `interrupted` (its work up to then is
 * kept, as a cancelled restore keeps what arrived). A running job can be cancelled: the stages that take a stop signal
 * (`messages`, `media`) stop at once; the others finish what they started and report `cancelRequested`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { cleanProgress, closeProgress } from "../core/job-progress.js";
import { reasonCode } from "../core/reason-codes.js";

/**
 * The stages zalo_sync can start. Only `messages` taps the owner's phone; the rest run on this server's session
 * (`reactions` on its socket, `cloud`, `media` and `boards` over HTTP).
 */
export const SYNC_STAGES = Object.freeze(["messages", "reactions", "cloud", "media", "boards"]);

/** The stages whose runner takes a stop signal (src/core/daemon-sync.js `messages`, src/mcp/sync-stages.js `media`). */
export const CANCELLABLE_STAGES = Object.freeze(["messages", "media"]);

/** The file the jobs are kept in, in the account folder. */
export const SYNC_JOBS_FILE = "mcp-sync-jobs.json";

/** How many jobs are kept (finished ones are dropped oldest first). */
const KEEP = 10;

const INTERRUPTED =
    "The server stopped while this job ran; what it stored up to then is kept. Start it again with a new requestId.";

/**
 * Read the kept jobs; a job that was running is now `interrupted`.
 *
 * @param {string|null} file
 * @returns {Map<string, object>}
 */
function loadJobs(file) {
    const jobs = new Map();
    if (!file || !existsSync(file)) return jobs;
    try {
        const list = JSON.parse(readFileSync(file, "utf8"))?.jobs;
        for (const job of Array.isArray(list) ? list : []) {
            if (!job?.jobId || typeof job.jobId !== "string") continue;
            if (job.state === "running") {
                job.state = "interrupted";
                job.error = INTERRUPTED;
                job.finishedAt = job.finishedAt ?? Date.now();
                if (job.progress) job.progress = closeProgress(job.progress, "failed", "interrupted");
            }
            jobs.set(job.jobId, job);
        }
    } catch (e) {
        console.error(`[sync-jobs] the kept jobs could not be read (${e.message}); starting with none`);
    }
    return jobs;
}

/**
 * Create a bounded, account-local job tracker using the daemon's stage lock. A stage waits only for its own data class
 * (src/core/daemon-channel.js `stageClass`): a `messages` job runs while a `media` or `cloud` job does, and the reverse.
 * The last ten jobs are kept, in `file` when one is given (across restarts). A requestId retry returns the same job
 * while it is kept, without another tap.
 *
 * @param {{runners: object, lock: object, file?: string|null}} deps - daemon runners, the shared stage lock, and the
 *   file the jobs are kept in (null: in memory only)
 * @returns {{start: Function, status: Function, cancel: Function, resend: Function, watch: Function}}
 */
export function createSyncJobs({ runners, lock, file = null }) {
    const jobs = loadJobs(file);
    /** jobId -> AbortController of a running job */
    const stops = new Map();
    /** jobId -> what its runner lets the owner do meanwhile: `resend`, while the phone's answer is waited for */
    const controls = new Map();
    /** jobId -> Set of listeners */
    const watchers = new Map();
    const snapshot = (job) => (job ? structuredClone(job) : null);

    const persist = () => {
        if (!file) return;
        try {
            const tmp = `${file}.tmp`;
            writeFileSync(tmp, JSON.stringify({ v: 1, jobs: [...jobs.values()] }), { mode: 0o600 });
            renameSync(tmp, file);
        } catch (e) {
            console.error(`[sync-jobs] the jobs could not be kept (${e.message})`);
        }
    };
    const changed = (job) => {
        persist();
        for (const fn of watchers.get(job.jobId) ?? []) {
            try {
                fn(snapshot(job));
            } catch {
                /* a watcher's failure is its own */
            }
        }
        if (job.state !== "running") watchers.delete(job.jobId);
    };

    return {
        start({ requestId, stage, ...params }) {
            const existing = [...jobs.values()].find((job) => job.requestId === requestId);
            if (existing) {
                if (existing.stage !== stage || !isDeepStrictEqual(existing.params, params)) {
                    throw new Error("requestId already names a different sync request; use a new requestId.");
                }
                return snapshot(existing);
            }
            if (!SYNC_STAGES.includes(stage) || typeof runners[stage] !== "function") {
                throw new Error("Unsupported sync stage.");
            }
            const release = lock.tryAcquire(`mcp-sync:${stage}`);
            if (!release)
                throw new Error(
                    `Sync/history is busy (${lock.current(`mcp-sync:${stage}`)?.stage}); check status and retry later.`,
                );

            const job = {
                jobId: randomUUID(),
                requestId,
                stage,
                params,
                state: "running",
                startedAt: Date.now(),
                finishedAt: null,
                phoneConfirmationRequired: stage === "messages",
                cancellable: CANCELLABLE_STAGES.includes(stage),
                events: [],
            };
            // Jobs of different data classes run together: only finished ones are evicted.
            for (const [id, old] of jobs) {
                if (jobs.size < KEEP) break;
                if (old.state !== "running") jobs.delete(id);
            }
            jobs.set(job.jobId, job);
            const stop = new AbortController();
            stops.set(job.jobId, stop);
            const control = {};
            controls.set(job.jobId, control);
            persist();
            const initial = snapshot(job);
            Promise.resolve().then(async () => {
                try {
                    job.result = await runners[stage](
                        params,
                        (event) => {
                            // Where the stage is, as data (src/core/sync-v2/progress.js).
                            const progress = cleanProgress(event.progress);
                            if (progress) job.progress = progress;
                            // Retain recent progress, never an unbounded event stream. An event that only carries
                            // `progress` has no sentence to keep.
                            if (event.phase !== "state") {
                                job.events.push({
                                    at: Date.now(),
                                    phase: String(event.phase || "progress").slice(0, 80),
                                    detail: String(event.detail || "").slice(0, 1000),
                                });
                                if (job.events.length > 20) job.events.shift();
                            }
                            // The stage's event-loop watchdog (a restore's): the longest wait so far, kept current.
                            const loop = event.eventLoop;
                            if (loop && Number.isFinite(loop.maxMs)) {
                                job.eventLoop = { maxMs: loop.maxMs, p99Ms: Number(loop.p99Ms) || 0 };
                            }
                            changed(job);
                        },
                        stop.signal,
                        { control },
                    );
                    job.state = stop.signal.aborted && job.cancellable ? "cancelled" : "completed";
                } catch (error) {
                    job.state = stop.signal.aborted && job.cancellable ? "cancelled" : "failed";
                    job.error = error?.message || String(error);
                    // Beside the sentence, as an account job has it (src/core/reason-codes.js).
                    if (job.state === "failed") job.errorCode = reasonCode("failed", job.error);
                } finally {
                    job.finishedAt = Date.now();
                    if (job.progress) {
                        const end = job.state === "completed" ? "done" : job.state;
                        job.progress = closeProgress(job.progress, end, null, job.errorCode);
                    }
                    stops.delete(job.jobId);
                    controls.delete(job.jobId);
                    release();
                    changed(job);
                }
            });
            return initial;
        },
        status(jobId) {
            if (jobId) {
                const job = jobs.get(jobId);
                if (!job) throw new Error("Unknown sync job: only the last ten are kept.");
                return snapshot(job);
            }
            return snapshot([...jobs.values()].at(-1)) || { state: "idle" };
        },
        /**
         * Ask a running job to stop. A stage that takes a stop signal stops at once (it keeps what it stored); the
         * others finish what they started and the job says `cancelRequested`. A finished job is returned as it is.
         *
         * @param {string} jobId
         * @returns {object} the job
         */
        cancel(jobId) {
            const job = jobs.get(jobId);
            if (!job) throw new Error("Unknown sync job: only the last ten are kept.");
            if (job.state !== "running") return snapshot(job);
            job.cancelRequested = true;
            stops.get(jobId)?.abort(new Error("cancelled"));
            changed(job);
            return snapshot(job);
        },
        /**
         * Ask the owner's phone again for a job that waits for its answer (the prompt was missed). The job goes on; its
         * `progress` gets the new times.
         *
         * @param {string} jobId
         * @returns {object} the job
         * @throws {Error} starting with RESEND_NOT_WAITING or RESEND_TOO_SOON
         */
        resend(jobId) {
            const job = jobs.get(jobId);
            if (!job) throw new Error("Unknown sync job: only the last ten are kept.");
            const r = controls.get(jobId)?.resend?.();
            if (!r?.waiting) throw new Error("RESEND_NOT_WAITING: this job is not waiting for the phone.");
            if (r.waitMs > 0) {
                const s = Math.ceil(r.waitMs / 1000);
                throw new Error(`RESEND_TOO_SOON: the phone was just asked again; try again in ${s} s.`);
            }
            return snapshot(job);
        },
        /**
         * Call `fn` with the job each time it changes, until it ends (the last call is its final state).
         *
         * @param {string} jobId
         * @param {(job: object) => void} fn
         * @returns {() => void} stop watching
         */
        watch(jobId, fn) {
            const job = jobs.get(jobId);
            if (!job) return () => {};
            if (job.state !== "running") {
                fn(snapshot(job));
                return () => {};
            }
            if (!watchers.has(jobId)) watchers.set(jobId, new Set());
            watchers.get(jobId).add(fn);
            return () => watchers.get(jobId)?.delete(fn);
        },
    };
}
