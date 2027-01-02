/**
 * The MCP action tools (src/mcp/action-tool.js, src/mcp/actions-*.js): zalo_conversation, zalo_profile,
 * zalo_auto_reply, zalo_quick_message, zalo_catalog, zalo_bank, zalo_cloud, zalo_sticker, zalo_link, and the actions
 * zalo_friend and zalo_group gained with them.
 *
 * Every action is driven through the real registered tool, its input parsed by the tool's own schema as the MCP SDK
 * parses it, against a fake session that records each call. What is asserted for each action:
 * - a happy path reaches the session call its CLI command makes (or Zalo's transport, for the actions built on it);
 * - a call missing what the action needs, or carrying an input the tool does not take, is refused and calls nothing;
 * - an action Zalo asks about first is refused without `confirm` (agent mode), previews with `dryRun`, and acts
 *   with `confirm`, as the guard's GUARDS table says.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { initDb, insertMessage, upsertCloudItem, upsertThread } from "../../src/core/db.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { sealSession } from "../../src/zalo/kernel/cipher.js";
import { GUARDS } from "../../src/core/confirm-guard.js";
import { CONVERSATION_ACTIONS } from "../../src/mcp/actions-conversation.js";
import { PROFILE_ACTIONS } from "../../src/mcp/actions-profile.js";
import {
    AUTO_REPLY_ACTIONS,
    BANK_ACTIONS,
    CATALOG_ACTIONS,
    QUICK_MESSAGE_ACTIONS,
} from "../../src/mcp/actions-business.js";
import { CLOUD_ACTIONS, LINK_ACTIONS, STICKER_ACTIONS } from "../../src/mcp/actions-media.js";
import { FRIEND_EXTRA_ACTIONS, GROUP_EXTRA_ACTIONS, PERSONS_ONLY } from "../../src/mcp/actions-social.js";
import { resetHiddenChatsRegistry } from "../../src/core/hidden-chats.js";
import { SecurePage, setSecurePage } from "../../src/core/secure-page.js";
import { createMcpStageRunners } from "../../src/mcp/sync-stages.js";
import { GROUP_SETTING_FIELDS } from "../../src/zalo/custom/group-settings.js";

const OWN = "100";
/** Zalo's get-all answer for an account whose hidden-chat PIN is 1234 (the hash is md5 of the PIN; a test value). */
const HIDDEN_WITH_PIN = { getHiddenConversations: { pin: "81dc9bdb52d04dc20036dbd8313ed055", threads: [] } };
/** A deployment that takes the PIN as an input (allowPinArgument), for the rows that need one. */
const PIN_INPUT = { allowPinArgument: true };
const PEER = "777";
const GROUP = "555";
const KEY = Buffer.alloc(16, 0x22).toString("base64");
const ROOT = mkdtempSync(join(tmpdir(), "zalo-mcp-actions-"));
const IMAGE = join(ROOT, "photo.png");

let db;
before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    writeFileSync(IMAGE, "not really a png");
    db = initDb(join(ROOT, "zalo.sqlite"));
    // One incoming message the listener cached, for 'read' to anchor its seen receipt on.
    upsertThread({ threadId: "779", type: "dm", name: "Lan", lastUpdate: 1 });
    // The peer the friend actions act on is this account's (src/core/known-ids.js refuses an id it never saw).
    upsertThread({ threadId: PEER, type: "dm", name: "Peer", lastUpdate: 1 });
    insertMessage({
        msgId: "9001",
        threadId: "779",
        senderId: "779",
        senderName: "Lan",
        text: "hi",
        timestamp: 1_750_000_000_000,
        type: "text",
        raw_data: JSON.stringify({ cliMsgId: "8001", msgType: "webchat" }),
    });
});
after(() => {
    try {
        db?.close();
    } catch {
        /* already closed */
    }
    rmSync(ROOT, { recursive: true, force: true });
});

/**
 * A fake session. A method call is recorded in `calls` and answered from `answers` (a value, an Error to throw, or a
 * function of the arguments). The actions built on Zalo's transport (pin, archive, the seen receipt, group settings,
 * invite info) reach `polyfill`, recorded in `http` and answered with `answers.http`.
 */
function fakeApi(answers = {}) {
    const calls = [];
    const http = [];
    const ctx = {
        secretKey: KEY,
        imei: "test-imei-0000",
        uid: OWN,
        userAgent: "offline-test",
        language: "vi",
        API_VERSION: 694,
        API_TYPE: 30,
        options: {
            logging: false,
            async polyfill(url, init = {}) {
                http.push({ url: String(url), method: init.method || "GET" });
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => null },
                    json: async () => ({
                        error_code: 0,
                        data: sealSession(KEY, JSON.stringify({ error_code: 0, data: answers.http ?? { ok: 1 } })),
                    }),
                };
            },
        },
    };
    const host = (name) => [`https://${name}.test.invalid`];
    const base = {
        getOwnId: () => OWN,
        getContext: () => ctx,
        zpwServiceMap: {
            conversation: host("conv"),
            label: host("label"),
            chat: host("chat"),
            group: host("group"),
            group_cloud_message: host("gcm"),
            friend: host("friend"),
            sticker: host("sticker"),
        },
    };
    const api = new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then" || prop === "listener") return undefined;
            return async (...args) => {
                calls.push({ method: prop, args });
                const a = answers[prop];
                if (a instanceof Error) throw a;
                return typeof a === "function" ? a(...args) : (a ?? {});
            };
        },
    });
    return { api, calls, http };
}

/** The real tools on a stand-in McpServer; `call` parses the input with the tool's schema first, as the SDK does. */
/** A daemon presence that admits every call and resumes on request (src/core/daemon-presence.js's shape). */
const PRESENCE_DOOR = {
    admit: async () => ({ release: () => {}, warming: null }),
    serve: async ({ action }) => ({ resumed: action === "resume", mode: "on-demand", state: "waking" }),
};

