/**
 * The call model (3.9.0): a call is the permission. The `routing.access` block and the caller's level
 * (src/core/access.js), the one access decision every tool and list uses, the open calls and their safety stop
 * (src/mcp/calls.js), and the runtime: who gets a call, its level, `done` and `@end`, the owner's own messages, the
 * Companion with routing off, and the saved state (routing-state.json v1 read into v2).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    callerLevel,
    checkAccess,
    decideAccess,
    levelAllows,
    lowestLevel,
    ownerLevelOf,
} from "../../src/core/access.js";
import { checkRouting, createRoutingMemory, decide, isOwnerSender } from "../../src/core/message-router.js";
import { checkAgents } from "../../src/core/routing-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { writeSealedJson, scopeOfDir } from "../../src/core/keystore/index.js";
import { CALL_IDLE_MS, CALL_MAX_MS, createCalls } from "../../src/mcp/calls.js";
import { ROUTING_STATE_FILE, createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { accessRefusal, toolNeed } from "../../src/mcp/routed-threads.js";
import { createEngineIds, ownMessageOrigin } from "../../src/mcp/self-messages.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const OWNER = "9001";
const CUSTOMER = "5001";
const FRIEND = "5002";
const STRANGER = "5003";
const MYDOCS = "9009";
const GROUP = "g1";
const T0 = Date.parse("2026-12-06T10:00:00Z");

const ACCESS = {
    groups: [
        { id: "me", who: "owner", level: "full" },
        { id: "friends", who: "people", users: [FRIEND], level: "reply" },
        { id: "team", who: "groups", groups: [GROUP], level: "read" },
    ],
    default: "none",
};

describe("routing.access: the Behaviour levels", () => {
    it("is checked and normalized, and is a live policy key", () => {
        const ok = checkAccess(ACCESS);
        assert.equal(ok.error, undefined);
        assert.equal(ok.value.groups.length, 3);
        assert.deepEqual(ok.value.groups[1].users, [FRIEND]);
        assert.equal(checkAccess({ groups: [] }).value.default, "read", "a caller no group matches: read when unset");
        assert.match(checkAccess({ groups: [{ id: "x", who: "owner", level: "admin" }] }).error, /level/);
        assert.match(checkAccess({ groups: [{ id: "x", who: "boss", level: "read" }] }).error, /who/);
        assert.match(checkAccess({ groups: [], extra: 1 }).error, /unknown field/);
        assert.match(
            checkAccess({
                groups: [
                    { id: "a", who: "everyone", level: "read" },
                    { id: "a", who: "everyone", level: "read" },
                ],
            }).error,
            /twice/,
        );
        assert.deepEqual(validatePolicy({ routing: { access: ACCESS } }).errors, []);
        assert.equal(validatePolicy({ routing: { access: { groups: "x" } } }).errors[0].key, "routing.access");
    });

    it("gives each caller its group's level: the owner, people, groups, then the default", () => {
        const a = checkAccess(ACCESS).value;
        assert.deepEqual(callerLevel(a, { owner: true }), { level: "full", group: "me" });
        assert.deepEqual(callerLevel(a, { owner: false, userId: FRIEND, threadId: FRIEND }), {
            level: "reply",
            group: "friends",
        });
        assert.equal(callerLevel(a, { owner: false, userId: STRANGER, threadId: GROUP }).level, "read");
        assert.deepEqual(callerLevel(a, { owner: false, userId: STRANGER, threadId: STRANGER }), {
            level: "none",
            group: null,
        });
        // A phone in a group matches the ids this account sees for it.
        const byPhone = checkAccess({
            groups: [{ id: "p", who: "people", phones: ["0901234567"], level: "full" }],
        }).value;
        const idsForPhones = (phones) => new Set(phones.includes("0901234567") ? [STRANGER] : []);
        assert.equal(callerLevel(byPhone, { owner: false, userId: STRANGER, idsForPhones }).level, "full");
        // No block: the owner is full, anyone else reply (answered there, nothing beyond); an owner group missing: full.
        assert.equal(callerLevel(null, { owner: false, userId: STRANGER }).level, "reply");
        assert.equal(callerLevel(null, { owner: true }).level, "full");
        assert.equal(ownerLevelOf(checkAccess({ groups: [], default: "none" }).value), "full");
        assert.equal(ownerLevelOf(checkAccess({ groups: [{ id: "o", who: "owner", level: "reply" }] }).value), "reply");
    });

    it("orders the levels none < read < reply < full", () => {
        assert.equal(levelAllows("reply", "read"), true);
        assert.equal(levelAllows("read", "reply"), false);
        assert.equal(levelAllows("none", "read"), false);
        assert.equal(lowestLevel("full", "read", "reply"), "read");
    });
});

describe("decideAccess: one decision for every tool and list", () => {
    const call = (o) => ({ id: "c000000000001", threadId: CUSTOMER, owner: false, level: "reply", ...o });

    it("no open call: the connection acts for the owner, anywhere, at the owner's level", () => {
        const d = decideAccess({ calls: [], threadId: STRANGER, need: "full", ownerLevel: "full" });
        assert.equal(d.ok, true);
        assert.deepEqual(d.actingFor, {
            owner: true,
            callId: null,
            level: "full",
            group: null,
            callerId: null,
            threadId: null,
        });
        const limited = decideAccess({ calls: [], threadId: null, need: "full", ownerLevel: "reply" });
        assert.deepEqual([limited.ok, limited.code], [false, "CALLER_LEVEL"]);
    });

    it("in the call's conversation: the caller's level", () => {
        const c = call({ level: "read", callerId: CUSTOMER, group: null });
        const read = decideAccess({ calls: [c], threadId: CUSTOMER, need: "read", ownerLevel: "full" });
        assert.deepEqual([read.ok, read.actingFor.callId, read.actingFor.callerId], [true, c.id, CUSTOMER]);
        const send = decideAccess({ calls: [c], threadId: CUSTOMER, need: "reply", ownerLevel: "full" });
        assert.deepEqual([send.ok, send.code], [false, "CALLER_LEVEL"]);
        // An owner's call there: the owner's level.
        const own = decideAccess({
            calls: [call({ owner: true, level: "full" })],
            threadId: CUSTOMER,
            need: "full",
            ownerLevel: "reply",
        });
        assert.deepEqual([own.ok, own.code], [false, "CALLER_LEVEL"]);
    });

    it("rule 5: outside the call, an owner's or a full caller's rule reaches on, anyone else's nothing; the lowest wins", () => {
        const customer = call({ level: "reply" });
        const out = decideAccess({ calls: [customer], threadId: STRANGER, need: "read", ownerLevel: "full" });
        assert.deepEqual([out.ok, out.code], [false, "OUTSIDE_CALL"]);
        const account = decideAccess({ calls: [customer], threadId: null, need: "read", ownerLevel: "full" });
        assert.equal(account.code, "OUTSIDE_CALL", "an account-wide call is outside every call");
        const owner = call({ id: "c000000000002", owner: true, level: "full", threadId: OWNER });
        assert.equal(decideAccess({ calls: [owner], threadId: STRANGER, need: "full", ownerLevel: "full" }).ok, true);
        const full = call({ id: "c000000000003", level: "full", threadId: FRIEND });
        assert.equal(decideAccess({ calls: [full], threadId: STRANGER, need: "full", ownerLevel: "full" }).ok, true);
        assert.equal(
            decideAccess({ calls: [owner, customer], threadId: STRANGER, need: "read", ownerLevel: "full" }).code,
            "OUTSIDE_CALL",
            "the customer's call keeps it out until it closes",
        );
        // Naming the call narrows the check to it.
        const named = decideAccess({
            calls: [owner, customer],
            callId: owner.id,
            threadId: STRANGER,
            need: "read",
            ownerLevel: "full",
        });
        assert.deepEqual([named.ok, named.actingFor.callId], [true, owner.id]);
        const gone = decideAccess({
            calls: [customer],
            callId: "c0000000000ff",
            threadId: CUSTOMER,
            need: "read",
            ownerLevel: "full",
        });
        assert.equal(gone.code, "CALL_CLOSED");
    });

    it("a send to My Documents is always allowed (telling the owner); reading it follows rule 5", () => {
        const c = call({ level: "reply" });
        assert.equal(
            decideAccess({ calls: [c], threadId: MYDOCS, need: "reply", ownerLevel: "full", ownChat: true }).ok,
            true,
        );
        assert.equal(
            decideAccess({ calls: [c], threadId: MYDOCS, need: "read", ownerLevel: "full", ownChat: true }).code,
            "OUTSIDE_CALL",
        );
    });

    it("every tool names what it needs, and its conversations are checked", () => {
        assert.equal(toolNeed("zalo_get_history"), "read");
        assert.equal(toolNeed("zalo_send_message"), "reply");
        assert.equal(toolNeed("zalo_conversation", { action: "typing" }), "reply");
        assert.equal(toolNeed("zalo_friend", { action: "remove" }), "full");
        assert.equal(toolNeed("zalo_friend", { action: "find" }), "read");
        const seen = [];
        const check = (t, need) => {
            seen.push([t, need]);
            return t === CUSTOMER ? { ok: true } : { ok: false, code: "OUTSIDE_CALL", message: "no" };
        };
        const look = { messageThread: () => null, pollThreads: () => [], reminderThreads: () => [] };
        assert.equal(accessRefusal("zalo_get_history", { threadId: CUSTOMER }, { check, look }), null);
        assert.match(accessRefusal("zalo_get_history", { threadId: STRANGER }, { check, look }), /^OUTSIDE_CALL/);
        assert.match(accessRefusal("zalo_lookup_user", { phone: "0901234567" }, { check, look }), /^OUTSIDE_CALL/);
        assert.deepEqual(seen.at(-1), [null, "read"], "a lookup is account-wide");
        assert.equal(accessRefusal("zalo_get_messages", {}, { check, look }), null, "the own view is filtered instead");
    });
});

describe("the open calls", () => {
    it("open one per responder, conversation and caller; close by done, by conversation, or the safety stop", () => {
        let t = T0;
        const closed = [];
        const calls = createCalls({ now: () => t, onClose: (c, why) => closed.push([c.id, why]) });
        const a = calls.open({
            responder: "dev",
            threadId: CUSTOMER,
            callerId: CUSTOMER,
            owner: false,
            level: "reply",
            msgId: "m1",
        });
        assert.match(a.id, /^c[0-9a-f]{12}$/);
        const again = calls.open({
            responder: "dev",
            threadId: CUSTOMER,
            callerId: CUSTOMER,
            owner: false,
            level: "read",
            msgId: "m2",
        });
        assert.equal(again.id, a.id, "the same caller keeps the call going");
        assert.equal(again.level, "read", "at the latest message's level");
        assert.deepEqual(again.msgIds, ["m1", "m2"]);
        const b = calls.open({ responder: "dev", threadId: FRIEND, callerId: FRIEND, owner: false, level: "reply" });
        assert.equal(calls.ofResponder("dev").length, 2);
        assert.deepEqual(
            calls.close("dev", { threadId: FRIEND }).map((c) => c.id),
            [b.id],
        );
        // The safety stop: idle for CALL_IDLE_MS.
        t += CALL_IDLE_MS - 1;
        calls.touch(a.id);
        t += CALL_IDLE_MS - 1;
        assert.ok(calls.get(a.id), "touched: still open");
        t += 2;
        assert.equal(calls.get(a.id), null);
        assert.deepEqual(closed, [
            [b.id, "done"],
            [a.id, "safety"],
        ]);
        // At the latest CALL_MAX_MS after it opened, however busy.
        const c = calls.open({ responder: "ai", threadId: CUSTOMER, callerId: CUSTOMER, owner: false, level: "full" });
        for (let i = 0; i < CALL_MAX_MS / (10 * 60_000); i++) {
            t += 10 * 60_000;
            calls.touch(c.id);
        }
        assert.equal(calls.get(c.id), null);
    });

    it("a snapshot restores what has not expired", () => {
        let t = T0;
        const one = createCalls({ now: () => t });
        const c = one.open({ responder: "dev", threadId: CUSTOMER, callerId: CUSTOMER, owner: false, level: "read" });
        const snap = one.snapshot();
        t += 60_000;
        const two = createCalls({ now: () => t });
        two.restore(snap);
        assert.equal(two.get(c.id)?.level, "read");
        t += CALL_IDLE_MS;
        const three = createCalls({ now: () => t });
        three.restore(snap);
        assert.equal(three.get(c.id), null);
    });
});

const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
];
const ROUTING = {
    enabled: true,
    owners: [OWNER],
    routes: [{ id: "pm", target: "dev", match: { trigger: { word: "#pm", who: "anyone" } } }],
    default: { target: "ai" },
    access: ACCESS,
};
const msg = (o) => ({ threadId: CUSTOMER, threadType: "dm", senderId: CUSTOMER, text: "hello", type: "text", ...o });
const dev = { agent: checkAgents(AGENTS).value[1] };
const ai = { agent: checkAgents(AGENTS).value[0] };

function rig(routing = ROUTING, { accountDir = null, now = () => T0 } = {}) {
    const sent = [];
    const api = {
        sendMessage: async (content, threadId) => {
            sent.push({ threadId });
            return { message: { msgId: `s${sent.length}`, cliMsgId: `x${sent.length}` } };
        },
        getLabels: async () => ({ labelData: [] }),
    };
    const runtime = createRouterRuntime({
        routingNow: () => resolveRouting({ policy: { routing: { ...routing, agents: AGENTS } } }),
        getApi: () => api,
        ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
        presenceOf: () => ({ state: "listening" }),
        accountDir,
        now,
        lang: "en",
    });
    return { runtime, sent };
}

describe("the runtime: calls open, act and close", () => {
    it("a routed message opens its responder's call at the caller's level; the call is its permission", async () => {
        const { runtime } = rig();
        // No call yet: Dev acts for the owner, anywhere.
        assert.equal(runtime.access(dev, STRANGER, "full").ok, true);
        const m = await runtime.onIncoming(msg({ msgId: "m1", text: "#pm the report" }));
        assert.deepEqual([m.route.to, m.calls.dev.level, m.calls.dev.owner], ["dev", "none", false]);
        // The customer's rule is `none` (the default here): nothing in that conversation; elsewhere the call is only
        // observation and binds nothing (owner, 2026-12-09).
        assert.equal(runtime.access(dev, CUSTOMER, "read").code, "CALLER_LEVEL");
        assert.equal(runtime.access(dev, STRANGER, "read").ok, true);
        // A friend's call at `reply`.
        const f = await runtime.onIncoming(msg({ msgId: "m2", threadId: FRIEND, senderId: FRIEND, text: "#pm hi" }));
        assert.equal(f.calls.dev.level, "reply");
        assert.equal(runtime.access(dev, FRIEND, "reply", { callId: f.calls.dev.id }).ok, true);
        assert.equal(runtime.access(dev, FRIEND, "full", { callId: f.calls.dev.id }).code, "CALLER_LEVEL");
        // Done: the calls close and Dev acts for the owner again.
        assert.equal(runtime.done(dev, {}).length, 2);
        assert.equal(runtime.access(dev, STRANGER, "full").ok, true);
        const events = (await runtime.serve({ action: "events" })).events.map((e) => e.kind);
        assert.deepEqual(
            events.filter((k) => k.startsWith("call")),
            ["callOpened", "callOpened", "callClosed", "callClosed"],
        );
        assert.deepEqual((await runtime.serve({ action: "calls" })).calls, []);
    });

    it("each viewer sees its own call on a message, never another's; a call that ended opens again when read", async () => {
        const { runtime } = rig({ ...ROUTING, routes: [{ ...ROUTING.routes[0], observers: ["ai"] }] });
        const m = await runtime.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND, text: "#pm x" }));
        assert.deepEqual(Object.keys(m.calls).sort(), ["ai", "dev"]);
        assert.equal(m.calls.ai.level, "read", "an observer's call is capped at read");
        const [forDev] = runtime.viewFilter([m], dev);
        assert.equal(forDev.calls, undefined);
        assert.equal(forDev.call.id, m.calls.dev.id);
        runtime.done(dev, {});
        const [later] = runtime.viewFilter([m], dev);
        assert.notEqual(later.call.id, m.calls.dev.id, "a new call");
        assert.equal(runtime.callsOf(dev).length, 1);
    });

    it("the owner's @end closes every call in that conversation", async () => {
        const { runtime } = rig();
        await runtime.onIncoming(msg({ msgId: "m1", threadId: OWNER, senderId: OWNER, text: "#pm look" }));
        assert.equal(runtime.callsOf(dev).length, 1);
        const end = await runtime.onIncoming(msg({ msgId: "m2", threadId: OWNER, senderId: OWNER, text: "@end" }));
        assert.equal(end.route.by, "end");
        assert.equal(runtime.callsOf(dev).length, 0);
    });

    it("an agent that leaves the account loses its calls", async () => {
        let agents = AGENTS;
        const runtime = createRouterRuntime({
            routingNow: () => resolveRouting({ policy: { routing: { ...ROUTING, agents } } }),
            getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
            ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
            presenceOf: () => ({ state: "listening" }),
            now: () => T0,
        });
        await runtime.onIncoming(msg({ msgId: "m1", text: "#pm x" }));
        assert.equal(runtime.calls.list().length, 1);
        agents = [AGENTS[0]];
        runtime.access(ai, CUSTOMER, "read");
        assert.equal(runtime.calls.list().length, 0);
    });

    it("the owner's own message typed on a device reaches a responder only when it calls one", async () => {
        const { runtime } = rig();
        const own = (o) => msg({ isSelf: true, senderId: OWN_ID, ...o });
        assert.equal(
            await runtime.onIncoming(own({ msgId: "o1", text: "thanks, sending it now" }), { own: true }),
            null,
        );
        const call = await runtime.onIncoming(own({ msgId: "o2", text: "#pm draft a reply" }), { own: true });
        assert.deepEqual([call.route.to, call.calls.dev.owner, call.calls.dev.level], ["dev", true, "full"]);
        // Routing off too.
        const off = rig({ ...ROUTING, enabled: false }).runtime;
        const o = await off.onIncoming(own({ msgId: "o3", text: "#pm x" }), { own: true });
        assert.equal(o.route.to, "dev");
        assert.equal(await off.onIncoming(own({ msgId: "o4", text: "ok" }), { own: true }), null);
    });

    it("with routing off, the account's Companion still gets a call for every message", async () => {
        const { runtime } = rig({ ...ROUTING, enabled: false });
        const m = await runtime.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND }));
        assert.equal(m.route, undefined);
        assert.deepEqual([m.calls.ai.level, m.calls.ai.by], ["reply", "companion"]);
        assert.equal(runtime.access(ai, STRANGER, "read").code, "OUTSIDE_CALL");
    });

    it("a hand-off (pass) lifts read to reply", async () => {
        const { runtime } = rig({ ...ROUTING, enabled: false, access: { groups: [], default: "read" } });
        const r = await runtime.serve({ action: "pass", threadId: CUSTOMER, msgId: "m1", to: "dev", threadType: "dm" });
        assert.equal(r.passed, true);
        const c = runtime.callsOf(dev)[0];
        assert.ok(c, "the hand-off opened Dev's call");
        assert.equal(c.level, "reply");
    });
});

describe("open calls never lock a connection out (owner, 2026-12-09: available any time)", () => {
    const call = (o) => ({ id: "c000000000001", threadId: CUSTOMER, owner: false, level: "reply", ...o });
    const agents = checkAgents(AGENTS).value;
    // The Companion's own connection (its key), an AI run through it, and the owner's OAuth connection to it.
    const runtimeConn = { credential: "apikey:0123456789ab", agent: agents[0] };
    const oauth = { credential: "oauth:claudeapp/g1", agent: agents[0], ownerConfirmed: true };
    const oauth2 = { credential: "oauth:claudeapp/g2", agent: agents[0], ownerConfirmed: true };

    it("a call at read or none is observation: it binds nothing outside its conversation, unless named", () => {
        for (const level of ["read", "none"]) {
            const c = call({ level });
            const out = decideAccess({ calls: [c], threadId: STRANGER, need: "full", ownerLevel: "full" });
            assert.deepEqual([out.ok, out.actingFor.owner, out.actingFor.callId], [true, true, null], level);
            const named = decideAccess({
                calls: [c],
                callId: c.id,
                threadId: STRANGER,
                need: "read",
                ownerLevel: "full",
            });
            assert.equal(named.code, "OUTSIDE_CALL", `${level}: naming the call makes it that call's`);
        }
        // In its own conversation it still gives its level.
        const here = decideAccess({
            calls: [call({ level: "read" })],
            threadId: CUSTOMER,
            need: "reply",
            ownerLevel: "full",
        });
        assert.equal(here.code, "CALLER_LEVEL");
        // A reply-level caller still keeps the responder out elsewhere (rule 5).
        assert.equal(
            decideAccess({ calls: [call()], threadId: STRANGER, need: "read", ownerLevel: "full" }).code,
            "OUTSIDE_CALL",
        );
    });

    it("the bug: two read calls the router opened on the Companion do not refuse the owner's OAuth connection", async () => {
        const { runtime } = rig({ ...ROUTING, enabled: false, access: { groups: [], default: "read" } });
        await runtime.onIncoming(msg({ msgId: "m1" }));
        await runtime.onIncoming(msg({ msgId: "m2", threadId: STRANGER, senderId: STRANGER }));
        assert.deepEqual(
            runtime.calls.list().map((c) => [c.responder, c.level]),
            [
                ["ai", "read"],
                ["ai", "read"],
            ],
        );
        for (const who of [oauth, runtimeConn]) {
            const d = runtime.access(who, FRIEND, "reply");
            assert.deepEqual([d.ok, d.actingFor.owner], [true, true], who.credential);
        }
        assert.equal(runtime.access(oauth, null, "read").ok, true, "account-wide work too");
    });

    it("a call binds the connection that picked it up, never another connection of the same agent", async () => {
        const { runtime } = rig({ ...ROUTING, enabled: false, access: { groups: [], default: "reply" } });
        const m = await runtime.onIncoming(msg({ msgId: "m1" }));
        assert.equal(m.calls.ai.level, "reply");
        // Nobody picked it up yet: it binds the agent's own connection (where its messages are handed), not the OAuth one.
        assert.equal(runtime.access(runtimeConn, STRANGER, "read").code, "OUTSIDE_CALL");
        assert.equal(
            runtime.access(oauth, STRANGER, "read").ok,
            true,
            "an owner-confirmed connection acts for the owner",
        );
        assert.equal(runtime.callsOf(oauth).length, 0);
        // The OAuth connection reads the message: the call is its own now, and the other connections are free.
        const [seen] = runtime.viewFilter([m], oauth);
        assert.equal(seen.call.id, m.calls.ai.id);
        assert.equal(runtime.access(oauth, STRANGER, "read").code, "OUTSIDE_CALL");
        assert.equal(runtime.access(oauth, CUSTOMER, "reply").ok, true);
        assert.equal(runtime.access(oauth2, STRANGER, "read").ok, true, "another grant of the same agent");
        assert.equal(runtime.access(runtimeConn, STRANGER, "read").ok, true, "the call left the runtime's connection");
        // A call named by a connection is picked up by it.
        const named = runtime.access(oauth2, CUSTOMER, "reply", { callId: m.calls.ai.id });
        assert.equal(named.ok, true);
        assert.equal(runtime.access(oauth2, STRANGER, "read").code, "OUTSIDE_CALL");
        // Done closes it for every connection.
        runtime.done(oauth, {});
        assert.equal(runtime.access(oauth2, STRANGER, "read").ok, true);
    });

    it("an OAuth grant the owner approved for the agent is owner-confirmed; another credential is not", () => {
        const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents: AGENTS } } });
        const confirmed = resolveCaller({ credential: "oauth:claudeapp/g1", agent: "ai" }, routing);
        assert.deepEqual([confirmed.agent?.slug, confirmed.ownerConfirmed], ["ai", true]);
        assert.equal(resolveCaller({ credential: "apikey:0123456789ab" }, routing).ownerConfirmed, undefined);
    });
});

describe("decide: calls without the account's tag, the owner list, the bot route", () => {
    const agents = checkAgents(AGENTS).value;
    const cfg = checkRouting({
        ...ROUTING,
        owners: [OWNER, "bot:shop:u9"],
        routes: [...ROUTING.routes, { id: "groups", target: "nobody", match: { threadType: "group" } }],
    }).value;
    const base = { cfg, agents, presenceOf: () => ({ state: "listening" }) };

    it("a call in a group needs no tag; with a tag the call is read after it", () => {
        const g = msg({ threadType: "group", threadId: GROUP, text: "#pm the report" });
        assert.deepEqual([decide(g, base).to, decide(g, base).by], ["dev", "trigger"]);
        const tagged = decide(msg({ threadType: "group", threadId: GROUP, text: "@Shop #pm x" }), {
            ...base,
            mentionsMe: true,
            bareText: "#pm x",
        });
        assert.equal(tagged.to, "dev");
        assert.equal(decide(msg({ threadType: "group", threadId: GROUP, text: "hi all" }), base).to, "nobody");
    });

    it("the owner list takes a bot sender (`bot:<name>:<id>`) beside user ids", () => {
        assert.deepEqual(cfg.owners, [OWNER, "bot:shop:u9"]);
        const botMsg = { threadId: "zb:shop:u9", senderId: "u9", channel: { kind: "bot", bot: "shop" } };
        assert.equal(isOwnerSender(botMsg, { cfg }), true);
        assert.equal(isOwnerSender({ ...botMsg, senderId: "u8" }, { cfg }), false);
        assert.equal(isOwnerSender({ senderId: OWNER, threadId: OWNER }, { cfg }), true);
    });

    it("a bot's handler is a route after the calls and the table, before the default", () => {
        const b = (text) =>
            msg({ threadId: "zb:shop:u1", senderId: "u1", text, channel: { kind: "bot", bot: "shop" } });
        assert.equal(decide(b("#pm x"), { ...base, botTarget: "ai" }).by, "trigger");
        assert.deepEqual(
            [decide(b("hi"), { ...base, botTarget: "dev" }).to, decide(b("hi"), { ...base, botTarget: "dev" }).by],
            ["dev", "bot"],
        );
    });

    it("claims and isolation are accepted and ignored", () => {
        assert.equal(checkRouting({ ...ROUTING, claims: true, isolation: true }).error, undefined);
        assert.deepEqual(validatePolicy({ routing: { claims: true, isolation: true } }).errors, []);
    });
});

describe("the own-message flag", () => {
    it("tells the engine's own sends from the owner's device by client id, the agents' record and sentBy", async () => {
        let t = T0;
        const engineIds = createEngineIds({ now: () => t, ttlMs: 60_000 });
        engineIds.note(777);
        assert.equal(await ownMessageOrigin({ msgId: "m1", cliMsgId: "777" }, { engineIds }), "engine");
        assert.equal(await ownMessageOrigin({ msgId: "m2", cliMsgId: "778" }, { engineIds }), "device");
        const sentBy = { lookup: ({ msgId }) => (msgId === "m3" ? { agent: "dev" } : null) };
        assert.equal(await ownMessageOrigin({ msgId: "m3", cliMsgId: "1" }, { engineIds, sentBy }), "engine");
        const agentSends = { wasSentByAgent: async (m) => m.msgId === "m4" };
        assert.equal(await ownMessageOrigin({ msgId: "m4" }, { agentSends }), "engine");
        t += 60_001;
        assert.equal(await ownMessageOrigin({ msgId: "m1", cliMsgId: "777" }, { engineIds }), "device", "forgotten");
    });
});

describe("routing-state.json", () => {
    const dirOf = () => {
        mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
        return mkdtempSync(join(SANDBOX_CONFIG_DIR, "routing-"));
    };

    it("v2 keeps the open calls and the routed messages across a restart", async () => {
        const dir = dirOf();
        let t = T0;
        const first = rig(ROUTING, { accountDir: dir, now: () => t }).runtime;
        const m = await first.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND, text: "#pm x" }));
        first.flush();
        t += 60_000;
        const again = rig(ROUTING, { accountDir: dir, now: () => t }).runtime;
        assert.equal(
            again.callsOf(dev)[0]?.id,
            m.calls.dev.id,
            "a restart never turns a caller's call into the owner's rights",
        );
        assert.equal(again.memory.routedMessage("m1")?.agent, "dev");
    });

    it("v1 (3.8) is read: routed messages and the staff inbox kept, the permanent grants and claims dropped", () => {
        const dir = dirOf();
        const until = T0 + 3600_000;
        writeSealedJson(
            join(dir, ROUTING_STATE_FILE),
            scopeOfDir(dir),
            { kind: "routing-state", use: "boot" },
            {
                v: 1,
                routed: [
                    ["dev", [[CUSTOMER, until]]],
                    ["staff:lan", [[FRIEND, until]]],
                ],
                routedMsgs: [["m9", { agent: "dev", at: new Date(T0).toISOString(), until }]],
                claims: [[CUSTOMER, { agent: "dev", until }]],
            },
        );
        const { runtime } = rig(ROUTING, { accountDir: dir });
        assert.equal(runtime.memory.routedMessage("m9")?.agent, "dev");
        assert.equal(runtime.memory.staffHas("staff:lan", FRIEND), true);
        assert.deepEqual(runtime.callsOf(dev), [], "no call comes from a 3.8 grant");
        assert.equal(runtime.access(dev, STRANGER, "full").ok, true);
    });

    it("the memory alone restores nothing from an unknown version", () => {
        const m = createRoutingMemory({ now: () => T0 });
        m.restore({ v: 9, routedMsgs: [["m1", { agent: "dev", until: T0 + 1 }]] });
        assert.equal(m.routedMessage("m1"), null);
    });
});
