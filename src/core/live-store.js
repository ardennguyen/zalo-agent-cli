/**
 * Persist live socket events — shared by `listen` and by a running mobile sync.
 *
 * A transfer sync does not freeze the socket: the same WebSocket keeps
 * delivering new messages, reactions and recalls, which must be written to the
 * local store alongside the batches arriving from the phone. Our sync used to
 * subscribe only to cmd 601 and ignore everything else on that socket, so any
 * message that landed during a run — and a full-history run takes many minutes —
 * was simply lost, leaving a hole exactly where the sync was meant to guarantee
 * completeness.
 *
 * Both paths now funnel through here, so a message stored during a sync is
 * byte-for-byte the same row the listener would have written.
 */
import {
    insertMessage,
    insertMessageIfAbsent,
    lastSenderNameIn,
    getThreadDeleteMarker,
    getThreadType,
    runInTransaction,
    upsertThread,
    upsertReaction,
    markMessageRecalled,
    markThreadBack,
    noteGroupJoin,
    markGroupGone,
    markLiveEnded,
    getGroupGone,
    clearGroupGone,
    clearSyncState,
    getSyncState,
    setSyncState,
    setMessageStatus,
    raiseOwnStatusUpTo,
    recordReceipt,
    findMessageByClientId,
    getMessageById,
    clearThreadUpTo,
    countThreadUpTo,
    deleteThreadChunkUpTo,
    markThreadCleared,
    hasSyncedGroupEventNear,
    LIVE_GROUP_EVENT_PREFIX,
} from "./db.js";
import { classifyLiveMessage, isUpdateMessage, liveEndOf } from "../zalo/transfer-sync/message-types.js";
import { isPinEvent } from "../zalo/listener/friend-events.js";
import { stepPause } from "./sync-v2/slices.js";
import { removeMediaCopies } from "./photo-copies.js";
import { isBusyError as isBusy, mayPass } from "./busy-wait.js";
import { AGAIN_MS, behindOthers, keepForLater, noteLost, storeWhenFree, untilFree, whenFree } from "./busy-writes.js";
import { emitConversationGone } from "./conversation-gone.js";
import { resolveCurrentUserNames } from "./current-user-names.js";
import { aliasSnapshot, nameFor, profileNamesFor } from "./contact-names.js";
import { storedUserName } from "./stored-names.js";
import { exitReasonOf } from "./group-exit.js";
import {
    CONVERSATION_EVENT_TYPE,
    TOLD_SETTINGS,
    conversationEvent,
    groupChangeSentence,
    isNewOwner,
    isToldEvent,
} from "./chat-events.js";
import { recordGroupEventMembers } from "./known-ids.js";

/** THREAD_TYPE.User */
const THREAD_USER = 0;

/**
 * What a live message can honestly tell us about its conversation's name.
 *
 * `dName` on a message is the SENDER's display name, not the conversation's
 * title. The two only coincide in one case: a 1-1 message written by the
 * contact the 1-1 is with, where the thread id IS that contact's id.
 *
 * A group has exactly one name and no message carries it, so a group message
 * contributes nothing here -- it must come from `getGroupInfo` (the sync) or
 * the MCP thread-name cache. Returning "" lets {@link upsertThread} keep
 * whatever is already known instead of renaming the group after its sender.
 *
 * @param {object} msg - the listener's message event
 * @returns {string} a usable conversation name, or ""
 */
function nameFromLiveMessage(msg) {
    if (msg?.type !== THREAD_USER) return "";
    const from = msg?.data?.uidFrom;
    if (from === undefined || from === null) return "";
    // Our own outgoing 1-1 message carries OUR name, not the contact's.
    if (String(from) !== String(msg.threadId)) return "";
    return String(msg.data.dName || "");
}

/**
 * Live msgTypes that are not messages at all but instructions to remove one.
 *
 * Zalo delivers the two kinds of removal on two different channels:
 *
 *   "Thu hoi" (recall for everyone)  -> the `undo` event, because its content
 *                                        is an OBJECT carrying `deleteMsg`.
 *   "Xoa o phia toi" (delete for me) -> an ordinary `message` event with
 *                                        msgType "chat.delete", because its
 *                                        content is an ARRAY, so the listener's
 *                                        `deleteMsg` check cannot match it.
 *
 * The second one therefore arrives here, in the message path, and must never
 * be stored as a message: it is keyed by its own notification id, so inserting
 * it created a phantom row that exists nowhere in Zalo while the message it
 * removes stayed fully readable.
 */
const REMOVAL_MSG_TYPES = new Set(["chat.delete", "chat.undo"]);

/**
 * Is this `message` event actually an instruction to remove a message?
 *
 * Exported so a consumer can branch BEFORE rendering it: emitting a `message`
 * webhook event for a deletion frame is the same category of mistake as
 * storing one, and a receiver routing on `event` would act on a message that
 * does not exist.
 *
 * @param {object} data - the event's `data` payload
 * @returns {boolean}
 */
export function isRemovalMessage(data) {
    return REMOVAL_MSG_TYPES.has(data?.msgType);
}

/**
 * Apply an update of an earlier message, which rides the message channel and is no message: a live location or a live
 * video ended. Anything else it may say is let go.
 *
 * @param {object} msg - the listener's message event (src/zalo/transfer-sync/message-types.js `isUpdateMessage`)
 * @param {{inOrder?: boolean}} [o] - as for {@link storeLiveMessage}
 * @returns {{stored: boolean, msgId?: string, change?: string, reason?: string, busy?: boolean}} `change`:
 *   `live_location_ended` or `live_video_ended`
 */
export function storeLiveUpdate(msg, { inOrder = false } = {}) {
    const end = liveEndOf(msg?.data);
    if (!end) return { stored: false, reason: "an update of a message that says nothing known" };
    if (inOrder && behindOthers()) return inLine();
    try {
        const row = markLiveEnded(end, String(msg.threadId ?? "") || null, Number(msg.data.ts) || Date.now());
        if (!row) return { stored: false, reason: "the message it ends is not stored, or has ended already" };
        return { stored: true, msgId: row.msgId, change: `${end.type}_ended` };
    } catch (e) {
        return failure(e);
    }
}

/**
 * Who deleted a message for the whole conversation, when a removal frame says so (`actionType` 1: a group's owner or
 * admin did, the frame's sender); a "delete for me" is no such thing.
 *
 * @param {object} data - the event's `data` payload
 * @returns {{everyone: boolean, removedBy: string|null}}
 */
export function deletedForEveryone(data) {
    const entries = Array.isArray(data?.content) ? data.content : [data?.content];
    const everyone = entries.some((e) => Number(e?.actionType) === 1);
    const by = data?.uidFrom && String(data.uidFrom) !== "0" ? String(data.uidFrom) : null;
    return { everyone, removedBy: everyone ? by : null };
}

/**
 * Delete a media file a removed message had already pulled down.
 *
 * The file only exists because we fetched it, and the phone strips every CDN
 * reference from a removed message (its attachments survive as `kind: "meta"`
 * with no url), so Zalo itself keeps no way to serve it again. Keeping our copy
 * would mean holding the one thing the sender withdrew.
 *
 * @param {string|null} localPath
 * @returns {boolean} true when a file was removed
 */
function dropMediaFile(localPath) {
    if (!localPath) return false;
    try {
        removeMediaCopies(localPath);
        return true;
    } catch (e) {
        console.error(`[live-store] could not remove media of a deleted message: ${e.message}`);
        return false;
    }
}

/**
 * The live messages that wait to be stored again ({@link againWhenBusy}), by msgId, with the removals that named them
 * meanwhile.
 *
 * @type {Map<string, {msgId: string, cliMsgId: unknown, msg: object, removals: Array<{reason: string, at: number,
 *   removedBy: string|null}>, told?: boolean}>}
 */
const waiting = new Map();
const failure = (e) => ({ stored: false, reason: e.message, ...(mayPass(e) && { busy: true }) });
const isSameId = (a, b) => Boolean(a) && Boolean(b) && String(a) !== "0" && String(a) === String(b);

