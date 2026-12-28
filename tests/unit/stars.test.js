/**
 * Starred messages (src/core/stars.js): the owner's own list on this device, over all conversations.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    closeDb,
    getMessageById,
    initDb,
    insertMessage,
    recordReactionMark,
    recordReadWatermark,
    upsertReaction,
} from "../../src/core/db.js";
import { focusPage } from "../../src/core/focus-lists.js";
import { canStar, messageDetails } from "../../src/core/message-extras.js";
import { star, starredAt, starredPage, unstar } from "../../src/core/stars.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-stars-"));
let n = 0;
let path;
const put = (msgId, threadId = "7", type = "text") =>
    insertMessage({
        msgId,
        threadId,
        senderId: "3",
        text: `m${msgId}`,
        type,
        timestamp: Number(msgId),
        raw_data: "{}",
    });
const ids = (page) => page.hits.map((h) => h.row.msgId);

beforeEach(() => {
    path = join(ROOT, `${n++}.db`);
    initDb(path);
});
after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});

describe("the messages that ask for the account, and its own others reacted to", () => {
    const OWN = "100";
    const add = (msgId, senderId, raw = {}, threadId = "7", type = "text") =>
        insertMessage({
            msgId,
            threadId,
            senderId,
            text: "x",
            type,
            timestamp: Number(msgId),
            raw_data: JSON.stringify(raw),
        });
    const naming = (uid) => ({ mentions: [{ uid, pos: 0, len: 1 }] });

    it("mentions: of the account or everyone from others, and every important or urgent one; newest first", () => {
        add("11", "200", naming(OWN));
        add("12", "200", naming("300"));
        add("13", "0", naming("-1"));
        add("14", "200", { urgency: 1 }, "8");
        add("15", "200", naming("-1"), "9");
        add("16", "200", naming(OWN), "7", "deleted");
        add("17", "200");
        const page = (o) => focusPage("mentions", { ownId: OWN, ...o });
        assert.deepEqual(ids(page()), ["15", "14", "11"]);
        assert.deepEqual(ids(page({ excludeThreadIds: ["9"] })), ["14", "11"]);
        assert.deepEqual(ids(page({ threadId: "7" })), ["11"]);
        const first = page({ limit: 2 });
        assert.deepEqual([ids(first), first.hasMore], [["15", "14"], true]);
        const rest = page({ limit: 2, cursor: first.nextCursor });
        assert.deepEqual([ids(rest), rest.hasMore, rest.nextCursor], [["11"], false, null]);
        assert.throws(() => page({ cursor: "r1_2" }), /not a nextCursor/);
    });

    it("reactions: the last reacted to first, never for the account's own tap or another's message", () => {
        add("11", "0");
        add("12", OWN);
        add("13", "200");
        add("14", OWN);
        for (const [msgId, userId, timestamp] of [
            ["11", "200", 900],
            ["12", "200", 500],
            ["12", "300", 800],
            ["13", "300", 950],
            ["14", OWN, 990],
        ])
            upsertReaction({ msgId, threadId: "7", userId, icon: "/-heart", timestamp });
        const page = (o) => focusPage("reactions", { ownId: OWN, ...o });
        assert.deepEqual(ids(page()), ["11", "12"]);
        const first = page({ limit: 1 });
        assert.deepEqual([ids(first), ids(page({ limit: 1, cursor: first.nextCursor }))], [["11"], ["12"]]);
    });
});

describe("what a row of these lists says beside its message", () => {
    const OWN = "100";
    const add = (msgId, senderId, threadId, raw = {}) =>
        insertMessage({
            msgId,
            threadId,
            senderId,
            text: "x",
            type: "text",
            timestamp: Number(msgId),
            raw_data: JSON.stringify(raw),
        });

    it("mentions: whether it was read, only where that is known, never of the account's own", () => {
        const urgent = { urgency: 1 };
        for (const [msgId, from, thread] of [
            ["11", "200", "7"],
            ["13", "200", "7"],
            ["10", OWN, "7"],
            ["12", "200", "8"],
        ])
            add(msgId, from, thread, urgent);
        recordReadWatermark({ threadId: "7", msgId: "12", ts: 12 });
        const said = focusPage("mentions", { ownId: OWN }).hits.map((h) => [h.row.msgId, h.beside]);
        assert.deepEqual(said, [
            ["13", { readOnZalo: false }],
            ["12", {}],
            ["11", { readOnZalo: true }],
            ["10", {}],
        ]);
    });

    it("reactions: the newest one with its time, and whether it was looked at, only where that is known", () => {
        const tap = (msgId, threadId, userId, icon, timestamp, reactId) =>
            upsertReaction({ msgId, threadId, userId, icon, timestamp, reactId });
        const of = () =>
            Object.fromEntries(
                focusPage("reactions", { ownId: OWN }).hits.map((h) => [h.row.msgId, h.beside.reaction]),
            );
        add("11", OWN, "7");
        add("12", OWN, "7");
        add("13", OWN, "8");
        tap("11", "7", "200", "/-heart", 500, "50");
        tap("11", "7", "300", ":>", 600, "60");
        tap("11", "7", OWN, "/-strong", 700, "70");
        tap("12", "7", "200", "/-heart", 800, "80");
        tap("13", "8", "200", "/-heart", 900);
        assert.deepEqual(of()["11"], { userId: "300", name: null, icon: ":>", at: new Date(600).toISOString() });
        recordReactionMark({ threadId: "7", column: "reactSeenId", msgId: "60" });
        assert.deepEqual([of()["11"].seen, of()["12"].seen, "seen" in of()["13"]], [true, false, false]);
        recordReadWatermark({ threadId: "7", msgId: "99", ts: 850 });
        assert.equal(of()["12"].seen, true, "something later was read there");
    });
});

describe("starred messages", () => {
    it("are listed by when they were starred, a page at a time, over all conversations", () => {
        for (const [id, t] of [
            ["11", "7"],
            ["12", "8"],
            ["13", "7"],
            ["14", "9"],
        ])
            put(id, t);
        star([getMessageById("13")], 100);
        star([getMessageById("11"), getMessageById("12")], 200);
        star([getMessageById("14")], 300);
        const first = starredPage(canStar, { limit: 2 });
        assert.deepEqual([ids(first), first.hasMore], [["14", "12"], true]);
        const rest = starredPage(canStar, { limit: 2, cursor: first.nextCursor });
        assert.deepEqual([ids(rest), rest.hasMore, rest.nextCursor], [["11", "13"], false, null]);
        assert.deepEqual(ids(starredPage(canStar, { threadId: "7" })), ["11", "13"]);
        assert.deepEqual(ids(starredPage(canStar, { excludeThreadIds: ["9"] })), ["12", "11", "13"], "a hidden chat");
        assert.throws(() => starredPage(canStar, { cursor: "x" }), /nextCursor/);
    });

    it("a message says when it was starred, over a restart too", () => {
        put("11");
        star([getMessageById("11")], 100);
        assert.equal(messageDetails(getMessageById("11")).starredAt, 100);
        initDb(path);
        assert.equal(starredAt("11"), 100);
        unstar(["11"]);
        assert.deepEqual([starredAt("11"), messageDetails(getMessageById("11"))], [null, {}]);
        assert.deepEqual(ids(starredPage(canStar)), []);
    });

    it("a recalled message and an event's card cannot be starred, and one recalled later is not listed", () => {
        put("11", "7", "deleted");
        put("12", "7", "event");
        put("13");
        assert.deepEqual(
            ["11", "12", "13", "99"].map((id) => canStar(getMessageById(id))),
            [false, false, true, false],
        );
        star([getMessageById("13")], 100);
        assert.equal(starredPage(() => false).hits.length, 0);
    });

    it("the tools: star and unstar an album, and list them with zalo_search_messages", async () => {
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            { getOwnId: () => "3", getContext: () => ({}) },
            { getStats: () => [], getThreadType: () => "dm", readCursor: () => 0 },
            { isWatched: () => true },
            {},
        );
        const call = async (name, args) => {
            const { meta, handler } = map.get(name);
            const res = await handler(meta.inputSchema.parse(args), {});
            return res.isError ? res.content[0].text : JSON.parse(res.content[0].text);
        };
        for (const id of ["11", "12", "13"]) put(id);
        put("14", "7", "deleted");
        assert.match(await call("zalo_note", { action: "star" }), /msgId is required/);
        assert.match(await call("zalo_note", { action: "star", msgIds: ["11", "14"] }), /cannot be starred: 14/);
        assert.equal(starredAt("11"), null, "all or none");
        const { starredAt: at } = await call("zalo_note", { action: "star", msgIds: ["11", "12"] });
        assert.deepEqual([starredAt("11"), starredAt("12")], [at, at]);
        const { messages, hasMore } = await call("zalo_search_messages", { starred: true });
        assert.deepEqual(
            [messages.map((m) => [m.msgId, m.starredAt]), hasMore],
            [
                [
                    ["12", at],
                    ["11", at],
                ],
                false,
            ],
        );
        assert.match(await call("zalo_search_messages", { starred: true, query: "m" }), /starred/);
        await call("zalo_note", { action: "unstar", msgId: "11" });
        assert.equal((await call("zalo_search_messages", { starred: true })).count, 1);
    });
});
