/**
 * Reading a large account without holding the event loop: how many statements a call makes and how often it takes the
 * database's lock for them, never how long it took. On a network file system each lock is several requests, so ten
 * thousand single statements stood for ten seconds in which no answer from Zalo was read.
 *
 * What would turn a test red: a statement per conversation again, a read transaction left open while something is
 * awaited (no other process could write then), a write refused inside one, or an answer that differs from the one the
 * single reads give.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { watchTurns } from "../helpers/loop-watch.js";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR, getAccountDbPath } from "../../src/core/credentials.js";
import { conversationDetails, conversationFields, listMarks } from "../../src/core/conversation-list.js";
import {
    buildStickerIndex,
    closeDb,
    getConvState,
    getConvStatesOf,
    getReadStates,
    getStoredName,
    initDb,
    insertMessage,
    markMessageRecalled,
    newestMessages,
    newestMessagesOf,
    readTogether,
    recordReadWatermark,
    setContactName,
    setSyncState,
    stickerIndexReady,
    upsertThread,
} from "../../src/core/db.js";
import { describeWork, loopWorkMiddleware, statementsSoFar, takeWork, working } from "../../src/core/loop-work.js";
import { withReactions } from "../../src/core/message-extras.js";
import { withReceipts } from "../../src/core/message-receipts.js";
import { readInSlices } from "../../src/core/read-slices.js";
import { recentStickers } from "../../src/core/recent-stickers.js";
import { resetSearchIndexBuilder, startSearchIndexBuilder } from "../../src/core/search-index.js";
import { SQLITE_JOURNAL_ENV, openDatabase } from "../../src/core/sqlite.js";
import { refreshAfterLoss } from "../../src/core/state-refresh.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-loop-freeze-"));
const OWN = "100";
const CONVERSATIONS = 1200;
const threadAt = (i) => String(5000 + i);
const isGroup = (i) => i % 2 === 0;

let db;
let seq = 0;
const open = () => (db = initDb(join(ROOT, `db${seq++}.sqlite`)));
const put = (msgId, threadId, over = {}) =>
    insertMessage({
        msgId: String(msgId),
        threadId,
        senderId: "200",
        senderName: "Lan",
        text: `text ${msgId}`,
        timestamp: Number(msgId),
        type: "text",
        raw_data: {},
        ...over,
    });

/** What `fn` cost: statements, and how often the lock was taken. */
async function cost(fn) {
    const from = statementsSoFar();
    const result = await fn();
    const to = statementsSoFar();
    return { result, statements: to.statements - from.statements, locks: to.locks - from.locks };
}

after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});

