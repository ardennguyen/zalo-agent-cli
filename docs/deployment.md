# Production deployment — `zalo-agent-cli` + `zalo-mcp` as a smart autobot

[Tiếng Việt](deployment.vi.md)

**Status:** updated for `zalo-agent-cli` `3.0.0` and `zalo-mcp` `2.1.0`: the engine's own Zalo protocol layer (no zca-js), on-demand presence for daemons (park and wake, CRM leases, yield, signed out; §4.10), the encrypted message store and sealed files, the runtime policy and its admin API, storage quotas, the fleet controller (`fleet serve`) and the five use-case config sets, 39 MCP tools, the confirmation guard on destructive actions (`--yes` on the CLI, `confirm` and `confirmMode` over MCP), the socket supervisor's log lines, restores in waves with three reconnects, the official QR login and its trusted-device file, native HTTPS `--cert`/`--key`, the built-in OAuth 2.0 / 2.1 authorization server, signed webhooks on both `listen` and `mcp start`, `GET /events/wait` + `zalo_wait_for_message` zero-CPU long-polling, and the `-d, --daemon` / `--stop` / `--status` background lifecycle.
**Licensing:** from 2.0.1 this software is licensed CC BY-NC-SA 4.0; use in a company's business operations needs a separate commercial license (see [NOTICE](../NOTICE)).
**Audience:** whoever runs this on a server and gets paged when it stops.

**Related guides:**
- Owner-requested MCP sync (`zalo_sync` & `zalo_sync_status`): [English](mcp-sync.md) / [Tiếng Việt](mcp-sync.vi.md).
- Multi-account pinning (`--account <ID>` / `ZALO_ACCOUNT`): [English](account-pinning.md) / [Tiếng Việt](account-pinning.vi.md).

**Start from a use case.** Each folder in [`config-samples/use-cases/`](config-samples/use-cases/) is a complete file set, held byte for byte to the building blocks and to `fleet generate` by `tests/unit/config-samples.test.js`, with a runnable README in English and Vietnamese:

| Use case | Folder |
|---|---|
| a. One person on a desktop, stdio MCP (Claude Desktop, Claude Code) | [a-desktop-stdio](config-samples/use-cases/a-desktop-stdio/README.md) |
| b. An HTTP MCP server on a desktop or LAN, as a Windows service or a launchd agent | [b-desktop-lan-http](config-samples/use-cases/b-desktop-lan-http/README.md) |
| c. One Linux VPS, one admin, a few accounts (systemd, Caddy, the passphrase provider, `za`) | [c-vps-few-accounts](config-samples/use-cases/c-vps-few-accounts/README.md); moving accounts from a Windows 2.5.9 home: [MIGRATE.md](config-samples/use-cases/c-vps-few-accounts/MIGRATE.md) |
| d. Accounts as the backend of a CRM (webhooks, approvals, admin API, fleet controller) | [d-crm-backend](config-samples/use-cases/d-crm-backend/README.md) |
| e. A SaaS host with a KMS key per tenant (a design to start from) | [e-saas-kms](config-samples/use-cases/e-saas-kms/README.md) |

Every architectural claim below is traced to a file in `src/`, or, for the command surface, to [`skills/zalo-cli/references/`](../skills/zalo-cli/references/commands.md), which wins whenever two docs disagree. Numbers come from `package.json`, the lockfile, the code, the npm registry, or one example account directory (labeled where it is used). The [Appendix](#appendix--re-measure-everything-yourself) has the commands to measure your own. Where a sentence is an assessment rather than something the code shows (the sizing tables, and all of §6), it says so.

Two conventions used throughout:

- `<ownId>` is your account's numeric Zalo own-id. Never write a real one into a config file that gets committed, an issue, or a ticket.
- Alerts mark the line between what ships today and what does not:
  - `> [!NOTE]` — a design proposal. **Not implemented. Do not plan around it as if it were.**
  - `> [!WARNING]` — a real, current behavior that will bite you.
  - `> [!CAUTION]` — something that loses data or gets the account banned.

---

## 0. The short version

**Topology.** Run exactly **one** socket-holding process per Zalo account: `zalo-agent mcp start --account <ownId>`, its port and bearer token read from its environment (never `--auth <token>` on a command line, where `ps` shows it). That process owns the account's one permitted WebSocket, holds `daemon.lock`, publishes `daemon-channel.json`, and is the only process that adds message rows to `zalo.db` while it runs: live traffic, its own catch-up from Zalo's offline queue, a `zalo-agent sync` restore and a `msg history` fetch all run inside it. Every bot workload is a **client** of that process: MCP clients over `POST /mcp` (the HTTP transport is stateless, so concurrent clients work, and each bot keeps its own read cursor by passing a `consumer` name), and CLI one-shots that hand anything needing the socket to the daemon over its loopback channel. No bot opens its own WebSocket.

**Biggest constraint.** Zalo permits one web session per account; a duplicate is closed with code `3000`, and neither `listen` nor `mcp start` ever reconnects after it, because two clients that each reconnect evict each other forever. An always-on daemon releases the lock and exits with code `3`; an on-demand daemon (the default for `mcp start --http` and `listen --daemon`, §4.10) lets the socket go and stays up **`yielded`**, refusing every request with `YIELDED` until a person confirms `zalo-agent presence resume --yes`. This is not a tunable.

**One web login per account.**

- Zalo keeps **one web login per account**, and the server is that login. A QR login into **Zalo in a browser** anywhere else revokes the server's: its next login is refused three times, and the daemon stays up **`signed_out`**, refusing every request with `SIGNED_OUT` until the account is added again by QR (`zalo-agent login`, then a restart, or the fleet controller's QR add). `ZALO_EXIT_ON_SIGNED_OUT=1` restores the 2.x behavior, exit `4`.
- The **phone and the Zalo desktop app are separate logins and coexist with the server.** Tell users to keep the phone or the desktop app beside the server, never a browser.
- Each QR login of the server adds a **new entry to the phone's device list** (the older web entries show as logged out), but the server keeps its device id (imei) across a QR re-login, so Zalo's offline queue for it survives the re-login (§4.5).

**The socket is held on demand.** Since 3.0.0 a daemon serving HTTP or a webhook (`mcp start --http`, `listen --daemon`) opens its socket when something needs it (a tool call, a wait, a CRM lease, a CLI request it serves) and parks it after 5 idle minutes; what arrives while parked comes back from Zalo's offline queue on the next connect, flagged `catchUp: true`. Real-time webhooks need `presence.mode: "always-on"`. stdio MCP and a foreground `listen` stay always-on. §4.10.

**What several bots get today.** They can share one server safely for reading as well as sending: `zalo_mark_read` moves only the calling consumer's cursor and deletes nothing. What does not exist: push delivery of inbound events (bots poll), any per-bot identity or scope (one bearer token, self-declared consumer names, one thread filter per process), and any limit on outbound sends. See §1.4.

**The wrapper runs this code only at the version it pins.** A `zalo-mcp` install runs the engine version the wrapper's `package.json` names; `2.1.0` takes `^3.0.0`, and its `update` command installs `@ardennguyen/zalo-agent-cli@latest`. An older wrapper release (`2.0.x` takes `^2.1.0`, `1.0.x` pinned `2.0.0` or older) has none of the 3.0.0 behavior described here (§4.1). For a server, installing the engine directly stays the better vehicle.

**LLM backend.** An assessment, not a measurement: Claude via the API, in an organization the company owns, for the customer-facing Vietnamese path. See §6 for why, and what to use instead per workload.

---

## 1. The hard problem: one socket, many bots

### 1.1 The constraint, in code

| Fact | Where |
|---|---|
| One web session per account; a duplicate (the `cmd 3000` frame, an `error_code 600` frame or an HTTP 600) is final | `AGENTS.md` §13; the socket supervisor (`src/zalo/socket.js`) enters its terminal `kicked` state and reconnects nothing |
| An always-on `listen` exits with code `3` on a kick | `src/commands/listen.js`, the `onKicked` callback it hands to the socket host (`src/core/socket-host.js`): `dropLock()` (stops the channel, releases the lock), then `process.exit(EXIT_CODE.KICKED)` |
| An always-on `mcp start` exits with code `3` on a kick | `src/commands/mcp.js`, the same `onKicked` callback: `dropLock();` then `process.exit(EXIT_CODE.KICKED);` |
| An on-demand daemon yields on a kick instead: the socket is let go, the process, lock, HTTP port and channel stay, and every request is refused with `YIELDED` until `presence resume` | the socket host's `yieldTo` hook (`src/core/socket-host.js`) asks the presence core (`src/core/presence.js`, `noteKicked`); `presence.onKick: "exit"` keeps exit `3` |
| Both stay up `signed_out` when Zalo keeps refusing the saved login (exit `4` only with `ZALO_EXIT_ON_SIGNED_OUT=1`) | the socket host's `onRevoked` callback, after three refused logins in a row, wired in `src/core/daemon-presence.js`; a login that fails for lack of a network is asked again, slowly, for as long as it takes |
| `listen` and `mcp start` are mutually exclusive | Both call `acquireLock(accountDir)` before opening the database (`listen.js:86`, `mcp.js:136`) and exit when it fails |
| The lock is a PID file with an atomic create | `src/core/lock.js` `acquireLock`: `fs.writeFileSync(lockPath, process.pid.toString(), { flag: "wx" })`, with a stale-PID reclaim through `isProcessAlive` (`process.kill(pid, 0)`) |

So the very first deployment decision is forced: **you get one socket-holding process, and it is either `listen` or `mcp start`, never both.**

> [!WARNING]
> `listen` and `mcp start` are two entry points to the same socket, and `AGENTS.md` §13 treats any asymmetry between them as a defect. They keep the same bookkeeping, but they do not serve the same things, and that difference decides your deployment:
>
> | | `listen` | `mcp start` |
> |---|---|---|
> | MCP tool surface (the 39 tools in `src/mcp/mcp-tools.js`) | no | **yes** |
> | HTTP / HTTPS `/health`, `/ready`, `/status`, `/metrics`, `/events/wait`, OAuth 2.1 endpoints (only with an OAuth client configured) | no | **yes** (`--http` only) |
> | `-w, --webhook <url>` + `--webhook-secret <secret>` outbound fan-out | **yes** | **yes** |
> | `--save <dir>` JSONL archive | **yes** | no |
> | Event printing (`--events`, `--filter`, `--no-self`), `--auto-accept` | **yes** | no |
> | Owner notifications (`notify.*`, see §7.2) | no | yes |
> | Coverage-gap tracking (`sync_gaps`) | yes, written inline in `listen.js` | yes, `createGapTracker` in `src/core/listener-lifecycle.js` |
> | Self-heal from Zalo's offline queue on every connect (`--no-self-heal` opts out) | yes | yes |
> | Delivered receipts (`--no-delivered-receipts` opts out); read state reported by other devices | yes | yes |
> | Daemon channel (uploads, sync stages, history, `/stop`, `/presence` and the rest, §1.2) | yes | yes |
> | Background daemon lifecycle (`-d, --daemon`, `--stop`, `--status`) | yes | yes (`--http` required for `-d`) |
> | On-demand presence by default (§4.10) | with `-d, --daemon` (a foreground run is always-on) | with `--http` (stdio is always-on) |
> | Where its own lines go | notices on stdout, `[listen]` diagnostics on stderr | everything on stderr |
>
> `tests/unit/listener-lifecycle-rules.test.js` holds both to the same gap rules (each builds a `SyncManager` and files a startup gap), and `tests/unit/self-heal-wiring.test.js` runs its wiring checks against both files. Loss detection is therefore no longer a reason to pick one over the other: pick `mcp start` for MCP bots (and webhook push / long-polling), `listen` for a CLI-only webhook or JSONL consumer.

> [!NOTE]
> **`mcp start`'s tools follow a re-login.** A socket the supervisor cannot keep alive on its session (Zalo refused the session, or no usable socket came up after 8 tries in a row) is handled inside the process by the socket host: `clearSession()`, then a login, which builds a new API object (`loginWithCredentials` in `src/core/zalo-client.js`). The listener handlers, the self-heal, the daemon channel and media downloads follow the new object through `getApi()`, and so do the 39 tools and the notifier: they are handed `liveApi(getApi)` (`src/core/live-api.js`), which reads the current session at every call. Before 2.0.0's fix they were handed the start-up object once, so after a `Re-login successful` line they kept calling the replaced session, and `zalo_get_history`'s socket scan paged a closed listener. While a re-login is in flight, a tool call fails with "The Zalo session is logging in again after a dropped connection; try again in a few seconds."

### 1.2 What `daemon-channel.js` actually is

`src/core/daemon-channel.js` is a **loopback HTTP server the socket holder runs on behalf of processes that need a socket but must not open one.** Its shape:

