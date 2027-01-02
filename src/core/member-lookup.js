/**
 * The people a group without a picture is drawn from (./group-picture.js), when the store does not know them yet, and the
 * groups whose members were never read (joined while this server runs).
 *
 * Zalo reads the first members of its groups together, up to 300 people in one request of the group member read, and
 * groups up to 100 in one. So does this: only for the rows a reply gives, all of them together, one request at a time, and
 * always beside the reply, which never waits. A person or a group Zalo does not answer for rests for a day (kept
 * over a restart), and a refusal for asking too much ends it for an hour. Nothing is asked while other look-ups rest.
 */
import { noteProfiles, profileNamesFor } from "./contact-names.js";
import { getDbGeneration, getSyncState, isDbOpen, setSyncState } from "./db.js";
import { getGroupInfoWatched } from "./group-exit.js";
import { groupSize, pictureMembersOf } from "./group-picture.js";
import { pictureOf } from "./pictures.js";
import { describeLookupError, isRateLimitError, lookupsCoolingDown, userInfoLog } from "../zalo/custom/user-info.js";

/** People in one request, and groups in one. */
export const PEOPLE_PER_REQUEST = 300;
export const GROUPS_PER_REQUEST = 100;
/** Rows read within this time share the requests; also the pause between two. */
export const FACES_JOIN_MS = 300;
/** Not answered for: not asked again before this. */
export const UNANSWERED_REST_MS = 24 * 60 * 60_000;
/** After Zalo refused for too many requests, and after a request that failed. */
const REFUSED_REST_MS = 60 * 60_000;
const FAILED_REST_MS = 10 * 60_000;
const REST_KEY = "groupFacesRest";

const state = { generation: -1, rest: new Map(), groups: new Set(), busy: false, stoppedUntil: 0 };
let timer = null;
const learned = new Set();

function current() {
    const generation = getDbGeneration();
    if (state.generation !== generation) {
        Object.assign(state, { generation, rest: new Map(), groups: new Set(), busy: false, stoppedUntil: 0 });
        try {
            const kept = isDbOpen() ? JSON.parse(getSyncState(REST_KEY) ?? "{}") : {};
            state.rest = new Map(Object.entries(kept).map(([id, until]) => [id, Number(until)]));
        } catch {
            /* a damaged record rests nobody */
        }
    }
    return state;
}

/** Rest what was not answered; `g` before a group's id, which may be a person's number too. */
function restFor(s, keys, until, now) {
    if (!keys.length) return;
    for (const key of keys) s.rest.set(key, until);
    for (const [key, at] of s.rest) if (!(at > now)) s.rest.delete(key);
    try {
        if (isDbOpen()) setSyncState(REST_KEY, JSON.stringify(Object.fromEntries(s.rest)));
    } catch {
        /* kept in memory for this process */
    }
}

const known = (id) => Boolean(profileNamesFor(id) && pictureOf(id));

/** The people of these groups who have to be asked about. */
function missing(s, groupIds, ownId, now) {
    const ids = new Set(
        groupIds.filter((g) => !pictureOf(g, { group: true })).flatMap((g) => pictureMembersOf(g, ownId)),
    );
    return [...ids].filter((id) => !known(id) && !(s.rest.get(id) > now));
}

/**
 * Fill in, beside the caller, what the pictures of these groups need. Returns at once; never throws.
 *
 * @param {object} api - current session
 * @param {string[]} groupIds - the groups of the rows being given, no others
 * @param {{ownId: string|null, readGroups?: boolean, log?: (line: string) => void, now?: () => number}} o -
 *   `readGroups`: also read a group whose members were never read; false while the lists at start are still being read
 * @returns {boolean} whether something is being asked: the rows may change shortly
 */
export function askGroupFaces(api, groupIds, { ownId, readGroups = false, log = userInfoLog, now = Date.now }) {
    const s = current();
    const at = now();
    if (s.stoppedUntil > at) return false;
    const ids = groupIds.map(String);
    const unread = readGroups ? ids.filter((g) => groupSize(g) === null && !(s.rest.get(`g${g}`) > at)) : [];
    if (!unread.length && !missing(s, ids, ownId, at).length) return false;
    for (const id of ids) s.groups.add(id);
    if (!s.busy && !timer) schedule(api, { ownId, readGroups, log, now });
    return true;
}

/**
 * Be told when such a look-up learned something: whoever shows the rows reads them again.
 *
 * @param {() => void} fn
 * @returns {() => void} stop being told
 */
export function onFacesLearned(fn) {
    learned.add(fn);
    return () => learned.delete(fn);
}

function schedule(api, o) {
    timer = setTimeout(() => {
        timer = null;
        run(api, o).catch(() => {});
    }, FACES_JOIN_MS);
    timer.unref?.();
}