describe("a large account", () => {
    before(() => {
        open();
        db.transaction(() => {
            for (let i = 0; i < CONVERSATIONS; i++) {
                const id = threadAt(i);
                const base = 1_000_000 + i * 10;
                upsertThread({ threadId: id, type: isGroup(i) ? "group" : "dm", name: `C${i}`, lastUpdate: base + 3 });
                for (let k = 1; k <= 3; k++)
                    put(base + k, id, {
                        senderId: k === 3 && i % 5 === 0 ? OWN : id,
                        ...(k === 2 && i % 8 === 0 && { raw_data: { mentions: [{ uid: OWN, pos: 0, len: 2 }] } }),
                    });
                if (i % 3) recordReadWatermark({ threadId: id, msgId: String(base + (i % 4)), ts: base });
            }
        })();
    });

    it("the rows read together say what the single reads say", () => {
        const threads = Array.from({ length: 60 }, (_, i) => ({
            threadId: threadAt(i),
            type: isGroup(i) ? "group" : "dm",
        }));
        const ids = [...threads.map((t) => t.threadId), "no-such"];
        const newest = newestMessagesOf(ids);
        const states = getConvStatesOf(ids);
        for (const id of ids) {
            assert.deepEqual(newest.get(id), [...newestMessages(id, 1)][0]);
            assert.deepEqual(states.get(id) ?? null, getConvState(id) ?? null);
        }
        const many = conversationFields(threads, { ownId: OWN, marks: true });
        threads.forEach((t, i) => {
            const read = getReadStates([t.threadId], OWN).get(t.threadId);
            assert.deepEqual(many[i].read, read);
            assert.deepEqual(many[i].fields, {
                ...conversationDetails(t, { ownId: OWN, read }),
                ...listMarks(t, { ownId: OWN, read }),
            });
        });
        assert.ok(many.some((r) => r.fields.mentioned === true));
        assert.ok(many.some((r) => r.fields.unreadCount === 0) && many.some((r) => r.fields.unreadCount > 0));
    });

    it("a count takes only what follows the mark, by the index alone", () => {
        const plans = [];
        const prepare = db.prepare;
        db.prepare = (sql) => {
            if (/json_each/.test(sql))
                plans.push(
                    ...prepare
                        .call(db, `EXPLAIN QUERY PLAN ${sql}`)
                        .all(OWN, "[]")
                        .map((r) => r.detail),
                );
            return prepare.call(db, sql);
        };
        try {
            getReadStates([threadAt(1)], OWN);
        } finally {
            db.prepare = prepare;
        }
        assert.ok(
            plans.some((p) => /COVERING INDEX idx_messages_unread \(threadId=\? AND <expr>>\?\)/.test(p)),
            plans.join("; "),
        );
    });

    it("the list of all conversations takes the lock a few times, and hands the loop back in between", async () => {
        const handlers = new Map();
        registerTools(
            { registerTool: (name, _meta, h) => handlers.set(name, h) },
            { getOwnId: () => OWN },
            {},
            {},
            {},
            { get: () => null },
        );
        const list = (args) => handlers.get("zalo_list_conversations")(args, {});
        for (const args of [{}, { include: ["state"] }]) {
            let openAtATurn = 0;
            const readBy = new Set();
            const { result, statements, locks } = await cost(async () => {
                const seen = await watchTurns(
                    () => list(args),
                    () => {
                        if (db.inTransaction) openAtATurn++;
                        const { statements } = statementsSoFar();
                        readBy.add(statements);
                        return statements;
                    },
                );
                assert.ok(seen.turns >= CONVERSATIONS / 200 - 1, `${seen.turns} turns of the loop`);
                return seen.result;
            });
            assert.equal(JSON.parse(result.content[0].text).conversations.length, CONVERSATIONS);
            assert.equal(openAtATurn, 0, "no read transaction is open while the loop runs");
            // One stretch of reading and then empty turns would be two.
            assert.ok(readBy.size >= CONVERSATIONS / 200, `statements after ${readBy.size} of the turns`);
            // A slow host makes the slices shorter, at worst one per 25 rows.
            assert.ok(locks <= CONVERSATIONS / 25 + 20, `${locks} locks`);
            assert.ok(statements <= CONVERSATIONS * 3, `${statements} statements`);
        }
    });

    it("a mark set while the list is read is the same in both places of its row", async () => {
        const handlers = new Map();
        registerTools(
            { registerTool: (name, _meta, h) => handlers.set(name, h) },
            { getOwnId: () => OWN },
            {},
            {},
            {},
            { get: () => null },
        );
        // The oldest conversations come in the last slice; this one has a read state.
        const id = threadAt(1);
        const mark = db.prepare("UPDATE conv_state SET unreadMarked = ? WHERE threadId = ?");
        const set = setImmediate(() => mark.run(1, id));
        try {
            const r = await handlers.get("zalo_list_conversations")({ include: ["state"] }, {});
            const row = JSON.parse(r.content[0].text).conversations.find((c) => c.threadId === id);
            assert.deepEqual([row.readState.markedUnread, row.markedUnread], [true, true]);
        } finally {
            clearImmediate(set);
            mark.run(null, id);
        }
    });

    it("the state asked again after a loss reads a thousand conversations in a few statements", async () => {
        const { statements, locks } = await cost(() =>
            refreshAfterLoss({ api: { getOwnId: () => OWN }, ownId: OWN, read: async () => ({}) }),
        );
        assert.ok(locks <= 60, `${locks} locks`);
        assert.ok(statements <= 150, `${statements} statements`);
    });
});

