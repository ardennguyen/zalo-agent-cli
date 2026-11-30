/**
 * src/core/zbot/api.js against a local fake of Zalo's Bot API (tests/helpers/fake-bot-api.js): every method's path,
 * HTTP method and fields as Zalo's Bot API docs give them, the multipart rule (only sendPhoto, sendVoice and sendFile
 * upload; a URL goes as a plain field), the local checks before a call, the error codes (401, 422, 423, 429, 503, …)
 * and 408 as "no update". Nothing reaches Zalo.
 *
 * The fake repeats the token in its error descriptions: every error here is checked to hold no token.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    BOT_API_BASE,
    BOT_ERRORS,
    BotApiError,
    MAX_POLL_TIMEOUT,
    MULTIPART_METHODS,
    botApiBase,
    botTextLength,
    checkBotToken,
    checkWebhookUrl,
    createBotClient,
    mediaSource,
    newWebhookSecret,
    redactBotToken,
} from "../../src/core/zbot/api.js";
import { FAKE_BOT_TOKEN, FAKE_CHAT_ID, startFakeBotApi } from "../helpers/fake-bot-api.js";
import { freePort } from "../helpers/free-port.js";

const FILES = join(SANDBOX_HOME, "zbot-files");
const file = (name, bytes = 64) => {
    const p = join(FILES, name);
    writeFileSync(p, Buffer.alloc(bytes, 7));
    return p;
};
/** A sparse file of `mb` MB (no real bytes written). */
const big = (name, mb) => {
    const p = join(FILES, name);
    writeFileSync(p, "");
    truncateSync(p, Math.ceil(mb * 1024 * 1024));
    return p;
};

/** Run `fn`, expect a BotApiError, and check it holds no token. */
async function botError(fn, token = FAKE_BOT_TOKEN) {
    try {
        await fn();
    } catch (e) {
        assert.ok(e instanceof BotApiError, `a BotApiError, got ${e?.name}: ${e?.message}`);
        for (const text of [e.message, String(e), JSON.stringify(e), e.stack ?? ""]) {
            assert.equal(text.includes(token), false, `the token leaked: ${text}`);
            assert.equal(text.includes(token.split(":")[1]), false, `the token's secret part leaked: ${text}`);
        }
        return e;
    }
    assert.fail("expected a BotApiError");
}

let fake;
let bot;

before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    mkdirSync(FILES, { recursive: true });
    fake = await startFakeBotApi();
    bot = createBotClient({ token: FAKE_BOT_TOKEN, base: fake.base });
});
after(() => fake.close());
beforeEach(() => fake.reset());

const last = () => fake.requests.at(-1);

