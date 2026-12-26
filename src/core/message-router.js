/**
 * The Companion Router's decisions: which responder gets an incoming message, and why. Pure: {@link decide} reads state
 * through the context it is given, so the console's test box and the daemon run the same function. Who may then do
 * what is the Behaviour rules' only (src/core/access.js): who answers is delivery, never access.
 *
 * Settings (the live policy's `routing.*`, checked by {@link checkRouting}):
 *
 *     enabled            routing on (off: no route is decided; every caller sees every message, as before)
 *     claims, isolation  accepted and ignored since 3.9.0 (fallback is standard; the Behaviour rules decide who may
 *                        use a conversation)
 *     owners             the owner list (rule 6): other Zalo user ids of the owner, and `bot:<name>:<id>` for the id a
 *                        Zalo Bot sees him by (the account's own messages count as the owner's anyway)
 *     ownerPhones        the phone numbers of the owner's other Zalo accounts: the daemon looks each up through this
 *                        account (the id it sees for him) and counts it as the owner's (owner, 2026-11-30)
 *     aiMarks            the marks the AI agents of the owner's other accounts start their messages with (besides `🤖`,
 *                        which every default mark starts with): such a message from one of his accounts is an AI's, never
 *                        his call ({@link aiFromOwnerAccount})
 *     routes             the ordered table, first match wins
 *     default            {target, fallback}: when no route matches
 *     staff              [{id, name, mark?, zaloUserId?, channels: ["console"|"zalo"]}]
 *     settings           durations kept for older policies (unset: the defaults); none is in effect any more
 *     awayNotice         the owner's guidance for the absence notice the default route's agent writes (null: none)
 *     myDocuments        {handler: companion | routes | agent:<slug>, words}: where the owner's own My Documents messages
 *                        go. My Documents is also his folder of notes and files, so only a tagged message is for an
 *                        agent: with an agent handler the call forms that work elsewhere for that agent, `@` in call
 *                        position and `#` anywhere outside quotes, of its slug, its name (several words too: "@Shop
 *                        AI"), its `callNames` or one of `words` (the plain name as the whole message or followed by
 *                        "," or ":" for a name), case and accents ignored ({@link myDocumentsCall}); with `routes` a
 *                        route's trigger or `@<agent>`. Anything else goes to nobody (observed only). Unset: My
 *                        Documents is routed like any chat.
 *     callNames          {<companion slug>: [names]}: the Companion's handle and call words, as the console shows them
 *                        ("@AI", "Shop AI"): each calls it like a trigger, `@Name` or `#Name` in call position, or the
 *                        plain name as the whole message or followed by "," or ":", a name of several words too, with
 *                        or without accents and with its words run together ("@BeNa" calls "Bé Na")
 *                        ({@link nameCalled}; owner, 2026-12-07). Names listed for any other agent call nobody: a routed
 *                        agent is called by its routes' triggers only, and its short name is its MCP address only
 *                        (owner, 2026-12-22)
 *     callForms          {<companion slug>: ["@", "#"]}: the forms the Companion's call names call in, as a route's
 *                        trigger `forms` (`@` in call position, `#` anywhere outside quotes); left out: both. The plain
 *                        name always calls (owner, 2026-12-13: the Companion's call words take @, # or both)
 *     peers              {rank, accounts: [{phone, rank, names}]}: the owner's other accounts of the service, each with the
 *                        names that call its responders, and the order among them (the main account first): when a call
 *                        in a group would be taken by several of them, exactly one answers ({@link peerAnswers})
 *     mentionCalls       {self, all}: whether a real Zalo mention of this account in a group by someone else (`self`,
 *                        default false: "Leave it to me") or another person's @All (`all`, default true) calls its
 *                        Companion (`route.by: "mention"`; owner, 2026-12-13, defaults 2026-12-22). The owner's own @All,
 *                        from any of his accounts, never calls
 *
 * A target is an agent slug, `human` (the owner in the Zalo apps), `nobody`, or `staff:<id>`.
 *
 * Who a route takes (./audience.js): `match.senders` (`owner`, `anyone`, user ids; or `{users, phones}`),
 * `match.labels` (Zalo labels of the conversation, `{id, text}` or the text, matched by id first) and a trigger's
 * `who` (`owner`, `anyone`, `people` with `users`/`phones`, `labels`: the label on the sender's DM).
 */
import { anyLabel, checkLabels } from "./audience.js";
import { AI_MARK } from "./routing-policy.js";

/** The defaults in effect when a setting is unset (shown as such in the console). */
export const ROUTING_DEFAULTS = Object.freeze({
    claimTtl: 30 * 60_000,
    humanPause: 15 * 60_000,
    stickyTtl: 30 * 60_000,
    affinityTtl: 7 * 24 * 3600_000,
    fallbackAfter: 5 * 60_000,
});
export const MAX_ROUTES = 500;
/** The most marks `aiMarks` takes. */
export const MAX_AI_MARKS = 200;
/** The most accounts `peers` names, and the most names each. */
export const MAX_PEERS = 20;
export const MAX_PEER_NAMES = 60;
/** The most responders `callNames` names, and the most names each. */
export const MAX_CALL_NAME_AGENTS = 50;
export const MAX_CALL_NAMES = 20;
/** The most words one route's trigger answers to (`match.trigger.words`). */
export const MAX_TRIGGER_WORDS = 10;
/** Whether a mention calls the Companion when `routing.mentionCalls` says nothing (shown as the default in the console). */
export const MENTION_CALLS_DEFAULTS = Object.freeze({ self: false, all: true });

/**
 * The forms a responder's short name and call names call in (`routing.callForms`, owner 2026-12-13), as a route's trigger
 * `forms`: `@` (in call position), `#` (anywhere outside quotes), or both, the default. The plain name ("AI, …") always calls.
 */
export const CALL_FORMS = Object.freeze(["@", "#"]);
export { AI_MARK };

/**
 * The name an assistant's message names itself by, from the mark it starts with (`🤖 <name>: …`, the default mark of
 * every agent and Companion): its words ({@link nameWords}), or null when the text does not start with such a mark.
 * At most four words and 40 characters: a longer run before the colon is a sentence, not a name. A bare `🤖` names no
 * one: text that would read as a name after it starts on the next line (src/mcp/agents.js prefixMark).
 *
 * @param {unknown} text
 * @returns {string[]|null}
 */
