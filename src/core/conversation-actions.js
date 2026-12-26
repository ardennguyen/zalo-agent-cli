/**
 * Conversation actions shared by `conv` (src/commands/conv.js) and the MCP tool `zalo_conversation`: pinning,
 * archiving, the anchor `conv delete` deletes backwards from, the auto-delete periods, and forgetting a conversation's
 * local copy. Each call is the one the CLI makes, so the two surfaces cannot drift apart.
 */

import { zaloPost } from "../zalo/receipts.js";
import { getMessages, forgetThread } from "./db.js";
import { removeConversationMedia } from "./forget-media.js";
import { assertAutoDeleteTime } from "./account-limits.js";
import { getActive } from "./accounts.js";
import { isArchived, rereadConversationState } from "./conversation-state.js";
import { pinnedEntries } from "./sync-v2/conv-state.js";
import { errorCodeOf } from "../zalo/errors.js";

/**
 * How many cached rows to inspect before giving up on finding an anchor.
 * Deep enough to see past a run of sync-v2 rows, shallow enough that the
 * lookup stays a single cheap query.
 */
export const ANCHOR_SCAN_DEPTH = 200;

/** How far back to look for an incoming message to anchor a seen event (or an unread mark) on. */
export const SEEN_ANCHOR_SCAN_DEPTH = 50;

/**
 * The hidden-conversation list as the CLI and MCP hand it out: the threads and whether a PIN is set, never the PIN.
 *
 * Zalo's `hiddenconvers/get-all` answers with `pin`, the unsalted MD5 of the 4-digit PIN (a client keeps it to check
 * the PIN on the device). Ten thousand guesses recover the PIN from it, so passing the answer through gave it to
 * every script and every MCP agent that listed hidden conversations (seen live 2026-11-07).
 *
 * @param {object|null|undefined} raw - Zalo's get-all answer
 * @returns {{threads: object[], hasPin: boolean}}
 */
export function hiddenConversationsView(raw) {
    return { threads: Array.isArray(raw?.threads) ? raw.threads : [], hasPin: Boolean(raw?.pin) };
}

/** `conv auto-delete`'s periods, in milliseconds, as Zalo offers them. */
export const AUTO_DELETE_TTLS = Object.freeze({
    off: 0,
    "1h": 3600000,
    "1d": 86400000,
    "7d": 604800000,
    "14d": 1209600000,
});

/** The mute times Zalo offers besides "until unmuted", as `setMute` takes them (seconds, or until 8 AM). */
export const MUTE_TIMES = Object.freeze({ "1h": 3600, "4h": 14400, "8am": "until8AM" });

/**
 * A mute time as a caller writes it: seconds, or a name of {@link MUTE_TIMES}.
 *
 * @param {string|number|undefined|null} value - none: until unmuted
 * @returns {number|string|null} what `setMute` takes as `duration`, or null for anything else
 */
export function muteDuration(value) {
    if (value === undefined || value === null || value === "") return -1;
    if (Object.hasOwn(MUTE_TIMES, String(value).toLowerCase())) return MUTE_TIMES[String(value).toLowerCase()];
    const n = Number(value);
    return Number.isInteger(n) && (n === -1 || n > 0) ? n : null;
}

/** Build the deleteChat anchor triple, or null when any part is missing. */
function toAnchor(ownerId, cliMsgId, globalMsgId) {
    if (!ownerId || !cliMsgId || !globalMsgId) return null;
    return { ownerId: String(ownerId), cliMsgId: String(cliMsgId), globalMsgId: String(globalMsgId) };
}

/**
 * Find the newest message in a thread and return the anchor triple `deleteChat` needs.
 *
 * Groups expose a REST history endpoint; DMs do not, so the caller has to
 * supply the ids by hand there. Both paths are best-effort: Zalo's history
 * APIs lag live traffic, so the "newest" message found may not be the true
 * newest (see agent/work/transfer-sync-v2/NOTES.md § Ordering).
 *
 * The local cache must already be open (the caller opens it: `conv delete` writes to it next). With no cache open,
 * only the group store can answer.
 *
 * @param {object} api
 * @param {string} threadId
 * @param {number} type - 0=User, 1=Group
 * @returns {Promise<{ownerId: string, cliMsgId: string, globalMsgId: string}|null>}
 */
