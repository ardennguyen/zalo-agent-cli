/**
 * Who answers and how it speaks (owner, 2026-12-22; engine 3.17.1): the scenario table of the routing rules RTE-37/38/39.
 *
 * - Calls: in a group a typed call (a route trigger, the Companion's call name, a `#word`) from anyone but the account
 *   itself counts only with a real mention of the account (`@Account #dev`); typed on the account itself the trigger
 *   alone; in a DM anyone may call. A reply quoting a responder's tracked send still calls; the account's own quote of
 *   one in a DM never does (R1).
 * - A routed agent is called by its routes' triggers only: its short name and call names listed for it call nobody.
 * - A message for an agent turned off goes to the Companion with the call it was (`call.by` kept, `call.before`);
 *   an offline agent keeps it queued with the away notice.
 * - Mentions: a mention of the account calls the Companion only with `mentionCalls.self` (off by default); another
 *   person's @All calls it (`all`, on by default); the owner's own @All never does.
 * - Voice: per responder and per Behaviour group, `assistant` (marked) or `me` (unmarked); the owner always `assistant`.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    MENTION_CALLS_DEFAULTS,
    agentsListText,
    callWordsOf,
    checkRouting,
    decide,
} from "../../src/core/message-router.js";
import { agentVoice, checkAgents, markFor, voiceFor } from "../../src/core/routing-policy.js";
import { checkAccess } from "../../src/core/access.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { createSentByStore, resolveRouting } from "../../src/mcp/agents.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

// Invented ids: the account (A), the owner's second account (B), the owner's id as A sees him from B, a stranger, a
// group, A's My Documents.
const OWN_A = "1001";
const OWN_B = "2002";
const OWNER_OTHER = "9001";
const STRANGER = "5001";
const VIP = "5002";
const GROUP = "7700";
const MYDOCS = "9009";

const RAW_AGENTS = [
    { slug: "mia", name: "Mia AI", credential: "apikey:0123456789ab", kind: "companion" },
    // Its short name is "dev"; its trigger words are "build" and "code".
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
];
const AGENTS = checkAgents(RAW_AGENTS).value;
const ROUTING = {
    enabled: true,
    owners: [OWNER_OTHER],
    routes: [
        { id: "build", target: "dev", match: { trigger: { words: ["build"], forms: ["@", "#"], who: "owner" } } },
        { id: "code", target: "dev", match: { trigger: { words: ["code"], forms: ["#"], who: "anyone" } } },
    ],
    default: { target: "mia" },
    // The Companion's handle; a name listed for the agent too, which no longer calls it.
    callNames: { mia: ["Mia AI"], dev: ["Builder"] },
};
const cfg = (patch = {}) => checkRouting({ ...ROUTING, ...patch }).value;
const dm = (o = {}) => ({
    threadId: STRANGER,
    threadType: "dm",
    senderId: STRANGER,
    text: "hello",
    type: "text",
    ...o,
});
const grp = (o = {}) => ({
    threadId: GROUP,
    threadType: "group",
    senderId: STRANGER,
    text: "hello",
    type: "text",
    ...o,
});
/** A mention span of the account at the start of the text. */
const tagA = (len = 6) => [{ uid: OWN_A, pos: 0, len }];
const ALL = [{ uid: "-1", pos: 0, len: 4 }];

/** One decision on account A (or another account by `ownId`). */
function on(msg, ctx = {}) {
    return decide(msg, {
        cfg: ctx.cfg ?? cfg(),
        agents: ctx.agents ?? AGENTS,
        ownId: OWN_A,
        presenceOf: () => ({ state: "listening" }),
        connectionOf: () => ({ online: true, since: 0 }),
        ...ctx,
    });
}

