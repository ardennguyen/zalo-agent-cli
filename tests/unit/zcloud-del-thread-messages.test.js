/**
 * A `del_thread` entry of the zCloud queue that records a "delete conversation" done on one of the account's
 * devices clears the cached messages at or before its anchor, as the live delete event does; a group-leave entry,
 * an entry another account sent, or anything else leaves the messages alone. A dry run writes nothing and reports
 * what a real walk would clear.
 *
 * Entries are hand-written from the live shape (`noiseId`, `action: 3`, `cliTs`, `msgInfo{msgType, srcId, destId,
 * destType, ts, extInfo.orgMsgs[{type, uidFrom, uidTo, clientDelMsgId, globalDelMsgId, destId}]}`); ids are
 * throwaway constants. No network, no socket.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, after, beforeEach, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { cloudPass } from "../../src/commands/sync.js";
import {
    initDb,
    getCloudItems,
    getMessages,
    getReactions,
    getSyncState,
    getThreadDeleteMarker,
    insertMessage,
    raiseDeleteMarker,
    setSyncState,
    upsertReaction,
    upsertThread,
} from "../../src/core/db.js";
import { conversationDeleteOf } from "../../src/zalo/zcloud.js";
import { syncCloudIndex } from "../../src/core/sync-v2/zcloud.js";

const OWN = "1001";
const PEER = "1002";
const OTHER = "1003";
const GROUP = "5001";
const ELSEWHERE = "9009";
const T0 = 1_790_000_000_000;

const ROOT = mkdtempSync(join(tmpdir(), "zalo-zcloud-delthread-"));
const opened = [];
let n = 0;

beforeEach(() => {
    opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
});

after(() => {
    for (const h of opened) {
        try {
            h.close();
        } catch {
            /* already closed */
        }
    }
    try {
        rmSync(ROOT, { recursive: true, force: true });
    } catch {
        /* a lingering WAL handle is not worth failing the run over */
    }
});

