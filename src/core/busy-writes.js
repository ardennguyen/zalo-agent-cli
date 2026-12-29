/**
 * Writes that must not be lost when the database is held by another process (a backup or an export of a rollback-journal
 * database, a `db verify`, another writer): they wait in memory, in order, and are stored when it lets go.
 *
 * - {@link storeWhenFree} / {@link whenFree}: a handler that stores something the socket says once (a reaction, a
 *   read mark, a group event). It runs inside one transaction that takes the file first (`BEGIN EXCLUSIVE`), so a held
 *   database is found out before anything of the handler ran, and it can simply be run again later. Once the
 *   transaction has begun, no write in it can meet a held database any more.
 * - `againWhenBusy` (./live-store.js) keeps live messages and removals here in the same line.
 * - {@link behindOthers}: while something waits, what comes after it waits too, or it would overtake it.
 * - {@link writesWaiting}: while something waits, the coverage stamp is not moved (./listener-lifecycle.js): a daemon
 *   that ends then has not claimed what was only in its memory, and the next start reports the window.
 *
 * Nothing here has a time limit: the lock ends, or the process does. The number is limited ({@link MAX_WAITING} entries of
 * any kind: a message is one, so is a reaction, a receipt, a read mark, a bot's update); past it the newest is refused,
 * and {@link writesLostSince} says since when, until the window is on disk as a gap ({@link lostIsFiled}). The daemon's
 * own notes (a gap, a queue's position: a handful) are taken always.
 */
import { performance } from "node:perf_hooks";
import { isBusyError } from "./busy-wait.js";
import { databaseFree, isDbOpen, openDatabaseFile, runExclusive } from "./db.js";

/** How long after a refused try the waiting writes are tried again. */
export const AGAIN_MS = 1000;
/** The most writes kept in memory. */
export const MAX_WAITING = 20_000;
/** How long the waiting writes may hold the event loop at a stretch once the database is free. */
const SLICE_MS = 50;
/** How long a daemon that stops goes on storing what waits: well inside what a service manager gives it. */
export const STOP_STORE_MS = 5000;
/** A message is older than the moment it is refused here by its way through the network. */
const LOST_MARGIN_MS = 60_000;

/** @type {Array<{label: string, run: () => boolean, waitMs: number, file: string|null}>} `run` answers whether the write went in */
const waiting = [];
let timer = null;
/** While a waiting write runs: what it put back in line, because the database was still held. */
let putBack = null;
let lostSince = null;
let saidAt = 0;

const say = (line) => console.error(`[db] ${line}`);

/** How many writes wait for the database. */
export const writesWaiting = () => waiting.length;

/** Whether a write that comes now has to wait for others before it. False for those others themselves. */
export const behindOthers = () => waiting.length > 0 && !putBack;

/** Since when writes were refused for want of room (epoch ms), the first of them; null when none was. */
export const writesLostSince = () => lostSince;

/** The window since {@link writesLostSince} is on disk as a gap. */
export function lostIsFiled() {
    lostSince = null;
}

/**
 * Keep a write for later.
 *
 * @param {string} label - what it is, for the log (no content)
 * @param {() => boolean} run - tries it; false: the database is still held
 * @param {{waitMs?: number, always?: boolean}} [o] - `always`: also past {@link MAX_WAITING}, for the few notes the
 *   daemon itself makes
 * @returns {boolean} false when there was no room for it
 */
export function keepForLater(label, run, { waitMs = AGAIN_MS, always = false } = {}) {
    const item = { label, run, waitMs, file: openDatabaseFile() };
    if (putBack) {
        putBack.push(item);
        return true;
    }
    if (waiting.length >= MAX_WAITING && !always) {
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
        storeSlice();
    }, waiting[0].waitMs);
}

/** One slice; the next one at once while the database is free. */
function storeSlice() {
    if (timer) return;
    if (storeWaiting({ sliceMs: SLICE_MS })) setImmediate(storeSlice);
    else plan();
}

/**
 * Store what waits, in order, until it is done or the database is found held again.
 *
 * @param {{sliceMs?: number}} [o]
 * @returns {boolean} whether more could go in at once (the slice was over)
 */
export function storeWaiting({ sliceMs = Infinity } = {}) {
    if (putBack || !waiting.length) return false;
    const until = performance.now() + sliceMs;
    // Asked with a short try of its own, so that no write (nor the read some begin with) waits long for a held file.
    if (!isFree()) return false;
    while (waiting.length) {
        const item = waiting[0];
        // Its database was closed: it is not another one's.
        if (item.file !== openDatabaseFile()) {
            waiting.shift();
            say(`${item.label} was not stored: its database is closed`);
            continue;
        }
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

/** Whether the database takes a write; one that fails for another reason does: the write itself says what is wrong. */
function isFree() {
    try {
        return databaseFree();
    } catch {
        return true;
    }
}

/** One try of a handler inside a transaction that has the file; false when the file could not be had. */
function tryExclusive(fn, stored) {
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
    stored?.();
    return true;
}

/**
 * Run a handler that stores something said only once: now, or, when the database is held (or earlier writes still
 * wait), as soon as it is free, after the earlier ones. It must be synchronous. Without an open database it just runs.
 *
 * @param {string} label - what it stores, for the log (no content)
 * @param {() => void} fn
 * @param {{always?: boolean, stored?: () => void}} [o] - `always`: as for {@link keepForLater}; `stored`: called once
 *   what `fn` wrote is committed
 * @returns {boolean|null} whether it ran now; null when it neither ran nor waits (no room)
 */
export function storeWhenFree(label, fn, { always = false, stored } = {}) {
    if (!isDbOpen()) {
        fn();
        stored?.();
        return true;
    }
    if (!behindOthers() && tryExclusive(fn, stored)) return true;
    return keepForLater(label, () => tryExclusive(fn, stored), { always }) ? false : null;
}

/**
 * {@link storeWhenFree} as an event handler.
 *
 * @template {any[]} A
 * @param {string} label
 * @param {(...args: A) => void} handler
 * @param {{writes?: (...args: A) => boolean}} [o] - `writes`: whether the event has anything to store; one that has not
 *   is handled without asking for the file
 * @returns {(...args: A) => void}
 */
export function whenFree(label, handler, { writes } = {}) {
    return (...args) => {
        if (writes && !hasWrites(writes, args)) {
            handler(...args);
            return;
        }
        storeWhenFree(label, () => {
            handler(...args);
        });
    };
}

/** What cannot be told counts as something to store. */
function hasWrites(writes, args) {
    try {
        return writes(...args) !== false;
    } catch {
        return true;
    }
}

/**
 * Wait, without holding the event loop, until the database takes a write and everything that waited for it is stored.
 *
 * @param {{maxMs?: number, stepMs?: number, others?: boolean}} [o] - `others: false`: do not wait for the writes in line,
 *   for a caller whose own has nothing to do with them
 * @returns {Promise<boolean>} false when it was still held, or something still waited, after `maxMs`
 */
export async function untilFree({ maxMs = 30 * 60_000, stepMs = 300, others = true } = {}) {
    const until = Date.now() + maxMs;
    for (;;) {
        const more = others && storeWaiting({ sliceMs: SLICE_MS });
        if (!(others && waiting.length) && isFree()) return true;
        if (Date.now() >= until) return false;
        await new Promise((r) => (more ? setImmediate(r) : setTimeout(r, stepMs)));
    }
}
