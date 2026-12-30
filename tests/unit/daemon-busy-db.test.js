/**
 * A daemon whose database another process holds (src/core/busy-wait.js, src/core/busy-writes.js). In a rollback journal
 * (network filesystems) one long reader, a backup or a check, keeps every commit out while it reads. Then:
 *
 * - no timer or socket callback of the daemon throws, and its thread stands still once, not once per write;
 * - what the socket says once (messages, removals, reactions, read marks, group events, gaps) waits in memory and is
 *   stored in order when the reader is done;
 * - the coverage stamp is skipped, and never made while something waits: it may not claim what is not stored.
 *
 * The reader here is a second connection with an open read transaction on a real encrypted `ZALO_SQLITE_JOURNAL=truncate`
 * database.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CONFIG_DIR, getAccountDbPath } from "../../src/core/credentials.js";
import {
    closeDb,
    databaseHeld,
    getConvState,
    getMessageById,
    getPendingSyncGaps,
    getReactions,
    getSend,
    getSyncState,
    initDb,
    initDbWhenFree,
    isDbOpen,
    limitBusyWaits,
    setSyncState,
} from "../../src/core/db.js";
import { SQLITE_JOURNAL_ENV, openDatabase } from "../../src/core/sqlite.js";
import { keepRunningWhenBusy, survivesBusy } from "../../src/core/busy-wait.js";
import { resetConversationGone, setConversationGoneSink } from "../../src/core/conversation-gone.js";
import {
    MAX_WAITING,
    keepForLater,
    noteLost,
    storeWaiting,
    storeWhenFree,
    untilFree,
    whenFree,
    writesLostSince,
    writesWaiting,
} from "../../src/core/busy-writes.js";
import {
    againWhenBusy,
    attachLiveStore,
    storeGroupEventRow,
    storeHistoryMessage,
    storeLiveMessage,
    storeLiveUndo,
} from "../../src/core/live-store.js";
import { BUSY_GAP_REASON, HEARTBEAT_MS, createGapTracker } from "../../src/core/listener-lifecycle.js";
import { SyncManager } from "../../src/core/sync.js";
import { createReadStateSync } from "../../src/core/read-state.js";
import { sendOnce } from "../../src/core/send-once.js";
import { tookClientId } from "../../src/zalo/send-watch.js";

assertSandboxed(CONFIG_DIR);

const OWN = "1000000000000000901";
const PEER = "1000000000000000902";
const WAIT_MS = 200;
let n = 0;
let ownId;
let reader;

const hold = () => {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) AS n FROM messages").get();
};
const letGo = () => reader.exec("COMMIT");
/** Everything that waits, stored: as the timer does it once the database is free. */
const settle = async () => {
    assert.equal(await untilFree({ maxMs: 5000, stepMs: 20 }), true);
    storeWaiting();
};
const took = (fn) => {
    const at = performance.now();
    fn();
    return performance.now() - at;
};
const message = (msgId, data = {}) => ({
    threadId: PEER,
    type: 0,
    isSelf: false,
    data: { msgId, cliMsgId: `c${msgId}`, uidFrom: PEER, dName: "A", ts: 1_750_000_000_000, content: "hi", ...data },
});
const reactionOn = (msgId) => ({
    threadId: PEER,
    isGroup: false,
    isSelf: false,
    data: {
        msgId: `9${msgId}`,
        uidFrom: PEER,
        ts: 1_750_000_000_001,
        content: { rIcon: "/-heart", rType: 5, rMsg: [{ gMsgID: msgId }] },
    },
});

/** A live message stored as a daemon does it. */
function listenerMessage(msgId) {
    const msg = message(msgId);
    const store = (tries) => againWhenBusy(storeLiveMessage(msg, { inOrder: true }), tries, store);
    store(0);
}

