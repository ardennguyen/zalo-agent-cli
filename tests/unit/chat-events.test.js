/**
 * What happened in a conversation besides messages (src/core/chat-events.js): the listener's row, its sentence, and the
 * `event` a history row gives. Every id and name is made up.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { chatEventOf } from "../../src/core/chat-events.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { attachControlEvents } from "../../src/core/control-events.js";
import { closeDb, getMessages, initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import { storeConversationEventRow, storeGroupEventRow } from "../../src/core/live-store.js";

const OWN = "100";
const HA = "200";
const G = "4000000000000000301";
const DM = "300";
const AT = 1_790_198_411_011;

before(() => assertSandboxed(CONFIG_DIR));
beforeEach(() => {
    initDb(join(mkdtempSync(join(SANDBOX_HOME, "chat-events-")), "zalo.sqlite"));
    upsertThread({ threadId: G, type: "group", name: "Team", lastUpdate: 1 });
    upsertThread({ threadId: DM, type: "dm", name: "Lan", lastUpdate: 1 });
    insertMessage({
        msgId: "1",
        threadId: G,
        senderId: HA,
        senderName: "Hà",
        text: "hi",
        timestamp: 5,
        type: "text",
        raw_data: {},
    });
});
after(() => closeDb());

let n = 0;
/** One group event as the listener stores it: its row's text and its `event`. */
function heard(type, data, ownId = OWN) {
    const time = String(AT + n++ * 100_000);
    const r = storeGroupEventRow({ type, threadId: G, data: { sourceId: HA, time, ...data } }, { ownId });
    assert.equal(r.stored, true, r.reason);
    const row = getMessages(G, 100).find((m) => m.msgId === r.msgId);
    return { text: row.text, event: chatEventOf(row, ownId) };
}
const by = { userId: HA, displayName: "Hà" };

describe("a group's changes", () => {
    it("a new name, a new picture and the join link", () => {
        const renamed = heard("update", { groupName: "Nhóm mới" });
        assert.equal(renamed.text, 'Hà đổi tên nhóm thành "Nhóm mới".');
        assert.deepEqual(renamed.event, { kind: "renamed", by, byMe: false, name: "Nhóm mới" });
        const mine = heard("update_avatar", { sourceId: OWN });
        assert.equal(mine.text, "Bạn đổi ảnh đại diện nhóm.");
        assert.deepEqual([mine.event.kind, mine.event.byMe], ["avatar", true]);
        const unknown = heard("new_link", { sourceId: "999" });
        assert.equal(unknown.text, "Đã cập nhật link tham gia nhóm.", "nobody is guessed");
        assert.equal(unknown.event.kind, "link");
    });

    it("a setting: which one is known from the second event on, compared with the one before", () => {
        const first = heard("update_setting", { groupSetting: { joinAppr: 0, lockViewMember: 0, blockName: 0 } });
        assert.equal(first.text, "Hà đã thay đổi cài đặt nhóm.");
        assert.equal("setting" in first.event, false);
        const on = heard("update_setting", { groupSetting: { joinAppr: 1, lockViewMember: 0, blockName: 0 } });
        assert.equal(on.text, "Hà đã bật tính năng phê duyệt thành viên.");
        assert.deepEqual([on.event.setting, on.event.on], ["joinAppr", true]);
        const members = heard("update_setting", { groupSetting: { joinAppr: 1, lockViewMember: 1 }, sourceId: OWN });
        assert.equal(members.text, "Bạn chỉ cho phép trưởng/phó nhóm xem đầy đủ danh sách thành viên.");
        const other = heard("update_setting", { groupSetting: { joinAppr: 1, lockViewMember: 1, blockName: 1 } });
        assert.equal("setting" in other.event, false);
        const off = heard("update_setting", { groupSetting: { joinAppr: 0, lockViewMember: 1 } });
        assert.deepEqual([off.event.setting, off.event.on], ["joinAppr", false]);
    });

    it("pins say what was pinned", () => {
        const pin = (type, topic) => heard(type, { sourceId: undefined, actorId: HA, topic });
        const note = pin("new_pin_topic", { id: "31", type: 0, params: JSON.stringify({ title: "Lịch họp" }) });
        assert.equal(note.text, 'Hà ghim ghi chú "Lịch họp".');
        assert.deepEqual(note.event.item, { kind: "note", id: "31", title: "Lịch họp" });
        const poll = pin("unpin_topic", {
            id: "32",
            type: 3,
            params: JSON.stringify({ pollId: "88", question: "Ăn gì?" }),
        });
        assert.deepEqual(poll.event, {
            ...poll.event,
            kind: "unpinned",
            item: { kind: "poll", id: "88", title: "Ăn gì?" },
        });
        assert.equal(pin("new_pin_topic", { id: "33", type: 0, startTime: 9 }).event.item.kind, "reminder");
        assert.equal(pin("update_pin_topic", {}).text, "Hà cập nhật ghim một mục.");
    });

    it("members, and a new owner", () => {
        const people = (...ids) => ids.map((id) => ({ id, dName: `P${id}` }));
        const added = heard("join", { updateMembers: people("5", "6") });
        assert.deepEqual(
            [added.event.kind, added.event.members.map((m) => m.userId), added.event.members[0].displayName],
            ["joined", ["5", "6"], "P5"],
        );
        const owner = heard("add_admin", { creatorId: "5", updateMembers: people("5") });
        assert.deepEqual([owner.event.kind, owner.text], ["owner_changed", "P5 đã trở thành trưởng nhóm"]);
        assert.equal(heard("add_admin", { creatorId: "9", updateMembers: people("5") }).event.kind, "admin_added");
    });

    it("the group became a community: one line that names nobody; any other kind of group is no line", () => {
        const { text, event } = heard("group_type", { groupId: G, groupType: 2 });
        assert.equal(text, "Nhóm đã được nâng cấp lên cộng đồng");
        assert.deepEqual(event, { kind: "community", by, byMe: false });
        const other = { type: "group_type", threadId: G, data: { sourceId: HA, time: "9", groupType: 1 } };
        assert.equal(storeGroupEventRow(other, { ownId: OWN }).stored, false);
    });

    it("a row restored from the phone, and a message, have no event", () => {
        const row = { type: "group_event", raw_data: JSON.stringify({ src: "sync-v2", msgType: 20 }) };
        assert.equal(chatEventOf(row, OWN), null);
        assert.equal(chatEventOf({ type: "text", raw_data: "{}" }, OWN), null);
    });
});

