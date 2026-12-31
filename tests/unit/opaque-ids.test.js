/**
 * People a message from the phone names by the phone's own ids (src/core/opaque-ids.js): the tags, the author of a
 * quote and a contact card get the user id, also in rows stored before anybody knew whose the ids are, and the phone's
 * copy takes nothing away from a message that was received live.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
    askedInVain,
    closeDb,
    fillOpaqueSender,
    getMessageById,
    initDb,
    insertMessage,
    noteStoredOpaqueIds,
    openOpaqueIds,
    rememberOpaqueIds,
    replaceLiveGroupEventPlaceholder,
    storedOpaqueIdsNoted,
    userOfOpaqueId,
    wantOpaqueIds,
} from "../../src/core/db.js";
import { cachedReplyTo, cachedText, parseRawData } from "../../src/core/cached-message.js";
import { forwardMediaInfo } from "../../src/core/forward.js";
import { messageDetails, messageExtras } from "../../src/core/message-extras.js";
import { focusPage } from "../../src/core/focus-lists.js";
import { onWantedIds, takeWantedIds } from "../../src/core/opaque-ids.js";
import { conversationDetails } from "../../src/core/conversation-list.js";
import { storeGroupEventRow, storeHistoryMessage } from "../../src/core/live-store.js";
import { createStoreState, storeChunks, summarizeChunks } from "../../src/core/sync-v2/store-core.js";
import { findOpaqueIds, startDeferredNames } from "../../src/core/sync-v2/deferred-names.js";
import { classifyLiveMessage, classifySyncMessage } from "../../src/zalo/transfer-sync/message-types.js";

const OWN = "1000000000000000101";
const ANN = "1000000000000000102";
const BEN = "1000000000000000103";
const GROUP = "1000000000000000500";
/** The phone's id of a user, invented. */
const phoneId = (n) => `OPAQUE${String(n).padStart(26, "0")}`;
const TS = 1_750_000_000_000;
let seq = 0;
let db;

/** One message of the group as the phone hands it over: "@Ann hello" with a tag, in answer to a message. */
const copy = (n, { tag = phoneId(`${seq}2`), author = phoneId(`${seq}3`), ...more } = {}) => ({
    senderId: phoneId(`${seq}3`),
    clientId: String(TS + n),
    globalId: String(7_000_000_000_000 + n),
    msgStatus: 5,
    msgType: 0,
    timestamp: TS + n,
    content: "@Ann hello",
    meta: {
        attachsList: [],
        mentionsList: tag ? [{ uid: tag, pos: 0, len: 4, type: 0 }] : [],
        quote: author
            ? { ownerId: author, fromD: "Ben", cliMsgId: "9", globalMsgId: "8", msg: "before", attach: "", ts: TS }
            : undefined,
    },
    ...more,
});
/** The same message as it comes live. */
const live = (n, more = {}) => ({
    msgId: String(7_000_000_000_000 + n),
    cliMsgId: String(TS + n),
    msgType: "webchat",
    uidFrom: BEN,
    dName: "Ben",
    ts: String(TS + n),
    content: "@Ann hello",
    mentions: [{ uid: ANN, pos: 0, len: 4, type: 0 }],
    quote: { ownerId: BEN, fromD: "Ben", cliMsgId: "9", globalMsgId: "8", msg: "before", attach: "", ts: TS },
    ...more,
});
const put = (n, info, senderId) =>
    insertMessage({
        msgId: String(7_000_000_000_000 + n),
        threadId: GROUP,
        senderId,
        senderName: "Ben",
        text: info.text,
        type: info.type,
        timestamp: TS + n,
        raw_data: info.raw,
        has_attachment: info.hasAttachment,
    });
const putCopy = (n, o) => put(n, classifySyncMessage(copy(n, o)), phoneId(`${seq}3`));
const putLive = (n, o) => put(n, classifyLiveMessage(live(n, o)), BEN);
const row = (n) => getMessageById(String(7_000_000_000_000 + n));
const tagged = (n) => messageExtras(row(n)).mentions;
const users = (map) => async (_api, ids) =>
    new Map(ids.filter((id) => map[id]).map((id) => [id, { id: map[id], name: "" }]));

before(() => assertSandboxed(SANDBOX_CONFIG_DIR));
beforeEach(() => {
    takeWantedIds();
    db = initDb(join(SANDBOX_CONFIG_DIR, `opaque-ids-${++seq}.sqlite`));
});
afterEach(() => closeDb());
after(() => onWantedIds(null));

