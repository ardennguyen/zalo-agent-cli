/**
 * Translate one message of this account's copy with Zalo's own translation (src/zalo/translate.js).
 *
 * A message's text goes to Zalo for this only when somebody asks for exactly that message: nothing here runs by itself,
 * and the translation is given back, not stored.
 *
 * Zalo wants the language of the text named. It is told here from the letters and, between English and Vietnamese typed
 * without marks, from the words; what cannot be told is refused, and the caller names it.
 */
import { albumOf } from "./album.js";
import { cachedText, parseRawData } from "./cached-message.js";
import { getMessageForAction, getThreadType } from "./db.js";
import { callOf, mentionRanges } from "./message-extras.js";
import { sessionSettings } from "./account-limits.js";
import { BOT_THREAD_PREFIX } from "./zbot/ingest.js";
import { urlRanges } from "../utils/first-url.js";
import { classifyServerError, errorCodeOf } from "../zalo/errors.js";
import { CallUsageError } from "../zalo/kernel/endpoint.js";
import { isDevicePath } from "../zalo/transfer-sync/message-types.js";
import { ITEM, LANGUAGES, requestTranslation } from "../zalo/translate.js";

/** The pairs Zalo offers when the account's settings name none, `<from>:<to>`. */
const DEFAULT_PAIRS = ["en:vi", "zh-hans:vi", "ko:vi", "vi:en", "vi:zh-hans", "vi:ko"];
/** Other names of the same languages. */
const ALIASES = { zh: "zh-hans", "zh-cn": "zh-hans", "zh-tw": "zh-hant", kr: "ko" };
/** The most ranges one request holds; emoji are left out first. */
const MAX_ITEMS = 1000;

/** Why a message was not translated. `code` is stable; `canRetry` says whether asking again can help. */
export class TranslateError extends Error {
    /**
     * @param {string} code - `TRANSLATE_…`
     * @param {string} message
     * @param {{canRetry?: boolean, zaloCode?: number|null}} [more] - `zaloCode`: Zalo's own number, when it refused
     */
    constructor(code, message, { canRetry = false, zaloCode = null } = {}) {
        super(message);
        this.name = "TranslateError";
        this.code = code;
        this.canRetry = canRetry;
        this.zaloCode = zaloCode;
    }
}

/** A language as Zalo names it, or null for one it does not translate. */
export function languageOf(value) {
    const word = String(value ?? "")
        .trim()
        .toLowerCase();
    const name = ALIASES[word] ?? word;
    return LANGUAGES.includes(name) ? name : null;
}

/** The pairs a settings list names, as `<from>:<to>`; the usual ones when it names none that is known. */
function pairsOf(list) {
    const named = (Array.isArray(list) ? list : [])
        .map((p) => String(p).split(":").map(languageOf))
        .filter(([from, to]) => from && to && from !== to)
        .map(([from, to]) => `${from}:${to}`);
    return named.length ? [...new Set(named)] : [...DEFAULT_PAIRS];
}

/**
 * Whether Zalo offers translation to this sign-in, and between which languages.
 *
 * @param {object|null|undefined} features - `features` of the session's settings (both answers: `sessionSettings`)
 * @returns {{enabled: boolean|null, pairs: string[]}} `enabled` null when the settings do not say
 */
export function translateSetting(features) {
    const t = features?.ai_translation;
    const on = t?.enabled;
    return {
        enabled: on === undefined || on === null ? null : on === true || Number(on) === 1,
        pairs: pairsOf(t?.supported_language),
    };
}

