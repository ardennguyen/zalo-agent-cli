/**
 * The MCP server on SDK 2.x (src/mcp/new-server.js, tool-layer.js, tool-meta.js, server-extensions.js, task-store.js,
 * sync-jobs.js), driven by the SDK's own client over an in-memory pipe through `serveStdio`, as a client sees it.
 *
 * What would turn each test red:
 * - a 2026-07-28 client negotiated down to 2025-11-25, or a 2025-era client no longer served;
 * - a tool missing one of the five annotations, a root combinator in a schema, alwaysLoad on any tool but the two;
 * - a read tool without structuredContent, or a structured reply that dropped its JSON text;
 * - a guarded action done before its form was accepted with `confirm: true`, done on a declined or "no" answer, or
 *   an approval that carries over to other arguments; a forged requestState accepted;
 * - zalo_sync not answered as a task to a client that declared the tasks extension, tasks/cancel not reaching the job,
 *   or a task/job result lost on restart;
 * - a skills folder with a skill not served, or a missing/empty one failing the server;
 * - the middleware run in another order than listed.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { once } from "node:events";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createStageLock } from "../../src/core/daemon-channel.js";
import { initDb, insertMessage, recordSyncGap, upsertThread } from "../../src/core/db.js";
import { gateMcp } from "../../src/core/confirm-guard.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { newMcpServer } from "../../src/mcp/new-server.js";
import { createSyncJobs, SYNC_JOBS_FILE } from "../../src/mcp/sync-jobs.js";
import { FileTaskStore, TASKS_FILE } from "../../src/mcp/task-store.js";
import { createToolLayer, objectSchemas } from "../../src/mcp/tool-layer.js";
import { ALWAYS_LOAD, TOOL_HINTS } from "../../src/mcp/tool-meta.js";
import {
    loadServerSkills,
    mcpSkillFiles,
    requestStateCodec,
    resetServerSkills,
    servedOverMcp,
} from "../../src/mcp/server-extensions.js";

assertSandboxed(CONFIG_DIR);
mkdirSync(CONFIG_DIR, { recursive: true });
const ROOT = mkdtempSync(join(CONFIG_DIR, "mcp-v2-"));

/** A sync job fixture whose runner the test finishes, and which stops on its signal like `messages`. */
function syncFixture(file = null) {
    const lock = createStageLock();
    let finish;
    let signal;
    const runner = (_params, _event, s) => {
        signal = s;
        return new Promise((resolve, reject) => {
            finish = resolve;
            s?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        });
    };
    const jobs = createSyncJobs({ runners: { messages: runner, media: runner, boards: runner }, lock, file });
    return { jobs, lock, finish: (v) => finish(v), signal: () => signal };
}

/** Serve a fresh server per connection through serveStdio over an in-memory pipe, and connect a client. */
async function connect({ modern = true, capabilities = {}, extensions = [], factory, jobs = null, accountDir } = {}) {
    const make =
        factory ??
        (() => {
            const server = newMcpServer("0.0.0", "", { accountDir: accountDir ?? mkdtempSync(join(ROOT, "acc-")) });
            registerTools(server, {}, {}, {}, {}, null, undefined, createStageLock(), jobs);
            return server;
        });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(make, { transport: st });
    const client = new Client(
        { name: "test", version: "1" },
        { capabilities, extensions, ...(modern ? { versionNegotiation: { mode: "auto" } } : {}) },
    );
    await client.connect(ct);
    return {
        client,
        close: async () => {
            await client.close().catch(() => null);
            await handle.close().catch(() => null);
        },
    };
}

const bodyOf = (r) => JSON.parse(r.content.find((c) => c.type === "text").text);

describe("both protocol eras over serveStdio", () => {
    it("a 2026-07-28 client and a 2025-era client both get the 39 tools", async () => {
        for (const [modern, version] of [
            [true, "2026-07-28"],
            [false, "2025-11-25"],
        ]) {
            const c = await connect({ modern });
            try {
                assert.equal(c.client.getNegotiatedProtocolVersion(), version);
                const { tools } = await c.client.listTools();
                assert.equal(tools.length, 39);
                assert.ok(c.client.getInstructions().length > 0);
            } finally {
                await c.close();
            }
        }
    });
});

