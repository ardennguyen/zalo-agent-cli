/**
 * Pin and unpin a message the way Zalo does.
 *
 * The session has no area method for these, so they are custom calls on its
 * envelope (src/zalo/session-call.js). Each shape is the one the server expects:
 *
 *   group pin    POST {group_board}/api/board/topic/createv2
 *   group unpin  GET  {group_board}/api/board/unpinv2
 *   1-1 pin      GET  {friend_board}/api/friendboard/create
 *   pins' order   POST {group_board}/api/board/pin/update, GET {friend_board}/api/friendboard/reorder
 *   1-1 unpin    GET  {friend_board}/api/friendboard/multi_unpin
 *
 * A pinned message is a board "topic" of type 2 whose `params` name the
 * message. Unpinning takes the topic's id, not the message's, so both unpins
 * start by listing the pinned topics: `/api/board/pin/list` for a group
 * (which also hands back the `boardVersion` unpinv2 needs)
 * and getFriendBoardList for a 1-1 (which returns the `version`
 * create and multi_unpin need). A stale group board version is error 183;
 * Zalo then refetches once and retries, and so does this.
 *
 * Each kind of message carries its own params ({@link pinParams}). A group's note, poll or reminder is pinned by its
 * own board id instead ({@link pinBoardItem}, {@link unpinBoardItem}).
 */
import { customCall, getWithParams, postWithParams } from "../session-call.js";
import { callWrite } from "../writes.js";

/** A pinned message's board topic type. */
export const PINNED_MESSAGE_TOPIC = 2;

/** Zalo's error for a group board version that moved on. */
export const INVALID_BOARD_VERSION = 183;

/** #222222 -- the default `settings.group.topic_colors[0]`. */
const DEFAULT_TOPIC_COLOR = -14540254;

/** The emoji Zalo gives a pinned text message (`:pushpin:`). */
const TEXT_PIN_EMOJI = "📌";

/** Zalo's number and icon for the kinds of message a pin can show. */
const PIN_KINDS = Object.freeze({
    text: { type: 1, emoji: TEXT_PIN_EMOJI },
    voice: { type: 31, emoji: "📎" },
    sticker: { type: 36, emoji: "📎" },
    location: { type: 43, emoji: "📍" },
    contact: { type: 38, emoji: "📎" },
    photo: { type: 32, emoji: "🌄" },
    doodle: { type: 37, emoji: "🌄" },
    link: { type: 38, emoji: "🔗" },
    video: { type: 44, emoji: "🎥" },
    file: { type: 46, emoji: "📎" },
    gif: { type: 49, emoji: "🌄" },
});

/** The layout of a picture shown without a frame: a photo sticker. */
export const NO_BORDER_LAYOUT = 3;

/** The first non-empty value, "" when there is none. */
const orEmpty = (v) => v || "";

/** What a pinned photo that is shown as a sticker carries beside its picture. */
function photoStickerFields(params) {
    let p = params;
    try {
        if (typeof params === "string") p = JSON.parse(params);
    } catch {
        p = null;
    }
    return {
        msgBubbleLayoutType: NO_BORDER_LAYOUT,
        pStickerType: p?.pStickerType ?? 0,
        ...(p && { webpUrl: orEmpty(p.webp?.url), subType: 1 }),
    };
}

/** What a pinned contact card carries. */
const contactFields = ({ href, thumb, title, action }) => ({
    href,
    thumb,
    title,
    linkCaption: title,
    extra: { action, ...(action === "recommened.user" && { dpn: title }) },
});

/** What a pinned link carries beside its address, picture and title: its `params`, some of them opened. */
function linkFields({ href, thumb, title, params }) {
    const text = typeof params === "string" ? params : params ? JSON.stringify(params) : "";
    let p = {};
    try {
        p = JSON.parse(text || "{}") || {};
    } catch {
        /* not JSON: nothing to open */
    }
    return {
        href,
        thumb: orEmpty(thumb),
        title: title || orEmpty(p.mediaTitle),
        linkCaption: orEmpty(title),
        ...(text && {
            redirect_url: orEmpty(p.redirect_url),
            streamUrl: orEmpty(p.streamUrl),
            artist: orEmpty(p.artist),
            stream_icon: orEmpty(p.stream_icon),
            type: orEmpty(p.type),
        }),
        extra: { action: "recommened.link", ...(text && { params: text }) },
    };
}

