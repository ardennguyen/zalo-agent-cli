/**
 * `msg pin <msgId>` / `msg unpin <msgId>` -- the requests Zalo expects.
 *
 * The session has no area method for these, so they are custom calls on its own
 * session envelope. The shapes are the captured ones
 * (group.A9_pin_message, group.A9b_unpin_message, dm.D9_pin_message,
 * dm.D9b_unpin_message):
 *
 *   group pin    POST {group_board}/api/board/topic/createv2
 *                {grid, type:2, color, emoji:"📌", startTime:-1, duration:-1,
 *                 params:'{client_msg_id, global_msg_id, senderUid, senderName, title, msg_type}',
 *                 repeat:0, src:-1, imei, pinAct:1}
 *   group unpin  GET  {group_board}/api/board/unpinv2 {grid, imei, topic:{topicId, topicType:2}, boardVersion}
 *   1-1 pin      GET  {friend_board}/api/friendboard/create
 *                {conversationId, topic:{color, duration, emoji, params, repeat, startTime, type, src, pinAct},
 *                 version, lang, imei}
 *   1-1 unpin    GET  {friend_board}/api/friendboard/multi_unpin
 *                {conversationId, topics:[{topicId, topicType:2}], version, lang, imei}
 *
 * What the capture does not show: the group unpin's
 * topicId and boardVersion come from `GET /api/board/pin/list {groupId,
 * boardVersion:0, imei}`, which answers
 * `{items, boardVersion}`; a stale version is error 183, after which the client
 * refetches once and retries. The 1-1 version comes from friendboard/list,
 * which getFriendBoardList already calls exactly as captured.
 *
 * Each kind of message carries its own params: the picture, the file's name, the link.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { insertMessage } from "../../src/core/db.js";
import { seedAccount, checkOffline, seedThread, seedMessage, requestsTo, OWN_UID } from "./support/offline-cli.js";

const GROUP = "200000000000000051";
const PEER = "300000000000000051";
const MEMBER = "500000000000000051";
const NOISED = "VNOISED0000000000000000000000055";
const RESOLVED = "500000000000000055";

const G1 = {
    msgId: "7100000000051",
    cliMsgId: "1700000000051",
    text: "offline pin group",
    senderName: "Offline Owner",
};
const G2 = {
    msgId: "7100000000052",
    cliMsgId: "1700000000052",
    text: "offline pin member",
    senderName: "Offline Member",
};
const D1 = { msgId: "7100000000053", cliMsgId: "1700000000053", text: "offline pin dm", senderName: "Offline Owner" };
const P1 = { msgId: "7100000000054", cliMsgId: "1700000000054", text: "[Hình ảnh]", senderName: "Offline Owner" };
const S1 = { msgId: "7100000000055", cliMsgId: "1700000000055", text: "offline pin restored", senderName: "" };

before(() => {
    assertSandboxed(CONFIG_DIR);
    seedAccount();
    seedThread(GROUP, "group");
    seedThread(PEER, "dm");
    seedMessage({ ...G1, threadId: GROUP, senderId: OWN_UID, timestamp: 1700000000551 });
    seedMessage({ ...G2, threadId: GROUP, senderId: MEMBER, timestamp: 1700000000552 });
    seedMessage({ ...D1, threadId: PEER, senderId: OWN_UID, timestamp: 1700000000553 });
    seedMessage({ ...P1, threadId: GROUP, senderId: OWN_UID, timestamp: 1700000000554, type: "photo" });
    seedMessage({ ...S1, threadId: GROUP, senderId: NOISED, timestamp: 1700000000555, src: "sync-v2" });
});

/** The `params` JSON string inside a text message's pin topic. */
function pinParams(m, senderUid) {
    return JSON.stringify({
        client_msg_id: m.cliMsgId,
        global_msg_id: m.msgId,
        senderUid,
        senderName: m.senderName,
        title: m.text,
        msg_type: 1,
    });
}