function tools({ api, config = {}, stateless = false, elicit } = {}) {
    const map = new Map();
    const server = {
        registerTool: (name, meta, handler) => map.set(name, { meta, handler }),
        ...(stateless && { statelessHttp: true }),
        ...(elicit && { server: elicit }),
    };
    registerTools(
        server,
        api,
        { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], markRead: () => 0, readCursor: () => 0 },
        { isWatched: () => true },
        { ...config },
        { ready: true, get: () => null, search: () => [] },
        ROOT,
        undefined,
        undefined,
        // The daemon's presence, as a door that lets every call in (zalo_profile presence_resume asks it to resume).
        { presence: PRESENCE_DOOR },
    );
    const call = async (name, args) => {
        const { meta, handler } = map.get(name);
        const res = await handler(meta.inputSchema.parse(args), {});
        const text = res.content[0].text;
        return { res, isError: res.isError === true, body: res.isError ? null : JSON.parse(text), text };
    };
    return { map, call };
}

/** What each tool's happy path sends, and the session method (or "http") that proves it reached Zalo. */
const HAPPY = {
    zalo_conversation: [
        ["pinned", {}, "getPinConversations", { getPinConversations: { conversations: [`g${GROUP}`, "m1"] } }],
        ["pin", { threadId: GROUP, threadType: "group" }, "http"],
        ["unpin", { threadId: PEER }, "http"],
        ["archived", {}, "getArchivedChatList"],
        ["archive", { threadId: PEER }, "http", { getArchivedChatList: { version: 3 } }],
        ["unarchive", { threadId: GROUP, threadType: "group" }, "http", { getArchivedChatList: { version: 3 } }],
        ["muted", {}, "getMute", { getMute: { chatEntries: [{ id: PEER, muteMode: 1, duration: -1 }] } }],
        ["mute", { threadId: PEER, durationSeconds: 3600 }, "setMute"],
        ["unmute", { threadId: PEER }, "setMute"],
        ["read", { threadId: "779" }, "removeUnreadMark"],
        ["seen", { threadId: "779" }, "http"],
        ["block_sharing", { threadId: PEER, enabled: true }, "http"],
        ["unread", { threadId: PEER }, "addUnreadMark"],
        ["hidden", {}, "getHiddenConversations"],
        ["hide", { threadIds: [PEER, "778"], pin: "1234" }, "setHiddenConversations", HIDDEN_WITH_PIN, PIN_INPUT],
        [
            "unhide",
            { threadIds: [PEER], confirm: true, pin: "1234" },
            "setHiddenConversations",
            HIDDEN_WITH_PIN,
            PIN_INPUT,
        ],
        ["hidden_pin", { pin: "1234", newPin: "4321" }, "updateHiddenConversPin", HIDDEN_WITH_PIN, PIN_INPUT],
        ["hidden_pin_reset", { confirm: true }, "resetHiddenConversPin"],
        ["auto_delete_status", {}, "getAutoDeleteChat"],
        ["auto_delete", { threadId: PEER, ttl: "7d" }, "updateAutoDeleteChat"],
        ["delete", { threadId: PEER, senderId: PEER, cliMsgId: "11", msgId: "12", confirm: true }, "deleteChat"],
        ["forget", { threadId: "4242", confirm: true }, null],
        ["typing", { threadId: GROUP, threadType: "group" }, "sendTypingEvent"],
        ["report", { threadId: PEER, reason: "fraud" }, "sendReport", { sendReport: { reportId: 9 } }],
    ],
    zalo_profile: [
        ["avatar", { filePath: IMAGE }, "changeAccountAvatar"],
        ["bio", {}, "fetchAccountInfo", { fetchAccountInfo: { profile: { status: "hi" } } }],
        [
            "update",
            { name: "Lan" },
            "updateProfile",
            { fetchAccountInfo: { profile: { displayName: "Lan", sdob: "01/02/2000", gender: 1 } } },
        ],
        ["settings", {}, "getSettings", { getSettings: { show_online_status: true } }],
        ["set", { setting: "online-status", value: 0 }, "updateSettings"],
        ["avatars", {}, "getAvatarList"],
        ["full_avatar", { userId: PEER }, "getFullAvatar"],
        ["avatar_url", { userIds: [PEER] }, "getAvatarUrlProfile"],
        ["delete_avatar", { photoIds: ["p1"], confirm: true }, "deleteAvatar"],
        ["reuse_avatar", { photoId: "p1" }, "reuseAvatar"],
        ["active", { enabled: false }, "updateActiveStatus"],
        ["lang", { language: "en" }, "updateLang"],
        ["devices", {}, "getListDevice"],
        ["usage", {}, null],
        ["presence_resume", { confirm: true }, null],
    ],
    zalo_auto_reply: [
        ["list", {}, "getAutoReplyList"],
        ["create", { content: "Away" }, "createAutoReply"],
        [
            "update",
            { autoReplyId: "5", content: "Back" },
            "updateAutoReply",
            {
                getAutoReplyList: {
                    item: [
                        { id: 5, enable: true, content: "Away", startTime: 1000, endTime: 2000, scope: 0, uids: [] },
                    ],
                },
            },
        ],
        ["delete", { autoReplyId: "5", confirm: true }, "deleteAutoReply"],
    ],
    zalo_quick_message: [
        ["list", {}, "getQuickMessageList"],
        ["add", { keyword: "hi", title: "Xin chào" }, "addQuickMessage"],
        [
            "update",
            { quickMessageId: "3", keyword: "hi", title: "Chào" },
            "updateQuickMessage",
            { getQuickMessageList: { items: [{ id: 3, keyword: "hi", type: 0, message: { title: "Xin chào" } }] } },
        ],
        ["remove", { quickMessageIds: ["3"], confirm: true }, "removeQuickMessage"],
        ["enable", {}, "updateSettings"],
        ["disable", {}, "updateSettings"],
    ],
    zalo_catalog: [
        ["list", {}, "getCatalogList"],
        ["create", { name: "Áo" }, "createCatalog"],
        [
            "rename",
            { catalogId: "c1", name: "Quần" },
            "updateCatalog",
            { getCatalogList: { items: [{ id: "c1", name: "Áo", catalog_photo: "" }], has_more: 0 } },
        ],
        ["delete", { catalogId: "c1", confirm: true }, "deleteCatalog"],
        ["products", { catalogId: "c1" }, "getProductCatalogList"],
        ["product", { productId: "p1" }, "getProductInfo"],
        [
            "add_product",
            { catalogId: "c1", name: "Áo", price: "150000", description: "Cotton" },
            "createProductCatalog",
        ],
        [
            "update_product",
            { catalogId: "c1", productId: "p1", name: "Áo", price: "1", description: "x" },
            "updateProductCatalog",
            { getProductInfo: { product_id: "p1", product_name: "Áo", product_photos: [], create_time: 1 } },
        ],
        ["delete_product", { catalogId: "c1", productIds: ["p1"], confirm: true }, "deleteProductCatalog"],
        ["upload_photo", { filePath: IMAGE }, "uploadProductPhoto"],
        ["register", { enabled: true }, "registerCatalog"],
    ],
    zalo_bank: [
        [
            "banks",
            { query: "vietcom" },
            "getListBank",
            {
                getListBank: {
                    banks: [{ bin: 970436, short_name: "VCB", name: "Vietcombank", logo: "https://example.com/v.png" }],
                },
            },
        ],
        ["accounts", {}, "getListBankAccount"],
        ["add", { bank: "vcb", accountNumber: "0123456789", holderName: "A" }, "createBankAccount"],
        ["update", { bankAccountId: "11", bank: "vcb", accountNumber: "1", holderName: "A" }, "updateBankAccount"],
        [
            "remove",
            { bankAccountId: "11", confirm: true },
            "deleteBankAccount",
            { getListBankAccount: { myBanks: [{ account_id: 11, default: true }] } },
        ],
    ],
    zalo_cloud: [
        ["summary", {}, null],
        ["plan", { includeGroups: true }, null],
        ["apply", { threadIds: ["4444"], confirm: true }, null],
    ],
    zalo_sticker: [
        ["search", { keyword: "mèo" }, "searchSticker", { searchSticker: [{ sticker_id: 7, cate_id: 8, type: 1 }] }],
        [
            "search",
            { keyword: "mèo", details: true },
            "searchSticker",
            { searchSticker: [{ sticker_id: 7, cate_id: 8, type: 1 }] },
        ],
        ["suggest", { keyword: "xin chào" }, "getStickers", { getStickers: [1, 2] }],
        ["detail", { stickerIds: ["1"] }, "getStickersDetail"],
        ["packs", {}, "http"],
        ["recent", {}, null],
        ["gifs", {}, "http"],
        ["gifs", { keyword: "mèo", offset: 10, limit: 20 }, "http"],
        [
            "pack",
            { packId: "9" },
            "getStickerCategoryDetail",
            { http: { id: 9, name: "Mèo" }, getStickerCategoryDetail: [{ id: 7, cateId: 9, type: 1 }] },
        ],
    ],
    zalo_link: [
        ["preview", { url: "https://example.com/a" }, "parseLink", { parseLink: { data: { title: "T" } } }],
        ["scan", { url: "https://example.com/a" }, "scanURL", { scanURL: { isSafe: true } }],
    ],
    zalo_friend: [
        ["online", {}, "getFriendOnlines"],
        ["remove", { userId: PEER, confirm: true }, "removeFriend"],
        ["block", { userId: PEER, confirm: true }, "blockUser"],
        ["blocked", {}, "http"],
        ["unblock", { userId: PEER }, "unblockUser"],
        ["last_online", { userId: PEER }, "lastOnline"],
        ["close", {}, "getCloseFriends", { getCloseFriends: [{ userId: PEER, displayName: "Lan" }] }],
        ["find_phones", { phones: ["0901234567"] }, "getMultiUsersByPhones"],
        ["qr", { userIds: [PEER] }, "getQR", { getQR: { [PEER]: "https://qr.test.invalid/1" } }],
        ["common_groups", { userIds: [PEER] }, "getRelatedFriendGroup"],
        ["biz", { userId: PEER }, "getBizAccount"],
        ["block_feed", { userId: PEER }, "blockViewFeed"],
    ],
    zalo_group: [
        ["avatar", { groupId: GROUP, filePath: IMAGE }, "changeGroupAvatar"],
        ["add_admin", { groupId: GROUP, userIds: [PEER] }, "addGroupDeputy"],
        ["remove_admin", { groupId: GROUP, userIds: [PEER], confirm: true }, "removeGroupDeputy"],
        ["transfer_owner", { groupId: GROUP, userId: PEER, confirm: true }, "changeGroupOwner"],
        ["block_member", { groupId: GROUP, userIds: [PEER], confirm: true }, "addGroupBlockedMember"],
        ["unblock_member", { groupId: GROUP, userIds: [PEER] }, "removeGroupBlockedMember"],
        ["blocked", { groupId: GROUP }, "getGroupBlockedMember"],
        ["community_check", { groupId: GROUP }, "getVerificationStatus", { getGroupInfo: ownedGroup }],
        ["verify_status", {}, "getVerificationStatus"],
        ["settings", { groupId: GROUP, settings: { lockCreatePoll: true } }, "http", { getGroupInfo: groupSetting }],
        // Only the owner disbands: the group is read first and this account owns it.
        ["disperse", { groupId: GROUP, confirm: true }, "disperseGroup", { getGroupInfo: ownedGroup }],
        ["pending", { groupId: GROUP }, "getPendingGroupMembers"],
        ["approve", { groupId: GROUP, userIds: [PEER] }, "reviewPendingMemberRequest"],
        ["reject_member", { groupId: GROUP, userIds: [PEER] }, "reviewPendingMemberRequest"],
        ["enable_link", { groupId: GROUP }, "enableGroupLink"],
        ["disable_link", { groupId: GROUP, confirm: true }, "disableGroupLink"],
        ["link_info", { groupId: GROUP }, "getGroupLinkDetail"],
        ["link_preview", { link: "https://zalo.me/g/abc" }, "getGroupLinkInfo"],
        ["join", { link: "https://zalo.me/g/abc" }, "joinGroupLink"],
        ["invite_boxes", {}, "getGroupInviteBoxList"],
        ["invite_info", { groupId: GROUP }, "http"],
        ["join_invite", { groupId: GROUP }, "joinGroupInviteBox"],
        ["delete_invite", { groupIds: [GROUP] }, "deleteGroupInviteBox"],
        ["invite_to", { userId: PEER, groupIds: [GROUP] }, "inviteUserToGroups"],
        ["members_info", { userIds: [PEER] }, "getGroupMembersInfo"],
    ],
};

