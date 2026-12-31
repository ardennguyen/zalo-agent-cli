/**
 * The Behaviour rules on every tool that acts in a conversation (3.11): a tool call answering a message (`forMsgId`)
 * that names a conversation outside that message's is refused OUTSIDE_SENDER_RULE before anything reaches Zalo,
 * whether it names the conversation or only a message, a poll or a reminder in it; in the message's conversation its
 * sender's level decides (CALLER_LEVEL). Naming no message, every signed-in connection (the owner's key, an agent's
 * key, an OAuth sign-in tied to an agent) acts for the owner (owner, 2026-12-10); only an agent on a server that asks
 * for no token may just look things up (FOR_MSG_REQUIRED). The lists of zalo_conversation show only what the caller
 * may read.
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
import { ROUTED_THREADS, accessRefusal, routedConversationList } from "../../src/mcp/routed-threads.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const MYDOCS = "9009";
const MINE = "5001"; // a customer's message to dev, m1 (reply)
const OTHERS = "5002"; // nothing sent to dev; the default rule (reply)
const MY_GROUP = "8001"; // a team group's message to dev, m2 (full)
const OTHER_GROUP = "8002"; // nothing sent to dev; the default rule (reply)
const DEV = { credential: "apikey:ba9876543210" };
const OWNER_KEY = { credential: "apikey:feedfeedfeed" };
// An OAuth sign-in the owner approved on dev's address (the grant names the agent).
const DEV_OAUTH = { credential: "oauth:claudeapp/g1", agent: "dev" };
// An agent on a server that asks for no token: the one connection that proves no approval.
const WALKIN = { credential: "open" };
const AGENTS = checkAgents([
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    { slug: "walkin", name: "Walk-in", credential: "open" },
]).value;
const ROUTING = {
    enabled: true,
    routes: [{ id: "mine", target: "dev", match: { threads: [MINE, MY_GROUP] } }],
    default: { target: "ai" },
    access: {
        groups: [
            { id: "me", who: "owner", level: "full" },
            { id: "team", who: "groups", groups: [MY_GROUP], level: "full" },
        ],
        default: "reply",
    },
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

/**
 * The tools of one daemon with routing on, as `who`; `calls` lists what reached the session. With `open`, dev is given
 * m1 in MINE (the customer's, reply) and m2 in MY_GROUP (the team's, full); every call names `forMsgId` (m1 unless
 * said otherwise; null: none).
 */
async function tools({ routing = ROUTING, who = DEV, open = true, forMsgId = "m1" } = {}) {
    seed();
    const calls = [];
    const api = {
        getOwnId: () => OWN_ID,
        getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
        getLabels: async () => ({ labelData: [] }),
        sendMessage: async (_c, threadId) => (calls.push(["sendMessage", String(threadId)]), { msgId: "s1" }),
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
        log: () => {},
    });
    if (open) {
        const dm = { threadId: MINE, threadType: "dm", senderId: MINE, text: "hi", type: "text", msgId: "m1" };
        const g = { threadId: MY_GROUP, threadType: "group", senderId: "5009", text: "hi", type: "text", msgId: "m2" };
        // No access block: a caller who is not the owner is reply.
        const limited = Boolean(routing.access);
        assert.equal((await runtime.onIncoming(dm)).calls.dev.level, "reply");
        assert.equal((await runtime.onIncoming(g)).calls.dev.level, limited ? "full" : "reply");
    }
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
        const r = await registered.get(n)({ allowUnknown: true, ...(forMsgId ? { forMsgId } : {}), ...args }, {});
        const text = r.content?.[0]?.text ?? "";
        if (r.isError) return { error: text };
        try {
            return JSON.parse(text);
        } catch {
            return { text };
        }
    };
    return { call, calls, runtime };
}
const outside = (r) => /^Error: OUTSIDE_SENDER_RULE/.test(r.error ?? "");
const level = (r) => /^Error: CALLER_LEVEL/.test(r.error ?? "");

