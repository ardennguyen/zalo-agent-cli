/**
 * The `bots` block: which of the account's Zalo Bots its daemon runs, and how. Read from the live policy (account
 * scope), else `mcp-config.json` (`bots`, or `accounts.<ownId>.bots`), on every look, so a change applies without a
 * restart. **No block, nothing changes**: the daemon starts no bot worker and every path is as before.
 *
 *     "bots": {
 *       "shop": {
 *         "mode": "webhook",               // webhook (Zalo -> your edge -> the engine pulls the account's event
 *                                          //   stream, botEvents.url; the default when webhookUrl is set) or poll
 *                                          //   (getUpdates by the engine; the default without one: dev and test
 *                                          //   only, since Zalo keeps no queue and an event between polls is lost)
 *         "handler": "companion",          // companion | agent:<slug> | routes
 *         "owners": ["owner-on-bot"],      // the account owner's id as this bot sees him (bot-scoped, picked by the
 *                                          //   owner in the console): his messages to the bot count as the owner's
 *         "enabled": true,
 *         "pollTimeout": 30,               // seconds Zalo holds a getUpdates call (Zalo's default; at most 50,
 *                                          //   a larger value is held at 50: its gateway ends a longer wait)
 *         "webhookUrl": "https://edge.example.com/hooks/zbot/<ref>",   // what setWebhook registers (webhook mode)
 *         "pacing": {"perChat": "1s", "perBot": 10},                  // at most one send a second per chat, ten per bot
 *         "quota": {"monthly": 3000, "warnAt": 0.8},                  // Zalo Basic's 3,000 sends a month
 *         "name": "Bot Shop",              // the bot's name as people see it (set in Zalo Bot Creator; getMe has only
 *                                          //   the bot.… handle): its "@Bot Shop" mention is left out before a
 *                                          //   group message's call is read, and its echo is known by it
 *         "followUpMinutes": 15            // a message calling nobody goes back to the agent that answered that
 *                                          //   person in that chat within this many minutes (0: off; at most 120)
 *       },
 *       "kickedNotice": {                  // not a bot: the notices while the account is open elsewhere (kicked,
 *         "chat": "…",                     //   yielded, signed out): once to each chat that writes to a bot, and to
 *         "owner": "… {account} … {since}", //  the bot's owner chats at once and after 30 minutes (./channel.js)
 *         "ownerSignedOut": "…",           //   the owner's text when the account was signed out (unset: owner)
 *         "timeZone": "Asia/Ho_Chi_Minh"   //   the IANA time zone {since} is told in
 *       }
 *     },
 *     "botEvents": {"url": "https://edge.example.com/engine/bot-events"}   // the pull stream (webhook mode)
 *
 * Secrets never go here: a bot's token and its webhook secret reach the account through the admin API
 * (`POST /access/<ownId>/bots`, ./account-bots.js).
 */
import { durationMs } from "../deploy-policy.js";
import { policyFor } from "../policy-layer.js";
import { MAX_POLL_TIMEOUT } from "./api.js";

/** The delivery modes. */
export const BOT_MODES = Object.freeze(["poll", "webhook"]);

/** The defaults in effect when a setting is unset (shown as such: `defaults` in the status). */
export const BOT_DEFAULTS = Object.freeze({
    mode: "poll",
    handler: "companion",
    enabled: true,
    pollTimeout: 30,
    perChatMs: 1000,
    perBot: 10,
    monthly: 3000,
    warnAt: 0.8,
    followUpMinutes: 15,
});

/** The longest follow-up window, in minutes (`followUpMinutes`; 0 turns it off). */
export const MAX_FOLLOW_UP_MINUTES = 120;
/** The longest bot display name (`name`). */
export const MAX_BOT_NAME = 100;

/** The key of the `bots` block that names no bot: the notices while the account is open elsewhere. */
export const KICKED_NOTICE_KEY = "kickedNotice";

/**
 * The notices' defaults (neutral English; a product sets its own wording through the policy): `chat` to each chat
 * that writes to a bot while the account is open elsewhere, once per chat and outage; `owner` to the bot's owner chats
 * when that starts and again after 30 minutes; `ownerSignedOut` instead of `owner` when the account was signed out
 * (unset: `owner`). `{account}` is the account's name, `{since}` when it started (HH:mm dd/MM in `timeZone`, an IANA
 * time zone, Vietnam's unless set).
 */
