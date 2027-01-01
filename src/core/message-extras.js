/**
 * What a message holds besides its text, for a reader that shows a conversation: `zalo_get_history`,
 * `msg history --json` and the live messages carry the same fields, each only when the message has it. What only a
 * screen draws (addresses, sizes, the parts of a card) comes with `details`.
 *
 * Everything is read from the row's own record (`raw_data`, src/zalo/transfer-sync/message-types.js), which keeps a live
 * and a restored message in one shape: `attachments`, the first one's `params` as Zalo sent them.
 */
import { albumOf } from "./album.js";
import { forwardedReference, parseRawData } from "./cached-message.js";
import { getMessageForAction, getReactionTotals, getReminderById } from "./db.js";
import { wantId } from "./opaque-ids.js";
import { mediaPlainSize } from "./keystore/media-seal.js";
import { isLineStyle } from "../zalo/format/ranges.js";
import { zaloToMarkdown } from "../zalo/format/to-markdown.js";
import { URGENCY_LEVELS } from "../zalo/format/urgency.js";
import { NO_BORDER_LAYOUT } from "../zalo/custom/pin.js";
import { motionField } from "./sticker-motion.js";
import { starredAt } from "./stars.js";
import { jpegTwinUrl } from "../utils/jpeg-twin.js";
import { preParse } from "../zalo/kernel/json-ids.js";
import { shownFileName } from "../zalo/transfer-sync/message-types.js";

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
    // A message restored from the phone keeps its text as the record's `content`, and the styles beside it.
    const title = content?.title ?? att?.title ?? raw.content;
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
 * range outside the text is left out. `userId` is null while it is not known whom the record names (the phone's own id
 * of a person, ./opaque-ids.js): the tag is there, the person is not. `byName`: the one member of the group who has the
 * name the tag shows, for Zalo did not say whom it means.
 *
 * @param {object} raw - the row's record
 * @param {string} text - the text the reader gets
 * @returns {Array<{start: number, len: number, userId: string|null, byName?: true}>}
 */
export function mentionRanges(raw, text) {
    if (!Array.isArray(raw?.mentions) || typeof text !== "string" || !text) return [];
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    const sent = typeof raw.content === "string" ? raw.content : (raw.content?.title ?? att?.title);
    const from = typeof sent === "string" && sent ? textStart(sent, text) : 0;
    if (from === null) return [];
    const userOf = (uid) => {
        if (/^(-1|\d+)$/.test(String(uid ?? ""))) return String(uid);
        wantId(uid);
        return null;
    };
    return raw.mentions
        .map((m) => ({
            start: Number(m?.pos) - from,
            len: Number(m?.len),
            userId: userOf(m?.uid),
            ...(m?.byName === true && { byName: true }),
        }))
        .filter((m) => Number.isInteger(m.start) && Number.isInteger(m.len))
        .filter((m) => m.start >= 0 && m.len > 0 && m.start + m.len <= text.length);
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
 * @returns {{missed: boolean, reason: string|null, video: boolean, duration: number|null, sim?: true}|null} `sim`: made
 *   over the phone's own line, not over Zalo; null when the message is not such a call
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
        ...(Number(params.isCallNative) === 1 && { sim: true }),
    };
}

/**
 * What the line of a group call says: whether it was a video call, and how long it lasted. Zalo's line tells neither
 * when the call began nor when it ended, so both are null, and never that a call is still on.
 */
function groupCallOf(att) {
    const params = objectOf(att?.params);
    const kind = params.calltype ?? null;
    return {
        video: kind === null ? null : Number(kind) === 1,
        startedAt: null,
        endedAt: null,
        duration: positive(params.duration ?? att?.duration),
    };
}

/** What the buttons of a reminder's line open: the reminder itself. */
const REMINDER_OPENERS = new Set(["action.open.grouptopic.detail", "action.open.calendar.event"]);