describe("the answers of the tools that read, against their own output schemas", () => {
    it("are taken by a client that checks them", async () => {
        const db = initDb(join(ROOT, "answers.sqlite"));
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 5 });
        for (const n of [1, 2, 3])
            insertMessage({
                msgId: String(n),
                threadId: "7",
                senderId: "200",
                senderName: "Lan",
                text: `hello ${n}`,
                timestamp: n,
                type: "text",
                raw_data: {},
            });
        recordSyncGap(Date.UTC(2026, 8, 30, 8), Date.UTC(2026, 8, 30, 9), "startup-gap");
        const buffer = {
            read: () => ({ messages: [], cursor: 0, hasMore: false }),
            readCursor: () => 0,
            getStats: () => [{ threadId: "7", unread: 1 }],
            getThreadType: () => "group",
        };
        const api = { getOwnId: () => "100", getContext: () => ({ uid: "100" }) };
        const c = await connect({
            factory: () => {
                const server = newMcpServer("0.0.0", "", { accountDir: mkdtempSync(join(ROOT, "acc-")) });
                const f = syncFixture();
                registerTools(
                    server,
                    api,
                    buffer,
                    {},
                    {},
                    { ready: true, get: () => null, search: () => [] },
                    undefined,
                    f.lock,
                    f.jobs,
                );
                return server;
            },
        });
        try {
            // The client learns the schemas here and holds each answer against them.
            const { tools } = await c.client.listTools();
            const checked = new Set(tools.filter((t) => t.outputSchema).map((t) => t.name));
            for (const [name, args] of [
                ["zalo_coverage", {}],
                ["zalo_list_conversations", {}],
                ["zalo_list_conversations", { include: ["state"] }],
                ["zalo_get_history", { threadId: "7", threadType: "group", details: true, scan: 0 }],
                ["zalo_get_history", { threadId: "7", threadType: "group", around: "2", scan: 0 }],
                ["zalo_search_messages", { query: "hello" }],
                ["zalo_search_threads", { query: "G" }],
                ["zalo_list_threads", {}],
                ["zalo_sync_status", {}],
            ]) {
                assert.ok(checked.has(name), `${name} has an output schema`);
                const r = await c.client.callTool({ name, arguments: args });
                assert.ok(!r.isError, `${name}: ${r.content[0]?.text}`);
                assert.ok(r.structuredContent, name);
            }
            const r = await c.client.callTool({ name: "zalo_coverage", arguments: {} });
            assert.ok(r.structuredContent.unknown.every((s) => typeof s === "string"));
            assert.ok(r.structuredContent.unknown.length >= 1);
        } finally {
            await c.close();
            db.close();
        }
    });
});

describe("both protocol eras over HTTP (createMcpHandler)", () => {
    it("a 2026-07-28 client discovers and calls; a 2025-era POST is still served; the bearer is still checked", async () => {
        const f = syncFixture();
        const http = createHTTPServer(
            registerTools,
            { api: {}, buffer: {}, filter: {}, config: {}, stageLock: f.lock, syncJobs: f.jobs },
            0,
            "test-token",
        );
        if (!http.listening) await once(http, "listening");
        const url = new URL(`http://127.0.0.1:${http.address().port}/mcp`);
        const client = new Client({ name: "http-test", version: "1" }, { versionNegotiation: { mode: "auto" } });
        try {
            await client.connect(
                new StreamableHTTPClientTransport(url, {
                    requestInit: { headers: { authorization: "Bearer test-token" } },
                }),
            );
            assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
            assert.equal((await client.listTools()).tools.length, 39);
            const r = await client.callTool({ name: "zalo_sync_status", arguments: {} });
            assert.deepEqual(r.structuredContent, { state: "idle" });

            const legacy = await fetch(url, {
                method: "POST",
                headers: {
                    authorization: "Bearer test-token",
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
            });
            assert.equal(legacy.status, 200);
            const wire = await legacy.text();
            const data = wire.split("\n").find((line) => line.startsWith("data: "));
            assert.equal(JSON.parse(data ? data.slice(6) : wire).result.tools.length, 39);

            const anonymous = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }),
            });
            assert.equal(anonymous.status, 401);
        } finally {
            await client.close().catch(() => null);
            http.closeAllConnections?.();
            await new Promise((resolve) => http.close(resolve));
        }
    });
});

