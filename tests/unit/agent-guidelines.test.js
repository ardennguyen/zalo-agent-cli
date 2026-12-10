/**
 * The owner's guidelines for the routed agents (`routing.guidelines`) and the Chat history brief (any agent the
 * Behaviour rules let read a conversation; `routing.briefAgents` is still checked and ignored since 3.11): the checks,
 * which guidelines reach which agent where, the MCP instructions section, `zalo_inbox` `guidelines` and `brief`, and
 * `route.guidelines` on the messages an agent reads.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    DEFAULT_INSTRUCTIONS_MAX,
    checkBriefAgents,
    checkGuidelines,
    guidelinesFor,
    guidelinesInstructions,
    guidelinesRev,
    permissionGroupOf,
} from "../../src/core/agent-guidelines.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { inboxInstructions, resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWNER = "9001";
const CUSTOMER = "5001";
const VIP = "5002";
const GROUP = "8001";
const OWN_ID = "1001";
const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    { slug: "sales", name: "Sales", credential: "legacy" },
];
const GUIDELINES = {
    items: [
        { id: "chat1", title: "This chat", text: "Call her Ms. Example.", scope: `chat:${CUSTOMER}` },
        { id: "tone", title: "Tone", text: "Short, polite sentences.", scope: "all" },
        { id: "own", title: "Assistant only", text: "Only for the assistant.", scope: "all", routed: false },
        { id: "agents", title: "Agents", text: "Sign nothing on the owner's behalf.", scope: "agents" },
        { id: "dev1", title: "Dev rule", text: "Link every ticket.", scope: "agent:dev" },
        { id: "vip", title: "VIP", text: "Answer VIPs first.", scope: "group:g-vip" },
        { id: "grp", title: "Group chats", text: "Do not mention prices in groups.", scope: "group:g-groups" },
        { id: "rest", title: "Everyone else", text: "Be careful.", scope: "group:g-rest" },
    ],
    groups: [
        { id: "g-owner", who: "owner" },
        { id: "g-vip", who: "people", users: [VIP], phones: ["0901234567"] },
        { id: "g-groups", who: "groups", groups: [GROUP] },
        { id: "g-rest", who: "everyone" },
    ],
};
const ROUTING = {
    enabled: true,
    owners: [OWNER],
    routes: [{ id: "dms", target: "dev", match: { threadType: "dm" } }],
    default: { target: "ai" },
};
const policy = (extra = {}) => ({ routing: { ...ROUTING, agents: AGENTS, guidelines: GUIDELINES, ...extra } });
const routingOf = (extra) => resolveRouting({ policy: policy(extra), log: () => {} });
const agent = (slug) => routingOf().agents.find((a) => a.slug === slug);
const ids = (list) => list.map((g) => g.id);

describe("routing.guidelines and routing.briefAgents: the checks", () => {
    it("takes a good block and fills in the defaults", () => {
        const r = checkGuidelines(GUIDELINES);
        assert.equal(r.error, undefined);
        assert.equal(r.value.items.length, 8);
        assert.equal(r.value.instructionsMax, DEFAULT_INSTRUCTIONS_MAX);
        assert.equal(r.value.items.find((g) => g.id === "tone").routed, true);
        assert.equal(r.value.items.find((g) => g.id === "own").routed, false);
        assert.deepEqual(r.value.groups[2], {
            id: "g-groups",
            who: "groups",
            users: [],
            phones: [],
            groups: [GROUP],
            labels: [],
            where: { kind: "any" },
        });
        assert.deepEqual(checkBriefAgents(["dev", "dev", "sales"]).value, ["dev", "sales"]);
    });

    it("refuses each bad shape with the field it names", () => {
        const bad = (patch, re) => assert.match(checkGuidelines({ ...GUIDELINES, ...patch }).error ?? "", re);
        const item = (g) => ({ items: [{ id: "x", title: "T", text: "t", scope: "all", ...g }] });
        bad(item({ id: "bad id!" }), /items\[0\]\.id/);
        bad(item({ scope: "task:1" }), /items\[0\]\.scope/);
        bad(item({ scope: "agent:Dev" }), /items\[0\]\.scope/);
        bad(item({ text: "" }), /items\[0\]\.text/);
        bad(item({ title: "a\u0007b" }), /items\[0\]\.title/);
        bad(item({ routed: "yes" }), /items\[0\]\.routed/);
        bad(item({ scope: "agents", routed: false }), /only for routed agents/);
        bad(item({ extra: 1 }), /unknown field "extra"/);
        bad({ items: [GUIDELINES.items[0], GUIDELINES.items[0]] }, /used twice/);
        bad({ groups: [{ id: "g", who: "friends" }] }, /groups\[0\]\.who/);
        bad({ groups: [{ id: "g", who: "people", users: ["not-an-id"] }] }, /groups\[0\]\.users/);
        bad({ instructionsMax: 100 }, /instructionsMax/);
        assert.match(checkGuidelines([]).error, /not an object/);
        assert.match(checkBriefAgents("dev").error, /list/);
        assert.match(checkBriefAgents(["Dev"]).error, /slug/);
    });

    it("is a policy key of the account, checked as the resolver checks it", () => {
        assert.deepEqual(validatePolicy({ routing: { guidelines: GUIDELINES, briefAgents: ["dev"] } }).errors, []);
        assert.equal(
            validatePolicy({ routing: { guidelines: { items: [{ id: "x" }] } } }).errors.length > 0,
            true,
            "a bad block is refused when the policy is set",
        );
    });

    it("ignores a block that does not check as a whole, and says so once", () => {
        const lines = [];
        const r = resolveRouting({
            policy: { routing: { agents: AGENTS, guidelines: { items: [{ id: "x" }] }, briefAgents: "dev" } },
            log: (l) => lines.push(l),
        });
        assert.deepEqual(r.guidelines.items, []);
        assert.equal(r.briefAgents, undefined, "briefAgents is ignored: the rules decide who reads a brief");
        assert.equal(lines.filter((l) => /no guideline reaches the agents/.test(l)).length, 1);
    });
});

describe("which guidelines reach which agent", () => {
    const all = checkGuidelines(GUIDELINES).value;

    it("first matching permission group wins, as the assistant matches its senders", () => {
        const at = (who) => permissionGroupOf(all.groups, { isOwner: (u) => u === OWNER, ...who });
        assert.equal(at({ userId: OWNER, groupId: OWNER }), "g-owner");
        assert.equal(at({ userId: VIP, groupId: VIP }), "g-vip");
        assert.equal(at({ userId: "5999", groupId: GROUP }), "g-groups");
        assert.equal(at({ userId: CUSTOMER, groupId: CUSTOMER }), "g-rest");
        const byPhone = permissionGroupOf(all.groups, {
            userId: "5777",
            groupId: "5777",
            idsForPhones: (phones) => new Set(phones.includes("0901234567") ? ["5777"] : []),
        });
        assert.equal(byPhone, "g-vip", "a person named by phone matches once the phone's id is known");
    });

    it("gives a routed agent the account's, the agents', its own, its group's and its chat's, narrow first (I3)", () => {
        const dev = agent("dev");
        assert.deepEqual(ids(guidelinesFor(all, dev)), ["dev1", "tone", "agents"]);
        assert.deepEqual(ids(guidelinesFor(all, dev, { threadId: CUSTOMER, group: "g-rest" })), [
            "chat1",
            "rest",
            "dev1",
            "tone",
            "agents",
        ]);
        // Another agent gets neither the dev's own nor a guideline kept for the assistant (routed: false).
        assert.deepEqual(ids(guidelinesFor(all, agent("sales"), { threadId: VIP, group: "g-vip" })), [
            "vip",
            "tone",
            "agents",
        ]);
        // The assistant's rules come with its own settings.
        assert.deepEqual(guidelinesFor(all, agent("ai"), { threadId: CUSTOMER, group: "g-rest" }), []);
    });

    it("gives the owner's own request every guideline but another agent's and the assistant's own (owner 2026-12-08)", () => {
        const dev = agent("dev");
        const family = checkGuidelines({
            ...GUIDELINES,
            items: [
                ...GUIDELINES.items,
                {
                    id: "family",
                    title: "Family",
                    text: "She is family: no formal tone.",
                    scope: { who: { kind: "people", users: [VIP] }, where: { kind: "dm" } },
                },
            ],
        }).value;
        // The owner writes in the DM of a person a guideline names: it applies, the other person's ones right after
        // this conversation's, then the rest (another permission group's, another chat's).
        const mine = ids(guidelinesFor(family, dev, { threadId: VIP, threadType: "dm", senderId: OWNER, owner: true }));
        assert.deepEqual(mine, ["dev1", "tone", "agents", "family", "vip", "chat1", "grp", "rest"]);
        assert.ok(!mine.includes("own"), "the assistant's own stays out");
        assert.ok(
            !ids(guidelinesFor(family, agent("sales"), { threadId: VIP, senderId: OWNER, owner: true })).includes(
                "dev1",
            ),
            "another agent's stays out",
        );
        // The person herself: unchanged, her own group's and hers only.
        assert.deepEqual(ids(guidelinesFor(family, dev, { threadId: VIP, threadType: "dm", group: "g-vip" })), [
            "family",
            "vip",
            "dev1",
            "tone",
            "agents",
        ]);
        // Someone else in that DM's place (not the owner) gets none of hers.
        assert.deepEqual(ids(guidelinesFor(family, dev, { threadId: CUSTOMER, threadType: "dm", group: "g-rest" })), [
            "chat1",
            "rest",
            "dev1",
            "tone",
            "agents",
        ]);
    });

    it("changes the rev when a guideline in force is edited, not when another one is", () => {
        const dev = agent("dev");
        const before = guidelinesRev(guidelinesFor(all, dev));
        const edited = checkGuidelines({
            ...GUIDELINES,
            items: GUIDELINES.items.map((g) => (g.id === "dev1" ? { ...g, text: "Link every ticket twice." } : g)),
        }).value;
        const other = checkGuidelines({
            ...GUIDELINES,
            items: GUIDELINES.items.map((g) => (g.id === "vip" ? { ...g, text: "Changed." } : g)),
        }).value;
        assert.match(before, /^[0-9a-f]{12}$/);
        assert.notEqual(guidelinesRev(guidelinesFor(edited, dev)), before);
        assert.equal(guidelinesRev(guidelinesFor(other, dev)), before);
    });
});

describe("the MCP instructions on connect", () => {
    it("carry the account's and the agent's guidelines, never a conversation's", () => {
        const routing = routingOf();
        const text = inboxInstructions(resolveCaller({ credential: "apikey:ba9876543210" }, routing), routing);
        assert.match(text, /YOUR GUIDELINES/);
        for (const t of ["Short, polite sentences.", "Sign nothing", "Link every ticket."])
            assert.ok(text.includes(t), t);
        for (const t of ["Ms. Example", "Answer VIPs first", "Only for the assistant"])
            assert.equal(text.includes(t), false, t);
        assert.match(text, /`zalo_inbox` `brief`/, "every agent is told how to read a brief");
        assert.match(text, /forMsgId/);
        assert.equal(/`done`|open call/.test(text), false, "nothing about calls");
        const sales = inboxInstructions(resolveCaller({ credential: "legacy" }, routing), routing);
        assert.equal(sales.includes("Link every ticket."), false);
        assert.match(sales, /`zalo_inbox` `brief`/, "no switch per agent");
        const ai = inboxInstructions(resolveCaller({ credential: "apikey:0123456789ab" }, routing), routing);
        assert.equal(/`zalo_inbox` `brief`/.test(ai), false, "the assistant writes the briefs");
    });

    it("are cut at instructionsMax, naming what did not fit", () => {
        const long = "x".repeat(600);
        const g = checkGuidelines({
            items: [
                { id: "a", title: "First", text: long, scope: "all" },
                { id: "b", title: "Second", text: long, scope: "agents" },
            ],
            instructionsMax: 700,
        }).value;
        const text = guidelinesInstructions(g, agent("dev"));
        assert.ok(text.includes("## First"));
        assert.equal(text.includes("## Second"), false);
        assert.match(text, /Not shown here for length: "Second"/);
    });

    it("say nothing about guidelines on an account without them, or to the assistant", () => {
        const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents: AGENTS } }, log: () => {} });
        assert.equal(
            /GUIDELINES/.test(inboxInstructions(resolveCaller({ credential: "legacy" }, routing), routing)),
            false,
        );
        const withG = routingOf();
        const ai = inboxInstructions(resolveCaller({ credential: "apikey:0123456789ab" }, withG), withG);
        assert.equal(/GUIDELINES/.test(ai), false);
    });
});

/** A router runtime and `zalo_inbox` on one account's policy; `as(credential)` calls the tool as that caller. */
function setup({ extra = {}, briefProvider = null, briefWaitMs = 50, api = {} } = {}) {
    let routing = routingOf(extra);
    const runtime = createRouterRuntime({
        routingNow: () => routing,
        getApi: () => api,
        ids: () => ({ ownId: OWN_ID, send2meId: "9009" }),
        briefProvider,
        briefWaitMs,
    });
    const handlerFor = (credential) =>
        inboxHandler({
            callerOf: (consumer) => resolveCaller({ credential }, routing, consumer),
            routingNow: () => routing,
            presence: null,
            router: runtime,
        });
    const as = async (credential, args) => {
        const r = await handlerFor(credential)(args);
        return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
    };
    return {
        runtime,
        as,
        set: (patch) => {
            routing = routingOf(patch);
        },
    };
}
const DEV = "apikey:ba9876543210";
const SALES = "legacy";
const msg = (o) => ({ threadId: CUSTOMER, threadType: "dm", senderId: CUSTOMER, text: "hello", type: "text", ...o });

