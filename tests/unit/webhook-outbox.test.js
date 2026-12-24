/**
 * The durable webhook outbox: what survives a restart, what order events leave in, what happens
 * when the receiver is down, slow or rejects a payload, and what the status says about it.
 *
 * The delivery tests drive the dispatcher with a fake clock and a fake fetch (no sleeping), plus one
 * pair against a real HTTP server so the real fetch, headers and signature are exercised too.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { Database, dbFileState, openDatabase } from "../../src/core/sqlite.js";
import { rekeyAccount } from "../../src/core/keystore/index.js";
import { storesStatus } from "../../src/core/keystore/stores.js";
import {
    startWebhookDelivery,
    BACKOFF_CAP_MS,
    backoffMs,
    createWebhookDispatcher,
    describeWebhookUrl,
    migratePlaintextOutbox,
    openOutbox,
    outboxPath,
    webhookHeaders,
} from "../../src/core/webhook-outbox.js";
import { verifyWebhook } from "../../docs/config-samples/clients/crm-webhook-receiver.mjs";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

let dir;
let clock;
let outbox;
let logs;
const now = () => clock;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "zalo-outbox-"));
    clock = 1_000_000;
    logs = [];
    outbox = openOutbox(dir, { now });
});
afterEach(() => {
    outbox.close();
    // A delivery still finishing a poll (under load) or Windows (antivirus, the indexer) can hold a SQLite file for a
    // moment after the test is over. A temp directory that cannot be removed yet is not a test failure: retry,
    // and leave it for the OS rather than fail the suite on it.
    try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* left in the OS temp directory */
    }
});

const ev = (n, extra = {}) => JSON.stringify({ event: "message", accountId: "A", id: `m${n}`, ...extra });
const queue = (...ns) => ns.forEach((n) => outbox.enqueue(`message:m${n}`, ev(n)));

/** A fetch that records every POST and answers from `reply(call)`. */
function fakeFetch(reply = () => 200) {
    const calls = [];
    const fn = async (url, init) => {
        const call = { url, headers: init.headers, body: init.body, signal: init.signal };
        calls.push(call);
        const r = await reply(call, calls.length);
        if (r instanceof Error) throw r;
        return { status: r };
    };
    fn.calls = calls;
    return fn;
}

/** A dispatcher whose timers never fire by themselves; tests call drain() and move `clock`. */
function dispatcher(fetchFn, options = {}) {
    return createWebhookDispatcher({
        outbox,
        url: "https://crm.example.com/hook?token=SECRET_IN_QUERY",
        accountId: "A",
        fetchFn,
        now,
        random: () => 0.5,
        setTimer: () => ({ unref() {} }),
        clearTimer: () => {},
        log: (line) => logs.push(line),
        ...options,
    });
}
const ids = (calls) => calls.flatMap((c) => (JSON.parse(c.body).events ?? [JSON.parse(c.body)]).map((e) => e.id));

describe("outbox storage", () => {
    it("an event is on disk before anything tries to send it, and survives a restart", () => {
        queue(1, 2);
        outbox.close();
        const reopened = openOutbox(dir, { now });
        assert.deepEqual(
            reopened.head(10).map((r) => JSON.parse(r.body).id),
            ["m1", "m2"],
        );
        reopened.close();
    });

    it("the same event key waiting twice is stored once; events without a key never collapse", () => {
        assert.equal(outbox.enqueue("message:m1", ev(1)).queued, true);
        assert.equal(outbox.enqueue("message:m1", ev(1)).queued, false, "a catch-up repeat of a queued message");
        outbox.enqueue(null, ev(2));
        outbox.enqueue(null, ev(2));
        assert.equal(outbox.stats().pending, 3);
    });

    it("a delivered event leaves the table and is counted", () => {
        queue(1, 2);
        const [first] = outbox.head(1);
        outbox.markDelivered([first.seq]);
        const s = outbox.stats();
        assert.equal(s.pending, 1);
        assert.equal(s.deliveredTotal, 1);
        assert.equal(s.lastSuccessAt, clock);
    });

    it("a read-only handle reads a live outbox and refuses to create a missing one", () => {
        queue(1);
        const ro = openOutbox(dir, { readonly: true });
        assert.equal(ro.stats().pending, 1);
        ro.close();
        assert.throws(() => openOutbox(join(dir, "nowhere"), { readonly: true }));
    });

    it("lives in its own file, not in zalo.db", () => {
        assert.match(outboxPath(dir), /webhook-outbox\.db$/);
    });
});

