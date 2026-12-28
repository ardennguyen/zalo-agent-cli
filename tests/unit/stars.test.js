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
import { closeDb, getMessageById, initDb, insertMessage } from "../../src/core/db.js";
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
