/**
 * What a call names by its own id is looked for once per call, in one statement, and is in the conversation the cache
 * knows for it. Red if a long list of messages costs a lock each, if a message stored before its conversation was
 * known is refused under that conversation, or if a note or a listed reminder passes under another one.
 *
 * Every id here is fake (tests/unit/no-real-ids.test.js).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    closeDb,
    getThreadsOfMessages,
    initDb,
    insertMessage,
    upsertBoardItem,
    upsertReminder,
    upsertThread,
} from "../../src/core/db.js";
import { aliasFor } from "../../src/core/contact-names.js";
import { hiddenChatsFor, resetHiddenChatsRegistry } from "../../src/core/hidden-chats.js";
import { statementsSoFar } from "../../src/core/loop-work.js";
import { callLookupMiddleware, callLookups } from "../../src/mcp/call-lookup.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { accessRefusal } from "../../src/mcp/routed-threads.js";

const OWN = "1000000000000000001";
const HIDDEN = "1000000000000000002";
const PEER = "1000000000000000004";
const OTHER = "1000000000000000006";
const GROUP = "2000000000000000005";
const OTHER_GROUP = "2000000000000000007";
const UNMATCHED = "oneone/VNOISED0000000000000000000000091";
const UNMATCHED_GROUP = "group/VNOISED0000000000000000000000092";
const MANY = Array.from({ length: 50 }, (_, i) => `71000000001${String(i).padStart(2, "0")}`);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-own-conversation-"));

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    initDb(join(ROOT, "zalo.sqlite"));
    for (const [threadId, type] of [
        [PEER, "dm"],
        [OTHER, "dm"],
        [GROUP, "group"],
        [OTHER_GROUP, "group"],
        [UNMATCHED, "dm"],
        [UNMATCHED_GROUP, "group"],
    ])
        upsertThread({ threadId, type, name: `T${threadId.slice(-1)}`, lastUpdate: 1 });
    const put = (msgId, threadId) =>
        insertMessage({
            msgId,
            threadId,
            senderId: OWN,
            senderName: "",
            text: "hello",
            timestamp: Date.now(),
            type: "text",
            raw_data: { cliMsgId: `9${msgId}` },
        });
    for (const id of MANY) put(id, PEER);
    put("7100000000901", UNMATCHED);
    put("7100000000902", UNMATCHED_GROUP);
    upsertReminder({ id: `${GROUP}:r1`, reminderId: "r1", threadId: GROUP, threadType: "group" });
    upsertBoardItem({ threadId: GROUP, threadType: "group", boardType: 3, itemId: "31", title: "Poll" });
    upsertBoardItem({ threadId: GROUP, threadType: "group", boardType: 1, itemId: "41", title: "Note" });
    // One hidden chat, so that every step that looks for one does.
    resetHiddenChatsRegistry();
    hiddenChatsFor(OWN, { stateDir: ROOT }).setFromServer({ threads: [{ thread_id: HIDDEN }] });
});
after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});

/** The tools over a session that answers `answers[method]`; `calls` has the methods asked. */
function server(answers = {}) {
    const calls = [];
    const api = new Proxy(
        { getOwnId: () => OWN, getContext: () => ({ uid: OWN }) },
        {
            get: (t, p) =>
                p in t
                    ? t[p]
                    : typeof p !== "string" || p === "then" || p === "listener"
                      ? undefined
                      : async () => {
                            calls.push(p);
                            return answers[p] ?? {};
                        },
        },
    );
    const map = new Map();
    registerTools(
        { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
        api,
        { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], getThreadType: () => null },
        { isWatched: () => true },
        {},
        { ready: true, get: () => null, search: () => [] },
        ROOT,
    );
    const call = async (name, args) => {
        const { meta, handler } = map.get(name);
        const parsed = meta.inputSchema.parse(args);
        const from = statementsSoFar().locks;
        const res = await handler(parsed, {});
        const locks = statementsSoFar().locks - from;
        return { locks, isError: res.isError === true, text: res.content.map((c) => c.text).join("\n") };
    };
    return { call, calls };
}

describe("what a call names is looked for once", () => {
    it("a message to view, fifty to react to or recall, a poll and a reminder take a lock or a few", async () => {
        // The books of names are read from the database once per process, by the first call that looks at one.
        aliasFor(PEER);
        const { call, calls } = server();
        const view = await call("zalo_view_media", { msgId: MANY[0] });
        assert.match(view.text, /has no media attachment/);
        assert.ok(view.locks <= 2, `view_media: ${view.locks} locks`);
        const react = await call("zalo_react", { msgIds: MANY, threadId: PEER, reaction: ":>" });
        assert.equal(react.isError, false, react.text);
        assert.deepEqual(calls, ["addReaction"]);
        assert.ok(react.locks <= 5, `react: ${react.locks} locks`);
        const undo = await call("zalo_undo", { msgIds: MANY, threadId: PEER, dryRun: true });
        assert.match(undo.text, /dryRun/);
        assert.ok(undo.locks <= 5, `undo: ${undo.locks} locks`);
        for (const [tool, args] of [
            ["zalo_poll", { action: "info", pollId: "31" }],
            ["zalo_reminder", { action: "info", reminderId: "r1" }],
        ]) {
            const r = await call(tool, args);
            assert.equal(r.isError, false, r.text);
            assert.ok(r.locks <= 1, `${tool}: ${r.locks} locks`);
        }
        assert.deepEqual(calls, ["addReaction", "getPollDetail", "getReminder"]);
    });

    it("many messages are one statement; the steps of a call share it, two calls do not", async () => {
        const from = statementsSoFar().statements;
        assert.deepEqual(
            [...getThreadsOfMessages([...MANY, "7199999999999"]).values()],
            MANY.map(() => PEER),
        );
        assert.equal(statementsSoFar().statements - from, 1);
        const asked = [];
        const look = callLookups({
            messageThreads: (ids) => (asked.push(ids), new Map([["1", "a"]])),
            boardThreads: (kind, id) => (asked.push(`${kind} ${id}`), ["b"]),
        });
        const step = callLookupMiddleware().wrap("zalo_react", async () => {
            await null;
            return [look.messageThread("1"), look.messageThread(2), look.pollThreads("5"), look.pollThreads("5")];
        });
        for (let i = 0; i < 2; i++) assert.deepEqual(await step({ msgIds: ["1", "2"] }), ["a", null, ["b"], ["b"]]);
        assert.deepEqual(asked, [["1", "2"], "poll 5", ["1", "2"], "poll 5"]);
        assert.equal(look.messageThread("1"), "a", "outside a call too");
    });
});

