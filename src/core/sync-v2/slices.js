/**
 * Database work a restore does in slices, handing the event loop back between them.
 *
 * Every write here runs on the main thread, where the socket's pings and reads, the lease guard's checks and every
 * other timer also run. One loop over a few thousand rows, each its own transaction, held that thread for seconds on a
 * shared (network) disk, where every commit waits for the disk: long enough to miss the socket's pings and for a
 * leased daemon to stop on its own lease. So a batch of writes is cut into transactions of at most
 * {@link STORE_SLICE} rows or {@link STORE_SLICE_MS} of work, whichever comes first, with the loop handed back between
 * them.
 */
import { performance } from "node:perf_hooks";
import { runInTransaction, walStep } from "../db.js";

/** Rows stored per transaction, at most; the event loop is handed back between slices. */
export const STORE_SLICE = 500;
/**
 * The longest one slice of rows may hold the event loop: a slice that has written for this long is committed and the
 * loop handed back, however few rows it has (a slow disk, a busy database). A loop held for seconds misses the
 * socket's frames and its pings.
 */
export const STORE_SLICE_MS = 50;

/** Hand the event loop back: timers (pings, the lease guard) and I/O run before the next slice. */
export const yieldLoop = () => new Promise((r) => setImmediate(r));

/**
 * Between two steps of stepped database work: hand the loop back, write back the WAL pages of the step just done
 * (db.js `walStep`, a small `PASSIVE` checkpoint), and hand the loop back again. Without it the commit that takes the
 * WAL past SQLite's mark copies every page at once, in one stretch of 200-380 ms.
 *
 * @returns {Promise<void>}
 */
export async function stepPause() {
    await yieldLoop();
    walStep();
    await yieldLoop();
}

/**
 * Write `total` rows in slices: each at most `sliceRows` rows, and cut as soon as it has run for `sliceMs` (`write`
 * stops at the deadline and returns where it stopped). Between slices the event loop is handed back with `pause`; an
 * `aborted()` stops before the next slice. What is written stays written.
 *
 * @param {number} total - how many rows
 * @param {object} p
 * @param {(from: number, end: number, deadline: number) => number} p.write - writes rows `from`.. up to `end`
 *   (exclusive), stopping early once `now()` passes `deadline` (after at least one row); returns the next index
 * @param {number} [p.sliceRows]
 * @param {number} [p.sliceMs]
 * @param {() => number} [p.now]
 * @param {() => Promise<void>} [p.pause]
 * @param {() => boolean} [p.aborted]
 * @returns {Promise<{written: number, slices: number}>}
 */
export async function writeInSlices(
    total,
    {
        write,
        sliceRows = STORE_SLICE,
        sliceMs = STORE_SLICE_MS,
        now = () => performance.now(),
        pause = stepPause,
        aborted = () => false,
    },
) {
    let at = 0;
    let slices = 0;
    while (at < total) {
        if (slices > 0) await pause();
        if (aborted()) break;
        const next = write(at, Math.min(total, at + sliceRows), now() + sliceMs);
        // Always forward by at least one row, whatever `write` says.
        at = Math.max(at + 1, Math.min(total, next));
        slices++;
    }
    return { written: at, slices };
}

/** Rows one step of a bulk fill ({@link fillInSlices}) updates for one item, at most. */
export const FILL_CHUNK = 500;

/**
 * Run a bulk UPDATE per item, bounded: `fill(item, limit)` updates at most `limit` rows and returns how many; an item
 * that hit the limit is filled again, in the same or a later transaction, until it returns less. Items go in
 * transactions of at most `sliceMs` of work, the loop handed back between them, so one sender with tens of thousands
 * of rows never holds the database (or the event loop) for long. An item whose `fill` throws is reported to `onError`
 * and skipped.
 *
 * @template T
 * @param {Iterable<T>} items
 * @param {(item: T, limit: number) => number} fill
 * @param {{limit?: number, sliceMs?: number, now?: () => number, pause?: () => Promise<void>,
 *   onError?: (e: unknown, item: T) => void}} [o]
 * @returns {Promise<{changed: number, transactions: number}>}
 */
export async function fillInSlices(
    items,
    fill,
    { limit = FILL_CHUNK, sliceMs = STORE_SLICE_MS, now = () => performance.now(), pause = stepPause, onError } = {},
) {
    const list = Array.isArray(items) ? items : [...items];
    let at = 0;
    let changed = 0;
    let transactions = 0;
    while (at < list.length) {
        if (transactions > 0) await pause();
        const deadline = now() + sliceMs;
        runInTransaction(() => {
            while (at < list.length) {
                try {
                    const n = fill(list[at], limit);
                    changed += n;
                    // An item that filled a whole step may have more: it stays.
                    if (!(n >= limit)) at++;
                } catch (e) {
                    if (!onError) throw e;
                    onError(e, list[at]);
                    at++;
                }
                if (now() >= deadline) break;
            }
        });
        transactions++;
    }
    return { changed, transactions };
}

/**
 * Run `fn` on every item, in transactions of a slice each ({@link writeInSlices}), handing the loop back between them.
 * An item whose `fn` throws is reported to `onError` (or rethrown without one) and the rest go on.
 *
 * @template T
 * @param {Iterable<T>} items
 * @param {(item: T, index: number) => void} fn - synchronous database work for one item
 * @param {{sliceRows?: number, sliceMs?: number, now?: () => number, pause?: () => Promise<void>,
 *   aborted?: () => boolean, onError?: (e: unknown, item: T) => void}} [o]
 * @returns {Promise<{written: number, slices: number}>}
 */
export async function eachInTransactions(items, fn, { onError, ...o } = {}) {
    const list = Array.isArray(items) ? items : [...items];
    const now = o.now ?? (() => performance.now());
    return writeInSlices(list.length, {
        ...o,
        now,
        write: (from, end, deadline) => {
            let at = from;
            runInTransaction(() => {
                for (; at < end; at++) {
                    if (at > from && now() >= deadline) break;
                    try {
                        fn(list[at], at);
                    } catch (e) {
                        if (!onError) throw e;
                        onError(e, list[at]);
                    }
                }
            });
            return at;
        },
    });
}
