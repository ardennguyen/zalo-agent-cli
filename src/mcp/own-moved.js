/**
 * Tells the webhook receiver that one of the account's own messages was stored (`webhookOwnMoved`,
 * src/core/deploy-policy.js; off by default), so a chat client behind it knows which conversation to read again. The
 * webhook carries no own message otherwise.
 *
 * One event `own_moved`: `{event, accountId, threadId, threadType, at}`, ids only, never what was written, by whom it was
 * sent (a device or this engine) or the message's id. It goes to the webhook and to nothing else: not to the live buffer,
 * the notifier, the router or an agent, and it does not need `clientEvents`.
 *
 * - `stored`: a message of the account's own, once the cache holds it (a send through the engine too: its echo is what
 *   is stored).
 * - `recalled`: one of them recalled, once the cache says so.
 * - `recovered`: what a catch-up brought back, once per conversation, flagged `catchUp` and `recovered`, so the outbox
 *   sends it behind the live events.
 *
 * The watch filter applies; the noise filter (stickers, a lone emoji) does not, as it spares agents. A hidden chat's is
 * left out unless hidden chats are shown: an id is all it would carry.
 */

/**
 * @param {object} o
 * @param {string} o.accountId
 * @param {() => boolean} o.enabled - read at each event, so a policy change counts from the next one
 * @param {(threadId: string, threadType: "dm"|"group") => boolean} o.watches
 * @param {() => "exclude"|"contentless"|"include"} o.hiddenMode
 * @param {(threadId: string) => boolean} o.isHidden
 * @param {(key: string, payload: object) => void} o.enqueue - the webhook outbox; the key dedupes while an event waits
 * @returns {{stored: (msg: object) => boolean, recalled: (undo: object, applied: object) => boolean,
 *   recovered: (messages: Iterable<object>) => number}} whether, or how often, an event was queued
 */
export function createOwnMoved({ accountId, enabled, watches, hiddenMode, isHidden, enqueue }) {
    const isId = (v) => v !== undefined && v !== null && !["", "0"].includes(String(v));

    /** Keyed by the message, not the conversation: a second message while the first event is being sent is told too. */
    function tell(source, key, extra = {}) {
        const threadId = String(source.threadId ?? "");
        const threadType = source.isGroup || source.type === 1 ? "group" : "dm";
        if (!threadId || !watches(threadId, threadType)) return false;
        if (hiddenMode() !== "include" && isHidden(threadId)) return false;
        enqueue(key, {
            event: "own_moved",
            accountId: String(accountId),
            threadId,
            threadType,
            at: new Date().toISOString(),
            ...extra,
        });
        return true;
    }
    const idOf = (msg) => [msg.data?.msgId, msg.data?.cliMsgId].find(isId) ?? `${msg.threadId}:${msg.data?.ts ?? ""}`;

    return {
        stored(msg) {
            return Boolean(msg?.isSelf) && enabled() && tell(msg, `own:${idOf(msg)}`);
        },
        recalled(undo, applied) {
            if (!undo?.isSelf || !applied?.stored || !enabled()) return false;
            const c = undo.data?.content ?? {};
            const id =
                [applied.msgId, c.globalMsgId, c.cliMsgId].find(isId) ?? `${undo.threadId}:${undo.data?.ts ?? ""}`;
            return tell(undo, `own-recall:${id}`);
        },
        recovered(messages) {
            if (!enabled()) return 0;
            const last = new Map();
            for (const msg of messages) if (msg?.isSelf) last.set(String(msg.threadId), msg);
            let told = 0;
            for (const msg of last.values())
                if (tell(msg, `own:${idOf(msg)}`, { catchUp: true, recovered: true })) told++;
            return told;
        },
    };
}
