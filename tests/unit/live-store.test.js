/**
 * src/core/live-store.js — the one place live socket events become rows.
 *
 * `listen` and a running mobile sync both funnel through this, because a session
 * does not freeze while a sync runs: messages keep arriving on the same socket
 * and keep being stored. A sync that ignored them left a hole exactly where it
 * promised completeness.
 */
// The cache is encrypted under a keyring the key layer makes: the sandbox gives it its offline test provider.
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    initDb,
    getMessages,
    findMessageByClientId,
    getLinkMessages,
    markMessageRecalled,
    getReactions,
    insertMessage,
    upsertThread,
    getOrphanThreads,
    forgetThread,
    getSyncState,
    clearSyncState,
    setMessageLocalPath,
    getBoardItems,
    getRecentThreads,
    getThreadNames,
    replaceLiveGroupEventPlaceholder,
    getReceipts,
} from "../../src/core/db.js";
import { openDatabase } from "../../src/core/sqlite.js";
import {
    againWhenBusy,
    storeLiveMessage,
    storeHistoryMessage,
    storeLiveReaction,
    storeLiveUndo,
    storeLiveDelete,
    tellsInstead,
    deletedForEveryone,
    isRemovalMessage,
    attachLiveStore,
    storeGroupEvent,
    noteBoardChange,
    notePollMessage,
    storeReceipts,
    groupEventSentence,
    storeGroupEventRow,
} from "../../src/core/live-store.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { messageExtras } from "../../src/core/message-extras.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-live-test-"));
const opened = [];
let n = 0;

beforeEach(() => {
    opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
});

after(() => {
    for (const h of opened) {
        try {
            h.close();
        } catch {
            /* already closed */
        }
    }
    try {
        rmSync(ROOT, { recursive: true, force: true });
    } catch {
        /* a lingering WAL handle is not worth failing the run over */
    }
});

const liveMsg = (over = {}, data = {}) => ({
    threadId: "t1",
    type: 0,
    isSelf: false,
    data: { msgId: "m1", cliMsgId: 7, uidFrom: "u9", dName: "Someone", ts: 1_750_000_000_000, ...data },
    ...over,
});

describe("storeLiveMessage", () => {
    it("stores a text message in the shared vocabulary", () => {
        const r = storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hello" }));
        assert.equal(r.stored, true);
        const [row] = getMessages("t1");
        assert.equal(row.type, "text");
        assert.equal(row.text, "hello");
        assert.equal(row.has_attachment, 0);
    });

    it("stores a photo as `photo`, not as the previous engine's `chat.photo`", () => {
        storeLiveMessage(
            liveMsg({}, { msgType: "chat.photo", content: { href: "https://photo-stal-3.zdn.vn/a/b.jpg" } }),
        );
        const [row] = getMessages("t1");
        assert.equal(row.type, "photo");
        assert.equal(row.has_attachment, 1, "otherwise sync-media can never see it");
    });

    it("does NOT copy the live status field into the Sync2 msgStatus column", () => {
        // These are two different enums. The live `status` is undocumented
        // (the previous engine declares only `status: number`) and arrived as 1 -- which the
        // column defines as "failed" -- on the owner's own successfully-sent
        // messages. Delivery state comes from the mobile sync and from the
        // delivered/seen receipt events, which storeReceipts applies.
        storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hi", status: 5 }));
        assert.equal(getMessages("t1")[0].msgStatus, null);
    });

    it("a message that came while another writer held the database is stored once it lets go", async () => {
        const db = opened[opened.length - 1];
        db.pragma("busy_timeout = 0");
        const other = openDatabase(db.name);
        try {
            other.exec("BEGIN IMMEDIATE");
            const msg = liveMsg({}, { msgType: "webchat", content: "hello" });
            const r = storeLiveMessage(msg);
            assert.deepEqual([r.stored, r.busy], [false, true]);
            const done = new Promise((resolve) => {
                const store = (tries) => {
                    const again = storeLiveMessage(msg);
                    if (!againWhenBusy(again, tries, store, 5)) resolve(tries);
                    if (tries === 1) setTimeout(() => other.exec("COMMIT"), 30);
                };
                store(1);
            });
            assert.equal(await done, 2);
            assert.equal(getMessages("t1")[0].text, "hello");
        } finally {
            other.close();
        }
    });

    describe("while another writer holds the database", () => {
        let db;
        let other;
        beforeEach(() => {
            db = opened[opened.length - 1];
            db.pragma("busy_timeout = 0");
            other = openDatabase(db.name);
            other.exec("BEGIN IMMEDIATE");
        });
        afterEach(() => other.close());
        const text = (data = {}) => liveMsg({}, { msgType: "webchat", content: "secret", ...data });
        const undo = (content) => ({ data: { ts: 1_750_000_001_000, content } });
        const del = (actionType, target) =>
            liveMsg(
                { isSelf: true },
                { msgId: "d1", msgType: "chat.delete", content: [{ actionType, uidFrom: "u9", ...target }] },
            );
        /** Handle a message as a daemon does; what became of it. */
        const handle = (msg) => {
            const out = { tries: 0, told: 0 };
            const store = (tries) => {
                out.tries++;
                const r = storeLiveMessage(msg);
                if (againWhenBusy(r, tries, store, 5)) return;
                if (r.stored && !r.removed) out.told++;
            };
            store(0);
            return out;
        };
        // Longer than a held database is left alone between two tries (src/core/busy-wait.js).
        const pause = () => new Promise((r) => setTimeout(r, 500));

        for (const [how, remove, left] of [
            ["recalled", () => storeLiveUndo(undo({ globalMsgId: "m1", cliMsgId: 7 })), "recall"],
            ["recalled by its client id", () => storeLiveUndo(undo({ globalMsgId: 0, cliMsgId: 7 })), "recall"],
            ["deleted for everyone", () => storeLiveDelete(del(1, { globalDelMsgId: "m1" })), "delete-for-everyone"],
            ["deleted for me", () => storeLiveDelete(del(0, { globalDelMsgId: "m1" })), null],
        ])
            it(`a waiting message that is ${how} is stored as that and told to nobody`, async () => {
                const out = handle(text());
                const r = remove();
                assert.deepEqual([r.stored, r.msgId], [true, "m1"]);
                other.exec("COMMIT");
                await pause();
                assert.equal(out.told, 0);
                assert.ok(out.tries > 1);
                const [row] = getMessages("t1");
                if (left === null) assert.equal(row, undefined);
                else {
                    assert.deepEqual([row.type, row.text], ["deleted", "[deleted]"]);
                    assert.equal(JSON.parse(row.raw_data).removedAs, left);
                }
                // Nothing of it is kept: the same id again is a message of its own.
                assert.equal(storeLiveUndo(undo({ globalMsgId: "nobody", cliMsgId: 7000 })).stored, false);
            });

        it("a recall of another message does not touch the waiting one", async () => {
            const out = handle(text());
            assert.equal(storeLiveUndo(undo({ globalMsgId: "m2", cliMsgId: 8 })).stored, false);
            other.exec("COMMIT");
            await pause();
            assert.deepEqual([out.told, getMessages("t1")[0].text], [1, "secret"]);
        });

        it("a message a catch-up stored and told of meanwhile is not handled a second time", async () => {
            const out = handle(text());
            other.exec("COMMIT");
            assert.equal(storeHistoryMessage(text()).stored, true);
            assert.equal(tellsInstead("m1"), true);
            await pause();
            assert.deepEqual([out.tries, out.told, getMessages("t1").length], [1, 0, 1]);
        });

        it("one a history fetch stored meanwhile, which tells nobody, is still told once", async () => {
            const out = handle(text());
            other.exec("COMMIT");
            assert.equal(storeHistoryMessage(text()).stored, true);
            await pause();
            assert.deepEqual([out.told, getMessages("t1").length], [1, 1]);
            assert.equal(tellsInstead("m1"), true, "nothing waits any more");
        });

        it("nor does a catch-up bring back one that was recalled while it waited", async () => {
            const out = handle(text());
            storeLiveUndo(undo({ globalMsgId: "m1" }));
            other.exec("COMMIT");
            assert.equal(storeHistoryMessage(text()).stored, false, "so nobody is told");
            await pause();
            assert.deepEqual([out.told, getMessages("t1")[0].type], [0, "deleted"]);
        });

        it("sent twice by Zalo, it waits and is told once", async () => {
            const [a, b] = [handle(text()), handle(text())];
            other.exec("COMMIT");
            await pause();
            assert.equal(a.told + b.told, 1);
        });

        it("a removal that is refused is applied once the database is free", async () => {
            other.exec("COMMIT");
            for (const msgId of ["m1", "m2"]) storeLiveMessage(text({ msgId, cliMsgId: null }));
            other.exec("BEGIN IMMEDIATE");
            const refused = [
                () => storeLiveUndo(undo({ globalMsgId: "m1" })),
                () => storeLiveDelete(del(1, { globalDelMsgId: "m2" })),
            ].map((apply) => {
                const r = apply();
                assert.deepEqual([r.stored, r.busy], [false, true]);
                return new Promise((resolve) => {
                    const again = (tries) => {
                        const x = apply();
                        if (!againWhenBusy(x, tries, again, 5)) resolve(x.stored);
                    };
                    assert.equal(againWhenBusy(r, 0, again, 5), true);
                });
            });
            other.exec("COMMIT");
            assert.deepEqual(await Promise.all(refused), [true, true]);
            assert.ok(getMessages("t1").every((m) => m.type === "deleted"));
        });
    });

    it("refuses an event with no msgId rather than writing a junk row", () => {
        const r = storeLiveMessage(liveMsg({}, { msgId: undefined, content: "x" }));
        assert.equal(r.stored, false);
        assert.equal(getMessages("t1").length, 0);
    });

    it("writes the conversation, the message and the replaced placeholder in one transaction", () => {
        // One commit per message (a rollback journal on a network filesystem syncs every commit), and all or nothing: a
        // message row that cannot be written leaves the placeholder it would replace and creates no conversation.
        const db = opened[opened.length - 1];
        insertMessage({ msgId: "4242", threadId: "t9", senderId: "me", text: "pending", timestamp: 1, type: "text" });
        db.exec(
            "CREATE TEMP TRIGGER boom BEFORE INSERT ON messages WHEN NEW.text = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END",
        );
        const r = storeLiveMessage(
            liveMsg({ threadId: "t9" }, { msgId: "m9", cliMsgId: 4242, msgType: "webchat", content: "boom" }),
        );
        assert.equal(r.stored, false);
        assert.deepEqual(
            getMessages("t9").map((m) => m.msgId),
            ["4242"],
            "the placeholder is still there",
        );
        assert.equal(
            getRecentThreads(50).find((t) => t.threadId === "t9"),
            undefined,
            "no conversation row either",
        );
        db.exec("DROP TRIGGER boom");
        assert.equal(
            storeLiveMessage(
                liveMsg({ threadId: "t9" }, { msgId: "m9", cliMsgId: 4242, msgType: "webchat", content: "ok" }),
            ).stored,
            true,
        );
        assert.deepEqual(
            getMessages("t9").map((m) => m.msgId),
            ["m9"],
        );
    });
});

