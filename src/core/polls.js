/** What `poll` and `zalo_poll` share: the option count Zalo takes, and the names of who voted. */
import { accountLimits, sessionSettings } from "./account-limits.js";
import { personNameFields } from "./contact-names.js";
import { fetchMemberNames } from "./group-members.js";
import { pinBoardItem } from "../zalo/custom/pin.js";

/** Why an option is too long, or null. */
function longOption(options, max) {
    const at = options.findIndex((o) => String(o).length > max);
    if (at < 0) return null;
    return `A poll option takes at most ${max} characters (option ${at + 1} has ${String(options[at]).length}).`;
}

/**
 * Why a new poll would be refused, before anything is sent, by the numbers Zalo gives this account.
 *
 * @param {object} api - a logged-in api
 * @param {{question?: string, options: unknown}} poll
 * @returns {string|null} null when it is fine
 */
export function newPollError(api, { question = "", options }) {
    const limits = accountLimits(sessionSettings(api)).poll;
    const n = Array.isArray(options) ? options.length : 0;
    if (n < limits.minOptions.value) return `A poll requires at least ${limits.minOptions.value} options.`;
    if (n > limits.maxOptions.value) return `A poll takes at most ${limits.maxOptions.value} options (${n} given).`;
    if (question.length > limits.question.value) {
        return `A poll's question takes at most ${limits.question.value} characters (${question.length} given).`;
    }
    return longOption(options, limits.option.value);
}

/**
 * Add options to a poll.
 *
 * @param {object} api - a logged-in api
 * @param {number} pollId
 * @param {string[]} options
 * @param {boolean} vote - also vote for them
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} before anything is sent, when one is too long
 */
export async function addPollOptions(api, pollId, options, vote) {
    const refused = longOption(options, accountLimits(sessionSettings(api)).poll.option.value);
    if (refused) throw new Error(refused);
    return api.addPollOptions({
        pollId,
        options: options.map((content) => ({ content, voted: Boolean(vote) })),
        votedOptionIds: [],
    });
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
