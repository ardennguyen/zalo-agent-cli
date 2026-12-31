/**
 * The fleet controller (`zalo-agent fleet serve`): the account-lifecycle admin API for a whole host.
 *
 * A stopped account has no process and a new account has no server, so a per-account MCP server cannot host this.
 * The controller is one process per host. It holds **no account lock and no Zalo socket** (AGENTS.md section 13): it
 * starts and stops daemons (./fleet-supervisor.js: systemd units or spawned processes), relays to a running daemon's
 * loopback channel, and runs the CLI for a logout or a removal, so every guard those have still applies.
 *
 * Routes, under `/zalo/admin` and behind the admin credential (./admin-api.js; an agent's token is refused):
 *
 *     GET    /accounts                              every account: name, phone, state, presence, user, port, pid
 *     POST   /accounts/<ownId>/start|stop|restart   drive its unit or process; a stop holds (`held: true`): nothing
 *                                                   starts the account again on its own (a bot wake, the lease
 *                                                   reconciler, its unit after a reboot) until a start or restart
 *                                                   (./stop-hold.js)
 *     POST   /accounts/<ownId>/presence/wake|park   relayed to the daemon's channel (on-demand presence)
 *     POST   /accounts/<ownId>/presence/resume      relayed: take the account back after a yield (the user closed the
 *                                                   other session of this login; the admin's explicit confirmation)
 *     POST   /accounts/<ownId>/bots/wake            an event for one of the account's Zalo Bots waits at the edge: a
 *                                                   running daemon pulls now (200 {running: true, gate}); a stopped
 *                                                   one is started (202 {started: true}), unless it was kicked, held
 *                                                   stopped or its login is unhealthy (409 BOT_IDLE {reason}: the edge
 *                                                   keeps the event);
 *                                                   a running daemon whose account is open elsewhere pulls it too
 *                                                   (notice-only: stored and held, the chat told once)
 *     POST   /accounts/<ownId>/logout               guarded: 409 {confirmToken} first, then X-Confirm: <token>
 *     DELETE /accounts/<ownId>                      guarded the same way: stop, `account remove` (crypto-shred)
 *     ...    /accounts/<ownId>/jobs[...]            sync, attachment download and purge jobs (./fleet-jobs.js)
 *     GET    /accounts/<ownId>/usage[?media=days]   its storage, running or stopped, as its own `GET /usage` says it
 *                                                   (./fleet-usage.js; 409 DATA_LOCKED: stopped, and its data opens only
 *                                                   after a Zalo login);
 *                                                   `media=days` adds `mediaByDay` (./media-purge.js)
 *     ...    /accounts/<ownId>/export[...]          "export my data" while it is stopped (./fleet-export.js)
 *     GET    /host                                  the machine's CPU and memory, and each daemon's (./host-metrics.js)
 *     GET    /events                                SSE: `account_state`, `session_expiring`, `routing` and `bot` for
 *                                                   every account
 *     GET    /routes                                account id -> loopback port and path, for a host agent that
 *                                                   keeps the reverse proxy's routes (this process edits no proxy)
 *     *      /accounts/<ownId>/media-use, /media-cleanups…   its media by conversation, kind and age, and the deletion or
 *                                                   ZIP of a choice of it (./fleet-media.js)
 *     GET    /usage                                 storage of every account, summed per user and tenant (./admin-api.js
 *                                                   with ./storage-quota.js hostUsage)
 *     ...    /accounts/qr[...]                      the QR add flow (./fleet-qr.js)
 *     ...    /policy/..., /presence/always-on       the host-level policy (users, tenants, accounts)
 *     POST   /ai-sent                               `{msgIds}`: messages an AI sent through an account on another
 *                                                   host (the control plane relays them), told to every daemon here
 *
 * `account_state` comes from polling each daemon's channel every `pollMs` (5 s), plus `stopped` for an account with
 * no process; each change goes to the SSE clients and the admin webhook once. The same poll reads when each saved
 * login ends (`session` in the account list) and sends `session_expiring` once per threshold (./session-notice.js).
 * A daemon whose Companion Router is on reports where its routing events stand (`health.routing`, `{bootId, seq}`); when
 * that moves, the new events are read over the channel and published as `routing` events (ids only, never a text).
 * A daemon running Zalo Bots reports them (`health.bots`): each bot's change of state (running, idle and why, token
 * invalid, quota) is published once as a `bot` event, `{event: "bot", accountId, bot, state, previous, reason?, mode,
 * tokenState, quota?, at}` (never a token).
 *
 * A routing event `aiSent` (an AI's send through one account: its message ids, nothing else) is also told at once to
 * every other daemon on this host (`/routing` `aiSent`), so an AI's message is never another account's owner calling
 * and two AIs never answer each other on and on (src/mcp/ai-sends.js); the control plane relays it to the other hosts.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ACCOUNT_STATES, accountStateOfHealth } from "./account-state.js";
import { sessionExpiringEvent } from "./session-notice.js";

/** How long a guard's confirm token lives. */
export const CONFIRM_TTL_MS = 2 * 60_000;

