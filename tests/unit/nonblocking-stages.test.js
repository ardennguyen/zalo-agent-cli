/**
 * Work a daemon does beside its live handling never holds its event loop (the socket, live messages and MCP calls run
 * on it): the search index is built in a worker, a large "delete conversation" is applied in steps, the media
 * downloader keeps its dead links and conversation names in memory between live attachments, a reaction page is one
 * commit, and a sender's rows are filled in bounded steps. Every id and text is made up.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { mkdirSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import {
    checkpointDb,
    configureSearchIndex,
    countThreadUpTo,
    deleteThreadChunkUpTo,
    ensureSearchIndex,
    fillOpaqueSender,
    getMessageById,
    getReactions,
    getThreadNamesOf,
    initDb,
    insertMessage,
    runInTransaction,
    setWalAutocheckpoint,
    upsertThread,
    walStep,
    walStepStats,
} from "../../src/core/db.js";
import { awaitSearchIndex, resetSearchIndexBuilder, startSearchIndexBuilder } from "../../src/core/search-index.js";
import { searchPage } from "../../src/core/search.js";
import {
    CLEAR_CHUNK,
    clearConversationUpTo,
    settleConversationClears,
    storeLiveReaction,
} from "../../src/core/live-store.js";
import { DEAD_LINKS_FILE, openDeadLinks, openDeadLinksCached } from "../../src/core/sync-v2/dead-links.js";
import { drainReactions } from "../../src/core/sync-v2/reactions.js";
import { FILL_CHUNK, fillInSlices, stepPause, yieldLoop } from "../../src/core/sync-v2/slices.js";
import { runNameWrites } from "../../src/core/sync-v2/store-core.js";
import { fillDeferredNames, queueDeferredNames } from "../../src/core/sync-v2/deferred-names.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { countCommits } from "../helpers/commit-count.js";
import { assertInSteps, watchTurns } from "../helpers/loop-watch.js";

const T = Date.UTC(2026, 9, 1);
let seq = 0;
const freshId = () => String(1000000000000000500n + BigInt(++seq));

/** A fresh account database with `rows` messages in `threadId` (one transaction), and its handle. */
function account(
    rows,
    { threadId = "1000000000000000401", senderId = "1000000000000000402", text = (i) => `hello ${i}` } = {},
) {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(dir, { recursive: true });
    const db = initDb(getAccountDbPath(id));
    runInTransaction(() => {
        upsertThread({ threadId, type: "group", name: "Synthetic group", lastUpdate: T });
        for (let i = 0; i < rows; i++) {
            insertMessage({
                msgId: `${id.slice(-6)}${100000 + i}`,
                threadId,
                senderId,
                senderName: "",
                text: text(i),
                timestamp: T + i,
                type: "text",
            });
        }
    });
    // The seeding's large WAL is checkpointed here, not by the first commit of the stage under the probe.
    checkpointDb();
    return { id, dir, db, threadId, senderId };
}