describe("tools/list as a client sees it", () => {
    it("every tool: a title, all five hints, a flat object schema; alwaysLoad on exactly two", async (t) => {
        const c = await connect();
        try {
            const { tools } = await c.client.listTools();
            assert.deepEqual(Object.keys(TOOL_HINTS).sort(), tools.map((t) => t.name).sort(), "one hint row per tool");
            for (const t of tools) {
                assert.ok(t.title, `${t.name}: title`);
                const a = t.annotations ?? {};
                assert.ok(a.title, `${t.name}: annotations.title`);
                for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"])
                    assert.equal(typeof a[k], "boolean", `${t.name}: ${k}`);
                assert.deepEqual(
                    { ...a, title: undefined },
                    { ...TOOL_HINTS[t.name], title: undefined },
                    `${t.name}: the table's hints`,
                );
                // A read-only tool is never destructive.
                if (a.readOnlyHint) assert.equal(a.destructiveHint, false, t.name);
                assert.equal(t.inputSchema.type, "object", `${t.name}: object root`);
                for (const k of ["anyOf", "oneOf", "allOf", "not"])
                    assert.equal(t.inputSchema[k], undefined, `${t.name}: no root ${k}`);
            }
            // The size a client puts in its model's context: 152,175 characters before the 4.0 rewrite.
            const listed = JSON.stringify(tools);
            t.diagnostic(`tools/list is ${listed.length} characters`);
            assert.ok(listed.length < 80_000, `tools/list is ${listed.length} characters`);
            assert.equal(listed.includes('"$schema"'), false, "no $schema per schema");
            assert.equal(listed.includes(String(Number.MAX_SAFE_INTEGER)), false, "no bound that bounds nothing");
            const withCallId = tools.filter((t) => t.inputSchema.properties?.callId).map((t) => t.name);
            assert.deepEqual(
                withCallId,
                ["zalo_inbox"],
                "callId is no input any more but of zalo_inbox, which reads it",
            );
            assert.ok(c.client.getInstructions().length < 4096, "instructions fit Claude Code's 4,096");
            const always = tools.filter((t) => t._meta?.["anthropic/alwaysLoad"] === true).map((t) => t.name);
            assert.deepEqual(always.sort(), [...ALWAYS_LOAD].sort());
            // The guarded tools say so honestly.
            for (const name of ["zalo_undo", "zalo_delete_message", "zalo_write", "zalo_group", "zalo_friend"])
                assert.equal(tools.find((t) => t.name === name).annotations.destructiveHint, true, name);
            for (const name of ["zalo_get_messages", "zalo_search_messages", "zalo_sync_status"]) {
                const t = tools.find((x) => x.name === name);
                assert.equal(t.annotations.readOnlyHint, true, name);
                assert.equal(t.outputSchema?.type, "object", `${name}: outputSchema`);
            }
        } finally {
            await c.close();
        }
    });
});

describe("structured results", () => {
    it("a read tool answers with structuredContent, its JSON text and a one-line summary", async () => {
        const f = syncFixture();
        const c = await connect({ jobs: f.jobs });
        try {
            const r = await c.client.callTool({ name: "zalo_sync_status", arguments: {} });
            assert.equal(r.isError, undefined);
            assert.deepEqual(r.structuredContent, { state: "idle" });
            assert.deepEqual(bodyOf(r), { state: "idle" }, "the JSON stays in the text for clients that read only it");
            assert.match(r.content.at(-1).text, /^zalo_sync_status: state idle\.$/);
        } finally {
            await c.close();
        }
    });
});