/** A pinned-message topic as a board list returns it. */
function pinnedTopic(id, m) {
    return { id, type: 2, params: pinParams(m, OWN_UID), createTime: 1700000900000 };
}

/** The single request to `suffix`. */
function only(r, suffix) {
    const hits = requestsTo(r.requests, suffix);
    assert.equal(hits.length, 1, `expected one ${suffix} request, got ${hits.length}\n${r.all}`);
    return hits[0];
}

describe("msg pin", () => {
    it("group: POST board/topic/createv2 with the captured fields, in the captured order", async () => {
        await checkOffline(["msg", "pin", G1.msgId], {}, (r) => {
            const q = only(r, "/api/board/topic/createv2");
            assert.equal(q.method, "POST");
            assert.equal(q.service, "group_board");
            // Red on any drift from the captured request: a missing or renamed
            // field, a different topic type or pin action, the wrong message ids,
            // or params serialized in a different order.
            assert.equal(q.params.params, pinParams(G1, OWN_UID));
            assert.deepEqual(q.params, {
                grid: GROUP,
                type: 2,
                color: -14540254,
                emoji: "📌",
                startTime: -1,
                duration: -1,
                params: pinParams(G1, OWN_UID),
                repeat: 0,
                src: -1,
                imei: "offline-test-imei",
                pinAct: 1,
            });
            assert.deepEqual(Object.keys(q.params), [
                "grid",
                "type",
                "color",
                "emoji",
                "startTime",
                "duration",
                "params",
                "repeat",
                "src",
                "imei",
                "pinAct",
            ]);
        });
    });

    it("group: someone else's message carries their uid and name", async () => {
        await checkOffline(["msg", "pin", G2.msgId], {}, (r) => {
            assert.equal(only(r, "/api/board/topic/createv2").params.params, pinParams(G2, MEMBER));
        });
    });

    it("group: a sync-restored row's noised sender is resolved first", async () => {
        await checkOffline(
            ["msg", "pin", S1.msgId],
            {
                responses: { "/api/gid/decrypt": { [NOISED]: RESOLVED } },
            },
            (r) => {
                assert.equal(requestsTo(r.requests, "/api/gid/decrypt").length, 1, r.all);
                assert.equal(only(r, "/api/board/topic/createv2").params.params, pinParams(S1, RESOLVED));
            },
        );
    });

    it("1-1: friendboard/list for the version, then GET friendboard/create", async () => {
        await checkOffline(
            ["msg", "pin", D1.msgId],
            {
                responses: { "/api/friendboard/list": { data: [], version: 1790000000111 } },
            },
            (r) => {
                const list = only(r, "/api/friendboard/list");
                const create = only(r, "/api/friendboard/create");
                assert.ok(
                    r.requests.indexOf(list) < r.requests.indexOf(create),
                    "the version must be read before the create",
                );
                assert.equal(list.method, "GET");
                assert.deepEqual(list.params, { conversationId: PEER, version: 0, imei: "offline-test-imei" });
                assert.equal(create.method, "GET");
                assert.equal(create.service, "friend_board");
                assert.deepEqual(create.params, {
                    conversationId: PEER,
                    topic: {
                        color: -14540254,
                        duration: -1,
                        emoji: "📌",
                        params: pinParams(D1, OWN_UID),
                        repeat: 0,
                        startTime: -1,
                        type: 2,
                        src: -1,
                        pinAct: 1,
                    },
                    version: 1790000000111,
                    lang: "vi",
                    imei: "offline-test-imei",
                });
                assert.deepEqual(Object.keys(create.params), ["conversationId", "topic", "version", "lang", "imei"]);
                assert.deepEqual(Object.keys(create.params.topic), [
                    "color",
                    "duration",
                    "emoji",
                    "params",
                    "repeat",
                    "startTime",
                    "type",
                    "src",
                    "pinAct",
                ]);
            },
        );
    });

    it("refuses an uncached message and names what caches one", async () => {
        await checkOffline(["msg", "pin", "7100000000059"], {}, (r) => {
            assert.deepEqual(r.requests, [], r.all);
            assert.notEqual(r.code, 0);
            assert.match(r.all, /not in the local cache/);
            assert.match(r.all, /\blisten\b/);
            assert.match(r.all, /\bsync\b/);
        });
    });

    /** Cache a message of `type` with `raw`, pin it, and return the create request's topic. */
    async function pinOf(id, type, raw) {
        const msgId = `71000000000${id}`;
        insertMessage({
            msgId,
            threadId: GROUP,
            senderId: MEMBER,
            senderName: "Offline Member",
            text: "[x]",
            timestamp: 1700000000000 + id,
            type,
            raw_data: { src: "listen", cliMsgId: `17000000000${id}`, ...raw },
        });
        let topic;
        await checkOffline(["msg", "pin", msgId], {}, (r) => {
            const q = only(r, "/api/board/topic/createv2").params;
            topic = { emoji: q.emoji, ...JSON.parse(q.params) };
        });
        const { client_msg_id: c, global_msg_id: g, senderUid, senderName, ...shown } = topic;
        assert.deepEqual([c, g, senderUid, senderName], [`17000000000${id}`, msgId, MEMBER, "Offline Member"]);
        return shown;
    }

    it("a photo, a file, a video, a GIF and a link carry what the pin shows", async () => {
        const jpg = "https://pic.example/a.jpg";
        assert.deepEqual(await pinOf(61, "photo", { content: { title: "cap", href: jpg, thumb: `${jpg}?t` } }), {
            emoji: "🌄",
            thumb: `${jpg}?t`,
            title: "cap",
            msg_type: 32,
        });
        const jxl = { content: { href: "https://pic.example/jxl/9/b.jxl?jxlstatus=1" } };
        assert.deepEqual(await pinOf(62, "photo", jxl), {
            emoji: "🌄",
            convertible: "jxl",
            thumb: "https://pic.example/jpg/9/b.jpg",
            title: "",
            msg_type: 32,
        });
        const fileParams = '{"fileSize":"12"}';
        const file = { content: { title: "a.pdf", href: "https://f.example/a.pdf", params: fileParams } };
        assert.deepEqual(await pinOf(63, "file", file), {
            emoji: "📎",
            title: "a.pdf",
            extra: fileParams,
            msg_type: 46,
        });
        // A restored row keeps its attachment under other names.
        const video = { attachments: [{ title: "v", url: "https://v.example/v.mp4", thumbUrl: jpg }] };
        assert.deepEqual(await pinOf(64, "video", video), { emoji: "🎥", thumb: jpg, title: "v", msg_type: 44 });
        assert.deepEqual(await pinOf(65, "gif", { content: { href: jpg } }), { emoji: "🌄", thumb: jpg, msg_type: 49 });
        const link = { title: "", href: "https://a.example/", thumb: jpg, params: '{"mediaTitle":"A"}' };
        assert.deepEqual(await pinOf(66, "link", { content: link }), {
            emoji: "🔗",
            href: "https://a.example/",
            thumb: jpg,
            title: "A",
            linkCaption: "",
            redirect_url: "",
            streamUrl: "",
            artist: "",
            stream_icon: "",
            type: "",
            extra: { action: "recommened.link", params: link.params },
            msg_type: 38,
        });
    });

    it("a voice message, a sticker, a place, a contact and a photo shown as a sticker are pinned too", async () => {
        assert.deepEqual(await pinOf(71, "voice", { content: { href: "https://v.example/a.m4a" } }), {
            emoji: "📎",
            msg_type: 31,
        });
        assert.deepEqual(await pinOf(72, "sticker", { content: { id: 21, catId: 10, type: 7 } }), {
            emoji: "📎",
            extra: { id: 21, catId: 10, type: 7 },
            msg_type: 36,
        });
        const place = { content: { title: "", desc: "1 Lê Lợi", params: '{"latitude":10,"longitude":106}' } };
        assert.deepEqual(await pinOf(73, "location", place), { emoji: "📍", title: "1 Lê Lợi", msg_type: 43 });
        const card = {
            title: "Lan",
            href: "https://qr.example/1",
            thumb: "https://a.example/1.jpg",
            action: "recommened.user",
        };
        assert.deepEqual(await pinOf(74, "link", { content: card }), {
            emoji: "📎",
            href: card.href,
            thumb: card.thumb,
            title: "Lan",
            linkCaption: "Lan",
            extra: { action: "recommened.user", dpn: "Lan" },
            msg_type: 38,
        });
        const drawn = {
            property: { type: 3 },
            content: {
                href: "https://p.example/a.png",
                params: '{"webp":{"url":"https://p.example/a.webp"},"pStickerType":1}',
            },
        };
        assert.deepEqual(await pinOf(75, "photo", drawn), {
            emoji: "🌄",
            thumb: "https://p.example/a.png",
            title: "",
            extra: { msgBubbleLayoutType: 3, pStickerType: 1, webpUrl: "https://p.example/a.webp", subType: 1 },
            msg_type: 32,
        });
    });

    it("refuses a photo whose picture is not cached rather than pin an empty one", async () => {
        await checkOffline(["msg", "pin", P1.msgId], {}, (r) => {
            assert.deepEqual(r.requests, [], r.all);
            assert.notEqual(r.code, 0);
            assert.match(r.all, /photo is not in the cache/);
        });
    });

    it("refuses when the named thread is not the message's thread", async () => {
        await checkOffline(["msg", "pin", G1.msgId, PEER], {}, (r) => {
            assert.deepEqual(r.requests, [], r.all);
            assert.notEqual(r.code, 0);
            assert.match(r.all, /belongs to thread/);
        });
    });
});

