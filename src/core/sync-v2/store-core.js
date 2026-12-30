/**
 * Storing what a restore decoded: the rows of a batch's message chunks, and the restore's name writes. One body for
 * both places it runs: the store worker (./store-worker.js, a thread with its own database connection, the default)
 * and the main thread (./store-client.js `inline`, when a test brings codecs that cannot cross to a thread).
 *
 * A batch is stored with a plan the main thread builds from what it knows when the batch is due: the thread each
 * partition belongs to and the identity of each sender (./index.js). Rows are written in short transactions (at most
 * {@link STORE_SLICE} rows or `sliceMs` of work), with a pause between them, so a live write on another connection
 * never waits for more than one of them.
 */
import { performance } from "node:perf_hooks";
import {
    fillBlankSenderName,
    fillOpaqueSender,
    findMessageByClientId,
    getThreadType,
    insertMessage,
    markLiveEnded,
    rememberOpaqueIds,
    replaceLiveGroupEventPlaceholder,
    runInTransaction,
    upsertThread,
} from "../db.js";
import { opaqueIdsIn } from "../opaque-ids.js";
import { classifySyncMessage, isUpdateMessage, liveEndOf } from "../../zalo/transfer-sync/message-types.js";
import { STORE_SLICE, eachInTransactions, fillInSlices, writeInSlices } from "./slices.js";

/**
 * The id a synced message is stored under: its global id, else (when a live row of the same thread already holds
 * its client id) that row's id, else its client id.
 *
 * jspb renders an absent uint64 as the string "0", which is truthy, so a plain `globalId || clientId` stored every
 * message without a global id under the literal id "0", where they overwrote one another.
 *
 * @param {object} msg - a decoded Sync2.Message.Message
 * @param {string|null} [threadId=null] - thread id to match an already-stored live row by cliMsgId
 * @returns {string}
 */
export function syncMsgId(msg, threadId = null) {
    const gid = msg?.globalId;
    if (gid !== undefined && gid !== null && String(gid) !== "0" && String(gid) !== "") return String(gid);
    const cid = String(msg?.clientId ?? "");
    if (cid && cid !== "0" && threadId) {
        const existing = findMessageByClientId(cid, threadId);
        if (existing?.msgId) return String(existing.msgId);
    }
    return cid;
}

/**
 * What the main thread needs to plan the store of decoded message chunks: their partitions and their senders, with the
 * other people the messages name by an id of the phone's (../opaque-ids.js).
 *
 * @param {object[]} objs - decoded `SyncChunk` objects
 * @returns {{partitions: string[], senders: string[], messages: number}}
 */
export function summarizeChunks(objs) {
    const partitions = new Set();
    const senders = new Set();
    let messages = 0;
    for (const obj of objs) {
        for (const part of obj?.partitionsList || []) {
            partitions.add(part.id);
            for (const msg of part.messagesList || []) {
                senders.add(String(msg.senderId || ""));
                const { mentionsList: mentions, quote, attachsList: attachments } = msg.meta ?? {};
                for (const id of opaqueIdsIn({ mentions, quote, attachments })) senders.add(id);
                messages++;
            }
        }
    }
    return { partitions: [...partitions], senders: [...senders], messages };
}

/**
 * The state one restore's stores share: the messages of the recent round's conversations, counted the first time only
 * (the recent round and a full round store some messages twice).
 *
 * @returns {{countedInRecent: Set<string>}}
 */
export function createStoreState() {
    return { countedInRecent: new Set() };
}

/**
 * @typedef {object} ThreadPlan
 * @property {string} threadId
 * @property {"dm"|"group"} type
 * @property {boolean} authoritative - the partition prefix agrees with the thread map
 * @property {string} name
 * @property {{respondedByMe?: boolean, lastGlobalId?: string, lastClientId?: string}} cm - the conversation round's
 *   per-thread state
 * @property {boolean} recent - a conversation of the recent round
 */

