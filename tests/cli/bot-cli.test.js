/**
 * `zalo-agent bot …` as a user runs it, against a local fake of Zalo's Bot API (tests/helpers/fake-bot-api.js, via
 * ZALO_BOT_API_BASE). Three things for every bot command:
 *
 *   1. the --json contract: stdout is exactly one JSON object, no human decoration; success exits 0 without an
 *      "error" key, a failure prints {"error": …} (first key) and exits 1;
 *   2. the request the command made: method, the bot's own token, the fields;
 *   3. no token anywhere: not on stdout, not on stderr (human and JSON mode), not in any file left in plain text.
 *
 * Plus the arguments a command refuses before any request, and how several bots are told apart.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { registerBotCommands } from "../../src/commands/bot.js";
import { OFFICIAL_CLI_ONLY, officialCommands } from "../../src/mcp/official-tool.js";
import { runCli } from "../helpers/cli.js";
import { FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2, FAKE_CHAT_ID, startFakeBotApi } from "../helpers/fake-bot-api.js";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.js");
const FILES = join(SANDBOX_HOME, "bot-cli-files");
const SECRETS = [FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2, ...[FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2].map((t) => t.split(":")[1])];
const WEBHOOK_SECRET = "fakeWebhookSecretGiven_0001";

let fake;
let env;

/** Every text a run produced must be free of every token (and of the given webhook secret). */
function assertNoSecret(texts, label) {
    for (const text of texts) {
        for (const s of [...SECRETS, WEBHOOK_SECRET]) {
            assert.equal(String(text).includes(s), false, `${label}: a secret leaked:\n${text}`);
        }
    }
}

/** Run the CLI; `input` goes to standard input. */
function run(args, { input, extraEnv = {} } = {}) {
    if (input === undefined) return runCli(args, { home: SANDBOX_HOME, env: { ...env, ...extraEnv } });
    return new Promise((done) => {
        const child = spawn(process.execPath, [CLI, ...args], {
            env: {
                ...process.env,
                USERPROFILE: SANDBOX_HOME,
                HOME: SANDBOX_HOME,
                ZALO_SANDBOX_ACTIVE: "1",
                ZALO_AGENT_NO_UPDATE_CHECK: "1",
                NO_COLOR: "1",
                ...env,
                ...extraEnv,
            },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (code) => done({ code, stdout, stderr, all: stdout + stderr }));
        child.stdin.end(input);
    });
}

/** Run with --json and hold the run to the contract; returns the parsed reply. */
async function json(args, opts = {}) {
    const r = await run(["--json", "bot", ...args], opts);
    assertNoSecret([r.stdout, r.stderr], args.join(" "));
    let body;
    try {
        body = JSON.parse(r.stdout.trim());
    } catch {
        assert.fail(`stdout is not one JSON value for 'bot ${args.join(" ")}':\n${r.stdout}\n${r.stderr}`);
    }
    assert.equal(typeof body, "object", "an object or an array");
    assert.ok(body !== null);
    assert.doesNotMatch(r.stdout, /[✓●⚠✗]/, "no human decoration on stdout");
    if (body && !Array.isArray(body) && "error" in body) {
        assert.equal(Object.keys(body)[0], "error");
        assert.equal(r.code, 1, `a failure exits 1: ${r.stdout}`);
    } else {
        assert.equal(r.code, 0, `success exits 0: ${r.stdout}${r.stderr}`);
    }
    return { body, ...r };
}

/** Files under a folder, recursively. */
function walk(dir) {
    let out = [];
    for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        out = statSync(p).isDirectory() ? out.concat(walk(p)) : out.concat(p);
    }
    return out;
}

before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    mkdirSync(FILES, { recursive: true });
    writeFileSync(join(FILES, "pic.jpg"), Buffer.alloc(200, 1));
    writeFileSync(join(FILES, "doc.pdf"), Buffer.alloc(300, 2));
    writeFileSync(join(FILES, "note.aac"), Buffer.alloc(100, 3));
    fake = await startFakeBotApi();
    env = { ZALO_BOT_API_BASE: fake.base, ZALO_BOT_TOKEN: "", ZALO_BOT_WEBHOOK_SECRET: "" };
});
after(() => fake.close());