/** Apply the removals a waiting message collected to its row, just stored; whether the message is removed. */
function applyWaitingRemovals(msgId) {
    const w = waiting.get(msgId);
    if (!w?.removals.length) return false;
    for (const x of w.removals) if (getMessageById(msgId)?.type !== "deleted") markMessageRecalled(msgId, x.at, x);
    return true;
}

/**
 * For a catch-up that stored a message and tells the consumers of it: whether it is to. The live push of the same message
 * may still wait for the database, and then only one of the two may tell. Not the catch-up when the message was recalled
 * or deleted meanwhile: the waiting one is applied with its removal, and nobody hears of it.
 *
 * @param {string|number} msgId
 * @returns {boolean}
 */
export function tellsInstead(msgId) {
    const w = waiting.get(String(msgId));
    if (!w) return true;
    if (w.removals.length) return false;
    w.told = true;
    return true;
}

/** What a live message, recall or deletion is answered while others wait for the database: it goes behind them. */
const inLine = () => ({ stored: false, reason: "it waits for the database behind others", busy: true });
/** Whether a removal has to wait too. One of a message that waits itself does not: it is kept with the message. */
const removalWaits = (...targets) =>
    behindOthers() &&
    !targets.every(
        (t) => waiting.has(String(t.msgId)) || [...waiting.values()].some((w) => isSameId(w.cliMsgId, t.cliMsgId)),
    );

/**
 * Apply a removal to the message it names, wherever the id came from.
 *
 * @param {object} target - {msgId} or {cliMsgId}; msgId wins when both are given
 * @param {"recall"|"delete-for-me"|"delete-for-everyone"} reason
 * @param {number} at - epoch ms
 * @param {string|null} [removedBy] - who deleted it for everyone
 * @returns {{stored: boolean, msgId?: string, reason?: string, mediaRemoved?: boolean}}
 */
function applyRemoval(target, reason, at, removedBy = null) {
    let msgId = target.msgId === undefined || target.msgId === null ? null : String(target.msgId);
    // A zero globalMsgId means "not supplied", not "message zero".
    if (msgId === "0" || msgId === "") msgId = null;

    if (!msgId && target.cliMsgId) {
        const row = findMessageByClientId(target.cliMsgId);
        if (row) msgId = String(row.msgId);
    }
    const res = msgId ? markMessageRecalled(msgId, at, { reason, removedBy }) : { changes: 0 };
    if (!res.changes && !res.already) {
        const w = waiting.get(msgId) ?? [...waiting.values()].find((x) => isSameId(x.cliMsgId, target.cliMsgId));
        if (w) {
            // Its message waits to be stored (againWhenBusy): it is stored removed.
            w.removals.push({ reason, at, removedBy });
            return { stored: true, msgId: w.msgId, reason, ...(removedBy && { removedBy }), mediaRemoved: false };
        }
        if (!msgId) return { stored: false, reason: "removal names no message we hold" };
        // Not an error worth failing on: Zalo can name a message older than
        // anything this cache ever saw.
        return { stored: false, msgId, reason: `no cached message ${msgId}` };
    }
    return { stored: true, msgId, reason, ...(removedBy && { removedBy }), mediaRemoved: dropMediaFile(res.localPath) };
}

/**
 * Store one live message event.
 *
 * @param {object} msg - the listener's message event (`{threadId, type, data, isSelf}`)
 * @param {object} [opts]
 * @param {string} [opts.threadName] - authoritative conversation name, when the
 *   caller has one (the MCP server's thread-name cache does). Supplying it
 *   replaces a weaker stored name; without it the write can only fill a blank.
 * @param {(info: object, msg: object) => void} [opts.onStored] - called after a successful write
 * @param {boolean} [opts.inOrder] - from a listener that hands a busy result to {@link againWhenBusy}: nothing is stored
 *   ahead of what already waits for the database
 * @returns {{stored: boolean, info?: object, reason?: string, busy?: boolean, msg?: object, removed?: boolean}}
 *   `busy`: another writer held the database too long, or the storage took no write; the message is lost unless it is stored again
 *   ({@link againWhenBusy}). `removed`: it was recalled or deleted while it waited; nobody is to hear of it. `update`:
 *   it was no message but changed an earlier one ({@link storeLiveUpdate}'s result)
 */
export function storeLiveMessage(msg, opts = {}) {
    const data = msg?.data;
    if (!data || data.msgId === undefined || data.msgId === null) return { stored: false, reason: "no msgId" };

    // A "delete for me" frame rides the message channel but is not a message.
    if (REMOVAL_MSG_TYPES.has(data.msgType)) {
        const removal = storeLiveDelete(msg, opts);
        return { stored: removal.stored, removal, info: null };
    }
    if (isUpdateMessage(data)) {
        const update = storeLiveUpdate(msg, opts);
        return { stored: false, reason: update.reason ?? "an update, not a message", update, info: null };
    }
    if (opts.inOrder && behindOthers()) return { ...inLine(), msg };

    const info = classifyLiveMessage(data);
    const authoritative = typeof opts.threadName === "string" && opts.threadName !== "";
    const threadId = String(msg.threadId);
    const timestamp = data.ts ? Number(data.ts) : Date.now();
    // One transaction, one commit: the conversation, the message (with the replaced placeholder row, when the sender's
    // own echo replaces it) and the sighting. Apart, they were three to five commits per message, each a synced write on
    // a rollback journal (a network filesystem pays a round trip to the storage for every one), and a crash between the
    // placeholder's DELETE and the INSERT lost the message.
    const msgId = String(data.msgId);
    const isRetry = waiting.get(msgId)?.msg === msg;
    let removed;
    try {
        removed = runInTransaction(() => {
            storeLiveMessageRows(msg, data, info, opts, authoritative, threadId, timestamp);
            if (applyWaitingRemovals(msgId)) return true;
            // After a wait: no row, its conversation was deleted meanwhile, or it for this account; or a removed one,
            // which another way brought.
            return isRetry && (getMessageById(msgId)?.type ?? "deleted") === "deleted";
        });
    } catch (e) {
        const failed = failure(e);
        if (failed.busy) return { ...failed, msg };
        if (/^SQLITE_(CORRUPT|NOTADB)/.test(e?.code ?? "")) noteLost("a live message", failed.reason);
        if (isRetry) waiting.delete(msgId);
        return failed;
    }
    if (isRetry) waiting.delete(msgId);
    if (removed) return { stored: true, info, removed: true };
    if (typeof opts.onStored === "function") opts.onStored(info, msg);
    return { stored: true, info };
}

/**
 * Have a live message, or a removal, handled again when the database was busy for longer than a write waits: Zalo sends
 * it once. It waits in line with everything else that waits (./busy-writes.js), for as long as the database is held. A
 * message that another way stored meanwhile (a history fetch, a sync) is handled again all the same: that way told nobody
 * of it. Only a catch-up that did ({@link tellsInstead}) ends its wait.
 *
 * @param {{stored: boolean, busy?: boolean, msg?: object}} result - {@link storeLiveMessage}'s, {@link storeLiveUndo}'s
 *   or {@link storeLiveDelete}'s
 * @param {number} tries - how often it was tried again before
 * @param {(tries: number) => void} again
 * @param {number} [waitMs] - (tests)
 * @returns {boolean} whether it will be; false too when there was no room for it
 */
export function againWhenBusy(result, tries, again, waitMs = AGAIN_MS) {
    if (result.stored || !result.busy) return false;
    const { msg } = result;
    const msgId = msg ? String(msg.data.msgId) : null;
    const known = waiting.get(msgId);
    // Zalo sent it a second time: the first one waits already.
    if (known && known.msg !== msg) return true;
    const run = () => {
        if (waiting.get(msgId)?.told) {
            // A removal that came after the catch-up told of it is still to be applied; busy, and it is tried again.
            try {
                runInTransaction(() => applyWaitingRemovals(msgId));
            } catch (e) {
                if (mayPass(e)) return false;
                throw e;
            }
            waiting.delete(msgId);
        } else again(tries + 1);
        return true;
    };
    if (!keepForLater(msg ? "a live message" : "a removal", run, { waitMs })) {
        waiting.delete(msgId);
        return false;
    }
    if (msg && !known) waiting.set(msgId, { msgId, cliMsgId: msg.data.cliMsgId, msg, removals: [] });
    return true;
}

