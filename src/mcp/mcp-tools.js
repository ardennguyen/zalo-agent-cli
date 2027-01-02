/**
 * MCP tool registrations for Zalo message access, sending, user lookup, and group productivity.
 * Registers 36 tools: zalo_get_messages, zalo_get_history, zalo_send_message, zalo_list_threads,
 * zalo_search_threads, zalo_mark_read, zalo_view_media, zalo_react, zalo_undo, zalo_get_group_members,
 * zalo_list_conversations, zalo_coverage, zalo_sync, zalo_sync_status, zalo_search_messages,
 * zalo_lookup_user, zalo_forward_message, zalo_delete_message, zalo_reminder, zalo_note, zalo_poll,
 * zalo_wait_for_message, zalo_label, zalo_friend, zalo_group, zalo_read, zalo_write, and the action tools
 * zalo_conversation, zalo_profile, zalo_auto_reply, zalo_quick_message, zalo_catalog, zalo_bank, zalo_cloud,
 * zalo_sticker and zalo_link (their action tables are src/mcp/actions-*.js, run by src/mcp/action-tool.js), and
 * zalo_official, which runs the official-API commands (src/mcp/official-tool.js).
 * Every CLI command has an action here, or a reason it has none; tests/unit/mcp-cli-parity.test.js holds the map.
 *
 * A tool that mirrors a CLI command calls the same code the command does (src/core/cached-message.js,
 * forward.js, pin.js, group-members.js, recent-conversations.js, src/utils/my-documents.js, urgency.js),
 * so the two cannot drift apart.
 */

import { existsSync, unlinkSync } from "node:fs";
import { withUserIdHint } from "../core/user-id-hint.js";
import { resolve } from "node:path";
import { z } from "zod";
import { officialMeta, officialTool } from "./official-tool.js";
import { allowedOfficialLogins } from "./official-logins.js";
import { openFile } from "../utils/open-file.js";
import {
    getMessages,
    getMessagesInRange,
    getAllMessagesInRange,
    getMessageById,
    getThreadsOfMessages,
    getBoardThreadsOf,
    getMessageForAction,
    getDisplayName,
    getStoredName,
    setContactName,
    getThreadType,
    getThreadNames,
    getThreadNamesOf,
    getBotThreads,
    getConvState,
    getReadStates,
    readTogether,
} from "../core/db.js";
import { loopWorkMiddleware } from "../core/loop-work.js";
import { readInSlices } from "../core/read-slices.js";
import { isGifAddress } from "../core/gifs.js";
import { searchPage } from "../core/search.js";
import { awaitSearchIndex } from "../core/search-index.js";
import { parsePeriod } from "../utils/date-range.js";
import { hasCloudKey } from "../core/cloud-key-store.js";
import { lookupCloudBackup, messageZKey } from "../core/sync-v2/zcloud.js";
import {
    downloadSyncedMedia,
    mediaFileLost,
    DOWNLOADABLE_KINDS,
    fetchJpegTwin,
    fetchThumb,
    messageAttachment,
} from "../core/sync-v2/media.js";
import { scopeOfDir } from "../core/keystore/keyring.js";
import { getAccountDir } from "../core/credentials.js";
import {
    chooseDelivery,
    decryptToTempfile,
    deliverCachedMedia,
    inlineContent,
    mediaInfo,
    removeMediaTemp,
} from "../core/media-deliver.js";
import { bestCopyOf, isHdCopy } from "../core/photo-copies.js";
import { ensureMediaServed } from "../core/media-route.js";
import { SNIFF_HEAD_BYTES, sniffMediaType } from "../core/media-type.js";
import { describeZaloError } from "../core/sync-v2/board.js";
import { MAX_TAPS_PER_REQUEST } from "../zalo/api/actions.js";
import { boardPage, groupReminderPage } from "../zalo/api/boards.js";
import { allAliases, allBoardItems, allReminders } from "../core/list-all.js";
import {
    AROUND_LIMIT,
    cachedAround,
    fetchAndCacheHistory,
    fetchNewer,
    fetchOlder,
    hasStore,
    mayHaveOlder,
} from "../core/history-fetch.js";
import { holeAbove, holeBelow, passedHoles } from "../core/history-holes.js";
import { GALLERIES, galleryPage } from "../core/gallery.js";
import {
    cachedCliMsgId,
    cachedMessageById,
    reactionCliMsgId,
    recallCliMsgId,
    quotedReply,
    cachedReplyTo,
    resolveReplyTo,
} from "../core/cached-message.js";
import {
    canStar,
    addDetails,
    messageDetails,
    messageExtras,
    stickerOfRow,
    withDetails,
    withReactions,
} from "../core/message-extras.js";
import { mediaCleanedOf } from "../core/media-cleanup.js";
import { withReceipts } from "../core/message-receipts.js";
import { findSticker, fullSticker } from "../core/stickers.js";
import { classifyLiveMessage } from "../zalo/transfer-sync/message-types.js";
import { forwardAlbum, forwardCached } from "../core/forward.js";
import { undoPayload } from "../zalo/custom/group-visibility.js";
import { pinOfRow } from "../core/message-pin.js";
import { CLIENT_ID_SHAPE, sendKey, sendOnce } from "../core/send-once.js";
import { CONVERSATION_HELD } from "../core/conversation-holds.js";
import { assertRecall, assertWithin, sessionSettings } from "../core/account-limits.js";
import { addPollOptions, createPoll, newPollError, pollVoters } from "../core/polls.js";
import {
    PIN_ITEM_KINDS,
    listPins,
    pinBoardItem,
    pinMessage,
    unpinBoardItem,
    unpinMessage,
    pinToTop,
} from "../zalo/custom/pin.js";
import { coverageReport, syncReasons } from "../core/coverage.js";
import { voiceRequestFailure } from "../core/voice-text.js";
import { cloudPlaceOf } from "../core/cloud-place.js";
import { groupMemberUids, fetchMemberNames, memberRole, MEMBER_BATCH } from "../core/group-members.js";
import { getGroupInfoWatched, recordOwnExit, goneFields, goneGroupMap, sendRefusal } from "../core/group-exit.js";
import { departureMessage, planLeave, runLeave } from "../core/group-departure.js";
import { FOCUS_LISTS, focusPage } from "../core/focus-lists.js";
import { takeFrozenRead } from "../core/group-picture.js";
import { askGroupFaces, readGroupAgain } from "../core/member-lookup.js";
import { groupFace, profileExtraOrError } from "../core/mutual-groups.js";
import { recentConversations } from "../core/recent-conversations.js";
import { chatEventOf } from "../core/chat-events.js";
import { storedBlockSharing } from "../core/block-sharing.js";
import { accountKindFields } from "../core/account-kind.js";
import { pictureOf } from "../core/pictures.js";
import { profileFields } from "../core/people-details.js";
import { emojiStatusFields, refreshEmojiStatuses } from "../core/emoji-status.js";
import { star, starredPage, unstar } from "../core/stars.js";
import { strangerWarning } from "../core/stranger-rank.js";
import { conversationFields, removalOf } from "../core/conversation-list.js";
import { conversationStateReader, rereadConversationState, STATE_FIELDS } from "../core/conversation-state.js";
import { callReadAll, describeReads, READ_NAMES, ReadUsageError } from "../zalo/reads.js";
import "../core/local-reads.js";
import { TranslateError } from "../core/translate.js";
import { REPEAT_MODES, WEEKDAYS, repeatFields, repeatOf } from "../zalo/repeat-rule.js";
import { ENUMS, buildWrite, callWrite, describeWrites, WRITE_NAMES, WRITES } from "../zalo/writes.js";
import { describeReadState, readOnZalo } from "../core/read-state.js";
import { expandMentions, shiftStyles, ALL_MENTION_UID } from "../zalo/format/mentions.js";
import { resolveSelfThread } from "../utils/my-documents.js";
import { buildQuote, resolveQuoteSender } from "../utils/quote.js";
import { urgencyLevel } from "../zalo/format/urgency.js";
import { splitMessage, sendParts, withNumbers } from "../zalo/format/split-message.js";
import { checkRanges, numberingRestarts } from "../zalo/format/ranges.js";
import { findNonMembers } from "../core/known-ids.js";
import { hasLiteralNewline, LITERAL_NEWLINE_WARNING } from "../utils/literal-newline.js";
import { markdownToZalo, resolveSendFormat } from "../zalo/format/markdown.js";
import { MAX_SETTLE_MS, batchParams, cursorPast, waitResult } from "./wait-result.js";
import { SYNC_STAGES } from "./sync-jobs.js";
import {
    describeFriendAddError,
    requestSourceOf,
    sendRequest,
    describeFriendUndoError,
    extractErrorCode,
    friendStatusFrom,
    friendsFrom,
    readSentRequests,
    receivedRequestsFrom,
    sentRequestsFrom,
    suggestionsFrom,
} from "../core/friend-requests.js";
import { sameIdsMiddleware } from "../core/same-ids.js";
import { ZaloApiError, errorCodeOf, isRefusal, neverSent } from "../zalo/errors.js";
import { PHONE_SEARCH_LIMIT_CODES } from "../zalo/api/people.js";
import { photoLimit } from "../zalo/photo-limit.js";
import { watchClientIds } from "../zalo/send-watch.js";
import { watchUploads } from "../zalo/upload-watch.js";
import {
    NOT_A_MEMBER_CODES,
    REMOVE_NOT_IN_GROUP,
    createdGroupFrom,
    groupInfoFrom,
    memberChangeFrom,
} from "../core/group-admin.js";
import { NO_WORK_MESSAGE, NO_WORK_POWER, modeUnderPowers, powersInEffect } from "../core/agent-powers.js";
import { gateMcp, removedLabels } from "../core/confirm-guard.js";
import {
    createLabel,
    deleteLabel,
    keepUnseen,
    labelsUnseen,
    renameLabel,
    setLabelConversations,
} from "../core/label-edit.js";
import { getSecurePage } from "../core/secure-page.js";
import { hiddenChatsFor, hiddenEventView, withoutHidden } from "../core/hidden-chats.js";
import { FOR_MSG_ID_INPUT, INBOX_META, inboxHandler, noteWork } from "./inbox-tool.js";
import { asPart, asTypedByOwner, ownMessageOrigin } from "./self-messages.js";
import { botSendRefusal, botThreadsMiddleware } from "./bot-threads.js";
import { isBotId } from "../core/zbot/ingest.js";
import { accountBotMe, accountBots } from "../core/zbot/account-bots.js";
import { createBotClient } from "../core/zbot/api.js";
import { groupsByMember, matchThreads } from "./thread-name-cache.js";
import { BotSendError, splitBotMessage } from "../core/zbot/channel.js";
import {
    annotateSentBy,
    createAgentPresence,
    createSentByStore,
    callerMark,
    mustMark,
    prefixMark,
    resolveCaller,
    resolveRouting,
} from "./agents.js";
import { MARKED_TOOLS, markToolArgs } from "./ai-mark.js";
import { AI_MARK } from "../core/routing-policy.js";

/** The conversation ids a raw read names (moved to src/core/hidden-chats.js; `read run` uses it too). */
export { readThreadIds } from "../core/hidden-chats.js";
import {
    resolveHiddenChats,
    resolveMediaDelivery,
    resolvePreapproveVoiceToText,
    resolveReadMarks,
} from "../core/deploy-policy.js";
import { resolveCurrentUserNames } from "../core/current-user-names.js";
import { askNames, storedUserName, withStoredSenderNames } from "../core/stored-names.js";
import { parkedFile } from "../core/name-refresh.js";
import {
    aliasFor,
    aliasSnapshot,
    contactNameFor,
    contactNameOf,
    noteAliasSet,
    noteProfiles,
    personNameFields,
    pickName,
    preferredNameFor,
    senderNameFields,
} from "../core/contact-names.js";
import { actionTool, confirmInput, dryRunInput, ticketInput } from "./action-tool.js";
import { leaseMiddleware, presenceMiddleware } from "./tool-presence.js";
import { createToolLayer } from "./tool-layer.js";
import { callLookupMiddleware, callLookups } from "./call-lookup.js";
import { structuredResultMiddleware, toolMetaMiddleware } from "./tool-meta.js";
import { wantsTask } from "./server-extensions.js";
import { allowUnknownInput, knownIdsMiddleware } from "./known-id-guard.js";
import {
    CONVERSATION_LISTS,
    LIST_TOOLS,
    UNCHECKED_TOOLS,
    accessRefusal,
    isWorkOnly,
    routedConversationList,
    routedLabels,
    toolNeed,
} from "./routed-threads.js";
import {
    hiddenChatsMiddleware,
    keepHiddenSearches,
    labelsLeftOut,
    listedReminderThreads,
    noteLabelsLeftOut,
    noteReminders,
    ownConversationMiddleware,
} from "./own-conversation.js";
import { fileItemSchema, fileResolver, fileSourceSchema } from "./file-input.js";
import { FILE_META, fileTool } from "./file-tool.js";
import { generateQrTransferImage, qrTransferCaption } from "../utils/bank-helpers.js";
import { bankName, resolveBank } from "../core/bank-directory.js";
import { CONVERSATION_ACTIONS, CONVERSATION_META } from "./actions-conversation.js";
import { PROFILE_ACTIONS, PROFILE_META } from "./actions-profile.js";
import {
    AUTO_REPLY_ACTIONS,
    AUTO_REPLY_META,
    BANK_ACTIONS,
    BANK_META,
    CATALOG_ACTIONS,
    CATALOG_META,
    QUICK_MESSAGE_ACTIONS,
    QUICK_MESSAGE_META,
} from "./actions-business.js";
import { CLOUD_ACTIONS, CLOUD_META, LINK_ACTIONS, LINK_META, STICKER_ACTIONS, STICKER_META } from "./actions-media.js";
import {
    FRIEND_EXTRA_ACTIONS,
    FRIEND_EXTRA_INPUTS,
    GROUP_EXTRA_ACTIONS,
    OWNERS_READS,
    PERSONS_ONLY,
    GROUP_EXTRA_INPUTS,
} from "./actions-social.js";

/** The fields of `o` that were given. */
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/**
 * Parse a reminder time value (epoch-ms number, "YYYY-MM-DD HH:mm", or ISO string) into epoch ms.
 *
 * @param {number|string} val
 * @returns {number|null}
 */
function parseReminderTime(val) {
    if (typeof val === "number") return Number.isFinite(val) && val > 0 ? Math.trunc(val) : null;
    const str = String(val ?? "").trim();
    if (/^\d+$/.test(str)) {
        const n = Number(str);
        return Number.isFinite(n) && n > 0 ? n : null;
    }
    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (match) {
        const [, y, mo, d, h, mi] = match;
        return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)).getTime();
    }
    const ts = Date.parse(str);
    return Number.isNaN(ts) ? null : ts;
}

/**
 * Resolve a thread's type the way the CLI does.
 *
 * The CLI rewrites a defaulted `--type` to 1 when the cache knows the id is a
 * group (`applyCachedThreadType`, wired in src/index.js). The MCP tools had no
 * equivalent: `threadType` carried a zod `.default(0)`, which is
 * indistinguishable from the caller explicitly choosing DM, so a group send
 * through MCP went out as type 0. It reports success, but the self-echo comes
 * back on cmd 501 instead of 521, the listener re-types the conversation, and
 * mentions are dropped silently. The MCP server IS the db writer, so the
 * agent's own mistake corrupts the cache that quoting and history then read.
 *
 * Omitted means "work it out"; an explicit 0 or 1 is always obeyed.
 *
 * @param {string} threadId
 * @param {"dm"|"group"} [explicit] - the caller's threadType, if they gave one
 * @returns {number} THREAD_USER or THREAD_GROUP
 */
function resolveThreadType(threadId, explicit) {
    if (explicit === "group") return THREAD_GROUP;
    if (explicit === "dm") return THREAD_USER;
    try {
        return getThreadType(String(threadId)) === "group" ? THREAD_GROUP : THREAD_USER;
    } catch {
        // No cache yet: fall back to the old assumption rather than failing.
        return THREAD_USER;
    }
}

/** A group's conversation id in a label: `g` and the group id. */
const LABEL_GROUP_ID = /^g\d+$/;

/**
 * A thread as a conversation label names it: `g<groupId>` for a group, the bare id for a user (Zalo's
 * conversation ids). An id already given as `g<digits>` is kept.
 *
 * @param {string} threadId
 * @param {"dm"|"group"} [explicit] - the caller's threadType, if they gave one
 * @returns {string}
 */
function labelConversationId(threadId, explicit) {
    const id = String(threadId);
    if (LABEL_GROUP_ID.test(id)) return id;
    return resolveThreadType(id, explicit) === THREAD_GROUP ? `g${id}` : id;
}

/** Thread type constants matching the engine's THREAD_TYPE (src/zalo/enums.js) */
const THREAD_USER = 0;

/** Thread type for groups — the only kind Zalo delivers mentions in. */
const THREAD_GROUP = 1;

/** What a reply calls a thread type: the same words an input takes. */
const threadTypeName = (type) => (Number(type) === THREAD_GROUP ? "group" : "dm");

/** The kinds of content zalo_send_message sends besides text; one per call. */
const SEND_MODES = [
    "filePath/files",
    "link",
    "cardUserId",
    "sticker",
    "stickerId",
    "gif",
    "voiceUrl",
    "voice",
    "video",
    "bankCard",
    "qrTransfer",
];

/** The kinds of content `text` goes with, and a text alone. */
const CAPTIONED = [undefined, "filePath/files", "files", "video", "link", "qrTransfer"];

/** The most Zalo takes as one photo's own caption in an album. */
const PHOTO_CAPTION_BYTES = 2000;

/** The files Zalo shows as a photo, whose caption is the photo's own (src/zalo/api/upload.js). */
const PHOTO_FILE = /\.(jpe?g|png|webp)$/i;

/**
 * Whether a call has a text that can carry a reply or an urgency: a text message, or the caption of files, which then
 * goes out as a text of its own before them.
 *
 * @param {object} val - the call's input
 * @returns {boolean}
 */
const quotable = (val) => Boolean(val.text) && ["files", undefined].includes(sendModes(val)[0]);

/** Why {@link quotable} refuses, after the input's name. */
const TEXT_ONLY =
    "goes with a text: a message, or the `text` of files (sent before them). Send the reply or the urgent text first, then this content";

/** The audio files `voice` sends as a voice message (Zalo's own voice notes are AAC). */
const VOICE_EXTS = new Set(["aac", "m4a"]);

/**
 * A voice file's extension, lowercase, from its name (a path's last part, an upload's or download's own name).
 *
 * @param {{name?: string, path?: string}} file
 * @returns {string}
 */
const voiceExtOf = (file) => {
    const name = String(file?.name || file?.path || "");
    return name.includes(".") ? name.split(".").pop().toLowerCase() : "";
};

/**
 * Which of SEND_MODES a zalo_send_message call gives, by its input names.
 *
 * @param {object} val - the call's input
 * @returns {string[]}
 */
function sendModes(val) {
    const hasFile = Boolean(val.filePath || (Array.isArray(val.files) && val.files.length > 0));
    return [
        hasFile && "files",
        val.link && "link",
        val.cardUserId && "cardUserId",
        val.sticker && "sticker",
        val.stickerId && "stickerId",
        val.gif && "gif",
        val.voiceUrl && "voiceUrl",
        val.voice && "voice",
        val.video && "video",
        val.bankCard && "bankCard",
        val.qrTransfer && "qrTransfer",
    ].filter(Boolean);
}

/** When a cached message of a conversation was sent (epoch ms), or null. */
function cachedSentAt(threadId, msgId) {
    try {
        const row = getMessageForAction(msgId);
        return row && String(row.threadId) === String(threadId) ? Number(row.timestamp) || null : null;
    } catch {
        return null; // no db open in this process
    }
}

/**
 * The phone number to put on a contact card, as Zalo shows it to this account.
 *
 * @param {object} api
 * @param {string} userId
 * @returns {Promise<string>}
 * @throws {Error} starting with CARD_NO_PHONE when this account does not see the number
 */
async function cardPhoneOf(api, userId) {
    const own = String(userId) === ownIdOf(api);
    const info = own ? await api.fetchAccountInfo() : await api.getUserInfo(userId);
    const profile = own ? (info?.profile ?? info) : (info?.changed_profiles ?? info?.unchanged_profiles)?.[userId];
    const phone = String(profile?.phoneNumber ?? "").trim();
    if (!phone) {
        throw new Error(
            "CARD_NO_PHONE: Zalo does not show this person's phone number to this account. Nothing was sent; " +
                "leave out `cardPhone` to send the card without it.",
        );
    }
    return phone;
}

/** How a refusal tells an agent to supply a message's cliMsgId itself. */
const CLI_MSG_ID_HINT = "the `cliMsgId` parameter (zalo_send_message returns it for a message you sent)";

/**
 * A user's display name, read from the local cache only.
 *
 * Names a `@[uid]` mention token in `zalo_send_message`, and a member in
 * `zalo_get_group_members` before that tool asks Zalo for the rest.
 *
 * **For mentions this deliberately does not do what the CLI does.** `msg
 * send` falls back to a batched `getGroupMembersInfo` call for uids the cache
 * cannot name (`fetchMentionNames` in `src/commands/msg.js`); the MCP send
 * does not, and stays purely local:
 *
 * - The CLI's fallback exists for a human typing a uid for someone who has
 *   never posted in the group. An agent mostly learns uids from
 *   `zalo_get_messages` / `zalo_get_history`, whose rows carry `senderName`
 *   alongside `senderId`, so the cache can already name them. The exception
 *   is `zalo_get_group_members`, which hands out every member's uid and asks
 *   Zalo for the names the cache lacks — but writes none of them back (zalo.db
 *   has exactly three writers, AGENTS.md §13), so such a member is still
 *   tagged here under the bare uid.
 * - `mcp start` opens the db before it serves a request and exits if it
 *   cannot, so unlike the CLI the cache is never merely absent here.
 * - A network lookup in the hot path of every send would add an unofficial-API
 *   round trip, its latency, and its failure modes to a tool agents call in
 *   loops. The unofficial API is what gets accounts banned.
 *
 * The cost of staying local is a bare uid as the visible label when the cache
 * has no name. The mention still tags the right person — `uid` is what Zalo
 * notifies on — and `zalo_send_message` reports the fallback back to the
 * caller as `unresolvedMentions` rather than hiding it.
 *
 * Never throws: a cache miss must not fail a send.
 *
 * @param {string} uid
 * @returns {string|null}
 */
/**
 * Record the name this account shows for a user (the nickname just set, or the profile name after a nickname was
 * removed) in `contacts`, where `getDisplayName` reads first. Best effort, like cachedDisplayName: the MCP tests run
 * without a db, and a name that fails to persist only costs the next lookup.
 * @param {string} uid
 * @param {string} name
 */
function rememberContactName(uid, name) {
    try {
        setContactName(uid, name);
    } catch {
        /* no db open in this process */
    }
}

/**
 * The name fields of a user a phone or username lookup found, as this account shows them: alias, then the contact
 * name, then the Zalo name. A phone or username answer may carry only the person's own names, so the account's own
 * profile read for that id (one paced `getUserInfo`, which fills the contact book) supplies the contact name. A failed
 * read leaves what the lookup answer and the book already say.
 * @param {object} api
 * @param {string|null} uid - the id this account sees the person as
 * @param {object|null} user - the lookup answer
 * @returns {Promise<{displayName: string|null, alias: string|null, zaloName: string|null}>}
 */
async function foundUserNames(api, uid, user) {
    if (!uid) return personNameFields(null, user);
    try {
        await resolveCurrentUserNames(api, [String(uid)], { aliases: aliasSnapshot() ?? undefined });
    } catch {
        /* the lookup answer and the stored book still name the person */
    }
    const own = personNameFields(uid, user);
    if (own.alias || contactNameOf(user)) return own;
    const contact = contactNameFor(uid);
    return contact ? { ...own, displayName: contact } : own;
}

function cachedDisplayName(uid) {
    try {
        return getDisplayName(uid);
    } catch {
        return aliasFor(uid); // no db in this process: the owner's alias, when the daemon holds one
    }
}

/**
 * The name the cache holds for a user without the owner's alias (`db.getStoredName`), or null.
 * @param {string} uid
 * @returns {string|null}
 */
function cachedStoredName(uid) {
    try {
        return getStoredName(uid);
    } catch {
        return null; // no db in this process
    }
}

/**
 * This account's own uid, or "" when the session cannot say.
 *
 * @param {object} api - session object
 * @returns {string}
 */
function ownIdOf(api) {
    try {
        const id = api.getOwnId?.();
        return id === undefined || id === null ? "" : String(id);
    } catch {
        return "";
    }
}

/**
 * Each conversation's read state on Zalo -- the account's own reading, on any
 * device -- for the tools that list conversations. Empty when the cache
 * cannot answer, so a listing never fails for want of it.
 *
 * @param {object} api - session object
 * @param {string[]} threadIds
 * @returns {Map<string, object>} threadId -> an entry of db.js getReadStates
 */
function readStatesOf(api, threadIds) {
    try {
        return getReadStates(threadIds, ownIdOf(api));
    } catch {
        return new Map();
    }
}

/**
 * Resolve a `threadId` that names the self-chat to My Documents, as every
 * `msg` subcommand does.
 *
 * `me`, or this account's own uid, means My Documents: a 1-1 conversation of
 * its own whose id is the session's `loginInfo.send2me_id`, never the own uid
 * (src/utils/my-documents.js, the same function `msg send me` calls). An
 * explicit `threadType: "group"` is refused, as `msg send me -t 1` is.
 *
 * @param {object} api - session object
 * @param {string} threadId - as the caller gave it
 * @param {"dm"|"group"} [threadTypeIn] - the caller's threadType, if they gave one
 * @returns {null|{threadId: string, notice: string}|{error: string}} null when it is not a self reference
 */
function selfThread(api, threadId, threadTypeIn) {
    let ownId = null;
    try {
        ownId = api.getOwnId?.() ?? null;
    } catch {
        /* no session context: only the `me` alias can match, and it says why it cannot resolve */
    }
    return resolveSelfThread(threadId, {
        ownId: ownId === null ? null : String(ownId),
        send2meId: () => api.getContext().loginInfo?.send2me_id,
        groupRequested: threadTypeIn === "group",
    });
}

/**
 * The conversation a send or a message action names, and its type.
 *
 * My Documents (see {@link selfThread}) is always a 1-1; anything else is
 * typed by {@link resolveThreadType}: the caller's explicit threadType, else
 * the cache's.
 *
 * @param {object} api - session object
 * @param {string} threadIdIn - as the caller gave it
 * @param {"dm"|"group"} [threadTypeIn] - the caller's threadType, if they gave one
 * @returns {{threadId: string, threadType: number, notice?: string}|{error: string}} `notice` only for My Documents
 */
function actionThread(api, threadIdIn, threadTypeIn) {
    const self = selfThread(api, threadIdIn, threadTypeIn);
    if (self?.error) return { error: self.error };
    if (self) return { threadId: self.threadId, threadType: THREAD_USER, notice: self.notice };
    return { threadId: threadIdIn, threadType: resolveThreadType(threadIdIn, threadTypeIn) };
}

/**
 * Wrap a result object into MCP tool content format.
 * @param {object} result
 * @returns {{ content: Array }}
 */
function ok(result) {
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

/**
 * Wrap an error message into MCP tool error content format.
 * @param {string} message
 * @returns {{ content: Array, isError: true }}
 */
function err(message) {
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** The arguments of a send that do not make another message of it: where, for whom, and how it is asked for. */
const NOT_CONTENT = [
    "threadId",
    "threadType",
    "clientId",
    "forMsgId",
    "callId",
    "consumer",
    "allowUnknown",
    "typedByOwner",
];

const TYPED_BY_OWNER_REFUSED =
    "NOT_A_PERSONS_CREDENTIAL: `typedByOwner` is for a chat client in which the account's owner types: its credential is " +
    "listed in `routing.unmarkedCredentials`, bound to no agent, and its message answers none (no `forMsgId`). Nothing " +
    "was sent.";

/** zalo_group's actions that only a person takes (PERSONS_ONLY, ./actions-social.js), asked for by anything else. */
const ONLY_A_PERSON =
    "ONLY_THE_OWNER: making a community of a group cannot be undone, and the verification message goes to the account's " +
    "owner, so no agent or app does either, with `confirm` or without. Tell the owner: they do it themselves in the chat " +
    "client they use with this server, or in Zalo. Nothing was sent.";

const ONLY_FOR_THE_OWNER =
    "ONLY_THE_OWNER: whether this account is verified, and how many communities it owns, is told to its owner only, not " +
    "to the sender of the message you are answering. Nothing was read.";

/** What a send is, for telling a repeat from another message under the same id (src/core/send-once.js). */
const contentOfSend = (args) =>
    Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== undefined && !NOT_CONTENT.includes(k)));

/** How a send tool's replies are read and made, for a send with its caller's id (src/core/send-once.js). */
const SEND_REPLIES = {
    read: (r) => {
        const text = r?.content?.[0]?.text ?? "";
        if (r?.isError)
            return { ok: false, body: null, error: text.replace(/^Error: /, ""), data: r.structuredContent ?? null };
        try {
            return { ok: true, body: JSON.parse(text), error: null };
        } catch {
            return { ok: true, body: { success: true }, error: null };
        }
    },
    repeat: ok,
    refuse: (message, data = null) => ({ ...err(message), ...(data && { structuredContent: data }) }),
};

/** The ids Zalo answered one send with, as a reply lists them (`parts`). */
const idsOfAnswer = (r) => ({
    msgId: (r?.msgId ?? null) === null ? null : String(r.msgId),
    ...((r?.cliMsgId ?? null) !== null && { cliMsgId: String(r.cliMsgId) }),
});

/**
 * The ids a send tool's reply names (its `msgId`, `cliMsgId`, each part's and each sent file's), and its `threadId`.
 *
 * @param {object} result - an MCP tool result
 * @returns {{ids: string[], threadId: string|null}}
 */
function idsOfResult(result) {
    const ids = [];
    let threadId = null;
    for (const c of result?.content ?? []) {
        if (c?.type !== "text" || typeof c.text !== "string" || !c.text.startsWith("{")) continue;
        let body;
        try {
            body = JSON.parse(c.text);
        } catch {
            continue;
        }
        if (body?.threadId) threadId = String(body.threadId);
        for (const m of [body, ...(Array.isArray(body?.parts) ? body.parts : []), ...(body?.sent ?? [])])
            for (const v of [m?.msgId, m?.cliMsgId]) if (v !== undefined && v !== null && v !== "") ids.push(String(v));
    }
    return { ids, threadId };
}

/**
 * A tool reply with each of its message lists (`messages`, `results`, `conversations`, `threads`) passed through `fn`;
 * `message` (zalo_wait_for_message's first) follows `messages`. Errors and non-JSON replies come back as they were.
 *
 * @param {object} result
 * @param {(list: object[]) => object[]} fn
 * @returns {object}
 */
function mapResultLists(result, fn) {
    // An input_required or task result (2026-07-28) carries no content: nothing to filter.
    if (!result || result.isError || result.resultType || !Array.isArray(result.content)) return result;
    const content = (result.content ?? []).map((c) => {
        if (c?.type !== "text" || typeof c.text !== "string" || !c.text.startsWith("{")) return c;
        let body;
        try {
            body = JSON.parse(c.text);
        } catch {
            return c;
        }
        for (const k of ["messages", "results", "conversations", "threads"])
            if (Array.isArray(body[k])) body[k] = readTogether(() => fn(body[k]));
        if ("message" in body && Array.isArray(body.messages)) {
            body.message = body.messages[0] ?? null;
            if (typeof body.count === "number") body.count = body.messages.length;
        }
        return { ...c, text: JSON.stringify(body) };
    });
    return { ...result, content };
}

