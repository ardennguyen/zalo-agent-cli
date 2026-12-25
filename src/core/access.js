/**
 * Who may do what: the owner's Behaviour rules, and nothing else (owner, 2026-12-09: no conversation is assigned,
 * claimed or owned; no access exists only while something is open). Every message an agent gets carries its sender's
 * rule result (`call` {level, owner, group, callerId, forMsgId}); a tool call names the message it answers
 * (`forMsgId`) and is decided by that sender's rule. This module is pure: the live policy's `routing.access` block, a
 * caller's level, and one decision, {@link decideAccess}, that every tool and list uses.
 *
 *     "routing": {
 *       "access": {
 *         "groups": [
 *           {"id": "me",  "who": "owner", "level": "full"},
 *           {"id": "g1",  "who": "people", "users": ["1234567"], "phones": ["0901234567"], "level": "reply"},
 *           {"id": "g2",  "who": "labels", "labels": [{"id": "3", "text": "VIP"}], "level": "reply"},
 *           {"id": "g3",  "who": "everyone", "where": {"kind": "threads", "threads": ["7654321"]}, "level": "read"},
 *           {"id": "all", "who": "everyone", "level": "read"}
 *         ],
 *         "default": "read"
 *       }
 *     }
 *
 * The groups are the account's Behaviour groups in order, first match wins. Each asks two questions (./audience.js):
 * **who** wrote it (`owner`, `people`: `users` and `phones`, `labels`: the Zalo label on the sender's DM, `everyone`)
 * and **where** (`where`: `{kind: any | dm | group | threads | labels}`, default `any`). `who: "groups"` (a list of
 * conversations in `groups`) is the older spelling of `who: "everyone"` with `where: {kind: "threads"}`, still read
 * (deprecated). Each group has its Zalo level: `none` (Không), `read` (Chỉ đọc), `reply` (Đọc và trả lời) or
 * `full` (Toàn quyền). The owner always gets the level of the first `owner` group whose `where` takes the conversation
 * (`full` when there is none), wherever that group sits in the list; `default` is the level of a caller no group
 * matches (`read` when unset). Without the block the owner is `full` and anyone else `reply` ({@link callerLevel}).
 * A group other than the owner's may also say how the responders speak to its senders (`voice`: `assistant` or `me`,
 * src/core/routing-policy.js voiceFor); the owner's group takes none (the owner always gets `assistant`).
 *
 * An agent's own powers (./agent-powers.js) narrow the decision further ({@link decideAccess} `work`), never widen it.
 *
 * This module imports nothing of the engine but the pure ./audience.js and ./agent-powers.js: the policy schema (./policy-schema.js) checks
 * the same shape with it.
 */
import { NO_WORK_MESSAGE, NO_WORK_POWER } from "./agent-powers.js";
import { anyLabel, checkLabels, checkWhere, whereMatches } from "./audience.js";

/** The Zalo levels, lowest first. */
export const LEVELS = Object.freeze(["none", "read", "reply", "full"]);
/** `groups` is the older spelling of `everyone` + `where: {kind: "threads"}` (deprecated, still read). */
export const ACCESS_WHO = Object.freeze(["owner", "people", "labels", "everyone", "groups"]);
export const MAX_ACCESS_GROUPS = 100;
/** A group's `voice` (src/core/routing-policy.js VOICES, kept here so this module imports nothing of the engine). */
export const GROUP_VOICES = Object.freeze(["assistant", "me"]);
/** The level of a caller no group matches, when the block sets none ("Mọi người khác" defaults to read). */
export const DEFAULT_LEVEL = "read";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UID = /^[0-9]{1,30}$/;
const CHAT = /^[A-Za-z0-9:._%-]{1,80}$/;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** A level's rank (-1 for anything that is not a level). */
export const levelRank = (l) => LEVELS.indexOf(l);

/** Whether a level allows what `need` needs. */
export const levelAllows = (level, need) => levelRank(level) >= 0 && levelRank(level) >= levelRank(need);