describe("attachLiveStore", () => {
    /** Minimal EventEmitter-shaped stub of api.listener. */
    const fakeListener = () => {
        const handlers = {};
        return {
            handlers,
            on(ev, fn) {
                if (!handlers[ev]) handlers[ev] = [];
                handlers[ev].push(fn);
            },
            removeListener(ev, fn) {
                handlers[ev] = (handlers[ev] || []).filter((f) => f !== fn);
            },
            fire(ev, payload) {
                for (const f of handlers[ev] || []) f(payload);
            },
        };
    };

    it("stores messages arriving while a sync holds the socket", () => {
        const l = fakeListener();
        attachLiveStore(l);
        l.fire("message", liveMsg({}, { msgType: "webchat", content: "during the sync" }));
        assert.equal(getMessages("t1")[0].text, "during the sync");
    });

    it("subscribes to messages, reactions and recalls", () => {
        const l = fakeListener();
        attachLiveStore(l);
        for (const ev of ["message", "reaction", "undo"]) {
            assert.equal((l.handlers[ev] || []).length, 1, `${ev} not subscribed`);
        }
    });

    it("detaches cleanly so a finished sync stops writing", () => {
        const l = fakeListener();
        const detach = attachLiveStore(l);
        detach();
        l.fire("message", liveMsg({}, { msgType: "webchat", content: "after detach" }));
        assert.equal(getMessages("t1").length, 0);
    });

    it("reports what it stored", () => {
        const l = fakeListener();
        const seen = [];
        attachLiveStore(l, (what) => seen.push(what));
        l.fire("message", liveMsg({}, { msgType: "webchat", content: "x" }));
        assert.deepEqual(seen, ["message"]);
    });
});

describe("storeGroupEvent — leaving a conversation", () => {
    it("flags the thread when we leave", () => {
        upsertThread({ threadId: "g1", type: "group", name: "Old Group", lastUpdate: 1 });
        const r = storeGroupEvent({ type: "leave", threadId: "g1", isSelf: true });
        assert.equal(r.gone, true);
        assert.equal(getOrphanThreads().length, 1);
    });

    it("ignores someone ELSE leaving", () => {
        upsertThread({ threadId: "g1", type: "group", name: "Still Ours", lastUpdate: 1 });
        assert.equal(storeGroupEvent({ type: "leave", threadId: "g1", isSelf: false }).gone, false);
        assert.equal(getOrphanThreads().length, 0);
    });

    it("ignores events that do not mean we are out", () => {
        upsertThread({ threadId: "g1", type: "group", name: "G", lastUpdate: 1 });
        for (const t of ["update", "new_link", "add_admin", "new_pin_topic"]) {
            assert.equal(storeGroupEvent({ type: t, threadId: "g1", isSelf: true }).gone, false, t);
        }
        assert.equal(getOrphanThreads().length, 0);
    });

    it("deletes nothing — being removed is not permission to destroy the copy", () => {
        upsertThread({ threadId: "g1", type: "group", name: "G", lastUpdate: 1 });
        insertMessage({
            msgId: "keep",
            threadId: "g1",
            senderId: "u",
            senderName: "",
            text: "still here",
            timestamp: 1,
            type: "text",
        });
        storeGroupEvent({ type: "remove_member", threadId: "g1", isSelf: true });
        assert.equal(getMessages("g1").length, 1, "history must survive until explicitly forgotten");
    });
});

describe("forgetThread / getOrphanThreads", () => {
    const seed = (threadId) => {
        upsertThread({ threadId, type: "group", name: threadId, lastUpdate: 1 });
        insertMessage({
            msgId: `${threadId}-m`,
            threadId,
            senderId: "u",
            senderName: "",
            text: "hello",
            timestamp: 1,
            type: "text",
        });
    };

    it("finds threads absent from the live conversation list", () => {
        seed("g1");
        seed("g2");
        const orphans = getOrphanThreads(["g1"]);
        assert.equal(orphans.length, 1);
        assert.equal(orphans[0].threadId, "g2");
    });

    it("counts what each orphan is holding", () => {
        seed("g1");
        const [o] = getOrphanThreads([]);
        assert.equal(o.messages, 1);
        assert.equal(o.files, 0);
    });

    it("without a live list, only explicitly-flagged threads count", () => {
        seed("g1");
        assert.equal(getOrphanThreads().length, 0, "an unflagged thread is not assumed gone");
        storeGroupEvent({ type: "leave", threadId: "g1", isSelf: true });
        assert.equal(getOrphanThreads().length, 1);
    });

    it("forgetThread removes every trace of one conversation", () => {
        seed("g1");
        seed("g2");
        const counts = forgetThread("g1");
        assert.equal(counts.messages, 1);
        assert.equal(counts.threads, 1);
        assert.equal(getMessages("g1").length, 0);
        assert.equal(getMessages("g2").length, 1, "other conversations are untouched");
    });

    it("forgetThread on an unknown thread is a no-op, not an error", () => {
        const counts = forgetThread("nope");
        assert.equal(counts.messages, 0);
        assert.equal(counts.threads, 0);
    });
});

