/**
 * Forward one cached message to another conversation: the one path of `msg forward` and `zalo_forward_message`.
 *
 * Everything but a contact card goes out as Zalo forwards it, naming the message it came from. Text, stickers and links
 * carry their own content; a file, photo, GIF, doodle, voice or video goes by the address it already has, so nothing is
 * uploaded and nothing needs to be downloaded first. When that address no longer works, a downloaded copy is uploaded
 * instead (the caller's `resendLocal`: the CLI and the daemon upload in different ways).
 */
import { assertSharingAllowed } from "./block-sharing.js";
import { cachedCliMsgId, forwardContent, parseRawData, resolveSenderUid } from "./cached-message.js";
import { getThreadType } from "./db.js";
import { isCommunity } from "./group-picture.js";
import { mediaPlainSize } from "./keystore/media-seal.js";
import { stickerOfRow } from "./message-extras.js";
import { fullSticker } from "./stickers.js";
import { jpegTwinUrl } from "../utils/jpeg-twin.js";
import { FORWARD_TYPE } from "../zalo/api/messages.js";
import { ZaloApiError } from "../zalo/errors.js";
import {
    LOG_SRC_TYPE,
    MULTI_FORWARD_TYPE,
    buildForwardReference,
    forwardZsource,
    referenceForMyDocuments,
    sendForward,
    videoResendOptions,
    voiceResendOptions,
} from "../zalo/custom/forward.js";

/** How long a renewed address is waited for when there is a downloaded copy to upload instead. */
const RENEW_WAIT_WITH_COPY_MS = 60000;

/** The kinds that go through `mforward`, with their own content. */
const OWN_CONTENT = new Set(["text", "sticker", "link"]);

/** The kinds a downloaded copy can stand in for. */
const UPLOADABLE = new Set(["photo", "file", "gif", "doodle"]);

/** The other kinds that go by address. */
const BY_ADDRESS = new Set(["voice", "video", "location"]);

/** A file's checksum as Zalo takes it. */
const MD5 = /^[a-f0-9]{32}$/i;

const objectOf = (v) => {
    if (v && typeof v === "object") return v;
    try {
        const o = JSON.parse(v);
        return o && typeof o === "object" ? o : {};
    } catch {
        return {};
    }
};
const textOf = (v) => (v === undefined || v === null || typeof v === "object" ? "" : String(v));
const jpeg = (url) => (url ? (jpegTwinUrl(url) ?? url) : "");

/**
 * This session's My Documents thread id, or null.
 *
 * @param {object} api
 * @returns {string|null}
 */
function myDocumentsId(api) {
    try {
        const id = api.getContext().loginInfo?.send2me_id;
        return id ? String(id) : null;
    } catch {
        return null;
    }
}

/**
 * What a forward's reference says about its source message, or why it cannot be told.
 *
 * @param {object} api - a logged-in session
 * @param {object} row - the cached source message
 * @param {string|null} ownId
 * @returns {Promise<object>} the input of `buildForwardReference` plus `msgId`, or `{error}`
 */
export async function forwardSource(api, row, ownId) {
    const cliMsgId = cachedCliMsgId(row);
    if (!cliMsgId) {
        return {
            error:
                "its cliMsgId was never cached, and the forward reference is derived from it " +
                "(`listen` and `mcp` cache messages as they arrive, `sync` restores older ones)",
        };
    }
    const threadId = String(row.threadId || "");
    const isMyDocuments = Boolean(threadId) && threadId === myDocumentsId(api);
    let kind = null;
    try {
        kind = threadId ? getThreadType(threadId) : null;
    } catch {
        /* reported below */
    }
    if (!kind && !isMyDocuments) {
        return {
            error:
                `the local cache does not say whether its conversation (${threadId || "unknown"}) is a group ` +
                "or a 1-1, and the forward reference depends on it",
        };
    }
    const sender = await resolveSenderUid(api, row.senderId, ownId);
    if (sender.error) return { error: sender.error };
    return {
        cliMsgId,
        msgId: String(row.msgId),
        senderUid: sender.uid,
        own: String(sender.uid) === String(ownId),
        threadId,
        isGroup: kind === "group" && !isMyDocuments,
        // The server's time of any message this client did not send itself; the cliMsgId when a row lost it.
        ts: Number(row.timestamp) || Number(cliMsgId),
        ...(isMyDocuments && { logSrcType: LOG_SRC_TYPE.MY_CLOUD }),
        // As far as this process has read the group; one it has not goes as a group.
        ...(!isMyDocuments && kind === "group" && isCommunity(threadId) && { logSrcType: LOG_SRC_TYPE.COMMUNITY }),
    };
}

