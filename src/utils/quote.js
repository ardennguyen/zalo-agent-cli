/**
 * Rebuild the quote payload `sendMessage({ msg, quote })` needs from a cached
 * message row.
 *
 * Quoting is the one send that cannot be driven from a msgId alone. The send
 * puts five fields on the wire — `qmsgOwner`, `qmsgId`, `qmsgCliId`,
 * `qmsgTs`, `qmsg` (and `qmsgAttach` for groups) — and two of them,
 * `cliMsgId` and the `property` blob, appear in no CLI output at all. They
 * live only in `messages.raw_data` in the local SQLite cache, which is why
 * `--quote` is a cache lookup rather than a pure argument transform.
 *
 * **Text**, **pictures**, **voice**, **video**, **files**, **stickers**, **links and
 * contact cards** and **locations** can be quoted, as Zalo does it: `qmsg` is a
 * text's words and empty for the others, `qmsgType` the kind, and `qmsgAttach` the
 * message's own content, in a 1-1 conversation as in a group. Calls, polls and
 * events are refused.
 *
 * The sync path stores a *placeholder* string ("[Hình ảnh]", "[Sticker]",
 * "[File] …") as the content of an attachment, so the kind is read from the
 * row's classified `type`, never from the shape of its content.
 */
import { jpegTwinUrl } from "./jpeg-twin.js";

/** The picture kinds that can be quoted, by the row's `type`, with the `msgType` each goes out as. */
const PICTURE_MSG_TYPE = { photo: "chat.photo", image: "chat.photo", gif: "chat.gif", doodle: "chat.doodle" };

/** The other kinds that are quoted with their content. */
const CONTENT_MSG_TYPE = {
    voice: "chat.voice",
    video: "chat.video.msg",
    file: "share.file",
    sticker: "chat.sticker",
    link: "chat.recommended",
    location: "chat.location.new",
};

/** A picture's url as a quote carries it: the JPEG copy of a JPEG XL one, any other as it is. */
const quotedUrl = (url) => jpegTwinUrl(url) ?? url;

/** A photo's `params` with its urls as a quote carries them; the text Zalo sent when none changes. */
function quotedParams(params) {
    const text = typeof params === "string" ? params : JSON.stringify(params);
    try {
        const p = JSON.parse(text);
        let changed = false;
        for (const key of ["href", "hd", "rawUrl", "thumb"]) {
            const url = quotedUrl(p?.[key]);
            if (url === p?.[key]) continue;
            p[key] = url;
            changed = true;
        }
        return changed ? JSON.stringify(p) : text;
    } catch {
        return text;
    }
}

/**
 * A picture message as Zalo puts it in a quote: the message's own content with its urls under the names a reader
 * looks for (`oriUrl` and `href` the best copy there is, `normalUrl` the ordinary one), and the bubble's properties. A
 * live row keeps that content; a sync-restored row keeps it as `attachments[0]`.
 *
 * @param {object} data - the row's parsed `raw_data`
 * @param {string} kind - the row's `type`
 * @returns {object|null} null when the row has no picture url
 */
function pictureAttach(data, kind) {
    const live = data.content && typeof data.content === "object" ? data.content : null;
    const kept = Array.isArray(data.attachments) ? data.attachments[0] : null;
    const normal = quotedUrl(live?.href || kept?.url);
    if (!normal) return null;
    const hd = quotedUrl(live?.hdUrl || kept?.hdUrl) || undefined;
    const best = hd ?? normal;
    const thumb = quotedUrl(live?.thumb || kept?.thumbUrl) || normal;
    const properties = data.property && typeof data.property === "object" ? data.property : null;
    return {
        title: live?.title ?? kept?.title ?? "",
        description: live?.description ?? kept?.description ?? "",
        childnumber: live?.childnumber ?? 0,
        action: live?.action ?? kept?.action ?? "",
        params: quotedParams(live?.params ?? kept?.params ?? ""),
        type: live?.type ?? "",
        // A doodle has the one picture; a photo and a GIF name each copy.
        ...(kind !== "doodle" && { thumbUrl: thumb, hdUrl: hd, normalUrl: normal }),
        oriUrl: best,
        href: best,
        thumb,
        ...(properties && { properties, msgBubbleLayoutType: properties.type }),
    };
}