export const KICKED_NOTICE_DEFAULTS = Object.freeze({
    chat: "The assistant is paused for now. Your message has been received.",
    owner: "Zalo account {account} is open somewhere else, so the assistant stopped at {since}. Sign the account in again to resume.",
    timeZone: "Asia/Ho_Chi_Minh",
});
/** The texts of `bots.kickedNotice` (`ownerSignedOut` unset takes `owner`). */
const NOTICE_TEXTS = ["chat", "owner", "ownerSignedOut"];
/** The longest notice text (a bot message's limit, as Zalo counts it). */
const MAX_NOTICE = 2000;

/**
 * Whether a value is an IANA time zone this runtime knows.
 *
 * @param {unknown} v
 * @returns {boolean}
 */
export function isTimeZone(v) {
    if (typeof v !== "string" || !v || v.length > 64) return false;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: v });
        return true;
    } catch {
        return false;
    }
}

/**
 * Check `bots.kickedNotice`: `{chat?, owner?, ownerSignedOut?, timeZone?}`, each text 1 to 2000 characters, the time
 * zone an IANA name; unset ones take the defaults (`ownerSignedOut` unset takes `owner`).
 *
 * @param {unknown} v
 * @returns {{value: {chat: string, owner: string, ownerSignedOut: string, timeZone: string}} | {error: string}}
 */
export function checkKickedNotice(v) {
    const done = (o) => ({ value: { ...o, ownerSignedOut: o.ownerSignedOut ?? o.owner } });
    if (v === undefined || v === null) return done({ ...KICKED_NOTICE_DEFAULTS });
    if (!isObj(v))
        return { error: `bots.${KICKED_NOTICE_KEY} is not an object {chat, owner, ownerSignedOut, timeZone}` };
    const extra = Object.keys(v).find((k) => !NOTICE_TEXTS.includes(k) && k !== "timeZone");
    if (extra) return { error: `bots.${KICKED_NOTICE_KEY} has an unknown key "${extra}"` };
    const out = { ...KICKED_NOTICE_DEFAULTS };
    for (const k of NOTICE_TEXTS) {
        if (v[k] === undefined || v[k] === null) continue;
        const t = typeof v[k] === "string" ? v[k].trim() : "";
        if (!t || t.length > MAX_NOTICE)
            return { error: `bots.${KICKED_NOTICE_KEY}.${k} is not a text of 1 to ${MAX_NOTICE} characters` };
        out[k] = t;
    }
    if (v.timeZone !== undefined && v.timeZone !== null) {
        if (!isTimeZone(v.timeZone))
            return { error: `bots.${KICKED_NOTICE_KEY}.timeZone is not an IANA time zone (such as Europe/Berlin)` };
        out.timeZone = v.timeZone;
    }
    return done(out);
}

/** The most bots one account runs (Zalo's free plan allows 3 per Zalo account; its paid plans more). */
export const MAX_ACCOUNT_BOTS = 10;

/** A bot's name on the account (as ./credentials.js BOT_SLUG; kept here so the policy schema loads no key layer). */
const BOT_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const AGENT = /^agent:[a-z][a-z0-9-]{0,23}$/;
const KNOWN = [
    "mode",
    "handler",
    "owners",
    "enabled",
    "pollTimeout",
    "webhookUrl",
    "pacing",
    "quota",
    "name",
    "followUpMinutes",
];
/** A bot-scoped user id, as the Bot API gives it (`from.id`). */
const BOT_USER = /^[A-Za-z0-9._~@+=-]{1,128}$/;
/** The most owner ids one bot names (the owner on several of his Zalo accounts). */
export const MAX_BOT_OWNERS = 10;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * An https URL (http only on a loopback host, for a local test server), or null.
 *
 * @param {unknown} v
 * @returns {string|null}
 */
