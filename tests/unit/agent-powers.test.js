/**
 * An agent's own powers (`routing.agents[i].powers`, src/core/agent-powers.js): the shape the policy takes, the powers
 * in force at a moment, and what they change on the MCP tools. `work` off: every one of the server's tools is walked,
 * and none reaches a conversation but that of a message sent to the agent. `risky`: who confirms a guarded action. A
 * time that passes counts at the next call. An agent with no `powers`, and a connection bound to none, are as before.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage, upsertBoardItem, upsertReminder, upsertThread } from "../../src/core/db.js";
import {
    LEAST_POWERS,
    RISKY_KINDS,
    checkPowers,
    modeUnderPowers,
    powersInEffect,
} from "../../src/core/agent-powers.js";
import { GUARD_KINDS, GUARDS, gateMcp } from "../../src/core/confirm-guard.js";
import { SecurePage } from "../../src/core/secure-page.js";
import { checkAgents } from "../../src/core/routing-policy.js";
import { POWER_READ_EVERY_MS, createRouterRuntime } from "../../src/mcp/router-runtime.js";
import {
    agentView,
    createAgentPresence,
    createSentByStore,
    inboxInstructions,
    isOwnerPrincipal,
    resolveCaller,
    resolveRouting,
} from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const T0 = Date.parse("2026-12-26T00:00:00Z");
const HOUR = 3600_000;
const iso = (ms) => new Date(ms).toISOString();

const OWN_ID = "1001";
const MYDOCS = "9009";
const MINE = "5001"; // a customer's message to dev, m1 (reply)
const OTHERS = "5002"; // nothing sent to dev
const MY_GROUP = "8001"; // a team group: a member's message to dev, m2 (full)
const OTHER_GROUP = "8002"; // nothing sent to dev
const OWNER = "5077"; // the owner's other account: his message to dev, m3
const OWNER_TOO = "5078"; // another one: his message to the companion, m4
const HERE = "7100000000001";
const THERE = "7100000000002";
const THERE_TOO = "7100000000003";
const DEV = { credential: "apikey:ba9876543210" };
const WORK_OFF = { work: false };

const agentsWith = (powers) => [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: DEV.credential, ...(powers && { powers }) },
];
const ROUTING = {
    enabled: true,
    owners: [OWNER, OWNER_TOO],
    routes: [{ id: "mine", target: "dev", match: { threads: [MINE, MY_GROUP, OWNER] } }],
    default: { target: "ai" },
    access: {
        groups: [
            { id: "me", who: "owner", level: "full" },
            { id: "team", who: "groups", groups: [MY_GROUP], level: "full" },
        ],
        default: "reply",
    },
};

let seeded = false;
function seed() {
    if (seeded) return;
    seeded = true;
    initDb(join(mkdtempSync(join(SANDBOX_HOME, "agent-powers-")), "zalo.sqlite"));
    for (const [t, type] of [
        [MINE, "dm"],
        [OTHERS, "dm"],
        [OWNER, "dm"],
        [OWNER_TOO, "dm"],
        [MY_GROUP, "group"],
        [OTHER_GROUP, "group"],
    ])
        upsertThread({ threadId: t, type, name: `T${t}`, lastUpdate: T0 });
    for (const [msgId, threadId] of [
        [HERE, MINE],
        [THERE, OTHERS],
        [THERE_TOO, OTHER_GROUP],
    ])
        insertMessage({
            msgId,
            threadId,
            senderId: OWN_ID,
            senderName: "",
            text: "hello",
            timestamp: T0,
            type: "text",
            raw_data: JSON.stringify({
                msgType: "webchat",
                cliMsgId: msgId.replace("71", "17"),
                uidFrom: "0",
                content: "hello",
            }),
        });
    for (const [threadId, itemId] of [
        [MY_GROUP, "41"],
        [OTHER_GROUP, "42"],
    ])
        upsertBoardItem({ threadId, threadType: "group", boardType: 3, itemId, title: "Poll" });
    upsertReminder({ id: `${OTHER_GROUP}:r9`, reminderId: "r9", threadId: OTHER_GROUP, threadType: "group" });
}

/**
 * One daemon's tools as the agent `dev` with `powers`. `calls` lists every request that reached the session, whatever
 * its name (reads of the account's own identity and of its lists aside: `listed`).
 */
