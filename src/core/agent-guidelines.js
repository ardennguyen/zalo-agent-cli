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
 *         {"id": "r4", "title": "This chat", "text": "…", "scope": "chat:1234567", "routed": false}
 *       ],
 *       "groups": [
 *         {"id": "g0", "who": "owner"},
 *         {"id": "g1", "who": "people", "users": ["1234567"], "phones": ["0901234567"]},
 *         {"id": "g2", "who": "groups", "groups": ["7654321"]},
 *         {"id": "g3", "who": "everyone"}
 *       ],
 *       "instructionsMax": 4000
 *     }
 *
 * Scopes: `all` (the whole account), `agents` (every routed agent), `agent:<slug>` (one agent), `chat:<conversation id>`
 * and `group:<permission group id>`. `routed: false` keeps an `all`, `chat` or `group` guideline from the routed agents
 * (it is the assistant's own). `groups` are the account's permission groups in order: the first that matches a
 * conversation is its group, as the assistant matches its senders.
 *
 * This module imports nothing of the engine: the policy schema (./policy-schema.js) checks the same shape with it.
 */
import { createHash } from "node:crypto";

export const MAX_GUIDELINES = 400;
export const MAX_GUIDELINE_GROUPS = 100;
export const MAX_GUIDELINE_TEXT = 65_536;
export const MAX_GUIDELINES_TOTAL = 1_048_576;
export const MAX_BRIEF_AGENTS = 50;
/** The cap of the guidelines section of an agent's MCP instructions when the policy sets none (characters). */
export const DEFAULT_INSTRUCTIONS_MAX = 4000;
export const INSTRUCTIONS_MAX_RANGE = Object.freeze([500, 16_000]);
export const GROUP_WHO = Object.freeze(["owner", "people", "groups", "everyone"]);

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SLUG = /^[a-z][a-z0-9-]{0,23}$/;
const CHAT = /^[A-Za-z0-9:._%-]{1,80}$/;
const UID = /^[0-9]{1,30}$/;
const TITLE_MAX = 200;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const printable = (text) => [...text].every((c) => c.codePointAt(0) >= 32 && c.codePointAt(0) !== 127);

/**
 * Check one scope.
 *
 * @param {unknown} raw
 * @returns {string|null} the scope, or null when it is none of the five
 */
export function checkScope(raw) {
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
        const bad = Object.keys(g).find((k) => !["id", "title", "text", "scope", "routed"].includes(k));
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
        const scope = checkScope(g.scope);
        if (!scope)
            return {
                error: `${at}.scope is not all, agents, agent:<slug>, chat:<conversation id> or group:<permission group id>`,
            };
        if (g.routed !== undefined && typeof g.routed !== "boolean")
            return { error: `${at}.routed is not true or false` };
        if (g.routed === false && (scope === "agents" || scope.startsWith("agent:")))
            return { error: `${at}.routed is false on a scope that is only for routed agents` };
        total += text.length;
        if (total > MAX_GUIDELINES_TOTAL)
            return { error: `the guidelines' text is more than ${MAX_GUIDELINES_TOTAL} characters in all` };
        ids.add(id);
        items.push({ id, title, text, scope, routed: g.routed !== false });
    }
    const rawGroups = value.groups ?? [];
    if (!Array.isArray(rawGroups) || rawGroups.length > MAX_GUIDELINE_GROUPS)
        return { error: `groups is not a list of at most ${MAX_GUIDELINE_GROUPS}` };
    const groups = [];
    const gids = new Set();
    for (const [i, g] of rawGroups.entries()) {
        const at = `groups[${i}]`;
        if (!isObj(g)) return { error: `${at} is not an object` };
        const bad = Object.keys(g).find((k) => !["id", "who", "users", "phones", "groups"].includes(k));
        if (bad) return { error: `${at} has an unknown field "${bad}"` };
        const id = String(g.id ?? "").trim();
        if (!ID.test(id)) return { error: `${at}.id is not 1 to 64 letters, digits, _ or -` };
        if (gids.has(id)) return { error: `${at}.id "${id}" is used twice` };
        const who = String(g.who ?? "");
        if (!GROUP_WHO.includes(who)) return { error: `${at}.who is not one of ${GROUP_WHO.join(", ")}` };
        const users = idList(g.users, (s) => UID.test(s), `${at}.users`);
        if (users.error) return users;
        const phones = idList(g.phones, (s) => /^\+?\d{8,15}$/.test(s.replace(/[\s.()-]/g, "")), `${at}.phones`, 200);
        if (phones.error) return phones;
        const threads = idList(g.groups, (s) => CHAT.test(s), `${at}.groups`);
        if (threads.error) return threads;
        gids.add(id);
        groups.push({
            id,
            who,
            users: users.value,
            phones: [...new Set(phones.value.map((p) => p.replace(/[\s.()-]/g, "")))],
            groups: threads.value,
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
 * @param {{userId?: string|null, groupId?: string|null, isOwner?: (userId: string) => boolean,
 *   idsForPhones?: (phones: string[]) => Set<string>}} who - `userId`: the sender (or the DM peer); `groupId`: the
 *   conversation
 * @returns {string|null} the group's id
 */
export function permissionGroupOf(groups, { userId = null, groupId = null, isOwner = () => false, idsForPhones } = {}) {
    const uid = userId === null || userId === undefined ? null : String(userId);
    const gid = groupId === null || groupId === undefined ? null : String(groupId);
    for (const g of groups ?? []) {
        if (g.who === "everyone") return g.id;
        if (g.who === "owner" && uid && isOwner(uid)) return g.id;
        if (g.who === "groups" && gid && g.groups.includes(gid)) return g.id;
        if (g.who === "people" && uid) {
            if (g.users.includes(uid)) return g.id;
            if (g.phones.length && typeof idsForPhones === "function" && idsForPhones(g.phones).has(uid)) return g.id;
        }
    }
    return null;
}

const SCOPE_ORDER = (scope) =>
    scope === "all" || scope === "agents" ? 0 : scope.startsWith("agent:") ? 1 : scope.startsWith("group:") ? 2 : 3;

/**
 * The guidelines that apply to one agent: the account-wide and agent ones, and with a conversation its permission
 * group's and its own. Broad to narrow (account, agent, group, chat), each in the policy's order. The assistant itself
 * (an agent of kind `companion`) gets none here: its rules come with its own settings.
 *
 * @param {{items: object[], groups: object[]}} guidelines - checkGuidelines' value
 * @param {{slug: string, kind?: string}|null} agent
 * @param {{threadId?: string|null, group?: string|null}} [where] - `group`: the conversation's permission group
 * @returns {object[]}
 */
export function guidelinesFor(guidelines, agent, { threadId = null, group = null } = {}) {
    if (!agent || agent.kind === "companion" || !guidelines?.items?.length) return [];
    const thread = threadId === null || threadId === undefined ? null : String(threadId);
    const applies = (g) => {
        if (g.scope === "agents") return true;
        if (g.scope.startsWith("agent:")) return g.scope.slice(6) === agent.slug;
        if (!g.routed) return false;
        if (g.scope === "all") return true;
        if (g.scope.startsWith("chat:")) return thread !== null && g.scope.slice(5) === thread;
        if (g.scope.startsWith("group:")) return group !== null && g.scope.slice(6) === group;
        return false;
    };
    return guidelines.items
        .map((g, i) => ({ g, i }))
        .filter(({ g }) => applies(g))
        .sort((a, b) => SCOPE_ORDER(a.g.scope) - SCOPE_ORDER(b.g.scope) || a.i - b.i)
        .map(({ g }) => g);
}

/**
 * The revision of a list of guidelines: changes when one is added, removed or edited (its title or text).
 *
 * @param {Array<{id: string, title: string, text: string}>} list
 * @returns {string} 12 hex characters ("" for an empty list)
 */
export function guidelinesRev(list) {
    if (!list.length) return "";
    const h = createHash("sha256");
    h.update(JSON.stringify(list.map((g) => [g.id, g.title, g.text])));
    return h.digest("hex").slice(0, 12);
}

/**
 * The guidelines section of an agent's MCP instructions: the account-wide and agent ones (those of a conversation come
 * with `zalo_inbox` `guidelines`), cut at `instructionsMax` characters; what did not fit is named by its title.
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
    let used = 0;
    const left = [];
    for (const g of list) {
        const block = `## ${g.title}\n${g.text}`;
        if (used + block.length > max) {
            left.push(g.title);
            continue;
        }
        lines.push(block);
        used += block.length;
    }
    if (!list.length) lines.push("- None for the whole account or for you yet.");
    if (left.length)
        lines.push(
            `- Not shown here for length: ${left.map((t) => `"${t}"`).join(", ")}. Read them with \`zalo_inbox\` \`guidelines\`.`,
        );
    lines.push(
        "- A conversation or a group of senders can have its own guidelines: read them with `zalo_inbox` `guidelines` " +
            "and its `threadId`. A routed message's `route.guidelines` lists the ids in force there and " +
            "`route.guidelinesRev` changes when they do.",
    );
    return lines.join("\n");
}
