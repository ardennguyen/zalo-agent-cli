# Bank — `bank` (5 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

Your saved bank accounts and the bank directory. `msg send-bank` and `msg send-qr-transfer` send a card or QR to a thread; these manage Zalo's own saved list.

| Command | Description |
|---------|-------------|
| `list [-q, --query <text>]` | List the banks Zalo supports (name, short name, BIN); `-q` filters by name, short name, English name, keyword or BIN. |
| `accounts [-p, --page <n>] [-l, --limit <n>]` | List your saved bank accounts (`account_id`, bank, number, holder, default flag): every page (while Zalo says `hasMore`) unless `-p` or `-l` asks for one page (page 0, 20 a page, by default). |
| `add <accountNumber> -b, --bank <name> -n, --name <holder>` | Save a bank account. `--bank` is a name alias (`ocb`, `vcb`, ...) or a BIN; an unknown bank is refused before any request. |
| `update <accountId> <accountNumber> -b, --bank <name> -n, --name <holder>` | Change a saved account (get `<accountId>` from `accounts`). |
| `remove <accountId>` | Delete a saved account. Looks it up first, because Zalo needs to be told whether it is the default one; an unknown id deletes nothing. |