/**
 * Apply a removal, and again later while the database is busy.
 *
 * @template {{stored: boolean, busy?: boolean}} T
 * @param {() => T} apply
 * @param {number} [tries]
 * @returns {T} the first try's result
 */
export function removeEvenWhenBusy(apply, tries = 0) {
    const r = apply();
    againWhenBusy(r, tries, (n) => removeEvenWhenBusy(apply, n));
    return r;
}

/** {@link storeLiveMessage}'s writes, inside its transaction; throws when the message row could not be written. */
function storeLiveMessageRows(msg, data, info, opts, authoritative, threadId, timestamp) {
    upsertThread({
        threadId,
        type: msg.type === THREAD_USER ? "dm" : "group",
        name: authoritative ? opts.threadName : nameFromLiveMessage(msg),
        lastUpdate: timestamp,
        nameHint: !authoritative,
    });
    insertMessage({
        msgId: String(data.msgId),
        threadId,
        senderId: String(data.uidFrom || ""),
        senderName: String(data.dName || ""),
        text: info.text || "",
        timestamp,
        type: info.type,
        raw_data: info.raw,
        has_attachment: info.hasAttachment,
        // NOT data.status. The live `status` field is an undocumented
        // enum (its type was only ever `status: number`) and is not Sync2's
        // MessageStatus, which this column holds: four of the owner's own
        // successfully-sent messages arrived carrying 1, which that column
        // defines as "failed". Delivery state comes from the mobile sync
        // and from the delivered/seen receipt events instead.
    });
    // A message is a sighting: the account is in this conversation. It clears
    // a gone marker set before it -- a group rejoined, a deleted DM the contact
    // wrote to again -- so prune-orphans stops treating the conversation as one
    // the account no longer has. An older message (a backlog replay, a late
    // delivery) leaves the marker alone.
    try {
        // A system line is not a sighting (the phone's row for our own leave is dated after the leave).
        if (info.type !== "group_event") markThreadBack(threadId, timestamp);
    } catch {
        /* the row is stored; getOrphanThreads still sees it as newer than the marker */
    }
}

/**
 * Refresh durable identity labels observed on a live message:
 *  - When the message is an outgoing echo from our own account (`msg.isSelf`),
 *    `msg.data.dName` carries our current Zalo profile name, so invoke
 *    `opts.onSelfName(name)` to update the account registry if it changed.
 *  - When the message is in a 1-1 DM (`msg.type === THREAD_USER`), resolve the
 *    peer's current alias / Zalo profile name and update `threads.name` in
 *    `zalo.db` (and the MCP `nameCache`, when provided).
 *
 * Best-effort and non-throwing so it never blocks or drops a live message.
 *
 * @param {object} api - logged-in session
 * @param {object} msg - listener message event
 * @param {{onSelfName?: (name: string) => boolean|void, nameCache?: object, log?: Function}} [opts]
 * @returns {Promise<{selfUpdated: boolean, dmName: string|null}>}
 */
export async function refreshLiveMessageIdentities(api, msg, opts = {}) {
    let selfUpdated = false;
    let dmName = null;
    try {
        if (
            msg?.isSelf &&
            typeof opts.onSelfName === "function" &&
            typeof msg?.data?.dName === "string" &&
            msg.data.dName.trim()
        ) {
            selfUpdated = Boolean(await opts.onSelfName(msg.data.dName.trim()));
        }
    } catch {
        /* registry update is best-effort */
    }
    if (msg?.type === THREAD_USER && msg.threadId !== undefined && msg.threadId !== null) {
        const peerId = String(msg.threadId);
        try {
            // The daemon's held alias snapshot (./contact-names.js), when it has one: a full alias-list read per
            // incoming DM is what this used to cost. An aliased peer needs no request at all.
            const aliases = aliasSnapshot() ?? undefined;
            // Nor does a person whose profile was read before, unless this message carries another name of theirs.
            const carried = msg.isSelf ? null : String(msg.data?.dName ?? "").trim();
            const profile = aliases ? profileNamesFor(peerId) : null;
            const known = profile && (!carried || !profile.zaloName || profile.zaloName === carried);
            const names = aliases?.has(peerId)
                ? new Map([[peerId, { name: aliases.get(peerId), source: "alias" }]])
                : known
                  ? new Map([[peerId, storedUserName(peerId)]])
                  : await resolveCurrentUserNames(api, [peerId], { aliases, log: opts.log });
            const current = names.get(peerId);
            if (current && current.source !== "uid" && current.name) {
                dmName = current.name;
                upsertThread({ threadId: peerId, type: "dm", name: current.name, lastUpdate: 0 });
                opts.nameCache?.set?.(peerId, { name: current.name, type: "dm" });
            }
        } catch {
            /* network lookup is best-effort */
        }
    }
    return { selfUpdated, dmName };
}

/**
 * Store one message a history fetch returned -- only if it is not stored yet.
 *
 * `msg history` reads Zalo's cloud-message store (groups) or scans the
 * socket's old-message queue, and writes what it found through here: into the
 * same table as live messages, through the same writer, but only rows not
 * already held, and never replacing one. So a msgId already in zalo.db is left exactly as it is, and
 * whatever the listener, the media downloader, a receipt or a recall put on
 * it stays. That is the whole difference from {@link storeLiveMessage}, whose
 * upsert replaces the text, type, raw_data (st/at/cmd included), timestamp
 * and has_attachment.
 *
 * A new row gets the listener's normalization -- same classifier, same
 * columns, same thread update -- with `raw_data.src` "history" where the
 * listener writes "listen", as the phone restore writes "sync-v2". Two
 * more guards:
 *
 *   - removal frames ("chat.delete", "chat.undo") and rows without content
 *     are never written, and a removal is never APPLIED from history:
 *     tombstones come from the listener and the sync;
 *   - nothing from before the conversation's delete marker comes back
 *     (threads.deleteMarkerAt, set by `conv delete` and by our own leave,
 *     removal or block -- and kept when the account comes back, unlike the
 *     gone marker, so a deleted DM's old messages stay deleted after the
 *     contact writes again).
 *
 * @param {object} msg - `{threadId, type, data}`, the listener's frame shape
 * @param {object} [opts]
 * @param {string} [opts.src="history"] - the provenance written to `raw_data.src`:
 *   "history" for `msg history`'s fetch, "offline" for the daemon's catch-up
 *   from Zalo's offline queue (./self-heal.js). The rule is the same for both.
 * @returns {{stored: boolean, info?: object, reason?: string, failed?: boolean}} `stored` is true only for a new row;
 *   `failed` is true when the write itself went wrong (the row may be fine and the database is not), as against a
 *   row that is deliberately not written (a removal, no content, already cached)
 */
export function storeHistoryMessage(msg, opts = {}) {
    const data = msg?.data;
    if (!data || data.msgId === undefined || data.msgId === null || data.msgId === "") {
        return { stored: false, reason: "no msgId" };
    }
    if (REMOVAL_MSG_TYPES.has(data.msgType)) return { stored: false, reason: "a removal; history never applies one" };
    if (isUpdateMessage(data)) return { stored: false, reason: "an update, not a message" };
    if (!data.content) return { stored: false, reason: "no content" };
    // A history row with no time would land at "now", the one place it
    // certainly does not belong.
    const timestamp = Number(data.ts);
    if (!Number.isFinite(timestamp) || timestamp <= 0) return { stored: false, reason: "no timestamp" };
    const threadId = String(msg.threadId);

    try {
        const cutoff = getThreadDeleteMarker(threadId);
        if (cutoff !== null && timestamp <= cutoff) {
            return { stored: false, reason: "from before the conversation's delete marker" };
        }
        const info = classifyLiveMessage(data);
        const inserted = runInTransaction(() => {
            const res = insertMessageIfAbsent({
                msgId: String(data.msgId),
                threadId,
                senderId: String(data.uidFrom || ""),
                senderName: String(data.dName || ""),
                text: info.text || "",
                timestamp,
                type: info.type,
                raw_data: { ...info.raw, src: opts.src || "history" },
                has_attachment: info.hasAttachment,
            });
            if (!res.changes) return false;
            // Only for a row actually written: a skipped one touches nothing.
            upsertThread({
                threadId,
                type: msg.type === THREAD_USER ? "dm" : "group",
                name: nameFromLiveMessage(msg),
                lastUpdate: timestamp,
                nameHint: true,
            });
            return applyWaitingRemovals(String(data.msgId)) ? null : true;
        });
        if (inserted === null) return { stored: false, reason: "removed while it waited to be stored" };
        return inserted ? { stored: true, info } : { stored: false, reason: "already stored" };
    } catch (e) {
        return { stored: false, failed: true, reason: e.message };
    }
}