/** The group as getGroupInfo returns it when this account (OWN) created it. */
function ownedGroup() {
    return { gridInfoMap: { [GROUP]: { groupId: GROUP, creatorId: OWN, totalMember: 1, memVerList: [`${OWN}_0`] } } };
}

/** A group's settings as getGroupInfo returns them: every field Zalo stores, all off. */
function groupSetting() {
    const setting = Object.fromEntries(GROUP_SETTING_FIELDS.map((k) => [k, 0]));
    return { gridInfoMap: { [GROUP]: { setting: { ...setting, joinAppr: 1 } } } };
}

/** Each tool's action table: the parity between the table and the HAPPY rows above is checked first. */
const TABLES = {
    zalo_conversation: CONVERSATION_ACTIONS,
    zalo_profile: PROFILE_ACTIONS,
    zalo_auto_reply: AUTO_REPLY_ACTIONS,
    zalo_quick_message: QUICK_MESSAGE_ACTIONS,
    zalo_catalog: CATALOG_ACTIONS,
    zalo_bank: BANK_ACTIONS,
    zalo_cloud: CLOUD_ACTIONS,
    zalo_sticker: STICKER_ACTIONS,
    zalo_link: LINK_ACTIONS,
    zalo_friend: FRIEND_EXTRA_ACTIONS,
    zalo_group: GROUP_EXTRA_ACTIONS,
};