describe("board items: pin, unpin and list", () => {
    const pins = { items: [{ id: "5", type: 0, startTime: 1800000000000, params: '{"title":"R"}' }], boardVersion: 9 };

    it("pin-item names the item by Zalo's type for its kind", async () => {
        for (const [kind, type] of [
            ["note", 0],
            ["poll", 3],
            ["reminder", 4],
        ])
            await checkOffline(["group", "pin-item", GROUP, "5", "-k", kind], {}, (r) => {
                const { grid, topicId, type: sent } = only(r, "/api/board/pinv2").params;
                assert.deepEqual([grid, topicId, sent], [GROUP, "5", type]);
            });
        await checkOffline(["group", "pin-item", GROUP, "5", "-k", "photo"], {}, (r) => {
            assert.equal(r.code, 1);
            assert.deepEqual(r.requests, []);
        });
    });

    it("poll create --pin creates the poll, then pins it", async () => {
        const responses = { "/api/poll/create": { poll_id: 77, options: [] } };
        await checkOffline(["poll", "create", GROUP, "Q", "a", "b", "--pin"], { responses }, (r) => {
            assert.equal(only(r, "/api/poll/create").params.pinAct, true);
            const { topicId, type } = only(r, "/api/board/pinv2").params;
            assert.deepEqual([String(topicId), type], ["77", 3]);
        });
    });

    it("unpin-item finds the item among the pins; a dated note is a reminder", async () => {
        const responses = { "/api/board/pin/list": pins };
        await checkOffline(["group", "unpin-item", GROUP, "5", "-k", "reminder"], { responses }, (r) => {
            const q = only(r, "/api/board/unpinv2").params;
            assert.deepEqual([q.topic, q.boardVersion], [{ topicId: "5", topicType: 4 }, 9]);
        });
        await checkOffline(["group", "unpin-item", GROUP, "5"], { responses }, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /not pinned/);
            assert.equal(requestsTo(r.requests, "/api/board/unpinv2").length, 0);
        });
    });

    it("msg pins lists a group's and a DM's", async () => {
        await checkOffline(["msg", "pins", GROUP, "--json"], { responses: { "/api/board/pin/list": pins } }, (r) => {
            assert.deepEqual(JSON.parse(r.stdout)[0].params, { title: "R" });
        });
        const responses = { "/api/friendboard/list": { data: [pinnedTopic("6", D1)], version: 1 } };
        await checkOffline(["msg", "pins", PEER, "--json"], { responses }, (r) => {
            assert.equal(JSON.parse(r.stdout)[0].params.global_msg_id, D1.msgId);
        });
    });

    it("note-remove asks first, then removes the topic", async () => {
        await checkOffline(["group", "note-remove", GROUP, "41"], {}, (r) => {
            assert.equal(r.code, 2);
            assert.equal(requestsTo(r.requests, "/api/board/topic/remove").length, 0);
        });
        await checkOffline(["group", "note-remove", GROUP, "41", "--yes"], {}, (r) => {
            assert.equal(only(r, "/api/board/topic/remove").params.topicId, "41");
        });
    });
});