/** The lower of some levels (`none` for none). */
export function lowestLevel(...levels) {
    const ranks = levels.map(levelRank).filter((r) => r >= 0);
    return ranks.length ? LEVELS[Math.min(...ranks)] : "none";
}

/** The higher of some levels (`none` for none). */
export function highestLevel(...levels) {
    const ranks = levels.map(levelRank).filter((r) => r >= 0);
    return ranks.length ? LEVELS[Math.max(...ranks)] : "none";
}

const idList = (v, test, at, max = 5000) => {
    if (v === undefined || v === null) return { value: [] };
    if (!Array.isArray(v) || v.length > max) return { error: `${at} is not a list of at most ${max}` };
    const out = [];
    for (const x of v) {
        const s = String(x ?? "").trim();
        if (!test(s)) return { error: `${at} holds "${s.slice(0, 40)}", which is not an id` };
        out.push(s);
    }
    return { value: [...new Set(out)] };
};

/**
 * Check and normalize a `routing.access` block.
 *
 * @param {unknown} value
 * @returns {{value: {groups: object[], default: string}} | {error: string}}
 */
export function checkAccess(value) {
    if (!isObj(value)) return { error: "is not an object with groups" };
    const extra = Object.keys(value).find((k) => !["groups", "default"].includes(k));
    if (extra) return { error: `has an unknown field "${extra}"` };
    const raw = value.groups ?? [];
    if (!Array.isArray(raw) || raw.length > MAX_ACCESS_GROUPS)
        return { error: `groups is not a list of at most ${MAX_ACCESS_GROUPS}` };
    const groups = [];
    const ids = new Set();
    for (const [i, g] of raw.entries()) {
        const at = `groups[${i}]`;
        if (!isObj(g)) return { error: `${at} is not an object` };
        const bad = Object.keys(g).find(
            (k) => !["id", "who", "users", "phones", "groups", "labels", "where", "level", "voice"].includes(k),
        );
        if (bad) return { error: `${at} has an unknown field "${bad}"` };
        const id = String(g.id ?? "").trim();
        if (!ID.test(id)) return { error: `${at}.id is not 1 to 64 letters, digits, _ or -` };
        if (ids.has(id)) return { error: `${at}.id "${id}" is used twice` };
        const who = String(g.who ?? "");
        if (!ACCESS_WHO.includes(who)) return { error: `${at}.who is not one of ${ACCESS_WHO.join(", ")}` };
        const level = String(g.level ?? "");
        if (!LEVELS.includes(level)) return { error: `${at}.level is not one of ${LEVELS.join(", ")}` };
        const users = idList(g.users, (s) => UID.test(s), `${at}.users`);
        if (users.error) return users;
        const phones = idList(g.phones, (s) => /^\+?\d{8,15}$/.test(s.replace(/[\s.()-]/g, "")), `${at}.phones`, 200);
        if (phones.error) return phones;
        const threads = idList(g.groups, (s) => CHAT.test(s), `${at}.groups`);
        if (threads.error) return threads;
        const labels = checkLabels(g.labels, `${at}.labels`);
        if (labels.error) return labels;
        const where = checkWhere(g.where, `${at}.where`);
        if (where.error) return where;
        if (who === "groups" && where.value.kind !== "any")
            return { error: `${at}: who "groups" takes no where (write who "everyone" with where threads)` };
        // How the responders speak to this group's senders (owner, 2026-12-22): `assistant` or `me`; unset: each
        // responder's own voice. The owner's group has none: the owner always gets `assistant`.
        const voice = g.voice === undefined || g.voice === null ? null : g.voice;
        if (voice !== null && !GROUP_VOICES.includes(voice))
            return { error: `${at}.voice is not one of ${GROUP_VOICES.join(", ")}` };
        ids.add(id);
        groups.push({
            id,
            who,
            level,
            users: users.value,
            phones: [...new Set(phones.value.map((p) => p.replace(/[\s.()-]/g, "")))],
            groups: threads.value,
            labels: labels.value,
            where: where.value,
            ...(voice && who !== "owner" ? { voice } : {}),
        });
    }
    const def = value.default === undefined || value.default === null ? DEFAULT_LEVEL : String(value.default);
    if (!LEVELS.includes(def)) return { error: `default is not one of ${LEVELS.join(", ")}` };
    return { value: { groups, default: def } };
}