describe("board changes and delivery receipts — the rest of the live path", () => {
    it("flags a thread stale on pin, unpin, board and reminder events", () => {
        for (const t of ["new_pin_topic", "unpin_topic", "update_board", "remove_topic", "remind_topic"]) {
            const r = noteBoardChange({ type: t, threadId: `g-${t}` });
            assert.equal(r.stale, true, t);
            assert.ok(getSyncState(`boardStale:g-${t}`), `${t} should record the flag`);
        }
    });

    it("applies to 1-1 conversations as much as to groups", () => {
        // Pin/unpin/reminder are not group-specific.
        assert.equal(noteBoardChange({ type: "new_pin_topic", threadId: "u1" }).stale, true);
        assert.ok(getSyncState("boardStale:u1"));
    });

    it("ignores group events that do not touch a board", () => {
        for (const t of ["join", "update_avatar", "add_admin", "new_link"]) {
            assert.equal(noteBoardChange({ type: t, threadId: "g1" }).stale, false, t);
        }
    });

    it("writes no board row from a delta it cannot fully populate", () => {
        // The event carries a change, not the item's shape; inventing a row
        // would be worse than refetching one.
        noteBoardChange({ type: "new_pin_topic", threadId: "g1" });
        assert.equal(getBoardItems("g1").length, 0);
    });

    it("advances msgStatus on a delivery receipt", () => {
        insertMessage({
            msgId: "m1",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "x",
            timestamp: 1,
            type: "text",
            msgStatus: 3,
        });
        assert.equal(storeReceipts({ data: { msgId: "m1" } }, 4).updated, 1);
        assert.equal(getMessages("t1")[0].msgStatus, 4);
    });

    it("never walks delivery state backwards", () => {
        // A late "delivered" must not undo a "seen" that already landed.
        insertMessage({
            msgId: "m1",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "x",
            timestamp: 1,
            type: "text",
            msgStatus: 5,
        });
        storeReceipts({ data: { msgId: "m1" } }, 4);
        assert.equal(getMessages("t1")[0].msgStatus, 5, "seen must survive a later delivered");
    });

    it("handles a batch of receipts", () => {
        for (const id of ["a", "b", "c"]) {
            insertMessage({
                msgId: id,
                threadId: "t1",
                senderId: "u",
                senderName: "",
                text: "x",
                timestamp: 1,
                type: "text",
                msgStatus: 3,
            });
        }
        const r = storeReceipts([{ data: { msgId: "a" } }, { data: { msgId: "b" } }], 5);
        assert.equal(r.updated, 2);
    });

    it("a seen receipt raises our own earlier messages, and keeps who read how far, only forwards", () => {
        const add = (msgId, senderId, timestamp) =>
            insertMessage({
                msgId,
                threadId: "77",
                senderId,
                senderName: "",
                text: "x",
                timestamp,
                type: "text",
                msgStatus: 3,
            });
        add("101", "1", 1);
        add("102", "77", 2);
        add("103", "1", 3);
        add("104", "1", 4);
        const seen = (msgId) => ({ type: 0, threadId: "77", data: { msgId } });
        const r = storeReceipts(seen("103"), 5, { ownId: "1" });
        assert.deepEqual(r.moved, [{ threadId: "77", isGroup: false, userId: "77", msgId: "103", status: "seen" }]);
        const status = Object.fromEntries(getMessages("77").map((m) => [m.msgId, m.msgStatus]));
        assert.deepEqual(status, { 101: 5, 102: 3, 103: 5, 104: 3 });
        assert.deepEqual(storeReceipts(seen("101"), 5, { ownId: "1" }).moved, [], "an older one moves nothing");
        const [row] = getReceipts("77");
        assert.deepEqual([row.userId, row.seenMsgId, row.deliveredMsgId], ["77", "103", "103"]);
        forgetThread("77");
        assert.deepEqual(getReceipts("77"), []);
    });

    it("flags the board stale on a 1-1 pin, a forced sync and a poll", () => {
        assert.equal(noteBoardChange({ type: 11, act: "pin_create", threadId: "u5" }).stale, true);
        assert.equal(noteBoardChange({ type: 0, act: "add", threadId: "u6" }).stale, false);
        assert.equal(noteBoardChange({ type: "force_sync", act: "force_sync", threadId: "g5" }).stale, true);
        const content = { action: "create", params: '{"pollId":9,"question":"Lunch?"}' };
        const poll = notePollMessage({ threadId: "g6", data: { msgType: "group.poll", content } });
        assert.deepEqual([poll.stale, poll.action, poll.itemId, poll.title], [true, "create", "9", "Lunch?"]);
        for (const t of ["u5", "g5", "g6"]) assert.ok(getSyncState(`boardStale:${t}`), t);
        assert.equal(notePollMessage({ threadId: "g7", data: { msgType: "webchat" } }).stale, false);
    });

    it("shrugs off a receipt for a message it does not have", () => {
        assert.equal(storeReceipts({ data: { msgId: "unknown" } }, 5).updated, 0);
    });
});

describe("conversation naming", () => {
    const nameOf = (id) => getRecentThreads(50).find((t) => t.threadId === id)?.name;

    it("does not rename a group after whoever spoke in it last", () => {
        // A group has exactly ONE name, and no message carries it: `dName` is
        // the sender's display name. Letting it through renamed a synced group
        // to a member's name on its next message.
        upsertThread({ threadId: "g5", type: "group", name: "Team Marketing", lastUpdate: 1 });
        storeLiveMessage(liveMsg({ threadId: "g5", type: 1 }, { dName: "Alice", content: "hi team" }));
        assert.equal(nameOf("g5"), "Team Marketing");
    });

    it("leaves a group it has never seen unnamed rather than inventing one", () => {
        storeLiveMessage(liveMsg({ threadId: "g6", type: 1 }, { dName: "Alice", content: "hi" }));
        assert.equal(nameOf("g6"), "", "a sender's name is not the group's name");
    });

    it("names a 1-1 from the contact's own message — there the two coincide", () => {
        storeLiveMessage(liveMsg({ threadId: "u9", type: 0 }, { uidFrom: "u9", dName: "Chi Lan", content: "hi" }));
        assert.equal(nameOf("u9"), "Chi Lan");
    });

    it("does not name a 1-1 from a message we sent — that carries OUR name", () => {
        storeLiveMessage(liveMsg({ threadId: "u9", type: 0 }, { uidFrom: "me", dName: "Me", content: "hi" }));
        assert.equal(nameOf("u9"), "");
    });

    it("keeps a deliberate alias instead of the contact's current display name", () => {
        upsertThread({ threadId: "u9", type: "dm", name: "Ke toan cong ty", lastUpdate: 1 });
        storeLiveMessage(liveMsg({ threadId: "u9", type: 0 }, { uidFrom: "u9", dName: "Chi Lan", content: "hi" }));
        assert.equal(nameOf("u9"), "Ke toan cong ty");
    });

    it("accepts an authoritative name from a caller that has one", () => {
        // The MCP server holds a real group/friend index, so its name wins.
        upsertThread({ threadId: "g7", type: "group", name: "stale", lastUpdate: 1 });
        storeLiveMessage(liveMsg({ threadId: "g7", type: 1 }, { dName: "Alice", content: "x" }), {
            threadName: "Bao Tri He Thong",
        });
        assert.equal(nameOf("g7"), "Bao Tri He Thong");
    });

    it("hands every caller the same folder name for a conversation", () => {
        upsertThread({ threadId: "g8", type: "group", name: "Team Marketing", lastUpdate: 1 });
        storeLiveMessage(liveMsg({ threadId: "g8", type: 1 }, { dName: "Alice", content: "x" }));
        assert.equal(getThreadNames().get("g8").name, "Team Marketing");
    });

    it("falls back to the thread id when nothing has named the conversation", () => {
        storeLiveMessage(liveMsg({ threadId: "g9", type: 1 }, { dName: "Alice", content: "x" }));
        assert.equal(getThreadNames().get("g9").name, "g9");
    });
});