describe("a message from the phone", () => {
    it("names nobody until its ids are known, and then everybody, without being stored again", () => {
        putCopy(1);
        const stored = row(1).raw_data;
        assert.deepEqual(tagged(1), [{ start: 0, len: 4, userId: null }], "the tag is there, its person is not known");
        assert.equal(cachedReplyTo(row(1)).senderId, null);
        assert.deepEqual(takeWantedIds().sort(), [phoneId(`${seq}2`), phoneId(`${seq}3`)]);
        rememberOpaqueIds([
            [phoneId(`${seq}2`), ANN],
            [phoneId(`${seq}3`), BEN],
        ]);
        assert.deepEqual(tagged(1), [{ start: 0, len: 4, userId: ANN }]);
        assert.equal(cachedReplyTo(row(1)).senderId, BEN);
        assert.equal(row(1).raw_data, stored);
    });

    it("what somebody wrote stays as it is, also where it looks like such an id", () => {
        const tag = phoneId(`${seq}2`);
        const words = `@Ann ${tag}`;
        const message = copy(1, { content: words });
        message.meta.quote.msg = tag;
        put(1, classifySyncMessage(message), phoneId(`${seq}3`));
        rememberOpaqueIds([[tag, ANN]]);
        assert.equal(tagged(1)[0].userId, ANN);
        assert.equal(cachedText(row(1)), words);
        assert.equal(cachedReplyTo(row(1)).text, tag);
    });

    it("a restore keeps whose the ids are that it looked up, also those looked up after the rows were stored", async () => {
        const chunk = [{ partitionsList: [{ id: "group/x", messagesList: [copy(1)] }] }];
        const { senders } = summarizeChunks(chunk);
        assert.deepEqual(senders.sort(), [phoneId(`${seq}2`), phoneId(`${seq}3`)], "tags are looked up too");
        const plan = {
            threads: { "group/x": { threadId: GROUP, type: "group", authoritative: true, name: "G", cm: {} } },
            senders: {
                [phoneId(`${seq}2`)]: { id: phoneId(`${seq}2`), name: "" },
                [phoneId(`${seq}3`)]: { id: BEN, name: "Ben" },
            },
        };
        assert.equal((await storeChunks(chunk, plan, createStoreState())).saved, 1);
        assert.equal(cachedReplyTo(row(1)).senderId, BEN);
        assert.equal(tagged(1)[0].userId, null);
        fillOpaqueSender(phoneId(`${seq}2`), ANN, "Ann");
        assert.equal(tagged(1)[0].userId, ANN);
    });

    it("a tag of the account counts as one", () => {
        putCopy(1);
        const asks = () => focusPage("mentions", { ownId: OWN }).hits.length;
        assert.equal(asks(), 0);
        rememberOpaqueIds([[phoneId(`${seq}2`), OWN]]);
        assert.equal(asks(), 1);
    });

    it("a contact card names its user", () => {
        const card = phoneId(`${seq}4`);
        const attach = {
            action: "recommened.user",
            params: card,
            title: "Ann",
            description: "{}",
            thumb: "https://x.invalid/a",
        };
        // The phone sends a contact card as a link (12); 21 is a card of Zalo's own.
        putCopy(1, { msgType: 12, content: "", meta: { attachsList: [attach], mentionsList: [] } });
        assert.equal(messageDetails(row(1)).contact.userId, null);
        rememberOpaqueIds([[card, ANN]]);
        assert.equal(messageDetails(row(1)).contact.userId, ANN);
    });
});