/**
 * Store the rows of decoded message chunks, in order, in short transactions with a pause between them.
 *
 * A row that cannot be written is counted and its partition reported (it is not settled as done), and the rest go
 * on. An `aborted()` stops before the next transaction; what is stored stays.
 *
 * @param {object[]} objs - decoded `SyncChunk` objects
 * @param {{threads: Record<string, ThreadPlan>, senders: Record<string, {id: string, name: string}>}} plan
 * @param {{countedInRecent: Set<string>}} state - from {@link createStoreState}
 * @param {object} [o]
 * @param {() => boolean} [o.aborted]
 * @param {number} [o.sliceRows]
 * @param {number} [o.sliceMs]
 * @param {() => Promise<void>} [o.pause] - between transactions
 * @returns {Promise<{saved: number, attachments: number, typeCounts: Record<string, number>, rowErrors: number,
 *   firstRowError: string|null, failedPartitions: string[], transactions: number, longestTxMs: number}>}
 */
export async function storeChunks(
    objs,
    plan,
    state,
    { aborted = () => false, sliceRows = STORE_SLICE, sliceMs, pause } = {},
) {
    const rows = [];
    for (const obj of objs) {
        for (const part of obj?.partitionsList || []) {
            const thread = plan.threads[part.id];
            for (const msg of part.messagesList || []) rows.push({ part, thread, msg });
        }
    }
    const out = {
        saved: 0,
        attachments: 0,
        typeCounts: Object.create(null),
        rowErrors: 0,
        firstRowError: null,
        failedPartitions: [],
        transactions: 0,
        longestTxMs: 0,
    };
    // The messages keep the phone's ids; whose they are is kept once.
    rememberOpaqueIds(Object.entries(plan.senders).map(([opaque, { id }]) => [opaque, id]));
    const failed = new Set();
    const ends = [];
    const now = () => performance.now();
    const { slices } = await writeInSlices(rows.length, {
        aborted,
        sliceRows,
        ...(sliceMs !== undefined && { sliceMs }),
        ...(pause && { pause }),
        write: (from, end, deadline) => {
            let at = from;
            const began = now();
            runInTransaction(() => {
                for (; at < end; at++) {
                    // A slice that has held its thread long enough is committed here (at least one row).
                    if (at > from && now() >= deadline) break;
                    const { part, thread, msg } = rows[at];
                    // No message: it ends a live location or video, which may stand after it in this batch.
                    if (isUpdateMessage(msg)) {
                        ends.push({ end: liveEndOf(msg), threadId: thread.threadId, at: Number(msg.timestamp) });
                        continue;
                    }
                    // The payload's numeric msgType + meta decide the row; `content` is always a string, so it cannot.
                    const info = classifySyncMessage(msg);
                    try {
                        upsertThread({
                            threadId: thread.threadId,
                            type: thread.type,
                            // The partition prefix is the phone's own classification: authoritative when the thread
                            // map agrees, so it can heal a 1-1 a pin notice once turned into a "group".
                            authoritative: thread.authoritative,
                            name: thread.name,
                            lastUpdate: Number(msg.timestamp) || 0,
                            sync_timestamp: Date.now(),
                            respondedByMe: thread.cm?.respondedByMe,
                            lastGlobalId: thread.cm?.lastGlobalId,
                            lastClientId: thread.cm?.lastClientId,
                        });
                        // The listener stored this system line under a placeholder id (a group event carries no
                        // message id); the phone's row replaces it.
                        if (info.type === "group_event") {
                            replaceLiveGroupEventPlaceholder(thread.threadId, Number(msg.timestamp) || 0);
                        }
                        const msgId = syncMsgId(msg, thread.threadId);
                        const sid = String(msg.senderId || "");
                        const sender = plan.senders[sid] || { id: sid, name: "" };
                        insertMessage({
                            // 0 means absent here (see syncMsgId), exactly as it does in a removal's globalDelMsgId
                            // and a reaction's gMsgID.
                            msgId,
                            threadId: thread.threadId,
                            senderId: sender.id,
                            senderName: sender.name,
                            text: info.text,
                            timestamp: Number(msg.timestamp) || 0,
                            type: info.type,
                            raw_data: info.raw,
                            has_attachment: info.hasAttachment,
                            // The phone is the only source of delivery/read state: it is parsed into the column, not
                            // left inside raw_data.
                            msgStatus: info.raw?.msgStatus,
                        });
                        // A message stored twice (the recent round and a full round) is counted once.
                        if (thread.recent) {
                            if (state.countedInRecent.has(msgId)) continue;
                            state.countedInRecent.add(msgId);
                        }
                        out.saved++;
                        if (info.hasAttachment) out.attachments++;
                        out.typeCounts[info.type] = (out.typeCounts[info.type] || 0) + 1;
                    } catch (e) {
                        // Keep going with the rest, but never silently: a row that cannot be written (a full disk, a
                        // locked file) leaves a hole, so the partition is not settled and the run is not complete.
                        out.rowErrors++;
                        failed.add(part.id);
                        out.firstRowError ??= e?.message ?? String(e);
                    }
                }
            });
            out.longestTxMs = Math.max(out.longestTxMs, now() - began);
            return at;
        },
    });
    try {
        for (const e of ends) if (e.end) markLiveEnded(e.end, e.threadId, e.at);
    } catch {
        // Their time ends them; the messages themselves are stored.
    }
    out.transactions = slices;
    out.failedPartitions = [...failed];
    return out;
}

