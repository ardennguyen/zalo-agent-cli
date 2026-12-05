/**
 * The `conversation_gone` event: a conversation is no longer the account's to show. For the consumers of a daemon's
 * event stream and webhook (a companion keeping its own copy of the account's conversations), ids only:
 *
 *   {event: "conversation_gone", accountId, threadId, threadType: "dm"|"group", reason, at}
 *
 * `reason` is `deleted` (the conversation was deleted: live, on another device of the owner's, or found in the zCloud
 * queue; or by this server's own `zalo_conversation` `delete`), `disbanded` (the group was disbanded or dispersed),
 * `left` (the account left the group) or `removed` (the account was removed, or removed and blocked, from it). `at` is
 * the moment it happened (ISO-8601 UTC), as Zalo dated it when it did.
 *
 * Where the events go in a process: `mcp start` and `listen` install their sink (the webhook, the live buffer, stdout);
 * with none (a CLI command), the event is held, a few, and delivered when one is installed.
 */

/** Events held while no sink is installed, at most. */
export const HELD_CONVERSATION_GONE_MAX = 200;
/** The same conversation gone for the same reason again within this time is one event (an own action and its echo). */
export const CONVERSATION_GONE_DEDUP_MS = 60_000;

/** Why a group exit (./group-exit.js) is a conversation gone. */
const GROUP_EXIT_REASON = Object.freeze({
    leave: "left",
    removed: "removed",
    blocked: "removed",
    disbanded: "disbanded",
});
export const CONVERSATION_GONE_REASONS = Object.freeze(["deleted", "disbanded", "left", "removed"]);

let sink = null;
const held = [];
const recent = new Map(); // `${threadId}\n${reason}` -> when it was emitted

/**
 * Install where this process's `conversation_gone` events go (null: hold them).
 *
 * @param {((event: object) => void)|null} fn
 */
export function setConversationGoneSink(fn) {
    sink = typeof fn === "function" ? fn : null;
    if (!sink) return;
    for (const event of held.splice(0)) deliver(event);
}

function deliver(event) {
    if (!sink) {
        held.push(event);
        if (held.length > HELD_CONVERSATION_GONE_MAX) held.shift();
        return;
    }
    try {
        sink(event);
    } catch (e) {
        console.error(`[conversations] the conversation_gone sink failed: ${e?.message ?? e}`);
    }
}

/**
 * One `conversation_gone` event. Ids, a type, a reason word and a time: no name, no content.
 *
 * @param {{accountId?: string|null, threadId: string, threadType?: string|null, reason: string, at?: number|string}} e
 * @returns {object}
 */
export function conversationGoneEvent({ accountId = null, threadId, threadType = null, reason, at = Date.now() }) {
    if (!CONVERSATION_GONE_REASONS.includes(reason)) throw new Error(`not a conversation_gone reason: ${reason}`);
    const when = typeof at === "number" ? at : Date.parse(String(at));
    const type = threadType === "group" || threadType === "dm" ? threadType : null;
    return {
        event: "conversation_gone",
        ...(accountId ? { accountId: String(accountId) } : {}),
        threadId: String(threadId),
        ...(type ? { threadType: type } : {}),
        reason,
        at: new Date(Number.isFinite(when) && when > 0 ? when : Date.now()).toISOString(),
    };
}

/**
 * Emit a `conversation_gone` event to this process's sink, once per conversation and reason within
 * {@link CONVERSATION_GONE_DEDUP_MS}. Never throws.
 *
 * @param {Parameters<typeof conversationGoneEvent>[0]} e
 * @param {{now?: number}} [opts]
 * @returns {object|null} the event, or null when it was a repeat (or not one)
 */
export function emitConversationGone(e, { now = Date.now() } = {}) {
    let event;
    try {
        event = conversationGoneEvent(e);
    } catch (err) {
        console.error(`[conversations] ${err.message}`);
        return null;
    }
    const key = `${event.threadId}\n${event.reason}`;
    const last = recent.get(key);
    if (last !== undefined && now - last < CONVERSATION_GONE_DEDUP_MS) return null;
    recent.set(key, now);
    if (recent.size > 1000) for (const [k, t] of recent) if (now - t >= CONVERSATION_GONE_DEDUP_MS) recent.delete(k);
    deliver(event);
    return event;
}

/**
 * The `conversation_gone` reason of a group exit (./group-exit.js reasons), or null.
 *
 * @param {string} exitReason - leave, removed, blocked or disbanded
 * @returns {string|null}
 */
export function reasonOfGroupExit(exitReason) {
    return GROUP_EXIT_REASON[exitReason] ?? null;
}

/**
 * One `conversation_gone` event as a line for a person (ids only).
 *
 * @param {object} e
 * @returns {string}
 */
export function describeConversationGone(e) {
    const what = {
        deleted: "deleted",
        disbanded: "disbanded",
        left: "left by the account",
        removed: "the account was removed from it",
    }[e.reason];
    return `Conversation ${e.threadId}${e.threadType ? ` (${e.threadType})` : ""} gone: ${what ?? e.reason}`;
}

/**
 * The event as the MCP live buffer carries it (`type`, and `text` for a person).
 *
 * @param {object} e
 * @returns {object}
 */
export function conversationGoneSystemEvent(e) {
    return { type: "conversation_gone", ...e, text: describeConversationGone(e) };
}

/**
 * The sink `mcp start` installs: each event, with the account's id, to the webhook (the same signed receiver and
 * outbox as the message events) and to the live buffer as a system event (zalo_get_messages / zalo_wait_for_message);
 * one in a hidden chat goes nowhere unless the hidden-chats policy shows them.
 *
 * @param {object} o
 * @param {string} o.accountId
 * @param {{enqueue: (key: string|null, payload: object) => unknown}|null} [o.webhook]
 * @param {{pushSystem: (e: object) => void}|null} [o.buffer]
 * @param {(threadId: string) => boolean} [o.isHidden] - a hidden chat the policy leaves out
 * @param {(line: string) => void} [o.log]
 * @returns {(event: object) => void}
 */
export function daemonConversationGoneSink({ accountId, webhook = null, buffer = null, isHidden = () => false, log }) {
    return (e) => {
        const { event, accountId: own = accountId, ...rest } = e;
        const out = { event, accountId: String(own), ...rest };
        if (isHidden(out.threadId)) return;
        log?.(describeConversationGone(out));
        webhook?.enqueue(null, out);
        buffer?.pushSystem(conversationGoneSystemEvent(out));
    };
}

/** Forget what was emitted and held (tests). */
export function resetConversationGone() {
    recent.clear();
    held.splice(0);
    sink = null;
}