/** A server with one guarded test tool that counts what it did. */
function guardedFactory({ mode = "human", keys = ["group.leave"], done }) {
    return () => {
        const server = newMcpServer("0.0.0", "", { accountDir: mkdtempSync(join(ROOT, "acc-")), skills: false });
        const tools = createToolLayer(server, []);
        tools.registerTool(
            "test_guarded",
            { description: "test", inputSchema: { groupId: z.string(), confirm: z.boolean().optional() } },
            async ({ groupId, confirm }, ctx) => {
                for (const key of keys) {
                    const held = await gateMcp(
                        key,
                        { groupId },
                        { confirm, config: { confirmMode: mode }, server, extra: ctx },
                    );
                    if (held) return held;
                }
                done.push(groupId);
                return { content: [{ type: "text", text: JSON.stringify({ done: groupId }) }] };
            },
        );
        return server;
    };
}

describe("guarded actions: a form question in the call (2026-07-28 input_required)", () => {
    const formClient = async ({ answer, factory }) => {
        const asked = [];
        const c = await connect({ capabilities: { elicitation: { form: {} } }, factory });
        c.client.setRequestHandler("elicitation/create", async (request) => {
            asked.push(request.params);
            return answer(request.params, asked.length);
        });
        return { ...c, asked };
    };

    it("acts only after the form is accepted with confirm: true, and asks each guarded step once", async () => {
        const done = [];
        const c = await formClient({
            answer: () => ({ action: "accept", content: { confirm: true } }),
            factory: guardedFactory({ done, keys: ["group.leave", "group.disperse"] }),
        });
        try {
            const r = await c.client.callTool({ name: "test_guarded", arguments: { groupId: "g-1" } });
            assert.equal(r.isError, undefined, JSON.stringify(r));
            assert.deepEqual(bodyOf(r), { done: "g-1" });
            assert.deepEqual(done, ["g-1"], "done once, after both answers");
            assert.equal(c.asked.length, 2, "one question per guarded step");
            assert.equal(c.asked[0].requestedSchema.properties.confirm.type, "boolean");
            assert.deepEqual(Object.keys(c.asked[0].requestedSchema.properties), ["confirm"], "one boolean only");
        } finally {
            await c.close();
        }
    });

    it("a decline, a cancel or a 'no' does nothing and says not to retry", async () => {
        for (const answer of [
            () => ({ action: "decline" }),
            () => ({ action: "cancel" }),
            () => ({ action: "accept", content: { confirm: false } }),
        ]) {
            const done = [];
            const c = await formClient({ answer, factory: guardedFactory({ done }) });
            try {
                const r = await c.client.callTool({ name: "test_guarded", arguments: { groupId: "g-2" } });
                assert.equal(r.isError, true);
                const body = bodyOf(r);
                assert.equal(body.declined, true);
                assert.match(body.error, /Do not repeat the call/);
                assert.deepEqual(done, []);
            } finally {
                await c.close();
            }
        }
    });

    it("agent mode: confirm: true goes ahead unasked; without it a form client is asked instead of refused", async () => {
        const done = [];
        const c = await formClient({
            answer: () => ({ action: "accept", content: { confirm: true } }),
            factory: guardedFactory({ done, mode: "agent" }),
        });
        try {
            await c.client.callTool({ name: "test_guarded", arguments: { groupId: "g-3", confirm: true } });
            assert.equal(c.asked.length, 0);
            await c.client.callTool({ name: "test_guarded", arguments: { groupId: "g-4" } });
            assert.equal(c.asked.length, 1);
            assert.deepEqual(done, ["g-3", "g-4"]);
        } finally {
            await c.close();
        }
    });

    it("a client without form elicitation keeps today's answers: a refusal in agent mode", async () => {
        const done = [];
        const c = await connect({ factory: guardedFactory({ done, mode: "agent" }) });
        try {
            const r = await c.client.callTool({ name: "test_guarded", arguments: { groupId: "g-5" } });
            assert.equal(r.isError, true);
            assert.equal(bodyOf(r).confirmationRequired, true);
            assert.deepEqual(done, []);
        } finally {
            await c.close();
        }
    });

    it("an approval counts only for its own arguments, and a forged state is refused", async () => {
        const server = newMcpServer("0.0.0", "", { skills: false });
        const ctxFor = (args, state, responses) => ({
            mcpReq: {
                method: "tools/call",
                envelope: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
                requestState: () => state,
                inputResponses: responses,
            },
            toolCall: { name: "test_guarded", args, approved: new Set() },
        });
        const first = await gateMcp(
            "group.leave",
            { groupId: "g-6" },
            {
                config: { confirmMode: "human" },
                server,
                extra: ctxFor({ groupId: "g-6" }),
            },
        );
        assert.equal(first.resultType, "input_required");
        const [inputKey] = Object.keys(first.inputRequests);
        const sealed = first.requestState;
        const verified = await requestStateCodec.verify(sealed, ctxFor({}));
        const accepted = { [inputKey]: { action: "accept", content: { confirm: true } } };
        // The same answer replayed for other arguments: asked again, nothing approved.
        const other = await gateMcp(
            "group.leave",
            { groupId: "g-7" },
            {
                config: { confirmMode: "human" },
                server,
                extra: ctxFor({ groupId: "g-7" }, verified, accepted),
            },
        );
        assert.equal(other?.resultType, "input_required");
        // Its own arguments: approved.
        const own = await gateMcp(
            "group.leave",
            { groupId: "g-6" },
            {
                config: { confirmMode: "human" },
                server,
                extra: ctxFor({ groupId: "g-6" }, verified, accepted),
            },
        );
        assert.equal(own, null);
        // A state changed by the client fails its seal; one sealed for another caller fails its binding.
        const [head, body, mac] = sealed.split(".");
        const forged = `${head}.${Buffer.from(JSON.stringify({ p: { ...verified, approved: ["x"] }, exp: 9e9 })).toString("base64url")}.${mac}`;
        assert.notEqual(forged.split(".")[1], body);
        await assert.rejects(requestStateCodec.verify(forged, ctxFor({})));
        await assert.rejects(
            requestStateCodec.verify(sealed, { ...ctxFor({}), http: { authInfo: { clientId: "apikey:other" } } }),
        );
    });
});

