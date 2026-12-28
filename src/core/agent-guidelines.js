/**
 * The account owner's guidelines for the agents bound to the account (the Companion Router's routed agents): what
 * the live policy's `routing.guidelines` holds, which of them apply to one agent in one conversation, and the short
 * section of the MCP instructions an agent gets on connect. Also `routing.briefAgents`: the agents the owner lets read a
 * conversation's Chat history brief (`zalo_inbox` `brief`).
 *
 *     "guidelines": {
 *       "items": [
 *         {"id": "r1", "title": "Tone", "text": "Answer in short sentences.", "scope": "all"},
 *         {"id": "r2", "title": "Dev only", "text": "…", "scope": "agent:dev"},
 *         {"id": "r3", "title": "Customers", "text": "…", "scope": "group:g1"},
 *         {"id": "r4", "title": "This chat", "text": "…", "scope": "chat:1234567", "routed": false},
 *         {"id": "r5", "title": "Wholesale", "text": "…",
 *          "scope": {"who": {"kind": "labels", "labels": [{"id": "3", "text": "Wholesale"}]}, "where": {"kind": "dm"}}}
 *       ],
 *       "groups": [
 *         {"id": "g0", "who": "owner"},
 *         {"id": "g1", "who": "people", "users": ["1234567"], "phones": ["0901234567"]},
 *         {"id": "g2", "who": "everyone", "where": {"kind": "threads", "threads": ["7654321"]}},
 *         {"id": "g3", "who": "everyone"}
 *       ],
 *       "instructionsMax": 4000
 *     }
 *
 * Scopes: `all` (the whole account), `agents` (every routed agent), `agent:<slug>` (one agent), `chat:<conversation id>`,
 * `group:<permission group id>`, and an audience object `{who, where}` (./audience.js): `who` `{kind: owner | people |
 * labels | everyone, users?, phones?, labels?}` (default everyone), `where` `{kind: any | dm | group | threads |
 * labels, threads?, labels?}` (default any). `routed: false` keeps an `all`, `chat`, `group` or audience guideline from
 * the routed agents (it is the assistant's own). `except` (4.10.0): the conversations (ids, at most 200) a guideline of
 * any scope but `chat:` is not used in, the owner's own requests there included. `groups` are the account's permission groups in order, the same shape
 * as the `routing.access` groups without a level: the first that matches a conversation is its group, as the assistant
 * matches its senders.
 *
 * **Order (I3, the same in the engine and the Companion; docs/guideline-order.fixtures.json):** narrowest first, the
 * list's order within a level: a triggered guideline, a task's, a conversation's (`chat:`, `where` threads), a person's
 * or a label's (`who` owner, people or labels, `where` labels), a permission group's (`group:`), one agent's
 * (`agent:`), then every agent's and the whole account's (`agents`, `all`, an audience of everyone in every
 * conversation, every DM or every group). A cut keeps whole guidelines in that order while they fit, so the broadest
 * go first.
 *
 * This module imports nothing of the engine but the pure ./access.js and ./audience.js: the policy schema
 * (./policy-schema.js) checks the same shape with it.
 */
import { createHash } from "node:crypto";
import { groupMatches } from "./access.js";
import { checkLabels, checkWhere, whereMatches } from "./audience.js";

export const MAX_GUIDELINES = 400;
export const MAX_GUIDELINE_GROUPS = 100;
export const MAX_GUIDELINE_TEXT = 65_536;
export const MAX_GUIDELINES_TOTAL = 1_048_576;
export const MAX_BRIEF_AGENTS = 50;
/** The most conversations one guideline is left out of. */
export const MAX_EXCEPT = 200;
/** The cap of the guidelines section of an agent's MCP instructions when the policy sets none (characters). */
export const DEFAULT_INSTRUCTIONS_MAX = 4000;
export const INSTRUCTIONS_MAX_RANGE = Object.freeze([500, 16_000]);
/** `groups` is the older spelling of `everyone` + `where: {kind: "threads"}` (deprecated, still read). */
export const GROUP_WHO = Object.freeze(["owner", "people", "labels", "everyone", "groups"]);
/** An audience scope's `who` kinds. */
export const SCOPE_WHO = Object.freeze(["owner", "people", "labels", "everyone"]);
/** The precedence levels, narrowest first (I3). The engine has no task guidelines: `task` is the Companion's. */
export const GUIDELINE_LEVELS = Object.freeze(["triggered", "task", "chat", "person", "group", "agent", "all"]);

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG = /^[a-z][a-z0-9-]{0,23}$/;
const CHAT = /^[A-Za-z0-9:._%-]{1,80}$/;
const UID = /^[0-9]{1,30}$/;
const TITLE_MAX = 200;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const printable = (text) => [...text].every((c) => c.codePointAt(0) >= 32 && c.codePointAt(0) !== 127);
const phoneOf = (p) => p.replace(/[\s.()-]/g, "");
const PHONE_OK = (s) => /^\+?\d{8,15}$/.test(phoneOf(s));

