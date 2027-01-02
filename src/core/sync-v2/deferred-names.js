/**
 * Names a restore did not look up because Zalo was limiting lookups (code 221), kept for the fill-in.
 *
 * A restore that meets the limit stops asking for the rest of its run (./senders.js): its rows keep the opaque
 * sender id, or the user id with no name. What it could not ask for is queued in
 * `<account dir>/sync/names-deferred.json` (0600): `{"opaque": [...], "uids": [...]}`, ids only. The fill-in runs at
 * the end of a restore and at the start of the next one, while lookups are not resting: an opaque id that now
 * resolves gives its rows the user id (and the name where they have none), a user id gives its nameless rows the
 * name. What still does not resolve stays queued; nothing is asked while the cool-down lasts.
 *
 * The same limit leaves whole 1-1 conversations under the phone's opaque id (`oneone/<id>`): beside the person's real
 * conversation, with no name, and nothing can be sent to them. They need no queue, the database lists them; the fill-in
 * moves each into the conversation of the user it resolves to. A daemon also runs it by itself
 * ({@link startDeferredNames}), so nothing waits for another restore.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../zalo/kernel/atomic-file.js";
import { resolveNonFriendDms } from "../../zalo/custom/gid.js";
import { LOOKUP_COOL_DOWN_MS, lookupsCoolingDown, runPacedBatches } from "../../zalo/custom/user-info.js";
import {
    ASK_TIMES,
    anyStoredName,
    askedInVain,
    fillBlankSenderName,
    fillOpaqueSender,
    firstJoinOf,
    isDbOpen,
    listOpaqueDms,
    listUntitledDms,
    openOpaqueIds,
    rekeyOpaqueDm,
    rememberOpaqueIds,
    upsertThread,
    wantOpaqueIds,
} from "../db.js";
import { fetchMemberNames, groupMemberUids, MEMBER_BATCH } from "../group-members.js";
import { onWantedIds, takeWantedIds } from "../opaque-ids.js";
import { fillInSlices, stepPause } from "./slices.js";
import { callRead } from "../../zalo/reads.js";

/** Ids one step of the fill-in asks for; what it brought is stored before the next. */
export const LOOKUP_STEP = 500;
/** User ids a lookup answered without a name for (closed accounts): not asked for again by this process. */
const nameless = new Set();

/**
 * The daemon's fill-in keeps to a rest of its own. Lookups rest process-wide after Zalo limits `getUserInfo`, which
 * a daemon with many untitled conversations meets again and again: waiting for that rest to end, the fill-in that
 * would name them never ran. The two requests it makes, `gid/decrypt` and `getminiprofiles`, are limited apart.
 */
let ownRestUntil = 0;
const OWN_PACE = {
    resting: () => ownRestUntil > Date.now(),
    onLimit: (why, log) => {
        ownRestUntil = Date.now() + LOOKUP_COOL_DOWN_MS;
        log(`names fill-in: Zalo is limiting its lookups (${why}); it rests for ${LOOKUP_COOL_DOWN_MS / 60_000} min`);
    },
};

/** @param {string} accountDir */
export const deferredNamesPath = (accountDir) => join(accountDir, "sync", "names-deferred.json");

/**
 * What is queued.
 *
 * @param {string} accountDir
 * @returns {{opaque: string[], uids: string[]}}
 */
export function readDeferredNames(accountDir) {
    try {
        const s = JSON.parse(readFileSync(deferredNamesPath(accountDir), "utf8"));
        return {
            opaque: Array.isArray(s?.opaque) ? s.opaque.map(String) : [],
            uids: Array.isArray(s?.uids) ? s.uids.map(String) : [],
        };
    } catch {
        return { opaque: [], uids: [] };
    }
}

function writeDeferred(accountDir, { opaque, uids }) {
    const file = deferredNamesPath(accountDir);
    if (!opaque.length && !uids.length) {
        rmSync(file, { force: true });
        return;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify({ opaque, uids }) + "\n", { mode: 0o600 });
}

