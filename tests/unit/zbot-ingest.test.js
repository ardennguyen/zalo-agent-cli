/**
 * src/core/zbot/ingest.js: every Zalo Bot event (as Zalo's Bot API docs give the update body) becomes the engine's
 * message with a `channel` block, a `zb:<bot>:<chat>` thread id and a `zb:<bot>:<message>` id, and the store's row with
 * its attachment in the shape the one media downloader reads. Ids here are invented.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    BOT_EVENTS,
    botMsgId,
    botSentRow,
    botThreadId,
    createSeenIds,
    isBotId,
    normalizeBotUpdate,
    parseBotThreadId,
    withoutBotMention,
} from "../../src/core/zbot/ingest.js";
import { threadFolder } from "../../src/core/sync-v2/media.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const CHAT = "fakechat0001";
const FROM = "fakeuser0001";
const update = (event, fields = {}, msg = {}) => ({
    event_name: event,
    message: {
        message_id: "fakemsg0001",
        date: 1767225600000,
        from: { id: FROM, display_name: "Khach Hang", is_bot: false },
        chat: { id: CHAT, chat_type: "PRIVATE" },
        ...fields,
        ...msg,
    },
});
const norm = (u) => normalizeBotUpdate({ bot: "shop", botId: "fakebot0001", update: u, now: 1 });

describe("bot ids", () => {
    it("thread and message ids are zb:<bot>:<id>, parsed back, and never digits only", () => {
        assert.equal(botThreadId("shop", CHAT), `zb:shop:${CHAT}`);
        assert.equal(botMsgId("shop", "m1"), "zb:shop:m1");
        assert.deepEqual(parseBotThreadId(`zb:shop:${CHAT}`), { bot: "shop", chatId: CHAT });
        for (const bad of ["123456", "zb:", "zb:shop", "zb::x", "zb:Shop:x", "zb:shop:a/b", "zb:shop:", null, 5])
            assert.equal(parseBotThreadId(bad), null, String(bad));
        assert.equal(isBotId("zb:shop:1"), true);
        assert.equal(isBotId("1234567890"), false);
    });

    it("a bot conversation's media folder is its thread id, with the file-system-unsafe colon encoded", () => {
        assert.equal(threadFolder("1234567890"), "1234567890");
        assert.equal(threadFolder("zb:shop:fake_chat-1"), "zb%3Ashop%3Afake_chat-1");
        assert.notEqual(threadFolder("zb:a_b:c"), threadFolder("zb:a:b_c"));
    });
});

describe("normalizeBotUpdate: every event Zalo documents", () => {
    it("covers exactly Zalo's seven events", () => {
        assert.deepEqual(Object.keys(BOT_EVENTS).sort(), [
            "message.file.received",
            "message.image.received",
            "message.link.received",
            "message.sticker.received",
            "message.text.received",
            "message.unsupported.received",
            "message.voice.received",
        ]);
    });

    it("text: the message, its channel block and the store's row", () => {
        const n = norm(update("message.text.received", { text: "Xin chào", message_type: "CHAT_TEXT" }));
        assert.deepEqual(n.message, {
            msgId: "zb:shop:fakemsg0001",
            cliMsgId: null,
            threadId: `zb:shop:${CHAT}`,
            threadType: "dm",
            senderId: FROM,
            senderName: "Khach Hang",
            senderZaloName: "Khach Hang",
            senderAlias: null,
            text: "Xin chào",
            timestamp: 1767225600000,
            type: "text",
            attachment: null,
            replyTo: null,
            channel: { kind: "bot", bot: "shop", botId: "fakebot0001", event: "message.text.received" },
        });
        assert.equal(n.row.msgId, "zb:shop:fakemsg0001");
        assert.equal(n.row.threadId, `zb:shop:${CHAT}`);
        assert.equal(n.row.has_attachment, 0);
        assert.equal(n.row.raw_data.update.message.text, "Xin chào", "the row keeps Zalo's message: the only copy");
        assert.equal(n.row.raw_data.channel.chatId, CHAT, "the row keeps Zalo's chat id");
        assert.deepEqual(n.thread, { threadId: `zb:shop:${CHAT}`, type: "dm", name: "Khach Hang" });
    });

    it("image: a photo with its caption, kept for the downloader", () => {
        const n = norm(
            update("message.image.received", { photo_url: "https://cdn.example.com/p.jpg", caption: "ảnh" }),
        );
        assert.equal(n.message.type, "photo");
        assert.equal(n.message.text, "ảnh");
        assert.deepEqual(n.message.attachment, {
            type: "photo",
            url: "https://cdn.example.com/p.jpg",
            description: null,
        });
        assert.deepEqual(n.row.raw_data.attachments, [{ kind: "photo", url: "https://cdn.example.com/p.jpg" }]);
        assert.equal(n.row.has_attachment, 1);
    });

    it("sticker: its id kept to answer with, its picture not downloaded", () => {
        const n = norm(
            update("message.sticker.received", { sticker: "stk01", sticker_url: "https://s.example.com/a" }),
        );
        assert.equal(n.message.type, "sticker");
        assert.equal(n.message.sticker, "stk01");
        assert.equal(n.row.has_attachment, 0);
    });

    it("voice: downloaded", () => {
        const n = norm(update("message.voice.received", { voice_url: "https://cdn.example.com/v.aac" }));
        assert.equal(n.message.type, "voice");
        assert.equal(n.row.has_attachment, 1);
        assert.equal(n.row.raw_data.attachments[0].kind, "voice");
    });

    it("file: its name and size, downloaded at once (Zalo's file URL may not stay valid)", () => {
        const n = norm(
            update("message.file.received", {
                file_url: "https://cdn.example.com/f.pdf",
                file_name: "bao-gia.pdf",
                file_size: 2048,
            }),
        );
        assert.equal(n.message.type, "file");
        assert.equal(n.message.text, "bao-gia.pdf");
        assert.deepEqual(n.row.raw_data.attachments, [
            { kind: "file", url: "https://cdn.example.com/f.pdf", fileName: "bao-gia.pdf", size: 2048 },
        ]);
        assert.equal(n.row.has_attachment, 1);
    });

    it("link: the URL and title as text", () => {
        const n = norm(
            update("message.link.received", {
                link_url: "https://shop.example.com/x",
                title: "Sản phẩm",
                thumbnail_url: "https://cdn.example.com/t.jpg",
            }),
        );
        assert.equal(n.message.type, "link");
        assert.equal(n.message.text, "https://shop.example.com/x\nSản phẩm");
        assert.equal(n.row.has_attachment, 0);
    });

    it("link: the words typed with it come first (a group's @Bot mention and call are there), then URL and title", () => {
        const n = norm(
            update("message.link.received", {
                link_url: "https://shop.example.com/x",
                title: "Sản phẩm",
                caption: "@Bot Shop #dev is this page right?",
            }),
        );
        assert.equal(n.message.text, "@Bot Shop #dev is this page right?\nhttps://shop.example.com/x\nSản phẩm");
        assert.equal(n.row.text, n.message.text, "the stored row keeps the words too");
        const bare = norm(update("message.link.received", { link_url: "https://shop.example.com/x", caption: "" }));
        assert.equal(bare.message.text, "https://shop.example.com/x", "an empty caption adds nothing");
    });

    it("unsupported (a protected sender): no content, marked so nobody answers it as text", () => {
        const n = norm(update("message.unsupported.received"));
        assert.equal(n.message.type, "unsupported");
        assert.equal(n.message.unsupported, true);
        assert.equal(n.message.text, "");
    });

    it("a group message (Beta) is a group thread; a missing date takes the clock", () => {
        const n = norm(
            update("message.text.received", { text: "@Bot hi" }, { chat: { id: "g1", chat_type: "GROUP" } }),
        );
        assert.equal(n.message.threadType, "group");
        assert.equal(n.thread.name, null, "a group's name is not its sender's");
        const d = norm(update("message.text.received", { text: "x" }, { date: undefined }));
        assert.equal(d.message.timestamp, 1);
    });

    it("skips what is not a usable update, saying why", () => {
        assert.match(norm(null).skip, /not an update/);
        assert.match(norm({ event_name: "message.other.received", message: {} }).skip, /unknown event/);
        assert.match(norm({ event_name: "message.text.received" }).skip, /no message/);
        assert.match(norm(update("message.text.received", {}, { message_id: "" })).skip, /message_id/);
        assert.match(norm(update("message.text.received", {}, { chat: { id: "a:b" } })).skip, /chat\.id/);
        const own = normalizeBotUpdate({
            bot: "shop",
            botId: FROM,
            update: update("message.text.received", {}, { from: { id: FROM, is_bot: true } }),
        });
        assert.match(own.skip, /own/);
    });
});

describe("sent rows and dedupe", () => {
    it("a sent message's row names the bot as sender and the agent that sent it", () => {
        const row = botSentRow({
            bot: "shop",
            botId: "fakebot0001",
            chatId: CHAT,
            messageId: "out1",
            type: "text",
            text: "Chào bạn",
            timestamp: 5,
            sentBy: { agent: "ai", name: "AI" },
        });
        assert.equal(row.msgId, "zb:shop:out1");
        assert.equal(row.threadId, `zb:shop:${CHAT}`);
        assert.equal(row.senderId, "fakebot0001");
        assert.deepEqual(row.raw_data.sentBy, { agent: "ai", name: "AI" });
        assert.equal(row.raw_data.sent, true);
    });

    it("createSeenIds remembers ids up to its size, the oldest forgotten first", () => {
        const s = createSeenIds(2);
        s.add("a");
        s.add("b");
        assert.equal(s.seen("a"), true);
        s.add("c");
        assert.equal(s.seen("a"), false);
        assert.equal(s.seen("c"), true);
        assert.equal(s.size(), 2);
    });
});

describe("withoutBotMention: a group message read without its leading mention of the bot", () => {
    it("the name set, exactly (case aside), with or without its 'Bot ' start", () => {
        assert.equal(withoutBotMention("@Bot Shop @dev fix it", "Bot Shop"), "@dev fix it");
        assert.equal(withoutBotMention("@bot shop dev: fix it", "Bot Shop"), "dev: fix it");
        assert.equal(withoutBotMention("@Bot Shop, #dev please", "Shop"), "#dev please", "name typed without Bot");
        assert.equal(withoutBotMention("@Bot Shop Online hi", "Bot Shop Online"), "hi");
        assert.equal(withoutBotMention("@Bot Shop", "Bot Shop"), "", "the mention alone");
    });

    it("no name known (or another one): @Bot and at most four words, ending before a call", () => {
        assert.equal(withoutBotMention("@Bot Arden AI @dev fix", null), "@dev fix");
        assert.equal(withoutBotMention("@Bot Arden AI #dev ping", null), "#dev ping");
        assert.equal(withoutBotMention("@Bot Arden AI dev: fix", null), "dev: fix");
        assert.equal(withoutBotMention("@Bot Shop, dev please", null), "dev please", "a comma ends the name");
        assert.equal(withoutBotMention("@Bot One Two Three Four five six", null), "five six", "four words at most");
        assert.equal(withoutBotMention("@Bot Arden AI @dev fix", "Bot Other"), "@dev fix", "a name set but not used");
    });

    it("no leading mention: null (the text is read as it is)", () => {
        assert.equal(withoutBotMention("hello @Bot Shop", "Bot Shop"), null);
        assert.equal(withoutBotMention("@dev fix it", null), null, "a call, not a bot mention");
        assert.equal(withoutBotMention("", null), null);
        assert.equal(withoutBotMention(null, "Bot Shop"), null);
    });
});
