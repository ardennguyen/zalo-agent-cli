/**
 * Forward a message the way Zalo does: as a forward, not a copy.
 *
 * A forward is the source text plus a `reference` that names the source
 * message, and a `decorLog` that repeats it. Without them the copy arrives as
 * plain text with no "forwarded" badge, which is what `msg forward` sent until
 * this module existed.
 *
 * The reference id is derived, not looked up. It is built as
 *
 *     id = md5(cliMsgId + senderUid + conversationKey)
 *
 * with senderUid the source sender's numeric uid (the own uid when the sender
 * is held as "0") and conversationKey the conversation id: "g" plus the group
 * id for a group, the peer's uid for a 1-1, the send2me id for My Documents.
 * Verified offline: a group-source forward's id is exactly that md5.
 *
 * `ts` is the source message's send time -- for any message this client did
 * not send itself, the server timestamp. `logSrcType` classifies the source
 * conversation, and the decorLog's `st` IS that logSrcType, so it is 2 for a
 * group source and 1 for a 1-1.
 * The previous engine's forwardMessage hardcoded `st: 1`, which is right only for a 1-1
 * source; that is why the request is sent from here instead.
 *
 * A message that was not itself forwarded gives a first-level forward (fwLvl 1,
 * rootMsgRef = the source itself). One that was carries the root it came with,
 * and fwLvl is one more than its own, except for a message of one's own, which
 * keeps its level.
 *
 * A styled text goes as its words plus `rtfProps`, the style ranges as Zalo
 * stored them.
 *
 * A text, sticker or link goes through `mforward` (`sendForward`). A file, photo,
 * voice, GIF, video or location goes through the forward endpoint, one request
 * per conversation, by the addresses the message already has
 * (`forwardMedia`, src/zalo/api/upload.js), with the same reference.
 * `voiceResendOptions` and `videoResendOptions` read a voice's and a video's
 * addresses and size out of the cached message. src/core/forward.js puts it
 * together for the CLI and the MCP tool.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { customCall, postWithParams } from "../session-call.js";
import { HEAD_TIMEOUT_MS } from "../api/messages.js";
import { settingsForSend } from "./send-settings.js";

/** A forwarded video with no geometry in its cached params goes out as this (Zalo refuses one without any). */
export const FORWARD_VIDEO_FALLBACK = Object.freeze({ width: 1280, height: 720 });

/**
 * A cached attachment's `params`: JSON text on the wire, sometimes already an object.
 *
 * @param {object|null} content
 * @returns {object}
 */
