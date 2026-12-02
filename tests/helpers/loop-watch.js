/**
 * Watch the event loop while a piece of work runs: how long it was held, at worst. For the tests that say a stage
 * never stalls the main thread (the socket's pings, live messages and MCP calls run on it).
 */
import { monitorEventLoopDelay } from "node:perf_hooks";

/** A stage may hold the loop at most this long in a test (the restore's target is under 200 ms). */
export const LOOP_STALL_LIMIT_MS = 500;

/**
 * Run `fn` and measure the event loop meanwhile.
 *
 * @template T
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<{result: T, maxMs: number, p99Ms: number}>}
 */
export async function watchLoop(fn) {
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    // A timer that keeps the loop sampled even when `fn` is one long synchronous call.
    const tick = setInterval(() => {}, 5);
    // The monitor counts from its first sample: let it take one before the work starts.
    await new Promise((r) => setTimeout(r, 30));
    let result;
    try {
        result = await fn();
        await new Promise((r) => setTimeout(r, 30));
    } finally {
        clearInterval(tick);
        h.disable();
    }
    return { result, maxMs: h.max / 1e6, p99Ms: h.percentile(99) / 1e6 };
}
