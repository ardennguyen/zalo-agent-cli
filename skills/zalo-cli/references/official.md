# Official Account — `oa`, ZBS — `zbs`, Social API — `social` and Zalo Bot — `bot` (official APIs, 109 commands: 70 `oa` + 18 `zbs` + 6 `social` + 15 `bot`)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

Every option, the webhook events and the error codes: [oa-command-reference.md](oa-command-reference.md).


Completely independent from the personal (unofficial-API) account: separate OAuth credentials, separate storage (`~/.zalo-agent/oa-credentials.json`, note: **no `-cli` suffix** — different directory from personal `~/.zalo-agent-cli/`), no unofficial-API disclaimer shown. `zbs` uses the same OA token and credentials as `oa`. Multi-OA supported everywhere via `--oa-id <id>` (default: `"default"`); every command below takes it. The access token goes in the `access_token` header; an expired token (`-216`/`-220`, ZBS `-124`) is refreshed once under a file lock and the call retried once. A Zalo error prints `OA API error <code>: <Zalo's message> (<meaning from Zalo's error table>). <What to do>` and exits 1; a non-2xx or non-JSON answer is `http_<status>`. Webhook events, the error table, ZBS permissions and examples: [`oa-command-reference.md`](oa-command-reference.md).

**Guarded** (`-y, --yes` to act — without it nothing is sent, exit 2; `--dry-run` to preview): `follower delete-info`, `userfield delete`, `tag remove`, `purchase confirm-order`, `call consent-request` (each request is charged), `article remove`, `group remove-members`, `group delete`. A JSON argument or option (`--data`, `<json>`, an article, a template, `template_data`) is inline JSON (starting with `{` or `[`), `@file`, or the path of a JSON file.

