/**
 * A 1-1 conversation a restore stored under the phone's opaque id (`oneone/<id>`), because Zalo was limiting lookups:
 * the fill-in moves it into the conversation of the user it resolves to, and a daemon runs the fill-in by itself.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
    closeDb,
    getMessages,
    getThreadNames,
    initDb,
    insertMessage,
    listOpaqueDms,
    raiseDeleteMarker,
    rekeyOpaqueDm,
    upsertReaction,
    upsertThread,
} from "../../src/core/db.js";
import {
    fillDeferredNames,
    queueDeferredNames,
    readDeferredNames,
    startDeferredNames,
} from "../../src/core/sync-v2/deferred-names.js";
import { resetLookupCoolDown, runPacedBatches } from "../../src/zalo/custom/user-info.js";

const gid = (n) => `VNOISED${String(n).padStart(25, "0")}`;
let db;
let dir;
let seq = 0;

const row = (threadId, msgId, timestamp, extra = {}) =>
    insertMessage({
        msgId,
        threadId,
        senderId: "7",
        senderName: "",
        text: `m ${msgId}`,
        timestamp,
        type: "text",
        raw_data: {},
        ...extra,
    });

before(() => assertSandboxed(SANDBOX_CONFIG_DIR));
beforeEach(() => {
    resetLookupCoolDown();
    dir = join(SANDBOX_CONFIG_DIR, `deferred-chats-${seq++}`);
    mkdirSync(dir, { recursive: true });
    db = initDb(join(dir, "zalo.db"));
});
afterEach(() => {
    closeDb();
});

describe("a conversation stored under its opaque id", () => {
    it("is merged into the user's own, whose name stays; the opaque one is gone", async () => {
        upsertThread({ threadId: "111", type: "dm", name: "Alias", lastUpdate: 50 });
        row("111", "a", 50);
        upsertThread({ threadId: `oneone/${gid(1)}`, type: "dm", name: "", lastUpdate: 40 });
        for (let i = 0; i < 1200; i++) row(`oneone/${gid(1)}`, `b${i}`, 10 + i / 100);
        upsertReaction({ id: "r1", msgId: "b1", threadId: `oneone/${gid(1)}`, senderId: "7", icon: "x", timestamp: 1 });
        upsertThread({ threadId: `oneone/${gid(2)}`, type: "dm", name: "", lastUpdate: 60 });
        upsertThread({ threadId: `oneone/${gid(3)}`, type: "dm", name: "", lastUpdate: 70 });
        const users = new Map([
            [gid(1), { id: "111", name: "Zalo name" }],
            [gid(2), { id: "222", name: "Two" }],
        ]);
        let told;
        const r = await fillDeferredNames({}, dir, { resolveUsers: async () => users, onMoved: (m) => (told = m) });
        assert.deepEqual([r.chats, r.left], [2, 1]);
        assert.equal(getMessages("111", 5000).length, 1201);
        const names = getThreadNames();
        assert.equal(names.get("111").name, "Alias");
        assert.equal(names.get("222").name, "Two");
        assert.deepEqual(listOpaqueDms(), [gid(3)]);
        assert.deepEqual([...told.keys()], ["111", "222"]);
        assert.equal(db.prepare("SELECT threadId FROM reactions WHERE msgId = 'b1'").get().threadId, "111");
    });

    it("messages at or before the user's delete marker are dropped", () => {
        upsertThread({ threadId: "111", type: "dm", name: "", lastUpdate: 1 });
        raiseDeleteMarker("111", 100);
        upsertThread({ threadId: `oneone/${gid(1)}`, type: "dm", name: "", lastUpdate: 200 });
        row(`oneone/${gid(1)}`, "old", 90);
        row(`oneone/${gid(1)}`, "new", 200);
        rekeyOpaqueDm(gid(1), "111", "");
        assert.deepEqual(db.prepare("SELECT msgId, threadId FROM messages").all(), [{ msgId: "new", threadId: "111" }]);
        assert.deepEqual(listOpaqueDms(), []);
    });

    it("the marker holds for a conversation of more messages than one step moves", () => {
        upsertThread({ threadId: "111", type: "dm", name: "", lastUpdate: 1 });
        raiseDeleteMarker("111", 900);
        upsertThread({ threadId: `oneone/${gid(1)}`, type: "dm", name: "", lastUpdate: 2000 });
        for (let i = 1; i <= 2100; i++) row(`oneone/${gid(1)}`, `m${i}`, i);
        let steps = 0;
        while (rekeyOpaqueDm(gid(1), "111", "", { limit: 500 }) >= 500) steps++;
        assert.ok(steps >= 3);
        assert.deepEqual(db.prepare("SELECT threadId, COUNT(*) n, MIN(timestamp) t FROM messages GROUP BY 1").all(), [
            { threadId: "111", n: 1200, t: 901 },
        ]);
        assert.deepEqual(listOpaqueDms(), []);
    });

    it("anything but an opaque id and a user id is refused", () => {
        assert.equal(rekeyOpaqueDm("111", "222", ""), 0);
        assert.equal(rekeyOpaqueDm(gid(1), gid(2), ""), 0);
    });
});

describe("names, a step at a time", () => {
    it("a limit part way keeps what was done; untitled chats are named; a nameless account is asked once", async () => {
        upsertThread({ threadId: "111", type: "dm", name: "", lastUpdate: 5 });
        upsertThread({ threadId: "113", type: "dm", name: "", lastUpdate: 5 });
        for (let i = 0; i < 1100; i++) row("9", `s${i}`, 10 + i, { senderId: gid(1000 + i) });
        row("9", "known", 5, { senderId: "5000", senderName: "Known already" });
        queueDeferredNames(dir, { opaque: Array.from({ length: 1100 }, (_, i) => gid(1000 + i)) });
        const limit = () =>
            runPacedBatches(["x"], {
                batchSize: 1,
                call: async () => {
                    throw Object.assign(new Error("x"), { code: 221 });
                },
            });
        let steps = 0;
        const asked = [];
        const o = {
            resolveUsers: async (_api, ids, _log, { names }) => {
                assert.equal(names, false);
                if (++steps === 2) {
                    await limit();
                    return new Map();
                }
                return new Map(ids.map((id) => [id, { id: String(4000 + Number(id.slice(-4))), name: "" }]));
            },
            lookupNames: async (uids) => {
                asked.push(...uids);
                return new Map(uids.map((u) => [u, u === "113" ? "" : `N${u}`]));
            },
        };
        const first = await fillDeferredNames({}, dir, o);
        assert.deepEqual([first.filled, first.left, asked.length], [500, 600 + 499 + 2, 0]);
        assert.equal(readDeferredNames(dir).opaque.length, 600);
        resetLookupCoolDown();
        const second = await fillDeferredNames({}, dir, o);
        assert.equal(second.left, 1, "only the account without a name");
        assert.deepEqual(asked.slice(0, 2).sort(), ["111", "113"], "the conversations first");
        assert.ok(!asked.includes("5000"), "a name the database holds is not asked for");
        assert.equal(getThreadNames().get("111").name, "N111");
        assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE COALESCE(senderName, '') = ''").get().c, 0);
        // The process-wide rest of getUserInfo does not hold the daemon's fill-in, which has its own.
        await limit();
        queueDeferredNames(dir, { uids: ["6000"] });
        assert.equal((await fillDeferredNames({}, dir, o)).skipped, true);
        assert.equal((await fillDeferredNames({}, dir, { ...o, ownLimit: true })).left, 0);
        resetLookupCoolDown();
        const before = asked.length;
        await fillDeferredNames({}, dir, o);
        assert.equal(asked.length, before);
    });
});

describe("an account without a name", () => {
    it("is one Zalo answered for: after a failed request it is asked for again", async () => {
        upsertThread({ threadId: "114", type: "dm", name: "", lastUpdate: 5 });
        const asked = [];
        const lookupNames = async (uids) => {
            asked.push(...uids);
            return new Map();
        };
        // The request itself fails: this session can make none.
        assert.equal((await fillDeferredNames({}, dir)).left, 1);
        await fillDeferredNames({}, dir, { lookupNames });
        await fillDeferredNames({}, dir, { lookupNames });
        assert.deepEqual(asked, ["114", "114"]);
        await fillDeferredNames({}, dir, { lookupNames: async () => new Map([["114", "Named"]]) });
        assert.equal(getThreadNames().get("114").name, "Named");
    });
});

describe("the queue", () => {
    it("keeps what a restore adds to it while the fill-in runs", async () => {
        row("9", "a", 1, { senderId: gid(1) });
        queueDeferredNames(dir, { opaque: [gid(1)] });
        await fillDeferredNames({}, dir, {
            resolveUsers: async () => {
                queueDeferredNames(dir, { opaque: [gid(2)], uids: ["300"] });
                return new Map([[gid(1), { id: "100", name: "" }]]);
            },
            lookupNames: async () => new Map([["100", "One"]]),
        });
        assert.deepEqual(readDeferredNames(dir), { opaque: [gid(2)], uids: ["300"] });
    });
});

describe("startDeferredNames", () => {
    it("runs by itself, again after each pause, and a failure does not stop it", async () => {
        let runs = 0;
        const logs = [];
        // The daemon's timer is unref'd: alone it would let the test process end before the runs do.
        const alive = setInterval(() => {}, 1000);
        try {
            await new Promise((done) => {
                const d = startDeferredNames({
                    getApi: () => ({}),
                    accountDir: dir,
                    log: (m) => logs.push(m),
                    firstMs: 1,
                    everyMs: 1,
                    fill: async () => {
                        if (++runs === 1) throw new Error("no answer");
                        if (runs === 3) {
                            d.stop();
                            done();
                        }
                        return { filled: 2, chats: 1, left: 0 };
                    },
                });
            });
        } finally {
            clearInterval(alive);
        }
        assert.equal(runs, 3);
        assert.match(logs[0], /failed: no answer/);
    });
});
