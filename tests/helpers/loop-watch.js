/**
 * Watch the event loop while a piece of work runs: how long it was held, at worst. For the tests that say a stage
 * never stalls the main thread (the socket's pings, live messages and MCP calls run on it).
 */
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

/** A stage may hold the loop at most this long in a test (the restore's target is under 200 ms). */
export const LOOP_STALL_LIMIT_MS = 500;
/**
 * The bound for a stage measured beside the whole suite on a loaded test host, where one 50 ms slice was seen to take
 * 300-900 ms: such a test also measures the one-step way on the same host and requires a fraction of it.
 */
export const STAGE_STALL_LIMIT_MS = 1000;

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
    // A probe on the monotonic clock as well: the longest gap between two of its ticks is the longest the loop was
    // held (the histogram alone can miss one long synchronous call).
    let last = performance.now();
    let gap = 0;
    const tick = setInterval(() => {
        const now = performance.now();
        gap = Math.max(gap, now - last - 5);
        last = now;
    }, 5);
    // Let both take a sample before the work starts.
    await new Promise((r) => setTimeout(r, 30));
    gap = 0;
    let result;
    try {
        result = await fn();
        await new Promise((r) => setTimeout(r, 30));
    } finally {
        clearInterval(tick);
        h.disable();
    }
    return { result, maxMs: Math.max(h.max / 1e6, gap), p99Ms: h.percentile(99) / 1e6 };
}
