/**
 * Message commands — send text, images, files, cards, bank cards, QR transfers,
 * stickers, reactions, delete, forward, pin.
 */

import { existsSync, readFileSync } from "node:fs";
import { withUserIdHint } from "../core/user-id-hint.js";
import { basename, extname, resolve, join } from "path";
import { InvalidArgumentError } from "commander";
import { getApi, getOwnId } from "../core/zalo-client.js";
import { withCurrentSenderNames } from "../core/current-user-names.js";
import { success, error, info, output, warning } from "../utils/output.js";
import { sendRefusal } from "../core/group-exit.js";
import { parseIntOption } from "../utils/parse-options.js";
import { readJsonInput } from "../utils/json-input.js";
import { cliFileItems, collect, consumeCliSent, materializeCliFiles } from "../utils/cli-files.js";
import { parseThreadTypeArg, parseReportReason } from "../utils/cli-args.js";
import { assertWithin } from "../core/account-limits.js";
import { getActive } from "../core/accounts.js";
import { getAccountDir, getAccountDbPath } from "../core/credentials.js";
import { hiddenAccess } from "../utils/hidden-access.js";
import {
    initDb,
    getMessages,
    getAllMessagesInRange,
    getMessageForAction,
    getDisplayName,
    getThreadType,
} from "../core/db.js";
import { parseDateBound, parsePeriod } from "../utils/date-range.js";
import { sendViaDaemon, getDaemonChannel, getSyncChannel, syncViaDaemon } from "../core/daemon-channel.js";
import { AROUND_LIMIT, cachedAround, fetchAndCacheHistory } from "../core/history-fetch.js";
import { classifyLiveMessage } from "../zalo/transfer-sync/message-types.js";
import { downloadSyncedMedia } from "../core/sync-v2/media.js";
import { scopeOf } from "../core/keystore/index.js";
import { decryptToTempfile, removeMediaTemp } from "../core/media-deliver.js";
import { describeZaloError } from "../core/sync-v2/board.js";
import {
    cachedCliMsgId,
    cachedReplyTo,
    cachedMessageById,
    reactionCliMsgId,
    recallCliMsgId,
} from "../core/cached-message.js";
import { addDetails, messageExtras, withReactions } from "../core/message-extras.js";
import { withReceipts } from "../core/message-receipts.js";
import { findSticker, fullSticker, searchStickers } from "../core/stickers.js";
import { chatEventOf } from "../core/chat-events.js";
import { forwardCached } from "../core/forward.js";
import { undoPayload } from "../zalo/custom/group-visibility.js";
import { fetchMemberNames } from "../core/group-members.js";
import { pinOfRow } from "../core/message-pin.js";
import { listPins, pinMessage, unpinMessage } from "../zalo/custom/pin.js";
import { expandMentions, parseMentionSpecs, shiftStyles, ALL_MENTION_UID } from "../zalo/format/mentions.js";
import { applySelfThreadAlias } from "../utils/my-documents.js";
import { buildQuote, resolveQuoteSender } from "../utils/quote.js";
import { urgencyLevel } from "../zalo/format/urgency.js";
import { registerMsgSearch } from "./msg-search.js";
import { registerMsgMedia } from "./msg-media.js";
import { markdownToZalo, resolveSendFormat } from "../zalo/format/markdown.js";
import { splitMessage, sendParts } from "../zalo/format/split-message.js";
import { watchUploads } from "../zalo/upload-watch.js";
import { checkRanges, numberingRestarts } from "../zalo/format/ranges.js";
import { findNonMembers } from "../core/known-ids.js";
import { guardSubcommand } from "../core/confirm-guard.js";
import { sendTyping } from "../core/typing.js";
import { reportMessages } from "../core/report-evidence.js";
import { stripImageMetadata } from "../zalo/strip-metadata.js";
import { leftUnreadReply, seenMessages } from "../core/receipts.js";
import { cloudPlaceOf } from "../core/cloud-place.js";

/**
 * Open the active account's SQLite cache.
 *
 * Best-effort on purpose: every caller here has a useful fallback for "no
 * account, no cache file, or a db that will not open", so this reports that
 * as false rather than failing the command.
 *
 * @returns {boolean} true when db.js is initialized and safe to query
 */
function openAccountDb() {
    try {
        const acc = getActive();
        if (!acc) return false;
        initDb(getAccountDbPath(acc.ownId));
        return true;
    } catch {
        return false;
    }
}

/**
 * Display name for a `@[uid]` mention token, or null.
 *
 * Never throws. A name that cannot be looked up degrades to the uid, which
 * still tags the right person — failing the whole send over a cache miss
 * would be a far worse trade.
 *
 * @param {string} uid
 * @param {boolean} cacheOpen - whether openAccountDb() succeeded
 * @returns {string|null}
 */
function mentionName(uid, cacheOpen) {
    if (!cacheOpen) return null;
    try {
        return getDisplayName(uid);
    } catch {
        return null;
    }
}

/**
 * Ask Zalo for the names the local cache could not supply.
 *
 * The cache only knows someone who has already spoken — `senderName` comes
 * off their messages — so a member who has never posted in the group would
 * be tagged as a bare uid. `getGroupMembersInfo` takes the whole missing set
 * in one call, and only runs when there is something missing, so the common
 * case still costs no network at all.
 *
 * Nothing is written back. `msg send` writes nothing to zalo.db (the maintainer,
 * 2026-09-30: "the msg send should not write anything, the data will come
 * from live listener or sync"), so a member the cache cannot name costs this
 * one lookup on every send until the listener or a sync learns their name.
 *
 * Never throws: no session, not a member of that group, or an API hiccup all
 * leave the uid in place, which is still a valid mention. The lookup itself is
 * shared with `zalo_get_group_members` (src/core/group-members.js).
 *
 * @param {string[]} uids - uids the cache had no name for
 * @returns {Promise<Map<string, string>>} uid → display name, for those found
 */
async function fetchMentionNames(uids) {
    if (uids.length === 0) return new Map();
    try {
        return (await fetchMemberNames(getApi(), uids)).names;
    } catch {
        return new Map(); // no session: fall back to the uid — see the doc comment
    }
}

/**
 * {@link cachedMessageById} for the active account, opening its cache first.
 *
 * The lookup is shared with the MCP tools (src/core/cached-message.js); only
 * opening the db is the CLI's own. Null when there is no account or no cache.
 *
 * @param {string} threadId
 * @param {string} msgId
 * @returns {{cliMsgId: string, uidFrom: string|null}|null}
 */
function cachedInAccount(threadId, msgId) {
    return openAccountDb() ? cachedMessageById(threadId, msgId) : null;
}

/**
 * Whether a conversation is a group, for commands that can act on either.
 *
 * `-t` wins whenever something set it: the user, or the preAction hook that
 * fills it in from the cache for a `threadId` argument. When it is still at
 * its default -- e.g. `msg pin <msgId>`, where the conversation comes from the
 * cached message rather than an argument -- the cache decides, and the
 * default (0) applies only to a conversation the cache has never seen.
 *
 * @param {string} threadId
 * @param {object} opts - the command's options
 * @param {import("commander").Command} cmd
 * @returns {boolean}
 */
function threadIsGroup(threadId, opts, cmd) {
    if (cmd?.getOptionValueSource?.("type") === "default") {
        try {
            const kind = openAccountDb() ? getThreadType(threadId) : null;
            if (kind) return kind === "group";
        } catch {
            /* fall back to the flag */
        }
    }
    return Number(opts.type) === 1;
}

/**
 * Commander parser for `--urgency`: `important` → 1, `urgent` → 2. The
 * mapping is src/zalo/format/urgency.js, which `zalo_send_message` shares.
 *
 * @param {string} value
 * @returns {number}
 * @throws {InvalidArgumentError} for anything else
 */
function parseUrgency(value) {
    const level = urgencyLevel(value);
    if (!level) throw new InvalidArgumentError("Expected one of: important, urgent.");
    return level;
}

/**
 * Report a refusal: the error line, and a non-zero exit.
 *
 * @param {string} message
 */
function refuse(message) {
    error(message);
    process.exitCode = 1;
}

/**
 * A history row built with the classifier every other capture path uses.
 *
 * `msg history` is a third way into the cache, beside the listener and the
 * mobile sync, and it used to carry its own mapping: the raw live msgType
 * (chat.photo) as the row type -- the very spelling a one-off migration had to
 * clean out -- and no has_attachment, so replaying a synced photo overwrote it
 * to 0 and sync-media never fetched it again. It also won the merge below over
 * the correctly classified cached row, so even the printed history showed the
 * raw spelling.
 *
 * @param {object} data - a live-encoded message payload (msgType string + content)
 * @param {string} threadId
 * @returns {object} the row as printed; `raw_data` is dropped before output
 */
function historyRow(data, threadId) {
    const info = classifyLiveMessage(data || {});
    return {
        msgId: data?.msgId,
        threadId,
        senderId: data?.uidFrom || null,
        senderName: data?.dName || null,
        text: info.text,
        timestamp: data?.ts ? Number(data.ts) : null,
        type: info.type,
        has_attachment: info.hasAttachment ? 1 : 0,
        raw_data: info.raw,
    };
}

/** The picture types a report takes, by extension. */
const REPORT_IMAGE_TYPE = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

/**
 * A local picture as evidence for a report, without what the camera wrote into it.
 *
 * @param {string} path
 * @returns {{name: string, type: string, bytes: Uint8Array}}
 */
function reportImage(path) {
    const type = REPORT_IMAGE_TYPE[extname(path).toLowerCase()];
    if (!type) throw new Error(`${basename(path)} is not a jpg, png or webp picture. Nothing was sent.`);
    const bytes = readFileSync(resolve(path));
    return { name: basename(path), type, bytes: stripImageMetadata(bytes)?.bytes ?? bytes };
}

/**
 * `msg history --around`: the messages on both sides of one. Zalo is asked by whichever process holds the account (the
 * daemon when there is one), which caches them; the answer is read from the cache.
 *
 * @param {object} api - a logged-in session
 * @param {{threadId: string, threadType: number, msgId: string, count: number, ownId: string, details: boolean}} what
 * @returns {Promise<object>} the reply; `note` when Zalo could not be asked
 * @throws {Error} when that message is neither cached nor served by Zalo
 */
async function historyAround(api, { threadId, threadType, msgId, count, ownId, details }) {
    const accountDir = getAccountDir(ownId);
    initDb(join(accountDir, "zalo.db"));
    const params = { threadId, threadType, limit: count, aroundMsgId: msgId };
    let note = null;
    try {
        const daemon = getDaemonChannel(accountDir);
        const answer = daemon ? await syncViaDaemon(accountDir, { stage: "history", params }) : null;
        if (answer && !answer.ok) throw new Error(daemonHistoryFailure(answer, daemon.pid));
        if (!answer) await fetchAndCacheHistory(api, threadId, threadType, params);
    } catch (e) {
        note = `Zalo was not asked: ${e.message}`;
    }
    const page = cachedAround(threadId, msgId, count);
    if (!page) {
        throw new Error(
            `Message ${msgId} of this conversation is not cached${note ? ` (${note})` : ""}, and Zalo did not return it. ` +
                "`zalo-agent sync` restores older ones from your phone.",
        );
    }
    const messages = await withCurrentSenderNames(
        api,
        withReceipts(withReactions(page.rows.map((m) => cachedHistoryRow(m, details, accountIds(api, ownId)))), {
            threadId,
            ownId,
            details,
        }),
        threadType === 0 ? [threadId] : [],
    );
    return {
        threadId,
        threadType: threadType === 0 ? "dm" : "group",
        around: String(msgId),
        count: messages.length,
        source: "sqlite",
        hasMore: page.hasOlder,
        hasNewer: page.hasNewer,
        ...(note && { note }),
        messages,
    };
}

