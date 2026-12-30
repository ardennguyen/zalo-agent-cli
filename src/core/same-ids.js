/**
 * Ids are read the same way everywhere: the id a call names is brought to one form once, before anything looks at it,
 * so every later step works with the same value.
 *
 * An id is the text Zalo or this store gave: digits, a group with Zalo's letter in front (`g123`), `me`, `-1`
 * (everyone), or a longer one such as a bot conversation's (`zb:<bot>:<chat>`). Space around it is dropped. Anything
 * that could be read as another id (a space or a sign inside, a number written another way) is refused, and the refusal
 * names the argument. A number stays the number it is.
 *
 * This module imports nothing, so every layer can use it.
 */

/** One printable word without spaces. */
const WORD = /^[\x21-\x7e]+$/;
/** What a number can look like, and the one way an id writes it. */
const NUMBER_LIKE = /^[+-]?[\d.,_]*\d[\d.,_]*(e[+-]?\d+)?$/i;
const PLAIN_NUMBER = /^(0|-1|[1-9]\d*)$/;

/** The inputs of the tools that name a conversation, a person, a message or a board item. */
export const ID_INPUTS = Object.freeze([
    "threadId",
    "groupId",
    "userId",
    "senderId",
    "cardUserId",
    "newOwner",
    "msgId",
    "cliMsgId",
    "quoteMsgId",
    "forMsgId",
    "reminderId",
    "noteId",
    "pollId",
]);
/** The ones that take several. */
export const ID_LIST_INPUTS = Object.freeze(["threadIds", "groupIds", "userIds", "msgIds"]);

/** The arguments of the raw reads and writes that name one id. */
const RAW_IDS = ["uid", "id", "threadId", "tId", "groupId", "userId", "toId", "toid", "oaId", "topicId", "msgId"];
/** Those that hold several: a list of ids, a list of objects naming some, or an object by id. */
const RAW_LISTS = [
    "ids",
    "groupIds",
    "userIds",
    "oaIds",
    "friends",
    "groups",
    "group",
    "oneone",
    "items",
    "data",
    "queueInfo",
    "conversations",
    "add",
    "remove",
    "msgs",
    "topics",
];
/** The fields of such an object that name an id. */
const RAW_FIELDS = new Set([...RAW_IDS, "cliMsgId", "globalMsgId", "cliMsgIdUndo", "globalMsgIdUndo"]);
/** Those whose object is keyed by conversation. */
const KEYED = new Set(["items", "queueInfo"]);

/** An argument that is not one id. `field` names it. */
export class IdError extends Error {
    constructor(field, value) {
        const said = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
        super(
            `${field} is not a numeric Zalo id or another id as this server gives it (got "${said.slice(0, 60)}"); ` +
                "give one id exactly as a reply shows it. Nothing was done.",
        );
        this.name = "IdError";
        this.code = "BAD_ID";
        this.field = field;
    }
}

/**
 * One id in the form every step reads it in. An absent or empty one stays absent or empty.
 *
 * @param {unknown} value
 * @param {string} field - the argument it came in, for the refusal
 * @returns {any}
 * @throws {IdError}
 */
export function oneId(value, field) {
    if (value === undefined || value === null) return value;
    if (typeof value === "number") {
        if (Number.isInteger(value) && /^-?\d+$/.test(String(value))) return value;
        throw new IdError(field, value);
    }
    if (typeof value !== "string") throw new IdError(field, value);
    const id = value.trim();
    if (id === "") return id;
    if (!WORD.test(id) || (NUMBER_LIKE.test(id) && !PLAIN_NUMBER.test(id))) throw new IdError(field, value);
    return id;
}

/** The list or object a text holds, or undefined: some raw arguments are given as JSON text. */
export function jsonIn(value) {
    if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return undefined;
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

/** What a list argument of a raw call holds, each id in it in its one form. */
function manyIds(value, field, keyed = false) {
    const held = jsonIn(value);
    if (held !== undefined) return JSON.stringify(manyIds(held, field, keyed));
    if (Array.isArray(value)) return value.map((v) => manyIds(v, field));
    if (!value || typeof value !== "object") return oneId(value, field);
    return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
            if (RAW_FIELDS.has(k)) return [k, oneId(v, `${field}.${k}`)];
            if (k === "ids") return [k, manyIds(v, `${field}.${k}`)];
            return [keyed ? oneId(k, field) : k, v];
        }),
    );
}

/**
 * The arguments of a raw read or write with every id in its one form.
 *
 * @param {any} args
 * @returns {any}
 * @throws {IdError}
 */
export function sameRawIds(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) return args;
    const out = { ...args };
    for (const k of RAW_IDS) if (out[k] !== undefined) out[k] = oneId(out[k], k);
    for (const k of RAW_LISTS) if (out[k] !== undefined) out[k] = manyIds(out[k], k, KEYED.has(k));
    return out;
}

/**
 * The input of a tool call with every id in its one form.
 *
 * @param {string} tool
 * @param {any} args
 * @returns {any}
 * @throws {IdError}
 */
export function sameIds(tool, args) {
    if (!args || typeof args !== "object") return args;
    const out = { ...args };
    for (const k of ID_INPUTS) if (out[k] !== undefined) out[k] = oneId(out[k], k);
    for (const k of ID_LIST_INPUTS) if (Array.isArray(out[k])) out[k] = out[k].map((v) => oneId(v, k));
    if (tool === "zalo_read" || tool === "zalo_write") out.args = sameRawIds(out.args);
    return out;
}

/**
 * A conversation id as two of them are compared: as text, without space around it or Zalo's letter for a group.
 *
 * @param {unknown} id
 * @returns {string}
 */
export const conversationKey = (id) =>
    String(id ?? "")
        .trim()
        .replace(/^g(?=\d+$)/i, "");

/**
 * The first step of the tool layer (src/mcp/tool-layer.js): a call goes on with its ids in one form, or is refused.
 *
 * @param {(message: string) => object} err - the tool error reply
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
export function sameIdsMiddleware(err) {
    return {
        id: "same-ids",
        wrap:
            (name, handler) =>
            (args, ...rest) => {
                let same;
                try {
                    same = sameIds(name, args);
                } catch (e) {
                    if (e instanceof IdError) return err(e.message);
                    throw e;
                }
                return handler(same, ...rest);
            },
    };
}
