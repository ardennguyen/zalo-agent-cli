/**
 * Names for a list or a page of messages, from the store alone.
 *
 * The messages are drawn from the local database, so their names are too: the owner's alias, the contact name, the
 * Zalo name of the last profile read (./contact-names.js), else the name the messages carried. Nothing here waits for
 * Zalo. What the store cannot name is asked beside the reply, as Zalo does:
 *
 *  - a person no profile was ever read of, once for all callers together ({@link askNames}); one whose profile Zalo
 *    does not give is left alone for {@link MISSING_REST_MS};
 *  - a person whose kind of account no profile said yet (./account-kind.js), once per process, when a list shows kinds;
 *  - the other person of a 1-1 that is opened, when last asked more than {@link OPENED_FRESH_MS} ago;
 *  - Zalo's "too many requests" (221) leaves the people of that request alone for an hour, their stored names shown
 *    (./name-refresh.js, which a restore uses too, with the same parked list).
 *
 * The aliases are not asked here: a control, a failed read and the weekly read bring them (./contact-names.js). A name
 * that changed is told to whoever shows it by `onContactNameChange`, and a reply whose people are being asked about
 * says so (`namesPending`), so a client can read once more.
 */
import { getCarriedName, getDbGeneration } from "./db.js";
import { noteProfiles, pickName, profileNamesFor, profileTypeFor } from "./contact-names.js";
import { labelMessages } from "./current-user-names.js";
import { pictureOf } from "./pictures.js";
import { refreshProfiles } from "./name-refresh.js";
import { userInfoLog } from "../zalo/custom/user-info.js";
import { isBotId } from "./zbot/ingest.js";

/** Opening a 1-1 asks the person's profile again when it was last asked longer ago than this. */
export const OPENED_FRESH_MS = 5 * 60_000;
/** A person whose profile was asked and not given is not asked again before this. */
export const MISSING_REST_MS = 60 * 60_000;
/** A lookup that found no network, or met another lookup's rest, is tried again after this. */
const FAILED_REST_MS = 10 * 60_000;
/** Callers within this time share one request; also the pause between two requests. */
export const JOIN_MS = 300;

const state = {
    generation: -1,
    askedAt: new Map(),
    restUntil: new Map(),
    // Whose profile came in this process: one without a `type` is not asked for it again.
    kindAsked: new Set(),
    queue: new Set(),
    asking: new Set(),
};
let timer = null;
const learned = new Set();

/** The asked and waiting people of the database open now: another account starts empty. */
function current() {
    const generation = getDbGeneration();
    if (state.generation !== generation) {
        Object.assign(state, {
            generation,
            askedAt: new Map(),
            restUntil: new Map(),
            kindAsked: new Set(),
            queue: new Set(),
            asking: new Set(),
        });
    }
    return state;
}

/**
 * People as the picture of a group draws them ({@link askNames} with `pictures` for what is not known yet).
 *
 * @param {string[]} uids - from ./group-picture.js
 * @returns {{userId: string, name: string|null, avatarUrl: string|null}[]}
 */
export function picturePeople(uids) {
    return uids.map((userId) => {
        const { name, source } = storedUserName(userId);
        return { userId, name: source === "uid" ? null : name, avatarUrl: pictureOf(userId) };
    });
}

const isUserId = (id) => /^[1-9][0-9]*$/.test(id);

/**
 * The name to show for a person, from the store: alias, contact name, Zalo name, display name, else the uid.
 *
 * @param {string} uid
 * @returns {{name: string, source: string}}
 */
export function storedUserName(uid) {
    const id = String(uid ?? "");
    const picked = pickName(id, profileNamesFor(id) ?? {});
    return { name: picked.name ?? id, source: picked.source };
}

/**
 * Ask Zalo, beside the caller, about people the store cannot name. Returns at once; never throws.
 *
 * @param {object} api - current session (a proxy that throws while signing in again is fine)
 * @param {Iterable<string>} uids - people shown: only those without a stored profile are asked
 * @param {{opened?: string|null, kinds?: boolean, pictures?: boolean, stateFile?: string|null, log?: (line: string) => void, now?: () => number}} [o] -
 *   `opened`: the peer of a 1-1 just opened, asked again past {@link OPENED_FRESH_MS}; `kinds`: also those
 *   whose kind of account is not known; `pictures`: also, once, those whose picture is not known; `stateFile`: the account's
 *   parked people
 * @returns {boolean} whether any of them is being asked about now: their names may change shortly
 */