describe("reading together", () => {
    it("takes the lock once, and lets a write in", () => {
        open();
        put(1, "7");
        const from = statementsSoFar();
        const inside = readTogether(() => {
            for (let i = 0; i < 20; i++) getConvState("7");
            return db.inTransaction;
        });
        assert.equal(inside, true);
        assert.equal(statementsSoFar().locks - from.locks, 1);
        readTogether(() => {
            getConvState("7");
            put(2, "7");
            assert.equal(newestMessagesOf(["7"]).get("7").msgId, "2");
        });
        assert.equal(db.inTransaction, false);
        assert.throws(() =>
            readTogether(() => {
                getConvState("7");
                throw new Error("stop");
            }),
        );
        assert.equal(db.inTransaction, false, "an error leaves nothing open");
    });

    describe("with a second connection that sees only what is stored", () => {
        const journal = process.env[SQLITE_JOURNAL_ENV];
        let other;
        let account = 1000000000000000950n;
        beforeEach(() => {
            process.env[SQLITE_JOURNAL_ENV] = "truncate";
            const file = getAccountDbPath(String(account++));
            db = initDb(file);
            for (let i = 1; i <= 30; i++) put(i, "7");
            other = openDatabase(file, { readonly: true });
        });
        afterEach(() => {
            other.close();
            if (journal === undefined) delete process.env[SQLITE_JOURNAL_ENV];
            else process.env[SQLITE_JOURNAL_ENV] = journal;
        });
        const stored = (key) => other.prepare("SELECT value FROM sync_state WHERE key = ?").pluck().get(key);

        it("a walk over rows left open does not keep the transaction, and later writes are stored", () => {
            const rows = readTogether(() => {
                const walk = db.prepare("SELECT * FROM messages").iterate();
                walk.next();
                return walk;
            });
            assert.equal(db.inTransaction, false);
            assert.equal(rows.next().done, true, "the walk is over");
            setSyncState("after", "1");
            assert.equal(stored("after"), "1");
        });

        it("nor does a write tried while a walk is open", () => {
            assert.throws(() =>
                readTogether(() => {
                    for (const row of db.prepare("SELECT * FROM messages").iterate())
                        setSyncState("within", String(row.msgId));
                }),
            );
            assert.equal(db.inTransaction, false);
            setSyncState("after", "2");
            assert.equal(stored("after"), "2");
            assert.equal(stored("within"), undefined);
        });

        it("a write whose walk error is caught inside is told, and what follows it is stored", () => {
            readTogether(() => {
                try {
                    for (const row of db.prepare("SELECT * FROM messages").iterate())
                        setSyncState("within", String(row.msgId));
                } catch {
                    /* the caller goes on */
                }
                setSyncState("then", "3");
            });
            assert.equal(db.inTransaction, false);
            assert.equal(stored("then"), "3");
        });

        it("the reads of a history page write nothing", () => {
            const wrote = [];
            const { prepare } = db;
            db.prepare = (sql) => {
                const stmt = prepare.call(db, sql);
                if (!stmt.readonly) wrote.push(sql);
                return stmt;
            };
            try {
                const rows = [...newestMessages("7", 20)].map((m) => ({ ...m }));
                withReceipts(withReactions(rows, { details: true, ownId: OWN }), {
                    threadId: "7",
                    ownId: OWN,
                    details: true,
                });
                conversationFields([{ threadId: "7", type: "group" }], { ownId: OWN, marks: true });
            } finally {
                delete db.prepare;
                db.prepare = prepare;
            }
            assert.deepEqual(wrote, []);
        });
    });

    it("slices end by time or by number, and none stays open over a pause", async () => {
        open();
        let clock = 0;
        const held = [];
        const out = await readInSlices(
            Array.from({ length: 100 }, (_, i) => i),
            (batch) => {
                clock += 30;
                return batch.map((n) => n * 2);
            },
            { batch: 10, sliceMs: 40, now: () => clock, pause: async () => void held.push(db.inTransaction) },
        );
        assert.deepEqual(out.slice(-2), [196, 198]);
        assert.deepEqual(held, [false, false, false, false]);
    });
});