/** The rows of one `messages` condition, read afresh at every call: a progress for {@link watchTurns}. */
const counter = (db, where, ...params) => {
    const st = db.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`);
    return () => st.get(...params).n;
};

before(() => assertSandboxed(CONFIG_DIR));
after(() => configureSearchIndex({ budgetMs: 2000 }));

describe("the search index is built beside the daemon", () => {
    after(() => resetSearchIndexBuilder());

    it("in a worker, a step at a time: the loop is never held, a search meanwhile waits, then finds", async () => {
        const text = (i) => (i === 1234 ? "the rare word zephyrine" : `chào bạn ${i}`);
        const a = account(10_000, { text });
        // Rows an older engine wrote: no fold yet, no index.
        a.db.exec("UPDATE messages SET text_norm = NULL");
        a.db.exec("DELETE FROM sync_state WHERE key IN ('searchIndexReady', 'searchIndexCursor')");
        assert.equal(ensureSearchIndex({ budgetMs: 0 }).ready, false);

        let refused = null;
        // What this thread's connection writes meanwhile: built inline, every row of the index would be its own.
        const written = a.db.prepare("SELECT total_changes() AS n");
        const watched = await watchTurns(
            async () => {
                const b = startSearchIndexBuilder({});
                // A search that comes while it is built waits (here: too briefly) and is refused, never building inline.
                refused = await awaitSearchIndex({ timeoutMs: 1 }).then(
                    () => null,
                    (e) => e,
                );
                return b.ready;
            },
            () => written.get().n,
        );
        assert.equal(watched.result, true, "the builder finished");
        assert.equal(refused?.code, "SEARCH_INDEX_BUILDING");
        assert.equal(watched.done, 0, "the main thread wrote none of the index: the worker did");
        assert.ok(watched.turns > 1, "the loop came round while it was built");
        assert.equal(ensureSearchIndex({ budgetMs: 0 }).ready, true, "the main connection sees it complete");
        await awaitSearchIndex();
        const page = searchPage({ query: "zephyrine" });
        assert.equal(page.count, 1);
        assert.equal(page.hits[0].row.text, "the rare word zephyrine");
        assert.equal(searchPage({ query: "chao ban 9999" }).count, 1, "folded search finds an accented row");
    });
});

describe("a large delete conversation is applied in steps", () => {
    it("the marker at once, the rows a chunk at a time; the loop is never held", async () => {
        const rows = 10_000;
        const a = account(rows);
        // A message after the cut stays.
        insertMessage({
            msgId: "77000001",
            threadId: a.threadId,
            senderId: a.senderId,
            text: "after",
            timestamp: T + 150_000,
            type: "text",
        });
        const left = counter(a.db, "threadId = ? AND timestamp <= ?", a.threadId, T + rows);
        const watched = await watchTurns(
            async () => {
                const r = clearConversationUpTo({ threadId: a.threadId, at: T + rows });
                // Nothing at or before the cut is stored again, from the moment of the delete.
                const late = insertMessage({
                    msgId: "77000002",
                    threadId: a.threadId,
                    senderId: a.senderId,
                    text: "old",
                    timestamp: T + 5,
                    type: "text",
                });
                await settleConversationClears();
                return { r, late };
            },
            () => -left(),
        );
        assert.equal(watched.result.r.deleted, rows);
        assert.equal(watched.result.r.inSteps, true);
        assert.equal(watched.result.late.changes, 0, "the delete marker was raised at once");
        assert.equal(countThreadUpTo(a.threadId, T + rows), 0, "every message at or before the cut is gone");
        assert.ok(getMessageById("77000001"), "the message after the cut stays");
        assertInSteps("a delete of a large conversation", watched, { total: rows, atMost: CLEAR_CHUNK });
    });

    it("a small one is applied at once, as before", () => {
        const a = account(50);
        const r = clearConversationUpTo({ threadId: a.threadId, at: T + 100 });
        assert.equal(r.deleted, 50);
        assert.equal(r.inSteps, undefined);
        assert.equal(countThreadUpTo(a.threadId, T + 100), 0);
    });
});

describe("the media downloader's per-call reads are kept in memory", () => {
    it("the dead-link list is read once while its file is unchanged, and again when it changed", async () => {
        const a = account(1);
        const media = `${a.dir}/media`;
        const scope = scopeOfDir(a.dir);
        const first = openDeadLinksCached(media, scope);
        for (let i = 0; i < 2000; i++) first.add(`https://cdn.invalid/dead/${i}.jpg`);
        first.flush();
        // Every read of the list's file, counted.
        let reads = 0;
        const { readFileSync } = fs;
        fs.readFileSync = (file, ...rest) => {
            if (String(file).endsWith(DEAD_LINKS_FILE)) reads++;
            return readFileSync(file, ...rest);
        };
        syncBuiltinESMExports();
        const handles = [];
        try {
            openDeadLinks(media, scope);
            assert.ok(reads > 0, "the count sees a list that is read");
            reads = 0;
            for (let i = 0; i < 200; i++) handles.push(openDeadLinksCached(media, scope));
        } finally {
            fs.readFileSync = readFileSync;
            syncBuiltinESMExports();
        }
        assert.equal(reads, 0, "200 opens of an unchanged list read the file no more");
        assert.ok(
            handles.every((h) => h === first),
            "the same list",
        );
        assert.ok(first.has("https://cdn.invalid/dead/1999.jpg"));
        // Another process writes the file: it is read again, with what that process added.
        const elsewhere = openDeadLinks(media, scope);
        elsewhere.add("https://cdn.invalid/dead/elsewhere.jpg");
        elsewhere.flush();
        const again = openDeadLinksCached(media, scope);
        assert.notEqual(again, first);
        assert.ok(again.has("https://cdn.invalid/dead/elsewhere.jpg"));
    });

    it("a run for one conversation reads that conversation's name only", () => {
        const a = account(1);
        upsertThread({ threadId: "1000000000000000403", type: "group", name: "Another", lastUpdate: T });
        const names = getThreadNamesOf([a.threadId]);
        assert.deepEqual([...names.keys()], [a.threadId]);
        assert.equal(names.get(a.threadId).name, "Synthetic group");
    });
});

