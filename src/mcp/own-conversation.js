/**
 * A message, a reminder, a poll or a note is in one conversation, and a call that names one is about that conversation,
 * whatever conversation it names beside it. These steps of the tool layer (./tool-layer.js) hold every caller to that:
 * a call whose `threadId` or `groupId` is not the conversation of what it names is refused, and a call about one of the
 * account's hidden chats, a read or a write, is answered as the history of it is. The lists that go across
 * conversations leave hidden chats out. What a caller may do in a conversation at all is decided before (./routed-threads.js).
 */
import { conversationKey, rawMessages, rawPeople } from "../core/same-ids.js";
import { ROUTED_THREADS, UNCHECKED_TOOLS } from "./routed-threads.js";

const given = (v) => v !== undefined && v !== null && String(v).trim() !== "";

/** The conversations reminders were listed or made in by this process, by account and reminder; the oldest go first. */
const listed = new Map();
const LISTED_MAX = 20_000;

/**
 * Remember where reminders are: the cache knows only those a sync stored.
 *
 * @param {string|null} account
 * @param {string} threadId
 * @param {Array<object>} reminders - as Zalo's list or a new one gives them
 */
export function noteReminders(account, threadId, reminders) {
    for (const r of reminders) {
        const id = r?.reminderId ?? r?.id;
        if (!given(id)) continue;
        const key = `${account}:${id}`;
        listed.delete(key);
        listed.set(key, String(threadId));
        if (listed.size > LISTED_MAX) listed.delete(listed.keys().next().value);
    }
}

/**
 * @param {string|null} account
 * @param {string} reminderId
 * @returns {string[]} the conversation it was listed in, if it was
 */
export const listedReminderThreads = (account, reminderId) => {
    const t = listed.get(`${account}:${reminderId}`);
    return t === undefined ? [] : [t];
};

/** A conversation still stored under the phone's own id for it: which one it is at Zalo is not known here. */
const UNMATCHED = /^(oneone|group)\//;

/** The kind of board item a zalo_note call names by `noteId`. */
const itemKind = (a) => (a.kind === "poll" || a.kind === "reminder" ? a.kind : "note");

/**
 * What a call names by its own id, with the conversations the cache knows it in (none: not known here).
 *
 * @param {string} tool
 * @param {object} a
 * @param {{messageThread: Function, pollThreads: Function, reminderThreads: Function, noteThreads?: Function}} look
 * @returns {Array<{field: string, id: string, threads: string[]}>}
 */
export function ownConversations(tool, a, look) {
    const board = { poll: look.pollThreads, reminder: look.reminderThreads, note: look.noteThreads };
    const out = [];
    const add = (field, id, threads) =>
        out.push({ field, id: String(id), threads: threads.filter((t) => given(t) && !UNMATCHED.test(t)).map(String) });
    for (const field of ["msgId", "quoteMsgId"])
        if (given(a[field])) add(field, a[field], [look.messageThread(a[field])]);
    if (Array.isArray(a.msgIds)) for (const m of a.msgIds) if (given(m)) add("msgIds", m, [look.messageThread(m)]);
    if (tool === "zalo_write") for (const m of rawMessages(a.args)) add("msgs", m, [look.messageThread(m)]);
    if (given(a.reminderId)) add("reminderId", a.reminderId, look.reminderThreads(a.reminderId) ?? []);
    if (given(a.pollId)) add("pollId", a.pollId, look.pollThreads(a.pollId) ?? []);
    if (tool === "zalo_note" && given(a.noteId)) add("noteId", a.noteId, board[itemKind(a)]?.(a.noteId) ?? []);
    return out;
}

/** The raw reads whose reply lists conversations the call did not name. */
const LISTING_READS = new Set(["blocksharing-list", "offline-check", "recent-searches", "group-quota-community"]);
/** The fields that name the conversation of an entry in such a list. */
const ENTRY_IDS = ["destId", "idTo", "toid", "toId", "tId", "threadId", "groupId", "grid", "userId", "uid", "id"];

