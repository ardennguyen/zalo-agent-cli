/**
 * What one agent may do on its own (`routing.agents[i].powers`, optional): the owner's ladder on top of the Behaviour
 * rules (./access.js), which it can only narrow.
 *
 *     "powers": {
 *       "work": true,                          // required: may it work on the account, not only answer?
 *       "workUntil": "2026-12-26T03:00:00Z",   // optional, only with work true: past it, work is off
 *       "risky": "ask",                        // "ask" (default), "account", or the kinds allowed: ["msg", "group"]
 *       "riskyUntil": "2026-12-26T03:00:00Z"   // optional, only with a list: past it, "ask"
 *     }
 *
 * - **Answering** is always there: in the conversations routed to the agent, naming the message it answers.
 * - **Work** (`work`): naming no message, a signed-in connection acts for the owner. Off: it does not, and a message
 *   it names, the owner's own included, opens that message's conversation only, at `reply` at most.
 * - **Risky actions** (`risky`): the actions of the confirmation guard (./confirm-guard.js GUARDS). `ask`: each needs
 *   the owner's own approval, whatever the account's confirm mode; `account`: as the account's confirm mode says; a
 *   list: those kinds run on the caller's own `confirm: true`, every other kind asks.
 *
 * An agent with no `powers`, and a connection bound to no agent, are not limited here: {@link powersInEffect} answers
 * null for them. That function is the one place the powers in force at a moment are worked out; everything else (the
 * access decision, the guard, what the agent is told) reads it at each call, so a time that passes needs no restart.
 *
 * This module has no imports: the policy schema checks the same shape with it (through ./routing-policy.js).
 */

/**
 * The kinds of risky action a list may allow: the part of a GUARDS key before its first dot. Written out here because
 * this module imports nothing; tests/unit/agent-powers.test.js holds it to GUARDS, whose keys by kind are
 * src/core/confirm-guard.js GUARD_KINDS.
 */
export const RISKY_KINDS = Object.freeze([
    "account",
    "autoReply",
    "bank",
    "catalog",
    "cloud",
    "conv",
    "db",
    "fleet",
    "friend",
    "group",
    "label",
    "logout",
    "msg",
    "oa",
    "poll",
    "presence",
    "profile",
    "quickMsg",
    "reminder",
    "webhook",
    "write",
]);

/** What an agent whose powers could not be read gets: the least (src/mcp/agents.js resolveRouting). */
export const LEAST_POWERS = Object.freeze({ work: false, risky: "ask" });

/** The code of a refusal that only the `work` power would lift. */
export const NO_WORK_POWER = "NO_WORK_POWER";

/** What such a refusal says. */
export const NO_WORK_MESSAGE =
    "the owner has not turned on work on the account for this agent (`powers.work`), or its time is over: you may only " +
    "answer the messages sent to you, each in its own conversation, naming it (forMsgId). The owner can turn it on " +
    "in this agent's settings. Nothing was done.";

/** An ISO 8601 time that says its zone, so it is one instant on every machine. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

const unset = (v) => v === undefined || v === null;

/** A time as `{value}` (ISO, UTC) or `{error}`. */
function checkTime(v, at) {
    const ms = typeof v === "string" && INSTANT.test(v.trim()) ? Date.parse(v.trim()) : NaN;
    if (!Number.isFinite(ms)) return { error: `${at} is not a time with its zone, like 2026-12-26T03:00:00Z` };
    return { value: new Date(ms).toISOString() };
}

/** The kind of a guarded action: its key's part before the first dot. */
export const kindOf = (key) => String(key).split(".")[0];

/**
 * Check and normalize one agent's `powers`.
 *
 * @param {unknown} value
 * @returns {{value: {work: boolean, workUntil?: string, risky: "ask"|"account"|string[], riskyUntil?: string}}|
 *   {error: string}}
 */
