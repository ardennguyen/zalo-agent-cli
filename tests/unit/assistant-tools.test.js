/**
 * The account's assistant features for the routed agents and the other MCP connections (`routing.assistant`,
 * `zalo_inbox` `assistant` and `owner_access`): the key's check, what reaches the receiver (signed, with the caller and
 * conversation), what comes back, the refusals, and the owner's proofs: his message (My Documents tagged, a Zalo Bot
 * that links him, routed to the agent by its trigger; one request each), his own OAuth connection the console
 * vouched for (never an API key), and the conversation a proof opens outside the agent's routes, only for a while.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { checkAssistant, createAssistantClient } from "../../src/mcp/assistant-tools.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { inboxInstructions, resolveCaller, resolveRouting } from "../../src/mcp/agents.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";
import { OWNER_ACCESS_MS, OWNER_PROOFS_FILE, createOwnerAccess } from "../../src/mcp/owner-access.js";
import { createOAuthStore, ownerGrantOf } from "../../src/mcp/mcp-oauth.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWN_ID = "1001";
const CUSTOMER = "5001";
const OTHER = "5002";
const MY_DOCS = "9009";
const SECRET = "test-webhook-secret";
const URL_ = "https://receiver.example.com/hooks/engine/acct/assistant";
const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    { slug: "claude", name: "Claude", credential: "connector:claude" },
];
const AI = "apikey:0123456789ab";
const DEV = "apikey:ba9876543210";
const GRANT = "0123456789abcdef01234567";
const OTHER_GRANT = "fedcba9876543210fedcba98";
/** The owner's own OAuth connection to the agent `claude` (vouched), and another one to it (not vouched). */
const CLAUDE_OWNER = { credential: `oauth:app/${GRANT}`, agent: "claude" };
const CLAUDE_OTHER = { credential: `oauth:app/${OTHER_GRANT}`, agent: "claude" };
/** An account-level OAuth connection (no agent) the owner vouched for, and an account-level API key. */
const APP_OWNER = { credential: `oauth:app/${GRANT}` };
const KEY = { credential: "apikey:aaaaaaaaaaaa", label: "Reports script" };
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

