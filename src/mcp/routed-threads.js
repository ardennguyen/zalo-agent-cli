/**
 * Per-agent privacy on every tool that acts in a conversation (routing `isolation`): the conversations a call names,
 * per tool ({@link ROUTED_THREADS}), each checked with the router's grant (`mayRead`: routed to the agent, a route
 * naming it or its label, the default route's or a service's open conversation, an owner_access window). A call naming
 * one the caller may not use is refused `NOT_ROUTED` before its handler runs, whatever it would do there: read, react,
 * recall, delete, pin, mute, vote. The send tools have their own guard (router.guard) and are not listed here.
 *
 * A call that names a message, a poll or a reminder without its conversation is checked against the conversation the
 * local cache knows for it; one the cache does not know is refused under privacy (the caller can name the conversation).
 */
import { readThreadIds } from "../core/hidden-chats.js";
import { CONVERSATION_UNCHECKED, GROUP_NOT_OURS } from "./known-id-guard.js";

/** A value as a conversation id, or null. */
const id = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v));
const list = (v) => (Array.isArray(v) ? v.map(id).filter(Boolean) : []);

/**
 * The conversations a message names: the `threadId` given, else the cached message's. `{unknown}` when neither is
 * known.
 */
const ofMessage = (a, look, field = "threadId") => {
    const t = id(a[field]);
    if (t) return [t];
    if (!id(a.msgId)) return [];
    const found = id(look.messageThread(a.msgId));
    return found ? [found] : [{ unknown: `message ${a.msgId}` }];
};

/**
 * Per tool: the conversations its arguments name (strings), and `{unknown: what}` for an object whose conversation
 * the cache does not know. Every tool that acts in a conversation is listed, except the send tools.
 *
 * @type {Record<string, (a: object, look: {messageThread: Function, pollThreads: Function, reminderThreads: Function}) => Array<string|{unknown: string}>>}
 */
export const ROUTED_THREADS = {
    zalo_get_history: (a) => [id(a.threadId)],
    zalo_view_media: (a, look) => ofMessage(a, look),
    zalo_get_group_members: (a) => [id(a.groupId)],
    zalo_coverage: (a) => [id(a.threadId)],
    zalo_react: (a, look) => ofMessage(a, look),
    zalo_undo: (a, look) => ofMessage(a, look),
    zalo_delete_message: (a, look) => ofMessage(a, look),
    // The message forwarded must be one the caller may read; where it goes is the send guard's (trackAgentSend).
    zalo_forward_message: (a, look) => {
        if (!id(a.msgId)) return [];
        const found = id(look.messageThread(a.msgId));
        return [found ?? { unknown: `message ${a.msgId}` }];
    },
    zalo_reminder: (a, look) => {
        const t = id(a.threadId);
        if (t) return [t];
        if (!id(a.reminderId)) return [];
        const found = list(look.reminderThreads(a.reminderId));
        return found.length ? found : [{ unknown: `reminder ${a.reminderId}` }];
    },
    zalo_note: (a, look) => {
        const t = id(a.groupId) ?? id(a.threadId);
        if (t) return [t];
        return ofMessage(a, look);
    },
    zalo_poll: (a, look) => {
        const out = [];
        if (id(a.groupId)) out.push(id(a.groupId));
        if (id(a.pollId)) {
            const found = list(look.pollThreads(a.pollId));
            out.push(...(found.length ? found : [{ unknown: `poll ${a.pollId}` }]));
        }
        return out;
    },
    zalo_conversation: (a) => {
        // `forget` with `orphans` acts on every conversation the account no longer has: not one conversation's call.
        if (a.action === "forget" && a.orphans === true) return [{ unknown: "every orphaned conversation" }];
        if (CONVERSATION_UNCHECKED.has(a.action) && a.action !== "forget") return [];
        return [id(a.threadId), ...list(a.threadIds)];
    },
    zalo_group: (a) => [
        ...(GROUP_NOT_OURS.has(a.action) ? [] : [id(a.groupId)]),
        ...(a.action === "invite_to" ? list(a.groupIds) : []),
    ],
    zalo_label: (a) => (a.action === "assign" || a.action === "unassign" ? [id(a.threadId), ...list(a.threadIds)] : []),
    zalo_cloud: (a) => list(a.threadIds),
    zalo_sync: (a) => [id(a.threadId), ...list(a.threadIds)],
    zalo_read: (a) => readThreadIds(a.args ?? {}),
    zalo_write: (a) => readThreadIds(a.args ?? {}),
};

/** The zalo_conversation actions whose reply lists conversations: filtered to the caller's. */
export const CONVERSATION_LISTS = new Set(["pinned", "archived", "muted", "hidden"]);

/**
 * The refusal of a call naming a conversation the caller may not use, or null.
 *
 * @param {string} tool
 * @param {object} args
 * @param {object} ctx
 * @param {(threadId: string) => boolean} ctx.mayUse - the router's grant for this caller
 * @param {{messageThread: Function, pollThreads: Function, reminderThreads: Function}} ctx.look - the cache's lookups
 * @param {(threadId: string) => boolean} [ctx.isOwn] - My Documents (open to every agent, as sends there are)
 * @returns {string|null}
 */
export function routedRefusal(tool, args, { mayUse, look, isOwn = () => false }) {
    const names = ROUTED_THREADS[tool];
    if (!names) return null;
    for (const t of names(args ?? {}, look)) {
        if (t === null || t === undefined) continue;
        if (typeof t === "object") {
            return (
                `NOT_ROUTED: the conversation of ${t.unknown} is not known here, and only conversations routed to you ` +
                "may be used; name the conversation (threadId or groupId)."
            );
        }
        if (isOwn(t)) continue;
        if (!mayUse(t)) return "NOT_ROUTED: this conversation was not routed to you; nothing was done.";
    }
    return null;
}

/**
 * A zalo_conversation list reply (pinned, archived, muted, hidden) with only the conversations the caller may use:
 * `conversations` (ids or `{threadId}`), `threads` (`{threadId}`) or `data.items` (`{id}`); `count` follows.
 *
 * @param {object} body
 * @param {(threadId: string) => boolean} mayUse
 * @returns {object}
 */
export function routedConversationList(body, mayUse) {
    const keep = (x) => {
        const t = typeof x === "string" || typeof x === "number" ? x : (x?.threadId ?? x?.id ?? null);
        return t === null || t === undefined || mayUse(String(t));
    };
    const out = { ...body };
    for (const k of ["conversations", "threads"]) if (Array.isArray(out[k])) out[k] = out[k].filter(keep);
    if (Array.isArray(out.data?.items)) out.data = { ...out.data, items: out.data.items.filter(keep) };
    if (typeof out.count === "number") {
        const listed = out.conversations ?? out.threads ?? out.data?.items;
        if (Array.isArray(listed)) out.count = listed.length;
    }
    return out;
}
