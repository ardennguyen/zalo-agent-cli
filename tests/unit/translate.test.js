/**
 * src/core/translate.js and src/zalo/translate.js: one cached message, translated by Zalo when somebody asks for it.
 * What goes out is read at the wire (tests/helpers/web-call.js); ids, hosts and keys are throwaway constants.
 */
import { SANDBOX_CONFIG_DIR, SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import { sessionSettings } from "../../src/core/account-limits.js";
import { readConversations } from "../../src/core/local-reads.js";
import { TranslateError, detectLanguage, keptItems, putBack, translateSetting } from "../../src/core/translate.js";
import { callRead } from "../../src/zalo/reads.js";
import { firstUrl, urlRanges } from "../../src/utils/first-url.js";
import { harness, host, response, sent, sessionOk } from "../helpers/web-call.js";

const PERSON = "1000000000000000011";
const GROUP = "2000000000000000022";
const MEMBER = "1000000000000000033";
const SENT_AT = 1700000000000;
const ON = { features: { ai_translation: { enabled: true } } };

let nextId = 7300000000000;
/** Store one message and return its id. */
function store(fields = {}, raw = {}) {
    const msgId = String(++nextId);
    insertMessage({
        msgId,
        threadId: PERSON,
        senderId: PERSON,
        senderName: "",
        text: "Good morning, see you at 9 tomorrow",
        timestamp: SENT_AT,
        type: "text",
        ...fields,
        raw_data: JSON.stringify({ msgType: "webchat", ...raw }),
    });
    return msgId;
}

/** A session whose translations are answered by `answer(body)`; `server` and `signIn` are its two settings answers. */
function session(answer = (body) => ({ reqId: body.reqId, text: "đã dịch" }), { server = ON, signIn } = {}) {
    const h = harness((call) => {
        const got = answer(sent(call));
        return got?.status ? got : sessionOk(got);
    });
    Object.assign(h.api.getContext(), { settings: server, loginInfo: { settings: signIn } });
    return h;
}
const refused = (code, more = {}) => ({ name: "TranslateError", code, ...more });

before(() => {
    assertSandboxed(CONFIG_DIR);
    assert.equal(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    initDb(join(mkdtempSync(join(SANDBOX_HOME, "translate-")), "zalo.sqlite"));
    upsertThread({ threadId: PERSON, type: "dm", name: "A person", lastUpdate: SENT_AT });
    upsertThread({ threadId: GROUP, type: "group", name: "A group", lastUpdate: SENT_AT });
});
after(() => closeDb());

describe("whether translation is on", () => {
    it("is read from both settings answers, whichever names it", () => {
        const setting = (signIn, server) =>
            translateSetting(
                sessionSettings({ getContext: () => ({ loginInfo: { settings: signIn }, settings: server }) }).features,
            ).enabled;
        const other = { features: { v2t: {} } };
        assert.equal(setting(ON, other), true, "only the sign-in answer names it");
        assert.equal(setting(other, ON), true, "only the later answer names it");
        assert.equal(setting(ON, { features: { ai_translation: { enabled: false } } }), false, "the later one wins");
        assert.equal(setting({ features: { ai_translation: { enabled: 0 } } }, undefined), false);
        assert.equal(setting(other, other), null, "neither says");
    });

    it("the pairs are the account's own when it names some, under Zalo's names of the languages", () => {
        assert.deepEqual(translateSetting(undefined).pairs, [
            "en:vi",
            "zh-hans:vi",
            "ko:vi",
            "vi:en",
            "vi:zh-hans",
            "vi:ko",
        ]);
        const named = { ai_translation: { enabled: true, supported_language: ["en:vi", "vi:zh-Hans", "vi:xx", 5] } };
        assert.deepEqual(translateSetting(named).pairs, ["en:vi", "vi:zh-hans"]);
    });

    it("off or not said: nothing is sent", async () => {
        const msgId = store();
        for (const server of [{ features: {} }, { features: { ai_translation: { enabled: false } } }]) {
            const h = session(undefined, { server });
            await assert.rejects(callRead(h.api, "translate", { msgId }), refused("TRANSLATE_NOT_AVAILABLE"));
            assert.equal(h.calls.length, 0);
        }
    });
});

describe("the language of a text", () => {
    const cases = {
        vi: ["Chào buổi sáng, mai gặp nhau", "Anh là ai", "anh oi mai di an com khong", "em den roi"],
        en: ["Hello", "Meeting postponed", "Dinner with Nguyễn at the office", "I love you"],
        ko: ["안녕하세요", "Anna 안녕하세요"],
        "zh-hans": ["明天见，你们来吗", "你好"],
        "zh-hant": ["明天見，你們來嗎"],
        null: ["おはよう", "Привет, как дела", "Bonjour, où êtes-vous", "123"],
    };
    for (const [language, texts] of Object.entries(cases))
        for (const text of texts)
            it(`${text}: ${language}`, () => assert.equal(String(detectLanguage(text)), language));
});

describe("what stays as it is", () => {
    it("mentions, links and emoji are ranges of the text, none inside another", () => {
        const text = "@An xem https://a.example/:) 👍🏽👨‍👩‍👧 nhé /-heart";
        const items = keptItems(text, [
            { start: 0, len: 3, userId: MEMBER },
            { start: 4, len: 3, userId: null },
        ]);
        assert.deepEqual(
            items.map((i) => [i.type, text.slice(i.start, i.start + i.len), i.mentionId]),
            [
                [0, "@An", MEMBER],
                [1, "https://a.example/", undefined],
                [2, "👍🏽👨‍👩‍👧", undefined],
                [2, "/-heart", undefined],
            ],
        );
    });

    it("at most 1,000 go, the emoji left out first", () => {
        const items = keptItems(`${"😀 a ".repeat(1200)}https://a.example/x`);
        assert.equal(items.length, 1000);
        assert.equal(items.at(-1).type, 1, "the link is kept");
    });

    it("they are put back where Zalo says, each mention to its own person", () => {
        const text = "@An @Ba https://a.example/x 😀";
        const items = keptItems(text, [
            { start: 0, len: 3, userId: "11" },
            { start: 4, len: 3, userId: "22" },
        ]);
        const back = putBack(text, items, "E, B and A: L", [
            { start: 12, len: 1, type: 1 },
            { start: 3, len: 1, type: 0, mentionId: "22" },
            { start: 9, len: 1, type: 0, mentionId: 11 },
            { start: 0, len: 1, type: 2 },
        ]);
        assert.equal(back.text, "😀, @Ba and @An: https://a.example/x");
        assert.deepEqual(back.mentions, [
            { start: 4, len: 3, userId: "22" },
            { start: 12, len: 3, userId: "11" },
        ]);
    });

    it("a place outside the translation, or over another, is passed over; a name with no place is found", () => {
        const items = [{ start: 0, len: 3, type: 0, mentionId: "11" }];
        assert.deepEqual(putBack("@An hi", items, "chào @An", [{ start: 7, len: 9, type: 0 }, null, { start: 1 }]), {
            text: "chào @An",
            mentions: [{ start: 5, len: 3, userId: "11" }],
        });
    });

    it("the addresses of a text are found with their places", () => {
        assert.deepEqual(urlRanges("see a.example.com/x, or me@b.com and www.c.vn."), [
            { start: 4, len: 15 },
            { start: 37, len: 8 },
        ]);
        assert.equal(firstUrl("see a.example.com/x, now"), "https://a.example.com/x");
    });
});

describe("translating one message", () => {
    it("sends that message's text, its conversation and the languages, and nothing else", async () => {
        const h = session();
        const msgId = store();
        const out = await callRead(h.api, "translate", { msgId });
        assert.equal(h.calls.length, 1);
        const [c] = h.calls;
        assert.deepEqual(
            [c.origin, c.path, c.method],
            [host("ai_features"), "/api/aifeatures/translate/v1/manual", "POST"],
        );
        const { reqId, ...body } = sent(c);
        assert.match(reqId, /^pcw_\d+$/);
        assert.deepEqual(body, {
            threadId: PERSON,
            type: 0,
            srcLang: "en",
            desLang: "vi",
            msg: { text: "Good morning, see you at 9 tomorrow", metadata: { immutableItems: [] } },
        });
        assert.deepEqual(out, {
            msgId,
            threadId: PERSON,
            from: "en",
            to: "vi",
            detected: true,
            text: "đã dịch",
            mentions: [],
        });
    });

    it("a group's message with a mention: the person's id goes as text and the name comes back", async () => {
        const h = session((body) => ({
            reqId: body.reqId,
            text: "Hello X",
            metadata: { immutableItems: [{ start: 6, len: 1, type: 0, mentionId: MEMBER }] },
        }));
        const text = "Chào @Bình nhé";
        const msgId = store({ threadId: GROUP, text }, { content: text, mentions: [{ pos: 5, len: 5, uid: MEMBER }] });
        const out = await callRead(h.api, "translate", { msgId });
        const body = sent(h.calls[0]);
        assert.deepEqual([body.threadId, body.type, body.srcLang, body.desLang], [GROUP, 1, "vi", "en"]);
        assert.deepEqual(body.msg.metadata.immutableItems, [{ start: 5, len: 5, type: 0, mentionId: MEMBER }]);
        assert.equal(out.text, "Hello @Bình");
        assert.deepEqual(out.mentions, [{ start: 6, len: 5, userId: MEMBER }]);
    });

    it("the caption of a photo is translated; a restored photo's placeholder is not a caption", async () => {
        const h = session();
        const photo = (title) => store({ type: "photo", text: "[photo]" }, { attachments: [{ kind: "photo", title }] });
        await callRead(h.api, "translate", { msgId: photo("Our new office") });
        assert.equal(sent(h.calls[0]).msg.text, "Our new office");
        const empty = store({ type: "photo", text: "[Hình ảnh]" }, { content: "[Hình ảnh]" });
        const path = store({ type: "photo", text: "[photo]" }, { content: "/storage/emulated/0/DCIM/a.jpg" });
        for (const msgId of [empty, path])
            await assert.rejects(callRead(h.api, "translate", { msgId }), refused("TRANSLATE_NOT_POSSIBLE"));
        assert.equal(h.calls.length, 1);
    });

    it("takes the languages the caller names, and refuses a pair Zalo does not offer", async () => {
        const h = session();
        const open = store({ text: "can ta" });
        await callRead(h.api, "translate", { msgId: open, from: "vi", to: "zh" });
        const { srcLang, desLang } = sent(h.calls[0]);
        assert.deepEqual([srcLang, desLang], ["vi", "zh-hans"]);
        for (const args of [{ from: "fr" }, { to: "ja" }, { from: "en", to: "ko" }, { from: "vi", to: "vi" }])
            await assert.rejects(callRead(h.api, "translate", { msgId: open, ...args }), refused("TRANSLATE_LANGUAGE"));
        const kana = store({ text: "おはよう" });
        await assert.rejects(callRead(h.api, "translate", { msgId: kana }), refused("TRANSLATE_LANGUAGE_UNKNOWN"));
        assert.equal(h.calls.length, 1, "a refusal sends nothing");
    });

    it("refuses what may not or cannot be translated, before anything is sent", async () => {
        const h = session();
        const no = {
            "not cached": ["7399999999999", "TRANSLATE_NOT_CACHED"],
            recalled: [store({ type: "deleted", text: "[deleted]" })],
            "past its auto-delete time": [store({}, { ttl: 1000 })],
            "encrypted, without its text": [store({ text: "" }, { undecryptable: true })],
            "encrypted, read here": [store({}, { msgType: "chat.e2ee.text" })],
            "a Zalo Bot's": [store({ threadId: "zb:shop:77" })],
            "a sticker": [store({ type: "sticker", text: "[sticker]" })],
            "a call": [store({ type: "link" }, { attachments: [{ action: "recommened.calltime", title: "Call" }] })],
            "a picture of an album": [
                store({ type: "photo" }, { content: "Our new office", album: { id: "a1", index: 0, count: 2 } }),
            ],
            "only a link and an emoji": [store({ text: "https://a.example/hello 😀 0900" })],
        };
        for (const [what, [msgId, code = "TRANSLATE_NOT_POSSIBLE"]] of Object.entries(no))
            await assert.rejects(callRead(h.api, "translate", { msgId, from: "en" }), refused(code), what);
        assert.equal(h.calls.length, 0);
        await assert.rejects(callRead(h.api, "translate", {}), /needs "msgId"/);
    });

    it("each refusal of Zalo's has its own code, and says whether asking again can help", async () => {
        const msgId = store();
        const cases = [
            [118, "TRANSLATE_TOO_LONG", false],
            [-69, "TRANSLATE_RATE_LIMITED", true],
            [834, "TRANSLATE_LANGUAGE", false],
            [835, "TRANSLATE_ZCLOUD_NEEDED", false],
            [114, "TRANSLATE_INVALID_REQUEST", false],
            [121, "TRANSLATE_SERVER_ERROR", true],
        ];
        for (const [error_code, code, canRetry] of cases) {
            const h = session(() => response({ error_code, error_message: "no", data: null }));
            const want = refused(code, { canRetry, zaloCode: error_code });
            await assert.rejects(callRead(h.api, "translate", { msgId }), want, String(error_code));
            assert.equal(h.calls.length, 1, "never asked twice");
        }
        const down = session(() => response({}, 502));
        await assert.rejects(callRead(down.api, "translate", { msgId }), refused("TRANSLATE_NO_ANSWER"));
        const other = session(() => ({ reqId: "pcw_1", text: "someone else's" }));
        await assert.rejects(callRead(other.api, "translate", { msgId }), refused("TRANSLATE_NO_ANSWER"));
        const signedOut = session(() => response({ error_code: 102, error_message: "timeout", data: null }));
        await assert.rejects(callRead(signedOut.api, "translate", { msgId }), (e) => {
            assert.equal(e instanceof TranslateError, false, "a lost session is not a translation's error");
            return e.code === 102;
        });
    });

    it("is about the message's conversation, for the checks of hidden chats and of who may read it", () => {
        const msgId = store({ threadId: GROUP });
        assert.deepEqual(readConversations("translate", { msgId }), [GROUP]);
        assert.deepEqual(readConversations("last-seen", { msgId, oneone: [PERSON] }), [PERSON]);
    });
});