describe("delivery", () => {
    it("sends the stored body unchanged, signed, and deletes the row on 2xx", async () => {
        queue(1);
        const f = fakeFetch();
        const d = dispatcher(f, { secret: "CHANGE_ME_S" });
        await d.drain();
        assert.equal(f.calls.length, 1);
        const [call] = f.calls;
        assert.equal(call.body, ev(1), "single events keep the pre-outbox body byte for byte");
        assert.equal(
            verifyWebhook(
                call.body,
                Object.fromEntries(Object.entries(call.headers).map(([k, v]) => [k.toLowerCase(), v])),
                "CHANGE_ME_S",
            ),
            true,
        );
        assert.equal(call.headers["Authorization"], "Bearer CHANGE_ME_S");
        assert.equal(call.headers["X-Zalo-Attempt"], "1");
        assert.match(call.headers["X-Zalo-Delivery"], /^\d+-\d+$/);
        assert.equal(outbox.stats().pending, 0);
    });

    it("an unsigned webhook sends no signature", () => {
        assert.deepEqual(Object.keys(webhookHeaders("{}", null)), ["Content-Type"]);
        assert.deepEqual(Object.keys(webhookHeaders("{}", "  ")), ["Content-Type"]);
    });

    it("a receiver that is down keeps the event, and nothing is retried before its backoff", async () => {
        queue(1);
        const f = fakeFetch(() => new Error("connect ECONNREFUSED"));
        const d = dispatcher(f);
        await d.drain();
        assert.equal(f.calls.length, 1);
        assert.equal(outbox.stats().pending, 1);
        assert.equal(outbox.head(1)[0].attempts, 1);
        assert.match(outbox.stats().lastError, /ECONNREFUSED/);
        const wait = d.status().nextAttemptAt - clock;
        assert.ok(wait >= 800 && wait <= 1200, `first backoff is about 1 s, was ${wait}`);

        await d.drain();
        assert.equal(f.calls.length, 1, "still inside the backoff: no second POST");
        clock += wait;
        await d.drain();
        assert.equal(f.calls.length, 2, "past the backoff it tries again");
    });

    it("events leave in order, and a failing head holds back everything behind it", async () => {
        queue(1, 2, 3);
        let healthy = false;
        const f = fakeFetch(() => (healthy ? 200 : 503));
        const d = dispatcher(f);
        await d.drain();
        assert.deepEqual(ids(f.calls), ["m1"], "only the head was tried; m2 and m3 did not overtake it");
        healthy = true;
        clock += 10_000;
        await d.drain();
        assert.deepEqual(ids(f.calls), ["m1", "m1", "m2", "m3"]);
        assert.equal(outbox.stats().pending, 0);
        assert.equal(outbox.stats().deliveredTotal, 3);
    });

    it("an outage that outlasts a restart is delivered after it", async () => {
        queue(1, 2);
        await dispatcher(fakeFetch(() => 500)).drain();
        outbox.close();
        outbox = openOutbox(dir, { now });
        const f = fakeFetch();
        const d = dispatcher(f);
        d.start();
        clock += 10_000;
        await d.drain();
        assert.deepEqual(ids(f.calls), ["m1", "m2"]);
        assert.ok(
            logs.some((l) => /2 queued/.test(l)),
            "start says what it found waiting",
        );
    });

    it("backoff grows with consecutive failures and is capped", () => {
        const mid = () => 0.5;
        assert.deepEqual(
            [1, 2, 3, 4].map((n) => backoffMs(n, mid)),
            [1000, 2000, 4000, 8000],
        );
        assert.equal(BACKOFF_CAP_MS, 30_000);
        assert.equal(backoffMs(40, mid), 30_000, "capped at 30 seconds");
        assert.ok(backoffMs(3, () => 0) >= 3200 && backoffMs(3, () => 1) <= 4800, "+/-20% jitter");
        for (let n = 1; n <= 200; n++) {
            for (const r of [0, 0.25, 0.5, 0.75, 0.999999]) {
                const ms = backoffMs(n, () => r);
                assert.ok(ms > 0 && ms <= 30_000, `attempt ${n}, random ${r}: ${ms} ms exceeds the 30 s cap`);
            }
        }
        assert.ok(backoffMs(10, () => 0) >= 24_000, "at the cap the jitter only shortens the wait (24-30 s)");
    });

    it("after a long outage the backlog leaves within the cap of the receiver coming back", async () => {
        for (let i = 1; i <= 25; i++) queue(i);
        let healthy = false;
        const f = fakeFetch(() => (healthy ? 200 : 502));
        // The top of the jitter range: the slowest a retry can be.
        const d = dispatcher(f, { random: () => 0.999999 });
        const outageEnd = clock + 85 * 60_000;
        const waits = [];
        await d.drain();
        while (clock < outageEnd) {
            const next = d.status().nextAttemptAt;
            waits.push(next - clock);
            clock = next;
            healthy = clock >= outageEnd;
            await d.drain();
        }
        assert.ok(waits.length > 100, `an 85 minute outage is retried every half minute, got ${waits.length} tries`);
        assert.ok(Math.max(...waits) <= 30_000, `no wait exceeds the 30 s cap, longest ${Math.max(...waits)} ms`);
        assert.equal(outbox.stats().pending, 0, "the whole backlog left on the first try after the receiver returned");
        assert.ok(clock - outageEnd <= 30_000, `delivered ${clock - outageEnd} ms after the receiver came back`);
        assert.deepEqual(
            ids(f.calls.slice(-25)),
            Array.from({ length: 25 }, (_, i) => `m${i + 1}`),
            "in order",
        );
        assert.ok(logs.some((l) => /receiver is back: 1 delivered, 24 still queued/.test(l)));

        // A short blip afterwards (a rolling deploy): the next event is retried within seconds, not minutes.
        queue(26);
        healthy = false;
        await d.drain();
        assert.equal(outbox.stats().pending, 1);
        const blipWait = d.status().nextAttemptAt - clock;
        assert.ok(blipWait <= 1200, `a fresh failure waits about 1 s, waited ${blipWait} ms`);
        clock += blipWait;
        healthy = true;
        await d.drain();
        assert.equal(outbox.stats().pending, 0);
    });

    it("a receiver that hangs is cut at the timeout and counted as a failure", async () => {
        queue(1);
        const hang = (url, init) =>
            new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
        const d = createWebhookDispatcher({
            outbox,
            url: "https://crm.example.com/h",
            fetchFn: hang,
            timeoutMs: 20,
            now,
            log: (l) => logs.push(l),
        });
        // The dispatcher's timers are unref'd (they must not hold a daemon open), and this fetch has no socket:
        // without a ref'd handle the event loop drains while the test is still awaiting the timeout.
        const keepAlive = setInterval(() => {}, 1000);
        try {
            await d.drain();
        } finally {
            clearInterval(keepAlive);
        }
        assert.equal(outbox.stats().pending, 1);
        assert.match(outbox.stats().lastError, /timed out after 20 ms/);
        await d.stop();
    });

    it("failures are logged once a minute, not once per attempt, and recovery is announced", async () => {
        queue(1);
        let healthy = false;
        const f = fakeFetch(() => (healthy ? 200 : 502));
        const d = dispatcher(f);
        for (let i = 0; i < 4; i++) {
            await d.drain();
            clock += 20_000;
        }
        const failureLogs = logs.filter((l) => /delivery failed/.test(l));
        assert.ok(failureLogs.length >= 1 && failureLogs.length <= 2, `got ${failureLogs.length}: ${failureLogs}`);
        assert.match(failureLogs[0], /HTTP 502/);
        healthy = true;
        clock += 400_000;
        await d.drain();
        assert.ok(logs.some((l) => /receiver is back/.test(l)));
    });
});

