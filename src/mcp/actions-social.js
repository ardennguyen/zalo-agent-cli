/**
 * The `friend` and `group` commands zalo_friend and zalo_group did not cover, as action-table rows (see
 * src/mcp/action-tool.js). The two tools keep their own handlers for their first actions and hand these to the
 * action runner; each row makes the call its CLI command makes.
 */

import { assertWithin } from "../core/account-limits.js";
import { nameFor, personNameFields } from "../core/contact-names.js";
import { z } from "zod";
import { getInviteBoxInfo } from "../zalo/custom/group-invite.js";
import {
    CommunityError,
    communityCheck,
    sendVerificationMessage,
    upgradeToCommunity,
    verificationStatus,
} from "../core/community-upgrade.js";
import { groupAdminError, joinInvitation } from "../core/group-admin.js";
import { allGroupBlocked, allInviteBoxes, groupLinkInfoAll, inviteInfoAll } from "../core/list-all.js";
import { applyGroupSettingChanges } from "../zalo/custom/group-settings.js";
import { SETTING_FLAGS } from "../core/group-settings.js";
import { lastOnlineStatus } from "../core/last-online.js";
import { recordOwnExit } from "../core/group-exit.js";
import { SEND_SOURCE_NAMES, blockedFrom, toIso } from "../core/friend-requests.js";
import { callReadAll } from "../zalo/reads.js";
import { avatarOf, businessCategory } from "../core/people-details.js";
import { planDisperse, runDisperse } from "../core/group-departure.js";
import { groupFace, groupNames } from "../core/mutual-groups.js";
import { isCommunityOf, pickPictureMembers } from "../core/group-picture.js";
import { fileInput, singleFileCheck, withSingleFile } from "./file-input.js";

/** The session's own uid, or "". */
function ownOf(api) {
    try {
        return String(api.getOwnId?.() ?? "");
    } catch {
        return "";
    }
}

/** What Zalo answers for an endpoint it has retired, and what to use instead (as `friend online` / `close` say). */
const RETIRED_404 = {
    online:
        "Zalo answers 404 for the online-friends list, and Zalo itself discards this answer too; 'last_online' " +
        "works for one user, and the listener caches Zalo's presence pushes ('last_online' with `cached`).",
    close: "Zalo has retired close friends: Zalo no longer uses it, and the request answers 404.",
};

/** A 404 from a retired endpoint, said plainly. */
const retired = (which) => (e) => (/404/.test(e.message) ? `${e.message}. ${RETIRED_404[which]}` : undefined);

/** What a chat client reads of a {@link CommunityError}, beside its text. */
function communityFailure(e) {
    if (!(e instanceof CommunityError)) return undefined;
    const { code, zaloMessage, zaloCode, retryAt } = e;
    return {
        error: e.message,
        reason: code,
        ...(zaloCode !== null && { code: zaloCode }),
        ...(zaloMessage && { zaloMessage }),
        ...(retryAt !== null && { retryAt }),
    };
}

/**
 * zalo_group's actions only a person takes: an upgrade cannot be undone, and the verification message is a real one to
 * the account's owner. No agent and no app's connection takes them, whatever it confirms (src/mcp/mcp-tools.js).
 */
export const PERSONS_ONLY = Object.freeze(["upgrade_community", "verify_message"]);

/**
 * zalo_group's reads that say something of the account itself (whether Zalo verified it, how many communities it owns):
 * for its owner, and for an agent at the owner's work, never for another person who asks.
 */
export const OWNERS_READS = Object.freeze(["community_check", "verify_status"]);

// --- zalo_friend ---

