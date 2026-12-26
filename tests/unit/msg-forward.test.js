/**
 * Forwarding a cached message (src/core/forward.js), the one path of `msg forward` and `zalo_forward_message`: what each
 * kind sends, that nothing is uploaded while the address still works, and what is refused. The text request itself is in
 * msg-forward-reference.test.js. Every id and address is fake.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, upsertThread } from "../../src/core/db.js";
import { forwardCached, forwardMediaInfo } from "../../src/core/forward.js";
import { ZaloApiError } from "../../src/zalo/errors.js";

const OWN = "100000000000000091";
const MY_DOCS = "100000000000000092";
const SENDER = "500000000000000091";
const DM = "300000000000000091";
const GROUP = "300000000000000092";
const TARGET = "300000000000000093";
const URL_ = "https://media.example/a";

let next = 7100000000100;
const row = (type, content, over = {}) => ({
    msgId: String(next++),
    threadId: DM,
    senderId: SENDER,
    type,
    text: "",
    timestamp: 1700000000800,
    raw_data: JSON.stringify({ cliMsgId: "1700000000091", content }),
    ...over,
});

/** A session that records what was sent. */
function fake({ forwardMedia } = {}) {
    const calls = [];
    return {
        calls,
        getOwnId: () => OWN,
        getContext: () => ({ loginInfo: { send2me_id: MY_DOCS } }),
        sendCard: async (...a) => (calls.push(["sendCard", ...a]), { msgId: "1", cliMsgId: "2" }),
        forwardMedia: async (...a) => {
            calls.push(["forwardMedia", ...a]);
            if (forwardMedia) throw forwardMedia;
            return { msgId: "7", cliMsgId: "8" };
        },
    };
}
const to = (over = {}) => ({ threadId: TARGET, type: 0, ownId: OWN, resendLocal: null, ...over });

describe("forwardCached", () => {
    before(() => {
        assertSandboxed(CONFIG_DIR);
        initDb(join(SANDBOX_HOME, "forward.sqlite"));
        upsertThread({ threadId: DM, type: "dm", name: "A", lastUpdate: 1 });
        upsertThread({ threadId: GROUP, type: "group", name: "B", lastUpdate: 1 });
    });

    it("sends a photo by its address, with its place in the album, its sizes and its source; nothing is uploaded", async () => {
        const params = {
            width: 9,
            height: 8,
            hd: `${URL_}/hd.jpg`,
            fileSize: 5,
            group_layout_id: "77",
            id_in_group: 1,
        };
        const content = { href: `${URL_}/n.jpg`, thumb: `${URL_}/t.jpg`, title: "cap", params: JSON.stringify(params) };
        const api = fake();
        const resendLocal = async () => assert.fail("uploaded although the address works");
        const r = await forwardCached(api, row("photo", content, { threadId: GROUP }), to({ resendLocal }));
        const [, media, threadId, type] = api.calls[0];
        assert.deepEqual([media.msgType, media.zsource, threadId, type], [2, 704, TARGET, 0]);
        assert.deepEqual(media.info, {
            title: "cap",
            oriUrl: `${URL_}/n.jpg`,
            thumbUrl: `${URL_}/t.jpg`,
            rawThumbUrl: null,
            hdUrl: `${URL_}/hd.jpg`,
            width: 9,
            height: 8,
            properties: null,
            fileSize: 5,
            hdSize: "",
            thumbSize: "",
            groupLayoutId: "77",
            idInGroup: 1,
        });
        assert.equal(media.reference.fwLvl, 1);
        assert.deepEqual(r.sent, [{ msgId: "7", cliMsgId: "8" }]);
        assert.equal(r.uploaded, undefined);
    });

    it("uploads the downloaded copy only when nothing was sent", async () => {
        const photo = () => row("photo", { href: `${URL_}/n.jpg` });
        const gone = Object.assign(new Error("not renewed"), { nothingSent: true });
        const resendLocal = async () => ({ attachment: [{ msgId: "11", cliMsgId: "12" }] });
        const r = await forwardCached(fake({ forwardMedia: gone }), photo(), to({ resendLocal }));
        assert.equal(r.uploaded, true);
        assert.deepEqual(r.sent, [{ msgId: "11", cliMsgId: "12" }]);
        const refused = await forwardCached(
            fake({ forwardMedia: new ZaloApiError("no", 114) }),
            photo(),
            to({ resendLocal }),
        );
        assert.equal(refused.uploaded, true, "Zalo answered with a refusal");
        // A lost answer may be one for a message that went out: a second copy must not follow.
        const never = async () => assert.fail("sent twice");
        for (const lost of [
            new Error("socket hang up"),
            Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
            Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }),
            new globalThis.DOMException("The operation was aborted due to timeout", "TimeoutError"),
            Object.assign(new Error("errno"), { code: -4077 }),
            new ZaloApiError("HTTP 502"),
            new ZaloApiError("connection lost", "ECONNRESET"),
        ]) {
            const sending = forwardCached(fake({ forwardMedia: lost }), photo(), to({ resendLocal: never }));
            await assert.rejects(sending, (e) => e === lost);
        }
        await assert.rejects(forwardCached(fake({ forwardMedia: gone }), photo(), to()), /not renewed/);
    });

    it("sends a shared contact as a card", async () => {
        const api = fake();
        const contact = row("link", { action: "recommened.user", params: SENDER, href: URL_ });
        const r = await forwardCached(api, contact, to());
        assert.equal(r.kind, "card");
        assert.deepEqual(api.calls, [["sendCard", { userId: SENDER }, TARGET, 0]]);
    });

    it("gives each other kind its own number and content", () => {
        const of = (type, content) => forwardMediaInfo(row(type, content));
        const file = { href: URL_, title: "a.pdf", params: JSON.stringify({ fileSize: "12", fileExt: "pdf" }) };
        assert.equal(of("file", file).msgType, 1);
        assert.deepEqual([of("file", file).info.fileName, of("file", file).info.size], ["a.pdf", "12"]);
        assert.equal(of("gif", { href: URL_ }).msgType, 4);
        assert.equal(of("voice", { href: URL_ }).msgType, 3);
        assert.equal(of("video", { href: URL_ }).msgType, 5);
        const place = { title: "x", params: JSON.stringify({ latitude: "10.5", longitude: "106.5" }) };
        const { msgType, info } = of("location", place);
        assert.deepEqual([msgType, info.lat, info.lon], [7, 10.5, 106.5]);
        assert.equal(of("photo", { title: "no address" }), null);
        assert.equal(of("poll", { href: URL_ }), null);
    });

    it("refuses a kind with no send path, and a message whose source is not known", async () => {
        await assert.rejects(forwardCached(fake(), row("poll", {}), to()), /no send path reproduces it/);
        await assert.rejects(forwardCached(fake(), row("voice", {}), to()), /keeps no address for this voice/);
        const api = fake();
        const orphan = row("voice", { href: URL_ }, { threadId: "300000000000000099" });
        await assert.rejects(forwardCached(api, orphan, to()), /does not say whether/);
        assert.equal(api.calls.length, 0);
    });
});
