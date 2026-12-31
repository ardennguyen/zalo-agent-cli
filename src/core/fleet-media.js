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
 * `release`); the daemon then goes on with what it was at. It is ended as well when this engine loses the account's lease.
 * A run whose process is gone goes on when somebody looks at it, unless it was asked to stop.
 */
import { existsSync, rmSync } from "node:fs";
import { readCliReply } from "./fleet-controller.js";
import { MEDIA_CLEANUP_ROUTE, READS, newCleanupId, sweepZips, zipDir, zipPartFile } from "./media-cleanup.js";

/** How long a daemon or a child may take for its answer; the work itself goes on behind it. */
const ANSWER_MS = 60_000;
/** How long a request waits for the child before it to end. */
const ENDING_MS = 3000;
const SWEEP_EVERY_MS = 10 * 60_000;
/** How often the lease of a child's account is looked at. */
const LEASE_EVERY_MS = 1000;
/** How long a child that has to go may take to end by itself; a killed one repeats at most the file it was at. */
const END_MS = 3000;
/** How long a person's stop waits for the child; one that takes longer still ends, and the stop is asked again. */
const STOP_MS = 10_000;
/** How much of a child's answer is kept: several times that of an account with ten thousand conversations. */
const KEEP_CHARS = 64 * 1024 * 1024;
/** How long an answer read by a child serves the same question again: a page that polls, and the parts of a ZIP. */
const FRESH_MS = 1500;
const PART_FRESH_MS = 30_000;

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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

const refusal = (status, code, error, details = {}) => ({ status, body: { error, code, ...details } });

/**
 * @param {object} args
 * @param {(ownId: string, path: string, params: object, o: {timeoutMs: number}) => Promise<object|null>} args.relay -
 *   the account's daemon channel (./daemon-channel.js callViaDaemon)
 * @param {(args: string[], o: {input: string, onProgress: (answer: object) => void}) => {done: Promise<{code: number,
 *   stdout: string, stderr: string}>, cancel: (signal?: string) => void}} args.startCli
 * @param {(ownId: string) => boolean} args.isRunning
 * @param {(ownId: string) => boolean} [args.mayWork] - whether this engine holds the account's lease (leased mode)
 * @param {number} [args.leaseEveryMs] - (tests)
 * @param {number} [args.endMs] - (tests)
 * @param {number} [args.stopMs] - (tests)
 * @param {(line: string) => void} [args.log]
 */
