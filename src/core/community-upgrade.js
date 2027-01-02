/**
 * Making a community of a group the account owns, and verifying the account for it.
 *
 * Both are a person's own: an upgrade cannot be undone, and the verification message is a real message from Zalo to the
 * account's owner. So nothing here runs by itself or a second time: one call is one request, never repeated.
 *
 * - {@link communityCheck} asks everything Zalo looks at before an upgrade and changes nothing.
 * - {@link upgradeToCommunity} checks again and then asks for the upgrade, once. An answer that never came is said as
 *   such (`RESULT_UNKNOWN`): only reading the group again tells. While one runs, and for some minutes after an unknown
 *   end, another for the same group is refused (`UPGRADE_UNDER_WAY`) with nothing sent, and the check says so too. A
 *   short time after a success the group counts as a community, though Zalo may still list it as a group. This is known
 *   in one process only: a command of the CLI that runs beside a server does not see the server's upgrade.
 * - {@link verificationStatus} reads whether the account is verified; once it is, it is not asked again.
 * - {@link sendVerificationMessage} has Zalo send its owner the message to verify with. Zalo takes one each few minutes
 *   and a few in a longer time, and says when the next is allowed.
 *
 * zBusiness packages and their terms are not part of this: a person settles those with Zalo.
 */
import { accountKind, ACCOUNT_KIND } from "./account-kind.js";
import { accountLimits, packageIdOf, sessionSettings } from "./account-limits.js";
import { groupAdminError } from "./group-admin.js";
import { getGroupInfoWatched } from "./group-exit.js";
import { isCommunityOf, knownOwned } from "./group-picture.js";
import { isRefusal } from "../zalo/errors.js";

/** What Zalo says of the account, by its number; any other number is `unknown`. */
const VERIFICATION = Object.freeze({
    1: "verified",
    "-1": "failed",
    "-2": "pending",
    "-3": "pending",
    "-4": "needed",
    "-5": "needed",
    "-6": "failed",
});
const VERIFIED = 1;

/** Zalo's refusals of the verification message: one was sent just now, or too many were. */
export const MESSAGE_TOO_SOON = 827;
export const MESSAGE_TOO_MANY = 828;
/** Zalo's number for a bot in the group. */
const BOT_IN_GROUP = 33333;

/** Groups in one request for their owners. */
const GROUPS_PER_READ = 100;

/**
 * How long everything looked at before an upgrade may take together. A client that waits a minute for its answer
 * still waits when the one request goes out (which ends within the session's own 10 s): never one it gave up on.
 */
export const CHECK_LIMIT_MS = 25_000;
/** How long one part of the check may take that Zalo settles itself when it is not read. */
const PART_LIMIT_MS = 7000;
/** How long after an upgrade without an answer no other is sent for the group. */
export const UNKNOWN_KEPT_MS = 5 * 60_000;
/** How long after a success the group counts as a community, whatever Zalo's list of groups still says. */
export const DONE_KEPT_MS = 2 * 60_000;

/** Why nothing was asked of Zalo, or what became of it: `code` of a {@link CommunityError}. */
export const COMMUNITY_CODES = Object.freeze({
    NOT_READ: "GROUP_NOT_READ",
    ALREADY: "ALREADY_COMMUNITY",
    NOT_OWNER: "NOT_OWNER",
    BOT: "BOT_IN_GROUP",
    OWNED: "COMMUNITIES_FULL",
    PLAN: "COMMUNITY_NOT_ALLOWED",
    NOT_VERIFIED: "ACCOUNT_NOT_VERIFIED",
    REFUSED: "ZALO_REFUSED",
    UNKNOWN: "RESULT_UNKNOWN",
    TOO_SOON: "MESSAGE_TOO_SOON",
    TOO_MANY: "MESSAGE_TOO_MANY",
    NOT_SENT: "MESSAGE_NOT_SENT",
    UNDER_WAY: "UPGRADE_UNDER_WAY",
    TOO_SLOW: "CHECK_TOO_SLOW",
});
const C = COMMUNITY_CODES;

/** What each refusal before any change says. */
const WORDS = {
    [C.NOT_READ]: "Zalo's answer does not include this group, so nothing was sent.",
    [C.ALREADY]: "This group is a community already. Nothing was sent.",
    [C.NOT_OWNER]: "Only the group's owner can make it a community. Nothing was sent.",
    [C.BOT]: "A bot is in the group: remove it first. Nothing was sent.",
    [C.OWNED]: "This account owns as many communities as Zalo allows. Nothing was sent.",
    [C.PLAN]: "Zalo does not let this account own a community. Nothing was sent.",
    [C.NOT_VERIFIED]: "Zalo asks that the account is verified first. Nothing was sent.",
    [C.UNDER_WAY]:
        "An upgrade of this group was asked for already, and its result is not known yet. Nothing more was sent: read " +
        "the group again in a few minutes.",
    [C.TOO_SLOW]: "Zalo did not answer everything looked at before an upgrade in time. Nothing was sent.",
};

