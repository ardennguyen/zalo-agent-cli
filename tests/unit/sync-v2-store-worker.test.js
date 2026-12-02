/**
 * The restore's store worker (src/core/sync-v2/store-worker.js): it stores exactly what the main thread stored, a
 * cancel stops it at once, and a worker that dies fails the restore with a clear error while the process (a daemon)
 * goes on. Against the fake phone (tests/helpers/fake-zalo/phone.js); every id is made up.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { getMessageById, getSyncRanges, getThreadType } from "../../src/core/db.js";
import { storeLiveMessage } from "../../src/core/live-store.js";
import { SyncV2 } from "../../src/core/sync-v2/index.js";
import { FAKE, installQueuePulls, startFakeZalo } from "../helpers/fake-zalo/index.js";
import { fakeCodecs, installFakePhone } from "../helpers/fake-zalo/phone.js";

const T = Date.UTC(2026, 9, 1);
const FAKE_CODECS = new URL("../helpers/fake-zalo/codecs.js", import.meta.url);
const FAKE_WORKER = new URL("../helpers/fake-zalo/decode-worker.js", import.meta.url);

/** Groups and DMs, a group event, two senders, more conversations than the recent round asks for. */
const conversations = () =>
    Array.from({ length: 14 }, (_, c) => ({
        id: `SW${c}`,
        kind: c % 2 ? "group" : "oneone",
        lastTs: T + c * 10_000,
        messages: Array.from({ length: 40 }, (_, i) => ({
            id: String(30_000_000 + c * 100 + i),
            text: `message ${i} of ${c}`,
            ts: T + c * 10_000 + i,
            senderId: i % 3 ? "S1" : "S2",
        })),
    }));

const ALL_IDS = conversations().flatMap((c) => c.messages.map((m) => m.id));

describe("the restore's store worker", () => {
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

    async function run(phoneOpts, restoreOpts) {
        zalo = await startFakeZalo();
        installQueuePulls(zalo.sock);
        const phone = installFakePhone(zalo, { conversations: conversations(), ...phoneOpts });
        zalo.http.route("/api/gid/decrypt", () => ({}));
        api = await zalo.login();
        const sync = new SyncV2(api, `${FAKE.ownId}${++n}-sw`);
        const connected = once(api.listener, "connected");
        api.listener.start();
        await connected;
        const events = [];
        let result = null;
        let error = null;
        const started = Date.now();
        try {
            result = await sync.restore({
                codecs: fakeCodecs(),
                keepAlive: false,
                settleMs: 0,
                pollMs: 10,
                waitMs: 30_000,
                shardSize: 3,
                recentConversations: 4,
                recentMessages: 10,
                ...restoreOpts,
                onStatus: (e) => {
                    events.push(e);
                    restoreOpts.onStatus?.(e);
                },
            });
        } catch (e) {
            error = e;
        }
        return { result, error, events, phone, ms: Date.now() - started };
    }

    /** What the cache holds for every message of the scenario, as compared between two runs. */
    const snapshot = () =>
        ALL_IDS.map((id) => {
            const r = getMessageById(id);
            return r && [r.msgId, r.threadId, r.senderId, r.text, r.type, r.timestamp, getThreadType(r.threadId)];
        });

    it("stores exactly what the main thread stores, with the same counts and settled ranges", async () => {
        const inline = await run({}, { storeWorker: false });
        assert.equal(inline.error, null);
        const inlineRows = snapshot();
        const inlineRanges = getSyncRanges().map((r) => [r.partition, r.status]);
        await afterEachRun();

        const worker = await run({}, { storeWorker: { codecs: FAKE_CODECS }, decodeWorker: { url: FAKE_WORKER } });
        assert.equal(worker.error, null);
        assert.equal(worker.result.store.where, "worker");
        assert.equal(inline.result.store.where, "inline");
        assert.equal(worker.result.reason, "complete");
        assert.equal(worker.result.messagesSaved, ALL_IDS.length, "the recent round's messages are counted once");
        for (const k of ["messagesSaved", "conversations", "threadsMapped", "threadsUnmapped", "rowErrors"]) {
            assert.deepEqual(worker.result[k], inline.result[k], k);
        }
        assert.deepEqual(worker.result.typeCounts, inline.result.typeCounts);
        assert.ok(inlineRows.every(Boolean), "the main thread stored every message");
        assert.deepEqual(snapshot(), inlineRows, "the worker stored the same rows");
        assert.deepEqual(
            getSyncRanges().map((r) => [r.partition, r.status]),
            inlineRanges,
        );
        // The same requests and releases went to the phone.
        assert.deepEqual(
            worker.phone.requests.map((r) => [r.type, r.priority, r.queries.length]),
            inline.phone.requests.map((r) => [r.type, r.priority, r.queries.length]),
        );
        assert.deepEqual(
            worker.phone.releases.map((r) => r.reason),
            inline.phone.releases.map((r) => r.reason),
        );
        // The watchdog's figure is in the result and in the progress events.
        assert.equal(typeof worker.result.eventLoop.maxMs, "number");
        assert.ok(worker.events.some((e) => e.phase === "progress" && typeof e.eventLoop?.maxMs === "number"));
    });

    async function afterEachRun() {
        if (api?.listener?.ws) {
            api.listener.on("error", () => {});
            api.listener.stop();
        }
        if (zalo) await zalo.stop();
        zalo = api = null;
    }

    it("a cancel stops the worker at once: the run ends cancelled and every session is released", async () => {
        const ctl = new AbortController();
        const { result, error, phone, ms } = await run(
            // The first session is served at once, the others only after a long while.
            { serveDelayMs: (r) => (r.type === "message" && r.ussidx > 1 ? 20_000 : 0) },
            {
                storeWorker: { codecs: FAKE_CODECS },
                recentConversations: 0,
                signal: ctl.signal,
                onStatus: (e) => {
                    if (e.phase === "progress") ctl.abort();
                },
            },
        );
        assert.equal(error, null);
        assert.equal(result.reason, "cancelled");
        assert.ok(ms < 10_000, `the cancel took ${ms} ms`);
        assert.equal(phone.releases.length, phone.requests.length, "every session is released");
        assert.ok(
            phone.releases.some((r) => r.reason === 0),
            "the sessions still waited for are released cancelled",
        );
    });

    it("a worker that dies fails the restore with a clear error, releases the sessions, and the process goes on", async () => {
        const { result, error, phone } = await run(
            {},
            { storeWorker: { codecs: FAKE_CODECS, data: { exitOnMessage: true } } },
        );
        assert.equal(result, null);
        assert.match(String(error?.message), /store worker stopped \(exit 7\)/);
        assert.equal(phone.releases.length, phone.requests.length, "every session is released");
        // This thread and its database are fine: a live message is stored and read back at once.
        const r = storeLiveMessage({
            threadId: "1000000000000000777",
            type: 0,
            isSelf: false,
            data: {
                msgId: "39000001",
                uidFrom: "1000000000000000777",
                content: "still here",
                ts: T,
                msgType: "webchat",
            },
        });
        assert.equal(r.stored, true);
        assert.equal(getMessageById("39000001")?.text, "still here");
    });
});
