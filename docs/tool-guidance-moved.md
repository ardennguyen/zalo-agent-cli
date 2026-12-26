# Tool guidance moved out of the MCP tool descriptions

The MCP tool descriptions, parameter descriptions and server instructions were cut down to their contract (what the
tool does, required inputs, what it returns, hard limits and refusals) so the tool list fits the clients' budgets.
The guidance they used to carry now lives in the skills (`skills/<name>/SKILL.md`). Most of it was already written
there; this file lists only the pieces no skill held yet, grouped by the skill that should absorb them. Once a skill
carries a bullet, delete it here; when the list is empty, delete this file.

## zalo-messaging

- Message fields besides those the skill names: `senderAlias` (the owner's alias for the sender, or null) and
  `senderDisplayNameSource` (which name `senderDisplayName` is: `alias`, `phonebook`, `contact`, `zalo`, `display` or
  `uid`, in that order of preference).
- A mention token `@[userId]` is sent as `@Their Name` (the name the cache holds) and notifies that person.
- `threadId: "me"` (or the account's own uid) is the owner's My Documents, for sends, history and reactions alike.
- `zalo_wait_for_message`: each buffered message has a `_cursor`; `since: <cursor>` continues exactly where the last
  batch ended. The HTTP server's `GET /events/wait` is the same wait for a client that is not an MCP client.
- Reply shapes: `zalo_mark_read` returns `{ success, marked, readCursor }`; `zalo_list_threads` `{ threads, total }`;
  `zalo_search_threads` `{ results, total }`.
- `zalo_file` `upload_begin`: the upload is a plain PUT of the raw bytes, e.g. `curl -T photo.jpg <uploadUrl>`, with no
  token.

## zalo-history-search

- `zalo_get_history` messages carry the same name fields as a live message (`senderAlias`, `senderZaloName`,
  `senderDisplayName`, `senderDisplayNameSource`).
- `zalo_lookup_user`: `mutualGroups` is `{count, groups: [{groupId, name}]}`, or `{error}` when that read failed; groups
  that are hidden chats are left out unless the deployment includes hidden chats.

## zalo-sync-media

- A `messages` job in `zalo_sync_status` carries `eventLoop` `{maxMs, p99Ms}`: the longest this server's event loop
  waited while the restore ran. It stays low because the restore decodes and stores in a worker thread; a high value
  is worth reporting.
- Jobs: the last ten are kept in the account folder across restarts; a job that was running when the server stopped
  reads `interrupted`. `cancelJobId` stops `messages` and `media` at once (what they stored is kept); the other stages
  finish what they started and the job reports `cancelRequested`. A client that declares the MCP tasks extension gets
  the job as a task (`tasks/get`, `tasks/cancel`) instead of polling.

## zalo-groups-friends

- `zalo_friend` `status`: `is_friend`, and `is_requested` / `is_requesting`, Zalo's two flags for a request pending
  between the account and the user; they do not say which way it goes: compare `sent_requests` and
  `received_requests`.
- `zalo_friend` `online` is dead in practice: Zalo answers 404 and discards the request itself.
- `zalo_friend` `last_online`: `hiddenBy` is `"you"` when this account hides its own online status (then nothing is
  asked unless `askAnyway`) or `"them"`.
- `zalo_label` `create`: the default color is the first palette color no label uses; a name another label already has
  (ignoring case and diacritics) is refused. `create`, `rename` and `delete` reply `{labelId, text, color, emoji}` with
  the new version; when the list changed meanwhile they read it again and retry once.
- `zalo_read` `sticker-category` reads one sticker category (zalo_sticker only searches and details).
- `zalo_group` `settings` flags are the CLI's `group settings --<flag>` / `--no-<flag>`.
- Per-action levels of the Behaviour rules for the board tools: `zalo_reminder` list, info, responses read; create and
  answer are answering (`reply`); edit, remove change what is there (`full`). `zalo_note` list reads; create is `reply`; edit,
  remove, pin_item, unpin_item, pin_message, unpin_message are `full`. `zalo_poll` info reads; create, vote, unvote, add_options, share are `reply`;
  lock is `full`.

## zalo-guarded-actions

- `pin` / `newPin` on zalo_conversation are refused unless the server sets `allowPinArgument`, because a PIN typed into
  a tool call lands in the client's logs; the normal path is the reply's one-time `secureUrl`.
- `ticket` works once, and only for the very call it was issued for: repeat the same call with it.
- A 2026-07-28 client that declares form elicitation is asked in the tool call itself (one checkbox); its answer is
  bound to that call, its caller and its arguments for five minutes. Other clients get the
  `confirmationRequired` / `secureUrl` path.

## zalo-routing-agents

- `forMsgId` is `call.forMsgId` of the routed message you answer.