/** An emoji, its variants and joined ones as one, or one of Zalo's own codes and smileys standing by itself. */
const EMOJI_RE =
    /(?:\p{RI}\p{RI}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:[\uFE0F\p{EMod}]|\u200D\p{Extended_Pictographic})*)+|\/-[a-z]+|(?<!\S)(?::-?[()DdPpOo>*|]{1,2}|:-h|;-?[()DdPp]|:'[()]|<3)(?!\S)/gu;

const overlaps = (a, b) => a.start < b.start + b.len && b.start < a.start + a.len;

/**
 * The parts of a text Zalo must leave as they are, in their order.
 *
 * @param {string} text
 * @param {Array<{start: number, len: number, userId: string|null}>} [mentions]
 * @returns {Array<{start: number, len: number, type: number, mentionId?: string}>}
 */
export function keptItems(text, mentions = []) {
    const out = [];
    const take = (item) => {
        if (!out.some((held) => overlaps(held, item))) out.push(item);
    };
    for (const m of mentions)
        if (m.userId) take({ start: m.start, len: m.len, type: ITEM.MENTION, mentionId: String(m.userId) });
    for (const { start, len } of urlRanges(text)) take({ start, len, type: ITEM.LINK });
    let room = Math.max(0, MAX_ITEMS - out.length);
    for (const m of text.matchAll(EMOJI_RE)) {
        if (room-- <= 0) break;
        take({ start: m.index, len: m[0].length, type: ITEM.EMOJI });
    }
    return out.sort((a, b) => a.start - b.start).slice(0, MAX_ITEMS);
}

/** The words left to translate: the text without its kept parts. */
function wordsOf(text, items) {
    let at = 0;
    let out = "";
    for (const { start, len } of items) {
        out += `${text.slice(at, start)} `;
        at = start + len;
    }
    return (out + text.slice(at)).normalize("NFC");
}

/** Letters only Vietnamese has (French shares `à é è ê â ô ù`, Portuguese `ã õ`). */
const VIETNAMESE_RE = /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/iu;
/** Common characters written one way in simplified Chinese and another in traditional. */
const SIMPLIFIED = new Set(
    "们这个来时对为说国会学没样开见问长点门间关发经边书车东马电话请谢让还过现实认识买卖钱饭饮爱欢乐远进运动办务员单产业质题应该给听写读",
);
const TRADITIONAL = new Set(
    "們這個來時對為說國會學沒樣開見問長點門間關發經邊書車東馬電話請謝讓還過現實認識買賣錢飯飲愛歡樂遠進運動辦務員單產業質題應該給聽寫讀",
);

const wordSet = (text) => new Set(text.split(" "));
const ENGLISH = wordSet(
    "the a is are was were be been am i you he she it we they my your his her its our their this that these those and or " +
        "but not no yes of to in on at for from with by as if so do does did done have has had will would can could should " +
        "may might must there here what when where who why how which all any some more very just now then than hello hi " +
        "hey thanks thank please sorry good morning evening night today tomorrow yesterday see get go come let me us him " +
        "them about after before again also back out up down over new one two time day week okay sure",
);
const UNMARKED_VIETNAMESE = wordSet(
    "khong ko duoc dc nhe nha a anh em chi ban toi minh cua la va roi gi di voi cho ngay mai hom nay nhung thi ma co " +
        "con cung da dang se rat nhieu neu vi sao the nao bao gio lam viec xin chao cam on chuc mung bac chu co ong ba " +
        "vay day do kia nay xem gui nhan tin goi den ve nha com an uong ngu met vui buon tien mua ban hang",
);
const withoutMarks = (word) => word.normalize("NFD").replace(/\p{M}/gu, "").replaceAll("đ", "d");
/** The shape of a Vietnamese word written without its marks: one syllable. */
const SYLLABLE_RE = /^(?:ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnpqrstvx])?[aeiouy]{1,3}(?:ch|ng|nh|[cmnpt])?$/;

/**
 * The language a text is in, of the five Zalo translates.
 *
 * @param {string} text - without its mentions, links and emoji
 * @returns {string|null} null when it is another one, or cannot be told
 */
