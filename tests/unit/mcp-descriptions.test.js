/**
 * What an agent reads before it calls anything: the tool descriptions, the parameter descriptions and the server's
 * instructions (the MCP `instructions` field every client receives on connect).
 *
 * A model calls a tool only as well as it understands it. A parameter with no description, a tool that points at a
 * tool that does not exist, or ids that carry different names in different replies (`id` in the live buffer,
 * `msgId` in history, `messageId` in a send reply, before 3.0 made it `msgId` everywhere) are how a weaker model ends up
 * with the wrong field name.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { newMcpServer } from "../../src/mcp/new-server.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { tool } from "./support/mcp-send-harness.js";
import { accountStateSystemEvent } from "../../src/core/account-state.js";
import { pickName } from "../../src/core/contact-names.js";
import { groupGoneSystemEvent } from "../../src/core/group-exit.js";
import { conversationGoneSystemEvent } from "../../src/core/conversation-gone.js";
import { queueOverflowSystemEvent } from "../../src/core/overflow-repair.js";
import { quotaSystemEvent } from "../../src/core/storage-quota.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

const { tools } = tool();
const params = (meta) =>
    Object.entries(z.toJSONSchema(meta.inputSchema, { io: "input", unrepresentable: "any" }).properties ?? {});
const toolNames = new Set(tools.keys());
const mentionedTools = (text) => [...text.matchAll(/\bzalo_[a-z_]+\b/g)].map((m) => m[0]);

describe("every tool and parameter is described", () => {
    it("has 39 tools, each with a description long enough to say what it does and when to use it", () => {
        assert.equal(tools.size, 39);
        for (const [name, { meta }] of tools) {
            assert.ok(meta.description.length >= 80, `${name}: description is ${meta.description.length} characters`);
        }
    });

    it("gives every parameter of every tool a description", () => {
        const missing = [];
        for (const [name, { meta }] of tools) {
            for (const [field, schema] of params(meta)) {
                if (!schema.description || schema.description.trim().length < 10) missing.push(`${name}.${field}`);
            }
        }
        assert.deepEqual(missing, []);
    });

    it("only points at tools that exist", () => {
        const bad = [];
        for (const [name, { meta }] of tools) {
            const texts = [meta.description, ...params(meta).map(([, s]) => s.description ?? "")];
            for (const t of texts) {
                for (const ref of mentionedTools(t)) if (!toolNames.has(ref)) bad.push(`${name} -> ${ref}`);
            }
        }
        for (const ref of mentionedTools(SERVER_INSTRUCTIONS)) {
            if (!toolNames.has(ref)) bad.push(`instructions -> ${ref}`);
        }
        assert.deepEqual(bad, []);
    });
});

describe("the id vocabulary is stated where an agent needs it", () => {
    it("says where each msgId comes from, and names the one vocabulary in the instructions", () => {
        // Red if a tool that takes a msgId stops saying where it comes from.
        for (const name of ["zalo_react", "zalo_undo", "zalo_view_media"]) {
            const text = params(tools.get(name).meta)
                .map(([, s]) => s.description)
                .join(" ");
            assert.match(text, /zalo_get_history|zalo_send_message/, `${name}: where msgId comes from`);
        }
        assert.match(tools.get("zalo_get_messages").meta.description, /`msgId` \(pass it as/);
        assert.match(tools.get("zalo_send_message").meta.description, /`msgId` and `cliMsgId`/);
        assert.match(SERVER_INSTRUCTIONS, /called `msgId` in every input and reply/);
        assert.match(SERVER_INSTRUCTIONS, /threadType is `dm` or `group`, in inputs and in replies/);
    });

    it("mentions no older name: the aliases are gone, so nothing may say they are kept", () => {
        const all = [SERVER_INSTRUCTIONS];
        for (const [, { meta }] of tools)
            all.push(meta.description, ...params(meta).map(([, s]) => s.description ?? ""));
        for (const text of all) {
            assert.doesNotMatch(text, /older clients/);
            assert.doesNotMatch(text, /\bmessageId\b/);
            assert.doesNotMatch(text, /0 = DM|0=DM/);
        }
    });

    it("tells the agent to send real line breaks, in the instructions, the tool and the parameter", () => {
        assert.match(SERVER_INSTRUCTIONS, /real line breaks/);
        assert.match(tools.get("zalo_send_message").meta.description, /real line breaks, never the two characters/);
        const text = params(tools.get("zalo_send_message").meta).find(([f]) => f === "text")[1].description;
        assert.match(text, /Real line breaks only/);
    });
});

describe("the server instructions", () => {
    it("stay short enough to sit in every session's context", () => {
        // Claude Code cuts the instructions at 4,096 characters; the longer guidance lives in the skills.
        assert.ok(SERVER_INSTRUCTIONS.length < 4096, `${SERVER_INSTRUCTIONS.length} characters`);
    });

    it("carry the core rules in the first 512 characters, all a client like Codex reads", () => {
        const core = SERVER_INSTRUCTIONS.slice(0, 512);
        for (const needle of [
            "zalo_mark_read",
            "`cursor`",
            "threadId",
            "msgId",
            "zalo_sync",
            "dryRun",
            "confirm: true",
        ]) {
            assert.ok(core.includes(needle), `the first 512 characters miss: ${needle}`);
        }
    });

    it("name the rules a model gets wrong unprompted", () => {
        for (const needle of ["zalo_sync", "confirm: true", "zalo_undo", "threadType", "cliMsgId", "consumer"]) {
            assert.ok(SERVER_INSTRUCTIONS.includes(needle), `missing: ${needle}`);
        }
    });

    it("are what both transports hand a client on connect", async () => {
        // The stdio path and the HTTP path build their server through newMcpServer.
        assert.equal(newMcpServer("0.0.0").server._instructions, SERVER_INSTRUCTIONS);
        const http = createHTTPServer(() => {}, {}, 0, null, "127.0.0.1");
        await new Promise((r) => http.once("listening", r));
        try {
            const res = await fetch(`http://127.0.0.1:${http.address().port}/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: "2025-03-26",
                        capabilities: {},
                        clientInfo: { name: "t", version: "0" },
                    },
                }),
            });
            const raw = await res.text();
            const data = raw.startsWith("{")
                ? raw
                : raw
                      .split("\n")
                      .find((l) => l.startsWith("data:"))
                      .slice(5);
            assert.equal(JSON.parse(data).result.instructions, SERVER_INSTRUCTIONS);
        } finally {
            http.close();
        }
    });
});

describe("the read and wait tools describe what the buffer really carries", () => {
    // The system events src/commands/mcp.js pushes into the buffer, by the builders it pushes them with.
    const systemTypes = [
        accountStateSystemEvent({ accountId: "1", state: "connected" }).type,
        groupGoneSystemEvent({ threadId: "2", reason: "leave", mode: "keep" }).type,
        conversationGoneSystemEvent({ event: "conversation_gone", threadId: "3", reason: "deleted" }).type,
        queueOverflowSystemEvent({ fromTs: 0, toTs: 1, queues: ["user"], pending: false }).type,
        quotaSystemEvent({ accountId: "1", level: "ok" }).type,
    ];

    it("name every system event type, not only storage_quota", () => {
        assert.deepEqual([...systemTypes].sort(), [
            "account_state",
            "conversation_gone",
            "group_gone",
            "queue_overflow",
            "storage_quota",
        ]);
        for (const name of ["zalo_get_messages", "zalo_wait_for_message"]) {
            const d = tools.get(name).meta.description;
            for (const type of systemTypes) assert.ok(d.includes(`\`${type}\``), `${name}: ${type}`);
        }
    });

    it("give senderDisplayName's fallbacks in the order the code picks them", () => {
        // The code's order, read off pickName by taking away the winner each time.
        const fields = { alias: "a", pbName: "p", zaloName: "z", displayName: "d" };
        const order = [];
        for (;;) {
            const { source } = pickName("1", fields);
            order.push(source);
            if (source === "uid") break;
            delete fields[{ alias: "alias", phonebook: "pbName", zalo: "zaloName", display: "displayName" }[source]];
            if (source === "alias") fields.alias = null;
            // The contact name is the display name differing from the Zalo name: taken away, the two stay.
            if (source === "contact") fields.contactName = null;
        }
        assert.deepEqual(order, ["alias", "phonebook", "contact", "zalo", "display", "uid"]);
        const words = {
            alias: "alias",
            phonebook: "phonebook name",
            contact: "contact name",
            zalo: "Zalo name",
            display: "display name",
            uid: "uid",
        };
        for (const name of ["zalo_get_messages", "zalo_get_history"]) {
            const d = tools.get(name).meta.description;
            const at = d.indexOf("`senderDisplayName`");
            assert.ok(at >= 0, name);
            const tail = d.slice(at);
            const positions = order.map((s) => tail.indexOf(words[s]));
            assert.ok(
                positions.every((p) => p >= 0),
                `${name}: ${positions}`,
            );
            assert.deepEqual(
                [...positions].sort((x, y) => x - y),
                positions,
                `${name}: fallbacks out of order`,
            );
        }
    });
});
