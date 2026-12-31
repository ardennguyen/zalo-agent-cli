/**
 * What a row of the conversation list shows besides its name: `zalo_list_conversations` and `conv recent --json` add the
 * same fields, read from the local cache with no request, each left out when the cache does not know it.
 */
import { ACCOUNT_KIND, accountKind, canBeStranger } from "./account-kind.js";
import { parseRawData } from "./cached-message.js";
import { officialGroupMsg, personNameFields, senderNameFields } from "./contact-names.js";
import {
    LIVE_GROUP_EVENT_PREFIX,
    getConvState,
    getConvStatesOf,
    getMessageForAction,
    getReadStates,
    hasOwnMessage,
    newestMessages,
    newestMessagesOf,
    newestReactionToOwn,
    unreadUrgency,
    unreadWithMentions,
    userOfOpaqueId,
} from "./db.js";
import { isCommunity } from "./group-picture.js";
import { mentionRanges } from "./message-extras.js";
import { wantId } from "./opaque-ids.js";
import { storedUserName } from "./stored-names.js";
import { isKnownFriend } from "./typing.js";
import { isBotId } from "./zbot/ingest.js";

/** The longest preview text, in characters. */
export const PREVIEW_CHARS = 120;
/** The names of an urgency's numbers, as a message gives them. */
const URGENT = Object.freeze({ 1: "important", 2: "urgent" });

/** The uid of `@All`. */
const MENTION_ALL = "-1";

const DELETED_BY_ADMIN = 33;

/**
 * Who removed a message of the phone's copy, when not its sender: the phone keeps the line Zalo shows for it, which
 * names whoever deleted it for everyone. Null for a recall, and while it is not known whom the line names.
 *
 * @returns {{userId: string|null}|null}
 */
function phoneRemoval(row, raw) {
    if (raw.src !== "sync-v2") return null;
    const objectOf = (v) => {
        try {
            const o = typeof v === "string" ? JSON.parse(v) : v;
            return o && typeof o === "object" ? o : {};
        } catch {
            return {};
        }
    };
    const params = objectOf(raw.attachments?.[0]?.params);
    const named = String(objectOf(params.custom_message).highLightsV2?.[0]?.uid ?? "");
    const by = userOfOpaqueId(named) ?? named;
    const known = /^[1-9]\d*$/.test(by);
    if (by && !known) wantId(by); // the phone's own id of a person: known at a later read
    const other = known && by !== (userOfOpaqueId(String(row.senderId ?? "")) ?? String(row.senderId ?? ""));
    // The line of a recall and of an admin's deletion is one kind: until it is known who did it, it is a recall.
    if (!other && raw.msgType !== DELETED_BY_ADMIN) return null;
    return { userId: other ? by : null };
}

/**
 * How a removed message was removed, from its tombstone (./db.js); `recall` when the record does not say.
 *
 * @param {object} row - a cached row of type `deleted`
 * @returns {{removed: "recall"|"delete-for-me"|"delete-for-everyone", removedBy?: object|null}} `removedBy`: the
 *   group's owner or admin who deleted it for everyone
 */
export function removalOf(row) {
    const raw = parseRawData(row.raw_data);
    const phone = raw.removedAs ? null : phoneRemoval(row, raw);
    if (raw.removedAs !== "delete-for-everyone" && !phone) {
        return { removed: raw.removedAs === "delete-for-me" ? "delete-for-me" : "recall" };
    }
    const userId = phone ? phone.userId : (raw.removedBy ?? null);
    return {
        removed: "delete-for-everyone",
        removedBy: userId ? { userId, ...personNameFields(userId, null) } : null,
    };
}

/**
 * A message's text with the people it tags called as this account calls them now, and `@All` for everyone. A list has
 * no members to look the names up in. A person without a stored name keeps the one written; nobody is asked for.
 */
