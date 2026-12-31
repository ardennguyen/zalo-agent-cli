---
name: zalo-history-search
description: Find Zalo conversations and people, read older messages and search message text with the zalo_* MCP tools. Use it when you need a threadId or userId from a name, phone number or username, the members of a group, the history of a chat or a period, or every message that mentions something - and before you conclude that no message exists.
---

# Finding chats, people and old messages

## Find the id first

| You have | Tool | Gives |
|---|---|---|
| a name (person or group) | `zalo_search_threads` `{query, type?}` | fuzzy matches, case and Vietnamese accents ignored, each with its `threadId` |
| nothing yet, "recent chats" | `zalo_list_conversations` `{type?, limit?}` | newest first from the cache, with `readState` (how far the owner has read on Zalo); `include: ["state"]` adds `archived`, `mutedUntil`, `labels`, `markedUnread`, `autoDeleteTtl`; and `gone` for a group the account left |
| "what is active right now" | `zalo_list_threads` | chats that got a message since the server started, with your own `unread` count |
| a phone number or username | `zalo_lookup_user` `{phone}` or `{username}` | the `userId`, which is also the DM `threadId`; `mutualGroups` |
| a user id | `zalo_lookup_user` `{userId}` | that user's profile |
| the account itself | `zalo_lookup_user` `{self: true}` | its profile and `myDocumentsId` (`me`) |
| a group | `zalo_get_group_members` `{groupId}` | each member's `userId` and alias-first `displayName`; `totalMember` is Zalo's count and can be larger |

User ids differ per account: an id from another account is refused with `UNKNOWN_TO_ACCOUNT`. Look the person up again on this account; `allowUnknown: true` only when you are sure the id is this account's.

Names are alias first: the owner's alias, else the name his contacts show, else the Zalo name. Quote `senderName`/`displayName` to the owner.

## One conversation's history: `zalo_get_history`

- `{threadId}` reads the local cache (everything the listener and sync stored, possibly the full history), and asks Zalo only when the cache has nothing for the thread.
- Without `limit` you get every message: a long chat is a large reply, so pass `limit` and page back with `before` (the previous reply's `cursor`; on the server path `lastMsgId`).
- A period: `since`/`until` (epoch ms) or `last` (`12h`, `7d`, `2w`, `3m`, `1y`), oldest first; follow `nextSince` while `hasMore`.
- Its photos and videos, files or links: `gallery` (`media`, `file`, `link`), newest first, 50 a page; pass `cursor` back as `lastMsgId` while `hasMore`, also after an empty page. Narrow with `senderId`, a period, `query` (file name, link title or host) and `ext` (`["pdf"]`). `end: "phone"`: older ones are only on the owner's phone. With `retryAfterMs`, wait that long and repeat the call.
- Zalo keeps no server history of a DM; for a DM only `scan` asks Zalo, from the old-message stream.
- `filtered: true`: older messages exist that only a phone-backed sync restores (see the zalo-sync-media skill).
- Your account's own messages carry `sentBy: {agent, name, sub}` when an agent sent them.

## Search text: `zalo_search_messages`

- `{query}` (up to 100 characters) over the cache, all chats or one (`threadId`), no network call. Accents and case are ignored (`duoc` finds `được`); `accents: "exact"` requires them.
- Narrow with `senderId`, `since`/`until` or `last`, and `types` (`text`, `photo`, `video`, `file`, `link`, `sticker`, …; `media` is photo and video; files and links match on their titles).
- To list a chat's photos, files or links, give `types` and no `query`.
- Newest first, every hit unless `limit`; page with the reply's `nextCursor` as `cursor`. `context` (up to 10) adds messages around each hit.
- Each hit has a `snippet`; `counts` gives matches by type (pass `counts: false` when you do not need them: much faster for a common word); `coverage` says how far back the cache reaches.

## Before you say "there is no such message"

Call `zalo_coverage`. A pending gap (the connection was down) can hide messages; it names the `zalo-agent sync --from <date>` that restores them from the owner's phone. Tell the owner; start `zalo_sync` only when he asks.

## Hidden chats and presence

- The account's hidden conversations are left out of every list, search and history unless the deployment includes them, and nothing can be sent or changed in one. A poll or reminder this machine does not know cannot be checked by its id alone, so do not use such an id to look into a hidden conversation. Never ask the user for the hidden-chat PIN in chat: a reply with `pinRequired` carries a one-time `secureUrl` where he types it; repeat the call with its `ticket`.
- A cache read may carry `presence: {state, catchUp, coveredUntil}`: the newest messages may not be stored yet; say so or read again shortly.
