/**
 * Classify and unpack messages coming out of the transfer-sync-v2 protobuf.
 *
 * The sync payload is NOT the same shape as a live listener event. `Message`
 * carries a numeric `msgType` and a **string** `content` (protobuf field 7),
 * with everything else — attachments, quote, mentions, TTL, bubble styling —
 * hanging off `meta` (field 8). Media is present only as CDN references:
 * `attach.href` / `attach.thumb` plus a JSON `attach.params` blob. No file
 * bytes ever travel in the sync stream.
 *
 * Because `content` is always a string, a `typeof content === "string"` test
 * can't tell text from a photo — the numeric `msgType` and the attachment
 * shape are the only real signals, which is what this module reads.
 *
 * msgType numbers were recovered empirically from decoded sync data. Zalo adds types over
 * time, so an unknown number degrades to `type_<n>` and — critically — still
 * keeps its full `meta`, rather than being silently flattened to text.
 */

import { preParse } from "../kernel/json-ids.js";

/** Numeric sync msgType -> stable CLI type name. */
export const SYNC_MSG_TYPES = {
    0: "text",
    // A doodle (hand drawing). Measured: the same doodle arrives live as
    // chat.doodle and from a sync as msgType 2 with a photo-CDN .jpg, which
    // unmapped was stored as type_2.
    2: "doodle",
    3: "photo", // MSG_PHOTO
    4: "photo", // MSG_PHOTO_2 (jxl-capable variant)
    // A voice note. Measured: attach href on f2-voice-aac-dl.zdn.vn (.aac),
    // params m4a/duration/waveformSamples. Unmapped, it was stored as type_6
    // with a non-media kind, so has_attachment stayed 0 and the audio was
    // silently never downloaded.
    6: "voice",
    10: "sticker",
    12: "link", // link/media preview, action "recommened.link"
    15: "card", // OA / system rich card, attach.type "l.a.*"
    18: "location", // shared location; attach params carry latitude/longitude
    19: "video", // MSG_VIDEO
    20: "group_event", // action "msginfo.actionlist"
    21: "card", // chat.ecard: a new friend, a birthday, a profile (action "show.profile")
    22: "file", // MSG_FILE
    23: "gif",
    24: "event", // zinstant template event (reminders, todos, ...)
    26: "poll_event",
    // Not yet seen in a restore: the numbers Zalo gives to messages known from the socket (25 chat.video.live.msg,
    // 28 chat.video.memo, 29 chat.sync.theme, 32 chat.livelocation, 53 chat.webcontent.v2), a third kind of photo and
    // the deletion by a group's admin. 44 (chat.msg.update) is no message: see liveEndOf.
    25: "live_video", // a live broadcast's card: not a video that can be downloaded
    28: "video", // a short round video
    29: "theme", // somebody changed the conversation's background
    31: "photo",
    32: "live_location", // attach params: see liveLocationOf in src/core/message-extras.js
    33: "deleted", // by an admin, for everyone
    36: "deleted", // undone/recalled; content empty, params.is_deleted
    53: "event",
};

/** The sync number and the live name of a push that is no message but changes one: see {@link liveEndOf}. */
const UPDATE_SYNC_TYPE = 44;
const UPDATE_LIVE_TYPE = "chat.msg.update";
/** What such a push says has ended, by its action. */
const LIVE_ENDS = Object.freeze({ "live.location.end": "live_location", "live.stream.end": "live_video" });
const LIVE_END_IDS = ["globalMsgId", "cliMsgId", "live_location_id"];

/**
 * Whether what came is an update of an earlier message, not a message: it is never stored or shown as one.
 *
 * @param {{msgType?: string|number}|null|undefined} data - a live message's data, or a decoded sync message
 * @returns {boolean}
 */
export const isUpdateMessage = (data) => data?.msgType === UPDATE_LIVE_TYPE || data?.msgType === UPDATE_SYNC_TYPE;

/**
 * Which live location or live video such an update ends, and the message that began it. Nothing else is known to come
 * this way.
 *
 * @param {object} data - a live message's data, or a decoded sync message
 * @returns {{type: "live_location"|"live_video", msgId: string|null, cliMsgId: string|null}|null}
 */
