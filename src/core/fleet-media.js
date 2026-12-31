/**
 * "Manage photos and files" of one account, for the fleet controller (./media-cleanup.js does the work): from its
 * running daemon over the daemon's channel, or from a child of this CLI (`db media-cleanup request`, the request on its
 * standard input) when the account is stopped.
 *
 *     GET    /accounts/<ownId>/media-use                      the use by conversation, kind and age, as last measured
 *     POST   /accounts/<ownId>/media-use                      measure it again
 *     GET    /accounts/<ownId>/media-cleanups                 the checks and clean-ups, newest first
 *     POST   /accounts/<ownId>/media-cleanups                 check a choice {threadIds | all[, exceptThreadIds], kinds,
 *                                                             olderThanDays}
 *     GET    /accounts/<ownId>/media-cleanups/<id>            one of them
 *     POST   /accounts/<ownId>/media-cleanups/<id>/start      {what: "all"|"again", by}: delete that list
 *     POST   /accounts/<ownId>/media-cleanups/<id>/stop       end it after the file it is at
 *     POST   /accounts/<ownId>/media-cleanups/<id>/zip        {what: "all"|"lost"}: pack that list
 *     DELETE /accounts/<ownId>/media-cleanups/<id>/zip        delete the ZIP
 *     GET    /accounts/<ownId>/media-cleanups/<id>/zip/<n>    one part of it, byte ranges
 *
 * A child holds the account's `daemon.lock`, so it is ended before the account starts ({@link createFleetMedia}
 * `release`); the daemon then goes on with what it was at. A run whose process is gone goes on when somebody looks at it.
 */
import { existsSync, rmSync } from "node:fs";
import { readCliReply } from "./fleet-controller.js";
import { MEDIA_CLEANUP_ROUTE, READS, newCleanupId, sweepZips, zipDir, zipPartFile } from "./media-cleanup.js";

/** How long a daemon or a child may take for its answer; the work itself goes on behind it. */
const ANSWER_MS = 60_000;
/** How long a request waits for the child before it to end. */
const ENDING_MS = 3000;
const SWEEP_EVERY_MS = 10 * 60_000;

const PATHS = /^\/media-(use|cleanups)(?:\/([A-Za-z0-9_-]{8,40})(?:\/(start|stop|zip)(?:\/([1-9]\d{0,4}))?)?)?$/;

/**
 * The request a method and a path mean.
 *
 * @returns {{params: object}|{allow: string[]}|null} null: no such path
 */
function requestOf(method, rest, body = {}) {
    const m = PATHS.exec(rest);
    if (!m) return null;
    const [, root, id, verb, part] = m;
    const of = (table) => (table[method] ? { params: table[method] } : { allow: Object.keys(table) });
    if (root === "use") return id ? null : of({ GET: { action: "use" }, POST: { action: "use", measure: true } });
    if (!id) {
        const { threadIds, all, exceptThreadIds, kinds, olderThanDays } = body;
        const choice = { threadIds, all, exceptThreadIds, kinds, olderThanDays };
        return of({ GET: { action: "list" }, POST: { action: "check", id: newCleanupId(), ...choice } });
    }
    if (!verb) return of({ GET: { action: "get", id } });
    if (part) return verb === "zip" ? of({ GET: { action: "get", id, part: Number(part) } }) : null;
    if (verb === "start") return of({ POST: { action: "start", id, what: body.what, by: body.by } });
    if (verb === "stop") return of({ POST: { action: "stop", id } });
    return of({ POST: { action: "zip", id, what: body.what }, DELETE: { action: "zip-drop", id } });
}

const refusal = (status, code, error, details = {}) => ({ status, body: { error, code, ...details } });

/**
 * @param {object} args
 * @param {(ownId: string, path: string, params: object, o: {timeoutMs: number}) => Promise<object|null>} args.relay -
 *   the account's daemon channel (./daemon-channel.js callViaDaemon)
 * @param {(args: string[], o: {input: string, onProgress: (answer: object) => void}) => {done: Promise<{code: number,
 *   stdout: string, stderr: string}>, cancel: (signal?: string) => void}} args.startCli
 * @param {(ownId: string) => boolean} args.isRunning
 * @param {(line: string) => void} [args.log]
 */
