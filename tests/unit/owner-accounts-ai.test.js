/**
 * Two accounts of one owner in one conversation (owner, 2026-12-07): a message an AI sent through one of his accounts
 * (an agent, his Companion, a rule's reply there) is never his call on the other, opens no call there and wakes no
 * agent, both ways, with routing on or off; what he types himself stays his. Also: a reply quoting a message the routes
 * gave an agent is no call to it, and `zalo_inbox` `origin` tells another program exactly what this engine sent.
 *
 * Service-wide (owner, 2026-12-07): every account of the fleet reports its AI sends (routing event `aiSent`, ids only)
 * and every other account learns them (`/routing` `aiSent`), so an AI's message, marked or not, is never an owner's
 * call on any account, whoever owns the two; and between any two accounts, an AI answers another account's AI once,
 * then nothing more until a person writes.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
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
import { createAiSends } from "../../src/mcp/ai-sends.js";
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
        const a = account({
            ownId: A_ID,
            agents: AGENTS_A,
            routing: routingFor(B_SEEN_BY_A, { callNames: { ai: ["Main AI"] } }),
        });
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
        assert.equal(onA.calls, undefined, "it reaches no responder on A");
        // Its sender's rule is never the owner's: answering it reaches nothing outside the group.
        const devA = { credential: "apikey:ba9876543210", agent: { slug: "dev" } };
        assert.equal(a.access(devA, "5999", "read", { forMsgId: "m2" }).code, "OUTSIDE_SENDER_RULE");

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

        // The owner typing on his other account is still the owner, with his rights; in a group his typed call names the
        // account first, as anyone's does (owner, 2026-12-22).
        const typed = await b.onIncoming(
            inGroup({ msgId: "m5", senderId: A_SEEN_BY_B, text: "@Second #pm take this one" }),
            { mentions: [{ uid: B_ID, pos: 0, len: 7 }], bareText: "#pm take this one" },
        );
        assert.deepEqual([typed.route.to, typed.calls.pm.owner, typed.calls.pm.level], ["pm", true, "full"]);
        const typedA = await a.onIncoming(
            inGroup({ msgId: "m6", senderId: B_SEEN_BY_A, text: "@Main Main AI, what do you think" }),
            { mentions: [{ uid: A_ID, pos: 0, len: 5 }], bareText: "Main AI, what do you think" },
        );
        assert.deepEqual([typedA.route.to, typedA.calls.ai.owner], ["ai", true]);
        // Without the mention, his "#pm" from another of his accounts is him talking to people.
        const bare = await b.onIncoming(inGroup({ msgId: "m5b", senderId: A_SEEN_BY_B, text: "#pm take this one" }));
        assert.deepEqual([bare.route.to, bare.route.by], ["nobody", "own"]);
        // What he says to people in the group, calling nobody, reaches no responder (owner, 2026-12-13).
        const talk = await a.onIncoming(inGroup({ msgId: "m7", senderId: B_SEEN_BY_A, text: "what do you think" }));
        assert.deepEqual([talk.route.to, talk.route.by, talk.calls], ["nobody", "own", undefined]);
    });

    it("reaches no Companion with routing off either", async () => {
        const b = account({
            ownId: B_ID,
            agents: AGENTS_B,
            routing: routingFor(A_SEEN_BY_B, { enabled: false, callNames: { ai: ["Second AI"] } }),
        });
        const ai = await b.onIncoming(inGroup({ msgId: "m1", senderId: A_SEEN_BY_B, text: "🤖 Main AI: hi" }));
        assert.equal(ai.calls, undefined);
        const typed = await b.onIncoming(inGroup({ msgId: "m2", senderId: A_SEEN_BY_B, text: "@B Second AI, hi" }), {
            mentions: [{ uid: B_ID, pos: 0, len: 2 }],
            bareText: "Second AI, hi",
        });
        assert.deepEqual([typed.calls.ai.owner, typed.calls.ai.level, typed.calls.ai.by], [true, "full", "trigger"]);
        const talk = await b.onIncoming(inGroup({ msgId: "m3", senderId: A_SEEN_BY_B, text: "hi" }));
        assert.deepEqual([talk.elsewhere, talk.calls], [true, undefined], "his words to people: not for the Companion");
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
        // Account B, whose agent PM the `#pm` route names.
        const a = account({ ownId: B_ID, agents: AGENTS_B, routing: routingFor(A_SEEN_BY_B) });
        await a.onIncoming(inGroup({ msgId: "q1", senderId: THIRD_SEEN_BY_A, text: "hello all" }));
        await a.onIncoming(inGroup({ msgId: "q2", senderId: THIRD_SEEN_BY_A, text: "@Second #pm the report" }), {
            mentions: [{ uid: B_ID, pos: 0, len: 7 }],
            bareText: "#pm the report",
        });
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
        const own = inGroup({ msgId: "q5", senderId: B_ID, isSelf: true, text: "sure", replyTo: { msgId: "q1" } });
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

describe("AI messages across the service's accounts (exact, by the ids each engine reports)", () => {
    // Accounts C (tenant 1) and D (tenant 2) of two different owners, both in one group with a customer; and the owner
    // of tenant 1 with a second account E. Ids as each account sees the others.
    const C_ID = "4101";
    const D_ID = "4202";
    const E_ID = "4303";
    const C_SEEN_BY_D = "5101";
    const D_SEEN_BY_C = "5202";
    const C_SEEN_BY_E = "5301";
    const E_SEEN_BY_C = "5302";
    const CUSTOMER_SEEN_BY_D = "5401";
    const SHOP = "g77";
    const OPEN = { groups: [{ id: "me", who: "owner", level: "full" }], default: "reply" };
    const companion = (id) => [{ slug: "ai", name: `AI ${id}`, credential: `apikey:${id}abcdef01`, kind: "companion" }];

    /** One account of the fleet; `fleet` relays each AI send's event to every other account, as the controller does. */
    function fleetAccount(fleet, { ownId, owners = [], enabled = true, settleMs = 300, callNames = undefined }) {
        const aiSends = createAiSends();
        const runtime = createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: {
                            enabled,
                            owners,
                            default: { target: "ai" },
                            access: OPEN,
                            agents: companion(ownId),
                            ...(callNames ? { callNames } : {}),
                        },
                    },
                }),
            getApi: () => ({ sendMessage: async () => ({ message: { msgId: `n${ownId}` } }) }),
            ids: () => ({ ownId, send2meId: null }),
            presenceOf: () => ({ state: "listening" }),
            now: () => T0,
            lang: "en",
            aiSends,
            aiSettleMs: settleMs,
        });
        const acct = {
            ownId,
            runtime,
            /** This account's AI answers in a conversation: its send is reported and relayed (ids only). */
            async aiSends(msgId, threadId = SHOP) {
                runtime.noteAiSent([msgId], threadId);
                const { events } = await runtime.serve({ action: "events" });
                const e = events.filter((x) => x.kind === "aiSent").at(-1);
                assert.deepEqual(e.msgIds, [msgId], "reported as a routing event, ids only");
                assert.equal(e.text, undefined);
                await fleet.relay(ownId, e.msgIds);
            },
        };
        fleet.accounts.push(acct);
        return acct;
    }
    const newFleet = () => {
        const fleet = {
            accounts: [],
            async relay(from, msgIds) {
                for (const a of fleet.accounts)
                    if (a.ownId !== from) await a.runtime.serve({ action: "aiSent", msgIds });
            },
        };
        return fleet;
    };
    const shop = (o) => ({ threadId: SHOP, threadType: "group", type: "text", ...o });

    it("two businesses' assistants in one group: never an owner, one AI reply at most, then silence until a person writes", async () => {
        for (const enabled of [true, false]) {
            const fleet = newFleet();
            const c = fleetAccount(fleet, { ownId: C_ID, enabled });
            const d = fleetAccount(fleet, { ownId: D_ID, enabled });

            // The customer asks; D's assistant answers (unmarked: an exact signal needs no mark).
            const asked = await d.runtime.onIncoming(
                shop({ msgId: "h1", senderId: CUSTOMER_SEEN_BY_D, text: "price?" }),
            );
            assert.ok(asked.calls?.ai, "a person's message calls D's assistant");
            await d.aiSends("d1");

            // C sees D's AI answer: an AI's, not a person's; C's assistant may answer it once, never as an owner.
            const onC = await c.runtime.onIncoming(shop({ msgId: "d1", senderId: D_SEEN_BY_C, text: "it is 10" }));
            assert.deepEqual(onC.ai, { by: "service" });
            assert.ok(onC.calls?.ai, "the one AI reply");
            assert.deepEqual(
                [onC.calls.ai.owner, onC.calls.ai.level],
                [false, "reply"],
                "a stranger's rights, never an owner's",
            );
            await c.aiSends("c1");

            // D sees C's AI answer: D's AI has answered a person, not an AI, so far: its one AI reply.
            const onD = await d.runtime.onIncoming(shop({ msgId: "c1", senderId: C_SEEN_BY_D, text: "9 here" }));
            assert.deepEqual([onD.ai?.by, Boolean(onD.calls?.ai)], ["service", true]);
            await d.aiSends("d2");

            // From here on both stay silent: an AI answering an AI that was answered already calls nobody, both ways.
            const again = await c.runtime.onIncoming(shop({ msgId: "d2", senderId: D_SEEN_BY_C, text: "8 then" }));
            assert.deepEqual([again.ai, again.calls], [{ by: "service", loop: true }, undefined]);
            if (enabled) assert.deepEqual([again.route.to, again.route.by], ["nobody", "aiLoop"]);
            await c.aiSends("c2"); // a rule of C answered anyway (no call): D still stays silent
            const back = await d.runtime.onIncoming(shop({ msgId: "c2", senderId: C_SEEN_BY_D, text: "7" }));
            assert.deepEqual([back.ai?.loop, back.calls], [true, undefined]);

            // A person writes in the group on D: the chain is reset, and D's assistant may answer C's AI once more.
            const person = await d.runtime.onIncoming(
                shop({ msgId: "h2", senderId: CUSTOMER_SEEN_BY_D, text: "ok both" }),
            );
            assert.equal(person.ai, undefined);
            await c.aiSends("c3");
            const fresh = await d.runtime.onIncoming(shop({ msgId: "c3", senderId: C_SEEN_BY_D, text: "thanks" }));
            assert.deepEqual([fresh.ai, Boolean(fresh.calls?.ai)], [{ by: "service" }, true]);
            assert.equal(fresh.calls.ai.owner, false, `never the owner's, routing ${enabled ? "on" : "off"}`);
        }
    });

    it("the owner's two accounts, unmarked AI messages: nobody either way; what he types is still his", async () => {
        const fleet = newFleet();
        const c = fleetAccount(fleet, { ownId: C_ID, owners: [E_SEEN_BY_C] });
        const e = fleetAccount(fleet, { ownId: E_ID, owners: [C_SEEN_BY_E], callNames: { ai: ["AI"] } });
        await e.aiSends("e1");
        const onC = await c.runtime.onIncoming(shop({ msgId: "e1", senderId: E_SEEN_BY_C, text: "the summary" }));
        assert.deepEqual([onC.route.to, onC.route.by, onC.calls], ["nobody", "ai", undefined]);
        await c.aiSends("c1");
        const onE = await e.runtime.onIncoming(shop({ msgId: "c1", senderId: C_SEEN_BY_E, text: "noted" }));
        assert.deepEqual([onE.route.to, onE.route.by, onE.calls], ["nobody", "ai", undefined]);
        // He types on C (no report: a person's send): E waits a moment for a report, none comes, it is his call.
        const typed = await e.runtime.onIncoming(
            shop({ msgId: "t1", senderId: C_SEEN_BY_E, text: "@E @ai what next" }),
            { mentions: [{ uid: E_ID, pos: 0, len: 2 }], bareText: "@ai what next" },
        );
        assert.deepEqual([typed.ai, typed.calls.ai.owner, typed.calls.ai.level], [undefined, true, "full"]);
    });

    it("a message that arrives before the report of its send waits for it", async () => {
        const fleet = newFleet();
        const c = fleetAccount(fleet, { ownId: C_ID, settleMs: 2000 });
        const d = fleetAccount(fleet, { ownId: D_ID, settleMs: 2000 });
        await c.aiSends("c1"); // C becomes known on D as an account whose AI writes
        await d.runtime.onIncoming(shop({ msgId: "c1", senderId: C_SEEN_BY_D, text: "hello" }));
        // C's AI writes again; its message reaches D before the report does.
        const pending = d.runtime.onIncoming(shop({ msgId: "c2", senderId: C_SEEN_BY_D, text: "anyone?" }));
        await new Promise((r) => setTimeout(r, 50));
        await c.aiSends("c2");
        const r = await pending;
        assert.equal(r.ai?.by, "service", "the late report still decides");
        assert.equal(r.calls, undefined, "and D's AI answered one already: silence");
    });

    it("a report that comes after the decision takes back the owner's rights its message was given", async () => {
        const fleet = newFleet();
        const c = fleetAccount(fleet, { ownId: C_ID, owners: [E_SEEN_BY_C], settleMs: 0, callNames: { ai: ["AI"] } });
        fleetAccount(fleet, { ownId: E_ID, owners: [C_SEEN_BY_E] });
        const early = await c.runtime.onIncoming(shop({ msgId: "e9", senderId: E_SEEN_BY_C, text: "@C @ai done" }), {
            mentions: [{ uid: C_ID, pos: 0, len: 2 }],
            bareText: "@ai done",
        });
        assert.equal(early.calls.ai.owner, true, "taken for the owner while nothing said otherwise");
        const ai = { credential: "apikey:0123456789ab", agent: { slug: "ai" } };
        assert.equal(c.runtime.access(ai, "5999", "full", { forMsgId: "e9" }).ok, true, "the owner's, before");
        await fleet.relay(E_ID, ["e9"]);
        assert.equal(
            c.runtime.access(ai, "5999", "read", { forMsgId: "e9" }).code,
            "OUTSIDE_SENDER_RULE",
            "never the owner's once the send is known to be an AI's",
        );
    });

    it("a person typing on another account of the service counts as that person", async () => {
        const fleet = newFleet();
        const c = fleetAccount(fleet, { ownId: C_ID });
        const d = fleetAccount(fleet, { ownId: D_ID });
        await c.aiSends("c1");
        await d.runtime.onIncoming(shop({ msgId: "c1", senderId: C_SEEN_BY_D, text: "hi" }));
        // A person types on C (no report), even starting with the robot: after the wait it is that person's message.
        const typed = await d.runtime.onIncoming(shop({ msgId: "t1", senderId: C_SEEN_BY_D, text: "🤖 is my icon" }));
        assert.deepEqual([typed.ai, typed.calls.ai.owner, typed.calls.ai.level], [undefined, false, "reply"]);
    });

    it("createAiSends: ids only, bounded, and a waiter wakes on the report", async () => {
        const s = createAiSends({ max: 3 });
        assert.deepEqual(s.learn(["1", "2", "", null, "x".repeat(65)]), ["1", "2"]);
        assert.deepEqual(s.learn(["2", "3", "4"]), ["3", "4"]);
        assert.equal(s.has(["1"]), false, "the oldest went first");
        assert.equal(s.has(["4"]), true);
        const w = s.wait(["9"], 5000);
        s.learn(["9"]);
        assert.equal(await w, true);
        assert.equal(await s.wait(["10"], 10), false);
    });
});

