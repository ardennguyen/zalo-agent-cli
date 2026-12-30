/**
 * A message, a reminder, a poll or a note is in one conversation, and a call that names one is about that conversation,
 * whatever conversation it names beside it. These steps of the tool layer (./tool-layer.js) hold every caller to that:
 * a call whose `threadId` or `groupId` is not the conversation of what it names is refused, and a read about one of the
 * account's hidden chats is answered as the history of it is. The lists that go across conversations leave hidden
 * chats out. What a caller may do in a conversation at all is decided before (./routed-threads.js).
 */
import { conversationKey } from "../core/same-ids.js";
import { ROUTED_THREADS, UNCHECKED_TOOLS, toolNeed } from "./routed-threads.js";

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
    const add = (field, id, threads) => out.push({ field, id: String(id), threads: threads.filter(given).map(String) });
    for (const field of ["msgId", "quoteMsgId"])
        if (given(a[field])) add(field, a[field], [look.messageThread(a[field])]);
    if (Array.isArray(a.msgIds)) for (const m of a.msgIds) if (given(m)) add("msgIds", m, [look.messageThread(m)]);
    if (given(a.reminderId)) add("reminderId", a.reminderId, look.reminderThreads(a.reminderId) ?? []);
    if (given(a.pollId)) add("pollId", a.pollId, look.pollThreads(a.pollId) ?? []);
    if (tool === "zalo_note" && given(a.noteId)) add("noteId", a.noteId, board[itemKind(a)]?.(a.noteId) ?? []);
    return out;
}

/** The raw reads whose reply lists conversations the call did not name. */
const LISTING_READS = new Set(["blocksharing-list", "offline-check", "recent-searches", "group-quota-community"]);
/** The fields that name the conversation of an entry in such a list. */
const ENTRY_IDS = ["destId", "idTo", "toid", "toId", "tId", "threadId", "groupId", "grid", "userId", "uid", "id"];

/** A value without the entries (list elements, keys of an object by id) that are about a hidden chat. */
function withoutHiddenEntries(value, isHidden) {
    const hidden = (v) => (typeof v === "string" || typeof v === "number") && isHidden(v);
    if (Array.isArray(value))
        return value
            .filter((v) => !hidden(v) && !(v && typeof v === "object" && ENTRY_IDS.some((k) => hidden(v[k]))))
            .map((v) => withoutHiddenEntries(v, isHidden));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
        Object.entries(value)
            .filter(([k]) => !hidden(k))
            .map(([k, v]) => [k, withoutHiddenEntries(v, isHidden)]),
    );
}

/** What a reply that lists conversations leaves out, by tool; null: it lists none, or does so itself. */
function listFilter(tool, a) {
    if (tool === "zalo_read" && LISTING_READS.has(a.name)) return (body) => ["data", body.data];
    if (tool === "zalo_conversation" && a.action === "auto_delete_status") return (body) => ["data", body.data];
    if (tool === "zalo_label" && a.action === "list") return (body) => ["labelData", body.labelData];
    return null;
}

/** A label is no conversation, whatever its id: only what it lists is looked at. */
const withoutHiddenLabels = (labels, isHidden) =>
    Array.isArray(labels)
        ? labels.map((l) =>
              Array.isArray(l?.conversations)
                  ? { ...l, conversations: withoutHiddenEntries(l.conversations, isHidden) }
                  : l,
          )
        : labels;

/** An upload that went to a hidden chat, without where it went. */
const withoutHiddenUploads = (files, isHidden) =>
    Array.isArray(files)
        ? files.map((f) => (f?.sent?.threadId && isHidden(f.sent.threadId) ? { ...f, sent: { at: f.sent.at } } : f))
        : files;

/**
 * A read about a hidden chat is refused before anything is asked, and a list leaves hidden chats out.
 *
 * @param {object} deps
 * @param {object} deps.look - the cache's lookups ({@link ownConversations})
 * @param {(message: string) => object} deps.err - the tool error reply
 * @param {(threadId: string) => boolean} deps.isHidden - by the deployment's policy
 * @param {string} deps.hiddenText - what a read of a hidden chat is answered with
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
export function hiddenReadsMiddleware({ look, err, isHidden, hiddenText }) {
    const isAboutHidden = (tool, a) => {
        if (UNCHECKED_TOOLS.has(tool) || toolNeed(tool, a) !== "read") return false;
        const named = (ROUTED_THREADS[tool]?.(a, look) ?? []).filter((t) => typeof t === "string");
        return [...named, ...ownConversations(tool, a, look).flatMap((o) => o.threads)].some((t) => isHidden(t));
    };
    return {
        id: "hidden-reads",
        wrap:
            (name, handler) =>
            async (args, ...rest) => {
                const a = args ?? {};
                if (isAboutHidden(name, a)) return err(hiddenText);
                const result = await handler(args, ...rest);
                const uploads = name === "zalo_file" && a.action === "list";
                const pick = uploads ? (body) => ["files", body.files] : listFilter(name, a);
                if (!pick || result?.isError || result?.content?.[0]?.type !== "text") return result;
                let body;
                try {
                    body = JSON.parse(result.content[0].text);
                } catch {
                    return result;
                }
                const [field, value] = pick(body);
                if (value === undefined || value === null) return result;
                const without = uploads
                    ? withoutHiddenUploads
                    : name === "zalo_label"
                      ? withoutHiddenLabels
                      : withoutHiddenEntries;
                const text = JSON.stringify({ ...body, [field]: without(value, isHidden) });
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
        const targets = ["threadId", "groupId"].filter((k) => given(a[k]));
        if (!targets.length) return null;
        const self = new Set(["me", ...selfIds().filter(given).map(String)]);
        const key = (t) => (self.has(String(t).trim().toLowerCase()) ? "me" : conversationKey(t));
        for (const o of ownConversations(tool, a, look)) {
            if (!o.threads.length) continue;
            const wrong = targets.find((k) => !o.threads.some((t) => key(t) === key(a[k])));
            if (wrong)
                return (
                    `WRONG_CONVERSATION: ${o.field} ${o.id} is not in the conversation ${wrong} names (${a[wrong]}). ` +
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
