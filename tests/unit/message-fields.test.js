/**
 * What a chat screen draws, on every way a message is read: the fields that are always there when set (`forwarded`,
 * `urgency`, `countUnread`, `expiresAt`), the parts that come with `details`, the live message equal to the cached
 * one; the text and the reference a forward carries; and options zalo_send_message refuses rather than drops.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    getMessageForAction,
    getReadStates,
    initDb,
    insertMessage,
    recordReadWatermark,
    upsertReminder,
} from "../../src/core/db.js";
import { forwardContent } from "../../src/core/cached-message.js";
import { forwardCached } from "../../src/core/forward.js";
import { canStar, messageDetails, messageExtras, withDetails } from "../../src/core/message-extras.js";
import { classifyLiveMessage, classifySyncMessage } from "../../src/zalo/transfer-sync/message-types.js";
import { buildForwardReference } from "../../src/zalo/custom/forward.js";
import { normalizeMessage } from "../../src/commands/mcp.js";
import { tool } from "./support/mcp-send-harness.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-msg-fields-"));
const opened = [];
let n = 0;
beforeEach(() => opened.push(initDb(join(ROOT, `db${n++}.sqlite`))));
after(() => {
    for (const h of opened) h.close();
    rmSync(ROOT, { recursive: true, force: true });
});

const SENT_AT = 1_750_000_000_000;
const data = (over) => ({
    msgId: "101",
    cliMsgId: "9001",
    uidFrom: "200",
    dName: "Lan",
    ts: String(SENT_AT),
    msgType: "webchat",
    content: "hello",
    ...over,
});

/** Stores the message as the listener does and gives its row back. */
function stored(over) {
    const d = data(over);
    const info = classifyLiveMessage(d);
    insertMessage({
        msgId: d.msgId,
        threadId: "7",
        senderId: d.uidFrom,
        senderName: d.dName,
        text: info.text,
        timestamp: Number(d.ts),
        type: info.type,
        raw_data: info.raw,
        has_attachment: info.hasAttachment,
    });
    return getMessageForAction(d.msgId);
}
let ids = 200;
const DAY = 24 * 60 * 60_000;
const nextId = () => String(++ids);
/** Stores it under an id of its own, for a test that stores several. */
const storedNew = (over) => stored({ msgId: nextId(), ...over });

/** The same for a message restored from the phone: its attachment as the phone sends it. */
function restored(msgType, attach, content = "a line") {
    const msgId = nextId();
    const info = classifySyncMessage({ msgType, content, meta: { attachsList: [attach] } });
    insertMessage({
        msgId,
        threadId: "7",
        senderId: "200",
        senderName: "Lan",
        text: info.text,
        timestamp: SENT_AT,
        type: info.type,
        raw_data: info.raw,
        has_attachment: info.hasAttachment,
    });
    return getMessageForAction(msgId);
}
const live = (over) => normalizeMessage({ threadId: "7", type: 1, isSelf: false, data: data(over) });

const ROOT_REF = { id: "root-hash", ts: 1_740_000_000_000, logSrcType: 2 };
const forwardedAs = (fwLvl) => ({
    type: 3,
    data: JSON.stringify({ id: "src-hash", ts: 1_745_000_000_000, logSrcType: 1, fwLvl, rootMsgRef: ROOT_REF }),
});

