/**
 * Messages older than the ones this device holds: what Zalo asks for when a person scrolls up past them in a group or
 * in My Documents (src/zalo/custom/group-history.js getOlderGroupMessages), and zalo_get_history `before` doing the
 * same: one page, stored, read back from the cache. In a 1-1 conversation nothing is asked.
 *
 * Through a real session on the fake transport, so each assertion is on the request that goes out.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createStageLock } from "../../src/core/daemon-channel.js";
import { getMessages, getOldestCachedMsgId, initDb, raiseDeleteMarker } from "../../src/core/db.js";
import { OLDER_END_MS, fetchOlder, mayHaveOlder } from "../../src/core/history-fetch.js";
import { storeHistoryMessage } from "../../src/core/live-store.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { getOlderGroupMessages } from "../../src/zalo/custom/group-history.js";
import { FAKE, installFakeZalo, loginFake } from "./fake-zalo-session.js";

const MEMBER = "2000000000000000002";
const PEER = "3000000000000000101";
const T0 = 1790000000000;

/** msgIds counting down from 8300000000999, i.e. newest first; the time follows the id. */
const msgIdAt = (i) => String(8300000000999 - i);
const tsAt = (i) => T0 + (999 - i) * 1000;
const row = (i, idTo) => ({
    msgId: msgIdAt(i),
    cliMsgId: String(tsAt(i)),
    msgType: "webchat",
    uidFrom: MEMBER,
    idTo,
    dName: "Member",
    ts: String(tsAt(i)),
    content: `text ${i}`,
});
const rows = (from, count, idTo) => Array.from({ length: count }, (_, i) => row(from + i, idTo));
const page = (groupMsgs, extra = {}) =>
    JSON.stringify({ error: 0, lastMsgId: "0", hasMore: 0, isOld: 0, groupMsgs, ...extra });

