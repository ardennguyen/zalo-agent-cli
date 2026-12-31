/**
 * The gallery of a conversation: its pictures and films, its files or its links, newest first, a page at a time, by
 * sender, period, name and type of file (`zalo_get_history` with `gallery`).
 *
 * Read as Zalo reads it, one source after the other, one request to Zalo a page:
 *
 *   1. what this device holds, from an index of just those messages (./db.js `galleryRows`): a page that finds anything
 *      there asks Zalo nothing;
 *   2. past the oldest of them, the gallery Zalo keeps of some groups and of My Documents (`group-media`,
 *      `mydocs-media`). It is walked from its newest item, so what this device already holds, or removed, is left out;
 *   3. where Zalo keeps no such gallery, the conversation's own older messages, as when a person scrolls up
 *      (./history-fetch.js `fetchOlder`, which stores them), whatever is in them.
 *
 * Of a 1-1 conversation Zalo keeps neither: the rest is on the owner's phone. A request that fails takes nothing away: the
 * stored items are still there, and the answer says what failed and when to ask again.
 */
import { firstUrl } from "../utils/first-url.js";
import { stripVietnamese } from "../utils/vn-text.js";
import { errorCodeOf } from "../zalo/errors.js";
import { RATE_LIMITED_CODE } from "../zalo/paging.js";
import { callRead } from "../zalo/reads.js";
import { CallUsageError } from "../zalo/web-call.js";
import {
    galleryRows,
    getMessageById,
    getOldestCachedTimestamp,
    getThreadDeleteMarker,
    readTogether,
    removedForMe,
} from "./db.js";
import { fetchOlder, hasStore, mayHaveOlder, olderEnd } from "./history-fetch.js";
import { holeBelow, passedHoles } from "./history-holes.js";
import { messageDetails } from "./message-extras.js";

/** What a gallery lists. */
export const GALLERIES = Object.freeze(["media", "file", "link"]);
/** Items of a page when the caller names no number: a page of Zalo's. */
export const GALLERY_LIMIT = 50;

/** Messages one page reads at most to find those a name, a type or an address fits, and how long it may take. */
const SCAN_ROWS = 2000;
const SCAN_MS = 50;
/** How long what Zalo's gallery answered is kept, its end and a failure of it included. */
export const WALK_MS = 15 * 60 * 1000;
const WALKS_KEPT = 200;
/** After "too many requests" nothing more is asked for an account's galleries for this long (Zalo names no time). */
export const REST_MS = 30_000;
/** Another sync or history step runs: worth asking again after this. */
const BUSY_MS = 5_000;

const THREAD_GROUP = 1;

/** `<account>:<conversation>:<kind>` -> what Zalo's gallery answered so far. */
const walks = new Map();
/** `<account>` -> not before this time. */
const resting = new Map();
/** `<account>` -> the request to Zalo that runs, so two pages never ask at once. */
const running = new Map();

/** Forget what was asked (tests). */
export function resetGalleries() {
    walks.clear();
    resting.clear();
    running.clear();
}

const ownIdOf = (api) => {
    try {
        return String(api?.getContext?.()?.uid ?? "");
    } catch {
        return "";
    }
};

/** @param {{timestamp: number, msgId: string}} place */
const cursorOf = (place) => `${place.timestamp}_${place.msgId}`;

/**
 * The place a cursor names.
 *
 * @param {string|null|undefined} cursor
 * @returns {{timestamp: number, msgId: string}|null}
 * @throws {Error} for one that is not a gallery's
 */
export function placeOfCursor(cursor) {
    if (cursor === undefined || cursor === null || cursor === "") return null;
    const m = /^(\d{1,16})_(.*)$/s.exec(String(cursor));
    if (!m) throw new Error("`lastMsgId` is not the `cursor` of a gallery page.");
    return { timestamp: Number(m[1]), msgId: m[2] };
}

/** Whether `a` comes after `b` in the list: it is older. */
const isAfter = (a, b) =>
    a.timestamp < b.timestamp || (a.timestamp === b.timestamp && String(a.msgId) < String(b.msgId));