/** Text that is, or was meant to be, a list or an object. */
const LIST_TEXT = /^\s*[[{]/;
/** In JSON text: a string, or a bare number too long to be read without losing digits. */
const LONG_NUMBERS = /"(?:[^"\\]|\\.)*"|(?<![\d.])-?\b\d{16,}\b(?![.eE])/g;
/** What stands for a value that is left out. */
const GONE = Symbol("left out");

/**
 * The list or object a text holds, its long ids kept digit by digit; undefined: it cannot be opened.
 *
 * @param {string} text
 * @returns {any}
 */
function openText(text) {
    if (!LIST_TEXT.test(text)) return undefined;
    try {
        // Damaged text ends here: looking for its strings one by one would take seconds in a long one.
        JSON.parse(text);
        return JSON.parse(text.replace(LONG_NUMBERS, (m) => (m.startsWith('"') ? m : `"${m}"`)));
    } catch {
        return undefined;
    }
}

/** The ids a text or a number may name: it, and each long number in it. */
const idsIn = (v) => [String(v), ...(String(v).match(/\d{5,}/g) ?? [])];

/** Zalo gives some lists as JSON text: what `filter` makes of the opened one, as text again. */
function inText(text, filter) {
    const opened = openText(text);
    if (opened === undefined) return GONE;
    const kept = filter(opened);
    return kept === GONE ? GONE : JSON.stringify(kept);
}

/** The words searched for, beside the conversations found: text somebody typed, whatever it looks like. */
const WORDS = /keyword/i;

/**
 * One value without what is about a hidden chat, or GONE when all of it is, or when nobody can tell. Of `words`, only
 * text that names a hidden chat is looked into.
 */
function shown(value, isHidden, words = false) {
    if (typeof value === "number") return isHidden(value) ? GONE : value;
    if (typeof value === "string") {
        const named = () => idsIn(value).some((id) => isHidden(id));
        // A list that cannot be opened may name anyone; one without a digit names nobody.
        if (words ? named() : LIST_TEXT.test(value) && /\d/.test(value))
            return inText(value, (v) => shown(v, isHidden, words));
        return !words && named() ? GONE : value;
    }
    if (Array.isArray(value)) return value.map((v) => shown(v, isHidden, words)).filter((v) => v !== GONE);
    if (!value || typeof value !== "object") return value;
    const isId = (v) => (typeof v === "string" || typeof v === "number") && isHidden(v);
    if (ENTRY_IDS.some((k) => isId(value[k]))) return GONE;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([k]) => !isHidden(k))
            .map(([k, v]) => [k, shown(v, isHidden, words || WORDS.test(k))])
            .filter(([, v]) => v !== GONE),
    );
}

/** A value without the entries (list elements, keys of an object by id) that are about a hidden chat. */
function withoutHiddenEntries(value, isHidden) {
    const kept = shown(value, isHidden);
    return kept === GONE ? null : kept;
}

/** A label is no conversation, whatever its id: only what it lists is looked at. */
function labelsShown(labels, isHidden) {
    if (typeof labels === "string") return labels.trim() ? inText(labels, (v) => labelsShown(v, isHidden)) : labels;
    if (labels === undefined || labels === null) return labels;
    if (!Array.isArray(labels)) return GONE;
    return labels
        .map((l) => {
            if (!l || typeof l !== "object" || Array.isArray(l)) return shown(l, isHidden);
            const { id, text, ...rest } = l;
            const kept = shown(rest, isHidden);
            return kept === GONE
                ? GONE
                : { ...(id !== undefined && { id }), ...(text !== undefined && { text }), ...kept };
        })
        .filter((l) => l !== GONE);
}

function withoutHiddenLabels(labels, isHidden) {
    const kept = labelsShown(labels, isHidden);
    return kept === GONE ? null : kept;
}

/** Zalo's own answer to a label change, which may be the whole list, as a list or as JSON text. */
function withoutHiddenLabelAnswer(answer, isHidden) {
    if (typeof answer === "string") {
        const kept = answer.trim() ? inText(answer, (v) => withoutHiddenLabelAnswer(v, isHidden)) : answer;
        return kept === GONE ? null : kept;
    }
    if (Array.isArray(answer)) return withoutHiddenLabels(answer, isHidden);
    if (!answer || typeof answer !== "object") return answer;
    const { labelData, ...rest } = answer;
    const labels = labelsShown(labelData, isHidden);
    return {
        ...withoutHiddenEntries(rest, isHidden),
        ...(labels !== GONE && Object.hasOwn(answer, "labelData") && { labelData: labels }),
    };
}

