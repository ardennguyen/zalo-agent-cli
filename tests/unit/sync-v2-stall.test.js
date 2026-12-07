/**
 * A large restore never holds the main thread: the socket's pings, live messages and MCP-like reads keep being served
 * while tens of thousands of messages are decoded and stored. Against the fake phone (tests/helpers/fake-zalo/phone.js);
 * every id and text is made up.
 *
 * The restore stores in its store worker (src/core/sync-v2/store-worker.js), on a database connection of its own. While
 * it runs, this test measures the event loop's delay, and every 100 ms makes the calls an MCP tool makes on the main
 * thread: a read of the cache and the store of a live message, which must be readable at once.
 *
 * `SYNC_STALL_CONVS` (default 45) conversations of `SYNC_STALL_MSGS` (default 2000) messages each, one session each.
 *
 * A loaded test host (load average 5-10) holds any loop now and then for 400-2000 ms, so a fixed budget on the longest
 * stall fails there for no fault of the restore's. The same restore storing on the main thread (the 3.7 way) runs first,
 * on a third of the conversations (its holds are per batch, not per restore), on the same host in the same run: the
 * worker's restore must keep the loop's p99 under half of that one's (a store back on the main thread shows there:
 * 650-1200 ms against about 65 on a loaded host). Which thread stored is also counted, not timed: the rows the main
 * thread's connection wrote (SQLite's `total_changes()`, db.js `connectionChanges`) are the live messages and a little
 * bookkeeping with the worker (about 1,000-1,400), every message for the twin. The MCP-like calls' p99 is reported but
 * not compared: a runner hiccup decides it (231 ms against 147 on a CI runner, unchanged code). The longest single stall is no measure of
 * the store: it is about the same either way (400-2300 ms seen on a loaded host, 3.3 s for the twin), mostly the fake
 * phone serving its batches on this same loop; it is held to {@link RESTORE_CEILING_MS}, which still catches the
 * multi-second holds of the store on the main thread at full size (15 s in 3.7.3).
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { connectionChanges, getMessageById, getMessages } from "../../src/core/db.js";
import { storeLiveMessage } from "../../src/core/live-store.js";
import { SyncV2 } from "../../src/core/sync-v2/index.js";
import { FAKE, installQueuePulls, startFakeZalo } from "../helpers/fake-zalo/index.js";
import { fakeCodecs, installFakePhone } from "../helpers/fake-zalo/phone.js";
import { TIME_SCALE } from "../helpers/loop-watch.js";

const T = Date.UTC(2026, 9, 1);
const FAKE_WORKER = new URL("../helpers/fake-zalo/decode-worker.js", import.meta.url);
const FAKE_CODECS = new URL("../helpers/fake-zalo/codecs.js", import.meta.url);
const CONVS = Number(process.env.SYNC_STALL_CONVS) || 45;
const MSGS = Number(process.env.SYNC_STALL_MSGS) || 2000;
/** The longest single stall allowed (the fake phone and a loaded host included; see above), x2 on a CI runner. */
const RESTORE_CEILING_MS = 5000 * TIME_SCALE;
/** The main-thread twin's conversations. */
const TWIN_CONVS = Math.max(5, Math.round(CONVS / 3));
const WORDS = ["hello", "chào", "bạn", "khỏe", "không", "meeting", "tomorrow", "giá", "đơn", "hàng", "ok", "thanks"];

/** `convs` conversations of `MSGS` messages each, with texts long enough for the search index to work on. */
const conversations = (convs) =>
    Array.from({ length: convs }, (_, c) => ({
        id: `STALL${c}`,
        kind: c % 3 === 0 ? "group" : "oneone",
        lastTs: T + c,
        messages: Array.from({ length: MSGS }, (_, i) => ({
            id: String(10_000_000 + c * MSGS + i),
            text: Array.from({ length: 8 + (i % 9) }, (_, w) => WORDS[(c + i + w) % WORDS.length]).join(" ") + ` ${i}`,
            ts: T - (MSGS - i) * 1000 + c,
        })),
    }));

/**
 * Watch the main thread while `run` goes: the event loop's delay, and an MCP-like call every 100 ms (a read of the
 * cache, then a live message stored and read back), timed from when it was due.
 */
async function watchMainThread(run) {
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    const calls = [];
    let live = 0;
    let stopped = false;
    let liveMissing = 0;
    const tick = () => {
        if (stopped) return;
        const due = performance.now() + 100;
        setTimeout(() => {
            const start = performance.now();
            getMessages("STALL-LIVE", 20);
            const msgId = String(90_000_000 + ++live);
            const r = storeLiveMessage({
                threadId: "1000000000000000999",
                type: 0,
                isSelf: false,
                data: {
                    msgId,
                    uidFrom: "1000000000000000999",
                    content: `live ${live}`,
                    ts: Date.now(),
                    msgType: "webchat",
                },
            });
            // Stored and readable at once: never queued behind the restore.
            if (!r.stored || !getMessageById(msgId)) liveMissing++;
            const end = performance.now();
            calls.push({ lateMs: start - due, ms: end - start, totalMs: end - due });
            tick();
        }, 100).unref?.();
    };
    tick();
    let result;
    let mainWrites = 0;
    try {
        result = await run();
        // The rows the main thread's connection wrote (the restore opens it): the live messages, and the restore's
        // rows when it stores on the main thread.
        mainWrites = connectionChanges();
    } finally {
        stopped = true;
        h.disable();
    }
    const total = calls.map((c) => c.totalMs).sort((a, b) => a - b);
    const pick = (q) => (total.length ? total[Math.min(total.length - 1, Math.floor(total.length * q))] : 0);
    return {
        mainWrites,
        callP50Ms: pick(0.5),
        callP90Ms: pick(0.9),
        callMeanMs: total.length ? total.reduce((a, b) => a + b, 0) / total.length : 0,
        result,
        loopMaxMs: h.max / 1e6,
        loopP99Ms: h.percentile(99) / 1e6,
        calls: calls.length,
        callP99Ms: pick(0.99),
        callMaxMs: total.at(-1) ?? 0,
        live,
        liveMissing,
    };
}

