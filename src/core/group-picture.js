/**
 * The picture of a group that has none of its own: Zalo draws it from the group's first members, with the number of
 * members in the last place when there are more than four.
 *
 * Nothing is asked for it. Every group read lists the members (`memVerList`) with the owner, the admins and the count;
 * the first of them are kept here, in Zalo's order, and the live member events of a group keep them true. The names and
 * pictures of those people come from the store (./contact-names.js, ./pictures.js).
 */
import { getDbGeneration } from "./db.js";

/** The places in such a picture. */
export const PICTURE_PLACES = 4;
/** Members kept of each group: enough to fill the places again after some of the first have left. */
const KEPT = 24;

const book = { generation: -1, groups: new Map() };

/** The book for the database open now: another account's groups are not this one's. */
function current() {
    const generation = getDbGeneration();
    if (book.generation !== generation) Object.assign(book, { generation, groups: new Map() });
    return book.groups;
}

const idOf = (v) => {
    const id = String(v ?? "").split("_")[0];
    return id && id !== "0" && id !== "-1" ? id : null;
};
const listOf = (v) => (Array.isArray(v) ? v : []);
const count = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** A group's `type` when it is a community. */
export const COMMUNITY = 2;

/** A group nobody may write in is read again when it is opened, at most this often, as Zalo does. */
export const FROZEN_READ_MS = 60 * 60_000;

/** A group of no type (0) is a community above this many members. */
const COMMUNITY_ABOVE = 100;

/**
 * Whether a group is a community: by its type, or a group of type 0 by its size, as Zalo counts it.
 *
 * @param {unknown} type - `type` of a group's info; 1 is a normal group of any size
 * @param {unknown} totalMember
 * @returns {boolean}
 */
export const isCommunityOf = (type, totalMember) =>
    Number(type) === COMMUNITY || ((type === 0 || type === "0") && Number(totalMember) > COMMUNITY_ABOVE);

/** Whether a group's settings let only its owner and admins write. */
const onlyAdminsWrite = (setting) => Number(setting?.lockSendMsg) === 1;

/**
 * Whether Zalo holds a group's members back from writing for a time. A group's `status` is a set of reasons, one bit
 * each: with any of them set nobody writes there, the owner and the admins included.
 *
 * @param {unknown} status - `status` of a group's info
 * @returns {boolean} false as well when it is missing or no such number
 */
export const isFrozen = (status) => isStatus(status) && status > 0;

/** Whether a group's `status` is one that says something: a whole number, 0 for none. */
export const isStatus = (status) => typeof status === "number" && Number.isSafeInteger(status) && status >= 0;

/**
 * Take the members a group read lists: the owner first, then the admins, then the others as Zalo gives them.
 *
 * @param {object|null|undefined} infoMap - `gridInfoMap`: group id -> its info; one without a member list says nothing
 */
export function noteGroupMembers(infoMap) {
    if (!infoMap || typeof infoMap !== "object") return;
    const groups = current();
    for (const [groupId, g] of Object.entries(infoMap)) {
        const listed = new Set(listOf(g?.memVerList).map(idOf).filter(Boolean));
        if (!listed.size) {
            // No members told: those known stay, and what it says of writing there counts.
            const held = groups.get(String(groupId));
            if (held && isStatus(g?.status)) Object.assign(held, { frozen: isFrozen(g.status), checkedAt: Date.now() });
            continue;
        }
        const creatorId = idOf(g.creatorId);
        const first = [creatorId, ...listOf(g.adminIds).map(idOf)].filter((id) => listed.has(id));
        groups.set(String(groupId), {
            ids: [...new Set([...first, ...listed])].slice(0, KEPT),
            total: count(g.totalMember) || listed.size,
            creatorId,
            adminIds: listOf(g.adminIds).map(idOf).filter(Boolean),
            locked: onlyAdminsWrite(g.setting),
            frozen: isFrozen(g.status),
            checkedAt: Date.now(),
            type: g.type,
            members: listed,
        });
    }
}

/**
 * Follow a live member event of a group already read: who came, who went, the new owner, and the count it gives.
 *
 * @param {object} event - the listener's `group_event`
 * @returns {boolean} whether the group has to be read again: its status changed and the event does not say to what, or
 *   its kind did and the group was never read
 */
