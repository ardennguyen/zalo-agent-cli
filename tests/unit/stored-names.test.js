/**
 * Names from the store (src/core/stored-names.js): a list and a page of messages answer without waiting for Zalo, and
 * what the store cannot name is asked beside the reply, once, by the rules of who may be asked again and when.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import {
    noteAliasSnapshot,
    noteProfiles,
    profileNamesFor,
    resetAliasBook,
    setAliasPersistence,
} from "../../src/core/contact-names.js";
import { refreshLiveMessageIdentities } from "../../src/core/live-store.js";
import {
    JOIN_MS,
    MISSING_REST_MS,
    OPENED_FRESH_MS,
    askNames,
    onNamesLearned,
    resetAskedNames,
    storedUserName,
    withStoredSenderNames,
} from "../../src/core/stored-names.js";
import { ThreadNameCache } from "../../src/mcp/thread-name-cache.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { resetLookupCoolDown } from "../../src/zalo/custom/user-info.js";

const PEER = "101";
const MEMBER = "102";
const GROUP = "303";
let path;
let seq = 0;

before(() => assertSandboxed(CONFIG_DIR));
beforeEach(() => {
    closeDb();
    resetAliasBook();
    resetAskedNames();
    resetLookupCoolDown();
    path = join(SANDBOX_CONFIG_DIR, `stored-names-${process.pid}-${seq++}.sqlite`);
    initDb(path);
});
afterEach(() => {
    resetAskedNames();
    resetLookupCoolDown();
    closeDb();
});

const zaloProfile = (id) => ({ userId: id, zaloName: `Zalo ${id}`, displayName: `Zalo ${id}` });
/** A session that records who was asked about; `reply` decides the answer. */
function session(reply = (ids) => ({ changed_profiles: Object.fromEntries(ids.map((id) => [id, zaloProfile(id)])) })) {
    const asked = [];
    return {
        asked,
        getAliasList: async () => assert.fail("no alias request"),
        getUserInfo: async (ids) => {
            asked.push([...ids]);
            return reply(ids);
        },
    };
}
const settled = () => new Promise((r) => setTimeout(r, JOIN_MS + 60));
const message = (msgId, senderId, threadId, over = {}) => ({
    msgId,
    threadId,
    senderId,
    senderName: `Carried ${senderId}`,
    text: "x",
    timestamp: 1000 + Number(msgId),
    type: "text",
    raw_data: {},
    ...over,
});
const tools = (api, nameCache = { get: () => null }) => {
    const handlers = new Map();
    registerTools({ registerTool: (n, _m, h) => handlers.set(n, h) }, api, {}, {}, {}, nameCache);
    return async (name, args) => JSON.parse((await handlers.get(name)(args)).content[0].text);
};

describe("a reply never waits for Zalo", () => {
    it("the list, a page of messages and a search answer while Zalo does not", async () => {
        const api = session(() => new Promise(() => {}));
        upsertThread({ threadId: PEER, type: "dm", name: "Stored Title", lastUpdate: 2 });
        upsertThread({ threadId: GROUP, type: "group", name: "Team", lastUpdate: 1 });
        insertMessage(message("1", PEER, PEER));
        insertMessage(message("2", MEMBER, GROUP));
        const cache = new ThreadNameCache();
        cache._ready = true;
        cache.set(PEER, { type: "dm", name: "Old" });
        noteAliasSnapshot(new Map([[PEER, "Biet Danh"]]));
        const call = tools(api, cache);

        const list = await call("zalo_list_conversations", { type: "all", limit: 10 });
        assert.equal(list.conversations.find((c) => c.threadId === PEER).name, "Biet Danh");
        assert.equal(list.namesPending, true, "the person's profile is being asked for");
        const page = await call("zalo_get_history", { threadId: GROUP, threadType: 1, limit: 10 });
        assert.equal(page.messages[0].senderDisplayName, `Carried ${MEMBER}`);
        assert.equal(page.namesPending, true);
        const found = await call("zalo_search_threads", { query: "biet", type: "dm" });
        assert.equal(found.results[0].threadId, PEER, "found by the alias the store holds now");
    });

    it("says nothing is pending, and asks nobody, once everyone is known", async () => {
        const api = session();
        upsertThread({ threadId: PEER, type: "dm", name: "Stored Title", lastUpdate: 2 });
        noteProfiles([zaloProfile(PEER)]);
        const list = await tools(api)("zalo_list_conversations", { type: "all", limit: 10 });
        assert.equal(list.conversations[0].name, `Zalo ${PEER}`);
        assert.equal("namesPending" in list, false);
        await settled();
        assert.deepEqual(api.asked, []);
    });
});

