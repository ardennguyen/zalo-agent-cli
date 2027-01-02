/**
 * What happened in a conversation besides messages, as a sentence and as data: a group renamed, its picture, settings,
 * join link or pins changed, members come and gone, made a community, the auto-delete time set, sharing blocked. The listener keeps each
 * as a row (./live-store.js); `zalo_get_history` and `msg history --json` give the row's `event` beside its sentence, so
 * a screen can write it in the reader's language.
 *
 * The sentences are Vietnamese, as the phone's own copy of the same lines is.
 */
import { parseRawData } from "./cached-message.js";
import { nameFor } from "./contact-names.js";
import { lastSenderNameIn } from "./db.js";
import { isCommunityOf } from "./group-picture.js";

/** The row type of a change of the conversation itself (auto-delete, block sharing). */
export const CONVERSATION_EVENT_TYPE = "conv_event";

/** `event.kind` by the listener's group event type. */
const KINDS = Object.freeze({
    join: "joined",
    leave: "left",
    remove_member: "removed",
    block_member: "blocked",
    add_admin: "admin_added",
    remove_admin: "admin_removed",
    update: "renamed",
    update_avatar: "avatar",
    update_setting: "setting",
    new_link: "link",
    new_pin_topic: "pinned",
    update_pin_topic: "pin_updated",
    unpin_topic: "unpinned",
    group_type: "community",
});

/**
 * Whether a group event says something the conversation shows: a changed kind of group does only when the group became
 * a community.
 *
 * @param {string} type - the event type, lower case
 * @param {object} data - the event's data
 * @returns {boolean}
 */
export const isToldEvent = (type, data) => type !== "group_type" || isCommunityOf(data?.groupType);

const MEMBER_KINDS = new Set(["joined", "left", "removed", "blocked", "admin_added", "admin_removed", "owner_changed"]);
const PIN_KINDS = new Set(["pinned", "pin_updated", "unpinned"]);

/** The group settings Zalo writes a line about. */
export const TOLD_SETTINGS = Object.freeze(["joinAppr", "lockViewMember"]);

/** Why an auto-delete time or a block of sharing ended by itself, by the control's `subAct`. */
const ENDED = Object.freeze({ 1: "community", 2: "plan", 3: "owner" });

/** What a pinned item is, by Zalo's topic type. */
const TOPIC_KINDS = Object.freeze({ 0: "note", 1: "link", 2: "message", 3: "poll", 4: "reminder" });

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const text = (v) => (v === undefined || v === null || String(v).trim() === "" ? null : String(v).trim());
const objectOf = (v) => {
    if (v && typeof v === "object") return v;
    try {
        const o = JSON.parse(v);
        return o && typeof o === "object" ? o : {};
    } catch {
        return {};
    }
};

/**
 * What a pin names, by Zalo's topic type; a note with a start time is a reminder.
 *
 * @param {object} data - the event's data
 * @returns {{kind: string|null, id: string|null, title: string|null}}
 */
export function pinnedItem(data) {
    const t = objectOf(data?.topic ?? data?.groupTopic);
    const params = objectOf(t.params);
    const kind = Number(t.startTime) > 0 ? "reminder" : (TOPIC_KINDS[t.type ?? t.topicType] ?? null);
    return {
        kind,
        id: text(kind === "poll" ? (params.pollId ?? t.id ?? t.topicId) : (t.id ?? t.topicId)),
        title: text(kind === "message" ? (params.title ?? params.msg) : (params.question ?? params.title ?? t.title)),
    };
}

/** A person of an event: `{userId, displayName}`, alias first, else the name their messages there carried. */
const personOf = (id, threadId, name = null) => ({
    userId: String(id),
    displayName: nameFor(id, name) ?? lastSenderNameIn(threadId, id) ?? null,
});

/**
 * Whether an `add_admin` event names a new owner: Zalo sends the owner that way too, alone in the list.
 *
 * @param {string} type
 * @param {object} data
 * @returns {boolean}
 */
export function isNewOwner(type, data) {
    const people = Array.isArray(data?.updateMembers) ? data.updateMembers : [];
    return type === "add_admin" && people.length === 1 && text(data.creatorId) === (text(people[0]?.id) ?? "");
}

/** The data of a stored group event. */
function groupEventData(stored, threadId, ownId) {
    const d = stored?.data ?? {};
    const kind = isNewOwner(stored?.type, d) ? "owner_changed" : KINDS[stored?.type];
    if (!kind || !isToldEvent(stored.type, d)) return null;
    const by = text(d.sourceId ?? d.actorId);
    const out = {
        kind,
        by: by ? personOf(by, threadId) : null,
        byMe: by !== null && by === String(ownId ?? ""),
    };
    if (MEMBER_KINDS.has(kind)) {
        out.members = (Array.isArray(d.updateMembers) ? d.updateMembers : [])
            .filter((m) => m?.id)
            .map((m) => personOf(m.id, threadId, text(m.dName)));
    }
    if (kind === "renamed" && text(d.groupName)) out.name = text(d.groupName);
    if (kind === "setting" && stored.setting) {
        out.setting = stored.setting.name;
        out.on = stored.setting.on;
    }
    if (PIN_KINDS.has(kind)) out.item = pinnedItem(d);
    return out;
}

/**
 * The `event` of a system row, or null: from what the listener stored with it. A row restored from the phone holds only
 * the phone's sentence.
 *
 * @param {object} row - a `messages` row
 * @param {string|null} [ownId]
 * @returns {{kind: string, by: {userId: string, displayName: string|null}|null, byMe: boolean, members?: object[],
 *   name?: string, setting?: string, on?: boolean, ttl?: number, ended?: string, item?: object}|null}
 */