/** An upgrade or a verification message that did not happen, or of which the result is not known. */
export class CommunityError extends Error {
    /**
     * @param {string} code - one of {@link COMMUNITY_CODES}
     * @param {string} [message]
     * @param {{zaloMessage?: string|null, zaloCode?: number|null, retryAt?: number|null}} [more] - `zaloMessage`: Zalo's
     *   own sentence; `retryAt`: when another message may be asked for (epoch ms)
     */
    constructor(code, message = WORDS[code] ?? code, { zaloMessage = null, zaloCode = null, retryAt = null } = {}) {
        super(message);
        this.name = "CommunityError";
        this.code = code;
        Object.assign(this, { zaloMessage, zaloCode, retryAt });
    }
}

const textOf = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const numberOf = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Zalo's own sentence for a person in an answer or an error's data, or null. */
const sentenceIn = (data) => textOf(data?.error_message_localize);

/** The upgrades that run, had no answer or went through a short time ago, by `own:group`; `until`: how long that holds. */
const asked = new Map();
const keyOf = (ownId, groupId) => `${ownId ?? ""}:${groupId}`;

/**
 * Whether an upgrade of this group runs in this process, or ended without an answer or with a success a short time ago.
 *
 * @param {{groupId: string, ownId: string, now?: number}} where
 * @returns {{underWay: "running"|"unknown", retryAt?: number}|{done: true}|null} `retryAt`: from when another may be
 *   asked for
 */
export function upgradeUnderWay({ groupId, ownId, now = Date.now() }) {
    const key = keyOf(ownId, groupId);
    const held = asked.get(key);
    if (!held) return null;
    if (held.state === "running") return { underWay: "running" };
    if (held.until > now) return held.state === "done" ? { done: true } : { underWay: "unknown", retryAt: held.until };
    asked.delete(key);
    return null;
}

/** What `work` brings, or `late()` thrown after `ms`; what comes later is dropped. */
async function within(ms, work, late) {
    let timer;
    const over = new Promise((_, reject) => {
        timer = setTimeout(() => reject(late()), ms);
    });
    try {
        return await Promise.race([work, over]);
    } finally {
        clearTimeout(timer);
    }
}

/** Accounts that were answered as verified, by uid: that does not end. */
const verified = new Set();

/**
 * Whether Zalo has verified the account.
 *
 * @param {object} api - logged-in session
 * @param {string} ownId
 * @returns {Promise<{status: number|null, state: "verified"|"needed"|"pending"|"failed"|"unknown"}>}
 */
export async function verificationStatus(api, ownId) {
    if (verified.has(String(ownId))) return { status: VERIFIED, state: VERIFICATION[VERIFIED] };
    const status = numberOf((await api.getVerificationStatus())?.status);
    if (status === VERIFIED && ownId) verified.add(String(ownId));
    return { status, state: VERIFICATION[status] ?? "unknown" };
}

/** How many communities the account owns: groups already read by this process, and the others read now. */
async function communitiesOwned(api, ownId, state) {
    const all = Object.keys((await api.getAllGroups())?.gridVerMap ?? {});
    let owned = 0;
    const unread = [];
    for (const id of all) {
        const held = knownOwned(id, ownId);
        if (held === null) unread.push(id);
        else if (held) owned++;
    }
    for (let i = 0; i < unread.length && !state.late; i += GROUPS_PER_READ) {
        const reply = await getGroupInfoWatched(api, ownId, unread.slice(i, i + GROUPS_PER_READ));
        for (const g of Object.values(reply?.gridInfoMap ?? {}))
            if (String(g?.creatorId) === ownId && isCommunityOf(g?.type, g?.totalMember)) owned++;
    }
    return owned;
}

/** A part of the check that may fail without ending it: Zalo decides what could not be read. */
async function part(missing, name, read) {
    const state = { late: false };
    try {
        return await within(PART_LIMIT_MS, read(state), () => {
            state.late = true;
            return new Error("Zalo did not answer in time");
        });
    } catch (e) {
        missing.push({ what: name, reason: String(e?.message ?? e).slice(0, 160) });
        return null;
    }
}