export function askNames(
    api,
    uids,
    { opened = null, kinds = false, pictures = false, stateFile = null, log = userInfoLog, now = Date.now } = {},
) {
    const s = current();
    const at = now();
    let pending = false;
    const want = (id, due) => {
        if (s.queue.has(id) || s.asking.has(id)) pending = true;
        else if (due && !(s.restUntil.get(id) > at)) {
            s.queue.add(id);
            pending = true;
        }
    };
    for (const uid of uids) {
        const id = String(uid ?? "");
        const noKind = () => kinds && profileTypeFor(id) === null && !s.kindAsked.has(id);
        const noPicture = () => pictures && !pictureOf(id) && !s.askedAt.has(id);
        if (isUserId(id)) want(id, !profileNamesFor(id) || noKind() || noPicture());
    }
    const peer = String(opened ?? "");
    if (isUserId(peer)) want(peer, !(at - s.askedAt.get(peer) < OPENED_FRESH_MS));
    if (s.queue.size && !s.asking.size && !timer) schedule(api, { stateFile, log, now });
    return pending;
}

/**
 * Be told when a lookup made beside a reply told a name, a kind of account or a picture the store did not
 * have: whoever shows them reads again. A name that changed is told by `onContactNameChange` (./contact-names.js).
 *
 * @param {(ids: string[]) => void} fn
 * @returns {() => void} stop being told
 */
export function onNamesLearned(fn) {
    learned.add(fn);
    return () => learned.delete(fn);
}

function schedule(api, o) {
    timer = setTimeout(() => {
        timer = null;
        run(api, o).catch(() => {});
    }, JOIN_MS);
    timer.unref?.();
}

async function run(api, o) {
    const s = current();
    const ids = [...s.queue];
    if (!ids.length) return;
    s.queue.clear();
    s.asking = new Set(ids);
    try {
        const { generation } = s;
        const r = await refreshProfiles(api, ids, { stateFile: o.stateFile, log: o.log, now: o.now });
        // The database of another account was opened meanwhile: these names are not its.
        if (getDbGeneration() !== generation) return;
        const known = (id) => [profileNamesFor(id), profileTypeFor(id), pictureOf(id)].filter((x) => x !== null).length;
        const before = new Map(ids.map((id) => [id, known(id)]));
        noteProfiles(r.profiles);
        const named = ids.filter((id) => known(id) > before.get(id));
        if (named.length) for (const fn of learned) fn(named);
        const at = o.now();
        for (const id of ids) {
            s.askedAt.set(id, at);
            if (r.profiles.has(id)) s.kindAsked.add(id);
            if (r.profiles.has(id) && profileNamesFor(id)) s.restUntil.delete(id);
            else s.restUntil.set(id, r.parkedUntil ?? at + (r.stoppedBy ? FAILED_REST_MS : MISSING_REST_MS));
        }
    } finally {
        s.asking = new Set();
        if (current().queue.size && !timer) schedule(api, o);
    }
}

/**
 * Messages with the label fields every reply gives (`senderName`, `senderAlias`, `senderZaloName`,
 * `senderDisplayName`, a 1-1's `threadName`), from the store. A person without a stored profile goes by the newest
 * name their messages carried, else one an older cached message did; those are asked about beside the reply.
 *
 * @param {object} api
 * @param {object[]} messages
 * @param {string[]} [dmThreadIds] - 1-1 conversations among them, never group ids
 * @param {{opened?: string|null, stateFile?: string|null}} [o] - see {@link askNames}
 * @returns {{messages: object[], pending: boolean}} copies, and whether a name in them is being asked about
 */
export function withStoredSenderNames(api, messages, dmThreadIds = [], o = {}) {
    const peers = new Set(dmThreadIds.map(String).filter((id) => !isBotId(id)));
    const ids = new Set(peers);
    const carried = new Map();
    for (const m of messages) {
        if (!m?.senderId || isBotId(m.threadId) || isBotId(m.msgId)) continue;
        const id = String(m.senderId);
        ids.add(id);
        const raw = "senderZaloName" in m ? m.senderZaloName : m.senderName;
        const at = Number(m.timestamp) || 0;
        if (raw && !(carried.get(id)?.at > at)) carried.set(id, { name: raw, at });
    }
    const names = new Map();
    for (const id of ids) {
        const stored = storedUserName(id);
        const seen = stored.source === "uid" ? (carried.get(id)?.name ?? carriedBefore(id)) : null;
        names.set(id, seen ? { name: seen, source: "zalo" } : stored);
    }
    const pending = askNames(api, ids, o);
    return { messages: labelMessages(messages, peers, names), pending };
}

function carriedBefore(id) {
    try {
        return getCarriedName(id);
    } catch {
        return null; // no database in this process
    }
}

/** Forget who was asked (tests). */
export function resetAskedNames() {
    clearTimeout(timer);
    timer = null;
    state.generation = -1;
    learned.clear();
}