describe("calls in a DM: no mention needed, anyone may call (RTE-38)", () => {
    const table = [
        ["a stranger's plain message", dm(), { to: "mia", by: "default" }],
        ["a stranger's Companion handle", dm({ text: "Mia AI, help me" }), { to: "mia", by: "trigger" }],
        ["a stranger's #code (route who anyone)", dm({ text: "#code is broken" }), { to: "dev", by: "trigger" }],
        ["a stranger's #build (route who owner): no call", dm({ text: "#build now" }), { to: "mia", by: "default" }],
        [
            "the owner's #build from his other account",
            dm({ threadId: OWNER_OTHER, senderId: OWNER_OTHER, text: "#build now" }),
            { to: "dev", by: "trigger" },
        ],
    ];
    for (const [name, m, want] of table)
        it(name, () => {
            const d = on(m);
            assert.deepEqual({ to: d.to, by: d.by }, want);
        });
});

describe("a routed agent is called by its routes' triggers only (RTE-38)", () => {
    it("its short name calls nobody, from the owner either", () => {
        const owner = { threadId: OWNER_OTHER, senderId: OWNER_OTHER };
        for (const text of ["@dev look", "#dev look", "look #dev"]) {
            const d = on(dm({ ...owner, text }));
            assert.notEqual(d.to, "dev", text);
            assert.notEqual(d.by, "trigger", text);
        }
        // Its trigger word does.
        assert.equal(on(dm({ ...owner, text: "@build look" })).to, "dev");
    });

    it("a call name listed for the agent calls nobody; the Companion's still calls it", () => {
        const owner = { threadId: OWNER_OTHER, senderId: OWNER_OTHER };
        assert.notEqual(on(dm({ ...owner, text: "Builder, look" })).to, "dev");
        assert.notEqual(on(dm({ ...owner, text: "@Builder look" })).by, "trigger");
        const d = on(dm({ ...owner, text: "@Mia AI look" }));
        assert.deepEqual([d.to, d.by, d.text], ["mia", "trigger", "look"]);
    });

    it("the Companion's own short name is its address, not a call", () => {
        const d = on(dm({ text: "@mia hi" }));
        assert.deepEqual([d.to, d.by], ["mia", "default"]);
    });
});

describe("calls in a group: a real mention of the account first, unless the account sent it (RTE-38)", () => {
    const table = [
        ["#code without a mention: no call", grp({ text: "#code is broken" }), {}, { to: "mia", by: "default" }],
        [
            "@Account #code: the agent",
            grp({ text: "@Shop #code is broken" }),
            { mentions: tagA(5), bareText: "#code is broken" },
            { to: "dev", by: "trigger" },
        ],
        ["the handle without a mention: no call", grp({ text: "Mia AI, hi" }), {}, { to: "mia", by: "default" }],
        [
            "@Account + the handle: the Companion",
            grp({ text: "@Shop Mia AI, hi" }),
            { mentions: tagA(5), bareText: "Mia AI, hi" },
            { to: "mia", by: "trigger" },
        ],
        [
            "the account itself: the trigger alone",
            grp({ senderId: OWN_A, isSelf: true, text: "#build go" }),
            { ownCallsOnly: true },
            { to: "dev", by: "trigger" },
        ],
        [
            "the owner's other account: needs the mention too",
            grp({ senderId: OWNER_OTHER, text: "#build go" }),
            {},
            { to: "nobody", by: "own" },
        ],
        [
            "the owner's other account with @Account",
            grp({ senderId: OWNER_OTHER, text: "@Shop #build go" }),
            { mentions: tagA(5), bareText: "#build go" },
            { to: "dev", by: "trigger" },
        ],
    ];
    for (const [name, m, ctx, want] of table)
        it(name, () => {
            const d = on(m, ctx);
            assert.deepEqual({ to: d.to, by: d.by }, want);
        });

    it("a typed name that does not count is no call even when the default is the responder it names", () => {
        // The default is the Companion: before, a message naming it was still marked a call (`trigger`).
        const d = on(grp({ text: "#MiaAI are you there" }));
        assert.deepEqual([d.to, d.by], ["mia", "default"]);
    });

    it("a reply quoting a responder's tracked send still calls, mention or not", () => {
        const sentByOf = (id) => (id === "m-dev" ? { agent: "dev", at: "2026-12-22T00:00:00Z" } : null);
        const d = on(grp({ text: "thanks", replyTo: { msgId: "m-dev" } }), { sentByOf });
        assert.deepEqual([d.to, d.by], ["dev", "reply"]);
    });
});

