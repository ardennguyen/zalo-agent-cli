/**
 * Two accounts of one owner in one conversation (owner, 2026-12-07): a message an AI sent through one of his accounts
 * (an agent, his Companion, a rule's reply there) is never his call on the other, opens no call there and wakes no
 * agent, both ways, with routing on or off; what he types himself stays his. Also: a reply quoting a message the routes
 * gave an agent is no call to it, and `zalo_inbox` `origin` tells another program exactly what this engine sent.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    AI_MARK,
    aiFromOwnerAccount,
    checkRouting,
    createRoutingMemory,
    decide,
} from "../../src/core/message-router.js";
import { checkAgents } from "../../src/core/routing-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { createSentByStore, resolveRouting } from "../../src/mcp/agents.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";
import { createAgentSends, createEngineIds, ownMessageOrigin } from "../../src/mcp/self-messages.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const T0 = Date.parse("2026-12-07T06:13:00Z");
// Account A (the owner's main) and account B (the one his Companion runs as). Zalo gives one person a different id per
// viewer: B as A sees it, A as B sees it.
const A_ID = "1101";
const B_ID = "1202";
const B_SEEN_BY_A = "2201";
const A_SEEN_BY_B = "2102";
const THIRD_SEEN_BY_A = "3301";
const GROUP = "g42";
const ACCESS = { groups: [{ id: "me", who: "owner", level: "full" }], default: "read" };

const AGENTS_A = [
    { slug: "ai", name: "Main AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210", mark: "Dev>" },
];
const AGENTS_B = [
    { slug: "ai", name: "Second AI", credential: "apikey:0123456789cd", kind: "companion" },
    { slug: "pm", name: "PM", credential: "apikey:dc9876543210" },
];
const routingFor = (otherAccount, patch = {}) => ({
    enabled: true,
    owners: [otherAccount],
    routes: [{ id: "pm", target: "pm", match: { trigger: { word: "#pm", who: "anyone" } } }],
    default: { target: "ai" },
    access: ACCESS,
    ...patch,
});

function account({ ownId, agents, routing }) {
    const runtime = createRouterRuntime({
        routingNow: () => resolveRouting({ policy: { routing: { ...routing, agents } } }),
        getApi: () => ({
            sendMessage: async () => ({ message: { msgId: "s1", cliMsgId: "x1" } }),
            getLabels: async () => ({ labelData: [] }),
        }),
        ids: () => ({ ownId, send2meId: null }),
        presenceOf: () => ({ state: "listening" }),
        now: () => T0,
        lang: "en",
    });
    return runtime;
}

const inGroup = (o) => ({ threadId: GROUP, threadType: "group", type: "text", ...o });

describe("an AI's message through the owner's other account", () => {
    it("is no call on the other account, either way; what he types himself is his call", async () => {
        const a = account({ ownId: A_ID, agents: AGENTS_A, routing: routingFor(B_SEEN_BY_A) });
        const b = account({ ownId: B_ID, agents: AGENTS_B, routing: routingFor(A_SEEN_BY_B) });

        // A third person asks in the group; on A it goes to A's Companion by the default route.
        const asked = await a.onIncoming(inGroup({ msgId: "m1", senderId: THIRD_SEEN_BY_A, text: "can someone help" }));
        assert.equal(asked.route.to, "ai");

        // B's routed agent answers, quoting the third person, through B: A sees it from the owner's other account.
        const fromB = inGroup({
            msgId: "m2",
            cliMsgId: "c2",
            senderId: B_SEEN_BY_A,
            text: "🤖 PM: here is the summary",
            replyTo: { msgId: "m1", senderId: THIRD_SEEN_BY_A },
        });
        const onA = await a.onIncoming(fromB);
        assert.deepEqual([onA.route.to, onA.route.by], ["nobody", "ai"], "never the owner calling, never a reply call");
        assert.equal(onA.calls, undefined, "no call opened on A");
        assert.equal(a.calls.list().length, 0);

        // The other way: A's Companion answers in the group; B sees it from the owner's other account.
        const fromA = inGroup({
            msgId: "m3",
            senderId: A_SEEN_BY_B,
            text: "🤖 Main AI: noted",
            replyTo: { msgId: "m2" },
        });
        const onB = await b.onIncoming(fromA);
        assert.deepEqual([onB.route.to, onB.route.by], ["nobody", "ai"]);
        assert.equal(onB.calls, undefined, "no call opened on B: the two accounts never answer each other");

        // Even when the AI's text names a trigger, it calls nobody.
        const tagged = await b.onIncoming(
            inGroup({ msgId: "m4", senderId: A_SEEN_BY_B, text: "🤖 Main AI: #pm take it" }),
        );
        assert.equal(tagged.route.to, "nobody");

        // The owner typing on his other account is still the owner, with his rights.
        const typed = await b.onIncoming(inGroup({ msgId: "m5", senderId: A_SEEN_BY_B, text: "#pm take this one" }));
        assert.deepEqual([typed.route.to, typed.calls.pm.owner, typed.calls.pm.level], ["pm", true, "full"]);
        const typedA = await a.onIncoming(inGroup({ msgId: "m6", senderId: B_SEEN_BY_A, text: "what do you think" }));
        assert.deepEqual([typedA.route.to, typedA.calls.ai.owner], ["ai", true]);
    });

    it("opens no Companion call with routing off either", async () => {
        const b = account({ ownId: B_ID, agents: AGENTS_B, routing: routingFor(A_SEEN_BY_B, { enabled: false }) });
        const ai = await b.onIncoming(inGroup({ msgId: "m1", senderId: A_SEEN_BY_B, text: "🤖 Main AI: hi" }));
        assert.equal(ai.calls, undefined);
        assert.equal(b.calls.list().length, 0);
        const typed = await b.onIncoming(inGroup({ msgId: "m2", senderId: A_SEEN_BY_B, text: "hi" }));
        assert.deepEqual([typed.calls.ai.owner, typed.calls.ai.level], [true, "full"]);
    });

    it("knows the marks SAGENT sends (routing.aiMarks) and the account's own agents' marks", () => {
        const agents = checkAgents(AGENTS_A).value;
        const plain = checkRouting(routingFor(B_SEEN_BY_A)).value;
        const marked = checkRouting(routingFor(B_SEEN_BY_A, { aiMarks: ["[Shop bot]"] })).value;
        const base = { agents, presenceOf: () => ({ state: "listening" }), now: T0 };
        const custom = inGroup({ senderId: B_SEEN_BY_A, text: "[Shop bot] your order shipped" });
        assert.equal(decide(custom, { ...base, cfg: plain }).owner, true, "an unknown mark: the owner's");
        assert.deepEqual(
            [decide(custom, { ...base, cfg: marked }).to, decide(custom, { ...base, cfg: marked }).owner],
            ["nobody", false],
        );
        // This account's own agent's mark ("Dev>"), given by the runtime.
        const devMark = inGroup({ senderId: B_SEEN_BY_A, text: "Dev> done" });
        assert.equal(decide(devMark, { ...base, cfg: plain, agentMarks: ["Dev>"] }).by, "ai");
        assert.equal(aiFromOwnerAccount(devMark, { cfg: plain, agentMarks: [] }), false);
        // Only the owner's accounts: a customer's message with the mark is routed as before.
        const customer = inGroup({ senderId: THIRD_SEEN_BY_A, text: `${AI_MARK} Bot: hello` });
        assert.equal(decide(customer, { ...base, cfg: plain }).to, "ai");
        // The account's own messages are told apart by where they came from, never by a mark.
        assert.equal(aiFromOwnerAccount({ ...devMark, isSelf: true, text: "🤖 x" }, { cfg: plain }), false);
    });

    it("routing.aiMarks is a checked, live policy key", () => {
        assert.deepEqual(checkRouting({ aiMarks: [" [AI] ", "[AI]", "🤖 Shop:"] }).value.aiMarks, ["[AI]", "🤖 Shop:"]);
        assert.match(checkRouting({ aiMarks: "x" }).error, /aiMarks/);
        assert.match(checkRouting({ aiMarks: ["a\nb"] }).error, /aiMarks\[0\]/);
        assert.match(checkRouting({ aiMarks: ["x".repeat(41)] }).error, /aiMarks\[0\]/);
        assert.deepEqual(validatePolicy({ routing: { aiMarks: ["[AI]"] } }).errors, []);
        const r = resolveRouting({
            policy: { routing: { ...routingFor(A_SEEN_BY_B), agents: [], aiMarks: ["[AI]"] } },
        });
        assert.deepEqual(r.cfg.aiMarks, ["[AI]"], "the marks reach the router");
    });
});

describe("a reply quoting a routed message", () => {
    it("calls the agent only when the quoted message called it", async () => {
        const a = account({ ownId: A_ID, agents: AGENTS_A, routing: routingFor(B_SEEN_BY_A) });
        await a.onIncoming(inGroup({ msgId: "q1", senderId: THIRD_SEEN_BY_A, text: "hello all" }));
        await a.onIncoming(inGroup({ msgId: "q2", senderId: THIRD_SEEN_BY_A, text: "#pm the report" }));
        // Someone else quoting a message the default route gave the Companion: routed as any message (here the
        // default again), not a reply call.
        const r1 = await a.onIncoming(
            inGroup({ msgId: "q3", senderId: "4401", text: "agreed", replyTo: { msgId: "q1" } }),
        );
        assert.equal(r1.route.by, "default");
        // Quoting the message that called PM (its trigger) is a reply call to it.
        const r2 = await a.onIncoming(
            inGroup({ msgId: "q4", senderId: "4401", text: "me too", replyTo: { msgId: "q2" } }),
        );
        assert.deepEqual([r2.route.to, r2.route.by], ["pm", "reply"]);
        // The owner answering on his phone by quoting the customer: his own words, nobody's call.
        const own = inGroup({ msgId: "q5", senderId: A_ID, isSelf: true, text: "sure", replyTo: { msgId: "q1" } });
        assert.equal(await a.onIncoming(own, { own: true }), null);
    });

    it("a message remembered before (no `by`) still counts as before", () => {
        const memory = createRoutingMemory({ now: () => T0 });
        memory.noteMessage("old", "dev");
        memory.noteMessage("ruled", "dev", undefined, "rule");
        assert.equal(memory.routedMessage("old").by, undefined);
        assert.equal(memory.routedMessage("ruled").by, "rule");
        const agents = checkAgents(AGENTS_A).value;
        const cfg = checkRouting(routingFor(B_SEEN_BY_A)).value;
        const ctx = { cfg, agents, state: memory, presenceOf: () => ({ state: "listening" }), now: T0 };
        assert.equal(decide(inGroup({ senderId: "4401", text: "ok", replyTo: { msgId: "old" } }), ctx).by, "reply");
        assert.equal(decide(inGroup({ senderId: "4401", text: "ok", replyTo: { msgId: "ruled" } }), ctx).by, "default");
    });
});

describe("zalo_inbox origin", () => {
    const AGENT = checkAgents(AGENTS_B).value[1];
    function handler({ agent = AGENT, deps }) {
        return inboxHandler({
            callerOf: () => ({ agent, sub: null, credential: "apikey:dc9876543210" }),
            routingNow: () => resolveRouting({ policy: { routing: { ...routingFor(A_SEEN_BY_B), agents: AGENTS_B } } }),
            presence: null,
            sentHere: async (id) => (await ownMessageOrigin({ msgId: id, cliMsgId: id }, deps)) === "engine",
        });
    }
    const body = (r) => JSON.parse(r.content[0].text);

    it("says which messages this engine sent, after the sends in flight", async () => {
        const sentBy = createSentByStore(null, { now: () => T0 });
        sentBy.record(["m10", "c10"], { agent: AGENT, sub: null, credential: "apikey:dc9876543210" }, GROUP);
        const engineIds = createEngineIds({ now: () => T0 });
        engineIds.note("c11"); // a router notice's client id
        const agentSends = createAgentSends({ now: () => T0 });
        let finish;
        const inFlight = agentSends.track(
            () =>
                new Promise((resolve) => {
                    finish = () =>
                        resolve({
                            content: [{ type: "text", text: JSON.stringify({ msgId: "m12", cliMsgId: "c12" }) }],
                        });
                }),
        );
        const call = handler({ deps: { sentBy, engineIds, agentSends } })({
            action: "origin",
            msgIds: ["c10", "c11", "c12", "typed"],
        });
        finish(); // the send's reply comes after the question
        await inFlight;
        const r = body(await call);
        assert.deepEqual(
            r.messages.map((m) => [m.msgId, m.byEngine]),
            [
                ["c10", true],
                ["c11", true],
                ["c12", true],
                ["typed", false],
            ],
        );
    });

    it("answers a connection bound to no agent too, names no agent, and needs ids", async () => {
        const sentBy = createSentByStore(null, { now: () => T0 });
        sentBy.record(["m20"], { agent: AGENT, sub: null, credential: "apikey:dc9876543210" }, GROUP);
        const r = body(await handler({ agent: null, deps: { sentBy } })({ action: "origin", msgIds: ["m20"] }));
        assert.deepEqual(r.messages, [{ msgId: "m20", byEngine: true }]);
        const none = await handler({ deps: { sentBy } })({ action: "origin" });
        assert.equal(none.isError, true);
        assert.match(none.content[0].text, /msgIds/);
    });
});