describe("Bot API client: every method", () => {
    it("calls /bot<token>/<method> with POST and JSON fields, and returns `result`", async () => {
        const me = await bot.getMe();
        assert.equal(me.account_name, "Bot Fake Shop");
        assert.equal(last().method, "getMe");
        assert.equal(last().token, FAKE_BOT_TOKEN);
        assert.equal(last().httpMethod, "POST");
        assert.match(last().contentType, /^application\/json/);
    });

    it("sendMessage: chat_id, text, parse_mode, text_styles", async () => {
        const styles = [{ start: 0, len: 5, st: ["b"] }];
        const r = await bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "Hello there", parseMode: "markdown" });
        assert.match(r.message_id, /^fakemsg/);
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, text: "Hello there", parse_mode: "markdown" });
        await bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "Hello", textStyles: styles });
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, text: "Hello", text_styles: styles });
    });

    it("sendSticker and sendChatAction", async () => {
        await bot.sendSticker({ chatId: FAKE_CHAT_ID, sticker: "fakesticker01" });
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, sticker: "fakesticker01" });
        assert.equal(await bot.sendChatAction({ chatId: FAKE_CHAT_ID }), true);
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, action: "typing" });
    });

    it("webhook: setWebhook (url, secret_token), getWebhookInfo, testWebhook, deleteWebhook", async () => {
        const secret = newWebhookSecret();
        assert.equal(secret.length, 48);
        const set = await bot.setWebhook({ url: "https://hooks.example.com/zbot", secretToken: secret });
        assert.equal(set.verification.outcome, "webhook.ok");
        assert.deepEqual(last().fields, { url: "https://hooks.example.com/zbot", secret_token: secret });
        assert.equal((await bot.getWebhookInfo()).url, "https://hooks.example.com/zbot");
        assert.equal((await bot.testWebhook()).outcome, "webhook.ok");
        assert.deepEqual(await bot.deleteWebhook(), { url: "", removed: true });
        assert.equal((await bot.getWebhookInfo()).url, null, "an empty URL is no webhook");
        assert.deepEqual(
            fake.requests.map((r) => r.method),
            ["setWebhook", "getWebhookInfo", "testWebhook", "deleteWebhook", "getWebhookInfo"],
        );
    });

    it("getUpdates: timeout as a string field; one event becomes a list; none (null or 408) is an empty list", async () => {
        const update = {
            event_name: "message.text.received",
            message: { message_id: "fakemsgin01", chat: { id: FAKE_CHAT_ID, chat_type: "PRIVATE" }, text: "Hi" },
        };
        fake.queueUpdate(update);
        assert.deepEqual(await bot.getUpdates({ timeout: 5 }), [update]);
        assert.deepEqual(last().fields, { timeout: "5" });
        assert.deepEqual(await bot.getUpdates({ timeout: 1 }), []);
        fake.reply("getUpdates", { errorCode: 408, status: 200, description: "Request timeout" });
        assert.deepEqual(await bot.getUpdates(), []);
        assert.deepEqual(last().fields, { timeout: "30" }, "Zalo's default of 30 s is sent when none is given");
    });

    it("getUpdates: the gateway's 504 or 502 at the end of a long wait is no update, not an error", async () => {
        fake.reply("getUpdates", { status: 504, raw: "<html>504 Gateway Time-out</html>" });
        assert.deepEqual(await bot.getUpdates({ timeout: 50 }), []);
        fake.reply("getUpdates", { status: 502, raw: "<html>502 Bad Gateway</html>" });
        assert.deepEqual(await bot.getUpdates({ timeout: 50 }), []);
        fake.reply("getUpdates", { errorCode: 504, description: "Gateway Timeout" });
        assert.deepEqual(await bot.getUpdates({ timeout: 50 }), []);
        assert.equal(fake.requests.length, 3);
        // Another 5xx is still a failure (the worker backs off on it).
        fake.reply("getUpdates", { status: 500, raw: "oops" });
        const e = await botError(() => bot.getUpdates({ timeout: 50 }));
        assert.equal(e.status, 500);
    });

    it("no webhook set: getWebhookInfo's 404 is {url: null}, deleteWebhook's 400 is removed: false", async () => {
        fake.reply("getWebhookInfo", { errorCode: 404, description: "Not Found" });
        assert.deepEqual(await bot.getWebhookInfo(), { url: null, updated_at: null });
        fake.reply("deleteWebhook", { errorCode: 400, description: "Bad Request" });
        assert.deepEqual(await bot.deleteWebhook(), { url: null, removed: false });
        // Other failures stay failures.
        fake.reply("getWebhookInfo", { errorCode: 401, description: "Unauthorized" });
        assert.equal((await botError(() => bot.getWebhookInfo())).code, 401);
        fake.reply("deleteWebhook", { errorCode: 503, description: "Maintenance" });
        assert.equal((await botError(() => bot.deleteWebhook())).code, 503);
    });
});

