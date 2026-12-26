# Quick Messages — `quick-msg` (6 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `list` | List all saved quick messages. |
| `add <keyword> <title> [--photo <path>]` | Add a quick message (keyword shortcut → full text), with a picture if given. The shortcut takes 20 characters and the text 2,800, or the numbers Zalo gives the account (`account status` `limits`). How many an account may keep depends on its zBusiness package. |
| `update <itemId> [keyword] [title] [--photo <path>] [--remove-photo]` | Change a quick message. It is read first and what is not given is kept, its picture too; `--photo` puts a new picture in its place, `--remove-photo` takes the picture away. |
| `remove <itemIds...>` | Remove one or more quick messages. |
| `enable` / `disable` | Turn the quick-message feature on or off for the account, as Zalo's setting does (`setting/update` with `quickMessageStatus` 1 or 0; `profile settings` shows it as `quick-messages`). `--json`: `{success, enabled}`, the same reply as `zalo_quick_message` `enable` / `disable`. |