export function createFleetMedia({ relay, startCli, isRunning, log = () => {} }) {
    /** account -> the child at work for it: `{id, action, first, done, cancel}` */
    const working = new Map();
    const releasing = new Set();
    let timer = null;

    /** Run a request in a child; its first answer. The child goes on with the work. */
    const child = (ownId, params) => {
        let said;
        const first = new Promise((resolve) => (said = resolve));
        const run = startCli(["--json", "--account", ownId, "db", "media-cleanup", "request"], {
            input: JSON.stringify(params),
            onProgress: (answer) => said({ ok: true, ...answer }),
        });
        const done = run.done.then((r) => {
            const { reply, reason } = readCliReply(r);
            if (r.code === 0 && reply) return said({ ok: true, ...reply });
            said({ ok: false, error: reason, ...(reply ?? {}) });
        });
        return { ...run, first, done };
    };

    /** One request, wherever the account's data is open: `{ok, ...}`, null when nobody answered. */
    async function ask(ownId, params) {
        const live = await relay(ownId, MEDIA_CLEANUP_ROUTE, params, { timeoutMs: ANSWER_MS });
        if (live?.tooOld)
            return {
                ok: false,
                status: 409,
                code: "DAEMON_TOO_OLD",
                error: "the account's daemon is too old: restart it",
            };
        if (live) return live.unanswered ? null : live;
        if (isRunning(ownId)) return null;
        const same = (c) => c?.id === (params.id ?? null) && c.action === params.action;
        let at = working.get(ownId);
        if (params.action === "stop") {
            if (at?.id === params.id) {
                at.cancel("SIGINT");
                await at.done;
            }
            return child(ownId, { action: "get", id: params.id }).first;
        }
        if (READS.includes(params.action) && !params.measure) return child(ownId, params).first;
        if (at && !same(at)) {
            // One whose work is done still takes a moment to end.
            await Promise.race([at.done, new Promise((resolve) => setTimeout(resolve, ENDING_MS))]);
            at = working.get(ownId);
        }
        if (at) {
            if (same(at)) return at.first;
            return {
                ok: false,
                status: 409,
                code: "CLEANUP_RUNNING",
                error: "a check, clean-up or ZIP runs for this account already",
                ...(at.id ? { runningId: at.id } : {}),
            };
        }
        // The account is about to start: its daemon answers in a moment.
        if (releasing.has(ownId)) return null;
        const c = Object.assign(child(ownId, params), { id: params.id ?? null, action: params.action });
        working.set(ownId, c);
        void c.done.finally(() => working.get(ownId) === c && working.delete(ownId));
        return c.first;
    }

    /** Go on with what a process that is gone left; a running account's daemon does that itself. */
    function goOn(ownId, cleanup) {
        if (working.has(ownId) || releasing.has(ownId) || isRunning(ownId)) return;
        const { id, state, run, zip } = cleanup;
        if (state === "running") void ask(ownId, { action: "start", id, what: run.what, by: run.by }).catch(() => {});
        else if (zip?.state === "building") void ask(ownId, { action: "zip", id, what: zip.what }).catch(() => {});
    }

    async function answer(ownId, params) {
        const r = await ask(ownId, params);
        if (!r) return refusal(503, "ACCOUNT_BUSY", "the account did not answer; ask again in a moment");
        if (!r.ok) {
            const { status, code, error, ...details } = r;
            delete details.ok;
            // The key layer's word: the data opens only after a login.
            if (code === "LOCKED")
                return refusal(
                    409,
                    "DATA_LOCKED",
                    "the account is stopped and its data opens only after a login: start it",
                );
            if (!code || code === "FAILED") log(`[fleet] media of ${ownId}: ${error}`);
            return refusal(status ?? (code && code !== "FAILED" ? 409 : 502), code ?? "FAILED", error, details);
        }
        if (r.cleanup) goOn(ownId, r.cleanup);
        if (r.use && working.get(ownId)?.action === "use") r.use.state = "measuring";
        const body = { ...r };
        delete body.ok;
        const goesOnBehind = params.measure || (!READS.includes(params.action) && params.action !== "zip-drop");
        return { status: goesOnBehind ? 202 : 200, body };
    }

    const send = (res, { status, body }) => res.status(status).set("Cache-Control", "no-store").json(body);

    return {
        /** Serve `/media-use` and `/media-cleanups…` of an account of this host (already authorized). */
        async handle(ownId, rest, req, res, { who, ip }) {
            const asked = requestOf(req.method === "HEAD" ? "GET" : req.method, rest, req.body ?? {});
            if (!asked) return send(res, refusal(404, "NOT_FOUND", "not found"));
            if (asked.allow) return send(res, refusal(405, "METHOD_NOT_ALLOWED", `${asked.allow.join(" or ")} only`));
            const { part, ...params } = asked.params;
            if (!READS.includes(params.action))
                log(`[fleet] media ${params.action} ${ownId} ${params.id ?? ""} (${who} ${ip})`);
            const a = await answer(ownId, params);
            if (part === undefined || a.status !== 200) return send(res, a);
            const { zip } = a.body.cleanup;
            const listed = zip?.parts.find((p) => p.n === part);
            const file = zipPartFile(ownId, params.id, part);
            if (!listed || !existsSync(file)) {
                if (listed || zip?.state === "expired" || zip?.state === "revoked")
                    return send(res, refusal(410, "ZIP_GONE", "this ZIP was deleted"));
                return send(res, refusal(404, "ZIP_NOT_FOUND", "no such part of a ZIP here"));
            }
            // Its folder lies under a hidden one, which Express leaves out unless told.
            const headers = { "Cache-Control": "no-store", "Content-Type": "application/zip" };
            res.attachment(listed.name);
            res.sendFile(file, { dotfiles: "allow", headers, cacheControl: false }, (e) => {
                if (e && !res.headersSent) send(res, refusal(410, "ZIP_GONE", "this ZIP was deleted"));
            });
        },
        /** End a child's work after the file it is at, so the account can start; its daemon goes on with it. */
        async release(ownId) {
            const id = String(ownId);
            releasing.add(id);
            try {
                const at = working.get(id);
                at?.cancel("SIGTERM");
                await at?.done;
            } finally {
                // The start itself takes a moment.
                setTimeout(() => releasing.delete(id), 5000).unref?.();
            }
        },
        /** Delete an account's ZIPs (it was signed out). */
        revoke: (ownId) => rmSync(zipDir(ownId), { recursive: true, force: true }),
        /** Keep the ZIPs of stopped accounts to their time; a daemon sees to its own. */
        start(ownIds) {
            const sweep = () => {
                for (const id of ownIds()) if (!isRunning(id) && !working.has(id)) sweepZips(id);
            };
            sweep();
            timer = setInterval(sweep, SWEEP_EVERY_MS);
            timer.unref?.();
        },
        stop() {
            clearInterval(timer);
            for (const at of working.values()) at.cancel("SIGTERM");
        },
    };
}