async function rig({
    powers,
    confirmMode,
    preapproved = false,
    routing = ROUTING,
    buffered = [],
    server: more = {},
} = {}) {
    seed();
    const calls = [];
    const listed = [
        "getOwnId",
        "getContext",
        "getLabels",
        "getPinConversations",
        "getGroupMembersInfo",
        "zpwServiceMap",
    ];
    const replies = {
        getOwnId: () => OWN_ID,
        getContext: () => ({
            loginInfo: { send2me_id: MYDOCS },
            secretKey: "MDEyMzQ1Njc4OWFiY2RlZg==",
            language: "vi",
        }),
        // A raw write is built, its host included, before anyone is asked about it.
        zpwServiceMap: new Proxy({}, { get: () => ["https://x.test.invalid"] }),
        getLabels: async () => ({
            labelData: [{ id: 1, text: "L", conversations: [MINE, OTHERS, `g${OTHER_GROUP}`] }],
        }),
        getPinConversations: async () => ({ conversations: [MINE, OTHERS, MY_GROUP] }),
        getGroupMembersInfo: async () => ({ profiles: {} }),
        sendMessage: async () => ({ msgId: "s1" }),
    };
    const api = new Proxy(replies, {
        get(t, name) {
            if (typeof name !== "string" || name === "then") return undefined;
            if (listed.includes(name)) return t[name];
            return async (...args) => {
                calls.push([name, ...args.filter((a) => typeof a === "string")]);
                return t[name] ? t[name](...args) : {};
            };
        },
    });
    let agents = checkAgents(agentsWith(powers)).value;
    const routingNow = () => resolveRouting({ policy: { routing: { ...routing, agents } } });
    const runtime = createRouterRuntime({
        routingNow,
        getApi: () => api,
        ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
        presence: createAgentPresence(),
        sentBy: createSentByStore(null),
        threadTypeOf: (t) => (String(t).startsWith("8") ? "group" : "dm"),
        lang: "en",
        log: () => {},
    });
    const say = (msgId, threadId, senderId) =>
        runtime.onIncoming({
            threadId,
            threadType: threadId.startsWith("8") ? "group" : "dm",
            senderId,
            text: "hi",
            type: "text",
            msgId,
        });
    const heard = [
        await say("m1", MINE, MINE),
        await say("m2", MY_GROUP, "5009"),
        await say("m3", OWNER, OWNER),
        await say("m4", OWNER_TOO, OWNER_TOO),
    ];
    assert.deepEqual(
        heard.map((m) => [m.route.to, Object.values(m.calls)[0].level, Object.values(m.calls)[0].owner === true]),
        [
            ["dev", "reply", false],
            ["dev", "full", false],
            ["dev", "full", true],
            ["ai", "full", true],
        ],
        "the setup is what the tests say it is",
    );
    const registered = new Map();
    const server = { caller: DEV, registerTool: (n, _m, h) => registered.set(n, h), ...more };
    registerTools(
        server,
        api,
        {
            router: runtime,
            read: () => ({ messages: [...heard, ...buffered], cursor: 1 }),
            getStats: () => [],
            getThreadType: (t) => (String(t).startsWith("8") ? "group" : "dm"),
            markRead: () => 0,
            readCursor: () => 0,
        },
        { isWatched: () => true },
        { routing: { ...routing, agents }, ...(confirmMode && { confirmMode }), preapproveVoiceToText: preapproved },
        { ready: true, get: () => null, search: () => [] },
        undefined,
    );
    const call = async (n, args = {}) => {
        const r = await registered.get(n)({ allowUnknown: true, ...args }, {});
        const text = r.content?.[0]?.text ?? "";
        let body = null;
        try {
            body = JSON.parse(text);
        } catch {
            /* a plain refusal */
        }
        return { error: r.isError ? text : undefined, code: /^Error: ([A-Z_]+):/.exec(text)?.[1] ?? null, body };
    };
    return {
        call,
        calls,
        runtime,
        tools: [...registered.keys()],
        setPowers: (p) => (agents = checkAgents(agentsWith(p)).value),
        who: () => resolveCaller(DEV, routingNow()),
        powerEvents: async () =>
            (await runtime.serve({ action: "events" })).events
                .filter((e) => e.kind === "power")
                .map((e) =>
                    Object.fromEntries(Object.entries(e).filter(([k]) => !["id", "seq", "at", "kind"].includes(k))),
                ),
    };
}

const who = (powers, more = {}) => ({
    agent: { slug: "dev", kind: "agent", powers },
    credential: DEV.credential,
    ...more,
});

