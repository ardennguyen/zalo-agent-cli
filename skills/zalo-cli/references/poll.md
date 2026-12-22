# Polls — `poll` (7 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `create <groupId> <question> <options...> [--multi] [--add-options] [--anonymous] [--hide-preview] [--expire <minutes>]` | Create a poll in a group (min. 2 options; quote multi-word options). `--multi`=allow multiple choices, `--add-options`=members can add new options, `--anonymous`=hide voter identity, `--hide-preview`=hide results until the viewer has voted, `--expire <minutes>`=auto-close after N minutes. |
| `info <pollId>` | View poll question, status (open/closed), total votes, settings, and per-option vote counts. |
| `vote <pollId> <optionIds...>` | Vote for one or more option IDs (from `poll info`). |
| `unvote <pollId>` | Remove your vote (calls vote with an empty option list). |
| `add-option <pollId> <options...> [--vote]` | Add new option(s) to an existing poll; your existing votes are kept. `--vote` also votes for them immediately (on a single-choice poll this replaces your earlier vote). |
| `lock <pollId>` | Lock/close a poll — no further votes accepted. |
| `share <pollId>` | Share a poll (re-broadcast it). |