/** What a reminder's line says happened, by the `mode` of its button. */
const REMINDER_ACTS = Object.freeze({
    1: "created",
    2: "shared",
    3: "due",
    4: "updated",
    5: "updated",
    6: "removed",
    7: "accepted",
    8: "declined",
    9: "no_response",
});

/** The ids a button's data names; some have more digits than a number keeps, and Zalo writes them as numbers. */
const BUTTON_IDS = Object.freeze(["topicId", "reminderId", "id", "eventId", "pollId", "creatorId", "creatorUid"]);

/**
 * A system line's parts, wherever the message keeps them: the sentence's own record and its buttons.
 *
 * @param {object} raw - the row's record
 * @returns {{params: object, line: object, buttons: object[]}}
 */
function systemLine(raw) {
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    const params = objectOf(raw.content?.params ?? att?.params);
    const line = params.customMsg && typeof params.customMsg === "object" ? params.customMsg : params;
    const buttons = [line.action, line.actions, params.action, params.actions].find(Array.isArray) ?? [];
    return { params, line, buttons };
}

const buttonData = (button) => objectOf(preParse(button?.actionData, BUTTON_IDS));

/** What the button of a poll's line opens. */
const POLL_OPENER = "action.groupchat.open.polldetail";

/** What a poll's line says happened, by the message's own action. */
const POLL_ACTS = new Map([
    ["create", "created"],
    ["vote", "voted"],
    ["update", "changed"],
    ["close", "locked"],
    ["share", "shared"],
]);

/**
 * The poll a line is about: one made, voted in, changed, locked or shared, or (`act` null) pinned or unpinned.
 *
 * @param {object} row - a `messages` row
 * @param {object} raw - its record
 * @returns {{pollId: string, act: string|null}|null}
 */
function pollOf(row, raw) {
    const { params, buttons } = systemLine(raw);
    const button = buttons.find((b) => b?.actionType === POLL_OPENER);
    const news = row.type === "poll_event";
    const pollId = (news ? idOf(params.pollId) : null) ?? idOf(buttonData(button).pollId);
    if (!pollId) return null;
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    return { pollId, act: (news && POLL_ACTS.get(raw.content?.action ?? att?.action)) || null };
}

/** What the button of a board item's line opens; the item's type is beside its id. */
const TOPIC_OPENER = "action.open.grouptopic.detail";
/** Zalo's type of a written board item: a note, and at times a reminder. */
const WRITTEN_TOPIC = 0;
/** Zalo's sentence for a new note. The names in a sentence are kept apart from it, so nobody's words are read here. */
const NOTE_CREATED = "%1$s created a note %2$s.";

/** A button's board item type: null where it names none, or says by `mode` that it is a reminder's. */
const topicTypeOf = (data) =>
    data.mode === undefined && data.topicType !== undefined && data.topicType !== null ? Number(data.topicType) : null;

/**
 * The note a line is about. The button gives its id; the sentence Zalo wrote says that the item is a note. `act` is null
 * for a line that says something else of it (unpinned). The title is as the line shows it: Zalo cuts a long one.
 *
 * @param {object} raw - the row's record
 * @returns {{noteId: string, act: string|null, title: string|null}|null}
 */
function noteOf(raw) {
    const { line, buttons } = systemLine(raw);
    const data = buttonData(buttons.find((b) => b?.actionType === TOPIC_OPENER));
    const noteId = idOf(data.topicId);
    const sentence = line.msg?.en;
    if (!noteId || topicTypeOf(data) !== WRITTEN_TOPIC) return null;
    if (typeof sentence !== "string" || !/\bnote\b/.test(sentence)) return null;
    // Of the names put into the sentence, a person's has type 0; a time has type 1 as the title does, with a `ts`.
    const names = Array.isArray(line.highLightsV2) ? line.highLightsV2 : [];
    const title = names.find((h) => Number(h?.type) === 1 && !(Number(h.ts) > 0));
    return { noteId, act: sentence === NOTE_CREATED ? "created" : null, title: textOf(title?.dpn) };
}

