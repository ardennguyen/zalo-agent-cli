# Polls — `poll` (7 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

| Command | Description |
|---------|-------------|
| `create <groupId> <question> <options...> [--multi] [--add-options] [--anonymous] [--hide-preview] [--pin] [--expire <minutes>]` | Create a poll in a group (2 to 30 options of at most 120 characters, a question of at most 200, or the numbers Zalo gives the account; quote multi-word options). `--multi`=allow multiple choices, `--add-options`=members can add new options, `--anonymous`=hide voter identity, `--hide-preview`=hide results until the viewer has voted, `--pin`=pin it to the top of the group, `--expire <minutes>`=auto-close after N minutes. |
| `info <pollId> [--details]` | View poll question, status (open/closed), total votes, settings, and per-option vote counts. `--details` names everyone who voted (`voterNames` in `--json`: `userId`, `displayName`, `alias`, `zaloName`); an anonymous poll names nobody. |
| `vote <pollId> <optionIds...>` | Vote for one or more option IDs (from `poll info`). |
| `unvote <pollId>` | Remove your vote (calls vote with an empty option list). |
| `add-option <pollId> <options...> [--vote]` | Add new option(s), each at most 120 characters, to an existing poll; your existing votes are kept. `--vote` also votes for them immediately (on a single-choice poll this replaces your earlier vote). |
| `lock <pollId>` | Lock/close a poll — no further votes accepted. |
| `share <pollId>` | Share a poll (re-broadcast it). |
