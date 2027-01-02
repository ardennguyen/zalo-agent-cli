/**
 * Group commands — list, create, info, members, add/remove-member, rename, avatar,
 * admin, owner, block/unblock, settings, leave, join.
 */

import { resolve } from "path";
import { getApi } from "../core/zalo-client.js";
import { recordGroupInfoMembers } from "../core/known-ids.js";
import { getInviteBoxInfo } from "../zalo/custom/group-invite.js";
import { getGroupHistory } from "../zalo/custom/group-history.js";
import { fetchMemberNames, groupMemberUids, memberRole, MEMBER_BATCH } from "../core/group-members.js";
import { allGroupBlocked, allInviteBoxes, groupLinkInfoAll, inviteInfoAll } from "../core/list-all.js";
import { addMemberReasons, groupAdminError, joinInvitation } from "../core/group-admin.js";
import {
    communityCheck,
    sendVerificationMessage,
    upgradeToCommunity,
    verificationStatus,
} from "../core/community-upgrade.js";
import { aliasFirst, ensureAliases, nameFor, personNameFields, senderNameFields } from "../core/contact-names.js";
import { success, error, info, warning, output } from "../utils/output.js";
import { parseIntOption, parseIntAtLeast } from "../utils/parse-options.js";
import { cliFileItems, withCliFiles } from "../utils/cli-files.js";
import { gateCli, guardSubcommand } from "../core/confirm-guard.js";
import { PIN_ITEM_KINDS, pinBoardItem, unpinBoardItem } from "../zalo/custom/pin.js";
import { departureMessage, planDisperse, planLeave, runDisperse, runLeave } from "../core/group-departure.js";
import { getGroupInfoWatched, recordOwnExit, describeGroupGone } from "../core/group-exit.js";
import { initDb } from "../core/db.js";
import { assertWithin } from "../core/account-limits.js";
import { getActive } from "../core/accounts.js";
import { getAccountDbPath } from "../core/credentials.js";
import { recordCliKnownIds } from "./known-id-guards.js";

/**
 * Open the active account's cache, for a group exit to be recorded in (src/core/group-exit.js). The account id, or
 * null when there is no account or no cache here.
 *
 * @returns {string|null}
 */
function openActiveCache() {
    try {
        const acc = getActive();
        if (!acc) return null;
        initDb(getAccountDbPath(acc.ownId));
        return String(acc.ownId);
    } catch {
        return null;
    }
}

/**
 * Our own leave or disperse went through: record the group's exit here (purge, or keep flagged: groups.onLeave),
 * as Zalo does on the API's success. A listener need not be running.
 *
 * @param {string} groupId
 * @param {"leave"|"disbanded"} reason
 * @returns {Promise<{localHistory: object}>}
 */
async function ownExit(groupId, reason) {
    const ownId = openActiveCache();
    if (!ownId) return { localHistory: { error: "no local cache for this account: nothing to remove" } };
    return recordOwnExit({ ownId, groupId, reason });
}

/** The line a person reads about what happened to the group's local history. */
function localHistoryLine(groupId, reason, h) {
    if (h?.error) return `Local history: ${h.error}`;
    return describeGroupGone({ threadId: groupId, reason, mode: h.mode, purged: h.purged });
}

