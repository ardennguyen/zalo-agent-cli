# Actions per tool

Guarded actions are marked (G). Required arguments follow each action.

## zalo_group (`groupId` unless said)

| Action | Notes |
|---|---|
| `info` | name, description, creator, admins, member count and limit, settings; `details?` (`approvalOn`, `globalId`, `subType`, `status`, `version`, `e2ee`) |
| `create` | `name`, `userIds` (no groupId) |
| `add_members` | `userIds`; `reasons` says why Zalo refused someone, when the code is known |
| `remove_member` (G) | `userId` |
| `leave` (G) | `silent?` (a community is always left silently); the owner of a group with members gives `newOwner` or `randomOwner: true` |
| `rename` | `name` (every member sees it) |
| `avatar` | `file` (`{fileId}`, `{url}`, `{data, name}`) or `filePath` on the server's machine |
| `add_admin` / `remove_admin` (G) | `userIds` |
| `transfer_owner` (G) | `userId` |
| `block_member` (G) / `unblock_member` | `userIds`; a blocked member cannot rejoin |
| `blocked` | `page?`, `limit?`, `details?` (`avatar`) |
| `settings` (G when turning `joinAppr` off) | `settings`: `blockName`, `signAdminMsg`, `enableMsgHistory`, `joinAppr`, `lockCreatePost`, `lockCreatePoll`, `lockSendMsg`, `lockViewMember`, `setTopicOnly` |
| `community_check` | whether Zalo would make the group a community now, and if not why (`reason`, `zaloMessage`); `underWay`: an upgrade runs, or had no answer yet; `notRead`: what could not be checked; changes nothing. For the owner only, never for another person who asks |
| `verify_status` | whether Zalo has verified the account (no groupId); for the owner only, as `community_check` |
| `upgrade_community` / `verify_message` | never yours: the owner does it themselves in Zalo or their chat client; you are refused (`ONLY_THE_OWNER`) |
| `disperse` (G) | owner only: deletes the group for every member |
| `pending` / `approve` / `reject_member` | join requests, admins only; `userIds` for approve and reject; `pending` `details?` (`avatar`, `addedBy`) |
| `enable_link` / `disable_link` (G) / `link_info` | the invite link |
| `link_preview` / `join` | `link` (no groupId) |
| `invite_boxes` | invitations received (no groupId), every page unless `page`; `details?` (group `avatar`, `totalMember`, `community: true` for a community, inviter, `expiresAt`) |
| `invite_info` / `join_invite` | one invitation by `groupId`; `join_invite` answers `status`: `joined`, or `waiting_approval` (an admin has to let the account in) |
| `delete_invite` | `groupIds`, `blockFutureInvites?` |
| `invite_to` | `userId`, `groupIds` (at most 10) |
| `members_info` | `userIds` |

## zalo_friend

| Action | Notes |
|---|---|
| `status` | `userId`: `is_friend`, and Zalo's two request flags; `details?` (`requestSeen`, `addFriendPrivacy`) |
| `sent_requests` / `received_requests` | pending requests each way; `details?` adds `avatar`, `business`, `source` |
| `suggestions` | people Zalo suggests; `limit?`, `details?` as for requests |
| `send` | `userId`, `message?`, `source?` (where you know them from: chat, group, card, phone, phonebook, username, qr, suggestion), `groupId?`; `nowFriends: true` when they had asked first |
| `accept` / `reject` (G) | `userId` |
| `undo` (G) | cancel the request you sent to `userId` |
| `list` | friends, most recently active first; `limit?`, `details?` (`avatar`, `birthday`, `business`, `official`) |
| `alias` / `alias_list` | `userId`, `alias` (empty removes) |
| `online` | not served by Zalo in practice |
| `close` | close friends |
| `last_online` | `userId`, `cached?`, `askAnyway?`, `isOA?` |
| `remove` (G) / `block` (G) / `unblock` | `userId` |
| `blocked` | the people this account blocked; `details?` (`avatar`) |
| `block_feed` | `userId`, `unblock?` |
| `find_phones` | `phones` (at most 30); `details?` (`avatar`, `isFriend`) |
| `qr` / `common_groups` | `userIds` |
| `biz` | `userId`: business account details |

## zalo_conversation (`threadId` unless said)

| Action | Notes |
|---|---|
| `pinned`, `archived`, `muted`, `hidden`, `auto_delete_status` | list them (`hidden` needs the PIN page; with `countOnly: true` only the count and whether a PIN is set, no PIN) |
| `pin` / `unpin`, `archive` / `unarchive` | |
| `mute` / `unmute` | `durationSeconds` (-1 = until unmuted) |
| `read` / `unread` | `read` marks seen on Zalo for every device (`markOnly` removes only the unread mark); only when asked |
| `seen` | `msgIds?` (default the newest incoming); only when asked |
| `hide` / `unhide` (G) | `threadIds` (all DMs or all groups) |
| `hidden_pin` | set or change the hidden-chat PIN (by the secure page) |
| `hidden_pin_reset` (G) | removes the PIN and, as Zalo does, deletes every hidden conversation |
| `auto_delete` | `ttl`: 1h (only on a zBusiness package that has it), 1d, 7d, 14d or off |
| `delete` (G) | the history on Zalo for this account |
| `forget` (G) | this machine's copy only; `orphans: true` for every conversation the account no longer has |
| `typing` | typing indicator (not to a stranger's DM) |
| `report` | `reason` (sensitive, annoy, fraud, other + `content`); `msgIds?` as evidence, at most 10 |
| `block_sharing` | `enabled`; needs zBusiness Max |

## zalo_label

`list`, `create` (`labelText`, `color?` hex, `emoji?`), `rename` (`labelId` or `labelText`, `newText`), `delete` (G), `assign` / `unassign` (`labelId` or `labelText`, `threadId` or `threadIds`, `threadType?`), `update` (raw `labelData` + `version` from `list`; G when it drops a label).

## zalo_poll (groups only)

`create` (`groupId`, `question`, `options` 2 to 30 of at most 120 characters, `pin?`, `multi?`, `allowAddOptions?`, `anonymous?`, `hidePreview?`, `expireMinutes?`), `info` (`pollId`; `details?` names the voters), `vote` (`pollId`, `optionIds`), `unvote`, `add_options` (`options`, `voteNewOptions?`), `lock` (G), `share`.

## zalo_note

`create` (`groupId`, `title`, `pin?`), `edit` (`groupId`, `noteId`, `title`), `remove` (G; `groupId`, `noteId`), `list` (`groupId`: notes, pinned messages and polls; or a DM's `threadId`: its pins), `pin_item` / `unpin_item` (`groupId`, `noteId` = the item's id, `kind?` note, poll or reminder), `pin_message` / `unpin_message` (`msgId` of a cached text, photo, GIF, doodle, video, file or link, `threadId?`). `star` / `unstar` (`msgId`, or `msgIds` for an album): the owner's own mark, kept on this machine; list them with `zalo_search_messages` `{starred: true}`. `pin_top` (`msgId`, or `groupId`, `noteId`, `kind?`): make that pin the first one, for everyone.

## zalo_reminder

`create` (`threadId`, `title`, `time?`, `emoji?`, `repeat?` none, daily, weekly, monthly, yearly, `days?` MO to SU with weekly, `onlyMe?`), `list` (`threadId`), `info` / `responses` (`reminderId`, groups only), `answer` (`threadId`, `reminderId`, `answer` accept, reject or none; groups only), `edit` (`reminderId`, `threadId`, `title`; what you leave out is kept), `remove` (G).
