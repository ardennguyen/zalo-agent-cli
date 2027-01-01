/**
 * The kinds of message a sync names by a number and the socket by a rarer name: both sides call them the same, the rows
 * stored before get the right kind a step at a time and once, an update of an earlier message is no message, a group
 * call and a call over the phone's own line say what they are, and a message deleted for everyone says by whom.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
    closeDb,
    devicePathsRepaired,
    getMessageById,
    initDb,
    insertMessage,
    messageKindsRepaired,
    rememberOpaqueIds,
    repairDevicePaths,
    repairMessageKinds,
    searchMessages,
    upsertThread,
    verifyMessageRows,
} from "../../src/core/db.js";
import { parseRawData } from "../../src/core/cached-message.js";
import { previewOf, removalOf } from "../../src/core/conversation-list.js";
import { storeHistoryMessage, storeLiveMessage } from "../../src/core/live-store.js";
import { canStar, messageDetails, messageExtras } from "../../src/core/message-extras.js";
import { onWantedIds, takeWantedIds } from "../../src/core/opaque-ids.js";
import { createStoreState, storeChunks } from "../../src/core/sync-v2/store-core.js";
import {
    classifyLiveMessage,
    OUTDATED_TYPES,
    classifySyncMessage,
    isDevicePath,
    isUpdateMessage,
    shownFileName,
    liveEndOf,
} from "../../src/zalo/transfer-sync/message-types.js";
import { createClientEvents } from "../../src/mcp/client-events.js";
import { MessageBuffer } from "../../src/mcp/message-buffer.js";

const GROUP = "1000000000000000500";
const ANN = "1000000000000000102";
const BEN = "1000000000000000103";
const TS = 1_750_000_000_000;
const HOUR = 3_600_000;
/** The phone's id of a user, invented. */
const phoneId = (n) => `OPAQUE${String(n).padStart(26, "0")}`;
const idOf = (n) => String(7_000_000_000_000 + n);
let seq = 0;
let db;

before(() => assertSandboxed(SANDBOX_CONFIG_DIR));
beforeEach(() => {
    takeWantedIds();
    db = initDb(join(SANDBOX_CONFIG_DIR, `message-kinds-${++seq}.sqlite`));
    upsertThread({ threadId: GROUP, type: "group", name: "G", lastUpdate: 1 });
});
afterEach(() => closeDb());
after(() => onWantedIds(null));

const synced = (msgType, attach = null, more = {}) => ({
    msgType,
    clientId: String(TS),
    globalId: idOf(1),
    timestamp: TS,
    content: "",
    meta: { attachsList: attach ? [attach] : [], mentionsList: [] },
    ...more,
});
const live = (n, msgType, content, more = {}) => ({
    type: 1,
    threadId: GROUP,
    data: {
        msgId: idOf(n),
        cliMsgId: String(TS + n),
        uidFrom: BEN,
        dName: "Ben",
        ts: String(TS),
        msgType,
        content,
        ...more,
    },
});
/** A row as an earlier version stored it. */
const stored = (n, type, raw, more = {}) =>
    insertMessage({
        msgId: idOf(n),
        threadId: GROUP,
        senderId: BEN,
        senderName: "Ben",
        text: `[${type}]`,
        timestamp: TS + n,
        type,
        raw_data: raw,
        has_attachment: 0,
        ...more,
    });
const row = (n) => getMessageById(idOf(n));
const PHOTO = "https://pictures.invalid/a.jpg";

