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
/** Longer than any id: such a text is refused before a pattern reads it. */
const LONGEST = 256;
/** What a number can look like, with or without a group's letter, and the ways an id writes it. */
const NUMBER_LIKE = /^g*[+-]?([.,_]*\d[\d.,_]*(e[+-]?\d+)?|0[xob][\da-f]+)$/i;
const PLAIN_NUMBER = /^(0|-1|g?[1-9]\d*)$/;
/** What a list or an object given as text has, and no id. */
const NOT_IN_ID = /["{}[\]\\]/;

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

/** How the elements of a raw call's list name what they name: field by field, `about` a conversation or a person. */
const MESSAGE = { fields: ["cliMsgIdUndo", "globalMsgId", "cliMsgId"] };
const TOPIC = { bare: true, fields: ["topicId", "id"], loose: true };
/**
 * The arguments of the raw reads and writes that name ids, each in its documented shape:
 * - `one`: one id; `many`: a list of them (one alone is a list of one);
 * - `each`: a list of objects, whose fields named here hold an id (`fields`), a list of them (`lists`) or something
 *   else (`also`, any other when `loose`: the request leaves it out); `bare` ids are taken too;
 * - `byId`: an object by conversation id;
 * - `versions`: a list of `userId_version`.
 *
 * `about` tells the ones that name conversations or people.
 */
const RAW_ARGS = {
    uid: { one: true, about: true },
    threadId: { one: true, about: true },
    tId: { one: true, about: true },
    groupId: { one: true, about: true },
    userId: { one: true, about: true },
    toId: { one: true, about: true },
    toid: { one: true, about: true },
    id: { one: true },
    oaId: { one: true },
    topicId: { one: true },
    msgId: { one: true },
    ids: { many: true },
    oaIds: { many: true },
    groupIds: { many: true, about: true },
    userIds: { many: true, about: true },
    friends: { many: true, about: true },
    groups: { many: true, about: true },
    group: { many: true, about: true },
    oneone: { many: true, about: true },
    conversations: { many: true, about: true },
    add: { many: true, about: true },
    remove: { many: true, about: true },
    versions: { versions: true, about: true },
    items: {
        byId: true,
        each: {
            bare: true,
            fields: ["id", "threadId", "tId"],
            also: ["msgId", "cliMsgId", "localMsgId", "type", "isGroup"],
        },
        about: true,
    },
    queueInfo: { byId: true, about: true },
    data: { each: { fields: ["tId"], lists: ["ids"] }, about: true },
    listRecent: { each: { fields: ["id", "userId"], loose: true }, about: true },
    actions: { each: { fields: ["fromUid", "destId"], also: ["isGroup", "cmi"] }, about: true },
    msgs: { each: MESSAGE },
    topics: { each: TOPIC },
};
/** The calls whose `id` or `ids` are people or conversations (elsewhere: a label's, an effect's). */
const ABOUT_PEOPLE = {
    "mini-profiles": { ids: { many: true, about: true } },
    "friend-context": { ids: { many: true, about: true } },
    "noise-ids": { ids: { many: true, about: true } },
    "profile-extra": { id: { one: true, about: true } },
    "profile-rank": { id: { one: true, about: true } },
};

/** An argument that is not one id. `field` names it. */
export class IdError extends Error {
    constructor(field, value) {
        const said = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
        super(
            `BAD_ID: ${field} is not a numeric Zalo id or another id as this server gives it (got "${said.slice(0, 60)}"); ` +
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
    if (id.length > LONGEST) throw new IdError(field, value);
    if (!WORD.test(id) || NOT_IN_ID.test(id) || (NUMBER_LIKE.test(id) && !PLAIN_NUMBER.test(id)))
        throw new IdError(field, value);
    return id;
}

/** The list or object a text holds, or undefined: some raw arguments are given as JSON text. */
function jsonIn(value) {
    if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return undefined;
    try {
        return JSON.parse(value);
    } catch {
        return undefined;
    }
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isPlain = (v) => v === null || ["string", "number", "boolean", "undefined"].includes(typeof v);
const asList = (v) => (Array.isArray(v) ? v : [v]);

/** An argument in another shape than the documented one. */
class ShapeError extends IdError {
    constructor(field) {
        super(field, "");
        this.message = `BAD_ID: ${field} is not in the shape this call documents (list the calls to see it). Nothing was done.`;
    }
}

/**
 * One argument of a raw call with its ids in their one form. Each id that is about a conversation or a person is
 * handed to `found`.
 */
function rawArg(value, field, shape, found) {
    const id = (v, f = field) => {
        const same = oneId(v, f);
        if (shape.about && same !== undefined && same !== null && same !== "") found(String(same));
        return same;
    };
    if (shape.one) return id(value);
    // A list or an object may be given as JSON text, once.
    const held = jsonIn(value);
    if (held !== undefined) return JSON.stringify(rawArg(held, field, shape, found));
    if (shape.many) return Array.isArray(value) ? value.map((v) => id(v)) : id(value);
    if (shape.versions) {
        for (const v of asList(value)) {
            const m = /^([^_]+)_([\w.-]*)$/.exec(String(v ?? "").trim());
            if (!m) throw new ShapeError(field);
            id(m[1]);
        }
        return Array.isArray(value) ? value.map((v) => String(v).trim()) : String(value).trim();
    }
    if (shape.byId && isObject(value)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            const key = k.trim();
            if (key.length > LONGEST) throw new ShapeError(field);
            if (!/^g?[1-9]\d*$/.test(key)) throw NUMBER_LIKE.test(key) ? new IdError(field, k) : new ShapeError(field);
            if (!isPlain(v) || jsonIn(v) !== undefined || Object.hasOwn(out, key)) throw new ShapeError(field);
            out[id(key)] = v;
        }
        return out;
    }
    const each = shape.each;
    if (!each || !(Array.isArray(value) || (each.bare && isPlain(value)))) throw new ShapeError(field);
    const element = (v) => {
        if (isPlain(v) && each.bare) return id(v);
        if (!isObject(v)) throw new ShapeError(field);
        const out = {};
        for (const [k, x] of Object.entries(v)) {
            if (each.fields.includes(k)) out[k] = id(x, `${field}.${k}`);
            else if (each.lists?.includes(k)) out[k] = asList(x).map((y) => oneId(y, `${field}.${k}`));
            else if (each.loose || (each.also?.includes(k) && isPlain(x))) out[k] = x;
            else throw new ShapeError(`${field}.${k}`);
        }
        if (Object.keys(out).length && !each.fields.some((k) => (out[k] ?? "") !== "")) throw new ShapeError(field);
        return out;
    };
    return Array.isArray(value) ? value.map(element) : element(value);
}

/** Every argument of a raw call that names ids, in its one form; `found` gets the conversations and people. */
function rawArgs(args, name, found) {
    const out = { ...args };
    for (const k of Object.keys(out)) {
        const own = Object.hasOwn(ABOUT_PEOPLE, String(name)) ? ABOUT_PEOPLE[name][k] : undefined;
        const shape = own ?? (Object.hasOwn(RAW_ARGS, k) ? RAW_ARGS[k] : undefined);
        if (shape && out[k] !== undefined && out[k] !== null) out[k] = rawArg(out[k], k, shape, found);
    }
    return out;
}

/**
 * The arguments of a raw read or write with every id in its one form. An argument in another shape than the
 * documented one is refused: nothing would look for the ids in it.
 *
 * @param {any} args
 * @param {string} [name] - the read or write
 * @returns {any}
 * @throws {IdError}
 */
export function sameRawIds(args, name) {
    return isObject(args) ? rawArgs(args, name, () => {}) : args;
}

/**
 * The conversations and people the arguments of a raw read or write name.
 *
 * @param {any} args
 * @param {string} [name] - the read or write
 * @returns {string[]}
 * @throws {IdError}
 */
export function rawPeople(args, name) {
    const out = [];
    if (isObject(args)) rawArgs(args, name, (id) => out.push(id));
    return out;
}

/**
 * The messages the arguments of a raw write name (`msgs`, a list or its JSON text), by Zalo's own id of each.
 *
 * @param {any} args
 * @returns {string[]}
 */
export function rawMessages(args) {
    if (!isObject(args) || args.msgs === undefined || args.msgs === null) return [];
    return asList(jsonIn(args.msgs) ?? args.msgs)
        .map((m) => (isObject(m) ? m.globalMsgId : undefined))
        .filter((v) => v !== undefined && v !== null && v !== "")
        .map(String);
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
    if (tool === "zalo_read" || tool === "zalo_write") out.args = sameRawIds(out.args, out.name);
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
