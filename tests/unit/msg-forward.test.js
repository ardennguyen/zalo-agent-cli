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
import { forwardAlbum, forwardCached, forwardMediaInfo } from "../../src/core/forward.js";
import { noteGroupMembers } from "../../src/core/group-picture.js";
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

    it("sends a photo by its address, with its sizes and its source and without its old album; nothing is uploaded", async () => {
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
        });
        assert.equal(media.reference.fwLvl, 1);
        assert.deepEqual(r.sent, [{ msgId: "7", cliMsgId: "8" }]);
        assert.equal(r.uploaded, undefined);
    });

    it("names a community as its source, and a group as a group; both with a group's own source number", async () => {
        const sourceOf = async (type) => {
            noteGroupMembers({ [GROUP]: { type, totalMember: 2, memVerList: [`${OWN}_0`, `${SENDER}_0`] } });
            const api = fake();
            await forwardCached(api, row("photo", { href: `${URL_}/n.jpg` }, { threadId: GROUP }), to());
            const [, media] = api.calls[0];
            return [media.reference.logSrcType, media.decorLog.fw.pmsg.st, media.zsource];
        };
        assert.deepEqual(await sourceOf(2), [3, 3, 704]);
        assert.deepEqual(await sourceOf(1), [2, 2, 704]);
    });

    it("an album goes as one: a new id for each target, the places and the total, videos too", async () => {
        const params = JSON.stringify({
            is_group_layout: 1,
            group_layout_id: "77",
            id_in_group: 5,
            total_item_in_group: 9,
        });
        const rows = [
            row("photo", { href: `${URL_}/1.jpg`, params }),
            row("video", { href: `${URL_}/2.mp4`, params }),
            row("photo", { href: `${URL_}/3.jpg`, params }),
        ];
        const ids = [];
        for (const threadId of [TARGET, GROUP]) {
            const api = fake();
            const send = (r, album) => forwardCached(api, r, to({ threadId, album }));
            const results = await forwardAlbum(rows, send);
            assert.deepEqual(
                results.map((r) => [r.msgId, r.success, r.kind]),
                rows.map((r) => [r.msgId, true, r.type]),
            );
            const infos = api.calls.map(([, media]) => media.info);
            assert.deepEqual(
                infos.map((i) => [i.isGroupLayout, i.idInGroup, i.totalItemInGroup]),
                [
                    [1, 0, 3],
                    [1, 1, 3],
                    [1, 2, 3],
                ],
            );
            assert.equal(new Set(infos.map((i) => i.groupLayoutId)).size, 1);
            ids.push(infos[0].groupLayoutId);
        }
        // Red if the album keeps its old id, or two conversations share one.
        assert.equal(new Set([...ids, "77"]).size, 3);
    });

    it("an album: one refused does not stop the rest, and what an album does not hold is refused first", async () => {
        const rows = [row("photo", { href: `${URL_}/1.jpg` }), row("video", { href: `${URL_}/2.mp4` })];
        const results = await forwardAlbum(rows, async (r) => {
            if (r.type === "video") throw new Error("expired");
            return { kind: r.type, sent: [{ msgId: "7", cliMsgId: "8" }] };
        });
        assert.deepEqual(results, [
            { msgId: rows[0].msgId, success: true, kind: "photo", sent: [{ msgId: "7", cliMsgId: "8" }] },
            { msgId: rows[1].msgId, success: false, error: "expired" },
        ]);
        const never = async () => assert.fail("sent");
        await assert.rejects(forwardAlbum([rows[0], row("deleted", {})], never), /removed message/);
        await assert.rejects(forwardAlbum([rows[0], row("text", "hi")], never), /"text" message/);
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