/**
 * Add ids to the queue.
 *
 * @param {string} accountDir
 * @param {{opaque?: string[], uids?: string[]}} add
 * @returns {{opaque: number, uids: number}} what the queue holds now
 */
export function queueDeferredNames(accountDir, { opaque = [], uids = [] } = {}) {
    const cur = readDeferredNames(accountDir);
    const next = {
        opaque: [...new Set([...cur.opaque, ...opaque.map(String)])],
        uids: [...new Set([...cur.uids, ...uids.map(String)])],
    };
    if (next.opaque.length !== cur.opaque.length || next.uids.length !== cur.uids.length)
        writeDeferred(accountDir, next);
    return { opaque: next.opaque.length, uids: next.uids.length };
}

/**
 * Fill in the queued names, unless lookups are resting. Needs the account's database open.
 *
 * @param {object} api
 * @param {string} accountDir
 * @param {object} [o]
 * @param {(m: string) => void} [o.log]
 * @param {AbortSignal} [o.signal]
 * @param {Function} [o.resolveUsers] - opaque ids -> users (a test seam)
 * @param {(uids: string[]) => Promise<Map<string, string>>} [o.lookupNames] - user ids -> names, "" for one that has
 *   none, no entry for one that was not answered (a test seam)
 * @param {(moved: Map<string, string>) => void} [o.onMoved] - conversations moved to their user, or titled: user id -> name
 * @param {boolean} [o.ownLimit] - keep to the fill-in's own rest, not the process-wide one ({@link OWN_PACE})
 * @returns {Promise<{skipped: boolean, filled: number, left: number, chats?: number}>} `chats`: conversations moved
 */
