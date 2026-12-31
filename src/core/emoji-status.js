/**
 * The emoji status a friend, or the account itself, shows beside the picture: an emoji with a few words, for a time.
 *
 * As Zalo does: the friends' statuses are one list, read again when Zalo's own time for it is over or a push says one
 * changed; the person is the status's `noisedOwnerId`, which is the user id every other reply names; the pictures of the
 * emojis are a second list. Zalo switches the feature on per account (`emoji_status.enable` in the settings of the
 * login); where it is off nothing is asked. Here nothing is asked either until somebody wants a person's status, and
 * everything is held in memory only. Not yet seen with real statuses on a live account.
 */
import { callRead, callReadAll } from "../zalo/reads.js";
import { sessionSettings } from "./account-limits.js";

/** What a reply's `type` says that leaves the held ones as they are: nothing there, and nothing changed. */
const KEEP_TYPES = new Set([0, 1]);
/** The least time between two reads, the time after a read that names none, and the pause after one that failed. */
const LEAST_MS = 60_000;
const USUAL_MS = 60 * 60_000;
const FAILED_MS = 5 * 60_000;
/** How long after a push the list is read, when the push names no time. */
const PUSH_MS = 5_000;

const text = (v) => (typeof v === "string" && v.trim() ? v : null);
const id = (v) => (v === undefined || v === null || v === "" ? null : String(v));
const address = (v) => (/^https?:\/\//i.test(String(v ?? "")) ? String(v) : null);
/** Seconds of a reply as milliseconds, or `other`. */
const msOf = (seconds, other) => (Number(seconds) > 0 ? Number(seconds) * 1000 : other);

/**
 * Whether Zalo offers emoji statuses to this account.
 *
 * @param {object} api - current session
 * @returns {boolean}
 */
export const emojiStatusOn = (api) => Number(sessionSettings(api).features?.emoji_status?.enable) === 1;

/** What is known, by account: the statuses by user id, the pictures by emoji id, and when each is read again. */
const books = new Map();
let onChange = null;

function bookOf(api) {
    const own = id(api?.getOwnId?.()) ?? "";
    let book = books.get(own);
    if (!book) {
        // `own`: the account's own status as a push told it (a removal ends at 0), undefined while no push did. Whether the
        // friends' list names the account itself is not known: one it does not name is not "shows none".
        book = { statuses: null, own: undefined, dueAt: 0, pictures: new Map(), picturesVersion: null };
        Object.assign(book, { picturesDueAt: 0, running: null, timer: null, readAt: -Infinity, restUntil: 0 });
        books.set(own, book);
    }
    return book;
}

/** Forget everything (tests, a changed account). */
export function resetEmojiStatuses() {
    for (const b of books.values()) clearTimeout(b.timer);
    books.clear();
    onChange = null;
}

/** @param {(() => void)|null} fn - called when the statuses read again differ from the ones held */
export function onEmojiStatuses(fn) {
    onChange = fn;
}

/** A status as it is held, or null for one that names no person or no end. */
function statusOf(s) {
    const userId = id(s?.noisedOwnerId);
    const [from, lasts] = [Number(s?.createdTime), Number(s?.duration)];
    if (!userId || !(from > 0) || !(lasts > 0)) return null;
    return {
        userId,
        statusId: id(s.emojiStatusId),
        emojiId: id(s.emojiId),
        text: text(s.caption),
        from,
        until: from + lasts,
    };
}

/** A held status as a reply shows it; null once its time is over. */
function shown(book, s, now) {
    if (!s || s.until <= now) return null;
    return {
        emoji: s.emojiId,
        pictureUrl: book.pictures.get(s.emojiId) ?? null,
        text: s.text,
        endsAt: new Date(s.until).toISOString(),
    };
}

async function readPictures(api, book, { now, read }) {
    const version = Number(sessionSettings(api).features?.emoji_status?.sync_resource_config?.resource_version) || 0;
    if (book.picturesVersion === version && now() < book.picturesDueAt) return;
    const reply = await read(api, "emoji-status-config", version > 0 ? { version } : {});
    const emojis = reply?.config?.emojis;
    if (!Array.isArray(emojis)) return;
    book.pictures = new Map(
        emojis.filter((e) => id(e?.id)).map((e) => [id(e.id), address(e.thumb) ?? address(e.full)]),
    );
    book.picturesVersion = version;
    book.picturesDueAt = now() + Math.max(LEAST_MS, msOf(reply.expireTime, USUAL_MS));
}

async function readStatuses(api, book, how) {
    const { now, readAll } = how;
    try {
        const { data, paging } = await readAll(api, "emoji-status-friends");
        if (!data) throw new Error("no answer");
        const before = JSON.stringify([...(book.statuses ?? [])]);
        const items = (Array.isArray(data.emojiStatuses) ? data.emojiStatuses : []).map(statusOf).filter(Boolean);
        // A list cut short says nothing of who it does not name.
        const keep = KEEP_TYPES.has(Number(data.type)) || paging?.complete === false;
        book.statuses = new Map([...(keep ? (book.statuses ?? []) : []), ...items.map((s) => [s.userId, s])]);
        book.dueAt = now() + Math.max(LEAST_MS, msOf(data.expireTime, USUAL_MS));
        if (items.length) await readPictures(api, book, how).catch(() => {});
        if (JSON.stringify([...book.statuses]) !== before) onChange?.();
    } catch {
        book.restUntil = now() + FAILED_MS;
        book.dueAt = book.restUntil;
    } finally {
        book.readAt = now();
    }
}

/**
 * Read the statuses again when it is time. Never throws; one read at a time.
 *
 * @param {object} api - current session
 * @param {{now?: () => number, read?: typeof callRead, readAll?: typeof callReadAll}} [o] - test seams
 * @returns {Promise<void>}
 */
export async function refreshEmojiStatuses(api, { now = Date.now, read = callRead, readAll = callReadAll } = {}) {
    if (!emojiStatusOn(api)) return;
    const book = bookOf(api);
    if (!book.running && now() < book.dueAt) return;
    book.running ??= readStatuses(api, book, { now, read, readAll }).finally(() => {
        book.running = null;
    });
    await book.running;
}

/**
 * A person's status as the fields of a reply, from what is held; sends nothing.
 *
 * @param {object} api - current session
 * @param {string} userId - "0" is the account itself
 * @param {number} [now]
 * @returns {{emojiStatus?: {emoji: string|null, pictureUrl: string|null, text: string|null, endsAt: string}|null}}
 *   null: they show none (or are not a friend); left out while it is not known
 */
export function emojiStatusFields(api, userId, now = Date.now()) {
    if (!emojiStatusOn(api)) return {};
    const book = bookOf(api);
    const own = id(api?.getOwnId?.());
    const who = String(userId) === "0" ? own : id(userId);
    const listed = book.statuses?.get(who);
    if (who === own) {
        const status = book.own === undefined || listed?.from > book.own.from ? listed : book.own;
        return status === undefined ? {} : { emojiStatus: shown(book, status, now) };
    }
    return book.statuses ? { emojiStatus: shown(book, listed, now) } : {};
}

/** Read the list again after `ms`, but never sooner than {@link LEAST_MS} after the last read, nor in a failure's pause. */
function readAgain(api, book, ms, how) {
    if (book.timer) return;
    const { now = Date.now } = how;
    const at = Math.max(now() + ms, book.readAt + LEAST_MS, book.restUntil);
    book.timer = setTimeout(() => {
        book.timer = null;
        // A read that is going on, or came meanwhile, may be older than the push.
        if (book.running || now() < Math.max(book.readAt + LEAST_MS, book.restUntil))
            return void readAgain(api, book, PUSH_MS, how);
        book.dueAt = 0;
        refreshEmojiStatuses(api, how).catch(() => {});
    }, at - now());
    book.timer.unref?.();
}

/**
 * A push about a status (the control `emoji_status`): the account's own is taken from it, as Zalo does, and the list is
 * read again a little later if anybody asked for it before.
 *
 * @param {object|null} api - current session
 * @param {{userId: string|null, action: "set"|"removed", status: object|null, waitSec: number|null}} push - from
 *   ./control-events.js
 * @param {number} [now]
 * @param {Parameters<typeof refreshEmojiStatuses>[1]} [how] - test seams
 * @returns {{emojiStatus?: object|null}} the status it sets, to show; null for one it removes
 */
export function noteEmojiStatus(api, { userId, action, status, waitSec }, now = Date.now(), how = {}) {
    const own = id(api?.getOwnId?.());
    if (!own || !emojiStatusOn(api)) return {};
    const book = bookOf(api);
    const next = statusOf(status);
    const same = (held) => Boolean(held) && held.statusId === id(status?.emojiStatusId);
    if (action === "removed") {
        const held = book.statuses?.get(userId);
        if (userId === own && (book.own ? same(book.own) : !held || same(held))) book.own = { from: now, until: 0 };
        if (same(held)) book.statuses.delete(userId);
    } else if (userId === own && next && next.until > now && !(book.own?.from > next.from)) book.own = next;
    if (book.statuses) readAgain(api, book, waitSec > 0 ? waitSec * 1000 : PUSH_MS, how);
    if (action === "removed") return { emojiStatus: null };
    return next ? { emojiStatus: shown(book, next, now) } : {};
}
