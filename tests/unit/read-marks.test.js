/**
 * Read marks on Zalo are asked for, never a side effect (owner, 2026-12-02): the account owner keeps track of the
 * chats he has not read himself on his phone and computers, so nothing marks one read unless a caller asks.
 *
 * - The policy key `readMarks` ("off" by default, "on" for a fully automatic account), read like the other deployment
 *   settings: the live policy, the per-account and plain environment variables, mcp-config.json, the default.
 * - The CLI: `conv read` and `msg seen` send nothing without `--read` and say the chat was left unread.
 * - zalo_mark_read is the local consumer cursor: it never contacts Zalo, whatever `readMarks` says.
 * - zalo_conversation `read` / `seen` (asked for) still mark, and say the setting (tests in conv-read-pin-archive.test.js).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { READ_MARK_MODES, resolveReadMarks } from "../../src/core/deploy-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { leftUnreadReply } from "../../src/core/receipts.js";
import { registerConvCommands } from "../../src/commands/conv.js";
import { registerMsgCommands } from "../../src/commands/msg.js";
import { installFakeZalo, loginFake, runCommand } from "./fake-zalo-session.js";

// Made-up ids, fakes by the convention in no-real-ids.test.js.
const ACCOUNT = "100000000000000081";
const PEER = "9300000000000000801";
const GROUP = "9200000000000000801";

/** Every request that would mark a chat read on Zalo (seen receipts, the reaction-seen receipt, the unread mark). */
const READ_MARK_PATHS = ["/seenv2", "/react_seen", "/removeUnreadMark", "seen"];
const readMarksSent = (requests) => requests.filter((r) => READ_MARK_PATHS.some((p) => r.path.includes(p)));

describe("readMarks: the setting and where it comes from", () => {
    it("is off by default", () => {
        assert.deepEqual(resolveReadMarks({ config: {}, env: {}, policy: null }), { mode: "off", source: "default" });
        assert.deepEqual(READ_MARK_MODES, ["off", "on"]);
    });

    it("takes mcp-config.json, then the variable, then the per-account variable, then the live policy", () => {
        const policy = { readMarks: "off" };
        assert.deepEqual(resolveReadMarks({ config: { readMarks: "on" }, env: {}, policy: null }), {
            mode: "on",
            source: "readMarks",
        });
        assert.deepEqual(
            resolveReadMarks({ config: { readMarks: "off" }, env: { ZALO_MCP_READ_MARKS: "ON" }, policy: null }),
            { mode: "on", source: "ZALO_MCP_READ_MARKS" },
        );
        assert.deepEqual(
            resolveReadMarks({
                config: {},
                env: { ZALO_MCP_READ_MARKS: "off", [`ZALO_MCP_READ_MARKS_${ACCOUNT}`]: "on" },
                accountId: ACCOUNT,
                policy: null,
            }),
            { mode: "on", source: `ZALO_MCP_READ_MARKS_${ACCOUNT}` },
        );
        const live = resolveReadMarks({
            config: { readMarks: "on" },
            env: { ZALO_MCP_READ_MARKS: "on" },
            accountId: ACCOUNT,
            policy,
        });
        // Red if the live policy (SAGENT's push) stops winning over the files.
        assert.deepEqual(live, { mode: "off", source: "policy:readMarks" });
    });

    it("skips a value that is neither off nor on, and stays off", () => {
        assert.deepEqual(resolveReadMarks({ config: { readMarks: "sometimes" }, env: {}, policy: null }), {
            mode: "off",
            source: "default",
        });
    });

    it("is a policy key that takes off and on, and nothing else", () => {
        const good = validatePolicy({ readMarks: "ON" });
        assert.deepEqual(good.errors, []);
        assert.deepEqual(good.policy, { readMarks: "on" });
        const bad = validatePolicy({ readMarks: true });
        assert.equal(bad.errors.length, 1);
        assert.equal(bad.errors[0].key, "readMarks");
    });

    it("tells every agent to leave chats unread unless asked, and that zalo_mark_read is its own cursor", () => {
        assert.match(SERVER_INSTRUCTIONS, /Leave chats unread on Zalo/);
        assert.match(SERVER_INSTRUCTIONS, /zalo_mark_read is only your cursor/);
    });
});