export function edgeUrl(v) {
    let u;
    try {
        u = new URL(String(v ?? ""));
    } catch {
        return null;
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (u.protocol === "https:" || (u.protocol === "http:" && loopback)) return u.toString();
    return null;
}

/**
 * Check one bot's settings and fill in the defaults.
 *
 * @param {string} slug
 * @param {unknown} v
 * @returns {{value: object} | {error: string}}
 */
function checkOne(slug, v) {
    const at = `bots.${slug}`;
    if (!isObj(v)) return { error: `${at} is not an object` };
    const extra = Object.keys(v).find((k) => !KNOWN.includes(k));
    if (extra) return { error: `${at} has an unknown key "${extra}"` };
    // Unset: webhook when the bot has a webhook URL (production: Zalo keeps no queue, so polling loses what arrives
    // between two polls), else poll (dev and test).
    const hasUrl = v.webhookUrl !== undefined && v.webhookUrl !== null;
    const mode = v.mode === undefined ? (hasUrl ? "webhook" : BOT_DEFAULTS.mode) : String(v.mode).trim().toLowerCase();
    if (!BOT_MODES.includes(mode)) return { error: `${at}.mode is poll or webhook` };
    const handler = v.handler === undefined ? BOT_DEFAULTS.handler : String(v.handler).trim();
    if (!["companion", "routes"].includes(handler) && !AGENT.test(handler))
        return { error: `${at}.handler is companion, routes or agent:<slug>` };
    let owners = [];
    if (v.owners !== undefined && v.owners !== null) {
        if (!Array.isArray(v.owners) || v.owners.length > MAX_BOT_OWNERS)
            return { error: `${at}.owners is not a list of at most ${MAX_BOT_OWNERS} ids` };
        owners = [...new Set(v.owners.map((x) => String(x ?? "").trim()))];
        if (owners.some((x) => !BOT_USER.test(x)))
            return { error: `${at}.owners holds something that is not a bot user id` };
    }
    if (v.enabled !== undefined && typeof v.enabled !== "boolean") return { error: `${at}.enabled is not a boolean` };
    let pollTimeout = v.pollTimeout === undefined ? BOT_DEFAULTS.pollTimeout : Number(v.pollTimeout);
    if (!Number.isInteger(pollTimeout) || pollTimeout < 1)
        return { error: `${at}.pollTimeout is 1 to ${MAX_POLL_TIMEOUT} seconds` };
    // Zalo's gateway ends a wait of about 60 s or more with HTTP 504: a longer one is held at the ceiling.
    pollTimeout = Math.min(pollTimeout, MAX_POLL_TIMEOUT);
    let webhookUrl = null;
    if (v.webhookUrl !== undefined && v.webhookUrl !== null) {
        webhookUrl = edgeUrl(v.webhookUrl);
        if (!webhookUrl || !webhookUrl.startsWith("https:"))
            return { error: `${at}.webhookUrl is not an https URL (Zalo calls only https)` };
    }
    if (mode === "webhook" && !webhookUrl) return { error: `${at}: webhook mode needs webhookUrl` };
    const pacing = isObj(v.pacing) ? v.pacing : {};
    if (v.pacing !== undefined && !isObj(v.pacing)) return { error: `${at}.pacing is not an object` };
    let perChatMs = BOT_DEFAULTS.perChatMs;
    if (pacing.perChat !== undefined) {
        perChatMs = pacing.perChat === 0 || pacing.perChat === "0" ? 0 : durationMs(pacing.perChat);
        if (perChatMs === null || perChatMs === undefined || perChatMs < 0 || perChatMs > 3600_000)
            return { error: `${at}.pacing.perChat is a duration up to 1h (e.g. "1s"), or 0` };
    }
    let perBot = BOT_DEFAULTS.perBot;
    if (pacing.perBot !== undefined) {
        perBot = Number(pacing.perBot);
        if (!Number.isInteger(perBot) || perBot < 1 || perBot > 1000)
            return { error: `${at}.pacing.perBot is 1 to 1000 sends a second` };
    }
    if (v.quota !== undefined && !isObj(v.quota)) return { error: `${at}.quota is not an object` };
    const quota = isObj(v.quota) ? v.quota : {};
    const monthly = quota.monthly === undefined ? BOT_DEFAULTS.monthly : Number(quota.monthly);
    if (!Number.isInteger(monthly) || monthly < 1 || monthly > 100_000_000)
        return { error: `${at}.quota.monthly is a whole number of sends a month` };
    const warnAt = quota.warnAt === undefined ? BOT_DEFAULTS.warnAt : Number(quota.warnAt);
    if (!(warnAt > 0 && warnAt <= 1)) return { error: `${at}.quota.warnAt is a fraction above 0 and at most 1` };
    let name = null;
    if (v.name !== undefined && v.name !== null) {
        name = typeof v.name === "string" ? v.name.normalize("NFC").trim().replace(/\s+/g, " ") : "";
        if (!name || name.length > MAX_BOT_NAME)
            return { error: `${at}.name is not a text of 1 to ${MAX_BOT_NAME} characters` };
    }
    const followUpMinutes =
        v.followUpMinutes === undefined || v.followUpMinutes === null
            ? BOT_DEFAULTS.followUpMinutes
            : Number(v.followUpMinutes);
    if (!Number.isInteger(followUpMinutes) || followUpMinutes < 0 || followUpMinutes > MAX_FOLLOW_UP_MINUTES)
        return { error: `${at}.followUpMinutes is 0 (off) to ${MAX_FOLLOW_UP_MINUTES} minutes` };
    return {
        value: {
            slug,
            mode,
            handler,
            owners,
            enabled: v.enabled !== false,
            pollTimeout,
            webhookUrl,
            perChatMs,
            perBot,
            monthly,
            warnAt,
            name,
            followUpMinutes,
        },
    };
}

/**
 * Check a `bots` block: `{<slug>: {settings}}`.
 *
 * @param {unknown} value
 * @returns {{value: Array<object>} | {error: string}}
 */
export function checkBots(value) {
    if (!isObj(value)) return { error: "is not an object of bots by name" };
    // `kickedNotice` names no bot (a bot's name is lowercase): the notices, checked on their own.
    const kn = checkKickedNotice(value[KICKED_NOTICE_KEY]);
    if (kn.error) return { error: kn.error };
    const slugs = Object.keys(value).filter((k) => k !== KICKED_NOTICE_KEY);
    if (slugs.length > MAX_ACCOUNT_BOTS) return { error: `names more than ${MAX_ACCOUNT_BOTS} bots` };
    const out = [];
    for (const slug of slugs.sort()) {
        if (!BOT_SLUG.test(slug))
            return { error: `"${slug}" is not a bot name (lowercase letters, digits, - and _, at most 32)` };
        const c = checkOne(slug, value[slug]);
        if (c.error) return c;
        out.push(c.value);
    }
    return { value: out };
}

/**
 * Check a `botEvents` block: `{url}`.
 *
 * @param {unknown} value
 * @returns {{value: {url: string}} | {error: string}}
 */
export function checkBotEvents(value) {
    if (!isObj(value)) return { error: "is not an object {url}" };
    const extra = Object.keys(value).find((k) => k !== "url");
    if (extra) return { error: `has an unknown key "${extra}"` };
    const url = edgeUrl(value.url);
    if (!url) return { error: ".url is not an https URL" };
    return { value: { url } };
}

/**
 * The account's bot settings as its daemon runs them.
 *
 * @param {object} [o]
 * @param {object|null} [o.config] - the merged MCP config (its `bots` / `botEvents`)
 * @param {string|null} [o.accountId]
 * @param {object|null} [o.policy] - the live policy (default: the account's, ./policy-layer.js)
 * @param {(line: string) => void} [o.log]
 * @returns {{present: boolean, bots: Array<object>, events: {url: string}|null, source: string, error: string|null,
 *   kickedNotice: {chat: string, owner: string, ownerSignedOut: string, timeZone: string}}} `kickedNotice`: the
 *   notices in effect (the defaults where unset)
 */
export function resolveBots({ config = null, accountId = null, policy, log = () => {} } = {}) {
    const live = policy === undefined ? policyFor(accountId) : policy;
    const fromAccount = accountId ? config?.accounts?.[accountId] : null;
    const pick = (key) => {
        if (live?.[key] !== undefined && live[key] !== null) return [live[key], `policy:${key}`];
        if (fromAccount?.[key] !== undefined && fromAccount[key] !== null)
            return [fromAccount[key], `accounts.${accountId}.${key}`];
        if (config?.[key] !== undefined && config[key] !== null) return [config[key], key];
        return [undefined, "default"];
    };
    const [raw, source] = pick("bots");
    const [rawEvents] = pick("botEvents");
    const notices = () => {
        const k = checkKickedNotice(raw?.[KICKED_NOTICE_KEY]);
        return k.value ?? checkKickedNotice(undefined).value;
    };
    if (raw === undefined)
        return { present: false, bots: [], events: null, source, error: null, kickedNotice: notices() };
    const c = checkBots(raw);
    let events = null;
    if (rawEvents !== undefined) {
        const e = checkBotEvents(rawEvents);
        if (e.error) log(`[bots] botEvents ${e.error}; webhook-mode bots get no events`);
        else events = e.value;
    }
    if (c.error) {
        log(`[bots] ${source} ${c.error}; no bot runs`);
        return { present: true, bots: [], events, source, error: c.error, kickedNotice: notices() };
    }
    return { present: true, bots: c.value, events, source, error: null, kickedNotice: notices() };
}
