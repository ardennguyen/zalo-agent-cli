/**
 * Sticker packs and sticker search (src/core/stickers.js), the GIF feeds (src/core/gifs.js) and Zalo's warning about a stranger (src/core/stranger-rank.js), as Zalo answers
 * them. Every id and name is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { harness, sent, sessionOk } from "../helpers/web-call.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { messageExtras } from "../../src/core/message-extras.js";
import { motionOf } from "../../src/core/sticker-motion.js";
import { findGifs } from "../../src/core/gifs.js";
import {
    forgetStickerPictures,
    stickerDetails,
    searchStickers,
    stickerPack,
    stickerPacks,
    suggestedStickers,
} from "../../src/core/stickers.js";
import { strangerWarning } from "../../src/core/stranger-rank.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

describe("sticker packs", () => {
    /** Packs 501 and 503 exist, 502 is gone, 504 is refused. */
    const reply = (call) => {
        if (call.path.endsWith("/personalized/list")) return sessionOk({ sticker_cates: [503, 502, 504, 501] });
        const { cid } = sent(call);
        if (cid === 504) throw new Error("no answer");
        return sessionOk(cid === 502 ? {} : { id: cid, name: `Pack ${cid}`, iconUrl: `https://s.example/${cid}` });
    };

    it("come in the account's order; one that is gone is left out, one without an answer has no name", async () => {
        const { api } = harness(reply);
        assert.deepEqual(await stickerPacks(api), [
            { packId: "503", name: "Pack 503", icon: "https://s.example/503" },
            { packId: "504", name: null, icon: null },
            { packId: "501", name: "Pack 501", icon: "https://s.example/501" },
        ]);
    });

    it("one pack's stickers name what a send needs; a pack that is gone says so", async () => {
        const { api } = harness(reply);
        api.getStickerCategoryDetail = async () => [
            { id: 7, cateId: 501, type: 3, stickerWebpUrl: "https://s.example/7" },
        ];
        assert.deepEqual(await stickerPack(api, "501"), {
            packId: "501",
            name: "Pack 501",
            count: 1,
            stickers: [{ stickerId: "7", categoryId: "501", type: 3, url: "https://s.example/7" }],
        });
        await assert.rejects(stickerPack(api, "502"), /^Error: STICKER_PACK_GONE: /);
    });
});

describe("sticker search", () => {
    beforeEach(forgetStickerPictures);

    /** Zalo's search answer names no picture; stickers 1 and 2 are of pack 50, 3 is alone in pack 60. */
    const api = (over = {}) => {
        const asked = [];
        const picture = (id, cateId) => ({ id, cateId, type: 7, stickerWebpUrl: `https://s.example/${id}` });
        return {
            asked,
            async searchSticker(...args) {
                asked.push(["search", ...args]);
                return [
                    { sticker_id: 1, cate_id: 50, type: 7 },
                    { sticker_id: 3, cate_id: 60, type: 7 },
                    { sticker_id: 2, cate_id: 50, type: 7 },
                ];
            },
            async getStickerCategoryDetail(cid) {
                asked.push(["pack", cid]);
                return [picture(1, cid), picture(2, cid), picture(9, cid)];
            },
            async getStickersDetail(ids) {
                asked.push(["detail", ids]);
                return ids.map((id) => picture(id, 60));
            },
            ...over,
        };
    };

    // Red on 4.8: every `url` was null, because Zalo's search answer has none.
    it("gives each found sticker its picture, one request for a pack and none for a known picture", async () => {
        const a = api();
        const found = await searchStickers(a, "mèo");
        assert.deepEqual(found, [
            { stickerId: "1", categoryId: "50", type: 7, url: "https://s.example/1" },
            { stickerId: "3", categoryId: "60", type: 7, url: "https://s.example/3" },
            { stickerId: "2", categoryId: "50", type: 7, url: "https://s.example/2" },
        ]);
        assert.deepEqual(a.asked, [
            ["search", "mèo", 40],
            ["pack", 50],
            ["detail", [3]],
        ]);
        assert.deepEqual(await searchStickers(a, "mèo"), found);
        assert.deepEqual(a.asked.slice(3), [["search", "mèo", 40]]);
    });

    it("suggestions while typing are Zalo's other list, with their pictures too", async () => {
        const a = api({ getStickers: async () => [4, 5] });
        assert.deepEqual(
            (await suggestedStickers(a, "xin chào")).map((s) => [s.stickerId, s.url]),
            [
                ["4", "https://s.example/4"],
                ["5", "https://s.example/5"],
            ],
        );
        assert.deepEqual(a.asked, [["detail", [4, 5]]]);
    });

    it("asks one by one for what a refused pack did not give, and leaves out only the picture of what is unknown", async () => {
        const a = api({
            getStickerCategoryDetail: async () => {
                throw new Error("refused");
            },
            getStickersDetail: async () => [{ id: 1, cateId: 50, type: 7, stickerUrl: "https://s.example/1.png" }],
        });
        assert.deepEqual(
            (await searchStickers(a, "mèo")).map((s) => s.url),
            ["https://s.example/1.png", null, null],
        );
    });
});

