/**
 * The Behaviour rules on every tool (src/core/access.js): what each tool call needs (`read`, `reply` or `full`, by tool
 * and action, {@link toolNeed}) and the conversations it names ({@link ROUTED_THREADS}). Each conversation named is
 * checked with the router's one access decision before the handler runs; a tool that names none acts account-wide (a
 * profile, a friend action, a lookup) and is checked as such ({@link ACCOUNT_TOOLS}); a list is filtered to what the
 * caller may read ({@link LIST_TOOLS}). A tool call answering a message (`forMsgId`) has that sender's rights in his
 * conversation, and outside it what his rule allows there (rule 5); one answering none has the owner's rights on an
 * owner connection (every signed-in one), and the rule for the people in the conversation on any other.
 *
 * A call that names a message, a poll or a reminder without its conversation is checked against the conversation the
 * local cache knows for it; one the cache does not know is refused unless the caller has the owner's rights (it can
 * name the conversation).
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

/**
 * The calls that read only names (a group's members, its info), checked like a list of conversations: a connection
 * that names no message sees them where the rule for the people there allows reading, never any content.
 */
const NAME_READS = (tool, need) => need === "read" && (tool === "zalo_get_group_members" || tool === "zalo_group");

/** The zalo_conversation actions whose reply lists conversations: filtered to the caller's. */
export const CONVERSATION_LISTS = new Set(["pinned", "archived", "muted", "hidden"]);

/** The lists filtered to the conversations the caller may read (each item's `threadId`). */
export const LIST_TOOLS = new Set([
    "zalo_search_messages",
    "zalo_list_conversations",
    "zalo_list_threads",
    "zalo_search_threads",
]);

/**
 * Tools no access decision applies to: the caller's own message view (filtered by the router, `viewFilter`), its read
 * cursor, its own agent state and the upload store on this machine.
 */
export const UNCHECKED_TOOLS = new Set([
    "zalo_get_messages",
    "zalo_wait_for_message",
    "zalo_mark_read",
    "zalo_inbox",
    "zalo_file",
    "zalo_sync_status",
]);

/**
 * Tools (or calls of them) that act account-wide when they name no conversation: checked as outside every
 * conversation. Every tool not listed in {@link ROUTED_THREADS}, {@link LIST_TOOLS} or {@link UNCHECKED_TOOLS} is one.
 */
export const ACCOUNT_TOOLS = new Set([
    "zalo_lookup_user",
    "zalo_friend",
    "zalo_profile",
    "zalo_auto_reply",
    "zalo_quick_message",
    "zalo_catalog",
    "zalo_bank",
    "zalo_sticker",
    "zalo_link",
    "zalo_official",
    "zalo_cloud",
    "zalo_sync",
    "zalo_label",
    "zalo_group",
    "zalo_conversation",
    "zalo_reminder",
    "zalo_note",
    "zalo_poll",
    "zalo_read",
    "zalo_write",
    "zalo_coverage",
]);

/**
 * The actions that only read, on the tools that take an `action` (the board tools: {@link BOARD_ACTION_NEEDS}).
 * Anything else changes something (`full`).
 */
const READ_ACTIONS = new Set([
    "list",
    "get",
    "find",
    "search",
    "detail",
    "preview",
    "scan",
    "summary",
    "plan",
    "pinned",
    "archived",
    "muted",
    "hidden",
    "auto_delete_status",
    "online",
    "last_online",
    "common_groups",
    "blocked",
    "pending",
    "link_info",
    "link_preview",
    "invite_info",
    "invite_boxes",
    "members",
    "members_info",
    "info",
    "banks",
    "accounts",
    "products",
    "active",
    "devices",
    "usage",
    "avatars",
    "full_avatar",
    "avatar_url",
    "find_phones",
    "requests",
    "sent",
]);
/** The actions that are answering in a conversation (`reply`): showing as typing, marking it read. */
const REPLY_ACTIONS = new Set(["typing", "read", "seen"]);

/** What a tool always needs, when it takes no `action`. */
const TOOL_NEEDS = {
    zalo_send_message: "reply",
    zalo_forward_message: "reply",
    zalo_react: "reply",
    zalo_undo: "reply",
    zalo_get_history: "read",
    zalo_view_media: "read",
    zalo_get_group_members: "read",
    zalo_coverage: "read",
    zalo_lookup_user: "read",
    zalo_read: "read",
    zalo_write: "full",
    zalo_delete_message: "full",
    zalo_sync: "full",
    zalo_official: "full",
    zalo_list_threads: "read",
    zalo_list_conversations: "read",
    zalo_search_threads: "read",
    zalo_search_messages: "read",
};