describe("the owner found by his phone number stays the owner", () => {
    const ACC = "6101";
    const OWNER = "6202";
    const PHONE = "0901234567";
    const agents = [{ slug: "ai", name: "Main AI", credential: "apikey:6101abcdef01", kind: "companion" }];

    /** A runtime whose owner is known only by his phone; `answers` are the lookups' answers in turn. */
    function byPhone(answers, { enabled = true, accountDir = null } = {}) {
        let clock = T0;
        let asked = 0;
        const runtime = createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: { enabled, ownerPhones: [PHONE], default: { target: "ai" }, access: ACCESS, agents },
                    },
                }),
            getApi: () => ({
                findUser: async () => {
                    const a = answers[Math.min(asked, answers.length - 1)];
                    asked += 1;
                    if (typeof a === "function") return a();
                    if (a instanceof Error) throw a;
                    return a;
                },
            }),
            ids: () => ({ ownId: ACC, send2meId: null }),
            presenceOf: () => ({ state: "listening" }),
            now: () => clock,
            lang: "en",
            accountDir,
        });
        return { runtime, later: (ms) => (clock += ms), asked: () => asked };
    }
    const dm = (msgId) => ({ msgId, threadId: OWNER, threadType: "dm", type: "text", senderId: OWNER, text: "hi" });

    it("his first message after a start waits for the lookup: his own DM is his, with routing on or off", async () => {
        for (const enabled of [true, false]) {
            const slow = () => new Promise((r) => setTimeout(() => r({ uid: OWNER }), 50));
            const { runtime } = byPhone([slow], { enabled });
            const first = await runtime.onIncoming(dm("m1"));
            assert.deepEqual([first.calls.ai.owner, first.calls.ai.level], [true, "full"], `routing ${enabled}`);
        }
    });

    it("a restart keeps the id found before: a lookup failing at start leaves him the owner", async () => {
        mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
        const accountDir = mkdtempSync(join(SANDBOX_CONFIG_DIR, "owners-"));
        const first = byPhone([{ uid: OWNER }], { accountDir });
        assert.equal((await first.runtime.onIncoming(dm("m1"))).calls.ai.owner, true);
        first.runtime.flush();
        const again = byPhone([new Error("network down")], { accountDir });
        const r = await again.runtime.onIncoming(dm("m2"));
        assert.deepEqual([r.calls.ai.owner, r.calls.ai.level], [true, "full"]);
    });

    it("a re-lookup that fails, or finds no id, keeps him the owner; the next one is tried in 10 minutes", async () => {
        for (const bad of [new Error("rate limited"), {}, null]) {
            const { runtime, later, asked } = byPhone([{ uid: OWNER }, bad, { uid: OWNER }]);
            assert.equal((await runtime.onIncoming(dm("m1"))).calls.ai.owner, true);
            later(6 * 3600_000 + 1000); // the 6-hourly re-lookup is due, and fails
            const during = await runtime.onIncoming(dm("m2"));
            await new Promise((r) => setTimeout(r, 10));
            const after = await runtime.onIncoming(dm("m3"));
            assert.equal(asked(), 2, "looked up again once");
            assert.deepEqual([during.calls.ai.owner, after.calls.ai.owner], [true, true], `after ${String(bad)}`);
            assert.equal(after.calls.ai.level, "full");
            later(600_000);
            await runtime.onIncoming(dm("m4"));
            assert.equal(asked(), 3, "tried again in 10 minutes, not 6 hours");
        }
    });
});

