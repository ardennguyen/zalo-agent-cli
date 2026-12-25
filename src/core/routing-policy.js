/**
 * The agents of one account, as its live policy (or mcp-config.json) names them: who each MCP caller is, its name and
 * the mark put on what it sends. The first part of the Companion Router; routes and fallback build on it.
 *
 *     "routing": {
 *       "marks": "shown",                      // or "hidden": the account's default for every agent's mark
 *       "presenceWindow": "90s",               // seen this recently = listening
 *       "agents": [
 *         {"slug": "dev", "name": "Dev", "credential": "apikey:0123456789ab", "mark": "🤖 Dev:"},
 *         {"slug": "ai", "name": "AI", "kind": "companion", "type": "service", "credential": "apikey:ba9876543210",
 *          "voice": "assistant"},
 *         {"slug": "claude", "name": "Claude", "credential": "oauth:claude-ai", "delivery": "onDemand"}
 *       ]
 *     }
 *
 * A credential is the engine's own: `apikey:<keyId>` (a named API key), `oauth:<clientId>` or
 * `oauth:<clientId>/<grantId>` (an OAuth client, or one grant of it), `legacy` (the deploy token), `open` (a server
 * that asks for no token), `stdio` or `stdio:<name>` (a local stdio server; the name is ZALO_MCP_AGENT). The agent is
 * never a name the caller types.
 *
 * Each agent's **voice** (owner, 2026-12-22) is how it speaks to everyone but the owner: `assistant` (its mark in front,
 * `🤖 <name>:` or its own) or `me` (no mark: the owner's own voice). A Behaviour group (`routing.access.groups[j].voice`)
 * sets it for its senders instead; the owner always gets `assistant`. An agent with no `voice` keeps what its older
 * mark settings said: `markDisplay` `everywhere` (or `inherit` under the account's `marks: "shown"`) is `assistant`,
 * `none` and `owner` (or `inherit` under `marks: "hidden"`) are `me` ({@link agentVoice}).
 *
 * `routing.aiMarkRequired` (default false: nothing below applies): every text an MCP caller sends starts with `🤖`, so
 * nobody takes an AI's words for a person's. `assistant` is the agent's mark, with `🤖 ` in front of one that lacks it;
 * `me`, and a caller bound to no agent or to one turned off, is a bare `🤖`. Credentials in
 * `routing.unmarkedCredentials` (people, or the service itself, writing through a key) stay as without it.
 *
 * Each agent's **powers** (`powers`, optional): whether it may work on the account or only answer, and what a risky
 * action of its takes (./agent-powers.js). An agent without the field works as it did before 4.2.0.
 *
 * This module imports nothing but the pure ./agent-powers.js: the policy schema (./policy-schema.js) checks the same
 * shape with it.
 */
import { checkPowers } from "./agent-powers.js";

/** What every default agent mark (`🤖 <name>:`) and the Companion's own mark start with. */
export const AI_MARK = "🤖";
/** The most credentials `routing.unmarkedCredentials` names. */
export const MAX_UNMARKED_CREDENTIALS = 50;
/** The most agents one account names. */
export const MAX_AGENTS = 50;
export const AGENT_KINDS = Object.freeze(["companion", "mcp-key", "mcp-oauth", "legacy", "stdio", "open"]);
export const MARK_DISPLAYS = Object.freeze(["inherit", "everywhere", "owner", "none"]);
export const ACCOUNT_MARKS = Object.freeze(["shown", "hidden"]);
export const DELIVERIES = Object.freeze(["live", "onDemand"]);
/**
 * How a responder speaks to an audience (owner, 2026-12-22): `assistant` (as the owner's assistant, its mark in front)
 * or `me` (as the owner, no mark). The owner himself always gets `assistant`.
 */
export const VOICES = Object.freeze(["assistant", "me"]);
/**
 * What an agent is, set on its record and never guessed from its traffic: a `service` (the companion: woken when a
 * message comes, always ready, only turned off) or a `client` (an interactive client, such as an MCP session that can
 * be closed: it may be away). Unset: `service` for the companion, else `client`.
 */
