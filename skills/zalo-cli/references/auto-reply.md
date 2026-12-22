# Auto-Reply — `auto-reply` (4 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `list` | List all auto-reply rules. |
| `create <content> [--enable/--no-enable] [--start <ms>] [--end <ms>] [--scope <n>] [--uids <ids...>]` | Create a rule. `--enable` defaults true; `--scope`: 0=all, 1=friends, 2=strangers (default 0); `--uids` names the users of a rule scoped to chosen people and is sent **only with `--scope 2` or `3`** (with any other scope it is dropped, and scope 2 or 3 without `--uids` sends an empty list); `--start`/`--end` are epoch-ms window bounds (default: from now until one year later). |
| `update <id> <content> [--enable/--no-enable] [--start <ms>] [--end <ms>] [--scope <n>] [--uids <ids...>]` | Update an existing rule (same flags as `create`; without `--enable`/`--no-enable` the rule is saved enabled, and the window and scope are reset to the defaults unless given). |
| `delete <id>` | Delete a rule. |