/**
 * The parts of a cached message a forward reads, from a live row (`content`) or a restored one (`attachments[0]`).
 *
 * @param {object} row - a `messages` row
 * @returns {{url: string, thumb: string, title: string, description: string, type: unknown, action: unknown,
 *   params: object, rawParams: unknown, att: object, raw: object}}
 */
function partsOf(row) {
    const raw = parseRawData(row.raw_data);
    const live = raw.content && typeof raw.content === "object" ? raw.content : {};
    const att = (Array.isArray(raw.attachments) ? raw.attachments[0] : null) ?? {};
    const rawParams = live.params ?? att.params;
    return {
        url: textOf(live.href || live.oriUrl || live.normalUrl || att.url),
        thumb: textOf(live.thumb || live.thumbUrl || att.thumbUrl),
        title: textOf(live.title ?? att.title),
        description: textOf(live.description ?? att.description),
        type: live.type,
        action: live.action ?? att.action,
        params: objectOf(rawParams),
        rawParams,
        att,
        raw,
    };
}

/** What a sticker sent as a picture carries beside its addresses, without which it arrives as a plain picture. */
function stickerPictureFields(p) {
    const webp = objectOf(p.webp);
    if (!webp.url) return {};
    return {
        ...(p.contentId && { contentId: p.contentId }),
        thumb_width: p.thumb_width || p.width,
        thumb_height: p.thumb_height || p.height,
        webp: JSON.stringify({ ...webp, width: webp.width || p.width, height: webp.height || p.height }),
    };
}

/**
 * The content of a forward that goes by address, as the forward endpoint takes it for each kind.
 *
 * @param {object} row - a `messages` row
 * @returns {{msgType: number, info: object}|null} null for another kind, or a message that keeps no address
 */
export function forwardMediaInfo(row) {
    const { url, thumb, title, description, params: p, att, raw } = partsOf(row);
    const properties = raw.property ? JSON.stringify(raw.property) : null;
    if (row.type === "location") {
        const lat = Number.parseFloat(p.latitude ?? p.lat);
        const lon = Number.parseFloat(p.longitude ?? p.lo);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        const info = { title, desc: description, appId: "", lat, lon, placeId: p.placeId };
        return { msgType: FORWARD_TYPE.LOCATION, info };
    }
    if (!url) return null;
    switch (row.type) {
        case "photo":
        case "doodle": {
            const oriUrl = jpeg(url);
            const info = {
                title,
                oriUrl,
                thumbUrl: jpeg(thumb) || oriUrl,
                rawThumbUrl: p.rawThumbUrl ?? null,
                hdUrl: jpeg(att.hdUrl || p.hd),
                width: p.width ?? att.width ?? "",
                height: p.height ?? att.height ?? "",
                properties,
                fileSize: p.fileSize ?? "",
                hdSize: p.hdSize ?? "",
                thumbSize: p.thumbSize ?? "",
                ...(p.fdata && { fdata: p.fdata }),
                ...stickerPictureFields(p),
            };
            return { msgType: FORWARD_TYPE.PHOTO, info };
        }
        case "file": {
            const fileName = title || textOf(att.fileName) || "No_name.file";
            const checksum = p.checksum || att.checksum;
            if (checksum && !MD5.test(String(checksum))) return null;
            const info = {
                url,
                fileName,
                extension: p.fileExt || att.ext || (fileName.includes(".") ? fileName.split(".").pop() : ""),
                checksum,
                size: p.fileSize ?? att.size,
                fType: Number(p.fType) || 1,
                ...(p.fdata && { fdata: p.fdata }),
                ...(thumb && { thumbUrl: thumb }),
                ...(thumb && p.tHeight && { thumbH: p.tHeight }),
                ...(thumb && p.tWidth && { thumbW: p.tWidth }),
            };
            return { msgType: FORWARD_TYPE.FILE, info };
        }
        case "gif": {
            const info = {
                href: url,
                thumbUrl: thumb,
                hdUrl: textOf(att.hdUrl || p.hd) || url,
                width: p.width ?? null,
                height: p.height ?? null,
                msg: title,
            };
            return { msgType: FORWARD_TYPE.GIF, info };
        }
        case "voice": {
            const v = voiceResendOptions({ href: url, params: p });
            return { msgType: FORWARD_TYPE.VOICE, info: { voiceUrl: v.voiceUrl, m4aUrl: v.m4aUrl ?? v.voiceUrl } };
        }
        case "video": {
            const v = videoResendOptions({ href: url, thumb, params: p }, mediaPlainSize(row.localPath));
            const info = {
                videoUrl: v.videoUrl,
                thumbUrl: v.thumbnailUrl,
                duration: v.duration || 1,
                width: v.width,
                height: v.height,
                fileSize: v.fileSize ?? null,
                properties,
                title,
            };
            return { msgType: FORWARD_TYPE.VIDEO, info };
        }
        default:
            return null;
    }
}