describe("board-stale flag lifecycle", () => {
    it("can be cleared, so the next sync-boards pass means something", () => {
        noteBoardChange({ threadId: "g1", type: "new_pin_topic" });
        assert.ok(getSyncState("boardStale:g1"), "set by the live event");
        clearSyncState("boardStale:g1");
        assert.equal(getSyncState("boardStale:g1"), null, "a flag never cleared is a flag always true");
    });

    it("clearing one thread's flag leaves the others alone", () => {
        noteBoardChange({ threadId: "g1", type: "unpin_topic" });
        noteBoardChange({ threadId: "g2", type: "update_board" });
        clearSyncState("boardStale:g1");
        assert.equal(getSyncState("boardStale:g1"), null);
        assert.ok(getSyncState("boardStale:g2"));
    });
});

/**
 * Removal, both kinds.
 *
 * Zalo delivers them on two different channels and names the target in two
 * different places. The previous implementation read the target from the top
 * level of the undo payload, where the listener puts the NOTIFICATION's own id
 * (models/Undo.d.ts: TUndo has no globalMsgId, TUndoContent does), so every
 * live recall updated zero rows while reporting success -- and a delete-for-me
 * was inserted as a brand-new message row. These pin the real shapes.
 */
describe("removal — recall for everyone", () => {
    const victim = () =>
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 4242, msgType: "webchat", content: "secret" }));

    // The shape the listener actually emits: target inside content.
    const undoEvent = (over = {}) => ({
        threadId: "t1",
        isSelf: true,
        isGroup: false,
        data: {
            msgId: "999999",
            cliMsgId: "888888",
            msgType: "chat.undo",
            uidFrom: "u9",
            ts: 1_750_000_009_000,
            content: { globalMsgId: 1, cliMsgId: 2, deleteMsg: 3, srcId: 4, destId: 5, ...over },
        },
    });

    it("tombstones the message named by content.globalMsgId", () => {
        victim();
        const r = storeLiveUndo(undoEvent({ globalMsgId: "m1" }));
        assert.equal(r.stored, true);
        assert.equal(r.msgId, "m1");
        const [row] = getMessages("t1");
        assert.equal(row.type, "deleted");
        assert.equal(row.text, "[deleted]");
    });

    // Suspected live 2026-09-30 and not borne out: four recalled rows (two My
    // Documents notes, two DM messages self-heal had recovered) lacked
    // msgStatus 4 — but 4 means "received", a delivery receipt, not a recall,
    // and none of those four could get one. A recall is matched by the global
    // id alone, whatever thread the undo names or which writer stored the row.
    it("tombstones a row self-heal stored and a My Documents note, like any other", () => {
        storeHistoryMessage(
            {
                threadId: "t1",
                type: 0,
                data: {
                    msgId: "m-off",
                    cliMsgId: 51,
                    uidFrom: "u9",
                    ts: 1_750_000_000_000,
                    msgType: "webchat",
                    content: "recovered",
                },
            },
            { src: "offline" },
        );
        storeLiveMessage(
            liveMsg(
                { threadId: "notes", isSelf: true },
                { msgId: "m-note", cliMsgId: 52, uidFrom: "0", msgType: "webchat", content: "note" },
            ),
        );

        assert.equal(storeLiveUndo(undoEvent({ globalMsgId: "m-off" })).stored, true);
        // Red if a recall is ever scoped to the undo's own threadId.
        const note = storeLiveUndo({ ...undoEvent({ globalMsgId: "m-note" }), threadId: "some-other-thread" });
        assert.equal(note.stored, true);

        assert.equal(getMessages("t1").find((r) => r.msgId === "m-off").type, "deleted");
        assert.equal(getMessages("notes").find((r) => r.msgId === "m-note").type, "deleted");
    });

    it("does NOT tombstone the notification's own id", () => {
        victim();
        storeLiveUndo(undoEvent({ globalMsgId: "m1" }));
        assert.equal(getMessages("t1").length, 1, "no row is created for the notification itself");
        assert.equal(getMessages("t1")[0].msgId, "m1");
    });

    it("reports failure when it changed nothing, instead of claiming success", () => {
        const r = storeLiveUndo(undoEvent({ globalMsgId: "never-seen" }));
        assert.equal(r.stored, false, "a recall for an uncached message is not a success");
        assert.match(r.reason, /no cached message/);
    });

    it("falls back to content.cliMsgId when no global id is given", () => {
        victim();
        const r = storeLiveUndo(undoEvent({ globalMsgId: 0, cliMsgId: 4242 }));
        assert.equal(r.stored, true);
        assert.equal(r.msgId, "m1");
    });

    it("keeps cliMsgId, which msg delete / msg undo / conv delete still need", () => {
        victim();
        storeLiveUndo(undoEvent({ globalMsgId: "m1" }));
        const raw = JSON.parse(getMessages("t1")[0].raw_data);
        assert.equal(raw.cliMsgId, "4242", "replacing raw_data wholesale made a recalled message undeletable");
    });

    it("records what was removed and why, like the phone's params.original_type", () => {
        storeLiveMessage(
            liveMsg({}, { msgId: "m2", msgType: "chat.photo", content: { href: "https://photo-stal-3.zdn.vn/a.jpg" } }),
        );
        storeLiveUndo(undoEvent({ globalMsgId: "m2" }));
        const raw = JSON.parse(getMessages("t1").find((r) => r.msgId === "m2").raw_data);
        assert.equal(raw.originalType, "photo");
        assert.equal(raw.removedAs, "recall");
        assert.ok(raw.removedAt > 0);
    });

    it("a recalled picture keeps its place in its album, and nothing else of it", () => {
        const params = { is_group_layout: 1, group_layout_id: "77", id_in_group: 1, total_item_in_group: 3 };
        const content = { href: "https://photo-stal-3.zdn.vn/a.jpg", params: JSON.stringify(params) };
        storeLiveMessage(liveMsg({}, { msgId: "m3", msgType: "chat.photo", content }));
        const row = () => getMessages("t1").find((r) => r.msgId === "m3");
        const album = { id: "77", index: 1, count: 3 };
        assert.deepEqual(messageExtras(row()).album, album);
        storeLiveUndo(undoEvent({ globalMsgId: "m3" }));
        assert.equal(row().type, "deleted");
        assert.deepEqual(messageExtras(row()), { album });
        assert.doesNotMatch(row().raw_data, /zdn\.vn/);
        // The same recall again, from the offline queue.
        storeLiveUndo(undoEvent({ globalMsgId: "m3" }));
        assert.deepEqual(messageExtras(row()), { album });
    });
});