describe("Bot API client: multipart only for sendPhoto, sendVoice, sendFile", () => {
    it("the multipart set is exactly the three upload methods", () => {
        assert.deepEqual([...MULTIPART_METHODS].sort(), ["sendFile", "sendPhoto", "sendVoice"]);
    });

    it("sendPhoto: a file uploads in field `photo`; a URL goes as JSON field `photo`", async () => {
        await bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: file("pic.png", 100), caption: "Look" });
        assert.match(last().contentType, /^multipart\/form-data/);
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, caption: "Look" });
        assert.deepEqual(last().files.photo, { name: "pic.png", type: "image/png", size: 100 });
        await bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.jpg" });
        assert.match(last().contentType, /^application\/json/);
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.jpg" });
    });

    it("sendVoice: a file in field `voice`; a URL as `voice_url`; AAC only", async () => {
        await bot.sendVoice({ chatId: FAKE_CHAT_ID, voice: file("note.aac", 50) });
        assert.equal(last().files.voice.name, "note.aac");
        await bot.sendVoice({ chatId: FAKE_CHAT_ID, voice: "https://cdn.example.com/note.aac" });
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, voice_url: "https://cdn.example.com/note.aac" });
        const n = fake.requests.length;
        await botError(() => bot.sendVoice({ chatId: FAKE_CHAT_ID, voice: file("note.mp3") }));
        await botError(() => bot.sendVoice({ chatId: FAKE_CHAT_ID, voice: "https://cdn.example.com/note.mp3" }));
        assert.equal(fake.requests.length, n, "refused before any call");
    });

    it("sendFile: a file in field `file` with file_name; a URL as `file_url`; --name must match the extension", async () => {
        await bot.sendFile({ chatId: FAKE_CHAT_ID, file: file("report.pdf"), caption: "Monthly" });
        assert.deepEqual(last().fields, { chat_id: FAKE_CHAT_ID, file_name: "report.pdf", caption: "Monthly" });
        assert.equal(last().files.file.name, "report.pdf");
        await bot.sendFile({ chatId: FAKE_CHAT_ID, file: "https://cdn.example.com/x/data.csv", fileName: "data.csv" });
        assert.deepEqual(last().fields, {
            chat_id: FAKE_CHAT_ID,
            file_url: "https://cdn.example.com/x/data.csv",
            file_name: "data.csv",
        });
        const n = fake.requests.length;
        await botError(() => bot.sendFile({ chatId: FAKE_CHAT_ID, file: file("tool.exe") }));
        await botError(() => bot.sendFile({ chatId: FAKE_CHAT_ID, file: file("a.pdf"), fileName: "a.exe" }));
        await botError(() =>
            bot.sendFile({ chatId: FAKE_CHAT_ID, file: file("b.pdf"), fileName: `${"n".repeat(252)}.pdf` }),
        );
        assert.equal(fake.requests.length, n, "refused before any call");
    });

    it("size limits per method are checked before the upload", async () => {
        const n = fake.requests.length;
        const tooBigPhoto = await botError(() => bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: big("huge.jpg", 10.5) }));
        assert.match(tooBigPhoto.message, /at most 10 MB/);
        await botError(() => bot.sendVoice({ chatId: FAKE_CHAT_ID, voice: big("huge.aac", 16.5) }));
        await botError(() => bot.sendFile({ chatId: FAKE_CHAT_ID, file: big("huge.zip", 50.5) }));
        assert.equal(fake.requests.length, n);
        await bot.sendFile({ chatId: FAKE_CHAT_ID, file: big("fits.zip", 1) });
        assert.equal(last().files.file.size, 1024 * 1024);
    });

    it("a non-upload method never sends multipart, and the fake (like Zalo) refuses it", async () => {
        const res = await globalThis.fetch(`${fake.base}/bot${FAKE_BOT_TOKEN}/sendMessage`, {
            method: "POST",
            body: new globalThis.FormData(),
        });
        assert.equal(res.status, 400);
        for (const r of fake.requests.slice(0, -1)) assert.equal(r.contentType.startsWith("multipart"), false);
    });

    it("refuses an http URL, a missing file and an empty one", async () => {
        await botError(() => bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: "http://cdn.example.com/a.jpg" }));
        await botError(() => bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: join(FILES, "missing.png") }));
        await botError(() => bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: file("empty.png", 0) }));
        assert.throws(() => mediaSource("sendMessage", "x"), BotApiError);
    });
});