/** What `mforward` sends for a text, sticker or link; null when the message has nothing to send. */
async function ownContent(api, row) {
    if (row.type === "sticker") {
        const s = stickerOfRow(row);
        const known = await fullSticker(api, { id: s?.stickerId, cateId: s?.catId, type: s?.type });
        const info = { emoId: known.id, catId: known.cateId, type: known.type, extInfo: "" };
        return { msgType: MULTI_FORWARD_TYPE.STICKER, info };
    }
    if (row.type === "link") {
        const { url, thumb, title, description, type, rawParams } = partsOf(row);
        if (!url) return null;
        const info = {
            link: url,
            linkTitle: url,
            linkDesc: description,
            linkThumb: thumb,
            linkType: type ?? "",
            extData: typeof rawParams === "string" ? rawParams : JSON.stringify(rawParams ?? {}),
            message: title,
        };
        return { msgType: MULTI_FORWARD_TYPE.LINK, info };
    }
    const { message, rtfProps } = forwardContent(row);
    return message ? { message, rtfProps } : null;
}

/** The ids of what was sent, from any send's reply. */
function sentIds(result) {
    const list = Array.isArray(result?.success)
        ? result.success
        : [result, result?.message, ...(Array.isArray(result?.attachment) ? result.attachment : [])];
    const shared = result?.cliMsgId ?? null;
    return list
        .filter((x) => (x?.msgId ?? null) !== null)
        .map((x) => {
            const cliMsgId = x.clientId ?? x.cliMsgId ?? shared;
            return { msgId: String(x.msgId), cliMsgId: cliMsgId === null ? null : String(cliMsgId) };
        });
}

/** Why a message with no content to forward is refused. */
function refusal(row) {
    const { type: kind, msgId } = row;
    if (kind === "text") return `Message ${msgId} has no text to forward.`;
    if (OWN_CONTENT.has(kind) || UPLOADABLE.has(kind) || BY_ADDRESS.has(kind)) {
        return `Cannot forward message ${msgId}: the cache keeps no address for this ${kind}.`;
    }
    return `Cannot forward a "${kind}" message — no send path reproduces it.`;
}

/** The kinds an album holds. */
const ALBUM_KINDS = new Set(["photo", "doodle", "video"]);
/** The id given to the last forwarded album: a time, never the same twice. */
let lastAlbumId = 0;

/**
 * Forward the pictures and videos of an album to one conversation, where they stand together again: a new album with a
 * new id, its places in the order given. All go out at once, as Zalo sends them; one refused does not stop the rest.
 *
 * @param {object[]} rows - the `messages` rows, at least two
 * @param {(row: object, album: object) => Promise<object>} send - {@link forwardCached} of one row with its `album`
 * @returns {Promise<Array<{msgId: string, success: boolean, kind?: string, sent?: object[], uploaded?: true,
 *   error?: string}>>} one per row, in order
 * @throws {Error} before anything is sent, for a message an album does not hold (a recalled picture among them)
 */
