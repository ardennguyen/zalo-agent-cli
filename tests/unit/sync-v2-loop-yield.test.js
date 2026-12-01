/**
 * The restore's bulk database work hands the event loop back (src/core/sync-v2/slices.js). On a large account (1,305
 * conversations, 601 of them non-friends) a full sync wrote one title per friend and group, and later one per resolved
 * conversation, each in its own transaction: on a shared disk that held the loop for 8 s and then about 30 s, the
 * leased daemon's guard judged its lease by a deadline its starved timer had not refreshed, and the daemon stopped
 * itself mid-sync.
 *
 * Each case runs one of those writers on a synthetic large input, under a probe that measures the event loop's lag on
 * the monotonic clock. It goes red when the writer runs as one synchronous stretch again: then the probe never ticks
 * while it runs, and the one gap it sees is the whole run.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    fillOpaqueSender,
    getRecentThreads,
    initDb,
    insertMessage,
    runInTransaction,
    upsertThread,
} from "../../src/core/db.js";
import { SyncV2 } from "../../src/core/sync-v2/index.js";
import { createSenderResolver } from "../../src/core/sync-v2/senders.js";
import { fillDeferredNames, queueDeferredNames } from "../../src/core/sync-v2/deferred-names.js";
import { eachInTransactions } from "../../src/core/sync-v2/slices.js";

before(() => assertSandboxed(CONFIG_DIR));

/**
 * The longest the loop may be held by one slice in these runs. A slice is 50 ms of work; the rest is headroom for a
 * test host running many suites at once (a slice measured 310 ms there). Run as one stretch, these writers hold the
 * loop for their whole run (1 to 6 s on that host), which is also why the gap is checked against the run's length.
 */
const MAX_LAG_MS = 750;

/**
 * Measure the event loop's lag while `work` runs: a 1 ms timer on the monotonic clock; the longest gap between two
 * ticks (or between the start, a tick and the end) is the longest the loop was held.
 *
 * @param {() => Promise<unknown>} work
 * @returns {Promise<{maxGapMs: number, ticks: number, totalMs: number, result: unknown}>}
 */
async function underProbe(work) {
    const start = performance.now();
    let last = start;
    let maxGapMs = 0;
    let ticks = 0;
    const id = setInterval(() => {
        const t = performance.now();
        maxGapMs = Math.max(maxGapMs, t - last);
        last = t;
        ticks++;
    }, 1);
    let result;
    try {
        result = await work();
    } finally {
        clearInterval(id);
    }
    const end = performance.now();
    maxGapMs = Math.max(maxGapMs, end - last);
    return { maxGapMs, ticks, totalMs: end - start, result };
}

/** A user id and an opaque (noised) id for item `i`; generated, never real. */
const uid = (i) => String(5000000 + i);
const opaque = (i) => "VNOISED" + String(i).padStart(25, "0");

function assertYielded(probe, what) {
    assert.ok(probe.ticks >= 2, `${what}: the loop was handed back while it ran (${probe.ticks} ticks)`);
    assert.ok(
        probe.maxGapMs < probe.totalMs / 3,
        `${what}: no single stretch held the loop for a third of the run (${probe.maxGapMs.toFixed(0)} of ${probe.totalMs.toFixed(0)} ms)`,
    );
    assert.ok(
        probe.maxGapMs < MAX_LAG_MS,
        `${what}: the loop was held for ${probe.maxGapMs.toFixed(0)} ms at most (bound ${MAX_LAG_MS} ms, run ${probe.totalMs.toFixed(0)} ms)`,
    );
}