describe("zalo_inbox guidelines", () => {
    it("returns the conversation's, with its group and rev; without threadId the account's and the agent's", async () => {
        const { as, runtime } = setup();
        await runtime.onIncoming(msg({ msgId: "q1" }));
        await runtime.onIncoming(msg({ msgId: "q2", threadId: GROUP, threadType: "group", senderId: VIP }));
        const r = await as(DEV, { action: "guidelines", threadId: CUSTOMER, forMsgId: "q1" });
        assert.equal(r.group, "g-rest");
        assert.deepEqual(ids(r.guidelines), ["chat1", "rest", "dev1", "tone", "agents"]);
        assert.equal(r.guidelines[0].text, "Call her Ms. Example.");
        assert.match(r.rev, /^[0-9a-f]{12}$/);
        const none = await as(DEV, { action: "guidelines" });
        assert.deepEqual(ids(none.guidelines), ["dev1", "tone", "agents"]);
        assert.notEqual(none.rev, r.rev);
        const inGroup = await as(DEV, { action: "guidelines", threadId: GROUP, senderId: VIP, forMsgId: "q2" });
        assert.equal(inGroup.group, "g-vip", "a VIP writing in a group: the first matching group is the VIP's");
    });

    it("gives an unbound connection nothing", async () => {
        const { as } = setup();
        const r = await as("open", { action: "guidelines", threadId: CUSTOMER });
        assert.equal(r.bound, false);
        assert.deepEqual(r.guidelines, []);
    });

    it("refuses a conversation the rules keep the agent out of, and one outside the message it answers", async () => {
        const { as, runtime } = setup({ extra: { access: { groups: [], default: "reply" } } });
        const own = await as(DEV, { action: "guidelines", threadId: GROUP });
        assert.equal(own.error, undefined, "naming no message, a signed-in agent acts for the owner");
        assert.ok(
            own.guidelines.some((g) => g.id === "dev1"),
            "its own guidelines, for that conversation",
        );
        assert.equal(
            (await as(DEV, { action: "guidelines" })).error,
            undefined,
            "the account's and its own: no message",
        );
        await runtime.onIncoming(msg({ msgId: "g1" }));
        const r = await as(DEV, { action: "guidelines", threadId: GROUP, forMsgId: "g1" });
        assert.match(r.error, /OUTSIDE_SENDER_RULE/);
        assert.equal((await as(DEV, { action: "guidelines", threadId: CUSTOMER, forMsgId: "g1" })).error, undefined);
        const closed = setup({ extra: { access: { groups: [], default: "none" } } });
        await closed.runtime.onIncoming(msg({ msgId: "g2" }));
        assert.match(
            (await closed.as(DEV, { action: "guidelines", threadId: CUSTOMER, forMsgId: "g2" })).error,
            /CALLER_LEVEL/,
        );
    });
});

