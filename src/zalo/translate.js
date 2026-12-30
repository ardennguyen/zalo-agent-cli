/**
 * Ask Zalo to translate one message's text. The answer comes in the reply; nothing changes on the account, and nobody
 * else in the conversation sees it.
 *
 * What must not be translated (mentions, links, emoji) goes with the text as ranges, and the answer says where each one
 * is in the translation. Which text goes, and whether it may, is the application's (src/core/translate.js).
 *
 * Not yet seen answered by a live account.
 */
import { ZaloApiError } from "./errors.js";
import { callEndpoint } from "./kernel/endpoint.js";
import { createClientIds } from "./kernel/session.js";

/** What a range that stays as it is holds, as Zalo numbers it. */
export const ITEM = Object.freeze({ MENTION: 0, LINK: 1, EMOJI: 2 });

/** The languages Zalo translates between. */
export const LANGUAGES = Object.freeze(["vi", "en", "zh-hans", "zh-hant", "ko"]);

/** How long Zalo itself waits for the answer. */
const ANSWER_MS = 7000;

/** The endpoint (src/zalo/kernel/endpoint.js). A mention's id is past what a number keeps: read as text. */
export const TRANSLATE = Object.freeze({
    host: "ai_features",
    path: "/api/aifeatures/translate/v1/manual",
    cmd: 13397,
    method: "post",
    body: (args) => args.params,
    bigIdKeys: ["mentionId"],
    timeoutMs: ANSWER_MS,
});

const nextNumber = createClientIds();

/**
 * @param {object} api - a logged-in session
 * @param {object} q
 * @param {string} q.threadId - the person's or the group's id
 * @param {boolean} q.isGroup
 * @param {string} q.from - one of {@link LANGUAGES}
 * @param {string} q.to
 * @param {string} q.text
 * @param {Array<{start: number, len: number, type: number, mentionId?: string}>} q.items - the ranges of `text` that
 *   stay as they are ({@link ITEM})
 * @returns {Promise<{text: string, items: unknown[]}>} the translation, and where the ranges are in it
 * @throws {ZaloApiError} Zalo's refusal, with its code, or an answer that is not to this request
 */
export async function requestTranslation(api, { threadId, isGroup, from, to, text, items }) {
    const reqId = `pcw_${nextNumber()}`;
    const params = {
        reqId,
        threadId: String(threadId).replace(/^g(?=\d)/, ""),
        type: isGroup ? 1 : 0,
        srcLang: from,
        desLang: to,
        msg: { text, metadata: { immutableItems: items } },
    };
    const reply = await callEndpoint(api, TRANSLATE, { params });
    if (typeof reply?.text !== "string" || String(reply.reqId) !== reqId)
        throw new ZaloApiError("Zalo's answer is not a translation of this message", null);
    const placed = reply.metadata?.immutableItems;
    return { text: reply.text, items: Array.isArray(placed) ? placed : [] };
}
