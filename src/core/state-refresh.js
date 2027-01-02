/**
 * After Zalo dropped part of a queue: ask again for the state the dropped part would have told. The queue carries more
 * than messages: that the account read a conversation on the phone, and that the other side read what the account sent.
 *
 * - **How far the account has read** each conversation the cache still shows unread: `last-seen`, 50 one-to-one and 50
 *   group conversations a call, whose answer names them as a `clearUnreads` row does (./read-state.js).
 * - **How far the other side has read** the account's last message, where the cache does not show it read:
 *   `message-status` and, for a group, `group-message-status` with its members, one conversation a call as Zalo asks.
 * - **The groups** this process knows, 100 a call: that one became a community or has new admins is told by an event only.
 *
 * Plain reads, a few, one after the other and only after a loss: nothing is marked read and the phone is not asked.
 * What comes back is stored forwards only, as a live one is.
 */
import { untilFree } from "./busy-writes.js";
import { getReadStates, getRecentThreads, newestMessagesOf, recordReadWatermark } from "./db.js";
import { storeReceipts } from "./live-store.js";
import { getGroupInfoWatched } from "./group-exit.js";
import { groupsWithMembers } from "./group-picture.js";
import { readGroupsAgain } from "./member-lookup.js";
import { readInSlices } from "./read-slices.js";
import { readMarksFrom } from "./read-state.js";
import { callRead } from "../zalo/reads.js";

/** Conversations of each type in one `last-seen` call, as Zalo asks. */
export const LAST_SEEN_BATCH = 50;
/** How many of the newest conversations are looked at for a receipt that may have been lost. */
export const STATUS_THREADS = 20;
/** Zalo's delivery states of a message. */
const DELIVERED = 4;
const SEEN = 5;

const isId = (v) => /^\d+$/.test(String(v ?? "")) && !/^0+$/.test(String(v));

/**
 * The receipts in an answer of `message-status` or `group-message-status`, as the listener would have given them.
 *
 * @param {object|null} reply - `{statusInfos: [{ids: [{id, seen, deliver}]}]}`: per person, the newest message each reached
 * @param {{threadId: string, isGroup: boolean}} where
 * @returns {Array<{status: number, receipt: object}>}
 */
export function statusReceipts(reply, { threadId, isGroup }) {
    const out = [];
    for (const info of Array.isArray(reply?.statusInfos) ? reply.statusInfos : []) {
        for (const row of Array.isArray(info?.ids) ? info.ids : []) {
            if (!isId(row?.id)) continue;
            const uid = String(row.id);
            for (const [msgId, status, key] of [
                [row.deliver, DELIVERED, "deliveredUids"],
                [row.seen, SEEN, "seenUids"],
            ]) {
                if (!isId(msgId)) continue;
                const data = { msgId: String(msgId), [key]: [uid], ...(isGroup ? { groupId: threadId } : {}) };
                out.push({ status, receipt: { type: isGroup ? 1 : 0, threadId, data } });
            }
        }
    }
    return out;
}

/** The members of these groups by group id, from one group-info answer. */
async function groupMembers(api, ownId, groupIds) {
    const members = new Map();
    if (!groupIds.length) return members;
    const info = await getGroupInfoWatched(api, ownId, groupIds);
    for (const [id, g] of Object.entries(info?.gridInfoMap ?? {})) {
        // "<uid>_<version>" each.
        const uids = (Array.isArray(g?.memVerList) ? g.memVerList : []).map((m) => String(m).split("_")[0]);
        members.set(
            String(id),
            uids.filter((uid) => isId(uid) && uid !== String(ownId)),
        );
    }
    return members;
}

/**
 * Ask again for the read state, the receipts and the changes of groups a dropped part of a queue may have carried.
 *
 * @param {object} args
 * @param {object} args.api - logged-in session
 * @param {string} args.ownId
 * @param {(line: string) => void} [args.log]
 * @param {typeof callRead} [args.read] - test seam
 * @returns {Promise<{reads: Array<{kind: "read", threadId: string, isGroup: boolean, lastReadMsgId: string}>,
 *   moved: Array<{threadId: string, isGroup: boolean, userId: string, msgId: string, status: string}>, groups: number}>}
 *   what changed, and how many groups were read again; a read that fails is logged and ends its part
 */
export async function refreshAfterLoss({ api, ownId, log = () => {}, read = callRead }) {
    const threads = getRecentThreads(1000).filter((t) => isId(t.threadId));
    const ids = threads.map((t) => String(t.threadId));
    const unreads = await readInSlices(ids, (some) => {
        const states = getReadStates(some, ownId);
        return some.map((id) => states.get(id)?.unreadAfter > 0);
    });
    const unread = threads.filter((_t, i) => unreads[i]);
    const of = (type) =>
        unread.filter((t) => (t.type === "group") === (type === "group")).map((t) => String(t.threadId));
    const [oneone, group] = [of("dm"), of("group")];
    // Before the receipts below read some groups, which would then count as known.
    const groupIds = groupsWithMembers().map(([id]) => id);
    const reads = [];
    try {
        for (let i = 0; i < Math.max(oneone.length, group.length); i += LAST_SEEN_BATCH) {
            const answer = await read(api, "last-seen", {
                oneone: oneone.slice(i, i + LAST_SEEN_BATCH),
                group: group.slice(i, i + LAST_SEEN_BATCH),
            });
            await untilFree();
            for (const mark of readMarksFrom({ clearUnreads: answer?.clearUnreadInfo })) {
                if (!recordReadWatermark({ threadId: mark.threadId, msgId: mark.lastMsgId, ts: mark.ts })) continue;
                reads.push({
                    kind: "read",
                    threadId: mark.threadId,
                    isGroup: mark.isGroup,
                    lastReadMsgId: mark.lastMsgId,
                });
            }
        }
    } catch (e) {
        log(`the read state could not be asked again: ${e?.message || e}`);
    }

    const moved = [];
    try {
        // Only where the account itself spoke last, and nobody is known to have read it.
        const newest = threads.slice(0, STATUS_THREADS);
        const lasts = newestMessagesOf(newest.map((t) => String(t.threadId)));
        const waiting = newest.filter((t) => {
            const last = lasts.get(String(t.threadId));
            const ours = last && String(last.senderId) === String(ownId) && String(t.threadId) !== String(ownId);
            return ours && !(Number(last.msgStatus) >= SEEN);
        });
        const waitingGroups = waiting.filter((t) => t.type === "group").map((t) => String(t.threadId));
        const members = await groupMembers(api, ownId, waitingGroups);
        for (const t of waiting) {
            const threadId = String(t.threadId);
            const isGroup = t.type === "group";
            const ids = members.get(threadId) ?? [];
            if (isGroup && !ids.length) continue;
            const data = [isGroup ? { tId: threadId, ids } : { tId: threadId }];
            const answer = await read(api, isGroup ? "group-message-status" : "message-status", { data });
            await untilFree();
            for (const { status, receipt } of statusReceipts(answer, { threadId, isGroup })) {
                moved.push(...storeReceipts(receipt, status, { ownId }).moved);
            }
        }
    } catch (e) {
        log(`the receipts could not be asked again: ${e?.message || e}`);
    }
    const groups = await readGroupsAgain(api, groupIds, { ownId, log, between: untilFree });
    log(
        `state asked again after a loss: ${reads.length} conversation(s) read elsewhere, ${moved.length} receipt(s), ` +
            `${groups} group(s) read`,
    );
    return { reads, moved, groups };
}
