/**
 * Quoting a picture, as Zalo does it: an empty `qmsg`, the picture's client type and the picture as `qmsgAttach`; the
 * shapes below are the ones a live event and a restore store.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildQuote } from "../../src/utils/quote.js";
import { QUOTE_TYPE } from "../../src/zalo/api/messages.js";

const HREF = "https://photo.example/full.jpg";
const THUMB = "https://photo.example/thumb.jpg";
const HD = "https://photo.example/hd.jpg";
const PARAMS = { width: 1140, height: 2616, hd: HD };

const row = (raw, over = {}) => ({
    msgId: "7000000000001",
    threadId: "3000000000000000001",
    senderId: "6000000000000000001",
    type: "photo",
    text: "[Hình ảnh]",
    timestamp: 1790000000500,
    raw_data: JSON.stringify({ cliMsgId: 1790000000400, ...raw }),
    ...over,
});
const attachments = [{ kind: "photo", url: HREF, thumbUrl: THUMB, hdUrl: HD, title: "mẫu mới", params: PARAMS }];
const live = {
    msgType: "chat.photo",
    content: {
        title: "mẫu mới",
        description: "",
        href: HREF,
        thumb: THUMB,
        childnumber: 0,
        action: "",
        params: JSON.stringify(PARAMS),
        type: "",
    },
    attachments,
    property: { color: -1, type: 0 },
};
const restored = { msgType: 3, content: "[Hình ảnh] mẫu mới", attachments };

describe("buildQuote for a picture", () => {
    for (const [name, raw] of [
        ["live", live],
        ["restored", restored],
    ]) {
        it(`quotes a ${name} photo with its picture, not the placeholder text`, () => {
            const { quote, error } = buildQuote(row(raw));
            assert.equal(error, undefined);
            assert.equal(quote.content, "");
            assert.equal(QUOTE_TYPE[quote.msgType], 32);
            assert.deepEqual(quote.attach, {
                title: "mẫu mới",
                description: "",
                childnumber: 0,
                action: "",
                params: JSON.stringify(PARAMS),
                type: "",
                href: HD,
                thumb: THUMB,
                thumbUrl: THUMB,
                oriUrl: HD,
                normalUrl: HREF,
                hdUrl: HD,
                ...(name === "live" && { properties: { color: -1, type: 0 }, msgBubbleLayoutType: 0 }),
            });
        });
    }

    it("names no HD copy when the photo has none", () => {
        const content = { ...live.content, params: "" };
        const { attach } = buildQuote(row({ ...live, content, attachments: [{ kind: "photo", url: HREF }] })).quote;
        const sent = JSON.parse(JSON.stringify(attach));
        assert.equal("hdUrl" in sent, false);
        assert.equal(sent.href, HREF);
        assert.equal(sent.oriUrl, HREF);
    });

    it("quotes a JPEG XL photo by its JPEG copy, in the params too", () => {
        const jxl = (n) => `https://photo.example/jxl/a/${n}.jxl?jxlstatus=1`;
        const jpg = (n) => `https://photo.example/jpg/a/${n}.jpg`;
        const kept = { kind: "photo", url: jxl(1), thumbUrl: jxl(2), hdUrl: jxl(3), params: { width: 9, hd: jxl(3) } };
        const { attach } = buildQuote(row({ msgType: 4, content: "[Hình ảnh]", attachments: [kept] })).quote;
        assert.equal(attach.normalUrl, jpg(1));
        assert.equal(attach.thumbUrl, jpg(2));
        assert.equal(attach.href, jpg(3));
        assert.deepEqual(JSON.parse(attach.params), { width: 9, hd: jpg(3) });
    });

    it("sends a gif and a doodle as their own kinds", () => {
        assert.equal(QUOTE_TYPE[buildQuote(row(live, { type: "gif" })).quote.msgType], 49);
        const doodle = buildQuote(row(live, { type: "doodle" })).quote;
        assert.equal(QUOTE_TYPE[doodle.msgType], 37);
        assert.equal("thumbUrl" in doodle.attach, false, "a doodle is one picture");
    });

    it("quotes every kind of media by its own content, with no text", () => {
        const media = { href: HREF, thumb: THUMB, title: "", description: "", params: "{}" };
        for (const [type, msgType, wire] of [
            ["voice", "chat.voice", 31],
            ["video", "chat.video.msg", 44],
            ["file", "share.file", 46],
            ["link", "chat.recommended", 38],
        ]) {
            const { quote, error } = buildQuote(row({ msgType, content: media }, { type }));
            assert.equal(error, undefined, type);
            assert.equal(quote.content, "", type);
            assert.equal(QUOTE_TYPE[quote.msgType], wire, type);
            assert.equal(quote.attach.href, HREF, type);
        }
    });

    it("carries the quoted message's own auto-delete time", () => {
        assert.equal(
            buildQuote(row({ msgType: "webchat", content: "x", ttl: 86400000 }, { type: "text" })).quote.ttl,
            86400000,
        );
    });

    it("refuses a photo whose picture was never cached, and other kinds", () => {
        assert.match(buildQuote(row({ content: "[Hình ảnh]" })).error, /no picture was cached/);
        for (const type of ["call", "poll", "constructor"])
            assert.match(buildQuote(row(live, { type })).error, /this kind of message cannot be quoted/);
    });

    it("leaves a text quote as it was", () => {
        const { quote } = buildQuote(
            row({ msgType: "webchat", content: "bao giờ giao?", property: { a: 1 } }, { type: "text" }),
        );
        assert.equal(quote.content, "bao giờ giao?");
        assert.equal(quote.msgType, "webchat");
        assert.equal("attach" in quote, false);
    });
});
