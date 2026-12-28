/**
 * `routing.aiMarkRequired` and `routing.unmarkedCredentials`: with it, every text an MCP caller sends starts with 🤖
 * (the agent's mark for the voice `assistant`, a bare 🤖 for `me`, an unbound caller and an agent turned off), but for
 * people's and the service's own credentials; without it nothing changes. And the Companion's call names, which match
 * without accents and with their words run together, while a route's trigger words are compared as written.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import {
    ambiguousCall,
    aiFromOwnerAccount,
    checkRouting,
    decide,
    markName,
    nameCalled,
    nameWords,
} from "../../src/core/message-router.js";
import { checkAgents, checkUnmarkedCredentials, markFor } from "../../src/core/routing-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import {
    agentsReport,
    callerMark,
    inboxInstructions,
    prefixMark,
    resolveCaller,
    resolveRouting,
} from "../../src/mcp/agents.js";
import { markToolArgs } from "../../src/mcp/ai-mark.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { splitMessage } from "../../src/zalo/format/split-message.js";
import { markdownToZalo } from "../../src/zalo/format/markdown.js";
import { createBotClient } from "../../src/core/zbot/api.js";
import { linkAccountBot } from "../../src/core/zbot/account-bots.js";
import { createBotChannel } from "../../src/core/zbot/channel.js";
import { checkBots } from "../../src/core/zbot/settings.js";
import { FAKE_BOT_TOKEN, startFakeBotApi } from "../helpers/fake-bot-api.js";
import { createAiSends } from "../../src/mcp/ai-sends.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
});

// Invented credentials, ids and names.
const HELPER = "apikey:0123456789ab"; // voice assistant, the default mark
const OWNER_VOICE = "apikey:ba9876543210"; // voice me
const CUSTOM = "apikey:aaaaaaaaaaaa"; // a mark of its own without 🤖
const OFF = "apikey:bbbbbbbbbbbb"; // turned off
const PEOPLE = "apikey:cccccccccccc"; // people write through it
const NOBODY = "apikey:dddddddddddd"; // bound to no agent
const AGENTS = [
    { slug: "helper", name: "Helper", credential: HELPER, voice: "assistant" },
    { slug: "quiet", name: "Quiet", credential: OWNER_VOICE, voice: "me" },
    { slug: "custom", name: "Custom", credential: CUSTOM, voice: "assistant", mark: "[Shop]" },
    { slug: "off", name: "Off", credential: OFF, voice: "assistant", enabled: false },
];
const ON = { agents: AGENTS, aiMarkRequired: true, unmarkedCredentials: [PEOPLE] };
const PLAIN = { agents: AGENTS };
const routingOf = (routing) => resolveRouting({ policy: { routing }, log: () => {} });
const GROUP = "7700";
const PERSON = "5001";

/** The real tools for one caller, against a session that records what each call hands to Zalo. */
function rig(credential, routing = ON, bots = null) {
    const calls = [];
    const tools = new Map();
    let n = 0;
    const record = (name) => async (first) => {
        calls.push([name, first]);
        n++;
        return { msgId: `m${n}`, cliMsgId: `c${n}`, message: { msgId: `m${n}`, cliMsgId: `c${n}` } };
    };
    const api = {};
    for (const name of [
        "sendMessage",
        "sendLink",
        "sendVideo",
        "sendSticker",
        "createNote",
        "editNote",
        "createReminder",
        "editReminder",
        "createPoll",
        "addPollOptions",
        "sendFriendRequest",
        "createAutoReply",
        "updateAutoReply",
    ])
        api[name] = record(name);
    // Changing a rule reads it first (src/core/auto-reply.js).
    api.getAutoReplyList = async () => ({
        item: [{ id: 1, content: "old", enable: true, startTime: 1, endTime: 2, scope: 0, uids: [], recurrence: [] }],
    });
    api.searchSticker = async () => [{ id: 1, cateId: 2, type: 7 }];
    registerTools(
        { registerTool: (name, _meta, handler) => tools.set(name, handler), caller: { credential } },
        api,
        {
            read: () => ({ messages: [], cursor: 0 }),
            getStats: () => [],
            getThreadType: () => "group",
            markRead: () => 0,
            readCursor: () => 0,
            ...(bots ? { bots } : {}),
        },
        { isWatched: () => true },
        { routing },
        { ready: true, get: () => null, search: () => [] },
        undefined,
    );
    const run = async (name, args) => {
        const res = await tools.get(name)(args);
        assert.notEqual(res.isError, true, res.content[0].text);
        return JSON.parse(res.content[0].text);
    };
    const textOf = (v) => (typeof v === "string" ? v : (v.msg ?? v.title ?? v.question ?? v.content));
    return { calls, run, last: () => textOf(calls.at(-1)[1]) };
}
const say = { threadId: GROUP, threadType: "group" };