describe("the owner's two accounts and their agents in one group (RTE-38, RTE-39)", () => {
    it("@A #code reaches A's agent; B, not mentioned, takes nothing", () => {
        const m = grp({ text: "@A #code fix it" });
        const ctx = { mentions: [{ uid: OWN_A, pos: 0, len: 2 }], bareText: "#code fix it" };
        const a = on(m, ctx);
        assert.deepEqual([a.to, a.by], ["dev", "trigger"]);
        const b = on(m, { ...ctx, ownId: OWN_B });
        assert.deepEqual([b.to, b.by], ["nobody", "elsewhere"]);
    });

    it("a message calling nobody: each account answers by its own rules", () => {
        const m = grp({ text: "anyone around?" });
        assert.deepEqual([on(m).to, on(m).by], ["mia", "default"]);
        assert.deepEqual([on(m, { ownId: OWN_B }).to, on(m, { ownId: OWN_B }).by], ["mia", "default"]);
    });
});

describe("mentions and @All (RTE-39)", () => {
    it("the defaults: a mention of the account does not call, another person's @All does", () => {
        assert.deepEqual({ ...MENTION_CALLS_DEFAULTS }, { self: false, all: true });
        assert.deepEqual(cfg().mentionCalls, { self: false, all: true });
        const mention = on(grp({ text: "@Shop hello" }), { mentions: tagA(5), bareText: "hello" });
        assert.deepEqual([mention.to, mention.by], ["mia", "default"], "Leave it to me: no call");
        const all = on(grp({ text: "@All meeting at 3" }), { mentions: ALL });
        assert.deepEqual([all.to, all.by], ["mia", "mention"]);
    });

    it("`self` on: a mention of the account calls the Companion", () => {
        const d = on(grp({ text: "@Shop hello" }), {
            cfg: cfg({ mentionCalls: { self: true } }),
            mentions: tagA(5),
            bareText: "hello",
        });
        assert.deepEqual([d.to, d.by], ["mia", "mention"]);
    });

    it("the owner's own @All never calls, from this account or another of his", () => {
        const own = on(grp({ senderId: OWN_A, isSelf: true, text: "@All meeting" }), {
            mentions: ALL,
            ownCallsOnly: true,
        });
        assert.deepEqual([own.to, own.by], ["nobody", "own"]);
        const other = on(grp({ senderId: OWNER_OTHER, text: "@All meeting" }), { mentions: ALL });
        assert.equal(other.to, "nobody");
        assert.notEqual(other.by, "mention");
    });

    it("`all` off: another person's @All calls nobody", () => {
        const d = on(grp({ text: "@All meeting" }), { cfg: cfg({ mentionCalls: { all: false } }), mentions: ALL });
        assert.notEqual(d.by, "mention");
    });
});