describe("a reaction page is one commit", () => {
    it("every reaction of a page is written inside one transaction, and the drain's counts are kept", async () => {
        const pageOf = (a) =>
            Array.from({ length: 2000 }, (_, i) => ({
                threadId: a.threadId,
                data: {
                    uidFrom: "1000000000000000404",
                    ts: T + i,
                    content: JSON.stringify({
                        rMsg: [{ gMsgID: `${a.id.slice(-6)}${100000 + i}` }],
                        rIcon: "/-heart",
                        rType: 0,
                    }),
                },
            }));
        const serving = (reactions) => {
            const l = new EventEmitter();
            l.asked = 0;
            l.requestOldReactions = (threadType) => {
                l.asked++;
                setImmediate(() => l.emit("old_reactions", threadType === 0 ? reactions : [], threadType !== 0));
            };
            return l;
        };
        const one = account(20);
        const each = await countCommits(one.db, () => {
            for (const reaction of pageOf(one).slice(0, 20)) storeLiveReaction(reaction, { source: "backlog" });
        });
        assert.equal(each.commits, 20, "the count sees every commit: one per reaction, stored one by one");
        const a = account(2000);
        const listener = serving(pageOf(a));
        const pages = [];
        const watched = await countCommits(a.db, () =>
            drainReactions({
                listener,
                timeoutMs: 2000,
                onProgress: (p) => {
                    if (p.phase === "page") pages.push(p);
                },
            }),
        );
        const kept = getReactions({ threadId: a.threadId, limit: 5000 }).length;
        assert.equal(listener.asked, 2);
        assert.equal(watched.result.stored, 2000);
        assert.equal(kept, 2000, "every reaction is stored");
        assert.equal(pages.length, 2, "a page per thread type");
        assert.equal(watched.commits, 1, "one commit for the page of 2,000 (the other type's page is empty)");
    });

    it("the protocol layer runs each page's writes through the hook it is given", async () => {
        const { drainReactionBacklog } = await import("../../src/zalo/listener/reactions.js");
        const listener = new EventEmitter();
        const page = Array.from({ length: 5 }, (_, i) => ({
            data: { content: JSON.stringify({ rIcon: "/-ok", rMsg: [{ gMsgID: String(i + 1) }] }) },
        }));
        listener.requestOldReactions = (threadType) =>
            setImmediate(() => listener.emit("old_reactions", threadType === 0 ? page : [], threadType !== 0));
        let open = false;
        let pages = 0;
        const outside = [];
        const stats = await drainReactionBacklog({
            listener,
            timeoutMs: 1000,
            inOnePage: (write) => {
                pages++;
                open = true;
                write();
                open = false;
            },
            store: (r) => {
                if (!open) outside.push(r);
                return { stored: true };
            },
        });
        assert.equal(pages, 2, "one call per page (one page per thread type)");
        assert.deepEqual(outside, [], "no write outside the hook");
        assert.equal(stats.stored, 5);
    });
});

describe("a sender's rows are filled in bounded steps", () => {
    it("fills a sender of 10,000 rows a chunk at a time, the loop handed back", async () => {
        const opaque = "VNOISED0000000000000000000000091";
        const rows = 10_000;
        const a = account(rows, { senderId: opaque });
        // A step lasts STORE_SLICE_MS; with no time at all a step is one chunk, whatever the host's speed.
        const watched = await watchTurns(
            () =>
                runNameWrites("opaqueSenders", [[opaque, { id: "1000000000000000405", name: "Filled In" }]], {
                    sliceMs: 0,
                }),
            counter(a.db, "senderId = ?", "1000000000000000405"),
        );
        const row = getMessageById(`${a.id.slice(-6)}${100000 + rows - 1}`);
        assert.equal(row.senderId, "1000000000000000405");
        assert.equal(row.senderName, "Filled In");
        assert.equal(watched.result.errors, 0);
        assertInSteps("the rows of one sender", watched, { total: rows, atMost: FILL_CHUNK });
    });

    it("an item that fills a whole step is filled again until it is done, and one that fails is skipped", async () => {
        const calls = [];
        let left = 12;
        const errors = [];
        const out = await fillInSlices(
            ["big", "bad", "small"],
            (item, limit) => {
                calls.push(item);
                if (item === "bad") throw new Error("no");
                if (item === "small") return 1;
                const n = Math.min(limit, left);
                left -= n;
                return n;
            },
            { limit: 5, onError: (e, item) => errors.push(item), now: () => 0, sliceMs: 1 },
        );
        assert.deepEqual(calls, ["big", "big", "big", "bad", "small"]);
        assert.equal(out.changed, 13);
        assert.deepEqual(errors, ["bad"]);
    });

    it("the deferred fill-in takes the same bounded steps", async () => {
        const opaque = "VNOISED0000000000000000000000092";
        const a = account(3000, { senderId: opaque });
        queueDeferredNames(a.dir, { opaque: [opaque], uids: [] });
        const r = await fillDeferredNames({}, a.dir, {
            resolveUsers: async () => new Map([[opaque, { id: "1000000000000000406", name: "Later" }]]),
        });
        assert.equal(r.filled, 3000);
        assert.equal(getMessageById(`${a.id.slice(-6)}${100000}`).senderName, "Later");
    });
});

