/**
 * Group administration, as the MCP tool `zalo_group` reads Zalo's answers.
 *
 * Reshapers: only {@link joinInvitation} talks to Zalo, and nothing here writes zalo.db. Members are
 * listed by `src/core/group-members.js`; this file covers what that one does
 * not: a group's own details, and the outcome of creating a group or changing
 * its membership.
 */
import { extractErrorCode, toIso } from "./friend-requests.js";
import { isCommunityOf, isFrozen } from "./group-picture.js";
import { errorCodeOf } from "../zalo/errors.js";

/**
 * Zalo's error codes for leaving a group the account is not in. 167 ("Không thể rời nhóm") was measured on a live
 * account by leaving a group a second time; 166 is the code the previous engine documented on `leaveGroup` for the same situation
 * and has not been seen.
 */
export const NOT_A_MEMBER_CODES = Object.freeze([166, 167]);

/** Why Zalo did not add someone to a group, by the code it gives for them. */
const ADD_MEMBER_REASONS = Object.freeze({
    "-100": "not a Zalo user",
    122: "does not take messages from strangers",
    166: "this account may not add members here",
    172: "the community is full",
    173: "is already in as many groups as Zalo allows",
    175: "blocked from the group by its owner or an admin",
    177: "over the limit of groups, theirs or this one's",
    178: "already a member",
    183: "the group is full",
    188: "does not let strangers add them to a community",
    189: "is already in as many groups as Zalo allows",
    190: "the group's invite link is off, so no invitation was sent",
    215: "one of you has blocked the other",
    240: "waiting for an admin's approval",
    244: "not in the phone book",
    245: "invited; they have to accept",
    246: "the group's invite link is off, so no invitation was sent",
    247: "does not want to join this group",
    248: "does not want to join this group again",
    252: "already waiting for an admin's approval",
    257: "may not join at the moment",
    259: "this may not be changed at the moment",
    262: "already invited; they have not accepted yet",
    263: "invited; they have to accept",
    264: "the group is large, so they were invited instead",
    271: "the group's owner has to update or verify their Zalo profile first",
    280: "their Zalo app is too old for disappearing messages, which this group uses",
    281: "is in as many conversations with disappearing messages as Zalo allows",
    283: "the group would have too many members for disappearing messages",
    306: "blocked from the group by its owner or an admin",
    317: "the group's invite link is off, so no invitation was sent",
    833: "is in as many conversations that block sharing as Zalo allows",
});

/**
 * The known codes of an `error_data`, in words.
 *
 * @param {Record<string, string[]>|null|undefined} errorData - code -> the ids it applies to
 * @returns {Record<string, string>|null} code -> reason, null when no code is known
 */
export function addMemberReasons(errorData) {
    const known = Object.keys(errorData ?? {}).filter((code) => Object.hasOwn(ADD_MEMBER_REASONS, code));
    return known.length ? Object.fromEntries(known.map((code) => [code, ADD_MEMBER_REASONS[code]])) : null;
}

/** `{reasons}` when some code of `errorData` is known, else nothing to add. */
function reasonsIn(errorData) {
    const reasons = addMemberReasons(errorData);
    return reasons ? { reasons } : {};
}

/** What Zalo's refusal of an administration call means, by its code. */
const ADMIN_ERRORS = Object.freeze({
    186: "this account owns as many communities as Zalo allows",
    187: "every member who could take the community owns as many communities as Zalo allows",
    271: "the owner has to update or verify their Zalo profile first",
    33333: "a bot is in the group: remove it first",
});

/**
 * An administration call's error, with what its code means when that is known.
 *
 * @param {Error & {code?: number}} e
 * @returns {string}
 */
export function groupAdminError(e) {
    const code = Number(e?.code ?? extractErrorCode(e?.message));
    return Object.hasOwn(ADMIN_ERRORS, code) ? `${e.message}: ${ADMIN_ERRORS[code]}` : (e?.message ?? String(e));
}

/** Zalo's answer to an accepted invitation whose group lets nobody in before an admin approves. */
const WAITS_FOR_APPROVAL = 240;

/**
 * Accept a group invitation, and say whether the account is in the group or waits for an admin.
 *
 * @param {object} api - logged-in session
 * @param {string} groupId
 * @returns {Promise<{groupId: string, status: "joined"|"waiting_approval"}>}
 * @throws {Error} Zalo's refusal
 */
