/**
 * Friend requests, as the CLI's `friend` commands and the MCP tool `zalo_friend`
 * both read them.
 *
 * Zalo has no "incoming requests" list of its own. Zalo shows them inside
 * the recommendations feed: an item whose `recommType` is 2
 * (`FriendRecommendationsType.ReceivedFriendRequest`) is a request someone
 * sent us, with their message in `recommInfo.message`; type 1 is an ordinary
 * suggestion. `friend recommendations` already labels them `[request]`.
 *
 * Nothing here writes zalo.db: these are reshapers of what the engine's
 * friend calls return, plus the error wording for the writes. Zalo's error
 * code is read from the error's `.code`, never out of its message.
 */
import { errorCodeOf } from "../zalo/errors.js";
import { personNameFields } from "./contact-names.js";
import { avatarOf, friendDetails, requestDetails } from "./people-details.js";

/** The recommendations feed's item type for a request someone sent us. */
export const RECEIVED_FRIEND_REQUEST = 2;

/** The recommendations feed's item type for a person Zalo suggests. */
export const SUGGESTED_FRIEND = 1;

/** Zalo's code for "this account has no open sent friend requests" (`/api/friend/requested/list`). */
export const NO_SENT_REQUESTS = 112;

/** Zalo's code for a request to someone who had already asked this account: Zalo then makes the two friends. */
export const ALREADY_ASKED_US = 222;

/** Zalo's code for "too many friend requests taken back": Zalo says to wait 24 hours. */
export const UNDO_LIMIT_REACHED = 301;

/**
 * The numeric error code in a message such as "... (225)".
 *
 * Kept for the group actions of `zalo_group`, which still fall back to it; the friend paths read `.code` only.
 *
 * @param {unknown} msg
 * @returns {number|null}
 */
export function extractErrorCode(msg) {
    const match = String(msg).match(/\((-?\d+)\)/);
    return match ? Number(match[1]) : null;
}

/**
 * What a failed friend request means, in words that say what to do next.
 *
 * @param {number|string|null|undefined} code - Zalo's error code
 * @param {string} userId
 * @returns {string|undefined} undefined for a code with no specific wording
 */
export function describeFriendAddError(code, userId) {
    const map = {
        225: `Already friends with ${userId}. Use "friend list" to verify.`,
        215: `Either ${userId} has blocked you or you have blocked them: no request can be sent.`,
        [ALREADY_ASKED_US]:
            `${userId} had already sent you a friend request, so Zalo should have made you friends, but that is not ` +
            `confirmed. Check with "friend request-status ${userId}"; if you are not, "friend accept ${userId}".`,
        "-1": `Invalid userId "${userId}". Use "friend find <phone>" to get the correct userId first.`,
        // Names from Zalo's own error table (TOO_MANY_REQUESTS, FULL_FRIEND_REQUESTING, FULL_FRIEND).
        221: "Zalo says too many requests were sent: wait a while before sending more.",
        223: "Zalo says the pending friend-request list is full (223).",
        224: "Zalo says the friend list is full (224).",
        210: "Zalo says this account cannot use this feature now; its support has to be asked (210).",
        216: `Zalo does not know the user ${userId} (216).`,
        // The person's own privacy settings: who may ask them, by where the request comes from.
        231: `${userId} refuses friend requests that come from their phone number (231).`,
        232: `${userId} refuses friend requests that come from their username (232).`,
        233: `${userId} refuses friend requests that come from their QR code (233).`,
        234: `${userId} refuses friend requests that come from their contact card (234).`,
        235: `${userId} refuses friend requests that come from a group (235).`,
        251: `The friend list of ${userId} is full (251).`,
    };
    return map[String(code)];
}

/**
 * The line `friend add` prints when a friend request fails: the specific wording for a known code, else Zalo's code
 * (when the error carries one) and its message.
 *
 * @param {Error|object} err - the error the send threw
 * @param {string} userId
 * @returns {string}
 */
export function friendAddFailure(err, userId) {
    const code = errorCodeOf(err);
    const known = describeFriendAddError(code, userId);
    if (known) return known;
    const why = err?.message ?? String(err);
    return code === null ? `Friend request failed: ${why}` : `Friend request failed (code ${code}): ${why}`;
}

/** Where a friend request can say it comes from, with Zalo's number for each. */
const SEND_SOURCES = Object.freeze({
    chat: 30,
    group: 21,
    card: 32,
    phone: 40,
    phonebook: 41,
    username: 86,
    qr: 47,
    suggestion: 96,
});

/** The words of {@link requestSourceOf}. */
export const SEND_SOURCE_NAMES = Object.freeze(Object.keys(SEND_SOURCES));

/**
 * Zalo's fields for where a friend request comes from. A person can refuse requests by source, so it must be the
 * true one.
 *
 * @param {string|undefined} source - one of {@link SEND_SOURCE_NAMES}; none means the 1-1 chat
 * @param {{userId: string, groupId?: string}} ids - `groupId`: the group the person was met in, for `group`
 * @returns {{src: number, srcParams?: object}|undefined} undefined when neither was given: the default source
 * @throws {Error} for an unknown source, or a group without its id
 */