describe("stepped work writes the WAL back in small steps", () => {
    // SQLite checkpoints the WAL inside the commit that takes it past 1000 pages, on the committing thread: 200-380 ms
    // in one stretch, every ~16 steps of a delete. Stepped work now checkpoints PASSIVE between its steps (stepPause),
    // each step's pages only. Both ways run with SQLite's automatic checkpoints on, as a daemon's connection has them.
    // The log's file never shrinks, so its size at the end says whether it ever reached those 1000 pages.
    const AUTOCHECKPOINT_PAGES = 1000;
    const walPages = (db) =>
        Math.floor(statSync(`${db.name}-wal`).size / (Number(db.pragma("page_size", { simple: true })) + 24));

    it("a large delete conversation: the WAL never reaches the size SQLite checkpoints in one stretch", async () => {
        const rows = 20_000;
        // The old way, on a twin: the same 500-row chunks with the loop handed back, and SQLite checkpointing.
        const twin = account(rows);
        for (;;) {
            await yieldLoop();
            if (deleteThreadChunkUpTo(twin.threadId, T + rows, CLEAR_CHUNK).deleted < CLEAR_CHUNK) break;
        }
        const older = walPages(twin.db);
        assert.ok(older >= AUTOCHECKPOINT_PAGES, `this much work reaches SQLite's own checkpoint (${older} pages)`);
        const a = account(rows);
        walStepStats({ reset: true });
        const r = clearConversationUpTo({ threadId: a.threadId, at: T + rows });
        await settleConversationClears();
        const steps = walStepStats({ reset: true });
        assert.equal(r.inSteps, true);
        assert.equal(countThreadUpTo(a.threadId, T + rows), 0);
        assert.ok(steps.steps >= rows / CLEAR_CHUNK, `a checkpoint step after each chunk (${steps.steps})`);
        const newer = walPages(a.db);
        console.error(`[loop] WAL of a delete of ${rows} messages: ${older} pages the old way, ${newer} in steps`);
        assert.ok(
            newer < AUTOCHECKPOINT_PAGES,
            `each step wrote back its own pages only (${newer} pages at most, ${older} the old way)`,
        );
        // Nothing is left behind: a last step finds every page of the WAL already in the database file.
        const last = walStep();
        assert.equal(last.checkpointed, last.log, "the WAL is written back in full: no reader or writer held it");
    });

    it("a fill of 60,000 rows takes a checkpoint step between its steps", async () => {
        const opaque = "VNOISED0000000000000000000000093";
        account(60_000, { senderId: opaque });
        walStepStats({ reset: true });
        const r = await fillInSlices([opaque], (id, limit) =>
            fillOpaqueSender(id, "1000000000000000407", "N", { limit }),
        );
        const steps = walStepStats({ reset: true });
        assert.equal(r.changed, 60_000);
        assert.ok(steps.steps >= 1, `checkpointed between steps (${steps.steps})`);
    });

    it("leaves the checkpoints to a restore's store worker while it has turned them off here", async () => {
        account(10);
        const was = setWalAutocheckpoint(0);
        try {
            assert.equal(walStep(), null, "the main connection copies none of the worker's pages");
            assert.notEqual(walStep({ always: true }), null, "the store worker's own steps always run");
        } finally {
            setWalAutocheckpoint(was);
        }
        walStepStats({ reset: true });
        await stepPause();
        assert.equal(walStepStats().steps, 1);
    });
});
