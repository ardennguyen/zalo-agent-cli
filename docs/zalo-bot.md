# Zalo Bot

[Tiếng Việt](zalo-bot.vi.md)

`zalo-agent bot …` drives a **Zalo Bot** through Zalo's official Bot API ([bot.zapps.me/docs](https://bot.zapps.me/docs/)): send as the bot, read what people send it (long polling), and manage its webhook. It is an official API, like `oa`, `zbs` and `social`: no unofficial-API disclaimer, no personal-account session, no ban risk for following Zalo's terms.

A Zalo Bot is a separate account whose name starts with "Bot" (for example "Bot MyShop"). It is made inside Zalo, not by an API: open the "Zalo Bot Manager" OA, choose "Tạo bot" (Create bot), and the "Zalo Bot Creator" mini app sends the bot's details and its **token** to your Zalo account as a message. You need a verified personal Zalo account.

## Quick start

```bash
# 1. Store the token (it is never a flag: from a variable, standard input or a hidden prompt)
zalo-agent bot login --bot shop                 # asks for the token on a terminal
export ZALO_BOT_TOKEN='<token>'; zalo-agent bot login --bot shop
zalo-agent bot login --bot shop --token-stdin < token.txt

# 2. Check it
zalo-agent bot me

# 3. Read updates (only while no webhook is set), then answer with the chat id
zalo-agent bot poll --timeout 30
zalo-agent bot send <chat-id> "Hello from the bot"
```

`bot login` checks the token with `getMe` before storing it (`--no-check` skips that). Logging in again under the same name replaces the token (for a token reset in Zalo Bot Creator) and keeps the webhook record.

## Several bots

Each bot is stored under a name you choose (`--bot <name>`: lowercase letters, digits, `-` and `_`, at most 32). `bot login` stores under `default` when no name is given. Every other command takes `--bot <name>`; with **one** bot stored it is used, with several the command asks for `--bot`.

```bash
zalo-agent bot login --bot shop
zalo-agent bot login --bot support
zalo-agent bot list                              # names, bot ids, token hints, webhook URLs
zalo-agent bot send <chat-id> "Hi" --bot support
zalo-agent bot logout --bot support              # forgets the token on this machine only
```

Zalo's free plan allows 3 bots per Zalo account; each bot talks to at most 50 users and sends at most 3,000 messages a month (Zalo's limits, not the engine's).

## Commands

| Command | Bot API method | What it does |
|---|---|---|
| `bot login [--bot <name>] [--token-stdin] [--no-check]` | `getMe` | Store a bot's token (CLI only) |
| `bot list` | none | The stored bots (no tokens) |
| `bot logout [--bot <name>]` | none | Forget a bot's token on this machine |
| `bot me` | `getMe` | id, `account_name`, `account_type`, `can_join_groups` |
| `bot send <chat-id> <text> [--parse-mode markdown\|html] [--text-styles <json>]` | `sendMessage` | Text, 1-2000 characters as Zalo counts them (UTF-16 units: an emoji is 2) |
| `bot send-photo <chat-id> <file> [--caption <text>]` | `sendPhoto` | JPEG/PNG/WebP file (at most 10 MB) or https URL (at most 2 MB) |
| `bot send-file <chat-id> <file> [--name <file-name>] [--caption <text>]` | `sendFile` | A file of the types Zalo lists, at most 50 MB (URL: 20 MB) |
| `bot send-voice <chat-id> <file>` | `sendVoice` | AAC (`.aac`) only, at most 16 MB, no caption |
| `bot send-sticker <chat-id> <sticker-id>` | `sendSticker` | A sticker id from Zalo's sticker site |
| `bot typing <chat-id> [--action typing]` | `sendChatAction` | Show the bot as typing |
| `bot poll [--timeout <seconds>]` | `getUpdates` | Wait for updates, 1-50 s (Default: 30 s, Zalo's own default) |
| `bot webhook set <url> [--secret-stdin]` | `setWebhook` | Set the webhook (CLI only) |
| `bot webhook delete` | `deleteWebhook` | Remove the webhook (polling works again); none set is `removed: false`, not a failure |
| `bot webhook info` | `getWebhookInfo` | `url`, `updated_at`; none set is `url: null`, not a failure |
| `bot webhook test` | `testWebhook` | Zalo calls the webhook now and reports the outcome |

Every command takes `--bot <name>` and the global `--json`. A `<file>` is a local path (uploaded as `multipart/form-data`) or a public `https://` URL (Zalo fetches it). Each send counts toward the bot's monthly quota.

Checked before anything is sent, as Zalo's docs give them: text 1-2000 characters, captions at most 2000 (counted as Zalo counts them, in UTF-16 code units: an emoji outside the basic plane is 2), `file_name` at most 255 with an extension that matches the file, the accepted file types and sizes, an `https` URL, `.aac` for voice, a webhook URL that is public `https` (not localhost or a private address), a webhook secret of 8-256 characters, `--timeout` 1-50 (Zalo's gateway ends a wait of about 60 s or more with HTTP 504).

