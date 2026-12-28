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
 * Only a group's and My Documents' messages can be asked of Zalo, so only they ever have a hole.
 */
import { clearSyncState, getMessageById, getMessagesAround, getSyncState, setSyncState } from "./db.js";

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
/** @typedef {{from: Place, to: Place}} Hole */

const placeOf = (row) => ({ id: String(row.msgId), ts: Number(row.timestamp) || 0 });

/** Whether `a` is older than `b`: by time, then by id. */
const older = (a, b) => (a.ts !== b.ts ? a.ts < b.ts : BigInt(a.id) < BigInt(b.id));

const isPlace = (p) => Boolean(p) && isZaloId(p.id) && Number(p.ts) > 0;

/**
 * A conversation's holes, oldest first. One whose older side is gone (its messages were purged) is none any more:
 * asking for older messages goes on from there as always.
 *
 * @param {string} threadId
 * @returns {Hole[]}
 */
export function holesOf(threadId) {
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
        .filter((h) => getMessageById(h.from.id) && getMessageById(h.to.id))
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
 */
export function noteStretch(threadId, msgIds, held) {
    const edges = edgesOf(threadId, msgIds);
    if (!edges) return;
    const { lo, hi } = edges;
    const before = holesOf(threadId);
    const holes = without(before, lo, hi);
    // A page that ends at a message already held is joined to what that one is part of.
    if (!held.has(lo.id) && !holes.some((h) => h.to.id === lo.id)) {
        const from = neighbor(threadId, lo, "older");
        if (from) holes.push({ from, to: lo });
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
    write(threadId, without(holesOf(threadId), lo, hi));
    return true;
}

/** Nothing more can be had for a hole: its two sides are read as neighbors. */
export function closeHole(threadId, hole) {
    write(
        threadId,
        holesOf(threadId).filter((h) => h.from.id !== hole.from.id),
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
 * them, oldest first. One that only begins or ends at such a time is not between them.
 *
 * @param {string} threadId
 * @param {number} lo - epoch ms
 * @param {number} hi - epoch ms
 * @returns {Array<Hole & {message: string}>}
 */
export function passedHoles(threadId, lo, hi) {
    return holesOf(threadId).flatMap((h) => {
        if (h.from.ts >= hi || h.to.ts <= lo) return [];
        const r = refusalOf(threadId, h, "older") ?? refusalOf(threadId, h, "newer");
        return r ? [{ ...h, message: r.message }] : [];
    });
}

/**
 * The hole a reader who goes back in time meets first. One Zalo just refused to fill from there is passed over.
 *
 * @param {string} threadId
 * @param {number|null} [before] - epoch ms: they hold everything from there on; null: from the newest message
 * @param {{refused?: boolean}} [opts] - `refused`: also one Zalo refused to fill
 * @returns {Hole|null}
 */
export function holeBelow(threadId, before = null, { refused = false } = {}) {
    return (
        holesOf(threadId).findLast(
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
 * @param {{refused?: boolean}} [opts] - `refused`: also one Zalo refused to fill
 * @returns {Hole|null}
 */
export function holeAbove(threadId, since, { refused = false } = {}) {
    return (
        holesOf(threadId).find(
            (h) => (since === null || h.from.ts + 1 >= since) && (refused || !refusalOf(threadId, h, "newer")),
        ) ?? null
    );
}