/**
 * What a row is in a gallery: its link for `link`, else its file or picture; null when it does not belong there.
 *
 * @param {object} row - a `messages` row
 * @param {string} kind
 * @param {number} now
 * @returns {{row: object, details: object}|null}
 */
function itemOf(row, kind, now) {
    const raw = typeof row.raw_data === "string" ? safeJson(row.raw_data) : (row.raw_data ?? {});
    // Zalo takes a message that deleted itself out of the gallery too.
    if (Number(raw?.ttl) > 0 && Number(row.timestamp) + Number(raw.ttl) <= now) return null;
    const details = messageDetails(row);
    if (kind !== "link") return { row, details };
    // A card of a person, a bank account or a call is stored as a link and is none.
    if (row.type === "link") return details.link ? { row, details } : null;
    const url = firstUrl(row.text);
    return url
        ? { row, details: { ...details, link: { url, title: null, description: null, thumb: null, site: null } } }
        : null;
}

function safeJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        return {};
    }
}

const hostOf = (url) => {
    try {
        return new URL(url).hostname;
    } catch {
        return "";
    }
};

/** A filter by the name of a file, or the title and address of a link, and by a file's type. */
function namedLike({ kind, query, ext }) {
    const words = stripVietnamese(String(query ?? "").trim());
    const types = new Set((ext ?? []).map((e) => String(e).toLowerCase().replace(/^\./, "")));
    if (kind === "media" || (!words && !types.size)) return null;
    return ({ name, file, link }) => {
        if (kind === "link")
            return stripVietnamese(`${link?.title ?? ""} ${link?.caption ?? ""} ${hostOf(link?.url)}`).includes(words);
        const title = file?.name ?? name ?? "";
        const type = (file?.ext ?? /\.([^.]+)$/.exec(title)?.[1] ?? "").toLowerCase();
        return (!types.size || types.has(type)) && (!words || stripVietnamese(title).includes(words));
    };
}

/**
 * One page of what this device holds.
 *
 * @param {object} q - as {@link galleryPage}, `after` a place
 * @returns {{items: Array<{row: object, details: object}>, last: object|null, more: boolean}}
 */
const storedPage = (q, now) => readTogether(() => readStoredPage(q, now));

/** {@link storedPage}, inside its read transaction. */
function readStoredPage(q, now) {
    const like = namedLike(q);
    const items = [];
    const until = Date.now() + SCAN_MS;
    let after = q.after;
    for (let read = 0; ;) {
        const page = galleryRows({ ...q, after, limit: like || q.kind === "link" ? Math.max(q.limit, 50) : q.limit });
        for (const row of page.rows) {
            after = { timestamp: Number(row.timestamp) || 0, msgId: String(row.msgId) };
            const item = itemOf(row, q.kind, now);
            if (item && (!like || like({ name: row.text, ...item.details }))) items.push(item);
            if (items.length >= q.limit) return { items, last: after, more: true };
        }
        after = page.last ?? after;
        read += Math.max(page.rows.length, 1);
        if (!page.more) return { items, last: after, more: false };
        // Not full, and enough read for one answer: the next call goes on from here.
        if (read >= SCAN_ROWS || Date.now() >= until) return { items, last: after, more: true };
    }
}

/** What Zalo's gallery said of a conversation so far; an old answer is forgotten. */
function walkOf(own, q, now) {
    const key = `${own}:${q.threadId}:${q.kind}`;
    const held = walks.get(key);
    if (held && now - held.at < WALK_MS) return held;
    const fresh = { items: new Map(), lastId: null, oldest: Infinity, end: null, at: now };
    walks.delete(key);
    walks.set(key, fresh);
    if (walks.size > WALKS_KEPT) walks.delete(walks.keys().next().value);
    return fresh;
}