/** One reminder's row of the local board, or null. */
function cachedReminder(id) {
    try {
        return getReminderById(id);
    } catch {
        return null; // no database open in this process
    }
}

/**
 * The reminder a message is about: Zalo writes a line for one made, changed, due or answered, whose button opens it.
 * What the line does not say comes from the cached board (`sync-boards`), else is null.
 *
 * @param {object} raw - the row's record
 * @param {(id: string) => object|null} [read] - the cached reminder
 * @returns {{reminderId: string, act: string|null, title: string|null, startTime: number|null, repeat: number|null,
 *   emoji: string|null, creatorId: string|null}|null}
 */
export function reminderOf(raw, read = cachedReminder) {
    const { line, buttons } = systemLine(raw);
    const data = buttonData(buttons.find((b) => REMINDER_OPENERS.has(b?.actionType)));
    // The same button opens a note, a link and a pinned message: their type says so.
    if ([1, 2, 3].includes(topicTypeOf(data)) || noteOf(raw)) return null;
    const id = [data.topicId, data.reminderId, data.id, data.eventId].map(idOf).find(Boolean);
    if (!id) return null;
    const known = read(id);
    const at = [line.highLightsV2, line.highLights].flat().find((h) => Number(h?.ts) > 0);
    const time = positive(data.startTime) ?? positive(known?.startTime) ?? positive(at?.ts);
    return {
        reminderId: id,
        act: REMINDER_ACTS[data.mode] ?? null,
        title: textOf(data.title) ?? textOf(known?.title),
        startTime: time,
        repeat: data.repeat !== undefined ? Number(data.repeat) || 0 : (known?.repeatMode ?? null),
        emoji: textOf(data.emoji) ?? textOf(known?.emoji),
        creatorId: idOf(data.creatorId ?? data.creatorUid) ?? idOf(known?.creatorId),
    };
}

/** The name of an urgency level, as `zalo_send_message` takes it. */
const urgencyName = (level) => Object.keys(URGENCY_LEVELS).find((k) => URGENCY_LEVELS[k] === Number(level));

/** The kinds drawn as a picture, a moving one included. */
const VISUAL_KINDS = new Set(["photo", "gif", "doodle", "video"]);
/** A shared contact's card: a person's, and an official account's. */
const CONTACT_ACTIONS = new Set(["recommened.user", "recommened.vip"]);
/** A bank account's card. */
const BANK_CARD_ACTION = "zinstant.bankcard";

/** An http address as Zalo sent it; null for anything else. */
const webUrl = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) ? v : null);
/** An http address, the JPEG copy of a JPEG XL picture instead of it; null for anything else. */
const shownUrl = (v) => (webUrl(v) ? (jpegTwinUrl(v) ?? v) : null);
const textOf = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const positive = (v) => (Number(v) > 0 ? Number(v) : null);

/** A picture's or video's addresses, size on screen and length, so that a reader can lay it out before loading it. */
function mediaOf(kind, att, params) {
    const rotation = positive(params.rotation ?? params.video_rotation);
    return {
        url: shownUrl(att.hdUrl) ?? shownUrl(att.url),
        thumb: shownUrl(att.thumbUrl),
        width: positive(att.width),
        height: positive(att.height),
        ...(rotation && { rotation }),
        ...(kind === "video" && { duration: positive(att.duration ?? params.duration) }),
    };
}

/** Zalo keeps a sent file this long, and one larger than the size below only this long. */
const FILE_KEPT_MS = 14 * 24 * 60 * 60_000;
const BIG_FILE_KEPT_MS = 7 * 24 * 60 * 60_000;
const BIG_FILE_BYTES = 100 * 1024 * 1024;

