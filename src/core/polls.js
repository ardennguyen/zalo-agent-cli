/** What `poll` and `zalo_poll` share: the option count Zalo takes, and the names of who voted. */
import { personNameFields } from "./contact-names.js";
import { fetchMemberNames } from "./group-members.js";
import { pinBoardItem } from "../zalo/custom/pin.js";

/** How many options a poll can start with, as Zalo's own form allows. */
export const POLL_OPTIONS = Object.freeze({ min: 2, max: 30 });

/**
 * Why a new poll's options would be refused, before anything is sent.
 *
 * @param {unknown} options
 * @returns {string|null} null when they are fine
 */
export function pollOptionsError(options) {
    const n = Array.isArray(options) ? options.length : 0;
    if (n < POLL_OPTIONS.min) return `A poll requires at least ${POLL_OPTIONS.min} options.`;
    if (n > POLL_OPTIONS.max) return `A poll takes at most ${POLL_OPTIONS.max} options (${n} given).`;
    return null;
}

/**
 * Create a poll, and with `pin` pin it once it exists, as Zalo does (its own request).
 *
 * @param {object} api - a logged-in api
 * @param {object} options - `createPoll`'s options
 * @param {string} groupId
 * @returns {Promise<{poll: object, pinError?: string}>} `pinError`: the poll was created, pinning it was refused
 */
export async function createPoll(api, options, groupId) {
    const poll = await api.createPoll(options, groupId);
    if (!options.pin) return { poll };
    try {
        if (!poll?.poll_id) throw new Error("Zalo returned no poll id");
        await pinBoardItem(api, { groupId, itemId: poll.poll_id, kind: "poll" });
        return { poll };
    } catch (e) {
        return { poll, pinError: e?.message ?? String(e) };
    }
}

/**
 * Everyone who voted on a poll, with their names: a poll itself names them by id only.
 *
 * @param {object} api - a logged-in api
 * @param {{options?: Array<{voters?: Array<string|number>}>}|null} poll - as `getPollDetail` returns it
 * @returns {Promise<Array<{userId: string, displayName: string|null, alias: string|null, zaloName: string|null}>>}
 *   empty for an anonymous poll
 */
export async function pollVoters(api, poll) {
    const ids = new Set();
    for (const o of Array.isArray(poll?.options) ? poll.options : [])
        for (const v of Array.isArray(o?.voters) ? o.voters : []) ids.add(String(v));
    if (ids.size === 0) return [];
    const { zaloNames } = await fetchMemberNames(api, [...ids], { batchSize: 100 });
    return [...ids].map((userId) => ({
        userId,
        ...personNameFields(userId, zaloNames.has(userId) ? { zaloName: zaloNames.get(userId) } : null),
    }));
}