/**
 * The `params` and icon of a message's pin topic, the fields of each kind in the expected order.
 *
 * @param {object} m
 * @param {string} m.cliMsgId
 * @param {string} m.msgId
 * @param {string} m.senderUid - the sender's numeric uid
 * @param {string} [m.senderName]
 * @param {string} [m.kind] - a key of {@link PIN_KINDS}, text by default
 * @param {string} [m.title] - the text, the caption or the file's name
 * @param {string} [m.thumb] - a picture's address, a link's image
 * @param {boolean} [m.converted] - `thumb` is the JPEG copy of a JPEG XL picture
 * @param {string} [m.href] - a link's address
 * @param {unknown} [m.params] - a file's or a link's own `params`
 * @param {string} [m.action] - which card a contact is
 * @param {object|boolean} [m.sticker] - a sticker's own content; for a photo, that it is shown as a sticker
 * @returns {{params: string, emoji: string}} `params` is the JSON string Zalo expects
 */
export function pinParams({ cliMsgId, msgId, senderUid, senderName, kind = "text", ...m }) {
    const { type, emoji } = PIN_KINDS[kind];
    const picture = { ...(m.converted && { convertible: "jxl" }), thumb: m.thumb };
    const shown = {
        text: () => ({ title: m.title }),
        photo: () => ({ ...picture, title: m.title, ...(m.sticker && { extra: photoStickerFields(m.params) }) }),
        voice: () => ({}),
        sticker: () => ({ extra: m.sticker }),
        location: () => ({ title: m.title }),
        contact: () => contactFields(m),
        doodle: () => ({ ...picture, title: m.title }),
        video: () => ({ thumb: m.thumb, title: m.title }),
        gif: () => ({ thumb: m.thumb }),
        file: () => ({ title: m.title, extra: m.params }),
        link: () => linkFields(m),
    }[kind]();
    const params = JSON.stringify({
        client_msg_id: String(cliMsgId),
        global_msg_id: String(msgId),
        senderUid: String(senderUid),
        senderName: senderName || "",
        ...shown,
        msg_type: type,
    });
    return { params, emoji };
}

/**
 * The `params` of a text message's pin topic ({@link pinParams}).
 *
 * @param {{cliMsgId: string, msgId: string, senderUid: string, senderName?: string, text: string}} m
 * @returns {string}
 */
export const textPinParams = ({ text, ...m }) => pinParams({ ...m, title: text }).params;

/** The topic color the server config asks for, else the captured one. */
function topicColor(ctx) {
    const color = ctx?.settings?.group?.topic_colors?.[0];
    return Number.isFinite(color) ? color : DEFAULT_TOPIC_COLOR;
}

/** A topic's params as an object, whichever form the server sent. */
function topicParams(topic) {
    const p = topic?.params;
    if (p && typeof p === "object") return p;
    try {
        return JSON.parse(p || "{}") || {};
    } catch {
        return {};
    }
}

/**
 * The pinned-message topic that pins `msgId`, from a board listing.
 *
 * @param {Array<object>|undefined} topics
 * @param {string} msgId
 * @returns {object|null}
 */
export function findPinnedTopic(topics, msgId) {
    for (const topic of Array.isArray(topics) ? topics : []) {
        if (Number(topic?.type) !== PINNED_MESSAGE_TOPIC) continue;
        if (String(topicParams(topic).global_msg_id ?? "") === String(msgId)) return topic;
    }
    return null;
}

/**
 * Pin a message.
 *
 * @param {object} api - a logged-in session
 * @param {object} target
 * @param {string} target.threadId
 * @param {boolean} target.isGroup
 * @param {string} target.params - from {@link pinParams}
 * @param {string} [target.emoji] - from {@link pinParams}
 * @returns {Promise<unknown>} the created topic, as Zalo returns it
 */
export async function pinMessage(api, { threadId, isGroup, params, emoji = TEXT_PIN_EMOJI }) {
    if (isGroup) {
        return customCall(api, (ctx, utils) =>
            postWithParams(utils, `${api.zpwServiceMap.group_board[0]}/api/board/topic/createv2`, {
                grid: String(threadId),
                type: PINNED_MESSAGE_TOPIC,
                color: topicColor(ctx),
                emoji,
                startTime: -1,
                duration: -1,
                params,
                repeat: 0,
                src: -1,
                imei: ctx.imei,
                pinAct: 1,
            }),
        );
    }
    const conversationId = String(threadId);
    const board = await api.getFriendBoardList(conversationId);
    return customCall(api, (ctx, utils) =>
        getWithParams(utils, `${api.zpwServiceMap.friend_board[0]}/api/friendboard/create`, {
            conversationId,
            topic: {
                color: topicColor(ctx),
                duration: -1,
                emoji,
                params,
                repeat: 0,
                startTime: -1,
                type: PINNED_MESSAGE_TOPIC,
                src: -1,
                pinAct: 1,
            },
            version: Number(board?.version) || 0,
            lang: ctx.language || "vi",
            imei: ctx.imei,
        }),
    );
}

