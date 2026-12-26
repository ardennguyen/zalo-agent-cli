/**
 * Watch the event loop while a piece of work runs: whether the work was cut up and the loop handed back between the
 * pieces. For the tests that say a stage never stalls the main thread (the socket's pings, live messages and MCP calls
 * run on it). By order and by count, never by comparing two durations: a shared host can make either one longer
 * (docs/agent-notes.md).
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

/**
 * The absolute ceiling for one held stretch on a loaded test host (load average 5-10 was seen to hold an idle loop for
 * 400-1200 ms): past it is a regression whatever the host. Never the proof that work is cut up: that is counted.
 */
export const LOAD_CEILING_MS = 2000;

/**
 * How much slower than the test host a run may be: 2 on a CI runner (`CI` set; GitHub's shared runners hold a loop for
 * 200-300 ms now and then with no code change), 1 elsewhere, or `TEST_TIME_SCALE`. Only for the bounds that must be
 * wall-clock (the longest a loop may be held at all); whether work was cut up is checked by order, not by time.
 */
export const TIME_SCALE = Number(process.env.TEST_TIME_SCALE) || (process.env.CI ? 2 : 1);

/**
 * Whether bulk work handed the loop back while it went, by order rather than by time: `progress()` (how far the work
 * is, e.g. SQLite's `total_changes()` on its connection) is read on a timer while the work runs. Work done in one
 * synchronous stretch is never seen half done: its one step is the whole of it. Cut into slices with the loop handed
 * back between them, the timer sees it part of the way along, and no step between two readings is more than
 * `share` of it. A slow host only makes the slices more and the steps smaller.
 *
 * @template T
 * @param {() => Promise<T>|T} work
 * @param {() => number} progress - monotonic, read at the start, on every tick and at the end
 * @returns {Promise<{result: T, readings: number, done: number, largestStep: number, maxGapMs: number,
 *   totalMs: number}>} `done`: the progress the work made; `largestStep`: the most it made between two readings;
 *   `maxGapMs`: the longest time between two readings (the longest the loop was held), on the monotonic clock
 */
export async function watchProgress(work, progress) {
    const startMs = performance.now();
    let lastMs = startMs;
    let maxGapMs = 0;
    const seen = [progress()];
    const read = () => {
        const now = performance.now();
        maxGapMs = Math.max(maxGapMs, now - lastMs);
        lastMs = now;
        seen.push(progress());
    };
    const tick = setInterval(read, 1);
    let result;
    try {
        result = await work();
    } finally {
        clearInterval(tick);
    }
    read();
    let largestStep = 0;
    for (let i = 1; i < seen.length; i++) largestStep = Math.max(largestStep, seen[i] - seen[i - 1]);
    return {
        result,
        readings: seen.length,
        done: seen.at(-1) - seen[0],
        largestStep,
        maxGapMs,
        totalMs: performance.now() - startMs,
    };
}

/**
 * Bulk work was cut up and handed the loop back ({@link watchProgress}'s measure): it made progress, no step between
 * two readings was more than `share` of it (run as one stretch, its one step is all of it, however fast or slow the
 * host), and the loop was never held past `maxLagMs` x {@link TIME_SCALE}.
 *
 * @param {string} what - the work, for the failure message
 * @param {{done: number, largestStep: number, readings: number, maxGapMs: number, totalMs: number}} probe
 * @param {{share?: number, maxLagMs: number}} opts
 */
export function assertHandedBack(what, probe, { share = 0.5, maxLagMs }) {
    const { done, largestStep, readings, maxGapMs, totalMs } = probe;
    const steps = `${readings} readings over ${totalMs.toFixed(0)} ms, the largest step ${largestStep} of ${done}`;
    console.error(`[loop] ${what}: ${steps}, the loop held ${maxGapMs.toFixed(0)} ms at most`);
    assert.ok(done > 0, `${what}: the work made no progress (${steps})`);
    assert.ok(largestStep <= done * share, `${what}: the loop was not handed back while it went (${steps})`);
    const bound = maxLagMs * TIME_SCALE;
    assert.ok(
        maxGapMs < bound,
        `${what}: the loop was held for ${maxGapMs.toFixed(0)} ms at most (bound ${bound} ms, run ${totalMs.toFixed(0)} ms)`,
    );
}

/**
 * How far bulk work got at every turn of the event loop while it ran: `progress()` (rows written, rows left) is read
 * once per turn. Two steps with the loop handed back between them are always seen as two, whatever the host's speed;
 * work done in one stretch is seen as one step, all of it. No clock is read.
 *
 * @template T
 * @param {() => Promise<T>|T} work
 * @param {() => number} progress - monotonic
 * @returns {Promise<{result: T, turns: number, done: number, largestStep: number}>} `turns`: how often the loop came
 *   round while the work went on; `largestStep`: the most progress made without handing it back
 */
export async function watchTurns(work, progress) {
    let last = progress();
    const start = last;
    let turns = 0;
    let largestStep = 0;
    const read = () => {
        const now = progress();
        largestStep = Math.max(largestStep, now - last);
        last = now;
    };
    let next;
    const turn = () => {
        turns++;
        read();
        next = setImmediate(turn);
    };
    next = setImmediate(turn);
    let result;
    try {
        result = await work();
    } finally {
        clearImmediate(next);
    }
    read();
    return { result, turns, done: last - start, largestStep };
}

/**
 * The work {@link watchTurns} saw was `total` in all and never more than `atMost` of it between two hand-backs.
 *
 * @param {string} what - the work, for the failure message
 * @param {{turns: number, done: number, largestStep: number}} probe
 * @param {{total: number, atMost: number}} want
 */
export function assertInSteps(what, { turns, done, largestStep }, { total, atMost }) {
    const seen = `${done} of ${total} in ${turns} turns of the loop, at most ${largestStep} in one`;
    console.error(`[loop] ${what}: ${seen}`);
    assert.equal(done, total, `${what}: ${seen}`);
    assert.ok(largestStep <= atMost, `${what}: the loop was not handed back every ${atMost} (${seen})`);
    assert.ok(turns >= Math.floor(total / atMost), `${what}: too few hand-backs (${seen})`);
}
