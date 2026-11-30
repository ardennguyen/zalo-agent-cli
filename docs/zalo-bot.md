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
| `bot send <chat-id> <text> [--parse-mode markdown\|html] [--text-styles <json>]` | `sendMessage` | Text, 1-2000 characters |
| `bot send-photo <chat-id> <file> [--caption <text>]` | `sendPhoto` | JPEG/PNG/WebP file (at most 10 MB) or https URL (at most 2 MB) |
| `bot send-file <chat-id> <file> [--name <file-name>] [--caption <text>]` | `sendFile` | A file of the types Zalo lists, at most 50 MB (URL: 20 MB) |
| `bot send-voice <chat-id> <file>` | `sendVoice` | AAC (`.aac`) only, at most 16 MB, no caption |
| `bot send-sticker <chat-id> <sticker-id>` | `sendSticker` | A sticker id from Zalo's sticker site |
| `bot typing <chat-id> [--action typing]` | `sendChatAction` | Show the bot as typing |
| `bot poll [--timeout <seconds>]` | `getUpdates` | Wait for updates (Default: 30 s, Zalo's own default) |
| `bot webhook set <url> [--secret-stdin]` | `setWebhook` | Set the webhook (CLI only) |
| `bot webhook delete` | `deleteWebhook` | Remove the webhook (polling works again) |
| `bot webhook info` | `getWebhookInfo` | `url`, `updated_at` |
| `bot webhook test` | `testWebhook` | Zalo calls the webhook now and reports the outcome |

Every command takes `--bot <name>` and the global `--json`. A `<file>` is a local path (uploaded as `multipart/form-data`) or a public `https://` URL (Zalo fetches it). Each send counts toward the bot's monthly quota.

Checked before anything is sent, as Zalo's docs give them: text 1-2000 characters, captions at most 2000, `file_name` at most 255 with an extension that matches the file, the accepted file types and sizes, an `https` URL, `.aac` for voice, a webhook URL that is public `https` (not localhost or a private address), a webhook secret of 8-256 characters, `--timeout` 1-600.

## JSON replies

| Command | `--json` reply |
|---|---|
| `bot login` | `{ok, bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt, replaced, checked}` |
| `bot list` | `[{bot, botId, name, accountType, canJoinGroups, tokenHint, webhookUrl, webhookSecretHint, addedAt, updatedAt}]` |
| `bot logout` | `{ok, bot, removed}` |
| `bot me`, `bot webhook delete\|info\|test` | `{ok, bot, result}` (`result` is Zalo's) |
| `bot send`, `send-photo`, `send-file`, `send-voice`, `send-sticker` | `{ok, bot, chatId, result: {message_id, date, …}}` |
| `bot typing` | `{ok, bot, chatId, action, result}` |
| `bot poll` | `{ok, bot, updates: [ … ]}` (Zalo's update objects; none within the wait: `[]`) |
| `bot webhook set` | `{ok, bot, result: {url, updated_at, verification}, secretHint, secretGenerated, secretToken?}` |
| any failure | `{"error": "…"}`, exit code 1 |

`tokenHint` and `secretHint` show the last four characters (`…a1b2`).

## Receiving: polling or a webhook

Zalo offers two ways, and they exclude each other: `getUpdates` does not work while a webhook is set (`bot webhook delete` first). Zalo advises polling for local runs and tests, and a webhook in production so no event is missed.

- **Polling** — `bot poll` makes one long-poll call and prints what Zalo returns. A wait with no event (Zalo's 408) is an empty list, not an error.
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
| 400 | Bad request | not retried |
| 401 | The token is invalid or was reset | log in again: `bot login --bot <name>` |
| 403 | Zalo's system error | try again later |
| 404 | No such method | — |
| 408 | `getUpdates` saw no event | `bot poll` returns `[]` |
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

## Limits of the Bot API

No message history, recall, edit, reactions, read receipts, quotes or buttons; groups are in beta (a bot added to a group receives only mentions of it and replies to its own messages). The engine stores nothing of what a bot sends or receives: `bot poll` prints the updates and that is all.
