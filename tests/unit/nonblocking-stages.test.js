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
import { mkdirSync } from "node:fs";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import {
    configureSearchIndex,
    countThreadUpTo,
    ensureSearchIndex,
    fillOpaqueSender,
    getMessageById,
    getReactions,
    getThreadNamesOf,
    initDb,
    insertMessage,
    runInTransaction,
    upsertThread,
} from "../../src/core/db.js";
import { awaitSearchIndex, resetSearchIndexBuilder, startSearchIndexBuilder } from "../../src/core/search-index.js";
import { searchPage } from "../../src/core/search.js";
import { clearConversationUpTo, settleConversationClears } from "../../src/core/live-store.js";
import { openDeadLinks, openDeadLinksCached } from "../../src/core/sync-v2/dead-links.js";
import { drainReactions } from "../../src/core/sync-v2/reactions.js";
import { fillInSlices } from "../../src/core/sync-v2/slices.js";
import { runNameWrites } from "../../src/core/sync-v2/store-core.js";
import { fillDeferredNames, queueDeferredNames } from "../../src/core/sync-v2/deferred-names.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { LOOP_STALL_LIMIT_MS, STAGE_STALL_LIMIT_MS, watchLoop } from "../helpers/loop-watch.js";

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
    return { id, dir, db, threadId, senderId };
}

before(() => assertSandboxed(CONFIG_DIR));
after(() => configureSearchIndex({ budgetMs: 2000 }));

describe("the search index is built beside the daemon", () => {
    after(() => resetSearchIndexBuilder());

    it("in a worker, a step at a time: the loop is never held, a search meanwhile waits, then finds", async () => {
        const text = (i) => (i === 12_345 ? "the rare word zephyrine" : `chào bạn ${i}`);
        // The old way, on a twin, measured on the same host: the whole build inline.
        const twin = account(30_000, { text });
        twin.db.exec("UPDATE messages SET text_norm = NULL");
        twin.db.exec("DELETE FROM sync_state WHERE key IN ('searchIndexReady', 'searchIndexCursor')");
        const inline = await watchLoop(() => ensureSearchIndex({ budgetMs: Infinity }));
        const a = account(30_000, { text });
        // Rows an older engine wrote: no fold yet, no index.
        a.db.exec("UPDATE messages SET text_norm = NULL");
        a.db.exec("DELETE FROM sync_state WHERE key IN ('searchIndexReady', 'searchIndexCursor')");
        assert.equal(ensureSearchIndex({ budgetMs: 0 }).ready, false);

        let refused = null;
        const watched = await watchLoop(async () => {
            const b = startSearchIndexBuilder({});
            // A search that comes while it is built waits (here: too briefly) and is refused, never building inline.
            refused = await awaitSearchIndex({ timeoutMs: 1 }).then(
                () => null,
                (e) => e,
            );
            return b.ready;
        });
        console.error(
            `[loop] search index of 30,000 messages: built inline the loop was held ${inline.maxMs.toFixed(0)} ms, ` +
                `in a worker ${watched.maxMs.toFixed(0)} ms`,
        );
        assert.equal(watched.result, true, "the builder finished");
        assert.equal(refused?.code, "SEARCH_INDEX_BUILDING");
        assert.ok(watched.maxMs < STAGE_STALL_LIMIT_MS, `the loop was held ${watched.maxMs.toFixed(0)} ms`);
        assert.ok(
            watched.maxMs < inline.maxMs / 2,
            `in a worker the loop was held ${watched.maxMs.toFixed(0)} ms, inline ${inline.maxMs.toFixed(0)} ms`,
        );
        assert.equal(ensureSearchIndex({ budgetMs: 0 }).ready, true, "the main connection sees it complete");
        await awaitSearchIndex();
        const page = searchPage({ query: "zephyrine" });
        assert.equal(page.count, 1);
        assert.equal(page.hits[0].row.text, "the rare word zephyrine");
        assert.equal(searchPage({ query: "chao ban 29999" }).count, 1, "folded search finds an accented row");
    });
});

