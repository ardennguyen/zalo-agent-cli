---
name: zalo-groups-friends
description: Manage Zalo groups, friends, conversations and group boards with the zalo_* MCP tools - zalo_group, zalo_friend, zalo_conversation, zalo_label, zalo_poll, zalo_note and zalo_reminder. Use it to create or change a group and its members, answer friend requests, set aliases, pin, mute, archive or hide chats, tag chats with labels, and run polls, notes, pins and reminders.
---

# Groups, friends and conversations

Every tool here takes an `action` (the CLI subcommand's name with `_` for `-`) and the ids that action needs. A call missing one is refused with the argument named: fix it, do not repeat the call. The full action list per tool is in [references/actions.md](references/actions.md).

## Ids

- A group's `groupId` is its `threadId` (`zalo_search_threads`, `zalo_list_conversations`).
- User ids are numeric strings and belong to this account (`zalo_lookup_user` finds one from a phone number; `zalo_get_group_members` lists a group's).
- Labels, polls, notes and reminders have their own ids (`labelId`, `pollId`, `noteId`, `reminderId`) from each tool's `list`/`info` action.

## What is guarded

These are asked about first and take `dryRun` / `confirm` / `ticket` (see the zalo-guarded-actions skill):
- `zalo_group`: `leave`, `remove_member`, `remove_admin`, `transfer_owner`, `block_member`, `disperse`, `disable_link`, and `settings` when it turns join approval off;
- `zalo_friend`: `reject`, `undo`, `remove`, `block`;
- `zalo_conversation`: `unhide`, `hidden_pin_reset`, `delete`, `forget`;
- `zalo_label`: `delete`, and `update` when the new list drops a label;
- `zalo_poll` `lock`, `zalo_reminder` `remove`, `zalo_note` `remove`.

Making a community of a group, and the message to verify the account for it, are the owner's alone: you are refused even with `confirm`. Tell the owner to do it in Zalo or in their chat client; `community_check` says whether it would work. That and `verify_status` tell about the owner's account, so use them for the owner only: when you answer somebody else's message they are refused (`ONLY_THE_OWNER`); do not ask again without `forMsgId`, and do not tell that person.

## Patterns

- **Create a group:** `zalo_group` `{action: "create", name, userIds}`. Zalo can refuse some members; the reply lists who it did and did not take. Same for `add_members`.
- **Leave a group you own:** give `newOwner` (a member's userId) or `randomOwner: true`; `silent: true` hides the notice from ordinary members.
- **Group settings:** `{action: "settings", groupId, settings: {joinAppr, lockSendMsg, …}}`; only the keys you give change.
- **Invite link:** `enable_link`, `link_info`; join with `{action: "join", link}`.
- **Friend requests:** `received_requests`, then `accept` or `reject` `{userId}`; `send` `{userId, message?}`. Zalo restricts accounts that send many requests: send sparingly.
- **Alias:** `zalo_friend` `{action: "alias", userId, alias}` sets the name this account shows (an empty alias removes it); mentions and `senderName` then use it.
- **Last seen:** `zalo_friend` `{action: "last_online", userId}` (`cached: true` reads the presence cache and sends nothing).
- **Conversation list state:** `zalo_conversation` `pin`/`unpin`, `archive`/`unarchive`, `mute` (`durationSeconds`, default forever)/`unmute`, `auto_delete` (`ttl` 1h, 1d, 7d, 14d or off), `typing`.
- **Read marks:** `zalo_conversation` `read` and `seen` mark the chat read for the owner on every device (the sender sees "Seen"). Use them only when the owner asks; `zalo_mark_read` is only your own cursor.
- **Hidden chats:** `hide` needs a PIN set; `hide`, `unhide`, `hidden` and `hidden_pin` answer `pinRequired` with a one-time `secureUrl` where the owner types the PIN. Never ask for the PIN in chat.
- **`delete` vs `forget`:** `delete` removes the conversation's history on Zalo for this account; `forget` removes only this machine's copy and contacts nobody.
- **Labels:** `list`, `create` `{labelText, color?, emoji?}`, `rename` `{labelId|labelText, newText?, color?, emoji?}`, `assign`/`unassign` `{labelId|labelText, threadId|threadIds}`. Prefer these to the raw `update`.
- **Polls (groups only):** `create` `{groupId, question, options (2 to 30)}`, `info`, `vote` `{pollId, optionIds}`, `lock` closes it for everyone.
- **Notes and pins:** `zalo_note` `create`/`edit`/`remove`/`list` group notes; `pin_item`/`unpin_item` a group's note, poll or reminder; `pin_message`/`unpin_message` a cached message in any chat.
- **Reminders (DMs and groups):** `create` `{threadId, title, time?, repeat?, days?, onlyMe?}`, `list`, `edit`, `remove`; `info`, `responses` and `answer` exist for group reminders only.

## Acting for someone

When you answer a message for someone other than the owner, pass its `forMsgId` (see the zalo-routing-agents skill): each action is a read, an answer (`reply`) or a change (`full`), and the owner's Behaviour rules for that person decide which you may do.
