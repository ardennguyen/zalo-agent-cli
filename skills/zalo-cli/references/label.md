# Labels — `label` (8 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

Zalo keeps one label list per account, with a version. `create`, `rename` and `delete` change ONE label: they read the list and its version, change that entry and send the list back with that version; when the list changed meanwhile (Zalo's error 230) they read it again and retry once, then fail with a plain message (`src/core/label-edit.js`, shared with `zalo_label`). A label is named by its id or by its name, matched ignoring case, spacing and Vietnamese diacritics. `--json` replies: `{action, label: {labelId, text, color, emoji}, version}` (`rename` adds `previousText`, `delete` adds `deleted: true`).

| Command | Description |
|---------|-------------|
| `list` | List all conversation labels. |
| `create <text> [--color <hex>] [--emoji <emoji>]` | Create a label: 1 to 30 characters, a name no other label has (ignoring case and diacritics; a duplicate is refused). Its id is the largest existing id plus one; `--color` default: the first palette color no label uses yet (`#0068FF`, `#FF6905`, `#4BC377`, `#D91B1B`, `#9B51E0`, `#F2C94C`, `#00B8D4`, `#F31BC8`), else the least used. No conversations. |
| `rename <idOrText> [newText] [--color <hex>] [--emoji <emoji>]` | Change a label's name, color or emoji (at least one), given its id or current name; the rest stays. A name another label has is refused. |
| `assign <idOrText> <threadIds...> [-t 0\|1]` | Put a label on conversations, all of one type (`-t 1` for groups). |
| `unassign <idOrText> <threadIds...> [-t 0\|1]` | Take a label off conversations. |
| `reorder <idsOrTexts...>` | Put these labels first, in this order; the others follow as they are. |
| `delete <idOrText> [-y, --yes] [--dry-run]` | Delete a label given by id or name; its conversations stay, untagged. **Guarded**: it finds the label first, then asks (exit 2 without `--yes`; `--dry-run` names the label and how many conversations it tags, and sends nothing). |
| `update <json>` | Replace labels with a raw JSON payload: `{"labelData":[...],"version":N}`. Invalid JSON is caught and reported clearly rather than crashing. |