/**
 * A voice, video, file, sticker, link, card or location as Zalo puts it in a quote: the message's own content, its
 * address and picture under `href` and `thumb`, and the bubble's properties.
 *
 * @param {object} data - the row's parsed `raw_data`
 * @param {string} kind - the row's `type`
 * @returns {object|null} null when the row keeps none of it
 */
function contentAttach(data, kind) {
    const live = data.content && typeof data.content === "object" ? data.content : null;
    const kept = Array.isArray(data.attachments) ? data.attachments[0] : null;
    if (!live && !kept) return null;
    let content = live;
    if (!content && kind === "sticker") {
        if (!kept.stickerId) return null;
        content = { id: kept.stickerId, catId: kept.catId, type: kept.stickerType };
    }
    if (!content) {
        const params = kept.params ?? "";
        content = {
            title: kept.title ?? "",
            description: kept.description ?? "",
            href: kept.url ?? "",
            thumb: kept.thumbUrl ?? "",
            childnumber: 0,
            action: kept.action ?? "",
            params: typeof params === "string" ? params : JSON.stringify(params),
            type: "",
        };
    }
    const href = content.href || content.oriUrl;
    const thumb = content.thumb || content.thumbUrl;
    const description = content.desc || content.description;
    const properties = data.property && typeof data.property === "object" ? data.property : null;
    return {
        ...content,
        ...(href && { href }),
        ...(thumb && { thumb }),
        ...(description && { description }),
        ...(properties && { properties, msgBubbleLayoutType: properties.type }),
    };
}

/**
 * `raw_data` as an object, whatever shape the writer used.
 *
 * The live path stores the message payload directly; some rows nest it under
 * `data`. An older writer stored the bare content string, so a parse that
 * yields a non-object is treated as "no metadata" rather than throwing.
 *
 * @param {string|null|undefined} rawData
 * @returns {object}
 */
function parseRaw(rawData) {
    try {
        const parsed = JSON.parse(rawData || "{}");
        if (!parsed || typeof parsed !== "object") return {};
        return parsed.data && typeof parsed.data === "object" ? parsed.data : parsed;
    } catch {
        return {};
    }
}

/** The kinds Zalo quotes a part of: a text, or the caption of a picture or a film, the words of a link or a card. */
const PART_TYPES = new Set(["chat.photo", "chat.video.msg", "chat.recommended", "chat.link"]);
/** The most of a message one reply quotes a part of, in UTF-8 bytes. */
const PART_MAX_BYTES = 3000;

/**
 * The part of the quoted words as Zalo sends it. A mention is quoted whole: one the part cuts is taken in.
 *
 * @param {{start: number, len: number}} part - UTF-16 offsets in the message's text
 * @param {string} text - the quoted message's own words
 * @param {{pos?: unknown, len?: unknown}[]} mentions
 * @returns {{part: {start: number, len: number}}|{error: string}}
 */
function quotedRange({ start, len }, text, mentions) {
    let from = start;
    let to = start + len;
    if (!(len > 0) || from < 0 || to > text.length)
        return { error: `the part is outside its text, which is ${text.length} characters long` };
    for (const m of mentions) {
        const at = Number(m?.pos);
        const end = at + Number(m?.len);
        if (!Number.isInteger(at) || !(end > at) || end > text.length) continue;
        if (at < to && end > from) {
            from = Math.min(from, at);
            to = Math.max(to, end);
        }
    }
    if (Buffer.byteLength(text.slice(from, to), "utf8") > PART_MAX_BYTES)
        return { error: `the part is longer than ${PART_MAX_BYTES} bytes` };
    return { part: { start: from, len: to - from } };
}

