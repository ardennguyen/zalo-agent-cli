/**
 * What a cached message holds besides its text, for a reader that shows a conversation: `zalo_get_history` and
 * `msg history --json` add the same fields, each only when the message has it.
 *
 * Everything is read from the row's own record (`raw_data`, src/zalo/transfer-sync/message-types.js), which keeps a live
 * and a restored message in one shape: `attachments`, the first one's `params` as Zalo sent them.
 */
import { parseRawData } from "./cached-message.js";
import { getReactionTotals } from "./db.js";
import { mediaPlainSize } from "./keystore/media-seal.js";
import { isLineStyle } from "../zalo/format/ranges.js";

/** Kinds whose size a reader wants before it fetches them. */
const SIZED_KINDS = new Set(["file", "video", "audio"]);

const objectOf = (v) => {
    if (v && typeof v === "object") return v;
    try {
        const o = JSON.parse(v);
        return o && typeof o === "object" ? o : {};
    } catch {
        return {};
    }
};
/** A row's record: kept as text in the cache, an object on a row built from a fetched message. */
const recordOf = (row) =>
    row?.raw_data && typeof row.raw_data === "object" ? row.raw_data : parseRawData(row?.raw_data);
const idOf = (v) => (/^[1-9]\d*$/.test(String(v ?? "")) ? String(v) : null);

/**
 * Which sticker a cached message is: from its content (a live one), its attachment (a live or restored one), else, for
 * a row whose type says it is a sticker, the ids its placeholder text names. Null when the message names none.
 *
 * @param {{type?: string, text?: string, raw_data?: string|null}|null} row - a `messages` row
 * @returns {{stickerId: string, catId: string|null, type: number|null}|null}
 */
export function stickerOfRow(row) {
    const raw = recordOf(row);
    const content = raw.content && typeof raw.content === "object" ? raw.content : {};
    const att = (Array.isArray(raw.attachments) ? raw.attachments : []).find((a) => a?.kind === "sticker");
    if (!att && row?.type !== "sticker") return null;
    const typeNo = (v) => (Number(v) > 0 ? Number(v) : null);
    if (idOf(content.id))
        return {
            stickerId: idOf(content.id),
            catId: idOf(content.catId ?? content.cat_id),
            type: typeNo(content.type),
        };
    if (idOf(att?.stickerId))
        return { stickerId: idOf(att.stickerId), catId: idOf(att.catId), type: typeNo(att.stickerType) };
    const named = row?.type === "sticker" ? /^\[sticker (\d+)\/(\d+)\]$/.exec(String(row.text ?? "")) : null;
    return named && idOf(named[2]) ? { stickerId: named[2], catId: idOf(named[1]), type: null } : null;
}

/**
 * Where the text a reader gets begins in the text Zalo counted its ranges on: below 0 when the reader's text carries
 * something in front of it, null when neither holds the other.
 */
function textStart(sent, text) {
    const from = sent.indexOf(text);
    if (from >= 0) return from;
    const at = text.indexOf(sent);
    return at < 0 ? null : -at;
}

/**
 * The style ranges of a cached text as Zalo stores them (`st`: its own style names, comma-joined), counted on the text
 * the row holds. Zalo counts them on the title it sent; where the stored text starts elsewhere in it they are moved, and
 * what lies outside the text is cut off.
 *
 * @param {object} raw - the row's record
 * @param {string} text - the text the reader gets
 * @returns {Array<{start: number, len: number, st: string}>}
 */
function stylesOf(raw, text) {
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    const content = raw.content && typeof raw.content === "object" ? raw.content : null;
    const params = objectOf(content?.params ?? att?.params);
    if (!Array.isArray(params.styles) || typeof text !== "string" || !text) return [];
    const title = content?.title ?? att?.title;
    if (typeof title !== "string" || !title) return [];
    const from = textStart(title, text);
    if (from === null) return [];
    const out = [];
    for (const s of params.styles) {
        const start = Number(s?.start);
        const len = Number(s?.len);
        if (!Number.isInteger(start) || !Number.isInteger(len) || typeof s.st !== "string" || !s.st) continue;
        const a = Math.max(0, start - from);
        const b = Math.min(text.length, start + len - from);
        if (b > a || (len === 0 && b === a && isLineStyle(s.st))) out.push({ start: a, len: b - a, st: s.st });
    }
    return out;
}

/**
 * The mentions of a cached text (`userId` "-1": @All), as ranges on the text the row holds, moved as the styles are. A
 * range outside the text is left out. `userId` is null where the record names the person by no readable id.
 *
 * @param {object} raw - the row's record
 * @param {string} text - the text the reader gets
 * @returns {Array<{start: number, len: number, userId: string|null}>}
 */
export function mentionRanges(raw, text) {
    if (!Array.isArray(raw?.mentions) || typeof text !== "string" || !text) return [];
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    const sent = typeof raw.content === "string" ? raw.content : (raw.content?.title ?? att?.title);
    const from = typeof sent === "string" && sent ? textStart(sent, text) : 0;
    if (from === null) return [];
    return raw.mentions
        .map((m) => ({
            start: Number(m?.pos) - from,
            len: Number(m?.len),
            userId: /^(-1|\d+)$/.test(String(m?.uid ?? "")) ? String(m.uid) : null,
        }))
        .filter((m) => Number.isInteger(m.start) && Number.isInteger(m.len))
        .filter((m) => m.start >= 0 && m.len > 0 && m.start + m.len <= text.length);
}

/**
 * The album a picture or video was sent in, as Zalo groups them: `id` is the same for all of one album (of one sender),
 * `index` is the item's place in it from 0, `count` how many were sent. Null when it was sent on its own.
 *
 * @param {object} raw - the row's record
 * @returns {{id: string, index: number|null, count: number}|null}
 */
