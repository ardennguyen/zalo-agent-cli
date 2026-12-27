# On-demand presence — `presence` (4 commands)

Part of the [zalo-agent command reference](commands.md). Global flags, exit codes, the confirmation guard and ids per account: [global.md](global.md).

The socket of the active (or `--account`) account's running daemon under on-demand presence (`presence.*` in the policy, `mcp-config.json` or `ZALO_PRESENCE_MODE`; docs/configuration.md). Each command goes to the daemon over its loopback channel (`POST /presence`); the CLI never opens a socket itself. A daemon that does not run on-demand presence keeps its socket connected: `status` says so (`onDemand: false`, from its health) and `wake` / `park` / `resume` exit 1. No daemon: `status` says `running: false`, `wake` / `park` / `resume` exit 1. `status`, `wake` and `park` are CLI-only; `resume` is also `zalo_profile` `presence_resume` over MCP.

| Command | Description |
|---------|-------------|
| `status` | `mode` (`on-demand`/`always-on`), `state` (`parked`, `waking`, `connected`, `parking`, `yielded`, `signed-out`, `locked`, `client-check-required`; the last four print what to do), open `holds` by kind (counts only), `idleAt` (when it parks next), `wakesLastHour`, `lastWakeMs`, `lastCatchUpMs` and the metered `connectedMs` / `waitHeldMs`. `--json`: `{accountId, running, onDemand, mode, state, holds, ...}`. |
| `wake` | Open the socket now (a manual hold for `presence.minConnected`; it parks again after the idle timeout). Refused while yielded (`YIELDED`: use `resume`) or signed out (`SIGNED_OUT`: add the account again by QR); exit 1. |
| `park` | Close the socket now: not sooner than `presence.minConnected` after it connected, nor while a hold is open (then exit 1 with the reason). |
| `resume [-y, --yes] [--dry-run]` | Take the account back after a **yield** (on-demand: another session of this login took the socket, close 3000, and the daemon has refused every request with `YIELDED` since). Close the other session first. **Guarded**: without `--yes` nothing is asked of the daemon (exit 2); `--dry-run` says what it would do. Not yielded: exit 1 (`NOT_YIELDED`); signed out: exit 1 (`SIGNED_OUT`). Also `POST /zalo/admin/presence/resume` (admin API), the fleet controller's `POST /zalo/admin/accounts/<ownId>/presence/resume`, and `zalo_profile` `presence_resume`. `--json`: `{accountId, resumed, mode, state, ...}`. |