/**
 * The items of Zalo's gallery this device has no message of, that fit what is asked.
 *
 * @param {object[]} items
 * @param {object} q
 * @param {string} own
 * @param {(it: object) => boolean} [here] - whether an item belongs to this page: asked before the database is
 */
function missingHere(items, q, own, here = () => true) {
    const like = namedLike(q);
    const cleared = getThreadDeleteMarker(q.threadId) ?? 0;
    return items
        .filter((it) => it.msgId && it.timestamp > cleared && here(it))
        .filter((it) => !q.senderId || (it.senderId ?? own) === q.senderId)
        .filter((it) => (q.since ?? 0) <= it.timestamp && it.timestamp <= (q.until ?? Infinity))
        .filter((it) => !getMessageById(it.msgId) && !removedForMe(it.msgId))
        .map((it) => shownItem(it, q, own))
        .filter((it) => !like || like({ name: it.text, ...it.details }));
}

/** An item of Zalo's gallery as a message is shown: this device has no message of it, only what the gallery says. */
function shownItem(it, q, own) {
    const web = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) ? v : null);
    const picture = it.kind === "photo" || it.kind === "video";
    const details = picture
        ? {
              media: {
                  url: web(it.url),
                  thumb: web(it.thumbUrl),
                  width: it.width,
                  height: it.height,
                  ...(it.kind === "video" && { duration: it.duration }),
              },
          }
        : it.kind === "file"
          ? { file: { name: it.name, ext: it.ext?.toLowerCase() ?? null, url: web(it.url) } }
          : { link: { url: it.url, title: it.name, description: null, thumb: web(it.thumbUrl), site: null } };
    return {
        msgId: it.msgId,
        cliMsgId: it.cliMsgId ?? undefined,
        threadId: q.threadId,
        senderId: it.senderId ?? own,
        text: it.name ?? "",
        timestamp: it.timestamp,
        type: it.kind,
        fileSize: it.fileSize ?? undefined,
        onlyOnZalo: true,
        details,
    };
}

/** Run one step at a time for an account. */
async function oneAtATime(own, step) {
    const before = running.get(own) ?? Promise.resolve();
    const mine = before.catch(() => {}).then(step);
    running.set(own, mine);
    try {
        return await mine;
    } finally {
        if (running.get(own) === mine) running.delete(own);
    }
}

const tooMany = (e) => errorCodeOf(e) === RATE_LIMITED_CODE || Number(e?.status) === 429;

/** Where a page goes on, or a period ends, as a time: everything newer was given. */
const goneTo = (q) => {
    const at = Math.min(q.after?.timestamp ?? Infinity, q.until === null ? Infinity : q.until + 1);
    return Number.isFinite(at) ? at : null;
};

/**
 * Where the stored messages may lack others in between (./history-holes.js), as a time: nothing older is given before
 * they were read. Zalo's own gallery names every item, so once it answered there is nothing to wait for.
 */
function floorOf(api, q, walk) {
    if (walk.items.size || !api || !hasStore(api, q.threadId, q.threadType)) return null;
    return holeBelow(q.threadId, goneTo(q))?.to.ts ?? null;
}

/** Everything held from a place on: the stored messages, and between them what only Zalo's gallery has. */
function heldPage(q, walk, own, now, floor = null) {
    const from = floor === null ? q : { ...q, since: Math.max(floor, q.since ?? 0) };
    const stored = storedPage(from, now);
    const extra = walk.items.size
        ? missingHere(
              [...walk.items.values()],
              q,
              own,
              // Past the last stored one of this page others may lie between: they come with the next page.
              (it) => (!q.after || isAfter(it, q.after)) && !(stored.more && stored.last && isAfter(it, stored.last)),
          )
        : [];
    if (!extra.length) return stored;
    const all = [
        ...stored.items.map((i) => ({
            at: { timestamp: Number(i.row.timestamp) || 0, msgId: String(i.row.msgId) },
            i,
        })),
        ...extra.map((i) => ({ at: i, i })),
    ].sort((a, b) => (isAfter(a.at, b.at) ? 1 : -1));
    const page = all.slice(0, q.limit);
    const cut = all.length > page.length;
    const { timestamp, msgId } = page.at(-1).at;
    const at = { timestamp, msgId: String(msgId) };
    return {
        items: page.map((x) => x.i),
        last: !cut && stored.last && isAfter(stored.last, at) ? stored.last : at,
        more: cut || stored.more,
    };
}

