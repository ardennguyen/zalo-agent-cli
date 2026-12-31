/**
 * Batch pull: `limit` and `settleMs` on every way of waiting for messages (the buffer, GET /events/wait,
 * the zalo_wait_for_message tool, `mcp wait` over the daemon channel). Before this a call returned one
 * message, so a bot behind a busy account made one round trip per message.
 *
 * Since 3.0.0 a call with no `limit` returns every message already waiting (it used to return one); `limit` is an
 * opt-in bound with no cap of its own, and `limit` 1 is the single-message reply it always was.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { MessageBuffer } from "../../src/mcp/message-buffer.js";
import { MAX_SETTLE_MS, batchParams, channelWait, waitResult } from "../../src/mcp/wait-result.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { startDaemonChannel, waitViaDaemon } from "../../src/core/daemon-channel.js";
import { noteAliasSnapshot, resetAliasBook } from "../../src/core/contact-names.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

// A real timestamp: the buffer evicts anything older than its max age, and 1970 is older.
const msg = (n, threadId = "t1") => ({ msgId: `m${n}`, threadId, text: `hello ${n}`, timestamp: Date.now() });
const fill = (buf, n, threadId = "t1") => {
    for (let i = 1; i <= n; i++) buf.push(threadId, msg(i, threadId));
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

describe("batchParams", () => {
    it("no limit (or an unusable one) is null, meaning all; a limit has no cap; settleMs is 0..5000 ms", () => {
        assert.deepEqual(batchParams(), { limit: null, settleMs: 0 });
        assert.deepEqual(batchParams({ limit: 25, settleMs: 200 }), { limit: 25, settleMs: 200 });
        assert.deepEqual(
            batchParams({ limit: "30", settleMs: "300" }),
            { limit: 30, settleMs: 300 },
            "query strings are text",
        );
        assert.deepEqual(batchParams({ limit: 5000, settleMs: 999999 }), { limit: 5000, settleMs: MAX_SETTLE_MS });
        assert.deepEqual(batchParams({ limit: 2.9 }), { limit: 2, settleMs: 0 });
        for (const bad of [0, -3, NaN, "many", null, undefined, "", Infinity]) {
            assert.equal(batchParams({ limit: bad }).limit, null, String(bad));
        }
        for (const bad of [0, -1, NaN, "soon", null])
            assert.equal(batchParams({ settleMs: bad }).settleMs, 0, String(bad));
    });
});

describe("waitResult", () => {
    it("a timeout is an empty list with the cursor to carry on from", () => {
        assert.deepEqual(waitResult({ messages: [], cursorWhenEmpty: 7 }), {
            status: "timeout",
            message: null,
            messages: [],
            count: 0,
            hasMore: false,
            cursor: 7,
        });
    });

    it("a batch has the first message as `message` and the LAST cursor as `cursor`", () => {
        const r = waitResult({
            messages: [
                { msgId: "a", _cursor: 4 },
                { msgId: "b", _cursor: 5 },
                { msgId: "c", _cursor: 9 },
            ],
            hasMore: true,
            cursorWhenEmpty: 0,
            decorate: (m) => ({ ...m, threadName: "G" }),
        });
        assert.deepEqual([r.status, r.count, r.cursor, r.hasMore], ["message", 3, 9, true]);
        assert.equal(r.message.msgId, "a");
        assert.deepEqual(
            r.messages.map((m) => m.threadName),
            ["G", "G", "G"],
        );
    });

    it("hasMore is never true on an empty reply", () => {
        assert.equal(waitResult({ messages: [], hasMore: true, cursorWhenEmpty: 0 }).hasMore, false);
    });
});

describe("MessageBuffer.waitForMessages", () => {
    let buf;
    beforeEach(() => {
        buf = new MessageBuffer();
    });

    it("returns buffered messages after `since` up to the limit, in cursor order, across threads, and says more wait", async () => {
        buf.push("a", msg(1, "a"));
        buf.push("b", msg(2, "b"));
        buf.push("a", msg(3, "a"));
        buf.push("b", msg(4, "b"));
        const r = await buf.waitForMessages({ since: 0, limit: 3, timeoutMs: 1000 });
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m2", "m3"],
        );
        assert.equal(r.hasMore, true);
        const rest = await buf.waitForMessages({ since: r.messages[2]._cursor, limit: 3, timeoutMs: 1000 });
        assert.deepEqual(
            rest.messages.map((m) => m.msgId),
            ["m4"],
        );
        assert.equal(rest.hasMore, false);
    });

    it("a thread filter returns only that thread's messages", async () => {
        buf.push("a", msg(1, "a"));
        buf.push("b", msg(2, "b"));
        buf.push("a", msg(3, "a"));
        const r = await buf.waitForMessages({ threadId: "a", since: 0, limit: 10, timeoutMs: 1000 });
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m3"],
        );
    });

    it("limit 1 is exactly what waitForMessage always returned", async () => {
        fill(buf, 3);
        const one = await buf.waitForMessage({ since: 0, timeoutMs: 1000 });
        const batch = await buf.waitForMessages({ since: 0, limit: 1, timeoutMs: 1000 });
        assert.equal(one.msgId, "m1");
        assert.deepEqual(batch.messages, [one]);
        assert.equal(batch.hasMore, true);
    });

    it("with no limit it returns every message already waiting (past the old cap of 100)", async () => {
        fill(buf, 150);
        const r = await buf.waitForMessages({ since: 0, timeoutMs: 1000 });
        // Red if a default batch size comes back: 1 (the old default) or 100 (the old cap).
        assert.equal(r.messages.length, 150);
        assert.equal(r.hasMore, false);
    });

    it("with no `since` it waits for the next message and returns it", async () => {
        fill(buf, 2); // already buffered: not returned without `since`
        const p = buf.waitForMessages({ limit: 5, timeoutMs: 2000 });
        await delay(20);
        buf.push("t1", msg(3));
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m3"],
        );
    });

    it("messages that arrive together with the first come back with it", async () => {
        const p = buf.waitForMessages({ limit: 5, timeoutMs: 2000 });
        await delay(20);
        buf.push("t1", msg(1));
        buf.push("t1", msg(2));
        buf.push("t1", msg(3));
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m2", "m3"],
        );
    });

    it("settleMs gives a burst time to land; without it only what is already there is returned", async () => {
        // limit 3 and a long settle: it returns when the third arrives, however late a loaded machine makes that.
        const settled = buf.waitForMessages({ limit: 3, settleMs: 5000, timeoutMs: 2000 });
        await delay(20);
        buf.push("t1", msg(1));
        await delay(60);
        buf.push("t1", msg(2));
        await delay(60);
        buf.push("t1", msg(3));
        assert.deepEqual(
            (await settled).messages.map((m) => m.msgId),
            ["m1", "m2", "m3"],
        );

        const buf2 = new MessageBuffer();
        const quick = buf2.waitForMessages({ limit: 5, timeoutMs: 2000 });
        await delay(20);
        buf2.push("t1", msg(1));
        await delay(60);
        buf2.push("t1", msg(2));
        assert.deepEqual(
            (await quick).messages.map((m) => m.msgId),
            ["m1"],
        );
    });

    it("a burst that fills the batch ends the settle at once, instead of waiting it out", async () => {
        const p = buf.waitForMessages({ limit: 3, settleMs: 5000, timeoutMs: 2000 });
        await delay(20);
        const t0 = Date.now();
        buf.push("t1", msg(1));
        buf.push("t1", msg(2));
        buf.push("t1", msg(3));
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m2", "m3"],
        );
        assert.ok(Date.now() - t0 < 2000, "the 5 s settle was not waited out");
    });

    it("settleMs also applies to messages already buffered, but not once the limit is reached", async () => {
        fill(buf, 2);
        const t0 = Date.now();
        const p = buf.waitForMessages({ since: 0, limit: 3, settleMs: 5000, timeoutMs: 2000 });
        await delay(60);
        buf.push("t1", msg(3));
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m2", "m3"],
        );
        assert.ok(Date.now() - t0 >= 50, "it waited for the third message instead of returning the two already there");

        const full = new MessageBuffer();
        fill(full, 3);
        const t1 = Date.now();
        const rf = await full.waitForMessages({ since: 0, limit: 3, settleMs: 2000, timeoutMs: 5000 });
        assert.equal(rf.messages.length, 3);
        assert.ok(Date.now() - t1 < 1000, "a full batch does not wait for company");
    });

    it("times out empty, and an abort ends the wait at once", async () => {
        const t = await buf.waitForMessages({ since: 0, limit: 5, timeoutMs: 80 });
        assert.deepEqual(t, { messages: [], hasMore: false });

        const ac = new AbortController();
        const p = buf.waitForMessages({ limit: 5, timeoutMs: 30_000, signal: ac.signal });
        setTimeout(() => ac.abort(), 30);
        const t0 = Date.now();
        assert.deepEqual(await p, { messages: [], hasMore: false });
        assert.ok(Date.now() - t0 < 1000);
        assert.deepEqual(await buf.waitForMessages({ signal: AbortSignal.abort(), timeoutMs: 5000 }), {
            messages: [],
            hasMore: false,
        });
    });

    it("an abort during the settle window still returns what arrived", async () => {
        const ac = new AbortController();
        const p = buf.waitForMessages({ limit: 5, settleMs: 5000, timeoutMs: 2000, signal: ac.signal });
        await delay(20);
        buf.push("t1", msg(1));
        await delay(20);
        const t0 = Date.now();
        ac.abort();
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1"],
        );
        assert.ok(Date.now() - t0 < 1000, "the settle was cut short, not waited out");
    });
});

describe("a wait and the account's hidden chats", () => {
    const deps = (buffer) => ({
        buffer,
        isHidden: (id) => id === "77",
        hiddenEvents: (list) => list.filter((m) => m.threadId !== "77"),
        threadName: () => null,
    });

    it("over the daemon channel: left out, and refused by name", async () => {
        const buffer = {
            readCursor: () => 0,
            waitForMessages: async () => ({
                messages: [
                    { msgId: "1", threadId: "5", text: "a", _cursor: 1 },
                    { msgId: "2", threadId: "77", text: "b", _cursor: 2 },
                ],
                hasMore: false,
            }),
        };
        const r = await channelWait({ timeoutSec: 1 }, undefined, deps(buffer));
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["1"],
        );
        await assert.rejects(channelWait({ threadId: "77" }, undefined, deps(buffer)), /hidden chats/);
        await assert.rejects(channelWait({ threadId: "g077" }, undefined, deps(buffer)), /BAD_ID: threadId/);
        buffer.waitForMessages = async () => ({ messages: [{ threadId: "77", _cursor: 9 }], hasMore: false });
        const none = await channelWait({ since: 3 }, undefined, deps(buffer));
        assert.deepEqual([none.status, none.cursor], ["timeout", 9], "the cursor moves past one left out");
    });

    it("a limited batch that is all left out moves the cursor past itself only", async () => {
        const buffer = new MessageBuffer();
        fill(buffer, 1, "77");
        fill(buffer, 1, "5");
        const first = await channelWait({ since: 0, limit: 1, timeoutSec: 1 }, undefined, deps(buffer));
        assert.equal(first.status, "timeout");
        const next = await channelWait({ since: first.cursor, limit: 1, timeoutSec: 1 }, undefined, deps(buffer));
        assert.deepEqual(
            next.messages.map((m) => m.threadId),
            ["5"],
        );
    });
});

describe("GET /events/wait", () => {
    const servers = [];
    after(() => servers.forEach((s) => s.close()));

    async function start(buffer, more = {}) {
        const deps = { api: {}, buffer, filter: {}, config: {}, nameCache: null, accountDir: ".", ...more };
        const server = createHTTPServer(() => {}, deps, 0, "T0KEN", "127.0.0.1");
        servers.push(server);
        if (!server.listening) await once(server, "listening");
        return `http://127.0.0.1:${server.address().port}`;
    }
    const get = async (base, qs) =>
        (await fetch(`${base}/events/wait?${qs}`, { headers: { Authorization: "Bearer T0KEN" } })).json();

    it("a hidden chat, or what is no id, named as the conversation is refused", async () => {
        const buf = new MessageBuffer();
        fill(buf, 1, "77");
        const base = await start(buf, { isHidden: (id) => id === "77" });
        assert.equal((await get(base, "since=0&timeout=1&threadId=77")).code, "HIDDEN_CHAT");
        assert.equal((await get(base, "since=0&timeout=1&threadId=7%207")).code, "BAD_ID");
        assert.equal((await get(base, "timeout=1&threadId=5")).status, "timeout");
    });

    it("without `limit` the reply holds every message already waiting; `message` is the first", async () => {
        const buf = new MessageBuffer();
        fill(buf, 3);
        const r = await get(await start(buf), "since=0&timeout=2");
        assert.equal(r.status, "message");
        assert.equal(r.message.msgId, "m1");
        assert.equal(r.cursor, r.messages[2]._cursor, "cursor is the last message's, so since=cursor skips none");
        assert.deepEqual([r.count, r.hasMore, r.messages.length], [3, false, 3]);
        const one = await get(await start(buf), "since=0&limit=1&timeout=2");
        assert.deepEqual(
            [one.count, one.hasMore, one.cursor],
            [1, true, one.message._cursor],
            "limit=1 is the old reply",
        );
    });

    it("`limit` returns a batch, `cursor` is the last one, and a drain loop gets everything exactly once", async () => {
        const buf = new MessageBuffer();
        fill(buf, 7);
        const base = await start(buf);
        const seen = [];
        let since = 0;
        let calls = 0;
        for (;;) {
            const r = await get(base, `since=${since}&limit=3&timeout=1`);
            calls++;
            if (r.status !== "message") break;
            seen.push(...r.messages.map((m) => m.msgId));
            since = r.cursor;
            if (!r.hasMore) break;
        }
        assert.deepEqual(seen, ["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
        assert.equal(calls, 3, "seven messages in three calls instead of seven");
    });

    it("an unusable limit is no limit, and an oversized one is just more than is waiting, never an error", async () => {
        const buf = new MessageBuffer();
        fill(buf, 5);
        const base = await start(buf);
        assert.equal((await get(base, "since=0&limit=abc&timeout=1")).count, 5);
        assert.equal((await get(base, "since=0&limit=0&timeout=1")).count, 5);
        assert.equal((await get(base, "since=0&limit=-4&timeout=1")).count, 5);
        assert.equal((await get(base, "since=0&limit=100000&timeout=1")).count, 5);
        assert.equal((await get(base, "since=0&limit=2&timeout=1")).count, 2);
    });

    it("`settle` collects a burst into one reply", async () => {
        const buf = new MessageBuffer();
        const base = await start(buf);
        // limit 2 with a long settle: it returns when the second arrives, however late a loaded machine makes that.
        const p = get(base, "limit=2&settle=5000&timeout=3");
        // Push only once the server is actually waiting: on a loaded machine the request can arrive late,
        // and a message pushed before it is not one it waits for.
        for (let i = 0; i < 400 && buf._waiters.size === 0; i++) await delay(10);
        assert.equal(buf._waiters.size, 1, "the request is waiting");
        buf.push("t1", msg(1));
        await delay(60);
        buf.push("t1", msg(2));
        const r = await p;
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["m1", "m2"],
        );
    });

    it("a timeout is empty and carries the cursor", async () => {
        const buf = new MessageBuffer();
        fill(buf, 2);
        buf.markRead(2);
        const r = await get(await start(buf), "since=2&limit=5&timeout=1");
        assert.deepEqual([r.status, r.message, r.messages, r.count, r.hasMore], ["timeout", null, [], 0, false]);
        assert.equal(r.cursor, 2);
    });
});

describe("zalo_wait_for_message", () => {
    function tool(buffer) {
        const tools = new Map();
        const server = { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) };
        registerTools(
            server,
            {},
            buffer,
            { isWatched: () => true },
            {},
            { ready: true, get: (id) => (id === "t1" ? { name: "Team", type: "group" } : null), search: () => [] },
            undefined,
        );
        return {
            server,
            tools,
            call: async (args) => JSON.parse((await tools.get("zalo_wait_for_message").handler(args)).content[0].text),
        };
    }

    it("returns a batch, each message with its thread name, and the last cursor", async () => {
        const buf = new MessageBuffer();
        fill(buf, 4);
        const { call } = tool(buf);
        const r = await call({ since: 0, timeoutSec: 2, limit: 3 });
        assert.deepEqual([r.status, r.count, r.hasMore], ["message", 3, true]);
        assert.deepEqual(
            r.messages.map((m) => m.threadName),
            ["Team", "Team", "Team"],
        );
        assert.equal(r.cursor, r.messages[2]._cursor);
        assert.equal(r.message.msgId, "m1");
        const rest = await call({ since: r.cursor, timeoutSec: 2, limit: 3 });
        assert.deepEqual([rest.count, rest.hasMore], [1, false]);
    });

    it("a Zalo Bot conversation named without `since`: a message already waiting unread comes back at once", async () => {
        const buf = new MessageBuffer();
        fill(buf, 1, "zb:shop:c1");
        const { call } = tool(buf);
        const r = await call({ threadId: "zb:shop:c1", timeoutSec: 1 });
        assert.deepEqual([r.status, r.count, r.message?.msgId], ["message", 1, "m1"], "it was there before the wait");
        buf.markRead(r.cursor);
        const again = await call({ threadId: "zb:shop:c1", timeoutSec: 1 });
        assert.equal(again.status, "timeout", "once marked read it is not returned again");
        // A personal conversation keeps its rule: without `since` the wait is for the next message.
        fill(buf, 1, "t1");
        assert.equal((await call({ threadId: "t1", timeoutSec: 1 })).status, "timeout");
    });

    it("with no limit it returns every message already waiting", async () => {
        const buf = new MessageBuffer();
        fill(buf, 2);
        const r = await tool(buf).call({ since: 0, timeoutSec: 2 });
        assert.equal(r.count, 2);
        assert.equal(r.message.msgId, "m1");
        assert.equal(r.hasMore, false);
    });

    it("declares limit and settleMs with their bounds, so a client is refused before the server clamps", () => {
        const { tools } = tool(new MessageBuffer());
        const schema = tools.get("zalo_wait_for_message").meta.inputSchema;
        const ok = (args) => schema.safeParse(args).success;
        assert.equal(ok({ limit: 100, settleMs: 5000 }), true);
        assert.equal(ok({ limit: 500 }), true, "an explicit limit has no cap of its own");
        assert.equal(ok({ limit: 0 }), false);
        assert.equal(ok({ limit: 1.5 }), false);
        assert.equal(ok({ settleMs: 5001 }), false);
        assert.equal(ok({ settleMs: -1 }), false);
        assert.deepEqual(
            [schema.parse({}).limit, schema.parse({}).settleMs],
            [undefined, 0],
            "left out, a call returns every message already waiting",
        );
    });
});

describe("mcp wait over the daemon channel", () => {
    let dir;
    const started = [];
    before(() => {
        dir = mkdtempSync(join(tmpdir(), "zalo-batch-chan-"));
    });
    after(() => {
        started.forEach((c) => c.stop());
        rmSync(dir, { recursive: true, force: true });
    });

    it("passes limit and settleMs to the daemon and returns the batch", async () => {
        const seen = [];
        const chan = await startDaemonChannel({
            getApi: () => ({}),
            accountDir: dir,
            onWait: async (params) => {
                seen.push(params);
                return waitResult({
                    messages: [
                        { msgId: "a", _cursor: 1 },
                        { msgId: "b", _cursor: 2 },
                    ],
                    hasMore: true,
                    cursorWhenEmpty: 0,
                });
            },
        });
        started.push(chan);
        const r = await waitViaDaemon(dir, { since: 0, timeoutSec: 2, limit: 10, settleMs: 150 });
        assert.equal(r.ok, true);
        assert.deepEqual([r.count, r.hasMore, r.cursor], [2, true, 2]);
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["a", "b"],
        );
        assert.equal(r.message.msgId, "a");
        assert.deepEqual([seen[0].limit, seen[0].settleMs], [10, 150]);
    });

    it("a daemon older than batching answers with one `message`, which still reads as a batch of one", async () => {
        const old = mkdtempSync(join(tmpdir(), "zalo-batch-old-"));
        const chan = await startDaemonChannel({
            getApi: () => ({}),
            accountDir: old,
            onWait: async () => ({ status: "message", message: { msgId: "x", _cursor: 5 }, cursor: 5 }),
        });
        started.push(chan);
        const r = await waitViaDaemon(old, { since: 0, timeoutSec: 2, limit: 10 });
        assert.deepEqual([r.ok, r.count, r.hasMore], [true, 1, false]);
        assert.deepEqual(
            r.messages.map((m) => m.msgId),
            ["x"],
        );
        rmSync(old, { recursive: true, force: true });
    });
});

describe("a wait names the sender as of now, not as of when the message arrived", () => {
    after(() => resetAliasBook());

    it("an alias set after the message was buffered is the senderName every wait returns", () => {
        resetAliasBook();
        noteAliasSnapshot(new Map([["u-renamed", "Old Alias"]]));
        // As the daemon buffered it: alias-first at the time, the carried name kept as senderZaloName.
        const buffered = {
            _cursor: 7,
            msgId: "m7",
            threadId: "t1",
            senderId: "u-renamed",
            senderName: "Old Alias",
            senderAlias: "Old Alias",
            senderZaloName: "Carried Name",
        };
        // The rename lands in the same catch-up, a moment after the message.
        noteAliasSnapshot(new Map([["u-renamed", "New Alias"]]));
        const r = waitResult({ messages: [buffered], cursorWhenEmpty: 0 });
        assert.equal(r.messages[0].senderName, "New Alias");
        assert.equal(r.messages[0].senderAlias, "New Alias");
        assert.equal(r.messages[0].senderZaloName, "Carried Name", "the carried name is kept");
        assert.equal(r.message.senderName, "New Alias", "the single-message field too");
        // The alias removed: the carried name, not the stale alias.
        noteAliasSnapshot(new Map());
        const r2 = waitResult({ messages: [buffered], cursorWhenEmpty: 0 });
        assert.equal(r2.messages[0].senderName, "Carried Name");
        assert.equal(r2.messages[0].senderAlias, null);
    });

    it("a system event passes as it is", () => {
        const ev = { _cursor: 8, system: true, type: "account_state", text: "x", threadId: null };
        assert.deepEqual(waitResult({ messages: [ev], cursorWhenEmpty: 0 }).messages[0], ev);
    });
});