describe("the shape of `powers`", () => {
    it("takes each form and gives times in UTC, the same again when checked twice", () => {
        const until = "2026-12-26T10:00:00+07:00";
        for (const [given, kept] of [
            [{ work: false }, { work: false, risky: "ask" }],
            [
                { work: true, risky: "account" },
                { work: true, risky: "account" },
            ],
            [
                { work: true, workUntil: until, risky: null, riskyUntil: null },
                { work: true, workUntil: "2026-12-26T03:00:00.000Z", risky: "ask" },
            ],
            [
                { work: false, risky: ["group", "msg", "group"], riskyUntil: "2026-12-26T03:00:00.1234567Z" },
                { work: false, risky: ["group", "msg"], riskyUntil: "2026-12-26T03:00:00.123Z" },
            ],
            [
                { work: false, risky: [] },
                { work: false, risky: [] },
            ],
        ]) {
            const r = checkPowers(given);
            assert.deepEqual(r, { value: kept });
            assert.deepEqual(checkPowers(r.value), { value: kept });
        }
    });

    it("refuses the policy for anything else", () => {
        for (const [bad, why] of [
            [true, /not an object/],
            [[], /not an object/],
            [{}, /powers\.work/],
            [{ work: "true" }, /powers\.work/],
            [{ work: true, extra: 1 }, /unknown field "extra"/],
            [{ work: false, workUntil: iso(T0) }, /workUntil is only/],
            [{ work: true, workUntil: "2026-12-26" }, /not a time/],
            [{ work: true, workUntil: "2026-12-26T03:00:00" }, /not a time/],
            [{ work: true, workUntil: "2026-13-26T03:00:00Z" }, /not a time/],
            [{ work: true, workUntil: T0 }, /not a time/],
            [{ work: true, risky: "never" }, /powers\.risky/],
            [{ work: true, risky: ["message"] }, /unknown kind "message"/],
            [{ work: true, risky: ["group.leave"] }, /unknown kind/],
            [{ work: true, risky: "ask", riskyUntil: iso(T0) }, /riskyUntil is only/],
            [{ work: true, risky: ["msg"], riskyUntil: "soon" }, /not a time/],
        ])
            assert.match(checkAgents(agentsWith(bad)).error ?? "", why, JSON.stringify(bad));
    });

    it("an agent without it is normalized as before, with no new field", () => {
        for (const a of checkAgents(agentsWith(null)).value) assert.equal("powers" in a, false);
        assert.equal("powers" in checkAgents([{ ...agentsWith()[1], powers: null }]).value[0], false);
    });

    it("the kinds are those of the guarded actions, every one", () => {
        assert.deepEqual([...RISKY_KINDS], Object.keys(GUARD_KINDS).sort());
        assert.deepEqual(Object.values(GUARD_KINDS).flat().sort(), Object.keys(GUARDS).sort());
        assert.deepEqual(GUARD_KINDS.msg, ["msg.undo", "msg.delete"]);
        assert.ok(GUARD_KINDS.oa.includes("oa.tag.remove"));
    });

    it("a stored `powers` that does not check leaves its agent the least, and the others alone", () => {
        const agents = agentsWith({ work: "yes" });
        const said = [];
        const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents } }, log: (l) => said.push(l) });
        const dev = resolveCaller(DEV, routing);
        assert.equal(dev.agent.slug, "dev", "bound to its agent still, never the owner's own connection");
        assert.deepEqual(powersInEffect(dev), {
            work: LEAST_POWERS.work,
            workUntil: null,
            risky: LEAST_POWERS.risky,
            riskyUntil: null,
        });
        assert.equal(routing.agents.length, 2);
        assert.match(said.join(), /powers\.work/);
    });
});

describe("the powers in force", () => {
    it("none for an agent without them, a connection bound to none, and the companion's own work", () => {
        assert.equal(powersInEffect(who(undefined)), null);
        assert.equal(powersInEffect({ agent: null, credential: "apikey:feedfeedfeed" }), null);
        assert.equal(powersInEffect(null), null);
        assert.equal(powersInEffect(who({ work: false, risky: "ask" }, { noCall: true })), null);
        assert.equal(isOwnerPrincipal(who({ work: false, risky: "ask" }, { noCall: true })), true);
        assert.equal(isOwnerPrincipal(who(undefined)), true);
        assert.equal(isOwnerPrincipal(who({ work: false, risky: "ask" })), false);
        assert.equal(isOwnerPrincipal({ ...who({ work: true, risky: "ask" }), credential: "open" }), false);
    });

    it("a time counts as an instant, whatever its zone", () => {
        const powers = checkPowers({
            work: true,
            workUntil: "2026-12-26T08:00:00+07:00", // 01:00 UTC
            risky: ["msg"],
            riskyUntil: "2026-12-26T02:00:00Z",
        }).value;
        const at = (h) => powersInEffect(who(powers), T0 + h * HOUR);
        assert.deepEqual([at(0.99).work, at(0.99).risky], [true, ["msg"]]);
        assert.deepEqual([at(1).work, at(1).workUntil, at(1).risky], [false, null, ["msg"]]);
        assert.deepEqual([at(2).risky, at(2).riskyUntil], ["ask", null]);
        assert.equal(isOwnerPrincipal(who(powers), T0), true);
        assert.equal(isOwnerPrincipal(who(powers), T0 + HOUR), false);
    });

    it("who confirms: an allowed kind the caller, every other the owner, a raw write never freer than today", () => {
        const under = (mode, key, risky) => modeUnderPowers(mode, key, { risky });
        for (const mode of ["agent", "human", "off"]) {
            assert.equal(modeUnderPowers(mode, "msg.undo", null), mode);
            assert.equal(under(mode, "msg.undo", "account"), mode);
            assert.equal(under(mode, "msg.undo", "ask"), "human");
            assert.equal(under(mode, "msg.undo", ["msg"]), "agent");
            assert.equal(under(mode, "group.leave", ["msg"]), "human");
            assert.equal(under(mode, "write.run", ["write"]), mode);
            assert.equal(under(mode, "write.run", ["msg"]), "human");
        }
    });
});