describe("the settings", () => {
    it("are live policy keys, checked; unmarkedCredentials in an account's own policy only", () => {
        const ok = validatePolicy({ routing: { aiMarkRequired: true, unmarkedCredentials: [PEOPLE, "legacy"] } });
        assert.deepEqual(ok.errors, []);
        assert.equal(validatePolicy({ routing: { aiMarkRequired: "maybe" } }).errors[0].key, "routing.aiMarkRequired");
        const bad = validatePolicy({ routing: { unmarkedCredentials: ["not a credential"] } });
        assert.equal(bad.errors[0].key, "routing.unmarkedCredentials");
        const tenant = validatePolicy({ routing: { unmarkedCredentials: [PEOPLE] } }, { scope: "tenant" });
        assert.equal(tenant.errors[0].key, "routing.unmarkedCredentials");
        assert.deepEqual(checkUnmarkedCredentials([PEOPLE, PEOPLE]).value, [PEOPLE]);
    });

    it("default to off and nobody; a value that does not check never leaves an AI unmarked", () => {
        const none = routingOf({});
        assert.deepEqual([none.aiMarkRequired, none.unmarkedCredentials], [false, []]);
        const odd = routingOf({ aiMarkRequired: "yes", unmarkedCredentials: [PEOPLE, "x y"] });
        assert.deepEqual([odd.aiMarkRequired, odd.unmarkedCredentials], [true, []]);
    });

    it("a listed OAuth client covers its grants, never a sign-in made for an agent's address", () => {
        const routing = routingOf({ ...ON, unmarkedCredentials: ["oauth:console"] });
        assert.equal(resolveCaller({ credential: "oauth:console/g1" }, routing).unmarked, true);
        assert.equal(resolveCaller({ credential: "oauth:console/g1", agent: "helper" }, routing).unmarked, undefined);
        assert.equal(resolveCaller({ credential: "oauth:other/g1" }, routing).unmarked, undefined);
    });
});

describe("zalo_send_message", () => {
    const table = [
        ["voice assistant", HELPER, "🤖 Helper: hello", "🤖 Helper: hello"],
        ["voice me", OWNER_VOICE, "🤖 hello", "hello"],
        ["a custom mark without 🤖", CUSTOM, "🤖 [Shop] hello", "[Shop] hello"],
        ["an agent turned off", OFF, "🤖 hello", "hello"],
        ["no agent", NOBODY, "🤖 hello", "hello"],
        ["people's credential", PEOPLE, "hello", "hello"],
    ];
    for (const [name, credential, required, plain] of table)
        it(`${name}: "${required}" when required, "${plain}" by default`, async () => {
            const on = rig(credential);
            const reply = await on.run("zalo_send_message", { ...say, text: "hello" });
            assert.equal(on.last(), required);
            // The reply names the mark that went on, and none when none did.
            assert.equal(reply.mark, required === "hello" ? undefined : required.replace(/ hello$/, ""));
            const off = rig(credential, PLAIN);
            await off.run("zalo_send_message", { ...say, text: "hello" });
            assert.equal(off.last(), plain);
        });

    it("a text that starts with the very mark is not marked twice", async () => {
        const me = rig(OWNER_VOICE);
        await me.run("zalo_send_message", { ...say, text: "🤖 hello" });
        assert.equal(me.last(), "🤖 hello");
        const helper = rig(HELPER);
        await helper.run("zalo_send_message", { ...say, text: "🤖 Helper: hello" });
        assert.equal(helper.last(), "🤖 Helper: hello");
    });

    it("styles move with the text; a link's and a video's caption are marked, a sticker has no text", async () => {
        const me = rig(OWNER_VOICE);
        await me.run("zalo_send_message", { ...say, text: "**bold** word" });
        const { msg, styles } = me.calls.at(-1)[1];
        assert.equal(msg, "🤖 bold word");
        assert.equal(msg.slice(styles[0].start, styles[0].start + styles[0].len), "bold");
        await me.run("zalo_send_message", { ...say, link: "https://example.com", text: "look" });
        assert.equal(me.last(), "🤖 look");
        const video = { source: "https://example.com/a.mp4", thumbnail: "https://example.com/a.jpg" };
        await me.run("zalo_send_message", { ...say, video, text: "watch" });
        assert.equal(me.last(), "🤖 watch");
        await me.run("zalo_send_message", { ...say, sticker: "hi" });
        assert.equal(me.calls.at(-1)[0], "sendSticker");
    });
});