describe("one name for one kind", () => {
    it("the numbers of a sync and the names of the socket agree", () => {
        for (const [number, name, kind] of [
            [15, "chat.list.action", "card"],
            [21, "chat.ecard", "card"],
            [25, "chat.video.live.msg", "live_video"],
            [28, "chat.video.memo", "video"],
            [31, "chat.photo", "photo"],
            [53, "chat.webcontent.v2", "event"],
        ]) {
            assert.equal(classifySyncMessage(synced(number)).type, kind, `${number}`);
            assert.equal(classifyLiveMessage({ msgType: name, content: { title: "x" } }).type, kind, name);
        }
        assert.equal(classifySyncMessage(synced(33)).type, "deleted");
        assert.equal(classifySyncMessage(synced(99)).type, "type_99", "an unknown one stays visible as such");
        assert.equal(classifyLiveMessage({ msgType: "chat.new", content: { title: "x" } }).type, "chat.new");
    });

    it("the third kind of photo and a round video are fetched, a live video is not", () => {
        for (const [n, kind] of [
            [31, "photo"],
            [28, "video"],
        ]) {
            const info = classifySyncMessage(synced(n, { href: PHOTO, params: "{}" }));
            assert.deepEqual([info.hasAttachment, info.attachments[0].kind], [true, kind]);
        }
        const show = { title: "Show", href: "https://video-stal-1.zdn.invalid/x", thumb: PHOTO, params: "{}" };
        for (const info of [
            classifySyncMessage(synced(25, show)),
            classifyLiveMessage({ msgType: "chat.video.live.msg", content: show }),
        ])
            assert.deepEqual([info.hasAttachment, info.text], [false, "[live video] Show"]);
    });

    it("a card with stickers is one from the phone too", () => {
        const attach = { type: "1", title: "Birthday", description: "Today", params: "{}" };
        stored(1, "card", classifySyncMessage(synced(21, attach)).raw);
        assert.deepEqual(messageDetails(row(1)).ecard.kind, "birthday");
    });
});

describe("a group call", () => {
    const call = (params) => ({ action: "recommened.groupcall", title: "x", params: JSON.stringify(params) });
    it("is a kind of its own, live and from the phone, and says only what it carries", () => {
        storeLiveMessage(live(1, "chat.recommended", call({ calltype: 1, duration: 65 })));
        assert.deepEqual([row(1).type, row(1).text], ["group_call", "Cuộc gọi nhóm"]);
        assert.deepEqual(messageExtras(row(1)).groupCall, {
            video: true,
            startedAt: null,
            endedAt: null,
            duration: 65,
        });
        assert.equal(messageExtras(row(1)).phoneCall, undefined);
        assert.deepEqual(messageDetails(row(1)), {});
        assert.equal(canStar(row(1)), false);
        const copy = classifySyncMessage(synced(12, call({})));
        assert.deepEqual([copy.type, copy.text], ["group_call", "Cuộc gọi nhóm"]);
        stored(2, copy.type, copy.raw);
        assert.deepEqual(messageExtras(row(2)).groupCall, {
            video: null,
            startedAt: null,
            endedAt: null,
            duration: null,
        });
        assert.equal(classifyLiveMessage(live(3, "chat.recommended", { action: "recommened.link" }).data).type, "link");
    });
});

describe("a call over the phone's own line", () => {
    it("says so, and any other says nothing of it", () => {
        const of = (params) => {
            stored(1, "link", { attachments: [{ kind: "link", action: "recommened.calltime", params }] });
            return messageExtras(row(1)).phoneCall;
        };
        assert.equal(of({ duration: 5, isCallNative: 1 }).sim, true);
        assert.equal("sim" in of({ duration: 5, isCallNative: 0 }), false);
        assert.equal("sim" in of({ duration: 5 }), false);
    });
});

