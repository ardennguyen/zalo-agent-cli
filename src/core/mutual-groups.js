/**
 * The groups this account shares with one user, as Zalo shows them: "Nhóm chung (N)" on a profile and in a new
 * chat, for friends and strangers alike.
 *
 * They come from the profile's extra fields (`/api/social/profile/extra`, cmd 11864: `groupIds`), the read
 * `profile-extra` here (src/zalo/reads.js), and a group that is a hidden chat is left
 * out. Names come from the groups' own info. Nothing here writes zalo.db.
 */
import { callRead } from "../zalo/reads.js";
import { getGroupInfoWatched } from "./group-exit.js";
import { groupSize, pictureMembersOf, sendFrozen, sendLocked } from "./group-picture.js";
import { photosOf } from "./people-details.js";
import { pictureOf } from "./pictures.js";
import { picturePeople } from "./stored-names.js";

/** Group ids per group-info request when naming them. */
const NAME_BATCH = 50;

/**
 * The names of some groups, from their info; a group whose name could not be read is absent. Never throws.
 *
 * @param {object} api
 * @param {string[]} groupIds
 * @param {{ownId?: string|null}} [opts]
 * @returns {Promise<Map<string, string>>}
 */
export async function groupNames(api, groupIds, { ownId = null } = {}) {
    const nameOf = new Map();
    const ids = [...new Set(groupIds.map(String))];
    for (let i = 0; i < ids.length; i += NAME_BATCH) {
        const batch = ids.slice(i, i + NAME_BATCH);
        try {
            const res = await getGroupInfoWatched(api, ownId ? String(ownId) : null, batch);
            for (const id of batch) {
                const name = res?.gridInfoMap?.[id]?.name;
                if (name) nameOf.set(id, String(name));
            }
        } catch {
            /* names are a courtesy: the ids and the count stand without them */
        }
    }
    return nameOf;
}

/**
 * What a row shows of a group beside its name, from what the last group read said: its picture, how many members it
 * has, and for one without a picture the members who make it (./group-picture.js). A request is never made for it.
 *
 * @param {string} groupId
 * @param {string|null} ownId
 * @returns {{avatarUrl?: string, memberCount?: number, sendLocked?: true, sendFrozen?: true,
 *   avatarMembers?: object[]}} what is known
 */
export function groupFace(groupId, ownId) {
    const avatarUrl = pictureOf(groupId, { group: true });
    const memberCount = groupSize(groupId);
    const members = avatarUrl ? [] : pictureMembersOf(groupId, ownId);
    return {
        ...(avatarUrl && { avatarUrl }),
        ...(memberCount && { memberCount }),
        ...(sendLocked(groupId, ownId) && { sendLocked: true }),
        ...(sendFrozen(groupId) && { sendFrozen: true }),
        ...(members.length > 0 && { avatarMembers: picturePeople(members) }),
    };
}

/**
 * The groups shared with `userId`.
 *
 * @param {object} api - logged-in session
 * @param {string} userId
 * @param {object} [opts]
 * @param {string|null} [opts.ownId] - for the group-info watch (a group answered as gone is recorded)
 * @param {{isHidden: (id: string) => boolean}|null} [opts.hidden] - hidden chats to leave out; null keeps all
 * @param {boolean} [opts.names] - also read the groups' names (default true)
 * @returns {Promise<{count: number, groups: {groupId: string, name: string|null}[], hiddenLeftOut: number}>}
 * @throws Zalo's error when the profile read fails
 */
export async function mutualGroupsOf(api, userId, opts) {
    return sharedGroups(api, await callRead(api, "profile-extra", { id: String(userId) }), opts);
}

/** The shared groups the extra fields name. */
async function sharedGroups(api, data, { ownId = null, hidden = null, names = true } = {}) {
    const all = [...new Set((Array.isArray(data?.groupIds) ? data.groupIds : []).map(String).filter(Boolean))];
    const shown = hidden ? all.filter((id) => !hidden.isHidden(id)) : all;
    const nameOf = names ? await groupNames(api, shown, { ownId }) : new Map();
    return {
        count: shown.length,
        groups: shown.map((groupId) => ({ groupId, name: nameOf.get(groupId) ?? null })),
        hiddenLeftOut: all.length - shown.length,
    };
}

/**
 * {@link mutualGroupsOf} for a reply that must not fail because of it: the result, or `{error}`.
 *
 * @param {object} api
 * @param {string|null|undefined} userId
 * @param {Parameters<typeof mutualGroupsOf>[2]} [opts]
 * @returns {Promise<Awaited<ReturnType<typeof mutualGroupsOf>>|{error: string}|null>} null without a user id
 */
export async function mutualGroupsOrError(api, userId, opts) {
    if (userId === undefined || userId === null || userId === "") return null;
    try {
        return await mutualGroupsOf(api, userId, opts);
    } catch (e) {
        return { error: `could not read the shared groups: ${e.message}` };
    }
}

/**
 * What a profile shows from its extra fields: the shared groups ({@link mutualGroupsOf}) and the photos the person
 * shares, from one read. Never throws; `photos` is left out when the read failed.
 *
 * @param {object} api
 * @param {string|null|undefined} userId
 * @param {Parameters<typeof mutualGroupsOf>[2]} [opts]
 * @returns {Promise<{mutualGroups: object|null, photos?: {total: number, urls: string[]}}>}
 */
export async function profileExtraOrError(api, userId, opts) {
    if (userId === undefined || userId === null || userId === "") return { mutualGroups: null };
    try {
        const data = await callRead(api, "profile-extra", { id: String(userId) });
        return { mutualGroups: await sharedGroups(api, data, opts), photos: photosOf(data) };
    } catch (e) {
        return { mutualGroups: { error: `could not read the shared groups: ${e.message}` } };
    }
}

/**
 * The line a person reads: "2 mutual groups: A, B" / "No mutual groups".
 *
 * @param {Awaited<ReturnType<typeof mutualGroupsOrError>>} m
 * @returns {string}
 */
export function mutualGroupsLine(m) {
    if (!m) return "Mutual groups: ?";
    if (m.error) return `Mutual groups: ? (${m.error})`;
    if (m.count === 0) return "No mutual groups";
    const list = m.groups.map((g) => (g.name ? `${g.name} (${g.groupId})` : g.groupId)).join(", ");
    return `${m.count} mutual group${m.count === 1 ? "" : "s"}: ${list}`;
}