/** Until when (epoch ms) Zalo keeps a file sent then; null without a time. In My Documents its cloud may keep it longer. */
function keptUntil(sentAt, size) {
    const at = positive(sentAt);
    return at && at + (Number(size) > BIG_FILE_BYTES ? BIG_FILE_KEPT_MS : FILE_KEPT_MS);
}

/**
 * A file's name with its extension, as Zalo shows it, the address Zalo sent with it (not fetched or renewed here, and never
 * another copy of the file), and until when Zalo keeps it. `folder`: it was sent as a folder, zipped.
 */
function fileOf(att, params, sentAt) {
    const ext = textOf(att.ext ?? params.fileExt)?.toLowerCase() ?? null;
    const title = shownFileName(textOf(att.fileName ?? att.title));
    const name = title && ext && !title.toLowerCase().endsWith(`.${ext}`) ? `${title}.${ext}` : title;
    const until = keptUntil(sentAt, att.size ?? params.fileSize);
    return { name, ext, url: webUrl(att.url), keptUntil: until, ...(Number(params.fType) === 2 && { folder: true }) };
}

/** Who a contact card is about; `qr` is the picture of their QR code. A card of an official account says `official`. */
function contactOf(raw, att) {
    const about = objectOf(att.description);
    const given = raw.content && typeof raw.content === "object" ? raw.content.params : att.params;
    wantId(given);
    return {
        userId: typeof given === "string" ? idOf(given) : null,
        name: textOf(att.title),
        phone: textOf(about.phone),
        avatar: shownUrl(att.thumbUrl),
        qr: shownUrl(about.qrCodeUrl),
        ...(att.action === "recommened.vip" && { official: true }),
    };
}

/**
 * A link's preview: the page's title, description, picture and site. `caption`: the words sent with it, when they are
 * not just the address or the title.
 */
function linkOf(att, params) {
    const url = textOf(att.url);
    if (!url) return null;
    const page = textOf(params.mediaTitle);
    const words = textOf(att.title);
    return {
        url,
        title: page ?? words,
        description: textOf(att.description),
        thumb: shownUrl(att.thumbUrl),
        site: textOf(params.src),
        ...(page && words && words !== page && words !== url && { caption: words }),
    };
}

/**
 * A bank account's card. The message holds no account data: only the address of a page of Zalo's that draws the card,
 * which is not fetched here. So every part is null, and the field says that this is such a card.
 */
const bankOf = () => ({
    bank: null,
    bin: null,
    accountNumber: null,
    holderName: null,
    amount: null,
    content: null,
    qr: null,
});

/** Where a shared location is. */
function locationOf(att, params) {
    const lat = Number(params.latitude ?? params.lat ?? NaN);
    const lng = Number(params.longitude ?? params.lo ?? NaN);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { lat, lng, title: textOf(att.title), address: textOf(att.description) };
}

/** A time Zalo gives in seconds or in milliseconds, in milliseconds; null for none. */
function millis(v) {
    const n = positive(v);
    return n === null ? null : n < 1e11 ? n * 1000 : n;
}

/** The long id of a shared trip, which a number does not keep. */
const LIVE_LOCATION_IDS = ["live_location_id"];

/**
 * A live location: where the person was when the message was sent, and whether they still share it. It ends when the
 * message says so, its time is over, or an update said that it was stopped (`liveEndedAt`, ./db.js `markLiveEnded`).
 * How the place moves on is not part of the message, so `lat` and `lng` stay the first ones.
 */