/**
 * A reaction event's content, whichever form it arrives in.
 *
 * @param {object|string|undefined} content
 * @returns {object}
 */
function parseContent(content) {
    if (typeof content !== "string") return content || {};
    try {
        return JSON.parse(content) || {};
    } catch {
        return {};
    }
}

/**
 * Store one reaction.
 *
 * The Sync2 protobuf has no reaction field, so a transfer sync never restores
 * one. That does not make them unrecoverable: Zalo serves the reaction backlog
 * over the socket on cmd 610/611, which `sync-reactions` drains through this
 * same writer.
 *
 * @param {object} reaction - the listener's reaction event
 * @returns {{stored: boolean, reason?: string}}
 */
/**
 * Store one reaction event against the message it names.
 *
 * @param {object} reaction - a listener reaction (live, cmd 612) or a retrieved one (cmd 610/611)
 * @param {{source?: string}} [opts] - where it came from, recorded on the row;
 *   the backlog drain passes "backlog" so a retrieved reaction is not
 *   indistinguishable from one seen live
 * @returns {{stored: boolean, reason?: string, count?: number, changed?: number}}
 */
export function storeLiveReaction(reaction, opts = {}) {
    const d = reaction?.data || {};
    // The listener parses `content` for a LIVE reaction (cmd 612) but hands it over
    // as a raw JSON string for a retrieved one (cmd 610/611 -> old_reactions).
    // Reading `.rMsg` off the string finds nothing and silently stores no
    // reaction, so one writer has to accept both.
    const c = parseContent(d.content);
    const userId = d.uidFrom ?? reaction?.uidFrom;
    if (userId === undefined || userId === null) return { stored: false, reason: "reaction names no user" };

    // The reacted-to message is named inside content, in `rMsg`, exactly as the
    // recall target is: `gMsgID` is the server id and `cMsgID` the client one.
    // Reading the event's own top-level `msgId` stored the REACTION
    // notification's id instead, so every reaction landed on a row that does
    // not exist and getReactions({msgId}) for the real message found nothing.
    // Measured on six live reactions: six rows under six notification ids,
    // where the correct result is one row per (message, person, icon) -- Zalo
    // accumulates, so three icons on one message are three reactions, all
    // displayed.
    const targets = Array.isArray(c.rMsg) ? c.rMsg : [];
    if (!targets.length) return { stored: false, reason: "reaction names no message" };

    const icon = c.rIcon ?? d.rIcon ?? d.icon ?? "";
    // 0 is a real reaction type (HAHA), so it must not be coerced away -- and a
    // missing type must not become 0, which `Number(null)` would make it.
    const rTypeRaw = c.rType ?? d.rType;
    const rType =
        rTypeRaw === null || rTypeRaw === undefined || rTypeRaw === "" || !Number.isFinite(Number(rTypeRaw))
            ? null
            : Number(rTypeRaw);
    const ts = Number(d.ts) || Date.now();

    // Report what actually CHANGED, not merely that we tried. Three bugs in
    // this family hid behind a success flag that was set unconditionally: a
    // removal that deleted nothing and an add that wrote to a non-existent id
    // both looked identical to a working one in the logs.
    let stored = 0;
    let changed = 0;
    const msgIds = [];
    const removing = !icon;
    for (const t of targets) {
        let msgId = t?.gMsgID === undefined || t?.gMsgID === null ? null : String(t.gMsgID);
        if (msgId === "0" || msgId === "") msgId = null;
        if (!msgId && t?.cMsgID) {
            const row = findMessageByClientId(t.cMsgID);
            if (row) msgId = String(row.msgId);
        }
        if (!msgId) continue;
        try {
            const res = upsertReaction({
                msgId,
                threadId: reaction?.threadId === undefined ? null : String(reaction.threadId),
                userId: String(userId),
                // An empty icon is how a removal is signalled; upsertReaction
                // deletes rather than storing a blank.
                icon,
                rType,
                timestamp: ts,
                source: opts.source,
                // The reaction's own ids: a repeated tap counts, the same one delivered twice does not.
                reactId: d.msgId,
                cliMsgId: d.cliMsgId,
            });
            stored++;
            msgIds.push(msgId);
            changed += res?.changes ?? 0;
        } catch (e) {
            return failure(e);
        }
    }
    if (!stored) return { stored: false, reason: "reaction target not resolvable" };
    return { stored: true, count: stored, changed, removing, icon, msgIds };
}

/**
 * Apply a recall to the message it withdraws.
 *
 * "Thu hồi" removes a message for everyone. Keeping its text readable in a
 * local cache retains something the sender took back, so the row is marked
 * rather than left intact — and rather than deleted, so the conversation still
 * shows that something was said and when.
 *
 * @param {object} undo - the listener's undo event
 * @param {{inOrder?: boolean}} [o] - as for {@link storeLiveMessage}
 * @returns {{stored: boolean, msgId?: string, reason?: string}}
 */
export function storeLiveUndo(undo, { inOrder = false } = {}) {
    const d = undo?.data || {};
    // The recalled message is named INSIDE content. The event's own top-level
    // msgId identifies the notification (the undo has no
    // globalMsgId, its content does), so reading it from there tombstoned the
    // notification's id -- a row that does not exist -- and every live recall
    // silently updated nothing while reporting success.
    const c = d.content || {};
    if (inOrder && removalWaits({ msgId: c.globalMsgId, cliMsgId: c.cliMsgId })) return inLine();
    try {
        return applyRemoval({ msgId: c.globalMsgId, cliMsgId: c.cliMsgId }, "recall", Number(d.ts) || Date.now());
    } catch (e) {
        return failure(e);
    }
}

/**
 * Apply a "delete for me" (Xoa o phia toi) to the message it removes, or a deletion for everyone: an entry with
 * `actionType` 1, made by the frame's sender, is a message a group's owner or admin deleted. Zalo then keeps a
 * placeholder that names them, and so does the cache.
 *
 * Zalo names the target twice: `globalDelMsgId` when the deleting client knew
 * the server id, and `clientDelMsgId` always. Both shapes were captured live
 * (one frame carried globalDelMsgId 0 with only the client id, the next carried
 * a real global id), so both have to be handled.
 *
 * The phone ships no flag distinguishing this from a recall -- every removal
 * reaches the sync as msgType 36 -- so the distinction is recorded locally in
 * the tombstone's `removedAs`.
 *
 * @param {object} msg - the listener's message event with msgType "chat.delete"
 * @param {{inOrder?: boolean}} [o] - as for {@link storeLiveMessage}
 * @returns {{stored: boolean, msgId?: string, reason?: string, mediaRemoved?: boolean, applied?: object[]}} the first
 *   entry that was applied (else the first), with every applied one under `applied`
 */