describe("removal — delete for me only", () => {
    // Real captured shape: content is an ARRAY, which is why the listener routes it
    // to the message channel rather than to undo.
    const deleteEvent = (entry) => ({
        threadId: "t1",
        type: 0,
        isSelf: true,
        data: {
            msgId: "770001",
            cliMsgId: "770002",
            msgType: "chat.delete",
            uidFrom: "u9",
            ts: 1_750_000_010_000,
            content: [{ type: 1, actionType: 0, uidFrom: "u9", uidTo: "t1", destId: "t1", ...entry }],
        },
    });

    it("is recognised as a removal, not a message", () => {
        assert.equal(isRemovalMessage({ msgType: "chat.delete" }), true);
        assert.equal(isRemovalMessage({ msgType: "chat.undo" }), true);
        assert.equal(isRemovalMessage({ msgType: "webchat" }), false);
    });

    it("applies to the target named by globalDelMsgId, removing it outright as Zalo does (owner, 2026-11-30)", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 11, msgType: "webchat", content: "bye" }));
        const r = storeLiveDelete(deleteEvent({ globalDelMsgId: "m1", clientDelMsgId: 11 }));
        assert.equal(r.stored, true);
        assert.deepEqual(getMessages("t1"), [], "no placeholder: the row is gone");
        // A sync or a history fetch cannot write it back.
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 11, msgType: "webchat", content: "bye" }));
        assert.deepEqual(getMessages("t1"), [], "kept out by the id guard");
    });

    it("resolves by clientDelMsgId when globalDelMsgId is 0 — both shapes were captured live", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 1790008960580, msgType: "webchat", content: "bye" }));
        const r = storeLiveDelete(deleteEvent({ globalDelMsgId: 0, clientDelMsgId: 1790008960580 }));
        assert.equal(r.stored, true);
        assert.equal(r.msgId, "m1");
    });

    it("creates no phantom row for the deletion notification itself", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 11, msgType: "webchat", content: "bye" }));
        storeLiveMessage(deleteEvent({ globalDelMsgId: "m1", clientDelMsgId: 11 }));
        // Deleted for this account, the message itself goes too (owner, 2026-11-30).
        assert.equal(getMessages("t1").length, 0, "the delete frame must not become a message row");
    });

    it("routes through storeLiveMessage without ever inserting", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 11, msgType: "webchat", content: "bye" }));
        const out = storeLiveMessage(deleteEvent({ globalDelMsgId: "m1", clientDelMsgId: 11 }));
        assert.equal(out.removal.stored, true);
        assert.equal(out.info, null, "there is no message to classify");
    });

    it("is distinguished from a recall: the row goes, while a recall keeps its placeholder", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 11, msgType: "webchat", content: "bye" }));
        storeLiveMessage(liveMsg({}, { msgId: "m2", cliMsgId: 12, msgType: "webchat", content: "hi" }));
        storeLiveDelete(deleteEvent({ globalDelMsgId: "m1", clientDelMsgId: 11 }));
        markMessageRecalled("m2");
        // Deleted for this account: Zalo removes it outright (owner, 2026-11-30); a recall stays a placeholder.
        const rows = getMessages("t1");
        assert.deepEqual(
            rows.map((r) => r.msgId),
            ["m2"],
        );
        assert.equal(JSON.parse(rows[0].raw_data).removedAs, "recall");
    });

    it("a message an admin deleted for everyone keeps its placeholder, saying so and who did it", () => {
        const text = (msgId, cliMsgId) => liveMsg({}, { msgId, cliMsgId, msgType: "webchat", content: "bye" });
        storeLiveMessage(text("m1", 11));
        storeLiveMessage(text("m2", 12));
        const frame = deleteEvent({ type: 3, actionType: 1, globalDelMsgId: "m1", clientDelMsgId: 11 });
        assert.deepEqual(deletedForEveryone(frame.data), { everyone: true, removedBy: "u9" });
        const r = storeLiveDelete(frame);
        assert.deepEqual([r.stored, r.reason, r.removedBy], [true, "delete-for-everyone", "u9"]);
        const row = getMessages("t1").find((m) => m.msgId === "m1");
        assert.deepEqual([row.type, row.text], ["deleted", "[deleted]"]);
        const raw = JSON.parse(row.raw_data);
        assert.deepEqual([raw.removedAs, raw.removedBy, raw.cliMsgId], ["delete-for-everyone", "u9", "11"]);

        // The same frame again, from the offline queue: nothing of the first is lost.
        storeLiveMessage({ ...frame, data: { ...frame.data, uidFrom: "u8" } });
        const again = JSON.parse(getMessages("t1").find((m) => m.msgId === "m1").raw_data);
        assert.deepEqual([again.removedBy, again.originalType], ["u9", raw.originalType]);

        // Zalo does not say who: no name is made up.
        const nobody = deleteEvent({ type: 3, actionType: 1, globalDelMsgId: "m2", clientDelMsgId: 12 });
        nobody.data.uidFrom = "0";
        storeLiveDelete(nobody);
        const second = JSON.parse(getMessages("t1").find((m) => m.msgId === "m2").raw_data);
        assert.equal(second.removedAs, "delete-for-everyone");
        assert.equal(second.removedBy, undefined);
        assert.deepEqual(deletedForEveryone(deleteEvent({}).data), { everyone: false, removedBy: null });
    });

    it("says so when the frame carries no usable target", () => {
        const r = storeLiveDelete({ threadId: "t1", data: { msgType: "chat.delete", content: [] } });
        assert.equal(r.stored, false);
    });
});

describe("removal — the media goes with the message", () => {
    it("takes the row out of the download queue instead of fetching a withdrawn photo", () => {
        storeLiveMessage(
            liveMsg({}, { msgId: "m1", msgType: "chat.photo", content: { href: "https://photo-stal-3.zdn.vn/a.jpg" } }),
        );
        assert.equal(getMessages("t1")[0].has_attachment, 1);
        markMessageRecalled("m1");
        const row = getMessages("t1")[0];
        assert.equal(row.has_attachment, 0, "otherwise sync-media downloads the media of a recalled message");
        assert.equal(row.localPath, null);
        assert.ok(row.mediaPrunedAt > 0, "mediaPrunedAt is the existing do-not-refetch marker");
    });

    it("deletes an already-downloaded file", () => {
        const file = join(ROOT, "victim.jpg");
        writeFileSync(file, "bytes");
        storeLiveMessage(
            liveMsg({}, { msgId: "m1", msgType: "chat.photo", content: { href: "https://photo-stal-3.zdn.vn/a.jpg" } }),
        );
        setMessageLocalPath("m1", file);
        const r = markMessageRecalled("m1");
        assert.equal(r.localPath, file, "the caller is told which file to remove");
        assert.equal(existsSync(file), true, "db layer does not touch the filesystem itself");
        // live-store is what removes it
        writeFileSync(file, "bytes");
        storeLiveMessage(
            liveMsg(
                {},
                {
                    msgId: "m2",
                    cliMsgId: 77,
                    msgType: "chat.photo",
                    content: { href: "https://photo-stal-3.zdn.vn/b.jpg" },
                },
            ),
        );
        setMessageLocalPath("m2", file);
        const out = storeLiveDelete({
            threadId: "t1",
            data: { msgType: "chat.delete", ts: 1, content: [{ globalDelMsgId: "m2" }] },
        });
        assert.equal(out.mediaRemoved, true);
        assert.equal(existsSync(file), false, "keeping the file retains exactly what was withdrawn");
    });

    it("reports missing rather than throwing for an unknown message", () => {
        const r = markMessageRecalled("nope");
        assert.equal(r.changes, 0);
        assert.equal(r.missing, true);
    });
});

describe("cache robustness against legacy rows", () => {
    it("finds a message by client id without tripping on non-JSON raw_data", () => {
        // An older writer stored the bare content string in raw_data on six
        // figures of rows; an unguarded json_extract over the table throws
        // SQLITE_ERROR "malformed JSON" and takes the whole query with it.
        insertMessage({
            msgId: "legacy",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "hello",
            timestamp: 1,
            type: "text",
            raw_data: "hello",
        });
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 55, msgType: "webchat", content: "x" }));
        const found = findMessageByClientId(55);
        assert.equal(found?.msgId, "m1");
    });

    it("getLinkMessages survives a cache holding non-JSON raw_data", () => {
        insertMessage({
            msgId: "legacy",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "hello",
            timestamp: 1,
            type: "text",
            raw_data: "hello",
        });
        storeLiveMessage(
            liveMsg({}, { msgId: "m1", msgType: "chat.recommended", content: { href: "https://e.com/x", title: "T" } }),
        );
        // Red if the legacy row throws (malformed JSON), or if guarding it also hides the valid row's link.
        const links = getLinkMessages({ threadId: "t1" });
        assert.deepEqual(
            links.map((l) => [l.msgId, l.url, l.title]),
            [["m1", "https://e.com/x", "T"]],
        );
    });

    it("normalizes legacy row types on open, so a removal query is not short", () => {
        insertMessage({
            msgId: "old1",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "[deleted]",
            timestamp: 1,
            type: "chat.undo",
            raw_data: "{}",
        });
        insertMessage({
            msgId: "old2",
            threadId: "t1",
            senderId: "u",
            senderName: "",
            text: "hi",
            timestamp: 2,
            type: "webchat",
            raw_data: "{}",
        });
        const path = join(ROOT, `legacy${n++}.sqlite`);
        // re-open the SAME file to trigger the migration
        const h = opened[opened.length - 1];
        h.close();
        opened.push(initDb(h.name));
        const types = getMessages("t1", 50).reduce((a, r) => ((a[r.type] = (a[r.type] || 0) + 1), a), {});
        assert.equal(types["chat.undo"], undefined, "a legacy removal row must be findable as 'deleted'");
        assert.equal(types["webchat"], undefined);
        assert.ok(types.deleted >= 1);
        assert.ok(path);
    });
});