/**
 * Whether one group's who and where take a message (the owner's own group aside: see {@link callerLevel}).
 *
 * @param {object} g - one of checkAccess' groups (or the guideline groups, which have the same shape)
 * @param {{owner?: boolean, userId?: string|null, threadId?: string|null, threadType?: string|null,
 *   idsForPhones?: (phones: string[]) => Set<string>, labelsOf?: (threadId: string) => Array<object|string>,
 *   labelIds?: Set<string>|null}} at
 * @returns {boolean}
 */
export function groupMatches(g, at) {
    const uid = at.userId === null || at.userId === undefined ? null : String(at.userId);
    const tid = at.threadId === null || at.threadId === undefined ? null : String(at.threadId);
    // The older `who: "groups"`: everyone, in the listed conversations.
    if (g.who === "groups") return Boolean(tid) && (g.groups ?? []).includes(tid);
    if (!whereMatches(g.where, { ...at, threadId: tid })) return false;
    if (g.who === "everyone") return true;
    if (g.who === "owner") return at.owner === true;
    if (!uid) return false;
    if (g.who === "people") {
        if ((g.users ?? []).includes(uid)) return true;
        return Boolean(g.phones?.length) && typeof at.idsForPhones === "function" && at.idsForPhones(g.phones).has(uid);
    }
    // The Zalo label on the sender's DM (a DM's conversation id is the person's user id).
    if (g.who === "labels") return anyLabel(g.labels, at.labelsOf?.(uid) ?? [], at.labelIds ?? null);
    return false;
}

/**
 * A caller's Behaviour group and level.
 *
 * @param {{groups: object[], default: string}|null} access - checkAccess' value (null: no block: the owner `full`, every other caller `reply`)
 * @param {object} who
 * @param {boolean} who.owner - the caller is the owner (the account itself or one of the owner list's identities)
 * @param {string|null} [who.userId] - the caller (a group message's sender, a DM's peer)
 * @param {string|null} [who.threadId] - the conversation (for `where` and the older `groups`)
 * @param {string|null} [who.threadType] - `dm` or `group` (for `where` `dm` and `group`)
 * @param {(phones: string[]) => Set<string>} [who.idsForPhones] - the ids this account sees for some phone numbers
 * @param {(threadId: string) => Array<object|string>} [who.labelsOf] - a conversation's Zalo labels
 * @param {Set<string>|null} [who.labelIds] - the ids of every Zalo label of the account
 * @returns {{level: string, group: string|null}}
 */
export function callerLevel(
    access,
    { owner, userId = null, threadId = null, threadType = null, idsForPhones, labelsOf, labelIds = null } = {},
) {
    // No block: the owner is `full`; anyone else may be answered in his own conversation (`reply`) and, by rule 5,
    // reaches nothing beyond it. A stranger's message never opens the account.
    if (!access) return { level: owner ? "full" : "reply", group: null };
    const at = { owner: Boolean(owner), userId, threadId, threadType, idsForPhones, labelsOf, labelIds };
    if (owner) {
        // The owner gets the first owner group whose `where` takes the conversation, wherever it sits; none: `full`.
        const g = access.groups.find((x) => x.who === "owner" && groupMatches(x, at));
        return { level: g ? g.level : "full", group: g ? g.id : null };
    }
    for (const g of access.groups) {
        if (g.who === "owner") continue;
        if (groupMatches(g, at)) return { level: g.level, group: g.id };
    }
    return { level: access.default, group: null };
}