/** What each guarded action ends, in the words the CLI's guard uses. */
export const GUARDED_EFFECTS = Object.freeze({
    logout:
        "Signs this device out of the account at Zalo (the phone stops listing it) and deletes its saved login here; " +
        "chat history stays. The next use needs a new QR login.",
    remove:
        "Stops the account's daemon, signs it out and removes it from this machine for good: its credentials, its " +
        "local database and media, its keys (crypto-shred), its port and its env file. The device is signed out at " +
        "Zalo first; the answer says so when Zalo did not confirm it.",
});

const ACCOUNT_ID = /^[1-9][0-9]{0,30}$/;

/** What an answer adds when Zalo did not confirm that the device is signed out. */
const NOT_CONFIRMED =
    "Zalo did not confirm that this device is signed out. If the phone still lists it (Settings, Account and " +
    "security, logged-in devices), remove it there.";

/**
 * What a child CLI run said: its one JSON value (null when there is none), and on a failure the reason to show.
 *
 * @param {{code: number, stdout?: string, stderr?: string}} r
 * @returns {{reply: object|null, reason: string}}
 */
export function readCliReply(r) {
    let reply = null;
    try {
        const v = JSON.parse(String(r.stdout ?? "").trim());
        if (v && typeof v === "object") reply = v;
    } catch {
        /* no JSON: the process ended on its own error */
    }
    const said = typeof reply?.error === "string" ? reply.error : "";
    const reason = (said || String(r.stderr ?? "").trim() || `the command ended with exit code ${r.code}`).slice(
        0,
        500,
    );
    return { reply, reason };
}

/**
 * Whether Zalo confirmed the sign-out: true (the saved login was refused afterwards), false (it still works), null
 * (not known: no session could be made, or the check failed).
 *
 * @param {object|null} remote - what `logout` and `account remove` print as `remote`
 * @returns {boolean|null}
 */
export function signedOutOf(remote) {
    if (remote?.login === "revoked") return true;
    return remote?.login === "still-valid" ? false : null;
}

/**
 * @param {object} args
 * @param {{kind: string, start: Function, stop: Function, restart: Function, status: Function}} args.driver
 * @param {() => Array<{ownId: string}>} args.listAccounts
 * @param {(ownId: string) => Promise<{running: boolean, pid?: number|null, health: object|null, kicked?: boolean,
 *   revoked?: boolean, locked?: boolean, clientCheck?: boolean}>} args.probe
 * @param {(ownId: string, path: string, params: object) => Promise<object|null>} args.relay - the daemon channel
 * @param {(args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} args.runCli
 * @param {(ownId: string) => boolean} [args.takeBack] - forget an account's kick before a start or restart (the
 *   take-back), true when there was one
 * @param {(ownId: string) => {name?: string|null, phone?: string|null, port?: number|null, userId?: string|null, presence?: string|null}} [args.describe]
 * @param {(ownId: string) => Promise<void>|void} [args.forget] - drop a removed account from the port table, its env
 *   file and its user
 * @param {(ownId: string) => string[]} [args.leftOf] - what this host still holds of an account, by name
 *   (`registration`, `credentials`, `data`, `port`, `env-file`, `user`); empty when nothing is left
 * @param {{handle: (req: object, res: object, ctx: object) => boolean|Promise<boolean>}|null} [args.qr] - WP8
 * @param {(() => object)|null} [args.routes] - `GET /routes`: the account routes a host agent applies
 * @param {{handle: Function, stopAll: Function}|null} [args.jobs] - the account jobs (./fleet-jobs.js); null: 501
 * @param {((ownId: string, o: {mediaDays: boolean}) => Promise<object>)|null} [args.usageOf] - one account's storage,
 *   read without a Zalo session; null: 501
 * @param {{handle: Function, release: Function, revoke: Function}|null} [args.media] - the media use and clean-ups of an
 *   account, running or stopped (./fleet-media.js); null: 501
 * @param {{handle: Function, revoke: Function}|null} [args.exports] - exports of stopped accounts (./fleet-export.js);
 *   null: 501
 * @param {{snapshot: Function}|null} [args.host] - host health (./host-metrics.js); null: 501
 * @param {(ownId: string) => ({expiresAt: string, daysLeft: number, expired: boolean}|null)} [args.session] - when the
 *   account's saved login ends, read from its saved cookie jar (a running daemon's own reading wins)
 * @param {{due: (ownId: string, expiry: object|null) => boolean}|null} [args.sessionNotices] - which thresholds were
 *   sent (./session-notice.js createSessionNotices); null sends no `session_expiring`
 * @param {{hold: (ownId: string, via: string) => object, release: (ownId: string) => boolean,
 *   held: (ownId: string) => object|null}|null} [args.stopHold] - an explicit stop held until an explicit start
 *   (./stop-hold.js); null: a stop does not hold
 * @param {{holds: (ownId: string) => boolean}|null} [args.lease] - leased mode (./fleet-lease.js createLeaseReconciler):
 *   a start, a restart or a job is refused (409 LEASE_NOT_HELD) for an account this engine holds no lease of
 * @param {(event: object) => void} [args.webhook] - the admin webhook
 * @param {(line: string) => void} [args.log]
 * @param {() => number} [args.now]
 * @param {number} [args.pollMs]
 * @returns {object}
 */