/** zalo_friend's further actions. */
export const FRIEND_EXTRA_ACTIONS = {
    online: {
        async run(_a, { api }) {
            return { data: (await api.getFriendOnlines()) ?? null };
        },
        fail: retired("online"),
    },
    remove: {
        needs: ["userId"],
        guard: (a) => ({ key: "friend.remove", target: { userId: a.userId } }),
        async run(a, { api }) {
            await api.removeFriend(a.userId);
            return { success: true, userId: a.userId };
        },
    },
    block: {
        needs: ["userId"],
        guard: (a) => ({ key: "friend.block", target: { userId: a.userId } }),
        async run(a, { api }) {
            await api.blockUser(a.userId);
            return { success: true, userId: a.userId };
        },
    },
    unblock: {
        needs: ["userId"],
        async run(a, { api }) {
            await api.unblockUser(a.userId);
            return { success: true, userId: a.userId };
        },
    },
    blocked: {
        async run(a, { api }) {
            const { data, paging } = await callReadAll(api, "blocklist");
            const { total, users } = blockedFrom(data, a);
            const count = users.length;
            return { total, count, truncated: count < total, users, ...(paging?.note && { note: paging.note }) };
        },
    },
    last_online: {
        needs: ["userId"],
        async run(a, { api }) {
            // The same reply as `friend last-online` (src/core/last-online.js).
            return lastOnlineStatus(api, a.userId, {
                askAnyway: a.askAnyway === true,
                cached: a.cached === true,
                ...(a.isOA === true ? { isOA: true } : {}),
            });
        },
    },
    close: {
        async run(_a, { api }) {
            const res = await api.getCloseFriends();
            const friends = (Array.isArray(res) ? res : []).map((f) => ({
                userId: String(f.userId || f.uid || ""),
                ...personNameFields(f.userId || f.uid, f),
            }));
            return { count: friends.length, friends };
        },
        fail: retired("close"),
    },
    find_phones: {
        needs: ["phones"],
        async run(a, { api }) {
            assertWithin(api, { phones: a.phones });
            const res = (await api.getMultiUsersByPhones(a.phones)) || {};
            const users = Object.entries(res).map(([phone, u]) => ({
                phone,
                userId: u?.uid ? String(u.uid) : null,
                ...personNameFields(u?.uid, u),
                ...(a.details && { avatar: avatarOf(u), isFriend: u?.isFr === undefined ? null : Boolean(u.isFr) }),
            }));
            return { count: users.length, users };
        },
    },
    qr: {
        needs: ["userIds"],
        async run(a, { api }) {
            const res = (await api.getQR(a.userIds)) ?? {};
            return { codes: Object.entries(res).map(([userId, url]) => ({ userId, url })) };
        },
    },
    common_groups: {
        needs: ["userIds"],
        async run(a, { api, hidden, hiddenMode }) {
            const res = await api.getRelatedFriendGroup(a.userIds);
            // Groups in hidden chats are left out unless the deployment includes them, as Zalo leaves them out.
            const set = hiddenMode?.() === "include" ? null : (hidden?.() ?? null);
            const lists = Object.entries(res?.groupRelateds ?? {}).map(([userId, groups]) => [
                userId,
                (Array.isArray(groups) ? groups : []).map(String).filter((id) => !set?.isHidden(id)),
            ]);
            const names = await groupNames(
                api,
                lists.flatMap(([, ids]) => ids),
                { ownId: ownOf(api) || null },
            );
            const shared = lists.map(([userId, groupIds]) => ({
                userId,
                count: groupIds.length,
                groupIds,
                groups: groupIds.map((groupId) => ({
                    groupId,
                    name: names.get(groupId) ?? null,
                    ...groupFace(groupId, ownOf(api) || null),
                })),
            }));
            return { shared };
        },
    },
    biz: {
        needs: ["userId"],
        async run(a, { api }) {
            const data = (await api.getBizAccount(a.userId)) ?? null;
            const category = businessCategory(api, data?.cate ?? data?.biz?.cate);
            return { userId: a.userId, data, ...(category && { category }) };
        },
    },
    // Hides this account's posts from the user, not the user's posts from this account.
    block_feed: {
        needs: ["userId"],
        async run(a, { api }) {
            const hide = a.unblock !== true;
            await api.blockViewFeed(hide, a.userId);
            return { success: true, userId: a.userId, feedHidden: hide };
        },
    },
};

/** zalo_friend's inputs for the actions above. */
export const FRIEND_EXTRA_INPUTS = {
    source: z.enum(SEND_SOURCE_NAMES).optional().describe("send: where you know them from (chat)"),
    groupId: z.string().min(1).optional().describe("send: the group, for source group"),
    userIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("User ids (qr, common_groups)"),
    phones: z.array(z.string().min(3)).min(1).optional().describe("find_phones: max 30"),
    unblock: z.boolean().optional().describe("block_feed: let the user see your posts again"),
    askAnyway: z.boolean().optional().describe("last_online: ask even if your status is hidden"),
    cached: z.boolean().optional().describe("last_online: from the presence cache"),
    isOA: z.boolean().optional().describe("last_online: the user is an OA"),
};

// --- zalo_group ---

/** `settings` as the GroupSetting changes Zalo takes (1 on, 0 off), only for the settings given. */
function settingChanges(settings) {
    const changes = {};
    for (const key of Object.values(SETTING_FLAGS)) {
        if (settings?.[key] !== undefined) changes[key] = settings[key] ? 1 : 0;
    }
    return changes;
}