/**
 * Every tool of the server with calls that would reach another conversation, or the whole account. One the server gains
 * must be added here (the walk checks its names).
 */
const ELSEWHERE = {
    zalo_send_message: [
        { threadId: OTHERS, text: "x", format: "plain" },
        { threadId: OTHER_GROUP, text: "x", format: "plain" },
        { threadId: "zb:shop:77", text: "x" },
    ],
    zalo_get_history: [{ threadId: OTHERS }, { threadId: MYDOCS }, { threadId: "zb:shop:77" }],
    zalo_view_media: [{ threadId: OTHERS, msgId: THERE }, { msgId: THERE }, { threadId: MINE, msgId: THERE }],
    zalo_react: [
        { threadId: OTHERS, msgId: THERE, reaction: ":>" },
        { msgId: THERE, reaction: ":>" },
        { threadId: MINE, msgId: THERE, reaction: ":>" },
    ],
    zalo_undo: [{ threadId: OTHERS, msgId: THERE }, { msgId: THERE }, { threadId: MINE, msgId: THERE, confirm: true }],
    zalo_delete_message: [
        { threadId: OTHERS, msgId: THERE },
        { msgId: THERE, confirm: true },
        { msgId: "7100000000999" },
    ],
    zalo_forward_message: [
        { msgId: THERE, threadId: MINE },
        { msgId: HERE, threadId: OTHERS },
    ],
    zalo_get_group_members: [{ groupId: OTHER_GROUP }],
    zalo_coverage: [{ threadId: OTHERS }],
    zalo_search_messages: [{ query: "hello", threadId: OTHERS }],
    zalo_reminder: [
        { action: "list", threadId: OTHER_GROUP },
        { action: "info", reminderId: "r9" },
        { action: "info", reminderId: "r9", threadId: MY_GROUP },
        { action: "answer", reminderId: "r9", threadId: MY_GROUP, answer: "accept" },
        { action: "create", threadId: OTHERS, title: "x", startTime: T0 },
    ],
    zalo_note: [
        { action: "list", groupId: OTHER_GROUP },
        { action: "create", groupId: OTHER_GROUP, title: "x" },
        { action: "pin_message", msgId: THERE_TOO },
    ],
    zalo_poll: [
        { action: "info", pollId: "42" },
        { action: "vote", pollId: "42", groupId: MY_GROUP, optionIds: [1] },
        { action: "info", pollId: "77" },
        { action: "create", groupId: OTHER_GROUP, question: "Q", options: ["a", "b"] },
    ],
    zalo_label: [
        { action: "assign", labelId: 1, threadId: OTHERS },
        { action: "create", name: "x" },
        { action: "delete", labelId: 1, confirm: true },
    ],
    zalo_friend: [
        { action: "list" },
        { action: "online" },
        { action: "last_online", userId: OTHERS },
        { action: "common_groups", userIds: [OTHERS] },
        { action: "close" },
        { action: "suggestions" },
        { action: "blocked" },
        { action: "alias_list" },
        { action: "send", userId: OTHERS, message: "hi" },
        { action: "alias", userId: OTHERS, alias: "x" },
        { action: "remove", userId: OTHERS, confirm: true },
    ],
    zalo_group: [
        { action: "info", groupId: OTHER_GROUP },
        { action: "pending", groupId: OTHER_GROUP },
        { action: "invite_boxes" },
        { action: "create", name: "x", userIds: [OTHERS] },
        { action: "rename", groupId: OTHER_GROUP, name: "x" },
        { action: "invite_to", userId: OTHERS, groupIds: [OTHER_GROUP] },
        { action: "leave", groupId: OTHER_GROUP, confirm: true },
    ],
    zalo_read: [
        { name: "last-messages" },
        { name: "important-messages" },
        { name: "recent-searches" },
        { name: "friend-context", args: { threadId: MINE } },
    ],
    zalo_write: [
        { name: "voice-to-text", args: { threadId: OTHERS }, confirm: true },
        { name: "mark-seen", args: {} },
    ],
    zalo_conversation: [
        { action: "mute", threadId: OTHERS },
        { action: "typing", threadId: OTHERS },
        { action: "read", threadIds: [MINE, OTHERS] },
        { action: "typing", threadId: "zb:shop:77" },
        { action: "auto_delete_status" },
        { action: "hidden" },
        { action: "forget", orphans: true, confirm: true },
    ],
    zalo_profile: [
        { action: "settings" },
        { action: "devices" },
        { action: "usage" },
        { action: "presence_resume", confirm: true },
        { action: "bio", text: "x" },
    ],
    zalo_auto_reply: [{ action: "list" }, { action: "create", content: "x" }],
    zalo_quick_message: [{ action: "add", keyword: "x", title: "x" }],
    zalo_catalog: [{ action: "create", name: "x" }],
    zalo_bank: [{ action: "add", bank: "ocb", accountNumber: "1" }],
    zalo_cloud: [{ action: "summary" }, { action: "plan", threadIds: [MINE] }, { action: "apply", confirm: true }],
    zalo_sync: [{ threadId: MINE }, {}],
    zalo_sync_status: [{}],
    zalo_official: [{ command: "oa info" }],
    zalo_file: [{ action: "list" }],
    zalo_inbox: [
        { action: "brief", threadId: OTHERS },
        { action: "guidelines", threadId: OTHERS },
        { action: "handoff", threadId: OTHERS, msgId: "m1", to: "ai" },
        { action: "resend" },
    ],
};
/** The tools whose reply is filtered instead (their own tests are below), or that reach no conversation. */
const FILTERED = {
    zalo_get_messages: "the messages sent to it",
    zalo_wait_for_message: "the messages sent to it",
    zalo_list_conversations: "names, by the rules",
    zalo_list_threads: "names, by the rules",
    zalo_search_threads: "names, by the rules",
    zalo_mark_read: "its own cursor",
    zalo_lookup_user: "a person's public profile",
    zalo_sticker: "the public catalog",
    zalo_link: "a web page's preview",
};

