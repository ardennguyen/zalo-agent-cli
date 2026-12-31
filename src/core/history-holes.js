/**
 * Holes in a conversation's stored messages.
 *
 * Reading back page by page, the stored messages of a group are one stretch: nothing is missing between its oldest and
 * its newest. A jump to an old message (`zalo_get_history` `around`) stores the messages around it, far from that
 * stretch: between the two others may lie that this device does not hold. Such a place is a hole. A reader that pages
 * through the store stops at one and has it filled from its own side, a page at a time, so no message is passed over
 * without a word.
 *
 * Kept per conversation in `sync_state`, so a hole outlives a restart. `from` and `to` are the stored messages on its
 * older and its newer side; only what lies strictly between them may be missing.
 *
 * Where Zalo withholds what is in between (it serves only messages since this login), asking again brings nothing: such a
 * place is kept as `withheld`. A reader goes on over it and is told, until a sync from the phone reached over it.
 *
 * Only a group's and My Documents' messages can be asked of Zalo, so only they ever have a hole.
 */
import {
    clearSyncState,
    getMessageById,
    getMessagesAround,
    getPendingSyncGaps,
    getSyncState,
    setSyncState,
    syncStateKeys,
} from "./db.js";
import { isAlarmingGap } from "./listener-lifecycle.js";

/** The sync_state key of a conversation's holes, as JSON. */
export const holesKey = (threadId) => `historyHoles:${threadId}`;

/** How long a refusal to fill a hole is believed before Zalo is asked again. */
export const REFUSED_MS = 15 * 60 * 1000;

/** Refusals remembered. */
const REFUSED_KEPT = 1000;

/** `<conversation>:<side>:<from>:<to>` -> when Zalo refused to fill that hole from that side, and in what words. */
const refusals = new Map();

const refusalKey = (threadId, hole, side) => `${threadId}:${side}:${hole.from.id}:${hole.to.id}`;

const refusalOf = (threadId, hole, side) => {
    const r = refusals.get(refusalKey(threadId, hole, side));
    return r && Date.now() - r.at < REFUSED_MS ? r : null;
};

/** A message Zalo knows by its id; a row made here has another kind of id, and Zalo cannot be asked from it. */
const isZaloId = (id) => /^\d+$/.test(String(id ?? ""));

/** @typedef {{id: string, ts: number}} Place */
/** @typedef {{from: Place, to: Place, withheld?: true}} Hole */

const placeOf = (row) => ({ id: String(row.msgId), ts: Number(row.timestamp) || 0 });

/** Whether `a` is older than `b`: by time, then by id. */
const older = (a, b) => (a.ts !== b.ts ? a.ts < b.ts : BigInt(a.id) < BigInt(b.id));

const isPlace = (p) => Boolean(p) && isZaloId(p.id) && Number(p.ts) > 0;

/** What a reader is told of a place Zalo withholds. */
const WITHHELD = "older than this login";

/** Whether a finished sync from the phone reached over a place: then the phone has nothing more for it either. */
function synced(hole) {
    const num = (key) => Number(getSyncState(key) || Number.NaN);
    if (num("fullSyncOkAt") > hole.to.ts) return true;
    return num("lastSyncOkAt") > hole.to.ts && num("lastSyncOkFrom") <= hole.from.ts;
}

/**
 * Whether two neighboring stored messages are known to be neighbors in the conversation too: a sync reached over them,
 * or the older one came over this account's own connection, which since then has no window recorded as missed there.
 */
function covered({ from, to }) {
    if (synced({ from, to })) return true;
    let src = null;
    try {
        src = JSON.parse(getMessageById(from.id)?.raw_data ?? "{}")?.src;
    } catch {
        /* not known where it came from */
    }
    if (src !== "listen" && src !== "offline") return false;
    return !getPendingSyncGaps().some((g) => isAlarmingGap(g) && g.fromTs < to.ts && g.toTs > from.ts);
}

/**
 * A sync from the phone finished: the withheld places it reached over are filled, in every conversation. Forgotten at
 * once, for a later, shorter sync says nothing of them.
 *
 * @param {number} from - epoch ms, how far back it reached
 * @param {number} [now]
 */
export function forgetSynced(from, now = Date.now()) {
    const since = Number(from);
    for (const key of syncStateKeys(holesKey(""))) {
        const threadId = key.slice(holesKey("").length);
        const places = placesOf(threadId);
        const reached = (h) => h.withheld && h.to.ts < now && since < h.to.ts;
        if (!places.some(reached)) continue;
        const left = places.flatMap((h) => {
            if (!reached(h)) return [h];
            if (since <= h.from.ts) return [];
            // Reached in part: what is missing lies before the first message it brought.
            const first = neighbor(threadId, { id: "0", ts: since }, "newer");
            return [first && older(first, h.to) ? { ...h, to: first } : h];
        });
        write(threadId, left);
    }
}

