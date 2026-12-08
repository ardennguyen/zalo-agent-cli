/**
 * Private content in a daemon's log (src/core/log-privacy.js, src/core/log-sink.js): written through `priv()`,
 * redacted by the sink, shown only while the account's `logging.supportContent` is in force and then marked
 * `[support-content]`; and a scan of the daemon's code paths, so a log call that writes a message's text, a name or a
 * phone number in the clear fails `npm test`.
 *
 * Every id, grant and text here is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join, relative, sep } from "node:path";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    PRIV_CLOSE,
    PRIV_OPEN,
    SUPPORT_MARK,
    applyPrivacy,
    checkSupportContent,
    clearSupportContent,
    priv,
    redactPrivate,
    setSupportContent,
    stripPrivateMarks,
    supportContentFor,
} from "../../src/core/log-privacy.js";
import { DEBUG_MARK, createLogSink, messageLineContent, messageLineMark } from "../../src/core/log-sink.js";
import { summarizeResult } from "../../src/core/daemon-log.js";
import { POLICY_KEYS, validatePolicy } from "../../src/core/policy-schema.js";
import { applyPolicy, resetPolicyCache, startPolicyRuntime } from "../../src/core/policy-store.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { jsFiles } from "../helpers/api-call-sites.js";
import { scanLogPrivacy, scanLogPrivacyFile } from "../helpers/log-privacy-scan.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

const ACCT = "7100001";
const OTHER = "7100002";
const GRANT = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const SECRET_TEXT = "see you at the cafe at noon";

/** A sink at a clock the test moves. */
function collect({ accountId = ACCT, format = "text", level = "debug" } = {}) {
    let t = T0;
    const out = [];
    const sink = createLogSink({ write: (x) => out.push(x), level, format, accountId, now: () => new Date(t) });
    return {
        sink,
        at: (ms) => void (t = ms),
        lines: () =>
            out
                .join("")
                .split("\n")
                .filter(Boolean)
                .map((l) => (format === "json" ? JSON.parse(l) : l.replace(/^\S+ /, ""))),
    };
}

/** Let the microtask that says "on"/"off" run. */
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => clearSupportContent());
afterEach(() => clearSupportContent());

describe("priv and the redaction", () => {
    it("wraps a value in invisible marks, and a redaction says only its length", () => {
        const w = priv(SECRET_TEXT);
        assert.ok(w.startsWith(PRIV_OPEN) && w.endsWith(PRIV_CLOSE));
        const line = `[listen] message 5 in 77: ${w}`;
        assert.equal(redactPrivate(line), `[listen] message 5 in 77: ‹private ${SECRET_TEXT.length} chars›`);
        assert.equal(stripPrivateMarks(line), `[listen] message 5 in 77: ${SECRET_TEXT}`);
        // A value that holds marks of its own cannot end its span early.
        const tricky = priv(`a${PRIV_CLOSE}b${PRIV_OPEN}c`);
        assert.equal(redactPrivate(tricky), "‹private 3 chars›");
    });

    it("counts characters, not bytes", () => {
        assert.equal(redactPrivate(priv("Chào bạn")), "‹private 8 chars›");
    });
});

describe("the sink redacts priv() spans by default", () => {
    it("a text line keeps its ids and loses the content", () => {
        const c = collect();
        c.sink.write(`${DEBUG_MARK}[listen] message in 77 msg 5: ${priv(SECRET_TEXT)}\n`);
        const [line] = c.lines();
        assert.ok(!line.includes(SECRET_TEXT));
        assert.ok(!line.includes(SUPPORT_MARK));
        assert.match(line, /^\[debug\] \[listen\] message in 77 msg 5: ‹private 27 chars›$/);
        assert.ok(!/[-]/.test(line), "no mark is left in the file");
    });

    it("a JSON line too", () => {
        const c = collect({ format: "json" });
        c.sink.write(`[mcp] x ${priv(SECRET_TEXT)}\n`);
        const [line] = c.lines();
        assert.equal(line.msg, "[mcp] x ‹private 27 chars›");
        assert.equal(line.supportContent, undefined);
    });

    it("a span split over two writes is still one line, redacted", () => {
        const c = collect();
        const w = `[mcp] y ${priv(SECRET_TEXT)}\n`;
        c.sink.write(w.slice(0, 12));
        c.sink.write(w.slice(12));
        assert.deepEqual(c.lines(), ["[mcp] y ‹private 27 chars›"]);
    });
});