describe("action tools: the tests cover every action", () => {
    it("runs inside the test sandbox", () => assertSandboxed(CONFIG_DIR));

    it("every tool: a happy path for each of its actions", () => {
        const uncovered = Object.entries(TABLES).flatMap(([tool, table]) => {
            const covered = new Set((HAPPY[tool] ?? []).map(([action]) => action));
            return (
                Object.keys(table)
                    // Only a person takes these, not this server's caller: tests/unit/community-upgrade.test.js.
                    .filter((a) => !covered.has(a) && !PERSONS_ONLY.includes(a))
                    .map((a) => `${tool} ${a}`)
            );
        });
        assert.deepEqual(uncovered, [], "actions without a happy path here");
    });

    it("every guarded row names a GUARDS key whose MCP name is this tool's action", () => {
        for (const [tool, table] of Object.entries(TABLES)) {
            for (const [action, def] of Object.entries(table)) {
                if (!def.guard) continue;
                const { key } = def.guard({ settings: {}, threadIds: [], userIds: [], photoIds: [] });
                assert.equal(GUARDS[key]?.mcp, `${tool} ${action}`, `${tool} ${action} -> ${key}`);
            }
        }
    });
});

for (const [tool, rows] of Object.entries(HAPPY)) {
    describe(`${tool}: happy paths`, () => {
        for (const [action, args, expect, answers, config] of rows) {
            it(`${action} reaches ${expect ?? "the local cache only"}`, async () => {
                // A hide must not leave its threads hidden for the tests after it.
                resetHiddenChatsRegistry();
                rmSync(join(ROOT, "hidden-threads.json"), { force: true });
                const fa = fakeApi(answers);
                const r = await tools({ api: fa.api, config }).call(tool, { action, ...args });
                assert.equal(r.isError, false, r.text);
                assert.equal(r.body.action, action);
                if (expect === "http") assert.ok(fa.http.length > 0, "a request reached the transport");
                else if (expect)
                    assert.ok(
                        fa.calls.some((c) => c.method === expect),
                        `${expect} was called`,
                    );
                else assert.deepEqual([fa.calls, fa.http], [[], []], "Zalo is not contacted");
                for (const banned of ["id", "uid", "messageId", "type"]) {
                    assert.equal(banned in r.body, false, `the reply carries no \`${banned}\``);
                }
            });
        }
    });

    it(`${tool}: every action is refused without what it needs, or with an input the tool does not take`, async () => {
        // One row per action; every failing row is listed, not just the first.
        const wrong = [];
        for (const [action] of rows) {
            const def = TABLES[tool][action];
            const fa = fakeApi();
            const t = tools({ api: fa.api });
            if (def.needs?.length) {
                const r = await t.call(tool, { action });
                if (r.isError !== true || !/is required for action=/.test(r.text)) {
                    wrong.push(`${action}: not refused without ${def.needs.join(", ")} (${r.text})`);
                }
            } else {
                const parsed = t.map.get(tool).meta.inputSchema.safeParse({ action, notAnInput: 1 });
                if (parsed.success !== false) wrong.push(`${action}: an unknown key is not refused`);
            }
            if (fa.calls.length || fa.http.length) wrong.push(`${action}: reached Zalo while refused`);
        }
        assert.deepEqual(wrong, []);
    });
}

