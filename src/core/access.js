/**
 * Who may do what (the call-based model): a call is the permission. A responder (the Companion, a routed agent, a
 * Zalo Bot's handler) answers a call with the rights the owner's Behaviour rules give the caller; a connection that is
 * not answering a call acts for the owner. This module is pure: the live policy's `routing.access` block, the caller's
 * level, and one decision, {@link decideAccess}, that every tool and list uses.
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
 * (`full` when there is none), wherever that group sits in the list; `default` is the level of a caller no group matches (`read` when unset). Without the block no
 * caller is limited by a level (every level is `full`), as before the call model.
 *
 * This module imports nothing of the engine but the pure ./audience.js: the policy schema (./policy-schema.js) checks
 * the same shape with it.
 */
import { anyLabel, checkLabels, checkWhere, whereMatches } from "./audience.js";

/** The Zalo levels, lowest first. */
export const LEVELS = Object.freeze(["none", "read", "reply", "full"]);
/** `groups` is the older spelling of `everyone` + `where: {kind: "threads"}` (deprecated, still read). */
export const ACCESS_WHO = Object.freeze(["owner", "people", "labels", "everyone", "groups"]);
export const MAX_ACCESS_GROUPS = 100;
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
            (k) => !["id", "who", "users", "phones", "groups", "labels", "where", "level"].includes(k),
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
    // No block: the owner is `full`; anyone else may be answered in the call's own conversation (`reply`) and, by
    // rule 5, reaches nothing beyond it. A stranger's call never opens the account.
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
 * One access decision: may this responder (its open calls) do something that needs `need` in `threadId`?
 *
 * - No open call: the connection acts for the owner, at the owner's level, anywhere (an approved connection simply
 *   works; owner, 2026-12-06).
 * - An open call in `threadId`: the best of those calls' levels there (an owner's call: the owner's level).
 * - Elsewhere, while it has open calls (rule 5): each call limits it to what that caller's rule allows outside the
 *   conversation: an owner's call the owner's level, a `full` caller `full`, anyone else nothing. The lowest wins, so
 *   a customer's call keeps the responder out of every other conversation until it closes. `callId` names the one
 *   call a tool call is made for (only that call counts).
 * - A call at `read` or `none` that is not the owner's is observation (owner, 2026-12-09): it binds nothing outside
 *   its conversation, unless the tool call names it (`callId`).
 * - `threadId` null: something account-wide (a list, a profile, a friend action), "elsewhere" for every call.
 * - Sending to My Documents (`need` reply, `ownChat`) is always allowed: that is telling the owner.
 *
 * @param {object} o
 * @param {Array<{id: string, threadId: string, owner: boolean, level: string, callerId?: string|null,
 *   group?: string|null}>} o.calls - the responder's open calls
 * @param {string|null} [o.callId] - the call the tool call names
 * @param {string|null} o.threadId
 * @param {"read"|"reply"|"full"} o.need
 * @param {string} o.ownerLevel
 * @param {boolean} [o.ownChat] - `threadId` is the account's My Documents
 * @returns {{ok: true, level: string, actingFor: object} | {ok: false, code: string, message: string}}
 */
export function decideAccess({ calls, callId = null, threadId, need, ownerLevel, ownChat = false }) {
    let open = calls ?? [];
    if (callId) {
        const c = open.find((x) => x.id === callId);
        if (!c)
            return {
                ok: false,
                code: "CALL_CLOSED",
                message: `call ${callId} is not open for you (it ended, or it was never yours); nothing was done.`,
            };
        open = [c];
    }
    const levelOf = (c) => (c.owner ? ownerLevel : c.level);
    const actingFor = (c, level) =>
        c
            ? {
                  owner: Boolean(c.owner),
                  callId: c.id,
                  level,
                  group: c.group ?? null,
                  callerId: c.callerId ?? null,
                  threadId: c.threadId,
              }
            : { owner: true, callId: null, level, group: null, callerId: null, threadId: null };
    if (ownChat && need === "reply") return { ok: true, level: "reply", actingFor: actingFor(null, "reply") };
    if (!open.length) {
        if (levelAllows(ownerLevel, need))
            return { ok: true, level: ownerLevel, actingFor: actingFor(null, ownerLevel) };
        return {
            ok: false,
            code: "CALLER_LEVEL",
            message: `the owner's rule (${ownerLevel}) does not allow this; nothing was done.`,
        };
    }
    const t = threadId === null || threadId === undefined ? null : String(threadId);
    const here = t === null ? [] : open.filter((c) => String(c.threadId) === t);
    if (here.length) {
        const best = here.reduce((a, b) => (levelRank(levelOf(b)) > levelRank(levelOf(a)) ? b : a));
        const level = levelOf(best);
        if (levelAllows(level, need)) return { ok: true, level, actingFor: actingFor(best, level) };
        return {
            ok: false,
            code: "CALLER_LEVEL",
            message:
                `the caller's rule here is "${level}", which does not allow this (it needs "${need}"); ` +
                "nothing was done.",
        };
    }
    // A call at read or none is observation: it binds nothing outside its conversation (unless named).
    if (!callId) open = open.filter((c) => c.owner || levelRank(c.level) > levelRank("read"));
    if (!open.length) {
        if (levelAllows(ownerLevel, need))
            return { ok: true, level: ownerLevel, actingFor: actingFor(null, ownerLevel) };
        return {
            ok: false,
            code: "CALLER_LEVEL",
            message: `the owner's rule (${ownerLevel}) does not allow this; nothing was done.`,
        };
    }
    // Rule 5: outside the call's conversation, only what each open caller's rule allows there.
    const outside = (c) => (c.owner ? ownerLevel : c.level === "full" ? "full" : "none");
    const worst = open.reduce((a, b) => (levelRank(outside(b)) < levelRank(outside(a)) ? b : a));
    const level = outside(worst);
    if (levelAllows(level, need)) return { ok: true, level, actingFor: actingFor(worst, level) };
    return {
        ok: false,
        code: "OUTSIDE_CALL",
        message:
            "you are answering a call in another conversation, and that caller's rule does not reach this one; " +
            "nothing was done. Finish the call (zalo_inbox action done) or name the call this is for (callId).",
    };
}
