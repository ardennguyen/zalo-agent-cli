/**
 * src/core/zbot/channel.js, the bot channel in an account's daemon, against the local fake of Zalo's Bot API
 * (tests/helpers/fake-bot-api.js) and a stand-in store: ingest (stored, deduplicated, media fetched, handed to the
 * agents with the bot's handler), the lease and the login-health gate, the send path (text split and markdown, files by
 * type, 401/422/423/429 mapped, 503 tried again), pacing, the month's quota counter, BOT_NO_CONTACT and BOT_IDLE, the
 * worker process started only with a bots block, the `bot` events, and no token in any log, error, event or status.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { createBotClient } from "../../src/core/zbot/api.js";
import { linkAccountBot } from "../../src/core/zbot/account-bots.js";
import {
    BotSendError,
    botMethodForFile,
    createBotChannel,
    echoKey,
    gateOfAccountState,
    splitBotText,
} from "../../src/core/zbot/channel.js";
import { checkBots } from "../../src/core/zbot/settings.js";
import { BOT_STATE_FILE, createPacer, quotaMonth } from "../../src/core/zbot/send-state.js";
import { FAKE_BOT_TOKEN, startFakeBotApi } from "../helpers/fake-bot-api.js";
import {
    clearSupportContent,
    hasPrivate,
    redactPrivate,
    setSupportContent,
    stripPrivateMarks,
} from "../../src/core/log-privacy.js";

let fake;
before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    fake = await startFakeBotApi();
});
after(() => fake?.close());

const SECRET_PART = FAKE_BOT_TOKEN.split(":")[1];
const CHAT = "fakechat0042";
const T0 = Date.parse("2026-11-15T03:00:00Z");
let nextId = 2000;
const text = (id, body = "hello", chat = CHAT) => ({
    event_name: "message.text.received",
    message: {
        message_id: id,
        date: T0,
        text: body,
        from: { id: `u-${chat}`, display_name: "Khach" },
        chat: { id: chat, chat_type: "PRIVATE" },
    },
});

function rig({ bots = { shop: {} }, present = true, agents = null, lease = () => true } = {}) {
    const ownId = String(nextId++);
    const accountDir = getAccountDir(ownId);
    mkdirSync(accountDir, { recursive: true });
    for (const slug of Object.keys(bots))
        linkAccountBot(accountDir, slug, { token: FAKE_BOT_TOKEN, botId: "fakebot0001", name: "Bot Fake Shop" });
    const checked = checkBots(bots);
    assert.equal(checked.error, undefined, checked.error);
    const rows = [];
    const threads = [];
    const delivered = [];
    const media = [];
    const events = [];
    const logs = [];
    const sleeps = [];
    const spawned = [];
    const clock = { t: T0 };
    const ch = createBotChannel({
        accountId: ownId,
        accountDir,
        deliver: (n, o) => delivered.push({ n, o }),
        routing: () => ({
            agents: agents ?? [
                { slug: "ai", kind: "companion" },
                { slug: "dev", kind: "mcp-key" },
            ],
        }),
        store: {
            insert(row) {
                if (rows.some((r) => r.msgId === row.msgId)) return { changes: 0 };
                rows.push(row);
                return { changes: 1 };
            },
            upsertThread: (t) => threads.push(t),
        },
        fetchMedia: (threadId, msgId) => media.push([threadId, msgId]),
        leaseCurrent: lease,
        onEvent: (e) => events.push(e),
        log: (l) => logs.push(l),
        now: () => clock.t,
        sleep: async (ms) => {
            sleeps.push(ms);
            clock.t += ms;
        },
        createClient: (token) => createBotClient({ token, base: fake.base }),
        spawnWorker: () => {
            const child = { sent: [], handlers: {}, killed: false };
            child.send = (m) => child.sent.push(m);
            child.on = (ev, fn) => (child.handlers[ev] = fn);
            child.kill = () => (child.killed = true);
            spawned.push(child);
            return child;
        },
        settings: () => ({ present, bots: checked.value, events: null, source: "test", error: null }),
    });
    return { ch, ownId, accountDir, rows, threads, delivered, media, events, logs, sleeps, spawned, clock };
}

const noToken = (what, value) => {
    const s = typeof value === "string" ? value : JSON.stringify(value);
    assert.equal(s.includes(FAKE_BOT_TOKEN), false, `${what} holds the token`);
    assert.equal(s.includes(SECRET_PART), false, `${what} holds the token's secret part`);
};

async function sendError(p, ch) {
    try {
        await ch.send(p);
    } catch (e) {
        assert.ok(e instanceof BotSendError, `a BotSendError, got ${e?.name}: ${e?.message}`);
        noToken("an error", e.message);
        return e;
    }
    assert.fail("the send went out");
}

describe("the login-health gate", () => {
    it("connected or parked: open; broken, signed out, yielded, kicked: closed with a reason; connecting keeps it", () => {
        const closed = { open: false, reason: "starting" };
        assert.deepEqual(gateOfAccountState("connected", closed), { open: true, reason: null });
        assert.deepEqual(gateOfAccountState("idle", closed), { open: true, reason: null });
        for (const [state, reason] of [
            ["login_needed", "login_broken"],
            ["signed_out", "signed_out"],
            ["yielded", "yielded"],
            ["kicked", "kicked"],
            ["stopped", "stopped"],
        ])
            assert.deepEqual(gateOfAccountState(state, { open: true, reason: null }), { open: false, reason });
        assert.deepEqual(gateOfAccountState("connecting", closed), closed, "a relogin attempt reopens nothing");
        assert.deepEqual(gateOfAccountState("maintenance", { open: true, reason: null }), { open: true, reason: null });
    });

    it("the channel follows the account's state and tells its worker", () => {
        const { ch, spawned } = rig();
        ch.reload();
        assert.equal(spawned.length, 1);
        ch.noteAccountState("connected");
        ch.noteAccountState("yielded");
        assert.deepEqual(ch.gate(), { open: false, reason: "yielded" });
        const gates = spawned[0].sent.filter((m) => m.type === "gate");
        assert.deepEqual(gates.at(-1), { type: "gate", open: false, reason: "yielded" });
        assert.equal(ch.status().bots[0].state, "idle");
        assert.equal(ch.status().bots[0].reason, "yielded");
        ch.noteAccountState("idle");
        assert.deepEqual(spawned[0].sent.filter((m) => m.type === "gate").at(-1), {
            type: "gate",
            open: true,
            reason: null,
        });
        ch.stop();
    });
});

describe("the worker process", () => {
    it("starts only with a bots block and a linked bot, gets its tokens over IPC, and stops when none is left", () => {
        const none = rig({ present: false });
        none.ch.reload();
        assert.equal(none.spawned.length, 0, "no bots block: nothing starts");
        assert.equal(none.ch.active(), false);

        const { ch, spawned } = rig();
        ch.reload();
        assert.equal(spawned.length, 1);
        const cfg = spawned[0].sent.find((m) => m.type === "config");
        assert.equal(cfg.bots.length, 1);
        assert.equal(cfg.bots[0].token, FAKE_BOT_TOKEN, "the token goes to the worker over IPC only");
        assert.equal(cfg.bots[0].mode, "poll");
        ch.reload();
        assert.equal(spawned.length, 1, "a reload reconfigures the running worker");
        ch.stop();
        assert.ok(spawned[0].sent.some((m) => m.type === "stop"));
    });
});

describe("ingest", () => {
    it("stores the message and its conversation, notes the contact, and hands it to the companion", async () => {
        const { ch, rows, threads, delivered } = rig();
        ch.noteAccountState("connected");
        const r = await ch.handleUpdate({ slug: "shop", update: text("m1") });
        assert.deepEqual(r, { stored: true });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].msgId, "zb:shop:m1");
        assert.equal(threads[0].threadId, `zb:shop:${CHAT}`);
        assert.equal(delivered.length, 1);
        assert.equal(delivered[0].n.channel.bot, "shop");
        assert.equal(delivered[0].o.botTarget, "ai", "handler companion: the account's companion agent");
        assert.equal(delivered[0].o.mentionsMe, false);
        assert.equal(ch.status().bots[0].users, 1);
    });

    it("dedupes: a repeated update, and one the store already has (after a restart), reach nobody twice", async () => {
        const a = rig();
        a.ch.noteAccountState("connected");
        await a.ch.handleUpdate({ slug: "shop", update: text("m1") });
        assert.deepEqual(await a.ch.handleUpdate({ slug: "shop", update: text("m1") }), {
            stored: true,
            duplicate: true,
        });
        assert.equal(a.delivered.length, 1);
        assert.equal(a.rows.length, 1);
        // A new channel (a restart) whose store already holds the message: insert-if-absent says so.
        const b = rig();
        b.ch.noteAccountState("connected");
        b.rows.push({ msgId: "zb:shop:m1" });
        assert.deepEqual(await b.ch.handleUpdate({ slug: "shop", update: text("m1") }), {
            stored: true,
            duplicate: true,
        });
        assert.equal(b.delivered.length, 0);
    });

    it("every update is accounted for in the log: stored (where it went, no content), repeated, or dropped", async () => {
        const { ch, logs, delivered } = rig();
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("m1", "a private sentence") });
        const stored = logs.filter((l) => l.includes("stored; handed to"));
        assert.equal(stored.length, 1);
        assert.match(stored[0], new RegExp(`shop: a text message in zb:shop:${CHAT} stored; handed to agent ai`));
        assert.ok(!logs.some((l) => l.includes("a private sentence")), "the message's text is never logged");
        await ch.handleUpdate({ slug: "shop", update: text("m1") });
        assert.ok(logs.some((l) => l.includes("shop: a repeated update")));
        // An event for a bot this daemon does not run is acknowledged (gone at the edge): said in the log.
        const r = await ch.handleUpdate({ slug: "ghost", update: text("m2"), source: "webhook" });
        assert.deepEqual(r, { stored: true, skipped: "the bot is not run here" });
        assert.ok(
            logs.some((l) => l.includes("ghost: an update dropped: the bot is not run here (not in the bots block)")),
        );
        assert.equal(delivered.length, 1);
    });

    it("while the account's support access is in force, the stored line carries the message, inside priv()", async () => {
        const grant = {
            until: new Date(Date.now() + 3600_000).toISOString(),
            grant: "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
        };
        const a = rig();
        const other = rig();
        setSupportContent(a.ownId, grant);
        try {
            for (const r of [a, other]) {
                r.ch.noteAccountState("connected");
                await r.ch.handleUpdate({ slug: "shop", update: text("m1", "a private sentence") });
            }
            const [line] = a.logs.filter((l) => l.includes("stored; handed to"));
            assert.ok(hasPrivate(line), "the content is in a private span");
            assert.match(
                stripPrivateMarks(line),
                /stored; handed to agent ai \(handler companion\) msg zb:shop:m1 text sender \S+: Khach: a private sentence$/,
            );
            assert.ok(!redactPrivate(line).includes("a private sentence"), "redacted, nothing of it is left");
            const [plain] = other.logs.filter((l) => l.includes("stored; handed to"));
            assert.ok(
                !plain.includes("a private sentence") && !hasPrivate(plain),
                "another account's line: no content",
            );
        } finally {
            clearSupportContent();
        }
    });

    it("an attachment is fetched at once, by message", async () => {
        const { ch, media } = rig();
        ch.noteAccountState("connected");
        await ch.handleUpdate({
            slug: "shop",
            update: {
                event_name: "message.file.received",
                message: { ...text("f1").message, file_url: "https://cdn.example.com/a.pdf", file_name: "a.pdf" },
            },
        });
        assert.deepEqual(media, [[`zb:shop:${CHAT}`, "zb:shop:f1"]]);
    });

    it("the handler: agent:<slug> names that agent, routes leaves it to the table, a missing agent too", async () => {
        const { ch, delivered } = rig({
            bots: { shop: { handler: "agent:dev" }, desk: { handler: "routes" }, other: { handler: "agent:gone" } },
        });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("1") });
        await ch.handleUpdate({ slug: "desk", update: text("2") });
        await ch.handleUpdate({ slug: "other", update: text("3") });
        assert.deepEqual(
            delivered.map((d) => d.o.botTarget),
            ["dev", null, null],
        );
        const lone = rig({ agents: [] });
        lone.ch.noteAccountState("connected");
        await lone.ch.handleUpdate({ slug: "shop", update: text("4") });
        assert.equal(lone.delivered[0].o.botTarget, null, "no companion: the routes decide");
    });

    it("a group message (a mention of the bot or a reply to it) is addressed to the account", async () => {
        const { ch, delivered } = rig();
        ch.noteAccountState("connected");
        const u = text("g1");
        u.message.chat = { id: "fakegroup1", chat_type: "GROUP" };
        await ch.handleUpdate({ slug: "shop", update: u });
        assert.equal(delivered[0].o.mentionsMe, true);
    });

    it("a lost lease stores nothing; a pulled event while the gate is closed stays at the edge", async () => {
        let lease = true;
        const { ch, rows, delivered } = rig({ lease: () => lease });
        ch.noteAccountState("connected");
        lease = false;
        assert.deepEqual(await ch.handleUpdate({ slug: "shop", update: text("x1") }), {
            stored: false,
            leaseLost: true,
        });
        lease = true;
        ch.noteAccountState("signed_out");
        const r = await ch.handleUpdate({ slug: "shop", update: text("x2"), source: "webhook" });
        assert.equal(r.stored, false);
        assert.equal(rows.length, 0);
        assert.equal(delivered.length, 0);
        // A polled update Zalo already gave out is kept (nothing is lost), though the bots are idle.
        assert.equal((await ch.handleUpdate({ slug: "shop", update: text("x3"), source: "poll" })).stored, true);
    });
});

describe("sends", () => {
    async function ready(o) {
        const r = rig(o);
        r.ch.noteAccountState("connected");
        await r.ch.handleUpdate({ slug: "shop", update: text("in1") });
        fake.reset();
        return r;
    }
    const thread = `zb:shop:${CHAT}`;

    it("a text goes by sendMessage with markdown, is stored with who sent it, and counts toward the quota", async () => {
        const { ch, rows } = await ready();
        const r = await ch.send({ threadId: thread, text: "**Chào** bạn", sentBy: { agent: "ai", name: "AI" } });
        assert.equal(fake.requests.length, 1);
        assert.equal(fake.requests[0].method, "sendMessage");
        assert.deepEqual(fake.requests[0].fields, { chat_id: CHAT, text: "**Chào** bạn", parse_mode: "markdown" });
        assert.match(r.msgId, /^zb:shop:fakemsg/);
        const out = rows.find((x) => x.msgId === r.msgId);
        assert.equal(out.raw_data.sentBy.agent, "ai");
        assert.equal(r.quota.used, 1);
        assert.equal(r.quota.limit, 3000);
        await ch.send({ threadId: thread, text: "plain *text*", format: "plain" });
        assert.equal(fake.requests[1].fields.parse_mode, undefined);
    });

    it("a text over 2000 characters goes as several messages", async () => {
        const { ch } = await ready();
        const long = `${"a".repeat(1500)}\n\n${"b".repeat(1500)}`;
        const r = await ch.send({ threadId: thread, text: long });
        assert.equal(r.msgIds.length, 2);
        assert.deepEqual(
            fake.requests.map((q) => q.fields.text.length),
            [1500, 1500],
        );
        assert.deepEqual(
            splitBotText("x".repeat(4100)).map((p) => p.length),
            [2000, 2000, 100],
        );
    });

    it("splitting counts as Zalo does (UTF-16 units, 2000 a part) and never cuts an emoji in two", async () => {
        const { ch } = await ready();
        // 1999 letters then emoji: unit 2000 is an emoji's first half, so the first part ends before it.
        const emoji = "😀";
        const parts = splitBotText(`${"a".repeat(1999)}${emoji.repeat(5)}`);
        assert.deepEqual(
            parts.map((p) => p.length),
            [1999, 10],
        );
        assert.equal(parts[1], emoji.repeat(5), "the emoji arrive whole");
        for (const p of splitBotText(emoji.repeat(1500))) {
            assert.ok(p.length <= 2000);
            assert.equal(Array.from(p).join(""), p);
            const first = p.charCodeAt(0);
            const lastUnit = p.charCodeAt(p.length - 1);
            assert.ok(!(first >= 0xdc00 && first <= 0xdfff), "no low surrogate at the start");
            assert.ok(!(lastUnit >= 0xd800 && lastUnit <= 0xdbff), "no high surrogate at the end");
        }
        // Sent: 1990 code points with 10 emoji is 2000 units, one message; one more unit, two.
        const fits = `${"a".repeat(1980)}${emoji.repeat(10)}`;
        assert.equal((await ch.send({ threadId: thread, text: fits })).msgIds.length, 1);
        fake.reset();
        const r = await ch.send({ threadId: thread, text: `${fits}b` });
        assert.equal(r.msgIds.length, 2);
        assert.ok(fake.requests.every((q) => q.fields.text.length <= 2000));
        assert.equal(fake.requests.map((q) => q.fields.text).join(""), `${fits}b`);
    });

    it("typing: sendChatAction for that bot and chat, no quota used; refused with BOT_IDLE while the gate is closed", async () => {
        const { ch } = await ready();
        const r = await ch.typing({ threadId: thread });
        assert.deepEqual(r, {
            success: true,
            threadId: thread,
            action: "typing",
            channel: { kind: "bot", bot: "shop" },
        });
        assert.deepEqual(
            fake.requests.map((q) => [q.method, q.token === FAKE_BOT_TOKEN, q.fields]),
            [["sendChatAction", true, { chat_id: CHAT, action: "typing" }]],
        );
        assert.equal(ch.status().bots[0].quota.used, 0, "typing is not a message");
        ch.noteAccountState("signed_out");
        fake.reset();
        await assert.rejects(ch.typing({ threadId: thread }), (e) => {
            assert.ok(e instanceof BotSendError);
            assert.equal(e.code, "BOT_IDLE");
            assert.equal(e.reason, "signed_out");
            return true;
        });
        assert.equal(fake.requests.length, 0, "nothing reached Zalo");
        ch.noteAccountState("connected");
        fake.reply("sendChatAction", { errorCode: 503 });
        await assert.rejects(ch.typing({ threadId: thread }), (e) => e.code === "BOT_UNAVAILABLE");
        assert.equal(fake.requests.length, 1, "one try: a late typing indicator is no use");
        await assert.rejects(ch.typing({ threadId: "zb:nobot:x" }), (e) => e.code === "BOT_UNKNOWN");
    });

    it("files go by type: a photo with the text as caption, AAC as voice, anything else as a file", async () => {
        const { ch } = await ready();
        const dir = join(SANDBOX_HOME, "zbot-send");
        mkdirSync(dir, { recursive: true });
        const f = (name) => {
            const p = join(dir, `upload-${name}.bin`);
            writeFileSync(p, Buffer.alloc(32, 1));
            return { path: p, name };
        };
        await ch.send({ threadId: thread, text: "ảnh", files: [f("a.jpg"), f("v.aac"), f("q.pdf")] });
        assert.deepEqual(
            fake.requests.map((q) => [q.method, Object.keys(q.files)[0], q.fields.caption ?? null]),
            [
                ["sendPhoto", "photo", "ảnh"],
                ["sendVoice", "voice", null],
                ["sendFile", "file", null],
            ],
        );
        assert.equal(fake.requests[2].fields.file_name, "q.pdf");
        assert.equal(botMethodForFile("X.PNG"), "sendPhoto");
        assert.equal(botMethodForFile("x.docx"), "sendFile");
        fake.reset();
        await ch.send({ threadId: thread, sticker: "stk01" });
        assert.deepEqual(fake.requests[0].fields, { chat_id: CHAT, sticker: "stk01" });
    });

    for (const [code, want] of [
        [401, "BOT_TOKEN_INVALID"],
        [422, "BOT_NOT_ALLOWED"],
        [423, "BOT_CONTENT_REFUSED"],
    ]) {
        it(`Zalo's ${code} is ${want}, not retried`, async () => {
            const { ch } = await ready();
            fake.reply("sendMessage", { errorCode: code, description: "refused for bot{token}" });
            const e = await sendError({ threadId: thread, text: "x" }, ch);
            assert.equal(e.code, want);
            assert.equal(fake.requests.length, 1);
        });
    }

    it("429: BOT_QUOTA, the bot marked as over its quota until the month turns, no further call", async () => {
        const { ch, events, clock } = await ready();
        fake.reply("sendMessage", { errorCode: 429 });
        const e = await sendError({ threadId: thread, text: "x" }, ch);
        assert.equal(e.code, "BOT_QUOTA");
        const again = await sendError({ threadId: thread, text: "y" }, ch);
        assert.equal(again.code, "BOT_QUOTA");
        assert.equal(fake.requests.length, 1, "refused here, Zalo not asked again");
        assert.equal(ch.status().bots[0].quota.state, "reached");
        assert.ok(events.some((ev) => ev.event === "bot" && ev.quota?.state === "reached"));
        clock.t = Date.parse("2026-12-01T01:00:00Z");
        await ch.send({ threadId: thread, text: "new month" });
        assert.equal(ch.status().bots[0].quota.used, 1);
    });

    it("503: tried three times with a pause, then BOT_UNAVAILABLE", async () => {
        const { ch, sleeps } = await ready();
        for (let i = 0; i < 3; i++) fake.reply("sendMessage", { errorCode: 503 });
        const e = await sendError({ threadId: thread, text: "x" }, ch);
        assert.equal(e.code, "BOT_UNAVAILABLE");
        assert.equal(fake.requests.length, 3);
        assert.ok(sleeps.includes(1000) && sleeps.includes(2000));
    });

    it("the quota counter: a warning past warnAt, refused at the month's limit without asking Zalo", async () => {
        const { ch, events } = await ready({ bots: { shop: { quota: { monthly: 3, warnAt: 0.5 } } } });
        await ch.send({ threadId: thread, text: "1" });
        await ch.send({ threadId: thread, text: "2" });
        assert.equal(ch.status().bots[0].quota.state, "warning");
        await ch.send({ threadId: thread, text: "3" });
        const e = await sendError({ threadId: thread, text: "4" }, ch);
        assert.equal(e.code, "BOT_QUOTA");
        assert.equal(fake.requests.length, 3);
        const states = events.filter((x) => x.event === "bot").map((x) => x.quota?.state);
        assert.ok(states.includes("warning") && states.includes("reached"), states.join(","));
        assert.equal(ch.status().bots[0].quota.month, quotaMonth(T0));
    });

    it("the counts and contacts outlive a restart (sealed in the account folder)", async () => {
        const { ch, accountDir } = await ready();
        await ch.send({ threadId: thread, text: "1" });
        ch.stop();
        const raw = readFileSync(join(accountDir, BOT_STATE_FILE));
        assert.equal(raw.includes(Buffer.from(CHAT)), false, "sealed: no contact id in the clear");
    });

    it("pacing: two sends to one chat are a second apart; the account's other chats are not held", async () => {
        const { ch, sleeps } = await ready();
        await ch.send({ threadId: thread, text: "a" });
        await ch.send({ threadId: thread, text: "b" });
        assert.deepEqual(sleeps, [1000]);
        const p = createPacer({ perChatMs: 0, perBot: 2, now: () => 0, sleep: async () => {} });
        const waits = [];
        for (let i = 0; i < 5; i++) waits.push(await p.take(`c${i}`));
        assert.deepEqual(waits, [0, 0, 1000, 1000, 2000], "at most two a second per bot");
    });

    it("refusals before Zalo: no contact, idle gate, unknown bot, lost lease", async () => {
        let lease = true;
        const r = await ready({ lease: () => lease });
        const noContact = await sendError({ threadId: "zb:shop:stranger1", text: "hi" }, r.ch);
        assert.equal(noContact.code, "BOT_NO_CONTACT");
        const unknown = await sendError({ threadId: "zb:nobot:x", text: "hi" }, r.ch);
        assert.equal(unknown.code, "BOT_UNKNOWN");
        r.ch.noteAccountState("login_needed");
        const idle = await sendError({ threadId: thread, text: "hi" }, r.ch);
        assert.equal(idle.code, "BOT_IDLE");
        assert.equal(idle.reason, "login_broken");
        r.ch.noteAccountState("connected");
        lease = false;
        assert.equal((await sendError({ threadId: thread, text: "hi" }, r.ch)).code, "LEASE_LOST");
        assert.equal(fake.requests.length, 0);
    });
});

describe("status and events hold no secret", () => {
    it("no token in any log, error, event or status", async () => {
        const { ch, logs, events } = rig();
        ch.reload();
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("s1") });
        fake.reset();
        fake.reply("sendMessage", { errorCode: 401, description: "Unauthorized: token {token} is invalid" });
        await sendError({ threadId: `zb:shop:${CHAT}`, text: "x" }, ch);
        noToken("the status", ch.status());
        noToken("the events", events);
        noToken("the logs", logs);
        assert.equal(ch.status().bots[0].tokenHint, `…${FAKE_BOT_TOKEN.slice(-4)}`);
        ch.stop();
    });
});

describe("the owner on a bot, and the bot's own replies in the account's chats", () => {
    it("owners: the bot's settings name the owner as the bot sees him; his message is marked for the router", async () => {
        const { ch, delivered } = rig({ bots: { shop: { owners: [`u-${CHAT}`] } } });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("o1") });
        await ch.handleUpdate({ slug: "shop", update: text("o2", "hi", "otherchat7") });
        assert.equal(delivered[0].o.botOwner, true);
        assert.equal(delivered[1].o.botOwner, false, "anyone else writing to the bot");
        assert.equal(
            checkBots({ shop: { owners: ["a b"] } }).error,
            "bots.shop.owners holds something that is not a bot user id",
        );
        assert.match(checkBots({ shop: { owners: "x" } }).error, /owners is not a list/);
        assert.deepEqual(checkBots({ shop: {} }).value[0].owners, []);
    });

    it("echoOf: a direct message from the bot's name with the text it just sent is its echo; nothing else is", async () => {
        const { ch, clock } = rig();
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("e1") });
        await ch.send({ threadId: `zb:shop:${CHAT}`, text: "**Chào** anh, em đây!" });
        const echo = { threadType: "dm", senderId: "5550001", senderName: "Bot Fake Shop", text: "Chào anh, em đây!" };
        assert.equal(ch.echoOf({ ...echo, senderName: "Someone Else" }), null, "another sender's name");
        assert.equal(ch.echoOf({ ...echo, text: "Chào anh" }), null, "another text");
        assert.equal(ch.echoOf({ ...echo, threadType: "group" }), null, "not a direct message");
        assert.equal(ch.echoOf(echo), "shop");
        // Known from then on, whatever it says.
        assert.equal(ch.echoOf({ ...echo, text: "anything" }), "shop");
        clock.t += 61_000;
        assert.equal(ch.echoOf({ ...echo, senderId: "5550002" }), null, "past the minute: no longer an echo");
        assert.equal(echoKey("**Chào** anh!"), echoKey("Chào anh"));
    });
});