describe("a text split into several messages", () => {
    const bytes = (s) => Buffer.byteLength(s, "utf8");
    const LIMIT = 3000;
    /** Each message a call sent, as {msg, styles, mentions}. */
    const sentBy = (r) =>
        r.calls.map(([, c]) => ({ styles: [], mentions: [], ...(typeof c === "string" ? { msg: c } : c) }));
    const costOf = (p) => bytes(p.msg) + (p.styles.length ? bytes(JSON.stringify(p.styles)) : 0);

    it("the first carries the mark, each later one a bare 🤖, none past the limit, no word lost", async () => {
        const words = Array.from({ length: 1200 }, (_, i) => `word${i}`);
        const r = rig(HELPER);
        const reply = await r.run("zalo_send_message", { ...say, text: words.join(" ") });
        const parts = sentBy(r);
        assert.ok(parts.length >= 3);
        assert.equal(reply.splitInto, parts.length);
        assert.ok(parts[0].msg.startsWith("🤖 Helper: word0 "));
        for (const p of parts.slice(1)) assert.match(p.msg, /^🤖 word\d/u);
        for (const p of parts) assert.ok(bytes(p.msg) <= LIMIT, `${bytes(p.msg)} bytes`);
        const read = parts.flatMap((p, i) => p.msg.slice(i ? 3 : "🤖 Helper: ".length).split(" "));
        assert.deepEqual(read, words);
    });

    it("styles and mentions at the split stay on their words, and count toward the limit", async () => {
        // Many short styles and mentions, so that some sit right at every cut wherever it falls.
        const items = Array.from({ length: 220 }, (_, i) => `**bold${i}** @[${7000 + i}] tail${i}`);
        const r = rig(OWNER_VOICE);
        await r.run("zalo_send_message", { ...say, text: items.join(" ") });
        const parts = sentBy(r);
        assert.ok(parts.length >= 3);
        const bold = [];
        const tagged = [];
        for (const p of parts) {
            assert.ok(p.msg.startsWith("🤖 "));
            assert.ok(costOf(p) <= LIMIT, `costs ${costOf(p)}`);
            for (const s of p.styles) bold.push(p.msg.slice(s.start, s.start + s.len));
            for (const m of p.mentions) tagged.push([m.uid, p.msg.slice(m.pos, m.pos + m.len)]);
        }
        assert.deepEqual(
            bold,
            items.map((_, i) => `bold${i}`),
        );
        assert.deepEqual(
            tagged,
            items.map((_, i) => [String(7000 + i), `@${7000 + i}`]),
        );
    });

    it("a long bold run is clipped into every part, after its 🤖", async () => {
        const r = rig(OWNER_VOICE);
        await r.run("zalo_send_message", { ...say, text: `**${"word ".repeat(1300).trim()}**` });
        const parts = sentBy(r);
        assert.ok(parts.length >= 3);
        for (const p of parts) {
            assert.deepEqual([p.styles[0].start, p.styles[0].start + p.styles[0].len], [3, p.msg.length]);
            assert.ok(costOf(p) <= LIMIT);
        }
    });

    it("the limit counts the mark: at it one message, one byte over two", async () => {
        const room = LIMIT - bytes("🤖 ");
        const fits = rig(OWNER_VOICE);
        await fits.run("zalo_send_message", { ...say, text: "a".repeat(room) });
        assert.deepEqual(
            sentBy(fits).map((p) => bytes(p.msg)),
            [LIMIT],
        );
        const over = rig(OWNER_VOICE);
        await over.run("zalo_send_message", { ...say, text: "a".repeat(room + 1) });
        assert.deepEqual(
            sentBy(over).map((p) => p.msg),
            [`🤖 ${"a".repeat(room)}`, "🤖 a"],
        );
        // The later parts' own 🤖 is inside the limit too: two full parts, then one byte more.
        const full = rig(OWNER_VOICE);
        await full.run("zalo_send_message", { ...say, text: "a".repeat(2 * room) });
        assert.deepEqual(
            sentBy(full).map((p) => bytes(p.msg)),
            [LIMIT, LIMIT],
        );
        const third = rig(OWNER_VOICE);
        await third.run("zalo_send_message", { ...say, text: "a".repeat(2 * room + 1) });
        assert.deepEqual(
            sentBy(third).map((p) => bytes(p.msg)),
            [LIMIT, LIMIT, bytes("🤖 a")],
        );
    });

    it("a later part that would read as a name starts on the next line", async () => {
        const r = rig(HELPER);
        await r.run("zalo_send_message", { ...say, text: `${"a".repeat(2900)}\nDạ giá như sau: ${"b".repeat(200)}` });
        const parts = sentBy(r);
        assert.equal(parts.length, 2);
        assert.ok(parts[1].msg.startsWith("🤖\nDạ giá như sau: b"));
        assert.equal(markName(parts[1].msg), null);
    });

    it("with the setting off, or from people's credential, the split is as without it", async () => {
        const text = Array.from({ length: 700 }, (_, i) => `**w${i}** x`).join(" ");
        const plain = splitMessage(markdownToZalo(text)).map((p) => p.text);
        for (const [credential, routing] of [
            [PEOPLE, ON],
            [OWNER_VOICE, PLAIN],
        ]) {
            const r = rig(credential, routing);
            await r.run("zalo_send_message", { ...say, text });
            assert.deepEqual(
                sentBy(r).map((p) => p.msg),
                plain,
            );
        }
        const marked = rig(HELPER, PLAIN);
        await marked.run("zalo_send_message", { ...say, text });
        assert.deepEqual(
            sentBy(marked).map((p) => p.msg.startsWith("🤖")),
            sentBy(marked).map((_, i) => i === 0),
        );
    });
});

