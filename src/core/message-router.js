/**
 * The Companion Router's decisions (docs/agent-routing.md §2): which handler gets an incoming message, who holds a
 * conversation (claims, the owner's human pause, sticky focus), and whether a send may go out. Pure where it can be:
 * {@link decide} reads state through the context it is given and returns the effects for the caller to apply, so the
 * console's test box and the daemon run the same function.
 *
 * Settings (the live policy's `routing.*`, checked by {@link checkRouting}):
 *
 *     enabled            routing on (off: every caller sees every message, as before)
 *     claims             claims, human pause, reply affinity, sticky focus and fallback (the Companion Router add-on)
 *     isolation          per-agent privacy: read tools limited to routed conversations (Companion Router Pro)
 *     owners             other Zalo user ids of the owner (his own messages count as the owner's anyway)
 *     ownerPhones        the phone numbers of the owner's other Zalo accounts: the daemon looks each up through this
 *                        account (the id it sees for him) and counts it as the owner's (owner, 2026-11-30)
 *     routes             the ordered table, first match wins
 *     default            {target, fallback}: when no route matches
 *     staff              [{id, name, mark?, zaloUserId?, channels: ["console"|"zalo"]}]
 *     settings           claimTtl, humanPause, stickyTtl, affinityTtl, fallbackAfter (durations; unset: the defaults)
 *     awayNotice         the owner's guidance for the absence notice the default route's agent writes (null: none)
 *     myDocuments        {handler: companion | routes | agent:<slug>, words}: where the owner's own My Documents messages
 *                        go. My Documents is also his folder of notes and files, so only a tagged message is for an
 *                        agent: with an agent handler `@<word>` at the start or `#<word>` anywhere (its slug or one of
 *                        `words`); with `routes` a route's trigger or `@<agent>`. Anything else goes to nobody (observed
 *                        only). Unset: My Documents is routed like any chat.
 *
 * A target is an agent slug, `human` (the owner in the Zalo apps), `nobody`, or `staff:<id>`.
 */