function liveLocationOf(raw, att) {
    const given = objectOf(raw.content).params ?? att.params;
    const p = objectOf(typeof given === "string" ? preParse(given, LIVE_LOCATION_IDS) : given);
    const lat = Number(p.lat ?? NaN);
    const lng = Number(p.long ?? NaN);
    const placed = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0);
    const endsAt = millis(p.expired_time);
    const flag = (v) => (v === undefined || v === null ? null : v === true || Number(v) === 1);
    const live = flag(p.isLive);
    const said = flag(p.isEnd) ?? (live === null ? null : !live);
    const ended = said === true || positive(raw.liveEndedAt) !== null || (endsAt !== null && endsAt <= Date.now());
    // An id a number could not hold is left out rather than told wrong.
    const id = p.live_location_id;
    return {
        id: typeof id === "string" || Number.isSafeInteger(id) ? idOf(id) : null,
        lat: placed ? lat : null,
        lng: placed ? lng : null,
        state: ended ? "ended" : endsAt !== null || said === false ? "live" : null,
        startedAt: millis(p.start_time),
        endsAt,
    };
}

/** The card of a live broadcast; `state` is `ended` once Zalo said so, else null: the card does not tell. */
const liveVideoOf = (raw, att, params) => ({
    title: textOf(att.title),
    url: webUrl(att.url),
    thumb: shownUrl(att.thumbUrl),
    width: positive(params.thumbWidth),
    height: positive(params.thumbHeight),
    state: positive(raw.liveEndedAt) ? "ended" : null,
});

/**
 * The parts of a message a screen draws: `media` (a picture, GIF, doodle or video), `file`, `link`, `contact`,
 * `location`, `liveLocation`, `liveVideo`, `bank` or `ecard` (a card with stickers), whichever it is, and `photoSticker` beside the `media` of a
 * sticker sent as a picture; null for what Zalo left out. Addresses are Zalo's own and stop working after a while.
 * `starredAt` when the owner starred it (./stars.js).
 *
 * @param {object} row - a `messages` row
 * @returns {{media?: object, file?: object, link?: object, contact?: object, location?: object,
 *   liveLocation?: object, liveVideo?: object, bank?: object,
 *   ecard?: object, photoSticker?: object, starredAt?: number}}
 */
export function messageDetails(row) {
    if (!row || row.type === "deleted") return {};
    const at = row.msgId ? starredAt(row.msgId) : null;
    const photoSticker = photoStickerOf(row);
    return { ...partOf(row), ...(photoSticker && { photoSticker }), ...(at && { starredAt: at }) };
}

/**
 * Whether a cached message can be starred, as Zalo offers it: any but a recalled one, a call and a card of an event.
 *
 * @param {object|null} row - a `messages` row
 * @returns {boolean}
 */
export function canStar(row) {
    if (!row || ["deleted", "event", "theme", "group_call"].includes(row.type)) return false;
    const kept = recordOf(row).attachments;
    return !(Array.isArray(kept) && kept[0] && callOf(kept[0]));
}

/** Which card with stickers a card's own type is; any other counts by its button. */
const GREETING_KINDS = Object.freeze({ 1: "birthday", 2: "friend", 3: "friend" });
const SEND_STICKER = "action.open.sendsticker";

/**
 * A card that offers stickers to send back (a new friend, a birthday, any other): its words, its picture, whose
 * birthday it is, and the stickers. Null for any other card.
 */
function greetingOf(raw, att) {
    const content = objectOf(raw.content);
    const params = objectOf(content.params ?? att.params);
    const actions = Array.isArray(params.actions) ? params.actions : [];
    const offered = actions.length === 1 && actions[0]?.actionId === SEND_STICKER ? objectOf(actions[0].data) : {};
    const stickers = (Array.isArray(offered.stickerList) ? offered.stickerList : [])
        .filter((s) => idOf(s?.id))
        .map((s) => ({ stickerId: idOf(s.id), catId: idOf(s.catId), type: positive(s.type) }));
    const kind = GREETING_KINDS[content.type ?? att.attachType] ?? (stickers.length ? "stickers" : null);
    if (!kind) return null;
    return {
        kind,
        title: textOf(content.title ?? att.title),
        text: textOf(content.description ?? att.description),
        picture: shownUrl(content.href ?? att.url),
        userId: kind === "birthday" ? idOf(params.descInfo?.[0]?.uid) : null,
        stickers,
    };
}