/**
 * What Zalo looks at before it makes a community of a group. Nothing is changed and no message is sent.
 *
 * In Zalo's order: the owner, not a community yet, no bot in it, room for one more community, a verified account. The
 * first that does not hold is `reason`; the later ones are then not asked for.
 *
 * @param {object} api - logged-in session
 * @param {{groupId: string, ownId: string}} where
 * @returns {Promise<{groupId: string, name: string|null, members: number|null, allowed: boolean, reason?: string,
 *   zaloMessage?: string, bots?: string[], owned?: number, ownedMax?: number, maxMembers: number|null,
 *   fromMembers: number, anySize: boolean|null, verification?: object,
 *   notRead?: Array<{what: string, reason: string}>, underWay?: "running"|"unknown", retryAt?: number}>} `reason`:
 *   one of {@link COMMUNITY_CODES}; `notRead`: what Zalo did not answer, which its own check then settles; `underWay`:
 *   an upgrade of this group runs, or ended without an answer (until `retryAt`)
 * @throws {CommunityError} `NOT_READ` when the group is not in Zalo's answer, `TOO_SLOW` past `limitMs`
 */
export async function communityCheck(api, { groupId, ownId, limitMs = CHECK_LIMIT_MS }) {
    const check = await inTime(api, { groupId, ownId, limitMs });
    const held = upgradeUnderWay({ groupId, ownId });
    if (!held) return check;
    if (check.reason === C.ALREADY) {
        // That upgrade did come through: nothing is unknown any more.
        if (held.underWay === "unknown") asked.delete(keyOf(ownId, groupId));
        return check;
    }
    return held.done
        ? { ...check, allowed: false, reason: C.ALREADY }
        : { ...check, allowed: false, reason: C.UNDER_WAY, ...held };
}

const inTime = (api, { groupId, ownId, limitMs }) =>
    within(limitMs, lookAt(api, { groupId, ownId }), () => new CommunityError(C.TOO_SLOW));

/** {@link communityCheck} without a time limit, and without what this process asked for before. */
async function lookAt(api, { groupId, ownId }) {
    const own = String(ownId ?? "");
    const reply = await getGroupInfoWatched(api, own || null, [String(groupId)]);
    const g = reply?.gridInfoMap?.[groupId];
    if (!g) throw new CommunityError(C.NOT_READ);
    const settings = sessionSettings(api);
    const general = accountLimits(settings).community;
    const out = {
        groupId: String(groupId),
        name: g.name ?? null,
        members: numberOf(g.totalMember),
        allowed: false,
        maxMembers: general.members.value,
        fromMembers: general.from.value,
        anySize: null,
    };
    const no = (reason, more = {}) => ({ ...out, ...more, reason });
    if (isCommunityOf(g.type, g.totalMember)) return no(C.ALREADY);
    if (!own || String(g.creatorId) !== own) return no(C.NOT_OWNER);
    const uids = (Array.isArray(g.memVerList) ? g.memVerList : []).map((m) => String(m).split("_")[0]);
    const bots = uids.filter((id) => accountKind(id, { api }).kind === ACCOUNT_KIND.BOT);
    if (bots.length) return no(C.BOT, { bots });

    const notRead = [];
    const unknown = uids.filter((id) => id !== own && !accountKind(id, { api }).kind).length;
    const unlisted = Math.max(0, (out.members ?? 0) - uids.length);
    if (unknown + unlisted)
        notRead.push({
            what: "bots",
            reason: `whether ${unknown + unlisted} of the members are bots is not known here`,
        });
    const account = await part(notRead, "account", () => api.fetchAccountInfo());
    const profile = account?.profile ?? account;
    const limits = accountLimits(settings, { pkgId: packageIdOf(profile) });
    out.anySize = limits.community.anySize.value;
    const max = limits.communitiesOwned.value;
    const owned = await part(notRead, "communities", (state) => communitiesOwned(api, own, state));
    if (owned !== null) out.owned = owned;
    if (max !== null) out.ownedMax = max;
    // Zalo's own count is asked for where the account's numbers do not already say yes, and for a business account.
    if (owned === null || max === null || owned >= max || profile?.isEnterpriseAccount) {
        const quota = await part(notRead, "quota", () => api.getCommunityQuota(groupId));
        if (quota && !Number(quota.canUpgr)) {
            const zaloMessage = sentenceIn(quota);
            return no(max === 0 ? C.PLAN : C.OWNED, {
                ...(zaloMessage && { zaloMessage }),
                ...(notRead.length && { notRead }),
            });
        }
    }
    const verification = await part(notRead, "verification", () => verificationStatus(api, own));
    if (verification) out.verification = verification;
    const rest = notRead.length ? { notRead } : {};
    if (verification && !["verified", "unknown"].includes(verification.state)) return no(C.NOT_VERIFIED, rest);
    return { ...out, allowed: true, ...rest };
}

/**
 * Make a community of a group: checked first, then asked for once. It cannot become a group again.
 *
 * @param {object} api - logged-in session
 * @param {{groupId: string, ownId: string}} where
 * @returns {Promise<{groupId: string}>}
 * @throws {CommunityError} before anything was sent (`UPGRADE_UNDER_WAY`: another call for this group runs, or had no
 *   answer a short time ago; `ALREADY_COMMUNITY`: one went through), for Zalo's refusal (with its own sentence), or `RESULT_UNKNOWN` when the answer did not
 *   come: the group has to be read again, and nothing may be sent a second time before that
 */