function setup({
    extra = {},
    answer = () => ({ body: { tools: [] } }),
    buffered = [],
    vouched = [GRANT],
    botOwners = {},
    clock = { t: Date.now() },
} = {}) {
    const routing = routingOf(extra);
    const events = [];
    const access = createOwnerAccess({ now: () => clock.t, onOpen: (ids) => events.push(ids) });
    const runtime = createRouterRuntime({
        routingNow: () => routing,
        getApi: () => ({}),
        ids: () => ({ ownId: OWN_ID, send2meId: MY_DOCS }),
        ownerAccess: access,
        now: () => clock.t,
    });
    const rx = receiver(answer);
    const client = createAssistantClient({ secret: () => SECRET, accountId: () => OWN_ID, fetch: rx.fetch });
    const handler = (assistant) =>
        inboxHandler({
            callerOf: (consumer) => resolveCaller(caller, routing, consumer),
            routingNow: () => routing,
            presence: null,
            router: runtime,
            assistant,
            lookup: (id) => buffered.find((m) => String(m.msgId) === id) ?? null,
            ownId: () => OWN_ID,
            myDocs: (t) => [OWN_ID, MY_DOCS].includes(String(t)),
            botOwnersOf: (bot) => botOwners[bot] ?? [],
            ownerGrantOf: (credential) => {
                const g = String(credential).split("/")[1];
                return String(credential).startsWith("oauth:app/") && vouched.includes(g)
                    ? { grantId: g, by: "member-1" }
                    : null;
            },
            ownerAccess: access,
        });
    let caller = null;
    const run = async (who, args, { assistant = client } = {}) => {
        caller = typeof who === "string" ? { credential: who } : who;
        const r = await handler(assistant)(args);
        return r.isError ? { error: r.content[0].text, raw: r } : JSON.parse(r.content[0].text);
    };
    const as = (who, args, opts) => run(who, { action: "assistant", ...args }, opts);
    const openFor = (who, args) => run(who, { action: "owner_access", ...args });
    return { as, openFor, rx, runtime, routing, events, access, clock };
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

const OWNER = "9001";
const msg = (o) => ({
    msgId: "m1",
    threadId: CUSTOMER,
    senderId: OWNER,
    timestamp: Date.now() - 60_000,
    route: { to: "dev", by: "trigger" },
    ...o,
});

describe("zalo_inbox assistant: the owner's message proves one request", () => {
    it("forwards a signed ownerRequest for the owner's message the engine routed to this agent by its trigger", async () => {
        const { as, rx } = setup({ buffered: [msg({}), msg({ msgId: "m2", senderId: OWN_ID, isSelf: true })] });
        assert.equal((await as(DEV, { msgId: "m1" })).error, undefined);
        const want = {
            kind: "message",
            msgId: "m1",
            threadId: CUSTOMER,
            fromThreadId: CUSTOMER,
            senderId: OWNER,
            source: "routed",
        };
        assert.deepEqual(rx.seen[0].payload.ownerRequest, want);
        await as(DEV, { msgId: "m2", tool: "schedules", args: { action: "list" } });
        assert.deepEqual(rx.seen[1].payload.ownerRequest, { ...want, msgId: "m2", senderId: OWN_ID });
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

    it("a proving message proves one request: a second call with it is refused PROOF_USED", async () => {
        const { as, rx } = setup({ buffered: [msg({})] });
        assert.equal((await as(DEV, { msgId: "m1" })).error, undefined, "a list uses nothing");
        assert.equal((await as(DEV, { msgId: "m1", tool: "tasks", args: {} })).error, undefined);
        assert.match((await as(DEV, { msgId: "m1", tool: "tasks", args: {} })).error, /PROOF_USED/);
        assert.equal(rx.seen.length, 2);
    });

    it("used proofs survive a restart (kept in the account folder, ids and times only)", () => {
        const dir = mkdtempSync(join(tmpdir(), "owner-proofs-"));
        try {
            createOwnerAccess({ accountDir: dir }).use("m7");
            assert.equal(createOwnerAccess({ accountDir: dir }).isUsed("m7"), true);
            assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, OWNER_PROOFS_FILE), "utf8")).used), ["m7"]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("the owner's tagged message in My Documents proves, for an agent and for a connection with no agent", async () => {
        const tagged = (id, route) =>
            msg({ msgId: id, threadId: MY_DOCS, senderId: OWN_ID, isSelf: true, myDocuments: true, route });
        const { as, rx } = setup({
            buffered: [
                tagged("t1", { to: "ai", by: "myDocuments" }),
                tagged("t2", undefined),
                tagged("n1", { to: "nobody", by: "myDocuments" }),
                msg({ msgId: "dm", threadId: OTHER, senderId: OWN_ID, isSelf: true, route: undefined }),
            ],
        });
        await as(DEV, { msgId: "t1", tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[0].payload.ownerRequest, {
            kind: "message",
            msgId: "t1",
            threadId: MY_DOCS,
            fromThreadId: MY_DOCS,
            senderId: OWN_ID,
            source: "my-documents",
        });
        // No judgment by routing: the receiver checks the tag by the assistant's own names.
        await as(KEY, { msgId: "t2", tool: "tasks", args: {} });
        assert.equal(rx.seen[1].payload.ownerRequest.tagCheck, true);
        assert.equal(rx.seen[1].payload.agent, null);
        // Untagged My Documents, or the owner's own message anywhere else, proves nothing for a connection.
        assert.match((await as(KEY, { msgId: "n1" })).error, /NOT_OWNER_REQUEST/);
        assert.match((await as(KEY, { msgId: "dm" })).error, /NOT_OWNER_REQUEST/);
        assert.match(
            (await as(KEY, { msgId: "m1" })).error,
            /NOT_OWNER_REQUEST/,
            "a route to an agent is not a connection's",
        );
        assert.equal(rx.seen.length, 2);
    });

    it("the owner's message to a Zalo Bot that links him proves; an unlinked bot or another bot user does not", async () => {
        const botMsg = (id, bot, sender) =>
            msg({ msgId: id, threadId: `zb:${bot}:42`, threadType: "dm", senderId: sender, route: undefined });
        const { as, rx } = setup({
            botOwners: { shop: ["bu-owner"] },
            buffered: [
                botMsg("b1", "shop", "bu-owner"),
                botMsg("b2", "shop", "bu-customer"),
                botMsg("b3", "news", "bu-owner"),
                { ...botMsg("b4", "shop", "bu-owner"), threadType: "group" },
            ],
        });
        await as(KEY, { msgId: "b1", tool: "tasks", args: {} });
        assert.deepEqual(rx.seen[0].payload.ownerRequest, {
            kind: "message",
            msgId: "b1",
            threadId: "zb:shop:42",
            fromThreadId: "zb:shop:42",
            senderId: OWN_ID,
            source: "bot-owner",
        });
        for (const id of ["b2", "b3", "b4"])
            assert.match((await as(KEY, { msgId: id })).error, /NOT_OWNER_REQUEST/, id);
        assert.match((await as(DEV, { msgId: "b2" })).error, /NOT_OWNER_REQUEST/, "for an agent too");
        assert.equal(rx.seen.length, 1);
    });

    it("without msgId no ownerRequest is sent, so the receiver gives anyone else's rights", async () => {
        const { as, rx } = setup({ buffered: [msg({})] });
        await as(DEV, { tool: "schedules", args: { action: "create", ownerRequest: { msgId: "m1" } } });
        assert.equal(rx.seen[0].payload.ownerRequest, undefined, "an agent's args never carry it to the top");
    });
});

describe("zalo_inbox assistant: the owner's own OAuth connection", () => {
    it("an OAuth connection the console vouched for is the owner's, with no message", async () => {
        const { as, rx } = setup();
        await as(CLAUDE_OWNER, { tool: "schedules", args: { action: "list" } });
        assert.deepEqual(rx.seen[0].payload.ownerRequest, {
            kind: "oauth-owner",
            grantId: GRANT,
            by: "member-1",
            senderId: OWN_ID,
        });
        assert.equal(rx.seen[0].payload.agent, "claude");
        // An account-level connection (no agent) the owner vouched for: the same.
        await as(APP_OWNER, { tool: "schedules", args: { action: "list" } });
        assert.equal(rx.seen[1].payload.ownerRequest.kind, "oauth-owner");
        assert.deepEqual(rx.seen[1].payload.connection, { credential: APP_OWNER.credential, name: null });
    });

    it("another OAuth connection, an API key and an unbound key get no owner rights", async () => {
        const { as, rx } = setup();
        await as(CLAUDE_OTHER, { tool: "tasks", args: {} });
        await as(DEV, { tool: "tasks", args: {} });
        await as(KEY, { tool: "tasks", args: {} });
        for (const s of rx.seen) assert.equal(s.payload.ownerRequest, undefined);
        assert.deepEqual(rx.seen[2].payload.connection, { credential: KEY.credential, name: "Reports script" });
    });

    it("an API key is never the owner's, even if its id were vouched", async () => {
        const { as, rx } = setup({ vouched: ["aaaaaaaaaaaa"] });
        await as(KEY, { tool: "tasks", args: {} });
        assert.equal(rx.seen[0].payload.ownerRequest, undefined);
    });

    it("the vouch is read from the grant store: set, cleared, another client's grant, an API key", () => {
        const dir = mkdtempSync(join(tmpdir(), "oauth-owner-"));
        try {
            const store = createOAuthStore({ file: join(dir, "oauth-state.json") });
            const { fam } = store.createFamily({ cid: "app", scp: "mcp:tools", aud: "x", iss: "y", accessExp: 2e9 });
            assert.equal(ownerGrantOf(store, `oauth:app/${fam}`), null, "not vouched yet");
            assert.equal(store.setOwner(fam, true, "member-1"), true);
            assert.equal(ownerGrantOf(store, `oauth:app/${fam}`).by, "member-1");
            assert.equal(store.listGrants()[0].owner, true);
            assert.equal(ownerGrantOf(store, `oauth:other/${fam}`), null, "another client's");
            assert.equal(ownerGrantOf(store, `apikey:${fam.slice(0, 12)}`), null);
            store.setOwner(fam, false);
            assert.equal(ownerGrantOf(store, `oauth:app/${fam}`), null, "cleared");
            assert.equal(store.setOwner("0".repeat(24), true), false, "no such grant");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("zalo_inbox owner_access: acting outside the routes with the owner's proof", () => {
    const isolated = { isolation: true, routes: [] };

    it("without proof the conversation stays NOT_ROUTED", async () => {
        const { as, openFor, rx } = setup({ extra: isolated });
        assert.match((await as(DEV, { threadId: OTHER })).error, /NOT_ROUTED/);
        assert.match((await openFor(DEV, { threadId: OTHER })).error, /NOT_OWNER_REQUEST/);
        assert.match((await openFor(CLAUDE_OTHER, { threadId: OTHER })).error, /NOT_OWNER_REQUEST/);
        assert.equal(rx.seen.length, 0);
    });

    it("the owner's message opens only the conversation it names, only for the window, audited with ids only", async () => {
        const { as, openFor, runtime, events, clock } = setup({ extra: isolated, buffered: [msg({})] });
        const who = resolveCaller({ credential: DEV }, routingOf(isolated));
        assert.equal(runtime.mayRead(who, OTHER), false);
        const r = await openFor(DEV, { threadId: OTHER, msgId: "m1" });
        assert.equal(r.proof, "message");
        assert.equal(runtime.mayRead(who, OTHER), true);
        assert.equal(runtime.guard(who, OTHER).ok, true, "Zalo sends there pass the guard");
        assert.equal(runtime.mayRead(who, "5003"), false, "another conversation stays closed");
        assert.equal(runtime.guard(who, "5003").code, "NOT_ROUTED");
        // The assistant's tools there carry the owner's request, from the window.
        const listed = await as(DEV, { threadId: OTHER });
        assert.equal(listed.ownerProof, "message");
        assert.deepEqual(Object.keys(events[0]).sort(), ["by", "credential", "msgId", "proof", "threadId", "until"]);
        assert.equal(events[0].msgId, "m1");
        clock.t += OWNER_ACCESS_MS + 1;
        assert.equal(runtime.mayRead(who, OTHER), false, "the window closed");
        assert.match((await as(DEV, { threadId: OTHER })).error, /NOT_ROUTED/);
        assert.match((await openFor(DEV, { threadId: OTHER, msgId: "m1" })).error, /PROOF_USED|NOT_OWNER_REQUEST/);
    });

    it("the owner's own OAuth connection opens a conversation with no message; another agent gets nothing", async () => {
        const { openFor, runtime } = setup({ extra: isolated });
        assert.equal((await openFor(CLAUDE_OWNER, { threadId: OTHER })).proof, "oauth-owner");
        const routing = routingOf(isolated);
        assert.equal(runtime.mayRead(resolveCaller(CLAUDE_OWNER, routing), OTHER), true);
        assert.equal(runtime.mayRead(resolveCaller(CLAUDE_OTHER, routing), OTHER), false, "not the other grant");
        assert.equal(runtime.mayRead(resolveCaller({ credential: DEV }, routing), OTHER), false);
    });

    it("an OAuth owner's opening is confirmed by the receiver every time; refused or unreachable, nothing opens", async () => {
        let verdict = { body: { ok: true } };
        const { openFor, runtime, rx } = setup({
            extra: isolated,
            answer: (p) => (p.op === "verify" ? verdict : { body: {} }),
        });
        const routing = routingOf(isolated);
        const who = resolveCaller(CLAUDE_OWNER, routing);
        verdict = { status: 403, body: { code: "NOT_OWNER_REQUEST", message: "no longer the owner's" } };
        assert.match((await openFor(CLAUDE_OWNER, { threadId: OTHER })).error, /NOT_OWNER_REQUEST/);
        assert.equal(runtime.mayRead(who, OTHER), false, "SAGENT refused: nothing opened");
        assert.equal(rx.seen[0].payload.op, "verify");
        assert.deepEqual(rx.seen[0].payload.ownerRequest, {
            kind: "oauth-owner",
            grantId: GRANT,
            by: "member-1",
            threadId: OTHER,
            senderId: OWN_ID,
        });
        verdict = new Error("down");
        assert.match((await openFor(CLAUDE_OWNER, { threadId: OTHER })).error, /could not be confirmed/);
        assert.equal(runtime.mayRead(who, OTHER), false);
        verdict = { body: { ok: true } };
        assert.equal((await openFor(CLAUDE_OWNER, { threadId: OTHER })).proof, "oauth-owner");
        assert.equal(runtime.mayRead(who, OTHER), true);
        assert.equal(rx.seen.length, 3, "asked on every opening");
    });

    it("an OAuth owner's window closes as soon as the mark is cleared", () => {
        let marked = true;
        const access = createOwnerAccess({ stillValid: (_who, proof) => proof.kind !== "oauth-owner" || marked });
        const who = { agent: { slug: "claude" }, credential: CLAUDE_OWNER.credential };
        access.open(who, OTHER, { kind: "oauth-owner", grantId: GRANT });
        access.open(who, "5003", { kind: "message", msgId: "m9" });
        assert.ok(access.proofFor(who, OTHER));
        marked = false;
        assert.equal(access.proofFor(who, OTHER), null, "closed with the mark");
        assert.equal(access.proofFor(who, OTHER), null, "and stays closed");
        assert.ok(access.proofFor(who, "5003"), "a message's window is not the mark's");
    });

    it("an assistant call with the proof opens its conversation; a list looks without using the proof", async () => {
        const { as, runtime } = setup({ extra: isolated, buffered: [msg({})] });
        const who = resolveCaller({ credential: DEV }, routingOf(isolated));
        assert.equal((await as(DEV, { threadId: OTHER, msgId: "m1" })).error, undefined);
        assert.equal(runtime.mayRead(who, OTHER), false, "a list opens nothing");
        assert.equal((await as(DEV, { threadId: OTHER, msgId: "m1", tool: "tasks", args: {} })).error, undefined);
        assert.equal(runtime.mayRead(who, OTHER), true);
    });

    it("a connection routing does not limit is told nothing needed opening", async () => {
        const { openFor } = setup({ extra: isolated });
        const r = await openFor(APP_OWNER, { threadId: OTHER });
        assert.equal(r.proof, "oauth-owner");
        assert.match(r.note, /does not limit/);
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

    it("passes a connection bound to no agent as its connection; refuses the assistant itself and no key", async () => {
        const { as, rx } = setup();
        assert.equal((await as("open", {})).error, undefined);
        assert.deepEqual(rx.seen[0].payload, {
            op: "list",
            agent: null,
            connection: { credential: "open", name: null },
            accountId: OWN_ID,
        });
        assert.match((await as(AI, {})).error, /NOT_FOR_ASSISTANT/);
        assert.match((await as(DEV, {}, { assistant: null })).error, /ASSISTANT_OFF/);
        const off = setup({ extra: { assistant: null } });
        assert.match((await off.as(DEV, {})).error, /ASSISTANT_OFF/);
        assert.equal(rx.seen.length + off.rx.seen.length, 1, "nothing else was asked");
    });

    it("refuses a conversation never routed to the agent under per-agent privacy", async () => {
        const { as, rx, runtime } = setup({ extra: { isolation: true, routes: [] } });
        assert.match((await as(DEV, { threadId: CUSTOMER })).error, /NOT_ROUTED/);
        assert.equal(rx.seen.length, 0);
        runtime.claims.noteRouted("dev", CUSTOMER, 60_000);
        assert.equal((await as(DEV, { threadId: CUSTOMER })).error, undefined);
        assert.equal(rx.seen.length, 1);
        // A connection bound to no agent keeps its Zalo access as before: routing does not limit it.
        assert.equal((await as(KEY, { threadId: OTHER })).error, undefined);
    });

    it("refuses a bad tool name or args before asking", async () => {
        const { as, rx } = setup();
        assert.match((await as(DEV, { tool: "Bad Name" })).error, /`tool`/);
        assert.match((await as(DEV, { tool: "tasks", args: [] })).error, /`args`/);
        assert.equal(rx.seen.length, 0);
    });

    it("is told in the instructions, with what needs the owner's proof, when the key is set", () => {
        const routing = routingOf();
        const line = /`zalo_inbox` `assistant` lists the tools/;
        const proof = /needs the owner's proof/;
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), line);
        assert.match(inboxInstructions(resolveCaller({ credential: DEV }, routing), routing), proof);
        assert.match(inboxInstructions(resolveCaller(KEY, routing), routing), line, "a connection with no agent too");
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: AI }, routing), routing), line);
        const off = routingOf({ assistant: null });
        assert.doesNotMatch(inboxInstructions(resolveCaller({ credential: DEV }, off), off), line);
        const noAgents = resolveRouting({ policy: { routing: { assistant: { url: URL_ } } }, log: () => {} });
        assert.match(inboxInstructions(resolveCaller(KEY, noAgents), noAgents), line, "routing off: still told");
    });
});
