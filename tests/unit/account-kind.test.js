/**
 * What kind of account a 1-1 is with (src/core/account-kind.js), and what follows from it: My Documents, an Official
 * Account and a bot are neither friends nor strangers. Every id and name is made up.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { accountKind, accountKindFields, kindOfType, selfChatId } from "../../src/core/account-kind.js";
import { noteProfiles, resetAliasBook, setAliasPersistence } from "../../src/core/contact-names.js";
import { getGroupInfoWatched } from "../../src/core/group-exit.js";
import { notePictures, pictureOf } from "../../src/core/pictures.js";
import { listMarks } from "../../src/core/conversation-list.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import { isOAProfile } from "../../src/core/last-online.js";
import { JOIN_MS, onNamesLearned, resetAskedNames } from "../../src/core/stored-names.js";
import { strangerWarning } from "../../src/core/stranger-rank.js";
import { rememberFriends, sendTyping } from "../../src/core/typing.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { classifyLiveMessage } from "../../src/zalo/transfer-sync/message-types.js";
import { ZaloApiError } from "../../src/zalo/errors.js";
import { resetLookupCoolDown } from "../../src/zalo/custom/user-info.js";

const OWN = "1001";
const SELF_CHAT = "1002";
const PERSON = "2001";
const PAGE = "2002";
const VERIFIED = "2003";
const BOT = "2004";
const UNKNOWN = "2005";
const TYPES = { [PERSON]: 0, [PAGE]: 1, [VERIFIED]: 5, [BOT]: 8 };

let path;
let seq = 0;
const reopen = () => {
    closeDb();
    resetAliasBook();
    initDb(path);
};
const profile = (id, type) => ({ userId: id, zaloName: `Zalo ${id}`, displayName: `Zalo ${id}`, type });
const learn = () => noteProfiles(Object.entries(TYPES).map(([id, type]) => profile(id, type)));
/** A session that records what it was asked. */
function session({ loggedIn = true, users = {} } = {}) {
    const calls = [];
    return {
        calls,
        getOwnId: () => OWN,
        getContext: () => {
            if (!loggedIn) throw new Error("signing in again");
            return { loginInfo: { send2me_id: SELF_CHAT }, settings: { features: {} } };
        },
        sendTypingEvent: async (...args) => calls.push(["typing", ...args]),
        getUserInfo: async (ids) => {
            const list = [ids].flat().map(String);
            calls.push(["profiles", ...list]);
            return {
                changed_profiles: Object.fromEntries(list.map((id) => [id, users[id] ?? profile(id, TYPES[id])])),
            };
        },
    };
}

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
beforeEach(() => {
    resetAskedNames();
    resetLookupCoolDown();
    path = join(SANDBOX_CONFIG_DIR, `account-kind-${process.pid}-${seq++}.sqlite`);
    reopen();
    rememberFriends([{ userId: "3001" }]);
});
afterEach(() => {
    resetAskedNames();
    closeDb();
});
after(() => rememberFriends(null));

describe("the kind a profile's type says", () => {
    it("a person, an Official Account, a verified one, a bot; nothing for no type", () => {
        const kinds = (types) => types.map((t) => kindOfType(t).kind);
        assert.deepEqual(kinds([0, 1, 2, 5, 7]), ["person", "official", "official", "official", "official"]);
        assert.deepEqual(kinds([8, 9, 16]), ["bot", "bot", "bot"]);
        assert.deepEqual(kinds([undefined, null, "", "x"]), [null, null, null, null]);
        // The third binary digit from the left: 5 is 101, 6 is 110, 10 is 1010.
        assert.deepEqual(
            [0, 1, 3, 4, 5, 6, 7, 8, 10].filter((t) => kindOfType(t).verified),
            [5, 7, 10],
        );
    });

    it("an Official Account and a bot are asked about as pages, a person is not", () => {
        assert.deepEqual([{ type: 1 }, { type: 8 }, { type: 0 }, {}, null].map(isOAProfile), [
            true,
            true,
            false,
            false,
            false,
        ]);
    });
});

describe("the kind of an account", () => {
    it("My Documents by the login's id, whatever its profile says; the others by the last profile read", () => {
        const api = session();
        learn();
        noteProfiles([profile(SELF_CHAT, 0)]);
        assert.equal(accountKind(SELF_CHAT, { api }).kind, "myDocuments");
        assert.deepEqual(accountKindFields(PERSON, { api }), { accountKind: "person" });
        assert.deepEqual(accountKindFields(VERIFIED, { api }), { accountKind: "official", accountVerified: true });
        assert.deepEqual(accountKindFields(UNKNOWN, { api }), {}, "not known: nothing said");
        assert.deepEqual(accountKindFields(UNKNOWN, { api, profile: { type: 8 } }), { accountKind: "bot" });
    });

    it("lives through a restart, also while the session signs in again", () => {
        setAliasPersistence(true);
        learn();
        assert.equal(selfChatId(session()), SELF_CHAT);
        reopen();
        const kinds = [SELF_CHAT, PERSON, PAGE, BOT, UNKNOWN].map(
            (id) => accountKind(id, { api: session({ loggedIn: false }) }).kind,
        );
        assert.deepEqual(kinds, ["myDocuments", "person", "official", "bot", null]);
    });
});

