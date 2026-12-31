/**
 * The Behaviour rules on every tool (src/core/access.js): what each tool call needs (`read`, `reply` or `full`, by tool
 * and action, {@link toolNeed}) and the conversations it names ({@link ROUTED_THREADS}). Each conversation named is
 * checked with the router's one access decision before the handler runs; a tool that names none acts account-wide (a
 * profile, a friend action, a lookup) and is checked as such ({@link ACCOUNT_TOOLS}); a list is filtered to what the
 * caller may read ({@link LIST_TOOLS}). A tool call answering a message (`forMsgId`) has that sender's rights in his
 * conversation, and outside it what his rule allows there (rule 5); one answering none has the owner's rights on an
 * owner connection (every signed-in one), and the rule for the people in the conversation on any other.
 *
 * A call that names a message, a poll or a reminder is checked against the conversation the local cache knows for it,
 * also when it names a conversation itself; one the cache does not know, with no conversation named, is refused unless
 * the caller has the owner's rights.
 */
import { NO_WORK_MESSAGE, NO_WORK_POWER } from "../core/agent-powers.js";
import { CONVERSATION_HELD } from "../core/conversation-holds.js";
import { readThreadIds } from "../core/hidden-chats.js";
import { readMessageId } from "../core/local-reads.js";
import { CONVERSATION_UNCHECKED, GROUP_NOT_OURS } from "./known-id-guard.js";

/** A value as a conversation id, or null. */
const id = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());
const list = (v) => (Array.isArray(v) ? v.map(id).filter(Boolean) : []);

/**
 * The conversations of a call that names a message: the `threadId` given and the cached message's own, which a tool
 * may act in by the message's id alone. `{unknown}` when neither is known.
 */
const ofMessage = (a, look, t = id(a.threadId)) => (t ? [t, ...sourcesOf(a, look).filter(known)] : sourcesOf(a, look));
const known = (t) => typeof t === "string";