describe("an update of an earlier message", () => {
    const LONG = "4123456789012345678";
    const place = (more = {}) => ({
        params: JSON.stringify({ lat: 1, long: 2, expired_time: Date.now() + HOUR, ...more }),
    });
    const end = (n, params, action = "live.location.end") =>
        live(n, "chat.msg.update", { action, params: typeof params === "string" ? params : JSON.stringify(params) });

    it("is told from a message, with its ids whole", () => {
        assert.equal(isUpdateMessage({ msgType: "chat.msg.update" }), true);
        assert.equal(isUpdateMessage(synced(44)), true);
        assert.equal(isUpdateMessage({ msgType: "webchat" }), false);
        assert.deepEqual(liveEndOf(end(9, `{"globalMsgId":${LONG},"cliMsgId":0}`).data), {
            type: "live_location",
            msgId: LONG,
            cliMsgId: null,
        });
        assert.equal(liveEndOf(end(9, { globalMsgId: 1 }, "something.else").data), null);
        assert.equal(liveEndOf({ msgType: "chat.msg.update", content: "" }), null);
    });

    it("ends the live location it names, once, stores no message, and a later copy does not start it again", () => {
        storeLiveMessage(live(1, "chat.livelocation", place()));
        assert.equal(messageDetails(row(1)).liveLocation.state, "live");
        const r = storeLiveMessage(end(9, { globalMsgId: idOf(1) }));
        assert.equal(r.stored, false);
        assert.deepEqual(r.update, { stored: true, msgId: idOf(1), change: "live_location_ended" });
        assert.equal(messageDetails(row(1)).liveLocation.state, "ended");
        assert.equal(db.prepare("SELECT COUNT(*) FROM messages").pluck().get(), 1);
        assert.equal(storeLiveMessage(end(9, { globalMsgId: idOf(1) })).update.stored, false);
        storeLiveMessage(live(1, "chat.livelocation", place()));
        assert.equal(messageDetails(row(1)).liveLocation.state, "ended");
    });

    it("finds it by its client id, ends a live video, and leaves a message of another kind alone", () => {
        storeLiveMessage(live(1, "chat.video.live.msg", { title: "Show", href: "https://video.invalid/x" }));
        storeLiveMessage(live(2, "webchat", "hello"));
        const stop = (n) => storeLiveMessage(end(9, { cliMsgId: String(TS + n) }, "live.stream.end")).update;
        assert.equal(messageDetails(row(1)).liveVideo.state, null);
        assert.equal(stop(1).change, "live_video_ended");
        assert.equal(messageDetails(row(1)).liveVideo.state, "ended");
        assert.equal(stop(2).stored, false);
        assert.equal(storeHistoryMessage(end(9, { globalMsgId: idOf(1) })).stored, false);
    });

    it("tells a chat client which message changed", () => {
        const buffer = new MessageBuffer();
        const events = createClientEvents({
            buffer,
            enabled: () => true,
            ownId: ANN,
            watches: () => true,
            hiddenMode: () => "exclude",
            isHidden: () => false,
        });
        const msg = end(9, {});
        assert.equal(events.changed(msg, { stored: false }), false);
        assert.equal(events.changed(msg, { stored: true, msgId: idOf(1), change: "live_location_ended" }), true);
        const [told] = buffer.read(null, 0, null, { clientEvents: true }).messages;
        assert.deepEqual(
            [told.type, told.threadId, told.threadType, told.msgIds, told.change],
            ["message_changed", GROUP, "group", [idOf(1)], "live_location_ended"],
        );
    });

    it("in a sync ends the one of the same batch, wherever it stands in it", async () => {
        const attach = (action, params) => ({ action, params: JSON.stringify(params) });
        const messagesList = [
            synced(44, attach("live.location.end", { globalMsgId: idOf(1) }), { globalId: idOf(2), clientId: "2" }),
            synced(32, { params: place().params }),
        ];
        const plan = {
            threads: { "group/x": { threadId: GROUP, type: "group", authoritative: true, name: "G", cm: {} } },
            senders: {},
        };
        const out = await storeChunks(
            [{ partitionsList: [{ id: "group/x", messagesList }] }],
            plan,
            createStoreState(),
        );
        assert.deepEqual([out.saved, out.rowErrors], [1, 0]);
        assert.equal(messageDetails(row(1)).liveLocation.state, "ended");
        assert.equal(db.prepare("SELECT COUNT(*) FROM messages").pluck().get(), 1);
    });
});