describe("msgStatus is not written from the live status field", () => {
    it("leaves msgStatus NULL for a live message", () => {
        // The live `status` field is an undocumented enum, not Sync2's
        // MessageStatus: the owner's own successfully-sent messages arrived
        // carrying 1, which this column defines as "failed".
        storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hi", status: 1 }));
        assert.equal(getMessages("t1")[0].msgStatus, null);
    });

    it("still takes a real receipt", () => {
        storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hi", status: 1 }));
        storeReceipts([{ data: { msgId: "m1" } }], 4);
        assert.equal(getMessages("t1")[0].msgStatus, 4);
    });

    it("keeps NULL as NULL across a re-insert rather than collapsing it to 0", () => {
        storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hi" }));
        storeLiveMessage(liveMsg({}, { msgType: "webchat", content: "hi again" }));
        assert.equal(getMessages("t1")[0].msgStatus, null, "unknown is not the same as status 0");
    });
});

/**
 * Reactions, with the shape Zalo actually sends.
 *
 * The reacted-to message is named in `content.rMsg[]` (`gMsgID` / `cMsgID`),
 * not by the event's own `msgId` — which identifies the reaction
 * notification. Reading the latter filed six live reactions under six
 * notification ids, so `getReactions({msgId})` for the real message returned
 * nothing. These pin the captured shape.
 */