describe("two lanes: live events go ahead of recovered ones", () => {
    const rec = (n) => outbox.enqueue(`message:r${n}`, ev(n, { id: `r${n}`, recovered: true }), { recovered: true });

    it("a recovered backlog waits while a live event is queued, whichever came first", async () => {
        rec(1);
        rec(2);
        queue(3);
        const f = fakeFetch();
        await dispatcher(f).drain();
        assert.deepEqual(ids(f.calls), ["m3", "r1", "r2"], "the live one first, then the recovered ones in order");
    });

    it("a live event arriving while the recovered lane drains is sent next, before the rest of it", async () => {
        rec(1);
        rec(2);
        rec(3);
        const f = fakeFetch((call, n) => {
            if (n === 1) queue(9);
            return 200;
        });
        await dispatcher(f).drain();
        assert.deepEqual(ids(f.calls), ["r1", "m9", "r2", "r3"]);
    });

    it("a batch never mixes the lanes", async () => {
        rec(1);
        queue(2, 3);
        const f = fakeFetch();
        await dispatcher(f, { batchSize: 5 }).drain();
        assert.equal(f.calls.length, 2);
        assert.deepEqual(
            f.calls.map((c) => (JSON.parse(c.body).events ?? [JSON.parse(c.body)]).map((e) => e.id)),
            [["m2", "m3"], ["r1"]],
        );
    });

    it("a restart keeps both lanes, and the status counts the recovered ones", () => {
        rec(1);
        queue(2);
        outbox.close();
        outbox = openOutbox(dir, { now });
        assert.equal(outbox.stats().pending, 2);
        assert.equal(outbox.stats().pendingRecovered, 1);
        assert.deepEqual(
            outbox.head(10).map((r) => JSON.parse(r.body).id),
            ["m2"],
            "the live lane first",
        );
        outbox.markDelivered(outbox.head(10).map((r) => r.seq));
        assert.deepEqual(
            outbox.head(10).map((r) => JSON.parse(r.body).id),
            ["r1"],
        );
    });

    it("an outbox made before lanes gets the column on open, its rows live", () => {
        queue(1);
        outbox.close();
        const db = openDatabase(outboxPath(dir), { purpose: "outbox", log: () => {} });
        db.exec("ALTER TABLE outbox DROP COLUMN lane");
        db.close();
        outbox = openOutbox(dir, { now });
        rec(2);
        queue(3);
        assert.deepEqual(
            outbox.head(10).map((r) => JSON.parse(r.body).id),
            ["m1", "m3"],
        );
        assert.equal(outbox.stats().pendingRecovered, 1);
    });

    it("startWebhookDelivery puts a payload flagged recovered in the recovered lane", async () => {
        outbox.close();
        const d = startWebhookDelivery({
            accountDir: dir,
            accountId: "A",
            url: "http://127.0.0.1:9/never",
            pollMs: 0,
            log: () => {},
        });
        d.enqueue("message:old", { event: "message", id: "old", recovered: true, timestamp: 1000 });
        d.enqueue("message:new", { event: "message", id: "new" });
        assert.equal(d.status().pendingRecovered, 1);
        d.stop();
        await new Promise((r) => setTimeout(r, 50));
        outbox = openOutbox(dir, { now });
        const [first] = outbox.head(1);
        assert.equal(JSON.parse(first.body).id, "new");
        outbox.markDelivered([first.seq]);
        const [next] = outbox.head(1);
        assert.deepEqual(
            [JSON.parse(next.body).id, JSON.parse(next.body).recovered, JSON.parse(next.body).timestamp],
            ["old", true, 1000],
        );
    });
});

