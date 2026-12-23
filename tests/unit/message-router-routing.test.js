/**
 * The Companion Router: routes and the test box, calls (triggers, `@agent`, reply affinity), fallback, staff on their
 * own Zalo, `@agents` and `@end`, and the Behaviour rules on the tools (tests/unit/access-rules.test.js has the rest).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    CALL_WINDOW_WORDS,
    callWords,
    leadingMentions,
    checkRouting,
    decide,
    inWindow,
    agentsListText,
    withoutMentions,
    nameCalled,
    nameWords,
    markName,
    ambiguousCall,
} from "../../src/core/message-router.js";
import { checkAgents } from "../../src/core/routing-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import {
    RECONNECT_GRACE_MS,
    connectionState,
    createAgentPresence,
    createSentByStore,
    resolveRouting,
} from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";
import { createAiSends } from "../../src/mcp/ai-sends.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWNER = "9001";
const CUSTOMER = "5001";
const STAFF_UID = "7001";
const MYDOCS = "9009";
const AGENTS = checkAgents([
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    { slug: "night", name: "Night", credential: "legacy" },
]).value;

const ROUTING = {
    enabled: true,
    claims: true,
    owners: [OWNER],
    routes: [
        { id: "dev", target: "dev", match: { trigger: { word: "@dev", sticky: true } } },
        { id: "ticket", target: "staff:lan", match: { trigger: { word: "#ticket", who: "anyone" } } },
        { id: "vip", target: "dev", match: { labels: ["VIP"] } },
        { id: "groups", target: "nobody", match: { threadType: "group" } },
        {
            id: "night",
            target: "night",
            match: { window: { days: ["mon", "tue", "wed", "thu", "fri"], from: "18:00", to: "08:00", tz: "UTC" } },
        },
        { id: "dms", target: "ai", match: { threadType: "dm", senders: ["anyone"] }, fallback: ["dev", "human"] },
    ],
    default: { target: "human" },
    staff: [{ id: "lan", name: "Lan", zaloUserId: STAFF_UID, channels: ["zalo", "console"] }],
};
// A Wednesday 10:00 UTC, and the same day 20:00 UTC.
const DAY = Date.parse("2026-11-18T10:00:00Z");
const NIGHT = Date.parse("2026-11-18T20:00:00Z");
const cfg = (patch = {}) => checkRouting({ ...ROUTING, ...patch }).value;
const msg = (o) => ({ threadId: CUSTOMER, threadType: "dm", senderId: CUSTOMER, text: "hello", type: "text", ...o });
const listening = () => ({ state: "listening" });

describe("routing settings", () => {
    it("checks routes, and lets anyone use either trigger form", () => {
        assert.equal(cfg().routes.length, 6);
        // Anyone may use the @ form as well as the # form (owner, 2026-11-30).
        assert.equal(
            checkRouting({ routes: [{ id: "x", target: "dev", match: { trigger: { word: "@dev", who: "anyone" } } }] })
                .error,
            undefined,
        );
        assert.match(checkRouting({ routes: [{ id: "x", target: "Bad Target" }] }).error, /target/);
        assert.match(
            checkRouting({
                routes: [
                    { id: "a", target: "dev" },
                    { id: "a", target: "ai" },
                ],
            }).error,
            /twice/,
        );
        assert.match(checkRouting({ staff: [{ id: "s", channels: ["zalo"] }] }).error, /zaloUserId/);
        assert.match(checkRouting({ settings: { claimTtl: "1s" } }).error, /10s/);
        assert.equal(checkRouting({ settings: { humanPause: "20m" } }).value.settings.humanPause, 20 * 60_000);
    });

    it("is a set of live policy keys of an account", () => {
        const ok = validatePolicy({
            routing: { enabled: true, claims: true, routes: ROUTING.routes, default: { target: "ai" } },
        });
        assert.deepEqual(ok.errors, []);
        const bad = validatePolicy({ routing: { routes: [{ id: "x" }] } });
        assert.equal(bad.errors[0].key, "routing.routes");
        assert.equal(resolveRouting({ policy: { routing: { ...ROUTING, agents: [] } } }).cfg.enabled, true);
        assert.equal(resolveRouting({ policy: null }).cfg.enabled, false);
    });

    it("reads a window in its time zone, across midnight", () => {
        const w = { days: ["wed"], from: "18:00", to: "08:00", tz: "UTC" };
        assert.equal(inWindow(w, NIGHT), true);
        assert.equal(inWindow(w, DAY), false);
        // Thursday 03:00 still belongs to Wednesday's night.
        assert.equal(inWindow(w, Date.parse("2026-11-19T03:00:00Z")), true);
    });
});

describe("decide: one handler per message, with the reason", () => {
    const base = { agents: AGENTS, now: DAY, presenceOf: listening };

    it("the owner's @dev goes to Dev without the trigger, and holds no focus (owner, 2026-11-30)", () => {
        const d = decide(msg({ senderId: OWNER, text: "@dev fix the export" }), { ...base, cfg: cfg() });
        assert.deepEqual([d.to, d.by, d.ruleId, d.text, d.owner], ["dev", "trigger", "dev", "fix the export", true]);
        assert.equal(cfg().routes[0].match.trigger.sticky, undefined, "a saved sticky is dropped");
    });

    it("in a group a typed call needs a real mention of the account, read after it (owner, 2026-12-22)", () => {
        const c = cfg({ routes: [{ id: "pm", target: "dev", match: { trigger: { word: "#pm", who: "anyone" } } }] });
        const tag = { ownId: "1001", mentions: [{ uid: "1001", pos: 0, len: 5 }] };
        const g = msg({ threadType: "group", threadId: "g1", text: "@Shop #pm the report" });
        // A typed "@Shop" with no mention span is no mention: no call.
        assert.notEqual(decide(g, { ...base, cfg: c, ownId: "1001" }).by, "trigger");
        const untagged = msg({ threadType: "group", threadId: "g1", text: "#pm the report" });
        assert.equal(decide(untagged, { ...base, cfg: c, ownId: "1001" }).to, "human");
        const tagged = decide(g, { ...base, cfg: c, ...tag, mentionsMe: true, bareText: "#pm the report" });
        assert.deepEqual([tagged.to, tagged.by], ["dev", "trigger"]);
        // The owner's trigger word, right after the tag.
        const own = decide(msg({ threadType: "group", threadId: "g1", senderId: OWNER, text: "@Shop @dev look" }), {
            ...base,
            cfg: cfg(),
            ...tag,
            mentionsMe: true,
            bareText: "@dev look",
        });
        assert.deepEqual([own.to, own.text], ["dev", "look"]);
        // A direct message needs no tag.
        assert.equal(decide(msg({ text: "#pm now" }), { ...base, cfg: c }).to, "dev");
    });

    it("withoutMentions drops the tag's span and keeps the rest", () => {
        assert.equal(withoutMentions("@Shop Two #pm go", [{ pos: 0, len: 9 }]), "#pm go");
        assert.equal(
            withoutMentions("hi @Shop #pm", [
                { pos: 3, len: 5 },
                { pos: 99, len: 2 },
            ]),
            "hi  #pm",
        );
        assert.equal(withoutMentions("x", [{}]), "x");
    });

    it("a customer typing @dev is not routed by it; a customer's #ticket is, the hashtag kept", () => {
        assert.equal(decide(msg({ text: "@dev hi" }), { ...base, cfg: cfg() }).to, "ai");
        const t = decide(msg({ text: "my order is late #ticket" }), { ...base, cfg: cfg() });
        assert.deepEqual([t.to, t.by, t.text], ["staff:lan", "trigger", undefined]);
    });

    describe("a call is a trigger in call position (owner, 2026-12-06)", () => {
        // `dev` for anyone in both forms, `#fix` also the dev's, `helper` the owner's trigger of the helper agent, `ai`
        // the companion's call name; DMs go to the companion by a rule, groups to the default (human). An agent's short
        // name calls nobody (owner, 2026-12-22).
        const agents = checkAgents([
            ...AGENTS.map((a) => ({
                slug: a.slug,
                name: a.name,
                credential: a.credential,
                ...(a.kind === "companion" ? { kind: a.kind } : {}),
            })),
            { slug: "helper", name: "Helper", credential: "apikey:aaaaaaaaaaaa" },
        ]).value;
        const c = cfg({
            routes: [
                { id: "dev", target: "dev", match: { trigger: { word: "dev", forms: ["@", "#"], who: "anyone" } } },
                { id: "devfix", target: "dev", match: { trigger: { word: "#fix", who: "anyone" } } },
                { id: "helper", target: "helper", match: { trigger: { word: "helper", forms: ["@", "#"] } } },
                { id: "dms", target: "ai", match: { threadType: "dm" } },
            ],
            callNames: { ai: ["ai"] },
        });
        const ctx = { ...base, cfg: c, agents };
        const to = (text, o = {}, extra = {}) => decide(msg({ text, ...o }), { ...ctx, ...extra });
        const owner = { threadId: OWNER, senderId: OWNER };

        it("reads the first trigger among the first words with the ones after it, and a trailing run of tags", () => {
            assert.equal(CALL_WINDOW_WORDS, 3);
            assert.deepEqual(callWords("#dev hello"), ["#dev"]);
            assert.deepEqual(callWords("Hi #dev, can you look at this"), ["#dev"]);
            assert.deepEqual(callWords("Chào anh @dev giúp em với"), ["@dev"]);
            assert.deepEqual(callWords("@helper #helper please check"), ["@helper", "#helper"]);
            assert.deepEqual(callWords("hello #dev #urgent"), ["#dev", "#urgent"]);
            assert.deepEqual(callWords("thanks a lot for all of this #dev #urgent"), ["#dev", "#urgent"]);
            assert.deepEqual(callWords("hello #dev!"), ["#dev"]);
            assert.deepEqual(callWords("thanks for this #dev 🙏"), ["#dev"]);
            assert.deepEqual(callWords("I told them #dev was busy"), [], "the fourth word is past the window");
            assert.deepEqual(callWords('reply with "#dev" to call'), []);
            assert.deepEqual(callWords("reply with `#dev` to call"), []);
            assert.deepEqual(callWords('hello "#dev"'), []);
            assert.deepEqual(callWords("hello \u201c#dev\u201d"), []);
        });

        it("skips the mentions a text starts with, never one further on", () => {
            const text = "@Lan @Shop @helper #helper can you check this";
            const spans = [
                { pos: 0, len: 4, uid: "5002" },
                { pos: 5, len: 5, uid: "1001" },
            ];
            assert.deepEqual(leadingMentions(text, spans), spans);
            assert.deepEqual(leadingMentions("thanks @Lan", [{ pos: 7, len: 4 }]), []);
            assert.equal(withoutMentions(text, leadingMentions(text, spans)), "@helper #helper can you check this");
        });

        it("the quote-reply shape: a person's mention, the account's tag, then @agent #agent calls the agent", () => {
            const text = "@Lan @Shop @helper #helper can you check this";
            const spans = [
                { pos: 0, len: 4, uid: "5002" },
                { pos: 5, len: 5, uid: "1001" },
            ];
            const d = to(
                text,
                { ...owner, threadId: "g9", threadType: "group" },
                {
                    mentionsMe: true,
                    ownId: "1001",
                    mentions: spans,
                    bareText: withoutMentions(text, leadingMentions(text, spans)),
                },
            );
            assert.deepEqual([d.to, d.by], ["helper", "trigger"]);
            // A greeting before the agent still counts once the names are skipped; unskipped, the names would take
            // the call position and call nobody.
            const long = "@Lan @Shop chào anh @helper";
            const longSpans = [
                { pos: 0, len: 4, uid: "5002" },
                { pos: 5, len: 5, uid: "1001" },
            ];
            const g = { ...owner, threadId: "g9", threadType: "group" };
            const longCtx = {
                mentionsMe: true,
                ownId: "1001",
                mentions: longSpans,
                bareText: withoutMentions(long, longSpans),
            };
            assert.equal(to(long, g, longCtx).to, "helper");
            // Unskipped, the names take the call position: a message to Lan, nobody's here (owner, 2026-12-13).
            assert.deepEqual([to(long, g).to, to(long, g).by], ["nobody", "elsewhere"], "unskipped");
        });

        it("customer forms keep working: #dev hello, Hi #dev …, hello #dev, hello #dev #urgent", () => {
            for (const text of ["#dev hello", "Hi #dev, can you check my order", "hello #dev", "hello #dev #urgent"]) {
                const d = to(text);
                assert.deepEqual([d.to, d.by], ["dev", "trigger"], text);
            }
            const g = to(
                "@Shop #dev help",
                { threadType: "group", threadId: "g9" },
                { mentionsMe: true, ownId: "1001", mentions: [{ uid: "1001", pos: 0, len: 5 }], bareText: "#dev help" },
            );
            assert.equal(g.to, "dev");
            // In a group without a mention of the account, a customer's #dev is no call (owner, 2026-12-22).
            assert.notEqual(to("#dev help", { threadType: "group", threadId: "g9" }, { ownId: "1001" }).by, "trigger");
        });

        it("a greeting, then @companion, then a long message that names other triggers mid-text: the companion", () => {
            const text =
                "Hi @ai, please note for later: when a customer asks for help, reply with #dev or @dev for the " +
                "developer, or #helper for the helper, and keep the tone short and friendly as always";
            const d = to(text, owner);
            assert.deepEqual([d.to, d.by], ["ai", "trigger"]);
        });

        it("the owner's long sentence that mentions #dev and #helper mid-text is not a call", () => {
            const text =
                "From now on, when a customer needs one, reply with #dev or @dev for the developer, " +
                "or @helper and/or #helper for the helper, then carry on as usual";
            const d = to(text, owner);
            assert.deepEqual([d.to, d.by], ["ai", "rule"]);
            assert.equal(
                d.trace.some((x) => x.startsWith("trigger")),
                false,
            );
            assert.deepEqual(
                [to('reply with "#dev" when you need it').to, to('reply with "#dev" when you need it').by],
                ["ai", "rule"],
            );
        });

        it("one #word further into a message calls (owner, 2026-12-08: '#dev can be anywhere')", () => {
            assert.deepEqual(
                [to("I told them #dev was busy").to, to("I told them #dev was busy").by],
                ["dev", "trigger"],
            );
            const h = to("we hired a new #helper agent", owner);
            assert.deepEqual([h.to, h.by], ["helper", "trigger"]);
        });

        it("a trailing tag calls", () => {
            const d = to("my order has not arrived yet, please check #dev");
            assert.deepEqual([d.to, d.by], ["dev", "trigger"]);
        });

        it("call-position triggers naming two different responders call none; the same responder twice is one call", () => {
            for (const text of ["#dev #helper please", "@dev hello #helper"]) {
                const d = to(text, owner);
                assert.deepEqual([d.to, d.by], ["ai", "rule"], text);
                assert.ok(d.trace.includes("several responders named: not a call"), text);
            }
            for (const text of ["#dev hello #dev", "@dev look at this #fix", "hello #dev #fix"]) {
                const d = to(text, owner);
                assert.deepEqual([d.to, d.by], ["dev", "trigger"], text);
            }
        });

        it("a replied-to message's text never counts, only the reply's own", () => {
            const d = to("ok, thanks", { replyTo: { msgId: "q1", text: "#dev please" } });
            assert.equal(d.to, "ai");
        });
    });

    it("labels, thread type and time windows pick the route; the default catches the rest", () => {
        const c = cfg();
        assert.equal(decide(msg({}), { ...base, cfg: c, labelsOf: () => ["vip"] }).ruleId, "vip");
        assert.equal(decide(msg({ threadType: "group", threadId: "g1" }), { ...base, cfg: c }).to, "nobody");
        assert.equal(decide(msg({}), { ...base, cfg: c, now: NIGHT }).to, "night");
        assert.equal(decide(msg({ threadType: "group" }), { ...base, cfg: cfg({ routes: [] }) }).by, "default");
    });

    it("only calls come before the table: a trigger, @agent, a reply; the owner's @end reaches nobody", () => {
        const c = cfg();
        const ended = decide(msg({ senderId: OWNER, text: "@end" }), { ...base, cfg: c });
        assert.deepEqual([ended.to, ended.by], ["system", "end"]);
        const reply = decide(msg({ replyTo: { msgId: "m9" } }), {
            ...base,
            cfg: c,
            sentByOf: (id) => (id === "m9" ? { agent: "dev", at: new Date(DAY - 1000).toISOString() } : null),
        });
        assert.deepEqual([reply.to, reply.by], ["dev", "reply"]);
        const routed = decide(msg({ replyTo: { msgId: "m8" } }), {
            ...base,
            cfg: c,
            state: {
                routedMessage: (id) => (id === "m8" ? { agent: "night", at: new Date(DAY).toISOString() } : null),
            },
        });
        assert.deepEqual([routed.to, routed.by], ["night", "reply"], "a reply to a message routed to it");
        assert.equal(decide(msg({}), { ...base, cfg: cfg({ claims: false }) }).to, "ai", "claims: ignored");
    });

    describe("a reply to an agent's message that also mentions the account (owner, 2026-12-21)", () => {
        // The account (its own id "8001") in a group; Dev sent "s1" there, and "r1" was a message routed to Dev.
        const ME = "8001";
        const sentAt = new Date(DAY - 60_000).toISOString();
        const groupMsg = (o) =>
            msg({ threadType: "group", threadId: "g1", senderId: CUSTOMER, replyTo: { msgId: "s1" }, ...o });
        const atMe = [{ uid: ME, pos: 0, len: 5 }];
        // "Let my assistant answer" (mentionCalls.self on): a mention of the account calls the Companion.
        const ctxFor = (extra = {}) => ({
            ...base,
            cfg: cfg({ default: { target: "ai" }, mentionCalls: { self: true } }),
            ownId: ME,
            sentByOf: (id) => (id === "s1" ? { agent: "dev", at: sentAt } : null),
            state: { routedMessage: (id) => (id === "r1" ? { agent: "dev", at: sentAt, by: "trigger" } : null) },
            ...extra,
        });
        const send = (text, o = {}, extra = {}) =>
            decide(groupMsg({ text: `@Shop ${text}`, ...o }), {
                ...ctxFor(extra),
                mentions: atMe,
                mentionsMe: true,
                bareText: text,
            });

        it("goes to the agent that sent the quoted message, not to the Companion the mention calls", () => {
            const d = send("cảm ơn em");
            assert.deepEqual([d.to, d.by], ["dev", "reply"]);
            assert.ok(d.trace.includes("reply to dev (it sent the quoted message)"));
        });

        it("an explicit call in the reply still wins", () => {
            const d = send("#ticket nhờ chị xem");
            assert.deepEqual([d.to, d.by], ["staff:lan", "trigger"]);
        });

        it("a plain mention that quotes no agent's message still calls the Companion", () => {
            const none = send("chào em", { replyTo: undefined });
            assert.deepEqual([none.to, none.by], ["ai", "mention"]);
            // A person's message (one that called Dev) quoted with a mention: the mention decides, as before.
            const person = send("chào em", { replyTo: { msgId: "r1" } });
            assert.deepEqual([person.to, person.by], ["ai", "mention"]);
        });

        it("the replied-to agent offline keeps the message queued for it; turned off, it falls back", () => {
            const offlineDev = (slug) => (slug === "dev" ? { online: false, since: 0 } : { online: true, since: 0 });
            const q = send("cảm ơn em", {}, { connectionOf: offlineDev });
            assert.deepEqual([q.to, q.by, q.queued], ["dev", "reply", true]);
            assert.deepEqual(q.notice, { away: { agent: "dev", name: "Dev", since: 0 } });
            const agents = AGENTS.map((a) => (a.slug === "dev" ? { ...a, enabled: false } : a));
            const f = send("cảm ơn em", {}, { agents });
            assert.deepEqual([f.to, f.by, f.before, f.reason], ["ai", "fallback", "dev", "disabled"]);
        });
    });

    describe("the owner's reply on his own account calls only by quoting an agent's send (owner, 2026-12-21)", () => {
        // The owner's own account ("8001") in a group, its Companion "ai" answering there. "o1" is the owner's own
        // message that called the Companion (its #tag), "p1" a person's message that mentioned the account (a call of
        // the Companion), "a1" a message the Companion sent, tracked by its cliMsgId too.
        const ME = "8001";
        const at = new Date(DAY - 60_000).toISOString();
        const ctx = {
            ...base,
            cfg: cfg({ routes: [], default: { target: "ai" } }),
            ownId: ME,
            sentByOf: (id, cli) => (id === "a1" || cli === "a1c" ? { agent: "ai", at } : null),
            state: {
                routedMessage: (id) =>
                    id === "o1"
                        ? { agent: "ai", at, by: "trigger" }
                        : id === "p1"
                          ? { agent: "ai", at, by: "mention" }
                          : null,
            },
        };
        const ownReply = (replyTo, o = {}) =>
            decide(
                msg({ threadType: "group", threadId: "g1", senderId: ME, isSelf: true, text: "ok", replyTo, ...o }),
                { ...ctx, ownCallsOnly: true },
            );

        it("quoting his own message is never a call, even one that called the Companion", () => {
            const d = ownReply({ msgId: "o1", senderId: ME });
            assert.deepEqual([d.to, d.by], ["nobody", "own"]);
        });

        it("quoting a person's message that called the Companion (a mention of him) is him answering that person", () => {
            const d = ownReply({ msgId: "p1", senderId: CUSTOMER });
            assert.deepEqual([d.to, d.by], ["nobody", "own"]);
            // The same quote from another person still calls the Companion again, as before.
            const other = decide(
                msg({ threadType: "group", threadId: "g1", senderId: "5002", text: "ok", replyTo: { msgId: "p1" } }),
                ctx,
            );
            assert.deepEqual([other.to, other.by], ["ai", "reply"]);
        });

        it("quoting a message the Companion sent is a call, by its msgId or only its cliMsgId", () => {
            const d = ownReply({ msgId: "a1", senderId: ME });
            assert.deepEqual([d.to, d.by], ["ai", "reply"]);
            const byCli = ownReply({ msgId: null, cliMsgId: "a1c", senderId: ME });
            assert.deepEqual([byCli.to, byCli.by], ["ai", "reply"]);
        });
    });

    const longAgo = new Date(DAY - 3600_000).toISOString();
    const awayAll = () => ({ state: "away", since: longAgo });
    const offline = (slugs) => (slug) =>
        slugs.includes(slug) ? { online: false, since: 0 } : { online: true, since: 0 };

    it("an on-demand client (a Claude app's connector) is never offline: no queue, no notice (owner, 2026-11-30)", () => {
        const agents = checkAgents([
            { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
            { slug: "pm", name: "PM", credential: "connector:pm", delivery: "onDemand" },
            { slug: "live", name: "Live", credential: "connector:live", delivery: "live" },
        ]).value;
        const c = cfg({
            routes: [
                { id: "pm", target: "pm", match: { trigger: { word: "#pm", who: "anyone" } } },
                { id: "live", target: "live", match: {} },
            ],
            default: { target: "ai" },
        });
        const ctx = { ...base, agents, cfg: c, connectionOf: offline(["pm", "live"]) };
        const d = decide(msg({ text: "#pm report" }), ctx);
        assert.deepEqual([d.to, d.by, d.queued, d.notice], ["pm", "trigger", undefined, undefined]);
        // A live client with no open wait is still offline: queued, and the sender told.
        const l = decide(msg({}), ctx);
        assert.deepEqual([l.to, l.queued, l.notice.away.agent], ["live", true, "live"]);
    });

    it("a service (the companion) is always routed: never away, never queued, whatever its presence", () => {
        assert.equal(AGENTS[0].type, "service");
        const d = decide(msg({}), { ...base, cfg: cfg(), presenceOf: awayAll, connectionOf: offline(["ai"]) });
        assert.deepEqual([d.to, d.by, d.before, d.queued, d.notice], ["ai", "rule", undefined, undefined, undefined]);
        const def = decide(msg({ threadType: "group" }), {
            ...base,
            cfg: cfg({ routes: [], default: { target: "ai" } }),
            presenceOf: awayAll,
            connectionOf: offline(["ai"]),
        });
        assert.deepEqual([def.to, def.by, def.queued], ["ai", "default", undefined]);
    });

    it("an offline client keeps its message, queued for it: no other agent answers in its place", () => {
        const c = cfg({ default: { target: "ai" } });
        const d = decide(msg({}), { ...base, cfg: c, labelsOf: () => ["vip"], connectionOf: offline(["dev"]) });
        assert.deepEqual([d.to, d.by, d.ruleId, d.queued, d.before], ["dev", "rule", "vip", true, undefined]);
        assert.deepEqual(d.notice, { away: { agent: "dev", name: "Dev", since: 0 } });
        // Its presence says nothing: a client with an open wait is there even after `status away`; one without is not,
        // however recently it called.
        const there = decide(msg({}), { ...base, cfg: c, labelsOf: () => ["vip"], presenceOf: awayAll });
        assert.deepEqual([there.to, there.queued], ["dev", undefined]);
        const polled = decide(msg({}), {
            ...base,
            cfg: c,
            labelsOf: () => ["vip"],
            presenceOf: listening,
            connectionOf: offline(["dev"]),
        });
        assert.deepEqual([polled.to, polled.queued], ["dev", true]);
    });

    it("only an agent turned off hands its message on: its route's list, the Companion, the default, then the owner", () => {
        const off = (slugs) => AGENTS.map((a) => (slugs.includes(a.slug) ? { ...a, enabled: false } : a));
        const d = decide(msg({}), { ...base, agents: off(["ai"]), cfg: cfg() });
        assert.deepEqual(
            [d.to, d.by, d.before, d.reason, d.notice],
            ["dev", "fallback", "ai", "disabled", { owner: true }],
        );
        const toDefault = decide(msg({}), {
            ...base,
            agents: off(["dev"]),
            cfg: cfg({ default: { target: "ai" } }),
            labelsOf: () => ["vip"],
        });
        assert.deepEqual([toDefault.to, toDefault.before], ["ai", "dev"]);
        const listed = cfg({
            default: { target: "ai" },
            routes: [{ id: "d", target: "dev", match: {}, fallback: ["human"] }],
        });
        assert.equal(
            decide(msg({}), { ...base, agents: off(["dev"]), cfg: listed }).to,
            "human",
            "as the owner wrote it",
        );
        // No list of its own: the Companion takes it, with the call it was (owner, 2026-12-22).
        const toCompanion = decide(msg({}), {
            ...base,
            agents: off(["dev"]),
            cfg: cfg({ routes: [{ id: "d", target: "dev", match: {} }] }),
        });
        assert.deepEqual(
            [toCompanion.to, toCompanion.by, toCompanion.calledBy, toCompanion.before],
            ["ai", "fallback", "rule", "dev"],
        );
        // The Companion off too: the default (the owner here).
        const none = decide(msg({}), {
            ...base,
            agents: off(["dev", "ai"]),
            cfg: cfg({ routes: [{ id: "d", target: "dev", match: {} }] }),
        });
        assert.deepEqual([none.to, none.notice], ["human", { owner: true }]);
        const auto = cfg({ routes: [{ id: "d", target: "dev", match: {}, fallback: [{ autoReply: "Back soon" }] }] });
        const a = decide(msg({}), { ...base, agents: off(["dev"]), cfg: auto });
        assert.deepEqual([a.to, a.notice], ["human", { autoReply: "Back soon", owner: true }]);
    });

    it("`@agents` from the owner is the system's, never an agent's", () => {
        assert.equal(decide(msg({ senderId: OWNER, text: "@agents" }), { ...base, cfg: cfg() }).by, "agents");
        // How each is called: its routes' trigger words, the forms once (owner, 2026-12-22); never its short name.
        assert.match(
            agentsListText([{ slug: "dev", name: "Dev", presence: { state: "away" } }], "en", cfg()),
            /Dev \(dev · @\): away/,
        );
        assert.match(
            agentsListText([{ slug: "dev", name: "Dev", presence: { state: "away" } }], "en"),
            /Dev \(no trigger\): away/,
        );
        // Routing holds no conversation: the help names the rules, never a call to end or a "focus".
        for (const lang of ["en", "vi"]) {
            const text = agentsListText([], lang);
            assert.match(text, lang === "en" ? /rules you set/ : /quy tắc bạn đặt/);
            assert.equal(/@end|zalo_inbox done|focus/i.test(text), false, lang);
        }
    });
});

/** A runtime over a fake session that records every send. */
function rig(routing = ROUTING, presenceOf = null, connectionOf = null) {
    const sent = [];
    let seq = 0;
    const api = {
        sendMessage: async (content, threadId, type) => {
            seq++;
            sent.push({ text: typeof content === "string" ? content : content.msg, threadId, type });
            return { message: { msgId: `s${seq}`, cliMsgId: `c${seq}` } };
        },
        getLabels: async () => ({ labelData: [{ text: "VIP", conversations: ["vip1"] }] }),
        getOwnId: () => "1001",
        getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
    };
    const presence = createAgentPresence();
    const logs = [];
    const sentBy = createSentByStore(null);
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
        ids: () => ({ ownId: "1001", send2meId: MYDOCS }),
        presence,
        sentBy,
        lang: "en",
        presenceOf,
        connectionOf,
        now: () => DAY,
        log: (line) => logs.push(line),
    });
    return { sent, api, runtime, presence, sentBy, routingNow, logs };
}