export async function fillDeferredNames(
    api,
    accountDir,
    {
        log = () => {},
        signal,
        resolveUsers = resolveNonFriendDms,
        lookupNames = null,
        onMoved = () => {},
        ownLimit = false,
    } = {},
) {
    const chats = listOpaqueDms();
    const untitled = listUntitledDms().filter((id) => !nameless.has(id));
    if (!chats.length && !untitled.length && !existsSync(deferredNamesPath(accountDir)))
        return { skipped: false, filled: 0, left: 0 };
    const queued = readDeferredNames(accountDir);
    const left = queued.opaque.length + queued.uids.length + chats.length + untitled.length;
    const pace = ownLimit ? OWN_PACE : {};
    const resting = () => (pace.resting ?? lookupsCoolingDown)() || signal?.aborted === true;
    if (resting()) return { skipped: true, filled: 0, left };
    const numeric = (u) => Boolean(u) && /^[1-9][0-9]*$/.test(String(u.id));
    let filled = 0;
    const opaqueLeft = new Set(queued.opaque);
    const uidsLeft = new Set(queued.uids);
    // Only what this run settled is taken off the queue: a restore, in this process or another, may add to it meanwhile.
    const settled = new Set();
    const nowUids = new Set();
    const keep = () => {
        const cur = readDeferredNames(accountDir);
        const open = (ids) => [...new Set(ids)].filter((id) => !settled.has(id));
        writeDeferred(accountDir, { opaque: open(cur.opaque), uids: open([...cur.uids, ...nowUids]) });
        settled.clear();
        nowUids.clear();
    };
    // Whose the ids are, first and without their names: another request, with a limit of its own that a few hundred
    // names already meet. A name this database holds is used; the others are asked for at the end.
    const nameOf = (u) => (u.known ??= u.name ||= anyStoredName(u.id));

    // The conversations before the senders: there are few of them, and they are what the owner sees.
    let chatsMoved = 0;
    if (chats.length) {
        const users = await resolveUsers(api, chats, log, { signal, names: false, pace });
        const found = chats.map((id) => [id, users.get(id)]).filter(([, u]) => numeric(u));
        filled += (await fillInSlices(found, ([id, u], limit) => rekeyOpaqueDm(id, u.id, nameOf(u), { limit })))
            .changed;
        chatsMoved = found.length;
        for (const [, u] of found) if (!u.name) untitled.push(String(u.id));
        if (found.length) onMoved(new Map(found.map(([, u]) => [String(u.id), u.name || ""])));
    }

    // In steps, each kept as it is done: a limit (or a stop) part way loses nothing. Within one, at most FILL_CHUNK
    // rows of one sender per transaction (./slices.js): one sender can have tens of thousands of rows.
    for (let at = 0; at < queued.opaque.length && !resting(); at += LOOKUP_STEP) {
        if (at) await stepPause(); // the slices hand the loop back within a step, not between two
        const step = queued.opaque.slice(at, at + LOOKUP_STEP);
        const users = await resolveUsers(api, step, log, { signal, names: false, pace });
        const found = step.map((id) => [id, users.get(id)]).filter(([, u]) => numeric(u));
        filled += (await fillInSlices(found, ([id, u], limit) => fillOpaqueSender(id, u.id, nameOf(u), { limit })))
            .changed;
        for (const [id, u] of found) {
            opaqueLeft.delete(id);
            settled.add(id);
            if (u.name) continue;
            uidsLeft.add(String(u.id));
            nowUids.add(String(u.id));
        }
        if (found.length) keep();
    }

    // The names, the untitled conversations' first. One a lookup answers without a name for is not asked for again by
    // this process.
    const titles = new Set(untitled);
    const wanted = [...new Set([...titles, ...uidsLeft])].filter((id) => !nameless.has(id));
    for (let at = 0; at < wanted.length && !resting(); at += LOOKUP_STEP) {
        if (at) await stepPause();
        const step = wanted.slice(at, at + LOOKUP_STEP);
        const names = lookupNames ? await lookupNames(step) : await namesOf(api, step, log, signal, pace);
        const named = step.map((uid) => [uid, names.get(uid)]).filter(([, name]) => name);
        filled += (await fillInSlices(named, ([uid, name], limit) => fillBlankSenderName(uid, name, { limit })))
            .changed;
        const titled = named.filter(([uid]) => titles.has(uid));
        await fillInSlices(titled, ([uid, name]) => {
            upsertThread({ threadId: uid, type: "dm", name, nameHint: true, lastUpdate: 0 });
            return 0;
        });
        if (titled.length) onMoved(new Map(titled));
        for (const [uid] of named) {
            uidsLeft.delete(uid);
            settled.add(uid);
            titles.delete(uid);
        }
        // Only an account Zalo answered for: one whose request failed is asked for again by the next run.
        for (const uid of step) if (names.get(uid) === "") nameless.add(uid);
        if (named.length) keep();
    }
    keep();
    const still = opaqueLeft.size + uidsLeft.size + titles.size + chats.length - chatsMoved;
    log(`names filled in: ${filled} message row(s) updated; ${still} id(s) still queued`);
    return { skipped: false, filled, left: still, chats: chatsMoved };
}

/** Ids one request asks for; groups looked at for names per run. */
const ID_STEP = 50;
const NAME_GROUPS = 5;
/** Counted for an id that neither Zalo nor a name told: it is left alone. */
const GIVEN_UP = 1000;
/** A group whose members could not be read is read again after this pause, so many times. */
const NAME_PAUSE_MS = 30 * 60_000;
const NAME_TRIES = 10;
/** groupId -> when its members may be read again. */
const groupRest = new Map();