- `startDaemonChannel({ getApi, accountDir, onLog, runners, lock })` listens with `server.listen(0, "127.0.0.1")`: an ephemeral port, loopback only, never `0.0.0.0`. The comment says why: these endpoints send messages as the logged-in account and restore its history.
- It writes `daemon-channel.json` (`{ pid, port, token, stages }`) with `{ mode: 0o600 }`. The token is `randomBytes(24).toString("hex")`, travels in the JSON request body, and is compared by `tokenMatches`: a length check, then `timingSafeEqual`.
- Its routes are all `POST`: `/send-attachments`; the stages `/sync/messages`, `/sync/reactions`, `/sync/history` and `/sync/cloud`, `/sync/cancel` and `/sync/resend` (the phone is asked again for a waiting restore); `/stop` (for `--stop` graceful daemon shutdown); `/wait` and `/mark-read` (`mcp wait`, `mcp mark-read`); `/status` (`--status`, `fleet status`); `/media-link` (`msg media --deliver link`); `/policy` (`policy get|set|unset` applied live); `/purge` (`db purge`, `fleet purge`); `/purge-media` (`db purge-media`); `/media-cleanup` (`db media-use`, `db media-cleanup`); `/usage` (the fleet controller asks for the account's storage); `/presence` (`presence status|wake|park|resume`); and `/session` (`session renew`: a renewal link, `mcp start` only). Anything else is a 404 before the body is read, and a body over 64 KB is cut off. `/sync/history` is what `msg history` uses when a daemon is up: the daemon fetches and writes, and the CLI only displays (`src/core/history-fetch.js`).
- `getDaemonChannel(accountDir)` is the discovery function. It reads the descriptor and **deletes it on sight if `process.kill(pid, 0)` says the pid is gone**, so a crashed daemon cannot make every later send dial a dead port.
- `getSyncChannel(accountDir, stage)` adds a capability check against the advertised `stages` array, which lists the runners the daemon wired (`messages`, `history`, `reactions` and `cloud` from `createSyncRunners` in `src/core/daemon-sync.js`). Under on-demand presence every request on the channel opens a hold, so a parked socket wakes for it (§4.10). A daemon started before sync routing existed publishes a valid channel with no stages. The descriptor is asked rather than the route probed, because probing would mean sending something.
- `createStageLock()` allows one stage at a time on the socket. The routes hold it, and so do two jobs the daemon runs itself: the self-heal catch-up (§4.5), which waits its turn, and `zalo_get_history`'s server fallback, which answers "A <stage> stage is running on this socket. Try again when it finishes." rather than waiting behind a restore. A route that finds the lock taken answers `409` with the busy stage and its start time.
- A stage streams NDJSON back over a chunked response: `{"t":"event"}` per progress callback, `{"t":"ping"}` every 20 s, then `{"t":"done"}` or `{"t":"error"}`. The client gives up after 90 s without a line. A client that walks away does not abort the stage, because the restore is already writing real messages.

Two design rules are load-bearing:

1. **`getApi` is a function, never a captured `api` object.** On a re-login the daemon builds a new api; an upload parked in the old one's `ctx.uploadCallbacks` can never be settled and the send hangs forever. The channel, the stage runners, and the MCP tools (`liveApi(getApi)`) all follow this rule (§1.1).
2. **The channel is a transport and imports nothing but node builtins.** `tests/unit/daemon-channel.test.js` enforces it. Stage bodies live in `src/core/daemon-sync.js` and are injected as `runners`, because `msg send` imports the channel for `sendViaDaemon`, and importing SyncV2 there would drag its decrypt stack, its CDN asset fetcher and its database writes into every message send.

The failure semantics differ deliberately between the two client helpers, and you need to know which is which when you read logs:

- `sendViaDaemon()`: **every** failure resolves `null`, which sends the caller down its own-socket path. An unreachable daemon degrades to the old behavior.
- `syncViaDaemon()`: only "there is no daemon at all" (no descriptor, or a dead pid) returns `null`. A live pid whose port refuses the connection returns `{ok: false, disconnected: true, …}`, because **the process still holds the WebSocket**, and a caller that "fell back" would evict it. That asymmetry is the whole safety property.

### 1.3 Does this pattern generalize to N consumers?

**For outbound work: yes.**

- The MCP HTTP transport is **stateless**: `new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`, with a fresh `McpServer` and transport built for each `POST /mcp` and closed on `res.on("close")` (`src/mcp/mcp-http-transport.js`). Nothing in that path is per-client, so several bots can POST concurrently. A probe against this code confirmed that one `tools/call` POST is a complete call with no `initialize` first; the client must send `Accept: application/json, text/event-stream` (the transport answers `406` otherwise) and gets the reply as one SSE `data:` line. §4.7 uses this for monitoring.
- The channel routes are request/response (`/send-attachments`) or a single streamed job (`/sync/*`). Nothing in `startDaemonChannel` binds a route to one caller. The stage lock serializes sync stages, which is correct: running the reaction drain beside the restore is measured to lose the socket (close 1006 at batch 0 of 5, on both live attempts; the comment in `startDaemonChannel` and the ordering note in `src/commands/sync.js`). A second caller gets a clean `409` naming the busy stage and its start time, not a hang.
- Discovery is a file with a pid, so any number of readers on the box can find the daemon without coordination.

**For inbound events: zero-CPU long-polling, webhook push, and cursor polling all work today.** Every loopback channel route (`daemon-channel.js`) is caller-initiated, while `mcp start` exposes `zalo_wait_for_message`, `GET /events/wait`, `-w, --webhook <url>`, and `zalo_get_messages`.

What exists today for inbound, and what each costs:

| Mechanism | Consumers | Works with `mcp start`? | Honest verdict |
|---|---|---|---|
| `zalo_wait_for_message` MCP tool or `GET /events/wait?timeout=300&since=<cursor>` | N | **yes** | Zero-CPU long-poll: returns immediately (`0 ms`) if a buffered message after `since` exists, otherwise blocks until the next watched message arrives. It returns every message already waiting in one call (`limit` caps how many; until 3.0.0 the default was 1) and `settle` (ms) waits for the rest of a burst |
| `zalo_get_messages` polling over `POST /mcp`, one `consumer` name per bot | N | **yes** | Works: each consumer has its own read cursor (§1.4a). The buffer is memory only and bounded by `limits.bufferMaxSize` and `limits.bufferMaxAge`; a restart empties it |
| `listen` or `mcp start` `-w, --webhook <url> [--webhook-secret <secret>]` | **1** URL | **yes** | Durable outbox (`webhook-outbox.db` in the account directory, encrypted at rest like `zalo.db`): written to disk first, delivered in order and at least once, 10 s per POST, retried with backoff (1 s doubling to 30 s) while the receiver is down, dead-lettered on 400 / 413 / 422 or after 24 h (`ZALO_WEBHOOK_MAX_AGE`), optional batching (`ZALO_WEBHOOK_BATCH_SIZE`). Optional `Authorization: Bearer <secret>` + `X-Zalo-Signature: sha256=<hmac>` signing. Messages the self-heal recovers are posted too, with `catchUp: true`. Backlog: `zalo-agent mcp webhook status` |
| `listen --save <dir>` JSONL | N tailers | **no** | `appendFileSync` per event, one file per `threadId`, recovered messages included. A fine audit trail; a poor bus |
| `zalo-agent --json db query "<SQL>"` (was: read `zalo.db` directly) | N | **no** | Since 3.0.0 the file is encrypted (SQLCipher, [security.md](security.md)): `sqlite3`, `better-sqlite3` and DB Browser get `file is not a database`. `db query` runs one read-only statement for the bot (a read-only connection with `query_only`; writes, `ATTACH` and key pragmas refused; every row unless `--limit`), beside the running daemon. Hidden chats are left out unless `--include-hidden` and the hidden-chat PIN (a prompt, or `--pin-stdin`). For a BI tool: `db export --out <file> --plaintext --yes`, a decrypted snapshot any SQLite tool opens (hidden chats left out the same way). Or the MCP tools: `zalo_get_history` / `zalo_search_messages` |

After a drop, the self-heal hands what it recovered to the MCP buffer through the same watch and noise filters, flagged `catchUp: true` (`onRecovered` in `mcp.js`), so a polling bot sees missed messages as it would have seen them live, minus the eviction limit in §1.4a.

### 1.4 Several bots on one server: what ships, and what is still missing

**(a) Per-consumer read cursors: ships in 2.0.0.** (`src/mcp/message-buffer.js`, `src/mcp/mcp-tools.js`)

- `zalo_get_messages`, `zalo_list_threads` and `zalo_mark_read` take an optional `consumer`: 1 to 64 characters from `A–Z a–z 0–9 . _ : @ -`. A caller that names none reads as `default`.
- `zalo_mark_read` moves only that consumer's cursor, never backwards, and **deletes nothing**; it returns `marked` and the new `readCursor`. Messages leave the buffer only by eviction: past `bufferMaxSize` per thread (default 500), or older than `bufferMaxAge` (default `2h`).
- `zalo_get_messages` with `since: 0` starts after the consumer's read cursor; an explicit `since` is honored as given. `zalo_list_threads` counts `unread` per consumer.

What still bites:

1. **A cursor is global across threads.** Every buffered message gets the next number of one process-wide sequence (`_globalCursor`). Marking read at a cursor returned by a one-thread read therefore also marks that consumer's buffered messages in *other* threads as read. A bot that polls thread by thread should use one consumer name per thread, or poll without `threadId`.
2. **Consumer names are self-declared, not authenticated.** Anyone holding the bearer token can read as, or advance the cursor of, any consumer name. Names coordinate cooperating bots; they do not isolate them.
3. **At most 256 consumers are remembered** (`MAX_CONSUMERS`). Beyond that, the one that least recently marked anything read is forgotten; its cursor falls back to 0 and it sees still-buffered messages again. Duplicates, not loss.
4. **Memory only.** A restart empties the buffer and every cursor. The messages survive in `zalo.db`, because the message handler stores before it filters or buffers ("Persist FIRST and unconditionally" in `mcp.js`). A bot that must not miss anything across restarts reads `zalo.db` (§1.5) or `zalo_get_history`, not just the buffer.
5. **Eviction compares the message's own timestamp** (`normalizeMessage` takes `data.ts`), and runs whenever a message is pushed into that thread. A consumer that polls less often than `bufferMaxAge` misses what aged out. After an outage longer than `bufferMaxAge`, catch-up messages older than that are evicted the moment they are pushed, so bots see only the recent part of the window through `zalo_get_messages`; the rest is in `zalo.db`.

> [!NOTE]
> **(b) Inbound push. Proposal, not implemented in `3.0.0`.** Add a `GET /events` NDJSON route to `daemon-channel.js` mirroring the framing `/sync/*` already uses: `{"t":"event"}` per message, `{"t":"ping"}` every 20 s, and a monotonic `seq` per line so a reconnecting consumer can ask for `?since=<seq>`. The socket holder's message handler would write to every open subscriber after `storeLiveMessage()` returns, never before, so persistence never depends on whether anyone is subscribed, which is the rule the existing handler already follows. Keep the channel a transport: the subscriber registry belongs in the daemon, and the route only gets injected writers, exactly as `runners` are injected now.

**(c) Per-consumer identity, auth and filtering: still single-valued.**

- One bearer token (`ZALO_MCP_AUTH_TOKEN`), compared in one middleware, with `/health` exempted. There is no notion of *which* client called, and the `consumer` name is not tied to the token (point 2 above).
- One `ThreadFilter`, built once from `config.watchThreads` and shared by the whole process. A sales bot and an HR bot on the same account see the same threads.
- Three config keys and one method do nothing in production. `mcp-config.json` defaults include `mode: "manual"`, which nothing in `src/` reads; `triggerKeywords: ["@bot"]`, whose `ThreadFilter.isTrigger()` has call sites only in `tests/unit/thread-filter.test.js`; and `limits.autoDigestThreshold`, which appears only in the defaults. `ZaloNotifier.setAgentConnected()` is never called outside its tests, so `_agentConnected` is permanently `false`. Do not design a routing scheme on top of those keys believing they do something.

> [!NOTE]
> **Proposal: a token→profile map.** `{ token, name, watchThreads[], canSend, sendsPerMinute }` per bot, with the consumer name taken from the matched token instead of the request, the `ThreadFilter` built per request from the caller's profile, and sends checked against the profile's quota. That is a real change to `mcp-http-transport.js`, `mcp-tools.js` and `message-buffer.js`; budget it as such.

### 1.5 What breaks if two consumers both write the database

> [!NOTE]
> **Since 3.0.0 `zalo.db` is encrypted** (SQLCipher v4 under the account's data key, [security.md](security.md)). What follows about readers and writers still describes the CLI's own processes, which open it with the key. A process outside the CLI cannot open it at all: reading it directly, the 2.x advice below, now fails with `file is not a database`; such a reader runs `zalo-agent db query` instead.

This is the question with the least obvious answer, so be precise about the three separate mechanisms:

**1. `daemon.lock` does not protect the database.** It protects against a second *listener*. Only `listen.js`, `mcp.js` and the socket paths of `sync.js` (four call sites: `runReactionSync`, `runTransferSync`, `runUnifiedSync`, `runSocketBackfill`) call `acquireLock`. Other commands open `zalo.db` with `initDb()` and write without it: `sync`'s REST stages (pinned and unread state, boards, reminders, the cloud index, media paths), `sync-media` (`localPath`, `mediaPrunedAt`), `conv forget` (which deletes a conversation's rows). `AGENTS.md`'s "one db writer per account" holds for message rows because the restore and `msg history`'s fetch are routed into the daemon, not because SQLite enforces it on every process. Since 3.0.0 two delete-only writers join them, both run by the process that holds `daemon.lock` (or under it, for an account with no daemon): the quota/retention purge (`src/core/storage-quota.js`; `db purge`, `fleet purge`) and the group-exit purge (`src/core/group-exit.js`, when the account leaves a group, §5.2).

**2. SQLite WAL is what actually arbitrates.** `initDb()` opens it through `openDatabase()` (`src/core/sqlite.js`), which sets `journal_mode = WAL` and a busy timeout of 5000 ms, the driver's own default kept explicit. Concretely:

- Many concurrent **readers** are fine. On 2.x a dashboard or an analytics bot opening `zalo.db` read-only was the recommended way to give extra bots message data; from 3.0.0 that reader is `zalo-agent --json db query "<SQL>"` (one read-only statement per call, a consistent snapshot, the key never leaves the CLI).
- A second **writer** does not corrupt anything. It blocks on the write lock for up to 5 seconds, then throws `SQLITE_BUSY`. Your bot sees an exception.
- **The daemon is under the same 5 seconds.** While another process holds the write lock, each daemon write waits, and because `better-sqlite3` is synchronous, the whole event loop waits with it. A wait past 5 seconds fails: `storeLiveMessage()` catches the error, the daemon logs `message not stored: <reason>`, and that message is in neither the cache nor the MCP buffer. No coverage gap is filed for it, because the socket was up, and the self-heal's cursor moves past it with the next message that is stored. Only a later fetch that covers it (`msg history` for that conversation, or a `sync` restore) brings it back.

**3. Why latency in the writer is a Zalo problem, not a database problem.** A blocked write blocks the Node event loop, and the codebase has the incident written down, in the JSDoc for `runInTransaction` in `src/core/db.js`:

> …each statement is its own transaction and pays a WAL commit, which is both slow and — worse for the mobile sync — blocks the event loop long enough that the Zalo socket keepalive ping is missed and the connection is dropped mid-run.

That was a bulk restore. A side writer can cause the same class of stall, capped per statement by the busy timeout. A socket dropped that way is now recorded as a gap and repaired by the self-heal with no phone tap, as far as Zalo's offline queue reaches (§4.5). A write that failed with `SQLITE_BUSY` is not a gap, and nothing repairs it automatically.

> [!CAUTION]
> **Rules for anything that is not the socket holder:** do not open `zalo.db` yourself: since 3.0.0 it is encrypted, and a reader without the key gets `file is not a database`. Read through `zalo-agent --json db query "<SQL>"` (read-only SQL), the MCP tools or the CLI's `--json` output; for another tool, `zalo-agent db export --out <file> --plaintext --yes` writes a decrypted snapshot (every cached message but the hidden chats, which stay out unless `--include-hidden` and the PIN: treat it like the database itself), or `--password` / `--password-stdin` for a password-encrypted file. If you must write, write to your own database file. Never run a second process that does bulk inserts into `zalo.db` while the daemon is up: the failure mode is dropped live messages and possibly a dropped Zalo session, not a database error, and it surfaces later as messages missing with no gap to explain them. Keep read transactions short too; a reader holding one open keeps SQLite from resetting the WAL, so it grows.

---

## 2. Reference architecture

### 2.1 What ships today

```mermaid
flowchart TB
    phone["Owner's phone — Zalo app<br/>one 'ĐỒNG BỘ NGAY' tap per phone-backed restore"]
    zalo[("Zalo servers<br/>ONE web session per account<br/>duplicate ⇒ yield (on-demand) or exit 3 (always-on)<br/>offline queues 510_1 · 511_1")]

    subgraph host["Production host — one account"]
      direction TB
      subgraph holder["THE socket holder — exactly one process"]
        proc["zalo-agent mcp start --http 3847<br/>token from ZALO_MCP_AUTH_TOKEN<br/>socket held on demand, parked when idle<br/>src/commands/mcp.js"]
        http["Express + StreamableHTTP, stateless<br/>src/mcp/mcp-http-transport.js<br/>POST /mcp — bearer auth · GET /health, /ready — no auth · GET /status, /metrics — bearer auth"]
        buf["MessageBuffer + ThreadFilter<br/>src/mcp/message-buffer.js<br/>one read cursor per consumer — see 1.4"]
        heal["gap tracker + self-heal<br/>src/core/listener-lifecycle.js · self-heal.js<br/>offline-queue pull on every connect, no phone"]
        chan["startDaemonChannel<br/>src/core/daemon-channel.js<br/>127.0.0.1:EPHEMERAL, 24-byte token"]
        run["createSyncRunners<br/>src/core/daemon-sync.js<br/>stages: messages, history, reactions, cloud"]
      end
      lock["daemon.lock — pid<br/>src/core/lock.js"]
      cj["daemon-channel.json — 0600<br/>pid · port · token · stages"]
      db[("zalo.db — SQLite WAL, encrypted<br/>message rows: added by the holder only")]
      med[("media/ — sealed, grows until retention.media<br/>see 3.3")]
      cred["credentials/cred_OWNID.json — 0600"]
    end

    subgraph bots["Bot workloads"]
      b1["Bot A — customer questions<br/>MCP client, consumer: sales"]
      b2["Bot B — ticket triage<br/>MCP client, consumer: triage"]
      b3["Bot C — nightly report<br/>zalo_get_history"]
      b4["Operator — zalo-agent sync --from DATE"]
    end

    phone -.->|"one tap per phone-backed restore"| zalo
    zalo <-->|"the ONE WebSocket"| proc
    proc --> buf
    proc --- heal
    proc --> db
    proc --> med
    proc --> lock
    proc --- http
    proc --- chan
    chan --- run
    chan --> cj
    proc -.-> cred

    b1 -->|"POST /mcp + Bearer TOKEN"| http
    b2 -->|"POST /mcp + Bearer TOKEN"| http
    b3 -->|"POST /mcp + Bearer TOKEN"| http
    b4 -->|"POST /sync/messages<br/>loopback + channel token"| chan
    b4 -.->|"HTTPS: login, REST stages"| zalo
```

Read it as: **one process holds the WebSocket.** CLI one-shots such as `b4` still reach Zalo over plain HTTPS, for their login and REST calls; only their socket work is handed to the daemon.

### 2.2 What one-socket/many-bots needs next

> [!NOTE]
> **Proposal, not a feature.** The dashed nodes below do not exist in `3.0.0`. Shown so the target is unambiguous, and so nobody mistakes the current diagram for it.

```mermaid
flowchart LR
    zalo[("Zalo")] <-->|"one WebSocket"| holder["socket holder<br/>mcp start --http"]
    holder --> store[("zalo.db — persist FIRST,<br/>unconditionally")]
    holder -.->|"PROPOSED"| prof["token → profile<br/>consumer · watchThreads · send quota"]
    holder -.->|"PROPOSED"| fan["GET /events<br/>NDJSON + seq + ?since=<br/>per-subscriber registry"]
    prof -.-> A["Bot A — sales threads"]
    prof -.-> B["Bot B — support threads"]
    prof -.-> C["Bot C — audit, all threads, read-only"]
    fan -.-> A
    fan -.-> B
    fan -.-> C
    A -->|"POST /mcp — send"| holder
    B -->|"POST /mcp — send"| holder
```

Build order that keeps each step shippable: **(1)** a token→profile map, binding each bot's consumer name, thread scope and send quota to its token (§1.4c) → **(2)** `GET /events` push (removes the polling latency). Step 1 is worth doing even if step 2 never happens. Per-consumer read cursors, the step that used to come first, shipped in `2.0.0`.

---

## 3. Hardware and OS sizing

### 3.1 Node and OS

- **Node.js 22.19 or later.** `package.json` says `engines.node: ">=22.19.0"` (engine 3.0.0; before, `">=22"`), the floor its locked dependencies set: the lockfile resolves `undici` 8.10.2 (`">=22.19.0"`) and `commander` 15.0.0 (`">=22.12.0"`). Node 26 (the current LTS line) is recommended; CI runs the suite on Node 22 and Node 26 (`.github/workflows/ci.yml`). The SQLite driver, `better-sqlite3-multiple-ciphers` 13.0.3 (a fork of `better-sqlite3` with encryption at rest), is a native N-API module that ships prebuilt binaries for Linux (glibc and musl), macOS and Windows on x64 and arm64; CI loads the Linux x64 one before the tests run.
- **Linux (x64 or arm64) is the right production target.** The tool is developed mostly on Windows and runs there (the header of `daemon-channel.js` says so), but systemd gives you the restart, log and signal handling this workload needs. macOS works for development.
- **Install scripts.** The engine's protocol layer is its own code under `src/zalo/`, so a registry install patches nothing and runs no `prepare` step (`tests/unit/packaging.test.js`). Since 3.0.0 no dependency runs an install script either: the SQLite driver's binary is prebuilt inside the package, and `allowScripts` in `package.json` lists `better-sqlite3-multiple-ciphers@13.0.3` as `false` to say so. Nothing is compiled on the host, so no build tools are needed.
- The phone-backed restore fetches Zalo's `libzproto` and protobuf assets from `chat.zalo.me` on first use and caches them under `<config dir>/sync-assets/<build>/`, one copy for every account of the host (`src/zalo/transfer-sync/assets.js`), inside the directory the unit makes writable (§4.2). When the page or a download fails, the newest complete set cached is used (an account's older `accounts/<ownId>/sync/zproto-cache/` counts too).
- If Python is absent, that is fine: it is optional in the `zalo-mcp` wrapper, which skips it (`INSTALLATION.md`, prerequisites).

### 3.2 CPU and RAM

The socket holder is one Node process. Its work is: decode WebSocket frames, one synchronous SQLite write per event, and small HTTP requests; a phone-backed restore adds decryption (`libzproto` WASM), Zstd decompression and bulk inserts. It is **not** CPU-bound in steady state, but it is **latency-sensitive**, because a blocked event loop stalls the socket's traffic (§1.5).

Recommendations, not measurements: nothing in this repository measures resident memory or CPU.

| | Minimum | Comfortable | Why |
|---|---|---|---|
| vCPU | 2 | 4 | A restore decrypts and bulk-inserts on the same event loop that answers the socket; with 1 vCPU it also competes with everything else on the box. 2 is the floor, not the target |
| RAM | 1 GB | 2–4 GB | `ThreadNameCache.init()` loads **every** group (batched `getGroupInfo`, 50 per call) and every friend at startup; `MessageBuffer` holds up to `bufferMaxSize` (500) messages per thread for up to `bufferMaxAge` (2 h). A restore of tens of thousands of rows is the peak |
| Swap | — | yes, ≥1 GB | An OOM kill is an unplanned restart: the window becomes a startup gap, which the self-heal then has to pull back (§4.5) |

Do not size for the steady state. Size for `zalo-agent sync --from <old date>`, which is the peak and the only moment RAM matters.

> [!CAUTION]
> Do **not** co-locate a CPU-only local LLM (Ollama without a GPU) with the socket holder. A model that saturates every core for each reply starves the event loop the way a blocked SQLite write does, and the symptom is late writes and a dropped Zalo session, not just a slow bot. If you self-host a model, give it a different machine or, at minimum, hard CPU quotas (`CPUQuota=` in its unit, or a container limit) that leave the daemon a dedicated core.

### 3.3 Disk — the media cache is the whole story

One example account directory after **36 days** of continuous operation. It is one account, so treat it as an order of magnitude and measure your own (Appendix):

| Item | Measured | Derived rate |
|---|---|---|
| `media/` | ~1.6 GB across ~830 files | **~44 MB/day**, ~1.3 GB/month, **~16 GB/year** per account |
| Average media file | ~1.9 MB | — |
| `zalo.db` | ~11 MB for ~14,000 messages | **~800 bytes/message** |
| `zalo.db-wal` | ~4 MB | `db.js` sets no checkpoint pragma, so SQLite's default automatic checkpointing applies; expect the WAL to sit in the MB range |

So: **the message database is a rounding error and the media cache is the entire disk budget.** Left alone it grows without bound: the default retention is `keep`. Since 3.0.0 the daemon applies an age rule (`retention.media`, `retention.messages`) and a storage quota (`quota.*`) itself; see §4.4 and §5.6.

Derived from that rate, so an assessment as well:

