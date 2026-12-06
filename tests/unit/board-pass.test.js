/**
 * src/core/board-pass.js — which threads a board pass visits (`sync-boards`, `sync`'s boards stage, zalo_sync boards).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    initDb,
    upsertThread,
    getSyncState,
    insertMessage,
    markGroupGone,
    markThreadGone,
    setSyncState,
} from "../../src/core/db.js";
import { BOARD_RESUME_KEY, boardGoneKey, getBoardGone, runBoardPass } from "../../src/core/board-pass.js";
import { noteBoardChange, storeGroupEvent } from "../../src/core/live-store.js";

before(() => assertSandboxed(CONFIG_DIR));

/** A board api that records which group it was asked about and answers an empty board. */
function recordingApi(refuse = null) {
    const asked = [];
    return {
        asked,
        getListBoard: async (_opts, groupId) => {
            asked.push(String(groupId));
            if (groupId === refuse) throw Object.assign(new Error("Too many requests"), { code: 221 });
            return { items: [] };
        },
    };
}

// The other tests pass delayMs: 0 so 250 threads do not take a minute of real pauses; this one holds the default.
describe("runBoardPass", () => {
    let db;
    let seq = 0;
    beforeEach(() => {
        db = initDb(join(SANDBOX_CONFIG_DIR, `board-pass-${seq++}.sqlite`));
        // 250 groups; g0 is the oldest, far past the old 200 most-recent window.
        for (let i = 0; i < 250; i++)
            upsertThread({ threadId: `g${i}`, type: "group", name: `G${i}`, lastUpdate: i + 1 });
    });
    afterEach(() => db.close());

    it("-T fetches exactly that thread even when it is older than the 200 most recent", async () => {
        const api = recordingApi();
        const r = await runBoardPass(api, { thread: "g0", reminders: false, delayMs: 0 });
        // Red under the old code: it read the 200 most recent threads, filtered for g0, found none and skipped.
        assert.equal(r.status, "ok");
        assert.deepEqual(api.asked, ["g0"]);
    });

    it("visits every cached thread by default (no 200 cap)", async () => {
        const api = recordingApi();
        const r = await runBoardPass(api, { reminders: false, delayMs: 0 });
        assert.equal(r.stats.threads, 250);
        assert.equal(new Set(api.asked).size, 250);
    });

    it("an explicit limit still bounds the pass", async () => {
        const api = recordingApi();
        await runBoardPass(api, { reminders: false, limit: 5, delayMs: 0 });
        assert.deepEqual(api.asked.sort(), ["g245", "g246", "g247", "g248", "g249"]);
    });

    it("paces its calls by default: about 120 ms between one worker's threads", async () => {
        const at = [];
        const api = { getListBoard: async () => (at.push(Date.now()), { items: [] }) };
        await runBoardPass(api, { reminders: false, limit: 4, concurrency: 1 });
        const gaps = at.slice(1).map((t, i) => t - at[i]);
        // Red if the default pause is dropped, or if runBoardPass forwards a 0 when no delayMs was given.
        assert.equal(gaps.length, 3);
        for (const g of gaps) assert.ok(g >= 100, `gaps ${gaps.join(", ")} ms: the pass is not paced`);
    });

    it("a thread whose fetch failed is flagged, and the next pass does it first", async () => {
        const first = {
            getListBoard: async (_opts, groupId) => {
                if (groupId === "g7") throw new Error("Zalo answered 500");
                return { items: [] };
            },
        };
        const r = await runBoardPass(first, { reminders: false, concurrency: 1, delayMs: 0 });
        assert.equal(r.stats.failed, 1);
        // Red before 3.6.1: nothing remembered the failed thread; the next pass reached it 243rd.
        assert.ok(getSyncState("boardStale:g7"), "the failed thread is flagged");
        const second = recordingApi();
        await runBoardPass(second, { reminders: false, concurrency: 1, delayMs: 0 });
        assert.equal(second.asked[0], "g7");
        assert.equal(getSyncState("boardStale:g7"), null, "a fetch that worked clears the flag");
    });

    it("on 221 stops, notes the stop, and the next pass resumes at the refused thread", async () => {
        const first = recordingApi("g100");
        const r = await runBoardPass(first, { reminders: false, concurrency: 1, delayMs: 0 });
        assert.equal(r.stats.stoppedBy, "rate-limit");
        assert.match(r.note, /221/);
        assert.equal(getSyncState(BOARD_RESUME_KEY), "g100");
        // Most recent first: g249 ... g101 were done, g100 was refused.
        assert.equal(r.stats.threads, 149);

        const second = recordingApi();
        const again = await runBoardPass(second, { reminders: false, concurrency: 1, delayMs: 0 });
        assert.equal(again.resumed, true);
        assert.equal(second.asked[0], "g100");
        assert.equal(again.stats.threads, 250);
        assert.equal(getSyncState(BOARD_RESUME_KEY), null);
    });
});

