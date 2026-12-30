/**
 * src/zalo/reads.js — the read-only endpoints, checked at the wire.
 *
 * Each case drives `callRead` through the session's real HTTP layer into a stub fetch (`ctx.options.polyfill`, the session's own
 * HTTP seam) and checks what the stub received against what Zalo expects for the same call:
 * the service-map host, the path, GET or POST, and the JSON that is
 * encrypted into `params` with the session key. The expected values are written out here by hand, not
 * computed from the table under test.
 *
 * Keys, ids and hosts are throwaway constants (AGENTS.md §12). No socket, no session, no network.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    IMEI,
    SERVICE_KEYS,
    SESSION_KEY,
    decodeAES,
    encodeAES,
    harness,
    host,
    response,
    sessionOk,
    sent,
} from "../helpers/web-call.js";
import {
    READS,
    READ_NAMES,
    ReadError,
    ReadUsageError,
    buildRead,
    callRead,
    callReadAll,
    describeReads,
} from "../../src/zalo/reads.js";
// The local reads' answers are the application's; the CLI registers them the same way.
import "../../src/core/local-reads.js";

// [name, args, host key, path, method, what is encrypted (null: no params)]
const CASES = [
    [
        "last-messages",
        { items: { u1: "m1" } },
        "conversation",
        "/api/preloadconvers/get-last-msgs",
        "GET",
        { threadIdLocalMsgId: '{"u1":"m1"}', imei: IMEI },
    ],
    [
        "last-seen",
        { group: ["g1"], oneone: ["u1"] },
        "chat",
        "/api/preloadconvers/get-last-seen",
        "GET",
        { param: '{"group":["g1"],"oneone":["u1"]}' },
    ],
    [
        "offline-check",
        { queueInfo: { q: 1 }, lastActId: "5", lastMsgId: "6" },
        "conversation",
        "/api/conv/cm/grOfl",
        "GET",
        { queueInfo: { q: 1 }, lastActId: "5", lastMsgId: "6" },
    ],
    [
        "last-seen-react",
        { group: [], oneone: ["u1"] },
        "reaction",
        "/api/react/gLastSn",
        "GET",
        { group: [], oneone: ["u1"] },
    ],
    [
        "message-status",
        { data: [{ tId: "u1" }] },
        "chat",
        "/api/message/getStatusMsg",
        "POST",
        { param: '{"data":[{"tId":"u1"}]}' },
    ],
    [
        "group-message-status",
        { data: [{ tId: "555", ids: ["m1"] }] },
        "group",
        "/api/group/getStatusMsg",
        "POST",
        { param: '{"data":[{"tId":"555","ids":["m1"]}]}' },
    ],
    [
        "important-messages",
        { uid: "u1", newestId: "99" },
        "chat",
        "/api/message/fetchImportant",
        "GET",
        { limit: 50, uid: "u1", newestId: "99" },
    ],
    [
        "important-messages",
        { uid: "u1" },
        "chat",
        "/api/message/fetchImportant",
        "GET",
        { limit: 50, uid: "u1", lastId: String(2n ** 63n - 1n) },
    ],
    [
        "important-messages",
        { uid: "u1", lastId: "7" },
        "chat",
        "/api/message/fetchImportant",
        "GET",
        { limit: 50, uid: "u1", lastId: "7" },
    ],
    ["recent-searches", { version: 3 }, "recent_search", "/api/recentsearch/list", "GET", { version: 3, imei: IMEI }],
    ["blocklist", {}, "friend", "/api/friend/blocklistv2", "GET", { page: 1, count: 50, avatar: 75 }],
    ["contact-tab-last-read", {}, "friend", "/api/friend/last-read-contact-tab", "GET", null],
    [
        "mini-profiles",
        { ids: ["u1", "u2"] },
        "profile",
        "/api/social/friend/getminiprofiles",
        "POST",
        { friend_ids: ["u1", "u2"], avatar_size: 160, incInvalid: 1, srcReq: -1 },
    ],
    [
        "friend-verify",
        { versions: ["u1_5"], phonebookVersion: 2 },
        "profile",
        "/api/social/friend/verify",
        "POST",
        { phonebook_version: 2, friend_pversion_map: ["u1_5"], avatar_size: 160, language: "vi", imei: IMEI },
    ],
    [
        "phonebook",
        { phonebookVersion: 4 },
        "profile",
        "/api/social/friend/phonebook/v2",
        "GET",
        { phonebook_version: 4 },
    ],
    ["friend-context", { ids: ["u1"] }, "friend", "/api/friend/context/multiget", "POST", { fids: ["u1"], imei: IMEI }],
    ["profile-extra", { id: "u1" }, "profile", "/api/social/profile/extra", "GET", { profile_id: "u1", imei: IMEI }],
    ["profile-rank", { id: "u1" }, "profile", "/api/social/profile/getrank", "GET", { profile_id: "u1", imei: IMEI }],
    [
        "aliases",
        { page: 2, count: 5 },
        "alias",
        "/api/alias/list/v2",
        "GET",
        { page: 2, count: 5, src: -1, imei: IMEI },
    ],
    ["noise-ids", { ids: ["u1"] }, "profile", "/api/gid/encrypt", "GET", { noiseUids: ["u1"] }],
    [
        "noised-uids",
        { friends: ["u1"], groups: ["g1"] },
        "profile",
        "/api/znoise",
        "GET",
        { fids: ["u1"], gids: ["g1"] },
    ],
    ["group-quota-community", {}, "group", "/api/group/quota/community", "GET", { language: "vi", grId: null }],
    [
        "group-quota-members",
        { groupId: "555", userId: "u1" },
        "group",
        "/api/group/quota/members-comm",
        "GET",
        { language: "vi", grId: "555", uid: "u1" },
    ],
    [
        "group-user-context",
        { groupIds: ["555"] },
        "group",
        "/api/group/userctx/multiget",
        "POST",
        { grids: ["555"], imei: IMEI },
    ],
    ["sticker-categories", {}, "sticker", "/api/message/sticker/category/list/v2", "GET", ""],
    [
        "group-media",
        { groupId: "g555", kind: "file", lastId: "77" },
        "media_store",
        "/api/mediastore/list",
        "GET",
        { media_type: "file", limit: 50, last_id: "77", group_id: "555", imei: IMEI },
    ],
    ["mydocs-media", {}, "media_store_send2me", "/api/media/oneone/list", "GET", { media_type: "media", limit: 50 }],
    ["sticker-category", { cid: 12 }, "sticker", "/api/message/sticker/category/detail", "GET", { cid: 12 }],
    ["sticker-category", { cid: "12" }, "sticker", "/api/message/sticker/category/detail", "GET", { cid: 12 }],
    ["blocksharing-list", {}, "conversation", "/api/conv/blocksharing/getConvers", "GET", {}],
    ["sticker-personalized", {}, "sticker", "/api/message/sticker/personalized/list", "GET", { imei: IMEI }],
    ["sticker-keywords", {}, "sticker", "/api/message/sticker/suggest/keywords", "GET", { imei: IMEI }],
    ["sticker-tenor-map", {}, "sticker", "/api/message/sticker/tenor/mapping", "GET", { imei: IMEI }],
    ["sticker-hello", {}, "sticker", "/api/message/sticker/suggestion", "GET", { imei: IMEI }],
    ["sticker-effect", { id: 4 }, "sticker", "/api/message/effect/get", "GET", { id: 4, size: 130 }],
    ["sticker-ai", {}, "sticker", "/api/message/sticker/ai/list", "GET", { imei: IMEI }],
    ["sticker-effects", { effectIds: [1, "2"] }, "sticker", "/api/message/effects", "GET", { effect_ids: [1, 2] }],
    ["gif-categories", {}, "sticker", "/api/message/giphy/cates", "GET", { offset: 0, limit: 10 }],
    [
        "gif-trending",
        { offset: 10, limit: 5 },
        "sticker",
        "/api/message/giphy/trending",
        "GET",
        { offset: 10, limit: 5, imei: IMEI },
    ],
    [
        "gif-search",
        { keyword: "cat" },
        "sticker",
        "/api/message/giphy/search",
        "GET",
        { keyword: "cat", offset: 0, limit: 10 },
    ],
    [
        "pin-list",
        { groupId: "g555", boardVersion: 5 },
        "group_board",
        "/api/board/pin/list",
        "GET",
        { groupId: "555", boardVersion: 5, imei: IMEI },
    ],
    ["oa-convert-ids", { oaIds: ["1", 2] }, "profile", "/api/social/oa/convertid", "GET", { oa_ids: ["1", "2"] }],
    ["banner-info", {}, "banner", "/api/banner/v1/info", "GET", { imei: IMEI }],
    [
        "emoji-status-friends",
        {},
        "emoji_stt",
        "/api/v1/emoji-status/friends",
        "GET",
        { version: 0, fromUid: "", maxEmojiStatusId: 0, page: 0 },
    ],
    ["emoji-status-config", { version: 3 }, "emoji_stt", "/api/v1/emoji-status/resource-config", "GET", { version: 3 }],
    ["emoji-status-config", {}, "emoji_stt", "/api/v1/emoji-status/resource-config", "GET", { imei: IMEI }],
];

// Every test in this file runs in the sandbox: a failing hook fails them all.
before(() => {
    assertSandboxed(CONFIG_DIR);
    assert.equal(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

describe("each read goes out the way Zalo expects it", () => {
    for (const [name, args, key, path, method, body] of CASES) {
        it(`${name} ${JSON.stringify(args)}`, async () => {
            const h = harness();
            await callRead(h.api, name, args);
            assert.equal(h.calls.length, 1);
            const [c] = h.calls;
            assert.equal(c.origin, host(key));
            assert.equal(c.path, path);
            assert.equal(c.method, method);
            assert.equal(c.query.zpw_ver, "694");
            assert.equal(c.query.zpw_type, "30");
            if (body === null) {
                assert.equal(c.query.params, undefined, "this call carries no params");
                assert.equal(c.form, null);
            } else if (typeof body === "string") {
                assert.equal(decodeAES(SESSION_KEY, c.query.params), body);
            } else {
                assert.deepEqual(sent(c), body);
            }
        });
    }

    it("covers every read in the table (a new read needs a case)", () => {
        const covered = new Set(CASES.map((c) => c[0]));
        const missing = [...READ_NAMES.filter((n) => !covered.has(n))].filter(
            (n) =>
                ![
                    // POSTs with the params in the query: see "the recent items of a gallery" below.
                    "group-media-recent",
                    "mydocs-media-recent",
                    "check-update",
                    "server-settings",
                    "voice-transcript",
                    "account-status",
                    // tests/unit/translate.test.js
                    "translate",
                ].includes(n),
        );
        assert.deepEqual(missing, []);
    });

    it("account-status is composed: it answers from several reads of its own, and says which one failed", async () => {
        const h = harness();
        const api = {
            ...h.api,
            getOwnId: () => "1000000000000000099",
            fetchAccountInfo: async () => ({
                profile: { bizPkg: { pkgId: 1, pkgName: { EN: "zBusiness Basic" }, expired: 0 } },
            }),
        };
        const out = await callRead(api, "account-status", {});
        assert.equal(out.zbusiness.pkgId, 1);
        assert.equal(out.zbusiness.name, "zBusiness Basic");
        assert.ok(
            out.problems.some((p) => /zcld/.test(p.source)),
            "the zCloud reads failed offline and are named",
        );
        assert.equal(READS["account-status"].host, "local");
    });

    it("voice-transcript is local: it reads what the listener recorded, sends nothing, and builds no request", async () => {
        const h = harness();
        const api = { ...h.api, getOwnId: () => "1000000000000000099" };
        const out = await callRead(api, "voice-transcript", {});
        assert.deepEqual(out, [], "nothing recorded yet for the sandbox account");
        assert.equal(h.calls.length, 0, "nothing was sent to Zalo");
        assert.equal(await callRead(api, "voice-transcript", { reqId: "nope" }), null);
        assert.throws(() => buildRead(h.api, "voice-transcript", {}), /local read/);
        assert.equal(READS["voice-transcript"].host, "local");
    });

    it("check-update is a plain unencrypted query on the auth host", async () => {
        const h = harness();
        await callRead(h.api, "check-update");
        const [c] = h.calls;
        assert.equal(c.origin, "https://wpa.chat.zalo.me");
        assert.equal(c.path, "/api/login/chkUpdate");
        assert.equal(c.method, "GET");
        assert.equal(c.query.imei, IMEI);
        assert.equal(c.query.type, "30");
        assert.equal(c.query.client_version, "694");
        assert.equal(c.query.params, undefined);
    });

    it("server-settings is a GET on the auth host with no params", async () => {
        const h = harness();
        await callRead(h.api, "server-settings");
        const [c] = h.calls;
        assert.equal(c.origin, "https://wpa.chat.zalo.me");
        assert.equal(c.path, "/api/login/setting");
        assert.equal(c.query.params, undefined);
    });
});

describe("the galleries", () => {
    const item = (id, over = {}) =>
        `{"id":${id},"global_msg_id":4123456789012345678,"client_msg_id":"1","owner_id":3000000000000000002,` +
        `"type":"media","sub_type":2,"src_url":"https://files.test.invalid/v","thumb_url":"https://files.test.invalid/t",` +
        `"file_size":"10","duration":5,"created_time":"1700000000000"${over}}`;
    const raw = (text) =>
        response({ error_code: 0, error_message: "", data: encodeAES(SESSION_KEY, `{"error_code":0,"data":${text}}`) });

    it("names an item's fields as a message's, its long ids exact", async () => {
        const h = harness(() => raw(`{"items":[${item(9, "")}],"has_more":0,"last_id":9}`));
        const { data } = await callReadAll(h.api, "group-media", { groupId: "555" });
        // Red when the reply is parsed plainly: the message id comes out rounded.
        assert.deepEqual(data.items, [
            {
                mediaId: "9",
                msgId: "4123456789012345678",
                cliMsgId: "1",
                senderId: "3000000000000000002",
                kind: "video",
                name: null,
                url: "https://files.test.invalid/v",
                thumbUrl: "https://files.test.invalid/t",
                fileSize: 10,
                ext: null,
                width: null,
                height: null,
                duration: 5,
                timestamp: 1700000000000,
            },
        ]);
        assert.equal(data.hasMore, false);
    });

    it("is read page after page to its end, from the last id of each page", async () => {
        const h = harness((c) =>
            sent(c).last_id
                ? raw(`{"items":[${item(8, "")}],"has_more":0,"last_id":8}`)
                : raw(`{"items":[${item(9, "")}],"has_more":1,"last_id":9}`),
        );
        const { data, paging } = await callReadAll(h.api, "mydocs-media", { kind: "media" });
        assert.deepEqual(
            data.items.map((i) => i.mediaId),
            ["9", "8"],
        );
        assert.equal(paging.pages, 2);
        assert.equal(sent(h.calls[1]).last_id, "9");
    });

    it("the recent items of a gallery: a POST with the sealed params in the query and no body", async () => {
        const h = harness(() => raw(`[${item(9, "")}]`));
        const r = await callRead(h.api, "group-media-recent", { groupId: "g555" });
        await callRead(h.api, "mydocs-media-recent", { limit: 5 });
        assert.equal(r.items[0].mediaId, "9");
        const [group, docs] = h.calls;
        assert.equal(group.method, "POST");
        assert.equal(group.path, "/api/mediastore/preview");
        assert.equal(group.form, null);
        const plain = (c) => JSON.parse(decodeAES(SESSION_KEY, c.query.params));
        assert.deepEqual(plain(group), { limit: 50, group_id: "555", imei: IMEI });
        assert.equal(docs.path, "/api/media/oneone/preview");
        assert.deepEqual(plain(docs), { limit: 5 });
    });

    it("refuses a kind Zalo has not, before any request", async () => {
        const h = harness();
        await assert.rejects(callRead(h.api, "mydocs-media", { kind: "voice" }), /media, file, link/);
        assert.equal(h.calls.length, 0);
    });
});

describe("what a read returns and refuses", () => {
    it("reads a plain reply of the login host as it is, with no decryption", async () => {
        const h = harness(() =>
            response({ error_code: 0, error_message: "Successful.", data: { seasonalEffect: { type: 3 } } }),
        );
        assert.deepEqual(await callRead(h.api, "server-settings"), { seasonalEffect: { type: 3 } });
    });

    it("takes 1001 from check-update as an answer (no update information), and any other code as an error", async () => {
        const none = harness(() => response({ error_code: 1001, error_message: "Item not found", data: null }));
        assert.equal(await callRead(none.api, "check-update"), null);
        const bad = harness(() => response({ error_code: 7, error_message: "refused", data: null }));
        const e = await callRead(bad.api, "check-update").catch((err) => err);
        assert.ok(e instanceof ReadError);
        assert.equal(e.code, 7);
        const other = harness(() => response({ error_code: 1001, error_message: "Item not found", data: null }));
        const e2 = await callRead(other.api, "server-settings").catch((err) => err);
        assert.ok(e2 instanceof ReadError, "1001 is only an answer where the table says so");
    });

    it("returns the reply's data, decrypted with the session key", async () => {
        const h = harness(() => sessionOk({ items: [1, 2, 3] }));
        assert.deepEqual(await callRead(h.api, "blocklist"), { items: [1, 2, 3] });
    });

    it("fails with Zalo's own error when the reply is one", async () => {
        const h = harness(() => response({ error_code: 114, error_message: "no way" }));
        const e = await callRead(h.api, "blocklist").catch((err) => err);
        assert.ok(e instanceof Error);
        assert.match(e.message, /no way/);
    });

    it("refuses an unknown read, and a missing argument, before sending anything", async () => {
        const h = harness();
        await assert.rejects(callRead(h.api, "no-such-read"), ReadUsageError);
        await assert.rejects(callRead(h.api, "profile-extra", {}), /needs "id"/);
        await assert.rejects(callRead(h.api, "last-messages", {}), /needs "items"/);
        await assert.rejects(callRead(h.api, "gif-search", { keyword: "" }), /needs "keyword"/);
        assert.equal(h.calls.length, 0);
    });

    it("says when the account's service map lacks the host", async () => {
        const h = harness();
        delete h.api.zpwServiceMap.group_board;
        await assert.rejects(
            callRead(h.api, "pin-list", { groupId: "g555", boardVersion: 5 }),
            /no "group_board" host/,
        );
        assert.equal(h.calls.length, 0);
    });

    it("buildRead shows the request without sending it", () => {
        const h = harness();
        const r = buildRead(h.api, "profile-rank", { id: "u1" });
        assert.equal(r.method, "GET");
        assert.match(r.url, /api\/social\/profile\/getrank/);
        assert.equal(h.calls.length, 0);
    });
});

describe("the table", () => {
    it("is read-only: no path of it names a state change", () => {
        const writes =
            /\/(update|remove|delete|create|send|seen|delivered|undo|manage|kickout|submit|add|accept|reject|logout|upload)\b/i;
        for (const [name, d] of Object.entries(READS)) {
            assert.doesNotMatch(d.path, writes, `${name} (${d.path}) looks like a write`);
            assert.ok(["get", "post", "query", undefined].includes(d.method), name);
        }
    });

    it("names only hosts the service map has, and documents every argument it requires", () => {
        for (const [name, d] of Object.entries(READS)) {
            assert.ok(d.host === "auth" || d.host === "local" || SERVICE_KEYS.has(d.host), `${name}: host ${d.host}`);
            assert.ok(d.what.length > 10, `${name} says what it is`);
            for (const a of d.args) assert.ok(a.desc.length > 3, `${name}.${a.name} is described`);
        }
    });

    it("describes itself for a person or an agent", () => {
        const all = describeReads();
        assert.equal(all.length, READ_NAMES.length);
        const rank = all.find((r) => r.name === "profile-rank");
        assert.deepEqual(rank.args, [{ name: "id", type: "string", required: true, desc: "user id" }]);
        assert.equal(rank.verified, true);
        // Every read was seen answering on a live account, but the ones named here, which say so (`verified: false`)
        // until one did.
        assert.deepEqual(
            all.filter((r) => r.verified !== true).map((r) => r.name),
            [
                "emoji-status-friends",
                "group-media",
                "group-media-recent",
                "mydocs-media",
                "mydocs-media-recent",
                "sticker-ai",
                "sticker-categories",
                "sticker-effect",
                "translate",
            ],
        );
    });
});
