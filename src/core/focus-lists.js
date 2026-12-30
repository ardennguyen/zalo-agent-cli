/**
 * Two lists over all conversations, as Zalo has them beside the search: the messages that ask for the account (they name
 * it or everyone, or were sent as important or urgent), and its own messages others reacted to. From the cache only.
 */
import { focusRows, getConvState, newestReactionOn, reactedRows } from "./db.js";
import { parseRawData } from "./cached-message.js";
import { readOnZalo } from "./read-state.js";
import { storedUserName } from "./stored-names.js";

/** Entries of a page when the caller names no number. */
export const FOCUS_PAGE = 30;

/** The lists' names. */
export const FOCUS_LISTS = Object.freeze(["mentions", "reactions"]);

/** The uid of `@All`. */
const MENTION_ALL = "-1";

/** Whether a message is of the first list: marked important or urgent, or from somebody else and naming the account. */
function asksFor(row, own) {
    const raw = parseRawData(row.raw_data);
    if (Number(raw.urgency) > 0) return true;
    if (own.has(String(row.senderId))) return false;
    const mentions = Array.isArray(raw.mentions) ? raw.mentions : [];
    return mentions.some((m) => String(m?.uid) === MENTION_ALL || (!m?.byName && own.has(String(m?.uid))));
}

/**
 * What a row of a list says beside its message, only what is known. `mentions`: `readOnZalo`, whether the account has
 * read a message of somebody else, on any device. `reactions`: `reaction`, the newest one, which the list is sorted by;
 * its `seen` is true once the account looked at it or read something later there, false when what Zalo reported as seen
 * ends before it, and left out when neither is known.
 *
 * @returns {{readOnZalo?: boolean, reaction?: {userId: string, name: string|null, icon: string, at: string,
 *   seen?: boolean}}}
 */
function beside(list, row, own, ownId) {
    const state = getConvState(row.threadId) ?? {};
    if (list === "mentions") {
        const read = own.has(String(row.senderId)) ? null : readOnZalo(row.msgId, state.lastReadMsgId);
        return read === null ? {} : { readOnZalo: read };
    }
    const given = newestReactionOn(row.msgId, ownId);
    if (!given) return {};
    const { name, source } = storedUserName(given.userId);
    const later = Number(state.lastReadTs) >= given.timestamp;
    const seen = later || readOnZalo(given.reactId, state.reactSeenId);
    return {
        reaction: {
            userId: String(given.userId),
            name: source === "uid" ? null : name,
            icon: given.icon,
            at: new Date(given.timestamp).toISOString(),
            ...(seen !== null && { seen }),
        },
    };
}

/**
 * A page of one of the lists, shaped as a search page (./search.js `searchPage`).
 *
 * @param {"mentions"|"reactions"} list - `mentions`: newest message first; `reactions`: last reacted to first
 * @param {{ownId: string, threadId?: string, limit?: number, cursor?: string, excludeThreadIds?: Iterable<string>}} o
 * @returns {{hits: {row: object, beside: object}[], hasMore: boolean, nextCursor: string|null}}
 * @throws {Error} for a cursor that is not one of this list
 */
export function focusPage(list, { ownId, threadId, limit = FOCUS_PAGE, cursor, excludeThreadIds = [] }) {
    const mark = list[0];
    let before = null;
    if (cursor) {
        const m = /^([mr])(\d+)_(.+)$/.exec(cursor);
        if (m?.[1] !== mark) throw new Error("`cursor` is not a nextCursor of this list.");
        before = { at: Number(m[2]), msgId: m[3] };
    }
    // The account's own messages carry its id, or 0 when they came from the live connection.
    const own = new Set(["0", String(ownId ?? "0")]);
    const hidden = new Set([...excludeThreadIds].map(String));
    const read = list === "reactions" ? reactedRows : focusRows;
    const hits = [];
    let last = null;
    for (const row of read({ ownId, threadId: threadId ? String(threadId) : null, before })) {
        if (hidden.has(String(row.threadId)) || (list === "mentions" && !asksFor(row, own))) continue;
        if (hits.length === limit) return { hits, hasMore: true, nextCursor: `${mark}${last.at}_${last.msgId}` };
        const { at, ...message } = row;
        hits.push({ row: message, beside: beside(list, message, own, ownId) });
        last = { at, msgId: row.msgId };
    }
    return { hits, hasMore: false, nextCursor: null };
}