/** The owner's level: the `owner` group's, else `full`. */
export const ownerLevelOf = (access) => callerLevel(access, { owner: true }).level;

/**
 * What a connection that is not the owner's (an agent on a server that asks for no token) may do naming no message,
 * outside any conversation (lookups, lists): read only.
 */
export const ACCOUNT_WIDE_LEVEL = "read";

/**
 * One access decision, stateless (owner, 2026-12-09: nothing is assigned, claimed or opened; the Behaviour rules
 * decide). Nothing is remembered between tool calls: the decision comes from the message the tool call answers, the
 * connection, and the rules.
 *
 * - A tool call that names the message it answers (`forMsgId`): that message's sender's rule decides. In the message's
 *   conversation the sender's level (the owner's message: the owner's level). Elsewhere, and for something
 *   account-wide, only what that sender's rule allows outside his conversation (rule 5, the containment): the owner's
 *   level for the owner, `full` for a `full` sender, nothing for anyone else (`OUTSIDE_SENDER_RULE`). A customer's
 *   message never steers an agent into another conversation.
 * - A tool call naming no message from an owner connection (src/mcp/agents.js isOwnerPrincipal: every signed-in
 *   connection, owner 2026-12-10: the owner's own key, any agent's key, any OAuth sign-in he approved, the Companion's
 *   and every routed agent's): the owner, at the owner's level, anywhere, My Documents included.
 * - A tool call naming no message from any other connection (only an agent bound to the `open` credential, a server
 *   that asks for no token): never the owner's rights, and no conversation's content and no send, My Documents
 *   included (`FOR_MSG_REQUIRED`): only account-wide lookups ({@link ACCOUNT_WIDE_LEVEL}) and, for a list of
 *   conversations (`listing`), the names of those whose people's rule ({@link callerLevel} of the conversation,
 *   `ruleOf`) allows reading.
 * - `threadId` null: something account-wide (a list, a profile, a friend action).
 * - Sending to My Documents (`need` reply, `ownChat`) answering a message, or on an owner connection, is always
 *   allowed: that is telling the owner.
 *
 * @param {object} o
 * @param {{msgId: string, threadId: string, owner: boolean, level: string, group?: string|null,
 *   callerId?: string|null}|null} [o.sender] - the rule result of the message the tool call answers
 * @param {boolean} [o.ownerConnection] - the connection is the owner's (it acts as the owner when it names no message)
 * @param {string|null} o.threadId
 * @param {"read"|"reply"|"full"} o.need
 * @param {string} o.ownerLevel
 * @param {((threadId: string) => {level: string, group?: string|null})|null} [o.ruleOf] - the rule for the people in
 *   a conversation (a connection that is not the owner's, naming no message: names in a list only)
 * @param {boolean} [o.ownChat] - `threadId` is the account's My Documents
 * @param {boolean} [o.listing] - a list of conversations is filtered (names only, no content)
 * @param {boolean} [o.work] - false: the caller is an agent whose `work` power is off (./agent-powers.js). It gets what
 *   the decision above gives and, of that, only what it would get as a connection that is not the owner's, with the
 *   message it names counted as no owner's and at `reply` at most: its conversation only, and never the owner's rights
 *   (`actingFor.owner` false). What only the power would allow is refused `NO_WORK_POWER`
 * @param {boolean} [o.reached] - with `work` false: whether the message named is of a conversation routed to the agent
 * @returns {{ok: true, level: string, actingFor: object} | {ok: false, code: string, message: string}}
 */
export function decideAccess({ work = true, reached = true, ...o }) {
    const base = decide(o);
    if (work || !base.ok) return base;
    const refused = { ok: false, code: NO_WORK_POWER, message: NO_WORK_MESSAGE };
    const s = o.sender ?? null;
    if (s && !reached) return refused;
    const capped = decide({
        ...o,
        ownerConnection: false,
        sender: s && { ...s, owner: false, level: lowestLevel(s.owner ? o.ownerLevel : s.level, "reply") },
    });
    return capped.ok ? capped : refused;
}

