/**
 * Where Zalo's cloud keeps a message's file, as Zalo marks it on the file: in My Documents' cloud, or in zCloud. Read
 * from the local cloud index (`sync-cloud`), so it also says it of a file that is downloaded here.
 *
 * Only a yes is said. A file the index does not list may still be in the cloud (./sync-v2/zcloud.js
 * `lookupCloudBackup`), so there is no "not in the cloud" to read from a missing mark.
 */
import { lookupCloudBackup, messageZKey } from "./sync-v2/zcloud.js";

/** The marks: My Documents' own cloud (every account has it), or zCloud (a paid plan). */
export const CLOUD_PLACES = Object.freeze(["my-documents", "zcloud"]);

/**
 * @param {object} m - a cached `messages` row
 * @param {{ownId: string|null, selfIds?: Array<string|null|undefined>}} account - `selfIds`: the ids My Documents goes
 *   by (the account's own id is always one)
 * @returns {"my-documents"|"zcloud"|null} null: the index does not list it, or the message has no file
 */
export function cloudPlaceOf(m, { ownId, selfIds = [] }) {
    if (!ownId || !m?.has_attachment || m.type === "deleted") return null;
    const self = [ownId, ...selfIds].filter(Boolean).map(String).includes(String(m.threadId));
    try {
        // The index files My Documents under the account's own id; the message row has the conversation's id.
        const found =
            lookupCloudBackup(m.msgId, messageZKey(m, ownId)).found ||
            (self && lookupCloudBackup(null, messageZKey({ ...m, threadId: String(ownId) }, ownId)).found);
        if (!found) return null;
        return self ? "my-documents" : "zcloud";
    } catch {
        return null; // no index to ask
    }
}