/**
 * A tool reply with its JSON body passed through `fn`. Errors and non-JSON replies come back as they were.
 *
 * @param {object} result
 * @param {(body: object) => object} fn
 * @returns {object}
 */
function mapResultBody(result, fn) {
    if (!result || result.isError || result.resultType || !Array.isArray(result.content)) return result;
    const content = (result.content ?? []).map((c) => {
        if (c?.type !== "text" || typeof c.text !== "string" || !c.text.startsWith("{")) return c;
        try {
            return { ...c, text: JSON.stringify(fn(JSON.parse(c.text))) };
        } catch {
            return c;
        }
    });
    return { ...result, content };
}

/**
 * What came of a guarded action, from the guard's reply (src/core/confirm-guard.js gateMcp): `used` (it goes ahead),
 * `asked` (someone is asked first) or `refused`.
 */
function guardOutcome(held) {
    if (!held) return "used";
    if (held.resultType) return "asked";
    try {
        return JSON.parse(held.content[0].text).confirmationRequired === true ? "asked" : "refused";
    } catch {
        return "refused";
    }
}

/** The inputs every tool takes besides its own, which the tool's handler never sees. */
export const ACCESS_INPUTS = Object.freeze(["forMsgId", "callId"]);

/**
 * A tool's metadata with `forMsgId` among its inputs (the `callId` of 3.9 to 3.11 is no longer one; the access
 * checks still map one a client sends to zalo_inbox) (every tool but zalo_inbox, which
 * takes them itself).
 *
 * @param {string} name
 * @param {object} meta
 * @returns {object}
 */
export function withCallInput(name, meta) {
    const s = meta?.inputSchema;
    if (name === "zalo_inbox" || !s) return meta;
    const extra = { forMsgId: FOR_MSG_ID_INPUT };
    if (typeof s.extend === "function") {
        if (s.shape?.forMsgId) return meta;
        return { ...meta, inputSchema: s.extend(extra) };
    }
    if (typeof s === "object" && !s._zod && !("forMsgId" in s)) return { ...meta, inputSchema: { ...s, ...extra } };
    return meta;
}

/**
 * One cached message as zalo_get_history returns it.
 * @param {object} m - a `messages` row
 * @param {string|null} [cloudOwnId] - the account's own id when its files can come from zCloud ({@link cloudOwner})
 * @param {boolean} [details] - with what only a screen draws (src/core/message-extras.js messageDetails)
 * @param {{ownId: string|null, selfIds?: string[]}} [account] - {@link accountIds}, for where a file is in the cloud
 * @returns {object}
 */
function cachedHistoryRow(m, cloudOwnId = null, details = false, account = { ownId: null }) {
    const row = {
        msgId: m.msgId,
        cliMsgId: cachedCliMsgId(m) ?? undefined,
        threadId: m.threadId,
        senderId: m.senderId || null,
        senderName: m.senderName || null,
        text: m.text,
        timestamp: m.timestamp,
        type: m.type,
        mediaCached: m.localPath ? true : undefined,
        hasAttachment: m.has_attachment ? true : undefined,
        mediaInCloud: cloudOwnId && inCloudIndex(m, cloudOwnId) ? true : undefined,
        mediaCloud: cloudPlaceOf(m, account) ?? undefined,
        // Its file was cleaned away: when, by whom, and where it can be had again (null: nowhere).
        mediaCleaned: mediaCleanedOf(m, account.ownId) ?? undefined,
        msgStatus: m.msgStatus ?? undefined,
        replyTo: cachedReplyTo(m),
        // A removed message: `recall` (withdrawn, as Zalo shows "message recalled"), `delete-for-everyone` (by a group's
        // owner or admin, named in `removedBy`) or `delete-for-me` (gone from this account's view, as Zalo hides it). A reader shows or hides it by this, never the stored "[deleted]".
        ...(m.type === "deleted" && removalOf(m)),
        ...messageExtras(m),
    };
    const event = chatEventOf(m, account.ownId);
    if (event) row.event = event;
    return details ? addDetails(row, m) : row;
}

/**
 * The account's own id and the ids its My Documents goes by.
 *
 * @param {object} api
 * @returns {{ownId: string|null, selfIds: string[]}}
 */
function accountIds(api) {
    let send2me = null;
    try {
        send2me = api.getContext?.()?.loginInfo?.send2me_id ?? null;
    } catch {
        /* no session yet */
    }
    return { ownId: ownIdOf(api), selfIds: send2me === null ? [] : [String(send2me)] };
}

/**
 * The account's own id when a file of its can come from zCloud, else null: without a stored cloud key nothing there can
 * be opened, whatever the index lists.
 *
 * @param {string|null} ownId
 * @returns {string|null}
 */
function cloudOwner(ownId) {
    try {
        return ownId && hasCloudKey(ownId) ? String(ownId) : null;
    } catch {
        return null;
    }
}

/**
 * Whether a message's file is not downloaded but listed in the local zCloud index, so zalo_view_media can still fetch it.
 *
 * @param {object} m - a cached row
 * @param {string} ownId
 * @returns {boolean}
 */
function inCloudIndex(m, ownId) {
    if (!m.has_attachment || m.localPath || m.type === "deleted") return false;
    try {
        return lookupCloudBackup(m.msgId, messageZKey(m, ownId)).found;
    } catch {
        return false; // no index to ask
    }
}

/** The largest sticker picture zalo_view_media fetches. */
const STICKER_MAX_BYTES = 2 * 1024 * 1024;

/**
 * A sticker's picture, fetched for zalo_view_media and not kept: stickers are not downloaded with the messages. The
 * URL comes from the live message, else from Zalo's sticker detail for the id the cached message names.
 *
 * @param {object} api
 * @param {object|null} row - the cached message
 * @param {object|null} buffered - the live message
 * @param {(url: string, init: object) => Promise<Response>} [fetchImpl]
 * @returns {Promise<{bytes: Buffer, mime: string|null, declared: string|null} | {error: string}>} `mime`: what the
 *   picture's bytes are (null when they say nothing); `declared`: the server's Content-Type
 */
export async function stickerPicture(api, row, buffered, fetchImpl = (...a) => fetch(...a)) {
    let url = buffered?.attachment?.url || null;
    if (!url) {
        const id = Number(stickerOfRow(row)?.stickerId);
        if (!Number.isFinite(id) || id <= 0) return { error: "This sticker message does not say which sticker it is." };
        try {
            const [detail] = (await api.getStickersDetail([id])) ?? [];
            url = detail?.stickerWebpUrl || detail?.stickerUrl || null;
        } catch (e) {
            return { error: `Zalo did not describe the sticker: ${e.message}` };
        }
        if (!url) return { error: "Zalo did not give a picture for this sticker." };
    }
    try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
        if (!res.ok) return { error: `The sticker's picture could not be fetched (HTTP ${res.status}).` };
        const declared =
            String(res.headers.get("content-type") || "")
                .split(";")[0]
                .trim()
                .toLowerCase() || null;
        const bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.length > STICKER_MAX_BYTES) return { error: "The sticker's picture is too large to show." };
        // Typed by its bytes, not by the server's Content-Type (which may say image/jpg, or nothing useful).
        return { bytes, mime: sniffMediaType(bytes.subarray(0, SNIFF_HEAD_BYTES))?.mime ?? null, declared };
    } catch (e) {
        return { error: `The sticker's picture could not be fetched: ${e.message}` };
    }
}

/**
 * A thread's cached messages between two times, oldest first: every one, or one page of `limit` (bug-reports #5).
 *
 * Cache only: Zalo's server serves nothing older than this login, so a date range is the cache's question.
 *
 * @param {string} threadId
 * @param {{since: number|null, until: number|null, limit: number}} range - `limit` Infinity: every message in the period
 * @param {object} [nameCache]
 * @param {{ownId: string|null, selfIds?: string[]}} [account] - {@link accountIds}
 * @returns {object} tool payload
 */
const cacheHistoryRange = (...args) => readTogether(() => readHistoryRange(...args));

/** {@link cacheHistoryRange}, inside its read transaction. */
function readHistoryRange(threadId, { since, until, limit, details }, nameCache, account = { ownId: null }) {
    const { ownId } = account;
    let rows;
    let nextSince = null;
    if (Number.isFinite(limit)) ({ rows, nextSince } = getMessagesInRange(String(threadId), { since, until, limit }));
    else rows = getAllMessagesInRange(String(threadId), { since, until }).rows;
    const cloudOwnId = cloudOwner(ownId);
    const messages = withReactions(
        rows.map((m) => cachedHistoryRow(m, cloudOwnId, details, account)),
        { details, ownId },
    );
    withReceipts(messages, { threadId, ownId, details });
    const info = nameCache?.get(String(threadId));
    if (info) for (const m of messages) m.threadName = info.name;
    return {
        threadId: String(threadId),
        source: "cache",
        since,
        until,
        count: messages.length,
        messages,
        // Pass `nextSince` back as `since` (same `until`) for the next page.
        hasMore: nextSince !== null,
        nextSince,
        ...(messages.length === 0 && {
            note:
                "Nothing cached for this conversation in this period. Zalo's server serves only messages since this " +
                "login; older ones are restored with `zalo-agent sync` (the owner's phone confirms it).",
        }),
    };
}

/**
 * Read a thread's history out of the local cache.
 *
 * Returns null when the cache has nothing for the thread, which is the signal
 * to fall back to asking Zalo.
 *
 * @param {string} threadId
 * @param {number} limit - Infinity: every cached message
 * @param {number} [before] - epoch ms; return messages older than this
 * @param {object} [nameCache]
 * @param {{ownId: string|null, selfIds?: string[]}} [account] - {@link accountIds}
 * @param {boolean} [details] - {@link cachedHistoryRow}
 * @param {number|null} [floor] - epoch ms: nothing older, for others may be missing there (src/core/history-holes.js)
 * @returns {object|null} tool payload, or null when the cache is empty/unopened
 */
const cacheHistory = (...args) => readTogether(() => readHistory(...args));

/** {@link cacheHistory}, inside its read transaction. */
function readHistory(threadId, limit, before, nameCache, account = { ownId: null }, details = false, floor = null) {
    const { ownId } = account;
    let rows;
    try {
        rows = getMessages(String(threadId), Number.isFinite(limit) ? limit : -1, before);
    } catch {
        return null; // no db open in this process — server path it is
    }
    if (!rows || rows.length === 0) return null;
    const read = rows.length;
    if (floor !== null) rows = rows.filter((m) => Number(m.timestamp) >= floor);
    if (rows.length === 0) return null;

    const cloudOwnId = cloudOwner(ownId);
    const messages = withReactions(
        rows.map((m) => cachedHistoryRow(m, cloudOwnId, details, account)),
        { details, ownId },
    ).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    withReceipts(messages, { threadId, ownId, details });

    const info = nameCache?.get(String(threadId));
    if (info) for (const m of messages) m.threadName = info.name;

    return {
        threadId: String(threadId),
        source: "cache",
        count: messages.length,
        messages,
        // Oldest returned timestamp: pass it back as `before` for the next page.
        cursor: messages.length ? messages[0].timestamp : (before ?? null),
        hasMore: rows.length < read || (Number.isFinite(limit) && read >= limit),
    };
}

/** What a page says of the messages it lacks between two times, since Zalo does not give them; null when none. */
const gapNote = (threadId, lo, hi) => holesNote(passedHoles(String(threadId), lo, hi));

function holesNote(holes) {
    const at = (ts) => new Date(ts).toISOString();
    const between = (some) =>
        some.map((h) => `${at(h.from.ts)} and ${at(h.to.ts)} (${h.message})`).join(", and between ");
    const refused = holes.filter((h) => !h.withheld);
    const withheld = holes.filter((h) => h.withheld);
    const said = [
        refused.length && `Zalo refused those between ${between(refused)}.`,
        withheld.length &&
            `Zalo withholds those between ${between(withheld)}; \`zalo-agent sync\` restores them from the owner's phone.`,
    ].filter(Boolean);
    return said.length ? `Messages may be missing here: ${said.join(" ")}` : null;
}

/** The `details` input of the tools that return messages. */
const detailsInput = () => z.boolean().optional().describe("Add `media`, `file`, `link`, `contact`, `location`");

/** What zalo_get_messages and zalo_wait_for_message say about the system events in their list. */
const SYSTEM_EVENTS_NOTE =
    "System events (`system: true`, `msgId` null; only when no `threadId` is given) carry `type` and a `text` to show: " +
    "`account_state`, `conversation_gone`, `group_gone`, `queue_overflow`, `session_expiring`, `session_renewed`, `storage_quota`; with `clientEvents` on also `reaction`, `receipt`, `friend`, `board` ... ";

/**
 * The progress reporter of a call whose client gave a progress token, else null: `(progress, total, message)` sends
 * `notifications/progress` on the call (a running count when `progress` is null).
 *
 * @param {object} [ctx] - the SDK's request context
 * @returns {((progress: number|null, total: number|null, message?: string) => void)|null}
 */
function progressOf(ctx) {
    const token = ctx?.mcpReq?._meta?.progressToken;
    if (token === undefined || token === null || typeof ctx?.mcpReq?.notify !== "function") return null;
    let n = 0;
    return (progress, total, message) => {
        n = Number.isFinite(progress) ? progress : n + 1;
        ctx.mcpReq
            .notify({
                method: "notifications/progress",
                params: {
                    progressToken: token,
                    progress: n,
                    ...(Number.isFinite(total) && { total }),
                    ...(message && { message: String(message).slice(0, 200) }),
                },
            })
            .catch(() => null);
    };
}

/**
 * The uploads of a send, watched for its caller: `notifications/progress` in bytes when the call gave a progress token,
 * and a cancelled call stops the upload, so nothing is sent.
 *
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
function uploadWatchMiddleware() {
    return {
        id: "upload-watch",
        wrap: (name, handler) =>
            name !== "zalo_send_message"
                ? handler
                : (args, ctx, ...rest) => {
                      const report = progressOf(ctx);
                      const signal = ctx?.mcpReq?.signal;
                      if (!report && !signal) return handler(args, ctx, ...rest);
                      let told = 0;
                      const onProgress = ({ fileName, sent, total }) => {
                          // Progress only grows, and a large file has thousands of parts: about a hundred are told.
                          if (sent < total && sent - told < total / 100) return;
                          if (sent <= told) return;
                          told = sent;
                          report(sent, total, fileName);
                      };
                      return watchUploads({ signal, ...(report && { onProgress }) }, () => handler(args, ctx, ...rest));
                  },
    };
}

/**
 * A sync job as an MCP task (io.modelcontextprotocol/tasks): the task follows the job (its `statusMessage` is the job's
 * latest progress line, its result the job as zalo_sync_status returns it), and `tasks/cancel` cancels the job.
 *
 * @param {object} tasks - the server's TasksExtension (src/mcp/server-extensions.js)
 * @param {object} ctx - the call's context
 * @param {object} syncJobs - src/mcp/sync-jobs.js
 * @param {object} job - the job syncJobs.start returned
 * @returns {Promise<object>} the task handle, the tool's result
 */
async function syncTask(tasks, ctx, syncJobs, job) {
    const task = await tasks.create(ctx, { context: { jobId: job.jobId, stage: job.stage } });
    const handle = tasks.store.handle(task.taskId);
    const line = (j) => {
        const last = j.events?.at(-1);
        const what = last ? `${last.phase}${last.detail ? `: ${last.detail}` : ""}` : "started";
        return `${j.stage} sync ${j.cancelRequested ? "stopping" : "running"} (${what})${
            j.phoneConfirmationRequired ? "; the owner's phone asks for a confirmation" : ""
        }`;
    };
    handle.signal.addEventListener(
        "abort",
        () => {
            try {
                syncJobs.cancel(job.jobId);
            } catch {
                /* the job is gone already */
            }
        },
        { once: true },
    );
    await handle.status(line(job));
    syncJobs.watch(job.jobId, (j) => {
        if (j.state === "running") {
            handle.status(line(j)).catch(() => null);
            return;
        }
        const failed = j.state === "failed" || j.state === "interrupted";
        handle
            .complete({ content: [{ type: "text", text: JSON.stringify(j) }], ...(failed && { isError: true }) })
            .catch(() => null);
    });
    return task;
}

/**
 * Register all Zalo MCP tools on the server.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {object} api - session object
 * @param {import("./message-buffer.js").MessageBuffer} buffer
 * @param {import("./thread-filter.js").ThreadFilter} filter
 * @param {object} config - MCP config
 * @param {import("./thread-name-cache.js").ThreadNameCache} [nameCache] - Thread name cache
 * @param {string} [accountDir] - account data dir; media is fetched into <accountDir>/media
 * @param {ReturnType<import("../core/daemon-channel.js").createStageLock>} [stageLock] - the
 *   daemon's one-stage-at-a-time lock; a server-side history fetch takes it, as `listen`'s does
 * @param {object} [syncJobs] - the daemon's account-local sync job tracker
 * @param {{presence?: object|null}} [extras] - `presence`: the daemon's on-demand presence
 *   (src/core/daemon-presence.js); every tool goes through it by its class (./tool-presence.js)
 */
