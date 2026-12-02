/**
 * "The main thread goes first": how a worker thread that writes to the account's database on its own connection (the
 * restore's store worker, the search index builder) keeps out of the way of the main thread, where the socket, live
 * messages and MCP calls run.
 *
 * A live write on the main connection that meets a worker's transaction waits in SQLite's busy handler, which sleeps in
 * growing steps (1, 2, 5, 10 ... 100 ms); a worker that starts its next transaction in a short gap can keep winning
 * (measured: the main loop held 1.4 s). So the main thread writes `Date.now()` into a SharedArrayBuffer every few ms
 * while its loop turns ({@link startHeartbeat}), and the worker starts no transaction while that heartbeat is stale
 * ({@link createMainFirst}): the main thread then takes the database at its next try, after one transaction at most.
 */

/** How often the main thread says its loop is turning. */
export const HEARTBEAT_MS = 5;
/** A heartbeat older than this: the main thread's loop is held (by a worker's lock, or by anything). */
export const STALE_MS = 25;
/** The longest a worker holds off for one transaction (a main thread held by something else must not stop it). */
export const MAX_HOLD_OFF_MS = 1000;

/**
 * On the main thread: start the heartbeat a worker reads.
 *
 * @param {number} [everyMs]
 * @returns {{buffer: SharedArrayBuffer, stop: () => void}}
 */
export function startHeartbeat(everyMs = HEARTBEAT_MS) {
    const buffer = new SharedArrayBuffer(8);
    const beat = new Float64Array(buffer);
    beat[0] = Date.now();
    const timer = setInterval(() => {
        beat[0] = Date.now();
    }, everyMs);
    timer.unref?.();
    return { buffer, stop: () => clearInterval(timer) };
}

/**
 * In a worker: wait, before a transaction, while the main thread's heartbeat is stale.
 *
 * @param {SharedArrayBuffer|null|undefined} buffer - from {@link startHeartbeat}; none: never waits
 * @param {{staleMs?: number, maxHoldOffMs?: number}} [o]
 * @returns {{mainFirst: () => Promise<void>, stats: {times: number, ms: number}}} `stats`: how often, and for how long
 *   in all, a transaction was held off
 */
export function createMainFirst(buffer, { staleMs = STALE_MS, maxHoldOffMs = MAX_HOLD_OFF_MS } = {}) {
    const beat = buffer ? new Float64Array(buffer) : null;
    const stats = { times: 0, ms: 0 };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function mainFirst() {
        if (!beat) return;
        const start = Date.now();
        if (start - beat[0] <= staleMs) return;
        stats.times++;
        while (Date.now() - beat[0] > staleMs && Date.now() - start < maxHoldOffMs) await sleep(1);
        stats.ms += Date.now() - start;
    }
    return { mainFirst, stats };
}