/** Every guarded row: its happy args without `confirm`. */
const GUARDED = Object.entries(HAPPY).flatMap(([tool, rows]) =>
    rows
        // The guarded case only: 'settings' is asked about only when it turns join approval off (tested below).
        .filter(([action, args]) => TABLES[tool][action].guard && TABLES[tool][action].guard(args).applies !== false)
        .map(([action, args, , answers, config]) => {
            const rest = { ...args };
            delete rest.confirm;
            return [tool, action, rest, answers, config];
        }),
);

/**
 * What an action sent that changes something: the reads an action makes before its guard (disperse reads the group to
 * check this account owns it, src/core/group-departure.js) are left out.
 */
const READS_BEFORE_GUARD = new Set(["getGroupInfo"]);
const sentChanges = (fa) => [fa.calls.filter((c) => !READS_BEFORE_GUARD.has(c.method)), fa.http];

describe("guarded actions", () => {
    it("cover every GUARDS entry these action tables serve (settings has its own test below)", () => {
        const tested = new Set([...GUARDED.map(([t, a]) => `${t} ${a}`), "zalo_group settings"]);
        const served = Object.entries(TABLES).flatMap(([tool, table]) =>
            Object.keys(table)
                .filter((action) => !PERSONS_ONLY.includes(action))
                .map((action) => `${tool} ${action}`),
        );
        const want = Object.values(GUARDS)
            .map((g) => g.mcp)
            .filter((m) => served.includes(m));
        assert.deepEqual([...tested].sort(), want.sort());
        assert.equal(want.length, 20);
    });

    for (const [tool, action, args, answers, config] of GUARDED) {
        it(`${tool} ${action}: refused unconfirmed, previewed with dryRun, done with confirm`, async () => {
            let fa = fakeApi(answers);
            const refused = await tools({ api: fa.api }).call(tool, { action, ...args });
            assert.equal(refused.isError, true);
            assert.equal(JSON.parse(refused.text).confirmationRequired, true);
            assert.equal(JSON.parse(refused.text).action, `${tool} ${action}`);
            assert.deepEqual(sentChanges(fa), [[], []], "nothing is sent unconfirmed");

            fa = fakeApi(answers);
            const dry = await tools({ api: fa.api }).call(tool, { action, ...args, dryRun: true });
            assert.equal(dry.isError, false);
            assert.equal(dry.body.dryRun, true);
            assert.equal(dry.body.sent, false);
            assert.deepEqual(sentChanges(fa), [[], []], "a dry run sends nothing");

            fa = fakeApi(answers);
            const done = await tools({ api: fa.api, config }).call(tool, { action, ...args, confirm: true });
            assert.equal(done.isError, false, done.text);
            assert.equal(done.body.action, action);
        });
    }

    it("join_invite says whether the account is in the group or waits for an admin", async () => {
        const join = (answer) =>
            tools({ api: fakeApi({ joinGroupInviteBox: answer }).api }).call("zalo_group", {
                action: "join_invite",
                groupId: GROUP,
            });
        assert.equal((await join({})).body.status, "joined");
        const waits = await join(Object.assign(new Error("wait"), { code: 240 }));
        assert.equal(waits.isError, false);
        assert.deepEqual([waits.body.groupId, waits.body.status], [GROUP, "waiting_approval"]);
        const gone = await join(Object.assign(new Error("the invitation has expired"), { code: 228 }));
        assert.equal(gone.isError, true, "any other refusal is still one");
    });

    it("group settings asks only when it turns join approval off", async () => {
        const fa = fakeApi({ getGroupInfo: groupSetting });
        const off = await tools({ api: fa.api }).call("zalo_group", {
            action: "settings",
            groupId: GROUP,
            settings: { joinAppr: false },
        });
        assert.equal(off.isError, true);
        assert.match(JSON.parse(off.text).wouldDo, /turn off membership approval/);
        assert.deepEqual(fa.http, []);
        const on = await tools({ api: fa.api }).call("zalo_group", {
            action: "settings",
            groupId: GROUP,
            settings: { lockCreatePoll: true },
        });
        assert.equal(on.isError, false, on.text);
    });

    it("forget's dry run lists what would go, as `conv forget --dry-run` does", async () => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call("zalo_conversation", {
            action: "forget",
            threadId: "4242",
            dryRun: true,
        });
        assert.equal(r.body.dryRun, true);
        assert.deepEqual(r.body.conversations, [{ threadId: "4242" }]);
    });

    it("forget deletes the conversation's media folder and reports the files it removed", async () => {
        // Production: `zalo_conversation forget` removed the rows and said `files: 0`, leaving media/<threadId>/.
        const folder = join(getAccountDir(OWN), "media", "4243");
        mkdirSync(join(folder, "thumbs"), { recursive: true });
        const photo = join(folder, "photo.jpg");
        writeFileSync(photo, "photo");
        writeFileSync(join(folder, "photo_1.jpg"), "second attachment");
        writeFileSync(join(folder, "thumbs", "photo_thumb.jpg"), "thumb");
        upsertThread({ threadId: "4243", type: "dm", name: "Gone", lastUpdate: 1 });
        insertMessage({
            msgId: "9101",
            threadId: "4243",
            senderId: "4243",
            senderName: "Gone",
            text: "[photo]",
            timestamp: 1_750_000_000_000,
            type: "photo",
            raw_data: JSON.stringify({ cliMsgId: "8101" }),
            localPath: photo,
            has_attachment: true,
        });
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call("zalo_conversation", {
            action: "forget",
            threadId: "4243",
            confirm: true,
        });
        assert.equal(r.isError, false, r.text);
        assert.deepEqual([r.body.success, r.body.forgotten, r.body.messages, r.body.files], [true, 1, 1, 3], r.text);
        assert.equal(r.body.bytes, "photo".length + "second attachment".length + "thumb".length);
        assert.equal(existsSync(folder), false, "the conversation's media folder is left on disk");
    });

    it("dryRun on an action that is not asked about is refused, not ignored", async () => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call("zalo_group", {
            action: "add_admin",
            groupId: GROUP,
            userIds: [PEER],
            dryRun: true,
        });
        assert.equal(r.isError, true);
        assert.match(r.text, /dryRun previews only/);
        assert.deepEqual(fa.calls, [], "the admin was not added");
    });

    it("confirmMode off: a guarded action goes ahead without confirm", async () => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api, config: { confirmMode: "off" } }).call("zalo_friend", {
            action: "remove",
            userId: PEER,
        });
        assert.equal(r.isError, false, r.text);
        assert.ok(fa.calls.some((c) => c.method === "removeFriend"));
    });
});