export function createFleetMedia({
    relay,
    startCli,
    isRunning,
    mayWork = () => true,
    leaseEveryMs = LEASE_EVERY_MS,
    endMs = END_MS,
    stopMs = STOP_MS,
    log = () => {},
}) {
    /** account -> the child at work for it: `{id, action, first, done, cancel}` */
    const working = new Map();
    const releasing = new Map(); // account -> how many wait for it or work on it
    /** account -> what children read of it lately: request -> `{at, answer}`; dropped whenever something is changed */
    const read = new Map();
    const readers = new Map(); // account -> its children that read
    /** The clean-ups that were asked to stop, as `<ownId>/<id>`: only a person's start or ZIP goes on with them. */
    const halted = new Set();
    let timer = null;
    /** Whether a daemon has the account. A child at work holds the same lock, and no daemon runs beside it. */
    const daemonRuns = (ownId) => !working.has(ownId) && isRunning(ownId);

    /** Run a request in a child; its first answer. The child goes on with the work. */
    const child = (ownId, params) => {
        let said;
        const first = new Promise((resolve) => (said = resolve));
        const run = startCli(["--json", "--account", ownId, "db", "media-cleanup", "request"], {
            input: JSON.stringify(params),
            keep: KEEP_CHARS,
            onProgress: (answer) => said({ ok: true, ...answer }),
        });
        const done = run.done.then((r) => {
            const { reply, reason } = readCliReply(r);
            if (r.code === 0 && reply) return said({ ok: true, ...reply });
            said({ ok: false, error: reason, ...(reply ?? {}) });
        });
        const c = { ...run, first, done, over: false };
        void done.finally(() => (c.over = true));
        return c;
    };

    /** What a child reads; the same question asked meanwhile, or again within `freshMs`, gets the same answer. */
    const readOnce = (ownId, params, freshMs) => {
        const mine = read.get(ownId) ?? new Map();
        read.set(ownId, mine);
        const key = JSON.stringify(params);
        const had = mine.get(key);
        if (had && (had.at === null || Date.now() - had.at < freshMs)) return had.answer;
        const c = child(ownId, params);
        const entry = { at: null, answer: c.first };
        mine.set(key, entry);
        const reading = readers.get(ownId) ?? new Set();
        readers.set(ownId, reading.add(c));
        void c.done.finally(() => {
            reading.delete(c);
            if (!reading.size && readers.get(ownId) === reading) readers.delete(ownId);
        });
        const forget = () => {
            if (mine.get(key) === entry) mine.delete(key);
            if (!mine.size && read.get(ownId) === mine) read.delete(ownId);
        };
        void entry.answer.then((r) => {
            entry.at = Date.now();
            if (r.ok) setTimeout(forget, PART_FRESH_MS).unref?.();
            else forget();
        });
        return entry.answer;
    };

    /** End a child after the file it is at, the next process going on with its work; one that takes too long is killed. */
    const end = async (c, signal = "SIGTERM") => {
        c.cancel(signal);
        await Promise.race([c.done, wait(endMs)]);
        if (c.over) return;
        c.cancel("SIGKILL");
        await Promise.race([c.done, wait(endMs)]);
    };

    /** End a child as soon as this engine may no longer work on its account; another engine goes on. */
    const watchLease = (ownId, c) => {
        const looks = setInterval(() => {
            if (mayWork(ownId)) return;
            clearInterval(looks);
            log(`[fleet] media ${c.action} of ${ownId} ends: this engine holds no lease of the account`);
            void end(c);
        }, leaseEveryMs);
        looks.unref?.();
        void c.done.finally(() => clearInterval(looks));
    };

    /** One request, wherever the account's data is open: `{ok, ...}`, null when nobody answered. */
    async function ask(ownId, params, freshMs = FRESH_MS) {
        const live = await relay(ownId, MEDIA_CLEANUP_ROUTE, params, { timeoutMs: ANSWER_MS });
        if (live?.tooOld)
            return {
                ok: false,
                status: 409,
                code: "DAEMON_TOO_OLD",
                error: "the account's daemon is too old: restart it",
            };
        if (live) return live.unanswered ? null : live;
        if (daemonRuns(ownId)) return null;
        const same = (c) => c?.id === (params.id ?? null) && c.action === params.action;
        if (READS.includes(params.action) && !params.measure) {
            // It is about to start, or being removed: nothing opens its database now.
            if (releasing.has(ownId)) return null;
            const r = await readOnce(ownId, params, freshMs);
            return !r.ok && releasing.has(ownId) ? null : r;
        }
        let at = working.get(ownId);
        if (params.action === "stop" && at?.id === params.id && at.action !== "stop") {
            // Once: a second one would end it in the middle of a file.
            if (!at.stopping) at.cancel("SIGINT");
            at.stopping = true;
            await Promise.race([at.done, wait(stopMs)]);
            if (!at.over) return null;
            // One that had not begun yet wrote nothing down: the next child does.
            if (working.get(ownId) === at) working.delete(ownId);
            at = working.get(ownId);
        }
        if (at && !same(at)) {
            // One whose work is done still takes a moment to end.
            await Promise.race([at.done, wait(ENDING_MS)]);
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
        if (releasing.has(ownId) || !mayWork(ownId)) return null;
        const c = Object.assign(child(ownId, params), { id: params.id ?? null, action: params.action });
        working.set(ownId, c);
        read.delete(ownId);
        void c.done.finally(() => {
            read.delete(ownId);
            if (working.get(ownId) === c) working.delete(ownId);
        });
        void c.first.then(() => read.delete(ownId));
        watchLease(ownId, c);
        return c.first;
    }

    /** Go on with what a process that is gone left; a running account's daemon does that itself. */
    function goOn(ownId, cleanup) {
        if (working.has(ownId) || releasing.has(ownId) || isRunning(ownId)) return;
        const { id, state, run, zip } = cleanup;
        if (halted.has(`${ownId}/${id}`)) return;
        if (state === "running") void ask(ownId, { action: "start", id, what: run.what, by: run.by }).catch(() => {});
        else if (zip?.state === "building") void ask(ownId, { action: "zip", id, what: zip.what }).catch(() => {});
    }

    async function answer(ownId, params, freshMs) {
        const key = `${ownId}/${params.id}`;
        if (params.action === "stop") halted.add(key);
        else if (params.action === "start" || params.action === "zip") halted.delete(key);
        const r = await ask(ownId, params, freshMs);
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
        const body = { ...r };
        if (r.use && working.get(ownId)?.action === "use") body.use = { ...r.use, state: "measuring" };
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
            // A part's file is looked at each time; the record behind it need not be, for each range of it.
            const a = await answer(ownId, params, part === undefined ? FRESH_MS : PART_FRESH_MS);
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
        /**
         * End a child's work after the file it is at, so the account can start; its daemon goes on with it. It waits
         * for a bounded time ({@link END_MS}), whatever the child is doing.
         *
         * @param {string} ownId
         * @param {{hold?: boolean}} [o] - `hold`: nothing begins here until the function it resolves to is called, and
         *   children that only read end too (the account's folder goes)
         * @returns {Promise<() => void>}
         */
        async release(ownId, { hold = false } = {}) {
            const id = String(ownId);
            read.delete(id);
            const leave = () => {
                const n = releasing.get(id) - 1;
                if (n > 0) releasing.set(id, n);
                else releasing.delete(id);
            };
            // The start itself takes a moment.
            const free = () => void setTimeout(leave, 5000).unref?.();
            releasing.set(id, (releasing.get(id) ?? 0) + 1);
            try {
                const at = working.get(id);
                const reading = hold ? [...(readers.get(id) ?? [])] : [];
                await Promise.all([at && end(at), ...reading.map((c) => end(c, "SIGKILL"))]);
            } finally {
                if (!hold) free();
            }
            return free;
        },
        /** Delete an account's ZIPs (it was signed out). */
        revoke: (ownId) => rmSync(zipDir(ownId), { recursive: true, force: true }),
        /** Keep the ZIPs of stopped accounts to their time; a daemon sees to its own. */
        start(ownIds) {
            const sweep = () => {
                // What one account's folder does must not end the controller of them all.
                try {
                    for (const id of ownIds()) {
                        try {
                            if (!isRunning(id) && !working.has(id)) sweepZips(id);
                        } catch (e) {
                            log(`[fleet] the ZIPs of ${id} were not looked at: ${e.code ?? e.message}`);
                        }
                    }
                } catch (e) {
                    log(`[fleet] the ZIPs were not looked at: ${e.code ?? e.message}`);
                }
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
