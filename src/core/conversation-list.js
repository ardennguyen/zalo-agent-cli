/**
 * What a row of the conversation list shows besides its name: `zalo_list_conversations` and `conv recent --json` add the
 * same fields, read from the local cache with no request, each left out when the cache does not know it.
 */
import { parseRawData } from "./cached-message.js";
import { senderNameFields } from "./contact-names.js";
import { LIVE_GROUP_EVENT_PREFIX, newestMessages } from "./db.js";

/** The longest preview text, in characters. */
export const PREVIEW_CHARS = 120;
/** The uid of `@All`. */
const MENTION_ALL = "-1";

/**
 * The message a conversation's row shows: its newest one, as Zalo picks it (a system line of somebody leaving or being
 * removed, and a message deleted for this account only, are passed over; a recalled one is shown as recalled).
 *
 * @param {Iterable<object>} rows - the conversation's cached rows, newest first
 * @param {string} ownId
 * @returns {{msgId: string, senderId: string|null, senderName: string|null, fromMe: boolean, type: string,
 *   text: string, at: string|null}|null} `text`: one line, at most {@link PREVIEW_CHARS} characters, the type's name
 *   for a message without words
 */
export function previewOf(rows, ownId) {
    for (const row of rows) {
        // The listener's own record of a group event, which Zalo's list does not preview.
        if (String(row.msgId).startsWith(LIVE_GROUP_EVENT_PREFIX)) continue;
        const gone = row.type === "deleted";
        if (gone && parseRawData(row.raw_data).removedAs === "delete-for-me") continue;
        const type = row.type || "text";
        const line = String(row.text ?? "")
            .replace(/\s+/g, " ")
            .trim();
        const words = type !== "text" && (!line || /^\[[^\]]*\]$/.test(line)) ? null : line;
        const chars = [...(gone ? "recalled" : (words ?? type))];
        const senderId = row.senderId ? String(row.senderId) : null;
        const at = Number(row.timestamp);
        return {
            msgId: String(row.msgId),
            senderId,
            senderName: senderNameFields(row.senderId, row.senderName).senderName,
            fromMe: senderId !== null && senderId === String(ownId),
            type,
            text: chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS - 1).join("")}…` : chars.join(""),
            at: at > 0 ? new Date(at).toISOString() : null,
        };
    }
    return null;
}

/** Whether a message from somebody else names the account, or everyone. */
function mentionsMe(row, ownId) {
    const mentions = parseRawData(row.raw_data).mentions;
    return Array.isArray(mentions) && mentions.some((m) => [String(ownId), MENTION_ALL].includes(String(m?.uid ?? "")));
}

/** Whether one of the unread messages names the account: the newest rows are read until all unread ones were seen. */
function unreadMention(rows, ownId, read) {
    let left = read.unreadAfter;
    const mark = BigInt(read.lastReadMsgId);
    for (const row of rows) {
        if (left <= 0) return false;
        if (!/^\d+$/.test(row.msgId) || BigInt(row.msgId) <= mark) continue;
        if (row.type === "deleted" || String(row.senderId ?? "") === String(ownId)) continue;
        if (parseRawData(row.raw_data).countUnread === 0) continue;
        if (mentionsMe(row, ownId)) return true;
        left--;
    }
    return false;
}

/**
 * The list fields of one conversation, only the known ones.
 *
 * @param {object} t - a row of recentConversations (`threadId`, `type`, `pinned`)
 * @param {{ownId: string, read?: {unreadAfter: number|null, lastReadMsgId: string|null}, rowsOf?: typeof newestMessages}} o
 *   `read`: its entry of db.js getReadStates
 * @returns {{lastMessage?: object, unreadCount?: number, mentioned?: boolean, pinned?: boolean}}
 */
export function conversationDetails(t, { ownId, read, rowsOf = newestMessages }) {
    const id = String(t.threadId);
    const lastMessage = previewOf(rowsOf(id), ownId);
    const unread = Number.isInteger(read?.unreadAfter) ? read.unreadAfter : null;
    return {
        ...(lastMessage && { lastMessage }),
        ...(unread !== null && { unreadCount: unread }),
        ...(unread !== null &&
            t.type === "group" && { mentioned: unread > 0 && unreadMention(rowsOf(id), ownId, read) }),
        ...(typeof t.pinned === "boolean" && { pinned: t.pinned }),
    };
}
