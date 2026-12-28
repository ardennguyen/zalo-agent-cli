/**
 * Account jobs on the fleet controller: the maintenance a console runs for an account — a sync, an attachment
 * download, a storage purge — as a child of this CLI (`zalo-agent --account <id> …`), so each job takes the same code
 * path, guards and daemon routing a person running the command gets. The controller holds no account lock and no
 * socket (AGENTS.md section 13); a running daemon serves the socket stages and the purge on its own channel.
 *
 * Routes, under `/zalo/admin/accounts/<ownId>` (the controller has checked the id and the admin credential):
 *
 *     GET  /jobs                    the account's recent jobs, newest first (the running one included)
 *     POST /jobs {kind, days?, dryRun?, before?, maxBytes?, operationId?}
 *                                   start one: 202 with the job; 409 JOB_RUNNING while one runs for the account,
 *                                   429 JOBS_BUSY when the host runs its maximum
 *     GET  /jobs/<jobId>            one job
 *     POST /jobs/<jobId>/cancel     stop a running job (SIGINT: the commands stop cleanly and a re-run resumes)
 *     POST /jobs/<jobId>/resend     ask the phone again while the job waits for its answer: 202 with the job, 409
 *                                   RESEND_TOO_SOON {waitMs} or RESEND_NOT_WAITING. The account's daemon asks; a
 *                                   sync that runs on a socket of its own (no daemon) cannot be told to
 *
 * Kinds:
 *
 *     sync         every stage of `sync`. The message restore asks the owner's phone to confirm (one prompt; it
 *                  waits up to 10 minutes) — say so before starting it. `days` restores only the last N days.
 *     sync-quick   `sync --no-messages`: reactions, pinned and unread conversations, boards, the zCloud index and
 *                  attachments, with no phone prompt.
 *     sync-media   `sync-media`: download the attachments still missing their file.
 *     purge        `db purge --yes`: what the quota and retention rules make due (`dryRun` counts only).
 *     purge-media  `db purge-media --before <before> --max-bytes <maxBytes> --yes`: the oldest stored media of messages
 *                  before a UTC day, until that many bytes are freed; never a message (both are required; `dryRun`
 *                  counts only). Its progress counts bytes. An account with no daemon is purged without a login.
 *                  `operationId` is the caller's name for this one purge (8 to 64 letters, digits, - or _; the job's own
 *                  id without one): sent again, also after a restart, it gives the same purge's result or finishes it,
 *                  and never frees the target twice. `errorCode` PURGE_UNCONFIRMED: how it ended is not known, and it
 *                  may still be deleting; ask again with the same id (a job's is in its `params`).
 *     cloud-key    `cloud key setup --confirm`: fetch the account's zCloud key again, on the daemon's socket when one
 *                  runs (the phone answers the registered device without a prompt). No options.
 *
 * Jobs live in memory (a controller restart forgets them; a running child is stopped with the controller). Each
 * start and end is published as a `job` event on `/events` and the admin webhook. The reply carries the command's
 * own `--json` result and, on failure, the end of its error output: ids and counts, never message text.
 */
import { randomBytes } from "node:crypto";
import { leaseHeldHere } from "./fleet-lease.js";
import { reasonCode } from "./reason-codes.js";
import { cleanProgress, closeProgress } from "./job-progress.js";
import { checkMediaPurge } from "./media-purge-args.js";

/** The stages of `sync`, by the name of their `--no-<stage>` switch: a sync job's `stages` picks among them. */
export const JOB_STAGES = Object.freeze(["messages", "reactions", "conv-state", "boards", "cloud", "media"]);