| | Minimum | Comfortable |
|---|---|---|
| Disk | **40 GB** (2 years of one account's media + OS + logs, with a retention rule) | **100 GB+** (no retention rule, or several accounts, or you keep media forever) |

On a server, set the rule rather than a prune job: `zalo-agent --account <ownId> policy set retention.media 180d` (or `retention` in `storage.json`), which the running daemon and the purge timer apply (§4.4). The prune tool is still there for a one-off by hand, **with no daemon running for the account** (it writes `zalo.db` itself, §1.5):

```bash
zalo-agent sync-media --prune 90 --dry-run   # what would go
zalo-agent sync-media --prune 90             # delete downloaded media older than 90 days
zalo-agent sync-media --prune all            # everything; text stays in zalo.db
zalo-agent sync-media --prune-orphans        # media of conversations the account no longer has
```

Pruning is recorded as a decision: `mediaPrunedAt` keeps a pruned file out of every automatic fetch (the daemon's own downloads, `sync`'s media stage, a plain `sync-media`) until `sync-media --include-pruned` asks for it back (`getAttachmentMessages` in `src/core/db.js`). The prune run's last line says the attachments are "queued for download again"; the marker is what decides, and it keeps them out. `zalo_view_media` cannot fetch a pruned file either.

> [!WARNING]
> **Media lives under `accounts/<ownId>/media/<threadId>/`, unless `mcp-config.json` sets `media.downloadDir`**, which moves the root for the MCP server only. A custom directory survives `logout --purge`, `account remove` and `logout --delete-history`: `wipeAccountDir()` removes `CONFIG_DIR/accounts/<ownId>` and nothing else, and `deleteLocalHistory()` removes that directory's `zalo.db` and `media/`. A custom download dir is real message attachments that outlive the account. This is documented, deliberate and **not fixed in code**; if you set it, you own deleting it. Since 3.0.0 every file there is sealed under the account's media key ([security.md](security.md)), so once the account (and its keyring) is removed what is left cannot be read; a root shared by several accounts holds each account's files under its own key.
>
> Folders are named by thread ID, with `media/_conversations.json` mapping ID to name. Earlier versions filed media under conversation names, and those folders were not migrated, so an upgraded install can hold both shapes. Back up and restore the `media/` tree as an opaque directory; do not write tooling that parses folder names.

### 3.4 Disk I/O — what WAL actually needs

Every live message is written synchronously on the event loop (`storeLiveMessage`: `upsertThread`, then `insertMessage`). The requirement follows directly:

- **Local SSD/NVMe. Not a network filesystem.** No NFS, no SMB/CIFS, no EFS, no `\\server\share`, for `~/.zalo-agent-cli/`. SQLite's locking is unreliable on network filesystems, and fsync latency lands on the event loop that serves the Zalo socket.
- **Not a burst-credit volume for the message rate you actually have.** A cloud volume that exhausts its burst credits, or an oversubscribed VPS disk, produces multi-second fsyncs. That is the §1.5 stall with no second writer required.
- Throughput is trivial (a few writes per second, a few hundred bytes each). **Latency is what matters.**
- Keep `zalo.db`, `zalo.db-wal` and `zalo.db-shm` on the same filesystem. They are one unit.

---

## 4. Install and operate

### 4.1 Install

[`INSTALLATION.md`](../INSTALLATION.md) covers the wrapper's install commands.

> [!NOTE]
> **A `zalo-mcp` install runs a published engine, never a branch of this repository.**
>
> - `zalo-mcp` `2.1.0` tracks `@ardennguyen/zalo-agent-cli` `^3.0.0` (the `2.0.x` wrappers tracked `^2.1.0`) and forwards all `mcp start` flags (`--account`, `--http`, `--auth`, `--host`, `--config`, `--no-self-heal`, `--no-delivered-receipts`), global storage flags, and CLI subcommands. (Older `1.0.x` wrapper releases pinned `2.0.0` or `1.0.7` and forwarded only `--http` and `--auth`.)
> - Its `update` command installs `@ardennguyen/zalo-mcp@latest` from npm, copies that package's `package.json` and scripts over yours, then runs `npm install @ardennguyen/zalo-agent-cli@latest`, also from npm (`run_update` in `zalo-mcp.sh`).
>
> Check what an existing install serves, and what npm has:
> ```bash
> node -p "require('./node_modules/@ardennguyen/zalo-agent-cli/package.json').version"
> npm view @ardennguyen/zalo-agent-cli versions
> ```
> If you do run the wrapper: never run `npm install` inside a deployed `zalo-mcp` folder, use `./zalo-mcp.sh update` (or `.\zalo-mcp.ps1 update`), and take the wrapper only from `ardennguyen/zalo-mcp`, never from a fork (`AGENTS.md` §9).

**For a production server, you can also install the engine directly** and run `zalo-agent mcp start` under systemd (§4.2) so there is no extra wrapper process and you can pin an exact version and upgrade deliberately (`zalo-agent update` installs `@latest`).

```bash
npm view @ardennguyen/zalo-agent-cli versions             # is the version you want published?
sudo npm install -g @ardennguyen/zalo-agent-cli@<version>
command -v zalo-agent                                     # the path ExecStart= needs
```

Login is interactive and must be done once, **as the service user, from an unelevated shell**:

```bash
sudo -u zalo -H zalo-agent login
sudo -u zalo -H zalo-agent status
```

The QR is saved to `~/.zalo-agent-cli/qr.png`, named in the terminal (`--json` also carries it as a `data:image/png;base64,…` URL for agents), drawn inline only by terminals that support the iTerm2 image protocol, and served by a page on **`http://127.0.0.1:18927/qr`, loopback only** (`startQrServer` in `src/utils/qr-http-server.js`). From a workstation, tunnel to it: `ssh -L 18927:127.0.0.1:18927 <host>`, then open `http://localhost:18927/qr`. If 18927 is taken it tries 8080, 3000, then 9000; `--qr-port <port>` picks another. Scan it with the Zalo app's QR scanner and confirm on the phone. The page says when the login succeeded or failed. A code lasts 100 s: at a terminal an expired code is replaced only when asked (Enter, or **Get a new code** on the page), and the login ends after 5 minutes without that; run with no terminal (`--json`, a service, `&`), it shows up to 5 codes and then ends with `Login timed out`.

> [!CAUTION]
> **`--qr-url` binds that page to `0.0.0.0`.** The QR is a login token: anyone who can fetch and scan it before it expires signs in as the account (the comment on `startQrServer`). Prefer the SSH tunnel.

Headless alternative: on a machine that is already logged in, `zalo-agent account export --yes` writes the saved credentials to a JSON file with mode `0600` (default `./zalo-creds.json`), and `zalo-agent login --credentials <file>` on the server logs in from it with no QR. That file is a live login: move it over an encrypted channel, delete it after the import, and never run a listener for the account on the exporting machine (one web session per account). To drop the exporting machine's copy, `zalo-agent logout --no-remote --yes` deletes its saved credentials without contacting Zalo (`logout` is guarded on 3.0: without `--yes` it does nothing and exits 2; 2.5.x has no `--yes`); a plain `logout` would ask Zalo to end the session key of the very credentials the server now uses.

> [!CAUTION]
> **Never run `zalo-agent login` from an elevated shell** (`sudo` to root, or an Administrator PowerShell). On Windows the credential files end up owned by `BUILTIN\Administrators`; the normal service account can read and rewrite them but not delete them, so `logout --purge` and `account remove` fail with `EPERM` while everything else looks fine.

### 4.2 systemd — the socket holder

There is one unit, for one account or a hundred: the template `zalo-mcp@.service` that `zalo-agent fleet generate` writes, one instance per account, the instance name being the account id ([`config-samples/systemd/zalo-mcp@.service`](config-samples/systemd/zalo-mcp@.service); the whole set, installed and explained step by step, is use case [c](config-samples/use-cases/c-vps-few-accounts/README.md)). Generate it on the server, as the service user, for the accounts that machine runs:

```bash
za fleet generate --out /tmp/fleet --base-port 3901 --domain zalo.example.com
```

It prints the install commands with the paths it used. What the unit does, and why:

- **One instance per account.** `systemctl enable --now zalo-mcp@<ownId>`. `EnvironmentFile=/etc/zalo-mcp/common.env`, then `/etc/zalo-mcp/accounts/<ownId>.env` (root, `0600`; systemd reads them before dropping privileges) give the port and the **token**, so `ps` shows only `mcp start --account <ownId>`. `ExecStartPre=/usr/bin/test -n "${ZALO_MCP_AUTH_TOKEN}"` fails the unit instead of serving `/mcp` with no auth.
- **`UMask=0077`.** The code chmods only the registry, the credential files and a few side files to `0600`; `zalo.db`, its WAL/SHM and every media file follow the umask.
- **`Environment=NODE_ENV=production`.** Express's final error handler sends a stack trace in error responses unless it is set, and `express.json()` runs before the bearer check.
- **`KillSignal=SIGINT`, `TimeoutStopSec=30`.** SIGINT is the shutdown path that stamps `lastConnectedAt` (so the next start files its startup gap from the moment of the stop), flushes delivered receipts and releases `daemon.lock` and `daemon-channel.json`.
- **`Restart=always` with no start limit (`StartLimitIntervalSec=0`), a pause that grows from 15 s to 5 minutes (`RestartSteps=5`, `RestartMaxDelaySec=300`, systemd 254+), and `RestartPreventExitStatus=3 4 5`.** A start that fails for a passing reason (no network yet at boot, Zalo unreachable) is retried for as long as it takes. Exit 3 is a kick of an always-on account (another session took it; an on-demand daemon yields and stays up) and exit 4 a login Zalo keeps refusing, only with `ZALO_EXIT_ON_SIGNED_OUT=1` (`ZALO_EXIT_ON_SIGNED_OUT_<ownId>=1` for one account) (by default the daemon stays up as `signed_out`, refusing requests until a QR re-add): a restart fixes neither, so the unit stays down and shows in `systemctl --failed`. Exit 5 is leased mode's (an engine of a pool, `ZALO_FLEET_LEASE_FILE`, [configuration](configuration.md)): this engine's lease of the account ended, another engine may run it, and only `fleet serve` starts it here again, with a new lease.
- **The sandbox writes one tree.** `ProtectSystem=strict`, `ProtectHome=read-only`, and `ReadWritePaths=/home/zalo/.zalo-agent-cli`: everything the daemon writes lives there. A data or media folder elsewhere (`ZALO_DATA_DIR`, `ZALO_MEDIA_DIR`) is set in the service user's `~/.zalo-agent-cli/.env`, which every command reads, never in `common.env`, which only the units read; `fleet generate` run with `--data-dir`/`--media-dir` writes it there **and** adds it to `ReadWritePaths`. A folder named in `ReadWritePaths` must exist, or the unit fails with `226/NAMESPACE`. The same goes for `media.downloadDir` in `mcp-config.json`.
- **`MemoryMax=600M`.** One instance is about 100 MB at rest.
- **Start-up spreading** is inside the daemon (`ZALO_START_JITTER=30` in `common.env`, `ZALO_LOGIN_SLOTS`, §4.8), for any supervisor.

**The key provider on a VPS.** Since 3.0.0 every secret file is sealed and `zalo.db` is encrypted under the account's keyring, which a key provider wraps ([security.md](security.md)). Linux has no default provider, so a stock VPS daemon refuses to start until one is set. On a plain VPS with no TPM, use the **passphrase** provider, handed over by systemd:

```bash
sudo -v && systemd-ask-password -n "Storage passphrase:" \
  | sudo systemd-creds encrypt --with-key=host --name=zalo-storage-passphrase - /etc/zalo-mcp/storage-passphrase.cred
```

`storage.json` says `"provider": "passphrase"`, and the drop-in `zalo-mcp@.service.d/credentials.conf` (also for the purge and backup units) says `LoadCredentialEncrypted=zalo-storage-passphrase:/etc/zalo-mcp/storage-passphrase.cred`. At each start systemd (root) decrypts it into `$CREDENTIALS_DIRECTORY/zalo-storage-passphrase`, a file only that service reads, where the provider finds it with no setting. This works for `User=zalo` on systemd 250 and later. The `systemd-creds` **provider** does not fit this layout on Ubuntu 24.04: it runs `systemd-creds` as the service user, and with systemd 255 only root can use the host key (`systemd-creds --user` arrived in 256). The passphrase also makes the data **portable**: keep it in a password manager, and a backup opens on a new machine.

**Run the CLI as the service user: `za`.** A command run as root, as yourself or with another `HOME` opens another config dir and finds no account. `za` (`/usr/local/bin/za`, written by `fleet generate`) runs `zalo-agent` through `sudo systemd-run` as `zalo`, with the units' home, `common.env` and the same `LoadCredentialEncrypted=` line: `za login`, `za account list`, `za fleet status`, `za db backup --out …`. Without it, `sudo -u zalo -H zalo-agent …` also works, and asks for the passphrase at the terminal.

**Start, stop and restart through systemd.** `systemctl restart zalo-mcp@<ownId>`, or `za fleet start|stop|restart <ownId>`, which calls `systemctl` for an account its unit runs (the polkit rule `zalo-fleet-polkit.rules` lets `zalo` do that for `zalo-mcp@*.service` only). Never start a daemon beside its unit (`mcp start`, `fleet start --env-dir`): it races the unit for `daemon.lock`, and a plain stop is undone by `Restart=always` 15 s later.

**A stop through the fleet controller holds.** `POST /zalo/admin/accounts/<ownId>/stop` writes `stopped.json` in the account's folder and answers `held: true`: until `POST .../start` or `.../restart` (or `za fleet start|restart <ownId>`, named), nothing starts the account on its own: a Zalo Bot event (`bots/wake` answers `409 BOT_IDLE`, `reason: "stopped"`), the lease reconciler, a bare `za fleet start` or `fleet restart --unhealthy|--all`, nor its unit after a reboot or a hand-run `systemctl start` (the daemon exits 6, which the unit's `RestartPreventExitStatus` and `SuccessExitStatus` keep down and not `failed`; units written before engine 3.16.0 lack the `6`: run `fleet generate` again, or the unit retries with its back-off). `GET /zalo/admin/accounts` shows `held` per account.

> [!WARNING]
> **Pass the bearer token in the environment, never as `--auth <token>`.** A flag is part of the daemon's argv, so `ps`, `/proc/<pid>/cmdline` and `systemctl status` show it to every local user. `ZALO_MCP_AUTH_TOKEN` (or `ZALO_MCP_AUTH_TOKEN_<ownId>` for one account) is read from the process environment, which only the service user and root can see.

> [!CAUTION]
> **There is no second unit.** Do not also enable a `listen` unit for the same account. It would fail on `daemon.lock` at best, and race for the Zalo socket at worst. One account, one unit. If you want `listen`'s webhook or JSONL archive, run `listen` **instead of** `mcp start` and give up the MCP tools (§1.1). Gap tracking and self-heal are the same in both, so they are no longer a reason to choose.