before(() => {
    assertSandboxed(CONFIG_DIR);
    assert.equal(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

/**
 * A conversation-delete `del_thread` entry: `by` deleted the conversation `uidTo` (type 2 a DM, 4 a group) at
 * `cliTs`, the anchor being `anchor` (its message id) / `anchorCli` (its client id).
 */
const convDelete = (
    noiseId,
    uidTo,
    cliTs,
    { group = false, by = OWN, anchor = "0", anchorCli = 0, uidFrom = PEER, destId = ELSEWHERE } = {},
) => ({
    noiseId,
    action: 3,
    actionType: null,
    cliTs,
    ts: cliTs + 3,
    msgInfo: {
        cliMsgId: 8000,
        glbMsgId: "8001",
        msgType: "chat.delete",
        srcId: by,
        destId: uidTo,
        destType: group ? 6 : 3,
        ts: cliTs,
        extInfo: {
            orgMsgs: [
                {
                    type: group ? 4 : 2,
                    uidFrom,
                    uidTo,
                    clientDelMsgId: anchorCli,
                    globalDelMsgId: anchor,
                    destId,
                },
            ],
        },
    },
    mediaInfo: {},
});

/** A group-leave `del_thread` entry. */
const leave = (noiseId, group, ts) => ({
    noiseId,
    action: 3,
    cliTs: ts,
    ts,
    msgInfo: { cliMsgId: 8100, msgType: "group.leave", srcId: OWN, destId: group, destType: 6, ts },
    mediaInfo: {},
});

/** A cached message of `threadId` at `ts`, with client id `cli`. */
const msg = (msgId, threadId, ts, { cli = null, localPath = null } = {}) =>
    insertMessage({
        msgId,
        threadId,
        senderId: PEER,
        senderName: "",
        text: `text ${msgId}`,
        timestamp: ts,
        type: "text",
        raw_data: JSON.stringify({ cliMsgId: cli ?? `c${msgId}` }),
        localPath,
    });

const msgIds = (threadId) =>
    getMessages(threadId, 1000)
        .map((m) => m.msgId)
        .sort();

const walk = (pages, extra = {}) => {
    let i = 0;
    return syncCloudIndex({
        ownId: OWN,
        selfChatId: OWN,
        pageSize: 300,
        verify: async () => {
            const page = pages[Math.min(i, pages.length - 1)];
            i++;
            return { mediaItems: page, lastNoiseId: `c${i}`, hasMore: i < pages.length ? 1 : 0 };
        },
        ...extra,
    });
};

/**
 * PEER's DM: m1 (T0), the anchor m2 (T0+50), m3 (T0+80, after the anchor but before the delete at T0+100), m4
 * (T0+200, after the delete). A message in another DM at T0.
 */
function seedDm() {
    upsertThread({ threadId: PEER, type: "user", name: "", lastUpdate: T0 });
    const file = join(ROOT, `m1-${n}.jpg`);
    writeFileSync(file, "x");
    msg("m1", PEER, T0, { localPath: file });
    msg("m2", PEER, T0 + 50, { cli: "7050" });
    msg("m3", PEER, T0 + 80);
    msg("m4", PEER, T0 + 200);
    msg("o1", OTHER, T0);
    upsertReaction({ msgId: "m1", threadId: PEER, userId: OTHER, icon: "/-heart", rType: 0, timestamp: T0 + 1 });
    upsertReaction({ msgId: "m4", threadId: PEER, userId: OTHER, icon: "/-heart", rType: 0, timestamp: T0 + 201 });
    return file;
}

describe("which del_thread entries are conversation deletes", () => {
    it("reads a DM delete: the conversation, the anchor, the anchor's time and the moment of the delete", () => {
        const d = conversationDeleteOf(convDelete("d", PEER, T0 + 100, { anchor: "m2", anchorCli: T0 + 48 }), OWN);
        assert.deepEqual(d, {
            threadId: PEER,
            group: false,
            globalDelMsgId: "m2",
            clientDelMsgId: String(T0 + 48),
            at: T0 + 48,
            deletedAt: T0 + 100,
        });
    });

    it("takes the sender as the DM when uidTo is the account, and never reads destId as the conversation", () => {
        const d = conversationDeleteOf(convDelete("d", OWN, T0 + 100, { uidFrom: PEER, destId: OTHER }), OWN);
        assert.equal(d.threadId, PEER);
        const g = conversationDeleteOf(convDelete("g", GROUP, T0 + 100, { group: true, destId: OWN }), OWN);
        assert.equal(g.threadId, GROUP);
        assert.equal(g.group, true);
    });

    it("is not a group leave, an entry sent by another account, a single-message type or an unknown account", () => {
        assert.equal(conversationDeleteOf(leave("l", GROUP, T0), OWN), null, "group leave");
        assert.equal(conversationDeleteOf(convDelete("d", PEER, T0, { by: OTHER }), OWN), null, "sent by another");
        const single = convDelete("d", PEER, T0);
        single.msgInfo.extInfo.orgMsgs[0].type = 1;
        assert.equal(conversationDeleteOf(single, OWN), null, "delete one message");
        assert.equal(conversationDeleteOf(convDelete("d", PEER, T0), null), null, "no account id");
        const media = convDelete("d", PEER, T0);
        media.msgInfo.msgType = "chat.photo";
        assert.equal(conversationDeleteOf(media, OWN), null, "another message type");
    });

    it("has no fallback cut when the anchor's client id is not a time", () => {
        assert.equal(conversationDeleteOf(convDelete("d", PEER, T0 + 100, { anchorCli: 0 }), OWN).at, 0);
        assert.equal(conversationDeleteOf(convDelete("d", PEER, T0 + 100, { anchorCli: 42 }), OWN).at, 0);
        const late = conversationDeleteOf(convDelete("d", PEER, T0 + 100, { anchorCli: T0 + 5 * 86_400_000 }), OWN);
        assert.equal(late.at, 0, "a client id far after the delete is not the anchor's time");
    });
});

describe("a conversation-delete del_thread clears the cache up to the anchor", () => {
    it("removes the messages at or before the cached anchor, their reactions and files, and raises the marker", async () => {
        const file = seedDm();
        const stats = await walk([[convDelete("d", PEER, T0 + 100, { anchor: "m2", anchorCli: T0 + 48 })]]);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"], "m3 came after the anchor: Zalo keeps it");
        assert.deepEqual(msgIds(OTHER), ["o1"]);
        assert.equal(getThreadDeleteMarker(PEER), T0 + 50);
        assert.deepEqual(
            getReactions({ threadId: PEER }).map((r) => r.msgId),
            ["m4"],
        );
        assert.equal(existsSync(file), false, "the downloaded file of a removed message is gone");
        assert.equal(stats.messagesCleared, 2);
        assert.equal(stats.conversationsCleared, 1);
        assert.equal(stats.conversationDeletes, 1);
        assert.deepEqual(stats.conversations, [{ threadId: PEER, group: false, cut: T0 + 50, messages: 2 }]);
    });

    it("finds the anchor by its client id when the message id is unknown", async () => {
        seedDm();
        await walk([[convDelete("d", PEER, T0 + 100, { anchor: "0", anchorCli: "7050" })]]);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"]);
    });

    it("cuts at the anchor's client time when the anchor is not cached, never at the moment of the delete", async () => {
        seedDm();
        await walk([[convDelete("d", PEER, T0 + 100, { anchor: "gone", anchorCli: T0 + 60 })]]);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"]);
        assert.equal(getThreadDeleteMarker(PEER), T0 + 60);
    });

    it("removes nothing when neither the anchor nor its time is known", async () => {
        seedDm();
        const stats = await walk([[convDelete("d", PEER, T0 + 100, { anchor: "gone", anchorCli: 0 })]]);
        assert.deepEqual(msgIds(PEER), ["m1", "m2", "m3", "m4"]);
        assert.equal(getThreadDeleteMarker(PEER), null);
        assert.equal(stats.messagesCleared, 0);
        assert.equal(stats.conversationsCleared, 0);
    });

    it("clears a group the same way", async () => {
        upsertThread({ threadId: GROUP, type: "group", name: "", lastUpdate: T0 });
        msg("g1", GROUP, T0);
        msg("g2", GROUP, T0 + 300);
        await walk([[convDelete("d", GROUP, T0 + 400, { group: true, anchor: "g1", destId: OWN })]]);
        assert.deepEqual(msgIds(GROUP), ["g2"]);
        assert.deepEqual(msgIds(OWN), [], "destId named the account: nothing is cleared there");
    });

    it("never lowers a higher marker, and a second walk changes nothing", async () => {
        seedDm();
        raiseDeleteMarker(PEER, T0 + 500);
        const entry = convDelete("d", PEER, T0 + 100, { anchor: "m2" });
        await walk([[entry]]);
        assert.equal(getThreadDeleteMarker(PEER), T0 + 500);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"]);
        const again = await walk([[entry]]);
        assert.equal(again.messagesCleared, 0);
        assert.equal(again.conversationsCleared, 0);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"]);
    });

    it("keeps the messages for a group leave and for a delete another account sent", async () => {
        upsertThread({ threadId: GROUP, type: "group", name: "", lastUpdate: T0 });
        msg("g1", GROUP, T0);
        seedDm();
        const stats = await walk([
            [leave("l", GROUP, T0 + 900), convDelete("d", PEER, T0 + 100, { by: OTHER, anchor: "m2" })],
        ]);
        assert.deepEqual(msgIds(GROUP), ["g1"]);
        assert.deepEqual(msgIds(PEER), ["m1", "m2", "m3", "m4"]);
        assert.equal(stats.messagesCleared, 0);
        assert.equal(stats.threadsCleared, 2, "both still clear the cloud index");
    });
});

describe("a dry run writes nothing", () => {
    const pages = () => [
        [
            {
                noiseId: "a1",
                action: 1,
                msgInfo: {
                    cliMsgId: 11,
                    glbMsgId: "g11",
                    msgType: "chat.photo",
                    srcId: PEER,
                    destId: OWN,
                    destType: 3,
                    ts: T0,
                },
                mediaInfo: { mediaSize: 10 },
                encryptInfo: {},
                ts: T0 + 5,
            },
        ],
        [convDelete("d1", PEER, T0 + 90, { anchor: "m1" }), convDelete("d2", PEER, T0 + 100, { anchor: "m2" })],
    ];

    it("reports the conversations and the cached messages a real walk would clear", async () => {
        const file = seedDm();
        const seen = [];
        const stats = await walk(pages(), { full: true, dryRun: true, onPage: (p) => seen.push(p) });
        assert.deepEqual(msgIds(PEER), ["m1", "m2", "m3", "m4"], "no message removed");
        assert.equal(existsSync(file), true);
        assert.equal(getThreadDeleteMarker(PEER), null);
        assert.equal(getCloudItems().length, 0, "no cloud item recorded");
        assert.deepEqual(seen, [], "no place saved");
        assert.equal(stats.swept, 0);
        assert.equal(stats.dryRun, true);
        assert.equal(stats.conversationDeletes, 2);
        assert.deepEqual(stats.conversations, [{ threadId: PEER, group: false, cut: T0 + 50, messages: 2 }]);
        assert.equal(stats.messagesCleared, 2);
        assert.equal(stats.conversationsCleared, 1);
    });

    it("counts what the real walk then clears", async () => {
        seedDm();
        const dry = await walk(pages(), { dryRun: true });
        const real = await walk(pages());
        assert.equal(real.messagesCleared, dry.messagesCleared);
        assert.deepEqual(real.conversations, dry.conversations);
        assert.deepEqual(msgIds(PEER), ["m3", "m4"]);
    });

    it("walks here even when a daemon could, and leaves the saved place alone", async () => {
        seedDm();
        setSyncState("cloudCursor", "saved");
        const r = await cloudPass(
            { getOwnId: () => OWN },
            {
                dryRun: true,
                full: true,
                walk: async () => {
                    throw new Error("a dry run must not go to the daemon");
                },
                verify: async () => ({ mediaItems: pages()[1], lastNoiseId: "next", hasMore: 0 }),
            },
        );
        assert.equal(r.status, "ok");
        assert.equal(r.stats.messagesCleared, 2);
        assert.equal(getSyncState("cloudCursor"), "saved");
        assert.deepEqual(msgIds(PEER), ["m1", "m2", "m3", "m4"]);
    });
});