describe("auto-delete and block sharing", () => {
    const HOUR = 3_600_000;
    const lines = (threadId) => getMessages(threadId, 50).filter((m) => m.type === "conv_event");
    const auto = (over) => ({ event: "auto_delete_changed", threadId: G, by: HA, ts: AT, control: {}, ...over });

    it("each is a line of the conversation, once however often it is told", () => {
        const ev = auto({ ttl: 24 * HOUR });
        assert.equal(storeConversationEventRow(ev, { ownId: OWN }).stored, true);
        storeConversationEventRow(ev, { ownId: OWN });
        const [row, ...more] = lines(G);
        assert.equal(more.length, 0);
        assert.equal(row.text, "Hà đã đặt thời gian tự xóa cho tin nhắn là 1 ngày.");
        assert.deepEqual(chatEventOf(row, OWN), { kind: "auto_delete", by, byMe: false, on: true, ttl: 24 * HOUR });
    });

    it("says why it ended by itself", () => {
        const ended = (subAct, ts) => {
            const r = storeConversationEventRow(auto({ ttl: 0, by: null, ts, control: { subAct } }), { ownId: OWN });
            return lines(G).find((m) => m.msgId === r.msgId);
        };
        const plan = ended(2, AT + 1);
        assert.equal(plan.text, "Tin nhắn tự xóa đã tắt do gói zBusiness hết hạn.");
        assert.deepEqual(chatEventOf(plan, OWN), {
            kind: "auto_delete",
            by: null,
            byMe: false,
            on: false,
            ttl: 0,
            ended: "plan",
        });
        assert.equal(chatEventOf(ended(3, AT + 2), OWN).ended, "owner");
        assert.equal(chatEventOf(ended(1, AT + 3), OWN).ended, "community");
        assert.equal("ended" in chatEventOf(ended(undefined, AT + 4), OWN), false);
    });

    it("block sharing, by the account itself", () => {
        const ev = { event: "block_sharing_changed", threadId: DM, blocked: true, by: OWN, ts: AT };
        storeConversationEventRow(ev, { ownId: OWN });
        const [row] = lines(DM);
        assert.equal(row.text, "Bạn đã bật Chặn chia sẻ.");
        assert.deepEqual([chatEventOf(row, OWN).on, chatEventOf(row, OWN).byMe], [true, true]);
    });

    it("block sharing that ended by itself says why, where that reason can be", () => {
        let ts = AT;
        const off = (subAct, over = {}) => {
            const ev = { threadId: G, threadType: "group", blocked: false, by: HA, ts: ++ts, control: { subAct } };
            const r = storeConversationEventRow({ event: "block_sharing_changed", ...ev, ...over }, { ownId: OWN });
            const row = lines(over.threadId ?? G).find((m) => m.msgId === r.msgId);
            return [row.text, chatEventOf(row, OWN).ended];
        };
        const byHand = "Hà đã cho phép chia sẻ nội dung trò chuyện này.";
        assert.deepEqual(off(1), ["Chặn chia sẻ không được hỗ trợ trong cộng đồng.", "community"]);
        assert.deepEqual(off(3), ["Chặn chia sẻ đã tắt do nhóm đổi trưởng nhóm.", "owner"]);
        assert.deepEqual(off(2, { by: OWN }), ["Chặn chia sẻ đã tắt do gói zBusiness hết hạn.", "plan"]);
        assert.deepEqual(off(2), [byHand, undefined], "somebody else's plan is not told");
        assert.deepEqual(off(0), [byHand, undefined]);
        assert.deepEqual(off(1, { threadId: DM, threadType: "dm" }), [byHand, undefined], "a chat of two is none");
        const on = off(1, { blocked: true });
        assert.deepEqual(on, ["Hà đã bật Chặn chia sẻ.", undefined]);
    });

    it("a conversation the cache does not know gets no line", () => {
        assert.equal(storeConversationEventRow(auto({ threadId: "12345", ttl: 0 })).stored, false);
    });

    it("the listener's control handler writes it", () => {
        const kept = [];
        const subs = new Map();
        const h = attachControlEvents({
            tap: { on: (cmd, fn) => (subs.set(cmd, fn), () => subs.delete(cmd)) },
            ownId: OWN,
            log: () => {},
            storeLine: (ev, opts) => kept.push([ev.event, ev.threadId, opts.ownId]),
        });
        const data = { threadId: DM, isGroup: false, ttl: HOUR };
        subs.get(601)({
            cmd: 601,
            data: { controls: [{ content: { act_type: "conv_settings", act: "update_ttl", data, ts: AT } }] },
        });
        h.stop();
        assert.deepEqual(kept, [["auto_delete_changed", DM, OWN]]);
    });
});