describe("batching", () => {
    it("sends batchSize events per POST as one signed batch, and a lone remainder as a plain event", async () => {
        queue(1, 2, 3, 4, 5, 6, 7);
        const f = fakeFetch();
        const d = dispatcher(f, { batchSize: 3, secret: "CHANGE_ME_S" });
        await d.drain();
        assert.deepEqual(
            f.calls.map((c) => (JSON.parse(c.body).events ?? [1]).length),
            [3, 3, 1],
        );
        const batch = JSON.parse(f.calls[0].body);
        assert.deepEqual(
            { event: batch.event, accountId: batch.accountId, count: batch.count },
            { event: "batch", accountId: "A", count: 3 },
        );
        assert.deepEqual(ids(f.calls), ["m1", "m2", "m3", "m4", "m5", "m6", "m7"], "order is kept across batches");
        assert.equal(f.calls[2].body, ev(7), "a batch of one is the plain event");
        const headers = Object.fromEntries(Object.entries(f.calls[0].headers).map(([k, v]) => [k.toLowerCase(), v]));
        assert.equal(
            verifyWebhook(f.calls[0].body, headers, "CHANGE_ME_S"),
            true,
            "the signature covers the batch body",
        );
        assert.equal(outbox.stats().pending, 0);
    });

    it("a backlog drains in full batches after an outage", async () => {
        for (let i = 1; i <= 25; i++) queue(i);
        const f = fakeFetch();
        await dispatcher(f, { batchSize: 10 }).drain();
        assert.deepEqual(
            f.calls.map((c) => JSON.parse(c.body).count ?? 1),
            [10, 10, 5],
        );
    });

    it("a batch is waited for briefly when batching is on, and sent at once when it is off", () => {
        const delays = [];
        const on = dispatcher(fakeFetch(), {
            batchSize: 5,
            batchWindowMs: 250,
            setTimer: (fn, ms) => (delays.push(ms), { unref() {} }),
        });
        on.notify();
        const off = dispatcher(fakeFetch(), { batchSize: 1, setTimer: (fn, ms) => (delays.push(ms), { unref() {} }) });
        off.notify();
        assert.deepEqual(delays, [250, 0]);
    });
});

