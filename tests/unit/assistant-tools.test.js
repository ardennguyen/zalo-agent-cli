/**
 * The account's assistant features for the routed agents (`routing.assistant`, `zalo_inbox` `assistant`): the key's
 * check, what reaches the receiver (signed, with the caller's agent and conversation), what comes back, and the
 * refusals (unbound, the assistant itself, no key, per-agent privacy, the receiver's own refusal, no answer).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { checkAssistant, createAssistantClient } from "../../src/mcp/assistant-tools.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { inboxInstructions, resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const CUSTOMER = "5001";
const SECRET = "test-webhook-secret";
const URL_ = "https://receiver.example.com/hooks/engine/acct/assistant";
const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
];
const AI = "apikey:0123456789ab";
const DEV = "apikey:ba9876543210";
const ROUTING = { enabled: true, owners: ["9001"], routes: [], default: { target: "ai" } };
const routingOf = (extra = {}) =>
    resolveRouting({
        policy: { routing: { ...ROUTING, agents: AGENTS, assistant: { url: URL_ }, ...extra } },
        log: () => {},
    });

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

function setup({ extra = {}, answer = () => ({ body: { tools: [] } }), buffered = [] } = {}) {
    const routing = routingOf(extra);
    const runtime = createRouterRuntime({
        routingNow: () => routing,
        getApi: () => ({}),
        ids: () => ({ ownId: OWN_ID, send2meId: "9009" }),
    });
    const rx = receiver(answer);
    const client = createAssistantClient({ secret: () => SECRET, accountId: () => OWN_ID, fetch: rx.fetch });
    const as = async (credential, args, { assistant = client } = {}) => {
        const r = await inboxHandler({
            callerOf: (consumer) => resolveCaller({ credential }, routing, consumer),
            routingNow: () => routing,
            presence: null,
            router: runtime,
            assistant,
            lookup: (id) => buffered.find((m) => String(m.msgId) === id) ?? null,
            ownId: () => OWN_ID,
        })({ action: "assistant", ...args });
        return r.isError ? { error: r.content[0].text, raw: r } : JSON.parse(r.content[0].text);
    };
    return { as, rx, runtime, routing };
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

describe("zalo_inbox assistant: the owner's rights only for a verified owner's request", () => {
    const OWNER = "9001";
    const msg = (o) => ({
        msgId: "m1",
        threadId: CUSTOMER,
        senderId: OWNER,
        timestamp: Date.now() - 60_000,
        route: { to: "dev", by: "trigger" },
        ...o,
    });

    it("forwards a signed ownerRequest for the owner's message the engine routed to this agent by its trigger", async () => {
        const { as, rx } = setup({ buffered: [msg({}), msg({ msgId: "m2", senderId: OWN_ID, isSelf: true })] });
        assert.equal((await as(DEV, { msgId: "m1" })).error, undefined);
        assert.deepEqual(rx.seen[0].payload.ownerRequest, { msgId: "m1", threadId: CUSTOMER, senderId: OWNER });
        await as(DEV, { msgId: "m2", tool: "schedules", args: { action: "list" } });
        assert.deepEqual(rx.seen[1].payload.ownerRequest, { msgId: "m2", threadId: CUSTOMER, senderId: OWN_ID });
    });

    it("refuses an unknown, another agent's, an untriggered, a stranger's or an expired request, asking nothing", async () => {
        const { as, rx } = setup({
            buffered: [
                msg({ msgId: "other", route: { to: "sales", by: "trigger" } }),
                msg({ msgId: "routed", route: { to: "dev", by: "route" } }),
                msg({ msgId: "stranger", senderId: CUSTOMER }),
                msg({ msgId: "old", timestamp: Date.now() - 31 * 60_000 }),
            ],
        });
        for (const id of ["forged", "other", "routed", "stranger", "old"])
            assert.match((await as(DEV, { msgId: id })).error, /NOT_OWNER_REQUEST/, id);
        assert.equal(rx.seen.length, 0);
    });

    it("without msgId no ownerRequest is sent, so the receiver gives anyone else's rights", async () => {
        const { as, rx } = setup({ buffered: [msg({})] });
        await as(DEV, { tool: "schedules", args: { action: "create", ownerRequest: { msgId: "m1" } } });
        assert.equal(rx.seen[0].payload.ownerRequest, undefined, "an agent's args never carry it to the top");
    });
});

describe("zalo_inbox assistant", () => {
    it("lists the tools, asking signed with the caller's agent and conversation", async () => {
        const tools = [{ name: "schedules", description: "Scheduled tasks", inputSchema: { type: "object" } }];
        const { as, rx } = setup({ answer: () => ({ body: { tools, actingAs: "owner" } }) });
        const r = await as(DEV, { threadId: CUSTOMER });
        assert.deepEqual(r.tools, tools);
        assert.equal(r.actingAs, "owner");
        assert.equal(rx.seen.length, 1);
        const s = rx.seen[0];
        assert.equal(s.url, URL_);
        assert.deepEqual(s.payload, { op: "list", agent: "dev", threadId: CUSTOMER, accountId: OWN_ID });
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
        const r = await as(DEV, { threadId: CUSTOMER, tool: "tasks", args: { action: "list" } });
        assert.match(r.error, /^Error: NOT_FOR_AGENTS: Not for the AI agents here\./);
    });

    it("says when the receiver did not answer, and that a call may have been done", async () => {
        const { as } = setup({ answer: () => new Error("connect refused") });
        assert.match((await as(DEV, {})).error, /ASSISTANT_UNREACHABLE.*try again/);
        assert.match((await as(DEV, { tool: "tasks", args: {} })).error, /may or may not/);
        const { as: as500 } = setup({ answer: () => ({ status: 500, body: "x" }) });
        assert.match((await as500(DEV, {})).error, /HTTP 500/);
    });

    it("refuses an unbound connection, the assistant itself, and an account without the key", async () => {
        const { as, rx } = setup();
        assert.match((await as("open", {})).error, /NOT_BOUND/);
        assert.match((await as(AI, {})).error, /NOT_FOR_ASSISTANT/);
        assert.match((await as(DEV, {}, { assistant: null })).error, /ASSISTANT_OFF/);
        const off = setup({ extra: { assistant: null } });
        assert.match((await off.as(DEV, {})).error, /ASSISTANT_OFF/);
        assert.equal(rx.seen.length + off.rx.seen.length, 0, "nothing was asked");
    });

    it("refuses a conversation never routed to the agent under per-agent privacy", async () => {
        const { as, rx, runtime } = setup({ extra: { isolation: true, routes: [] } });
        assert.match((await as(DEV, { threadId: CUSTOMER })).error, /NOT_ROUTED/);
        assert.equal(rx.seen.length, 0);
        runtime.claims.noteRouted("dev", CUSTOMER, 60_000);
        assert.equal((await as(DEV, { threadId: CUSTOMER })).error, undefined);
        assert.equal(rx.seen.length, 1);
    });

    it("refuses a bad tool name or args before asking", async () => {
        const { as, rx } = setup();
        assert.match((await as(DEV, { tool: "Bad Name" })).error, /`tool`/);
        assert.match((await as(DEV, { tool: "tasks", args: [] })).error, /`args`/);
        assert.equal(rx.seen.length, 0);
    });

    it("is told in the instructions only to a bound agent, when the key is set", () => {
        const routing = routingOf();
        const line = /`zalo_inbox` `assistant` lists the tools/;
        const owner = /owner's rights come only with `msgId`/;
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), line);
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), owner);
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: AI }, routing), routing), line);
        const off = routingOf({ assistant: null });
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: DEV }, off), off), line);
    });
});