describe("logging.supportContent shows the content of that account only, until its time", () => {
    it("reveals for the flagged account before until, each such line marked", async () => {
        const said = [];
        setSupportContent(ACCT, { until: iso(T0 + 3600_000), grant: GRANT }, { log: (l) => said.push(l), now: T0 });
        const c = collect();
        c.sink.write(`${DEBUG_MARK}[listen] message in 77: ${priv(SECRET_TEXT)}\n[mcp] no content here\n`);
        assert.deepEqual(c.lines(), [
            `${DEBUG_MARK}${SUPPORT_MARK} [listen] message in 77: ${SECRET_TEXT}`,
            "[mcp] no content here",
        ]);
        await settle();
        assert.deepEqual(said, [
            `[logging] support content on for this account until ${iso(T0 + 3600_000)} (grant ${GRANT.slice(0, 8)})`,
        ]);
        assert.ok(!said.join("").includes(GRANT), "only the first 8 hex of the grant");
    });

    it("JSON: a field and the mark in msg", () => {
        setSupportContent(ACCT, { until: iso(T0 + 60_000), grant: GRANT }, { now: T0 });
        const c = collect({ format: "json" });
        c.sink.write(`[mcp] x ${priv(SECRET_TEXT)}\n`);
        const [line] = c.lines();
        assert.equal(line.supportContent, true);
        assert.equal(line.msg, `${SUPPORT_MARK} [mcp] x ${SECRET_TEXT}`);
    });

    it("another account's flag does not reveal this account's content", () => {
        setSupportContent(OTHER, { until: iso(T0 + 3600_000), grant: GRANT }, { now: T0 });
        const c = collect({ accountId: ACCT });
        c.sink.write(`[mcp] ${priv(SECRET_TEXT)}\n`);
        assert.deepEqual(c.lines(), ["[mcp] ‹private 27 chars›"]);
    });

    it("a process with no account (the fleet controller) reveals only a span that names a flagged account", () => {
        setSupportContent(OTHER, { until: iso(T0 + 3600_000), grant: GRANT }, { now: T0 });
        const c = collect({ accountId: null });
        c.sink.write(`[fleet] a ${priv(SECRET_TEXT)}\n`);
        c.sink.write(`[fleet] b ${priv(SECRET_TEXT, ACCT)}\n`);
        c.sink.write(`[fleet] c ${priv(SECRET_TEXT, OTHER)}\n`);
        assert.deepEqual(c.lines(), [
            "[fleet] a ‹private 27 chars›",
            "[fleet] b ‹private 27 chars›",
            `${SUPPORT_MARK} [fleet] c ${SECRET_TEXT}`,
        ]);
    });

    it("turns off by the clock alone once until passes, and says so once", async () => {
        const said = [];
        const until = T0 + 60_000;
        setSupportContent(ACCT, { until: iso(until), grant: GRANT }, { log: (l) => said.push(l), now: T0 });
        const c = collect();
        c.sink.write(`[mcp] a ${priv(SECRET_TEXT)}\n`);
        c.at(until);
        c.sink.write(`[mcp] b ${priv(SECRET_TEXT)}\n`);
        c.sink.write(`[mcp] c ${priv(SECRET_TEXT)}\n`);
        assert.deepEqual(c.lines(), [
            `${SUPPORT_MARK} [mcp] a ${SECRET_TEXT}`,
            "[mcp] b ‹private 27 chars›",
            "[mcp] c ‹private 27 chars›",
        ]);
        await settle();
        assert.equal(said.length, 2);
        assert.equal(said[1], "[logging] support content off for this account");
        assert.equal(supportContentFor(ACCT, until + 1), null);
    });

    it("an until already past is off from the start; clearing an active one says off", async () => {
        const said = [];
        const log = (l) => said.push(l);
        assert.equal(setSupportContent(ACCT, { until: iso(T0 - 1), grant: GRANT }, { log, now: T0 }), null);
        assert.equal(applyPrivacy(`x ${priv("y")}`, { accountId: ACCT, now: T0 }).revealed, false);
        setSupportContent(ACCT, { until: iso(T0 + 60_000), grant: GRANT }, { log, now: T0 });
        setSupportContent(ACCT, { until: iso(T0 + 60_000), grant: GRANT }, { log, now: T0 + 1 });
        setSupportContent(ACCT, null, { log, now: T0 + 2 });
        await settle();
        assert.deepEqual(
            said.map((l) => l.replace(/ until .*/, "")),
            ["[logging] support content on for this account", "[logging] support content off for this account"],
            "the same grant set again is not announced twice",
        );
    });
});