export function registerGroupCommands(program) {
    const group = program.command("group").description("Manage groups");

    group
        .command("list")
        .description("List all groups with names and member counts")
        .option("-q, --query <text>", "Filter groups by name (case-insensitive, accent-insensitive)")
        .action(async (opts) => {
            try {
                const api = getApi();
                const groupsResult = await api.getAllGroups();
                const groupIds = Object.keys(groupsResult?.gridVerMap || {});

                if (groupIds.length === 0) {
                    output([], program.opts().json, () => info("No groups found."));
                    return;
                }

                // Batch fetch group info (50 per batch) to get names
                const groups = [];
                const batchSize = 50;
                for (let i = 0; i < groupIds.length; i += batchSize) {
                    const batch = groupIds.slice(i, i + batchSize);
                    try {
                        const groupInfo = await api.getGroupInfo(batch);
                        // The members listed are known to this account from now on (src/core/known-ids.js).
                        recordGroupInfoMembers(api.getOwnId?.(), groupInfo);
                        const map = groupInfo?.gridInfoMap || {};
                        for (const [gid, g] of Object.entries(map)) {
                            groups.push({
                                threadId: gid,
                                name: g.name || "?",
                                memberCount: g.totalMember || 0,
                            });
                        }
                    } catch {
                        // Skip failed batch, add IDs without names
                        for (const id of batch) {
                            groups.push({ threadId: id, name: "?", memberCount: 0 });
                        }
                    }
                }

                // Apply name filter if --query provided
                let filtered = groups;
                if (opts.query) {
                    const q = opts.query
                        .normalize("NFD")
                        .replace(/[\u0300-\u036f]/g, "")
                        .replace(/đ/g, "d")
                        .replace(/Đ/g, "D")
                        .toLowerCase();
                    filtered = groups.filter((g) => {
                        const normalized = g.name
                            .normalize("NFD")
                            .replace(/[\u0300-\u036f]/g, "")
                            .replace(/đ/g, "d")
                            .replace(/Đ/g, "D")
                            .toLowerCase();
                        return normalized.includes(q);
                    });
                }

                output(filtered, program.opts().json, () => {
                    info(
                        `${filtered.length} group(s)${opts.query ? ` matching "${opts.query}"` : ""} (${groupIds.length} total)`,
                    );
                    console.log();
                    console.log("  THREAD_ID               MEMBERS  NAME");
                    console.log("  " + "-".repeat(65));
                    for (const g of filtered) {
                        const id = g.threadId.padEnd(22);
                        const members = String(g.memberCount).padStart(5);
                        console.log(`  ${id}  ${members}    ${g.name}`);
                    }
                });
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("create <name> <memberIds...>")
        .description("Create a new group")
        .action(async (name, memberIds) => {
            try {
                const result = await getApi().createGroup({ members: memberIds, name });
                output(result, program.opts().json, () => {
                    success(`Group "${name}" created`);
                    warnNotAdded(result);
                });
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("info <groupId>")
        .description("Show group details")
        .action(async (groupId) => {
            try {
                // getGroupInfo takes a list of group ids, as Zalo's getmg-v2 does.
                const raw = await getGroupInfoWatched(getApi(), openActiveCache(), [String(groupId)]);
                // Members named alias first, as Zalo's member list shows them (src/core/contact-names.js).
                await ensureAliases(getApi());
                const result = withMemberNames(raw);
                output(result, program.opts().json);
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("history <groupId>")
        .description("Get group chat history (the messages Zalo's group store serves, newest first)")
        .option("-n, --count <n>", "Number of messages to fetch (default: every message the store serves)")
        .action(async (groupId, opts) => {
            try {
                // No -n: every page the store serves; getGroupHistory stops where the store says it ends, at a
                // cursor that stops moving older, or at the filter point (src/zalo/custom/group-history.js).
                const count = opts.count === undefined ? Number.MAX_SAFE_INTEGER : parseIntAtLeast(1)(opts.count);
                // Zalo's cloud-message store (/api/cm/getrecentv2), which is
                // what Zalo reads. The previous engine's getGroupChatHistory asked
                // /api/group/history, which Zalo answers with 404.
                const result = await getGroupHistory(getApi(), groupId, count);
                const msgs = result?.groupMsgs || [];
                if (msgs.length) await ensureAliases(getApi());

                // Normalize messages into clean, storage-friendly JSON
                const normalized = msgs.map((m) => {
                    const d = m.data || m;
                    const content = typeof d.content === "string" ? d.content : d.content;
                    const ts = Number(d.ts);
                    return {
                        msgId: d.msgId,
                        cliMsgId: d.cliMsgId,
                        fromUid: d.uidFrom,
                        // Alias first, as Zalo shows the sender (src/core/contact-names.js).
                        ...senderNameFields(d.uidFrom, d.dName),
                        groupId: d.idTo,
                        msgType: d.msgType,
                        content: typeof content === "string" ? content : content,
                        timestamp: Number.isFinite(ts) ? ts : null,
                        // A row without a timestamp must not abort the whole listing.
                        isoTime: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
                        isSelf: m.isSelf ?? false,
                        ...(d.mentions && { mentions: d.mentions }),
                        ...(d.quote && {
                            quote: {
                                ownerId: d.quote.ownerId,
                                msg: d.quote.msg,
                                msgId: d.quote.globalMsgId,
                            },
                        }),
                    };
                });

                const payload = {
                    groupId,
                    count: normalized.length,
                    hasMore: result?.more === 1,
                    // Older messages exist, but Zalo's store withholds them:
                    // it serves only messages since this login.
                    filtered: result?.filtered === true,
                    messages: normalized,
                };

                output(payload, program.opts().json, () => {
                    info(`${normalized.length} message(s) in group ${groupId}`);
                    if (result?.more === 1) info("(more messages available)");
                    if (result?.filtered) {
                        info(
                            "Zalo's message store serves only messages since this login; older ones are withheld. " +
                                "`zalo-agent sync` restores them from your phone (it asks for a tap), and " +
                                `\`zalo-agent msg history ${groupId} -t 1\` then reads them from the local cache.`,
                        );
                    }
                    console.log();
                    for (const m of normalized) {
                        const time = m.timestamp === null ? "?" : new Date(m.timestamp).toLocaleTimeString();
                        const dir = m.isSelf ? "→" : "←";
                        const text =
                            typeof m.content === "string" ? m.content.slice(0, 80) : `[${m.msgType || "attachment"}]`;
                        console.log(`  ${time} ${dir} ${m.senderName || m.fromUid}: ${text}`);
                    }
                });
            } catch (e) {
                error(`Get history failed: ${e.message}`);
            }
        });

    group
        .command("members <groupId>")
        .description("List group members")
        .option("--details", "Also each member's name, picture and role (asks Zalo for every profile, 50 at a time)")
        .action(async (groupId, opts) => {
            try {
                // Shared with zalo_get_group_members (src/core/group-members.js):
                // the uids come out of memVerList, since memberIds is always [].
                openActiveCache(); // a disbanded group found here is recorded (src/core/group-exit.js)
                const group = await groupMemberUids(getApi(), groupId);
                const { uids: memberUids, totalMember } = group;
                if (group.found && !group.complete)
                    warning(`Zalo lists ${memberUids.length} of the ${totalMember} members to this account`);
                // This account's ids for its members: the commands that follow with one are not refused (known-ids.js).
                recordCliKnownIds(memberUids);
                if (opts.details) {
                    const got = await fetchMemberNames(getApi(), memberUids, { batchSize: MEMBER_BATCH });
                    if (got.errors.length) warning(`Some members' profiles could not be read: ${got.errors[0]}`);
                    if (memberUids.length) await ensureAliases(getApi());
                    const members = memberUids.map((uid) => ({
                        userId: uid,
                        ...personNameFields(uid, { zaloName: got.zaloNames.get(uid) ?? null }),
                        avatar: got.avatars.get(uid) ?? null,
                        role: memberRole(group, uid),
                    }));
                    output(members, program.opts().json, () => {
                        info(`${totalMember} member(s):`);
                        for (const m of members) console.log(`  ${m.userId}  ${m.displayName ?? "?"}  [${m.role}]`);
                    });
                    return;
                }
                output(memberUids, program.opts().json, () => {
                    if (memberUids.length === 0) {
                        info(`0 members`);
                        return;
                    }
                    info(`${totalMember} member(s):`);
                    // The owner's alias beside each uid, when one is set (no request).
                    memberUids.forEach((uid) => console.log(`  ${uid}${nameFor(uid) ? `  ${nameFor(uid)}` : ""}`));
                });
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("add-member <groupId> <userIds...>")
        .description("Add members to a group")
        .action(async (groupId, userIds) => {
            try {
                assertWithin(getApi(), { addPeople: userIds });
                const result = await getApi().addUserToGroup(userIds, groupId);
                output(result, program.opts().json, () => {
                    const refused = result?.errorMembers?.length ?? 0;
                    if (refused < userIds.length) success(`${userIds.length - refused} member(s) added`);
                    warnNotAdded(result);
                });
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("remove-member <groupId> <userIds...>")
        .description("Remove members from a group")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().removeUserFromGroup(userIds, groupId);
                output(result, program.opts().json, () => success("Member(s) removed"));
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("rename <groupId> <name>")
        .description("Rename a group")
        .action(async (groupId, name) => {
            try {
                // The session declares changeGroupName(name, groupId) — name
                // FIRST. Passing (groupId, name) handed Zalo the group id as
                // the new name and the name as the group id, so every rename
                // failed with "Tham số không hợp lệ". Note changeGroupAvatar
                // below takes (source, groupId), which is the same shape.
                const result = await getApi().changeGroupName(name, groupId);
                output(result, program.opts().json, () => success(`Group renamed to "${name}"`));
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("avatar <groupId> [imagePath]")
        .description("Change group avatar (a path here, --url or --file-id)")
        .option("--url <url>", "Download the image from this http(s) link first (public addresses only)")
        .option("--file-id <fileId>", "An image stored with `file put` (or uploaded through zalo_file)")
        .action(async (groupId, imagePath, opts) => {
            try {
                const items = cliFileItems({
                    paths: imagePath ? [resolve(imagePath)] : [],
                    urls: opts.url ? [opts.url] : [],
                    fileIds: opts.fileId ? [opts.fileId] : [],
                });
                if (items.length !== 1) throw new Error("Give one image: a path, --url or --file-id.");
                const result = await withCliFiles(items, ([f]) => getApi().changeGroupAvatar(f.path, groupId));
                output(result, program.opts().json, () => success("Group avatar changed"));
            } catch (e) {
                error(`Change avatar failed: ${e.message}`);
            }
        });

    group
        .command("add-admin <groupId> <userIds...>")
        .description("Promote members to group admin (deputy)")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().addGroupDeputy(userIds, groupId);
                output(result, program.opts().json, () => success("Admin(s) added"));
            } catch (e) {
                error(`Add admin failed: ${groupAdminError(e)}`);
            }
        });

    group
        .command("remove-admin <groupId> <userIds...>")
        .description("Demote admins back to regular members")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().removeGroupDeputy(userIds, groupId);
                output(result, program.opts().json, () => success("Admin(s) removed"));
            } catch (e) {
                error(`Remove admin failed: ${e.message}`);
            }
        });

    group
        .command("transfer-owner <groupId> <userId>")
        .description("Transfer group ownership to another member")
        .action(async (groupId, userId) => {
            try {
                const result = await getApi().changeGroupOwner(userId, groupId);
                output(result, program.opts().json, () => success(`Ownership transferred to ${userId}`));
            } catch (e) {
                error(`Transfer owner failed: ${groupAdminError(e)}`);
            }
        });

    group
        .command("block-member <groupId> <userIds...>")
        .description("Block members from rejoining the group")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().addGroupBlockedMember(userIds, groupId);
                output(result, program.opts().json, () => success("Member(s) blocked"));
            } catch (e) {
                error(`Block member failed: ${e.message}`);
            }
        });

    group
        .command("unblock-member <groupId> <userIds...>")
        .description("Unblock previously blocked members")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().removeGroupBlockedMember(userIds, groupId);
                output(result, program.opts().json, () => success("Member(s) unblocked"));
            } catch (e) {
                error(`Unblock member failed: ${e.message}`);
            }
        });

    group
        .command("upgrade-community <groupId>")
        .description(
            "Upgrade a group to Zalo Community (requires verified 18+ account); it cannot become a group again",
        )
        .action(async (groupId) => {
            try {
                const api = getApi();
                const result = await upgradeToCommunity(api, { groupId, ownId: String(api.getOwnId()) });
                output(result, program.opts().json, () => success("Group upgraded to community"));
            } catch (e) {
                error(`Upgrade failed: ${communityReason(e)}`);
            }
        });

    group
        .command("community-check <groupId>")
        .description("Whether Zalo would make this group a community now, and if not why (changes nothing)")
        .action(async (groupId) => {
            try {
                const api = getApi();
                const check = await communityCheck(api, { groupId, ownId: String(api.getOwnId()) });
                output(check, program.opts().json, () => {
                    if (check.allowed) success("This group can become a community");
                    else warning(`Not now: ${check.reason}${check.zaloMessage ? ` (${check.zaloMessage})` : ""}`);
                    if (check.owned !== undefined)
                        info(`Communities owned: ${check.owned}${check.ownedMax ? ` of ${check.ownedMax}` : ""}`);
                    if (check.verification) info(`Account verification: ${check.verification.state}`);
                    for (const r of check.notRead ?? []) warning(`Could not read ${r.what}: ${r.reason}`);
                });
            } catch (e) {
                error(`Check failed: ${communityReason(e)}`);
            }
        });

    group
        .command("verify-status")
        .description("Whether Zalo has verified this account, as owning a community asks for")
        .action(async () => {
            try {
                const api = getApi();
                const result = await verificationStatus(api, String(api.getOwnId()));
                output(result, program.opts().json, () => info(`Account verification: ${result.state}`));
            } catch (e) {
                error(`Get verification status failed: ${e.message}`);
            }
        });

    group
        .command("verify-message <groupId>")
        .description("Have Zalo send you the message to verify your account with, for a group you own (a real message)")
        .action(async (groupId) => {
            try {
                const api = getApi();
                const result = await sendVerificationMessage(api, { groupId, ownId: String(api.getOwnId()) });
                output(result, program.opts().json, () =>
                    result.sent
                        ? success("Message sent: open Zalo on your phone and verify the account in it")
                        : info("This account is verified already; nothing was sent"),
                );
            } catch (e) {
                error(`Verification message failed: ${communityReason(e)}`);
            }
        });

    group
        .command("leave <groupId>")
        .description(
            "Leave a group (only you leave; `group disperse` deletes it for everyone). The owner of a group with " +
                "other members must name the next owner (--new-owner) or let Zalo pick one (--random-owner)",
        )
        .option("-s, --silent", "Leave without the usual notice to ordinary members (the owner still sees it)")
        .option("--new-owner <userId>", "You own the group: hand it to this member first, then leave (as Zalo does)")
        .option("--random-owner", "You own the group: leave and let Zalo give ownership to a random member")
        .action(async (groupId, opts) => {
            const json = program.opts().json;
            try {
                const api = getApi();
                // Read first: an owner's leave without a successor, or a successor who is not a member, is refused
                // before anything is asked or sent (src/core/group-departure.js).
                const plan = await planLeave(api, {
                    groupId,
                    ownId: api.getOwnId?.() ?? null,
                    newOwner: opts.newOwner,
                    randomOwner: Boolean(opts.randomOwner),
                });
                gateCli(
                    "group.leave",
                    {
                        groupId,
                        silent: Boolean(opts.silent) || plan.community,
                        newOwner: plan.newOwner,
                        randomOwner: plan.handOver === "random",
                    },
                    opts,
                    { json },
                );
                const result = await runLeave(api, plan, { silent: Boolean(opts.silent) });
                const exit = await ownExit(groupId, "leave");
                output({ ...result, groupId, ...exit }, json, () => {
                    if (plan.handOver === "chosen") success(`${plan.newOwner} now owns the group`);
                    success(
                        plan.handOver === "random"
                            ? "Left group; Zalo gives ownership to a random member"
                            : "Left group",
                    );
                    info(localHistoryLine(groupId, "leave", exit.localHistory));
                });
            } catch (e) {
                error(departureMessage(e, "cli"));
            }
        });

    group
        .command("join <link>")
        .description("Join a group via invite link")
        .action(async (link) => {
            try {
                // The session calls this joinGroupLink. There is no joinGroup, so
                // the command failed on "is not a function" before any network
                // call -- the kind of defect tests/unit/api-surface.test.js finds.
                const result = await getApi().joinGroupLink(link);
                output(result, program.opts().json, () => success("Joined group"));
            } catch (e) {
                error(e.message);
            }
        });

    group
        .command("members-info <userIds...>")
        .description("Get detailed info for group members by user IDs")
        .action(async (userIds) => {
            try {
                const raw = await getApi().getGroupMembersInfo(userIds);
                await ensureAliases(getApi());
                const result = raw?.profiles
                    ? {
                          ...raw,
                          profiles: Object.fromEntries(
                              Object.entries(raw.profiles).map(([key, p]) => [
                                  key,
                                  aliasFirst(p, String(key).replace(/_0$/, "")),
                              ]),
                          ),
                      }
                    : raw;
                output(result, program.opts().json, () => {
                    const profiles = result?.profiles || {};
                    const entries = Object.entries(profiles);
                    info(`${entries.length} member(s) info`);
                    for (const [uid, p] of entries) {
                        console.log(`  ${uid}  ${p.displayName || p.zaloName || "?"}`);
                    }
                });
            } catch (e) {
                error(`Get members info failed: ${e.message}`);
            }
        });

    group
        .command("settings <groupId>")
        .description("Change group settings; every setting you don't pass a flag for keeps its current value")
        .option("--block-name", "Disallow members to change group name/avatar")
        .option("--no-block-name", "Allow members to change group name/avatar")
        .option("--sign-admin", "Highlight admin messages")
        .option("--no-sign-admin", "Don't highlight admin messages")
        .option("--msg-history", "Allow new members to read recent messages")
        .option("--no-msg-history", "Hide message history from new members")
        .option("--join-appr", "Require membership approval")
        .option("--no-join-appr", "No membership approval required")
        .option("--lock-post", "Disallow members to create notes/reminders")
        .option("--no-lock-post", "Allow members to create notes/reminders")
        .option("--lock-poll", "Disallow members to create polls")
        .option("--no-lock-poll", "Allow members to create polls")
        .option("--lock-msg", "Disallow members to send messages")
        .option("--no-lock-msg", "Allow members to send messages")
        .option("--lock-view-member", "Hide full member list (community only)")
        .option("--no-lock-view-member", "Show full member list")
        .option("--topic-only", "Only admins can pin messages, notes and polls to the top of the chat")
        .option("--no-topic-only", "Let members pin messages, notes and polls to the top of the chat")
        .action(async (groupId, opts) => {
            // Zalo stores the whole setting object on every update, so this
            // reads the current one and sends back everything the user did not
            // name, unchanged. See src/zalo/custom/group-settings.js for why, and
            // for what Zalo sends.
            try {
                const { settingChangesFromOptions } = await import("../core/group-settings.js");
                const { NOTHING_TO_CHANGE, applyGroupSettingChanges } =
                    await import("../zalo/custom/group-settings.js");
                const changes = settingChangesFromOptions(opts);
                // Refused before the session is touched: there is nothing to send.
                if (Object.keys(changes).length === 0) throw new Error(NOTHING_TO_CHANGE);
                const outcome = await applyGroupSettingChanges(getApi(), groupId, changes);
                // A setting Zalo did not apply fails the command (below), so its JSON leads with the error.
                const notApplied = Object.keys(outcome.notApplied ?? {});
                const failed = notApplied.length
                    ? { error: `Zalo did not apply ${notApplied.join(", ")} to group ${groupId}` }
                    : {};
                output({ ...failed, ...outcome }, program.opts().json, () => {
                    const onOff = (v) => (Number(v) ? "on" : "off");
                    if (!outcome.sent) {
                        const already = Object.entries(outcome.unchanged).map(
                            ([k, v]) => `${k} is already ${onOff(v)}`,
                        );
                        info(`Nothing to change for ${groupId}: ${already.join(", ")}. Nothing was sent.`);
                        return;
                    }
                    success(`Group settings updated for ${groupId}`);
                    for (const [key, { from, to }] of Object.entries(outcome.changed)) {
                        info(`${key}: ${onOff(from)} -> ${onOff(to)}`);
                    }
                    for (const [key, value] of Object.entries(outcome.unchanged)) {
                        info(`${key}: already ${onOff(value)}`);
                    }
                    // What the read-back found that the request did not ask for.
                    for (const [key, { from, to }] of Object.entries(outcome.sideEffects ?? {})) {
                        info(`${key}: ${onOff(from)} -> ${onOff(to)} (changed by Zalo alongside this update)`);
                    }
                    for (const [key, { asked, now }] of Object.entries(outcome.notApplied ?? {})) {
                        warning(`${key}: asked for ${onOff(asked)}, but Zalo still reports ${onOff(now)}`);
                    }
                    if (outcome.verified === false) {
                        info("Could not read the group back to confirm the result.");
                    }
                });
                if (notApplied.length) process.exitCode = 1;
            } catch (e) {
                error(`Update settings failed: ${e.message}`);
                process.exitCode = 1;
            }
        });

    group
        .command("pending <groupId>")
        .description("List pending group member requests (admin only)")
        .action(async (groupId) => {
            try {
                const raw = await getApi().getPendingGroupMembers(groupId);
                if (raw?.users?.length) await ensureAliases(getApi());
                const result = Array.isArray(raw?.users) ? { ...raw, users: raw.users.map((u) => withDpn(u)) } : raw;
                output(result, program.opts().json, () => {
                    const users = result?.users || [];
                    info(`${users.length} pending member(s)`);
                    for (const u of users) {
                        console.log(`  ${u.uid}  ${u.dpn || "?"}`);
                    }
                });
            } catch (e) {
                error(`Get pending members failed: ${e.message}`);
            }
        });

    group
        .command("approve <groupId> <userIds...>")
        .description("Approve pending member requests (admin only)")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().reviewPendingMemberRequest(
                    { members: userIds, isApprove: true },
                    groupId,
                );
                output(result, program.opts().json, () => success(`Approved ${userIds.length} member(s)`));
            } catch (e) {
                error(`Approve members failed: ${e.message}`);
            }
        });

    group
        .command("reject-member <groupId> <userIds...>")
        .description("Reject pending member requests (admin only)")
        .action(async (groupId, userIds) => {
            try {
                const result = await getApi().reviewPendingMemberRequest(
                    { members: userIds, isApprove: false },
                    groupId,
                );
                output(result, program.opts().json, () => success(`Rejected ${userIds.length} member(s)`));
            } catch (e) {
                error(`Reject members failed: ${e.message}`);
            }
        });

    group
        .command("enable-link <groupId>")
        .description("Enable and create a new group invite link")
        .action(async (groupId) => {
            try {
                const result = await getApi().enableGroupLink(groupId);
                output(result, program.opts().json, () => {
                    success("Group link enabled");
                    if (result?.link) info(`Link: ${result.link}`);
                });
            } catch (e) {
                error(`Enable link failed: ${e.message}`);
            }
        });

    group
        .command("disable-link <groupId>")
        .description("Disable group invite link")
        .action(async (groupId) => {
            try {
                const result = await getApi().disableGroupLink(groupId);
                output(result, program.opts().json, () => success("Group link disabled"));
            } catch (e) {
                error(`Disable link failed: ${e.message}`);
            }
        });

    group
        .command("link-info <groupId>")
        .description("Get group invite link details")
        .action(async (groupId) => {
            try {
                const result = await getApi().getGroupLinkDetail(groupId);
                output(result, program.opts().json, () => {
                    info(`Enabled: ${result?.enabled === 1 ? "yes" : "no"}`);
                    if (result?.link) info(`Link: ${result.link}`);
                    if (result?.expiration_date) info(`Expires: ${new Date(result.expiration_date).toISOString()}`);
                });
            } catch (e) {
                error(`Get link info failed: ${e.message}`);
            }
        });

    group
        .command("blocked <groupId>")
        .description("List blocked members in a group")
        .option(
            "-c, --count <n>",
            "Items per page (with -c or -p one page is read, 50 a page by default)",
            parseIntOption,
        )
        .option("-p, --page <n>", "Read only this page (default: every page)", parseIntOption)
        .action(async (groupId, opts) => {
            try {
                let raw;
                if (opts.page === undefined && opts.count === undefined) {
                    // No page asked: every page, as Zalo reads them (src/core/list-all.js).
                    const { paging, ...all } = await allGroupBlocked(getApi(), groupId);
                    raw = all;
                    if (paging.note) warning(paging.note);
                } else {
                    raw = await getApi().getGroupBlockedMember(
                        { page: opts.page ?? 1, count: opts.count ?? 50 },
                        groupId,
                    );
                }
                if (raw?.blocked_members?.length) await ensureAliases(getApi());
                const result = Array.isArray(raw?.blocked_members)
                    ? { ...raw, blocked_members: raw.blocked_members.map((m) => aliasFirst(m)) }
                    : raw;
                output(result, program.opts().json, () => {
                    const members = result?.blocked_members || [];
                    info(`${members.length} blocked member(s)`);
                    for (const m of members) {
                        console.log(`  ${m.id}  ${m.dName || m.zaloName || "?"}`);
                    }
                    if (result?.has_more) info("(more pages available)");
                });
            } catch (e) {
                error(`Get blocked members failed: ${e.message}`);
            }
        });

    group
        .command("note-create <groupId> <title>")
        .description("Create a note in a group")
        .option("--pin", "Pin the note")
        .action(async (groupId, title, opts) => {
            try {
                const result = await getApi().createNote({ title, pinAct: opts.pin || false }, groupId);
                output(result, program.opts().json, () => success(`Note created in group ${groupId}`));
            } catch (e) {
                error(`Create note failed: ${e.message}`);
            }
        });

    group
        .command("note-edit <groupId> <noteId> <title>")
        .description("Edit an existing note in a group")
        .option("--pin", "Pin the note")
        .action(async (groupId, noteId, title, opts) => {
            try {
                const result = await getApi().editNote({ title, topicId: noteId, pinAct: opts.pin || false }, groupId);
                output(result, program.opts().json, () => success(`Note ${noteId} updated`));
            } catch (e) {
                error(`Edit note failed: ${e.message}`);
            }
        });

    group
        .command("note-remove <groupId> <noteId>")
        .description("Remove a note from a group, for everyone")
        .action(async (groupId, noteId) => {
            try {
                const result = await getApi().removeNote(noteId, groupId);
                output(result, program.opts().json, () => success(`Note ${noteId} removed`));
            } catch (e) {
                error(`Remove note failed: ${e.message}`);
            }
        });

    group
        .command("pin-item <groupId> <itemId>")
        .description("Pin a note, poll or reminder to the top of a group (a message: `msg pin`)")
        .option("-k, --kind <kind>", `What it is: ${Object.keys(PIN_ITEM_KINDS).join(", ")}`, "note")
        .action(async (groupId, itemId, opts) => {
            try {
                const result = await pinBoardItem(getApi(), { groupId, itemId, kind: opts.kind });
                output(result, program.opts().json, () => success(`Pinned ${opts.kind} ${itemId}`));
            } catch (e) {
                error(`Pin failed: ${e.message}`);
            }
        });

    group
        .command("unpin-item <groupId> <itemId>")
        .description("Unpin a note, poll or reminder in a group (a message: `msg unpin`)")
        .option("-k, --kind <kind>", `What it is: ${Object.keys(PIN_ITEM_KINDS).join(", ")}`, "note")
        .action(async (groupId, itemId, opts) => {
            try {
                const result = await unpinBoardItem(getApi(), { groupId, itemId, kind: opts.kind });
                if (result.notPinned) {
                    error(`The ${opts.kind} ${itemId} is not pinned in ${groupId}.`);
                    return;
                }
                output(result, program.opts().json, () => success(`Unpinned ${opts.kind} ${itemId}`));
            } catch (e) {
                error(`Unpin failed: ${e.message}`);
            }
        });

    group
        .command("invite-boxes")
        .description("List pending group invitations received")
        .option("-p, --page <n>", "Read only this page (default: every page)", parseIntAtLeast(1))
        .action(async (opts) => {
            try {
                let raw;
                if (opts.page === undefined) {
                    // No page asked: every page (src/core/list-all.js).
                    const { paging, ...all } = await allInviteBoxes(getApi());
                    raw = all;
                    if (paging.note) warning(paging.note);
                } else {
                    raw = await getApi().getGroupInviteBoxList({ page: opts.page - 1 });
                }
                if (raw?.invitations?.length) await ensureAliases(getApi());
                const result = Array.isArray(raw?.invitations)
                    ? {
                          ...raw,
                          invitations: raw.invitations.map((inv) =>
                              inv?.inviterInfo ? { ...inv, inviterInfo: aliasFirst(inv.inviterInfo) } : inv,
                          ),
                      }
                    : raw;
                output(result, program.opts().json, () => {
                    const invites = result?.invitations || [];
                    info(`${invites.length} invitation(s) (total: ${result?.total || 0})`);
                    for (const inv of invites) {
                        const g = inv.groupInfo || {};
                        const inviter = inv.inviterInfo || {};
                        console.log(`  ${g.groupId || "?"}  "${g.name || "?"}" from ${inviter.dName || "?"}`);
                    }
                });
            } catch (e) {
                error(`Get invite boxes failed: ${e.message}`);
            }
        });

    group
        .command("join-invite <groupId>")
        .description("Accept a group invitation from invite box")
        .action(async (groupId) => {
            try {
                const result = await joinInvitation(getApi(), groupId);
                output(result, program.opts().json, () =>
                    result.status === "joined"
                        ? success(`Joined group ${groupId} via invitation`)
                        : info(`Group ${groupId} asks an admin to approve: you are in once they do`),
                );
            } catch (e) {
                error(`Join invite failed: ${e.message}`);
            }
        });

    group
        .command("delete-invite <groupIds...>")
        .description("Delete group invitations from invite box")
        .option("--block", "Block future invites from these groups")
        .action(async (groupIds, opts) => {
            try {
                const result = await getApi().deleteGroupInviteBox(groupIds, opts.block || false);
                output(result, program.opts().json, () =>
                    success(`Deleted ${groupIds.length} invitation(s)${opts.block ? " (blocked future)" : ""}`),
                );
            } catch (e) {
                error(`Delete invite failed: ${e.message}`);
            }
        });

    group
        .command("invite-to <userId> <groupIds...>")
        .description("Invite a user to one or more groups")
        .action(async (userId, groupIds) => {
            try {
                assertWithin(getApi(), { inviteGroups: groupIds });
                const result = await getApi().inviteUserToGroups(userId, groupIds);
                output(result, program.opts().json, () => success(`Invited ${userId} to ${groupIds.length} group(s)`));
            } catch (e) {
                error(`Invite to groups failed: ${e.message}`);
            }
        });

    group
        .command("disperse <groupId>")
        .description(
            "Disband a group for every member (owner only) — WARNING: irreversible! To leave just yourself, use `group leave`",
        )
        .action(async (groupId, opts) => {
            const json = program.opts().json;
            try {
                const api = getApi();
                // Only the owner can: anyone else is refused before anything is asked or sent.
                const plan = await planDisperse(api, { groupId, ownId: api.getOwnId?.() ?? null });
                gateCli("group.disperse", { groupId, others: plan.others }, opts, { json });
                const result = await runDisperse(api, plan);
                const exit = await ownExit(groupId, "disbanded");
                output({ ...(result ?? {}), ...exit }, program.opts().json, () => {
                    success(`Group ${groupId} dispersed`);
                    info(localHistoryLine(groupId, "disbanded", exit.localHistory));
                });
            } catch (e) {
                error(`Disperse group failed: ${e.message}`);
            }
        });

    group
        .command("link-preview <link>")
        .description("Show a group's details from its invite link, before joining (does not join)")
        .option("-p, --member-page <n>", "Only this member page (default: every member page)", parseIntAtLeast(1))
        .action(async (link, opts) => {
            try {
                let result;
                if (opts.memberPage !== undefined) {
                    result = await getApi().getGroupLinkInfo({ link, memberPage: opts.memberPage });
                } else {
                    // No member page asked: every one, as Zalo reads a link preview (src/core/list-all.js).
                    const { paging, ...all } = await groupLinkInfoAll(getApi(), link);
                    result = all;
                    if (paging.note) warning(paging.note);
                }
                output(result, program.opts().json);
            } catch (e) {
                error(`Group link preview failed: ${e.message}`);
            }
        });

    group
        .command("invite-info <groupId>")
        .description(
            'Show a pending group invitation: the group, who invited you and when it expires (see "invite-boxes")',
        )
        .option("--member-page <n>", "Only this member page (default: every member page)", parseIntAtLeast(1))
        .option("--member-count <n>", "Members per request", parseIntAtLeast(1), 10)
        .action(async (groupId, opts) => {
            try {
                // The previous engine's call threw when the group has no topic; see zalo/custom/group-invite.js.
                const page = (mpage) => getInviteBoxInfo(getApi(), { groupId, mpage, mcount: opts.memberCount });
                let result;
                if (opts.memberPage !== undefined) result = await page(opts.memberPage);
                else {
                    // No member page asked: every one (src/core/list-all.js).
                    const { paging, ...all } = await inviteInfoAll(page, opts.memberCount);
                    result = all;
                    if (paging.note) warning(paging.note);
                }
                output(result, program.opts().json);
            } catch (e) {
                error(`Group invite info failed: ${e.message}`);
            }
        });

    // The actions Zalo asks about first: each needs --yes, and --dry-run says what it would do (src/core/confirm-guard.js).
    // leave and disperse read the group first, then settle the guard themselves (gateCli above).
    guardSubcommand(group, "leave", "group.leave", { target: () => ({}), deferred: true });
    guardSubcommand(group, "remove-member", "group.removeMember", {
        target: (groupId, userIds) => ({ groupId, userIds }),
    });
    guardSubcommand(group, "remove-admin", "group.removeAdmin", {
        target: (groupId, userIds) => ({ groupId, userIds }),
    });
    guardSubcommand(group, "transfer-owner", "group.transferOwner", {
        target: (groupId, userId) => ({ groupId, userId }),
    });
    guardSubcommand(group, "upgrade-community", "group.upgradeCommunity", { target: (groupId) => ({ groupId }) });
    guardSubcommand(group, "verify-message", "group.verifyMessage", { target: (groupId) => ({ groupId }) });
    guardSubcommand(group, "block-member", "group.blockMember", {
        target: (groupId, userIds) => ({ groupId, userIds }),
    });
    guardSubcommand(group, "disable-link", "group.disableLink", { target: (groupId) => ({ groupId }) });
    guardSubcommand(group, "note-remove", "group.removeNote", { target: (groupId, noteId) => ({ groupId, noteId }) });
    guardSubcommand(group, "disperse", "group.disperse", { target: () => ({}), deferred: true });
    // Only turning membership approval off is asked about; every other setting goes ahead as before.
    guardSubcommand(group, "settings", "group.settings", {
        target: (groupId, opts) => ({ groupId, approvalOff: opts.joinAppr === false }),
        when: (target) => target.approvalOff,
    });
}

/** Why an upgrade or a verification message did not happen, with Zalo's sentence and when to ask again. */
function communityReason(e) {
    const said = e.zaloMessage && !e.message.includes(e.zaloMessage) ? ` ("${e.zaloMessage}")` : "";
    const next = e.retryAt ? `; the next one is allowed at ${new Date(e.retryAt).toISOString()}` : "";
    return `${e.message}${said}${next}`;
}

/**
 * Name each person Zalo did not add to a group, and why.
 *
 * @param {object} result - the raw reply of `createGroup` or `addUserToGroup`
 */
function warnNotAdded(result) {
    const failed = (result?.errorMembers ?? []).map(String);
    if (!failed.length) return;
    const reasons = addMemberReasons(result.error_data) ?? {};
    const why = new Map();
    for (const [code, ids] of Object.entries(result.error_data ?? {}))
        for (const id of Array.isArray(ids) ? ids : []) why.set(String(id), reasons[code] ?? `Zalo's code ${code}`);
    for (const id of failed) warning(`${id} was not added${why.has(id) ? `: ${why.get(id)}` : ""}`);
}

/**
 * A `getGroupInfo` answer with each group's `currentMems` named alias first (src/core/contact-names.js).
 *
 * @param {object} res
 * @returns {object}
 */
function withMemberNames(res) {
    const map = res?.gridInfoMap;
    if (!map || typeof map !== "object") return res;
    const out = {};
    for (const [gid, g] of Object.entries(map)) {
        out[gid] = Array.isArray(g?.currentMems) ? { ...g, currentMems: g.currentMems.map((m) => aliasFirst(m)) } : g;
    }
    return { ...res, gridInfoMap: out };
}

/**
 * A pending member (`{uid, dpn}`) with `dpn` alias first, `alias` and `zaloName` beside it.
 *
 * @param {object} u
 * @returns {object}
 */
function withDpn(u) {
    if (!u || typeof u !== "object") return u;
    const named = aliasFirst({ uid: u.uid, displayName: u.dpn ?? null });
    return { ...u, dpn: named.displayName ?? u.dpn ?? null, alias: named.alias, zaloName: named.zaloName };
}