describe("a daemon beside a long reader of a rollback-journal database", () => {
    const journal = process.env[SQLITE_JOURNAL_ENV];

    beforeEach(() => {
        process.env[SQLITE_JOURNAL_ENV] = "truncate";
        ownId = String(BigInt(OWN) + 100n + BigInt(n++));
        const file = getAccountDbPath(ownId);
        const db = initDb(file);
        assert.equal(db.pragma("journal_mode", { simple: true }), "truncate");
        limitBusyWaits(WAIT_MS);
        reader = openDatabase(file, { readonly: true });
    });

    afterEach(async () => {
        if (reader.inTransaction) letGo();
        await settle();
        assert.equal(writesWaiting(), 0);
        reader.close();
        closeDb();
        if (journal === undefined) delete process.env[SQLITE_JOURNAL_ENV];
        else process.env[SQLITE_JOURNAL_ENV] = journal;
    });

    it("waits once, then refuses at once, and is itself again after the first write that goes in", async () => {
        hold();
        const refused = () => assert.throws(() => setSyncState("a", 1), { code: "SQLITE_BUSY" });
        assert.ok(took(refused) >= WAIT_MS / 2);
        assert.equal(databaseHeld(), true);
        // A hundred more writes together: a try or two of 50 ms, not a hundred waits.
        assert.ok(took(() => Array.from({ length: 100 }, refused)) < 100 * WAIT_MS * 0.1);
        assert.equal(getSyncState("a"), null, "reads go on");
        letGo();
        assert.equal(await untilFree({ maxMs: 5000, stepMs: 20 }), true);
        assert.equal(databaseHeld(), false);
        setSyncState("a", 1);
        assert.equal(getSyncState("a"), "1");
    });

    it("the coverage timer survives; the stamp comes at a later beat, with that beat's time", async () => {
        // In the past: a gap may not reach into the future.
        let at = Date.now() - 10 * HEARTBEAT_MS;
        const syncManager = new SyncManager(null, ownId);
        const tracker = createGapTracker({
            syncManager,
            reportGap: (from, reason, to) => Boolean(syncManager.recordGap(from, to, reason)),
            now: () => at,
        });
        syncManager.markConnected();
        const before = getSyncState("lastConnectedAt");
        hold();
        at += HEARTBEAT_MS;
        // The sync manager opened the file again: its connection waits no longer than the first one.
        const stood = took(() => {
            tracker.heartbeat();
            tracker.noteDown();
            at += 5000;
            tracker.noteUp();
        });
        assert.ok(stood < 10 * WAIT_MS, `the loop stood still for ${stood} ms`);
        assert.equal(getSyncState("lastConnectedAt"), before);
        assert.equal(getPendingSyncGaps().length, 0);
        letGo();
        // The gap waits still: a beat now may not claim the window it is about.
        tracker.heartbeat();
        assert.equal(getSyncState("lastConnectedAt"), before);
        await settle();
        const gaps = getPendingSyncGaps();
        assert.deepEqual(
            gaps.map((g) => g.reason),
            ["reconnect-gap"],
        );
        await new Promise((r) => setTimeout(r, 5));
        tracker.heartbeat();
        assert.ok(Number(getSyncState("lastConnectedAt")) > Number(before));
    });

    it("messages, a recall, a reaction, a read mark and a group event are all stored afterwards, once", async () => {
        const told = [];
        const listener = new EventEmitter();
        attachLiveStore(listener, (what, d) => told.push([what, d.threadId ?? d.msgId]));
        const taps = new Map();
        const tap = { on: (cmd, fn) => (taps.set(cmd, [...(taps.get(cmd) ?? []), fn]), () => {}) };
        const reads = [];
        createReadStateSync({ tap, ownId, onChange: (c) => reads.push(c), log: () => {} });
        const groupEvent = whenFree("a group event", (e) => storeGroupEventRow(e, { ownId }));

        hold();
        for (const id of ["5000000000001", "5000000000002", "5000000000003"]) listener.emit("message", message(id));
        listener.emit("reaction", reactionOn("5000000000001"));
        listener.emit("undo", { data: { ts: 1_750_000_000_002, content: { globalMsgId: "5000000000002" } } });
        const frame = {
            cmd: 504,
            data: { clearUnreads: [{ idTo: PEER, isGroup: 0, lastMsgId: "5000000000001", ts: 1 }] },
        };
        for (const fn of taps.get(504)) fn(frame);
        groupEvent({
            type: "update",
            threadId: "2000000000000000903",
            data: { groupName: "New name", sourceId: PEER, time: 1_750_000_000_003 },
        });
        assert.equal(getMessageById("5000000000001"), null);
        assert.ok(writesWaiting() >= 6);
        letGo();
        await settle();

        assert.equal(getMessageById("5000000000001").text, "hi");
        assert.equal(getMessageById("5000000000002").type, "deleted");
        assert.equal(getMessageById("5000000000003").text, "hi");
        assert.equal(getReactions({ msgId: "5000000000001" }).length, 1);
        assert.equal(getConvState(PEER).lastReadMsgId, "5000000000001");
        assert.equal(reads.length, 1);
        assert.ok(getMessageById(`ge:2000000000000000903:1750000000003:update`));
        assert.equal(told.filter(([what]) => what === "message").length, 2, "the recalled one is told to nobody");
    });

    it("the waiting line is worked by its own timer", async () => {
        hold();
        const msg = message("5000000000011");
        await new Promise((resolve) => {
            const store = (tries) => {
                if (!againWhenBusy(storeLiveMessage(msg), tries, store, 20)) resolve();
            };
            store(0);
            setTimeout(letGo, 60);
        });
        assert.equal(getMessageById("5000000000011").text, "hi");
    });

    it("a send's record that could not be kept does not turn a sent message into a failed one", async () => {
        const answer = { success: true, msgId: "5000000000021" };
        const as = {
            read: (r) => ({ ok: true, body: r, error: null }),
            repeat: (body) => body,
            refuse: (error) => ({ error }),
        };
        const id = { key: "k1", threadId: PEER, content: "x" };
        const send = async (attempt) => {
            attempt.asks();
            hold();
            return answer;
        };
        assert.deepEqual(await sendOnce(id, send, as), answer);
        letGo();
        await settle();
        const again = await sendOnce(id, () => assert.fail("sent twice"), as);
        assert.deepEqual([again.msgId, again.repeated], [answer.msgId, true]);
    });

    it("a handler that fails for its own reason is not run again, and keeps what it stored", () => {
        let runs = 0;
        assert.throws(
            () =>
                storeWhenFree("a test", () => {
                    runs++;
                    setSyncState("kept", 1);
                    throw new Error("its own");
                }),
            /its own/,
        );
        assert.deepEqual([runs, getSyncState("kept"), writesWaiting()], [1, "1", 0]);
    });

    it("past what fits in memory the window is filed as a gap", async () => {
        hold();
        assert.throws(() => setSyncState("x", 1), { code: "SQLITE_BUSY" });
        for (let i = 0; i < MAX_WAITING; i++) keepForLater("a test", () => !reader.inTransaction);
        const u = { data: { ts: 1, content: { globalMsgId: "1" } } };
        assert.equal(
            againWhenBusy({ stored: false, busy: true }, 0, () => storeLiveUndo(u)),
            false,
        );
        letGo();
        await settle();
        const filed = [];
        const syncManager = { markConnected() {}, markDisconnected() {} };
        createGapTracker({ syncManager, reportGap: (from, reason) => filed.push(reason) }).heartbeat();
        assert.deepEqual(filed, [BUSY_GAP_REASON]);
        assert.equal(writesLostSince(), null);
    });

    it("a line that stays full over several beats is one gap, from the first refusal to when it is filed", async () => {
        const began = Date.now();
        const syncManager = new SyncManager(null, ownId);
        syncManager.markConnected();
        const before = getSyncState("lastConnectedAt");
        let at = began;
        const tracker = createGapTracker({
            syncManager,
            reportGap: (from, reason, to) => Boolean(syncManager.recordGap(from, to, reason)),
            now: () => at,
        });
        hold();
        for (let i = 0; i < MAX_WAITING; i++) keepForLater("a test", () => !reader.inTransaction);
        const refuse = () =>
            assert.equal(
                storeWhenFree("a test", () => assert.fail("it was refused")),
                null,
            );
        refuse();
        const lost = writesLostSince();
        for (let beat = 1; beat <= 3; beat++) {
            at += HEARTBEAT_MS;
            tracker.heartbeat();
            await new Promise((r) => setTimeout(r, 20));
            refuse();
            assert.equal(writesLostSince(), lost, "the first refusal stands");
        }
        assert.equal(writesWaiting(), MAX_WAITING + 1, "the gap waits with the others, once");
        assert.equal(tracker.stampLast(), false);
        letGo();
        await settle();
        const gaps = getPendingSyncGaps();
        assert.deepEqual(
            gaps.map((g) => [g.reason, Number(g.fromTs)]),
            [[BUSY_GAP_REASON, lost]],
        );
        assert.ok(Number(gaps[0].toTs) >= began + 60, "up to the moment it was filed, not to the first beat");
        assert.equal(writesLostSince(), null);
        assert.equal(getSyncState("lastConnectedAt"), before);
        at += HEARTBEAT_MS;
        tracker.heartbeat();
        assert.notEqual(getSyncState("lastConnectedAt"), before);
    });

    it("whoever waits for the database finds stored what waited before it", async () => {
        const syncManager = new SyncManager(null, ownId);
        const at = Date.now();
        const tracker = createGapTracker({
            syncManager,
            reportGap: (from, reason, to) => Boolean(syncManager.recordGap(from, to, reason)),
        });
        syncManager.markConnected();
        hold();
        storeWhenFree("a coverage gap", () => syncManager.recordGap(at - 30_000, at, "reconnect-gap"));
        tracker.noteDown();
        letGo();
        assert.equal(getPendingSyncGaps().length, 0);
        assert.equal(await untilFree({ maxMs: 5000, stepMs: 20 }), true);
        assert.deepEqual([writesWaiting(), getPendingSyncGaps().length], [0, 1]);
        // Nor does it say so while one of them cannot be stored.
        let free = false;
        keepForLater("a test", () => free);
        assert.equal(await untilFree({ maxMs: 100, stepMs: 20 }), false);
        assert.equal(await untilFree({ maxMs: 100, stepMs: 20, others: false }), true);
        free = true;
    });

    it("a new message does not overtake those that wait, and one a history fetch brought is told once", async () => {
        const told = [];
        const listener = new EventEmitter();
        attachLiveStore(listener, (what) => told.push(what));
        hold();
        listener.emit("message", message("5000000000031"));
        letGo();
        listener.emit("message", message("5000000000032"));
        assert.equal(getMessageById("5000000000032"), null, "behind the first");
        // A held database is left alone for a moment between two tries; the line has its turn after a second.
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(storeHistoryMessage(message("5000000000031")).stored, true);
        assert.deepEqual(told, []);
        await settle();
        assert.ok(getMessageById("5000000000032"));
        assert.deepEqual(told, ["message", "message"]);
    });

    it("a conversation deleted while the database is held is said gone once, when it is", async () => {
        const gone = [];
        resetConversationGone();
        setConversationGoneSink((e) => gone.push([e.threadId, e.reason, getMessageById("5000000000041")]));
        const listener = new EventEmitter();
        attachLiveStore(listener);
        listener.emit("message", message("5000000000041"));
        const clear = { type: 2, uidFrom: ownId, uidTo: PEER, globalDelMsgId: "5000000000041" };
        hold();
        listener.emit("message", {
            ...message("5000000000042", { msgType: "chat.delete", uidFrom: ownId, content: [clear] }),
            isSelf: true,
        });
        for (let i = 0; i < 3; i++) {
            storeWaiting();
            await new Promise((r) => setTimeout(r, 300));
        }
        assert.deepEqual(gone, []);
        letGo();
        await settle();
        assert.deepEqual(gone, [[PEER, "deleted", null]]);
        resetConversationGone();
    });

    it("a daemon that stops stores what waits for a limited time, and stamps only what is stored", async () => {
        const syncManager = new SyncManager(null, ownId);
        syncManager.markConnected();
        const before = getSyncState("lastConnectedAt");
        const tracker = createGapTracker({ syncManager, reportGap: () => true });
        hold();
        listenerMessage("5000000000051");
        tracker.storeLast();
        assert.deepEqual([tracker.stampLast(), getSyncState("lastConnectedAt")], [false, before]);
        letGo();
        await new Promise((r) => setTimeout(r, 300));
        tracker.storeLast();
        assert.ok(getMessageById("5000000000051"));
        assert.equal(tracker.stampLast(), true);
        // The time is limited.
        const slow = () => {
            const until = performance.now() + 20;
            while (performance.now() < until);
            return true;
        };
        for (let i = 0; i < 20; i++) keepForLater("a test", slow);
        assert.ok(took(() => assert.equal(storeWaiting({ sliceMs: 60 }), true)) < 300);
        assert.ok(writesWaiting() > 0);
    });

    it("a send with an id is asked for only once that is on disk, so a process that ends cannot repeat it", async () => {
        const as = {
            read: (r) => ({ ok: !r.error, body: r, error: r.error ?? null }),
            repeat: (body) => body,
            refuse: (error) => ({ error }),
        };
        const id = { key: "k2", threadId: PEER, content: "x" };
        let sent = 0;
        const send = (before) => async (attempt) => {
            try {
                before();
                attempt.asks();
            } catch (e) {
                attempt.failed(e);
                return { error: e.message };
            }
            sent++;
            assert.equal(getSend(id.key).asked, true, "on disk before the request");
            hold();
            return { success: true, msgId: "5000000000061" };
        };
        // Held by the time Zalo would be asked: nothing is sent.
        assert.match((await sendOnce(id, send(hold), as)).error, /^SEND_NOT_STARTED/);
        assert.equal(sent, 0);
        letGo();
        await settle();
        assert.equal(
            (
                await sendOnce(
                    id,
                    send(() => {}),
                    as,
                )
            ).msgId,
            "5000000000061",
        );
        // Read, and answered, while the file is held: never "nothing was sent" for one that went out.
        assert.equal((await sendOnce(id, () => assert.fail("sent twice"), as)).msgId, "5000000000061");
        letGo();
        // Another process with the same database, before this one could store the answer.
        const { sendOnce: restarted } = await import("../../src/core/send-once.js?ended");
        await new Promise((r) => setTimeout(r, 300));
        hold();
        assert.match((await restarted(id, () => assert.fail("sent twice"), as)).error, /^SEND_UNSURE/);
        letGo();
        await settle();
        assert.equal((await sendOnce(id, () => assert.fail("sent twice"), as)).msgId, "5000000000061");
        assert.equal(sent, 1);
    });

    it("a message Zalo made before it was asked to is never answered as not sent", async () => {
        const as = {
            read: (r) => ({ ok: !r.error, body: r, error: r.error ?? null }),
            repeat: (body) => body,
            refuse: (error) => ({ error }),
        };
        const id = { key: "k3", threadId: PEER, content: "a GIF in chunks" };
        const upload = async () => {
            // The answer of a chunk said that the upload made the message; the file is held by now.
            hold();
            tookClientId(7, { left: true });
            tookClientId(7);
            throw new Error("the line is down");
        };
        await assert.rejects(sendOnce(id, upload, as), /the line is down/);
        assert.match((await sendOnce(id, () => assert.fail("sent twice"), as)).error, /^SEND_UNSURE/);
        letGo();
        await settle();
        assert.equal(getSend(id.key).asked, true);
    });

    it("what a full disk refuses is not taken for stored", async () => {
        const db = initDb(getAccountDbPath(ownId));
        const syncManager = new SyncManager(null, ownId);
        syncManager.markConnected();
        const before = getSyncState("lastConnectedAt");
        const later = Date.now() + 2 * HEARTBEAT_MS;
        const tracker = createGapTracker({
            syncManager,
            reportGap: (from, reason, to) => Boolean(syncManager.recordGap(from, to, reason)),
            now: () => later,
        });
        const full = () => db.pragma(`max_page_count = ${db.pragma("page_count", { simple: true })}`);
        const big = "x".repeat(200_000);
        // It waits in line for another process, and then the disk is full: set first, for the line has its own timer and
        // would store the message as soon as the other process lets go.
        full();
        hold();
        const msg = message("5000000000081", { content: big });
        const store = (tries) => againWhenBusy(storeLiveMessage(msg, { inOrder: true }), tries, store);
        store(0);
        letGo();
        await new Promise((r) => setTimeout(r, 300));
        storeWaiting();
        assert.deepEqual([getMessageById("5000000000081"), writesWaiting()], [null, 1], "it stays in line");
        tracker.heartbeat();
        assert.equal(getSyncState("lastConnectedAt"), before, "no coverage is claimed over it");
        assert.equal(tracker.stampLast(), false);
        db.pragma("max_page_count = 1000000");
        storeWaiting();
        assert.ok(getMessageById("5000000000081"));
        // A handler that catches the refusal itself cannot run twice: the window is noted.
        full();
        const swallows = () => {
            try {
                setSyncState("big", big);
            } catch {
                /* its own log line */
            }
        };
        assert.equal(storeWhenFree("a test", swallows), null);
        assert.notEqual(writesLostSince(), null);
        db.pragma("max_page_count = 1000000");
        tracker.heartbeat();
        await settle();
        assert.equal(writesLostSince(), null);
        assert.deepEqual(
            getPendingSyncGaps().map((g) => g.reason),
            [BUSY_GAP_REASON],
        );
    });

    it("a gap that left the line unwritten is filed by the next beat", async () => {
        const filed = [];
        const syncManager = { markConnected() {}, markDisconnected() {} };
        let at = Date.now();
        const tracker = createGapTracker({
            syncManager,
            reportGap: (_from, reason) => filed.push(reason),
            now: () => (at += 2 * HEARTBEAT_MS),
        });
        noteLost("a test", "a test");
        hold();
        tracker.heartbeat();
        letGo();
        const file = getAccountDbPath(ownId);
        initDb(file).close();
        storeWaiting();
        initDb(getAccountDbPath(String(BigInt(ownId) + 1000n)));
        storeWaiting();
        assert.deepEqual(filed, []);
        tracker.heartbeat();
        assert.deepEqual(filed, [BUSY_GAP_REASON]);
        initDb(file);
    });

    it("a handler another database refuses runs once, and does not hold up the line", async () => {
        let runs = 0;
        const other = () => {
            runs++;
            throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        };
        hold();
        storeWhenFree("a test", other);
        storeWhenFree("a test", () => setSyncState("after", "1"));
        letGo();
        await settle();
        assert.deepEqual([runs, getSyncState("after"), writesWaiting()], [1, "1", 0]);
    });

    it("a stop while the socket is down or parked claims nothing up to the stop", () => {
        const syncManager = new SyncManager(null, ownId);
        for (const [note, up] of [
            ["noteDown", "noteUp"],
            ["noteParking", "noteWake"],
        ]) {
            const tracker = createGapTracker({ syncManager, reportGap: () => true });
            tracker[note]();
            const stamp = getSyncState("lastConnectedAt");
            tracker.setStopping();
            tracker.storeLast();
            assert.equal(tracker.stampLast(), false, note);
            assert.equal(getSyncState("lastConnectedAt"), stamp);
            const back = createGapTracker({ syncManager, reportGap: () => true });
            back[note]();
            back[up]();
            assert.equal(back.stampLast(), true, up);
        }
    });

    it("a start beside a reader waits before the login, says so, and then needs the file no more", async () => {
        const file = getAccountDbPath(ownId);
        new SyncManager(null, ownId).markConnected();
        closeDb();
        const said = [];
        const log = (l) => said.push(l);
        hold();
        await assert.rejects(initDbWhenFree(file, { log, maxMs: 0 }), {
            code: "SQLITE_BUSY",
            message: /before logging in/,
        });
        assert.equal(isDbOpen(), false);
        const starting = initDbWhenFree(file, { log, stepMs: 20 });
        setTimeout(letGo, 1500);
        const db = await starting;
        assert.equal(said.filter((l) => /waiting for the message database/.test(l)).length, 1, "said once a minute");
        assert.match(said.at(-1), /is free/);
        // The next backup begins during the login: the rest of the start neither ends nor claims anything.
        limitBusyWaits(WAIT_MS);
        hold();
        const syncManager = new SyncManager(null, ownId);
        assert.ok(took(() => syncManager.getLastConnectedAt()) < WAIT_MS, "no second connection, no schema work");
        assert.equal(initDb(file), db);
        const lifecycle = createGapTracker({ syncManager, reportGap: () => true });
        storeWhenFree(
            "the start-up coverage",
            () => syncManager.recordGap(Date.now() - 60_000, Date.now(), "startup-gap"),
            {
                always: true,
            },
        );
        lifecycle.noteUp();
        assert.equal(getPendingSyncGaps().length, 0);
        letGo();
        await settle();
        assert.equal(getPendingSyncGaps().length, 1);
    });

    it("both daemons wait for the database after the lock and before the login", () => {
        for (const name of ["listen", "mcp"]) {
            const src = readFileSync(join(import.meta.dirname, "..", "..", "src", "commands", `${name}.js`), "utf8");
            const at = [
                "if (!acquireLock(",
                "await initDbWhenFree(",
                "await loginDaemonAccount(",
                "limitBusyWaits();",
            ].map((step) => src.indexOf(step));
            assert.ok(at[0] > 0, name);
            assert.deepEqual(
                at,
                [...at].sort((a, b) => a - b),
                name,
            );
        }
    });

    it("a read mark that says nothing new takes no lock", () => {
        const taps = [];
        const tap = { on: (cmd, fn) => (taps.push([cmd, fn]), () => {}) };
        createReadStateSync({ tap, ownId, log: () => {} });
        const frame = {
            cmd: 504,
            data: { clearUnreads: [{ idTo: PEER, isGroup: 0, lastMsgId: "5000000000071", ts: 1 }] },
        };
        const say = (data) => taps.filter(([cmd]) => cmd === 504).forEach(([, fn]) => fn({ cmd: 504, data }));
        say(frame.data);
        assert.equal(getConvState(PEER).lastReadMsgId, "5000000000071");
        hold();
        assert.ok(took(() => (say(frame.data), say({}))) < WAIT_MS / 2);
        assert.equal(writesWaiting(), 0);
        letGo();
    });

    it("an upgrade that cannot add its column fails to open, and is not run without it", () => {
        const file = getAccountDbPath(ownId);
        const db = initDb(file);
        db.exec("ALTER TABLE reactions DROP COLUMN seen");
        db.close();
        hold();
        assert.throws(() => initDb(file), { code: "SQLITE_BUSY" });
        letGo();
        assert.ok(initDb(file).prepare("SELECT 1 FROM pragma_table_info('reactions') WHERE name = 'seen'").get());
    });

    it("the last net lets only a held database pass, and nothing while the daemon starts", () => {
        const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        assert.equal(survivesBusy(busy), false);
        keepRunningWhenBusy();
        assert.equal(survivesBusy(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })), true);
        assert.equal(survivesBusy(Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" })), false);
        assert.equal(survivesBusy(new TypeError("x")), false);
    });
});

describe("a daemon on a write-ahead log", () => {
    it("waits for another writer as long as it always did, every time", () => {
        const db = initDb(getAccountDbPath(String(BigInt(OWN) + 90n)));
        assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
        limitBusyWaits(10);
        db.pragma("busy_timeout = 150");
        const other = openDatabase(db.name);
        try {
            other.exec("BEGIN IMMEDIATE");
            for (let i = 0; i < 3; i++)
                assert.ok(took(() => assert.throws(() => setSyncState("a", 1), { code: "SQLITE_BUSY" })) >= 100);
            other.exec("COMMIT");
            setSyncState("a", 1);
        } finally {
            other.close();
            closeDb();
        }
    });
});