/** An upload that went to a hidden chat, without where it went. */
const withoutHiddenUploads = (files, isHidden) =>
    Array.isArray(files)
        ? files.map((f) => (f?.sent?.threadId && isHidden(f.sent.threadId) ? { ...f, sent: { at: f.sent.at } } : f))
        : files;

/** By account: the conversations its label lists left out here, until one shows them. */
const leftOut = new Map();

/**
 * Remember which conversations a label list leaves out: a caller that writes the list back does not know them, also
 * when their chat stopped being hidden in between.
 *
 * @param {string|null} account
 * @param {object[]|undefined} labels - as Zalo gave them
 * @param {(conversation: string) => boolean} isHidden
 */
export function noteLabelsLeftOut(account, labels, isHidden) {
    if (!Array.isArray(labels)) return;
    const out = leftOut.get(account) ?? new Set();
    for (const c of labels.flatMap((l) => (Array.isArray(l?.conversations) ? l.conversations.map(String) : [])))
        if (isHidden(c)) out.add(c);
        else out.delete(c);
    leftOut.set(account, out);
}

/**
 * Whether the last label list left a conversation out.
 *
 * @param {string|null} account
 * @param {string} conversation - as a label names it
 * @returns {boolean}
 */
export const labelsLeftOut = (account, conversation) => leftOut.get(account)?.has(String(conversation)) === true;

/** What a reply that lists conversations leaves out: by field, how; null: it lists none, or does so itself. */
function listFilter(tool, a) {
    if (tool === "zalo_read" && LISTING_READS.has(a.name)) return { data: withoutHiddenEntries };
    if (tool === "zalo_write" && a.name === "recent-search-update") return { data: withoutHiddenEntries };
    if (tool === "zalo_write" && /^label-/.test(a.name ?? "")) return { data: withoutHiddenLabelAnswer };
    if (tool === "zalo_conversation" && a.action === "auto_delete_status") return { data: withoutHiddenEntries };
    if (tool === "zalo_file" && a.action === "list") return { files: withoutHiddenUploads };
    if (tool === "zalo_label")
        return {
            labelData: withoutHiddenLabels,
            conversations: withoutHiddenEntries,
            result: withoutHiddenLabelAnswer,
        };
    return null;
}

/** The search history came in a form that cannot be read: writing it back could lose entries. */
const UNKNOWN_HISTORY =
    "The search history as Zalo has it came in a form this server does not know, so it was not changed: what it holds " +
    "could be lost.";

/**
 * The search history to be written, with the hidden chats Zalo's current one has and its reader was not shown.
 *
 * @param {unknown} current - the reply of `recent-searches`
 * @param {Array<object>|string} wanted - `listRecent` as asked for
 * @param {(threadId: string) => boolean} isHidden
 * @param {(threadId: string) => number} typeOf - 0 a person, 1 a group, for an entry that does not say
 * @returns {Array<object>}
 * @throws {Error} when the current one is in a form nobody knows
 */
