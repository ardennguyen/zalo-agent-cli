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
import { messageExtras } from "../../src/core/message-extras.js";
import { createBotClient } from "../../src/core/zbot/api.js";
import { linkAccountBot } from "../../src/core/zbot/account-bots.js";
import {
    BotSendError,
    botMethodForFile,
    createBotChannel,
    echoKey,
    OWNER_NOTICE_AGAIN_MS,
    fillNotice,
    gateOfAccountState,
    noticeTime,
    splitBotMessage,
    splitBotText,
} from "../../src/core/zbot/channel.js";
import { KICKED_NOTICE_DEFAULTS, checkBots, checkKickedNotice, resolveBots } from "../../src/core/zbot/settings.js";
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

function rig({
    bots = { shop: {} },
    present = true,
    agents = null,
    lease = () => true,
    ownId: fixedId = null,
    kickedNotice = null,
    clock = { t: T0 },
    lineOf = null,
} = {}) {
    const ownId = fixedId ?? String(nextId++);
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
    const timers = [];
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
            ...lineOf?.({ rows, threads }),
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
        settings: () => ({
            present,
            bots: checked.value,
            events: null,
            source: "test",
            error: null,
            ...(kickedNotice ? { kickedNotice } : {}),
        }),
        accountName: () => "Shop Main",
        setTimer: (fn, ms) => {
            const t = { fn, ms, at: clock.t + ms, cleared: false };
            timers.push(t);
            return t;
        },
        clearTimer: (t) => {
            if (t) t.cleared = true;
        },
    });
    return { ch, ownId, accountDir, rows, threads, delivered, media, events, logs, sleeps, spawned, clock, timers };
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
            ["locked", "locked"],
            ["client_check_required", "client_check_required"],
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
        ch.noteAccountState("login_needed");
        assert.deepEqual(ch.gate(), { open: false, reason: "login_broken" });
        const gates = spawned[0].sent.filter((m) => m.type === "gate");
        assert.deepEqual(gates.at(-1), { type: "gate", open: false, reason: "login_broken" });
        assert.equal(ch.status().bots[0].state, "idle");
        assert.equal(ch.status().bots[0].reason, "login_broken");
        // Open elsewhere (yielded): idle for the agents, but the worker keeps receiving (notice-only).
        ch.noteAccountState("yielded");
        assert.deepEqual(ch.gate(), { open: false, reason: "yielded" });
        assert.deepEqual(spawned[0].sent.filter((m) => m.type === "gate").at(-1), {
            type: "gate",
            open: true,
            reason: null,
        });
        assert.deepEqual([ch.status().bots[0].state, ch.status().bots[0].reason], ["idle", "yielded"]);
        assert.equal(ch.status().gate.noticeOnly, true);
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
    it("a polled update that meets a held database waits, and is handed on once, when it is stored", async () => {
        const line = [];
        const a = rig({ lineOf: () => ({ whenFree: (_label, fn, o) => (line.push([fn, o]), false) }) });
        a.ch.noteAccountState("connected");
        const item = { slug: "shop", update: text("w1"), source: "poll" };
        assert.deepEqual(await a.ch.handleUpdate(item), { stored: true, waiting: true });
        assert.deepEqual([a.rows.length, a.delivered.length], [0, 0]);
        assert.equal((await a.ch.handleUpdate(item)).duplicate, true);
        assert.equal(line.length, 1);
        const [fn, o] = line[0];
        fn();
        assert.equal(a.delivered.length, 0, "not before it is committed");
        o.stored();
        assert.deepEqual([a.rows.length, a.threads.length, a.delivered.length], [1, 1, 1]);
        // No room: said to the worker as not stored, never as stored.
        const full = rig({ lineOf: () => ({ whenFree: () => null }) });
        full.ch.noteAccountState("connected");
        assert.equal((await full.ch.handleUpdate(item)).stored, false);
    });

    it("a pulled event is stored whole or not at all, so its redelivery reaches the agents", async () => {
        let busy = true;
        const a = rig({
            lineOf: ({ rows, threads }) => ({
                upsertThread: (t) => {
                    if (busy) throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
                    threads.push(t);
                },
                inOneStep: (fn) => {
                    const had = rows.length;
                    try {
                        fn();
                    } catch (e) {
                        rows.length = had;
                        throw e;
                    }
                },
            }),
        });
        a.ch.noteAccountState("connected");
        const item = { slug: "shop", update: text("w2"), source: "webhook" };
        assert.deepEqual(await a.ch.handleUpdate(item), { stored: false });
        busy = false;
        assert.deepEqual(await a.ch.handleUpdate(item), { stored: true });
        assert.deepEqual([a.rows.length, a.delivered.length], [1, 1]);
    });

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
        ch.noteAccountState("login_needed");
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

    it("a text goes by sendMessage with its styles beside it, is stored with who sent it, and counts toward the quota", async () => {
        const { ch, rows } = await ready();
        const r = await ch.send({ threadId: thread, text: "**Chào** bạn", sentBy: { agent: "ai", name: "AI" } });
        assert.equal(fake.requests.length, 1);
        assert.equal(fake.requests[0].method, "sendMessage");
        const bold = [{ start: 0, len: 4, st: ["b"] }];
        assert.deepEqual(fake.requests[0].fields, { chat_id: CHAT, text: "Chào bạn", text_styles: bold });
        assert.match(r.msgId, /^zb:shop:fakemsg/);
        const out = rows.find((x) => x.msgId === r.msgId);
        assert.equal(out.raw_data.sentBy.agent, "ai");
        assert.equal(out.text, "Chào bạn");
        assert.equal(messageExtras(out).markdown, "**Chào** bạn");
        assert.equal(r.quota.used, 1);
        assert.equal(r.quota.limit, 3000);
        await ch.send({ threadId: thread, text: "plain *text*", format: "plain" });
        assert.deepEqual(fake.requests[1].fields, { chat_id: CHAT, text: "plain *text*" });
    });

    it("tags, lists and indents go in the Bot API's own codes; styles given are sent as they are", async () => {
        const { ch } = await ready();
        const sent = async (p) => {
            fake.reset();
            await ch.send({ threadId: thread, ...p });
            return fake.requests.map((q) => [q.fields.text, q.fields.text_styles]);
        };
        assert.deepEqual(await sent({ text: "{red}đỏ{/red} {huge}to{/huge}\n- a\n  - b\n> c" }), [
            [
                "đỏ to\na\nb\nc",
                [
                    { start: 0, len: 2, st: ["c_db342e"] },
                    { start: 3, len: 2, st: ["f_20"] },
                    { start: 6, len: 1, st: ["lst_1"] },
                    { start: 8, len: 1, st: ["lst_1"] },
                    { start: 8, len: 1, st: ["ind_1"] },
                    { start: 10, len: 1, st: ["ind_1"] },
                ],
            ],
        ]);
        const numbers = (n) => Array.from({ length: n }, (_, i) => `${i + 1}. mục ${i + 1}`).join("\n");
        assert.equal((await sent({ text: numbers(3) }))[0][0], "mục 1\nmục 2\nmục 3", "Zalo's own numbered list");
        const long = (await sent({ text: numbers(300) })).map(([words]) => words);
        assert.ok(long.length > 1);
        assert.equal(long.join("\n"), numbers(300), "typed when it takes several messages");
        const styles = [{ start: 0, len: 3, st: "b,ind_20,zz_1" }];
        assert.deepEqual(await sent({ text: "*a*", styles }), [["*a*", [{ start: 0, len: 3, st: ["b", "ind_2"] }]]]);
    });

    it("a style over a cut goes on in the next message, and what is put in front moves it", () => {
        const styles = [{ start: 0, len: 2500, st: "b" }];
        const later = (p) => ({ text: `> ${p.text}`, styles: p.styles.map((s) => ({ ...s, start: s.start + 2 })) });
        assert.deepEqual(
            splitBotMessage({ text: "x".repeat(2500), styles }, 2000, later).map((p) => [p.text.length, p.styles]),
            [
                [2000, [{ start: 0, len: 2000, st: "b" }]],
                [502, [{ start: 2, len: 500, st: "b" }]],
            ],
        );
    });

    it("a refusal after the first message says what went out", async () => {
        const { ch } = await ready();
        fake.reply("sendMessage", { result: { message_id: "first1", date: 1 } });
        fake.reply("sendMessage", { errorCode: 423 });
        const e = await sendError({ threadId: thread, text: `${"a".repeat(1500)}\n\n${"b".repeat(1500)}` }, ch);
        assert.equal(e.code, "BOT_CONTENT_REFUSED");
        assert.deepEqual(e.sent, ["zb:shop:first1"]);
        assert.match(e.message, /1 of 2 messages went out before this, msgId zb:shop:first1/);
        assert.doesNotMatch(e.message, /nothing was sent/);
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
        // A caption has no styles at Zalo: styled words go first, as their own message.
        fake.reset();
        await ch.send({ threadId: thread, text: "**ảnh**", files: [f("a.jpg")] });
        assert.deepEqual(
            fake.requests.map((q) => [q.method, q.fields.text ?? null, q.fields.caption ?? null]),
            [
                ["sendMessage", "ảnh", null],
                ["sendPhoto", null, null],
            ],
        );
        fake.reset();
        await ch.send({ threadId: thread, text: "2 \\* 3", files: [f("a.jpg")] });
        assert.equal(fake.requests[0].fields.caption, "2 * 3");
        fake.reset();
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

describe("notice-only while the account is open elsewhere (owner, 2026-12-09)", () => {
    const OWNER_CHAT = "ownerchat01";
    const owner = (id, body = "hi") => ({
        ...text(id, body, OWNER_CHAT),
        message: { ...text(id, body, OWNER_CHAT).message, from: { id: "u-owner", display_name: "Owner" } },
    });
    const KN = {
        chat: "Paused for now, your message is noted.",
        owner: "Account {account} is open elsewhere since {since}.",
    };
    const sends = () =>
        fake.requests.filter((q) => q.method === "sendMessage").map((q) => [q.fields.chat_id, q.fields.text]);
    const settle = async (n) => {
        for (let i = 0; i < 200 && fake.requests.filter((q) => q.method === "sendMessage").length < n; i++)
            await new Promise((r) => setTimeout(r, 5));
        await new Promise((r) => setTimeout(r, 20));
    };
    async function outage(o = {}) {
        const r = rig({ bots: { shop: { owners: ["u-owner"] } }, kickedNotice: KN, ...o });
        r.ch.reload();
        r.ch.noteAccountState("connected");
        // The owner wrote to the bot once: his chat with it is known.
        await r.ch.handleUpdate({ slug: "shop", update: owner("w0") });
        r.delivered.length = 0;
        fake.reset();
        return r;
    }

    it("the owner is told at once, with the account's name and the time; no agent runs; each chat is told once", async () => {
        const { ch, rows, delivered, spawned, logs } = await outage();
        ch.noteAccountState("yielded");
        await settle(1);
        // T0 is 03:00 UTC, 10:00 in Vietnam.
        assert.deepEqual(sends(), [[OWNER_CHAT, "Account Shop Main is open elsewhere since 10:00 15/11."]]);
        assert.deepEqual(spawned[0].sent.filter((m) => m.type === "gate").at(-1), {
            type: "gate",
            open: true,
            reason: null,
        });
        fake.reset();
        // A customer writes twice, another one once, the owner once: all stored and held, nobody's agent runs.
        for (const [id, chat] of [
            ["k1", CHAT],
            ["k2", CHAT],
            ["k3", "otherchat9"],
        ])
            assert.deepEqual(await ch.handleUpdate({ slug: "shop", update: text(id, "hello", chat) }), {
                stored: true,
                held: true,
            });
        assert.deepEqual(await ch.handleUpdate({ slug: "shop", update: owner("w1") }), { stored: true, held: true });
        await settle(2);
        assert.deepEqual(
            sends().sort(),
            [
                [CHAT, KN.chat],
                ["otherchat9", KN.chat],
            ].sort(),
            "each customer's chat once, never the owner's",
        );
        assert.equal(delivered.length, 0, "no AI while the account is open elsewhere");
        assert.ok(
            rows.some((r) => r.msgId === "zb:shop:k3"),
            "stored as always",
        );
        assert.ok(
            rows.some((r) => r.raw_data?.sent && r.text === KN.chat),
            "the notice is stored like any send",
        );
        // A pulled event is stored too (not left at the edge).
        assert.equal((await ch.handleUpdate({ slug: "shop", update: text("k4"), source: "webhook" })).stored, true);
        // An agent's own send stays refused.
        await assert.rejects(ch.send({ threadId: `zb:shop:${CHAT}`, text: "hi" }), (e) => e.code === "BOT_IDLE");
        assert.ok(logs.some((l) => /notices only/.test(l)));
        ch.stop();
    });

    it("the owner is told again after 30 minutes if it lasts, and only twice", async () => {
        const { ch, clock, timers } = await outage();
        ch.noteAccountState("kicked");
        await settle(1);
        const t = timers.filter((x) => !x.cleared).at(-1);
        assert.equal(t.ms, OWNER_NOTICE_AGAIN_MS);
        fake.reset();
        clock.t += OWNER_NOTICE_AGAIN_MS;
        t.fn();
        await settle(1);
        assert.deepEqual(sends(), [[OWNER_CHAT, "Account Shop Main is open elsewhere since 10:00 15/11."]]);
        assert.equal(timers.filter((x) => !x.cleared && x !== t).length, 0, "no third notice is planned");
        ch.stop();
    });

    it("signed out: the owner gets ownerSignedOut, in the policy's time zone; kicked keeps the owner text", async () => {
        const kn = {
            ...KN,
            ownerSignedOut: "Account {account} was signed out at {since}.",
            timeZone: "America/New_York",
        };
        const { ch } = await outage({ kickedNotice: kn });
        ch.noteAccountState("signed_out");
        await settle(1);
        // T0 is 03:00 UTC on 15/11: 22:00 the day before in New York (UTC-5 in November).
        assert.deepEqual(sends(), [[OWNER_CHAT, "Account Shop Main was signed out at 22:00 14/11."]]);
        ch.stop();
        const other = await outage({ kickedNotice: kn });
        other.ch.noteAccountState("kicked");
        await settle(1);
        assert.deepEqual(sends(), [[OWNER_CHAT, "Account Shop Main is open elsewhere since 22:00 14/11."]]);
        other.ch.stop();
    });

    it("signed out with no ownerSignedOut in the policy: the owner text, as before", async () => {
        const { ch } = await outage();
        ch.noteAccountState("signed_out");
        await settle(1);
        assert.deepEqual(sends(), [[OWNER_CHAT, "Account Shop Main is open elsewhere since 10:00 15/11."]]);
        ch.stop();
    });

    it("back: the held messages go to the agents in order, flagged recovered with their own time, and the outage ends", async () => {
        const { ch, delivered, timers } = await outage();
        ch.noteAccountState("yielded");
        await settle(1);
        await ch.handleUpdate({ slug: "shop", update: text("h1", "first") });
        await ch.handleUpdate({ slug: "shop", update: text("h2", "second", "otherchat9") });
        await settle(3);
        ch.noteAccountState("connected");
        assert.deepEqual(
            delivered.map((d) => [d.n.msgId, d.n.recovered, d.n.catchUp, d.n.timestamp, d.o.botTarget]),
            [
                ["zb:shop:h1", true, true, T0, "ai"],
                ["zb:shop:h2", true, true, T0, "ai"],
            ],
        );
        assert.equal(timers.at(-1).cleared, true, "the 30-minute notice is called off");
        assert.equal(ch.status().gate.noticeOnly, undefined);
        // A message now is live again.
        await ch.handleUpdate({ slug: "shop", update: text("h3") });
        assert.equal(delivered.at(-1).n.recovered, undefined);
        // The next outage tells the chats again.
        fake.reset();
        ch.noteAccountState("yielded");
        await ch.handleUpdate({ slug: "shop", update: text("h4") });
        await settle(2);
        assert.deepEqual(
            sends()
                .map(([c]) => c)
                .sort(),
            [CHAT, OWNER_CHAT].sort(),
        );
        ch.stop();
    });

    it("a restart during the outage repeats no notice and loses no held message", async () => {
        const first = await outage();
        first.ch.noteAccountState("yielded");
        await settle(1);
        await first.ch.handleUpdate({ slug: "shop", update: text("r1") });
        await settle(2);
        first.ch.stop();
        fake.reset();
        const clock = { t: T0 + 60_000 };
        const again = rig({ bots: { shop: { owners: ["u-owner"] } }, kickedNotice: KN, ownId: first.ownId, clock });
        again.ch.noteAccountState("yielded");
        await again.ch.handleUpdate({ slug: "shop", update: text("r2") });
        await settle(0);
        assert.deepEqual(sends(), [], "the owner and that chat were told already in this outage");
        const t = again.timers.filter((x) => !x.cleared).at(-1);
        assert.equal(
            t.ms,
            OWNER_NOTICE_AGAIN_MS - 60_000,
            "the second owner notice still comes 30 minutes after the start",
        );
        again.ch.noteAccountState("connected");
        assert.deepEqual(
            again.delivered.map((d) => [d.n.msgId, d.n.recovered]),
            [
                ["zb:shop:r1", true],
                ["zb:shop:r2", true],
            ],
        );
        again.ch.stop();
    });

    it("the texts: bots.kickedNotice, else neutral defaults; placeholders filled", () => {
        const defaults = { ...KICKED_NOTICE_DEFAULTS, ownerSignedOut: KICKED_NOTICE_DEFAULTS.owner };
        assert.deepEqual(checkKickedNotice(undefined).value, defaults);
        assert.equal(KICKED_NOTICE_DEFAULTS.timeZone, "Asia/Ho_Chi_Minh");
        assert.deepEqual(checkKickedNotice({ chat: " A " }).value, { ...defaults, chat: "A" });
        // ownerSignedOut and timeZone: set, kept; ownerSignedOut unset follows owner.
        assert.deepEqual(checkKickedNotice({ owner: "O", ownerSignedOut: " S ", timeZone: "Europe/Berlin" }).value, {
            ...defaults,
            owner: "O",
            ownerSignedOut: "S",
            timeZone: "Europe/Berlin",
        });
        assert.equal(checkKickedNotice({ owner: "O" }).value.ownerSignedOut, "O");
        assert.match(checkKickedNotice({ timeZone: "Mars/Base" }).error, /kickedNotice.timeZone is not an IANA/);
        assert.match(checkKickedNotice({ timeZone: 7 }).error, /kickedNotice.timeZone/);
        assert.match(checkKickedNotice({ ownerSignedOut: "" }).error, /kickedNotice.ownerSignedOut/);
        assert.equal(noticeTime(Date.parse("2026-12-03T16:28:00Z"), "Europe/Berlin"), "17:28 03/12");
        // Across a DST change: New York is UTC-4 in October, UTC-5 in December.
        assert.equal(noticeTime(Date.parse("2026-10-20T16:28:00Z"), "America/New_York"), "12:28 20/10");
        assert.equal(noticeTime(Date.parse("2026-12-03T16:28:00Z"), "America/New_York"), "11:28 03/12");
        assert.equal(
            fillNotice("{since}", { since: Date.parse("2026-12-03T16:28:00Z"), timeZone: "Europe/Berlin" }),
            "17:28 03/12",
        );
        assert.match(checkKickedNotice({ chat: "" }).error, /kickedNotice.chat/);
        assert.match(checkKickedNotice({ other: "x" }).error, /unknown key "other"/);
        assert.match(checkKickedNotice({ owner: "x".repeat(2001) }).error, /1 to 2000/);
        // In the bots block beside the bots, never taken for one.
        const c = checkBots({ shop: {}, kickedNotice: KN });
        assert.deepEqual(
            c.value.map((b) => b.slug),
            ["shop"],
        );
        assert.match(checkBots({ shop: {}, kickedNotice: { chat: 5 } }).error, /kickedNotice.chat/);
        const r = resolveBots({ policy: { bots: { shop: {}, kickedNotice: { owner: KN.owner } } } });
        assert.deepEqual(r.kickedNotice, { ...defaults, owner: KN.owner, ownerSignedOut: KN.owner });
        assert.deepEqual(resolveBots({ policy: {} }).kickedNotice, defaults);
        assert.equal(noticeTime(Date.parse("2026-12-03T16:28:00Z")), "23:28 03/12");
        assert.equal(
            fillNotice("Zalo {account} dừng từ {since}.", {
                account: "Shop",
                since: Date.parse("2026-12-09T01:45:00Z"),
            }),
            "Zalo Shop dừng từ 08:45 09/12.",
        );
        assert.equal(fillNotice("Zalo {account} off", { account: null, since: 0 }), "Zalo off");
        for (const t of Object.values(KICKED_NOTICE_DEFAULTS)) assert.doesNotMatch(t, /SAGENT/i, "no product name");
        // A policy with the new keys passes the policy check (the engine refused unknown keys before).
        assert.deepEqual(
            checkBots({ shop: {}, kickedNotice: { timeZone: "UTC", ownerSignedOut: "x" } }).error,
            undefined,
        );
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

describe("bot groups, follow-ups and the bot's name (RTE-41)", () => {
    const GROUP = "zgr-fakegroup01";
    const inGroup = (id, body, from = "u-member1", name = "Member One") => ({
        event_name: "message.text.received",
        message: {
            message_id: id,
            date: T0,
            text: body,
            from: { id: from, display_name: name },
            chat: { id: GROUP, chat_type: "GROUP" },
        },
    });
    const gThread = `zb:shop:${GROUP}`;
    const dThread = `zb:shop:${CHAT}`;

    it("a group message is read without its leading @<bot name>: by the name set, else @Bot and its name's words", async () => {
        const named = rig({ bots: { shop: { name: "Bot Fake Shop" } } });
        named.ch.noteAccountState("connected");
        await named.ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot Fake Shop @dev fix the build") });
        assert.equal(named.delivered[0].o.mentionsMe, true);
        assert.equal(named.delivered[0].o.bareText, "@dev fix the build");
        const unnamed = rig();
        unnamed.ch.noteAccountState("connected");
        await unnamed.ch.handleUpdate({ slug: "shop", update: inGroup("g2", "@Bot Fake Shop dev: fix it") });
        assert.equal(unnamed.delivered[0].o.bareText, "dev: fix it", "no name set: @Bot and the name's words");
        await unnamed.ch.handleUpdate({ slug: "shop", update: text("d1", "@Bot Fake Shop dev: hi") });
        assert.equal(unnamed.delivered[1].o.bareText, null, "a direct chat has no mention to leave out");
    });

    it("a bot group gets '<bot name> group N' until its own name is known; the store keeps any better name", async () => {
        const { ch, threads } = rig({ bots: { shop: { name: "Bot Fake Shop" } } });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot Fake Shop hello") });
        const t = threads.find((x) => x.threadId === gThread);
        assert.equal(t.type, "group");
        assert.equal(t.name, "Bot Fake Shop group 1");
        assert.equal(t.nameHint, true, "fills a name in only, never replaces one");
        const dm = rig();
        dm.ch.noteAccountState("connected");
        await dm.ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot hi") });
        assert.equal(dm.threads.find((x) => x.threadId === gThread).name, "Bot group 1", "no name set");
    });

    it("the account's own group seen with the same message within a minute names the bot group (either first)", async () => {
        const named = [];
        const r = rig({ bots: { shop: { name: "Bot Fake Shop" } } });
        r.ch.noteAccountState("connected");
        // The rig's store records upserts; the account's own conversation names come from personalThreadName.
        const ch = createBotChannel({
            accountId: r.ownId,
            accountDir: r.accountDir,
            deliver: () => {},
            routing: () => ({ agents: [{ slug: "ai", kind: "companion" }] }),
            store: { insert: () => ({ changes: 1 }), upsertThread: (t) => named.push(t) },
            now: () => r.clock.t,
            spawnWorker: () => ({ send() {}, on() {}, kill() {} }),
            settings: () => ({
                present: true,
                bots: checkBots({ shop: { name: "Bot Fake Shop" } }).value,
                events: null,
                source: "test",
                error: null,
            }),
            personalThreadName: (id) => (id === "7000111" ? "Weekend Team" : null),
        });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot Fake Shop when do we meet?") });
        ch.notePersonalGroup({ threadType: "group", threadId: "7000222", text: "something else entirely" });
        assert.equal(named.filter((t) => t.name === "Weekend Team").length, 0, "another text names nothing");
        ch.notePersonalGroup({ threadType: "group", threadId: "7000111", text: "@Bot Fake Shop when do we meet?" });
        assert.deepEqual(
            named.filter((t) => t.name === "Weekend Team").map((t) => [t.threadId, t.type, t.nameHint]),
            [[gThread, "group", undefined]],
            "the group's name, replacing the placeholder",
        );
        // The account's message first, the bot's update after: matched too; past the minute: not.
        ch.notePersonalGroup({ threadType: "group", threadId: "7000111", text: "@Bot Fake Shop second one" });
        await ch.handleUpdate({ slug: "shop", update: inGroup("g2", "@Bot Fake Shop second one") });
        assert.equal(named.filter((t) => t.name === "Weekend Team").length, 2);
        ch.notePersonalGroup({ threadType: "group", threadId: "7000111", text: "@Bot Fake Shop third one" });
        r.clock.t += 61_000;
        await ch.handleUpdate({ slug: "shop", update: inGroup("g3", "@Bot Fake Shop third one") });
        assert.equal(named.filter((t) => t.name === "Weekend Team").length, 2, "past the minute");
    });

    it("a send reports the conversation's kind: group for a bot group (it said dm before)", async () => {
        const { ch } = rig();
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot hi") });
        await ch.handleUpdate({ slug: "shop", update: text("d1") });
        assert.equal((await ch.send({ threadId: gThread, text: "hello group" })).threadType, "group");
        assert.equal((await ch.send({ threadId: dThread, text: "hello you" })).threadType, "dm");
    });

    it("follow-up: the agent that answered goes with the person's next message, within the window only", async () => {
        const { ch, delivered, clock } = rig({ bots: { shop: { followUpMinutes: 15 } } });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("d1") });
        assert.equal(delivered[0].o.botFollowUp, null, "nobody answered yet");
        await ch.send({ threadId: dThread, text: "which version?", sentBy: { agent: "dev", name: "Dev" } });
        clock.t += 15 * 60_000;
        await ch.handleUpdate({ slug: "shop", update: text("d2", "3.17") });
        assert.equal(delivered[1].o.botFollowUp, "dev", "at the window's edge: still the follow-up");
        clock.t += 1;
        await ch.handleUpdate({ slug: "shop", update: text("d3", "hello?") });
        assert.equal(delivered[2].o.botFollowUp, null, "past the window");
        // A send with no agent (a notice) keeps no follow-up.
        await ch.send({ threadId: dThread, text: "paused" });
        await ch.handleUpdate({ slug: "shop", update: text("d4", "ok") });
        assert.equal(delivered[3].o.botFollowUp, null);
    });

    it("follow-up in a group: only for the person the agent answered; 0 minutes turns it off", async () => {
        const { ch, delivered } = rig();
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot #dev build?", "u-a", "A") });
        await ch.handleUpdate({ slug: "shop", update: inGroup("g2", "@Bot hello", "u-b", "B") });
        // dev answers A (its forMsgId's sender), although B wrote last.
        await ch.send({ threadId: gThread, text: "on it", sentBy: { agent: "dev", name: "Dev" }, forSenderId: "u-a" });
        await ch.handleUpdate({ slug: "shop", update: inGroup("g3", "@Bot thanks", "u-a", "A") });
        await ch.handleUpdate({ slug: "shop", update: inGroup("g4", "@Bot me too", "u-b", "B") });
        assert.equal(delivered[2].o.botFollowUp, "dev", "the person it answered");
        assert.equal(delivered[3].o.botFollowUp, null, "someone else in the group");
        // No forSenderId: the sender of the chat's last message.
        await ch.send({ threadId: gThread, text: "and you?", sentBy: { agent: "ai", name: "AI" } });
        await ch.handleUpdate({ slug: "shop", update: inGroup("g5", "@Bot yes", "u-b", "B") });
        assert.equal(delivered[4].o.botFollowUp, "ai");
        const off = rig({ bots: { shop: { followUpMinutes: 0 } } });
        off.ch.noteAccountState("connected");
        await off.ch.handleUpdate({ slug: "shop", update: text("d1") });
        await off.ch.send({ threadId: dThread, text: "hi", sentBy: { agent: "dev", name: "Dev" } });
        await off.ch.handleUpdate({ slug: "shop", update: text("d2") });
        assert.equal(off.delivered[1].o.botFollowUp, null);
    });

    it("echoOf: the bot's echo is known by the name its owner set (getMe has only the bot.… handle)", async () => {
        const { ch } = rig({ bots: { shop: { name: "Bot Real Name" } } });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: text("e1") });
        await ch.send({ threadId: dThread, text: "Done, see you!" });
        const echo = { threadType: "dm", senderId: "5550009", text: "Done, see you!" };
        assert.equal(ch.echoOf({ ...echo, senderName: "Bot Fake Shop" }), null, "not the name set");
        assert.equal(ch.echoOf({ ...echo, senderName: "Bot Real Name" }), "shop");
        // No name set: a sender whose name starts "Bot " (Zalo requires it of a bot), with the text just sent.
        const any = rig();
        any.ch.noteAccountState("connected");
        await any.ch.handleUpdate({ slug: "shop", update: text("e1") });
        await any.ch.send({ threadId: dThread, text: "Done, see you!" });
        assert.equal(any.ch.echoOf({ ...echo, senderName: "Robert" }), null, "not a bot's name");
        assert.equal(any.ch.echoOf({ ...echo, senderName: "Bot Whatever" }), "shop");
    });

    it("routeContext: route_test sees a bot message as its ingest hands it on", async () => {
        const { ch } = rig({ bots: { shop: { name: "Bot Fake Shop", owners: ["u-owner"], handler: "agent:dev" } } });
        ch.noteAccountState("connected");
        await ch.handleUpdate({ slug: "shop", update: inGroup("g1", "@Bot Fake Shop hi") });
        const c = ch.routeContext({ threadId: gThread, text: "@Bot Fake Shop dev: go", senderId: "u-x" });
        assert.equal(c.message.channel.kind, "bot");
        assert.equal(c.message.threadType, "group", "the kind heard");
        assert.deepEqual(
            { ...c.opts },
            { mentionsMe: true, bareText: "dev: go", botOwner: false, botTarget: "dev", botFollowUp: null },
        );
        assert.equal(ch.routeContext({ threadId: gThread, text: "x" }).opts.botOwner, true, "no sender: the owner");
        assert.equal(ch.routeContext({ threadId: "zb:other:c1", text: "x" }), null, "no such bot");
    });
});