describe("a large restore never stalls the main thread", () => {
    let zalo = null;
    let api = null;
    let n = 0;

    before(() => assertSandboxed(CONFIG_DIR));

    afterEach(async () => {
        if (api?.listener?.ws) {
            api.listener.on("error", () => {});
            api.listener.stop();
        }
        if (zalo) await zalo.stop();
        zalo = api = null;
    });

    async function restore(storeWorker, convs) {
        if (zalo) {
            api?.listener?.on("error", () => {});
            api?.listener?.stop();
            await zalo.stop();
        }
        zalo = await startFakeZalo();
        installQueuePulls(zalo.sock);
        installFakePhone(zalo, { conversations: conversations(convs) });
        zalo.http.route("/api/gid/decrypt", () => ({}));
        api = await zalo.login();
        const sync = new SyncV2(api, `${FAKE.ownId}${++n}-stall`);
        const connected = once(api.listener, "connected");
        api.listener.start();
        await connected;
        return watchMainThread(() =>
            sync.restore({
                codecs: fakeCodecs(),
                storeWorker: storeWorker ? { codecs: FAKE_CODECS } : false,
                decodeWorkers: 2,
                decodeWorker: { url: FAKE_WORKER },
                keepAlive: false,
                settleMs: 0,
                pollMs: 10,
                waitMs: 120_000,
                shardSize: 1,
                recentConversations: 0,
            }),
        );
    }

    const report = (label, w) =>
        console.error(
            `[stall] ${label}: ${w.result.messagesSaved} messages; event loop max ${w.loopMaxMs.toFixed(0)} ms, ` +
                `p99 ${w.loopP99Ms.toFixed(0)} ms; ${w.calls} MCP-like calls, p50 ${w.callP50Ms.toFixed(0)} ms, ` +
                `p90 ${w.callP90Ms.toFixed(0)} ms, mean ${w.callMeanMs.toFixed(0)} ms, p99 ${w.callP99Ms.toFixed(0)} ms, ` +
                `max ${w.callMaxMs.toFixed(0)} ms; ${w.live} live messages, ${w.liveMissing} not stored at once; ` +
                `${w.mainWrites} rows written on the main thread` +
                (w.result.eventLoop ? `; the stage's own measure: max ${w.result.eventLoop.maxMs} ms` : "") +
                `; store ${JSON.stringify(w.result.store)}`,
        );

    it(
        `stores ${CONVS} x ${MSGS} messages in the store worker, the main thread served as it never was when it stored`,
        { timeout: 600_000 },
        async () => {
            // The old way, on the same host in the same run: the restore storing on the main thread (3.7).
            const old = await restore(false, TWIN_CONVS);
            report("main thread", old);
            assert.equal(old.result.messagesSaved, TWIN_CONVS * MSGS);
            const w = await restore(true, CONVS);
            report("store worker", w);
            assert.equal(w.result.reason, "complete");
            assert.equal(w.result.messagesSaved, CONVS * MSGS);
            assert.ok(w.calls > 0, "no MCP-like call ran while the restore did");
            assert.equal(w.liveMissing, 0, "a live message was not stored and readable at once");
            // The store ran in the worker, on its own connection: the main thread's wrote the live messages and a few
            // rows of bookkeeping, not the restore's messages. Stored on the main thread (the twin), it wrote every one.
            // A count, not a time: no runner can turn it red.
            assert.ok(
                old.mainWrites >= old.result.messagesSaved,
                `the twin stored on the main thread: ${old.mainWrites} rows written there`,
            );
            assert.ok(
                w.mainWrites < w.result.messagesSaved / 10,
                `the restore stored on the main thread: ${w.mainWrites} rows written there for ${w.result.messagesSaved}`,
            );
            // And the loop was served: its p99 wait (hundreds of samples, so a runner hiccup or two does not move it)
            // under half the twin's. The MCP-like calls' own p99 is not compared: a store on the main thread shows only
            // in their tail (their median is 14-35 ms either way, their p99 about 190 ms against 60 on the test host),
            // and one runner hiccup of 200-300 ms is the p99 of a hundred calls (231 ms against 147 on a CI runner).
            const ms = (v) => `${v.toFixed(0)} ms`;
            assert.ok(
                w.loopP99Ms < old.loopP99Ms / 2,
                `the main loop's p99 wait: ${ms(w.loopP99Ms)} with the store worker, ${ms(old.loopP99Ms)} without`,
            );
            assert.ok(w.loopMaxMs < RESTORE_CEILING_MS, `the main loop stalled ${ms(w.loopMaxMs)}`);
            assert.ok(w.callMaxMs < RESTORE_CEILING_MS, `an MCP-like call waited ${ms(w.callMaxMs)}`);
            // The restore's own watchdog saw the same loop, and says so in its result.
            assert.equal(typeof w.result.eventLoop?.maxMs, "number");
            assert.ok(w.result.eventLoop.maxMs < RESTORE_CEILING_MS);
            // Every synced row is there, read on the main connection.
            assert.equal(getMessageById(String(10_000_000))?.threadId !== undefined, true);
            assert.equal(getMessageById(String(10_000_000 + CONVS * MSGS - 1))?.text?.endsWith(` ${MSGS - 1}`), true);
        },
    );
});