describe("zalo_sync as a task (io.modelcontextprotocol/tasks)", () => {
    const request = { requestId: "task-1", stage: "messages", days: 1 };

    it("a client that declared tasks gets a task that follows the job to its result", async () => {
        const f = syncFixture();
        const tasks = new TasksClientExtension();
        const c = await connect({ jobs: f.jobs, extensions: [tasks] });
        try {
            const out = await tasks.callTool({ name: "zalo_sync", arguments: request });
            assert.equal(out.kind, "task");
            const job = f.jobs.status();
            assert.equal(job.state, "running");
            const got = await tasks.get(out.task.taskId);
            assert.equal(got.status, "working");
            assert.match(got.statusMessage, /messages sync running/);
            f.finish({ reason: "complete", messagesSaved: 3 });
            const final = await tasks.waitFor(out.task.taskId, { pollIntervalMs: 5 });
            assert.equal(final.status, "completed");
            const result = JSON.parse(final.result.content[0].text);
            assert.equal(result.jobId, job.jobId);
            assert.equal(result.result.messagesSaved, 3);
        } finally {
            await c.close();
        }
    });

    it("tasks/cancel stops the job; a client without tasks gets the job as before", async () => {
        const f = syncFixture();
        const tasks = new TasksClientExtension();
        const c = await connect({ jobs: f.jobs, extensions: [tasks] });
        try {
            const out = await tasks.callTool({ name: "zalo_sync", arguments: { ...request, requestId: "task-2" } });
            await tasks.cancel(out.task.taskId);
            await tick();
            assert.equal(f.signal().aborted, true, "the cancel reached the runner");
            await tick();
            assert.equal(f.jobs.status().state, "cancelled");
            assert.equal((await tasks.get(out.task.taskId)).status, "cancelled");
        } finally {
            await c.close();
        }
        const f2 = syncFixture();
        const plain = await connect({ jobs: f2.jobs });
        try {
            const r = await plain.client.callTool({ name: "zalo_sync", arguments: { ...request, requestId: "plain" } });
            assert.equal(bodyOf(r).state, "running");
            const cancelled = await plain.client.callTool({
                name: "zalo_sync",
                arguments: { cancelJobId: bodyOf(r).jobId },
            });
            assert.equal(bodyOf(cancelled).cancelRequested, true);
            await tick();
            assert.equal(f2.jobs.status(bodyOf(r).jobId).state, "cancelled");
        } finally {
            await plain.close();
        }
    });
});