describe("the picture of anybody a profile or group information passed by for", () => {
    const url = (name) => `https://cdn.example/${name}.jpg`;

    it("comes with every profile, whatever its kind, and lives through a restart", () => {
        setAliasPersistence(true);
        noteProfiles([PERSON, PAGE, BOT, SELF_CHAT].map((id) => ({ ...profile(id, TYPES[id]), avatar: url(id) })));
        reopen();
        assert.deepEqual(
            [PERSON, PAGE, BOT, SELF_CHAT, UNKNOWN].map((id) => pictureOf(id)),
            [url(PERSON), url(PAGE), url(BOT), url(SELF_CHAT), null],
        );
    });

    it("follows a newer one, goes with an empty one, and stays when a read says nothing of it", () => {
        notePictures([[PERSON, url("old")]]);
        assert.deepEqual(notePictures([[PERSON, url("new")]]), [PERSON]);
        noteProfiles([profile(PERSON, 0)]);
        assert.deepEqual(notePictures([[PERSON, "not an address"]]), []);
        assert.equal(pictureOf(PERSON), url("new"));
        notePictures([[PERSON, ""]]);
        assert.equal(pictureOf(PERSON), null);
    });

    it("a group's comes with its information, and is not a user's of the same number", async () => {
        const api = { getGroupInfo: async () => ({ gridInfoMap: { [PERSON]: { name: "G", fullAvt: url("group") } } }) };
        await getGroupInfoWatched(api, null, [PERSON]);
        assert.deepEqual([pictureOf(PERSON, { group: true }), pictureOf(PERSON)], [url("group"), null]);
    });

    it("stands in the conversation list for one who is no friend, with no request", async () => {
        noteProfiles([{ ...profile(PAGE, 1), avatar: url("page") }]);
        upsertThread({ threadId: PAGE, type: "dm", name: "Page", lastUpdate: 5 });
        const api = session();
        const tools = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) },
            api,
            { getStats: () => [], getThreadType: () => "dm", readCursor: () => 0 },
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [], avatarOf: () => null },
        );
        const { meta, handler } = tools.get("zalo_list_conversations");
        const [row] = JSON.parse((await handler(meta.inputSchema.parse({}), {})).content[0].text).conversations;
        assert.equal(row.avatarUrl, url("page"));
        assert.deepEqual(api.calls, []);
    });
});

describe("neither friend nor stranger", () => {
    it("a row of the list says the kind, and `isFriend` only of a person", () => {
        const api = session();
        learn();
        const marks = (threadId) => listMarks({ threadId, type: "dm" }, { ownId: OWN, api });
        assert.deepEqual(marks(SELF_CHAT), { accountKind: "myDocuments" });
        const place = { officialAccount: { groupMsg: null, topOut: null } };
        assert.deepEqual(marks(PAGE), { accountKind: "official", ...place });
        assert.deepEqual(marks(VERIFIED), { accountKind: "official", accountVerified: true, ...place });
        assert.deepEqual(marks(BOT), { accountKind: "bot" });
        assert.deepEqual(marks("zb:shop:77"), {});
        assert.deepEqual(marks(PERSON), { accountKind: "person", isFriend: false });
        assert.deepEqual(marks(UNKNOWN), { isFriend: false });
    });

    it("a row of an Official Account says what Zalo tells of its place in the list", () => {
        setAliasPersistence(true);
        learn();
        noteProfiles([{ ...profile(PAGE, 1), oaInfo: { group_msg: 1 } }]);
        // A shorter profile, as a friend list gives it, takes nothing back.
        noteProfiles([profile(PAGE, 1)]);
        const said = () => listMarks({ threadId: PAGE, type: "dm" }, { ownId: OWN, api: session() }).officialAccount;
        const store = (n, senderId, topOut) =>
            insertMessage({
                msgId: String(9000 + n),
                threadId: PAGE,
                senderId,
                text: "news",
                type: "text",
                timestamp: 1_750_000_000_000 + n,
                raw_data: classifyLiveMessage({ msgType: "webchat", content: "news", topOut }).raw,
            });
        assert.deepEqual(said(), { groupMsg: 1, topOut: null });
        store(1, PAGE, "1");
        store(2, OWN, "0");
        assert.deepEqual(said(), { groupMsg: 1, topOut: 1 }, "the account's own message says nothing of it");
        store(3, PAGE, "0");
        assert.deepEqual(said(), { groupMsg: 1, topOut: 0 });
        reopen();
        assert.deepEqual(said(), { groupMsg: 1, topOut: 0 }, "kept with the account");
    });

    it("`answered`: an Official Account the account wrote to, not one that only wrote, nor My Documents", () => {
        const api = session();
        learn();
        const wrote = (threadId, senderId, n) =>
            insertMessage({
                msgId: String(9100 + n),
                threadId,
                senderId,
                text: "hi",
                type: "text",
                timestamp: 1_750_000_000_000 + n,
            });
        const answered = (threadId) => listMarks({ threadId, type: "dm" }, { ownId: OWN, api }).answered;
        wrote(PAGE, PAGE, 1);
        assert.equal(answered(PAGE), undefined);
        wrote(PAGE, OWN, 2);
        assert.equal(answered(PAGE), true);
        assert.equal(answered(VERIFIED), undefined);
        wrote(SELF_CHAT, OWN, 3);
        assert.equal(answered(SELF_CHAT), undefined);
    });

    it("typing goes to the three, to an Official Account and a bot as to a page; still not to a stranger", async () => {
        const api = session();
        learn();
        const check = async (threadId) => (await sendTyping(api, { threadId, type: 0, ownId: OWN })).friendCheck;
        assert.equal(await check(SELF_CHAT), "myDocuments");
        assert.equal(await check(PAGE), "official");
        assert.equal(await check(BOT), "bot");
        assert.deepEqual(api.calls, [
            ["typing", SELF_CHAT, 0],
            ["typing", PAGE, 0, 5],
            ["typing", BOT, 0, 5],
        ]);
        await assert.rejects(check(PERSON), /not a friend/);
        await assert.rejects(check(UNKNOWN), /not a friend/);
        assert.equal(api.calls.length, 3);
    });

    it("no stranger's rank is asked for them", async () => {
        const api = new Proxy(session(), {
            get: (t, k) => t[k] ?? (() => assert.fail(`asked: ${String(k)}`)),
        });
        for (const type of [1, 8]) assert.deepEqual(await strangerWarning(api, UNKNOWN, { type }), {});
        assert.deepEqual(await strangerWarning(api, SELF_CHAT), {});
    });
});