/**
 * A conversation's board (reminders, notes, polls), action by action (owner, 2026-12-18: "Read and reply" includes
 * notes, polls and reminders; the actions that change or delete need more): reading it is `read`; adding to it as
 * people in the conversation do (a reminder, a note, a poll, a vote, an option, sharing a poll) is `reply`; changing or
 * removing what is there (edit, remove, lock, pinning a message) is `full`, and the ones Zalo asks about first stay
 * guarded (src/core/confirm-guard.js: `reminder remove`, `poll lock`). An action not listed needs `full`.
 * Reminders live in DMs and groups alike (their DM requests are the `oneone` ones, src/zalo/api/boards.js); notes and
 * polls are a group's only (their requests name a `group_id`).
 */
export const BOARD_ACTION_NEEDS = Object.freeze({
    zalo_reminder: Object.freeze({
        list: "read",
        info: "read",
        responses: "read",
        create: "reply",
        edit: "full",
        remove: "full",
    }),
    zalo_note: Object.freeze({
        list: "read",
        create: "reply",
        edit: "full",
        pin_message: "full",
        unpin_message: "full",
    }),
    zalo_poll: Object.freeze({
        info: "read",
        create: "reply",
        vote: "reply",
        unvote: "reply",
        add_options: "reply",
        share: "reply",
        lock: "full",
    }),
});

/**
 * What one tool call needs: `read`, `reply` or `full`.
 *
 * @param {string} tool
 * @param {object} [args]
 * @returns {"read"|"reply"|"full"}
 */
export function toolNeed(tool, args = {}) {
    if (TOOL_NEEDS[tool]) return TOOL_NEEDS[tool];
    const action = typeof args?.action === "string" ? args.action : null;
    if (!action) return "full";
    if (BOARD_ACTION_NEEDS[tool])
        return Object.hasOwn(BOARD_ACTION_NEEDS[tool], action) ? BOARD_ACTION_NEEDS[tool][action] : "full";
    if (REPLY_ACTIONS.has(action) && tool === "zalo_conversation") return "reply";
    if (tool === "zalo_profile" && action === "settings") return "read";
    if (tool === "zalo_profile" && action === "presence_resume") return "read";
    return READ_ACTIONS.has(action) ? "read" : "full";
}

/**
 * The refusal of a tool call the caller may not make, or null. Each conversation it names is checked; one it names
 * whose conversation the cache does not know is refused unless the caller has the owner's rights; a call naming none
 * is checked as account-wide when the tool acts account-wide.
 *
 * @param {string} tool
 * @param {object} args
 * @param {object} ctx
 * @param {(threadId: string|null, need: string, o?: {listing?: boolean}) => {ok: boolean, code?: string,
 *   message?: string}} ctx.check - the router's access decision for this caller (`listing`: names only)
 * @param {{messageThread: Function, pollThreads: Function, reminderThreads: Function}} ctx.look - the cache's lookups
 * @param {string|null} [ctx.limitedCode] - the code an unknown conversation is refused with (null: the caller has the
 *   owner's rights, nothing is refused for it)
 * @returns {string|null} the error text (`CODE: message`)
 */
export function accessRefusal(tool, args, { check, look, limitedCode = null }) {
    if (UNCHECKED_TOOLS.has(tool) || LIST_TOOLS.has(tool)) return null;
    // A conversation list (pinned, archived, muted, hidden) is filtered to what the caller may read, like the lists.
    if (tool === "zalo_conversation" && CONVERSATION_LISTS.has(args?.action)) return null;
    const need = toolNeed(tool, args ?? {});
    const names = ROUTED_THREADS[tool] ? ROUTED_THREADS[tool](args ?? {}, look) : [];
    const threads = names.filter((t) => t !== null && t !== undefined);
    for (const t of threads) {
        if (typeof t === "object") {
            if (!limitedCode) continue;
            return (
                `${limitedCode}: the conversation of ${t.unknown} is not known here, so its rule cannot be checked; ` +
                "name the conversation (threadId or groupId)."
            );
        }
        const d = check(t, need, NAME_READS(tool, need) ? { listing: true } : {});
        if (!d.ok) return `${d.code}: ${d.message}`;
    }
    if (!threads.length && (ACCOUNT_TOOLS.has(tool) || !ROUTED_THREADS[tool])) {
        const d = check(null, need);
        if (!d.ok) return `${d.code}: ${d.message}`;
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
