/** What `poll` and `zalo_poll` share: the option count Zalo takes, and the names of who voted. */
import { personNameFields } from "./contact-names.js";
import { fetchMemberNames } from "./group-members.js";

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
