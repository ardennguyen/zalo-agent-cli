/**
 * Sticker packs (src/core/stickers.js) and Zalo's warning about a stranger (src/core/stranger-rank.js), as Zalo answers
 * them. Every id and name is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { harness, sent, sessionOk } from "../helpers/web-call.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { stickerPack, stickerPacks } from "../../src/core/stickers.js";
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