export const AGENT_TYPES = Object.freeze(["service", "client"]);
/** The presence window when the policy sets none: seen this recently counts as listening. */
export const DEFAULT_PRESENCE_WINDOW_MS = 90_000;

const SLUG = /^[a-z][a-z0-9-]{0,23}$/;
const CREDENTIAL =
    /^(apikey:[0-9a-f]{12}|oauth:[A-Za-z0-9._:-]{1,128}(\/[A-Za-z0-9_-]{1,128})?|connector:[a-z][a-z0-9-]{0,23}|legacy|open|stdio(:[a-z0-9][a-z0-9-]{0,23})?)$/;
const NAME_MAX = 40;
const MARK_MAX = 40;

const printable = (text) => [...text].every((c) => c.codePointAt(0) >= 32 && c.codePointAt(0) !== 127);

/** The kind a credential implies, when the agent names none. */
export function kindOfCredential(credential) {
    const c = String(credential ?? "");
    if (c.startsWith("apikey:")) return "mcp-key";
    if (c.startsWith("oauth:") || c.startsWith("connector:")) return "mcp-oauth";
    if (c.startsWith("stdio")) return "stdio";
    if (c === "open") return "open";
    return "legacy";
}

/**
 * Check and normalize an agents list. Every field but `slug`, `name` and `credential` has a default, filled in here
 * so the reader never guesses.
 *
 * @param {unknown} value
 * @returns {{value: Array<object>} | {error: string}}
 */
export function checkAgents(value) {
    if (!Array.isArray(value)) return { error: "is not a list of agents" };
    if (value.length > MAX_AGENTS) return { error: `names more than ${MAX_AGENTS} agents` };
    const out = [];
    const slugs = new Set();
    const credentials = new Set();
    for (const [i, a] of value.entries()) {
        const at = `[${i}]`;
        if (!a || typeof a !== "object" || Array.isArray(a)) return { error: `${at} is not an object` };
        const known = [
            "slug",
            "name",
            "kind",
            "type",
            "credential",
            "mark",
            "markDisplay",
            "voice",
            "delivery",
            "enabled",
            "since",
            "powers",
        ];
        const extra = Object.keys(a).find((k) => !known.includes(k));
        if (extra) return { error: `${at} has an unknown field "${extra}"` };
        const slug = String(a.slug ?? "").trim();
        if (!SLUG.test(slug)) return { error: `${at}.slug is not 1 to 24 lowercase letters, digits or -` };
        if (slugs.has(slug)) return { error: `${at}.slug "${slug}" is used twice` };
        const name = String(a.name ?? "").trim();
        if (!name || name.length > NAME_MAX || !printable(name))
            return { error: `${at}.name is not 1 to ${NAME_MAX} printable characters` };
        const credential = String(a.credential ?? "").trim();
        if (!CREDENTIAL.test(credential))
            return {
                error: `${at}.credential is not apikey:<id>, oauth:<clientId>[/<grantId>], connector:<slug>, legacy, open or stdio[:<name>]`,
            };
        // The agent's own connector address (`/mcp/a/<slug>`): every OAuth grant made for that address is this agent's.
        if (credential.startsWith("connector:") && credential !== `connector:${slug}`)
            return { error: `${at}.credential connector:<slug> names the agent's own slug (connector:${slug})` };
        if (credentials.has(credential)) return { error: `${at}.credential is bound to two agents` };
        const kind = a.kind === undefined || a.kind === null ? kindOfCredential(credential) : String(a.kind);
        if (!AGENT_KINDS.includes(kind)) return { error: `${at}.kind is not one of ${AGENT_KINDS.join(", ")}` };
        let mark = null;
        if (a.mark !== undefined && a.mark !== null) {
            mark = String(a.mark).trim();
            if (mark.length > MARK_MAX || !printable(mark))
                return { error: `${at}.mark is more than ${MARK_MAX} characters or not printable` };
        }
        const markDisplay = a.markDisplay ?? "inherit";
        if (!MARK_DISPLAYS.includes(markDisplay))
            return { error: `${at}.markDisplay is not one of ${MARK_DISPLAYS.join(", ")}` };
        // Unset: the older mark settings decide ({@link agentVoice}), so an agent set up before 4.0.0 speaks as it did.
        const voice = a.voice === undefined || a.voice === null ? null : a.voice;
        if (voice !== null && !VOICES.includes(voice))
            return { error: `${at}.voice is not one of ${VOICES.join(", ")}` };
        const delivery = a.delivery ?? (kind === "mcp-oauth" ? "onDemand" : "live");
        if (!DELIVERIES.includes(delivery)) return { error: `${at}.delivery is not one of ${DELIVERIES.join(", ")}` };
        const type = a.type ?? (kind === "companion" ? "service" : "client");
        if (!AGENT_TYPES.includes(type)) return { error: `${at}.type is not one of ${AGENT_TYPES.join(", ")}` };
        if (a.enabled !== undefined && typeof a.enabled !== "boolean")
            return { error: `${at}.enabled is not true or false` };
        // When the agent was made (ISO or epoch ms): it owns no sign-in, reply or conversation from before then, so an
        // agent made later under a deleted agent's short name inherits nothing of the old one (owner, 2026-11-30).
        let since = null;
        if (a.since !== undefined && a.since !== null) {
            since = typeof a.since === "number" ? a.since : Date.parse(String(a.since));
            if (!Number.isFinite(since) || since <= 0) return { error: `${at}.since is not a time` };
        }
        // What it may do beyond answering (./agent-powers.js); unset: as before 4.2.0.
        let powers = null;
        if (a.powers !== undefined && a.powers !== null) {
            const checked = checkPowers(a.powers);
            if (checked.error) return { error: `${at}.${checked.error}` };
            powers = checked.value;
        }
        slugs.add(slug);
        credentials.add(credential);
        out.push({
            slug,
            name,
            kind,
            type,
            credential,
            mark,
            markDisplay,
            voice,
            delivery,
            enabled: a.enabled !== false,
            ...(since ? { since } : {}),
            ...(powers ? { powers } : {}),
        });
    }
    return { value: out };
}