export function storeLiveDelete(msg, { inOrder = false } = {}) {
    const d = msg?.data || {};
    const entries = (Array.isArray(d.content) ? d.content : [d.content]).filter((e) => e && typeof e === "object");
    if (!entries.length) return { stored: false, reason: "delete frame carried no target" };
    const targets = entries.map((e) =>
        CONVERSATION_DELETE_TYPES.has(Number(e.type)) ? {} : { msgId: e.globalDelMsgId, cliMsgId: e.clientDelMsgId },
    );
    if (inOrder && removalWaits(...targets)) return inLine();
    const at = Number(d.ts) || Date.now();
    // The account's own id, when the frame is its own (its uidFrom): a DM entry names the other side in uidTo.
    const ownId = msg?.isSelf && d.uidFrom ? String(d.uidFrom) : null;
    const { removedBy } = deletedForEveryone(d);
    let first = null;
    const applied = [];
    for (const entry of entries) {
        const everyone = Number(entry.actionType) === 1;
        let r;
        try {
            r = CONVERSATION_DELETE_TYPES.has(Number(entry.type))
                ? applyConversationDelete(entry, { msg, ownId, at })
                : applyRemoval(
                      { msgId: entry.globalDelMsgId, cliMsgId: entry.clientDelMsgId },
                      everyone ? "delete-for-everyone" : "delete-for-me",
                      at,
                      everyone ? removedBy : null,
                  );
        } catch (e) {
            r = failure(e);
            // The whole frame is applied again (againWhenBusy).
            if (r.busy) return r;
        }
        if (r.stored) applied.push(r);
        if (!first || (r.stored && !first.stored)) first = r;
    }
    return applied.length ? { ...first, applied } : first;
}

/**
 * Zalo's delete entry types (owner, 2026-11-30): 1 one DM message, 2 the whole DM up to the anchor, 3 one group
 * message, 4 the whole group up to the anchor. The whole-conversation ones are "delete conversation" done on
 * another device (or this account's own, echoed).
 */
const CONVERSATION_DELETE_TYPES = new Set([2, 4]);

/**
 * Apply a "delete conversation": every message at or before the anchor goes, as Zalo removes them, and the delete
 * marker keeps them from coming back (src/core/db.js clearThreadUpTo). The anchor is the newest message the deleting
 * device had; its time is the cut, else the frame's own time.
 *
 * @param {object} entry - `{type, uidFrom, uidTo, destId?, globalDelMsgId, clientDelMsgId}`
 * @param {{msg: object, ownId: string|null, at: number}} ctx
 * @returns {{stored: boolean, threadId?: string, conversation?: true, deleted?: number, reason?: string}}
 */
function applyConversationDelete(entry, { msg, ownId, at }) {
    const group = Number(entry.type) === 4;
    // The cached anchor names its own conversation, which wins. Without it a group delete names the group in
    // `uidTo`; `destId` is read only when `uidTo` is missing and it is not the account itself (the delete queue
    // carries the account's own id or its self chat in `destId`, and clearing that would empty the wrong thread).
    const anchorMsgId = entry.globalDelMsgId && String(entry.globalDelMsgId) !== "0" ? entry.globalDelMsgId : null;
    const anchorThread = anchorMsgId ? getMessageById(String(anchorMsgId))?.threadId : null;
    const dest =
        entry.destId !== undefined &&
        entry.destId !== null &&
        !["0", "-1", String(ownId ?? "")].includes(String(entry.destId))
            ? entry.destId
            : null;
    const peer = anchorThread
        ? anchorThread
        : group
          ? (entry.uidTo ?? dest)
          : ownId && String(entry.uidTo) === ownId
            ? entry.uidFrom
            : (entry.uidTo ?? entry.uidFrom);
    const threadId = String(peer ?? msg?.threadId ?? "");
    if (!threadId) return { stored: false, reason: "conversation delete names no conversation" };
    const res = clearConversationUpTo({
        threadId,
        globalDelMsgId: entry.globalDelMsgId,
        clientDelMsgId: entry.clientDelMsgId,
        at,
    });
    return { stored: true, threadId, conversation: true, deleted: res.deleted, msgId: res.anchorMsgId ?? undefined };
}

/**
 * Where a "delete conversation" cuts: the anchor message's time when the cache holds the anchor (by its message id,
 * else by its client id within the conversation), else `at`, the moment of the delete.
 *
 * @param {{threadId: string, globalDelMsgId?: string|number|null, clientDelMsgId?: string|number|null, at: number}} d
 * @returns {{cut: number, anchorMsgId: string|null, anchorFound: boolean}}
 */
export function conversationDeleteCut({ threadId, globalDelMsgId, clientDelMsgId, at }) {
    let msgId = globalDelMsgId ? String(globalDelMsgId) : null;
    if (msgId === "0") msgId = null;
    const anchor =
        (msgId && getMessageById(msgId)) ||
        (clientDelMsgId && String(clientDelMsgId) !== "0" ? findMessageByClientId(clientDelMsgId, threadId) : null);
    const cut = Number(anchor?.timestamp) || Number(at) || 0;
    return { cut, anchorMsgId: msgId, anchorFound: Boolean(anchor) };
}

/**
 * Apply a "delete conversation" to the cache, as Zalo does: every message at or before the cut
 * ({@link conversationDeleteCut}) goes with its reactions, search entries and downloaded file, and the conversation's
 * delete marker is raised (never lowered) so a sync or a history fetch cannot bring them back. Safe to run twice. The
 * live `chat.delete` event and the cloud queue's `del_thread` entry both come here.
 *
 * @param {{threadId: string, globalDelMsgId?: string|number|null, clientDelMsgId?: string|number|null, at: number}} d
 * @returns {{deleted: number, cut: number, anchorMsgId: string|null, anchorFound: boolean}}
 */
export function clearConversationUpTo(d) {
    const where = conversationDeleteCut(d);
    const threadId = String(d.threadId);
    // A delete newer than the conversation's marker is news for the consumers (conversation_gone); the same delete
    // seen again (live, then in the cloud queue; a replay) raises nothing and says nothing.
    const isNews = where.cut > 0 && where.cut > (getThreadDeleteMarker(threadId) ?? 0);
    let threadType = null;
    try {
        if (isNews) threadType = getThreadType(threadId);
    } catch {
        /* unknown: left out */
    }
    // Said once the delete is in the database: one that has to wait for it is applied, and said, later.
    const tell = () => {
        if (isNews) emitConversationGone({ threadId, threadType, reason: "deleted", at: Number(d.at) || where.cut });
    };
    const count = where.cut > 0 ? countThreadUpTo(threadId, where.cut) : 0;
    if (count <= CLEAR_AT_ONCE_MAX) {
        const res = clearThreadUpTo(threadId, where.cut);
        tell();
        for (const f of res.localPaths) dropMediaFile(f);
        return { deleted: res.deleted, ...where };
    }
    // A large conversation (tens of thousands of messages): one transaction for all of it held the event loop for
    // seconds. The marker goes up now (nothing at or before the cut is stored again), and the rows go
    // CLEAR_CHUNK at a time, the loop handed back between chunks.
    markThreadCleared(threadId, where.cut);
    tell();
    queueChunkedClear(threadId, where.cut);
    return { deleted: count, ...where, inSteps: true };
}

/** A conversation delete of at most this many messages is applied at once; a larger one in steps. */
export const CLEAR_AT_ONCE_MAX = 1000;
/** Messages one step of a conversation delete removes. */
export const CLEAR_CHUNK = 500;

/** Conversation deletes going on in steps, by conversation. */
const clearing = new Map();

/** Remove a conversation's messages at or before `cut` a chunk at a time, the loop handed back between chunks. */
function queueChunkedClear(threadId, cut) {
    const prior = clearing.get(threadId) ?? Promise.resolve();
    const job = prior
        .then(async () => {
            for (;;) {
                // The loop handed back, and the last chunk's WAL pages written back in a small step of their own.
                await stepPause();
                let r;
                try {
                    r = deleteThreadChunkUpTo(threadId, cut, CLEAR_CHUNK);
                } catch (e) {
                    // Held by another process: this chunk again when it lets go.
                    if (!isBusy(e) || !(await untilFree())) throw e;
                    continue;
                }
                for (const f of r.localPaths) dropMediaFile(f);
                if (r.deleted < CLEAR_CHUNK) break;
            }
        })
        .catch((e) => console.error(`[live-store] clearing a deleted conversation failed: ${e?.message || e}`))
        .finally(() => {
            if (clearing.get(threadId) === job) clearing.delete(threadId);
        });
    clearing.set(threadId, job);
}

/**
 * Wait for every conversation delete going on in steps (tests, and a daemon stopping).
 *
 * @returns {Promise<void>}
 */
export async function settleConversationClears() {
    while (clearing.size) await Promise.allSettled([...clearing.values()]);
}