describe("a large delete conversation is applied in steps", () => {
    it("the marker at once, the rows a chunk at a time; the loop is never held", async () => {
        const a = account(20_000);
        // A message after the cut stays.
        insertMessage({
            msgId: "77000001",
            threadId: a.threadId,
            senderId: a.senderId,
            text: "after",
            timestamp: T + 50_000,
            type: "text",
        });
        const watched = await watchLoop(async () => {
            const r = clearConversationUpTo({ threadId: a.threadId, at: T + 20_000 });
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
        });
        console.error(`[loop] a delete of 20,000 messages in steps: loop held ${watched.maxMs.toFixed(0)} ms`);
        assert.equal(watched.result.r.deleted, 20_000);
        assert.equal(watched.result.r.inSteps, true);
        assert.equal(watched.result.late.changes, 0, "the delete marker was raised at once");
        assert.equal(countThreadUpTo(a.threadId, T + 20_000), 0, "every message at or before the cut is gone");
        assert.ok(getMessageById("77000001"), "the message after the cut stays");
        assert.ok(watched.maxMs < LOOP_STALL_LIMIT_MS, `the loop was held ${watched.maxMs.toFixed(0)} ms`);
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
        for (let i = 0; i < 20_000; i++) first.add(`https://cdn.invalid/dead/${i}.jpg`);
        first.flush();
        const watched = await watchLoop(async () => {
            const handles = [];
            for (let i = 0; i < 200; i++) handles.push(openDeadLinksCached(media, scope));
            return handles;
        });
        assert.ok(
            watched.result.every((h) => h === first),
            "the same list, not read again",
        );
        assert.ok(first.has("https://cdn.invalid/dead/19999.jpg"));
        assert.ok(watched.maxMs < LOOP_STALL_LIMIT_MS);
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
        const a = account(2000);
        const reactions = Array.from({ length: 2000 }, (_, i) => ({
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
        const listener = new EventEmitter();
        let asked = 0;
        listener.requestOldReactions = (threadType) => {
            asked++;
            setImmediate(() => listener.emit("old_reactions", threadType === 0 ? reactions : [], threadType !== 0));
        };
        const commits = [];
        const watched = await watchLoop(() =>
            drainReactions({
                listener,
                timeoutMs: 2000,
                onProgress: (p) => {
                    if (p.phase === "page") commits.push(p);
                },
            }),
        );
        const kept = getReactions({ threadId: a.threadId, limit: 5000 }).length;
        assert.equal(asked, 2);
        assert.equal(watched.result.stored, 2000);
        assert.equal(kept, 2000, "every reaction is stored");
        assert.equal(commits.length, 2, "a page per thread type");
        assert.ok(watched.maxMs < LOOP_STALL_LIMIT_MS, `the loop was held ${watched.maxMs.toFixed(0)} ms`);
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
    it("fillInSlices fills a 30,000-row sender a chunk at a time, the loop handed back", async () => {
        const opaque = "VNOISED0000000000000000000000091";
        // The old way, on a twin, measured on the same host: one UPDATE over every row of the sender.
        account(30_000, { senderId: opaque });
        const whole = await watchLoop(() => fillOpaqueSender(opaque, "1000000000000000405", "Filled In"));
        const a = account(30_000, { senderId: opaque });
        const watched = await watchLoop(() =>
            runNameWrites("opaqueSenders", [[opaque, { id: "1000000000000000405", name: "Filled In" }]]),
        );
        console.error(
            `[loop] 30,000 rows of one sender: in one statement the loop was held ${whole.maxMs.toFixed(0)} ms, ` +
                `in steps ${watched.maxMs.toFixed(0)} ms`,
        );
        const row = getMessageById(`${a.id.slice(-6)}${100000 + 29_999}`);
        assert.equal(row.senderId, "1000000000000000405");
        assert.equal(row.senderName, "Filled In");
        assert.equal(watched.result.errors, 0);
        assert.equal(whole.result, 30_000);
        assert.ok(watched.maxMs < STAGE_STALL_LIMIT_MS, `the loop was held ${watched.maxMs.toFixed(0)} ms`);
        assert.ok(
            watched.maxMs < whole.maxMs / 2,
            `in steps the loop was held ${watched.maxMs.toFixed(0)} ms, in one statement ${whole.maxMs.toFixed(0)} ms`,
        );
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