export async function joinInvitation(api, groupId) {
    try {
        await api.joinGroupInviteBox(groupId);
        return { groupId, status: "joined" };
    } catch (e) {
        if (Number(errorCodeOf(e)) !== WAITS_FOR_APPROVAL) throw e;
        return { groupId, status: "waiting_approval" };
    }
}

/** Zalo's code ("Nhóm không có thành viên.") for removing someone who is not in the group, measured live. */
export const REMOVE_NOT_IN_GROUP = 165;

/**
 * The details of one group out of `getGroupInfo`'s answer.
 *
 * Zalo answers `getGroupInfo([id])` with `gridInfoMap` keyed by group id; a
 * group the account is not in is simply absent. The member list is left out
 * on purpose (`zalo_get_group_members` owns it, with names); only its size is
 * reported.
 *
 * @param {object|null|undefined} result - what `api.getGroupInfo([groupId])` returned
 * @param {string} groupId
 * @param {{details?: boolean}} [opts] - also `globalId`, `subType`, `status`, `version`, `e2ee` (as Zalo gives them)
 *   and `approvalOn`: Zalo asks for an admin's approval when either `joinAppr` or `addMemberOnly` is set
 * @returns {object|null} null when Zalo's answer does not include the group
 */
export function groupInfoFrom(result, groupId, { details = false } = {}) {
    const g = result?.gridInfoMap?.[groupId];
    if (!g) return null;
    return {
        groupId: String(g.groupId ?? groupId),
        name: g.name ?? null,
        description: g.desc || null,
        type: g.type ?? null,
        ...(isCommunityOf(g.type, g.totalMember) && { community: true }),
        creatorId: g.creatorId ?? null,
        adminIds: Array.isArray(g.adminIds) ? g.adminIds.map(String) : [],
        totalMember: g.totalMember ?? null,
        maxMember: g.maxMember ?? null,
        createdAt: toIso(g.createdTime),
        avatar: g.fullAvt || g.avt || null,
        visibility: g.visibility ?? null,
        pendingApproval: Array.isArray(g.pendingApprove?.uids) ? g.pendingApprove.uids.length : 0,
        settings: g.setting ?? null,
        // Nobody may write there for now (./group-picture.js).
        ...(isFrozen(g.status) && { sendFrozen: true }),
        ...(details && {
            globalId: g.globalId ? String(g.globalId) : null,
            subType: g.subType ?? null,
            status: g.status ?? null,
            version: g.version ?? null,
            e2ee: g.e2ee ?? null,
            approvalOn: g.setting ? Boolean(Number(g.setting.joinAppr) || Number(g.setting.addMemberOnly)) : null,
        }),
    };
}

/**
 * The outcome of `createGroup`.
 *
 * Zalo spells the success list `sucessMembers`; both spellings are read so a
 * fixed typo upstream does not empty it. Zalo's list includes the account that
 * created the group (measured live: asking for one member returns two ids), so
 * `added` keeps only the members that were asked for.
 *
 * @param {object|null|undefined} result
 * @param {string[]} requested - the member ids that were asked for
 * @returns {{groupId: string|null, added: string[], failed: string[], existed?: true, reasons?: Record<string, string>}}
 */
export function createdGroupFrom(result, requested) {
    const failed = (result?.errorMembers ?? []).map(String);
    const given = result?.sucessMembers ?? result?.successMembers;
    const added = Array.isArray(given)
        ? given.map(String).filter((id) => requested.includes(id))
        : requested.filter((id) => !failed.includes(id));
    const groupId = result?.groupId ? String(result.groupId) : null;
    // Zalo gives the group that already has exactly these people instead of a second one.
    const existed = Boolean(result?.existGroup);
    return { groupId, added, failed, ...(existed && { existed }), ...reasonsIn(result?.error_data) };
}

/**
 * The outcome of `addUserToGroup` / `removeUserFromGroup`: which of the
 * requested members Zalo refused, and why.
 *
 * `error_data` (add only) maps an error code to the ids it applies to.
 *
 * @param {object|null|undefined} result
 * @param {string[]} requested - the member ids that were asked for
 * @returns {{done: string[], failed: string[], errorData: Record<string, string[]>|null,
 *   reasons?: Record<string, string>}} `reasons`: the known codes of `errorData` in words
 */
export function memberChangeFrom(result, requested) {
    const failed = (result?.errorMembers ?? []).map(String);
    const data = result?.error_data;
    const errorData = data && typeof data === "object" && Object.keys(data).length > 0 ? data : null;
    return { done: requested.filter((id) => !failed.includes(id)), failed, errorData, ...reasonsIn(errorData) };
}