describe("a Zalo Bot chat", () => {
    const CHAT = "fakechat0077";
    const chat = { threadId: `zb:shop:${CHAT}` };
    let fake;
    before(async () => {
        fake = await startFakeBotApi();
    });
    after(() => fake?.close());
    let next = 3100;
    /** The real tools and the real bot channel, against the fake Bot API: what Zalo gets for each send. */
    async function bot(credential, routing = ON) {
        const accountId = String(next++);
        const accountDir = getAccountDir(accountId);
        mkdirSync(accountDir, { recursive: true });
        linkAccountBot(accountDir, "shop", { token: FAKE_BOT_TOKEN, botId: "fakebot0001", name: "Bot Fake Shop" });
        const clock = { t: Date.parse("2026-11-15T03:00:00Z") };
        const ch = createBotChannel({
            accountId,
            accountDir,
            deliver: () => {},
            routing: () => ({ agents: [] }),
            store: { insert: () => ({ changes: 1 }), upsertThread: () => {} },
            fetchMedia: () => {},
            leaseCurrent: () => true,
            onEvent: () => {},
            log: () => {},
            now: () => clock.t,
            sleep: async (ms) => {
                clock.t += ms;
            },
            createClient: (token) => createBotClient({ token, base: fake.base }),
            spawnWorker: () => ({ send: () => {}, on: () => {}, kill: () => {} }),
            settings: () => ({
                present: true,
                bots: checkBots({ shop: {} }).value,
                events: null,
                source: "test",
                error: null,
            }),
            accountName: () => "Shop",
            setTimer: () => ({}),
            clearTimer: () => {},
        });
        ch.noteAccountState("connected");
        const message = {
            message_id: "in1",
            date: clock.t,
            text: "hello",
            from: { id: "u1", display_name: "Guest" },
            chat: { id: CHAT, chat_type: "PRIVATE" },
        };
        await ch.handleUpdate({ slug: "shop", update: { event_name: "message.text.received", message } });
        fake.reset();
        const r = rig(credential, routing, ch);
        return async (text) => {
            fake.reset();
            await r.run("zalo_send_message", { ...chat, text });
            return fake.requests.map((q) => q.fields.text);
        };
    }

    it("the mark stands in front of the styled words, whose styles stay on them", async () => {
        await (
            await bot(HELPER)
        )("**Chào** {red}anh{/red}");
        assert.deepEqual(fake.requests[0].fields.text_styles, [
            { start: 11, len: 4, st: ["b"] },
            { start: 16, len: 3, st: ["c_db342e"] },
        ]);
        assert.equal(fake.requests[0].fields.text, "🤖 Helper: Chào anh");
        assert.deepEqual(await (await bot(HELPER))("# Tin mới\n- một"), ["🤖 Helper: Tin mới\nmột"]);
        assert.equal(fake.requests[0].fields.parse_mode, undefined);
    });

    it("each text starts with the mark, or a bare 🤖; nothing changes by default or for people's credential", async () => {
        assert.deepEqual(await (await bot(HELPER))("hi"), ["🤖 Helper: hi"]);
        assert.deepEqual(await (await bot(OWNER_VOICE))("hi"), ["🤖 hi"]);
        assert.deepEqual(await (await bot(NOBODY))("hi"), ["🤖 hi"]);
        assert.deepEqual(await (await bot(PEOPLE))("hi"), ["hi"]);
        assert.deepEqual(await (await bot(OWNER_VOICE, PLAIN))("hi"), ["hi"]);
    });

    it("a text over 2000 characters: every message starts with 🤖 and fits", async () => {
        const send = await bot(OWNER_VOICE);
        const room = 2000 - "🤖 ".length;
        assert.deepEqual(
            (await send("a".repeat(room))).map((t) => t.length),
            [2000],
        );
        assert.deepEqual(await send("a".repeat(room + 1)), [`🤖 ${"a".repeat(room)}`, "🤖 a"]);
        assert.deepEqual(
            (await send("a".repeat(2 * room + 1))).map((t) => t.length),
            [2000, 2000, 4],
        );
        const named = await send(`${"a".repeat(1950)}\nDạ giá như sau: ${"b".repeat(100)}`);
        assert.equal(named.length, 2);
        assert.ok(named[1].startsWith("🤖\nDạ giá như sau: b"));
        const off = await (await bot(OWNER_VOICE, PLAIN))("a".repeat(4001));
        assert.deepEqual(
            off.map((t) => t.length),
            [2000, 2000, 1],
        );
    });
});

