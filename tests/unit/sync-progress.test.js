/**
 * What a client draws a sync notice from: the progress of a restore as data (src/core/sync-v2/progress.js,
 * src/core/job-progress.js), a code of its own for each thing the phone can answer (src/core/reason-codes.js), and why a
 * sync would help (src/core/coverage.js `syncReasons`). Every id and text is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { SYNC_REASON_CODES, coverageReport, syncReasons } from "../../src/core/coverage.js";
import { countUnreadable, initDb, insertMessage, recordSyncGap, setSyncState } from "../../src/core/db.js";
import { cleanProgress, closeProgress, countedProgress } from "../../src/core/job-progress.js";
import { reasonCode } from "../../src/core/reason-codes.js";
import { RUN_DEAD_MS, createSyncProgress, lastRun, recordRun } from "../../src/core/sync-v2/progress.js";
import { classifyTransferStatus } from "../../src/zalo/transfer-sync/transfer.js";

before(() => assertSandboxed(CONFIG_DIR));

/** A progress on a clock the test moves. */
function follow() {
    const clock = { t: 1_000_000 };
    const seen = [];
    const p = createSyncProgress({ now: () => clock.t, onChange: (s) => seen.push(s) });
    return { p, clock, seen, now: () => p.snapshot() };
}

describe("the progress of a restore", () => {
    it("the prompt: when the phone was asked and when the request ends, no percent", () => {
        const f = follow();
        f.p.asked(600_000);
        f.p.phoneStatus("waiting");
        const s = f.now();
        assert.equal(s.phase, "waiting-for-phone");
        assert.equal(s.askedAt, 1_000_000);
        assert.equal(s.askEndsAt, 1_600_000);
        assert.equal(s.percent, null);
    });

    it("from when the phone may be asked again, only while it is waited for", () => {
        const f = follow();
        f.p.asked(600_000, 1_000_000, 1_010_000);
        assert.equal(cleanProgress(f.now()).resendAt, 1_010_000);
        f.p.phoneStatus("confirmed");
        assert.equal(f.now().resendAt, null);
    });

    it("a sync the phone is too old for has its own code", () => {
        const refused = "Zalo refused the sync request: this client's protocol version is not supported (-1)";
        assert.equal(reasonCode("failed", refused), "PHONE_OUTDATED");
    });

    it("confirmed, the list, then a percent counted from the conversations answered for", () => {
        const f = follow();
        f.p.asked(600_000);
        f.clock.t += 5000;
        f.p.phoneStatus("confirmed");
        assert.equal(f.now().phase, "preparing");
        assert.equal(f.now().confirmedAt, 1_005_000);
        assert.equal(f.now().askEndsAt, null, "the prompt is over");
        assert.equal(f.now().percent, null, "not known yet: never a guess");
        f.p.messages(["a", "b", "c", "d"]);
        assert.deepEqual([f.now().phase, f.now().percent, f.now().total], ["running", 0, 4]);
        f.p.arrived(["a"], { counts: false });
        assert.equal(f.now().percent, 0, "the round of recent messages comes again, so it does not count");
        f.p.arrived(["a", "b", "elsewhere"]);
        assert.deepEqual([f.now().percent, f.now().done], [50, 2]);
        f.p.arrived(["a", "b", "c", "d"]);
        assert.equal(f.now().percent, 99, "100 only when the run is over");
        f.p.ended({ reason: "complete" });
        const s = f.now();
        assert.deepEqual([s.phase, s.percent, s.complete, s.code], ["done", 100, true, null]);
    });

    it("pauses when the phone says idle and goes on when it says active, by the phone's own numbers", () => {
        const f = follow();
        f.p.asked(600_000);
        f.p.phoneStatus(classifyTransferStatus(2).kind);
        assert.equal(f.now().phase, "waiting-for-phone", "before the confirmation there is nothing to pause");
        f.p.phoneStatus(classifyTransferStatus(4).kind);
        f.p.messages(["a", "b"]);
        f.p.arrived(["a"]);
        f.clock.t += 1000;
        f.p.phoneStatus(classifyTransferStatus(2).kind);
        assert.deepEqual([f.now().phase, f.now().pausedAt, f.now().percent], ["paused", 1_001_000, 50]);
        f.p.phoneStatus(classifyTransferStatus(1).kind);
        assert.deepEqual([f.now().phase, f.now().pausedAt, f.now().percent], ["running", null, 50]);
        f.p.phoneStatus("idle");
        f.p.arrived(["b"]);
        assert.equal(f.now().phase, "running", "a batch says the phone is back too");
    });

    it("a reconnect may bring the prompt again, and the percent never goes back", () => {
        const f = follow();
        f.p.asked(600_000);
        f.p.phoneStatus("confirmed");
        f.p.messages(["a", "b"]);
        f.p.arrived(["a"]);
        f.p.phoneStatus("waiting");
        assert.equal(f.now().phase, "running", "a late echo of the first prompt is no new prompt");
        f.p.reconnected();
        f.p.phoneStatus("waiting");
        assert.deepEqual([f.now().phase, f.now().percent, f.now().askEndsAt], ["waiting-for-phone", 50, null]);
        f.p.phoneStatus("confirmed");
        assert.deepEqual([f.now().phase, f.now().percent], ["running", 50]);
    });

    it("each way it can end", () => {
        const end = (how) => {
            const f = follow();
            f.p.asked(600_000);
            how(f.p);
            const { phase, complete, code } = f.now();
            return [phase, complete, code];
        };
        assert.deepEqual(
            end((p) => p.ended({ reason: "empty-window" })),
            ["nothing-to-do", true, null],
        );
        assert.deepEqual(
            end((p) => p.ended({ reason: "complete" }, { nothing: true })),
            ["nothing-to-do", true, null],
        );
        assert.deepEqual(
            end((p) => p.ended({ reason: "cancelled" })),
            ["cancelled", false, null],
        );
        assert.deepEqual(
            end((p) => p.ended({ reason: "socket-lost" })),
            ["done", false, "CONNECTION_LOST"],
        );
        assert.deepEqual(
            end((p) => p.ended({ reason: "timeout" })),
            ["done", false, "TIMED_OUT"],
        );
        assert.deepEqual(
            end((p) => p.failed(new Error(classifyTransferStatus(6).message))),
            ["failed", false, "PHONE_REJECTED"],
        );
    });

    it("says nothing when nothing changed, and nothing after the end", () => {
        const f = follow();
        f.p.asked(600_000);
        f.p.phoneStatus("confirmed");
        const n = f.seen.length;
        f.p.phoneStatus("confirmed");
        assert.equal(f.seen.length, n);
        f.p.ended({ reason: "cancelled" });
        f.p.phoneStatus("active");
        f.p.failed(new Error("late"));
        assert.equal(f.seen.length, n + 1);
        assert.equal(f.now().phase, "cancelled");
    });
});