describe("confirmMode human over the stateless HTTP transport", () => {
    let page;
    before(() => {
        // The page is mounted on an HTTP server in production; here only its tickets matter, so nothing listens.
        page = new SecurePage().configure({ accountId: OWN, localBaseUrl: "http://127.0.0.1:9" });
        setSecurePage(page);
        // The peers are this account's (a test above may have forgotten a conversation): known-ids.js.
        for (const id of [PEER, "778"]) upsertThread({ threadId: id, type: "dm", name: "Peer", lastUpdate: 1 });
    });
    after(() => setSecurePage(null));

    it("hands out a one-time approve page instead of asking, then acts on the approved ticket once", async () => {
        const asked = [];
        const elicit = {
            getClientCapabilities: () => ({ elicitation: { form: {}, url: {} } }),
            elicitInput: async (p) => {
                asked.push(p);
                return { action: "accept", content: { confirm: true } };
            },
        };
        const human = { confirmMode: "human" };
        const fa = fakeApi();
        const r = await tools({ api: fa.api, config: human, stateless: true, elicit }).call("zalo_friend", {
            action: "block",
            userId: PEER,
            confirm: true,
        });
        assert.equal(r.isError, true);
        const p = JSON.parse(r.text);
        assert.equal(p.confirmationRequired, true);
        assert.equal(p.statelessTransport, true);
        assert.match(p.secureUrl, /^http:\/\/127\.0\.0\.1:9\/zalo\/secure\/[A-Za-z0-9_-]{22}$/);
        assert.ok(Date.parse(p.ticketExpiresAt) > Date.now());
        assert.equal(p.secureUrl.endsWith(p.retryWith.ticket), true, "the ticket is the page's token");
        assert.deepEqual(asked, [], "no MCP question over a transport that cannot hear the answer");
        assert.deepEqual(fa.calls, []);

        // Before the owner answers, the ticket does not work.
        const early = await tools({ api: fa.api, config: human, stateless: true }).call("zalo_friend", {
            action: "block",
            userId: PEER,
            ticket: p.retryWith.ticket,
        });
        assert.equal(early.isError, true);
        assert.equal(JSON.parse(early.text).ticketRefused, "pending");
        assert.deepEqual(fa.calls, []);

        page.store.settle(page.store.lookup(p.retryWith.ticket).ticket, "approved");
        // A ticket approved for another target does not carry over.
        const other = await tools({ api: fa.api, config: human, stateless: true }).call("zalo_friend", {
            action: "block",
            userId: "778",
            ticket: p.retryWith.ticket,
        });
        assert.equal(JSON.parse(other.text).ticketRefused, "target");
        assert.deepEqual(fa.calls, []);
    });

    it("the approved ticket acts once; a second use is refused", async () => {
        const human = { confirmMode: "human" };
        const fa = fakeApi();
        const first = await tools({ api: fa.api, config: human, stateless: true }).call("zalo_friend", {
            action: "block",
            userId: PEER,
        });
        const ticket = JSON.parse(first.text).retryWith.ticket;
        page.store.settle(page.store.lookup(ticket).ticket, "approved");
        const done = await tools({ api: fa.api, config: human, stateless: true }).call("zalo_friend", {
            action: "block",
            userId: PEER,
            ticket,
        });
        assert.equal(done.isError, false, done.text);
        assert.ok(fa.calls.some((c) => c.method === "blockUser"));
        const again = await tools({ api: fakeApi().api, config: human, stateless: true }).call("zalo_friend", {
            action: "block",
            userId: PEER,
            ticket,
        });
        assert.equal(JSON.parse(again.text).ticketRefused, "used");
    });

    it("still asks over a stateful transport (stdio)", async () => {
        const asked = [];
        const elicit = {
            getClientCapabilities: () => ({ elicitation: { form: {} } }),
            elicitInput: async (p) => {
                asked.push(p);
                return { action: "accept", content: { confirm: true } };
            },
        };
        const fa = fakeApi();
        const r = await tools({ api: fa.api, config: { confirmMode: "human" }, elicit }).call("zalo_friend", {
            action: "block",
            userId: PEER,
        });
        assert.equal(r.isError, false, r.text);
        assert.equal(asked.length, 1);
        assert.ok(fa.calls.some((c) => c.method === "blockUser"));
    });
});