**Windows and macOS.** Use case [b](config-samples/use-cases/b-desktop-lan-http/README.md) has a WinSW service (its stop sends Ctrl+C; Task Scheduler's "End task" is a hard kill) and a launchd agent. Run them as your own user, never LocalSystem or root: the keys are DPAPI CurrentUser keys or the login keychain. Note the platform traps from `AGENTS.md` §5: Git Bash `kill` reports success against native Windows PIDs while the process runs on, so verify with `Get-Process` and stop with `Stop-Process -Id <pid> -Force`; and `Start-Process` does not inherit `$env:X` set in an earlier command, so pass the token through the service's own environment, not a parent shell.

### 4.3 Logs

- Everything goes to stderr, and from there to the journal: `journalctl -u zalo-mcp@<ownId> -f` (`-u 'zalo-mcp@*'` for all). `common.env` sets `ZALO_LOG_LEVEL=info`.
- **Levels.** `--log-level` / `ZALO_LOG_LEVEL[_<ownId>]` is `error`, `warn`, `info` (the default) or `debug`. `debug` adds the lines that grow with traffic: one per HTTP request (with the caller's address and user agent), one per message the daemon handles (`[mcp] Buffered …`; in `listen`, one line per event with its conversation and message id). At `info` they are not written, so a busy daemon's log stays about state changes.
- **No private content, at any level.** Message text and previews, names of senders, contacts, groups and conversations, phone numbers, emails, users' file names and model output leave the log as `‹private N chars›`, in `daemon.log` and in a foreground daemon's stderr (the journal, an MCP client's log); ids, kinds, counts, sizes, durations and codes stay. For a support case the owner can grant a timed view with the policy key `logging.supportContent` (`{"until", "grant"}`, at most 31 days; see [configuration](configuration.md)): each line that then shows content starts with `[support-content]`, and redaction resumes by the clock when `until` passes. The other lines are classed by their wording (a failure or refusal is `error`, `WARNING` / `⚠` is `warn`); that is a filter on free text, not a promise about each line. A background daemon writes through this filter into `daemon.log`; a foreground run filters its stderr only when a level or format is asked for. The process that merely *launches* `-d` is never filtered.
- **Timestamps, JSON.** Each line of `daemon.log` starts with an ISO timestamp. `ZALO_LOG_FORMAT=json` writes one JSON object per line instead (`{"ts","level","account","msg"}`) for a log shipper.
- **Rotation.** `daemon.log` rotates by size, `daemon.log` → `daemon.log.1` → … → `daemon.log.<keep>`: `ZALO_LOG_MAX_SIZE` (default `50m`, at least `4k`) and `ZALO_LOG_KEEP` (default 3; 0 just starts over). A new file begins with a `log rotated` line. On Windows a rename can be refused while something (a `tail`, an editor) has the file open; the daemon then keeps appending and tries again after another megabyte.
- Cap it with a drop-in, as use case c's [`journald.conf.d/zalo.conf`](config-samples/use-cases/c-vps-few-accounts/etc/systemd/journald.conf.d/zalo.conf) does (`SystemMaxUse=500M`, a month), or `RuntimeMaxUse=` for a volatile journal.
- **`policy-audit.log`** (one line per policy change or refusal, keys and revisions only) is never rotated by the engine: `fleet generate` writes `zalo-policy-audit.logrotate` (weekly, a year kept, `copytruncate`) for `/etc/logrotate.d/`.
- **Lines that mean something is wrong right now** (as `mcp start` prints them; `listen` reports the same events with a `[listen]` prefix or none, and in places different words):

| Log line | Meaning | Action |
|---|---|---|
| `[mcp] Another Zalo session took this account (<via>). Not reconnecting: that would evict it in turn.` (`listen`: the same words with `[listen]`; a `Zalo says why: <title>: <text>` line may follow) | Another session of the same login took the socket (a second copy of these credentials, a second tab of one browser); the newcomer wins. Always-on: the daemon stops (exit 3). On-demand: `presence: another session took the account; yielded until the user confirms a resume` and `account <id>: … -> yielded` follow, and the daemon stays up refusing requests (`YIELDED`) | Close the other session, then `zalo-agent presence resume --yes` (on-demand) or start the unit (always-on). Restarting alone only restarts the contest (§4.2) |
| `[mcp] account <id>: the saved session ends on <date> (N day(s) left); log in again before then with a QR login (…)` (`listen`: the `session_expiring` event; also once at start: `The saved session ends on <date> …`) | The saved login ends by itself about 90 days after its QR login (Zalo never renews it). Said once per threshold, 14, 7, 3 and 1 days left and once ended, also as a `session_expiring` webhook event | Before that date: `za --account <id> login` (scan the QR), then `za fleet restart <id>`, or the fleet controller's QR add. The device id is kept, so the offline queue survives. With a public address the daemon opens a renewal link itself (§4.10) |
| `[mcp] renewal link opened (<why>), valid until <time>`, then `account <id>: the saved session ends on <date> … A renewal link is open until <time> UTC (renewUrl) …` | The daemon opened a one-time QR login page for the login's renewal (the link itself is in the `session_expiring` event, never the log) | Make sure the event reaches the account's owner; they open `renewUrl` and scan with the account's phone |
| `[mcp] renewal: a scan by another account was refused; nothing was changed` | A phone of another Zalo account scanned the renewal page | Nothing; the link stays open for the right phone |
| `[mcp] Renewal: the new login is saved; switching this daemon to it.`, `The renewal's new login replaced the old session (<via>); switching to it.`, then `account <id>: the saved login was renewed by QR; it now ends on <date> …` | The renewal went through: the daemon uses the new login without a restart (`session_renewed`) | Nothing. A reconnect gap is filed and the self-heal pulls it |
| `[mcp] The login was refused (3 of 3): <reason>`, then `presence: signed out (Zalo refuses the saved login); waiting for a new login` and `account <id>: … -> signed_out` | The login that follows a refused session was refused three times in a row, so the credentials are dead: usually a QR login into Zalo in a browser elsewhere took the account's one web login. The daemon stays up and refuses every request (`SIGNED_OUT`); with `ZALO_EXIT_ON_SIGNED_OUT=1` it exits 4 instead. `The login failed (<reason>); asking again.` is a network or server failure instead: the daemon keeps asking and does not exit | Refused: re-run `zalo-agent login` interactively, then restart the daemon (or the fleet controller's QR add, which restarts it). Failed: nothing, unless it goes on for hours |
| `[mcp] Pinned account login failed: Đăng nhập thất bại: The session key was improperly submitted …`, then `[mcp] Zalo refused this account's saved login: starting with no Zalo connection …` | Zalo refused the saved login when the daemon started (another browser or device took the account's one web login, or it was signed out from the phone). Since 3.16.1 the daemon stays up signed out, serving its port and status and refusing requests (`SIGNED_OUT`), and leaves the revoked marker so a restart stays signed out; before, it exited 1 and its unit restarted it every few minutes with its port closed. `listen` exits 4 instead. Any other start failure (no network, the lease, no saved login) still exits 1 and is retried | Re-run `zalo-agent login` interactively, then restart the daemon (or the fleet controller's QR add) |
| `[mcp] Pinned account login failed: account locked by Zalo (code 210): …` (or 212), then `[mcp] Zalo locked or restricted this Zalo account: starting with no Zalo connection …`; while running, `Zalo locked or restricted this account: …` and `account <id>: … -> locked` | Zalo locked or restricted the Zalo account itself (210: the account is locked; 212: its identity is not valid). No login fixes it, so the daemon stays up `locked` at the first such answer, serving its port and status and refusing requests (`ACCOUNT_LOCKED`), and leaves `revoked.json` with `via: "account-locked"` so a restart stays held; with `ZALO_EXIT_ON_SIGNED_OUT=1` it exits 4. `listen` exits 4 with the marker | The account's owner contacts Zalo support; once Zalo unlocks it, `zalo-agent login` (or the fleet controller's QR add), then restart the daemon |
| `Zalo refused this sign-in. It has turned on a check that this client cannot pass, and that may be the reason. …`; `account <id>: … -> client_check_required` | Zalo refused a sign-in while it has a check on that this client cannot pass and does not try to. It may be the reason, or the saved login may simply have ended. The daemon tries once, stays up `client_check_required`, refuses requests (`CLIENT_CHECK_REQUIRED`) and leaves `revoked.json` with `via: "client-check"`; the saved login and device are kept. With `ZALO_EXIT_ON_SIGNED_OUT=1` it exits 4; `listen` refused at start exits 4 with the marker. The check being on stops nothing by itself: a `login_notice` says so and sign-in goes on. The recorded settings and the last refused sign-ins (`code`, `text`, `enforced`, `apiVersion`) are in `/status` under `clientCheck` and in the account's `client-check.json` | Look for a newer version, then try once: `zalo-agent fleet restart <account> --take-back`. If another browser signed in to the account, add it again by QR |
| `[mcp] presence: parked (<why>)`, `Parked: the socket is closed until something needs it.`, later `presence: waking (<why>)` and `Parked since <time>: catching up from Zalo's offline queue` | On-demand presence closing the idle socket and opening it again for a request (§4.10) | Nothing. A wake that keeps failing logs `presence: the wake failed: <reason>` |
| `[mcp] Logged in again. Restarting the socket.` (after `Zalo refused this session (<kind>, code N). Logging in again.` or `No usable socket after N tries. Logging in again in case the session was refused.`, then `Logging in again in 5.0s (<why>).`) | An in-process re-login after Zalo refused the session | Expect a reconnect gap and a self-heal result next. The tools follow the new session (§1.1) |
| `[mcp] Daemon channel unavailable: <reason>` | `startDaemonChannel` failed | Attachment sends will open their own session, which evicts this daemon, and `zalo-agent sync` will refuse. Restart |
| `[mcp] Disconnected (code: N). Auto-retrying... (socket was up 37m00s; stage in progress: messages for 5m00s; worst event-loop stall since the last check 4.0s)`, then `[mcp] Reconnecting in 5.0s (reason 1006, attempt 1)` | A drop. The bracket says how long the socket had been up, which sync stage held it, and whether the process had been blocked. Code 1006 has no close frame: the supervisor retries by Zalo's own table (a pause, the endpoint changed after repeated failures) | A reconnect gap is filed when the socket is back, and the self-heal pulls it. A `blocked` line just before it (below) points at this process rather than the network |
| `[mcp] Coverage gap (<reason>) since <time>: recovering it now from Zalo's offline queue …` | A startup or reconnect gap was filed | Nothing yet; read the self-heal line that follows |
| `[mcp] self-heal: recovered N message(s) (…); covered since <time>; closed N gap(s).` | The catch-up drained every message queue | Nothing, unless a `stays pending` line follows it |
| `[mcp] self-heal: asked again for the older gap <from> → <to>: <n> message(s) came back, stored without waking anyone; …` | A gap from before the saved position was asked for once more (§4.5) | Nothing when it says closed; else run the `sync` command it prints |
| `[mcp] self-heal: … stays pending (…) — close it with: zalo-agent sync --from <date>`, or `… not finished: <queue> (<reason>), so no window is marked covered …` | The part of the window the offline queue could not cover. After `not finished`, that queue is asked again from the same place, before the gap: on this connection after 1, 4, 15 and 60 minutes, and at the next connect | Run the printed `sync` command, which needs a phone tap (§4.5) |
| `[mcp] self-heal: Zalo reports it dropped part of <queue> (…) … recorded as a gap — close it with: …` | The server evicted or reset a queue, so those messages are gone from it | Same: run the printed `sync` command |
| `[mcp] message not stored: <reason>` | A live message was not written to the cache | Investigate. This is data loss, and no gap is filed for it (§1.5) |
| `[mcp] [sync:messages] started (days=90 …)`, then `+4m05s progress: batch 3/50 — …` per phase, `still running: +…, last progress … ago (…)` every minute, and `finished in …: messagesSaved=… reason=…` or `failed after …: <message> (code N)` | A sync stage this daemon runs (`zalo-agent sync`, `msg history`, the `zalo_sync` tool) writing what a direct `zalo-agent sync` prints. Live messages arriving meanwhile are summarized (`stored N live event(s)`), not listed | A `still running` line whose "last progress" keeps growing is a stall, not work |
| `[mcp] event loop was blocked for 6.2s while the messages stage was running: socket pings and reads were not served in that time` | The process was too busy (decoding and storing a large restore) to answer the socket | A close 1006 can follow, because the socket's pings go unanswered meanwhile. Splitting the window (`--days`, `--from`) into shorter runs keeps each one smaller |
| `[mcp] [sync:messages] the socket was lost mid-stage; waiting up to 120s for the daemon to reconnect`, then `the daemon reconnected after 7.3s; resuming the stage` or `did not reconnect within 120s; the stage ends with what it has` | A restore lost its socket. The daemon re-logs-in by itself; the stage only waits for it, then re-requests the batches that never arrived (up to 3 times per restore). Zalo may ask for one more tap on the phone | If it ends with what it has, run `zalo-agent sync --from <date>` for the rest |
| `[mcp] names deferred: Zalo is limiting lookups (getUserInfo: code 221: …); none are asked for until <time>, and the names left blank are filled in later` | Zalo refused profile lookups (names for non-friend senders). The refusal is not retried: every lookup of the daemon rests for 10 minutes, a restore asks no more for the rest of its run, and the names it did not get are queued (`accounts/<ownId>/sync/names-deferred.json`) and filled in at the end of the restore or the next one, once lookups rest no more; the MCP server also does it by itself, a minute after it starts and every half hour. 1-1 conversations stored under an internal id (`oneone/…`) meanwhile are moved to their user then. Said once, not per batch | Send the `code N: …` text if it keeps happening. A restore's non-friend name refresh logs `profile refresh: Zalo is limiting lookups …; stopped with N peer(s) left` instead, and parks the refused ids for an hour; `ZALO_SYNC_NAME_REFRESH_MAX` is an opt-in cap (unset = all) |

> [!CAUTION]
> **Never log the bearer token, the channel token, proxy passwords, cookies or IMEI.** `maskProxy()` exists for the proxy case. `zalo-mcp` wrapper releases up to `1.0.15` print their child's full command line, `--auth <token>` included, to stderr on every start (§5.4), so such an install puts the token in whatever collects its stderr. `1.0.16` logs `--auth ***` instead; treat a token that an older wrapper started with as logged. If you build log shipping, remember what the journal holds: thread and message ids from `mcp start`, and the full text of every message from `listen`, which prints each event it reports. Treat the log pipeline with the same confidentiality as the database (§5.2).

### 4.4 Scheduled maintenance

`fleet generate` writes three timers beside the unit; enable them with `systemctl enable --now zalo-mcp-purge.timer zalo-fleet-check.timer zalo-backup.timer`:

| Timer | Runs | Why |
|---|---|---|
| `zalo-mcp-purge.timer` (hourly, random minute, `Persistent=true`) | `fleet purge --yes` | Quota and retention for an account whose daemon is stopped (a running daemon purges on its own every `retention.purgeEvery`, and is asked when it is behind). Delete-only, under the account's `daemon.lock` |
| `zalo-fleet-check.timer` (every 5 minutes) | `fleet status --check` | Exit 1 unless every account is `ok`, `idle` or `degraded` (a `yielded` or `signed_out` account fails it: a person has to act), with one journal line per failing account saying what to do: the unit then shows in `systemctl --failed`. Add `OnFailure=` to be told (mail, ntfy, a webhook). It also fails an account whose saved login has 7 days or fewer left, or has ended (`<id>: session ends <date> (N day(s) left) - log in again by <date>: za --account <id> login, then za fleet restart <id> …`); from 14 days the same line is a warning that passes |
| `zalo-backup.timer` (nightly, 03:00 to 03:30) | per account `db backup` and its `keyring.json`, then the config dir without databases, media and runtime files, into `/var/backups/zalo` (14 days kept) | §4.6 |

**Media and message age** are rules, not a prune job: `retention.media` / `retention.messages` (`keep` or `<N>d`) in the runtime policy (`za --account <id> policy set retention.media 180d`) or `storage.json`, applied by the daemon and the purge timer. The old `sync-media --prune` timer is not needed, and was a second writer to `zalo.db` beside the daemon (§1.5).

### 4.5 Restarting without losing messages

Say this plainly, because the marketing version of it is false:

> [!CAUTION]
> **There is still no restart without a window.** Zalo permits one session, so you cannot start the replacement before stopping the incumbent (the standard blue/green move is exactly the `3000` eviction), and whatever arrives in between is not seen live. Since 2.0.0 the daemon closes that window itself on the next connect, from Zalo's offline queue, with no phone tap. What the queue no longer holds stays a pending gap, and the only repair for that is `transfer-sync-v2`, which **requires a physical tap on "ĐỒNG BỘ NGAY" on the owner's phone**.

**How the daemon heals a window** (`src/core/self-heal.js`, and the "How the daemon self-heals" note on `reportGap` in `src/commands/listen.js`):

- Every window the socket was down is first recorded in `sync_gaps`: at startup, from `lastConnectedAt` (the heartbeat stamps it every 60 s while connected, and the SIGINT handler at shutdown); after a reconnect, from the first observed drop. `recordGap` clamps a gap to 14 days (`MAX_GAP_MS` in `src/core/sync.js`) and ignores anything under one second.
- On every authenticated handshake (the cmd 1 frame, read by `src/zalo/listener/socket-tap.js`), the daemon asks each message queue the handshake lists (`510_1` for 1-1, `511_1` for groups) for everything after the newest message it has stored. The queues are drained one at a time, the message queues first and then the `603` control queue (asked all in the same moment, Zalo answered this client only the first); each pages until the server says there is no more, with no page cap: the whole catch-up has one deadline of 480 s. A queue answers in about 0.1 s, even an empty one, so a page that gets no answer within 30 s ends that queue on this socket; a queue unanswered then, or at the deadline, is not finished, so its gaps stay pending. It is asked again while the same connection lasts, after 1, 4, 15 and 60 minutes, and at the next connect or wake; after an error from Zalo only at the next connect. A cursor that stops moving ends the read as `stalled` (`src/zalo/queues/offline-queue.js`). What comes back is written insert-if-absent, tagged `raw_data.src: "offline"`, and is not acknowledged to Zalo (no `532`); acknowledgements of live messages wait until the catch-up is over. Live traffic keeps arriving and being stored meanwhile.
- A gap is resolved only for the window that pull actually covered: every queue drained, each from a known cursor. A queue that times out, stalls, hits the page cap or is reset covers nothing. A queue the server reports as evicted or reset is recorded as a gap of its own. Whatever remains stays pending and is logged with the exact `zalo-agent sync --from <date>` run that closes it.
- **An older gap is asked for once more.** Before 4.1.0 a live message could move the saved position past a gap that was not caught up yet. For a pending gap like that the daemon asks the queue again, once per gap (up to three times when no answer comes, on three connections), 15 s after the normal catch-up, one gap at a time, from before the gap to its end. What comes back is stored as `offline` and handed to no agent, webhook or notifier. The gap closes only when the last message stored before it comes back too, in every queue: a queue that forgot the window answers as if there had been nothing. Otherwise it stays pending with `askedAgainAt` in `zalo_coverage`, and `sync` closes it.
- It holds the daemon's stage lock, so it waits behind a running `sync` stage or `msg history` fetch and never shares the socket with one.
- The daemon never starts the phone-backed restore on its own; only a `zalo-agent sync` that a person typed does.
- **A parked window is a planned gap.** Under on-demand presence (§4.10) the time the socket was parked is filed as an `idle` gap and pulled back from the offline queue on the next wake, like a restart window; health and `fleet status` do not warn about it. What the queue no longer holds becomes a real gap, `idle-evicted`, with the `sync --from` advice.
- **The queue belongs to a device.** Zalo keeps the offline queue per device id (imei). A QR re-login keeps the account's device id (the saved user agent and imei are presented again), so the queue survives it; a first login, a login after `logout` deleted the credentials, or another account gets a new device id. Coverage never starts before the device id came into use: the saved credentials carry `deviceSince`, and the window before it stays a pending `new-device` gap with its `sync --from` command, unless a phone-backed restore reached past it. `login` says which it was (`Device: the same device id …` / `Device: a new device id …`).
- **A queue overflow is repaired for groups.** When Zalo says it dropped part of the group queue (`evict`, a queue reset), the self-heal reads the groups' cloud message store (most recently active first, at most 50 groups and 200 messages each) and closes the group gap when every group was read back to it; a 1-1 overflow stays pending. Either way a `queue_overflow` event goes to the webhook, the MCP buffer and `listen`'s output.
- Zalo does not publish how far back its offline queue reaches: after a long outage, check `sync_gaps` and restore what is still missing with `zalo-agent sync --from <date>`. `--no-self-heal` records and reports gaps without the catch-up.

**The procedure that minimizes the window:**

1. `systemctl restart zalo-mcp@<ownId>`. `KillSignal=SIGINT` runs the real shutdown path, which stamps `lastConnectedAt` at the moment of the stop; `RestartSec=15` bounds the window.
2. After it is up, check `journalctl -u zalo-mcp@<ownId> -n 80` for `[mcp] Sync & upload channel ready on 127.0.0.1:<port>` (your proof the channel is republished, so `zalo-agent sync` will route rather than refuse), and for the self-heal result line.
3. If anything stays pending (a `stays pending` or `not finished` line, `pendingCount` above 0 from `zalo_coverage`, or the query in §4.7), close it from **any** shell on the box. The daemon keeps listening throughout, because the stage runs on its socket over `POST /sync/messages`:
   ```bash
   zalo-agent sync --plan                     # stages, order, routing (socket→daemon). Sends nothing
   zalo-agent sync --from 2026-09-28          # the date the log or zalo_coverage printed; then tap the phone
   ```
4. If you run `listen` rather than `mcp start`, the procedure is the same; its startup banner prints the gap, the exact `--from` date, and how many older gaps are pending.

> [!WARNING]
> `recordRestoreSuccess` only clears a gap lying **wholly inside** the restored window (`src/core/sync-v2/index.js`). A run started from a later date succeeds and leaves the gap pending anyway. Use the `--from` date the tool printed, not a rounder one. `zalo_coverage`'s `command` is dated from the oldest pending gap's UTC day, so it covers all of them.

### 4.6 Backup

Back up **`~/.zalo-agent-cli/` in full**, and restore it in full.

```
~/.zalo-agent-cli/
├── accounts.json                  # registry; changed under a lock, replaced atomically (0600)
├── accounts.json.bak              # the registry as it was before the last change
├── accounts.json.lock             # runtime, only while a change is in progress; exclude
├── credentials/cred_<ownId>.json  # saved login: imei, cookie, user agent; sealed (0600)
├── storage.json                   # key provider + dkey layer settings (optional, no secret)
├── mcp-config.json                # MCP config (optional; may hold a webhook or OAuth secret)
├── .env                           # machine settings every command reads (0600)
├── fleet.json                     # the fleet's port table
├── tenants/  users/               # tenant and user policies (sealed) and their keyring; users/.always-on.json (when each account became always-on)
├── admin/admin-token.json         # the admin token's hash (sealed)
├── policy-audit.log               # who changed which policy key, when (no values)
├── qr.png                         # last login QR; transient, exclude
├── login-slots/  connect-slots/  qr-flows/  tmp/   # runtime; exclude
├── sync-assets/                   # regenerable: the restore's decryption assets, one folder per build
├── zalo-web-version.json          # regenerable: the protocol version Zalo's chat page declares (ZALO_API_VERSION_AUTO)
└── accounts/<ownId>/
    ├── keyring.json                        # the account's keys, wrapped by the key provider; back up WITH the credentials
    ├── policy.json                         # the account's runtime policy (sealed)
    ├── quota-state.json                    # the quota clock (level, overSince, purgeAt) and the last purge pass
    ├── zalo.db  zalo.db-wal  zalo.db-shm   # back up as one unit
    ├── media/                              # the large part (unless media.downloadDir moves it)
    ├── sync/                               # regenerable: an older zproto-cache/ (now under sync-assets/)
    ├── webhook-outbox.db (+ -wal, -shm)    # events queued for the webhook receiver (encrypted, same keyring); back up with the account (§4.7, `mcp webhook status`)
    ├── cloud-key-auto.json                 # the daemon's automatic zCloud key requests: a failed try, a phone refusal; regenerable
    ├── kicked.json                         # left by an exit on a kick (fleet status shows it); cleared on the next connect
    ├── daemon.lock                         # runtime; exclude
    └── daemon-channel.json                 # runtime, 0600; exclude
```

- **`accounts.json` and `credentials/cred_<ownId>.json` are mode `0600`, and that is deliberate** (`src/core/accounts.js`, `src/core/credentials.js`). Your backup must preserve it, and the modes of `zalo.db` and `media/` too (§4.2 `UMask`). Use `tar --preserve-permissions`/`-p`, `rsync -a`, or a filesystem snapshot. A backup that lands the credentials world-readable has leaked a live Zalo login.
- **`keyring.json` travels with the credentials.** Since 3.0.0 the saved login and the other secret files are sealed under the account's keys, and those keys open only through the key provider of the machine that made them ([security.md](security.md)). A restore onto another machine or user needs the same provider there (the same KMS key, the same passphrase) or an `account security provider` move before the backup; under DPAPI or systemd-creds the files open only on the original machine, so a disaster-recovery plan is a new QR login.
- **`sync/` and `sync-assets/` are regenerable.** `<config dir>/sync-assets/` (and an older `sync/zproto-cache/`) holds the assets `transfer-sync-v2` fetched from Zalo's CDN; they are fetched again on the next restore, and a kept copy lets a restore run while that fetch fails. The phone-backed restore generates its own key pairs per run. Backing `sync/` up is harmless; losing it costs nothing.
- **Exclude `daemon.lock` and `daemon-channel.json`.** They are pid-stamped runtime state. Restoring them is usually harmless (both are reclaimed by a liveness check) but pointless, and a restored lock on a machine where that pid happens to belong to a live process will block a start.
- **Quiesce the database, or snapshot it correctly.** Copying `zalo.db` while the daemon writes gives you a torn file. Stop the unit (the self-heal then pulls the window back, §4.5), or take a filesystem snapshot of the whole directory. Since 3.0.0 `sqlite3 zalo.db ".backup …"` cannot open the encrypted file and the driver's backup API refuses it; **`zalo-agent db backup --out <file>`** writes an online, encrypted, verified copy (a consistent snapshot while the daemon runs; it never overwrites a file). With the accounts on a network filesystem, write it to a local disk and give the timer a quiet hour: a daemon that keeps writing makes the copy hold its writes once, for as long as the file takes to read (15 to 30 s for 1.5 GB at 100 to 50 MB/s); messages wait in memory meanwhile. **A copied or backed-up `zalo.db` opens only together with its `keyring.json` and the same key provider** ([security.md](security.md) §7).
- **A restored `zalo.db` brings its bookkeeping with it.** The next start files a startup gap from the snapshot's `lastConnectedAt` (clamped to 14 days), and the self-heal asks the offline queue from the snapshot's cursors; whatever the queue no longer holds stays pending for `sync`.
- **Encrypt the backup at rest.** It contains the account's saved login and the full message history. See §5.2.
- **On a fleet host the backup timer does this nightly** (§4.4): `<id>-<time>.db` (an online `db backup`), `<id>-<time>.keyring.json`, and `config-<time>.tgz` (the tree above without `zalo.db*`, `webhook-outbox.db*`, media and the runtime files), into `/var/backups/zalo`, 14 days kept. Copy them off the machine. **The storage passphrase is not in the backup**: keep it in a password manager; with it, the backup opens on a new machine (use case c, "Backups").
- **Test the restore without contacting Zalo.** Restore into a scratch `HOME` (`USERPROFILE` on Windows), then run `zalo-agent account list` and `zalo-agent account security status` (the `account` group skips auto-login, in the `preAction` hook of `src/index.js`). The second opens the restored `zalo.db` with the restored keyring and must say `encrypted` for it; anything else means the keyring or the provider did not come back with it. Then `zalo-agent --json db query "select count(*) as n from messages"` and `zalo-agent db verify` (both local, no login) read the restored rows and check their row MACs. Do not use `status` for this: it is outside the skip list, so it logs in over REST with the restored credentials first.

### 4.7 Monitoring

A daemon reports on itself in four ways. The first three are HTTP routes of `mcp start --http`; the CLI view works for `listen` too, which has no HTTP port (`src/core/daemon-health.js`).

| Route | Auth | What it answers |
|---|---|---|
| `GET /health` | none | Liveness: `status` (always `"ok"` while Express answers), `uptime`, `threads`, and the socket: `socket` (`starting`, `up`, `down`, `stopping`, and the ones that say why it is not up: `idle` (parked by on-demand presence; it wakes on demand), `maintenance` (Zalo is down for maintenance and the daemon waits), `relogin` (Zalo refused the session and the daemon is logging in again), `kicked` (another session took the account; the daemon will not reconnect), `yielded` (on-demand: another session of the login took the socket; waiting for `presence resume`) and `signed-out` (Zalo refuses the saved login; waiting for a QR re-add), `client-check-required` (a sign-in was refused while Zalo has a check on that this client cannot pass) and `locked` (Zalo locked or restricted the Zalo account itself, with Zalo's `code`; waiting for a person)) and `ready` |
| `GET /ready` | none | **200 while the Zalo socket is up, or parked `idle` by on-demand presence** (the process serves and wakes on demand), else 503 with `{ready, socket}` (also while `yielded` or `signed-out`): for a load balancer or supervisor that should stop sending work to an offline account |
| `GET /status` | bearer | Everything below, as JSON, with `accountState` and a `presence` block (mode, state, open holds by kind, `lastWakeMs`, `lastCatchUpMs`, metered connected time) |
| `GET /metrics` | bearer | The same as Prometheus text: `zalo_up`, `zalo_socket_*`, `zalo_last_event_age_seconds`, `zalo_webhook_*`, `zalo_coverage_gaps_pending`, `zalo_session_days_left`, `zalo_buffer_*`, `zalo_process_*`, `zalo_eventloop_lag_*`, and for presence `zalo_presence_state{state,mode}`, `zalo_presence_last_wake_seconds`, `zalo_presence_last_catch_up_seconds`, `zalo_presence_connected_seconds_total`, `zalo_presence_wakes_total` |
| `GET /zalo/presence` | bearer | The on-demand presence of this account: mode, state, holds and leases (counts only, never a holder) |
| `zalo-agent mcp start --status` / `listen --status` | local | The same snapshot, printed (`--json` for scripts) |

`/status` holds: the socket (state, how long, reconnects, last close code), the age of the last event and the last message, incoming message and per-kind event counts, pending coverage gaps, the running sync stage, the webhook outbox (queued, dead-lettered, oldest wait, last error, delivered), the live buffer, memory, event-loop delay, and a `warnings` list with `status: "degraded"` when something needs attention (socket down 2+ minutes, a webhook backlog older than 5 minutes, dead letters, unrecovered gaps, a 3+ second stall).

```bash
curl -s http://127.0.0.1:3847/health
# {"status":"ok","uptime":123,"threads":5,"socket":"up","ready":true}
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3847/ready          # 200 (up or idle), or 503 while down, yielded or signed out
curl -s -H "Authorization: Bearer $ZALO_MCP_AUTH_TOKEN" http://127.0.0.1:3847/metrics | head
```

Prometheus scrape and alert rules are in [`config-samples/monitoring/`](config-samples/monitoring/): a job per account (each daemon has its own token) and twelve rules: unreachable, socket down (an `idle` account is skipped), reconnect loop, a connected account that went silent, webhook backlog, dead letters, unrecovered gaps, a blocked event loop, memory, a recent restart, and the saved login ending (`zalo_session_days_left`: a warning from 14 days, a page from 3; a login ends by itself about 90 days after its QR scan). For `yielded` and `signed_out`, which no restart fixes, alert on `zalo_presence_state` or on the `account_state` webhook events (§4.10). **Do not publish `/metrics` or `/status` through the reverse proxy**; scrape them from inside the network.

> [!NOTE]
> **`status: "ok"` in `/health` is liveness only.** It stays `ok` while the socket is down. Read `socket` / `ready`, or use `/ready`. A daemon whose socket dropped and whose re-login keeps failing for lack of a network is `down` here; one whose login Zalo refuses is `signed-out` and stays so until the account is added again.

> [!WARNING]
> **A running daemon is not necessarily a healthy account.** The routes above cover the socket, the webhook and the gaps. Alert on these as well:
>
> 1. `systemctl is-active zalo-mcp@<ownId>` (or the check timer, §4.4): catches the fatal exits. A `yielded` or `signed_out` daemon is still active: watch `account_state` (the webhook, `/status`, `presence status`) for those.
> 2. `uptime` resetting: catches restart loops (the unit never gives up on its own, so this is where they show).
> 3. Journal matches on `Another Zalo session took this account`, `The login was refused`, `-> yielded`, `-> signed_out`, `Daemon channel unavailable`, `message not stored`, and the self-heal's `stays pending`, `not finished` and `dropped part of`.
> 4. **`threads` stuck at a constant, or the newest `timestamp` in `zalo.db` going stale.** This is the only signal that distinguishes "connected and quiet" from "silently not receiving". A read-only query is the best liveness probe you have:
>    ```bash
>    zalo-agent --account <ownId> --json db query \
>      "select (strftime('%s','now')*1000 - max(timestamp))/60000 as minutes from messages"   # minutes since last message
>    ```
>    Alert when that exceeds your quietest plausible period. It reads beside the running daemon and needs no login (`zalo.db` is encrypted since 3.0.0, so `sqlite3` cannot run it; the running server's `zalo_coverage` / `zalo_sync_status` answer too).
> 5. Disk free on the media filesystem (§3.3).
> 6. **Pending coverage gaps**, which `listen` and `mcp start` both record: `select count(*) from sync_gaps where status='pending';`, or ask the running server, which also names the `sync` run that closes them:
>    ```bash
>    curl -s http://127.0.0.1:3847/mcp \
>      -H "Authorization: Bearer $ZALO_MCP_AUTH_TOKEN" \
>      -H 'Content-Type: application/json' \
>      -H 'Accept: application/json, text/event-stream' \
>      -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"zalo_coverage","arguments":{}}}' \
>      | sed -n 's/^data: //p' | jq -r '.result.content[0].text' | jq '{pendingCount, command}'
>    ```
>    `zalo_coverage` is read-only and sends nothing to Zalo (`src/core/coverage.js`). The token in that command line is in `curl`'s argv; a job on a shared host should read the header from a file with `-H @<file>` instead.

### 4.8 Many accounts: the fleet commands

One account is one daemon (§1), so a hundred accounts are a hundred of them, each with a port, a token and a unit. `zalo-agent fleet` does what an operator would otherwise script (`src/core/fleet.js`, `src/commands/fleet.js`):

| Command | What it does |
|---|---|
| `fleet generate [accounts…] --out <dir> [--base-port N] [--domain <host>] [--provider passphrase\|systemd-creds\|kms\|none] [--etc-dir --backup-dir --user --home --bin]` | Writes the systemd template unit and, for the passphrase provider (the default), its `LoadCredentialEncrypted=` drop-in; the purge, health-check and backup units and timers; `common.env` (units only) and `home.env` (the service user's `~/.zalo-agent-cli/.env`, read by every command: machine paths); one `accounts/<id>.env` per account with its port, a **generated 256-bit token** (mode `600`, never printed) and with `--domain` its `ZALO_MCP_PUBLIC_URL=https://<host>/a/<id>`; `storage.json`; `za`; the polkit rule; a logrotate rule; the port table; and with `--domain` a Caddyfile that serves every account under `/a/<id>/` and answers 404 for `/metrics`, `/status` and `/zalo/admin/*`. It prints the install steps with the paths it used. An existing file is never overwritten (`--force` replaces the plain ones; a token in use is kept unless `--rotate-tokens`). The same files as `docs/config-samples/`; a test holds the two together. |
| `fleet purge [accounts…] [--dry-run] [--yes]` | The quota/retention purge for every account here: an account with no daemon is purged in place under its `daemon.lock`; a daemon whose last check is older than `retention.purgeEvery` × 2 is asked to run it; the rest are left alone. For a timer: `fleet generate` writes `zalo-mcp-purge.service` + `.timer` (hourly). Guarded: exit 2 without `--yes`. |
| `fleet serve [--http <port>] [--host <addr>] [--env-dir <dir>] [--listen] [--public-url <url>] [--domain <host>]` | The fleet controller: one account-lifecycle admin API for the host, under `/zalo/admin`, admin credential only (an agent token is refused). Lists accounts with their `account_state`, starts/stops/restarts them (systemd units through the polkit rule, or spawned daemons), relays presence wake/park/resume (`POST /accounts/<ownId>/presence/wake|park|resume`), runs a **guarded** logout or removal (409 with a single-use `confirmToken` first, then `X-Confirm`), streams `account_state` as SSE (`GET /events`), and adds an account by QR (`POST /accounts/qr`). Holds no account lock and no Zalo socket. |
| `fleet ports [--base N]` | The port of each account, kept in `fleet.json`. A port is assigned once and never moves; a new account takes the lowest free one. |
| `fleet status [accounts…] [--check] [--down-for <seconds>] [--json]` | One table for every account, asked over each daemon's loopback channel (no port or token needed): state, pid, socket and its age, last event, webhook queue and dead letters, gaps, memory. States: `ok`, `idle` (the socket is parked by on-demand presence; it wakes on demand, never `down`), `degraded` (warnings: a backlog, dead letters, gaps), `starting`, `maintenance` (the daemon waits for Zalo to come back), `relogin` (a login being redone after a refused session), `yielded` (on-demand: another session of the same login took the socket; the daemon stays up and refuses requests until `presence resume --yes`), `kicked` (another session took the account: restarting would only evict that session in turn; also shown for a daemon that has already exited on a kick, from the `kicked.json` it leaves in the account folder until it connects again or the account logs in again, with `kicked.via` and Zalo's reason in `--json`), `signed_out` (Zalo keeps refusing the saved login; the daemon stays up and refuses requests until the account is added again by QR), `down` (socket down 3 minutes or more, `--down-for`), `unresponsive` (a daemon holds the lock but does not answer), `stopped`. `--check` exits 1 unless every account is `ok`, `idle` or `degraded`, and prints one line per failing account with its state and what to do (`yielded`: close the other session, then `presence resume --yes`; `signed_out`: add the account again by QR; a restart helps neither). |
| `fleet start [accounts…] [--batch 5] [--stagger 15] [--env-dir <dir>] [--listen] [--dry-run]` | Starts the daemons that are not running, **in shuffled batches** with a pause between them, so accounts set up together do not log in together. An account its `zalo-mcp@<id>` unit runs is started with `systemctl start`; any other is spawned, `--env-dir` giving it its own `<id>.env` (token, webhook) without a secret on a command line. |
| `fleet restart [accounts…] [--unhealthy] [--all]` | Restarts the named accounts, or with `--unhealthy` only the ones that are `down` or `unresponsive` (a restart does not fix a webhook receiver, so a backlog is left alone): `systemctl restart` for a unit, stop and spawn otherwise. A bare `fleet restart` restarts nothing. |
| `fleet stop [accounts…]` | Each daemon's graceful shutdown; `systemctl stop` for a unit (a plain stop would be undone by `Restart=always`). |

**Start-up spreading inside the daemon.** Every start logs in and loads the friend and group lists, so a fleet restarting together does all of it at once. `ZALO_START_JITTER=30` makes a daemon wait a random 0–30 s before logging in, and `ZALO_LOGIN_SLOTS=3` lets at most three daemons on the machine be between "about to log in" and "lists loaded" (slots are files in `<config dir>/login-slots/`; a daemon over the cap waits, and goes ahead anyway after `ZALO_LOGIN_SLOT_WAIT`, 900 s by default, so a stuck slot never keeps an account offline; a slot whose daemon died is reclaimed). Both are off by default and work under any supervisor. The daemon log says `start-up jitter: waiting …`, `waiting for a login slot` and `got login slot …`. Under on-demand presence the same spreading applies to wakes: `ZALO_CONNECT_SLOTS` (§4.10).

**Which supervisor.** For each account `fleet start|stop|restart` asks systemd whether its `zalo-mcp@<id>` unit is loaded and running, starting, stopping, `failed` or enabled; then it goes through `systemctl`, otherwise it spawns. `ZALO_FLEET_SUPERVISOR=systemd|spawn` (the generated `common.env` sets `systemd`) decides for every account. Run as the service user (`za fleet …`), `systemctl` needs the polkit rule; a refused `systemctl` is reported with the `sudo systemctl` line and exits 1. `fleet status --check` suits the check timer or cron; Prometheus (§4.7) suits alerting.

### 4.9 Moving an account to another machine

The data of an account moves with its folder only when the new machine can open its keyring:

| From | How | History | Device |
|---|---|---|---|
| A 2.5.x home (plaintext) | copy `accounts.json`, `credentials/cred_<id>.json` and `accounts/<id>/` **before any 3.0 command runs there**, then `account security migrate --all` on the new machine | kept | same |
| A 3.0 home under DPAPI, the keychain or systemd-creds | first `account security provider passphrase --passphrase-file <f>` on the old machine (the passphrase of the new one), then copy | kept | same |
| A 3.0 home under the passphrase or a KMS key the new machine reaches | copy as it is | kept | same |
| Anywhere | `account export` there, `login --credentials <file>` here | **not kept** (a phone-tapped `sync` restores far less) | same |

Whatever the way: stop every daemon and client of the account on the old machine first, and never start one there again. **Two copies of the same saved login must never run at once**: they kick each other off (an always-on daemon exits 3, again and again; an on-demand one yields and refuses every request until `presence resume --yes`). On the old machine, `logout --no-remote` (`--yes` on 3.0) drops the saved login without ending the session the new machine now uses. Step by step, Windows 2.5.9 to a VPS: [MIGRATE.md](config-samples/use-cases/c-vps-few-accounts/MIGRATE.md).

The passphrase file named with `--passphrase-file` on the old machine is recorded in the keyring. On the new one, when that path does not exist and the service has the systemd credential (`$CREDENTIALS_DIRECTORY/zalo-storage-passphrase`, above), the credential is used (3.0.1; before, the old path won and the keyring did not open). A file named in `storage.json` or `ZALO_STORAGE_PASSPHRASE_FILE` still wins over both.

> [!CAUTION]
> **Upgrading a 2.5.x home to 3.0, on the same machine or another.** The first 3.0 command that opens an account (any of them, `listen` and `mcp start` included) seals its saved login and secret files under the machine's key provider and encrypts `zalo.db`, `webhook-outbox.db` and the downloaded media in place. **Sealing is one-way**: no command turns a 3.0 home back into a 2.5.x one, and a 2.5.x engine cannot read it. So:
>
> 1. **Back up the plaintext home first** (`~/.zalo-agent-cli/`, `%USERPROFILE%\.zalo-agent-cli\` on Windows; and a custom data, media or `media.downloadDir` folder) before the first 3.0 command, with every daemon stopped. That copy is the only way back to 2.5.x, and it holds live logins and every message in clear: keep it encrypted and delete it once 3.0 has run a while.
> 2. **Two copies of one login must never run at once**: not the old install and the new one, not the backup restored somewhere while the original runs.
> 3. **Pick the key provider before the first run** when the data must open elsewhere later (a passphrase or a KMS key; DPAPI, the keychain and systemd-creds tie it to this machine, §4.2).
>
> What the first run does besides: it builds an index over the encrypted messages once (about 2 s on a large database), and seals the media downloaded before 3.0 in the background, handing the event loop back between files, so the socket is served meanwhile.

### 4.10 On-demand presence: park, wake, yield, signed out

Since 3.0.0 a daemon does not keep the account's one socket open for nobody (`src/core/presence.js`, wired into both daemons by `src/core/daemon-presence.js`). It frees the account's web session while nothing needs it, and lets a host run many accounts without hundreds of idle sockets.

**Which daemons.** `mcp start --http` and `listen --daemon` run **on-demand** by default. stdio MCP and a foreground `listen` printing to stdout stay **always-on**. Set the mode per account in the runtime policy (`policy set presence.mode always-on`, applied at once), `mcp-config.json` (`presence`, or `accounts.<ownId>.presence`; `listen -d` reads this block too), or `ZALO_PRESENCE_MODE[_<ownId>]`. Use **always-on for real-time webhooks**: on-demand delivers what arrived while parked only at the next wake.

**How it runs.**

- **Holds.** Anything that needs the socket opens a hold while it runs: an MCP tool call, a `zalo_wait_for_message` / `GET /events/wait`, a CRM lease, a CLI request routed to the daemon (an upload, a `sync` stage, `msg history`, `mcp wait`), `presence wake`, and the start-up catch-up (`connectOnStart`, on by default: the daemon connects once at start, catches up, then parks). A hold opened while parked wakes the socket.
- **Park.** After `presence.idleTimeout` (5 min) with no hold, and never within `presence.minConnected` (60 s) of a connect, the socket closes on purpose. The session, the lock, the HTTP port and the daemon channel stay; `/ready` stays 200, `/health` says `idle`, `fleet status` says `idle` (never `down`). Over `presence.maxWakesPerHour` (12) wakes in an hour, the idle timeout doubles per extra wake, up to an hour.
- **Wake and catch-up.** The next hold reconnects on the same session (a dead one goes the normal re-login way) and the self-heal pulls the parked window from Zalo's offline queue (§4.5): webhooks and waits get those messages then, flagged `catchUp: true`. A periodic catch-up pulse (`presence.catchUpEvery`) is **off** by default.
- **Tools wait by class.** Sends and lookups run at once beside the wake. Cache reads (`zalo_get_messages`, `zalo_get_history`, `zalo_search_messages`, `zalo_list_conversations`, `zalo_coverage`) wait up to `presence.warmWait` (10 s) for the connect and its catch-up and may add `presence: {state, catchUp, coveredUntil}` to the reply. Socket tools (`zalo_sync`, `zalo_forward_message`, a send with a file) and CLI requests over the channel may fail with the retryable **`WARMING`** (`retryAfterSec`).
- **`--no-self-heal` with on-demand is refused at start**: the catch-up is how a parked window comes back. With always-on it still works.
- **Spreading wakes.** `ZALO_CONNECT_SLOTS` (default 0, no cap; the fleet samples set 16) caps how many daemons on the machine wake at once: a slot is held until the first catch-up, at most 60 s; a wake that waited `ZALO_CONNECT_SLOT_WAIT` (120 s) goes ahead anyway. Slots are files in `<config dir>/connect-slots/`.

**CRM leases.** A CRM that has an inbox open says so, so the account stays connected while a person works in it. Behind the account's agent bearer token (the one `/events/wait` takes):

| Request | Answer |
|---|---|
| `POST /zalo/presence/leases {holder, ttlSec?}` | `201 {leaseId, expiresAt, state}`, and the socket wakes |
| `PUT /zalo/presence/leases/<leaseId> {ttlSec?}` | `200`, renewed; `404` once expired (create a new one) |
| `DELETE /zalo/presence/leases/<leaseId>` | `204` |
| `GET /zalo/presence` | mode, state, holds and leases, counts only |

`holder` is the CRM's opaque id (`[A-Za-z0-9_-]`, 1–64), never logged or returned. TTL 90 s by default, 15–600 s; renew every ttl/3. At most `presence.maxLeases` (64) per account (`429` above). Leases live in memory: after a restart the next renew gets `404`. A yielded or signed-out account refuses a lease with `409` and `code` `YIELDED` / `SIGNED_OUT`.

**Yielded (on-demand only).** A kick, another session of the same login taking the socket (a second copy of these credentials, a second tab of one browser; close 3000), no longer ends an on-demand daemon. It lets the socket go and stays up `yielded`: every tool call, lease, wait and CLI request is refused with **`YIELDED`** and what to do. Nothing takes the account back on its own. After the other session is closed, a person confirms with one of:

- `zalo-agent presence resume --yes` (guarded: exit 2 without `--yes`; `--dry-run`)
- `POST /zalo/admin/presence/resume` on the account's server (admin credential)
- `POST /zalo/admin/accounts/<ownId>/presence/resume` on the fleet controller
- MCP `zalo_profile` `presence_resume` (`confirmMode` applies)

Always-on, or `presence.onKick: "exit"`, keeps exit 3, except that an always-on `mcp start` daemon with a Zalo Bot running stays up for the bot alone instead (`kicked`, `account_state` detail `botsOnly: true`): its Zalo socket stays closed and is never reopened, every request that needs the account is refused with `KICKED`, `kicked.json` is written as before, and the bot answers with a notice ([zalo-bot.md](zalo-bot.md)); a restart takes the account back (the fleet controller's `start` of such an account restarts it). A daemon started while the account's `kicked.json` or `revoked.json` is there opens no Zalo connection and comes up `kicked` (or `signed_out`) the same way, with or without a bot, until a take-back: the controller's `start`/`restart` of the account, `fleet start|restart --take-back <account>`, `ZALO_TAKE_BACK=1`, or a login or QR add.

**Signed out (both modes).** When Zalo keeps refusing the saved login (three refusals in a row; usually a QR login into Zalo in a browser elsewhere took the one web login, §0), the daemon lets the socket go, retries nothing, and stays up **`signed_out`**: every request is refused with **`SIGNED_OUT`** ("add the account again by QR"), while its HTTP API, `/status` and the fleet controller keep working. Add it again with `zalo-agent login` and restart the daemon, or with the controller's QR add, which restarts it. **A login also ends by itself** about 90 days after its QR scan (nothing renews it), so this is foreseeable: each daemon sends `session_expiring` (`{event, accountId, expiresAt, daysLeft, expired, threshold, command, at}`) to its log, webhook and MCP buffer once per threshold, 14, 7, 3 and 1 days left and once ended; the fleet controller relays it on `/events` and `ZALO_FLEET_WEBHOOK` and lists `session` per account; `fleet status` shows `LOGIN ENDS` and `--check` fails from 7 days. Renew before the date with a QR login (`za --account <id> login`, then `za fleet restart <id>`, or the controller's QR add): the device id is kept, so the offline queue survives. `ZALO_EXIT_ON_SIGNED_OUT=1` (or `ZALO_EXIT_ON_SIGNED_OUT_<ownId>=1` for one account) keeps the 2.x exit 4 (the unit's `RestartPreventExitStatus=3 4 5` is unchanged).

**Login ending: the renewal link.** An `mcp start --http` daemon with a public address does the asking itself: from `session.renew.daysBefore` days before the end (7 by default; [configuration.md](configuration.md) "Renewing the saved login") it opens a one-time QR login page at `<publicUrl>/zalo/qr/<token>` on its own HTTP port and puts the link in its `session_expiring` events (`renewUrl`, `renewExpiresAt`). A link lives `session.renew.linkTtl` (24 h); when it runs out a new one opens and one more event carries it, until the login is renewed. Forward that event to the account's owner (a receiver can post `renewUrl` to the account's own My Documents and to an operator); they open the link on any device and scan the code with **that account's phone**. The page shows which account it renews and asks Zalo for a fresh code each time it is opened. The daemon then saves the new login (sealed, as `login` does, keeping the device id so the offline queue survives) and **switches to it in place, without a restart**: it logs in again with it as its own relogin does, the socket, the MCP tools and the daemon channel follow the new session, a `signed_out` or `yielded` daemon comes back, and a parked on-demand one keeps it for its next wake. The kick the new login gives the old session is expected and absorbed; the drop it costs is filed as a gap and the self-heal pulls it. Then it sends `session_renewed` (`{event, accountId, expiresAt, daysLeft, deviceKept, at}`) and the link is used up. A scan by another account is refused before its session is opened (the page says so; nothing is saved), a restart opens a new link (the old token lived in memory only), and the token never reaches a log. `za --account <id> session renew` opens a link by hand (`--fresh` replaces an open one). Behind a path prefix (`ZALO_MCP_PUBLIC_URL=https://<host>/a/<ownId>` with Caddy's `handle_path /a/<ownId>/*`) the daemon sees `/zalo/qr/<token>` and the link carries the prefix, so each account renews through its own route and never another's. Without a public address the event carries `renewHint` instead, and `listen` (no HTTP server) opens no link: renew those by hand as above.

**`account_state`.** Both daemons say where the account stands, once per change: `{event: "account_state", accountId, state, previous, at, detail}`, `state` one of `idle`, `connecting`, `connected`, `kicked` (just before exit 3), `yielded`, `login_needed` (while logging in again), `signed_out`, `maintenance` (the fleet controller adds `stopped`). It goes to the webhook, the MCP buffer (a system event; a park and the wake that ends it stay out of it, so a wait on a parked account is not answered by its own wake), `listen`'s output, `/status` (`accountState`) and Prometheus (`zalo_presence_state{state,mode}`). Ids only, never a name.

**Users and the always-on cap.** Between a tenant and its accounts sits a **user** (`<configDir>/users/<userId>.json`, an opaque CRM id, sealed and revisioned): its one `tenant`, the `accounts` it owns and its own policy; precedence is tenant < user < account. Set it with `policy set tenant <id> --user <userId>`, `policy set accounts <ownId,…> --user <userId>`, or `GET|PUT|PATCH /zalo/admin/policy/users/<userId>`. An account under two users, or two tenants, is refused with `409 MEMBERSHIP`. Always-on is capped: `presence.alwaysOn.maxPerUser` (default 1, in a tenant's or user's policy) and `presence.alwaysOn.maxPerTenant`; a write over a cap, or a lowered cap, sets the **oldest** always-on account back to on-demand (listed in the reply's `demoted`). `GET /zalo/admin/presence/always-on` shows the counts against the caps.

**The other `presence.*` keys** (`mcp-config.json`, the policy; `ZALO_PRESENCE_IDLE_TIMEOUT[_<ownId>]` for the idle timeout): `leaseTtl` (90 s), `leaseTtlMax` (600 s), `waitHoldsSocket` (true: a long-poll keeps the socket up). Watch it with `zalo-agent presence status` (mode, state, holds by kind, `idleAt`, wakes in the last hour, `lastWakeMs`, `lastCatchUpMs`, connected time); `presence wake` and `presence park` act on it by hand.

---

## 5. Security

### 5.1 The account can be banned — design for it

The personal-account surface (`msg`, `friend`, `group`, `listen`, `mcp`, …) runs on the **unofficial** API: the engine speaks Zalo's own protocol (`src/zalo/`). `AGENTS.md` §1 and `DISCLAIMER.md` are explicit: **the account can be banned.** Zalo changes that protocol when it ships a new client version, so a request that worked can stop working until the engine follows it.

Operational consequences, in order of importance:

1. **Never use a person's primary Zalo account.** Use a dedicated account whose loss is an inconvenience, not an outage.
2. **Treat a ban as a `when`, not an `if`.** Have the re-login runbook and a second account ready. Your bots talk to the daemon, not to Zalo, so a swap is a re-login and a restart, which is the whole point of the topology in §2.
3. **The Official Account API (`oa …`) is the sanctioned path**: OAuth 2.0, separate credentials at `~/.zalo-agent/oa-credentials.json`, no ban risk. It is a **different product** with a different command surface: OA messages go to the OA's followers. Over MCP it is the `zalo_official` tool, which runs the `oa`, `zbs` and `social` commands on the official logins. Where your use case fits the OA model, use it and skip this entire risk. Do not conflate the two directories or the two auth flows.
4. **Rate-limit your own bots.** Nothing in the codebase throttles outbound sends: `zalo_send_message` calls `api.sendMessage` directly. N bots on one account multiply the send rate by N against an API with undocumented limits. Put the throttle in the consumer layer (the §1.4c profile map is where it belongs) before you add the second bot.

### 5.2 Credentials and message data at rest

Since 3.0.0 the message database `zalo.db` is **encrypted** (SQLCipher v4), and the saved login, the trusted-device identity, the phone sessions of a restore and the voice transcripts are **sealed** (AES-256-GCM) under per-account keys that only the machine's key provider unwraps (DPAPI, systemd-creds, a KMS, …), with an optional second lock that needs a live Zalo login. Which provider to pick for a server, what the encryption does and does not protect, and what to do after a leak: **[security.md](security.md)**. The file modes below still apply.

- `~/.zalo-agent-cli/accounts.json` and `credentials/cred_<ownId>.json` are **mode `0600`**; `daemon-channel.json`, `accounts/<ownId>/trusted-device.json` (the private key and linking secret of the device this CLI became on the account's official QR login), `dr-config.json` and `sock-anomaly.json` are written with `{ mode: 0o600 }` too, and so is a file from `account export`. `trusted-device.json` is a secret: keep it out of backups that leave the machine, and `account remove` and `logout --purge` delete it with the rest of the account's folder (unless `ZALO_DATA_DIR` moved that folder). Nothing sets a mode on `zalo.db`, its WAL and SHM files, `media/` or the directories, so they follow the process umask: set `UMask=0077` (§4.2). A bot that reads `zalo.db` or shells out to the CLI must then run as the service user, or share its group under `UMask=0027`. Preserve these modes across backup, restore and any config-management tool that likes to normalize permissions.
- `zalo.db` holds **full message content**, sender ids and display names; since 3.0.0 it is encrypted (SQLCipher, [security.md](security.md)), and so is `webhook-outbox.db`, which holds the content of queued events. `media/` holds the actual attachments, each file sealed (AES-256-GCM, chunked) under the account's media key since 3.0.0; OS viewers and scripts can no longer open them directly (use `zalo_view_media`). **Full-disk encryption on the host and encryption on backups are still not optional for company conversations**: media, logs at `debug` level and the old blocks of a database migrated from plaintext stay readable without it.
- **Leaving a group deletes its local history**, as Zalo does. When the account leaves a group, is removed or blocked from it, or the group is disbanded, its messages (with their search entries and row MACs; `secure_delete` zeroes the pages), reactions, pins, notes, reminders, cloud index, conversation state and the media no other conversation points at are deleted at once, and its media and export links are revoked; a delete marker keeps a later restore from bringing it back. Each exit is a `group_gone` event. `groups.onLeave: "keep"` (`storage.json`, `ZALO_GROUPS_ON_LEAVE[_<ownId>]`, or the runtime policy) keeps the history, listed as gone, instead. Switching `keep` to `purge` purges the kept groups on the next quota/retention pass (or `fleet purge`); `purge` to `keep` changes later exits only, and `policy set` and the admin API reply say so in `notes`. 2.x kept it by default: a deployment that must retain group records for audit sets `keep` **before** upgrading.
- **Never put a real `ownId`, thread id, phone number or credential into a doc, a commit, an issue or a test.** This is `AGENTS.md` §0 rule 6, and it is why this document uses `<ownId>` everywhere.
- Run the service as a **dedicated unprivileged user** (`User=zalo`). Never root, never Administrator (§4.1).

**Ending access.** Know what each step actually ends:

- **Stopping the unit is not a logout.** The credentials stay, the next start logs back in, and the self-heal catches up on what arrived meanwhile.
- **`zalo-agent logout --yes`** (guarded since 3.0: without `--yes` it does nothing and exits 2) signs the device out at Zalo the way Zalo does (six calls, then one try of the saved login, which Zalo should now refuse) and then **deletes the saved credentials**, so nothing auto-logs-in again; the chat cache stays unless you add `--delete-history`. `--keep-session` is the pre-v3.0 behavior: it ends only this device's session key, not the login (measured 2026-09-30: with the credentials kept, the next command logged straight back in, and the phone kept listing the web session as signed in). See `serverLogout` in `src/core/logout.js` and `src/zalo/logout.js`, `src/zalo/official-logout.js` and the `logout` row of `command-reference.md`.
- **The login ends at Zalo only when the web session is removed from the phone's list of logged-in devices.** Do that when you retire a deployment, and after any leak of the credential file or a backup.
- **`logout --purge`** and **`account remove`** also wipe `accounts/<ownId>/` and drop the account from the registry. They do **not** wipe a custom `media.downloadDir` (§3.3); decommissioning an account means deleting that directory by hand.
- **All of them refuse while a `listen`/`mcp` daemon holds the account's lock**, naming its PID and changing nothing. Stop the unit first.

### 5.3 The MCP bearer token

The token (`ZALO_MCP_AUTH_TOKEN`, or the `--auth <token>` flag, which `ps` shows) installs one Express middleware. What it does and does not do:

- Compares in constant time (both sides hashed, so the length leaks nothing).
- Guards every route except `GET /health` and `GET /ready`, which it exempts deliberately: they say only whether the process answers and whether the Zalo socket is up. `GET /status` and `GET /metrics` (the detailed health, §4.7) are behind the token.
- Is **one shared secret** for all clients. No rotation mechanism, no per-client identity, no revocation short of restarting with a new token. The `consumer` name a bot passes is not tied to it (§1.4).

Therefore:

- Generate it with a CSPRNG, at least 32 bytes (`openssl rand -hex 32`). It is the only thing between a caller and the ability to read the account's messages and send as the account.
- Keep it in an `EnvironmentFile` at `0600`, not in the unit file (which `systemctl cat` prints) and not in a repo, and pass it as `ZALO_MCP_AUTH_TOKEN`, not `--auth`: a flag is visible in the daemon's argv (§4.2).
- An empty or whitespace-only token disables auth without a word in the log (§5.4); the `ExecStartPre=` line in §4.2 exists for that.
- Rotating it means restarting the daemon, which opens a window. The self-heal normally closes it (§4.5); keep a phone tap in reserve for what it cannot reach.
- The **channel** token is separate and self-managing: 24 random bytes, regenerated on every daemon start, published in `daemon-channel.json` at `0600`, only valid on loopback. You never configure it. Its security rests entirely on the file mode: **anyone who can read `daemon-channel.json` can send messages as the account.** That is one more reason the service user must own the config dir alone.
- **OAuth is separate, and off unless configured** (since 3.0.1): `--auth` alone never turns it on, and a client secret is not a bearer token. When a remote connector needs it, every connection is approved by the owner on a one-time page with the confirmation password; tokens rotate, can be revoked and are bound to this account and its public URL. Setup: [configuration.md](configuration.md) §3.4 "OAuth for remote connectors". The token-signing key is derived from `ZALO_MCP_AUTH_TOKEN` (else a client secret), so rotating it also signs every OAuth client out.

### 5.4 Binding, and the `--host` trap

```bash
ZALO_MCP_AUTH_TOKEN="$TOKEN" zalo-agent mcp start --http 3847 --host 127.0.0.1   # 127.0.0.1 is the default, and what you want
```

> [!CAUTION]
> **Set `--auth` whenever anything but this machine connects.** With no token, API key or OAuth the server answers its own machine only (its containers and virtual machines included, see `docs/configuration.md` 3.2) and refuses everyone else with `403`, whatever address it listens on; every local program can still read the account and send as it. An empty `--auth` refuses to start. Versions up to 4.10.1 had no such guard: there, `--host 0.0.0.0` with no token gives message-send and message-read to every host that can reach the port, and any web page open on the machine can call it.

Even with a token, prefer **not** to bind publicly. Bind loopback and put remote consumers behind an SSH tunnel, a WireGuard interface, or a reverse proxy that terminates TLS and adds its own auth. The MCP transport is plain HTTP: a token on the wire without TLS is a token in someone's packet capture.

> [!NOTE]
> **Historical wrapper note (`zalo-mcp` < 2.0.0):** Wrapper releases prior to `2.0.0` forwarded only `--http` and `--auth` and silently dropped `--host`, `--config`, `--account`, `--no-delivered-receipts`, and `--no-self-heal` (and releases up to `1.0.15` logged `--auth` tokens in stderr before `1.0.16` masked them as `--auth ***`). Starting with `zalo-mcp` `2.0.0`, all `mcp start` flags, global storage flags, and CLI subcommands are forwarded. If a host still runs a `1.0.x` wrapper, run `./zalo-mcp.sh update` (or invoke `zalo-agent mcp start` directly).

**`--config <path>` works on the CLI.** `mcp start` reads the given path, else `~/.zalo-agent-cli/mcp-config.json`, through `readMCPConfig()` (`src/mcp/mcp-config.js`). A `--config` path that cannot be read, or a config that is not valid JSON, makes it **refuse to start, before logging in** — before 2.0.0 it fell back to the built-in defaults, which watch every thread (`watchThreads: ["dm:*", "group:*"]`), and said nothing. Only an absent default file means the defaults. The startup line `[mcp] Config loaded: …` prints only `limits`; validate the file (`jq . <file>`) before a restart anyway, so a typo fails your deploy step rather than the restart. The merge over the defaults is shallow, per top-level key.

On a server, also set `"media": {"autoOpen": false}`: it is the default of `zalo_view_media`'s `open` parameter, and opening means spawning `xdg-open` (or `open`, or `start`) on the server itself (`src/utils/open-file.js`). The tool returns a path on the server's filesystem, not the file's bytes.

### 5.5 Data residency — company data must not reach personal accounts

This is a policy constraint, and it has a concrete technical shape here. The bot reads company conversations out of `zalo.db` and sends them to a model. **Every one of those calls is a data transfer.** Two rules:

1. **The model endpoint must be a company-owned tenancy**: an organization the company owns and pays for, a key the company manages, and retention terms that someone has actually read. A personal API key, a personal subscription, or a consumer chat product is a transfer of company data to a personal account, regardless of how the request was made.
2. **The Zalo side is the weaker link and deserves saying out loud:** the personal-account surface authenticates as an individual's Zalo login. If company conversations flow through an account registered to a person, that is a governance question to settle before deployment, not after. The Official Account API (§5.1) is the path that has an organizational identity.

§6 scores each backend on this explicitly.

### 5.6 CRM / SaaS deployment: no terminal, no persistent connection

When the engine is the backend of a CRM module or a hosted service, the people who own the accounts never see a terminal, and the MCP transport is stateless HTTP (every `POST /mcp` is a fresh server). Three things follow.

- **One process per account, its socket held on demand.** Run the fleet (`fleet start`, §4.8): each account is one `mcp start --http` process with its own port. It runs on-demand (§4.10): while a person has an account open in the CRM, hold a lease (`POST /zalo/presence/leases`) so it stays connected; give the accounts that need real-time webhooks `presence.mode: "always-on"` (capped per user and tenant). Handle `account_state` `yielded` (ask the user to close the other session, then resume) and `signed_out` (offer the QR add) in the CRM's UI. The reverse proxy routes by account (a host name or a path prefix per account) to that process, for `/mcp`, `/events/wait` and `/zalo/secure/`. Give each account its public address as `publicUrl` (`ZALO_MCP_PUBLIC_URL_<ownId>`, or `accounts.<ownId>.publicUrl`), with the path prefix as a base path when the proxy routes by path (`https://zalo.example.com/a/<ownId>`, the prefix stripped by the proxy): the OAuth issuer and every link the server hands out are built from it, never from a request's `Host` header.
- **The secure input page.** Anything a person must type or approve, the hidden-chat PIN or a `confirmMode: "human"` approval, is a one-time page at `/zalo/secure/<token>` on the same port. The tool reply carries `secureUrl`, `ticketExpiresAt` and `retryWith.ticket` (`pinRequired` or `confirmationRequired`); the CRM shows the link to the account owner, who opens it in any browser, and the CRM repeats the call with `ticket`. A token is 128 random bits, lives 5 minutes, is bound to the account, the action and its target, and works once. Set `publicUrl` (or `ZALO_MCP_PUBLIC_URL[_<ownId>]`, or `--public-url`) to the public `https://` address the proxy serves that account at, so the link works from outside (without it the link is the server's own address); the page itself needs no bearer token, answers `Cache-Control: no-store`, loads no external asset, never writes a typed PIN back, and its token is masked in the request log. Terminate TLS at the proxy: the PIN crosses the network in that form.
- **Logging an account in from the browser.** `zalo-agent login --public-url https://zalo.example.com` (or `ZALO_MCP_PUBLIC_URL`, or `publicUrl` in `mcp-config.json`; not the deprecated issuer names) prints the QR page as `https://zalo.example.com/zalo/qr/<one-time token>` instead of a localhost address. The login serves it on its QR port (18927 unless `--qr-port`, on loopback unless `--qr-url`), so the proxy must route `/zalo/qr/` to that port: the internet proxy samples do. The token is 128 random bits, lives while a code is on screen (about two minutes after the last one appeared) and ends with the login; the page answers `Cache-Control: no-store`, a CSP that allows only its own image, style, script and status polls, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `nosniff`, and its token is masked in the MCP request log. The QR is a login token: whoever opens the link in time and scans it can log in as the account, so hand it only to the account's owner. `mcp start` never starts a QR login itself (it needs a saved login); its HTTP server mounts the same `/zalo/qr/<token>` route ahead of the bearer check, like the secure page, and answers 404 while no login in its process has issued a token.
- **Tickets live in the process's memory.** A restart forgets every open ticket (the person asks again), and a second process for the same account cannot see the first one's tickets: never load-balance one account across processes.
- **Media links.** `zalo_view_media` sends a video or a file (and a picture or voice message over `media.inlineMaxBytes`) as a link, `<publicUrl>/zalo/media/<token>`, served on the same port from the encrypted file, one byte range at a time (video seek works; `206`, `416`). The token is 128 random bits held in memory, bound to the account, the message and the file, alive for `media.linkTtl` (10 minutes); it ends when the account is logged out or kicked, when its chat is hidden, on a rekey, and when the process stops (`410`). `media.linkAuth` decides who may fetch it: `bearer` (the default when `publicUrl` is another host) also needs this server's own `Authorization` (`--auth`, `ZALO_MCP_AUTH_TOKEN`, or an OAuth token), so a link pasted elsewhere is useless; `capability` (the default on loopback) admits the link alone, and off this machine at most `media.capability.maxClients` client addresses (3) per link, each for `media.capability.ttl` (15 minutes) from its first request; raise both per account (`accounts.<ownId>.media.capability`) for a tier that needs more. Off loopback a link is `https` only (the `publicUrl` rules); a LAN server on plain `http` cannot hand out links, so its media goes inline or as a tempfile. Every answer has `Cache-Control: no-store`, `nosniff`, `Referrer-Policy: no-referrer` and `Content-Security-Policy: default-src 'none'; sandbox`; a type off the media allow-list is a download (`application/octet-stream`, `Content-Disposition: attachment`). Per client address: `media.linkRateLimit` requests a minute (60) and 10 unknown tokens a minute, then `429`; at most 4 downloads of one link at once. The access log line masks the token and leaves out the query, `Authorization` and `Referer`. Behind a reverse proxy, set `trustedProxies: ["127.0.0.1"]` (or `ZALO_MCP_TRUSTED_PROXIES`) so the client address comes from `X-Forwarded-For`; without it the engine believes no forwarded header and every client is the proxy. Do not compress `/zalo/media/` at the proxy (it breaks ranges): the Caddy and nginx samples skip it. Under stdio the links are served on a `127.0.0.1` listener started on first use.
- **The PIN never reaches the AI.** It is not a tool input (`allowPinArgument` stays `false` unless the client is not an AI and its logs are trusted), it is checked in memory against the hash Zalo hands the session, it is never stored or logged, and 6 wrong PINs start a growing back-off whose state file holds counts and times only.
- **Policies per deployment**, each with a per-account variable: `confirmMode` / `ZALO_MCP_CONFIRM_MODE` (`human` now works over HTTP through the page), `hiddenChats` / `ZALO_MCP_HIDDEN_CHATS` (`exclude` by default; `contentless` sends a webhook event with no thread id or content; `include` hands hidden chats to the agent), `allowPinArgument` / `ZALO_MCP_ALLOW_PIN_ARGUMENT`, `publicUrl` / `ZALO_MCP_PUBLIC_URL` (one address for the MCP endpoint, the OAuth issuer and the one-time pages; `oauth.issuerUrl` / `ZALO_MCP_ISSUER_URL` / `--issuer-url` are its deprecated names), `approval.secret` / `ZALO_MCP_APPROVAL_SECRET`, `approval.deliver` / `ZALO_MCP_APPROVAL_DELIVER`. Samples: [`config-samples/env/crm-backend.env`](config-samples/env/crm-backend.env), [`config-samples/mcp-config/crm-backend.json`](config-samples/mcp-config/crm-backend.json).
- **Approvals in the CRM's UI (`approval.deliver: "webhook"`).** A link handed to an agent in a tool reply can be opened by that agent if it can browse. So for a CRM, send the links to the CRM instead:
  1. Set `approval.deliver` to `webhook` (or `ZALO_MCP_APPROVAL_DELIVER=webhook`), with the webhook URL and secret set as for messages.
  2. A guarded call under `confirmMode: "human"` (or a call that needs the hidden-chat PIN) makes the server POST `{event: "approval_requested", accountId, kind: "confirm"|"pin"|"pin-change", action, wouldDo, target, secureUrl, expiresAt, approverSecret}` to the webhook. It is queued in the durable outbox and signed (`Authorization: Bearer`, `X-Zalo-Signature`) like every other event.
  3. The tool result carries no link: `{error, confirmationRequired or pinRequired: true, approvalPending: true, ticket, ticketExpiresAt, deliveredTo: "webhook", retryWith: {ticket}}`. The `ticket` is a claim token of its own, not the page's token, so nothing in the result opens the page.
  4. The CRM shows `wouldDo` and a button opening `secureUrl` to a signed-in person (the account owner, or whoever approves for them), who approves or declines there before `expiresAt` (5 minutes).
  5. The CRM, or the agent once told, repeats the same call with `ticket`. It goes ahead once; a declined, expired or reused ticket is refused and nothing is sent.

  `both` posts the event and keeps the link in the result. With no webhook configured, `webhook` refuses every page (fail closed) and `mcp start` warns at start-up.
- **Change policy without a restart (the admin API).** `.env` / `EnvironmentFile` is for what a process needs to start (port, bind address, `publicUrl`, the key provider, the admin credential's reference). What a console changes while accounts run (confirm mode, hidden chats, approval, media delivery and links, webhooks, quotas, retention) is the **runtime policy**: sealed files per account (`<accountDir>/policy.json`), per user (`<configDir>/users/<userId>.json`) and per tenant (`<configDir>/tenants/<tenantId>.json`), revisioned, layered over the files and the environment (tenant < user < account), read on every tool call ([configuration.md](configuration.md#the-runtime-policy-changed-live-no-restart)). The console writes it through `GET|PUT|PATCH /zalo/admin/policy[/<ownId>|/tenants/<id>|/users/<userId>]` with `If-Match: "<rev>"` and reads `GET /zalo/admin/usage`, with **its own credential**: an admin token (`zalo-agent policy token --rotate` keeps only its hash, sealed; or `ZALO_MCP_ADMIN_TOKEN_FILE` from a systemd credential or a KMS-decrypted mount) or a client certificate (`ZALO_MCP_ADMIN_CLIENT_CA`, with `--cert`/`--key`). The agent's bearer and OAuth tokens are refused there, so an agent can never raise its own limits. Route `/zalo/admin/` at the proxy only from the console's network (or not at all, and call each host from inside). Keys that need a restart come back as `422 restartRequired`; every change is in `<configDir>/policy-audit.log` (keys and revs, no values). A config-management tool can instead drop the file as plain JSON: the running daemon checks it, seals it, and keeps the last good policy if it does not validate (the dropped text is kept as `policy.json.rejected`). From a shell on the host: `za policy get|set|unset <key> [--tenant <id>|--user <id>] [--if-match <rev>]`, applied at once through a running daemon. Across several hosts the engine stays stateless about the others: the console calls each host's admin API (or its config agent drops the files).
- **Storage quotas per account and per tenant.** Set `quota.account.limit` per account, or a tenant's `quota.tenant.limit` (shared by the accounts of the tenant's users, and by `quota.tenant.accounts`), in the runtime policy ([configuration.md](configuration.md#storage-quotas-and-retention)). Over a limit the account keeps caching (the CRM keeps working); `storage_quota` events (`warn`, `over`, `grace_ending` 7 days and 1 day before, `purged`, `ok`) reach the webhook and, as system events, `zalo_get_messages`, `zalo_wait_for_message` and `GET /events/wait` (an MCP client reads its usage with `zalo_profile` `usage`), and after `quota.graceDays` (45) the daemon deletes stored media until it is under: files that are also in zCloud first, then the oldest, never those of the last `quota.keepMediaDays` (14) days, and no message unless `quota.purgeMessages` is on. An account that has nothing more to give stays `over`, and `overReason` says why. `leftover: {files, bytes, measuredAt}` in every usage answer (`null` before the first daily count) is what no message uses; `retention.leftovers` (`keep`) deletes it. An account counts its own folder and `media.downloadDir`; in a folder several accounts use, each counts the files sealed for it, so a shared folder counts once in a sum. When the config file of one account cannot be read, nothing is deleted for the limits it shares until the file is mended (the log names the account). A grace period that had begun keeps its end date, so the purge can follow right after. **A tenant spread over several hosts:** each engine sums only the accounts it runs, so the console is the source of truth: it reads every host's `GET /zalo/admin/usage` (and the events) and pushes per-account caps (`quota.account.limit`) that add up to the tenant's limit. Age rules (`retention.*`) and `db purge` / `db usage` complete it. **The disk is guarded too:** media downloads and the restore after a QR login stop before the disk falls under `quota.minFree` (default `2GB`, `0` for none; `ZALO_STORAGE_MIN_FREE`) or the account passes its quota, and leave the rest pending ([configuration.md](configuration.md#room-before-downloading-quotaminfree)).
- **Purge on a timer, daemons or not.** Each running daemon purges on its own (`retention.purgeEvery`). An account whose daemon is stopped would never run out its grace period, so install the purge timer `fleet generate` writes: `sudo install -m 644 zalo-mcp-purge.service zalo-mcp-purge.timer /etc/systemd/system/ && sudo systemctl enable --now zalo-mcp-purge.timer`. Every hour it runs `zalo-agent fleet purge --yes`: an account with no daemon is purged here under its `daemon.lock`; a running daemon whose last check is older than `purgeEvery` × 2 is asked to run it; the others are left alone. Cron instead: `17 * * * *  zalo  /usr/bin/zalo-agent fleet purge --yes`. `fleet purge --dry-run` shows what it would do. Per-account retention variables count there only from `common.env` (the unit does not read `accounts/<id>.env`); the runtime policy counts everywhere.
- **The fleet controller (`fleet serve`).** One process per host serves the account lifecycle to a CRM: `docs/config-samples/systemd/zalo-fleet-controller.service` runs it as the service user, and `zalo-fleet-polkit.rules` (install to `/etc/polkit-1/rules.d/`) lets that user start, stop and restart `zalo-mcp@<id>.service` and nothing else. Give it the admin credential (`ZALO_MCP_ADMIN_TOKEN_FILE`), bind it to loopback and put the TLS proxy in front. `ZALO_FLEET_WEBHOOK` (signed with `ZALO_FLEET_WEBHOOK_SECRET`) receives every `account_state` and QR event. A QR add writes the new account's env file into `--env-dir`, so that folder must belong to the service user; with `ZALO_FLEET_DOMAIN` (or `--domain`), the host of the per-account proxy blocks, that file also gets `ZALO_MCP_PUBLIC_URL=https://<host>/a/<id>`, as `fleet generate --domain` writes it. A host that keeps each account's data in a folder of its own outside the config dir (backed up per account, mounted wherever the account runs) gives the controller that folder's parent with `ZALO_FLEET_ACCOUNTS_DIR` (or `--accounts-dir`): a new account's data then lives in `<dir>/<id>`, `~/.zalo-agent-cli/accounts/<id>` is a link to it, and its env file says `ZALO_DATA_DIR=<dir>`. The folder must exist (a missing one is never made; the account then stays in the config dir), and the units that open account data must be able to write it (`ReadWritePaths`).
- **Adding an account from a CRM (QR).** `POST /zalo/admin/accounts/qr {userId, presence?, start?, proxy?}` on the fleet controller answers `202 {flowId, pageUrl, eventsUrl, imageUrl, expiresAt}`: `pageUrl` is `<publicUrl>/zalo/qr/<one-time token>`, the page the person scans from (the proxy routes `/zalo/qr/` to the controller). `GET .../accounts/qr/<flowId>/events` (SSE) says `qr`, `scanned`, `expired`, then `done {ownId, port, started, restarted?}` or `failed {reason}`; `.../image` is the current PNG (admin credential, `no-store`); `DELETE .../accounts/qr/<flowId>` cancels. Each flow is its own `zalo-agent login --session-only` child (the same login a person runs, ending once the session is saved: it opens no chat socket and takes no daemon lock); the account is started only after that child has exited (waited for up to 10 s, then stopped), and a flow that fails or is cancelled stops it too. The account's daemon then does what the login left: it reads the phone's "sync messages" choice (restoring with its key only when the box was ticked, with no second tap) and fetches the zCloud key, on its first connect. At most `ZALO_FLEET_QR_FLOWS` (4) run at once. When it is done the controller assigns a port, writes `<env-dir>/<ownId>.env` with a generated token (only when new), adds the account to the user, sets `presence` (the always-on cap applies) and starts it. Scanning an account whose daemon already runs (a `signed_out` one included) takes the session from that daemon; the controller restarts it on purpose and says `restarted: "relogin"`. With `ZALO_FLEET_DOMAIN` or `--domain`, `done` also carries the new account's `publicUrl`.
- **Signing an account out or removing it from a console.** `POST /zalo/admin/accounts/<ownId>/logout` and `DELETE /zalo/admin/accounts/<ownId>` need a confirmation: the first call answers `409` with a `confirmToken`, and the second, with `X-Confirm: <token>`, does it. Both sign the device out at Zalo, for any account on the host. A logout keeps the chat history; a removal also deletes the account's database, media, keys, port and env file (not a media folder moved out of the account's own, §3.3). `signedOut` is `true` when Zalo refused the saved login afterwards; otherwise a `note` asks to check the phone's list of logged-in devices. When the command fails, the answer is `500` with its reason in `detail`, and a daemon that was running is started again (`running`). A removal that stopped halfway (`partlyRemoved: true`, what is still there in `left`) is finished by sending the same request again, and confirming it again; its daemon stays stopped until then.
- **Account jobs from a console (engine 3.2.0).** `POST /zalo/admin/accounts/<ownId>/jobs {kind, days?, dryRun?}` on the fleet controller answers `202` with the job (`id`, `kind`, `state: running`, `phonePrompt`, `startedAt`). Kinds: `sync` (every stage of `zalo-agent sync`; the message restore asks the owner's phone to confirm once and waits up to 10 minutes, so say so before starting it; `days` restores only the last N days), `sync-quick` (`sync --no-messages`: reactions, pinned and unread conversations, boards, the zCloud index and attachments, no phone prompt), `sync-media` (the attachments still missing their file) and `purge` (`db purge --yes`, what the quota and retention rules make due; `dryRun` only counts). Each job is this CLI run as a child (`zalo-agent --json --account <ownId> …`), so a running daemon serves the socket stages and the purge on its own channel as it does for a person. One job per account (`409 JOB_RUNNING`), at most `ZALO_FLEET_JOBS` (2) on the host (`429 JOBS_BUSY`). `GET .../jobs` lists the account's recent jobs, `GET .../jobs/<jobId>` one, with `state` (`running`, `succeeded`, `failed`, `cancelled`), `exitCode`, `result` (the command's `--json` output) and `error` (the end of its error output on failure); A `sync` job also has `progress`: where the message restore is (`phase`, `percent`, `askedAt`, `askEndsAt`, `code`; the fields are in [mcp-sync.md](mcp-sync.md)). `POST .../jobs/<jobId>/cancel` interrupts it (a re-run resumes). `POST .../jobs/<jobId>/resend` asks the phone again while the job waits for it: `202` with the job, `409 RESEND_TOO_SOON` with `waitMs` before `progress.resendAt`, `409 RESEND_NOT_WAITING` otherwise, also when no daemon runs for the account. Every start and end is a `job` event on `GET /zalo/admin/events` and the admin webhook. Jobs are kept in memory: a controller restart forgets them and stops a running one.
- **Free space without deleting a message.** The job `{"kind": "purge-media", "before": "2026-01-02", "maxBytes": 500000000}` runs `db purge-media`: the oldest stored photos and files of messages before that UTC day (exclusive), those also in zCloud first, until so many bytes are freed; both are required, `maxBytes` as a number (`400 INVALID_JOB_OPTIONS` otherwise), `dryRun: true` only counts. No message goes, and no quota or grace period is looked at. `progress` counts the bytes freed; `result` is the command's `--json`. What to choose from: `GET /zalo/admin/accounts/<ownId>/usage?media=days` on the controller answers `{accounts: [{accountId, usage, leftover, quota, retention, lastPurge, mediaByDay}]}`. Both work whether the account runs or is stopped, and never log it in. A running account's daemon answers the usage itself. With the dkey layer the data of a stopped account opens only after a Zalo login: its usage is `409 DATA_LOCKED` (start it, then ask again), and `409 DAEMON_TOO_OLD` when it runs a daemon from before 4.9.0 (restart it); any other failure is `502 USAGE_FAILED`. **Sending it again:** name the purge with `operationId` (8 to 64 letters, digits, `-` or `_`; your own id of this one deletion). The same id with the same bounds deletes nothing twice: it joins the purge that still runs, gives the result of one that ended, and finishes one that was cut short with what is left of its bytes. This holds after a restart of the daemon or the controller (kept in the account's folder, `media-purges.json`: the newest 200 purges, for 30 days). With other bounds the id is refused (`PURGE_ID_USED`), and a purge that was cancelled stays ended under its id. Without `operationId` the job's own `id` is used (it is in the job's `params`): a second request without one is a new purge and frees as much again. `errorCode: "PURGE_UNCONFIRMED"` means that how the purge ended is not known, and that it may still be deleting within its bytes: send the request again with that id.
- **Let a person clean up photos and files (4.11).** For a storage page, of an account that runs or is stopped, all under `/zalo/admin/accounts/<ownId>`. `GET /media-use` gives the stored media by conversation, kind (photo, video, file, voice) and age as last measured, `POST /media-use` measures again. `POST /media-cleanups` with `{"threadIds": ["…"], "kinds": ["video"], "olderThanDays": 90}` (or `"all": true`, with `exceptThreadIds`) deletes nothing: it answers an `id`, and `GET /media-cleanups/<id>` says, once `state` is `checked`, how much would be freed, split into what Zalo still has (`zalo`), what the account's zCloud provably holds (`zcloud`) and what would be `lost`; `kept` is what another message still uses. `POST …/<id>/start` with `{"what": "all" | "again", "by": "<who>"}` deletes exactly that list (what the check found at Zalo or in zCloud and nobody can give back any more by then stays), `POST …/<id>/stop` ends it for good, also when the process at work is gone, and it goes on by itself after a restart. `POST …/<id>/zip` with `{"what": "all" | "lost"}` packs the list first, in parts (`GET …/<id>/zip/<n>`, byte ranges) that lie **unencrypted** in the account's folder for 24 hours, or until `DELETE …/<id>/zip`; without enough free space it is refused (`507 NO_ROOM`), and one that is stopped or fails leaves nothing behind. One of these runs per account at a time (`409 CLEANUP_RUNNING`). Messages and their text always stay; `zalo_get_history` then shows `mediaCleaned: {at, by, from}`, and opening one fetches it again where `from` is `zalo` or `zcloud`. Hidden conversations are one sum, and never taken, unless `hiddenChats` is `include`.
- **Export the data of a stopped account.** Its own server is not there to ask, so the controller does it: `POST /zalo/admin/accounts/<ownId>/export` with the same body as "Export my data" below, `GET .../export` and `GET .../export/<jobId>` for the state, `GET .../export/<jobId>/file` for the file (the path is in `download.path`; the admin credential, byte ranges; the file is deleted once downloaded whole, or after 10 minutes), `DELETE .../export/<jobId>`. Zalo is never logged in to, so hidden chats are always left out (`409 HIDDEN_NEEDS_SESSION` when asked for), by the list the daemon kept: a chat hidden on the phone since the account stopped is not known here, and with no list nothing is exported (`503 HIDDEN_UNKNOWN`). The list is read again for every request: once a chat was added to it after the export began, or it cannot be read, the job is `revoked` and the file deleted. The file leaves out the chats that were hidden when the export was asked for, whatever changes while it is written. While the account runs the answer is `409 DAEMON_RUNNING`. When it is started before the file was fetched, its server deletes the file: the job is then `revoked`, with the reason in `endedBecause`, and the running account exports it. An account whose database key needs its Zalo login (the dkey layer) cannot be read while stopped.
- **Limits, access and secrets for a console (3.1).** A console sets generic limits per tenant or user (`limits.accountsPerUser`, `limits.usersPerTenant`, `quota.user.limit`, `presence.alwaysOn.onCap`, `media.store`, `retention.mediaTempCap`); a QR add is refused before its login starts for an unknown user or a full one. It lists and deletes users and tenants (`GET /zalo/admin/policy/users|tenants`, `DELETE` refused with `409` while they have members), reads the whole host's storage (`GET /zalo/admin/usage` on the controller), reads `GET /zalo/admin/routes` (account id -> loopback port and path, and the Caddyfile with `--domain`) for a host agent that keeps the reverse proxy, and manages each account's access under `/zalo/admin/access/<ownId>`: OAuth clients and grants, named API keys (hashed, shown once), the webhook URL, secret rotation and test, the confirmation password and the zCloud key. Every refusal carries a stable `code` ([configuration.md](configuration.md#limits-access-and-secrets-for-a-console)).
- **Host health for a console (engine 3.2.1).** `GET /zalo/admin/host` on the fleet controller answers the machine's CPU (`cores`, `usagePercent` since the previous call, the load averages) and memory (`totalBytes`, `usedBytes`, `availableBytes`, swap), and for the controller and each account's daemon its `pid`, `cpuPercent` (of one core, like `top`, since the previous call) and `rssBytes`. A console that refreshes every few seconds gets live figures; the first call after a start has `null` CPU figures. Linux reads `/proc`; elsewhere the process figures are `null`.
- **Export my data.** A CRM lets a user download their own messages through the admin API (its admin credential, never the agent's): `POST /zalo/admin/export/<ownId>` with `{"encryption": "password", "password": "..."}` (the user's password, in the JSON body only; the file opens with it anywhere, docs/security.md §7) or `{"encryption": "plaintext", "confirm": true}` starts a job (`202`, `Location`); `GET /zalo/admin/export/<ownId>/<jobId>` reports `building`, `ready` (with `download: {url, expiresAt, auth, fileName}`), `failed`, `downloaded`, `expired` or `revoked`; `DELETE` drops it. One export is built at a time per account (`409 BUSY`). The link is a media link (bearer or capability as `media.linkAuth` says, ranges, `no-store`, an attachment, `media.linkTtl`); the file is deleted once downloaded whole, on expiry, on revocation (logout, kick, rekey, a link-policy change, a chat hidden since) and with the server. **Hidden chats are left out** unless `includeHidden: true` and either (1) a grant: `POST /zalo/admin/export/<ownId>/hidden-access` returns `{secureUrl, grant, pageExpiresAt, grantTtlSeconds: 120}`; the CRM shows `secureUrl` to the user, who types the PIN on the engine's own page (the PIN never reaches the CRM's backend), then the CRM starts the export with `grant` within two minutes; the grant works once; or (2) `pin` in the JSON body, over https or from this machine only (plain http from elsewhere, or a PIN/password/grant in the URL, is refused before anything is checked), checked once with the hidden-chat lockout (6 wrong, then 30 s doubling up to 1 h, kept across restarts) and dropped. Hidden chats in the file are marked in `export_hidden_threads`. Route `/zalo/admin/` from the console's network only; the download path is `/zalo/media/`.
- **A confirmation secret where the link reaches the agent.** `approval.secret` makes the approve page ask for something only the person has: `password` (a confirmation password set with `zalo-agent mcp approver set` on the server, typed at a hidden prompt or piped with `--stdin`; only a salted scrypt hash is kept, in the account folder), `pin` (the account's hidden-chat PIN), or `none`. The default, `auto`, asks for the confirmation password when one is set and the link travels through the agent, and otherwise asks nothing: the reply then says `approverSecret: false`, and `mcp start` warns once under `confirmMode: "human"`. Wrong secrets count toward the same back-off as the PIN. A PIN page needs no extra secret: the agent does not know the PIN.

---

## 6. LLM backend options

This section is an assessment, not a measurement: nothing in this repository calls or benchmarks a model, and vendor prices, regions and retention terms change. Verify them with the vendor before you rely on any row.

Assume the workload: Vietnamese business conversations, mixed with product and policy questions, in a group chat, where a wrong answer is sent to a customer.

| | Claude — Anthropic API | Claude Code | Gemini — Vertex AI | OpenClaw | Ollama + OpenWebUI |
|---|---|---|---|---|---|
| **What it is** | Model API | Agentic coding harness over the same models | Model API on Google Cloud | Self-hosted agent gateway that routes to a model you configure | Self-hosted model runtime + chat UI |
| **Cost model** | Per token; prompt caching discounts a repeated prompt prefix | Per seat or usage; built for interactive work, not request serving | Per token; committed-use and batch discounts | Free software; you pay for the backing model and the box | Hardware and power only; no marginal cost per call |
| **Data residency** | **Acceptable** when the organization and the key are company-owned (§5.5) | Inherits the account it is signed into: **the exact §5.5 risk if that is a personal login** | **Acceptable** on a company-owned cloud organization with a pinned region; a consumer free tier is not | Only what the backing model call sends leaves the box; residency is the backing model's, not OpenClaw's | **Nothing leaves the box.** The only zero-egress option |
| **Latency** | A network round trip plus generation; not measured here | An agent loop: seconds to minutes | As for any hosted API; a nearby region helps | Adds a local hop; dominated by the backing model | Fast on a capable GPU; CPU-only inference is slow enough to hurt the daemon (§3.2) |
| **Vietnamese quality** | **Strongest of these for nuanced business Vietnamese**: tone, formality (`anh/chị/em`), and mixed VN/EN product terms | Same models, same quality | **Strong.** Competitive for most customer-facing replies; test on your own threads | Whatever you point it at | **Materially weaker** for customer-facing text (below) |
| **Same box as the bot?** | Yes: an HTTP call, negligible local cost | Possible, not advisable: heavy, interactive, stateful | Yes: an HTTP call | Yes, it is light | **No.** See §3.2 |

**Be honest about self-hosting.** In this assessment, a 7B–14B open model quantized onto one GPU will not produce customer-facing Vietnamese at the quality a business reply needs. It gets register wrong (the `anh/chị/em/bạn` choice that makes a message read as rude), it mangles mixed Vietnamese/English product and finance terms, and it hallucinates confidently on the exact policy questions customers ask. That is not a prompt-engineering problem. Self-hosting **is** the right answer for jobs that do not need that quality: intent classification, language detection, thread routing, urgency scoring and, most usefully, **PII redaction before a message leaves the box**. Those run fine on a small model, and they are where the data-residency win is real.

### Recommendation per use case

| Use case | Backend | Why |
|---|---|---|
| **Customer-facing Vietnamese replies (the main bot)** | **Claude, via the API, in a company-owned organization** | Best Vietnamese register and instruction-following of these options; per-token cost; prompt caching makes a large fixed knowledge prompt cheap on every call; company tenancy satisfies §5.5. This is the recommendation |
| High-volume classification, routing, summarizing | Gemini (Vertex, region-pinned) or a **batch** tier | Cheaper per token at volume, quality is sufficient for non-customer-facing text, and a pinned region is an easy residency story |
| Anything touching data that must not leave the box | **Ollama, on a separate machine** | The only zero-egress option. Use it for redaction and classification, then send the redacted text onward |
| Internal dev/ops automation against this repo | **Claude Code** | The right tool for agentic repo work, but sign it into the **company** account, and do not make it the request handler for a chat bot |

**The hybrid worth building:** a local small model on a separate box redacts and classifies, the hosted model answers the ones that need real Vietnamese, and everything is logged locally. It bounds both cost and egress, and it degrades gracefully: if the API is unreachable, the classifier can still route to a human.

---

## 7. The "smart autobot" operating model

Practical, and tied to what the tool does today. The bot is an MCP client; the daemon is its only door to Zalo.

### 7.1 Where knowledge lives

`zalo-agent-cli` has **no knowledge store, no document ingestion and no retrieval**. It is a Zalo transport with a message cache. That is not a shortcoming; it means the knowledge layer is yours to place, and it belongs on the **consumer** side of the diagram in §2.1, never inside the daemon.

Three tiers that work today:

1. **Conversation memory, already built.** `zalo.db` is a queryable history: `messages`, `threads`, `contacts`, `reactions`, `conv_state`, `board_items`, `reminders` and `cloud_items`, plus the `sync_state` and `sync_gaps` bookkeeping. Give every bot a **read-only** handle (§1.5) and it can answer "what did we tell this customer last month" with a SQL query and no model call. Reach it four ways: `zalo_get_messages` (the live buffer, per consumer); `zalo_get_history` (the cache first, which holds everything the daemon stored and `sync` restored; it asks Zalo only when the cache has nothing for the thread, and Zalo then serves only messages since this login); `zalo_list_conversations` (recent conversations, from the cache); or read-only SQL through `zalo-agent --json db query "<SQL>"` (since 3.0.0 the file is encrypted, so a bot no longer opens it itself).
2. **Enterprise documents: a directory plus an index you own.** Price lists, policies, product specs, SOPs. Keep them as files in a directory the bot process can read, and build whatever retrieval you need (embeddings and a vector store, or plain full-text search: for a few hundred business documents, BM25 over an FTS5 table is unglamorous and frequently better than a vector index). Version them in git. **Do not put them under `~/.zalo-agent-cli/`**: `logout --purge` and `account remove` delete the account's directory, `logout --delete-history` deletes its cache, and mixing your corpus with session state means one of those takes your knowledge base with it.
3. **Prompt-resident facts.** The small, always-true set: who the company is, the escalation contact, opening hours, the refusal policy. Put it in the system prompt and use prompt caching so you are not paying for it in full on every message.

> [!NOTE]
> Keep retrieval out of this server: a vector store or full-text index inside the socket-holding process would block the event loop the socket needs (§1.5, §3.2). To offer retrieval as an MCP tool, run it as a separate MCP server that the bot mounts alongside `zalo`.

### 7.2 How instructions reach the bot

Today, in descending order of how much control you actually get:

| Layer | Mechanism | Status |
|---|---|---|
| **System prompt** | Your bot process constructs it per call | **Works. This is where the behavior actually lives** |
| **Thread scope** | `mcp-config.json` → `watchThreads` (`dm:*`, `group:*`, `*`, or exact `dm:<id>` / `group:<id>`) → `ThreadFilter.shouldWatch()` | **Works**, but it is one list for the whole process: every bot on that daemon gets the same scope (§1.4c) |
| **Noise filter** | `ThreadFilter.shouldKeep()` drops system lines (`system`, `join`, `leave`, `pin`, `unpin`, `rename`), stickers, and emoji-only text under 3 characters | **Works**, hardcoded, not configurable |
| **Buffer limits** | `limits.bufferMaxAge`, `limits.bufferMaxSize` | **Works** |
| **Read cursors** | `consumer` on `zalo_get_messages`, `zalo_list_threads` and `zalo_mark_read` | **Works**, with self-declared names (§1.4a) |
| **Read state on Zalo** | `readOnZalo` on each message from `zalo_get_messages`, and `readState` on each thread from `zalo_list_threads` and `zalo_list_conversations`: whether the account itself (the human, on the phone or another device) has already read it, `null` when the listener has not heard | **Works.** A signal to leave alone what a person already handled. `zalo_mark_read` does not change it, and nothing sends seen receipts automatically (`src/core/receipts.js`) |
| **`triggerKeywords: ["@bot"]`** | `ThreadFilter.isTrigger()` | **Dead config.** Implemented and unit-tested; **zero production call sites.** Do the keyword check in your own consumer |
| **`mode: "manual"`** | — | **Dead config.** Nothing in `src/` reads it |
| **`limits.autoDigestThreshold`** | — | **Dead config.** It exists only in the defaults |
| **`notify.*`** | `ZaloNotifier`: message a group when no agent is connected | **Half-dead.** `setAgentConnected()` is never called, so `_agentConnected` stays `false`: with `notify.enabled` and `notify.thread` set, every matching message is batched to that group whether or not a bot is polling. It also sends through the startup session (§1.1) |
| **`auto-reply` commands** | Zalo's own server-side auto-reply rules | **Works, but it is not an LLM.** Static text, `--scope` all, friends or strangers, or the friends in a `--uids` list. Good as a fallback ("we've received your message"), not as the bot |

The `skills/` directory holds **Agent Skills for the AI agent that calls the tools** ([skills.md](skills.md)): they teach Claude Code, Codex or Antigravity how to use the MCP tools (and `zalo-cli`, which holds the command reference, the CLI). They are not a runtime prompt for your chat bot. Do not confuse them; they have opposite audiences.

### 7.3 Keeping it inside its remit

Layered, outermost first, because each layer is cheaper than the one inside it:

1. **Scope the threads.** `watchThreads: ["group:<supportGroupId>"]` instead of `["dm:*", "group:*"]`. A message the daemon never buffers is a message the bot cannot answer. The cheapest and strongest control you have today.
2. **Require an explicit address.** `triggerKeywords` is dead, so implement it yourself, and know what the tool gives you: a message of `zalo_get_messages` that tags people carries `mentions` (`{start, len, userId}` on `text`; `"-1"` is @All), so an @-mention of the bot is an entry with the account's own id. An agreed prefix also works for people who type the name without tagging. `senderId` is there, and `zalo_send_message` expands `@[uid]` tokens into real mentions, so replying with a tag works.
3. **Skip what a human already handled.** A message with `readOnZalo: true` was read by a person on the account; decide whether the bot should still answer it.
4. **Refuse in the system prompt, and be specific.** "Answer only questions about <product area> using the provided documents. If the answer is not in them, say you will pass it to a person and stop. Never quote prices, discounts or contract terms that are not in the documents verbatim." Generic "be helpful and safe" text does not hold a bot inside a business remit.
5. **Ground every answer, and make ungrounded answers visibly cheap.** Retrieve first, answer from the retrieved text, and make "I don't have that — escalating to <person>" the easy path rather than the failure path.
6. **Gate the send.** Sending is a separate tool call. A confidence threshold, a keyword denylist (refunds, legal, anything with a number in it), or a human-approval queue for the first weeks: all of these live in **your** code between the model's output and `zalo_send_message`. The MCP server will send whatever you pass it.
7. **Rate-limit per thread.** Nothing in the codebase throttles outbound (§5.1). A retry loop that sends 200 messages to a customer group is an account-ban event, not an embarrassment.
8. **Give every bot its own `consumer` name**, and one per thread if it polls thread by thread (§1.4a).
9. **Log every decision.** `listen --save <dir>` is unavailable under `mcp start`, so log inbound message id → retrieved documents → model output → sent-or-suppressed in your own store. When someone asks why the bot said that, this is the only record. Store it with the same confidentiality as §5.2.

> [!NOTE]
> **Proposal, and the single highest-value one left in this document:** the §1.4c token→profile map, with a per-request `ThreadFilter` and a per-profile send quota. Per-consumer cursors (2.0.0) already stopped one bot from deleting another's messages; the profile map would turn points 1, 7 and 8 above from each bot's good behavior into rules the daemon enforces.

---

## Appendix — re-measure everything yourself

`AGENTS.md` §10 says it plainly: re-measure, never trust the number written down. These are the commands behind the figures above; each block says where it runs.

```bash
# Node requirement: package.json, and the stricter floor its locked dependencies declare.
# Run in the package directory: a checkout, or "$(npm root -g)/@ardennguyen/zalo-agent-cli".
node -p "require('./package.json').engines.node"                          # >=22.19.0
node -p "['undici','commander'].map(p => p + ' ' + require('./node_modules/' + p + '/package.json').engines.node).join('\n')"

# What a zalo-mcp install actually serves (run inside the wrapper folder), and what npm has
node -p "require('./node_modules/@ardennguyen/zalo-agent-cli/package.json').version"
npm view @ardennguyen/zalo-agent-cli versions
npm view @ardennguyen/zalo-mcp version dependencies

# Everything below runs on the deployment host, as the service user, except the
# grep lines at the end, which run in a checkout of this repository.

# Disk, per account (Linux/macOS)
du -sh ~/.zalo-agent-cli/accounts/<ownId>/media
find ~/.zalo-agent-cli/accounts/<ownId>/media -type f | wc -l
ls -l  ~/.zalo-agent-cli/accounts/<ownId>/zalo.db*

# Cache contents, coverage and the media growth rate, read-only. zalo.db is encrypted since 3.0.0,
# so sqlite3 cannot open it: db query reads it (local, no login, safe beside the daemon).
zalo-agent --account <ownId> db query "
  select (select count(*) from messages)                                  as messages,
         (select count(*) from threads)                                   as threads,
         (select count(*) from messages where localPath is not null)      as media_rows,
         (select count(*) from messages where mediaPrunedAt is not null)  as media_pruned,
         (select count(*) from sync_gaps)                                 as gaps_total,
         (select count(*) from sync_gaps where status='pending')          as gaps_pending,
         (select (max(timestamp)-min(timestamp))/86400000 from messages)  as span_days"

# Pending gaps, oldest first
zalo-agent --account <ownId> db query \
  "select id, reason, datetime(fromTs/1000,'unixepoch'), datetime(toTs/1000,'unixepoch')
     from sync_gaps where status='pending' order by fromTs"

# Coverage watermarks and the self-heal's queue cursors
zalo-agent --account <ownId> db query \
  "select key, value from sync_state
    where key in ('lastConnectedAt','lastDisconnectedAt','lastSyncOkAt','lastSyncOkFrom')
       or key like 'offlineCursor:%'"

# Permissions: the first three are 0600 by code; zalo.db and media/ follow the umask
ls -l ~/.zalo-agent-cli/accounts.json ~/.zalo-agent-cli/credentials/
ls -l ~/.zalo-agent-cli/accounts/<ownId>/daemon-channel.json ~/.zalo-agent-cli/accounts/<ownId>/zalo.db

# Is the daemon really the only listener?
cat ~/.zalo-agent-cli/accounts/<ownId>/daemon.lock                                # a pid
jq '{pid, port, stages}' ~/.zalo-agent-cli/accounts/<ownId>/daemon-channel.json    # never print the token

# Health, and the claims it does NOT make
curl -s http://127.0.0.1:3847/health

# The findings this document leans on hardest
grep -n 'process.on("SIG' src/commands/listen.js src/commands/mcp.js       # SIGINT only
grep -n "createGapTracker\|createSelfHeal" src/commands/mcp.js              # mcp start tracks gaps and self-heals
grep -n "createSelfHeal\|reportGap(" src/commands/listen.js                 # so does listen
grep -n "markRead\|_readCursors" src/mcp/message-buffer.js                  # one read cursor per consumer
grep -n "liveApi(getApi" src/commands/mcp.js   # the tools and the notifier read the current session (fixed in 2.0.0)
grep -rn "isTrigger\|setAgentConnected\|autoDigestThreshold\|config\.mode" src/ | grep -v "\.test\.js"   # definitions only, no callers
```

**Source files worth reading before changing any of this:**
`AGENTS.md` §1, §2, §9, §13 · `src/core/daemon-channel.js` (the header comment is the design doc) · `src/core/daemon-sync.js` · `src/core/self-heal.js` and `src/zalo/queues/offline-queue.js` · `src/core/listener-lifecycle.js` · `src/core/lock.js` · `src/commands/listen.js` (the "How the daemon self-heals" note on `reportGap`) · `src/commands/mcp.js` · `src/mcp/mcp-http-transport.js` · `src/mcp/message-buffer.js` · `src/mcp/mcp-tools.js` · `src/mcp/mcp-config.js` · `src/core/db.js` (the `runInTransaction` JSDoc) · `src/core/logout.js` · `skills/zalo-cli/references/` · `INSTALLATION.md`