describe("a job's progress", () => {
    it("over a channel keeps the known fields only, and refuses an unknown phase", () => {
        const p = cleanProgress({
            phase: "running",
            percent: 12,
            total: "9",
            code: "no such",
            extra: "x",
            reason: "A b",
        });
        assert.equal(p.percent, 12);
        assert.deepEqual([p.total, p.code, p.reason, "extra" in p], [null, null, null, false]);
        assert.equal(cleanProgress({ phase: "made-up" }), null);
        assert.equal(cleanProgress(null), null);
    });

    it("a counting stage has a percent only when it knows how many", () => {
        assert.equal(countedProgress(3, 4).percent, 75);
        assert.equal(countedProgress(0, 0).percent, null);
    });

    it("a job that ended closes what its stage left open, and only that", () => {
        const open = { phase: "paused", percent: 40, pausedAt: 5, askEndsAt: null };
        const closed = closeProgress(open, "failed", "interrupted", "STAGE_FAILED");
        assert.deepEqual(
            [closed.phase, closed.percent, closed.pausedAt, closed.complete, closed.code, closed.reason],
            ["failed", 40, null, false, "STAGE_FAILED", "interrupted"],
        );
        assert.equal(closeProgress(closed, "done"), closed);
    });
});

describe("a code for each thing the phone can answer", () => {
    it("the phone's own statuses", () => {
        const code = (n) => reasonCode("failed", classifyTransferStatus(n).message);
        assert.equal(code(6), "PHONE_REJECTED");
        assert.equal(code(7), "PHONE_CANCELLED");
        assert.equal(code(8), "PHONE_BUSY");
        assert.equal(code(9), "PHONE_LOW_STORAGE");
        assert.equal(code(10), "PHONE_SIGNED_OUT", "the phone's sign-out is not this account's");
    });

    it("no answer in time, a full disk here, and this account's own sign-out", () => {
        assert.equal(reasonCode("failed", "the phone did not answer the sync prompt"), "PHONE_NOT_CONFIRMED");
        assert.equal(reasonCode("failed", "ENOSPC: no space left on device, write"), "NO_SPACE");
        assert.equal(reasonCode("failed", "database or disk is full"), "NO_SPACE");
        assert.equal(reasonCode("failed", "Not logged in"), "NOT_SIGNED_IN");
    });
});