describe("action tools: specific refusals", () => {
    const refusedWith = async (tool, args, re) => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call(tool, args);
        assert.equal(r.isError, true, JSON.stringify(args));
        assert.match(r.text, re);
        assert.deepEqual([fa.calls, fa.http], [[], []]);
    };

    it("ids must be numeric", async () => {
        await refusedWith("zalo_friend", { action: "remove", userId: "bob", confirm: true }, /numeric/);
        await refusedWith("zalo_group", { action: "pending", groupId: "g555" }, /numeric/);
        await refusedWith("zalo_conversation", { action: "hide", threadIds: [PEER, "x"] }, /numeric/);
    });

    it("hide takes one thread type per call", async () => {
        upsertThread({ threadId: "556", type: "group", name: "G", lastUpdate: 1 });
        await refusedWith("zalo_conversation", { action: "hide", threadIds: [PEER, "556"] }, /mixes DMs and groups/);
    });

    it("hidden_pin is four digits; report's content goes only with reason other", async () => {
        await refusedWith("zalo_conversation", { action: "hidden_pin", newPin: "12a4" }, /4 digits/);
        // Without allowPinArgument a PIN input is refused, and nothing reaches Zalo past the hidden-list read.
        const fa = fakeApi(HIDDEN_WITH_PIN);
        const r = await tools({ api: fa.api }).call("zalo_conversation", {
            action: "unhide",
            threadIds: [PEER],
            confirm: true,
            pin: "1234",
        });
        assert.equal(r.isError, true);
        assert.match(r.text, /allowPinArgument/);
        assert.deepEqual(
            fa.calls.map((c) => c.method),
            ["getHiddenConversations"],
        );
        await refusedWith("zalo_conversation", { action: "report", threadId: PEER, reason: "other" }, /needs/);
        await refusedWith(
            "zalo_conversation",
            { action: "report", threadId: PEER, reason: "fraud", content: "x" },
            /only sent with/,
        );
    });

    it("delete takes all three anchor ids or none; forget takes threadId or orphans", async () => {
        await refusedWith(
            "zalo_conversation",
            { action: "delete", threadId: PEER, msgId: "1", confirm: true },
            /all three/,
        );
        await refusedWith("zalo_conversation", { action: "forget", confirm: true }, /threadId, or orphans/);
    });

    it("a missing local file, an unknown bank and an empty settings change are refused", async () => {
        await refusedWith("zalo_profile", { action: "avatar", filePath: join(ROOT, "nope.png") }, /File not found/);
        await refusedWith(
            "zalo_bank",
            { action: "add", bank: "nobank", accountNumber: "1", holderName: "A" },
            /Unknown/,
        );
        await refusedWith("zalo_group", { action: "settings", groupId: GROUP, settings: {} }, /nothing to change/);
        await refusedWith("zalo_profile", { action: "update" }, /at least one/);
    });

    it("a nested settings object takes only the known setting names", () => {
        const { map } = tools({ api: fakeApi().api });
        const schema = map.get("zalo_group").meta.inputSchema;
        assert.equal(
            schema.safeParse({ action: "settings", groupId: GROUP, settings: { lockEverything: true } }).success,
            false,
        );
    });
});

describe("action tools: what the replies say", () => {
    it("pinned skips Zalo's m1 entry; muted names each thread by threadId", async () => {
        const fa = fakeApi({
            getPinConversations: { conversations: [`g${GROUP}`, "m1"] },
            getMute: { chatEntries: [{ id: PEER, muteMode: 1, duration: -1 }], groupChatEntries: [{ id: GROUP }] },
        });
        const t = tools({ api: fa.api });
        assert.deepEqual((await t.call("zalo_conversation", { action: "pinned" })).body.conversations, [`g${GROUP}`]);
        const muted = (await t.call("zalo_conversation", { action: "muted" })).body.conversations;
        assert.deepEqual(
            muted.map((m) => [m.threadId, m.threadType]),
            [
                [PEER, "dm"],
                [GROUP, "group"],
            ],
        );
    });

    it("auto_delete sends the period in milliseconds; mute defaults to forever", async () => {
        const fa = fakeApi();
        const t = tools({ api: fa.api });
        await t.call("zalo_conversation", { action: "auto_delete", threadId: PEER, ttl: "7d" });
        await t.call("zalo_conversation", { action: "mute", threadId: PEER });
        assert.equal(fa.calls[0].args[0], 604800000);
        assert.equal(fa.calls[1].args[0].duration, -1);
    });

    it("devices never returns a companion's signed identity", async () => {
        const fa = fakeApi({
            getListDevice: {
                devices: { masterId: "m", companions: [{ id: 5, platform: 2, status: 1, encIdentity: "SECRET" }] },
            },
        });
        const r = await tools({ api: fa.api }).call("zalo_profile", { action: "devices" });
        assert.doesNotMatch(r.text, /SECRET/);
        assert.equal(r.body.companions[0].companionId, "5");
    });

    it("bank remove tells Zalo whether it was the default account, from the list", async () => {
        const fa = fakeApi({ getListBankAccount: { myBanks: [{ account_id: 11, default: true }] } });
        await tools({ api: fa.api }).call("zalo_bank", { action: "remove", bankAccountId: "11", confirm: true });
        assert.deepEqual(fa.calls.at(-1).args[0], { accountId: 11, isDefault: true });
    });

    it("read clears the unread mark and sends a seen receipt for the newest incoming cached message", async () => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call("zalo_conversation", { action: "read", threadId: "779" });
        assert.equal(r.isError, false, r.text);
        assert.deepEqual(r.body.seen.msgIds, ["9001"]);
        assert.ok(fa.calls.some((c) => c.method === "removeUnreadMark"));
        assert.ok(fa.http.length > 0, "the seen receipt reached the transport");
    });

    it("read with nothing cached to anchor on is refused, saying why", async () => {
        const fa = fakeApi();
        const r = await tools({ api: fa.api }).call("zalo_conversation", { action: "read", threadId: "4343" });
        assert.equal(r.isError, true);
        assert.match(r.text, /No incoming message/);
    });
});

