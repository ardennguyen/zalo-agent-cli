/**
 * The account's assistant features for the routed agents and the other MCP connections (`routing.assistant`,
 * `zalo_inbox` `assistant`): the key's check, what reaches the receiver (signed, with the caller, the conversation and
 * `actingFor`, the engine's own access decision), what comes back and the refusals. A call naming the message it
 * answers (`forMsgId`) gets that sender's rights; naming none, the owner's own key acts for the owner and an agent's key
 * gets the rule for the people in the conversation, never the owner's (3.11: no calls; 3.9.0: no owner proofs).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { checkAssistant, createAssistantClient } from "../../src/mcp/assistant-tools.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { inboxInstructions, resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";
import { createOAuthStore } from "../../src/mcp/mcp-oauth.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const OWNER = "9001";
const CUSTOMER = "5001";
const OTHER = "5002";
const MY_DOCS = "9009";
const SECRET = "test-webhook-secret";
const URL_ = "https://receiver.example.com/hooks/engine/acct/assistant";
const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
];
const AI = "apikey:0123456789ab";
const DEV = "apikey:ba9876543210";
const KEY = { credential: "apikey:aaaaaaaaaaaa", label: "Reports script" };
const ROUTING = {
    enabled: true,
    owners: [OWNER],
    routes: [{ id: "pm", target: "dev", match: { trigger: { word: "#pm", who: "anyone" } } }],
    default: { target: "ai" },
    access: { groups: [{ id: "me", who: "owner", level: "full" }], default: "read" },
};
const routingOf = (extra = {}) =>
    resolveRouting({
        policy: { routing: { ...ROUTING, agents: AGENTS, assistant: { url: URL_ }, ...extra } },
        log: () => {},
    });
const OWNER_ACTS = {
    owner: true,
    callId: null,
    forMsgId: null,
    level: "full",
    group: null,
    callerId: null,
    threadId: null,
};
/** A customer's message (read level) the call answers, before its conversation and sender are filled in. */
const AGENT_ACTS = { ...OWNER_ACTS, owner: false, level: "read" };

/** A receiver that records each request and answers with `answer(payload)` ({status, body}). */
function receiver(answer) {
    const seen = [];
    const fetch = async (url, init) => {
        const payload = JSON.parse(init.body);
        seen.push({ url, headers: init.headers, body: init.body, payload });
        const r = answer(payload);
        if (r instanceof Error) throw r;
        return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    };
    return { seen, fetch };
}

function setup({ extra = {}, answer = () => ({ body: { tools: [] } }) } = {}) {
    const routing = routingOf(extra);
    const runtime = createRouterRuntime({
        routingNow: () => routing,
        getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
        ids: () => ({ ownId: OWN_ID, send2meId: MY_DOCS }),
        presenceOf: () => ({ state: "listening" }),
    });
    const rx = receiver(answer);
    const client = createAssistantClient({ secret: () => SECRET, accountId: () => OWN_ID, fetch: rx.fetch });
    let caller = null;
    const handler = (assistant) =>
        inboxHandler({
            callerOf: (consumer) => resolveCaller(caller, routing, consumer),
            routingNow: () => routing,
            presence: null,
            router: runtime,
            assistant,
        });
    const run = async (who, args, { assistant = client } = {}) => {
        caller = typeof who === "string" ? { credential: who } : who;
        const r = await handler(assistant)(args);
        return r.isError ? { error: r.content[0].text, raw: r } : JSON.parse(r.content[0].text);
    };
    const as = (who, args, opts) => run(who, { action: "assistant", ...args }, opts);
    return { as, run, rx, runtime, routing };
}

describe("routing.assistant: the check", () => {
    it("takes an https or http address", () => {
        assert.deepEqual(checkAssistant({ url: URL_ }).value, { url: URL_ });
        assert.equal(checkAssistant({ url: "http://127.0.0.1:8080/x" }).error, undefined);
        assert.deepEqual(validatePolicy({ routing: { assistant: { url: URL_ } } }).errors, []);
        assert.ok(validatePolicy({ routing: { assistant: { url: "nope" } } }).errors.length > 0);
    });

    it("refuses anything else", () => {
        assert.match(checkAssistant("x").error, /object/);
        assert.match(checkAssistant({ url: "ftp://a.example.com" }).error, /http/);
        assert.match(checkAssistant({ url: "https://u:p@a.example.com" }).error, /login/);
        assert.match(checkAssistant({ url: URL_, extra: 1 }).error, /unknown field/);
        assert.match(checkAssistant({ url: "" }).error, /address/);
    });

    it("a bad block offers nothing (resolveRouting)", () => {
        const r = resolveRouting({
            policy: { routing: { ...ROUTING, agents: AGENTS, assistant: { url: "nope" } } },
            log: () => {},
        });
        assert.equal(r.assistant, null);
        assert.deepEqual(routingOf().assistant, { url: URL_ });
    });
});

