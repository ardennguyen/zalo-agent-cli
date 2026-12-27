/**
 * Block sharing: which conversations have it (kept in the cache, read again with the rest of their state,
 * ./conversation-state.js), what it refuses, and the switch for one conversation (`conv block-sharing`,
 * zalo_conversation `block_sharing`): one function, one reply. The switch is Zalo's
 * `/api/conv/blocksharing/updateConvers`, the `blocksharing-update` write (src/zalo/writes.js), which needs a
 * zBusiness Max account and has never been seen to succeed: unverified.
 */
import { getSyncState, setSyncState } from "./db.js";
import { callRead } from "../zalo/reads.js";
import { callWrite } from "../zalo/writes.js";
import { errorCodeOf } from "../zalo/errors.js";

/** The `sync_state` key of the conversations that block sharing; absent until their list was read once. */
export const BLOCK_SHARING_KEY = "blockSharing";

/**
 * The conversations that block sharing, as stored.
 *
 * @param {(key: string) => string|null} [read]
 * @returns {Map<string, {byMe: boolean|null, threadType: "dm"|"group"|null}>|null} null when the list was never read
 */
export function storedBlockSharing(read = getSyncState) {
    try {
        const o = JSON.parse(read(BLOCK_SHARING_KEY) ?? "null");
        return o && typeof o === "object" ? new Map(Object.entries(o)) : null;
    } catch {
        return null;
    }
}

const store = (map) => setSyncState(BLOCK_SHARING_KEY, JSON.stringify(Object.fromEntries(map)));

/**
 * Zalo's list of the conversations that block sharing.
 *
 * @param {object} api - logged-in session
 * @returns {Promise<Map<string, {byMe: boolean, threadType: "dm"|"group"}>>}
 * @throws {Error} Zalo's refusal, or an answer without a list
 */
export async function fetchBlockSharing(api) {
    const res = await callRead(api, "blocksharing-list");
    if (!Array.isArray(res?.convers)) throw new Error("the answer has no list");
    const map = new Map();
    for (const c of res.convers) {
        const id = String(c?.destId ?? "");
        if (!/^\d+$/.test(id)) continue;
        map.set(id, { byMe: Number(c.isActor) === 1, threadType: Number(c.isGroup) === 1 ? "group" : "dm" });
    }
    return map;
}

/**
 * Store the list as read.
 *
 * @param {Map<string, object>} next - {@link fetchBlockSharing}
 * @returns {Array<{threadId: string, threadType: string|null, blockSharing: boolean}>} the conversations it changed for
 */
export function storeBlockSharing(next) {
    const before = storedBlockSharing() ?? new Map();
    store(next);
    return [...new Set([...before.keys(), ...next.keys()])]
        .filter((id) => before.has(id) !== next.has(id))
        .map((id) => ({
            threadId: id,
            threadType: (next.get(id) ?? before.get(id)).threadType,
            blockSharing: next.has(id),
        }));
}

/**
 * Store one conversation's change. Before the list was read once nothing is stored: one conversation is not the list.
 *
 * @param {{threadId: string, threadType?: "dm"|"group"|null, on: boolean, byMe: boolean|null}} change
 */
export function noteBlockSharing({ threadId, threadType = null, on, byMe }) {
    const map = storedBlockSharing();
    if (!map) return;
    if (on) map.set(String(threadId), { byMe, threadType });
    else map.delete(String(threadId));
    store(map);
}

/** The start of the refusal of what would take content out of a conversation that blocks sharing. */
export const SHARING_BLOCKED = "SHARING_BLOCKED";

/**
 * Refuse to take a message out of a conversation that blocks sharing, as Zalo does. Until the list was read once Zalo is
 * asked; when it does not answer either, the message goes: nothing says it may not.
 *
 * @param {object} api - logged-in session
 * @param {string} threadId - the conversation the message is in
 * @throws {Error} starting with {@link SHARING_BLOCKED}
 */
export async function assertSharingAllowed(api, threadId) {
    let map = null;
    try {
        map = storedBlockSharing() ?? (await fetchBlockSharing(api));
    } catch (e) {
        console.error(`[block-sharing] could not read which conversations block sharing: ${e.message}`);
    }
    if (map?.has(String(threadId))) {
        throw new Error(`${SHARING_BLOCKED}: this conversation blocks sharing its messages. Nothing was sent.`);
    }
}

/** The refusals Zalo names for this call, by error code. */
export const BLOCK_SHARING_REFUSALS = Object.freeze({
    829: "this feature is for zBusiness accounts only (zBusiness Max)",
    273: "Zalo could not save the setting",
    275: "only the group's admins may change it",
    277: "this account's limit of such settings is reached",
    278: "the other side's limit of such settings is reached",
    280: "this account blocks the other side",
});

/**
 * Turn block sharing on or off for one conversation.
 *
 * @param {object} api - logged-in session
 * @param {{threadId: string, type: 0|1, enabled: boolean}} opts
 * @returns {Promise<{success: true, threadId: string, threadType: "dm"|"group", blockSharing: boolean,
 *   verified: false}>}
 * @throws {Error} Zalo's refusal, named when its code is known
 */
export async function setBlockSharing(api, { threadId, type, enabled }) {
    const isGroup = Number(type) === 1;
    try {
        await callWrite(api, "blocksharing-update", { threadId: String(threadId), isGroup, enabled: Boolean(enabled) });
    } catch (e) {
        const why = BLOCK_SHARING_REFUSALS[errorCodeOf(e)];
        throw new Error(why ? `${e.message} (${why})` : e.message, { cause: e });
    }
    try {
        noteBlockSharing({ threadId, threadType: isGroup ? "group" : "dm", on: Boolean(enabled), byMe: true });
    } catch {
        /* no cache open in this process: the listener hears of the change */
    }
    return {
        success: true,
        threadId: String(threadId),
        threadType: isGroup ? "group" : "dm",
        blockSharing: Boolean(enabled),
        verified: false,
    };
}
