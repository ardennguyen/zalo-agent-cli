/**
 * Who may do what: the owner's Behaviour rules, and nothing else (owner, 2026-12-09: no conversation is assigned,
 * claimed or owned; nothing opens, binds, expires or closes). The `routing.access` block and the caller's level
 * (src/core/access.js), the one stateless access decision every tool and list uses, and the runtime: each message
 * carries its sender's rule (`calls.<slug>`, `call`), a tool call naming it (`forMsgId`) is decided by that rule with
 * the rule-5 containment, a connection naming no message acts as the owner only when it is the owner's, the hand-off
 * lifts nothing, and routing-state.json keeps no access (v3; v2 and v1 read).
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
import { readSealedJson, writeSealedJson, scopeOfDir } from "../../src/core/keystore/index.js";
import { ROUTING_STATE_FILE, createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { isOwnerPrincipal, resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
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
const STATE_SPEC = { kind: "routing-state", use: "boot" };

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

describe("decideAccess: one stateless decision for every tool and list", () => {
    const sender = (o) => ({ msgId: "m1", threadId: CUSTOMER, owner: false, level: "reply", callerId: CUSTOMER, ...o });
    const rules = { [FRIEND]: { level: "reply", group: "friends" }, [GROUP]: { level: "read", group: "team" } };
    const ruleOf = (t) => rules[t] ?? { level: "none", group: null };

    it("an owner connection naming no message acts for the owner, anywhere, at the owner's level", () => {
        const d = decideAccess({ threadId: STRANGER, need: "full", ownerLevel: "full" });
        assert.equal(d.ok, true);
        assert.deepEqual(d.actingFor, {
            owner: true,
            callId: null,
            forMsgId: null,
            level: "full",
            group: null,
            callerId: null,
            threadId: null,
        });
        const limited = decideAccess({ threadId: null, need: "full", ownerLevel: "reply" });
        assert.deepEqual([limited.ok, limited.code], [false, "CALLER_LEVEL"]);
    });

    it("any other connection naming no message: lookups and names only, never a conversation's content", () => {
        const o = { ownerConnection: false, ownerLevel: "full", ruleOf };
        // No conversation's content and no send, whatever the rule for the people there (FOR_MSG_REQUIRED).
        for (const [threadId, need] of [
            [FRIEND, "read"],
            [FRIEND, "reply"],
            [GROUP, "read"],
            [STRANGER, "read"],
        ])
            assert.equal(decideAccess({ ...o, threadId, need }).code, "FOR_MSG_REQUIRED", `${threadId} ${need}`);
        // A list of conversations shows the names the rules let it read.
        const friend = decideAccess({ ...o, threadId: FRIEND, need: "read", listing: true });
        assert.deepEqual(friend.actingFor, {
            owner: false,
            callId: null,
            forMsgId: null,
            level: "reply",
            group: "friends",
            callerId: null,
            threadId: FRIEND,
        });
        assert.equal(decideAccess({ ...o, threadId: GROUP, need: "read", listing: true }).ok, true);
        assert.equal(decideAccess({ ...o, threadId: STRANGER, need: "read", listing: true }).code, "CALLER_LEVEL");
        assert.equal(decideAccess({ ...o, threadId: FRIEND, need: "reply", listing: true }).code, "FOR_MSG_REQUIRED");
        // Account-wide: look things up, never change the account.
        assert.deepEqual(decideAccess({ ...o, threadId: null, need: "read" }).actingFor.level, "read");
        assert.equal(decideAccess({ ...o, threadId: null, need: "full" }).code, "FOR_MSG_REQUIRED");
    });

    it("a tool call naming a message: that sender's level in his conversation", () => {
        const s = sender({ level: "read" });
        const read = decideAccess({ sender: s, threadId: CUSTOMER, need: "read", ownerLevel: "full" });
        assert.deepEqual(read.actingFor, {
            owner: false,
            callId: null,
            forMsgId: "m1",
            level: "read",
            group: null,
            callerId: CUSTOMER,
            threadId: CUSTOMER,
        });
        const send = decideAccess({ sender: s, threadId: CUSTOMER, need: "reply", ownerLevel: "full" });
        assert.deepEqual([send.ok, send.code], [false, "CALLER_LEVEL"]);
        // The owner's message: the owner's level, also on a connection that is not the owner's.
        const own = sender({ owner: true, level: "full" });
        const limited = decideAccess({
            sender: own,
            ownerConnection: false,
            threadId: CUSTOMER,
            need: "full",
            ownerLevel: "reply",
        });
        assert.equal(limited.code, "CALLER_LEVEL");
        assert.equal(
            decideAccess({ sender: own, ownerConnection: false, threadId: CUSTOMER, need: "full", ownerLevel: "full" })
                .ok,
            true,
        );
    });

    it("rule 5: outside his conversation, an owner's or a full sender's rule reaches on, anyone else's nothing", () => {
        const customer = sender();
        const out = decideAccess({ sender: customer, threadId: STRANGER, need: "read", ownerLevel: "full" });
        assert.deepEqual([out.ok, out.code], [false, "OUTSIDE_SENDER_RULE"]);
        assert.equal(
            decideAccess({ sender: customer, threadId: null, need: "read", ownerLevel: "full" }).code,
            "OUTSIDE_SENDER_RULE",
            "account-wide is outside his conversation",
        );
        // Even on the owner's own connection: the message it answers decides.
        assert.equal(
            decideAccess({
                sender: customer,
                ownerConnection: true,
                threadId: FRIEND,
                need: "read",
                ownerLevel: "full",
            }).code,
            "OUTSIDE_SENDER_RULE",
        );
        const owner = sender({ owner: true, level: "full", threadId: OWNER });
        assert.equal(decideAccess({ sender: owner, threadId: STRANGER, need: "full", ownerLevel: "full" }).ok, true);
        const full = sender({ level: "full", threadId: FRIEND });
        assert.equal(decideAccess({ sender: full, threadId: STRANGER, need: "full", ownerLevel: "full" }).ok, true);
    });

    it("a send to My Documents is always allowed (telling the owner); reading it follows the rules", () => {
        const s = sender();
        assert.equal(
            decideAccess({ sender: s, threadId: MYDOCS, need: "reply", ownerLevel: "full", ownChat: true }).ok,
            true,
        );
        assert.equal(
            decideAccess({ sender: s, threadId: MYDOCS, need: "read", ownerLevel: "full", ownChat: true }).code,
            "OUTSIDE_SENDER_RULE",
        );
        // Naming no message, only an owner connection may write there.
        const myDocs = { ruleOf, threadId: MYDOCS, need: "reply", ownerLevel: "full", ownChat: true };
        assert.equal(decideAccess({ ...myDocs, ownerConnection: true }).ok, true);
        assert.equal(decideAccess({ ...myDocs, ownerConnection: false }).code, "FOR_MSG_REQUIRED");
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
            return t === CUSTOMER ? { ok: true } : { ok: false, code: "OUTSIDE_SENDER_RULE", message: "no" };
        };
        const look = { messageThread: () => null, pollThreads: () => [], reminderThreads: () => [] };
        assert.equal(accessRefusal("zalo_get_history", { threadId: CUSTOMER }, { check, look }), null);
        assert.match(
            accessRefusal("zalo_get_history", { threadId: STRANGER }, { check, look }),
            /^OUTSIDE_SENDER_RULE/,
        );
        assert.match(
            accessRefusal("zalo_lookup_user", { phone: "0901234567" }, { check, look }),
            /^OUTSIDE_SENDER_RULE/,
        );
        assert.deepEqual(seen.at(-1), [null, "read"], "a lookup is account-wide");
        assert.equal(accessRefusal("zalo_get_messages", {}, { check, look }), null, "the own view is filtered instead");
        // A message whose conversation the cache does not know: refused unless the caller has the owner's rights.
        const unknown = { msgId: "m404" };
        assert.equal(accessRefusal("zalo_react", unknown, { check, look, limitedCode: null }), null);
        assert.match(
            accessRefusal("zalo_react", unknown, { check, look, limitedCode: "CALLER_LEVEL" }),
            /^CALLER_LEVEL: the conversation of message m404 is not known here/,
        );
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
const dev = { credential: "apikey:ba9876543210", agent: checkAgents(AGENTS).value[1] };
const ai = { credential: "apikey:0123456789ab", agent: checkAgents(AGENTS).value[0] };
const ownerKey = { credential: "apikey:feedfeedfeed", agent: null };
// An agent bound to the `open` credential (a server that asks for no token): the one connection that proves no approval.
const walkin = { credential: "open", agent: { ...dev.agent, slug: "walkin", name: "Walk-in", credential: "open" } };

function rig(routing = ROUTING, { accountDir = null, now = () => T0, lookupMessage = null, sentBy = null } = {}) {
    const sent = [];
    const api = {
        sendMessage: async (content, threadId) => {
            sent.push({ threadId });
            return { message: { msgId: `s${sent.length}`, cliMsgId: `x${sent.length}` } };
        },
        getLabels: async () => ({ labelData: [] }),
    };
    const types = { [GROUP]: "group" };
    const runtime = createRouterRuntime({
        routingNow: () => resolveRouting({ policy: { routing: { ...routing, agents: AGENTS } } }),
        getApi: () => api,
        ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
        presenceOf: () => ({ state: "listening" }),
        accountDir,
        now,
        lang: "en",
        lookupMessage,
        sentBy,
        threadTypeOf: (t) => types[t] ?? "dm",
    });
    return { runtime, sent };
}

describe("the runtime: each message carries its sender's rule; nothing opens or closes", () => {
    it("a routed message carries its sender's rule, and a tool call naming it is decided by that rule", async () => {
        let t = T0;
        const { runtime } = rig(ROUTING, { now: () => t });
        const f = await runtime.onIncoming(msg({ msgId: "m2", threadId: FRIEND, senderId: FRIEND, text: "#pm hi" }));
        assert.deepEqual(f.calls.dev, {
            id: null,
            level: "reply",
            owner: false,
            group: "friends",
            callerId: FRIEND,
            by: "trigger",
            forMsgId: "m2",
            voice: "assistant",
        });
        assert.equal(f.route.ownership, undefined, "nobody owns a conversation");
        const named = { forMsgId: "m2" };
        assert.equal(runtime.access(dev, FRIEND, "reply", named).ok, true);
        assert.equal(runtime.access(dev, FRIEND, "full", named).code, "CALLER_LEVEL");
        assert.equal(runtime.access(dev, STRANGER, "read", named).code, "OUTSIDE_SENDER_RULE");
        // Nothing expires and nothing is closed: hours later the same message gives the same answer.
        t += 7 * 3600_000;
        assert.equal(runtime.access(dev, FRIEND, "reply", named).ok, true);
        assert.equal(runtime.access(dev, STRANGER, "read", named).code, "OUTSIDE_SENDER_RULE");
        const events = (await runtime.serve({ action: "events" })).events.map((e) => e.kind);
        assert.deepEqual(
            events.filter((k) => k.startsWith("call")),
            [],
            "no callOpened or callClosed any more",
        );
        assert.deepEqual((await runtime.serve({ action: "calls" })).calls, [], "kept one release, always empty");
    });

    it("naming no message: every signed-in connection acts as the owner, anywhere, My Documents included", async () => {
        const { runtime } = rig();
        await runtime.onIncoming(msg({ msgId: "m1", text: "#pm the report" }));
        const oauth = { credential: "oauth:claudeapp/g1", agent: dev.agent, ownerConfirmed: true };
        for (const who of [ownerKey, dev, ai, oauth])
            for (const [t, need] of [
                [STRANGER, "full"],
                [FRIEND, "read"],
                [FRIEND, "reply"],
                [GROUP, "read"],
                [MYDOCS, "read"],
                [MYDOCS, "reply"],
                [null, "full"],
            ]) {
                const d = runtime.access(who, t, need);
                assert.equal(d.ok, true, `${who.credential} ${t} ${need}`);
                assert.deepEqual(
                    [d.level, d.actingFor.owner, d.actingFor.forMsgId],
                    [t === MYDOCS && need === "reply" ? "reply" : "full", true, null],
                    `${who.credential} ${t} ${need}`,
                );
            }
        for (const who of [ownerKey, dev, ai, oauth]) {
            assert.equal(runtime.needsMessage(who, {}), false);
            assert.equal(runtime.limitedCode(who, {}), null, "its rights reach every conversation");
        }
        // Naming a customer's message, a signed-in agent is still held to that sender's rule (rule 5, unchanged).
        const a = await runtime.onIncoming(msg({ msgId: "a1", threadId: FRIEND, senderId: FRIEND, text: "#pm hi" }));
        assert.equal(a.calls.dev.level, "reply");
        assert.equal(runtime.access(dev, FRIEND, "reply", { forMsgId: "a1" }).ok, true, "A itself");
        assert.equal(runtime.access(dev, FRIEND, "full", { forMsgId: "a1" }).code, "CALLER_LEVEL", "A's level only");
        assert.equal(runtime.access(dev, GROUP, "read", { forMsgId: "a1" }).code, "OUTSIDE_SENDER_RULE", "B as A's");
        assert.equal(runtime.access(dev, MYDOCS, "read", { forMsgId: "a1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(dev, null, "read", { forMsgId: "a1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(dev, MYDOCS, "reply", { forMsgId: "a1" }).ok, true, "telling the owner");
        assert.equal(runtime.limitedCode(dev, { forMsgId: "a1" }), "OUTSIDE_SENDER_RULE");
        // A message that is not known here is refused, never ignored.
        assert.equal(runtime.access(dev, FRIEND, "read", { forMsgId: "nope" }).code, "UNKNOWN_MESSAGE");
    });

    it("naming no message on a server that asks for no token, an agent may only look things up", async () => {
        const { runtime } = rig();
        await runtime.onIncoming(msg({ msgId: "a1", threadId: FRIEND, senderId: FRIEND, text: "#pm hi" }));
        for (const [t, need] of [
            [FRIEND, "read"],
            [FRIEND, "reply"],
            [GROUP, "read"],
            [MYDOCS, "read"],
            [MYDOCS, "reply"],
            [null, "full"],
        ])
            assert.equal(runtime.access(walkin, t, need).code, "FOR_MSG_REQUIRED", `${t} ${need}`);
        assert.equal(runtime.access(walkin, null, "read").ok, true, "a lookup");
        assert.equal(runtime.access(walkin, FRIEND, "read", { listing: true }).ok, true, "a name in a list");
        assert.equal(runtime.access(walkin, STRANGER, "read", { listing: true }).code, "CALLER_LEVEL");
        assert.equal(runtime.needsMessage(walkin, {}), true);
        assert.equal(runtime.needsMessage(walkin, { forMsgId: "a1" }), false);
        assert.equal(runtime.access(walkin, FRIEND, "reply", { forMsgId: "a1" }).ok, true, "the sender's rule");
        // The server's own caller (bound to no agent) acts for the owner, as before.
        assert.equal(runtime.access({ credential: "open", agent: null }, STRANGER, "full").ok, true);
    });

    it("who is the owner's principal: every signed-in connection; an agent on the open credential is not", () => {
        const agents = [...AGENTS, { slug: "walkin", name: "Walk-in", credential: "open" }];
        const routing = resolveRouting({ policy: { routing: { ...ROUTING, agents } } });
        assert.equal(isOwnerPrincipal(resolveCaller({ credential: "apikey:feedfeedfeed" }, routing)), true);
        // An OAuth sign-in tied to an agent (the owner approved it): the owner.
        const oauth = resolveCaller({ credential: "oauth:claudeapp/g1", agent: "ai" }, routing);
        assert.deepEqual([oauth.agent?.slug, isOwnerPrincipal(oauth)], ["ai", true]);
        // The Companion's own key, with its system-work header or without it, and a routed agent's key: the owner.
        const sys = resolveCaller({ credential: "apikey:0123456789ab", noCall: true }, routing);
        assert.deepEqual([sys.noCall, isOwnerPrincipal(sys)], [true, true]);
        assert.equal(isOwnerPrincipal(resolveCaller({ credential: "apikey:0123456789ab" }, routing)), true);
        const devHeader = resolveCaller({ credential: "apikey:ba9876543210", noCall: true }, routing);
        assert.deepEqual([devHeader.noCall, isOwnerPrincipal(devHeader)], [undefined, true], "the header is harmless");
        // A server asking for no token: bound to an agent, no owner rights; bound to none, the server's own caller.
        const open = resolveCaller({ credential: "open" }, routing);
        assert.deepEqual([open.agent?.slug, isOwnerPrincipal(open)], ["walkin", false]);
        // Anyone can send a header: on the open credential the Companion's system-work header gives nothing either.
        const openCompanion = { credential: "open", agent: { slug: "ai", kind: "companion" }, noCall: true };
        assert.equal(isOwnerPrincipal(openCompanion), false);
        const bare = resolveCaller({ credential: "open" }, resolveRouting({ policy: { routing: ROUTING } }));
        assert.deepEqual([bare.agent, isOwnerPrincipal(bare)], [null, true]);
    });

    it("an observer and an absence notifier get the same rule as the target: how a message came is delivery", async () => {
        const { runtime } = rig({ ...ROUTING, routes: [{ ...ROUTING.routes[0], observers: ["ai"] }] });
        const m = await runtime.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND, text: "#pm x" }));
        assert.deepEqual(Object.keys(m.calls).sort(), ["ai", "dev"]);
        assert.deepEqual([m.calls.ai.level, m.calls.ai.by], ["reply", "observe"], "never capped at read");
        const [forDev] = runtime.viewFilter([m], dev, "all");
        assert.equal(forDev.calls, undefined, "never another responder's entry");
        assert.deepEqual(forDev.call, m.calls.dev);
        // An agent the message did not reach: `all` shows it to a signed-in connection (the owner's view), marked
        // not for it; an agent on a server that asks for no token gets no conversation's content.
        const other = { credential: "apikey:abababababab", agent: { ...dev.agent, slug: "ops" } };
        const [forOther] = runtime.viewFilter([m], other, "all");
        assert.deepEqual([forOther.msgId, forOther.forMe], ["m1", false]);
        assert.deepEqual(runtime.viewFilter([m], other), [], "`mine` stays its own");
        assert.deepEqual(runtime.viewFilter([m], walkin, "all"), []);
        // With routing off every caller sees every message: one the message did not reach gets its rule, `by` null.
        const off = rig({ ...ROUTING, enabled: false }).runtime;
        const o = await off.onIncoming(msg({ msgId: "m5", threadId: FRIEND, senderId: FRIEND }));
        const [forOps] = off.viewFilter([o], other);
        assert.deepEqual([forOps.call.level, forOps.call.by, forOps.call.forMsgId], ["reply", null, "m5"]);
    });

    it("the owner's @end ends nothing (there is nothing open) and reaches no agent", async () => {
        const { runtime } = rig();
        await runtime.onIncoming(msg({ msgId: "m1", threadId: OWNER, senderId: OWNER, text: "#pm look" }));
        const end = await runtime.onIncoming(msg({ msgId: "m2", threadId: OWNER, senderId: OWNER, text: "@end" }));
        assert.deepEqual([end.route.to, end.route.by, end.calls], ["system", "end", undefined]);
        assert.equal(runtime.access(dev, STRANGER, "full", { forMsgId: "m1" }).ok, true, "the owner's message still");
    });

    it("the owner's own message typed on a device reaches a responder only when it calls one, with his rights", async () => {
        const { runtime } = rig();
        const own = (o) => msg({ isSelf: true, senderId: OWN_ID, ...o });
        assert.equal(
            await runtime.onIncoming(own({ msgId: "o1", text: "thanks, sending it now" }), { own: true }),
            null,
        );
        const call = await runtime.onIncoming(own({ msgId: "o2", text: "#pm draft a reply" }), { own: true });
        assert.deepEqual([call.route.to, call.calls.dev.owner, call.calls.dev.level], ["dev", true, "full"]);
        assert.equal(runtime.access(dev, STRANGER, "full", { forMsgId: "o2" }).ok, true);
        // Routing off too.
        const off = rig({ ...ROUTING, enabled: false }).runtime;
        const o = await off.onIncoming(own({ msgId: "o3", text: "#pm x" }), { own: true });
        assert.equal(o.route.to, "dev");
        assert.equal(await off.onIncoming(own({ msgId: "o4", text: "ok" }), { own: true }), null);
    });

    it("with routing off, the account's Companion still gets every message with its sender's rule", async () => {
        const { runtime } = rig({ ...ROUTING, enabled: false });
        const m = await runtime.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND }));
        assert.equal(m.route, undefined);
        assert.deepEqual([m.calls.ai.level, m.calls.ai.by, m.calls.ai.forMsgId], ["reply", "companion", "m1"]);
        assert.equal(runtime.access(ai, STRANGER, "read", { forMsgId: "m1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(ai, FRIEND, "reply", { forMsgId: "m1" }).ok, true);
    });

    it("a hand-off (pass) lifts nothing: a read sender's message stays read", async () => {
        const delivered = [];
        const runtime = createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: {
                            ...ROUTING,
                            enabled: false,
                            agents: AGENTS,
                            access: { groups: [], default: "read" },
                        },
                    },
                }),
            getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
            ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
            presenceOf: () => ({ state: "listening" }),
            now: () => T0,
            findBuffered: (t, id) => (id === "m1" ? msg({ msgId: "m1" }) : null),
            deliver: (m) => delivered.push(m),
        });
        const r = await runtime.serve({ action: "pass", threadId: CUSTOMER, msgId: "m1", to: "dev", threadType: "dm" });
        assert.deepEqual([r.passed, r.level, r.callId, r.forMsgId], [true, "read", null, "m1"]);
        assert.deepEqual([delivered[0].calls.dev.level, delivered[0].calls.dev.by], ["read", "pass"]);
        assert.equal(runtime.access(dev, CUSTOMER, "reply", { forMsgId: "m1" }).code, "CALLER_LEVEL");
    });

    it("a forMsgId the router no longer remembers is worked out from the cache, the owner's only when his", () => {
        const rows = {
            c1: { threadId: FRIEND, threadType: "dm", senderId: FRIEND },
            o1: { threadId: CUSTOMER, threadType: "dm", senderId: OWN_ID },
            a1: { threadId: CUSTOMER, threadType: "dm", senderId: OWN_ID },
            p1: { threadId: CUSTOMER, threadType: "dm", senderId: OWNER },
        };
        const sentBy = { lookup: ({ msgId }) => (msgId === "a1" ? { agent: "dev" } : null) };
        const { runtime } = rig(ROUTING, { lookupMessage: (id) => rows[id] ?? null, sentBy });
        assert.equal(runtime.access(dev, FRIEND, "reply", { forMsgId: "c1" }).ok, true);
        assert.equal(runtime.access(dev, STRANGER, "read", { forMsgId: "c1" }).code, "OUTSIDE_SENDER_RULE");
        // The account's own message no agent sent: the owner's.
        assert.equal(runtime.access(dev, STRANGER, "full", { forMsgId: "o1" }).ok, true);
        // An agent's own send, and a message from the owner's other account (it may be an AI's): never the owner's.
        assert.equal(runtime.access(dev, STRANGER, "read", { forMsgId: "a1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(dev, STRANGER, "read", { forMsgId: "p1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(dev, FRIEND, "read", { forMsgId: "x9" }).code, "UNKNOWN_MESSAGE");
    });

    it("an agent that leaves the account: what was routed to it is forgotten", async () => {
        let agents = AGENTS;
        const runtime = createRouterRuntime({
            routingNow: () => resolveRouting({ policy: { routing: { ...ROUTING, agents } } }),
            getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
            ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
            presenceOf: () => ({ state: "listening" }),
            now: () => T0,
        });
        await runtime.onIncoming(msg({ msgId: "m1", text: "#pm x" }));
        assert.equal(runtime.memory.routedMessage("m1")?.agent, "dev");
        agents = [AGENTS[0]];
        await runtime.onIncoming(msg({ msgId: "m2", text: "hi" }));
        assert.equal(runtime.memory.routedMessage("m1"), null);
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

    it("a call in a group needs a real mention of the account; the call is read after it (owner, 2026-12-22)", () => {
        const g = msg({ threadType: "group", threadId: GROUP, text: "#pm the report" });
        assert.deepEqual([decide(g, base).to, decide(g, base).by], ["nobody", "rule"], "no mention: no call");
        const tagged = decide(msg({ threadType: "group", threadId: GROUP, text: "@Shop #pm x" }), {
            ...base,
            mentionsMe: true,
            ownId: "1001",
            mentions: [{ uid: "1001", pos: 0, len: 5 }],
            bareText: "#pm x",
        });
        assert.deepEqual([tagged.to, tagged.by], ["dev", "trigger"]);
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

    it("claims, isolation and a route's ownership are accepted and ignored", () => {
        assert.equal(checkRouting({ ...ROUTING, claims: true, isolation: true }).error, undefined);
        assert.deepEqual(validatePolicy({ routing: { claims: true, isolation: true } }).errors, []);
        const owned = checkRouting({ ...ROUTING, routes: [{ ...ROUTING.routes[0], ownership: "thread" }] });
        assert.equal(owned.error, undefined);
        assert.equal(owned.value.routes[0].ownership, undefined);
        assert.equal(decide(msg({ text: "#pm x" }), { ...base }).ownership, undefined);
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

    it("v3 keeps the routed messages and no access at all", async () => {
        const dir = dirOf();
        const first = rig(ROUTING, { accountDir: dir }).runtime;
        await first.onIncoming(msg({ msgId: "m1", threadId: FRIEND, senderId: FRIEND, text: "#pm x" }));
        first.flush();
        const saved = readSealedJson(join(dir, ROUTING_STATE_FILE), scopeOfDir(dir), STATE_SPEC);
        assert.equal(saved.v, 3);
        assert.equal(saved.calls, undefined);
        const again = rig(ROUTING, { accountDir: dir }).runtime;
        assert.equal(again.memory.routedMessage("m1")?.agent, "dev");
        // The sender's rule is not on disk: without the cache, the message is unknown, never the owner's.
        assert.equal(again.access(dev, FRIEND, "reply", { forMsgId: "m1" }).code, "UNKNOWN_MESSAGE");
    });

    it("v2 (3.9 to 3.11): the open calls are dropped; a callId a client still names maps to its sender's rule", () => {
        const dir = dirOf();
        writeSealedJson(join(dir, ROUTING_STATE_FILE), scopeOfDir(dir), STATE_SPEC, {
            v: 2,
            routedMsgs: [["m9", { agent: "dev", at: new Date(T0).toISOString(), until: T0 + 3600_000 }]],
            calls: [
                {
                    id: "c00000000000a",
                    responder: "dev",
                    threadId: CUSTOMER,
                    threadType: "dm",
                    callerId: CUSTOMER,
                    owner: false,
                    level: "reply",
                    group: null,
                    msgIds: ["m8", "m9"],
                    openedAt: T0,
                    lastAt: T0,
                },
            ],
        });
        const { runtime } = rig(ROUTING, { accountDir: dir });
        assert.equal(runtime.memory.routedMessage("m9")?.agent, "dev");
        const legacy = { callId: "c00000000000a" };
        const here = runtime.access(dev, CUSTOMER, "reply", legacy);
        assert.deepEqual([here.ok, here.actingFor.forMsgId, here.actingFor.callId], [true, "m9", null]);
        assert.equal(runtime.access(dev, STRANGER, "read", legacy).code, "OUTSIDE_SENDER_RULE");
        // A callId not known: ignored (never refused for being closed), as if no message were named.
        const none = runtime.access(dev, FRIEND, "reply", { callId: "c0000000000ff" });
        assert.deepEqual([none.ok, none.actingFor.owner, none.actingFor.forMsgId], [true, true, null]);
        assert.equal(runtime.access(walkin, FRIEND, "reply", { callId: "c0000000000ff" }).code, "FOR_MSG_REQUIRED");
        assert.equal(runtime.access(walkin, null, "read", { callId: "c0000000000ff" }).ok, true);
        runtime.flush();
        const saved = readSealedJson(join(dir, ROUTING_STATE_FILE), scopeOfDir(dir), STATE_SPEC);
        assert.deepEqual([saved.v, saved.calls], [3, undefined]);
    });

    it("v1 (3.8) is read: routed messages and the staff inbox kept, the permanent grants and claims dropped", () => {
        const dir = dirOf();
        const until = T0 + 3600_000;
        writeSealedJson(join(dir, ROUTING_STATE_FILE), scopeOfDir(dir), STATE_SPEC, {
            v: 1,
            routed: [
                ["dev", [[CUSTOMER, until]]],
                ["staff:lan", [[FRIEND, until]]],
            ],
            routedMsgs: [["m9", { agent: "dev", at: new Date(T0).toISOString(), until }]],
            claims: [[CUSTOMER, { agent: "dev", until }]],
        });
        const { runtime } = rig(ROUTING, { accountDir: dir });
        assert.equal(runtime.memory.routedMessage("m9")?.agent, "dev");
        assert.equal(runtime.memory.staffHas("staff:lan", FRIEND), true);
        const claim = "no grant comes from a 3.8 claim";
        assert.equal(runtime.access(walkin, CUSTOMER, "read").code, "FOR_MSG_REQUIRED", claim);
        assert.equal(runtime.access(dev, CUSTOMER, "read").actingFor.forMsgId, null, claim);
    });

    it("the memory alone restores nothing from an unknown version", () => {
        const m = createRoutingMemory({ now: () => T0 });
        m.restore({ v: 9, routedMsgs: [["m1", { agent: "dev", until: T0 + 1 }]] });
        assert.equal(m.routedMessage("m1"), null);
    });
});