/** A group's pinned topics and the board version that goes with them. */
function listGroupPins(api, groupId) {
    return customCall(api, (ctx, utils) =>
        getWithParams(utils, `${api.zpwServiceMap.group_board[0]}/api/board/pin/list`, {
            groupId: String(groupId),
            boardVersion: 0,
            imei: ctx.imei,
        }),
    );
}

/** The topics in a group's pin list. */
const groupTopics = (board) => board?.items ?? board?.topics;

/**
 * Unpin the topic `find` picks from a group's pin list.
 *
 * @param {object} api
 * @param {string} groupId
 * @param {(topics: object[]|undefined) => object|null} find
 * @param {number} topicType
 * @param {boolean} [retry] - refetch and retry once on a stale board version
 * @returns {Promise<{topicId?: string, notPinned?: boolean}>}
 */
async function unpinGroupTopic(api, groupId, find, topicType, retry = true) {
    const board = await listGroupPins(api, groupId);
    const topic = find(groupTopics(board));
    if (!topic) return { notPinned: true };
    try {
        await customCall(api, (ctx, utils) =>
            getWithParams(utils, `${api.zpwServiceMap.group_board[0]}/api/board/unpinv2`, {
                grid: String(groupId),
                imei: ctx.imei,
                topic: { topicId: String(topic.id), topicType },
                boardVersion: board?.boardVersion ?? 0,
            }),
        );
    } catch (e) {
        if (retry && Number(e?.code) === INVALID_BOARD_VERSION)
            return unpinGroupTopic(api, groupId, find, topicType, false);
        throw e;
    }
    return { topicId: String(topic.id) };
}

/**
 * Unpin whatever topic pins `msgId` in a 1-1 conversation.
 *
 * @param {object} api
 * @param {string} conversationId - the peer's uid
 * @param {string} msgId
 * @returns {Promise<{topicId?: string, notPinned?: boolean}>}
 */
async function unpinOneToOneMessage(api, conversationId, msgId) {
    const board = await api.getFriendBoardList(conversationId);
    const topic = findPinnedTopic(board?.data, msgId);
    if (!topic) return { notPinned: true };
    await customCall(api, (ctx, utils) =>
        getWithParams(utils, `${api.zpwServiceMap.friend_board[0]}/api/friendboard/multi_unpin`, {
            conversationId,
            topics: [{ topicId: String(topic.id), topicType: PINNED_MESSAGE_TOPIC }],
            version: Number(board?.version) || 0,
            lang: ctx.language || "vi",
            imei: ctx.imei,
        }),
    );
    return { topicId: String(topic.id) };
}

/**
 * Unpin a message.
 *
 * @param {object} api - a logged-in session
 * @param {object} target
 * @param {string} target.threadId
 * @param {boolean} target.isGroup
 * @param {string} target.msgId
 * @returns {Promise<{topicId?: string, notPinned?: boolean}>} `notPinned` when no topic pins it
 */
export async function unpinMessage(api, { threadId, isGroup, msgId }) {
    return isGroup
        ? unpinGroupTopic(api, String(threadId), (t) => findPinnedTopic(t, msgId), PINNED_MESSAGE_TOPIC)
        : unpinOneToOneMessage(api, String(threadId), String(msgId));
}

/** The board items a group can pin by their own id, with Zalo's topic type for each. */
export const PIN_ITEM_KINDS = Object.freeze({ note: 0, poll: 3, reminder: 4 });

/**
 * The topic type of a board item kind.
 *
 * @param {string} kind
 * @returns {number}
 * @throws {Error} for a kind that is not in {@link PIN_ITEM_KINDS}
 */
function itemType(kind) {
    if (!Object.hasOwn(PIN_ITEM_KINDS, kind))
        throw new Error(`kind "${kind}" is not one of: ${Object.keys(PIN_ITEM_KINDS).join(", ")}`);
    return PIN_ITEM_KINDS[kind];
}

