/**
 * The index of the attachment download queue (src/core/db.js `getAttachmentMessages`): opening a database never builds
 * it, the queue is read the old way until it exists, the daemon's index builder makes it once beside the search index,
 * and both ways give the same rows in the same order. Every id is made up.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import {
    buildQueueIndex,
    clearSyncState,
    closeDb,
    ensureSearchIndex,
    getAttachmentMessages,
    initDb,
    insertMessage,
    queueIndexReady,
    runInTransaction,
    setMessageLocalPath,
    storedOpaqueIdsNoted,
} from "../../src/core/db.js";
import { resetSearchIndexBuilder, startSearchIndexBuilder } from "../../src/core/search-index.js";

const T = Date.UTC(2026, 9, 1);
let seq = 0;

/** 300 messages, three to a millisecond so pages end inside a tie; every second has a file, some downloaded or gone. */
function account() {
    const id = String(1000000000000000700n + BigInt(++seq));
    mkdirSync(getAccountDir(id), { recursive: true });
    const db = initDb(getAccountDbPath(id));
    runInTransaction(() => {
        for (let i = 0; i < 300; i++) {
            const msgId = String(5000 + ((i * 7) % 300));
            insertMessage({
                msgId,
                threadId: `t${i % 3}`,
                senderId: "1",
                text: "",
                timestamp: T + Math.floor(i / 3),
                type: i % 2 ? "photo" : "text",
                has_attachment: i % 2 === 1,
                raw_data: {},
            });
            if (i % 10 === 1) setMessageLocalPath(msgId, `/made/up/${i}.jpg`);
        }
        db.exec("UPDATE messages SET mediaGoneAt = 1 WHERE has_attachment = 1 AND CAST(msgId AS INTEGER) % 13 = 0");
        db.exec("UPDATE messages SET mediaPrunedAt = 1 WHERE has_attachment = 1 AND CAST(msgId AS INTEGER) % 17 = 0");
    });
    return db;
}

/** Every page of the queue, as the downloader walks it. */
function walk(o = {}) {
    const out = [];
    let before;
    for (;;) {
        const page = getAttachmentMessages({ limit: 7, onlyMissing: true, before, ...o });
        out.push(...page.map((m) => m.msgId));
        if (page.length < 7) return out;
        before = page.at(-1);
    }
}

describe("the download queue's index", () => {
    before(() => assertSandboxed(CONFIG_DIR));
    let db;
    beforeEach(() => (db = account()));
    afterEach(() => resetSearchIndexBuilder());

    it("is not built when a database opens, and the queue is read without it", () => {
        assert.equal(queueIndexReady(), false);
        assert.ok(walk().length > 50);
        assert.equal(queueIndexReady(), false, "reading does not build it");
    });

    it("gives the same rows in the same order, whole, in a period and in one conversation", () => {
        const shapes = [{}, { since: T + 40 }, { until: T + 60 }, { threadId: "t1" }];
        const old = shapes.map((o) => walk(o));
        buildQueueIndex();
        assert.equal(queueIndexReady(), true);
        assert.deepEqual(
            shapes.map((o) => walk(o)),
            old,
        );
        assert.equal(new Set(old[0]).size, old[0].length, "no row twice across the pages");
    });

    it("the queue really reads it, in order, with no sort", () => {
        buildQueueIndex();
        const prepare = db.prepare;
        const asked = [];
        db.prepare = function (sql) {
            asked.push(sql);
            return prepare.call(this, sql);
        };
        try {
            getAttachmentMessages({ limit: 7, onlyMissing: true, before: { timestamp: T + 50, msgId: "5100" } });
        } finally {
            delete db.prepare;
        }
        const sql = asked.find((s) => /FROM messages/.test(s));
        const holes = (sql.match(/\?/g) ?? []).length;
        const plan = db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...Array(holes).fill(1))
            .map((r) => r.detail)
            .join("; ");
        assert.match(plan, /SEARCH messages USING INDEX idx_messages_queue \(timestamp<\?\)/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
    });

    it("the daemon's builder makes it after the search index, and also when only it is missing", async () => {
        const first = startSearchIndexBuilder({ log: () => {} });
        assert.equal(await first.ready, true);
        assert.equal(await first.queue, true);
        assert.equal(queueIndexReady(), true);
        await resetSearchIndexBuilder();

        db.exec("DROP INDEX idx_messages_queue");
        const file = db.name;
        closeDb();
        const reopened = initDb(file);
        assert.equal(queueIndexReady(), false);
        assert.equal(ensureSearchIndex({ budgetMs: 0 }).ready, true);
        const again = startSearchIndexBuilder({ log: () => {} });
        assert.equal(again.state().state, "ready", "searches do not wait for the queue's index");
        assert.equal(await again.queue, true);
        assert.equal(queueIndexReady(), true);
        db = reopened;
    });

    it("the daemon's builder also starts when only the pass over the phone's ids is not done", async () => {
        const alive = setInterval(() => {}, 50); // the builder's thread keeps nothing alive
        try {
            assert.equal(await startSearchIndexBuilder({ log: () => {} }).gallery, true);
            await resetSearchIndexBuilder();
            assert.equal(storedOpaqueIdsNoted(), true);
            clearSyncState("opaqueIdsNoted");
            assert.equal(await startSearchIndexBuilder({ log: () => {} }).gallery, true);
            assert.equal(storedOpaqueIdsNoted(), true);
        } finally {
            clearInterval(alive);
        }
    });
});