/**
 * Subscribe a listener so live traffic keeps being stored.
 *
 * Used by the mobile sync, which holds the socket for minutes at a time and
 * would otherwise drop everything arriving on it.
 *
 * @param {object} listener - `api.listener`
 * @param {(what: string, detail: object) => void} [onEvent]
 * @returns {() => void} detach
 */
export function attachLiveStore(listener, onEvent = () => {}) {
    const store = (msg, tries) => {
        const r = storeLiveMessage(msg, { inOrder: true });
        againWhenBusy(r.removal ?? r.update ?? r, tries, (n) => store(msg, n));
        if (r.stored && !r.removed) onEvent("message", { threadId: msg.threadId, type: r.info?.type });
    };
    const onMessage = (msg) => store(msg, 0);
    const onReaction = whenFree("a reaction", (re) => {
        if (storeLiveReaction(re).stored) onEvent("reaction", { threadId: re?.threadId });
    });
    const onUndo = (u) => {
        const r = removeEvenWhenBusy(() => storeLiveUndo(u, { inOrder: true }));
        if (r.stored) onEvent("undo", { msgId: r.msgId });
    };

    listener.on("message", onMessage);
    listener.on("reaction", onReaction);
    listener.on("undo", onUndo);

    return () => {
        for (const [ev, fn] of [
            ["message", onMessage],
            ["reaction", onReaction],
            ["undo", onUndo],
        ]) {
            try {
                listener.removeListener(ev, fn);
            } catch {
                /* an already-torn-down listener is fine */
            }
        }
    };
}

/**
 * Group events that can mean the conversation stopped being ours.
 *
 * The listener has no distinct "dispersed" event -- a disperse surfaces as the
 * members leaving -- so these are the signals available. Which member one is
 * about is the whole question; see {@link departureOf}.
 */
const GONE_EVENTS = new Set(["leave", "remove_member", "block_member"]);

/**
 * The server time a group event carries, or null.
 *
 * The same field storeGroupEventRow stamps the system line with, and on the
 * clock message timestamps use -- so a message can be ordered against the
 * departure it follows or precedes.
 *
 * @param {object} event
 * @returns {number|null} epoch ms
 */
function groupEventTime(event) {
    const d = event?.data || {};
    const t = Number(d.time) || Number(d.ts);
    return Number.isFinite(t) && t > 0 ? t : null;
}

/**
 * Is this group event our own departure?
 *
 * The listener sets `isSelf` when we are among the members the event is about OR
 * when we are the one who did it (`sourceId`). For a leave those coincide. For
 * a removal or block they do not: an admin removing someone else gets isSelf
 * too, and reading that as our departure flagged the admin's own group gone,
 * so `prune-orphans` deleted the media of a group they still run. Only
 * `updateMembers` says who went, and reading it needs our own id.
 *
 * @param {object} event - the listener's group event
 * @param {string|undefined} ownId - the account's own uid
 * @returns {"ours"|"not-ours"|"unknown"} unknown: a removal or block with
 *   isSelf set and no ownId to say whether we were removed or did the removing
 */
function departureOf(event, ownId) {
    const type = String(event?.type || "").toLowerCase();
    if (!GONE_EVENTS.has(type)) return "not-ours";
    if (!event?.isSelf) return "not-ours";
    if (type === "leave") return "ours";
    if (!ownId) return "unknown";
    const members = Array.isArray(event?.data?.updateMembers) ? event.data.updateMembers : [];
    return members.some((m) => String(m?.id ?? m) === String(ownId)) ? "ours" : "not-ours";
}

/**
 * Does this `join` name us?
 *
 * @param {object} event
 * @param {string|undefined} ownId
 * @returns {boolean}
 */
function joinNamesUs(event, ownId) {
    if (String(event?.type || "").toLowerCase() !== "join") return false;
    const members = Array.isArray(event?.data?.updateMembers) ? event.data.updateMembers : [];
    if (ownId) return members.some((m) => String(m?.id ?? m) === String(ownId));
    return Boolean(event?.isSelf);
}

/**
 * Note a group event: record our own exit, a rejoin, or a sighting.
 *
 * - **Our own leave, removal or block** records the exit (leftAt, goneReason, the delete marker; src/core/db.js
 *   markGroupGone) and returns `gone` with the reason. Nothing is deleted here: the purge (or not, `groups.onLeave`)
 *   is ./group-exit.js applyGroupExit, which the listeners run next.
 * - **While a group is gone** (a group exit recorded and no newer chat message), every later event of it is ignored
 *   (`ignored: true`; the caller stores no system line) until a `join` naming us, which brings it back: a delayed or
 *   replayed control must not undo a leave.
 * - Otherwise (a group marked gone by a conversation list or `conv delete`) any later-dated event is a sighting and
 *   clears the gone marker, as before.
 *
 * `listen` and `mcp start` must both pass `ownId`: without it a removal cannot be told from one we performed, and it
 * is left alone rather than guessed.
 *
 * @param {object} event - the listener's group event
 * @param {{ownId?: string}} [opts]
 * @returns {{gone: boolean, back: boolean, ignored?: boolean, threadId?: string, reason?: string, at?: number}}
 */
export function storeGroupEvent(event, opts = {}) {
    const threadId = event?.threadId;
    if (threadId === undefined || threadId === null) return { gone: false, back: false };
    const id = String(threadId);
    // The people it names are members of this account's group: known to it from now on (src/core/known-ids.js).
    recordGroupEventMembers(opts.ownId, event);
    const departure = departureOf(event, opts.ownId);
    const at = groupEventTime(event);
    try {
        // An event of the group reaching us, other than our own exit, is a sign we are in it: a board pass that Zalo
        // told the group was not ours asks again (src/core/board-pass.js boardGoneKey). A group still marked gone
        // stays left out by its gone marker.
        if (departure !== "ours") clearSyncState(`boardGone:${id}`);
        const exited = getGroupGone(id);
        if (exited) {
            if (joinNamesUs(event, opts.ownId) && (at === null || at > exited.leftAt)) {
                clearGroupGone(id);
                return { gone: false, back: true, threadId: id };
            }
            return { gone: false, back: false, ignored: true, threadId: id };
        }
        if (departure === "ours") {
            const reason = exitReasonOf(event?.type, event?.data, opts.ownId);
            // Disband/removal/own leave are told apart by extraData's keys (./group-exit.js exitReasonOf): the log keeps key NAMES
            // and who did it relative to us and the creator (never ids or values) as evidence of the shape.
            if (String(event?.type || "").toLowerCase() === "leave") {
                const extra = event?.data?.extraData;
                let keys = [];
                try {
                    const obj = typeof extra === "string" ? JSON.parse(extra) : extra;
                    keys = obj && typeof obj === "object" ? Object.keys(obj).slice(0, 12) : [];
                } catch {
                    keys = ["(not JSON)"];
                }
                const d = event?.data ?? {};
                const has = (v) => v !== undefined && v !== null && v !== "";
                const by = !has(d.sourceId)
                    ? "no sourceId"
                    : !opts.ownId
                      ? "sourceId, own id unknown"
                      : String(d.sourceId) === String(opts.ownId)
                        ? "sourceId is us"
                        : has(d.creatorId) && String(d.sourceId) === String(d.creatorId)
                          ? "sourceId is the creator, not us"
                          : "sourceId is someone else, not the creator";
                console.error(
                    `[groups] our leave of ${id}: data keys [${Object.keys(d).join(", ")}], ` +
                        `extraData keys [${keys.join(", ")}], ${by} -> ${reason}`,
                );
            }
            const when = at ?? Date.now();
            markGroupGone(id, { at: when, reason });
            return { gone: true, back: false, threadId: id, reason, at: when };
        }
        if (departure === "not-ours" && at !== null && markThreadBack(id, at).changes) {
            return { gone: false, back: true, threadId: id };
        }
    } catch {
        return { gone: false, back: false };
    }
    return { gone: false, back: false };
}

/**
 * Group events that appear as a system line in the conversation.
 *
 * A mobile sync restores each of these as a `group_event` row (msgType 20),
 * while the listener used to keep nothing but a board-stale flag or a leftAt
 * marker -- so a live cache was poorer than a synced one by every rename,
 * join, leave and pin. Measured live: a rename arrives as `update`; the sync
 * side of the same events was confirmed for renames and for unpinned notes.
 *
 * Polls and reminders are deliberately absent: those arrive live as their own
 * message frames (group.poll, chat.ecard), so a row here would write them twice.
 */