/**
 * Turn a cached `messages` row into the `quote` object the session expects.
 *
 * Returns `{ error }` rather than throwing so the caller can report a
 * reason the user can act on — "nothing has cached this message yet" is a
 * very different problem from "stickers can't be quoted".
 *
 * @param {object|null} row - a row from the `messages` table, or null when the
 *   msgId is not cached
 * @param {object} [opts]
 * @param {string} [opts.msgId] - the requested id, used in messages when `row` is null
 * @param {string} [opts.threadId] - when given, the quote must belong to this thread
 * @param {{start: number, len: number}|null} [opts.part] - quote only these words (UTF-16 offsets in its text)
 * @returns {{quote: object}|{error: string}}
 */
export function buildQuote(row, { msgId = row?.msgId, threadId = null, part = null } = {}) {
    const id = msgId === undefined || msgId === null ? "(unknown)" : String(msgId);

    if (!row) {
        return {
            error:
                `Message ${id} is not in the local cache, so its quote cannot be rebuilt. ` +
                `A running \`listen\`/\`mcp\` daemon is what caches messages as they arrive; ` +
                `\`msg history <threadId> -t <0|1>\` backfills older ones. Neither can seed a ` +
                `message just sent from this CLI — \`msg send\` does not write to the cache.`,
        };
    }

    // msgIds are account-wide, so a mistyped or pasted-from-elsewhere id finds
    // a real row in the wrong conversation. Zalo would render that quote
    // against a message the recipients cannot see.
    if (threadId && row.threadId && String(row.threadId) !== String(threadId)) {
        return {
            error: `Cannot quote message ${id}: it belongs to thread ${row.threadId}, not ${threadId}.`,
        };
    }

    const data = parseRaw(row.raw_data);

    // The classifier's own vocabulary ("text", "photo", "sticker", "file", …).
    // Rows old enough to predate it fall back to the content shape.
    const kind = row.type || (typeof data.content === "string" ? "text" : null);
    const pictureType = Object.hasOwn(PICTURE_MSG_TYPE, kind ?? "") ? PICTURE_MSG_TYPE[kind] : null;
    const contentType = Object.hasOwn(CONTENT_MSG_TYPE, kind ?? "") ? CONTENT_MSG_TYPE[kind] : null;
    const quotedType = pictureType ?? contentType;
    if (kind !== "text" && !quotedType) {
        return {
            error:
                `Cannot quote message ${id}: this kind of message cannot be quoted ` +
                `(${kind ? `a ${kind}` : "not text"}). Send a plain reply instead.`,
        };
    }

    const attach = pictureType ? pictureAttach(data, kind) : contentType ? contentAttach(data, kind) : null;
    if (quotedType && !attach) {
        return { error: `Cannot quote message ${id}: no ${pictureType ? "picture" : kind} was cached for it.` };
    }

    const content = quotedType ? "" : typeof data.content === "string" ? data.content : row.text;
    if (!quotedType && (typeof content !== "string" || content.length === 0)) {
        return { error: `Cannot quote message ${id}: no text was cached for it.` };
    }

    let range = null;
    if (part) {
        if (quotedType && !PART_TYPES.has(quotedType))
            return { error: `Cannot quote a part of message ${id}: a ${kind} is quoted whole.` };
        const words = quotedType ? String(attach.title ?? "") : content;
        range = quotedRange(part, words, Array.isArray(data.mentions) ? data.mentions : []);
        if (range.error) return { error: `Cannot quote a part of message ${id}: ${range.error}.` };
    }

    // Client-generated and only ever known to the sender — nothing can derive it.
    const cliMsgId = data.cliMsgId;
    if (cliMsgId === undefined || cliMsgId === null || cliMsgId === "") {
        return {
            error:
                `Cannot quote message ${id}: its cliMsgId was never cached. ` +
                `Re-fetch the thread with \`msg history <threadId> -t <0|1>\`.`,
        };
    }

    const uidFrom = row.senderId ?? data.uidFrom;
    if (!uidFrom) return { error: `Cannot quote message ${id}: its sender is unknown.` };

    const ts = row.timestamp ?? data.ts;
    if (!ts) return { error: `Cannot quote message ${id}: its timestamp is unknown.` };

    // transfer-sync-v2 restores rows with a NOISED sender id
    // ("VNOISED0000000000000000000000081") rather than the numeric uid the live
    // listener records. This is not a cosmetic attribution problem: Zalo puts
    // it on the wire as `qmsgOwner` and REJECTS the send with code 114.
    // Measured 2026-09-28 — the same quote with a real numeric uid substituted
    // in went through immediately.
    //
    // It is recoverable, so the caller should resolve rather than refuse: these
    // ids decode through the same /api/gid/decrypt the sync path already uses
    // for conversation ids (3/3 resolved, with display names). `buildQuote`
    // stays synchronous and pure, so it reports the need and
    // `resolveQuoteSender` below does the call.
    const opaqueSender = !/^-?\d+$/.test(String(uidFrom));

    return {
        opaqueSender,
        ...(opaqueSender && {
            warning:
                `Message ${id} was restored by sync and carries a noised sender id, which Zalo rejects ` +
                `(code 114). Resolving it; if that fails, run \`msg history <threadId> -t <0|1>\` to ` +
                `re-fetch the message with a real uid.`,
        }),
        quote: {
            content,
            // Normalized rather than echoed: the live path records "webchat"
            // and the sync path records the numeric 0 for the same text
            // message. The send maps both to client type 1, so say it once.
            msgType: quotedType ?? "webchat",
            ...(attach && { attach }),
            // Group quotes go out as `qmsgAttach: JSON.stringify(propertyExt)`.
            // undefined is tolerated (removeUndefinedKeys drops it) but the
            // quoted block renders with the sender's attribution when it's there.
            propertyExt: data.property ?? undefined,
            uidFrom: String(uidFrom),
            msgId: String(row.msgId ?? id),
            cliMsgId: String(cliMsgId),
            ts: String(ts),
            // The quoted message's own auto-delete time.
            ttl: Number(data.ttl) || 0,
            ...(range && { part: range.part }),
        },
    };
}