describe("fields a message has only when set", () => {
    it("forwarded, urgency, countUnread and expiresAt, the same cached and live", () => {
        const over = {
            reference: forwardedAs(1),
            ttl: 60_000,
            paramsExt: { countUnread: 0, specialMsgType: 0 },
            specialMsgType: 2,
        };
        const want = { forwarded: true, urgency: "urgent", countUnread: false, expiresAt: SENT_AT + 60_000 };
        const pick = (o) => Object.fromEntries(Object.keys(want).map((k) => [k, o[k]]));
        assert.deepEqual(messageExtras(stored(over)), want);
        assert.deepEqual(pick(live(over)), want);
    });

    it("a plain message has none of them, and a reply to a story is not a forward", () => {
        assert.deepEqual(messageExtras(stored()), {});
        assert.deepEqual(messageExtras(stored({ msgId: "102", reference: { type: 1, data: "{}" } })), {});
    });

    it("an encrypted message kept without its text says so", () => {
        const row = { type: "text", text: "", timestamp: SENT_AT, raw_data: JSON.stringify({ undecryptable: true }) };
        assert.deepEqual(messageExtras(row), { undecryptable: true });
    });

    it("a reminder's line names the reminder its button opens; the cached board fills in what it leaves out", () => {
        const line = (mode, actionType = "action.open.grouptopic.detail") => ({
            msgType: "chat.ecard",
            content: {
                title: "",
                params: JSON.stringify({
                    action: [{ actionType, actionData: JSON.stringify({ topicId: "61", mode }) }],
                }),
            },
        });
        assert.deepEqual(messageExtras(stored(line(1))).reminder, {
            reminderId: "61",
            act: "created",
            title: null,
            startTime: null,
            repeat: null,
            emoji: null,
            creatorId: null,
        });
        upsertReminder({ reminderId: "61", threadId: "7", title: "Họp", startTime: SENT_AT, repeatMode: 1 });
        const due = messageExtras(stored({ msgId: "102", ...line(3) })).reminder;
        assert.deepEqual([due.act, due.title, due.startTime, due.repeat], ["due", "Họp", SENT_AT, 1]);
        assert.equal(messageExtras(stored({ msgId: "103", ...line(1, "action.open.chat") })).reminder, undefined);
    });

    it("a reminder's id keeps every digit, and a pinned message's line is no reminder", () => {
        const line = (actionType, actionData) => ({
            action: "msginfo.actionlist",
            params: JSON.stringify({ actions: [{ actionType, actionData }] }),
        });
        const long = line("action.open.calendar.event", '{"eventId":100000000000000003}');
        assert.equal(messageExtras(restored(24, long)).reminder.reminderId, "100000000000000003");
        const pinned = line("action.open.grouptopic.detail", '{"topicId":62,"topicType":2}');
        assert.deepEqual(messageExtras(restored(20, pinned)), {});
    });

    describe("a poll's line", () => {
        const params = { pollId: 81, question: "Lunch?", dName: "Lan", msg: { en: "%1$s closed the poll: %2$s" } };
        const news = (action, over = params) => ({
            msgType: "group.poll",
            content: { title: "", action, params: JSON.stringify(over) },
        });
        const button = { actionType: "action.groupchat.open.polldetail", actionData: '{"pollId":"81"}' };

        it("names the poll and what happened, live and restored", () => {
            const acts = { create: "created", vote: "voted", update: "changed", close: "locked", share: "shared" };
            for (const [action, act] of Object.entries(acts)) {
                assert.deepEqual(messageExtras(storedNew(news(action))).poll, { pollId: "81", act }, action);
                assert.deepEqual(live(news(action)).poll, { pollId: "81", act }, action);
                const row = restored(26, { action, params: JSON.stringify({ pollId: "81", actions: [button] }) });
                assert.deepEqual(messageExtras(row).poll, { pollId: "81", act }, action);
            }
        });

        it("act is null for an action not known, for none, and for a poll pinned", () => {
            assert.deepEqual(messageExtras(storedNew(news("reopen"))).poll, { pollId: "81", act: null });
            const bare = restored(26, { params: JSON.stringify({ actions: [button] }) });
            assert.deepEqual(messageExtras(bare).poll, { pollId: "81", act: null });
            const pin = restored(20, {
                action: "msginfo.actionlist",
                params: JSON.stringify({ actions: [button], msg: { en: "%1$s pinned the poll %2$s." } }),
            });
            assert.deepEqual(messageExtras(pin), { poll: { pollId: "81", act: null } });
        });

        it("no field without an id, whatever the words say", () => {
            assert.equal(messageExtras(storedNew(news("create", { question: "poll 81" }))).poll, undefined);
            assert.equal(messageExtras(storedNew({ content: "Lan created a new poll: 81" })).poll, undefined);
        });
    });

    describe("a note's line", () => {
        const names = [
            { uid: 200, dpn: "Lan", type: 0, ts: 0 },
            { uid: 0, dpn: "Door code", type: 1, ts: 0 },
        ];
        const line = (en, actionData = { topicId: 71, topicType: 0 }, over = {}) => ({
            title: "Lan ...",
            action: "msginfo.actionlist",
            params: JSON.stringify({
                msg: { en, vi: "" },
                highLightsV2: names,
                actions: [
                    { actionType: "action.open.grouptopic.detail", actionData: JSON.stringify(actionData), ...over },
                ],
            }),
        });
        const CREATED = "%1$s created a note %2$s.";

        it("names the note and its title, live and restored, and is no reminder", () => {
            const want = { note: { noteId: "71", act: "created", title: "Door code" } };
            assert.deepEqual(messageExtras(storedNew({ content: line(CREATED) })), want);
            assert.deepEqual(live({ content: line(CREATED) }).note, want.note);
            assert.deepEqual(messageExtras(restored(20, line(CREATED))), want);
        });

        it("act is null when the line says something else of the note", () => {
            const row = storedNew({ content: line("%1$s unpinned the note %2$s.") });
            assert.deepEqual(messageExtras(row), { note: { noteId: "71", act: null, title: "Door code" } });
        });

        it("no field for a reminder, another item, the list of pins, or a line without an id", () => {
            const noteIn = (content) => messageExtras(storedNew({ content })).note;
            assert.equal(noteIn(line("%1$s created a new time reminder %2$s.", { topicId: 71 })), undefined);
            assert.equal(noteIn(line("%1$s changed the reminder %2$s.")), undefined);
            assert.equal(noteIn(line(CREATED, { topicId: 71, topicType: 0, mode: 1 })), undefined);
            assert.equal(noteIn(line("%1$s unpinned message %2$s.", { topicId: 71, topicType: 2 })), undefined);
            const pins = { actionType: "action.open.pinboard" };
            assert.equal(noteIn(line("%1$s edited pin list.", { topicId: 71, topicType: 0 }, pins)), undefined);
            assert.equal(noteIn(line(CREATED, { topicType: 0 })), undefined);
            assert.equal(noteIn("Lan created a note 71."), undefined);
        });
    });

    it("a message Zalo does not count leaves the unread count alone", () => {
        stored({ msgId: "100" });
        recordReadWatermark({ threadId: "7", msgId: "100", ts: SENT_AT });
        stored({ msgId: "101" });
        stored({ msgId: "102", paramsExt: { countUnread: 0 } });
        stored({ msgId: "103", paramsExt: { countUnread: 1 } });
        assert.equal(getReadStates(["7"], "300").get("7").unreadAfter, 2);
    });
});