describe("a per-message line is info while the account's support access is in force, debug otherwise", () => {
    const MSG = { msgId: "880001", type: "text", senderId: "7100009", senderName: "Khach Hang", text: SECRET_TEXT };
    /** The line `mcp start` writes for an incoming message of `account`, as the sink of ACCT keeps it. */
    const write = (c, account, at) => {
        c.sink.write(`${messageLineMark(account, at)}[mcp] Buffered dm msg from 77${messageLineContent(MSG)}\n`);
    };

    it("no grant: the line is debug, so the default level (info) keeps nothing", () => {
        assert.equal(messageLineMark(ACCT, T0), DEBUG_MARK);
        const c = collect({ level: "info" });
        write(c, ACCT, T0);
        assert.deepEqual(c.lines(), []);
        const d = collect({ level: "debug" });
        write(d, ACCT, T0);
        assert.deepEqual(d.lines(), [
            `${DEBUG_MARK}[mcp] Buffered dm msg from 77 msg 880001 text sender 7100009: ‹private ${`Khach Hang: ${SECRET_TEXT}`.length} chars›`,
        ]);
    });

    it("a grant in force: the line is info, kept at the default level, with the content and the support mark", () => {
        setSupportContent(ACCT, { until: iso(T0 + 3600_000), grant: GRANT }, { now: T0 });
        assert.equal(messageLineMark(ACCT, T0), "");
        const c = collect({ level: "info" });
        write(c, ACCT, T0);
        assert.deepEqual(c.lines(), [
            `${SUPPORT_MARK} [mcp] Buffered dm msg from 77 msg 880001 text sender 7100009: Khach Hang: ${SECRET_TEXT}`,
        ]);
    });

    it("only that account: another account's grant leaves this account's lines at debug", () => {
        setSupportContent(OTHER, { until: iso(T0 + 3600_000), grant: GRANT }, { now: T0 });
        assert.equal(messageLineMark(ACCT, T0), DEBUG_MARK);
        assert.equal(messageLineMark(OTHER, T0), "");
        assert.equal(messageLineMark(null, T0), DEBUG_MARK);
        const c = collect({ level: "info" });
        write(c, ACCT, T0);
        assert.deepEqual(c.lines(), []);
    });

    it("only while it runs: back to debug once until passes, or the grant is cleared", () => {
        const until = T0 + 60_000;
        setSupportContent(ACCT, { until: iso(until), grant: GRANT }, { now: T0 });
        const c = collect({ level: "info" });
        write(c, ACCT, until - 1);
        c.at(until);
        write(c, ACCT, until);
        assert.equal(c.lines().length, 1, "the line after until is debug: not kept at info");
        assert.ok(c.lines()[0].startsWith(SUPPORT_MARK));
        setSupportContent(ACCT, { until: iso(T0 + 3600_000), grant: GRANT }, { now: T0 });
        assert.equal(messageLineMark(ACCT, T0), "");
        setSupportContent(ACCT, null, { now: T0 });
        assert.equal(messageLineMark(ACCT, T0), DEBUG_MARK);
    });

    it("the content is never outside priv(): ids and kind in the clear, a name-less message too", () => {
        const tail = messageLineContent({ msgId: "880002", type: "photo", senderId: "7100009", text: "" });
        assert.equal(redactPrivate(tail), " msg 880002 photo sender 7100009: ‹private 0 chars›");
        assert.equal(redactPrivate(messageLineContent(MSG)).includes("Khach"), false);
    });
});