function withTagNames(raw, text) {
    let out = String(text ?? "");
    const tags = mentionRanges(raw, out).filter((t) => t.userId && out[t.start] === "@");
    let end = out.length;
    for (const { start, len, userId } of tags.sort((a, b) => b.start - a.start)) {
        if (start + len > end) continue; // one inside another
        end = start;
        const { name, source } = userId === MENTION_ALL ? { name: "All" } : storedUserName(userId);
        if (source !== "uid") out = `${out.slice(0, start)}@${name}${out.slice(start + len)}`;
    }
    return out;
}

/**
 * The message a conversation's row shows: its newest one, as Zalo picks it (a system line of somebody leaving or being
 * removed, and a message deleted for this account only, are passed over; a recalled one is shown as recalled).
 *
 * @param {Iterable<object>} rows - the conversation's cached rows, newest first
 * @param {string} ownId
 * @param {number} [now]
 * @returns {{msgId: string, senderId: string|null, senderName: string|null, fromMe: boolean, type: string,
 *   text: string, at: string|null, removed?: string, removedBy?: object|null, expired?: true, undecryptable?: true}|null}
 *   `text`: one line, the people it tags by their names now, at most {@link PREVIEW_CHARS} characters, the type's name for a message without words; `removed`
 *   and `removedBy` as {@link removalOf}; `expired`: its auto-delete time has passed; `undecryptable`: encrypted, its
 *   text was never known
 */