describe("a payload the receiver refuses", () => {
    for (const code of [400, 413, 422]) {
        it(`HTTP ${code} on a single event dead-letters it and the queue moves on`, async () => {
            queue(1, 2);
            const f = fakeFetch((c) => (JSON.parse(c.body).id === "m1" ? code : 200));
            await dispatcher(f).drain();
            const s = outbox.stats();
            assert.equal(s.pending, 0);
            assert.equal(s.dead, 1);
            assert.equal(outbox.list({ status: "dead" })[0].seq, 1);
            assert.match(outbox.list({ status: "dead" })[0].last_error, new RegExp(`HTTP ${code}`));
            assert.deepEqual(ids(f.calls), ["m1", "m2"]);
        });
    }

    it("a refused batch is split so one bad event does not take its neighbors with it", async () => {
        queue(1, 2, 3);
        outbox.enqueue("message:poison", ev(99, { text: "poison" }));
        queue(4);
        const f = fakeFetch((c) => (c.body.includes("poison") ? 422 : 200));
        await dispatcher(f, { batchSize: 10 }).drain();
        const s = outbox.stats();
        assert.equal(s.pending, 0);
        assert.equal(s.dead, 1);
        assert.equal(JSON.parse(outbox.list({ status: "dead" })[0].body).id, "m99");
        assert.equal(s.deliveredTotal, 4);
    });

    it("401 and 5xx are not 'refused': a wrong secret or a sick receiver keeps its events", async () => {
        queue(1);
        for (const code of [401, 403, 404, 500, 502, 503, 429]) {
            clock += 400_000;
            await dispatcher(fakeFetch(() => code)).drain();
            assert.equal(outbox.stats().pending, 1, `HTTP ${code}`);
            assert.equal(outbox.stats().dead, 0, `HTTP ${code}`);
        }
    });

    it("dead letters can be put back, one or all, and then deliver", async () => {
        queue(1, 2);
        outbox.markDead([1, 2], "test");
        assert.equal(outbox.retryDead({ seq: 1 }), 1);
        assert.equal(outbox.stats().pending, 1);
        assert.equal(outbox.retryDead(), 1);
        const f = fakeFetch();
        await dispatcher(f).drain();
        assert.deepEqual(ids(f.calls), ["m1", "m2"]);
    });

    it("dead letters can be purged, one or all", () => {
        queue(1, 2, 3);
        outbox.markDead([1, 2, 3], "test");
        assert.equal(outbox.purgeDead({ seq: 2 }), 1);
        assert.equal(outbox.purgeDead(), 2);
        assert.equal(outbox.stats().dead, 0);
    });
});