/**
 * A conversation's holes, oldest first: the places Zalo can be asked for.
 *
 * @param {string} threadId
 * @returns {Hole[]}
 */
export const holesOf = (threadId) => placesOf(threadId).filter((h) => !h.withheld);

/**
 * The holes of a conversation and the places Zalo withholds, oldest first. One whose older side is gone with all before it
 * (purged) is none any more: asking for older messages goes on from there as always. Where only the message at its edge
 * was removed, the next one is its edge. Messages that came into a withheld place by themselves split it: between two of
 * them others may be missing as well.
 *
 * @param {string} threadId
 * @returns {Hole[]}
 */
function placesOf(threadId) {
    let holes;
    try {
        const raw = getSyncState(holesKey(threadId));
        if (!raw) return [];
        holes = JSON.parse(raw);
    } catch {
        return []; // no db open in this process, or unreadable: read as one stretch, as before
    }
    if (!Array.isArray(holes)) return [];
    return holes
        .filter((h) => isPlace(h?.from) && isPlace(h?.to) && older(h.from, h.to))
        .flatMap((h) => {
            const from = getMessageById(h.from.id) ? h.from : neighbor(threadId, h.from, "older");
            const to = getMessageById(h.to.id) ? h.to : neighbor(threadId, h.to, "newer");
            if (!from || !to) return [];
            const stops = [from, ...(h.withheld ? storedInside(threadId, from, to) : []), to];
            return stops.slice(1).map((stop, i) => ({ ...h, from: stops[i], to: stop }));
        })
        .sort((a, b) => (older(a.from, b.from) ? -1 : 1));
}

function write(threadId, holes) {
    if (holes.length) setSyncState(holesKey(threadId), JSON.stringify(holes));
    else clearSyncState(holesKey(threadId));
}

/** What is left of the holes once everything from `lo` to `hi` is stored. */
function without(holes, lo, hi) {
    return holes.flatMap((h) => {
        if (!older(h.from, hi) || !older(lo, h.to)) return [h];
        const rest = [];
        if (older(h.from, lo)) rest.push({ from: h.from, to: lo });
        if (older(hi, h.to)) rest.push({ from: hi, to: h.to });
        return rest;
    });
}

/** The nearest stored message on one side of a place that Zalo knows by its id. */
function neighbor(threadId, place, side) {
    const anchor = { msgId: place.id, timestamp: place.ts };
    const near = getMessagesAround(threadId, anchor, side === "older" ? 20 : 0, side === "newer" ? 20 : 0);
    const rows = side === "older" ? near.before.reverse() : near.after;
    const row = rows.find((r) => isZaloId(r.msgId));
    return row ? placeOf(row) : null;
}

/** Messages a withheld place is split at, the oldest first; what lies behind the last of them stays one place. */
const SPLIT_AT = 50;

/** The stored messages between two places that Zalo knows by their id, oldest first, {@link SPLIT_AT} rows read. */
function storedInside(threadId, from, to) {
    return getMessagesAround(threadId, { msgId: from.id, timestamp: from.ts }, 0, SPLIT_AT)
        .after.filter((r) => isZaloId(r.msgId))
        .map(placeOf)
        .filter((p) => older(from, p) && older(p, to))
        .sort((a, b) => (older(a, b) ? -1 : 1));
}

/** The oldest and the newest stored message of a page, or null when none of it is stored. */
function edgesOf(threadId, msgIds) {
    const places = msgIds
        .filter(isZaloId)
        .map((id) => getMessageById(String(id)))
        .filter((r) => r && String(r.threadId) === String(threadId))
        .map(placeOf)
        .sort((a, b) => (older(a, b) ? -1 : 1));
    return places.length ? { lo: places[0], hi: places.at(-1) } : null;
}

/**
 * Note a page stored from the middle of a conversation: the holes it fills, and those it leaves on its two sides.
 *
 * @param {string} threadId
 * @param {string[]} msgIds - the page, in any order: nothing is missing between its oldest and its newest
 * @param {Set<string>} held - those of them that were stored before it came
 * @param {{filtered?: boolean}} [o] - `filtered`: Zalo withheld some, so the page may end where this login began, and
 *   what is stored before its oldest message, held or not, is its neighbor only where that is known ({@link covered})
 */
