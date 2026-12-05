/**
 * The `conversation_gone` event for consumers (a companion keeping its own copy of the account's conversations): a
 * conversation deleted (live, in the zCloud queue, or by this server's own zalo_conversation delete), a group
 * disbanded, left or removed from. Ids only; once per conversation; to the webhook and the live buffer. Also the two
 * My Documents helpers the same consumers use: zalo_lookup_user {self: true} gives `myDocumentsId`, and
 * zalo_get_history takes `me`. Every id is made up.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import {
    CONVERSATION_GONE_DEDUP_MS,
    conversationGoneEvent,
    daemonConversationGoneSink,
    emitConversationGone,
    resetConversationGone,
    setConversationGoneSink,
} from "../../src/core/conversation-gone.js";
import { clearConversationUpTo, settleConversationClears } from "../../src/core/live-store.js";
import { applyGroupExit, setGroupGoneSink } from "../../src/core/group-exit.js";
import { CONVERSATION_ACTIONS } from "../../src/mcp/actions-conversation.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const MYDOCS = "9009";
const DM = "5001";
const GROUP = "8001";
const T = Date.UTC(2026, 11, 1, 9, 0, 0);
const DIR = mkdtempSync(join(SANDBOX_HOME, "conversation-gone-"));
let events;

beforeEach(() => {
    const h = initDb(join(DIR, "zalo.sqlite"));
    h.exec("DELETE FROM messages; DELETE FROM threads;");
    upsertThread({ threadId: DM, type: "dm", name: "A", lastUpdate: T });
    upsertThread({ threadId: GROUP, type: "group", name: "G", lastUpdate: T });
    for (let i = 0; i < 3; i++)
        insertMessage({
            msgId: `71000000000${i}`,
            threadId: DM,
            senderId: DM,
            senderName: "",
            text: "x",
            timestamp: T - 1000 + i,
            type: "text",
        });
    resetConversationGone();
    events = [];
    setConversationGoneSink((e) => events.push(e));
    setGroupGoneSink(() => {});
});
after(() => {
    resetConversationGone();
    setGroupGoneSink(null);
});

describe("conversation_gone: the event", () => {
    it("has exactly the agreed shape: ids, a type, a reason word and an ISO time", () => {
        const e = conversationGoneEvent({
            accountId: OWN_ID,
            threadId: GROUP,
            threadType: "group",
            reason: "left",
            at: T,
        });
        assert.deepEqual(e, {
            event: "conversation_gone",
            accountId: OWN_ID,
            threadId: GROUP,
            threadType: "group",
            reason: "left",
            at: new Date(T).toISOString(),
        });
        assert.throws(
            () => conversationGoneEvent({ threadId: DM, reason: "archived" }),
            /not a conversation_gone reason/,
        );
        assert.equal(conversationGoneEvent({ threadId: DM, reason: "deleted" }).threadType, undefined);
    });

    it("is emitted once per conversation and reason in a minute, and held until a sink is installed", () => {
        setConversationGoneSink(null);
        assert.ok(emitConversationGone({ threadId: DM, reason: "deleted", at: T }, { now: 1000 }));
        assert.equal(emitConversationGone({ threadId: DM, reason: "deleted", at: T }, { now: 2000 }), null);
        assert.ok(
            emitConversationGone({ threadId: DM, reason: "deleted" }, { now: 1000 + CONVERSATION_GONE_DEDUP_MS }),
        );
        assert.equal(events.length, 0, "held: no sink");
        setConversationGoneSink((e) => events.push(e));
        assert.deepEqual(
            events.map((e) => e.threadId),
            [DM, DM],
            "the held events, in order, once the sink is there",
        );
    });

    it("the daemon's sink posts it to the webhook and the live buffer, with the account id; a hidden chat's nowhere", () => {
        const posted = [];
        const pushed = [];
        const sink = daemonConversationGoneSink({
            accountId: OWN_ID,
            webhook: { enqueue: (key, payload) => posted.push([key, payload]) },
            buffer: { pushSystem: (e) => pushed.push(e) },
            isHidden: (id) => id === "5999",
        });
        sink(conversationGoneEvent({ threadId: GROUP, threadType: "group", reason: "disbanded", at: T }));
        sink(conversationGoneEvent({ threadId: "5999", threadType: "dm", reason: "deleted", at: T }));
        assert.deepEqual(posted, [
            [
                null,
                {
                    event: "conversation_gone",
                    accountId: OWN_ID,
                    threadId: GROUP,
                    threadType: "group",
                    reason: "disbanded",
                    at: new Date(T).toISOString(),
                },
            ],
        ]);
        assert.equal(pushed.length, 1);
        assert.equal(pushed[0].type, "conversation_gone");
        assert.equal(pushed[0].threadId, GROUP);
        assert.match(pushed[0].text, /8001 \(group\) gone: disbanded/);
    });
});

describe("conversation_gone: where it comes from", () => {
    it("a conversation delete (live or zCloud): reason deleted, the cached type, once even when seen again", async () => {
        const r = clearConversationUpTo({ threadId: DM, at: T });
        await settleConversationClears();
        assert.equal(r.deleted, 3);
        assert.deepEqual(events, [
            {
                event: "conversation_gone",
                threadId: DM,
                threadType: "dm",
                reason: "deleted",
                at: new Date(T).toISOString(),
            },
        ]);
        // The same delete again (the cloud queue after the live event, a replay), past the dedup window: the marker
        // already stands there, so nothing new is said.
        resetConversationGone();
        setConversationGoneSink((e) => events.push(e));
        clearConversationUpTo({ threadId: DM, at: T });
        assert.equal(events.length, 1);
        // A later delete of the same conversation is news again.
        resetConversationGone();
        setConversationGoneSink((e) => events.push(e));
        clearConversationUpTo({ threadId: DM, at: T + 60_000 });
        assert.equal(events.length, 2);
    });

    for (const [exit, reason] of [
        ["leave", "left"],
        ["removed", "removed"],
        ["blocked", "removed"],
        ["disbanded", "disbanded"],
    ]) {
        it(`a group exit "${exit}" is conversation_gone "${reason}", with the exit's time`, async () => {
            await applyGroupExit({ ownId: OWN_ID, threadId: GROUP, reason: exit, at: T, mode: "keep" });
            assert.deepEqual(events, [
                {
                    event: "conversation_gone",
                    accountId: OWN_ID,
                    threadId: GROUP,
                    threadType: "group",
                    reason,
                    at: new Date(T).toISOString(),
                },
            ]);
        });
    }

    it("a keep -> purge switch acting on a group already gone says nothing new", async () => {
        await applyGroupExit({
            ownId: OWN_ID,
            threadId: GROUP,
            reason: "leave",
            at: T,
            mode: "purge",
            source: "policy",
        });
        assert.equal(events.length, 0);
    });

    it("this server's own zalo_conversation delete says it at once", async () => {
        const deleted = [];
        const ctx = {
            api: { deleteChat: async (anchor, threadId) => deleted.push(threadId) },
            ownId: () => OWN_ID,
            threadType: () => 0,
            threadTypeName: () => "dm",
        };
        const r = await CONVERSATION_ACTIONS.delete.run(
            { threadId: DM, senderId: DM, cliMsgId: "1700000000001", msgId: "710000000002" },
            ctx,
        );
        assert.equal(r.success, true);
        assert.deepEqual(deleted, [DM]);
        assert.equal(events.length, 1);
        assert.deepEqual([events[0].threadId, events[0].reason, events[0].accountId], [DM, "deleted", OWN_ID]);
        // Zalo's echo of that delete, dated before the marker the action raised, says nothing more.
        resetConversationGone();
        setConversationGoneSink((e) => events.push(e));
        clearConversationUpTo({ threadId: DM, at: T });
        assert.equal(events.length, 1);
    });
});

describe("My Documents for the consumers", () => {
    function tools() {
        const registered = new Map();
        const api = {
            getOwnId: () => OWN_ID,
            getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
            fetchAccountInfo: async () => ({ profile: { userId: OWN_ID, displayName: "Owner" } }),
            getUserInfo: async () => ({ changed_profiles: {}, unchanged_profiles: {} }),
        };
        const server = { registerTool: (n, _meta, h) => registered.set(n, h) };
        const buffer = { read: () => ({ messages: [] }), getStats: () => [], getThreadType: () => "dm" };
        registerTools(server, api, buffer, {}, { limits: {} }, { ready: true, get: () => null, search: () => [] });
        return async (n, args) => {
            const r = await registered.get(n)(args, {});
            const text = r.content?.[0]?.text ?? "";
            return r.isError ? { error: text } : JSON.parse(text);
        };
    }

    it("zalo_lookup_user {self: true} gives myDocumentsId", async () => {
        const r = await tools()("zalo_lookup_user", { self: true });
        assert.equal(r.ownId, OWN_ID);
        assert.equal(r.myDocumentsId, MYDOCS);
    });

    it("zalo_get_history takes `me` and the account's own uid for My Documents", async () => {
        upsertThread({ threadId: MYDOCS, type: "dm", name: "My Documents", lastUpdate: T });
        insertMessage({
            msgId: "7200000001",
            threadId: MYDOCS,
            senderId: OWN_ID,
            senderName: "",
            text: "note to self",
            timestamp: T,
            type: "text",
        });
        const call = tools();
        for (const threadId of ["me", OWN_ID]) {
            const r = await call("zalo_get_history", { threadId });
            assert.equal(r.error, undefined, r.error);
            assert.equal(r.threadId, MYDOCS, threadId);
            assert.deepEqual(
                r.messages.map((m) => m.msgId),
                ["7200000001"],
            );
        }
        assert.match((await call("zalo_get_history", { threadId: "me", threadType: "group" })).error, /Error/);
    });
});