describe("kept across a restart", () => {
    it("sync jobs: a finished job's result is read back; a running one is reported interrupted", async () => {
        const file = join(mkdtempSync(join(ROOT, "jobs-")), SYNC_JOBS_FILE);
        const f = syncFixture(file);
        const done = f.jobs.start({ requestId: "a", stage: "media" });
        await tick();
        f.finish({ downloaded: 2 });
        await tick();
        await tick();
        const running = createSyncJobs({
            runners: { boards: () => new Promise(() => {}) },
            lock: createStageLock(),
            file,
        });
        const left = running.start({ requestId: "b", stage: "boards" });
        await tick();
        const after = createSyncJobs({ runners: {}, lock: createStageLock(), file });
        assert.equal(after.status(done.jobId).state, "completed");
        assert.deepEqual(after.status(done.jobId).result, { downloaded: 2 });
        const was = after.status(left.jobId);
        assert.equal(was.state, "interrupted");
        assert.match(was.error, /stopped while this job ran/);
        assert.equal(after.start({ requestId: "a", stage: "media" }).jobId, done.jobId, "a requestId retry");
    });

    it("tasks: a completed task is read back, a working one fails, another caller sees none", async () => {
        const file = join(mkdtempSync(join(ROOT, "tasks-")), TASKS_FILE);
        const s1 = new FileTaskStore({ file });
        const a = await s1.create({ ttlMs: 60_000, principal: "apikey:k1" });
        await s1.handle(a.taskId).complete({ content: [{ type: "text", text: "ok" }] });
        const b = await s1.create({ ttlMs: 60_000, principal: "apikey:k1" });
        const s2 = new FileTaskStore({ file });
        const got = await s2.get(a.taskId, { principal: "apikey:k1" });
        assert.equal(got.status, "completed");
        assert.equal(got.result.content[0].text, "ok");
        assert.equal((await s2.get(b.taskId, { principal: "apikey:k1" })).status, "failed");
        assert.equal(await s2.get(a.taskId, { principal: "apikey:k2" }), undefined);
        const expired = new FileTaskStore({ file, now: () => Date.now() + 120_000 });
        assert.equal(await expired.get(a.taskId, { principal: "apikey:k1" }), undefined, "past its ttl");
    });
});