export function checkPowers(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "powers is not an object" };
    const extra = Object.keys(value).find((k) => !["work", "workUntil", "risky", "riskyUntil"].includes(k));
    if (extra) return { error: `powers has an unknown field "${extra}"` };
    if (typeof value.work !== "boolean") return { error: "powers.work is not true or false" };
    const out = { work: value.work };
    if (!unset(value.workUntil)) {
        if (!value.work) return { error: "powers.workUntil is only for work true" };
        const t = checkTime(value.workUntil, "powers.workUntil");
        if (t.error) return t;
        out.workUntil = t.value;
    }
    const risky = unset(value.risky) ? "ask" : value.risky;
    if (Array.isArray(risky)) {
        const bad = risky.find((k) => !RISKY_KINDS.includes(k));
        if (bad !== undefined)
            return {
                error: `powers.risky names an unknown kind "${String(bad).slice(0, 40)}" (${RISKY_KINDS.join(", ")})`,
            };
        out.risky = [...new Set(risky)];
    } else if (risky === "ask" || risky === "account") out.risky = risky;
    else return { error: "powers.risky is not ask, account or a list of kinds" };
    if (!unset(value.riskyUntil)) {
        if (!Array.isArray(risky)) return { error: "powers.riskyUntil is only for a list of kinds" };
        const t = checkTime(value.riskyUntil, "powers.riskyUntil");
        if (t.error) return t;
        out.riskyUntil = t.value;
    }
    return { value: out };
}

/**
 * The powers in force for a caller at a moment, or null when nothing limits it here: a connection bound to no agent,
 * an agent with no `powers`, and the Companion's runtime at its own system work (`noCall`, src/mcp/agents.js
 * resolveCaller).
 *
 * @param {{agent?: {powers?: object}|null, noCall?: boolean}|null|undefined} who
 * @param {number} [now] - epoch ms
 * @returns {{work: boolean, workUntil: string|null, risky: "ask"|"account"|string[], riskyUntil: string|null}|null}
 *   the times are given only while they still run
 */
export function powersInEffect(who, now = Date.now()) {
    const p = who?.agent?.powers;
    if (!p || who.noCall === true) return null;
    const running = (until) => !until || now < Date.parse(until);
    const work = p.work === true && running(p.workUntil);
    const listed = Array.isArray(p.risky);
    const risky = listed && !running(p.riskyUntil) ? "ask" : p.risky;
    return {
        work,
        workUntil: work ? (p.workUntil ?? null) : null,
        risky,
        riskyUntil: Array.isArray(risky) ? (p.riskyUntil ?? null) : null,
    };
}

/**
 * The confirm mode of one guarded action under the caller's powers.
 *
 * `write` (zalo_write, any raw state-changing call) is never freer than the account's own mode: allowing it only takes
 * the extra question away.
 *
 * @param {"agent"|"human"|"off"} mode - the account's
 * @param {string} key - the guarded action's GUARDS key
 * @param {ReturnType<typeof powersInEffect>} powers
 * @returns {"agent"|"human"|"off"}
 */
export function modeUnderPowers(mode, key, powers) {
    if (!powers || powers.risky === "account") return mode;
    const kind = kindOf(key);
    if (!Array.isArray(powers.risky) || !powers.risky.includes(kind)) return "human";
    return kind === "write" ? mode : "agent";
}

/**
 * The powers in force in a few words, for the agent's connect instructions.
 *
 * @param {ReturnType<typeof powersInEffect>} powers
 * @returns {string}
 */
export function powersLine(powers) {
    const until = (t) => (t ? ` until ${t}` : "");
    const work = powers.work
        ? `on${until(powers.workUntil)}`
        : "off (you only answer the messages sent to you, each in its own conversation)";
    const risky = Array.isArray(powers.risky)
        ? `you may confirm ${powers.risky.length ? powers.risky.join(", ") : "none"} yourself` +
          `${until(powers.riskyUntil)}; the others each need the owner's approval`
        : powers.risky === "ask"
          ? "each needs the owner's own approval; your `confirm: true` does not count"
          : "as the account's confirm mode says";
    return (
        `- Your powers when you connected: work on the account ${work}; guarded actions: ${risky}. ` +
        "`zalo_inbox` `whoami` gives them as they are now (`agent.powers`); only the owner changes them."
    );
}