export function requestSourceOf(source, { userId, groupId }) {
    if (source === undefined && groupId === undefined) return undefined;
    const name = source ?? "group";
    if (!Object.hasOwn(SEND_SOURCES, name))
        throw new Error(`source "${name}" is not one of: ${SEND_SOURCE_NAMES.join(", ")}`);
    const src = SEND_SOURCES[name];
    if (name === "group") {
        if (!groupId) throw new Error("source group needs the group's id");
        return { src, srcParams: { groupid: String(groupId) } };
    }
    if (groupId !== undefined) throw new Error(`a group id goes with source group, not ${name}`);
    return name === "chat" || name === "card" ? { src, srcParams: { uidTo: String(userId) } } : { src };
}

/**
 * Send a friend request. When the person had already asked this account, Zalo answers with an error although it makes
 * the two friends: the status is read again, and only a confirmed friendship counts as done.
 *
 * @param {object} api - a logged-in api
 * @param {string} userId
 * @param {string} message
 * @param {{src: number, srcParams?: object}} [source] - from {@link requestSourceOf}
 * @returns {Promise<{result: unknown, nowFriends: boolean}>}
 * @throws {Error} Zalo's refusal (code in `.code`), 222 included when the friendship is not confirmed
 */
export async function sendRequest(api, userId, message, source) {
    try {
        const result = source
            ? await api.sendFriendRequest(message, userId, source)
            : await api.sendFriendRequest(message, userId);
        return { result, nowFriends: false };
    } catch (e) {
        if (errorCodeOf(e) !== ALREADY_ASKED_US) throw e;
        const status = await api.getFriendRequestStatus(userId).catch(() => null);
        if (!friendStatusFrom(status, userId).is_friend) throw e;
        return { result: null, nowFriends: true };
    }
}

/**
 * What a failed "take back a friend request" means, for the codes that have a meaning of their own.
 *
 * @param {number|string|null|undefined} code - Zalo's error code
 * @param {string} userId
 * @returns {string|undefined} undefined for a code with no specific wording
 */
export function describeFriendUndoError(code, userId) {
    if (Number(code) === UNDO_LIMIT_REACHED) {
        return (
            `Zalo refused to cancel the friend request to ${userId}: too many requests were taken back ` +
            `recently. Try again in 24 hours (code ${UNDO_LIMIT_REACHED}).`
        );
    }
    return undefined;
}

/**
 * The friend requests this account sent and that are still open, keyed by userId; `{}` when there are none.
 *
 * The engine already answers Zalo's "none sent" (112) with `{}`; an error that still carries code 112 reads the
 * same, so "no requests" is never reported as a failure.
 *
 * @param {{getSentFriendRequest: () => Promise<Record<string, object>|null>}} api
 * @returns {Promise<Record<string, object>>}
 */
export async function readSentRequests(api) {
    try {
        const res = await api.getSentFriendRequest();
        return res && typeof res === "object" ? res : {};
    } catch (e) {
        if (errorCodeOf(e) === NO_SENT_REQUESTS) return {};
        throw e;
    }
}

/**
 * An epoch timestamp as ISO text, whether Zalo gave seconds or milliseconds.
 *
 * Which unit a friend-request time carries has not been measured on a live
 * account; anything below 1e11 cannot be a millisecond time of this century,
 * so it is read as seconds.
 *
 * @param {unknown} ts
 * @returns {string|null} null when it is not a usable time
 */
export function toIso(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n < 1e11 ? n * 1000 : n).toISOString();
}

/** `displayName` alias first (the owner's alias, as Zalo shows the person), with `alias` and `zaloName` beside it. */
const names = (uid, u) => personNameFields(uid, u);

/**
 * Requests we sent, from `getSentFriendRequest()` (an object keyed by userId).
 *
 * @param {Record<string, object>|null|undefined} res
 * @param {{details?: boolean}} [opts] - `details` adds the picture, the business mark and the source (people-details.js)
 * @returns {Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null, message: string, requestedAt: string|null}>}
 */
export function sentRequestsFrom(res, { details = false } = {}) {
    return Object.entries(res && typeof res === "object" ? res : {}).map(([userId, r]) => ({
        userId: String(r?.userId ?? userId),
        ...names(r?.userId ?? userId, r),
        message: r?.fReqInfo?.message ?? "",
        requestedAt: toIso(r?.fReqInfo?.time),
        ...(details && requestDetails(r, r?.fReqInfo?.src)),
    }));
}

/** The people in `getFriendRecommendations()`'s feed of one item type. */
function recommended(res, type) {
    const items = Array.isArray(res?.recommItems) ? res.recommItems : [];
    return items.map((i) => i?.dataInfo).filter((d) => d && Number(d.recommType) === type && d.userId);
}