/**
 * What may still be had from Zalo past everything held, and when nothing, why it ends.
 *
 * @returns {{step: "gallery"|"messages"|null, end: "all"|"phone"|"cleared"|null}}
 */
function whatIsLeft(api, q, walk) {
    if (!api || !hasStore(api, q.threadId, q.threadType)) {
        return { step: null, end: /^\d+$/.test(q.threadId) ? "phone" : "all" };
    }
    // Reached further back than the period asked for.
    const from = q.since ?? null;
    if (!walk.end)
        return from !== null && walk.oldest <= from ? { step: null, end: "all" } : { step: "gallery", end: null };
    if (walk.end === "all") return { step: null, end: "all" };
    const oldest = from === null ? null : (floorOf(api, q, walk) ?? getOldestCachedTimestamp(q.threadId));
    if (oldest !== null && oldest <= from) return { step: null, end: "all" };
    if (mayHaveOlder(api, q.threadId, q.threadType, { before: goneTo(q) })) return { step: "messages", end: null };
    const end = olderEnd(api, q.threadId);
    return { step: null, end: end === "withheld" ? "phone" : end === "kept-out" ? "cleared" : "all" };
}

/** One page of Zalo's gallery. @returns {Promise<object[]>} the items of it this device has no message of */
async function askGallery(api, q, walk, own) {
    const group = Number(q.threadType) === THREAD_GROUP;
    const args = { kind: q.kind, limit: GALLERY_LIMIT, ...(walk.lastId && { lastId: walk.lastId }) };
    let page;
    try {
        page = group
            ? await callRead(api, "group-media", { ...args, groupId: q.threadId })
            : await callRead(api, "mydocs-media", args);
    } catch (e) {
        if (tooMany(e)) throw e;
        // Zalo answered that there is none here (a refusal, HTTP 404, no such service): the messages are read instead. A
        // request that got no answer says nothing about it.
        const refused = errorCodeOf(e) !== null || Number(e?.status) > 0 || e instanceof CallUsageError;
        if (!refused || walk.items.size) throw e;
        walk.end = "none";
        return [];
    }
    const fresh = page.items.filter((it) => it.timestamp && !walk.items.has(it.mediaId ?? it.msgId));
    for (const it of fresh) {
        walk.items.set(it.mediaId ?? it.msgId, it);
        walk.oldest = Math.min(walk.oldest, it.timestamp);
    }
    const moved = page.lastId && page.lastId !== "0" && page.lastId !== walk.lastId;
    if (!page.hasMore || !moved || !page.items.length) walk.end = walk.items.size ? "all" : "none";
    walk.lastId = moved ? page.lastId : walk.lastId;
    return missingHere(fresh, q, own);
}

/** One page of the conversation's older messages, stored; what was found is then read as any stored message. */
async function askMessages(api, q, stageLock) {
    const release = stageLock ? stageLock.tryAcquire("history") : () => {};
    if (!release) throw Object.assign(new Error("another history or sync step is running"), { retryAfterMs: BUSY_MS });
    try {
        await fetchOlder(api, q.threadId, q.threadType, { before: goneTo(q) });
    } finally {
        release();
    }
}