export function detectLanguage(text) {
    const count = (re) => (text.match(re) ?? []).length;
    const letters = count(/\p{L}/gu);
    if (!letters) return null;
    const hangul = count(/\p{Script=Hangul}/gu);
    const han = count(/\p{Script=Han}/gu);
    const latin = count(/\p{Script=Latin}/gu);
    // Japanese is not one of the five, and its kana tell it from Chinese.
    if (count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)) return null;
    if (letters - hangul - han - latin > letters / 2) return null;
    // A syllable or a character is worth several Latin letters: a foreign name does not outweigh the sentence.
    if (hangul && hangul >= han && hangul * 3 >= latin) return "ko";
    if (han && han * 3 >= latin) {
        const chars = [...text];
        const simplified = chars.filter((c) => SIMPLIFIED.has(c) && !TRADITIONAL.has(c)).length;
        const traditional = chars.filter((c) => TRADITIONAL.has(c) && !SIMPLIFIED.has(c)).length;
        return traditional > simplified ? "zh-hant" : "zh-hans";
    }
    if (!latin) return null;
    const written = text.match(/\p{L}+/gu) ?? [];
    const words = written.map((w) => w.toLowerCase());
    const marked = words.filter((w) => VIETNAMESE_RE.test(w)).length;
    // A name inside the sentence says nothing: an English text may hold a Vietnamese one.
    const spoken = written.filter((w, i) => VIETNAMESE_RE.test(w) && (i === 0 || !/^\p{Lu}/u.test(w))).length;
    if (spoken * 5 >= words.length) return "vi";
    const english = words.filter((w) => ENGLISH.has(w)).length;
    const vietnamese = words.filter((w) => UNMARKED_VIETNAMESE.has(withoutMarks(w))).length;
    if (english !== vietnamese) return english > vietnamese ? "en" : "vi";
    if (marked) return "vi";
    // No known word, or as many of each: letters English does not use, or words that could be Vietnamese, leave it open.
    if (words.some((w) => /[^a-z]/.test(w))) return null;
    return words.filter((w) => !SYLLABLE_RE.test(w)).length * 2 > words.length ? "en" : null;
}

/**
 * Put the kept parts back into a translation at the places Zalo gave: each place takes the original's next part of the
 * same kind, a mention that of the same person first. A place that is not one, or fits none, stays as translated.
 *
 * @param {string} original
 * @param {ReturnType<typeof keptItems>} items - its kept parts
 * @param {string} translated
 * @param {unknown[]} places - `{start, len, type, mentionId}` in `translated`
 * @returns {{text: string, mentions: Array<{start: number, len: number, userId: string}>}}
 */
export function putBack(original, items, translated, places) {
    const valid = places
        .filter(
            (p) => p && Number.isInteger(p.start) && Number.isInteger(p.len) && Object.values(ITEM).includes(p.type),
        )
        .filter((p) => p.start >= 0 && p.len > 0 && p.start + p.len <= translated.length)
        .sort((a, b) => a.start - b.start);
    const left = [...items];
    const mentions = [];
    let text = "";
    let at = 0;
    for (const p of valid) {
        if (p.start < at) continue;
        const who = p.type === ITEM.MENTION && p.mentionId ? String(p.mentionId) : null;
        let i = left.findIndex((it) => it.type === p.type && (!who || it.mentionId === who));
        if (i < 0 && who) i = left.findIndex((it) => it.type === ITEM.MENTION);
        if (i < 0) continue;
        const [item] = left.splice(i, 1);
        text += translated.slice(at, p.start);
        if (item.type === ITEM.MENTION) mentions.push({ start: text.length, len: item.len, userId: item.mentionId });
        text += original.slice(item.start, item.start + item.len);
        at = p.start + p.len;
    }
    text += translated.slice(at);
    // A mention Zalo gave no place for is still one where its name stands in the translation.
    for (const item of left.filter((it) => it.type === ITEM.MENTION)) {
        const name = original.slice(item.start, item.start + item.len);
        let start = text.indexOf(name);
        while (start >= 0 && mentions.some((m) => overlaps(m, { start, len: name.length })))
            start = text.indexOf(name, start + name.length);
        if (start >= 0) mentions.push({ start, len: name.length, userId: item.mentionId });
    }
    return { text, mentions: mentions.sort((a, b) => a.start - b.start) };
}