/**
 * Requests sent to us, from `getFriendRecommendations()`: the items of type
 * "received friend request", newest first. Suggestions are left out.
 *
 * @param {{recommItems?: Array<{dataInfo?: object}>}|null|undefined} res
 * @param {{details?: boolean}} [opts] - `details` adds the picture, the business mark and the source (people-details.js)
 * @returns {Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null, message: string, receivedAt: string|null, seen: boolean}>}
 */
export function receivedRequestsFrom(res, { details = false } = {}) {
    return recommended(res, RECEIVED_FRIEND_REQUEST)
        .map((d) => ({
            userId: String(d.userId),
            ...names(d.userId, d),
            message: d.recommInfo?.message ?? "",
            receivedAt: toIso(d.recommTime),
            seen: Boolean(d.isSeenFriendReq),
            // Zalo writes -1 for the time of a request that has run out.
            ...(details && {
                ...requestDetails(d, d.recommInfo?.source),
                expired: Number(d.recommTime) === -1,
            }),
            _t: Number(d.recommTime) || 0,
        }))
        .sort((a, b) => b._t - a._t)
        .map(({ _t, ...rest }) => rest);
}

/**
 * The people Zalo suggests as friends, from `getFriendRecommendations()`, in Zalo's order. Received requests are left
 * out.
 *
 * `details` also gives `recommSrc` and `recommType`, which the `recommend-remove` write takes to drop a suggestion.
 *
 * @param {{recommItems?: Array<{dataInfo?: object}>}|null|undefined} res
 * @param {{details?: boolean, limit?: number}} [opts] - no limit: every suggestion
 * @returns {{total: number, suggestions: Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null}>}}
 */
export function suggestionsFrom(res, { details = false, limit } = {}) {
    const all = recommended(res, SUGGESTED_FRIEND);
    return {
        total: all.length,
        suggestions: (Number(limit) > 0 ? all.slice(0, limit) : all).map((d) => ({
            userId: String(d.userId),
            ...names(d.userId, d),
            ...(details && {
                ...requestDetails(d, d.recommInfo?.source),
                recommSrc: d.recommSrc ?? null,
                recommType: d.recommType,
            }),
        })),
    };
}

/**
 * The relationship with one user, from `getFriendRequestStatus()`.
 * Zalo answers 0 or 1 for each flag; these are booleans.
 *
 * @param {{is_friend?: number, is_requested?: number, is_requesting?: number}|null|undefined} res
 * @param {string} userId
 * @param {{details?: boolean}} [opts] - `details` adds `requestSeen` (they saw the request) and `addFriendPrivacy`,
 *   Zalo's own number for who may ask them, whose values are not known
 * @returns {{userId: string, is_friend: boolean, is_requested: boolean, is_requesting: boolean}}
 */
export function friendStatusFrom(res, userId, { details = false } = {}) {
    return {
        userId: String(userId),
        is_friend: Boolean(res?.is_friend),
        is_requested: Boolean(res?.is_requested),
        is_requesting: Boolean(res?.is_requesting),
        ...(details && {
            requestSeen: res?.isSeenFriendReq === undefined ? null : Boolean(res.isSeenFriendReq),
            addFriendPrivacy: res?.addFriendPrivacy ?? null,
        }),
    };
}

/**
 * The people this account has blocked, from the `blocklist` read.
 *
 * @param {{profiles?: object[]}|null|undefined} data
 * @param {{details?: boolean, limit?: number}} [opts] - `details` adds the picture; no limit: everyone
 * @returns {{total: number, users: Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null}>}}
 */
export function blockedFrom(data, { details = false, limit } = {}) {
    const all = (Array.isArray(data?.profiles) ? data.profiles : []).filter((p) => p?.userId ?? p?.id);
    return {
        total: all.length,
        users: (Number(limit) > 0 ? all.slice(0, limit) : all).map((p) => ({
            userId: String(p.userId ?? p.id),
            ...names(p.userId ?? p.id, p),
            ...(details && { avatar: avatarOf(p) }),
        })),
    };
}

/**
 * Friends, most recently active first, as the CLI lists them.
 *
 * @param {Array<object>|null|undefined} list - `getAllFriends()`
 * @param {number|null} [limit] - the most to return; omitted, null or <= 0 = every friend
 * @param {{details?: boolean}} [opts] - `details` adds the picture, the birthday and the marks (people-details.js)
 * @returns {{total: number, friends: Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null, lastActionTime: number|null}>}}
 */
export function friendsFrom(list, limit, { details = false } = {}) {
    const all = Array.isArray(list) ? list : [];
    const sorted = [...all].sort((a, b) => (b?.lastActionTime || 0) - (a?.lastActionTime || 0));
    return {
        total: all.length,
        friends: (Number(limit) > 0 ? sorted.slice(0, limit) : sorted).map((f) => ({
            userId: String(f.userId),
            ...names(f.userId, f),
            lastActionTime: f.lastActionTime || null,
            ...(details && friendDetails(f)),
        })),
    };
}