describe("skills over MCP", () => {
    it("a folder with a skill is served; a missing or empty folder serves none and starts", async () => {
        resetServerSkills();
        assert.equal(await loadServerSkills({ root: join(ROOT, "no-such-folder") }), null);
        resetServerSkills();
        assert.equal(await loadServerSkills({ root: mkdtempSync(join(ROOT, "empty-")) }), null);
        resetServerSkills();
        const root = mkdtempSync(join(ROOT, "skills-"));
        mkdirSync(join(root, "zalo-test-skill"));
        writeFileSync(
            join(root, "zalo-test-skill", "SKILL.md"),
            "---\nname: zalo-test-skill\ndescription: A skill for the test.\n---\n\n# Test\n\nRead with zalo_get_messages.\n",
        );
        const catalog = await loadServerSkills({ root });
        assert.equal(catalog.entries.length, 1);
        const c = await connect();
        try {
            const caps = c.client.getServerCapabilities();
            assert.ok(caps.extensions?.["io.modelcontextprotocol/skills"], "the skills extension is declared");
            assert.ok(caps.extensions?.["io.modelcontextprotocol/tasks"], "and the tasks extension");
            const listed = await c.client.request(
                { method: "skills/list", params: {} },
                z.looseObject({ skills: z.array(z.looseObject({})) }),
            );
            assert.equal(listed.skills.length, 1);
            assert.equal(listed.skills[0].frontmatter.name, "zalo-test-skill");
        } finally {
            await c.close();
            resetServerSkills();
        }
    });

    it("the package's skills: the eight MCP skills are listed, zalo-cli (for shell use) is not, nor readable", async () => {
        const root = join(import.meta.dirname, "..", "..", "skills");
        assert.ok(existsSync(join(root, "zalo-cli", "SKILL.md")), "the CLI skill is in the folder");
        resetServerSkills();
        const catalog = await loadServerSkills({ root });
        assert.equal(catalog.entries.length, 8);
        const c = await connect();
        try {
            const listed = await c.client.request(
                { method: "skills/list", params: {} },
                z.looseObject({ skills: z.array(z.looseObject({})) }),
            );
            const names = listed.skills.map((s) => s.frontmatter.name);
            assert.equal(names.length, 8, names.join(", "));
            assert.ok(names.includes("zalo-messaging") && names.includes("zalo-official"));
            assert.ok(!names.includes("zalo-cli"), "zalo-cli is not served over MCP");
        } finally {
            await c.close();
            resetServerSkills();
        }
        const files = mcpSkillFiles(root);
        assert.ok(!(await files.list("")).some((e) => e.name === "zalo-cli"));
        await assert.rejects(files.read("zalo-cli/SKILL.md"), /not served over MCP/);
        assert.ok((await files.read("zalo-messaging/SKILL.md")).length > 0);
    });

    it('servedOverMcp: only metadata "mcp": "false" keeps a skill off MCP', () => {
        const md = (meta) => `---\nname: zalo-x\ndescription: d\n${meta}---\n\n# X\n`;
        assert.equal(servedOverMcp(md("")), true);
        assert.equal(servedOverMcp(md('metadata: {"other": {"os": ["linux"]}}\n')), true);
        assert.equal(servedOverMcp(md('metadata: {"mcp": "false", "other": {}}\n')), false);
        assert.equal(servedOverMcp(md('metadata: {"mcp": "true"}\n')), true);
        assert.equal(servedOverMcp(md("metadata: {not json}\n")), true);
    });
});

describe("the tool layer", () => {
    it("runs its middleware in the listed order, passes metadata through each, and wraps a raw schema", async () => {
        const seen = [];
        const registered = new Map();
        const mw = (id) => ({
            id,
            meta: (_n, m) => ({ ...m, chain: [...(m.chain ?? []), id] }),
            wrap: (_n, h) => async (args, ctx) => {
                seen.push(`${id}>`);
                const r = await h(args, ctx);
                seen.push(`<${id}`);
                return r;
            },
        });
        const layer = createToolLayer({ registerTool: (n, m, h) => registered.set(n, { m, h }) }, [
            mw("a"),
            null,
            mw("b"),
        ]);
        layer.registerTool("t", { inputSchema: { x: z.string() } }, async (args, ctx) => {
            seen.push(`tool:${args.x}:${ctx.toolCall.name}`);
            return "done";
        });
        const { m, h } = registered.get("t");
        assert.deepEqual(m.chain, ["a", "b"]);
        assert.equal(m.inputSchema.parse({ x: "1" }).x, "1", "a raw shape became a zod object");
        assert.equal(await h({ x: "1" }, {}), "done");
        assert.deepEqual(seen, ["a>", "b>", "tool:1:t", "<b", "<a"]);
        assert.deepEqual(objectSchemas({ title: "x" }), { title: "x" });
    });
});