/**
 * Turn a quote's noised `uidFrom` into the real numeric uid.
 *
 * Only needed when `buildQuote` reported `opaqueSender`. A sync-restored row's
 * sender is a noised id and Zalo rejects it as `qmsgOwner` with code 114, so
 * without this a restored message simply cannot be quoted — which is half the
 * point of restoring it.
 *
 * The decode is the same `/api/gid/decrypt` (cmd 12054) the sync path already
 * uses for conversation ids; `resolveNonFriendDms` accepts message sender ids
 * unchanged. Imported lazily so the pure module keeps no network dependency and
 * stays cheap to test.
 *
 * Mutates and returns `quote` on success. On failure it leaves `quote`
 * untouched and returns an `error` describing what to do instead, rather than
 * sending something the server will reject.
 *
 * @param {object} quote - the `quote` from buildQuote()
 * @param {object} api - a logged-in session
 * @returns {Promise<{quote?: object, error?: string, resolved?: string}>}
 */
export async function resolveQuoteSender(quote, api) {
    const noised = String(quote?.uidFrom ?? "");
    if (!noised) return { error: "Cannot resolve a quote with no sender." };
    if (/^-?\d+$/.test(noised)) return { quote }; // already real; nothing to do

    let resolveNonFriendDms;
    try {
        ({ resolveNonFriendDms } = await import("../zalo/custom/gid.js"));
    } catch (e) {
        return { error: `Cannot resolve the quoted message's sender (${e.message}).` };
    }

    let hit;
    try {
        const map = await resolveNonFriendDms(api, [noised]);
        hit = map.get(noised);
    } catch (e) {
        return { error: `Resolving the quoted message's sender failed (${e.message}).` };
    }

    if (!hit?.id) {
        return {
            error:
                `Could not resolve the quoted message's sender. Zalo rejects a noised id with code 114, ` +
                `so run \`msg history <threadId> -t <0|1>\` to re-fetch that message with a real uid.`,
        };
    }

    quote.uidFrom = String(hit.id);
    return { quote, resolved: hit.name || String(hit.id) };
}