export async function newestMessageAnchor(api, threadId, type) {
    // Source 1: Zalo's cloud-message store, the group history Zalo serves
    // (src/zalo/custom/group-history.js). The previous engine's getGroupChatHistory asked
    // /api/group/history, which Zalo answers with 404 -- and this used to read
    // its answer as an array, a shape it never had.
    if (type === 1) {
        try {
            // Loaded on demand: only the group path needs it.
            const { getGroupHistory } = await import("../zalo/custom/group-history.js");
            const history = await getGroupHistory(api, threadId, 1);
            const last = history.groupMsgs[0]?.data;
            const anchor = toAnchor(last?.uidFrom ?? last?.ownerId, last?.cliMsgId, last?.msgId ?? last?.globalMsgId);
            if (anchor) return anchor;
        } catch {
            // Store unreachable, or no group_cloud_message host — fall through to the local cache.
        }
    }

    // Source 2: the local SQLite cache. Anything `listen`, `sync` or a prior
    // `msg history` wrote is here, and rows carry the raw payload, which is
    // where cliMsgId lives.
    //
    // Scan BACKWARDS rather than trusting the newest row, because not every
    // writer stores a usable payload. `listen` and the `msg history` socket
    // backfill persist the full frame (cliMsgId, uidFrom, …); the sync-v2
    // restore persists a minimal shape with no cliMsgId at all. A thread
    // whose newest rows came from sync-v2 therefore has a newest row that
    // cannot anchor anything, while older rows can — measured on a live
    // account as 10 usable rows out of 294 for a group, and 0 out of 43 for
    // a DM that had never been history-fetched. Reading only row 1 turned
    // that into "Could not determine the last message", and made the group
    // path succeed or fail on the luck of which writer touched it last.
    //
    // Deleting backwards from a slightly older anchor leaves the newest few
    // messages in place, which is the same staleness `msg history` already
    // has (see agent/work/transfer-sync-v2/NOTES.md § Ordering) and is far
    // better than refusing outright.
    try {
        for (const row of getMessages(threadId, ANCHOR_SCAN_DEPTH)) {
            let raw = {};
            try {
                raw = JSON.parse(row.raw_data || "{}");
            } catch {
                continue; // unparseable payload — try an older row
            }
            const data = raw.data ?? raw;
            const anchor = toAnchor(row.senderId ?? data.uidFrom, data.cliMsgId, row.msgId ?? data.msgId);
            if (anchor) return anchor;
        }
        return null;
    } catch {
        return null; // no cache open in this process
    }
}

/** Codes with which Zalo asks for a pause before an auto-delete change is sent again. */
const AUTO_DELETE_BUSY = new Set([112, 272]);

/**
 * Set how long new messages of a conversation stay, as Zalo does it: sent once more after a pause when Zalo is busy, and
 * a person whose Zalo is too old for it is named as the reason. 1 hour is refused when the account's package lacks it.
 *
 * @param {object} api - logged-in session
 * @param {{ttl: number, threadId: string, type: 0|1, pauseMs?: number}} opts - `ttl` in ms, 0 off
 * @returns {Promise<unknown>} Zalo's answer
 */
export async function setAutoDelete(api, { ttl, threadId, type, pauseMs = 3000 }) {
    await assertAutoDeleteTime(api, ttl);
    for (let attempt = 0; ; attempt++) {
        try {
            return await api.updateAutoDeleteChat(ttl, threadId, type);
        } catch (e) {
            const code = Number(errorCodeOf(e));
            if (code === 276 && type !== 1) {
                throw new Error("The other person's Zalo is too old for auto-delete, so nothing was changed.", {
                    cause: e,
                });
            }
            if (attempt > 0 || !AUTO_DELETE_BUSY.has(code)) throw e;
            await new Promise((r) => setTimeout(r, pauseMs));
        }
    }
}

/** How many conversations each tab keeps pinned when the login's settings do not say. */
const DEFAULT_PIN_LIMIT = 5;

/** Zalo's answer when its pinned list is not the one the change was made on. */
const PIN_LIST_CHANGED = 160;

/**
 * Refuse a pin its tab has no room for: Zalo leaves that check to the client.
 *
 * @param {object} api - logged-in session
 * @param {string} threadId
 * @param {0|1} tab
 */
async function checkPinRoom(api, threadId, tab) {
    const settings = api.getContext?.()?.settings;
    const limit =
        Number(tab ? settings?.features?.pin_setting?.maxPinOther : settings?.common?.limit_pin_messages) ||
        DEFAULT_PIN_LIMIT;
    let pinned;
    try {
        pinned = pinnedEntries(await api.getPinConversations());
    } catch {
        return; // the pin itself will say what is wrong
    }
    if (pinned.some((p) => p.threadId === String(threadId))) return;
    if (pinned.filter((p) => p.tab === (tab ? "other" : "main")).length < limit) return;
    throw new Error(`Zalo keeps at most ${limit} pinned conversations in this tab; unpin one first.`);
}

/**
 * Pin or unpin one conversation.
 *
 * `POST {conversation}/api/pinconvers/updatev2` with
 * `{actionType: 1 pin | 2 unpin, conversations: ["g<id>" | "u<id>"], tab: 0 | 1}`
 * -- captured for a group and a DM, both directions, with tab 0. The previous engine's
 * setPinnedConversations sent the same minus `tab`, so it is not used.
 *
 * `tab` is the tab the conversation sits in: 1 for an archived one (Zalo's Other tab keeps its own pins), else 0.
 *
 * @param {object} api - logged-in session
 * @param {{threadId: string, type: 0|1, pinned: boolean}} opts
 * @returns {Promise<object>}
 */