describe("messages stored under an old kind", () => {
    const old = (msgType, type, attach) => ({ src: "sync-v2", msgType, attachments: [{ kind: type, ...attach }] });

    it("get the right one a few at a time, go on where they were stopped, and once", () => {
        for (let n = 1; n <= 7; n++) stored(n, "type_31", old(31, "type_31", { url: PHOTO }));
        stored(8, "type_33", old(33, "meta", { params: { a: 1 } }));
        stored(9, "type_53", old(53, "type_53", { title: "Card" }));
        stored(10, "profile_card", old(21, "profile_card", { title: "Ann" }), { text: "Ann" });
        stored(11, "type_99", old(99, "type_99", { title: "New" }));
        const rare = classifyLiveMessage({ msgType: "x", content: { href: PHOTO, params: "{}" } });
        stored(12, "chat.video.memo", { ...rare.raw, msgType: "chat.video.memo" });
        stored(13, "type_28", null);

        // One kind after the other: a kind without messages is a step too.
        while (row(1).type === "type_31") assert.equal(repairMessageKinds({ rows: 3 }), true);
        assert.deepEqual([row(3).type, row(4).type], ["photo", "type_31"]);
        assert.equal(messageKindsRepaired(), false);
        closeDb();
        db = initDb(join(SANDBOX_CONFIG_DIR, `message-kinds-${seq}.sqlite`));
        while (repairMessageKinds({ rows: 3 }));

        for (let n = 1; n <= 7; n++) {
            assert.deepEqual([row(n).type, row(n).text, row(n).has_attachment], ["photo", "[photo]", 1]);
            assert.equal(parseRawData(row(n).raw_data).attachments[0].kind, "photo");
        }
        assert.deepEqual([row(8).type, row(8).text, row(8).has_attachment], ["deleted", "[deleted]", 0]);
        assert.deepEqual([row(9).type, row(9).text], ["event", "Card"]);
        assert.deepEqual([row(10).type, row(10).text], ["card", "Ann"]);
        assert.deepEqual([row(11).type, row(11).text], ["type_99", "[type_99]"], "an unknown one stays as it is");
        assert.deepEqual([row(12).type, row(12).has_attachment], ["video", 1]);
        assert.equal(row(13).type, "video");
        assert.equal(messageKindsRepaired(), true);
        assert.equal(repairMessageKinds(), false);
    });

    it("an update stored as a message ends what it names and goes; one that says nothing known stays", () => {
        const until = { lat: 1, long: 2, expired_time: Date.now() + HOUR };
        storeLiveMessage(live(1, "chat.livelocation", { params: JSON.stringify(until) }));
        const content = { action: "live.location.end", params: JSON.stringify({ globalMsgId: idOf(1) }) };
        stored(2, "chat.msg.update", { src: "listen", msgType: "chat.msg.update", content });
        stored(3, "chat.msg.update", { src: "listen", msgType: "chat.msg.update", content: { action: "other" } });
        while (repairMessageKinds({ rows: 1 }));
        assert.equal(messageDetails(row(1)).liveLocation.state, "ended");
        assert.ok(!row(2));
        assert.equal(row(3).type, "chat.msg.update");
    });

    it("each step reads the messages of one kind, from its place on, by the index of the kinds", () => {
        for (let n = 1; n <= 5; n++) stored(n, "type_31", old(31, "type_31", { url: PHOTO }));
        stored(6, "type_53", old(53, "type_53", { title: "Card" }));
        const plans = [];
        const prepare = db.prepare;
        db.prepare = (sql) => {
            const st = prepare.call(db, sql);
            if (/FROM messages WHERE (?!msgId = \?)/.test(sql)) {
                const all = st.all;
                st.all = (...args) => {
                    const page = all.apply(st, args);
                    const plan = prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...args);
                    plans.push([plan.map((r) => r.detail).join("; "), page.length]);
                    return page;
                };
            }
            return st;
        };
        try {
            while (repairMessageKinds({ rows: 2 }));
        } finally {
            db.prepare = prepare;
        }
        assert.equal(row(5).type, "photo");
        assert.equal(row(6).type, "event");
        assert.ok(plans.length > OUTDATED_TYPES.length);
        assert.equal(
            plans.reduce((sum, [, read]) => sum + read, 0),
            6,
        );
        for (const [plan] of plans)
            assert.match(plan, /^SEARCH messages USING .*idx_messages_type \(type=\? AND rowid>\?\)$/);
    });
});