describe("why a sync would help", () => {
    let n = 0;
    const NOW = Date.UTC(2026, 11, 1);
    beforeEach(() => initDb(join(SANDBOX_CONFIG_DIR, `sync-reasons-${n++}.sqlite`)));
    const codes = () => syncReasons(NOW).syncReasons.map((r) => r.code);

    it("a new machine: never synced, and what cannot be known is said", () => {
        const r = syncReasons(NOW);
        assert.deepEqual(r.syncReasons, [{ code: "NEVER_SYNCED", count: null, since: null }]);
        assert.equal(r.lastRun, null);
        assert.equal(r.lastConnectedAt, null);
        assert.equal(r.sinceLastConnectedMs, null);
        assert.ok(r.unknown.some((u) => /sinceLastConnectedMs/.test(u)));
        for (const c of r.syncReasons) assert.ok(SYNC_REASON_CODES.includes(c.code));
    });

    it("a finished full sync: nothing to suggest; one of a period only: the full history is unknown", () => {
        setSyncState("lastSyncOkAt", NOW - 1000);
        setSyncState("lastSyncOkFrom", NOW - 7 * 86_400_000);
        assert.deepEqual(codes(), []);
        assert.ok(syncReasons(NOW).unknown.some((u) => /full history/.test(u)));
        setSyncState("fullSyncOkAt", NOW - 5000);
        assert.equal(syncReasons(NOW).lastSync.fullAt, new Date(NOW - 5000).toISOString());
        assert.ok(!syncReasons(NOW).unknown.some((u) => /full history/.test(u)));
    });

    it("pending gaps, and those Zalo dropped from the offline queue", () => {
        setSyncState("lastSyncOkAt", NOW);
        recordSyncGap(NOW - 9000, NOW - 8000, "queue-evicted:511_1");
        assert.deepEqual(codes(), ["COVERAGE_GAPS", "QUEUE_OVERFLOW"]);
        assert.equal(coverageReport().syncReasons, undefined, "the short report the search reads stays as it was");
    });

    it("a run that ended early or was killed is unfinished; one still alive is not", () => {
        setSyncState("lastSyncOkAt", NOW);
        const p = createSyncProgress({ now: () => NOW });
        p.asked(600_000);
        p.phoneStatus("confirmed");
        p.messages(["a", "b"]);
        p.arrived(["a"]);
        recordRun(p.snapshot(), NOW);
        assert.equal(lastRun(NOW + 1000).state, "running");
        assert.deepEqual(codes(), []);
        const later = NOW + RUN_DEAD_MS + 1;
        assert.equal(lastRun(later).state, "interrupted");
        assert.equal(lastRun(later).percent, 50);
        assert.deepEqual(
            syncReasons(later).syncReasons.map((r) => r.code),
            ["LAST_SYNC_UNFINISHED"],
        );
        p.ended({ reason: "timeout" });
        recordRun(p.snapshot(), NOW);
        assert.deepEqual(codes(), ["LAST_SYNC_UNFINISHED"]);
        assert.equal(lastRun(NOW).code, "TIMED_OUT");
    });

    it("a request nobody confirmed leaves nothing unfinished", () => {
        setSyncState("lastSyncOkAt", NOW);
        const p = createSyncProgress({ now: () => NOW });
        p.asked(600_000);
        p.failed(new Error(classifyTransferStatus(6).message));
        recordRun(p.snapshot(), NOW);
        assert.equal(lastRun(NOW).unfinished, false);
        assert.deepEqual(codes(), []);
    });

    it("counts the encrypted messages stored without their text, until they are deleted", () => {
        setSyncState("lastSyncOkAt", NOW);
        const put = (msgId, raw, type = "text") =>
            insertMessage({
                msgId,
                threadId: "t",
                senderId: "1",
                text: "",
                timestamp: NOW - 1000 + Number(msgId),
                type,
                raw_data: raw,
            });
        put("1", { undecryptable: true });
        put("2", { undecryptable: true });
        put("3", { content: "read" });
        assert.deepEqual(countUnreadable(), { count: 2, oldest: NOW - 999 });
        const r = syncReasons(NOW).syncReasons;
        assert.deepEqual(r, [{ code: "UNREADABLE_MESSAGES", count: 2, since: new Date(NOW - 999).toISOString() }]);
    });

    it("counts them from their ids, never by walking every message", () => {
        const db = initDb(join(SANDBOX_CONFIG_DIR, `sync-reasons-${n++}.sqlite`));
        const { prepare } = db;
        let sql;
        db.prepare = (text) => prepare.call(db, (sql = text));
        try {
            assert.deepEqual(countUnreadable(), { count: 0, oldest: null });
        } finally {
            db.prepare = prepare;
        }
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
        assert.deepEqual(
            plan.map((step) => /^(SCAN|SEARCH) (\w+)/.exec(step.detail)?.[0]),
            ["SCAN u", "SEARCH m"],
        );
    });

    it("says since when the connection has been away, and no limit of its own", () => {
        setSyncState("lastConnectedAt", NOW - 86_400_000);
        assert.equal(syncReasons(NOW).sinceLastConnectedMs, 86_400_000);
    });
});