const SYSTEM_LINE_EVENTS = new Set([
    "join",
    "leave",
    "remove_member",
    "block_member",
    "add_admin",
    "remove_admin",
    "update",
    "update_setting",
    "update_avatar",
    "new_link",
    "new_pin_topic",
    "update_pin_topic",
    "unpin_topic",
    "group_type",
]);

/** The system lines that say something happened to members. */
const MEMBERSHIP_EVENTS = new Set(["join", "leave", "remove_member", "block_member", "add_admin", "remove_admin"]);

/** From this many people on, a system line names the first three and counts the rest, as Zalo does. */
const NAMES_COUNTED_FROM = 5;

/**
 * The sentence for a live membership event, in Zalo's own words ("A được B thêm vào nhóm"), or null when Zalo shows
 * none or the event does not say who it is about: no people in it (someone who left quietly), a group's creator joining
 * it, the owner in a list of deputies (alone there, they are the new owner). The people come from `updateMembers[]`, our own account first; the event names
 * who did it by uid only, and one whose name is not known is left out.
 *
 * @param {string} type - the event type, lower case
 * @param {object} data - the event's data
 * @param {{threadId: string, ownId?: string|null}} ctx
 * @returns {string|null}
 */
export function groupEventSentence(type, data, { threadId, ownId = null }) {
    if (!MEMBERSHIP_EVENTS.has(type)) return null;
    const own = (id) => ownId !== null && String(id) === String(ownId);
    const creator = data?.creatorId ? String(data.creatorId) : "";
    if (isNewOwner(type, data)) {
        const name = own(creator) ? "Bạn" : nameFor(creator, data.updateMembers[0].dName);
        return name ? `${name} đã trở thành trưởng nhóm` : null;
    }
    const people = (Array.isArray(data?.updateMembers) ? data.updateMembers : [])
        .filter((m) => m?.id && !(type === "add_admin" && String(m.id) === creator))
        .sort((a, b) => Number(own(b.id)) - Number(own(a.id)));
    const names = people.map((m) => (own(m.id) ? "bạn" : nameFor(m.id, m.dName)));
    // Someone unnamed among them: the sentence would say it was only the others.
    if (!names.length || names.some((n) => !n)) return null;
    const by = data?.sourceId ? String(data.sourceId) : "";
    const alone = people.length === 1 && String(people[0].id) === by;
    if (type === "join" && alone && by === creator) return null;
    const rest = names.length - 3;
    const who =
        names.length < NAMES_COUNTED_FROM ? names.join(", ") : `${names.slice(0, 3).join(", ")}, và ${rest} người nữa`;
    const actor = !by || alone ? null : own(by) ? "bạn" : (nameFor(by) ?? lastSenderNameIn(threadId, by));
    const did = actor ? `${actor} ` : "";
    const line = {
        join: () =>
            by && !alone ? `được ${did}thêm vào nhóm` : own(people[0].id) ? "vừa tham gia nhóm" : "đã tham gia nhóm",
        leave: () => "đã rời khỏi nhóm",
        remove_member: () => `được ${did}xóa khỏi nhóm`,
        block_member: () => `bị ${did}chặn khỏi nhóm này`,
        add_admin: () =>
            names.length === 1 && own(people[0].id) ? "đã trở thành phó nhóm" : "đã được bổ nhiệm thành phó nhóm",
        remove_admin: () => "đã không còn là phó nhóm",
    }[type]();
    // Only our own "bạn" starts with a capital here: a person's name stays as they write it.
    return `${own(people[0].id) ? `B${who.slice(1)}` : who} ${line}`;
}

/**
 * Which setting a group's `update_setting` changed: the event carries them all, so they are compared with the ones the
 * last event of the group carried. Null when that is not known, or another setting changed.
 *
 * @param {string} threadId
 * @param {object} data - the event's data
 * @returns {{name: string, on: boolean}|null}
 */
function changedSetting(threadId, data) {
    const now = data?.groupSetting;
    if (!now || typeof now !== "object") return null;
    const key = `groupSetting:${threadId}`;
    let before = {};
    try {
        before = JSON.parse(getSyncState(key) ?? "{}") ?? {};
    } catch {
        /* unreadable: as if this were the first */
    }
    const told = Object.fromEntries(
        TOLD_SETTINGS.filter((s) => now[s] !== undefined && now[s] !== null).map((s) => [s, Number(now[s])]),
    );
    setSyncState(key, JSON.stringify({ ...before, ...told }));
    const name = Object.keys(told).find((s) => before[s] !== undefined && before[s] !== told[s]);
    return name ? { name, on: told[name] === 1 } : null;
}

/** Who did a group event, as its sentence starts: "Bạn", a name, or null when it is not known. */
function eventActor(data, threadId, ownId) {
    const by = data?.sourceId ?? data?.actorId;
    if (by === undefined || by === null || by === "") return null;
    if (ownId !== null && String(by) === String(ownId)) return "Bạn";
    return nameFor(by) ?? lastSenderNameIn(threadId, by);
}

/**
 * Keep a changed auto-delete time or block of sharing as a line of its conversation, as Zalo shows one. It gets the
 * listener's own kind of id (LIVE_GROUP_EVENT_PREFIX), so it is never taken for a message, and the same change told
 * twice is one row. A conversation the cache does not know gets none, nor does a change from before its deletion.
 *
 * @param {object} ev - an event of ./control-events.js
 * @param {{ownId?: string|null}} [opts]
 * @returns {{stored: boolean, msgId?: string, reason?: string}}
 */
export function storeConversationEventRow(ev, { ownId = null } = {}) {
    const threadId = ev?.threadId ? String(ev.threadId) : null;
    if (!threadId) return { stored: false, reason: "no thread" };
    try {
        if (!getThreadType(threadId)) return { stored: false, reason: "an unknown conversation" };
        const line = conversationEvent(ev, { ownId, nameOf: (id) => nameFor(id) ?? lastSenderNameIn(threadId, id) });
        if (!line) return { stored: false, reason: "not a line of the conversation" };
        const ts = Number(ev.ts);
        if (!(ts > 0)) return { stored: false, reason: "no time" };
        const cutoff = getThreadDeleteMarker(threadId);
        if (cutoff !== null && ts <= cutoff)
            return { stored: false, reason: "from before the conversation's deletion" };
        const msgId = `${LIVE_GROUP_EVENT_PREFIX}${threadId}:${ts}:${line.event.kind}`;
        insertMessage({
            msgId,
            threadId,
            senderId: line.event.by ?? "",
            senderName: "",
            text: line.text,
            timestamp: ts,
            type: CONVERSATION_EVENT_TYPE,
            raw_data: { src: "listen", msgType: `conv.${line.event.kind}`, convEvent: line.event },
            has_attachment: false,
        });
        return { stored: true, msgId };
    } catch (e) {
        return { stored: false, reason: e.message };
    }
}

/**
 * Store a live group event as the `group_event` row a sync would store.
 *
 * Written under a `ge:` id, because the event carries no message id (see
 * LIVE_GROUP_EVENT_PREFIX); a later sync of the same event replaces this row
 * with its own. The whole event payload is kept in raw_data, so nothing the
 * socket delivered is thrown away.
 *
 * @param {object} event - the listener's group event
 * @param {{ownId?: string|null}} [opts] - our uid, named "bạn" in the sentence as Zalo does
 * @returns {{stored: boolean, msgId?: string, reason?: string}}
 */