/**
 * A sticker sent as a picture: its moving picture and what tells it from the others. Null for any other picture.
 *
 * @param {object} row - a `messages` row
 * @returns {{id: string|null, url: string, webpUrl: string, width: number|null, height: number|null}|null}
 */
export function photoStickerOf(row) {
    const raw = recordOf(row);
    if (row?.type !== "photo" || Number(objectOf(raw.property).type) !== NO_BORDER_LAYOUT) return null;
    const att = raw.attachments?.[0] ?? {};
    const params = objectOf(objectOf(raw.content).params ?? att.params);
    const webpUrl = webUrl(objectOf(params.webp).url);
    if (!webpUrl) return null;
    return {
        id: params.contentId ? String(params.contentId) : null,
        url: shownUrl(att.hdUrl) ?? shownUrl(att.url),
        webpUrl,
        width: positive(att.width ?? params.width),
        height: positive(att.height ?? params.height),
    };
}

/** The one part a row's attachment is. */
function partOf(row) {
    const raw = recordOf(row);
    const att = (Array.isArray(raw.attachments) ? raw.attachments : [])[0];
    if (!att) return {};
    const params = objectOf(att.params);
    const kind = row.type || att.kind;
    let name = null;
    let part = null;
    // 21: the same card in the phone's copy.
    if (raw.msgType === "chat.ecard" || raw.msgType === 21) [name, part] = ["ecard", greetingOf(raw, att)];
    else if (VISUAL_KINDS.has(kind)) [name, part] = ["media", mediaOf(kind, att, params)];
    else if (kind === "file") [name, part] = ["file", fileOf(att, params, row.timestamp)];
    else if (kind === "location") [name, part] = ["location", locationOf(att, params)];
    else if (kind === "live_location") [name, part] = ["liveLocation", liveLocationOf(raw, att)];
    else if (kind === "live_video") [name, part] = ["liveVideo", liveVideoOf(raw, att, params)];
    else if (att.action === BANK_CARD_ACTION) [name, part] = ["bank", bankOf()];
    else if (CONTACT_ACTIONS.has(att.action)) [name, part] = ["contact", contactOf(raw, att)];
    else if (kind === "link" && !callOf(att)) [name, part] = ["link", linkOf(att, params)];
    return part ? { [name]: part } : {};
}

/** The small picture of the message a row's quote names, or null. */
function quotedThumb(raw) {
    const a = objectOf(raw.quote?.attach);
    return shownUrl(a.thumb) ?? shownUrl(a.thumbUrl);
}

/**
 * Add the {@link messageDetails} to messages about to be shown, and `thumb` to what a reply quotes, both read from the
 * cached rows: a buffered live message does not keep its record. One that is not cached stays as it is.
 *
 * @template {{msgId?: unknown, type?: string, replyTo?: object|null}} T
 * @param {T[]} messages
 * @param {(msgId: string) => object|null} [rowOf]
 * @returns {T[]} new objects where something was added
 */
export function withDetails(messages, rowOf = getMessageForAction) {
    return messages.map((m) => {
        if (!m?.msgId || m.system || m.hidden || m.type === "undo" || m.type === "deleted") return m;
        try {
            return addDetails(m, rowOf(String(m.msgId)));
        } catch {
            return m; // no database open here, or a row that fails its check
        }
    });
}

/**
 * One message with the details its row holds ({@link withDetails}).
 *
 * @param {object} m - the message as shown
 * @param {object|null} row - its `messages` row
 * @returns {object}
 */
export function addDetails(m, row) {
    if (!row) return m;
    const replyTo = m.replyTo && { replyTo: { ...m.replyTo, thumb: quotedThumb(recordOf(row)) } };
    return { ...m, ...replyTo, ...messageDetails(row) };
}

