/**
 * The gallery of a conversation (src/core/gallery.js, `zalo_get_history` with `gallery`): the stored pictures, files and
 * links from an index of their own, then what only Zalo keeps, one request a page. Every id and address is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { harness, response, sent, sessionOk } from "../helpers/web-call.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    buildGalleryIndex,
    galleryIndexReady,
    galleryRows,
    initDb,
    insertMessage,
    raiseDeleteMarker,
    runInTransaction,
    upsertReaction,
    upsertThread,
} from "../../src/core/db.js";
import { galleryPage, resetGalleries } from "../../src/core/gallery.js";
import { resetSearchIndexBuilder, startSearchIndexBuilder } from "../../src/core/search-index.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { firstUrl } from "../../src/utils/first-url.js";

const GROUP = "555";
const T = Date.UTC(2026, 9, 1);
let seq = 0;
let db;

const add = (n, over = {}) =>
    insertMessage({
        msgId: String(n),
        threadId: GROUP,
        senderId: "7",
        text: "words",
        timestamp: T + n * 1000,
        type: "text",
        has_attachment: 0,
        raw_data: {},
        ...over,
    });
const photo = (n, over = {}) =>
    add(n, {
        type: "photo",
        text: "[photo]",
        has_attachment: 1,
        raw_data: { attachments: [{ kind: "photo", url: `https://p.test.invalid/${n}`, params: "{}" }] },
        ...over,
    });
const file = (n, name, over = {}) =>
    add(n, {
        type: "file",
        text: `[file] ${name}`,
        has_attachment: 1,
        raw_data: { attachments: [{ kind: "file", fileName: name, url: `https://f.test.invalid/${n}`, params: "{}" }] },
        ...over,
    });

const idOf = (item) => item.row?.msgId ?? item.msgId;
/** Page after page, as a person scrolls. */
async function walk(api, q, most = 60) {
    const ids = [];
    const pages = [];
    let cursor = null;
    let page;
    do {
        page = await galleryPage(api, { threadId: GROUP, threadType: 1, kind: "media", ...q, cursor });
        ids.push(...page.items.map(idOf));
        pages.push(page);
        cursor = page.cursor;
    } while (page.hasMore && !page.failed && pages.length < most);
    return { ids, pages, last: page };
}
const desc = (from, to, step = 1) => {
    const out = [];
    for (let i = from; i >= to; i -= step) out.push(String(i));
    return out;
};

before(() => assertSandboxed(CONFIG_DIR));
beforeEach(() => {
    resetGalleries();
    db = initDb(join(SANDBOX_CONFIG_DIR, `gallery-${++seq}.sqlite`));
});
afterEach(async () => {
    await resetSearchIndexBuilder();
    db.close();
});