/** The words of a cached message a person can have translated: a text, a link's, a photo's or video's caption. */
function translatableText(row, raw) {
    if (row.type === "text") return cachedText(row);
    const att = Array.isArray(raw.attachments) ? raw.attachments[0] : null;
    if (row.type === "link" && (callOf(att) || String(att?.action ?? "").startsWith("recommened.user"))) return null;
    if (!["link", "photo", "video"].includes(row.type) || (row.type !== "link" && albumOf(raw))) return null;
    const caption = typeof raw.content === "string" ? raw.content : (raw.content?.title ?? att?.title);
    // A restored picture without a caption holds a placeholder ("[Hình ảnh]") in its place.
    // Nor is the path of the file on the sender's phone one.
    if (typeof caption !== "string" || isDevicePath(row.type, caption)) return "";
    return /^\[[^\]]*\]$/.test(caption.trim()) ? "" : caption;
}

/** Zalo's refusals of a translation, by its number: our code, our words, and whether asking again can help. */
const REFUSALS = new Map([
    [118, ["TRANSLATE_TOO_LONG", "The message is too long for Zalo to translate.", false]],
    [-69, ["TRANSLATE_RATE_LIMITED", "Too many translations in a short time. Wait a while, then ask again.", true]],
    [221, ["TRANSLATE_RATE_LIMITED", "Too many translations in a short time. Wait a while, then ask again.", true]],
    [277, ["TRANSLATE_TOO_MANY_CHATS", "Zalo translates in no more conversations of this account.", false]],
    [834, ["TRANSLATE_LANGUAGE", "Zalo does not translate between these languages.", false]],
    [835, ["TRANSLATE_ZCLOUD_NEEDED", "Zalo translates this only for an account with a paid zCloud plan.", false]],
    [111, ["TRANSLATE_INVALID_REQUEST", "Zalo did not accept the request.", false]],
    [114, ["TRANSLATE_INVALID_REQUEST", "Zalo did not accept the request.", false]],
    [212, ["TRANSLATE_NOT_FOUND", "Zalo did not find what to translate.", false]],
]);

/**
 * Why Zalo did not translate, in one stable code. An error about the session itself stays as it is: the caller's own
 * handling of a lost sign-in or a maintenance reads it.
 *
 * @param {unknown} error - what the request threw
 * @returns {Error}
 */
export function translateFailure(error) {
    const n = errorCodeOf(error);
    const refusal = REFUSALS.get(n);
    if (refusal) return new TranslateError(refusal[0], refusal[1], { canRetry: refusal[2], zaloCode: n });
    if (n !== null && classifyServerError(n).kind !== "unknown") return error;
    if (error instanceof CallUsageError)
        return new TranslateError("TRANSLATE_NOT_AVAILABLE", `Translation is not offered here: ${error.message}.`);
    if (n === null)
        return new TranslateError("TRANSLATE_NO_ANSWER", `No translation came back (${error?.message ?? error}).`, {
            canRetry: true,
        });
    return new TranslateError("TRANSLATE_SERVER_ERROR", `Zalo could not translate the message (error ${n}).`, {
        canRetry: true,
        zaloCode: n,
    });
}