export function liveEndOf(data) {
    if (!isUpdateMessage(data)) return null;
    const act = typeof data.content === "object" && data.content ? data.content : data.meta?.attachsList?.[0];
    const type = Object.hasOwn(LIVE_ENDS, act?.action ?? "") ? LIVE_ENDS[act.action] : null;
    if (!type) return null;
    const params = typeof act.params === "string" ? parseJson(preParse(act.params, LIVE_END_IDS)) : act.params;
    const id = (v) => (v && String(v) !== "0" ? String(v) : null);
    const [msgId, cliMsgId] = [id(params?.globalMsgId), id(params?.cliMsgId)];
    return msgId || cliMsgId ? { type, msgId, cliMsgId } : null;
}

/** The card of a group call: Zalo sends it as a link, told by its action. */
const GROUP_CALL_ACTION = "recommened.groupcall";
/** A message's kind once its first part is known. */
const kindBy = (type, action) => (type === "link" && action === GROUP_CALL_ACTION ? "group_call" : type);

/**
 * CDN host families, used to classify media when `msgType` is unknown.
 * Zalo shards these numerically (photo-stal-10, photo-stal-35, ...), so the
 * patterns match the family rather than a specific host.
 */
const HOST_KINDS = [
    [/(^|\.)photo-stal-\d+\./i, "photo"],
    [/(^|\.)video-stal-\d+\./i, "video"],
    [/(^|\.)file-stal-\d+\./i, "file"],
    [/(^|\.)zalo-gif\./i, "gif"],
];

/** Types whose payload points at a downloadable binary. */
export const MEDIA_TYPES = new Set(["photo", "video", "file", "gif", "voice", "audio", "doodle"]);