export function createFleetController({
    driver,
    listAccounts,
    probe,
    relay,
    runCli,
    takeBack = () => false,
    describe = () => ({}),
    forget = () => {},
    leftOf = () => [],
    qr = null,
    routes = null,
    jobs = null,
    usageOf = null,
    exports = null,
    media = null,
    host = null,
    session = () => null,
    sessionNotices = null,
    stopHold = null,
    lease = null,
    webhook = () => {},
    log = () => {},
    now = Date.now,
    pollMs = 5000,
}) {
    const states = new Map(); // ownId -> {state, at, pid}
    const sessions = new Map(); // ownId -> {expiresAt, daysLeft, expired}
    const routingHeads = new Map(); // ownId -> {bootId, seq}: the routing events already published
    const botKeys = new Map(); // `${ownId}\n${bot}` -> the last published state key
    const clients = new Set();
    const usageReads = new Map(); // `${ownId} ${mediaDays}` -> the read that runs
    const confirms = new Map(); // token -> {action, ownId, expiresAt}
    let timer = null;
    let polling = null;

    const send = (res, code, body, headers = {}) => {
        res.status(code)
            .set({ "Cache-Control": "no-store", ...headers })
            .json(body);
    };

    function publish(event, { toWebhook = true } = {}) {
        const line = `event: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`;
        for (const c of clients) {
            try {
                c.write(line);
            } catch {
                clients.delete(c);
            }
        }
        if (!toWebhook) return;
        try {
            webhook(event);
        } catch (e) {
            log(`[fleet] the admin webhook failed: ${e.message}`);
        }
    }

    function noteState(ownId, state, detail = {}) {
        if (!ACCOUNT_STATES.includes(state)) return;
        const prev = states.get(ownId);
        if (prev?.state === state) return;
        const at = now();
        states.set(ownId, { state, at, pid: detail.pid ?? prev?.pid ?? null });
        publish({
            event: "account_state",
            accountId: ownId,
            state,
            previous: prev?.state ?? null,
            at: new Date(at).toISOString(),
            detail: { source: "controller", ...detail },
        });
    }

    /** Keep an account's session end for the list, and publish `session_expiring` when a threshold is crossed. */
    function noteSession(ownId, expiry) {
        if (expiry?.expiresAt) sessions.set(ownId, expiry);
        else sessions.delete(ownId);
        if (expiry?.expiresAt && sessionNotices?.due(ownId, expiry))
            publish(sessionExpiringEvent(ownId, expiry, now()));
    }

    /** Publish a daemon's new routing events (it said where they stand; nothing is read while that stays put). */
    async function noteRouting(ownId, head) {
        if (!head?.bootId || !Number.isInteger(head.seq)) return;
        const seen = routingHeads.get(ownId);
        if (seen && seen.bootId === head.bootId && seen.seq >= head.seq) return;
        const since = seen && seen.bootId === head.bootId ? seen.seq : 0;
        const r = await relay(ownId, "/routing", { action: "events", bootId: head.bootId, since });
        if (!r?.ok || !Array.isArray(r.events)) return;
        for (const e of r.events) {
            publish({ ...e, event: "routing", accountId: ownId }, { toWebhook: false });
            if (e?.kind === "aiSent") void shareAiSent(e.msgIds, ownId);
        }
        routingHeads.set(ownId, { bootId: r.bootId, seq: Number.isInteger(r.seq) ? r.seq : head.seq });
    }

    /**
     * Tell every account's daemon on this host but `from` of an AI's sends (message ids only). Returns how many took
     * them; a daemon that is not running is skipped.
     */
    async function shareAiSent(msgIds, from = null) {
        const list = (Array.isArray(msgIds) ? msgIds : [])
            .filter((x) => typeof x === "string" && x !== "" && x.length <= 64)
            .slice(0, 100);
        if (!list.length) return 0;
        const targets = listAccounts().filter(({ ownId }) => !from || String(ownId) !== String(from));
        const took = await Promise.all(
            targets.map(async ({ ownId }) => {
                try {
                    const r = await relay(ownId, "/routing", { action: "aiSent", msgIds: list });
                    return Boolean(r?.ok);
                } catch {
                    return false;
                }
            }),
        );
        return took.filter(Boolean).length;
    }

    /** Publish a `bot` event for each of a daemon's bots whose state changed since the last look. */
    function noteBots(ownId, bots, at = now()) {
        if (!bots || !Array.isArray(bots.bots)) return;
        for (const b of bots.bots) {
            if (!b?.bot) continue;
            const key = [b.state, b.reason ?? "", b.tokenState ?? "", b.quota?.state ?? ""].join("|");
            const k = `${ownId}\n${b.bot}`;
            const prev = botKeys.get(k);
            if (prev === key) continue;
            botKeys.set(k, key);
            publish({
                event: "bot",
                accountId: ownId,
                bot: b.bot,
                state: b.state,
                previous: prev ? prev.split("|")[0] : null,
                ...(b.reason ? { reason: b.reason } : {}),
                mode: b.mode ?? null,
                tokenState: b.tokenState ?? null,
                ...(b.quota ? { quota: b.quota } : {}),
                at: new Date(at).toISOString(),
            });
        }
    }

    /** Ask every account where it stands; each change is published once. */
    async function poll() {
        if (polling) return polling;
        polling = (async () => {
            for (const { ownId } of listAccounts()) {
                try {
                    const p = await probe(ownId);
                    // A daemon that is not running says how it ended through the markers it left: a kick, a refused
                    // saved login (exit 4, `signed_out`: the account is added again by QR), Zalo locking the account
                    // (`locked`), a sign-in refused by Zalo's check (`client_check_required`); else it was stopped.
                    const state = p.running
                        ? accountStateOfHealth(p.health)
                        : p.kicked
                          ? "kicked"
                          : p.locked
                            ? "locked"
                            : p.clientCheck
                              ? "client_check_required"
                              : p.revoked
                                ? "signed_out"
                                : "stopped";
                    noteState(ownId, state, {
                        pid: p.pid ?? null,
                        ...(p.health?.presence ? { presence: p.health.presence.mode } : {}),
                    });
                    noteSession(ownId, p.health?.session ?? session(ownId));
                    await noteRouting(ownId, p.health?.routing ?? null);
                    noteBots(ownId, p.health?.bots ?? null);
                } catch (e) {
                    log(`[fleet] ${ownId}: ${e.message}`);
                }
            }
        })().finally(() => {
            polling = null;
        });
        return polling;
    }

    /** A guarded action: the first call names what it does and hands a single-use token; the second runs it. */
    function guard(req, res, action, ownId) {
        const given = String(req.headers?.["x-confirm"] ?? "");
        for (const [t, c] of confirms) if (c.expiresAt <= now()) confirms.delete(t);
        if (!given) {
            const token = randomBytes(18).toString("base64url");
            const expiresAt = now() + CONFIRM_TTL_MS;
            confirms.set(token, { action, ownId, expiresAt });
            send(res, 409, {
                code: "CONFIRMATION_REQUIRED",
                confirmationRequired: true,
                action,
                accountId: ownId,
                effect: GUARDED_EFFECTS[action],
                confirmToken: token,
                expiresAt: new Date(expiresAt).toISOString(),
            });
            return false;
        }
        let match = null;
        for (const [t, c] of confirms) {
            const a = Buffer.from(t);
            const b = Buffer.from(given);
            if (a.length === b.length && timingSafeEqual(a, b)) match = [t, c];
        }
        if (!match || match[1].action !== action || match[1].ownId !== ownId || match[1].expiresAt <= now()) {
            send(res, 409, {
                error: "the confirm token is not valid for this action (expired, used or another one)",
                code: "CONFIRM_TOKEN_INVALID",
            });
            return false;
        }
        confirms.delete(match[0]);
        return true;
    }

    const known = (ownId) => listAccounts().some((a) => a.ownId === ownId);

    /** Leased mode: answer 409 LEASE_NOT_HELD (and true) when this engine holds no lease of the account. */
    function refuseUnleased(res, ownId) {
        if (!lease || lease.holds(ownId)) return false;
        send(res, 409, {
            error: `this engine holds no pool lease of account ${ownId}: another engine may run it`,
            code: "LEASE_NOT_HELD",
            accountId: ownId,
        });
        return true;
    }

    /** The account's stop hold, or null (none, or no hold store). */
    function heldOf(ownId) {
        try {
            return stopHold?.held(ownId) ?? null;
        } catch {
            return null;
        }
    }

    /** Whether the account's daemon runs now, by its lock or by its supervisor. */
    async function isRunning(ownId) {
        try {
            if ((await probe(ownId))?.running) return true;
        } catch {
            /* the supervisor is asked below */
        }
        try {
            return Boolean((await driver.status(ownId))?.running);
        } catch {
            return false;
        }
    }

    /**
     * Stop an account for a logout or a removal. The stop is held meanwhile, so a bot wake or the lease reconciler
     * cannot start the daemon under the command; a hold that was there before is kept.
     *
     * @returns {Promise<{wasRunning: boolean, release: () => void}>}
     */
    async function stopFor(ownId, via) {
        const wasRunning = await isRunning(ownId);
        let ours = false;
        // Only a folder that is there can hold a stop: writing the hold would make a removed one again.
        if (stopHold && wasRunning && !heldOf(ownId)) {
            try {
                stopHold.hold(ownId, via);
                ours = true;
            } catch (e) {
                log(`[fleet] ${ownId}: the stop is not held (${e.message})`);
            }
        }
        await driver.stop(ownId);
        return {
            wasRunning,
            release: () => {
                if (!ours) return;
                try {
                    stopHold.release(ownId);
                } catch (e) {
                    log(`[fleet] ${ownId}: its stop hold is not released (${e.message})`);
                }
            },
        };
    }

    /**
     * After a failed logout or removal: bring back the daemon that was stopped for it.
     *
     * @returns {Promise<{running: boolean, daemon: string}>}
     */
    async function startAgain(ownId, wasRunning) {
        if (await isRunning(ownId)) return { running: true, daemon: "its daemon still runs" };
        if (!wasRunning) return { running: false, daemon: "its daemon was not running before" };
        if (lease && !lease.holds(ownId))
            return { running: false, daemon: "not started again: this engine holds no pool lease of the account" };
        try {
            const r = await driver.start(ownId);
            log(`[fleet] ${ownId}: started again after the failure: ${r.detail}`);
            return { running: r.ok === true, daemon: r.detail };
        } catch (e) {
            return { running: false, daemon: `not started again: ${e.message}` };
        }
    }

    async function accountsView() {
        const out = [];
        for (const { ownId } of listAccounts()) {
            const s = states.get(ownId);
            const sess = sessions.get(ownId);
            out.push({
                accountId: ownId,
                state: s?.state ?? null,
                since: s ? new Date(s.at).toISOString() : null,
                pid: s?.pid ?? null,
                held: Boolean(heldOf(ownId)),
                session: sess ? { expiresAt: sess.expiresAt, daysLeft: sess.daysLeft, expired: sess.expired } : null,
                ...describe(ownId),
            });
        }
        return out;
    }

    /** `GET /accounts/<ownId>/usage`: callers that ask while a read runs share it. */
    async function serveUsage(ownId, req, res) {
        if (req.method !== "GET") return send(res, 405, { error: "GET only", code: "METHOD_NOT_ALLOWED" });
        const media = req.query?.media;
        if (media !== undefined && media !== "days")
            return send(res, 400, { error: "media is days, or left out", code: "INVALID" });
        const mediaDays = media === "days";
        const key = `${ownId} ${mediaDays}`;
        let read = usageReads.get(key);
        if (!read) {
            read = Promise.resolve()
                .then(() => usageOf(ownId, { mediaDays }))
                .finally(() => usageReads.delete(key));
            usageReads.set(key, read);
        }
        try {
            send(res, 200, { accounts: [await read] });
        } catch (e) {
            log(`[fleet] usage ${ownId}: ${e.message}`);
            if (e.status && e.code) return send(res, e.status, { error: e.message, code: e.code });
            send(res, 502, {
                error: "the account's storage could not be read",
                code: "USAGE_FAILED",
                detail: e.message,
            });
        }
    }

    /**
     * Serve a route under `/zalo/admin` (already authorized). Returns false for a path that is not the controller's.
     *
     * @param {object} req
     * @param {object} res
     * @param {{who: string, ip: string, path: string}} ctx
     * @returns {Promise<boolean>}
     */
    async function handle(req, res, ctx) {
        /** What a request holds until it is over, whichever way it ends. */
        const held = [];
        try {
            return await serve(req, res, ctx, (free) => free && held.push(free));
        } finally {
            for (const free of held) free();
        }
    }

    async function serve(req, res, ctx, holds) {
        const path = ctx.path;
        if (qr && (path === "/accounts/qr" || path.startsWith("/accounts/qr/"))) return qr.handle(req, res, ctx);
        const getOnly = () => (send(res, 405, { error: "GET only", code: "METHOD_NOT_ALLOWED" }), true);
        if (path === "/routes") {
            if (req.method !== "GET") return getOnly();
            if (!routes) return (send(res, 501, { error: "no account routes here", code: "NOT_SUPPORTED" }), true);
            send(res, 200, routes());
            return true;
        }
        if (path === "/host") {
            if (req.method !== "GET") return getOnly();
            if (!host) return (send(res, 501, { error: "no host metrics here", code: "NOT_SUPPORTED" }), true);
            // The controller itself, then every account's daemon (its pid from the last poll; null when stopped).
            const procs = [
                { name: "controller", pid: process.pid },
                ...listAccounts().map(({ ownId }) => ({ name: ownId, pid: states.get(ownId)?.pid ?? null })),
            ];
            send(res, 200, host.snapshot(procs));
            return true;
        }
        if (path === "/events") {
            if (req.method !== "GET") return getOnly();
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-store",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
            });
            res.write(`event: snapshot\ndata: ${JSON.stringify({ accounts: await accountsView() })}\n\n`);
            clients.add(res);
            req.on("close", () => clients.delete(res));
            return true;
        }
        if (path === "/ai-sent") {
            if (req.method !== "POST")
                return (send(res, 405, { error: "POST only", code: "METHOD_NOT_ALLOWED" }), true);
            const msgIds = req.body?.msgIds;
            if (!Array.isArray(msgIds) || !msgIds.length || msgIds.length > 100)
                return (send(res, 400, { error: "msgIds is a list of 1 to 100 ids", code: "INVALID" }), true);
            send(res, 200, { delivered: await shareAiSent(msgIds) });
            return true;
        }
        if (path === "/accounts") {
            if (req.method !== "GET") return getOnly();
            send(res, 200, { supervisor: driver.kind, accounts: await accountsView() });
            return true;
        }
        const jm = /^\/accounts\/([^/]+)(\/(jobs|export|media-use|media-cleanups)(?:\/.*)?|\/usage)$/.exec(path);
        if (jm) {
            const id = decodeURIComponent(jm[1]);
            if (!ACCOUNT_ID.test(id))
                return (send(res, 400, { error: "not an account id", code: "INVALID_ACCOUNT_ID" }), true);
            if (!known(id))
                return (
                    send(res, 404, {
                        error: `account ${id} is not registered on this host`,
                        code: "ACCOUNT_NOT_FOUND",
                    }),
                    true
                );
            if (jm[2] === "/usage") {
                if (!usageOf) return (send(res, 501, { error: "no account usage here", code: "NOT_SUPPORTED" }), true);
                if (!refuseUnleased(res, id)) await serveUsage(id, req, res);
                return true;
            }
            if (jm[3].startsWith("media-")) {
                if (!media) return (send(res, 501, { error: "no media use here", code: "NOT_SUPPORTED" }), true);
                if (!refuseUnleased(res, id)) await media.handle(id, jm[2], req, res, ctx);
                return true;
            }
            if (jm[3] === "export") {
                if (!exports) return (send(res, 501, { error: "no exports here", code: "NOT_SUPPORTED" }), true);
                if (!refuseUnleased(res, id)) await exports.handle(id, jm[2], req, res, ctx);
                return true;
            }
            if (!jobs) return (send(res, 501, { error: "no account jobs here", code: "NOT_SUPPORTED" }), true);
            if (req.method !== "GET" && refuseUnleased(res, id)) return true;
            if (jobs.handle(id, jm[2], req, res, ctx)) return true;
            send(res, 404, { error: "not found", code: "NOT_FOUND" });
            return true;
        }
        const m =
            /^\/accounts\/([^/]+)(?:\/(start|stop|restart|logout|presence\/wake|presence\/park|presence\/resume|bots\/wake))?$/.exec(
                path,
            );
        if (!m) return false;
        const ownId = decodeURIComponent(m[1]);
        if (!ACCOUNT_ID.test(ownId))
            return (send(res, 400, { error: "not an account id", code: "INVALID_ACCOUNT_ID" }), true);
        const action = m[2] ?? null;
        // A removal that stopped halfway can leave a port or an env file of an account no longer registered: the
        // same call finishes it.
        const halfRemoved = !action && req.method === "DELETE" && !known(ownId) && leftOf(ownId).length > 0;
        if (!known(ownId) && !halfRemoved)
            return (
                send(res, 404, {
                    error: `account ${ownId} is not registered on this host`,
                    code: "ACCOUNT_NOT_FOUND",
                }),
                true
            );
        if (!action) {
            if (req.method !== "DELETE")
                return (send(res, 405, { error: "DELETE only", code: "METHOD_NOT_ALLOWED" }), true);
            if (!guard(req, res, "remove", ownId)) return true;
            log(`[fleet] remove ${ownId} (${ctx.who} ${ctx.ip})`);
            const stopped = await stopFor(ownId, "admin-remove");
            holds(await media?.release(ownId, { hold: true }));
            exports?.revoke(ownId, "the account is removed");
            let signedOut = null;
            const failed = async (detail, { begun }) => {
                if (!begun) stopped.release();
                const left = leftOf(ownId);
                // A daemon is started again only for an account that is still whole: over a half-deleted folder it
                // would make new files, and a signed-out login is refused.
                const daemon = begun
                    ? { running: await isRunning(ownId), daemon: "not started again: the removal had begun" }
                    : await startAgain(ownId, stopped.wasRunning);
                log(`[fleet] remove ${ownId} failed: ${detail}`);
                send(res, 500, {
                    error: begun
                        ? "the account is only partly removed: send the same request again to finish it"
                        : "account remove failed: nothing was removed",
                    code: "REMOVE_FAILED",
                    accountId: ownId,
                    detail,
                    partlyRemoved: begun,
                    signedOut,
                    left,
                    ...daemon,
                });
                return true;
            };
            if (!halfRemoved) {
                // `--account` makes it the account the command signs out at Zalo, whichever one is active here.
                const before = leftOf(ownId);
                const r = await runCli(["--json", "--account", ownId, "account", "remove", ownId, "--yes"]);
                const { reply, reason } = readCliReply(r);
                signedOut = signedOutOf(reply?.remote);
                if (r.code !== 0) {
                    const left = leftOf(ownId);
                    const gone = before.some((x) => !left.includes(x));
                    return failed(reason, { begun: reply?.partlyRemoved === true || gone });
                }
            }
            try {
                await forget(ownId);
            } catch (e) {
                return failed(e.message, { begun: true });
            }
            const left = leftOf(ownId);
            if (left.length) return failed(`still on this host: ${left.join(", ")}`, { begun: true });
            states.delete(ownId);
            sessions.delete(ownId);
            publish({
                event: "account_state",
                accountId: ownId,
                state: "stopped",
                previous: null,
                at: new Date(now()).toISOString(),
                detail: { source: "controller", removed: true },
            });
            send(res, 200, {
                removed: true,
                accountId: ownId,
                signedOut,
                ...(signedOut === true ? {} : { note: NOT_CONFIRMED }),
            });
            return true;
        }
        if (req.method !== "POST") return (send(res, 405, { error: "POST only", code: "METHOD_NOT_ALLOWED" }), true);
        if (action === "start" || action === "stop" || action === "restart") {
            if (action !== "stop" && refuseUnleased(res, ownId)) return true;
            // An explicit stop holds before the unit is stopped, so a bot wake or the lease reconciler racing it cannot
            // start the account again; an explicit start or restart releases it first. A hold that cannot be written
            // fails the stop: a stop that does not hold would be undone within a minute.
            let held = null;
            let released = false;
            if (action === "stop" && stopHold) {
                try {
                    held = stopHold.hold(ownId, "admin-api");
                } catch (e) {
                    send(res, 500, {
                        error: `the stop could not be held (${e.message}): the account was not stopped`,
                        code: "STOP_HOLD_FAILED",
                        accountId: ownId,
                    });
                    return true;
                }
            } else if (action !== "stop" && stopHold) {
                try {
                    released = stopHold.release(ownId) === true;
                } catch (e) {
                    send(res, 500, {
                        error: `the stop hold could not be released (${e.message}): the account stays stopped`,
                        code: "STOP_HOLD_FAILED",
                        accountId: ownId,
                    });
                    return true;
                }
            }
            // A start or restart takes a kicked account back: its kick is forgotten, so the daemon logs in again (a
            // daemon started without that stays off Zalo, owner 2026-12-09).
            const hadKick = action !== "stop" && takeBack(ownId) === true;
            const before = hadKick ? "kicked" : (states.get(ownId)?.state ?? null);
            // A kicked daemon may still run, up for its Zalo Bots only: a start then is a restart, so the takeover
            // works as it did when a kick always ended the daemon.
            const stillUp =
                action === "start" &&
                before === "kicked" &&
                Boolean((await driver.status(ownId).catch(() => null))?.running);
            const r = await driver[stillUp ? "restart" : action](ownId);
            // A start after a kick takes the account back from the other session: a person's decision, logged.
            if (action !== "stop" && before === "kicked") log(`[fleet] ${action} ${ownId} after a kick (takeover)`);
            log(`[fleet] ${action} ${ownId}: ${r.detail} (${ctx.who} ${ctx.ip})`);
            if (released) log(`[fleet] ${action} ${ownId}: its stop hold is released`);
            if (action === "stop" && r.ok) noteState(ownId, "stopped", held ? { held: true } : {});
            send(res, r.ok ? 200 : 502, {
                accountId: ownId,
                action,
                ok: r.ok,
                detail: r.detail,
                takeover: before === "kicked" && action !== "stop",
                // Whether the account now stays stopped until POST /accounts/<ownId>/start (a failed stop still holds:
                // its daemon, once down, is not started again on its own).
                ...(action === "stop"
                    ? {
                          held: Boolean(held),
                          note: held
                              ? "Held stopped: nothing starts it again on its own (bot wake, lease, reboot) until " +
                                `POST /zalo/admin/accounts/${ownId}/start or restart.`
                              : "Not held: this controller keeps no stop hold, so the account can be started again " +
                                "on its own.",
                      }
                    : { released }),
            });
            return true;
        }
        if (action === "presence/wake" || action === "presence/park" || action === "presence/resume") {
            if (action === "presence/resume") log(`[fleet] presence resume ${ownId} (${ctx.who} ${ctx.ip})`);
            const r = await relay(ownId, "/presence", { action: action.slice(9) });
            if (!r)
                return (send(res, 409, { error: "no daemon runs for this account", code: "DAEMON_NOT_RUNNING" }), true);
            if (!r.ok) return (send(res, 409, { error: r.error, code: r.code ?? "PRESENCE_REFUSED" }), true);
            send(res, 200, r);
            return true;
        }
        if (action === "bots/wake") {
            // The edge got an event for one of this account's bots. A running daemon pulls it now; one that is not
            // running is started (its bots run once its login is healthy), never one another session kicked out.
            const r = await relay(ownId, "/bots", { action: "nudge" });
            if (r?.ok) {
                // The account open elsewhere: the bots still receive (notice-only), so the event is pulled now.
                if (r.gate && r.gate.open === false && r.gate.noticeOnly !== true)
                    return (
                        send(res, 409, {
                            error: `the account's bots are idle (${r.gate.reason}): the event stays queued`,
                            code: "BOT_IDLE",
                            reason: r.gate.reason,
                        }),
                        true
                    );
                // A daemon without a bot worker to nudge answers 200 too: said, since nothing pulls the event then.
                if (r.nudged !== true) log(`[fleet] bots wake ${ownId}: the daemon has no bot worker to nudge`);
                send(res, 200, { accountId: ownId, running: true, nudged: r.nudged === true, gate: r.gate ?? null });
                return true;
            }
            if (r)
                return (
                    send(res, 409, {
                        error: `the account's daemon runs no bot: ${r.error ?? "no bots block"}`,
                        code: "BOTS_NOT_RUNNING",
                    }),
                    true
                );
            // Stopped on purpose: only an explicit start brings it back, never a bot event.
            if (heldOf(ownId))
                return (
                    send(res, 409, {
                        error: "the account was stopped on purpose: a bot event does not start it (POST .../start does)",
                        code: "BOT_IDLE",
                        reason: "stopped",
                    }),
                    true
                );
            const st = states.get(ownId)?.state ?? null;
            if (st === "kicked" || (await probe(ownId).catch(() => ({})))?.kicked)
                return (
                    send(res, 409, {
                        error: "another session took this account: a bot event does not take it back",
                        code: "BOT_IDLE",
                        reason: "kicked",
                    }),
                    true
                );
            if (refuseUnleased(res, ownId)) return true;
            const started = await driver.start(ownId);
            log(`[fleet] bots wake ${ownId}: start ${started.detail} (${ctx.who} ${ctx.ip})`);
            send(res, started.ok ? 202 : 502, { accountId: ownId, started: started.ok, detail: started.detail });
            return true;
        }
        if (action === "logout") {
            if (!guard(req, res, "logout", ownId)) return true;
            log(`[fleet] logout ${ownId} (${ctx.who} ${ctx.ip})`);
            const stopped = await stopFor(ownId, "admin-logout");
            holds(await media?.release(ownId, { hold: true }));
            media?.revoke(ownId);
            exports?.revoke(ownId, "the account is signed out");
            const r = await runCli(["--json", "--account", ownId, "logout", "--yes"]);
            const { reply, reason } = readCliReply(r);
            stopped.release();
            const signedOut = signedOutOf(reply?.remote);
            if (r.code !== 0) {
                log(`[fleet] logout ${ownId} failed: ${reason}`);
                send(res, 500, {
                    error: "logout failed",
                    code: "LOGOUT_FAILED",
                    accountId: ownId,
                    detail: reason,
                    signedOut,
                    ...(await startAgain(ownId, stopped.wasRunning)),
                });
                return true;
            }
            noteState(ownId, "login_needed", { reason: "logout" });
            send(res, 200, {
                loggedOut: true,
                accountId: ownId,
                signedOut,
                ...(signedOut === true ? {} : { note: NOT_CONFIRMED }),
            });
            return true;
        }
        return false;
    }

    return {
        handle,
        poll,
        noteState,
        publish,
        /** Start polling every account's state. */
        start() {
            if (timer) return;
            void poll();
            timer = setInterval(() => void poll(), pollMs);
            timer.unref?.();
        },
        stop() {
            if (timer) clearInterval(timer);
            timer = null;
            jobs?.stopAll();
            media?.stop();
            for (const c of clients) {
                try {
                    c.end();
                } catch {
                    /* gone */
                }
            }
            clients.clear();
        },
        /** For tests and `/accounts`: the last state seen per account. */
        states: () => Object.fromEntries([...states].map(([k, v]) => [k, v.state])),
        clients: () => clients.size,
    };
}