describe("the other tools that write text people read", () => {
    const table = [
        ["zalo_note", { action: "create", groupId: GROUP, title: "x" }],
        ["zalo_note", { action: "edit", groupId: GROUP, noteId: "1", title: "x" }],
        ["zalo_reminder", { action: "create", ...say, title: "x" }],
        ["zalo_reminder", { action: "edit", reminderId: "1", ...say, title: "x" }],
        ["zalo_poll", { action: "create", groupId: GROUP, question: "x", options: ["a", "b"] }],
        ["zalo_friend", { action: "send", userId: PERSON, message: "x" }],
        ["zalo_auto_reply", { action: "create", content: "x" }],
        ["zalo_auto_reply", { action: "update", autoReplyId: "1", content: "x" }],
    ];
    for (const [name, args] of table)
        it(`${name} ${args.action}`, async () => {
            for (const [credential, routing, want] of [
                [OWNER_VOICE, ON, "🤖 x"],
                [HELPER, ON, "🤖 Helper: x"],
                [PEOPLE, ON, "x"],
                [HELPER, PLAIN, "x"],
            ]) {
                const r = rig(credential, routing);
                await r.run(name, args);
                assert.equal(r.last(), want);
            }
        });

    it("zalo_poll add_options marks each option; a new poll's options stay as written", async () => {
        const r = rig(NOBODY);
        await r.run("zalo_poll", { action: "add_options", pollId: 1, options: ["a", "b"] });
        assert.deepEqual(
            r.calls.at(-1)[1].options.map((o) => o.content),
            ["🤖 a", "🤖 b"],
        );
        await r.run("zalo_poll", { action: "create", groupId: GROUP, question: "x", options: ["a", "b"] });
        assert.deepEqual(r.calls.at(-1)[1].options, ["a", "b"]);
    });

    const put = (t) => prefixMark({ text: t }, "🤖").text;
    it("zalo_official: the texts and captions of the OA's and the bots' messages, by position or option", () => {
        const mark = (command, more) => markToolArgs("zalo_official", { command, ...more }, put);
        assert.deepEqual(mark("oa msg text", { args: ["9", "hi"] }).args, ["9", "🤖 hi"]);
        assert.deepEqual(mark("oa group send", { args: ["9", "hi"] }).args, ["9", "🤖 hi"]);
        assert.deepEqual(mark("bot send-photo", { args: ["9", "a.jpg"], options: { "--caption": "hi" } }).options, {
            "--caption": "🤖 hi",
        });
        const bot = mark("bot send", {
            args: ["9", "hi"],
            options: { "text-styles": '[{"start":0,"len":2,"st":"b"}]' },
        });
        assert.equal(bot.args[1], "🤖 hi");
        assert.equal(JSON.parse(bot.options["text-styles"])[0].start, "🤖 ".length);
        const read = { command: "oa group history", args: ["9"] };
        assert.equal(markToolArgs("zalo_official", read, put), read);
    });

    it("zalo_write: the title of a note or reminder made through it", () => {
        const write = (params) =>
            markToolArgs("zalo_write", { name: "topic-create", args: { groupId: GROUP, params } }, put).args.params;
        assert.deepEqual(write({ title: "x" }), { title: "🤖 x" });
        assert.equal(write('{"title":"x"}'), '{"title":"🤖 x"}');
        const pin = { name: "pin", args: { groupId: GROUP } };
        assert.equal(markToolArgs("zalo_write", pin, put), pin);
    });
});

