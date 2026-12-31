/**
 * The fields a conversation list row carries (src/core/conversation-list.js), the order of the list
 * (src/core/recent-conversations.js), and what zalo_list_conversations gives of them to whom.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    getConvState,
    getReadStates,
    initDb,
    insertMessage,
    recordReactionMark,
    recordReadWatermark,
    upsertConvState,
    upsertReaction,
    upsertThread,
} from "../../src/core/db.js";
import { PREVIEW_CHARS, conversationDetails, listMarks, previewOf } from "../../src/core/conversation-list.js";
import { noteProfiles } from "../../src/core/contact-names.js";
import { noteConversationState } from "../../src/core/conversation-state.js";
import { recentConversations } from "../../src/core/recent-conversations.js";
import { syncConvState } from "../../src/core/sync-v2/conv-state.js";
import { ThreadNameCache } from "../../src/mcp/thread-name-cache.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-conv-list-"));
const opened = [];
let n = 0;
beforeEach(() => opened.push(initDb(join(ROOT, `db${n++}.sqlite`))));
after(() => {
    for (const h of opened) h.close();
    rmSync(ROOT, { recursive: true, force: true });
});

const OWN = "100";
const msg = (msgId, over = {}) =>
    insertMessage({
        msgId,
        threadId: "7",
        senderId: "200",
        senderName: "Lan",
        text: `text ${msgId}`,
        timestamp: 1000 + Number(msgId.replace(/\D/g, "")),
        type: "text",
        raw_data: {},
        ...over,
    });
const details = (type = "group", over = {}) =>
    conversationDetails({ threadId: "7", type, ...over }, { ownId: OWN, read: getReadStates(["7"], OWN).get("7") });

describe("what a row says besides", () => {
    it("the conversation blocks sharing, and by whom", () => {
        const of = (blocked) => conversationDetails({ threadId: "7", type: "dm" }, { ownId: OWN, blocked });
        assert.deepEqual(of(new Map([["7", { byMe: true }]])).blockSharing, { on: true, byMe: true });
        assert.equal("blockSharing" in of(new Map()), false);
        assert.equal("blockSharing" in of(null), false);
    });

    it("its newest message is known but not cached", () => {
        msg("1");
        const of = (lastGlobalId, lastUpdate) => details("dm", { lastGlobalId, lastUpdate }).notSynced;
        assert.equal(of("9", 5000), true);
        assert.equal(of("1", 1001), undefined, "it is cached");
        assert.equal(of("9", 1001), undefined, "nothing newer than the cached one");
        assert.equal(of(null, 5000), undefined, "no message is named");
        assert.equal(of("0", 5000), undefined);
    });
});

describe("the message a row previews", () => {
    const row = (over) => ({
        msgId: "1",
        senderId: "200",
        senderName: "Lan",
        text: "hi",
        timestamp: 5,
        type: "text",
        ...over,
    });

    it("a removed one says how, and by which admin", () => {
        const gone = (raw) => previewOf([row({ type: "deleted", raw_data: JSON.stringify(raw) })], OWN);
        assert.equal(gone({ removedAs: "recall" }).removed, "recall");
        const admin = gone({ removedAs: "delete-for-everyone", removedBy: "55" });
        assert.deepEqual([admin.removed, admin.removedBy.userId], ["delete-for-everyone", "55"]);
    });

    it("one whose auto-delete time has passed shows no words; an encrypted one says it could not be read", () => {
        const ttl = row({ timestamp: 1000, raw_data: JSON.stringify({ ttl: 500 }) });
        assert.deepEqual([previewOf([ttl], OWN, 1500).text, previewOf([ttl], OWN, 1500).expired], ["expired", true]);
        assert.deepEqual([previewOf([ttl], OWN, 1499).text, previewOf([ttl], OWN, 1499).expired], ["hi", undefined]);
        const sealed = row({ text: "", raw_data: JSON.stringify({ undecryptable: true }) });
        assert.equal(previewOf([sealed], OWN).undecryptable, true);
    });

    it("names the people it tags as the account calls them now", () => {
        noteProfiles(new Map([["301", { userId: "301", zaloName: "Mai Anh", displayName: "Mai Anh" }]]));
        const tag = (uid, pos, len) => ({ uid, pos, len, type: 0 });
        const text = "@Mai and @Someone ask @all: ok @Nobody";
        const mentions = [tag("301", 0, 4), tag("302", 9, 8), tag("-1", 22, 4), tag("OPAQUE".padEnd(32, "0"), 31, 7)];
        const of = (raw) => previewOf([row({ text, raw_data: JSON.stringify(raw) })], OWN).text;
        assert.equal(of({ content: text, mentions }), "@Mai Anh and @Someone ask @All: ok @Nobody");
        assert.equal(of({ content: text }), text);
    });

    it("the newest one: who, whether it is ours, one line, when", () => {
        assert.deepEqual(previewOf([row({ text: "one\n  two " }), row({ msgId: "0" })], OWN), {
            msgId: "1",
            senderId: "200",
            senderName: "Lan",
            fromMe: false,
            type: "text",
            text: "one two",
            at: new Date(5).toISOString(),
        });
        assert.equal(previewOf([row({ senderId: OWN })], OWN).fromMe, true);
        assert.equal(previewOf([], OWN), null);
    });

    it("media without words is its type's name, a caption is kept, and a long text is cut", () => {
        assert.equal(previewOf([row({ type: "photo", text: "[Hình ảnh]" })], OWN).text, "photo");
        assert.equal(previewOf([row({ type: "voice", text: "" })], OWN).text, "voice");
        assert.equal(previewOf([row({ type: "photo", text: "at the beach" })], OWN).text, "at the beach");
        assert.equal(previewOf([row({ text: "[ok]" })], OWN).text, "[ok]", "somebody typed it");
        const long = previewOf([row({ text: "🙂".repeat(300) })], OWN).text;
        assert.equal([...long].length, PREVIEW_CHARS);
        assert.ok(long.endsWith("🙂…"));
    });

    it("a recalled message is shown as recalled; one deleted for this account and a live group line are passed over", () => {
        const gone = (removedAs) =>
            row({ msgId: "9", type: "deleted", text: "[deleted]", raw_data: JSON.stringify({ removedAs }) });
        assert.deepEqual(previewOf([gone("recall")], OWN).text, "recalled");
        assert.equal(previewOf([gone("delete-for-me"), row()], OWN).msgId, "1");
        assert.equal(previewOf([row({ msgId: "ge:7:5:leave", type: "group_event" }), row()], OWN).msgId, "1");
    });

    it("finds it past a whole page of messages that show nothing", () => {
        msg("1");
        for (let i = 2; i < 50; i++) msg(String(i), { type: "deleted", raw_data: { removedAs: "delete-for-me" } });
        assert.equal(details().lastMessage.msgId, "1");
    });
});

describe("unread, mentioned, pinned", () => {
    const at = (uid) => ({ raw_data: { mentions: [{ uid, pos: 0, len: 3 }] } });

    it("nothing known, nothing said", () => {
        assert.deepEqual(details(), {});
        msg("1");
        assert.deepEqual(Object.keys(details()), ["lastMessage"]);
    });

    it("an unread mention of the account or of everyone counts; a read, an own or another person's one does not", () => {
        msg("1", at(OWN));
        msg("2");
        recordReadWatermark({ threadId: "7", msgId: "1", ts: 1 });
        const seen = () => [details().unreadCount, details().mentioned];
        assert.deepEqual(seen(), [1, false], "the mention was read");
        msg("3", at("300"));
        msg("4", { ...at("-1"), senderId: OWN });
        assert.deepEqual(seen(), [2, false]);
        msg("5", at("-1"));
        assert.deepEqual(seen(), [3, true]);
        recordReadWatermark({ threadId: "7", msgId: "5", ts: 1 });
        msg("6", at(OWN));
        assert.deepEqual(seen(), [1, true]);
        assert.equal("mentioned" in details("dm"), false);
    });

    it("the marks of a row: which unread message names the account, and whether the person is a friend", () => {
        msg("1");
        recordReadWatermark({ threadId: "7", msgId: "1", ts: 1 });
        const marks = (type = "group", over = {}) =>
            listMarks({ threadId: "7", type }, { ownId: OWN, read: getReadStates(["7"], OWN).get("7"), ...over });
        msg("2");
        assert.deepEqual(marks(), {});
        msg("3", at("-1"));
        assert.deepEqual(marks(), { mention: { msgId: "3", kind: "all" } });
        msg("4", at(OWN));
        assert.deepEqual(marks(), { mention: { msgId: "4", kind: "me" } });
        assert.deepEqual(marks("dm", { isFriend: () => false }), { isFriend: false });
        assert.deepEqual(marks("dm", { isFriend: () => null }), {}, "no friend list was read");
    });

    it("the highest mark among the unread messages from others, whichever is the last", () => {
        const marks = () =>
            listMarks({ threadId: "7", type: "group" }, { ownId: OWN, read: getReadStates(["7"], OWN).get("7") });
        msg("1", { raw_data: { urgency: 2 } });
        recordReadWatermark({ threadId: "7", msgId: "1", ts: 1 });
        msg("2");
        assert.deepEqual(marks(), {});
        msg("3", { raw_data: { urgency: 1 } });
        msg("4", { senderId: OWN, raw_data: { urgency: 2 } });
        msg("5");
        assert.deepEqual(marks(), { urgent: "important" });
        msg("6", { raw_data: { urgency: 2 } });
        assert.deepEqual(marks(), { urgent: "urgent" });
        recordReadWatermark({ threadId: "7", msgId: "6", ts: 2 });
        assert.deepEqual(marks(), {});
    });

    it("the newest reaction to a message of the account, until it was seen on any device", () => {
        const marks = () =>
            listMarks({ threadId: "7", type: "group" }, { ownId: OWN, read: getReadStates(["7"], OWN).get("7") });
        const react = (msgId, userId, timestamp) =>
            upsertReaction({ msgId, threadId: "7", userId, icon: "/-heart", timestamp });
        msg("1", { senderId: OWN });
        msg("2");
        react("1", "200", 5000);
        assert.deepEqual(marks(), {}, "no push said it is new");
        recordReactionMark({ threadId: "7", column: "reactUnreadId", msgId: "90" });
        const reaction = { msgId: "1", userId: "200", name: null, icon: "/-heart", at: new Date(5000).toISOString() };
        assert.deepEqual(marks(), { reaction });
        react("2", "200", 6000);
        react("1", OWN, 7000);
        assert.deepEqual(marks(), { reaction }, "to its own messages, from others");
        recordReactionMark({ threadId: "7", column: "reactSeenId", msgId: "90" });
        assert.deepEqual(marks(), {});
        react("1", "300", 8000);
        recordReactionMark({ threadId: "7", column: "reactUnreadId", msgId: "91" });
        assert.equal(marks().reaction.userId, "300");
        recordReadWatermark({ threadId: "7", msgId: "2", ts: 9000 });
        assert.deepEqual(marks(), {}, "read what came later");
    });

    it("`answered`: a stranger this account wrote to, by a message here or as the phone's copy says", () => {
        const marks = (threadId, friend = false) =>
            listMarks({ threadId, type: "dm" }, { ownId: OWN, isFriend: () => friend });
        msg("1");
        assert.deepEqual(marks("7"), { isFriend: false });
        msg("2", { senderId: OWN });
        assert.deepEqual(marks("7"), { isFriend: false, answered: true });
        assert.deepEqual(marks("7", true), { isFriend: true }, "said of strangers only");
        upsertThread({ threadId: "8", type: "dm", name: "Lan", lastUpdate: 1, respondedByMe: true });
        assert.deepEqual(marks("8"), { isFriend: false, answered: true });
    });

    it("the count and the mention are answered by their indexes, without reading a message", () => {
        msg("1");
        recordReadWatermark({ threadId: "7", msgId: "1", ts: 1 });
        msg("2", at(OWN));
        const db = opened.at(-1);
        const seen = [];
        const { prepare } = db;
        db.prepare = function (sql) {
            seen.push(sql);
            return prepare.call(db, sql);
        };
        try {
            assert.equal(details().mentioned, true);
        } finally {
            delete db.prepare;
        }
        const plan = (sql, ...bound) =>
            db
                .prepare(`EXPLAIN QUERY PLAN ${sql}`)
                .all(...bound)
                .map((r) => r.detail)
                .join(" ");
        const count = seen.find((q) => q.includes("COUNT(*) FROM messages"));
        const mentions = seen.find((q) => q.includes('"mentions"'));
        assert.match(plan(count, OWN, '["7"]'), /COVERING INDEX idx_messages_unread \(threadId=\? AND <expr>>\?\)/);
        assert.match(plan(mentions, "7", 1n, OWN), /INDEX idx_messages_mentions \(threadId=\? AND <expr>>\?\)$/);
    });

    it("counts what is unread whatever its time: ids alone order it, own, removed and uncounted ones left out", () => {
        msg("10");
        recordReadWatermark({ threadId: "7", msgId: "10", ts: 1 });
        msg("9");
        msg("11", { timestamp: 1 });
        msg("12", { senderId: OWN });
        msg("13", { type: "deleted" });
        msg("14", { raw_data: { paramsExt: { countUnread: 0 } } });
        msg("live:15");
        msg("100");
        assert.equal(details().unreadCount, 2);
    });

    it("pinned is said only where it is known", () => {
        assert.equal(details("dm", { pinned: true }).pinned, true);
        assert.equal(details("dm", { pinned: false }).pinned, false);
        assert.equal("pinned" in details("dm"), false);
    });
});

describe("the order of the list", () => {
    const seed = () => {
        for (const [id, type, lastUpdate] of [
            ["1", "dm", 10],
            ["2", "group", 20],
            ["3", "dm", 30],
            ["4", "group", 40],
        ])
            upsertThread({ threadId: id, type, name: id, lastUpdate });
    };
    const ids = (...a) => recentConversations(...a).map((t) => t.threadId);

    it("pinned first, the last pinned on top, then the newest; a limit keeps the pinned ones", () => {
        seed();
        assert.deepEqual(ids(), ["4", "3", "2", "1"]);
        upsertConvState({ threadId: "2", pinned: true, pinnedAt: 500 });
        upsertConvState({ threadId: "1", pinned: true, pinnedAt: 400 });
        upsertConvState({ threadId: "4", pinned: false, pinnedAt: 900 });
        assert.deepEqual(ids(), ["2", "1", "4", "3"]);
        assert.deepEqual(ids(1), ["2", "1"]);
        assert.deepEqual(
            recentConversations().map((t) => t.pinned),
            [true, true, false, undefined],
        );
    });

    it("a sync puts the pins in the order of Zalo's list, the first on top", async () => {
        seed();
        upsertConvState({ threadId: "1", pinned: true, pinnedAt: 400 });
        const api = {
            getPinConversations: async () => ({ conversations: ["u1", "g2", "u3"] }),
            getUnreadMark: async () => ({ data: {} }),
        };
        await syncConvState({ api, now: 1000 });
        const at = Object.fromEntries(getConvState().map((s) => [s.threadId, s.pinnedAt]));
        // Red when a later entry of the list gets a later time: the list then shows upside down.
        assert.deepEqual(at, { 1: 1000, 2: 999, 3: 998 });
        assert.deepEqual(ids(), ["1", "2", "3", "4"]);
        await syncConvState({ api, now: 5000 });
        assert.equal(getConvState("1").pinnedAt, 1000, "the same order keeps its times");
    });
});

describe("zalo_list_conversations", () => {
    const list = async ({ nameCache, router, args = {} } = {}) => {
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            { getOwnId: () => OWN, getContext: () => ({}) },
            { getStats: () => [], getThreadType: () => "dm", readCursor: () => 0, ...(router && { router }) },
            { isWatched: () => true },
            {},
            nameCache ?? { ready: true, get: () => null, search: () => [] },
        );
        const { meta, handler } = map.get("zalo_list_conversations");
        const res = await handler(meta.inputSchema.parse(args), {});
        assert.notEqual(res.isError, true, res.content[0].text);
        return JSON.parse(res.content[0].text).conversations;
    };

    it("adds the picture and the member count the server already holds", async () => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        upsertThread({ threadId: "8", type: "group", name: "H", lastUpdate: 5 });
        msg("1");
        const nameCache = new ThreadNameCache();
        await nameCache.init({
            getAllGroups: async () => ({ gridVerMap: { 7: "1", 8: "1" } }),
            getGroupInfo: async () => ({
                gridInfoMap: {
                    7: { name: "G", totalMember: 12, avt: "https://cdn.example/g.jpg" },
                    8: { name: "H", avt: "" },
                },
            }),
            getAllFriends: async () => [],
        });
        const [g, h] = await list({ nameCache });
        assert.deepEqual([g.avatarUrl, g.memberCount, g.lastMessage.msgId], ["https://cdn.example/g.jpg", 12, "1"]);
        for (const k of ["avatarUrl", "memberCount", "lastMessage", "unreadCount", "mentioned", "pinned"])
            assert.equal(k in h, false, k);
    });

    it("the state of a conversation only when asked for, and only what is known", async () => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        const [plain] = await list();
        assert.equal("archived" in plain, false);
        const [unknown] = await list({ args: { include: ["state"] } });
        assert.equal("archived" in unknown, false, "the list was never read");
        noteConversationState({ threadId: "7", threadType: "group", archived: true, mutedUntil: -1 });
        const [known] = await list({ args: { include: ["state"] } });
        assert.deepEqual([known.archived, known.mutedUntil, "labels" in known], [true, -1, false]);
        assert.equal("archived" in (await list())[0], false);
    });

    it("a caller who may only see the name gets no message", async () => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        msg("1");
        const router = {
            access: (_who, _t, _need, o) => ({ ok: o?.listing === true }),
            isOwnerConnection: () => false,
            needsMessage: () => false,
        };
        noteConversationState({ threadId: "7", threadType: "group", archived: true });
        const [row] = await list({ router, args: { include: ["state"] } });
        assert.equal("archived" in row, false);
        assert.equal(row.threadId, "7");
        assert.equal("lastMessage" in row, false);
    });
});