describe("the phone's copy of a message that came live", () => {
    it("takes nothing away, adds what it alone has, and tells whose the ids are", () => {
        putLive(1, { specialMsgType: 2, st: 3, at: 9, cmd: 521, paramsExt: { countUnread: 0 } });
        putCopy(1);
        assert.deepEqual(tagged(1), [{ start: 0, len: 4, userId: ANN }]);
        assert.equal(cachedReplyTo(row(1)).senderId, BEN);
        const raw = parseRawData(row(1).raw_data);
        assert.deepEqual([raw.urgency, raw.countUnread, raw.st, raw.at, raw.cmd], [2, 0, 3, 9, 521]);
        assert.equal(raw.src, "listen");
        assert.equal(raw.msgStatus, 5);
        // Another message, only from the phone, by the same people.
        putCopy(2);
        assert.equal(tagged(2)[0].userId, ANN);
        assert.equal(cachedReplyTo(row(2)).senderId, BEN);
    });

    it("brings newer addresses of a file, and what only the phone says of it", () => {
        const href = (n) => `https://photo-stal-1.zdn.invalid/${n}.jpg`;
        const params = (hd) => JSON.stringify({ width: 10, height: 20, hd: href(hd) });
        const photo = { href: href("old"), thumb: href("t"), params: params("hd"), title: "" };
        put(1, classifyLiveMessage(live(1, { msgType: "chat.photo", content: photo, mentions: [] })), BEN);
        const attach = { href: href("new"), thumb: href("t2"), extInfo: '{"a":1}', params: params("hd2") };
        putCopy(1, { msgType: 3, content: "", meta: { attachsList: [attach], mentionsList: [] } });
        const [a] = parseRawData(row(1).raw_data).attachments;
        assert.equal(a.url, href("new"));
        const { content } = parseRawData(row(1).raw_data);
        assert.deepEqual([content.href, content.thumb], [href("new"), href("t2")], "a pin reads them there");
        const { info } = forwardMediaInfo(row(1));
        assert.deepEqual([info.oriUrl, info.thumbUrl, info.hdUrl], [href("new"), href("t2"), href("hd2")]);
        assert.deepEqual(a.extInfo, { a: 1 });
        assert.equal(a.width, 10);
        assert.equal(cachedReplyTo(row(1)).senderId, BEN);
    });

    it("replaces one that came without its text, and removes one removed on the phone", () => {
        put(1, { type: "text", text: "", raw: { src: "listen", undecryptable: true } }, BEN);
        putCopy(1);
        assert.equal(row(1).text, "@Ann hello");
        assert.equal(messageExtras(row(1)).undecryptable, undefined);
        putLive(2);
        putCopy(2, { msgType: 36, content: "", meta: { attachsList: [], mentionsList: [] } });
        assert.equal(row(2).type, "deleted");
        assert.doesNotMatch(row(2).raw_data, /hello/);
    });

    it("a copy without the words, the kind or the time takes none of them from the row", () => {
        const href = "https://photo-stal-1.zdn.invalid/1.jpg";
        const content = { href, thumb: href, params: "{}", title: "" };
        put(1, { ...classifyLiveMessage(live(1, { msgType: "chat.photo", content })), text: "a caption" }, BEN);
        const before = row(1);
        const bare = { src: "sync-v2", msgStatus: 5 };
        const at = { msgId: before.msgId, threadId: GROUP, senderId: BEN, senderName: "Ben", raw_data: bare };
        insertMessage({ ...at, text: "", type: "type_99", timestamp: 0, has_attachment: false });
        insertMessage({ ...at, text: "[photo]", type: "text", timestamp: null, has_attachment: false });
        const after = row(1);
        for (const k of ["text", "text_norm", "type"]) assert.equal(after[k], k === "type" ? "photo" : before[k], k);
        assert.deepEqual([after.has_attachment, after.timestamp], [1, before.timestamp]);
        // Words the copy does have are taken.
        insertMessage({ ...at, text: "new words", type: "photo", timestamp: TS + 1, has_attachment: true });
        assert.equal(row(1).text, "new words");
    });

    it("a kind stored before its name was known, and its label, give way to the copy's", () => {
        const at = { msgId: "500", threadId: GROUP, senderId: BEN, senderName: "Ben", timestamp: TS };
        const old = { type: "chat.video.memo", text: "[chat.video.memo]", raw_data: { src: "listen" } };
        insertMessage({ ...at, ...old, has_attachment: false });
        insertMessage({ ...at, type: "video", text: "[video]", raw_data: { src: "sync-v2" }, has_attachment: false });
        const { type, text } = getMessageById("500");
        assert.deepEqual([type, text], ["video", "[video]"]);
    });

    it("a message read back from the group's store counts as received live", () => {
        storeHistoryMessage({ threadId: GROUP, type: 1, data: live(1) }, { src: "group-cloud" });
        assert.equal(parseRawData(row(1).raw_data).src, "group-cloud");
        putCopy(1);
        assert.equal(tagged(1)[0].userId, ANN);
        assert.equal(parseRawData(row(1).raw_data).src, "group-cloud");
    });

    it("a message read again from Zalo tells whose the ids of the stored copy are", () => {
        putCopy(1);
        storeHistoryMessage({ threadId: GROUP, type: 1, data: live(1) });
        assert.equal(tagged(1)[0].userId, ANN);
        assert.equal(cachedReplyTo(row(1)).senderId, BEN);
    });
});