describe("what a caller is told about itself is what its texts carry", () => {
    const on = routingOf(ON);
    const who = (credential, routing = on) => resolveCaller({ credential }, routing);

    it("zalo_inbox whoami", async () => {
        const mark = async (credential, routing) =>
            (await rig(credential, routing).run("zalo_inbox", { action: "whoami" })).mark;
        assert.equal(await mark(HELPER), "🤖 Helper:");
        assert.equal(await mark(OWNER_VOICE), "🤖");
        assert.equal(await mark(CUSTOM), "🤖 [Shop]");
        assert.equal(await mark(OFF), "🤖");
        assert.equal(await mark(NOBODY), "🤖");
        assert.equal(await mark(PEOPLE), null);
        assert.equal(await mark(OWNER_VOICE, PLAIN), null);
        assert.equal(await mark(NOBODY, PLAIN), null);
    });

    it("the agents list", () => {
        const report = (routing) =>
            agentsReport({ accountId: "1001", accountDir: SANDBOX_CONFIG_DIR, config: { routing } });
        const by = Object.fromEntries(report(ON).agents.map((a) => [a.slug, a]));
        assert.deepEqual([by.custom.effectiveMark, by.custom.othersMark], ["🤖 [Shop]", "🤖 [Shop]"]);
        assert.deepEqual([by.quiet.effectiveMark, by.quiet.othersMark], ["🤖 Quiet:", "🤖"]);
        assert.equal(report(ON).aiMarkRequired, true);
        const plain = report(PLAIN);
        assert.equal("aiMarkRequired" in plain, false);
        assert.equal(plain.agents.find((a) => a.slug === "custom").effectiveMark, "[Shop]");
    });

    it("the owner always gets the assistant's mark, from an agent that speaks as him too", () => {
        assert.equal(callerMark(who(OWNER_VOICE), on, { owner: true }), "🤖 Quiet:");
        assert.equal(callerMark(who(OWNER_VOICE), on, { group: { voice: "assistant" } }), "🤖 Quiet:");
        assert.equal(callerMark(who(HELPER), on, { group: { voice: "me" } }), "🤖");
        const [helper] = checkAgents(AGENTS).value;
        assert.equal(markFor(helper, { voice: "me" }), "", "the default is unchanged");
    });

    it("on connect: 🤖 is always there, and never deny being an AI, in every voice; nothing of it by default", () => {
        const honest = /never deny being an AI/;
        for (const credential of [HELPER, OWNER_VOICE, OFF, NOBODY]) {
            const text = inboxInstructions(who(credential), on);
            assert.match(text, honest);
            assert.match(text, /"🤖" is always there/);
            assert.doesNotMatch(text, /with no mark/);
        }
        assert.match(inboxInstructions(who(OWNER_VOICE), on), /a bare "🤖" and no name/);
        assert.doesNotMatch(inboxInstructions(who(PEOPLE), on), honest);
        const plain = routingOf(PLAIN);
        const text = inboxInstructions(who(OWNER_VOICE, plain), plain);
        assert.doesNotMatch(text, honest);
        assert.match(text, /with no mark/);
        // An account that names no agents: told where the mark is required, nothing otherwise.
        const bare = routingOf({ aiMarkRequired: true });
        assert.match(inboxInstructions(who(NOBODY, bare), bare), honest);
        assert.equal(inboxInstructions(who(NOBODY, routingOf({})), routingOf({})), "");
    });
});

