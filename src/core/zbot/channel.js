/**
 * The bot channel of one account's daemon (`mcp start`): the account's Zalo Bots, beside its personal session.
 *
 * - **Only with a `bots` block** (./settings.js): without one nothing here starts and no path changes.
 * - **Its own process.** The receiving loops (getUpdates, or the edge's event stream in webhook mode) run in a child
 *   process forked from this daemon (./zbot-worker.js), which ends with it. The daemon keeps what must be one writer:
 *   the store, the agents' buffer, the routing and the webhook.
 * - **Tied to the account's login.** The account's state (src/core/account-state.js) is the gate: connected, parked
 *   (on-demand) or reconnecting after a healthy state, the bots run; with the login broken (`login_needed`), signed
 *   out, yielded to another session or kicked, they do nothing — no polling, no event pulled, no send — and the status
 *   says why, until the login is healthy again ({@link gateOfAccountState}).
 * - **Notice-only while the account is open elsewhere** (kicked, yielded to another session, signed out: owner,
 *   2026-12-09). The bots keep receiving: each update is stored as always and held for the agents, who get it, flagged
 *   `recovered`, once the account is back; no agent runs meanwhile. Each chat that writes is answered once per outage
 *   with `bots.kickedNotice.chat`, and the bot's owner chats get `bots.kickedNotice.owner` (`ownerSignedOut` when the
 *   account was signed out) when it starts and again after 30 minutes (`{account}`, `{since}` in
 *   `bots.kickedNotice.timeZone` filled in). The outage is kept with the bot state, so a restart neither
 *   repeats a notice nor loses a held message.
 * - **Ingest** ({@link createBotChannel} `handleUpdate`): the lease is checked, the update normalized (./ingest.js:
 *   `zb:<bot>:<chat>` threads, a `channel` block), deduplicated (in memory, then the store's insert-if-absent), stored
 *   with its conversation, its media fetched at once by the one downloader (Zalo's file URLs may not stay valid), the
 *   sender remembered as a contact, and the message handed to the agents with the bot's handler.
 * - **Sends** ({@link createBotChannel} `send`): `zalo_send_message` to a `zb:` thread. Refused while the gate is closed
 *   (BOT_IDLE), to a conversation nobody wrote to the bot from (BOT_NO_CONTACT), over the month's quota (BOT_QUOTA);
 *   paced per chat and per bot; Zalo's 401/422/423/429 mapped to BOT_TOKEN_INVALID, BOT_NOT_ALLOWED,
 *   BOT_CONTENT_REFUSED, BOT_QUOTA; a 403, 503 or no answer is tried again twice, then BOT_UNAVAILABLE. A sent message
 *   is stored (the Bot API keeps no history and sends no echo). Markdown is converted here as for the account's own
 *   messages (src/zalo/format/markdown.js) and sent as the plain text with its `text_styles`, never as `parse_mode`: so
 *   a mark in front of the text, the tags Zalo's own Markdown lacks and a split all work. The text is then measured and
 *   split as Zalo counts it (UTF-16 code units, 2000 a message), never inside a surrogate pair. A caption has no styles:
 *   styled words go out first as their own message.
 * - **Typing** ({@link createBotChannel} `typing`): zalo_conversation `typing` on a `zb:` thread, by `sendChatAction`;
 *   the same gate (BOT_IDLE), one try, not counted toward the quota.
 * - **Groups**: a group message's call is read without its leading "@<bot name>" (`bareText`, ./ingest.js
 *   withoutBotMention, by the bot's `name` setting); a group is named "<bot name> group N" until the account's own group
 *   seen with the same message names it ({@link createBotChannel} `notePersonalGroup`).
 * - **Follow-ups** (RTE-41): the agent that answered a person in a bot chat gets that person's next message that calls
 *   nobody within the bot's `followUpMinutes` (`botFollowUp` for the router; memory only, no content).
 */
import { fork } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { BotApiError, MAX_TEXT, createBotClient, redactBotToken } from "./api.js";
import { accountBots, markBotApplied, markBotTakenOver, publicAccountBot } from "./account-bots.js";
import { BOT_DEFAULTS, KICKED_NOTICE_DEFAULTS, checkKickedNotice, resolveBots } from "./settings.js";
import { botSentRow, createSeenIds, normalizeBotUpdate, parseBotThreadId, withoutBotMention } from "./ingest.js";
import { createBotState, createPacer } from "./send-state.js";
import { TAKEN_OVER_REASON } from "./worker.js";
import { supportContentFor } from "../log-privacy.js";
import { messageLineContent } from "../log-sink.js";
import { markdownToZalo } from "../../zalo/format/markdown.js";
import { clipStyles, withNumbers } from "../../zalo/format/split-message.js";

/** The account states the bots run in (the login is healthy, connected or parked). */
const HEALTHY = new Set(["connected", "idle"]);
/** The account states that stop the bots, and the reason each one shows. */
const UNHEALTHY = Object.freeze({
    login_needed: "login_broken",
    signed_out: "signed_out",
    locked: "locked",
    client_check_required: "client_check_required",
    yielded: "yielded",
    kicked: "kicked",
    stopped: "stopped",
});

/** The gate's reasons that mean the account is open elsewhere: the bots answer with notices only. */
export const NOTICE_ONLY_REASONS = Object.freeze(["kicked", "yielded", "signed_out"]);
/** When the owner is told again that the account is still open elsewhere. */
export const OWNER_NOTICE_AGAIN_MS = 30 * 60_000;

/**
 * A time as the notices say it: HH:mm dd/MM in the given IANA time zone (Vietnam's unless given).
 *
 * @param {number} ms
 * @param {string} [timeZone]
 * @returns {string}
 */
export function noticeTime(ms, timeZone = KICKED_NOTICE_DEFAULTS.timeZone) {
    const p = Object.fromEntries(
        new Intl.DateTimeFormat("en-GB", {
            timeZone: timeZone || KICKED_NOTICE_DEFAULTS.timeZone,
            hour: "2-digit",
            minute: "2-digit",
            day: "2-digit",
            month: "2-digit",
            hourCycle: "h23",
        })
            .formatToParts(new Date(ms))
            .map((x) => [x.type, x.value]),
    );
    return `${p.hour}:${p.minute} ${p.day}/${p.month}`;
}

/**
 * A notice's text with its placeholders filled: `{account}`, `{since}` (in `timeZone`, Vietnam's unless given).
 *
 * @param {string} template
 * @param {{account?: string|null, since: number, timeZone?: string}} o
 * @returns {string}
 */
export function fillNotice(template, { account = null, since, timeZone }) {
    return String(template ?? "")
        .replaceAll("{account}", String(account ?? "").trim())
        .replaceAll("{since}", noticeTime(since, timeZone))
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

/**
 * The login-health gate after an account state: open on a healthy state, closed with a reason on an unhealthy one,
 * and unchanged on one that says nothing yet (connecting, maintenance).
 *
 * @param {string|null} state
 * @param {{open: boolean, reason: string|null}} previous
 * @returns {{open: boolean, reason: string|null}}
 */
export function gateOfAccountState(state, previous) {
    if (HEALTHY.has(state)) return { open: true, reason: null };
    if (UNHEALTHY[state]) return { open: false, reason: UNHEALTHY[state] };
    return previous;
}

/** A refused or failed bot send: `code` is one of the BOT_* codes. */
export class BotSendError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     * @param {object} [extra]
     */
    constructor(code, message, extra = {}) {
        super(message);
        this.name = "BotSendError";
        this.code = code;
        Object.assign(this, extra);
    }
}

const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