describe("bot login, list, logout", () => {
    it("login reads the token from ZALO_BOT_TOKEN, checks it with getMe and stores it", async () => {
        fake.reset();
        const { body } = await json(["login", "--bot", "shop"], { extraEnv: { ZALO_BOT_TOKEN: FAKE_BOT_TOKEN } });
        assert.deepEqual(
            { ok: body.ok, bot: body.bot, botId: body.botId, name: body.name, replaced: body.replaced },
            { ok: true, bot: "shop", botId: "fakebot0001", name: "Bot Fake Shop", replaced: false },
        );
        assert.equal(body.tokenHint, `…${FAKE_BOT_TOKEN.slice(-4)}`);
        assert.equal(body.checked, true);
        assert.deepEqual(
            fake.requests.map((r) => [r.method, r.token]),
            [["getMe", FAKE_BOT_TOKEN]],
        );
    });

    it("login reads the token from standard input with --token-stdin", async () => {
        const { body } = await json(["login", "--bot", "support", "--token-stdin"], { input: `${FAKE_BOT_TOKEN_2}\n` });
        assert.equal(body.bot, "support");
        assert.equal(fake.requests.at(-1).token, FAKE_BOT_TOKEN_2);
    });

    it("a token Zalo refuses (401) is not stored", async () => {
        const { body } = await json(["login", "--bot", "bad"], {
            extraEnv: { ZALO_BOT_TOKEN: "1000009:fakeRefused_00" },
        });
        assert.match(body.error, /\(401\).*bot login/);
        const list = await json(["list"]);
        assert.deepEqual(
            list.body.map((b) => b.bot),
            ["shop", "support"],
        );
    });

    it("login without a token (no variable, no stdin flag, no terminal) says where one comes from", async () => {
        const n = fake.requests.length;
        const { body } = await json(["login", "--bot", "x"]);
        assert.match(body.error, /ZALO_BOT_TOKEN.*--token-stdin/);
        assert.equal(fake.requests.length, n);
        const slug = await json(["login", "--bot", "Bad Name"], { extraEnv: { ZALO_BOT_TOKEN: FAKE_BOT_TOKEN } });
        assert.match(slug.body.error, /not a bot name/);
    });

    it("list shows hints, never tokens", async () => {
        const { body } = await json(["list"]);
        assert.equal(body.length, 2);
        assert.equal(body[0].tokenHint, `…${FAKE_BOT_TOKEN.slice(-4)}`);
        assert.ok(!("token" in body[0]));
    });

    it("no token is left in plain text in any file", () => {
        const files = walk(SANDBOX_HOME).filter((f) => !f.startsWith(FILES));
        assert.ok(files.some((f) => f.endsWith("bots.json")));
        for (const f of files) assertNoSecret([readFileSync(f, "latin1")], f);
    });
});