/** The message to translate, or why it cannot be. */
function messageToTranslate(msgId, now) {
    const id = String(msgId ?? "").trim();
    const row = getMessageForAction(id);
    if (!row)
        throw new TranslateError(
            "TRANSLATE_NOT_CACHED",
            `Message ${id} is not in the local copy. Read its conversation's history first.`,
        );
    const raw = parseRawData(row.raw_data);
    const no = (why) => new TranslateError("TRANSLATE_NOT_POSSIBLE", `Message ${id} ${why}.`);
    if (row.type === "deleted" || (Number(raw.ttl) > 0 && Number(row.timestamp) + Number(raw.ttl) <= now))
        throw no("was removed");
    if (raw.undecryptable === true || /^chat\.e2ee/.test(String(raw.msgType ?? "")))
        throw no("is end-to-end encrypted: its text does not go to Zalo");
    if (String(row.threadId).startsWith(BOT_THREAD_PREFIX)) throw no("is in a Zalo Bot's conversation");
    if (!/^g?\d+$/.test(String(row.threadId))) throw no("is in a conversation whose id is not known yet");
    const text = translatableText(row, raw);
    if (text === null) throw no("has no text of its own to translate");
    const items = keptItems(text, mentionRanges(raw, text));
    const words = wordsOf(text, items);
    if (!/\p{L}/u.test(words)) throw no("has nothing to translate");
    return { id, row, text, items, words };
}

/**
 * Translate one cached message.
 *
 * @param {object} api - a logged-in session
 * @param {object} q
 * @param {string} q.msgId
 * @param {string} [q.to] - the language wanted; default Vietnamese, or English for a Vietnamese text
 * @param {string} [q.from] - the language it is in; default: told from the text
 * @param {number} [now]
 * @returns {Promise<{msgId: string, threadId: string, from: string, to: string, detected: boolean, text: string,
 *   mentions: Array<{start: number, len: number, userId: string}>}>} `detected`: `from` was told here; `mentions`: where
 *   the original's mentions are in `text`
 * @throws {TranslateError} when it cannot be or was not translated; nothing was sent for any code but the ones of
 *   Zalo's own answers
 */
export async function translateMessage(api, { msgId, to, from }, now = Date.now()) {
    const { enabled, pairs } = translateSetting(sessionSettings(api).features);
    if (enabled !== true)
        throw new TranslateError(
            "TRANSLATE_NOT_AVAILABLE",
            "Translation is not switched on for this sign-in: Zalo decides that per account.",
        );
    const given = { from: languageOf(from), to: languageOf(to) };
    for (const [name, value] of Object.entries({ from, to }))
        if (value && !given[name])
            throw new TranslateError(
                "TRANSLATE_LANGUAGE",
                `"${value}" is not a language Zalo translates: ${LANGUAGES.join(", ")}.`,
            );
    const { id, row, text, items, words } = messageToTranslate(msgId, now);
    const source = given.from ?? detectLanguage(words);
    if (!source)
        throw new TranslateError(
            "TRANSLATE_LANGUAGE_UNKNOWN",
            `The language of message ${id} could not be told. Name it with \`from\`: ${LANGUAGES.join(", ")}.`,
        );
    // The settings name Chinese once: what is written in traditional characters is translated as it.
    const targets = pairs
        .map((p) => p.split(":"))
        .filter(([f]) => f === source || (source === "zh-hant" && f === "zh-hans"))
        .map(([, t]) => t);
    const target = given.to ?? targets[0];
    if (!targets.includes(target)) {
        const offered = targets.length ? `only to ${targets.join(", ")}` : "not at all";
        throw new TranslateError(
            "TRANSLATE_LANGUAGE",
            target === source ? `Message ${id} is already in ${source}.` : `Zalo translates ${source} ${offered}.`,
        );
    }
    const threadId = String(row.threadId);
    let answer;
    try {
        const isGroup = getThreadType(threadId) === "group";
        answer = await requestTranslation(api, { threadId, isGroup, from: source, to: target, text, items });
    } catch (e) {
        throw translateFailure(e);
    }
    const back = putBack(text, items, answer.text, answer.items);
    return { msgId: id, threadId, from: source, to: target, detected: !given.from, ...back };
}
