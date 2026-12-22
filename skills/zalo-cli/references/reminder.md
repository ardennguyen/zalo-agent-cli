# Reminders — `reminder` (6 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `create <threadId> <title> [-t 0\|1] [--time "YYYY-MM-DD HH:mm"] [--emoji <emoji>] [--repeat none\|daily\|weekly\|monthly]` | Create a reminder. `--time` defaults to now if omitted; also accepts ISO format. `--emoji` defaults to ⏰. `--repeat` defaults to `none`. |
| `list <threadId> [-t 0\|1] [-n, --count <n>] [-p, --page <n>]` | List reminders in a thread. With neither option every page is read, one request at a time (20 a page): a group's pages go by the last id of the page before and end at an empty page; a DM's go by page number and end at an empty or short page. `-n` and/or `-p` read that one page (20 a page, page 1, by default); a group's page 2 and later are reached by reading the pages before it first for their last id. |
| `info <reminderId>` | View a reminder's details (title, time, repeat, creator) — **group reminders only**. |
| `responses <reminderId>` | View who accepted/rejected a (group) reminder. |
| `edit <reminderId> <threadId> <title> [-t 0\|1] [--time ...] [--emoji ...] [--repeat ...]` | Edit an existing reminder; only the fields you pass are changed. |
| `remove <reminderId> <threadId> [-t 0\|1]` | Remove a reminder. |