describe("the logging.supportContent policy key", () => {
    const good = { until: iso(Date.now() + 3600_000), grant: GRANT.toUpperCase() };

    it("is an account key", () => {
        assert.deepEqual(POLICY_KEYS["logging.supportContent"].scopes, ["account"]);
        const r = validatePolicy({ logging: { supportContent: good } });
        assert.deepEqual(r.errors, []);
        assert.equal(r.policy.logging.supportContent.grant, GRANT, "the grant is kept in lower case");
        assert.equal(r.policy.logging.supportContent.until, new Date(good.until).toISOString());
        const t = validatePolicy({ logging: { supportContent: good } }, { scope: "tenant" });
        assert.equal(t.errors[0]?.key, "logging.supportContent");
    });

    it("null turns it off in a patch, and is refused in a whole policy", () => {
        assert.deepEqual(validatePolicy({ logging: { supportContent: null } }, { allowNull: true }).errors, []);
        assert.equal(validatePolicy({ logging: { supportContent: null } }).errors.length, 1);
    });

    it("refuses every other shape", () => {
        const now = Date.parse("2026-12-01T00:00:00Z");
        for (const bad of [
            true,
            "on",
            [],
            {},
            { until: "2026-12-01T12:00:00Z" },
            { grant: GRANT },
            { until: "2026-12-01T12:00:00Z", grant: "abc" },
            { until: "2026-12-01T12:00:00Z", grant: `${GRANT}00` },
            { until: "2026-12-01T12:00:00Z", grant: "g".repeat(32) },
            { until: "2026-12-01 12:00", grant: GRANT },
            { until: "2026-12-01T12:00:00+07:00", grant: GRANT },
            { until: "tomorrow", grant: GRANT },
            { until: 1767225600000, grant: GRANT },
            { until: "2026-12-01T12:00:00Z", grant: GRANT, who: "support" },
            { until: "2027-01-15T00:00:00Z", grant: GRANT },
        ]) {
            assert.ok(checkSupportContent(bad, { now }).error, JSON.stringify(bad));
        }
        assert.deepEqual(checkSupportContent({ until: "2026-12-01T12:00:00Z", grant: GRANT }, { now }).value, {
            until: "2026-12-01T12:00:00.000Z",
            grant: GRANT,
        });
        assert.ok(checkSupportContent({ until: "2026-11-01T00:00:00Z", grant: GRANT }, { now }).value, "past: off");
    });

    it("a running daemon's policy runtime applies a set and a clear without a restart", async () => {
        resetPolicyCache();
        const said = [];
        const rt = startPolicyRuntime({ ownId: ACCT, log: (l) => said.push(l) });
        try {
            assert.equal(supportContentFor(ACCT), null);
            const r = applyPolicy({
                target: { kind: "account", id: ACCT },
                op: "patch",
                policy: { logging: { supportContent: { until: iso(Date.now() + 600_000), grant: GRANT } } },
                actor: "test",
            });
            assert.deepEqual(r.changed, ["logging.supportContent"]);
            assert.equal(supportContentFor(ACCT)?.grant, GRANT);
            assert.equal(applyPrivacy(`x ${priv(SECRET_TEXT)}`, { accountId: ACCT }).line, `x ${SECRET_TEXT}`);
            applyPolicy({
                target: { kind: "account", id: ACCT },
                op: "patch",
                policy: { logging: { supportContent: null } },
                actor: "test",
            });
            assert.equal(supportContentFor(ACCT), null);
            await settle();
            assert.ok(said.some((l) => l.includes("support content on")));
            assert.ok(said.some((l) => l.includes("support content off")));
            assert.ok(!said.join("\n").includes(GRANT), "the full grant id is never logged");
        } finally {
            rt.stop();
            resetPolicyCache();
        }
    });
});

describe("stderr outside a daemon child", () => {
    const privacy = new URL("../../src/core/log-privacy.js", import.meta.url).href;
    const channel = new URL("../../src/core/daemon-channel.js", import.meta.url).href;
    /** Run a script that sets stderr up as a process does, writes a private line, and report what stderr got. */
    function run(setup) {
        const script = `
            import { priv } from ${JSON.stringify(privacy)};
            import { attachDaemonLogIfChild, configureLogging } from ${JSON.stringify(channel)};
            attachDaemonLogIfChild();
            ${setup}
            console.error("[x] " + priv(${JSON.stringify(SECRET_TEXT)}));
        `;
        const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
            encoding: "utf8",
            env: {
                ...process.env,
                ZALO_DAEMON_CHILD: "",
                ZALO_DAEMON_LOG: "",
                ZALO_LOG_LEVEL: "",
                ZALO_LOG_FORMAT: "",
            },
        });
        return r.stderr.split("\n").filter(Boolean);
    }

    it("a foreground daemon (mcp start, listen) redacts, as daemon.log does", () => {
        assert.deepEqual(run(`configureLogging({ ownId: "${ACCT}" });`), ["[x] ‹private 27 chars›"]);
    });

    it("a CLI's own terminal keeps the text and loses the marks", () => {
        assert.deepEqual(run(""), [`[x] ${SECRET_TEXT}`]);
    });
});