describe("messages older than the cached ones", () => {
    let fake;
    let api;
    let db;
    let seq = 0;
    let GID;

    before(async () => {
        assertSandboxed(CONFIG_DIR);
        process.env.ZALO_JSON_MODE = "1";
        fake = installFakeZalo();
        api = await loginFake();
    });
    after(() => fake.uninstall());
    beforeEach(() => {
        fake.requests.length = 0;
        fake.clearRoutes();
        // A group of its own per test: what Zalo said about one conversation is remembered by its id.
        GID = String(7000000000000000001n + BigInt(++seq));
        db = initDb(join(SANDBOX_CONFIG_DIR, `older-${seq}.sqlite`));
    });
    afterEach(() => db.close());

    const storeCalls = () => fake.calls("/api/cm/");
    const cache = (from, count, threadId = GID, type = 1) => {
        for (const data of rows(from, count, threadId)) {
            assert.equal(storeHistoryMessage({ threadId, type, data }).stored, true);
        }
    };
    const tool = (lock) => {
        const handlers = new Map();
        const server = { registerTool: (n, _m, h) => handlers.set(n, h) };
        registerTools(server, api, {}, {}, {}, { get: () => null }, undefined, lock);
        return async (args) => {
            const r = await handlers.get("zalo_get_history")({ threadId: GID, threadType: "group", ...args });
            const text = r.content[0].text;
            return r.isError ? { error: text } : JSON.parse(text);
        };
    };
    const ids = (r) => r.messages.map((m) => m.msgId);

    describe("the request", () => {
        it("one page from the oldest message held, as a scroll up asks", async () => {
            fake.route("/api/cm/getrecentv2", () => page(rows(3, 2, GID), { hasMore: 1, lastMsgId: msgIdAt(4) }));
            const r = await getOlderGroupMessages(api, `g${GID}`, msgIdAt(2), { delayMs: 0 });
            assert.equal(storeCalls().length, 1);
            assert.deepEqual(storeCalls()[0].params, {
                groupId: GID,
                globalMsgId: msgIdAt(2),
                count: 50,
                msgIds: [],
                imei: FAKE.imei,
                src: 3,
            });
            assert.deepEqual(
                r.groupMsgs.map((m) => m.data.msgId),
                [3, 4].map(msgIdAt),
            );
            assert.equal(r.more, 1);
        });

        it("an empty page that says more follows is asked again once, from where it points", async () => {
            fake.route("/api/cm/getrecentv2", (req) =>
                page([], { hasMore: 1, lastMsgId: String(BigInt(req.params.globalMsgId) - 50n) }),
            );
            const r = await getOlderGroupMessages(api, GID, msgIdAt(0), { delayMs: 0 });
            assert.deepEqual(
                storeCalls().map((c) => [c.params.globalMsgId, c.params.src]),
                [
                    [msgIdAt(0), 3],
                    [msgIdAt(50), 2],
                ],
            );
            assert.deepEqual([r.groupMsgs.length, r.more, r.cursor], [0, 1, msgIdAt(100)]);
        });

        it("goes over to the store of older messages when an answer says so", async () => {
            fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isOld: 1 }));
            fake.route("/api/cm/getoldv2", () => page(rows(1, 1, GID), { isOld: 1 }));
            const r = await getOlderGroupMessages(api, GID, msgIdAt(0), { delayMs: 0 });
            assert.deepEqual(
                storeCalls().map((c) => c.path),
                ["/api/cm/getrecentv2", "/api/cm/getoldv2"],
            );
            assert.deepEqual([r.groupMsgs.length, r.old, r.more], [1, true, 0]);
        });

        it("stops on a withheld page, on an empty page that names no older place, and on an error", async () => {
            fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isFiltered: 1 }));
            const held = await getOlderGroupMessages(api, GID, msgIdAt(0), { delayMs: 0 });
            assert.deepEqual([held.filtered, held.more], [true, 0]);
            fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1 }));
            assert.equal((await getOlderGroupMessages(api, GID, msgIdAt(0), { delayMs: 0 })).more, 0);
            assert.equal(storeCalls().length, 2);
            fake.route("/api/cm/getrecentv2", () => page([], { error: 7 }));
            await assert.rejects(getOlderGroupMessages(api, GID, msgIdAt(0), { delayMs: 0 }), /answered error 7/);
            await assert.rejects(getOlderGroupMessages(api, GID, "not-an-id"), /Not a msgId/);
        });
    });

    describe("fetchOlder", () => {
        it("starts each page from the oldest message now cached", async () => {
            cache(0, 1);
            fake.route("/api/cm/getrecentv2", (req) => {
                const from = 8300000000999 - Number(req.params.globalMsgId) + 1;
                return page(rows(from, 2, GID), { hasMore: from < 4 ? 1 : 0 });
            });
            assert.deepEqual(await fetchOlder(api, GID, 1), { asked: true, added: 2, hasMore: true, end: null });
            await fetchOlder(api, GID, 1);
            assert.deepEqual(
                storeCalls().map((c) => c.params.globalMsgId),
                [0, 2].map(msgIdAt),
            );
            assert.equal(getOldestCachedMsgId(GID), msgIdAt(4));
        });

        it("goes on from where an empty answer pointed", async () => {
            cache(0, 1);
            fake.route("/api/cm/getrecentv2", (req) =>
                page([], { hasMore: 1, lastMsgId: String(BigInt(req.params.globalMsgId) - 50n) }),
            );
            assert.equal((await fetchOlder(api, GID, 1)).hasMore, true);
            await fetchOlder(api, GID, 1);
            assert.deepEqual(
                storeCalls().map((c) => c.params.globalMsgId),
                [0, 50, 100, 150].map(msgIdAt),
            );
        });

        it("remembers for a while that nothing older follows", async () => {
            cache(0, 1);
            const now = Date.now();
            assert.equal(mayHaveOlder(api, GID, 1, { now }), true);
            fake.route("/api/cm/getrecentv2", () => page([]));
            assert.deepEqual(await fetchOlder(api, GID, 1, { now }), {
                asked: true,
                added: 0,
                hasMore: false,
                end: "none",
            });
            assert.equal(mayHaveOlder(api, GID, 1, { now }), false);
            assert.equal((await fetchOlder(api, GID, 1, { now: now + 1000 })).asked, false);
            assert.equal(storeCalls().length, 1);
            await fetchOlder(api, GID, 1, { now: now + OLDER_END_MS + 1 });
            assert.equal(storeCalls().length, 2);
        });

        it("does not bring back what was deleted here, and stops there", async () => {
            cache(0, 1);
            raiseDeleteMarker(GID, tsAt(1));
            fake.route("/api/cm/getrecentv2", () => page(rows(1, 2, GID), { hasMore: 1, lastMsgId: msgIdAt(2) }));
            assert.equal((await fetchOlder(api, GID, 1)).end, "kept-out");
            assert.equal(getMessages(GID, -1).length, 1);
        });
    });

    describe("zalo_get_history", () => {
        it("`before` past the oldest cached message brings one older page and stores it", async () => {
            cache(0, 3);
            fake.route("/api/cm/getrecentv2", () => page(rows(3, 2, GID), { hasMore: 1, lastMsgId: msgIdAt(4) }));
            const read = tool();
            const first = await read({ limit: 3 });
            assert.equal(storeCalls().length, 0, "the newest page is the cache's");
            const r = await read({ limit: 10, before: first.cursor });
            // Before: the group's NEWEST pages were asked for (globalMsgId 2^63, src 1) and nothing was stored.
            assert.deepEqual([storeCalls()[0].params.globalMsgId, storeCalls()[0].params.src], [msgIdAt(2), 3]);
            assert.deepEqual(ids(r), [4, 3].map(msgIdAt));
            assert.deepEqual([r.source, r.hasMore, r.cursor, r.note], ["cache", true, tsAt(4), undefined]);
            assert.equal(getMessages(GID, -1).length, 5);
        });

        it("fills a page the cache can only give in part", async () => {
            cache(0, 3);
            fake.route("/api/cm/getrecentv2", () => page(rows(3, 5, GID), { hasMore: 1 }));
            const r = await tool()({ limit: 4, before: tsAt(0) });
            assert.deepEqual(ids(r), [4, 3, 2, 1].map(msgIdAt));
            assert.equal(r.hasMore, true);
        });

        it("asks nothing while the cache fills the page", async () => {
            cache(0, 5);
            const r = await tool()({ limit: 2, before: tsAt(0) });
            assert.deepEqual([r.count, r.hasMore, storeCalls().length], [2, true, 0]);
        });

        it("says when Zalo has none, and does not ask again at once", async () => {
            cache(0, 2);
            fake.route("/api/cm/getrecentv2", () => page([]));
            const read = tool();
            assert.equal(
                (await read({ limit: 2 })).olderOnZalo,
                undefined,
                "the page is full: the cache may hold more",
            );
            assert.equal((await read({})).olderOnZalo, true);
            for (let i = 0; i < 2; i++) {
                const r = await read({ limit: 10, before: tsAt(1) });
                assert.deepEqual([r.count, r.hasMore], [0, false]);
                assert.match(r.note, /Zalo has no older messages/);
            }
            assert.equal(storeCalls().length, 1);
            assert.equal((await read({})).olderOnZalo, undefined);
        });

        it("says when Zalo withholds what is older than this login", async () => {
            cache(0, 2);
            fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isFiltered: 1 }));
            const r = await tool()({ limit: 10, before: tsAt(1) });
            assert.deepEqual([r.count, r.hasMore, r.filtered], [0, false, true]);
            assert.match(r.note, /only since this login/);
        });

        it("a refusal or a running sync: the cached part with a note, or an error when there is none", async () => {
            cache(0, 2);
            fake.route("/api/cm/getrecentv2", () => page([], { error: 7 }));
            const part = await tool()({ limit: 10, before: tsAt(0) });
            assert.deepEqual([part.count, part.hasMore], [1, true]);
            assert.match(part.note, /could not be read from Zalo.*error 7/);
            assert.match((await tool()({ limit: 10, before: tsAt(1) })).error, /error 7/);
            const asked = storeCalls().length;
            const lock = createStageLock();
            const release = lock.tryAcquire("history");
            const busy = await tool(lock)({ limit: 10, before: tsAt(0) });
            assert.match(busy.note, /stage is running/);
            assert.equal(storeCalls().length, asked);
            release();
        });

        it("asks nothing for a 1-1 conversation: Zalo keeps no history of it", async () => {
            cache(0, 2, PEER, 0);
            const read = tool();
            const r = await read({ threadId: PEER, threadType: "dm", limit: 10, before: tsAt(1) });
            assert.equal(r.count, 0);
            assert.match(r.note, /Nothing older of this conversation is cached, and Zalo keeps no server history/);
            assert.equal((await read({ threadId: PEER, threadType: "dm" })).olderOnZalo, undefined);
            assert.equal(storeCalls().length, 0);
        });

        it("My Documents is read the same way", async () => {
            const own = String(api.getContext().loginInfo.send2me_id);
            cache(0, 1, own, 0);
            fake.route("/api/cm/getrecentv2", () => page(rows(1, 1, own)));
            const r = await tool()({ threadId: own, threadType: "dm", limit: 10, before: tsAt(0) });
            assert.equal(storeCalls()[0].params.isOA, 1);
            assert.deepEqual(ids(r), [msgIdAt(1)]);
        });
    });
});
