/**
 * Auto-reply rules, as `auto-reply` (src/commands/auto-reply.js) and the MCP tool `zalo_auto_reply` list, create and
 * change them.
 *
 * Whom a rule answers is Zalo's `scope`: 0 everyone, 1 strangers, 2 only the friends chosen, 3 friends except the ones
 * chosen. Zalo has no code for "all friends": it is 3 with nobody left out, which Zalo's own screen saves too. An update
 * replaces the whole rule, so {@link updateAutoReplyRule} reads it first and sends back what was not given.
 */

import { assertWithin } from "./account-limits.js";

/** One year in milliseconds — the default window for an open-ended rule. */
const DEFAULT_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * Resolve the {startTime, endTime} window for an auto-reply rule.
 *
 * These used to default to 0/0, which Zalo rejects outright with
 * "Tham số không hợp lệ" — so `auto-reply create` could never succeed on
 * its defaults. Zalo treats the pair as a real active window, so an unset
 * start means "from now" and an unset end means "no foreseeable end",
 * expressed as a far-future timestamp rather than 0.
 *
 * @param {{start?: number, end?: number}} opts
 * @returns {{startTime: number, endTime: number}}
 */
export function activeWindow(opts) {
    const startTime = Number.isFinite(opts.start) && opts.start > 0 ? opts.start : Date.now();
    const endTime = Number.isFinite(opts.end) && opts.end > 0 ? opts.end : startTime + DEFAULT_WINDOW_MS;
    return { startTime, endTime };
}

/** Who a rule answers, by name: Zalo's `scope` codes. `friends` is every friend: "friends except", with nobody named. */
export const AUTO_REPLY_SCOPES = Object.freeze({
    all: 0,
    friends: 3,
    strangers: 1,
    friends_include: 2,
    friends_except: 3,
});

/** Zalo's `scope` for a rule that answers only the people named, and for one that answers friends except them. */
const INCLUDE = AUTO_REPLY_SCOPES.friends_include;
const EXCEPT = AUTO_REPLY_SCOPES.friends_except;

const SCOPE_WORDS = Object.keys(AUTO_REPLY_SCOPES).join(", ");

/**
 * Whom a stored rule answers, in words: `all`, `strangers`, `friends`, `friends_include`, `friends_except`, or null for
 * a scope this client does not know.
 *
 * @param {{scope?: number, uids?: string[]}|null|undefined} rule
 * @returns {string|null}
 */
export function audienceOf(rule) {
    const scope = rule?.scope;
    if (scope === undefined || scope === null) return null;
    if (Number(scope) === EXCEPT) return rule.uids?.length ? "friends_except" : "friends";
    return Object.keys(AUTO_REPLY_SCOPES).find((word) => AUTO_REPLY_SCOPES[word] === Number(scope)) ?? null;
}

/**
 * `getAutoReplyList()` with each rule's audience in words (`audience`); Zalo's own fields, the number in `scope` too,
 * stay as they came.
 *
 * @param {object|null|undefined} reply
 * @returns {object|null|undefined}
 */
export function describeAutoReplies(reply) {
    if (!Array.isArray(reply?.item)) return reply;
    return { ...reply, item: reply.item.map((r) => ({ ...r, audience: audienceOf(r) })) };
}

/**
 * The scope and people to send.
 *
 * @param {string|number|undefined} scope - a word of {@link AUTO_REPLY_SCOPES}, or Zalo's number
 * @param {string[]|undefined} userIds
 * @param {{scope: number, uids: string[]}} [stored] - the rule being changed
 * @returns {{scope: number, uids: string[]}}
 * @throws {Error} for a scope that is not known, or one that does not fit the people named
 */