const pause = () => new Promise((resolve) => setTimeout(resolve, FACES_JOIN_MS).unref?.());

async function run(api, o) {
    const s = current();
    const { generation } = s;
    const groupIds = [...s.groups];
    s.groups.clear();
    s.busy = true;
    let told = false;
    let first = true;
    // One request for each part, one after another. An answer for another account's database is dropped.
    const each = async (ids, size, ask) => {
        for (let i = 0; i < ids.length; i += size) {
            if (!first) await pause();
            first = false;
            if (getDbGeneration() !== generation || lookupsCoolingDown()) return false;
            if (!(await ask(ids.slice(i, i + size)))) return false;
        }
        return true;
    };
    try {
        const unread = o.readGroups
            ? groupIds.filter((g) => groupSize(g) === null && !(s.rest.get(`g${g}`) > o.now()))
            : [];
        const wentOn = await each(unread, GROUPS_PER_REQUEST, async (part) => {
            await getGroupInfoWatched(api, o.ownId, part);
            if (getDbGeneration() !== generation) return false;
            const none = part.filter((g) => groupSize(g) === null);
            restFor(
                s,
                none.map((g) => `g${g}`),
                o.now() + UNANSWERED_REST_MS,
                o.now(),
            );
            told ||= none.length < part.length;
            return true;
        });
        if (!wentOn) return;
        await each(missing(s, groupIds, o.ownId, o.now()), PEOPLE_PER_REQUEST, async (part) => {
            const { profiles } = (await api.getGroupMembersInfo(part)) ?? {};
            if (getDbGeneration() !== generation) return false;
            noteProfiles(
                new Map(
                    Object.entries(profiles ?? {})
                        .filter(([, p]) => p && typeof p === "object")
                        .map(([key, p]) => [key.replace(/_0$/, ""), p]),
                ),
            );
            const none = part.filter((id) => !known(id));
            restFor(s, none, o.now() + UNANSWERED_REST_MS, o.now());
            told ||= none.length < part.length;
            return true;
        });
    } catch (e) {
        const refused = Number(e?.code) === 221 || isRateLimitError(e);
        s.stoppedUntil = o.now() + (refused ? REFUSED_REST_MS : FAILED_REST_MS);
        o.log(`group pictures: look-up stopped (${describeLookupError(e)})`);
    } finally {
        s.busy = false;
        if (told) for (const fn of learned) fn();
        if (current().groups.size && !timer) schedule(api, o);
    }
}

const readingAgain = new Set();

/**
 * Read one group again beside the caller, for what its last read said may no longer hold. Never throws; one request at
 * a time for a group, none while other look-ups rest. Whoever shows the rows is told ({@link onFacesLearned}).
 *
 * @param {object} api - current session
 * @param {string} groupId
 * @param {{ownId: string|null, log?: (line: string) => void}} o
 * @returns {Promise<boolean>} whether it was read
 */
export async function readGroupAgain(api, groupId, { ownId, log = userInfoLog }) {
    const id = String(groupId);
    if (readingAgain.has(id) || lookupsCoolingDown()) return false;
    readingAgain.add(id);
    try {
        await getGroupInfoWatched(api, ownId, [id]);
        for (const fn of learned) fn();
        return true;
    } catch (e) {
        log(`group status: not read again (${describeLookupError(e)})`);
        return false;
    } finally {
        readingAgain.delete(id);
    }
}

/**
 * Read these groups again beside the caller: what the last reads said may have changed with nobody telling it (a group
 * that became a community, new admins). Never throws; whoever shows the rows is told once, as above.
 *
 * @param {object} api - current session
 * @param {string[]} groupIds
 * @param {{ownId: string|null, log?: (line: string) => void, between?: () => Promise<unknown>}} o - `between`: waited
 *   for after each request
 * @returns {Promise<number>} how many were asked for and answered
 */
export async function readGroupsAgain(api, groupIds, { ownId, log = userInfoLog, between = pause }) {
    let read = 0;
    try {
        for (let i = 0; i < groupIds.length && !lookupsCoolingDown(); i += GROUPS_PER_REQUEST) {
            const part = groupIds.slice(i, i + GROUPS_PER_REQUEST);
            await getGroupInfoWatched(api, ownId, part);
            read += part.length;
            await between();
        }
    } catch (e) {
        log(`groups: not all read again (${describeLookupError(e)})`);
    }
    if (read) for (const fn of learned) fn();
    return read;
}

/** Forget what is waiting (tests). */
export function resetGroupFaces() {
    clearTimeout(timer);
    timer = null;
    state.generation = -1;
    learned.clear();
}