/** A board api that answers a Zalo error with `code` for the threads in `refuse`, and an empty board otherwise. */
function refusingApi(refuse = {}) {
    const asked = [];
    const err = (code) => Object.assign(new Error("null"), { code });
    return {
        asked,
        getListBoard: async (_opts, groupId) => {
            asked.push(String(groupId));
            if (refuse[groupId] !== undefined) throw err(refuse[groupId]);
            return { items: [] };
        },
        getListReminder: async (_opts, threadId) => {
            asked.push(`r:${threadId}`);
            if (refuse[threadId] !== undefined) throw err(refuse[threadId]);
            return [];
        },
    };
}

describe("runBoardPass: conversations with no board for this account", () => {
    let db;
    let seq = 0;
    beforeEach(() => {
        db = initDb(join(SANDBOX_CONFIG_DIR, `board-gone-${seq++}.sqlite`));
        for (let i = 0; i < 6; i++)
            upsertThread({ threadId: `g${i}`, type: "group", name: `Group ${i}`, lastUpdate: i + 1 });
    });
    afterEach(() => db.close());

    it("never asks about a group the account left, was removed from or that was disbanded, nor a deleted chat", async () => {
        markGroupGone("g1", { at: 100, reason: "leave" });
        markGroupGone("g2", { at: 100, reason: "removed" });
        markGroupGone("g3", { at: 100, reason: "disbanded" });
        markThreadGone("g4", 100);
        const api = refusingApi();
        const r = await runBoardPass(api, { reminders: false, delayMs: 0 });
        // Red before 3.8.0: every cached thread was asked, so these four failed on every pass.
        assert.deepEqual(api.asked.sort(), ["g0", "g5"]);
        assert.equal(r.stats.skipped, 4);
        assert.equal(r.stats.done, 2);
        assert.equal(r.outcome, "ok");
    });

    it("a group back since it was left (a newer chat message) is asked again", async () => {
        markGroupGone("g1", { at: 100, reason: "leave" });
        insertMessage({ msgId: "m-back", threadId: "g1", senderId: "u1", type: "text", text: "x", timestamp: 200 });
        const api = refusingApi();
        await runBoardPass(api, { reminders: false, delayMs: 0 });
        assert.ok(api.asked.includes("g1"));
    });

    it("counts Zalo's not-a-member and group-not-found answers as gone, not failed: the stage is not partial", async () => {
        const api = refusingApi({ g1: 164, g2: 161, g3: -20018 });
        const r = await runBoardPass(api, { delayMs: 0 });
        assert.equal(r.stats.gone, 3);
        assert.equal(r.stats.failed, 0);
        assert.deepEqual(r.stats.failures, []);
        assert.deepEqual(r.stats.goneCodes, { 164: 1, 161: 1, "-20018": 1 });
        // Red before 3.8.0: these were failures, and every pass reported partial.
        assert.equal(r.outcome, "ok");
        // Its reminders are not asked once the board said the group is not ours.
        assert.ok(!api.asked.includes("r:g1"));
        assert.equal(getBoardGone("g1").code, 164);
        assert.equal(getSyncState("boardStale:g1"), null, "a gone thread is not flagged for the next pass");
    });

    it("a group's board answering 112 (a group left, lost or disbanded, as measured live) is gone", async () => {
        const api = refusingApi({ g1: 112 });
        const r = await runBoardPass(api, { delayMs: 0 });
        // Red before 3.9.0: 112 was not in the table, so every gone group failed on every pass.
        assert.equal(r.stats.gone, 1);
        assert.equal(r.stats.failed, 0);
        assert.deepEqual(r.stats.goneCodes, { 112: 1 });
        assert.equal(r.outcome, "ok");
        assert.ok(!api.asked.includes("r:g1"), "its reminders are not asked");
        assert.equal(getBoardGone("g1").code, 112);
    });

    it("112 outside a group's board is a failure, not gone: elsewhere it is Zalo's general answer", async () => {
        upsertThread({ threadId: "u1", type: "dm", name: "Person 1", lastUpdate: 50 });
        const api = refusingApi({ u1: 112 });
        const r = await runBoardPass(api, { thread: "u1", boards: false, delayMs: 0 });
        assert.equal(r.stats.gone, 0);
        assert.equal(r.stats.failed, 1);
        assert.deepEqual(r.stats.failCodes, { 112: 1 });
        assert.equal(getBoardGone("u1"), null);
        assert.equal(r.outcome, "partial");
    });

    it("a real failure is still a failure, listed alone, and the stage is partial", async () => {
        const api = refusingApi({ g1: 164, g2: 500 });
        const r = await runBoardPass(api, { reminders: false, delayMs: 0 });
        assert.equal(r.stats.failed, 1);
        assert.equal(r.stats.gone, 1);
        assert.deepEqual(
            r.stats.failures.map((f) => f.threadId),
            ["g2"],
        );
        assert.equal(r.outcome, "partial");
    });

    it("a gone thread is not asked again, and the stale-first order no longer puts it first", async () => {
        // A live board event once flagged g1; Zalo then said it is not a member.
        setSyncState("boardStale:g1", "1");
        const first = refusingApi({ g1: 164 });
        await runBoardPass(first, { reminders: false, concurrency: 1, delayMs: 0 });
        assert.equal(first.asked[0], "g1", "flagged first, as before");
        const second = refusingApi({ g1: 164 });
        const r = await runBoardPass(second, { reminders: false, concurrency: 1, delayMs: 0 });
        // Red before 3.8.0: g1 stayed flagged, went first and failed on every pass.
        assert.ok(!second.asked.includes("g1"));
        assert.equal(second.asked[0], "g5", "most recent first again");
        assert.equal(r.stats.skipped, 1);
        assert.equal(r.stats.failed, 0);
        assert.equal(r.outcome, "ok");
    });

    it("a gone thread comes back with a newer message, a live board event, or a group event that reaches us", async () => {
        await runBoardPass(refusingApi({ g1: 164, g2: 164, g3: 161 }), { reminders: false, delayMs: 0 });
        assert.ok(getBoardGone("g1") && getBoardGone("g2") && getBoardGone("g3"));
        upsertThread({ threadId: "g1", type: "group", lastUpdate: Date.now() + 60_000 });
        await new Promise((r) => setTimeout(r, 5));
        noteBoardChange({ type: "update_board", threadId: "g2" });
        storeGroupEvent(
            { type: "join", threadId: "g3", isSelf: true, data: { updateMembers: [{ id: "me" }] } },
            { ownId: "me" },
        );
        const api = refusingApi();
        await runBoardPass(api, { reminders: false, delayMs: 0 });
        for (const id of ["g1", "g2", "g3"]) {
            assert.ok(api.asked.includes(id), `${id} asked again`);
            assert.equal(getSyncState(boardGoneKey(id)), null, `${id} no longer recorded gone`);
        }
    });

    it("-T still asks about a thread recorded gone, so a check can prove it back", async () => {
        await runBoardPass(refusingApi({ g1: 164 }), { reminders: false, delayMs: 0 });
        const api = refusingApi();
        const r = await runBoardPass(api, { thread: "g1", reminders: false, delayMs: 0 });
        assert.deepEqual(api.asked, ["g1"]);
        assert.equal(r.stats.done, 1);
        assert.equal(getBoardGone("g1"), null);
    });

    it("writes one summary line per pass: counts and codes, no names or ids", async () => {
        markGroupGone("g4", { at: 100, reason: "leave" });
        const lines = [];
        await runBoardPass(refusingApi({ g1: 164, g2: 500 }), {
            reminders: false,
            delayMs: 0,
            log: (l) => lines.push(l),
        });
        assert.equal(lines.length, 1);
        const [line] = lines;
        assert.match(line, /^\[boards\] pass partial: done=3 gone=1 skipped=1 failed=1 rateLimited=no /);
        assert.match(line, /goneCodes=164x1/);
        assert.match(line, /failCodes=500x1/);
        // Red if an id or a name reaches the line.
        assert.doesNotMatch(line, /\bg\d\b|Group \d/);
    });
});