export function registerTools(
    server,
    api,
    buffer,
    filter,
    config,
    nameCache,
    accountDir,
    stageLock,
    syncJobs,
    extras = {},
) {
    // The caller (src/mcp/agents.js): the agent its credential is bound to in the account's routing settings, read
    // live on every call. Presence and the record of who sent what live on the daemon's one buffer, as agentSends does.
    if (buffer && !buffer.agentPresence) buffer.agentPresence = createAgentPresence();
    if (buffer && !buffer.sentBy) buffer.sentBy = createSentByStore(null);
    const routingNow = () => resolveRouting({ config, accountId: ownIdOf(api) || null });
    // The daemon's Companion Router (src/mcp/router-runtime.js); absent in a bare test server.
    const router = buffer?.router ?? null;
    const callerOf = (consumer = null) => resolveCaller(server?.caller ?? null, routingNow(), consumer);
    // Whether this reader gets what is kept for a chat client (./client-events.js): the owner's connection, no agent's.
    const readsClientEvents = (consumer) => {
        const who = callerOf(consumer ?? null);
        return !who?.agent && (buffer?.router?.isOwnerConnection?.(who) ?? true);
    };
    // The mark this caller's text starts with in this conversation ("" for none): the agent's mark when its voice for
    // the people it answers is `assistant` (src/core/routing-policy.js markFor; the owner always gets `assistant`), a
    // bare 🤖 where there would be none when `routing.aiMarkRequired` asks for one (./agents.js callerMark).
    const markOf = (who, threadId, named = {}) => {
        const routing = routingNow();
        if (!who.agent || who.agent.enabled === false) return callerMark(who, routing);
        let send2meId = null;
        try {
            send2meId = api.getContext?.()?.loginInfo?.send2me_id ?? null;
        } catch {
            /* no context: not My Documents */
        }
        const ownerChat = [ownIdOf(api), send2meId].some((id) => id && String(id) === String(threadId));
        let audience = { owner: false, group: null };
        try {
            audience = router?.audienceOf?.(threadId, named) ?? audience;
        } catch {
            /* no router decision: the agent's own voice */
        }
        return callerMark(who, routing, { ownerChat, ...audience });
    };
    /** A text with its mark in front (./agents.js prefixMark), as the account's settings want it set apart. */
    const putMark = (msg, mark) => prefixMark(msg, mark, { separate: routingNow().aiMarkRequired });

    /**
     * What each message after the first of a split text becomes: a bare 🤖 in front where every AI text must carry one
     * (a reader sees each as a message of its own), or null, the split as it is.
     */
    const laterMark = (who) =>
        who && mustMark(who, routingNow()) ? (part) => prefixMark(part, AI_MARK, { separate: true }) : null;

    /** The conversation a send names, `me` as My Documents' own id. */
    const sentThread = (a) =>
        isBotId(String(a.threadId)) ? a.threadId : (actionThread(api, a.threadId, a.threadType).threadId ?? a.threadId);
    /** Refuse the next message of a send of several when a person has taken the conversation meanwhile. */
    const heldMeanwhile = (who, threadId, named) => {
        if (router?.access(who, String(threadId), "reply", named).code === CONVERSATION_HELD)
            // As a refusal of Zalo's: what this stops was surely not sent.
            throw new ZaloApiError(
                `${CONVERSATION_HELD}: a person took this conversation over while the message was going out`,
                CONVERSATION_HELD,
            );
    };
    // A send tool's handler, run through the daemon's record of the agents' own sends (src/mcp/self-messages.js), the
    // record of which agent sent it (sentBy), and the access decision for its conversation (src/core/access.js): a send
    // answering a message (`forMsgId`) goes where that sender's rule lets it; one answering none, where the
    // connection's rule does (the owner's connection: the owner's).
    const trackAgentSend =
        (handler, tool = "zalo_send_message") =>
        (...args) => {
            const who = callerOf(args[0]?.consumer ?? null);
            // As it is when the call comes in: a chat hidden while its message waits here still gets it.
            const toHidden = isHiddenTarget(args[0]?.threadId);
            // The owner's own words, typed in a chat client: only a credential listed as a person's may say so, so no
            // agent ever passes as the owner. Their echo is his message, as one typed on a device: no record of the
            // agents' sends takes it. A Zalo Bot's message is the bot's, whoever typed it. A sign-in made for an agent
            // stays an agent's after that agent is deleted (`who.agent` is null then), also when its address is listed.
            const typed = args[0]?.typedByOwner === true;
            const agents = who.agent || server?.caller?.agent;
            if (typed && (who.unmarked !== true || agents || args[0]?.forMsgId || args[0]?.callId))
                return Promise.resolve(err(TYPED_BY_OWNER_REFUSED));
            const byOwner = typed && !isBotId(String(args[0]?.threadId));
            /** The refusal of this send, or null: asked only when it is to go out, not for a repeat of one that did. */
            const refusal = (attempt) => {
                const target = args[0]?.threadId;
                if (router && target !== undefined && target !== null && target !== "") {
                    const t = String(target);
                    const d = router.access(who, t, "reply", {
                        forMsgId: args[0]?.forMsgId ?? null,
                        callId: args[0]?.callId ?? null,
                        ownChat: t.toLowerCase() === "me" || (ownIdOf(api) && t === String(ownIdOf(api))) || undefined,
                    });
                    noteWork(router, who, d, { action: tool, threadId: t, read: false });
                    if (!d.ok) {
                        router.noteRefused?.(who, t, d.code);
                        return err(`${d.code}: ${d.message}`);
                    }
                }
                // One let through before its chat was hidden still goes out.
                if (toHidden && !attempt?.accepted) return err(HIDDEN_THREAD);
                return null;
            };
            // A repeat under the same `clientId` answers with the first message, which stays what it was: one the owner
            // typed is his also when the client repeats it without saying so.
            const ofOwner = (result) =>
                args[0]?.clientId !== undefined &&
                idsOfResult(result).ids.some((id) => buffer?.engineIds?.typed?.({ cliMsgId: id }));
            const run = async () => {
                // Whether Zalo was asked for a message and has not answered: a failure then may have sent it
                // (`wentOut.unsure`).
                const asked = { open: false };
                const send = async (attempt) =>
                    refusal(attempt) ??
                    watchClientIds(
                        () => (asked.open = true),
                        () => {
                            const go = async () => handler(...args, who, attempt, asked);
                            return byOwner ? asTypedByOwner(go) : go();
                        },
                    );
                const clientId = args[0]?.clientId;
                const result =
                    clientId === undefined || clientId === null
                        ? await send(null)
                        : await sendOnce(
                              {
                                  key: sendKey(who, clientId),
                                  threadId: sentThread(args[0]),
                                  content: contentOfSend(args[0]),
                              },
                              send,
                              SEND_REPLIES,
                          );
                if (byOwner || ofOwner(result)) return result;
                if (buffer?.sentBy && !result?.isError) {
                    const ids = idsOfResult(result);
                    if (ids.ids.length) buffer.sentBy.record(ids.ids, who, ids.threadId ?? args[0]?.threadId ?? null);
                }
                // An AI's send, reported to the service's other accounts (src/mcp/ai-sends.js): never their owner's call.
                if (router?.noteAiSent && !result?.isError) {
                    const ids = idsOfResult(result);
                    if (ids.ids.length) router.noteAiSent(ids.ids, ids.threadId ?? args[0]?.threadId ?? null);
                }
                return result;
            };
            return buffer?.agentSends && !byOwner ? buffer.agentSends.track(run, (r) => !ofOwner(r)) : run();
        };

    // The cache's answers for a call naming a message, a poll or a reminder without its conversation.
    const cached = (fn) => {
        try {
            return fn();
        } catch {
            return null; // no database (a bare server): unknown, refused while limited
        }
    };
    /** The stored names of the Zalo Bot conversations among some thread ids (`zb:`), by thread id. */
    const botThreadNames = (threadIds) => {
        const ids = [...new Set(threadIds.map(String).filter((id) => isBotId(id)))];
        if (!ids.length) return new Map();
        const m = cached(() => getThreadNamesOf(ids)) ?? new Map();
        return new Map([...m].filter(([id, v]) => v.name && v.name !== id).map(([id, v]) => [id, v.name]));
    };
    const look = callLookups({
        messageThreads: (msgIds) => cached(() => getThreadsOfMessages(msgIds)) ?? new Map(),
        boardThreads: (kind, itemId) => {
            const stored = cached(() => getBoardThreadsOf(kind, itemId)) ?? [];
            if (stored.length || kind !== "reminder") return stored;
            return listedReminderThreads(ownIdOf(api) ?? null, itemId);
        },
    });
    /**
     * The refusal of one tool call by the Behaviour rules, or null (src/mcp/routed-threads.js accessRefusal). The send
     * tools are checked by trackAgentSend, for the conversation they send to.
     */
    function toolRefusal(name, args, who) {
        if (!router) return null;
        const seen = [];
        const refusal = ruleRefusal(name, args, who, seen);
        if (!who?.agent?.powers) return refusal;
        // One `power` event for the call: the conversation it needed the power for, when there is just one.
        const refused = refusal?.startsWith(`${NO_WORK_POWER}:`) ?? false;
        const mine = seen.filter((s) => (refused ? s.d.code === NO_WORK_POWER : s.d.byWork));
        const threads = [...new Set(mine.map((s) => s.t))];
        const named = { forMsgId: args?.forMsgId ?? null, callId: args?.callId ?? null };
        const list = LIST_TOOLS.has(name) || (name === "zalo_conversation" && CONVERSATION_LISTS.has(args?.action));
        // Every conversation's (a list, `view: "all"`), or what only the power allows: work, whichever is named.
        const wide = list || args?.view === "all" || isWorkOnly(name, args);
        const used = !refusal && (mine.length > 0 || (wide && !router.limitedCode?.(who, named)));
        if (refused || used) {
            const action = typeof args?.action === "string" ? `${name} ${args.action}` : name;
            noteWork(router, who, refused ? { ok: false, code: NO_WORK_POWER } : { ok: true, byWork: true }, {
                action: /^[a-z_ ]{1,80}$/.test(action) ? action : name,
                threadId: threads.length === 1 ? threads[0] : null,
                // Of a forward, this is the message read; where it goes is trackAgentSend's.
                read:
                    list ||
                    UNCHECKED_TOOLS.has(name) ||
                    name === "zalo_forward_message" ||
                    toolNeed(name, args ?? {}) === "read",
            });
        }
        return refusal;
    }
    /** zalo_group's actions that depend on whose message a call answers, looked at before `forMsgId` is taken off. */
    function messageRefusal(name, args, named) {
        if (name !== "zalo_group" || !(named.forMsgId || named.callId)) return null;
        if (PERSONS_ONLY.includes(args?.action)) return ONLY_A_PERSON;
        if (!OWNERS_READS.includes(args?.action)) return null;
        return router?.audienceOf?.(null, named)?.owner === true ? null : ONLY_FOR_THE_OWNER;
    }
    /** {@link toolRefusal}'s decision; each access decision it took is added to `seen`. */
    function ruleRefusal(name, args, who, seen) {
        const named = { forMsgId: args?.forMsgId ?? null, callId: args?.callId ?? null };
        const check = (t, need, o = {}) => {
            if (name === "zalo_forward_message" && need === "reply") need = "read"; // the source; trackAgentSend the target
            // Syncing a conversation writes nothing in it: a hold does not stop it.
            const local = name === "zalo_sync" || name === "zalo_cloud";
            const d = router.access(who, t, need, { ...named, ...o, local });
            seen.push({ t, need, d });
            return d;
        };
        const workOff = router.workOff?.(who) === true;
        if (name === "zalo_send_message" && !workOff) return null;
        // Search hits carry message text: content, so a connection that is not the owner's (an agent on a server that
        // asks for no token) names the message first.
        const unnamed = name === "zalo_search_messages" && router.needsMessage?.(who, named) === true;
        if (unnamed && workOff) return `${NO_WORK_POWER}: ${NO_WORK_MESSAGE}`;
        if (workOff && name === "zalo_search_messages") {
            // It is searched in the conversation of the message it answers (the call-access middleware), so that is asked.
            const t = router.namedThread(named);
            const d = t === null ? null : check(t, "read");
            if (d && !d.ok) return `${d.code}: ${d.message}`;
        }
        if (unnamed)
            return (
                "FOR_MSG_REQUIRED: this connection is not signed in (the server asks for no token): name the message " +
                "you are answering (forMsgId). Without it it may only look things up; nothing was done."
            );
        // A message the tool call says it answers that is not known here: refused before anything else.
        if (named.forMsgId) {
            const d = router.access(who, null, "read", named);
            if (!d.ok && d.code === "UNKNOWN_MESSAGE") return `${d.code}: ${d.message}`;
        }
        // A friend request's words go into the conversation with that person: not while somebody has it.
        if (name === "zalo_friend" && args?.action === "send" && args.userId) {
            const d = router.access(who, String(args.userId), "full", named);
            if (d.code === CONVERSATION_HELD) return `${d.code}: ${d.message}`;
        }
        const writes = name !== "zalo_forward_message" && toolNeed(name, args ?? {}) !== "read";
        const limitedCode = router.limitedCode?.(who, { ...named, writes }) ?? null;
        return accessRefusal(name, args, { check, look, limitedCode, workOff });
    }

    // The account's Zalo Bot conversations (`zb:` ids, ./bot-threads.js): installed first so it runs first. A send goes
    // to the bot (src/core/zbot/channel.js), with the agent's mark, the routing guard and the sentBy record of any send;
    // it needs no Zalo socket, so it never wakes a parked one.
    const botSend = trackAgentSend(async (args, _extra, who = null, attempt = null) => {
        const bots = buffer?.bots ?? null;
        if (!bots) return err("BOT_UNKNOWN: this server runs no Zalo Bot");
        const refusal = botSendRefusal(args);
        if (refusal) return err(refusal);
        const mark = who
            ? markOf(who, args.threadId, { forMsgId: args.forMsgId ?? null, callId: args.callId ?? null })
            : "";
        // Converted before the mark goes in front, so that a first line that is a heading or a list item stays one.
        const markdown = (args.format ?? "markdown") === "markdown";
        const hasFiles = Boolean(args.files || args.filePath);
        const later = laterMark(who);
        const { text, styles = [] } = args.text
            ? withNumbers(
                  (numbers) =>
                      putMark(
                          markdown
                              ? markdownToZalo(args.text, { numbers: numbers && !hasFiles })
                              : { text: args.text, styles: [] },
                          mark,
                      ),
                  (m) => splitBotMessage(m, undefined, later),
              )
            : {};
        // A voice file goes as a file: the Bot API sends an AAC file as a voice message.
        const items = Array.isArray(args.files)
            ? args.files
            : args.filePath
              ? [args.filePath]
              : args.voice
                ? [args.voice]
                : [];
        const go = async (files) => {
            attempt?.asks();
            const r = await bots.send({
                threadId: args.threadId,
                text,
                styles,
                laterPart: later,
                files: files.map((f) => ({ path: f.path, name: f.name })),
                voiceUrl: args.voiceUrl,
                sticker: args.sticker,
                beforeNext: () => {
                    try {
                        heldMeanwhile(who, args.threadId, {
                            forMsgId: args.forMsgId ?? null,
                            callId: args.callId ?? null,
                        });
                    } catch (e) {
                        throw new BotSendError(CONVERSATION_HELD, e.message.replace(`${CONVERSATION_HELD}: `, ""));
                    }
                },
                sentBy: who?.agent ? { agent: who.agent.slug, name: who.agent.name } : null,
                // The person this send answers (its `forMsgId`'s sender): in a group the follow-up is his.
                forSenderId: args.forMsgId
                    ? (cached(() => getMessageById(String(args.forMsgId))?.senderId) ?? null)
                    : null,
            });
            return ok({
                success: true,
                msgId: r.msgId,
                ...(r.msgIds.length > 1 ? { parts: r.msgIds.map((msgId) => ({ msgId })) } : {}),
                threadId: r.threadId,
                threadType: args.threadType ?? buffer?.getThreadType?.(args.threadId) ?? "dm",
                channel: r.channel,
                quota: r.quota,
            });
        };
        try {
            if (!items.length) return await go([]);
            const out = await toolCtx.files.run(items, "files", go);
            return out?.fileError ? err(out.fileError) : out;
        } catch (e) {
            const out = (e?.sent ?? []).map((msgId) => ({ msgId: String(msgId) }));
            const unsure = !(e instanceof BotSendError) || e.code === "BOT_UNAVAILABLE";
            attempt?.failed(e, out.length, unsure);
            const known = e instanceof BotSendError;
            if (!known) console.error("[mcp-tools] bot send error:", e.message);
            const why = known ? `${e.code}: ${e.message}` : e.message;
            if (!unsure && !out.length) return err(why);
            const wentOut = { text: out.length ? "part" : false, files: [], unsure, ...(out.length && { parts: out }) };
            return { ...err(why), structuredContent: { error: why, wentOut } };
        }
    });
    const botThreads = botThreadsMiddleware({
        send: botSend,
        // A bot conversation's history and typing follow the same access decision as any conversation's.
        check: (name, args) => toolRefusal(name, args ?? {}, callerOf(args?.consumer ?? null)),
        // The bot shown as typing (sendChatAction): no Zalo socket needed, refused while the login gate is closed.
        typing: async ({ threadId }) => {
            const bots = buffer?.bots ?? null;
            if (!bots) return err("BOT_UNKNOWN: this server runs no Zalo Bot");
            try {
                const r = await bots.typing({ threadId: String(threadId) });
                return ok({ ...r, threadType: buffer?.getThreadType?.(String(threadId)) ?? "dm" });
            } catch (e) {
                if (e instanceof BotSendError) return err(`${e.code}: ${e.message}`);
                console.error("[mcp-tools] bot typing error:", e.message);
                return err(e.message);
            }
        },
        // The store is a bot conversation's only history (the Bot API keeps none).
        history: async (args) => {
            const { threadId, limit, before, gallery, lastMsgId, senderId, until, query, ext } = args;
            try {
                if (gallery !== undefined) {
                    if (!GALLERIES.includes(gallery)) return err(`\`gallery\` is one of: ${GALLERIES.join(", ")}`);
                    const type = buffer?.getThreadType?.(String(threadId)) === "group" ? 1 : THREAD_USER;
                    const since = args.last !== undefined ? parsePeriod(args.last) : args.since;
                    const q = { kind: gallery, limit, cursor: lastMsgId, senderId, since, until, query, ext };
                    const how = { store: false, details: args.details === true };
                    return ok(await galleryAnswer(String(threadId), type, q, how));
                }
                const rows = getMessages(String(threadId), Number.isInteger(limit) ? limit : 50, before ?? null);
                return ok({
                    threadId,
                    messages: rows.map((m) => {
                        let channel = null;
                        try {
                            // The MCP vocabulary has no chatId: the conversation is the threadId.
                            const c = { ...JSON.parse(m.raw_data || "{}").channel };
                            delete c.chatId;
                            channel = c.kind ? c : null;
                        } catch {
                            channel = null;
                        }
                        const { styles, markdown } = messageExtras(m);
                        return {
                            msgId: m.msgId,
                            threadId: m.threadId,
                            senderId: m.senderId,
                            senderName: m.senderName,
                            text: m.text,
                            timestamp: m.timestamp,
                            type: m.type,
                            ...(styles && { styles, markdown }),
                            ...(channel ? { channel } : {}),
                        };
                    }),
                    source: "cache",
                });
            } catch (e) {
                return err(`The local cache could not be read: ${e.message}`);
            }
        },
        err,
    });

    // Agent presence (src/mcp/agents.js): every call is the caller seen; an open wait is the caller listening. The
    // access checks (src/core/access.js) run here too, so a router alone installs it.
    let callAccess = null;
    if (buffer?.agentPresence || router) {
        // Forwards are sends too (sentBy); the replies that list messages name the agent on the account's own.
        const SENT_BY_READS = [
            "zalo_get_history",
            "zalo_search_messages",
            "zalo_get_messages",
            "zalo_wait_for_message",
        ];
        callAccess = {
            id: "call-access",
            meta: (name, meta) => withCallInput(name, meta),
            wrap: (name, handler) => {
                const inner = name === "zalo_forward_message" ? trackAgentSend(handler, name) : handler;
                return async (...args) => {
                    const end =
                        buffer.agentPresence?.begin(callerOf(args[0]?.consumer ?? null), {
                            waiting: name === "zalo_wait_for_message",
                        }) ?? (() => {});
                    try {
                        const who = callerOf(args[0]?.consumer ?? null);
                        const named = { forMsgId: args[0]?.forMsgId ?? null, callId: args[0]?.callId ?? null };
                        // The Behaviour rules (src/core/access.js): every conversation the call names, or the
                        // account when it names none, checked with the router's one access decision first.
                        const refusal = toolRefusal(name, args[0] ?? {}, who) ?? messageRefusal(name, args[0], named);
                        if (refusal) {
                            router?.noteRefused?.(who, null, refusal.split(":")[0]);
                            return err(refusal);
                        }
                        // The tools do not know `forMsgId` and `callId`; the send tools read them before
                        // (trackAgentSend), and zalo_inbox takes them itself (`brief`, `assistant`).
                        const plain =
                            name === "zalo_send_message" || name === "zalo_forward_message" || name === "zalo_inbox";
                        const hasAccessInput =
                            args[0] && typeof args[0] === "object" && ACCESS_INPUTS.some((k) => k in args[0]);
                        const callArgs =
                            hasAccessInput && !plain
                                ? [
                                      Object.fromEntries(
                                          Object.entries(args[0]).filter(([k]) => !ACCESS_INPUTS.includes(k)),
                                      ),
                                      ...args.slice(1),
                                  ]
                                : args;
                        // The other tools that write text people read: marked only where the settings require it.
                        if (MARKED_TOOLS.has(name) && mustMark(who, routingNow()))
                            callArgs[0] = markToolArgs(name, callArgs[0], (text, { threadId = null, others } = {}) => {
                                const mark = markOf(who, threadId, others ? {} : named);
                                return prefixMark({ text }, mark).text;
                            });
                        // An agent that may only answer searches the conversation it answers in, nowhere else.
                        const workOff = router?.workOff?.(who) === true;
                        if (workOff && name === "zalo_search_messages")
                            callArgs[0] = { ...callArgs[0], threadId: router.namedThread(named) };
                        let result = await inner(...callArgs);
                        if (SENT_BY_READS.includes(name)) result = annotateSentBy(result, buffer.sentBy);
                        if (router) {
                            const mayRead = (t) => router.access(who, t, "read", named).ok;
                            // The lists of conversations show names only: filtered by the rules, also without a message.
                            const mayList = (t) => router.access(who, t, "read", { ...named, listing: true }).ok;
                            if (name === "zalo_get_messages" || name === "zalo_wait_for_message")
                                result = mapResultLists(result, (list) =>
                                    router.viewFilter(list, who, args[0]?.view ?? "mine"),
                                );
                            else if (LIST_TOOLS.has(name))
                                result = mapResultLists(result, (list) =>
                                    list
                                        .filter(
                                            (m) =>
                                                !m?.threadId ||
                                                (name === "zalo_search_messages" ? mayRead : mayList)(m.threadId),
                                        )
                                        // A list shows names; a message's words and what the account set on the
                                        // conversation (labels, mute, ...) only to a caller who may read it.
                                        .map((m) => {
                                            if (name !== "zalo_list_conversations" && !m?.lastMessage) return m;
                                            if (!m?.threadId || mayRead(m.threadId)) return m;
                                            const named = { ...m };
                                            for (const k of ["lastMessage", ...STATE_FIELDS]) delete named[k];
                                            return named;
                                        }),
                                );
                            else if (name === "zalo_conversation" && CONVERSATION_LISTS.has(args[0]?.action))
                                result = mapResultBody(result, (body) => routedConversationList(body, mayList));
                            // Nor does it learn how many conversations it may not see, or which ones a label has.
                            if (workOff && LIST_TOOLS.has(name))
                                result = mapResultBody(result, (body) => {
                                    const shown = body.conversations ?? body.threads ?? body.results;
                                    return shown && "total" in body ? { ...body, total: shown.length } : body;
                                });
                            if (workOff && name === "zalo_label")
                                result = mapResultBody(result, (body) => routedLabels(body, mayList));
                        }
                        return result;
                    } finally {
                        end();
                    }
                };
            },
        };
    }

    // The Companion Router's view of the buffer: `mine` (default with routing on) or `all`.
    const viewSchema = z
        .enum(["mine", "all"])
        .optional()
        .describe("mine (default with routing) or all you may read, each marked `forMe`");

    // Several bots can share one listener, each with its own read cursor
    // (triage M7). A bot that names none reads as "default", as before.
    const consumerSchema = z
        .string()
        .min(1)
        .max(64)
        .regex(/^[A-Za-z0-9._:@-]+$/)
        .optional()
        .describe("Your bot's name when several bots share this server (own read cursor)");

    // Every tool with an action Zalo asks about first takes `confirm` and `dryRun` (confirmInput, dryRunInput
    // in action-tool.js), and settles it through gate() (src/core/confirm-guard.js) after its arguments are checked
    // and before anything is sent.
    // Over the stateless HTTP transport this server lives for one request (mcp-http-transport.js marks it), so
    // "human" mode cannot ask there; the guard hands out a one-time approve page and the call is repeated with
    // `ticket` (src/core/secure-page.js).
    // The calling agent's own powers (src/core/agent-powers.js) are read at each call, and what came of a risky action is
    // noted for one that has them.
    const gate = async (key, target, { confirm, dryRun, ticket } = {}, extra, more = {}) => {
        const who = callerOf();
        const powers = powersInEffect(who);
        const held = await gateMcp(key, target, {
            confirm,
            dryRun,
            ticket,
            config,
            accountId: ownIdOf(api),
            server,
            extra,
            stateless: server?.statelessHttp === true,
            // approval.secret: the approver password lives in the account folder, the PIN's hash in the hidden set.
            accountDir: accountDir ?? null,
            hidden: () => hiddenSet(),
            powers,
            ...more,
        });
        if (powers && dryRun !== true && more.applies !== false) {
            const ids = [target?.threadId, target?.groupId, ...(target?.threadIds ?? [])].filter(Boolean);
            router?.notePower?.(who, {
                power: "risky",
                action: key,
                threadId: ids.length === 1 ? ids[0] : null,
                outcome: guardOutcome(held),
            });
        }
        return held;
    };

    // Hidden chats (src/core/hidden-chats.js), shown by the deployment's hiddenChats policy (src/core/deploy-policy.js):
    // `exclude` (default) leaves them out of every list, search, history and event; `contentless` turns an event in
    // one into `{event, hidden: true}`; `include` shows them.
    /** Where the people Zalo is not to be asked about for now are kept. */
    const parkedNames = () => (accountDir ? parkedFile(accountDir) : null);
    /** Messages with their senders named from the store; what it cannot name is asked beside the reply. */
    const namedMessages = (messages, dmIds, o = {}) =>
        withStoredSenderNames(api, messages, dmIds, { stateFile: parkedNames(), ...o });
    /** The same as a reply's fields: `namesPending` when a name in it may change shortly. */
    const namedPage = (messages, dmIds, o) => {
        const named = namedMessages(messages, dmIds, o);
        return { messages: named.messages, ...(named.pending && { namesPending: true }) };
    };
    const hiddenSet = () => hiddenChatsFor(ownIdOf(api) ?? "", { stateDir: accountDir ?? null });
    const hiddenMode = () => resolveHiddenChats({ config, accountId: ownIdOf(api) ?? undefined }).mode;
    const hiddenIds = () => (hiddenMode() === "include" ? [] : [...hiddenSet().ids]);
    /** Which chats are hidden, by the setting as it is now: read once here, for a reply that asks about many ids. */
    const hiddenNow = () => {
        if (hiddenMode() === "include") return () => false;
        const set = hiddenSet();
        return (id) => id !== undefined && id !== null && set.isHidden(id);
    };
    const isHiddenThread = (id) => hiddenNow()(id);
    /** The same for the conversation a call names: `me` and the account's own id are My Documents. */
    const isHiddenTarget = (id) => {
        if (isHiddenThread(id)) return true;
        const self = String(id ?? "").toLowerCase() === "me" || (Boolean(id) && String(id) === String(ownIdOf(api)));
        return self && send2meIds().some(isHiddenThread);
    };
    const eventsView = (list) => {
        const set = hiddenSet();
        const mode = hiddenMode();
        return list
            .map((m) => hiddenEventView(m, set, mode, { name: m?.type === "undo" ? "undo" : "message" }))
            .filter(Boolean);
    };
    const HIDDEN_THREAD =
        "That conversation is one of the account's hidden chats, which this server leaves out (hiddenChats policy). " +
        "The account owner can unhide it, or the deployment can set hiddenChats to include.";

    // What an action table's rows read (src/mcp/action-tool.js): the session, the guard, and the helpers that type
    // a thread and name this account, so a row resolves a thread the way every other tool here does.
    const toolCtx = {
        api,
        ok,
        err,
        gate,
        ownId: () => ownIdOf(api),
        threadType: resolveThreadType,
        threadTypeName,
        onSelfName: (name) => syncJobs?.onSelfName?.(name),
        // The hidden-chat actions: the deployment's policy, the PIN page, and a live elicitation where there is one.
        config,
        server,
        stateless: server?.statelessHttp === true,
        hidden: () => hiddenSet(),
        hiddenMode: () => hiddenMode(),
        // zalo_conversation 'read' / 'seen': the account's read-marks setting, said in the reply (never a refusal).
        readMarks: () => resolveReadMarks({ config, accountId: ownIdOf(api) ?? undefined }),
        securePage: () => getSecurePage(),
        threadName: (id) => nameCache?.get?.(String(id))?.name ?? null,
        // zalo_profile 'usage': the media folder this server downloads into.
        mediaRoot: config.media?.downloadDir ?? null,
        // zalo_profile 'presence_resume': the daemon's presence (null under a server that runs none).
        presence: extras?.presence ?? null,
        // Files a call names (src/mcp/file-input.js): a path for a caller on this machine, else fileId, url or data.
        files: fileResolver({ server, config, accountDir, accountId: () => ownIdOf(api) || undefined, api }),
        accountDir: accountDir ?? null,
    };
    const friendExtra = actionTool("zalo_friend", FRIEND_EXTRA_ACTIONS, toolCtx);
    const groupExtra = actionTool("zalo_group", GROUP_EXTRA_ACTIONS, toolCtx);

    /** The id of My Documents, when the session names it. */
    const send2meIds = () => {
        try {
            const id = api.getContext?.()?.loginInfo?.send2me_id;
            return id ? [String(id)] : [];
        } catch {
            return [];
        }
    };
    // Ids per account (src/core/known-ids.js): the tools that take a person or a conversation refuse an id this
    // account has never seen (UNKNOWN_TO_ACCOUNT), and the lookups that hand out its ids record them.
    const knownIds = knownIdsMiddleware({
        api,
        ownId: () => ownIdOf(api) || null,
        selfIds: send2meIds,
        accountDir: () => accountDir ?? (ownIdOf(api) ? getAccountDir(ownIdOf(api)) : null),
        extraKnown: (id, as) => {
            const t = nameCache?.get?.(String(id))?.type;
            return Boolean(t) && (as === "thread" || (as === "group" ? t === "group" : t !== "group"));
        },
    });

    // The one tool layer (./tool-layer.js), outermost first: the ids in one form, one lookup of what the call names
    // (./call-lookup.js), the Zalo Bot conversations, the fleet lease (before presence, so a tool whose lease ended
    // wakes nothing), the daemon's presence, the caller's access and agent presence, the hidden chats
    // (./own-conversation.js), the per-account id check, and the conversation of what the call names closest to
    // the tool.
    // The hints and result shapes (./tool-meta.js) come first; a stand-in server (tests) gets no result shape, as it
    // validates nothing.
    const realServer = typeof server?.server?.setRequestHandler === "function";
    const tools = createToolLayer(server, [
        sameIdsMiddleware(err),
        loopWorkMiddleware(),
        realServer ? structuredResultMiddleware() : null,
        toolMetaMiddleware({ outputSchemas: realServer }),
        callLookupMiddleware(),
        botThreads,
        leaseMiddleware(),
        presenceMiddleware(extras?.presence ?? null),
        callAccess,
        hiddenChatsMiddleware({
            look,
            err,
            hiddenNow,
            isHiddenTarget,
            anyHidden: () => hiddenIds().length > 0,
            hiddenText: HIDDEN_THREAD,
        }),
        knownIds,
        ownConversationMiddleware({ look, err, selfIds: () => [ownIdOf(api), ...send2meIds()] }),
        uploadWatchMiddleware(),
    ]);

    // --- zalo_get_messages ---
    tools.registerTool(
        "zalo_get_messages",
        {
            title: "Get Zalo Messages",
            description:
                "Read new incoming messages (DMs and groups) from the live buffer, oldest first, that this consumer has not marked read; call zalo_mark_read with the reply's `cursor` once handled (or pass it as `since`). To block: zalo_wait_for_message. " +
                'Each message: `msgId` (pass it as `msgId` or `quoteMsgId` to other tools), `threadId`, `threadType`, `senderId`, `senderName`, `senderDisplayName` (alias, else phonebook name, else contact name, else Zalo name, else display name, else uid), `text`, `timestamp` (ms), `type`, `readOnZalo`. A recall is `type` "undo" naming the recalled `msgId`. ' +
                SYSTEM_EVENTS_NOTE +
                "Returns `{ messages, cursor, hasMore }`.",
            inputSchema: z.object({
                allowUnknown: allowUnknownInput(),
                threadId: z.string().optional().describe("Only this conversation (omit for all)"),
                since: z
                    .number()
                    .int()
                    .min(0)
                    .default(0)
                    .describe("Previous reply's `cursor` (default: after your mark_read)"),
                limit: z.number().int().min(1).optional().describe("Max messages per call (omit for all)"),
                details: detailsInput(),
                consumer: consumerSchema,
                view: viewSchema,
            }),
        },
        async ({ threadId, since, limit, details, consumer }) => {
            try {
                if (isHiddenThread(threadId)) return err(HIDDEN_THREAD);
                // An explicit cursor is honored as given; 0 starts after what this consumer marked read.
                const from = since > 0 ? since : buffer.readCursor(consumer);
                const result = buffer.read(threadId, from, limit, { clientEvents: readsClientEvents(consumer) });
                // A system event (account_state, conversation_gone, group_gone, queue_overflow, session_expiring, session_renewed, storage_quota) is passed on as it is.
                const order = result.messages;
                const system = new Map(order.filter((m) => m?.system).map((m) => [m._cursor, m]));
                result.messages = order.filter((m) => !m?.system);
                // Enrich messages with thread name from cache
                if (nameCache) {
                    for (const msg of result.messages) {
                        const info = nameCache.get(msg.threadId);
                        if (info) msg.threadName = info.name;
                    }
                }
                // A Zalo Bot conversation is named by the store (a person's name, a group's name or "Bot group N").
                const botNames = botThreadNames(result.messages.map((m) => m.threadId));
                for (const msg of result.messages)
                    if (botNames.has(msg.threadId)) msg.threadName = botNames.get(msg.threadId);
                const dmIds = result.messages
                    .filter((m) => (nameCache?.get(m.threadId)?.type || buffer.getThreadType?.(m.threadId)) === "dm")
                    .map((m) => m.threadId);
                result.messages = namedMessages(result.messages, dmIds).messages;
                // Whether the human already read each one, from its
                // conversation's read watermark (src/core/read-state.js).
                const watermarks = new Map();
                const watermarkOf = (id) => {
                    if (!watermarks.has(id)) {
                        let st = null;
                        try {
                            st = getConvState(id);
                        } catch {
                            /* no cache: unknown */
                        }
                        watermarks.set(id, st?.lastReadMsgId ?? null);
                    }
                    return watermarks.get(id);
                };
                result.messages = result.messages.map((msg) => ({
                    ...msg,
                    readOnZalo: readOnZalo(msg.msgId, watermarkOf(String(msg.threadId))),
                }));
                if (system.size) {
                    const byCursor = new Map(result.messages.map((m) => [m._cursor, m]));
                    result.messages = order.map((m) => system.get(m._cursor) ?? byCursor.get(m._cursor));
                }
                result.messages = eventsView(result.messages);
                if (details) result.messages = withDetails(result.messages);
                return ok(result);
            } catch (e) {
                console.error("[mcp-tools] zalo_get_messages error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_send_message ---
    tools.registerTool(
        "zalo_send_message",
        {
            title: "Send Zalo Message",
            description:
                'Send to a Zalo conversation (`threadId`) one kind of content: `text`, `files`/`filePath`, `link` (preview card), `cardUserId` (contact card), `sticker` or `stickerId`, `gif`, `voiceUrl`/`voice`, `video`, `bankCard` or `qrTransfer`; with files, a link, a video or a QR, `text` is the caption. Text: real line breaks, never the two characters backslash and n; Markdown is converted unless `format: "plain"`; over 3000 bytes it is split into `parts`. Group mention: `@[userId]` (`@[-1]` is @All). Reply: `quoteMsgId`. `threadId: "me"` is My Documents. Returns `{ success, msgId, cliMsgId, threadType }`: keep `msgId` and `cliMsgId` for zalo_react and zalo_undo.',
            inputSchema: z
                .object({
                    allowUnknown: allowUnknownInput(),
                    threadId: z.string().describe("User id (DM) or group id; `me` = My Documents"),
                    clientId: z
                        .string()
                        .regex(CLIENT_ID_SHAPE)
                        .optional()
                        .describe("Your own id for this message: repeated within 24 h, it is never sent twice"),
                    text: z
                        .string()
                        .min(1)
                        .optional()
                        .describe(
                            "Real line breaks only. The caption when other content is given; `@[userId]` mentions",
                        ),
                    filePath: z
                        .string()
                        .min(1)
                        .optional()
                        .describe("A path on this server's machine (remote callers use `files`)"),
                    files: z
                        .array(fileItemSchema())
                        .min(1)
                        .max(50)
                        .optional()
                        .describe(
                            "Files/images: {fileId} (zalo_file upload), {url, name?}, {data, name, mimeType?} (base64, small) or a local path",
                        ),
                    captions: z.array(z.string()).optional().describe("One per photo, in `files` order"),
                    folder: z.boolean().optional().describe("Each .zip is a whole folder"),
                    link: z.string().url().optional().describe("URL sent as a link preview card"),
                    cardUserId: z.string().min(1).optional().describe("User id whose contact card to send"),
                    cardPhone: z.boolean().optional().describe("With `cardUserId`: with their phone number"),
                    sticker: z
                        .string()
                        .min(1)
                        .max(100)
                        .optional()
                        .describe("Keyword; sends the first matching sticker"),
                    stickerId: z
                        .string()
                        .regex(/^[1-9]\d{0,14}$/)
                        .optional()
                        .describe("One exact sticker, e.g. `sticker.stickerId` of a received one"),
                    gif: z
                        .object({
                            url: z.string(),
                            thumb: z.string(),
                            width: z.number(),
                            height: z.number(),
                            gifId: z.string().optional(),
                        })
                        .refine(
                            (g) => isGifAddress(g.url) && isGifAddress(g.thumb) && g.width > 0 && g.height > 0,
                            "`gif` is an entry of zalo_sticker `gifs`: https addresses and a size",
                        )
                        .optional()
                        .describe("A GIF as zalo_sticker `gifs` lists it"),
                    voiceUrl: z.string().url().optional().describe("Audio URL sent as a voice message"),
                    voice: fileItemSchema().optional().describe("AAC/M4A file sent as a voice message"),
                    video: z
                        .object({
                            source: z
                                .union([z.string().min(1), fileSourceSchema()])
                                .describe("mp4: a URL, or as in `files`"),
                            thumbnail: z
                                .union([z.string().min(1), fileSourceSchema()])
                                .describe("Its picture, likewise"),
                            durationMs: z.number().int().min(0).optional().describe("Length in ms"),
                            width: z.number().int().min(1).optional().describe("Width in px (default 1280)"),
                            height: z.number().int().min(1).optional().describe("Height in px (default 720)"),
                        })
                        .strict()
                        .optional()
                        .describe("Video with its thumbnail; `text` is the caption"),
                    bankCard: z
                        .object({
                            bank: z.string().min(1).describe("Bank short name (vcb, ocb, bidv) or BIN"),
                            accountNumber: z.string().min(1).max(40).describe("Account number"),
                            holderName: z.string().min(1).max(100).optional().describe("Account holder's name"),
                        })
                        .strict()
                        .optional()
                        .describe("Bank account card; zalo_bank 'banks' lists banks"),
                    qrTransfer: z
                        .object({
                            bank: z.string().min(1).describe("Bank short name (vcb, ocb, bidv) or BIN"),
                            accountNumber: z.string().min(1).max(40).describe("Account number"),
                            amount: z.number().int().min(1).optional().describe("Amount in VND"),
                            content: z.string().max(50).optional().describe("Transfer note, max 50 chars"),
                            template: z
                                .enum(["compact", "print", "qronly"])
                                .optional()
                                .describe("QR image style (default compact)"),
                        })
                        .strict()
                        .optional()
                        .describe("VietQR transfer image; `text` replaces its caption"),
                    threadType: z.enum(["dm", "group"]).optional().describe("Omit: the stored type"),
                    quoteMsgId: z.string().optional().describe("msgId of a cached message to quote (needs `text`)"),
                    quotePart: z
                        .object({ start: z.number().int().min(0), len: z.number().int().min(1) })
                        .optional()
                        .describe("Quote only these words of it (UTF-16 offsets)"),
                    format: z
                        .enum(["markdown", "plain"])
                        .optional()
                        .describe(
                            "markdown (default; also `{red}x{/red}`, orange, yellow, green, big, huge, small, underline) or plain (as written)",
                        ),
                    styles: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().min(0),
                                    len: z.number().int().min(0),
                                    st: z.string().min(1).max(100),
                                })
                                .strict(),
                        )
                        .max(2000)
                        .optional()
                        .describe(
                            "For an editor: `text`'s styles as zalo_get_history returns them (UTF-16 offsets; implies plain); codes: the zalo-messaging skill",
                        ),
                    mentions: z
                        .array(
                            z
                                .object({
                                    start: z.number().int().min(0),
                                    len: z.number().int().min(1),
                                    userId: z.string().regex(/^(-1|\d{1,20})$/),
                                })
                                .strict(),
                        )
                        .max(500)
                        .optional()
                        .describe(
                            'Who `text` tags in a group: each range covers "@Name"; userId -1 is @All (implies plain)',
                        ),
                    urgency: z
                        .enum(["normal", "important", "urgent"])
                        .optional()
                        .describe("Needs `text`; omit for normal"),
                    typedByOwner: z
                        .boolean()
                        .optional()
                        .describe("For a chat client: the owner typed this, so it may call an agent"),
                })
                .strict()
                .refine(
                    (val) => Boolean(val.text) || sendModes(val).length > 0,
                    `Provide text, or one of ${SEND_MODES.join(", ")}`,
                )
                .refine(
                    (val) => sendModes(val).length <= 1,
                    `Send one kind of content per call: ${SEND_MODES.join(", ")} cannot be combined`,
                )
                .refine(
                    (val) =>
                        !(
                            val.text &&
                            ["sticker", "stickerId", "gif", "voiceUrl", "voice", "bankCard"].includes(sendModes(val)[0])
                        ),
                    "A sticker, a GIF, a voice message or a bank card carries no text: send the text as its own message",
                )
                .refine(
                    (val) => !val.captions || val.captions.length <= (val.files?.length ?? 0) + (val.filePath ? 1 : 0),
                    "`captions` go with `files`, at most one for each",
                )
                .refine((val) => !val.folder || val.files || val.filePath, "`folder` goes with `files`")
                .refine(
                    (val) => !val.captions?.some((c) => Buffer.byteLength(c) > PHOTO_CAPTION_BYTES),
                    `A photo's caption is at most ${PHOTO_CAPTION_BYTES} bytes`,
                )
                .refine((val) => !val.quoteMsgId || quotable(val), `\`quoteMsgId\` ${TEXT_ONLY}`)
                .refine((val) => !val.quotePart || val.quoteMsgId, "`quotePart` goes with `quoteMsgId`")
                .refine(
                    (val) => !["important", "urgent"].includes(val.urgency) || quotable(val),
                    `\`urgency\` ${TEXT_ONLY}`,
                )
                .refine((val) => !val.cardPhone || Boolean(val.cardUserId), "cardPhone goes with cardUserId")
                .refine(
                    (val) => !(val.text && val.cardUserId),
                    "A contact card carries no text: send the text as its own message",
                )
                .refine(
                    (val) => !(val.format === "markdown" && (val.styles || val.mentions)),
                    '`styles` and `mentions` are ranges of the text as written: leave out format "markdown"',
                )
                .refine(
                    (val) =>
                        !(val.styles?.length || val.mentions?.length) ||
                        (val.text && CAPTIONED.includes(sendModes(val)[0])),
                    "`styles` and `mentions` need `text`: a message, or the caption of files, a video, a link or a QR",
                ),
        },
        // Tracked: with ownMyDocuments on, the echo of this send in My Documents is not handed back to the agent.
        trackAgentSend(
            async (
                {
                    threadId: threadIdIn,
                    text,
                    filePath,
                    files,
                    captions,
                    folder,
                    link,
                    cardUserId,
                    cardPhone,
                    sticker,
                    stickerId,
                    gif,
                    voiceUrl,
                    voice,
                    video,
                    bankCard,
                    qrTransfer,
                    threadType: threadTypeIn,
                    quoteMsgId,
                    quotePart,
                    urgency: urgencyIn,
                    format: formatIn,
                    styles: stylesIn,
                    mentions: mentionsIn,
                    allowUnknown = false,
                    forMsgId = null,
                    callId = null,
                    typedByOwner = false,
                },
                _extra,
                who = null,
                attempt = null,
                asked = { open: false },
            ) => {
                /** One message's answer: Zalo said what became of it. */
                const answered = async (answer) => {
                    const r = await answer;
                    asked.open = false;
                    return r;
                };
                // `me` (or the own uid) is My Documents, always a 1-1 -- resolved
                // before anything else reads the thread id, as `msg send me` is.
                const thread = actionThread(api, threadIdIn, threadTypeIn);
                if (thread.error) {
                    console.error("[mcp-tools] zalo_send_message refused:", thread.error);
                    return err(thread.error);
                }
                const { threadId, threadType } = thread;
                // Styles and mentions given as ranges (a chat client's editor): the text goes as it is, never converted.
                const given =
                    stylesIn || mentionsIn ? checkRanges(text, { styles: stylesIn, mentions: mentionsIn }) : null;
                if (given?.error) return err(`${given.error} Nothing was sent.`);
                // The caller's agent mark (src/mcp/agents.js), in front of every text and caption it sends here.
                const mark = who ? markOf(who, threadId, { forMsgId, callId }) : "";
                const marked = (t) => (mark ? putMark({ text: t || "" }, mark).text : t);
                // A caption is read as a text is (but for its numbers, which stay typed): its Markdown is converted, its `@[userId]` tokens become the names, and
                // the tags go with the media message (photo, link), or with the caption sent beside it, so every device,
                // the phones included, shows them. Mentions exist in groups only.
                const markdown = resolveSendFormat({ explicit: formatIn, fallback: "markdown" }) === "markdown";
                const captionOf = (t) => {
                    if (given) return putMark({ text: t || "", styles: given.styles, mentions: given.mentions }, mark);
                    const converted =
                        markdown && t ? markdownToZalo(t, { numbers: false }) : { text: t || "", styles: [] };
                    const expanded = expandMentions(converted.text, (uid) => cachedDisplayName(uid));
                    return putMark(
                        {
                            text: expanded.text,
                            styles: shiftStyles(converted.styles, expanded.edits),
                            mentions: Number(threadType) === THREAD_GROUP ? expanded.mentions : [],
                        },
                        mark,
                    );
                };
                // One rule for every caption, as Zalo has it: a caption has no styles, so styled words go out first as a
                // message of their own (split like any text), then the content without a caption. `wordsOut` holds what
                // Zalo answered for them: if the content then fails, the error says that they are out already. Beside files
                // they wait until those are uploaded (`beforeSend`), so an upload that breaks has sent nothing.
                let wordsOut = null;
                /** Before each message after the first: a person may have taken the conversation meanwhile. */
                const mayGoOn = () => heldMeanwhile(who, threadId, { forMsgId, callId });
                /** What comes right before the first message of a send that uploads: the upload may have taken long. */
                const firstly = (words) =>
                    router || words
                        ? {
                              beforeSend: async () => {
                                  mayGoOn();
                                  await words?.();
                              },
                          }
                        : {};
                /** Which of the call's files went out before a failure: their places among the files given, and their ids. */
                let filesOut = [];
                const sendWords = async (caption, first = {}) => {
                    const parts = splitMessage(caption, undefined, { later: laterMark(who) });
                    const answers = await sendParts(parts, (part, i) => {
                        if (i > 0) mayGoOn();
                        const message = {
                            msg: part.text,
                            ...(part.mentions.length > 0 && { mentions: part.mentions }),
                            ...(part.styles.length > 0 && { styles: part.styles }),
                            ...(i === 0 && first),
                        };
                        return asPart(i, parts.length, () =>
                            answered(api.sendMessage(message, threadId, Number(threadType))),
                        );
                    });
                    wordsOut = answers.map((r) => idsOfAnswer(r?.message ?? r));
                    mayGoOn();
                };
                /** The reply's `parts` when words went first: every message sent, in order. */
                const partsWith = (last) => (wordsOut ? { parts: [...wordsOut, idsOfAnswer(last)] } : {});
                // A group this account left or lost (src/core/group-exit.js): refused here, not at the server.
                const goneRefusal = sendRefusal(threadId);
                if (goneRefusal) return err(goneRefusal);
                if (given?.mentions.length) {
                    if (Number(threadType) !== THREAD_GROUP)
                        return err("`mentions` only work in a group: Zalo tags nobody in a DM. Nothing was sent.");
                    const uids = given.mentions.map((m) => m.uid);
                    const out = allowUnknown ? [] : await findNonMembers(api, ownIdOf(api), threadId, uids);
                    if (out.length)
                        return err(
                            `Not in this group: ${out.join(", ")} (\`mentions\`). zalo_get_group_members lists who is. Nothing was sent.`,
                        );
                }
                // The reply every non-text send shares: the new message's ids, as a text send reports them.
                const sentReply = (kind, result, more = {}) => {
                    const msgId = result?.msgId ?? result?.message?.msgId ?? null;
                    const cliMsgId = result?.cliMsgId ?? result?.message?.cliMsgId ?? null;
                    return ok({
                        success: true,
                        kind,
                        ...more,
                        msgId: msgId === null ? null : String(msgId),
                        ...(cliMsgId !== null && { cliMsgId: String(cliMsgId) }),
                        ...partsWith(result?.message ?? result),
                        threadType: threadTypeName(threadType),
                        ...(thread.notice && { threadId, notice: thread.notice }),
                    });
                };
                // 1 (important) or 2 (urgent), mapped exactly as `msg send --urgency` maps it; the session turns it into
                // the `metaData: {urgency}` Zalo sends. "normal" is no urgency at all.
                const urgency = urgencyIn ? urgencyLevel(urgencyIn) : null;
                // The quote `quoteMsgId` names, or why it cannot be one. Reported as this tool's own error rather than
                // Zalo's: "this kind can't be quoted" and "not cached, fetch the thread" are different problems, and an
                // agent can act on both.
                const quoteOf = async (warnings) => {
                    if (!quoteMsgId) return {};
                    const fail = (error) => {
                        console.error("[mcp-tools] zalo_send_message quote error:", error);
                        return { error };
                    };
                    // buildQuote needs `cliMsgId` and the `property` blob, which live only in the cached row's raw_data.
                    // A db that is not open reads as "not cached", whose message names the fix.
                    let row = null;
                    try {
                        row = getMessageForAction(quoteMsgId);
                    } catch (e) {
                        if (e?.code === "ROW_MAC") return fail(e.message);
                        console.error("[mcp-tools] cache unavailable for quote:", e.message);
                    }
                    const built = buildQuote(row, { msgId: quoteMsgId, threadId, part: quotePart });
                    if (built.error) return fail(built.error);
                    if (built.warning) warnings.push(built.warning);
                    // A sync-restored row's sender is a noised id that Zalo rejects with code 114, so resolve it rather
                    // than hand the caller a send that cannot land.
                    if (built.opaqueSender) {
                        const fixed = await resolveQuoteSender(built.quote, api);
                        if (fixed.error) return fail(fixed.error);
                        if (fixed.resolved) warnings.push(`Resolved the quoted message's sender: ${fixed.resolved}`);
                    }
                    return { quote: built.quote };
                };
                try {
                    // The kinds `msg sticker`, `send-voice`, `send-video`, `send-bank` and `send-qr-transfer` send,
                    // through the same session calls.
                    if (sticker || stickerId || gif || voiceUrl || cardUserId || bankCard) attempt?.expects(1);
                    if (sticker || stickerId) {
                        const stickerObj = stickerId
                            ? await fullSticker(api, { id: stickerId })
                            : await findSticker(api, sticker);
                        if (!stickerObj) return err(`No sticker found for "${sticker}".`);
                        return sentReply("sticker", await api.sendSticker(stickerObj, threadId, Number(threadType)), {
                            stickerId: String(stickerObj.id),
                        });
                    }
                    if (gif) return sentReply("gif", await api.sendGif(gif, threadId, Number(threadType)));
                    if (voiceUrl) {
                        return sentReply("voice", await api.sendVoice({ voiceUrl }, threadId, Number(threadType)));
                    }
                    if (voice) {
                        // A local voice file: uploaded as a file (Zalo gives its address back),
                        // then sent as a voice message from that address.
                        const out = await toolCtx.files.run([voice], "voice", async ([file]) => {
                            if (!VOICE_EXTS.has(voiceExtOf(file))) {
                                return err("A voice message is an .aac or .m4a file; nothing was sent.");
                            }
                            const up = (await api.uploadAttachment([file.path], threadId, Number(threadType)))?.[0];
                            if (!up?.fileUrl) return err("Zalo gave no address for the voice file; nothing was sent.");
                            const result = await api.sendVoice({ voiceUrl: up.fileUrl }, threadId, Number(threadType));
                            const msgId = result?.msgId ?? result?.message?.msgId ?? null;
                            toolCtx.files.consume([file], { msgIds: msgId ? [String(msgId)] : [], threadId });
                            return sentReply("voice", result);
                        });
                        return out.fileError ? err(out.fileError) : out;
                    }
                    if (video) {
                        // As `msg send-video`: a URL Zalo fetches, or a local file uploaded on this server's socket; a
                        // thumbnail likewise.
                        const isUrl = (v) => typeof v === "string" && /^https?:\/\//i.test(v);
                        const size = {
                            duration: video.durationMs,
                            width: video.width ?? 1280,
                            height: video.height ?? 720,
                        };
                        // A video's caption (its title) carries no mentions at Zalo: a caption that tags someone goes
                        // first as its own text, with the tags, and the video follows without one. So does a styled one.
                        const videoCaption = captionOf(text ?? "");
                        const captionApart = videoCaption.mentions.length > 0 || videoCaption.styles.length > 0;
                        const videoMsg = captionApart ? "" : videoCaption.text;
                        if (isUrl(video.source) && isUrl(video.thumbnail)) {
                            if (captionApart) await sendWords(videoCaption);
                            const result = await api.sendVideo(
                                {
                                    videoUrl: video.source,
                                    thumbnailUrl: video.thumbnail,
                                    msg: videoMsg,
                                    ...size,
                                },
                                threadId,
                                Number(threadType),
                            );
                            return sentReply("video", result);
                        }
                        if (isUrl(video.source)) {
                            return err(
                                "A video sent from a URL takes a thumbnail URL too; a thumbnail file goes with a video file " +
                                    "(give the video as {url} to have this server download and upload it).",
                            );
                        }
                        // The video and a thumbnail that is not a URL: paths for this call (a path, an upload, a
                        // download or inline bytes), removed afterwards.
                        const items = isUrl(video.thumbnail) ? [video.source] : [video.source, video.thumbnail];
                        const out = await toolCtx.files.run(items, "video", async ([file, thumb]) => {
                            const result = await api.sendVideoFile(
                                {
                                    file: file.path,
                                    msg: videoMsg,
                                    ...firstly(captionApart ? () => sendWords(videoCaption) : null),
                                    ...(thumb ? { thumbnailFile: thumb.path } : { thumbnailUrl: video.thumbnail }),
                                    ...size,
                                },
                                threadId,
                                Number(threadType),
                            );
                            // Sent: an uploaded video goes once its message is recorded, its thumbnail at once.
                            const msgId = result?.msgId ?? result?.message?.msgId ?? null;
                            toolCtx.files.consume([file], { msgIds: msgId ? [String(msgId)] : [], threadId });
                            if (thumb) toolCtx.files.consume([thumb], { needsRecord: false });
                            return sentReply("video", result);
                        });
                        return out.fileError ? err(out.fileError) : out;
                    }
                    if (bankCard || qrTransfer) {
                        const spec = bankCard || qrTransfer;
                        // A card and a QR resolve the bank with VietQR's list (live, kept a day), the alias table or the
                        // committed snapshot (src/core/bank-directory.js), as every bank task does.
                        const bin = (await resolveBank(spec.bank))?.bin;
                        if (!bin)
                            return err(
                                `Unknown bank: '${spec.bank}'. zalo_bank 'banks' lists the banks Zalo supports.`,
                            );
                        if (bankCard) {
                            const payload = { binBank: bin, numAccBank: bankCard.accountNumber };
                            if (bankCard.holderName) payload.nameAccBank = bankCard.holderName;
                            const result = await api.sendBankCard(payload, threadId, Number(threadType));
                            return sentReply("bank_card", result, { bank: bankName(bin) });
                        }
                        const qrPath = await generateQrTransferImage(
                            bin,
                            qrTransfer.accountNumber,
                            qrTransfer.amount,
                            qrTransfer.content,
                            qrTransfer.template ?? "compact",
                        );
                        if (!qrPath) return err("Could not generate the VietQR image; nothing was sent.");
                        try {
                            const caption = text
                                ? captionOf(text)
                                : { text: marked(qrTransferCaption(bin, { ...qrTransfer, bankName: bankName(bin) })) };
                            const apart = caption.styles?.length > 0;
                            const result = await api.sendMessage(
                                {
                                    msg: apart ? "" : caption.text,
                                    attachments: [qrPath],
                                    ...firstly(apart ? () => sendWords(caption) : null),
                                    ...(!apart && caption.mentions?.length > 0 && { mentions: caption.mentions }),
                                },
                                threadId,
                                Number(threadType),
                            );
                            const att = Array.isArray(result?.attachment) ? result.attachment[0] : result?.attachment;
                            return sentReply("qr_transfer", result?.message ?? att ?? result, {
                                bank: bankName(bin),
                            });
                        } finally {
                            try {
                                unlinkSync(qrPath);
                            } catch {
                                /* a temp file left behind is harmless */
                            }
                        }
                    }

                    if (cardUserId) {
                        const phoneNumber = cardPhone ? await cardPhoneOf(api, cardUserId) : null;
                        const result = await api.sendCard(
                            { userId: cardUserId, ...(phoneNumber && { phoneNumber }) },
                            threadId,
                            Number(threadType),
                        );
                        const messageId = result?.msgId ?? result?.message?.msgId ?? null;
                        const cliMsgId = result?.cliMsgId ?? result?.message?.cliMsgId ?? null;
                        return ok({
                            success: true,
                            kind: "card",
                            cardUserId,
                            ...(phoneNumber && { cardPhone: true }),
                            msgId: messageId,
                            ...(cliMsgId !== null && { cliMsgId: String(cliMsgId) }),
                            threadType: threadTypeName(threadType),
                            ...(thread.notice && { threadId, notice: thread.notice }),
                        });
                    }

                    if (link) {
                        const linkCaption = captionOf(text ?? "");
                        const apart = linkCaption.styles.length > 0;
                        if (apart) await sendWords(linkCaption);
                        const linkOpts =
                            !apart && (text || mark)
                                ? {
                                      link,
                                      msg: linkCaption.text,
                                      ...(linkCaption.mentions.length > 0 && { mentions: linkCaption.mentions }),
                                  }
                                : { link };
                        const result = await api.sendLink(linkOpts, threadId, Number(threadType));
                        const messageId = result?.msgId ?? result?.message?.msgId ?? null;
                        const cliMsgId = result?.cliMsgId ?? result?.message?.cliMsgId ?? null;
                        return ok({
                            success: true,
                            kind: "link",
                            link,
                            msgId: messageId,
                            ...(cliMsgId !== null && { cliMsgId: String(cliMsgId) }),
                            ...partsWith(result?.message ?? result),
                            threadType: threadTypeName(threadType),
                            ...(thread.notice && { threadId, notice: thread.notice }),
                        });
                    }

                    const rawFiles = [...(filePath ? [filePath] : []), ...(Array.isArray(files) ? files : [])];
                    // A reply or an urgency with files: a quote is a text of its own at Zalo, so the caption carries
                    // them as a text before the files. Built before anything is uploaded.
                    const fileWarnings = [];
                    const fileQuote = rawFiles.length > 0 ? await quoteOf(fileWarnings) : {};
                    if (fileQuote.error) return err(fileQuote.error);
                    const sendFiles = async (given) => {
                        // A photo or GIF over Zalo's size for one goes as a file (src/zalo/api/upload.js), in a file's place.
                        const most = photoLimit(sessionSettings(api).features?.sharefile).mb * 1024 * 1024;
                        const got = given.map((f) => (f.size > most ? { ...f, asFile: true } : f));
                        const absPaths = got.map((f) => f.path);
                        const caption = captionOf(text);
                        // A picture's own words: as typed, with the names of `@[userId]`; Zalo keeps no styles in them.
                        const own = got.map((f, i) => {
                            if (!captions?.[i]?.trim()) return null;
                            const named = expandMentions(captions[i], (uid) => cachedDisplayName(uid));
                            const mentions = Number(threadType) === THREAD_GROUP ? named.mentions : [];
                            return putMark({ text: named.text, styles: [], mentions }, mark);
                        });
                        const noCaption = got.findIndex(
                            (f, i) => own[i] && (f.asFile || !/\.(jpe?g|png|webp|gif)$/i.test(f.path)),
                        );
                        if (noCaption >= 0)
                            return err(
                                `File ${noCaption + 1} is no photo or goes as a file: it has no caption. Nothing was sent.`,
                            );
                        if (folder && got.some((f) => !/\.zip$/i.test(f.path)))
                            return err("`folder` goes with .zip files only. Nothing was sent.");
                        const first = {
                            ...(fileQuote.quote && { quote: fileQuote.quote }),
                            ...(urgency && { urgency }),
                        };
                        // One photo keeps a caption without styles; everything else sends the words first. The session
                        // does it, unless they are too long for one message.
                        const apart =
                            got.length > 1 ||
                            !PHOTO_FILE.test(got[0].path) ||
                            Boolean(own[0]) ||
                            got[0].asFile === true ||
                            caption.styles.length > 0 ||
                            Object.keys(first).length > 0;
                        const long = Boolean(caption.text) && apart && splitMessage(caption).length > 1;
                        const words = long ? { text: "", styles: [], mentions: [] } : caption;
                        // Which file each sent attachment is: files and photos in the order given, GIFs last
                        // (src/zalo/api/upload.js). An uploaded file goes once its own message is recorded; a file
                        // whose send failed is kept, so the caller can send it again with the same fileId.
                        const isGif = (f) => /\.gif$/i.test(f.path) && !f.asFile;
                        const order = [
                            ...got.map((f, i) => i).filter((i) => !isGif(got[i])),
                            ...got.map((f, i) => i).filter((i) => isGif(got[i])),
                        ];
                        const asFiles = got.filter((f) => f.asFile).map((f) => f.path);
                        const consumeSent = (rows) =>
                            (Array.isArray(rows) ? rows : rows ? [rows] : []).forEach((r, j) => {
                                const f = got[order[j]];
                                const id = r?.msgId ?? null;
                                if (f && id !== null) toolCtx.files.consume([f], { msgIds: [String(id)], threadId });
                            });
                        let result;
                        try {
                            result = await api.sendMessage(
                                {
                                    msg: words.text,
                                    attachments: absPaths.map((path, i) =>
                                        own[i]
                                            ? {
                                                  path,
                                                  caption: own[i].text,
                                                  ...(own[i].mentions.length > 0 && { mentions: own[i].mentions }),
                                              }
                                            : path,
                                    ),
                                    ...(asFiles.length > 0 && { asFiles }),
                                    ...(folder && { folders: absPaths }),
                                    ...firstly(long ? () => sendWords(caption, first) : null),
                                    ...(words.styles.length > 0 && { styles: words.styles }),
                                    ...(words.mentions.length > 0 && { mentions: words.mentions }),
                                    ...(!long && {
                                        ...((words.styles.length > 0 || urgency) && { captionApart: true }),
                                        ...first,
                                    }),
                                },
                                threadId,
                                Number(threadType),
                            );
                        } catch (e) {
                            if (e?.partial?.message) wordsOut = [idsOfAnswer(e.partial.message)];
                            const partial = e?.partial?.attachment ?? [];
                            consumeSent(partial);
                            filesOut = partial.map((r, j) => ({ index: order[j], ...idsOfAnswer(r) }));
                            if (partial.length && e instanceof Error) {
                                e.message +=
                                    ` (${partial.length} of ${got.length} file(s) went out before this; the uploads ` +
                                    "not sent are kept, so send those again with the same fileId)";
                            }
                            throw e;
                        }
                        consumeSent(result?.attachment);
                        const rawAtt = result?.attachment;
                        const attRows = rawAtt ? (Array.isArray(rawAtt) ? rawAtt : [rawAtt]) : [];
                        const sent = attRows
                            .filter((r) => (r?.msgId ?? null) !== null)
                            .map((r) => ({
                                msgId: String(r.msgId),
                                cliMsgId: (r.cliMsgId ?? null) === null ? null : String(r.cliMsgId),
                            }));
                        const messageId =
                            wordsOut?.[0].msgId ??
                            result?.message?.msgId ??
                            result?.msgId ??
                            (sent.length > 0 ? sent[0].msgId : null);
                        const cliMsgId =
                            (wordsOut ? wordsOut[0].cliMsgId : null) ??
                            result?.message?.cliMsgId ??
                            result?.cliMsgId ??
                            (sent.length > 0 ? sent[0].cliMsgId : null);
                        return ok({
                            success: true,
                            kind: "attachment",
                            // A path the caller gave comes back as it was resolved; anything else by its name.
                            files: got.map((f) => (f.from === "path" ? f.path : f.name)),
                            sent,
                            msgId: messageId,
                            ...(cliMsgId !== null && { cliMsgId: String(cliMsgId) }),
                            // The words that were too long for one message, in order.
                            ...(wordsOut && { parts: wordsOut }),
                            threadType: threadTypeName(threadType),
                            ...(thread.notice && { threadId, notice: thread.notice }),
                            ...(fileWarnings.length > 0 && { warnings: fileWarnings }),
                        });
                    };
                    if (rawFiles.length > 0) {
                        const out = await toolCtx.files.run(
                            rawFiles,
                            filePath && !files ? "filePath" : "files",
                            sendFiles,
                        );
                        return out.fileError ? err(out.fileError) : out;
                    }

                    if (!text) {
                        return err(`Provide text, or one of ${SEND_MODES.join(", ")}.`);
                    }

                    const warnings = [];

                    // `@[uid]` -> `@Display Name`, with the mention offsets measured
                    // on the string that comes out. A text given with its ranges has neither
                    // step: its tokens stay as typed.
                    // Markdown first, then mentions: a display name may itself contain `*` or `_`, whereas an
                    // `@[uid]` token contains no Markdown (the converter passes it through). The style ranges
                    // are counted before the names go in, so they move across the substitutions (`shiftStyles`).
                    const format = resolveSendFormat({ explicit: formatIn, fallback: "markdown" });
                    let unresolved = [];
                    const compose = (numbers) => {
                        const converted =
                            !given && format === "markdown"
                                ? markdownToZalo(text, { numbers })
                                : { text, styles: given?.styles ?? [] };
                        unresolved = [];
                        const expanded = given
                            ? { text, mentions: given.mentions, edits: [] }
                            : expandMentions(converted.text, (uid) => {
                                  const name = cachedDisplayName(uid);
                                  if (!name && uid !== ALL_MENTION_UID) unresolved.push(uid);
                                  return name;
                              });
                        return putMark(
                            {
                                text: expanded.text,
                                styles: shiftStyles(converted.styles, expanded.edits),
                                mentions: expanded.mentions,
                            },
                            mark,
                        );
                    };
                    const split = (message) => splitMessage(message, undefined, { later: laterMark(who) });
                    const markedText = withNumbers(compose, split);
                    const mentions = markedText.mentions;
                    const styles = markedText.styles;

                    // The session drops mentions outside a group, so a DM send would
                    // quietly arrive with the names as plain text and nobody tagged.
                    if (mentions.length > 0 && Number(threadType) !== THREAD_GROUP) {
                        warnings.push(
                            "Mentions only apply to group messages. This was sent with threadType " +
                                `${threadTypeName(threadType)}, so the names went out as plain text and nobody was tagged.`,
                        );
                    }

                    const { quote, error: quoteError } = await quoteOf(warnings);
                    if (quoteError) return err(quoteError);

                    // Never changes the text: it only tells the agent, in this reply, what it sent.
                    if (hasLiteralNewline(text)) warnings.push(LITERAL_NEWLINE_WARNING);

                    // Zalo refuses one oversized message (114 plain, 112 styled), so a long text goes out as Zalo sends
                    // it: split at 3000 bytes of text plus styles, in order, 300 ms apart. The quote and the urgency
                    // belong to the first part only.
                    const parts = split({ text: markedText.text, styles, mentions });
                    if (numberingRestarts(parts))
                        warnings.push(
                            "The text was split inside a numbered list: Zalo numbers each message from 1, so the numbers " +
                                "start again in the next part.",
                        );
                    const contentOf = (part, index) => {
                        const first = index === 0;
                        const extras =
                            part.mentions.length > 0 || part.styles.length > 0 || (first && (quote || urgency));
                        return extras
                            ? {
                                  msg: part.text,
                                  ...(part.mentions.length > 0 && { mentions: part.mentions }),
                                  ...(part.styles.length > 0 && { styles: part.styles }),
                                  ...(first && quote && { quote }),
                                  ...(first && urgency && { urgency }),
                              }
                            : part.text;
                    };

                    for (const w of warnings) console.error("[mcp-tools] zalo_send_message warning:", w);

                    attempt?.expects(parts.length);
                    const results = await sendParts(parts, (part, index) => {
                        if (index > 0) mayGoOn();
                        return asPart(index, parts.length, () =>
                            answered(api.sendMessage(contentOf(part, index), threadId, Number(threadType))),
                        );
                    });
                    const result = results[0];
                    const messageId = result?.message?.msgId ?? result?.msgId ?? null;
                    // `msg react`, `msg undo` and a later quote all key off cliMsgId,
                    // and it appears in no other output. Without it an agent cannot
                    // act on the message it just sent -- not even by shelling out.
                    const cliMsgId = result?.message?.cliMsgId ?? result?.cliMsgId ?? null;
                    return ok({
                        success: true,
                        msgId: messageId,
                        ...(cliMsgId !== null && { cliMsgId: String(cliMsgId) }),
                        threadType: threadTypeName(threadType),
                        // Only for `me`: the thread it really went to, which is
                        // what a later zalo_get_history names.
                        ...(thread.notice && { threadId, notice: thread.notice }),
                        // Only when it differs, so the common send keeps its shape:
                        // the agent wrote `@[123]` and needs to know what was sent.
                        ...(markedText.text !== text && { text: markedText.text }),
                        ...(mark && { mark }),
                        ...(styles.length > 0 && { formatted: styles.length }),
                        ...(unresolved.length > 0 && { unresolvedMentions: unresolved }),
                        // Only when it was split: every part's ids, in order (msgId/cliMsgId above are the first).
                        ...(parts.length > 1 && {
                            splitInto: parts.length,
                            parts: results.map((r) => {
                                const partId = r?.message?.msgId ?? r?.msgId ?? null;
                                const partCli = r?.message?.cliMsgId ?? r?.cliMsgId ?? null;
                                return {
                                    msgId: partId,
                                    ...(partCli !== null && { cliMsgId: String(partCli) }),
                                };
                            }),
                        }),
                        ...(warnings.length > 0 && { warnings }),
                    });
                } catch (e) {
                    console.error("[mcp-tools] zalo_send_message error:", e.message);
                    const said = withUserIdHint(e, threadId, threadType);
                    const before = wordsOut || filesOut.length || e?.sent?.length || e?.partial?.message;
                    // Certain only when nothing of the message went before the request that never left.
                    const nothing = neverSent(e) && !before && !e?.partial?.attachment?.length;
                    const why = nothing ? `SEND_NOT_STARTED: ${said}` : said;
                    // What went out before the failure is the agent's own all the same: its echo is not news to it.
                    const out = wordsOut ?? (e?.sent ?? []).map((r) => idsOfAnswer(r?.message ?? r));
                    attempt?.failed(e, out.length + filesOut.length);
                    const outIds = [...out, ...filesOut].flatMap((w) => [w.msgId, w.cliMsgId]).filter(Boolean);
                    if (outIds.length && !typedByOwner) {
                        buffer?.agentSends?.remember?.(outIds);
                        buffer?.sentBy?.record?.(outIds, who, threadId);
                    }
                    // The same as data, for a program that sends the rest again: `text` is "part" when only the first of
                    // several messages of words went, `unsure` when Zalo never said whether the one that failed did.
                    const wentOut = {
                        text: wordsOut ? true : out.length > 0 ? "part" : false,
                        files: filesOut,
                        unsure: e?.partial?.unsure ?? (asked.open && !isRefusal(e)),
                        ...(out.length > 0 && { parts: out }),
                    };
                    const fail = (words) =>
                        e?.partial?.began || wentOut.unsure || out.length + filesOut.length > 0
                            ? { ...err(words), structuredContent: { error: words, wentOut } }
                            : err(words);
                    if (!wordsOut)
                        return fail(
                            out.length
                                ? `${why} (went out: msgId ${out.map((w) => w.msgId ?? "unknown").join(", ")})`
                                : why,
                        );
                    const ids = wordsOut.map((w) => w.msgId ?? "unknown").join(", ");
                    return fail(
                        `${why} (the text went out before this as its own message, msgId ${ids}: send only the rest again, without the text)`,
                    );
                }
            },
        ),
    );

    // --- zalo_list_threads ---
    tools.registerTool(
        "zalo_list_threads",
        {
            title: "List Zalo Threads",
            description:
                "Conversations with messages since this server started (the live buffer), with this consumer's `unread` count and `readState`. All: zalo_list_conversations; by name: zalo_search_threads.",
            inputSchema: z.object({
                type: z.enum(["group", "dm", "all"]).default("all").describe("dm, group or all"),
                consumer: consumerSchema,
            }),
        },
        async ({ type, consumer }) => {
            try {
                // Unread is per consumer: after what this consumer marked read.
                const stats = withoutHidden(buffer.getStats(buffer.readCursor(consumer)), hiddenSet(), hiddenMode());
                // A Zalo Bot conversation's person has a bot-scoped id: named from the store, never looked up.
                const dmIds = stats
                    .filter((t) => buffer.getThreadType(t.threadId) === "dm" && !isBotId(t.threadId))
                    .map((t) => String(t.threadId));
                const dmNames = new Map(dmIds.map((id) => [id, storedUserName(id)]));
                askNames(api, dmIds, { stateFile: parkedNames() });
                const botNames = botThreadNames(stats.map((t) => t.threadId));
                const reads = readStatesOf(
                    api,
                    stats.map((t) => String(t.threadId)),
                );
                // Enrich each stat entry with threadType, thread name and read state
                const gone = goneGroupMap();
                const enriched = stats.map((t) => {
                    const threadType = buffer.getThreadType(t.threadId) ?? "unknown";
                    const cached = nameCache?.get(t.threadId);
                    return {
                        ...t,
                        threadType,
                        name:
                            dmNames.get(String(t.threadId))?.name ??
                            cached?.name ??
                            botNames.get(String(t.threadId)) ??
                            null,
                        ...(cached?.memberCount !== undefined && { memberCount: cached.memberCount }),
                        readState: describeReadState(reads.get(String(t.threadId))),
                        // Left, removed, blocked or disbanded (src/core/group-exit.js); sends to it are refused.
                        ...goneFields(gone.get(String(t.threadId)) ?? null),
                    };
                });
                const filtered = type === "all" ? enriched : enriched.filter((t) => t.threadType === type);
                return ok({ threads: filtered, total: filtered.length });
            } catch (e) {
                console.error("[mcp-tools] zalo_list_threads error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_search_threads ---
    tools.registerTool(
        "zalo_search_threads",
        {
            title: "Search Zalo Threads",
            description:
                "Find conversations by name (fuzzy; ignores case and accents) among cached contacts and groups, to get a `threadId`. By phone or username use zalo_lookup_user.",
            inputSchema: z.object({
                query: z.string().min(1).describe("Name to search (fuzzy)"),
                members: z.boolean().optional().describe("Also groups by a member's name"),
                type: z.enum(["group", "dm", "all"]).default("all").describe("dm, group or all"),
                limit: z.number().int().min(1).optional().describe("Max results (omit for all)"),
            }),
        },
        async ({ query, type, limit, members }) => {
            try {
                if (!nameCache?.ready) {
                    return err("Thread name cache not initialized yet. Try again shortly.");
                }
                // By the names the store holds now (an alias set a moment ago): no request, however many friends.
                nameCache.relabelUsers?.();
                // Over-fetch by the hidden count, so a left-out conversation does not shorten the list. The account's
                // Zalo Bot conversations (`zb:`, named in the store) are found by name too.
                const over = limit ? limit + hiddenIds().length : null;
                const botHits = buffer?.bots
                    ? matchThreads(cached(() => getBotThreads()) ?? new Map(), query, type)
                    : [];
                const all = withoutHidden(
                    [
                        ...nameCache.search(query, type, over),
                        ...botHits,
                        ...(members && type !== "dm" ? groupsByMember(nameCache, query) : []),
                    ],
                    hiddenSet(),
                    hiddenMode(),
                );
                const results = limit ? all.slice(0, limit) : all;
                return ok({ results, total: results.length });
            } catch (e) {
                console.error("[mcp-tools] zalo_search_threads error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_mark_read ---
    tools.registerTool(
        "zalo_mark_read",
        {
            title: "Mark Zalo Messages Read",
            description:
                "Mark this consumer's messages read up to `cursor` (from zalo_get_messages or zalo_wait_for_message) so they are not returned again. Only moves this consumer's cursor: nothing is marked read on Zalo.",
            inputSchema: z.object({
                cursor: z.number().int().min(0).describe("`cursor` of the last read or wait"),
                consumer: consumerSchema,
            }),
        },
        async ({ cursor, consumer }) => {
            try {
                const marked = buffer.markRead(cursor, consumer);
                return ok({ success: true, marked, readCursor: buffer.readCursor(consumer) });
            } catch (e) {
                console.error("[mcp-tools] zalo_mark_read error:", e.message);
                return err(e.message);
            }
        },
    );

    /**
     * The page of a group (or My Documents) before a time, where the cache runs out: as when a person scrolls up past
     * the oldest message held, one page is asked of Zalo, stored, and read back from the cache.
     */
    async function olderPage({ threadId, threadType, limit, before, details, cached }) {
        // One stage at a time on this account, as for every other history fetch.
        const release = stageLock ? stageLock.tryAcquire("history") : () => {};
        let older = null;
        let failed = null;
        if (release) {
            try {
                older = await fetchOlder(api, threadId, threadType, { before });
            } catch (e) {
                failed = e.message;
            } finally {
                release();
            }
        } else {
            failed = `A ${stageLock.current("history")?.stage || "sync"} stage is running on this socket. Try again when it finishes.`;
        }
        // What the cache holds is still an answer.
        if (failed && !cached) throw new Error(failed);
        const floor = Number.isFinite(limit) ? (holeBelow(threadId, before)?.to.ts ?? null) : null;
        const page = (older?.added || older?.filled || older?.refused
            ? cacheHistory(threadId, limit, before, nameCache, accountIds(api), details, floor)
            : cached) ?? {
            threadId: String(threadId),
            source: "cache",
            count: 0,
            messages: [],
            cursor: before,
            hasMore: false,
        };
        Object.assign(page, namedPage(page.messages, threadType === THREAD_USER ? [threadId] : []));
        const gap = gapNote(threadId, page.cursor, before);
        page.hasMore = page.hasMore || failed !== null || older.hasMore;
        if (older?.end === "withheld") page.filtered = true;
        const note = failed
            ? `Older messages could not be read from Zalo: ${failed}`
            : older.end === "withheld"
              ? "Zalo serves a conversation's messages only since this login; older ones are withheld. `zalo-agent " +
                "sync` restores them from the owner's phone (it asks for a tap)."
              : older.end === "kept-out"
                ? "Nothing new came: Zalo's older messages are ones this device already holds or no longer keeps (the " +
                  "conversation was deleted here, or the storage rules purged them)."
                : older.end === "none"
                  ? "Zalo has no older messages of this conversation."
                  : page.count === 0
                    ? "Nothing from before that time yet: call again with the same `before` to go further back."
                    : null;
        if (gap || note) page.note = [gap, note].filter(Boolean).join(" ");
        return page;
    }

    /**
     * A period of a conversation, a page at a time from its oldest message. Where others may be missing between two stored
     * ones (src/core/history-holes.js), one page is asked of Zalo, stored, and read back from the cache: as when a person
     * scrolls down from an old message they went to.
     */
    async function rangePage({ threadId, threadType, since, until, limit, details }) {
        const read = (to) =>
            cacheHistoryRange(threadId, { since, until: to, limit, details }, nameCache, accountIds(api));
        const holeHere = () => {
            if (!Number.isFinite(limit) || !hasStore(api, threadId, threadType)) return null;
            const h = holeAbove(threadId, since);
            return h && (until === null || until > h.from.ts) ? h : null;
        };
        let hole = holeHere();
        let page = read(hole ? hole.from.ts : until);
        let failed = null;
        if (hole && !page.hasMore && page.count < limit) {
            const release = stageLock ? stageLock.tryAcquire("history") : () => {};
            if (release) {
                try {
                    // Again when what came has the very time this page starts after: the next would start there too.
                    for (let i = 0; hole && (i === 0 || (i < 3 && !page.count)); i++) {
                        await fetchNewer(api, threadId, threadType, hole);
                        hole = holeHere();
                        page = read(hole ? hole.from.ts : until);
                    }
                } catch (e) {
                    failed = e.message;
                } finally {
                    release();
                }
            } else {
                failed = `A ${stageLock.current("history")?.stage || "sync"} stage is running on this socket. Try again when it finishes.`;
            }
            if (failed && !page.count) {
                const said = `The messages that follow could not be read from Zalo: ${failed}`;
                throw Object.assign(new Error(said), { notTheCache: true });
            }
        }
        // The last page answers for the whole rest of the period, also with no message in it.
        const goesOn = hole || page.hasMore;
        const to = goesOn ? (page.messages.at(-1)?.timestamp ?? 0) : (until ?? Infinity);
        const gap = gapNote(threadId, since === null ? 0 : since - 1, to);
        if (!hole) return gap ? Object.assign(page, { note: gap }) : page;
        page.until = until;
        if (!page.hasMore) {
            page.hasMore = true;
            page.nextSince = Math.max(since ?? 0, hole.from.ts + 1);
        }
        const note = failed && `The messages that follow could not be read from Zalo: ${failed}`;
        if (gap || note) page.note = [gap, note].filter(Boolean).join(" ");
        else delete page.note;
        return page;
    }

    /**
     * One page of a conversation's gallery (src/core/gallery.js) as zalo_get_history answers it: messages with their
     * details, newest first. `store: false` reads only what is stored (a Zalo Bot's conversation); `details` also says who
     * gave a reaction.
     */
    async function galleryAnswer(threadId, threadType, q, { store = true, stored = false, details: who = false } = {}) {
        const page = await galleryPage(store ? api : null, { ...q, threadId, threadType }, { stageLock, stored });
        const cloudOwnId = cloudOwner(ownIdOf(api));
        const messages = readTogether(() =>
            page.items.map((item) => {
                const { row, details, ...onlyThere } = item;
                return { ...(row ? cachedHistoryRow(row, cloudOwnId, true, accountIds(api)) : onlyThere), ...details };
            }),
        );
        const { failed } = page;
        const note = [
            holesNote(page.passed),
            failed &&
                `Older items could not be read from Zalo: ${failed.message}. The stored ones are complete so far.`,
        ].filter(Boolean);
        return {
            threadId: String(threadId),
            threadType: threadTypeName(threadType),
            source: "cache",
            gallery: q.kind,
            count: messages.length,
            ...namedPage(
                withReactions(messages, { details: who, ownId: ownIdOf(api) }),
                threadType === THREAD_USER ? [threadId] : [],
            ),
            // Pass `cursor` back as `lastMsgId` for the next page, also after an empty one while `hasMore`.
            cursor: page.cursor,
            hasMore: page.hasMore,
            ...(page.end && { end: page.end }),
            ...(failed && { retryAfterMs: failed.retryAfterMs }),
            ...(note.length > 0 && { note: note.join(" ") }),
        };
    }

    // --- zalo_get_history ---
    tools.registerTool(
        "zalo_get_history",
        {
            title: "Get Zalo Message History",
            description:
                "Messages of one conversation: the local cache first, else Zalo (a group's message store; a DM only with `scan`). Page with `limit` and `before` (cache) or `lastMsgId` (server), or pick a period with `since`/`until`/`last` (cache only; page with `nextSince`). `filtered: true`: older messages need `zalo-agent sync` (owner's phone). Messages carry `msgId`, `senderId`, `senderDisplayName` (alias, else phonebook name, else contact name, else Zalo name, else display name, else uid), `text`, `timestamp`, `type` and, where they have them, `reactions`, `voice`, `fileSize`, `sticker`, `styles` (then `markdown`: the text with its lists and styles), `forwarded`, `urgency`, `expiresAt`. Text search: zalo_search_messages.",
            inputSchema: z.object({
                allowUnknown: allowUnknownInput(),
                threadId: z.string().describe("User id (DM) or group id; `me` = My Documents"),
                threadType: z.enum(["dm", "group"]).optional().describe("Omit: the stored type"),
                limit: z.number().int().min(1).optional().describe("Page size (omit for all)"),
                scan: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe("Server path, empty cache: how many old socket messages to scan"),
                lastMsgId: z.string().optional().nullable().describe("Server path or `gallery`: previous `cursor`"),
                before: z.number().int().positive().optional().describe("Older than this epoch ms (previous `cursor`)"),
                since: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .describe("At or after this epoch ms (or previous `nextSince`)"),
                until: z.number().int().positive().optional().describe("At or before this epoch ms"),
                last: z.string().optional().describe("Period ending now: 12h, 7d, 2w, 3m, 1y"),
                around: z.string().optional().describe("Messages on both sides of this msgId (`limit` in all, 50)"),
                gallery: z
                    .enum(GALLERIES)
                    .optional()
                    .describe("Only these, newest first, 50 a page (`scan` 0: stored ones only)"),
                senderId: z.string().optional().describe("With `gallery`: sender"),
                query: z.string().optional().describe("With `gallery`: file name, link title or host"),
                ext: z.array(z.string()).optional().describe("With `gallery`: file types, e.g. pdf"),
                details: detailsInput(),
            }),
        },
        async (
            {
                threadId: threadIdIn,
                threadType: threadTypeInRaw,
                limit: limitIn,
                scan,
                lastMsgId,
                before,
                since,
                until,
                last,
                around,
                gallery,
                senderId,
                query,
                ext,
                details = false,
            },
            ctx,
        ) => {
            // `me`, or the account's own uid, is My Documents (its threadId is loginInfo.send2me_id), as for a send.
            const self = selfThread(api, threadIdIn, threadTypeInRaw);
            if (self?.error) return err(self.error);
            const threadId = self ? self.threadId : threadIdIn;
            const threadTypeIn = self ? "dm" : threadTypeInRaw;
            if (isHiddenThread(threadId)) return err(HIDDEN_THREAD);
            const threadType = resolveThreadType(threadId, threadTypeIn);
            if (gallery !== undefined) {
                if (before !== undefined || around !== undefined || scan) {
                    return err(
                        "`gallery` goes with `limit`, `lastMsgId`, `senderId`, `query`, `ext` and a period only.",
                    );
                }
                try {
                    const from = last !== undefined ? parsePeriod(last) : (since ?? null);
                    return ok(
                        await galleryAnswer(
                            threadId,
                            threadType,
                            {
                                kind: gallery,
                                limit: limitIn,
                                cursor: lastMsgId,
                                senderId,
                                since: from,
                                until: until ?? null,
                                query,
                                ext,
                            },
                            { stored: scan === 0, details },
                        ),
                    );
                } catch (e) {
                    return err(e.message);
                }
            }
            // No limit: every message. A limit is a page.
            const limit = limitIn ?? Infinity;
            if (around !== undefined) {
                if ([since, until, last, before].some((v) => v !== undefined) || lastMsgId || scan) {
                    return err("`around` goes with `limit` and `details` only.");
                }
                const count = limitIn ?? AROUND_LIMIT;
                // Zalo's store first, as Zalo jumps to an old message: the cache may hold that message and not its
                // neighbors. What the store does not serve is still answered from the cache. `scan` 0: the cache only.
                let failed = null;
                const release = scan === 0 ? null : stageLock ? stageLock.tryAcquire("history") : () => {};
                if (release) {
                    try {
                        await fetchAndCacheHistory(api, threadId, threadType, { limit: count, aroundMsgId: around });
                    } catch (e) {
                        failed = e.message;
                    } finally {
                        release();
                    }
                }
                try {
                    const page = cachedAround(threadId, around, count);
                    if (!page) {
                        const missing = `Message ${around} of this conversation is not cached`;
                        // Asked only whether it is here: that it is not is an answer.
                        if (scan === 0) {
                            return ok({
                                threadId: String(threadId),
                                threadType: threadTypeName(threadType),
                                source: "cache",
                                around: String(around),
                                count: 0,
                                messages: [],
                                hasMore: false,
                                hasNewer: false,
                                note: `${missing}.`,
                            });
                        }
                        return err(
                            `${failed ? "" : "MESSAGE_NOT_FOUND: "}${missing}${failed ? ` (${failed})` : ""}, and ` +
                                "Zalo did not return it. `zalo-agent sync` restores older ones from the owner's phone.",
                        );
                    }
                    const cloudOwnId = cloudOwner(ownIdOf(api));
                    const messages = withReactions(
                        page.rows.map((m) => cachedHistoryRow(m, cloudOwnId, details, accountIds(api))),
                        { details, ownId: ownIdOf(api) },
                    );
                    withReceipts(messages, { threadId, ownId: ownIdOf(api), details });
                    const info = nameCache?.get(String(threadId));
                    if (info) for (const m of messages) m.threadName = info.name;
                    // Also where the page ends at such a place.
                    const [first, last] = [page.rows[0], page.rows.at(-1)].map((r) => Number(r.timestamp));
                    const gap = gapNote(threadId, first - 1, last + 1);
                    // Zalo may have older ones than the oldest held: `before` asks for them.
                    const askable =
                        !page.hasOlder &&
                        mayHaveOlder(api, threadId, threadType, { before: Number(page.rows[0].timestamp) });
                    return ok({
                        threadId: String(threadId),
                        threadType: threadTypeName(threadType),
                        source: "cache",
                        around: String(around),
                        count: messages.length,
                        ...namedPage(messages, threadType === THREAD_USER ? [threadId] : []),
                        // Older ones: `before` with the first timestamp; newer ones: `since` with the last.
                        hasMore: page.hasOlder,
                        hasNewer: page.hasNewer,
                        ...(askable && { olderOnZalo: true }),
                        ...(gap && { note: gap }),
                    });
                } catch (e) {
                    return err(`The local cache could not be read: ${e.message}`);
                }
            }
            if (since !== undefined || until !== undefined || last !== undefined) {
                if (before !== undefined || lastMsgId) {
                    return err("Use either a period (`since`, `until`, `last`) or `before`/`lastMsgId`, not both.");
                }
                let from;
                try {
                    from = last !== undefined ? parsePeriod(last) : (since ?? null);
                } catch (e) {
                    return err(e.message);
                }
                const to = until ?? null;
                if (from !== null && to !== null && from > to) return err("`since` is after `until`.");
                try {
                    const page = await rangePage({ threadId, threadType, since: from, until: to, limit, details });
                    page.threadType = threadType === THREAD_USER ? "dm" : "group";
                    Object.assign(page, namedPage(page.messages, threadType === THREAD_USER ? [threadId] : []));
                    return ok(page);
                } catch (e) {
                    return err(e.notTheCache ? e.message : `The local cache could not be read: ${e.message}`);
                }
            }
            // The newest page is the conversation being opened: a group nobody could write in is read again beside it,
            // so that this ends here when it ended on Zalo.
            if (before === undefined && !lastMsgId && threadType !== THREAD_USER && takeFrozenRead(threadId)) {
                readGroupAgain(api, threadId, { ownId: ownIdOf(api) || null });
            }
            try {
                // The cache is the better source and usually the only one that
                // answers: Zalo returns an empty set for the socket history
                // request on current accounts, while the cache holds whatever
                // the listener saw and whatever a transfer sync restored.
                // A page of them ends where others may be missing (src/core/history-holes.js).
                const hole = Number.isFinite(limit) && !lastMsgId ? holeBelow(threadId, before ?? null) : null;
                const floor = hole ? hole.to.ts : null;
                const cached = cacheHistory(threadId, limit, before, nameCache, accountIds(api), details, floor);
                const gap = cached && gapNote(threadId, cached.cursor, before ?? Infinity);
                if (gap) cached.note = gap;
                // A page cut short at a hole goes on there as well.
                const full = cached && cached.count >= limit;
                // Zalo keeps the messages of a group and of My Documents: whether older ones than the cache holds
                // may be had there.
                let askable = false;
                let store = !full && hasStore(api, threadId, threadType);
                try {
                    askable = store && mayHaveOlder(api, threadId, threadType, { before: before ?? null });
                } catch {
                    store = false; // no db open in this process: nothing to page from or store into
                }
                if (store && before !== undefined && !scan && !lastMsgId) {
                    return ok(await olderPage({ threadId, threadType, limit, before, details, cached }));
                }
                if (cached) {
                    // The newest page is the conversation being opened: its person's profile is read again beside
                    // it when it is old, as Zalo does.
                    const dm = threadType === THREAD_USER ? [threadId] : [];
                    const opened = before === undefined ? (dm[0] ?? null) : null;
                    Object.assign(cached, namedPage(cached.messages, dm, { opened }));
                    if (askable) cached.olderOnZalo = true;
                    return ok(cached);
                }

                // Nothing cached: ask Zalo through the one shared fetch `listen`'s
                // daemon uses for `msg history` (src/core/history-fetch.js): a
                // group's cloud-message store first, then the socket stream, and
                // what comes back is cached insert-if-absent — this server is the
                // account's db writer. It used to be a hand-rolled socket loop that
                // never asked a group's store and cached nothing (triage M6).
                // One stage at a time on this socket: a sync stage beside a scan
                // lost the socket once, and an AI client should hear "busy" now
                // rather than wait minutes behind a restore.
                const release = stageLock ? stageLock.tryAcquire("history") : () => {};
                if (!release) {
                    const busy = stageLock.current("history");
                    return err(
                        `A ${busy?.stage || "sync"} stage is running on this socket. Try again when it finishes.`,
                    );
                }
                let fetched;
                try {
                    const progress = progressOf(ctx);
                    fetched = await fetchAndCacheHistory(api, threadId, threadType, {
                        limit: Number.isFinite(limit) ? limit : null,
                        signal: ctx?.mcpReq?.signal,
                        ...(progress && { onProgress: (p) => progress(null, null, p?.detail ?? p?.phase ?? "") }),
                        // The socket scan is opt-in, as `msg history --scan`.
                        ...(scan && { scanLimit: scan }),
                        fromMsgId: lastMsgId || null,
                    });
                } finally {
                    release();
                }

                const allMessages = fetched.frames.map((f) => {
                    const d = f.data || {};
                    // The text and the type a cached row of the same message has.
                    const info = classifyLiveMessage(d);
                    const timestamp = d.ts ? Number(d.ts) : null;
                    const row = { type: info.type, text: info.text, timestamp, raw_data: info.raw };
                    const shown = {
                        msgId: d.msgId,
                        cliMsgId: d.cliMsgId ? String(d.cliMsgId) : undefined,
                        threadId: f.threadId,
                        senderId: d.uidFrom || null,
                        ...senderNameFields(d.uidFrom, d.dName),
                        text: info.text,
                        timestamp,
                        type: info.type,
                        replyTo: resolveReplyTo(quotedReply(d.quote), f.threadId),
                        ...messageExtras(row),
                    };
                    return details ? addDetails(shown, row) : shown;
                });
                withReceipts(withReactions(allMessages, { details, ownId: ownIdOf(api) }), {
                    threadId,
                    ownId: ownIdOf(api),
                    details,
                });

                // Sort oldest first; the oldest message is where the next page starts.
                allMessages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
                const cursor = allMessages.length ? String(allMessages[0].msgId) : lastMsgId || null;

                // Enrich with thread name
                if (nameCache) {
                    const info = nameCache.get(threadId);
                    if (info) {
                        for (const msg of allMessages) msg.threadName = info.name;
                    }
                }

                return ok({
                    threadId,
                    threadType: threadType === 0 ? "dm" : "group",
                    source: "server",
                    // Which Zalo path answered: a group's cloud-message store, or the socket stream.
                    via: fetched.source,
                    count: allMessages.length,
                    ...namedPage(allMessages, threadType === THREAD_USER ? [threadId] : []),
                    cursor,
                    hasMore: Boolean(fetched.more) || (fetched.source === "socket" && allMessages.length >= limit),
                    filtered: fetched.filtered === true,
                    ...(fetched.source === "none" && threadType === THREAD_USER
                        ? {
                              note:
                                  (before === undefined
                                      ? "Nothing is cached for this conversation"
                                      : "Nothing older of this conversation is cached") +
                                  ", and Zalo keeps no server history for a " +
                                  "1-1 conversation. `scan` asks the socket's old-message stream; `zalo-agent sync` " +
                                  "restores from the owner's phone (it asks for a tap).",
                          }
                        : fetched.filtered || allMessages.length === 0
                          ? {
                                note:
                                    "Zalo serves a conversation's messages only since this login; older ones are " +
                                    "withheld. `zalo-agent sync` restores them from the owner's phone (it asks for a " +
                                    "tap), and zalo_get_history then reads them from the cache.",
                            }
                          : {}),
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_get_history error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_view_media ---
    const mediaConfig = config.media || {};
    /** The account the cached media is sealed for (its folder holds the keyring). */
    const mediaScope = () => scopeOfDir(accountDir || getAccountDir(String(ownIdOf(api) ?? "")));
    tools.registerTool(
        "zalo_view_media",
        {
            title: "View Zalo Media",
            description:
                "Get a received photo, sticker, voice message, video or file (downloaded first if needed). `deliver`: inline (image/audio content, about 5 MB max), link (`url`, 10 minutes, may need this server's Authorization) or tempfile (`path`, only for a client on this server's machine); default per server config.",
            inputSchema: z.object({
                msgId: z.string().describe("msgId of a media message (from zalo_get_messages or zalo_get_history)"),
                threadId: z.string().optional().describe("Only this conversation (omit for all)"),
                allowUnknown: allowUnknownInput(),
                deliver: z
                    .enum(["inline", "link", "tempfile"])
                    .optional()
                    .describe("inline, link or tempfile (omit for the server default)"),
                size: z
                    .enum(["thumb", "standard"])
                    .optional()
                    .describe("thumb: small picture; standard: not the HD one"),
                open: z.boolean().optional().describe("Also open it in this machine's viewer (local stdio only)"),
            }),
        },
        async ({ msgId, threadId, deliver, size, open }) => {
            try {
                // The cached row is authoritative: it records where a fetched
                // file actually landed, so a message that arrived before this
                // process started is still openable. The buffer is only a
                // fallback for a thread id.
                let row = null;
                try {
                    row = readTogether(() => getMessageForAction(msgId));
                } catch (e) {
                    if (e?.code === "ROW_MAC") return err(e.message);
                    console.error("[mcp-tools] cache unavailable:", e.message);
                }
                const buffered = buffer.read(threadId, 0).messages.find((m) => m.msgId === msgId) || null;
                if (!row && !buffered) return err(`Message ${msgId} not found in cache or buffer`);
                const kind = String(row?.type || buffered?.type || "");
                const msgThread = row?.threadId ?? buffered?.threadId ?? threadId ?? null;
                // A hidden chat's media is left out like its messages: no inline content, no link, no copy.
                if (isHiddenThread(msgThread)) return err(HIDDEN_THREAD);

                const accountId = String(ownIdOf(api) ?? "");
                const policy = resolveMediaDelivery({ config, accountId: accountId || undefined });
                const stdio = server?.statelessHttp !== true;
                const choose = (size, mime, requested = deliver ?? null) =>
                    chooseDelivery({
                        kind,
                        size,
                        mime,
                        requested,
                        open,
                        policy,
                        stdio,
                        clientLoopback: server?.clientLoopback === true,
                    });

                // A sticker is not downloaded with the messages: its picture is fetched now, shown inline and not kept.
                if (kind === "sticker" && !row?.localPath) {
                    const sticker = await stickerPicture(api, row, buffered);
                    if (sticker.error) return err(sticker.error);
                    let pick = choose(sticker.bytes.length, sticker.mime);
                    // Asked for as a link or a file, there is none to give: the picture itself answers, where inline is allowed.
                    if (!pick.error && pick.mode !== "inline" && deliver && deliver !== "inline") {
                        const inline = choose(sticker.bytes.length, sticker.mime, "inline");
                        if (!inline.error) pick = inline;
                    }
                    if (pick.error) return err(pick.error);
                    if (pick.mode !== "inline") {
                        return err(
                            "A sticker is not stored on this server, so it can only be sent inline" +
                                (pick.notes.length ? ` (${pick.notes.join("; ")})` : "") +
                                ".",
                        );
                    }
                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    success: true,
                                    msgId,
                                    mediaType: kind,
                                    delivery: "inline",
                                    mimeType: sticker.mime,
                                    size: sticker.bytes.length,
                                }),
                            },
                            inlineContent(sticker.bytes, kind, sticker.mime),
                        ],
                    };
                }

                if (row && !row.has_attachment && !buffered?.attachment?.url) {
                    return err(`Message ${msgId} has no media attachment`);
                }

                // The small picture Zalo serves beside a photo, video or file: fetched now, not kept, the media itself
                // left where it is.
                if (size === "thumb") {
                    const thumb = await fetchThumb(messageAttachment(row, buffered), {
                        api,
                        maxBytes: policy.inlineMaxBytes,
                    });
                    if (thumb.error) return err(thumb.error);
                    const reply = {
                        success: true,
                        msgId,
                        mediaType: kind || null,
                        delivery: "inline",
                        mimeType: thumb.mime,
                        size: thumb.bytes.length,
                        thumb: true,
                    };
                    return {
                        content: [
                            { type: "text", text: JSON.stringify(reply) },
                            inlineContent(thumb.bytes, "photo", thumb.mime),
                        ],
                    };
                }

                // A file that got lost is fetched again, once per opening, as one that was never fetched.
                let localPath = mediaFileLost(row) ? null : row?.localPath || null;
                if (!localPath) {
                    // The downloader uses the account's stored cloud key on its own (zCloud for an old file the index
                    // lists, else the CDN at any age). This tool never takes a key as input.
                    // Same downloader as the CLI, so the file lands in the one
                    // per-conversation folder every other command reads from. It is asked for this message by
                    // id: a scan of the thread's newest pending attachments could leave an older one out.
                    const stats = await downloadSyncedMedia({
                        api,
                        accountDir,
                        threadId: String(msgThread || ""),
                        msgIds: [String(row?.msgId ?? msgId)],
                        limit: 1,
                        concurrency: 1,
                        // One that somebody had cleaned comes back when it is opened; one a rule removed does not.
                        includePruned: Boolean(getMessageById(msgId)?.mediaCleanedBy),
                        mediaRoot: process.env.ZALO_MEDIA_DIR || mediaConfig.downloadDir || undefined,
                    });
                    // A lost file's row keeps its path until a new one is there.
                    const after = getMessageById(msgId);
                    localPath = mediaFileLost(after) ? null : after?.localPath || null;
                    // The account keeps no media of this kind (`media.store`): nothing was fetched, on purpose.
                    if (!localPath && stats.notStored) {
                        return err(
                            `[MEDIA_NOT_STORED] This account does not keep this kind of media (its media.store ` +
                                "policy): the message text is stored, the file is not downloaded.",
                        );
                    }
                    // Gone from Zalo's servers but kept in zCloud: it opens only with the account's cloud key, which
                    // this tool never takes, so the answer names the command that stores it.
                    if (!localPath && stats.oldInCloud) {
                        return err(
                            `The media of ${msgId} is gone from Zalo's servers but kept in zCloud. It opens only with ` +
                                "the account's cloud key, which this tool does not take as input. Store the key once in " +
                                `a terminal (zalo-agent cloud key setup --account ${accountId} --confirm; a QR login ` +
                                "stores it too), then call zalo_view_media again.",
                        );
                    }
                    if (!localPath && stats.oldNoAnswer) {
                        return err(
                            `Zalo's servers gave no answer for the media of ${msgId} (an old file, not in zCloud), ` +
                                "even after retries. It is not marked gone: call zalo_view_media again later.",
                        );
                    }
                    if (!localPath && stats.oldGone) {
                        return err(
                            `The media of ${msgId} is no longer on Zalo's servers (it answered 404) and not in zCloud. ` +
                                "Only a device that saved it still has it.",
                        );
                    }
                    if (!localPath) {
                        return err(
                            `Could not fetch media for ${msgId} (${stats.expired} expired, ` +
                                `${stats.throttled} rate limited, ${stats.unknown} unexplained, ` +
                                `${stats.failed} failed). Rate limiting clears on a retry; an unexplained ` +
                                `failure is usually a 403, which Zalo returns for a lapsed signature and ` +
                                `under load alike. Try zalo-agent sync-media, then zalo-agent sync.`,
                        );
                    }
                }

                // The cached file stays sealed (keystore/media-seal.js): it is delivered inline, as a link served from
                // the sealed file, or as a private decrypted copy (src/core/media-deliver.js).
                // Typed by the file's own bytes (a header written at download, or its head read once).
                const infoOf = (file) => mediaInfo(file, { scope: mediaScope(), msgId: row?.msgId ?? msgId });
                let info = infoOf(localPath);
                let pick = choose(info.size, info.type);
                if (pick.error) return err(pick.error);
                // A photo kept twice (`media.photos`): a link asked for gives the HD copy unless the standard one is
                // named. Else it is the standard one, a JPEG that any client can show.
                const best = bestCopyOf(localPath, { standard: size === "standard" || deliver !== "link" });
                if (best !== localPath) {
                    info = infoOf(best);
                    const hdPick = choose(info.size, info.type);
                    if (hdPick.mode === "link") [localPath, pick] = [best, hdPick];
                    else info = infoOf(localPath);
                }
                // A JPEG XL picture stays cached as Zalo keeps it; where it would go inline, the JPEG copy Zalo serves
                // of it goes instead (fetched now, not kept), as Zalo does.
                if (
                    info.type === "image/jxl" &&
                    !isHdCopy(localPath) &&
                    pick.mode === "link" &&
                    choose(info.size, "image/jpeg").mode === "inline"
                ) {
                    const twin = await fetchJpegTwin(messageAttachment(row, buffered), {
                        api,
                        maxBytes: policy.inlineMaxBytes,
                    });
                    if (twin.bytes) {
                        const reply = {
                            success: true,
                            msgId,
                            mediaType: kind || null,
                            delivery: "inline",
                            mimeType: "image/jpeg",
                            size: twin.bytes.length,
                            notes: ["a JPEG XL picture: the JPEG copy Zalo serves of it is sent inline"],
                        };
                        return {
                            content: [
                                { type: "text", text: JSON.stringify(reply) },
                                inlineContent(twin.bytes, kind, "image/jpeg"),
                            ],
                        };
                    }
                    pick.notes.push(twin.error);
                }
                const out = await deliverCachedMedia({
                    mode: pick.mode,
                    file: localPath,
                    scope: mediaScope(),
                    msgId: row?.msgId ?? msgId,
                    threadId: msgThread,
                    accountId,
                    info,
                    policy,
                    ensureServed: ensureMediaServed,
                });
                if (pick.open && out.path) openFile(out.path);
                const reply = {
                    success: true,
                    msgId,
                    mediaType: kind || null,
                    delivery: out.mode,
                    mimeType: out.mimeType,
                    size: out.size,
                    ...(info.videoCodec ? { videoCodec: info.videoCodec } : {}),
                    ...(info.audioCodec ? { audioCodec: info.audioCodec } : {}),
                    ...(info.animated ? { animated: true } : {}),
                    ...(isHdCopy(localPath) ? { hd: true } : {}),
                    ...(out.url ? { url: out.url, auth: out.auth } : {}),
                    ...(out.path ? { path: out.path, opened: pick.open } : {}),
                    ...(out.expiresAt ? { expiresAt: new Date(out.expiresAt).toISOString() } : {}),
                    ...(pick.notes.length ? { notes: pick.notes } : {}),
                };
                if (out.mode !== "inline") return ok(reply);
                return {
                    content: [
                        { type: "text", text: JSON.stringify(reply) },
                        inlineContent(out.bytes, kind, out.mimeType),
                    ],
                };
            } catch (e) {
                console.error("[mcp-tools] zalo_view_media error:", e.message);
                return err(e.message);
            }
        },
    );

    // The threadType parameter of the message actions, worded as the send's is.
    const threadTypeSchema = z.enum(["dm", "group"]).optional().describe("Omit: the stored type");
    const cliMsgIdSchema = z
        .string()
        .min(1)
        .optional()
        .describe("From zalo_send_message; omit to read it from the cache");

    /** The `msgIds` of the tools that act on an album as one. */
    const albumInput = () =>
        z.array(z.string().min(1)).min(1).max(200).optional().describe("Instead: the pictures of one album");

    // --- zalo_react ---
    tools.registerTool(
        "zalo_react",
        {
            title: "React to a Zalo Message",
            description:
                "React to a message (`msgId`) with a reaction code, not an emoji: `/-strong` like, `/-heart` heart, `:>` haha, `:o` wow, `:-((` cry, `:-h` angry, `:-*` kiss, `:')` tears of joy, `/-weak` dislike.",
            inputSchema: z
                .object({
                    allowUnknown: allowUnknownInput(),
                    msgId: z.string().min(1).optional().describe("msgId of the message"),
                    msgIds: albumInput(),
                    threadId: z.string().min(1).describe("The message's conversation; `me` = My Documents"),
                    reaction: z.string().min(1).optional().describe("Reaction code"),
                    count: z.number().int().min(1).max(MAX_TAPS_PER_REQUEST).optional().describe("How many times"),
                    remove: z.boolean().optional().describe("Take back your reactions instead"),
                    threadType: threadTypeSchema,
                    cliMsgId: cliMsgIdSchema,
                })
                .refine((v) => Boolean(v.reaction) !== (v.remove === true), "Give either `reaction` or `remove: true`")
                .refine((v) => Boolean(v.msgId) !== Boolean(v.msgIds), "Give either `msgId` or `msgIds`"),
        },
        async ({
            msgId,
            msgIds,
            threadId: threadIdIn,
            reaction,
            remove,
            count,
            threadType: threadTypeIn,
            cliMsgId,
        }) => {
            if (Boolean(reaction) === (remove === true))
                return err("Give either `reaction` or `remove: true`. Nothing was sent.");
            if (Boolean(msgId) === Boolean(msgIds)) return err("Give either `msgId` or `msgIds`. Nothing was sent.");
            if (msgIds && cliMsgId)
                return err("cliMsgId goes with one msgId; several messages take theirs from the cache.");
            if (remove && count > 1) return err("`count` goes with `reaction`: `remove` takes back all at once.");
            const thread = actionThread(api, threadIdIn, threadTypeIn);
            if (thread.error) {
                console.error("[mcp-tools] zalo_react refused:", thread.error);
                return err(thread.error);
            }
            const { threadId, threadType } = thread;
            try {
                // `msg react`'s own resolution (src/core/cached-message.js),
                // and like it, settled before the api is touched: a message
                // with no known cliMsgId is refused without a request.
                const ids = msgIds ? [...new Set(msgIds)] : [msgId];
                const targets = readTogether(() =>
                    ids.map((id) => reactionCliMsgId({ msgId: id, threadId, cliMsgId }, { passItAs: CLI_MSG_ID_HINT })),
                );
                const unknown = targets.find((t) => t.error);
                if (unknown) {
                    console.error("[mcp-tools] zalo_react refused:", unknown.error);
                    return err(unknown.error);
                }
                const data = targets.map((t, i) => ({ msgId: ids[i], cliMsgId: t.cliMsgId, msgType: t.msgType }));
                const dest = { data: msgIds ? data : data[0], threadId, type: Number(threadType) };
                // An empty icon is how Zalo takes the account's own reactions back.
                await api.addReaction(remove ? "" : reaction, dest, count ?? 1);
                return ok({
                    success: true,
                    ...(remove ? { removed: true } : { reaction }),
                    ...(count > 1 && { count }),
                    ...(msgIds ? { msgIds: ids } : { msgId, cliMsgId: targets[0].cliMsgId }),
                    threadId,
                    threadType: threadTypeName(threadType),
                    ...(thread.notice && { notice: thread.notice }),
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_react error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_undo ---
    tools.registerTool(
        "zalo_undo",
        {
            title: "Recall a Zalo Message",
            description:
                "Recall one of your own messages for everyone (Zalo allows it only for a while after sending). Guarded: `dryRun`, `confirm`. Needs `msgId` and `cliMsgId` (from the send reply or the cache). To delete from your own view, or as a group admin, use zalo_delete_message.",
            inputSchema: z.object({
                msgId: z
                    .string()
                    .min(1)
                    .optional()
                    .describe("Your message (from zalo_send_message or zalo_get_history)"),
                msgIds: z
                    .array(z.string().min(1))
                    .min(1)
                    .max(200)
                    .optional()
                    .describe("Instead of `msgId`: several cached ones"),
                threadId: z.string().min(1).describe("The message's conversation; `me` = My Documents"),
                threadType: threadTypeSchema,
                cliMsgId: cliMsgIdSchema,
                confirm: confirmInput("the recall"),
                ticket: ticketInput(),
                dryRun: dryRunInput("the recall"),
            }),
        },
        async (
            { msgId, msgIds, threadId: threadIdIn, threadType: threadTypeIn, cliMsgId, confirm, dryRun, ticket },
            extra,
        ) => {
            if (Boolean(msgId) === Boolean(msgIds)) return err("Give msgId, or msgIds for several messages.");
            if (msgIds && cliMsgId)
                return err("cliMsgId goes with one msgId; several messages take theirs from the cache.");
            const thread = actionThread(api, threadIdIn, threadTypeIn);
            if (thread.error) {
                console.error("[mcp-tools] zalo_undo refused:", thread.error);
                return err(thread.error);
            }
            const { threadId, threadType } = thread;
            const ids = msgIds ? [...new Set(msgIds)] : [msgId];
            /** One message's recall; `target` is its {cliMsgId}. */
            const recall = async (id, target) => {
                // A group recall carries the group's own visibility, from the thread cache or Zalo, as `msg undo`.
                const payload = await undoPayload(
                    api,
                    { msgId: id, cliMsgId: target.cliMsgId },
                    threadId,
                    Number(threadType),
                    { cache: nameCache },
                );
                await api.undo(payload, threadId, Number(threadType));
            };
            try {
                // `msg undo`'s own resolution: the caller's id, else the cache's.
                const [targets, sentAt] = readTogether(() => [
                    ids.map((id) => recallCliMsgId({ msgId: id, threadId, cliMsgId }, { passItAs: CLI_MSG_ID_HINT })),
                    ids.map((id) => cachedSentAt(threadId, id)),
                ]);
                const unknown = targets.findIndex((t) => t.error);
                if (unknown >= 0) {
                    const why = `${msgIds ? `Message ${ids[unknown]}: ` : ""}${targets[unknown].error}`;
                    console.error("[mcp-tools] zalo_undo refused:", why);
                    return err(why);
                }
                assertRecall(api, sentAt);
                const held = await gate(
                    "msg.undo",
                    msgIds ? { msgIds: ids, threadId } : { msgId, threadId, cliMsgId: targets[0].cliMsgId },
                    { confirm, dryRun, ticket },
                    extra,
                );
                if (held) return held;
                const where = {
                    threadId,
                    threadType: threadTypeName(threadType),
                    ...(thread.notice && { notice: thread.notice }),
                };
                if (!msgIds) {
                    await recall(msgId, targets[0]);
                    return ok({ success: true, msgId, cliMsgId: targets[0].cliMsgId, ...where });
                }
                // One after the other, as Zalo has no request for several; one refused does not stop the rest.
                const results = [];
                for (const [i, id] of ids.entries()) {
                    try {
                        await recall(id, targets[i]);
                        results.push({ msgId: id, success: true });
                    } catch (e) {
                        console.error("[mcp-tools] zalo_undo error:", e.message);
                        results.push({ msgId: id, success: false, error: e.message });
                    }
                }
                return ok({ success: results.every((r) => r.success), ...where, results });
            } catch (e) {
                console.error("[mcp-tools] zalo_undo error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_get_group_members ---
    tools.registerTool(
        "zalo_get_group_members",
        {
            title: "List Zalo Group Members",
            description:
                "List a group's members: `userId`, `displayName` (alias first), `alias`, `zaloName`, and Zalo's `totalMember`. Mention one with `@[userId]` in zalo_send_message.",
            inputSchema: z.object({
                allowUnknown: allowUnknownInput(),
                groupId: z.string().min(1).describe("The group's threadId"),
                details: z.boolean().optional().describe("Add `avatar` and `role`"),
            }),
        },
        async ({ groupId, details }) => {
            try {
                const group = await groupMemberUids(api, groupId);
                if (!group.found) {
                    return err(
                        `Zalo's answer does not include group ${groupId}: this account is not in it, or it is not ` +
                            "a group id (a 1-1 conversation's id is the other person's uid).",
                    );
                }

                // The cache first, as a mention is named; one batched lookup
                // (the one `msg send` uses) for the members it cannot name.
                // Nothing is written back: zalo.db has three writers.
                // `names` holds each member's own Zalo name; the alias and the contact name are applied below.
                const names = new Map();
                const unnamed = [];
                for (const uid of group.uids) {
                    const name = cachedStoredName(uid);
                    if (name) names.set(uid, name);
                    else if (!preferredNameFor(uid)) unnamed.push(uid);
                }
                const warnings = [];
                let avatars = new Map();
                // The cache holds no pictures, so `details` asks for every member's profile.
                const asked = details ? group.uids : unnamed;
                if (asked.length > 0) {
                    const fetched = await fetchMemberNames(api, asked, { batchSize: MEMBER_BATCH });
                    avatars = fetched.avatars;
                    // The member's own name; the lookup also taught the contact book the name this account knows
                    // them by (src/core/group-members.js).
                    for (const [uid, name] of fetched.zaloNames) names.set(uid, name);
                    const still = unnamed.filter((uid) => !names.has(uid)).length;
                    if (fetched.errors.length > 0 && still > 0) {
                        warnings.push(`Zalo did not name ${still} member(s): ${fetched.errors[0]}`);
                    }
                    if (details && fetched.errors.length > 0) {
                        warnings.push(`Some members' pictures could not be read: ${fetched.errors[0]}`);
                    }
                }
                for (const w of warnings) console.error("[mcp-tools] zalo_get_group_members warning:", w);

                // `displayName` alias first, then the contact name, then the Zalo name (the one resolver,
                // src/core/contact-names.js); `alias` and `zaloName` beside it.
                const members = group.uids.map((uid) => {
                    const zaloName = names.get(uid) ?? null;
                    return {
                        userId: uid,
                        ...personNameFields(uid, { zaloName }),
                        ...(details && { avatar: avatars.get(uid) ?? null, role: memberRole(group, uid) }),
                    };
                });
                return ok({
                    groupId,
                    name: group.name,
                    totalMember: group.totalMember,
                    count: members.length,
                    members,
                    // Fewer than `totalMember`: the group hides its members from this account, or a page was not read.
                    ...(!group.complete && { complete: false }),
                    ...(warnings.length > 0 && { warnings }),
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_get_group_members error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_list_conversations ---
    tools.registerTool(
        "zalo_list_conversations",
        {
            title: "List Recent Zalo Conversations",
            description:
                "This account's conversations as Zalo lists them, pinned first, then newest, from the cache: `threadId`, `threadType`, `name`, last activity, `readState`, and where known `lastMessage`, `unreadCount`, `mentioned`, `pinned`, `avatarUrl`, `memberCount`, `sendLocked` (only admins write); a left group carries `gone`.",
            inputSchema: z.object({
                type: z.enum(["group", "dm", "all"]).default("all").describe("dm, group or all"),
                limit: z.number().int().min(1).optional().describe("Max per type (omit for all)"),
                include: z
                    .array(z.enum(["state"]))
                    .optional()
                    .describe(
                        "Adds archived, mutedUntil, labels, markedUnread, autoDeleteTtl, accountKind, isFriend, mention",
                    ),
            }),
        },
        async ({ type, limit, include }) => {
            try {
                const threads = readTogether(() => recentConversations(limit, type, { excludeThreadIds: hiddenIds() }));
                // A Zalo Bot conversation (`zb:`) keeps its stored name: its person's id is the bot's, never looked up.
                const dmIds = threads
                    .filter((t) => t.type !== "group" && !isBotId(t.threadId))
                    .map((t) => String(t.threadId));
                const dmNames = new Map(dmIds.map((id) => [id, storedUserName(id)]));
                const kinds = include?.includes("state") ?? false;
                const ownId = ownIdOf(api);
                // A group without a picture is drawn from its first members (src/core/group-picture.js). What
                // the store does not know of the rows given here is asked for together, beside the reply
                // (src/core/member-lookup.js).
                const faces = new Map(
                    threads
                        .filter(
                            (t) =>
                                t.type === "group" &&
                                !t.gone &&
                                !nameCache?.notMember?.(String(t.threadId), Number(t.lastUpdate) || null),
                        )
                        .map((t) => [String(t.threadId), groupFace(t.threadId, ownId)]),
                );
                const facesPending = askGroupFaces(api, [...faces.keys()], {
                    ownId,
                    readGroups: nameCache?.groupsRead === true,
                });
                // The statuses are read beside the reply; a client is told when they changed.
                if (kinds) void refreshEmojiStatuses(api);
                const namesPending = askNames(api, dmIds, { kinds, stateFile: parkedNames() }) || facesPending;
                const [stateOf, blocked] = readTogether(() => [
                    kinds ? conversationStateReader() : null,
                    storedBlockSharing(),
                ]);
                const hidden = hiddenSet();
                const rowOf = (t, { read, fields }) => {
                    const isGroup = t.type === "group";
                    const ts = Number(t.lastUpdate) || null;
                    const id = String(t.threadId);
                    // A person no profile was read of (yet, or a deleted account) goes by their id here: that is no
                    // name, so the stored one (the title, `contacts`, the last name their messages carried) comes next.
                    const current = dmNames.get(id);
                    const avatarUrl = pictureOf(id, { group: isGroup }) ?? nameCache?.avatarOf?.(id);
                    const face = faces.get(id);
                    const members = isGroup ? (face?.memberCount ?? Number(nameCache?.get(id)?.memberCount)) : 0;
                    return {
                        threadId: id,
                        threadType: isGroup ? "group" : "dm",
                        name:
                            (current && current.source !== "uid" ? current.name : null) ||
                            t.name ||
                            (nameCache?.get(id)?.name !== "?" ? nameCache?.get(id)?.name : null) ||
                            (isGroup ? null : cachedStoredName(id)) ||
                            null,
                        lastActivity: ts,
                        lastActivityAt: ts ? new Date(ts).toISOString() : null,
                        readState: describeReadState(read),
                        ...fields,
                        ...stateOf?.(id, read),
                        ...(kinds && !isGroup && fields.accountKind === "person" && emojiStatusFields(api, id)),
                        ...(avatarUrl && { avatarUrl }),
                        ...(members > 0 && { memberCount: members }),
                        ...(face?.sendLocked && { sendLocked: true }),
                        ...(face?.sendFrozen && { sendFrozen: true }),
                        ...(!avatarUrl && face?.avatarMembers && { avatarMembers: face.avatarMembers }),
                        // Listed because the policy shows hidden chats: marked, so a page can keep it apart.
                        ...(hidden.isHidden(id) && { hidden: true }),
                        // A group this account left or lost, kept by groups.onLeave "keep" (src/core/group-exit.js).
                        ...(t.gone && { gone: true, leftAt: t.leftAt, goneReason: t.goneReason }),
                        // A group Zalo's own group list no longer has (left, removed or disbanded while no listener
                        // watched): gone too, with no time of leaving known.
                        ...(isGroup &&
                            !t.gone &&
                            nameCache?.notMember?.(id, ts) && { gone: true, leftAt: null, goneReason: "notMember" }),
                    };
                };
                // Thousands of rows on a large account: read in slices, the loop free in between.
                const conversations = await readInSlices(threads, (some) => {
                    const read = conversationFields(some, { ownId, blocked, marks: kinds, api });
                    return some.map((t, i) => rowOf(t, read[i]));
                });
                return ok({
                    conversations,
                    total: conversations.length,
                    source: "cache",
                    ...(namesPending && { namesPending }),
                    ...(conversations.length === 0 && {
                        note:
                            "The local cache holds no conversations yet. This server records them as messages " +
                            "arrive, and `zalo-agent sync` restores older ones from the owner's phone.",
                    }),
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_list_conversations error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_coverage ---
    tools.registerTool(
        "zalo_coverage",
        {
            title: "Zalo Cache Coverage",
            description:
                "How complete the local message cache is: pending gaps (times the connection was down), resolved count, and the `zalo-agent sync --from <date>` that restores them (it taps the owner's phone: only when the owner asks). `syncReasons` lists why a sync would help (codes); `unknown` what this server cannot tell.",
            inputSchema: z.object({}),
        },
        async () => {
            try {
                return ok({ ...coverageReport(), ...syncReasons() });
            } catch (e) {
                console.error("[mcp-tools] zalo_coverage error:", e.message);
                return err(e.message);
            }
        },
    );

    // An explicit start returns immediately; phone-backed restores can take minutes.
    tools.registerTool(
        "zalo_sync",
        {
            title: "Request Zalo Sync",
            description:
                "OWNER ONLY, when the owner asks. Start a sync stage on this server's connection: `messages` (restore history from the owner's phone, which asks for a tap), `reactions`, `cloud` (zCloud index), `media` (attachment downloads) or `boards`. Returns a job at once (a task for clients with MCP tasks): poll zalo_sync_status. Retry with the same `requestId`; `cancelJobId` stops a job.",
            inputSchema: z
                .object({
                    requestId: z
                        .string()
                        .min(1)
                        .max(64)
                        .regex(/^[A-Za-z0-9._:-]+$/)
                        .optional()
                        .describe("Unique key (required to start); reuse it on retry"),
                    cancelJobId: z
                        .string()
                        .uuid()
                        .optional()
                        .describe(
                            "Cancel this running job (messages, media stop at once; others report cancelRequested)",
                        ),
                    resend: z
                        .string()
                        .uuid()
                        .optional()
                        .describe("Waiting job: ask the phone again (from `progress.resendAt`)"),
                    stage: z
                        .enum(SYNC_STAGES)
                        .default("messages")
                        .describe("messages (phone tap), reactions, cloud, media or boards"),
                    days: z
                        .number()
                        .int()
                        .min(1)
                        .max(36500)
                        .optional()
                        .describe("messages/media: last N days (omit with `from` for all)"),
                    threadId: z.string().min(1).optional().describe("media/boards: only this conversation"),
                    kinds: z
                        .array(z.enum([...DOWNLOADABLE_KINDS]))
                        .min(1)
                        .optional()
                        .describe("media: only these kinds"),
                    limit: z
                        .number()
                        .int()
                        .min(1)
                        .max(10000)
                        .optional()
                        .describe("media: max files; boards: max threads"),
                    full: z.boolean().optional().describe("cloud: rewalk and drop stale items"),
                    from: z
                        .string()
                        .regex(/^\d{4}-\d{2}-\d{2}$/)
                        .refine((value) => {
                            const time = Date.parse(value + "T00:00:00Z");
                            return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
                        }, "Use a valid YYYY-MM-DD date")
                        .optional()
                        .describe("messages: since this UTC date (YYYY-MM-DD)"),
                    waitMs: z.number().int().min(30000).max(600000).optional().describe("Per-phase wait budget (ms)"),
                    applyRemovals: z.boolean().optional().describe("reactions: apply removals (default true)"),
                    fullResync: z.boolean().optional().describe("messages: ask for every conversation in full (long)"),
                    shardSize: z
                        .number()
                        .int()
                        .min(1)
                        .max(30)
                        .optional()
                        .describe("messages: conversations per batch (1-30, default 30)"),
                })
                .strict()
                .refine(
                    (value) => !(value.days !== undefined && value.from !== undefined),
                    "Choose days or from, not both",
                )
                .refine(
                    (value) => [value.cancelJobId, value.requestId, value.resend].some((v) => v !== undefined),
                    "requestId is required to start a sync",
                )
                .refine((value) => {
                    // Each option belongs to the stages named in its description; any other stage refuses it.
                    const only = {
                        days: ["messages", "media"],
                        from: ["messages"],
                        waitMs: ["messages", "reactions"],
                        applyRemovals: ["reactions"],
                        fullResync: ["messages"],
                        shardSize: ["messages"],
                        threadId: ["media", "boards"],
                        kinds: ["media"],
                        limit: ["media", "boards"],
                        full: ["cloud"],
                    };
                    const stage = value.stage ?? "messages";
                    return Object.entries(only).every(
                        ([k, stages]) => value[k] === undefined || stages.includes(stage),
                    );
                }, "An option was given for a stage it does not apply to: each option's description names its stages"),
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async ({ cancelJobId, resend, ...args }, ctx) => {
            try {
                if (!syncJobs) throw new Error("Sync is unavailable in this server; restart with a compatible engine.");
                if (cancelJobId) return ok(syncJobs.cancel(cancelJobId));
                if (resend) return ok(syncJobs.resend(resend));
                const job = syncJobs.start(args);
                // A client that declared the tasks extension gets the job as a task (polled with tasks/get, stopped
                // with tasks/cancel); every other client polls zalo_sync_status.
                if (server?.tasks && wantsTask(ctx)) return await syncTask(server.tasks, ctx, syncJobs, job);
                return ok(job);
            } catch (e) {
                return err(e.message);
            }
        },
    );

    tools.registerTool(
        "zalo_sync_status",
        {
            title: "Zalo Sync Status",
            description:
                "Progress and result of a zalo_sync job (`jobId`, or the latest). `progress`: `phase`, `percent` (null while unknown), `askEndsAt` (when the phone's prompt ends), `code`. `completed` means the runner returned: read `result.reason` (partial, timeout, socket loss). States: running, completed, failed, cancelled, interrupted.",
            inputSchema: z
                .object({
                    jobId: z.string().uuid().optional().describe("jobId from zalo_sync (omit for the latest)"),
                })
                .strict(),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async ({ jobId }) => {
            try {
                if (!syncJobs) throw new Error("Sync is unavailable in this server; restart with a compatible engine.");
                return ok(syncJobs.status(jobId));
            } catch (e) {
                return err(e.message);
            }
        },
    );

    // --- zalo_search_messages ---
    tools.registerTool(
        "zalo_search_messages",
        {
            title: "Search Zalo Messages",
            description:
                "Search cached message text (no network), ignoring accents and case ('duoc' finds 'được'). `types` without `query` lists a chat's photos, files or links. Newest first; with `limit`, page with `nextCursor`. Hits carry a `snippet`; `coverage` says how far back the cache reaches.",
            inputSchema: z.object({
                query: z.string().min(1).optional().describe("Text to find (max 100 chars)"),
                starred: z.boolean().optional().describe("Instead: starred messages, last starred first"),
                focus: z.enum(FOCUS_LISTS).optional().describe("Instead: urgent or naming me; mine others reacted to"),
                threadId: z.string().min(1).optional().describe("Only this conversation"),
                senderId: z.string().min(1).optional().describe("Only from this user (`senderId`)"),
                allowUnknown: allowUnknownInput(),
                since: z.number().int().positive().optional().describe("From this epoch ms"),
                until: z.number().int().positive().optional().describe("Until this epoch ms"),
                last: z
                    .string()
                    .regex(/^\d{1,4}\s*[hdwmyHDWMY]$/)
                    .optional()
                    .describe("Period ending now: 7d, 2w, 3m, 1y"),
                types: z
                    .array(z.string().min(1))
                    .max(12)
                    .optional()
                    .describe("Only these types, e.g. ['file','link']; 'media' = photo and video"),
                accents: z.enum(["fold", "exact"]).default("fold").describe("fold (default) or exact"),
                limit: z.number().int().min(1).optional().describe("Hits per page (omit for all)"),
                cursor: z.string().min(1).optional().describe("Previous page's nextCursor"),
                context: z.number().int().min(0).max(10).default(0).describe("Messages around each hit (0-10)"),
                counts: z.boolean().optional().describe("Matches per type (default: first page only; false is faster)"),
            }),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async ({
            query,
            starred,
            focus,
            threadId,
            senderId,
            since,
            until,
            last,
            types,
            accents,
            limit,
            cursor,
            context,
            counts,
        }) => {
            try {
                if ((starred || focus) && (query || senderId || since || until || last || types || (starred && focus)))
                    return err(
                        `\`${starred ? "starred" : "focus"}\` goes with \`threadId\`, \`limit\` and \`cursor\` only.`,
                    );
                // A daemon builds its search index beside it: a search that comes meanwhile waits for it, never
                // building it inline (src/core/search-index.js).
                if (!starred && !focus) await awaitSearchIndex();
                const listed = { threadId, limit, cursor, excludeThreadIds: hiddenIds() };
                const page = starred
                    ? starredPage(canStar, listed)
                    : focus
                      ? focusPage(focus, { ...listed, ownId: ownIdOf(api) })
                      : searchPage({
                            query,
                            accents,
                            threadId,
                            senderId,
                            since: last ? parsePeriod(last) : since,
                            until,
                            types,
                            limit,
                            cursor,
                            context,
                            counts,
                            excludeThreadIds: hiddenIds(),
                        });
                const threadNames = getThreadNames();
                const lite = (m) => ({
                    msgId: m.msgId,
                    senderId: m.senderId,
                    ...senderNameFields(m.senderId, m.senderName),
                    text: m.text,
                    timestamp: m.timestamp,
                    type: m.type,
                });
                const messages = page.hits.map(({ row: r, snippet, context: around, beside }) => {
                    let cliMsgId = null;
                    try {
                        cliMsgId = cachedCliMsgId(r);
                    } catch {
                        /* ignore */
                    }
                    return {
                        msgId: r.msgId,
                        ...(cliMsgId && { cliMsgId: String(cliMsgId) }),
                        threadId: r.threadId,
                        threadName:
                            threadNames.get(String(r.threadId))?.name ?? nameCache?.get(r.threadId)?.name ?? null,
                        senderId: r.senderId,
                        // Alias first (src/core/contact-names.js); `senderZaloName` is the name the message carried.
                        ...senderNameFields(r.senderId, r.senderName),
                        text: r.text,
                        snippet,
                        timestamp: r.timestamp,
                        type: r.type,
                        hasAttachment: Boolean(r.has_attachment),
                        mediaCached: Boolean(r.localPath),
                        replyTo: cachedReplyTo(r),
                        // A list without a word is a gallery: what a screen shows of each item.
                        ...(!page.query && { ...messageExtras(r), ...messageDetails(r) }),
                        // Of a `focus` list: the reaction it is sorted by, or whether the message was read.
                        ...beside,
                        ...(around && { context: { before: around.before.map(lite), after: around.after.map(lite) } }),
                    };
                });
                // Who reacted, as the history gives it.
                if (focus) withReactions(messages, { details: true, ownId: ownIdOf(api) });
                return ok({
                    query: page.query,
                    accents: page.accents,
                    ...(page.truncatedKeyword && { truncatedKeyword: true }),
                    count: messages.length,
                    hasMore: page.hasMore,
                    nextCursor: page.nextCursor,
                    ...(page.counts && { counts: page.counts }),
                    coverage: page.coverage,
                    messages,
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_search_messages error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_lookup_user ---
    tools.registerTool(
        "zalo_lookup_user",
        {
            title: "Lookup Zalo User",
            description:
                "Look up a Zalo user by `phone`, `username` or `userId`, or this account's own profile (`self: true`, with `myDocumentsId`). `accountKind`: person, official, bot or myDocuments. A user's `userId` is also the `threadId` of your DM with them. Replies include `mutualGroups`, `photos`, `cover`, `isBlocked`, `official` (an OA's card).",
            inputSchema: z
                .object({
                    allowUnknown: allowUnknownInput(),
                    self: z.boolean().optional().describe("Fetch this account's own profile"),
                    phone: z.string().min(3).optional().describe("Phone number, e.g. '0901234567'"),
                    username: z.string().min(1).optional().describe("Zalo username"),
                    userId: z.string().min(1).optional().describe("User id, for the full profile"),
                })
                .refine(
                    (v) =>
                        [v.self === true, Boolean(v.phone), Boolean(v.username), Boolean(v.userId)].filter(Boolean)
                            .length === 1,
                    "Specify exactly one of self: true, phone, username, or userId",
                ),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ self, phone, username, userId }) => {
            const emojiStatusOf = async (id) => {
                await refreshEmojiStatuses(api);
                return emojiStatusFields(api, id);
            };
            try {
                if (self) {
                    const info = await api.fetchAccountInfo();
                    const p = info?.profile || info || {};
                    const ownId = ownIdOf(api) || p.userId || null;
                    if (p.displayName || p.zaloName) syncJobs?.onSelfName?.(p.displayName || p.zaloName);
                    // My Documents (the owner's own chat): its threadId, which `me` stands for in every tool.
                    let myDocumentsId = null;
                    try {
                        myDocumentsId = api.getContext?.()?.loginInfo?.send2me_id ?? null;
                    } catch {
                        /* no login context */
                    }
                    return ok({
                        mode: "self",
                        ownId,
                        myDocumentsId: myDocumentsId === null || myDocumentsId === "" ? null : String(myDocumentsId),
                        displayName: p.displayName || p.zaloName || null,
                        zaloName: p.zaloName || null,
                        phoneNumber: p.phoneNumber || null,
                        avatar: p.avatar || null,
                        ...(ownId && (await emojiStatusOf(ownId))),
                        profile: p,
                    });
                }
                // The groups shared with a found user and the photos they share, as on a profile (src/core/mutual-groups.js).
                const shared = (id) =>
                    profileExtraOrError(api, id, {
                        ownId: ownIdOf(api) || null,
                        hidden: hiddenMode() === "include" ? null : hiddenSet(),
                    });
                if (phone) {
                    const phoneNumber = phone;
                    const user = await api.findUser(phoneNumber);
                    const found = user?.uid || user?.userId || null;
                    return ok({
                        mode: "phone",
                        query: phoneNumber,
                        userId: user?.uid || user?.userId || null,
                        // Alias first, as Zalo shows the person to this account (src/core/contact-names.js).
                        ...(await foundUserNames(api, found, user)),
                        ...(found && accountKindFields(found, { api, profile: user })),
                        avatar: user?.avatar || null,
                        ...(await shared(found)),
                        ...(found && (await emojiStatusOf(found))),
                        ...profileFields(user),
                        user: user || null,
                    });
                }
                if (username) {
                    const user = await api.findUserByUsername(username);
                    const found = user?.uid || user?.userId || null;
                    return ok({
                        mode: "username",
                        query: username,
                        userId: user?.uid || user?.userId || null,
                        // Alias first, as Zalo shows the person to this account (src/core/contact-names.js).
                        ...(await foundUserNames(api, found, user)),
                        ...(found && accountKindFields(found, { api, profile: user })),
                        avatar: user?.avatar || null,
                        ...(await shared(found)),
                        ...(found && (await emojiStatusOf(found))),
                        ...profileFields(user),
                        user: user || null,
                    });
                }
                const info = await api.getUserInfo(userId);
                const changed = info?.changed_profiles?.[userId] || info?.unchanged_profiles?.[userId] || null;
                if (changed) noteProfiles(new Map([[String(userId), changed]]));
                return ok({
                    mode: "userId",
                    userId,
                    // Alias first, as Zalo shows the person to this account (src/core/contact-names.js).
                    ...personNameFields(userId, changed),
                    displayName: personNameFields(userId, changed).displayName ?? (cachedDisplayName(userId) || null),
                    avatar: changed?.avatar || null,
                    ...(await shared(userId)),
                    ...(await emojiStatusOf(userId)),
                    ...profileFields(changed),
                    ...accountKindFields(userId, { api, profile: changed }),
                    ...(await strangerWarning(api, userId, changed)),
                    profile: changed || info || null,
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_lookup_user error:", e.message);
                const until = PHONE_SEARCH_LIMIT_CODES.includes(e.code) ? Number(e.data?.expireTs) : 0;
                return until > 0
                    ? { ...err(e.message), structuredContent: { code: e.code, retryAt: until } }
                    : err(e.message);
            }
        },
    );

    // --- zalo_forward_message ---
    tools.registerTool(
        "zalo_forward_message",
        {
            title: "Forward Zalo Message",
            description: "Forward a cached message (`msgId`) to another conversation (`threadId`), shown as forwarded.",
            inputSchema: z.object({
                allowUnknown: allowUnknownInput(),
                msgId: z.string().min(1).optional().describe("msgId of a cached message"),
                msgIds: albumInput(),
                threadId: z.string().min(1).describe("Destination threadId (`me` = My Documents)"),
                threadType: z.enum(["dm", "group"]).optional().describe("Omit to infer"),
            }),
        },
        async ({ msgId, msgIds, threadId: threadIdIn, threadType: threadTypeIn }) => {
            if (Boolean(msgId) === Boolean(msgIds)) return err("Give either `msgId` or `msgIds`. Nothing was sent.");
            const thread = actionThread(api, threadIdIn, threadTypeIn);
            if (thread.error) {
                console.error("[mcp-tools] zalo_forward_message refused:", thread.error);
                return err(thread.error);
            }
            const { threadId, threadType } = thread;
            try {
                const rows = [];
                for (const id of msgIds ? new Set(msgIds) : [msgId]) {
                    let row = null;
                    try {
                        row = getMessageForAction(id);
                    } catch (e) {
                        return err(e?.code === "ROW_MAC" ? e.message : `Local cache unavailable (${e.message}).`);
                    }
                    if (!row) {
                        return err(
                            `Message ${id} is not in the local cache. Call zalo_get_history on its conversation first.`,
                        );
                    }
                    // Its words and files would leave the hidden chat with it.
                    if (isHiddenThread(row.threadId)) return err(HIDDEN_THREAD);
                    rows.push(row);
                }

                // Sealed on disk: the upload gets a private decrypted copy for the send only (media-deliver.js).
                const resendLocal = async (row) => {
                    const copy = decryptToTempfile(resolve(row.localPath), mediaScope(), {
                        msgId: row.msgId,
                        ttlMs: 0,
                    });
                    try {
                        return await api.sendMessage(
                            { msg: "", attachments: [copy.path] },
                            threadId,
                            Number(threadType),
                        );
                    } finally {
                        removeMediaTemp(copy);
                    }
                };
                const send = (row, album) =>
                    forwardCached(api, row, {
                        threadId,
                        type: Number(threadType),
                        ownId: ownIdOf(api),
                        resendLocal: row.localPath && existsSync(row.localPath) ? () => resendLocal(row) : null,
                        album,
                    });
                const where = {
                    threadId,
                    threadType: threadTypeName(threadType),
                    ...(thread.notice && { notice: thread.notice }),
                };
                if (rows.length > 1) {
                    const results = await forwardAlbum(rows, send);
                    const gone = results.filter((r) => r.success);
                    if (!gone.length) return err(results[0].error);
                    const sent = gone.flatMap((r) => r.sent);
                    return ok({ success: gone.length === rows.length, kind: "album", ...where, sent, results });
                }
                const { kind, sent, uploaded } = await send(rows[0]);
                return ok({
                    success: true,
                    kind,
                    ...where,
                    sent,
                    ...(uploaded && { uploaded }),
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_forward_message error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_delete_message ---
    tools.registerTool(
        "zalo_delete_message",
        {
            title: "Delete Zalo Message",
            description:
                "Delete a message from your own view (`everyone: false`, default), or as a group admin someone else's for everyone (`everyone: true`). Guarded: `dryRun`, `confirm`. Recall your own for both sides with zalo_undo.",
            inputSchema: z.object({
                msgId: z.string().min(1).describe("msgId of the message (from zalo_get_history)"),
                threadId: z.string().min(1).describe("The message's conversation"),
                threadType: z.enum(["dm", "group"]).optional().describe("dm or group (omit to infer)"),
                cliMsgId: z.string().min(1).optional().describe("The message's cliMsgId (omit: from the cache)"),
                senderId: z.string().min(1).optional().describe("Author's user id (omit: from the cache, else yours)"),
                everyone: z.boolean().default(false).describe("Delete for everyone in a group (admin)"),
                confirm: confirmInput("the delete"),
                ticket: ticketInput(),
                dryRun: dryRunInput("the delete"),
            }),
        },
        async (
            {
                msgId,
                threadId: threadIdIn,
                threadType: threadTypeIn,
                cliMsgId: cliMsgIdIn,
                senderId: senderIdIn,
                everyone,
                confirm,
                dryRun,
                ticket,
            },
            extra,
        ) => {
            const thread = actionThread(api, threadIdIn, threadTypeIn);
            if (thread.error) {
                console.error("[mcp-tools] zalo_delete_message refused:", thread.error);
                return err(thread.error);
            }
            const { threadId, threadType } = thread;
            try {
                let cliMsgId = cliMsgIdIn;
                let uidFrom = senderIdIn;
                if (!cliMsgId || !uidFrom) {
                    const cached = cachedMessageById(threadId, msgId);
                    cliMsgId = cliMsgId || cached?.cliMsgId;
                    uidFrom = uidFrom || cached?.uidFrom;
                }
                uidFrom = uidFrom || ownIdOf(api);
                if (!cliMsgId) {
                    return err(
                        `Message ${msgId} is not in the local cache and cliMsgId was not provided. Pass ${CLI_MSG_ID_HINT}.`,
                    );
                }
                const dest = {
                    data: { cliMsgId: String(cliMsgId), msgId: String(msgId), uidFrom: String(uidFrom) },
                    threadId,
                    type: Number(threadType),
                };
                const onlyMe = Boolean(everyone) === false;
                const held = await gate(
                    "msg.delete",
                    { msgId, threadId, cliMsgId: String(cliMsgId), senderId: String(uidFrom), everyone: !onlyMe },
                    { confirm, dryRun, ticket },
                    extra,
                );
                if (held) return held;
                const result = await api.deleteMessage(dest, onlyMe);
                return ok({
                    success: true,
                    msgId,
                    cliMsgId: String(cliMsgId),
                    threadId,
                    threadType: threadTypeName(threadType),
                    everyone: Boolean(everyone),
                    ...(thread.notice && { notice: thread.notice }),
                    result,
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_delete_message error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_reminder ---
    tools.registerTool(
        "zalo_reminder",
        {
            title: "Zalo Reminders",
            description:
                "Reminders in a DM or group; info, responses and answer (everyone sees it) for groups only. remove is guarded. Read-only: list, info, responses.",
            inputSchema: z.object({
                action: z
                    .enum(["create", "list", "info", "responses", "answer", "edit", "remove"])
                    .describe("What to do"),
                threadId: z.string().min(1).optional().describe("Not for info, responses"),
                threadType: z.enum(["dm", "group"]).optional().describe("Omit to infer"),
                reminderId: z.string().min(1).optional().describe("Its id, from list"),
                title: z.string().min(1).optional().describe("create, edit"),
                time: z
                    .union([z.number().int().positive(), z.string().min(1)])
                    .optional()
                    .describe("Start: epoch ms, 'YYYY-MM-DD HH:mm' or ISO (default now)"),
                emoji: z.string().min(1).optional().describe("Icon (default ⏰)"),
                repeat: z.enum(Object.keys(REPEAT_MODES)).optional().describe("How often it comes back"),
                days: z.array(z.enum(WEEKDAYS)).min(1).optional().describe("Days of a weekly repeat"),
                onlyMe: z.boolean().optional().describe("Remind only this account"),
                answer: z.enum(Object.keys(ENUMS.rsvp)).optional().describe("none takes it back"),
                page: z.number().int().min(1).max(9999).optional().describe("list: this page only"),
                count: z.number().int().min(1).max(100).optional().describe("list: per page (20)"),
                confirm: confirmInput("'remove'"),
                ticket: ticketInput(),
                dryRun: dryRunInput("'remove'"),
            }),
        },
        async (
            {
                action,
                threadId: threadIdIn,
                threadType: threadTypeIn,
                reminderId,
                title,
                time,
                emoji,
                repeat,
                days,
                onlyMe,
                answer,
                page,
                count,
                confirm,
                dryRun,
                ticket,
            },
            extra,
        ) => {
            try {
                if (action === "info") {
                    if (!reminderId) return err("reminderId is required for action='info'.");
                    const result = await api.getReminder(reminderId);
                    return ok({ action, reminderId, reminder: result });
                }
                if (action === "responses") {
                    if (!reminderId) return err("reminderId is required for action='responses'.");
                    const result = await api.getReminderResponses(reminderId);
                    return ok({ action, reminderId, responses: result });
                }
                if (!threadIdIn) {
                    return err(`threadId is required for action='${action}'.`);
                }
                const thread = actionThread(api, threadIdIn, threadTypeIn);
                if (thread.error) return err(thread.error);
                const { threadId, threadType } = thread;

                if (action === "create") {
                    if (!title) return err("title is required for action='create'.");
                    const repeats = { repeat: REPEAT_MODES[repeat], days, onlyMe };
                    const repeatMode = repeatOf(repeatFields(repeats)).mode;
                    const startTime = time !== undefined ? parseReminderTime(time) : Date.now();
                    if (!startTime) {
                        return err(`Invalid time format: "${time}". Use epoch-ms, "YYYY-MM-DD HH:mm", or ISO-8601.`);
                    }
                    const result = await api.createReminder(
                        { title, emoji: emoji || "⏰", startTime, ...given(repeats) },
                        threadId,
                        Number(threadType),
                    );
                    if (result) noteReminders(ownIdOf(api) ?? null, threadId, [result]);
                    return ok({
                        action,
                        success: true,
                        threadId,
                        threadType: threadTypeName(threadType),
                        reminderId: result?.reminderId ?? result?.id ?? null,
                        startTime,
                        repeat: repeatMode,
                        result,
                    });
                }

                if (action === "list") {
                    let result = null;
                    let note = null;
                    if (page === undefined && count === undefined) {
                        // No page asked: every page, one request at a time (src/core/list-all.js).
                        const all = await allReminders(api, threadId, Number(threadType));
                        result = all.reminders;
                        note = all.paging.note;
                    } else {
                        // A group's page 2 and later carry the cursor of the page before, as Zalo pages them;
                        // a DM's have none (Zalo always sends 0 there) and go by page number.
                        result =
                            Number(threadType) === THREAD_GROUP
                                ? await groupReminderPage(api, threadId, page ?? 1, count ?? 20)
                                : await api.getListReminder(
                                      { page: page ?? 1, count: count ?? 20 },
                                      threadId,
                                      Number(threadType),
                                  );
                    }
                    const reminders = Array.isArray(result) ? result : [];
                    noteReminders(ownIdOf(api) ?? null, threadId, reminders);
                    return ok({
                        action,
                        threadId,
                        threadType: threadTypeName(threadType),
                        count: reminders.length,
                        reminders,
                        ...(note && { note }),
                    });
                }

                if (action === "answer") {
                    if (!reminderId) return err("reminderId is required for action='answer'.");
                    if (!answer) return err("answer is required for action='answer'.");
                    if (Number(threadType) !== THREAD_GROUP) return err("Only a group's reminder takes an answer.");
                    await callWrite(api, "topic-response", { groupId: threadId, eventId: reminderId, type: answer });
                    return ok({ action, success: true, reminderId, threadId, answer });
                }

                if (action === "edit") {
                    if (!reminderId) return err("reminderId is required for action='edit'.");
                    if (!title) return err("title is required for action='edit'.");
                    const editOpts = { title, topicId: reminderId };
                    if (emoji) editOpts.emoji = emoji;
                    if (time !== undefined) {
                        const ts = parseReminderTime(time);
                        if (!ts) {
                            return err(
                                `Invalid time format: "${time}". Use epoch-ms, "YYYY-MM-DD HH:mm", or ISO-8601.`,
                            );
                        }
                        editOpts.startTime = ts;
                    }
                    Object.assign(editOpts, given({ repeat: REPEAT_MODES[repeat], days, onlyMe }));
                    const result = await api.editReminder(editOpts, threadId, Number(threadType));
                    return ok({
                        action,
                        success: true,
                        reminderId,
                        threadId,
                        threadType: threadTypeName(threadType),
                        result,
                    });
                }

                if (action === "remove") {
                    if (!reminderId) return err("reminderId is required for action='remove'.");
                    const held = await gate(
                        "reminder.remove",
                        { reminderId, threadId },
                        { confirm, dryRun, ticket },
                        extra,
                    );
                    if (held) return held;
                    const result = await api.removeReminder(reminderId, threadId, Number(threadType));
                    return ok({
                        action,
                        success: true,
                        reminderId,
                        threadId,
                        threadType: threadTypeName(threadType),
                        result,
                    });
                }

                return err(`Unsupported reminder action: ${action}`);
            } catch (e) {
                console.error("[mcp-tools] zalo_reminder error:", e.message);
                return err(describeZaloError(e));
            }
        },
    );

    // --- zalo_note ---
    tools.registerTool(
        "zalo_note",
        {
            title: "Zalo Notes & Pins",
            description:
                "Notes and pins. remove is guarded; list gives a group's notes, pins and polls or a DM's pins; pin_item and unpin_item take a note, poll or reminder of a group, pin_message and unpin_message a cached message of any conversation, pin_top puts either first among the pins; star and unstar mark one for the owner only. Read-only: list.",
            inputSchema: z.object({
                action: z
                    .enum([
                        "create",
                        "edit",
                        "remove",
                        "list",
                        "pin_item",
                        "unpin_item",
                        "pin_message",
                        "unpin_message",
                        "pin_top",
                        "star",
                        "unstar",
                    ])
                    .describe("What to do"),
                groupId: z.string().min(1).optional().describe("Not for messages"),
                threadId: z.string().min(1).optional().describe("Default: the message's"),
                threadType: z.enum(["dm", "group"]).optional().describe("Omit to infer"),
                noteId: z.string().min(1).optional().describe("Its id, from list"),
                kind: z.enum(Object.keys(PIN_ITEM_KINDS)).optional().describe("pin_item, unpin_item, pin_top (note)"),
                title: z.string().min(1).optional().describe("create, edit"),
                pin: z.boolean().default(false).describe("create, edit: pin the note"),
                msgId: z.string().min(1).optional().describe("The cached message"),
                msgIds: albumInput().describe("star, unstar: an album's pictures"),
                page: z.number().int().min(1).max(9999).optional().describe("list: this page only"),
                count: z.number().int().min(1).max(100).optional().describe("list: per page (20)"),
                confirm: confirmInput("'remove'"),
                ticket: ticketInput(),
                dryRun: dryRunInput("'remove'"),
            }),
        },
        async (
            {
                action,
                groupId,
                threadId: threadIdIn,
                threadType: threadTypeIn,
                noteId,
                kind,
                title,
                pin,
                msgId,
                msgIds,
                page,
                count,
                confirm,
                dryRun,
                ticket,
            },
            extra,
        ) => {
            try {
                if (action === "create") {
                    if (!groupId) return err("groupId is required for action='create'.");
                    if (!title) return err("title is required for action='create'.");
                    const pinAct = Boolean(pin);
                    const result = await api.createNote({ title, pinAct }, groupId);
                    return ok({ action, success: true, groupId, pinned: pinAct, result });
                }

                if (action === "edit") {
                    if (!groupId) return err("groupId is required for action='edit'.");
                    if (!noteId) return err("noteId is required for action='edit'.");
                    if (!title) return err("title is required for action='edit'.");
                    const pinAct = Boolean(pin);
                    const topicId = noteId;
                    const result = await api.editNote({ title, topicId, pinAct }, groupId);
                    return ok({ action, success: true, groupId, noteId, pinned: pinAct, result });
                }

                if (["remove", "pin_item", "unpin_item"].includes(action)) {
                    if (!groupId) return err(`groupId is required for action='${action}'.`);
                    if (!noteId) return err(`noteId is required for action='${action}'.`);
                    if (action === "remove") {
                        const asked = { confirm, dryRun, ticket };
                        const held = await gate("group.removeNote", { groupId, noteId }, asked, extra);
                        if (held) return held;
                        await api.removeNote(noteId, groupId);
                        return ok({ action, success: true, groupId, noteId });
                    }
                    const item = { groupId, itemId: noteId, kind };
                    if (action === "pin_item") await pinBoardItem(api, item);
                    else if ((await unpinBoardItem(api, item)).notPinned)
                        return err(`The ${kind ?? "note"} ${noteId} is not pinned in ${groupId}.`);
                    return ok({ action, success: true, groupId, noteId, kind: kind ?? "note" });
                }

                if (action === "list" && !groupId && threadIdIn) {
                    if (Number(resolveThreadType(threadIdIn, threadTypeIn)) !== THREAD_GROUP) {
                        const pins = await listPins(api, { threadId: threadIdIn, isGroup: false });
                        const items = pins.map((data) => ({ boardType: Number(data.type) === 2 ? 2 : 1, data }));
                        return ok({ action, threadId: threadIdIn, items, count: items.length });
                    }
                    groupId = threadIdIn;
                }

                if (action === "list") {
                    if (!groupId) return err("groupId is required for action='list'.");
                    if (page === undefined && count === undefined) {
                        // No page asked: every page, one request at a time (src/core/list-all.js).
                        const all = await allBoardItems(api, groupId);
                        return ok({
                            action,
                            groupId,
                            items: all.items,
                            count: all.items.length,
                            ...(all.paging.note && { note: all.paging.note }),
                        });
                    }
                    // Page 2 and later carry the cursor of the page before, as Zalo pages the board.
                    const result = await boardPage(api, groupId, page ?? 1, count ?? 20);
                    return ok({
                        action,
                        groupId,
                        items: result?.items ?? [],
                        count: Array.isArray(result?.items) ? result.items.length : 0,
                    });
                }

                if (action === "star" || action === "unstar") {
                    const ids = msgIds ?? (msgId ? [msgId] : []);
                    if (!ids.length) return err(`msgId is required for action='${action}'.`);
                    if (action === "unstar") {
                        unstar(ids);
                        return ok({ action, success: true, msgIds: ids });
                    }
                    const rows = ids.map((id) => getMessageForAction(id));
                    const not = ids.filter((id, i) => !canStar(rows[i]));
                    if (not.length)
                        return err(`Not in the local cache, or a kind that cannot be starred: ${not.join(", ")}.`);
                    return ok({ action, success: true, msgIds: ids, starredAt: star(rows) });
                }

                if (action === "pin_top") {
                    if (!msgId === !noteId) return err("pin_top takes `msgId`, or `noteId` with its `kind`.");
                    const cached = msgId ? getMessageForAction(msgId)?.threadId : null;
                    const target = threadIdIn || groupId || cached;
                    if (!target) return err("threadId is required: this message is not in the local cache.");
                    if (cached && String(cached) !== String(target))
                        return err(`Message ${msgId} belongs to thread ${cached}, not ${target}.`);
                    const isGroup = Number(resolveThreadType(String(target), threadTypeIn)) === THREAD_GROUP;
                    const what = { threadId: String(target), isGroup, msgId, itemId: noteId, kind };
                    const result = await pinToTop(api, what);
                    if (result.notPinned) return err(`${msgId ?? noteId} is not pinned in ${target}.`);
                    return ok({ action, success: true, threadId: String(target), ...result });
                }

                if (action === "pin_message") {
                    if (!msgId) return err("msgId is required for action='pin_message'.");
                    let row = null;
                    try {
                        row = getMessageForAction(msgId);
                    } catch (e) {
                        if (e?.code === "ROW_MAC") return err(e.message);
                        row = null;
                    }
                    if (!row) {
                        return err(
                            `Message ${msgId} is not in the local cache, so it cannot be pinned (pinning requires cached cliMsgId, sender, and text).`,
                        );
                    }
                    const targetThread = threadIdIn || groupId;
                    if (targetThread && row.threadId && String(row.threadId) !== String(targetThread)) {
                        return err(`Message ${msgId} belongs to thread ${row.threadId}, not ${targetThread}.`);
                    }
                    const conversation = String(targetThread || row.threadId);
                    const resolvedType = resolveThreadType(conversation, threadTypeIn);
                    const isGroup = Number(resolvedType) === THREAD_GROUP;
                    const pinned = await pinOfRow(api, row, ownIdOf(api));
                    if (pinned.error) return err(pinned.error);
                    const result = await pinMessage(api, { threadId: conversation, isGroup, ...pinned });
                    return ok({ action, success: true, msgId, threadId: conversation, isGroup, result });
                }

                if (action === "unpin_message") {
                    if (!msgId) return err("msgId is required for action='unpin_message'.");
                    let row = null;
                    try {
                        row = getMessageForAction(msgId);
                    } catch (e) {
                        if (e?.code === "ROW_MAC") return err(e.message);
                        row = null;
                    }
                    const targetThread = threadIdIn || groupId;
                    if (targetThread && row?.threadId && String(row.threadId) !== String(targetThread)) {
                        return err(`Message ${msgId} belongs to thread ${row.threadId}, not ${targetThread}.`);
                    }
                    const conversation = targetThread || row?.threadId;
                    if (!conversation) {
                        return err(
                            `Message ${msgId} is not in the local cache, so its thread is unknown. Pass threadId (or groupId).`,
                        );
                    }
                    const resolvedType = resolveThreadType(String(conversation), threadTypeIn);
                    const isGroup = Number(resolvedType) === THREAD_GROUP;
                    const result = await unpinMessage(api, { threadId: String(conversation), isGroup, msgId });
                    if (result.notPinned) {
                        return err(`Message ${msgId} is not pinned in ${conversation}.`);
                    }
                    return ok({ action, success: true, msgId, threadId: String(conversation), isGroup, result });
                }

                return err(`Unsupported note action: ${action}`);
            } catch (e) {
                console.error("[mcp-tools] zalo_note error:", describeZaloError(e));
                return err(describeZaloError(e));
            }
        },
    );

    // --- zalo_poll ---
    tools.registerTool(
        "zalo_poll",
        {
            title: "Zalo Polls",
            description:
                "Polls in a group. create takes 2 to 30 options; lock (guarded) closes a poll for good. Read-only: info.",
            inputSchema: z.object({
                action: z
                    .enum(["create", "info", "vote", "unvote", "add_options", "lock", "share"])
                    .describe("What to do"),
                groupId: z.string().min(1).optional().describe("create: the group"),
                pollId: z
                    .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
                    .optional()
                    .describe("Poll id (all but create)"),
                question: z.string().min(1).optional().describe("create: its text"),
                options: z.array(z.string().min(1)).optional().describe("create, add_options: max 120 each"),
                optionIds: z.array(z.number().int()).optional().describe("Option ids to vote for (from info)"),
                multi: z.boolean().default(false).describe("create: allow several picks"),
                allowAddOptions: z.boolean().default(false).describe("create: members may add options"),
                anonymous: z.boolean().default(false).describe("create: hide who voted"),
                hidePreview: z.boolean().default(false).describe("create: hide counts until voted"),
                pin: z.boolean().optional().describe("create: pin it"),
                details: z.boolean().optional().describe("info: name the voters"),
                expireMinutes: z
                    .number()
                    .int()
                    .positive()
                    .max(9999999)
                    .optional()
                    .describe("create: close after N minutes"),
                voteNewOptions: z.boolean().default(false).describe("add_options: also vote for them"),
                confirm: confirmInput("'lock'"),
                ticket: ticketInput(),
                dryRun: dryRunInput("'lock'"),
            }),
        },
        async (
            {
                action,
                groupId,
                pollId,
                question,
                options,
                optionIds,
                multi,
                allowAddOptions,
                anonymous,
                hidePreview,
                pin,
                details,
                expireMinutes,
                voteNewOptions,
                confirm,
                dryRun,
                ticket,
            },
            extra,
        ) => {
            try {
                if (action === "create") {
                    if (!groupId) return err("groupId is required for action='create'.");
                    if (!question) return err("question is required for action='create'.");
                    const refused = newPollError(api, { question, options });
                    if (refused) return err(refused);
                    const expiredTime = expireMinutes ? Date.now() + expireMinutes * 60 * 1000 : 0;
                    const pollOpts = {
                        question,
                        options,
                        allowMultiChoices: Boolean(multi),
                        allowAddNewOption: Boolean(allowAddOptions),
                        isAnonymous: Boolean(anonymous),
                        hideVotePreview: Boolean(hidePreview),
                        ...(pin && { pin }),
                        expiredTime,
                    };
                    const { poll: result, pinError } = await createPoll(api, pollOpts, groupId);
                    return ok({
                        action,
                        success: true,
                        groupId,
                        pollId: result?.poll_id ?? null,
                        result,
                        ...(pinError && { pinError }),
                    });
                }

                if (pollId === undefined || pollId === null || String(pollId).trim() === "") {
                    return err(`pollId is required for action='${action}'.`);
                }
                const numericPollId = Number(pollId);

                if (action === "info") {
                    const result = await api.getPollDetail(numericPollId);
                    const voters = details ? await pollVoters(api, result) : undefined;
                    return ok({ action, pollId: numericPollId, poll: result, ...(voters && { voters }) });
                }

                if (action === "vote") {
                    if (!Array.isArray(optionIds) || optionIds.length === 0) {
                        return err("optionIds (non-empty array of numeric option IDs) is required for action='vote'.");
                    }
                    const result = await api.votePoll(numericPollId, optionIds.map(Number));
                    return ok({ action, success: true, pollId: numericPollId, optionIds, result });
                }

                if (action === "unvote") {
                    const result = await api.votePoll(numericPollId, []);
                    return ok({ action, success: true, pollId: numericPollId, result });
                }

                if (action === "add_options") {
                    if (!Array.isArray(options) || options.length === 0) {
                        return err("options (non-empty array of strings) is required for action='add_options'.");
                    }
                    const result = await addPollOptions(api, numericPollId, options, voteNewOptions);
                    return ok({ action, success: true, pollId: numericPollId, added: options.length, result });
                }

                if (action === "lock") {
                    const held = await gate("poll.lock", { pollId: numericPollId }, { confirm, dryRun, ticket }, extra);
                    if (held) return held;
                    const result = await api.lockPoll(numericPollId);
                    return ok({ action, success: true, pollId: numericPollId, result });
                }

                if (action === "share") {
                    const result = await api.sharePoll(numericPollId);
                    return ok({ action, success: true, pollId: numericPollId, result });
                }

                return err(`Unsupported poll action: ${action}`);
            } catch (e) {
                console.error("[mcp-tools] zalo_poll error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_wait_for_message ---
    tools.registerTool(
        "zalo_wait_for_message",
        {
            title: "Wait for Incoming Zalo Message",
            description:
                'Wait for the next incoming message instead of polling: returns at once if one newer than `since` is buffered, else waits up to `timeoutSec` (default 55, max 300) and returns `status: "timeout"`. Returns every waiting message in `messages` (`message` is the first, `cursor` the last); `limit` caps them, `settleMs` waits for a burst. Call zalo_mark_read with `cursor` once handled. ' +
                SYSTEM_EVENTS_NOTE,
            inputSchema: z.object({
                allowUnknown: allowUnknownInput(),
                threadId: z.string().min(1).optional().describe("Only this conversation (omit for all)"),
                since: z.number().int().min(0).optional().describe("Buffer cursor"),
                timeoutSec: z.number().int().min(1).max(300).default(55).describe("Max wait in seconds"),
                limit: z.number().int().min(1).optional().describe("Max messages per call (omit for all waiting)"),
                settleMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_SETTLE_MS)
                    .default(0)
                    .describe(`Wait this long after the first message for a burst (ms, max ${MAX_SETTLE_MS})`),
                details: detailsInput(),
                consumer: consumerSchema,
                view: viewSchema,
            }),
        },
        async ({ threadId, since, timeoutSec = 55, limit, settleMs = 0, details, consumer }, ctx) => {
            // A client that gave a progress token hears from the wait every 20 s, so its own timeout can reset.
            const progress = progressOf(ctx);
            const beat = progress ? setInterval(() => progress(null, null, "waiting for a message"), 20_000) : null;
            try {
                if (typeof buffer?.waitForMessages !== "function") {
                    return err("Live message buffer does not support waitForMessages in this context.");
                }
                const cleanThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
                const clampedSec = Math.max(1, Math.min(300, Number(timeoutSec) || 55));
                const batch = batchParams({ limit, settleMs });
                if (isHiddenThread(cleanThreadId)) return err(HIDDEN_THREAD);
                // A Zalo Bot conversation named without `since`: what waits there unread comes back at once (a bot
                // message can be handed on before the wait starts; the Bot API has no history to catch it up from).
                const given = typeof since === "number" && Number.isFinite(since) ? since : undefined;
                const start =
                    given === undefined &&
                    cleanThreadId &&
                    isBotId(cleanThreadId) &&
                    typeof buffer.readCursor === "function"
                        ? buffer.readCursor(consumer)
                        : given;
                const waited = await buffer.waitForMessages({
                    threadId: cleanThreadId,
                    since: start,
                    timeoutMs: clampedSec * 1000,
                    // The client's cancel (notifications/cancelled, or its HTTP request closing) ends the wait.
                    signal: ctx?.mcpReq?.signal,
                    clientEvents: readsClientEvents(consumer),
                    ...batch,
                });
                const messages = details ? withDetails(eventsView(waited.messages)) : eventsView(waited.messages);
                const hasMore = waited.hasMore;
                return ok(
                    waitResult({
                        messages,
                        hasMore,
                        cursorWhenEmpty: cursorPast(
                            waited.messages,
                            since,
                            buffer._globalCursor,
                            typeof buffer.readCursor === "function" ? buffer.readCursor(consumer) : 0,
                        ),
                        decorate: (msg) => {
                            if (msg.hidden || msg.system) return msg;
                            const tid = String(msg.threadId || "");
                            let threadName = nameCache?.get(tid)?.name || botThreadNames([tid]).get(tid) || null;
                            if (!threadName && tid) {
                                try {
                                    threadName = getDisplayName(tid) || null;
                                } catch {
                                    threadName = null;
                                }
                            }
                            return { ...msg, ...(threadName ? { threadName } : {}) };
                        },
                    }),
                );
            } catch (e) {
                console.error("[mcp-tools] zalo_wait_for_message error:", e.message);
                return err(e.message);
            } finally {
                if (beat) clearInterval(beat);
            }
        },
    );

    /** A conversation the label list does not show, or did not when it was read. */
    const unseenOnLabels = () => {
        const [isHidden, account] = [hiddenNow(), ownIdOf(api) ?? null];
        return (c) => isHidden(c) || labelsLeftOut(account, c);
    };

    // --- zalo_label ---
    tools.registerTool(
        "zalo_label",
        {
            title: "Manage Zalo Conversation Labels",
            description:
                "Conversation labels (tags). Actions: list (labels, ids, version), create (labelText, color, emoji), rename (labelId or labelText, newText), delete (guarded), assign and unassign (threadId or threadIds), update (raw labelData and version; a label left out is deleted, guarded). Read-only: list.",
            inputSchema: z.object({
                action: z
                    .enum(["list", "create", "rename", "delete", "assign", "unassign", "update"])
                    .describe("Label operation"),
                labelId: z.number().int().optional().describe("Label id (or give labelText)"),
                labelText: z
                    .string()
                    .min(1)
                    .optional()
                    .describe("Label name: the new one for create, or the one to act on"),
                newText: z.string().min(1).optional().describe("rename: new name (1-30 chars)"),
                color: z.string().min(1).optional().describe("create/rename: hex, e.g. #0068FF"),
                emoji: z.string().min(1).optional().describe("create/rename"),
                threadId: z.string().min(1).optional().describe("A conversation to assign or unassign"),
                threadIds: z
                    .array(z.string().min(1))
                    .optional()
                    .describe("Several conversations to assign or unassign"),
                threadType: z
                    .enum(["dm", "group"])
                    .optional()
                    .describe("dm or group for every thread given (omit to infer)"),
                labelData: z.array(z.any()).optional().describe("update: full labelData from list"),
                version: z.number().int().optional().describe("update: version from list"),
                confirm: confirmInput("'delete', or an 'update' that removes labels"),
                ticket: ticketInput(),
                dryRun: dryRunInput("'delete' and 'update'"),
            }),
        },
        async (
            {
                action,
                labelId,
                labelText,
                newText,
                color,
                emoji,
                threadId,
                threadIds,
                threadType: threadTypeIn,
                labelData,
                version,
                confirm,
                dryRun,
                ticket,
            },
            extra,
        ) => {
            try {
                if (action === "list") {
                    const res = await api.getLabels();
                    noteLabelsLeftOut(ownIdOf(api) ?? null, res?.labelData, hiddenNow());
                    return ok({
                        action: "list",
                        labelData: Array.isArray(res?.labelData) ? res.labelData : [],
                        version: res?.version ?? 0,
                        lastUpdateTime: res?.lastUpdateTime ?? null,
                    });
                }

                if (action === "create") {
                    if (!labelText || !labelText.trim()) {
                        return err("labelText (the new label's name) is required for action='create'.");
                    }
                    const made = await createLabel(api, labelText, { color, emoji });
                    return ok({ action: "create", success: true, ...made });
                }

                if (action === "rename" || action === "delete") {
                    const ref = labelId !== undefined ? labelId : labelText?.trim();
                    if (ref === undefined || ref === "") {
                        return err(`labelId or labelText is required for action='${action}'.`);
                    }
                    if (action === "rename") {
                        if (!newText?.trim() && color === undefined && emoji === undefined) {
                            return err("newText, color or emoji is required for action='rename'.");
                        }
                        const renamed = await renameLabel(api, ref, newText, { color, emoji });
                        return ok({ action: "rename", success: true, ...renamed });
                    }
                    const done = await deleteLabel(api, ref, {
                        isUnseen: hiddenNow(),
                        guard: (found, conversations) =>
                            gate(
                                "label.delete",
                                { labelId: found.labelId, labelText: found.text, conversations },
                                { confirm, dryRun, ticket },
                                extra,
                            ),
                    });
                    if (done.held !== undefined) return done.held;
                    return ok({ action: "delete", success: true, deleted: true, ...done });
                }

                if (action === "update") {
                    if (!Array.isArray(labelData) || typeof version !== "number" || !Number.isFinite(version)) {
                        return err("labelData (array) and version (number) are required for action='update'.");
                    }
                    // Only a label dropped from the list is asked about; knowing which takes the current list.
                    const current = (await api.getLabels())?.labelData;
                    if (labelsUnseen(current, labelData, hiddenNow())) return err(HIDDEN_THREAD);
                    const removed = removedLabels(current, labelData);
                    const held = await gate(
                        "label.update",
                        { removedLabels: removed, version: Number(version) },
                        { confirm, dryRun, ticket },
                        extra,
                        { applies: removed.length > 0 },
                    );
                    if (held) return held;
                    // The list left out the account's hidden chats: a label that stays keeps them.
                    const updated = await api.updateLabels({
                        labelData: keepUnseen(current, labelData, unseenOnLabels()),
                        version: Number(version),
                    });
                    noteLabelsLeftOut(ownIdOf(api) ?? null, updated?.labelData, hiddenNow());
                    return ok({
                        action: "update",
                        success: true,
                        version: updated?.version ?? version,
                        labelData: updated?.labelData ?? labelData,
                        result: updated,
                    });
                }

                if (action === "assign" || action === "unassign") {
                    const targets = [
                        ...new Set(
                            [
                                ...(threadId ? [String(threadId).trim()] : []),
                                ...(Array.isArray(threadIds) ? threadIds.map((t) => String(t).trim()) : []),
                            ].filter(Boolean),
                        ),
                    ];
                    if (targets.length === 0) {
                        return err(`threadId (or threadIds) is required for action='${action}'.`);
                    }
                    if (labelId === undefined && (!labelText || !labelText.trim())) {
                        return err(`labelId or labelText is required for action='${action}'.`);
                    }

                    // A label names a group as "g<groupId>" and a user by the bare id (spec-actions 9): a bare
                    // group id would be stored as a user conversation.
                    const done = await setLabelConversations(
                        api,
                        labelId !== undefined ? labelId : labelText,
                        targets.map((t) => labelConversationId(t, threadTypeIn)),
                        action === "assign",
                    );
                    return ok({
                        action,
                        success: true,
                        labelId: done.label.id,
                        labelText: done.label.text,
                        threadIds: targets,
                        conversations: done.label.conversations,
                        version: done.version,
                        result: done.updated,
                    });
                }

                return err(`Unsupported label action: ${action}`);
            } catch (e) {
                console.error("[mcp-tools] zalo_label error:", e.message);
                return err(e.message);
            } finally {
                // The stored labels of the conversations (zalo_list_conversations `include: ["state"]`) follow the change.
                if (action !== "list" && !dryRun) rereadConversationState("labels");
            }
        },
    );

    // --- zalo_friend ---
    tools.registerTool(
        "zalo_friend",
        {
            title: "Zalo Friends",
            description:
                "Friends and friend requests. Read-only: status, sent_requests, received_requests, suggestions, list, alias_list, blocked, online, close, last_online, find_phones, qr, common_groups, biz. The others change something (block_feed stops userId seeing your posts); guarded (`dryRun`, `confirm`): reject, undo, remove, block. Send requests sparingly: Zalo restricts heavy senders.",
            inputSchema: z
                .object({
                    allowUnknown: allowUnknownInput(),
                    action: z
                        .enum([
                            "status",
                            "sent_requests",
                            "received_requests",
                            "suggestions",
                            "send",
                            "accept",
                            "reject",
                            "undo",
                            "list",
                            "alias",
                            "alias_list",
                            ...Object.keys(FRIEND_EXTRA_ACTIONS),
                        ])
                        .describe("What to do"),
                    userId: z.string().min(1).optional().describe("Numeric id (zalo_lookup_user finds it)"),
                    message: z.string().optional().describe("send: its text"),
                    alias: z.string().max(200).optional().describe("alias: nickname ('' removes it)"),
                    limit: z.number().int().min(1).optional().describe("list, alias_list, suggestions: max entries"),
                    details: z.boolean().optional().describe("Lists: add avatar, marks, birthday, request source"),
                    ...FRIEND_EXTRA_INPUTS,
                    confirm: confirmInput("a guarded action"),
                    ticket: ticketInput(),
                    dryRun: dryRunInput("'reject', 'undo', 'remove' and 'block'"),
                })
                .strict(),
        },
        async (args, extra) => {
            // The actions added with the action tools run through the shared runner (src/mcp/action-tool.js).
            if (Object.hasOwn(FRIEND_EXTRA_ACTIONS, args.action)) return friendExtra(args, extra);
            const { action, userId, message, limit, alias, details, confirm, dryRun, ticket } = args;
            const needsUser = ["status", "send", "accept", "reject", "undo", "alias"].includes(action);
            const target = userId === undefined ? "" : String(userId).trim();
            if (needsUser) {
                if (!target) return err(`userId is required for action='${action}'.`);
                if (!/^\d{1,30}$/.test(target)) {
                    return err(
                        `userId must be a numeric Zalo id (got "${target}"). zalo_lookup_user finds one from a phone number.`,
                    );
                }
            }
            if (action === "reject" || action === "undo") {
                const key = action === "reject" ? "friend.reject" : "friend.undoRequest";
                const held = await gate(key, { userId: target }, { confirm, dryRun, ticket }, extra);
                if (held) return held;
            }
            try {
                switch (action) {
                    case "status":
                        return ok({
                            action,
                            ...friendStatusFrom(await api.getFriendRequestStatus(target), target, { details }),
                        });
                    case "sent_requests": {
                        // Zalo's "none sent" (112) is an empty list, not a failure.
                        const requests = sentRequestsFrom(await readSentRequests(api), { details });
                        return ok({ action, count: requests.length, requests });
                    }
                    case "received_requests": {
                        const requests = receivedRequestsFrom(await api.getFriendRecommendations(), { details });
                        return ok({ action, count: requests.length, requests });
                    }
                    case "suggestions": {
                        const feed = await api.getFriendRecommendations();
                        const { total, suggestions } = suggestionsFrom(feed, { details, limit });
                        const count = suggestions.length;
                        return ok({ action, total, count, truncated: count < total, suggestions });
                    }
                    case "send": {
                        const source = requestSourceOf(args.source, { userId: target, groupId: args.groupId });
                        const { nowFriends } = await sendRequest(api, target, message ?? "", source);
                        return ok({ action, success: true, userId: target, ...(nowFriends && { nowFriends }) });
                    }
                    case "accept":
                        await api.acceptFriendRequest(target);
                        return ok({ action, success: true, userId: target });
                    case "reject":
                        await api.rejectFriendRequest(target);
                        return ok({ action, success: true, userId: target });
                    case "undo":
                        await api.undoFriendRequest(target);
                        return ok({ action, success: true, userId: target });
                    case "list": {
                        const all = await api.getAllFriends();
                        if (Array.isArray(all)) noteProfiles(all);
                        const { total, friends } = friendsFrom(all, limit, { details });
                        if (details) {
                            await refreshEmojiStatuses(api);
                            for (const f of friends) Object.assign(f, emojiStatusFields(api, f.userId));
                        }
                        return ok({ action, total, count: friends.length, truncated: friends.length < total, friends });
                    }
                    case "alias": {
                        const nick = alias === undefined ? "" : String(alias).trim();
                        if (nick) {
                            // The same call as the CLI's `friend alias` (the session takes the alias first).
                            await api.changeFriendAlias(nick, target);
                            // `contacts.name` is what senderDisplayName and mentions read (db.getDisplayName);
                            // the nickname is the name Zalo will show from now on, so it is written there at once.
                            rememberContactName(target, nick);
                            noteAliasSet(target, nick);
                            return ok({ action, success: true, userId: target, alias: nick });
                        }
                        await api.removeFriendAlias(target);
                        noteAliasSet(target, null);
                        // Without the nickname the contact is shown by their profile name again; fetch it so the
                        // cached name does not stay the removed nickname. Best effort: the removal already stuck.
                        try {
                            const info = await api.getUserInfo(target);
                            const p = info?.changed_profiles?.[target] || info?.unchanged_profiles?.[target] || null;
                            if (p) noteProfiles(new Map([[String(target), p]]));
                            const shown = pickName(target, { ...p, alias: null }).name || null;
                            if (shown) rememberContactName(target, shown);
                        } catch (e) {
                            console.error(`[mcp-tools] zalo_friend alias: profile name not refreshed: ${e.message}`);
                        }
                        return ok({ action, success: true, userId: target, alias: null });
                    }
                    case "alias_list": {
                        // No limit: every page, as Zalo pages its alias list (src/core/list-all.js); a limit is
                        // one page of that size.
                        let items;
                        let note = null;
                        if (limit === undefined) {
                            const all = await allAliases(api);
                            items = all.items;
                            note = all.paging.note;
                        } else {
                            const res = await api.getAliasList(limit, 1);
                            items = Array.isArray(res?.items) ? res.items : [];
                        }
                        const aliases = items
                            .filter((i) => i && i.userId !== undefined && i.userId !== null)
                            .map((i) => ({ userId: String(i.userId), alias: i.alias ?? null }));
                        return ok({ action, count: aliases.length, aliases, ...(note && { note }) });
                    }
                    default:
                        return err(`Unsupported friend action: ${action}`);
                }
            } catch (e) {
                console.error("[mcp-tools] zalo_friend error:", e.message);
                // 'send' and 'undo' keep the CLI's wording for Zalo's refusal codes (already friends, blocked,
                // too many requests taken back, ...), read from the error's code.
                const code = errorCodeOf(e);
                const known =
                    action === "send"
                        ? describeFriendAddError(code, target)
                        : action === "undo"
                          ? describeFriendUndoError(code, target)
                          : null;
                return err(known || e.message);
            }
        },
    );

    // --- zalo_group ---
    tools.registerTool(
        "zalo_group",
        {
            title: "Zalo Groups",
            description:
                "Groups (members: zalo_get_group_members). Read-only: info, blocked, pending, link_info, link_preview, invite_boxes, invite_info, members_info, community_check, verify_status (these two never for a sender who is not the owner). Only the owner in person: upgrade_community, verify_message. The others change something; guarded (`dryRun`, `confirm`): leave, remove_member, remove_admin, transfer_owner, block_member, disperse, disable_link, settings turning join approval off. An owner leaves with `newOwner` or `randomOwner`.",
            inputSchema: z
                .object({
                    action: z
                        .enum([
                            "leave",
                            "info",
                            "create",
                            "add_members",
                            "remove_member",
                            "rename",
                            ...Object.keys(GROUP_EXTRA_ACTIONS),
                        ])
                        .describe("What to do"),
                    groupId: z.string().min(1).optional().describe("The group (not for links, lists)"),
                    name: z.string().optional().describe("create, rename"),
                    userIds: z
                        .array(z.string().min(1))
                        .min(1)
                        .max(100)
                        .optional()
                        .describe("User ids (create, add_members: max 50, admins, block, approve, members_info)"),
                    userId: z.string().min(1).optional().describe("User id (remove_member, transfer_owner, invite_to)"),
                    silent: z.boolean().optional().describe("leave: hide the notice from members"),
                    newOwner: z.string().min(1).optional().describe("leave as owner: user id of the next owner"),
                    randomOwner: z.boolean().optional().describe("leave as owner: Zalo picks the next owner"),
                    ...GROUP_EXTRA_INPUTS,
                    allowUnknown: allowUnknownInput(),
                    confirm: confirmInput("a guarded action"),
                    ticket: ticketInput(),
                    dryRun: dryRunInput("the actions asked about first (listed above)"),
                })
                .strict(),
        },
        async (args, extra) => {
            // The actions added with the action tools run through the shared runner (src/mcp/action-tool.js).
            if (PERSONS_ONLY.includes(args.action)) {
                const who = callerOf(null);
                const person = args.typedByOwner === true && who?.unmarked === true;
                const agents = who?.agent || server?.caller?.agent;
                if (!person || agents || args.forMsgId || args.callId) return err(ONLY_A_PERSON);
            }
            if (Object.hasOwn(GROUP_EXTRA_ACTIONS, args.action)) return groupExtra(args, extra);
            const { action, groupId, name, userIds, userId, silent, newOwner, randomOwner, confirm, dryRun, ticket } =
                args;
            const gid = groupId === undefined ? "" : String(groupId).trim();
            if (["leave", "info", "add_members", "remove_member", "rename"].includes(action)) {
                if (!gid) return err(`groupId is required for action='${action}'.`);
                if (!/^\d{1,30}$/.test(gid)) {
                    return err(
                        `groupId must be a numeric Zalo group id (got "${gid}"). zalo_search_threads finds one by name.`,
                    );
                }
            }
            const badId = (id) => !/^\d{1,30}$/.test(id);
            let members = [];
            if (action === "create" || action === "add_members") {
                members = [...new Set((userIds ?? []).map((u) => String(u).trim()))];
                if (members.length === 0) return err(`userIds is required for action='${action}'.`);
                const bad = members.find(badId);
                if (bad !== undefined) {
                    return err(
                        `userIds must be numeric Zalo ids (got "${bad}"). zalo_lookup_user finds one from a phone number.`,
                    );
                }
            }
            const target = userId === undefined ? "" : String(userId).trim();
            if (action === "remove_member") {
                if (!target) return err("userId is required for action='remove_member'.");
                if (badId(target)) {
                    return err(
                        `userId must be a numeric Zalo id (got "${target}"). zalo_get_group_members lists a group's members.`,
                    );
                }
            }
            const groupName = name === undefined ? "" : String(name).trim();
            if ((action === "create" || action === "rename") && !groupName) {
                return err(`name is required for action='${action}'.`);
            }

            if ((newOwner !== undefined || randomOwner !== undefined) && action !== "leave") {
                return err("newOwner and randomOwner are only for action='leave'.");
            }
            // A leave is read first: the owner's leave without a successor, or a successor who is not a member, is
            // refused before the guard and before anything is sent (src/core/group-departure.js).
            let leavePlan = null;
            if (action === "leave") {
                try {
                    leavePlan = await planLeave(api, {
                        groupId: gid,
                        ownId: ownIdOf(api) || null,
                        newOwner,
                        randomOwner: randomOwner === true,
                    });
                } catch (e) {
                    return err(departureMessage(e, "mcp"));
                }
            }

            // After validation, before Zalo: a refused call changes nothing and says exactly how to retry.
            if (action === "leave" || action === "remove_member") {
                const held = await gate(
                    action === "leave" ? "group.leave" : "group.removeMember",
                    action === "leave"
                        ? {
                              groupId: gid,
                              silent: silent === true || leavePlan.community,
                              newOwner: leavePlan.newOwner,
                              randomOwner: leavePlan.handOver === "random",
                          }
                        : { groupId: gid, userIds: [target] },
                    { confirm, dryRun, ticket },
                    extra,
                );
                if (held) return held;
            }

            try {
                switch (action) {
                    case "info": {
                        const info = groupInfoFrom(
                            await getGroupInfoWatched(api, ownIdOf(api) || null, [String(gid)]),
                            gid,
                            { details: args.details },
                        );
                        if (!info) {
                            return err(
                                `Zalo's answer does not include group ${gid}: this account is not in it, or it is not ` +
                                    "a group id (a 1-1 conversation's id is the other person's uid).",
                            );
                        }
                        const { avatarMembers } = info.avatar ? {} : groupFace(gid, ownIdOf(api) || null);
                        if (avatarMembers) askGroupFaces(api, [String(gid)], { ownId: ownIdOf(api) || null });
                        return ok({ action, ...info, ...(avatarMembers && { avatarMembers }) });
                    }
                    case "create": {
                        const made = createdGroupFrom(await api.createGroup({ name: groupName, members }), members);
                        if (!made.groupId)
                            return err("Zalo did not return a group id; the group may not have been created.");
                        // Which one it is, is not told where hidden chats are not.
                        if (made.existed && isHiddenThread(made.groupId))
                            return err(
                                "No group was made: Zalo gave one these people already have, and this server does not show it.",
                            );
                        return ok({
                            action,
                            groupId: made.groupId,
                            name: groupName,
                            added: made.added,
                            failed: made.failed,
                            ...(made.existed && { existed: true }),
                            ...(made.reasons && { reasons: made.reasons }),
                        });
                    }
                    case "add_members": {
                        assertWithin(api, { addPeople: members });
                        const change = memberChangeFrom(await api.addUserToGroup(members, gid), members);
                        if (change.done.length === 0) {
                            const why = change.errorData
                                ? ` (Zalo's error codes: ${JSON.stringify(change.errorData)}` +
                                  `${change.reasons ? `; ${JSON.stringify(change.reasons)}` : ""})`
                                : "";
                            return err(
                                `Zalo did not add any of the ${members.length} member(s) to group ${gid}${why}.`,
                            );
                        }
                        return ok({
                            action,
                            groupId: gid,
                            added: change.done,
                            failed: change.failed,
                            ...(change.errorData && { errorData: change.errorData }),
                            ...(change.reasons && { reasons: change.reasons }),
                        });
                    }
                    case "remove_member": {
                        const change = memberChangeFrom(await api.removeUserFromGroup([target], gid), [target]);
                        if (change.failed.length > 0) {
                            return err(
                                `Zalo did not remove ${target} from group ${gid}: not a member, or this account is not ` +
                                    "allowed to remove members (a group's owner or an admin can).",
                            );
                        }
                        return ok({ action, success: true, groupId: gid, userId: target });
                    }
                    case "rename": {
                        // The same call as the CLI's `group rename` (the session takes the name first).
                        await api.changeGroupName(groupName, gid);
                        return ok({ action, success: true, groupId: gid, name: groupName });
                    }
                    case "leave": {
                        const quiet = silent === true || leavePlan.community;
                        const res = await runLeave(api, leavePlan, { silent: quiet });
                        const memberError = Array.isArray(res?.memberError) ? res.memberError : [];
                        // As Zalo does on the API's success: the group's local history goes now (or is kept flagged,
                        // groups.onLeave), whether or not a listener sees the echo.
                        const exit = await recordOwnExit({ ownId: ownIdOf(api), groupId: gid, reason: "leave" });
                        return ok({
                            action,
                            success: true,
                            groupId: gid,
                            silent: quiet,
                            ...(res.handOver && { ownership: res.handOver, newOwner: res.newOwner }),
                            ...(memberError.length > 0 && { memberError }),
                            ...exit,
                        });
                    }
                    default:
                        return err(`Unsupported group action: ${action}`);
                }
            } catch (e) {
                console.error("[mcp-tools] zalo_group error:", e.message);
                if (action === "leave" && NOT_A_MEMBER_CODES.includes(Number(e.code ?? extractErrorCode(e.message)))) {
                    return err(
                        `This account is not in group ${gid} (already left, or never joined), so there is nothing to leave.`,
                    );
                }
                if (
                    action === "remove_member" &&
                    Number(e.code ?? extractErrorCode(e.message)) === REMOVE_NOT_IN_GROUP
                ) {
                    return err(
                        `Zalo says ${target} is not in group ${gid} ("${e.message}", code ${REMOVE_NOT_IN_GROUP}).`,
                    );
                }
                return err(e.message);
            }
        },
    );

    // --- The action tools: one per area, each action the call its CLI command makes (src/mcp/actions-*.js) ---
    tools.registerTool(
        "zalo_conversation",
        CONVERSATION_META,
        actionTool("zalo_conversation", CONVERSATION_ACTIONS, toolCtx),
    );
    tools.registerTool("zalo_profile", PROFILE_META, actionTool("zalo_profile", PROFILE_ACTIONS, toolCtx));
    tools.registerTool("zalo_auto_reply", AUTO_REPLY_META, actionTool("zalo_auto_reply", AUTO_REPLY_ACTIONS, toolCtx));
    tools.registerTool(
        "zalo_quick_message",
        QUICK_MESSAGE_META,
        actionTool("zalo_quick_message", QUICK_MESSAGE_ACTIONS, toolCtx),
    );
    tools.registerTool("zalo_catalog", CATALOG_META, actionTool("zalo_catalog", CATALOG_ACTIONS, toolCtx));
    tools.registerTool("zalo_bank", BANK_META, actionTool("zalo_bank", BANK_ACTIONS, toolCtx));
    tools.registerTool("zalo_cloud", CLOUD_META, actionTool("zalo_cloud", CLOUD_ACTIONS, toolCtx));
    tools.registerTool("zalo_sticker", STICKER_META, actionTool("zalo_sticker", STICKER_ACTIONS, toolCtx));
    tools.registerTool("zalo_link", LINK_META, actionTool("zalo_link", LINK_ACTIONS, toolCtx));

    // --- zalo_official: the oa / zbs / social commands, run as the CLI runs them (./official-tool.js) ---
    // `bot me` on a bot linked to this account reads it through the account's bot store (src/core/zbot/account-bots.js).
    tools.registerTool(
        "zalo_official",
        officialMeta(),
        officialTool(toolCtx, {
            logins: () => allowedOfficialLogins(ownIdOf(api)),
            accountBots: accountDir
                ? {
                      slugs: () => Object.keys(accountBots(accountDir)),
                      me: (slug) => accountBotMe(accountDir, slug, (token) => createBotClient({ token })),
                  }
                : null,
        }),
    );

    // --- zalo_read ---
    tools.registerTool(
        "zalo_read",
        {
            title: "Read From Zalo's API",
            description:
                "Run one of Zalo's read-only endpoints no other tool covers (media galleries, sticker and GIF catalogs, profile rank, block list, search history, delivery and seen status, group quota and role, and more). Omit `name` to list them with their arguments.",
            inputSchema: z.object({
                name: z.enum(READ_NAMES).optional().describe("The read (omit to list all)"),
                args: z.record(z.string(), z.any()).optional().describe("Its arguments by name, ids as strings"),
            }),
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async ({ name, args }) => {
            if (!name) return ok({ reads: describeReads() });
            try {
                // A paged read with no page chosen is read to its end (READ_PAGERS in src/zalo/reads.js).
                const { data, paging } = await callReadAll(api, name, args || {});
                return ok({ name, data: data ?? null, ...(paging?.note && { note: paging.note }) });
            } catch (e) {
                // Why a message was not translated, as data beside the sentence: a stable code, and whether asking
                // again can help.
                if (e instanceof TranslateError) {
                    const { message, code, canRetry } = e;
                    return { ...err(message), structuredContent: { error: message, code, canRetry } };
                }
                if (!(e instanceof ReadUsageError)) console.error("[mcp-tools] zalo_read error:", e.message);
                return err(e.message);
            }
        },
    );

    // --- zalo_write ---
    tools.registerTool(
        "zalo_write",
        {
            title: "Change Something Through Zalo's API",
            description:
                "Make one of Zalo's state-changing calls no other tool covers (reminder RSVP, notes and reminders with a repeat rule, board pins, topic removal, bulk recall, suggested-friend cleanup, OA block, and more). Omit `name` to list them with `risk` and `verified`. Always guarded, even with confirmMode off: `dryRun: true` first (it shows the request), then `confirm: true` where allowed.",
            inputSchema: z.object({
                name: z.enum(WRITE_NAMES).optional().describe("The write (omit to list all)"),
                args: z.record(z.string(), z.any()).optional().describe("Its arguments by name, ids as strings"),
                dryRun: z.boolean().optional().describe("Return the request that would be sent; send nothing"),
                confirm: confirmInput("a real call (not needed with dryRun)"),
                ticket: ticketInput(),
            }),
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        },
        async ({ name, args, dryRun, confirm, ticket }, extra) => {
            if (!name) return ok({ writes: describeWrites() });
            // Arguments first, as for every guarded action: a call missing one is refused as the typo it is, before
            // anyone is asked to confirm a request that could not be sent. Building the request sends nothing; a
            // failure that is not about the arguments is left to the call itself.
            try {
                buildWrite(api, name, args || {});
            } catch (e) {
                if (e instanceof ReadUsageError) return err(e.message);
            }
            // dryRun is the write's own: it returns the request itself, so only a real call is gated. A raw
            // endpoint runner stays gated even in confirmMode "off". One write the owner can approve ahead of time:
            // voice-to-text (preapproveVoiceToText), which nobody else sees; the call still says `confirm: true`.
            const powers = powersInEffect(callerOf());
            const asks = modeUnderPowers("agent", "write.run", powers) === "human";
            const preapproved =
                !asks &&
                name === "voice-to-text" &&
                confirm === true &&
                resolvePreapproveVoiceToText({ config, accountId: ownIdOf(api) || undefined }).enabled;
            if (!dryRun && preapproved && powers)
                router?.notePower?.(callerOf(), { power: "risky", action: "write.run", outcome: "used" });
            if (!dryRun && !preapproved) {
                const def = WRITES[name];
                const held = await gate(
                    "write.run",
                    { name, risk: def?.risk, verified: def?.verified, args: args || {} },
                    { confirm, ticket },
                    extra,
                    { always: true },
                );
                if (held) return held;
            }
            try {
                let sent = args || {};
                // The search history is written whole, and its list left out the account's hidden chats.
                if (name === "recent-search-update" && !dryRun && hiddenIds().length > 0) {
                    const { data: now } = await callReadAll(api, "recent-searches", {});
                    const typeOf = (id) => resolveThreadType(id);
                    sent = { ...sent, listRecent: keepHiddenSearches(now, sent.listRecent, hiddenNow(), typeOf) };
                }
                const data = await callWrite(api, name, sent, { dryRun: dryRun === true });
                return ok(dryRun ? data : { name, data: data ?? null });
            } catch (e) {
                if (e instanceof ReadUsageError) return err(e.message);
                console.error("[mcp-tools] zalo_write error:", e.message);
                // Voice to text: whether asking again can help, as data beside the sentence.
                if (name !== "voice-to-text") return err(e.message);
                return { ...err(e.message), structuredContent: { error: e.message, ...voiceRequestFailure(e) } };
            }
        },
    );

    // --- zalo_file: the account's upload store, for callers on another machine (src/mcp/file-tool.js) ---
    tools.registerTool("zalo_file", FILE_META, fileTool(toolCtx));

    // --- zalo_inbox: who the caller is among the account's agents (src/mcp/inbox-tool.js) ---
    tools.registerTool(
        "zalo_inbox",
        INBOX_META,
        inboxHandler({
            callerOf,
            routingNow,
            presence: buffer?.agentPresence ?? null,
            router,
            assistant: buffer?.assistant ?? null,
            // `route_test` on a Zalo Bot conversation: as the bot channel hands its messages to the router.
            botRoute: (p) => buffer?.bots?.routeContext?.(p) ?? null,
            // `resend`: the messages that expired while the webhook's receiver was away.
            resendExpired: () => buffer?.resendExpired?.() ?? null,
            // `origin`: whether this engine sent a message (an agent, a notice, a staff relay), as for its own echo.
            sentHere: buffer?.sentBy
                ? async (id) =>
                      (await ownMessageOrigin(
                          { msgId: id, cliMsgId: id },
                          {
                              agentSends: buffer.agentSends ?? null,
                              engineIds: buffer.engineIds ?? null,
                              sentBy: buffer.sentBy,
                          },
                      )) === "engine"
                : null,
        }),
    );
}