/** Kind -> the CLI arguments after `--json --account <id>`. */
export const JOB_KINDS = Object.freeze({
    // `force` restores messages even when nothing is missing (`--force`); `stages` runs only those (the others `--no-`).
    sync: (o) => [
        "sync",
        ...(o.days ? ["--days", String(o.days)] : []),
        ...(o.force ? ["--force"] : []),
        ...(o.stages ? JOB_STAGES.filter((s) => !o.stages.includes(s)).map((s) => `--no-${s}`) : []),
    ],
    "sync-quick": () => ["sync", "--no-messages"],
    // `retryDead` asks again links that answered 404/410, `allHistory` looks past the last restore's window,
    // `fromZcloud` fetches from the account's zCloud with its stored cloud key.
    "sync-media": (o) => [
        "sync-media",
        ...(o.retryDead ? ["--retry-dead"] : []),
        ...(o.allHistory ? ["--all-history"] : []),
        ...(o.fromZcloud ? ["--from-zcloud"] : []),
    ],
    purge: (o) => ["db", "purge", "--yes", ...(o.dryRun ? ["--dry-run"] : [])],
    // The oldest stored media alone (./media-purge.js): never a message, whatever the quota says.
    "purge-media": (o) => [
        "db",
        "purge-media",
        "--before",
        o.before,
        "--max-bytes",
        String(o.maxBytes),
        "--yes",
        // With "=": an id may begin with a dash.
        ...(o.dryRun ? ["--dry-run"] : [`--operation-id=${o.operationId}`]),
    ],
    "cloud-key": () => ["cloud", "key", "setup", "--confirm"],
});

/** Kinds whose run asks the owner's phone to confirm. */
export const PHONE_KINDS = Object.freeze(["sync"]);

/** Whether this run asks the phone: a sync whose stages include the message restore. */
const asksPhone = (kind, o = {}) => PHONE_KINDS.includes(kind) && (!o.stages || o.stages.includes("messages"));

export const JOB_STATES = Object.freeze(["running", "succeeded", "failed", "cancelled"]);

/**
 * A job's child writes one line per plan, stage result and phone step to stderr with this mark (ZALO_JOB_PROGRESS=1),
 * so the job shows each stage as it happens; stdout stays the command's one --json result.
 */
export const JOB_PROGRESS_MARK = "@@zalo-job ";

/** A stage's states in a job: queued (planned, not started), running, then the sync's own result word. */
export const STAGE_STATES = Object.freeze([
    "queued",
    "running",
    "skipped",
    "ok",
    "partial",
    "unconfirmed",
    "unavailable",
    "failed",
]);

/** Phone states: asking (the request goes out), waiting (the prompt shows on the phone), confirmed, not-needed. */
export const PHONE_STATES = Object.freeze(["asking", "waiting", "confirmed", "not-needed"]);

/**
 * A job's options past `days` and `dryRun`, checked: {value} or {error}. sync: `force` (boolean; needs the message
 * stage), `stages` (a non-empty list of JOB_STAGES). sync-media: `retryDead`, `allHistory`, `fromZcloud` (booleans).
 * purge-media: `before` and `maxBytes`, both required, and `operationId` (./media-purge-args.js); no other kind takes them, so a `purge`
 * sent with them is refused rather than run by the quota's rules.
 *
 * @param {string} kind
 * @param {object} body
 * @returns {{value?: object, error?: string}}
 */