export function noteMemberEvent(event) {
    const d = event?.data;
    const act = String(event?.act ?? event?.type ?? "");
    const held = current().get(String(event?.threadId ?? ""));
    if (act === "update_status") {
        if (!isStatus(d?.status)) return Boolean(event?.threadId);
        if (held) Object.assign(held, { frozen: isFrozen(d.status), checkedAt: Date.now() });
        return false;
    }
    if (act === "group_type" && !held) return Boolean(event?.threadId);
    if (!held || !d) return false;
    const people = listOf(d.updateMembers)
        .map((m) => idOf(m?.id ?? m))
        .filter(Boolean);
    const total = count(d.totalMembers);
    if (d.groupSetting && typeof d.groupSetting === "object" && d.groupSetting.lockSendMsg !== undefined)
        held.locked = onlyAdminsWrite(d.groupSetting);
    // A group can become a community, never the other way.
    if (Number(d.groupType) === COMMUNITY) held.type = COMMUNITY;
    if (act === "join") for (const id of people) held.members.add(id);
    if (["leave", "remove_member", "block_member"].includes(act)) for (const id of people) held.members.delete(id);
    if (act === "add_admin") held.adminIds = [...new Set([...held.adminIds, ...people])];
    if (act === "remove_admin") held.adminIds = held.adminIds.filter((id) => !people.includes(id));
    if (act === "join") {
        const fresh = people.filter((id) => !held.ids.includes(id));
        held.total = total || held.total + fresh.length;
        // Behind members not kept, so not among the first.
        if (held.ids.length < KEPT) held.ids = [...held.ids, ...fresh].slice(0, KEPT);
    } else if (["leave", "remove_member", "block_member"].includes(act)) {
        held.ids = held.ids.filter((id) => !people.includes(id));
        // Who is blocked is told as removed as well: counted once.
        held.total = total || Math.max(1, held.total - (act === "block_member" ? 0 : people.length));
    } else if (["add_admin", "remove_admin"].includes(act)) {
        const owner = idOf(d.creatorId);
        if (owner && owner !== held.creatorId) {
            held.creatorId = owner;
            held.ids = [owner, ...held.ids.filter((id) => id !== owner)].slice(0, KEPT);
        }
    }
    return false;
}

/**
 * Forget a group this account is no longer in: it is read again when the account comes back.
 *
 * @param {string} groupId
 */
export const forgetGroupMembers = (groupId) => void current().delete(String(groupId));

/**
 * How many members a group has, by the last read or event.
 *
 * @param {string} groupId
 * @returns {number|null} null when it was not read
 */
export const groupSize = (groupId) => current().get(String(groupId))?.total ?? null;

/**
 * Whether a group is a community, by the last read or event; false as well when it is not known.
 *
 * @param {string} groupId
 * @returns {boolean}
 */
export function isCommunity(groupId) {
    const held = current().get(String(groupId));
    return held ? isCommunityOf(held.type, held.total) : false;
}

/**
 * Whether a group is a community this account owns, by the last read or event.
 *
 * @param {string} groupId
 * @param {string} ownId
 * @returns {boolean|null} null when the group was not read
 */
export function knownOwned(groupId, ownId) {
    const held = current().get(String(groupId));
    return held ? held.creatorId === String(ownId) && isCommunityOf(held.type, held.total) : null;
}

/** Every group read, with the ids of all its members known. @returns {[string, Set<string>][]} */
export const groupsWithMembers = () => [...current()].map(([id, g]) => [id, g.members]);

/**
 * Whether only the owner and the admins may write in a group and this account is neither, by the last read or event.
 *
 * @param {string} groupId
 * @param {string|null} ownId
 * @returns {boolean} false as well when it is not known
 */
export function sendLocked(groupId, ownId) {
    const held = current().get(String(groupId));
    if (!held?.locked || !ownId) return false;
    return held.creatorId !== String(ownId) && !held.adminIds.includes(String(ownId));
}

/**
 * Whether nobody may write in a group for now ({@link isFrozen}), by the last read of it or the last event of its status.
 * One missed leaves it out of date, so a send is tried all the same, and Zalo's answer is the one that counts.
 *
 * @param {string} groupId
 * @returns {boolean} false as well when it is not known
 */
export const sendFrozen = (groupId) => current().get(String(groupId))?.frozen === true;

/**
 * Whether a group nobody may write in is due to be read again, now that somebody opens it. True counts as the read: the
 * next is due {@link FROZEN_READ_MS} later, also when that one fails.
 *
 * @param {string} groupId
 * @param {number} [now]
 * @returns {boolean}
 */
export function takeFrozenRead(groupId, now = Date.now()) {
    const held = current().get(String(groupId));
    if (!held?.frozen || now - held.checkedAt < FROZEN_READ_MS) return false;
    held.checkedAt = now;
    return true;
}

/**
 * The members in the picture, in the order of their places. Up to four members: all of them. More: three, the owner
 * first and without this account (unless it is the owner), and the last place shows the number.
 *
 * @param {{ids: string[], total: number, creatorId: string|null}} group - `ids`: the members known, the first ones first
 * @param {string|null} ownId
 * @returns {string[]}
 */
export function pickPictureMembers({ ids, total, creatorId }, ownId) {
    if (!ids.length || !total) return [];
    if (total <= PICTURE_PLACES) return ids.slice(0, PICTURE_PLACES);
    const places = PICTURE_PLACES - 1;
    if (ids.length <= places) return [...ids];
    const ordered = ids.includes(creatorId) ? [creatorId, ...ids.filter((id) => id !== creatorId)] : ids;
    return (creatorId === ownId ? ordered : ordered.filter((id) => id !== ownId)).slice(0, places);
}

/**
 * {@link pickPictureMembers} of a group that was read; empty when it was not.
 *
 * @param {string} groupId
 * @param {string|null} ownId
 * @returns {string[]}
 */
export function pictureMembersOf(groupId, ownId) {
    const held = current().get(String(groupId));
    return held ? pickPictureMembers(held, ownId ? String(ownId) : null) : [];
}
