/**
 * Who is in a group, and what Zalo calls them.
 *
 * `group members` and the MCP tool `zalo_get_group_members` list members
 * through the same function, and `msg send` and that tool name uncached
 * members through the same lookup, so the CLI and an agent see one answer.
 * No message row or stored name is written: zalo.db's writers are the listener,
 * sync and `msg history`'s fetch (AGENTS.md §13), so a Zalo name looked up here is
 * used for the call that looked it up. Its contact name goes into the contact
 * book, as every profile read's does (src/core/contact-names.js), and the members
 * a group read lists are recorded as known to the account (src/core/known-ids.js).
 * The one other write is a group's exit, when Zalo answers it as disbanded or not
 * ours (src/core/group-exit.js).
 */

import { noteProfiles, pickName } from "./contact-names.js";
import { getGroupInfoWatched } from "./group-exit.js";
import { avatarOf } from "./people-details.js";

/**
 * How many member ids are asked for per request when a whole group is described. The session puts them in the request
 * URL, and Zalo asks in bounded batches too; 50 is the batch the group commands already use for `getGroupInfo`.
 */
export const MEMBER_BATCH = 50;

/**
 * A group's member uids, the way `group members` lists them.
 *
 * `getGroupInfo` takes an array, not a bare id. Its `memberIds` field is
 * always empty; the uids ride in `memVerList` as `"<uid>_<version>"` strings
 * (e.g. `"1000000000000000001_0"`).
 *
 * A group Zalo answers as disbanded (`removedsGroup`, 161) or not ours (not-a-member) is recorded as gone with the
 * open cache (src/core/group-exit.js), as Zalo does on the same answers.
 *
 * @param {object} api - logged-in session
 * @param {string} groupId
 * @returns {Promise<{found: boolean, name: string|null, uids: string[], totalMember: number, creatorId: string|null,
 *   adminIds: string[]}>} `found` is false when Zalo's answer does not include the group at all;
 *   `totalMember` is Zalo's own count, which can exceed `uids.length`
 */
export async function groupMemberUids(api, groupId) {
    let ownId = null;
    try {
        ownId = api.getOwnId?.() ?? null;
    } catch {
        /* no session id: nothing watched */
    }
    const result = await getGroupInfoWatched(api, ownId === null ? null : String(ownId), [String(groupId)]);
    const groupData = result?.gridInfoMap?.[groupId];
    const memVerList = groupData?.memVerList || [];
    const uids = memVerList.map((mv) => mv.split("_")[0]).filter(Boolean);
    const totalMember = groupData?.totalMember ?? uids.length;
    return {
        found: Boolean(groupData),
        name: groupData?.name ?? null,
        uids,
        totalMember,
        creatorId: groupData?.creatorId ? String(groupData.creatorId) : null,
        adminIds: Array.isArray(groupData?.adminIds) ? groupData.adminIds.map(String) : [],
    };
}

/**
 * What a member is in the group.
 *
 * @param {{creatorId: string|null, adminIds: string[]}} group - from {@link groupMemberUids}
 * @param {string} uid
 * @returns {"owner"|"admin"|"member"}
 */
export function memberRole(group, uid) {
    if (uid === group.creatorId) return "owner";
    return group.adminIds.includes(uid) ? "admin" : "member";
}

/**
 * Ask Zalo for the names of some users (`getGroupMembersInfo`), named as this account shows them.
 *
 * Member profiles are fetched the way Zalo shows a member list:
 * one request at a time, a bounded number of ids per request. The ids go
 * in the request URL, so `batchSize` keeps a large group's lookup from
 * outgrowing one URL. Keys come back as the uid, sometimes with the
 * `_0` version suffix.
 *
 * Each profile goes into the contact book (src/core/contact-names.js noteProfiles): its `displayName` is the name
 * this account knows the member by when it differs from their own `zaloName`. `names` is the name to show, alias
 * first (the owner's alias, else that contact name, else the Zalo name); `zaloNames` is the member's own name;
 * `avatars` is the member's picture.
 *
 * Never throws. A batch that fails leaves its uids unnamed and is reported in
 * `errors`, and the batches after it still run.
 *
 * @param {object} api - logged-in session
 * @param {string[]} uids
 * @param {{batchSize?: number}} [opts] - ids per request; all of them in one request by default
 * @returns {Promise<{names: Map<string, string>, zaloNames: Map<string, string>, avatars: Map<string, string>,
 *   errors: string[]}>} for those found
 */
export async function fetchMemberNames(api, uids, { batchSize = Infinity } = {}) {
    const names = new Map();
    const zaloNames = new Map();
    const avatars = new Map();
    const errors = [];
    const size = Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : uids.length;
    for (let i = 0; i < uids.length; i += size) {
        try {
            const profiles = (await api.getGroupMembersInfo(uids.slice(i, i + size)))?.profiles || {};
            const byUid = new Map();
            for (const [key, profile] of Object.entries(profiles)) {
                if (profile && typeof profile === "object") byUid.set(String(key).replace(/_0$/, ""), profile);
            }
            noteProfiles(byUid);
            for (const [uid, profile] of byUid) {
                const picked = pickName(uid, { ...profile, alias: undefined });
                if (picked.zaloName) zaloNames.set(uid, picked.zaloName);
                const avatar = avatarOf(profile);
                if (avatar) avatars.set(uid, avatar);
                if (picked.name && picked.source !== "uid") names.set(uid, picked.name);
            }
        } catch (e) {
            errors.push(e?.message || String(e));
        }
    }
    return { names, zaloNames, avatars, errors };
}