describe("one answer per call among the owner's accounts in a group (routing.peers, owner 2026-12-07)", () => {
    // Both of his accounts have a Companion by the short name `ai` that answers "@AI". A is his main account (first).
    const PHONE_A = "0901110001";
    const PHONE_B = "0901110002";
    const PERSON_SEEN_BY_A = "4401"; // his own phone, not an account of the service
    const PERSON_SEEN_BY_B = "4402";
    const both = [{ slug: "ai", name: "Main AI", credential: "apikey:0123456789ab", kind: "companion" }];
    const names = ["@ai", "#ai", "@AI"];

    function peerAccount({ ownId, otherPhone, otherId, person, rank, otherRank, enabled = true, members }) {
        return createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: {
                            enabled,
                            owners: [person],
                            ownerPhones: [otherPhone],
                            default: { target: enabled ? "human" : "ai" },
                            access: ACCESS,
                            callNames: { ai: ["@AI"] },
                            peers: { rank, accounts: [{ phone: otherPhone, rank: otherRank, names }] },
                            agents: both,
                        },
                    },
                }),
            getApi: () => ({
                findUser: async (p) => (p === otherPhone ? { uid: otherId } : null),
                getGroupInfo: async () => ({
                    gridInfoMap: { [GROUP]: { memVerList: members.map((m) => `${m}_0`), totalMember: members.length } },
                }),
                getLabels: async () => ({ labelData: [] }),
            }),
            ids: () => ({ ownId, send2meId: null }),
            presenceOf: () => ({ state: "listening" }),
            now: () => T0,
            lang: "en",
        });
    }
    const pair = ({ enabled = true, inGroup = true } = {}) => ({
        a: peerAccount({
            ownId: A_ID,
            otherPhone: PHONE_B,
            otherId: B_SEEN_BY_A,
            person: PERSON_SEEN_BY_A,
            rank: 0,
            otherRank: 1,
            enabled,
            members: [A_ID, PERSON_SEEN_BY_A, ...(inGroup ? [B_SEEN_BY_A] : [])],
        }),
        b: peerAccount({
            ownId: B_ID,
            otherPhone: PHONE_A,
            otherId: A_SEEN_BY_B,
            person: PERSON_SEEN_BY_B,
            rank: 1,
            otherRank: 0,
            enabled,
            members: [B_ID, PERSON_SEEN_BY_B, A_SEEN_BY_B],
        }),
    });
    const at = (o) => ({ threadId: GROUP, threadType: "group", type: "text", ...o });

    it("typed on one of his accounts: that account answers, the other observes, either way", async () => {
        for (const [from, to] of [
            ["a", "b"],
            ["b", "a"],
        ]) {
            const { a, b } = pair();
            const acc = { a, b };
            const ownId = from === "a" ? A_ID : B_ID;
            const seen = from === "a" ? A_SEEN_BY_B : B_SEEN_BY_A;
            const sent = await acc[from].onIncoming(
                at({ msgId: `o-${from}`, senderId: ownId, isSelf: true, text: "@AI hello" }),
                {
                    own: true,
                },
            );
            assert.deepEqual([sent.route.to, sent.route.by], ["ai", "trigger"], `${from} answers its own`);
            const other = await acc[to].onIncoming(at({ msgId: `o-${from}`, senderId: seen, text: "@AI hello" }));
            // Not mentioned, the other account takes no typed call from his account (owner, 2026-12-22).
            assert.deepEqual([other.route.to, other.route.by], ["nobody", "own"], `${to} observes`);
            assert.equal(other.calls, undefined);
        }
    });

    it("'@AI' from his phone calls no account until he tags one; the tagged one answers (owner, 2026-12-22)", async () => {
        const { a, b } = pair();
        const onA = await a.onIncoming(at({ msgId: "p1", senderId: PERSON_SEEN_BY_A, text: "@AI xem giúp" }));
        const onB = await b.onIncoming(at({ msgId: "p1", senderId: PERSON_SEEN_BY_B, text: "@AI xem giúp" }));
        assert.deepEqual([onA.route.to, onA.route.by], ["nobody", "own"]);
        assert.deepEqual([onB.route.to, onB.route.by], ["nobody", "own"]);
        const text = "@Main @AI xem giúp";
        const tA = await a.onIncoming(at({ msgId: "p1b", senderId: PERSON_SEEN_BY_A, text }), {
            mentions: [{ uid: A_ID, pos: 0, len: 5 }],
            bareText: "@AI xem giúp",
        });
        const tB = await b.onIncoming(at({ msgId: "p1b", senderId: PERSON_SEEN_BY_B, text }), {
            mentions: [{ uid: A_SEEN_BY_B, pos: 0, len: 5 }],
            bareText: "@AI xem giúp",
        });
        assert.deepEqual([tA.route.to, tA.route.by, tA.calls.ai.owner], ["ai", "trigger", true]);
        assert.deepEqual([tB.route.to, tB.route.by], ["nobody", "elsewhere"]);
    });

    it("the account his message @mentions answers, even the second one", async () => {
        const { a, b } = pair();
        const tagged = { msgId: "p2", text: "@Second @AI xem giúp" };
        const onA = await a.onIncoming(at({ ...tagged, senderId: PERSON_SEEN_BY_A }), {
            bareText: "@AI xem giúp",
            mentionIds: [B_SEEN_BY_A],
            mentions: [{ uid: B_SEEN_BY_A, pos: 0, len: 7 }],
        });
        const onB = await b.onIncoming(at({ ...tagged, senderId: PERSON_SEEN_BY_B }), {
            bareText: "@AI xem giúp",
            mentionsMe: true,
            mentionIds: [B_ID],
            mentions: [{ uid: B_ID, pos: 0, len: 7 }],
        });
        assert.deepEqual([onA.route.to, onA.route.by], ["nobody", "elsewhere"]);
        assert.deepEqual([onB.route.to, onB.route.by], ["ai", "trigger"]);
    });

    it("his other account not in the group: this one answers", async () => {
        const { b } = pair();
        const { a } = pair({ inGroup: false });
        const text = "@Main @AI hi";
        const onA = await a.onIncoming(at({ msgId: "p3", senderId: PERSON_SEEN_BY_A, text }), {
            mentions: [{ uid: A_ID, pos: 0, len: 5 }],
            bareText: "@AI hi",
        });
        assert.deepEqual([onA.route.to, onA.route.by], ["ai", "trigger"]);
        const onB = await b.onIncoming(at({ msgId: "p3", senderId: PERSON_SEEN_BY_B, text }), {
            mentions: [{ uid: A_SEEN_BY_B, pos: 0, len: 5 }],
            bareText: "@AI hi",
        });
        assert.equal(onB.route.to, "nobody");
    });

    it("routing off: the second account's Companion gets no call and the message says another answers", async () => {
        const { a, b } = pair({ enabled: false });
        const onA = await a.onIncoming(at({ msgId: "p4", senderId: PERSON_SEEN_BY_A, text: "@Main @AI hi" }), {
            mentions: [{ uid: A_ID, pos: 0, len: 5 }],
            bareText: "@AI hi",
        });
        const onB = await b.onIncoming(at({ msgId: "p4", senderId: PERSON_SEEN_BY_B, text: "@Main @AI hi" }), {
            mentions: [{ uid: A_SEEN_BY_B, pos: 0, len: 5 }],
            bareText: "@AI hi",
        });
        assert.equal(onA.calls.ai.owner, true);
        assert.equal(onA.elsewhere, undefined);
        assert.deepEqual([onB.elsewhere, onB.calls], [true, undefined]);
        // Someone else's message that calls nobody is each Companion's own, as before; the owner's words to people are
        // not for the Companions (owner, 2026-12-13).
        assert.ok((await b.onIncoming(at({ msgId: "p5", senderId: "4499", text: "chào cả nhà" }))).calls.ai);
        const talk = await b.onIncoming(at({ msgId: "p6", senderId: PERSON_SEEN_BY_B, text: "chào cả nhà" }));
        assert.deepEqual([talk.elsewhere, talk.calls], [true, undefined]);
    });
});
