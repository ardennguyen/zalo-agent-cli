/**
 * Per-agent privacy (routing `isolation`) on every tool that acts in a conversation: a call naming one that was never
 * routed to the caller is refused NOT_ROUTED before anything reaches Zalo, whether it names the conversation or only a
 * message, a poll or a reminder in it; an owner_access window opens it as for a read or a send; without isolation
 * nothing changes. The lists of zalo_conversation show only the caller's conversations.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage, upsertBoardItem, upsertReminder, upsertThread } from "../../src/core/db.js";
import { checkAgents } from "../../src/core/routing-policy.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { createAgentPresence, createSentByStore, resolveRouting } from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { ROUTED_THREADS, routedConversationList, routedRefusal } from "../../src/mcp/routed-threads.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const MYDOCS = "9009";
const MINE = "5001"; // routed to dev by a route naming it
const OTHERS = "5002"; // never routed to dev
const MY_GROUP = "8001"; // routed to dev
const OTHER_GROUP = "8002"; // never routed to dev
const DEV = { credential: "apikey:ba9876543210" };
const AGENTS = checkAgents([
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
]).value;
const ROUTING = {
    enabled: true,
    isolation: true,
    routes: [{ id: "mine", target: "dev", match: { threads: [MINE, MY_GROUP] } }],
    default: { target: "ai" },
};

const DIR = mkdtempSync(join(SANDBOX_HOME, "routing-privacy-"));
let seeded = false;
function seed() {
    if (seeded) return;
    seeded = true;
    initDb(join(DIR, "zalo.sqlite"));
    for (const [t, type] of [
        [MINE, "dm"],
        [OTHERS, "dm"],
        [MY_GROUP, "group"],
        [OTHER_GROUP, "group"],
    ])
        upsertThread({ threadId: t, type, name: `T${t}`, lastUpdate: 1700000000000 });
    const m = (msgId, threadId, cliMsgId) =>
        insertMessage({
            msgId,
            threadId,
            senderId: OWN_ID,
            senderName: "",
            text: "hello",
            timestamp: 1700000000000,
            type: "text",
            raw_data: JSON.stringify({ msgType: "webchat", cliMsgId, uidFrom: "0", content: "hello" }),
        });
    m("7100000000001", MINE, "1700000000001");
    m("7100000000002", OTHERS, "1700000000002");
    for (const [threadId, itemId] of [
        [MY_GROUP, "41"],
        [OTHER_GROUP, "42"],
    ])
        upsertBoardItem({ threadId, threadType: "group", boardType: 3, itemId, title: "Poll" });
    upsertReminder({ id: `${OTHER_GROUP}:r9`, reminderId: "r9", threadId: OTHER_GROUP, threadType: "group" });
}

/** The tools of one daemon with routing on, as `who`; `calls` lists what reached the session. */
function tools({ routing = ROUTING, who = DEV, ownerAccess = null } = {}) {
    seed();
    const calls = [];
    const api = {
        getOwnId: () => OWN_ID,
        getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
        getLabels: async () => ({ labelData: [] }),
        addReaction: async (_r, dest) => (calls.push(["addReaction", dest.threadId]), {}),
        setMute: async (_o, threadId) => (calls.push(["setMute", String(threadId)]), {}),
        votePoll: async (pollId) => (calls.push(["votePoll", String(pollId)]), {}),
        getPollDetail: async (pollId) => (calls.push(["getPollDetail", String(pollId)]), { poll_id: pollId }),
        getReminder: async (id) => (calls.push(["getReminder", String(id)]), {}),
        getPinConversations: async () => ({ conversations: [MINE, OTHERS, MY_GROUP] }),
        getGroupMembersInfo: async () => ({ profiles: {} }),
    };
    const routingNow = () =>
        resolveRouting({
            policy: {
                routing: {
                    ...routing,
                    agents: AGENTS.map(({ slug, name, credential, kind }) => ({ slug, name, credential, kind })),
                },
            },
        });
    const runtime = createRouterRuntime({
        routingNow,
        getApi: () => api,
        ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
        presence: createAgentPresence(),
        sentBy: createSentByStore(null),
        lang: "en",
        ownerAccess,
        log: () => {},
    });
    const registered = new Map();
    const server = { caller: who, registerTool: (n, _meta, h) => registered.set(n, h) };
    const buffer = {
        router: runtime,
        read: () => ({ messages: [], cursor: 0 }),
        getStats: () => [],
        getThreadType: (t) => (String(t).startsWith("8") ? "group" : "dm"),
        markRead: () => 0,
        readCursor: () => 0,
    };
    registerTools(
        server,
        api,
        buffer,
        { isWatched: () => true },
        { routing: { ...routing, agents: AGENTS } },
        { ready: true, get: () => null, search: () => [] },
        undefined,
    );
    const call = async (n, args) => {
        const r = await registered.get(n)({ allowUnknown: true, ...args }, {});
        const text = r.content?.[0]?.text ?? "";
        if (r.isError) return { error: text };
        try {
            return JSON.parse(text);
        } catch {
            return { text };
        }
    };
    return { call, calls };
}
const notRouted = (r) => /NOT_ROUTED/.test(r.error ?? "");