export function chatEventOf(row, ownId = null) {
    if (row?.type !== "group_event" && row?.type !== CONVERSATION_EVENT_TYPE) return null;
    const raw = parseRawData(row.raw_data);
    if (row.type === "group_event") return groupEventData(raw.groupEvent, row.threadId, ownId);
    const e = raw.convEvent;
    if (!e?.kind) return null;
    const by = text(e.by);
    return {
        kind: e.kind,
        by: by ? personOf(by, row.threadId) : null,
        byMe: by !== null && by === String(ownId ?? ""),
        on: Boolean(e.on),
        ...(e.kind === "auto_delete" && { ttl: Number(e.ttl) || 0 }),
        ...(e.ended && { ended: e.ended }),
    };
}

const ITEM_WORDS = Object.freeze({
    message: "tin nhắn",
    link: "link",
    note: "ghi chú",
    poll: "bình chọn",
    reminder: "nhắc hẹn",
});

/** "Bạn ghim …" or "Hà ghim …"; without a known name, the action alone with a capital. */
function said(actor, action) {
    return actor ? `${actor} ${action}` : `${action[0].toUpperCase()}${action.slice(1)}`;
}

/**
 * The sentence of a group event that is not about members.
 *
 * @param {string} type - the event type, lower case
 * @param {object} data - the event's data
 * @param {{actor: string|null, setting?: {name: string, on: boolean}|null}} ctx - `actor`: who did it, "Bạn" for this
 *   account, null when not known
 * @returns {string|null} null for a type it has no sentence for
 */
export function groupChangeSentence(type, data, { actor, setting = null }) {
    const kind = KINDS[type];
    if (kind === "renamed") {
        const name = text(data?.groupName);
        return name ? said(actor, `đổi tên nhóm thành "${name}".`) : null;
    }
    // Zalo names nobody here: a large group can become one by itself.
    if (kind === "community") return "Nhóm đã được nâng cấp lên cộng đồng";
    if (kind === "avatar") return said(actor, "đổi ảnh đại diện nhóm.");
    if (kind === "link") return said(actor, "đã cập nhật link tham gia nhóm.");
    if (kind === "setting") {
        const line = {
            joinAppr: ["đã tắt tính năng phê duyệt thành viên.", "đã bật tính năng phê duyệt thành viên."],
            lockViewMember: [
                "cho phép mọi người xem danh sách thành viên.",
                "chỉ cho phép trưởng/phó nhóm xem đầy đủ danh sách thành viên.",
            ],
        }[setting?.name]?.[Number(setting.on)];
        return said(actor, line ?? "đã thay đổi cài đặt nhóm.");
    }
    if (!PIN_KINDS.has(kind)) return null;
    const item = pinnedItem(data);
    const what = `${ITEM_WORDS[item.kind] ?? "một mục"}${item.title ? ` "${item.title}"` : ""}.`;
    return said(actor, `${{ pinned: "ghim", pin_updated: "cập nhật ghim", unpinned: "bỏ ghim" }[kind]} ${what}`);
}

/** "1 giờ", "7 ngày". */
const period = (ms) => (ms % DAY_MS === 0 ? `${ms / DAY_MS} ngày` : `${Math.round(ms / HOUR_MS)} giờ`);

/**
 * A changed auto-delete time or block of sharing (./control-events.js), as the row to keep: its data and its sentence.
 *
 * @param {object} ev - `auto_delete_changed` or `block_sharing_changed`
 * @param {{ownId?: string|null, nameOf?: (id: string) => string|null}} [ctx]
 * @returns {{event: {kind: string, on: boolean, ttl?: number, by: string|null, ended?: string}, text: string}|null}
 */
export function conversationEvent(ev, { ownId = null, nameOf = (id) => nameFor(id) } = {}) {
    const by = text(ev?.by) === "0" ? null : text(ev?.by);
    const actor = by === null ? null : by === String(ownId ?? "") ? "Bạn" : nameOf(by);
    if (ev?.event === "auto_delete_changed" && ev.ttl !== null) {
        const ttl = Number(ev.ttl) || 0;
        const ended = ttl > 0 ? null : (ENDED[Number(ev.control?.subAct)] ?? null);
        const sentence = ended
            ? {
                  community: "Tin nhắn tự xóa đã tắt vì không được hỗ trợ trong cộng đồng.",
                  plan: "Tin nhắn tự xóa đã tắt do gói zBusiness hết hạn.",
                  owner: "Tin nhắn tự xóa đã tắt do nhóm đổi trưởng nhóm.",
              }[ended]
            : said(
                  actor,
                  ttl > 0 ? `đã đặt thời gian tự xóa cho tin nhắn là ${period(ttl)}.` : "đã tắt tin nhắn tự xóa.",
              );
        return { event: { kind: "auto_delete", on: ttl > 0, ttl, by, ...(ended && { ended }) }, text: sentence };
    }
    if (ev?.event === "block_sharing_changed") {
        const on = Boolean(ev.blocked);
        // A group's own reasons; the plan's end is told to the one whose plan it was.
        const reason = on ? null : (ENDED[Number(ev.control?.subAct)] ?? null);
        const ended = (reason === "plan" ? actor === "Bạn" : ev.threadType === "group") ? reason : null;
        const sentence = {
            community: "Chặn chia sẻ không được hỗ trợ trong cộng đồng.",
            plan: "Chặn chia sẻ đã tắt do gói zBusiness hết hạn.",
            owner: "Chặn chia sẻ đã tắt do nhóm đổi trưởng nhóm.",
        }[ended];
        return {
            event: { kind: "block_sharing", on, by, ...(ended && { ended }) },
            text: sentence ?? said(actor, on ? "đã bật Chặn chia sẻ." : "đã cho phép chia sẻ nội dung trò chuyện này."),
        };
    }
    return null;
}