describe("a name from the messages", () => {
    it("is the newest one also of who wrote a lot, and the index alone says which messages to read", () => {
        open();
        db.transaction(() => {
            // The conversation whose id sorts first holds only the old name; so does their 1-1.
            for (let i = 1; i <= 600; i++) put(i, "1000", { senderId: "300", senderName: "Old" });
            put(650, "300", { senderId: "300", senderName: "Old" });
            for (let i = 660; i <= 690; i++) put(i, "8000", { senderId: "300", senderName: "Between" });
            put(695, "9000", { senderId: "300", senderName: "New" });
            put(696, "9000", { senderId: "300", senderName: "" });
            put(701, "300", { senderId: OWN, senderName: "Me" });
            put(702, "9000", { senderId: "301", senderName: "First" });
            put(703, "9000", { senderId: "301", senderName: "Second" });
        })();
        const asked = [];
        const { prepare } = db;
        db.prepare = (sql) => {
            asked.push(sql);
            return prepare.call(db, sql);
        };
        try {
            assert.equal(getStoredName("300"), "New");
        } finally {
            delete db.prepare;
            db.prepare = prepare;
        }
        const choosing = asked.filter((sql) => /rowid AS r/.test(sql));
        assert.equal(choosing.length, 3);
        for (const sql of choosing) {
            const bound = sql.includes("@id") ? [{ id: "300" }] : Array(sql.split("?").length - 1).fill("1");
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound);
            for (const { detail } of plan)
                if (/^(SEARCH|SCAN) (m|messages)\b/.test(detail)) assert.match(detail, /USING COVERING INDEX/);
        }
        // Their newest message in the 1-1 wins where it is the newest of all.
        put(800, "300", { senderId: "300", senderName: "Newest" });
        assert.equal(getStoredName("300"), "Newest");
        assert.equal(getStoredName("301"), "Second", "the newest of all they wrote");
        assert.equal(getStoredName("302"), null);
        setContactName("300", "Contact");
        assert.equal(getStoredName("300"), "Contact");
    });
});