/**
 * The mark an agent's text starts with when no mark is set: `🤖 <name>:`. The console shows it as the effective mark.
 *
 * @param {{name: string}} agent
 * @returns {string}
 */
export function defaultMark(agent) {
    return `🤖 ${agent.name}:`;
}

/**
 * A mark that says it is an AI's: with `🤖 ` in front when it does not start with `🤖`.
 *
 * @param {string} mark
 * @returns {string}
 */
export function withAiMark(mark) {
    return mark.startsWith(AI_MARK) ? mark : `${AI_MARK} ${mark}`;
}

/**
 * Check `routing.unmarkedCredentials`: credentials as an agent's `credential` names them, each once.
 *
 * @param {unknown} value
 * @returns {{value: string[]} | {error: string}}
 */
export function checkUnmarkedCredentials(value) {
    if (!Array.isArray(value)) return { error: "is not a list of credentials" };
    if (value.length > MAX_UNMARKED_CREDENTIALS)
        return { error: `names more than ${MAX_UNMARKED_CREDENTIALS} credentials` };
    const out = [];
    for (const [i, c] of value.entries()) {
        const credential = typeof c === "string" ? c.trim() : "";
        if (!CREDENTIAL.test(credential))
            return {
                error: `[${i}] is not apikey:<id>, oauth:<clientId>[/<grantId>], connector:<slug>, legacy, open or stdio[:<name>]`,
            };
        if (!out.includes(credential)) out.push(credential);
    }
    return { value: out };
}

/**
 * Whether a credential is one of `routing.unmarkedCredentials`. An OAuth client covers its grants, except a grant made
 * for an agent (`agentHint`): that one is the agent's, listed only by its `connector:<slug>`.
 *
 * @param {string[]|null|undefined} list - a checked list
 * @param {string|null} credential
 * @param {string|null} [agentHint] - the agent the OAuth grant was made for
 * @returns {boolean}
 */
export function isUnmarkedCredential(list, credential, agentHint = null) {
    if (!list?.length || !credential) return false;
    if (agentHint) return list.includes(`connector:${agentHint}`);
    if (list.includes(credential)) return true;
    const slash = credential.indexOf("/");
    return credential.startsWith("oauth:") && slash > 0 && list.includes(credential.slice(0, slash));
}