describe("the owner's quote (R1)", () => {
    const sentByOf = (id) => (id === "m-mia" ? { agent: "mia", at: "2026-12-22T00:00:00Z" } : null);
    it("in a DM, the account's own quote of the Companion's message is him answering the person: no call", () => {
        const d = on(dm({ senderId: OWN_A, isSelf: true, text: "yes, as it said", replyTo: { msgId: "m-mia" } }), {
            sentByOf,
            ownCallsOnly: true,
        });
        assert.deepEqual([d.to, d.by], ["nobody", "own"]);
    });

    it("an explicit call in that quote still calls", () => {
        const d = on(dm({ senderId: OWN_A, isSelf: true, text: "Mia AI, check this", replyTo: { msgId: "m-mia" } }), {
            sentByOf,
            ownCallsOnly: true,
        });
        assert.deepEqual([d.to, d.by], ["mia", "trigger"]);
    });

    it("in a group his quote of the Companion's own message still calls it (3.17.0 kept)", () => {
        const d = on(grp({ senderId: OWN_A, isSelf: true, text: "go on", replyTo: { msgId: "m-mia" } }), {
            sentByOf,
            ownCallsOnly: true,
        });
        assert.deepEqual([d.to, d.by], ["mia", "reply"]);
    });

    it("a stranger's DM quote of the Companion's message calls it", () => {
        const d = on(dm({ text: "and then?", replyTo: { msgId: "m-mia" } }), { sentByOf });
        assert.deepEqual([d.to, d.by], ["mia", "reply"]);
    });
});

describe("an agent turned off, an agent offline (RTE-37)", () => {
    const off = checkAgents(RAW_AGENTS.map((a) => (a.slug === "dev" ? { ...a, enabled: false } : a))).value;

    it("turned off: the Companion takes it with the call it was", () => {
        const d = on(dm({ text: "#code is broken" }), { agents: off });
        assert.deepEqual(
            { to: d.to, by: d.by, calledBy: d.calledBy, before: d.before, reason: d.reason },
            { to: "mia", by: "fallback", calledBy: "trigger", before: "dev", reason: "disabled" },
        );
    });

    it("turned off: the Companion comes before a default that is not an agent", () => {
        const d = on(dm({ text: "#code is broken" }), { agents: off, cfg: cfg({ default: { target: "human" } }) });
        assert.deepEqual([d.to, d.by], ["mia", "fallback"]);
    });

    it("offline: queued for it, the sender told it is away, nobody else answers", () => {
        const d = on(dm({ text: "#code is broken" }), { connectionOf: () => ({ online: false, since: 5 }) });
        assert.deepEqual([d.to, d.by, d.queued], ["dev", "trigger", true]);
        assert.equal(d.notice.away.agent, "dev");
    });
});

describe("voice and marks (RTE-39)", () => {
    const dev = checkAgents([{ ...RAW_AGENTS[1], voice: "me" }]).value[0];
    const mia = AGENTS[0];

    it("an agent's voice is checked, and an old mark setting maps when it has none", () => {
        assert.equal(dev.voice, "me");
        assert.equal(mia.voice, null);
        assert.match(checkAgents([{ ...RAW_AGENTS[1], voice: "loud" }]).error, /voice is not one of assistant, me/);
        assert.equal(agentVoice(mia, "shown"), "assistant");
        assert.equal(agentVoice(mia, "hidden"), "me");
        const display = (markDisplay) => checkAgents([{ ...RAW_AGENTS[1], markDisplay }]).value[0];
        assert.equal(agentVoice(display("everywhere"), "hidden"), "assistant");
        assert.equal(agentVoice(display("none"), "shown"), "me");
        assert.equal(agentVoice(display("owner"), "shown"), "me");
        // A voice set wins over the old fields.
        assert.equal(agentVoice({ ...display("none"), voice: "assistant" }, "hidden"), "assistant");
    });

    it("the owner always gets the assistant; a Behaviour group's voice wins over the agent's", () => {
        assert.equal(voiceFor(dev, { owner: true, group: { voice: "me" } }), "assistant");
        assert.equal(voiceFor(dev, {}), "me");
        assert.equal(voiceFor(mia, { group: { voice: "me" } }), "me");
        assert.equal(voiceFor(dev, { group: { voice: "assistant" } }), "assistant");
        assert.equal(voiceFor(dev, { group: {} }), "me", "a group without a voice: the agent's");
    });

    it("the mark follows the voice for the audience", () => {
        assert.equal(markFor(dev, {}), "");
        assert.equal(markFor(dev, { owner: true }), "🤖 Dev:");
        assert.equal(markFor(dev, { ownerChat: true }), "🤖 Dev:", "My Documents is the owner");
        assert.equal(markFor(dev, { group: { voice: "assistant" } }), "🤖 Dev:");
        assert.equal(markFor(mia, {}), "🤖 Mia AI:");
        assert.equal(markFor({ ...mia, mark: "[Mia]" }, { group: { voice: "assistant" } }), "[Mia]");
        assert.equal(markFor(mia, { group: { voice: "me" } }), "");
    });

    it("a Behaviour group takes a voice; the owner's group drops it", () => {
        const a = checkAccess({
            groups: [
                { id: "me", who: "owner", level: "full", voice: "me" },
                { id: "vip", who: "people", users: [VIP], level: "reply", voice: "assistant" },
                { id: "all", who: "everyone", level: "reply" },
            ],
        }).value;
        assert.equal(a.groups[0].voice, undefined);
        assert.equal(a.groups[1].voice, "assistant");
        assert.equal(a.groups[2].voice, undefined);
        assert.match(
            checkAccess({ groups: [{ id: "x", who: "everyone", level: "read", voice: "loud" }] }).error,
            /voice is not one of assistant, me/,
        );
    });
});