describe("whose the ids are", () => {
    const [A, B] = ["2", "3"];
    const id = (n) => phoneId(`${seq}${n}`);

    it("the ids of older messages are noted from their index, a step at a time, and asked for", async () => {
        for (let n = 1; n <= 7; n++) putCopy(n, { tag: id(A) });
        let steps = 1;
        while (noteStoredOpaqueIds({ rows: 3 })) steps++;
        assert.ok(steps >= 3);
        assert.deepEqual(
            openOpaqueIds({ most: 1, limit: 10 })
                .map((r) => [r.id, r.threadId, r.name])
                .sort(),
            [
                [id(A), GROUP, "Ann"],
                [id(B), GROUP, null],
            ],
        );
        assert.deepEqual(await findOpaqueIds({}, { resolveUsers: users({ [id(A)]: ANN, [id(B)]: BEN }) }), {
            found: 2,
            byName: 0,
        });
        assert.equal(tagged(7)[0].userId, ANN);
        assert.equal(noteStoredOpaqueIds(), false);
        const plan = db
            .prepare(
                "EXPLAIN QUERY PLAN SELECT id FROM opaque_ids WHERE uid IS NULL AND asked < 2 ORDER BY asked LIMIT 5",
            )
            .all();
        assert.match(plan[0].detail, /idx_opaque_ids_open/);
    });

    /** One run in which Zalo tells nothing and the group has these members. */
    const byMembers = (members) =>
        findOpaqueIds(
            {},
            {
                resolveUsers: async (_api, _ids, _log, { onAnswer }) => (onAnswer(), new Map()),
                membersOf: async () => members,
            },
        );
    const bareTag = { author: null, meta: { attachsList: [], mentionsList: [{ uid: "", pos: 0, len: 4, type: 0 }] } };

    it("a person only a name told is marked so, and the message does not ask for them", async () => {
        putCopy(1, bareTag);
        await byMembers([{ uid: ANN, name: "Ann" }]);
        assert.deepEqual(tagged(1), [{ start: 0, len: 4, userId: ANN, byName: true }]);
        const asks = () => focusPage("mentions", { ownId: ANN }).hits.length;
        const mentioned = () =>
            conversationDetails(
                { threadId: GROUP, type: "group" },
                { ownId: ANN, read: { unreadAfter: 1, lastReadMsgId: "0" } },
            ).mentioned;
        assert.equal(asks(), 0);
        assert.equal(mentioned(), false);

        putCopy(2, { tag: id(A), author: null });
        rememberOpaqueIds([[id(A), ANN]]);
        assert.deepEqual(tagged(2), [{ start: 0, len: 4, userId: ANN }]);
        assert.equal(asks(), 1);
        assert.equal(mentioned(), true);
    });

    it("a name is compared with today's members for each message", async () => {
        putCopy(1, bareTag);
        putCopy(2, { tag: id(A), author: null });
        await byMembers([{ uid: ANN, name: "Ann" }]);
        await byMembers([{ uid: ANN, name: "Ann" }]);
        assert.deepEqual([tagged(1)[0].userId, tagged(2)[0].userId], [ANN, ANN]);
        putCopy(2, { tag: id(A), author: null });
        assert.equal(tagged(2)[0].userId, ANN, "the same message again is nothing new");

        putCopy(3, bareTag);
        putCopy(4, { tag: id(A), author: null });
        assert.deepEqual([tagged(3)[0].userId, tagged(4)[0].userId], [null, null]);
        await byMembers([{ uid: BEN, name: "Ann" }]);
        assert.deepEqual([tagged(3)[0].userId, tagged(4)[0].userId], [BEN, BEN]);
        assert.equal(tagged(1)[0].userId, ANN);

        rememberOpaqueIds([[id(A), ANN]]);
        putCopy(5, { tag: id(A), author: null });
        assert.equal(tagged(5)[0].userId, ANN, "what Zalo said stays");
    });

    it("who joined after the message is not whom it tags, also when the phone's line took the place of the event", async () => {
        putCopy(1, bareTag);
        putCopy(9, bareTag);
        const joined = (uid, time) =>
            storeGroupEventRow({ type: "join", threadId: GROUP, data: { time, updateMembers: [{ id: uid }] } });
        joined(ANN, TS + 5);
        joined(ANN, TS + 5000);
        replaceLiveGroupEventPlaceholder(GROUP, TS + 5);
        await byMembers([{ uid: ANN, name: "Ann" }]);
        assert.deepEqual([tagged(1)[0].userId, tagged(9)[0].userId], [null, ANN]);
    });

    it("one Zalo does not tell is matched by its name only when a single member has it, and Zalo's word replaces it", async () => {
        putCopy(1, { tag: id(A), author: null });
        while (noteStoredOpaqueIds());
        let members = [
            { uid: ANN, name: "Ann" },
            { uid: BEN, name: "Ann" },
        ];
        let read = 0;
        const none = async (_api, _ids, _log, { onAnswer }) => (onAnswer(), new Map());
        const run = () => findOpaqueIds({}, { resolveUsers: none, membersOf: async () => (read++, members) });
        await run();
        assert.equal(read, 0, "Zalo is asked twice first");
        await run();
        assert.equal(read, 1);
        assert.equal(tagged(1)[0].userId, null, "two members of that name");
        await run();
        assert.equal(read, 1, "and then it is left alone");

        members = [
            { uid: ANN, name: "Ann" },
            { uid: BEN, name: "ann" },
        ];
        db.prepare("UPDATE opaque_ids SET asked = 0").run();
        await run();
        await run();
        assert.equal(tagged(1)[0].userId, ANN);
        assert.equal(db.prepare("SELECT byName FROM opaque_ids WHERE id = ?").pluck().get(id(A)), 1);
        rememberOpaqueIds([[id(A), BEN]]);
        assert.equal(tagged(1)[0].userId, BEN);
        rememberOpaqueIds([[id(A), ANN]], { byName: true });
        assert.equal(userOfOpaqueId(id(A)), BEN);
    });

    it("a tag that came without an id is matched by its name alone, and Zalo is not asked for it", async () => {
        const bare = (uid, more) => ({
            meta: { attachsList: [], mentionsList: [{ uid, pos: 0, len: 4, type: 0, ...more }] },
        });
        putCopy(1, bare(""));
        putCopy(2, bare("0"));
        putCopy(3, bare("", { type: 1 }));
        putCopy(4, bare("", { gUid: id(A) }));
        assert.deepEqual(tagged(1), [{ start: 0, len: 4, userId: null }]);
        assert.equal(tagged(3)[0].userId, "-1", "a tag of everybody");
        const asked = [];
        const run = (members) =>
            findOpaqueIds(
                {},
                {
                    resolveUsers: async (_api, ids, _log, { onAnswer }) => (asked.push(...ids), onAnswer(), new Map()),
                    membersOf: async () => members,
                },
            );
        assert.equal((await run([{ uid: ANN, name: "Ann" }])).byName, 2, "each message is matched on its own");
        assert.deepEqual(new Set(asked), new Set([id(A)]));
        assert.equal(tagged(1)[0].userId, ANN);
        assert.equal(tagged(2)[0].userId, ANN);
        assert.equal(tagged(4)[0].userId, null, "one with an id of its own waits for Zalo's word");
        rememberOpaqueIds([[id(A), BEN]]);
        assert.equal(tagged(4)[0].userId, BEN);
    });

    it("gives the tags stored without an id one, in the same steps", async () => {
        for (let n = 1; n <= 4; n++) putCopy(n, { author: null });
        const bare = JSON.stringify({
            src: "sync-v2",
            content: "@Ann hello",
            mentions: [{ uid: "", pos: 0, len: 4, type: 0 }],
        });
        db.prepare("UPDATE messages SET raw_data = ?").run(bare);
        db.prepare("DELETE FROM opaque_ids").run();
        // An older version's pass, stopped near its end: this one begins at the first message all the same.
        const state = db.prepare("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?, ?)");
        state.run("opaqueIdsNoted", "1");
        state.run("opaqueIdsCursor", JSON.stringify([GROUP, String(7_000_000_000_003)]));
        assert.equal(noteStoredOpaqueIds({ rows: 2 }), true);
        assert.equal(storedOpaqueIdsNoted(), false, "a daemon stopped here goes on at its next start");
        while (noteStoredOpaqueIds({ rows: 2 }));
        assert.equal(storedOpaqueIdsNoted(), true);
        assert.equal(noteStoredOpaqueIds(), false);
        const open = openOpaqueIds({ most: 10, limit: 10 });
        assert.deepEqual(
            open.map((r) => [r.asked, r.threadId, r.name]),
            Array(4).fill([2, GROUP, "Ann"]),
        );
        await findOpaqueIds({}, { resolveUsers: users({}), membersOf: async () => [{ uid: ANN, name: "Ann" }] });
        for (let n = 1; n <= 4; n++) assert.equal(tagged(n)[0].userId, ANN);
    });

    it("a group whose members could not be read is read again after a pause, not for ever", async () => {
        putCopy(1, { tag: id(A), author: null });
        while (noteStoredOpaqueIds());
        let clock = TS;
        let read = 0;
        let fails = true;
        const run = (after = 0) =>
            findOpaqueIds(
                {},
                {
                    now: () => (clock += after),
                    resolveUsers: async (_api, _ids, _log, { onAnswer }) => (onAnswer(), new Map()),
                    membersOf: async () => {
                        read++;
                        if (fails) throw new Error("no network");
                        return [{ uid: ANN, name: "Ann" }];
                    },
                },
            );
        await run();
        await run();
        assert.equal(read, 1);
        await run();
        assert.equal(read, 1, "it rests");
        fails = false;
        assert.equal((await run(31 * 60_000)).byName, 1);
        assert.equal(read, 2);
        assert.equal(tagged(1)[0].userId, ANN);

        db.prepare("UPDATE opaque_ids SET uid = NULL, asked = 2").run();
        [fails, read] = [true, 0];
        for (let i = 0; i < 20; i++) await run(31 * 60_000);
        assert.equal(read, 10);
    });

    it("one matched by its name is read again each time: another thread may have put it right", () => {
        rememberOpaqueIds([[id(A), ANN]], { byName: true });
        assert.equal(userOfOpaqueId(id(A)), ANN);
        db.prepare("UPDATE opaque_ids SET uid = ?, byName = 0 WHERE id = ?").run(BEN, id(A));
        assert.equal(userOfOpaqueId(id(A)), BEN);
    });

    it("one noted by a reader gets its conversation and name when they are known", () => {
        const noted = () => openOpaqueIds({ most: 9, limit: 10 }).map((r) => [r.id, r.asked, r.threadId, r.name]);
        wantOpaqueIds([{ id: id(A) }]);
        askedInVain([id(A)]);
        wantOpaqueIds([{ id: id(A), threadId: GROUP, name: "Ann" }]);
        assert.deepEqual(noted(), [[id(A), 1, GROUP, "Ann"]]);
        wantOpaqueIds([{ id: id(A), threadId: "1000000000000000501", name: "Other" }]);
        assert.deepEqual(noted(), [[id(A), 1, GROUP, "Ann"]], "what is there stays");
    });

    it("a request that failed does not count", async () => {
        putCopy(1, { tag: id(A), author: null });
        while (noteStoredOpaqueIds());
        for (let i = 0; i < 3; i++) await findOpaqueIds({}, { resolveUsers: async () => new Map() });
        assert.equal(openOpaqueIds({ most: 1, limit: 10 }).length, 1);
    });

    it("a daemon goes on asking after a time without a session", { timeout: 20_000 }, async () => {
        let done;
        const asked = new Promise((resolve) => (done = resolve));
        const alive = setInterval(() => {}, 50);
        let calls = 0;
        const fillIn = startDeferredNames({
            getApi: () => {
                if (++calls <= 4) throw new Error("not logged in");
                return {};
            },
            accountDir: SANDBOX_CONFIG_DIR,
            firstMs: 5,
            everyMs: 5,
            fill: async () => ({ filled: 0, left: 0 }),
            findIds: async () => done(true),
        });
        try {
            assert.equal(await asked, true);
        } finally {
            fillIn.stop();
            clearInterval(alive);
        }
    });

    it("a daemon asks soon after a reader met one", { timeout: 20_000 }, async () => {
        putCopy(1);
        let done;
        const asked = new Promise((resolve) => (done = resolve));
        const alive = setInterval(() => {}, 50);
        const fillIn = startDeferredNames({
            getApi: () => ({}),
            accountDir: SANDBOX_CONFIG_DIR,
            findIds: async () => done(takeWantedIds()),
        });
        try {
            tagged(1);
            assert.deepEqual(await asked, [id(A)]);
        } finally {
            fillIn.stop();
            clearInterval(alive);
        }
    });
});
