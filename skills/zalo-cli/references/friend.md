# Friends — `friend` (27 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `list` | List all friends, sorted by most recent interaction (`lastActionTime`), with last-activity timestamps. |
| `online` | List currently online friends. Zalo currently answers 404 to this request (`friend/onlines`), so it returns nothing (see Known limits). An HTTP 4xx/5xx moves on to the next profile host of the account's service map, and the 404 is reported only when every host gave one, pointing at `last-online` and at `listen --events online`. |
| `search <name>` | Search your friend list by display name, Zalo name or the alias you set for the friend (case-insensitive substring match), returns `userId` usable as `threadId`. A match through an alias carries an `alias` field. If the alias list cannot be read, it matches names only and says so. |
| `find <query>` | Find a user by phone number or Zalo ID (network lookup, not limited to friends), with the groups you share with them (below). |
| `info <userId>` | Get a user's profile info (name, phone, avatar) and the **mutual groups**: Zalo's "Nhóm chung (N)" on a profile, for friends and strangers alike, read from the profile's extra fields (`/api/social/profile/extra`), named, groups in hidden chats left out. `--json` adds `mutualGroups: {count, groups: [{groupId, name}], hiddenLeftOut}`, or `{error}` when that read failed (the profile still prints). |
| `add <userId> [-m, --msg <text>] [--source <where>] [--group <groupId>]` | Send a friend request, with an optional message. `--source` says where you know them from (`chat`, the default, `group`, `card`, `phone`, `phonebook`, `username`, `qr`, `suggestion`): people can refuse requests by source; `--group` names the group you met them in. When they had already asked you (Zalo's 222), the status is read again: `nowFriends: true` when you are friends by now, an error that says so when that is not confirmed. Zalo's other refusals are said in words: already friends, one of you blocked the other, the limits on friends and requests, a request they do not accept from that source. |
| `accept <userId>` | Accept an incoming friend request. |
| `remove <userId>` | Unfriend a user. |
| `block <userId>` | Block a user. |
| `unblock <userId>` | Unblock a user. |
| `blocked [--details]` | List the people you blocked, every page; `--details` adds `avatar`. |
| `last-online <userId> [--ask-anyway] [--cached] [--oa]` | When a user was last online, as Zalo reads it. When **your own** online status is hidden (`profile set online-status 0`), Zalo shows no one's and asks nothing; so does this, answering `hiddenBy: "you"` (`--ask-anyway` asks Zalo regardless, for diagnostics). Otherwise it asks `profile/lastOnline` with `conv_type` 2 for an Official Account (a profile whose `type` is 1 or more; it asks for the profile first: `--oa` skips that) and 1 for anyone else; `hiddenBy: "them"` when your status is shown and Zalo answers no time: the user hides theirs (or has not been online). `--cached` sends nothing and answers from the presence pushes a running `listen` or `mcp start` keeps (602 `online_status`, the db table `last_online`). `--json`: `{userId, lastOnline (epoch ms or null), hiddenBy: "you"｜"them"｜null, myShowOnlineStatus, asked, source: "zalo"｜"cache"｜null, convType?, cachedAt?, note?, data?}`, the same reply as `zalo_friend` `last_online`. |
| `find-username <username>` | Find a user by their Zalo username (not phone/ID). |
| `alias <friendId> <alias>` | Set a nickname for a friend. |
| `alias-list [-c, --count <n>] [-p, --page <n>]` | List all friend aliases you've set. With neither option every page is read, one request at a time (on while the reply says `hasMore`, or while a page comes back full; Zalo's 212 after the first page ends it); `-c` and/or `-p` read that one page instead (100 a page, page 1, by default). |
| `alias-remove <friendId>` | Remove a friend's alias. |
| `reject <userId>` | Reject an incoming friend request. |
| `undo-request <userId>` | Cancel a friend request **you** sent. Past Zalo's limit on cancellations it says to try again in 24 hours. |
| `sent-requests` | List all friend requests you've sent that are still pending. `--json` adds `source` (see `recommendations`). |
| `request-status <userId>` | Check `is_friend` / `is_requested` / `is_requesting` status with a user. |
| `close` | List your "close friends". **Retired by Zalo**: the request answers 404; the command reports that. |
| `recommendations` | Get friend recommendations **and** received friend requests in one call (each item tagged `[request]` or `[suggest]`). `--json` adds `source` to each item's `dataInfo`, where it came from: `phone`, `phonebook`, `username`, `group`, `chat`, `card`, `qr`, `suggestion`, `nearby`, `radar`, `wifi`, `coworker`, `couple`, `facebook`, `google`, `zing_me`; `other` with `sourceCode` for a number with no word yet; `null` when Zalo did not say. |
| `find-phones <phones...>` | Bulk-lookup users by a list of phone numbers, at most 30 a call (as many as Zalo lets an account look up in an hour). |
| `qr <userIds...>` | Get the QR code image URL of one or more users. Zalo answers for your own id; for a friend the result can be empty. |
| `common-groups <friendIds...>` | The groups you share with each user (`getRelatedFriendGroup`): a count and each group's name per user. Groups in hidden chats are left out, as Zalo leaves them out. `--json`: `{groupRelateds, shared: [{userId, count, groups: [{groupId, name}]}]}`. |
| `biz <friendId>` | Show a user's business account details (category, address, website, email); a normal user has none. |
| `block-feed <userId> [--unblock]` | Stop a user from seeing your posts; `--unblock` lets them again. Their posts stay in your feed. |