describe("retention", () => {
    it("an event older than maxAge is dead-lettered, not dropped and not sent", async () => {
        queue(1);
        clock += 25 * 3600_000;
        queue(2);
        const f = fakeFetch();
        await dispatcher(f, { maxAgeMs: 24 * 3600_000 }).drain();
        assert.deepEqual(ids(f.calls), ["m2"]);
        const dead = outbox.list({ status: "dead" });
        assert.equal(dead.length, 1);
        assert.match(dead[0].last_error, /expired/);
        assert.ok(logs.some((l) => /dead-lettered/.test(l)));
    });

    it("requeueExpired brings back expired messages and recalls, late and behind live events; refused ones stay dead", async () => {
        outbox.enqueue("message:m1", ev(1, { timestamp: 5 }));
        outbox.enqueue(null, JSON.stringify({ event: "undo", id: "u1" }));
        outbox.enqueue(null, JSON.stringify({ event: "storage_quota", id: "q1" }));
        clock += 25 * 3600_000;
        outbox.expireOlderThan(clock - 24 * 3600_000);
        outbox.enqueue("message:m2", ev(2));
        outbox.markDead([outbox.list({ status: "pending" })[0].seq], "HTTP 400");
        queue(3);
        assert.equal(outbox.requeueExpired(), 2);
        assert.equal(outbox.requeueExpired(), 0, "asked twice, sent once");
        assert.deepEqual(
            outbox.list({ status: "dead" }).map((r) => JSON.parse(r.body).id),
            ["q1", "m2"],
        );
        const f = fakeFetch();
        await dispatcher(f, { maxAgeMs: 24 * 3600_000 }).drain();
        assert.deepEqual(ids(f.calls), ["m3", "m1", "u1"]);
        const m1 = JSON.parse(f.calls[1].body);
        assert.deepEqual([m1.recovered, m1.timestamp], [true, 5]);
        assert.equal(JSON.parse(f.calls[0].body).recovered, undefined);
    });

    it("the requeued messages survive a restart", () => {
        queue(1);
        clock += 25 * 3600_000;
        outbox.expireOlderThan(clock - 24 * 3600_000);
        outbox.requeueExpired();
        outbox.close();
        outbox = openOutbox(dir, { now });
        assert.deepEqual([outbox.stats().pendingRecovered, outbox.stats().dead], [1, 0]);
    });
});

describe("status", () => {
    it("shows the backlog without leaking the URL's query string or the secret", async () => {
        queue(1, 2);
        clock += 5000;
        const d = dispatcher(
            fakeFetch(() => 503),
            { secret: "CHANGE_ME_S", batchSize: 4 },
        );
        await d.drain();
        const s = d.status();
        assert.equal(s.url, "https://crm.example.com/hook");
        assert.equal(s.signed, true);
        assert.equal(s.batchSize, 4);
        assert.equal(s.pending, 2);
        assert.equal(s.consecutiveFailures, 1);
        assert.equal(s.lastStatus, 503);
        assert.equal(s.oldestPendingAgeMs, 5000);
        assert.ok(s.nextAttemptAt > clock);
        assert.doesNotMatch(JSON.stringify(s), /SECRET/);
    });

    it("describeWebhookUrl tolerates garbage", () => {
        assert.equal(describeWebhookUrl("not a url"), "(invalid URL)");
    });
});

describe("shutdown", () => {
    it("stop() cuts an in-flight POST after the grace period and leaves the event queued", async () => {
        queue(1);
        const hang = (url, init) =>
            new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
        const d = createWebhookDispatcher({
            outbox,
            url: "https://crm.example.com/h",
            fetchFn: hang,
            now,
            log: () => {},
        });
        // As above: this fetch has no socket and the dispatcher's timers are unref'd, so hold the loop open.
        const keepAlive = setInterval(() => {}, 1000);
        const t0 = Date.now();
        try {
            d.notify();
            await new Promise((r) => setTimeout(r, 30));
            await d.stop({ graceMs: 50 });
        } finally {
            clearInterval(keepAlive);
        }
        assert.ok(Date.now() - t0 < 1500, "did not wait for the 10 s timeout");
        assert.equal(outbox.stats().pending, 1);
    });

    it("a stopped dispatcher sends nothing more", async () => {
        const f = fakeFetch();
        const d = dispatcher(f);
        await d.stop();
        queue(1);
        d.notify();
        await d.drain();
        assert.equal(f.calls.length, 0);
    });
});