describe("the Behaviour rules on the tools that act in a conversation", () => {
    it("zalo_react: refused outside the message's conversation, sent inside it", async () => {
        const { call, calls } = await tools();
        const r = await call("zalo_react", { msgId: "7100000000002", threadId: OTHERS, reaction: ":>" });
        assert.equal(outside(r), true, r.error);
        assert.deepEqual(calls, [], "nothing reached Zalo");
        const ok = await call("zalo_react", { msgId: "7100000000001", threadId: MINE, reaction: ":>" });
        assert.equal(ok.error, undefined, ok.error);
        assert.deepEqual(calls, [["addReaction", MINE]]);
    });

    it("a message named without its conversation is checked in the conversation the cache knows it in", async () => {
        const { call, calls } = await tools();
        for (const tool of ["zalo_undo", "zalo_delete_message", "zalo_react"]) {
            const r = await call(tool, { msgId: "7100000000002", dryRun: true, reaction: ":>" });
            assert.equal(outside(r), true, `${tool}: ${r.error}`);
        }
        // A read about a message, too: the words of another conversation are not translated for it.
        const translate = (msgId) => call("zalo_read", { name: "translate", args: { msgId } });
        assert.equal(outside(await translate("7100000000002")), true);
        assert.match((await translate("7100000000001")).error ?? "", /not switched on for this sign-in/);
        const undo = await call("zalo_undo", { msgId: "7100000000001", dryRun: true });
        assert.equal(Boolean(outside(undo) || level(undo)), false, undo.error);
        // Deleting needs full; the customer's rule is reply.
        assert.equal(level(await call("zalo_delete_message", { msgId: "7100000000001", dryRun: true })), true);
        // A message the cache does not know: its conversation cannot be checked, so it is refused.
        const unknown = await call("zalo_delete_message", { msgId: "7100000000999", dryRun: true });
        assert.match(
            unknown.error ?? "",
            /OUTSIDE_SENDER_RULE: the conversation of message 7100000000999 is not known/,
        );
        // Forwarding a message out of a conversation outside the message's, into it.
        const fwd = await call("zalo_forward_message", { msgId: "7100000000002", threadId: MINE });
        assert.equal(outside(fwd), true, fwd.error);
        // An album is checked picture by picture: one of another conversation refuses it all.
        const album = ["7100000000001", "7100000000002"];
        const fwdAll = await call("zalo_forward_message", { msgIds: album, threadId: MINE });
        assert.equal(outside(fwdAll), true, fwdAll.error);
        assert.deepEqual(calls, []);
    });

    it("zalo_conversation: every action naming a conversation, and its lists show only what the caller may read", async () => {
        const { call, calls } = await tools();
        assert.equal(outside(await call("zalo_conversation", { action: "mute", threadId: OTHERS })), true);
        assert.equal(
            outside(await call("zalo_conversation", { action: "hide", threadIds: [MY_GROUP, OTHERS], dryRun: true })),
            true,
            "one conversation of several is enough",
        );
        assert.equal(outside(await call("zalo_conversation", { action: "forget", orphans: true })), true);
        assert.equal(level(await call("zalo_conversation", { action: "mute", threadId: MINE })), true, "reply only");
        assert.deepEqual(calls, []);
        // Answering the team's message (full): its rule reaches on.
        const mute = await call("zalo_conversation", { action: "mute", threadId: MY_GROUP, forMsgId: "m2" });
        assert.equal(mute.error, undefined, mute.error);
        assert.deepEqual(calls, [["setMute", MY_GROUP]]);
        const pinned = await call("zalo_conversation", { action: "pinned" });
        assert.deepEqual(pinned.conversations, [MINE], "answering m1: the customer's conversation only");
        assert.equal(pinned.count, 1);
    });

    it("zalo_poll and zalo_reminder: checked in the group the cache knows the poll or reminder in", async () => {
        const { call, calls } = await tools();
        assert.equal(outside(await call("zalo_poll", { action: "vote", pollId: "42", optionIds: [1] })), true);
        assert.equal(outside(await call("zalo_poll", { action: "info", pollId: "42" })), true);
        assert.equal(
            outside(
                await call("zalo_poll", { action: "create", groupId: OTHER_GROUP, question: "Q", options: ["a", "b"] }),
            ),
            true,
        );
        assert.match((await call("zalo_poll", { action: "info", pollId: "77" })).error ?? "", /poll 77 is not known/);
        assert.equal(outside(await call("zalo_reminder", { action: "info", reminderId: "r9" })), true);
        assert.equal(outside(await call("zalo_note", { action: "list", groupId: OTHER_GROUP })), true);
        assert.equal(outside(await call("zalo_group", { action: "info", groupId: OTHER_GROUP })), true);
        assert.deepEqual(calls, []);
        const vote = await call("zalo_poll", { action: "vote", pollId: "41", optionIds: [1], forMsgId: "m2" });
        assert.equal(vote.error, undefined, vote.error);
        assert.deepEqual(calls, [["votePoll", "41"]]);
    });

    it("a message or a reminder is in its own conversation, whatever conversation is named beside it", async () => {
        const { call, calls } = await tools();
        // Of a conversation the caller may not read, named beside one it may.
        const theirs = { msgId: "7100000000002", threadId: MINE };
        for (const [tool, args] of [
            ["zalo_view_media", theirs],
            ["zalo_react", { ...theirs, reaction: ":>" }],
            ["zalo_undo", { ...theirs, dryRun: true }],
            ["zalo_reminder", { action: "info", reminderId: "r9", threadId: MINE }],
            ["zalo_reminder", { action: "responses", reminderId: "r9", threadId: MINE }],
        ])
            assert.equal(outside(await call(tool, args)), true, `${tool} ${args.action ?? ""}`);
        // One nobody here knows: Zalo is asked by its id alone, so the conversation beside it proves nothing.
        const unknown = await call("zalo_reminder", { action: "info", reminderId: "r77", threadId: MINE });
        assert.match(unknown.error ?? "", /reminder r77 is not known/);
        assert.deepEqual(calls, []);
    });

    it("a call that names another conversation than the one of what it names is refused, the owner's too", async () => {
        const { call, calls } = await tools({ who: OWNER_KEY, forMsgId: null });
        const other = { msgId: "7100000000002", threadId: MINE };
        for (const [tool, args] of [
            ["zalo_view_media", other],
            ["zalo_react", { ...other, reaction: ":>" }],
            ["zalo_undo", { ...other, dryRun: true }],
            ["zalo_delete_message", { ...other, dryRun: true }],
            ["zalo_note", { action: "star", msgIds: ["7100000000002"], threadId: MINE }],
            ["zalo_conversation", { action: "report", threadId: MINE, msgIds: ["7100000000002"], reason: "spam" }],
            ["zalo_send_message", { threadId: MINE, text: "x", format: "plain", quoteMsgId: "7100000000002" }],
            ["zalo_reminder", { action: "info", reminderId: "r9", threadId: MY_GROUP }],
            ["zalo_poll", { action: "info", pollId: "42", groupId: MY_GROUP }],
        ]) {
            const r = await call(tool, args);
            assert.match(r.error ?? "", /^Error: WRONG_CONVERSATION: /, `${tool} ${args.action ?? ""}`);
            assert.doesNotMatch(r.error, new RegExp(`${OTHERS}|${OTHER_GROUP}`), "where it is is not said");
        }
        assert.deepEqual(calls, []);
        // In its own conversation, or with none named, as before.
        const right = { reminderId: "r9", action: "info" };
        assert.equal((await call("zalo_reminder", { ...right, threadId: `g${OTHER_GROUP}` })).error, undefined);
        assert.equal((await call("zalo_reminder", right)).error, undefined);
        const react = { msgId: "7100000000002", threadId: OTHERS, reaction: ":>" };
        assert.equal((await call("zalo_react", react)).error, undefined);
    });

    it("naming no message: an agent's key or OAuth sign-in acts as the owner, any conversation and My Documents", async () => {
        for (const who of [DEV, DEV_OAUTH, OWNER_KEY]) {
            const free = await tools({ forMsgId: null, who });
            const name = who.credential;
            for (const [tool, args] of [
                ["zalo_conversation", { action: "mute", threadId: OTHERS }],
                ["zalo_conversation", { action: "mute", threadId: MY_GROUP }],
                ["zalo_react", { msgId: "7100000000002", threadId: OTHERS, reaction: ":>" }],
                ["zalo_send_message", { threadId: OTHERS, text: "x", format: "plain" }],
                ["zalo_send_message", { threadId: MYDOCS, text: "a note", format: "plain" }],
            ]) {
                const r = await free.call(tool, args);
                assert.equal(r.error, undefined, `${name} ${tool} ${JSON.stringify(args)}: ${r.error}`);
            }
            assert.deepEqual(
                free.calls,
                [
                    ["setMute", OTHERS],
                    ["setMute", MY_GROUP],
                    ["addReaction", OTHERS],
                    ["sendMessage", OTHERS],
                    ["sendMessage", MYDOCS],
                ],
                `${name}: every one reached Zalo`,
            );
            const history = await free.call("zalo_get_history", { threadId: OTHERS, limit: 5 });
            assert.equal(history.error, undefined, `${name}: ${history.error}`);
            assert.deepEqual(
                history.messages.map((m) => m.msgId),
                ["7100000000002"],
                `${name}: a conversation nothing was routed to`,
            );
            const pinned = await free.call("zalo_conversation", { action: "pinned" });
            assert.deepEqual(pinned.conversations, [MINE, OTHERS, MY_GROUP]);
        }
    });

    it("naming a customer's message, an agent's key or OAuth sign-in is still held to that sender's rule", async () => {
        for (const who of [DEV, DEV_OAUTH]) {
            const busy = await tools({ who });
            for (const [tool, args] of [
                ["zalo_conversation", { action: "mute", threadId: OTHERS }],
                ["zalo_send_message", { threadId: OTHERS, text: "x", format: "plain" }],
                ["zalo_get_history", { threadId: OTHERS, limit: 5 }],
                ["zalo_get_history", { threadId: MYDOCS, limit: 5 }],
            ]) {
                const r = await busy.call(tool, args);
                assert.equal(outside(r), true, `${who.credential} ${tool} ${JSON.stringify(args)}: ${r.error}`);
            }
            assert.equal(level(await busy.call("zalo_conversation", { action: "mute", threadId: MINE })), true);
            assert.deepEqual(busy.calls, [], "nothing reached Zalo");
            // In the customer's conversation, by his rule (reply), and telling the owner in My Documents.
            const here = await busy.call("zalo_send_message", { threadId: MINE, text: "hi", format: "plain" });
            assert.equal(here.error, undefined, here.error);
            const md = await busy.call("zalo_send_message", {
                threadId: MYDOCS,
                text: "a customer asked",
                format: "plain",
            });
            assert.equal(md.error, undefined, md.error);
            assert.deepEqual(busy.calls, [
                ["sendMessage", MINE],
                ["sendMessage", MYDOCS],
            ]);
            // `done` closes nothing: the message still decides.
            await busy.call("zalo_inbox", { action: "done" });
            assert.equal(outside(await busy.call("zalo_conversation", { action: "mute", threadId: OTHERS })), true);
        }
    });

    it("naming no message on a server that asks for no token, an agent acts in no conversation", async () => {
        const walkin = await tools({ forMsgId: null, who: WALKIN });
        for (const [tool, args] of [
            ["zalo_conversation", { action: "mute", threadId: OTHERS }],
            ["zalo_react", { msgId: "7100000000001", threadId: MINE, reaction: ":>" }],
            ["zalo_send_message", { threadId: MYDOCS, text: "x", format: "plain" }],
            ["zalo_get_history", { threadId: OTHERS, limit: 5 }],
        ]) {
            const r = await walkin.call(tool, args);
            assert.match(r.error ?? "", /^Error: FOR_MSG_REQUIRED/, `${tool} ${JSON.stringify(args)}`);
        }
        assert.deepEqual(walkin.calls, [], "nothing reached Zalo");
        // A list of conversations still shows the names the rules let it read.
        const pinned = await walkin.call("zalo_conversation", { action: "pinned" });
        assert.deepEqual(pinned.conversations, [MINE, OTHERS, MY_GROUP]);
    });

    it("without an access block a stranger's message reaches no other conversation; naming none, the owner", async () => {
        const busy = await tools({ routing: { ...ROUTING, access: undefined } });
        const refused = await busy.call("zalo_conversation", { action: "mute", threadId: OTHERS });
        assert.equal(outside(refused), true, refused.error);
        assert.deepEqual(busy.calls, []);
        for (const who of [DEV, OWNER_KEY]) {
            const idle = await tools({ routing: { ...ROUTING, access: undefined }, forMsgId: null, who });
            const r = await idle.call("zalo_conversation", { action: "mute", threadId: OTHERS });
            assert.equal(r.error, undefined, r.error);
            assert.deepEqual(idle.calls, [["setMute", OTHERS]]);
        }
        const walkin = await tools({ routing: { ...ROUTING, access: undefined }, forMsgId: null, who: WALKIN });
        const r0 = await walkin.call("zalo_conversation", { action: "mute", threadId: OTHERS });
        assert.match(r0.error ?? "", /^Error: FOR_MSG_REQUIRED/);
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
        assert.equal(ROUTED_THREADS.zalo_send_message, undefined, "sends have their own check");
    });

    it("names zalo_write's conversations inside its arguments, and lets lists through", () => {
        const mayUse = (t) => t === MINE;
        const check = (t) => (t === MINE ? { ok: true } : { ok: false, code: "OUTSIDE_SENDER_RULE", message: "no" });
        const ctx = { check, look, limitedCode: "OUTSIDE_SENDER_RULE" };
        assert.match(accessRefusal("zalo_write", { args: { groupId: OTHER_GROUP } }, ctx), /OUTSIDE_SENDER_RULE/);
        assert.equal(accessRefusal("zalo_write", { args: { groupId: MINE } }, ctx), null);
        assert.equal(accessRefusal("zalo_conversation", { action: "muted" }, ctx), null);
        assert.match(
            accessRefusal("zalo_label", { action: "assign", threadIds: [OTHERS] }, ctx),
            /OUTSIDE_SENDER_RULE/,
        );
        const archived = routedConversationList({ data: { items: [{ id: MINE }, { id: OTHERS }] } }, mayUse);
        assert.deepEqual(archived.data.items, [{ id: MINE }]);
    });
});