## JSON replies

| Command | `--json` reply |
|---|---|
| `bot login` | `{ok, bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt, replaced, checked}` |
| `bot list` | `[{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt}]` |
| `bot logout` | `{ok, bot, removed}` |
| `bot me`, `bot webhook info\|test` | `{ok, bot, result}` (`result` is Zalo's; `webhook info` with none set: `result.url` is `null`) |
| `bot webhook delete` | `{ok, bot, removed, result}` (`removed: false`: no webhook was set) |
| `bot send`, `send-photo`, `send-file`, `send-voice`, `send-sticker` | `{ok, bot, chatId, result: {message_id, date, …}}` |
| `bot typing` | `{ok, bot, chatId, action, result}` |
| `bot poll` | `{ok, bot, updates: [ … ]}` (Zalo's update objects; none within the wait: `[]`) |
| `bot webhook set` | `{ok, bot, result: {url, updated_at, verification}, secretHint, secretGenerated, secretToken?}` |
| any failure | `{"error": "…"}`, exit code 1 |

`tokenHint` and `secretHint` show the last four characters (`…a1b2`).

## Receiving: polling or a webhook

Zalo offers two ways, and they exclude each other: `getUpdates` does not work while a webhook is set (`bot webhook delete` first). **Polling is for development and tests only; use a webhook in production.** Zalo keeps no queue for a bot: an event is delivered only to a `getUpdates` call open when it happens, and one that comes between two calls is lost.

- **Polling** — `bot poll` makes one long-poll call and prints what Zalo returns. A wait with no event (Zalo's 408, or the 504 its gateway answers when a wait runs long) is an empty list, not an error. Any event sent while no `bot poll` is running is not delivered later.
- **Webhook** — `bot webhook set https://example.com/zbot` registers the URL with a secret. Zalo sends that secret in the **`X-Bot-Api-Secret-Token`** header of every call: check it on every request and answer `2xx` at once (process afterwards; a slow endpoint counts as unreachable). The secret comes from `ZALO_BOT_WEBHOOK_SECRET` or `--secret-stdin`; with neither, a 48-character secret is made, sent to Zalo, stored, and shown **once** (`secretToken` in the JSON reply). Zalo saves the URL even when its test call fails; `result.verification.outcome` says how it went (`webhook.ok`, `webhook.http.403`, `webhook.http.404`, `webhook.http.5xx`, `webhook.http.other` — redirects are not followed —, `webhook.err.tls`, `webhook.err.unreachable`). `bot webhook test` repeats the test (a few times a day per bot, error 426 past the limit).

An update (polling result or webhook body) has `event_name` (`message.text.received`, `.image.`, `.sticker.`, `.voice.`, `.file.`, `.link.`, `message.unsupported.received`) and `message` with `message_id`, `date`, `from {id, display_name, is_bot}`, `chat {id, chat_type}` and the content fields. Reply with `chat.id`. A `file_url` may not stay valid: download it promptly.

## Tokens and secrets

- **Where**: `<oa dir>/bots/bots.json` — the official APIs' folder (`~/.zalo-agent/`, or `--oa-dir` / `ZALO_OA_DIR`), never the personal account's `~/.zalo-agent-cli/`.
- **Sealed**: the file is encrypted by the engine's key layer under its own keyring in that folder and this machine's key provider (the same one that seals the personal account's login), written atomically at `0600`. A copied file is useless on another machine. A bot token does not expire until it is reset in Zalo, which is why it is sealed.
- **Never shown**: no command prints a token; `bot list` and `bot login` show `tokenHint`. The Bot API puts the token in the URL path (`/bot<token>/<method>`): the engine never prints a request URL, and every error message, Zalo's own description included, has any token removed before it is shown or logged.
- **Never a flag**: a token or webhook secret given as a flag would sit in the shell history and the process list, so `bot login` reads `ZALO_BOT_TOKEN`, standard input (`--token-stdin`) or a prompt that does not echo, and `bot webhook set` reads `ZALO_BOT_WEBHOOK_SECRET` or standard input (`--secret-stdin`).
- **Reset**: if a token leaks, reset it in Zalo Bot Creator (settings), then `bot login --bot <name>` with the new one. `bot logout` only forgets the token on this machine.

## Over MCP

`zalo_official` runs the bot commands by their CLI name, e.g. `{"command": "bot send", "args": ["<chat-id>", "Hello"], "options": {"bot": "shop"}}`, and `fileArgs` for `send-photo`, `send-file` and `send-voice` (`{"file": {"fileId": "f_..."}}`). `bot login` and `bot webhook set` stay on the CLI: credentials never pass through an agent.

## Errors

| Code | Meaning | What happens |
|---|---|---|
| 400 | Bad request | not retried (`deleteWebhook` with none set: `removed: false`) |
| 401 | The token is invalid or was reset | log in again: `bot login --bot <name>` |
| 403 | Zalo's system error | try again later |
| 404 | No such method | `getWebhookInfo` with none set: `url: null` |
| 408 | `getUpdates` saw no event | `bot poll` returns `[]` |
| 502 / 504 | Zalo's gateway ended a `getUpdates` wait | `bot poll` returns `[]`; the daemon polls again at once |
| 410 | Invalid `chat_id` | — |
| 422 | The bot may not message this `chat_id` | not retried |
| 423 | Zalo refused the wording (sensitive or forbidden words) | not retried |
| 424 / 425 / 428 | Invalid image / sticker / audio | — |
| 426 | `testWebhook`'s daily limit | try tomorrow |
| 429 | The bot's monthly message quota is used up | no sends until the quota resets |
| 431 / 432 / 433 | Invalid `file_url` / file type / file too large | — |
| 503 | Maintenance | try again later |

The message names the method, the code, the meaning and Zalo's description, e.g. `Bot API sendMessage failed (422): the bot may not message this chat_id; Zalo: …`.

## Settings

| Variable | Meaning |
|---|---|
| `ZALO_BOT_TOKEN` | the token `bot login` stores (instead of the prompt) |
| `ZALO_BOT_WEBHOOK_SECRET` | the secret `bot webhook set` registers (instead of a new one) |
| `ZALO_BOT_API_BASE` | another API base (Default: `https://bot-api.zaloplatforms.com`); `https`, or `http` on a loopback host for a local test server |
| `ZALO_OA_DIR` / `--oa-dir` | the official folder the bots live in (Default: `~/.zalo-agent`) |

## In an account's daemon: the bot channel

An account's MCP daemon (`mcp start`) can run Zalo Bots for that account, beside its personal session: what people send a bot reaches the account's agents like any message, and an agent answers in the bot's conversation with `zalo_send_message`. A bot belongs to an account: there is no bot without one, and the account's own login decides whether its bots run.

**Nothing changes without a `bots` block.** With none (in the account's policy or `mcp-config.json`), no worker starts and every path is as before.

### 1. Link the bot to the account (admin API)

The token goes to the account through the admin API (the admin credential, never an agent's), in the body only:

```
POST   /zalo/admin/access/<ownId>/bots/check  {"token": "<token>"}: the bot the token belongs to, before linking (nothing stored)
POST   /zalo/admin/access/<ownId>/bots        {"bot": "shop", "token": "<token>", "webhookSecret": "<8-256 chars>"?, "check": true?}
GET    /zalo/admin/access/<ownId>/bots        the bots and how each runs (the daemon's status; `running: false` when none runs)
POST   /zalo/admin/access/<ownId>/bots/shop/reclaim   take the bot back from another app that set its webhook
DELETE /zalo/admin/access/<ownId>/bots/shop   unlink it (its webhook removed at Zalo first, best effort; never while another app holds it)
```

`POST` checks the token with `getMe` (unless `check` is `false`; Zalo's 401 is `400 BOT_TOKEN_INVALID`), seals it in the account folder (`accounts/<ownId>/bots.json`, beside the account's other secrets; the `bot login` store is separate) and tells the running daemon. It answers `201` for a new bot, `200` for a new token under the same name (after a reset in Zalo Bot Creator), with `{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookSecretHint, linkedAt, tokenAt, updatedAt, replaced, checked, applied}`. No reply, log line, event or audit entry holds a token or a secret. An account links at most 10 bots (Zalo's free plan allows 3 per Zalo account). A first link and a new token are the owner's act: the bot is taken for this daemon even when another app holds its webhook now, and a takeover mark is cleared.

`POST …/bots/check` reads the bot behind a token before it is linked, so the name to link it under can default to the bot's own Zalo name: it calls `getMe` and answers `200 {botId, name, accountType, canJoinGroups, suggestedBot, linkedAs}`. `name` is the bot's Zalo name (`account_name`); `suggestedBot` is a bot name made from it (accents dropped, lowercase, words joined by `-`, at most 32; `null` when nothing is left, e.g. a name of emoji only); `linkedAs` is the name the same bot (by `botId`) is already linked under on this account, else `null`. Nothing is stored, the daemon is not told, and the token is in no reply or log line. `400 INVALID_BOT_TOKEN` for a missing or malformed token, `400 BOT_TOKEN_INVALID` when Zalo refuses it (401), `502 BOT_CHECK_FAILED` for any other failure of `getMe`. Linking (`POST …/bots`) also answers the bot's Zalo name in `name`.

`POST …/bots/<bot>/reclaim` takes a bot in state `taken_over` back: the claim is kept in the bot's record, the running daemon sets the bot's mode at Zalo once more (`setWebhook` or `deleteWebhook`, whoever holds the webhook), and the answer is the bot's new state (`{bot, state, …, reclaimed: true, applied}`; it waits up to 10 s for the bot to leave `taken_over`). With no daemon running, `applied` is `false` and the claim is carried out when it starts. `404 BOT_NOT_FOUND` for a bot not linked. One audit line (`bot.reclaim`, the bot's name only).

### 2. Say how it runs (the `bots` block)

```json
"bots": {
  "shop": {
    "mode": "webhook",
    "handler": "companion",
    "enabled": true,
    "pollTimeout": 30,
    "webhookUrl": "https://edge.example.com/hooks/zbot/<ref>",
    "pacing": { "perChat": "1s", "perBot": 10 },
    "quota": { "monthly": 3000, "warnAt": 0.8 },
    "name": "Bot Shop",
    "followUpMinutes": 15
  }
},
"botEvents": { "url": "https://edge.example.com/engine/bot-events" }
```

| Key | Default | Meaning |
|---|---|---|
| `mode` | `webhook` with a `webhookUrl`, else `poll` | `webhook` (production): Zalo posts to `webhookUrl` (an edge you run), which queues the events; the engine pulls them from `botEvents.url`. `poll` (development and tests only): the engine calls `getUpdates` (Zalo's webhook is removed first); Zalo keeps no queue, so an event that comes between two polls, or while the bots are idle, is lost |
| `handler` | `companion` | who gets the bot's messages: `companion` (the account's companion agent; without one the routes decide), `agent:<slug>`, or `routes` (the routes table, with the `channel` condition). With routing off every agent sees them, as every message |
| `owners` | `[]` | the account owner's id as this bot sees him (bot-scoped, at most 10; a console lets the owner pick himself among the bot's recent senders). His messages to the bot count as the owner's for the routes (`senders: owner`); anyone else is a bot user |
| `enabled` | `true` | `false` keeps the bot linked but idle |
| `pollTimeout` | `30` | seconds Zalo holds a `getUpdates` call (Zalo's own default), 1-50; a larger value is held at 50 (Zalo's gateway ends a wait of about 60 s or more with HTTP 504) |
| `webhookUrl` | none | the https URL `setWebhook` registers (needed in webhook mode) with the bot's `webhookSecret` |
| `pacing.perChat` | `1s` | at least this long between two sends in one conversation (`0`: none) |
| `pacing.perBot` | `10` | at most this many sends a second per bot |
| `quota.monthly` | `3000` | the bot's sends a month (Zalo Basic); set your Zalo plan's figure |
| `quota.warnAt` | `0.8` | the share of the quota that turns its state to `warning` |
| `name` | none | the bot's name as people see it (set in Zalo Bot Creator; `getMe` gives only its `bot.…` handle), 1-100 characters. In a group the "@<name>" mention a message starts with is left out before its call is read, and the bot's replies echoed into the account's own chats are known by it (below) |
| `followUpMinutes` | `15` | 0 (off) to 120: a message in the bot's chat that calls nobody goes back to the agent that last answered that person there within this many minutes (`route.by: "followUp"`, below) |

Beside the bots, the block takes **`kickedNotice`** `{chat, owner, ownerSignedOut, timeZone}` (not a bot: a bot's name is
lowercase), the texts notice-only mode sends while the account is open elsewhere (below), each 1-2000 characters.
`ownerSignedOut` is the owner's text when the account was signed out (unset: `owner`). `{account}` is the account's
name and `{since}` when it started (`HH:mm dd/MM` in `timeZone`, an IANA time zone such as `Europe/Berlin`; unset:
`Asia/Ho_Chi_Minh`; an unknown zone is refused). Unset, the defaults: `chat` "The assistant is paused for now. Your
message has been received.", `owner` "Zalo account {account} is open somewhere else, so the assistant stopped at
{since}. Sign the account in again to resume."

It is the live policy's `bots` key (an account's own policy; the whole block is one key) or `mcp-config.json`'s `bots` (or `accounts.<ownId>.bots`); `botEvents` likewise. A change applies at once. A block with a mistake runs no bot and says why in `GET …/bots` (`error`).

### 3. What the daemon does

- **Its own process.** The receiving loops run in a child process the daemon forks (`zbot-worker.js`), so a slow Bot API never holds the personal listener. It ends with the daemon. The daemon keeps the store, the agents' buffer, routing and the webhook.
- **Tied to a working login.** While the account's login is healthy (connected, or parked on demand) the bots run. When it is broken (`login_needed`), signed out, yielded to another session or kicked, they do nothing: no `getUpdates`, no event pulled from the edge (it keeps them), no send (`BOT_IDLE`). The status says why (`reason`: `login_broken`, `signed_out`, `yielded`, `kicked`); they resume when the login is healthy again. A parked on-demand account does not wake its Zalo socket for a bot: a bot needs none.
- **Notice-only while the account is open elsewhere** (`kicked`, `yielded`, `signed_out`, with the daemon still up). The bots keep receiving (polling, or pulling from the edge), and every update is stored as always, but no agent is handed it and no agent may send (`BOT_IDLE`). Instead: each chat that writes to a bot gets `kickedNotice.chat` once for the whole outage (never the owner's chats), and the bot's owner chats (the direct chats of the ids its `owners` names) get `kickedNotice.owner` when it starts and once more 30 minutes later if it still lasts. The notices are sent as plain text, paced, counted toward the quota and stored like any send. The messages are held, at most 2,000, and handed to the agents in order once the login is healthy again, flagged `recovered: true` and `catchUp: true` with their original `timestamp` (the webhook sends them behind every live event). The outage (when it started, the chats told, the owner notices sent, the held messages) is kept sealed with the bot state, so a restart neither repeats a notice nor loses a message. `GET …/bots` says it: `gate: {open: false, reason, noticeOnly: true, since}`. An always-on daemon kicked by another session no longer ends (exit 3) while a bot runs: it stays up for the bots alone, with no Zalo socket, never reconnecting or retrying, every request that needs the account refused (`KICKED`), and the account state and `kicked.json` as before (owner, 2026-12-09). A restart takes the account back. Without a bot it ends as before. A daemon started while the account's `kicked.json` (or `revoked.json`) is there (a rebuild, a crash, a reboot) opens no Zalo connection at all and comes up the same way, until a take-back: the fleet controller's `start`/`restart` of the account, `fleet start|restart --take-back <account>`, `ZALO_TAKE_BACK=1`, or a login or QR add.
- **The lease.** In leased mode only the engine holding the account's lease runs its bots; an update fetched as the lease ends is not stored (the next holder takes over).
- **Polling back to back.** In poll mode the next `getUpdates` is opened at once after every reply (updates, Zalo's 408, or its gateway's 504/502), with no pause: Zalo delivers an event only to a call open when it happens. Only a real failure (no answer, 403, another 5xx) waits: 1 s, doubling to 5 s. The edge's event stream (webhook mode) backs off 1 s doubling to 60 s (the edge keeps the events). A 401 stops that bot (`tokenState: "invalid"`) until a new token is linked.
- **Another app takes the bot.** A bot has one webhook URL at Zalo, and a new `setWebhook` (another app or bot builder given the token) replaces it with no notice to the previous holder; `getWebhookInfo` (`url`, `updated_at`) is the only way to see it. The daemon never fights over it:
  - before it sets the mode (`setWebhook`, or `deleteWebhook` for polling) it reads `getWebhookInfo`. A URL that is not its own (the bot's `webhookUrl`, or the one it registered last) stops the bot there: state `taken_over`, reason `another_app`, nothing set or deleted at Zalo. Only a first link, a new token or `reclaim` replaces another app's webhook;
  - while the bot runs it reads `getWebhookInfo` every 5 minutes (± 30 s), and as soon as no update came for 30 minutes after one did. A foreign URL stops the bot; in webhook mode so does no URL at all, read twice 60 s apart (another app polling removes the webhook);
  - in poll mode a `getUpdates` refusal (not 401, 408 or a gateway timeout) also reads `getWebhookInfo`, at most once a minute; a webhook set stops the bot, and it is never deleted;
  - the mark is kept in the bot's sealed record (`takenOver: {at, host}`, the other URL's host only, never its path or query), so a restart stays stopped. Unlinking a bot another app holds leaves its webhook alone. A token given to another app keeps working there until it is reset in Zalo Bot Manager.
- **Ingest.** Each update becomes a message in a `zb:<bot>:<chat>` conversation (message ids `zb:<bot>:<message_id>`), with `channel: {kind: "bot", bot, botId, event}`; `senderId` is the bot-scoped id Zalo gives (not the person's id on the account). It is deduplicated, stored with its conversation (the Bot API keeps no history: this is the only copy), its photo, voice or file downloaded at once (Zalo's file URLs may not stay valid) into the conversation's media folder, and handed to the agents by the bot's handler; the account's webhook gets it like any message. A group message (beta: Zalo delivers only mentions of the bot and replies to it) counts as one that mentions the account. `message.unsupported.received` (Zalo withholds what a sender in a protected group wrote) arrives as `type: "unsupported"` with `unsupported: true` and empty `text`: stored and listed, never a call, so it never wakes a responder (the bot's handler, a route or the account's Companion), and no error.
- **A group's call after the bot's mention.** Zalo puts the mention in the text (`@Bot Shop #dev …`), so a group message's call is read without it: the bot's `name` when it is set (with or without its "Bot " start), otherwise "@Bot" and the words of the name after it (at most 4, ending before a word that starts with `@` or `#` or ends with `:`). "@Bot Shop @dev …", "@Bot Shop dev: …" and "@Bot Shop #dev …" all call `dev`. A link's caption (the words typed with it) is the start of its text, so a call sent with a link counts too.
- **Group names and senders.** Zalo sends a bot no group name. A bot group is named "<bot name> group N" (N: the order the bot first heard from its groups; "Bot group N" without a `name`) until a better one is known: when the account is in the same group, the same message seen there within a minute (a mention of the bot, or the bot's own send) gives the bot group that group's name, and follows its renames. A message in a bot chat names its sender by the name Zalo's update gives (`senderDisplayName`); bot-scoped ids are never looked up on the personal account. `zalo_search_threads` finds bot conversations by name.
- **Follow-ups.** The Bot API gives no reply or quote data, so a message that calls nobody (no trigger, `@agent` or `#word`) goes back to the agent that last answered that person in that chat (in a group, the sender of the message it answered: its `forMsgId`, else the chat's last sender) within the bot's `followUpMinutes`, before the routes table and the bot's handler: `route.by: "followUp"`. An explicit call still wins; past the window the usual order applies; an agent turned off hands it on as any message for it (the Companion first, `by: "fallback"`, `calledBy: "followUp"`). Kept in memory only (who answered whom, and when; no content).
- **The bot's replies in the account's own chats.** When the account owner writes to the bot from this very account, each reply of the bot also arrives in the account's personal chats, as a message from the bot. Such a message (a direct one whose sender carries the bot's `name`, or with none set a name starting "Bot ", with the text the bot sent in the last minute) is stored but not handed to the agents as a new message; its sender is known as the bot's from then on (until the daemon restarts).
- **Sends.** `zalo_send_message` with a `zb:` threadId goes to the bot: `text` (Markdown and the tags `{red}x{/red}`, unless `format: "plain"`, converted here as for the account's own messages and sent with `text_styles`, never `parse_mode`; over 2000 characters as Zalo counts them, UTF-16 units, it is split into several messages, never inside an emoji), `files`/`filePath` (JPEG/PNG/WebP by `sendPhoto` with the text as caption, or, since a caption has no styles, a styled text before it as its own message; `.aac` by `sendVoice`, other accepted types by `sendFile`), `voiceUrl`, and `sticker` as a sticker id. Each send waits for its pacing turn, counts toward the month's quota and is stored with the agent that sent it. Refused before Zalo is asked: `BOT_UNSUPPORTED` (a quote, a mention, a link or contact card, a video, a bank card, a QR transfer, an urgency; any tool but the sends and reads), `BOT_NO_CONTACT` (nobody in that conversation wrote to the bot: Zalo lets a bot write only to people who wrote to it), `BOT_IDLE`, `BOT_QUOTA` (the month's quota is used up). From Zalo: 401 `BOT_TOKEN_INVALID`, 422 `BOT_NOT_ALLOWED`, 423 `BOT_CONTENT_REFUSED` (none retried), 429 `BOT_QUOTA` (no sends until the month turns), 403, 503 or no answer tried three times, then `BOT_UNAVAILABLE`.
- **Typing.** `zalo_conversation {action: "typing", threadId: "zb:…"}` shows the bot as typing in that conversation (`sendChatAction`), refused with `BOT_IDLE` like a send while the login is unhealthy; one try, not counted toward the quota. Its other actions are `BOT_UNSUPPORTED`.
- **Reads.** `zalo_get_messages`, `zalo_wait_for_message`, `zalo_mark_read`, `zalo_search_messages`, `zalo_view_media` and the conversation lists work on bot conversations; `zalo_get_history` reads the store only. `zalo_wait_for_message` on a bot conversation without `since` returns at once what waits there unread for the caller's `consumer`. A send reports the conversation's `threadType` (`group` for a bot group). `zalo_inbox route_test` on a `zb:` conversation decides as the live message would be (the mention left out, the bot's owner, handler and follow-up; no `senderId`: the bot's owner). `zalo_official` `bot me` on a bot linked to the account reads `getMe` through the account's bot store (`canJoinGroups`, `accountType`), and keeps the answer in its record.
- **Status and events.** `GET …/bots` gives each bot's `state` (`polling`, `webhook`, `idle` with its `reason`, `taken_over` with `reason: "another_app"`, `token_invalid`, `backoff`, `error`, `disabled`, `not_linked`, `not_configured`), `mode`, `handler`, `tokenState`, `lastEventAt`, `lastPullAt`, `webhook` (Zalo's verification outcome), `webhookCheckedAt` (the last `getWebhookInfo`), `appliedAt` (when this daemon last set the mode at Zalo), `takenOver` (`{at, host}` or null; `host` null when the webhook was removed), `quota {month, used, limit, state}`, `users` (people who wrote to it; Zalo's free plan: 50 a bot) and the effective `pacing`, with `defaults`. Each change of a bot's state is a `bot` event `{event: "bot", accountId, bot, state, previous, reason?, mode, tokenState, quota?, takenOver?, at}` (`takenOver` on the account's webhook only, with state `taken_over`; read the host from `GET …/bots`) on the account's webhook and the fleet controller's stream (`GET /zalo/admin/events`). The daemon's log has one line per stored bot message (its conversation and where it was handed: `agent <slug>` or the routes; never its text), and says each update it skipped or could not store: a repeat, one for a bot it does not run, one left queued while the bots are idle, one stored late (over 60 s); the event stream's `stream.lastPullAt` gives the last pull from the edge (webhook bots).

### 4. Webhook mode: the edge's event stream

Zalo posts each update to `webhookUrl` with `X-Bot-Api-Secret-Token`; your edge checks it, answers 2xx at once and queues the event per account. The engine pulls from `botEvents.url` with signed JSON POSTs (`Authorization: Bearer <secret>`, `X-Zalo-Signature: sha256=<HMAC of the body>`, the account's webhook signing secret, as its own webhook):

```
{"op": "pull", "accountId": "<ownId>", "after": "<event id>"|null, "waitSec": 25, "bots": ["shop"]}
   -> {"events": [{"id": "<event id>", "bot": "shop", "update": {event_name, message}}]}
{"op": "ack", "accountId": "<ownId>", "upTo": "<event id>"}
```

An event is acknowledged only once it is stored; one that was not (the login went unhealthy, the store failed) stays queued at the edge. To have an event handled at once, the edge calls the fleet controller's `POST /zalo/admin/accounts/<ownId>/bots/wake` after queuing it: a running daemon pulls now (`200`); a stopped one is started (`202`); `409 BOT_IDLE {reason}` when its login is unhealthy, it was kicked, or it was stopped on purpose (`reason: "stopped"`: the admin API's `stop`, held until its `start`) (the event waits; a bot event never takes an account back from another session, nor starts one stopped on purpose). A running daemon whose account is open elsewhere pulls it (`200`: notice-only).

## Limits of the Bot API

No message history, recall, edit, reactions, read receipts, quotes or buttons; groups are in beta (a bot added to a group receives only mentions of it and replies to its own messages). The `bot` commands store nothing of what a bot sends or receives (`bot poll` prints the updates and that is all); an account's daemon running the bot stores both (above).
