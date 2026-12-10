/**
 * The Companion's own work (3.9.1, 3.11): the Companion's runtime says `X-Zalo-Call: none` on the requests it makes
 * for itself (its system work: the account's and the owner's names, the owner's My Documents), and those act for the
 * owner. Without the header (a run through the runtime's relay) its key acts for the owner too, naming no message
 * (owner, 2026-12-10: every signed-in connection does), and a request naming the message it answers (`forMsgId`) is
 * kept to that sender's conversation (rule 5), header or not. No other agent can use the header; it changes nothing
 * for them.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import {
    CALL_HEADER,
    createAgentPresence,
    createSentByStore,
    resolveCaller,
    resolveRouting,
    withCallHeader,
} from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const AUTH = "test-token-companion-own-work";
const OWN_ID = "1001";
const OWNER = "9001";
const MYDOCS = "9009";
const CUSTOMER = "5001";
const AGENTS = [
    // The Companion's agent, on the engine's own token here (SAGENT's system key in production).
    { slug: "ai", name: "AI", credential: "legacy", kind: "companion" },
    { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
];
// Routing off, as on the accounts that showed it: the Companion gets every message with its sender's rule.
const ROUTING = {
    enabled: false,
    owners: [OWNER],
    access: { groups: [{ id: "me", who: "owner", level: "full" }], default: "reply" },
};

const DIR = mkdtempSync(join(SANDBOX_HOME, "companion-own-work-"));
initDb(join(DIR, "zalo.sqlite"));
upsertThread({ threadId: MYDOCS, type: "dm", name: "My Documents", lastUpdate: 1700000000000 });
upsertThread({ threadId: CUSTOMER, type: "dm", name: "Customer", lastUpdate: 1700000000000 });
insertMessage({
    msgId: "7100000000001",
    threadId: MYDOCS,
    senderId: OWN_ID,
    senderName: "",
    text: "a note to self",
    timestamp: 1700000000000,
    type: "text",
    raw_data: JSON.stringify({ msgType: "webchat", cliMsgId: "1700000000001", uidFrom: "0", content: "x" }),
});

const sends = [];
const api = {
    getOwnId: () => OWN_ID,
    sendMessage: async (_content, threadId) => (sends.push(String(threadId)), { msgId: `81000000000${sends.length}` }),
    getContext: () => ({ loginInfo: { send2me_id: MYDOCS } }),
    getLabels: async () => ({ labelData: [] }),
    fetchAccountInfo: async () => ({ profile: { userId: OWN_ID, displayName: "Shop Account", zaloName: "Shop" } }),
    getUserInfo: async (id) => ({
        changed_profiles: { [id]: { userId: id, displayName: "Owner Person", zaloName: "Owner" } },
    }),
};
const routingNow = () => resolveRouting({ policy: { routing: { ...ROUTING, agents: AGENTS } } });
const runtime = createRouterRuntime({
    routingNow,
    getApi: () => api,
    ids: () => ({ ownId: OWN_ID, send2meId: MYDOCS }),
    presence: createAgentPresence(),
    sentBy: createSentByStore(null),
    lang: "en",
    log: () => {},
});
const buffer = {
    router: runtime,
    read: () => ({ messages: [], cursor: 0 }),
    getStats: () => [],
    getThreadType: () => "dm",
    markRead: () => 0,
    readCursor: () => 0,
};

let server;
let port;
before(async () => {
    // A customer's message: the Companion gets it with his rule (reply).
    const m = await runtime.onIncoming({
        threadId: CUSTOMER,
        threadType: "dm",
        senderId: CUSTOMER,
        text: "hello",
        type: "text",
        msgId: "m1",
    });
    assert.deepEqual([m.calls.ai.owner, m.calls.ai.level], [false, "reply"]);
    server = createHTTPServer(
        registerTools,
        {
            api,
            buffer,
            filter: { isWatched: () => true },
            config: { routing: { ...ROUTING, agents: AGENTS } },
            nameCache: { ready: true, get: () => null, search: () => [] },
            accountDir: DIR,
        },
        0,
        AUTH,
        "127.0.0.1",
    );
    await new Promise((r) => server.once("listening", r));
    port = server.address().port;
});
after(() => new Promise((r) => server.close(r)));

/** One tools/call over HTTP with the Companion's credential; `own`: the runtime's own work (`X-Zalo-Call: none`). */
async function rpc(name, args, { own = false } = {}) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const raw = await new Promise((resolve, reject) => {
        const r = http.request(
            {
                host: "127.0.0.1",
                port,
                path: "/mcp",
                method: "POST",
                agent: false,
                headers: {
                    authorization: `Bearer ${AUTH}`,
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                    ...(own ? { [CALL_HEADER]: "none" } : {}),
                },
            },
            (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => resolve(Buffer.concat(chunks).toString()));
            },
        );
        r.on("error", reject);
        r.end(body);
    });
    const line = raw.trim().startsWith("{")
        ? raw
        : raw
              .split("\n")
              .find((l) => l.startsWith("data: "))
              .slice(6);
    const result = JSON.parse(line).result;
    const text = result?.content?.[0]?.text ?? "";
    if (result?.isError) return { error: text };
    return JSON.parse(text);
}