describe("zalo_cloud apply", () => {
    it("takes the message ids zalo_get_history gives, and nothing that is not a number", () => {
        const schema = tools({ api: fakeApi().api }).map.get("zalo_cloud").meta.inputSchema;
        assert.equal(schema.safeParse({ action: "plan", msgIds: ["9100"] }).success, true);
        for (const bad of ["d", "91a", ""]) {
            assert.equal(schema.safeParse({ action: "plan", msgIds: [bad] }).success, false, bad);
        }
    });

    it("deletes the message behind each planned item for this account, as `cloud apply` does", async () => {
        upsertCloudItem({
            noiseId: "cloudA",
            threadId: "780",
            msgId: "9100",
            mediaSize: 2048,
            timestamp: 1_700_000_000_000,
            raw_data: { msgInfo: { msgType: "chat.photo", srcId: PEER, destType: 0, cliMsgId: "8100" } },
        });
        const t = (fa) => tools({ api: fa.api });
        let fa = fakeApi();
        const dry = await t(fa).call("zalo_cloud", { action: "apply", threadIds: ["780"], dryRun: true });
        assert.equal(dry.body.dryRun, true);
        assert.equal(dry.body.plan.listed, 1);
        assert.match(dry.body.wouldDo, /1 zCloud item/);
        assert.deepEqual(fa.calls, []);

        fa = fakeApi();
        const done = await t(fa).call("zalo_cloud", { action: "apply", threadIds: ["780"], confirm: true });
        assert.equal(done.isError, false, done.text);
        assert.equal(done.body.deleted, 1);
        // The message each item names is the core planner's (src/core/cloud-plan.js), deleted for this account only.
        assert.equal(fa.calls.length, 1);
        assert.equal(fa.calls[0].method, "deleteMessage");
        const [target, onlyMe] = fa.calls[0].args;
        assert.equal(onlyMe, true);
        assert.equal(target.threadId, "780");
        assert.equal(target.data.cliMsgId, "8100");
        assert.equal(target.data.uidFrom, PEER);
    });
});

describe("the MCP-run sync stages", () => {
    it("boards skips with nothing cached for the thread, and never needs the phone", async () => {
        const runners = createMcpStageRunners({ getApi: () => fakeApi().api, accountDir: ROOT });
        const r = await runners.boards({ threadId: "999999" });
        assert.equal(r.status, "skipped");
    });

    it("media reports what it fetched from the cache's pending attachments", async () => {
        const runners = createMcpStageRunners({ getApi: () => fakeApi().api, accountDir: ROOT });
        const stats = await runners.media({ limit: 1 });
        assert.equal(typeof stats.downloaded, "number");
        assert.equal(existsSync(join(ROOT, "media")) || stats.downloaded === 0, true);
    });
});

describe("zalo_group details", () => {
    const answers = {
        getGroupInviteBoxList: {
            total: 1,
            invitations: [
                {
                    groupInfo: { groupId: GROUP, name: "G", avt: "https://pic.example/g.jpg", totalMember: 12 },
                    inviterInfo: { id: PEER, dName: "Peer", avatar: "https://pic.example/p.jpg" },
                    expiredTs: 1_790_000_000_000,
                },
            ],
        },
        getPendingGroupMembers: {
            users: [
                { uid: "31", dpn: "A", avatar: "https://pic.example/1.jpg", user_submit: { uid: "32", dpn: "B" } },
                { uid: "33", dpn: "C" },
            ],
        },
    };
    const call = async (args) => (await tools({ api: fakeApi(answers).api }).call("zalo_group", args)).body;

    it("invite_boxes adds the group's picture and size, the inviter and the expiry, only when asked", async () => {
        const plain = await call({ action: "invite_boxes" });
        assert.deepEqual(Object.keys(plain.invitations[0]), ["groupId", "name", "inviterName"]);
        const { invitations } = await call({ action: "invite_boxes", details: true });
        assert.deepEqual(invitations[0], {
            ...plain.invitations[0],
            avatar: "https://pic.example/g.jpg",
            totalMember: 12,
            inviterId: PEER,
            inviterAvatar: "https://pic.example/p.jpg",
            expiresAt: "2026-09-21T14:13:20.000Z",
        });
    });

    it("invite_boxes marks an invitation to a community, by the rule of every other list", async () => {
        const kinds = [
            [2, 5],
            [1, 500],
            [0, 500],
            [0, 100],
            [undefined, 500],
        ];
        const invitations = kinds.map(([type, totalMember]) => ({
            groupInfo: { groupId: GROUP, name: "G", totalMember, type },
        }));
        const { api } = fakeApi({ getGroupInviteBoxList: { total: 5, invitations } });
        const { body } = await tools({ api }).call("zalo_group", { action: "invite_boxes", details: true });
        assert.deepEqual(
            body.invitations.map((i) => i.community),
            [true, undefined, true, undefined, undefined],
        );
        const plain = await tools({ api }).call("zalo_group", { action: "invite_boxes" });
        assert.equal("community" in plain.body.invitations[0], false);
    });

    it("blocked adds the picture, and info the ids and flags Zalo keeps", async () => {
        const more = {
            getGroupBlockedMember: { blocked_members: [{ id: PEER, dName: "P", avatar: "https://pic.example/p.jpg" }] },
            getGroupInfo: {
                gridInfoMap: { [GROUP]: { groupId: GROUP, subType: 2, e2ee: 0, setting: { addMemberOnly: 1 } } },
            },
        };
        const ask = async (args) => (await tools({ api: fakeApi(more).api }).call("zalo_group", args)).body;
        const blocked = { action: "blocked", groupId: GROUP };
        assert.equal("avatar" in (await ask(blocked)).members[0], false);
        assert.equal((await ask({ ...blocked, details: true })).members[0].avatar, "https://pic.example/p.jpg");
        const info = { action: "info", groupId: GROUP };
        assert.equal("subType" in (await ask(info)), false);
        const { globalId, subType, status, version, e2ee, approvalOn } = await ask({ ...info, details: true });
        assert.deepEqual([globalId, subType, status, version, e2ee, approvalOn], [null, 2, null, null, 0, true]);
    });

    it("pending adds the picture and who added the person, null when they asked themselves", async () => {
        const plain = await call({ action: "pending", groupId: GROUP });
        assert.equal("addedBy" in plain.users[0], false);
        const { users } = await call({ action: "pending", groupId: GROUP, details: true });
        assert.equal(users[0].avatar, "https://pic.example/1.jpg");
        assert.deepEqual(users[0].addedBy, { userId: "32", displayName: "B", alias: null, zaloName: "B" });
        assert.deepEqual([users[1].avatar, users[1].addedBy], [null, null]);
    });
});