export function markName(text) {
    const m = /^\s*\u{1F916}[^\S\n]*([^:\n]{1,40}):/u.exec(String(text ?? ""));
    if (!m) return null;
    const words = nameWords(m[1]);
    return words.length && words.length <= 4 ? words : null;
}
const KINDS = ["text", "photo", "file", "voice", "link", "video", "sticker"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const TARGET = /^([a-z][a-z0-9-]{0,23}|human|nobody|staff:[A-Za-z0-9_-]{1,64})$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UID = /^[0-9]{1,30}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const CHANNEL = /^(personal|bot:\*|bot:[a-z0-9][a-z0-9_-]{0,31})$/;
/** The owner as one of the account's Zalo Bots sees him: `bot:<bot name>:<the id that bot sees>`. */
const BOT_OWNER = /^bot:[a-z0-9][a-z0-9_-]{0,31}:[A-Za-z0-9._~@+=-]{1,128}$/;
/** Who may use a trigger: the owner, anyone, some people, or people whose DM carries a Zalo label. */
export const TRIGGER_WHO = Object.freeze(["owner", "anyone", "people", "labels"]);
const phoneOf = (p) => String(p ?? "").replace(/[\s.()-]/g, "");
const PHONE = /^\+?\d{8,15}$/;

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
 * Check a list of user ids and a list of phone numbers (`users`, `phones`).
 * @param {unknown} users
 * @param {unknown} phones
 * @param {string} at
 * @returns {{value: {users: string[], phones: string[]}} | {error: string}}
 */
function checkPeople(users, phones, at) {
    if (users !== undefined && users !== null && (!Array.isArray(users) || users.length > 5000))
        return { error: `${at}.users is not a list of at most 5000 user ids` };
    if (phones !== undefined && phones !== null && (!Array.isArray(phones) || phones.length > 200))
        return { error: `${at}.phones is not a list of at most 200 phone numbers` };
    const u = words(users);
    if (u.some((x) => !UID.test(x))) return { error: `${at}.users holds something that is not a user id` };
    const p = words(phones).map(phoneOf);
    if (p.some((x) => !PHONE.test(x))) return { error: `${at}.phones holds something that is not a phone number` };
    return { value: { users: [...new Set(u)], phones: [...new Set(p)] } };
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
    // The sender: `owner`, `anyone` and user ids as a list, or `{users, phones}` (phones looked up through the account).
    if (m.senders !== undefined) {
        if (isObj(m.senders)) {
            const bad = Object.keys(m.senders).find((k) => !["users", "phones"].includes(k));
            if (bad) return { error: `${at}.match.senders has an unknown field "${bad}"` };
            const p = checkPeople(m.senders.users, m.senders.phones, `${at}.match.senders`);
            if (p.error) return p;
            match.senders = p.value.users;
            match.senderPhones = p.value.phones;
        } else {
            const s = words(m.senders);
            if (s.some((x) => x !== "owner" && x !== "anyone" && !UID.test(x)))
                return { error: `${at}.match.senders holds something that is not owner, anyone or a user id` };
            match.senders = s;
        }
    }
    if (m.labels !== undefined) {
        const l = checkLabels(m.labels, `${at}.match.labels`);
        if (l.error) return l;
        match.labels = l.value;
    }
    if (m.mentionsAccount !== undefined) match.mentionsAccount = m.mentionsAccount === true;
    if (m.kinds !== undefined) {
        const k = words(m.kinds);
        if (k.some((x) => !KINDS.includes(x)))
            return { error: `${at}.match.kinds is not a list of ${KINDS.join(", ")}` };
        match.kinds = k;
    }
    if (m.trigger !== undefined) {
        const t = isObj(m.trigger) ? m.trigger : {};
        // The words the route answers to (owner, 2026-12-08: a list, like the Companion's names): `word` and `words`,
        // each one word; the first is `word`.
        if (t.words !== undefined && (!Array.isArray(t.words) || t.words.length > MAX_TRIGGER_WORDS))
            return { error: `${at}.match.trigger.words is not a list of at most ${MAX_TRIGGER_WORDS} words` };
        const given = [t.word, ...(t.words ?? [])].map((x) => String(x ?? "").trim()).filter(Boolean);
        const word = given[0] ?? "";
        const who = t.who ?? "owner";
        // `anyone` may use any form (`#tag`, `@word`): in a group a trigger counts only after the account is tagged, so
        // it cannot be taken for a person's mention (owner, 2026-11-30; until then customers had hashtags only).
        if (!/^[@#/]?[\p{L}\p{N}_-]{1,32}:?$/u.test(word)) return { error: `${at}.match.trigger.word is not one word` };
        for (const [i, w] of given.entries())
            if (!/^[@#/]?[\p{L}\p{N}_-]{1,32}:?$/u.test(w))
                return { error: `${at}.match.trigger.words[${i}] is not one word` };
        if (!TRIGGER_WHO.includes(who))
            return { error: `${at}.match.trigger.who is not one of ${TRIGGER_WHO.join(", ")}` };
        // Some people (`users`, `phones`) or people whose DM carries a Zalo label (`labels`); the owner always may.
        let people = { users: [], phones: [] };
        let labels = [];
        if (who === "people") {
            const p = checkPeople(t.users, t.phones, `${at}.match.trigger`);
            if (p.error) return p;
            people = p.value;
        } else if (t.users !== undefined || t.phones !== undefined)
            return { error: `${at}.match.trigger.users and phones go with who people` };
        if (who === "labels") {
            const l = checkLabels(t.labels, `${at}.match.trigger.labels`);
            if (l.error) return l;
            labels = l.value;
        } else if (t.labels !== undefined) return { error: `${at}.match.trigger.labels go with who labels` };
        // The forms the word works in (owner, 2026-11-30): `@word` at the start, `#word` in call position, or both, chosen in
        // the console; a word saved with its sign keeps that one form, and a bare word without forms is a plain word.
        const sign = /^[@#/]/.test(word) ? word[0] : "";
        const bare = sign ? word.slice(1) : word;
        let forms = Array.isArray(t.forms) ? [...new Set(t.forms.filter((f) => f === "@" || f === "#"))] : null;
        if (!forms || !forms.length) forms = [sign];
        // `sticky` (keep the focus) is no more: a trigger routes its own message only (owner, 2026-11-30).
        // Every word in the route's forms: its bare form for `@`/`#`, as written for a plain word.
        const bareOf = (w) =>
            w
                .replace(/^[@#/]/, "")
                .toLowerCase()
                .replace(/:$/, "");
        const bares = [...new Set(given.map(bareOf))];
        const plains = [...new Set(given.map((w) => w.toLowerCase().replace(/:$/, "")))];
        match.trigger = {
            word: (forms.length === 1 && forms[0] === sign ? word : bare).toLowerCase(),
            forms,
            bare: bare.toLowerCase().replace(/:$/, ""),
            ...(given.length > 1 ? { bares, plains } : {}),
            who,
            ...(who === "people" ? people : {}),
            ...(who === "labels" ? { labels } : {}),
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
    // A route's `ownership` (thread/message/auto, before 3.11) is accepted and ignored: who answers is delivery, and
    // nobody owns a conversation (owner, 2026-12-09).
    return {
        value: {
            id,
            name: String(r.name ?? "").slice(0, 80),
            enabled: r.enabled !== false,
            match,
            target,
            observers,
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
        const given = (md.words ?? []).map((w) => String(w ?? "")).filter((w) => w.trim() && w.trim().length <= 40);
        const mdWords = [...new Set(given.map((w) => bareWord(w)).filter(Boolean))];
        // Each word as its words too ("Trợ lý": trợ, lý), so a name of several words calls as it does elsewhere.
        const names = [];
        for (const w of given) {
            const n = nameWords(w);
            if (n.length && !names.some((x) => x.join(" ") === n.join(" "))) names.push(n);
        }
        myDocuments = { handler, words: mdWords, names };
    }
    // Whether a real mention of the account (or @All) in a group calls its Companion (owner, 2026-12-13).
    let mentionCalls = { ...MENTION_CALLS_DEFAULTS };
    if (v.mentionCalls !== undefined && v.mentionCalls !== null) {
        const mc = v.mentionCalls;
        if (!isObj(mc)) return { error: "mentionCalls is not {self, all}" };
        const bad = Object.keys(mc).find((k) => !["self", "all"].includes(k));
        if (bad) return { error: `mentionCalls has an unknown field "${bad}"` };
        for (const k of ["self", "all"])
            if (mc[k] !== undefined && typeof mc[k] !== "boolean")
                return { error: `mentionCalls.${k} is not true or false` };
        mentionCalls = { self: mc.self ?? MENTION_CALLS_DEFAULTS.self, all: mc.all ?? MENTION_CALLS_DEFAULTS.all };
    }
    if (v.aiMarks !== undefined && v.aiMarks !== null && (!Array.isArray(v.aiMarks) || v.aiMarks.length > MAX_AI_MARKS))
        return { error: `aiMarks is not a list of at most ${MAX_AI_MARKS} marks` };
    const aiMarks = [];
    for (const [i, m] of (v.aiMarks ?? []).entries()) {
        const t = typeof m === "string" ? m.trim() : "";
        if (!t || t.length > 40 || /[\r\n]/.test(t))
            return { error: `aiMarks[${i}] is not 1 to 40 characters on one line` };
        if (!aiMarks.includes(t)) aiMarks.push(t);
    }
    // A responder's call names, each kept as its lowercase words without a leading `@`/`#` ("@Shop AI": shop, ai).
    const callNames = {};
    if (v.callNames !== undefined && v.callNames !== null) {
        if (!isObj(v.callNames) || Object.keys(v.callNames).length > MAX_CALL_NAME_AGENTS)
            return { error: `callNames is not an object of at most ${MAX_CALL_NAME_AGENTS} responders` };
        for (const [slug, list] of Object.entries(v.callNames)) {
            if (!/^[a-z][a-z0-9-]{0,23}$/.test(slug))
                return { error: `callNames.${slug} is not an agent's short name` };
            if (!Array.isArray(list) || list.length > MAX_CALL_NAMES)
                return { error: `callNames.${slug} is not a list of at most ${MAX_CALL_NAMES} names` };
            const names = [];
            for (const [i, n] of list.entries()) {
                const t = typeof n === "string" ? n.trim() : "";
                if (!t || t.length > 40 || /[\r\n]/.test(t))
                    return { error: `callNames.${slug}[${i}] is not 1 to 40 characters on one line` };
                const w = nameWords(t);
                if (w.length && !names.some((x) => x.join(" ") === w.join(" "))) names.push(w);
            }
            if (names.length) callNames[slug] = names;
        }
    }
    // The forms each responder's short name and call names call in (CALL_FORMS; left out: both).
    const callForms = {};
    if (v.callForms !== undefined && v.callForms !== null) {
        if (!isObj(v.callForms) || Object.keys(v.callForms).length > MAX_CALL_NAME_AGENTS)
            return { error: `callForms is not an object of at most ${MAX_CALL_NAME_AGENTS} responders` };
        for (const [slug, list] of Object.entries(v.callForms)) {
            if (!/^[a-z][a-z0-9-]{0,23}$/.test(slug))
                return { error: `callForms.${slug} is not an agent's short name` };
            if (!Array.isArray(list) || !list.length || list.some((f) => !CALL_FORMS.includes(f)))
                return { error: `callForms.${slug} is not a list of "@", "#" or both` };
            callForms[slug] = CALL_FORMS.filter((f) => list.includes(f));
        }
    }
    // The owner's other accounts of the service, for one answer per call among them.
    let peers = null;
    if (v.peers !== undefined && v.peers !== null) {
        const pv = v.peers;
        if (!isObj(pv) || !Number.isInteger(pv.rank) || pv.rank < 0)
            return { error: "peers is not {rank, accounts} with a whole rank" };
        if (!Array.isArray(pv.accounts) || pv.accounts.length > MAX_PEERS)
            return { error: `peers.accounts is not a list of at most ${MAX_PEERS} accounts` };
        const accounts = [];
        for (const [i, a] of pv.accounts.entries()) {
            const phone = typeof a?.phone === "string" ? a.phone.replace(/[\s.()-]/g, "") : "";
            if (!/^\+?\d{8,15}$/.test(phone) || !Number.isInteger(a.rank) || a.rank < 0)
                return { error: `peers.accounts[${i}] has no phone number or whole rank` };
            if (!Array.isArray(a.names) || a.names.length > MAX_PEER_NAMES)
                return { error: `peers.accounts[${i}].names is not a list of at most ${MAX_PEER_NAMES} names` };
            const names = [];
            for (const n of a.names) {
                const t = typeof n === "string" ? n.trim() : "";
                if (!t || t.length > 40 || /[\r\n]/.test(t)) continue;
                const w = nameWords(t);
                if (w.length && !names.some((x) => x.join(" ") === w.join(" "))) names.push(w);
            }
            accounts.push({ phone, rank: a.rank, names });
        }
        peers = { rank: pv.rank, accounts };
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
            owners: words(v.owners)
                .filter((x) => UID.test(x) || BOT_OWNER.test(x))
                .slice(0, 200),
            ownerPhones: words(v.ownerPhones)
                .map((x) => x.replace(/[\s.()-]/g, ""))
                .filter((x) => /^\+?\d{8,15}$/.test(x))
                .slice(0, 20),
            aiMarks,
            routes,
            default: { target: defTarget, fallback: defFb.value },
            staff,
            settings,
            awayNotice,
            myDocuments,
            callNames,
            callForms,
            peers,
            mentionCalls,
        },
    };
}

/**
 * Which of the owner's accounts in a group answers a call several of them would take (owner, 2026-12-07: both of his
 * default Companions answer "@AI", so his "@AI …" in a group with both woke both). Exactly one: the account the message
 * was sent from, when it has a responder the call names; else the one whose account the message @mentions (the main
 * account first among several); else the first by the order SAGENT gives (the main account first). Pure: the caller
 * passes the other accounts already found (their ids as this account sees them) and which are in the group.
 *
 * @param {object} msg - the message (`senderId`)
 * @param {object} o
 * @param {string} o.text - the call's text (without the leading mentions)
 * @param {number} o.rank - this account's place in the order
 * @param {Array<{id: string, rank: number, names: string[][], member: boolean}>} o.peers - the other accounts
 * @param {Set<string>} [o.mentionIds] - the ids the message @mentions
 * @param {string|null} [o.ownId] - this account's id
 * @param {boolean} [o.own] - the account's own message (sent from here)
 * @returns {{id: string, why: string}|null} the other account that answers, or null: this one does
 */
export function peerAnswers(msg, { text, rank, peers = [], mentionIds = new Set(), ownId = null, own = false }) {
    if (own) return null;
    const calls = (p) => p.names.some((nm) => nameCalled(text ?? "", nm));
    const takers = peers.filter((p) => p.id && calls(p));
    if (!takers.length) return null;
    const sender = takers.find((p) => p.id === String(msg?.senderId ?? ""));
    if (sender) return { id: sender.id, why: "sent from that account" };
    const present = takers.filter((p) => p.member);
    if (!present.length) return null;
    const me = { id: ownId, rank, self: true };
    const mentioned = [
        ...(ownId && mentionIds.has(String(ownId)) ? [me] : []),
        ...present.filter((p) => mentionIds.has(p.id)),
    ];
    const pool = mentioned.length ? mentioned : [me, ...present];
    const first = [...pool].sort((a, b) => a.rank - b.rank || String(a.id).localeCompare(String(b.id)))[0];
    if (first.self) return null;
    return { id: first.id, why: mentioned.length ? "its account was mentioned" : "it comes first" };
}

/** A call name's lowercase words, without a leading `@`/`#` or a trailing `:` ("@Shop AI" is shop, ai). */
export function nameWords(name) {
    return String(name ?? "")
        .trim()
        .replace(/^[@#]+/, "")
        .replace(/:$/, "")
        .toLowerCase()
        .split(/\s+/u)
        .filter(Boolean);
}

/**
 * A text without case or Vietnamese accents ("Trợ Lý" is "tro ly", "Đức" is "duc"): how a call is compared with a
 * responder's names. A route's trigger words are compared as written.
 *
 * @param {string} s
 * @returns {string}
 */
export function foldText(s) {
    return String(s ?? "")
        .normalize("NFD")
        .replace(/\p{M}+/gu, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase()
        .normalize("NFC");
}

/** A name's words ({@link nameWords}) as calls are compared ({@link foldText}); none for anything else. */
const foldWords = (name) => (Array.isArray(name) ? name.map(foldText).filter(Boolean) : []);

/**
 * Whether a message in the owner's My Documents calls an agent: the call forms that work elsewhere for it (owner,
 * 2026-12-09), case and accents ignored. `@word` in call position or `#word` anywhere outside quotes of a one-word name
 * (its slug, a word of `myDocuments.words`, a name's words run together: `#ShopAI`); and a name of several words, its
 * own name or a call name, as {@link nameCalled} and {@link tagCalledAnywhere} read it ("@Shop AI …", "Shop AI: …",
 * "… #Shop AI …"). `forms` are the agent's call forms (`routing.callForms`): a form left out does not call, the plain
 * name of a name always does.
 *
 * @param {string} text - the call text
 * @param {{slug: string, agentName?: string|null, words?: string[], names?: string[][], callNames?: string[][],
 *   forms?: readonly string[]}} o
 * @returns {boolean}
 */
export function myDocumentsCall(
    text,
    { slug, agentName = null, words = [], names = [], callNames = [], forms = CALL_FORMS },
) {
    const t = foldText(text);
    const full = [...(agentName ? [nameWords(agentName)] : []), ...names, ...callNames]
        .map((n) => n.map(foldText).filter(Boolean))
        .filter((n) => n.length);
    const single = new Set(
        [slug, ...words, ...full.map((n) => n.join(""))].map((w) => foldText(bareWord(w))).filter(Boolean),
    );
    const hit = (w) => single.has(foldText(bareWord(w)));
    const at = forms.includes("@");
    const tag = forms.includes("#");
    if (at && callWords(t).some((w) => w.startsWith("@") && hit(w))) return true;
    if (tag && hashtagsOutsideQuotes(t).some(hit)) return true;
    return full.some((n) => Boolean(nameCalled(t, n, forms)) || (tag && tagCalledAnywhere(t, n)));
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

/** A mention as the tools give it (`{start, len, userId}`) in the `{pos, len, uid}` form Zalo sends; that form as it is. */
export const asSpan = (m) =>
    m && m.pos === undefined && m.start !== undefined ? { pos: m.start, len: m.len, uid: m.userId } : m;

/**
 * A message's Zalo mention spans as the router reads them: the user each names (`-1`: @All) and where it is in the text.
 * Anything without a user is left out.
 *
 * @param {unknown} list - the message's `mentions`
 * @returns {Array<{uid: string, pos: number, len: number}>}
 */
export function mentionSpans(list) {
    return (Array.isArray(list) ? list : [])
        .map(asSpan)
        .filter((m) => m && m.uid !== undefined && m.uid !== null && String(m.uid) !== "")
        .slice(0, 100)
        .map((m) => ({ uid: String(m.uid), pos: Number(m.pos), len: Number(m.len) }));
}

/** A route trigger's words in their bare form (`match.trigger.bares`, or its one word). */
const triggerBares = (t) => t.bares ?? [t.bare ?? String(t.word ?? "").replace(/^[@#/]/, "")];
/** A plain route trigger's words as written (`match.trigger.plains`, or its one word). */
const triggerPlains = (t) => t.plains ?? [t.word];

/** A token of a text without the brackets before it and the punctuation after it. */
const tokenOf = (w) => w.replace(/^[([{]+/u, "").replace(/[.,!?;:\u2026)\]}]+$/u, "");

/**
 * The `#tag`s of a text anywhere outside quotes, lowercase, without trailing punctuation (owner, 2026-12-08: "#dev
 * can be anywhere"). A call reads them only when nothing in call position ({@link callWords}) names a responder.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function hashtagsOutsideQuotes(text) {
    let t = String(text ?? "");
    for (const q of QUOTED) t = t.replace(q, " ");
    const out = t
        .split(/\s+/u)
        .map(tokenOf)
        .filter((w) => TAG.test(w))
        .map((w) => w.toLowerCase());
    return [...new Set(out)];
}

/**
 * Whether a text tags a name (its words, {@link nameWords}) as `#Name` anywhere outside quotes: `#AI`, `#Shop AI`
 * (the tag, then the name's other words) or `#ShopAI` (its words run together), accents ignored unless `exact`.
 *
 * @param {string} text
 * @param {string[]} words
 * @param {{exact?: boolean}} [o]
 * @returns {boolean}
 */
export function tagCalledAnywhere(text, words, { exact = false } = {}) {
    const name = exact ? words : foldWords(words);
    if (!Array.isArray(name) || name.length === 0) return false;
    let t = exact ? String(text ?? "") : foldText(text);
    for (const q of QUOTED) t = t.replace(q, " ");
    const tokens = t
        .split(/\s+/u)
        .filter(Boolean)
        .map((w) => tokenOf(w).toLowerCase());
    const joined = `#${name.join("")}`;
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === joined) return true;
        if (tokens[i] !== `#${name[0]}` || i + name.length > tokens.length) continue;
        if (name.every((w, j) => j === 0 || tokens[i + j] === w)) return true;
    }
    return false;
}

/** The hashtags in a text, lowercase (anywhere; a call reads only {@link callWords}). */
export const hashtags = (text) =>
    [...String(text ?? "").matchAll(/(^|\s)(#[\p{L}\p{N}_-]{1,32})/gu)].map((m) => m[2].toLowerCase());

/**
 * How many words from the start a call may be: the first `@word` or `#tag` among the first three words of a message
 * (after the leading mentions of people and the account's tag) starts its call, so "Hi #dev, can you…" and "Chào anh
 * @dev …" call; one further into a sentence talks about a route and never calls.
 */
export const CALL_WINDOW_WORDS = 3;

const CALL_WORD = /^[@#][\p{L}\p{N}_-]{1,32}$/u;
const TAG = /^#[\p{L}\p{N}_-]{1,32}$/u;
const PUNCT_ONLY = /^[\p{P}\p{S}]+$/u;
/** Quoted spans, never a call: double and curly quotes, guillemets, code spans and blocks. */
const QUOTED = [
    /```[\s\S]*?```/g,
    /`[^`\n]*`/g,
    /"[^"\n]*"/g,
    /\u201c[^\u201d]*\u201d/g,
    /\u2018[^\u2019]*\u2019/g,
    /\u00ab[^\u00bb]*\u00bb/g,
];

/**
 * The `@word`s and `#tag`s of a text in **call position**, lowercase, without trailing punctuation: the first one among
 * the first {@link CALL_WINDOW_WORDS} words with the ones right after it (`@dev #dev`), and the run of `#tag`s the text
 * ends with (only tags, spaces and punctuation after them). A trigger further into a sentence talks about a route
 * ("reply with #dev when you need it"), and one in quotes or backticks is quoted: neither is a call. A replied-to
 * message's text is never read here (it is not part of `text`). Leading mentions are left out before (see
 * {@link leadingMentions}). With `tail: false` only the leading ones: the words a sender opens with to call someone,
 * as an `@word` is read (a `#tag` closing a message is as often a plain hashtag, `#sale`).
 *
 * @param {string} text
 * @param {{tail?: boolean}} [o]
 * @returns {string[]}
 */
export function callWords(text, { tail: withTail = true } = {}) {
    let t = String(text ?? "");
    for (const q of QUOTED) t = t.replace(q, " ");
    const tokens = t
        .split(/\s+/u)
        .filter(Boolean)
        .map((w) => w.replace(/^[([{]+/u, "").replace(/[.,!?;:\u2026)\]}]+$/u, ""))
        .filter((w) => w && !PUNCT_ONLY.test(w));
    const out = [];
    let i = 0;
    while (i < tokens.length && i < CALL_WINDOW_WORDS && !CALL_WORD.test(tokens[i])) i++;
    if (i < CALL_WINDOW_WORDS) for (; i < tokens.length && CALL_WORD.test(tokens[i]); i++) out.push(tokens[i]);
    const tail = [];
    if (withTail) for (let j = tokens.length - 1; j >= i && TAG.test(tokens[j]); j--) tail.unshift(tokens[j]);
    return [...new Set([...out, ...tail].map((w) => w.toLowerCase()))];
}

/**
 * Whether a text calls a name (its words, {@link nameWords}): `@Name` or `#Name` among the first
 * {@link CALL_WINDOW_WORDS} words or `#Name` at the very end, or the plain name as the whole message or as its first
 * words followed by "," or ":" ("AI, …", "Shop AI: …"); a plain name that only starts a sentence ("AI là gì…") is the
 * sender's own words (owner, 2026-12-07). Never in quotes. A name of several words is matched word by word ("@Shop AI
 * hello") or with its words run together ("@ShopAI hello"); case and accents are ignored ({@link foldText}). Returns
 * null, or whether the call is the text's start and the text after it (`rest`), for taking it out like a trigger's
 * `strip`.
 *
 * @param {string} text
 * @param {string[]} name
 * @param {readonly string[]} [forms] - the signs that call ({@link CALL_FORMS}); the plain name always does
 * @returns {{first: boolean, rest: string}|null}
 */
export function nameCalled(text, name, forms = CALL_FORMS) {
    const words = foldWords(name);
    if (!words.length) return null;
    return nameCalledAs(text, words, forms) ?? (words.length > 1 ? nameCalledAs(text, [words.join("")], forms) : null);
}

/** {@link nameCalled} for one way to write the name, its words already folded. */
function nameCalledAs(text, name, forms) {
    const original = String(text ?? "");
    let t = original;
    for (const q of QUOTED) t = t.replace(q, " ");
    const tokens = foldText(t).split(/\s+/u).filter(Boolean);
    const k = name.length;
    const fits = (i, sign, colon) => {
        if (i + k > tokens.length) return false;
        for (let j = 0; j < k; j++) {
            let w = tokens[i + j];
            if (j === 0) {
                w = w.replace(/^[([{]+/u, "");
                if (sign) {
                    if (w[0] !== sign) return false;
                    w = w.slice(1);
                }
            }
            if (j === k - 1 && colon) {
                // The plain name: the whole message (end punctuation allowed), or followed by "," or ":".
                const whole = i + k === tokens.length;
                const m = /^(.*?)([,:]|[.!?\u2026]*)$/u.exec(w);
                if (!m || (!whole && !/[,:]/.test(m[2]))) return false;
                w = m[1];
            } else if (j === k - 1) w = w.replace(/[.,!?;:\u2026)\]}]+$/u, "");
            if (w !== name[j]) return false;
        }
        return true;
    };
    const restAfter = () => {
        // The original's first words, compared folded: an accent may take one character or two there.
        const m = new RegExp(`^\\s*(\\S+(?:\\s+\\S+){${k - 1}})\\s*`, "u").exec(original);
        const esc = name.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
        const called = m && new RegExp(`^[([{]*[@#]?${esc}[:,.!?]*$`, "u").test(foldText(m[1]));
        return called ? original.slice(m[0].length) : original;
    };
    if (fits(0, "", true)) return { first: true, rest: restAfter() };
    for (let i = 0; i < Math.min(CALL_WINDOW_WORDS, tokens.length); i++)
        if ((forms.includes("@") && fits(i, "@", false)) || (forms.includes("#") && fits(i, "#", false)))
            return { first: i === 0, rest: i === 0 ? restAfter() : original };
    if (forms.includes("#") && k <= tokens.length && fits(tokens.length - k, "#", false))
        return { first: false, rest: original };
    return null;
}

/**
 * The name of this account's responders a group message calls in a typed form (`@Name`/`#Name` in call position,
 * `#Name` anywhere outside quotes, the plain name as the whole message or followed by "," or ":"; a responder's own
 * forms, {@link nameCalled}) when another owner's assistant in that group goes by the same name (`others`, their
 * words, {@link nameWords}; "Shop AI" and "#ShopAI" are one name, and so are "Bé Na" and "Be Na"):
 * `{name}`, its words joined by a space, or null.
 * Both accounts' assistants answer to such a call, so it calls neither (owner, 2026-12-22).
 *
 * @param {string} text - the call text
 * @param {{others?: Array<string[]>, mine?: Array<[string, string[]]>, calls?: string[],
 *   formsOf?: (slug: string) => readonly string[]}} o - `mine`: [responder short name, one of its names' words]
 * @returns {{name: string}|null}
 */
export function ambiguousCall(text, { others = [], mine = [], calls = callWords(text), formsOf = () => CALL_FORMS }) {
    const valid = (n) => Array.isArray(n) && n.length > 0 && n.every((w) => typeof w === "string" && w);
    const theirs = (Array.isArray(others) ? others : []).filter(valid);
    if (!theirs.length) return null;
    const oneWord = (n) => foldWords(n).join("");
    const joined = new Set(theirs.map(oneWord).filter(Boolean));
    for (const [slug, n] of mine) {
        if (!valid(n) || !joined.has(oneWord(n))) continue;
        const forms = formsOf(slug);
        const typed =
            Boolean(nameCalled(text, n, forms)) ||
            (forms.includes("#") && tagCalledAnywhere(text, n)) ||
            calls.some((w) => forms.includes(w[0]) && foldText(bareWord(w)) === oneWord(n));
        if (typed) return { name: n.join(" ") };
    }
    return null;
}

/**
 * The mentions a text starts with (Zalo's `{pos, len}` spans, people or the account, one after another with only
 * spaces or punctuation between): a quote-reply in a group starts with the quoted person's @Name. A call is read after
 * them.
 *
 * @param {string} text
 * @param {Array<{pos?: number, len?: number}>} mentions
 * @returns {Array<{pos: number, len: number}>}
 */
export function leadingMentions(text, mentions) {
    const s = String(text ?? "");
    const spans = (Array.isArray(mentions) ? mentions : [])
        .filter((m) => Number.isInteger(m?.pos) && Number.isInteger(m?.len) && m.pos >= 0 && m.len > 0)
        .sort((a, b) => a.pos - b.pos);
    const out = [];
    let at = 0;
    for (const m of spans) {
        if (m.pos < at) continue;
        if (!/^[\s\p{P}]*$/u.test(s.slice(at, m.pos))) break;
        out.push(m);
        at = m.pos + m.len;
    }
    return out;
}

/**
 * Whether a sender is the owner (rule 6, one owner list): the account itself, an id of `routing.owners`, an id found
 * for one of `routing.ownerPhones` (`ownerIds`), or on a Zalo Bot the sender its owner list names (`bot:<name>:<id>`
 * in `routing.owners`, or the bot's own `owners` setting, passed as `botOwner`).
 *
 * @param {object} msg - {senderId, isSelf, channel?: {kind, bot}}
 * @param {{cfg: object, ownerIds?: Set<string>, botOwner?: boolean}} ctx
 * @returns {boolean}
 */
export function isOwnerSender(msg, { cfg, ownerIds = null, botOwner = false } = {}) {
    if (msg?.isSelf) return true;
    const sender = msg?.senderId === undefined || msg?.senderId === null ? "" : String(msg.senderId);
    if (msg?.channel?.kind === "bot") {
        if (botOwner === true) return true;
        return Boolean(sender) && (cfg?.owners ?? []).includes(`bot:${msg.channel.bot}:${sender}`);
    }
    if (!sender) return false;
    return (cfg?.owners ?? []).includes(sender) || Boolean(ownerIds?.has?.(sender));
}

/**
 * Whether a message is an AI's, sent through one of the owner's other accounts: its sender is the owner by the owner
 * list (`routing.owners`, the ids found for `routing.ownerPhones`), never this account itself, and its text starts with
 * an AI mark: `🤖` (every default agent mark and the Companion's own), one of `routing.aiMarks` (the marks of the agents
 * on his other accounts) or one of this account's own agents' marks (`agentMarks`). Such a message is not the owner
 * calling: it calls nobody and opens no call, so two accounts of one owner in one conversation never wake each other's
 * agents (owner, 2026-12-07). What the owner types himself carries no mark and stays his.
 *
 * An account's own messages are told apart exactly (src/mcp/self-messages.js ownMessageOrigin, and `zalo_inbox`
 * `origin` for another program asking); another account's sends are known only to its own engine, so here the mark
 * that engine put on them decides.
 *
 * @param {object} msg - {senderId, isSelf, channel?, text?, caption?}
 * @param {{cfg: object, ownerIds?: Set<string>, agentMarks?: string[]}} ctx
 * @returns {boolean}
 */
export function aiFromOwnerAccount(msg, { cfg, ownerIds = null, agentMarks = [] } = {}) {
    if (!msg || msg.isSelf || msg.channel?.kind === "bot") return false;
    if (!isOwnerSender(msg, { cfg, ownerIds })) return false;
    const text =
        typeof msg.text === "string" && msg.text ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
    const head = text.trimStart();
    if (!head) return false;
    const marks = [AI_MARK, ...(cfg?.aiMarks ?? []), ...(agentMarks ?? [])];
    return marks.some((m) => typeof m === "string" && m.trim() !== "" && head.startsWith(m.trim()));
}

/**
 * Which handler gets one incoming message, and why. A message that calls a responder goes to it: a route's trigger
 * (`@word` or `#word` in call position ({@link callWords}: among the first words, or tags at the end; never further
 * into a sentence or in quotes), or a plain word first), the Companion's call names (`callNames`), or a reply quoting a
 * message of the responder (or one routed to it). A routed agent is called by its routes' triggers only: its short name
 * and any call names listed for it call nobody (owner, 2026-12-22). Words that name two or more different responders
 * call none of them.
 *
 * Typed calls (owner, 2026-12-22, restoring 2026-11-29): in a group, from anyone but the account itself (the owner's
 * other accounts included), a trigger, a call name or a `#word` counts only when the message carries a real Zalo
 * mention of the account (`@Account #dev …`); its tag is left out before the call is read (`ctx.bareText`). Typed on
 * the account itself, the trigger alone calls. In a DM no mention is needed, and anyone may call: the Companion
 * (Behaviour decides what it may do for him, by the level on `call`), an agent when its route's trigger `who` lets the
 * sender use it. A typed call that does not count leaves the message an uncalled one. With no call, the route rules
 * decide: the table, a Zalo Bot's own handler, then the default route.
 *
 * The account's own messages typed on a device (`ctx.ownCallsOnly`) are routed only when they call a responder; any
 * other is the owner talking to people, and goes to nobody.
 *
 * In a group (owner, 2026-12-13: one account per person, several accounts of one owner, accounts of different owners,
 * in any mix, each Companion answers only what is addressed to its account): after this account's own calls, a reply
 * quoting a message one of its agents sent goes to that agent (`by: "reply"`, before any mention; owner, 2026-12-21;
 * the owner's own reply calls only that way, never by quoting his own message or a person's, and in a DM, typed on
 * the account itself, never by a quote at all: there only an explicit call counts, R1);
 * then a real Zalo mention of this account (`ctx.mentions` holding `ctx.ownId`, never the sender's own id) calls its
 * Companion when `routing.mentionCalls.self` allows it (another person's @All when `mentionCalls.all` does, never the
 * owner's own; `by: "mention"`); then a
 * reply quoting a message that called one of its responders. A message addressed elsewhere (a leading mention of another user, an `@word` in call position
 * or a `#word` naming none of this account's responders, a call to a name of one of the owner's other accounts or of
 * another user's assistant known in the group, `ctx.peerNames`, its plain name too) goes
 * to nobody (`by: "elsewhere"`) and never to the table's untriggered routes or the default; so does any other message
 * from the owner (`by: "own"`), whichever of his accounts sent it. A typed call (`@`, `#`, plain) of a name another
 * owner's assistant in the group goes by too (`ctx.foreignNames`) calls none of this account's responders: the message
 * goes on as an uncalled one and the decision carries `ambiguous: {name}` (owner, 2026-12-22).
 *
 * @param {object} msg - a normalized message: threadId, threadType (dm|group), senderId, text, type, replyTo, isSelf
 * @param {object} ctx
 * @param {object} ctx.cfg - checked routing settings ({@link checkRouting})
 * @param {Array<object>} ctx.agents - checked agents (src/core/routing-policy.js)
 * @param {boolean} [ctx.myDocuments] - the message is in the account's own My Documents
 * @param {boolean} [ctx.mentionsMe] - the message mentions the account (or @All) in a group
 * @param {string|null} [ctx.bareText] - a group message's text without the account's tag (its calls are read there)
 * @param {string|null} [ctx.botTarget] - a Zalo Bot message whose bot's handler names an agent: that agent, the
 *   bot's route when no call and no rule of the table takes the message
 * @param {boolean} [ctx.botOwner] - a Zalo Bot message from the sender its bot's settings name as the owner
 * @param {string|null} [ctx.botFollowUp] - a Zalo Bot message whose sender an agent answered in that chat within the
 *   bot's follow-up window (src/core/zbot/channel.js): that agent, when nothing calls anyone (`by: "followUp"`, RTE-41)
 * @param {boolean} [ctx.ownCallsOnly] - the account's own message typed on a device, outside My Documents
 * @param {string|null} [ctx.ownId] - this account's own user id (a group mention of it calls its Companion)
 * @param {Array<{uid?: string, pos?: number, len?: number}>} [ctx.mentions] - the message's Zalo mention spans, with
 *   the user each names (`-1`: @All)
 * @param {Array<string[]>} [ctx.peerNames] - in a group, the names (their words, {@link nameWords}) other users'
 *   assistants go by there: calling one of them in call position, plain name included, addresses the message elsewhere
 * @param {Array<string[]>} [ctx.foreignNames] - of those, the ones of assistants that are not the owner's (another
 *   owner's account): one that is also a name of this account's responders makes a typed call of it ambiguous, a call
 *   of neither (`ambiguous: {name}`, owner 2026-12-22); unset: `ctx.peerNames`
 * @param {Set<string>} [ctx.ownerIds] - the ids found for the owner's phone numbers
 * @param {string[]} [ctx.agentMarks] - the marks of the account's own agents ({@link aiFromOwnerAccount})
 * @param {{by: "owner"|"service", loop?: boolean}|null} [ctx.ai] - the message is an AI's sent through another account
 *   of the service: one of the owner's (`owner`: nobody, `by: "ai"`) or anyone's (`service`: never the owner; with
 *   `loop`, an AI of this account answered one already since a person last wrote: nobody, `by: "aiLoop"`)
 * @param {number} [ctx.now]
 * @param {(threadId: string) => Array<{id?: string, text?: string}|string>} [ctx.labelsOf] - a conversation's Zalo
 *   labels (a DM's conversation id is the person's user id)
 * @param {Set<string>|null} [ctx.labelIds] - the ids of every Zalo label of the account (a label named by an id the
 *   account has never matches by its text)
 * @param {(phones: string[]) => Set<string>} [ctx.idsForPhones] - the ids this account sees for some phone numbers
 * @param {(msgId: string|null, cliMsgId?: string|null) => {agent: string|null, at: string}|null} [ctx.sentByOf] -
 *   which agent sent a message (its tracked send, by msgId or cliMsgId); the owner's reply calls only that way
 * @param {object} [ctx.state] - {routedMessage(msgId)}: the responder a message was routed to
 * @param {(slug: string) => {state: string, lastSeen?: string|null, since?: string}} [ctx.presenceOf]
 * @param {(slug: string) => {online: boolean, since: number}} [ctx.connectionOf] - a client agent's connection
 *   (src/mcp/agents.js connectionState); unset: every agent counts as connected
 * @returns {{to: string, by: string, ruleId: string|null, observers: string[], before?: string,
 *   reason?: "disabled", calledBy?: string, queued?: boolean, text?: string, owner: boolean, trace: string[],
 *   notice?: object, ambiguous?: {name: string}}} - `calledBy`: on a fallback, how the message reached the agent it
 *   was for (`trigger`, `mention`, `reply`, `rule`, …): the call it keeps
 */
export function decide(msg, ctx) {
    const { cfg, agents = [], now = Date.now(), labelsOf = () => [], sentByOf = () => null, state = {} } = ctx;
    const trace = [];
    // An AI's message through one of the owner's other accounts is not the owner calling, and calls nobody (below).
    // `ctx.ai`: the router found the message an AI's sent through another account of the service (src/mcp/ai-sends.js):
    // an AI is never the owner, and one of the owner's accounts, or an AI answering an AI again, calls nobody.
    const fromAi =
        ctx.ai?.by === "owner" || aiFromOwnerAccount(msg, { cfg, ownerIds: ctx.ownerIds, agentMarks: ctx.agentMarks });
    const fromOwner = !fromAi && !ctx.ai && isOwnerSender(msg, { cfg, ownerIds: ctx.ownerIds, botOwner: ctx.botOwner });
    const thread = String(msg.threadId);
    const labelIds = ctx.labelIds ?? null;
    // The sender as a person: a group message's sender, a DM's other person.
    const senderId =
        msg.senderId !== undefined && msg.senderId !== null && msg.senderId !== ""
            ? String(msg.senderId)
            : msg.threadType === "dm"
              ? thread
              : null;
    const isPerson = (users = [], phones = []) =>
        Boolean(senderId) &&
        (users.includes(senderId) ||
            (phones.length > 0 && typeof ctx.idsForPhones === "function" && ctx.idsForPhones(phones).has(senderId)));
    // Whether the sender may use a trigger: the owner always; `anyone`; listed people; people with a label on their DM.
    const mayCall = (t) =>
        fromOwner ||
        t.who === "anyone" ||
        (t.who === "people" && isPerson(t.users, t.phones)) ||
        (t.who === "labels" && Boolean(senderId) && anyLabel(t.labels, labelsOf(senderId) ?? [], labelIds));
    // A typed call of a name another owner's assistant in this group goes by too (set below, step 1): no call, said here.
    let ambiguous = null;
    const result = (to, by, extra = {}) =>
        withFallback({ to, by, ruleId: null, observers: [], ...(ambiguous ? { ambiguous } : {}), ...extra });
    const agentOf = (slug) => agents.find((a) => a.slug === slug) ?? null;
    // The Companion's call names (its handle and call words): the only names that call (owner, 2026-12-22). A routed
    // agent is called by its routes' triggers only.
    const companionSlug = agents.find((a) => a.kind === "companion")?.slug ?? null;
    const companionNames =
        companionSlug && cfg.callNames?.[companionSlug] ? [[companionSlug, cfg.callNames[companionSlug]]] : [];

    // In a group: the message's real Zalo mentions (never the sender's own id) and whether one is of this account.
    const inGroup = msg.threadType === "group" && msg.channel?.kind !== "bot" && !ctx.myDocuments;
    const ownId = ctx.ownId === undefined || ctx.ownId === null || ctx.ownId === "" ? null : String(ctx.ownId);
    const spans =
        inGroup && Array.isArray(ctx.mentions)
            ? ctx.mentions.filter((m) => m && m.uid !== undefined && m.uid !== null)
            : [];
    const mentioned = new Set(spans.map((m) => String(m.uid)).filter((u) => u !== senderId));
    const accountMentioned = Boolean(ownId) && mentioned.has(ownId);
    // A typed call (a trigger, a call name, a `#word`) counts in a group only after a real mention of the account,
    // unless the account itself sent it (owner, 2026-12-22, restoring 2026-11-29); in a DM always.
    const typedOk = !inGroup || msg.isSelf === true || Boolean(ctx.ownCallsOnly) || accountMentioned;

    // Whether an agent is turned off (by the owner, or past the plan's allowance): the only thing that stops a message
    // reaching it. Presence never does (owner, 2026-11-27).
    function turnedOff(agent) {
        const p = ctx.presenceOf ? ctx.presenceOf(agent.slug) : { state: "listening" };
        return !agent.enabled || p.state === "disabled";
    }

    // The account's Companion when it is on (not turned off by the owner or the plan), else null.
    function companionOn() {
        const c = agents.find((a) => a.kind === "companion") ?? null;
        return c && !turnedOff(c) ? c : null;
    }

    // A message for an agent stays with it. A `service` (the companion) is always ready. A `client` that is offline
    // (no open wait: ctx.connectionOf, src/mcp/agents.js connectionState) keeps it queued until it connects again, and
    // the sender is told once per conversation and absence (`notice.away`); no other agent answers in its place. Only
    // an agent turned off hands its message on: down the route's own fallback list as the owner wrote it, to the
    // default route's target, down the default route's list, and only then to the owner (human), who is always told.
    function withFallback(r) {
        r.trace = trace;
        r.owner = fromOwner;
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
        trace.push(`${a.slug} is turned off: fallback`);
        const route = r.ruleId ? cfg.routes.find((x) => x.id === r.ruleId) : null;
        // The message keeps the call it was (owner, 2026-12-22): `calledBy` is how it reached the agent it was for.
        const fell = (to, extra = {}) => ({
            ...r,
            before: r.to,
            to,
            by: "fallback",
            calledBy: r.by,
            reason: "disabled",
            notice: { owner: true },
            ...extra,
        });
        // The Companion, when it is on, takes the work of an agent turned off, right after the route's own fallback
        // list (owner, 2026-12-22: "if all routed agents are off, Companion takes the work automatically").
        const companion = companionOn()?.slug ?? null;
        const steps = [
            ...(route?.fallback ?? []),
            ...(companion ? [companion] : []),
            cfg.default.target,
            ...(cfg.default.fallback ?? []),
        ];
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

    // 0. Content Zalo withheld (a Zalo Bot's `message.unsupported.received`: a sender in a protected group): no text, so
    // never a call and never a turn for anyone; stored and listed with its `unsupported` flag.
    if (msg.unsupported === true || msg.type === "unsupported") {
        trace.push("content withheld by Zalo: never a call");
        return result("nobody", "unsupported");
    }

    // 0b. An AI's message through one of the owner's other accounts (an agent, his Companion, a rule's reply there):
    // never his call and never anyone's turn here, whatever it names or quotes, so his accounts never answer each other.
    if (fromAi) {
        trace.push("an AI's message from the owner's other account: never a call");
        return result("nobody", "ai");
    }
    if (ctx.ai?.loop) {
        trace.push("an AI's message answering an AI that was answered already: no AI-to-AI chain");
        return result("nobody", "aiLoop");
    }

    // 1. A call. In a group the account's tag, when there is one, is left out first (`@Account #dev …`); a call needs
    // no tag (owner, 2026-12-06).
    const callText = typeof ctx.bareText === "string" ? ctx.bareText : msg.text;
    const { word, rest } = leadingWord(callText ?? "");
    if (fromOwner && word === "@agents") {
        trace.push("@agents");
        return { ...result("system", "agents"), text: rest };
    }
    // `@end` from the owner (before 3.11 it ended the calls open here): kept as a word that calls nobody, so it never
    // reaches an agent named "end"; nothing is open to end any more.
    if (fromOwner && word === "@end") {
        trace.push("@end: nothing to end (no calls any more)");
        return result("system", "end");
    }
    // Only triggers in call position count (callWords: near the start, or tags at the end; never further into a
    // sentence, never in quotes).
    const calls = callWords(callText ?? "");
    const tags = calls.filter((w) => w.startsWith("#"));
    const ats = calls.filter((w) => w.startsWith("@"));
    // The forms a responder's own short name and call names call in (routing.callForms; both by default).
    const formsOf = (slug) => cfg.callForms?.[slug] ?? CALL_FORMS;
    // In a group where another owner's assistant goes by a name of one of this account's responders (both "AI"), a
    // typed "@AI …", "#AI" or "AI, …" calls neither (owner, 2026-12-22): none of this account's responders is called by
    // a name, a short name or a call name, and the message goes on as an uncalled one (`ambiguous` says which name).
    // A real mention of the account, a reply quoting one of its agents' messages and a route's own trigger still call;
    // so does the owner only by those.
    if (msg.threadType === "group" && msg.channel?.kind !== "bot" && !ctx.myDocuments)
        ambiguous = ambiguousCall(callText ?? "", {
            others: Array.isArray(ctx.foreignNames) ? ctx.foreignNames : ctx.peerNames,
            mine: companionNames.flatMap(([s, names]) => names.map((n) => [s, n])),
            calls,
            formsOf,
        });
    if (ambiguous) trace.push(`${ambiguous.name}: another user's assistant goes by this name too, not a call`);
    if (!typedOk) trace.push("a group message that does not mention the account: typed calls do not count");
    // The owner's own My Documents with a handler set (`cfg.myDocuments`): only a tagged message is for an agent; the
    // rest is his notes and files, observed only (owner, 2026-12-02).
    const md = ctx.myDocuments && cfg.myDocuments ? cfg.myDocuments : null;
    if (md && md.handler !== "routes") {
        const slug = md.handler.startsWith("agent:")
            ? md.handler.slice(6)
            : (agents.find((a) => a.kind === "companion")?.slug ?? null);
        if (slug) {
            // The call forms that work elsewhere for this agent (owner, 2026-12-09): its slug, its name of one word
            // or several, its call names and `words`; `@` in call position, `#` anywhere outside quotes, each only
            // when the agent's call forms (routing.callForms) include it; case and accents ignored.
            const tagged = myDocumentsCall(callText ?? "", {
                slug,
                agentName: agentOf(slug)?.name ?? null,
                words: md.words ?? [],
                names: md.names ?? [],
                callNames: cfg.callNames?.[slug] ?? [],
                forms: formsOf(slug),
            });
            if (tagged) {
                trace.push(`my documents: tagged for ${slug}`);
                return result(slug, "myDocuments");
            }
            trace.push("my documents: not tagged");
            return result("nobody", "myDocuments");
        }
        trace.push("my documents: no agent for the handler, the routes decide");
    }
    // The responders the call-position words name (a route's trigger). Two or more different
    // ones: the message talks about them, it calls none of them (owner, 2026-12-06).
    const isPlainTrigger = (t) => !t.forms?.some((f) => f === "@" || f === "#");
    const namedBy = (w, first) => {
        const out = new Set();
        const sign = w.startsWith("#") || w.startsWith("@") ? w[0] : "";
        const bare = bareWord(w);
        for (const r of cfg.routes) {
            if (!r.enabled || !r.match.trigger) continue;
            const t = r.match.trigger;
            if (sign && t.forms?.includes(sign) && triggerBares(t).includes(bare)) out.add(r.target);
            if (first && isPlainTrigger(t) && triggerPlains(t).some((p) => w === p || w === `${p}:`)) out.add(r.target);
        }
        return out;
    };
    const named = new Set([...namedBy(word, true), ...calls.flatMap((t) => [...namedBy(t, false)])]);
    const several = named.size > 1;
    // Whether the call-position words name anyone (a route, an agent, a call name): then a `#word` further on is not read.
    const callsNamedSomeone =
        named.size > 0 ||
        companionNames.some(([s, names]) => names.some((n) => nameCalled(callText ?? "", n, formsOf(s))));
    if (several) trace.push("several responders named: not a call");
    for (const r of several || !typedOk ? [] : cfg.routes) {
        if (!r.enabled || !r.match.trigger) continue;
        const t = r.match.trigger;
        const mayUse = mayCall(t);
        const lead = (x) => word === x || word === `${x}:`;
        // Any of the route's words (owner, 2026-12-08: a trigger is a list of words, like the Companion's names).
        const ws = triggerBares(t);
        const viaTag = t.forms?.includes("#") && ws.some((w) => tags.includes(`#${w}`));
        const viaAt = t.forms?.includes("@") && ws.some((w) => ats.includes(`@${w}`));
        const viaWord = isPlainTrigger(t) && triggerPlains(t).some(lead);
        const hit = viaTag || viaAt || viaWord;
        if (!hit || !mayUse || !otherConditions(r, { skipTrigger: true })) continue;
        trace.push(`trigger ${t.word} (${r.id})`);
        const out = result(r.target, "trigger", { ruleId: r.id, observers: r.observers });
        // A trigger that is the first word is taken out of the text (`strip`); one later on stays where it is.
        const isFirst = viaWord || ws.some((w) => lead(`@${w}`));
        return t.strip && !viaTag && isFirst ? { ...out, text: rest } : out;
    }
    // A routed agent's short name never calls (owner, 2026-12-22: it is its MCP address only). The Companion's call
    // names (its handle, "@AI", "Shop AI"; `callNames`) call it like a trigger, for anyone: what it may do for the sender
    // is the Behaviour rules' (the level on `call`).
    const byNameOff = several || Boolean(ambiguous) || !typedOk;
    for (const [slug, names] of byNameOff ? [] : companionNames) {
        if (!agentOf(slug)) continue;
        for (const name of names) {
            const hit = nameCalled(callText ?? "", name, formsOf(slug));
            if (!hit) continue;
            trace.push(`trigger ${name.join(" ")} (${slug}'s name)`);
            return hit.first ? { ...result(slug, "trigger"), text: hit.rest } : result(slug, "trigger");
        }
    }
    // 1b. `#word` anywhere in the message (owner, 2026-12-08: "#dev can be anywhere"), when nothing in call position
    // named a responder: a route's word in its `#` form, the Companion's call name ("#AI", "#Shop AI"). Never in
    // quotes; two or more different responders named that way call none of them; the caller must be allowed as above.
    if (!several && !callsNamedSomeone && typedOk) {
        const anywhere = hashtagsOutsideQuotes(callText ?? "");
        const hits = new Map();
        for (const r of anywhere.length ? cfg.routes : []) {
            if (!r.enabled || !r.match.trigger || !r.match.trigger.forms?.includes("#")) continue;
            if (!triggerBares(r.match.trigger).some((w) => anywhere.includes(`#${w}`))) continue;
            if (!mayCall(r.match.trigger) || !otherConditions(r, { skipTrigger: true })) continue;
            if (!hits.has(r.target)) hits.set(r.target, r);
        }
        // A route's own word stays that route's: beside one, the Companion is named only by its name as written.
        const exact = hits.size > 0;
        for (const [slug, names] of anywhere.length && !ambiguous ? companionNames : []) {
            if (!agentOf(slug) || !formsOf(slug).includes("#") || hits.has(slug)) continue;
            if (names.some((n) => tagCalledAnywhere(callText ?? "", n, { exact }))) hits.set(slug, null);
        }
        if (hits.size > 1) trace.push("#words anywhere name several responders: not a call");
        else if (hits.size === 1) {
            const [[to, r]] = [...hits];
            trace.push(`trigger #${to} anywhere${r ? ` (${r.id})` : ""}`);
            return r ? result(to, "trigger", { ruleId: r.id, observers: r.observers }) : result(to, "trigger");
        }
    }
    // My Documents by the routes: a route's trigger or `@<agent>` (above), nothing else.
    if (md) {
        trace.push("my documents: no trigger");
        return result("nobody", "myDocuments");
    }

    // The message a reply quotes: one an agent of this account sent (`sentBy`, by the ids of its tracked send), or one
    // that called a responder. The owner's own reply (his account, his other ids) calls an agent only by quoting a
    // message that agent sent: the owner and his agents share the account, so a quote of his own message, or of a
    // person's message that called the Companion (a mention of him, a tag), is him answering people, never a call
    // (owner, 2026-12-21: his Companion answered his reply to another user in a group).
    const qid = msg.replyTo?.msgId ? String(msg.replyTo.msgId) : null;
    const qcli = msg.replyTo?.cliMsgId ? String(msg.replyTo.cliMsgId) : null;
    const routedTo = qid && !fromOwner ? (state.routedMessage?.(qid) ?? null) : null;
    const calledIt = Boolean(routedTo) && (!routedTo.by || CALL_KINDS.has(routedTo.by));
    // R1 (owner, 2026-12-22): in a DM, the account's own quote of a responder's message is the owner answering the
    // person there, never a call; only an explicit call (above) counts.
    const ownDmQuote =
        (msg.isSelf === true || Boolean(ctx.ownCallsOnly)) &&
        msg.threadType === "dm" &&
        msg.channel?.kind !== "bot" &&
        !ctx.myDocuments;
    const sentByAgent = (qid || qcli) && !ownDmQuote ? sentByOf(qid, qcli) : null;
    const quoted = sentByAgent ?? (calledIt ? routedTo : null);
    const quotedAgent = quoted?.agent && !several ? agentOf(quoted.agent) : null;
    const replyCall = Boolean(quotedAgent) && !(quotedAgent.since && Date.parse(quoted.at) < quotedAgent.since);

    // 1b2. A reply to a message one of this account's agents sent answers that agent, even when it also mentions the
    // account (owner, 2026-12-21: people answer the agent that spoke to them with "@Account …" and no #tag): an explicit
    // call above still wins, a plain mention that quotes no agent's message still calls the Companion (1c).
    if (replyCall && sentByAgent) {
        trace.push(`reply to ${quoted.agent} (it sent the quoted message)`);
        return result(quoted.agent, "reply");
    }

    // 1c. A real Zalo mention of this account in a group calls its Companion, as its name would (owner, 2026-12-13):
    // only a mention span of the account's own id (a typed "@Name" without one is no mention), never a mention of the
    // sender's own id, and only when the account's setting says so (`self`, off by default: "Leave it to me"). Another
    // person's @All calls it when `all` says so (on by default): it reads the chat and may say nothing. The owner's own
    // @All, from any of his accounts, never calls (owner, 2026-12-22).
    const mc = cfg.mentionCalls ?? MENTION_CALLS_DEFAULTS;
    const allCalls = mc.all && mentioned.has("-1") && !fromOwner;
    if (inGroup && ((mc.self && accountMentioned) || allCalls)) {
        const c = companionOn();
        if (c) {
            trace.push(mc.self && accountMentioned ? "the account is mentioned" : "@All");
            return result(c.slug, "mention");
        }
        trace.push("the account is mentioned, but its Companion is off");
    }

    // 2. A reply quoting a responder's message, or a message that called it (the one carrying its `#tag`, or a reply to
    // it), is a new call to it. No time limit on the way back (owner, 2026-11-30). A message the table, a Zalo Bot's
    // handler or the default route gave it called nobody: quoting it is no call (someone answering a person by quoting
    // him does not call the agent that person's message went to); the routes decide such a reply like any message.
    // (Read above, before 1c: a reply to a message an agent sent is decided there.)
    if (replyCall) {
        trace.push(`reply to ${quoted.agent}`);
        return result(quoted.agent, "reply");
    }

    // The owner's own words to people are not for the responders: only his calls are routed.
    if (ctx.ownCallsOnly) {
        trace.push("the owner's own message, no call");
        return result("nobody", "own");
    }

    // 2b. In a group, a message addressed to someone else is nobody's here: never the table's untriggered routes (the
    // Behaviour's ones included) or the default (owner, 2026-12-13).
    if (inGroup) {
        const why = addressedElsewhere();
        if (why) {
            trace.push(`addressed elsewhere: ${why}`);
            return result("nobody", "elsewhere");
        }
        // Any other message from the owner (this account, another of his accounts, his other ids) is him talking to
        // people: only his calls, a mention of the account and a reply to a responder reach one.
        if (fromOwner) {
            trace.push("the owner's message in a group, no call");
            return result("nobody", "own");
        }
    }

    // 2c. A Zalo Bot chat keeps a follow-up with the agent that last answered this person there, within the bot's window
    // (owner, 2026-12-22, RTE-41): Zalo gives a bot no reply or quote data, so a message that calls nobody goes back to
    // that agent, before the table and the bot's handler. An explicit call (above) still wins; an agent turned off hands
    // it on as any message for it (the Companion first, `by: "fallback"`, `calledBy: "followUp"`).
    if (msg.channel?.kind === "bot" && ctx.botFollowUp && agentOf(ctx.botFollowUp)) {
        trace.push(`bot ${msg.channel.bot}: a follow-up of ${ctx.botFollowUp} (it answered this person here lately)`);
        return result(ctx.botFollowUp, "followUp");
    }

    /** Why a group message is addressed to someone else than this account's responders, or null. */
    function addressedElsewhere() {
        const lead = leadingMentions(msg.text ?? "", spans).find((m) => {
            const u = String(m.uid);
            return u !== ownId && u !== "-1" && u !== senderId;
        });
        if (lead) return "a mention of another user";
        // A word naming one of this account's responders (whoever may use it): then it is addressed here.
        const text = callText ?? "";
        const anyTags = hashtagsOutsideQuotes(text);
        const namesMine =
            Boolean(ambiguous) ||
            callsNamedSomeone ||
            anyTags.some((t) => namedBy(t, false).size > 0) ||
            companionNames.some(
                ([s, names]) => formsOf(s).includes("#") && names.some((n) => tagCalledAnywhere(text, n)),
            );
        if (namesMine) return null;
        if (ats.length) return `${ats[0]} names no responder of this account`;
        // Only a #word in call position, as an @word: a customer's hashtag in a sentence or at its end (`#order`,
        // `#sale`) is his own words and still takes the table and the default (owner, 2026-12-13).
        const leadTags = callWords(text, { tail: false }).filter((w) => w.startsWith("#"));
        if (leadTags.length) return `${leadTags[0]} names no responder of this account`;
        // A name of one of the owner's other accounts (routing.peers) that none of this account's responders has.
        for (const a of cfg.peers?.accounts ?? [])
            for (const n of a.names ?? [])
                if (nameCalled(text, n) || tagCalledAnywhere(text, n)) return `${n.join(" ")} calls another account`;
        // A name another user's assistant goes by in this group (`ctx.peerNames`, learned from its own messages): its
        // plain name in call position ("BotB, hi"), as its @ and # forms above (owner's open work 2.7).
        for (const n of Array.isArray(ctx.peerNames) ? ctx.peerNames : [])
            if (Array.isArray(n) && n.length && (nameCalled(text, n) || tagCalledAnywhere(text, n)))
                return `${n.join(" ")} calls another assistant`;
        return null;
    }

    // 3. The routes table.
    function otherConditions(r, { skipTrigger = false } = {}) {
        const m = r.match;
        if (!skipTrigger && m.trigger) return false;
        if (m.threads && !m.threads.includes(thread)) return false;
        if (m.threadType && m.threadType !== msg.threadType) return false;
        if (m.myDocuments !== undefined && m.myDocuments !== Boolean(ctx.myDocuments)) return false;
        if (m.channel && !m.channel.some((c) => channelMatches(c, msg))) return false;
        if ((m.senders && m.senders.length) || (m.senderPhones && m.senderPhones.length)) {
            const ok =
                (m.senders ?? []).some(
                    (s) => s === "anyone" || (s === "owner" ? fromOwner : String(msg.senderId) === s),
                ) || isPerson([], m.senderPhones ?? []);
            if (!ok) return false;
        }
        if (m.labels && m.labels.length && !anyLabel(m.labels, labelsOf(thread) ?? [], labelIds)) return false;
        if (m.kinds && m.kinds.length && !m.kinds.includes(kindOf(msg))) return false;
        if (m.mentionsAccount !== undefined && m.mentionsAccount !== Boolean(ctx.mentionsMe)) return false;
        if (m.window && !inWindow(m.window, now)) return false;
        return true;
    }
    // In a group, a message a route or the default gives to the very responder it names was a call of it all the same
    // (a sender no route lets call it by name, the default being that responder): it says so (`trigger`), so the
    // responder knows it was asked and one account of the owner's answers it (owner, 2026-12-13).
    const byName = (to) => (inGroup && !byNameOff && agentOf(to) && namesResponder(to) ? "trigger" : null);
    function namesResponder(slug) {
        const text = callText ?? "";
        if ([word, ...calls].some((w) => namedBy(w, w === word).has(slug))) return true;
        if (hashtagsOutsideQuotes(text).some((t) => namedBy(t, false).has(slug))) return true;
        const f = formsOf(slug);
        return (slug === companionSlug ? (cfg.callNames?.[slug] ?? []) : []).some(
            (n) => Boolean(nameCalled(text, n, f)) || (f.includes("#") && tagCalledAnywhere(text, n)),
        );
    }
    for (const r of cfg.routes) {
        if (!r.enabled || r.match.trigger || !otherConditions(r)) continue;
        trace.push(`rule ${r.id}`);
        const asCall = byName(r.target);
        if (asCall) trace.push(`${r.target} is named: a call`);
        return result(r.target, asCall ?? "rule", { ruleId: r.id, observers: r.observers });
    }

    // 4. A Zalo Bot's own handler (its "answers with"): a route like any other, after the calls and the table (rule 7).
    if (msg.channel?.kind === "bot" && ctx.botTarget) {
        trace.push(`bot ${msg.channel.bot}: handler ${ctx.botTarget}`);
        return result(ctx.botTarget, "bot");
    }

    // 4b. A Zalo Bot's message no call, rule or handler took goes to the account's Companion when it is on, whatever the
    // default target (owner, 2026-12-09): someone writing to the bot expects an answer, and the default route (the
    // owner in his Zalo apps, as a rule) never answers in a bot's conversation. With the Companion off, the default.
    if (msg.channel?.kind === "bot") {
        const c = companionOn();
        if (c) {
            trace.push(`bot ${msg.channel.bot}: no route takes it, the Companion answers`);
            return result(c.slug, "bot");
        }
    }

    // 5. The default route.
    trace.push("default");
    const asCall = byName(cfg.default.target);
    if (asCall) trace.push(`${cfg.default.target} is named: a call`);
    return result(cfg.default.target, asCall ?? "default");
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

/** How long a conversation stays in a staff member's inbox after the last message routed to him. */
export const STAFF_INBOX_MS = 7 * 24 * 3600_000;
/**
 * The ways a message calls a responder (a Companion's hand-off too): a reply quoting such a message calls it again. A
 * message a route of the table,
 * a Zalo Bot's handler or the default gave it is no call. (A message remembered before 3.9.2 has no `by` and counts.)
 */
export const CALL_KINDS = new Set(["trigger", "reply", "myDocuments", "mention", "handoff"]);

/** How long the responder a message was routed to is remembered (a reply quoting it goes back to it). */
export const ROUTED_MESSAGE_MS = 100 * 365 * 24 * 3600_000;

/**
 * What routing remembers of one account (in memory, saved by the daemon): the responder each message was routed to
 * (a reply quoting it is a new call to that responder) and each staff member's inbox (the conversations routed to him
 * lately). It grants nothing: who may use a conversation is the Behaviour rules' business (src/core/access.js).
 *
 * @param {{now?: () => number, onChange?: () => void}} [opts]
 */
export function createRoutingMemory({ now = Date.now, onChange = () => {} } = {}) {
    const routedMsgs = new Map(); // msgId -> {agent, at, until}
    const staff = new Map(); // `staff:<id>` -> Map(threadId -> until)
    const live = (m, k) => {
        const e = m.get(k);
        if (e && (e.until ?? e) <= now()) {
            m.delete(k);
            return null;
        }
        return e ?? null;
    };
    return {
        /**
         * Remember the responder a message was routed to and how (`by`, the decision's): a reply quoting it goes there
         * too when the message called it ({@link CALL_KINDS}).
         */
        noteMessage(msgId, agent, ms = ROUTED_MESSAGE_MS, by = null) {
            onChange();
            routedMsgs.set(String(msgId), {
                agent,
                at: new Date(now()).toISOString(),
                until: now() + ms,
                ...(by ? { by } : {}),
            });
            if (routedMsgs.size > 50_000) routedMsgs.delete(routedMsgs.keys().next().value);
        },
        /** The responder a message was routed to ({agent, at, by?}), or null. */
        routedMessage(msgId) {
            const e = live(routedMsgs, String(msgId));
            return e ? { agent: e.agent, at: e.at, ...(e.by ? { by: e.by } : {}) } : null;
        },
        /** A conversation routed to a staff member: in his inbox for a while. */
        noteStaff(staffKey, threadId, ms = STAFF_INBOX_MS) {
            onChange();
            if (!staff.has(staffKey)) staff.set(staffKey, new Map());
            staff.get(staffKey).set(String(threadId), now() + ms);
        },
        /** Whether a conversation is in a staff member's inbox. */
        staffHas(staffKey, threadId) {
            return (staff.get(staffKey)?.get(String(threadId)) ?? 0) > now();
        },
        /** A staff member's inbox: its conversations, with until when each stays there. */
        staffInbox(staffKey) {
            const t = now();
            return [...(staff.get(staffKey) ?? new Map())]
                .filter(([, until]) => until > t)
                .map(([threadId, until]) => ({ threadId, until: new Date(until).toISOString() }));
        },
        /**
         * Forget everything routed to an agent that left the account (owner, 2026-11-30). A later agent with the same
         * short name starts with none of it.
         *
         * @param {string} agent
         * @returns {boolean} whether anything was forgotten
         */
        forgetAgent(agent) {
            let changed = false;
            for (const [k, e] of routedMsgs) if (e.agent === agent && routedMsgs.delete(k)) changed = true;
            if (changed) onChange();
            return changed;
        },
        /** Every agent short name something is kept for. */
        agentsHeld() {
            return new Set([...routedMsgs.values()].map((e) => e.agent));
        },
        /** Everything still running, to save (expired entries are left out). */
        snapshot() {
            const t = now();
            const keep = (m) => [...m.entries()].filter(([, e]) => (e.until ?? e) > t);
            return {
                routedMsgs: keep(routedMsgs),
                staff: [...staff.entries()].map(([k, m]) => [k, keep(m)]),
            };
        },
        /**
         * Put a saved state back, leaving out what expired meanwhile. A state saved before 3.9 (`v: 1`) keeps only its
         * routed messages and staff conversations: its permanent conversation grants, claims, pauses and focus are
         * dropped. `v: 2` (3.9 to 3.11, with the open calls the daemon drops) and `v: 3` hold the same memory.
         */
        restore(snap) {
            if (!snap || ![1, 2, 3].includes(snap.v)) return;
            const t = now();
            const put = (m, list) => {
                for (const [k, e] of Array.isArray(list) ? list : []) if ((e?.until ?? e) > t) m.set(k, e);
            };
            put(routedMsgs, snap.routedMsgs);
            if (snap.v === 1) {
                // The staff inbox was the staff's permanent grants: kept, for the inbox's own time from now.
                for (const [a, list] of Array.isArray(snap.routed) ? snap.routed : []) {
                    if (!String(a).startsWith("staff:")) continue;
                    const m = new Map();
                    for (const [threadId, until] of Array.isArray(list) ? list : [])
                        if (until > t) m.set(String(threadId), t + STAFF_INBOX_MS);
                    if (m.size) staff.set(a, m);
                }
                return;
            }
            for (const [k, list] of Array.isArray(snap.staff) ? snap.staff : []) {
                const m = new Map();
                put(m, list);
                if (m.size) staff.set(k, m);
            }
        },
    };
}

/**
 * How each responder is called (owner, 2026-12-22): a routed agent by its enabled routes' trigger words, the Companion
 * by its call names (`callNames`, in its `callForms`). One entry per set of forms, the words once and the forms once
 * ("dev, code" with `@` or `#`); a plain word has no form.
 *
 * @param {string} slug
 * @param {object} cfg - checked routing settings ({@link checkRouting})
 * @param {{companion?: boolean}} [o] - the responder is the account's Companion
 * @returns {Array<{words: string[], forms: string[]}>}
 */
export function callWordsOf(slug, cfg, { companion = false } = {}) {
    const groups = new Map();
    const add = (word, forms) => {
        const key = forms.join("");
        if (!groups.has(key)) groups.set(key, { words: [], forms: [...forms] });
        const g = groups.get(key);
        if (word && !g.words.includes(word)) g.words.push(word);
    };
    for (const r of cfg?.routes ?? []) {
        if (!r.enabled || r.target !== slug || !r.match?.trigger) continue;
        const t = r.match.trigger;
        const forms = (t.forms ?? []).filter((f) => f === "@" || f === "#");
        if (forms.length) for (const w of triggerBares(t)) add(w, forms);
        else for (const w of triggerPlains(t)) add(w, []);
    }
    if (companion)
        for (const n of cfg?.callNames?.[slug] ?? []) add(n.join(" "), [...(cfg.callForms?.[slug] ?? CALL_FORMS)]);
    return [...groups.values()].filter((g) => g.words.length);
}

/**
 * The `@agents` answer: each agent, how it is called ({@link callWordsOf}) and its presence, for the owner reading it in
 * a Zalo app.
 *
 * @param {Array<{slug: string, name: string, kind?: string, presence?: {state: string}}>} agents
 * @param {string} lang - "vi" or "en"
 * @param {object|null} [cfg] - checked routing settings: the routes' triggers and the Companion's call names
 * @returns {string}
 */
export function agentsListText(agents, lang = "vi", cfg = null) {
    const en = lang === "en";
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
    }[en ? "en" : "vi"];
    const or = en ? " or " : " hoặc ";
    const head = en ? "Agents on this account:" : "Các trợ lý của tài khoản này:";
    const callsOf = (a) => {
        const list = callWordsOf(a.slug, cfg, { companion: a.kind === "companion" });
        if (!list.length) return en ? "no trigger" : "chưa có từ gọi";
        return list.map((g) => g.words.join(", ") + (g.forms.length ? ` · ${g.forms.join(or)}` : "")).join("; ");
    };
    const lines = agents.map(
        (a) => `• ${a.name} (${callsOf(a)}): ${state[a.presence?.state] ?? a.presence?.state ?? "?"}`,
    );
    const foot = en
        ? "Call one by its trigger (#dev). In a group, others tag the account first: @Account #dev. Each agent works " +
          "by the rules you set for the people in a conversation."
        : "Gọi một trợ lý bằng từ gọi của nó (#dev). Trong nhóm, người khác gắn thẻ tài khoản trước: @TàiKhoản #dev. " +
          "Mỗi trợ lý làm việc theo các quy tắc bạn đặt cho những người trong cuộc trò chuyện.";
    return [head, ...(lines.length ? lines : ["–"]), foot].join("\n");
}