describe("Bot API client: local checks", () => {
    it("text is 1-2000 characters, captions at most 2000, parse mode markdown or html", async () => {
        const n = fake.requests.length;
        await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "" }));
        await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "x".repeat(2001) }));
        await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "hi", parseMode: "bbcode" }));
        await botError(() =>
            bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.jpg", caption: "c".repeat(2001) }),
        );
        await botError(() => bot.sendMessage({ chatId: "", text: "hi" }));
        assert.equal(fake.requests.length, n);
    });

    it("text and captions are counted as Zalo does, in UTF-16 code units: an emoji is 2", async () => {
        // 1990 code points with 10 emoji = 2000 units: accepted. One more unit: refused before any call.
        const fits = `${"a".repeat(1980)}${"😀".repeat(10)}`;
        assert.equal(Array.from(fits).length, 1990);
        assert.equal(botTextLength(fits), 2000);
        await bot.sendMessage({ chatId: FAKE_CHAT_ID, text: fits });
        assert.equal(last().fields.text, fits);
        const n = fake.requests.length;
        const over = await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: `${fits}b` }));
        assert.match(over.message, /2001 given/);
        // 2000 code points, 10 of them emoji (2010 units): what Zalo refused with a 400 is refused here.
        const zaloRefused = `${"a".repeat(1990)}${"😀".repeat(10)}`;
        assert.equal(Array.from(zaloRefused).length, 2000);
        await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: zaloRefused }));
        await botError(() =>
            bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.jpg", caption: zaloRefused }),
        );
        assert.equal(fake.requests.length, n, "refused before any call");
        await bot.sendPhoto({ chatId: FAKE_CHAT_ID, photo: "https://cdn.example.com/a.jpg", caption: fits });
        assert.equal(last().fields.caption, fits);
    });

    it("a webhook must be public https; the secret is 8-256 characters", async () => {
        for (const url of [
            "http://hooks.example.com/x",
            "https://localhost/x",
            "https://127.0.0.1/x",
            "https://10.1.2.3/x",
            "https://192.168.1.2/x",
            "https://172.20.0.1/x",
        ]) {
            assert.throws(() => checkWebhookUrl(url), BotApiError, url);
        }
        await botError(() => bot.setWebhook({ url: "https://hooks.example.com/x", secretToken: "short" }));
        await botError(() => bot.setWebhook({ url: "https://hooks.example.com/x", secretToken: "s".repeat(257) }));
        assert.equal(fake.requests.length, 0);
    });

    it("getUpdates timeout is 1-50 seconds; sendChatAction takes typing or upload_photo", async () => {
        await botError(() => bot.getUpdates({ timeout: 0 }));
        await botError(() => bot.getUpdates({ timeout: "abc" }));
        const long = await botError(() => bot.getUpdates({ timeout: MAX_POLL_TIMEOUT + 1 }));
        assert.match(long.message, /1 to 50 seconds/);
        await botError(() => bot.getUpdates({ timeout: 120 }));
        await botError(() => bot.sendChatAction({ chatId: FAKE_CHAT_ID, action: "dancing" }));
        assert.equal(fake.requests.length, 0);
    });

    it("a token with a path or query character is refused before it reaches a URL", () => {
        for (const t of ["", "   ", "123/456:abc", "123:abc?x=1", "123:abc#x", "12 3:abc", "1:%2F"]) {
            assert.throws(() => checkBotToken(t), BotApiError, JSON.stringify(t));
        }
        assert.equal(checkBotToken(`  ${FAKE_BOT_TOKEN}\n`), FAKE_BOT_TOKEN);
    });

    it("the base is Zalo's host unless ZALO_BOT_API_BASE names https, or http on loopback", () => {
        assert.equal(botApiBase({}), BOT_API_BASE);
        assert.equal(BOT_API_BASE, "https://bot-api.zaloplatforms.com");
        assert.equal(botApiBase({ ZALO_BOT_API_BASE: "http://127.0.0.1:9/" }), "http://127.0.0.1:9");
        assert.equal(botApiBase({ ZALO_BOT_API_BASE: "https://proxy.example.com" }), "https://proxy.example.com");
        assert.throws(() => botApiBase({ ZALO_BOT_API_BASE: "http://proxy.example.com" }), BotApiError);
    });
});

