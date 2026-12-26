/**
 * getAttachmentMessages across all conversations: the download queue read a page at a time, newest first. With hundreds
 * of thousands of attachments every page used to read and sort all of them.
 */
import "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureSearchIndex, getAttachmentMessages, initDb, insertMessage, upsertThread } from "../../src/core/db.js";

const DIR = mkdtempSync(join(tmpdir(), "zalo-attach-pages-"));
let db;
before(() => {
    db = initDb(join(DIR, "zalo.db"));
    for (const t of ["t1", "t2"]) upsertThread({ threadId: t, type: "group", name: t, lastUpdate: 1 });
    for (let i = 0; i < 60; i++) {
        insertMessage({
            msgId: String(1000 + i),
            threadId: i % 2 ? "t1" : "t2",
            senderId: "9",
            senderName: "a",
            text: "",
            // Three messages share each time, so a page can end in the middle of a tie.
            timestamp: 5000 + Math.floor(i / 3),
            type: "photo",
            raw_data: { attachments: [{ kind: "photo", url: `https://x.example/${i}` }] },
            has_attachment: i % 5 !== 0,
        });
    }
});
after(() => {
    db.close();
    rmSync(DIR, { recursive: true, force: true });
});

const pages = (size, over = {}) => {
    const out = [];
    for (let before = null; ;) {
        const page = getAttachmentMessages({ limit: size, before, ...over });
        out.push(...page.map((r) => r.msgId));
        if (page.length < size) return out;
        before = page.at(-1);
    }
};

describe("the download queue in pages", () => {
    const every = Array.from({ length: 60 }, (_, i) => i)
        .filter((i) => i % 5 !== 0)
        .map((i) => String(1000 + i))
        .reverse();

    it("gives every attachment once, newest first, whatever the page size", () => {
        for (const size of [1, 2, 7, 100]) assert.deepEqual(pages(size), every);
        const t1 = every.filter((id) => Number(id) % 2);
        assert.deepEqual(pages(4, { threadId: "t1" }), t1);
        assert.deepEqual(
            getAttachmentMessages({ msgIds: ["1001", "1005"] }).map((r) => r.msgId),
            ["1001"],
        );
    });

    it("reads a page across all conversations from the time index, without sorting", () => {
        assert.equal(ensureSearchIndex().ready, true);
        for (const size of [2, 7]) assert.deepEqual(pages(size), every);
        const prepare = db.prepare.bind(db);
        const seen = [];
        db.prepare = (sql) => (seen.push(sql), prepare(sql));
        try {
            getAttachmentMessages({ limit: 5, before: { timestamp: 5010, msgId: "1030" } });
        } finally {
            db.prepare = prepare;
        }
        const sql = seen.find((x) => /ORDER BY timestamp DESC/.test(x));
        const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(5010, 5010, "1030", 5)
            .map((r) => r.detail)
            .join("; ");
        assert.match(plan, /SEARCH messages USING INDEX idx_messages_ts/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
    });
});
