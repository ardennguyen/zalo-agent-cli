/**
 * The bot worker's loops: what the bot channel's own process (./zbot-worker.js) runs for one account. No I/O of its
 * own beyond the Bot API client and the event stream it is given, so a test drives it with fakes.
 *
 * - **Poll mode**, one loop per bot: `deleteWebhook` once (getUpdates does not work while a webhook is set), then
 *   `getUpdates` with the bot's `pollTimeout` (at most 50 s), again and again; each update goes to `deliver` (the
 *   daemon stores and routes it) before the next call. **Zalo keeps no queue**: an event reaches only a poll open when
 *   it happens, and one between two polls is lost. So the next poll is opened at once after every reply (updates, 408
 *   "nothing", or the gateway's 504/502 at the end of a long wait), with no pause; only a real error (no answer, 401,
 *   403, another 5xx) waits, and briefly ({@link POLL_BACKOFF_MAX_MS}). Polling is for development and tests; webhook
 *   mode is the production one.
 * - **Webhook mode**: `setWebhook` once with the bot's URL and secret (Zalo's verification outcome is kept for the
 *   status); Zalo then posts to that edge, which queues the events, and one loop per account pulls them from the edge
 *   (`botEvents.url`, {@link createEventStream}) and acknowledges them once the daemon stored them. An event the
 *   daemon did not store is not acknowledged: it stays queued at the edge.
 * - **The login-health gate.** A bot belongs to a working Zalo login: while the account's login is broken, signed out,
 *   yielded to another session or kicked, every loop is idle (no `getUpdates`, no pull: the edge keeps the events) and
 *   the status says why; when the login is healthy again they resume. A result already in flight is still handed to
 *   the daemon (polled: Zalo gave it out once; pulled: it is left unacknowledged when the gate closed meanwhile).
 * - **The lease.** `deliver` answers `{leaseLost: true}` once the daemon's pool lease ended: the worker stops at once and
 *   nothing more is fetched (the daemon is on its way out, and another engine takes the account).
 * - **Back-off**: a poll loop's 1 s doubling to 5 s on a failure (every second away from an open poll can lose an
 *   event); the event stream's 1 s doubling to 60 s (the edge keeps the events). A 401 (token invalid or reset) stops
 *   that bot until its token changes.
 */
import { createHmac } from "node:crypto";
import { MAX_POLL_TIMEOUT } from "./api.js";

/** The back-off bounds. */
export const BACKOFF_MIN_MS = 1000;
export const BACKOFF_MAX_MS = 60_000;
/** A poll loop's back-off ceiling: short, since an event that arrives while no poll is open is lost. */
export const POLL_BACKOFF_MAX_MS = 5000;
/** How long one pull waits at the edge for events (seconds). */
export const STREAM_WAIT_SEC = 25;

/**
 * The account's event stream at the edge (webhook mode). One URL, two operations, each a signed JSON POST (the same
 * `Authorization: Bearer <secret>` and `X-Zalo-Signature: sha256=<hmac of the body>` as the account's own webhook):
 *
 *     {"op": "pull", "accountId", "after": "<event id>"|null, "waitSec": 25, "bots": ["shop"]}
 *         -> {"events": [{"id": "<event id>", "bot": "shop", "update": {event_name, message}}]}
 *     {"op": "ack", "accountId", "upTo": "<event id>"}  -> {"ok": true}
 *
 * @param {{url: string, secret: string|null, accountId: string, fetch?: typeof fetch}} o
 * @returns {{pull: (p: {after: string|null, waitSec: number, bots: string[]}) => Promise<object[]>,
 *   ack: (upTo: string) => Promise<void>}}
 */
export function createEventStream({ url, secret, accountId, fetch: fetchImpl = globalThis.fetch }) {
    const post = async (payload, waitMs) => {
        const body = JSON.stringify({ ...payload, accountId: String(accountId) });
        const headers = { "Content-Type": "application/json" };
        if (secret) {
            headers.Authorization = `Bearer ${secret}`;
            headers["X-Zalo-Signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
        }
        let res;
        try {
            res = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(waitMs) });
        } catch (e) {
            const why = e?.name === "TimeoutError" ? "timed out" : (e?.cause?.code ?? "unreachable");
            throw Object.assign(new Error(`the bot event stream: no answer (${why})`), { retryable: true });
        }
        if (!res.ok)
            throw Object.assign(new Error(`the bot event stream answered HTTP ${res.status}`), { status: res.status });
        try {
            return await res.json();
        } catch {
            throw new Error("the bot event stream answered without JSON");
        }
    };
    return {
        async pull({ after, waitSec, bots }) {
            const r = await post({ op: "pull", after: after ?? null, waitSec, bots }, (waitSec + 15) * 1000);
            return Array.isArray(r?.events) ? r.events : [];
        },
        async ack(upTo) {
            await post({ op: "ack", upTo }, 15_000);
        },
    };
}

