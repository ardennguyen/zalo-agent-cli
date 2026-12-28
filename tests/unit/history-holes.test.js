/**
 * Going to an old message of a group and reading on from there (src/core/history-holes.js): the messages around it are
 * stored far from the newest ones, and what may be missing between the two is asked of Zalo when a reader comes there,
 * from either side, instead of being passed over.
 *
 * Through a real session on the fake transport, so each assertion is on the request that goes out.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { getMessages, initDb, purgeMessagesThrough } from "../../src/core/db.js";
import { galleryPage, resetGalleries } from "../../src/core/gallery.js";
import { cachedAround } from "../../src/core/history-fetch.js";
import { holeAbove, holeBelow, holesOf } from "../../src/core/history-holes.js";
import { storeHistoryMessage } from "../../src/core/live-store.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { installFakeZalo, loginFake } from "./fake-zalo-session.js";

const MEMBER = "2000000000000000002";
const PEER = "3000000000000000101";
const T0 = 1790000000000;

/** Message `n` of the conversation, 0 the oldest; the time follows the id. */
const idAt = (n) => String(8300000000000 + n);
const tsAt = (n) => T0 + n * 1000;
const row = (n, idTo) => ({
    msgId: idAt(n),
    cliMsgId: String(tsAt(n)),
    msgType: "webchat",
    uidFrom: MEMBER,
    idTo,
    dName: "Member",
    ts: String(tsAt(n)),
    content: `text ${n}`,
});
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const numbers = (r) => r.messages.map((m) => Number(m.msgId) - 8300000000000);