describe("work off", () => {
    it("the walk covers every tool the server has", async () => {
        const { tools } = await rig({ powers: WORK_OFF });
        assert.deepEqual([...tools].sort(), [...Object.keys(ELSEWHERE), ...Object.keys(FILTERED)].sort());
    });

    // Naming nothing, a customer's message, a `full` sender's, the owner's own, and one that never was the agent's.
    for (const forMsgId of [null, "m1", "m2", "m3", "m4"])
        it(`no tool reaches another conversation or the account, answering ${forMsgId ?? "nothing"}`, async () => {
            const { call, calls } = await rig({ powers: WORK_OFF, confirmMode: "off" });
            for (const [tool, list] of Object.entries(ELSEWHERE))
                for (const args of list) {
                    const r = await call(tool, { ...args, ...(forMsgId && { forMsgId }) });
                    const what = `${tool} ${JSON.stringify(args)}`;
                    assert.notEqual(r.error, undefined, `${what} was not refused`);
                    assert.match(
                        r.code ?? r.error,
                        /^(NO_WORK_POWER|CALLER_LEVEL|OUTSIDE_SENDER_RULE|FOR_MSG_REQUIRED|NOT_COMPANION)$/,
                        what,
                    );
                    assert.deepEqual(calls, [], `${what} reached the session`);
                }
        });

    it("naming nothing it is told the owner can turn work on; My Documents included", async () => {
        const { call, calls } = await rig({ powers: WORK_OFF });
        for (const threadId of [MINE, OTHERS, MYDOCS, "me"]) {
            const r = await call("zalo_send_message", { threadId, text: "x", format: "plain" });
            assert.equal(r.code, "NO_WORK_POWER", threadId);
            assert.match(r.error, /owner can turn it on/);
        }
        assert.equal((await call("zalo_search_messages", { query: "hello" })).code, "NO_WORK_POWER");
        assert.deepEqual(calls, []);
    });

    it("it answers in the message's conversation, at reply at most, and tells the owner in My Documents", async () => {
        for (const [forMsgId, threadId] of [
            ["m1", MINE],
            ["m2", MY_GROUP],
            ["m3", OWNER],
        ]) {
            const { call, calls } = await rig({ powers: WORK_OFF });
            const send = await call("zalo_send_message", { threadId, text: "x", format: "plain", forMsgId });
            assert.equal(send.error, undefined, send.error);
            const md = await call("zalo_send_message", { threadId: MYDOCS, text: "x", format: "plain", forMsgId });
            assert.equal(md.error, undefined, md.error);
            assert.deepEqual(
                calls.filter((c) => c[0] === "sendMessage").map((c) => c.at(-1)),
                [threadId, MYDOCS],
            );
            const mute = await call("zalo_conversation", { action: "mute", threadId, forMsgId });
            assert.equal(mute.code, forMsgId === "m1" ? "CALLER_LEVEL" : "NO_WORK_POWER", `${forMsgId}: never full`);
        }
    });

    it("the owner's message opens nothing: another conversation, or his rights at the assistant", async () => {
        const { runtime, who: dev } = await rig({ powers: WORK_OFF });
        const here = runtime.access(dev(), OWNER, "reply", { forMsgId: "m3" });
        assert.deepEqual([here.ok, here.level, here.actingFor.owner], [true, "reply", false]);
        assert.equal(runtime.access(dev(), OTHERS, "read", { forMsgId: "m3" }).code, "NO_WORK_POWER");
        assert.equal(runtime.access(dev(), OWNER_TOO, "read", { forMsgId: "m4" }).code, "NO_WORK_POWER");
        assert.equal(runtime.access(dev(), OTHERS, "read", { callId: "c00000000000a" }).code, "NO_WORK_POWER");
    });

    it("a search finds the message's conversation only, and says nothing of the others", async () => {
        const { call } = await rig({ powers: WORK_OFF });
        const r = await call("zalo_search_messages", { query: "hello", forMsgId: "m1" });
        assert.equal(r.error, undefined, r.error);
        const found = r.body.results ?? r.body.messages;
        assert.deepEqual(
            found.map((m) => m.msgId),
            [HERE],
        );
        assert.doesNotMatch(JSON.stringify(r.body), new RegExp(`${OTHERS}|${OTHER_GROUP}`));
    });

    it("the lists hold what the message's rule lets it read", async () => {
        const { call } = await rig({ powers: WORK_OFF });
        const pinned = await call("zalo_conversation", { action: "pinned", forMsgId: "m2" });
        assert.deepEqual(pinned.body.conversations, [MY_GROUP]);
        const labels = await call("zalo_label", { action: "list" });
        assert.equal(labels.error, undefined, labels.error);
        for (const tool of ["zalo_list_conversations", "zalo_list_threads"]) {
            const r = await call(tool, { forMsgId: "m1" });
            const list = r.body.conversations ?? r.body.threads;
            assert.deepEqual(
                [...new Set(list.map((t) => t.threadId))].filter((t) => t !== MINE),
                [],
                tool,
            );
            assert.equal(r.body.total, list.length, `${tool}: the total counts no other conversation`);
        }
    });

    it("its inbox is what was sent to it, also with `view: all` and with routing off", async () => {
        const stray = { threadId: OTHERS, threadType: "dm", senderId: OTHERS, text: "x", type: "text", msgId: "m9" };
        const off = await rig({ powers: WORK_OFF, buffered: [stray] });
        for (const view of ["mine", "all"]) {
            const r = await off.call("zalo_get_messages", { view });
            assert.deepEqual(
                r.body.messages.map((m) => m.msgId),
                ["m1", "m2", "m3"],
                view,
            );
        }
        const heard = [{ ...stray }, { event: "session", system: true, threadId: null }];
        off.runtime.viewFilter(heard, off.who(), "all");
        assert.deepEqual(off.runtime.viewFilter(heard, off.who(), "all"), [heard[1]]);
        const free = await rig({ buffered: [stray] });
        const all = await free.call("zalo_get_messages", { view: "all" });
        assert.deepEqual(
            all.body.messages.map((m) => m.msgId),
            ["m1", "m2", "m3", "m4", "m9"],
            "without powers it still reads all",
        );
    });
});