/** The kind of a listed pin: a poll is listed by its poll id, and a reminder as a note that has a start time. */
function boardItemType(t) {
    const n = Number(t?.type ?? (t?.poll_id !== undefined ? PIN_ITEM_KINDS.poll : PIN_ITEM_KINDS.note));
    return n === PIN_ITEM_KINDS.note && Number(t?.startTime) > 0 ? PIN_ITEM_KINDS.reminder : n;
}

/**
 * Pin a group's note, poll or reminder.
 *
 * @param {object} api - a logged-in session
 * @param {{groupId: string, itemId: string|number, kind?: string}} item
 * @returns {Promise<unknown>} what Zalo answered
 */
export async function pinBoardItem(api, { groupId, itemId, kind = "note" }) {
    return callWrite(api, "pin", { groupId, topicId: itemId, type: itemType(kind) });
}

/**
 * Unpin a group's note, poll or reminder.
 *
 * @param {object} api - a logged-in session
 * @param {{groupId: string, itemId: string|number, kind?: string}} item
 * @returns {Promise<{topicId?: string, notPinned?: boolean}>} `notPinned` when it is not among the pins
 */
export async function unpinBoardItem(api, { groupId, itemId, kind = "note" }) {
    const type = itemType(kind);
    const find = (topics) => {
        const list = Array.isArray(topics) ? topics : [];
        const hit = list.find((t) => boardItemType(t) === type && String(t?.id ?? t?.poll_id) === String(itemId));
        return hit ? { ...hit, id: hit.id ?? hit.poll_id } : null;
    };
    return unpinGroupTopic(api, String(groupId), find, type);
}

/** A pinned topic as the order names it. A pinned poll is listed by its poll id. */
const orderEntry = (t) => ({
    topicId: String(t?.id ?? t?.topicId ?? t?.poll_id),
    topicType: Number(t?.type ?? t?.topicType ?? PIN_ITEM_KINDS.poll),
});

/**
 * Move one pin to the top of its conversation's pins, as every member sees them: the whole order goes out, the chosen
 * one first.
 *
 * @param {object} api - a logged-in session
 * @param {{threadId: string, isGroup: boolean, msgId?: string, itemId?: string|number, kind?: string}} what - the
 *   pinned message, or a group's note, poll or reminder
 * @param {boolean} [retry] - read the pins again and retry once on a stale board version
 * @returns {Promise<{topicId?: string, notPinned?: boolean, already?: boolean}>} `already`: it was the first one
 */
export async function pinToTop(api, { threadId, isGroup, msgId, itemId, kind = "note" }, retry = true) {
    const id = String(threadId);
    const board = isGroup ? await listGroupPins(api, id) : await api.getFriendBoardList(id);
    const listed = isGroup ? groupTopics(board) : board?.data;
    const topics = Array.isArray(listed) ? listed : [];
    const chosen = msgId
        ? findPinnedTopic(topics, msgId)
        : topics.find((t) => boardItemType(t) === itemType(kind) && orderEntry(t).topicId === String(itemId));
    if (!chosen) return { notPinned: true };
    const { topicId } = orderEntry(chosen);
    if (topics[0] === chosen) return { topicId, already: true };
    const order = [chosen, ...topics.filter((t) => t !== chosen)].map(orderEntry);
    try {
        await customCall(api, (ctx, utils) =>
            isGroup
                ? postWithParams(utils, `${api.zpwServiceMap.group_board[0]}/api/board/pin/update`, {
                      groupId: id,
                      topics: order,
                      boardVersion: board?.boardVersion ?? 0,
                  })
                : getWithParams(utils, `${api.zpwServiceMap.friend_board[0]}/api/friendboard/reorder`, {
                      conversationId: id,
                      topics: order,
                      version: Number(board?.version) || 0,
                      lang: ctx.language || "vi",
                      imei: ctx.imei,
                  }),
        );
    } catch (e) {
        if (retry && Number(e?.code) === INVALID_BOARD_VERSION)
            return pinToTop(api, { threadId, isGroup, msgId, itemId, kind }, false);
        throw e;
    }
    return { topicId };
}

/**
 * What is pinned in a conversation, `params` opened.
 *
 * @param {object} api - a logged-in session
 * @param {{threadId: string, isGroup: boolean}} target
 * @returns {Promise<object[]>} the pinned topics, in Zalo's order
 */
export async function listPins(api, { threadId, isGroup }) {
    const topics = isGroup
        ? groupTopics(await listGroupPins(api, threadId))
        : (await api.getFriendBoardList(String(threadId)))?.data;
    return (Array.isArray(topics) ? topics : []).map((t) => ({ ...t, params: topicParams(t) }));
}