describe("against a real receiver", () => {
    let server;
    let port;
    let behavior;
    const received = [];

    before(async () => {
        server = createServer((req, res) => {
            // One connection per request (see media-age-zcloud.test.js): a kept-alive socket closed by
            // the keep-alive timer while a slowed client reuses it fails the request ("other side closed").
            res.setHeader("connection", "close");
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const raw = Buffer.concat(chunks);
                received.push({ headers: req.headers, raw });
                res.writeHead(behavior()).end("ok");
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        port = server.address().port;
    });
    after(() => server.close());

    it("delivers over real HTTP with a signature the sample receiver verifies, after the receiver comes back", async () => {
        received.length = 0;
        let up = false;
        behavior = () => (up ? 200 : 503);
        queue(1, 2);
        const d = createWebhookDispatcher({
            outbox,
            url: `http://127.0.0.1:${port}/hook`,
            secret: "CHANGE_ME_S",
            accountId: "A",
            now,
            log: () => {},
            setTimer: (fn, ms) => ({ unref() {}, fn, ms }),
            clearTimer: () => {},
            random: () => 0.5,
        });
        await d.drain();
        assert.equal(received.length, 1, "503: one try, the rest wait behind it");
        assert.equal(outbox.stats().pending, 2);
        up = true;
        clock += 10_000;
        await d.drain();
        assert.equal(outbox.stats().pending, 0);
        const delivered = received.slice(1);
        assert.deepEqual(
            delivered.map((r) => JSON.parse(r.raw).id),
            ["m1", "m2"],
        );
        for (const r of delivered) assert.equal(verifyWebhook(r.raw, r.headers, "CHANGE_ME_S"), true);
        assert.equal(received[0].headers["x-zalo-attempt"], "1");
        assert.equal(delivered[0].headers["x-zalo-attempt"], "2", "the retry says it is the second attempt");
    });

    it("a receiver that is not listening at all is a failure like any other", async () => {
        queue(1);
        const d = createWebhookDispatcher({
            outbox,
            url: "http://127.0.0.1:1/hook",
            now,
            log: () => {},
            setTimer: () => ({ unref() {} }),
            clearTimer: () => {},
        });
        await d.drain();
        assert.equal(outbox.stats().pending, 1);
        assert.match(outbox.stats().lastError, /ECONNREFUSED|fetch failed|connect/i);
    });
});

describe("startWebhookDelivery (real timers, real receiver)", () => {
    let server;
    let url;
    let posts;
    let status;
    const until = async (cond, ms = 4000) => {
        const t0 = Date.now();
        while (!cond()) {
            if (Date.now() - t0 > ms) throw new Error("timed out waiting");
            await new Promise((r) => setTimeout(r, 10));
        }
    };

    before(async () => {
        server = createServer((req, res) => {
            // One connection per request (see media-age-zcloud.test.js): a kept-alive socket closed by
            // the keep-alive timer while a slowed client reuses it fails the request ("other side closed").
            res.setHeader("connection", "close");
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                posts.push(JSON.parse(Buffer.concat(chunks)));
                res.writeHead(status).end();
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        url = `http://127.0.0.1:${server.address().port}/hook`;
    });
    after(() => server.close());
    beforeEach(() => {
        posts = [];
        status = 200;
    });

    it("enqueue() is delivered without any other call, and a repeat of a queued id is not sent twice", async () => {
        const d = startWebhookDelivery({ accountDir: dir, accountId: "A", url, log: () => {} });
        status = 503; // hold the first one in the queue so the repeat arrives while it waits
        d.enqueue("message:m1", { event: "message", id: "m1" });
        await until(() => posts.length >= 1);
        d.enqueue("message:m1", { event: "message", id: "m1" });
        assert.equal(d.status().pending, 1, "the repeat collapsed into the queued one");
        d.stop();
    });

    it("with batching on, events that arrive together leave in one POST", async () => {
        const d = startWebhookDelivery({ accountDir: dir, accountId: "A", url, batchSize: 5, log: () => {} });
        for (let i = 1; i <= 5; i++) d.enqueue(`message:m${i}`, { event: "message", id: `m${i}` });
        await until(() => posts.length >= 1);
        assert.equal(posts.length, 1);
        assert.deepEqual(
            posts[0].events.map((e) => e.id),
            ["m1", "m2", "m3", "m4", "m5"],
        );
        await until(() => d.status().pending === 0);
        d.stop();
    });

    it("an event put back by another process (mcp webhook retry) is picked up by the poll", async () => {
        const writer = openOutbox(dir);
        writer.enqueue("message:dead1", JSON.stringify({ event: "message", id: "dead1" }));
        writer.markDead([1], "test");
        const d = startWebhookDelivery({ accountDir: dir, accountId: "A", url, pollMs: 40, log: () => {} });
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(posts.length, 0, "a dead letter is not sent on its own");
        writer.retryDead();
        await until(() => posts.length === 1);
        assert.equal(posts[0].id, "dead1");
        writer.close();
        d.stop();
    });
});

describe("at rest (SQLCipher, purpose outbox)", () => {
    const quiet = () => {};
    let k = 0;
    const freshAccount = () => getAccountDir(String(1000000000000000970n + BigInt(k++)));

    /** A 2.x outbox: plaintext, the same schema, with `pending` and `dead` rows. */
    function plaintextOutbox(accountDir, { pending = 0, dead = 0 } = {}) {
        const o = openOutbox(accountDir, { now });
        for (let i = 0; i < pending + dead; i++) o.enqueue(`k${i}`, ev(i, { text: "PLAINMARKER" }));
        const deadSeqs = o
            .head(pending + dead)
            .slice(pending)
            .map((r) => r.seq);
        o.markDead(deadSeqs, "test");
        o.markDelivered([]); // nothing: counters only
        o.close();
        const db = openDatabase(outboxPath(accountDir), { purpose: "outbox", log: quiet });
        db.pragma("journal_mode = DELETE");
        db.pragma("rekey = ''");
        db.close();
        assert.equal(dbFileState(outboxPath(accountDir)), "plaintext");
    }

    it("a new outbox is encrypted: no plaintext header or body, a plain reader gets NOTADB", () => {
        outbox.enqueue("k", ev(1, { text: "PLAINMARKER" }));
        outbox.close();
        const file = outboxPath(dir);
        assert.equal(dbFileState(file), "encrypted");
        for (const f of [file, `${file}-wal`]) {
            let bytes = Buffer.alloc(0);
            try {
                bytes = readFileSync(f);
            } catch {
                /* no WAL */
            }
            assert.equal(bytes.includes("PLAINMARKER"), false, `${f} holds the body in the clear`);
        }
        const plain = new Database(file, { readonly: true });
        assert.throws(() => plain.prepare("SELECT count(*) FROM sqlite_master").get(), { code: "SQLITE_NOTADB" });
        plain.close();
        outbox = openOutbox(dir, { now });
        assert.equal(outbox.stats().pending, 1);
    });

    it("a plaintext outbox with nothing queued is removed and recreated encrypted", () => {
        const acct = freshAccount();
        plaintextOutbox(acct);
        assert.equal(migratePlaintextOutbox(outboxPath(acct), { log: quiet }), "recreated");
        assert.equal(dbFileState(outboxPath(acct)), "absent");
        const o = openOutbox(acct, { now, log: quiet });
        assert.equal(o.stats().pending, 0);
        o.close();
        assert.equal(dbFileState(outboxPath(acct)), "encrypted");
    });

    it("a plaintext outbox with a backlog is encrypted with every row kept, by the first writer", () => {
        const acct = freshAccount();
        plaintextOutbox(acct, { pending: 3, dead: 2 });
        const o = openOutbox(acct, { now, log: quiet });
        const s = o.stats();
        o.close();
        assert.deepEqual([s.pending, s.dead], [3, 2]);
        assert.equal(dbFileState(outboxPath(acct)), "encrypted");
        assert.equal(readFileSync(outboxPath(acct)).includes("PLAINMARKER"), false);
    });

    it("a read-only opener never migrates: a plaintext outbox fails closed with the reason", () => {
        const acct = freshAccount();
        plaintextOutbox(acct, { pending: 1 });
        assert.throws(() => openOutbox(acct, { readonly: true }), { code: "PLAINTEXT" });
        assert.equal(dbFileState(outboxPath(acct)), "plaintext");
        const ro = (openOutbox(acct, { log: quiet }).close(), openOutbox(acct, { readonly: true }));
        assert.equal(ro.stats().pending, 1);
        ro.close();
    });

    it("is listed by account security status and follows a rekey", () => {
        const acct = freshAccount();
        const id = basename(acct);
        const o = openOutbox(acct, { now, log: quiet });
        o.enqueue("k", ev(1));
        o.close();
        const row = () => storesStatus(id).find((f) => f.kind === "webhook-outbox");
        const before = row();
        assert.equal(before.state, "encrypted");
        rekeyAccount(id);
        const after = row();
        assert.equal(after.state, "encrypted");
        assert.equal(after.currentKey, true);
        assert.notEqual(after.keyId, before.keyId);
        const again = openOutbox(acct, { readonly: true });
        assert.equal(again.stats().pending, 1);
        again.close();
    });
});
