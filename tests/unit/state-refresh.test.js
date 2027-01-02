/**
 * src/core/state-refresh.js: after Zalo dropped part of a queue, the read state and the receipts are asked again and
 * stored. Requests go to a fake reader; ids are throwaway constants.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    getMessageById,
    getReadStates,
    initDb,
    insertMessage,
    recordReadWatermark,
    upsertThread,
} from "../../src/core/db.js";
import { isCommunity, noteGroupMembers } from "../../src/core/group-picture.js";
import { onFacesLearned } from "../../src/core/member-lookup.js";
import { refreshAfterLoss, statusReceipts } from "../../src/core/state-refresh.js";

const OWN = "1001";
const PEER = "1002";
const OTHER = "1003";
const GROUP = "7001";

const ROOT = mkdtempSync(join(tmpdir(), "zalo-state-refresh-"));
const opened = [];

before(() => assertSandboxed(CONFIG_DIR));
beforeEach(() => {
    opened.push(initDb(join(ROOT, `db${opened.length}.sqlite`)));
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

function put(threadId, type, msgId, senderId, msgStatus = 3) {
    upsertThread({ threadId, type, name: "", lastUpdate: Number(msgId) });
    insertMessage({
        msgId,
        threadId,
        senderId,
        senderName: "",
        text: "x",
        timestamp: Number(msgId),
        type: "text",
        msgStatus,
        raw_data: {},
        has_attachment: false,
    });
}

const api = {
    getOwnId: () => OWN,
    getGroupInfo: async () => ({ gridInfoMap: { [GROUP]: { memVerList: [`${OWN}_0`, `${PEER}_0`, `${OTHER}_3`] } } }),
};

describe("statusReceipts", () => {
    it("reads who was sent and who read, and skips an id of 0", () => {
        const reply = { statusInfos: [{ ids: [{ id: PEER, seen: "0", deliver: "9" }] }] };
        assert.deepEqual(statusReceipts(reply, { threadId: PEER, isGroup: false }), [
            { status: 4, receipt: { type: 0, threadId: PEER, data: { msgId: "9", deliveredUids: [PEER] } } },
        ]);
        assert.deepEqual(statusReceipts(null, { threadId: PEER, isGroup: false }), []);
    });
});

describe("refreshAfterLoss", () => {
    it("asks only for unread chats and for our own unread last messages, and stores what comes back", async () => {
        put(PEER, "dm", "100", PEER);
        recordReadWatermark({ threadId: PEER, msgId: "50" });
        put(OTHER, "dm", "200", OWN);
        put(GROUP, "group", "300", OWN);
        const asked = [];
        const read = async (_api, name, args) => {
            asked.push([name, args]);
            if (name === "last-seen") return { clearUnreadInfo: [{ idTo: PEER, lastMsgId: "100", isGroup: 0 }] };
            const id = name === "message-status" ? OTHER : PEER;
            const upTo = name === "message-status" ? "200" : "300";
            return { statusInfos: [{ ids: [{ id, seen: upTo, deliver: upTo }] }] };
        };
        const { reads, moved } = await refreshAfterLoss({ api, ownId: OWN, read });
        assert.deepEqual(
            asked.sort((a, b) => a[0].localeCompare(b[0])),
            [
                ["group-message-status", { data: [{ tId: GROUP, ids: [PEER, OTHER] }] }],
                ["last-seen", { oneone: [PEER], group: [] }],
                ["message-status", { data: [{ tId: OTHER }] }],
            ],
        );
        assert.deepEqual(reads, [{ kind: "read", threadId: PEER, isGroup: false, lastReadMsgId: "100" }]);
        assert.equal(getReadStates([PEER], OWN).get(PEER).unreadAfter, 0, "the chat is no longer unread");
        assert.equal(getMessageById("200").msgStatus, 5, "our 1-1 message shows as read");
        assert.ok(moved.some((m) => m.threadId === GROUP && m.userId === PEER && m.status === "seen"));
    });

    it("the groups known are read again, 100 at a time: one became a community meanwhile", async () => {
        const info = (type) => ({ type, memVerList: [`${OWN}_0`, `${PEER}_0`], totalMember: 2 });
        const ids = Array.from({ length: 101 }, (_, i) => String(8000 + i));
        noteGroupMembers(Object.fromEntries(ids.map((id) => [id, info(1)])));
        const sizes = [];
        const getGroupInfo = async (asked) => {
            sizes.push(asked.length);
            return { gridInfoMap: Object.fromEntries(asked.map((id) => [id, info(id === "8100" ? 2 : 1)])) };
        };
        let told = 0;
        const stop = onFacesLearned(() => told++);
        const read = async () => ({});
        const { groups } = await refreshAfterLoss({ api: { ...api, getGroupInfo }, ownId: OWN, read });
        assert.deepEqual([groups, sizes, told], [101, [100, 1], 1]);
        assert.deepEqual([isCommunity("8100"), isCommunity("8000")], [true, false]);
        const refused = async () => {
            throw new Error("busy");
        };
        const after = await refreshAfterLoss({ api: { ...api, getGroupInfo: refused }, ownId: OWN, read });
        stop();
        assert.deepEqual([after.groups, told], [0, 1], "a refusal is no change and throws nothing");
    });

    it("a refused read is said, and the other part still runs", async () => {
        put(PEER, "dm", "100", PEER);
        recordReadWatermark({ threadId: PEER, msgId: "50" });
        put(OTHER, "dm", "200", OWN);
        const lines = [];
        const read = async (_api, name) => {
            if (name === "last-seen") throw new Error("busy");
            return { statusInfos: [{ ids: [{ id: OTHER, seen: "200", deliver: "200" }] }] };
        };
        const out = await refreshAfterLoss({ api, ownId: OWN, read, log: (l) => lines.push(l) });
        assert.deepEqual(out.reads, []);
        assert.ok(out.moved.length > 0);
        assert.ok(lines.some((l) => l.includes("busy")));
    });
});