export function jobOptions(kind, body = {}) {
    const flags = { sync: ["force"], "sync-media": ["retryDead", "allHistory", "fromZcloud"] }[kind] ?? [];
    const value = {};
    for (const k of ["force", "retryDead", "allHistory", "fromZcloud"]) {
        if (body[k] === undefined || body[k] === null || body[k] === false) continue;
        if (body[k] !== true) return { error: `${k} is true or false` };
        if (!flags.includes(k)) return { error: `${k} applies to ${k === "force" ? "a sync" : "sync-media"} only` };
        value[k] = true;
    }
    if (body.stages !== undefined && body.stages !== null) {
        if (kind !== "sync") return { error: "stages applies to a sync only" };
        const list = body.stages;
        if (!Array.isArray(list) || !list.length || list.some((s) => !JOB_STAGES.includes(s)))
            return { error: `stages is a non-empty list of: ${JOB_STAGES.join(", ")}` };
        value.stages = JOB_STAGES.filter((s) => list.includes(s));
    }
    if (value.force && value.stages && !value.stages.includes("messages"))
        return { error: "force restores messages: include the messages stage" };
    if (kind === "purge-media") {
        const checked = checkMediaPurge(body);
        if (checked.error) return checked;
        value.before = checked.value.before;
        value.maxBytes = checked.value.maxBytes;
        if (checked.value.operationId && !checked.value.dryRun) value.operationId = checked.value.operationId;
    } else if (body.before !== undefined || body.maxBytes !== undefined || body.operationId !== undefined) {
        return { error: "before, maxBytes and operationId apply to purge-media only" };
    }
    return { value };
}

/** Counts only (numbers, booleans), one level: a stage's stats as a job shows them. */
function counts(stats) {
    const out = {};
    if (!stats || typeof stats !== "object") return out;
    for (const [k, v] of Object.entries(stats)) {
        if ((typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e9) || typeof v === "boolean") out[k] = v;
        if (Object.keys(out).length >= 20) break;
    }
    return out;
}

/**
 * Apply one progress event to a job (in place). Returns true when the job changed.
 *
 * @param {object} job
 * @param {object} e - {type: "plan", stages: [{name, run, why}]} | {type: "stage", stage, status, reason, stats}
 *   | {type: "phone", state} | {type: "progress", stage, progress}: where the message restore is
 *   (src/core/sync-v2/progress.js), kept as `job.progress`
 */
export function applyProgress(job, e) {
    if (!e || typeof e !== "object") return false;
    if (e.type === "plan" && Array.isArray(e.stages)) {
        job.stages = e.stages
            .filter((s) => s && typeof s.name === "string")
            .slice(0, 20)
            .map((s) => ({
                name: s.name,
                state: s.run ? "queued" : "skipped",
                reason: s.run ? null : (s.why ?? null),
                counts: {},
            }));
        const msg = job.stages.find((s) => s.name === "messages");
        // A run that will not ask the phone says so from the start (the messages stage is not needed).
        job.phonePrompt = Boolean(msg && msg.state === "queued");
        if (!job.phonePrompt) job.phone = "not-needed";
        markRunning(job);
        return true;
    }
    if (e.type === "stage" && typeof e.stage === "string") {
        job.stages ??= [];
        let s = job.stages.find((x) => x.name === e.stage);
        if (!s) job.stages.push((s = { name: e.stage, state: "queued", reason: null, counts: {} }));
        s.state = STAGE_STATES.includes(e.status) ? e.status : "failed";
        s.reason = typeof e.reason === "string" && e.reason ? e.reason.slice(0, 200) : null;
        // The stage's code (src/core/reason-codes.js): what a console shows; the reason is its detail.
        s.code = typeof e.code === "string" && /^[A-Z_]{2,40}$/.test(e.code) ? e.code : reasonCode(s.state, s.reason);
        s.counts = counts(e.stats);
        markRunning(job);
        return true;
    }
    if (e.type === "phone" && PHONE_STATES.includes(e.state)) {
        if (job.phone === e.state) return false;
        job.phone = e.state;
        return true;
    }
    if (e.type === "progress") {
        const progress = cleanProgress(e.progress);
        if (!progress) return false;
        job.progress = progress;
        return true;
    }
    return false;
}

/** The first planned stage without a result runs now (the sync runs its stages in plan order). */
function markRunning(job) {
    let found = false;
    for (const s of job.stages ?? []) {
        if (s.state === "running") s.state = "queued";
        if (!found && s.state === "queued") {
            s.state = "running";
            found = true;
        }
    }
}

/** Jobs kept per account after they end. */
export const KEEP_PER_ACCOUNT = 20;