export async function forwardAlbum(rows, send) {
    const other = rows.find((row) => !ALBUM_KINDS.has(row.type));
    if (other) {
        const kind = other.type === "deleted" ? "removed message" : `"${other.type}" message`;
        throw new Error(`Message ${other.msgId} is a ${kind}: \`msgIds\` takes the pictures and videos of an album.`);
    }
    lastAlbumId = Math.max(Date.now(), lastAlbumId + 1);
    const groupLayoutId = String(lastAlbumId);
    return Promise.all(
        rows.map(async (row, idInGroup) => {
            const msgId = String(row.msgId);
            try {
                const album = { isGroupLayout: 1, groupLayoutId, totalItemInGroup: rows.length, idInGroup };
                const { kind, sent, uploaded } = await send(row, album);
                return { msgId, success: true, kind, sent, ...(uploaded && { uploaded }) };
            } catch (e) {
                return { msgId, success: false, error: e.message };
            }
        }),
    );
}

/**
 * Forward a cached message to one conversation. A picture forwarded alone leaves its album.
 *
 * @param {object} api - a logged-in session
 * @param {object} row - the `messages` row to forward
 * @param {{threadId: string, type: number, ownId: string|null, resendLocal: (() => Promise<object>)|null, album?: object}} to -
 *   `resendLocal` uploads the downloaded copy; null when there is none; `album`: its place in the album it is
 *   forwarded with ({@link forwardAlbum})
 * @returns {Promise<{kind: string, sent: Array<{msgId: string, cliMsgId: string|null}>, uploaded?: true,
 *   result: object}>} `uploaded`: the address no longer worked and the downloaded copy went instead
 * @throws {Error} when the message cannot be forwarded, its conversation blocks sharing, or Zalo refuses it
 */
export async function forwardCached(api, row, { threadId, type, ownId, resendLocal, album = null }) {
    await assertSharingAllowed(api, row.threadId);
    const { action, rawParams } = partsOf(row);
    // A shared contact is stored as a link; only its action says otherwise. Zalo sends it again as a new card.
    if (action === "recommened.user") {
        const userId = typeof rawParams === "string" ? rawParams.trim() : "";
        if (!userId) throw new Error(`Cannot forward message ${row.msgId}: the cache does not say whose card it is.`);
        const result = await api.sendCard({ userId }, threadId, type);
        return { kind: "card", sent: sentIds(result), result };
    }
    const kind = row.type;
    const own = OWN_CONTENT.has(kind) ? await ownContent(api, row) : null;
    const media = OWN_CONTENT.has(kind) ? null : forwardMediaInfo(row);
    const copy = UPLOADABLE.has(kind) ? resendLocal : null;
    const upload = async () => {
        const result = await copy();
        return { kind, sent: sentIds(result), uploaded: true, result };
    };
    if (!own && !media) {
        if (copy) return upload();
        throw new Error(refusal(row));
    }

    // Without its source a forward would point at the wrong message: refused rather than guessed.
    const source = await forwardSource(api, row, ownId);
    if (source.error) throw new Error(`Cannot forward message ${row.msgId}: ${source.error}.`);
    const { reference: plain, decorLog } = buildForwardReference({ ...source, previous: forwardContent(row).previous });
    const reference = String(threadId) === myDocumentsId(api) ? referenceForMyDocuments(plain, source) : plain;

    if (own) {
        const result = await sendForward(api, { ...own, reference, decorLog }, [threadId], type);
        const rejected = result?.failed ?? result?.fail ?? [];
        if (rejected.length > 0) {
            throw new Error(`Forward rejected for ${rejected.length} target(s): ${JSON.stringify(rejected)}`);
        }
        return { kind, sent: sentIds(result), result };
    }
    const content = {
        ...media,
        info: { ...media.info, ...album },
        reference,
        decorLog,
        zsource: forwardZsource(source),
    };
    if (copy) content.waitMs = RENEW_WAIT_WITH_COPY_MS;
    try {
        const result = await api.forwardMedia(content, threadId, type);
        return { kind, sent: sentIds(result), result };
    } catch (e) {
        // Only when nothing went out or Zalo said no: after a lost connection the message may be there already.
        const refused = e instanceof ZaloApiError && typeof e.code === "number";
        if (!copy || !(e?.nothingSent || refused)) throw e;
        return upload();
    }
}
