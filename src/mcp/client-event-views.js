/**
 * What the changes made on another device, or by other people, look like to a chat client (./client-events.js): the
 * listener's friend and group events and the stored control events, each as one system event with the same names
 * (`threadId`, `threadType`, `userId`, `isSelf`, `action`), ids as text and nothing the client did not ask for.
 *
 * Pure functions: `null` for a change a chat client has nothing to do for.
 */
import { requestSource } from "../core/people-details.js";
import { isCommunityOf, isFrozen, isStatus } from "../core/group-picture.js";
import { FRIEND_EVENT_TYPE as F } from "../zalo/listener/friend-events.js";

const text = (v) => (v === undefined || v === null || v === "" ? null : String(v));
const number = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** An object, or the one JSON text holds; else null. */
function objectOf(v) {
    let o = v;
    if (typeof v === "string") {
        try {
            o = JSON.parse(v);
        } catch {
            return null;
        }
    }
    return o && typeof o === "object" && !Array.isArray(o) ? o : null;
}

/** `action` of a `friend` event, by the listener's type number. */
const FRIEND_ACTIONS = new Map([
    [F.ADD, "added"],
    [F.REMOVE, "removed"],
    [F.REQUEST, "request"],
    [F.UNDO_REQUEST, "request_undone"],
    [F.REJECT_REQUEST, "request_rejected"],
    [F.REQUEST_SENT, "request"],
    [F.SEEN_FRIEND_REQUEST, "requests_seen"],
    [F.BLOCK, "blocked"],
    [F.UNBLOCK, "unblocked"],
    [F.BLOCK_CALL, "call_blocked"],
    [F.UNBLOCK_CALL, "call_unblocked"],
    [F.ADD_CLOSE, "close_added"],
    [F.REMOVE_CLOSE, "close_removed"],
    [F.REFRESH, "list_changed"],
]);

/**
 * A friend event as the `friend` event's fields, or null (a pin of a 1-1 conversation is a `board` event; an unknown act).
 *
 * @param {object} event - the listener's `friend_event`
 * @param {{nameFor?: (userId: string, raw?: string|null) => string|null}} [deps]
 * @returns {{action: string, userId: string|null, userIds?: string[], name: string|null, message: string|null,
 *   source: string|null, sourceCode?: number, isSelf: boolean}|null}
 */
export function friendView(event, { nameFor = () => null } = {}) {
    const action = FRIEND_ACTIONS.get(event?.type);
    if (!action) return null;
    const d = event.data && typeof event.data === "object" && !Array.isArray(event.data) ? event.data : {};
    const many = Array.isArray(event.data) ? event.data.map(String) : null;
    const nobody = action === "requests_seen" || action === "list_changed" || many;
    const userId = nobody ? null : text(event.threadId);
    const isRequest = action === "request";
    return {
        action,
        userId,
        ...(many ? { userIds: many } : {}),
        name: userId ? (nameFor(userId, d.dName ?? d.displayName ?? d.dpn ?? null) ?? null) : null,
        message: isRequest ? text(d.message ?? d.msg ?? d.desc) : null,
        ...(isRequest ? requestSource(d.src ?? d.source) : { source: null }),
        isSelf: Boolean(event.isSelf),
    };
}

/** `action` of a `group` event, by the server's act. */
const GROUP_ACTIONS = Object.freeze({
    join: "joined",
    leave: "left",
    remove_member: "removed",
    block_member: "blocked",
    add_admin: "admin_added",
    remove_admin: "admin_removed",
    update: "renamed",
    update_avatar: "avatar",
    update_setting: "settings",
    new_link: "link",
    join_request: "join_request",
    join_accept: "join_request",
    group_type: "type",
    update_status: "status",
    new_group_invitation: "invitations",
    update_group_invitation: "invitations",
    remove_group_invitation: "invitations",
});

/**
 * A group event as the `group` event's fields, or null for a board change ({@link boardView}) or an unknown act.
 *
 * @param {object} event - the listener's `group_event`
 * @returns {{action: string, actorId: string|null, memberIds: string[], name?: string, avatar?: string, settings?: object,
 *   community?: true, link?: string, pending?: number, sendFrozen?: boolean, isSelf: boolean}|null}
 */