/** {@link decideAccess} by the message, the connection and the rules alone. */
function decide({
    sender = null,
    ownerConnection = true,
    threadId,
    need,
    ownerLevel,
    ruleOf = null,
    ownChat = false,
    listing = false,
}) {
    const forMsgRequired = () => ({
        ok: false,
        code: "FOR_MSG_REQUIRED",
        message:
            "this connection is not signed in (the server asks for no token): name the message you are answering " +
            "(forMsgId). Without it it may only look things up; nothing was done.",
    });
    const t = threadId === null || threadId === undefined ? null : String(threadId);
    const actingFor = (level, { owner, group = null, callerId = null, thread = null } = {}) => ({
        owner: Boolean(owner),
        // Kept one release for receivers written for the calls of 3.9 to 3.11: always null now.
        callId: null,
        forMsgId: sender ? String(sender.msgId) : null,
        level,
        group,
        callerId,
        threadId: thread,
    });
    const ofSender = (level) =>
        actingFor(level, {
            owner: sender.owner,
            group: sender.group ?? null,
            callerId: sender.callerId ?? null,
            thread: String(sender.threadId),
        });
    // My Documents: answering a message, or on an owner connection, a send there is telling the owner.
    if (ownChat && need === "reply" && (sender || ownerConnection))
        return {
            ok: true,
            level: "reply",
            actingFor: sender ? ofSender("reply") : actingFor("reply", { owner: true }),
        };
    if (sender) {
        const here = t !== null && t === String(sender.threadId);
        if (here) {
            const level = sender.owner ? ownerLevel : sender.level;
            if (levelAllows(level, need)) return { ok: true, level, actingFor: ofSender(level) };
            return {
                ok: false,
                code: "CALLER_LEVEL",
                message:
                    `the sender's rule here is "${level}", which does not allow this (it needs "${need}"); ` +
                    "nothing was done.",
            };
        }
        // Rule 5: outside the message's conversation, only what its sender's rule allows there.
        const level = sender.owner ? ownerLevel : sender.level === "full" ? "full" : "none";
        if (levelAllows(level, need)) return { ok: true, level, actingFor: ofSender(level) };
        return {
            ok: false,
            code: "OUTSIDE_SENDER_RULE",
            message:
                `you are answering message ${sender.msgId} in another conversation, and its sender's rule does not ` +
                "reach this one; nothing was done. While you answer that message, work in its conversation only.",
        };
    }
    if (ownerConnection) {
        if (levelAllows(ownerLevel, need))
            return { ok: true, level: ownerLevel, actingFor: actingFor(ownerLevel, { owner: true }) };
        return {
            ok: false,
            code: "CALLER_LEVEL",
            message: `the owner's rule (${ownerLevel}) does not allow this; nothing was done.`,
        };
    }
    // A connection that is not the owner's (an agent on a server that asks for no token) naming no message: account-wide
    // lookups, and the names of the conversations the rules let it read (`listing`); no conversation's content and no
    // send, since nothing shows the owner approved it.
    if (t === null) {
        if (levelAllows(ACCOUNT_WIDE_LEVEL, need))
            return { ok: true, level: ACCOUNT_WIDE_LEVEL, actingFor: actingFor(ACCOUNT_WIDE_LEVEL, { owner: false }) };
        return forMsgRequired();
    }
    if (!listing || !levelAllows("read", need)) return forMsgRequired();
    const rule = (typeof ruleOf === "function" ? ruleOf(t) : null) ?? { level: "none", group: null };
    if (levelAllows(rule.level, need))
        return {
            ok: true,
            level: rule.level,
            actingFor: actingFor(rule.level, { owner: false, group: rule.group ?? null, thread: t }),
        };
    return {
        ok: false,
        code: "CALLER_LEVEL",
        message:
            `the owner's Behaviour rule for the people in this conversation is "${rule.level}", which does not allow ` +
            `this (it needs "${need}"); nothing was done.`,
    };
}