describe("per-agent privacy on the tools that act in a conversation", () => {
    it("zalo_react: refused where the conversation was never routed, sent where it was", async () => {
        const { call, calls } = tools();
        const r = await call("zalo_react", { msgId: "7100000000002", threadId: OTHERS, reaction: ":>" });
        assert.equal(notRouted(r), true, r.error);
        assert.deepEqual(calls, [], "nothing reached Zalo");
        const ok = await call("zalo_react", { msgId: "7100000000001", threadId: MINE, reaction: ":>" });
        assert.equal(ok.error, undefined, ok.error);
        assert.deepEqual(calls, [["addReaction", MINE]]);
    });

    it("a message named without its conversation is checked in the conversation the cache knows it in", async () => {
        const { call, calls } = tools();
        // zalo_undo and zalo_delete_message by msgId only (dryRun: nothing would be sent anyway).
        for (const tool of ["zalo_undo", "zalo_delete_message", "zalo_react"]) {
            const r = await call(tool, { msgId: "7100000000002", dryRun: true, reaction: ":>" });
            assert.equal(notRouted(r), true, `${tool}: ${r.error}`);
        }
        const mine = await call("zalo_undo", { msgId: "7100000000001", dryRun: true });
        assert.equal(notRouted(mine), false, mine.error);
        // A message the cache does not know: its conversation cannot be checked, so it is refused.
        const unknown = await call("zalo_delete_message", { msgId: "7100000000999", dryRun: true });
        assert.match(unknown.error ?? "", /NOT_ROUTED: the conversation of message 7100000000999 is not known/);
        // Forwarding a message out of a conversation never routed to the caller, into its own.
        const fwd = await call("zalo_forward_message", { msgId: "7100000000002", threadId: MINE });
        assert.equal(notRouted(fwd), true, fwd.error);
        assert.deepEqual(calls, []);
    });

    it("zalo_conversation: every action naming a conversation, and its lists show only the caller's", async () => {
        const { call, calls } = tools();
        assert.equal(notRouted(await call("zalo_conversation", { action: "mute", threadId: OTHERS })), true);
        assert.equal(
            notRouted(await call("zalo_conversation", { action: "hide", threadIds: [MINE, OTHERS], dryRun: true })),
            true,
            "one conversation of several is enough",
        );
        assert.equal(notRouted(await call("zalo_conversation", { action: "forget", orphans: true })), true);
        assert.deepEqual(calls, []);
        const mute = await call("zalo_conversation", { action: "mute", threadId: MINE });
        assert.equal(mute.error, undefined, mute.error);
        assert.deepEqual(calls, [["setMute", MINE]]);
        const pinned = await call("zalo_conversation", { action: "pinned" });
        assert.deepEqual(pinned.conversations, [MINE, MY_GROUP]);
        assert.equal(pinned.count, 2);
    });

    it("zalo_poll and zalo_reminder: checked in the group the cache knows the poll or reminder in", async () => {
        const { call, calls } = tools();
        assert.equal(notRouted(await call("zalo_poll", { action: "vote", pollId: "42", optionIds: [1] })), true);
        assert.equal(notRouted(await call("zalo_poll", { action: "info", pollId: "42" })), true);
        assert.equal(
            notRouted(
                await call("zalo_poll", { action: "create", groupId: OTHER_GROUP, question: "Q", options: ["a", "b"] }),
            ),
            true,
        );
        assert.match((await call("zalo_poll", { action: "info", pollId: "77" })).error ?? "", /poll 77 is not known/);
        assert.equal(notRouted(await call("zalo_reminder", { action: "info", reminderId: "r9" })), true);
        assert.equal(notRouted(await call("zalo_note", { action: "list", groupId: OTHER_GROUP })), true);
        assert.equal(notRouted(await call("zalo_group", { action: "info", groupId: OTHER_GROUP })), true);
        assert.deepEqual(calls, []);
        const vote = await call("zalo_poll", { action: "vote", pollId: "41", optionIds: [1] });
        assert.equal(vote.error, undefined, vote.error);
        assert.deepEqual(calls, [["votePoll", "41"]]);
    });

    it("an owner_access window opens the conversation to every tool, as for a read or a send", async () => {
        const ownerAccess = { proofFor: (who, threadId) => (String(threadId) === OTHERS ? { until: Infinity } : null) };
        const { call, calls } = tools({ ownerAccess });
        const r = await call("zalo_react", { msgId: "7100000000002", threadId: OTHERS, reaction: ":>" });
        assert.equal(r.error, undefined, r.error);
        assert.deepEqual(calls, [["addReaction", OTHERS]]);
        assert.equal(notRouted(await call("zalo_conversation", { action: "mute", threadId: OTHER_GROUP })), true);
    });

    it("changes nothing without isolation, and My Documents stays open as for a send", async () => {
        const { call, calls } = tools({ routing: { ...ROUTING, isolation: false } });
        const r = await call("zalo_conversation", { action: "mute", threadId: OTHERS });
        assert.equal(r.error, undefined, r.error);
        assert.deepEqual(calls, [["setMute", OTHERS]]);
        const iso = tools();
        const md = await iso.call("zalo_conversation", { action: "mute", threadId: MYDOCS });
        assert.equal(notRouted(md), false, md.error);
    });
});

