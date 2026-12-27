# Sync through MCP

[Tiếng Việt](mcp-sync.vi.md)

The engine exposes 39 MCP tools, including `zalo_sync` and `zalo_sync_status`
(available in `@ardennguyen/zalo-agent-cli` v2.1.0+ and `@ardennguyen/zalo-mcp`
v2.0.0+). `mcp start --account <ID>` (or `ZALO_ACCOUNT=<ID>`) pins the process
to a specific registered account at startup and across reconnects; sync tools
use only that account's runners and lock, with no per-request account override.

## Usage

> **3.0 changed the MCP contract.** Since `zalo-agent-cli` 3.0.0 (wrapper `zalo-mcp` 2.1.0), every tool names a message `msgId` and a user `userId` (not `id`, `messageId` or `uid`), `threadType` is `"dm"` or `"group"` (a number is refused), and every id is a string. `zalo_sync` itself is unchanged; see the CHANGELOG's 3.0.0 usage notices for the rest.

Besides `messages` (below) and `reactions`, `stage` takes `cloud` (walk the zCloud index, as `sync-cloud`; `full: true` walks from the top; a "delete conversation" the queue records as done on one of the account's devices also removes that conversation's cached messages up to its anchor, as the live delete event does; preview it from the terminal with `sync-cloud --full --dry-run`), `media` (download the attachments a restore recorded, as `sync-media`: `threadId`, `kinds`, `days`, and `limit` files this run; every file is asked for whatever its age, as `sync-media` does: an old file the zCloud index lists comes from zCloud when the account's cloud key is stored (the login or `cloud key setup` stores it), else from Zalo's servers, and a file is counted gone only after a real 404; a key given at run time works only from the terminal, `sync-media --from-zcloud --key-stdin`/`--key-prompt`; the stage stops before the disk falls under `quota.minFree` or the account passes its quota, and leaves the rest pending) and `boards` (notes, pins, polls and reminders, as `sync-boards`: `threadId`, `limit` threads; a conversation the account no longer has is skipped, one Zalo says has no board for the account is counted `gone` and left out until it comes back, and the result gives `done`, `gone`, `skipped`, `failed` and `rateLimited`: the stage is `partial` only for a real failure or a rate-limit stop). Only `messages` taps the phone; an option given for a stage it does not apply to is refused.

Call `zalo_sync` only after the owner explicitly requests synchronization. A
coverage report or missing search result alone does not authorize a phone prompt.

```json
{"requestId":"restore-october-1","stage":"messages","from":"2026-10-01"}
```

The tool returns immediately with `jobId`, `state: "running"` and
`phoneConfirmationRequired: true`. Tell the owner to approve the request in the
Zalo phone app. Poll `zalo_sync_status` with `{"jobId":"<returned jobId>"}` every
few seconds. Omitting jobId returns the latest job or `{"state":"idle"}`. A messages
job also carries `eventLoop` (`maxMs`, `p99Ms`): the longest the daemon's event loop
waited while it ran. It stays low because the restore decodes and stores its batches in
a worker thread of its own; its result's `store` says where the batches were stored,
how many transactions it took and the longest one.

`progress` says where the job is, as data (a client can draw a notice from it): `phase`
(`waiting-for-phone`, `preparing`, `running`, `paused` while Zalo is idle on the phone,
then `done`, `nothing-to-do`, `cancelled` or `failed`), `percent` with `done` and `total`
(the conversations the phone has answered for; `null` until it is known, never a guess),
`askedAt` and `askEndsAt` (when the phone was asked, and when that request ends),
`resendAt` (from when `zalo_sync` with only `resend: <jobId>` may ask it again),
`confirmedAt`, `pausedAt`, `complete` and `code`; times are epoch ms. The media and boards
stages count files and conversations the same way.

Messages supports `days` (positive integer, up to 36500) **or** `from` (valid
YYYY-MM-DD UTC date). Omit both for all history the phone still holds. The window
applies to all conversations, not a single group. `waitMs` is an optional
30000–600000 ms per-phase budget, not a total job deadline.

A messages job also takes `fullResync` (ask the phone for every conversation in full,
ignoring what earlier runs settled: a long run, for a cache that looks incomplete) and
`shardSize` (1 to 30 conversations per batch, default 30; fewer means a first batch
sooner and less lost if the connection drops). Both are refused for reactions.

For the reaction backlog, call:

```json
{"requestId":"reactions-october-1","stage":"reactions","applyRemovals":true}
```

