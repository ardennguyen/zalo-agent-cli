/**
 * A Zalo Bot's updates as the engine's messages (the bot channel's ingest, ./channel.js).
 *
 * An update (a `getUpdates` result or a webhook body, the same shape per Zalo's Bot API docs) is `{event_name,
 * message}`; `message` has `message_id`, `date` (ms), `from {id, display_name, is_bot}`, `chat {id, chat_type: PRIVATE
 * | GROUP}` and the content fields of its event (`text`, `photo_url`, `caption`, `sticker`, `sticker_url`,
 * `voice_url`, `file_url`, `file_name`, `file_size`, `link_url`, `title`, `description`, `thumbnail_url`).
 *
 * The engine's names for it:
 *
 *     threadId   zb:<bot>:<chat.id>        a bot conversation, never mistaken for a personal one (those are digits)
 *     msgId      zb:<bot>:<message_id>     unique across bots and the personal account (the store's key)
 *     senderId   from.id                   bot-scoped: the same person has another id on the personal account
 *     channel    {kind: "bot", bot, botId, event} (the store's row also keeps Zalo's chat id)
 *
 * Nothing here does I/O: {@link normalizeBotUpdate} returns the buffer's message and the store's row, and the caller
 * stores, fetches media and routes.
 */

/** The thread id prefix of a bot conversation. */
export const BOT_THREAD_PREFIX = "zb:";

const SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** A chat or message id as Zalo gives it: printable, no separator of ours. */
const PART = /^[A-Za-z0-9._~@+=-]{1,128}$/;

/** Zalo's event names, and the engine's message type for each (`unsupported`: content withheld by Zalo). */
export const BOT_EVENTS = Object.freeze({
    "message.text.received": "text",
    "message.image.received": "photo",
    "message.sticker.received": "sticker",
    "message.voice.received": "voice",
    "message.file.received": "file",
    "message.link.received": "link",
    "message.unsupported.received": "unsupported",
});

/**
 * A bot conversation's thread id.
 *
 * @param {string} slug
 * @param {string|number} chatId
 * @returns {string}
 */
export function botThreadId(slug, chatId) {
    return `${BOT_THREAD_PREFIX}${slug}:${chatId}`;
}

/**
 * A bot message's id in the engine.
 *
 * @param {string} slug
 * @param {string|number} messageId
 * @returns {string}
 */
export function botMsgId(slug, messageId) {
    return `${BOT_THREAD_PREFIX}${slug}:${messageId}`;
}

/**
 * Whether an id is a bot conversation's or a bot message's (`zb:` first).
 *
 * @param {unknown} id
 * @returns {boolean}
 */
export function isBotId(id) {
    return typeof id === "string" && id.startsWith(BOT_THREAD_PREFIX);
}

/**
 * A bot thread (or message) id's parts, or null when it is not a well-formed one.
 *
 * @param {unknown} id
 * @returns {{bot: string, chatId: string}|null} `chatId` is the message id for a message id
 */
export function parseBotThreadId(id) {
    if (!isBotId(id)) return null;
    const rest = id.slice(BOT_THREAD_PREFIX.length);
    const i = rest.indexOf(":");
    if (i < 1) return null;
    const bot = rest.slice(0, i);
    const chatId = rest.slice(i + 1);
    if (!SLUG.test(bot) || !PART.test(chatId)) return null;
    return { bot, chatId };
}