describe("zalo_inbox assistant: for whom the caller acts (actingFor)", () => {
    const customer = (o = {}) => ({
        msgId: "m1",
        threadId: CUSTOMER,
        threadType: "dm",
        senderId: CUSTOMER,
        text: "#pm help",
        type: "text",
        ...o,
    });

    it("naming no message: the owner's own key and an agent's key both act for the owner", async () => {
        const { as, rx } = setup();
        await as(KEY, { tool: "schedules", args: { action: "list" } });
        await as(DEV, { tool: "schedules", args: { action: "list" } });
        const inChat = await as(DEV, { threadId: CUSTOMER, tool: "tasks", args: {} });
        assert.equal(inChat.error, undefined, "a conversation too");
        assert.equal(rx.seen.length, 3);
        assert.deepEqual(rx.seen[0].payload.actingFor, OWNER_ACTS);
        assert.deepEqual(rx.seen[1].payload.actingFor, OWNER_ACTS);
        assert.deepEqual(rx.seen[2].payload.actingFor, OWNER_ACTS);
        assert.equal(rx.seen[0].payload.ownerRequest, undefined, "no proof any more");
    });

    it("answering a customer's message: that sender's rights, there; nothing elsewhere", async () => {
        const { as, rx, runtime } = setup();
        const m = await runtime.onIncoming(customer());
        assert.equal(m.calls.dev.forMsgId, "m1");
        await as(DEV, { forMsgId: "m1", threadId: CUSTOMER, tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[0].payload.actingFor, {
            owner: false,
            callId: null,
            forMsgId: "m1",
            level: "read",
            group: null,
            callerId: CUSTOMER,
            threadId: CUSTOMER,
        });
        // Named by its message alone: decided in its own conversation.
        await as(DEV, { forMsgId: "m1", tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[1].payload.actingFor, rx.seen[0].payload.actingFor);
        // Outside it: nothing, even on the owner's own key.
        assert.match((await as(DEV, { forMsgId: "m1", threadId: OTHER })).error, /^Error: OUTSIDE_SENDER_RULE/);
        assert.match((await as(KEY, { forMsgId: "m1", threadId: OTHER })).error, /^Error: OUTSIDE_SENDER_RULE/);
        assert.match((await as(DEV, { forMsgId: "m404" })).error, /^Error: UNKNOWN_MESSAGE/);
        // An old client's callId is ignored when unknown, never refused for being closed.
        await as(DEV, { callId: "c0000000000ff", tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[2].payload.actingFor, OWNER_ACTS, "as if no message were named");
        assert.equal(rx.seen.length, 3);
        // `done` is a no-op kept one release; nothing changes after it.
        assert.deepEqual(await (await setupRun(runtime))(DEV, { action: "done", callId: "c0000000000ff" }), {
            action: "done",
            closed: [],
            open: [],
        });
        await as(DEV, { forMsgId: "m1", tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[3].payload.actingFor, rx.seen[0].payload.actingFor);
    });

    it("the owner's message gives the owner's rights, anywhere", async () => {
        const { as, rx, runtime } = setup();
        await runtime.onIncoming(customer({ threadId: OWNER, senderId: OWNER }));
        await as(DEV, { forMsgId: "m1", threadId: OTHER, tool: "tasks", args: {} });
        const a = rx.seen[0].payload.actingFor;
        assert.deepEqual([a.owner, a.level, a.group, a.forMsgId, a.callId], [true, "full", "me", "m1", null]);
    });

    /** The same handler as `setup`'s, for an action other than `assistant`. */
    async function setupRun(runtime) {
        const routing = routingOf();
        return async (cred, args) => {
            const r = await inboxHandler({
                callerOf: () => resolveCaller({ credential: cred }, routing),
                routingNow: () => routing,
                presence: null,
                router: runtime,
            })(args);
            return JSON.parse(r.content[0].text);
        };
    }
});

describe("the console's owner mark on an OAuth grant is retired", () => {
    it("a grant lists no owner mark any more", () => {
        const dir = mkdtempSync(join(tmpdir(), "oauth-owner-"));
        try {
            const store = createOAuthStore({ file: join(dir, "oauth-state.json") });
            store.createFamily({ cid: "app", scp: "mcp:tools", aud: "x", iss: "y", accessExp: 2e9 });
            assert.equal(store.setOwner, undefined);
            assert.equal("owner" in store.listGrants()[0], false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("zalo_inbox assistant", () => {
    it("lists the tools, asking signed with the caller's agent, conversation and actingFor", async () => {
        const tools = [{ name: "schedules", description: "Scheduled tasks", inputSchema: { type: "object" } }];
        const { as, rx, runtime } = setup({ answer: () => ({ body: { tools, actingAs: "owner" } }) });
        await runtime.onIncoming({
            msgId: "m1",
            threadId: CUSTOMER,
            threadType: "dm",
            senderId: CUSTOMER,
            text: "#pm help",
            type: "text",
        });
        const r = await as(DEV, { threadId: CUSTOMER, forMsgId: "m1" });
        assert.deepEqual(r.tools, tools);
        assert.equal(r.actingAs, "owner");
        assert.deepEqual(r.actingFor, { owner: false, level: "read", callId: null, forMsgId: "m1" });
        assert.equal(rx.seen.length, 1);
        const s = rx.seen[0];
        assert.equal(s.url, URL_);
        assert.deepEqual(s.payload, {
            op: "list",
            agent: "dev",
            threadId: CUSTOMER,
            actingFor: { ...AGENT_ACTS, forMsgId: "m1", callerId: CUSTOMER, threadId: CUSTOMER },
            accountId: OWN_ID,
        });
        const want = `sha256=${createHmac("sha256", SECRET).update(s.body).digest("hex")}`;
        assert.equal(s.headers["X-Zalo-Signature"], want);
        assert.equal(s.headers.Authorization, `Bearer ${SECRET}`);
    });

    it("calls a tool and gives back its result, an error result marked as one", async () => {
        const { as, rx } = setup({
            answer: (p) =>
                p.args.action === "list"
                    ? { body: { result: { ok: true, schedules: [] } } }
                    : { body: { result: { ok: false, code: "SCHEDULES_NOT_ALLOWED" }, isError: true } },
        });
        const r = await as(DEV, { tool: "schedules", args: { action: "list" } });
        assert.deepEqual(r, { action: "assistant", tool: "schedules", result: { ok: true, schedules: [] } });
        assert.deepEqual(rx.seen[0].payload, {
            op: "call",
            agent: "dev",
            actingFor: OWNER_ACTS,
            tool: "schedules",
            args: { action: "list" },
            accountId: OWN_ID,
        });
        const bad = await as(DEV, { tool: "schedules", args: { action: "create" } });
        assert.equal(bad.raw.isError, true);
        assert.equal(JSON.parse(bad.error).result.code, "SCHEDULES_NOT_ALLOWED");
    });

    it("passes the receiver's own refusal on with its code", async () => {
        const { as } = setup({
            answer: () => ({ status: 403, body: { code: "NOT_FOR_AGENTS", message: "Not for the AI agents here." } }),
        });
        const r = await as(DEV, { tool: "tasks", args: { action: "list" } });
        assert.match(r.error, /^Error: NOT_FOR_AGENTS: Not for the AI agents here\./);
    });

    it("says when the receiver did not answer, and that a call may have been done", async () => {
        const { as } = setup({ answer: () => new Error("connect refused") });
        assert.match((await as(DEV, {})).error, /ASSISTANT_UNREACHABLE.*try again/);
        assert.match((await as(DEV, { tool: "tasks", args: {} })).error, /may or may not/);
        const { as: as500 } = setup({ answer: () => ({ status: 500, body: "x" }) });
        assert.match((await as500(DEV, {})).error, /HTTP 500/);
    });

    it("passes a connection bound to no agent as its connection; refuses the assistant itself and no key", async () => {
        const { as, rx } = setup();
        assert.equal((await as("open", {})).error, undefined);
        assert.deepEqual(rx.seen[0].payload, {
            op: "list",
            agent: null,
            connection: { credential: "open", name: null },
            actingFor: OWNER_ACTS,
            accountId: OWN_ID,
        });
        assert.match((await as(AI, {})).error, /NOT_FOR_ASSISTANT/);
        assert.match((await as(DEV, {}, { assistant: null })).error, /ASSISTANT_OFF/);
        const off = setup({ extra: { assistant: null } });
        assert.match((await off.as(DEV, {})).error, /ASSISTANT_OFF/);
        assert.equal(rx.seen.length + off.rx.seen.length, 1, "nothing else was asked");
    });

    it("refuses a bad tool name or args before asking", async () => {
        const { as, rx } = setup();
        assert.match((await as(DEV, { tool: "Bad Name" })).error, /`tool`/);
        assert.match((await as(DEV, { tool: "tasks", args: [] })).error, /`args`/);
        assert.equal(rx.seen.length, 0);
    });

    it("is told in the instructions, with whose rights it acts on, when the key is set", () => {
        const routing = routingOf();
        const line = /`zalo_inbox` `assistant` lists the tools/;
        const rights = /rights of the message you answer \(`forMsgId`\)/;
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), line);
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), rights);
        assert.match(inboxInstructions(resolveCaller(KEY, routing), routing), line, "a connection with no agent too");
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: AI }, routing), routing), line);
        const off = routingOf({ assistant: null });
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: DEV }, off), off), line);
        const noAgents = resolveRouting({ policy: { routing: { assistant: { url: URL_ } } }, log: () => {} });
        assert.match(inboxInstructions(resolveCaller(KEY, noAgents), noAgents), line, "routing off: still told");
    });
});
