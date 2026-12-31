/**
 * Whether a message's stored file is also in the account's zCloud, answered from what this machine already knows: the
 * purges take such files first, since they can be fetched again (./storage-quota.js, ./media-purge.js).
 *
 * As Zalo decides it before it frees a local file: the account is on a paid plan, the queue lists the item as active, its
 * key and its size are there, and it is this message's own (client message id, conversation and sender together). Nothing
 * is asked of Zalo, not per file and not per purge. What this asks besides:
 *
 * - the account's cloud key is stored here, else the file could not be opened again;
 * - the local index was equal to Zalo's queue within {@link INDEX_MAX_AGE_MS} (`cloudIndexAt`: a walk that reached the
 *   end, or a notice naming the place it already had).
 *
 * Without a plan, a key or a current index nothing is proven, and a purge goes by age alone. A proof decides the order
 * only: whether a file may go at all is the purge's own rule.
 */
import * as cacheDb from "./db.js";
import { hasCloudKey } from "./cloud-key-store.js";
import { messageZKey } from "./sync-v2/zcloud.js";

/** How old the local index may be. */
export const INDEX_MAX_AGE_MS = 30 * 86_400_000;
/** `usage.plan` of a paid plan. */
const PAID = 0;
const PLAN_KEY = "zcloudPlan";
const INDEX_KEY = "cloudIndexAt";

/**
 * Remember the account's zCloud plan where it was read anyway (a key check, `account status`, a plan event).
 *
 * @param {number|null|undefined} plan - `usage.plan`
 */
export function noteCloudPlan(plan) {
    if (plan === null || plan === undefined || !Number.isFinite(Number(plan))) return;
    try {
        if (cacheDb.getSyncState(PLAN_KEY) !== String(Number(plan))) cacheDb.setSyncState(PLAN_KEY, Number(plan));
    } catch {
        /* no database open here, or it is busy: the next reading tells */
    }
}

/**
 * Remember that the local index equals Zalo's queue now.
 *
 * @param {number} [at]
 */
export function noteCloudIndexCurrent(at = Date.now()) {
    try {
        cacheDb.setSyncState(INDEX_KEY, at);
    } catch {
        /* as above */
    }
}

/** What Zalo asks of an item before it counts as kept in the cloud. */
function isKept(item, ownId) {
    if (!(Number(item?.mediaSize) > 0) || !item.checksum) return false;
    let raw;
    try {
        raw = JSON.parse(item.raw_data || "{}") ?? {};
    } catch {
        return false;
    }
    if (Number(raw.action ?? 1) !== 1 || raw.encryptInfo?.sessionError) return false;
    // My Documents is not encrypted with the account's key: its items carry none.
    return Boolean(item.encryptKey) || String(item.threadId) === String(ownId);
}

/**
 * Ask once per purge; the answer is then a lookup of two rows per message.
 *
 * @param {string} ownId
 * @param {{db?: object, now?: number, hasKey?: (ownId: string) => boolean}} [o] - `db`: the db module's functions
 * @returns {((msgId: string, o?: {held?: object, bytes?: number[]|null}) => boolean)|null} `held`: the message's row, when
 *   the caller has it; `bytes`: copies the cloud's file must be as large as; null: nothing can be proven for this account now
 */
export function cloudProof(ownId, { db = cacheDb, now = Date.now(), hasKey = hasCloudKey } = {}) {
    try {
        const plan = db.getSyncState(PLAN_KEY);
        const at = Number(db.getSyncState(INDEX_KEY));
        if (plan === null || Number(plan) !== PAID) return null;
        if (!(at > 0) || now - at > INDEX_MAX_AGE_MS || !hasKey(String(ownId))) return null;
    } catch {
        return null;
    }
    return (msgId, { held, bytes } = {}) => {
        try {
            const row = held ?? db.getMessageById(msgId);
            // The whole key or nothing: the message id alone, or a sender not looked up yet, proves no item.
            const key = row ? messageZKey(row, String(ownId)) : null;
            const item = key === null ? null : db.getCloudItemByZKey(key);
            return isKept(item, ownId) && (bytes ?? []).every((n) => n === Number(item.mediaSize));
        } catch {
            return false;
        }
    };
}