/** One message as `msg history` prints it for a person. */
function printHistoryLine(m) {
    const date = m.timestamp ? new Date(m.timestamp).toLocaleString() : "?";
    const name = m.senderDisplayName || m.senderId || "?";
    const mediaInfo = m.mediaCached ? ` [Media: zalo-agent msg media ${m.msgId}]` : "";
    console.log(`  [${date}] ${name}: ${(m.text || "").slice(0, 200)}${mediaInfo}`);
}

/** The account's own id and the id its My Documents goes by, when the session says it. */
function accountIds(api, ownId) {
    let send2me = null;
    try {
        send2me = api?.getContext?.()?.loginInfo?.send2me_id ?? null;
    } catch {
        /* no session: the own id alone */
    }
    return { ownId: ownId ? String(ownId) : null, selfIds: send2me === null ? [] : [String(send2me)] };
}

/**
 * A cached row as `msg history` shows it, with the fields zalo_get_history adds (src/core/message-extras.js).
 *
 * @param {object} m - a `messages` row
 * @param {boolean} [details] - with what only a screen draws
 * @param {{ownId: string|null, selfIds?: string[]}} [account] - for `mediaCloud` (src/core/cloud-place.js)
 * @returns {object}
 */
function cachedHistoryRow(m, details = false, account = { ownId: null }) {
    const mediaCloud = cloudPlaceOf(m, account);
    const event = chatEventOf(m, account.ownId);
    return {
        msgId: m.msgId,
        threadId: m.threadId,
        senderId: m.senderId,
        senderName: m.senderName,
        text: m.text,
        timestamp: m.timestamp,
        type: m.type,
        mediaCached: Boolean(m.localPath),
        ...(m.has_attachment && { hasAttachment: true }),
        ...(mediaCloud && { mediaCloud }),
        ...(event && { event }),
        ...rowFields(m, details),
    };
}

/**
 * What a history row says besides its columns, cached or just fetched: `cliMsgId`, `msgStatus`, `replyTo` and the
 * extra fields, each only when the row has it.
 *
 * @param {object} m - a `messages` row, or one of {@link historyRow}
 * @param {boolean} details
 * @returns {object}
 */
function rowFields(m, details) {
    const row = typeof m.raw_data === "string" ? m : { ...m, raw_data: JSON.stringify(m.raw_data ?? {}) };
    const cliMsgId = cachedCliMsgId(row);
    const replyTo = cachedReplyTo(row);
    const fields = {
        ...(cliMsgId && { cliMsgId }),
        ...((m.msgStatus ?? null) !== null && { msgStatus: m.msgStatus }),
        ...(replyTo && { replyTo }),
        ...messageExtras(row),
    };
    return details ? addDetails(fields, row) : fields;
}

/**
 * Why a running daemon did not hand back `msg history`'s fetch.
 *
 * Every case ends the command with nothing fetched or written in this process:
 * the daemon holds the account's one web session and is its one db writer, so
 * doing either beside it is exactly what the hand-off exists to prevent. The
 * only way past a daemon is for it to be gone, which a re-run finds out.
 *
 * @param {{status?: number, error?: string, disconnected?: boolean, busyStage?: string,
 *   busySince?: number}} r - syncViaDaemon's refusal
 * @param {number} pid - the daemon's
 * @returns {string} the reason, to follow "History fetch failed: "
 */
function daemonHistoryFailure(r, pid) {
    const who = `the listen/mcp daemon (pid ${pid})`;
    if (r.status === 409) {
        const since = r.busySince ? `, started ${Math.round((Date.now() - Number(r.busySince)) / 1000)}s ago` : "";
        return (
            `${who} is running a ${r.busyStage || "sync"} stage${since} — run this again when it finishes. ` +
            "This command wrote nothing."
        );
    }
    if (r.status === 404 || r.status === 503) {
        return `${who} does not run the history fetch — restart it, then run this again.`;
    }
    if (r.disconnected) {
        return (
            `lost ${who} mid-fetch (${r.error}). This command wrote nothing. Run it again: a daemon that is ` +
            "still up fetches it, and once the daemon has stopped this command fetches on its own."
        );
    }
    return `${who} could not fetch it: ${r.error || "no reason given"}. This command wrote nothing.`;
}

/**
 * TextStyle codes matching Zalo's text style codes.
 * Used for --style option and markdown parsing.
 */
const TEXT_STYLES = {
    bold: "b",
    b: "b",
    italic: "i",
    i: "i",
    underline: "u",
    u: "u",
    strikethrough: "s",
    s: "s",
    red: "c_db342e",
    orange: "c_f27806",
    yellow: "c_f7b503",
    green: "c_15a85f",
    small: "f_13",
    big: "f_18",
};

/**
 * Parse markdown-like syntax from message text into plain text + styles array.
 * Supports: **bold**, *italic*, __underline__, ~~strikethrough~~,
 *           {red:text}, {orange:text}, {green:text}, {yellow:text},
 *           {big:text}, {small:text}
 */
function parseMarkdownStyles(input) {
    const styles = [];
    let plain = input;

    // Process markdown patterns (order matters: ** before *)
    const patterns = [
        { regex: /\*\*(.+?)\*\*/g, st: "b" },
        { regex: /\*(.+?)\*/g, st: "i" },
        { regex: /__(.+?)__/g, st: "u" },
        { regex: /~~(.+?)~~/g, st: "s" },
        { regex: /\{(red|orange|yellow|green|big|small):(.+?)\}/g, st: null },
    ];

    for (const p of patterns) {
        let match;
        // Re-run from scratch each time since offsets shift
        while ((match = p.regex.exec(plain)) !== null) {
            const fullMatch = match[0];
            const start = match.index;
            let content, st;
            if (p.st === null) {
                // Color/size pattern: {color:text}
                st = TEXT_STYLES[match[1]];
                content = match[2];
            } else {
                st = p.st;
                content = match[1];
            }
            // Replace the markdown syntax with plain content
            plain = plain.slice(0, start) + content + plain.slice(start + fullMatch.length);
            styles.push({ start, len: content.length, st });
            // Reset regex since string changed
            p.regex.lastIndex = start + content.length;
        }
    }

    return { plain, styles };
}

/**
 * Extensions the session uploads through its inline-image path.
 *
 * uploadAttachment() routes on EXTENSION, not on which CLI command was used:
 * these four resolve their upload promise synchronously, `gif` is split off
 * by sendMessage() into its own inline path, and **everything else** —
 * bmp, tiff, heic, avif, svg, mp4, pdf, … — takes the "others"/"video" path,
 * which waits on a WebSocket upload-complete frame.
 *
 * Zalo does not restrict these formats (its `restricted_ext_file` denylist
 * covers only executables: exe, cmd, bat, com, lnk, vbs, msi, …), so a user
 * can legitimately hand `send-image` a .bmp. It simply arrives as a file
 * attachment rather than an inline image.
 */
const INLINE_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);
/** The local files `msg send-voice` sends as a voice message (Zalo's own voice notes are AAC). */
const VOICE_FILE_EXTS = new Set([".aac", ".m4a"]);

/** True when every path is a format Zalo renders inline. */
function allInlineImages(paths) {
    return paths.every((p) => INLINE_IMAGE_EXTS.has(p.split(".").pop().toLowerCase()));
}

/**
 * Pull the {msgId, cliMsgId} pairs out of an attachment send response.
 *
 * `msg send` reports `result.cliMsgId` off `result.message`, but an
 * attachment send usually has no `result.message` at all: for a single
 * jpg/jpeg/png/webp the session folds the caption into the attachment and leaves
 * `message` null. The ids live in `result.attachment` instead -- an array,
 * one entry per file.
 *
 * Until this existed an attachment's cliMsgId was unreachable from the CLI,
 * so `msg undo` could not recall an image or a file at all unless a listener
 * happened to be running and cached Zalo's echo of it. That is how tier 4
 * ended up unable to clean up 24 attachments it had sent itself.
 *
 * @param {object} result - sendMessage() response
 * @returns {Array<{msgId: string, cliMsgId: string|null}>}
 */
function sentAttachmentIds(result) {
    const raw = result?.attachment;
    const rows = Array.isArray(raw) ? raw : [raw];
    return rows
        .filter((r) => (r?.msgId ?? null) !== null)
        .map((r) => ({
            msgId: String(r.msgId),
            cliMsgId: (r.cliMsgId ?? null) === null ? null : String(r.cliMsgId),
        }));
}

/**
 * Send attachments, bringing the WebSocket listener up first when any of
 * them needs it.
 *
 * The session's uploadAttachment() resolves synchronously for inline images, but
 * for "video" and "others" it registers an entry in ctx.uploadCallbacks and
 * awaits a promise that ONLY the listener can settle, when the
 * upload-complete control frame arrives. With no listener there is no
 * timeout and no fallback — the await never settles and the command hangs
 * with no output at all.
 *
 * Both `send-image` and `send-file` hit this, because the routing is by
 * extension: `send-image photo.bmp` takes the same "others" path as
 * `send-file doc.pdf`. So the listener decision is made from the actual
 * paths, not from the command name.
 *
 * Opening that socket is only safe when nothing else holds one. A running
 * `listen` or `mcp` daemon does, and Zalo answers a second session by killing
 * the first, so this asks the daemon to do the upload when one is up and only
 * opens its own session when none is. See src/core/daemon-channel.js.
 *
 * @param {object} api
 * @param {string[]} absPaths
 * @param {string} threadId
 * @param {number} type
 * @param {object} opts - {caption, uploadTimeout}
 * @param {object|null} [video] - send `absPaths[0]` as a video message instead (`sendVideoFile`'s options other than
 *   the file and the caption: thumbnailFile or thumbnailUrl, width, height, duration)
 * @returns {Promise<{result?: object, error?: string, listenerStarted?: boolean, viaDaemon?: boolean,
 *   oldDaemon?: boolean}>} `oldDaemon`: a daemon that predates video (or voice) sends took it and sent the file
 *   as a file
 */