describe("the MCP replies", () => {
    const tools = (api) => {
        const handlers = new Map();
        registerTools({ registerTool: (n, _m, h) => handlers.set(n, h) }, api, {}, {}, {}, { get: () => null });
        return async (name, args) => JSON.parse((await handlers.get(name)(args)).content[0].text);
    };
    const rawTools = (api) => {
        const handlers = new Map();
        registerTools({ registerTool: (n, _m, h) => handlers.set(n, h) }, api, {}, {}, {}, { get: () => null });
        return (name, args) => handlers.get(name)(args);
    };
    const settled = () => new Promise((r) => setTimeout(r, JOIN_MS + 60));

    it("a list with state asks once, together, for the kinds nobody said, and tells who shows them", async () => {
        const api = session();
        const told = [];
        onNamesLearned((ids) => told.push(...ids));
        for (const id of [PERSON, PAGE]) upsertThread({ threadId: id, type: "dm", name: `T${id}`, lastUpdate: 1 });
        // Named by a version that did not keep the type.
        noteProfiles([PERSON, PAGE].map((id) => ({ userId: id, zaloName: `Zalo ${id}` })));
        const list = async (args) =>
            Object.fromEntries(
                (await tools(api)("zalo_list_conversations", { type: "all", ...args })).conversations.map((c) => [
                    c.threadId,
                    c.accountKind,
                ]),
            );
        await list({});
        await settled();
        assert.deepEqual(api.calls, [], "without state nothing is asked");
        assert.deepEqual(await list({ include: ["state"] }), { [PERSON]: undefined, [PAGE]: undefined });
        await settled();
        assert.deepEqual(told.sort(), [PERSON, PAGE]);
        assert.deepEqual(await list({ include: ["state"] }), { [PERSON]: "person", [PAGE]: "official" });
        await settled();
        assert.equal(api.calls.length, 1);
    });

    it("a profile without a type is not asked for it again", async () => {
        const api = session({ users: { [UNKNOWN]: { userId: UNKNOWN, zaloName: "Zalo" } } });
        upsertThread({ threadId: UNKNOWN, type: "dm", name: "T", lastUpdate: 1 });
        for (let i = 0; i < 3; i++) {
            await tools(api)("zalo_list_conversations", { type: "all", include: ["state"] });
            await settled();
        }
        assert.equal(api.calls.length, 1);
    });

    it("zalo_lookup_user says until when the look-ups by phone are used up", async () => {
        const retryAt = 1_800_000_000_000;
        const api = session();
        const findUser = async () => {
            throw new ZaloApiError("limit", 312, { expireTs: retryAt });
        };
        const limited = new Proxy(api, { get: (t, k) => (k === "findUser" ? findUser : t[k]) });
        const r = await rawTools(limited)("zalo_lookup_user", { phone: "0900000000" });
        assert.equal(r.isError, true);
        assert.deepEqual(r.structuredContent, { code: 312, retryAt });
    });

    it("zalo_lookup_user says it", async () => {
        const r = await tools(session())("zalo_lookup_user", { userId: VERIFIED });
        assert.deepEqual([r.accountKind, r.accountVerified, r.abnormal], ["official", true, undefined]);
    });
});