/**
 * One page of a conversation's gallery.
 *
 * @param {object|null} api - the session; null reads only what is stored
 * @param {object} q
 * @param {string} q.threadId
 * @param {number} q.threadType - 0 a 1-1 conversation or My Documents, 1 a group
 * @param {"media"|"file"|"link"} q.kind
 * @param {number} [q.limit]
 * @param {string|null} [q.cursor] - the `cursor` of the page before
 * @param {string} [q.senderId]
 * @param {number|null} [q.since] - epoch ms, inclusive
 * @param {number|null} [q.until] - epoch ms, inclusive
 * @param {string} [q.query] - in a file's name, or a link's title or host; case and accents do not matter
 * @param {string[]} [q.ext] - types of file, e.g. `["doc", "docx"]`
 * @param {{stageLock?: object|null, now?: number, stored?: boolean}} [opts] - `stored`: ask Zalo nothing; `hasMore` still says
 *   when it could be asked
 * @returns {Promise<{items: object[], cursor: string|null, hasMore: boolean, end: "all"|"phone"|"cleared"|null,
 *   failed: {message: string, retryAfterMs: number}|null, passed: object[]}>} `items`: `{row, details}` of a stored message, or an item
 *   only Zalo has (`onlyOnZalo`), which may be newer than the page before; `end`, once nothing follows: every one was
 *   read, older ones are on the owner's phone only, or they are from before the conversation was deleted here; `passed`:
 *   the holes Zalo refused to fill that this page went over (./history-holes.js): items may be missing there
 */
export async function galleryPage(api, q, { stageLock = null, now = Date.now(), stored = false } = {}) {
    const own = ownIdOf(api);
    const ask = {
        ...q,
        threadId: String(q.threadId),
        senderId: q.senderId ? String(q.senderId) : undefined,
        since: q.since ?? null,
        until: q.until ?? null,
        limit: Number.isFinite(q.limit) ? q.limit : GALLERY_LIMIT,
        after: placeOfCursor(q.cursor),
    };
    const walk = walkOf(own, ask, now);
    const passed = (page) => {
        // Zalo's own gallery names every item.
        if (walk.items.size) return [];
        const floor = stored ? null : floorOf(api, ask, walk);
        const lo = page.more && page.last ? page.last.timestamp : (floor ?? ask.since ?? 0);
        return passedHoles(ask.threadId, lo, goneTo(ask) ?? Infinity);
    };
    const answer = (page, over = {}) => {
        const left = page.more ? { step: "stored", end: null } : whatIsLeft(api, ask, walk);
        const last = page.last ?? ask.after;
        return {
            items: page.items,
            cursor: last ? cursorOf(last) : null,
            hasMore: left.step !== null,
            end: left.end,
            failed: null,
            passed: passed(page),
            ...over,
        };
    };
    const heldNow = () => heldPage(ask, walk, own, now, stored ? null : floorOf(api, ask, walk));
    const held = heldNow();
    if (stored || held.items.length || held.more || whatIsLeft(api, ask, walk).step === null) return answer(held);

    return oneAtATime(own, async () => {
        // What another page brought meanwhile.
        const again = heldNow();
        const { step } = whatIsLeft(api, ask, walk);
        if (again.items.length || again.more || step === null) return answer(again);
        const wait = (resting.get(own) ?? 0) - Date.now();
        if (wait > 0)
            return answer(again, {
                hasMore: true,
                failed: { message: "Zalo said too many requests", retryAfterMs: wait },
            });
        try {
            if (step === "messages") {
                await askMessages(api, ask, stageLock);
                return answer(heldNow());
            }
            const waited = floorOf(api, ask, walk) !== null;
            const items = (await askGallery(api, ask, walk, own)).sort((a, b) => (isAfter(a, b) ? 1 : -1));
            // The stored ones that waited for this answer belong between its items.
            if (waited) return answer(heldNow());
            const oldest = items.at(-1);
            const last =
                oldest && (!ask.after || isAfter(oldest, ask.after))
                    ? { timestamp: oldest.timestamp, msgId: String(oldest.msgId) }
                    : null;
            return answer({ items, last, more: false });
        } catch (e) {
            if (tooMany(e)) resting.set(own, Date.now() + REST_MS);
            const retryAfterMs = tooMany(e) ? REST_MS : (e?.retryAfterMs ?? 0);
            return answer(again, { hasMore: true, failed: { message: e?.message || String(e), retryAfterMs } });
        }
    });
}
