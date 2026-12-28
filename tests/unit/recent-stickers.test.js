/**
 * The stickers and GIFs an account sent last (src/core/recent-stickers.js), and a sticker sent as a picture forwarded.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, getMessageById, initDb, insertMessage } from "../../src/core/db.js";
import { forwardMediaInfo } from "../../src/core/forward.js";
import { RECENT_STICKERS, recentStickers } from "../../src/core/recent-stickers.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-recent-"));
const URL_ = "https://media.example.com";
let n = 0;
const put = (msgId, type, raw, { senderId = "0", threadId = "7" } = {}) =>
    insertMessage({
        msgId: String(msgId),
        threadId,
        senderId,
        text: "",
        type,
        timestamp: msgId,
        raw_data: JSON.stringify(raw),
    });
const sticker = (id) => ({ content: { id, catId: 5, type: 7 } });
const picture = (params, property) => ({
    content: { href: `${URL_}/p.png`, thumb: `${URL_}/t.png`, params: JSON.stringify(params) },
    attachments: [
        {
            kind: "photo",
            url: `${URL_}/p.png`,
            thumbUrl: `${URL_}/t.png`,
            width: 90,
            height: 80,
            params: JSON.stringify(params),
        },
    ],
    ...(property && { property }),
});
const webp = { contentId: "c1", width: 90, height: 80, webp: { url: `${URL_}/s.webp` } };

beforeEach(() => initDb(join(ROOT, `${n++}.db`)));
after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});

describe("the stickers and GIFs sent last", () => {
    it("are the account's own, newest first, each once, without the hidden chats", () => {
        put(1, "sticker", sticker(11));
        put(2, "sticker", sticker(12), { senderId: "9" });
        put(3, "sticker", sticker(11));
        put(4, "sticker", sticker(13), { senderId: "3" });
        put(5, "sticker", sticker(14), { threadId: "8" });
        assert.deepEqual(
            recentStickers("9", ["8"]).map((r) => [r.kind, r.stickerId]),
            [
                ["sticker", "11"],
                ["sticker", "12"],
            ],
        );
    });

    it("a picture is listed only when it was sent as a sticker", () => {
        put(1, "photo", picture(webp, { type: 3 }));
        put(2, "photo", picture({ width: 90, height: 80 }));
        assert.deepEqual(recentStickers("9"), [
            { kind: "photo", msgId: "1", url: `${URL_}/s.webp`, thumb: `${URL_}/t.png`, width: 90, height: 80 },
        ]);
    });

    it("stop at Zalo's own number", () => {
        for (let i = 1; i <= RECENT_STICKERS + 3; i++) put(i, "sticker", sticker(100 + i));
        assert.equal(recentStickers("9").length, RECENT_STICKERS);
    });

    it("a sticker sent as a picture is forwarded as one", () => {
        put(1, "photo", picture(webp, { type: 3 }));
        const { info } = forwardMediaInfo(getMessageById("1"));
        assert.equal(info.contentId, "c1");
        assert.deepEqual([info.thumb_width, info.thumb_height], [90, 80]);
        assert.deepEqual(JSON.parse(info.webp), { url: `${URL_}/s.webp`, width: 90, height: 80 });
    });
});