/**
 * A cached message's extra fields: `voice` (`url`, what `voice-to-text` takes, `duration` and `wave` as Zalo sent them),
 * `fileSize` in bytes (Zalo's, else the downloaded file's), `sticker` (what sends it back, and its `motion` when known: ./sticker-motion.js), `styles`,
 * `markdown` (a styled text with its lists and styles written in), `mentions`, `album`, `phoneCall` and `groupCall`; `forwarded` (true), `urgency` (`important` or `urgent`), `countUnread` (false
 * when Zalo does not count it as unread), `expiresAt` (epoch ms: Zalo hides the message from then on), `undecryptable`
 * (true: encrypted, stored without its text), and what a line of the board is about: `poll` ({@link pollOf}), `note`
 * ({@link noteOf}) or `reminder` ({@link reminderOf}). A removed message has only its `album`: Zalo keeps its place there.
 *
 * @param {object} row - a `messages` row
 * @returns {{voice?: object, fileSize?: number, sticker?: object, styles?: object[], markdown?: string, mentions?: object[],
 *   album?: object, phoneCall?: object, groupCall?: object, forwarded?: boolean, urgency?: string, countUnread?: boolean,
 *   expiresAt?: number, undecryptable?: boolean, poll?: object, note?: object, reminder?: object}}
 */
export function messageExtras(row) {
    if (!row) return {};
    const raw = recordOf(row);
    if (row.type === "deleted") {
        const album = albumOf(raw);
        return album ? { album } : {};
    }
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
    if (sticker) out.sticker = { ...sticker, ...motionField(sticker.stickerId) };
    const styles = stylesOf(raw, row.text);
    if (styles.length) {
        out.styles = styles;
        // Bullets, numbers and styles are not in `text`: the same words with them written in, for a reader of words.
        const markdown = zaloToMarkdown(row.text, styles);
        if (markdown !== null) out.markdown = markdown;
    }
    const mentions = mentionRanges(raw, row.text);
    if (mentions.length) out.mentions = mentions;
    const album = albumOf(raw);
    if (album) out.album = album;
    const phoneCall = callOf(att);
    if (phoneCall) out.phoneCall = phoneCall;
    if (row.type === "group_call") out.groupCall = groupCallOf(att);
    if (forwardedReference(raw)) out.forwarded = true;
    const urgency = urgencyName(raw.urgency);
    if (urgency) out.urgency = urgency;
    if (raw.countUnread === 0) out.countUnread = false;
    // End-to-end encrypted: stored without its text.
    if (raw.undecryptable === true) out.undecryptable = true;
    const poll = pollOf(row, raw);
    if (poll) out.poll = poll;
    const note = noteOf(raw);
    if (note) out.note = note;
    const reminder = reminderOf(raw);
    if (reminder) out.reminder = reminder;
    // Zalo's rule: a message with an auto-delete period is gone that long after it was sent.
    if (Number(raw.ttl) > 0 && Number(row.timestamp) > 0) out.expiresAt = Number(row.timestamp) + Number(raw.ttl);
    return out;
}

/**
 * Add the stored reactions to messages about to be shown (`reactions`: src/core/db.js getReactionTotals). A message
 * without any, or a removed one, gets no field.
 *
 * @template {{msgId?: unknown, type?: string}} T
 * @param {T[]} messages - changed in place
 * @param {{details?: boolean, ownId?: string|null}} [opts] - `details`: also who gave what, and what `ownId` gave
 * @returns {T[]} the same messages
 */
export function withReactions(messages, { details = false, ownId = null } = {}) {
    let totals;
    try {
        totals = getReactionTotals(messages.map((m) => String(m.msgId ?? "")).filter(Boolean), { who: details, ownId });
    } catch {
        return messages; // no database open in this process
    }
    for (const m of messages) {
        const t = m.type === "deleted" ? null : totals.get(String(m.msgId));
        if (t) m.reactions = t;
    }
    return messages;
}