/**
 * Find out whose the noted opaque ids are (../opaque-ids.js): Zalo is asked; for one it does not tell, twice, the
 * members of the group it is tagged in decide, when exactly one of them has the tag's very name and is not known to
 * have joined after it. Then it is kept as
 * matched by name, and Zalo's word replaces it. Otherwise it stays unknown. A tag that came without an id is matched by
 * name at once.
 *
 * @param {object} api
 * @param {object} [o]
 * @param {(m: string) => void} [o.log]
 * @param {Function} [o.resolveUsers] - opaque ids -> users (a test seam)
 * @param {(groupId: string) => Promise<{uid: string, name: string}[]>} [o.membersOf] - every member of a group with
 *   their Zalo name; throws when they are not all known (a test seam)
 * @param {() => number} [o.now] - a test seam
 * @returns {Promise<{found: number, byName: number}>}
 */
export async function findOpaqueIds(
    api,
    {
        log = () => {},
        resolveUsers = resolveNonFriendDms,
        membersOf = (id) => namedMembers(api, id),
        now = Date.now,
    } = {},
) {
    wantOpaqueIds(takeWantedIds().map((id) => ({ id })));
    let found = 0;
    const open = openOpaqueIds({ most: ASK_TIMES, limit: 5000 }).map((r) => r.id);
    for (let at = 0; at < open.length && !OWN_PACE.resting(); at += ID_STEP) {
        if (at) await stepPause();
        const ids = open.slice(at, at + ID_STEP);
        let answered = false;
        const users = await resolveUsers(api, ids, log, {
            names: false,
            pace: OWN_PACE,
            onAnswer: () => {
                answered = true;
            },
        });
        found += rememberOpaqueIds(ids.filter((id) => users.has(id)).map((id) => [id, users.get(id).id]));
        // A request that failed says nothing of them.
        if (answered || users.size) askedInVain(ids);
    }
    let byName = 0;
    const groups = new Map();
    for (const r of openOpaqueIds({ most: ASK_TIMES + NAME_TRIES, limit: 5000 }))
        if (r.asked >= ASK_TIMES && r.threadId && r.name && !(groupRest.get(r.threadId) > now()))
            groups.set(r.threadId, [...(groups.get(r.threadId) ?? []), r]);
    for (const [groupId, tags] of [...groups].slice(0, NAME_GROUPS)) {
        if (OWN_PACE.resting()) break;
        const ids = tags.map((t) => t.id);
        try {
            const members = await membersOf(groupId);
            for (const { id, name, sentAt } of tags) {
                const same = members.filter((m) => m.name === name);
                // Whoever joined after the message was sent is not whom it tags.
                if (same.length === 1 && !isLater(firstJoinOf(groupId, same[0].uid), sentAt))
                    byName += rememberOpaqueIds([[id, same[0].uid]], { byName: true });
            }
            groupRest.delete(groupId);
            askedInVain(ids, GIVEN_UP);
        } catch (e) {
            groupRest.set(groupId, now() + NAME_PAUSE_MS);
            askedInVain(ids);
            log(`the members of a group could not be read for the names of its tags: ${e?.message || e}`);
        }
    }
    if (found || byName) log(`people named in messages from the phone: ${found} found, ${byName} by their name`);
    return { found, byName };
}

/** Whether somebody joined after a message was sent, as far as both times are known. */
const isLater = (joined, sentAt) => Boolean(joined && sentAt && joined > sentAt);

/**
 * The largest group whose members are all read and named for the tags of a restore. This runs by itself: a community of
 * a thousand would be some thirty requests in a row, for the few tags its names could settle.
 */
export const NAMED_GROUP_MAX = 300;

/** A group's members with their Zalo names; throws unless every one is known, for a name must be the only one. */
export async function namedMembers(api, groupId) {
    const { uids, totalMember } = await groupMemberUids(api, groupId, { most: NAMED_GROUP_MAX });
    if (totalMember > NAMED_GROUP_MAX) throw new Error(`more than ${NAMED_GROUP_MAX} members are not read for this`);
    if (!uids.length || uids.length < totalMember) throw new Error("not all members are listed");
    const { zaloNames } = await fetchMemberNames(api, uids, { batchSize: MEMBER_BATCH });
    if (zaloNames.size < uids.length) throw new Error("not all members have a known name");
    return uids.map((uid) => ({ uid, name: zaloNames.get(uid) }));
}

