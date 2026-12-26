/**
 * Who read, and who was only sent, the account's own messages, for a history shown with `details`.
 *
 * Zalo tells a receipt for one message, and it stands for every message before it. The cache keeps how far each person
 * got (src/core/db.js `getReceipts`), so the people behind each message are worked out here, when they are asked for.
 */
import { getReceipts } from "./db.js";

const isId = (v) => /^\d+$/.test(String(v ?? ""));

/**
 * Add `seenBy` and `deliveredTo` (user ids; who read a message is only in `seenBy`) to the account's own messages. Each
 * is left out when nobody is known: receipts are kept from when the listener first saw them, and someone who hides their
 * seen status never comes.
 *
 * @template {{msgId?: unknown, senderId?: unknown, type?: string}} T
 * @param {T[]} messages - of one conversation, changed in place
 * @param {{threadId: string, ownId: string|null, details: boolean}} opts - without `details` nothing is added
 * @returns {T[]} the same messages
 */
export function withReceipts(messages, { threadId, ownId, details }) {
    if (!details || !ownId) return messages;
    let rows;
    try {
        rows = getReceipts(threadId).filter((r) => String(r.userId) !== String(ownId));
    } catch {
        return messages; // no database open in this process
    }
    const upTo = rows.map((r) => ({
        userId: String(r.userId),
        seen: isId(r.seenMsgId) ? BigInt(r.seenMsgId) : 0n,
        delivered: isId(r.deliveredMsgId) ? BigInt(r.deliveredMsgId) : 0n,
    }));
    if (!upTo.length) return messages;
    for (const m of messages) {
        if (m.type === "deleted" || !isId(m.msgId)) continue;
        if (String(m.senderId) !== String(ownId) && String(m.senderId) !== "0") continue; // Zalo writes 0 for "me"
        const id = BigInt(m.msgId);
        const seenBy = upTo.filter((r) => r.seen >= id).map((r) => r.userId);
        const deliveredTo = upTo.filter((r) => r.seen < id && r.delivered >= id).map((r) => r.userId);
        if (seenBy.length) m.seenBy = seenBy;
        if (deliveredTo.length) m.deliveredTo = deliveredTo;
    }
    return messages;
}