**Removed in 3.0.0:** `oa store …` (Zalo Shop is not in Zalo's current OA docs), `oa menu` (no documented API), `oa msg list` (the list template exists only on the shut-down v2 message API), `oa msg status` (→ `zbs status`), and `-m, --msg-type transaction|promotion` (Zalo stopped them on the OA API on 01/03/2026 → `zbs send` / `zbs uid`).

## Auth & Setup

| Command | Description |
|---------|-------------|
| `login --app-id <id> [--secret <key>] [-p, --port <port>] [--callback-host <host>] [--oa-id <id>] [--timeout <seconds>]` | OAuth v4 login with PKCE: a fresh `code_verifier`, the permission URL with `code_challenge` and `state`, the code exchanged with `code_verifier`. The app secret: `--secret`, else `ZALO_OA_APP_SECRET`, else a prompt that does not echo (on a terminal); a flag shows in the process list. Opens a browser (also on Windows) and starts a local callback server on `127.0.0.1` (default port 3456). `--callback-host <host>` switches to VPS/headless mode: binds `0.0.0.0`, skips the browser (prints the URL to open elsewhere), and uses that host for the redirect URI. Only this login's answer ends it: a callback with another `state`, or with no code and no matching `state`, gets 400 and the login keeps waiting; a callback without `state` is still taken (Zalo's OA docs' example has none). `--timeout` default 300 s (10–3600), cleared as soon as the login finishes; the token request gives up after 30 s. Saves `accessToken`, `refreshToken`, `expiresIn`, `expiresAt`. |
| `refresh [--oa-id <id>]` | Refresh the access token with the stored refresh token. The refresh token is single use (3 months) and the old access token stops at once, so the refresh is serialized under a file lock and the new pair saved before use. |
| `setup <access-token> [--oa-id <id>]` | Manually set an access token, bypassing OAuth (no refresh possible). |
| `whoami [--oa-id <id>]` | The OA's profile (`v2.0/oa/getoa`): name, ID, alias, description, verification (`is_verified`), type (`oa_type`), category (`cate_name`), followers, package (`package_name`, valid through `package_valid_through_date`), auto-renew date, linked ZCA. `-224`: the package does not include a feature; `-221`: the OA must be verified. |
| `init [--oa-id <id>] [--app-id <id>] [--secret <key>] [--tunnel ngrok\|cloudflared\|none] [--webhook-url <url>] [--verify-file <path>] [--verify-meta <tag>] [--oa-secret <key>] [-p, --port <port>] [--skip-webhook] [--skip-login]` | **Guided setup wizard** — works both interactively (human, prompts at each step) and non-interactively (agent mode, triggered automatically whenever `--app-id` is passed). Walks through: (1) save app-id/secret (the secret from `--secret`, else `ZALO_OA_APP_SECRET`, else asked at a prompt that does not echo), offering to reuse existing saved creds; (2) OAuth login (the same PKCE flow as `login`, callback on 127.0.0.1; skippable with `--skip-login`, or auto-skipped in agent mode if a token is already saved) and profile verification; (3) an interactive-only prerequisite checklist (callback URL, API enablement, permissions at developers.zalo.me); (4) webhook exposure — `--skip-webhook` skips entirely; `--webhook-url` saves a pre-existing URL (VPS/n8n/etc.; `--verify-file`/`--verify-meta` save the domain verification Zalo gives, which the wizard's listener then serves unchanged); otherwise picks a tunnel type (interactively prompted 1-5, or `--tunnel` non-interactively, defaulting to `ngrok` in agent mode) among **ngrok**, **cloudflared**, **none**, plus two interactive-only paths (`n8n`, `own server`) that just prompt for a URL to save. For ngrok/cloudflared it checks the CLI tool is installed, starts a local webhook listener on `-p/--port` (default 3000) that checks event signatures when `--oa-secret` is given (body capped at 1 MB), starts the tunnel, and saves the resulting `<tunnelUrl>/webhook` as the webhook URL; (5) prints a quick-reference summary (JSON in `--json` mode). |

## Messaging — `oa msg`, `oa upload`, `oa conv`, `oa quota`

Consultation (CS) messages only (`v3.0/oa/message/cs`); transaction and promotion messages moved to `zbs`. Text and captions ≤ 2000 characters.

| Command | Description |
|---------|-------------|
| `msg text <user-id> <text> [--quote <message-id>]` | Send a CS text, optionally quoting a message (a `message_id` from a webhook or `oa conv`). |
| `msg image <user-id> [--url <url>] [--attachment-id <id>] [--file <path>] [--caption <text>]` | Send a CS image (jpg/png ≤ 1 MB) by URL, attachment id (`upload image`), or a local file uploaded first. |
| `msg gif <user-id> [--url <url>] [--attachment-id <id>] [--file <path>] --width <px> --height <px> [--caption <text>]` | Send a CS GIF (≤ 5 MB); width and height are required by Zalo. |
| `msg file <user-id> [--token <token>] [--file <path>]` | Send a CS file (PDF/DOC/DOCX/CSV ≤ 5 MB) by upload token, or a local file uploaded first. |
| `msg sticker <user-id> <sticker-id>` | Send a CS sticker (id from stickers.zaloapp.com). |
| `msg request-info <user-id> --title <text> --subtitle <text> --image-url <url>` | Ask a follower to share their information (`request_user_info`; title ≤ 100, subtitle ≤ 500). |
| `msg react <user-id> <message-id> <reaction>` | React as the OA: `:>` `--b` `:-((` `/-strong` `/-heart` `:-h` `:o` `/-remove`, or `like`, `heart`, `remove` (takes the reaction back); at most 50 per message. |
| `msg anonymous <anonymous-id> --conversation <id> [--text <t>] [--image <url\|path>] [--attachment-id <id>] [--file <path>] [--file-token <token>] [--sticker <id>]` | Message an anonymous user in the conversation from their webhook event; exactly one content option. |
| `msg user-quota <user-id>` | A user's last interaction with the OA and the messages left for them. |
| `upload image <file-path>` | Upload jpg/png ≤ 1 MB → `attachment_id`. Uploads are kept 7 days; 5000 upload requests a month. |
| `upload file <file-path>` | Upload PDF/DOC/DOCX/CSV ≤ 5 MB → `token`. |
| `upload gif <file-path>` | Upload a GIF ≤ 5 MB → `attachment_id`. |
| `conv recent [--offset <n>] [--count <n>] [--all] [--max <n>]` | The OA's most recent messages (offset 0 = newest, default 0; count 1–10, default 10; `--all` walks every page, `--max` stops after n). |
| `conv history <user-id> [--offset <n>] [--count <n>] [--all] [--max <n>]` | Messages between the OA and one user (same paging). |
| `quota [--owner OA\|APP] [--product cs\|transaction] [--type sub_quota\|purchase_quota\|reward_quota]` | The OA's message quota by owner (default `OA`), product and source. |

## Users — `oa follower`, `oa userfield`, `oa tag`, `oa form`, `oa purchase`

| Command | Description |
|---------|-------------|
| `follower info <user-id>` | A user's details: name, alias, follow status, last interaction, tags, shared info. |
| `follower list [--offset <n>] [--count <n>] [--tag <name>] [--last-interaction <period>] [--followers-only] [--non-followers] [--all]` | List user ids (offset 0–9951, default 0; count 1–50, default 50; at most 10,000 users). `--last-interaction`: `TODAY`, `YESTERDAY`, `L7D`, `L30D` or `YYYY_MM_DD:YYYY_MM_DD`. `--all` walks every page. |
| `follower update <user-id> [--name] [--phone] [--address] [--city-id] [--district-id] [--dob <dd/MM/yyyy>] [--alias] [--external-id] [--data <json>]` | Update what the OA stores about a user: `shared_info` fields by name (`--dob` from 01/01/1970; city/district are Vietnam administrative unit codes), `user_alias`, `user_external_id`. `--data` gives the body as JSON; flags override it. |
| `follower delete-info <user-id> [-y] [--dry-run]` | **Guarded.** Delete what the OA stores about a user (the Zalo account is not changed). |
| `follower custom-info <user-id> [--fields <keys>]` | A user's custom info (every value comes back as a string). |
| `follower custom-update <user-id> <json>` | Update custom info: `name`, `phone`, `user_dob`, `gender` (`Nam`\|`Nữ`\|`Khác`), `full_address {user_city_id, user_ward_id, user_address}`, `user_external_id`, `custom_info {<key>: value}`. |
| `userfield list [--type system\|oa_custom] [--fields <keys>]` | List the user field definitions. |
| `userfield create <key> <name> [--type <data-type>] [--description] [--status active\|inactive] [--format <f>] [--table-fields <json>]` | Create a custom field; types `boolean`, `number`, `text`, `datetime`, `table`, `email`, `phone`, `url`; a table has ≤ 5 columns. Key and type cannot change afterwards. |
| `userfield update <key> [--name] [--description] [--status] [--format] [--table-fields <json>]` | Update a field (table columns can only be added). |
| `userfield delete <key> [-y] [--dry-run]` | **Guarded.** Delete a custom field and every user's value in it. |
| `tag list` | The OA's tags. |
| `tag assign <user-id> <tag-name>` | Tag a user (a new tag is created). |
| `tag untag <user-id> <tag-name>` | Remove a tag from one user. |
| `tag remove <tag-name> [-y] [--dry-run]` | **Guarded.** Delete a tag, untagging every user. |
| `form get <form-id> [--from <time>] [--to <time>] [--offset <n>] [--limit <n>] [--all]` | A Zalo Ads form's questions and responses in a window of at most 30 days (Unix seconds or a date); limit 1–200, default 200. |
| `purchase create-order [--product-id <id> \| --redeem-code <code>] [--voucher <code>] [--beneficiary OA\|APP]` | Create an order (nothing charged, so not guarded): the price and a one-time token valid 5 minutes; orders from 00:01 to 23:54. Beneficiary default `OA`. |
| `purchase confirm-order <order-id> <verified-token> [-y] [--dry-run]` | **Guarded.** Pay the order: the ZCA account is charged. |

## Articles — `oa article`

| Command | Description |
|---------|-------------|
| `article create <article-json> [--no-wait] [--timeout <s>] [--interval <s>]` | Create an article (`type: normal`) or video post (`type: video`) from JSON (inline or `@file`), then wait (default 60 s, checking every 2 s) for the article id; `--no-wait` prints Zalo's token. |
| `article verify <token>` | Resolve a create/update token to the article id (fails while Zalo is processing). |
| `article update <article-id> <article-json> [--no-wait] [--timeout <s>] [--interval <s>]` | Update an article or video post (the whole body), then wait. |
| `article remove <article-id> [-y] [--dry-run]` | **Guarded.** Delete an article or video post. |
| `article list [--type normal\|video] [--offset <n>] [--limit <n>] [--all]` | List articles or video posts (type default `normal`, offset 0, limit 10). |
| `article detail <article-id>` | One article or video post. |
| `article video-upload <file> [--wait] [--timeout <s>] [--interval <s>]` | Upload a video (mp4/avi ≤ 50 MB); prints the token; `--wait` (default 300 s, every 5 s) prints the `video_id`. |
| `article video-status <token>` | Processing status: 1 ready, 3 processing, 4 failed, … |

## Group chats — `oa group` (GMF; verified OA on Advanced or Premium)

Paging options: `--offset <n>` (default 0), `--count <n>` (default 5, Zalo's default), `--all` on `pending`, `members`, `list`. `<user-ids>` are comma-separated.

| Command | Description |
|---------|-------------|
| `group create <name> --asset-id <id> --members <user-ids> [--description <text>]` | Create a group chat (1–99 members, at least one an admin of the OA). |
| `group info <group-id>` | A group's info, package and settings. |
| `group update <group-id> [--name] [--avatar <url>] [--description] [--lock-send-msg on\|off] [--join-approval on\|off] [--msg-history on\|off] [--link-join on\|off]` | Change only the fields given. |
| `group avatar <group-id> <image-url>` | Change the avatar. |
| `group update-asset <group-id> <asset-id>` | Attach a GMF asset: renew or raise the member limit. |
| `group invite <group-id> <user-ids>` | Invite followers or users who interacted in the past 7 days. |
| `group pending <group-id>` / `accept` / `reject <group-id> <user-ids>` | Users waiting to join; approve; refuse. |
| `group members <group-id>` | Members (the OA is listed by `oa_id`). |
| `group add-admins` / `remove-admins <group-id> <user-ids>` | Give or take deputy admin. |
| `group remove-members <group-id> <user-ids> [-y] [--dry-run]` | **Guarded.** Remove members. |
| `group delete <group-id> [-y] [--dry-run]` | **Guarded.** Dissolve a group for every member. |
| `group list` / `recent` / `history <group-id>` | The OA's groups; latest group messages; one group's messages, newest first. |
| `group send <group-id> [text] [--mention <user-ids>] [--mention-all] [--image-url <url>] [--attachment-id <id>] [--gif --width <px> --height <px>] [--file-token <token>] [--sticker <id>]` | Send text (default), mentions, an image (text is the required caption), a file or a sticker. |
| `group quota [--owner OA\|APP] [--product gmf10\|gmf50\|gmf100] [--quota-type <type>]` | The OA's GMF assets (owner default `OA`). |

## Voice calls — `oa call`

| Command | Description |
|---------|-------------|
| `call consent-request <phone> --reason <code> [--type audio\|video\|audio_and_video] [-y] [--dry-run]` | **Guarded** (each request costs 440 VND, per Zalo's OA docs). Ask a user, by phone number, for permission to call (charged per request; 24 h to answer; an approval lasts 30 days). Reasons 101, 103, 105, 106, 107. Type default `audio`. |
| `call consent-check <phone>` | Whether the user allowed the OA to call. |
| `call outbound <user-id> --agent <agent-id> [--type <type>]` | A link and QR code for the OA to call a user. |
| `call inbound [--branch <id>] [--agent <id>] [--type <type>]` | A link and QR code for a user to call the OA. |
| `call mcc-info` | The call center's agents and branches. |

## Webhook Listener — `oa listen`

| Command | Description |
|---------|-------------|
| `listen [-p, --port <port>] [-s, --secret <key>] [--no-verify] [-e, --events <list>] [--path <path>] [--app-id <id>] [--verify-file <path>] [--verify-meta <tag>]` | Start a local HTTP webhook server for OA and ZBS events. `-p/--port` default 3000. `-s/--secret` (the OA Secret Key from the app's Webhook settings) checks each event's `X-ZEvent-Signature` as Zalo's docs define it: `sha256(app_id + body + timestamp + OA secret key)` in hex — a plain SHA-256 over the concatenation, not an HMAC — compared in constant time; a bad or missing signature gets 401. Three documented events carry no `app_id` in their body (`extension_purchased`, `change_template_quality`, `change_oa_daily_quota`): for them the app id from `--app-id`, or else the one `oa setup`/`oa init` saved, is used. A warning is printed if no secret is given; `--no-verify` disables the check even with a secret set. `-e/--events` filters to a comma-separated subset (default `all`) of the 79 events Zalo's OA and ZBS docs give (listed in `oa-command-reference.md`, source `OA_WEBHOOK_EVENTS` in `src/commands/oa-listen.js`); a name Zalo does not document prints a warning at start. `follow`/`unfollow` name the user by `follower.id`. The listener **answers 200 as soon as an event is accepted**, before printing it — Zalo wants it within 2 seconds, redelivers, and eventually disables the webhook — and a redelivery (Zalo's `num_retry` header) is flagged as such, `_num_retry` in `--json`. `--path` changes the webhook URL path (default `/webhook`). Domain verification serves what Zalo gives, never a made-up page: `--verify-file <path>` serves the HTML file downloaded from the app's "Xác thực domain" page, unchanged, at its own name (under any path, for URL-prefix verification); `--verify-meta '<meta …>'` puts the tag Zalo shows in the head of `/` (and of any path ending in `/`). The DNS TXT method needs neither. A GET with `hub.challenge` is echoed back — this listener's own convenience for tools that probe webhooks that way, not part of Zalo's webhook. Body size capped at 1 MB. |

## ZBS Template Message — `zbs`

Uses the OA's token (`oa login`). Each area needs a permission the OA grants the app: templates/`upload-image` — manage message templates (create, update, uploads also asset management); phone-number sends, `rsa-key`, `journey`, `status`, `quota`, `quality` — send messages by phone number; `uid` — the OA messaging permission.

| Command | Description |
|---------|-------------|
| `template list [--status enable\|pending\|reject\|disable] [--mine] [--offset <n>] [--limit <n>] [--all]` | The OA's templates, newest first (offset 0, limit 1–100, default 100; `--mine` = created by this app). |
| `template detail <template-id>` | Status, tag, quality, prices, params and buttons. |
| `template sample <template-id>` | Params with sample values (a `template_data` to start from). |
| `template create <template-json> [--tracking-id <id>] [--no-check]` | Create a template from JSON (inline or a file path): `template_name`, `template_type`, `tag`, `layout`, `params`, `note`. Checked locally against Zalo's template rules first (`--no-check` skips); 100 a day. |
| `template update <template-id> <template-json> [--tracking-id <id>] [--no-check]` | Edit a template in REJECT status; it goes back to review. |
| `template rating <template-id> [--from <time>] [--to <time>] [--offset <n>] [--limit <n>] [--all]` | Ratings left through a service-rating template (times in ms or a date; `--to` default now; limit default 100). |
| `template quick-reply <template-id> [--from <time>] [--to <time>] [--limit <n>]` | Answers given through a quick-response template (limit default 100). |
| `upload-image <file> [--kind logo\|image]` | Upload a template image or logo (JPG/PNG ≤ 500 KB; 5,000 a month per app) → `media_id`; `--kind` also checks logo PNG 400×96 or image 16:9. |
| `send <phone> <template-id> <data-json> [--tracking-id <id>] [--hash-phone] [--dev] [--rsa] [--rsa-key <file>] [--encrypted] [--rsa-mgf1 sha1\|sha256] [--sending-mode 1\|3]` | Send by phone number (`84xxxxxxxxx` or `0xxxxxxxxx`); `<data-json>` is `template_data`, inline or a file path; tracking id (≤ 48 letters/digits/`_`/`-`) generated if absent. Modes: plain (default), `--hash-phone` (SHA-256 of the number, or a 64-hex digest as `<phone>`), `--dev` (development mode, admins only), `--rsa` (number and values encrypted with the OA's RSA public key: `--rsa-key` file or fetched; `--encrypted` if already ciphertexts; MGF1 default `sha1`). `--sending-mode 3` (over quota) for whitelisted OAs, tag 3, plain mode only. |
| `rsa-key create` / `rsa-key get` | Create the OA's RSA key pair (fails if one exists) / print the public key (Base64). |
| `journey token <phone> [--type <type>]` | A journey token for a recipient: `token_logistics_7` (Zalo's default), `token_logistics_30`, `token_coach_bus_7`, `token_coach_bus_30`. |
| `journey check <journey-token>` | A token's type, creation and expiry. |
| `journey send <phone> <template-id> <data-json> --token <journey-token>` | Send a journey template with its token (same type). |
| `uid <user-id> <template-id> <data-json>` | Send a template message to a user id of the OA (custom, rating, payment-request and voucher templates created since 10/12/2025). |
| `status <message-id> [--phone <phone>]` | Delivery status of a message sent by phone number. |
| `quota` | The OA's quota for phone-number messages: daily, and monthly promotion. |
| `quality` | The OA's sending quality: last 48 hours and last 7 days. |

## Social API — `social`

A Zalo user logs in to **your app** and the app reads that user's app-scoped ID, name and avatar (Zalo's Social API: OAuth v4 with PKCE and `state`, then `graph.zalo.me`). Independent from the personal account and from the OA: its own app login per `--profile` (default `default`) in `~/.zalo-agent/social-credentials.json` (0600). The app's callback URL (developers.zalo.me → the app → Đăng nhập → Web) must be `http://localhost:<port>/callback` or `<callback-host>/callback`. Every call carries `appsecret_proof`. The access token lasts 1 hour and renews itself (once, on error 452, serialized); the login lasts at most 30 days, because a refreshed token keeps what was left of the one it replaced. A Zalo error prints `Social API error <code>: <message> (<meaning from the Social docs' table>)`; `-501` means the call came from an IP outside Vietnam. Not an MCP tool.

| Command | Description |
|---------|-------------|
| `setup --app-id <id> [--secret <key>] [--profile <name>]` | Save the app's ID and secret key. The secret: `--secret`, else `ZALO_SOCIAL_APP_SECRET`, else a prompt that does not echo (on a terminal). |
| `login [--app-id <id>] [--secret <key>] [-p, --port <port>] [--callback-host <host>] [--dpop] [--timeout <seconds>] [--profile <name>]` | Open Zalo's permission page (`oauth.zaloapp.com/v4/permission`, PKCE and `state`), wait for the callback on 127.0.0.1 (0.0.0.0 with `--callback-host`), check `state` (required: a callback without it, or with another, gets 400 and the login keeps waiting), exchange the code with the verifier, save the tokens, then show the user. The secret: `--secret`, else `ZALO_SOCIAL_APP_SECRET`, else the saved one. Port default 3457; `--timeout` default 300 s (10–3600). `--dpop` binds the tokens to a new P-256 key pair (DPoP, ES256): every later call and refresh carries a proof signed with it (with a random `jti`), so a stolen token is useless on its own. |
| `refresh [--profile <name>]` | Renew the access token now (the refresh token is single use; serialized under a lock). Refused, with nothing sent, once the 30-day login ended. |
| `me [--fields <list>] [--picture small\|normal\|large] [--profile <name>]` | `GET graph.zalo.me/v2.0/me`: `id` (this app's ID for the user, not usable by other apps), `name`, `picture` (smallest unless `--picture`), and `is_sensitive` when asked (a user the law requires special handling for). Other fields are refused before any request. |
| `status [--profile <name>]` | Whether a user is logged in, when the access token and the login end, DPoP on or off. Never shows a token. |
| `logout [--profile <name>]` | Forget the user's tokens and DPoP key on this machine; the app's ID and secret stay. |

## Zalo Bot — `bot`

A Zalo Bot (Zalo's official Bot API, `bot-api.zaloplatforms.com`, docs at bot.zapps.me) is a separate "Bot …" account made inside Zalo; its token reaches its maker as a Zalo message. Several bots are stored by name (`--bot <name>`; with one stored it is used, with several `--bot` is required) in `~/.zalo-agent/bots/bots.json` (the official folder, moved with `--oa-dir` / `ZALO_OA_DIR`), **sealed** by the key layer under the folder's own keyring. No command prints a token (only `tokenHint`, the last four characters); the token is in the Bot API's URL path, so no request URL is ever printed and every error message has tokens removed. `ZALO_BOT_API_BASE` points the client at another base (https, or http on a loopback host). Each send counts toward the bot's monthly quota (free plan: 3,000 messages, 50 users per bot, 3 bots per Zalo account). Errors carry Zalo's code: 401 token invalid (log in again), 422 the bot may not message this chat, 423 forbidden words, 429 monthly quota used up, 503 maintenance. Every reply is JSON with `--json` (`{ok, bot, …}`; a send adds `chatId` and Zalo's `result {message_id, date}`). Over MCP, `zalo_official` runs every `bot` command except `login` and `webhook set`. Full guide: `docs/zalo-bot.md`.

| Command | Description |
|---------|-------------|
| `login [--bot <name>] [--token-stdin] [--no-check]` | Store a bot's token under a name (default `default`), checked with `getMe` first (`--no-check` skips it). The token: `ZALO_BOT_TOKEN`, else standard input with `--token-stdin`, else a prompt that does not echo; never a flag. Logging in again under a name replaces its token. CLI only. |
| `list` | The stored bots: `bot`, `botId`, `name`, `accountType`, `canJoinGroups`, `tokenHint` (last 4 characters), `webhookUrl`, `webhookSecretHint`. Never a token. |
| `logout [--bot <name>]` | Forget a bot's token on this machine (Zalo keeps the bot and its webhook). |
| `me [--bot <name>]` | `getMe`: `id`, `account_name`, `account_type`, `can_join_groups`. |
| `send <chat-id> <text> [--parse-mode markdown\|html] [--text-styles <json>] [--bot <name>]` | `sendMessage`: 1-2000 characters; `--text-styles` is `[{start, len, st}]` (inline JSON or a file), ignored by Zalo when `--parse-mode` is given. |
| `send-photo <chat-id> <file> [--caption <text>] [--bot <name>]` | `sendPhoto`: a JPEG/PNG/WebP file (multipart field `photo`, at most 10 MB) or a public https URL (at most 2 MB). Caption at most 2000. |
| `send-file <chat-id> <file> [--name <file-name>] [--caption <text>] [--bot <name>]` | `sendFile`: a file (field `file`, at most 50 MB) or an https URL (`file_url`, at most 20 MB) of the types Zalo lists (office, pdf, txt/csv, zip/rar/7z/gz, images, mp3/m4a/aac/wav/mp4/mov); `--name` (`file_name`, at most 255) must keep the file's extension. |
| `send-voice <chat-id> <file> [--bot <name>]` | `sendVoice`: AAC only (`.aac`, field `voice`, at most 16 MB) or an https URL ending in `.aac` (`voice_url`); no caption. |
| `send-sticker <chat-id> <sticker-id> [--bot <name>]` | `sendSticker`: a sticker id from Zalo's sticker site. |
| `typing <chat-id> [--action <action>] [--bot <name>]` | `sendChatAction`; `--action` default `typing` (`upload_photo` is listed by Zalo as coming). |
| `poll [--timeout <seconds>] [--bot <name>]` | `getUpdates` long poll, `--timeout` 1-50, default 30 (Zalo's default; its gateway ends a wait of about 60 s or more with HTTP 504). Replies `{ok, bot, updates: [...]}`; no event within the wait (Zalo's 408, or its gateway's 504/502) is `[]`. Works only while no webhook is set. Zalo keeps no queue: an event sent while no poll is open is lost, so polling is for development and tests; use a webhook in production. |
| `webhook set <url> [--secret-stdin] [--bot <name>]` | `setWebhook`: a public https URL (not localhost or a private address). The secret (8-256 characters, sent by Zalo in `X-Bot-Api-Secret-Token`): `ZALO_BOT_WEBHOOK_SECRET`, else standard input with `--secret-stdin`, else a new 48-character one, shown once (`secretToken`). Replies Zalo's `verification {ok, url, outcome, hint}`. CLI only. |
| `webhook delete [--bot <name>]` | `deleteWebhook` (polling works again). Replies `{ok, bot, removed, result}`; none set (Zalo's 400) is `removed: false`, not a failure. |
| `webhook info [--bot <name>]` | `getWebhookInfo`: `url`, `updated_at`; none set (Zalo's 404) is `url: null`, not a failure. |
| `webhook test [--bot <name>]` | `testWebhook`: Zalo calls the webhook now; `outcome` `webhook.ok`, `webhook.http.403\|404\|5xx\|other`, `webhook.err.tls\|unreachable`. A daily limit per bot (426). |