async function sendAttachments(api, absPaths, threadId, type, opts, video = null, voice = false) {
    const needsListener = video !== null || voice || !allInlineImages(absPaths);
    let listenerStarted = false;

    // A running `listen`/`mcp` daemon already holds the account's one permitted
    // socket. Opening a second one here makes Zalo evict the daemon (cmd 3000),
    // which loses every message that arrives during its ~6s reconnect -- a real
    // message was lost this way, and the gap it recorded has no working repair
    // path. So hand the upload to the daemon when there is one.
    if (needsListener) {
        const acc = getActive();
        if (acc) {
            const viaDaemon = await sendViaDaemon(getAccountDir(acc.ownId), {
                paths: absPaths,
                threadId,
                type,
                caption: opts.caption,
                timeoutMs: Number(opts.uploadTimeout),
                ...(video ? { video } : {}),
                ...(voice ? { voice: { ttl: opts.ttl } } : {}),
            });
            // null means no daemon answered; fall through and open our own.
            if (viaDaemon) {
                const oldDaemon = (Boolean(video) && viaDaemon.video !== true) || (voice && viaDaemon.voice !== true);
                return viaDaemon.ok
                    ? { result: viaDaemon.result, viaDaemon: true, oldDaemon }
                    : { error: viaDaemon.error, viaDaemon: true, oldDaemon };
            }
        }
    }

    if (needsListener) {
        try {
            await new Promise((res, rej) => {
                const timer = setTimeout(() => rej(new Error("Listener connection timeout")), 15000);
                api.listener.once("connected", () => {
                    clearTimeout(timer);
                    listenerStarted = true;
                    res();
                });
                api.listener.once("error", (err) => {
                    clearTimeout(timer);
                    rej(err);
                });
                api.listener.start({ retryOnClose: false });
            });
        } catch (e) {
            return { error: `Could not open the upload channel: ${e.message}` };
        }
    }

    // At the time limit the upload stops, so a send reported as failed does not go out later.
    const stop = new AbortController();
    try {
        const send = watchUploads({ signal: stop.signal, onProgress: uploadLine() }, () =>
            video
                ? api.sendVideoFile({ ...video, file: absPaths[0], msg: opts.caption }, threadId, type)
                : voice
                  ? api.sendVoiceFile({ file: absPaths[0], ttl: opts.ttl }, threadId, type)
                  : api.sendMessage({ msg: opts.caption, attachments: absPaths }, threadId, type),
        );
        const result = await withTimeout(
            send,
            Number(opts.uploadTimeout),
            "Upload timed out waiting for Zalo's upload-complete event",
        );
        return { result, listenerStarted };
    } catch (e) {
        stop.abort(e);
        return { error: e.message, listenerStarted };
    } finally {
        if (listenerStarted) {
            try {
                api.listener.stop();
            } catch {
                // Nothing useful to do — we're exiting anyway.
            }
        }
    }
}

/**
 * How far an upload is, on one line of a terminal; nothing elsewhere, or when it went up in one part.
 *
 * @returns {((p: {fileName: string, sent: number, total: number}) => void)|undefined}
 */
function uploadLine() {
    if (!process.stderr.isTTY) return undefined;
    let shown = false;
    return ({ sent, total }) => {
        if (sent >= total && !shown) return;
        shown = true;
        process.stderr.write(`\r  Uploading: ${Math.floor((sent / total) * 100)}%${sent >= total ? "\n" : ""}`);
    };
}

/**
 * Reject with `message` if `promise` hasn't settled within `ms`.
 *
 * Used by the attachment path: a non-inline upload waits on a WebSocket
 * event, and this bounds the command around it, so a dropped or missed
 * upload-complete frame would otherwise hang the command indefinitely.
 * Better to fail loudly than to look frozen.
 *
 * @param {Promise} promise
 * @param {number} ms
 * @param {string} message
 */
function withTimeout(promise, ms, message) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms);
        }),
    ]);
}

/**
 * Parse manual style specs: "start:len:style" → { start, len, st }
 * Style names: bold, italic, underline, strikethrough, red, orange, yellow, green, big, small
 */
function parseStyleSpecs(specs) {
    return specs
        .map((spec) => {
            const [start, len, style] = spec.split(":");
            const st = TEXT_STYLES[style];
            if (!st) return null;
            return { start: Number(start), len: Number(len), st };
        })
        .filter(Boolean);
}

/**
 * `msg history --since/--until/--last`: every cached message of one conversation in a period, oldest first, read in
 * pages of 1000 (bug-reports #5: no more paging back 200 at a time to reach one day). Cache only, as Zalo's server has
 * nothing older than this login; `-n` caps it only when it is given.
 *
 * @param {object} p
 * @returns {Promise<void>}
 */
async function showHistoryRange({ api, activeAcc, threadId, threadType, opts, cmd, jsonMode }) {
    let since = null;
    let until = null;
    try {
        if (opts.last !== undefined) since = parsePeriod(opts.last);
        else if (opts.since !== undefined) since = parseDateBound(opts.since, "start");
        if (opts.until !== undefined) until = parseDateBound(opts.until, "end");
    } catch (e) {
        error(e.message);
        process.exit(1);
    }
    if (since !== null && until !== null && since > until) {
        error("--since is after --until.");
        process.exit(1);
    }
    const cap = cmd?.getOptionValueSource?.("limit") === "cli" ? Number(opts.limit) : Infinity;

    try {
        initDb(join(getAccountDir(activeAcc.ownId), "zalo.db"));
    } catch (e) {
        error(`The local cache could not be opened: ${e.message}`);
        process.exit(1);
    }
    const { rows: kept, hasMore } = getAllMessagesInRange(threadId, { since, until, cap });

    const messages = await withCurrentSenderNames(
        api,
        withReceipts(
            withReactions(
                kept.map((m) => cachedHistoryRow(m, Boolean(opts.details), accountIds(api, activeAcc.ownId))),
            ),
            {
                threadId,
                ownId: activeAcc.ownId,
                details: Boolean(opts.details),
            },
        ),
        threadType === 0 ? [threadId] : [],
    );
    const when = (t) => (t === null ? "…" : new Date(t).toLocaleString());
    output(
        {
            threadId,
            threadType: threadType === 0 ? "dm" : "group",
            source: "sqlite",
            since,
            until,
            count: messages.length,
            hasMore,
            messages,
        },
        jsonMode,
        () => {
            success(`${messages.length} message(s) from ${threadId}, ${when(since)} to ${when(until)} (local cache)`);
            for (const m of messages) printHistoryLine(m);
            if (hasMore)
                info(`More messages are in this period: raise -n, or run again with --since after the last one.`);
            if (messages.length === 0) {
                info(
                    "Nothing cached in this period. Zalo's server serves only messages since this login; restore older ones with `zalo-agent sync`.",
                );
            }
        },
    );
}

/** The msg subcommands that send into the thread named by their first argument. */
const GONE_CHECKED_SENDS = new Set([
    "send",
    "send-image",
    "send-file",
    "send-card",
    "send-bank",
    "send-qr-transfer",
    "sticker",
    "send-voice",
    "send-link",
    "send-video",
]);