export async function setConversationPinned(api, { threadId, type, pinned }) {
    const conversation = `${type === 1 ? "g" : "u"}${threadId}`;
    const tab = (await isArchived(api, threadId)) ? 1 : 0;
    if (pinned) await checkPinRoom(api, threadId, tab);
    let response;
    try {
        response = await zaloPost(api, {
            url: `${api.zpwServiceMap.conversation[0]}/api/pinconvers/updatev2`,
            params: () => ({ actionType: pinned ? 1 : 2, conversations: [conversation], tab }),
        });
    } catch (e) {
        if (Number(errorCodeOf(e)) === PIN_LIST_CHANGED) rereadConversationState("pins");
        throw e;
    }
    return { threadId: String(threadId), type, pinned, conversation, tab: tab ? "other" : "main", response };
}

/**
 * Move one conversation to Zalo's "Other" tab (archive) or back to Focused.
 *
 * `POST {label}/api/archivedchat/update` with
 * `{ids: [{id, type: 1 group | 0 user}], version, actionType: 0 to Other | 1 back, imei}`.
 *
 * `version` is the one decision here. The previous engine's updateArchivedChatList
 * sent `Date.now()`. The server expects its OWN version: each update carries
 * exactly the `version` the previous response returned, and the first one
 * carries the version stored from the server, which can be weeks older than the
 * clock. A client keeps that value, refreshes it from `archivedchat/list` at
 * start-up and from every update response, and reads the list again when an
 * answer flags it stale (`needSync`), as this does. A CLI run is a fresh client every time, so it does the
 * start-up step: read the list (getArchivedChatList) and send the version found
 * there. With no version, nothing
 * is sent.
 *
 * @param {object} api - logged-in session
 * @param {{threadId: string, type: 0|1, archived: boolean}} opts
 * @returns {Promise<object>}
 */
export async function setConversationArchived(api, { threadId, type, archived }) {
    let listed;
    try {
        listed = await api.getArchivedChatList();
    } catch (e) {
        throw new Error(`Could not read Zalo's archived-chat version, so nothing was sent: ${e.message}`);
    }
    const v = listed?.version;
    const version = typeof v === "number" ? v : /^\d+$/.test(String(v ?? "")) ? Number(v) : NaN;
    if (!Number.isFinite(version)) {
        throw new Error(
            `Zalo's archived-chat list carried no usable version (${JSON.stringify(v)}), so nothing was sent.`,
        );
    }
    const response = await zaloPost(api, {
        url: `${api.zpwServiceMap.label[0]}/api/archivedchat/update`,
        params: (ctx) => ({
            ids: [{ id: String(threadId), type: type === 1 ? 1 : 0 }],
            version,
            actionType: archived ? 0 : 1,
            imei: ctx.imei,
        }),
    });
    // `needSync`: other changes were made since the version that was sent. Zalo then reads the whole list again.
    const needSync = Boolean(response?.needSync);
    let items = null;
    if (needSync) {
        try {
            const again = await api.getArchivedChatList();
            if (Array.isArray(again?.items)) items = again.items;
        } catch {
            /* the change itself went through; the next read shows the list */
        }
    }
    return {
        threadId: String(threadId),
        type,
        // What the list says after all, when it was read again.
        archived: items ? items.some((i) => String(i?.id) === String(threadId)) : archived,
        previousVersion: version,
        version: response?.version ?? null,
        needSync,
        response,
    };
}

/**
 * Delete this machine's copy of one conversation: its rows, then its downloaded media. Zalo is not contacted.
 *
 * Rows first, in one transaction (forgetThread), then the files they and the conversation's media folder held
 * (./forget-media.js): a crash in between leaves files with no row, never a row pointing at a deleted file, and
 * forgetting the same threadId again sweeps the folder. When the rows could not be removed, no file is touched.
 *
 * @param {string} threadId
 * @param {{ownId?: string}} [opts] - the account (its media roots); default the active account
 * @returns {Promise<{threadId: string, messages: number, files: number, bytes: number,
 *   errors: Array<{what: "media"|"rows", message: string}>}>}
 */
export async function forgetConversation(threadId, { ownId = null } = {}) {
    const id = String(threadId);
    const out = { threadId: id, messages: 0, files: 0, bytes: 0, errors: [] };
    let paths;
    try {
        const rows = forgetThread(id);
        out.messages = rows.messages || 0;
        paths = rows.paths || [];
    } catch (e) {
        out.errors.push({ what: "rows", message: e.message });
        return out;
    }
    try {
        const account = ownId ?? getActive()?.ownId;
        if (!account) throw new Error("no account to find the media folders of");
        const media = removeConversationMedia(String(account), id, { paths });
        out.files = media.files;
        out.bytes = media.bytes;
        if (media.failed) {
            out.errors.push({
                what: "media",
                message: `${media.failed} file(s) could not be deleted (${media.failures[0]?.reason ?? "unknown"})`,
            });
        }
    } catch (e) {
        out.errors.push({ what: "media", message: e.message });
    }
    return out;
}