describe("a time that passes, and an agent with no powers", () => {
    beforeEach(() => mock.timers.enable({ apis: ["Date"], now: T0 }));
    afterEach(() => mock.timers.reset());

    it("work ends at its time, at the next call of the same server", async () => {
        const { call, calls } = await rig({ powers: { work: true, workUntil: iso(T0 + HOUR), risky: "account" } });
        const mute = () => call("zalo_conversation", { action: "mute", threadId: OTHERS });
        assert.equal((await mute()).error, undefined);
        assert.equal((await call("zalo_inbox", { action: "whoami" })).body.actsFor, "owner");
        mock.timers.setTime(T0 + HOUR);
        assert.equal((await mute()).code, "NO_WORK_POWER");
        assert.equal(calls.filter((c) => c[0] === "setMute").length, 1);
        const me = (await call("zalo_inbox", { action: "whoami" })).body;
        assert.equal(me.actsFor, "rules");
        assert.deepEqual(me.agent.powers, { work: false, workUntil: null, risky: "account", riskyUntil: null });
    });

    it("an allowed kind asks again after its time", async () => {
        const { call, calls } = await rig({
            powers: { work: true, risky: ["msg"], riskyUntil: iso(T0 + HOUR) },
            confirmMode: "human",
        });
        const undo = () => call("zalo_undo", { threadId: MINE, msgId: HERE, confirm: true });
        assert.equal((await undo()).error, undefined);
        const reached = calls.length;
        assert.ok(reached > 0);
        mock.timers.setTime(T0 + HOUR);
        assert.notEqual((await undo()).error, undefined);
        assert.equal(calls.length, reached, "nothing more reached the session");
    });

    it("without `powers` everything is as it was: rights, words, view and no event", async () => {
        const { call, calls, who: dev, powerEvents } = await rig();
        for (const [tool, args] of [
            ["zalo_conversation", { action: "mute", threadId: OTHERS }],
            ["zalo_conversation", { action: "mute", threadId: OTHERS, forMsgId: "m3" }],
            ["zalo_send_message", { threadId: MYDOCS, text: "x", format: "plain" }],
            ["zalo_undo", { threadId: OTHERS, msgId: THERE, confirm: true }],
        ]) {
            const n = calls.length;
            const r = await call(tool, args);
            assert.equal(r.error, undefined, `${tool}: ${r.error}`);
            assert.ok(calls.length > n, `${tool} reached the session`);
        }
        assert.deepEqual(await powerEvents(), []);
        const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents: agentsWith() } } });
        assert.equal("powers" in agentView(dev().agent, routing), false);
        const said = inboxInstructions(dev(), routing, []);
        assert.match(said, /your connection acts for the owner/);
        assert.doesNotMatch(said, /Your powers/);
    });

    it("on connect an agent is told its powers and what naming no message gives it", () => {
        const said = (powers) => {
            const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents: agentsWith(powers) } } });
            return inboxInstructions(resolveCaller(DEV, routing), routing, []);
        };
        const off = said(WORK_OFF);
        assert.match(off, /Work on the account is off for you/);
        assert.doesNotMatch(off, /acts for the owner|not signed in/);
        const on = said({ work: true, workUntil: iso(T0 + HOUR), risky: ["msg"] });
        assert.match(on, /acts for the owner/);
        assert.match(on, /on until 2026-12-26T01:00:00\.000Z.*you may confirm msg yourself/);
    });
});