describe("zalo_mark_read is the local cursor, read marks off or on", () => {
    for (const readMarks of ["off", "on"]) {
        it(`moves the consumer's cursor and never contacts Zalo (readMarks ${readMarks})`, async () => {
            const tools = new Map();
            const server = { registerTool: (tool, meta, handler) => tools.set(tool, handler) };
            const touched = [];
            // Any session method a read mark would need is reported, so a call to Zalo cannot pass unnoticed.
            const api = new Proxy(
                { getOwnId: () => ACCOUNT },
                {
                    get(target, prop) {
                        if (prop in target || typeof prop === "symbol" || prop === "then") return target[prop];
                        touched.push(String(prop));
                        return undefined;
                    },
                },
            );
            let cursor = 0;
            const buffer = {
                markRead: (c) => {
                    const moved = c - cursor;
                    cursor = c;
                    return moved;
                },
                readCursor: () => cursor,
            };
            registerTools(
                server,
                api,
                buffer,
                { readMarks },
                { limits: {} },
                { ready: true, get: () => null, search: () => [] },
            );
            const res = await tools.get("zalo_mark_read")({ cursor: 7 });
            assert.ok(!res.isError, res.content?.[0]?.text);
            const out = JSON.parse(res.content[0].text);
            assert.equal(out.success, true);
            assert.equal(out.readCursor, 7, "the cursor moved");
            assert.equal(out.marked, 7);
            assert.deepEqual(
                touched.filter((p) => /seen|unread|zpwServiceMap/i.test(p)),
                [],
                "no read mark on Zalo",
            );
        });
    }
});

describe("the CLI marks a chat read on Zalo only with --read", () => {
    let fake;

    before(async () => {
        assertSandboxed(CONFIG_DIR);
        assert.equal(CONFIG_DIR, SANDBOX_CONFIG_DIR);
        process.env.ZALO_JSON_MODE = "1";
        fake = installFakeZalo();
        await loginFake();
    });

    after(() => fake.uninstall());

    beforeEach(() => {
        fake.requests.length = 0;
        fake.clearRoutes();
    });

    const json = (r) => JSON.parse(r.stdout);

    it("leftUnreadReply names the command, the type and the flag", () => {
        const dm = leftUnreadReply({ threadId: PEER, type: 0, command: "zalo-agent conv read" });
        assert.deepEqual(
            { ...dm, note: undefined },
            { success: true, threadId: PEER, threadType: "dm", markedRead: false, leftUnread: true, note: undefined },
        );
        assert.match(dm.note, new RegExp(`zalo-agent conv read ${PEER} --read`));
        const group = leftUnreadReply({ threadId: GROUP, type: 1, command: "zalo-agent msg seen" });
        assert.equal(group.threadType, "group");
        assert.match(group.note, new RegExp(`zalo-agent msg seen ${GROUP} -t 1 --read`));
    });

    for (const [name, register, argv] of [
        ["conv read", registerConvCommands, ["conv", "read", GROUP, "-t", "1"]],
        ["conv read --mark-only", registerConvCommands, ["conv", "read", GROUP, "-t", "1", "--mark-only"]],
        ["msg seen", registerMsgCommands, ["msg", "seen", PEER, "8000000000801"]],
    ]) {
        it(`${name} without --read sends nothing and says the chat stays unread`, async () => {
            const r = await runCommand(register, ["--json", ...argv]);
            assert.equal(r.exitCode, null, r.stderr);
            const out = json(r);
            assert.equal(out.leftUnread, true);
            assert.equal(out.markedRead, false);
            assert.match(out.note, /--read/);
            assert.deepEqual(readMarksSent(fake.requests), [], "no read mark went to Zalo");
            assert.equal(
                fake.requests.filter((q) => !/registry|npm/.test(q.host ?? "")).length,
                0,
                "no Zalo request at all",
            );
        });
    }

    it("conv read --read takes the marking path (the mark is cleared on Zalo)", async () => {
        fake.route("/removeUnreadMark", () => ({ status: 0 }));
        const r = await runCommand(registerConvCommands, [
            "--json",
            "conv",
            "read",
            GROUP,
            "-t",
            "1",
            "--mark-only",
            "--read",
        ]);
        const out = json(r);
        assert.equal(out.leftUnread, undefined);
        assert.equal(out.markOnly, true);
        assert.equal(fake.calls("/removeUnreadMark").length, 1, "the asked-for mark went out");
    });

    it("msg seen --read takes the marking path (refused here only because the cache holds nothing)", async () => {
        const r = await runCommand(registerMsgCommands, ["--json", "msg", "seen", PEER, "--read"]);
        const out = json(r);
        assert.equal(out.leftUnread, undefined);
        assert.match(out.error, /No incoming message/);
    });
});
