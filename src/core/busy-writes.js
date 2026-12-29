/**
 * Writes that must not be lost when the database is held by another process (a backup or an export of a rollback-journal
 * database, a `db verify`, another writer): they wait in memory, in order, and are stored when it lets go.
 *
 * - {@link storeWhenFree} / {@link whenFree}: a handler that stores something the socket says once (a reaction, a
 *   read mark, a group event). It runs inside one transaction that takes the file first (`BEGIN EXCLUSIVE`), so a held
 *   database is found out before anything of the handler ran, and it can simply be run again later. Once the
 *   transaction has begun, no write in it can meet a held database any more.
 * - `againWhenBusy` (./live-store.js) keeps live messages and removals here in the same line.
 * - {@link writesWaiting}: while something waits, the coverage stamp is not moved (./listener-lifecycle.js): a daemon
 *   that ends then has not claimed what was only in its memory, and the next start reports the window.
 *
 * Nothing here has a time limit: the lock ends, or the process does. The number is limited ({@link MAX_WAITING}, some
 * tens of MB of messages); past it the newest is refused, and {@link takeLostSince} says from when, so that the window
 * is filed as a gap.
 */
import { performance } from "node:perf_hooks";
import { isBusyError } from "./busy-wait.js";
import { databaseHeld, isDbOpen, runExclusive } from "./db.js";

/** How long after a refused try the waiting writes are tried again. */
export const AGAIN_MS = 1000;
/** The most writes kept in memory. */
export const MAX_WAITING = 20_000;
/** How long the waiting writes may hold the event loop at a stretch once the database is free. */
const SLICE_MS = 50;
/** A message is older than the moment it is refused here by its way through the network. */
const LOST_MARGIN_MS = 60_000;

/** @type {Array<{label: string, run: () => boolean, waitMs: number}>} `run` answers whether the write went in */
const waiting = [];
let timer = null;
/** While a waiting write runs: what it put back in line, because the database was still held. */
let putBack = null;
let lostSince = null;
let saidAt = 0;

const say = (line) => console.error(`[db] ${line}`);

/** How many writes wait for the database. */
export const writesWaiting = () => waiting.length;

/** Since when writes were refused for want of room (epoch ms), once; null when none was. */
export function takeLostSince() {
    const since = lostSince;
    lostSince = null;
    return since;
}

/**
 * Keep a write for later.
 *
 * @param {string} label - what it is, for the log (no content)
 * @param {() => boolean} run - tries it; false: the database is still held
 * @param {{waitMs?: number}} [o]
 * @returns {boolean} false when there was no room for it
 */
export function keepForLater(label, run, { waitMs = AGAIN_MS } = {}) {
    const item = { label, run, waitMs };
    if (putBack) {
        putBack.push(item);
        return true;
    }
    if (waiting.length >= MAX_WAITING) {
        if (lostSince === null) say(`${MAX_WAITING} writes wait for the database already: ${label} is not kept`);
        lostSince ??= Date.now() - LOST_MARGIN_MS;
        return false;
    }
    if (!waiting.length && Date.now() - saidAt > 60_000) {
        saidAt = Date.now();
        say(`the database is held by another process: ${label} waits in memory, and what comes after it`);
    }
    waiting.push(item);
    plan();
    return true;
}

function plan() {
    if (timer || !waiting.length) return;
    timer = setTimeout(() => {
        timer = null;
        const more = storeWaiting({ sliceMs: SLICE_MS });
        if (more) setImmediate(plan0);
        else plan();
    }, waiting[0].waitMs);
}

/** The next slice at once: the database is free. */
function plan0() {
    if (timer) return;
    if (storeWaiting({ sliceMs: SLICE_MS })) setImmediate(plan0);
    else plan();
}

/**
 * Store what waits, in order, until it is done or the database is found held again.
 *
 * @param {{sliceMs?: number}} [o]
 * @returns {boolean} whether more could go in at once (the slice was over)
 */
export function storeWaiting({ sliceMs = Infinity } = {}) {
    if (putBack) return false;
    const until = performance.now() + sliceMs;
    while (waiting.length) {
        const item = waiting[0];
        putBack = [];
        let done = true;
        try {
            done = item.run() !== false;
        } catch (e) {
            if (isBusyError(e)) done = false;
            else say(`${item.label}, stored late, failed: ${e?.message || e}`);
        }
        const back = putBack;
        putBack = null;
        if (!done) return false;
        // Handed back by the write itself (againWhenBusy): the same write, still first in line.
        waiting.splice(0, 1, ...back);
        if (back.length) return false;
        if (performance.now() >= until) return waiting.length > 0;
    }
    return false;
}

/** One try of a handler inside a transaction that has the file; false when the file could not be had. */
function tryExclusive(fn) {
    let began = false;
    let failed = null;
    try {
        runExclusive(() => {
            began = true;
            // What the handler stored before it failed stays, as it would without the transaction.
            try {
                fn();
            } catch (e) {
                failed = { e };
            }
        });
    } catch (e) {
        if (!began && isBusyError(e)) return false;
        throw e;
    }
    if (failed) throw failed.e;
    return true;
}

/**
 * Run a handler that stores something said only once: now, or, when the database is held (or earlier writes still
 * wait), as soon as it is free, after the earlier ones. It must be synchronous. Without an open database it just runs.
 *
 * @param {string} label - what it stores, for the log (no content)
 * @param {() => void} fn
 * @returns {boolean} whether it ran now
 */
export function storeWhenFree(label, fn) {
    if (!isDbOpen()) {
        fn();
        return true;
    }
    const inLine = waiting.length > 0 && !putBack;
    if (!inLine && tryExclusive(fn)) return true;
    keepForLater(label, () => tryExclusive(fn));
    return false;
}

/**
 * {@link storeWhenFree} as an event handler.
 *
 * @template {any[]} A
 * @param {string} label
 * @param {(...args: A) => void} handler
 * @returns {(...args: A) => void}
 */
export function whenFree(label, handler) {
    return (...args) => {
        storeWhenFree(label, () => {
            handler(...args);
        });
    };
}

/**
 * Wait, without holding the event loop, until the database takes a write.
 *
 * @param {{maxMs?: number, stepMs?: number}} [o]
 * @returns {Promise<boolean>} false when it was still held after `maxMs`
 */
export async function untilFree({ maxMs = 30 * 60_000, stepMs = 300 } = {}) {
    const until = Date.now() + maxMs;
    for (;;) {
        try {
            if (tryExclusive(() => {}) && !databaseHeld()) return true;
        } catch {
            return true; // not a held database: the caller's own write says what is wrong
        }
        if (Date.now() >= until) return false;
        await new Promise((r) => setTimeout(r, stepMs));
    }
}