export function keepHiddenSearches(current, wanted, isHidden, typeOf) {
    const asked = typeof wanted === "string" ? (openText(wanted) ?? wanted) : wanted;
    const out = Array.isArray(asked) ? [...asked] : [asked];
    const there = new Set(out.map((x) => conversationKey(x?.id ?? x?.userId)));
    const keep = (id, entry) => {
        const key = conversationKey(id);
        if (there.has(key)) return;
        there.add(key);
        const says = Number(entry?.type) >= 0 || entry?.isGroup !== undefined;
        out.push({ ...entry, id: key, ...(!says && { type: typeOf(key) }) });
    };
    const hidden = (v) => (typeof v === "string" || typeof v === "number") && isHidden(v);
    const opened = (v) => (typeof v === "string" ? (openText(v) ?? v) : v);
    /** Whether a list was seen, and a text outside one: a history that is all text cannot be told from no history. */
    let lists = false;
    let text = false;
    const walk = (value) => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) lists = true;
        for (const [k, given] of Object.entries(value)) {
            if (WORDS.test(k)) continue;
            const v = opened(given);
            const object = v && typeof v === "object" && !Array.isArray(v);
            const field = object ? ENTRY_IDS.find((f) => hidden(v[f])) : undefined;
            if (!Array.isArray(value)) {
                if (/^g?\d+$/.test(k)) lists = true;
                else if (typeof v === "string" && v.trim() && k !== "version") text = true;
                // The list itself, as text that does not open.
                if (typeof v === "string" && /recent|convers/i.test(k) && !/^\d*$/.test(v.trim()))
                    throw new Error(UNKNOWN_HISTORY);
            }
            if (typeof v === "string" && LIST_TEXT.test(v) && /\d/.test(v)) throw new Error(UNKNOWN_HISTORY);
            if (field) keep(v[field], v);
            else if (Array.isArray(value) && hidden(v)) keep(v, {});
            else if (!Array.isArray(value) && hidden(k)) keep(k, object ? v : {});
            else walk(v);
        }
    };
    const now = opened(current);
    if (now !== null && now !== undefined && now !== "" && typeof now !== "object") throw new Error(UNKNOWN_HISTORY);
    walk(now);
    if (text && !lists) throw new Error(UNKNOWN_HISTORY);
    // One it names in a place not looked at above.
    const named = idsIn(JSON.stringify(now, (k, v) => (WORDS.test(k) ? undefined : v)) ?? "").filter((id) =>
        isHidden(id),
    );
    if (named.some((id) => !there.has(conversationKey(id)))) throw new Error(UNKNOWN_HISTORY);
    return out;
}

/** The arguments of a `mini-profiles` read without the people of hidden chats: they are not found. */
function withoutHiddenPeople(args, isHidden) {
    const ids = rawPeople({ ids: args?.ids }, "mini-profiles");
    const shown = ids.filter((id) => !isHidden(id));
    return shown.length === ids.length ? args : { ...args, ids: shown };
}

/** The `zalo_inbox` actions that hand on or show what is in a conversation, or have the assistant act on it. */
const INBOX_ABOUT = new Set(["assistant", "handoff", "brief"]);

/** What a call names beside the table of conversations (./routed-threads.js): where it writes, or what it is about. */
function alsoNamed(tool, a, look) {
    const out = [];
    // Where a forward goes; its source is what the table has.
    if (tool === "zalo_forward_message") out.push(a.threadId);
    // The words of a friend request go into the conversation with that person.
    if (tool === "zalo_friend" && a.action === "send") out.push(a.userId);
    if (tool === "zalo_inbox") {
        out.push(a.threadId);
        if (given(a.forMsgId)) out.push(look.messageThread(a.forMsgId));
        // The assistant's own tools name conversations each in its own way.
        if (a.args) out.push(...idsIn(JSON.stringify(a.args)).slice(1));
    }
    return out.filter(given).map(String);
}

/**
 * The calls that may name a hidden chat: hiding and showing one (its PIN page decides), syncing this machine's copy, and
 * the search history, which is written whole. Of `zalo_inbox`, only the actions of INBOX_ABOUT are about a conversation's
 * content. A send is checked where it goes out, so that one let through before the
 * chat was hidden is not refused (trackAgentSend, ./mcp-tools.js).
 */
const mayNameHidden = (tool, a) =>
    (UNCHECKED_TOOLS.has(tool) && !(tool === "zalo_inbox" && INBOX_ABOUT.has(a.action))) ||
    tool === "zalo_sync" ||
    tool === "zalo_send_message" ||
    (tool === "zalo_conversation" && /^(hide|unhide|hidden.*)$/.test(a.action ?? "")) ||
    (tool === "zalo_write" && a.name === "recent-search-update");

