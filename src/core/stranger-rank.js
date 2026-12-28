/**
 * Zalo's warning about an account that is not a friend: it ranks accounts, and shows a caution or a danger notice for
 * the two bad ranks while its setting `enable_warning_stranger` is on (it is, when the settings do not say).
 * Unverified: no such account has been seen. It ranks people only: My Documents, an Official Account and a bot have none.
 */
import { callRead } from "../zalo/reads.js";
import { accountKind, canBeStranger } from "./account-kind.js";
import { sessionSettings } from "./account-limits.js";
import { isKnownFriend } from "./typing.js";

const WARNINGS = Object.freeze({ GRAY: "caution", BLACK: "danger" });

/**
 * The warning Zalo shows about a user, as a field to add to their profile.
 *
 * @param {object} api - logged-in session
 * @param {string} userId
 * @param {object|null} [profile] - their profile, when it was read
 * @returns {Promise<{abnormal?: "caution"|"danger"}>} empty for a friend, for this account, for an account that is no
 *   person, and when there is nothing to warn about or Zalo does not say
 */
export async function strangerWarning(api, userId, profile = null) {
    if (isKnownFriend(userId) === true || Number(profile?.isFr) === 1) return {};
    if (!canBeStranger(accountKind(userId, { api, profile }).kind)) return {};
    try {
        if (String(api.getOwnId?.() ?? "") === String(userId)) return {};
        const on = sessionSettings(api).features?.enable_warning_stranger;
        if (on !== undefined && on !== null && !Number(on)) return {};
        const abnormal = WARNINGS[(await callRead(api, "profile-rank", { id: String(userId) }))?.userRank];
        return abnormal ? { abnormal } : {};
    } catch (e) {
        console.error(`[stranger-rank] Zalo did not give the account's rank: ${e.message}`);
        return {};
    }
}