Reactions has no date window or phone restore prompt. `applyRemovals` defaults to
true and only applies received reaction removals to the local cache. The stage
does not send reactions or change messages on Zalo. It returns runner counts and
`socketAlive`. The `cloud`, `media` and `boards` stages cover the cloud index,
attachments and boards; conversation state (pins, archives, unread marks) is
restored only by the CLI's unified `zalo-agent sync`.

## When the daemon runs on-demand (3.0)

An `mcp start --http` server parks its socket when nothing needs it (on-demand
presence, the 3.0 default; stdio servers stay connected). `zalo_sync` needs the
socket: a call to a parked server wakes it and waits up to `presence.warmWait`
(10 s) for the connect; if it is still connecting, the call fails with the
retryable `WARMING` and `retryAfterSec`. Repeat it with the **same `requestId` and
arguments** after that many seconds. Once a stage runs, the daemon does not park
until it ends. Every tool, `zalo_sync_status` included, is refused with
`YIELDED` while another session of the same login holds the account (the owner
confirms `presence resume`) and with `SIGNED_OUT` after a Zalo login in a browser elsewhere
revoked this one (add the account again by QR). See
[configuration.md](configuration.md#users-the-always-on-cap-and-on-demand-presence).

## Results and retries

`completed` means the stage returned, not proof of a complete restore. Inspect
`result.reason`, `confirmed`, saved counts and `zalo_coverage` afterward. A
`partial`, `timeout`, `socket-lost` or unconfirmed result must be reported as
such. The runner preserves received data; the job tracker adds no database writes.
Failure produces `state: "failed"` with `error`; the stage lock is always released.
A phone that rejects the request, cancels it, is busy, is low on storage or is
signed out also fails the job, with that reason in `error` and a code in `errorCode`
(`PHONE_REJECTED`, `PHONE_CANCELLED`, `PHONE_BUSY`, `PHONE_LOW_STORAGE`,
`PHONE_SIGNED_OUT`, `PHONE_IDLE`, `PHONE_NOT_CONFIRMED` when nobody answered in time,
`NO_SPACE` when the disk here is full): nothing is restored
and nothing is recorded as synced. Only the phone's confirmations count as
`confirmed`, and the wait for one is ten minutes.

`zalo_coverage` also says why a sync would help (`syncReasons`: `COVERAGE_GAPS`,
`QUEUE_OVERFLOW`, `LAST_SYNC_UNFINISHED`, `NEVER_SYNCED`, `UNREADABLE_MESSAGES`, each with
`count` and `since`), the last run (`lastRun`), `sinceLastConnectedMs`, and in `unknown`
what this server cannot tell.

Use a unique 1–64 character `requestId` (`A-Z a-z 0-9 . _ : -`) for a new run.
Retry the same key **and arguments** after a client timeout: while retained, it
returns the existing job without starting sync or sending another prompt.
Reusing a key with changed parameters is an error. A busy socket stage returns
an MCP error immediately; no queued or automatic retry is created. The lock is
per data class: a `messages` job runs while a `media` or `cloud` job does (media
never holds text up), while two jobs of one class still run one at a time.

The process keeps the last ten jobs and twenty recent progress events per job
in memory. Jobs, results and request deduplication disappear on restart or
eviction. Check latest status when a start response is lost. After a daemon
restart, check cache coverage before deciding whether another restore is needed.
Closing an MCP request does not cancel its job. There is no cancellation tool;
do not start another run to cancel one. Stopping the daemon interrupts work and may leave a partial
restore. A lost socket is different: the stage waits up to 120 s for the daemon's
own reconnect and resumes (up to three times, asking the phone only for what
never arrived) before the restore ends partially, keeping what was stored.

## Architecture and security

`mcp start` keeps one sync job tracker shared by the stdio and HTTP transports
(HTTP creates a fresh MCP server per request but shares the tracker). Both tools
run the same sync stages as the CLI's daemon channel, use the current session for
each run, and hold the same stage lock as history fetches and self-heal (by data
class: the socket stages one at a time, `media` and `cloud` each beside them). No second
login or WebSocket is introduced; a messages restore stores its batches through the
daemon's store worker (a worker thread with its own database connection, writing in
short transactions), so the daemon keeps serving while it runs. A socket lost during
a restore waits for the daemon's reconnect and resumes up to three times, then ends
partially, as a daemon-routed CLI sync does.

The tools inherit existing MCP access: the same HTTP bearer token permits sync,
and stdio has the client's local process access. There is no per-bot permission
boundary. `zalo_sync_status` is read-only and never contacts Zalo. Logs remain on
stderr; jobs are not persisted. Rollback is a previously published engine and a
client restart, following [deployment guidance](deployment.md).