describe("storeLiveReaction", () => {
    const reactEvent = (over = {}, content = {}) => ({
        threadId: "t1",
        isSelf: true,
        isGroup: true,
        data: {
            actionId: "1721009213808",
            msgId: "8289917724705", // the NOTIFICATION's id
            cliMsgId: "1790013228896",
            msgType: "chat.reaction",
            uidFrom: "u2",
            idTo: "t1",
            ts: "1790013230126",
            content: {
                rMsg: [{ gMsgID: "m1", cMsgID: 1790008981269, msgType: 1 }],
                rIcon: "/-strong",
                rType: 3,
                source: 6,
                ...content,
            },
            ...over,
        },
    });

    const target = () =>
        storeLiveMessage(liveMsg({}, { msgId: "m1", cliMsgId: 1790008981269, msgType: "webchat", content: "hi" }));

    it("stores the reaction against the message reacted to, not the notification", () => {
        target();
        const r = storeLiveReaction(reactEvent());
        assert.equal(r.stored, true);
        const [got] = getReactions({ msgId: "m1" });
        assert.ok(got, "the reaction has to be findable by the message it is on");
        assert.equal(got.icon, "/-strong");
        assert.equal(got.userId, "u2");
        assert.equal(getReactions({ msgId: "8289917724705" }).length, 0, "nothing under the notification id");
    });

    it("keeps EVERY icon one person puts on a message — Zalo accumulates", () => {
        // Confirmed against the app: three icons sent to one message show as
        // three. A (msgId, userId) key kept only the last and dropped two.
        target();
        storeLiveReaction(reactEvent({}, { rIcon: "/-strong", rType: 3 }));
        storeLiveReaction(reactEvent({ msgId: "notif2" }, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(reactEvent({ msgId: "notif3" }, { rIcon: ":>", rType: 0 }));
        const all = getReactions({ msgId: "m1" });
        assert.equal(all.length, 3);
        assert.deepEqual(all.map((r) => r.icon).sort(), ["/-heart", "/-strong", ":>"]);
    });

    it("is idempotent — the same icon twice is still one row", () => {
        target();
        storeLiveReaction(reactEvent({}, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(reactEvent({ msgId: "notif2" }, { rIcon: "/-heart", rType: 5 }));
        assert.equal(getReactions({ msgId: "m1" }).length, 1);
    });

    it("keeps two people's identical icons apart", () => {
        target();
        storeLiveReaction(reactEvent({ uidFrom: "u2" }, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(reactEvent({ uidFrom: "u3", msgId: "notif2" }, { rIcon: "/-heart", rType: 5 }));
        assert.equal(getReactions({ msgId: "m1" }).length, 2);
    });

    it("preserves rType 0, which is a real type (HAHA)", () => {
        target();
        storeLiveReaction(reactEvent({}, { rIcon: ":>", rType: 0 }));
        assert.equal(getReactions({ msgId: "m1" })[0].rType, 0, "`|| null` threw a real value away");
    });

    it("clears every icon on the message when un-reacted — the captured shape is rIcon '' with rType -1", () => {
        // Zalo's removal is all-or-nothing: the app has no way to drop one of
        // several icons, and the frame carries rType -1 as a SENTINEL. Matching
        // it as a type deleted nothing and left three stale reactions behind.
        target();
        storeLiveReaction(reactEvent({}, { rIcon: "/-strong", rType: 3 }));
        storeLiveReaction(reactEvent({ msgId: "n2" }, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(reactEvent({ msgId: "n3" }, { rIcon: ":>", rType: 0 }));
        assert.equal(getReactions({ msgId: "m1" }).length, 3);
        storeLiveReaction(reactEvent({ msgId: "n4" }, { rIcon: "", rType: -1 }));
        assert.equal(getReactions({ msgId: "m1" }).length, 0);
    });

    it("clears them whatever rType a removal carries", () => {
        target();
        storeLiveReaction(reactEvent({}, { rIcon: "/-strong", rType: 3 }));
        storeLiveReaction(reactEvent({ msgId: "n2" }, { rIcon: "", rType: null }));
        assert.equal(getReactions({ msgId: "m1" }).length, 0);
    });

    it("a removal touches only that person, on only that message", () => {
        target();
        storeLiveMessage(liveMsg({}, { msgId: "m2", msgType: "webchat", content: "other" }));
        storeLiveReaction(reactEvent({ uidFrom: "u2" }, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(reactEvent({ uidFrom: "u3", msgId: "n2" }, { rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(
            reactEvent({ uidFrom: "u2", msgId: "n3" }, { rIcon: "/-heart", rType: 5, rMsg: [{ gMsgID: "m2" }] }),
        );
        storeLiveReaction(reactEvent({ uidFrom: "u2", msgId: "n4" }, { rIcon: "", rType: -1 }));
        const left = getReactions({ msgId: "m1" });
        assert.equal(left.length, 1, "u3's reaction survives");
        assert.equal(left[0].userId, "u3");
        assert.equal(getReactions({ msgId: "m2" }).length, 1, "u2's reaction on another message survives");
    });

    it("resolves by cMsgID when gMsgID is absent", () => {
        target();
        const r = storeLiveReaction(reactEvent({}, { rMsg: [{ gMsgID: 0, cMsgID: 1790008981269 }] }));
        assert.equal(r.stored, true);
        assert.equal(getReactions({ msgId: "m1" }).length, 1);
    });

    it("handles a reaction naming several messages", () => {
        target();
        storeLiveMessage(liveMsg({}, { msgId: "m2", msgType: "webchat", content: "hi2" }));
        const r = storeLiveReaction(reactEvent({}, { rMsg: [{ gMsgID: "m1" }, { gMsgID: "m2" }] }));
        assert.equal(r.count, 2);
        assert.equal(getReactions({ threadId: "t1" }).length, 2);
    });

    it("reports a reaction that names no message instead of writing a junk row", () => {
        const r = storeLiveReaction(reactEvent({}, { rMsg: [] }));
        assert.equal(r.stored, false);
        assert.equal(getReactions({ threadId: "t1" }).length, 0);
    });

    it("stores a reaction for a message this cache never saw, keyed by its real id", () => {
        // Zalo can name a message older than anything cached; the reaction is
        // still real and the id is still the right key.
        const r = storeLiveReaction(reactEvent({}, { rMsg: [{ gMsgID: "ancient" }] }));
        assert.equal(r.stored, true);
        assert.equal(getReactions({ msgId: "ancient" }).length, 1);
    });
});

describe("reaction results are observable", () => {
    const ev = (content) => ({
        threadId: "t1",
        data: {
            msgId: "notif",
            msgType: "chat.reaction",
            uidFrom: "u2",
            ts: 1,
            content: { rMsg: [{ gMsgID: "m1" }], ...content },
        },
    });

    it("reports how many rows an add actually wrote", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", msgType: "webchat", content: "hi" }));
        const r = storeLiveReaction(ev({ rIcon: "/-heart", rType: 5 }));
        assert.equal(r.changed, 1);
        assert.equal(r.removing, false);
        assert.equal(r.icon, "/-heart");
    });

    it("reports 0 removed when there was nothing to remove", () => {
        // Exactly the case seen live: a removal arriving for a message whose
        // reactions this cache never held. Success with changed:0 is the
        // signal that used to be invisible.
        storeLiveMessage(liveMsg({}, { msgId: "m1", msgType: "webchat", content: "hi" }));
        const r = storeLiveReaction(ev({ rIcon: "", rType: -1 }));
        assert.equal(r.stored, true);
        assert.equal(r.removing, true);
        assert.equal(r.changed, 0);
    });

    it("reports how many a real removal cleared", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", msgType: "webchat", content: "hi" }));
        storeLiveReaction(ev({ rIcon: "/-heart", rType: 5 }));
        storeLiveReaction(ev({ rIcon: ":>", rType: 0 }));
        const r = storeLiveReaction(ev({ rIcon: "", rType: -1 }));
        assert.equal(r.changed, 2);
    });

    it("names the message the reaction landed on", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", msgType: "webchat", content: "hi" }));
        const r = storeLiveReaction(ev({ rIcon: "/-heart", rType: 5 }));
        assert.deepEqual(r.msgIds, ["m1"]);
    });
});

describe("a retrieved reaction (cmd 610/611) reaches the same writer", () => {
    // the listener parses `content` for a live reaction (cmd 612) and does NOT for a
    // retrieved one — it hands the raw JSON string through to the
    // `old_reactions` event. One writer has to take both forms or a historical
    // import silently stores nothing.
    const stringContentEvent = () => ({
        threadId: "t1",
        isGroup: true,
        data: {
            msgId: "notif",
            msgType: "chat.reaction",
            uidFrom: "u2",
            ts: 1,
            content: JSON.stringify({ rMsg: [{ gMsgID: "m1", cMsgID: 42 }], rIcon: "/-heart", rType: 5 }),
        },
    });

    it("stores a reaction whose content is still a JSON string", () => {
        storeLiveMessage(liveMsg({}, { msgId: "m1", msgType: "webchat", content: "hi" }));
        const r = storeLiveReaction(stringContentEvent());
        assert.equal(r.stored, true);
        const [got] = getReactions({ msgId: "m1" });
        assert.equal(got.icon, "/-heart");
        assert.equal(got.rType, 5);
    });

    it("does not throw on content that is not JSON at all", () => {
        const r = storeLiveReaction({ threadId: "t1", data: { uidFrom: "u2", content: "not json" } });
        assert.equal(r.stored, false);
        assert.match(r.reason, /names no message/);
    });
});

describe("a removal is terminal", () => {
    it("a later write of the same msgId cannot bring a recalled message back", () => {
        // The phone keeps its own tombstone, and a history replay or re-sync
        // writes the same msgId again. Neither may resurrect the message or
        // erase how it was removed.
        storeLiveMessage(liveMsg({}, { msgId: "r1", content: "hello" }));
        markMessageRecalled("r1", 1_750_000_000_500, { removedAs: "recall" });

        insertMessage({
            msgId: "r1",
            threadId: "t1",
            senderId: "u9",
            senderName: "",
            text: "hello",
            timestamp: 1_750_000_000_000,
            type: "text",
            raw_data: { src: "sync-v2", content: "hello" },
            has_attachment: 0,
        });

        const [row] = getMessages("t1", 10).filter((m) => m.msgId === "r1");
        assert.equal(row.type, "deleted");
        const raw = JSON.parse(row.raw_data);
        assert.equal(raw.removedAs, "recall", "the kind of removal must survive");
        assert.equal(raw.originalType, "text");
    });

    it("still lets an ordinary row be updated", () => {
        storeLiveMessage(liveMsg({}, { msgId: "u1", content: "first" }));
        insertMessage({
            msgId: "u1",
            threadId: "t1",
            senderId: "u9",
            senderName: "",
            text: "second",
            timestamp: 1_750_000_000_000,
            type: "text",
            raw_data: {},
        });
        assert.equal(getMessages("t1", 10).find((m) => m.msgId === "u1").text, "second");
    });
});

describe("group events become the system line a sync would restore", () => {
    // Measured: a live rename reaches the socket only as a cmd 601 control
    // with no message id (actionId/controlId are queue sequence numbers). The
    // synced row for the same event is keyed by the phone's own clientId and
    // landed 1-4 ms from the event's time. So live writes a placeholder and a
    // sync replaces it, matched on thread and time.
    const G = "g1";
    const rename = (time, name = "Renamed") => ({
        type: "update",
        threadId: G,
        isSelf: true,
        data: {
            subType: 1,
            groupId: G,
            sourceId: "me",
            groupName: name,
            time: String(time),
            version: String(time - 1),
        },
    });
    const syncedRow = (msgId, ts) => ({
        msgId,
        threadId: G,
        senderId: "me",
        senderName: "",
        text: "renamed the group",
        timestamp: ts,
        type: "group_event",
        raw_data: { src: "sync-v2", msgType: 20 },
    });
    const groupRows = () => getMessages(G, 50).filter((m) => m.type === "group_event");

    it("writes a live rename as a group_event row, keeping the whole event", () => {
        const r = storeGroupEventRow(rename(1_790_198_411_011));
        assert.equal(r.stored, true);
        const [row] = groupRows();
        assert.equal(row.timestamp, 1_790_198_411_011);
        assert.match(row.msgId, /^ge:/);
        assert.equal(JSON.parse(row.raw_data).groupEvent.data.groupName, "Renamed");
    });

    const membership = (type, over = {}) => ({
        type,
        threadId: G,
        data: { sourceId: "71", updateMembers: [{ id: "72", dName: "New Person" }], time: "1790198411011", ...over },
    });
    const textOf = (event, opts) => {
        const { msgId } = storeGroupEventRow(event, opts);
        return groupRows().find((r) => r.msgId === msgId).text;
    };

    it("names who joined and who added them", () => {
        insertMessage({ ...syncedRow("5", 1_000), senderId: "71", senderName: "Adder", type: "text", text: "hi" });
        assert.equal(textOf(membership("join")), "New Person được Adder thêm vào nhóm");
        assert.equal(
            textOf(membership("join", { time: "1790198511011" }), { ownId: "71" }),
            "New Person được bạn thêm vào nhóm",
        );
        assert.equal(
            textOf(membership("join", { time: "1790198611011" }), { ownId: "72" }),
            "Bạn được Adder thêm vào nhóm",
        );
    });

    it("does not guess: an unknown actor is left out, and what Zalo shows no line for keeps the marker", () => {
        assert.equal(textOf(membership("join")), "New Person được thêm vào nhóm");
        const at = (n) => ({ time: String(1790198411011 + n * 100_000) });
        assert.equal(textOf(membership("join", { sourceId: "72", ...at(1) })), "New Person đã tham gia nhóm");
        assert.equal(textOf(membership("leave", { sourceId: "72", ...at(2) })), "New Person đã rời khỏi nhóm");
        assert.equal(
            textOf(membership("remove_member", { updateMembers: [], ...at(3) })),
            "[group_event remove_member]",
        );
        // Someone who left quietly: the event names nobody, only who sent it.
        insertMessage({ ...syncedRow("6", 1_000), senderId: "72", senderName: "Quiet", type: "text", text: "hi" });
        assert.equal(
            textOf(membership("leave", { sourceId: "72", updateMembers: [], ...at(4) })),
            "[group_event leave]",
        );
        // The creator "joins" a group as it is made.
        assert.equal(textOf(membership("join", { sourceId: "72", creatorId: "72", ...at(5) })), "[group_event join]");
        // A new owner arrives as a deputy, alone.
        assert.equal(
            textOf(membership("add_admin", { creatorId: "72", ...at(6) })),
            "New Person đã trở thành trưởng nhóm",
        );
        // A person with no name among them.
        assert.equal(
            textOf(membership("join", { updateMembers: [{ id: "72", dName: "New Person" }, { id: "73" }], ...at(7) })),
            "[group_event join]",
        );
    });

    it("says each membership change in Zalo's words, our own account first, a long list counted", () => {
        const say = (type, data, ownId = "1") => groupEventSentence(type, data, { threadId: G, ownId });
        const people = (...ids) => ids.map((id) => ({ id, dName: `P${id}` }));
        const by1 = (...ids) => ({ sourceId: "1", updateMembers: people(...ids) });
        assert.equal(say("join", { sourceId: "1", updateMembers: people("1") }), "Bạn vừa tham gia nhóm");
        assert.equal(say("remove_member", by1("2")), "P2 được bạn xóa khỏi nhóm");
        assert.equal(say("block_member", by1("2", "3")), "P2, P3 bị bạn chặn khỏi nhóm này");
        assert.equal(say("add_admin", by1("2")), "P2 đã được bổ nhiệm thành phó nhóm");
        assert.equal(say("add_admin", { sourceId: "2", updateMembers: people("1") }), "Bạn đã trở thành phó nhóm");
        assert.equal(say("remove_admin", by1("2")), "P2 đã không còn là phó nhóm");
        assert.equal(
            say("join", { sourceId: "2", updateMembers: people("3", "1") }, "1"),
            "Bạn, P3 được thêm vào nhóm",
        );
        assert.equal(say("join", by1("2", "3", "4", "5")), "P2, P3, P4, P5 được bạn thêm vào nhóm");
        assert.equal(say("join", by1("2", "3", "4", "5", "6")), "P2, P3, P4, và 2 người nữa được bạn thêm vào nhóm");
        assert.equal(say("update_setting", by1("2")), null);
        const lower = { sourceId: "9", updateMembers: [{ id: "9", dName: "an" }] };
        assert.equal(say("leave", lower), "an đã rời khỏi nhóm", "a name stays as its owner writes it");
    });

    it("lets the synced row replace the placeholder, one for one", () => {
        storeGroupEventRow(rename(1_790_198_411_011, "A"));
        storeGroupEventRow(rename(1_790_198_421_632, "B"));
        // The measured offsets: +4 ms and -1 ms.
        assert.equal(replaceLiveGroupEventPlaceholder(G, 1_790_198_411_015), 1);
        insertMessage(syncedRow("1790198416722", 1_790_198_411_015));
        assert.equal(replaceLiveGroupEventPlaceholder(G, 1_790_198_421_631), 1);
        insertMessage(syncedRow("1790198421895", 1_790_198_421_631));
        const rows = groupRows();
        assert.equal(rows.length, 2, "one row per event, not four");
        assert.ok(
            rows.every((r) => !r.msgId.startsWith("ge:")),
            "both placeholders replaced",
        );
    });

    it("does not replace a placeholder outside the window", () => {
        storeGroupEventRow(rename(1_000_000));
        assert.equal(replaceLiveGroupEventPlaceholder(G, 1_000_000 + 10_000), 0);
        assert.equal(groupRows().length, 1);
    });

    it("writes nothing when a sync already holds the event", () => {
        insertMessage(syncedRow("1790198416722", 1_790_198_411_015));
        assert.deepEqual(storeGroupEventRow(rename(1_790_198_411_011)), { stored: false, reason: "already synced" });
        assert.equal(groupRows().length, 1);
    });

    it("leaves polls and reminders to their own message frames", () => {
        // They arrive live as group.poll / chat.ecard messages; a row here
        // would record each one twice.
        assert.equal(storeGroupEventRow({ type: "remind_topic", threadId: G, data: { time: "1" } }).stored, false);
        assert.equal(storeGroupEventRow({ type: "update_board", threadId: G, data: { time: "1" } }).stored, false);
        assert.equal(groupRows().length, 0);
    });
});

describe("removal — delete conversation (owner, 2026-11-30)", () => {
    // Zalo's delete entry types: 1 one DM message, 2 the whole DM up to the anchor, 3 one group message, 4 the whole
    // group up to the anchor. A phone's "delete conversation" used to remove only the anchor.
    const frame = (entries, over = {}) => ({
        threadId: "t1",
        type: 0,
        isSelf: true,
        data: {
            msgId: "880001",
            cliMsgId: "880002",
            msgType: "chat.delete",
            uidFrom: "u9",
            ts: 1_750_000_090_000,
            content: entries,
        },
        ...over,
    });
    const put = (msgId, ts, cliMsgId) =>
        storeLiveMessage(liveMsg({}, { msgId, cliMsgId, ts, msgType: "webchat", content: `text ${msgId}` }));

    it("type 2 removes every message up to the anchor, not the anchor alone", () => {
        put("m1", 1_750_000_001_000, 1);
        put("m2", 1_750_000_002_000, 2);
        put("m3", 1_750_000_003_000, 3);
        const r = storeLiveDelete(
            frame([{ type: 2, uidFrom: "u9", uidTo: "t1", globalDelMsgId: "m2", clientDelMsgId: 2 }]),
        );
        assert.equal(r.stored, true);
        assert.equal(r.conversation, true);
        assert.deepEqual(
            getMessages("t1").map((m) => m.msgId),
            ["m3"],
            "everything at or before the anchor is gone; a later message stays",
        );
        assert.equal(
            getMessages("t1").some((m) => m.type === "deleted"),
            false,
            "no [deleted] tombstones left",
        );
    });

    it("an older message arriving afterwards does not come back; a new one is stored", () => {
        put("m1", 1_750_000_001_000, 1);
        storeLiveDelete(frame([{ type: 2, uidFrom: "u9", uidTo: "t1", globalDelMsgId: "m1", clientDelMsgId: 1 }]));
        put("m0", 1_750_000_000_500, 9);
        put("m4", 1_750_000_004_000, 4);
        assert.deepEqual(
            getMessages("t1").map((m) => m.msgId),
            ["m4"],
        );
    });

    it("type 1 still deletes one message for me, and a frame's every entry is applied", () => {
        put("m1", 1_750_000_001_000, 1);
        put("m2", 1_750_000_002_000, 2);
        storeLiveDelete(
            frame([
                { type: 1, uidFrom: "u9", uidTo: "t1", globalDelMsgId: "m1", clientDelMsgId: 1 },
                { type: 1, uidFrom: "u9", uidTo: "t1", globalDelMsgId: "m2", clientDelMsgId: 2 },
            ]),
        );
        assert.deepEqual(getMessages("t1"), [], "both removed outright");
    });

    it("type 4 clears the group named by uidTo or the cached anchor, never the thread a destId names", () => {
        const putIn = (threadId, msgId, ts, cliMsgId) =>
            storeLiveMessage(
                liveMsg({ threadId, type: 1 }, { msgId, cliMsgId, ts, msgType: "webchat", content: `text ${msgId}` }),
            );
        putIn("g1", "g-m1", 1_750_000_001_000, 31);
        putIn("g1", "g-m2", 1_750_000_002_000, 32);
        putIn("self1", "s-m1", 1_750_000_001_500, 41);
        // destId names another thread (the self chat): the anchor's own conversation wins.
        const r = storeLiveDelete(
            frame([
                { type: 4, uidFrom: "u9", uidTo: "g1", destId: "self1", globalDelMsgId: "g-m2", clientDelMsgId: 32 },
            ]),
        );
        assert.equal(r.threadId, "g1");
        assert.deepEqual(getMessages("g1"), [], "the group is cleared up to its anchor");
        assert.deepEqual(
            getMessages("self1").map((m) => m.msgId),
            ["s-m1"],
            "the thread destId named is untouched",
        );
        // Without a cached anchor the group in uidTo is cut, still never destId's thread.
        putIn("g2", "g2-m1", 1_750_000_001_000, 51);
        const r2 = storeLiveDelete(
            frame([
                { type: 4, uidFrom: "u9", uidTo: "g2", destId: "self1", globalDelMsgId: "nope", clientDelMsgId: 99 },
            ]),
        );
        assert.equal(r2.threadId, "g2");
        assert.deepEqual(getMessages("g2"), []);
        assert.deepEqual(
            getMessages("self1").map((m) => m.msgId),
            ["s-m1"],
        );
    });

    it("an unknown anchor cuts at the frame's own time", () => {
        put("m1", 1_750_000_001_000, 1);
        const r = storeLiveDelete(
            frame([{ type: 2, uidFrom: "u9", uidTo: "t1", globalDelMsgId: "zz", clientDelMsgId: 77 }]),
        );
        assert.equal(r.stored, true);
        assert.deepEqual(getMessages("t1"), []);
    });
});