/** The style codes the Bot API draws (its `text_styles`), but for the indents, which it numbers 1 to 5. */
const BOT_STYLE = /^(?:[bius]|c_(?:db342e|f27806|f7b503|15a85f)|f_(?:13|15|18|20)|lst_[12])$/;

/**
 * Styles as the Bot API takes them: `st` a list of codes, an indent `ind_1` to `ind_5` where a message of the account
 * has `ind_10` to `ind_50`. A code it does not draw is left out.
 *
 * @param {Array<{start: number, len: number, st: string, indentSize?: number}>} styles
 * @returns {Array<{start: number, len: number, st: string[]}>}
 */
export function botTextStyles(styles) {
    return wireStyles(styles).flatMap(({ start, len, st }) => {
        const codes = st
            .split(",")
            .map((c) => c.trim().replace(/^ind_([1-5])0$/, "ind_$1"))
            .filter((c) => BOT_STYLE.test(c) || /^ind_[1-5]$/.test(c));
        return codes.length && len > 0 ? [{ start, len, st: codes }] : [];
    });
}

/** Styles with the converter's own indent (`ind_$`, src/zalo/format/markdown.js) written as Zalo stores it. */
const wireStyles = (styles) =>
    styles.map(({ indentSize, ...s }) => (s.st === "ind_$" ? { ...s, st: `ind_${indentSize ?? 1}0` } : s));

/**
 * Split a text into messages of at most `limit` characters as Zalo counts them (UTF-16 code units, ./api.js
 * botTextLength), at a paragraph, a line, a sentence or a word when one is near, and never inside a surrogate pair
 * (an emoji stays whole). A style that runs over a cut goes on in both.
 *
 * @param {{text: string, styles?: object[]}} message
 * @param {number} [limit]
 * @param {((part: {text: string, styles: object[]}) => {text: string, styles: object[]})|null} [later] - what each
 *   message after the first becomes before it is sent (text put in front); it counts toward the limit
 * @returns {Array<{text: string, styles: object[]}>}
 */
export function splitBotMessage({ text, styles = [] }, limit = MAX_TEXT, later = null) {
    const whole = String(text ?? "");
    const parts = [];
    const room = later ? limit - (later({ text: "x", styles: [] }).text.length - 1) : limit;
    let at = 0;
    const take = (length) => {
        const words = whole.slice(at, at + length).trimEnd();
        if (words) parts.push({ text: words, styles: clipStyles(styles, at, at + words.length) });
    };
    while (whole.length - at > (at ? room : limit)) {
        const rest = whole.slice(at);
        const max = at ? room : limit;
        let end = max;
        // The last unit a high surrogate whose low half is next: the pair goes to the next part whole.
        if (end > 1 && isHighSurrogate(rest.charCodeAt(end - 1)) && isLowSurrogate(rest.charCodeAt(end))) end -= 1;
        const head = rest.slice(0, end);
        let cut = -1;
        for (const sep of ["\n\n", "\n", ". ", "! ", "? ", " "]) {
            const i = head.lastIndexOf(sep);
            if (i >= max / 2) {
                cut = i + sep.length;
                break;
            }
        }
        if (cut < 1) cut = end;
        take(cut);
        at += cut;
        while (at < whole.length && /\s/.test(whole[at])) at++;
    }
    // The last one as it is, spaces at its end included.
    if (at < whole.length) parts.push({ text: whole.slice(at), styles: clipStyles(styles, at, whole.length) });
    return parts.map((p, i) => (later && i > 0 ? later(p) : p));
}

/**
 * {@link splitBotMessage} of a text without styles.
 *
 * @param {string} text
 * @param {number} [limit]
 * @returns {string[]}
 */
export const splitBotText = (text, limit = MAX_TEXT) => splitBotMessage({ text }, limit).map((p) => p.text);

/** The Bot API method a file goes out by, from its name: an image, AAC voice, or a file. */
export function botMethodForFile(name) {
    const ext = extname(String(name ?? "")).toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return "sendPhoto";
    if (ext === ".aac") return "sendVoice";
    return "sendFile";
}

const SEND_ERRORS = Object.freeze({
    401: ["BOT_TOKEN_INVALID", "the bot's token is invalid or was reset: link it again with the new token"],
    410: ["BOT_NOT_ALLOWED", "Zalo says this chat id is invalid"],
    422: ["BOT_NOT_ALLOWED", "the bot may not message this person (Zalo refused it); nothing was sent"],
    423: ["BOT_CONTENT_REFUSED", "Zalo refused the wording (sensitive or forbidden words); nothing was sent"],
    429: ["BOT_QUOTA", "the bot's monthly message quota is used up: no sends until the month turns"],
});

/**
 * @param {object} deps
 * @param {string} deps.accountId
 * @param {string} deps.accountDir
 * @param {object} [deps.config] - the merged MCP config (`bots`, `botEvents`)
 * @param {(n: object, opts: object) => void} deps.deliver - hand a message to the agents (router, buffer, webhook)
 * @param {() => {agents: object[], cfg: object}} [deps.routing] - the account's routing (agents: the handler's target)
 * @param {{insert: (row: object) => {changes: number}, upsertThread: (t: object) => void,
 *   inOneStep?: (fn: () => void) => void, whenFree?: typeof import("../busy-writes.js").storeWhenFree}} [deps.store] -
 *   `inOneStep`: a transaction; `whenFree`: the line of writes that wait for a held database
 * @param {(threadId: string, msgId: string) => void} [deps.fetchMedia]
 * @param {() => string|null} [deps.eventSecret] - the account's webhook signing secret (signs the stream's requests)
 * @param {() => boolean} [deps.leaseCurrent] - false once the pool lease ended
 * @param {(event: object) => void} [deps.onEvent] - a bot's status changed (`bot` events)
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {() => string|null} [deps.accountName] - the account's name, for the owner notice's `{account}`
 * @param {(fn: () => void, ms: number) => object} [deps.setTimer] - the owner notice's 30-minute timer (tests)
 * @param {(t: object) => void} [deps.clearTimer]
 * @param {(token: string) => object} [deps.createClient]
 * @param {() => object} [deps.spawnWorker] - fork the worker process (tests pass an in-process stand-in)
 * @param {object} [deps.settings] - stands in for resolveBots (tests)
 * @param {(threadId: string) => "dm"|"group"|null} [deps.threadTypeOf] - a conversation's stored kind (the store)
 * @param {(threadId: string) => string|null} [deps.personalThreadName] - the name of one of the account's own (personal)
 *   conversations, to name a bot group the account is also in
 */
/** How long after a bot's send its echo in the account's own chats is recognized. */
export const ECHO_WINDOW_MS = 60_000;
/** How long `reclaim` waits for the worker to put the bot back before it answers (the `bot` event follows anyway). */
export const RECLAIM_WAIT_MS = 10_000;

/** How long a bot group message and the same message seen by the account in one of its own groups are matched. */
export const GROUP_MATCH_WINDOW_MS = 60_000;
/** The most (bot chat, person) follow-ups kept in memory. */
export const MAX_FOLLOW_UPS = 5000;

/** A text as the echo check compares it: letters and digits only, lowercase (formatting may differ between the two). */
export function echoKey(text) {
    return String(text ?? "")
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "");
}

const nameKey = (n) =>
    String(n ?? "")
        .normalize("NFC")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();

