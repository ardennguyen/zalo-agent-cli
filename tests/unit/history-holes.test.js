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
import {
    getMessages,
    initDb,
    insertMessage,
    markMessageRecalled,
    purgeMessagesThrough,
    recordSyncGap,
} from "../../src/core/db.js";
import { galleryPage, resetGalleries } from "../../src/core/gallery.js";
import { cachedAround } from "../../src/core/history-fetch.js";
import { REFUSED_MS, holeAbove, holeBelow, holesOf, passedHoles } from "../../src/core/history-holes.js";
import { storeHistoryMessage } from "../../src/core/live-store.js";
import { recordRestoreSuccess } from "../../src/core/sync-v2/index.js";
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

    /** Every page from the newest message back, or from one on. */
    const up = async (limit) => {
        const pages = [await read({ limit })];
        while (pages.length < 30 && (pages.at(-1).hasMore || pages.at(-1).olderOnZalo)) {
            pages.push(await read({ limit, before: pages.at(-1).cursor }));
            if (pages.at(-1).error) break;
        }
        return pages;
    };

    it("a page cut short at a hole says that more follows, also when the store held enough for it", async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        for (const limit of [15, 50]) {
            const r = await read({ limit });
            assert.deepEqual([numbers(r), r.hasMore, r.olderOnZalo], [range(90, 100), true, true]);
        }
    });

    it("steps over a hole Zalo refuses to fill, says so, and fills it once Zalo gives it", async (t) => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        const refuse = () => page([], { error: 7 });
        fake.route("/api/cm/getrecentv2", refuse);
        fake.route("/api/cm/rgetv2", refuse);

        const pages = await up(10);
        assert.deepEqual(
            pages
                .flatMap((p) => (p.error ? [] : [numbers(p)]))
                .reverse()
                .flat(),
            [...range(55, 64), ...range(90, 100)],
        );
        const told = pages.filter((p) => p.note);
        assert.ok(told.length >= 1);
        assert.match(told[0].note, /may be missing here: Zalo refused those between .*error 7/);

        fake.requests.length = 0;
        const down = await read({ since: tsAt(64) + 1, limit: 20 });
        assert.deepEqual([numbers(down), down.hasMore, down.nextSince], [range(90, 100), false, null]);
        assert.match(down.note, /Zalo refused those between/);
        await read({ since: tsAt(64) + 1, limit: 20 });
        assert.equal(calls().length, 1, "a refusal is believed for a while");
        assert.equal(holesOf(GID).length, 1, "the hole is not taken for filled");
        const ends = await read({ since: tsAt(60), until: tsAt(70), limit: 20 });
        assert.deepEqual([numbers(ends), ends.hasMore], [range(60, 64), false]);
        assert.match(ends.note, /Zalo refused those between/, "a period that ends inside the hole");
        const inside = await read({ since: tsAt(66), until: tsAt(70), limit: 20 });
        assert.deepEqual([inside.count, inside.hasMore], [0, false]);
        assert.match(inside.note, /Zalo refused those between/);
        assert.doesNotMatch(inside.note, /Nothing cached/);
        const whole = await read({ since: tsAt(55), until: tsAt(64), limit: 20 });
        assert.deepEqual(
            [whole.count, whole.note],
            [10, undefined],
            "one that ends where the hole begins lacks nothing",
        );
        assert.equal((await read({ around: idAt(64), scan: 0, limit: 9 })).hasNewer, true);

        t.mock.timers.enable({ apis: ["Date"], now: Date.now() + REFUSED_MS + 1 });
        zalo(100);
        const later = await read({ before: tsAt(90), limit: 10 });
        assert.deepEqual([numbers(later), later.note], [range(80, 89), undefined]);
    });

    for (const [why, answer, said] of [
        ["says too many requests", () => page([], { error: 221 }), /error 221/],
        ["says to log in again", () => page([], { error: 102 }), /error 102/],
        [
            "gives no answer",
            () => {
                throw new Error("the line is down");
            },
            /the line is down/,
        ],
    ]) {
        it(`waits at a hole while Zalo ${why}`, async () => {
            cache(90, 100);
            zalo(100);
            await read({ around: idAt(60) });
            fake.route("/api/cm/getrecentv2", answer);
            fake.route("/api/cm/rgetv2", answer);
            assert.match((await read({ before: tsAt(90), limit: 10 })).error, said);
            assert.match((await read({ since: tsAt(64) + 1, limit: 10 })).error, said, "not the same place once more");
            const part = await read({ since: tsAt(60), limit: 10 });
            assert.deepEqual([numbers(part), part.hasMore, part.nextSince], [range(60, 64), true, tsAt(64) + 1]);
            assert.match(part.note, said);
            zalo(100);
            assert.deepEqual(numbers(await read({ before: tsAt(90), limit: 10 })), range(80, 89));
        });
    }

    it("a gallery steps over a hole Zalo refuses to fill, and says so", async () => {
        const photo = (n) => ({
            ...row(n, GID),
            msgType: "chat.photo",
            content: { href: `https://photo.zalo.invalid/${n}.jpg`, params: "{}" },
        });
        storeHistoryMessage({ threadId: GID, type: 1, data: photo(90) });
        fake.route("/api/cm/rgetv2", () =>
            JSON.stringify({ error: 0, lastMsgId: "0", hasMore: 1, isOld: 0, groupMsgs: [photo(80)] }),
        );
        await read({ around: idAt(80) });
        fake.route("/api/cm/getrecentv2", () => page([], { error: 7 }));
        const seen = [];
        const passed = [];
        let cursor = null;
        for (let i = 0; i < 6; i++) {
            const p = await galleryPage(api, { threadId: GID, threadType: 1, kind: "media", limit: 50, cursor });
            seen.push(...p.items.map((x) => Number(x.row.msgId) - 8300000000000));
            passed.push(p.passed.length);
            cursor = p.cursor;
            if (!p.hasMore || p.failed) break;
        }
        assert.deepEqual(seen, [90, 80]);
        assert.deepEqual(passed.filter(Boolean), [1], "told by the page that goes over it, by no other");
        // Another gallery of the conversation, and the same one opened again, say it too.
        assert.match((await read({ gallery: "media", limit: 50 })).note, /Zalo refused those between .*error 7/);
        assert.match((await read({ gallery: "file", limit: 50 })).note, /Zalo refused those between/);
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
            const between = `${new Date(tsAt(64)).toISOString()} and ${new Date(tsAt(90)).toISOString()}`;
            const around = await read({ around: idAt(90), limit: 11, scan: 0 });
            if (!said.isFiltered) {
                assert.equal(r.note, undefined, "nothing lies between: they are neighbors");
                assert.deepEqual([numbers(around), around.note], [[...range(60, 64), ...range(90, 95)], undefined]);
                return;
            }
            // Zalo is not asked again, and every reader who comes there is told.
            assert.match(r.note, new RegExp(`may be missing here: Zalo withholds those between ${between}.*sync`));
            assert.deepEqual([numbers(around), around.hasMore], [range(90, 95), true], "no neighbors");
            assert.match(around.note, /Zalo withholds those between/);
            fake.requests.length = 0;
            const again = await read({ before: tsAt(90), limit: 10, scan: 0 });
            assert.match(again.note, /Zalo withholds those between/);
            assert.equal(calls().length, 0);
            assert.equal((await read({ before: tsAt(64), limit: 5 })).note, undefined, "only at that place");
            // One message that comes by itself fills nothing: both sides of it are told.
            cache(70, 70);
            const both = await read({ before: tsAt(90), limit: 10, scan: 0 });
            assert.equal(both.note.match(/ and between /g).length, 1);
            // Nor does the removal of the message at the edge.
            markMessageRecalled(idAt(64), Date.now(), { reason: "delete-for-me" });
            assert.match((await read({ before: tsAt(90), limit: 10, scan: 0 })).note, /Zalo withholds those between/);
            // A sync that did not reach back so far says nothing of it.
            recordRestoreSuccess({ from: tsAt(80) }, { now: tsAt(200) });
            assert.match((await read({ before: tsAt(90), limit: 10, scan: 0 })).note, /Zalo withholds those between/);
            // One that did brought them: a stretch like any other, also after a later short one.
            cache(65, 89);
            recordRestoreSuccess({ from: tsAt(10) }, { now: tsAt(300) });
            recordRestoreSuccess({ from: tsAt(290) }, { now: tsAt(400) });
            const whole = await read({ around: idAt(90), limit: 11, scan: 0 });
            assert.deepEqual([numbers(whole), whole.note], [range(85, 95), undefined]);
        });
    }

    /** Messages 55 to 64 and 90 to 100 are stored; Zalo withholds what is between. */
    const withheld = async () => {
        cache(90, 100);
        zalo(100);
        await read({ around: idAt(60) });
        fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isFiltered: 1 }));
        await read({ before: tsAt(90), limit: 10 });
    };
    const missing = (from, to) =>
        passedHoles(GID, tsAt(from), tsAt(to)).map((h) => [h.from.id, h.to.id].map((id) => Number(id) - 8300000000000));

    it("between messages that came into a withheld place one by one others may be missing too", async () => {
        await withheld();
        cache(70, 70);
        cache(80, 80);
        assert.deepEqual(missing(64, 90), [
            [64, 70],
            [70, 80],
            [80, 90],
        ]);
        // A sync that reached into it brought all from there on.
        cache(76, 89);
        recordRestoreSuccess({ from: tsAt(75) }, { now: tsAt(200) });
        assert.deepEqual(missing(64, 90), [
            [64, 70],
            [70, 76],
        ]);
    });

    it("a withheld place is split at a bounded number of messages; a sync still settles what it brought", async () => {
        cache(300, 310);
        zalo(310);
        await read({ around: idAt(60) });
        fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isFiltered: 1 }));
        await read({ before: tsAt(300), limit: 10 });
        cache(100, 299);
        const places = missing(64, 300);
        assert.ok(places.length <= 51, `${places.length} places`);
        assert.deepEqual([places[0], places.at(-1)[1]], [[64, 100], 300]);
        recordRestoreSuccess({ from: tsAt(200) }, { now: tsAt(400) });
        assert.deepEqual(missing(200, 300), []);
        assert.equal(missing(64, 200).at(-1)[1], 200);
    });

    it("a withheld place next to many rows made here is read like any other", async () => {
        await withheld();
        cache(70, 70);
        for (let i = 0; i < 25; i++)
            insertMessage({
                msgId: `ge:${GID}:${i}`,
                threadId: GID,
                senderId: "0",
                text: "event",
                type: "group_event",
                timestamp: tsAt(71) + i,
                raw_data: {},
            });
        const r = await read({ around: idAt(90), limit: 11, scan: 0 });
        assert.equal(r.error, undefined);
        assert.deepEqual(missing(64, 90), [
            [64, 70],
            [70, 90],
        ]);
    });

    it("a page Zalo cut at this login ends a stretch, also when all of it was held", async () => {
        cache(10, 20); // from an earlier login
        cache(90, 100);
        fake.route("/api/cm/rgetv2", () => page(range(90, 95), { isFiltered: 1 }));
        fake.route("/api/cm/getrecentv2", () => page([], { hasMore: 1, isFiltered: 1 }));
        const r = await read({ around: idAt(92), limit: 11 });
        assert.deepEqual([numbers(r), r.hasMore], [range(90, 97), true]);
        assert.deepEqual(
            holesOf(GID).map((h) => [h.from.id, h.to.id]),
            [[idAt(20), idAt(90)]],
        );
        const older = await read({ before: tsAt(90), limit: 5 });
        assert.deepEqual(numbers(older), range(16, 20));
        assert.match(older.note, /Zalo withholds those between/);
    });

    it("where this device was connected, a page cut at this login leaves no hole, but where it was not", async () => {
        const live = (from, to) => {
            for (const n of range(from, to))
                storeHistoryMessage({ threadId: GID, type: 1, data: row(n, GID) }, { src: "listen" });
        };
        fake.route("/api/cm/rgetv2", () => page(range(90, 95), { isFiltered: 1 }));
        live(10, 20);
        live(90, 100);
        assert.deepEqual(numbers(await read({ around: idAt(92), limit: 11 })), [18, 19, 20, ...range(90, 97)]);
        assert.deepEqual(holesOf(GID), []);
        recordSyncGap(tsAt(30), tsAt(40), "startup-gap");
        await read({ around: idAt(92), limit: 11 });
        assert.deepEqual(
            holesOf(GID).map((h) => [h.from.id, h.to.id]),
            [[idAt(20), idAt(90)]],
        );
    });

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
