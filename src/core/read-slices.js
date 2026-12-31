/**
 * Reading many rows for one answer without holding the event loop: a list of all conversations, a check of a thousand.
 *
 * Two costs meet there. Each statement outside a transaction takes and gives back the file's lock, which on a network
 * file system is several requests (db.js `readTogether`); and all of it in one stretch holds the thread that serves the
 * socket, the other calls and the timers. So the work goes in slices: a short read transaction, then the loop is handed
 * back, and no transaction is ever open while something is awaited, so a writer waits for one slice at most.
 */
import { performance } from "node:perf_hooks";
import { readTogether } from "./db.js";
import { yieldLoop } from "./sync-v2/slices.js";

/** Items read by one call of `read`: a statement for all of them, where one exists. */
export const READ_BATCH = 25;
/** Items one slice reads at most, and how long it may go on. */
export const READ_SLICE = 200;
export const READ_SLICE_MS = 40;

/**
 * Read something for each item, in slices. The slices see the database at different moments: a caller that needs one
 * state of it uses `readTogether`.
 *
 * @template T, R
 * @param {T[]} items
 * @param {(batch: T[]) => R[]} read - synchronous; one result per item, in order
 * @param {{batch?: number, sliceItems?: number, sliceMs?: number, now?: () => number, pause?: () => Promise<void>}} [o]
 * @returns {Promise<R[]>}
 */
export async function readInSlices(
    items,
    read,
    {
        batch = READ_BATCH,
        sliceItems = READ_SLICE,
        sliceMs = READ_SLICE_MS,
        now = () => performance.now(),
        pause = yieldLoop,
    } = {},
) {
    const out = [];
    for (let at = 0; at < items.length;) {
        if (at > 0) await pause();
        const end = Math.min(items.length, at + sliceItems);
        const until = now() + sliceMs;
        readTogether(() => {
            do {
                const next = Math.min(end, at + batch);
                out.push(...read(items.slice(at, next)));
                at = next;
            } while (at < end && now() < until);
        });
    }
    return out;
}