describe("the table of conversations a call names", () => {
    const look = { messageThread: () => null, pollThreads: () => [], reminderThreads: () => [] };
    it("covers every tool that acts in a conversation, the send tools aside", () => {
        for (const t of [
            "zalo_react",
            "zalo_undo",
            "zalo_delete_message",
            "zalo_conversation",
            "zalo_poll",
            "zalo_note",
            "zalo_reminder",
            "zalo_group",
            "zalo_label",
            "zalo_forward_message",
            "zalo_get_history",
            "zalo_view_media",
            "zalo_read",
            "zalo_write",
        ])
            assert.equal(typeof ROUTED_THREADS[t], "function", t);
        assert.equal(ROUTED_THREADS.zalo_send_message, undefined, "sends have their own guard");
    });

    it("names zalo_write's conversations inside its arguments, and lets lists through", () => {
        const mayUse = (t) => t === MINE;
        assert.match(routedRefusal("zalo_write", { args: { groupId: OTHER_GROUP } }, { mayUse, look }), /NOT_ROUTED/);
        assert.equal(routedRefusal("zalo_write", { args: { groupId: MINE } }, { mayUse, look }), null);
        assert.equal(routedRefusal("zalo_conversation", { action: "muted" }, { mayUse, look }), null);
        assert.equal(routedRefusal("zalo_label", { action: "list" }, { mayUse, look }), null);
        assert.match(
            routedRefusal("zalo_label", { action: "assign", threadIds: [OTHERS] }, { mayUse, look }),
            /NOT_ROUTED/,
        );
        const archived = routedConversationList({ data: { items: [{ id: MINE }, { id: OTHERS }] } }, mayUse);
        assert.deepEqual(archived.data.items, [{ id: MINE }]);
    });
});