describe("route.guidelines on the messages an agent reads", () => {
    it("lists the ids in force for each caller where the message is, never the text", async () => {
        const { runtime } = setup();
        const routed = await runtime.onIncoming(msg({ msgId: "m1" }));
        assert.equal(routed.route.to, "dev");
        const routing = routingOf();
        const [forDev] = runtime.viewFilter([routed], resolveCaller({ credential: DEV }, routing));
        assert.deepEqual(forDev.route.guidelines, ["chat1", "rest", "dev1", "tone", "agents"]);
        assert.match(forDev.route.guidelinesRev, /^[0-9a-f]{12}$/);
        assert.equal(JSON.stringify(forDev).includes("Ms. Example"), false, "ids only");
        // Another agent viewing everything (a signed-in connection acts for the owner) gets its own list.
        const [forSales] = runtime.viewFilter([routed], resolveCaller({ credential: SALES }, routing), "all");
        assert.equal(forSales.forMe, false);
        assert.deepEqual(forSales.route.guidelines, ["chat1", "rest", "tone", "agents"], "not dev's own");
        assert.equal(routed.route.guidelines, undefined, "the buffered message itself is not changed");
    });

    it("is left out on an account without guidelines", async () => {
        const { runtime, set } = setup();
        set({ guidelines: null });
        const routed = await runtime.onIncoming(msg({ msgId: "m2" }));
        const [m] = runtime.viewFilter([routed], resolveCaller({ credential: DEV }, routingOf({ guidelines: null })));
        assert.equal(m.route.guidelines, undefined);
    });
});