describe("msg unpin", () => {
    const groupBoard = (version, ...topics) => ({ items: topics, boardVersion: version, pinLimit: 3 });
    const NOTE = { id: "910000077", type: 0, params: '{"title":"a pinned note"}' };

    it("group: pin/list for topicId and boardVersion, then GET board/unpinv2", async () => {
        await checkOffline(
            ["msg", "unpin", G1.msgId],
            {
                responses: { "/api/board/pin/list": groupBoard(1790000000222, NOTE, pinnedTopic("910000078", G1)) },
            },
            (r) => {
                const list = only(r, "/api/board/pin/list");
                const unpin = only(r, "/api/board/unpinv2");
                assert.equal(list.method, "GET");
                assert.deepEqual(list.params, { groupId: GROUP, boardVersion: 0, imei: "offline-test-imei" });
                assert.equal(unpin.method, "GET");
                assert.equal(unpin.service, "group_board");
                assert.deepEqual(unpin.params, {
                    grid: GROUP,
                    imei: "offline-test-imei",
                    topic: { topicId: "910000078", topicType: 2 },
                    boardVersion: 1790000000222,
                });
                assert.deepEqual(Object.keys(unpin.params), ["grid", "imei", "topic", "boardVersion"]);
            },
        );
    });

    it("pin-top sends the whole order with the chosen pin first: a group's and a DM's", async () => {
        const topics = [NOTE, pinnedTopic("910000078", G1), pinnedTopic("910000079", G2)];
        const group = { "/api/board/pin/list": groupBoard(1790000000222, ...topics) };
        await checkOffline(["msg", "pin-top", G2.msgId], { responses: group }, (r) => {
            const { groupId, topics: order, boardVersion } = only(r, "/api/board/pin/update").params;
            assert.deepEqual([groupId, boardVersion], [GROUP, 1790000000222]);
            assert.deepEqual(order, [
                { topicId: "910000079", topicType: 2 },
                { topicId: "910000077", topicType: 0 },
                { topicId: "910000078", topicType: 2 },
            ]);
        });
        const dm = { "/api/friendboard/list": { data: [NOTE, pinnedTopic("6", D1)], version: 4 } };
        await checkOffline(["msg", "pin-top", D1.msgId], { responses: dm }, (r) => {
            const q = only(r, "/api/friendboard/reorder").params;
            assert.deepEqual([q.conversationId, q.version, q.topics[0]], [PEER, 4, { topicId: "6", topicType: 2 }]);
        });
        const first = { "/api/friendboard/list": { data: [pinnedTopic("6", D1)], version: 4 } };
        await checkOffline(["msg", "pin-top", D1.msgId], { responses: first }, (r) => {
            assert.equal(requestsTo(r.requests, "/api/friendboard/reorder").length, 0, "already the first");
        });
    });

    it("group: a stale board version (183) is refetched and retried once", async () => {
        await checkOffline(
            ["msg", "unpin", G1.msgId],
            {
                responses: {
                    "/api/board/pin/list": {
                        __sequence: [
                            groupBoard(1790000000222, pinnedTopic("910000078", G1)),
                            groupBoard(1790000000223, pinnedTopic("910000078", G1)),
                        ],
                    },
                    "/api/board/unpinv2": {
                        __sequence: [{ __error: { code: 183, message: "invalid board version" } }, ""],
                    },
                },
            },
            (r) => {
                const unpins = requestsTo(r.requests, "/api/board/unpinv2");
                assert.equal(requestsTo(r.requests, "/api/board/pin/list").length, 2, r.all);
                assert.equal(unpins.length, 2, r.all);
                assert.equal(unpins[1].params.boardVersion, 1790000000223, "the retry carries the refetched version");
                assert.equal(r.code, 0, r.all);
            },
        );
    });

    it("1-1: friendboard/list for topicId and version, then GET friendboard/multi_unpin", async () => {
        await checkOffline(
            ["msg", "unpin", D1.msgId],
            {
                responses: {
                    "/api/friendboard/list": { data: [pinnedTopic("920000088", D1)], version: 1790000000333 },
                },
            },
            (r) => {
                const unpin = only(r, "/api/friendboard/multi_unpin");
                assert.equal(unpin.method, "GET");
                assert.equal(unpin.service, "friend_board");
                assert.deepEqual(unpin.params, {
                    conversationId: PEER,
                    topics: [{ topicId: "920000088", topicType: 2 }],
                    version: 1790000000333,
                    lang: "vi",
                    imei: "offline-test-imei",
                });
                assert.deepEqual(Object.keys(unpin.params), ["conversationId", "topics", "version", "lang", "imei"]);
            },
        );
    });

    it("1-1: a topic that arrives as a JSON string is found and unpinned (spec-people 16.3)", async () => {
        // The previous engine typed the 1-1 board's topics as strings; the engine parses a string topic to its object, so
        // findPinnedTopic, which reads `type` and `params`, finds it next to an object topic.
        await checkOffline(
            ["msg", "unpin", D1.msgId],
            {
                responses: {
                    "/api/friendboard/list": {
                        data: [
                            { id: "920000087", type: 0, params: "{}" },
                            JSON.stringify(pinnedTopic("920000089", D1)),
                        ],
                        version: 1790000000334,
                    },
                },
            },
            (r) => {
                assert.equal(r.code, 0, r.all);
                assert.deepEqual(only(r, "/api/friendboard/multi_unpin").params.topics, [
                    { topicId: "920000089", topicType: 2 },
                ]);
            },
        );
    });

    it("an uncached message can still be unpinned when its thread is named", async () => {
        const pinnedElsewhere = { ...G1, msgId: "7100000000099", cliMsgId: "1700000000099" };
        await checkOffline(
            ["msg", "unpin", pinnedElsewhere.msgId, GROUP, "-t", "1"],
            {
                responses: {
                    "/api/board/pin/list": groupBoard(1790000000444, pinnedTopic("910000099", pinnedElsewhere)),
                },
            },
            (r) => {
                assert.deepEqual(only(r, "/api/board/unpinv2").params.topic, { topicId: "910000099", topicType: 2 });
            },
        );
    });

    it("refuses when the message is not pinned: nothing is unpinned", async () => {
        await checkOffline(
            ["msg", "unpin", G2.msgId],
            {
                responses: { "/api/board/pin/list": groupBoard(1790000000222, pinnedTopic("910000078", G1)) },
            },
            (r) => {
                assert.deepEqual(requestsTo(r.requests, "/api/board/unpinv2"), [], r.all);
                assert.notEqual(r.code, 0);
                assert.match(r.all, /not pinned/);
            },
        );
    });

    it("refuses an uncached message with no thread named, before any request", async () => {
        await checkOffline(["msg", "unpin", "7100000000098"], {}, (r) => {
            assert.deepEqual(r.requests, [], r.all);
            assert.notEqual(r.code, 0);
            assert.match(r.all, /thread/i);
        });
    });
});