describe("the index of the stickers each person sent", () => {
    const sticker = (id) => ({ content: { id, catId: 5, type: 7 } });
    const sent = (excluded) => recentStickers(OWN, excluded).map((r) => r.stickerId);

    it("answers as the messages do, before and after it is built, and follows them", () => {
        open();
        const add = (id, over) => put(id, "7", { type: "sticker", raw_data: sticker(id), senderId: OWN, ...over });
        add(1);
        add(2, { senderId: "0" });
        add(3, { senderId: "200" });
        assert.equal(stickerIndexReady(), false, "opening a database builds nothing");
        assert.deepEqual(sent(), ["2", "1"]);
        assert.equal(buildStickerIndex({ sliceRows: 1 }), true);
        add(4); // while it is built: the trigger's
        for (let i = 0; buildStickerIndex({ sliceRows: 1 }); i++) assert.ok(i < 50, "it comes to an end");
        assert.equal(stickerIndexReady(), true);
        assert.deepEqual(sent(), ["4", "2", "1"]);
        add(5, { threadId: "8" });
        assert.deepEqual(sent(["8"]), ["4", "2", "1"]);
        markMessageRecalled("4", Date.now(), { reason: "delete-for-me" });
        assert.deepEqual(sent(), ["5", "2", "1"]);
    });

    it("ordinary pictures take no place from the stickers", () => {
        open();
        put(1, "7", { type: "sticker", raw_data: sticker(1), senderId: OWN });
        const pictures = () =>
            db.transaction(() => {
                for (let i = 2; i <= 400; i++)
                    put(i, "7", { type: "photo", senderId: OWN, raw_data: { content: { params: '{"x":"a.webp"}' } } });
            })();
        pictures();
        assert.deepEqual(sent(), ["1"]);
        while (buildStickerIndex());
        assert.deepEqual(sent(), ["1"]);
    });

    it("goes on where it was after the database was closed in the middle", () => {
        open();
        const file = db.name;
        for (let i = 1; i <= 9; i++) put(i, "7", { type: "sticker", raw_data: sticker(i), senderId: OWN });
        for (let i = 0; i < 4; i++) assert.equal(buildStickerIndex({ sliceRows: 2 }), true);
        closeDb();
        db = initDb(file);
        assert.equal(stickerIndexReady(), false);
        put(10, "7", { type: "sticker", raw_data: sticker(10), senderId: OWN });
        let steps = 0;
        while (buildStickerIndex({ sliceRows: 2 })) steps++;
        assert.ok(steps <= 8, `${steps} more steps`);
        assert.deepEqual(sent(), ["10", "9", "8", "7", "6", "5", "4", "3", "2", "1"]);
    });

    it("a database another process holds delays the builder and does not end it", { timeout: 60_000 }, async () => {
        open();
        for (let i = 1; i <= 5; i++) put(i, "7", { type: "sticker", raw_data: sticker(i), senderId: OWN });
        db.exec("BEGIN IMMEDIATE");
        let met;
        const waits = new Promise((resolve) => (met = resolve));
        const lines = [];
        const builder = startSearchIndexBuilder({
            busyMs: 20,
            log: (line) => {
                lines.push(line);
                if (/another process holds/.test(line)) met();
            },
        });
        const alive = setInterval(() => {}, 50); // the builder's thread keeps nothing alive
        try {
            await waits;
            db.exec("COMMIT");
            assert.equal(await builder.ready, true);
            assert.equal(await builder.queue, true);
            assert.equal(await builder.gallery, true);
            assert.equal(stickerIndexReady(), true);
            assert.deepEqual(sent(), ["5", "4", "3", "2", "1"]);
            assert.ok(!lines.some((l) => /could not be built/.test(l)), lines.join("\n"));
        } finally {
            clearInterval(alive);
            if (db.inTransaction) db.exec("COMMIT");
            await resetSearchIndexBuilder();
        }
    });

    it("reads a few rows of an account that wrote many messages", async () => {
        open();
        db.transaction(() => {
            for (let i = 1; i <= 3000; i++) put(i, "7", { senderId: OWN });
            for (let i = 1; i <= 40; i++)
                put(i * 50 + 5000, "7", { type: "sticker", raw_data: sticker(i), senderId: OWN });
        })();
        while (buildStickerIndex());
        const { result, statements, locks } = await cost(() => recentStickers(OWN));
        assert.equal(result.length, 12);
        assert.equal(result[0].stickerId, "40");
        assert.equal(locks, 1);
        assert.ok(statements <= 12, `${statements} statements`);
        const plan = db
            .prepare(
                "EXPLAIN QUERY PLAN SELECT msgId FROM message_stickers WHERE senderId = ? AND picture = ? AND timestamp <= ? ORDER BY timestamp DESC, msgId DESC",
            )
            .all(OWN, 0, 1)
            .map((r) => r.detail)
            .join("; ");
        assert.match(plan, /SEARCH message_stickers USING PRIMARY KEY/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
    });
});

describe("what a stall names", () => {
    it("the tool with its action, and its statements also after an await; never an argument", async () => {
        open();
        takeWork();
        const wrap = loopWorkMiddleware().wrap;
        const meta = { inputSchema: { shape: { action: { options: ["list", "pinned"] } } } };
        const handler = wrap(
            "zalo_conversation",
            async () => {
                await null;
                for (let i = 0; i < 120; i++) getConvState("7");
            },
            meta,
        );
        await handler({ action: "pinned", threadId: "secret-id" });
        await handler({ action: "secret-action" });
        const taken = takeWork();
        assert.deepEqual(taken.work.map((w) => [w.name, w.statements]).sort(), [
            ["zalo_conversation pinned", 120],
            ["zalo_conversation", 120],
        ]);
        const line = describeWork(taken);
        assert.match(line, /zalo_conversation pinned \(120 statements, \d+\.\d s in the database\)/);
        assert.match(line, /most often SELECT conv_state \(240 times\)/);
        assert.doesNotMatch(line, /secret/);
        assert.equal(describeWork(takeWork()), "", "taken once");
    });

    it("a job by its fixed name, and a write by what it stores", () => {
        open();
        takeWork();
        working("the storage pass", () => getConvState("7"));
        assert.deepEqual(
            takeWork().work.map((w) => w.name),
            ["the storage pass"],
        );
    });
});