/**
 * @param {object} deps
 * @param {(token: string) => object} deps.createClient - a Bot API client (./api.js createBotClient)
 * @param {(item: {slug: string, update: object, source: "poll"|"webhook", eventId?: string}) =>
 *   Promise<{stored: boolean, leaseLost?: boolean}>} deps.deliver - the daemon's ingest
 * @param {((cfg: {url: string, secret: string|null}) => ReturnType<typeof createEventStream>)|null} [deps.createStream]
 * @param {(status: object) => void} [deps.onStatus]
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {(ms: number, signal: AbortSignal) => Promise<void>} [deps.sleep]
 */
export function createBotWorker({
    createClient,
    deliver,
    createStream = null,
    onStatus = () => {},
    log = () => {},
    now = Date.now,
    sleep = (ms, signal) =>
        new Promise((resolve) => {
            if (signal?.aborted) return resolve();
            const t = setTimeout(done, ms);
            function done() {
                clearTimeout(t);
                signal?.removeEventListener("abort", done);
                resolve();
            }
            signal?.addEventListener("abort", done, { once: true });
        }),
}) {
    let gate = { open: false, reason: "starting", since: now() };
    let events = null; // {url, secret}
    let stopped = false;
    let leaseLost = false;
    const slots = new Map(); // slug -> slot
    let change = new AbortController(); // aborted (and replaced) on every change: wakes every waiting loop
    let changes = 0; // counts the changes, so a loop that was busy when one came does not then wait for the next
    const stream = {
        state: "off",
        since: now(),
        lastPullAt: null,
        error: null,
        cursor: null,
        running: false,
        answered: false, // a pull answered since the stream last left "pulling" (said once in the log)
    };

    const iso = (t) => (t ? new Date(t).toISOString() : null);
    function changed() {
        changes += 1;
        const c = change;
        change = new AbortController();
        c.abort();
    }
    /** Wait for a change, or return at once when one came since `seen` (the loop's turn began). */
    const waitChange = (seen) =>
        seen !== undefined && seen !== changes ? Promise.resolve() : sleep(24 * 3600_000, change.signal);
    const sleepOrChange = (ms) => sleep(ms, change.signal);

    function status() {
        return {
            gate: { open: gate.open, reason: gate.open ? null : gate.reason, since: iso(gate.since) },
            stream: events
                ? {
                      state: stream.state,
                      since: iso(stream.since),
                      lastPullAt: iso(stream.lastPullAt),
                      error: stream.error,
                  }
                : null,
            bots: [...slots.values()].map((s) => ({
                bot: s.slug,
                mode: s.cfg.mode,
                state: s.state,
                ...(s.reason ? { reason: s.reason } : {}),
                since: iso(s.since),
                lastEventAt: iso(s.lastEventAt),
                lastPollAt: iso(s.lastPollAt),
                tokenState: s.tokenInvalid === s.cfg.tokenKey ? "invalid" : "ok",
                ...(s.error ? { error: s.error } : {}),
                ...(s.webhook ? { webhook: s.webhook } : {}),
            })),
            leaseLost,
        };
    }
    const report = () => {
        try {
            onStatus(status());
        } catch {
            /* a status reader never stops the worker */
        }
    };
    function setState(slot, state, { reason = null, error = null } = {}) {
        if (slot.state === state && slot.reason === reason && slot.error === error) return;
        slot.state = state;
        slot.reason = reason;
        slot.error = error;
        slot.since = now();
        report();
    }
    function setStream(state, error = null) {
        if (stream.state === state && stream.error === error) return;
        // Said in the log: the event stream is the only way a webhook bot's messages reach the daemon, and a silent
        // "off" or a failing pull looked exactly like a quiet bot (3.7.3).
        // "pulling" is said once its first pull is answered (below), not before each pull.
        if (state !== "pulling" && (state !== stream.state || error !== stream.error))
            log(`[bots] event stream: ${state}${error ? ` (${error})` : ""}`);
        if (state !== "pulling") stream.answered = false;
        stream.state = state;
        stream.error = error;
        stream.since = now();
        report();
    }

    /** Put the bot's mode in place at Zalo: deleteWebhook for polling, setWebhook for webhook mode. */
    async function applyMode(slot) {
        const cfg = slot.cfg;
        const key = `${cfg.mode}|${cfg.webhookUrl ?? ""}|${cfg.secretKey ?? ""}|${cfg.tokenKey}`;
        if (slot.applied === key) return false;
        if (cfg.mode === "poll") {
            await slot.client.deleteWebhook();
            slot.webhook = null;
            log(`[bots] ${slot.slug}: polling (webhook removed at Zalo)`);
        } else {
            if (!cfg.webhookSecret)
                throw Object.assign(new Error("webhook mode needs the bot's webhook secret"), {
                    config: true,
                });
            const r = await slot.client.setWebhook({ url: cfg.webhookUrl, secretToken: cfg.webhookSecret });
            const v = r?.verification ?? {};
            slot.webhook = {
                url: cfg.webhookUrl,
                outcome: v.outcome ?? null,
                hint: v.hint ?? null,
                ok: v.ok === true,
                at: iso(now()),
            };
            log(`[bots] ${slot.slug}: webhook set (${slot.webhook.outcome ?? "no verification"})`);
        }
        slot.applied = key;
        return true;
    }

    async function deliverOne(item) {
        let r;
        try {
            r = await deliver(item);
        } catch (e) {
            log(`[bots] ${item.slug}: an update was not handed over (${e.message})`);
            return { stored: false };
        }
        if (r?.leaseLost) {
            leaseLost = true;
            stopAll("the pool lease ended");
        }
        return r ?? { stored: false };
    }

    async function botLoop(slot) {
        let backoff = 0;
        while (!slot.stopped && !stopped) {
            const seen = changes;
            const cfg = slot.cfg;
            if (!cfg.enabled) {
                setState(slot, "disabled");
                await waitChange(seen);
                continue;
            }
            if (!gate.open) {
                setState(slot, "idle", { reason: gate.reason });
                await waitChange(seen);
                continue;
            }
            if (slot.tokenInvalid === cfg.tokenKey) {
                setState(slot, "token_invalid", { error: slot.error });
                await waitChange(seen);
                continue;
            }
            try {
                const applied = await applyMode(slot);
                if (cfg.mode === "webhook") {
                    // The account's stream loop starts pulling for this bot.
                    if (applied) changed();
                    setState(slot, "webhook");
                    await waitChange(seen);
                    continue;
                }
                setState(slot, "polling");
                slot.lastPollAt = now();
                // Every reply (updates, none, the gateway's 504) loops straight back to the next poll: no pause.
                const updates = await slot.client.getUpdates({
                    timeout: Math.min(Number(cfg.pollTimeout) || 30, MAX_POLL_TIMEOUT),
                });
                if (slot.stopped || stopped) break;
                for (const update of updates) {
                    const r = await deliverOne({ slug: slot.slug, update, source: "poll" });
                    if (r.stored) slot.lastEventAt = now();
                    if (leaseLost) return;
                }
                backoff = 0;
            } catch (e) {
                if (slot.stopped || stopped) break;
                const msg = String(e?.message ?? e);
                if (e?.code === 401) {
                    slot.tokenInvalid = cfg.tokenKey;
                    setState(slot, "token_invalid", { error: msg });
                    log(`[bots] ${slot.slug}: ${msg}`);
                    continue;
                }
                if (e?.config) {
                    setState(slot, "error", { error: msg });
                    await waitChange(seen);
                    continue;
                }
                backoff = Math.min(Math.max(BACKOFF_MIN_MS, backoff * 2), POLL_BACKOFF_MAX_MS);
                setState(slot, "backoff", { error: msg });
                log(`[bots] ${slot.slug}: ${msg}; again in ${backoff / 1000}s`);
                await sleepOrChange(backoff);
            }
        }
    }

    /** The bots whose events come from the account's stream now. */
    const streamBots = () =>
        [...slots.values()].filter(
            (s) =>
                s.cfg.enabled &&
                s.cfg.mode === "webhook" &&
                s.applied?.startsWith("webhook|") &&
                s.tokenInvalid !== s.cfg.tokenKey,
        );

    async function streamLoop() {
        if (stream.running) return;
        stream.running = true;
        let backoff = 0;
        try {
            while (!stopped) {
                const seen = changes;
                const bots = streamBots();
                if (!events || !bots.length || !gate.open || !createStream) {
                    setStream(!events ? "off" : !gate.open ? "idle" : "waiting");
                    await waitChange(seen);
                    continue;
                }
                try {
                    setStream("pulling");
                    const s = createStream(events);
                    stream.lastPullAt = now();
                    const got = await s.pull({
                        after: stream.cursor,
                        waitSec: STREAM_WAIT_SEC,
                        bots: bots.map((b) => b.slug),
                    });
                    if (stopped) break;
                    // Said once a pull is answered (also after a back-off): the edge is reached and the bots' events flow.
                    if (!stream.answered) {
                        stream.answered = true;
                        log(
                            `[bots] event stream: pulling (the edge answers; bots ${bots.map((b) => b.slug).join(", ")})`,
                        );
                    }
                    // The login went unhealthy during the pull: leave the events queued at the edge.
                    if (!gate.open) {
                        if (got.length)
                            log(`[bots] event stream: ${got.length} event(s) left queued: bots idle (${gate.reason})`);
                        continue;
                    }
                    let upTo = null;
                    for (const e of got) {
                        const slot = slots.get(String(e?.bot ?? ""));
                        if (slot && slot.cfg.mode === "webhook" && slot.cfg.enabled) {
                            const r = await deliverOne({
                                slug: slot.slug,
                                update: e.update,
                                source: "webhook",
                                eventId: String(e.id),
                            });
                            if (leaseLost) return;
                            if (!r.stored) {
                                log(
                                    `[bots] event stream: an event of ${slot.slug} was not stored; it and the ${got.length - got.indexOf(e) - 1} after it stay queued at the edge`,
                                );
                                break;
                            }
                            slot.lastEventAt = now();
                        } else log(`[bots] an event for bot "${String(e?.bot).slice(0, 40)}", not run here: skipped`);
                        upTo = String(e.id);
                    }
                    if (upTo !== null) {
                        await s.ack(upTo);
                        stream.cursor = upTo;
                    }
                    // The status (lastEventAt, lastPullAt) reaches the daemon after every pull that brought events.
                    if (got.length) report();
                    backoff = 0;
                } catch (e) {
                    if (stopped) break;
                    backoff = Math.min(Math.max(BACKOFF_MIN_MS, backoff * 2), BACKOFF_MAX_MS);
                    setStream("backoff", String(e?.message ?? e));
                    log(`[bots] event stream: ${e.message}; again in ${backoff / 1000}s`);
                    await sleepOrChange(backoff);
                }
            }
        } finally {
            stream.running = false;
        }
    }

    function stopAll(why) {
        if (stopped) return;
        stopped = true;
        for (const s of slots.values()) s.stopped = true;
        log(`[bots] worker stopped: ${why}`);
        changed();
        report();
    }

    return {
        /**
         * The bots to run and how (each with its token: kept in this process only), and the event stream.
         *
         * @param {{bots: Array<{slug: string, token: string, tokenKey: string, mode: string, enabled: boolean,
         *   pollTimeout: number, webhookUrl?: string|null, webhookSecret?: string|null, secretKey?: string|null}>,
         *   events?: {url: string, secret: string|null}|null}} c
         */
        configure(c) {
            if (stopped) return;
            events = c.events?.url ? { url: c.events.url, secret: c.events.secret ?? null } : null;
            const want = new Map((c.bots ?? []).map((b) => [b.slug, b]));
            for (const [slug, slot] of slots) {
                if (!want.has(slug)) {
                    slot.stopped = true;
                    slots.delete(slug);
                }
            }
            for (const [slug, cfg] of want) {
                const slot = slots.get(slug);
                if (slot && slot.cfg.tokenKey === cfg.tokenKey) {
                    // A switch between poll and webhook is applied at Zalo by the loop's next turn.
                    slot.cfg = cfg;
                    continue;
                }
                if (slot) slot.stopped = true;
                const next = {
                    slug,
                    cfg,
                    client: createClient(cfg.token),
                    state: "starting",
                    reason: null,
                    error: null,
                    since: now(),
                    lastEventAt: slot?.lastEventAt ?? null,
                    lastPollAt: null,
                    applied: null,
                    tokenInvalid: null,
                    webhook: null,
                    stopped: false,
                };
                slots.set(slug, next);
                void botLoop(next);
            }
            changed();
            void streamLoop();
            report();
        },
        /**
         * The account's login health: open (connected, parked, connecting after a healthy state) or closed with a
         * reason (login_broken, signed_out, yielded, kicked, stopped, starting).
         *
         * @param {{open: boolean, reason?: string|null}} g
         */
        setGate(g) {
            const open = Boolean(g?.open);
            const reason = open ? null : String(g?.reason ?? "login_unhealthy");
            if (gate.open === open && gate.reason === reason) return;
            gate = { open, reason, since: now() };
            log(`[bots] ${open ? "the login is healthy: bots run" : `bots idle: ${reason}`}`);
            changed();
            report();
        },
        /** Wake the loops now (a webhook event is waiting at the edge). */
        nudge: () => changed(),
        status,
        stop: () => stopAll("stopped"),
    };
}
