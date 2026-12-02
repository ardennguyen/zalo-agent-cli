/**
 * Watch the event loop while a piece of work runs: how long it was held, at worst. For the tests that say a stage
 * never stalls the main thread (the socket's pings, live messages and MCP calls run on it).
 */
import assert from "node:assert/strict";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";

/**
 * The absolute ceiling for one held stretch on a loaded test host (load average 5-10 was seen to hold an idle loop for
 * 400-1200 ms): past it is a regression whatever the host. The finer bound is relative: see {@link assertWellUnder}. No
 * fixed budget under it: a 500 ms one failed on unchanged code whenever the host was busy (docs/agent-notes.md).
 */
export const LOAD_CEILING_MS = 2000;

/**
 * A stage hands the loop back: the longest stretch it held the loop is a fraction of the longest the old way (run on a
 * twin of the same data, in the same run, on the same host) held it, and under {@link LOAD_CEILING_MS}. A loaded host
 * stretches both alike, so the ratio holds where a fixed budget does not; the old way doing the work in one stretch
 * scales with the data, which each test sizes so that stretch is well past the host's noise.
 *
 * `orThirdOfRun`, for a stage whose old way is quick in a test (well under a second, so near the host's odd held
 * stretch): it also passes when no stretch held the loop for a third of the stage's own run. Either says the work was
 * not one stretch; the old way back again fails both (its one stretch is the whole run, and the same as the twin's).
 *
 * @param {string} what - the stage, for the report and the failure message
 * @param {{maxMs: number, totalMs: number}} newer - {@link watchLoop}'s measure of the stage as it is
 * @param {{maxMs: number}} older - the same measure of the old way, on the twin
 * @param {{fraction?: number, ceilingMs?: number, orThirdOfRun?: boolean}} [opts]
 */
export function assertWellUnder(
    what,
    newer,
    older,
    { fraction = 0.5, ceilingMs = LOAD_CEILING_MS, orThirdOfRun = false } = {},
) {
    const msg =
        `${what}: the old way held the loop ${older.maxMs.toFixed(0)} ms, the new way ${newer.maxMs.toFixed(0)} ms` +
        ` (of a ${newer.totalMs.toFixed(0)} ms run)`;
    console.error(`[loop] ${msg}`);
    assert.ok(newer.maxMs < ceilingMs, `${msg} (ceiling ${ceilingMs} ms)`);
    const underOld = newer.maxMs < older.maxMs * fraction;
    const underThird = orThirdOfRun && newer.maxMs < newer.totalMs / 3;
    assert.ok(
        underOld || underThird,
        `${msg} (must be under ${fraction} of the old way${orThirdOfRun ? ", or a third of its run" : ""})`,
    );
}

/**
 * Run `fn` and measure the event loop meanwhile.
 *
 * @template T
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<{result: T, maxMs: number, p99Ms: number, totalMs: number}>} `totalMs`: how long `fn` ran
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
    let totalMs = 0;
    try {
        const start = performance.now();
        result = await fn();
        totalMs = performance.now() - start;
        await new Promise((r) => setTimeout(r, 30));
    } finally {
        clearInterval(tick);
        h.disable();
    }
    return { result, maxMs: Math.max(h.max / 1e6, gap), p99Ms: h.percentile(99) / 1e6, totalMs };
}
