/**
 * The conversations a person has taken over (`routing.held`): while one is held, no AI connection of the account
 * writes there. People go on writing; the messages that arrive are delivered as always, so an agent knows what was
 * said once the hold is over.
 *
 *     "held": [
 *       {"threadId": "1234567", "since": "2026-12-29T10:00:00Z", "until": "2026-12-29T11:00:00Z"},
 *       {"threadId": "7654321"}
 *     ]
 *
 * `until` is compared with this machine's clock at each call, so a hold ends by its time whoever is out of reach;
 * without one it lasts until the policy no longer names the conversation. `since` says when it began (told, never
 * decided by).
 *
 * This module imports only ./same-ids.js, which imports nothing: the policy schema (./policy-schema.js) checks the same
 * shape with it.
 */
import { conversationKey } from "./same-ids.js";

/** The code of the refusal: one, whatever the tool. */
export const CONVERSATION_HELD = "CONVERSATION_HELD";
/** The most conversations one account holds at a time. */
export const MAX_HELD = 2000;
/** How a message reached a responder when its writer called it: the only messages of the owner a hold gives way to. */
export const HOLD_CALLS = new Set(["trigger", "mention", "reply"]);

const CHAT = /^[A-Za-z0-9:._%-]{1,80}$/;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** One entry as `{threadId, since, until}` (epoch ms or null), or `{error}`. */
function checkOne(h) {
    if (!isObj(h)) return { error: "is not an object" };
    const bad = Object.keys(h).find((k) => !["threadId", "since", "until"].includes(k));
    if (bad) return { error: `has an unknown field "${bad}"` };
    const threadId = String(h.threadId ?? "").trim();
    if (!CHAT.test(threadId)) return { error: "threadId is not a conversation id" };
    const out = { threadId };
    for (const k of ["since", "until"]) {
        const v = h[k];
        const at = v === undefined || v === null ? null : typeof v === "number" ? v : Date.parse(String(v));
        if (at !== null && (!Number.isFinite(at) || at <= 0)) return { error: `${k} is not a time` };
        out[k] = at;
    }
    return { value: out };
}

/**
 * Check and normalize a `routing.held` list.
 *
 * @param {unknown} value
 * @returns {{value: Array<{threadId: string, since: number|null, until: number|null}>} | {error: string}}
 */
export function checkHeld(value) {
    if (!Array.isArray(value) || value.length > MAX_HELD)
        return { error: `is not a list of at most ${MAX_HELD} conversations` };
    const out = [];
    const seen = new Set();
    for (const [i, h] of value.entries()) {
        const one = checkOne(h);
        if (one.error) return { error: `[${i}] ${one.error}` };
        if (seen.has(one.value.threadId)) return { error: `[${i}] names a conversation twice` };
        seen.add(one.value.threadId);
        out.push(one.value);
    }
    return { value: out };
}

/**
 * What of a list that does not check is still a hold: a bad entry never opens the others.
 *
 * @param {unknown} value
 */
export function readableHeld(value) {
    return (Array.isArray(value) ? value : []).map((h) => checkOne(h).value).filter(Boolean);
}

/**
 * The hold of a conversation now, or null: a hold past its end is none.
 *
 * @param {Array<{threadId: string, since: number|null, until: number|null}>|null|undefined} held
 * @param {string|null|undefined} threadId
 * @param {number} now - epoch ms
 */
export function holdOf(held, threadId, now) {
    if (!held?.length || threadId === null || threadId === undefined) return null;
    const t = conversationKey(threadId);
    return held.find((h) => conversationKey(h.threadId) === t && (h.until === null || h.until > now)) ?? null;
}

/** What a refused call is told. */
export const heldMessage = (hold) =>
    `a person has this conversation${hold.until === null ? "" : ` until ${new Date(hold.until).toISOString()}`}; ` +
    "nothing was done. Do not try again before then: read what was written meanwhile first.";
