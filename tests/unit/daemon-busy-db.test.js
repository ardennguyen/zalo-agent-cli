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
import { performance } from "node:perf_hooks";
import { CONFIG_DIR, getAccountDbPath } from "../../src/core/credentials.js";
import {
    closeDb,
    databaseHeld,
    getConvState,
    getMessageById,
    getPendingSyncGaps,
    getReactions,
    getSyncState,
    initDb,
    limitBusyWaits,
    setSyncState,
} from "../../src/core/db.js";
import { SQLITE_JOURNAL_ENV, openDatabase } from "../../src/core/sqlite.js";
import { survivesBusy } from "../../src/core/busy-wait.js";
import {
    MAX_WAITING,
    keepForLater,
    storeWaiting,
    storeWhenFree,
    takeLostSince,
    untilFree,
    whenFree,
    writesWaiting,
} from "../../src/core/busy-writes.js";
import {
    againWhenBusy,
    attachLiveStore,
    storeGroupEventRow,
    storeLiveMessage,
    storeLiveUndo,
} from "../../src/core/live-store.js";
import { BUSY_GAP_REASON, HEARTBEAT_MS, createGapTracker } from "../../src/core/listener-lifecycle.js";
import { SyncManager } from "../../src/core/sync.js";
import { createReadStateSync } from "../../src/core/read-state.js";
import { sendOnce } from "../../src/core/send-once.js";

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
        assert.equal(takeLostSince(), null);
    });

    it("the last net lets only a held database pass", () => {
        assert.equal(survivesBusy(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })), true);
        assert.equal(survivesBusy(Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" })), false);
        assert.equal(survivesBusy(new TypeError("x")), false);
    });
});