/** The pause between a reader meeting an unknown id and the request for it: others of the same page join. */
const ID_SOON_MS = 1000;

/** How long a daemon waits before the first fill-in after it starts, and between two. */
export const FILL_FIRST_MS = 60_000;
export const FILL_EVERY_MS = 30 * 60_000;
/** The pause while something was filled in and more is left: just past the rest a rate limit asks for. */
export const FILL_AGAIN_MS = LOOKUP_COOL_DOWN_MS + 60_000;

/**
 * Run the fill-in from a daemon: once shortly after it starts, then every half hour, sooner while it gets through a
 * long queue. A run with nothing queued asks nothing.
 *
 * @param {object} o
 * @param {() => object|null} o.getApi
 * @param {string} o.accountDir
 * @param {(m: string) => void} [o.log]
 * @param {(moved: Map<string, string>) => void} [o.onMoved]
 * @param {number} [o.firstMs]
 * @param {number} [o.everyMs]
 * @param {number} [o.againMs]
 * @param {Function} [o.fill] - a test seam
 * @param {Function} [o.findIds] - a test seam
 * @returns {{stop: () => void}}
 */
export function startDeferredNames({
    getApi,
    accountDir,
    log = () => {},
    onMoved,
    firstMs = FILL_FIRST_MS,
    everyMs = FILL_EVERY_MS,
    againMs = FILL_AGAIN_MS,
    fill = fillDeferredNames,
    findIds = findOpaqueIds,
}) {
    let timer = null;
    let idTimer = null;
    let finding = null;
    const findOnce = async () => {
        try {
            const api = getApi();
            if (api && isDbOpen()) await findIds(api, { log });
        } catch (e) {
            log(`people named in messages from the phone: ${e?.message || e}`);
        }
    };
    // Cleared once it is over, never before it is set: a run without a session ends at once.
    const ids = () =>
        (finding ??= findOnce().finally(() => {
            finding = null;
        }));
    onWantedIds(() => {
        if (idTimer || stopped) return;
        idTimer = setTimeout(async () => {
            if (finding) await finding;
            idTimer = null;
            await ids();
        }, ID_SOON_MS);
        idTimer.unref?.();
    });
    let stopped = false;
    const run = async () => {
        let wait = everyMs;
        try {
            const api = getApi();
            if (api && isDbOpen()) {
                const r = await fill(api, accountDir, { log, onMoved, ownLimit: true });
                if (r.filled && r.left) wait = againMs;
            }
        } catch (e) {
            log(`names fill-in failed: ${e?.message || e}`);
        }
        await ids();
        if (!stopped) plan(wait);
    };
    const plan = (ms) => {
        timer = setTimeout(run, ms);
        timer.unref?.();
    };
    plan(firstMs);
    return {
        stop() {
            stopped = true;
            clearTimeout(timer);
            clearTimeout(idTimer);
            onWantedIds(null);
        },
    };
}

/**
 * User ids -> names, through the short profiles (`getminiprofiles`), which answer for closed accounts too: "" for an
 * account answered without a name, no entry for one whose request failed or was not made.
 */
async function namesOf(api, uids, log, signal, pace) {
    const out = new Map();
    await runPacedBatches(uids, {
        batchSize: 100,
        label: "getminiprofiles",
        log,
        signal,
        ...pace,
        call: async (batch) => {
            const reply = await callRead(api, "mini-profiles", { ids: batch });
            const profiles = Object.values(reply?.data ?? reply ?? {}).filter((p) => p?.userId);
            // A reply with no profile at all says nothing about anyone.
            if (profiles.length) for (const uid of batch) out.set(String(uid), "");
            for (const p of profiles) out.set(String(p.userId), p.zaloName || p.displayName || "");
            return reply;
        },
    });
    return out;
}