describe("details: cards with stickers, and stickers sent as a picture", () => {
    const offer = (list) => [{ actionId: "action.open.sendsticker", data: JSON.stringify({ stickerList: list }) }];
    const card = (content) => messageDetails(stored({ msgType: "chat.ecard", content })).ecard;
    const list = [{ id: 301, catId: 30, type: 7 }];
    const stickers = [{ stickerId: "301", catId: "30", type: 7 }];

    it("a new friend's card, a birthday's with whose it is, and any other that offers stickers", () => {
        const content = {
            type: "2",
            title: "New friend",
            description: "Say hello",
            href: "https://example.com/a.png",
            params: JSON.stringify({ actions: offer(list) }),
        };
        assert.deepEqual(card(content), {
            kind: "friend",
            title: "New friend",
            text: "Say hello",
            picture: "https://example.com/a.png",
            userId: null,
            stickers,
        });
        const params = JSON.stringify({ descInfo: [{ uid: "400" }], actions: offer(list) });
        const birthday = card({ ...content, type: "1", params });
        assert.deepEqual([birthday.kind, birthday.userId, birthday.stickers], ["birthday", "400", stickers]);
        assert.equal(card({ ...content, type: "9" }).kind, "stickers");
    });

    it("no `ecard` for a card without stickers, or a button that cannot be read", () => {
        assert.equal(card({ type: "9", title: "Note", params: "{}" }), undefined);
        const broken = [{ actionId: "action.open.sendsticker", data: "{" }];
        assert.equal(card({ type: "9", title: "Note", params: JSON.stringify({ actions: broken }) }), undefined);
    });

    it("a sticker sent as a picture says so beside its `media`; another picture does not", () => {
        const content = {
            href: "https://example.com/s.jpg",
            params: JSON.stringify({
                width: 200,
                height: 180,
                contentId: "c1",
                webp: { url: "https://example.com/s.webp" },
            }),
        };
        const of = (over) => messageDetails(stored({ msgType: "chat.photo", content, ...over }));
        assert.deepEqual(of({ propertyExt: { type: 3 } }).photoSticker, {
            id: "c1",
            url: "https://example.com/s.jpg",
            webpUrl: "https://example.com/s.webp",
            width: 200,
            height: 180,
        });
        assert.equal(of({ msgId: "102" }).photoSticker, undefined);
    });
});