describe("bot commands: --json contract and the request each makes", () => {
    it("with several bots, a command needs --bot", async () => {
        const { body } = await json(["me"]);
        assert.match(body.error, /Several bots are stored \(shop, support\)/);
    });

    const cases = [
        [["me"], "getMe", {}, (b) => assert.equal(b.result.account_name, "Bot Fake Shop")],
        [["send", FAKE_CHAT_ID, "Hello"], "sendMessage", { chat_id: FAKE_CHAT_ID, text: "Hello" }],
        [
            ["send", FAKE_CHAT_ID, "**Hi**", "--parse-mode", "markdown"],
            "sendMessage",
            { chat_id: FAKE_CHAT_ID, text: "**Hi**", parse_mode: "markdown" },
        ],
        [
            ["send", FAKE_CHAT_ID, "Hi", "--text-styles", '[{"start":0,"len":2,"st":["b"]}]'],
            "sendMessage",
            { chat_id: FAKE_CHAT_ID, text: "Hi", text_styles: [{ start: 0, len: 2, st: ["b"] }] },
        ],
        [
            ["send-photo", FAKE_CHAT_ID, "https://cdn.example.com/a.png", "--caption", "Look"],
            "sendPhoto",
            { chat_id: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.png", caption: "Look" },
        ],
        [
            ["send-photo", FAKE_CHAT_ID, () => join(FILES, "pic.jpg")],
            "sendPhoto",
            { chat_id: FAKE_CHAT_ID },
            null,
            "photo",
        ],
        [
            ["send-file", FAKE_CHAT_ID, () => join(FILES, "doc.pdf"), "--name", "report.pdf"],
            "sendFile",
            { chat_id: FAKE_CHAT_ID, file_name: "report.pdf" },
            null,
            "file",
        ],
        [
            ["send-voice", FAKE_CHAT_ID, () => join(FILES, "note.aac")],
            "sendVoice",
            { chat_id: FAKE_CHAT_ID },
            null,
            "voice",
        ],
        [
            ["send-sticker", FAKE_CHAT_ID, "fakesticker01"],
            "sendSticker",
            { chat_id: FAKE_CHAT_ID, sticker: "fakesticker01" },
        ],
        [["typing", FAKE_CHAT_ID], "sendChatAction", { chat_id: FAKE_CHAT_ID, action: "typing" }],
        [["poll", "--timeout", "2"], "getUpdates", { timeout: "2" }, (b) => assert.deepEqual(b.updates, [])],
        [["webhook", "info"], "getWebhookInfo", {}],
        [["webhook", "test"], "testWebhook", {}, (b) => assert.equal(b.result.outcome, "webhook.ok")],
        [["webhook", "delete"], "deleteWebhook", {}],
    ];
    for (const [args, method, fields, check, upload] of cases) {
        const shown = args.map((a) => (typeof a === "function" ? "<file>" : a)).join(" ");
        it(`bot ${shown} → ${method}`, async () => {
            fake.reset();
            const argv = [...args.map((a) => (typeof a === "function" ? a() : a)), "--bot", "shop"];
            const { body } = await json(argv);
            assert.equal(body.ok, true, JSON.stringify(body));
            assert.equal(body.bot, "shop");
            assert.equal(fake.requests.length, 1);
            const req = fake.requests[0];
            assert.equal(req.method, method);
            assert.equal(req.token, FAKE_BOT_TOKEN, "the named bot's token");
            assert.deepEqual(req.fields, fields);
            if (upload) {
                assert.match(req.contentType, /^multipart\/form-data/);
                assert.ok(req.files[upload], `uploaded in field ${upload}`);
            } else {
                assert.match(req.contentType, /^application\/json/);
            }
            if (method.startsWith("send") && method !== "sendChatAction") {
                assert.equal(body.chatId, FAKE_CHAT_ID);
                assert.match(body.result.message_id, /^fakemsg/);
            }
            check?.(body);
        });
    }

    it("poll returns the update Zalo gives, as a list", async () => {
        fake.reset();
        const update = { event_name: "message.text.received", message: { chat: { id: FAKE_CHAT_ID }, text: "Hi" } };
        fake.queueUpdate(update);
        const { body } = await json(["poll", "--bot", "support", "--timeout", "1"]);
        assert.deepEqual(body, { ok: true, bot: "support", updates: [update] });
        assert.equal(fake.requests[0].token, FAKE_BOT_TOKEN_2);
    });

    it("webhook set with a given secret: sent to Zalo, stored, shown only as a hint", async () => {
        fake.reset();
        const { body } = await json(["webhook", "set", "https://hooks.example.com/zbot", "--bot", "shop"], {
            extraEnv: { ZALO_BOT_WEBHOOK_SECRET: WEBHOOK_SECRET },
        });
        assert.equal(body.result.verification.outcome, "webhook.ok");
        assert.equal(body.secretGenerated, false);
        assert.equal(body.secretHint, "…0001");
        assert.ok(!("secretToken" in body));
        assert.deepEqual(fake.requests[0].fields, {
            url: "https://hooks.example.com/zbot",
            secret_token: WEBHOOK_SECRET,
        });
        const list = await json(["list"]);
        assert.equal(list.body.find((b) => b.bot === "shop").webhookUrl, "https://hooks.example.com/zbot");
    });

    it("webhook set without a secret makes one, sends it, and shows it once", async () => {
        fake.reset();
        const { body } = await json(["webhook", "set", "https://hooks.example.com/zbot", "--bot", "support"]);
        assert.equal(body.secretGenerated, true);
        assert.equal(body.secretToken.length, 48);
        assert.equal(fake.requests[0].fields.secret_token, body.secretToken);
    });

    it("no webhook set: info (Zalo's 404) says none, delete (Zalo's 400) says nothing was removed; both succeed", async () => {
        fake.reset();
        fake.reply("getWebhookInfo", { errorCode: 404, description: "Not Found" });
        const info = await json(["webhook", "info", "--bot", "shop"]);
        assert.equal(info.body.ok, true, JSON.stringify(info.body));
        assert.equal(info.body.result.url, null);
        fake.reply("deleteWebhook", { errorCode: 400, description: "Bad Request" });
        const del = await json(["webhook", "delete", "--bot", "shop"]);
        assert.equal(del.body.ok, true, JSON.stringify(del.body));
        assert.equal(del.body.removed, false);
        fake.reply("deleteWebhook", { errorCode: 400, description: "Bad Request" });
        const human = await run(["bot", "webhook", "delete", "--bot", "shop"]);
        assert.equal(human.code, 0);
        assert.match(human.stdout, /No webhook was set/);
        fake.reply("getWebhookInfo", { errorCode: 404, description: "Not Found" });
        const humanInfo = await run(["bot", "webhook", "info", "--bot", "shop"]);
        assert.equal(humanInfo.code, 0);
        assert.match(humanInfo.stdout, /No webhook set/);
    });

    it("poll: the gateway's 504 at the end of a long wait is no update, not an error", async () => {
        fake.reset();
        fake.reply("getUpdates", { status: 504, raw: "<html>504 Gateway Time-out</html>" });
        const { body } = await json(["poll", "--bot", "shop", "--timeout", "50"]);
        assert.deepEqual(body, { ok: true, bot: "shop", updates: [] });
    });

    it("poll on a bot with a webhook: Zalo's refusal comes with the hint to delete the webhook", async () => {
        fake.reset();
        fake.reply("getUpdates", { errorCode: 400, description: "webhook is active for bot{token}" });
        const { body } = await json(["poll", "--bot", "support", "--timeout", "1"]);
        assert.match(body.error, /\(400\).*bot webhook delete/);
    });
});

describe("bot commands: Zalo's errors reach the caller without the token", () => {
    for (const [code, text] of [
        [401, /bot login/],
        [422, /may not message this chat_id/],
        [423, /forbidden words/],
        [429, /monthly message quota/],
        [503, /maintenance/],
    ]) {
        it(`${code}`, async () => {
            fake.reset();
            fake.reply("sendMessage", { errorCode: code, description: "token {token} at /bot{token}/sendMessage" });
            const { body } = await json(["send", FAKE_CHAT_ID, "Hi", "--bot", "shop"]);
            assert.match(body.error, new RegExp(`\\(${code}\\)`));
            assert.match(body.error, text);
            // Human mode too: the ✗ line on stdout.
            fake.reply("sendMessage", { errorCode: code, description: "token {token}" });
            const human = await run(["bot", "send", FAKE_CHAT_ID, "Hi", "--bot", "shop"]);
            assert.equal(human.code, 1);
            assert.match(human.stdout, /✗ Bot API sendMessage failed/);
            assertNoSecret([human.stdout, human.stderr], "human mode");
        });
    }
});

describe("bot commands: arguments refused before any request", () => {
    for (const [args, text] of [
        [["send", FAKE_CHAT_ID, "x".repeat(2001)], /1 to 2000 characters/],
        [["send", FAKE_CHAT_ID, "hi", "--parse-mode", "bbcode"], /markdown or html/],
        [["send-photo", FAKE_CHAT_ID, "http://cdn.example.com/a.jpg"], /https/],
        [["send-photo", FAKE_CHAT_ID, "missing.png"], /No such file/],
        [["send-voice", FAKE_CHAT_ID, "https://cdn.example.com/a.mp3"], /\.aac/],
        [["typing", FAKE_CHAT_ID, "--action", "dancing"], /typing or upload_photo/],
        [["poll", "--timeout", "0"], /1 to 50 seconds/],
        [["poll", "--timeout", "51"], /1 to 50 seconds.*504/],
        [["poll", "--timeout", "120"], /1 to 50 seconds/],
        [["send", FAKE_CHAT_ID, `${"a".repeat(1990)}${"😀".repeat(10)}`], /UTF-16; 2010 given/],
        [["webhook", "set", "https://localhost/hook"], /localhost or a private address/],
        [["webhook", "set", "http://hooks.example.com/hook"], /must be https/],
        [["me", "--bot", "nobody"], /No bot named 'nobody'/],
    ]) {
        it(`bot ${args.join(" ").slice(0, 60)}`, async () => {
            fake.reset();
            const { body } = await json([...args, ...(args.includes("--bot") ? [] : ["--bot", "shop"])]);
            assert.match(body.error, text);
            assert.equal(fake.requests.length, 0, "nothing was sent");
        });
    }

    it("a missing argument is Commander's refusal, exit 1, and nothing is sent", async () => {
        fake.reset();
        const r = await run(["--json", "bot", "send", FAKE_CHAT_ID, "--bot", "shop"]);
        assert.equal(r.code, 1);
        assert.match(r.stderr, /missing required argument 'text'/);
        assert.equal(fake.requests.length, 0);
    });

    it("logout forgets one bot; the other stays", async () => {
        const { body } = await json(["logout", "--bot", "support"]);
        assert.deepEqual(body, { ok: true, bot: "support", removed: true });
        const list = await json(["list"]);
        assert.deepEqual(
            list.body.map((b) => b.bot),
            ["shop"],
        );
        fake.reset();
        const me = await json(["me"]);
        assert.equal(me.body.bot, "shop", "the only bot left is used without --bot");
    });
});

describe("bot: the surface and zalo_official", () => {
    it("every bot leaf is covered by this suite, and zalo_official runs all but login and webhook set", () => {
        const program = new Command();
        registerBotCommands(program);
        const leaves = [];
        const walkCmd = (c, p) => {
            for (const s of c.commands) {
                const path = [...p, s.name()];
                if (s.commands.length) walkCmd(s, path);
                else leaves.push(path.join(" "));
            }
        };
        walkCmd(program, []);
        assert.deepEqual(leaves.sort(), [
            "bot list",
            "bot login",
            "bot logout",
            "bot me",
            "bot poll",
            "bot send",
            "bot send-file",
            "bot send-photo",
            "bot send-sticker",
            "bot send-voice",
            "bot typing",
            "bot webhook delete",
            "bot webhook info",
            "bot webhook set",
            "bot webhook test",
        ]);
        const mcp = [...officialCommands().keys()].filter((k) => k.startsWith("bot "));
        assert.deepEqual(
            mcp.sort(),
            leaves.filter((l) => !OFFICIAL_CLI_ONLY[l]),
        );
        assert.ok(OFFICIAL_CLI_ONLY["bot login"] && OFFICIAL_CLI_ONLY["bot webhook set"]);
    });

    it("bot is an official group: no unofficial-API disclaimer, no personal login", async () => {
        const r = await run(["bot", "list"]);
        assert.equal(r.code, 0, r.all);
        assert.doesNotMatch(r.all, /unofficial Zalo APIs/);
    });
});