describe("the Companion's own work and its runs: the header, forMsgId and the rules", () => {
    it("without the header (a run through the relay) the Companion's key acts for the owner, naming no message", async () => {
        // Naming no message: My Documents and the customer's DM, read and sent to, as the owner.
        for (const threadId of [MYDOCS, "me", CUSTOMER]) {
            const r = await rpc("zalo_get_history", { threadId, limit: 5 });
            assert.equal(r.error, undefined, `${threadId}: ${JSON.stringify(r)}`);
        }
        const docs = await rpc("zalo_get_history", { threadId: MYDOCS, limit: 10 });
        assert.deepEqual(
            docs.messages.map((m) => m.msgId),
            ["7100000000001"],
        );
        const before = sends.length;
        for (const threadId of [MYDOCS, CUSTOMER]) {
            const r = await rpc("zalo_send_message", { threadId, text: "x", format: "plain" });
            assert.equal(r.error, undefined, `${threadId}: ${JSON.stringify(r)}`);
        }
        assert.deepEqual(sends.slice(before), [MYDOCS, CUSTOMER]);
        // Answering the customer's message: a send to another conversation is refused, nothing sent.
        const elsewhere = await rpc("zalo_send_message", {
            threadId: "5002",
            text: "x",
            format: "plain",
            forMsgId: "m1",
        });
        assert.match(elsewhere.error ?? "", /OUTSIDE_SENDER_RULE/, JSON.stringify(elsewhere));
        assert.equal(sends.length, before + 2);
        // Answering the customer's message: his DM by his rule (reply here).
        const customer = await rpc("zalo_get_history", { threadId: CUSTOMER, limit: 5, forMsgId: "m1" });
        assert.equal(customer.error, undefined, customer.error);
        // Answering the customer's message: nothing outside his conversation, not even a lookup.
        for (const [name, args] of [
            ["zalo_lookup_user", { self: true, forMsgId: "m1" }],
            ["zalo_lookup_user", { userId: OWNER, forMsgId: "m1" }],
            ["zalo_get_history", { threadId: MYDOCS, forMsgId: "m1" }],
        ]) {
            const r = await rpc(name, args);
            assert.match(r.error ?? "", /OUTSIDE_SENDER_RULE/, `${name} ${JSON.stringify(args)}: ${JSON.stringify(r)}`);
        }
    });

    it("with `X-Zalo-Call: none` (the runtime's system work) it reads its own name, the owner's and My Documents", async () => {
        const self = await rpc("zalo_lookup_user", { self: true }, { own: true });
        assert.equal(self.error, undefined, self.error);
        assert.deepEqual([self.ownId, self.displayName, self.myDocumentsId], [OWN_ID, "Shop Account", MYDOCS]);
        const owner = await rpc("zalo_lookup_user", { userId: OWNER }, { own: true });
        assert.equal(owner.error, undefined, owner.error);
        assert.equal(owner.userId, OWNER);
        assert.equal(owner.profile?.displayName, "Owner Person");
        const docs = await rpc("zalo_get_history", { threadId: MYDOCS, limit: 10 }, { own: true });
        assert.equal(docs.error, undefined, docs.error);
        assert.deepEqual(
            docs.messages.map((m) => m.msgId),
            ["7100000000001"],
        );
        // A request without the header reads it too (every signed-in connection acts for the owner).
        assert.equal((await rpc("zalo_get_history", { threadId: MYDOCS })).error, undefined);
    });

    it("naming a message still makes the request that sender's, header or not", async () => {
        const r = await rpc("zalo_get_history", { threadId: MYDOCS, forMsgId: "m1" }, { own: true });
        assert.match(r.error ?? "", /OUTSIDE_SENDER_RULE/, JSON.stringify(r));
    });
});

describe("the header is the Companion's only", () => {
    const routing = routingNow();
    it("is read from the request: `none` only", () => {
        const base = { credential: "legacy" };
        assert.equal(withCallHeader(base, { [CALL_HEADER]: "none" }).noCall, true);
        assert.equal(withCallHeader(base, { [CALL_HEADER]: " None " }).noCall, true);
        assert.equal(withCallHeader(base, { [CALL_HEADER]: "c0123456789ab" }), base);
        assert.equal(withCallHeader(base, {}), base);
    });

    it("another agent's request with it is an ordinary one: the header changes nothing", () => {
        const dev = resolveCaller({ credential: "apikey:ba9876543210", noCall: true }, routing);
        assert.equal(dev.agent.slug, "dev");
        assert.equal(dev.noCall, undefined, "only the companion's agent keeps noCall");
        const ai = resolveCaller({ credential: "legacy", noCall: true }, routing);
        assert.equal(ai.noCall, true);
        // Dev's key acts for the owner naming no message, header or not; naming the customer's message, his rule.
        assert.equal(runtime.access(dev, MYDOCS, "read").ok, true);
        assert.equal(runtime.access(dev, null, "full").actingFor.owner, true);
        assert.equal(runtime.access(dev, MYDOCS, "read", { forMsgId: "m1" }).code, "OUTSIDE_SENDER_RULE");
        assert.equal(runtime.access(ai, MYDOCS, "read").ok, true);
        assert.equal(runtime.access(ai, null, "full").actingFor.owner, true);
    });
});

describe("calls and done: kept one release, nothing to open or close", () => {
    it("`calls` is empty and `done` changes nothing", async () => {
        const m2 = await runtime.onIncoming({
            threadId: CUSTOMER,
            threadType: "dm",
            senderId: CUSTOMER,
            text: "one more thing",
            type: "text",
            msgId: "m2",
        });
        assert.deepEqual([m2.calls.ai.id, m2.calls.ai.forMsgId], [null, "m2"]);
        assert.deepEqual((await rpc("zalo_inbox", { action: "calls" })).calls, []);
        const done = await rpc("zalo_inbox", { action: "done", callId: "c0123456789ab", msgId: "m1" });
        assert.deepEqual([done.closed, done.open], [[], []]);
        // The message still decides the same afterwards.
        const r = await rpc("zalo_get_history", { threadId: CUSTOMER, forMsgId: "m2", limit: 5 });
        assert.equal(r.error, undefined, r.error);
    });
});
