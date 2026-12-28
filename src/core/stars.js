/**
 * Starred messages: the account owner's own list to find a message again. Zalo keeps them on the device only, no request
 * tells them to another, so this list is this engine's own too: it lives in the account's store.
 *
 * A star names the message, not a copy: a message that left the store is not listed, and is starred again when it comes
 * back. The list goes by when each was starred, newest first, over all conversations.
 */
import { addStars, dropStars, getDbGeneration, getMessageById, getStars, isDbOpen, starRows } from "./db.js";

/** Messages of a page when the caller names no number, as Zalo reads them. */
export const STARS_PAGE = 30;

const book = { generation: -1, stars: new Map() };

/** msgId -> when it was starred, for the database open now. */
function current() {
    const generation = getDbGeneration();
    if (book.generation !== generation) {
        book.stars = isDbOpen() ? getStars() : new Map();
        book.generation = generation;
    }
    return book.stars;
}

/**
 * When a message was starred (epoch ms), or null. A Map lookup.
 *
 * @param {string|number} msgId
 * @returns {number|null}
 */
export function starredAt(msgId) {
    try {
        return current().get(String(msgId)) ?? null;
    } catch {
        return null; // an older database without the table
    }
}

/**
 * Star messages (the pictures of an album together: one time for all).
 *
 * @param {object[]} rows - `messages` rows, each one that can be starred (./message-extras.js `canStar`)
 * @param {number} [at]
 * @returns {number} the time they carry
 */
export function star(rows, at = Date.now()) {
    addStars(
        rows.map((r) => ({ msgId: String(r.msgId), threadId: String(r.threadId) })),
        at,
    );
    for (const r of rows) current().set(String(r.msgId), at);
    return at;
}

/** Take the star off these messages. @param {string[]} msgIds */
export function unstar(msgIds) {
    dropStars(msgIds.map(String));
    for (const id of msgIds) current().delete(String(id));
}

/**
 * A page of the starred messages, newest star first, shaped as a search page (./search.js `searchPage`).
 *
 * @param {(row: object|null) => boolean} fits - ./message-extras.js `canStar`: a message recalled since is not listed
 * @param {{threadId?: string, limit?: number, cursor?: string, excludeThreadIds?: Iterable<string>}} [o]
 * @returns {{hits: {row: object}[], hasMore: boolean, nextCursor: string|null}}
 * @throws {Error} for a cursor that is not one of these
 */
export function starredPage(fits, { threadId, limit = STARS_PAGE, cursor, excludeThreadIds = [] } = {}) {
    let place = null;
    if (cursor) {
        const m = /^s(\d+)_(\d+)$/.exec(cursor);
        if (!m) throw new Error("`cursor` is not a nextCursor of this list.");
        place = { at: Number(m[1]), msgId: m[2] };
    }
    const hidden = new Set([...excludeThreadIds].map(String));
    const hits = [];
    let last = null;
    for (const s of starRows({ threadId: threadId ? String(threadId) : null, before: place })) {
        if (hidden.has(String(s.threadId))) continue;
        const row = getMessageById(s.msgId);
        if (!fits(row)) continue;
        if (hits.length === limit) return { hits, hasMore: true, nextCursor: `s${last.starredAt}_${last.msgId}` };
        hits.push({ row });
        last = s;
    }
    return { hits, hasMore: false, nextCursor: null };
}