describe("the runtime in the daemon", () => {
    it("routes a message, strips the owner's trigger, keeps the raw text and no focus", async () => {
        const { runtime } = rig();
        const m = await runtime.onIncoming(msg({ senderId: OWNER, threadId: OWNER, text: "@dev look" }));
        assert.deepEqual([m.route.to, m.text, m.rawText], ["dev", "look", "@dev look"]);
        const next = await runtime.onIncoming(msg({ senderId: OWNER, threadId: OWNER, text: "more" }));
        assert.notEqual(next.route.to, "dev", "the next message is routed afresh");
    });

    it("the owner's own send from his phone pauses nothing (owner, 2026-11-30); @agents is answered in My Documents only", async () => {
        const { runtime, sent } = rig();
        assert.equal(await runtime.onOwn(msg({ isSelf: true, text: "I'll take this" }), { byAgent: false }), null);
        assert.notEqual((await runtime.onIncoming(msg({}))).route.to, "human", "routed as usual, not to the owner");
        // An agent's own echo starts nothing.
        assert.equal(
            await runtime.onOwn(msg({ threadId: "other", isSelf: true, text: "@agents" }), { byAgent: true }),
            null,
        );
        assert.equal(await runtime.onOwn(msg({ isSelf: true, text: "@agents" }), { byAgent: false }), "answered");
        assert.equal(sent.at(-1).threadId, MYDOCS);
        // Each agent with how it is called: Dev by its route's word in the @ form; the Companion has no call name here.
        assert.match(sent.at(-1).text, /• Dev \(dev · @\): /);
        assert.match(sent.at(-1).text, /• AI \(no trigger\): /);
    });

    it("forwards a #ticket to the staff member's own Zalo and relays his reply to the customer with his mark", async () => {
        const { runtime, sent, sentBy } = rig();
        const m = await runtime.onIncoming(msg({ text: "broken #ticket", senderName: "Customer" }));
        assert.equal(m.route.to, "staff:lan");
        await new Promise((r) => setTimeout(r, 5));
        assert.equal(sent[0].threadId, STAFF_UID);
        assert.match(sent[0].text, /Customer: broken #ticket/);
        const reply = await runtime.onIncoming(
            msg({ threadId: STAFF_UID, senderId: STAFF_UID, text: "On it", replyTo: { msgId: "s1" } }),
        );
        assert.equal(reply, null, "a relayed reply never reaches the agents");
        assert.deepEqual([sent[1].threadId, sent[1].text], [CUSTOMER, "👤 Lan: On it"]);
        assert.equal(sentBy.lookup({ msgId: "s2" }).agent, "staff:lan");
    });

    it("gives each agent the messages for it: its own, observed ones marked; view all adds what it may read", async () => {
        const { runtime } = rig({ ...ROUTING, routes: [{ ...ROUTING.routes[5], observers: ["night"] }] });
        const a = await runtime.onIncoming(msg({ msgId: "m1" }));
        const g = await runtime.onIncoming(msg({ msgId: "m2", threadId: "g1", threadType: "group" }));
        const ai = { agent: AGENTS[0] };
        const dev = { agent: AGENTS[1] };
        const night = { agent: AGENTS[2] };
        assert.deepEqual(
            runtime.viewFilter([a, g], ai).map((x) => [x.msgId, x.call?.forMsgId, x.call?.by]),
            [["m1", "m1", a.calls.ai.by]],
        );
        assert.deepEqual(
            runtime.viewFilter([a, g], night).map((x) => [x.msgId, x.role, x.call.level, x.call.by]),
            [["m1", "observe", "reply", "observe"]],
            "an observer gets the sender's rule as it is (no access block: reply)",
        );
        assert.deepEqual(runtime.viewFilter([a, g], dev), []);
        // "all" adds every other message to a signed-in agent's view (it acts for the owner), marked not for it.
        assert.deepEqual(
            runtime.viewFilter([a, g], dev, "all").map((x) => [x.msgId, x.forMe]),
            [
                ["m1", false],
                ["m2", false],
            ],
        );
        assert.deepEqual(
            runtime.viewFilter([a, g], ai, "all").map((x) => [x.msgId, x.forMe]),
            [
                ["m1", true],
                ["m2", false],
            ],
        );
        // An agent on a server that asks for no token: no other conversation's content without a message it answers.
        const walkin = { credential: "open", agent: { ...AGENTS[1], slug: "walkin", credential: "open" } };
        assert.deepEqual(runtime.viewFilter([a, g], walkin, "all"), []);
    });

    it("an agent turned off: the auto-reply step answers the customer once, the owner is told in My Documents", async () => {
        const { runtime, sent, logs } = rig(
            { ...ROUTING, routes: [{ id: "d", target: "dev", match: {}, fallback: [{ autoReply: "Back soon" }] }] },
            (slug) => (slug === "dev" ? { state: "disabled" } : { state: "listening" }),
        );
        await runtime.onIncoming(msg({}));
        await runtime.onIncoming(msg({}));
        await new Promise((r) => setTimeout(r, 5));
        assert.deepEqual(
            sent.map((x) => [x.threadId, x.text]),
            [
                [CUSTOMER, "Back soon"],
                [MYDOCS, `⚠️ dev is turned off: a message waits for you (conversation ${CUSTOMER}).`],
            ],
        );
        assert.equal(logs.filter((l) => /\[router\] fallback: dev is disabled/.test(l)).length, 2, "each one logged");
        const ev = (await runtime.serve({ action: "events" })).events.at(-1);
        assert.deepEqual([ev.kind, ev.to, ev.before, ev.reason], ["fallback", "human", "dev", "disabled"]);
    });

    it("an offline client: queued for it, the companion tells the sender once per conversation and absence", async () => {
        let conn = { online: false, since: 0 };
        const { runtime, sent, logs } = rig(
            {
                ...ROUTING,
                routes: [{ id: "d", target: "dev", match: {} }],
                default: { target: "ai" },
                awayNotice: "Be brief.",
            },
            null,
            (slug) => (slug === "dev" ? conn : { online: true, since: 0 }),
        );
        const m1 = await runtime.onIncoming(msg({ msgId: "m1", text: "first" }));
        const m2 = await runtime.onIncoming(msg({ msgId: "m2", text: "second" }));
        const other = await runtime.onIncoming(msg({ msgId: "m3", threadId: "5002", senderId: "5002" }));
        await new Promise((r) => setTimeout(r, 5));
        assert.deepEqual([m1.route.to, m1.route.queued], ["dev", true]);
        assert.deepEqual(m1.route.absence, { agent: "dev", name: "Dev", notifier: "ai", guidance: "Be brief." });
        assert.equal(m2.route.absence, undefined, "once per conversation and absence");
        assert.equal(other.route.absence.notifier, "ai", "another conversation is told too");
        assert.deepEqual(sent, [], "the engine sends no text of its own: the companion writes the notice");
        const events = (await runtime.serve({ action: "events" })).events.filter((e) => !e.kind.startsWith("call"));
        assert.deepEqual(
            events.map((e) => [e.kind, e.to, e.notifier ?? null]),
            [
                ["queued", "dev", "ai"],
                ["queued", "dev", null],
                ["queued", "dev", "ai"],
            ],
        );
        assert.match(logs[0], /dev is offline: message m1 in 5001 is queued for it; ai tells the sender/);
        // The companion sees the message it must notice, and may send its one notice though Dev holds the conversation.
        const ai = { agent: AGENTS[0] };
        assert.deepEqual(
            runtime.viewFilter([m1, m2], ai).map((x) => x.msgId),
            ["m1"],
        );
        assert.deepEqual([m1.calls.ai.level, m1.calls.ai.by], ["reply", "absence"], "the sender's rule as it is");
        assert.equal(runtime.access(ai, CUSTOMER, "reply", { forMsgId: "m1" }).ok, true, "it may send its notice");
        // Dev comes back: it gets what was queued, in order.
        conn = { online: true, since: 0 };
        const dev = { agent: AGENTS[1] };
        assert.deepEqual(
            runtime.viewFilter([m1, m2], dev).map((x) => [x.msgId, x.role ?? null]),
            [
                ["m1", null],
                ["m2", null],
            ],
        );
        const back = await runtime.onIncoming(msg({ msgId: "m4" }));
        assert.deepEqual([back.route.to, back.route.queued, back.route.absence], ["dev", undefined, undefined]);
        // It leaves again (a new absence): the conversation is told again, once.
        conn = { online: false, since: DAY - 1000 };
        const again = await runtime.onIncoming(msg({ msgId: "m5" }));
        assert.equal(again.route.absence.notifier, "ai");
        assert.equal((await runtime.onIncoming(msg({ msgId: "m6" }))).route.absence, undefined);
    });

    it("the companion's messages are never held back for its presence in the daemon", async () => {
        const { runtime, presence, sent } = rig({ ...ROUTING, default: { target: "ai" } }, null, () => ({
            online: false,
            since: 0,
        }));
        presence.setStatus({ key: "ai", agent: AGENTS[0], sub: null, credential: AGENTS[0].credential }, "away", null);
        const d = await runtime.onIncoming(msg({}));
        assert.deepEqual([d.route.to, d.route.by, d.route.queued], ["ai", "rule", undefined]);
        assert.equal(sent.length, 0, "no notice: nothing was held back");
    });
});

describe("the Companion hands a message to another agent (zalo_inbox handoff, owner 2026-12-21)", () => {
    const G = "5555";
    const incoming = {
        threadId: G,
        threadType: "group",
        senderId: CUSTOMER,
        msgId: "g1",
        text: "xin chào",
        _cursor: 3,
    };
    const own = { threadId: G, threadType: "group", senderId: "1001", msgId: "g2", text: "ok", isSelf: true };
    function handRig({
        routing = { ...ROUTING, default: { target: "ai" } },
        connectionOf = null,
        agents = AGENTS,
    } = {}) {
        const delivered = [];
        const logs = [];
        const routingNow = () =>
            resolveRouting({
                policy: {
                    routing: {
                        ...routing,
                        agents: agents.map(({ slug, name, credential, kind, enabled }) => ({
                            slug,
                            name,
                            credential,
                            kind,
                            ...(enabled === false ? { enabled } : {}),
                        })),
                    },
                },
            });
        const runtime = createRouterRuntime({
            routingNow,
            getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
            ids: () => ({ ownId: "1001", send2meId: MYDOCS }),
            presenceOf: listening,
            connectionOf,
            now: () => DAY,
            lang: "en",
            log: (line) => logs.push(line),
            findBuffered: (t, id) => [incoming, own].find((m) => m.threadId === t && m.msgId === id) ?? null,
            deliver: (m) => delivered.push(m),
        });
        const ai = { agent: routingNow().agents.find((a) => a.slug === "ai") };
        const dev = { agent: routingNow().agents.find((a) => a.slug === "dev") };
        const tool = (who) =>
            inboxHandler({
                callerOf: () => ({ ...who, credential: "apikey:x", sub: null }),
                routingNow,
                presence: null,
                router: runtime,
            });
        return { runtime, delivered, logs, ai, dev, tool };
    }
    const json = (r) => JSON.parse(r.content[0].text);

    it("puts the original message into the agent's queue as routed to it, posting nothing", async () => {
        const { delivered, logs, ai, tool, runtime } = handRig();
        const r = await tool(ai)({ action: "handoff", threadId: G, msgId: "g1", to: "dev", reason: "tech question" });
        assert.equal(r.isError, undefined);
        assert.deepEqual(json(r), {
            action: "handoff",
            handedOff: true,
            to: "dev",
            threadId: G,
            msgId: "g1",
            queued: false,
        });
        assert.equal(delivered.length, 1);
        const m = delivered[0];
        assert.deepEqual([m.msgId, m.text, m.senderId, m._cursor], ["g1", "xin chào", CUSTOMER, undefined]);
        assert.deepEqual(m.route, {
            to: "dev",
            by: "handoff",
            ruleId: null,
            observers: [],
            handoff: { from: "ai", reason: "tech question" },
        });
        assert.deepEqual(Object.keys(m.calls), ["dev"]);
        assert.deepEqual([m.calls.dev.by, m.calls.dev.forMsgId], ["handoff", "g1"]);
        // The agent sees it as its own message; the log line carries ids only.
        assert.deepEqual(
            runtime.viewFilter([m], { agent: AGENTS[1] }).map((x) => x.msgId),
            ["g1"],
        );
        assert.ok(logs.some((l) => l.includes("hand-off: message g1") && !l.includes("xin chào")));
        // A reply quoting the handed message now goes to that agent.
        const d = runtime.test({
            threadId: G,
            threadType: "group",
            senderId: CUSTOMER,
            text: "thêm nữa",
            replyTo: { msgId: "g1" },
        });
        assert.deepEqual([d.to, d.by], ["dev", "reply"]);
    });

    it("refuses: not the Companion, itself, an unknown or turned-off agent, an unknown or own message, twice", async () => {
        const off = AGENTS.map((a) => (a.slug === "night" ? { ...a, enabled: false } : a));
        const { ai, dev, tool, delivered } = handRig({ agents: off });
        const code = async (who, args) => {
            const r = await tool(who)({ action: "handoff", threadId: G, msgId: "g1", to: "dev", ...args });
            return r.isError ? r.content[0].text.split(":")[1].trim() : "OK";
        };
        assert.equal(await code(dev, {}), "NOT_COMPANION");
        assert.equal(await code(ai, { to: "ai" }), "SELF");
        assert.equal(await code(ai, { to: "nobody-here" }), "UNKNOWN_AGENT");
        assert.equal(await code(ai, { to: "night" }), "AGENT_OFF");
        assert.equal(await code(ai, { msgId: "zz" }), "UNKNOWN_MESSAGE");
        assert.equal(await code(ai, { msgId: "g2" }), "UNKNOWN_MESSAGE");
        assert.equal(await code(ai, {}), "OK");
        assert.equal(await code(ai, {}), "ALREADY_HANDED_OFF");
        assert.equal(delivered.length, 1);
        const offRouting = handRig({ routing: { ...ROUTING, enabled: false } });
        const r = await offRouting.tool(offRouting.ai)({ action: "handoff", threadId: G, msgId: "g1", to: "dev" });
        assert.match(r.content[0].text, /ROUTING_OFF/);
    });

    it("an offline agent keeps it queued, and the sender is told of its absence as for any routed message", async () => {
        const offline = (slug) => (slug === "dev" ? { online: false, since: 0 } : { online: true, since: 0 });
        const { ai, tool, delivered } = handRig({ connectionOf: offline });
        const r = json(await tool(ai)({ action: "handoff", threadId: G, msgId: "g1", to: "dev" }));
        assert.equal(r.queued, true);
        const m = delivered[0];
        assert.deepEqual([m.route.queued, m.route.absence.agent, m.route.absence.notifier], [true, "dev", "ai"]);
        assert.deepEqual(Object.keys(m.calls).sort(), ["ai", "dev"]);
        assert.equal(m.calls.ai.by, "absence");
    });
});

describe("a client's connection (owner, 2026-11-27)", () => {
    const at = 1_000_000;
    it("is its open waits, plus the reconnect grace after the last one ended; never the time since a call", () => {
        const e = (o) => ({ key: "dev", waits: 0, waitEndAt: null, ...o });
        assert.deepEqual(connectionState([e({ waits: 1 })], "dev", { now: at }), { online: true, since: 0 });
        assert.deepEqual(connectionState([e({ key: "dev/build", waits: 1 })], "dev", { now: at }).online, true);
        assert.equal(connectionState([e({ waitEndAt: at - RECONNECT_GRACE_MS })], "dev", { now: at }).online, true);
        assert.deepEqual(connectionState([e({ waitEndAt: at - RECONNECT_GRACE_MS - 1 })], "dev", { now: at }), {
            online: false,
            since: at - RECONNECT_GRACE_MS - 1,
        });
        // A client that only polls (calls, no wait) is offline; so is one never seen.
        assert.deepEqual(connectionState([e({ lastSeen: at - 1 })], "dev", { now: at }), { online: false, since: 0 });
        assert.deepEqual(connectionState([], "dev", { now: at }), { online: false, since: 0 });
    });

    it("the daemon's presence records when a client's wait closes", () => {
        let t = at;
        const p = createAgentPresence({ now: () => t });
        const who = { key: "dev", agent: AGENTS[1], sub: null, credential: AGENTS[1].credential };
        const end = p.begin(who, { waiting: true });
        const entries = () =>
            p.list().map((x) => ({
                key: x.key,
                waits: x.waiting ? 1 : 0,
                waitEndAt: Date.parse(x.waitEndAt ?? "") || null,
            }));
        assert.equal(connectionState(entries(), "dev", { now: t }).online, true);
        t += 5000;
        end();
        t += RECONNECT_GRACE_MS + 1;
        assert.deepEqual(connectionState(entries(), "dev", { now: t }), { online: false, since: at + 5000 });
        p.begin(who)();
        assert.equal(
            connectionState(entries(), "dev", { now: t }).online,
            false,
            "a call without a wait connects nothing",
        );
    });
});

describe("the tools with routing on", () => {
    function tools(caller, routing = ROUTING, connectionOf = null) {
        const { runtime, api, sent } = rig(routing, null, connectionOf);
        const registered = new Map();
        const server = { caller, registerTool: (n, meta, h) => registered.set(n, h) };
        const buffer = {
            router: runtime,
            read: () => ({ messages: [], cursor: 0 }),
            getStats: () => [],
            getThreadType: () => "dm",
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
            const r = await registered.get(n)(args, {});
            return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
        };
        return { call, runtime, sent };
    }

    it("the owner's own send pauses nothing (owner, 2026-11-30), and route_test says who would get a message", async () => {
        const { call, runtime } = tools({ credential: "apikey:0123456789ab" });
        await runtime.onIncoming(msg({ msgId: "p1" }));
        await runtime.onOwn(msg({ isSelf: true }), { byAgent: false });
        const r = await call("zalo_send_message", {
            threadId: CUSTOMER,
            threadType: 0,
            text: "hi",
            format: "plain",
            forMsgId: "p1",
        });
        assert.equal(r.error, undefined, "agents stay ready while the owner writes");
        const t = await call("zalo_inbox", {
            action: "route_test",
            threadId: CUSTOMER,
            text: "#ticket",
            senderId: CUSTOMER,
        });
        assert.deepEqual([t.to, t.by], ["staff:lan", "trigger"]);
        const who = await call("zalo_inbox", { action: "whoami" });
        assert.deepEqual(who.routing, { enabled: true });
        assert.deepEqual(
            [who.calls, who.actsFor],
            [[], "owner"],
            "the Companion's key acts for the owner (2026-12-10)",
        );
    });

    it("routing holds no conversation: the tagged message and replies quoting it, nothing more (owner, 2026-11-30)", async () => {
        const routing = {
            ...ROUTING,
            routes: [{ id: "pm", target: "dev", match: { trigger: { word: "#pm", who: "anyone" } } }],
            default: { target: "ai" },
        };
        const { call, runtime } = tools({ credential: "apikey:ba9876543210" }, routing);
        const tagged = await runtime.onIncoming(msg({ msgId: "m1", text: "#pm the report" }));
        assert.deepEqual([tagged.route.to, tagged.route.by], ["dev", "trigger"]);
        const next = await runtime.onIncoming(msg({ msgId: "m2", text: "and hello" }));
        assert.deepEqual([next.route.to, next.route.by], ["ai", "default"], "the next message is routed afresh");
        const reply = await runtime.onIncoming(msg({ msgId: "m3", text: "more on that", replyTo: { msgId: "m1" } }));
        assert.deepEqual([reply.route.to, reply.route.by], ["dev", "reply"], "a reply quoting the tagged message");
        // The agent answers there, and its send takes nothing either.
        const r = await call("zalo_send_message", {
            threadId: CUSTOMER,
            threadType: 0,
            text: "done",
            format: "plain",
            forMsgId: "m3",
        });
        assert.equal(r.error, undefined);
        assert.equal(r.callId, undefined, "there are no calls to name");
        assert.equal(reply.calls.dev.forMsgId, "m3");
        assert.equal((await runtime.onIncoming(msg({ msgId: "m4", text: "thanks" }))).route.to, "ai");
    });

    it("the rules on every tool: the message's sender's level there, nothing elsewhere; naming none, the owner", async () => {
        const routing = {
            ...ROUTING,
            routes: [{ id: "pm", target: "dev", match: { trigger: { word: "#pm", who: "anyone" } } }],
            default: { target: "ai" },
            access: {
                groups: [
                    { id: "me", who: "owner", level: "full" },
                    { id: "team", who: "people", users: ["5099"], level: "full" },
                ],
                default: "read",
            },
        };
        const { call, runtime, sent } = tools({ credential: "apikey:ba9876543210" }, routing);
        const refused = (r, code) => new RegExp(`^Error: ${code}`).test(r.error ?? "");
        // Let through by the rules (the handler may still say the bare test server has no cache).
        const allowed = (r) => !refused(r, "(CALLER_LEVEL|OUTSIDE_SENDER_RULE|UNKNOWN_MESSAGE)");
        const m = await runtime.onIncoming(msg({ msgId: "m1", text: "#pm the report" }));
        assert.deepEqual([m.calls.dev.level, m.calls.dev.forMsgId, m.calls.dev.id], ["read", "m1", null]);
        // Answering m1: the customer's rule is read. Dev reads there and does not answer; elsewhere nothing.
        const named = { forMsgId: "m1" };
        assert.equal(allowed(await call("zalo_get_history", { threadId: CUSTOMER, limit: 5, ...named })), true);
        const send = await call("zalo_send_message", { threadId: CUSTOMER, text: "hi", format: "plain", ...named });
        assert.equal(refused(send, "CALLER_LEVEL"), true);
        assert.equal(
            refused(await call("zalo_get_history", { threadId: "5099", limit: 5, ...named }), "OUTSIDE_SENDER_RULE"),
            true,
        );
        // Telling the owner in My Documents while answering a message is allowed.
        const before = sent.length;
        const note = await call("zalo_send_message", {
            threadId: MYDOCS,
            text: "a customer asked",
            format: "plain",
            ...named,
        });
        assert.equal(note.error, undefined);
        assert.equal(sent.length, before + 1);
        // Naming no message, Dev's key acts for the owner (owner, 2026-12-10): it reads and sends anywhere, My
        // Documents included, whatever the rule for the people there (the customer's is read).
        assert.equal(allowed(await call("zalo_get_history", { threadId: "5099", limit: 5 })), true);
        const noMessage = await call("zalo_send_message", { threadId: CUSTOMER, text: "hi", format: "plain" });
        assert.equal(noMessage.error, undefined, noMessage.error);
        const mdNoMessage = await call("zalo_send_message", { threadId: MYDOCS, text: "x", format: "plain" });
        assert.equal(mdNoMessage.error, undefined, mdNoMessage.error);
        assert.equal(
            refused(await call("zalo_search_messages", { query: "report" }), "FOR_MSG_REQUIRED"),
            false,
            "search hits too",
        );
        assert.deepEqual(
            sent.slice(before + 1).map((x) => x.threadId),
            [CUSTOMER, MYDOCS],
            "both were sent",
        );
        // A call id of an older engine is ignored, never refused for being closed; `done` changes nothing.
        const old = await call("zalo_get_history", { threadId: "5099", limit: 5, callId: "c0000000000ff" });
        assert.equal(allowed(old), true, "as if no message were named");
        assert.deepEqual(await call("zalo_inbox", { action: "done", callId: "c0000000000ff" }), {
            action: "done",
            closed: [],
            open: [],
        });
        assert.equal(
            refused(await call("zalo_get_history", { threadId: "5099", limit: 5, ...named }), "OUTSIDE_SENDER_RULE"),
            true,
            "nothing was closed: the message decides as before",
        );
        assert.equal(
            refused(await call("zalo_get_history", { threadId: CUSTOMER, forMsgId: "nope" }), "UNKNOWN_MESSAGE"),
            true,
        );
    });

    it("right after a start, a message where a route's label is goes to that route, not the default", async () => {
        const { runtime } = rig({ ...ROUTING, routes: [{ id: "vip", target: "dev", match: { labels: ["VIP"] } }] });
        const m = await runtime.onIncoming(msg({ threadId: "vip1", senderId: "5003" }));
        assert.deepEqual([m.route.to, m.route.ruleId], ["dev", "vip"]);
    });

    it("has no claim, release or claims actions any more (owner, 2026-11-30)", async () => {
        const { INBOX_ACTIONS } = await import("../../src/mcp/inbox-tool.js");
        for (const a of ["claim", "release", "claims"]) assert.equal(INBOX_ACTIONS.includes(a), false, a);
        assert.equal(INBOX_ACTIONS.includes("route_test"), true);
        // `handoff` is back (owner, 2026-12-21) as the Companion's delivery of one message, never a claim or a lease.
        assert.equal(INBOX_ACTIONS.includes("handoff"), true);
    });
});

describe("zalo_inbox resend: the Companion asks for the webhook messages that expired while it was away", () => {
    const tool = (agent, resendExpired) =>
        inboxHandler({
            callerOf: () => ({ agent, credential: "apikey:x", sub: null }),
            routingNow: () => resolveRouting({ policy: {} }),
            presence: null,
            resendExpired,
        });

    it("the Companion, or a connection bound to no agent, gets the count", async () => {
        for (const agent of [{ slug: "ai", kind: "companion" }, null]) {
            const r = await tool(agent, () => 3)({ action: "resend" });
            assert.deepEqual(JSON.parse(r.content[0].text), { action: "resend", resent: 3 });
        }
    });

    it("another agent is refused and nothing is put back; no webhook is said", async () => {
        let asked = 0;
        const other = await tool({ slug: "dev", kind: "client" }, () => ++asked)({ action: "resend" });
        assert.equal(other.isError, true);
        assert.match(other.content[0].text, /NOT_COMPANION/);
        assert.equal(asked, 0);
        const none = await tool(null, () => null)({ action: "resend" });
        assert.match(none.content[0].text, /NO_WEBHOOK/);
    });
});

describe("the group-mention condition", () => {
    it("matches only a group message that mentions the account", () => {
        const c = cfg({ routes: [{ id: "m", target: "ai", match: { threadType: "group", mentionsAccount: true } }] });
        const g = msg({ threadType: "group", threadId: "g1" });
        assert.equal(decide(g, { agents: AGENTS, cfg: c, now: DAY, mentionsMe: true, presenceOf: listening }).to, "ai");
        assert.equal(
            decide(g, { agents: AGENTS, cfg: c, now: DAY, mentionsMe: false, presenceOf: listening }).to,
            "human",
        );
    });
});

describe("the owner's own channels (owner, 2026-12-02)", () => {
    const base = { cfg: null, agents: AGENTS, now: DAY, labelsOf: () => [] };
    const mine = (o) => msg({ threadId: MYDOCS, senderId: OWNER, isSelf: true, ...o });
    const md = (handler, words = ["@AI", "Trợ lý"]) =>
        cfg({
            myDocuments: { handler, words },
            routes: [{ id: "notes", target: "dev", match: { myDocuments: true } }, ...ROUTING.routes],
        });

    it("My Documents to the companion: only a message tagged for it, the rest goes to nobody", () => {
        const c = md("companion");
        const d = (text, o = {}) => decide(mine({ text, ...o }), { ...base, cfg: c, myDocuments: true });
        assert.deepEqual([d("@ai tóm tắt hôm nay").to, d("@ai tóm tắt hôm nay").by], ["ai", "myDocuments"]);
        assert.equal(d("@AI: nhắc anh").to, "ai");
        assert.equal(d("mua sữa #trợlý").to, "ai", "a hashtag of a name, spaces left out");
        assert.equal(d("ghi chú cho mình").to, "nobody", "an untagged note is observed only");
        assert.equal(d("nhờ @ai sau").to, "ai", "@ among the first words is a call");
        assert.equal(d("mai nhớ hỏi lại @ai sau").to, "nobody", "@ further into a sentence is not");
        assert.equal(d("@dev xem lỗi").to, "nobody", "another agent's trigger: the companion handles My Documents");
        assert.equal(d("ừ", { replyTo: { msgId: "m1" } }).to, "nobody", "a reply needs the tag too");
        assert.equal(d("@agents").by, "agents", "the owner's @agents still answers");
        // Not My Documents: routed as before.
        assert.equal(decide(msg({ text: "hello" }), { ...base, cfg: c }).to, "ai");
    });

    it("My Documents by the routes: a route's trigger or @<agent>, nothing else (not a non-trigger route, not the default)", () => {
        const c = md("routes");
        const d = (text) => decide(mine({ text }), { ...base, cfg: c, myDocuments: true }).to;
        assert.equal(d("@dev xem lỗi"), "dev");
        // The Companion's short name is no call (owner, 2026-12-22): only its call names are.
        assert.equal(d("@ai tóm tắt"), "nobody");
        assert.equal(d("ghi chú"), "nobody");
        // Without the block, the old routing: the My Documents route takes it.
        assert.equal(
            decide(mine({ text: "ghi chú" }), { ...base, cfg: cfg({ routes: md("routes").routes }), myDocuments: true })
                .to,
            "dev",
        );
    });

    it("checks the block", () => {
        assert.match(checkRouting({ myDocuments: { handler: "boss" } }).error, /myDocuments.handler/);
        assert.match(checkRouting({ myDocuments: "companion" }).error, /not an object/);
        assert.deepEqual(
            checkRouting({ myDocuments: { handler: "agent:dev", words: ["#AI", "@ai", "Trợ lý"] } }).value.myDocuments,
            {
                handler: "agent:dev",
                words: ["ai", "trợlý"],
                names: [["ai"], ["trợ", "lý"]],
            },
        );
        assert.equal(checkRouting({}).value.myDocuments, null);
        assert.deepEqual(validatePolicy({ routing: { myDocuments: { handler: "routes" } } }).errors, []);
        const r = resolveRouting({
            policy: {
                routing: { ...ROUTING, agents: [], myDocuments: { handler: "companion" }, ownerPhones: ["0900000001"] },
            },
        });
        assert.equal(r.cfg.myDocuments.handler, "companion");
        assert.deepEqual(
            r.cfg.ownerPhones,
            ["0900000001"],
            "the owner's phones reach the router (they were dropped before)",
        );
    });

    it("a bot's owner (its settings' owners): a route on the owner holds for him, not for another bot user", () => {
        const c = cfg({
            routes: [{ id: "boss", target: "dev", match: { senders: ["owner"], channel: ["bot:*"] } }],
            default: { target: "ai" },
        });
        const m = msg({ threadId: "zb:shop:u1", senderId: "u1", channel: { kind: "bot", bot: "shop" } });
        assert.equal(decide(m, { ...base, cfg: c, botOwner: true }).to, "dev");
        assert.equal(decide(m, { ...base, cfg: c }).to, "ai");
    });
});

describe("My Documents: the call forms that work elsewhere (owner, 2026-12-09)", () => {
    // The Companion by the short name `nova-ai`, its name of two words, a call name with accents.
    const COMPANION = checkAgents([
        { slug: "nova-ai", name: "Nova AI", credential: "apikey:0123456789ab", kind: "companion" },
        { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    ]).value;
    const c = checkRouting({
        enabled: true,
        myDocuments: { handler: "companion" },
        callNames: { "nova-ai": ["Trợ Lý Nhà", "@Bé Đậu"] },
        default: { target: "human" },
    }).value;
    const mine = (text) => msg({ threadId: MYDOCS, senderId: OWNER, isSelf: true, text });
    const to = (text) => decide(mine(text), { cfg: c, agents: COMPANION, now: DAY, myDocuments: true }).to;

    it("its name of several words calls it, in any case: @ in call position, # anywhere, the plain name first", () => {
        assert.equal(to("@Nova AI tóm tắt hôm nay"), "nova-ai", "the bug: a two-word name went to nobody");
        assert.equal(to("@nova ai nhắc anh"), "nova-ai");
        assert.equal(to("@NOVA AI"), "nova-ai");
        assert.equal(to("chào @Nova AI, xem giúp"), "nova-ai", "among the first words");
        assert.equal(to("mua sữa #Nova AI"), "nova-ai", "a tag at the end");
        assert.equal(to("mua sữa #NovaAI rồi về"), "nova-ai", "a tag of the name run together, anywhere");
        assert.equal(to("Nova AI, nhắc anh mai họp"), "nova-ai", "the plain name followed by a comma");
        assert.equal(to("@nova-ai xem"), "nova-ai", "its slug");
    });

    it("its call names, accents and case ignored", () => {
        assert.equal(to("@Trợ Lý Nhà tóm tắt"), "nova-ai");
        assert.equal(to("@tro ly nha tom tat"), "nova-ai", "without accents");
        assert.equal(to("@bé đậu ơi"), "nova-ai");
        assert.equal(to("@BE DAU oi"), "nova-ai");
        assert.equal(to("ghi lại #BéĐậu nhé"), "nova-ai");
    });

    it("anything else stays a note: not tagged, further into a sentence, quoted, another agent", () => {
        assert.equal(to("ghi chú cho mình"), "nobody");
        assert.equal(to("Nova AI là gì nhỉ"), "nobody", "the plain name starting a sentence is the owner's words");
        assert.equal(to("mai nhớ hỏi lại @Nova AI sau"), "nobody", "@ further into a sentence");
        assert.equal(to('ghi "@Nova AI" vào sổ'), "nobody", "quoted");
        assert.equal(to("@dev xem lỗi"), "nobody", "another agent: the Companion handles My Documents");
    });

    it("honours routing.callForms (open work 2.8): a form left out does not call; the plain name always does", () => {
        const withForms = (forms) =>
            checkRouting({
                enabled: true,
                myDocuments: { handler: "companion", words: ["nova"] },
                callNames: { "nova-ai": ["Trợ Lý Nhà"] },
                callForms: { "nova-ai": forms },
                default: { target: "human" },
            }).value;
        const at = (forms, text) =>
            decide(mine(text), { cfg: withForms(forms), agents: COMPANION, now: DAY, myDocuments: true }).to;
        // '#' only: every @ form is a note now; # anywhere and the plain name still call.
        assert.equal(at(["#"], "@Nova AI tóm tắt"), "nobody", "before the fix '@' called whatever callForms said");
        assert.equal(at(["#"], "@nova-ai xem"), "nobody");
        assert.equal(at(["#"], "@nova xem"), "nobody", "a word of myDocuments.words");
        assert.equal(at(["#"], "@Trợ Lý Nhà tóm tắt"), "nobody");
        assert.equal(at(["#"], "mua sữa #Nova AI"), "nova-ai");
        assert.equal(at(["#"], "ghi #nova nhé"), "nova-ai");
        assert.equal(at(["#"], "Nova AI, nhắc anh"), "nova-ai", "the plain name");
        // '@' only: every # form is a note now.
        assert.equal(
            at(["@"], "mua sữa #NovaAI rồi về"),
            "nobody",
            "before the fix '#' called whatever callForms said",
        );
        assert.equal(at(["@"], "mua sữa #Nova AI"), "nobody");
        assert.equal(at(["@"], "ghi #nova nhé"), "nobody");
        assert.equal(at(["@"], "@Nova AI tóm tắt"), "nova-ai");
        assert.equal(at(["@"], "@nova xem"), "nova-ai");
        assert.equal(at(["@"], "Trợ Lý Nhà: nhắc anh"), "nova-ai", "the plain call name");
        // Both, as before.
        assert.equal(at(["@", "#"], "@Nova AI tóm tắt"), "nova-ai");
        assert.equal(at(["@", "#"], "mua sữa #Nova AI"), "nova-ai");
    });

    it("route_test on `me` or the account's own thread takes the same path as the live message", async () => {
        const routing = {
            ...ROUTING,
            myDocuments: { handler: "companion" },
            callNames: { ai: ["Trợ Lý Nhà"] },
        };
        const { runtime } = rig(routing);
        const live = await runtime.onIncoming(mine("@Trợ lý nhà tóm tắt"));
        assert.deepEqual([live.route.to, live.route.by], ["ai", "myDocuments"]);
        for (const threadId of ["me", "ME", MYDOCS, "1001"]) {
            const t = (text) => runtime.test({ threadId, threadType: "dm", senderId: null, isSelf: true, text });
            assert.deepEqual([t("@tro ly nha tom tat").to, t("@tro ly nha tom tat").by], ["ai", "myDocuments"]);
            assert.deepEqual([t("ghi chú").to, t("ghi chú").by], ["nobody", "myDocuments"], threadId);
            assert.equal(t("hello").to, "nobody", "a note in My Documents, as live; a chat would go to the routes");
        }
        // A conversation of someone else: the routes, as before.
        assert.equal(runtime.test(msg({ text: "hello" })).to, "ai");
    });
});

describe("a Zalo Bot's message no route takes (owner, 2026-12-09)", () => {
    const c = (patch = {}) => checkRouting({ enabled: true, routes: [], default: { target: "human" }, ...patch }).value;
    const bot = (text = "hi") =>
        msg({ threadId: "zb:shop:u1", senderId: "u1", text, channel: { kind: "bot", bot: "shop" } });

    it("goes to the Companion when it is on, whatever the default target", () => {
        for (const target of ["human", "nobody", "dev", "staff:lan"]) {
            const d = decide(bot(), {
                cfg: c({ default: { target } }),
                agents: AGENTS,
                now: DAY,
                presenceOf: listening,
            });
            assert.deepEqual([d.to, d.by], ["ai", "bot"], target);
        }
        // A personal message is unchanged: the default route.
        assert.equal(decide(msg(), { cfg: c(), agents: AGENTS, now: DAY, presenceOf: listening }).to, "human");
    });

    it("a call, a rule of the table and the bot's own handler still come first", () => {
        const routes = [{ id: "b", target: "night", match: { channel: ["bot:shop"] } }];
        assert.equal(
            decide(bot(), { cfg: c({ routes }), agents: AGENTS, now: DAY, presenceOf: listening }).to,
            "night",
        );
        assert.equal(
            decide(bot(), { cfg: c(), agents: AGENTS, now: DAY, presenceOf: listening, botTarget: "dev" }).to,
            "dev",
        );
    });

    it("with the Companion off (turned off, or none on the account), the default route as before", () => {
        const off = (slug) => ({ state: slug === "ai" ? "disabled" : "listening" });
        const d = decide(bot(), { cfg: c(), agents: AGENTS, now: DAY, presenceOf: off });
        assert.deepEqual([d.to, d.by], ["human", "default"]);
        const none = AGENTS.filter((a) => a.kind !== "companion");
        assert.equal(decide(bot(), { cfg: c(), agents: none, now: DAY, presenceOf: listening }).to, "human");
    });

    it("the bot handler's agent turned off falls to the Companion before the default", () => {
        const off = (slug) => ({ state: slug === "dev" ? "disabled" : "listening" });
        const d = decide(bot(), { cfg: c(), agents: AGENTS, now: DAY, presenceOf: off, botTarget: "dev" });
        assert.deepEqual([d.to, d.before], ["ai", "dev"]);
    });
});

describe("a responder's call names (routing.callNames, owner 2026-12-07)", () => {
    // An account with no routes, its Companion by the short name `shop-ai`, the names the console shows for it.
    const COMPANION = checkAgents([
        { slug: "shop-ai", name: "Shop AI", credential: "apikey:0123456789ab", kind: "companion" },
    ]).value;
    const names = { "shop-ai": ["@AI", "Shop AI", "AI"] };
    const noRoutes = (patch = {}) => checkRouting({ enabled: false, callNames: names, ...patch }).value;
    const base = { agents: COMPANION, now: DAY, presenceOf: listening, ownCallsOnly: true };
    const own = (text) => msg({ threadId: CUSTOMER, senderId: "9100", isSelf: true, text });

    it("the owner's own '@AI hello' in a DM calls the Companion, by its trigger", () => {
        const d = decide(own("@AI hello"), { ...base, cfg: noRoutes() });
        assert.deepEqual([d.to, d.by, d.text], ["shop-ai", "trigger", "hello"]);
    });

    it("a name of several words calls too: '@Shop AI', 'Shop AI:' and '#Shop AI'", () => {
        for (const [t, rest] of [
            ["@Shop AI xem giúp anh", "xem giúp anh"],
            ["Shop AI: xem giúp anh", "xem giúp anh"],
            // A plain name: the whole message, or followed by "," or ":" (owner, 2026-12-07).
            ["AI, xem giúp anh", "xem giúp anh"],
            ["AI", ""],
        ]) {
            const d = decide(own(t), { ...base, cfg: noRoutes() });
            assert.deepEqual([d.to, d.by, d.text], ["shop-ai", "trigger", rest], t);
        }
        assert.equal(decide(own("chào #Shop AI"), { ...base, cfg: noRoutes() }).to, "shop-ai");
    });

    it("an untagged own message stays nobody's; a name further into a sentence, in quotes, or a plain name starting a sentence is no call", () => {
        for (const t of [
            "hello there",
            "anh nói với chị ấy là @AI sẽ trả lời",
            'cứ gõ "@AI" là được',
            "@AIx hello",
            "AI là gì vậy em",
            "Shop AI là gì",
        ]) {
            const d = decide(own(t), { ...base, cfg: noRoutes() });
            assert.deepEqual([d.to, d.by], ["nobody", "own"], t);
        }
    });

    it("without the names (an older SAGENT) nothing calls by name: the short name is no call (owner, 2026-12-22)", () => {
        assert.equal(decide(own("@AI hello"), { ...base, cfg: noRoutes({ callNames: null }) }).to, "nobody");
        assert.equal(decide(own("@shop-ai hello"), { ...base, cfg: noRoutes({ callNames: null }) }).to, "nobody");
    });

    it("anyone calls the Companion by a name in a DM; in a group only after a mention of the account", () => {
        const ctx = { agents: COMPANION, now: DAY, presenceOf: listening, cfg: noRoutes({ enabled: true }) };
        const d = decide(msg({ text: "@AI hello" }), ctx);
        assert.deepEqual([d.to, d.by], ["shop-ai", "trigger"]);
        const inGroup = msg({ threadType: "group", threadId: "g9", text: "@AI hello" });
        assert.notEqual(decide(inGroup, { ...ctx, ownId: "1001" }).by, "trigger");
        const tagged = decide(
            { ...inGroup, text: "@Shop @AI hello" },
            { ...ctx, ownId: "1001", mentions: [{ uid: "1001", pos: 0, len: 5 }], bareText: "@AI hello" },
        );
        assert.deepEqual([tagged.to, tagged.by], ["shop-ai", "trigger"]);
    });

    it("checks the names: a name for no agent's short name, too many, or a long one is refused", () => {
        assert.deepEqual(nameWords("@Shop  AI:"), ["shop", "ai"]);
        assert.deepEqual(noRoutes().callNames["shop-ai"], [["ai"], ["shop", "ai"]]);
        assert.match(checkRouting({ callNames: { "Bad Slug": ["x"] } }).error, /short name/);
        assert.match(
            checkRouting({ callNames: { a: Array.from({ length: 21 }, (_, i) => `n${i}`) } }).error,
            /at most 20/,
        );
        assert.match(checkRouting({ callNames: { a: ["x".repeat(41)] } }).error, /1 to 40/);
        assert.deepEqual(validatePolicy({ routing: { callNames: names } }).errors, []);
        assert.equal(nameCalled("hi", []), null);
    });
});

describe("groups: each account answers only what is addressed to it (owner, 2026-12-13)", () => {
    // Invented ids. Zalo gives one person a different id per viewer, so every id here is "as account i sees it":
    // account i's own id is 710i; account j seen by i is 72ij; a stranger seen by i is 73i0, another person 73i1; the
    // owner's own phone (not an account of the service) seen by i is 74i0. Phone numbers are invented dummies.
    const T = Date.parse("2026-12-13T12:00:00Z");
    const G = "g500";
    const OPEN = { groups: [{ id: "me", who: "owner", level: "full" }], default: "reply" };
    const own = (i) => `710${i}`;
    const seen = (i, j) => `72${i}${j}`;
    const stranger = (i) => `73${i}0`;
    const person = (i) => `73${i}1`;
    const ownerPhone = (i) => `74${i}0`;
    const phone = (j) => `090123000${j}`;

    /**
     * A fleet of accounts in one group. `fleet[i]`: {slug, names, owner, rank}; accounts with the same `owner` are one
     * owner's and know each other (ownerPhones, peers); the others are strangers to each other.
     */
    function group(fleet, { mentionCalls = {}, aiSends = {}, sentBy = {}, callForms = {} } = {}) {
        const out = {};
        for (const [i, a] of Object.entries(fleet)) {
            const mates = Object.entries(fleet).filter(([j, b]) => j !== i && b.owner === a.owner);
            const phones = Object.fromEntries(mates.map(([j]) => [phone(j), seen(i, j)]));
            const others = Object.keys(fleet)
                .filter((j) => j !== i)
                .map((j) => seen(i, j));
            const members = [own(i), stranger(i), person(i), ownerPhone(i), ...others];
            const peers = mates.length
                ? {
                      rank: a.rank ?? 0,
                      accounts: mates.map(([j, b]) => ({
                          phone: phone(j),
                          rank: b.rank ?? 0,
                          names: [`@${b.slug}`, ...b.names],
                      })),
                  }
                : null;
            const runtime = createRouterRuntime({
                routingNow: () =>
                    resolveRouting({
                        policy: {
                            routing: {
                                enabled: true,
                                owners: [ownerPhone(i)],
                                ownerPhones: Object.keys(phones),
                                default: { target: a.slug },
                                access: OPEN,
                                callNames: { [a.slug]: a.names },
                                ...(peers ? { peers } : {}),
                                ...(mentionCalls[i] ? { mentionCalls: mentionCalls[i] } : {}),
                                ...(callForms[i] ? { callForms: { [a.slug]: callForms[i] } } : {}),
                                agents: [
                                    {
                                        slug: a.slug,
                                        name: a.names[0],
                                        credential: `apikey:aaaaaaaa${own(i)}`,
                                        kind: "companion",
                                    },
                                ],
                            },
                        },
                    }),
                getApi: () => ({
                    findUser: async (p) => (phones[p] ? { uid: phones[p] } : null),
                    getGroupInfo: async () => ({
                        gridInfoMap: { [G]: { memVerList: members.map((m) => `${m}_0`), totalMember: members.length } },
                    }),
                    getLabels: async () => ({ labelData: [] }),
                    sendMessage: async () => ({ message: { msgId: `s${i}` } }),
                }),
                ids: () => ({ ownId: own(i), send2meId: null }),
                presenceOf: () => ({ state: "listening" }),
                now: () => T,
                lang: "en",
                ...(aiSends[i] ? { aiSends: aiSends[i], aiSettleMs: 10 } : {}),
                ...(sentBy[i] ? { sentBy: sentBy[i] } : {}),
            });
            out[i] = { ...a, i, runtime };
        }
        return out;
    }

    /**
     * Deliver a group message to one account as the daemon does (src/commands/mcp.js): its mention spans, the account's
     * tag and the leading mentions left out of the call text. Returns [to, by, the Companion's call's `by`]; the
     * account's own message that reaches nobody is not handed on at all ([null, …]).
     */
    async function deliver(acct, m, spans = []) {
        const ownId = own(acct.i);
        const mine = spans.filter((x) => x.uid === ownId || x.uid === "-1");
        const skip = [...new Set([...mine, ...leadingMentions(m.text, spans)])];
        const r = await acct.runtime.onIncoming(
            { threadId: G, threadType: "group", type: "text", ...m },
            {
                own: m.isSelf === true,
                mentions: spans,
                mentionIds: spans.map((x) => x.uid),
                mentionsMe: mine.length > 0,
                bareText: skip.length ? withoutMentions(m.text, skip) : null,
            },
        );
        if (r === null) return [null, null, null];
        return [r.route?.to ?? null, r.route?.by ?? null, r.calls?.[acct.slug]?.by ?? null];
    }
    const span = (uid, text, at = 0) => ({ uid, pos: at, len: text.length });
    /**
     * A group message whose sender tags account `target` first (`@Tag …`, a real mention span as `acct` sees that
     * account): in a group a typed call counts only that way (owner, 2026-12-22).
     */
    const deliverTo = (acct, target, m, label = "@Tag") =>
        deliver(acct, { ...m, text: `${label} ${m.text}` }, [
            span(String(acct.i) === String(target) ? own(target) : seen(acct.i, target), label),
        ]);

    describe("one account per person", () => {
        const one = (opts) => group({ 1: { slug: "shop-ai", names: ["@AI", "Shop AI"], owner: 1 } }, opts)[1];

        it("someone's untagged message goes by the default route, as before", async () => {
            const d = await deliver(one(), { msgId: "a1", senderId: stranger(1), text: "hello everyone" });
            assert.deepEqual(d, ["shop-ai", "default", "default"]);
        });

        it("the Companion's name from anyone calls it after a mention of the account; without one it is no call", async () => {
            const d = await deliverTo(one(), 1, { msgId: "a2", senderId: stranger(1), text: "@AI giúp em với" });
            assert.deepEqual(d, ["shop-ai", "trigger", "trigger"]);
            // Untagged (owner, 2026-12-22): an uncalled message, the default route's, never marked a call.
            const bare = await deliver(one(), { msgId: "a2b", senderId: stranger(1), text: "@AI giúp em với" });
            assert.deepEqual(bare, ["shop-ai", "default", "default"]);
        });

        it("a real mention of the account calls its Companion with mentionCalls.self (off by default)", async () => {
            const m = { msgId: "a3", senderId: stranger(1), text: "@Shop chào em" };
            const on = one({ mentionCalls: { 1: { self: true } } });
            assert.deepEqual(await deliver(on, m, [span(own(1), "@Shop")]), ["shop-ai", "mention", "mention"]);
            assert.deepEqual(await deliver(one(), { ...m, msgId: "a3b" }, [span(own(1), "@Shop")]), [
                "shop-ai",
                "default",
                "default",
            ]);
        });

        it("with mentionCalls.self off, a mention is an ordinary message again", async () => {
            const acct = one({ mentionCalls: { 1: { self: false } } });
            const d = await deliver(acct, { msgId: "a4", senderId: stranger(1), text: "@Shop chào em" }, [
                span(own(1), "@Shop"),
            ]);
            assert.deepEqual(d, ["shop-ai", "default", "default"]);
        });

        it("another person's @All calls by default (mentionCalls.all); the owner's own never does", async () => {
            const m = { msgId: "a5", senderId: stranger(1), text: "@All họp lúc 3 giờ" };
            assert.deepEqual(await deliver(one(), m, [span("-1", "@All")]), ["shop-ai", "mention", "mention"]);
            const off = one({ mentionCalls: { 1: { all: false } } });
            assert.notEqual((await deliver(off, { ...m, msgId: "a5b" }, [span("-1", "@All")]))[1], "mention");
            const his = await deliver(one(), { ...m, msgId: "a5c", senderId: ownerPhone(1) }, [span("-1", "@All")]);
            assert.equal(his[0], "nobody", "his @All from another of his ids");
            const typed = await deliver(one(), { ...m, msgId: "a5d", senderId: own(1), isSelf: true }, [
                span("-1", "@All"),
            ]);
            assert.equal(typed[0], null, "his @All typed on the account");
        });

        it("a typed @Name without a mention span is no mention; a mention of the sender's own id never counts", async () => {
            // Typed, no span: an @word naming none of the account's responders, so addressed elsewhere.
            const typed = await deliver(one(), { msgId: "a6", senderId: stranger(1), text: "@Shop chào em" });
            assert.deepEqual(typed, ["nobody", "elsewhere", null]);
            const self = await deliver(one(), { msgId: "a7", senderId: stranger(1), text: "@Me nhắc nhé" }, [
                span(stranger(1), "@Me"),
            ]);
            assert.deepEqual(self, ["shop-ai", "default", "default"]);
        });

        it("a message to another person (a leading mention, an @word, a #word) is nobody's here", async () => {
            const lead = await deliver(one(), { msgId: "a8", senderId: stranger(1), text: "@Lan xem giúp" }, [
                span(person(1), "@Lan"),
            ]);
            assert.deepEqual(lead, ["nobody", "elsewhere", null]);
            for (const [n, text] of ["@lan ơi xem giúp", "#ketoan nhờ anh xem"].entries()) {
                const d = await deliver(one(), { msgId: `a9${n}`, senderId: stranger(1), text });
                assert.deepEqual(d, ["nobody", "elsewhere", null], text);
            }
        });

        it("a customer's hashtag in a sentence or at its end still takes the default; a leading #OtherBot goes to nobody", async () => {
            for (const [n, text] of ["cho em hỏi giá #sale tuần này", "đơn của em tới chưa #order"].entries()) {
                const d = await deliver(one(), { msgId: `h${n}`, senderId: stranger(1), text });
                assert.deepEqual(d, ["shop-ai", "default", "default"], text);
            }
            const lead = await deliver(one(), { msgId: "h9", senderId: stranger(1), text: "#OtherBot giá bao nhiêu" });
            assert.deepEqual(lead, ["nobody", "elsewhere", null]);
        });

        it("the owner's words to people reach no responder; his call does", async () => {
            const acct = one();
            const talk = await deliver(acct, { msgId: "b1", senderId: ownerPhone(1), text: "chào cả nhà" });
            assert.deepEqual(talk, ["nobody", "own", null]);
            const call = await deliverTo(acct, 1, {
                msgId: "b2",
                senderId: ownerPhone(1),
                text: "@AI tóm tắt giúp anh",
            });
            assert.deepEqual(call, ["shop-ai", "trigger", "trigger"]);
            // From another of his ids, untagged: his words to people (owner, 2026-12-22).
            const bare = await deliver(acct, { msgId: "b2b", senderId: ownerPhone(1), text: "@AI tóm tắt giúp anh" });
            assert.deepEqual(bare, ["nobody", "own", null]);
            // Typed on the account itself: not handed on at all.
            const typed = await deliver(acct, { msgId: "b3", senderId: own(1), isSelf: true, text: "chào cả nhà" });
            assert.equal(typed[0], null);
        });

        it("a reply quoting a message that called the Companion calls it again, a mention included", async () => {
            const acct = one();
            await deliverTo(acct, 1, { msgId: "c1", senderId: stranger(1), text: "@AI giá bao nhiêu" });
            const d = await deliver(acct, {
                msgId: "c2",
                senderId: person(1),
                text: "cho mình hỏi luôn",
                replyTo: { msgId: "c1", senderId: stranger(1) },
            });
            assert.deepEqual(d, ["shop-ai", "reply", "reply"]);
        });
    });

    describe("two accounts of one owner (the incident of 2026-12-13)", () => {
        const pair = () =>
            group({
                1: { slug: "main-ai", names: ["@AI", "Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["Second AI"], owner: 1, rank: 1 },
            });

        it("his '@AI test' typed on the main account wakes only the main account's Companion", async () => {
            const g = pair();
            const onMain = await deliver(g[1], { msgId: "d1", senderId: own(1), isSelf: true, text: "@AI test" });
            const onSecond = await deliver(g[2], { msgId: "d1", senderId: seen(2, 1), text: "@AI test" });
            assert.deepEqual(onMain, ["main-ai", "trigger", "trigger"]);
            assert.deepEqual(onSecond, ["nobody", "elsewhere", null], "before the fix the second's default took it");
            // His plain words on the main account: nobody's on either.
            const plain = await deliver(g[1], { msgId: "d2", senderId: own(1), isSelf: true, text: "test" });
            assert.equal(plain[0], null);
            const plainSecond = await deliver(g[2], { msgId: "d2", senderId: seen(2, 1), text: "test" });
            assert.deepEqual(plainSecond, ["nobody", "own", null]);
        });

        it("someone calling one account's Companion by name wakes that one only", async () => {
            const g = pair();
            const main = await deliverTo(g[1], 1, { msgId: "d3", senderId: stranger(1), text: "@AI hello" });
            const second = await deliverTo(g[2], 1, { msgId: "d3", senderId: stranger(2), text: "@AI hello" });
            assert.deepEqual(main, ["main-ai", "trigger", "trigger"]);
            assert.deepEqual(second, ["nobody", "elsewhere", null]);
            const s1 = await deliverTo(g[1], 2, { msgId: "d4", senderId: stranger(1), text: "Second AI, giúp em" });
            const s2 = await deliverTo(g[2], 2, { msgId: "d4", senderId: stranger(2), text: "Second AI, giúp em" });
            assert.deepEqual(s1, ["nobody", "elsewhere", null]);
            assert.deepEqual(s2, ["second-ai", "trigger", "trigger"]);
        });

        it("a mention of one account is its own (no call by default); the other sees a message to someone else", async () => {
            const g = pair();
            const text = "@Second xem giúp";
            const onMain = await deliver(g[1], { msgId: "d5", senderId: stranger(1), text }, [
                span(seen(1, 2), "@Second"),
            ]);
            const onSecond = await deliver(g[2], { msgId: "d5", senderId: stranger(2), text }, [
                span(own(2), "@Second"),
            ]);
            assert.deepEqual(onMain, ["nobody", "elsewhere", null]);
            assert.deepEqual(onSecond, ["second-ai", "default", "default"], "Leave it to me: no call");
        });

        it("someone's untagged message: each account's default, as before", async () => {
            const g = pair();
            for (const i of [1, 2]) {
                const d = await deliver(g[i], { msgId: "d6", senderId: stranger(i), text: "chào cả nhà" });
                assert.deepEqual(d, [g[i].slug, "default", "default"]);
            }
        });
    });

    describe("three or more accounts of one owner", () => {
        // Every Companion keeps the built-in "@AI" as well: a shared name is answered by one account only.
        const three = () =>
            group({
                1: { slug: "main-ai", names: ["@AI", "Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["@AI", "Second AI"], owner: 1, rank: 1 },
                3: { slug: "third-ai", names: ["@AI", "Third AI"], owner: 1, rank: 2 },
            });
        /** The same message on each account: [to, by] per account. */
        const onAll = async (g, m, senderOf, spansOf = () => []) => {
            const out = [];
            for (const i of [1, 2, 3])
                out.push((await deliver(g[i], { ...m, senderId: senderOf(i) }, spansOf(i))).slice(0, 2));
            return out;
        };

        it("a shared name with two of his accounts tagged: the main account answers, the other observes", async () => {
            const r = await onAll(three(), { msgId: "e1", text: "@Main @Second @AI hello" }, stranger, (i) => [
                span(i === 1 ? own(1) : seen(i, 1), "@Main"),
                span(i === 2 ? own(2) : seen(i, 2), "@Second", 6),
            ]);
            assert.deepEqual(r, [
                ["main-ai", "trigger"],
                ["nobody", "peer"],
                ["nobody", "elsewhere"],
            ]);
            // Untagged, the shared name calls none of them (owner, 2026-12-22): each account's default.
            const bare = await onAll(three(), { msgId: "e1b", text: "@AI hello" }, stranger);
            assert.deepEqual(bare, [
                ["main-ai", "default"],
                ["second-ai", "default"],
                ["third-ai", "default"],
            ]);
        });

        it("his call of the third account's name, from his own phone, tagging it: the third only", async () => {
            const r = await onAll(
                three(),
                { msgId: "e2", text: "@Third Third AI, tóm tắt giúp anh" },
                ownerPhone,
                (i) => [span(i === 3 ? own(3) : seen(i, 3), "@Third")],
            );
            assert.deepEqual(r, [
                ["nobody", "elsewhere"],
                ["nobody", "elsewhere"],
                ["third-ai", "trigger"],
            ]);
        });

        it("a mention of the third account: the third only", async () => {
            const r = await onAll(three(), { msgId: "e3", text: "@Third giá sao em" }, stranger, (i) => [
                span(i === 3 ? own(3) : seen(i, 3), "@Third"),
            ]);
            assert.deepEqual(r, [
                ["nobody", "elsewhere"],
                ["nobody", "elsewhere"],
                ["third-ai", "default"],
            ]);
        });

        it("his plain words from his own phone: none of them", async () => {
            const r = await onAll(three(), { msgId: "e4", text: "cả nhà ăn cơm chưa" }, ownerPhone);
            assert.deepEqual(r, [
                ["nobody", "own"],
                ["nobody", "own"],
                ["nobody", "own"],
            ]);
        });
    });

    describe("accounts of different owners", () => {
        // Account 1 is owner 1's, account 2 owner 2's: they know nothing of each other. Owner 2's own phone, as
        // account 1 sees it, is a stranger there (stranger(1)).
        const mixed = (opts) =>
            group(
                {
                    1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 },
                    2: { slug: "home-ai", names: ["Home AI"], owner: 2 },
                },
                opts,
            );

        it("one owner's call of his own Companion: only his account answers", async () => {
            const g = mixed();
            const onShop = await deliverTo(g[1], 2, { msgId: "f1", senderId: stranger(1), text: "@Home AI xem giúp" });
            const onHome = await deliverTo(g[2], 2, {
                msgId: "f1",
                senderId: ownerPhone(2),
                text: "@Home AI xem giúp",
            });
            assert.deepEqual(onShop, ["nobody", "elsewhere", null]);
            assert.deepEqual(onHome, ["home-ai", "trigger", "trigger"]);
        });

        it("a message from the other owner's account mentioning this account calls this one (self on)", async () => {
            const g = mixed({ mentionCalls: { 1: { self: true } } });
            const text = "@Shop giá bao nhiêu";
            const onShop = await deliver(g[1], { msgId: "f2", senderId: seen(1, 2), text }, [span(own(1), "@Shop")]);
            const onHome = await deliver(g[2], { msgId: "f2", senderId: own(2), isSelf: true, text }, [
                span(seen(2, 1), "@Shop"),
            ]);
            assert.deepEqual(onShop, ["shop-ai", "mention", "mention"]);
            assert.equal(onHome[0], null, "on the sender's own account: his words to people");
        });

        it("one owner's plain words: nobody's on his account, the other account's default as for anyone", async () => {
            const g = mixed();
            const onShop = await deliver(g[1], { msgId: "f3", senderId: stranger(1), text: "chào cả nhà" });
            const onHome = await deliver(g[2], { msgId: "f3", senderId: ownerPhone(2), text: "chào cả nhà" });
            assert.deepEqual(onShop, ["shop-ai", "default", "default"]);
            assert.deepEqual(onHome, ["nobody", "own", null]);
        });

        it("the other account's AI quoting this Companion is an AI's even with no report of its send", async () => {
            const aiSends = createAiSends({ now: () => T });
            const sentBy = createSentByStore(null, { now: () => T });
            const g = mixed({ aiSends: { 1: aiSends }, sentBy: { 1: sentBy } });
            // This Companion answered in the group earlier; the other account's AI was seen writing (reported).
            sentBy.record(["h1"], { agent: { slug: "shop-ai", name: "Shop AI" }, sub: null, credential: "x" }, G);
            aiSends.learn(["k1"]);
            await deliver(g[1], { msgId: "k1", senderId: seen(1, 2), text: "🤖 Home AI: chào" });
            // Its next message, marked and quoting this Companion's, comes with no report.
            const r = await g[1].runtime.onIncoming({
                threadId: G,
                threadType: "group",
                type: "text",
                msgId: "k2",
                senderId: seen(1, 2),
                text: "🤖 Home AI: đúng vậy",
                replyTo: { msgId: "h1" },
            });
            // An AI's: this Companion answered the first AI message already, so the no-AI-to-AI guard holds it back.
            // Unknown as an AI's, it would be a reply calling the Companion again.
            assert.equal(r.ai?.by, "service");
            assert.deepEqual([r.route.to, r.route.by, r.calls], ["nobody", "aiLoop", undefined]);
        });
    });

    describe("another user's assistant called by its plain name (open work 2.7)", () => {
        // Account 3 is owner 2's; accounts 1 and 2 are owner 1's. Owner 2's AI writes through account 3 with its
        // default mark; its send is reported service-wide (aiSends), so each of owner 1's accounts knows it is an AI.
        const fleet = (accounts) => {
            const sends = Object.fromEntries(Object.keys(accounts).map((i) => [i, createAiSends({ now: () => T })]));
            const g = group(accounts, { aiSends: sends });
            return { g, sends };
        };
        /** Owner 2's AI writes in the group, as account `i` sees it (reported first, as the fleet relays it). */
        const aiWrites = async (g, sends, i, msgId, extra = {}) => {
            sends[i].learn([msgId]);
            return deliver(g[i], {
                msgId,
                senderId: seen(i, 3),
                senderZaloName: "Lan Home",
                text: "🤖 Bot B: chào cả nhà",
                ...extra,
            });
        };

        it("one account: once the other user's assistant wrote here, 'Bot B, …' is nobody's here", async () => {
            const { g, sends } = fleet({ 1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 } });
            // Before it has written: an untagged message, the default route as before.
            const before = await deliver(g[1], { msgId: "p0", senderId: stranger(1), text: "Bot B, giá bao nhiêu" });
            assert.deepEqual(before, ["shop-ai", "default", "default"]);
            await aiWrites(g, sends, 1, "p1");
            for (const [n, text] of [
                "Bot B, giá bao nhiêu",
                "bot b: giá bao nhiêu",
                "Bot B",
                "#BotB giá sao",
            ].entries()) {
                const d = await deliver(g[1], { msgId: `p2${n}`, senderId: stranger(1), text });
                assert.deepEqual(d, ["nobody", "elsewhere", null], text);
            }
            // The Zalo name of the account it writes from calls it too.
            const byName = await deliver(g[1], { msgId: "p3", senderId: stranger(1), text: "Lan Home, xem giúp" });
            assert.deepEqual(byName, ["nobody", "elsewhere", null]);
        });

        it("only in call position: the name further into a sentence, or quoted, is no call to it", async () => {
            const { g, sends } = fleet({ 1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 } });
            await aiWrites(g, sends, 1, "q1");
            for (const [n, text] of [
                "hôm qua Bot B, nói giá khác",
                'ghi "Bot B, hi" vào sổ',
                "Bot B là ai vậy",
            ].entries()) {
                const d = await deliver(g[1], { msgId: `q2${n}`, senderId: stranger(1), text });
                assert.deepEqual(d, ["shop-ai", "default", "default"], text);
            }
        });

        it("this account's own responder named as well wins: 'Shop AI, …' is still its call", async () => {
            const { g, sends } = fleet({ 1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 } });
            await aiWrites(g, sends, 1, "r1");
            const d = await deliverTo(g[1], 1, {
                msgId: "r2",
                senderId: stranger(1),
                text: "Shop AI, hỏi Bot B giúp em",
            });
            assert.deepEqual(d, ["shop-ai", "trigger", "trigger"]);
        });

        it("a person's message that only looks marked teaches no name (no report of an AI's send)", async () => {
            const { g } = fleet({ 1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 } });
            await deliver(g[1], { msgId: "s1", senderId: person(1), senderZaloName: "Hoa", text: "🤖 Fake: hi" });
            const d = await deliver(g[1], { msgId: "s2", senderId: stranger(1), text: "Fake, hello" });
            assert.deepEqual(d, ["shop-ai", "default", "default"]);
        });

        it("a name learned in one group is not carried into another", async () => {
            const { g, sends } = fleet({ 1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 } });
            await aiWrites(g, sends, 1, "t1");
            const d = await deliver(g[1], { msgId: "t2", senderId: stranger(1), threadId: "g501", text: "Bot B, hi" });
            assert.deepEqual(d, ["shop-ai", "default", "default"]);
        });

        it("two accounts of one owner and a third owner's assistant: neither of his accounts takes 'Bot B, …'", async () => {
            const { g, sends } = fleet({
                1: { slug: "main-ai", names: ["Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["Second AI"], owner: 1, rank: 1 },
                3: { slug: "bot-b", names: ["Bot B"], owner: 2 },
            });
            await aiWrites(g, sends, 1, "u1");
            await aiWrites(g, sends, 2, "u1");
            const m = { msgId: "u2", text: "Bot B, giá bao nhiêu" };
            assert.deepEqual(await deliver(g[1], { ...m, senderId: stranger(1) }), ["nobody", "elsewhere", null]);
            assert.deepEqual(await deliver(g[2], { ...m, senderId: stranger(2) }), ["nobody", "elsewhere", null]);
            assert.deepEqual(await deliver(g[3], { ...m, senderId: stranger(3) }), ["bot-b", "default", "default"]);
            assert.deepEqual(await deliverTo(g[3], 3, { ...m, msgId: "u2b", senderId: stranger(3) }), [
                "bot-b",
                "trigger",
                "trigger",
            ]);
            // His own accounts' names still work as before.
            const second = { msgId: "u3", text: "Second AI, xem giúp" };
            assert.deepEqual(await deliver(g[1], { ...second, senderId: stranger(1) }), ["nobody", "elsewhere", null]);
            assert.deepEqual(await deliverTo(g[2], 2, { ...second, senderId: stranger(2) }), [
                "second-ai",
                "trigger",
                "trigger",
            ]);
        });

        it("decide reads ctx.peerNames only in a group", () => {
            const agents = checkAgents([
                { slug: "shop-ai", name: "Shop AI", credential: "apikey:0123456789ab", kind: "companion" },
            ]).value;
            const c = checkRouting({ enabled: true, default: { target: "shop-ai" } }).value;
            const ctx = { cfg: c, agents, now: DAY, presenceOf: listening, peerNames: [["bot", "b"]] };
            const inGroup = decide(
                msg({ threadType: "group", threadId: "g9", senderId: "6301", text: "Bot B, hi" }),
                ctx,
            );
            assert.deepEqual([inGroup.to, inGroup.by], ["nobody", "elsewhere"]);
            const dm = decide(msg({ text: "Bot B, hi" }), ctx);
            assert.deepEqual([dm.to, dm.by], ["shop-ai", "default"]);
        });

        it("markName reads the default mark and nothing else", () => {
            assert.deepEqual(markName("🤖 Bot B: chào"), ["bot", "b"]);
            assert.deepEqual(markName("  🤖Shop AI:hi"), ["shop", "ai"]);
            assert.equal(markName("Bot B: chào"), null);
            assert.equal(markName("🤖 no colon here"), null);
            assert.equal(markName("🤖 this is a whole sentence before: x"), null, "more than four words");
        });
    });

    describe("two owners' assistants with the same name: a typed call calls neither (owner, 2026-12-22)", () => {
        // Account 1 is owner 1's, account 3 owner 2's; both Companions answer to "AI". Each AI's send is reported
        // service-wide (aiSends), so each account learns the other's name from its mark ("🤖 AI: …").
        const twins = ({ sentBy = {}, mentionCalls = {} } = {}) => {
            const sends = { 1: createAiSends({ now: () => T }), 3: createAiSends({ now: () => T }) };
            const g = group(
                {
                    1: { slug: "shop-ai", names: ["AI"], owner: 1 },
                    3: { slug: "home-ai", names: ["AI"], owner: 2 },
                },
                { aiSends: sends, sentBy, mentionCalls },
            );
            return { g, sends };
        };
        /** The other owner's AI writes in the group, as account `i` sees it (account `j`'s id there). */
        const otherAiWrites = async (g, sends, i, j, msgId) => {
            sends[i].learn([msgId]);
            return deliver(g[i], { msgId, senderId: seen(i, j), text: "🤖 AI: chào cả nhà" });
        };

        it("'@AI …', '#AI', 'AI, …' from anyone call neither account once the other's 'AI' wrote here", async () => {
            const { g, sends } = twins();
            const texts = ["@AI giá bao nhiêu", "#AI xem giúp", "AI, giá sao", "giá sao #AI"];
            // Before the other owner's AI has written: each, after a mention of the account, is its call.
            for (const [n, text] of texts.entries())
                assert.deepEqual(
                    await deliverTo(g[1], 1, { msgId: `b${n}`, senderId: stranger(1), text }),
                    ["shop-ai", "trigger", "trigger"],
                    text,
                );
            await otherAiWrites(g, sends, 1, 3, "w1");
            await otherAiWrites(g, sends, 3, 1, "w3");
            for (const [n, text] of texts.entries())
                for (const i of [1, 3]) {
                    const d = await deliverTo(g[i], i, { msgId: `a${n}`, senderId: stranger(i), text });
                    assert.deepEqual(d, [g[i].slug, "default", "default"], `${text} on account ${i}`);
                }
        });

        it("the message says why: route.ambiguous and the Companion's call carry the name, the event a flag", async () => {
            const { g, sends } = twins();
            await otherAiWrites(g, sends, 1, 3, "w1");
            const r = await g[1].runtime.onIncoming({
                threadId: G,
                threadType: "group",
                type: "text",
                msgId: "e1",
                senderId: stranger(1),
                text: "@AI giá bao nhiêu",
            });
            assert.deepEqual(r.route.ambiguous, { name: "ai" });
            assert.deepEqual(r.calls["shop-ai"].ambiguous, { name: "ai" });
            assert.equal(r.calls["shop-ai"].by, "default");
            // The routing event says so with a flag, ids only (never the name).
            const { events } = await g[1].runtime.serve({ action: "events" });
            const ev = events.find((e) => e.msgId === "e1");
            assert.deepEqual([ev.to, ev.by, ev.ambiguous], ["shop-ai", "default", true]);
            assert.equal(JSON.stringify(ev).includes('"ai"'), false);
            const plain = await g[1].runtime.onIncoming({
                threadId: G,
                threadType: "group",
                type: "text",
                msgId: "e2",
                senderId: stranger(1),
                text: "chào cả nhà",
            });
            assert.equal(plain.route.ambiguous, undefined, "an uncalled message is not ambiguous");
            assert.equal(plain.calls["shop-ai"].ambiguous, undefined);
        });

        it("the owner's typed '@AI' calls neither either; his mention and his reply still do", async () => {
            const sentBy = createSentByStore(null, { now: () => T });
            const { g, sends } = twins({ sentBy: { 1: sentBy } });
            const typed = { senderId: ownerPhone(1), text: "@AI xem giúp" };
            assert.deepEqual(await deliverTo(g[1], 1, { msgId: "o0", ...typed }), ["shop-ai", "trigger", "trigger"]);
            await otherAiWrites(g, sends, 1, 3, "w1");
            assert.deepEqual(await deliverTo(g[1], 1, { msgId: "o1", ...typed }), ["nobody", "own", null]);
            // Typed on his own account: his words to people, not handed on at all.
            const self = await deliver(g[1], { msgId: "o2", senderId: own(1), isSelf: true, text: "@AI xem giúp" });
            assert.deepEqual(self, [null, null, null]);
            // A reply quoting this Companion's own message still calls it, from him and from anyone.
            sentBy.record(["h1"], { agent: { slug: "shop-ai", name: "AI" }, sub: null, credential: "x" }, G);
            for (const senderId of [ownerPhone(1), stranger(1)])
                assert.deepEqual(
                    await deliver(g[1], { msgId: `o3${senderId}`, senderId, text: "@AI ok", replyTo: { msgId: "h1" } }),
                    ["shop-ai", "reply", "reply"],
                    senderId,
                );
        });

        it("a real Zalo mention of the account still calls its Companion (self on), ambiguous name or not", async () => {
            const { g, sends } = twins({ mentionCalls: { 1: { self: true } } });
            await otherAiWrites(g, sends, 1, 3, "w1");
            const text = "@Shop AI, xem giúp";
            const d = await deliver(g[1], { msgId: "m1", senderId: stranger(1), text }, [span(own(1), "@Shop")]);
            assert.deepEqual(d, ["shop-ai", "mention", "mention"]);
        });

        it("one owner's two accounts with the same name stay a call (routing.peers picks one), never ambiguous", async () => {
            const sends = { 1: createAiSends({ now: () => T }) };
            const g = group(
                {
                    1: { slug: "main-ai", names: ["AI"], owner: 1, rank: 0 },
                    2: { slug: "second-ai", names: ["AI"], owner: 1, rank: 1 },
                },
                { aiSends: sends },
            );
            // His second account's AI writes "🤖 AI: …": an AI of his own, its name learned but not another owner's.
            sends[1].learn(["v1"]);
            const seenAi = await deliver(g[1], { msgId: "v1", senderId: seen(1, 2), text: "🤖 AI: chào" });
            assert.deepEqual(seenAi, ["nobody", "ai", null]);
            const r = await g[1].runtime.onIncoming(
                {
                    threadId: G,
                    threadType: "group",
                    type: "text",
                    msgId: "v2",
                    senderId: stranger(1),
                    text: "@Main @AI hello",
                },
                { mentions: [span(own(1), "@Main")], bareText: "@AI hello" },
            );
            assert.deepEqual([r.route.to, r.route.by, r.route.ambiguous], ["main-ai", "trigger", undefined]);
        });
    });

    describe("decide on its own", () => {
        const AGENT = checkAgents([
            { slug: "shop-ai", name: "Shop AI", credential: "apikey:0123456789ab", kind: "companion" },
        ]).value;
        const c = (patch = {}) => checkRouting({ enabled: true, default: { target: "shop-ai" }, ...patch }).value;
        const g = (o) => msg({ threadType: "group", threadId: "g9", senderId: "6301", ...o });
        const ctx = { agents: AGENT, now: DAY, presenceOf: listening, ownId: "6101" };

        it("checks routing.mentionCalls and fills in its defaults", () => {
            assert.deepEqual(c().mentionCalls, { self: false, all: true });
            assert.deepEqual(c({ mentionCalls: { self: true } }).mentionCalls, { self: true, all: true });
            assert.deepEqual(c({ mentionCalls: { all: false } }).mentionCalls, { self: false, all: false });
            assert.match(checkRouting({ mentionCalls: { self: "yes" } }).error, /mentionCalls\.self/);
            assert.match(checkRouting({ mentionCalls: { other: true } }).error, /unknown field "other"/);
            assert.deepEqual(validatePolicy({ routing: { mentionCalls: { self: false } } }).errors, []);
        });

        it("a mention in a DM changes nothing; with the Companion off a mention falls to the default", () => {
            const dm = decide(msg({ text: "hi" }), { ...ctx, cfg: c(), mentions: [{ uid: "6101", pos: 0, len: 2 }] });
            assert.equal(dm.by, "default");
            const off = checkAgents([
                {
                    slug: "shop-ai",
                    name: "Shop AI",
                    credential: "apikey:0123456789ab",
                    kind: "companion",
                    enabled: false,
                },
            ]).value;
            const d = decide(g({ text: "@Shop hi" }), {
                ...ctx,
                agents: off,
                cfg: c({ default: { target: "human" } }),
                mentions: [{ uid: "6101", pos: 0, len: 5 }],
                bareText: "hi",
            });
            assert.deepEqual([d.to, d.by], ["human", "default"]);
        });

        it("an untriggered route of the table (a Behaviour one too) takes no message addressed elsewhere", () => {
            const cfgR = c({ routes: [{ id: "behaviour-vip", target: "shop-ai", match: { threadType: "group" } }] });
            const d = decide(g({ text: "@Lan ơi" }), {
                ...ctx,
                cfg: cfgR,
                mentions: [{ uid: "6302", pos: 0, len: 4 }],
                bareText: "ơi",
            });
            assert.deepEqual([d.to, d.by], ["nobody", "elsewhere"]);
            assert.equal(decide(g({ text: "hello" }), { ...ctx, cfg: cfgR }).ruleId, "behaviour-vip");
        });
    });
    describe("call forms: @, # or both, for the Companion as for a routed agent (owner, 2026-12-13)", () => {
        const one = (forms) =>
            group(
                { 1: { slug: "shop-ai", names: ["AI", "Shop AI"], owner: 1 } },
                forms ? { callForms: { 1: forms } } : {},
            )[1];
        let n = 0;
        // Each typed call tags the account first, as one from anyone but the account itself must (owner, 2026-12-22).
        const call = (acct, text, senderId = stranger(1)) => deliverTo(acct, 1, { msgId: `f${++n}`, senderId, text });

        it("both (the default): '@AI' in call position and '#AI' anywhere call the Companion", async () => {
            for (const text of ["@AI hello", "#AI hello", "cho em hỏi #AI"])
                assert.deepEqual(await call(one(), text), ["shop-ai", "trigger", "trigger"], text);
            assert.deepEqual(await call(one(["@", "#"]), "#AI hello"), ["shop-ai", "trigger", "trigger"]);
        });

        it("'@' only: '#AI' names nobody here, so it is addressed elsewhere", async () => {
            const at = one(["@"]);
            assert.deepEqual(await call(at, "@AI hello"), ["shop-ai", "trigger", "trigger"]);
            assert.deepEqual(await call(at, "#AI hello"), ["nobody", "elsewhere", null]);
            // The owner's '#AI' is no call here either.
            assert.deepEqual(await call(at, "#AI tóm tắt giúp anh", ownerPhone(1)), ["nobody", "elsewhere", null]);
        });

        it("'#' only: '#AI' anywhere calls; '@AI' names nobody here; the plain name always calls", async () => {
            const tag = one(["#"]);
            assert.deepEqual(await call(tag, "#AI hello"), ["shop-ai", "trigger", "trigger"]);
            assert.deepEqual(await call(tag, "cho em hỏi #Shop AI"), ["shop-ai", "trigger", "trigger"]);
            assert.deepEqual(await call(tag, "@AI hello"), ["nobody", "elsewhere", null]);
            assert.deepEqual(await call(tag, "@AI tóm tắt", ownerPhone(1)), ["nobody", "elsewhere", null]);
            assert.deepEqual(await call(tag, "AI, tóm tắt giúp anh", ownerPhone(1)), ["shop-ai", "trigger", "trigger"]);
        });

        it("two accounts of one owner: '#Second AI' reaches the second only, as '@' would", async () => {
            const g = group({
                1: { slug: "main-ai", names: ["Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["Second AI"], owner: 1, rank: 1 },
            });
            const m = { msgId: "f2", text: "#Second AI tóm tắt giúp anh" };
            assert.deepEqual((await deliver(g[1], { ...m, senderId: seen(1, 2) })).slice(0, 2), [
                "nobody",
                "elsewhere",
            ]);
            assert.deepEqual((await deliverTo(g[2], 2, { ...m, senderId: ownerPhone(2) })).slice(0, 2), [
                "second-ai",
                "trigger",
            ]);
        });

        it("a peer's responder tagged at a message's end is still addressed elsewhere; a plain hashtag is not", async () => {
            const g = group({
                1: { slug: "main-ai", names: ["Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["Second AI"], owner: 1, rank: 1 },
            });
            const peer = { msgId: "f3", senderId: stranger(1), text: "tóm tắt giúp em nhé #SecondAI" };
            assert.deepEqual((await deliver(g[1], peer)).slice(0, 2), ["nobody", "elsewhere"]);
            const plain = { msgId: "f4", senderId: stranger(1), text: "tóm tắt giúp em nhé #sale" };
            assert.deepEqual((await deliver(g[1], plain)).slice(0, 2), ["main-ai", "default"]);
        });

        it("three accounts sharing '#AI': the main account answers, the others observe", async () => {
            const g = group({
                1: { slug: "main-ai", names: ["AI", "Main AI"], owner: 1, rank: 0 },
                2: { slug: "second-ai", names: ["AI", "Second AI"], owner: 1, rank: 1 },
                3: { slug: "third-ai", names: ["AI", "Third AI"], owner: 1, rank: 2 },
            });
            const out = [];
            // The sender tags the main and the second account; the third, not tagged, sees a message to others.
            for (const i of [1, 2, 3])
                out.push(
                    (
                        await deliver(g[i], { msgId: "f3", senderId: stranger(i), text: "@Main @Second cho hỏi #AI" }, [
                            span(i === 1 ? own(1) : seen(i, 1), "@Main"),
                            span(i === 2 ? own(2) : seen(i, 2), "@Second", 6),
                        ])
                    ).slice(0, 2),
                );
            assert.deepEqual(out, [
                ["main-ai", "trigger"],
                ["nobody", "peer"],
                ["nobody", "elsewhere"],
            ]);
        });

        it("accounts of different owners: '#Home AI' wakes only the account that has it", async () => {
            const g = group({
                1: { slug: "shop-ai", names: ["Shop AI"], owner: 1 },
                2: { slug: "home-ai", names: ["Home AI"], owner: 2 },
            });
            const m = { msgId: "f4", text: "#Home AI bật đèn" };
            assert.deepEqual((await deliver(g[1], { ...m, senderId: stranger(1) })).slice(0, 2), [
                "nobody",
                "elsewhere",
            ]);
            assert.deepEqual((await deliverTo(g[2], 2, { ...m, senderId: stranger(2) })).slice(0, 2), [
                "home-ai",
                "trigger",
            ]);
        });

        it("a routed agent: its route's trigger forms decide; its short name calls nobody (owner, 2026-12-22)", () => {
            const ctx = { agents: AGENTS, now: DAY, presenceOf: listening };
            // Typed on the account itself: the trigger alone calls.
            const g = (text) => msg({ threadType: "group", threadId: "g9", senderId: OWNER, isSelf: true, text });
            const routing = (forms) =>
                checkRouting({
                    enabled: true,
                    owners: [OWNER],
                    routes: [{ id: "ops", target: "dev", match: { trigger: { word: "ops", forms } } }],
                    default: { target: "ai" },
                    // The agent's own short name takes the same forms (routing.callForms).
                    callForms: { dev: forms },
                }).value;
            const to = (forms, text) => {
                const d = decide(g(text), { ...ctx, cfg: routing(forms) });
                return [d.to, d.by];
            };
            assert.deepEqual(to(["@"], "@ops check"), ["dev", "trigger"]);
            assert.deepEqual(to(["@"], "check #ops"), ["nobody", "elsewhere"]);
            assert.deepEqual(to(["#"], "check #ops"), ["dev", "trigger"]);
            assert.deepEqual(to(["#"], "@ops check"), ["nobody", "elsewhere"]);
            for (const text of ["@ops check", "check #ops"])
                assert.deepEqual(to(["@", "#"], text), ["dev", "trigger"], text);
            // The short name `dev`, in any form: nobody's (its MCP address only).
            for (const forms of [["@"], ["#"], ["@", "#"]])
                for (const text of ["@dev check", "check #dev"])
                    assert.deepEqual(to(forms, text), ["nobody", "elsewhere"], `${forms.join("")} ${text}`);
        });

        it("callForms is checked: a list of '@', '#' or both per short name", () => {
            assert.deepEqual(checkRouting({ callForms: { dev: ["#", "@", "#"] } }).value.callForms, {
                dev: ["@", "#"],
            });
            for (const bad of [{ dev: [] }, { dev: ["!"] }, { dev: "@" }, { Dev: ["@"] }, ["@"]])
                assert.match(checkRouting({ callForms: bad }).error ?? "", /callForms/, JSON.stringify(bad));
        });
    });
});

describe("decide: a typed name another owner's assistant goes by too (owner, 2026-12-22)", () => {
    const ME = "8001";
    // The Companion `ai` answers to "AI" (its call name); a routed agent's names call nobody (owner, 2026-12-22).
    const routing = (patch = {}) => cfg({ routes: [], default: { target: "ai" }, callNames: { ai: ["AI"] }, ...patch });
    const inGroup = (o) => msg({ threadType: "group", threadId: "g1", senderId: CUSTOMER, ...o });
    const base = { agents: AGENTS, now: DAY, presenceOf: listening, ownId: ME };
    // A group message that tags the account first ("@Shop …"), as a typed call from anyone but the account must.
    const decideIn = (o, extra = {}) =>
        extra.mentions
            ? decide(inGroup(o), { ...base, cfg: routing(), ...extra })
            : decide(inGroup({ ...o, text: `@Shop ${o.text}` }), {
                  ...base,
                  cfg: routing(),
                  mentions: [{ uid: ME, pos: 0, len: 5 }],
                  bareText: o.text,
                  ...extra,
              });

    it("someone's '@ai …' calls the Companion until another owner's assistant goes by 'ai' there", () => {
        const before = decideIn({ text: "@ai giá bao nhiêu" });
        assert.deepEqual([before.to, before.by, before.ambiguous], ["ai", "trigger", undefined]);
        const after = decideIn({ text: "@ai giá bao nhiêu" }, { peerNames: [["ai"]] });
        assert.deepEqual([after.to, after.by, after.ambiguous], ["ai", "default", { name: "ai" }]);
        assert.ok(after.trace.some((t) => t.includes("another user's assistant goes by this name too")));
        // In a DM there is no other assistant: the same names change nothing.
        const dm = decide(msg({ text: "@ai hi" }), { ...base, cfg: routing(), peerNames: [["ai"]] });
        assert.equal(dm.ambiguous, undefined);
    });

    it("the owner's typed call: his own when the name is his alone, nobody's when it is ambiguous", () => {
        const mine = decideIn({ senderId: OWNER, text: "@ai xem" }, { foreignNames: [["bot", "b"]] });
        assert.deepEqual([mine.to, mine.by], ["ai", "trigger"]);
        const both = decideIn({ senderId: OWNER, text: "@ai xem" }, { peerNames: [["ai"]] });
        assert.deepEqual([both.to, both.by], ["nobody", "own"]);
    });

    it("only another owner's names count (ctx.foreignNames); the owner's other accounts' names do not", () => {
        const d = decideIn({ text: "@ai hi" }, { peerNames: [["ai"]], foreignNames: [] });
        assert.deepEqual([d.to, d.by, d.ambiguous], ["ai", "trigger", undefined]);
    });

    it("a call name, joined or spaced, is ambiguous as the short name is", () => {
        const names = { callNames: { ai: ["Shop Helper"] } };
        const ctxN = { cfg: routing({ ...names, default: { target: "human" } }), peerNames: [["shop", "helper"]] };
        for (const text of ["#ShopHelper xem", "Shop Helper, xem", "@Shop Helper xem"]) {
            const d = decideIn({ senderId: OWNER, text }, ctxN);
            assert.deepEqual([d.to, d.by, d.ambiguous], ["nobody", "own", { name: "shop helper" }], text);
            const plainOwner = decideIn({ senderId: OWNER, text }, { cfg: routing({ ...names }) });
            assert.deepEqual([plainOwner.to, plainOwner.by], ["ai", "trigger"], `${text} without the other`);
        }
    });

    it("a route's own trigger, a mention of the account and a reply to its agent still call", () => {
        const trig = routing({
            routes: [{ id: "help", target: "dev", match: { trigger: { word: "#helper", who: "anyone" } } }],
            callNames: { dev: ["Helper"] },
        });
        const t = decideIn({ text: "#helper xem" }, { cfg: trig, peerNames: [["helper"]] });
        assert.deepEqual([t.to, t.by, t.ruleId], ["dev", "trigger", "help"]);
        const mention = decideIn(
            { text: "@Shop @ai xem" },
            {
                cfg: routing({ mentionCalls: { self: true } }),
                peerNames: [["ai"]],
                mentions: [{ uid: ME, pos: 0, len: 5 }],
                mentionsMe: true,
                bareText: "@ai xem",
            },
        );
        assert.deepEqual([mention.to, mention.by, mention.ambiguous], ["ai", "mention", { name: "ai" }]);
        const reply = decideIn(
            { text: "@ai cảm ơn", replyTo: { msgId: "s1" } },
            {
                peerNames: [["ai"]],
                sentByOf: (id) => (id === "s1" ? { agent: "dev", at: new Date(DAY).toISOString() } : null),
            },
        );
        assert.deepEqual([reply.to, reply.by], ["dev", "reply"]);
    });

    it("ambiguousCall reads only typed calls in the responder's forms", () => {
        const mine = [["shop-ai", ["shop", "ai"]]];
        const others = [["shop", "ai"]];
        assert.deepEqual(ambiguousCall("#ShopAI xem", { others, mine }), { name: "shop ai" });
        assert.deepEqual(ambiguousCall("Shop AI: xem", { others, mine }), { name: "shop ai" });
        assert.equal(ambiguousCall("Shop AI là gì vậy", { others, mine }), null, "a plain name starting a sentence");
        assert.equal(ambiguousCall('ghi "@Shop AI" vào sổ', { others, mine }), null, "quoted");
        assert.equal(ambiguousCall("#ShopAI xem", { others, mine, formsOf: () => ["@"] }), null, "# not its form");
        assert.equal(ambiguousCall("#ShopAI xem", { others: [["bot", "b"]], mine }), null, "another name");
        assert.equal(ambiguousCall("#ShopAI xem", { others: [], mine }), null);
    });
});