/** Parse a JSON string field that Zalo sometimes leaves empty or malformed. */
function parseJson(value) {
    if (!value || typeof value !== "string") return null;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

/** Classify a single attachment by the URL it points at. */
function kindFromUrl(url) {
    if (!url) return null;
    let host;
    try {
        host = new URL(url).host;
    } catch {
        return null;
    }
    for (const [re, kind] of HOST_KINDS) if (re.test(host)) return kind;
    return null;
}

/** First non-empty value among the given params keys. */
function pick(params, ...keys) {
    if (!params) return undefined;
    for (const k of keys) {
        const v = params[k];
        if (v !== undefined && v !== null && v !== "" && v !== 0) return v;
    }
    return undefined;
}

/**
 * Unpack `meta.attachsList` into a flat, download-ready shape.
 *
 * Kind resolution is deliberately belt-and-braces: the message's own type
 * wins, but a recognised CDN host can still classify an attachment hanging
 * off a msgType this build has never seen.
 *
 * @param {object} msg - a decoded Sync2.Message.Message (jspb toObject form)
 * @param {string} [msgTypeName] - resolved type name, if already computed
 * @returns {Array<object>} one entry per attachment that carries something useful
 */
export function extractSyncAttachments(msg, msgTypeName) {
    const type = msgTypeName || SYNC_MSG_TYPES[msg?.msgType] || `type_${msg?.msgType}`;
    const out = [];
    for (const a of msg?.meta?.attachsList || []) {
        const params = parseJson(a.params) || {};
        const extInfo = parseJson(a.extInfo);
        const kind =
            (type === "live_video" ? type : kindFromUrl(a.href)) ||
            (MEDIA_TYPES.has(type) ? type : null) ||
            (a.catId ? "sticker" : null);

        // Fields the normalized shape below does not otherwise name. Carried
        // verbatim so nothing the phone sent is lost: a later build must be
        // able to read what this one does not understand, and `params` in
        // particular holds per-type detail (OCR status, content ids, video
        // codec settings) that no fixed field list would keep up with.
        const verbatim = {
            attachType: a.type || undefined,
            childNumber: a.childNumber || undefined,
            extInfo: extInfo || a.extInfo || undefined,
            params: Object.keys(params).length ? params : a.params || undefined,
            remains: parseJson(a.remains) || a.remains || undefined,
            zinstantData: a.zinstantData || undefined,
            zinstantMsg: a.zinstantMsg || undefined,
        };

        // A sticker is identified by catalogue + id, not a URL.
        if (kind === "sticker" || (type === "sticker" && a.catId)) {
            out.push({
                kind: "sticker",
                catId: a.catId ?? null,
                stickerId: a.id ?? null,
                stickerType: a.type ?? null,
                ...verbatim,
            });
            continue;
        }

        const url = a.href || undefined;
        const thumbUrl = a.thumb || undefined;
        if (!url && !thumbUrl) {
            // Pure action/system attachment (group events, zinstant templates).
            // Keep it only when it carries a payload worth reading back.
            if (a.action || a.title || Object.keys(params).length) {
                out.push({
                    kind: kind || "meta",
                    action: a.action || undefined,
                    title: a.title || undefined,
                    description: a.description || undefined,
                    catId: a.catId || undefined,
                    itemId: a.id || undefined,
                    ...verbatim,
                });
            }
            continue;
        }

        out.push({
            // Fall back to the message's own type, NOT a blanket "link": an OA
            // notification card and a profile card both carry an href, and
            // calling them links makes "show me the links in this thread"
            // return mostly notifications. Zalo is equally narrow — its
            // link list takes only action "recommened.link".
            kind: kind || type,
            url,
            thumbUrl,
            // Photos carry a separate full-resolution URL in params.hd.
            hdUrl: typeof params.hd === "string" && params.hd ? params.hd : undefined,
            title: a.title || undefined,
            description: a.description || undefined,
            action: a.action || undefined,
            fileName: type === "file" ? a.title || undefined : undefined,
            ext: params.fileExt || undefined,
            size: Number(pick(params, "fileSize", "video_file_size")) || undefined,
            checksum: params.checksum || undefined,
            width: Number(pick(params, "width", "video_width", "tWidth")) || undefined,
            height: Number(pick(params, "height", "video_height", "tHeight")) || undefined,
            duration: Number(pick(params, "duration")) || undefined,
            // Mobile-only renewal hints. Only the phone sends these; it
            // uses them to re-upload media whose CDN copy has aged out.
            urlToRenew: pick(params, "fileUrlToRenew", "video_url_to_renew") || undefined,
            thumbUrlToRenew: pick(params, "thumbUrlToRenew", "thumb_url_to_renew") || undefined,
            catId: a.catId || undefined,
            itemId: a.id || undefined,
            ...verbatim,
        });
    }
    return out;
}

// A template placeholder Zalo left for us to fill: `%1$s`, `%2$s`, …
// Two constants on purpose: `.test()` on a /g regex advances lastIndex and so
// answers differently on identical input depending on call order.
const POSITIONAL = /%\d+\$s/;
const POSITIONAL_ALL = /%(\d+)\$s/g;

/**
 * The values a system-event template interpolates, in `%1$s`, `%2$s` order.
 *
 * Group events carry them as a highlight list — one entry per placeholder, the
 * actor first. Poll events carry no list at all: the actor and the poll are
 * named fields, used in that order by every poll template Zalo sends.
 */
function systemEventArgs(source, params = source) {
    const highlights = source?.highLightsV2 ?? source?.highLights ?? params?.highLightsV2 ?? params?.highLights;
    if (Array.isArray(highlights) && highlights.length) {
        return highlights.map((h) => (typeof h?.dpn === "string" ? h.dpn : ""));
    }
    return [params?.dName, params?.question].filter((v) => typeof v === "string");
}

/** Substitute a template's positional placeholders, leaving any it cannot fill. */
function fillTemplate(template, args) {
    return template.replace(POSITIONAL_ALL, (placeholder, position) => {
        const value = args[Number(position) - 1];
        return typeof value === "string" && value !== "" ? value : placeholder;
    });
}

/**
 * Localised system-event sentence, preferring Vietnamese then English.
 *
 * Zalo sends the template in two places. The phone nests it under
 * `params.customMsg.msg`; the live socket puts it straight on `params.msg`, and
 * reading only the nested form meant every reminder, poll and membership event
 * captured live fell through to a bare `[poll_event]`.
 *
 * Either way the template is printf-positional — "%1$s khóa bình chọn: %2$s" —
 * so returning it unfilled would store the placeholders verbatim.
 */
function customMsgText(params) {
    // The template and the values it interpolates travel together: the phone
    // nests BOTH under `customMsg`, the live socket puts both at the top of
    // `params`. Taking the template from one and the highlights from the other
    // is what left nine cached rows reading "%1$s tạo nhắc hẹn mới %2$s – %3$s".
    const source = params?.customMsg?.msg ? params.customMsg : params;
    const msg = source?.msg;
    if (!msg) return null;
    const template = typeof msg === "string" ? msg : msg.vi || msg.en || Object.values(msg)[0];
    if (typeof template !== "string" || !template) return null;
    return fillTemplate(template, systemEventArgs(source, params));
}

/** The kinds that may carry, in the place of a caption, where the file lay on the phone that sent it. */
export const DEVICE_PATH_TYPES = Object.freeze(["photo", "video", "gif", "voice", "file"]);
/** Where a phone keeps its owner's files: its storage and its card. People name folders there, so they have spaces. */
const SHARED_ROOT = /^\/(?:storage\/emulated\/\d+|storage\/[0-9a-f]{4}-[0-9a-f]{4}|sdcard)\//i;
/** Where a phone keeps what belongs to an app: no spaces there. */
const APP_ROOT = /^\/(?:data\/user\/\d+|data\/data|(?:private\/)?var\/mobile)\/\S+$/;
const PICTURES = ["jpg", "jpeg", "png", "webp", "heic", "heif", "avif", "jxl", "gif", "bmp", "tif", "tiff", "dng"];
const VIDEOS = ["mp4", "m4v", "mov", "3gp", "3gpp", "mkv", "webm", "avi"];
/** The endings a file of each kind has; a `file` has its own. */
const ENDINGS = {
    photo: new Set(PICTURES),
    gif: new Set([...PICTURES, ...VIDEOS]),
    video: new Set(VIDEOS),
    voice: new Set(["aac", "m4a", "amr", "mp3", "ogg", "opus", "wav", "caf", "3gp"]),
};
const endingOf = (name) => /\.([a-z0-9]{1,8})$/i.exec(String(name ?? ""))?.[1].toLowerCase() ?? null;
/**
 * What no path has and a sentence does: an ending or a mark in the middle with words behind it, or words at the end. A
 * name of three words or more is one only when all but one behind the first are numbers ("IMG 0001.jpg"): "DCIM contains
 * a.jpg" may be somebody's words, and a path shown is better than words lost.
 */
const reads = (path) => {
    if (/\.[a-z0-9]{2,5}\s|[,;:!?]\s|\s\/|\/\s|\/\/|[\t\r\n]/i.test(path)) return true;
    const [, ...more] = path
        .slice(path.lastIndexOf("/") + 1)
        .replace(/\.[^.]*$/, "")
        .split(" ");
    return more.length > 2 || more.filter((word) => /\p{L}/u.test(word)).length > 1;
};

/**
 * A file's name as people see it: a phone may give where the file lay on it in place of the name.
 *
 * @param {unknown} name
 * @returns {string|null}
 */
export function shownFileName(name) {
    if (typeof name !== "string" || !name) return null;
    const path = name.trim().replace(/^file:\/\//i, "");
    if (!SHARED_ROOT.test(path) && !APP_ROOT.test(path)) return name;
    return path.slice(path.lastIndexOf("/") + 1) || name;
}

/**
 * Whether the stored text of a file is its own name with the phone's folders in front.
 *
 * @param {string} type
 * @param {unknown} text - also with the kind in front
 * @param {{fileName?: string}|null} [attachment]
 * @returns {boolean}
 */
export function isPathName(type, text, attachment = null) {
    const name = attachment?.fileName;
    return type === "file" && shownFileName(name) !== (name ?? null) && (text === name || text === `[file] ${name}`);
}

/**
 * Whether the words of a message are nothing but a file's path on a phone. Zalo never shows one. What may be somebody's
 * own words is none: a path of a server or a computer, one with words beside it, one whose ending is not of the kind.
 *
 * @param {string} type
 * @param {unknown} text - also with the kind in front, as a file's title is stored ("[photo] /storage/…")
 * @param {{fileName?: string, ext?: string}|null} [attachment] - a `file`'s own, whose ending the path must have: a file
 *   can be of any kind, so without it nothing is said
 * @returns {boolean}
 */
export function isDevicePath(type, text, attachment = null) {
    if (!DEVICE_PATH_TYPES.includes(type) || typeof text !== "string") return false;
    const said = text.trim();
    const mark = `[${type}] `;
    const path = (said.startsWith(mark) ? said.slice(mark.length).trim() : said).replace(/^file:\/\//i, "");
    if (!(SHARED_ROOT.test(path) || APP_ROOT.test(path)) || reads(path)) return false;
    const ending = endingOf(path);
    if (!ending) return false;
    if (type !== "file") return ENDINGS[type].has(ending);
    // A name that is itself a path proves nothing.
    const name = String(attachment?.fileName ?? "");
    const own = (name.includes("/") ? null : endingOf(name)) ?? (attachment?.ext && endingOf(`.${attachment.ext}`));
    return ending === own;
}

/**
 * Best-effort human-readable text for a synced message.
 *
 * For media the caption lives in `content` and is frequently empty, so the
 * fallback is a type marker plus whatever identifying detail the attachment
 * carries (a filename, a link title). That keeps `text` searchable instead of
 * leaving a blank row, which is what the previous implementation produced for
 * roughly one row in seven.
 *
 * @param {object} msg - decoded sync message
 * @param {string} type - resolved type name
 * @param {Array<object>} attachments - from extractSyncAttachments()
 * @returns {string}
 */
export function extractSyncText(msg, type, attachments = []) {
    const said = typeof msg?.content === "string" ? msg.content.trim() : "";
    const first = attachments[0] || {};
    const content = isDevicePath(type, said, first) || isPathName(type, said, first) ? "" : said;
    const a = isDevicePath(type, first.title, first) ? { ...first, title: undefined } : first;
    const params = parseJson(msg?.meta?.attachsList?.[0]?.params) || {};

    // A styled message (`action: "rtf"`) is ordinary text whose body Zalo moves
    // into the attachment title so the style ranges have something to index.
    // Returning `content` alone stored the literal string "[text]" for it.
    if (type === "text") return content || a.title || "";
    // The message names the new background only by an id: who changed it is its sender.
    if (type === "theme") return "Đã đổi hình nền";
    if (type === "group_call") return "Cuộc gọi nhóm";
    if (content && type !== "deleted") {
        // A real caption / body — keep it verbatim.
        if (type !== "event" && type !== "group_event" && type !== "poll_event") return content;
    }

    switch (type) {
        case "deleted":
            return "[deleted]";
        case "sticker":
            return a.catId ? `[sticker ${a.catId}/${a.stickerId}]` : "[sticker]";
        case "live_location":
            return "[live location]";
        case "live_video":
            return a.title ? `[live video] ${a.title}` : "[live video]";
        case "file":
            return a.fileName ? `[file] ${shownFileName(a.fileName)}` : "[file]";
        case "photo":
        case "video":
        case "gif":
            return a.title ? `[${type}] ${a.title}` : `[${type}]`;
        case "link":
        case "card": {
            // A link sent with words carries them and the URL as its title, and the URL again as its description
            // and its url: each part already said is left out, so the URL is written once.
            const parts = [];
            for (const p of [a.title, a.description, a.url]) {
                const v = p === undefined || p === null ? "" : String(p).trim();
                if (v && !parts.some((x) => x.includes(v))) parts.push(v);
            }
            return parts.join(" — ") || `[${type}]`;
        }
        case "event":
        case "group_event":
        case "poll_event": {
            // Zalo also ships the sentence pre-rendered in the attachment title
            // for some events. Prefer our own fill, but when the payload did not
            // carry every value the template asks for, that title is the better
            // reading than a sentence with "%2$s" left in it.
            const rendered = customMsgText(params);
            if (rendered && !POSITIONAL.test(rendered)) return rendered;
            // A half-filled template reads as a bug to anyone scrolling history,
            // so it is never stored: Zalo's pre-rendered title, the body, or an
            // honest type marker all beat leaking "%2$s" into the text column.
            return a.title || content || `[${type}]`;
        }
        default:
            return content || (a.title ? `[${type}] ${a.title}` : `[${type}]`);
    }
}

/**
 * Turn one decoded sync message into the row this CLI stores.
 *
 * `raw_data` keeps the whole payload — including `cliMsgId`, which makes a
 * synced row usable as a reply/forward anchor the way a listener-captured row
 * already is.
 *
 * @param {object} msg - decoded Sync2.Message.Message (jspb toObject form)
 * @returns {{type: string, text: string, hasAttachment: boolean, attachments: Array<object>, raw: object}}
 */
export function classifySyncMessage(msg) {
    const type = kindBy(SYNC_MSG_TYPES[msg?.msgType] ?? `type_${msg?.msgType}`, msg?.meta?.attachsList?.[0]?.action);
    const attachments = extractSyncAttachments(msg, type);
    const text = extractSyncText(msg, type, attachments);
    const meta = msg?.meta || {};
    // "Has an attachment" means "has a file worth fetching". A link-preview
    // card carries a URL too, but it points at a web page, so counting it
    // would make the pending-media figure disagree with what can actually be
    // downloaded — and `has_attachment` is exactly what the downloader reads.
    const downloadable = attachments.filter((a) => (a.url || a.thumbUrl) && MEDIA_TYPES.has(a.kind));

    return {
        type,
        text,
        hasAttachment: downloadable.length > 0,
        attachments,
        raw: {
            src: "sync-v2",
            msgType: msg?.msgType,
            msgStatus: msg?.msgStatus,
            cliMsgId: msg?.clientId === undefined || msg?.clientId === null ? undefined : String(msg.clientId),
            content: typeof msg?.content === "string" && msg.content ? msg.content : undefined,
            attachments: attachments.length ? attachments : undefined,
            // Everything else the payload carried, kept verbatim so a later
            // build can read fields this one doesn't understand yet.
            quote: meta.quote || undefined,
            mentions: meta.mentionsList?.length ? meta.mentionsList : undefined,
            reference: meta.reference || undefined,
            property: meta.property || undefined,
            ttl: meta.ttl ? Number(meta.ttl) : undefined,
        },
    };
}

/**
 * Live-event msgType -> the SAME vocabulary the sync path uses.
 *
 * The listener and the mobile sync describe identical things in different
 * words: a photo arrives as `chat.photo` live and as numeric msgType 3 from the
 * phone. Stored verbatim, `WHERE type = 'photo'` silently misses every
 * listener-captured row and `WHERE type = 'chat.photo'` misses every synced
 * one. One vocabulary, one set of queries.
 */
export const LIVE_MSG_TYPES = {
    webchat: "text",
    "chat.photo": "photo",
    "chat.video.msg": "video",
    "share.file": "file",
    "chat.gif": "gif",
    "chat.sticker": "sticker",
    "chat.voice": "voice",
    "chat.doodle": "doodle",
    "chat.link": "link",
    "chat.recommended": "link",
    "chat.zalo.me": "link",
    "chat.location.new": "location",
    "chat.livelocation": "live_location",
    "chat.sync.theme": "theme",
    "chat.todo": "event",
    // Zalo's "zinstant" rich content -- a bank card is one. Measured: the same
    // action zinstant.bankcard arrives as chat.webcontent live and as msgType 24
    // from a sync, so unmapped it was stored under the raw spelling live.
    "chat.webcontent": "event",
    "group.poll": "poll_event",
    "chat.undo": "deleted",
    "chat.delete": "deleted",
    "chat.ecard": "card",
    // Newer or rarer forms, after the names a receipt is written with (src/zalo/receipts.js takes the first).
    "chat.list.action": "card",
    "chat.webcontent.v2": "event",
    "chat.video.memo": "video",
    "chat.video.live.msg": "live_video",
};

/** Read `params` from a live payload, which may be an object or a JSON string. */
function liveParams(content) {
    const p = content?.params;
    if (!p) return {};
    if (typeof p === "object") return p;
    try {
        return JSON.parse(p);
    } catch {
        return {};
    }
}

/**
 * Classify a live listener message into the same shape as a synced one.
 *
 * The payload differs from the protobuf: here `content` really is an object for
 * media, URLs are named `href`/`oriUrl`/`normalUrl`/`hdUrl`, and there is no
 * `meta` wrapper. What comes out is deliberately identical to
 * {@link classifySyncMessage} so both paths write interchangeable rows and one
 * downloader serves both.
 *
 * @param {{msgType?: string, content?: object|string, msgId?: string|number, cliMsgId?: string|number}} data
 *   the listener's `msg.data` object
 * @returns {{type: string, text: string, hasAttachment: boolean, attachments: Array<object>, raw: object}}
 */
export function classifyLiveMessage(data) {
    const rawType = data?.msgType || "";
    const content = data?.content;
    let type = LIVE_MSG_TYPES[rawType] || (typeof content === "string" ? "text" : rawType || "attachment");
    // `webchat` carries two different things: a real text message, whose content
    // is a string, and a group system event (a member added, a reminder
    // deleted), whose content is an object with this action. The phone reports
    // the latter as msgType 20 -> group_event, so classifying on msgType alone
    // filed the same event as `text` live and as `group_event` from a sync —
    // and the text path, seeing no string body, stored the literal "[text]".
    if (type === "text" && content && typeof content === "object" && content.action === "msginfo.actionlist") {
        type = "group_event";
    }
    if (content && typeof content === "object") type = kindBy(type, content.action);
    const attachments = [];

    if (content && typeof content === "object") {
        const params = liveParams(content);
        const url = content.href || content.oriUrl || content.normalUrl || undefined;
        const thumbUrl = content.thumb || content.thumbUrl || undefined;
        const kind = (type === "live_video" ? null : kindFromUrl(url)) || type;
        // A sticker is identified by catalogue + id, not a URL, so the generic
        // test below never fired for one: the same sticker produced one
        // attachment from a sync and zero from the listener, and its text read
        // "[sticker]" instead of "[sticker <cat>/<id>]". Mirrors the sync
        // branch in extractSyncAttachments.
        if (type === "sticker") {
            attachments.push({
                kind: "sticker",
                catId: content.catId ?? content.cat_id ?? null,
                stickerId: content.id ?? content.stickerId ?? null,
                stickerType: content.type ?? null,
                params: Object.keys(params).length ? params : undefined,
            });
        } else if (url || thumbUrl || content.title || Object.keys(params).length) {
            attachments.push({
                kind,
                url,
                thumbUrl,
                hdUrl: content.hdUrl || (typeof params.hd === "string" ? params.hd : undefined),
                title: content.title || undefined,
                description: content.description || undefined,
                action: content.action || undefined,
                fileName: type === "file" ? content.title || undefined : undefined,
                ext: params.fileExt || content.fileExt || undefined,
                size: Number(pick(params, "fileSize", "video_file_size")) || Number(content.fileSize) || undefined,
                checksum: params.checksum || content.checksum || undefined,
                width: Number(pick(params, "width", "video_width", "tWidth")) || undefined,
                height: Number(pick(params, "height", "video_height", "tHeight")) || undefined,
                duration: Number(pick(params, "duration")) || undefined,
                params: Object.keys(params).length ? params : undefined,
            });
        }
    }

    const downloadable = attachments.filter((a) => (a.url || a.thumbUrl) && MEDIA_TYPES.has(a.kind));
    // Hand extractSyncText the SAME shape the sync path gives it. It reads the
    // first attachment's params to build an event/poll sentence, so passing a
    // synthetic empty meta made every system event read as a bare "[event]"
    // when captured live and as its real text when restored from the phone.
    const liveMeta =
        attachments.length && attachments[0].params
            ? { attachsList: [{ params: JSON.stringify(attachments[0].params) }] }
            : {};
    const text =
        typeof content === "string" && !isDevicePath(type, content)
            ? content.trim()
            : extractSyncText({ content: "", meta: liveMeta }, type, attachments) || `[${type}]`;

    return {
        type,
        text,
        hasAttachment: downloadable.length > 0,
        attachments,
        raw: {
            src: "listen",
            msgType: rawType || undefined,
            cliMsgId: data?.cliMsgId === undefined || data?.cliMsgId === null ? undefined : String(data.cliMsgId),
            content: typeof content === "string" ? content || undefined : content,
            attachments: attachments.length ? attachments : undefined,
            // The sync path records these; the live path dropped them, so the
            // same message was richer or poorer depending on how it was
            // captured. The listener supplies all of them on a live event.
            quote: data?.quote || undefined,
            mentions: data?.mentions?.length ? data.mentions : undefined,
            ttl: data?.ttl ? Number(data.ttl) : undefined,
            property: data?.propertyExt || undefined,
            // What a forward or a story reply points back at: `{type, data}`, as the phone's copy keeps it.
            reference: data?.reference || undefined,
            // 1 important, 2 urgent. Only a live message says so: the phone's copy has no field for it.
            urgency: Number(data?.specialMsgType) || undefined,
            // 0: Zalo does not count this message as unread. Kept only then.
            countUnread: isZero(data?.paramsExt?.countUnread) ? 0 : undefined,
            // Where Zalo lists an Official Account whose message this is (src/core/conversation-list.js `officialPlace`).
            topOut: frameNumber(data?.topOut),
            // A seen or delivered receipt names its message by these three, and
            // they exist nowhere but on the socket frame: a receipt echoes them
            // back verbatim (e.g. `"st":3,"at":9,"cmd":501`), and `at`
            // differs per message, so they cannot be rebuilt later -- only kept.
            // 0 is a real value (card receipts carry "at":0), so only an absent
            // field is left out. See src/core/receipts.js.
            st: frameNumber(data?.st),
            at: frameNumber(data?.at),
            cmd: frameNumber(data?.cmd),
        },
    };
}

/** The kinds rows were stored under before the tables above knew them, or knew a better one. */
export const OUTDATED_TYPES = Object.freeze([
    ...["type_25", "type_28", "type_31", "type_33", "type_44", "type_53", "profile_card"],
    ...["chat.list.action", "chat.webcontent.v2", "chat.video.memo", "chat.video.live.msg", UPDATE_LIVE_TYPE],
]);

/**
 * A stored row of an {@link OUTDATED_TYPES} kind as it would be stored today, from its own record.
 *
 * @param {string} type - the kind it is stored under
 * @param {object|null} raw - its record; null when it cannot be read
 * @param {string} text - its text
 * @returns {{type: string, text: string, hasAttachment: boolean, raw: object|null}}
 */
export function classifyStored(type, raw, text) {
    const number = /^type_(\d+)$/.exec(type)?.[1];
    const now = type === "profile_card" ? "card" : ((number ? SYNC_MSG_TYPES[number] : LIVE_MSG_TYPES[type]) ?? type);
    if (!raw) return { type: now, text: now === "deleted" ? "[deleted]" : text, hasAttachment: false, raw };
    if (raw.src !== "sync-v2" && raw.content && typeof raw.content === "object") {
        const live = classifyLiveMessage({ msgType: raw.msgType ?? type, content: raw.content });
        const attachments = live.attachments.length ? live.attachments : raw.attachments;
        return { type: now, text: live.text, hasAttachment: live.hasAttachment, raw: { ...raw, attachments } };
    }
    const old = Array.isArray(raw.attachments) ? raw.attachments : [];
    const media = MEDIA_TYPES.has(now);
    const attachments = old.map((a) =>
        a?.kind === type || now === "live_video" || (media && a?.kind === "meta") ? { ...a, kind: now } : a,
    );
    const first = attachments[0]?.params;
    const params = typeof first === "string" ? first : JSON.stringify(first ?? {});
    return {
        type: now,
        text: extractSyncText({ content: raw.content, meta: { attachsList: [{ params }] } }, now, attachments),
        hasAttachment: attachments.some((a) => (a?.url || a?.thumbUrl) && MEDIA_TYPES.has(a.kind)),
        raw: old.length ? { ...raw, attachments } : raw,
    };
}

/** True for a given 0, as a number or as text. */
const isZero = (v) => v !== undefined && v !== null && v !== "" && Number(v) === 0;

/**
 * A numeric socket-frame field, or undefined when the frame did not carry one.
 *
 * @param {unknown} v
 * @returns {number|undefined}
 */
function frameNumber(v) {
    if (v === undefined || v === null || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
}
