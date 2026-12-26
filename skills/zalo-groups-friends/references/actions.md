# Actions per tool

Guarded actions are marked (G). Required arguments follow each action.

## zalo_group (`groupId` unless said)

| Action | Notes |
|---|---|
| `info` | name, description, creator, admins, member count and limit, settings |
| `create` | `name`, `userIds` (no groupId) |
| `add_members` | `userIds` |
| `remove_member` (G) | `userId` |
| `leave` (G) | `silent?`; the owner of a group with members gives `newOwner` or `randomOwner: true` |
| `rename` | `name` (every member sees it) |
| `avatar` | `file` (`{fileId}`, `{url}`, `{data, name}`) or `filePath` on the server's machine |
| `add_admin` / `remove_admin` (G) | `userIds` |
| `transfer_owner` (G) | `userId` |
| `block_member` (G) / `unblock_member` | `userIds`; a blocked member cannot rejoin |
| `blocked` | `page?`, `limit?` |
| `settings` (G when turning `joinAppr` off) | `settings`: `blockName`, `signAdminMsg`, `enableMsgHistory`, `joinAppr`, `lockCreatePost`, `lockCreatePoll`, `lockSendMsg`, `lockViewMember`, `setTopicOnly` |
| `upgrade_community` | |
| `disperse` (G) | owner only: deletes the group for every member |
| `pending` / `approve` / `reject_member` | join requests, admins only; `userIds` for approve and reject; `pending` `details?` (`avatar`, `addedBy`) |
| `enable_link` / `disable_link` (G) / `link_info` | the invite link |
| `link_preview` / `join` | `link` (no groupId) |
| `invite_boxes` | invitations received (no groupId); `details?` (group `avatar`, `totalMember`, inviter, `expiresAt`) |
| `invite_info` / `join_invite` | one invitation by `groupId` |
| `delete_invite` | `groupIds`, `blockFutureInvites?` |
| `invite_to` | `userId`, `groupIds` |
| `members_info` | `userIds` |

## zalo_friend

| Action | Notes |
|---|---|
| `status` | `userId`: `is_friend`, and Zalo's two request flags |
| `sent_requests` / `received_requests` | pending requests each way; `details?` adds `avatar`, `business`, `source` |
| `suggestions` | people Zalo suggests; `limit?`, `details?` as for requests |
| `send` | `userId`, `message?` |
| `accept` / `reject` (G) | `userId` |
| `undo` (G) | cancel the request you sent to `userId` |
| `list` | friends, most recently active first; `limit?`, `details?` (`avatar`, `birthday`, `business`, `official`) |
| `alias` / `alias_list` | `userId`, `alias` (empty removes) |
| `online` | not served by Zalo in practice |
| `close` | close friends |
| `last_online` | `userId`, `cached?`, `askAnyway?`, `isOA?` |
| `remove` (G) / `block` (G) / `unblock` | `userId` |
| `block_feed` | `userId`, `unblock?` |
| `find_phones` | `phones` |
| `qr` / `common_groups` | `userIds` |
| `biz` | `userId`: business account details |

## zalo_conversation (`threadId` unless said)

| Action | Notes |
|---|---|
| `pinned`, `archived`, `muted`, `hidden`, `auto_delete_status` | list them (`hidden` needs the PIN page) |
| `pin` / `unpin`, `archive` / `unarchive` | |
| `mute` / `unmute` | `durationSeconds` (-1 = until unmuted) |
| `read` / `unread` | `read` marks seen on Zalo for every device (`markOnly` removes only the unread mark); only when asked |
| `seen` | `msgIds?` (default the newest incoming); only when asked |
| `hide` / `unhide` (G) | `threadIds` (all DMs or all groups) |
| `hidden_pin` | set or change the hidden-chat PIN (by the secure page) |
| `hidden_pin_reset` (G) | removes the PIN and, as Zalo does, deletes every hidden conversation |
| `auto_delete` | `ttl`: 1h, 1d, 7d, 14d or off |
| `delete` (G) | the history on Zalo for this account |
| `forget` (G) | this machine's copy only; `orphans: true` for every conversation the account no longer has |
| `typing` | typing indicator (not to a stranger's DM) |
| `report` | `reason` (sensitive, annoy, fraud, other + `content`) |
| `block_sharing` | `enabled`; needs zBusiness Max |

## zalo_label

`list`, `create` (`labelText`, `color?` hex, `emoji?`), `rename` (`labelId` or `labelText`, `newText`), `delete` (G), `assign` / `unassign` (`labelId` or `labelText`, `threadId` or `threadIds`, `threadType?`), `update` (raw `labelData` + `version` from `list`; G when it drops a label).

## zalo_poll (groups only)

`create` (`groupId`, `question`, `options` 2+, `multi?`, `allowAddOptions?`, `anonymous?`, `hidePreview?`, `expireMinutes?`), `info` (`pollId`), `vote` (`pollId`, `optionIds`), `unvote`, `add_options` (`options`, `voteNewOptions?`), `lock` (G), `share`.

## zalo_note

`create` (`groupId`, `title`, `pin?`), `edit` (`groupId`, `noteId`, `title`), `list` (`groupId`: notes, pinned messages and polls), `pin_message` / `unpin_message` (`msgId` of a cached text message, `threadId?`).

## zalo_reminder

`create` (`threadId`, `title`, `time?`, `emoji?`, `repeat?` none, daily, weekly, monthly), `list` (`threadId`), `info` / `responses` (`reminderId`, groups only), `edit` (`reminderId`, `threadId`, `title`), `remove` (G).