describe("zalo_inbox brief", () => {
    it("needs no switch: any agent the rules let read the conversation reads its brief (briefAgents ignored)", async () => {
        const open = setup({ extra: { briefAgents: [] }, briefProvider: async () => ({ text: "b" }) });
        await open.runtime.onIncoming(msg({ msgId: "s1" }));
        const named = { action: "brief", threadId: CUSTOMER, forMsgId: "s1" };
        assert.equal((await open.as(SALES, named)).brief.text, "b", "an agent the message did not reach, by its rule");
        const own = await open.as(SALES, { action: "brief", threadId: CUSTOMER });
        assert.equal(own.brief?.text, "b", "naming no message, a signed-in agent acts for the owner");
        const closed = setup({
            extra: { briefAgents: ["dev"], access: { groups: [], default: "none" } },
            briefProvider: async () => ({ text: "b" }),
        });
        await closed.runtime.onIncoming(msg({ msgId: "s1" }));
        assert.match((await closed.as(DEV, named)).error, /CALLER_LEVEL/);
        assert.match((await open.as("open", { action: "brief", threadId: CUSTOMER })).error, /NOT_BOUND/);
        assert.match(
            (await open.as("apikey:0123456789ab", { action: "brief", threadId: CUSTOMER })).error,
            /NOT_FOR_ASSISTANT/,
        );
    });

    it("is OUTSIDE_SENDER_RULE for a conversation outside the message the agent answers", async () => {
        const { as, runtime } = setup({
            extra: { access: { groups: [], default: "reply" } },
            briefProvider: async () => ({ text: "b" }),
        });
        await runtime.onIncoming(msg({ msgId: "b0" }));
        assert.match(
            (await as(DEV, { action: "brief", threadId: GROUP, forMsgId: "b0" })).error,
            /OUTSIDE_SENDER_RULE/,
        );
        assert.equal((await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b0" })).brief.text, "b");
    });

    it("returns the provider's brief to an allowed agent that may read the conversation, and keeps it a while", async () => {
        const asked = [];
        const { as, runtime } = setup({
            briefProvider: async (req) => {
                asked.push(req);
                return { text: "She ordered twice; prefers mornings.", rev: "abc" };
            },
        });
        await runtime.onIncoming(msg({ msgId: "b1" }));
        const r = await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b1" });
        assert.equal(r.brief.text, "She ordered twice; prefers mornings.");
        assert.equal(r.brief.rev, "abc");
        assert.deepEqual(
            asked.map((q) => [q.threadId, q.agent]),
            [[CUSTOMER, "dev"]],
        );
        await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b1" });
        assert.equal(asked.length, 1, "the answer is kept: the provider is not asked again");
    });

    it("asks through a routing event, says pending, and returns the answer the serve action brings", async () => {
        const { as, runtime } = setup({ briefWaitMs: 20 });
        await runtime.onIncoming(msg({ msgId: "b2" }));
        const first = await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b2" });
        assert.equal(first.status, "pending");
        assert.match(first.requestId, /^[0-9a-f]{16}$/);
        const { events } = await runtime.serve({ action: "events" });
        const req = events.find((e) => e.kind === "briefRequest");
        assert.deepEqual([req.requestId, req.threadId, req.agent], [first.requestId, CUSTOMER, "dev"]);
        assert.equal("text" in req, false, "the event carries ids only");
        await assert.rejects(
            runtime.serve({ action: "brief", requestId: first.requestId, threadId: "5999", text: "x" }),
            /request's conversation/,
        );
        assert.deepEqual(await runtime.serve({ action: "brief", requestId: first.requestId, code: "NO_BRIEF" }), {
            taken: true,
        });
        const again = await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b2" });
        assert.deepEqual([again.brief, again.code], [null, "NO_BRIEF"]);
        assert.deepEqual(await runtime.serve({ action: "brief", requestId: first.requestId, text: "late" }), {
            taken: false,
            code: "REQUEST_GONE",
        });
    });

    it("refuses a brief larger than the APIs carry", async () => {
        const { as, runtime } = setup({
            briefProvider: async () => ({ text: "ă".repeat(30_000) }),
        });
        await runtime.onIncoming(msg({ msgId: "b3" }));
        const r = await as(DEV, { action: "brief", threadId: CUSTOMER, forMsgId: "b3" });
        assert.deepEqual([r.brief, r.code], [null, "TOO_LARGE"]);
    });
});