describe("Bot API client: error codes", () => {
    const cases = [
        [401, "token_invalid", /bot login/],
        [422, "not_allowed", /may not message this chat_id/],
        [423, "content_refused", /forbidden words/],
        [429, "quota_exceeded", /monthly message quota/],
        [503, "maintenance", /maintenance/],
        [403, "server_error", /try again later/],
        [410, "invalid_chat", /invalid chat_id/],
    ];
    for (const [code, kind, text] of cases) {
        it(`${code} → ${kind}, with Zalo's description and no token`, async () => {
            fake.reply("sendMessage", { errorCode: code, description: "refused for bot{token} ({token})" });
            const e = await botError(() => bot.sendMessage({ chatId: FAKE_CHAT_ID, text: "hi" }));
            assert.equal(e.code, code);
            assert.equal(e.kind, kind);
            assert.equal(e.retryable, BOT_ERRORS[code][2]);
            assert.equal(e.method, "sendMessage");
            assert.match(e.message, text);
            assert.match(e.message, /Zalo: refused for bot<redacted>/);
        });
    }

    it("an envelope error with HTTP 200 is still an error (ok: false decides)", async () => {
        fake.reply("sendSticker", { errorCode: 425, status: 200, description: "bad sticker" });
        const e = await botError(() => bot.sendSticker({ chatId: FAKE_CHAT_ID, sticker: "nope" }));
        assert.equal(e.code, 425);
        assert.equal(e.kind, "invalid_sticker");
    });

    it("a wrong token gets 401 from the fake, and the message names `bot login`, not the token", async () => {
        const other = createBotClient({ token: "1000009:fakeUnknownToken_999", base: fake.base });
        const e = await botError(() => other.getMe(), "1000009:fakeUnknownToken_999");
        assert.equal(e.code, 401);
        assert.equal(e.kind, "token_invalid");
    });

    it("a non-JSON reply and an unknown code", async () => {
        fake.reply("getMe", { raw: "<html>gateway error</html>", status: 502 });
        const e = await botError(() => bot.getMe());
        assert.equal(e.kind, "bad_reply");
        assert.equal(e.retryable, true);
        fake.reply("getMe", { errorCode: 499, description: "something new" });
        const u = await botError(() => bot.getMe());
        assert.equal(u.code, 499);
        assert.match(u.message, /something new/);
    });

    it("no answer (a closed port, a timeout) is a retryable network error without the URL", async () => {
        const port = await freePort();
        const dead = createBotClient({ token: FAKE_BOT_TOKEN, base: `http://127.0.0.1:${port}` });
        const e = await botError(() => dead.getMe());
        assert.equal(e.kind, "network");
        assert.equal(e.retryable, true);
        assert.doesNotMatch(e.message, /127\.0\.0\.1|\/bot/);
        fake.reply("getMe", { delayMs: 500, result: {} });
        const slow = createBotClient({ token: FAKE_BOT_TOKEN, base: fake.base, timeoutMs: 50 });
        const t = await botError(() => slow.getMe());
        assert.match(t.message, /timed out/);
    });
});

describe("redactBotToken", () => {
    it("removes a /bot<token> path, the token itself (plain or URL-encoded) and token-shaped text", () => {
        const t = FAKE_BOT_TOKEN;
        const out = redactBotToken(
            `GET https://bot-api.example/bot${t}/getMe failed; token=${t}; enc=${encodeURIComponent(t)}; ` +
                "other 987654:SomethingTokenLike_x",
            t,
        );
        assert.equal(out.includes(t), false);
        assert.equal(out.includes(encodeURIComponent(t)), false);
        assert.equal(out.includes("SomethingTokenLike"), false);
        assert.match(out, /\/bot<redacted>\/getMe/);
        assert.equal(redactBotToken("at 12:30 we met"), "at 12:30 we met", "a clock time is not a token");
    });
});