export function createBotChannel({
    accountId,
    accountDir,
    config = {},
    deliver,
    routing = () => ({ agents: [], cfg: null }),
    store = null,
    fetchMedia = () => {},
    eventSecret = () => null,
    leaseCurrent = () => true,
    onEvent = () => {},
    log = () => {},
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    createClient = (token) => createBotClient({ token }),
    spawnWorker = null,
    settings = null,
    accountName = () => null,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (t) => clearTimeout(t),
    threadTypeOf = () => null,
    personalThreadName = () => null,
}) {
    const state = createBotState({ accountDir, now, log });
    const seen = createSeenIds();
    const pacers = new Map();
    const clients = new Map(); // slug -> {tokenKey, client}
    let gate = { open: false, reason: "starting" };
    let child = null;
    let workerStatus = null;
    let stopping = false;
    let restartDelay = 1000;
    const lastEvents = new Map(); // slug -> the last `bot` event's key
    // The bots' recent sends, to know their echo: a bot's reply to the account owner's own chat with it shows up in the
    // account's personal chats too, as a message from the bot (its id there is not the bot's), and must not reach the
    // agents as a new message (it would start a run answering the assistant's own reply).
    const recentSends = []; // {bot, threadId, text, at}
    const echoSenders = new Map(); // personal sender id -> bot slug
    // The kind of each bot conversation heard from (a send reports it; the store's after a restart).
    const threadTypes = new Map(); // threadId -> "dm" | "group"
    // A bot group's own name: the account is often a member of the same group, and Zalo delivers the same message
    // there; matched by its text within a minute (either may come first), the bot group takes the group's name.
    const recentBotGroup = []; // {threadId, key, at}
    const recentPersonalGroup = []; // {groupId, key, at}
    let sawBotGroup = false; // a bot group was heard from (since the start): only then are the account's groups compared
    // Follow-ups (RTE-41): a Zalo Bot gives no reply or quote data, so a message calling nobody goes back to the agent
    // that last answered that person in that chat within the bot's window. In memory only: who and when, no content.
    const followUps = new Map(); // `${threadId}\n${person}` -> {agent, at}
    const lastSender = new Map(); // threadId -> the sender of its last incoming message

    const settingsNow = () => (settings ? settings() : resolveBots({ config, accountId, log }));
    /** Whether the account is open elsewhere: the bots receive, store and hold, and answer with notices only. */
    const noticeOnly = () => !gate.open && NOTICE_ONLY_REASONS.includes(gate.reason);
    /** The gate the worker runs by: open in notice-only mode too (it keeps receiving). */
    const workerGate = () => (noticeOnly() ? { open: true, reason: null } : { open: gate.open, reason: gate.reason });
    let ownerTimer = null;
    const linked = () => {
        try {
            return accountBots(accountDir);
        } catch (e) {
            log(`[bots] the account's bots cannot be read: ${e.message}`);
            return {};
        }
    };

    /** The bots that run: in the block, enabled, and linked with a token. */
    function running() {
        const s = settingsNow();
        if (!s.present) return [];
        const recs = linked();
        return s.bots.filter((b) => recs[b.slug]?.token).map((b) => ({ ...b, rec: recs[b.slug] }));
    }

    function clientOf(slug, rec) {
        const key = rec.tokenAt ?? rec.linkedAt ?? "";
        const c = clients.get(slug);
        if (c && c.key === key) return c.client;
        const client = createClient(rec.token);
        clients.set(slug, { key, client });
        return client;
    }

    function pacerOf(b) {
        if (!pacers.has(b.slug)) pacers.set(b.slug, createPacer({ now, sleep }));
        const p = pacers.get(b.slug);
        p.configure({ perChatMs: b.perChatMs, perBot: b.perBot });
        return p;
    }

    // ── The worker process ──

    function workerConfig() {
        const s = settingsNow();
        const recs = linked();
        const secret = s.events ? eventSecret() : null;
        return {
            type: "config",
            bots: s.bots
                .filter((b) => recs[b.slug]?.token)
                .map((b) => ({
                    slug: b.slug,
                    token: recs[b.slug].token,
                    tokenKey: String(recs[b.slug].tokenAt ?? recs[b.slug].linkedAt ?? ""),
                    mode: b.mode,
                    enabled: b.enabled,
                    pollTimeout: b.pollTimeout,
                    webhookUrl: b.webhookUrl,
                    webhookSecret: recs[b.slug].webhookSecret ?? null,
                    secretKey: recs[b.slug].webhookSecret ? String(recs[b.slug].updatedAt ?? "") : null,
                    // Who holds the bot at Zalo (./worker.js): the owner's claim not carried out yet, another app's
                    // takeover, the hash of the URL this engine registered last.
                    pendingClaim: recs[b.slug].pendingClaim ?? null,
                    takenOver: recs[b.slug].takenOver ?? null,
                    appliedUrlHash: recs[b.slug].appliedUrlHash ?? null,
                })),
            events: s.events ? { url: s.events.url, secret } : null,
        };
    }

    function defaultSpawn() {
        const path = fileURLToPath(new URL("./zbot-worker.js", import.meta.url));
        return fork(path, [], {
            env: { ...process.env, ZALO_ZBOT_WORKER: "1", ZALO_ZBOT_ACCOUNT: String(accountId) },
            stdio: ["ignore", "ignore", "inherit", "ipc"],
            serialization: "json",
        });
    }

    function startWorker() {
        if (child || stopping) return;
        const c = (spawnWorker ?? defaultSpawn)();
        child = c;
        c.on("message", (m) => onWorkerMessage(m).catch((e) => log(`[bots] worker message: ${e.message}`)));
        c.on("exit", (code) => {
            if (child === c) child = null;
            workerStatus = null;
            if (stopping) return;
            log(`[bots] the bot worker exited (${code}); starting it again in ${restartDelay / 1000}s`);
            const t = setTimeout(() => {
                if (!stopping && running().length) startWorker();
            }, restartDelay);
            t.unref?.();
            restartDelay = Math.min(restartDelay * 2, 60_000);
        });
        c.send({ type: "gate", ...workerGate() });
        c.send(workerConfig());
        log(`[bots] bot worker started (${running().length} bot(s))`);
    }

    function stopWorker() {
        const c = child;
        child = null;
        workerStatus = null;
        if (!c) return;
        try {
            c.send({ type: "stop" });
        } catch {
            /* already gone */
        }
        const t = setTimeout(() => {
            try {
                c.kill();
            } catch {
                /* gone */
            }
        }, 2000);
        t.unref?.();
    }

    async function onWorkerMessage(m) {
        if (!m || typeof m !== "object") return;
        if (m.type === "ready") restartDelay = 1000;
        else if (m.type === "log") log(redactBotToken(String(m.line ?? "")));
        else if (m.type === "status") {
            workerStatus = m.status ?? null;
            publishChanges();
            settleWaiters();
        } else if (m.type === "applied" || m.type === "takenOver") {
            noteOwnership(m);
        } else if (m.type === "update") {
            const r = await handleUpdate({ slug: m.slug, update: m.update, source: m.source, eventId: m.eventId });
            child?.send({ type: "delivered", id: m.id, stored: r.stored, leaseLost: r.leaseLost === true });
        }
    }

    /** The worker set a bot's mode at Zalo, or found another app holding it: kept in the bot's record. */
    function noteOwnership(m) {
        const slug = String(m.slug ?? "");
        let changedRec = null;
        try {
            changedRec =
                m.type === "applied"
                    ? markBotApplied(accountDir, slug, {
                          tokenKey: m.tokenKey,
                          urlHash: m.urlHash ?? null,
                          claim: m.claim ?? null,
                      })
                    : markBotTakenOver(accountDir, slug, {
                          tokenKey: m.tokenKey,
                          host: m.host ?? null,
                          claimDone: m.claimDone ?? null,
                      });
        } catch (e) {
            log(`[bots] ${slug}: the bot's record was not updated (${e.message})`);
            return;
        }
        if (!changedRec) return;
        if (m.type === "takenOver")
            log(
                `[bots] ${slug}: taken over by another app (${m.host ?? "no webhook left"}); kept until the owner takes it back`,
            );
        child?.send(workerConfig());
        publishChanges();
    }

    // `reclaim` waits for the worker's answer (a status where the bot left `taken_over`), at most RECLAIM_WAIT_MS.
    const waiters = new Set();
    function settleWaiters() {
        for (const w of [...waiters]) if (w.done()) w.resolve();
    }
    function waitFor(done, ms) {
        if (done()) return Promise.resolve();
        return new Promise((resolve) => {
            const w = { done, resolve: () => (clearTimeout(t), waiters.delete(w), resolve()) };
            const t = setTimeout(() => w.resolve(), ms);
            t.unref?.();
            waiters.add(w);
        });
    }

    // ── Ingest ──

    /**
     * One update from the worker (or a test): stored, then handed to the agents.
     *
     * @param {{slug: string, update: object, source?: string, eventId?: string}} item
     * @returns {Promise<{stored: boolean, waiting?: boolean, duplicate?: boolean, leaseLost?: boolean,
     *   skipped?: string}>} `waiting`: kept in memory until the database is free
     */
    async function handleUpdate({ slug, update, source = "poll" }) {
        if (!leaseCurrent()) return { stored: false, leaseLost: true };
        // A pulled event waits at the edge while the login is unhealthy (never acknowledged here), unless the account
        // is open elsewhere: then it is stored and held (notice-only).
        if (source === "webhook" && !gate.open && !noticeOnly()) {
            log(`[bots] ${slug}: an event left queued at the edge: bots idle (${gate.reason})`);
            return { stored: false, skipped: `bots idle: ${gate.reason}` };
        }
        const b = settingsNow().bots.find((x) => x.slug === slug);
        const rec = linked()[slug];
        if (!b || !rec) {
            // Acknowledged, so never silent: the event is gone once this returns.
            log(
                `[bots] ${slug}: an update dropped: the bot is not run here (${!b ? "not in the bots block" : "not linked"})`,
            );
            return { stored: true, skipped: "the bot is not run here" };
        }
        const n = normalizeBotUpdate({ bot: slug, botId: rec.botId ?? null, update, now: now() });
        if (n.skip) {
            log(`[bots] ${slug}: update skipped (${n.skip})`);
            return { stored: true, skipped: n.skip };
        }
        if (seen.seen(n.message.msgId)) {
            log(`[bots] ${slug}: a repeated update (already handled): skipped`);
            return { stored: true, duplicate: true };
        }
        let fresh = true;
        if (store) {
            // Both or none: half of it stored would make the redelivery of an event look like a repeated one.
            const put = () => {
                fresh = store.insert(n.row)?.changes !== 0;
                if (fresh) store.upsertThread({ ...threadRow(b, n), lastUpdate: n.message.timestamp });
            };
            try {
                if (source === "poll" && store.whenFree) {
                    // Zalo gives a polled update once: while another process holds the database it waits in memory, and
                    // is handed on when it is stored. A pulled event is not acknowledged and comes again.
                    let later = false;
                    const ran = store.whenFree("a bot's message", put, {
                        again: true,
                        stored: () => {
                            if (later) handOn({ slug, b, n, fresh });
                        },
                    });
                    if (ran === null) throw new Error("the database is in use, and too much waits for it already");
                    if (ran === false) {
                        later = true;
                        seen.add(n.message.msgId);
                        log(`[bots] ${slug}: a ${n.message.type} message waits for the database`);
                        return { stored: true, waiting: true };
                    }
                } else (store.inOneStep ?? ((fn) => fn()))(put);
            } catch (e) {
                if (e?.code === "LEASE_LOST") return { stored: false, leaseLost: true };
                log(`[bots] ${slug}: update not stored (${e.message})`);
                return { stored: false };
            }
        }
        seen.add(n.message.msgId);
        return handOn({ slug, b, n, fresh });
    }

    /** An update that is stored: handed to the agents, or held for them; not one that was stored before (`fresh`). */
    function handOn({ slug, b, n, fresh }) {
        if (!fresh) {
            log(`[bots] ${slug}: an update already stored: not handed to the agents again`);
            return { stored: true, duplicate: true };
        }
        const chatId = parseBotThreadId(n.message.threadId).chatId;
        threadTypes.set(n.message.threadId, n.message.threadType);
        if (n.message.senderId) remember(lastSender, n.message.threadId, String(n.message.senderId), MAX_FOLLOW_UPS);
        if (n.message.threadType === "group") {
            sawBotGroup = true;
            noteBotGroup(n.message);
        }
        state.noteContact(slug, chatId, n.message.senderId);
        if (n.message.threadType === "dm") state.noteDm(slug, n.message.senderId, chatId);
        if (n.row.has_attachment) {
            try {
                fetchMedia(n.message.threadId, n.message.msgId);
            } catch (e) {
                log(`[bots] ${slug}: media not fetched (${e.message})`);
            }
        }
        const users = state.users(slug);
        if (users === 45) log(`[bots] ${slug}: 45 people wrote to this bot (Zalo's free plan: 50 a bot)`);
        const opts = routeOptions(b, n.message);
        if (noticeOnly()) {
            // The account is open elsewhere: no agent runs. The message is held for them (handed over, flagged
            // `recovered`, once the account is back) and the chat is told once.
            const held = state.hold({ bot: slug, message: n.message, opts });
            log(
                `[bots] ${slug}: a ${n.message.type} message in ${n.message.threadId} stored; ` +
                    (held ? "held for the agents" : "not held (the hold is full; it stays in the store)") +
                    ` while the account is open elsewhere (${gate.reason})`,
            );
            chatNotice(b, n.message).catch((e) => log(`[bots] ${slug}: notice not sent (${e.code ?? e.message})`));
            return { stored: true, held };
        }
        const target = handlerTarget(b);
        // One line per message: where a bot's message went is otherwise visible nowhere on the engine. Its content
        // (sender's name, text) only while the account's support access is in force, through priv() even then.
        log(
            `[bots] ${slug}: a ${n.message.type} message in ${n.message.threadId} stored; handed to ${target ? `agent ${target}` : "the routes"} (handler ${b.handler})` +
                (supportContentFor(accountId) ? messageLineContent(n.message) : ""),
        );
        try {
            deliver(n.message, { ...opts, botTarget: target, botFollowUp: followUpOf(b, n.message) });
        } catch (e) {
            log(`[bots] ${slug}: message not handed to the agents (${e.message})`);
        }
        return { stored: true };
    }

    /**
     * The agent a bot's messages go to by its handler, or null for the routes table: `agent:<slug>`, or `companion`
     * (the account's companion agent; none: the routes decide).
     */
    function handlerTarget(b) {
        const agents = routing()?.agents ?? [];
        if (b.handler.startsWith("agent:")) {
            const slug = b.handler.slice(6);
            return agents.some((a) => a.slug === slug) ? slug : null;
        }
        if (b.handler === "companion") return agents.find((a) => a.kind === "companion")?.slug ?? null;
        return null;
    }

    /**
     * How the router reads a bot message: in a group every update is a mention of the bot or a reply to it (Zalo
     * delivers nothing else), and its call is read without the leading "@Bot …" mention (`bareText`); the sender its
     * bot names as the owner ("This is me") is the owner.
     */
    function routeOptions(b, m) {
        const group = m.threadType === "group";
        return {
            mentionsMe: group,
            bareText: group ? withoutBotMention(m.text, b.name ?? null) : null,
            botOwner: (b.owners ?? []).includes(String(m.senderId ?? "")),
        };
    }

    /** The store's conversation row: a group without a name of its own yet is "<bot name> group N" until one is known. */
    function threadRow(b, n) {
        if (n.thread.type !== "group" || n.thread.name) return n.thread;
        const chatId = parseBotThreadId(n.thread.threadId).chatId;
        // Fills a name in only: a name found later (the account's own view of the group) is never replaced by it.
        return { ...n.thread, name: `${b.name ?? "Bot"} group ${state.groupNumber(b.slug, chatId)}`, nameHint: true };
    }

    const remember = (map, key, value, max) => {
        map.delete(key);
        map.set(key, value);
        while (map.size > max) map.delete(map.keys().next().value);
    };
    const prune = (list, ms) => {
        const t = now();
        while (list.length > 200 || (list.length && t - list[0].at > ms)) list.shift();
    };

    /** The person a follow-up is kept for: a DM's one person (the chat), a group's sender. */
    const personKey = (threadId, threadType, personId) =>
        `${threadId}\n${threadType === "group" ? String(personId ?? "") : ""}`;

    /**
     * The agent a bot message goes back to as a follow-up (RTE-41), or null: the agent that last answered this person
     * in this chat within the bot's `followUpMinutes` (0: never). An explicit call still wins (the router decides).
     *
     * @param {object} b - the bot's settings
     * @param {{threadId: string, threadType?: string, senderId?: unknown}} m
     * @returns {string|null}
     */
    function followUpOf(b, m) {
        const minutes = Number(b?.followUpMinutes ?? BOT_DEFAULTS.followUpMinutes);
        if (!(minutes > 0)) return null;
        const type = m.threadType ?? threadTypes.get(String(m.threadId)) ?? "dm";
        if (type === "group" && !m.senderId) return null;
        const f = followUps.get(personKey(String(m.threadId), type, m.senderId));
        if (!f || now() - f.at > minutes * 60_000) return null;
        return f.agent;
    }

    /** An agent answered in a bot chat: kept as the follow-up for the person it answered there. */
    function noteFollowUp(threadId, agent, personId) {
        if (!agent) return;
        const type = threadTypeOfBot(threadId);
        const person = type === "group" ? (personId ?? lastSender.get(String(threadId)) ?? null) : null;
        if (type === "group" && !person) return;
        remember(
            followUps,
            personKey(String(threadId), type, person),
            { agent: String(agent), at: now() },
            MAX_FOLLOW_UPS,
        );
    }

    /** One write of the bots' own, now or as soon as the database is free. */
    function keep(label, write) {
        if (!store?.whenFree) write();
        else if (store.whenFree(label, write, { again: true }) === null)
            throw new Error("the database did not take it");
    }

    /** Give a bot group the name of the account's own group it is (its group seen sending the same text). */
    function nameBotGroup(threadId, groupId) {
        const name = personalThreadName(String(groupId));
        if (!name || name === String(groupId) || !store) return;
        try {
            keep("a bot group's name", () => store.upsertThread({ threadId, type: "group", name, lastUpdate: null }));
        } catch (e) {
            log(`[bots] a bot group's name was not stored (${e.message})`);
        }
    }

    /** One match among the recent entries with that text, or null when none or several. */
    const onlyMatch = (list, key, idOf) => {
        const t = now();
        const ids = [...new Set(list.filter((x) => x.key === key && t - x.at <= GROUP_MATCH_WINDOW_MS).map(idOf))];
        return ids.length === 1 ? ids[0] : null;
    };

    function noteBotGroup(m) {
        const key = echoKey(m.text);
        if (key.length < 3) return;
        prune(recentBotGroup, GROUP_MATCH_WINDOW_MS);
        recentBotGroup.push({ threadId: m.threadId, key, at: now() });
        const groupId = onlyMatch(recentPersonalGroup, key, (x) => x.groupId);
        if (groupId) nameBotGroup(m.threadId, groupId);
    }

    /**
     * A message in one of the account's own groups (the personal listener): when a bot group heard the same text in
     * the last minute (a mention of the bot, or the bot's own send), that bot group takes this group's name.
     *
     * @param {{threadId?: unknown, threadType?: string, text?: unknown}} m - a normalized personal message
     */
    function notePersonalGroup(m) {
        if (!sawBotGroup || !m || m.threadType !== "group" || !m.threadId) return;
        const key = echoKey(m.text);
        if (key.length < 3) return;
        prune(recentPersonalGroup, GROUP_MATCH_WINDOW_MS);
        recentPersonalGroup.push({ groupId: String(m.threadId), key, at: now() });
        const sent = recentSends.filter((x) => x.threadType === "group");
        const threadId = onlyMatch(recentBotGroup, key, (x) => x.threadId) ?? onlyMatch(sent, key, (x) => x.threadId);
        if (threadId) nameBotGroup(threadId, m.threadId);
    }

    // ── Notice-only mode (the account open elsewhere) ──

    /** The texts in effect: the policy's `bots.kickedNotice`, else the defaults. */
    function notices() {
        try {
            return settingsNow().kickedNotice ?? checkKickedNotice(undefined).value;
        } catch {
            return checkKickedNotice(undefined).value;
        }
    }

    /**
     * Send a notice as the bot, past the login gate (the one send notice-only mode makes): paced, counted toward the
     * quota and stored like any send, as plain text. Never while the pool lease is gone or the quota is used up.
     */
    async function sendNotice(b, chatId, text) {
        if (!leaseCurrent()) return false;
        const limits = { monthly: b.monthly, warnAt: b.warnAt };
        if (state.quota(b.slug, limits).state === "reached") {
            log(`[bots] ${b.slug}: a notice not sent: the month's quota is used up`);
            return false;
        }
        const client = clientOf(b.slug, b.rec);
        const pacer = pacerOf(b);
        for (const part of splitBotText(text)) {
            await pacer.take(chatId);
            const r = await callWithRetry(
                b.slug,
                () => sendOne(client, chatId, { method: "sendMessage", text: part }),
                limits,
            );
            state.noteSent(b.slug, limits);
            const id = r?.message_id ? String(r.message_id) : null;
            if (!id) continue;
            try {
                const row = botSentRow({
                    bot: b.slug,
                    botId: b.rec.botId ?? null,
                    chatId,
                    messageId: id,
                    type: "text",
                    text: part,
                    timestamp: Number(r.date) > 0 ? Number(r.date) : now(),
                    sentBy: null,
                });
                keep("a bot's sent message", () => store?.insert(row));
            } catch (e) {
                log(`[bots] ${b.slug}: a sent notice was not stored (${e.message})`);
            }
        }
        publishChanges();
        return true;
    }

    /** The bot's owner chats: the direct chat of each id its `owners` names, when one is known. */
    function ownerChats(b) {
        const out = [];
        for (const id of b.owners ?? []) {
            const chat = state.dmOf(b.slug, id) ?? (state.hasContact(b.slug, id) ? String(id) : null);
            if (chat && !out.includes(chat)) out.push(chat);
        }
        return out;
    }

    const outageSince = () => state.outage()?.since ?? now();

    /** A chat that wrote to the bot while the account is open elsewhere: told once per outage (not the owner's). */
    async function chatNotice(b, m) {
        if (m.unsupported === true || m.type === "unsupported") return;
        const run = running().find((x) => x.slug === b.slug && x.enabled);
        if (!run) return;
        const chatId = parseBotThreadId(m.threadId).chatId;
        if ((b.owners ?? []).includes(String(m.senderId ?? "")) || ownerChats(b).includes(chatId)) return;
        if (!state.tellOnce(b.slug, chatId)) return;
        const n = notices();
        const text = fillNotice(n.chat, { account: accountName(), since: outageSince(), timeZone: n.timeZone });
        await sendNotice(run, chatId, text);
        log(`[bots] ${b.slug}: told ${m.threadId} the assistant is paused (once while the account is open elsewhere)`);
    }

    /** The owner notice to every running bot's owner chats; counted once whatever the number of chats. */
    async function ownerNotice() {
        const o = state.outage();
        if (!o || !noticeOnly()) return;
        state.noteOwnerSent();
        const n = notices();
        // Signed out is not "open somewhere else": its own text when the policy sets one (else the owner text).
        const template = o.reason === "signed_out" ? (n.ownerSignedOut ?? n.owner) : n.owner;
        const text = fillNotice(template, { account: accountName(), since: o.since, timeZone: n.timeZone });
        let sent = 0;
        for (const b of running().filter((x) => x.enabled)) {
            const chats = ownerChats(b);
            if (!chats.length) log(`[bots] ${b.slug}: no owner chat known for the owner notice (its owners setting)`);
            for (const chatId of chats) {
                try {
                    if (await sendNotice(b, chatId, text)) sent++;
                } catch (e) {
                    log(`[bots] ${b.slug}: the owner notice not sent (${e.code ?? e.message})`);
                }
            }
        }
        log(`[bots] the owner was told the account is open elsewhere (${sent} chat(s), notice ${o.ownerSent})`);
    }

    /** The owner notices due now, and a timer for the one after 30 minutes. */
    function scheduleOwnerNotices() {
        if (ownerTimer) clearTimer(ownerTimer);
        ownerTimer = null;
        const o = state.outage();
        if (!o || !noticeOnly() || stopping) return;
        const again = o.since + OWNER_NOTICE_AGAIN_MS;
        const due = o.ownerSent === 0 || (o.ownerSent === 1 && now() >= again);
        if (due)
            ownerNotice()
                .catch((e) => log(`[bots] the owner notice failed: ${e.message}`))
                .finally(() => scheduleOwnerNotices());
        else if (o.ownerSent === 1) {
            ownerTimer = setTimer(() => scheduleOwnerNotices(), Math.max(0, again - now()));
            ownerTimer.unref?.();
        }
    }

    /** The gate changed: an outage starts (or goes on after a restart), or ends and the held messages go out. */
    function followOutage() {
        if (noticeOnly()) {
            const o = state.beginOutage({ since: now(), reason: gate.reason });
            log(
                `[bots] the account is open elsewhere (${gate.reason}) since ${new Date(o.since).toISOString()}: bots answer with notices only`,
            );
            scheduleOwnerNotices();
            return;
        }
        if (ownerTimer) clearTimer(ownerTimer);
        ownerTimer = null;
        if (!gate.open || !state.outage()) return;
        const held = state.endOutage();
        if (held.length) log(`[bots] the account is back: ${held.length} message(s) held meanwhile go to the agents`);
        for (const h of held) {
            try {
                const b = settingsNow().bots.find((x) => x.slug === h.bot);
                deliver(
                    { ...h.message, catchUp: true, recovered: true },
                    { ...h.opts, botTarget: b ? handlerTarget(b) : null },
                );
            } catch (e) {
                log(`[bots] ${h.bot}: a held message not handed to the agents (${e.message})`);
            }
        }
    }

    // ── Sends ──

    /**
     * Send to a bot conversation.
     *
     * @param {object} p
     * @param {string} p.threadId - `zb:<bot>:<chat>`
     * @param {string} [p.text]
     * @param {object[]|null} [p.styles] - the text's styles, already converted: it is sent as it is. Without them,
     *   Markdown is converted here
     * @param {((part: {text: string, styles: object[]}) => object)|null} [p.laterPart] - what each message after the
     *   first of a split text becomes (the AI mark put in front, src/mcp/mcp-tools.js)
     * @param {"markdown"|"plain"} [p.format]
     * @param {Array<{path: string, name: string}>} [p.files]
     * @param {string} [p.voiceUrl]
     * @param {string} [p.sticker] - a sticker id
     * @param {{agent: string, name: string}|null} [p.sentBy]
     * @param {string|null} [p.forSenderId] - the sender of the message this send answers (a group's follow-up is his)
     * @returns {Promise<{msgId: string, msgIds: string[], parts: number, threadId: string, threadType: string,
     *   channel: object, quota: object}>}
     */
    /** The bot conversation and its running bot, or the refusal: unknown, idle (the login gate) or the lease gone. */
    function openBotThread(threadId) {
        const t = parseBotThreadId(threadId);
        if (!t) throw new BotSendError("BOT_UNKNOWN", `${threadId} is not a bot conversation id (zb:<bot>:<chat>)`);
        const b = running().find((x) => x.slug === t.bot);
        if (!b || !b.enabled)
            throw new BotSendError(
                "BOT_UNKNOWN",
                `no bot "${t.bot}" runs on this account (linked and in its bots block)`,
            );
        if (!gate.open)
            throw new BotSendError(
                "BOT_IDLE",
                `the account's bots are idle (${gate.reason}): the Zalo login must be healthy`,
                {
                    reason: gate.reason,
                },
            );
        if (!leaseCurrent()) throw new BotSendError("LEASE_LOST", "this engine's pool lease of the account ended");
        return { t, b };
    }

    /**
     * Show the bot as typing in a bot conversation (`sendChatAction`, action `typing`): zalo_conversation `typing` on
     * a `zb:` thread. Refused like a send while the login gate is closed (BOT_IDLE); one try (a typing indicator that
     * comes late is no use), Zalo's refusals mapped as for a send. Not counted toward the monthly quota.
     *
     * @param {{threadId: string}} p
     * @returns {Promise<{success: true, threadId: string, action: "typing", channel: object}>}
     */
    async function typing({ threadId }) {
        const { t, b } = openBotThread(threadId);
        const client = clientOf(t.bot, b.rec);
        const limits = { monthly: b.monthly, warnAt: b.warnAt };
        await callWithRetry(t.bot, () => client.sendChatAction({ chatId: t.chatId, action: "typing" }), limits, 1);
        return { success: true, threadId: String(threadId), action: "typing", channel: { kind: "bot", bot: t.bot } };
    }

    async function send({
        threadId,
        text,
        styles = null,
        laterPart = null,
        format = "markdown",
        files = [],
        voiceUrl,
        sticker,
        sentBy = null,
        forSenderId = null,
        beforeNext = null,
    }) {
        const { t, b } = openBotThread(threadId);
        if (!state.hasContact(t.bot, t.chatId))
            throw new BotSendError(
                "BOT_NO_CONTACT",
                "nobody in this conversation has written to the bot: Zalo lets a bot message only people who wrote to it",
            );
        const limits = { monthly: b.monthly, warnAt: b.warnAt };
        if (state.quota(t.bot, limits).state === "reached")
            throw new BotSendError("BOT_QUOTA", SEND_ERRORS[429][1], { quota: state.quota(t.bot, limits) });
        const client = clientOf(t.bot, b.rec);
        const pacer = pacerOf(b);
        const items = files.map((f) => ({ method: botMethodForFile(f.name), file: f, caption: null }));
        // A text with files is the first photo's or file's caption when it fits and has no styles (the Bot API gives a
        // caption none); else it goes before them, as its own messages.
        const captioned = items.find((i) => i.method !== "sendVoice");
        const words =
            !styles && text && format !== "plain"
                ? withNumbers(
                      (numbers) => markdownToZalo(text, { numbers: numbers && !captioned }),
                      (m) => splitBotMessage(m, MAX_TEXT, laterPart),
                  )
                : { text: text ?? "", styles: styles ?? [] };
        const parts = splitBotMessage(words, MAX_TEXT, laterPart).map((p) => ({ method: "sendMessage", ...p }));
        if (captioned && parts.length === 1 && !words.styles.length) captioned.caption = words.text;
        else if (captioned) items.unshift(...parts);
        else items.push(...parts);
        if (voiceUrl) items.push({ method: "sendVoice", url: voiceUrl });
        if (sticker) items.push({ method: "sendSticker", sticker });
        if (!items.length) throw new BotSendError("BOT_BAD_INPUT", "nothing to send");
        const msgIds = [];
        for (const it of items) {
            await pacer.take(t.chatId);
            let r;
            try {
                if (msgIds.length) beforeNext?.();
                r = await callWithRetry(t.bot, () => sendOne(client, t.chatId, it), limits);
            } catch (e) {
                // The earlier messages are out: a caller that sends all of it again would send them twice.
                if (msgIds.length && e instanceof BotSendError) {
                    e.message =
                        `${e.message.replace("; nothing was sent", "")} (${msgIds.length} of ${items.length} messages went ` +
                        `out before this, msgId ${msgIds.join(", ")}: send only the rest again)`;
                    e.sent = msgIds;
                }
                throw e;
            }
            const id = r?.message_id ? String(r.message_id) : null;
            state.noteSent(t.bot, limits);
            noteSend(t.bot, threadId, it.text ?? it.caption ?? "");
            if (!id) continue;
            const row = botSentRow({
                bot: t.bot,
                botId: b.rec.botId ?? null,
                chatId: t.chatId,
                messageId: id,
                type: it.method === "sendMessage" ? "text" : it.method.replace(/^send/, "").toLowerCase(),
                text: it.text ?? it.caption ?? "",
                styles: wireStyles(it.styles ?? []),
                timestamp: Number(r.date) > 0 ? Number(r.date) : now(),
                sentBy,
            });
            msgIds.push(row.msgId);
            try {
                keep("a bot's sent message", () => store?.insert(row));
            } catch (e) {
                log(`[bots] ${t.bot}: a sent message was not stored (${e.message})`);
            }
        }
        publishChanges();
        if (sentBy?.agent) noteFollowUp(threadId, sentBy.agent, forSenderId);
        return {
            msgId: msgIds.at(-1) ?? null,
            msgIds,
            parts: items.length,
            threadId,
            threadType: threadTypeOfBot(threadId),
            channel: { kind: "bot", bot: t.bot },
            quota: state.quota(t.bot, limits),
        };
    }

    /** A bot conversation's kind: as heard, else as stored, else a direct chat. */
    function threadTypeOfBot(threadId) {
        const known = threadTypes.get(String(threadId));
        if (known) return known;
        let stored = null;
        try {
            stored = threadTypeOf(String(threadId));
        } catch {
            stored = null;
        }
        if (stored === "dm" || stored === "group") threadTypes.set(String(threadId), stored);
        return stored === "group" ? "group" : "dm";
    }

    function noteSend(bot, threadId, text) {
        const key = echoKey(text);
        if (!key) return;
        recentSends.push({ bot, threadId: String(threadId), threadType: threadTypeOfBot(threadId), key, at: now() });
        while (recentSends.length > 200 || (recentSends.length && now() - recentSends[0].at > ECHO_WINDOW_MS))
            recentSends.shift();
    }

    /**
     * The bot whose own reply a personal message is (its echo in the account's chats), or null: a direct message whose
     * sender carries the bot's name as people see it (its `name` setting; getMe gives only the bot.… handle) or, with no
     * name set, any name starting "Bot " as Zalo requires of a bot's name, with the text that bot sent in the last
     * minute. Its sender is remembered as that bot's (in memory) so its later messages are known at once.
     *
     * @param {{senderId?: unknown, senderName?: unknown, text?: unknown, threadType?: string}} m - a normalized message
     * @returns {string|null}
     */
    function echoOf(m) {
        if (!m || m.threadType !== "dm") return null;
        const sender = String(m.senderId ?? "");
        if (!sender) return null;
        if (echoSenders.has(sender)) return echoSenders.get(sender);
        const name = nameKey(m.senderName);
        const key = echoKey(m.text);
        if (!name || !key) return null;
        const named = new Map(settingsNow().bots.map((b) => [b.slug, nameKey(b.name)]));
        const t = now();
        const nameFits = (bot) => {
            const own = named.get(bot);
            if (own) return own === name || `bot ${own}` === name;
            return name.startsWith("bot ");
        };
        const hit = recentSends.find((x) => t - x.at <= ECHO_WINDOW_MS && x.key === key && nameFits(x.bot));
        if (!hit) return null;
        echoSenders.set(sender, hit.bot);
        log(
            `[bots] ${hit.bot}: its replies to the owner's own chat also arrive in the account's chats; kept from the agents`,
        );
        return hit.bot;
    }

    function sendOne(botClient, chatId, it) {
        if (it.method === "sendMessage") {
            const textStyles = botTextStyles(it.styles ?? []);
            return botClient.sendMessage({ chatId, text: it.text, ...(textStyles.length && { textStyles }) });
        }
        if (it.method === "sendSticker") return botClient.sendSticker({ chatId, sticker: it.sticker });
        if (it.url) return botClient.sendVoice({ chatId, voice: it.url });
        const upload = { path: it.file.path, name: it.file.name };
        if (it.method === "sendPhoto")
            return botClient.sendPhoto({ chatId, photo: upload, caption: it.caption ?? undefined });
        if (it.method === "sendVoice") return botClient.sendVoice({ chatId, voice: upload });
        return botClient.sendFile({ chatId, file: upload, fileName: it.file.name, caption: it.caption ?? undefined });
    }

    async function callWithRetry(slug, fn, limits, attempts = 3) {
        let wait = 1000;
        for (let attempt = 1; ; attempt++) {
            try {
                return await fn();
            } catch (e) {
                if (!(e instanceof BotApiError)) throw e;
                const mapped = SEND_ERRORS[e.code];
                if (e.code === 429) {
                    state.markReached(slug);
                    publishChanges();
                    throw new BotSendError("BOT_QUOTA", mapped[1], { quota: state.quota(slug, limits) });
                }
                if (mapped) throw new BotSendError(mapped[0], `${mapped[1]} (Zalo ${e.code})`, { zaloCode: e.code });
                if (e.kind === "bad_input" || !e.retryable) throw new BotSendError("BOT_BAD_INPUT", e.message);
                if (attempt >= attempts)
                    throw new BotSendError(
                        "BOT_UNAVAILABLE",
                        attempts > 1 ? `${e.message}; tried ${attempts} times` : e.message,
                    );
                await sleep(wait);
                wait *= 2;
            }
        }
    }

    // ── Status ──

    function status() {
        const s = settingsNow();
        const recs = linked();
        const ws = new Map((workerStatus?.bots ?? []).map((b) => [b.bot, b]));
        const names = [...new Set([...s.bots.map((b) => b.slug), ...Object.keys(recs)])].sort();
        return {
            present: s.present,
            source: s.source,
            ...(s.error ? { error: s.error } : {}),
            gate: {
                open: gate.open,
                reason: gate.open ? null : gate.reason,
                // The account open elsewhere: the bots receive and hold, and answer with notices only.
                ...(noticeOnly() ? { noticeOnly: true, since: new Date(outageSince()).toISOString() } : {}),
            },
            worker: child ? "running" : running().length ? "starting" : "off",
            stream: workerStatus?.stream ?? null,
            defaults: { ...BOT_DEFAULTS },
            bots: names.map((slug) => {
                const b = s.bots.find((x) => x.slug === slug) ?? null;
                const rec = recs[slug] ?? null;
                const w = ws.get(slug) ?? null;
                // Another app holding the bot shows whatever the login does (the owner's notice must not wait for it);
                // a claim not carried out yet is the worker's to report.
                const taken = rec?.takenOver && !rec.pendingClaim ? rec.takenOver : null;
                const st = !rec
                    ? "not_linked"
                    : !b
                      ? "not_configured"
                      : !b.enabled
                        ? "disabled"
                        : taken
                          ? "taken_over"
                          : !gate.open
                            ? "idle"
                            : (w?.state ?? "starting");
                const view = rec ? publicAccountBot(slug, rec) : { bot: slug };
                if (rec && st === "taken_over" && !view.takenOver) view.takenOver = w?.takenOver ?? null;
                return {
                    ...view,
                    state: st,
                    ...(st === "idle"
                        ? { reason: gate.reason }
                        : st === "taken_over"
                          ? { reason: TAKEN_OVER_REASON }
                          : w?.reason
                            ? { reason: w.reason }
                            : {}),
                    ...(w?.webhookCheckedAt ? { webhookCheckedAt: w.webhookCheckedAt } : {}),
                    mode: b?.mode ?? null,
                    handler: b?.handler ?? null,
                    tokenState: w?.tokenState ?? (rec ? "ok" : null),
                    lastEventAt: w?.lastEventAt ?? null,
                    ...(w?.error ? { error: w.error } : {}),
                    ...(w?.webhook ? { webhook: w.webhook } : {}),
                    ...(b ? { quota: state.quota(slug, { monthly: b.monthly, warnAt: b.warnAt }) } : {}),
                    users: state.users(slug),
                    ...(b ? { pacing: { perChatMs: b.perChatMs, perBot: b.perBot } } : {}),
                };
            }),
        };
    }

    /** Publish a `bot` event per bot whose state, reason, token or quota state changed. */
    function publishChanges() {
        let st;
        try {
            st = status();
        } catch {
            return;
        }
        for (const b of st.bots) {
            const key = [b.state, b.reason ?? "", b.tokenState ?? "", b.quota?.state ?? ""].join("|");
            const prev = lastEvents.get(b.bot);
            if (prev === key) continue;
            lastEvents.set(b.bot, key);
            try {
                onEvent({
                    event: "bot",
                    accountId: String(accountId),
                    bot: b.bot,
                    state: b.state,
                    previous: prev ? prev.split("|")[0] : null,
                    ...(b.reason ? { reason: b.reason } : {}),
                    mode: b.mode,
                    tokenState: b.tokenState,
                    ...(b.quota ? { quota: b.quota } : {}),
                    ...(b.state === "taken_over" ? { takenOver: b.takenOver ?? { at: null, host: null } } : {}),
                    at: new Date(now()).toISOString(),
                });
            } catch {
                /* a failing receiver never stops the channel */
            }
        }
    }

    /** Start (or stop) the worker for the bots configured and linked now; call again after any change. */
    function reload() {
        if (stopping) return;
        const s = settingsNow();
        const bots = running();
        if (!s.present || !bots.length) {
            if (child) log("[bots] no bot to run: the bot worker stops");
            stopWorker();
        } else if (!child) startWorker();
        else child.send(workerConfig());
        const live = new Set(Object.keys(linked()));
        for (const slug of clients.keys()) if (!live.has(slug)) clients.delete(slug);
        publishChanges();
    }

    return {
        reload,
        /** The account's state changed (src/core/account-state.js): the login-health gate follows it. */
        noteAccountState(accountState) {
            const next = gateOfAccountState(accountState, gate);
            if (next.open === gate.open && next.reason === gate.reason) return;
            gate = next;
            child?.send({ type: "gate", ...workerGate() });
            followOutage();
            publishChanges();
        },
        handleUpdate,
        send,
        typing,
        status,
        echoOf,
        notePersonalGroup,
        /**
         * How the router would take a message in a bot conversation (zalo_inbox `route_test`): the message's bot channel
         * and kind, and the options its ingest passes (mention, bare text, owner, handler, follow-up). Null for a
         * conversation of no bot that runs here.
         *
         * @param {{threadId: string, threadType?: "dm"|"group"|null, senderId?: string|null, text?: string}} p
         * @returns {{message: object, opts: object}|null}
         */
        routeContext({ threadId, threadType = null, senderId = null, text = "" }) {
            const t = parseBotThreadId(threadId);
            const b = t ? settingsNow().bots.find((x) => x.slug === t.bot) : null;
            if (!b) return null;
            const rec = linked()[t.bot] ?? null;
            const type = threadType ?? threadTypeOfBot(threadId);
            // No sender named: the owner as this bot sees him.
            const sender = senderId ?? b.owners?.[0] ?? null;
            const message = {
                threadId: String(threadId),
                threadType: type,
                senderId: sender,
                isSelf: false,
                text: String(text ?? ""),
                type: "text",
                replyTo: null,
                channel: { kind: "bot", bot: t.bot, botId: rec?.botId ?? null, event: "message.text.received" },
            };
            const opts = routeOptions(b, message);
            if (!senderId) opts.botOwner = true;
            return { message, opts: { ...opts, botTarget: handlerTarget(b), botFollowUp: followUpOf(b, message) } };
        },
        /** Whether the channel runs any bot (a `bots` block with a linked bot). */
        active: () => running().length > 0,
        /** The slugs of the bots that run (for the agents' instructions). */
        botSlugs: () => running().map((b) => b.slug),
        /** `POST /bots` on the daemon channel: status, reload (after a link or unlink), nudge (an event waits). */
        serve(p = {}) {
            const action = String(p.action ?? "status");
            if (action === "status") return status();
            if (action === "reload") {
                reload();
                return status();
            }
            if (action === "nudge") {
                child?.send({ type: "nudge" });
                return {
                    nudged: Boolean(child),
                    gate: {
                        open: gate.open,
                        reason: gate.open ? null : gate.reason,
                        ...(noticeOnly() ? { noticeOnly: true } : {}),
                    },
                };
            }
            if (action === "reclaim") {
                // The record already carries the owner's claim (`POST /access/<ownId>/bots/<bot>/reclaim`): the
                // worker applies it; the answer waits briefly for the bot to leave `taken_over`.
                const slug = typeof p.bot === "string" ? p.bot : "";
                reload();
                const of = () => status().bots.find((x) => x.bot === slug) ?? null;
                return waitFor(() => {
                    const b = of();
                    return !child || !b || !["taken_over", "starting"].includes(b.state);
                }, RECLAIM_WAIT_MS).then(() => status());
            }
            if (action === "forget") {
                if (typeof p.bot === "string") state.forget(p.bot);
                reload();
                return status();
            }
            throw new Error(`unknown bots action "${action}" (status, reload, nudge, reclaim, forget)`);
        },
        stop() {
            stopping = true;
            if (ownerTimer) clearTimer(ownerTimer);
            ownerTimer = null;
            stopWorker();
            state.flush();
        },
        /** The gate as it stands (tests). */
        gate: () => ({ ...gate }),
    };
}