const str = (v) => (v === undefined || v === null ? null : String(v));
const https = (v) => (typeof v === "string" && /^https?:\/\//i.test(v) ? v : null);

/**
 * The attachment a bot message carries, in the shape the store's media rows use (`raw_data.attachments[]`, read by
 * the one media downloader, src/core/sync-v2/media.js), or null.
 *
 * @param {string} type
 * @param {object} m - Zalo's `message`
 * @returns {object|null}
 */
function attachmentOf(type, m) {
    if (type === "photo" && https(m.photo_url)) return { kind: "photo", url: m.photo_url };
    if (type === "voice" && https(m.voice_url)) return { kind: "voice", url: m.voice_url };
    if (type === "file" && https(m.file_url)) {
        const size = Number(m.file_size);
        return {
            kind: "file",
            url: m.file_url,
            fileName: str(m.file_name),
            ...(Number.isFinite(size) && size > 0 ? { size } : {}),
        };
    }
    if (type === "sticker" && https(m.sticker_url)) return { kind: "sticker", thumbUrl: m.sticker_url };
    if (type === "link" && https(m.thumbnail_url)) return { kind: "link", thumbUrl: m.thumbnail_url };
    return null;
}

/** The text of a bot message: its text, a caption, a link's URL and title, a file's name. */
function textOf(type, m) {
    if (type === "text") return str(m.text) ?? "";
    if (type === "photo") return str(m.caption) ?? "";
    if (type === "link") return [str(m.link_url), str(m.title)].filter(Boolean).join("\n");
    if (type === "file") return str(m.caption) ?? str(m.file_name) ?? "";
    return "";
}

/**
 * One update as the engine's message, or why it is skipped.
 *
 * @param {object} p
 * @param {string} p.bot - the bot's slug on the account
 * @param {string|null} [p.botId] - the bot's own id (getMe)
 * @param {object} p.update - `{event_name, message}`
 * @param {number} [p.now] - the clock, for a message without `date`
 * @returns {{skip: string} | {message: object, row: object, thread: {threadId: string, type: "dm"|"group", name:
 *   string|null}, attachment: object|null}}
 */
export function normalizeBotUpdate({ bot, botId = null, update, now = Date.now() }) {
    if (!SLUG.test(String(bot ?? ""))) return { skip: "not a bot name" };
    if (!update || typeof update !== "object") return { skip: "not an update" };
    const event = String(update.event_name ?? "");
    const type = BOT_EVENTS[event];
    if (!type) return { skip: `unknown event "${event.slice(0, 64)}"` };
    const m = update.message && typeof update.message === "object" ? update.message : null;
    if (!m) return { skip: "no message" };
    const messageId = str(m.message_id);
    const chatId = str(m.chat?.id);
    if (!messageId || !PART.test(messageId)) return { skip: "no usable message_id" };
    if (!chatId || !PART.test(chatId)) return { skip: "no usable chat.id" };
    // A bot's own message is not an incoming one (Zalo does not send them; a relay might).
    if (m.from?.is_bot === true && botId && String(m.from?.id) === String(botId)) return { skip: "the bot's own" };
    const threadId = botThreadId(bot, chatId);
    const msgId = botMsgId(bot, messageId);
    const threadType = String(m.chat?.chat_type ?? "").toUpperCase() === "GROUP" ? "group" : "dm";
    const senderId = str(m.from?.id);
    const senderName = str(m.from?.display_name);
    const date = Number(m.date);
    const timestamp = Number.isFinite(date) && date > 0 ? date : now;
    const text = textOf(type, m);
    const attachment = attachmentOf(type, m);
    // What the agents see names no `chatId`: the conversation is the threadId, in the MCP vocabulary.
    const channel = { kind: "bot", bot, botId: str(botId), event };
    const message = {
        msgId,
        cliMsgId: null,
        threadId,
        threadType,
        senderId,
        senderName,
        senderZaloName: senderName,
        senderAlias: null,
        text,
        timestamp,
        type,
        attachment: attachment
            ? {
                  type,
                  url: attachment.url ?? attachment.thumbUrl ?? null,
                  description: str(m.title) ?? str(m.file_name) ?? null,
              }
            : null,
        replyTo: null,
        channel,
        // Zalo withholds the content of a sender in a protected group: nothing to answer, said so.
        ...(type === "unsupported" ? { unsupported: true } : {}),
        // A sticker's id, to answer with the same one.
        ...(type === "sticker" && m.sticker ? { sticker: str(m.sticker) } : {}),
    };
    // What the store keeps: the message as Zalo gave it (the Bot API has no history: this row is the only copy), the
    // attachment in the shape the one downloader reads, and the channel block.
    const row = {
        msgId,
        threadId,
        senderId,
        senderName,
        text,
        timestamp,
        type,
        raw_data: {
            channel: { ...channel, chatId },
            update: { event_name: event, message: m },
            attachments: attachment ? [attachment] : [],
        },
        has_attachment: attachment && ["photo", "voice", "file"].includes(attachment.kind) ? 1 : 0,
        msgStatus: null,
    };
    return {
        message,
        row,
        thread: { threadId, type: threadType, name: threadType === "dm" ? senderName : null },
        attachment,
    };
}

/**
 * The store's row for a message the bot sent (the Bot API returns its `message_id`, never an echo: this row is the
 * only record of it).
 *
 * @param {object} p
 * @param {string} p.bot
 * @param {string|null} p.botId
 * @param {string} p.chatId
 * @param {string} p.messageId
 * @param {"dm"|"group"} [p.threadType]
 * @param {string} p.type - text, photo, file, voice, sticker
 * @param {string} [p.text]
 * @param {number} [p.timestamp]
 * @param {object|null} [p.sentBy] - the agent that sent it ({agent, name})
 * @returns {object}
 */
export function botSentRow({ bot, botId, chatId, messageId, type, text = "", timestamp = Date.now(), sentBy = null }) {
    const channel = { kind: "bot", bot, botId: str(botId), chatId: String(chatId), event: "sent" };
    return {
        msgId: botMsgId(bot, messageId),
        threadId: botThreadId(bot, chatId),
        senderId: str(botId) ?? `bot:${bot}`,
        senderName: null,
        text,
        timestamp,
        type,
        raw_data: { channel, sent: true, ...(sentBy ? { sentBy } : {}), attachments: [] },
        has_attachment: 0,
        msgStatus: null,
    };
}

/**
 * A bounded set of the message ids seen lately (dedupe before the store's own insert-if-absent).
 *
 * @param {number} [max]
 * @returns {{seen: (id: string) => boolean, add: (id: string) => void, size: () => number}}
 */
export function createSeenIds(max = 20_000) {
    const ids = new Set();
    return {
        seen: (id) => ids.has(String(id)),
        add(id) {
            ids.add(String(id));
            if (ids.size > max) ids.delete(ids.values().next().value);
        },
        size: () => ids.size,
    };
}
