/**
 * The picture of each person, Official Account, bot and group, as the last profile or group information that passed by
 * gave it. Nothing is asked for a picture alone: every profile read (./contact-names.js), every group read
 * (./group-exit.js, the lists read at start) and a live change of a group's picture tells it, and the account's store
 * keeps it over a restart (`profile_pictures`), so a conversation whose person is no friend has one too.
 *
 * My Documents has a picture like any account: it comes with its profile.
 */
import { getDbGeneration, getProfilePictures, isDbOpen, writeProfilePictures } from "./db.js";

const book = { generation: -1, loaded: false, urls: new Map() };

/** A group's id and a user's may be the same number. */
const keyOf = (id, group) => (group ? `g${id}` : String(id));

/** The book for the database open now; reloaded from it when the open database changed. */
function current() {
    const generation = getDbGeneration();
    if (book.generation !== generation) Object.assign(book, { generation, loaded: false, urls: new Map() });
    if (!book.loaded && isDbOpen()) {
        try {
            book.urls = getProfilePictures();
            book.loaded = true;
        } catch {
            /* an older database without the table yet: filled by the next read */
        }
    }
    return book;
}

/**
 * Take the pictures a read gave. An address replaces the one held; an empty one says there is none; anything else
 * (no field, not an address) says nothing.
 *
 * @param {Iterable<[string, unknown]>} entries - id -> the picture's address
 * @param {{group?: boolean, persist?: boolean}} [o] - `group`: the ids are groups; `persist`: keep them in the store
 * @returns {string[]} the ids whose picture changed
 */
export function notePictures(entries, { group = false, persist = false } = {}) {
    const b = current();
    const changes = new Map();
    for (const [id, value] of entries) {
        if (id === undefined || id === null || id === "" || typeof value !== "string") continue;
        const url = value.trim();
        if (url && !/^https?:\/\//i.test(url)) continue;
        const key = keyOf(id, group);
        if ((b.urls.get(key) ?? "") !== url) changes.set(key, url || null);
    }
    if (!changes.size) return [];
    for (const [key, url] of changes) {
        if (url) b.urls.set(key, url);
        else b.urls.delete(key);
    }
    if (persist && isDbOpen()) {
        try {
            writeProfilePictures(changes);
        } catch {
            /* the in-memory book still serves this process */
        }
    }
    return [...changes.keys()].map((key) => (group ? key.slice(1) : key));
}

/**
 * The picture's address, or null when none is known. A Map lookup: safe on the hot path.
 *
 * @param {string|number|null} id
 * @param {{group?: boolean}} [o]
 * @returns {string|null}
 */
export function pictureOf(id, { group = false } = {}) {
    if (id === undefined || id === null || id === "") return null;
    return current().urls.get(keyOf(id, group)) ?? null;
}
