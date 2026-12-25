/**
 * A pending coverage gap the saved queue position has already passed (#86): where to ask Zalo's offline queue again
 * for it, and which gaps were asked. ./self-heal.js does the asking.
 *
 * Until 4.1.0 a live message moved the saved position past a gap that was not caught up yet. The normal catch-up asks
 * from that position, so it can never bring such a gap back.
 *
 * - **Once per gap.** An ask is noted before it is sent and stays noted over restarts (`sync_state`). One that was
 *   answered is the last, whatever the answer; one cut short (silence, a closed socket) may be repeated on a later
 *   connection, {@link OLD_GAP_TRIES} times in all. What is noted is the window, not the gap's row: when a part of a
 *   gap is closed the rest is recorded as a new gap, and that part was asked too.
 * - **A witness.** The queue may have forgotten the window, and says nothing then: an empty or short answer looks the
 *   same as a quiet one. So it is asked from the message BEFORE the last one stored ahead of the gap. That last one,
 *   the witness, must come back: a queue drops its oldest items first, so one that still holds the witness holds
 *   everything after it.
 */
import { getPendingSyncGaps, getSyncState, newestSocketMessages, setSyncState } from "./db.js";

/** The sync_state key holding the asked windows, as JSON. */
export const OLD_GAPS_KEY = "oldGapAsks";

/** How often a gap is asked for when no answer came (the socket closed, or silence). */
export const OLD_GAP_TRIES = 3;

/**
 * A gap's edges are read off this computer's clock, a message's time off Zalo's: the witness is taken this much before
 * the gap, and the answer is read this much past its end.
 */
export const OLD_GAP_MARGIN_MS = 5_000;

const spans = (w, g) => w.fromTs <= Number(g.fromTs) && w.toTs >= Number(g.toTs);

/** @returns {Array<{fromTs: number, toTs: number, tries: number, at: number, done: boolean}>} */
function readAsks() {
    try {
        const v = JSON.parse(getSyncState(OLD_GAPS_KEY) ?? "[]");
        return Array.isArray(v) ? v.filter((w) => w && Number(w.toTs) > 0) : [];
    } catch {
        return []; // unreadable: asked again, at most
    }
}

/**
 * The ask that covers a gap, or null when it was never asked for.
 *
 * @param {{fromTs: number, toTs: number}} gap
 * @returns {{tries: number, at: number, done: boolean}|null}
 */
export function oldGapAsk(gap) {
    return readAsks().find((w) => spans(w, gap)) ?? null;
}

/**
 * Whether a gap may still be asked for.
 *
 * @param {{fromTs: number, toTs: number}} gap
 * @returns {boolean}
 */
export function mayAskOldGap(gap) {
    const ask = oldGapAsk(gap);
    return !ask || (!ask.done && ask.tries < OLD_GAP_TRIES);
}

/**
 * Note that a gap is about to be asked for, or (`done`) that the queue answered. Windows no pending gap touches any
 * more are forgotten.
 *
 * @param {{fromTs: number, toTs: number}} gap
 * @param {{done?: boolean, at: number}} o
 */
export function noteOldGapAsk(gap, { done = false, at }) {
    const pending = getPendingSyncGaps();
    const kept = readAsks().filter((w) => pending.some((g) => Number(g.toTs) > w.fromTs && Number(g.fromTs) < w.toTs));
    let ask = kept.find((w) => spans(w, gap));
    if (!ask) kept.push((ask = { fromTs: Number(gap.fromTs), toTs: Number(gap.toTs), tries: 0, at, done: false }));
    if (done) ask.done = true;
    else Object.assign(ask, { tries: ask.tries + 1, at });
    setSyncState(OLD_GAPS_KEY, JSON.stringify(kept));
}

/**
 * Where to ask one queue again for what lies after `fromTs`: from `start`, with `witness` expected back. With a single
 * message stored before the gap there is nothing to put ahead of it: the queue is asked from that message, `proof` is
 * false, and no answer can close the gap.
 *
 * @param {boolean} isGroup
 * @param {number} fromTs - the gap's start
 * @returns {{start: {id: string, ts: number}, witness: {id: string, ts: number}, proof: boolean}|null} null when
 *   nothing that came over the socket is stored before the gap
 */
export function positionBefore(isGroup, fromTs) {
    const [witness, start] = newestSocketMessages(isGroup, Number(fromTs) - OLD_GAP_MARGIN_MS);
    if (!witness) return null;
    return { start: start ?? witness, witness, proof: Boolean(start) };
}
