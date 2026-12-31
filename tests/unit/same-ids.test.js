/** Ids are read the same way everywhere (src/core/same-ids.js). Every id is invented. */
import { assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { IdError, conversationKey, oneId, sameIds, sameRawIds } from "../../src/core/same-ids.js";
import { readThreadIds } from "../../src/core/hidden-chats.js";
import { argsFromOptions } from "../../src/commands/read.js";
import { ReadUsageError } from "../../src/zalo/reads.js";

before(() => assertSandboxed(CONFIG_DIR));

describe("one id", () => {
    it("ordinary ids stay as they are, numbers too", () => {
        for (const id of ["1001", "g1001", "me", "ME", "-1", "0", "zb:shop:42", "ge:7:5:leave", "m-1", 1001, -1, ""])
            assert.equal(oneId(id, "threadId"), id);
        assert.equal(oneId(undefined, "threadId"), undefined);
        assert.equal(oneId(null, "threadId"), null);
        assert.equal(oneId("\t1001\n", "threadId"), "1001");
    });

    it("a text longer than any id is refused at once", () => {
        assert.equal(oneId("1".repeat(256), "threadId"), "1".repeat(256));
        assert.throws(() => oneId("1".repeat(257), "threadId"), IdError);
        const from = performance.now();
        const long = `${"1".repeat(40_000)}x`;
        assert.throws(() => oneId(long, "threadId"), IdError);
        assert.throws(() => sameRawIds({ items: { [long]: "0" } }), IdError);
        assert.ok(performance.now() - from < 1000);
    });

    it("what is not one id is refused, with the argument's name", () => {
        for (const id of [
            "10 01",
            "01001",
            "+1001",
            "1001.0",
            "1e3",
            "1,001",
            "1001\u200b",
            "g01001",
            "gg1001",
            "g+1001",
            "g1001.0",
            "g1e3",
            "G1001",
            "0x3e9",
            '["1001"]',
            "\uff11",
            1.5,
            ["1001"],
            {},
            true,
        ])
            assert.throws(
                () => oneId(id, "groupId"),
                (e) => e instanceof IdError && e.field === "groupId" && /^BAD_ID: groupId is not/.test(e.message),
                JSON.stringify(id),
            );
    });

    it("compares a group with and without its letter", () => {
        assert.equal(conversationKey(" g1001 "), "1001");
        assert.equal(conversationKey(1001), "1001");
        assert.equal(conversationKey("zb:shop:1"), "zb:shop:1");
    });
});

describe("the ids of a call", () => {
    it("every input that names one, and nothing else", () => {
        assert.deepEqual(sameIds("zalo_react", { threadId: " 1 ", msgIds: ["2 ", 3], text: " hi ", forMsgId: " 4" }), {
            threadId: "1",
            msgIds: ["2", 3],
            text: " hi ",
            forMsgId: "4",
        });
        assert.throws(() => sameIds("zalo_react", { msgIds: ["2", "3 4"] }), /^IdError: BAD_ID: msgIds is not/);
    });

    it("of a raw read or write: lists, objects, objects by id, and lists given as text", () => {
        assert.deepEqual(
            sameRawIds({
                uid: " 1",
                data: [{ tId: "2 ", ids: [" 3"] }],
                items: { " 4 ": "y" },
                groups: '[" 5 "]',
                keyword: " z ",
            }),
            {
                uid: "1",
                data: [{ tId: "2", ids: ["3"] }],
                items: { 4: "y" },
                groups: '["5"]',
                keyword: " z ",
            },
        );
        assert.throws(() => sameRawIds({ data: [{ tId: "2 3" }] }), /data\.tId is not/);
        assert.throws(() => sameRawIds({ uid: ["1"] }), /uid is not/);
    });

    it("the conversations of a raw call are found wherever it names them", () => {
        for (const args of [
            { groups: ["1001"] },
            { userId: "1001" },
            { items: { 1001: "5" } },
            { items: { g1001: "5" } },
            { items: [{ tId: "1001" }] },
            { queueInfo: { 1001: "5" } },
            { queueInfo: '{"1001":"5"}' },
            { group: ["g1001"] },
        ])
            assert.deepEqual(readThreadIds(args), ["1001"], JSON.stringify(args));
        assert.deepEqual(readThreadIds({ queueInfo: {}, lastActId: "0" }), []);
    });

    it("a shape the call does not document is refused, with the argument's name", () => {
        for (const [name, args] of [
            ["last-messages", { items: [{ 1001: "5" }] }],
            ["last-messages", { items: { a: { 1001: "5" } } }],
            ["last-messages", { items: { 1001: { id: "1002" } } }],
            ["last-messages", { items: [{ toId: "1001" }] }],
            ["last-messages", { items: [{ id: "1002", conversationId: "1001" }] }],
            ["last-messages", { items: JSON.stringify(JSON.stringify({ 1001: "5" })) }],
            ["last-messages", { items: ['{"1001":"5"}'] }],
            ["offline-check", { queueInfo: { group: { 1001: "5" } } }],
            ["offline-check", { queueInfo: ["1001"] }],
            ["last-seen", { group: [{ tid: "1001" }] }],
            ["last-seen", { oneone: [["1001"]] }],
            ["last-seen", { group: ['["1001"]'] }],
            ["message-status", { data: { tId: "1001" } }],
            ["message-status", { data: [{ tid: "1001" }] }],
            ["friend-verify", { versions: ["1001"] }],
            ["sync-action-media", { actions: [{ a: 1 }] }],
            ["sync-action-media", { actions: [{ destId: "1001", more: { destId: "1002" } }] }],
            ["recent-search-update", { listRecent: [{ type: 0 }] }],
        ])
            assert.throws(
                () => sameIds("zalo_read", { name, args }),
                (e) => e instanceof IdError && e.message.startsWith(`BAD_ID: ${Object.keys(args)[0]}`),
                JSON.stringify([name, args]),
            );
    });

    it("an element may carry what the list it comes from gives with it", () => {
        const topics = [{ topicId: "g5", type: 1, title: "x", params: { a: 1 }, createTime: 5 }];
        assert.deepEqual(sameIds("zalo_write", { name: "pin-reorder", args: { topics } }).args.topics, topics);
        assert.throws(
            () => sameIds("zalo_write", { name: "pin-reorder", args: { topics: [{ title: "x" }] } }),
            IdError,
        );
        const items = [{ id: "1001", msgId: "5", type: 1, isGroup: true }];
        assert.deepEqual(sameIds("zalo_read", { name: "last-messages", args: { items } }).args.items, items);
        assert.deepEqual(readThreadIds({ items }), ["1001"]);
    });

    it("the people and conversations of the calls that name them in their own way", () => {
        for (const [name, args] of [
            ["noise-ids", { ids: ["1001"] }],
            ["mini-profiles", { ids: ["1001"] }],
            ["friend-context", { ids: "1001" }],
            ["profile-rank", { id: "1001" }],
            ["noised-uids", { friends: ["1001"], groups: [] }],
            ["friend-verify", { versions: ["1001_7"] }],
            ["recent-search-update", { listRecent: [{ userId: "g1001", isGroup: true, name: "x" }] }],
            ["sync-action-media", { actions: [{ destId: "1001", isGroup: 0, cmi: 5 }] }],
        ])
            assert.deepEqual(readThreadIds(args, name), ["1001"], name);
        // A label's and an effect's ids are nobody's.
        assert.deepEqual(readThreadIds({ ids: ["1001"] }, "label-delete"), []);
        assert.deepEqual(readThreadIds({ id: 1001, add: ["1002"], remove: [] }, "label-update"), ["1002"]);
        assert.deepEqual(readThreadIds({ id: 1001 }, "sticker-effect"), []);
    });

    it("`read run` takes them the same way", () => {
        assert.deepEqual(argsFromOptions("important-messages", { arg: ["uid= 1001 "] }), { uid: "1001" });
        assert.throws(() => argsFromOptions("important-messages", { arg: ["uid=10 01"] }), ReadUsageError);
    });
});