/** The conversations the cached messages of `msgId` and `msgIds` are in, `{unknown}` for one the cache does not know. */
const sourcesOf = (a, look) => {
    const named = [id(a.msgId), ...list(a.msgIds)].filter(Boolean);
    return [...new Set(named.map((m) => id(look.messageThread(m)) ?? { unknown: `message ${m}` }))];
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
    zalo_forward_message: (a, look) => sourcesOf(a, look),
    zalo_reminder: (a, look) => {
        const t = id(a.threadId);
        const found = id(a.reminderId) ? list(look.reminderThreads(a.reminderId)) : [];
        // These two ask Zalo by the reminder's id alone: a conversation named beside it proves nothing.
        const byId = a.action === "info" || a.action === "responses";
        const how = "list the reminders of its conversation first";
        if (id(a.reminderId) && !found.length && (byId || !t))
            found.push({ unknown: `reminder ${a.reminderId}`, ...(byId && { how }) });
        return [...(t ? [t] : []), ...found];
    },
    zalo_note: (a, look) => {
        const [t, other] = [id(a.groupId), id(a.threadId)].filter(Boolean);
        return [...ofMessage(a, look, t), ...(other ? [other] : [])];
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
    zalo_read: (a, look) => [
        ...readThreadIds(a.args ?? {}, a.name),
        ...sourcesOf({ msgId: readMessageId(a.name, a.args) }, look),
    ],
    zalo_write: (a) => readThreadIds(a.args ?? {}, a.name),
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
    "packs",
    "pack",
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
    "suggestions",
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
 * people in the conversation do (a reminder, an answer to one, a note, a poll, a vote, an option, sharing a poll) is `reply`; changing or
 * removing what is there (edit, remove, lock, pinning a message) is `full`, and the ones Zalo asks about first stay
 * guarded (src/core/confirm-guard.js: `reminder remove`, `group note-remove`, `poll lock`). An action not listed needs `full`.
 * Reminders live in DMs and groups alike (their DM requests are the `oneone` ones, src/zalo/api/boards.js); notes and
 * polls are a group's only (their requests name a `group_id`).
 */
export const BOARD_ACTION_NEEDS = Object.freeze({
    zalo_reminder: Object.freeze({
        list: "read",
        info: "read",
        responses: "read",
        create: "reply",
        answer: "reply",
        edit: "full",
        remove: "full",
    }),
    zalo_note: Object.freeze({
        list: "read",
        create: "reply",
        edit: "full",
        remove: "full",
        pin_item: "full",
        unpin_item: "full",
        pin_message: "full",
        unpin_message: "full",
        pin_top: "full",
        star: "full",
        unstar: "full",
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
 * The calls an agent whose `work` power is off (src/core/agent-powers.js) never makes, answering a message or not: they
 * reach across conversations, or act on the account, where no conversation can be checked. (What needs `full` is
 * refused for it by the access decision already.)
 */
const WORK_ONLY = {
    zalo_sync: () => true,
    zalo_sync_status: () => true,
    zalo_cloud: () => true,
    zalo_official: () => true,
    zalo_write: () => true,
    // The raw reads name conversations and messages in many ways; only the public catalogs are nobody's.
    zalo_read: (a) => Boolean(a.name) && !/^(sticker|gif)-/.test(a.name),
    zalo_conversation: (a) => a.action === "auto_delete_status" || a.action === "hidden",
    // Who the owner's contacts are and when they are there, the groups shared with them, the owner's own devices.
    zalo_friend: (a) =>
        ["list", "online", "last_online", "common_groups", "close", "suggestions", "blocked"].includes(a.action),
    zalo_group: (a) => a.action === "invite_boxes",
    zalo_auto_reply: () => true,
    zalo_profile: (a) => !/avatar/.test(String(a.action)),
    // The files every caller uploaded, with the messages they went out in.
    zalo_file: (a) => a.action === "list",
};

/**
 * Whether a call is one only the `work` power allows, whatever conversation it names ({@link WORK_ONLY}).
 *
 * @param {string} tool
 * @param {object} [args]
 * @returns {boolean}
 */
export const isWorkOnly = (tool, args) => WORK_ONLY[tool]?.(args ?? {}) === true;

/**
 * The conversations the messages and reminders a call names are in, whatever conversation it says they are in: a tool
 * may act on the id alone. For an agent whose `work` power is off, besides {@link ROUTED_THREADS}.
 */
function threadsOfIds(a, look) {
    const out = [a.msgId, a.quoteMsgId, ...list(a.msgIds)].filter(id).map((m) => id(look.messageThread(m)));
    if (id(a.reminderId)) {
        const found = list(look.reminderThreads(a.reminderId));
        out.push(...(found.length ? found : [{ unknown: `reminder ${a.reminderId}` }]));
    }
    return out;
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
 * @param {boolean} [ctx.workOff] - the caller is an agent whose `work` power is off: what works across conversations is
 *   refused ({@link WORK_ONLY}), and every id it names is checked, not only the conversation
 * @returns {string|null} the error text (`CODE: message`)
 */
export function accessRefusal(tool, args, { check, look, limitedCode = null, workOff = false }) {
    if (workOff) {
        if (isWorkOnly(tool, args)) return `${NO_WORK_POWER}: ${NO_WORK_MESSAGE}`;
        // A send's conversation is the send guard's (trackAgentSend); a search's, when it names one, is checked here.
        const named = UNCHECKED_TOOLS.has(tool) ? [] : threadsOfIds(args ?? {}, look);
        if (tool === "zalo_search_messages") named.push(id(args?.threadId));
        for (const t of named.filter(Boolean)) {
            if (typeof t === "object") return `${NO_WORK_POWER}: ${NO_WORK_MESSAGE}`;
            const d = check(t, "read");
            if (!d.ok) return `${d.code}: ${d.message}`;
        }
    }
    if (tool === "zalo_send_message" || UNCHECKED_TOOLS.has(tool) || LIST_TOOLS.has(tool)) return null;
    // A conversation list (pinned, archived, muted, hidden) is filtered to what the caller may read, like the lists.
    if (tool === "zalo_conversation" && CONVERSATION_LISTS.has(args?.action)) return null;
    const need = toolNeed(tool, args ?? {});
    const names = ROUTED_THREADS[tool] ? ROUTED_THREADS[tool](args ?? {}, look) : [];
    const threads = names.filter((t) => t !== null && t !== undefined);
    for (const t of threads) {
        if (typeof t === "object") {
            if (!limitedCode) continue;
            if (limitedCode === CONVERSATION_HELD)
                return (
                    `${limitedCode}: a person has a conversation of this account, and it may be the one of ${t.unknown}, ` +
                    "which is not known here. Nothing was done; this says nothing about any other conversation."
                );
            return (
                `${limitedCode}: the conversation of ${t.unknown} is not known here, so its rule cannot be checked; ` +
                `${t.how ?? "name the conversation (threadId or groupId)"}.`
            );
        }
        // Without the `work` power a group's members and info are that group's own, message or not.
        const d = check(t, need, !workOff && NAME_READS(tool, need) ? { listing: true } : {});
        if (!d.ok) return `${d.code}: ${d.message}`;
    }
    if (!threads.length && (ACCOUNT_TOOLS.has(tool) || !ROUTED_THREADS[tool])) {
        const d = check(null, need);
        if (!d.ok) return `${d.code}: ${d.message}`;
    }
    return null;
}

/**
 * A `zalo_label` `list` reply whose labels name only the conversations the caller may list (a label names a group as
 * `g<id>`), for an agent whose `work` power is off.
 *
 * @param {object} body
 * @param {(threadId: string) => boolean} mayUse
 * @returns {object}
 */
export function routedLabels(body, mayUse) {
    if (!Array.isArray(body?.labelData)) return body;
    const keep = (c) => mayUse(String(c).replace(/^g/, ""));
    return {
        ...body,
        labelData: body.labelData.map((l) =>
            Array.isArray(l?.conversations) ? { ...l, conversations: l.conversations.filter(keep) } : l,
        ),
    };
}

/**
 * A zalo_conversation list reply (pinned, archived, muted, hidden) with only the conversations the caller may use:
 * `conversations` (ids or `{threadId}`), `otherTab` (ids), `threads` (`{threadId}`) or `data.items` (`{id}`); `count` follows.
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
    for (const k of ["conversations", "threads", "otherTab"]) {
        if (Array.isArray(out[k])) out[k] = out[k].filter(keep);
    }
    if (Array.isArray(out.data?.items)) out.data = { ...out.data, items: out.data.items.filter(keep) };
    if (typeof out.count === "number") {
        const listed = out.conversations ?? out.threads ?? out.data?.items;
        if (Array.isArray(listed)) out.count = listed.length;
    }
    return out;
}