describe("details: the parts a screen draws", () => {
    it("a photo: address, small picture and size", () => {
        const row = stored({
            msgType: "chat.photo",
            content: {
                title: "at the sea",
                href: "https://photo.example.invalid/a.jpg",
                thumb: "https://photo.example.invalid/t.jpg",
                params: JSON.stringify({ width: 1200, height: 800, hd: "https://photo.example.invalid/hd.jpg" }),
            },
        });
        assert.deepEqual(messageDetails(row).media, {
            url: "https://photo.example.invalid/hd.jpg",
            thumb: "https://photo.example.invalid/t.jpg",
            width: 1200,
            height: 800,
        });
    });

    it("a GIF, sent or received, is a GIF with its address, its small copy and its size", () => {
        const row = stored({
            msgType: "chat.gif",
            content: {
                href: "https://gif.example.invalid/o.gif",
                thumb: "https://gif.example.invalid/n.gif",
                action: "recommend.gif",
                params: JSON.stringify({ width: 480, height: 270 }),
            },
        });
        assert.equal(row.type, "gif");
        assert.deepEqual(messageDetails(row).media, {
            url: "https://gif.example.invalid/o.gif",
            thumb: "https://gif.example.invalid/n.gif",
            width: 480,
            height: 270,
        });
    });

    it("a file: its name with the extension Zalo keeps apart; a folder says so", () => {
        const row = stored({
            msgType: "share.file",
            content: {
                title: "report",
                href: "https://file.example.invalid/x",
                params: JSON.stringify({ fileExt: "PDF", fileSize: "10", fType: 2 }),
            },
        });
        assert.deepEqual(messageDetails(row).file, {
            name: "report.pdf",
            ext: "pdf",
            url: "https://file.example.invalid/x",
            keptUntil: SENT_AT + 14 * DAY,
            folder: true,
        });
    });

    it("a file says until when Zalo keeps it: 14 days, one over 100 MB 7", () => {
        const until = (bytes) =>
            messageDetails(
                storedNew({
                    msgType: "share.file",
                    content: {
                        title: "a.zip",
                        href: "https://f.example.invalid/a",
                        params: JSON.stringify({ fileSize: String(bytes) }),
                    },
                }),
            ).file.keptUntil;
        const big = 100 * 1024 * 1024;
        assert.deepEqual(
            [until(10), until(big), until(big + 1)],
            [14, 14, 7].map((d) => SENT_AT + d * DAY),
        );
    });

    it("a file's address is the one Zalo sent, whatever the file is; null when there is none, and only in the details", () => {
        const file = (href) =>
            storedNew({ msgType: "share.file", content: { title: "a.jxl", href, params: '{"fileExt":"jxl"}' } });
        const sent = "https://photo.example.invalid/jxl/a.jxl";
        assert.equal(messageDetails(file(sent)).file.url, sent);
        for (const none of ["", undefined, "file:///c:/a.jxl", "javascript:alert(1)"])
            assert.equal(messageDetails(file(none)).file.url, null);
        assert.equal(JSON.stringify(messageExtras(file(sent))).includes(sent), false);
        assert.deepEqual(messageDetails({ ...file(sent), type: "deleted" }), {});
    });

    it("a link: the page's title apart from the words sent with it", () => {
        const row = stored({
            msgType: "chat.recommended",
            content: {
                title: "look at this",
                description: "All about it",
                href: "https://example.com/page",
                thumb: "https://example.com/p.jpg",
                action: "recommened.link",
                params: JSON.stringify({ mediaTitle: "The page", src: "example.com" }),
            },
        });
        assert.deepEqual(messageDetails(row), {
            link: {
                url: "https://example.com/page",
                title: "The page",
                description: "All about it",
                thumb: "https://example.com/p.jpg",
                site: "example.com",
                caption: "look at this",
            },
        });
    });

    it("a contact card: whose it is, null for what Zalo left out", () => {
        const row = stored({
            msgType: "chat.recommended",
            content: {
                title: "Minh",
                description: JSON.stringify({ phone: "0901234567", qrCodeUrl: "" }),
                href: "",
                thumb: "",
                action: "recommened.user",
                params: "400",
            },
        });
        assert.deepEqual(messageDetails(row), {
            contact: { userId: "400", name: "Minh", phone: "0901234567", avatar: null, qr: null },
        });
    });

    it("a bank card says it is one; the message holds no account data, so every part is null", () => {
        const page = { data_url: "https://card.example.invalid/page", version: 1 };
        const params = JSON.stringify({ item: page, pcItem: page, customMsg: { msg: { en: "[Bank account]" } } });
        const none = { bank: null, bin: null, accountNumber: null, holderName: null, amount: null };
        const want = { bank: { ...none, content: null, qr: null } };
        const card = { title: "", action: "zinstant.bankcard", params };
        const row = storedNew({ msgType: "chat.webcontent", content: card });
        assert.deepEqual(messageDetails(row), want);
        assert.deepEqual(messageExtras(row), {}, "only with details");
        assert.deepEqual(messageDetails(restored(24, card)), want);
        const other = { title: "", action: "zinstant.other", params };
        assert.deepEqual(messageDetails(storedNew({ msgType: "chat.webcontent", content: other })), {});
    });

    it("text has no parts; a live message gets them from its row, and one that is not cached stays as it is", () => {
        assert.deepEqual(messageDetails(stored()), {});
        const over = {
            msgId: "105",
            msgType: "chat.photo",
            content: { href: "https://photo.example.invalid/a.jpg", params: "{}" },
        };
        stored(over);
        const [known, unknown] = withDetails([live(over), live({ ...over, msgId: "106" })]);
        assert.equal(known.media.url, "https://photo.example.invalid/a.jpg");
        assert.equal("media" in unknown, false);
    });
});