function paramsOf(content) {
    const p = content?.params;
    if (p && typeof p === "object") return p;
    if (typeof p !== "string" || !p) return {};
    try {
        const parsed = JSON.parse(p);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * The size of a cached attachment, when something already knows it: the size its params give, else the size of the
 * copy downloaded locally (given as a number by a caller whose copy is encrypted, as a path by one whose copy is
 * plaintext). Undefined leaves the engine to ask the host.
 *
 * @param {unknown} declared
 * @param {string|number|null|undefined} localPath - a plaintext file's path, or the plaintext size itself
 * @returns {number|undefined}
 */
function knownSize(declared, localPath) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > 0) return n;
    if (typeof localPath === "number") return Number.isFinite(localPath) && localPath > 0 ? localPath : undefined;
    if (!localPath) return undefined;
    try {
        const size = statSync(localPath).size;
        return size > 0 ? size : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The `sendVoice` options that re-send a cached voice message: its URL and the m4a copy Zalo keeps beside it
 * (`m4aUrl: params.m4a`). No size: none is sent for a voice, so the engine asks the host for nothing.
 *
 * @param {object|null} content - the cached message's `content` (`{href, params}`)
 * @returns {{voiceUrl: string|undefined, m4aUrl?: string}}
 */
export function voiceResendOptions(content) {
    const p = paramsOf(content);
    return {
        voiceUrl: content?.href,
        ...(typeof p.m4a === "string" && p.m4a ? { m4aUrl: p.m4a } : {}),
    };
}

/**
 * The `sendVideo` options that re-send a cached video: URL, thumbnail, duration and geometry from its params (a
 * missing width or height falls back to {@link FORWARD_VIDEO_FALLBACK}), the size when the cache knows it, and a
 * bound on the HEAD when it does not.
 *
 * @param {object|null} content - the cached message's `content` (`{href, thumb, params}`)
 * @param {string|number|null} [localPath] - the downloaded copy's path (plaintext), or its plaintext size
 * @returns {{videoUrl: string|undefined, thumbnailUrl: string, duration: number, width: number, height: number,
 *   fileSize?: number, timeoutMs: number}}
 */
export function videoResendOptions(content, localPath = null) {
    const p = paramsOf(content);
    const fileSize = knownSize(p.fileSize ?? p.video_file_size, localPath);
    return {
        videoUrl: content?.href,
        thumbnailUrl: content?.thumb || "",
        duration: Number(p.duration) || 0,
        width: Number(p.video_width || p.video_original_width) || FORWARD_VIDEO_FALLBACK.width,
        height: Number(p.video_height || p.video_original_height) || FORWARD_VIDEO_FALLBACK.height,
        ...(fileSize !== undefined ? { fileSize } : {}),
        timeoutMs: HEAD_TIMEOUT_MS,
    };
}

/** `mforward`'s `msgType`: the kinds one request sends to several conversations. */
export const MULTI_FORWARD_TYPE = Object.freeze({ TEXT: "1", STICKER: "2", LINK: "3" });

/** What a forward to My Documents calls the source conversation's kind (`srcType`). */
const SRC_TYPE = Object.freeze({ USER: 3, GROUP: 6 });

/** A forward's `zsource`, by where the message came from: My Documents, a 1-1 conversation or a group. */
const FORWARD_ZSOURCE = Object.freeze({ MY_DOCUMENTS: 702, ONE_ONE: 703, GROUP: 704 });

/**
 * The `zsource` of a forward.
 *
 * @param {{isGroup?: boolean, logSrcType?: number}} source - as {@link buildForwardReference} takes it
 * @returns {number}
 */
export function forwardZsource({ isGroup, logSrcType }) {
    if (logSrcType === LOG_SRC_TYPE.MY_CLOUD) return FORWARD_ZSOURCE.MY_DOCUMENTS;
    return isGroup ? FORWARD_ZSOURCE.GROUP : FORWARD_ZSOURCE.ONE_ONE;
}

/**
 * A reference as a copy in My Documents carries it: with what leads back to the source message there.
 *
 * @param {object} reference - from {@link buildForwardReference}
 * @param {{cliMsgId: string, msgId: string, senderUid: string, threadId: string, isGroup: boolean}} source
 * @returns {object}
 */
export function referenceForMyDocuments(reference, { cliMsgId, msgId, senderUid, threadId, isGroup }) {
    const id = String(msgId ?? "");
    return {
        ...reference,
        cmi: Number(cliMsgId),
        gmi: id.includes("_") ? "0" : id,
        srcId: String(senderUid),
        tId: String(threadId),
        srcType: isGroup ? SRC_TYPE.GROUP : SRC_TYPE.USER,
    };
}

/** Zalo's source-conversation kinds for a forward (the `logSrcType` values). */
export const LOG_SRC_TYPE = Object.freeze({ UNKNOWN: 0, ONE_ONE: 1, GROUP: 2, COMMUNITY: 3, OA: 4, MY_CLOUD: 5 });

/**
 * The reference and decorLog of a forward.
 *
 * @param {object} source
 * @param {string} source.cliMsgId - the source message's client id
 * @param {string} source.senderUid - the source sender's numeric uid
 * @param {string} source.threadId - the source conversation's id
 * @param {boolean} source.isGroup - whether that conversation is a group
 * @param {number} source.ts - the source message's send time (server timestamp)
 * @param {number} [source.logSrcType] - overrides the group/1-1 default (My Documents is 5)
 * @param {{fwLvl?: number, rootMsgRef?: {id: string, ts: number, logSrcType: number}}|null} [source.previous] - the
 *   reference the source message came with, when it was itself forwarded
 * @param {boolean} [source.own] - whether the source message is the account's own
 * @returns {{reference: object, decorLog: object}}
 */
export function buildForwardReference({
    cliMsgId,
    senderUid,
    threadId,
    isGroup,
    ts,
    logSrcType,
    previous = null,
    own = false,
}) {
    const kind = logSrcType ?? (isGroup ? LOG_SRC_TYPE.GROUP : LOG_SRC_TYPE.ONE_ONE);
    const conversationKey = isGroup ? `g${threadId}` : String(threadId);
    const id = createHash("md5").update(`${cliMsgId}${senderUid}${conversationKey}`).digest("hex");
    const root = previous?.rootMsgRef;
    if (root && typeof root === "object" && root.id) {
        const fwLvl = (Number(previous.fwLvl) || 1) + (own ? 0 : 1);
        const rootMsgRef = {};
        for (const k of ["id", "ts", "logSrcType"]) if (root[k]) rootMsgRef[k] = root[k];
        return {
            reference: { id, logSrcType: kind, ts, fwLvl, rootMsgRef },
            decorLog: {
                fw: {
                    pmsg: { st: kind, ts, id },
                    rmsg: { st: rootMsgRef.logSrcType, ts: rootMsgRef.ts, id: rootMsgRef.id },
                    fwLvl,
                },
            },
        };
    }
    // Key order is the server's, and it matters: every level is serialized to a
    // JSON string, so the order is part of the bytes Zalo receives.
    const self = { id, ts, logSrcType: kind };
    return {
        reference: { ...self, fwLvl: 1, rootMsgRef: self },
        decorLog: { fw: { pmsg: { st: kind, ts, id }, rmsg: { st: kind, ts, id }, fwLvl: 1 } },
    };
}

/**
 * Send one mforward request with `reference` and `decorLog` exactly as given.
 *
 * Same endpoint and parameter layout as the previous engine's forwardMessage:
 * `grids[]` for groups, `toIds[]` plus `imei` for 1-1s, the message
 * info as nested JSON strings. Each target has its own clientId and its conversation's auto-delete time. The first
 * clientId is stamped onto the result as `cliMsgId`, as every send of the session does, and Zalo repeats each target's
 * as `clientId`, so the caller can report the {msgId, cliMsgId} pair that `msg undo` needs.
 *
 * @param {object} api - a logged-in session
 * @param {{message?: string, rtfProps?: string, info?: object, msgType?: string, reference: object, decorLog: object,
 *   ttl?: number}} payload - a text (`rtfProps`: the styles of a styled one, as JSON text), or another kind of
 *   {@link MULTI_FORWARD_TYPE} as its `msgType` and `info`
 * @param {string[]} threadIds - the targets, all of one kind
 * @param {number} type - 0 for users, 1 for groups
 * @returns {Promise<object>} Zalo's `{success, failed}` plus `cliMsgId`
 */
export async function sendForward(
    api,
    { message, rtfProps, info, msgType = MULTI_FORWARD_TYPE.TEXT, reference, decorLog, ttl },
    threadIds,
    type,
) {
    const isGroup = Number(type) === 1;
    const start = Date.now();
    const targets = await Promise.all(
        threadIds.map(async (id, i) => ({
            id: String(id),
            clientId: String(start + i),
            ttl: (await settingsForSend({ api }, String(id), isGroup, ttl)).ttl,
        })),
    );
    const total = ttl ?? 0;
    const msgInfo = JSON.stringify({
        ...(info ?? { message, ...(rtfProps && { rtfProps }) }),
        reference: JSON.stringify({ type: 3, data: JSON.stringify(reference) }),
    });
    const decor = JSON.stringify(decorLog);
    return customCall(api, async (ctx, utils) => {
        const params = isGroup
            ? {
                  grids: targets.map((t) => ({ clientId: t.clientId, grid: t.id, ttl: t.ttl })),
                  ttl: total,
                  msgType,
                  totalIds: threadIds.length,
                  msgInfo,
                  decorLog: decor,
              }
            : {
                  toIds: targets.map((t) => ({ clientId: t.clientId, toUid: t.id, ttl: t.ttl })),
                  imei: ctx.imei,
                  ttl: total,
                  msgType,
                  totalIds: threadIds.length,
                  msgInfo,
                  decorLog: decor,
              };
        const base = `${api.zpwServiceMap.file[0]}/api/${isGroup ? "group" : "message"}/mforward`;
        const result = await postWithParams(utils, base, params);
        if (result && typeof result === "object") result.cliMsgId = targets[0].clientId;
        return result;
    });
}
