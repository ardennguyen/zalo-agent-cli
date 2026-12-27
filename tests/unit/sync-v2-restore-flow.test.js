/**
 * The whole restore (`SyncV2.restore()`), from the first request to the last released session, against the fake
 * phone: acks, release reasons, counters, leftovers, downloads, a decline. The decryption is a stand-in (see
 * tests/helpers/fake-zalo/phone.js); everything else is the real code on the real listener and a real
 * zalo.db.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    countSyncRanges,
    getMessageById,
    getSyncRanges,
    getSyncState,
    initDb,
    markSyncRangesPending,
    setSyncRangeStatus,
} from "../../src/core/db.js";
import { STORE_SLICE, SyncV2 } from "../../src/core/sync-v2/index.js";
import { lastRun } from "../../src/core/sync-v2/progress.js";
import { isSealed, readSealedJson, scopeOfDir } from "../../src/core/keystore/index.js";
import { FAKE, installQueuePulls, startFakeZalo } from "../helpers/fake-zalo/index.js";
import { fakeCodecs, installFakePhone } from "../helpers/fake-zalo/phone.js";

const T = Date.UTC(2026, 9, 1);
const CONVS = [
    {
        id: "CONVA",
        kind: "oneone",
        lastTs: T + 2000,
        messages: [
            { id: "1001", text: "hello a1", ts: T + 1000 },
            { id: "1002", text: "hello a2", ts: T + 2000 },
        ],
    },
    { id: "CONVB", kind: "group", lastTs: T + 3000, messages: [{ id: "2001", text: "hello b1", ts: T + 3000 }] },
];

describe("a restore against the fake phone", () => {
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

    /** Connect, run the restore, and report everything that happened. */
    async function run(phoneOpts = {}, { before: prepare, account, ...restoreOpts } = {}) {
        zalo = await startFakeZalo();
        installQueuePulls(zalo.sock);
        const phone = installFakePhone(zalo, { conversations: CONVS, ...phoneOpts });
        api = await zalo.login();
        // A fresh account directory (and so a fresh zalo.db and session file) for every test.
        const sync = new SyncV2(api, account ?? `${FAKE.ownId}${++n}`);
        prepare?.(sync);
        const connected = once(api.listener, "connected");
        api.listener.start();
        await connected;
        const events = [];
        let result = null;
        let error = null;
        try {
            result = await sync.restore({
                codecs: fakeCodecs(),
                keepAlive: false,
                settleMs: 0,
                pollMs: 20,
                waitMs: 30_000,
                onStatus: (e) => events.push(e),
                ...restoreOpts,
            });
        } catch (e) {
            error = e;
        }
        return {
            result,
            error,
            events,
            phone,
            sync,
            sessionsFile: join(sync.accountDir, "sync", "open-sessions.json"),
        };
    }

    it("asks nothing of the phone when the server has turned the phone-backed sync off for the account", async () => {
        const { error, phone, result } = await run(
            {},
            {
                before: (sync) => {
                    const ctx = sync.api.getContext();
                    ctx.settings = {
                        ...(ctx.settings ?? {}),
                        features: { ...(ctx.settings?.features ?? {}), sync_2_web: { enable: false } },
                    };
                },
            },
        );
        assert.equal(result, null);
        assert.match(error?.message ?? "", /turned the phone-backed sync off/);
        assert.equal(phone.requests.length, 0, "no 590 was sent");
    });

    it("fetches the batches in the account's own identity: its User-Agent and the expected Referer, no cookie", async () => {
        const { error, phone } = await run();
        assert.equal(error, null);
        assert.ok(phone.downloadHeaders.length > 0, "the phone served at least one batch");
        const ua = api.getContext().userAgent;
        assert.ok(ua, "the fake account has a User-Agent");
        for (const h of phone.downloadHeaders) {
            const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
            assert.equal(lower["user-agent"], ua);
            assert.equal(lower.referer, "https://chat.zalo.me/");
            assert.equal(lower.cookie, undefined, "the batch host is never given the session");
        }
    });

    it("restores every conversation, with one ack-paced request per session and a release for each", async () => {
        const { result, error, phone, sessionsFile } = await run();
        assert.equal(error, null);
        assert.equal(result.reason, "complete");
        assert.equal(result.conversations, 2);
        assert.equal(result.messagesSaved, 3);
        for (const id of ["1001", "1002", "2001"]) assert.ok(getMessageById(id), `message ${id} was stored`);

        assert.deepEqual(
            phone.requests.map((r) => [r.type, r.priority, r.ussidx]),
            [
                ["conversation", 0, 0],
                ["message", 2, 1],
            ],
            "the conversation round, then one shard; ussidx counts the run's sessions from 0",
        );
        const ids = phone.requests.map((r) => r.reqId);
        assert.equal(new Set(ids).size, ids.length, "every request has its own reqId");
        assert.ok(ids.every((id) => /^req_\d+$/.test(id)));

        assert.deepEqual(
            phone.releases.map((r) => r.reason),
            [1, 1],
            "both sessions are released as finished",
        );
        assert.deepEqual(
            new Set(phone.releases.map((r) => r.syncId)),
            new Set(phone.requests.map((r) => r.syncId)),
            "every session that was requested was released, once",
        );
        // The file is sealed under the account's data key (src/core/keystore/): read it back through the key layer.
        assert.ok(isSealed(readFileSync(sessionsFile)), "the phone's session ids are never written in the clear");
        const left = readSealedJson(sessionsFile, scopeOfDir(dirname(dirname(sessionsFile))), {
            kind: "transfer-sync-sessions",
        });
        assert.equal(left.length, 0, "no session is left written down");
    });

    it("a row that cannot be written is counted and named, its conversation is not settled, and the run is not complete", async () => {
        // A full disk or a locked file used to vanish into an empty catch: the row was missing, the conversation was
        // marked restored, and the run said "complete".
        const { result, error } = await run(
            {},
            {
                before: (sync) => {
                    const db = initDb(join(sync.accountDir, "zalo.db"));
                    db.exec(
                        "CREATE TRIGGER fail_one BEFORE INSERT ON messages WHEN NEW.msgId = '1002' " +
                            "BEGIN SELECT RAISE(ABORT, 'disk is full'); END",
                    );
                },
            },
        );
        assert.equal(error, null);
        assert.equal(result.reason, "partial");
        // The unsettled range is asked for once more in the same run (Y2b) and fails the same way.
        assert.ok(result.rowErrors >= 1, "the failures are counted");
        assert.match(result.firstRowError, /disk is full/);
        assert.ok(result.messagesSaved >= 2, "the other rows were still written");
        assert.ok(getMessageById("1001"));
        assert.ok(!getMessageById("1002"));
        const failed = getSyncRanges("failed");
        assert.deepEqual(
            failed.map((r) => [r.partition, r.reason]),
            [["oneone/CONVA", "write-error"]],
            "only the conversation with the hole is left unsettled",
        );
        assert.deepEqual(
            getSyncRanges("done").map((r) => r.partition),
            ["group/CONVB"],
        );
    });

    it("keeps the conversation session open with the others, and releases them all together at the end", async () => {
        const { phone } = await run();
        assert.deepEqual(
            phone.order.map((o) => o.cmd),
            [590, 590, 591, 591],
            "590 conversation, 590 messages, then a 591 for each",
        );
    });

    it("sends each request only after the one before it was acknowledged", async () => {
        const { phone } = await run({ ackDelayMs: 150 }, { shardSize: 1 });
        const messages = phone.asked("message");
        assert.equal(messages.length, 2, "one shard per conversation");
        assert.ok(
            messages[1].receivedAt - messages[0].receivedAt >= 120,
            `the second request came ${messages[1].receivedAt - messages[0].receivedAt} ms after the first, which took 150 ms to answer`,
        );
    });

    it("records success when the window was settled", async () => {
        await run();
        assert.ok(getSyncState("lastSyncOkAt"));
    });

    it("tells where it is as data, from the prompt to the end, paused while the phone is idle", async () => {
        const { events } = await run({ pauseFirst: true });
        const seen = events.filter((e) => e.phase === "state").map((e) => e.progress);
        const phases = seen.map((p) => p.phase).filter((p, i, all) => p !== all[i - 1]);
        assert.deepEqual(phases, ["waiting-for-phone", "preparing", "running", "paused", "running", "done"]);
        const last = seen.at(-1);
        assert.ok(last.askedAt > 0 && last.confirmedAt > 0);
        assert.deepEqual([last.percent, last.done, last.total, last.complete], [100, 2, 2, true]);
        const percents = seen.map((p) => p.percent).filter((p) => p !== null);
        assert.deepEqual(
            percents,
            [...percents].sort((a, b) => a - b),
        );
        assert.equal(lastRun().state, "ended");
        assert.equal(lastRun().unfinished, false);
        assert.ok(getSyncState("fullSyncOkAt"), "everything was asked for, once");
    });

    it("a phone that says no ends the run with its own reason, releases as failed, and records nothing", async () => {
        const { error, phone, events } = await run({ outcome: "decline" });
        const end = events.filter((e) => e.progress).at(-1).progress;
        assert.deepEqual([end.phase, end.code, end.percent], ["failed", "PHONE_REJECTED", null]);
        assert.ok(error);
        assert.equal(error.reason, "phone-rejected");
        assert.deepEqual(
            phone.releases.map((r) => r.reason),
            [2],
        );
        assert.equal(getSyncState("lastSyncOkAt"), null);
    });

    describe("batches that arrive but do not decode", () => {
        /** Codecs whose protobuf classes throw on every chunk, as a build calling a reader method the runtime lacks. */
        const undecodable = (which) => {
            const codecs = fakeCodecs();
            const broken = {
                SyncChunk: {
                    deserializeBinary: () => {
                        throw new TypeError("reader.readSomethingNew is not a function");
                    },
                },
            };
            for (const k of which) codecs[k] = broken;
            codecs.buildId = "fakebuild01";
            return codecs;
        };

        it("a conversation list none of whose chunks decode fails the run as decode-failed, never empty-window", async () => {
            const { result, error, phone } = await run({}, { codecs: undecodable(["C", "M"]) });
            assert.equal(result, null, "no result: the run failed");
            assert.ok(error);
            assert.equal(error.reason, "decode-failed");
            assert.match(error.message, /could not be decoded/);
            assert.match(error.message, /readSomethingNew is not a function/);
            assert.match(error.message, /fakebuild01/);
            assert.equal(error.decode.failed, error.decode.chunks);
            assert.ok(error.decode.chunks > 0);
            assert.equal(getSyncState("lastSyncOkAt"), null, "the window is not recorded as settled");
            assert.equal(phone.asked("message").length, 0, "no message round was asked for");
        });

        it("message batches none of whose chunks decode fail the run and settle no conversation", async () => {
            const { result, error } = await run({}, { codecs: undecodable(["M"]) });
            assert.equal(result, null);
            assert.ok(error);
            assert.equal(error.reason, "decode-failed");
            assert.match(error.message, /could not be decoded/);
            assert.equal(getSyncState("lastSyncOkAt"), null);
            const ranges = getSyncRanges();
            assert.ok(ranges.length > 0);
            assert.ok(
                ranges.every((r) => r.status !== "done"),
                "every conversation is asked for again next run",
            );
            assert.ok(ranges.some((r) => r.status === "failed" && r.reason === "decode-failed"));
        });

        it("stops, without asking the phone again, when no conversation's first block can be decrypted", async () => {
            const codecs = fakeCodecs();
            const { decryptMetadata } = codecs.zproto;
            let n = 0;
            codecs.zproto = {
                ...codecs.zproto,
                decryptMetadata: (...args) => {
                    // The conversation list still opens; no message session does.
                    if (++n === 1) return decryptMetadata(...args);
                    throw Object.assign(new Error("bad metadata"), { code: "UnexpectedSenderIdentity" });
                },
            };
            const many = Array.from({ length: 6 }, (_, i) => ({
                ...CONVS[0],
                id: `CONVSEALED${i}`,
            }));
            const { result, error, phone } = await run(
                { conversations: many },
                { codecs, shardSize: 1, waveSize: 1, concurrency: 1, recentConversations: 0 },
            );
            assert.equal(result, null);
            assert.equal(error?.reason, "decode-failed", String(error?.message));
            assert.match(error.message, /first block of every conversation/);
            assert.match(error.message, /messages already saved stay/);
            assert.match(error.message, /update zalo-agent-cli/);
            assert.match(error.message, /UnexpectedSenderIdentity/);
            assert.ok(phone.asked("message").length <= 3, "stopped after two sessions, and none was asked for again");
        });

        it("one bad chunk among good ones is skipped, counted, and the run still completes", async () => {
            const codecs = fakeCodecs();
            const good = codecs.M.SyncChunk.deserializeBinary;
            let n = 0;
            const flaky = {
                SyncChunk: {
                    deserializeBinary: (buf) => {
                        // The first message chunk fails; every later one decodes.
                        if (++n === 1) throw new Error("one bad frame");
                        return good(buf);
                    },
                },
            };
            const { result, error } = await run({}, { codecs: { ...codecs, M: flaky } });
            assert.equal(error, null);
            assert.equal(result.decode.failed, 1);
            assert.ok(result.decode.chunks > 1);
            assert.equal(result.decode.failedSessions, 0);
        });
    });

    describe("open sessions", () => {
        const many = Array.from({ length: 8 }, (_, i) => ({
            id: `CONV${i}`,
            kind: "oneone",
            lastTs: T + 1000 + i,
            messages: [{ id: `${3000 + i}`, text: `hello ${i}`, ts: T + 1000 + i }],
        }));

        it("are all released together once the run is stored, each exactly once", async () => {
            const { result, error, phone } = await run({ conversations: many }, { shardSize: 1, waveSize: 2 });
            assert.equal(error, null);
            assert.equal(result.reason, "complete");
            assert.equal(result.messagesSaved, 8);
            const firstRelease = phone.order.findIndex((o) => o.cmd === 591);
            assert.ok(
                phone.order.slice(firstRelease).every((o) => o.cmd === 591),
                "no request after the first release",
            );
            assert.equal(phone.releases.length, phone.requests.length, "every session is released");
            assert.equal(new Set(phone.releases.map((r) => r.syncId)).size, phone.requests.length, "each once");
        });

        it("the retry round's sessions are released with the others, at the end", async () => {
            // Every conversation fails its first ask and is served on the retry, one conversation per session.
            const { result, error, phone } = await run(
                { conversations: many, failPartition: (_partition, attempt) => attempt === 1 },
                { shardSize: 1, waveSize: 2 },
            );
            assert.equal(error, null);
            assert.equal(result.messagesSaved, 8, "the retry served what the first ask could not");
            assert.ok(phone.requests.length >= 16, "the retry round did ask again, session by session");
            const firstRelease = phone.order.findIndex((o) => o.cmd === 591);
            assert.equal(firstRelease, phone.requests.length, "every request, then every release");
            assert.equal(new Set(phone.releases.map((r) => r.syncId)).size, phone.requests.length, "each once");
        });

        it("a session that failed is released as failed, and the others as finished", async () => {
            const { phone } = await run(
                { conversations: many, failPartition: (p, attempt) => p.includes("CONV3") && attempt >= 0 },
                { shardSize: 1, waveSize: 2 },
            );
            const firstAsk = phone.requests.find(
                (r) => r.type === "message" && r.queries.some((q) => q.partition.includes("CONV3")),
            );
            for (const r of phone.releases) {
                const failing = phone.requests
                    .find((q) => q.syncId === r.syncId)
                    ?.queries.some((q) => q.partition.includes("CONV3"));
                assert.equal(r.reason, failing ? 2 : 1, `the session ${failing ? "that failed" : "that finished"}`);
            }
            assert.ok(phone.releases.some((r) => r.syncId === firstAsk.syncId));
            assert.equal(new Set(phone.releases.map((r) => r.syncId)).size, phone.requests.length, "each once");
        });
    });

    it("stores a conversation larger than one transaction slice whole", async () => {
        const count = STORE_SLICE * 2 + 37;
        const big = [
            {
                id: "CONVBIG",
                kind: "oneone",
                lastTs: T + count,
                messages: Array.from({ length: count }, (_, i) => ({
                    id: String(500000 + i),
                    text: `m${i}`,
                    ts: T + i + 1,
                })),
            },
        ];
        const { result, error } = await run({ conversations: big });
        assert.equal(error, null);
        assert.equal(result.messagesSaved, count);
        assert.ok(getMessageById(String(500000 + count - 1)), "the last row of the last slice is stored");
    });

    describe("Ctrl+C (an AbortSignal)", () => {
        it("a stop while the phone has not answered ends the run as cancelled, releases the session with reason 0, and records nothing", async () => {
            const ctl = new AbortController();
            const started = Date.now();
            const { result, error, phone } = await run(
                { outcome: "silent" },
                {
                    signal: ctl.signal,
                    waitMs: 600_000,
                    // The phone has seen the request and says "waiting for the tap": that is when Ctrl+C comes.
                    onStatus: (e) => {
                        if (e.phase === "confirm") ctl.abort();
                    },
                },
            );
            assert.equal(error, null, "a stop is not a failure");
            assert.equal(result.reason, "cancelled");
            assert.ok(Date.now() - started < 10_000, "it did not wait out the budget");
            assert.deepEqual(
                phone.releases.map((r) => r.reason),
                [0],
                "the open session is released as cancelled",
            );
            assert.equal(getSyncState("lastSyncOkAt"), null, "a cut-short run settled nothing");
        });

        it("while the phone shows the prompt, when it was asked and when that ends are known", async () => {
            const ctl = new AbortController();
            const seen = [];
            const { result } = await run(
                { outcome: "silent" },
                {
                    signal: ctl.signal,
                    waitMs: 600_000,
                    onStatus: (e) => {
                        if (e.progress) seen.push(e.progress);
                        if (e.progress?.askEndsAt) ctl.abort();
                    },
                },
            );
            const prompt = seen.find((p) => p.askEndsAt);
            assert.equal(prompt.phase, "waiting-for-phone");
            assert.equal(prompt.percent, null);
            assert.ok(prompt.askEndsAt - prompt.askedAt >= 600_000);
            assert.equal(result.reason, "cancelled");
            assert.equal(seen.at(-1).phase, "cancelled");
            assert.equal(lastRun().unfinished, false, "nobody confirmed: nothing was left half done");
        });

        it("the phone is asked again as a new request, not twice within the pause, and never once it answered", async () => {
            const ctl = new AbortController();
            const control = {};
            const answers = [];
            const asks = [];
            const { result, phone } = await run(
                { outcome: "silent" },
                {
                    signal: ctl.signal,
                    control,
                    waitMs: 600_000,
                    onStatus: (e) => {
                        const at = e.progress?.askedAt;
                        if (!at || asks.some((p) => p.askedAt === at)) return;
                        asks.push(e.progress);
                        // After the request is written down: the wait for the phone starts on this turn.
                        setImmediate(() => {
                            answers.push(control.resend?.());
                            if (asks.length === 2) ctl.abort();
                            else answers.push(control.resend?.());
                        });
                    },
                },
            );
            assert.equal(result.reason, "cancelled");
            assert.deepEqual(answers[0], { waiting: true, waitMs: 0 }, "the first time at once");
            assert.ok(answers[1].waitMs > 0, "a second tap asks nothing more");
            assert.ok(answers[2].waitMs > 5000, "then only after the pause");
            assert.equal(phone.requests.length, 2);
            assert.notEqual(phone.requests[0].syncId, phone.requests[1].syncId);
            assert.ok(asks[1].resendAt > asks[1].askedAt);
            assert.equal(phone.releases.length, 2, "both sessions are released at the end");
            assert.equal(control.resend, null, "nothing to ask again once the run is over");
        });

        it("a signal that was already stopped asks for nothing at all", async () => {
            const ctl = new AbortController();
            ctl.abort();
            const { result, error, phone } = await run({}, { signal: ctl.signal });
            assert.equal(error, null);
            assert.equal(result.reason, "cancelled");
            assert.equal(phone.requests.length, 0);
            assert.equal(phone.releases.length, 0);
            assert.equal(getSyncState("lastSyncOkAt"), null);
        });

        it("a stop between shards keeps what already arrived, does not ask for the rest, and records nothing", async () => {
            const ctl = new AbortController();
            const { result, error, phone } = await run(
                {},
                {
                    signal: ctl.signal,
                    shardSize: 1,
                    waveSize: 1,
                    onStatus: (e) => {
                        if (e.phase === "progress") ctl.abort();
                    },
                },
            );
            assert.equal(error, null);
            assert.equal(result.reason, "cancelled");
            assert.equal(phone.asked("message").length, 1, "the second shard was never requested");
            assert.ok(result.messagesSaved > 0, "the first shard's messages are kept");
            assert.deepEqual(
                phone.releases.map((r) => r.reason),
                [1, 1],
                "sessions that had finished were released as finished; none is left open",
            );
            assert.equal(getSyncState("lastSyncOkAt"), null);
        });
    });

    it("releases the sessions an earlier run left open, before it asks for anything", async () => {
        const { phone } = await run(
            {},
            {
                before: (sync) => {
                    const file = join(sync.accountDir, "sync", "open-sessions.json");
                    mkdirSync(dirname(file), { recursive: true });
                    writeFileSync(file, JSON.stringify([{ syncId: "left-over-1", toDevice: 0 }]));
                },
            },
        );
        assert.deepEqual(
            phone.order.slice(0, 2).map((o) => o.cmd),
            [591, 590],
        );
        assert.deepEqual(phone.releases[0], { syncId: "left-over-1", reason: 0, reqId: phone.releases[0].reqId });
    });

    it("stops with Zalo's own words when it refuses the request as unsupported (error 211), without retrying", async () => {
        const { error, phone } = await run({ ackError: () => 211 });
        assert.ok(error);
        assert.equal(error.reason, "client-not-supported");
        assert.match(error.message, /not supported/);
        assert.equal(phone.requests.length, 1, "one request: 211 is not retried");
        assert.deepEqual(
            phone.releases.map((r) => r.reason),
            [2],
            "the session the refused request opened is still released, as failed",
        );
    });

    it("a batch that cannot be downloaded fails its scope instead of vanishing, and a 404 is not retried", async () => {
        let convSync = null;
        const { events, result, phone } = await run({
            downloadStatus: (path, p) => {
                convSync ??= p.requests[0]?.syncId;
                return path.startsWith(`/${convSync}/`) ? null : 404;
            },
        });
        assert.equal(result.messagesSaved, 0);
        assert.ok(
            events.some((e) => e.phase === "warn" && /could not download a batch \(not-found/.test(e.detail)),
            "the failure is said, not swallowed",
        );
        const messageUrls = phone.downloads.filter((p) => !p.startsWith(`/${convSync}/`));
        assert.equal(
            new Set(messageUrls).size,
            messageUrls.length,
            "each batch URL was asked for once: a 404 is final",
        );
    });

    it("a conversation list that cannot be downloaded ends the run: a list with a hole in it is not a list", async () => {
        const { error } = await run({ downloadStatus: () => 404 });
        assert.ok(error);
        assert.equal(error.reason, "download-failed");
        assert.match(error.message, /conversation list could not be downloaded/);
    });

    it("keeps what a partly failed shard did serve, and says how many partitions the phone could not", async () => {
        const { result, events } = await run({ failPartition: (p) => p.endsWith("/CONVB") });
        assert.equal(result.messagesSaved, 2, "CONVA's messages arrived");
        assert.ok(getMessageById("1001"));
        assert.equal(getMessageById("2001"), null);
        assert.ok(events.some((e) => e.phase === "warn" && /could not serve 1 partition/.test(e.detail)));
    });

    it("writes no session file entries when the run needs none (an empty list)", async () => {
        const { result, sessionsFile } = await run({ conversations: [] });
        assert.equal(result.reason, "empty-window");
        assert.ok(
            !existsSync(sessionsFile) ||
                readSealedJson(sessionsFile, scopeOfDir(dirname(dirname(sessionsFile))), {
                    kind: "transfer-sync-sessions",
                }).length === 0,
        );
    });

    describe("what earlier runs settled (Y5)", () => {
        const account = () => `${FAKE.ownId}${++n}`;
        const messageQueries = (phone) => phone.asked("message").flatMap((r) => r.queries);

        it("a second run does not ask again for conversations the first one settled", async () => {
            const who = account();
            const first = await run({}, { account: who });
            await zalo.stop();
            zalo = null;
            const second = await run({}, { account: who });
            assert.equal(second.error, null);
            // A skipped conversation is still listed, so still on the account: the orphan report reads this list,
            // and leaving the skipped ones out reported them as "returned no messages".
            assert.equal(first.result.liveThreadIds.length, CONVS.length);
            assert.deepEqual(
                [...second.result.liveThreadIds].sort(),
                [...first.result.liveThreadIds].sort(),
                "every listed conversation is accounted for, though none was asked for",
            );
            assert.equal(second.result.reason, "complete");
            assert.equal(second.phone.asked("message").length, 0, "no message request: everything was settled");
            assert.equal(second.phone.asked("conversation").length, 1, "the conversation list is still asked for");
            assert.equal(second.result.ranges.skipped, 2);
            assert.ok(second.events.some((e) => /already settled/.test(e.detail ?? "")));
        });

        it("a conversation that moved on is asked for only from where the last run stopped (incremental)", async () => {
            const who = account();
            await run({}, { account: who });
            await zalo.stop();
            zalo = null;
            const moved = CONVS.map((c) => (c.id === "CONVA" ? { ...c, lastTs: T + 9000 } : c));
            const second = await run({ conversations: moved }, { account: who });
            const queries = messageQueries(second.phone);
            assert.deepEqual(
                queries.map((q) => [q.partition, q.from, q.to]),
                [["oneone/CONVA", T + 2000, T + 9000]],
                "only CONVA, and only from the end of what was settled",
            );
            assert.equal(second.result.ranges.incremental, 1);
            assert.equal(
                second.result.liveThreadIds.length,
                CONVS.length,
                "the skipped conversation is accounted for beside the one asked for incrementally",
            );
            const done = Object.fromEntries(getSyncRanges("done").map((r) => [r.partition, r]));
            assert.equal(done["oneone/CONVA"].fromTs, 0, "the covered window still starts where the first run's did");
            assert.equal(done["oneone/CONVA"].toTs, T + 9000);
        });

        it("--full-resync forgets what was settled and asks for everything in full", async () => {
            const who = account();
            await run({}, { account: who });
            await zalo.stop();
            zalo = null;
            const second = await run({}, { account: who, fullResync: true });
            assert.deepEqual(
                messageQueries(second.phone).map((q) => [q.partition, q.from]),
                [
                    ["oneone/CONVA", 0],
                    ["group/CONVB", 0],
                ],
            );
            assert.equal(second.result.ranges.skipped, 0);
        });

        it("asks once more for a conversation the phone could not serve, and keeps what that brings", async () => {
            const { result, phone } = await run({
                failPartition: (p, attempt) => p.endsWith("/CONVB") && attempt === 1,
            });
            assert.equal(result.reason, "complete", "the retry recovered it, so the run settled its window");
            assert.equal(result.messagesSaved, 3);
            assert.ok(getMessageById("2001"), "the message of CONVB arrived on the second ask");
            assert.deepEqual(
                phone.asked("message").map((r) => r.queries.map((q) => q.partition)),
                [["oneone/CONVA", "group/CONVB"], ["group/CONVB"]],
                "one retry, for the failed conversation only",
            );
            assert.equal(result.ranges.retried, 1);
            assert.equal(result.ranges.recovered, 1);
            assert.deepEqual(countSyncRanges(), { pending: 0, failed: 0, done: 2 });
        });

        it("a conversation that fails the retry too stays failed, the run is partial, and no success is recorded", async () => {
            const { result, phone } = await run({ failPartition: (p) => p.endsWith("/CONVB") });
            assert.equal(result.reason, "partial");
            assert.equal(phone.asked("message").length, 2, "the first ask and exactly one retry");
            assert.equal(result.ranges.failed, 1);
            assert.equal(result.ranges.done, 1);
            assert.equal(getSyncState("lastSyncOkAt"), null, "a partial run is not a success");
            const failed = getSyncRanges("failed");
            assert.deepEqual(
                failed.map((r) => r.partition),
                ["group/CONVB"],
            );
            assert.match(failed[0].reason, /^error:/);
        });

        it("the next run asks only for the conversation that failed", async () => {
            const who = account();
            await run({ failPartition: (p) => p.endsWith("/CONVB") }, { account: who });
            await zalo.stop();
            zalo = null;
            const second = await run({}, { account: who });
            assert.equal(second.result.reason, "complete");
            assert.deepEqual(
                messageQueries(second.phone).map((q) => q.partition),
                ["group/CONVB"],
            );
            assert.ok(getMessageById("2001"));
            assert.deepEqual(countSyncRanges(), { pending: 0, failed: 0, done: 2 });
            assert.ok(getSyncState("lastSyncOkAt"), "now the window is settled");
        });

        it("a conversation the phone no longer has (error 502) is dropped, not retried, and is no failure", async () => {
            const { result, phone } = await run({ failPartition: (p) => p.endsWith("/CONVB"), failCode: 502 });
            assert.equal(result.reason, "complete");
            assert.equal(phone.asked("message").length, 1, "no retry: there is nothing to ask for");
            assert.deepEqual(
                getSyncRanges().map((r) => [r.partition, r.status]),
                [["oneone/CONVA", "done"]],
                "its range is gone, not failed",
            );
            assert.equal(result.ranges.gone, 1);
            assert.ok(getSyncState("lastSyncOkAt"), "the window counts as settled");
        });

        it("a batch that cannot be downloaded marks its conversation failed, with the download's reason", async () => {
            let convSync = null;
            await run({
                downloadStatus: (path, p) => {
                    convSync ??= p.requests[0]?.syncId;
                    return path.startsWith("/" + convSync + "/") ? null : 404;
                },
            });
            const failed = getSyncRanges("failed");
            assert.ok(failed.length > 0);
            assert.ok(failed.every((r) => r.reason === "download:not-found"));
        });

        it("resumes a killed run: what it settled is skipped, what it left pending is asked for", async () => {
            const { phone } = await run(
                {},
                {
                    before: (sync) => {
                        initDb(join(sync.accountDir, "zalo.db"));
                        setSyncRangeStatus("oneone/CONVA", "done", { fromTs: 0, toTs: T + 2000 });
                        markSyncRangesPending([{ partition: "group/CONVB", fromTs: 0, toTs: T + 3000 }]);
                    },
                },
            );
            assert.deepEqual(
                messageQueries(phone).map((q) => q.partition),
                ["group/CONVB"],
            );
        });

        it("forgets an unfinished range for a conversation that is gone", async () => {
            await run(
                {},
                {
                    before: (sync) => {
                        initDb(join(sync.accountDir, "zalo.db"));
                        markSyncRangesPending([{ partition: "group/GONE", fromTs: 0, toTs: 5 }]);
                    },
                },
            );
            assert.ok(!getSyncRanges().some((r) => r.partition === "group/GONE"));
        });

        it("a phone that said no leaves no range behind: the run never got as far as asking for any", async () => {
            const { error } = await run({ outcome: "decline" });
            assert.ok(error);
            assert.deepEqual(countSyncRanges(), { pending: 0, failed: 0, done: 0 });
        });
    });
});