/** Jobs running at once on the host (each is a CLI process; a small host has little memory to spare). */
export const DEFAULT_MAX_RUNNING = 2;

const JOB_ID = /^[A-Za-z0-9_-]{8,40}$/;

/**
 * The command's `--json` result: the whole stdout as JSON, else its last line that parses. Null when none does.
 *
 * @param {string} stdout
 * @returns {object|null}
 */
export function parseJobResult(stdout) {
    const text = String(stdout ?? "").trim();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        /* several lines: try them from the end */
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i].trim();
        if (!l.startsWith("{") && !l.startsWith("[")) continue;
        try {
            return JSON.parse(l);
        } catch {
            /* not this one */
        }
    }
    return null;
}

/**
 * What a media purge's job says when it did not succeed: the command's own words, or, when it ended without any, that
 * the deletion was not seen to end. The account's daemon deletes, not the child, so a lost child stops nothing by itself.
 */
function purgeEnd(job) {
    const said = typeof job.result?.error === "string" ? job.result : null;
    if (said) {
        job.error = said.error.slice(-500);
        job.errorCode = said.code ?? reasonCode("failed", said.error);
    } else if (!job.result && !job.params.dryRun) {
        job.error =
            "The purge ended without a result, so what became of it is not known: it may still be deleting, within the " +
            `bytes asked for. Ask again with operation id ${job.params.operationId} to learn its result or finish it.`;
        job.errorCode = "PURGE_UNCONFIRMED";
    }
}

/**
 * @param {object} args
 * @param {(args: string[]) => {done: Promise<{code: number, stdout: string, stderr: string}>, cancel: () => void}} args.startCli
 *   run this CLI as a child; `cancel` interrupts it
 * @param {(ownId: string) => Promise<{waiting?: boolean, waitMs?: number}|null>} [args.askPhoneAgain] - has the
 *   account's daemon ask the phone again for its waiting restore; null without a daemon
 * @param {(event: object) => void} [args.publish] - the controller's SSE and webhook
 * @param {(line: string) => void} [args.log]
 * @param {() => number} [args.now]
 * @param {number} [args.maxRunning]
 * @returns {{handle: Function, list: (ownId: string) => object[], running: () => number, stopAll: () => void}}
 */
