/**
 * Quoting a picture. Zalo's own apps send an empty `qmsg`, the picture's client type and, in a group, the picture
 * as `qmsgAttach`; the shapes below are the ones a live event and a restore store.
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
    msgId: "8290878947922",
    threadId: "3000000000000000001",
    senderId: "6000000000000000001",
    type: "photo",
    text: "[Hình ảnh]",
    timestamp: 1790048509340,
    raw_data: JSON.stringify({ cliMsgId: 1790048509227, ...raw }),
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
    property: { color: -1 },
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
                href: HREF,
                thumb: THUMB,
                thumbUrl: THUMB,
                oriUrl: HREF,
                normalUrl: HREF,
                hdUrl: HD,
            });
        });
    }

    it("sends a gif and a doodle as their own kinds", () => {
        assert.equal(QUOTE_TYPE[buildQuote(row(live, { type: "gif" })).quote.msgType], 49);
        assert.equal(QUOTE_TYPE[buildQuote(row(live, { type: "doodle" })).quote.msgType], 37);
    });

    it("refuses a photo whose picture was never cached, and other kinds", () => {
        assert.match(buildQuote(row({ content: "[Hình ảnh]" })).error, /no picture was cached/);
        for (const type of ["sticker", "file", "video", "constructor"])
            assert.match(buildQuote(row(live, { type })).error, /only text and picture/);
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
