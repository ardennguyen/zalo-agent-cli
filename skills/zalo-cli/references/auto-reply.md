# Auto-Reply — `auto-reply` (4 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `list` | List all auto-reply rules, as Zalo returns them, each with `audience`: whom it answers, in words (below). |
| `create <content> [--enable/--no-enable] [--start <ms>] [--end <ms>] [--scope <who>] [--uids <ids...>]` | Create a rule. `--enable` defaults true; `--scope` is a word or Zalo's number (below; default `all`, or `friends_include` when `--uids` is given); `--uids` takes at most 50 people; `--start`/`--end` are epoch-ms window bounds (default: from now until one year later). |
| `update <id> [content] [--enable/--no-enable] [--start <ms>] [--end <ms>] [--scope <who>] [--uids <ids...>]` | Change a rule. The rule is read first and **everything not given is kept**: text, on or off, window, days, audience. A rule that cannot be read is not changed. |
| `delete <id>` | Delete a rule. |

Whom a rule answers:

| `--scope` | Zalo's `scope` | Answers |
|---|---|---|
| `all` | 0 | everyone |
| `strangers` | 1 | only people who are not friends |
| `friends_include` | 2 | only the friends in `--uids` (required) |
| `friends_except` | 3 | every friend but those in `--uids` (required) |
| `friends` | 3, nobody left out | every friend (Zalo has no code of its own for this) |

`--uids` goes only with `friends_include` and `friends_except`; with any other scope the command is refused. Up to 4.2 the scopes were named wrongly (1 as friends, 2 as strangers), so a rule made for friends then answers strangers: check with `list`.