describe("which name", () => {
    it("alias, contact name, Zalo name, then the newest name the messages carried", () => {
        const name = () =>
            withStoredSenderNames(null, [
                message("1", MEMBER, GROUP, { senderName: "Older" }),
                message("2", MEMBER, GROUP, { senderName: "Newest" }),
            ]).messages[0].senderDisplayName;
        assert.equal(name(), "Newest");
        noteProfiles([zaloProfile(MEMBER)]);
        assert.equal(name(), `Zalo ${MEMBER}`);
        noteProfiles([{ ...zaloProfile(MEMBER), displayName: "Danh Ba" }]);
        assert.equal(name(), "Danh Ba");
        noteAliasSnapshot(new Map([[MEMBER, "Biet Danh"]]));
        assert.equal(name(), "Biet Danh");
        noteAliasSnapshot(new Map());
        assert.equal(name(), "Danh Ba", "a removed alias does not live on");
    });

    it("a profile read by a daemon names the person in the next process", () => {
        setAliasPersistence(true);
        noteProfiles([zaloProfile(PEER)]);
        closeDb();
        resetAliasBook();
        initDb(path);
        assert.deepEqual(storedUserName(PEER), { name: `Zalo ${PEER}`, source: "zalo" });
        assert.deepEqual(storedUserName(MEMBER), { name: MEMBER, source: "uid" });
    });
});

describe("who is asked", () => {
    it("everyone missing, once for all callers together, and who shows them is told", async () => {
        const api = session();
        const told = [];
        onNamesLearned((ids) => told.push(ids));
        assert.equal(askNames(api, [PEER, MEMBER]), true);
        assert.equal(askNames(api, [MEMBER, "104", "zb:x:1", ""]), true);
        await settled();
        assert.deepEqual(api.asked, [[PEER, MEMBER, "104"]]);
        assert.deepEqual(told, [[PEER, MEMBER, "104"]]);
        assert.equal(askNames(api, [PEER, MEMBER]), false);
    });

    it("the person of a 1-1 that is opened, again after five minutes", async () => {
        const api = session();
        noteProfiles([zaloProfile(PEER)]);
        let at = 1_000_000;
        const now = () => at;
        assert.equal(askNames(api, [PEER], { now }), false, "listed only: known, so not asked");
        assert.equal(askNames(api, [PEER], { opened: PEER, now }), true);
        await settled();
        at += OPENED_FRESH_MS - 1;
        assert.equal(askNames(api, [PEER], { opened: PEER, now }), false);
        at += 1;
        assert.equal(askNames(api, [PEER], { opened: PEER, now }), true);
        await settled();
        assert.equal(api.asked.length, 2);
    });

    it("nobody again within the hour after a refusal (221): the stored names stay", async () => {
        const api = session(() => {
            throw Object.assign(new Error("Too many requests"), { code: 221 });
        });
        noteProfiles([zaloProfile(PEER)]);
        let at = Date.now();
        const now = () => at;
        askNames(api, [MEMBER], { opened: PEER, now });
        await settled();
        assert.equal(api.asked.length, 1);
        assert.equal(storedUserName(PEER).name, `Zalo ${PEER}`);
        resetLookupCoolDown();
        at += MISSING_REST_MS - 1000;
        assert.equal(askNames(api, [MEMBER], { opened: PEER, now }), false);
        at += 1001;
        assert.equal(askNames(api, [MEMBER], { opened: PEER, now }), true);
    });

    it("a person whose profile Zalo does not give, not again within the hour", async () => {
        const api = session(() => ({}));
        askNames(api, [MEMBER]);
        await settled();
        assert.equal(askNames(api, [MEMBER]), false);
        assert.equal(profileNamesFor(MEMBER), null);
    });

    it("an incoming 1-1 message asks only when it carries another name than the store holds", async () => {
        const api = session((ids) => ({
            changed_profiles: Object.fromEntries(
                ids.map((id) => [id, { zaloName: "Ten Moi", displayName: "Ten Moi" }]),
            ),
        }));
        noteAliasSnapshot(new Map());
        noteProfiles([zaloProfile(PEER)]);
        const live = (dName) => ({ type: 0, threadId: PEER, isSelf: false, data: { uidFrom: PEER, dName } });
        assert.equal((await refreshLiveMessageIdentities(api, live(`Zalo ${PEER}`))).dmName, `Zalo ${PEER}`);
        assert.equal(api.asked.length, 0);
        assert.equal((await refreshLiveMessageIdentities(api, live("Ten Moi"))).dmName, "Ten Moi");
        assert.equal(api.asked.length, 1);
    });
});