describe("reading on from an old message", () => {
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
        resetGalleries();
        GID = String(7100000000000000001n + BigInt(++seq));
        db = initDb(join(SANDBOX_CONFIG_DIR, `holes-${seq}.sqlite`));
    });
    afterEach(() => db.close());

    const calls = () => fake.calls("/api/cm/");
    const cache = (from, to, threadId = GID, type = 1) => {
        for (const n of range(from, to)) storeHistoryMessage({ threadId, type, data: row(n, threadId) });
    };
    const page = (list, extra = {}) =>
        JSON.stringify({
            error: 0,
            lastMsgId: "0",
            hasMore: 0,
            isOld: 0,
            groupMsgs: list.map((n) => row(n, GID)),
            ...extra,
        });
    /** Zalo's store of a group with messages 0 to `last`, `size` a page. */
    const zalo = (last, size = 10) => {
        const at = (req) => Number(BigInt(req.params.globalMsgId) - 8300000000000n);
        fake.route("/api/cm/getrecentv2", (req) => {
            const n = Math.min(at(req), last + 1);
            const from = Math.max(0, n - size);
            return page(range(from, n - 1), { hasMore: from > 0 ? 1 : 0, lastMsgId: idAt(from) });
        });
        fake.route("/api/cm/rgetv2", (req) => {
            const n = at(req);
            if (n < 0 || n > last) return page([]);
            const [from, to] = req.params.msgJump ? [n - size / 2, n + size / 2 - 1] : [n + 1, n + size];
            return page(range(Math.max(0, from), Math.min(last, to)), { hasMore: to < last ? 1 : 0 });
        });
    };
    const read = async (args) => {
        const handlers = new Map();
        registerTools({ registerTool: (n, _m, h) => handlers.set(n, h) }, api, {}, {}, {}, { get: () => null });
        const res = await handlers.get("zalo_get_history")({ threadId: GID, threadType: "group", ...args }, {});
        return res.isError ? { error: res.content[0].text } : JSON.parse(res.content[0].text);
    };

    it("`scan` 0 reads what is stored around a message and asks Zalo nothing", async () => {
        cache(0, 30);
        zalo(30);
        const r = await read({ around: idAt(15), limit: 11, scan: 0 });
        assert.deepEqual(numbers(r), range(10, 20));
        assert.deepEqual([r.hasMore, r.hasNewer], [true, true]);
        const none = await read({ around: idAt(99), scan: 0 });
        assert.deepEqual([none.count, none.messages, none.hasMore], [0, [], false]);
        assert.match(none.note, /not cached/);
        assert.equal(calls().length, 0);
    });

    it("one request brings an old message with its neighbors, and marks what may be missing after them", async () => {
        cache(90, 100);
        zalo(100);
        const r = await read({ around: idAt(20) });
        assert.equal(calls().length, 1);
        assert.deepEqual(numbers(r), range(15, 24), "the newest stretch is no neighbor");
        assert.deepEqual([r.hasMore, r.hasNewer, r.olderOnZalo], [false, true, true]);
        assert.deepEqual(
            holesOf(GID).map((h) => [h.from.id, h.to.id]),
            [[idAt(24), idAt(90)]],
        );
    });

    it("says that a message is gone apart from that Zalo could not be asked", async () => {
        cache(90, 100);
        zalo(100);
        assert.match((await read({ around: idAt(500) })).error, /MESSAGE_NOT_FOUND: .*Zalo did not return it/);
        assert.equal(calls().length, 1, "asked once, and no walk through the history");
        fake.route("/api/cm/rgetv2", () => {
            throw new Error("no answer");
        });
        const failed = (await read({ around: idAt(20) })).error;
        assert.match(failed, /no answer/);
        assert.doesNotMatch(failed, /MESSAGE_NOT_FOUND/);
        assert.equal(fake.calls("getrecentv2").length, 0);
    });

    it("where Zalo refuses that request, the page that ends with the message is asked for", async () => {
        cache(90, 100);
        zalo(100);
        fake.route("/api/cm/rgetv2", () => page([], { error: 7 }));
        const r = await read({ around: idAt(20) });
        assert.deepEqual(numbers(r), range(11, 20));
        assert.deepEqual([calls().length, r.hasNewer], [2, true]);
        assert.equal(calls()[1].params.globalMsgId, idAt(21));
    });

    it("scrolling up from the newest message passes nothing over", async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        const seen = [];
        let r = await read({ limit: 10 });
        for (let i = 0; i < 40; i++) {
            seen.unshift(...numbers(r));
            if (!r.hasMore && !r.olderOnZalo) break;
            r = await read({ limit: 10, before: r.cursor });
        }
        assert.deepEqual(seen, range(0, 100), "every message once, in order");
        assert.deepEqual(holesOf(GID), []);
        assert.equal(getMessages(GID, -1).length, 101);
    });

    it("scrolling down from the old message passes nothing over, and joins the newest", async () => {
        cache(90, 100);
        zalo(100);
        const first = await read({ around: idAt(60) });
        const seen = numbers(first);
        let since = first.messages.at(-1).timestamp + 1;
        for (let i = 0; i < 40 && since !== null; i++) {
            const r = await read({ since, limit: 10 });
            seen.push(...numbers(r));
            since = r.nextSince;
        }
        assert.deepEqual(seen, range(55, 100));
        assert.deepEqual([...new Set(calls().map((c) => c.params.msgJump))], [1, 0]);
        assert.equal(calls().length, 4, "one for the jump, one for each ten that were missing");
        assert.deepEqual(holesOf(GID), []);
    });

    it("a second old message splits a hole, and one that touches it closes that side", async () => {
        cache(90, 100);
        cache(0, 5);
        zalo(100);
        await read({ around: idAt(30) });
        const between = () => holesOf(GID).map((h) => [h.from.id, h.to.id].map((id) => Number(id) - 8300000000000));
        assert.deepEqual(between(), [
            [5, 25],
            [34, 90],
        ]);
        await read({ around: idAt(60) });
        assert.deepEqual(between(), [
            [5, 25],
            [34, 55],
            [64, 90],
        ]);
        await read({ around: idAt(87) });
        assert.deepEqual(between(), [
            [5, 25],
            [34, 55],
            [64, 82],
        ]);
        assert.equal(holeBelow(GID, tsAt(60)).to.id, idAt(55));
        assert.equal(holeAbove(GID, tsAt(60)).from.id, idAt(64));
        assert.equal(holeAbove(GID, tsAt(40)).from.id, idAt(64), "a time inside a hole is not where a reader came to");
    });

    it("stops at a hole while Zalo refuses, and goes on once it answers", async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        fake.route("/api/cm/getrecentv2", () => page([], { error: 7 }));
        fake.route("/api/cm/rgetv2", () => page([], { error: 7 }));
        assert.match((await read({ before: tsAt(90), limit: 10 })).error, /error 7/);
        const down = await read({ since: tsAt(64) + 1, limit: 10 });
        assert.deepEqual([down.count, down.hasMore, down.nextSince], [0, true, tsAt(64) + 1]);
        assert.match(down.note, /could not be read from Zalo.*error 7/);
        zalo(100);
        assert.deepEqual(numbers(await read({ before: tsAt(90), limit: 10 })), range(80, 89));
    });

    for (const [why, said] of [
        ["has nothing for", {}],
        ["withholds", { hasMore: 1, isFiltered: 1 }],
    ]) {
        it(`reads over a hole Zalo ${why}`, async () => {
            cache(90, 100);
            zalo(100);
            await read({ around: idAt(60) });
            fake.route("/api/cm/getrecentv2", () => page([], said));
            const r = await read({ before: tsAt(90), limit: 10 });
            assert.deepEqual([numbers(r), r.hasMore], [range(55, 64), true]);
            assert.deepEqual(holesOf(GID), []);
        });
    }

    it("a hole ends with the messages it began at", async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        assert.equal(holesOf(GID).length, 1);
        purgeMessagesThrough(tsAt(70));
        assert.deepEqual(holesOf(GID), []);
    });

    it("a period without a page size is read from the store as it is", async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        const asked = calls().length;
        assert.equal((await read({ since: tsAt(0) })).count, 21);
        assert.equal(calls().length, asked);
    });

    it("nothing changes for a 1-1 conversation", async () => {
        cache(0, 30, PEER, 0);
        const dm = { threadId: PEER, threadType: "dm" };
        const r = await read({ ...dm, around: idAt(15), limit: 11 });
        assert.deepEqual(numbers(r), range(10, 20));
        assert.match((await read({ ...dm, around: idAt(99) })).error, /not cached/);
        assert.equal(calls().length, 0);
        assert.deepEqual(holesOf(PEER), []);
    });

    it("the neighbors of a message count what was asked for, at the ends too", () => {
        cache(0, 9);
        const shown = (n, limit) => {
            const r = cachedAround(GID, idAt(n), limit);
            return [r.rows.length, r.hasOlder, r.hasNewer];
        };
        assert.deepEqual(shown(5, 1), [1, true, true]);
        assert.deepEqual(shown(0, 5), [3, false, true]);
        assert.deepEqual(shown(9, 5), [3, true, false]);
        assert.equal(cachedAround(PEER, idAt(5), 5), null, "a message of another conversation");
    });

    it("a gallery waits at a hole, so its pictures are listed newest first and none is left out", async () => {
        const photo = (n) => ({
            ...row(n, GID),
            msgType: "chat.photo",
            content: { href: `https://photo.zalo.invalid/${n}.jpg`, params: "{}" },
        });
        const pages = (list, extra) =>
            JSON.stringify({ error: 0, lastMsgId: "0", hasMore: 0, isOld: 0, groupMsgs: list.map(photo), ...extra });
        for (const n of range(90, 92)) storeHistoryMessage({ threadId: GID, type: 1, data: photo(n) });
        fake.route("/api/cm/rgetv2", () => pages(range(80, 82), { hasMore: 1 }));
        await read({ around: idAt(81) });
        fake.route("/api/cm/getrecentv2", (req) =>
            req.params.globalMsgId === idAt(90) ? pages(range(82, 89), { hasMore: 1 }) : pages([]),
        );
        const seen = [];
        let cursor = null;
        for (let i = 0; i < 10; i++) {
            const p = await galleryPage(api, { threadId: GID, threadType: 1, kind: "media", limit: 50, cursor });
            assert.equal(p.failed, null);
            seen.push(...p.items.map((x) => Number(x.row.msgId) - 8300000000000));
            cursor = p.cursor;
            if (!p.hasMore) break;
        }
        assert.deepEqual(seen, range(80, 92).reverse());
    });

    it("My Documents has holes too, asked for with its own mark", async () => {
        const own = String(api.getContext().loginInfo.send2me_id);
        cache(90, 92, own, 0);
        const mine = (list, extra) =>
            JSON.stringify({
                error: 0,
                lastMsgId: "0",
                hasMore: 0,
                isOld: 0,
                groupMsgs: list.map((n) => row(n, own)),
                ...extra,
            });
        fake.route("/api/cm/rgetv2", (req) =>
            req.params.msgJump ? mine([50, 51], { hasMore: 1 }) : mine(range(52, 90)),
        );
        await read({ threadId: own, threadType: "dm", around: idAt(50) });
        const r = await read({ threadId: own, threadType: "dm", since: tsAt(51) + 1, limit: 100 });
        assert.deepEqual(numbers(r), range(52, 92));
        assert.deepEqual(
            calls().map((c) => [c.params.isOA, c.params.msgJump]),
            [
                [1, 1],
                [1, 0],
            ],
        );
    });
});
