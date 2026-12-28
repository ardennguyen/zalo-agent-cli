---
name: zalo-official
description: Use Zalo's official APIs through the zalo_official MCP tool - Official Account (OA) consultation messages, followers, tags, articles and OA group chats, ZBS template messages by phone number or user id, the Social API and the owner's Zalo Bot. Use it for anything about a Zalo OA, ZBS/ZNS-style template messages, or sending as a Zalo Bot, never for the personal account.
---

# Zalo official APIs (`zalo_official`)

These are Zalo's sanctioned APIs on the owner's official logins: the OA's OAuth token, the ZBS permissions of the same OA, a Social API app, and Zalo Bot tokens. They never touch the personal account, and the personal tools (`zalo_send_message`, …) never reach an OA or a bot API. Keep the two apart.

## Calling it

`zalo_official` runs one CLI command by its name:

```json
{"command": "oa msg text", "args": ["<user-id>", "Xin chào"], "options": {"oa-id": "shop"}}
```

- Omit `command` to list every command with its arguments, options and `fileArgs`. Do this first when unsure.
- `args`: positional arguments in order (ids as strings). `options`: by CLI flag name without dashes; a switch takes `true`.
- `--oa-id <id>` picks one of several stored OAs (default `default`); `--bot <name>` one of several Zalo Bots.
- Files: a command that takes a file names it in `fileArgs`, e.g. `{"file-path": {"fileId": "f_..."}}` for `oa upload image`; give `{fileId}`, `{url}` or `{data, name}` (a path only on the server's machine).
- Guarded commands (deletions, `oa purchase confirm-order` which charges money, `oa call consent-request` which Zalo charges per request) take `dryRun`, `confirm` and `ticket`; see the zalo-guarded-actions skill.
- A send that Zalo may charge for (a message more than 48 hours after the person's last interaction, a group message, any `zbs` send) carries `cost`. Tell the user before the first one; `dryRun: true` shows the cost and sends nothing.
- The logins are the owner's, on the CLI only: `oa login`, `oa setup`, `oa init`, `social setup`, `social login`, `bot login`, `bot webhook set`, and the long-running `oa listen`. If a call fails for a missing or expired login, tell him which command to run.

## Official Account (`oa …`)

- `oa msg text|image|gif|file|sticker|request-info|react|anonymous|user-quota`: consultation messages only (text up to 2000 characters). Zalo stopped transaction and promotion messages on the OA API; send those as ZBS templates.
- A user can be messaged only within Zalo's interaction window (error -230/-232: they have not interacted with the OA recently); otherwise reach them with ZBS (`zbs uid`, `zbs send`).
- Followers, tags, user fields (`oa follower …`, `oa tag …`, `oa userfield …`), articles (`oa article …`), OA group chats (`oa group …`), calls (`oa call …`), conversations and quota (`oa conv …`).
- Errors read `OA API error <code>: <message> (<meaning>). <what to do>`; follow the "what to do". An expired token is refreshed once by itself.

## ZBS template messages (`zbs …`)

- `zbs template list|detail|sample` to find a template and the data it needs.
- `zbs send <phone> <template-id> '<data-json>'` (phone as 84xxxxxxxxx or 0xxxxxxxxx; `--hash-phone`, `--dev`, `--rsa` variants), `zbs uid` by user id. These are paid messages: send only what the owner asked for.

## Social API and Zalo Bot

- `social …`: the profile of a user who logged in to the owner's app.
- `bot send <chat-id> <text>`, `bot send-photo`, `bot send-file`, `bot send-voice`, `bot poll`, `bot webhook info|delete|test`. Messages people send to the bot also arrive among the personal-account messages with `zb:` ids when the account has bots attached; answer those with `zalo_send_message` (see the zalo-messaging skill).