describe("what is stored", () => {
    const fill = () =>
        runInTransaction(() => {
            for (let n = 1; n <= 120; n++) photo(n, { senderId: n % 2 ? "7" : "8" });
            // A long stretch of plain text above them.
            for (let n = 1000; n < 7000; n++) add(n, { text: "chào em. Hẹn mai" });
            file(7001, "Báo cáo quý 3.PDF");
            file(7002, "plan.docx");
            add(7003, { text: "xem www.example.test/a và https://b.test" });
            add(7004, { text: "me@example.com" });
            photo(7005, { text: "at https://c.test/x." });
            add(7006, { threadId: "other", text: "https://d.test" });
        });

    for (const indexed of [false, true]) {
        it(`is listed whole, newest first, ${indexed ? "from the index" : "before the index is built"}`, async () => {
            fill();
            if (indexed) while (buildGalleryIndex());
            assert.equal(galleryIndexReady(), indexed);
            const media = await walk(null, {});
            assert.deepEqual(media.ids, ["7005", ...desc(120, 1)]);
            assert.equal(media.last.end, "phone");
            assert.deepEqual((await walk(null, { senderId: "8", limit: 7 })).ids, desc(120, 2, 2));
            const from = T + 10_000;
            assert.deepEqual((await walk(null, { since: from, until: T + 12_000 })).ids, desc(12, 10));
            assert.deepEqual((await walk(null, { kind: "file" })).ids, ["7002", "7001"]);
            // Without accents, by the name; and by type.
            assert.deepEqual((await walk(null, { kind: "file", query: "bao cao" })).ids, ["7001"]);
            assert.deepEqual((await walk(null, { kind: "file", ext: ["doc", "docx"] })).ids, ["7002"]);
            const links = await walk(null, { kind: "link" });
            assert.deepEqual(
                links.ids,
                ["7005", "7003"],
                "texts and captions with an address, never an e-mail address",
            );
            assert.deepEqual(
                links.pages.flatMap((p) => p.items.map((i) => i.details.link.url)),
                ["https://c.test/x", "https://www.example.test/a"],
            );
        });
    }

    it("no page is read twice and none is lost when many share one time", async () => {
        runInTransaction(() => {
            for (let n = 100; n < 160; n++) photo(n, { timestamp: T });
        });
        while (buildGalleryIndex());
        assert.deepEqual((await walk(null, { limit: 7 })).ids, desc(159, 100));
    });

    it("a page comes straight from the index, with no sort", () => {
        fill();
        while (buildGalleryIndex());
        const prepare = db.prepare;
        const asked = [];
        db.prepare = function (sql) {
            asked.push(sql);
            return prepare.call(this, sql);
        };
        const shapes = [
            { kind: "media" },
            { kind: "file", since: T, until: T + 1 },
            { kind: "link", senderId: "7", after: { timestamp: T, msgId: "1" } },
        ];
        try {
            for (const s of shapes) galleryRows({ threadId: GROUP, ...s });
        } finally {
            delete db.prepare;
        }
        const plans = asked
            .filter((s) => /FROM message_gallery/.test(s))
            .map((sql) =>
                db
                    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                    .all(...Array((sql.match(/\?/g) ?? []).length).fill(1))
                    .map((r) => r.detail)
                    .join("; "),
            );
        assert.equal(plans.length, 3);
        for (const p of plans) assert.match(p, /^SEARCH g USING PRIMARY KEY \(threadId=\? AND kind=\?/);
        for (const p of plans) assert.doesNotMatch(p, /TEMP B-TREE|SCAN/);
    });

    it("is built in short steps; what is written, changed or deleted meanwhile is right, also after a restart", () => {
        fill();
        const step = () => buildGalleryIndex({ sliceRows: 1000 });
        const rows = () => db.prepare("SELECT COUNT(*) AS n FROM message_gallery").get().n;
        const read = (kind) => galleryRows({ threadId: GROUP, kind, limit: 500 }).rows.map((r) => r.msgId);
        assert.equal(step(), true);
        assert.equal(rows(), 0, "the first step only prepares");
        // Before their stretch was read, and behind it.
        const change = (n) => {
            db.prepare("DELETE FROM messages WHERE msgId = ?").run(String(n));
            db.prepare("UPDATE messages SET type = 'deleted', text = NULL WHERE msgId = ?").run(String(n + 1));
            db.prepare("UPDATE messages SET text = 'https://e.test' WHERE msgId = ?").run(String(n + 2));
            db.prepare("UPDATE messages SET timestamp = ? WHERE msgId = ?").run(T + 1, String(n + 3));
        };
        change(10);
        photo(8000);
        let steps = 0;
        while (step()) {
            if (++steps === 1) change(30);
            if (steps === 2) {
                change(6995); // plain texts, not reached yet
                photo(8001);
                db.close();
                db = initDb(join(SANDBOX_CONFIG_DIR, `gallery-${seq}.sqlite`));
                assert.equal(galleryIndexReady(), false);
            }
        }
        assert.ok(steps >= 6, `${steps} steps`);
        const built = ["media", "file", "link"].map(read);
        const expected = ["media", "file", "link"].map((kind) => {
            const seen = db
                .prepare("SELECT * FROM messages WHERE threadId = ? ORDER BY timestamp DESC, msgId DESC")
                .all(GROUP);
            const media = ["photo", "video", "doodle", "gif"];
            const link = (m) => m.text !== null && m.type !== "file" && /:\/\/|[0-9A-Za-z]\.[A-Za-z]{2}/.test(m.text);
            const fits = { media: (m) => media.includes(m.type), file: (m) => m.type === "file", link }[kind];
            return seen.filter(fits).map((m) => m.msgId);
        });
        assert.deepEqual(built, expected);
        assert.ok(built[0].includes("8000") && built[0].includes("8001") && !built[0].includes("31"));
        assert.ok(built[2].includes("12") && built[2].includes("6997"));
    });

    it("a message that deleted itself is left out", async () => {
        photo(1, { raw_data: { ttl: 1000, attachments: [{ kind: "photo", url: "https://p.test.invalid/1" }] } });
        photo(2);
        assert.deepEqual((await walk(null, {})).ids, ["2"]);
    });

    it("the daemon's index builder makes the indexes last", async () => {
        assert.equal(galleryIndexReady(), false, "opening a database builds nothing");
        const builder = startSearchIndexBuilder({ log: () => {} });
        assert.equal(await builder.gallery, true);
        assert.equal(galleryIndexReady(), true);
    });
});

/** Zalo's gallery of the group: photos `from` down to 1, 50 a page. */
const store = (from, { every = 1 } = {}) => {
    const all = desc(from, 1, every).map((n) => ({
        id: n,
        global_msg_id: n,
        client_msg_id: n,
        owner_id: "7",
        type: "media",
        sub_type: 1,
        src_url: `https://z.test.invalid/${n}`,
        created_time: String(T + Number(n) * 1000),
    }));
    return (call) => {
        const last = sent(call).last_id;
        const at = last ? all.findIndex((i) => i.id === last) + 1 : 0;
        const items = all.slice(at, at + 50);
        return sessionOk({ items, has_more: at + 50 < all.length ? 1 : 0, last_id: items.at(-1)?.id ?? "0" });
    };
};

describe("older ones, from Zalo", () => {
    it("a page with stored items asks nothing; past them Zalo's gallery is joined without doubles", async () => {
        runInTransaction(() => {
            for (let n = 100; n <= 160; n++) photo(n);
        });
        const h = harness(store(160));
        const first = await galleryPage(h.api, { threadId: GROUP, threadType: 1, kind: "media" });
        assert.equal(first.items.length, 50);
        assert.equal(h.calls.length, 0);
        const { ids, pages, last } = await walk(h.api, {});
        assert.deepEqual(ids, desc(160, 1));
        assert.equal(last.end, "all");
        assert.equal(h.calls.length, 4, "one request a page of Zalo's gallery");
        assert.ok(pages.length >= 4);
        const old = pages.at(-1).items.at(-1);
        assert.equal(old.onlyOnZalo, true);
        assert.equal(old.details.media.url, "https://z.test.invalid/1");
        // What was read is kept: the next person to open it asks nothing.
        assert.deepEqual((await walk(h.api, { limit: 20 })).ids, desc(160, 1));
        assert.equal(h.calls.length, 4);
    });

    it("what lies before the point the conversation was cleared at does not come back", async () => {
        for (let n = 3; n <= 6; n++) photo(n);
        upsertThread({ threadId: GROUP, type: "group", name: "Group", lastUpdate: T });
        raiseDeleteMarker(GROUP, T + 2000);
        const h = harness(store(6));
        assert.deepEqual((await walk(h.api, {})).ids, desc(6, 3));
    });

    it("two readers at once make one request at a time, and the second reads what the first brought", async () => {
        const h = harness(store(40));
        const q = { threadId: GROUP, threadType: 1, kind: "media" };
        const [a, b] = await Promise.all([galleryPage(h.api, q), galleryPage(h.api, q)]);
        assert.deepEqual(a.items.map(idOf), desc(40, 1));
        assert.deepEqual(b.items.map(idOf), desc(40, 1));
        assert.equal(h.calls.length, 1);
    });

    it("a period that is read to its start asks for nothing older", async () => {
        const h = harness(store(200));
        const { ids, last } = await walk(h.api, { since: T + 180_000 });
        assert.deepEqual(ids, desc(200, 180));
        assert.equal(last.end, "all");
        assert.equal(h.calls.length, 1);
    });

    it("too many requests: the stored ones stay, the answer says when to ask again, and nothing is asked before", async () => {
        photo(5);
        const h = harness(() => response({}, 429));
        const { ids, last } = await walk(h.api, {});
        assert.deepEqual(ids, ["5"]);
        assert.equal(last.hasMore, true);
        assert.ok(last.failed.retryAfterMs > 0);
        assert.equal(h.calls.length, 1, "no other host and no second try");
        const again = await galleryPage(h.api, {
            threadId: GROUP,
            threadType: 1,
            kind: "file",
            cursor: null,
        });
        assert.equal(again.hasMore, true);
        assert.ok(again.failed.retryAfterMs > 0);
        assert.equal(h.calls.length, 1);
    });

    it("no such gallery (404 on each host): the conversation's older messages are read instead", async () => {
        photo(5);
        const h = harness(() => response({}, 404));
        h.api.zpwServiceMap.media_store = ["https://one.test.invalid", "https://two.test.invalid"];
        const { ids, last } = await walk(h.api, {});
        assert.deepEqual(ids, ["5"]);
        assert.deepEqual(
            h.calls.slice(0, 2).map((c) => c.origin),
            ["https://one.test.invalid", "https://two.test.invalid"],
        );
        assert.match(h.calls[2].path, /^\/api\/cm\//);
        assert.ok(last.failed, "and that one failed too: said, not hidden");
    });

    it("the second host answers: its gallery is used", async () => {
        const answer = store(3);
        const h = harness((c) => (c.origin.includes("one") ? response({}, 404) : answer(c)));
        h.api.zpwServiceMap.media_store = ["https://one.test.invalid", "https://two.test.invalid"];
        assert.deepEqual((await walk(h.api, {})).ids, desc(3, 1));
    });

    it("asked for the stored ones only, Zalo is not asked, and more may follow", async () => {
        photo(5);
        const h = harness(store(9));
        const q = { threadId: GROUP, threadType: 1, kind: "media" };
        const page = await galleryPage(h.api, { ...q, cursor: `${T + 5000}_5` }, { stored: true });
        assert.deepEqual([page.items.length, page.hasMore, h.calls.length], [0, true, 0]);
    });

    it("a 1-1 conversation asks Zalo nothing and ends on the phone", async () => {
        photo(5, { threadId: "3001" });
        const h = harness();
        const { ids, last } = await walk(h.api, { threadId: "3001", threadType: 0 });
        assert.deepEqual(ids, ["5"]);
        assert.equal(last.end, "phone");
        assert.equal(h.calls.length, 0);
    });
});

describe("zalo_get_history with `gallery`", () => {
    const tool = (api = {}) => {
        const handlers = new Map();
        const server = { registerTool: (n, _m, h) => handlers.set(n, h) };
        registerTools(server, api, {}, {}, {}, { get: () => null });
        return async (args) => {
            const r = await handlers.get("zalo_get_history")({ threadId: "3001", threadType: "dm", ...args });
            return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
        };
    };

    it("answers messages with their details, a cursor for the next page and why it ends", async () => {
        for (let n = 1; n <= 3; n++) photo(n, { threadId: "3001" });
        const read = tool();
        const one = await read({ gallery: "media", limit: 2 });
        assert.equal(one.gallery, "media");
        assert.deepEqual(
            one.messages.map((m) => m.msgId),
            ["3", "2"],
        );
        assert.equal(one.messages[0].media.url, "https://p.test.invalid/3");
        assert.equal(one.hasMore, true);
        const two = await read({ gallery: "media", limit: 2, lastMsgId: one.cursor });
        assert.deepEqual(
            two.messages.map((m) => m.msgId),
            ["1"],
        );
        assert.equal(two.hasMore, false);
        assert.equal(two.end, "phone");
    });

    it("`scan: 0` reads only what is stored", async () => {
        photo(1, { threadId: "3001" });
        const page = await tool()({ gallery: "media", scan: 0 });
        assert.equal(page.count, 1);
    });

    it("says who gave a reaction with `details`", async () => {
        photo(1, { threadId: "3001" });
        upsertReaction({ msgId: "1", threadId: "3001", userId: "7", icon: "/-heart", rType: 5, timestamp: T });
        const read = tool();
        assert.equal((await read({ gallery: "media" })).messages[0].reactions.by, undefined);
        assert.ok((await read({ gallery: "media", details: true })).messages[0].reactions.by);
    });

    it("refuses what does not go with it", async () => {
        const read = tool();
        assert.match((await read({ gallery: "media", before: 5 })).error, /`gallery` goes with/);
        assert.match((await read({ gallery: "media", lastMsgId: "x" })).error, /cursor/);
    });
});

describe("the first address in a text", () => {
    it("with or without a scheme; no e-mail address, version number or word after a full stop", () => {
        for (const [text, url] of [
            ["see https://a.test/x?y=1.", "https://a.test/x?y=1"],
            ["www.example.test", "https://www.example.test"],
            ["(shop.example.vn/abc), nhé", "https://shop.example.vn/abc"],
            ["write a@example.com now", null],
            ["ok.vâng", null],
            ["v1.2.3", null],
            [null, null],
        ])
            assert.equal(firstUrl(text), url, String(text));
    });
});
