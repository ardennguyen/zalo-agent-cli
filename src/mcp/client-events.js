/**
 * What a chat client on this server needs beside the incoming messages (`clientEvents`, src/core/deploy-policy.js; off
 * by default), added to the live buffer and to nothing else:
 *
 * - every message the account sends itself, on a device or through the engine, as a message marked `isSelf: true` with
 *   its `sentFrom` (`device`, `engine`, or `console`: sent through the engine, typed by the owner);
 * - a live reaction, as a system event `reaction` (ids, its `icon`, and `count`, the message's reactions now);
 * - a conversation read or marked unread on another device, as a system event `read_state` (ids only);
 * - someone typing or sending a file, as a system event `typing` (ids only), which is gone after Zalo's own time;
 * - what other people and the account's other devices changed, each as a system event of its own `type`: `receipt` (how
 *   far someone read, or was sent, a conversation), `recall` (the account's own message; another person's comes to every
 *   reader as `undo`), `message_changed` (its live location or live video ended), `message_deleted` and `conversation_deleted` (for this account only), `friend`, `group`, `board`
 *   (pins, notes, polls, reminders), `reminder_due`, `conversation_state` (pin, mute, archive, labels, auto-delete),
 *   `account_state_changed` (`what`: a list or setting to read again), `emoji_status` (a friend's, or the account's own,
 *   set or removed), `presence` and `resync` (./client-event-views.js);
 *   one that happened while the client was away carries `catchUp: true`, so nobody rings a bell for it;
 * - after a catch-up, how many messages came back and whether some may still be missing, as a system event `coverage`
 *   (counts and times only, #86). A client reads the messages themselves from the history.
 *
 * The router, the agents' calls and the webhook go on as without it: each entry is marked `forClient`, and the buffer
 * gives those only to a reader that asks for them (src/mcp/message-buffer.js): the account owner's own connection, bound
 * to no agent, and `mcp wait --client-events`. Any other reader neither gets them nor wakes for them. A message the
 * router put in the buffer itself (My Documents, a call by the owner) is not added a second time.
 *
 * The watch filter applies; the noise filter (stickers, a lone emoji) does not, as it spares agents. A hidden chat's
 * message is left out under `exclude`, and the tools show it without content under `contentless`; its events come only
 * under `include`, and its messages count in `coverage` only then.
 */
import { isAlarmingGap } from "../core/listener-lifecycle.js";
import { ACCOUNT_CHANGES, boardView, friendView, groupView, reminderBoardView } from "./client-event-views.js";

/** How long Zalo shows someone as typing, or as sending a file, after the last word of it. */
export const TYPING_MS = Object.freeze({ typing: 10_000, fsending: 20_000 });

/** What a file-sending push says (`act`) and what is sent (`fType`). */
const FILE_ACT = { stopped: 2, albumBegins: 3, albumEnds: 4 };
const FOLDER = 2;

/** The marks of a file-sending push; null for an album on its way, which Zalo does not show as a file. */
function fileSending(data) {
    let f = data?.fdata;
    try {
        if (typeof f === "string") f = JSON.parse(f);
    } catch {
        f = null;
    }
    const act = Number(f?.act);
    if (act === FILE_ACT.albumBegins || act === FILE_ACT.albumEnds) return null;
    return { ...(Number(f?.fType) === FOLDER && { folder: true }), ...(act === FILE_ACT.stopped && { ended: true }) };
}

/** How long the latest receipt of a person, or their last-online time, is kept for a client that has not read it. */
const RECEIPT_MS = 60 * 60_000;
const PRESENCE_MS = 5 * 60_000;
/** A person's last-online time is told at most this often. */
export const PRESENCE_EVERY_MS = 60_000;

const iso = (ts) => new Date(ts).toISOString();

/**
 * @param {object} o
 * @param {{push: Function, pushSystem: Function}} o.buffer
 * @param {() => boolean} o.enabled - read at each event, so a policy change counts from the next one
 * @param {string} o.ownId
 * @param {(threadId: string, threadType: "dm"|"group") => boolean} o.watches
 * @param {() => "exclude"|"contentless"|"include"} o.hiddenMode
 * @param {(threadId: string) => boolean} o.isHidden
 * @param {(msgIds: string[]) => number} [o.countOf] - how many reactions the first of these messages has now
 * @param {(userId: string, raw?: string|null) => string|null} [o.nameFor] - a person's name as Zalo shows it to the owner
 * @returns {Record<string, (...args: any[]) => boolean>} one function per kind (`own`, `reaction`, `readState`, `typing`,
 *   `coverage`, `receipts`, `recall`, `deleted`, `changed`, `friend`, `group`, `board`, `poll`, `reminderDue`, `control`,
 *   `conversationState`, `account`, `presence`, `resync`); each says whether it added something
 */