export function storeGroupEventRow(event, { ownId = null } = {}) {
    const type = String(event?.type || "").toLowerCase();
    if (!SYSTEM_LINE_EVENTS.has(type)) return { stored: false, reason: "not a system-line event" };
    const threadId = event?.threadId;
    if (threadId === undefined || threadId === null) return { stored: false, reason: "no thread" };
    const d = event?.data || {};
    if (!isToldEvent(type, d)) return { stored: false, reason: "not a system-line event" };
    const ts = Number(d.time) || Number(d.ts) || Date.now();
    try {
        // The line below may give way to the phone's, which does not say who joined.
        if (type === "join" && Array.isArray(d.updateMembers))
            for (const m of d.updateMembers) if (m?.id) noteGroupJoin(threadId, m.id, ts);
        // A sync that ran after the event already holds the richer row.
        if (hasSyncedGroupEventNear(String(threadId), ts)) return { stored: false, reason: "already synced" };
        const msgId = `${LIVE_GROUP_EVENT_PREFIX}${threadId}:${ts}:${type}`;
        const groupName = typeof d.groupName === "string" ? d.groupName.trim() : "";
        const isRename = type === "update" && Boolean(groupName);
        const setting = type === "update_setting" ? changedSetting(String(threadId), d) : null;
        upsertThread({
            threadId: String(threadId),
            type: "group",
            name: groupName,
            lastUpdate: ts,
            nameHint: !isRename,
        });
        insertMessage({
            msgId,
            threadId: String(threadId),
            senderId: String(d.sourceId || d.actorId || d.creatorId || ""),
            senderName: "",
            // The sync's text is the phone's localized sentence, which the event
            // does not carry: the same words, written here (./chat-events.js has those not about members).
            text:
                groupEventSentence(type, d, { threadId: String(threadId), ownId }) ??
                groupChangeSentence(type, d, { actor: eventActor(d, String(threadId), ownId), setting }) ??
                `[group_event ${type}]`,
            timestamp: ts,
            type: "group_event",
            raw_data: {
                src: "listen",
                msgType: `group.${type}`,
                groupEvent: { type, isSelf: Boolean(event.isSelf), data: d, ...(setting && { setting }) },
            },
            has_attachment: false,
        });
        return { stored: true, msgId };
    } catch (e) {
        return { stored: false, reason: e.message };
    }
}

/**
 * Group events that change a board: notes, pinned messages, polls, reminders.
 *
 * These carry only a delta, and applying one correctly means knowing the board
 * item's full current shape — which the event does not supply. Rather than
 * guess and write a half-populated row, the thread is flagged as having a stale
 * board so the next `sync-boards` refetches it authoritatively. Recording the
 * need is cheap; inventing the data is not.
 */
const BOARD_EVENTS = new Set([
    "new_pin_topic",
    "update_pin_topic",
    "reorder_pin_topic",
    "unpin_topic",
    "update_board",
    "remove_board",
    "update_topic",
    "remove_topic",
    "remind_topic",
    "accept_remind",
    "reject_remind",
    // The server asks for the board to be read again.
    "force_sync",
]);

/**
 * Note that a conversation's board changed: a group's pins, notes, polls and reminders, or a 1-1 conversation's pins,
 * which come as friend events (src/zalo/listener/friend-events.js).
 *
 * @param {object} event - the listener's group event or friend event
 * @returns {{stale: boolean, threadId?: string}}
 */
export function noteBoardChange(event) {
    const type = String(event?.type ?? "").toLowerCase();
    if (!BOARD_EVENTS.has(type) && !isPinEvent(event)) return { stale: false };
    return markBoardStale(event?.threadId);
}

/** The message a poll's news come as in its group: created, voted, locked. */
const POLL_MSG_TYPE = "group.poll";

/**
 * Note that a poll changed, from the message that says so. Polls are on the group's board, and no board event names them.
 *
 * @param {object} msg - the listener's message event
 * @returns {{stale: boolean, threadId?: string, action?: string|null, itemId?: string|null, title?: string|null}}
 */
export function notePollMessage(msg) {
    if (msg?.data?.msgType !== POLL_MSG_TYPE) return { stale: false };
    const c = msg.data.content;
    let params = c?.params;
    if (typeof params === "string") {
        try {
            params = JSON.parse(params);
        } catch {
            params = null;
        }
    }
    const text = (v) => (v === undefined || v === null || v === "" ? null : String(v));
    return {
        ...markBoardStale(msg.threadId),
        action: text(c?.action),
        itemId: text(params?.pollId ?? params?.poll_id ?? params?.id),
        title: text(params?.question ?? params?.title ?? c?.title),
    };
}

/**
 * Flag a conversation's board for the next `sync-boards`.
 *
 * @param {string|null|undefined} threadId
 * @returns {{stale: boolean, threadId?: string}}
 */
export function markBoardStale(threadId) {
    if (threadId === undefined || threadId === null || threadId === "") return { stale: false };
    try {
        // A key per thread, so `sync-boards` can refresh only what moved rather
        // than walking every conversation again.
        storeWhenFree("a changed board", () => setSyncState(`boardStale:${threadId}`, String(Date.now())));
    } catch {
        return { stale: false };
    }
    return { stale: true, threadId: String(threadId) };
}

/**
 * Apply a seen/delivered receipt to the messages it covers.
 *
 * The mobile sync carries msgStatus per message, so a restore establishes
 * delivery state — but it then goes stale, because nothing was tracking the
 * receipts that arrive afterwards. These events are the live half of the same
 * field, not UI noise.
 *
 * A receipt covers every message up to the one it names, so with `ownId` the account's own messages before it are raised
 * too, as Zalo shows them, and how far each person has read is kept (src/core/db.js `recordReceipt`).
 *
 * @param {Array<object>|object} payload - listener seen/delivered event
 * @param {number} status - Sync2 MessageStatus (4 received, 5 seen)
 * @param {{ownId?: string|null}} [opts]
 * @returns {{updated: number, moved: Array<{threadId: string, isGroup: boolean, userId: string, msgId: string,
 *   status: "delivered"|"seen"}>}} `moved`: who read, or was sent, further than was known (needs `ownId`)
 */
export function storeReceipts(payload, status, { ownId = null } = {}) {
    const list = Array.isArray(payload) ? payload : payload ? [payload] : [];
    const seen = Number(status) >= 5;
    const moved = [];
    const each = () => {
        let updated = 0;
        moved.length = 0;
        // The newest message a receipt names, per conversation: the older ones follow from it once.
        const upTo = new Map();
        for (const entry of list) {
            const d = entry?.data || entry || {};
            const msgId = d.msgId ?? d.globalMsgId;
            if (msgId === undefined || msgId === null) continue;
            try {
                updated += setMessageStatus(String(msgId), status).changes || 0;
                if (!ownId || !/^\d+$/.test(String(msgId)) || !entry?.threadId) continue;
                const threadId = String(entry.threadId);
                const users = receiptUsers(d, seen, threadId).filter((u) => u !== String(ownId));
                if (!users.length) continue;
                const before = upTo.get(threadId);
                if (!before || BigInt(msgId) > BigInt(before)) upTo.set(threadId, String(msgId));
                for (const userId of users) {
                    if (recordReceipt({ threadId, userId, msgId: String(msgId), seen }))
                        moved.push({
                            threadId,
                            isGroup: entry.type === 1,
                            userId,
                            msgId: String(msgId),
                            status: seen ? "seen" : "delivered",
                        });
                }
            } catch {
                /* one bad receipt must not stop the rest */
            }
        }
        for (const [threadId, msgId] of upTo) {
            try {
                updated += raiseOwnStatusUpTo({ threadId, ownId, msgId, status });
            } catch {
                /* the named rows are raised already */
            }
        }
        return updated;
    };
    // A burst of receipts (hundreds after a reconnect) in one commit, not one each: every commit is a synced write.
    // Raising a status is idempotent, so a transaction that could not be had is simply done receipt by receipt.
    if (list.length < 2 && !ownId) return { updated: each(), moved };
    try {
        return { updated: runInTransaction(each), moved };
    } catch {
        return { updated: each(), moved };
    }
}

/**
 * Who a receipt is of: the people it lists, else, in a 1-1 conversation, the other person.
 *
 * @param {object} d - the receipt's data
 * @param {boolean} seen
 * @param {string} threadId
 * @returns {string[]}
 */
function receiptUsers(d, seen, threadId) {
    const named = seen && d.seenUids?.length ? d.seenUids : (d.deliveredUids ?? d.seenUids);
    if (Array.isArray(named) && named.length) return [...new Set(named.map(String))].filter((u) => /^\d+$/.test(u));
    return d.groupId === undefined ? [threadId] : [];
}