describe("a marked message read by the owner's other accounts", () => {
    it("is an AI's, with a name or without", () => {
        const cfg = checkRouting({ owners: ["9001"] }).value;
        for (const text of ["🤖 hello", "🤖 Helper: hello", "🤖 [Shop] hello", "🤖"])
            assert.equal(aiFromOwnerAccount({ senderId: "9001", threadId: "1", text }, { cfg }), true, text);
        assert.equal(aiFromOwnerAccount({ senderId: "9001", threadId: "1", text: "hello" }, { cfg }), false);
    });

    it("a bare 🤖 names no assistant, also when the text starts like a name", async () => {
        assert.deepEqual(markName("🤖 Helper: hello"), ["helper"]);
        assert.equal(markName("🤖 hello"), null);
        for (const [credential, text] of [
            [OWNER_VOICE, "Note: the shop is closed"],
            [CUSTOM, "Note: the shop is closed"],
        ]) {
            const r = rig(credential);
            await r.run("zalo_send_message", { ...say, text });
            assert.ok(r.last().startsWith("🤖"));
            assert.ok(r.last().endsWith(`\n${text}`));
            assert.equal(markName(r.last()), null);
        }
    });
});

describe("a bare 🤖 before words that end in a colon, read by another account's router", () => {
    const TEXT = "Dạ giá như sau: 100k";
    /** The router of another account in the same group, after it saw `aiText` from a stranger's AI. */
    async function hears(aiText) {
        const aiSends = createAiSends();
        const agents = [{ slug: "mate", name: "Mate", credential: HELPER, kind: "companion" }];
        const routing = { enabled: true, agents, callNames: { mate: ["Bé Na"] }, default: { target: "mate" } };
        const api = { getLabels: async () => ({ labelData: [] }), getOwnId: () => "1001", getContext: () => ({}) };
        const runtime = createRouterRuntime({
            routingNow: () => routingOf(routing),
            getApi: () => api,
            ids: () => ({ ownId: "1001", send2meId: "9009" }),
            presenceOf: () => ({ state: "listening" }),
            connectionOf: () => ({ online: true, since: 0 }),
            aiSends,
        });
        const inGroup = { threadId: GROUP, threadType: "group", type: "text" };
        aiSends.learn(["a1"]);
        await runtime.onIncoming({ ...inGroup, msgId: "a1", senderId: "6001", text: aiText });
        const n = await runtime.onIncoming({ ...inGroup, msgId: "p1", senderId: PERSON, text: TEXT });
        return { by: n.route.by, text: n.text };
    }

    it("is not learned as an assistant's name, whoever wrote the 🤖; the text stays whole", async () => {
        for (const text of [TEXT, `🤖 ${TEXT}`]) {
            const me = rig(OWNER_VOICE);
            await me.run("zalo_send_message", { ...say, text });
            assert.equal(me.last(), `🤖\n${TEXT}`);
            assert.deepEqual(await hears(me.last()), { by: "default", text: TEXT });
        }
        // On one line it would have been: the person's words would then have been for "another assistant".
        assert.equal((await hears(`🤖 ${TEXT}`)).by, "elsewhere");
    });
});