/** Who put a person on a group's waiting list (`{uid, dpn}`), or null when they asked to join themselves. */
const addedBy = (u) => (u?.uid ? { userId: String(u.uid), ...personNameFields(u.uid, u) } : null);

/** The members who make the picture of a group that has none (src/core/group-picture.js), as an invitation lists them. */
function invitedGroupMembers(group, ownId) {
    const people = new Map(
        (Array.isArray(group.currentMems) ? group.currentMems : []).filter((m) => m?.id).map((m) => [String(m.id), m]),
    );
    const creatorId = group.creatorId ? String(group.creatorId) : null;
    const picked = pickPictureMembers(
        { ids: [...people.keys()], total: Number(group.totalMember) || 0, creatorId },
        ownId,
    );
    return picked.map((userId) => ({
        userId,
        name: nameFor(userId, people.get(userId).dName) ?? null,
        avatarUrl: avatarOf(people.get(userId)),
    }));
}

/** What `details` adds to an invitation: the group's picture and size, whether it is a community, who invited, and when it runs out. */
function invitationDetails(inv, ownId) {
    const group = inv.groupInfo ?? {};
    const inviter = inv.inviterInfo ?? {};
    const inviterId = inviter.id ?? inviter.uid;
    const avatar = group.fullAvt || group.avt || null;
    const members = avatar ? [] : invitedGroupMembers(group, ownId);
    return {
        avatar,
        ...(members.length > 0 && { avatarMembers: members }),
        totalMember: group.totalMember ?? null,
        ...(isCommunityOf(group.type, group.totalMember) && { community: true }),
        inviterId: inviterId ? String(inviterId) : null,
        inviterAvatar: avatarOf(inviter),
        expiresAt: toIso(inv.expiredTs),
    };
}