describe("a forwarded text", () => {
    const styles = '{"styles":[{"start":0,"len":5,"st":"b"}],"ver":0}';
    const source = { cliMsgId: "9001", senderUid: "200", threadId: "7", isGroup: true, ts: SENT_AT };

    it("carries its styles as Zalo stored them", () => {
        const row = stored({ content: { title: "hello you", action: "rtf", params: styles } });
        assert.deepEqual(forwardContent(row), { message: "hello you", rtfProps: styles });
        assert.deepEqual(forwardContent(stored({ msgId: "102" })), { message: "hello" });
    });

    it("keeps the root of a message that was itself forwarded, one level up, the same level for one's own", () => {
        const { previous } = forwardContent(stored({ reference: forwardedAs(2) }));
        const first = buildForwardReference(source).reference;
        assert.equal(first.fwLvl, 1);
        const again = buildForwardReference({ ...source, previous });
        assert.deepEqual(again.reference, { ...first, fwLvl: 3, rootMsgRef: ROOT_REF });
        assert.deepEqual(again.decorLog.fw.rmsg, { st: 2, ts: ROOT_REF.ts, id: "root-hash" });
        assert.deepEqual(again.decorLog.fw.pmsg, { st: 2, ts: SENT_AT, id: first.id });
        assert.equal(buildForwardReference({ ...source, previous, own: true }).reference.fwLvl, 2);
    });
});