/** A runtime of account A with a fake session. */
function rig({ agents = RAW_AGENTS, routing = ROUTING, access = null, connectionOf = null } = {}) {
    const sent = [];
    let seq = 0;
    const api = {
        sendMessage: async (content, threadId) => {
            seq++;
            sent.push({ text: typeof content === "string" ? content : content.msg, threadId });
            return { message: { msgId: `s${seq}`, cliMsgId: `c${seq}` } };
        },
        getLabels: async () => ({ labelData: [] }),
        getOwnId: () => OWN_A,
        getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
    };
    const sentBy = createSentByStore(null);
    const routingNow = () =>
        resolveRouting({ policy: { routing: { ...routing, agents, ...(access ? { access } : {}) } }, log: () => {} });
    const runtime = createRouterRuntime({
        routingNow,
        getApi: () => api,
        ids: () => ({ ownId: OWN_A, send2meId: MYDOCS }),
        sentBy,
        lang: "en",
        presenceOf: () => ({ state: "listening" }),
        connectionOf: connectionOf ?? (() => ({ online: true, since: 0 })),
        now: () => Date.parse("2026-12-22T10:00:00Z"),
    });
    return { runtime, sent, sentBy };
}

describe("the runtime: the call each responder gets (call.by, call.before, call.voice)", () => {
    const ACCESS = {
        groups: [
            { id: "me", who: "owner", level: "full" },
            { id: "vip", who: "people", users: [VIP], level: "reply", voice: "assistant" },
            { id: "all", who: "everyone", level: "reply" },
        ],
    };
    const VOICED = RAW_AGENTS.map((a) => ({ ...a, voice: "me" }));

    it("a stranger gets each responder's own voice; a Behaviour group's voice wins; the owner always the assistant", async () => {
        const { runtime } = rig({ agents: VOICED, access: ACCESS });
        const stranger = await runtime.onIncoming(dm({ msgId: "m1", text: "#code broken" }));
        assert.deepEqual(
            [stranger.route.to, stranger.calls.dev.by, stranger.calls.dev.voice],
            ["dev", "trigger", "me"],
        );
        const vip = await runtime.onIncoming(dm({ msgId: "m2", threadId: VIP, senderId: VIP, text: "#code broken" }));
        assert.equal(vip.calls.dev.voice, "assistant");
        const owner = await runtime.onIncoming(
            dm({ msgId: "m3", threadId: OWNER_OTHER, senderId: OWNER_OTHER, text: "#build go" }),
        );
        assert.equal(owner.calls.dev.voice, "assistant");
    });

    it("an agent turned off: the Companion gets the call it was, with `before`", async () => {
        const { runtime } = rig({ agents: RAW_AGENTS.map((a) => (a.slug === "dev" ? { ...a, enabled: false } : a)) });
        const m = await runtime.onIncoming(dm({ msgId: "m4", text: "#code broken" }));
        assert.deepEqual([m.route.to, m.route.by, m.route.before], ["mia", "fallback", "dev"]);
        assert.deepEqual([m.calls.mia.by, m.calls.mia.before, m.calls.mia.voice], ["trigger", "dev", "assistant"]);
    });

    it("an agent offline: queued for it, the Companion writes the away notice, no call for it", async () => {
        const { runtime } = rig({ connectionOf: () => ({ online: false, since: 7 }) });
        const m = await runtime.onIncoming(dm({ msgId: "m5", text: "#code broken" }));
        assert.deepEqual([m.route.to, m.route.queued, m.route.absence?.notifier], ["dev", true, "mia"]);
        assert.equal(m.calls.mia.by, "absence");
        assert.equal(m.calls.dev.by, "trigger");
    });

    it("a connection bound to no agent sees every message, routed or not", async () => {
        const { runtime } = rig();
        const a = await runtime.onIncoming(dm({ msgId: "m6", text: "#code broken" }));
        const b = await runtime.onIncoming(dm({ msgId: "m7", text: "hello" }));
        assert.deepEqual([a.route.to, b.route.to], ["dev", "mia"]);
        const shown = runtime.viewFilter([a, b], { agent: null, credential: "apikey:aaaaaaaaaaaa" });
        assert.deepEqual(
            shown.map((m) => m.msgId),
            ["m6", "m7"],
        );
        // An agent still sees only its own (mine).
        const dev = { agent: { slug: "dev" }, credential: "apikey:ba9876543210" };
        assert.deepEqual(
            runtime.viewFilter([a, b], dev).map((m) => m.msgId),
            ["m6"],
        );
    });

    it("with routing off, a DM call of the Companion says so (`trigger`), a plain DM stays `companion`", async () => {
        const { runtime } = rig({ routing: { ...ROUTING, enabled: false } });
        const call = await runtime.onIncoming(dm({ msgId: "m8", text: "Mia AI, help" }));
        assert.equal(call.calls.mia.by, "trigger");
        const plain = await runtime.onIncoming(dm({ msgId: "m9", text: "hello" }));
        assert.equal(plain.calls.mia.by, "companion");
        assert.equal(plain.calls.mia.voice, "assistant");
    });

    it("@agents lists the route triggers and the Companion's call words, never the short names", async () => {
        const { runtime, sent } = rig();
        assert.equal(await runtime.onOwn(dm({ isSelf: true, text: "@agents" }), { byAgent: false }), "answered");
        const text = sent.at(-1).text;
        assert.equal(sent.at(-1).threadId, MYDOCS);
        assert.match(text, /Dev \(build · @ or #; code · #\)/);
        assert.match(text, /Mia AI \(mia ai · @ or #\)/);
        assert.doesNotMatch(text, /@dev|@mia/);
    });
});

describe("callWordsOf and the @agents text", () => {
    it("groups the words by their forms, once each", () => {
        assert.deepEqual(callWordsOf("dev", cfg()), [
            { words: ["build"], forms: ["@", "#"] },
            { words: ["code"], forms: ["#"] },
        ]);
        assert.deepEqual(callWordsOf("dev", cfg(), { companion: false }).length, 2);
        assert.deepEqual(callWordsOf("mia", cfg()), [], "a Companion's names count only as the Companion");
        assert.deepEqual(callWordsOf("mia", cfg(), { companion: true }), [{ words: ["mia ai"], forms: ["@", "#"] }]);
    });

    it("an agent with no trigger says so", () => {
        const text = agentsListText(
            [{ slug: "dev", name: "Dev", presence: { state: "listening" } }],
            "vi",
            cfg({ routes: [] }),
        );
        assert.match(text, /Dev \(chưa có từ gọi\): đang nghe/);
    });
});