export function createFleetJobs({
    startCli,
    askPhoneAgain = async () => null,
    publish = () => {},
    log = () => {},
    now = Date.now,
    maxRunning = DEFAULT_MAX_RUNNING,
}) {
    const byAccount = new Map(); // ownId -> job[] (newest first)
    const live = new Map(); // jobId -> {job, cancel}

    const view = (j) => ({ ...j });
    const send = (res, code, body) => {
        res.status(code).set({ "Cache-Control": "no-store" }).json(body);
    };

    function remember(job) {
        const list = byAccount.get(job.accountId) ?? [];
        list.unshift(job);
        // Keep the running one and the newest ended ones.
        let ended = 0;
        byAccount.set(
            job.accountId,
            list.filter((j) => j.state === "running" || ++ended <= KEEP_PER_ACCOUNT),
        );
    }

    function start(ownId, kind, asked, who) {
        const id = randomBytes(9).toString("base64url");
        const opts = kind === "purge-media" && !asked.dryRun ? { operationId: id, ...asked } : asked;
        const args = ["--json", "--account", ownId, ...JOB_KINDS[kind](opts)];
        const job = {
            id,
            accountId: ownId,
            kind,
            state: "running",
            phonePrompt: asksPhone(kind, opts),
            params: Object.fromEntries(
                Object.entries(opts).filter(([, v]) => v !== null && v !== undefined && v !== false),
            ),
            startedAt: new Date(now()).toISOString(),
            endedAt: null,
            exitCode: null,
            result: null,
            error: null,
            // Each stage of the run as it happens, and the phone prompt's state (sync kinds; empty for the others).
            stages: [],
            phone: asksPhone(kind, opts) ? null : "not-needed",
        };
        const run = startCli(args, {
            onProgress: (e) => {
                if (job.state === "running" && applyProgress(job, e))
                    publish({ event: "job", accountId: ownId, job: view(job) });
            },
        });
        const entry = { job, cancel: run.cancel, cancelled: false };
        live.set(job.id, entry);
        remember(job);
        log(`[fleet] job ${job.id} ${kind} ${ownId} started (${who})`);
        publish({ event: "job", accountId: ownId, job: view(job) });
        run.done.then(
            (r) => finish(entry, r),
            (e) => finish(entry, { code: 1, stdout: "", stderr: e?.message ?? String(e) }),
        );
        return job;
    }

    function finish(entry, r) {
        const { job } = entry;
        live.delete(job.id);
        job.exitCode = r.code;
        job.endedAt = new Date(now()).toISOString();
        job.state = entry.cancelled ? "cancelled" : r.code === 0 ? "succeeded" : "failed";
        // Stages still waiting or running when the run ended did not run to their end.
        for (const s of job.stages ?? []) {
            if (s.state === "running" || s.state === "queued")
                s.state = job.state === "succeeded" ? "skipped" : job.state === "cancelled" ? "skipped" : "failed";
        }
        // The command's own result carries each stage's final word: it wins over the live lines.
        const final = parseJobResult(r.stdout);
        if (final && Array.isArray(final.stages))
            for (const st of final.stages) applyProgress(job, { type: "stage", ...st });
        job.result = parseJobResult(r.stdout);
        if (job.state !== "succeeded") {
            const tail = String(r.stderr ?? "").trim();
            job.error = tail ? tail.slice(-500) : null;
            job.errorCode = reasonCode("failed", job.error);
            if (job.kind === "purge-media") purgeEnd(job);
        }
        // A child that was killed never said how its restore ended.
        if (job.progress) {
            const end = job.state === "succeeded" ? "done" : job.state;
            job.progress = closeProgress(job.progress, end, null, job.errorCode);
        }
        log(`[fleet] job ${job.id} ${job.kind} ${job.accountId} ${job.state} (exit ${r.code})`);
        publish({ event: "job", accountId: job.accountId, job: view(job) });
    }

    /** Have the phone asked again for a job that waits for its answer, and answer the request. */
    async function resend(job, res, ctx) {
        const refuse = (code, error, more = {}) => send(res, 409, { error, code, ...more, job: view(job) });
        const notWaiting = "the job is not waiting for the phone";
        // The job's own progress decides first: the daemon may hold a restore someone else started.
        if (job.progress?.phase !== "waiting-for-phone") return refuse("RESEND_NOT_WAITING", notWaiting);
        const r = await askPhoneAgain(job.accountId).catch(() => null);
        if (!r?.waiting) return refuse("RESEND_NOT_WAITING", notWaiting);
        if (r.waitMs > 0) {
            const s = Math.ceil(r.waitMs / 1000);
            return refuse("RESEND_TOO_SOON", `the phone was just asked; try again in ${s} s`, { waitMs: r.waitMs });
        }
        log(`[fleet] job ${job.id} asks the phone again (${ctx.who} ${ctx.ip})`);
        send(res, 202, view(job));
    }

    /**
     * Serve `/jobs[...]` for an account the controller has already checked.
     *
     * @param {string} ownId
     * @param {string} rest - the path after `/accounts/<ownId>`, e.g. `/jobs` or `/jobs/<id>/cancel`
     * @param {object} req
     * @param {object} res
     * @param {{who: string, ip: string}} ctx
     * @returns {boolean} false for a path that is not a jobs route
     */
    function handle(ownId, rest, req, res, ctx) {
        const m = /^\/jobs(?:\/([^/]+)(\/cancel|\/resend)?)?$/.exec(rest);
        if (!m) return false;
        const [, jobId, action] = m;
        if (!jobId) {
            if (req.method === "GET") {
                send(res, 200, { accountId: ownId, jobs: (byAccount.get(ownId) ?? []).map(view) });
                return true;
            }
            if (req.method !== "POST") {
                send(res, 405, { error: "GET or POST only", code: "METHOD_NOT_ALLOWED" });
                return true;
            }
            const body = req.body && typeof req.body === "object" ? req.body : {};
            const kind = String(body.kind ?? "");
            if (!Object.hasOwn(JOB_KINDS, kind)) {
                send(res, 400, {
                    error: `kind is one of: ${Object.keys(JOB_KINDS).join(", ")}`,
                    code: "UNKNOWN_JOB",
                });
                return true;
            }
            const days = body.days === undefined || body.days === null ? null : Number(body.days);
            if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
                send(res, 400, { error: "days is a whole number from 1 to 3650", code: "INVALID_DAYS" });
                return true;
            }
            if (days !== null && kind !== "sync") {
                send(res, 400, { error: "days applies to a sync only", code: "INVALID_DAYS" });
                return true;
            }
            // Another engine of the pool runs this account: a job here would act beside its daemon on the shared
            // folder, and a sync would sign it out (owner, 2026-11-30).
            if (!leaseHeldHere(ownId)) {
                send(res, 409, {
                    error: "another engine of the pool holds this account's lease; run the job there",
                    code: "LEASE_NOT_HELD",
                });
                return true;
            }
            const running = (byAccount.get(ownId) ?? []).find((j) => j.state === "running");
            if (running) {
                send(res, 409, {
                    error: "a job runs for this account already",
                    code: "JOB_RUNNING",
                    job: view(running),
                });
                return true;
            }
            if (live.size >= maxRunning) {
                send(res, 429, {
                    error: `the host runs ${live.size} jobs already; try again shortly`,
                    code: "JOBS_BUSY",
                });
                return true;
            }
            const opts = jobOptions(kind, body);
            if (opts.error) {
                send(res, 400, { error: opts.error, code: "INVALID_JOB_OPTIONS" });
                return true;
            }
            const job = start(
                ownId,
                kind,
                { days, dryRun: body.dryRun === true, ...opts.value },
                `${ctx.who} ${ctx.ip}`,
            );
            send(res, 202, view(job));
            return true;
        }
        if (!JOB_ID.test(jobId)) {
            send(res, 400, { error: "not a job id", code: "INVALID_JOB_ID" });
            return true;
        }
        const job = (byAccount.get(ownId) ?? []).find((j) => j.id === jobId);
        if (!job) {
            send(res, 404, { error: "no such job for this account", code: "JOB_NOT_FOUND" });
            return true;
        }
        if (!action) {
            if (req.method !== "GET") {
                send(res, 405, { error: "GET only", code: "METHOD_NOT_ALLOWED" });
                return true;
            }
            send(res, 200, view(job));
            return true;
        }
        if (req.method !== "POST") {
            send(res, 405, { error: "POST only", code: "METHOD_NOT_ALLOWED" });
            return true;
        }
        const entry = live.get(jobId);
        if (!entry) {
            send(res, 409, { error: "the job has ended", code: "JOB_ENDED", job: view(job) });
            return true;
        }
        if (action === "/resend") {
            void resend(job, res, ctx);
            return true;
        }
        entry.cancelled = true;
        entry.cancel();
        log(`[fleet] job ${jobId} cancel asked (${ctx.who} ${ctx.ip})`);
        send(res, 202, view(job));
        return true;
    }

    return {
        handle,
        list: (ownId) => (byAccount.get(ownId) ?? []).map(view),
        running: () => live.size,
        /** Stop every running child (the controller is shutting down). */
        stopAll() {
            for (const e of live.values()) {
                e.cancelled = true;
                try {
                    e.cancel();
                } catch {
                    /* gone */
                }
            }
        },
    };
}