describe("risky actions", () => {
    it("`ask` is the owner's to answer, whatever the account's mode and the caller's confirm", async () => {
        for (const confirmMode of ["agent", "off", "human"]) {
            const { call, calls } = await rig({ powers: { work: true }, confirmMode, preapproved: true });
            for (const args of [
                ["zalo_undo", { threadId: MINE, msgId: HERE }],
                ["zalo_friend", { action: "remove", userId: OTHERS }],
                ["zalo_write", { name: "voice-to-text", args: { url: "https://example.com/v.m4a" } }],
            ]) {
                const r = await call(args[0], { ...args[1], confirm: true });
                assert.notEqual(r.error, undefined, `${confirmMode}: ${args[0]} went ahead`);
                assert.equal(r.body?.confirmMode, "human", `${confirmMode}: ${args[0]}: the owner is who is asked`);
            }
            assert.deepEqual(
                calls.filter(([n]) => /undo|remove|voice/i.test(n)),
                [],
                confirmMode,
            );
            const dry = await call("zalo_undo", { threadId: MINE, msgId: HERE, dryRun: true });
            assert.equal(dry.error, undefined);
            assert.equal(dry.body.dryRun, true, "a dry run is free");
        }
        // The same write under the account's own rules: approved ahead of time, so nobody is asked.
        const free = await rig({ powers: { work: true, risky: "account" }, confirmMode: "human", preapproved: true });
        const args = { url: "https://example.com/v.m4a" };
        const sent = await free.call("zalo_write", { name: "voice-to-text", args, confirm: true });
        assert.equal(sent.body?.confirmMode, undefined, "past the guard");
        assert.deepEqual(
            (await free.powerEvents()).filter((e) => e.power === "risky"),
            [{ agent: "dev", power: "risky", action: "write.run", outcome: "used" }],
        );
    });

    it("its own ticket counts only once a person approved it, as in mode human", async () => {
        const securePage = new SecurePage().configure({ accountId: "1", localBaseUrl: "http://127.0.0.1:9" });
        const powers = powersInEffect(who({ work: true, risky: "ask" }));
        const call = { config: { confirmMode: "off" }, accountId: "1", securePage, powers, confirm: true };
        const target = { groupId: MY_GROUP };
        const body = (r) => JSON.parse(r.content[0].text);
        const asked = body(await gateMcp("group.leave", target, call));
        assert.equal(asked.confirmationRequired, true);
        const { ticket } = asked.retryWith;
        assert.equal(body(await gateMcp("group.leave", target, { ...call, ticket })).ticketRefused, "pending");
        securePage.store.settle(securePage.store.lookup(ticket).ticket, "approved");
        assert.equal(await gateMcp("group.leave", target, { ...call, ticket }), null);
    });

    it("an allowed kind runs on the caller's confirm, and only with it; the others ask", async () => {
        const powers = powersInEffect(who({ work: true, risky: ["msg"] }));
        for (const confirmMode of ["agent", "human", "off"]) {
            const call = { config: { confirmMode }, accountId: "1", powers };
            assert.equal(await gateMcp("msg.undo", { msgId: "5" }, { ...call, confirm: true }), null, confirmMode);
            const without = await gateMcp("msg.undo", { msgId: "5" }, call);
            assert.equal(JSON.parse(without.content[0].text).retryWith.confirm, true, confirmMode);
        }
    });

    it("`account` is the account's mode, exactly as with no powers", async () => {
        const powers = powersInEffect(who({ work: true, risky: "account" }));
        for (const confirmMode of ["agent", "off"])
            for (const confirm of [true, undefined]) {
                const call = { config: { confirmMode }, accountId: "1", confirm };
                assert.deepEqual(
                    await gateMcp("msg.undo", { msgId: "5" }, { ...call, powers }),
                    await gateMcp("msg.undo", { msgId: "5" }, call),
                );
            }
    });
});

