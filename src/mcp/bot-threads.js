/**
 * The MCP tools and the account's Zalo Bot conversations (`zb:<bot>:<chat>` thread ids, `zb:<bot>:<message>` message
 * ids; src/core/zbot/ingest.js). Applied as the first tool-layer middleware (./tool-layer.js), so no tool's own handler
 * ever sees a bot id it would send to the personal account:
 *
 * - `zalo_send_message` to a bot conversation goes to the bot (src/core/zbot/channel.js `send`): text (split at 2000
 *   characters), files (photos, AAC voice, the file types Zalo lists), `voiceUrl`, and `sticker` as a sticker id.
 * - The reads work on what the bot channel stored: `zalo_get_messages`, `zalo_wait_for_message`, `zalo_mark_read`,
 *   `zalo_search_messages`, `zalo_view_media`, the conversation lists, and `zalo_get_history` (the store only: the Bot
 *   API has no history to fetch).
 * - `zalo_conversation` `typing` in a bot conversation shows the bot as typing (the Bot API's `sendChatAction`), under
 *   the same login gate as a send (BOT_IDLE); its other actions are refused.
 * - Every other tool, and what a bot cannot do (quote, mention, link card, contact card, video, bank card, QR
 *   transfer, urgency), is refused with `BOT_UNSUPPORTED` and says why; nothing is sent.
 */
import { isBotId } from "../core/zbot/ingest.js";

/** The tools that read what the bot channel stored, unchanged but for the known-id check (bot ids are the bot's own). */
export const BOT_READ_TOOLS = Object.freeze(
    new Set([
        "zalo_get_messages",
        "zalo_wait_for_message",
        "zalo_mark_read",
        "zalo_search_messages",
        "zalo_view_media",
        "zalo_list_conversations",
        "zalo_list_threads",
        "zalo_search_threads",
        "zalo_inbox",
    ]),
);

/** What zalo_send_message cannot do in a bot conversation (the Bot API has no such call). */
export const BOT_UNSUPPORTED_SEND = Object.freeze([
    "quoteMsgId",
    "link",
    "captions",
    "folder",
    "cardUserId",
    "video",
    "gif",
    "bankCard",
    "qrTransfer",
]);

const ID_FIELDS = ["threadId", "msgId", "quoteMsgId", "groupId", "userId", "toThreadId"];

/**
 * Whether a tool's input names a bot conversation or message.
 *
 * @param {object} args
 * @returns {boolean}
 */
export function namesBotId(args) {
    if (!args || typeof args !== "object") return false;
    for (const k of ID_FIELDS) if (isBotId(args[k])) return true;
    for (const k of ["threadIds", "msgIds", "toThreadIds"])
        if (Array.isArray(args[k]) && args[k].some((x) => isBotId(x))) return true;
    return false;
}

/**
 * The refusal a bot-conversation send gets for what a bot cannot do, or null.
 *
 * @param {object} args - zalo_send_message's input
 * @returns {string|null}
 */
export function botSendRefusal(args) {
    const what = BOT_UNSUPPORTED_SEND.filter((k) => args?.[k] !== undefined && args[k] !== null);
    if (args?.urgency && args.urgency !== "normal") what.push("urgency");
    for (const k of ["styles", "mentions"]) if (args?.[k]?.length) what.push(k);
    if (what.length)
        return (
            `BOT_UNSUPPORTED: a Zalo Bot cannot send ${what.join(", ")} (the Bot API has text, photos, files, AAC ` +
            "voice and stickers only); nothing was sent."
        );
    if (typeof args?.text === "string" && /@\[-?\d+\]/.test(args.text))
        return "BOT_UNSUPPORTED: a Zalo Bot cannot mention anyone (@[userId]); nothing was sent.";
    return null;
}

/**
 * The tool-layer middleware (./tool-layer.js) that treats bot ids as above. It is the first in the list (it runs
 * first), so a bot conversation never reaches the presence gate or the known-id check.
 *
 * @param {object} deps
 * @param {(args: object, ctx: object) => Promise<object>} deps.send - zalo_send_message to a bot conversation
 * @param {(args: object) => Promise<object>} deps.history - zalo_get_history of a bot conversation (the store)
 * @param {((args: object) => Promise<object>)|null} [deps.typing] - zalo_conversation `typing` in a bot conversation
 * @param {(message: string) => object} deps.err - the tool error reply
 * @param {((tool: string, args: object) => string|null)|null} [deps.check] - the call model's refusal of a call
 * @returns {import("./tool-layer.js").ToolMiddleware}
 */
export function botThreadsMiddleware({ send, history, typing = null, err, check = null }) {
    return {
        id: "bot-threads",
        wrap: (name, handler) => async (args, ctx) => {
            if (!namesBotId(args)) return handler(args, ctx);
            if (name === "zalo_send_message") return send(args, ctx);
            // History and typing are answered here, ahead of the other middleware: the call model's check runs first.
            if (name === "zalo_get_history" || (name === "zalo_conversation" && args?.action === "typing")) {
                const refusal = typeof check === "function" ? check(name, args) : null;
                if (refusal) return err(refusal);
            }
            if (name === "zalo_get_history") return history(args);
            if (name === "zalo_conversation" && args?.action === "typing" && typing) return typing(args);
            // A bot's ids are its own: the check that an id is known to the personal account does not apply.
            if (BOT_READ_TOOLS.has(name)) return handler({ ...args, allowUnknown: true }, ctx);
            return err(
                `BOT_UNSUPPORTED: ${name} does not work in a Zalo Bot conversation (zb:…): a bot can send ` +
                    "(zalo_send_message) and its messages can be read, nothing else.",
            );
        },
    };
}