export async function upgradeToCommunity(api, { groupId, ownId, limitMs = CHECK_LIMIT_MS }) {
    const held = upgradeUnderWay({ groupId, ownId });
    if (held?.done) throw new CommunityError(C.ALREADY);
    if (held) throw new CommunityError(C.UNDER_WAY, undefined, { retryAt: held.retryAt ?? null });
    const key = keyOf(ownId, groupId);
    // Before anything is awaited, so that of two calls at once only one goes on.
    asked.set(key, { state: "running" });
    let after = null;
    try {
        const made = await askForUpgrade(api, { groupId, ownId, limitMs });
        after = { state: "done", until: Date.now() + DONE_KEPT_MS };
        return made;
    } catch (e) {
        if (e.code === C.UNKNOWN) after = { state: "unknown", until: Date.now() + UNKNOWN_KEPT_MS };
        throw e;
    } finally {
        if (after) asked.set(key, after);
        else asked.delete(key);
    }
}

/** The check and the one request of {@link upgradeToCommunity}. */
async function askForUpgrade(api, { groupId, ownId, limitMs }) {
    const check = await inTime(api, { groupId, ownId, limitMs });
    if (!check.allowed) throw new CommunityError(check.reason, undefined, { zaloMessage: check.zaloMessage });
    try {
        await api.upgradeGroupToCommunity(groupId);
    } catch (e) {
        if (!isRefusal(e))
            throw new CommunityError(
                C.UNKNOWN,
                "Zalo's answer did not come, so it is not known whether the group was upgraded. Read the group again " +
                    `before anything else; do not ask for the upgrade a second time. (${e.message})`,
            );
        const zaloCode = numberOf(e.code);
        throw new CommunityError(zaloCode === BOT_IN_GROUP ? C.BOT : C.REFUSED, groupAdminError(e), {
            zaloMessage: sentenceIn(e.data) ?? textOf(e.message),
            zaloCode,
        });
    }
    return { groupId: String(groupId) };
}

/**
 * Have Zalo send the account's owner the message to verify the account with. The rest is done on the phone, in that
 * message; whether it worked is told by {@link verificationStatus} only.
 *
 * @param {object} api - logged-in session
 * @param {{groupId: string, ownId: string, now?: number}} where - the group it is for, which the message names
 * @returns {Promise<{sent: boolean, state?: string, retryAt?: number}>} `sent` false with `state` when the account is
 *   verified already; `retryAt`: when Zalo takes the next one
 * @throws {CommunityError} `MESSAGE_TOO_SOON`, `MESSAGE_TOO_MANY` or `MESSAGE_NOT_SENT` with `retryAt`, `RESULT_UNKNOWN`
 */
export async function sendVerificationMessage(api, { groupId, ownId, now = Date.now() }) {
    const own = String(ownId ?? "");
    const reply = await getGroupInfoWatched(api, own || null, [String(groupId)]);
    const g = reply?.gridInfoMap?.[groupId];
    if (!g) throw new CommunityError(C.NOT_READ);
    if (!own || String(g.creatorId) !== own)
        throw new CommunityError(C.NOT_OWNER, "Only the group's owner verifies for it. Nothing was sent.");
    const { state } = await verificationStatus(api, own);
    if (state === "verified") return { sent: false, state };
    const { messageDelayMs } = accountLimits(sessionSettings(api)).community;
    const retryAt = now + messageDelayMs.value;
    try {
        await api.sendVerificationMessage({
            groupName: g.name ?? null,
            purpose: isCommunityOf(g.type, g.totalMember) ? "ADD_COMMUNITY_MEMBER" : "UPGRADE_COMMUNITY",
        });
    } catch (e) {
        const zaloCode = numberOf(e.code);
        const next = { retryAt: numberOf(e.data?.next_action_allowed_at) ?? retryAt, zaloCode };
        if (zaloCode === MESSAGE_TOO_SOON)
            throw new CommunityError(C.TOO_SOON, "A verification message was sent a short time ago.", next);
        if (zaloCode === MESSAGE_TOO_MANY)
            throw new CommunityError(C.TOO_MANY, "Too many verification messages were asked for.", next);
        if (isRefusal(e)) throw new CommunityError(C.NOT_SENT, e.message, { ...next, zaloMessage: textOf(e.message) });
        throw new CommunityError(
            C.UNKNOWN,
            `Zalo's answer did not come, so the message may have been sent: look in Zalo first. (${e.message})`,
            next,
        );
    }
    return { sent: true, retryAt };
}