describe("zalo_send_message refuses what it cannot send", () => {
    const parse = (args) =>
        tool()
            .tools.get("zalo_send_message")
            .meta.inputSchema.safeParse({ threadId: "7", ...args });
    const file = { files: ["/tmp/a.txt"] };

    it("a reply or an urgency on content that carries no text", () => {
        for (const content of [
            { sticker: "hi" },
            { cardUserId: "400" },
            { link: "https://example.com" },
            { voiceUrl: "https://example.com/a.m4a" },
            { bankCard: { bank: "vcb", accountNumber: "1" } },
            { gif: { url: "https://g.test/o.gif", thumb: "https://g.test/n.gif", width: 480, height: 270 } },
            file,
        ]) {
            for (const option of [{ quoteMsgId: "101" }, { urgency: "urgent" }]) {
                const res = parse({ ...content, ...option });
                assert.equal(res.success, false, JSON.stringify({ ...content, ...option }));
                assert.match(res.error.issues[0].message, new RegExp(Object.keys(option)[0]));
            }
        }
        assert.equal(parse({ link: "https://example.com", urgency: "normal" }).success, true, "normal is no urgency");
    });

    it("a text with a contact card is refused; a link's caption takes Markdown, as any caption", () => {
        assert.equal(parse({ cardUserId: "400", text: "hi" }).success, false);
        assert.equal(parse({ link: "https://example.com", text: "**hi**", format: "markdown" }).success, true);
        assert.equal(parse({ link: "https://example.com", text: "hi" }).success, true);
    });

    it("takes both with the caption of files, which goes out as a text of its own", async () => {
        stored();
        const path = join(ROOT, "a.txt");
        writeFileSync(path, "x");
        const args = { threadId: "7", files: [path], text: "see this", quoteMsgId: "101", urgency: "important" };
        assert.equal(parse(args).success, true);
        const t = tool();
        const res = await t.call(args);
        assert.equal(res.isError, false, res.text);
        const { content } = t.sent[0];
        assert.equal(content.msg, "see this");
        assert.equal(content.quote.msgId, "101");
        assert.equal(content.urgency, 1);
        assert.equal(content.captionApart, true);
    });
});

describe("a live location, and a changed background", () => {
    const LIVE = "4123456789012345678";
    const shared = (over = {}, params = {}) =>
        storedNew({
            msgType: "chat.livelocation",
            content: {
                params: JSON.stringify({
                    live_location_id: "ID",
                    lat: 10.7,
                    long: 106.6,
                    start_time: SENT_AT,
                    expired_time: SENT_AT + 3_600_000,
                    ...params,
                }).replace('"ID"', LIVE),
            },
            ...over,
        });
    const liveOf = (row) => messageDetails(row).liveLocation;

    it("says the place, when it began and ends, and that it is over once its time is", () => {
        const row = shared();
        assert.deepEqual([row.type, row.text, row.has_attachment], ["live_location", "[live location]", 0]);
        assert.deepEqual(liveOf(row), {
            id: LIVE,
            lat: 10.7,
            lng: 106.6,
            state: "ended",
            startedAt: SENT_AT,
            endsAt: SENT_AT + 3_600_000,
        });
    });

    it("is live until its time is over or the message says it ended; times may be in seconds", () => {
        const later = Math.floor(Date.now() / 1000) + 3600;
        const running = liveOf(shared({}, { expired_time: later }));
        assert.deepEqual([running.state, running.endsAt], ["live", later * 1000]);
        assert.equal(liveOf(shared({}, { expired_time: later, isEnd: true })).state, "ended");
        assert.equal(liveOf(shared({}, { expired_time: later, isLive: false })).state, "ended");
        const bare = liveOf(shared({}, { expired_time: undefined, lat: undefined }));
        assert.deepEqual([bare.state, bare.lat, bare.lng], [null, null, null], "nothing is made up");
    });

    it("is not forwarded", async () => {
        const row = shared();
        await assert.rejects(
            forwardCached({}, row, { threadId: "8", type: 0, ownId: "1", resendLocal: null }),
            /no send path/,
        );
    });

    it("a changed background is one line, with nothing to star or fetch", () => {
        const row = storedNew({ msgType: "chat.sync.theme", content: { params: JSON.stringify({ id: "5" }) } });
        assert.deepEqual([row.type, row.text, row.has_attachment], ["theme", "Đã đổi hình nền", 0]);
        assert.deepEqual(messageDetails(row), {});
        assert.equal(canStar(row), false);
        assert.equal(canStar(shared()), true);
    });
});