/**
 * Check one scope written as a string.
 *
 * @param {unknown} raw
 * @returns {string|null} the scope, or null when it is none of the five
 */
export function checkScope(raw) {
    if (isObj(raw)) return null;
    const s = String(raw ?? "").trim();
    if (s === "all" || s === "agents") return s;
    if (s.startsWith("agent:") && SLUG.test(s.slice(6))) return s;
    if (s.startsWith("chat:") && CHAT.test(s.slice(5))) return s;
    if (s.startsWith("group:") && ID.test(s.slice(6))) return s;
    return null;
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
 * Check an audience scope `{who, where}`. `who` may be a kind alone (`"owner"`); left out it is everyone, and `where`
 * left out is any conversation.
 *
 * @param {unknown} raw
 * @param {string} at
 * @returns {{value: {who: object, where: object}} | {error: string}}
 */
export function checkAudienceScope(raw, at) {
    if (!isObj(raw)) return { error: `${at} is not an object {who, where}` };
    const bad = Object.keys(raw).find((k) => !["who", "where"].includes(k));
    if (bad) return { error: `${at} has an unknown field "${bad}"` };
    const w = raw.who === undefined || raw.who === null ? { kind: "everyone" } : raw.who;
    const who = typeof w === "string" ? { kind: w } : w;
    if (!isObj(who)) return { error: `${at}.who is not an object {kind, users?, phones?, labels?}` };
    const wbad = Object.keys(who).find((k) => !["kind", "users", "phones", "labels"].includes(k));
    if (wbad) return { error: `${at}.who has an unknown field "${wbad}"` };
    const kind = String(who.kind ?? "");
    if (!SCOPE_WHO.includes(kind)) return { error: `${at}.who.kind is not one of ${SCOPE_WHO.join(", ")}` };
    let whoOut = { kind };
    if (kind === "people") {
        const users = idList(who.users, (s) => UID.test(s), `${at}.who.users`);
        if (users.error) return users;
        const phones = idList(who.phones, PHONE_OK, `${at}.who.phones`, 200);
        if (phones.error) return phones;
        whoOut = { kind, users: users.value, phones: [...new Set(phones.value.map(phoneOf))] };
    } else if (kind === "labels") {
        const labels = checkLabels(who.labels, `${at}.who.labels`);
        if (labels.error) return labels;
        whoOut = { kind, labels: labels.value };
    } else if (who.users !== undefined || who.phones !== undefined || who.labels !== undefined)
        return { error: `${at}.who: ${kind} takes no users, phones or labels` };
    const where = checkWhere(raw.where, `${at}.where`);
    if (where.error) return where;
    return { value: { who: whoOut, where: where.value } };
}

/**
 * The precedence level of a guideline's scope (I3): one of {@link GUIDELINE_LEVELS} but `triggered` (that one comes
 * from the message, not the scope) and `task` (the Companion's).
 *
 * @param {string|{who: object, where: object}} scope
 * @returns {string}
 */
export function scopeLevel(scope) {
    if (isObj(scope)) {
        const who = scope.who?.kind ?? "everyone";
        const where = scope.where?.kind ?? "any";
        if (where === "threads") return "chat";
        if (who !== "everyone" || where === "labels") return "person";
        return "all";
    }
    const s = String(scope ?? "");
    if (s.startsWith("chat:")) return "chat";
    if (s.startsWith("group:")) return "group";
    if (s.startsWith("agent:")) return "agent";
    return "all";
}

/**
 * Check and normalize a `routing.guidelines` block. Every field but an item's `id`, `title`, `text` and `scope` has a
 * default, filled in here.
 *
 * @param {unknown} value
 * @returns {{value: {items: object[], groups: object[], instructionsMax: number}} | {error: string}}
 */
export function checkGuidelines(value) {
    if (!isObj(value)) return { error: "is not an object with items and groups" };
    const extra = Object.keys(value).find((k) => !["items", "groups", "instructionsMax"].includes(k));
    if (extra) return { error: `has an unknown field "${extra}"` };
    const rawItems = value.items ?? [];
    if (!Array.isArray(rawItems) || rawItems.length > MAX_GUIDELINES)
        return { error: `items is not a list of at most ${MAX_GUIDELINES}` };
    const items = [];
    const ids = new Set();
    let total = 0;
    for (const [i, g] of rawItems.entries()) {
        const at = `items[${i}]`;
        if (!isObj(g)) return { error: `${at} is not an object` };
        const bad = Object.keys(g).find((k) => !["id", "title", "text", "scope", "routed", "except"].includes(k));
        if (bad) return { error: `${at} has an unknown field "${bad}"` };
        const id = String(g.id ?? "").trim();
        if (!ID.test(id)) return { error: `${at}.id is not 1 to 64 letters, digits, _ or -` };
        if (ids.has(id)) return { error: `${at}.id "${id}" is used twice` };
        const title = String(g.title ?? "").trim();
        if (!title || title.length > TITLE_MAX || !printable(title))
            return { error: `${at}.title is not 1 to ${TITLE_MAX} printable characters` };
        const text = typeof g.text === "string" ? g.text.trim() : "";
        if (!text || text.length > MAX_GUIDELINE_TEXT)
            return { error: `${at}.text is not 1 to ${MAX_GUIDELINE_TEXT} characters` };
        let scope;
        if (isObj(g.scope)) {
            const a = checkAudienceScope(g.scope, `${at}.scope`);
            if (a.error) return a;
            scope = a.value;
        } else scope = checkScope(g.scope);
        if (!scope)
            return {
                error:
                    `${at}.scope is not all, agents, agent:<slug>, chat:<conversation id>, ` +
                    "group:<permission group id> or an audience {who, where}",
            };
        if (g.routed !== undefined && typeof g.routed !== "boolean")
            return { error: `${at}.routed is not true or false` };
        if (g.routed === false && typeof scope === "string" && (scope === "agents" || scope.startsWith("agent:")))
            return { error: `${at}.routed is false on a scope that is only for routed agents` };
        const except = idList(g.except, (s) => CHAT.test(s), `${at}.except`, MAX_EXCEPT);
        if (except.error) return except;
        if (except.value.length && typeof scope === "string" && scope.startsWith("chat:"))
            return { error: `${at}.except is on a guideline of one conversation` };
        total += text.length;
        if (total > MAX_GUIDELINES_TOTAL)
            return { error: `the guidelines' text is more than ${MAX_GUIDELINES_TOTAL} characters in all` };
        ids.add(id);
        items.push({
            id,
            title,
            text,
            scope,
            routed: g.routed !== false,
            ...(except.value.length ? { except: except.value } : {}),
        });
    }
    const rawGroups = value.groups ?? [];
    if (!Array.isArray(rawGroups) || rawGroups.length > MAX_GUIDELINE_GROUPS)
        return { error: `groups is not a list of at most ${MAX_GUIDELINE_GROUPS}` };
    const groups = [];
    const gids = new Set();
    for (const [i, g] of rawGroups.entries()) {
        const at = `groups[${i}]`;
        if (!isObj(g)) return { error: `${at} is not an object` };
        const bad = Object.keys(g).find(
            (k) => !["id", "who", "users", "phones", "groups", "labels", "where"].includes(k),
        );
        if (bad) return { error: `${at} has an unknown field "${bad}"` };
        const id = String(g.id ?? "").trim();
        if (!ID.test(id)) return { error: `${at}.id is not 1 to 64 letters, digits, _ or -` };
        if (gids.has(id)) return { error: `${at}.id "${id}" is used twice` };
        const who = String(g.who ?? "");
        if (!GROUP_WHO.includes(who)) return { error: `${at}.who is not one of ${GROUP_WHO.join(", ")}` };
        const users = idList(g.users, (s) => UID.test(s), `${at}.users`);
        if (users.error) return users;
        const phones = idList(g.phones, PHONE_OK, `${at}.phones`, 200);
        if (phones.error) return phones;
        const threads = idList(g.groups, (s) => CHAT.test(s), `${at}.groups`);
        if (threads.error) return threads;
        const labels = checkLabels(g.labels, `${at}.labels`);
        if (labels.error) return labels;
        const where = checkWhere(g.where, `${at}.where`);
        if (where.error) return where;
        if (who === "groups" && where.value.kind !== "any")
            return { error: `${at}: who "groups" takes no where (write who "everyone" with where threads)` };
        gids.add(id);
        groups.push({
            id,
            who,
            users: users.value,
            phones: [...new Set(phones.value.map(phoneOf))],
            groups: threads.value,
            labels: labels.value,
            where: where.value,
        });
    }
    let instructionsMax = DEFAULT_INSTRUCTIONS_MAX;
    if (value.instructionsMax !== undefined && value.instructionsMax !== null) {
        const [lo, hi] = INSTRUCTIONS_MAX_RANGE;
        if (!Number.isInteger(value.instructionsMax) || value.instructionsMax < lo || value.instructionsMax > hi)
            return { error: `instructionsMax is not a whole number from ${lo} to ${hi}` };
        instructionsMax = value.instructionsMax;
    }
    return { value: { items, groups, instructionsMax } };
}

/**
 * Check a `routing.briefAgents` list: the agents that may read a conversation's Chat history brief.
 *
 * @param {unknown} value
 * @returns {{value: string[]} | {error: string}}
 */
export function checkBriefAgents(value) {
    if (!Array.isArray(value) || value.length > MAX_BRIEF_AGENTS)
        return { error: `is not a list of at most ${MAX_BRIEF_AGENTS} agent slugs` };
    const out = [];
    for (const v of value) {
        const s = String(v ?? "").trim();
        if (!SLUG.test(s)) return { error: `holds "${s.slice(0, 30)}", which is not an agent slug` };
        out.push(s);
    }
    return { value: [...new Set(out)] };
}

/** No guidelines: what an account without the key has. */
export const NO_GUIDELINES = Object.freeze({
    items: Object.freeze([]),
    groups: Object.freeze([]),
    instructionsMax: DEFAULT_INSTRUCTIONS_MAX,
});

/**
 * The permission group of a conversation: the first of `groups` that matches.
 *
 * @param {object[]} groups
 * @param {{userId?: string|null, groupId?: string|null, threadType?: string|null,
 *   isOwner?: (userId: string) => boolean, idsForPhones?: (phones: string[]) => Set<string>,
 *   labelsOf?: (threadId: string) => Array<object|string>, labelIds?: Set<string>|null}} who - `userId`: the sender (or
 *   the DM peer); `groupId`: the conversation; `threadType`: `dm` or `group`
 * @returns {string|null} the group's id
 */
export function permissionGroupOf(
    groups,
    {
        userId = null,
        groupId = null,
        threadType = null,
        isOwner = () => false,
        idsForPhones,
        labelsOf,
        labelIds = null,
    } = {},
) {
    const uid = userId === null || userId === undefined ? null : String(userId);
    const at = {
        owner: Boolean(uid) && isOwner(uid) === true,
        userId: uid,
        threadId: groupId,
        threadType,
        idsForPhones,
        labelsOf,
        labelIds,
    };
    for (const g of groups ?? []) if (groupMatches(g, at)) return g.id;
    return null;
}

/**
 * Cut an ordered list of guidelines to a budget: whole guidelines, in order, each kept while it fits what is left; one
 * that does not fit is left out and the next is tried. With the list narrowest first, the broadest go first (I3).
 *
 * @template T
 * @param {T[]} list - in order (narrowest first)
 * @param {number} max - the budget
 * @param {(g: T) => number} sizeOf - one guideline's cost in the budget's unit
 * @returns {{kept: T[], left: T[], used: number}}
 */
export function cutGuidelines(list, max, sizeOf) {
    const kept = [];
    const left = [];
    let used = 0;
    for (const g of list) {
        const n = sizeOf(g);
        if (used + n > max) {
            left.push(g);
            continue;
        }
        kept.push(g);
        used += n;
    }
    return { kept, left, used };
}

/**
 * The guidelines that apply to one agent, narrowest first (I3: triggered, conversation, person or label, permission
 * group, the agent's own, every agent's and the account's), each level in the policy's order. Without a conversation:
 * the account-wide and agent ones. The assistant itself (an agent of kind `companion`) gets none here: its rules come
 * with its own settings.
 *
 * **The owner's own request (`owner`, owner 2026-12-08: "all guidelines should be applied to Me")** gets every
 * guideline whatever its who, where, permission group or label scope: only another agent's (`agent:<slug>`) and the
 * assistant's own (`routed: false`) stay out. They come in three tiers, each narrowest first: what reaches the
 * conversation (as for any writer, and every guideline whose `where` names this conversation, by id or label), then
 * what reaches the conversation's other person (a DM's peer, with the permission group that person matches), then the
 * rest. A cut so drops the rest first.
 *
 * @param {{items: object[], groups: object[]}} guidelines - checkGuidelines' value
 * @param {{slug: string, kind?: string}|null} agent
 * @param {object} [where]
 * @param {string|null} [where.threadId]
 * @param {string|null} [where.group] - the conversation's permission group
 * @param {string|null} [where.threadType] - `dm` or `group`
 * @param {string|null} [where.senderId] - the sender (left out: a DM's other person)
 * @param {boolean} [where.owner] - the sender is the owner
 * @param {(phones: string[]) => Set<string>} [where.idsForPhones]
 * @param {(threadId: string) => Array<object|string>} [where.labelsOf] - a conversation's Zalo labels
 * @param {Set<string>|null} [where.labelIds] - the ids of every Zalo label of the account
 * @param {string[]} [where.triggered] - the ids of the guidelines a trigger named for this message (ranked first)
 * @returns {object[]}
 */
export function guidelinesFor(
    guidelines,
    agent,
    {
        threadId = null,
        group = null,
        threadType = null,
        senderId = null,
        owner = false,
        idsForPhones,
        labelsOf,
        labelIds = null,
        triggered = [],
    } = {},
) {
    if (!agent || agent.kind === "companion" || !guidelines?.items?.length) return [];
    const thread = threadId === null || threadId === undefined ? null : String(threadId);
    const userId =
        senderId !== null && senderId !== undefined ? String(senderId) : threadType !== "group" ? thread : null;
    const at = { owner: owner === true, userId, threadId: thread, threadType, idsForPhones, labelsOf, labelIds };
    /** Whether a guideline's scope reaches a writer (`at`) in this conversation, in permission group `grp`. */
    const reaches = (g, w, grp) => {
        if (isObj(g.scope)) return groupMatches({ ...g.scope.who, who: g.scope.who.kind, where: g.scope.where }, w);
        if (g.scope === "all") return true;
        if (g.scope.startsWith("chat:")) return thread !== null && g.scope.slice(5) === thread;
        if (g.scope.startsWith("group:")) return grp !== null && grp !== undefined && g.scope.slice(6) === grp;
        return false;
    };
    /** Whether a guideline is bound to an agent or a runtime: then the owner's request does not widen it. */
    const bound = (g) => g.scope === "agents" || (typeof g.scope === "string" && g.scope.startsWith("agent:"));
    const applies = (g) => {
        if (thread !== null && g.except?.includes(thread)) return false;
        if (g.scope === "agents") return true;
        if (typeof g.scope === "string" && g.scope.startsWith("agent:")) return g.scope.slice(6) === agent.slug;
        if (!g.routed) return false;
        return at.owner || reaches(g, at, group);
    };
    // The owner's tiers: 0 this conversation's, 1 its other person's, 2 the rest.
    const peer = at.owner && threadType === "dm" && thread !== null && thread !== userId ? thread : null;
    const peerAt = peer === null ? null : { ...at, owner: false, userId: peer };
    const peerGroup =
        peerAt === null
            ? null
            : permissionGroupOf(guidelines.groups ?? [], {
                  userId: peer,
                  groupId: thread,
                  threadType,
                  idsForPhones,
                  labelsOf,
                  labelIds,
              });
    const tier = (g) => {
        if (!at.owner || bound(g) || reaches(g, at, group)) return 0;
        const w = isObj(g.scope) ? g.scope.where : null;
        if (thread !== null && (w?.kind === "threads" || w?.kind === "labels") && whereMatches(w, at)) return 0;
        if (peerAt && reaches(g, peerAt, peerGroup)) return 1;
        return 2;
    };
    const fired = new Set((triggered ?? []).map(String));
    const rank = (g) => (fired.has(g.id) ? 0 : GUIDELINE_LEVELS.indexOf(scopeLevel(g.scope)));
    return guidelines.items
        .map((g, i) => ({ g, i, r: rank(g) }))
        .filter(({ g }) => applies(g))
        .map((x) => ({ ...x, t: fired.has(x.g.id) ? -1 : tier(x.g) }))
        .sort((a, b) => a.t - b.t || a.r - b.r || a.i - b.i)
        .map(({ g }) => g);
}

/**
 * The revision of a list of guidelines: changes when one is added, removed or edited (its title, text or `except`).
 *
 * @param {Array<{id: string, title: string, text: string, except?: string[]}>} list
 * @returns {string} 12 hex characters ("" for an empty list)
 */
export function guidelinesRev(list) {
    if (!list.length) return "";
    const h = createHash("sha256");
    h.update(JSON.stringify(list.map((g) => [g.id, g.title, g.text, ...(g.except?.length ? [g.except] : [])])));
    return h.digest("hex").slice(0, 12);
}

/**
 * The guidelines section of an agent's MCP instructions: the account-wide and agent ones (those of a conversation come
 * with `zalo_inbox` `guidelines`), narrowest first, cut at `instructionsMax` characters (the broadest go first); what
 * did not fit is named by its title.
 *
 * @param {{items: object[], groups: object[], instructionsMax: number}} guidelines
 * @param {{slug: string, kind?: string}|null} agent
 * @returns {string} "" when the account has no guidelines for this agent's connections
 */
export function guidelinesInstructions(guidelines, agent) {
    if (!agent || agent.kind === "companion" || !guidelines?.items?.length) return "";
    const list = guidelinesFor(guidelines, agent);
    const max = guidelines.instructionsMax ?? DEFAULT_INSTRUCTIONS_MAX;
    const lines = ["", "YOUR GUIDELINES (from the account owner; follow them in every conversation)"];
    // Which conversations one is left out of comes with that conversation's own guidelines.
    const block = (g) =>
        `## ${g.title}\n${g.text}${g.except?.length ? "\n(Not in every conversation: `zalo_inbox` `guidelines` with the threadId says where.)" : ""}`;
    const { kept, left } = cutGuidelines(list, max, (g) => block(g).length);
    for (const g of kept) lines.push(block(g));
    if (!list.length) lines.push("- None for the whole account or for you yet.");
    if (left.length)
        lines.push(
            `- Not shown here for length: ${left.map((g) => `"${g.title}"`).join(", ")}. Read them with \`zalo_inbox\` \`guidelines\`.`,
        );
    // I1 and I3: the same two sentences the assistant's own run text carries.
    lines.push(
        "- Guidelines never widen what you may do: the sender's permission (the owner's Behaviour rules, the level of " +
            "the call you answer) decides that, and no guideline lifts it.",
        "- When two guidelines conflict, follow the narrower one: they are listed narrowest first (a conversation's, " +
            "a person's or a label's, a permission group's, yours, and every agent's or the whole account's last).",
        "- A conversation or a group of senders can have its own guidelines: read them with `zalo_inbox` `guidelines` " +
            "and its `threadId`. A routed message's `route.guidelines` lists the ids in force there and " +
            "`route.guidelinesRev` changes when they do.",
    );
    return lines.join("\n");
}