export function groupView(event) {
    const action = GROUP_ACTIONS[event?.act ?? event?.type];
    if (!action) return null;
    const d = event.data ?? {};
    const out = {
        action,
        actorId: text(d.sourceId ?? d.actorId),
        memberIds: (Array.isArray(d.updateMembers) ? d.updateMembers : []).map((m) => text(m?.id ?? m)).filter(Boolean),
        isSelf: Boolean(event.isSelf),
    };
    if (action === "renamed" && text(d.groupName)) out.name = String(d.groupName);
    if (action === "avatar" && text(d.avt ?? d.fullAvt)) out.avatar = String(d.avt ?? d.fullAvt);
    if (action === "settings" && objectOf(d.groupSetting)) out.settings = objectOf(d.groupSetting);
    if (action === "type" && isCommunityOf(d.groupType)) out.community = true;
    if (action === "link" && text(d.info?.group_link)) out.link = String(d.info.group_link);
    // Whether nobody may write there for now; left out when the event does not say, and the group is then read again.
    if (action === "status" && isStatus(d.status)) out.sendFrozen = isFrozen(d.status);
    const pending = number(d.totalPending ?? objectOf(d.extraData)?.totalPending);
    if (pending !== null) out.pending = pending;
    return out;
}

/** `action` of a `board` event, by the server's act. */
const BOARD_ACTIONS = Object.freeze({
    new_pin_topic: "pinned",
    pin_create: "pinned",
    unpin_topic: "unpinned",
    pin_unpin: "unpinned",
    update_pin_topic: "updated",
    reorder_pin_topic: "reordered",
    pin_reorder: "reordered",
    force_sync: "changed",
    pin_force_sync: "changed",
    remove_topic: "removed",
    remove_board: "removed",
    accept_remind: "accepted",
    reject_remind: "declined",
});

/** What a board item is, by Zalo's topic type; a note with a start time is a reminder. */
const TOPIC_KINDS = Object.freeze({ 0: "note", 1: "link", 2: "pinned_message", 3: "poll", 4: "reminder" });

/** What an `update_board` or `update_topic` did, by the topic's own `action`; anything else is an edit. */
const TOPIC_ACTIONS = Object.freeze({ 1: "created", 2: "updated", 3: "pinned" });

/**
 * A board change of a group, or of a 1-1 conversation's pins, as the `board` event's fields, or null for anything else.
 *
 * @param {object} event - the listener's `group_event` or `friend_event`
 * @returns {{action: string, kind: string|null, itemId: string|null, title: string|null, userId: string|null,
 *   isSelf: boolean}|null}
 */
export function boardView(event) {
    const act = event?.act ?? event?.type;
    const d = event?.data ?? {};
    const topic = d.groupTopic ?? d.topic ?? {};
    const action = ["update_board", "update_topic"].includes(act)
        ? (TOPIC_ACTIONS[topic.action] ?? "updated")
        : (BOARD_ACTIONS[act] ?? null);
    if (!action) return null;
    const params = objectOf(topic.params) ?? {};
    const answer = action === "accepted" || action === "declined";
    const kind = answer || Number(topic.startTime) > 0 ? "reminder" : (TOPIC_KINDS[topic.type] ?? null);
    return {
        action,
        kind,
        itemId: text(topic.id ?? topic.topicId ?? d.topicId),
        title: text(params.title ?? topic.title),
        userId: text(d.actorId ?? d.sourceId ?? (answer ? d.updateMembers?.[0] : null)),
        isSelf: Boolean(event.isSelf),
    };
}

/** `action` of a 1-1 reminder's change, by its control event (src/core/control-events.js). */
const REMINDER_ACTIONS = Object.freeze({
    reminder_created: "created",
    reminder_updated: "updated",
    reminder_removed: "removed",
});

/**
 * A 1-1 reminder made, edited or removed as the `board` event's fields, or null for any other control event.
 *
 * @param {object} ev - an event of src/core/control-events.js
 * @param {string} ownId
 */
export function reminderBoardView(ev, ownId) {
    const action = REMINDER_ACTIONS[ev?.event];
    if (!action) return null;
    const userId = text(ev.by ?? ev.removedBy);
    return {
        action,
        kind: "reminder",
        itemId: text(ev.reminderId),
        title: text(ev.title),
        userId,
        isSelf: userId === String(ownId),
    };
}

/** What a control event says changed on the account, for the `account_state_changed` event's `what`. */
export const ACCOUNT_CHANGES = Object.freeze({
    settings_changed: "settings",
    labels_changed: "labels",
    quick_messages_changed: "quick_messages",
    auto_reply_changed: "auto_reply",
    catalog_changed: "catalog",
    devices_changed: "devices",
    bank_accounts_changed: "bank_accounts",
    oa_block_changed: "blocked_official_accounts",
    stickers_changed: "stickers",
});