/**
 * The agent a credential is bound to: a grant made for an agent's connector address (`/mcp/a/<slug>`) or bound to an
 * agent on the approve page (carried as `agentHint`) is the agent bound by `connector:<slug>`, else the agent with that
 * slug, and nobody's when there is none (it fails closed); else an
 * exact grant binding (`oauth:<client>/<grant>`) wins over the client's.
 *
 * @param {Array<object>} agents - a checked list
 * @param {string|null} credential
 * @param {string|null} [agentHint] - the agent the OAuth grant was made for
 * @returns {object|null}
 */
export function agentForCredential(agents, credential, agentHint = null, issuedAt = null) {
    if (!credential) return null;
    if (agentHint) {
        const agent =
            agents.find((a) => a.credential === `connector:${agentHint}`) ??
            // The owner picked this agent on the approve page (or approved its address): it is that agent's.
            agents.find((a) => a.slug === agentHint) ??
            null;
        // A grant made before this agent existed was another agent's (a deleted one with the same short name).
        if (agent?.since && Number(issuedAt) > 0 && Number(issuedAt) < agent.since) return null;
        return agent;
    }
    const exact = agents.find((a) => a.credential === credential);
    if (exact) return exact;
    const slash = credential.indexOf("/");
    if (credential.startsWith("oauth:") && slash > 0) {
        const client = credential.slice(0, slash);
        return agents.find((a) => a.credential === client) ?? null;
    }
    return null;
}

/**
 * An agent's voice for everyone but the owner: its `voice`, else what its older mark settings said (`markDisplay`
 * `everywhere`, or `inherit` under the account's marks shown: `assistant`; `none`, `owner`, or `inherit` under the
 * account's marks hidden: `me`).
 *
 * @param {object|null} agent
 * @param {"shown"|"hidden"} [marks] - the account's older marks switch
 * @returns {"assistant"|"me"}
 */
export function agentVoice(agent, marks = "shown") {
    if (!agent) return "assistant";
    if (VOICES.includes(agent.voice)) return agent.voice;
    const display = agent.markDisplay ?? "inherit";
    if (display === "inherit") return marks === "hidden" ? "me" : "assistant";
    return display === "everywhere" ? "assistant" : "me";
}

/**
 * An agent's voice for one audience (owner, 2026-12-22): the owner always gets `assistant`; a sender in a Behaviour
 * group with its own `voice` gets that; anyone else the agent's own ({@link agentVoice}).
 *
 * @param {object|null} agent
 * @param {{owner?: boolean, group?: {voice?: string}|null, marks?: "shown"|"hidden"}} [audience]
 * @returns {"assistant"|"me"}
 */
export function voiceFor(agent, { owner = false, group = null, marks = "shown" } = {}) {
    if (owner) return "assistant";
    if (group && VOICES.includes(group.voice)) return group.voice;
    return agentVoice(agent, marks);
}

/**
 * The mark text for one send, or "" when none goes on: the agent's mark when its voice for the audience is `assistant`
 * ({@link voiceFor}), none when it is `me`. In My Documents (`ownerChat`) the audience is the owner. With no audience
 * given, the agent's voice for everyone but the owner. With `required` (`routing.aiMarkRequired`) there is always one:
 * a bare `🤖` for `me`, for no agent and for one turned off, and `🤖` in front of a mark that lacks it.
 *
 * @param {object|null} agent
 * @param {{marks?: "shown"|"hidden", ownerChat?: boolean, owner?: boolean, group?: {voice?: string}|null,
 *   voice?: "assistant"|"me"|null, required?: boolean}} [opts] - `ownerChat`: the send goes to My Documents;
 *   `owner`/`group`: who the send answers; `voice`: the voice already worked out
 * @returns {string}
 */
export function markFor(
    agent,
    { marks = "shown", ownerChat = false, owner = false, group = null, voice = null, required = false } = {},
) {
    if (!agent || (required && agent.enabled === false)) return required ? AI_MARK : "";
    const v = VOICES.includes(voice) ? voice : voiceFor(agent, { owner: owner || ownerChat, group, marks });
    if (v === "me") return required ? AI_MARK : "";
    const mark = agent.mark || defaultMark(agent);
    return required ? withAiMark(mark) : mark;
}