describe("a message whose conversation was not known when it was stored", () => {
    it("is taken in the conversation the owner's connection names", async () => {
        for (const [msgId, threadId] of [
            ["7100000000901", PEER],
            ["7100000000902", GROUP],
        ]) {
            const { call, calls } = server();
            assert.match((await call("zalo_view_media", { msgId, threadId })).text, /has no media attachment/);
            const act = { msgId, threadId, cliMsgId: "9001" };
            const react = await call("zalo_react", { ...act, reaction: ":>" });
            assert.equal(react.isError, false, react.text);
            assert.deepEqual(calls, ["addReaction"]);
            for (const tool of ["zalo_undo", "zalo_delete_message"])
                assert.doesNotMatch((await call(tool, { ...act, dryRun: true })).text, /WRONG_CONVERSATION/, tool);
        }
        // One whose conversation is known stays in it.
        const { call } = server();
        const wrong = await call("zalo_view_media", { msgId: MANY[0], threadId: OTHER });
        assert.match(wrong.text, /WRONG_CONVERSATION/);
    });

    it("is refused to a caller limited to a conversation, whichever it names", () => {
        const look = { messageThread: () => UNMATCHED, pollThreads: () => [], reminderThreads: () => [] };
        const check = (t) => (t === PEER ? { ok: true } : { ok: false, code: "OUTSIDE_SENDER_RULE", message: "no" });
        const limited = { check, look, limitedCode: "OUTSIDE_SENDER_RULE" };
        for (const tool of ["zalo_view_media", "zalo_react", "zalo_undo", "zalo_delete_message"])
            assert.match(accessRefusal(tool, { msgId: "1", threadId: PEER }, limited) ?? "", /^OUTSIDE_SENDER_RULE/);
    });
});

describe("a note or a reminder in another conversation than the one named", () => {
    it("a note, by its id", async () => {
        const { call, calls } = server();
        const edit = { action: "edit", noteId: "41", title: "x" };
        assert.match(
            (await call("zalo_note", { ...edit, groupId: OTHER_GROUP })).text,
            /WRONG_CONVERSATION: noteId 41/,
        );
        assert.deepEqual(calls, []);
        assert.doesNotMatch((await call("zalo_note", { ...edit, groupId: GROUP })).text, /WRONG_CONVERSATION/);
    });

    it("the messages of a raw recall, looked for in one statement", async () => {
        const { call, calls } = server();
        const recall = (args) => call("zalo_write", { name: "multi-undo", args, dryRun: true });
        const msgs = MANY.map((globalMsgId) => ({ cliMsgIdUndo: `9${globalMsgId}`, globalMsgId }));
        for (const given of [msgs, JSON.stringify(msgs)])
            assert.match(
                (await recall({ toId: OTHER, msgs: given })).text,
                /WRONG_CONVERSATION: msgs \d+ .*toId names/,
            );
        const group = { name: "multi-undo-group", args: { groupId: GROUP, msgs }, dryRun: true };
        assert.match((await call("zalo_write", group)).text, /WRONG_CONVERSATION/);
        const right = await recall({ toId: PEER, msgs });
        assert.doesNotMatch(right.text, /WRONG_CONVERSATION/);
        assert.ok(right.locks <= 3, `${right.locks} locks`);
        assert.deepEqual(calls, []);
    });

    it("a reminder nobody stored, once its conversation's list was read", async () => {
        const { call, calls } = server({ getListReminder: [{ reminderId: "r71", params: { title: "x" } }] });
        const elsewhere = { action: "remove", reminderId: "r71", threadId: OTHER, dryRun: true };
        assert.doesNotMatch((await call("zalo_reminder", elsewhere)).text, /WRONG_CONVERSATION/);
        const listed = await call("zalo_reminder", { action: "list", threadId: PEER, page: 1 });
        assert.equal(listed.isError, false, listed.text);
        calls.length = 0;
        assert.match((await call("zalo_reminder", elsewhere)).text, /WRONG_CONVERSATION: reminderId r71/);
        assert.doesNotMatch((await call("zalo_reminder", { ...elsewhere, threadId: PEER })).text, /WRONG_CONVERSATION/);
        assert.deepEqual(calls, []);
    });
});