export function createClientEvents({
    buffer,
    enabled,
    ownId,
    watches,
    hiddenMode,
    isHidden,
    nameFor = () => null,
    countOf = () => 0,
}) {
    const shown = (threadId, threadType) =>
        watches(threadId, threadType) && (hiddenMode() === "include" || !isHidden(threadId));
    /** The gaps the last `coverage` event named, so the same ones are not told after every catch-up. */
    let toldPending = "";
    /** When each person's last-online time was last told. */
    const toldOnline = new Map();

    /**
     * Add one system event of a conversation (or, with `threadId` null, of the account).
     * @param {{threadId?: string|null, threadType?: "dm"|"group"|null, catchUp?: boolean}} event
     * @param {{key: string, ttlMs: number}} [moment] - only the latest with this key is kept, for this long
     */
    const tell = ({ catchUp, ...event }, moment = null) => {
        if (!enabled()) return false;
        if (event.threadId && !shown(event.threadId, event.threadType)) return false;
        const entry = { ...event, ...(catchUp ? { catchUp: true } : {}), forClient: true };
        if (moment) buffer.pushMoment(moment.key, entry, moment.ttlMs);
        else buffer.pushSystem(entry);
        return true;
    };
    /** Whether a person may be named: their 1-1 conversation is not a hidden one. */
    const mayName = (userId) => !userId || hiddenMode() === "include" || !isHidden(String(userId));
    /** A person in a line people read. */
    const who = (userId) => (userId ? (nameFor(String(userId)) ?? String(userId)) : "someone");
    const tellBoard = (threadId, threadType, view, catchUp) =>
        tell({
            type: "board",
            threadId,
            threadType,
            ...view,
            catchUp,
            text: `Board ${view.kind ?? "item"} ${view.action}${view.title ? ` "${view.title}"` : ""} in ${threadId}`,
        });

    return {
        /** How far people read, or were sent, a conversation (src/core/live-store.js `storeReceipts` `moved`). */
        receipts(moved) {
            let any = false;
            for (const m of moved ?? []) {
                const added = tell(
                    {
                        type: "receipt",
                        threadId: m.threadId,
                        threadType: m.isGroup ? "group" : "dm",
                        userId: m.userId,
                        status: m.status,
                        upToMsgId: m.msgId,
                        text: `${m.status === "seen" ? "Seen" : "Delivered"} up to message ${m.msgId} in ${m.threadId}`,
                    },
                    { key: `receipt:${m.threadId}:${m.userId}:${m.status}`, ttlMs: RECEIPT_MS },
                );
                any = added || any;
            }
            return any;
        },

        /** One of the account's own messages recalled, on this device or another. */
        recall(undo, applied) {
            if (!undo?.isSelf) return false;
            const c = undo.data?.content ?? {};
            const id = (v) => (v && String(v) !== "0" ? String(v) : null);
            const threadId = String(undo.threadId ?? "");
            const msgIds = [applied?.msgId ?? id(c.globalMsgId)].filter(Boolean);
            if (!threadId) return false;
            return tell({
                type: "recall",
                threadId,
                threadType: undo.isGroup || undo.type === 1 ? "group" : "dm",
                msgIds,
                cliMsgId: id(c.cliMsgId),
                isSelf: true,
                text: `You recalled message ${msgIds[0] ?? "?"} in ${threadId}`,
            });
        },

        /** Messages deleted for this account or for everyone, or a whole conversation (src/core/live-store.js `storeLiveDelete`). */
        deleted(msg, removal) {
            const applied = removal?.applied ?? [];
            const threadType = msg?.type === 1 ? "group" : "dm";
            const idsOf = (list) => list.filter((r) => !r.conversation).map((r) => String(r.msgId));
            const forAll = applied.filter((r) => r.reason === "delete-for-everyone");
            const msgIds = idsOf(applied.filter((r) => !forAll.includes(r)));
            const threadId = String(msg?.threadId ?? "");
            let any = false;
            if (msgIds.length && threadId)
                any = tell({
                    type: "message_deleted",
                    threadId,
                    threadType,
                    msgIds,
                    text: `Deleted for you: ${msgIds.join(", ")} in ${threadId}`,
                });
            if (forAll.length && threadId) {
                const removedBy = forAll[0].removedBy ?? null;
                const added = tell({
                    type: "message_deleted",
                    threadId,
                    threadType,
                    msgIds: idsOf(forAll),
                    forEveryone: true,
                    removedBy,
                    text: `Deleted for everyone by ${who(removedBy)}: ${idsOf(forAll).join(", ")} in ${threadId}`,
                });
                any = added || any;
            }
            for (const r of applied.filter((x) => x.conversation)) {
                const added = tell({
                    type: "conversation_deleted",
                    threadId: r.threadId,
                    threadType,
                    upToMsgId: r.msgId ? String(r.msgId) : null,
                    text: `Conversation deleted: ${r.threadId}`,
                });
                any = added || any;
            }
            return any;
        },

        /** A stored message that shows something else now (src/core/live-store.js `storeLiveUpdate`). */
        changed(msg, update) {
            const threadId = String(msg?.threadId ?? "");
            if (!update?.stored || !threadId) return false;
            const { msgId, change } = update;
            return tell({
                type: "message_changed",
                threadId,
                threadType: msg.type === 1 ? "group" : "dm",
                msgIds: [msgId],
                change,
                text: `Message ${msgId} in ${threadId}: ${change.replaceAll("_", " ")}`,
            });
        },

        /** The friend list, a request, a block (the listener's `friend_event`); a 1-1 pin is a `board` event. */
        friend(event) {
            const pin = boardView(event);
            if (pin) return event.threadId ? tellBoard(String(event.threadId), "dm", pin, event.catchUp) : false;
            const view = friendView(event, { nameFor });
            if (!view || !mayName(view.userId)) return false;
            if (view.userIds) view.userIds = view.userIds.filter(mayName);
            if (view.userIds && !view.userIds.length) return false;
            return tell({
                type: "friend",
                ...view,
                catchUp: event.catchUp,
                text: `Friends: ${view.action.replaceAll("_", " ")}${view.userId ? ` (${view.name ?? view.userId})` : ""}`,
            });
        },

        /** A group's members, name, picture, settings, requests, or its board (the listener's `group_event`). */
        group(event) {
            const threadId = event?.threadId ? String(event.threadId) : null;
            const board = boardView(event);
            if (board) return threadId ? tellBoard(threadId, "group", board, event.catchUp) : false;
            const view = groupView(event);
            if (!view) return false;
            return tell({
                type: "group",
                threadId,
                threadType: "group",
                ...view,
                catchUp: event.catchUp,
                text: `Group ${threadId ?? ""}: ${view.action.replaceAll("_", " ")} by ${who(view.actorId)}`,
            });
        },

        /** A poll made, voted or locked (src/core/live-store.js `notePollMessage`). */
        poll(msg, note) {
            if (!note?.stale) return false;
            const userId = msg?.data?.uidFrom ? String(msg.data.uidFrom) : null;
            const view = { action: note.action === "create" ? "created" : "updated", kind: "poll" };
            Object.assign(view, { itemId: note.itemId, title: note.title, userId, isSelf: Boolean(msg?.isSelf) });
            return tellBoard(String(msg.threadId), "group", view);
        },

        /** A reminder that falls due (src/core/control-events.js `reminderDueOf`). */
        reminderDue(due) {
            if (!due?.threadId) return false;
            const { threadId, threadType, reminderId, when, title, startTime, catchUp } = due;
            return tell({
                type: "reminder_due",
                threadId,
                threadType,
                reminderId,
                when,
                title,
                startTime,
                catchUp,
                text: `Reminder ${when.replaceAll("_", " ")}: ${title ?? reminderId ?? "?"} in ${threadId}`,
            });
        },

        /** A change made on another device (src/core/control-events.js `onEvent`). */
        control(ev) {
            if (ev?.event === "reminder_due") return this.reminderDue(ev);
            const reminder = reminderBoardView(ev, ownId);
            if (reminder) return ev.threadId ? tellBoard(String(ev.threadId), "dm", reminder, ev.catchUp) : false;
            if (ev?.event === "poll_changed") {
                const poll = { action: "changed", kind: "poll", itemId: null, title: null };
                const who = { userId: ev.by, isSelf: String(ev.by) === String(ownId) };
                return tellBoard(ev.threadId, "group", { ...poll, ...who }, ev.catchUp);
            }
            if (ev?.event === "block_sharing_changed") {
                const { threadId, threadType, blocked, catchUp } = ev;
                return this.conversationState({ threadId, threadType, blockSharing: blocked }, { catchUp });
            }
            if (ev?.event === "emoji_status") {
                const { userId, action, emojiStatus, catchUp } = ev;
                if (!userId || !mayName(userId)) return false;
                return tell({
                    type: "emoji_status",
                    userId,
                    action,
                    isSelf: userId === String(ownId),
                    ...(emojiStatus !== undefined && { emojiStatus }),
                    catchUp,
                    text: `Emoji status ${action}: ${who(userId)}`,
                });
            }
            const what = ACCOUNT_CHANGES[ev?.event];
            return what ? this.account(what, { changed: ev.changed, catchUp: ev.catchUp }) : false;
        },

        /** What a conversation is set to: only the fields that changed (src/core/conversation-state.js). */
        conversationState({ threadId, threadType, ...changed }, { catchUp = false } = {}) {
            if (!threadId) return false;
            return tell({
                type: "conversation_state",
                threadId: String(threadId),
                threadType,
                ...changed,
                catchUp,
                text: `Changed in ${threadId}: ${Object.keys(changed).join(", ")}`,
            });
        },

        /**
         * A list or setting of the account changed: `what` says which, for the client to read it again; for `settings` the
         * known ones are under `changed` (`[{setting, value}]`).
         */
        account(what, { changed = undefined, catchUp = false } = {}) {
            return tell({
                type: "account_state_changed",
                what,
                ...(changed?.length ? { changed: changed.map(({ setting, value }) => ({ setting, value })) } : {}),
                catchUp,
                text:
                    what === "names"
                        ? "Changed: names of people"
                        : `Changed on another device: ${what.replaceAll("_", " ")}`,
            });
        },

        /** The set of hidden chats changed, for a client that shows them; any other is not told that there are some. */
        hiddenChats() {
            return hiddenMode() === "include" ? this.account("hidden_chats") : false;
        },

        /** Someone's last-online time, at most once a minute each. */
        presence({ userId, lastOnline }) {
            const id = String(userId ?? "");
            if (!enabled() || !id || !shown(id, "dm")) return false;
            const now = Date.now();
            if (now - (toldOnline.get(id) ?? 0) < PRESENCE_EVERY_MS) return false;
            for (const [k, at] of toldOnline) if (now - at >= PRESENCE_EVERY_MS) toldOnline.delete(k);
            toldOnline.set(id, now);
            return tell(
                { type: "presence", userId: id, lastOnline, text: `Online: ${who(id)} at ${iso(lastOnline)}` },
                { key: `presence:${id}`, ttlMs: PRESENCE_MS },
            );
        },

        /**
         * A catch-up could not replay every change made while the client was away (src/core/control-replay.js): the lists a
         * client keeps (friends, groups, labels, settings, conversation states) are to be read again.
         */
        resync(controls) {
            const lost = (controls ?? []).filter((c) => !c.complete || c.evicted);
            if (!lost.length) return false;
            return tell({
                type: "resync",
                text: "Changes made while this server was away may be missing: read the lists again",
            });
        },

        /** One of the account's own messages, as normalizeMessage gives it. */
        own(view, more = {}) {
            if (!enabled() || !watches(view.threadId, view.threadType)) return false;
            if (hiddenMode() === "exclude" && isHidden(view.threadId)) return false;
            buffer.push(view.threadId, {
                ...view,
                ...more,
                isSelf: true,
                senderId: String(ownId),
                forClient: true,
            });
            return true;
        },

        /** A live reaction, with what storing it did: a tap already counted changed nothing and is no event. */
        reaction(reaction, stored) {
            const threadId = String(reaction?.threadId ?? "");
            const threadType = reaction?.isGroup ? "group" : "dm";
            if (!enabled() || !threadId || !stored?.stored || !stored.changed || !shown(threadId, threadType))
                return false;
            const from = reaction?.data?.uidFrom ?? reaction?.uidFrom ?? null;
            const isSelf = Boolean(reaction.isSelf) || String(from) === "0" || String(from) === String(ownId);
            const msgIds = (stored.msgIds ?? []).filter((id) => id && String(id) !== "0").map(String);
            buffer.pushSystem({
                type: "reaction",
                threadId,
                threadType,
                msgIds,
                userId: isSelf ? String(ownId) : from === null ? null : String(from),
                isSelf,
                removed: Boolean(stored.removing),
                icon: stored.removing ? null : (stored.icon ?? null),
                // The message's reactions now, of everyone and every icon.
                count: msgIds.length ? countOf(msgIds) : 0,
                forClient: true,
                text: `Reaction ${stored.removing ? "removed from" : "on"} message ${msgIds.join(", ") || "?"} in ${threadId}`,
            });
            return true;
        },

        /** A stored change of the read state (src/core/read-state.js); a pin is told as a `conversation_state`. */
        readState(change) {
            if (change?.kind === "pin") {
                const { threadId, isGroup, pinned, pinnedAt } = change;
                return this.conversationState({ threadId, threadType: isGroup ? "group" : "dm", pinned, pinnedAt });
            }
            if (!enabled() || (change?.kind !== "read" && change?.kind !== "unread_mark")) return false;
            const threadId = String(change.threadId);
            const threadType = change.isGroup ? "group" : "dm";
            if (!shown(threadId, threadType)) return false;
            const read = change.kind === "read";
            buffer.pushSystem({
                type: "read_state",
                threadId,
                threadType,
                lastReadMsgId: read ? String(change.lastReadMsgId) : null,
                marked: read ? null : Boolean(change.marked),
                forClient: true,
                text: read
                    ? `Read up to message ${change.lastReadMsgId} in ${threadId}`
                    : `${change.marked ? "Marked unread" : "Unread mark cleared"}: ${threadId}`,
            });
            return true;
        },

        /** Someone else typing or sending a file (the listener's `typing` event; this account's own never comes). */
        typing(event) {
            const file = event?.action === "fsending" ? fileSending(event.data) : {};
            if (!file) return false;
            const threadId = String(event?.threadId ?? "");
            const userId = String(event?.data?.uid ?? "");
            const threadType = event?.type === 1 ? "group" : "dm";
            if (!enabled() || !threadId || !userId || event.isSelf || !shown(threadId, threadType)) return false;
            const action = event.action === "fsending" ? "fsending" : "typing";
            buffer.pushMoment(
                `typing:${threadId}:${userId}`,
                {
                    type: "typing",
                    threadId,
                    threadType,
                    userId,
                    action,
                    ...(Number(event.data.isPC) === 1 && { onComputer: true }),
                    ...file,
                    forClient: true,
                    text: `${action === "fsending" ? "Sending a file" : "Typing"}: ${userId} in ${threadId}`,
                },
                TYPING_MS[action],
            );
            return true;
        },

        /**
         * A catch-up is over (src/core/self-heal.js `onCoverage`): an event when messages came back, or when the gaps
         * still pending are not those of the last event. A planned idle window is no gap to tell of.
         */
        coverage({ messages = [], pending = [] } = {}) {
            if (!enabled()) return false;
            const times = messages
                .filter((m) => shown(m.threadId, m.isGroup ? "group" : "dm"))
                .map((m) => Number(m.ts) || 0);
            const gaps = pending.filter(isAlarmingGap);
            const key = gaps.map((g) => `${g.fromTs}-${g.toTs}`).join(",");
            if (!times.length && key === toldPending) return false;
            toldPending = key;
            const known = times.filter((t) => t > 0);
            const span = (list, pick) => (list.length ? list.reduce((a, b) => pick(a, b)) : null);
            const pendingFromTs = span(
                gaps.map((g) => Number(g.fromTs)),
                Math.min,
            );
            const pendingToTs = span(
                gaps.map((g) => Number(g.toTs)),
                Math.max,
            );
            buffer.pushSystem({
                type: "coverage",
                recovered: times.length,
                recoveredFromTs: span(known, Math.min),
                recoveredToTs: span(known, Math.max),
                pending: gaps.length,
                pendingFromTs,
                pendingToTs,
                forClient: true,
                text:
                    `${times.length} missed message(s) came back; ` +
                    (gaps.length
                        ? `messages between ${iso(pendingFromTs)} and ${iso(pendingToTs)} may still be missing (${gaps.length} gap(s))`
                        : "no gap is left"),
            });
            return true;
        },
    };
}