describe("the `power` events", () => {
    beforeEach(() => mock.timers.enable({ apis: ["Date"], now: T0 }));
    afterEach(() => mock.timers.reset());

    it("every write that took the power, ids only; answering takes none", async () => {
        const { call, powerEvents } = await rig({ powers: { work: true } });
        const send = (threadId, more = {}) =>
            call("zalo_send_message", { threadId, text: "a secret word", format: "plain", ...more });
        await send(MINE, { forMsgId: "m1" });
        assert.deepEqual(await powerEvents(), []);
        await send(OTHERS);
        await send(OTHERS);
        await call("zalo_conversation", { action: "mute", threadId: OTHER_GROUP });
        const work = { agent: "dev", power: "work", outcome: "used" };
        assert.deepEqual(await powerEvents(), [
            { ...work, action: "zalo_send_message", threadId: OTHERS },
            { ...work, action: "zalo_send_message", threadId: OTHERS },
            { ...work, action: "zalo_conversation mute", threadId: OTHER_GROUP },
        ]);
        assert.doesNotMatch(JSON.stringify(await powerEvents()), /secret/);
    });

    it("a read once an hour per tool and conversation", async () => {
        const { call, powerEvents } = await rig({ powers: { work: true } });
        const read = (threadId) => call("zalo_get_history", { threadId, limit: 5 });
        await read(OTHERS);
        await read(OTHERS);
        await read(OTHER_GROUP);
        assert.deepEqual(
            (await powerEvents()).map((e) => [e.action, e.threadId]),
            [
                ["zalo_get_history", OTHERS],
                ["zalo_get_history", OTHER_GROUP],
            ],
        );
        mock.timers.setTime(T0 + POWER_READ_EVERY_MS);
        await read(OTHERS);
        assert.equal((await powerEvents()).length, 3);
    });

    it("a refusal for want of the power is one event, and no `refusedSend` beside it", async () => {
        const { call, powerEvents, runtime } = await rig({ powers: WORK_OFF });
        await call("zalo_send_message", { threadId: OTHERS, text: "x", format: "plain" });
        await call("zalo_conversation", { action: "mute", threadId: OTHERS });
        const refused = { agent: "dev", power: "work", outcome: "refused", threadId: OTHERS };
        assert.deepEqual(await powerEvents(), [
            { ...refused, action: "zalo_send_message" },
            { ...refused, action: "zalo_conversation mute" },
        ]);
        const { events } = await runtime.serve({ action: "events" });
        assert.equal(events.filter((e) => e.kind === "refusedSend").length, 0);
        // What a caller typed in place of an id is never kept: no id at all is refused before any event, and one word,
        // which could be an id, leaves an event without it.
        const kept = async () => JSON.stringify((await runtime.serve({ action: "events" })).events);
        const before = await kept();
        assert.equal((await call("zalo_get_history", { threadId: "call me on this" })).code, "BAD_ID");
        assert.equal(await kept(), before);
        assert.equal((await call("zalo_get_history", { threadId: "callme" })).code, "NO_WORK_POWER");
        const last = (await powerEvents()).at(-1);
        assert.deepEqual([last.action, "threadId" in last], ["zalo_get_history", false]);
        assert.doesNotMatch(await kept(), /call ?me/);
    });

    it("every risky action, used or asked, and none for a dry run", async () => {
        const { call, powerEvents } = await rig({ powers: { work: true, risky: ["msg"] } });
        const risky = async () => (await powerEvents()).filter((e) => e.power === "risky");
        await call("zalo_undo", { threadId: MINE, msgId: HERE, dryRun: true });
        assert.deepEqual(await risky(), []);
        await call("zalo_undo", { threadId: MINE, msgId: HERE });
        await call("zalo_undo", { threadId: MINE, msgId: HERE, confirm: true });
        await call("zalo_friend", { action: "remove", userId: OTHERS, confirm: true });
        const seen = await risky();
        assert.deepEqual(
            seen.map((e) => [e.agent, e.action]),
            [
                ["dev", "msg.undo"],
                ["dev", "msg.undo"],
                ["dev", "friend.remove"],
            ],
        );
        assert.deepEqual(
            seen.slice(0, 2).map((e) => e.outcome),
            ["asked", "used"],
        );
        assert.notEqual(seen[2].outcome, "used");
        for (const e of seen)
            assert.deepEqual(
                Object.keys(e).filter((k) => !["agent", "power", "action", "threadId", "outcome"].includes(k)),
                [],
            );
    });
});