/**
 * The restore's name writes, by name: what the background name work hands to the store (./index.js). Each item is
 * plain data, so the same write runs in the store worker or here.
 */
export const NAME_WRITES = Object.freeze({
    /** Refresh cached titles: `{id, type, name}`, only where the stored type agrees. */
    threadTitles: (t) => {
        if (getThreadType(t.id) === t.type) upsertThread({ threadId: t.id, type: t.type, name: t.name, lastUpdate: 0 });
    },
    /** DM titles: `[id, name]`. */
    dmTitles: ([id, name]) => upsertThread({ threadId: id, type: "dm", name, lastUpdate: 0 }),
    /** A sender resolved after its rows were stored: `[opaqueId, {id, name}]` (bounded steps: see `fills`). */
    opaqueSenders: null,
    /** A non-friend DM peer's name: `{uid, name, current}` (its title, and its rows stored without a sender name). */
    resolvedNames: ({ uid, current }) => {
        if (getThreadType(uid) === "dm") upsertThread({ threadId: uid, type: "dm", name: current, lastUpdate: 0 });
    },
});

/**
 * The name writes that update every row of one sender: done at most `FILL_CHUNK` rows at a time
 * (./slices.js `fillInSlices`), so a sender of tens of thousands of messages never holds the database for long.
 */
const NAME_FILLS = Object.freeze({
    opaqueSenders: ([opaque, user], limit) => fillOpaqueSender(opaque, user.id, user.name, { limit }),
    resolvedNames: ({ uid, name }, limit) => fillBlankSenderName(uid, name, { limit }),
});

/**
 * Run one of {@link NAME_WRITES} over `items`, in bounded transactions with a pause between them.
 *
 * @param {keyof typeof NAME_WRITES} name
 * @param {unknown[]} items
 * @param {{aborted?: () => boolean, sliceMs?: number, pause?: () => Promise<void>}} [o]
 * @returns {Promise<{written: number, errors: number, firstError: string|null}>}
 */
export async function runNameWrites(name, items, o = {}) {
    if (!Object.hasOwn(NAME_WRITES, name)) throw new Error(`unknown name write "${name}"`);
    const fn = NAME_WRITES[name];
    const fillFn = NAME_FILLS[name];
    let errors = 0;
    let firstError = null;
    const onError = (e) => {
        errors++;
        firstError ??= e?.message ?? String(e);
    };
    let written = items.length;
    if (fn) ({ written } = await eachInTransactions(items, fn, { ...o, onError }));
    if (fillFn) await fillInSlices(items, fillFn, { ...o, onError });
    return { written, errors, firstError };
}