function albumOf(raw) {
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    const params = objectOf(raw.content?.params ?? att?.params);
    const count = Number(params.total_item_in_group);
    const id = params.group_layout_id;
    if (!Number(params.is_group_layout) || !(count > 1) || !id) return null;
    const index = Number(params.id_in_group ?? NaN);
    return { id: String(id), index: Number.isInteger(index) && index >= 0 ? index : null, count };
}

/** The bubbles of a one-to-one call, by action (Zalo's spelling), and whether each is of a call nobody took. */
const CALL_MISSED = new Map([
    ["recommened.misscall", true],
    ["recommened.calltime", false],
    ["recommened.calling", false],
    ["recommened.receivecall", false],
]);

/** Why a call was not taken, by the number in its params. 4 and 5: the caller hung up, after or before it rang. */
const CALL_REASON = new Map([
    [1, "busy"],
    [2, "no_answer"],
    [3, "rejected"],
    [4, "canceled"],
    [5, "canceled"],
]);

/**
 * What a call bubble says about the call. Zalo sends a call as a link whose text is "Cuộc gọi" either way; the action
 * says whether it was taken, and the params how long it lasted (seconds), whether it was a video call and, when it was
 * not taken, why. Zalo writes "missed" to the person called only when they did not reject it themselves, so a reader
 * that reminds about missed calls leaves out `reason` "rejected". A group call's bubble is not one: it says a call is
 * on or over, not who answered.
 *
 * @param {object|null} att - the message's first attachment, live or restored
 * @returns {{missed: boolean, reason: string|null, video: boolean, duration: number|null}|null} null when the message
 *   is not such a call
 */
export function callOf(att) {
    const missed = CALL_MISSED.get(att?.action);
    if (missed === undefined) return null;
    const params = objectOf(att.params);
    return {
        missed,
        reason: missed ? (CALL_REASON.get(Number(params.reason)) ?? null) : null,
        video: Number(params.calltype) === 1,
        duration: missed ? null : Number(params.duration ?? att.duration) || null,
    };
}

/**
 * A cached message's extra fields: `voice` (`url`, what `voice-to-text` takes, `duration` and `wave` as Zalo sent them),
 * `fileSize` in bytes (Zalo's, else the downloaded file's), `sticker` (what sends it back), `styles`,
 * `mentions`, `album` and `phoneCall`.
 *
 * @param {object} row - a `messages` row
 * @returns {{voice?: object, fileSize?: number, sticker?: object, styles?: object[], mentions?: object[],
 *   album?: object, phoneCall?: object}}
 */
export function messageExtras(row) {
    if (!row || row.type === "deleted") return {};
    const raw = recordOf(row);
    const att = (Array.isArray(raw.attachments) ? raw.attachments : [])[0] ?? null;
    const out = {};
    if ((att?.kind === "voice" || row.type === "voice") && typeof att?.url === "string") {
        const params = objectOf(att.params);
        out.voice = {
            url: att.url,
            duration: Number(att.duration ?? params.duration) || null,
            wave: params.waveformSamples ?? null,
        };
    }
    const size =
        Number(att?.size) || (SIZED_KINDS.has(att?.kind) && row.localPath ? Number(mediaPlainSize(row.localPath)) : 0);
    if (size > 0) out.fileSize = size;
    const sticker = stickerOfRow(row);
    if (sticker) out.sticker = sticker;
    const styles = stylesOf(raw, row.text);
    if (styles.length) out.styles = styles;
    const mentions = mentionRanges(raw, row.text);
    if (mentions.length) out.mentions = mentions;
    const album = albumOf(raw);
    if (album) out.album = album;
    const phoneCall = callOf(att);
    if (phoneCall) out.phoneCall = phoneCall;
    return out;
}

/**
 * What a gallery shows of a photo, video, file or link besides {@link messageExtras}, each only when the message has it.
 *
 * @param {object} row - a `messages` row
 * @returns {{fileName?: string, width?: number, height?: number, duration?: number, hasThumb?: true,
 *   link?: {url: string, title: string|null, description: string|null, thumbUrl: string|null}}} `duration` as Zalo sent
 *   it; `hasThumb`: the message names a small picture (zalo_view_media `size: "thumb"`)
 */
export function galleryExtras(row) {
    const att = (Array.isArray(recordOf(row).attachments) ? recordOf(row).attachments : [])[0];
    if (!att || row.type === "deleted") return {};
    if (row.type === "link") {
        if (!att.url) return {};
        return {
            link: {
                url: att.url,
                title: att.title ?? null,
                description: att.description ?? null,
                thumbUrl: att.thumbUrl ?? null,
            },
        };
    }
    const positive = (v) => (Number(v) > 0 ? Number(v) : null);
    const [width, height, duration] = [att.width, att.height, att.duration].map(positive);
    return {
        ...(att.fileName && { fileName: att.fileName }),
        ...(width && { width }),
        ...(height && { height }),
        ...(duration && { duration }),
        ...(att.thumbUrl && { hasThumb: true }),
    };
}

/**
 * Add the stored reactions to messages about to be shown (`reactions`: src/core/db.js getReactionTotals). A message
 * without any, or a removed one, gets no field.
 *
 * @template {{msgId?: unknown, type?: string}} T
 * @param {T[]} messages - changed in place
 * @returns {T[]} the same messages
 */
export function withReactions(messages) {
    let totals;
    try {
        totals = getReactionTotals(messages.map((m) => String(m.msgId ?? "")).filter(Boolean));
    } catch {
        return messages; // no database open in this process
    }
    for (const m of messages) {
        const t = m.type === "deleted" ? null : totals.get(String(m.msgId));
        if (t) m.reactions = t;
    }
    return messages;
}