describe("the restore's bulk writes hand the event loop back", () => {
    let db;
    let seq = 0;
    let accountDir;
    beforeEach(() => {
        accountDir = join(SANDBOX_CONFIG_DIR, "loop-yield", `acct-${seq++}`);
        mkdirSync(accountDir, { recursive: true });
        db = initDb(join(accountDir, "zalo.db"));
    });
    afterEach(() => db.close());

    it("the thread titles of a large friend and group list (one per entry)", async () => {
        const N = 20000;
        const threadMap = new Map();
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                upsertThread({ threadId: uid(i), type: "dm", name: "", lastUpdate: 0 });
                threadMap.set(opaque(i), { id: uid(i), type: "dm", name: `Title ${i}` });
            }
        });
        const sync = new SyncV2({}, uid(999999));
        const probe = await underProbe(() => sync._refreshThreadNames(threadMap.values()));
        const titles = new Map(getRecentThreads(-1, "dm").map((t) => [String(t.threadId), t.name]));
        assert.equal(titles.get(uid(0)), "Title 0");
        assert.equal(titles.get(uid(N - 1)), `Title ${N - 1}`);
        assert.equal([...titles.values()].filter((n) => /^Title /.test(n)).length, N, "every title written");
        assertYielded(probe, "thread titles");
    });

    it("the non-friend DM titles of the name refresh (one per peer)", async () => {
        const N = 20000;
        const threadMap = new Map();
        for (let i = 0; i < N; i++)
            threadMap.set(opaque(i), { id: uid(i), type: "dm", name: "", zaloName: `Peer ${i}` });
        // No profile lookup on this api: the titles come from the thread map alone.
        const sync = new SyncV2({}, uid(999999));
        const probe = await underProbe(() => sync._refreshDmNames(threadMap));
        const titles = new Map(getRecentThreads(-1, "dm").map((t) => [String(t.threadId), t.name]));
        assert.equal(titles.size, N);
        assert.equal(titles.get(uid(N - 1)), `Peer ${N - 1}`);
        assertYielded(probe, "name refresh");
    });

    it("the rows of senders one lookup round resolved (one fill per sender)", async () => {
        const N = 5000;
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                insertMessage({
                    msgId: `m-${i}`,
                    threadId: "group-1",
                    senderId: opaque(i),
                    senderName: "",
                    text: "example",
                    timestamp: 1000 + i,
                    type: "text",
                    raw_data: {},
                });
            }
        });
        const resolved = new Map(Array.from({ length: N }, (_, i) => [opaque(i), { id: uid(i), name: `Member ${i}` }]));
        let rounds = 0;
        const resolver = createSenderResolver({}, new Map(), {
            resolveUsers: async () => resolved,
            // As the restore wires it (src/core/sync-v2/index.js).
            onResolvedAll: (fills) => {
                rounds++;
                return eachInTransactions(fills, ([o, user]) => fillOpaqueSender(o, user.id, user.name));
            },
        });
        const probe = await underProbe(() =>
            resolver.prepare(Array.from({ length: N }, (_, i) => ({ senderId: opaque(i) }))),
        );
        assert.equal(rounds, 1, "one round, filled at once");
        const left = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE senderId LIKE 'VNOISED%'").get().n;
        assert.equal(left, 0, "every row took its sender's user id");
        assert.equal(
            db.prepare("SELECT senderName FROM messages WHERE senderId = ?").get(uid(N - 1)).senderName,
            `Member ${N - 1}`,
        );
        assertYielded(probe, "resolved senders");
    });

    it("the deferred-name fill-in (one fill per queued id)", async () => {
        const N = 5000;
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                insertMessage({
                    msgId: `d-${i}`,
                    threadId: "group-2",
                    senderId: opaque(i),
                    senderName: "",
                    text: "example",
                    timestamp: 1000 + i,
                    type: "text",
                    raw_data: {},
                });
            }
        });
        queueDeferredNames(accountDir, { opaque: Array.from({ length: N }, (_, i) => opaque(i)) });
        const probe = await underProbe(() =>
            fillDeferredNames({}, accountDir, {
                resolveUsers: async (_api, ids) =>
                    new Map(ids.map((o) => [o, { id: uid(Number(o.slice(7))), name: "n" }])),
                lookupNames: async () => new Map(),
            }),
        );
        assert.equal(probe.result.filled, N);
        assert.equal(probe.result.left, 0);
        assertYielded(probe, "deferred names");
    });
});