describe("the HTTP request line", () => {
    it("keeps the path and wraps the query string", async () => {
        const lines = [];
        const real = console.error;
        console.error = (...a) => lines.push(a.join(" "));
        const deps = {
            api: {},
            buffer: { getStats: () => [] },
            filter: {},
            config: {},
            nameCache: null,
            accountDir: ".",
        };
        const server = createHTTPServer(() => {}, deps, 0, "T0KEN", "127.0.0.1");
        try {
            if (!server.listening) await once(server, "listening");
            await fetch(`http://127.0.0.1:${server.address().port}/health?q=private-words`);
            await new Promise((r) => setTimeout(r, 50));
        } finally {
            console.error = real;
            server.close();
        }
        const request = lines.find((l) => l.includes("[mcp-http] GET /health"));
        assert.ok(request, "the request is logged");
        assert.match(redactPrivate(request), /GET \/health\?‹private 15 chars› -> /);
    });
});

describe("the stage logger's result line", () => {
    it("shows numbers and codes, wraps any other text", () => {
        const s = summarizeResult({
            messagesSaved: 3,
            reason: "complete",
            threadName: "Family",
            note: "complete",
            reasonText: "two words",
            ownerName: "Someone",
        });
        assert.equal(
            redactPrivate(s),
            "messagesSaved=3 reason=complete threadName=‹private 6 chars› note=‹private 8 chars› " +
                "reasonText=‹private 9 chars› ownerName=‹private 7 chars›",
        );
        assert.equal(summarizeResult("done"), "done");
        assert.equal(redactPrivate(summarizeResult("Hello there")), "‹private 11 chars›");
    });
});

describe("no daemon log call writes private content outside priv()", () => {
    const ROOT = join(import.meta.dirname, "..", "..");
    // What a daemon (mcp start, listen, the fleet controller) runs: everything it writes to its log or journal.
    const FILES = [
        ...jsFiles(join(ROOT, "src", "core")),
        ...jsFiles(join(ROOT, "src", "mcp")),
        ...jsFiles(join(ROOT, "src", "zalo")),
        join(ROOT, "src", "commands", "listen.js"),
        join(ROOT, "src", "commands", "mcp.js"),
        join(ROOT, "src", "commands", "fleet.js"),
    ];
    // Output that is the command's product for the user's own terminal, not a log line: a foreground `listen`
    // prints the events it was asked for; `mcp wait` prints the messages it waited for.
    const ALLOW = [
        { file: "src/commands/listen.js", has: "console.log(JSON.stringify(data))" },
        { file: "src/commands/listen.js", has: "info(humanMsg)" },
        { file: "src/commands/mcp.js", has: "info(`[cursor ${m._cursor}] ${m.type}: ${m.text" },
        { file: "src/commands/mcp.js", has: "success( `[cursor ${m._cursor}] ${m.senderName" },
    ];

    it("the scan finds what it is meant to find", () => {
        const hits = scanLogPrivacy(
            [
                "function f(msg, log, say, links) {",
                "  console.error(`[mcp] ${msg.data.content}`);",
                "  log(`[x] from ${user.displayName}`);",
                "  say('t', m.title);",
                "  log?.(`${threadName}`);",
                "  links.log(phone);",
                "  process.stderr.write(JSON.stringify(data));",
                "  console.error(`[ok] ${priv(n.senderName)} ${e.message} ${n.threadId}`);",
                "}",
            ].join("\n"),
        );
        assert.deepEqual(
            hits.map((h) => h.names),
            [["content"], ["displayName"], ["title"], ["threadName"], ["phone"], ["JSON.stringify(data)"]],
        );
    });

    it("every daemon log call is clean", () => {
        const found = [];
        const allowedUsed = new Set();
        for (const file of FILES) {
            const rel = relative(ROOT, file).split(sep).join("/");
            for (const h of scanLogPrivacyFile(file)) {
                const allow = ALLOW.findIndex((a) => a.file === rel && h.snippet.includes(a.has));
                if (allow >= 0) allowedUsed.add(allow);
                else found.push(`${rel}:${h.line} [${h.names.join(", ")}] ${h.snippet}`);
            }
        }
        assert.deepEqual(found, [], "wrap private content in priv() (src/core/log-privacy.js)");
        assert.equal(allowedUsed.size, ALLOW.length, "an allow-list entry that matches nothing is stale: remove it");
    });
});
