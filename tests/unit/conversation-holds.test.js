/**
 * `routing.held`: a conversation a person has taken over. No AI connection writes there, by any tool, until the hold is
 * over by its time or gone from the policy; people's credentials do, and so does an AI the owner calls himself. Reading
 * and syncing go on. And a guideline's `except`: the conversations it is not used in.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { MAX_HELD, checkHeld, heldMessage, holdOf, readableHeld } from "../../src/core/conversation-holds.js";
import {
    checkGuidelines,
    guidelinesFor,
    guidelinesInstructions,
    guidelinesRev,
} from "../../src/core/agent-guidelines.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
});

const T0 = Date.parse("2026-12-29T10:00:00Z");
const HOUR = 3600_000;
const OWN = "1001";
const OWNER = "9001"; // the owner's other account
const PERSON = "5001";
const OTHER = "5002";
const GROUP = "7700";
const MYDOCS = "9009";
const BOT_CHAT = "zb:shop:42";
const HELPER = "apikey:0123456789ab";
const DEV = "apikey:ba9876543210";
const PEOPLE = "apikey:cccccccccccc";
const UNBOUND = "apikey:dddddddddddd";
const AGENTS = [
    { slug: "helper", name: "Helper", credential: HELPER, kind: "companion" },
    { slug: "dev", name: "Dev", credential: DEV },
];
const iso = (ms) => new Date(ms).toISOString();
const held = (...ids) => ids.map((threadId) => ({ threadId, since: iso(T0), until: iso(T0 + HOUR) }));

function rig(list = held(PERSON, GROUP, BOT_CHAT), more = {}) {
    const clock = { now: T0 };
    const live = { held: list };
    const sent = [];
    const policy = () => ({
        routing: {
            enabled: true,
            agents: AGENTS,
            owners: [OWNER],
            unmarkedCredentials: [PEOPLE],
            routes: [{ id: "dev", target: "dev", match: { trigger: { word: "#dev", who: "anyone" } } }],
            default: { target: "helper" },
            held: live.held,
            ...more,
        },
    });
    const routing = () => resolveRouting({ policy: policy(), log: () => {} });
    const api = {
        sendMessage: async (text, threadId) => {
            sent.push(String(threadId));
            return { msgId: `s${sent.length}`, message: { msgId: `s${sent.length}` } };
        },
        getLabels: async () => ({ labelData: [] }),
    };
    const runtime = createRouterRuntime({
        routingNow: routing,
        getApi: () => api,
        ids: () => ({ ownId: OWN, send2meId: MYDOCS }),
        presenceOf: () => ({ state: "listening" }),
        now: () => clock.now,
        lang: "en",
        threadTypeOf: (t) => (t === GROUP ? "group" : "dm"),
    });
    return { clock, live, sent, runtime, api, policy, who: (credential) => resolveCaller({ credential }, routing()) };
}
const dm = (o) => ({ threadId: PERSON, threadType: "dm", senderId: PERSON, text: "hello", type: "text", ...o });

describe("the setting", () => {
    it("is a live key of the account's own policy, checked", () => {
        assert.deepEqual(validatePolicy({ routing: { held: held(PERSON) } }).errors, []);
        const tenant = validatePolicy({ routing: { held: held(PERSON) } }, { scope: "tenant" });
        assert.equal(tenant.errors[0].key, "routing.held");
        assert.deepEqual(checkHeld([{ threadId: BOT_CHAT }]).value, [{ threadId: BOT_CHAT, since: null, until: null }]);
        assert.match(checkHeld([{ threadId: "a b" }]).error, /threadId/);
        assert.match(checkHeld([{ threadId: PERSON, until: "soon" }]).error, /until is not a time/);
        assert.match(checkHeld([{ threadId: PERSON, by: "x" }]).error, /unknown field "by"/);
        assert.match(checkHeld([...held(PERSON), ...held(PERSON)]).error, /twice/);
        assert.match(
            checkHeld(Array.from({ length: MAX_HELD + 1 }, (_, i) => ({ threadId: `${i}` }))).error,
            /at most/,
        );
    });

    it("a bad entry in a file never opens the others", () => {
        const list = [{ threadId: PERSON, until: "soon" }, ...held(GROUP)];
        assert.deepEqual(
            readableHeld(list).map((h) => h.threadId),
            [GROUP],
        );
        const { runtime, who } = rig(list);
        assert.equal(runtime.access(who(HELPER), GROUP, "reply").code, "CONVERSATION_HELD");
    });

    it("names a group with or without Zalo's letter in front, as text or as a number", () => {
        const list = [{ threadId: GROUP, until: null }];
        for (const id of [GROUP, `g${GROUP}`, ` ${GROUP} `, Number(GROUP)]) assert.equal(holdOf(list, id, T0), list[0]);
        assert.equal(holdOf(list, OTHER, T0), null);
    });

    it("ends by its time; without one it stays", () => {
        const list = checkHeld([...held(PERSON), { threadId: GROUP }]).value;
        assert.ok(holdOf(list, PERSON, T0 + HOUR - 1));
        assert.equal(holdOf(list, PERSON, T0 + HOUR), null);
        assert.ok(holdOf(list, GROUP, T0 + 1000 * HOUR));
        assert.equal(holdOf(list, OTHER, T0), null);
        assert.match(heldMessage(holdOf(list, PERSON, T0)), /until 2026-12-29T11:00:00\.000Z/);
    });
});

describe("who may write in a held conversation", () => {
    it("no AI connection, naming a message or none; people's credentials do; reading goes on", async () => {
        const { runtime, who, clock } = rig();
        await runtime.onIncoming(dm({ msgId: "m1", text: "#dev hello" }));
        for (const credential of [HELPER, DEV, UNBOUND])
            for (const need of ["reply", "full"]) {
                assert.equal(runtime.access(who(credential), PERSON, need).code, "CONVERSATION_HELD", credential);
                assert.equal(
                    runtime.access(who(credential), PERSON, need, { forMsgId: "m1" }).code,
                    "CONVERSATION_HELD",
                    "a call of the person there",
                );
            }
        assert.equal(runtime.access(who(HELPER), GROUP, "reply").code, "CONVERSATION_HELD");
        assert.equal(runtime.access(who(PEOPLE), PERSON, "reply").ok, true);
        assert.equal(runtime.access(who(HELPER), PERSON, "read").ok, true);
        assert.equal(runtime.access(who(HELPER), OTHER, "reply").ok, true, "the others are as before");
        assert.equal(runtime.access(who(HELPER), PERSON, "full", { local: true }).ok, true, "a sync writes nothing");
        clock.now += HOUR;
        assert.equal(runtime.access(who(HELPER), PERSON, "reply").ok, true, "over, with the policy unchanged");
    });

    it("the owner's own call goes through, his other messages do not count as one", async () => {
        const { runtime, who } = rig();
        const mine = { threadId: GROUP, threadType: "group", senderId: OWNER };
        await runtime.onIncoming(dm({ ...mine, msgId: "o1", text: "just talking" }));
        assert.equal(runtime.access(who(HELPER), GROUP, "reply", { forMsgId: "o1" }).code, "CONVERSATION_HELD");
        const called = await runtime.onIncoming(dm({ msgId: "o2", isSelf: true, senderId: OWN, text: "#dev look" }), {
            own: true,
        });
        assert.equal(called.calls.dev.by, "trigger");
        assert.equal(runtime.access(who(DEV), PERSON, "reply", { forMsgId: "o2" }).ok, true);
        // What he asks in My Documents is his order too.
        await runtime.onIncoming(dm({ threadId: MYDOCS, senderId: OWN, isSelf: true, msgId: "o3", text: "tell them" }));
        assert.equal(runtime.access(who(HELPER), PERSON, "reply", { forMsgId: "o3" }).ok, true);
    });

    it("taking the conversation out of the policy ends it at once", () => {
        const { runtime, who, live } = rig();
        live.held = [];
        assert.equal(runtime.access(who(HELPER), PERSON, "reply").ok, true);
    });

    it("the messages that come meanwhile are delivered as always", async () => {
        const { runtime } = rig();
        const m = await runtime.onIncoming(dm({ msgId: "m1" }));
        assert.equal(m.route.to, "helper");
    });
});

describe("the tools", () => {
    function tools(credential, list) {
        const r = rig(list);
        const map = new Map();
        const wrote = [];
        for (const name of ["sendTypingEvent", "addReaction", "createReminder", "sendSticker", "forwardMessage"])
            r.api[name] = async () => {
                wrote.push(name);
                return {};
            };
        const bots = {
            send: async ({ threadId }) => {
                r.sent.push(threadId);
                return { msgId: "b1", msgIds: ["b1"], threadId, channel: {}, quota: null };
            },
            typing: async () => (wrote.push("botTyping"), {}),
        };
        registerTools(
            { registerTool: (name, _meta, handler) => map.set(name, handler), caller: { credential } },
            r.api,
            {
                read: () => ({ messages: [], cursor: 0 }),
                getStats: () => [],
                getThreadType: (t) => (t === GROUP ? "group" : "dm"),
                markRead: () => 0,
                readCursor: () => 0,
                router: r.runtime,
                bots,
            },
            { isWatched: () => true },
            r.policy(),
            { ready: true, get: () => null, search: () => [] },
            undefined,
        );
        const run = async (name, args) => {
            const res = await map.get(name)(args);
            return { refused: res.isError === true, text: res.content[0].text };
        };
        return { ...r, run, wrote };
    }

    it("every way of writing is refused with the one code, and nothing reaches Zalo", async () => {
        const { run, sent, wrote } = tools(HELPER);
        for (const [name, args] of [
            ["zalo_send_message", { threadId: PERSON, text: "hi" }],
            ["zalo_send_message", { threadId: GROUP, threadType: "group", sticker: "hi" }],
            ["zalo_send_message", { threadId: BOT_CHAT, text: "hi" }],
            ["zalo_forward_message", { threadId: PERSON, text: "hi" }],
            ["zalo_react", { threadId: PERSON, msgId: "m1", cliMsgId: "c1", icon: "heart" }],
            ["zalo_conversation", { action: "typing", threadId: PERSON }],
            ["zalo_conversation", { action: "typing", threadId: BOT_CHAT }],
            ["zalo_reminder", { action: "create", threadId: GROUP, title: "x" }],
            ["zalo_friend", { action: "send", userId: PERSON, message: "hi" }],
            ["zalo_write", { name: "gif-send", args: { toId: PERSON, href: "https://media.example.com/a.gif" } }],
            ["zalo_write", { name: "group-kickout-multi", args: { groupIds: [GROUP], userId: OTHER } }],
            ["zalo_write", { name: "pin-reorder-1on1", args: { userId: PERSON, topics: [] } }],
            ["zalo_write", { name: "label-add", args: { text: "x", color: "#0068FF", conversations: [`g${GROUP}`] } }],
            ["zalo_write", { name: "label-update", args: { id: 1, add: [], remove: [PERSON] } }],
            // Its conversation is not known here, so it may be one a person has.
            ["zalo_poll", { action: "vote", pollId: "77", optionIds: ["1"] }],
        ]) {
            const r = await run(name, args);
            assert.equal(r.refused, true, name);
            assert.match(r.text, /^(Error: )?CONVERSATION_HELD: /, name);
        }
        assert.deepEqual([sent, wrote], [[], []]);
        const poll = await run("zalo_poll", { action: "vote", pollId: "77", optionIds: ["1"] });
        assert.match(poll.text, /it may be the one of poll 77, which is not known here/);
    });

    it("the conversation is the same one however its id is written", async () => {
        const { run, sent, wrote } = tools(HELPER);
        for (const id of [` ${PERSON}`, `${PERSON}\n`, `\t${PERSON} `]) {
            for (const [name, args] of [
                ["zalo_send_message", { threadId: id, text: "hi" }],
                ["zalo_forward_message", { threadId: id, text: "hi" }],
                ["zalo_react", { threadId: id, msgId: "m1", cliMsgId: "c1", icon: "heart" }],
                ["zalo_undo", { threadId: id, msgId: "m1", cliMsgId: "c1" }],
                ["zalo_delete_message", { threadId: id, msgId: "m1", cliMsgId: "c1" }],
                ["zalo_conversation", { action: "typing", threadId: id }],
                ["zalo_conversation", { action: "delete", threadId: id }],
                ["zalo_conversation", { action: "mute", threadIds: [OTHER, id] }],
                ["zalo_group", { action: "rename", groupId: id, name: "x" }],
                ["zalo_label", { action: "assign", threadId: id, labelId: 1 }],
                ["zalo_label", { action: "unassign", threadIds: [id], labelId: 1 }],
                ["zalo_note", { action: "create", groupId: id, title: "x" }],
                ["zalo_poll", { action: "create", groupId: id, question: "x", options: ["a", "b"] }],
                ["zalo_reminder", { action: "create", threadId: id, title: "x" }],
                ["zalo_friend", { action: "send", userId: id, message: "hi" }],
                ["zalo_write", { name: "gif-send", args: { toId: id, href: "https://media.example.com/a.gif" } }],
                ["zalo_write", { name: "pin-reorder-1on1", args: { userId: id, topics: [] } }],
                ["zalo_write", { name: "group-kickout-multi", args: { groupIds: [id], userId: OTHER } }],
            ]) {
                const r = await run(name, args);
                assert.match(r.text, /^(Error: )?CONVERSATION_HELD: /, `${name} ${args.action ?? ""}`);
            }
        }
        const bot = await run("zalo_send_message", { threadId: ` ${BOT_CHAT} `, text: "hi" });
        assert.match(bot.text, /CONVERSATION_HELD/);
        assert.deepEqual([sent, wrote], [[], []]);
    });

    it("an id that could be read as another is refused by the argument's name; ordinary ones work as before", async () => {
        const { run, sent } = tools(HELPER, held(PERSON));
        for (const id of [
            "50 01",
            `g0${PERSON}`,
            `gg${PERSON}`,
            `g+${PERSON}`,
            `0${PERSON}`,
            `+${PERSON}`,
            `${PERSON}.0`,
            `${PERSON}\u200b`,
        ]) {
            const r = await run("zalo_send_message", { threadId: id, text: "hi" });
            assert.match(r.text, /^Error: BAD_ID: threadId is not/, id);
        }
        const nested = await run("zalo_write", {
            name: "group-kickout-multi",
            args: { groupIds: ["77 00"], userId: "1" },
        });
        assert.match(nested.text, /^Error: BAD_ID: groupIds is not/);
        const recent = { name: "recent-search-update", args: { listRecent: [{ userId: PERSON, type: 0 }] } };
        assert.match((await run("zalo_write", recent)).text, /CONVERSATION_HELD/);
        const deeper = { name: "sync-action-media", args: { actions: [{ item: { destId: PERSON } }] } };
        assert.match((await run("zalo_write", deeper)).text, /^Error: BAD_ID: actions/);
        assert.deepEqual(sent, []);
        for (const threadId of [OTHER, ` ${OTHER} `, BOT_CHAT])
            assert.equal((await run("zalo_send_message", { threadId, text: "hi" })).refused, false, threadId);
        assert.deepEqual(sent, [OTHER, OTHER, BOT_CHAT]);
    });

    it("a repeat of what went out before the hold gives the first answer; anything new is refused", async () => {
        const r = tools(HELPER, []);
        const args = { threadId: PERSON, text: "hi", clientId: "h-1" };
        assert.equal((await r.run("zalo_send_message", args)).refused, false);
        r.live.held = held(PERSON);
        const again = await r.run("zalo_send_message", args);
        assert.deepEqual([again.refused, JSON.parse(again.text).repeated], [false, true]);
        for (const other of [
            { ...args, clientId: "h-2" },
            { threadId: PERSON, text: "hi" },
        ])
            assert.match((await r.run("zalo_send_message", other)).text, /CONVERSATION_HELD/);
        const dev = tools(DEV);
        assert.match((await dev.run("zalo_send_message", args)).text, /CONVERSATION_HELD/, "not another caller's");
        assert.deepEqual([r.sent, dev.sent], [[PERSON], []]);
        // What a hold refused went nowhere: the same id sends it afterwards.
        r.live.held = [];
        assert.equal((await r.run("zalo_send_message", { ...args, clientId: "h-2" })).refused, false);
        assert.equal(r.sent.length, 2);
    });

    it("a person's send goes out, and an AI's again once the hold is over", async () => {
        const people = tools(PEOPLE);
        assert.equal((await people.run("zalo_send_message", { threadId: PERSON, text: "hi" })).refused, false);
        assert.deepEqual(people.sent, [PERSON]);
        const ai = tools(HELPER);
        ai.clock.now += HOUR;
        assert.equal((await ai.run("zalo_send_message", { threadId: PERSON, text: "hi" })).refused, false);
        assert.deepEqual(ai.sent, [PERSON]);
    });
});

describe("a guideline's `except`", () => {
    const item = (o) => ({ id: "r1", title: "Prices", text: "Name no price.", scope: "all", ...o });
    const dev = { slug: "dev", kind: "mcp-key" };
    const check = (o) => checkGuidelines({ items: [item(o)] });

    it("is checked: conversation ids, at most 200, not on a conversation's own guideline", () => {
        assert.deepEqual(check({ except: [PERSON, PERSON] }).value.items[0].except, [PERSON]);
        assert.equal("except" in check({}).value.items[0], false);
        assert.match(check({ except: ["a b"] }).error, /except/);
        assert.match(check({ except: Array.from({ length: 201 }, (_, i) => `${i}`) }).error, /except/);
        assert.match(check({ scope: `chat:${PERSON}`, except: [PERSON] }).error, /one conversation/);
    });

    it("leaves the guideline out there, for the owner too, and nowhere else", () => {
        for (const o of [{}, { scope: "agents" }, { scope: { who: { kind: "everyone" }, where: { kind: "dm" } } }]) {
            const g = check({ ...o, except: [PERSON] }).value;
            const at = (threadId, owner = false) =>
                guidelinesFor(g, dev, { threadId, threadType: "dm", senderId: threadId, owner }).length;
            assert.deepEqual([at(PERSON), at(PERSON, true), at(OTHER)], [0, 0, 1], JSON.stringify(o));
        }
    });

    it("moves the revision, and the agent is told on connect that it is not used everywhere", () => {
        const plain = check({}).value;
        const less = check({ except: [PERSON] }).value;
        assert.notEqual(guidelinesRev(plain.items), guidelinesRev(less.items));
        assert.doesNotMatch(guidelinesInstructions(plain, dev), /Not in every conversation/);
        assert.match(guidelinesInstructions(less, dev), /Not in every conversation/);
    });
});