describe("how a sticker moves", () => {
    beforeEach(forgetStickerPictures);
    const sprite = "https://s.example/sprite.png";
    const record = (id, over = {}) => ({
        id,
        cateId: 50,
        type: 7,
        stickerSpriteUrl: sprite,
        totalFrames: 1,
        ext: 0,
        ...over,
    });
    const moving = { url: sprite, frames: 12, frameMs: 90, animated: false };

    it("two frames or more, or a picture that moves by itself; a sprite alone stays still", () => {
        assert.deepEqual(motionOf(record(1, { totalFrames: 12, duration: 90 })), moving);
        assert.deepEqual(motionOf(record(1, { totalFrames: 0, ext: 2, duration: 900 })), {
            url: sprite,
            frames: 0,
            frameMs: 900,
            animated: true,
        });
        assert.equal(motionOf(record(1, { totalFrames: 2 })).frameMs, 250);
        assert.deepEqual(
            [0, 1].map((totalFrames) => motionOf(record(1, { totalFrames }))),
            [null, null],
        );
        assert.equal(motionOf(record(1, { totalFrames: 5, stickerSpriteUrl: "" })), null);
        assert.equal(motionOf({ id: 1, stickerWebpUrl: "https://s.example/1" }), undefined, "it does not say");
    });

    it("is in every list once a record said it, and in a message without asking", async () => {
        const row = (stickerId) => ({
            type: "sticker",
            text: `[sticker 50/${stickerId}]`,
            raw_data: { attachments: [{ kind: "sticker", stickerId, catId: 50, stickerType: 7 }] },
        });
        assert.equal("motion" in messageExtras(row(1)).sticker, false, "not known yet");
        const api = {
            getStickersDetail: async (ids) =>
                ids.map((id) => record(id, id === 1 ? { totalFrames: 12, duration: 90 } : {})),
        };
        const [one, two] = await stickerDetails(api, ["1", "2"]);
        assert.deepEqual([one.motion, two.motion, one.totalFrames], [moving, null, 12]);
        assert.deepEqual(messageExtras(row(1)).sticker.motion, moving);
        assert.equal(messageExtras(row(2)).sticker.motion, null);
        const found = await searchStickers(
            { ...api, searchSticker: async () => [{ sticker_id: 1 }, { sticker_id: 3 }] },
            "x",
        );
        assert.deepEqual(
            found.map((s) => s.motion),
            [moving, null],
        );
    });
});

describe("GIF feeds", () => {
    const gif = (id, over = {}) => ({
        id,
        original: { url: `https://g.example/${id}/o.gif`, width: "480", height: "270" },
        normal: { url: `https://g.example/${id}/n.gif`, width: "200", height: "112" },
        preview: { url: `https://g.example/${id}/p.jpg` },
        ...over,
    });
    const last = (h) => ({ path: h.calls.at(-1).path, ...sent(h.calls.at(-1)) });

    it("trending: 50 at first, then 10 from the last page's end; an empty page is the end", async () => {
        const h = harness((call) => sessionOk({ data_list: sent(call).offset ? [] : [gif("a"), gif("b")] }));
        const first = await findGifs(h.api);
        assert.deepEqual(first.gifs[0], {
            gifId: "a",
            url: "https://g.example/a/o.gif",
            thumb: "https://g.example/a/n.gif",
            preview: "https://g.example/a/p.jpg",
            width: 480,
            height: 270,
        });
        assert.equal(first.nextOffset, 2);
        assert.equal(last(h).path, "/api/message/giphy/trending");
        assert.deepEqual([last(h).offset, last(h).limit], [0, 50]);
        assert.deepEqual(await findGifs(h.api, { offset: first.nextOffset }), { gifs: [], nextOffset: null });
        assert.deepEqual([last(h).offset, last(h).limit], [2, 10]);
    });

    it("a word is searched, trimmed; a GIF without an address or a size is left out but counted in the page", async () => {
        const h = harness(() => sessionOk({ data_list: [gif("a", { original: {} }), gif("b")] }));
        const r = await findGifs(h.api, { keyword: "  mèo ", offset: 10 });
        assert.deepEqual(last(h), { path: "/api/message/giphy/search", keyword: "mèo", offset: 10, limit: 10 });
        assert.deepEqual([r.gifs.map((g) => g.gifId), r.nextOffset], [["b"], 12]);
    });

    it("what a send would refuse is not listed: an address without https", async () => {
        const original = { url: "http://g.example/a.gif", width: "480", height: "270" };
        const h = harness(() => sessionOk({ data_list: [gif("a", { original }), gif("b")] }));
        assert.deepEqual(
            (await findGifs(h.api)).gifs.map((g) => g.gifId),
            ["b"],
        );
    });
});

describe("Zalo's warning about a stranger", () => {
    const ranked = (userRank, features = {}) => {
        const h = harness(() => sessionOk({ userRank }));
        h.api.getContext().settings = { features };
        h.api.getOwnId = () => "1001";
        return h;
    };

    it("is a caution or a danger, and nothing for an ordinary account", async () => {
        assert.deepEqual(await strangerWarning(ranked("GRAY").api, "5"), { abnormal: "caution" });
        assert.deepEqual(await strangerWarning(ranked("BLACK").api, "5"), { abnormal: "danger" });
        assert.deepEqual(await strangerWarning(ranked("WHITE").api, "5"), {});
    });

    it("is not asked for a friend, for the account itself, or while Zalo has it off", async () => {
        const on = ranked("BLACK");
        assert.deepEqual(await strangerWarning(on.api, "5", { isFr: 1 }), {});
        assert.deepEqual(await strangerWarning(on.api, "1001"), {});
        const off = ranked("BLACK", { enable_warning_stranger: 0 });
        assert.deepEqual(await strangerWarning(off.api, "5"), {});
        assert.equal(on.calls.length + off.calls.length, 0);
    });
});