describe("the Companion's call names: accents and spaces", () => {
    const agents = checkAgents([
        { slug: "mate", name: "Mate", credential: HELPER, kind: "companion" },
        { slug: "dev", name: "Dev", credential: OWNER_VOICE },
    ]).value;
    const cfg = (more = {}) =>
        checkRouting({
            enabled: true,
            callNames: { mate: ["Bé Na"] },
            routes: [
                { id: "r", target: "dev", match: { trigger: { words: ["bán"], forms: ["@", "#"], who: "anyone" } } },
            ],
            default: { target: "human" },
            ...more,
        }).value;
    const on = (text, { group = false, ...ctx } = {}) =>
        decide(
            {
                threadId: group ? GROUP : PERSON,
                threadType: group ? "group" : "dm",
                senderId: PERSON,
                type: "text",
                text: group ? `@Acct ${text}` : text,
            },
            {
                cfg: cfg(),
                agents,
                ownId: "1001",
                ...(group ? { bareText: text, mentions: [{ uid: "1001", pos: 0, len: 5 }] } : {}),
                ...ctx,
            },
        );

    for (const group of [false, true])
        it(`every way to write it calls, in a ${group ? "group" : "DM"}`, () => {
            for (const text of ["@Bé Na hi", "@BeNa hi", "@be na hi", "#bena hi", "BéNa, hi", "be na: hi"]) {
                const d = on(text, { group });
                assert.deepEqual([d.to, d.by, d.text], ["mate", "trigger", "hi"], text);
            }
            assert.deepEqual([on("please look at this #bena thanks", { group }).to], ["mate"]);
            assert.notEqual(on("@Be hi", { group }).to, "mate");
            assert.notEqual(on("be na is here", { group }).to, "mate", "a plain name that starts a sentence");
            assert.notEqual(on('she wrote "#bena" today', { group }).to, "mate", "quoted");
        });

    it("decomposed accents are the same name, and the text after it is kept as typed", () => {
        assert.deepEqual(nameCalled("@Bé Na chào em".normalize("NFD"), nameWords("Bé Na")), {
            first: true,
            rest: "chào em".normalize("NFD"),
        });
    });

    it("a route's trigger words are compared as written, and keep their own word", () => {
        assert.equal(on("@bán hi").to, "dev");
        assert.equal(on("@ban hi").to, "human");
        // The Companion's name folds to the route's word: the word as written is still the route's.
        const both = cfg({ callNames: { mate: ["Ban"] } });
        assert.equal(on("please look at this #bán thanks", { cfg: both }).to, "dev");
        assert.equal(on("please look at this #ban thanks", { cfg: both }).to, "mate");
    });

    it("another owner's assistant with the same name but for accents or spaces: a call of neither", () => {
        for (const theirs of [["be", "na"], ["bena"], ["bé", "na"]]) {
            const mine = [["mate", nameWords("Bé Na")]];
            for (const text of ["@BeNa hi", "@Bé Na hi", "well now then #bena ok"])
                assert.deepEqual(ambiguousCall(text, { others: [theirs], mine }), { name: "bé na" }, text);
            const d = on("@BeNa hi", { group: true, foreignNames: [theirs] });
            assert.notEqual(d.to, "mate");
            assert.deepEqual(d.ambiguous, { name: "bé na" });
        }
    });
});
