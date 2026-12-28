---
name: zalo-account-settings
description: Change the Zalo account's own profile and business features with the zalo_* MCP tools - zalo_profile (avatar, bio, name, privacy settings, devices, storage usage), zalo_auto_reply, zalo_quick_message, zalo_catalog (Zalo Shop products), zalo_bank (saved bank accounts), zalo_sticker and zalo_link. Use it when the owner asks to update the account itself rather than write in a chat.
---

# The account's own profile and features

Everyone who sees the account sees what changes here. Change it only when the owner asks. Each tool takes an `action` (the CLI subcommand with `_` for `-`); guarded actions take `dryRun` / `confirm` / `ticket` (see the zalo-guarded-actions skill).

## Profile: `zalo_profile`

Read the profile itself with `zalo_lookup_user` `{self: true}`.

| Action | Does |
|---|---|
| `avatar` | set the avatar from `file` (`{fileId}`, `{url}`, `{data, name}`) or `filePath` on the server's machine |
| `bio` | read it, or set it to `bio` |
| `update` | `name`, `dob` (YYYY-MM-DD), `gender` |
| `settings` / `set` | list the privacy settings with their values / set one: `setting`, `value` |
| `avatars`, `full_avatar`, `avatar_url` | the gallery, a user's full-size avatar, several users' avatar URLs |
| `delete_avatar` (guarded), `reuse_avatar` | gallery photos by `photoIds` / `photoId` |
| `active` | this session's presence, active or away (not the online-status privacy setting, which is `set` `online-status`) |
| `lang` | vi or en |
| `devices` | the phone and the devices linked to the account |
| `usage` | read-only: storage on the server, quota, retention and level |
| `presence_resume` (guarded) | after a `YIELDED` refusal, take the account back, only when the user asks and has closed the other session |

## Auto-replies: `zalo_auto_reply`

`list`, `create` (`content`, `enabled?`, `startTime?`, `endTime?` in epoch ms, `scope` `all`, `friends`, `strangers`, or `friends_include` / `friends_except` with `userIds`), `update` (`autoReplyId` and only what changes; the rest is kept), `delete` (guarded). A new rule with no window starts now and runs for a year. `list` says whom each rule answers in `audience`.

## Quick messages: `zalo_quick_message`

Saved texts the apps insert for `/keyword`: `list`, `add` (`keyword`, `title` = the text), `update` (`quickMessageId` and what changes; its picture stays unless `removePhoto`), `remove` (`quickMessageIds`, guarded), `enable` / `disable` the feature.

## Zalo Shop catalog: `zalo_catalog`

`list`, `create` / `rename` (`name`, `catalogId`), `delete` (guarded: the catalog and every product), `products`, `product` (`productId`), `add_product` / `update_product` (`name`, `price` as Zalo shows it, `description`, `photoUrls` up to five from `upload_photo`; an update keeps what is not given), `delete_product` (guarded), `upload_photo` (a `file`; returns its URL), `register` (turn the feature on or off).

## Bank accounts: `zalo_bank`

`banks` (supported banks with BIN; `query` filters), `accounts`, `add` / `update` (`bank`, `accountNumber`, `holderName`; `bankAccountId`), `remove` (guarded). To send a bank card or a VietQR transfer image, use `zalo_send_message` `bankCard` / `qrTransfer`.

## Stickers and links (read-only)

- `zalo_sticker` `search` (`keyword`; `details: true` adds category, type and picture), `packs`, `pack` (`packId`) and `detail` (`stickerIds`); `gifs` lists GIFs (trending, or by `keyword`). To send one, give `zalo_send_message` a `sticker` keyword, or a `gif` from that list.
- `zalo_link` `preview` (what Zalo would show for `url`) and `scan` (whether Zalo considers it safe).
