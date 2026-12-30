# Profile — `profile` (14 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `me` | Show your own profile (name, ID, phone, gender, DOB, status, avatar). |
| `avatar [imagePath] [--url <url>] [--file-id <fileId>]` | Change your profile avatar: a path, an image downloaded from `--url` (public addresses only), or one stored with `file put` (`--file-id`). |
| `bio [text]` | View your bio if `text` omitted; otherwise update it, and verify by reading it back afterward (Zalo may not apply the change immediately or for all account types — a mismatch is reported, not silently swallowed). |
| `update [-n, --name <name>] [-d, --dob <YYYY-MM-DD>] [-g, --gender <0\|1>]` | Update name/DOB/gender. At least one flag required. The API requires all three fields on every call, so any omitted ones, and a business account's details, are sent back from your current profile. When the profile does not say your birthday or gender the change is refused and says which one to give; nothing is made up. |
| `settings` | View the 11 privacy settings `profile set` changes (see table below), the read-only ones (`stranger-messages`: `setting_show_stranger_msg_directly`, `two-factor`: `setting_2FA_status`, `quick-messages`: `quick_message_status`, switched with `quick-msg enable\|disable`), and with `--json` every other key Zalo sent, as it sent it. `--json`: `{settings: [{setting, key, label, value, meaning}], readOnly: [{setting, key, label, value, meaning, changeWith?}], other: {…}}`, the same reply as `zalo_profile` `settings`. |
| `avatars [-c, --count <n>] [-p, --page <n>]` | List your avatar gallery: every page (while Zalo says `hasMore`) unless `-c` or `-p` asks for one page (50 a page, page 1, by default). |
| `full-avatar <friendId>` | Get another user's full-size avatar URL. |
| `avatar-url <friendIds...>` | Get avatar URLs for one or more users in bulk. |
| `delete-avatar <photoIds...>` | Delete photo(s) from your avatar gallery. |
| `reuse-avatar <photoId>` | Re-apply a previous avatar from your gallery. |
| `set <setting> <value>` | Update one privacy setting — see table below for valid keys/values. |
| `active <on\|off>` | Set this session's **presence**, active or away (`updateActiveStatus`: ping / deactivate), as Zalo does when its window gains or loses focus. It does **not** hide your online status from others: that is the privacy setting `profile set online-status 0`. |
| `lang <vi\|en>` | Set the account language. |
| `lost-focus` | Tell Zalo this client moved to the background, as Zalo does when its window loses focus. |

**Privacy settings** (`profile set <setting> <value>`):

| Setting | Values |
|---------|--------|
| `online-status` | 0=hidden, 1=visible |
| `seen-status` | 0=hidden, 1=visible |
| `birthday` | 0=hidden, 1=full (day/month/year), 2=partial (day/month) |
| `receive-msg` | 1=everyone, 2=friends only |
| `accept-call` | 2=friends only, 3=everyone, 4=friends + contacted (an account may still hold the old 0 = friends only or 1 = friends + contacted: shown by name, not accepted here) |
| `add-by-phone` | 0=disabled, 1=enabled |
| `add-by-qr` | 0=disabled, 1=enabled |
| `add-by-group` | 0=disabled, 1=enabled |
| `add-by-card` | 0=disabled, 1=enabled (found through a shared contact card: `add_friend_via_contact`) |
| `recommend` | 0=disabled (hide from friend recommendations), 1=enabled |
| `focused-tabs` | 0=off (one list), 1=on (Focused and Other tabs). Read as `archived_chat_status`, written as `archivedChatStatus` |