function audienceToSend(scope, userIds, stored) {
    const uids = userIds?.map(String).filter(Boolean);
    let code;
    if (scope === undefined) {
        if (!stored) {
            // People named and no scope: the rule is for them, never for everyone.
            code = uids?.length ? INCLUDE : AUTO_REPLY_SCOPES.all;
        } else if (uids && stored.scope !== INCLUDE && stored.scope !== EXCEPT) {
            throw new Error(
                "This rule answers no chosen people: with user ids also give the scope, friends_include (only them) or " +
                    "friends_except (every friend but them).",
            );
        } else code = stored.scope;
    } else if (typeof scope === "string" && Object.hasOwn(AUTO_REPLY_SCOPES, scope)) {
        code = AUTO_REPLY_SCOPES[scope];
        if (scope === "friends" && uids?.length) {
            throw new Error(
                "Scope friends is every friend. With user ids use friends_include (only them) or friends_except (every " +
                    "friend but them).",
            );
        }
        if (scope === "friends") return { scope: code, uids: [] };
    } else {
        code = /^[0-3]$/.test(String(scope)) ? Number(scope) : NaN;
        if (Number.isNaN(code))
            throw new Error(`Unknown scope: ${scope}. Use ${SCOPE_WORDS}, or Zalo's number 0 to 3.`);
    }
    if (code !== INCLUDE && code !== EXCEPT) {
        if (uids?.length) {
            throw new Error("User ids go only with scope friends_include or friends_except.");
        }
        return { scope: code, uids: [] };
    }
    const people = uids ?? (stored?.scope === code ? stored.uids : []);
    if (code === INCLUDE && !people.length) {
        throw new Error("Scope friends_include needs the user ids of the friends to answer.");
    }
    if (scope === "friends_except" && !people.length) {
        throw new Error("Scope friends_except needs the user ids to leave out; for every friend use scope friends.");
    }
    return { scope: code, uids: people };
}

/** The reply text as Zalo saves it: trimmed, never empty. */
function replyText(content) {
    const text = String(content ?? "").trim();
    if (!text) throw new Error("The auto-reply text is empty.");
    return text;
}

/** Refuse a window that ends before it starts. */
function checkedWindow({ startTime, endTime }) {
    if (endTime <= startTime) throw new Error("The rule's end must be after its start.");
    return { startTime, endTime };
}

/**
 * What a caller may give for a rule.
 *
 * @typedef {object} RuleInput
 * @property {string} [content]
 * @property {boolean} [enabled]
 * @property {number} [startTime] - epoch ms
 * @property {number} [endTime] - epoch ms
 * @property {string|number} [scope] - a word of {@link AUTO_REPLY_SCOPES}, or Zalo's number
 * @property {string[]} [userIds]
 */

/**
 * Create a rule: on, for everyone, from now for a year, unless the input says otherwise.
 *
 * @param {object} api - logged-in session
 * @param {RuleInput} input
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} before any request, for an empty text or an audience that does not hold together
 */
export async function createAutoReplyRule(api, input) {
    const rule = {
        content: replyText(input.content),
        isEnable: input.enabled ?? true,
        ...checkedWindow(activeWindow({ start: input.startTime, end: input.endTime })),
        ...audienceToSend(input.scope, input.userIds),
    };
    assertWithin(api, { autoReplyPeople: input.userIds });
    return api.createAutoReply(rule);
}

/**
 * Change a rule. Zalo's update replaces the whole rule, so the rule is read first and everything not given is sent back
 * as it is: on or off, window, days, audience, text.
 *
 * @param {object} api - logged-in session
 * @param {string|number} id
 * @param {RuleInput} input
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} when nothing is given, or the rule cannot be read whole: nothing is changed then
 */
export async function updateAutoReplyRule(api, id, input) {
    const fields = ["content", "enabled", "startTime", "endTime", "scope", "userIds"];
    if (fields.every((k) => input[k] === undefined)) throw new Error("Nothing to change: give at least one field.");
    assertWithin(api, { autoReplyPeople: input.userIds });
    let rules;
    try {
        rules = (await api.getAutoReplyList())?.item;
    } catch (e) {
        throw new Error(`The rule could not be read first, so nothing was changed: ${e.message}`, { cause: e });
    }
    if (!Array.isArray(rules)) throw new Error("The rule could not be read first, so nothing was changed.");
    const rule = rules.find((r) => String(r?.id) === String(id));
    if (!rule) throw new Error(`No auto-reply rule with id ${id}; the list shows them.`);

    const kept = (value, stored, name) => {
        if (value !== undefined) return value;
        if (stored === undefined || stored === null) {
            throw new Error(`Zalo's answer does not say the rule's ${name}, so nothing was changed: give it too.`);
        }
        return stored;
    };
    return api.updateAutoReply({
        id: Number(id),
        content: replyText(kept(input.content, rule.content, "text")),
        isEnable: Boolean(kept(input.enabled, rule.enable, "on or off state")),
        ...checkedWindow({
            startTime: Number(kept(input.startTime || undefined, rule.startTime, "start")),
            endTime: Number(kept(input.endTime || undefined, rule.endTime, "end")),
        }),
        ...(Array.isArray(rule.recurrence) && rule.recurrence.length && { recurrence: rule.recurrence }),
        ...audienceToSend(input.scope, input.userIds, {
            scope: Number(input.scope === undefined ? kept(undefined, rule.scope, "audience") : rule.scope),
            uids: (rule.uids ?? []).map(String),
        }),
    });
}