export function noteStretch(threadId, msgIds, held, { filtered = false } = {}) {
    const edges = edgesOf(threadId, msgIds);
    if (!edges) return;
    const { lo, hi } = edges;
    const before = placesOf(threadId);
    const holes = without(before, lo, hi);
    // A page that ends at a message already held is joined to what that one is part of.
    if ((filtered || !held.has(lo.id)) && !holes.some((h) => h.to.id === lo.id)) {
        const from = neighbor(threadId, lo, "older");
        if (from && !(held.has(lo.id) && covered({ from, to: lo }))) holes.push({ from, to: lo });
    }
    if (!held.has(hi.id) && !holes.some((h) => h.from.id === hi.id)) {
        const to = neighbor(threadId, hi, "newer");
        if (to) holes.push({ from: hi, to });
    }
    if (holes.length || before.length) write(threadId, holes);
}

/**
 * Note a page that goes on from one side of a hole.
 *
 * @param {string} threadId
 * @param {Hole} hole
 * @param {"older"|"newer"} side - `older`: the page is what comes before the hole's newer side
 * @param {string[]} msgIds
 * @returns {boolean} whether the hole became smaller or was closed
 */
export function noteFill(threadId, hole, side, msgIds) {
    const edges = edgesOf(threadId, msgIds);
    if (!edges) return false;
    const lo = side === "older" ? edges.lo : hole.from;
    const hi = side === "older" ? hole.to : edges.hi;
    if (side === "older" ? !older(lo, hole.to) : !older(hole.from, hi)) return false;
    write(threadId, without(placesOf(threadId), lo, hi));
    return true;
}

/**
 * Nothing more can be had of Zalo for a hole: its two sides are read as neighbors.
 *
 * @param {string} threadId
 * @param {Hole} hole
 * @param {{withheld?: boolean}} [o] - `withheld`: because Zalo does not serve what is there, so readers are told
 */
export function closeHole(threadId, hole, { withheld = false } = {}) {
    write(
        threadId,
        placesOf(threadId).flatMap((h) => {
            if (h.from.id !== hole.from.id) return [h];
            return withheld && !synced(h) ? [{ ...h, withheld: true }] : [];
        }),
    );
}

/**
 * Zalo refused to fill a hole from one side. The hole stays one, so that a later try can still fill it; until
 * {@link REFUSED_MS} is over a reader who comes from that side is given the stored messages behind it.
 *
 * @param {string} threadId
 * @param {Hole} hole
 * @param {"older"|"newer"} side - as for {@link noteFill}
 * @param {string} message - what Zalo said
 */
export function noteRefusal(threadId, hole, side, message) {
    const key = refusalKey(threadId, hole, side);
    refusals.delete(key);
    refusals.set(key, { at: Date.now(), message });
    if (refusals.size > REFUSED_KEPT) refusals.delete(refusals.keys().next().value);
}

/**
 * The holes that lie between two times, whole or in part, and that a reader was led over because Zalo refused to fill
 * them or withholds what is there, oldest first. One that only begins or ends at such a time is not between them.
 *
 * @param {string} threadId
 * @param {number} lo - epoch ms
 * @param {number} hi - epoch ms
 * @returns {Array<Hole & {message: string}>}
 */
export function passedHoles(threadId, lo, hi) {
    return placesOf(threadId).flatMap((h) => {
        if (h.from.ts >= hi || h.to.ts <= lo) return [];
        if (h.withheld) return [{ ...h, message: WITHHELD }];
        const r = refusalOf(threadId, h, "older") ?? refusalOf(threadId, h, "newer");
        return r ? [{ ...h, message: r.message }] : [];
    });
}

/**
 * The hole a reader who goes back in time meets first. One Zalo just refused to fill from there is passed over.
 *
 * @param {string} threadId
 * @param {number|null} [before] - epoch ms: they hold everything from there on; null: from the newest message
 * @param {{refused?: boolean}} [opts] - `refused`: also one Zalo refused to fill or withholds
 * @returns {Hole|null}
 */
export function holeBelow(threadId, before = null, { refused = false } = {}) {
    return (
        (refused ? placesOf : holesOf)(threadId).findLast(
            (h) => (before === null || h.to.ts <= before) && (refused || !refusalOf(threadId, h, "older")),
        ) ?? null
    );
}

/**
 * The hole a reader who goes on from a time meets first. A time inside a hole is not one they came to by reading, so
 * that hole is not theirs. One Zalo just refused to fill from there is passed over.
 *
 * @param {string} threadId
 * @param {number|null} since - epoch ms
 * @param {{refused?: boolean}} [opts] - `refused`: also one Zalo refused to fill or withholds
 * @returns {Hole|null}
 */
export function holeAbove(threadId, since, { refused = false } = {}) {
    return (
        (refused ? placesOf : holesOf)(threadId).find(
            (h) => (since === null || h.from.ts + 1 >= since) && (refused || !refusalOf(threadId, h, "newer")),
        ) ?? null
    );
}