/**
 * A call about a hidden chat is refused before anything is asked, and a list leaves hidden chats out.
 *
 * @param {object} deps
 * @param {object} deps.look - the cache's lookups ({@link ownConversations})
 * @param {(message: string) => object} deps.err - the tool error reply
 * @param {() => (threadId: string) => boolean} deps.hiddenNow - which chats are hidden, by the deployment's policy as
 *   it is at that moment: asked once for a call and once for its reply, not once per id
 * @param {(threadId: string) => boolean} deps.isHiddenTarget - the same for one conversation a call names, `me` too
 * @param {() => boolean} deps.anyHidden - whether there is a chat it hides
 * @param {string} deps.hiddenText - what a call about a hidden chat is answered with
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
export function hiddenChatsMiddleware({ look, err, hiddenNow, isHiddenTarget, anyHidden, hiddenText }) {
    const isAboutHidden = (tool, a) => {
        if (mayNameHidden(tool, a)) return false;
        const named = (ROUTED_THREADS[tool]?.(a, look) ?? []).filter((t) => typeof t === "string");
        named.push(...alsoNamed(tool, a, look));
        return [...named, ...ownConversations(tool, a, look).flatMap((o) => o.threads)].some((t) => isHiddenTarget(t));
    };
    return {
        id: "hidden-chats",
        wrap:
            (name, handler) =>
            async (args, ...rest) => {
                if (!anyHidden()) return handler(args, ...rest);
                let a = args ?? {};
                if (name === "zalo_read" && a.name === "mini-profiles" && given(a.args?.ids)) {
                    const asked = withoutHiddenPeople(a.args, hiddenNow());
                    if (Array.isArray(asked.ids) && !asked.ids.length && asked !== a.args)
                        return { content: [{ type: "text", text: JSON.stringify({ name: a.name, data: {} }) }] };
                    a = { ...a, args: asked };
                }
                if (isAboutHidden(name, a)) return err(hiddenText);
                const result = await handler(a, ...rest);
                const filter = listFilter(name, a);
                if (!filter || result?.isError || result?.content?.[0]?.type !== "text") return result;
                let body;
                try {
                    body = JSON.parse(result.content[0].text);
                } catch {
                    return err("Zalo answered in a form this server cannot read; the answer is left out.");
                }
                const isHidden = hiddenNow();
                for (const [field, without] of Object.entries(filter))
                    if (body?.[field] !== undefined && body[field] !== null)
                        body[field] = without(body[field], isHidden);
                const text = JSON.stringify(body);
                return { ...result, content: [{ ...result.content[0], text }, ...result.content.slice(1)] };
            },
    };
}

/**
 * A call whose `threadId` or `groupId` is not the conversation of what it names is refused, whoever makes it. The
 * refusal does not say where it is.
 *
 * @param {object} deps
 * @param {object} deps.look - the cache's lookups ({@link ownConversations})
 * @param {(message: string) => object} deps.err - the tool error reply
 * @param {() => Array<string|null|undefined>} deps.selfIds - the ids of the account's chat with itself, beside `me`
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
export function ownConversationMiddleware({ look, err, selfIds }) {
    const refusal = (tool, a) => {
        // A forward's `threadId` is where it goes.
        if (tool === "zalo_forward_message") return null;
        // A raw recall names its conversation and its messages in `args`.
        const at = tool === "zalo_write" && rawMessages(a.args).length ? a.args : a;
        const targets = ["threadId", "groupId", ...(at === a ? [] : ["toId"])].filter((k) => given(at[k]));
        if (!targets.length) return null;
        const self = new Set(["me", ...selfIds().filter(given).map(String)]);
        const key = (t) => (self.has(String(t).trim().toLowerCase()) ? "me" : conversationKey(t));
        for (const o of ownConversations(tool, a, look)) {
            if (!o.threads.length) continue;
            const wrong = targets.find((k) => !o.threads.some((t) => key(t) === key(at[k])));
            if (wrong)
                return (
                    `WRONG_CONVERSATION: ${o.field} ${o.id} is not in the conversation ${wrong} names (${at[wrong]}). ` +
                    `Give the conversation it is in, or leave ${wrong} out where the tool allows it. Nothing was done.`
                );
        }
        return null;
    };
    return {
        id: "own-conversation",
        wrap:
            (name, handler) =>
            (args, ...rest) => {
                const refused = refusal(name, args ?? {});
                return refused ? err(refused) : handler(args, ...rest);
            },
    };
}