/** The defaults in effect when a setting is unset (shown as such in the console). */
export const ROUTING_DEFAULTS = Object.freeze({
    claimTtl: 30 * 60_000,
    humanPause: 15 * 60_000,
    stickyTtl: 30 * 60_000,
    affinityTtl: 7 * 24 * 3600_000,
    fallbackAfter: 5 * 60_000,
});
export const MAX_ROUTES = 500;
const KINDS = ["text", "photo", "file", "voice", "link", "video", "sticker"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const TARGET = /^([a-z][a-z0-9-]{0,23}|human|nobody|staff:[A-Za-z0-9_-]{1,64})$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UID = /^[0-9]{1,30}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const CHANNEL = /^(personal|bot:\*|bot:[a-z0-9][a-z0-9_-]{0,31})$/;

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const durationMs = (v) => {
    if (typeof v === "number" && v > 0) return v;
    const m = /^\s*(\d+)\s*(s|m|h|d)\s*$/i.exec(String(v ?? ""));
    return m ? Number(m[1]) * { s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[m[2].toLowerCase()] : null;
};
const words = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);

/**
 * Check one fallback chain: agent slugs, `human`, or `{autoReply: text}`.
 * @param {unknown} v
 * @param {string} at
 */
function checkChain(v, at) {
    if (v === undefined || v === null) return { value: null };
    if (!Array.isArray(v) || v.length > 5) return { error: `${at} is not a list of at most 5 steps` };
    const out = [];
    for (const s of v) {
        if (typeof s === "string" && TARGET.test(s) && s !== "nobody") out.push(s);
        else if (isObj(s) && typeof s.autoReply === "string" && s.autoReply.trim() && s.autoReply.length <= 500)
            out.push({ autoReply: s.autoReply.trim() });
        else return { error: `${at} has a step that is not an agent, human, staff:<id> or {autoReply}` };
    }
    return { value: out };
}

/**
 * Check one route.
 * @param {unknown} r
 * @param {number} i
 * @returns {{value: object} | {error: string}}
 */
function checkRoute(r, i) {
    const at = `routes[${i}]`;
    if (!isObj(r)) return { error: `${at} is not an object` };
    const id = String(r.id ?? "").trim();
    if (!ID.test(id)) return { error: `${at}.id is not 1-64 letters, digits, - or _` };
    const target = String(r.target ?? "");
    if (!TARGET.test(target)) return { error: `${at}.target is not an agent, human, nobody or staff:<id>` };
    const m = isObj(r.match) ? r.match : {};
    const match = {};
    if (m.threads !== undefined) match.threads = words(m.threads).slice(0, 200);
    if (m.threadType !== undefined) {
        if (!["dm", "group"].includes(m.threadType)) return { error: `${at}.match.threadType is not dm or group` };
        match.threadType = m.threadType;
    }
    if (m.myDocuments !== undefined) match.myDocuments = m.myDocuments === true;
    // The channel a message came by: the personal account, one of its Zalo Bots, or any bot.
    if (m.channel !== undefined) {
        const list = (Array.isArray(m.channel) ? m.channel : [m.channel]).map((c) => String(c).trim());
        if (!list.length || list.length > 20 || list.some((c) => !CHANNEL.test(c)))
            return { error: `${at}.match.channel is not personal, bot:<name> or bot:* (or a list of them)` };
        match.channel = [...new Set(list)];
    }
    if (m.senders !== undefined) {
        const s = words(m.senders);
        if (s.some((x) => x !== "owner" && x !== "anyone" && !UID.test(x)))
            return { error: `${at}.match.senders holds something that is not owner, anyone or a user id` };
        match.senders = s;
    }
    if (m.labels !== undefined) match.labels = words(m.labels).slice(0, 20);
    if (m.mentionsAccount !== undefined) match.mentionsAccount = m.mentionsAccount === true;
    if (m.kinds !== undefined) {
        const k = words(m.kinds);
        if (k.some((x) => !KINDS.includes(x)))
            return { error: `${at}.match.kinds is not a list of ${KINDS.join(", ")}` };
        match.kinds = k;
    }
    if (m.trigger !== undefined) {
        const t = isObj(m.trigger) ? m.trigger : {};
        const word = String(t.word ?? "").trim();
        const who = t.who ?? "owner";
        // `anyone` may use any form (`#tag`, `@word`): in a group a trigger counts only after the account is tagged, so
        // it cannot be taken for a person's mention (owner, 2026-11-30; until then customers had hashtags only).
        if (!/^[@#/]?[\p{L}\p{N}_-]{1,32}:?$/u.test(word)) return { error: `${at}.match.trigger.word is not one word` };
        if (!["owner", "anyone"].includes(who)) return { error: `${at}.match.trigger.who is not owner or anyone` };
        // The forms the word works in (owner, 2026-11-30): `@word` at the start, `#word` anywhere, or both, chosen in
        // the console; a word saved with its sign keeps that one form, and a bare word without forms is a plain word.
        const sign = /^[@#/]/.test(word) ? word[0] : "";
        const bare = sign ? word.slice(1) : word;
        let forms = Array.isArray(t.forms) ? [...new Set(t.forms.filter((f) => f === "@" || f === "#"))] : null;
        if (!forms || !forms.length) forms = [sign];
        // `sticky` (keep the focus) is no more: a trigger routes its own message only (owner, 2026-11-30).
        match.trigger = {
            word: (forms.length === 1 && forms[0] === sign ? word : bare).toLowerCase(),
            forms,
            bare: bare.toLowerCase().replace(/:$/, ""),
            who,
            strip: t.strip !== false,
        };
    }
    if (m.window !== undefined) {
        const w = isObj(m.window) ? m.window : {};
        const days = words(w.days);
        if (days.some((d) => !DAYS.includes(d))) return { error: `${at}.match.window.days are not sun..sat` };
        if (!HHMM.test(String(w.from ?? "")) || !HHMM.test(String(w.to ?? "")))
            return { error: `${at}.match.window.from/to are not HH:mm` };
        match.window = {
            days: days.length ? days : DAYS,
            from: w.from,
            to: w.to,
            tz: String(w.tz || "Asia/Ho_Chi_Minh"),
        };
    }
    const fb = checkChain(r.fallback, `${at}.fallback`);
    if (fb.error) return fb;
    const observers = words(r.observers).filter((x) => /^[a-z][a-z0-9-]{0,23}$/.test(x));
    const ownership = ["thread", "message", "auto"].includes(r.ownership) ? r.ownership : "auto";
    return {
        value: {
            id,
            name: String(r.name ?? "").slice(0, 80),
            enabled: r.enabled !== false,
            match,
            target,
            observers,
            ownership,
            fallback: fb.value,
        },
    };
}

/**
 * Check and normalize the routing settings (everything but `agents`, `marks` and `presenceWindow`, which
 * src/core/routing-policy.js checks).
 *
 * @param {unknown} value - the `routing` block
 * @returns {{value: object} | {error: string}}
 */
export function checkRouting(value) {
    const v = isObj(value) ? value : {};
    const routes = [];
    if (v.routes !== undefined) {
        if (!Array.isArray(v.routes) || v.routes.length > MAX_ROUTES)
            return { error: `routes is not a list of at most ${MAX_ROUTES}` };
        const ids = new Set();
        for (const [i, r] of v.routes.entries()) {
            const c = checkRoute(r, i);
            if (c.error) return c;
            if (ids.has(c.value.id)) return { error: `routes[${i}].id "${c.value.id}" is used twice` };
            ids.add(c.value.id);
            routes.push(c.value);
        }
    }
    const d = isObj(v.default) ? v.default : {};
    const defTarget = d.target === undefined ? "human" : String(d.target);
    if (!TARGET.test(defTarget)) return { error: "default.target is not an agent, human, nobody or staff:<id>" };
    const defFb = checkChain(d.fallback, "default.fallback");
    if (defFb.error) return defFb;
    const staff = [];
    for (const [i, s] of (Array.isArray(v.staff) ? v.staff : []).entries()) {
        if (!isObj(s) || !ID.test(String(s.id ?? ""))) return { error: `staff[${i}].id is not an id` };
        const channels = words(s.channels).filter((c) => c === "console" || c === "zalo");
        if (s.zaloUserId !== undefined && s.zaloUserId !== null && !UID.test(String(s.zaloUserId)))
            return { error: `staff[${i}].zaloUserId is not a user id` };
        if (channels.includes("zalo") && !s.zaloUserId)
            return { error: `staff[${i}] forwards to Zalo but has no zaloUserId` };
        staff.push({
            id: String(s.id),
            name: String(s.name ?? s.id).slice(0, 40),
            mark: s.mark ? String(s.mark).slice(0, 40) : null,
            zaloUserId: s.zaloUserId ? String(s.zaloUserId) : null,
            channels: channels.length ? channels : ["console"],
        });
    }
    // The owner's guidance for the absence notice (the default route's agent writes the notice itself, in its own words).
    let awayNotice = null;
    if (v.awayNotice !== undefined && v.awayNotice !== null) {
        const t = String(v.awayNotice).trim();
        if (!t || t.length > 500) return { error: "awayNotice is not 1 to 500 characters" };
        awayNotice = t;
    }
    let myDocuments = null;
    if (v.myDocuments !== undefined && v.myDocuments !== null) {
        const md = v.myDocuments;
        if (!isObj(md)) return { error: "myDocuments is not an object" };
        const handler = String(md.handler ?? "companion").trim();
        if (!["companion", "routes"].includes(handler) && !/^agent:[a-z][a-z0-9-]{0,23}$/.test(handler))
            return { error: "myDocuments.handler is companion, routes or agent:<slug>" };
        if (md.words !== undefined && (!Array.isArray(md.words) || md.words.length > 20))
            return { error: "myDocuments.words is not a list of at most 20 words" };
        const mdWords = [...new Set((md.words ?? []).map((w) => bareWord(w)).filter((w) => w && w.length <= 40))];
        myDocuments = { handler, words: mdWords };
    }
    const settings = {};
    for (const k of Object.keys(ROUTING_DEFAULTS)) {
        const raw = isObj(v.settings) ? v.settings[k] : undefined;
        if (raw === undefined || raw === null) continue;
        const ms = durationMs(raw);
        if (!ms || ms < 10_000) return { error: `settings.${k} is not a duration of at least 10s` };
        settings[k] = ms;
    }
    return {
        value: {
            enabled: v.enabled === true,
            claims: v.claims === true,
            isolation: v.isolation === true,
            owners: words(v.owners).filter((x) => UID.test(x)),
            ownerPhones: words(v.ownerPhones)
                .map((x) => x.replace(/[\s.()-]/g, ""))
                .filter((x) => /^\+?\d{8,15}$/.test(x))
                .slice(0, 20),
            routes,
            default: { target: defTarget, fallback: defFb.value },
            staff,
            settings,
            awayNotice,
            myDocuments,
        },
    };
}

/** A trigger word without its `@`/`#`, its spaces and its case ("@AI" and "#ai" are one word). */
export function bareWord(w) {
    return String(w ?? "")
        .trim()
        .replace(/^[@#]+/, "")
        .replace(/:$/, "")
        .replace(/\s+/g, "")
        .toLowerCase();
}

/** A setting's effective value. */
export const settingOf = (cfg, key) => cfg.settings?.[key] ?? ROUTING_DEFAULTS[key];

/** Whether the time `now` falls in a window (days and HH:mm in its time zone; `to` before `from` crosses midnight). */
export function inWindow(win, now) {
    let parts;
    try {
        parts = Object.fromEntries(
            new Intl.DateTimeFormat("en-US", {
                timeZone: win.tz,
                weekday: "short",
                hour: "2-digit",
                minute: "2-digit",
                hourCycle: "h23",
            })
                .formatToParts(new Date(now))
                .map((p) => [p.type, p.value]),
        );
    } catch {
        return false;
    }
    const day = String(parts.weekday).slice(0, 3).toLowerCase();
    const hm = `${parts.hour}:${parts.minute}`;
    const overnight = win.to <= win.from;
    const inside = overnight ? hm >= win.from || hm < win.to : hm >= win.from && hm < win.to;
    // An overnight window's early hours belong to the day it started.
    const startDay = overnight && hm < win.to ? DAYS[(DAYS.indexOf(day) + 6) % 7] : day;
    return inside && win.days.includes(startDay);
}

/**
 * The first word of a text as a trigger (`@dev`, `#ticket`, `/dev`, `PM:`), lowercase, and the text without it.
 * @param {string} text
 */
export function leadingWord(text) {
    const m = /^\s*(\S+)\s*([\s\S]*)$/u.exec(String(text ?? ""));
    return m ? { word: m[1].toLowerCase(), rest: m[2] } : { word: "", rest: "" };
}

/**
 * A text without some of its mentions (Zalo's `{pos, len}` spans), so the words after `@Account` can be read as a
 * trigger. Spans that do not fit the text are left alone.
 *
 * @param {string} text
 * @param {Array<{pos?: number, len?: number}>} mentions
 * @returns {string}
 */
export function withoutMentions(text, mentions) {
    let out = String(text ?? "");
    const spans = mentions
        .filter((m) => Number.isInteger(m?.pos) && Number.isInteger(m?.len) && m.pos >= 0 && m.len > 0)
        .sort((a, b) => b.pos - a.pos);
    for (const m of spans) if (m.pos + m.len <= out.length) out = out.slice(0, m.pos) + out.slice(m.pos + m.len);
    return out.trim();
}

/** The hashtags in a text, lowercase. */
export const hashtags = (text) =>
    [...String(text ?? "").matchAll(/(^|\s)(#[\p{L}\p{N}_-]{1,32})/gu)].map((m) => m[2].toLowerCase());

/**
 * Which handler gets one incoming message, and why (docs/agent-routing.md §2.9).
 *
 * @param {object} msg - a normalized message: threadId, threadType (dm|group), senderId, text, type, replyTo, isSelf
 * @param {object} ctx
 * @param {object} ctx.cfg - checked routing settings ({@link checkRouting})
 * @param {Array<object>} ctx.agents - checked agents (src/core/routing-policy.js)
 * @param {boolean} [ctx.myDocuments] - the message is in the account's own My Documents
 * @param {boolean} [ctx.mentionsMe] - the message mentions the account (or @All) in a group
 * @param {string|null} [ctx.bareText] - a group message's text without the account's tag (its triggers are read there)
 * @param {string|null} [ctx.botTarget] - a Zalo Bot message whose bot's handler names an agent: that agent
 * @param {boolean} [ctx.botOwner] - a Zalo Bot message from the sender its bot's settings name as the owner
 * @param {number} [ctx.now]
 * @param {(threadId: string) => string[]} [ctx.labelsOf] - the conversation's Zalo labels
 * @param {(msgId: string) => {agent: string|null, at: string}|null} [ctx.sentByOf] - who sent a message (affinity)
 * @param {object} [ctx.state] - {humanUntil(threadId), sticky(threadId), holder(threadId, msgId)}
 * @param {(slug: string) => {state: string, lastSeen?: string|null, since?: string}} [ctx.presenceOf]
 * @param {(slug: string) => {online: boolean, since: number}} [ctx.connectionOf] - a client agent's connection
 *   (src/mcp/agents.js connectionState); unset: every agent counts as connected
 * @returns {{to: string, by: string, ruleId: string|null, observers: string[], ownership: string, before?: string,
 *   reason?: "disabled", queued?: boolean, text?: string, effects: object, trace: string[], notice?: object}}
 */
export function decide(msg, ctx) {
    const { cfg, agents = [], now = Date.now(), labelsOf = () => [], sentByOf = () => null, state = {} } = ctx;
    const trace = [];
    // The owner: the account itself, an id the settings name, or one found from his other accounts' phones (ctx.ownerIds).
    const fromOwner =
        Boolean(msg.isSelf) ||
        // A Zalo Bot's sender the bot's settings name as the owner (its `owners`, the console's "This is me").
        (msg.channel?.kind === "bot" && ctx.botOwner === true) ||
        (msg.senderId &&
            (cfg.owners.includes(String(msg.senderId)) || (ctx.ownerIds?.has?.(String(msg.senderId)) ?? false)));
    const thread = String(msg.threadId);
    const effects = {};
    const ownershipOf = (r) =>
        r?.ownership && r.ownership !== "auto" ? r.ownership : msg.threadType === "group" ? "message" : "thread";
    const result = (to, by, extra = {}) =>
        withFallback({ to, by, ruleId: null, observers: [], ownership: ownershipOf(null), ...extra });
    const agentOf = (slug) => agents.find((a) => a.slug === slug) ?? null;

    // Whether an agent is turned off (by the owner, or past the plan's allowance): the only thing that stops a message
    // reaching it. Presence never does (owner, 2026-11-27).
    function turnedOff(agent) {
        const p = ctx.presenceOf ? ctx.presenceOf(agent.slug) : { state: "listening" };
        return !agent.enabled || p.state === "disabled";
    }

    // A message for an agent stays with it. A `service` (the companion) is always ready. A `client` that is offline
    // (no open wait: ctx.connectionOf, src/mcp/agents.js connectionState) keeps it queued until it connects again, and
    // the sender is told once per conversation and absence (`notice.away`); no other agent answers in its place. Only
    // an agent turned off hands its message on: down the route's own fallback list as the owner wrote it, to the
    // default route's target, down the default route's list, and only then to the owner (human), who is always told.
    function withFallback(r) {
        r.trace = trace;
        r.effects = effects;
        const a = agentOf(r.to);
        if (!a) return r;
        if (!turnedOff(a)) {
            // An on-demand client (a Claude app's connector) never waits for messages: it is never offline, and what
            // is routed to it is there when it next calls (owner, 2026-11-30).
            const conn =
                a.type === "client" && a.delivery !== "onDemand" && ctx.connectionOf ? ctx.connectionOf(a.slug) : null;
            if (conn && !conn.online) {
                trace.push(`${a.slug} is offline: queued for it`);
                return { ...r, queued: true, notice: { away: { agent: a.slug, name: a.name, since: conn.since } } };
            }
            return r;
        }
        if (!cfg.claims) return r;
        trace.push(`${a.slug} is turned off: fallback`);
        const route = r.ruleId ? cfg.routes.find((x) => x.id === r.ruleId) : null;
        const fell = (to, extra = {}) => ({
            ...r,
            before: r.to,
            to,
            by: "fallback",
            reason: "disabled",
            notice: { owner: true },
            ...extra,
        });
        const steps = [...(route?.fallback ?? []), cfg.default.target, ...(cfg.default.fallback ?? [])];
        const tried = new Set([a.slug]);
        for (const step of steps) {
            // An automatic reply answers the customer; the owner is told too.
            if (typeof step === "object") return fell("human", { notice: { autoReply: step.autoReply, owner: true } });
            if (step === "nobody" || tried.has(step)) continue;
            tried.add(step);
            const next = agentOf(step);
            if (next && turnedOff(next)) continue;
            trace.push(`fallback to ${step}`);
            return fell(step);
        }
        trace.push("fallback to human (nothing else can take it)");
        return fell("human");
    }

    // 0. A Zalo Bot whose handler names an agent (its own, or the account's companion): the handler decides, ahead of
    // every trigger and route. A bot whose handler is `routes` (ctx.botTarget null) goes through the table below.
    if (msg.channel?.kind === "bot" && ctx.botTarget) {
        trace.push(`bot ${msg.channel.bot}: handler ${ctx.botTarget}`);
        return result(ctx.botTarget, "bot");
    }

    // (1. The owner's pause is no more: agents stay ready whenever he needs them; owner, 2026-11-30.)

    // 2. An explicit trigger. In a group it counts only after the account is tagged (`@Account #dev …`, `@Account @dev
    // …`; owner, 2026-11-30): `ctx.bareText` is the text without that tag. A direct message needs no tag.
    const triggerText = msg.threadType !== "group" ? msg.text : ctx.mentionsMe ? (ctx.bareText ?? msg.text) : null;
    const { word, rest } = leadingWord(triggerText ?? "");
    if (fromOwner && word === "@agents") {
        trace.push("@agents");
        return { ...result("system", "agents"), text: rest };
    }
    if (fromOwner && word === "@end") {
        effects.sticky = "clear";
        trace.push("@end: focus cleared");
    }
    const tags = triggerText === null ? [] : hashtags(triggerText);
    // The owner's own My Documents with a handler set (`cfg.myDocuments`): only a tagged message is for an agent; the
    // rest is his notes and files, observed only (owner, 2026-12-02).
    const md = ctx.myDocuments && cfg.myDocuments ? cfg.myDocuments : null;
    if (md && md.handler !== "routes") {
        const slug = md.handler.startsWith("agent:")
            ? md.handler.slice(6)
            : (agents.find((a) => a.kind === "companion")?.slug ?? null);
        if (slug) {
            const words = new Set([bareWord(slug), ...md.words]);
            const viaAt = word.startsWith("@") && words.has(bareWord(word));
            const viaTag = tags.some((t) => words.has(bareWord(t)));
            if (viaAt || viaTag) {
                trace.push(`my documents: tagged for ${slug}`);
                return result(slug, "myDocuments");
            }
            trace.push("my documents: not tagged");
            return result("nobody", "myDocuments");
        }
        trace.push("my documents: no agent for the handler, the routes decide");
    }
    for (const r of cfg.routes) {
        if (!r.enabled || !r.match.trigger) continue;
        const t = r.match.trigger;
        const mayUse = t.who === "anyone" || fromOwner;
        const w = t.bare ?? t.word.replace(/^[@#/]/, "");
        const lead = (x) => word === x || word === `${x}:`;
        const viaTag = t.forms?.includes("#") && tags.includes(`#${w}`);
        const viaAt = t.forms?.includes("@") && lead(`@${w}`);
        const viaWord = !t.forms?.some((f) => f === "@" || f === "#") && lead(t.word);
        const hit = viaTag || viaAt || viaWord;
        if (!hit || !mayUse || !otherConditions(r, { skipTrigger: true })) continue;
        trace.push(`trigger ${t.word} (${r.id})`);
        const out = result(r.target, "trigger", { ruleId: r.id, observers: r.observers, ownership: ownershipOf(r) });
        return t.strip && !viaTag ? { ...out, text: rest } : out;
    }
    // The agent's own slug as a trigger: `@dev …`, from the owner, or from anyone when a route to that agent lets anyone
    // use its trigger (owner, 2026-11-30).
    const openTo = (slug) =>
        cfg.routes.some((r) => r.enabled && r.target === slug && r.match.trigger?.who === "anyone");
    if (word.startsWith("@") && agentOf(word.slice(1)) && (fromOwner || openTo(word.slice(1)))) {
        const slug = word.slice(1);
        trace.push(`trigger @${slug}`);
        return { ...result(slug, "trigger"), text: rest };
    }
    // My Documents by the routes: a route's trigger or `@<agent>` (above), nothing else.
    if (md) {
        trace.push("my documents: no trigger");
        return result("nobody", "myDocuments");
    }

    if (cfg.claims) {
        // 3. (Sticky focus was removed: no conversation is held for an agent; owner, 2026-11-30.)
        // 4. Reply affinity: a reply to an agent's message, or to a message routed to an agent (the one carrying its
        // `#tag`), goes to that agent. Routing never holds a conversation: each message is routed on its own (owner,
        // 2026-11-30); only a claim made by hand (the console, `zalo_inbox claim`/`handoff`) holds one.
        const qid = msg.replyTo?.msgId ? String(msg.replyTo.msgId) : null;
        const quoted = qid ? (sentByOf(qid) ?? state.routedMessage?.(qid) ?? null) : null;
        // No time limit on the way back (owner, 2026-11-30).
        const quotedAgent = quoted?.agent ? agentOf(quoted.agent) : null;
        if (quotedAgent && !(quotedAgent.since && Date.parse(quoted.at) < quotedAgent.since)) {
            trace.push(`reply to ${quoted.agent}`);
            return result(quoted.agent, "reply");
        }
        // (5. Claims are no more: routing holds no conversation; owner, 2026-11-30.)
    }

    // 6. The routes table.
    function otherConditions(r, { skipTrigger = false } = {}) {
        const m = r.match;
        if (!skipTrigger && m.trigger) return false;
        if (m.threads && !m.threads.includes(thread)) return false;
        if (m.threadType && m.threadType !== msg.threadType) return false;
        if (m.myDocuments !== undefined && m.myDocuments !== Boolean(ctx.myDocuments)) return false;
        if (m.channel && !m.channel.some((c) => channelMatches(c, msg))) return false;
        if (m.senders && m.senders.length) {
            const ok = m.senders.some(
                (s) => s === "anyone" || (s === "owner" ? fromOwner : String(msg.senderId) === s),
            );
            if (!ok) return false;
        }
        if (m.labels && m.labels.length) {
            const have = labelsOf(thread).map((l) => String(l).toLowerCase());
            if (!m.labels.some((l) => have.includes(l.toLowerCase()))) return false;
        }
        if (m.kinds && m.kinds.length && !m.kinds.includes(kindOf(msg))) return false;
        if (m.mentionsAccount !== undefined && m.mentionsAccount !== Boolean(ctx.mentionsMe)) return false;
        if (m.window && !inWindow(m.window, now)) return false;
        return true;
    }
    for (const r of cfg.routes) {
        if (!r.enabled || r.match.trigger || !otherConditions(r)) continue;
        trace.push(`rule ${r.id}`);
        return result(r.target, "rule", { ruleId: r.id, observers: r.observers, ownership: ownershipOf(r) });
    }

    // 7. The default route.
    trace.push("default");
    return result(cfg.default.target, "default");
}

/**
 * Whether a route's `channel` condition holds for a message: `personal` (no bot channel), `bot:*` (any bot) or
 * `bot:<name>`.
 *
 * @param {string} c
 * @param {{channel?: {kind?: string, bot?: string}}} msg
 * @returns {boolean}
 */
export function channelMatches(c, msg) {
    const bot = msg?.channel?.kind === "bot" ? String(msg.channel.bot ?? "") : null;
    if (c === "personal") return bot === null;
    if (c === "bot:*") return bot !== null;
    return bot !== null && c === `bot:${bot}`;
}

/** The router's word for a message's kind. */
export function kindOf(msg) {
    const t = String(msg?.type ?? "text").toLowerCase();
    if (t === "text" || t === "webchat") return "text";
    if (["photo", "image", "gif"].includes(t)) return "photo";
    if (["voice", "audio"].includes(t)) return "voice";
    if (["link", "recommended"].includes(t)) return "link";
    if (t === "video") return "video";
    if (t === "sticker") return "sticker";
    return "file";
}

/**
 * Claims, the owner's human pause and sticky focus of one account (in memory, per daemon).
 *
 * @param {{now?: () => number}} [opts]
 */
export function createClaims({ now = Date.now, onChange = () => {} } = {}) {
    const threads = new Map(); // threadId -> {holder, state, until, note}
    const messages = new Map(); // msgId -> {holder, until}
    const human = new Map(); // threadId -> until
    const sticky = new Map(); // threadId -> {agent, until}
    const routed = new Map(); // agent -> Map(threadId -> until), for isolation
    const routedMsgs = new Map(); // msgId -> {agent, at, until}: the agent a message was routed to (reply affinity)
    const live = (m, k) => {
        const e = m.get(k);
        if (e && (e.until ?? e) <= now()) {
            m.delete(k);
            return null;
        }
        return e ?? null;
    };
    return {
        humanUntil: (thread) => live(human, String(thread)) ?? 0,
        startHuman(thread, ms) {
            onChange();
            human.set(String(thread), now() + ms);
        },
        endHuman(thread) {
            onChange();
            human.delete(String(thread));
        },
        sticky: (thread) => live(sticky, String(thread))?.agent ?? null,
        setSticky(thread, agent, ms) {
            onChange();
            if (agent === null) sticky.delete(String(thread));
            else sticky.set(String(thread), { agent, until: now() + ms });
        },
        holder(thread, msgId = null) {
            if (msgId) {
                const m = live(messages, String(msgId));
                if (m) return m.holder;
            }
            return live(threads, String(thread))?.holder ?? null;
        },
        claimOf: (thread) => live(threads, String(thread)),
        assign(thread, holder, { ms, ownership = "thread", msgId = null, held = false, note = null } = {}) {
            onChange();
            if (ownership === "message" && msgId) messages.set(String(msgId), { holder, until: now() + ms });
            else threads.set(String(thread), { holder, state: held ? "held" : "assigned", until: now() + ms, note });
        },
        release(thread, holder = null) {
            const c = live(threads, String(thread));
            if (!c || (holder && c.holder !== holder)) return false;
            threads.delete(String(thread));
            onChange();
            return true;
        },
        /**
         * Forget everything routed to or held by an agent that left the account (owner, 2026-11-30): its readable
         * conversations, the messages routed to it, its claims and focus. A later agent with the same short name starts
         * with none of them.
         *
         * @param {string} agent
         * @returns {boolean} whether anything was forgotten
         */
        forgetAgent(agent) {
            let changed = routed.delete(agent);
            for (const [k, e] of routedMsgs) if (e.agent === agent && routedMsgs.delete(k)) changed = true;
            for (const [k, e] of threads) if (e.holder === agent && threads.delete(k)) changed = true;
            for (const [k, e] of messages) if (e.holder === agent && messages.delete(k)) changed = true;
            for (const [k, e] of sticky) if (e.agent === agent && sticky.delete(k)) changed = true;
            if (changed) onChange();
            return changed;
        },
        /** Every agent short name something is kept for (routed conversations or messages, claims, focus). */
        agentsHeld() {
            const out = new Set(routed.keys());
            for (const e of routedMsgs.values()) out.add(e.agent);
            for (const e of threads.values()) out.add(e.holder);
            for (const e of messages.values()) out.add(e.holder);
            for (const e of sticky.values()) out.add(e.agent);
            return out;
        },
        /** Remember the agent a message was routed to, so a reply quoting it goes there too. */
        noteMessage(msgId, agent, ms) {
            onChange();
            routedMsgs.set(String(msgId), { agent, at: new Date(now()).toISOString(), until: now() + ms });
            if (routedMsgs.size > 50_000) routedMsgs.delete(routedMsgs.keys().next().value);
        },
        /** The agent a message was routed to ({agent, at}), or null. */
        routedMessage(msgId) {
            const e = live(routedMsgs, String(msgId));
            return e ? { agent: e.agent, at: e.at } : null;
        },
        noteRouted(agent, thread, ms) {
            onChange();
            if (!routed.has(agent)) routed.set(agent, new Map());
            routed.get(agent).set(String(thread), now() + ms);
        },
        /** Whether a conversation was routed lately to, or is claimed by, an agent other than `agent`. */
        routedElsewhere(agent, thread) {
            const t = now();
            const id = String(thread);
            for (const [a, m] of routed) if (a !== agent && (m.get(id) ?? 0) > t) return true;
            const c = live(threads, id);
            return Boolean(c && c.holder !== agent);
        },
        /** The conversations an agent may read under per-agent privacy: routed to it lately, or claimed by it. */
        allowedThreads(agent) {
            const out = new Set();
            for (const [t, until] of routed.get(agent) ?? []) if (until > now()) out.add(t);
            for (const [t, c] of threads) if (c.holder === agent && c.until > now()) out.add(t);
            return out;
        },
        /** Everything still running, to save (expired entries are left out). */
        snapshot() {
            const t = now();
            const keep = (m) => [...m.entries()].filter(([, e]) => (e.until ?? e) > t);
            return {
                v: 1,
                threads: keep(threads),
                messages: keep(messages),
                human: keep(human),
                sticky: keep(sticky),
                routedMsgs: keep(routedMsgs),
                routed: [...routed.entries()].map(([a, m]) => [a, keep(m)]),
            };
        },
        /** Put a saved snapshot back, leaving out what expired meanwhile. */
        restore(snap) {
            if (!snap || snap.v !== 1) return;
            const t = now();
            const put = (m, list) => {
                for (const [k, e] of Array.isArray(list) ? list : []) if ((e?.until ?? e) > t) m.set(k, e);
            };
            put(threads, snap.threads);
            put(messages, snap.messages);
            put(human, snap.human);
            put(sticky, snap.sticky);
            put(routedMsgs, snap.routedMsgs);
            for (const [a, list] of Array.isArray(snap.routed) ? snap.routed : []) {
                const m = new Map();
                put(m, list);
                if (m.size) routed.set(a, m);
            }
        },
        list() {
            const t = now();
            return [...threads.entries()]
                .filter(([, c]) => c.until > t)
                .map(([threadId, c]) => ({ threadId, ...c, until: new Date(c.until).toISOString() }));
        },
        /** The conversations the owner answers himself now (the human pause), with when each pause ends. */
        humanList() {
            const t = now();
            return [...human.entries()]
                .filter(([, until]) => until > t)
                .map(([threadId, until]) => ({ threadId, until: new Date(until).toISOString() }));
        },
        /** The conversations routed to (or claimed by) one handler, with when each was last routed there. */
        routedTo(agent) {
            const t = now();
            const out = new Map();
            for (const [threadId, until] of routed.get(agent) ?? [])
                if (until > t) out.set(threadId, { threadId, until });
            for (const [threadId, c] of threads)
                if (c.holder === agent && c.until > t && !out.has(threadId))
                    out.set(threadId, { threadId, until: null });
            return [...out.values()].map((e) => ({
                threadId: e.threadId,
                until: e.until === null ? null : new Date(e.until).toISOString(),
                claim: live(threads, e.threadId)
                    ? { ...threads.get(e.threadId), until: new Date(threads.get(e.threadId).until).toISOString() }
                    : null,
            }));
        },
    };
}

/**
 * Whether an enabled route names a conversation for an agent (its target or an observer): the route lists the
 * conversation (`match.threads`) or one of its Zalo labels (`match.labels`). Under per-agent privacy such a
 * conversation is the agent's own: it reads and writes there before any message was routed to it, as an agent posting
 * its scheduled reports to a group must (owner, 2026-11-30). A route naming neither grants nothing.
 *
 * @param {object} cfg - the checked routing
 * @param {string} slug
 * @param {string} threadId
 * @param {(threadId: string) => string[]} [labelsOf] - the conversation's Zalo labels
 * @returns {boolean}
 */
export function routeGrants(cfg, slug, threadId, labelsOf = () => []) {
    const id = String(threadId);
    let have = null;
    for (const r of cfg?.routes ?? []) {
        if (r.enabled === false || (r.target !== slug && !(r.observers ?? []).includes(slug))) continue;
        if ((r.match?.threads ?? []).map(String).includes(id)) return true;
        if (r.match?.labels?.length) {
            have ??= labelsOf(id).map((l) => String(l).toLowerCase());
            if (r.match.labels.some((l) => have.includes(String(l).toLowerCase()))) return true;
        }
    }
    return false;
}

/**
 * Whether a send by an agent may go out (docs/agent-routing.md §3.4): refused while the owner answers himself
 * (HUMAN_ACTIVE), when another agent holds the conversation or the quoted message (CLAIMED), or, under per-agent privacy,
 * when the conversation was never routed to it (NOT_ROUTED; a service or the default route's agent only when it was
 * routed to another agent).
 *
 * @param {object} p
 * @param {object} p.cfg
 * @param {ReturnType<typeof createClaims>} p.claims
 * @param {object|null} p.agent - the caller's agent
 * @param {string} p.threadId
 * @param {string|null} [p.quoteMsgId]
 * @param {boolean} [p.ownerChat] - My Documents: never guarded
 * @param {(threadId: string) => string[]} [p.labelsOf] - the conversation's Zalo labels (routes naming a label)
 * @returns {{ok: true} | {ok: false, code: string, message: string, holder?: string, until?: string}}
 */
export function guardSend({ cfg, claims, agent, threadId, ownerChat = false, labelsOf = () => [] }) {
    if (!cfg?.enabled || !agent || ownerChat) return { ok: true };
    // Per-agent privacy keeps an agent out of conversations routed to other agents. A service (the companion) and the
    // default route's agent are refused only there: a conversation nobody else holds is theirs to write to, as the owner
    // asks them (owner, 2026-11-27: the companion told to message a friend was refused), and the send claims it for them.
    if (
        cfg.isolation &&
        !claims.allowedThreads(agent.slug).has(String(threadId)) &&
        !routeGrants(cfg, agent.slug, threadId, labelsOf)
    ) {
        const open = agent.type === "service" || cfg.default?.target === agent.slug;
        if (!open || claims.routedElsewhere(agent.slug, threadId))
            return {
                ok: false,
                code: "NOT_ROUTED",
                message: "This conversation was not routed to you; nothing was sent.",
            };
    }
    return { ok: true };
}

/**
 * The `@agents` answer: each agent, its presence and its trigger, for the owner reading it in a Zalo app.
 *
 * @param {Array<{slug: string, name: string, presence?: {state: string}}>} agents
 * @param {string} lang - "vi" or "en"
 * @returns {string}
 */
export function agentsListText(agents, lang = "vi") {
    const state = {
        vi: {
            ready: "sẵn sàng",
            listening: "đang nghe",
            away: "vắng mặt",
            onDemand: "theo nhu cầu",
            idle: "chưa thấy",
            disabled: "tắt",
        },
        en: {
            ready: "ready",
            listening: "listening",
            away: "away",
            onDemand: "on demand",
            idle: "not seen",
            disabled: "off",
        },
    }[lang === "en" ? "en" : "vi"];
    const head = lang === "en" ? "Agents on this account:" : "Các trợ lý của tài khoản này:";
    const lines = agents.map(
        (a) => `• ${a.name} (@${a.slug}): ${state[a.presence?.state] ?? a.presence?.state ?? "?"}`,
    );
    const foot =
        lang === "en"
            ? "Write @<name> at the start of a message to talk to one; @end ends the focus."
            : "Gõ @<tên> ở đầu tin để nói với một trợ lý; @end để kết thúc.";
    return [head, ...(lines.length ? lines : ["–"]), foot].join("\n");
}