export function previewOf(rows, ownId, now = Date.now()) {
    for (const row of rows) {
        // The listener's own record of a group event, which Zalo's list does not preview.
        if (String(row.msgId).startsWith(LIVE_GROUP_EVENT_PREFIX)) continue;
        const gone = row.type === "deleted";
        if (gone && parseRawData(row.raw_data).removedAs === "delete-for-me") continue;
        const type = row.type || "text";
        const raw = parseRawData(row.raw_data);
        const line = withTagNames(raw, row.text).replace(/\s+/g, " ").trim();
        const words = type !== "text" && (!line || /^\[[^\]]*\]$/.test(line)) ? null : line;
        const at = Number(row.timestamp);
        // Zalo hides a message with an auto-delete time that long after it was sent.
        const expired = !gone && Number(raw.ttl) > 0 && at > 0 && at + Number(raw.ttl) <= now;
        const chars = [...(gone ? "recalled" : expired ? "expired" : (words ?? type))];
        const senderId = row.senderId ? String(row.senderId) : null;
        return {
            msgId: String(row.msgId),
            senderId,
            senderName: senderNameFields(row.senderId, row.senderName).senderName,
            fromMe: senderId !== null && senderId === String(ownId),
            type,
            text: chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS - 1).join("")}…` : chars.join(""),
            at: at > 0 ? new Date(at).toISOString() : null,
            ...(gone && removalOf(row)),
            ...(expired && { expired }),
            ...(!gone && raw.undecryptable === true && { undecryptable: true }),
        };
    }
    return null;
}

/** Whom a message from somebody else names that concerns the account: itself (never by a name alone), everyone, or null. */
function mentionKind(row, ownId) {
    const mentions = parseRawData(row.raw_data).mentions;
    const uids = Array.isArray(mentions) ? mentions.filter((m) => !m?.byName).map((m) => String(m?.uid ?? "")) : [];
    return uids.includes(String(ownId)) ? "me" : uids.includes(MENTION_ALL) ? "all" : null;
}

/**
 * The newest unread message that names the account or everyone, or null.
 *
 * @param {string} threadId
 * @param {string} ownId
 * @param {{lastReadMsgId: string|null}} read
 * @returns {{msgId: string, kind: "me"|"all"}|null}
 */
function unreadMention(threadId, ownId, read) {
    for (const row of unreadWithMentions(threadId, read.lastReadMsgId, ownId)) {
        const kind = mentionKind(row, ownId);
        if (kind) return { msgId: String(row.msgId), kind };
    }
    return null;
}

/**
 * Whether the conversation's newest message is known (the phone's conversation list named it) and not cached: its row
 * then shows an older one, or none.
 *
 * @param {object} t - a `threads` row
 * @param {object|undefined} newest - its newest cached row
 * @returns {boolean}
 */
function newestIsMissing(t, newest) {
    const known = String(t.lastGlobalId ?? "");
    if (!/^[1-9]\d*$/.test(known) || String(newest?.msgId ?? "") === known) return false;
    return !(Number(newest?.timestamp) >= Number(t.lastUpdate)) && getMessageForAction(known) === null;
}

/**
 * The list fields of one conversation, only the known ones.
 *
 * @param {object} t - a row of recentConversations (`threadId`, `type`, `pinned`)
 * @param {{ownId: string, read?: {unreadAfter: number|null, lastReadMsgId: string|null}, rowsOf?: typeof newestMessages,
 *   blocked?: Map<string, {byMe: boolean|null}>|null, mentionOf?: typeof unreadMention}} o
 *   `read`: its entry of db.js getReadStates; `blocked`: the conversations that block sharing (./block-sharing.js)
 * @returns {{lastMessage?: object, unreadCount?: number, mentioned?: boolean, pinned?: boolean, notSynced?: true,
 *   blockSharing?: {on: true, byMe: boolean|null}}} `notSynced`: its newest message is known but not cached
 */
export function conversationDetails(
    t,
    { ownId, read, rowsOf = newestMessages, blocked = null, mentionOf = unreadMention },
) {
    const id = String(t.threadId);
    const lastMessage = previewOf(rowsOf(id), ownId);
    const unread = Number.isInteger(read?.unreadAfter) ? read.unreadAfter : null;
    const block = blocked?.get(id);
    const [newest] = t.lastGlobalId ? rowsOf(id) : [];
    return {
        ...(lastMessage && { lastMessage }),
        ...(newestIsMissing(t, newest) && { notSynced: true }),
        ...(block && { blockSharing: { on: true, byMe: block.byMe ?? null } }),
        ...(unread !== null && { unreadCount: unread }),
        ...(unread !== null && t.type === "group" && { mentioned: unread > 0 && mentionOf(id, ownId, read) !== null }),
        ...(typeof t.pinned === "boolean" && { pinned: t.pinned }),
    };
}

/**
 * What a chat list marks on a row beside its state, only what is known: what kind of account the other side of a 1-1 is
 * and, for a person, whether they are a friend; the unread message that names the account (groups), to jump to.
 * `isFriend` is never said of My Documents, an Official Account or a bot: Zalo has them neither as friends nor as
 * strangers. Nor of a conversation of the account's own Zalo Bot (`zb:`), whose person has no id on the account.
 * `community`: the group is one. {@link unseenMarks} for both kinds. `answered`: the account wrote to this
 * stranger or Official Account, on any device; Zalo then lists them with the other conversations (an Official Account only
 * for a while).
 *
 * @param {object} t - a row of recentConversations
 * @param {{ownId: string, read?: object, isFriend?: (id: string) => boolean|null, api?: object|null,
 *   state?: object|null, mentionOf?: typeof unreadMention}} o -
 *   `api`: current session, to know My Documents by its login; `state`: its `conv_state` row, read when left out
 * @returns {{accountKind?: string, accountVerified?: true, isFriend?: boolean, answered?: true,
 *   officialAccount?: {groupMsg: number|null, topOut: number|null},
 *   mention?: {msgId: string, kind: "me"|"all"}, community?: true, urgent?: "important"|"urgent",
 *   reaction?: {msgId: string, userId: string, name: string|null, icon: string, at: string}}}
 */
export function listMarks(
    t,
    {
        ownId,
        read,
        isFriend = isKnownFriend,
        api = null,
        state = undefined,
        mentionOf = unreadMention,
        rowsOf = newestMessages,
    },
) {
    const id = String(t.threadId);
    if (t.type !== "group") {
        if (isBotId(id)) return {};
        const { kind, verified } = accountKind(id, { api });
        const friend = id === String(ownId) || !canBeStranger(kind) ? null : isFriend(id);
        return {
            ...(kind && { accountKind: kind }),
            ...(verified && { accountVerified: true }),
            ...(kind === ACCOUNT_KIND.OFFICIAL && { officialAccount: officialPlace(id, ownId, rowsOf) }),
            ...(friend !== null && { isFriend: friend }),
            ...((friend === false || kind === ACCOUNT_KIND.OFFICIAL) && hasOwnMessage(id, ownId) && { answered: true }),
            ...unseenMarks(id, ownId, read, state),
        };
    }
    const mention = read?.unreadAfter > 0 ? mentionOf(id, ownId, read) : null;
    return {
        ...(isCommunity(id) && { community: true }),
        ...(mention && { mention }),
        ...unseenMarks(id, ownId, read, state),
    };
}

/**
 * What Zalo says about where an Official Account is listed: `groupMsg` from its profile, 0 for among the other
 * conversations, and `topOut` of its newest message, where 1 says the same when the profile says nothing. Zalo keeps the
 * others out of the list, the total of unread messages and the notifications, unless the account wrote there. Only told
 * here: every conversation is listed. Null for what is not known.
 */
function officialPlace(id, ownId, rowsOf) {
    let topOut = null;
    let looked = 0;
    for (const row of rowsOf(id)) {
        if (looked++ >= 20) break;
        if (["", "0", String(ownId)].includes(String(row.senderId ?? ""))) continue;
        topOut = parseRawData(row.raw_data).topOut ?? null;
        break;
    }
    return { groupMsg: officialGroupMsg(id), topOut };
}

/**
 * What waits unseen in a conversation beside its count: `urgent`, the highest mark among its unread messages, and
 * `reaction`, the newest one somebody gave a message of the account since it last looked, on any device.
 */
function unseenMarks(id, ownId, read, state = getConvState(id)) {
    const urgent = read?.unreadAfter > 0 ? URGENT[unreadUrgency(id, read.lastReadMsgId, ownId)] : null;
    const { reactUnreadId: newest, reactSeenId: seen } = state ?? {};
    const unseen = newest && !(seen && BigInt(seen) >= BigInt(newest)) ? newestReactionToOwn(id, ownId) : null;
    // Reading what came after the reaction is looking as well.
    const given = unseen && !(Number(read?.lastReadTs) >= unseen.timestamp) ? unseen : null;
    const { name, source } = given ? storedUserName(given.userId) : {};
    return {
        ...(urgent && { urgent }),
        ...(given && {
            reaction: {
                msgId: String(given.msgId),
                userId: String(given.userId),
                name: source === "uid" ? null : name,
                icon: given.icon,
                at: new Date(given.timestamp).toISOString(),
            },
        }),
    };
}

/**
 * The fields of some rows of the list, read together: {@link conversationDetails} and, with `marks`, {@link listMarks}.
 * A few statements for all of them, and one or two more only for a row with something unread. For a long list, a batch
 * at a time (./read-slices.js).
 *
 * @param {object[]} threads - rows of recentConversations
 * @param {{ownId: string, blocked?: Map<string, {byMe: boolean|null}>|null, marks?: boolean, api?: object|null}} o
 * @returns {Array<{read: object|undefined, fields: object}>} in the order given; `read`: its entry of db.js getReadStates
 */
export function conversationFields(threads, { ownId, blocked = null, marks = false, api = null }) {
    const ids = threads.map((t) => String(t.threadId));
    const reads = getReadStates(ids, ownId);
    const newest = newestMessagesOf(ids);
    const states = marks ? getConvStatesOf(ids) : null;
    const rowsOf = function* (id) {
        const first = newest.get(id);
        if (!first) return;
        yield first;
        let at = 0;
        for (const row of newestMessages(id, 20)) if (at++ > 0) yield row;
    };
    return threads.map((t) => {
        const id = String(t.threadId);
        const read = reads.get(id);
        // Both ask for the unread message that names the account.
        let mention;
        const mentionOf = (...a) => (mention === undefined ? (mention = unreadMention(...a)) : mention);
        return {
            read,
            fields: {
                ...conversationDetails(t, { ownId, read, rowsOf, blocked, mentionOf }),
                ...(marks && listMarks(t, { ownId, read, api, state: states.get(id) ?? null, mentionOf, rowsOf })),
            },
        };
    });
}