describe("a phone's own file path in the place of a caption", () => {
    const PATH = "/storage/emulated/0/DCIM/Camera/IMG 0001.jpg";

    it("is none of the message's words, in the phone's copy and live; words beside a path stay", () => {
        for (const [n, kind, path, text] of [
            [3, "photo", PATH, "[photo]"],
            [3, "photo", "file:///data/user/0/app.example/cache/a.webp", "[photo]"],
            [3, "photo", "/var/mobile/Containers/Data/a.HEIC", "[photo]"],
            [3, "photo", `look: ${PATH}`, `look: ${PATH}`],
            [3, "photo", `${PATH} is where it lies`, `${PATH} is where it lies`],
            [3, "photo", "/home/a/b.jpg", "/home/a/b.jpg"],
            [3, "photo", "/data/a.jpg", "/data/a.jpg"],
            [3, "photo", "/private/var/mobile/Media/DCIM/a.jpg", "[photo]"],
            [3, "photo", "/storage/1A2B-3C4D/DCIM/a.jpg", "[photo]"],
            [3, "photo", "/sdcard/WhatsApp/Media/WhatsApp Images/a.jpg", "[photo]"],
            [0, "text", PATH, PATH],
        ]) {
            const got = classifySyncMessage(synced(n, n ? { href: PHOTO, params: "{}" } : null, { content: path }));
            assert.deepEqual([got.type, got.text], [kind, text], path);
        }
        for (const [kind, ext] of Object.entries({
            photo: "jpg",
            video: "mp4",
            gif: "gif",
            voice: "aac",
            file: "pdf",
        })) {
            const path = `/storage/emulated/0/Some folder/a.${ext}`;
            const own = { fileName: "plan.pdf" };
            assert.equal(isDevicePath(kind, path, own), true, kind);
            assert.equal(isDevicePath(kind, `[${kind}] ${path}`, own), true, kind);
        }
        for (const kind of ["text", "link", "sticker", "event"]) assert.equal(isDevicePath(kind, PATH), false, kind);
        const titled = classifyLiveMessage({ msgType: "chat.photo", content: { href: PHOTO, title: PATH } });
        assert.equal(titled.text, "[photo]");
        const worded = classifyLiveMessage({ msgType: "chat.photo", content: { href: PHOTO, title: "At sea" } });
        assert.match(worded.text, /At sea/);
    });

    it("a path that is no phone's, or reads like somebody's words, is a caption", () => {
        for (const text of [
            "/var/log/nginx/error.log",
            "/mnt/share/plan.pdf",
            "/data/app/config.json",
            "/var/www/html/index.php has the bug, see example.com",
            "/var/www/html/shot.jpg",
            "/mnt/share/shot.jpg",
            "/data/app/shot.jpg",
            "/storage/backup/shot.jpg",
            "/data/user/0/app.example/my shot.jpg",
            "/storage/emulated/0/notes.txt",
            "/storage/emulated/0/a.jpg is like b.jpg",
            "/storage/emulated/0/a.jpg /storage/emulated/0/b.jpg",
            "/sdcard/DCIM is full, look at a.jpg",
            "/sdcard/DCIM has the one they call a.jpg",
            "/sdcard/DCIM contains a.jpg",
            "/sdcard/DCIM has a1.jpg",
            "/storage/emulated/0/a.jpg\n/storage/emulated/0/b.jpg",
        ]) {
            for (const kind of ["photo", "video", "gif", "voice", "file"])
                assert.equal(isDevicePath(kind, text, { fileName: "other.zip" }), false, `${kind}: ${text}`);
            const got = classifySyncMessage(synced(3, { href: PHOTO, params: "{}" }, { content: text }));
            assert.equal(got.text, text);
        }
    });

    it("a name of several words, and folders of several, are a path still", () => {
        for (const path of ["IMG 0001.jpg", "My photo.jpg", "Photo 2026 01.jpg", "My Photos/Summer at sea/a b.jpg"])
            assert.equal(isDevicePath("photo", `/sdcard/${path}`), true, path);
    });

    it("a file named by the phone's path shows its bare name, and the record keeps what came", () => {
        const long = "/storage/emulated/0/Zalo files/Plan for the new year 2027.pdf";
        for (const [path, name, params] of [
            ["/sdcard/Download/plan.pdf", "plan.pdf", '{"fileExt":"pdf"}'],
            ["/sdcard/Download/plan.pdf", "plan.pdf", "{}"],
            [long, "Plan for the new year 2027.pdf", "{}"],
            ["/mnt/share/plan.pdf", "/mnt/share/plan.pdf", "{}"],
        ]) {
            const href = "https://files.invalid/x";
            for (const content of ["", path]) {
                const got = classifySyncMessage(synced(22, { href, title: path, params }, { content }));
                if (!content || name !== path) assert.equal(got.text, `[file] ${name}`);
                assert.equal(got.attachments[0].fileName, path);
            }
            const now = classifyLiveMessage({ msgType: "share.file", content: { href, title: path, params } });
            assert.equal(now.text, `[file] ${name}`);
        }
        assert.equal(shownFileName("a/b.pdf"), "a/b.pdf");
        assert.equal(shownFileName(undefined), null);
    });

    it("a file's path must end as the file itself does; without its name the words stay", () => {
        const path = "/storage/emulated/0/Download/plan.pdf";
        assert.equal(isDevicePath("file", path, { fileName: "Plan B.PDF" }), true);
        assert.equal(isDevicePath("file", path, { ext: "pdf" }), true);
        assert.equal(isDevicePath("file", path, { fileName: "plan.docx" }), false);
        assert.equal(isDevicePath("file", path, { fileName: path }), false);
        assert.equal(isDevicePath("file", path), false);
        assert.equal(isDevicePath("video", path), false);
        assert.equal(isDevicePath("video", PATH), false, "a picture's path under a video");
    });

    it("goes from the rows stored with it, a few at a time and once; nothing else of them changes", () => {
        const raw = { src: "sync-v2", msgType: 3, content: PATH, attachments: [{ kind: "photo", url: PHOTO }] };
        for (let n = 1; n <= 5; n++) stored(n, "photo", raw, { text: PATH, has_attachment: 1 });
        stored(6, "photo", raw, { text: `look: ${PATH}` });
        stored(7, "text", { src: "sync-v2" }, { text: PATH });
        stored(8, "file", { attachments: [{ kind: "file", fileName: "plan.pdf" }] }, { text: "/sdcard/plan.pdf" });
        const named = "/sdcard/Download/Plan for the new year.pdf";
        const own = { attachments: [{ kind: "file", fileName: named }] };
        stored(11, "file", own, { text: `[file] ${named}` });
        stored(12, "file", own, { text: `see ${named}` });
        stored(9, "voice", null, { text: "/sdcard/a.aac" });
        stored(10, "file", { attachments: [{ kind: "file", fileName: "plan.pdf" }] }, { text: PATH });

        assert.equal(repairDevicePaths({ rows: 2 }), true);
        assert.deepEqual([row(2).text, row(3).text], ["[photo]", PATH]);
        closeDb();
        db = initDb(join(SANDBOX_CONFIG_DIR, `message-kinds-${seq}.sqlite`));
        while (repairDevicePaths({ rows: 2 }));

        for (let n = 1; n <= 5; n++) {
            assert.deepEqual([row(n).text, row(n).has_attachment, row(n).timestamp], ["[photo]", 1, TS + n]);
            assert.equal(parseRawData(row(n).raw_data).content, PATH, "the record keeps what came");
        }
        assert.equal(row(6).text, `look: ${PATH}`);
        assert.equal(row(7).text, PATH);
        assert.equal(row(8).text, "[file] plan.pdf");
        assert.equal(row(9).text, "[voice]");
        assert.equal(row(11).text, "[file] Plan for the new year.pdf");
        assert.equal(parseRawData(row(11).raw_data).attachments[0].fileName, named, "the record keeps the path");
        assert.equal(row(12).text, `see ${named}`);
        assert.equal(row(10).text, PATH, "the path of another file is what somebody wrote");
        assert.equal(devicePathsRepaired(), true);
        assert.equal(repairDevicePaths(), false);
        // The search and the rows' own proofs follow the new text.
        assert.deepEqual(
            searchMessages({ query: "emulated" })
                .map((m) => m.msgId)
                .sort(),
            [idOf(6), idOf(7), idOf(10)].sort(),
        );
        const proof = verifyMessageRows();
        assert.deepEqual([proof.ok, proof.bad, proof.missing], [12, 0, 0]);
    });
});