export function registerMsgCommands(program) {
    const msg = program.command("msg").description("Send and manage messages");

    registerMsgSearch(msg, program);
    registerMsgMedia(msg, program);

    // `me` (or the own uid) as a thread argument means My Documents, a 1-1
    // thread of its own -- see src/utils/my-documents.js. Resolved once, here,
    // for every msg subcommand that takes a threadId. Runs after the program's
    // hook, so the session is already logged in.
    msg.hook("preAction", (_msgCommand, actionCommand) => {
        const out = applySelfThreadAlias(actionCommand, {
            ownId: getOwnId(),
            send2meId: () => getApi().getContext().loginInfo?.send2me_id,
        });
        if (out?.error) {
            error(out.error);
            process.exit(1);
        }
        if (out?.notice) info(out.notice);
        // A group this account left, was removed or blocked from, or that was disbanded: refused here with why,
        // not at the server (src/core/group-exit.js).
        if (GONE_CHECKED_SENDS.has(actionCommand.name()) && openAccountDb()) {
            const why = sendRefusal(String(actionCommand.args?.[0] ?? ""));
            if (why) {
                error(why);
                process.exit(1);
            }
        }
    });

    msg.command("send <threadId> <message>")
        .description("Send a text message with optional formatting. <threadId> may be `me` for My Documents")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "--mention <specs...>",
            "Mention users by raw offset. Format: pos:userId:len (e.g. 0:USER_ID:5). Prefer writing @[userId] in the message — offsets are then computed for you. Use userId=-1 for @All.",
        )
        .option(
            "--quote <msgId>",
            "Send as a quote-reply to this message. Text and picture messages only, and it must already be in the local cache. A running `listen`/`mcp` daemon is what puts messages there as they arrive; `msg history`/`sync` backfill older ones, but neither can seed a message you just sent.",
        )
        .option("--style <specs...>", "Text styles. Format: start:len:style (e.g. 0:5:bold 6:5:italic)")
        .option(
            "--styles <json>",
            "Styles as `msg history --json` gives them: [{start, len, st}] (inline JSON or a file). The message is sent as written, @[userId] included",
        )
        .option("--mentions <json>", 'Mentions likewise: [{start, len, userId}], each range covering "@Name" (groups)')
        .option("--md", "Parse markdown-like formatting: **bold** *italic* __underline__ ~~strike~~ {red:text}")
        .option(
            "--markdown",
            "Send the message as Markdown, converted to Zalo's own formatting: **bold**, *italic*, ~~strike~~, # headings, - bullet lists, 1. lists, > quotes, `code`, [text](url), {red:text}. (Zalo shows typed Markdown as typed.) ZALO_SEND_FORMAT=markdown makes this the default.",
        )
        .option(
            "--react <icon>",
            "Auto-react to sent message. Codes: :> (haha), /-heart (heart), /-strong (like), :o (wow), :-(( (cry), :-h (angry)",
        )
        .option(
            "--urgency <level>",
            "Mark the message the way the apps' Important/Urgent option does: important | urgent",
            parseUrgency,
        )
        .action(async (threadId, message, opts) => {
            try {
                // One cache open serves both the @[uid] name lookups and the
                // --quote rebuild. Absent cache is not fatal for either: names
                // fall back to the uid, and --quote reports why it cannot.
                const cached = openAccountDb();

                // Parse text styles
                let styles = [];
                let finalMsg = message;

                // Styles and mentions given as ranges: the message goes as it is, never converted.
                let given = null;
                if (opts.styles || opts.mentions) {
                    if (opts.md || opts.markdown || opts.style || opts.mention) {
                        error("--styles and --mentions do not combine with --md, --markdown, --style or --mention.");
                        return;
                    }
                    const list = (v, what) => {
                        const out = v ? readJsonInput(v, what) : [];
                        if (!Array.isArray(out)) throw new Error(`${what}: not a list of ranges`);
                        return out;
                    };
                    given = checkRanges(message, {
                        styles: list(opts.styles, "--styles"),
                        mentions: list(opts.mentions, "--mentions"),
                    });
                    if (given.error) {
                        error(`${given.error} Nothing was sent.`);
                        return;
                    }
                    if (given.mentions.length) {
                        if (Number(opts.type) !== 1) {
                            error("--mentions only work in a group (-t 1). Nothing was sent.");
                            return;
                        }
                        const api = getApi();
                        const uids = given.mentions.map((m) => m.uid);
                        const out = opts.allowUnknown
                            ? []
                            : await findNonMembers(api, String(api.getOwnId?.() ?? ""), threadId, uids);
                        if (out.length) {
                            error(`Not in this group: ${out.join(", ")} (--mentions). Nothing was sent.`);
                            return;
                        }
                    }
                    styles = given.styles;
                } else if (
                    resolveSendFormat({ explicit: opts.markdown ? "markdown" : null, fallback: "plain" }) === "markdown"
                ) {
                    // Real Markdown: bullets, headings, bold and italic as Markdown means them.
                    const converted = markdownToZalo(message);
                    finalMsg = converted.text;
                    styles = converted.styles;
                } else if (opts.md) {
                    // Markdown-like parsing: **bold** *italic* __underline__ ~~strike~~
                    const parsed = parseMarkdownStyles(message);
                    finalMsg = parsed.plain;
                    styles = parsed.styles;
                }

                if (opts.style) {
                    // Manual style specs: start:len:style
                    styles = styles.concat(parseStyleSpecs(opts.style));
                }

                // Mentions expand last, on the post-markdown text: a `@[uid]`
                // token contains no markdown metacharacters, whereas a display
                // name may well contain `*` or `_` and would be eaten the other
                // way round. Styles are then moved across the substitutions,
                // since their offsets were counted before the names went in.
                //
                // Expanding is pure and cheap, so it runs twice: once off the
                // cache to learn which uids it could not name, then again with
                // whatever one batched lookup filled in.
                const missing = new Set();
                let expanded = given
                    ? { text: finalMsg, mentions: given.mentions, edits: [] }
                    : expandMentions(finalMsg, (uid) => {
                          const name = mentionName(uid, cached);
                          if (!name && uid !== ALL_MENTION_UID) missing.add(uid);
                          return name;
                      });
                if (missing.size > 0 && Number(opts.type) === 1) {
                    const fetched = await fetchMentionNames([...missing]);
                    if (fetched.size > 0) {
                        expanded = expandMentions(finalMsg, (uid) => fetched.get(uid) || mentionName(uid, cached));
                    }
                }

                finalMsg = expanded.text;
                styles = shiftStyles(styles, expanded.edits);
                const mentions = [...parseMentionSpecs(opts.mention), ...expanded.mentions];

                // The session drops mentions outside a group, so a `-t 0` send would
                // quietly arrive with the names as plain text and nobody tagged.
                if (mentions.length > 0 && Number(opts.type) !== 1) {
                    warning("Mentions only apply to group messages — pass -t 1 to tag anyone.");
                }

                let quote;
                if (opts.quote) {
                    const built = buildQuote(cached ? getMessageForAction(opts.quote) : null, {
                        msgId: opts.quote,
                        threadId,
                    });
                    if (built.error) {
                        error(built.error);
                        return;
                    }
                    if (built.warning) warning(built.warning);
                    quote = built.quote;
                    // A sync-restored row's sender is a noised id that Zalo
                    // rejects outright (code 114), so resolve it rather than
                    // send something that cannot land.
                    if (built.opaqueSender) {
                        const fixed = await resolveQuoteSender(quote, getApi());
                        if (fixed.error) {
                            error(fixed.error);
                            return;
                        }
                        if (fixed.resolved) info(`Resolved the quoted message's sender: ${fixed.resolved}`);
                    }
                }

                // Build message content. `urgency` is 1 (important) or 2
                // (urgent); the session turns it into the `metaData: {urgency}`
                // object Zalo sends, on every text endpoint.
                //
                // Zalo refuses one oversized message (114 plain, 112 styled), so
                // a long text goes out as Zalo sends it: split at 3000 bytes of
                // text plus styles, in order, 300 ms apart. The quote and the
                // urgency belong to the first part only.
                const urgency = opts.urgency;
                const parts = splitMessage({ text: finalMsg, styles, mentions });
                if (numberingRestarts(parts))
                    warning("Split inside a numbered list: its numbers start again from 1 in the next part.");
                const contentOf = (part, index) => {
                    const first = index === 0;
                    const extras = part.mentions.length > 0 || part.styles.length > 0 || (first && (quote || urgency));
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

                const answers = await sendParts(parts, (part, index) =>
                    getApi().sendMessage(contentOf(part, index), threadId, Number(opts.type)),
                );
                // Zalo answers a send with the message's ids; an empty answer must not crash the report of a send
                // that went out (src/utils/output.js jsonReply).
                const result = answers[0] || { success: true, threadId };
                if (parts.length > 1) {
                    result.splitInto = parts.length;
                    result.parts = answers.map((r) => ({
                        msgId: r.message?.msgId ? String(r.message.msgId) : null,
                        cliMsgId: r.message?.cliMsgId ? String(r.message.cliMsgId) : null,
                    }));
                }

                // The cliMsgId comes back from the send, which hands over the
                // clientId it actually put on the wire.
                //
                // This used to be a second `Date.now()` read here, taken before
                // the call. That is a different number from the one the send put on the wire,
                // by however long the AES encrypt and the POST took — usually
                // 0-2ms, never guaranteed equal. So every id `send --json`
                // printed was a near-miss, and all three things that key on it
                // (`msg react`, `msg undo`, and `--quote`, which rebuilds the
                // payload from a cached row's cliMsgId) failed silently on it.
                //
                // Report only an id Zalo really holds. When there is none, say
                // so — a fabricated one is worse than an absent one.
                const cliMsgId = result.message?.cliMsgId ? String(result.message.cliMsgId) : null;
                if (cliMsgId) result.cliMsgId = cliMsgId;
                output(result, program.opts().json, () =>
                    success(
                        parts.length > 1 ? `Message sent in ${parts.length} parts (too long for one)` : "Message sent",
                    ),
                );

                if (result.message && !cliMsgId) {
                    warning(
                        "Zalo returned no cliMsgId for this send, so none is reported. " +
                            "`msg react`/`msg undo`/`msg send --quote` need one; the local cache gets the " +
                            "real value once `listen` or `sync` sees Zalo echo the message back.",
                    );
                }

                // Auto-react if --react flag provided
                if (opts.react && result.message?.msgId) {
                    // addReaction needs the message's real cliMsgId — with the
                    // msgId in its place Zalo accepts the call and the
                    // reaction never shows up. It used to fall back to exactly
                    // that whenever a send came back without one; now the reaction is skipped and the way to add it later
                    // is named. The message itself has already gone out.
                    //
                    // Exit status stays 0: the send succeeded, and a caller
                    // that read a failure here would send the message twice.
                    const sentMsgId = String(result.message.msgId);
                    const target = reactionCliMsgId(
                        { msgId: sentMsgId, threadId, cliMsgId },
                        { lookup: cachedInAccount },
                    );
                    if (target.error) {
                        warning(
                            `--react skipped: Zalo returned no cliMsgId for this send, and a reaction keyed on ` +
                                `the msgId is accepted but never shown. Once \`listen\` has cached the message, ` +
                                `run: msg react ${sentMsgId} ${threadId} <icon> (or pass -c <cliMsgId>).`,
                        );
                    } else {
                        const dest = {
                            data: { msgId: sentMsgId, cliMsgId: target.cliMsgId },
                            threadId,
                            type: Number(opts.type),
                        };
                        await getApi().addReaction(opts.react, dest);
                        success(`Auto-reacted with '${opts.react}'`);
                    }
                }
            } catch (e) {
                error(withUserIdHint(e, threadId, opts.type));
            }
        });

    msg.command("send-image <threadId> [paths...]")
        .description("Send one or more images (jpg/jpeg/png/webp/gif render inline; other formats arrive as files)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("--upload-timeout <ms>", "Max wait for the upload-complete event", "120000")
        .option("--url <url>", "Also send an image downloaded from this http(s) link (repeatable)", collect, [])
        .option("--file-id <fileId>", "Also send a file stored with `file put` or zalo_file (repeatable)", collect, [])
        .action(async (threadId, paths, opts) => {
            const items = cliFileItems({ paths: paths.map((p) => resolve(p)), urls: opts.url, fileIds: opts.fileId });
            if (!items.length) {
                error("Give at least one image: a path, --url or --file-id.");
                return;
            }
            let files;
            try {
                files = await materializeCliFiles(items);
            } catch (e) {
                error(e.message);
                return;
            }
            const absPaths = files.files.map((f) => f.path);

            // A format Zalo does not render inline (bmp, tiff, heic, …) is
            // still uploaded — Zalo only denylists executables — but it
            // arrives as a file attachment. Say so rather than letting the
            // command name quietly mislead.
            const offbeat = absPaths.filter((p) => !INLINE_IMAGE_EXTS.has(p.split(".").pop().toLowerCase()));
            if (offbeat.length && !program.opts().json) {
                warning(
                    `Not an inline image format: ${offbeat.map((p) => p.split(/[\\/]/).pop()).join(", ")} — ` +
                        `will arrive as a file attachment. Convert to PNG/JPEG for an inline image.`,
                );
            }

            const {
                result,
                error: err,
                listenerStarted,
                viaDaemon,
            } = await sendAttachments(getApi(), absPaths, threadId, Number(opts.type), opts).finally(files.cleanup);
            if (!err) consumeCliSent(files.files, result?.attachment, threadId);
            if (err) error(err);
            // Surface which socket carried this. sendAttachments() has always
            // returned viaDaemon, and every caller dropped it on the floor —
            // so the one branch whose entire reason for existing is that a
            // second socket evicts the running daemon with cmd 3000 was
            // invisible from the outside, and untestable.
            else
                output(
                    { ...result, sent: sentAttachmentIds(result), viaDaemon: Boolean(viaDaemon) },
                    program.opts().json,
                    () => success(`Image(s) sent to ${threadId}${viaDaemon ? " (via the running daemon)" : ""}`),
                );

            // Only force-exit when the listener ran; it leaves handles behind
            // that keep the event loop alive. The pure-inline path needs no
            // such thing, so leave its exit behavior untouched.
            if (listenerStarted) process.exit(err ? 1 : 0);
            else if (err) process.exitCode = 1;
        });

    msg.command("send-file <threadId> [paths...]")
        .description("Send files (docx, pdf, zip, etc.)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("--upload-timeout <ms>", "Max wait for the upload-complete event", "120000")
        .option("--url <url>", "Also send a file downloaded from this http(s) link (repeatable)", collect, [])
        .option("--file-id <fileId>", "Also send a file stored with `file put` or zalo_file (repeatable)", collect, [])
        .action(async (threadId, paths, opts) => {
            // Shares sendAttachments() with `send-image`. It used to carry its
            // own copy of the bring-the-listener-up dance, which meant the
            // hand-off to a running daemon only ever applied to send-image --
            // and send-file is the command that needs it most, since every
            // non-inline attachment takes the socket path.
            const items = cliFileItems({ paths: paths.map((p) => resolve(p)), urls: opts.url, fileIds: opts.fileId });
            if (!items.length) {
                error("Give at least one file: a path, --url or --file-id.");
                return;
            }
            let files;
            try {
                files = await materializeCliFiles(items);
            } catch (e) {
                error(e.message);
                return;
            }
            const absPaths = files.files.map((f) => f.path);
            const {
                result,
                error: err,
                listenerStarted,
                viaDaemon,
            } = await sendAttachments(getApi(), absPaths, threadId, Number(opts.type), opts).finally(files.cleanup);
            if (!err) consumeCliSent(files.files, result?.attachment, threadId);
            if (err) error(err);
            else
                output(
                    { ...result, sent: sentAttachmentIds(result), viaDaemon: Boolean(viaDaemon) },
                    program.opts().json,
                    () => success(`File(s) sent to ${threadId}${viaDaemon ? " (via the running daemon)" : ""}`),
                );

            // listener.stop() closes the socket but does not release every
            // handle it registered, so the event loop stays alive and the
            // command would sit there, done but not exited. `msg history`
            // resolves the same problem the same way. Nothing to force when
            // the daemon did the upload -- this process never opened a socket.
            if (listenerStarted) process.exit(err ? 1 : 0);
            else if (err) process.exitCode = 1;
        });

    msg.command("send-card <threadId> <userId>")
        .description("Send a contact card (danh thiếp)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--phone <num>", "Phone number (auto-fetched if omitted)")
        .action(async (threadId, userId, opts) => {
            try {
                const api = getApi();
                let phone = opts.phone;
                if (!phone) {
                    const userInfo = await api.getUserInfo(userId);
                    const profiles = userInfo?.changed_profiles || {};
                    phone = profiles[userId]?.phoneNumber || "";
                    if (phone) info(`Auto-detected phone: ${phone}`);
                }
                const cardOpts = { userId };
                if (phone) cardOpts.phoneNumber = phone;
                const result = await api.sendCard(cardOpts, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Card sent"));
            } catch (e) {
                error(withUserIdHint(e, threadId, opts.type));
            }
        });

    msg.command("send-bank <threadId> <accountNumber>")
        .description("Send a bank card (số tài khoản)")
        .requiredOption("-b, --bank <name>", "Bank name (ocb, vcb, bidv) or BIN code")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-n, --name <holder>", "Account holder name")
        .action(async (threadId, accountNumber, opts) => {
            try {
                // The bank from VietQR's list (live, kept a day), the alias table or the committed snapshot.
                const { resolveBank } = await import("../core/bank-directory.js");
                const bank = await resolveBank(opts.bank);
                if (!bank) {
                    error(`Unknown bank: '${opts.bank}'`);
                    return;
                }
                const { bin } = bank;
                info(`Bank: ${bank.name} (BIN ${bin})`);

                const payload = { binBank: bin, numAccBank: accountNumber };
                if (opts.name) payload.nameAccBank = opts.name;
                const result = await getApi().sendBankCard(payload, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Bank card sent: ${bank.name} / ${accountNumber}`));
            } catch (e) {
                error(withUserIdHint(e, threadId, opts.type));
            }
        });

    msg.command("send-qr-transfer <threadId> <accountNumber>")
        .description("Generate VietQR and send as image")
        .requiredOption("-b, --bank <name>", "Bank name or BIN code")
        .option("-a, --amount <n>", "Transfer amount in VND", parseIntOption)
        .option("-m, --content <text>", "Transfer content (max 50 chars)")
        .option("--template <tpl>", "QR style: compact, print, qronly", "compact")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (threadId, accountNumber, opts) => {
            try {
                const { generateQrTransferImage, qrTransferCaption } = await import("../utils/bank-helpers.js");
                // The bank from VietQR's list (live, kept a day), the alias table or the committed snapshot.
                const { resolveBank } = await import("../core/bank-directory.js");
                const bank = await resolveBank(opts.bank);
                if (!bank) {
                    error(`Unknown bank: '${opts.bank}'`);
                    return;
                }
                const { bin } = bank;
                if (opts.content && opts.content.length > 50) {
                    error(`Content too long (${opts.content.length} chars). VietQR max is 50.`);
                    return;
                }
                info(
                    `Generating QR: ${bank.name} / ${accountNumber}${opts.amount ? ` / ${opts.amount.toLocaleString()}đ` : ""}`,
                );

                const qrPath = await generateQrTransferImage(
                    bin,
                    accountNumber,
                    opts.amount,
                    opts.content,
                    opts.template,
                );
                if (!qrPath) {
                    error("Failed to generate QR image");
                    return;
                }

                const caption = qrTransferCaption(bin, {
                    accountNumber,
                    amount: opts.amount,
                    content: opts.content,
                    bankName: bank.name,
                });

                const result = await getApi().sendMessage(
                    { msg: caption, attachments: [qrPath] },
                    threadId,
                    Number(opts.type),
                );

                // Cleanup temp file
                try {
                    (await import("fs")).unlinkSync(qrPath);
                } catch {}

                output(result, program.opts().json, () => success(`QR transfer sent to ${threadId}`));
            } catch (e) {
                error(withUserIdHint(e, threadId, opts.type));
            }
        });

    msg.command("sticker <threadId> [keyword]")
        .description("Send a sticker: the first one found for a keyword, or one exact sticker with --id")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--id <stickerId>", "Send this sticker (an id from sticker-list, or a received one's in msg history)")
        .action(async (threadId, keyword, opts) => {
            if (Boolean(keyword) === Boolean(opts.id)) {
                error("Give a keyword, or --id <stickerId>.");
                process.exit(1);
            }
            if (opts.id && !/^[1-9]\d{0,14}$/.test(opts.id)) {
                error("--id needs a sticker id (digits).");
                process.exit(1);
            }
            try {
                const api = getApi();
                const stickerObj = opts.id ? await fullSticker(api, { id: opts.id }) : await findSticker(api, keyword);
                if (!stickerObj) {
                    error("No sticker found");
                    return;
                }
                const result = await api.sendSticker(stickerObj, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Sticker sent"));
            } catch (e) {
                error(withUserIdHint(e, threadId, opts.type));
            }
        });

    msg.command("send-voice <threadId> <voice>")
        .description("Send a voice message from a URL, or from a local .aac or .m4a file (uploaded first)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "--ttl <ms>",
            "Time to live in milliseconds, 0 for none (default: the conversation's auto-delete time)",
            parseIntOption,
        )
        .option("--upload-timeout <ms>", "Max wait for the upload-complete event (a local file)", "120000")
        .action(async (threadId, voice, opts) => {
            if (!/^https?:\/\//i.test(voice)) {
                // A local file: uploaded as a file (Zalo gives its address back), then sent as a voice message from
                // that address, on the running daemon's socket when there is one.
                const file = resolve(voice);
                if (!VOICE_FILE_EXTS.has(extname(file).toLowerCase())) {
                    error("A voice message is an .aac or .m4a file (or an http(s) URL).");
                    return;
                }
                if (!existsSync(file)) {
                    error(`No such file: ${file}`);
                    return;
                }
                info(`Sending voice: ${basename(file)}`);
                const {
                    result,
                    error: err,
                    viaDaemon,
                    oldDaemon,
                } = await sendAttachments(getApi(), [file], threadId, Number(opts.type), opts, null, true);
                if (err) {
                    error(`Send voice failed: ${withUserIdHint(err, threadId, opts.type)}`);
                    return;
                }
                if (oldDaemon) {
                    warning(
                        "The running daemon predates voice files: it sent the file as a file attachment. " +
                            "Restart it to send voice files as voice messages.",
                    );
                }
                output({ ...result, viaDaemon: Boolean(viaDaemon) }, program.opts().json, () =>
                    success(`Voice sent to ${threadId}${viaDaemon ? " (via the running daemon)" : ""}`),
                );
                return;
            }
            const voiceUrl = voice;
            try {
                info(`Sending voice: ${voiceUrl}`);
                const result = await getApi().sendVoice({ voiceUrl, ttl: opts.ttl }, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Voice sent to ${threadId}`));
            } catch (e) {
                error(`Send voice failed: ${withUserIdHint(e, threadId, opts.type)}`);
            }
        });

    msg.command("send-link <threadId> <url>")
        .description("Send a link with auto-preview (title, description, thumbnail)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text")
        .action(async (threadId, url, opts) => {
            try {
                info(`Sending link: ${url}`);
                const result = await getApi().sendLink({ link: url, msg: opts.caption }, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Link sent to ${threadId}`));
            } catch (e) {
                error(`Send link failed: ${withUserIdHint(e, threadId, opts.type)}`);
            }
        });

    msg.command("send-video <threadId> <video>")
        .description("Send a video from a URL, or a local file uploaded in chunks and sent as a video as Zalo does")
        .requiredOption("--thumb <urlOrFile>", "Thumbnail: an image URL, or a local jpg/png/webp (uploaded)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("-d, --duration <ms>", "Video duration in milliseconds", parseIntOption)
        .option("-W, --width <px>", "Video width", parseIntOption, 1280)
        .option("-H, --height <px>", "Video height", parseIntOption, 720)
        .option("--upload-timeout <ms>", "Max wait for the upload-complete event (a local file)", "120000")
        .option("--fetch", "Download a video URL here and upload it as a file, instead of Zalo fetching the URL")
        .action(async (threadId, videoUrl, opts) => {
            let fetched = null;
            if (opts.fetch && /^https?:\/\//i.test(videoUrl)) {
                try {
                    fetched = await materializeCliFiles([{ url: videoUrl }], { label: "video" });
                } catch (e) {
                    error(`Send video failed: ${e.message}`);
                    return;
                }
                videoUrl = fetched.files[0].path;
            }
            if (!/^https?:\/\//i.test(videoUrl)) {
                // A local file: uploaded on the account's socket (or the running daemon's), then sent as a video.
                const file = resolve(videoUrl);
                if (!existsSync(file)) {
                    error(`Send video failed: ${videoUrl} is neither an http(s) URL nor a file here`);
                    process.exitCode = 1;
                    return;
                }
                const thumbIsUrl = /^https?:\/\//i.test(opts.thumb);
                const video = {
                    ...(thumbIsUrl ? { thumbnailUrl: opts.thumb } : { thumbnailFile: resolve(opts.thumb) }),
                    width: opts.width,
                    height: opts.height,
                    duration: opts.duration,
                };
                const {
                    result,
                    error: err,
                    listenerStarted,
                    viaDaemon,
                    oldDaemon,
                } = await sendAttachments(getApi(), [file], threadId, Number(opts.type), opts, video).finally(() =>
                    fetched?.cleanup(),
                );
                if (err) error(`Send video failed: ${err}`);
                else {
                    if (oldDaemon) {
                        warning(
                            "The running daemon predates video sends: it sent the file as a file attachment. " +
                                "Restart it to send videos as videos.",
                        );
                    }
                    output({ ...result, viaDaemon: Boolean(viaDaemon), verified: true }, program.opts().json, () =>
                        success(`Video sent to ${threadId}${viaDaemon ? " (via the running daemon)" : ""}`),
                    );
                }
                if (listenerStarted) process.exit(err ? 1 : 0);
                else if (err) process.exitCode = 1;
                return;
            }
            // A URL video is sent by reference, so its thumbnail must be a URL too
            // (a local path would reach Zalo as a broken link). zalo_send_message refuses the same.
            if (!/^https?:\/\//i.test(opts.thumb)) {
                error("Send video failed: with a video URL, --thumb must be an image URL too");
                process.exitCode = 1;
                return;
            }
            try {
                info(`Sending video: ${videoUrl}`);
                const result = await getApi().sendVideo(
                    {
                        videoUrl,
                        thumbnailUrl: opts.thumb,
                        msg: opts.caption,
                        duration: opts.duration,
                        width: opts.width,
                        height: opts.height,
                    },
                    threadId,
                    Number(opts.type),
                );
                output(result, program.opts().json, () => success(`Video sent to ${threadId}`));
            } catch (e) {
                error(`Send video failed: ${withUserIdHint(e, threadId, opts.type)}`);
            }
        });

    msg.command("sticker-list <keyword>")
        .description("Search stickers by keyword (returns sticker IDs)")
        .option("--details", "Each sticker's category, type and picture address too")
        .action(async (keyword, opts) => {
            try {
                if (opts.details) {
                    const stickers = await searchStickers(getApi(), keyword);
                    output(stickers, program.opts().json, () => {
                        info(`${stickers.length} sticker(s) found for "${keyword}"`);
                        for (const s of stickers) {
                            console.log(`  ${s.stickerId}  category ${s.categoryId ?? "?"}  ${s.url ?? ""}`);
                        }
                    });
                    return;
                }
                const result = await getApi().getStickers(keyword);
                output(result, program.opts().json, () => {
                    const ids = Array.isArray(result) ? result : [];
                    info(`${ids.length} sticker(s) found for "${keyword}"`);
                    for (const id of ids) console.log(`  ${id}`);
                });
            } catch (e) {
                error(`Sticker search failed: ${e.message}`);
            }
        });

    msg.command("sticker-detail <stickerIds...>")
        .description("Get sticker details by IDs")
        .action(async (stickerIds) => {
            try {
                const ids = stickerIds.map(Number);
                const result = await getApi().getStickersDetail(ids);
                output(result, program.opts().json);
            } catch (e) {
                error(`Sticker detail failed: ${e.message}`);
            }
        });

    msg.command("sticker-category <categoryId>")
        .description("Get sticker category details")
        .action(async (categoryId) => {
            try {
                const result = await getApi().getStickerCategoryDetail(Number(categoryId));
                output(result, program.opts().json);
            } catch (e) {
                error(`Sticker category failed: ${e.message}`);
            }
        });

    msg.command("react <msgId> <threadId> [reaction]")
        .description(
            "React to a message. Reaction codes: :> (haha), /-heart (heart), /-strong (like), :o (wow), :-(( (cry), :-h (angry)",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "-c, --cli-msg-id <id>",
            "Message's cliMsgId. Looked up in the local cache when omitted; the reaction is refused when neither has it",
        )
        .option("--remove", "Take back your own reactions on the message, instead of a reaction code")
        .action(async (msgId, threadId, reaction, opts) => {
            if (Boolean(reaction) === Boolean(opts.remove)) {
                error("Give either a reaction code or --remove. Nothing was sent.");
                return;
            }
            try {
                // The session's addReaction(icon, dest) — dest needs msgId + cliMsgId.
                // The cliMsgId used to fall back to the msgId, which Zalo
                // accepts and never displays. Resolved before getApi(), so an
                // uncached message is refused without touching the network.
                const target = reactionCliMsgId(
                    { msgId, threadId, cliMsgId: opts.cliMsgId },
                    { lookup: cachedInAccount },
                );
                if (target.error) {
                    refuse(target.error);
                    return;
                }
                const dest = {
                    data: { msgId, cliMsgId: target.cliMsgId, msgType: target.msgType },
                    threadId,
                    type: Number(opts.type),
                };
                // An empty icon is how Zalo takes the account's own reactions back.
                const result = await getApi().addReaction(opts.remove ? "" : reaction, dest);
                output(result, program.opts().json, () =>
                    success(opts.remove ? "Took back your reactions" : `Reacted with '${reaction}'`),
                );
            } catch (e) {
                error(`React failed: ${withUserIdHint(e, threadId, opts.type)}`);
            }
        });

    msg.command("delete <msgId> <threadId>")
        .description("Delete a message from your own view only (use `msg undo` to recall it for everyone)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-c, --cli-msg-id <id>", "Message's cliMsgId. Looked up in the local cache when omitted")
        .option("--uid-from <id>", "Message sender's id (defaults to your own id)")
        .option(
            "--everyone",
            "Delete for everyone instead of just you. Only valid for SOMEONE ELSE'S message in a group — " +
                "Zalo rejects it for your own messages (use `msg undo`) and in private chats",
        )
        .action(async (msgId, threadId, opts) => {
            try {
                const type = Number(opts.type);

                // The session takes deleteMessage(dest, onlyMe) where dest is
                // {data: {cliMsgId, msgId, uidFrom}, threadId, type} — NOT
                // (msgId, threadId, type), which is what this used to pass.
                // That shape put a bare string where `dest` belongs, so every
                // invocation died on "Cannot read properties of undefined
                // (reading 'uidFrom')" before reaching the network.
                //
                // cliMsgId is not derivable from msgId, exactly as for `undo`:
                // it is a client-generated id that only the sender ever saw.
                // Look in the local cache first, then insist the caller
                // supplies it rather than guessing.
                let cliMsgId = opts.cliMsgId;
                let uidFrom = opts.uidFrom;

                if (!cliMsgId || !uidFrom) {
                    const cached = cachedInAccount(threadId, msgId);
                    cliMsgId = cliMsgId || cached?.cliMsgId;
                    uidFrom = uidFrom || cached?.uidFrom;
                }
                uidFrom = uidFrom || getOwnId();

                if (!cliMsgId) {
                    error(
                        "cliMsgId is required to delete a message and is not in the local cache. " +
                            "Pass --cli-msg-id (from `listen --json`).",
                    );
                    return;
                }

                const result = await getApi().deleteMessage(
                    {
                        data: { cliMsgId: String(cliMsgId), msgId: String(msgId), uidFrom: String(uidFrom) },
                        threadId,
                        type,
                    },
                    Boolean(opts.everyone) === false,
                );
                output(result, program.opts().json, () =>
                    success(opts.everyone ? "Message deleted for everyone" : "Message deleted from your view"),
                );
            } catch (e) {
                error(e.message);
            }
        });

    msg.command("undo <msgId> <threadId>")
        .description("Recall/undo a message for both sides (like Zalo app recall). Requires cliMsgId.")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-c, --cli-msg-id <id>", "Message's cliMsgId. Looked up in the local cache when omitted")
        .action(async (msgId, threadId, opts) => {
            try {
                // Same lookup `msg delete` does. cliMsgId is client-generated
                // and not derivable from msgId, but anything `listen`, `mcp` or
                // a sync captured has it -- so asking the caller for it was
                // only ever necessary for a message this machine never saw.
                //
                // `send --json` is a valid source again. It used to print a
                // second Date.now() of its own -- the send stamps the real
                // clientId just before the request -- so the id it gave matched
                // only by luck. The send now hands that clientId back, and
                // `msg send` reports that value or none at all.
                //
                // The resolution is shared with `zalo_undo`
                // (src/core/cached-message.js). The refusal exits 0 here, as
                // it always has.
                const target = recallCliMsgId(
                    { msgId, threadId, cliMsgId: opts.cliMsgId },
                    { lookup: cachedInAccount },
                );
                if (target.error) {
                    error(target.error);
                    return;
                }
                // A group recall carries the group's own visibility, as Zalo's does (src/zalo/custom/group-visibility.js).
                const api = getApi();
                const payload = await undoPayload(
                    api,
                    { msgId, cliMsgId: target.cliMsgId },
                    threadId,
                    Number(opts.type),
                );
                const result = await api.undo(payload, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Message recalled (undone)"));
            } catch (e) {
                error(`Undo failed: ${withUserIdHint(e, threadId, opts.type)}`);
            }
        });

    msg.command("forward <msgId> <threadId>")
        .description(
            "Forward a cached message to another conversation, shown as forwarded. Nothing is uploaded: a file, picture, " +
                "voice or video goes by the address it already has, or its downloaded copy when that no longer works",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (msgId, threadId, opts) => {
            const jsonMode = program.opts().json;
            const activeAcc = getActive();
            if (!activeAcc) {
                error("No active account. Please login first.");
                process.exit(1);
            }

            let row;
            try {
                initDb(getAccountDbPath(activeAcc.ownId));
                row = getMessageForAction(msgId);
            } catch (e) {
                error(
                    e?.code === "ROW_MAC"
                        ? e.message
                        : `Local cache unavailable (${e.message}). Run \`zalo-agent listen\` or \`zalo-agent sync\` first.`,
                );
                process.exit(1);
            }
            if (!row) {
                error(`Message ${msgId} is not in the local cache.`);
                info("Fetch the conversation first:  zalo-agent msg history <threadId> -t <0|1>");
                process.exit(1);
            }

            const api = getApi();
            const threadType = Number(opts.type);
            /**
             * Upload the downloaded copy instead, through sendAttachments: an upload is settled over the account's one
             * socket, which a running daemon holds.
             */
            const resendLocal = async () => {
                // The cached copy is sealed: the upload takes a path, so it gets a private decrypted copy for the
                // length of the send (0600, its own folder, deleted in finally): src/core/media-deliver.js.
                const copy = decryptToTempfile(resolve(row.localPath), scopeOf(activeAcc.ownId), {
                    msgId: row.msgId,
                    ttlMs: 0,
                });
                try {
                    const out = await sendAttachments(api, [copy.path], threadId, threadType, {
                        caption: "",
                        uploadTimeout: 120000,
                    });
                    if (out.error) throw new Error(out.error);
                    return out.result;
                } finally {
                    removeMediaTemp(copy);
                }
            };
            try {
                const { kind, sent, uploaded, result } = await forwardCached(api, row, {
                    threadId,
                    type: threadType,
                    ownId: getOwnId(),
                    resendLocal: row.localPath && existsSync(row.localPath) ? resendLocal : null,
                });
                output({ ...result, sent, ...(uploaded && { uploaded }) }, jsonMode, () =>
                    success(`Forwarded ${kind} to ${threadId}`),
                );
            } catch (e) {
                error(e.message);
                process.exit(1);
            }
        });

    msg.command("pin <msgId> [threadId]")
        .description(
            "Pin a message (text, photo, GIF, doodle, video, file or link) to the top of its conversation, as the " +
                "apps do. It must be in the local cache; [threadId] defaults to the one it was cached under",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group (default: the cached conversation's kind)", "0")
        .action(async (msgId, threadId, opts, cmd) => {
            try {
                // Everything the pin carries -- cliMsgId, sender, text -- comes
                // from the cached row, so every refusal below happens before
                // any request.
                const row = openAccountDb() ? getMessageForAction(msgId) : null;
                if (!row) {
                    refuse(
                        `Message ${msgId} is not in the local cache, so it cannot be pinned: a pin carries the ` +
                            `message's cliMsgId, sender and text. \`listen\` caches messages as they arrive and ` +
                            `\`sync\` restores older ones.`,
                    );
                    return;
                }
                if (threadId && row.threadId && String(row.threadId) !== String(threadId)) {
                    refuse(`Message ${msgId} belongs to thread ${row.threadId}, not ${threadId}.`);
                    return;
                }
                const conversation = String(threadId || row.threadId);
                const isGroup = threadIsGroup(conversation, opts, cmd);

                const api = getApi();
                const pin = await pinOfRow(api, row, getOwnId());
                if (pin.error) {
                    refuse(pin.error);
                    return;
                }
                const result = await pinMessage(api, { threadId: conversation, isGroup, ...pin });
                output(result, program.opts().json, () => success(`Pinned message ${msgId} in ${conversation}`));
            } catch (e) {
                refuse(`Pin failed: ${describeZaloError(e)}`);
            }
        });

    msg.command("unpin <msgId> [threadId]")
        .description(
            "Unpin a message. [threadId] defaults to the conversation the message is cached under, and is " +
                "required when it is not cached",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group (default: the cached conversation's kind)", "0")
        .action(async (msgId, threadId, opts, cmd) => {
            try {
                // Unpinning takes the pin's topic id, which comes from the
                // conversation's live pin list -- so only the conversation has
                // to be known, not the message.
                const row = openAccountDb() ? getMessageForAction(msgId) : null;
                if (threadId && row?.threadId && String(row.threadId) !== String(threadId)) {
                    refuse(`Message ${msgId} belongs to thread ${row.threadId}, not ${threadId}.`);
                    return;
                }
                const conversation = threadId || row?.threadId;
                if (!conversation) {
                    refuse(
                        `Message ${msgId} is not in the local cache, so its thread is unknown. ` +
                            `Name it:  zalo-agent msg unpin ${msgId} <threadId> -t <0|1>`,
                    );
                    return;
                }
                const isGroup = threadIsGroup(String(conversation), opts, cmd);
                const result = await unpinMessage(getApi(), { threadId: String(conversation), isGroup, msgId });
                if (result.notPinned) {
                    refuse(`Message ${msgId} is not pinned in ${conversation}.`);
                    return;
                }
                output(result, program.opts().json, () => success(`Unpinned message ${msgId} in ${conversation}`));
            } catch (e) {
                refuse(`Unpin failed: ${describeZaloError(e)}`);
            }
        });

    msg.command("pins <threadId>")
        .description("List what is pinned in a conversation: messages, and a group's notes, polls and reminders")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group (default: the cached conversation's kind)", "0")
        .action(async (threadId, opts, cmd) => {
            try {
                const isGroup = threadIsGroup(threadId, opts, cmd);
                const pins = await listPins(getApi(), { threadId, isGroup });
                output(pins, program.opts().json, () => {
                    info(`${pins.length} pinned`);
                    for (const p of pins) {
                        const title = p.params?.title || p.question || "";
                        const of = p.params?.global_msg_id ? `  (message ${p.params.global_msg_id})` : "";
                        console.log(`  ${p.emoji || ""} [${p.id ?? p.poll_id}] ${title}${of}`);
                    }
                });
            } catch (e) {
                refuse(`List pins failed: ${describeZaloError(e)}`);
            }
        });

    msg.command("history <threadId>")
        .description(
            "A conversation's history: everything cached, or for a group not cached yet, Zalo's group message store " +
                "paged back until it has nothing older. A DM has no server history (as in Zalo): the cache, " +
                "plus the socket's old-message scan only with --scan",
        )
        .option("-t, --type <n>", "Thread type: 0=User(DM), 1=Group", "0")
        .option("-n, --limit <n>", "Only the most recent N messages (default: all of them)")
        .option(
            "--scan [n]",
            "Also scan the socket's old-message stream (a DM, or a group whose store failed), at most n raw messages (default 2000)",
        )
        .option("--from-msg-id <id>", "Anchor message ID to scan older messages from")
        .option("--timeout <ms>", "Timeout in milliseconds waiting for response", "15000")
        .option("--no-cache", "Force live fetch instead of using local cache, and amend db")
        .option(
            "--since <date>",
            "Every cached message from this date (YYYY-MM-DD, or a date and time), oldest first; -n caps it only when given",
        )
        .option("--until <date>", "Every cached message up to this date (YYYY-MM-DD: through the end of that day)")
        .option("--last <period>", "Every cached message of the last period: 12h, 7d, 2w, 3m, 1y (replaces --since)")
        .option(
            "--around <msgId>",
            "The messages on both sides of this one, oldest first (-n in all, 50 by default): a group's and My " +
                "Documents' from Zalo and the cache, another conversation's from the cache",
        )
        .option(
            "--include-hidden",
            "Allow a hidden conversation: asks for the hidden-chat PIN (never pass it on the command line)",
        )
        .option("--pin-stdin", "Read the hidden-chat PIN from standard input instead of a prompt")
        .option(
            "--details",
            "With --json: also what a screen draws (media, file, link, contact or location, replyTo.thumb, and who read your messages)",
        )
        .action(async (threadId, opts, cmd) => {
            const jsonMode = program.opts().json;
            const threadType = Number(opts.type);
            // No -n: everything. Given: that many of the most recent.
            const limit = opts.limit === undefined ? Infinity : Number(opts.limit);
            if (!(limit >= 1)) {
                error("-n/--limit needs a number of at least 1.");
                process.exit(1);
            }
            const timeout = Number(opts.timeout);
            // The socket scan is opt-in: `--scan` alone bounds it at 2000 raw messages, `--scan <n>` at n.
            const scanLimit = opts.scan === undefined ? 0 : opts.scan === true ? 2000 : Number(opts.scan);
            if (opts.scan !== undefined && !(scanLimit >= 1)) {
                error("--scan needs a number of at least 1.");
                process.exit(1);
            }
            /** SQLite's "no limit" for the cache reads. */
            const rowLimit = Number.isFinite(limit) ? limit : -1;

            // Order matters: getApi() throws when there is no session, and
            // this line sits outside any try/catch. Calling it ABOVE the
            // guard made the friendly message unreachable — a logged-out
            // user got a raw Node stack trace instead. `conv recent` gets
            // this order right; keep them consistent.
            const activeAcc = getActive();
            if (!activeAcc) {
                error("No active account. Please login first.");
                process.exit(1);
            }

            let api;
            try {
                api = getApi();
            } catch (e) {
                error(e.message);
                process.exit(1);
            }

            // A hidden chat's history is shown only with --include-hidden and the PIN, as Zalo opens one.
            const hidden = await hiddenAccess(opts, { ownId: activeAcc.ownId, api, json: jsonMode });
            if (hidden.mode !== "include" && hidden.set.isHidden(threadId)) {
                const why =
                    `Not shown: ${threadId} is one of the account's hidden chats. Run again with --include-hidden ` +
                    "and type the PIN at the prompt (or --pin-stdin).";
                if (jsonMode) console.log(JSON.stringify({ error: why, hidden: true, pinRequired: true }, null, 2));
                else error(why);
                process.exit(2);
            }

            if (opts.since !== undefined || opts.until !== undefined || opts.last !== undefined) {
                await showHistoryRange({ api, activeAcc, threadId, threadType, opts, cmd, jsonMode });
                return;
            }

            if (opts.around !== undefined) {
                if (opts.scan !== undefined || opts.fromMsgId || opts.cache === false) {
                    error("--around goes with -n and --details, not with --scan, --from-msg-id or --no-cache.");
                    process.exit(1);
                }
                try {
                    const page = await historyAround(api, {
                        threadId,
                        threadType,
                        msgId: String(opts.around),
                        count: Number.isFinite(limit) ? limit : AROUND_LIMIT,
                        ownId: activeAcc.ownId,
                        details: Boolean(opts.details),
                    });
                    output(page, jsonMode, () => {
                        if (page.note) info(page.note);
                        success(`${page.count} message(s) around ${page.around}`);
                        for (const m of page.messages) printHistoryLine(m);
                    });
                } catch (e) {
                    error(e.message);
                    process.exit(1);
                }
                return;
            }

            if (!jsonMode) {
                info(
                    "Note: To maintain a complete local cache without missing gaps, ensure the 'zalo-cli listen' daemon is running continuously on this device.",
                );
            }

            let localMsgs = [];
            let dbActive = false;

            try {
                const accountDir = getAccountDir(activeAcc.ownId);
                initDb(join(accountDir, "zalo.db"));
                dbActive = true;

                if (opts.cache !== false) {
                    localMsgs = getMessages(threadId, rowLimit);
                    // The cache answers when it holds what was asked for: -n messages, or with no -n whatever it
                    // has. A DM always answers from the cache unless --scan asks for the socket scan: Zalo keeps no
                    // 1-1 history a client can page.
                    const enough = Number.isFinite(limit) ? localMsgs.length >= limit : localMsgs.length > 0;
                    if (localMsgs && (enough || (threadType === 0 && !scanLimit))) {
                        if (!jsonMode) info(`Found ${localMsgs.length} messages in local cache.`);
                        // Fetch through the shared downloader, which writes to
                        // accounts/<ownId>/media/<threadName>/ and records the
                        // path itself. The old per-command downloader used a
                        // different flat layout and its extension logic keyed off
                        // Number(message.type) -- always NaN for a string type --
                        // so reading history quietly scattered files into a second
                        // location that nothing else knew about.
                        try {
                            await downloadSyncedMedia({
                                api,
                                accountDir,
                                threadId,
                                limit: rowLimit,
                                concurrency: 2,
                            });
                            localMsgs = getMessages(threadId, rowLimit);
                        } catch {
                            /* showing history must not fail because media did */
                        }
                        const messages = await withCurrentSenderNames(
                            api,
                            withReceipts(
                                withReactions(
                                    localMsgs.map((m) =>
                                        cachedHistoryRow(m, Boolean(opts.details), accountIds(api, api.getOwnId())),
                                    ),
                                ),
                                { threadId, ownId: api.getOwnId(), details: Boolean(opts.details) },
                            ),
                            threadType === 0 ? [threadId] : [],
                        );

                        output(
                            {
                                threadId,
                                threadType: threadType === 0 ? "dm" : "group",
                                count: messages.length,
                                source: "sqlite",
                                ...(threadType === 0 &&
                                    !scanLimit && {
                                        note:
                                            "Zalo keeps no server history for a 1-1 conversation; this is the local " +
                                            "cache. --scan also scans the socket's old-message stream.",
                                    }),
                                messages,
                            },
                            jsonMode,
                            () => {
                                success(`${messages.length} message(s) from ${threadId} (Local Cache)`);
                                if (threadType === 0 && !scanLimit && !messages.length) {
                                    info(
                                        "Zalo keeps no server history for a 1-1 conversation. `--scan` also scans " +
                                            "the socket's old-message stream; `zalo-agent sync` restores from the phone.",
                                    );
                                }
                                for (const m of messages) printHistoryLine(m);
                            },
                        );
                        return;
                    } else if (localMsgs && localMsgs.length > 0 && !jsonMode) {
                        info(`Found only ${localMsgs.length} messages in cache. Fetching live to reach ${limit}.`);
                    }
                } else if (opts.cache === false && !jsonMode) {
                    info(`--no-cache specified. Fetching live from server and amending database.`);
                }
            } catch (err) {
                if (!jsonMode && err.message !== "Database not initialized") {
                    warning(`Local DB query failed: ${err.message}. Falling back to network.`);
                }
            }

            try {
                if (!jsonMode && Number.isFinite(limit) && limit > 100) {
                    info(`Warning: fetching up to ${limit} messages.`);
                }

                /** One progress line from the fetch, whichever process runs it. */
                const report = (e) => {
                    if (jsonMode || !e?.detail) return;
                    if (e.level === "warn") warning(e.detail);
                    else info(e.detail);
                };
                // No -n crosses the daemon channel as null: "everything". No --scan: no socket scan.
                const fetchOpts = {
                    limit: Number.isFinite(limit) ? limit : null,
                    ...(scanLimit && { scanLimit }),
                    timeoutMs: timeout,
                    fromMsgId: opts.fromMsgId || null,
                };

                // The group store, the WebSocket global stream scanning and the
                // cache write after them are one function, fetchAndCacheHistory,
                // run by whichever process holds the account: it owns the one web
                // session the scan needs and is the one db writer (AGENTS.md
                // §13). With a daemon up that is the daemon, and this command
                // only displays what it returns.
                const daemonDir = getAccountDir(activeAcc.ownId);
                const daemon = getDaemonChannel(daemonDir);
                let fetched = null;
                let handledByDaemon = false;
                if (daemon) {
                    // Nothing below fetches, writes or opens a socket in this
                    // process beside a live daemon: when it cannot answer, the
                    // command fails and says why.
                    if (!getSyncChannel(daemonDir, "history")) {
                        throw new Error(
                            `a listen/mcp daemon (pid ${daemon.pid}) holds this account but predates the ` +
                                "history hand-off — restart it, then run this again.",
                        );
                    }
                    report({
                        detail: `A listen/mcp daemon (pid ${daemon.pid}) holds this account — it fetches and caches; this command only displays.`,
                    });
                    const viaDaemon = await syncViaDaemon(daemonDir, {
                        stage: "history",
                        params: { threadId, threadType, ...fetchOpts },
                        onEvent: report,
                    });
                    if (viaDaemon && !viaDaemon.ok) throw new Error(daemonHistoryFailure(viaDaemon, daemon.pid));
                    // null: gone before the request reached it. Confirmed gone,
                    // so the session is this process's again.
                    handledByDaemon = viaDaemon !== null;
                    fetched = viaDaemon?.result ?? null;
                }

                if (!handledByDaemon) {
                    fetched = await fetchAndCacheHistory(api, threadId, threadType, {
                        ...fetchOpts,
                        cache: dbActive,
                        onProgress: report,
                        // No daemon: the session is this process's, and so is
                        // opening the socket for the scan and closing it after.
                        connect: async () => {
                            await new Promise((resolve, reject) => {
                                const timer = setTimeout(() => reject(new Error("Listener connection timeout")), 10000);
                                api.listener.once("connected", () => {
                                    clearTimeout(timer);
                                    resolve();
                                });
                                api.listener.once("error", (err) => {
                                    clearTimeout(timer);
                                    reject(err);
                                });
                                api.listener.start({ retryOnClose: false });
                            });
                            return () => {
                                try {
                                    api.listener.stop();
                                } catch {}
                            };
                        },
                    });
                }

                const frames = Array.isArray(fetched?.frames) ? fetched.frames : [];
                const fetchedMessages = frames.map((f) => historyRow(f.data, f.threadId));
                if (handledByDaemon && typeof fetched?.added !== "number") {
                    // Its history stage from before this version returned frames
                    // for the CLI to write, and nothing here writes them.
                    warning(
                        `The listen/mcp daemon (pid ${daemon.pid}) predates cached history: it fetched this ` +
                            "but cached none of it. Restart it so what msg history fetches is cached.",
                    );
                } else if (!jsonMode && fetched?.cached && frames.length > 0) {
                    info(
                        `${handledByDaemon ? "The daemon cached" : "Cached"} ${fetched.added} message(s) the local ` +
                            `database did not have; ${fetched.untouched} already there or not storable were left untouched.`,
                    );
                }

                // Merge and sort
                // If we fetched live, we might want to merge with localMsgs in case we didn't fetch enough to hit the limit
                const mergedMap = new Map();
                for (const m of localMsgs) mergedMap.set(m.msgId, m);
                for (const m of fetchedMessages) mergedMap.set(m.msgId, m);

                const mergedArray = Array.from(mergedMap.values());
                // Sort newest-first (descending timestamp)
                mergedArray.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

                const result = mergedArray.slice(0, limit);

                // Format final output
                const cleanResult = await withCurrentSenderNames(
                    api,
                    withReceipts(
                        withReactions(
                            result.map((m) => {
                                const r = { ...m, ...rowFields(m, Boolean(opts.details)) };
                                delete r.raw_data;
                                return r;
                            }),
                        ),
                        { threadId, ownId: api.getOwnId(), details: Boolean(opts.details) },
                    ),
                    threadType === 0 ? [threadId] : [],
                );

                output(
                    {
                        threadId,
                        threadType: threadType === 0 ? "dm" : "group",
                        count: cleanResult.length,
                        source: "live",
                        // A group's store withheld older messages (since-login only).
                        filtered: fetched?.filtered === true,
                        messages: cleanResult,
                    },
                    jsonMode,
                    () => {
                        success(`${cleanResult.length} message(s) from ${threadId}`);
                        for (const m of cleanResult) printHistoryLine(m);
                    },
                );

                process.exit(0);
            } catch (e) {
                try {
                    api.listener.stop();
                } catch {}
                error(`History fetch failed: ${e.message}`);
                process.exit(1);
            }
        });

    msg.command("typing <threadId>")
        .description(
            'Show the "typing…" indicator in a conversation. Refused for a stranger in a 1-1 conversation when the ' +
                "friend list is known, as Zalo never sends it there; a one-shot command knows none, so it sends " +
                "and says so",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "--file",
            "Show that you are sending a file instead (it goes after about 20 seconds, or when it arrives)",
        )
        .option("--folder", "Show that you are sending a folder instead")
        .option("--client-id <id>", "With --file or --folder: the cliMsgId the file's message will have")
        .option("--cancel", "With --client-id: take that indicator back")
        .action(async (threadId, opts) => {
            const file = opts.file || opts.folder;
            if ((opts.clientId || opts.cancel) && !file) {
                error("--client-id and --cancel go with --file or --folder. Nothing was sent.");
                return;
            }
            if (opts.cancel && !opts.clientId) {
                error("--cancel needs the --client-id the indicator was shown with. Nothing was sent.");
                return;
            }
            try {
                // The same reply as zalo_conversation `typing` (src/core/typing.js).
                const result = await sendTyping(getApi(), {
                    threadId,
                    type: parseThreadTypeArg(opts.type),
                    ownId: getOwnId(),
                    file: file
                        ? { folder: Boolean(opts.folder), clientId: opts.clientId, cancel: Boolean(opts.cancel) }
                        : null,
                });
                output(result, program.opts().json, () => {
                    success(
                        opts.cancel ? "Indicator taken back" : file ? "File indicator sent" : "Typing indicator sent",
                    );
                    if (result.note) info(result.note);
                });
            } catch (e) {
                error(e.message);
            }
        });

    msg.command("seen <threadId> [msgIds...]")
        .description(
            "Mark messages seen: one seen receipt for the cached incoming messages named (at most 50), or the newest " +
                'cached incoming one. The sender sees "Seen" unless your seen status is hidden (profile set ' +
                "seen-status 0), and Zalo also moves your own read position up to them. `conv read` marks the whole " +
                "conversation read. Needs --read: without it nothing is sent and the chat stays unread",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--read", "Mark the messages seen on Zalo (without it, the command sends nothing and says so)")
        .action(async (threadId, msgIds, opts) => {
            const activeAcc = getActive();
            if (!activeAcc) {
                error("No active account. Please login first.");
                return;
            }
            // Marking messages seen on Zalo is asked for, never a side effect: without --read nothing goes out.
            if (!opts.read) {
                try {
                    const left = leftUnreadReply({
                        threadId,
                        type: parseThreadTypeArg(opts.type),
                        command: "zalo-agent msg seen",
                    });
                    output(left, program.opts().json, () => warning(left.note));
                } catch (e) {
                    error(e.message);
                }
                return;
            }
            try {
                initDb(getAccountDbPath(activeAcc.ownId));
                // The same reply as zalo_conversation `seen` (src/core/receipts.js).
                const result = await seenMessages(getApi(), {
                    threadId,
                    type: parseThreadTypeArg(opts.type),
                    ownId: activeAcc.ownId,
                    msgIds,
                });
                if (!result.success && program.opts().json) process.exitCode = 1;
                output(result, program.opts().json, () => {
                    if (result.success) success(`Marked ${result.sent} message(s) seen (${result.msgIds.join(", ")})`);
                    else error(result.error);
                    for (const n of result.notSent) info(`  ${n.msgId}: ${n.reason}`);
                    if (result.note) info(result.note);
                });
            } catch (e) {
                error(e.message);
            }
        });

    msg.command("report <threadId>")
        .description("Report a user (-t 0) or a group (-t 1) to Zalo")
        .requiredOption("-r, --reason <reason>", "sensitive, annoy, fraud or other")
        .option("-c, --content <text>", "What happened (required with --reason other, refused otherwise)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--msg-id <ids...>", "Messages of theirs to send as evidence, from the local cache (a user only)")
        .option("--image <paths...>", "Pictures to send as evidence (a user only)")
        .action(async (threadId, opts) => {
            try {
                const options = parseReportReason(opts.reason, opts.content);
                const type = parseThreadTypeArg(opts.type);
                if (type === 1 && (opts.msgId || opts.image)) {
                    throw new Error(
                        "--msg-id and --image are for reporting a user: Zalo takes no evidence for a group",
                    );
                }
                if (opts.msgId) {
                    assertWithin(getApi(), { reportMessages: opts.msgId });
                    initDb(getAccountDbPath(getOwnId()));
                    options.messages = reportMessages(threadId, opts.msgId, getOwnId());
                }
                if (opts.image) options.images = opts.image.map(reportImage);
                const result = await getApi().sendReport(options, threadId, type);
                output(result, program.opts().json, () => success(`Report sent (id ${result?.reportId ?? "?"})`));
            } catch (e) {
                error(e.message);
            }
        });

    msg.command("link-preview <url>")
        .description("Fetch the preview Zalo would show for a link (title, description, thumbnail)")
        .action(async (url) => {
            try {
                const result = await getApi().parseLink(url);
                output(result, program.opts().json, () => {
                    const d = result?.data ?? {};
                    info(`Title: ${d.title || "-"}`);
                    info(`Description: ${d.desc || "-"}`);
                    info(`Source: ${d.src || d.href || "-"}`);
                    if (d.thumb) info(`Thumbnail: ${d.thumb}`);
                });
            } catch (e) {
                error(`Link preview failed: ${e.message}`);
            }
        });

    msg.command("scan-url <url>")
        .description("Ask Zalo whether a URL is safe to open")
        .action(async (url) => {
            try {
                const result = await getApi().scanURL(url);
                output(result, program.opts().json, () =>
                    result?.isSafe
                        ? success("Zalo reports this URL as safe")
                        : warning("Zalo flags this URL as unsafe"),
                );
            } catch (e) {
                error(`URL scan failed: ${e.message}`);
            }
        });
    // Asked about first, as Zalo does: --yes to act, --dry-run to preview (src/core/confirm-guard.js).
    // `msg pin` is not guarded: Zalo asks only when the pin would replace one, and knowing that takes a read.
    guardSubcommand(msg, "undo", "msg.undo", { target: (msgId, threadId) => ({ msgId, threadId }) });
    guardSubcommand(msg, "delete", "msg.delete", {
        target: (msgId, threadId, opts) => ({ msgId, threadId, everyone: Boolean(opts.everyone) }),
    });
}