/** zalo_group's further actions. */
export const GROUP_EXTRA_ACTIONS = {
    avatar: {
        needs: ["groupId"],
        check: singleFileCheck,
        async run(a, ctx) {
            await withSingleFile(a, ctx, (path) => ctx.api.changeGroupAvatar(path, a.groupId));
            return { success: true, groupId: a.groupId };
        },
    },
    add_admin: {
        needs: ["groupId", "userIds"],
        async run(a, { api }) {
            await api.addGroupDeputy(a.userIds, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
        fail: groupAdminError,
    },
    remove_admin: {
        needs: ["groupId", "userIds"],
        guard: (a) => ({ key: "group.removeAdmin", target: { groupId: a.groupId, userIds: a.userIds } }),
        async run(a, { api }) {
            await api.removeGroupDeputy(a.userIds, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
    },
    transfer_owner: {
        needs: ["groupId", "userId"],
        guard: (a) => ({ key: "group.transferOwner", target: { groupId: a.groupId, userId: a.userId } }),
        async run(a, { api }) {
            await api.changeGroupOwner(a.userId, a.groupId);
            return { success: true, groupId: a.groupId, userId: a.userId };
        },
        fail: groupAdminError,
    },
    block_member: {
        needs: ["groupId", "userIds"],
        guard: (a) => ({ key: "group.blockMember", target: { groupId: a.groupId, userIds: a.userIds } }),
        async run(a, { api }) {
            await api.addGroupBlockedMember(a.userIds, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
    },
    unblock_member: {
        needs: ["groupId", "userIds"],
        async run(a, { api }) {
            await api.removeGroupBlockedMember(a.userIds, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
    },
    blocked: {
        needs: ["groupId"],
        async run(a, { api }) {
            // No page asked: every page (src/core/list-all.js); a page or a limit is that one page.
            const res =
                a.page === undefined && a.limit === undefined
                    ? await allGroupBlocked(api, a.groupId)
                    : await api.getGroupBlockedMember({ page: a.page ?? 1, count: a.limit ?? 50 }, a.groupId);
            const members = (res?.blocked_members ?? []).map((m) => ({
                userId: String(m.id),
                ...personNameFields(m.id, m),
                ...(a.details && { avatar: avatarOf(m) }),
            }));
            return {
                groupId: a.groupId,
                count: members.length,
                members,
                hasMore: Boolean(res?.has_more),
                ...(res?.paging?.note && { note: res.paging.note }),
            };
        },
    },
    // What Zalo looks at before an upgrade. Changes nothing.
    community_check: {
        needs: ["groupId"],
        run: (a, { api }) => communityCheck(api, { groupId: a.groupId, ownId: ownOf(api) }),
        failFields: communityFailure,
    },
    verify_status: {
        run: (_a, { api }) => verificationStatus(api, ownOf(api)),
    },
    // These two are a person's (PERSONS_ONLY below): an agent is refused before the guard.
    upgrade_community: {
        needs: ["groupId"],
        guard: (a) => ({ key: "group.upgradeCommunity", target: { groupId: a.groupId } }),
        async run(a, { api }) {
            await upgradeToCommunity(api, { groupId: a.groupId, ownId: ownOf(api) });
            return { success: true, groupId: a.groupId };
        },
        failFields: communityFailure,
    },
    verify_message: {
        needs: ["groupId"],
        guard: (a) => ({ key: "group.verifyMessage", target: { groupId: a.groupId } }),
        run: (a, { api }) => sendVerificationMessage(api, { groupId: a.groupId, ownId: ownOf(api) }),
        failFields: communityFailure,
    },
    settings: {
        needs: ["groupId", "settings"],
        check: (a) =>
            Object.keys(settingChanges(a.settings)).length === 0
                ? "settings names nothing to change: give at least one setting, true or false."
                : undefined,
        // Only turning membership approval off is asked about, as `group settings --no-join-appr`.
        guard: (a) => ({
            key: "group.settings",
            target: { groupId: a.groupId, approvalOff: a.settings.joinAppr === false },
            applies: a.settings.joinAppr === false,
        }),
        async run(a, { api }) {
            // Zalo stores the whole setting object on every update: this reads it and sends back everything not
            // named, unchanged (src/zalo/custom/group-settings.js), as `group settings` does.
            const outcome = await applyGroupSettingChanges(api, a.groupId, settingChanges(a.settings));
            const notApplied = Object.keys(outcome.notApplied ?? {}).length > 0;
            return { success: !notApplied, groupId: a.groupId, ...outcome };
        },
    },
    disperse: {
        needs: ["groupId"],
        // Only the owner can disband a group for everyone: anyone else is refused before the guard and the call
        // (src/core/group-departure.js).
        prepare: async (a, { api }) => ({ plan: await planDisperse(api, { groupId: a.groupId, ownId: ownOf(api) }) }),
        guard: (a) => ({ key: "group.disperse", target: { groupId: a.groupId, others: a.plan?.others } }),
        async run(a, { api }) {
            await runDisperse(api, a.plan);
            // The disperser deletes locally on the API's success, as Zalo does (src/core/group-exit.js).
            return {
                success: true,
                groupId: a.groupId,
                ...(await recordOwnExit({ ownId: ownOf(api), groupId: a.groupId, reason: "disbanded" })),
            };
        },
    },
    pending: {
        needs: ["groupId"],
        async run(a, { api }) {
            const res = await api.getPendingGroupMembers(a.groupId);
            const users = (res?.users ?? []).map((u) => ({
                userId: String(u.uid),
                ...personNameFields(u.uid, u),
                ...(a.details && { avatar: avatarOf(u), addedBy: addedBy(u.user_submit) }),
            }));
            return { groupId: a.groupId, count: users.length, users };
        },
    },
    approve: {
        needs: ["groupId", "userIds"],
        async run(a, { api }) {
            await api.reviewPendingMemberRequest({ members: a.userIds, isApprove: true }, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
    },
    reject_member: {
        needs: ["groupId", "userIds"],
        async run(a, { api }) {
            await api.reviewPendingMemberRequest({ members: a.userIds, isApprove: false }, a.groupId);
            return { success: true, groupId: a.groupId, userIds: a.userIds };
        },
    },
    enable_link: {
        needs: ["groupId"],
        async run(a, { api }) {
            const res = await api.enableGroupLink(a.groupId);
            return { success: true, groupId: a.groupId, link: res?.link ?? null };
        },
    },
    disable_link: {
        needs: ["groupId"],
        guard: (a) => ({ key: "group.disableLink", target: { groupId: a.groupId } }),
        async run(a, { api }) {
            await api.disableGroupLink(a.groupId);
            return { success: true, groupId: a.groupId };
        },
    },
    link_info: {
        needs: ["groupId"],
        async run(a, { api }) {
            const res = await api.getGroupLinkDetail(a.groupId);
            return {
                groupId: a.groupId,
                enabled: res?.enabled === 1,
                link: res?.link ?? null,
                expiresAt: res?.expiration_date ?? null,
            };
        },
    },
    link_preview: {
        needs: ["link"],
        async run(a, { api }) {
            if (a.page !== undefined) {
                return {
                    link: a.link,
                    data: (await api.getGroupLinkInfo({ link: a.link, memberPage: a.page })) ?? null,
                };
            }
            // No member page asked: every member page, as Zalo reads a link preview (src/core/list-all.js).
            const { paging, ...data } = await groupLinkInfoAll(api, a.link);
            return {
                link: a.link,
                data: Object.keys(data).length ? data : null,
                ...(paging.note && { note: paging.note }),
            };
        },
    },
    join: {
        needs: ["link"],
        async run(a, { api }) {
            return { success: true, link: a.link, data: (await api.joinGroupLink(a.link)) ?? null };
        },
    },
    invite_boxes: {
        async run(a, { api }) {
            // No page asked: every page (src/core/list-all.js). Zalo counts these pages from 0.
            const res =
                a.page === undefined
                    ? await allInviteBoxes(api)
                    : await api.getGroupInviteBoxList({ page: a.page - 1 });
            const invitations = (res?.invitations ?? []).map((inv) => ({
                groupId: inv.groupInfo?.groupId ? String(inv.groupInfo.groupId) : null,
                name: inv.groupInfo?.name ?? null,
                // Alias first, as Zalo shows the inviter (src/core/contact-names.js).
                inviterName: nameFor(inv.inviterInfo?.id ?? inv.inviterInfo?.uid, inv.inviterInfo?.dName),
                ...(a.details && invitationDetails(inv, ownOf(api) || null)),
            }));
            return {
                count: invitations.length,
                total: res?.total ?? invitations.length,
                invitations,
                ...(res?.hasMore && { hasMore: true }),
                ...(res?.paging?.note && { note: res.paging.note }),
            };
        },
    },
    invite_info: {
        needs: ["groupId"],
        async run(a, { api }) {
            const mcount = a.limit ?? 10;
            if (a.page !== undefined) {
                const res = await getInviteBoxInfo(api, { groupId: a.groupId, mpage: a.page, mcount });
                return { groupId: a.groupId, data: res ?? null };
            }
            // No member page asked: every member page (src/core/list-all.js).
            const { paging, ...data } = await inviteInfoAll(
                (mpage) => getInviteBoxInfo(api, { groupId: a.groupId, mpage, mcount }),
                mcount,
            );
            return {
                groupId: a.groupId,
                data: Object.keys(data).length ? data : null,
                ...(paging.note && { note: paging.note }),
            };
        },
    },
    join_invite: {
        needs: ["groupId"],
        async run(a, { api }) {
            return { success: true, ...(await joinInvitation(api, a.groupId)) };
        },
    },
    delete_invite: {
        needs: ["groupIds"],
        async run(a, { api }) {
            const block = a.blockFutureInvites === true;
            await api.deleteGroupInviteBox(a.groupIds, block);
            return { success: true, groupIds: a.groupIds, blockFutureInvites: block };
        },
    },
    invite_to: {
        needs: ["userId", "groupIds"],
        async run(a, { api }) {
            assertWithin(api, { inviteGroups: a.groupIds });
            const res = await api.inviteUserToGroups(a.userId, a.groupIds);
            return { success: true, userId: a.userId, groupIds: a.groupIds, data: res ?? null };
        },
    },
    members_info: {
        needs: ["userIds"],
        async run(a, { api }) {
            const res = await api.getGroupMembersInfo(a.userIds);
            const members = Object.entries(res?.profiles ?? {}).map(([userId, p]) => ({
                userId,
                ...personNameFields(userId, p),
                avatar: p?.avatar ?? null,
            }));
            return { count: members.length, members };
        },
    },
};

/** zalo_group's inputs for the actions above. */
export const GROUP_EXTRA_INPUTS = {
    groupIds: z
        .array(z.string().min(1))
        .min(1)
        .max(100)
        .optional()
        .describe("Group ids (delete_invite, invite_to: max 10)"),
    filePath: z.string().min(1).optional().describe("avatar: local image path (local callers only)"),
    file: fileInput("'avatar'"),
    link: z.string().url().optional().describe("Invite link https://zalo.me/g/... (join, link_preview)"),
    settings: z
        .object(Object.fromEntries(Object.entries(SETTING_FLAGS).map(([, key]) => [key, z.boolean().optional()])))
        .strict()
        .optional()
        .describe("settings: flags to change, the rest kept (joinAppr off is guarded)"),
    page: z.number().int().min(1).max(9999).optional().describe("This page only (lists)"),
    limit: z.number().int().min(1).max(200).optional().describe("Page size (blocked 50, invite_info 10)"),
    details: z.boolean().optional().describe("info, blocked, invite_boxes, pending: more fields"),
    typedByOwner: z
        .boolean()
        .optional()
        .describe("upgrade_community, verify_message: for a chat client, the owner pressed it there"),
    blockFutureInvites: z.boolean().optional().describe("delete_invite: refuse future invites"),
};