describe("who deleted a message for everyone, in the phone's copy", () => {
    let n = 0;
    beforeEach(() => (n = 0));
    /** A message of its own each time: a stored deletion is final, a later copy does not change it. */
    const gone = (msgType, uid) => {
        const line = uid === undefined ? undefined : JSON.stringify({ highLightsV2: [{ uid }] });
        const params = JSON.stringify({ is_deleted: true, ...(line && { custom_message: line }) });
        const info = classifySyncMessage(synced(msgType, { params }));
        stored(++n, info.type, info.raw, { text: info.text });
        return removalOf(row(n));
    };

    it("is named once the phone's id of them is known", () => {
        const admin = phoneId(`${seq}1`);
        assert.deepEqual(
            gone(36, admin),
            { removed: "recall" },
            "not said to be deleted while it is not known who did it",
        );
        assert.deepEqual(takeWantedIds(), [admin], "and is looked up");
        rememberOpaqueIds([[admin, ANN]]);
        const r = removalOf(row(1));
        assert.deepEqual([r.removed, r.removedBy.userId], ["delete-for-everyone", ANN]);
        assert.equal(previewOf([row(1)], BEN).removedBy.userId, ANN);
        assert.deepEqual(gone(33, phoneId(`${seq}9`)), { removed: "delete-for-everyone", removedBy: null });
    });

    it("a line that names nobody, or the sender, is a recall; the kind of an admin's deletion never is", () => {
        assert.deepEqual(gone(36), { removed: "recall" });
        assert.deepEqual(gone(36, BEN), { removed: "recall" });
        assert.deepEqual(gone(36, "0"), { removed: "recall" });
        assert.deepEqual(gone(33), { removed: "delete-for-everyone", removedBy: null });
    });
});
