# Configuration cookbook — `.env`, `mcp-config.json` and the setups worth running

> **Status:** verified against `zalo-agent-cli` `3.0.0`. Every file shown here exists, ready to copy, under [`docs/config-samples/`](config-samples/), and `tests/unit/config-samples.test.js` holds each one to the code: every `mcp-config.json` key is one the loader merges, every environment variable is one a source file reads, and the CRM receiver verifies a signature produced by the real webhook sender. Vietnamese: [`configuration.vi.md`](configuration.vi.md).

Two kinds of file configure a server, and they answer different questions:

| File | Holds | Format |
|---|---|---|
| `.env` | **Where and how this process runs**: storage directories, host, port, tokens, TLS, webhook URL and secret. Anything per machine or per account, and anything secret | `NAME=value` lines |
| `mcp-config.json` | **What the server watches and how it behaves**: which threads, buffer sizes, notifications, OAuth consumers, per-account overrides | JSON |

Secrets belong in `.env` (mode `0600`), not in `mcp-config.json`, and never on the command line: **a flag is visible to every user on the machine in `ps`**, an environment variable is not.

---

## 1. Where each file lives, and who reads it

| Location | Read by | Use it for |
|---|---|---|
| `<CONFIG_DIR>/.env` — default `~/.zalo-agent-cli/.env` | **every** `zalo-agent` / `zalo-mcp` command on the machine, from any directory | per-machine settings: data directories, `ZALO_AGENT_NO_UPDATE_CHECK`, defaults for all accounts. [`env/config-dir.env`](config-samples/env/config-dir.env) |
| `--env-file <path>` (or `ZALO_ENV_FILE`) | that one command | a service's own file: `/etc/zalo-mcp/<name>.env`, a container's `--env-file`. [`env/lan-server.env`](config-samples/env/lan-server.env), [`env/internet-server.env`](config-samples/env/internet-server.env), [`env/crm-backend.env`](config-samples/env/crm-backend.env) |
| `./.env` in the working directory | any `zalo-agent` started from that directory | avoid: it silently changes behavior depending on where you `cd`. Never put secrets here |
| `zalo-mcp/.env` in the wrapper's folder | the `zalo-mcp` launcher, before it starts the engine | **ports only**: [`env/wrapper-folder.env`](config-samples/env/wrapper-folder.env) |
| a systemd `EnvironmentFile=`, a shell `export`, a container's `-e` | the process as a real environment variable | the same names; these always win over every file above |
| `<CONFIG_DIR>/mcp-config.json` | `mcp start` (and `mcp wait` / the tools it serves) | the shared base for every account on the machine |
| `mcp start --config <path>` | that server | a second config for one service. It must exist and be valid JSON, or the server **refuses to start** (a missing file would otherwise mean "watch every thread"). It replaces the base file and the per-account file below |
| `accounts.<ownId>` block inside `mcp-config.json` | the server for that account | per-account overrides in one file: [`mcp-config/multi-account.json`](config-samples/mcp-config/multi-account.json) |
| `<accountDir>/mcp-config.json` — `~/.zalo-agent-cli/accounts/<ownId>/` | the server for that account | a per-account file; refused at start if present but unreadable |
| `<CONFIG_DIR>/storage.json` | every command that reads or writes a saved login | the key provider and the dkey layer that protect the saved files (top level, or per account in `accounts.<ownId>`, e.g. a tenant KMS key in `accounts.<ownId>.kms.key`, which every command reads), and `rowMac.verifyOnRead` (`actions` (default) or `off`: whether an action checks the cached message it acts on against its row MAC) ([security.md](security.md)); the local cache's `retention.*` and `quota.*` (see [Storage quotas and retention](#storage-quotas-and-retention)) and `groups.onLeave` (see [Leaving a group](#leaving-a-group-groupsonleave)); no secret in it |

### Precedence

**Environment files** are merged without overwriting: the first source that defines a name wins, in this order: the real process environment, `--env-file`, `./.env`, `<CONFIG_DIR>/.env`. (`zalo-mcp/.env` is loaded by the launcher the same way: it fills names that are not already set.)

**A setting** is resolved per account, highest first:

1. the command-line flag (`--http`, `--host`, `--auth`, `--webhook`, …)
2. `NAME_<ownId>` in the environment, e.g. `ZALO_MCP_HTTP_PORT_1000000000000000001`
3. `NAME` in the environment
4. `mcp-config.json`, later layers over earlier: the base file, then its `accounts.<ownId>` block, then `<accountDir>/mcp-config.json`
5. the built-in default

[`env/multi-account.env`](config-samples/env/multi-account.env) shows rule 2 over 3 in one file.

### The runtime policy (changed live, no restart)

Above all of these sits the **runtime policy**: the settings a console or an operator changes while the server runs.
Files and the environment are read once at start; the policy is read again on every tool call.

| Layer (lowest first) | Where |
|---|---|
| built-in defaults | the code |
| files | `mcp-config.json`, `storage.json` |
| environment | `.env`, `--env-file`, a systemd `EnvironmentFile` (bootstrap only: port, bind address, `publicUrl`, the key provider, the admin credential's *reference*) |
| **policy** | per tenant `<CONFIG_DIR>/tenants/<tenantId>.json` (for its users' accounts and the accounts it lists in `quota.tenant.accounts`), then per user `<CONFIG_DIR>/users/<userId>.json` (for the accounts it owns), then per account `<accountDir>/policy.json` |

The policy takes `confirmMode`, `hiddenChats`, `allowPinArgument`, `ownMyDocuments`, `clientEvents`, `preapproveVoiceToText`, `readMarks`, `routing.*`, `approval.*`, `media.store`, `media.photos`, `media.onOpen.*`, `media.deliver`, `media.inlineMaxBytes`,
`media.allowDeliver`, `media.linkTtl`, `media.tempfileTtl`, `media.linkAuth`, `media.linkRateLimit`,
`media.capability.*`, `media.autoOpen`, `webhook`, `webhookBatchSize`, `webhookMaxAge`, `webhookOwnMoved`, `quota.*`, `retention.*`,
`groups.onLeave`, `presence.*`, `session.renew.*`, `pages.brand`, `bots`, `botEvents` and `logging.supportContent` (an account's own policy only) and the `uploads.*` caps (not `uploads.localPaths`, `localPathRoots` or `allowPrivateUrls`) (`presence.alwaysOn.*` only in a tenant's or a user's policy; `quota.tenant.*` only
in a tenant's).
A key read only at start (`httpPort`, `host`, `publicUrl`, `tls`, `oauth`, `trustedProxies`, `localPeers`, `admin`,
`media.downloadDir`, the key provider and its options, `accounts`) and every secret (`webhookSecret`) is refused with
`restartRequired`; any other key is refused as unknown.
The files are sealed under the account's boot key (the tenants' and users' under their folder's `keyring.json`) and
carry a revision (`rev`) that every change raises.

Three writers, all checked the same way:

1. **The admin API** on the MCP HTTP server: `GET|PUT|PATCH /zalo/admin/policy` (this account),
   `/zalo/admin/policy/<ownId>`, `/zalo/admin/policy/tenants/<tenantId>`, and `GET /zalo/admin/usage`. It takes **its own
   credential**, never the agent's: `Authorization: Bearer <admin token>` or a client certificate (`admin.clientCa`).
   The MCP bearer token, the OAuth secrets and the access tokens the server signs are refused (401), so an agent can
   never change its own limits. `PATCH` is a JSON merge patch (`null` removes a key); `PUT` replaces the policy.
   `If-Match: "<rev>"` makes a write conditional: another rev is `412` and nothing changes; the reply carries
   `ETag: "<rev>"` and the effective settings. `400` names each bad key; `422` lists `restartRequired`. With no admin
   credential set the API does not exist (`404`). The same credential starts a data export of this server's account
   (`POST /zalo/admin/export/<ownId>`, [deployment.md](deployment.md) "Export my data"); its download link follows the
   `media.*` link settings. `GET /zalo/admin/usage` answers at once from the daemon's last measurement: the database's
   bytes are live, media, uploads and outbox come from a walk of the account's folders that runs in the background
   (never on the daemon's event loop) when the figure is older than 10 minutes, and move with each download and purge
   in between. A running daemon checks its figure every 10 minutes and walks a stale one on its own (3.17.0), so files
   written beside it (a command-line `sync-media`) are counted without anyone opening the usage, and the saved figure
   the fleet controller reads (`quota-state.json`) follows. `usage.measuredAt` (ms since the epoch) says when the folders were last walked and `usage.stale: true`
   that a newer walk is under way; the first call after a daemon start with no saved figure waits for its first walk.
   `zalo_profile` `usage` and `account status` read the same figure.
   `?media=days` adds `mediaByDay: [{day, bytes, files}]` to the account: its stored photos and files by the UTC day of
   their message, oldest first (a file several messages use counts once, on its newest message's day).
2. **`zalo-agent policy set|unset <key> [<value>] [--tenant <id>|--user <id>] [--if-match <rev>]`** (and `policy get
   [key] [--effective]`): through the account's running daemon (which applies the change at once), else into the file
   for the next start.
3. **A file drop** by a config-management tool: write the file as plain JSON (`{"policy": {...}}`), atomically. A
   running daemon picks it up within a second, checks it and seals it with the next rev. A file that does not validate
   is moved to `policy.json.rejected` and logged, and the last good policy stays. A daemon does not start on a policy
   file it cannot use.

Every change and every refusal is a line in `<CONFIG_DIR>/policy-audit.log`: when, who, which file, which keys, the old
and new rev. Never a value (a webhook URL can carry a token) and never a credential.

What a change does at once: `media.linkAuth` / `media.capability` revoke every outstanding media link; `hiddenChats`
revokes the links into newly hidden chats; `webhook*` moves the delivery to the new receiver or settings (queued events
stay queued); a lower `quota.*` is checked at once.

### Storage quotas and retention

The daemon holding an account (`listen` or `mcp start`) measures its storage (the message database's pages in use,
the media files, the webhook outbox) every `retention.purgeEvery` and applies these rules. Lowest first: the defaults,
`storage.json` (top level, then `accounts.<ownId>`), `ZALO_RETENTION_MESSAGES[_<ownId>]` /
`ZALO_RETENTION_MEDIA[_<ownId>]`, then the runtime policy.

| Key | Default | Meaning |
|---|---|---|
| `quota.account.limit` | `null` (no limit) | bytes, or `"2GB"` (1 GB = 1024³ bytes), or `"unlimited"` (beats a lower layer's limit) |
| `quota.tenant.limit`, `quota.tenant.accounts` | none | in a tenant's policy only: one limit shared by the listed accounts. On one host the engine sums only the accounts it runs. A member whose daemon is down is measured at each check as a daemon measures it (its database's pages in use, read with its own keys from a temporary copy, and its media folder), not taken from the figure its daemon last left; when its database does not open, its file sizes are used, and the daemon log says which. Nothing in that account's folder is written. For a tenant spread over several hosts the console is the source of truth (it reads `/zalo/admin/usage` and the events, and pushes per-account caps) |
| `quota.graceDays` | `45` | days kept after going over before the purge |
| `quota.warnAt` | `0.8` | the fraction of the limit that sends `warn` |
| `quota.purgeOrder` | `media-first` | stored media goes first, and messages only when `quota.purgeMessages` is on |
| `quota.purgeMessages` | `false` | `true`: over a limit, once the old media is gone, the oldest messages are deleted too. `false`: a quota never deletes a message |
| `quota.keepMediaDays` | `14` | a quota purge takes nothing of the last N days, neither media nor messages; `0`: no such protection. `db purge-media` and the `retention.*` rules do not look at it |
| `quota.minFree` | `2GB` | the free space kept on the disk that holds the account's data and media: bytes, or `"2GB"`, or `0` for none. `ZALO_STORAGE_MIN_FREE` wins over it, then the runtime policy, then `storage.json`. See [room before downloading](#room-before-downloading-quotaminfree) |
| `retention.messages` | `keep` | `keep`, or `<N>d`: messages N days old or older are deleted |
| `retention.media` | `keep` | `keep`, or `<N>d`: media files of messages N days old or older are deleted (the messages stay) |
| `retention.leftovers` | `keep` | `keep`, or `<N>d`: stored files that no message uses are deleted once they are N days old or older. See [files no message uses](#files-no-message-uses-retentionleftovers) |
| `retention.outboxDead` | `30d` | dead webhook deliveries are deleted after this |
| `retention.purgeEvery` | `6h` | how often the daemon checks (at least `1m`); `fleet purge` (a timer) asks a daemon that has not checked within twice this, and purges an account with no daemon itself |
| `quota.user.limit` | none | in a tenant's policy (the default per user) or a user's: the user's share, summed over the accounts it owns on this host; over it, each of its accounts gives up its share of the excess like a tenant's (events carry `scope: "user"`, `userId`) |
| `retention.mediaTempCap` | none | bytes, or `"1GB"`: the most the decrypted tempfile copies (`deliver: "tempfile"`) may hold; above it the oldest copies are removed first. The tempfile folder is the host's, so the cap counts every account's copies |

**Over a limit, caching goes on.** The daemon sends `storage_quota` events to the webhook (`listen` prints them, and
`mcp start` also hands them to its MCP clients as system events in `zalo_get_messages` / `zalo_wait_for_message`):
`{event: "storage_quota", accountId, scope: "account"|"tenant", tenantId?, level, usedBytes, limitBytes, overReason,
overSince, purgeAt}` with `level` `warn`, `over`, `grace_ending` (`daysLeft` 7 and 1), `purged` (`freedBytes`, `media`,
`messages`) and `ok` (back under: a raised limit or a renewal clears the grace clock). After `quota.graceDays` it
frees space with stored media until usage is at or under the limit; a tenant's accounts each give up their share of the
excess. Files that are also in the account's zCloud go first, then the others, the oldest first in each, and media of
messages without a date last. The last `quota.keepMediaDays` (14) days stay, and so does every message, unless
`quota.purgeMessages` is on: then the oldest messages follow (their search entries, reactions and row MACs with them; the
pages are zeroed by `secure_delete` and the WAL checkpointed). Such a purge raises the database's retention floor: no
sync or history fetch stores a message at or before it again.

**While a file that sets these rules cannot be read, nothing is deleted.** That is `storage.json`, or a policy file (the
account's, any tenant's, or a user's while the account has no known owner). The daemon's pass, `db purge`, `fleet purge`
and `db purge-media` then refuse with `CONFIG_UNREADABLE`, and so they do when `quota.graceDays` or
`quota.keepMediaDays` in `storage.json` is not a whole number of days. A running daemon goes on with the last policy it
could read.

**An account can stay over its limit.** When what may go is not enough, `level` stays `over`, caching goes on, one more
`over` event is sent, and `overReason` says why:

| `overReason` | Meaning |
|---|---|
| `grace` | the grace period has not ended; nothing was removed yet |
| `recent-media` | the media left is of the last `quota.keepMediaDays` days |
| `messages` | no media is left that may go, and messages stay (`quota.purgeMessages` is off) |
| `recent-messages` | with `quota.purgeMessages` on: what is left is of the last days |
| `other-accounts` | a shared limit: this account has given up its share, others have not |

**Also in zCloud** is decided from what this machine knows, without asking Zalo: the account has a paid zCloud plan (as it
was last read), its cloud key is stored here, the local index (`sync-cloud`) equaled Zalo's within the last 30 days, and
the index holds this very message's item with its size, checksum and key. Otherwise the order is by age alone.
`db purge-media` uses the same order, within its day and its bytes.

 The database file keeps its size (SQLite reuses the freed pages); usage counts the
pages in use. `zalo-agent db usage` (and `zalo_profile` `usage` over MCP) shows all of it, `db purge --dry-run` counts what is due, and `db purge --yes` runs
it now (through the daemon when one runs).

#### Files no message uses (`retention.leftovers`)

A stored file can lose its message: a download written twice, a purge that was cut short. Such files count toward the
usage. The daemon counts them at most once a day, folder by folder with rests between (`fleet purge` for a stopped
account), and every usage answer shows the last count: `leftover: {files, bytes, measuredAt}`, `null` before the first
one. Nothing is deleted by default. `retention.leftovers: "30d"` deletes those that are 30 days old or older, before
anything else is purged, at most once a day and only after a new count of every file; `db purge --dry-run` counts them. A file sealed for another account stays, and outside the
account's own folder (`media.downloadDir`) only files sealed for this account count or go. When the message cache is
empty, or more than half of the stored files belong to no message, nothing is deleted: then it is the cache that is
incomplete.

#### Room before downloading (`quota.minFree`)

Before a media download (`sync-media`, the media stage of `sync`, the fetch after a restore, `zalo_view_media`) and
before each file it saves, the engine checks that there is room: the disk keeps `quota.minFree` free, and the account
stays under `quota.account.limit` when one is set. When either would be crossed, the download stops and says why; the
files not yet saved stay pending, and the same command continues once there is room (free some space, or raise the
limit). The restore offered after a QR login is skipped the same way when there is no room, and the login names the
`sync` command to run later. Set `quota.minFree` to `0` (or `ZALO_STORAGE_MIN_FREE=0`) to turn the disk check off.

The admin token: `zalo-agent policy token --rotate` makes one and shows it once; only its SHA-256 is kept, sealed in
`<CONFIG_DIR>/admin/admin-token.json`, and a rotation retires the old one at once. Or point
`ZALO_MCP_ADMIN_TOKEN_FILE` (`admin.tokenFile`) at a file your provider fills (a systemd credential, a KMS-decrypted
mount). `ZALO_MCP_ADMIN_TOKEN` is for development.

### Leaving a group (`groups.onLeave`)

When the account **leaves** a group, is **removed** or **blocked** from it, or the group is **disbanded**, Zalo
deletes that group's local history at once. So does this engine by default:

| Value | What happens |
|---|---|
| `purge` (default) | At the exit: the group's messages (their row MACs and search entries with them; `secure_delete` zeroes the pages), reactions, board items (pins, notes, polls), reminders, cloud index and conversation state (pin, unread mark, read watermark) are deleted in bounded chunks that hand the event loop back, and its downloaded media: the files its messages point at and everything else in its folder `media/<threadId>/` (thumbnails, a message's second and later attachments; in a shared `--media-dir` / `media.downloadDir` root only the files sealed for this account), then the folder itself, except a file another conversation points at; media and export links into it are revoked. The group leaves `conv recent`, `zalo_list_conversations` and `zalo_search_threads`. |
| `keep` | Nothing is deleted. The group stays readable and is listed flagged: `gone: true`, `leftAt` (epoch ms), `goneReason` (`leave`, `removed`, `blocked`, `disbanded`) in `conv recent`, `zalo_list_conversations`, `zalo_list_threads` and `zalo_search_threads`; `db export` copies the same columns of `threads`. A send to it (`msg send` and the other `msg send-*`, `zalo_send_message`) is refused with the reason and the date. Kept groups follow the normal quota/retention order. |

Either way the group keeps a **delete marker** (`threads.deleteMarkerAt`, like Zalo's `deleteAllPrior` tombstone): no
writer -- the listener, a phone restore (`sync`), `msg history`, the offline catch-up or a cloud pull -- stores a
message of the group dated at or before it again. While a group is gone its later group events are ignored until a
`join` that names this account (Zalo's own rule); a chat message dated after the exit, or a restore's conversation
list that holds the group, also proves the account is back. A rejoin never brings back what was purged.

What is detected: our own `leave` / `remove_member` / `block_member` event (a running `listen` or `mcp start`); our
own `group leave` / `group disperse` (and `zalo_group` `leave` / `disperse`) on Zalo's success, **with no listener
running**, behind their usual confirmation (`--yes`; the MCP `confirmMode`); a disband from group info -- the group
listed in `removedsGroup`, or answered with error 161 (or not-a-member) when asked alone (`group info`, `group members`,
`zalo_group` `info`, `zalo_get_group_members`, the MCP thread-name cache at start, `sync`'s group fetch). Each exit is a
`group_gone` event: `{event: "group_gone", accountId, threadId, reason, leftAt, mode, source, purged: {messages,
reactions, boardItems, reminders, cloudItems, convState, files, filesShared, fileErrors, links}|null}` -- printed and
written to the JSONL and webhook by `listen`, and by `mcp start` to its webhook and live buffer (a system event in
`zalo_get_messages` / `zalo_wait_for_message`).

**`conversation_gone`** (engine 3.8.1), for a consumer that keeps its own copy of the account's conversations: one
event when a conversation stops being the account's, ids only: `{event: "conversation_gone", accountId, threadId,
threadType: "dm"|"group", reason: "deleted"|"disbanded"|"left"|"removed", at}` (`at` ISO-8601 UTC, when it happened).
`deleted`: the conversation was deleted (live, on another of the owner's devices, found in the zCloud queue, or by
this server's own `zalo_conversation` `delete`); a repeat of the same delete says nothing. `disbanded`, `left`,
`removed` (removed or blocked from it): a group exit as above, said at once, before any purge; a `keep` -> `purge`
switch says nothing new. `threadType` is left out when the cache does not know the conversation. `mcp start` sends it
to the webhook (the same signed receiver and outbox as the message events) and to the live buffer (a system event);
`listen` prints it and writes it to the JSONL and webhook. A hidden chat's is left out unless hidden chats are shown.

**`own_moved`** (engine 4.7.0, `webhookOwnMoved: true`, off by default), for a chat client behind the webhook: one event
each time one of the account's own messages is in the cache, whether it was sent on a device or through this server, and
when one is recalled: `{event: "own_moved", accountId, threadId, threadType: "dm"|"group", at}`. Ids only: the client
reads the conversation again. It does not need `clientEvents`, and it reaches no agent, live buffer or notifier. After a
catch-up it comes once per conversation, with `catchUp: true` and `recovered: true`. The watch filter applies; a hidden
chat's is left out unless hidden chats are shown. `mcp start` only.

It is a **live** runtime policy key (tenant < user < account), read at the moment of each exit, no restart. Lowest
first: the default, `storage.json` `groups.onLeave` then `accounts.<ownId>.groups.onLeave`,
`ZALO_GROUPS_ON_LEAVE[_<ownId>]`, then the policy. While one of these files cannot be read and nothing above it decides, or
the value is neither word, the history is kept. **Switching `keep` -> `purge`** purges the groups kept so far on the
next quota/retention pass (`retention.purgeEvery`; `db purge`, or `fleet purge` for a stopped account). **Switching
`purge` -> `keep`** changes future exits only: **purged history never comes back.** `policy set` and the admin API say
so in their reply (`notes`).

### Users, the always-on cap and on-demand presence

A deployment is **tenant > users > accounts**, by opaque ids the CRM gives (letters, digits, `-`, `_`; never a name or
an email). A user lives in `<CONFIG_DIR>/users/<userId>.json` (sealed, revisioned, like a tenant's file): its tenant
(exactly one), the accounts it owns, and its own policy. **Each account has exactly one owning user**; others reach it
through the CRM. A write that puts an account under two users, or under two tenants (through a user, or through a
legacy `quota.tenant.accounts` list), is refused with `409 MEMBERSHIP` (two tenants used to only warn). A tenant's
accounts are its users' accounts plus its legacy list, so quotas count toward the owner. Precedence inside the policy:
tenant < user < account.

The `presence` keys (in `mcp-config.json` `presence`, `accounts.<ownId>.presence`, and the policy, live):

| Key | Default | Meaning |
|---|---|---|
| `presence.mode` | `on-demand` (`always-on` for stdio MCP and a foreground `listen` printing to stdout) | `on-demand`: hold the socket only while something needs it; `always-on`: real time |
| `presence.idleTimeout` | `5m` (at least `30s`) | no demand for this long and the socket parks |
| `presence.minConnected` | `60s` | never parks sooner after connecting |
| `presence.maxWakesPerHour` | `12` | over it, the idle timeout doubles per wake (up to an hour) |
| `presence.warmWait` | `10s` | how long a cache read waits for a waking socket |
| `presence.connectOnStart` | `true` | one catch-up at start, then park |
| `presence.catchUpEvery` | `off` | a periodic catch-up while parked (e.g. `6h`) |
| `presence.maxLeases`, `presence.leaseTtl`, `presence.leaseTtlMax` | `64`, `90s`, `600s` | CRM leases per account |
| `presence.waitHoldsSocket` | `true` | a pending `zalo_wait_for_message` / `/events/wait` holds the socket (a tier may turn it off; held time is metered) |
| `presence.onKick` | `yield` | on-demand only: when another session **of the same login** (a second copy of these credentials, a second tab of one browser) takes the socket, let it go and refuse every request until the user confirms `presence resume` (`yield`), or end the daemon with exit 3 (`exit`) |
| `presence.alwaysOn.maxPerUser` | `1` | tenant or user policy: always-on accounts per user |
| `presence.alwaysOn.maxPerTenant` | none | tenant policy: always-on accounts per tenant |
| `presence.alwaysOn.onCap` | `demote` | tenant or user policy: what a write that would go over a cap does. `demote`: the oldest always-on account goes to on-demand (below); `refuse`: the write is refused with `409 ALWAYS_ON_CAP` and nothing changes. A lowered cap still demotes in both modes |

`ZALO_PRESENCE_MODE[_<ownId>]` and `ZALO_PRESENCE_IDLE_TIMEOUT[_<ownId>]` sit between the files and the policy.

**The cap demotes the oldest.** When a write (an account, a user or a tenant) takes a user or a tenant over its cap,
or a cap is lowered, the account that became always-on first is set to `on-demand` (an account-level policy write by
`presence-cap`, a `capDemoted` audit line, and `demoted: [...]` in the admin API's reply). The check runs under a host
lock, so two concurrent writers cannot both pass it. Only the accounts on this host count.

Admin API (its own credential): `GET|PUT|PATCH /zalo/admin/policy/users/<userId>` with a body
`{tenant?, accounts?, policy?}`, and `GET /zalo/admin/presence/always-on` (always-on accounts per user and capped
tenant, against the caps). CLI: `zalo-agent policy get|set|unset ... --user <userId>`; the membership is set with
`policy set tenant <tenantId> --user <id>` and `policy set accounts <ownId,ownId> --user <id>`.

### Limits, access and secrets for a console

Generic limits a console (a control plane, a CRM) sets per tenant or user; the engine knows no plans or prices.

| Key | Where | Meaning |
|---|---|---|
| `limits.accountsPerUser` | tenant (default per user) or user | the most accounts a user may own: a write that adds one more is refused (`409 ACCOUNTS_PER_USER_LIMIT`), and so is a QR add before its login starts. A lowered limit removes nothing |
| `limits.usersPerTenant` | tenant | the most users a tenant may have: a new user or one moved in over it is refused (`409 USERS_PER_TENANT_LIMIT`) |
| `media.store` | any | `all` (default), `none` (text-only storage) or a list of kinds (`["photo", "voice"]`): the one media downloader fetches no other kind, whether for the listener, `sync-media`, a restore or `zalo_view_media` (which answers `MEDIA_NOT_STORED`); the message rows are stored as always |
| `media.photos` | `one` | what is kept of an HD photo: `one` picture, or `both`: the standard one as a JPEG that any device can show and the HD one as JPEG XL beside it, for photos fetched from then on. Costs about 600 KB more for each HD photo sent as JPEG XL; both copies count for the quota and go together. `zalo_view_media` gives the HD copy as a link (`deliver: "link"`) unless `size: "standard"` |
| `media.onOpen.threads` | none (off) | the conversations (ids as text, `["<threadId>"]`) whose videos, files over `media.onOpen.maxBytes` and files of unknown size are left on Zalo until somebody opens the message: `zalo_view_media`, or `zalo-agent sync-media --msg <msgId>`. Every other fetch leaves them pending, a sync's media stage included; photos and voice messages under the limit are fetched as always. **Zalo's links expire: a file first opened much later may be gone.** Zalo has no such rule per conversation. In an account's own policy only: `zalo-agent policy set media.onOpen.threads <id>,<id>` |
| `media.onOpen.maxBytes` | `"30MB"` | the largest file fetched without being opened in those conversations (30 MB is what Zalo itself fetches ahead) |

Admin API routes (the same admin credential; every refusal carries a stable `code` beside `error`):

- `GET /zalo/admin/policy/users`, `GET /zalo/admin/policy/tenants`: every user (`userId`, `tenant`, `accounts`, `rev`)
  and every tenant (`tenantId`, `users`, `accounts`, `rev`, `file`). `DELETE /zalo/admin/policy/users/<userId>` and
  `DELETE /zalo/admin/policy/tenants/<tenantId>` delete the file, refused with `409 USER_HAS_ACCOUNTS` or
  `409 TENANT_HAS_MEMBERS` while it has members (`404 USER_NOT_FOUND` / `TENANT_NOT_FOUND`).
- `/zalo/admin/access/<ownId>`: the account's access and secrets, on the fleet controller and on the account's own
  server alike. A running daemon takes each change at its next request.
  - `GET` (all of the below at once, never a secret or a hash); `GET .../oauth/clients`, `GET .../oauth/grants`,
    `DELETE .../oauth/grants/<grantId>`, `POST .../oauth/revoke-all` `{clientId?}`, `DELETE .../oauth/clients/<clientId>`
    (a registered client and its grants; a configured one is `409 CLIENT_CONFIGURED`). The configured clients are the
    ones the account's daemon serves: its primary client from its own environment (`ZALO_MCP_OAUTH_CLIENT_ID[_<ownId>]`,
    the fleet's `<env-dir>/<ownId>.env` included) or `mcp-config.json`, and `oauth.clients[]`. Each listed client has a
    `source`: `config`, `dynamic` (registered itself) or `account` (made here).
  - **Last used and automatic clean-up** (fixed behavior, no setting). Each grant lists `lastUsedAt` (its last access
    token on `/mcp` or refresh; `null`: not used since it was approved) and each client and API key `lastUsedAt` too,
    written at most once an hour, never per call. A running daemon cleans up shortly after it starts and then daily: a
    grant not used for 30 days is revoked, a registered client (`dynamic`) left with no live grant and not used for 30
    days is removed (a client made here or configured never is), and an API key not used for 90 days is revoked unless it
    has `keep`. Each item lists `removeAfter`, the time it goes if it is not used again (`null`: never), so a console can
    warn ahead. Every removal is one line in the policy audit log (ids only) and one entry in `GET .../removals` (and the
    summary's `removals`), newest first, kept 90 days: `{at, kind: grant|client|apiKey, id, reason, clientId, name,
    agent, lastUsedAt}`, `reason` being `unused`, `expired` (a grant whose refresh token ran out: also unused) or
    `replaced`. An app that registers again with the same name and redirect URIs and no secret (an http loopback URI
    with any port) gets its earlier client back, and the grant it then gets replaces (revokes) its earlier grant for the
    same agent (`reason: replaced`); the same app signed in on two machines for the same agent therefore keeps one
    sign-in.
  - `GET|PUT .../oauth/settings` (`{mode}`: `off`, `automatic` or `specific`) -> `{mode, source, approverSet,
    publicUrl}`, how AI apps sign in to the account's MCP server, applied by the running daemon at its next request (no
    restart). `off`: every OAuth route answers 404 as on a bearer-only server; the grants already given are kept but
    refused while off, and API keys and the bearer token keep working. `automatic`: dynamic client registration
    (`/register`) is on and advertised. `specific`: only the configured clients and those made here are known;
    `/register` answers 404. Every connection is still approved with the confirmation password. `source` is `account` once a
    mode is saved (`oauth-settings.json` in the account folder, 0600), else `config`: `automatic` when
    `oauth.allowDynamicRegistration` / `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` is on, else `specific` when a client is
    configured, else `off`. Turning it on is `409 APPROVER_REQUIRED` with no confirmation password and `409
    PUBLIC_URL_REQUIRED` with no `publicUrl` (the issuer must be fixed); `400 INVALID_OAUTH_MODE` otherwise. The OAuth
    routes exist on any server with a `publicUrl`, so this works on a daemon started with OAuth off; a server with no
    `--auth` token and no client secret signs its tokens with a key of its own (`oauth-signing-key.json`, 0600). Once a
    mode is saved the bearer check stays on, even off.
  - `POST .../oauth/clients` (`{name, clientId?, redirectUris}`: a name of 1-60 characters, an optional id of 3-64
    characters `[A-Za-z0-9._-]`, else one is made, and 1-10 https callback URLs) -> `201 {clientId, clientSecret, name,
    redirectUris, createdAt}`: a confidential client (`client_secret_post` or `client_secret_basic` at `/token`) whose
    secret is shown this once; only its SHA-256 is kept. `409 CLIENT_EXISTS` for a taken id, `409 CLIENT_LIMIT` past 50.
    `DELETE .../oauth/clients/<clientId>` removes it and its grants.
  - `GET|POST .../api-keys` (`{label, expiresAt?, keep?}` -> `201 {keyId, label, createdAt, expiresAt, lastUsedAt,
    keep, removeAfter, key}`: the key, shaped `zak_<keyId>_<secret>`, is shown once; only its SHA-256 is kept, sealed in
    `api-keys.json`), `PUT .../api-keys/<keyId>` (`{keep: true|false}`: `keep` exempts a service's own key from the
    clean-up), `DELETE .../api-keys/<keyId>`. A key is a bearer for the account's MCP server beside `ZALO_MCP_AUTH_TOKEN` (the legacy key,
    which keeps working); the first key turns the bearer check on for a server that had none.
  - `GET|PUT .../webhook` (`{url}` or `{url: null}`: the account's `webhook` policy key), `POST|DELETE
    .../webhook/secret` (rotate: the new secret is shown once and signs the next delivery, ahead of
    `ZALO_WEBHOOK_SECRET` and `webhookSecret`; clear: back to those), `POST .../webhook/test` (one signed
    `webhook_test` event: `{delivered, status, signed, ms}`; `409 WEBHOOK_NOT_SET`).
  - `GET|PUT|DELETE .../approver` (`{password}`, at least 8 characters, kept as a scrypt hash), `GET|DELETE
    .../cloud-key` (whether a zCloud key is stored; delete it).
  - Every change is an audit line with the account, an action code (`apiKey.create`, `oauth.grant.revoke`,
    `webhook.secret.rotate`, ...) and the id it touched, never a value.

The fleet controller adds `GET /zalo/admin/usage` (every account's storage, summed per user and per tenant against
their limits, and the disk), `GET /zalo/admin/accounts/<ownId>/usage` (one account's, running or stopped, also with
`?media=days`) and `GET /zalo/admin/routes` (account id -> loopback port and `/a/<id>` path, the OAuth
discovery rewrites, the paths to block, and with `--domain` the Caddyfile `fleet generate --domain` writes) for a host
agent that keeps the reverse proxy; the controller itself changes no proxy configuration. A QR add
(`POST /zalo/admin/accounts/qr`) is refused before its login starts for an unknown user (`404 USER_NOT_FOUND`), a user
at `limits.accountsPerUser` (`409 ACCOUNTS_PER_USER_LIMIT`) or an always-on add over a cap that refuses
(`409 ALWAYS_ON_CAP`); `accountId` in its body names an account the user already owns (a login again), which passes.

**Who runs on-demand.** `mcp start --http` and `listen --daemon` follow `presence.mode` (on-demand by default);
stdio MCP and a foreground `listen` printing to stdout are always-on whatever it says. A parked socket wakes for an MCP
tool call, a `zalo_wait_for_message` / `GET /events/wait`, a CRM lease (`/zalo/presence/leases`), a CLI request routed to
the daemon (an upload, a `sync` stage, `mcp wait`) and `presence wake`; after `idleTimeout` with none of them it parks
again. What arrives while parked comes back from Zalo's offline queue on the next connect, flagged `catchUp: true`
(webhooks too): real time is the always-on tier. `--no-self-heal` with on-demand is refused at start (the catch-up is how
a parked window comes back). A policy change of a `presence.*` key applies at once.

**Tools while waking.** Each MCP tool has a class: `none` (sends, lookups) runs at once beside the wake; `fresh` (cache
reads: `zalo_get_messages`, `zalo_get_history`, `zalo_search_messages`, `zalo_list_conversations`, `zalo_coverage`)
waits up to `warmWait` for the connect and its catch-up, then answers with a `presence: {state, catchUp,
coveredUntil}` block; `socket` (`zalo_sync`, `zalo_forward_message`, a send with a file or a video) waits up to
`warmWait`, then fails with the retryable `WARMING` (`retryAfterSec`); `wait` (`zalo_wait_for_message`) holds the socket
while it waits (`waitHoldsSocket`). A CLI request routed to the daemon behaves as `socket`. The daemon never parks in the
middle of a running sync stage.

**Yielded and signed out.** Zalo keeps one web login per account: a QR login on any browser revokes the previous one,
while the phone and the Zalo desktop app coexist with the server. **Do not open the account in a browser while a server holds it**;
read and reply on the phone or in the desktop app beside it. There are three states nothing recovers from on its own, and in
each the daemon **stays up** (status, the admin API, a QR re-add keep working) and **refuses** every tool call, lease,
wait and CLI request:

| State (`account_state`) | When | Refusal | Ends with |
|---|---|---|---|
| `yielded` | on-demand, `onKick: "yield"`: another session of the same login took the socket (close 3000) | `YIELDED` | the user closes that session and confirms: `zalo-agent presence resume --yes`, `POST /zalo/admin/presence/resume`, the fleet controller's `POST /zalo/admin/accounts/<ownId>/presence/resume`, or MCP `zalo_profile` `presence_resume` (confirmMode applies) |
| `signed_out` (presence `signed-out`) | any mode: Zalo refuses the saved login three times (another browser QR-logged into Zalo) | `SIGNED_OUT` | adding the account again by QR (`zalo-agent login`, or the fleet controller's QR add, which restarts the daemon) |
| `locked` (presence `locked`) | any mode: Zalo locked or restricted the Zalo account itself (a login answered 210 or 212), at start or while running; nothing retries | `ACCOUNT_LOCKED` | the account's owner contacts Zalo support, then adds the account again by QR; until then a restart stays `locked` (the `revoked.json` marker with `via: "account-locked"`) |
| `client_check_required` (presence `client-check-required`) | any mode: Zalo refused a sign-in while its server has a check on that this client cannot pass (which may be the reason), at start or while running. One try, then nothing retries; the saved login and device are kept. The check being on stops nothing by itself | `CLIENT_CHECK_REQUIRED` | look for a newer `zalo-agent-cli`, then try once with a take-back (`fleet restart <account> --take-back`, the fleet controller's start, or `ZALO_TAKE_BACK=1`); if another browser signed in to the account instead, add it again by QR. Until then a restart stays held (the `revoked.json` marker with `via: "client-check"`) |

All go to the webhook, the MCP buffer, `/status` (`socket.state` `yielded` / `signed-out` / `locked` / `client-check-required`, a warning), `/metrics` and
`presence status`. A signed-out daemon used to end with exit 4; `ZALO_EXIT_ON_SIGNED_OUT=1` keeps that ending (the
systemd unit's `RestartPreventExitStatus=3 4 5` still keeps such a unit down). Always-on keeps exit 3 on a kick, except that an always-on `mcp start` daemon with a Zalo Bot running stays up for the bot alone instead (`kicked`, `account_state` detail `botsOnly: true`): its Zalo socket stays closed and is never reopened, every request that needs the account is refused with `KICKED`, `kicked.json` is written as before, and the bot answers with a notice ([zalo-bot.md](zalo-bot.md)); a restart takes the account back (the fleet controller's `start` of such an account restarts it).

**Many accounts waking at once.** `ZALO_CONNECT_SLOTS` (default `0`, no cap; fleet samples `16`) caps how many daemons
on the machine are waking at once: a wake takes a slot (`<CONFIG_DIR>/connect-slots/`) until its first catch-up ends,
at most 60 s; `ZALO_CONNECT_SLOT_WAIT` (seconds, default `120`) is how long a wake waits for one before going ahead.
Both take an `_<ownId>` form. `/status` and `/metrics` carry `lastWakeMs` / `lastCatchUpMs`
(`zalo_presence_last_wake_seconds`, `zalo_presence_last_catch_up_seconds`) and the metered connected time.

### Agents sharing one account (`routing`)

Several agents can use one account's MCP server at once (a hosted assistant, a Claude Code session, a Claude app
connector). The `routing` block names them, so the server knows which agent each call comes from, puts the agent's
**mark** in front of what it sends, and records which agent sent which message. This is the first part of the
Companion Router; nothing is routed or refused yet, and every caller still sees every message.

```json
"routing": {
  "marks": "shown",
  "presenceWindow": "90s",
  "aiMarkRequired": false,
  "unmarkedCredentials": [],
  "agents": [
    {"slug": "dev", "name": "Dev", "credential": "apikey:0123456789ab"},
    {"slug": "ai", "name": "AI", "kind": "companion", "credential": "apikey:ba9876543210", "mark": "🤖 AI:"},
    {"slug": "claude", "name": "Claude", "credential": "oauth:claude-app", "voice": "me"}
  ]
}
```

- **`credential`** binds the agent to a credential the server already checks: `apikey:<keyId>` (a named API key,
  `access` API or `mcp agents` lists the ids), `oauth:<clientId>` or `oauth:<clientId>/<grantId>` (a connector, or one
  grant of it), `connector:<slug>` (the agent's own connector address, see below), `legacy` (the `--auth` deploy token),
  `open` (a server that asks for no token), `stdio` or `stdio:<name>` (a local stdio server started with
  `ZALO_MCP_AGENT=<name>`). The agent is never a name the caller types; a tool's `consumer` input is only a sub-name (a
  label, not a boundary).
- **One connector per agent.** `<publicUrl>/mcp/a/<slug>` is the same MCP server under an agent's own address. Added as
  a connector (a Claude app project's, say), it runs OAuth for the resource `<publicUrl>/mcp/a/<slug>`: the approve page
  tells the owner which agent he connects, and the grant's tokens carry that address as their audience. Such a token
  opens that address and `/mcp`, never another agent's address; it is the agent bound by `connector:<slug>`, or no
  agent at all when none is (it fails closed). Other credentials (API keys, the deploy token) work on the address as on
  `/mcp`.
- **`voice`** (4.0.0): how the agent speaks to everyone but the owner, `assistant` (as the owner's assistant: its
  **`mark`**, default `🤖 <name>:`, goes in front of every text and caption it sends with `zalo_send_message`, unless
  the text already starts with it) or `me` (as the owner: no mark). The owner always gets `assistant`, My Documents
  included. A Behaviour group's own `voice` (`routing.access.groups[j].voice`, below) wins for its senders. Each
  message an agent gets carries its voice for the sender in `call.voice`, and a send answering a message (`forMsgId`)
  is marked by that sender's voice (naming none: the conversation's people, by their Behaviour group). An agent with
  no `voice` keeps what the older settings said, read once: the account's **`marks`** (`shown`, the default, or
  `hidden`) and the agent's **`markDisplay`** (`inherit`, the default, `everywhere`, `owner`, `none`): `everywhere`,
  or `inherit` with marks shown, is `assistant`; `none`, `owner`, or `inherit` with marks hidden, is `me`.
- **`aiMarkRequired`** (4.1.0; `true` or `false`, default `false`: nothing changes): with `true` every text an MCP
  caller sends starts with `🤖`, so nobody takes an AI's words for a person's. The voice `assistant` puts the agent's
  mark, with `🤖 ` in front of a custom one that does not start with it; the voice `me`, a caller bound to no agent and
  one bound to an agent turned off put a bare `🤖`, no name. The server adds it and no caller can turn it off; a text
  that already starts with the very mark is not marked twice, and text after a bare `🤖` that would read as a name
  (`Note: …`) starts on the next line. Besides `zalo_send_message` it goes on a note, a reminder's title, a poll's
  question and the options added to one, a friend request's message, an auto-reply, and the texts and captions of
  `oa msg`, `oa group send` and `bot send…` through `zalo_official` (`request-info`: its title). It cannot go on a send
  with no text of its own (a sticker, a voice message, a contact or bank card, a GIF, a file without a caption on a Zalo
  Bot), a forward, a ZBS template, an OA article, a transfer note, a name or profile field, or a saved quick message. Of a
  text split into several messages, the first carries the mark and each later one a bare `🤖`, inside Zalo's limit. The
  agents are told of it on connect, and never to deny being an AI when sincerely asked.
- **`unmarkedCredentials`** (4.1.0; a list of at most 50, default empty): with `aiMarkRequired`, the credentials
  through which people or the service itself write, in the forms of an agent's `credential`; their texts stay as they
  are without `aiMarkRequired`. An OAuth client covers its grants, but not a sign-in made for an agent's own address
  (list its `connector:<slug>`). In a live policy it is set in an account's own policy only. List only what a person
  writes through: such a connection may also send the owner's own typed words (`typedByOwner`, 4.11.1), which call agents
  as the owner does.
- **`powers`** (4.2.0; optional): what the agent may do on its own. It only narrows what the Behaviour rules and the
  account's confirm mode give; an agent without it, and a connection bound to no agent, are not limited here.

  ```json
  "powers": {"work": true, "workUntil": "2026-12-26T03:00:00Z", "risky": ["msg", "label"], "riskyUntil": "2026-12-26T03:00:00Z"}
  ```

  - **`work`** (`true` or `false`, required): may it work on the account, not only answer? `true`: naming no message it
    acts for the owner, as every signed-in connection does. `false`: it answers only. A call naming a message
    (`forMsgId`) reaches that message's conversation and no other, at `reply` at most, whoever wrote it, the owner
    included, and only when messages of that conversation were sent to the agent (its own, observed or handed to it, in
    the last 30 days). A send to My Documents is allowed while it answers a message. Naming none it may only look up
    names (a person, a list of conversations by the rules). It sees the messages sent to it, also with `view: "all"`. What
    works across conversations or on the account is refused: sync, zCloud, the official-API tool, raw reads and writes
    (`zalo_read` but for stickers and GIFs, `zalo_write`), friend lists, auto-replies, the profile's settings and devices.
    What only this power would allow is refused **`NO_WORK_POWER`**.
  - **`workUntil`** (optional, only with `work: true`): from this time on, `work` is off.
  - **`risky`**: who confirms the actions asked about first. `"ask"` (default): the owner, each time, as `confirmMode`
    `human` asks him, whatever the account's mode; the agent's own `confirm: true` does not count. `"account"`: the
    account's `confirmMode`. A list of kinds: these run on the agent's own `confirm: true`; every other kind asks. The
    kinds are the first part of a guarded action's key: `msg`, `conv`, `group`, `friend`, `poll`, `reminder`, `label`,
    `catalog`, `cloud`, `bank`, `autoReply`, `quickMsg`, `profile`, `presence`, `oa`, `write`, and `account`, `db`,
    `fleet`, `logout`, `webhook`, whose actions only the CLI has. Allowing `write` leaves `zalo_write` with the
    account's own mode. `dryRun` is always free, and the CLI's own confirmation is not touched. An agent that can open
    the approve page could approve there: set `approval.secret` or `approval.deliver`, as for `human`.
  - **`riskyUntil`** (optional, only with a list): from this time on, every kind asks.

  Times are ISO 8601 with their zone and are read at each call: no restart. An unknown field or kind, or a bad time,
  refuses the policy. The agent is told its powers on connect, and `zalo_inbox` `whoami` gives them as they are now
  (`agent.powers`). Each use is a **`power`** routing event, ids only: `{agent, power: "work"|"risky", action, threadId?,
  outcome: "used"|"asked"|"refused"}`, `action` being the tool with its action (`zalo_conversation mute`) or the guarded
  action's key (`msg.undo`): every risky action and every change, and a read at most once an hour per agent, tool and
  conversation.
- **`type`**: `service` (default for the `companion` kind) or `client` (default for every other kind). A service is
  woken when a message comes: it is always `ready`, never away, and only turning it off (`enabled: false`) stops its
  messages. A client (an interactive client, such as an MCP session that can be closed) may be offline (below). Set on the record,
  never guessed from the agent's calls.
- **`delivery`**: `live` (default) or `onDemand` (default for OAuth connectors): an on-demand agent not seen lately
  shows `onDemand`, never offline. **`enabled`**: `false` shows the agent `disabled`.
- **`presenceWindow`** (default `90s`, at least `10s`): an agent seen this recently, or with a
  `zalo_wait_for_message` open, is `listening`; `zalo_inbox` `status` sets `away`.
- **Who sent what** is kept sealed in `accounts/<ownId>/sent-by.json` (ids and agent names, no text; 30 days, the
  newest 5,000 sends). `zalo_get_history` and `zalo_search_messages` return `sentBy: {agent, name, sub}` on the
  account's own messages. Presence is written to `accounts/<ownId>/agents-presence.json` (agent names and times).
- The live policy's `routing.agents`, `routing.marks` and `routing.presenceWindow` win over the file and change with no
  restart (`routing.agents` only in an account's own policy). See them with `zalo-agent mcp agents`, the admin API's
  `GET /access/<ownId>/agents`, or, as an agent, `zalo_inbox`.

**Routing.** With `routing.enabled: true` every incoming message gets one handler, decided once by the engine
(src/core/message-router.js) and carried on the message as `route: {to, by, ruleId, observers}` (also in the
webhook). First the **calls**: a route's **trigger** (its `word` and `words`, at most 10: `@word` in call position, `#word` in
call position or, when nothing there names a responder, anywhere outside quotes; from the owner, or from anyone when
the route allows it; the trigger is removed from `text` and kept in `rawText`), the Companion's call names
(`routing.callNames`), and **a reply** quoting a message an agent sent or one that called it (the owner's own reply
calls an agent only by quoting a message that agent sent, 3.17.0: see **A reply is a call** below). **A routed agent
is called by its routes' triggers only** (4.0.0): its short name (`@dev`, `#dev`) is its MCP address and calls
nobody. **In a group, a typed call needs a real mention of the account first** (4.0.0): from anyone but the account
itself (the owner's other accounts included), a trigger, a call name or a `#word` counts only when the message
carries a Zalo mention span of this account (`@Account #dev …`), whose tag is left out before the call is read; typed
on the account itself, the trigger alone calls; a typed call that does not count leaves the message an uncalled one
(the table and the default, never `by: "trigger"`). A reply quoting a responder's message needs no mention. **In a
DM** no mention is needed and anyone may call: the Companion by its call names (what it may then do for the sender is
his Behaviour level on `call`), an agent when its route trigger's `who` lets the sender use it. The account's own
quote of a responder's message in a DM (outside My Documents) is the owner answering the person there, never a call:
only an explicit call in it counts (4.0.0). A Zalo Bot's message that calls nobody goes next to the agent that last
answered that person in that chat within the bot's `followUpMinutes` (`route.by: "followUp"`; the Bot API gives no
reply data; [zalo-bot.md](zalo-bot.md)). Then the **routes** table (first
match: `threads`, `threadType`, `myDocuments`, `senders`, Zalo `labels`, `kinds`, a time `window`, `mentionsAccount` for
a group message that mentions the account or @All; see **Who a route takes** below), then a Zalo Bot's own handler (a bot whose `handler` names an agent:
`route.by: "bot"`), then, for a Zalo Bot's message, the account's **Companion** when it is on (not turned off), whatever
the default's target (`route.by: "bot"`: the default route, the owner in his Zalo apps as a rule, never answers
in a bot's conversation), then the **default**. Who answers a message is delivery: it never gives or takes access,
which is the owner's Behaviour rules' alone (below). The owner's `@end` calls nobody and ends nothing (nothing is open
to end). A route's `ownership` (`thread`, `message`, `auto`) is accepted and ignored. Presence never moves a message. A
**service** is always routed to. A **client** that is offline keeps its message: it is routed to it with
`route.queued: true` (a `queued` routing event, and a log line) and the client reads it, in order, when it connects
again. A client is online while one of its `zalo_wait_for_message` calls is open, and for 10 s after the last one ended
(the time to read what it returned and wait again); offline otherwise, including between the calls of a client that
only polls. The time since its last call never counts. The first message of each absence in a conversation also
carries `route.absence: {agent, name, notifier, guidance?}`: the default route's agent (`notifier`, the companion as a
rule) tells the sender, in its own words and under its own rules, that the client is offline and the message is
queued; it gets the message with its sender's rule as it is, like any responder. The engine sends no text of its
own for it; **`routing.awayNotice`** (account, up to 500 characters) is the owner's guidance for that notice. Only an
agent turned off (`enabled: false`, or past the plan's allowance) hands its message on: down its route's own
`fallback` list as the owner wrote it (another agent, `human`, or `{autoReply: text}`), then to the account's
**Companion** when it is on (4.0.0), then to the default route's target, down the default route's `fallback` list, and
only then to the owner (`human`); each such fallback is logged, kept as a `fallback` event with its `before` and
`reason`, and told to the owner in My Documents. The message keeps the call it was (4.0.0): `route.by` is `fallback`
and `route.before` the agent turned off, while the next responder's `call.by` stays as it reached that agent
(`trigger`, `mention`, `reply`, `rule`, …) with `call.before: <agent>`. Reply affinity and
fallback always apply. **Since 3.9.0** `routing.claims`, `routing.isolation`, `routing.settings` (`claimTtl`,
`humanPause`, `stickyTtl`, `affinityTtl`) and a trigger's `sticky` are accepted and ignored: the human pause, sticky
focus, claims and per-agent privacy are gone. Nothing is assigned, claimed or owned: the Behaviour rules below decide
what any agent may do.

**The owner's own messages.** Each message the account sent carries `isSelf: true` and **`sentFrom`**: `"engine"` when
this engine sent it (an agent through a tool, a notice, a staff relay: its client id was given by this daemon's session,
or the agents' send record or `sent-by.json` names it), `"device"` when the owner typed it on his phone, PC or web,
`"console"` (4.11.1) when he typed it in a chat client that sends through this engine and says so. The
daemon keeps its client ids sealed in `engine-ids.json` for 30 days (3.14.0), so a catch-up after a drop or a restart,
My Documents included, still knows its own messages. A CLI command run beside the daemon (`msg send` and every other
send) reports each client id to it before the send goes out (3.14.0), so its message is `engine` too; for two minutes
after such a report, an own message whose id is not known yet waits up to 3 s for one. A program other than this
engine sending with the account's login reports nothing and still counts as `device`. A
device message outside My Documents reaches the agents only when it calls one (a trigger, `@agent`, a reply to an
agent's message), with the owner's level; anything else is the owner talking to people and goes to nobody. An
engine message is never routed. This holds with routing off too.

**A chat client the owner types in** (4.11.1) passes `typedByOwner: true` to `zalo_send_message` for the words he typed.
That message is then his own, as one typed on a device: `console` follows every rule above that says `device`, and it
carries no `sentBy`. Only a credential in `routing.unmarkedCredentials` that is bound to no agent may pass it, and not
together with `forMsgId`; any other is refused (`NOT_A_PERSONS_CREDENTIAL`) and nothing is sent, so an agent never passes
as the owner. What the client sends by itself (a notice) goes without it and stays `engine`. A text that went out as
several messages is one call: only its first message reaches the responder, with `splitInto` (how many there are; the
rest is in the history). A repeat under the same `clientId` sends nothing and calls nobody, and
the first message stays what it was, with or without the flag on the repeat. In a Zalo Bot's conversation it changes nothing.

`zalo_group` `upgrade_community` (a group becomes a community, which cannot be undone) and `verify_message` (Zalo sends the
account's owner the message to verify the account with) ask for the same flag and the same credential. Without them they are
refused (`ONLY_THE_OWNER`), with `confirm` or without and in every confirm mode: no agent and no app does either. The CLI has
both, with `--yes`. One upgrade of a group runs at a time: another is refused (`UPGRADE_UNDER_WAY`) while it does, and for
five minutes after one whose answer never came; for two minutes after a success the answer is `ALREADY_COMMUNITY`. Each
process knows only its own upgrades: a CLI command that runs beside the server does not see the server's, nor the server
the CLI's, so do not ask for one in both. `community_check` and `verify_status` tell about the owner's account, so
an agent that answers somebody else's message does not get them.

**`routing.myDocuments`** (account) `{handler: "companion" | "routes" | "agent:<slug>", words: [...]}`: where the
owner's own messages in My Documents go. My Documents is also his folder of notes and files, so with this key only a
tagged message goes to an agent: with an agent handler, the call forms that work elsewhere for that agent:
`@` in call position and `#` anywhere outside quotes, of its slug, its name (several words too: `@Shop AI …`,
`#Shop AI`, `#ShopAI`), its `callNames` or one of `words`, and its name or a call name plain as the whole message or
followed by `,` or `:`; case and Vietnamese accents are ignored (`@tro ly` calls "Trợ lý"). The agent's
`routing.callForms` apply here too (3.14.0): with `#` only, no `@` form calls in My Documents, and with `@` only, no `#`
form does; the plain name always calls. With `routes`, a route's
trigger or `@<agent>`. Anything else, a reply included, goes to `nobody` (`route.by: "myDocuments"`, observed only).
`zalo_inbox` `route_test` and the console's test take the same path for the account's own thread or `me`. Unset: My Documents is routed
like any chat. A Zalo Bot's `owners` (`bots.<name>.owners`) make its owner's messages the owner's for `senders: owner`.

**`routing.callNames`** (account, 3.9.2) `{"<companion slug>": ["@AI", "Shop AI", ...]}`, at most 50 entries of 20
names: the Companion's handle and call words, as the console shows them. Each calls it: `@Name` or `#Name` among the
first three words, `#Name` at the end, or the plain name as the whole message or followed by "," or ":" ("AI, …",
"Shop AI: …"), a name of several words too ("@Shop AI hello"); case and Vietnamese accents are ignored and its words
may be run together (4.1.0: `@BeNa`, `@Bé Na` and `#bena` all call "Bé Na"; a route's trigger words are still
compared as written); never in quotes. A plain name that only starts a
sentence ("AI là gì…") is the sender's own words. From anyone (4.0.0), by the call rules above (in a group, after a
mention of the account unless the account sent it). A name at the start is taken out of the text like a trigger's
`strip`. **Since 4.0.0 names listed for any other agent call nobody**: a routed agent is called by its routes'
triggers only (they stay valid in My Documents with an `agent:<slug>` handler).

**`routing.peers`** (account, 3.9.2) `{rank, accounts: [{phone, rank, names}]}`, at most 20 accounts of 60 names: the
owner's other accounts of the service, each by its phone number (looked up through this account, like `ownerPhones`),
with the names that call its responders and its place in an order (his main account first). When a call in a group
would be taken by several of them (both answer `@AI`), exactly one answers: the account the message was sent from,
when it has a responder the call names; else the account the message @mentions; else the first in the order among
the ones in the group (its members, read from Zalo at most every 10 minutes, or seen writing there). The others route
it to `nobody` (`route.by: "peer"`); with routing off the message carries `elsewhere: true` and no `calls`.

**`routing.callForms`** (account, 3.13.0) `{<companion short name>: ["@", "#"]}`: the forms the Companion's
`routing.callNames` call in, as a route trigger's `forms`: `@` (at the start of a message or within its first
few words), `#` (anywhere outside quotes), or both. Left out, a responder takes both. The plain name ("AI, …") always
calls. A sign the responder does not take, in call position, names nobody here, so in a group it is addressed elsewhere.

**`routing.mentionCalls`** (account, 3.13.0) `{self, all}`, each `true` or `false`: whether a real Zalo mention of the
account in a group by someone else (a mention span with its own user id, not a typed "@Name") calls its Companion as
its name would (`self`, default `false` since 4.0.0: "Leave it to me"; `true`: "Let my assistant answer"), and
whether another person's @All does (`all`, default `true` since 4.0.0: the Companion reads the chat and may say
nothing); `route.by` and `call.by` say `mention`. The owner's own @All, from this account or another of his, never
calls. A mention of the account still opens a typed call after it (`@Account #dev`) whatever `self` says. A
reply quoting a message one of the account's agents sent goes to that agent (`by: "reply"`) even when it also mentions
the account (3.17.0): an explicit call in it still wins, and only a mention that quotes no agent's message calls the
Companion. A
mention of the sender's own id never counts. **Each account answers only what is addressed to it in a group** (3.13.0):
after its own calls, a mention of it and a reply to one of its responders, a group message addressed elsewhere (a
leading mention of another user, an `@word` or a `#word` in call position naming none of its responders, a name of one
of the owner's other accounts in `routing.peers`, `@` or `#` anywhere; and, from 3.14.0, a name another user's
assistant goes by in that group, in call position and plain too, "Bot B, …") goes to `nobody` (`route.by: "elsewhere"`),
never to a route without a
trigger or the default; any other group message from the owner (any of his accounts or ids) goes to `nobody`
(`route.by: "own"`). A hashtag later in a customer's message (`#order`, `#sale`) is his own words: it still takes the
table and the default. A message that names the responder a route or the default gives it to is marked `by: "trigger"`.
With routing off the Companion gets a group message only when it is addressed to it or to nobody in particular (its
`call.by`: `trigger`, `mention`, `reply` or `companion`); any other carries `elsewhere: true` and no `calls`. Another
user's assistant is known in a group once it has written there and its message is known as an AI's (its send reported
through the service, or one of the owner's accounts): by the name its mark gives (`🤖 <name>:`) and the Zalo name of the
account it wrote from. They are kept in memory for 30 days from its last message there, per group; after a restart the
daemon learns them again the next time that assistant writes. A name of this account's own responders that no other
owner's assistant there goes by wins over theirs. **A name both go by** (4.0.0; both Companions are "AI"): a typed
`@AI …`, `#AI` or `AI, …` calls none of this account's responders, the owner's own typed call included: the message
goes on as one that names no one (the table and the default, `route.by` and `call.by` as for an uncalled message) and
carries `route.ambiguous: {name}` (routing on) and `ambiguous: {name}` on each responder's `call` (routing on or off);
its routing event carries `ambiguous: true` (ids only). A real mention of the account, a reply quoting one of its
agents' messages and a route's own trigger still call. A name learned from one of the owner's own accounts never makes
a call ambiguous (`routing.peers` picks the one that answers).

```json
"routing": {
  "enabled": true,
  "owners": ["<the owner's other Zalo user id>", "bot:<bot name>:<his id on that bot>"],
  "routes": [
    {"id": "dev", "target": "dev", "match": {"trigger": {"word": "@dev"}}},
    {"id": "tickets", "target": "staff:lan", "match": {"trigger": {"word": "#ticket", "who": "anyone"}}},
    {"id": "dms", "target": "ai", "match": {"threadType": "dm"}, "fallback": ["dev", "human"]}
  ],
  "default": {"target": "human"},
  "staff": [{"id": "lan", "name": "Lan", "channels": ["zalo"], "zaloUserId": "<her Zalo user id>"}],
  "access": {"groups": [{"id": "me", "who": "owner", "level": "full"}], "default": "read"}
}
```

- **Who a route takes (3.9.0).** A trigger's **`who`**: `owner` (default), `anyone`, `people` (with `users` and/or
  `phones`, looked up through the account like `ownerPhones`) or `labels` (with `labels`: the Zalo label on the sender's
  own DM, wherever he writes); the owner may always use a trigger (an agent's own `@slug`/`#slug` calls nobody since
  4.0.0). **`match.senders`**: a list (`owner`, `anyone`, user ids) or `{users, phones}`.
  **`match.labels`** (the conversation's Zalo labels, at most 50): each `{id, text}` or the text alone. A label is
  matched **by id first**, so renaming it in Zalo keeps the route; by its text (any case) when the route names no id,
  or its id is no longer one of the account's labels; a label whose id the account still has never matches another
  label of the same text. Example:
  `{"id": "partners", "target": "dev", "match": {"labels": [{"id": "5", "text": "Partner"}], "trigger": {"word": "#dev", "who": "labels", "labels": [{"id": "3", "text": "VIP"}]}}}`.
  The console's test box (`route-test`) takes `labels` (the conversation's) and `senderLabels` (the sender's DM's).
- **A trigger calls only in call position (3.9.0)**, the same rule for `@word` and `#tag`. First the mentions the
  message starts with are skipped (Zalo's mention data: a quote-reply in a group starts with the quoted person's
  @Name; several may lead), and the account's own tag wherever it is. Then the call is **the first `@word` or `#tag`
  among the first 3 words** (`CALL_WINDOW_WORDS`), with the triggers right after it (`@dev #dev`), plus **a run of
  `#tag`s at the very end** (only tags, spaces and punctuation after them). So `#dev hello`, `Hi #dev, can you…`,
  `Chào anh @dev …`, `hello #dev`, `… thanks #dev #urgent` call; a trigger further into a sentence (`when a customer
  asks, reply with #dev`) talks about the route and never calls; nor does one in quotes or backticks, or in the
  replied-to message. When the call-position triggers name **two or more different responders** (`#dev #helper
  please`), the message calls none of them: it goes to the routes table and the default (trace `several responders
  named: not a call`); two triggers of the same responder are one call. A trigger that is the first word is taken out
  of `text` (`strip`); one further on stays. The console's test box (`route-test`) takes `mentions` (`{pos, len}`
  spans) to skip the leading ones the same way.
- **`#word` anywhere (3.10.1).** When nothing in call position names a responder, a `#word` anywhere in the message
  (outside quotes and backticks) calls: a route's word in its `#` form, the Companion's call name (`#AI`, `#Shop AI`,
  `#ShopAI`); in a group only after a mention of the account, as any typed call (4.0.0). Two or more different responders named that way call none of them (trace `#words
  anywhere name several responders: not a call`). `@word` still calls only in call position. A route's trigger takes
  a list of words (`words`, at most 10, besides `word`), each in the route's forms.
- **A message routed elsewhere** (I8): every routed message carries `route.to` (the responder chosen) and `route.by`
  (`trigger`, `reply`, `rule`, `bot`, `default`, `fallback`, ...); a message routed to another agent carries no
  Companion entry in `calls` and is not in its own view. A Companion rule that would wake on such a message reads `route.to`
  and stays quiet unless it names the Companion (or `route.by` is `default`, the default route's responder).
- Each agent reads its own messages: `zalo_get_messages` and `zalo_wait_for_message` take `view: "mine"` (default with
  routing on: the messages routed to it, observed ones marked `role: "observe"`) or `"all"` (adds every other message
  the rules let it read, each marked `forMe`). A connection bound to no agent (the owner's own key, the account's CLI
  or stdio) sees every message, routed or not (4.0.0).
- **Staff** targets: `staff:<id>` with `channels` `console` (answered in a console) and/or `zalo` (the message is
  forwarded to the staff member's own Zalo; his reply to it is relayed to the customer from this account with his mark).
- **`@agents`** typed by the owner in any chat is answered in his My Documents with the agents, how each is called
  (its routes' trigger words, the Companion's call names, each with its forms once: `build · @ or #`) and their
  presence.
- `zalo_inbox` has `route_test`, `origin` and, from 3.17.0, `handoff`: the account's Companion hands one incoming
  message (`threadId`, `msgId`) to another agent (`to`, optional `reason`), which gets it in its queue as if routed to
  it (`route.by: "handoff"`, `route.handoff: {from, reason}`, `call.by: "handoff"`; a reply quoting it goes to that
  agent), nothing posted in the chat, once per message; an offline client keeps it queued with the absence notice (`calls`, answering `[]`, and `done`, answering `{closed: [], open: []}`,
  are still accepted for one release). `resend` (the Companion's own connection, or one bound to no agent) puts back the
  messages that were dead-lettered only because the webhook's receiver was away longer than `webhookMaxAge`: they are
  delivered again behind the live ones, flagged `recovered: true`, and the answer counts them (`resent`). The admin API answers the same test at
  `POST /access/<ownId>/route-test` (with unsaved routes, for a console's test box; `message` takes `threadId`,
  `threadType`, `senderId`, `fromOwner`, `fromDevice`, `text`, `kind`, `channel`, `myDocuments`, `mentionsMe`,
  `bareText`, `labels`).
- **A console's view of the running router** (`POST /access/<ownId>/routing`, `{action, ...}`, answered by the account's
  daemon; 409 `DAEMON_NOT_RUNNING` when none runs): `events` (routing decisions, hand-offs and refused tool calls, ids
  only, never a message's text; kept sealed in `routing-events.json` in the account folder for `routing.logDays` days,
  default 7, at least one, the newest 5,000 at most, across restarts), `calls` (answers `{calls: []}`: nothing is open
  any more; kept for older consoles), `pass` (a companion rule's
  hand-off: one message and the one it quotes, to an agent, a staff member or `human`; works with routing off too;
  delivery only, it never lifts a level, `read` stays `read`; its reply has `callId: null`, `forMsgId`, `level`), and
  the staff inbox for a staff member who answers in a console: `inbox`, `thread` (the conversation's cached messages),
  `send` (sent from this account with the staff member's mark). A staff member reaches only conversations sent to him
  (`NOT_ROUTED`: "This conversation was not sent to you."). The fleet controller publishes each new event on `GET /zalo/admin/events` as a `routing` event (not on
  the admin webhook).

**Levels (`routing.access`, account; 3.9.0, 3.11.0).** What any agent may read and do in a conversation is the owner's
Behaviour rules for the people there, the same for the Companion and every routed agent. Who answers a message (a
trigger, the Companion's call name, a reply to its message, a route of the table, the default route, a Zalo Bot's handler, a
companion rule's hand-off, an observer, an absence notice) is delivery and never gives or takes access: nothing is
assigned, claimed, owned or bound, and nothing stays open. Every message an agent gets carries its **sender's rule**
(the sender's level, below), and a tool call that names the message it answers (**`forMsgId`**) is decided by it:
**in the message's conversation** the sender's level (the owner's message: the owner's level); **elsewhere, and
account-wide**, only what his rule allows outside: the owner the owner's level, a `full` sender `full`, anyone else
nothing (`OUTSIDE_SENDER_RULE`). This holds on the owner's own key too. **A tool call naming no message**
(owner, 2026-12-10): **every signed-in connection acts as the owner**, at the owner's level, anywhere, My Documents
included: the owner's own key, his CLI and stdio, any agent's API key, any OAuth sign-in the owner approved (on the
account's address `/mcp` or an agent's `/mcp/a/<slug>`), the Companion's key (with or without the header, below) and
every routed agent's. None of them connects without the owner's approval, so a call naming no message is the owner at
work; an agent answering someone else's message names it (`forMsgId`) and is held to that sender's rule. The one
exception is an agent bound to the `open` credential (a server that asks for no token: anyone who reaches it is that
agent): it never gets the owner's rights and, naming no message, may only look things up: account-wide reads (names,
profiles, lookups), and lists of conversations showing only those the rule for the people there lets it read (a DM: the
peer's group; a group: the group's rule; My Documents: none), without message text. Reading, searching or sending in
any conversation, My Documents included, and any change to the account are then refused with **`FOR_MSG_REQUIRED`**
(name the message you answer). A connection bound to no agent on such a server is the server's own caller and acts as
the owner. A send to My Documents answering a message, or on an owner connection, is always allowed (that is telling
the owner).

The levels are the account's Behaviour groups, in order, the first that matches the caller wins:

```json
"access": {
  "groups": [
    {"id": "me", "who": "owner", "level": "full"},
    {"id": "vip", "who": "people", "users": ["<user id>"], "phones": ["0901234567"], "level": "reply", "voice": "assistant"},
    {"id": "whole", "who": "labels", "labels": [{"id": "3", "text": "Wholesale"}], "level": "reply", "voice": "me"},
    {"id": "team", "who": "everyone", "where": {"kind": "threads", "threads": ["<group id>"]}, "level": "full"},
    {"id": "dms", "who": "everyone", "where": {"kind": "dm"}, "level": "reply"},
    {"id": "all", "who": "everyone", "level": "read"}
  ],
  "default": "read"
}
```

- Each group asks **who** wrote the message and **where** (3.9.0). **`who`**: `owner` (the owner list below; the owner
  always gets the level of the first owner group whose `where` takes the conversation, wherever it sits, `full` without
  one), `people` (`users`, and `phones` looked up through the account like `ownerPhones`), `labels` (`labels`, each
  `{id, text}` or the text: the Zalo label on the sender's own DM, wherever he writes; matched by id first, as routes
  match labels), `everyone`. **`where`** (default `{"kind": "any"}`): `any`, `dm` (every DM), `group` (every group),
  `threads` (`threads`: the conversations listed, DMs or groups alike) or `labels` (`labels`: conversations carrying one
  of them). **`who: "groups"`** with `groups` (conversation ids) is still read as `who: "everyone"` with
  `where: {"kind": "threads"}`; it is **deprecated** and takes no `where`. **`level`**: `none`, `read`, `reply` or `full`. **`default`**: the level of a caller no group
  matches (`read` when unset). **`voice`** (optional, 4.0.0): `assistant` or `me`, how every responder speaks to this
  group's senders (marked or not), over each agent's own `voice`; the owner's group takes none (the owner always gets
  `assistant`). At most 100 groups; `id` is 1 to 64 letters, digits, `_` or `-`. **Without the block
  the owner is `full` and every other caller `reply`** (answered in his own conversation, nothing beyond it). A block that does not check fails closed (no
  groups, `default: read`) and is said in the log.
- **The caller** of a message: a DM's other person, a group message's sender (else the group); the owner for the
  account's own messages and anyone on the owner list.
- **The owner list** (one list for routing, levels, guidelines and bots): the account itself, `routing.owners` (other
  Zalo user ids of the owner, and `bot:<bot name>:<id>` for his id on one of the account's Zalo Bots; at most 200), the
  ids found for `routing.ownerPhones`, and a bot's own `bots.<bot>.owners`.
- **An AI on the owner's other account is not the owner.** A message from one of his other accounts (an id of
  `routing.owners` or found for `routing.ownerPhones`, never this account itself) whose text starts with an AI mark is
  an AI's: `🤖` (every default agent mark `🤖 <name>:` and the Companion's own), one of **`routing.aiMarks`** (account;
  at most 200 marks of 1 to 40 characters: the marks of the agents on his other accounts, which SAGENT fills in) or a
  mark of this account's own agents. It calls nobody (`route.by: "ai"`), never has the owner's rule, with routing on or off, and a
  reply quoting it is no call either, so two accounts of one owner in one conversation never answer each other. What
  he types himself carries no mark and stays his. Another account's sends are known exactly only to its own engine:
  `zalo_inbox` `origin` answers, for message ids, whether this engine sent them (an agent, a notice, a staff relay),
  for a program serving several accounts (the Companion) to ask.
- **An AI is never a person, on any account of the fleet.** Every AI send of an account (an agent's or the Companion's
  through the tools, an absence auto-reply; never a staff member's relayed words) is a routing event **`aiSent`** (its
  message ids, nothing else). The fleet controller tells it at once to every other daemon of its host (`/routing`
  `aiSent` on the daemon channel) and takes the ones from other hosts on **`POST /zalo/admin/ai-sent`** `{msgIds}`
  (admin credential), which a control plane (SAGENT) relays. Message ids are the same for every member, so a daemon
  knows exactly which incoming messages an AI sent through another account, marked or not, whoever owns it: such a
  message carries **`ai`** (`{by: "owner"}` from one of the owner's accounts: nobody's call, `route.by: "ai"`;
  `{by: "service"}` from anyone else's: never the owner, the sender's own rule applies). **No AI-to-AI chain:** an AI
  here answers another account's AI once; the next AI message in that conversation calls nobody (`ai.loop`,
  `route.by: "aiLoop"`) until a person writes there. A message that may be an AI's (from an account seen sending one
  before, or starting with an AI mark) waits up to 8 seconds for the report of its send; a report that comes after a
  message was decided still counts, and takes back the owner's rights its sender's rule gave (a `forMsgId` naming it no
  longer acts as the owner).
- **A reply is a call** when it quotes a responder's message, or a message that called it (a trigger, a reply to it,
  a tagged My Documents message). A message a route of the table, a Zalo Bot's handler or the default route gave it
  called nobody: a reply quoting it is routed like any message. **The owner's own reply** (from the account itself or
  his other ids) calls an agent only by quoting a message that agent sent (3.17.0): the owner and his agents share the
  account, so his quote of his own message, or of a person's message that called the Companion (a mention of him, a
  `#tag`), is him answering people, never a call. An agent's send is matched by its `msgId`, or by its `cliMsgId` when
  the quote names no `msgId`. Other people's replies call as above.
- **What a tool call needs**: reading `read`; sending, forwarding, reacting, recalling, typing and marking read
  `reply`; anything that changes the account or a conversation `full`. A conversation's board goes action by action
  (`BOARD_ACTION_NEEDS`, src/mcp/routed-threads.js): `zalo_reminder` `list`, `info`, `responses`, `zalo_note` `list`
  and `zalo_poll` `info` read; `zalo_reminder` `create` (in a DM or a group), `zalo_note` `create` and `zalo_poll`
  `create`, `vote`, `unvote`, `add_options`, `share` are `reply`, as is `zalo_reminder` `answer`; `zalo_reminder`
  `edit`, `remove`, `zalo_note` `edit`, `remove`, `pin_item`, `unpin_item`, `pin_message`, `unpin_message`, `pin_top`, `star`, `unstar` and
  `zalo_poll` `lock` are `full` (`remove` and `lock` are also asked about
  first). Every tool and list uses the one decision: a
  conversation the call names is checked there (a message, a poll or a reminder named without it, in the one the cache
  knows; one the cache does not know is refused unless the caller has the owner's rights, `OUTSIDE_SENDER_RULE`,
  `FOR_MSG_REQUIRED` or `CALLER_LEVEL`); a call naming none acts account-wide
  (a profile, a friend action, a lookup); the lists and searches (`zalo_list_conversations`, `zalo_list_threads`,
  `zalo_search_threads`, `zalo_search_messages`, the `zalo_conversation` lists) are filtered to what the caller may read
  (`zalo_search_messages`, whose hits carry text, needs `forMsgId` on a connection that is not the owner's: an agent
  on a server that asks for no token),
  the Zalo Bot conversations (`zb:`) included.
- **Refusals** (nothing reaches Zalo): `CALLER_LEVEL` (the level does not allow it), `OUTSIDE_SENDER_RULE` (outside
  the conversation of the message named, its sender's rule does not reach), `UNKNOWN_MESSAGE` (the `forMsgId` named is
  not known here), `FOR_MSG_REQUIRED` (a connection that is not the owner's, an agent on a server that asks for
  no token, named no message and asked for a conversation's content, a send or a change), `CONVERSATION_HELD` (a person
  has the conversation, below). Each is a `refusedSend` routing event with its `code`. `NO_WORK_POWER` (an agent whose `powers.work` is off, above) is a `power` event instead. `CALL_CLOSED` and `OUTSIDE_CALL` are never
  sent any more. Two answers have nothing to do with these rules and are the same for every caller: `BAD_ID` (an argument
  is not written as one id, or not in the shape its call documents; it is named) and `WRONG_CONVERSATION` (the `threadId` or `groupId` given is not the
  conversation of the message, reminder, poll or note named beside it).
- **A conversation a person has: `routing.held`** (4.10.0; the account's own policy; at most 2000) lists
  `{"threadId": "<id>", "since": "<ISO time>", "until": "<ISO time>"}`. While one is held, every call of an AI connection
  that needs `reply` or `full` there is refused with `CONVERSATION_HELD`, naming a message or not, in Zalo Bot
  conversations (`zb:`) too, and the absence auto-reply is not sent. Still allowed: reading, `zalo_sync`, the
  credentials of `unmarkedCredentials` (people), a staff member's relayed answer, and a call naming a message by which
  the owner himself called a responder (a trigger, a mention, a reply to it, or any message in My Documents).
  Messages are routed and delivered as always. `until` is compared with this machine's clock at each call; without it the
  hold lasts until the list no longer names the conversation. The check is made when a call starts and again
  before each message: an upload under way runs to its end, but what it was for is not sent, nor is the rest of a send of
  several messages.
- **On a message** an agent reads: **`call: {id: null, level, owner, group, callerId, by, forMsgId}`**, its sender's
  rule as it reached this agent: `level` the sender's level, `by` how it reached it (`trigger`, `rule`, `observe`,
  `absence`, `pass`, `companion`, ...), `forMsgId` the message's `msgId`; `id` is always null (kept one release for older
  clients). No cap by role: an observer and an absence notifier get the sender's level as it is. The webhook and the
  buffer carry every responder's as **`calls: {<slug>: {...the same}}`**. With routing off, the account's Companion
  (its agent of kind `companion`, enabled) still gets every message with its sender's rule.
- **Every tool takes an optional `forMsgId`**: the message the tool call answers, decided by its sender's rule (above),
  also on the owner's own key. The engine remembers each message's rule result in memory only, else works it out from
  the cache (after a restart only the account's own message that no agent sent counts as the owner's). **`callId`**
  (3.9 to 3.10) is deprecated and accepted one release: mapped to its message only when the daemon read a 3.10 routing
  state holding that call, else ignored (never refused). `zalo_inbox` `whoami` answers `calls: []` and whom a call
  naming no message acts for (`actsFor`: `owner` on every signed-in connection, `rules` for an agent on a server
  that asks for no token or one whose `powers.work` is off).
- **The Companion's own work** (3.9.1): a request from the account's Companion (its agent of kind `companion`) on its
  own key with the header **`X-Zalo-Call: none`** is its runtime's system work (the account's and the owner's names,
  the owner's My Documents, the conversation list for briefs, notices to the owner, the owner's jobs) and acts as the
  owner. Since 3.11 the Companion's key acts as the owner without the header too (every signed-in connection does,
  naming no message), so the header changes nothing for the owner's rights; it is kept and harmless. The header is
  honored only from the Companion's own connection; any other request with it is an ordinary one, and a request naming
  `forMsgId` is decided by that message's sender's rule either way.
- **Kept across a restart**: the routing state (`routing-state.json`, version 3) holds what was routed to whom and the
  staff inboxes, nothing about access. A version 2 state (3.9 to 3.10) is read and its open calls dropped. A 3.8 state
  (version 1) is read: what was routed to whom and the staff inboxes are kept; the permanent conversation grants,
  claims, pauses and focus are dropped. A leftover `owner-proofs.json` is removed.
- The routing events `callOpened` and `callClosed` are no longer emitted.

**The owner's guidelines for the agents (`routing.guidelines`, account).** The guidelines the owner writes for his
assistant can reach the other agents bound to the account too. The block holds `items` (at most 400: `id`, `title`,
`text` up to 65,536 characters, 1,048,576 in all, `scope`, `routed`, `except`), the account's permission groups `groups` (at most
100, in order: the first that matches a conversation is its group, as the assistant matches its senders) and
`instructionsMax` (default **4000** characters, 500 to 16,000):

```json
"guidelines": {
  "items": [
    {"id": "tone", "title": "Tone", "text": "Short, polite sentences.", "scope": "all"},
    {"id": "dev1", "title": "Tickets", "text": "Link every ticket.", "scope": "agent:dev"},
    {"id": "vip", "title": "VIP", "text": "Answer VIPs first.", "scope": "group:g1"},
    {"id": "own", "title": "Assistant only", "text": "…", "scope": "chat:<conversation id>", "routed": false},
    {"id": "whole", "title": "Wholesale", "text": "Quote wholesale prices.",
     "scope": {"who": {"kind": "labels", "labels": [{"id": "3", "text": "Wholesale"}]}, "where": {"kind": "dm"}}}
  ],
  "groups": [
    {"id": "g0", "who": "owner"},
    {"id": "g1", "who": "people", "users": ["<user id>"], "phones": ["0901234567"]},
    {"id": "g2", "who": "everyone", "where": {"kind": "threads", "threads": ["<group id>"]}},
    {"id": "g3", "who": "everyone"}
  ]
}
```

- **Scopes**: `all` (the whole account), `agents` (every agent bound to the account), `agent:<slug>` (one agent),
  `chat:<conversation id>`, `group:<permission group id>`, and (3.9.0) an **audience** `{who, where}`: `who`
  `{kind: owner | people | labels | everyone, users?, phones?, labels?}` (or the kind alone, `"owner"`; default
  everyone) and `where` as on the Behaviour groups (default any). **`except`** (4.10.0; conversation ids, at most 200, not on a `chat:`
  guideline) names the conversations a guideline is not used in, for the owner's own requests there too. **`routed`** (default `true`): `false` keeps an `all`,
  `chat`, `group` or audience guideline for the assistant only; `agents` and `agent:` are for the agents by definition. The assistant
  itself (an agent of kind `companion`) gets none through the engine: its rules come with its own settings.
- **Permission groups**: the same shape as the `routing.access` groups without a `level`: `who` `owner` (the owner:
  `routing.owners`, the ids found for `routing.ownerPhones`, the account itself), `people` (`users`, and `phones` looked
  up through the account like `ownerPhones`), `labels`, `everyone` (the older `groups` still read, deprecated), and
  `where`. A conversation's sender decides it (a DM: the other person; a group message: its sender, else the group
  itself).
- **Order (I3)**: narrowest first, the list's order within a level: a conversation's (`chat:`, an audience whose
  `where` is `threads`), a person's or a label's (an audience whose `who` is `owner`, `people` or `labels`, or whose
  `where` is `labels`), a permission group's (`group:`), the agent's own (`agent:`), then every agent's and the whole
  account's (`agents`, `all`, an audience of everyone in every conversation, every DM or every group). The assistant
  follows the same order (a triggered guideline and a task's come first there); the golden cases both check are
  `docs/guideline-order.fixtures.json`. When two conflict, the narrower one (listed first) wins. Guidelines never widen
  what the sender's Behaviour group allows.
- **The owner's own request gets every guideline** (when the sender is the owner): whatever its `who`, `where`,
  permission group or label, only another agent's (`agent:`) and the assistant's own (`routed: false`) stay out. They
  come in three tiers, each in the order above: what reaches the conversation (as for any sender, plus every guideline
  whose `where` names this conversation by id or label), then what reaches the conversation's other person (a DM's,
  in that person's permission group), then the rest; a cut so leaves the rest out first. Any other sender is matched
  as before. `zalo_inbox` `guidelines` gives the owner's list when its `senderId` is the owner's.
- **On connect** an agent's MCP instructions carry a `YOUR GUIDELINES` section with the account-wide and its own
  guidelines (never a conversation's), narrowest first, cut at `instructionsMax` (whole guidelines, so the broadest are
  left out first); the titles that did not fit are named. The section says that guidelines never widen what the
  sender's permission allows, and that when two conflict the narrower one, listed first, wins.
- **`zalo_inbox` `guidelines`** (`threadId`, `threadType`, `senderId` optional) returns those in force for the caller,
  narrowest first (the order above), with the conversation's `group` and a `rev` (12 hex characters that
  change when one of them is added, removed or edited). A conversation the caller may not read is refused with the access decision's code (`CALLER_LEVEL`,
  `OUTSIDE_SENDER_RULE`, `UNKNOWN_MESSAGE`, `FOR_MSG_REQUIRED`); an unbound connection gets none.
- **Every routed message** an agent reads (`zalo_get_messages`, `zalo_wait_for_message`) carries
  `route.guidelines: [ids]` and `route.guidelinesRev` for that agent, never the text: the agent reads them again when the
  rev changes.
- A block that does not check is ignored as a whole and said once in the log; no agent gets half a list.

**The Chat history brief.** Any agent bound to the account, the Companion aside, whose rules let it read a
conversation may read the assistant's brief of it (its memory of it) with **`zalo_inbox` `brief`** (`threadId`;
`forMsgId` when it answers a message, needed only by an agent on a server that asks for no token); there is no switch per agent (`routing.briefAgents` is still accepted and ignored). Refusals:
`NOT_BOUND`, `NOT_FOR_ASSISTANT` (the Companion has its briefs itself), the access decision's codes (`CALLER_LEVEL`,
`OUTSIDE_SENDER_RULE`, `UNKNOWN_MESSAGE`, `FOR_MSG_REQUIRED`: the rules do not let the agent read that conversation). The engine never reads the assistant's files: it emits a `briefRequest`
routing event (`requestId`, `threadId`, `agent`; ids only) and waits up to 20 s for the answer, which comes through
`POST /access/<ownId>/routing` `{action: "brief", requestId, threadId, text, rev}` or `{…, code}` (`NO_BRIEF`,
`COMPANION_DID_NOT_ANSWER`, `TOO_LARGE`, `COMPANION_ERROR`); a brief is at most 48 KB (UTF-8). The reply is
`{brief: {text, rev, at}}`, `{brief: null, code}`, or `{status: "pending", requestId, retryAfterSec}` when no answer came
in time (ask again; a request stays open 10 minutes). An answer is kept in memory only, 5 minutes, never on disk.

**The assistant's features for the agents (`routing.assistant`, account).** `{url}`: an http(s) address (no login in it)
where the agents' calls of the account's assistant features go. With it, every MCP connection but the assistant's own
(a bound agent, or a connection bound to none: routing off, an account-level key or app) can use **`zalo_inbox`
`assistant`**: without `tool` it lists the tools it may use (`{tools: [{name, description, inputSchema}]}`), with `tool`
and `args` it calls one (`{result}`, an error result marked as one). Each request carries **`actingFor`**, the engine's
own access decision (above), never something the caller sent: `{owner, callId: null, forMsgId, level, group,
callerId, threadId}`. Naming a message (`forMsgId`): that sender's rule (`owner` true for the owner's own message).
Naming none: the owner (`owner` true, `forMsgId` null) on every signed-in connection; an agent on a server that asks
for no token only naming no conversation (`owner` false, `level` read), with a `threadId` it is refused
`FOR_MSG_REQUIRED`. `callId` is always null (kept one release). The receiver gives
exactly those rights. The owner's proofs of 3.8
are gone (`ownerRequest`, the `verify` op, `msgId`, `zalo_inbox` `owner_access`, `owner-proofs.json`), and so is the
console's owner mark on an OAuth grant: `PUT /access/<ownId>/oauth/grants/<grantId>/owner` answers 200 `{grantId,
owner: false, retired: true}` and keeps nothing. Each request is a JSON POST signed like the webhook (`Authorization:
Bearer <secret>`, `X-Zalo-Signature: sha256=<HMAC-SHA256 of the body>`, the account's webhook secret): `{op: "list",
accountId, agent, sub?, threadId?, actingFor}` or `{op: "call", accountId, agent, sub?, threadId?, actingFor, tool,
args}` (`agent` is null for a connection bound to none, with `connection: {credential, name}`); a refusal is `{code,
message}` and reaches the agent as `<code>: <message>`. A list waits 20 s, a call 90 s (`ASSISTANT_UNREACHABLE`
otherwise; a call may then have been done). Refusals by the engine: `NOT_FOR_ASSISTANT` (the assistant's own
connection), `ASSISTANT_OFF` (no key), and the access decision's (`CALLER_LEVEL`, `OUTSIDE_SENDER_RULE`, `FOR_MSG_REQUIRED`,
`UNKNOWN_MESSAGE`).
Default: none (not offered). Bound agents are told about it in their MCP instructions.

### Private content in the logs (`logging.supportContent`)

A daemon's log (`daemon.log`, or the journal of a foreground `mcp start`, `listen` or `fleet serve`) is read by whoever
runs the server, so it holds no private content: no message text or preview, no name of a sender, contact, group or
conversation, no phone number or email, no file name of a user's file, no model output and no profile field. A line says
ids (thread, message, account, user), kinds, counts, sizes, durations and codes. Where a line would carry such content
(the per-event line of `listen`, the query string of an HTTP request line, a text field of a sync stage's parameters or
result), it shows `‹private N chars›` instead.

**Support access (`logging.supportContent`, account).** For a support case the account's owner can let its log show that
content for a limited time:

```json
{ "logging": { "supportContent": { "until": "2026-12-31T18:00:00Z", "grant": "0a1b2c3d4e5f60718293a4b5c6d7e8f9" } } }
```

- `until`: an ISO-8601 time in UTC (`Z`), at most 31 days ahead when it is set. `grant`: the id of the grant (32 hex
  characters) that names who allowed it, for the audit trail. Any other field is refused; `null` (or no key) is off.
- Only the account's own policy takes it (not a user's or a tenant's), through the usual writers (`policy set`, the
  admin API, a file drop); a running daemon applies it at once.
- While `until` is ahead, that account's daemon writes the content, and every line that shows any starts with
  `[support-content]` (in `ZALO_LOG_FORMAT=json` the `msg` starts with it and the object carries `"supportContent": true`).
  When `until` passes, redaction resumes by the clock alone: no change, push or restart is needed.
- The incoming-message lines (one per message and recall the daemon hands to its agents or reports, with the
  sender's name and the text) are `debug` lines, so the default level (`info`) leaves them out. While that account's
  grant is in force they are written at `info`, so the grant shows the messages without a change of log level; when it
  ends they are `debug` again. Other accounts' lines keep their level. A Zalo Bot's `stored; handed to` line (always
  `info`) carries the sender's name and the text only while the grant is in force.
- The log says when it turns on and off, without content:
  `[logging] support content on for this account until <until> (grant <first 8 hex>)` and
  `[logging] support content off for this account`.
- Another account's grant never shows this account's content. A process that serves many accounts (the fleet
  controller) shows a line's content only when the line names an account whose grant it knows to be in force; otherwise
  it redacts.

### The brand on the browser pages (`pages.brand`)

The one-time secure pages (an app's consent, an approval, the hidden-chat PIN) show a header with the product's mark
and name, and the name after the page title. Unset, that is **zalo-agent-cli** and its speech-bubble mark, and the
title is the page's own. A deployment that serves the engine under its own product sets `pages.brand` in the runtime
policy (tenant < user < account, live: the next page shows it):

```json
{ "pages": { "brand": { "name": "Example Desk", "mark": "<svg viewBox=\"0 0 32 32\">...</svg>", "color": "#0068ff", "colorDark": "#4d94ff" } } }
```

| Field | Value |
|---|---|
| `name` | required: plain text, 1-40 characters, shown in the header and after the title (" · Example Desk") |
| `mark` | optional: an SVG document (`<svg ...>...</svg>`, at most 16 KB) or a `data:image/(svg+xml\|png\|webp\|jpeg\|gif)` URI (at most 48 KB). Stored as a `data:` URI and always shown as an image, so nothing in it runs or loads; the page's CSP then allows `img-src data:`. Unset: the default mark |
| `color`, `colorDark` | optional: `#rgb` or `#rrggbb`, the brand color of the header, buttons and links in the light and the dark theme (`color` alone serves both). Unset: the default blue |

`zalo-agent policy set pages.brand '{"name":"Example Desk"}'` sets it; `policy unset pages.brand` goes back to the
default. A value that is not one of these is refused with the field it names. The QR login page keeps the default.

### Renewing the saved login (`session.renew`)

A QR login lasts about 90 days and Zalo never renews it: only a new QR scan by the account's phone does. An
`mcp start --http` server with a public address (`publicUrl`, `--public-url`, `ZALO_MCP_PUBLIC_URL[_<ownId>]`) does
the asking itself. Within `daysBefore` days of the end it opens a **renewal link**, a one-time QR login page at
`<publicUrl>/zalo/qr/<token>` on its own HTTP port, and puts it in its `session_expiring` events as `renewUrl` (with
`renewExpiresAt`). A link lives `linkTtl`; when it runs out a new one is opened and one more `session_expiring` goes
out with it, every day by default, until the login is renewed. The 14-day threshold event still goes out without a link.

| Key (`session.renew.*`) | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` (or `ZALO_SESSION_RENEW[_<ownId>]=off`): no link is opened; the events stay as they were |
| `daysBefore` | `7` | open a link this many days before the end (1-14; `ZALO_SESSION_RENEW_DAYS[_<ownId>]`), and after it has ended |
| `linkTtl` | `"24h"` | how long one link lives (10m-7d) |

Layers: `mcp-config.json` `session.renew` < `accounts.<ownId>.session.renew` < the environment < the runtime policy
(`session.renew.*`, applied at once). `zalo-agent session renew [--account <id>] [--fresh]` opens a link by hand.
Without a public address no link can reach a phone: the events carry `renewHint` instead. `listen` serves no page,
so it opens no link.

The page asks Zalo for a fresh code when it is opened, shows which account it renews (its name and id), and needs
nothing but the scan and the confirmation on that account's phone. The login keeps the account's saved device id, so
Zalo's offline queue carries on. A scan by **another account** is refused before its session is opened, and the page
says so. On success the server saves the new login sealed under the account's keyring, switches to it **in place** (no
restart; a `signed_out` or `yielded` daemon comes back, a parked one keeps it for its next wake) and sends
`session_renewed` `{event, accountId, expiresAt, daysLeft, deviceKept, at}`; the link is then used up. The token is
128 random bits held in memory only (a restart opens a new link and the old one is dead) and never logged; the page is
`no-store`, `nosniff`, `no-referrer`, unframeable, with a nonce CSP, at most 120 requests a minute (then 429) and
12 QR logins an hour. `fleet status` shows `renewing` in LOGIN ENDS while a link is open.

---

## 2. Reference

### Environment variables

`_<ownId>` in the third column means the name also exists with the account's id appended (rule 2 above).

| Variable | `_<ownId>` | Meaning | Flag | `mcp-config.json` |
|---|:-:|---|---|---|
| `ZALO_CONFIG_DIR` |  | root: `accounts.json`, `mcp-config.json`, credentials. Default `~/.zalo-agent-cli` | `--config-dir` |  |
| `ZALO_CREDENTIALS_DIR` |  | credential files. Default `<CONFIG_DIR>/credentials` | `--credentials-dir` |  |
| `ZALO_DATA_DIR` (alias `ZALO_DB_DIR`) |  | per-account databases and runtime files. Default `<CONFIG_DIR>/accounts` | `--data-dir` |  |
| `ZALO_MEDIA_DIR` |  | downloaded media root | `--media-dir` | `media.downloadDir` (MCP server only) |
| `ZALO_OA_DIR` |  | the official APIs' credentials folder. Default `~/.zalo-agent` (no `-cli`): `oa-credentials.json` (the OA login, one record per `--oa-id`, also used by `zbs`) and `social-credentials.json` (the Social API login, one record per `--profile`), both mode `0600`. The OA file is sealed under the folder's own `keyring.json` ([official-account.md](official-account.md#credentials)) | `--oa-dir` |  |
| `ZALO_OFFICIAL_LOGINS` | yes | which stored official logins this account's `zalo_official` may use, separated by commas: `oa:<--oa-id>` (also for `zbs`), `social:<--profile>`, `bot:<--bot>`; `none` for nothing. Default: every login on your own machine; none on a host that serves users (files in `users/` or `tenants/`). The CLI is not limited |  |  |
| `ZALO_OA_APP_SECRET`, `ZALO_SOCIAL_APP_SECRET` |  | the app secret for `oa login` / `oa init`, and for `social setup` / `social login`, when `--secret` is not given (a flag shows in the process list). Without either, a terminal is asked at a prompt that does not echo | `--secret` |  |
| `ZALO_BOT_TOKEN`, `ZALO_BOT_WEBHOOK_SECRET`, `ZALO_BOT_API_BASE` |  | Zalo Bot: the token `bot login` stores (else `--token-stdin` or a prompt that does not echo; never a flag), the secret `bot webhook set` registers (else `--secret-stdin`, else a new one shown once), and another Bot API base (Default: `https://bot-api.zaloplatforms.com`; https, or http on a loopback host). See [zalo-bot.md](zalo-bot.md) | | |
| `ZALO_ACCOUNT` |  | account for one-shot commands | `--account` |  |
| `ZALO_ENV_FILE` |  | an extra `.env` to load | `--env-file` |  |
| `ZALO_MCP_HTTP_PORT` | yes | serve HTTP/HTTPS on this port instead of stdio | `--http` | `httpPort` |
| `ZALO_MCP_HOST` | yes | bind address. Default `127.0.0.1` | `--host` | `host` |
| `ZALO_MCP_AUTH_TOKEN` | yes | bearer token for `/mcp` and `/events/wait` | `--auth` (visible in `ps`; prefer the variable) |  |
| `ZALO_MCP_TLS_CERT`, `ZALO_MCP_TLS_KEY` | yes | serve HTTPS; both or neither | `--cert`, `--key` | `tls.cert`, `tls.key` |
| `ZALO_MCP_OAUTH_CLIENT_ID`, `ZALO_MCP_OAUTH_CLIENT_SECRET` | yes | the primary OAuth client (§3.4). Setting the secret turns OAuth on; it authenticates that client at `/token` only and is not a bearer token (since 3.0.1). `--auth` is never a client secret | `--client-id`, `--client-secret` | `oauth.clientId`, `oauth.clientSecret` |
| `ZALO_MCP_OAUTH_REDIRECT_URIS` | yes | the primary client's callback URLs, comma-separated (`https://claude.ai/api/mcp/auth_callback`). Matched exactly, except that an `http://127.0.0.1`, `[::1]` or `localhost` one matches any port; only `https`, or `http` on loopback | | `oauth.redirectUris` |
| `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` | yes | `true` opens `/register` (RFC 7591) and turns OAuth on: clients that register themselves (Claude Code, MCP Inspector). Default `false` | | `oauth.allowDynamicRegistration` |
| `ZALO_MCP_OAUTH_SECRETS_AS_BEARER` | yes | `true` keeps the 3.0.0 behavior where a configured client secret also works as a bearer token for `/mcp`. Default `false` | | `oauth.secretsAsBearer` |
| `ZALO_MCP_PUBLIC_URL` | yes | the one public address of the server behind a reverse proxy or TLS terminator (`https://zalo.example.com`, optionally with a base path such as `https://zalo.example.com/a/<ownId>`): the MCP endpoint, the OAuth issuer, and the links to the one-time secure page (`/zalo/secure/<token>`) and QR login page (`/zalo/qr/<token>`). Must be `https`, except `http` on `localhost`, `127.0.0.1` or `[::1]`; no query or fragment; a trailing slash is dropped. A value that breaks a rule stops the server from starting. Unset: links use the server's own address and only the OAuth metadata falls back to the request's `Host` | `--public-url` (`mcp start`, `login`, `account login`) | `publicUrl` |
| `ZALO_MCP_ISSUER_URL` | yes | deprecated name of `ZALO_MCP_PUBLIC_URL`, still read after every `publicUrl` source, with a note once per process | `--issuer-url` (deprecated) | `oauth.issuerUrl` (deprecated) |
| `ZALO_WEBHOOK_URL` | yes | POST each incoming message here | `-w`, `--webhook` | `webhook` |
| `ZALO_WEBHOOK_SECRET` | yes | sign the webhook (`Authorization: Bearer` + `X-Zalo-Signature: sha256=…`) | `--webhook-secret` (visible in `ps`) | `webhookSecret` |
| `ZALO_WEBHOOK_BATCH_SIZE` | yes | events per webhook POST, 1–100. The default, 1, sends each event alone | | `webhookBatchSize` |
| `ZALO_WEBHOOK_MAX_AGE` | yes | how long an undelivered event is retried before it is dead-lettered (`6h`, `24h`; at least `1m`). Default `24h` | | `webhookMaxAge` |
| `ZALO_WEBHOOK_OWN_MOVED` | yes | `true` tells the webhook, with an `own_moved` event (ids only), that one of the account's own messages was stored or recalled, for a chat client behind it ([fields](#leaving-a-group-groupsonleave)). Agents get nothing. Default `false` | | `webhookOwnMoved` |
| `ZALO_MCP_CONFIRM_MODE` | yes | who confirms a destructive tool action (recall, delete, leave a group, …): `agent` (default; the caller sends `confirm: true`), `human` (the server asks the user: in the call itself for a 2026-07-28 client that supports forms, over stdio or HTTP; by MCP form elicitation under stdio for an older one; otherwise on a one-time approve page whose link is in the reply, which works over HTTP too) or `off` (no question; `zalo_write` still needs `confirm`) | | `confirmMode` |
| `ZALO_MCP_HIDDEN_CHATS` | yes | what the MCP server shows of the account's hidden chats: `exclude` (default: left out of every list, search, history and event), `contentless` (left out of lists; an event in one arrives as `{event, hidden: true}` with no thread id or content) or `include` (shown like any other: hands them to the agent). Without `include` nothing is written in one either: a send, a reaction, a recall, a reminder, a label or any other change there is refused as reading it is. A poll or a reminder this machine does not know (nothing stored here says which conversation it is in) cannot be checked: a call that names only its id goes on. Hiding and showing a chat, and `zalo_sync`, work with every value | | `hiddenChats` |
| `ZALO_MCP_OWN_MY_DOCUMENTS` | yes | `true` passes the account's own messages in its own My Documents (the self-chat, `me`) to the agents: `zalo_get_messages`, `zalo_wait_for_message`, the notifier and the webhook, each marked `isSelf: true`, so the owner can talk to an assistant there. Every other message the account sends itself stays out, and the agent's own `zalo_send_message` replies are not handed back to it. Default `false`: no self-sent message reaches the agents | | `ownMyDocuments` |
| `ZALO_MCP_CLIENT_EVENTS` | yes | `true` adds what a chat client needs to the live buffer: every message the account sends itself (`isSelf: true`, `sentFrom` `device`, `engine` or `console`), and the system events `reaction` (`threadId`, `threadType`, `msgIds`, `userId`, `isSelf`, `removed`, `icon`, `count`: the message's reactions now), `read_state` (`threadId`, `threadType`, `lastReadMsgId`, `marked`) and `typing` (`threadId`, `threadType`, `userId`, `action`: `typing`, or `fsending` for a file; only the latest of each person, gone after 10 or 20 seconds), ids only, and `coverage` after a catch-up (`recovered`, `recoveredFromTs`, `recoveredToTs`: the missed messages that came back; `pending`, `pendingFromTs`, `pendingToTs`: the gaps where some may still be missing), counts and times only: read the messages themselves with `zalo_get_history`. Also what other people and the account's other devices change: `receipt`, `recall`, `message_changed`, `message_deleted`, `conversation_deleted`, `friend`, `group`, `board`, `reminder_due`, `conversation_state`, `account_state_changed`, `presence` and `resync` (fields: [Client events](#client-events)). Each is marked `forClient: true` and goes to the owner's own connection bound to no agent (`zalo_get_messages`, `zalo_wait_for_message`) and to `mcp wait --client-events`; agents, the Companion, `/events/wait` and the webhook get exactly what they got before. A hidden chat's messages follow `hiddenChats`, its events come only with `include`. Default `false` | | `clientEvents` |
| `ZALO_MCP_PREAPPROVE_VOICE_TO_TEXT` | yes | `true` lets `zalo_write` `voice-to-text` run on the call's own `confirm: true`, without asking a person even with `confirmMode: "human"`. Every other write stays guarded. No MCP tool can change it. Default `false` | | `preapproveVoiceToText` |
| `ZALO_MCP_READ_MARKS` | yes | Whether the agents and add-ons working on the account may mark its chats read on Zalo on their own: `off` (default) leaves every chat unread for the account owner on the phone and computers, `on` is for a fully automatic account. Nothing in the engine marks a chat read by itself either way: `zalo_conversation` `read` and `seen` mark only when called, and their reply says the setting (`readMarks`, `readMarksSource`). Not the local cursor: `zalo_mark_read` never marks anything on Zalo. The CLI does not read it (`conv read` and `msg seen` need `--read`) | | `readMarks` |
| `ZALO_MCP_AGENT` | no | The name of a local stdio server's caller: it is `stdio:<name>` for the `routing` block (lowercase letters, digits, `-`). Unset: `stdio` | | |
| `ZALO_MCP_SKILLS_DIR` | no | The folder of skills (each a folder with its `SKILL.md`) the MCP server serves to clients that support skills over MCP (the skills extension). Unset: the package's own `skills/` (its eight MCP skills; `zalo-cli`, for shell use, is not served). A skill whose frontmatter `metadata` says `"mcp": "false"` is left out. A missing or empty folder serves none | | |
| `ZALO_MCP_ALLOW_PIN_ARGUMENT` | yes | `true` lets the hidden-chat tools take the PIN as a `pin` input. Default `false`: an input is written to the MCP client's logs and the model's context. Only for a non-AI client | | `allowPinArgument` |
| `ZALO_MCP_APPROVAL_SECRET` | yes | what an approve page (`confirmMode: "human"`) asks besides a click, so an agent that can open the link cannot approve its own action: `pin` (the hidden-chat PIN, with its lockout), `password` (the confirmation password set with `zalo-agent mcp approver set`, stored only as a salted scrypt hash), `none` (a click approves: weaker) or `auto` (default: the confirmation password when one is set and the link reaches the agent, else nothing, and the reply says `approverSecret: false`) | | `approval.secret` |
| `ZALO_MCP_APPROVAL_DELIVER` | yes | where the link of an approve or PIN page goes: `result` (default: in the tool result), `webhook` (only to the MCP webhook, as an `approval_requested` event; the tool result carries no link) or `both` | | `approval.deliver` |
| `ZALO_MCP_MEDIA_DELIVER` | yes | how `zalo_view_media` returns cached media, for every kind (`link`) or per kind (`photo=inline,video=link`): `inline` (MCP image/audio content), `link` (`<publicUrl>/zalo/media/<token>`) or `tempfile` (a private decrypted copy on this machine). Overrides `media.deliver` kind by kind; a call's own `deliver` beats it | | `media.deliver` |
| `ZALO_MCP_MEDIA_LINK_AUTH` | yes | who may fetch a media link: `bearer` (the request also carries this server's `Authorization`: `--auth`, `ZALO_MCP_AUTH_TOKEN` or an OAuth token), `capability` (the link alone, limited to `media.capability.maxClients` client addresses off this machine) or `auto` (default: `bearer` when `publicUrl` is another host, else `capability`) | | `media.linkAuth` |
| `ZALO_MCP_ADMIN_TOKEN_FILE` | yes | a file holding the admin API's token (at least 16 characters): a systemd credential, a KMS-decrypted mount. Read at start. The admin API also takes the token sealed by `zalo-agent policy token --rotate` | | `admin.tokenFile` |
| `ZALO_MCP_ADMIN_TOKEN` | yes | the admin API's token itself (development; prefer the file or the sealed token). The agent's token is always refused there, even if both are the same | | |
| `ZALO_MCP_ADMIN_CLIENT_CA` | yes | a CA certificate (PEM): a client certificate it signed admits to the admin API (mTLS). Needs `--cert`/`--key` | | `admin.clientCa` |
| `ZALO_MCP_TRUSTED_PROXIES` | yes | comma list of reverse-proxy addresses whose `X-Forwarded-For` is believed (`127.0.0.1`, or `loopback`). Default none: the client address is the connection's peer | | `trustedProxies` |
| `ZALO_MCP_LOCAL_PEERS` | yes | only for a server with **no token**: comma list of addresses that are this machine although they do not look it: an address, a network (`172.18.0.0/16`), `interface:<name>` (the network of one of its adapters) or `gateway` (the host of the container or NAT virtual machine the server runs in). Default none; see [3.2](#32-local--same-machine--http-on-loopback) | | `localPeers` |
| `ZALO_MCP_GROUP_CONFIRM` |  | deprecated: `0` means confirm mode `off`, `1` means `agent`; an explicit confirm mode wins | | `groupConfirm` |
| `ZALO_SYNC_NAME_REFRESH_MAX` |  | opt-in cap on the non-friend DM names one sync restore looks up. Unset (default) = all of them, in requests of 500 as Zalo does; a 221 refusal stops the refresh for that run and parks the refused ids for an hour (or until the server's `nextTs`) | | |
| `ZALO_SYNC_CODECS` |  | how a sync restore decrypts and reads what the phone sends. Unset (default) = `own`: every chunk is decrypted by the engine's own decryptor (signature and tags checked) and read with the engine's own protobuf schema; a chunk the engine's decryptor cannot open is decrypted by the decryption module downloaded from Zalo instead (run by the engine's own loader after its imports and exports were checked, the downloaded glue standing by), and a chunk the schema cannot read by the downloaded protobuf modules. When the module cannot be loaded, the engine's decryptor runs alone. `wasm` = the downloaded module decrypts every chunk (run by the engine's own loader, read with its own schema). `zalo` = only the downloaded glue and protobuf modules, as before 3.17.0. The choice is one `sync codecs: …` line in the restore's log, and one `sync decrypt: …` line per run counts the chunks each decryptor opened | | |
| `ZALO_SEND_FORMAT` |  | `markdown` or `plain`: the default format of a text send. Unset: `msg send` sends plain (a person typed it), `zalo_send_message` converts Markdown (a model wrote it). An explicit `--md`/`--markdown` or the tool's `format` wins | | |
| `ZALO_START_JITTER` | yes | wait a random time up to this many seconds (0–600, default 0) before logging in, so a fleet restarting together does not log in together | | |
| `ZALO_LOGIN_SLOTS` | yes | at most this many daemons on the machine logging in and loading their lists at once (0–64; default 0, no cap); the rest wait for a slot. `ZALO_LOGIN_SLOT_WAIT` (seconds, default 900) is how long one waits before going ahead anyway | | |
| `ZALO_SQLITE_JOURNAL` |  | the journal every SQLite database is opened with: `auto` (default) picks a rollback journal (`TRUNCATE`) when the account folder is on a network filesystem (NFS, SMB/CIFS, 9p, FUSE and the other shared filesystems) and WAL otherwise; `wal` or `truncate` decides. WAL maps its `-shm` file into memory, and a mapped page of a network file that goes away (an NFS server switching to its mirror) kills the process with SIGBUS. An existing WAL database switches on open (checkpointed, no row lost; while another process holds it, at a later open); an older engine puts it back in WAL by itself | | |
| `ZALO_FLEET_LEASE_FILE` |  | **leased mode**, for an engine of a pool whose account folders are shared: the lease file a lease client writes (`{"kind":"zalo-fleet-leases","v":1,"holder","at","accounts":{"<ownId>":{"token","deadline"}}}`). `fleet serve` runs only the accounts with a lease here and stops each one 5 s before its deadline at the latest; every daemon takes its token from it, claims `accounts/<ownId>/lease-fence.json` (a lower token than the fence never runs) and exits 5 the moment its lease is gone, its token changes, its deadline passes or the fence is higher; a saved login, a start, a restart or a job is refused (`LEASE_NOT_HELD`) without a lease. Unset: nothing of this applies | | |
| `ZALO_FLEET_LEASE_STATE_FILE` |  | leased mode: where `fleet serve` writes what runs here (`{"kind":"zalo-fleet-lease-state","v":1,"at","accounts":{"<ownId>":{"token","running","state"}}}`, every 2 s and on each change), for the lease client to report | | |
| `ZALO_CONNECT_SLOTS` | yes | at most this many daemons on the machine waking their parked socket at once (on-demand presence; 0–64, default 0, no cap; fleet samples 16): a wake holds its slot until its first catch-up ends, at most 60 s. `ZALO_CONNECT_SLOT_WAIT` (seconds, default 120) is how long one waits before going ahead anyway | | |
| `ZALO_EXIT_ON_SIGNED_OUT` | yes | `1`: a login Zalo keeps refusing ends the daemon with exit 4, as before 3.0 (`ZALO_EXIT_ON_SIGNED_OUT_<ownId>` for one account). Default: the daemon stays up in `signed_out` and refuses requests until the account is added again by QR. A daemon that exits 4 leaves `revoked.json` in its account folder (removed by the next login or connect), so `fleet status` and the fleet controller report it as `signed_out`, not `stopped` | | |
| `ZALO_TAKE_BACK` | no | `1`: this start takes a kicked or signed-out account back (logs in again); without it a daemon started while the account's `kicked.json` or `revoked.json` is there opens no Zalo connection (the fleet controller's start or restart, and `fleet start|restart --take-back`, take it back for you) |
| `ZALO_SESSION_RENEW`, `ZALO_SESSION_RENEW_DAYS` | yes | `off` turns the renewal link off; the days before the login's end a link opens (1-14, default 7). Between the files and the runtime policy (see [renewing the saved login](#renewing-the-saved-login-sessionrenew)) | | `session.renew.enabled`, `session.renew.daysBefore` |
| `ZALO_PRESENCE_MODE`, `ZALO_PRESENCE_IDLE_TIMEOUT` | yes | `on-demand` or `always-on`; the idle time before the socket parks (`5m`, at least `30s`). Between the files and the runtime policy (see [on-demand presence](#users-the-always-on-cap-and-on-demand-presence)) | | `presence.mode`, `presence.idleTimeout` |
| `ZALO_FLEET_CONTROLLER_PORT` |  | the port `fleet serve` binds when `--http` is not given. Default `3899` | `fleet serve --http` | |
| `ZALO_FLEET_ACCOUNTS_DIR` |  | the host's accounts mount (it must exist): an account added by QR through `fleet serve` keeps its data in `<dir>/<ownId>`, the config dir's `accounts/<ownId>` links to it, and its env file gets `ZALO_DATA_DIR=<dir>` | `fleet serve --accounts-dir` | |
| `ZALO_FLEET_DOMAIN` |  | the proxy host of `fleet generate --domain`: an account added by QR through `fleet serve` gets `ZALO_MCP_PUBLIC_URL=https://<host>/a/<ownId>` in its env file | `fleet serve --domain` | |
| `ZALO_FLEET_QR_FLOWS` |  | QR logins the fleet controller runs at once (more is `429`). Default `4` | | |
| `ZALO_FLEET_JOBS` |  | Account jobs (sync, media download, purge, zCloud key) the fleet controller runs at once (more is `429 JOBS_BUSY`). Default `2` | | |
| `ZALO_FLEET_SUPERVISOR` |  | `systemd` or `spawn`: who starts, stops and restarts each account for `fleet start\|stop\|restart` and `fleet serve`. Unset: systemd for an account whose `zalo-mcp@<ownId>` unit is loaded and active, failed or enabled, else a spawned daemon. `fleet generate`'s `common.env` sets `systemd` | | |
| `ZALO_FLEET_WEBHOOK`, `ZALO_FLEET_WEBHOOK_SECRET` |  | the fleet controller's admin webhook: every `account_state` and QR-add event POSTed as JSON, signed like the daemons' webhooks (`Authorization: Bearer` + `X-Zalo-Signature`) when the secret is set | | |
| `ZALO_LOG_LEVEL` | yes | `error`, `warn`, `info` (default) or `debug` (adds a line per HTTP request and per message: ids, private content as `‹private N chars›`, see [Private content in the logs](#private-content-in-the-logs-loggingsupportcontent)) | `--log-level` | |
| `ZALO_LOG_FORMAT` | yes | `text` (default, timestamped lines) or `json` (one object per line) | | |
| `ZALO_LOG_MAX_SIZE`, `ZALO_LOG_KEEP` | yes | rotate `daemon.log` at this size (default `50m`, at least `4k`) and keep this many files (default 3) | | |
| `ZALO_AGENT_NO_UPDATE_CHECK` |  | any value: never run the `npm view` update check | | |
| `ZALO_API_VERSION` |  | protocol version announced to Zalo. Unset: the one Zalo's public chat page declares now (read from it at most every 6 h, kept in `zalo-web-version.json`), never below the built-in 700 | | |
| `ZALO_API_VERSION_AUTO` |  | `0` stops reading the version from Zalo's web page (the built-in 700 is then announced). Default on | | |
| `ZALO_QR_FLOW` |  | which QR login `login` uses: `official` (default: the login sequence Zalo itself uses, with no `verify-client` call, every session redirect of that sequence followed, and the second QR an account with a trusted device is asked to scan, which makes this client a trusted companion device), the only QR login. `legacy` was removed in 3.0.0; it and any other value are refused before Zalo is contacted | | |
| `ZALO_NET_PROBE` |  | what a daemon asks to learn whether the network is up while its socket is down (every 10 s): a URL, default a global search engine's lightweight page, or `off` to assume the network is always up and contact nothing but Zalo | | |
| `ZALO_STORAGE_PROVIDER` |  | key provider that protects the saved files at rest: `dpapi`, `keychain`, `secret-service`, `systemd-creds`, `kms`, `passphrase`, `env`. Default by platform; a Linux server without a desktop keyring must set one. See [security.md](security.md) | | |
| `ZALO_RETENTION_MESSAGES`, `ZALO_RETENTION_MEDIA` | yes | `keep` or `<N>d`: the age rules of the local cache, over `storage.json`'s `retention.messages` / `retention.media` (see [Storage quotas and retention](#storage-quotas-and-retention)) | | |
| `ZALO_STORAGE_MIN_FREE` |  | the free space a download leaves on the disk (`2GB` by default, `0` for none), over the runtime policy's and `storage.json`'s `quota.minFree` (see [room before downloading](#room-before-downloading-quotaminfree)) | | |
| `ZALO_GROUPS_ON_LEAVE` | yes | `purge` (default) or `keep`: what a left, removed-from, blocked-from or disbanded group's local history becomes, over `storage.json`'s `groups.onLeave` (see [Leaving a group](#leaving-a-group-groupsonleave)) | | |
| `ZALO_STORAGE_DKEY_LAYER` |  | `1` / `0`: lock everything a login does not need under the account's login `dkey` as well. Default off | | |
| `ZALO_DPAPI_SCOPE`, `ZALO_SYSTEMD_CREDS_WITH_KEY`, `ZALO_KMS_BACKEND`, `ZALO_KMS_KEY`, `ZALO_STORAGE_PASSPHRASE_FILE`, `ZALO_STORAGE_KEY` |  | the chosen provider's options (`ZALO_STORAGE_KEY`: the `env` provider's key, weak by design). The `vault` KMS backend also reads `VAULT_ADDR`, `VAULT_TOKEN` and `VAULT_NAMESPACE` when `storage.json` does not name them | | |

### Client events

What `clientEvents` adds beside `reaction`, `read_state`, `typing` and `coverage`. Every one is a system event of one
shape: `{system: true, forClient: true, type, threadId, threadType, …, text, timestamp}`, ids as text, `threadId` null
when it is about the account and not one conversation. `catchUp: true` marks a change that happened while the server was
away: show it, ring no bell. A hidden chat's events come only with `hiddenChats: "include"`.

| `type` | Fields | When |
|---|---|---|
| `receipt` | `userId`, `status` (`delivered`, `seen`), `upToMsgId` | Someone was sent, or read, the conversation up to that message. Only the latest per person and status is kept |
| `recall` | `msgIds`, `cliMsgId`, `isSelf: true` | The account recalled its own message, on any device (another person's comes as `undo`, to every reader) |
| `message_changed` | `msgIds`, `change` | A stored message shows something else now: `live_location_ended` or `live_video_ended` (stopped before its time). Read it again |
| `message_deleted` | `msgIds`, `forEveryone`, `removedBy` | Messages deleted for this account only; with `forEveryone: true`, by a group's owner or admin for everyone (`removedBy` their user id, `null` when Zalo does not say) |
| `conversation_deleted` | `upToMsgId` | The conversation deleted for this account, up to that message |
| `friend` | `action`, `userId`, `userIds`, `name`, `message`, `source`, `isSelf` | `action`: `added`, `removed`, `request`, `request_undone`, `request_rejected`, `requests_seen`, `blocked`, `unblocked`, `call_blocked`, `call_unblocked`, `close_added`, `close_removed`, `list_changed`. `isSelf`: the account did it |
| `group` | `action`, `actorId`, `memberIds`, `isSelf`, and `name`, `avatar`, `settings`, `link`, `community`, `pending` or `sendFrozen` with the change | `action`: `joined`, `left`, `removed`, `blocked`, `admin_added`, `admin_removed`, `renamed`, `avatar`, `settings`, `link`, `join_request`, `type` (`community: true`: the group became a community), `invitations`, `status` (`sendFrozen`: nobody may write there for now, or again; left out when Zalo did not say: the group is then read again and an `account_state_changed` `names` follows) |
| `board` | `action`, `kind`, `itemId`, `title`, `userId`, `isSelf` | `action`: `created`, `updated`, `removed`, `pinned`, `unpinned`, `reordered`, `changed` (read the board again), `accepted`, `declined`; `kind`: `note`, `link`, `pinned_message`, `poll`, `reminder` or null |
| `reminder_due` | `reminderId`, `when` (`now`, `in_30_minutes`, `in_1_day`), `title`, `startTime` | A reminder falls due |
| `conversation_state` | only the fields that changed: `pinned` and `pinnedAt`, `archived`, `mutedUntil` (epoch ms, -1 until unmuted, null not muted), `labels`, `markedUnread`, `autoDeleteTtl` (ms, 0 off), `blockSharing` | A conversation pinned, muted, archived, labeled, given an auto-delete time, or its copying and forwarding blocked. An unread mark set on another device comes as `read_state` |
| `account_state_changed` | `what`, and `changed` (`[{setting, value}]`) for `settings` | Read that list again. `what`: `settings`, `labels`, `quick_messages`, `auto_reply`, `catalog`, `devices`, `aliases`, `names`, `profile`, `bank_accounts`, `blocked_official_accounts`, `stickers`, `emoji_statuses` (the statuses held differ from before), `hidden_chats` (only with `hiddenChats: "include"`) |
| `presence` | `userId`, `lastOnline` | A person's last-online time, at most once a minute each; never while the account hides its own |
| `emoji_status` | `userId`, `action` (`set`, `removed`), `isSelf`, `emojiStatus` | A friend, or the account itself, set or removed the emoji beside the picture. `emojiStatus`: `{emoji, pictureUrl, text, endsAt}`, null once removed, left out when Zalo's word held none. `pictureUrl` is null until the emojis were read. Not yet seen on a live account |
| `resync` | | The changes made while the server was away could not all be read: read friends, groups, labels and settings again |

### Official APIs (`oa`, `zbs`, `social`, `bot`)

The official APIs take no `mcp-config.json` key; their only environment variables are `ZALO_OA_DIR`, `ZALO_OFFICIAL_LOGINS`, the app secrets below and `ZALO_OA_SECRET`. Their other settings are flags, and their logins are files in the `ZALO_OA_DIR` folder (above, created `0700`), apart from the personal account's `~/.zalo-agent-cli/`.

- `oa login` / `oa init` save the OA's App ID, secret key and tokens in `oa-credentials.json` under `--oa-id` (default `default`); every OA and ZBS call then sends `appsecret_proof`, computed from that secret key, so after resetting the app's secret key log in again with the new one (`oa login` or `oa init`). The app secret comes from `--secret`, else the `ZALO_OA_APP_SECRET` environment variable, else a prompt that does not echo (on a terminal): the variable or the prompt keeps it out of the process list and the shell history.
- `bot login` saves a Zalo Bot's token in `bots/bots.json` under `--bot` (default `default`), sealed by the key layer under that folder's own keyring; `bot webhook set` keeps the webhook's URL and secret there too. The `bot` commands read `ZALO_BOT_TOKEN`, `ZALO_BOT_WEBHOOK_SECRET` and `ZALO_BOT_API_BASE` (above).
- `oa login` and `social login` wait for the callback 5 minutes (`--timeout <seconds>`, 10 to 3600). Only the answer to this login ends it: a request with another `state`, or none where one is required, or with no code, gets `400` and the login keeps waiting. `social login` requires `state` on the callback; `oa login` also takes a callback without one, since the example in Zalo's OA docs has none. A token request gives up after 30 s.
- `social setup` and `social login` read the app secret from `--secret`, else `ZALO_SOCIAL_APP_SECRET`, else (`social setup` only) a prompt that does not echo; `social login` then falls back to the saved one.
- `social login` saves a Social API user login in `social-credentials.json` under `--profile` (default `default`); `--dpop` binds its tokens to a key pair (each proof carries a random `jti`).
- `oa listen` serves the OA and ZBS webhook: `--port` (default 3000; the engine does not read `ZALO_OA_WEBHOOK_PORT`), `--path` (default `/webhook`), `--secret <OA secret key>` or, better for a service, the `ZALO_OA_SECRET` environment variable (a flag is visible in the process list) for the `X-ZEvent-Signature` check (`--no-verify` skips it), `--app-id` for events whose body has no `app_id` (default: the saved App ID), and domain verification with `--verify-file <file.html>` (served as is at its name) or `--verify-meta '<meta …>'` (served in the home page's head). `oa init` run without flags asks for the keys interactively, which keeps them out of shell history.

### `mcp-config.json` keys

| Key | Default | Meaning |
|---|---|---|
| `watchThreads` | `["dm:*", "group:*"]` | which conversations are buffered: `dm:*`, `group:*`, `dm:<id>`, `group:<id>` |
| `triggerKeywords` | `["@bot"]` | words that mark a message as needing attention |
| `limits.autoDigestThreshold` | 50 | unread count above which tools return a digest |
| `limits.bufferMaxAge` | `"2h"` | how long a message stays in the live buffer |
| `limits.bufferMaxSize` | 500 | messages kept **per thread** in the live buffer |
| `media.downloadDir` | `null` | media root for this server (files there are sealed under the account's media key, like the default root) |
| `media.autoOpen` | unset (= `true` on stdio, `false` over HTTP) | `zalo_view_media` opens the file with this machine's viewer (through a tempfile). Over HTTP it never opens anything |
| `media.deliver` | photo, gif, doodle, sticker, voice, audio `inline`; video, file `link` | per kind: `inline`, `link` or `tempfile` (see `ZALO_MCP_MEDIA_DELIVER`). Inline over `inlineMaxBytes`, or of a type a client cannot render, goes as a link. The type is read from the file's own bytes, never from what Zalo's file server called it: pictures go inline as JPEG, PNG, GIF or WebP (a JPEG XL photo goes inline as the JPEG copy Zalo serves of it, or as a link when there is none; HEIC/HEIF and AVIF go as a link), sound as MP3, WAV, AAC, MP4, Ogg, WebM or FLAC (AMR goes as a link); a file whose bytes say nothing goes as a link; a tempfile for a client on another machine goes as a link |
| `media.inlineMaxBytes` | `5242880` | largest picture or voice message sent inline (5 MB is about 6.7 MB of base64 in the model's context) |
| `media.allowDeliver` | `["inline","link","tempfile"]` | the modes a call, or the defaults, may pick. A CRM server can leave out `tempfile` |
| `media.linkTtl` | `"10m"` | how long a media link works |
| `media.tempfileTtl` | `"10m"` | how long a decrypted copy stays before it is deleted |
| `media.linkAuth` | unset (= `auto`) | `auto`, `bearer` or `capability` (see `ZALO_MCP_MEDIA_LINK_AUTH`) |
| `media.linkRateLimit` | `60` | requests a minute one client address may make to media links (and 10 unknown tokens a minute), then `429` |
| `media.capability.maxClients`, `.ttl` | `3`, `"15m"` | a capability link that leaves this machine serves at most this many distinct client addresses, each for this long from its first request (load balancers, a reconnect on a new network, a video player's range requests). Raise per account in `accounts.<ownId>.media.capability` |
| `uploads.inlineMaxBytes` | `"10MB"` | the decoded bytes of every `{data}` file item of one MCP call together (at most `32MB`); the MCP request body limit follows it (base64 is 4/3 of the bytes, plus 1 MB) |
| `uploads.maxBytes` | unset (= the account's Zalo file limit) | one upload into the account's store (`POST /zalo/files`, a `zalo_file` upload link, `file put`). The default is the largest file Zalo lets this account send, read from the session's own settings (the share-file limit, bounded by the zCloud upload limit; 1 GB on current settings, the same for free and paid plans through this engine's upload). A value here only lowers it; usage reports show the effective value and whether it is Zalo's (`sources.maxBytes`). Known limit: a paid zCloud plan's larger allowance needs Zalo's separate zCloud upload, not made by this engine yet, so it is capped at the share-file limit too |
| `uploads.urlMaxBytes`, `uploads.urlTimeout` | unset (= the account's Zalo file limit), `"60s"` | one `{url}` file item the server downloads, checked while it streams |
| `uploads.quota` | unset (= two files of `maxBytes`, 2 GB on current settings) | what the account's upload store (`accounts/<ownId>/uploads/`) holds at once; an upload over it is refused with `507` |
| `uploads.ttl` | `"24h"` | how long an upload nobody sent is kept |
| `uploads.recordWait` | `"10m"` | an upload a send used is removed as soon as the message is recorded (the listener stored it and the media store has its file); one never recorded goes after this long. A failed send keeps it for a retry |
| `uploads.uploadLinkTtl` | `"15m"` | how long a `zalo_file` `upload_begin` link waits for its file |
| `uploads.warnAt` | `0.8` | the share of `uploads.quota` where the store's `level` (usage reports) turns `warn` |
| `uploads.localPaths` | `"loopback"` | who may name a path on this machine in a tool input: `loopback` (a stdio client, an HTTP client on this machine), `any`, or `none`. File only, never a policy |
| `uploads.localPathRoots` | `[]` | folders whose paths any caller may name (a folder another container shares with this one). File only |
| `uploads.allowPrivateUrls` | `false` | a `{url}` item may reach a private, loopback or link-local address (a LAN that serves its own files). File only |
| `trustedProxies` | `null` (none) | reverse proxies whose `X-Forwarded-For` is believed (see `ZALO_MCP_TRUSTED_PROXIES`). List your proxy's address, or the per-client limits see one client |
| `localPeers` | `null` (none) | addresses that are this machine although they do not look it, for a server with no token (see `ZALO_MCP_LOCAL_PEERS`) |
| `notify.enabled`, `.thread`, `.on`, `.cooldown` | off | notify a Zalo group when the agent is away |
| `webhook`, `webhookSecret` | `null` | push each message to a URL, signed (prefer `ZALO_WEBHOOK_SECRET`) |
| `webhookBatchSize` | `1` | events per webhook POST (1–100) |
| `webhookMaxAge` | `"24h"` | an undelivered webhook event older than this is dead-lettered |
| `webhookOwnMoved` | unset (= `false`) | `true` adds the `own_moved` event to the webhook: one of the account's own messages was stored or recalled, ids only (see the variable above) |
| `httpPort`, `host` | `null` | HTTP port and bind address |
| `tls.cert`, `tls.key` | `null` | HTTPS |
| `publicUrl` | `null` | the one public address of the server (see `ZALO_MCP_PUBLIC_URL`): MCP endpoint, OAuth issuer, secure and QR page links. Per account in `accounts.<ownId>.publicUrl` |
| `oauth.clientId`, `.clientSecret`, `.redirectUris` | `null`, `null`, `[]` | the primary OAuth client (§3.4 "OAuth for remote connectors"). A secret makes it confidential; with no secret and some `redirectUris` it is a public client (PKCE only). Either turns OAuth on |
| `oauth.clients[]` | `[]` | more OAuth clients: `{clientId, clientSecret?, redirectUris?}` each |
| `oauth.allowDynamicRegistration` | unset (= `false`) | see `ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION` |
| `oauth.secretsAsBearer` | unset (= `false`) | see `ZALO_MCP_OAUTH_SECRETS_AS_BEARER` |
| `oauth.accessTokenTtl`, `.refreshTokenTtl` | unset (= `1h`, `30d`) | OAuth token lifetimes; the refresh token's is sliding (every refresh starts it again). At least `1m` |
| `oauth.issuerUrl` | `null` | deprecated name of `publicUrl`, still read when no `publicUrl` source is set |
| `confirmMode` | unset (= `agent`) | `agent`, `human` or `off`: who confirms a destructive tool action. Set `agent` for an AI agent; `human` makes the server ask the user itself |
| `groupConfirm` | | deprecated: `false` means `confirmMode: "off"` when no confirm mode is set |
| `hiddenChats` | unset (= `exclude`) | `exclude`, `contentless` or `include`: what agents see of hidden chats (see the variable above) |
| `ownMyDocuments` | unset (= `false`) | `true` passes the owner's own My Documents messages to the agents, marked `isSelf: true` (see the variable above) |
| `clientEvents` | unset (= `false`) | `true` adds the account's own messages, live reactions, reads on another device, who is typing and what a catch-up brought back to the live buffer, for a chat client (see the variable above) |
| `preapproveVoiceToText` | unset (= `false`) | `true` approves `zalo_write` `voice-to-text`, and no other write, ahead of time (see the variable above) |
| `readMarks` | unset (= `"off"`) | `"on"` lets the account's chats be marked read on Zalo on their own (a fully automatic account); `"off"` leaves them unread for the owner (see the variable above) |
| `routing` | unset (no agents, marks shown, `90s`) | `{agents, marks, presenceWindow, aiMarkRequired, unmarkedCredentials}`: the agents sharing the account, bound to credentials, and their marks (§1 "Agents sharing one account") |
| `bots` | unset (no bot runs, nothing changes) | `{<bot>: {mode, handler, owners, enabled, pollTimeout, webhookUrl, pacing, quota, name, followUpMinutes}, kickedNotice?: {chat, owner, ownerSignedOut, timeZone}}`: the account's Zalo Bots its daemon runs, and the notices they send while the account is open elsewhere (`kickedNotice`, neutral English defaults) (defaults: `webhook` when the bot has a `webhookUrl`, else `poll` (development and tests only: Zalo keeps no queue), `companion`, `30` (at most 50), `1s` per chat, `10` a second per bot, `3000` a month, no `name`, `15` follow-up minutes); tokens come through the admin API, never here ([zalo-bot.md](zalo-bot.md#in-an-accounts-daemon-the-bot-channel)) |
| `botEvents` | unset | `{url}`: the edge's event stream webhook-mode bots are pulled from ([zalo-bot.md](zalo-bot.md#4-webhook-mode-the-edges-event-stream)) |
| `allowPinArgument` | unset (= `false`) | `true` lets the hidden-chat tools take the PIN as an input; it then sits in the client's logs |
| `approval.secret` | unset (= `auto`) | `auto`, `pin`, `password` or `none`: what an approve page asks besides a click (see the variable above) |
| `approval.deliver` | unset (= `result`) | `result`, `webhook` or `both`: where a one-time page's link goes |
| `admin.tokenFile` | `null` | see `ZALO_MCP_ADMIN_TOKEN_FILE` |
| `admin.clientCa` | `null` | see `ZALO_MCP_ADMIN_CLIENT_CA` |
| `presence.mode`, `.idleTimeout`, `.minConnected`, `.maxWakesPerHour`, `.warmWait`, `.connectOnStart`, `.catchUpEvery`, `.maxLeases`, `.leaseTtl`, `.leaseTtlMax`, `.waitHoldsSocket`, `.onKick` | see [Users, the always-on cap and on-demand presence](#users-the-always-on-cap-and-on-demand-presence) | on-demand presence of an `mcp start --http` / `listen --daemon`; per account in `accounts.<ownId>.presence`; the runtime policy beats it |
| `session.renew.enabled`, `.daysBefore`, `.linkTtl` | unset (= `true`, `7`, `"24h"`) | the renewal link an `mcp start --http` server with a `publicUrl` opens before the saved login ends (see [renewing the saved login](#renewing-the-saved-login-sessionrenew)) |
| `accounts.<ownId>` | | any of the above, for one account |

A key that is not in this table is ignored without a message. (The `mode` key in older files is accepted and never read.)

### `storage.json` keys

`<CONFIG_DIR>/storage.json` is read by **every** command, not only the MCP server: it chooses how the saved files, the message database and the media are sealed, and sets the local cache's quota, retention and group-exit rules. It holds no secret. Samples per platform: [`storage/`](config-samples/storage/).

| Key | Default | Meaning |
|---|---|---|
| `provider` | by platform: `dpapi` (Windows), `keychain` (macOS), `secret-service` (Linux desktop) | `dpapi`, `keychain`, `secret-service`, `systemd-creds`, `kms`, `passphrase` or `env` (`ZALO_STORAGE_PROVIDER` wins). A Linux server without a desktop keyring must set one; nothing falls back to plaintext. On a VPS: `passphrase`, handed over by systemd through `LoadCredentialEncrypted=` ([security.md](security.md)) |
| `dkeyLayer` | `false` | also lock everything a login does not need under the key Zalo returns at each login (`ZALO_STORAGE_DKEY_LAYER`); local data then opens only after a login |
| `dpapi.scope` | `CurrentUser` | or `LocalMachine` (a Windows service) (`ZALO_DPAPI_SCOPE`) |
| `systemdCreds.withKey`, `systemdCreds.user` | `auto` | `host`, `tpm2`, `host+tpm2` or `auto` (`ZALO_SYSTEMD_CREDS_WITH_KEY`); `user: true` for a unit with `User=` (needs systemd 256) |
| `kms.backend`, `kms.key` | | `aws`, `gcp`, `azure` or `vault`, and the key id (`ZALO_KMS_BACKEND`, `ZALO_KMS_KEY`); the cloud SDK is an optional peer dependency you install |
| `passphrase.file` | | a file holding the passphrase (`ZALO_STORAGE_PASSPHRASE_FILE`); under systemd, `$CREDENTIALS_DIRECTORY/zalo-storage-passphrase` is found with no setting |
| `env.variable` | `ZALO_STORAGE_KEY` | the variable that holds the `env` provider's key (weak: warned about on every start) |
| `accounts.<ownId>.<provider section>`, `accounts.<ownId>.dkeyLayer` | | one account set apart, e.g. a tenant's KMS key (`accounts.<ownId>.kms.key`): it beats the top level **and** the environment for that account, so the daemon, `za`, the purge and the backup units all open its keyring. `account security provider kms <ownId> --key <id>` writes it |
| `rowMac.verifyOnRead` | `actions` | `off`: quote, forward, delete, recall, react, pin and `msg media` no longer check the cached row's MAC first |
| `quota.*`, `retention.*` | no limit, `minFree` `2GB`, `keep` | storage quotas, the disk reserve and age rules, also per account under `accounts.<ownId>`: [Storage quotas and retention](#storage-quotas-and-retention) |
| `groups.onLeave` | `purge` | what a left group's local history becomes, also under `accounts.<ownId>.groups`: [Leaving a group](#leaving-a-group-groupsonleave) |

A `storage.json` that is not valid JSON stops every command that needs a key (a setting that might weaken the protection is never guessed) and every purge. The provider keys are read at start only: the runtime policy refuses them as `restartRequired`.

---

## 3. Recommended setups

Each setup lists the files and the commands. Replace `1000000000000000001` with the account id from `zalo-agent account list`, and every `CHANGE_ME…` with a value from `openssl rand -hex 32`.

### 3.1 Local · AI agent · stdio

For Claude Code, Claude Desktop, Codex, Antigravity or Cursor on the machine that holds the account. No port, no token: the client starts the server and talks to it over stdin/stdout.

- Files: none required. Optional [`mcp-config/local-agent.json`](config-samples/mcp-config/local-agent.json) at `~/.zalo-agent-cli/mcp-config.json`.
- Client: one entry per client below; `zalo-mcp init --client claude|codex|antigravity [--account <ID>]` writes it and keeps the rest of the file.
- Several accounts: one server entry per account, each with its own `--account`.
- Agent Skills: `zalo-mcp init --skills claude|agents|both` ([skills.md](skills.md)).

| Client | Where | Sample | Settings that matter |
|---|---|---|---|
| Claude Code | `.mcp.json` at the project root, or `claude mcp add --scope user zalo -- zalo-mcp --account <ID>` (never `~/.claude/settings.json`: no MCP server is read there) | [`claude-code-stdio.json`](config-samples/clients/claude-code-stdio.json), HTTP [`claude-code-http.json`](config-samples/clients/claude-code-http.json) | `"type": "http"` and `"Authorization": "Bearer ${ZALO_MCP_TOKEN}"` for HTTP (`.mcp.json` expands variables) |
| Claude Desktop | `claude_desktop_config.json` | [`claude-desktop.json`](config-samples/clients/claude-desktop.json) | stdio only in this file |
| Codex | `~/.codex/config.toml`, or a trusted project's `.codex/config.toml` (`codex mcp add zalo -- zalo-mcp --account <ID>` adds the table) | [`codex-stdio.toml`](config-samples/clients/codex-stdio.toml), [`codex-http.toml`](config-samples/clients/codex-http.toml) | `tool_timeout_sec = 330` (default 60: a 300-second `zalo_wait_for_message` is cut off), `startup_timeout_sec = 30`, `default_tools_approval_mode = "writes"` with `[mcp_servers.zalo.tools.<tool>] approval_mode = "approve"` for the reads, `enabled_tools` to give an agent fewer tools; HTTP: `url` + `bearer_token_env_var` |
| Antigravity | `~/.gemini/config/mcp_config.json`, or a workspace's `.agents/mcp_config.json` | [`antigravity-stdio.json`](config-samples/clients/antigravity-stdio.json), [`antigravity-http.json`](config-samples/clients/antigravity-http.json) | `timeoutSeconds: 330` (default 180 a call); HTTP: `serverUrl` and `headers` (written as is: no variables, so keep the file private); `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` ([`antigravity-permissions.json`](config-samples/clients/antigravity-permissions.json): the reads; `mcp(zalo/*)` allows every tool, and guarded actions are still asked about by the server); server names without `_` |
| Cursor | Cursor's `mcp.json` | as Claude Code | |

Each client loads skills from its own folder (`.claude/skills` for Claude Code, `.agents/skills` for Codex and Antigravity). Run unattended (`claude -p`, `codex exec`, `agy -p`), a client cannot show a confirmation form: guarded actions then take the `confirm` or secure-link path ([guarded actions](../skills/zalo-guarded-actions/SKILL.md)), and a tool the client's approval settings do not allow is refused or cancelled, so allow what the agent needs.

### 3.2 Local · same machine · HTTP on loopback

For a backend, n8n or a container on the same host that cannot use stdio.

```bash
# the port, the bind address and the token in a file only you can read:
install -m 600 docs/config-samples/env/loopback-server.env ~/.zalo-agent-cli/loopback.env
sed -i "s/CHANGE_ME_64_HEX_CHARACTERS/$(openssl rand -hex 32)/" ~/.zalo-agent-cli/loopback.env
zalo-agent --env-file ~/.zalo-agent-cli/loopback.env mcp start --account 1000000000000000001
```

- File: [`env/loopback-server.env`](config-samples/env/loopback-server.env). The token stays out of the command line, where `ps` and the shell history would show it.

- The default bind is `127.0.0.1`: nothing off the machine can connect. **Still set a token**: without one, every program of every local user can read the account and send as it.
- **With no token (and no API key or OAuth) the server serves its own machine only**, whatever address it listens on. Another machine, a web page of another site, a request under a public host name and a request that carries a proxy's headers get `403` (`"error": "local_only"`, with the reason). **Behind any proxy, tunnel or port forwarder, set a token**: one that adds no headers looks like a program of this machine. Links that carry their own one-time token (QR login, secure page, media, a one-time upload link), `/health`, `/ready` and the admin API stay reachable.
- **Its own machine includes the containers and virtual machines it runs**, by the kind of network they use. Two settings matter: the address the server listens on (`ZALO_MCP_HOST`; where the table says "guest network", the host's own address on that network, not `0.0.0.0`) and, for what is not recognized, `ZALO_MCP_LOCAL_PEERS`. The log names the address of each refused caller. A token works everywhere the caller can reach the server.

  | Server on the host, caller in | Listen on | `ZALO_MCP_LOCAL_PEERS` |
  |---|---|---|
  | WSL 2, mirrored network | `127.0.0.1` | - |
  | WSL 2, NAT (the default) | guest network | - |
  | Hyper-V, Default Switch or the `nat` switch | guest network | - |
  | Hyper-V, internal switch | guest network | `interface:vEthernet (<switch name>)` |
  | VirtualBox, NAT | `127.0.0.1` (the guest calls `10.0.2.2`; where the guest may not reach the host's loopback, the host's own address) | - |
  | VirtualBox, host-only | guest network | - on Windows and Linux; on macOS `interface:<adapter>` |
  | VMware, NAT or host-only | guest network | -; where it is refused (macOS), `interface:<adapter>` |
  | Docker Desktop (`host.docker.internal`) | `127.0.0.1` | - |
  | rootless Docker or Podman on Linux | the host's own address (the bridge is not on the host) | - |
  | Docker or Podman on Linux, bridge network | guest network, e.g. `172.17.0.1` (Docker: `--add-host=host.docker.internal:host-gateway`) | -; for a bridge with a name of its own, `interface:<name>` |
  | Docker or Podman, host network | `127.0.0.1` | - |
  | libvirt, LXC, LXD, Incus, their own bridges | guest network | -; for a bridge with a name of its own, `interface:<name>` |
  | any product, bridged onto the LAN (WSL 2 bridged, Hyper-V external switch) | the host's LAN address | the guest's address, or a token |
  | Docker macvlan or ipvlan, macvtap | such a guest does not reach its own host over that network: give it a second one | |

  | Server in | Caller | Listen on | `ZALO_MCP_LOCAL_PEERS` |
  |---|---|---|---|
  | WSL 2 | Windows, `http://localhost:3847` | `127.0.0.1` | - |
  | WSL 2, NAT | Windows, the WSL address | the guest's own address | `gateway` |
  | a container, port published | its host | `0.0.0.0` | `gateway`, or the address the log names (Docker Desktop, rootless) |
  | a container | another container of its network | `0.0.0.0` | a token (recommended), or `interface:eth0` |
  | a container on the host network | its host, `localhost` | `127.0.0.1` | -; never `gateway`, which is the LAN's router there |
  | a VirtualBox or QEMU NAT guest, port forwarded | its host | `0.0.0.0` | `gateway`, or `10.0.2.2` |
  | a VMware NAT guest | its host | the guest's own address | the host's address on VMnet8, usually ending in `.1` (the gateway is `.2`) |
  | a host-only or Hyper-V internal guest | its host | the guest's own address | the host's address on that network (VirtualBox: `192.168.56.1` by default) |
  | a bridged guest | its host | the guest's own address | the host's LAN address, or a token |

- An address of a guest network exists only while that network is up (WSL's appears when WSL runs, and can change), and a server that listens on it no longer answers on `127.0.0.1`.
- `gateway` is read on Linux only: in a Windows or macOS guest name the address.
- **Publish or forward the port on the host's loopback only** (`docker run -p 127.0.0.1:3847:3847 …`, `127.0.0.1` as the rule's host address): through a port open to every address the whole LAN can arrive under the address you named, and the server cannot tell. Rootless Podman before 3.0.1 passed such callers on as `127.0.0.1`: update it. Naming a network that is also bridged to the LAN lets the LAN in: use a token there.
- Use [`env/crm-backend.env`](config-samples/env/crm-backend.env) as the starting point and remove the webhook lines if you do not need them.

### 3.3 LAN · AI agents and a CRM on other machines

```bash
zalo-agent --env-file /etc/zalo-mcp/lan.env mcp start --account 1000000000000000001
```

- Files: [`env/lan-server.env`](config-samples/env/lan-server.env) and, if you want one, [`mcp-config/lan.json`](config-samples/mcp-config/lan.json).
- Bind to the LAN address (`ZALO_MCP_HOST=192.168.1.20`), not `0.0.0.0` on a multi-homed host. **The token is mandatory**: without one the server answers its own machine only, and the others get `403`.
- Firewall the port to the subnet as well (`ufw allow from 192.168.1.0/24 to any port 3847`).
- HTTP on a trusted LAN is acceptable; if the LAN is shared, add TLS with `ZALO_MCP_TLS_CERT` / `ZALO_MCP_TLS_KEY` (a certificate from your own CA or `mkcert`).
- A client uses `http://192.168.1.20:3847/mcp` with `Authorization: Bearer <token>`.

### 3.4 Internet · AI agents (claude.ai connectors, remote agents)

Keep the engine on loopback and put a TLS reverse proxy in front of it.

- Files: [`env/internet-server.env`](config-samples/env/internet-server.env), [`mcp-config/internet.json`](config-samples/mcp-config/internet.json), and one proxy sample: [`proxy/Caddyfile.internet`](config-samples/proxy/Caddyfile.internet) or [`proxy/nginx.internet.conf`](config-samples/proxy/nginx.internet.conf).
- The proxy must not buffer responses and must allow reads of at least 310 s: `/events/wait` holds a request for up to 300 s. Both samples are tested for it.
- **Authentication:** a bearer token for scripts and backends; OAuth 2.1 for remote connectors that insist on it (below). Set `ZALO_MCP_PUBLIC_URL` (or `publicUrl`) to the public `https://` address: the OAuth issuer, the MCP endpoint and every link to a one-time page are built from it. Without it the links use the server's own address, and the OAuth metadata and the `WWW-Authenticate` header are built from the request's `Host` header (`X-Forwarded-Host` / `X-Forwarded-Proto` only from a proxy in `trustedProxies`); with OAuth on and the server listening off loopback, it refuses to start without one. (`ZALO_MCP_ISSUER_URL`, `--issuer-url` and `oauth.issuerUrl` are its deprecated 2.x names and still work.)
- **Files from remote agents.** A remote caller cannot pass a path: it sends `{data, name}` (small files), `{url}` (the server downloads it, public addresses only) or `{fileId}`. `zalo_file` `upload_begin` returns a one-time `<publicUrl>/zalo/files/u/<token>` to `PUT` the file to, with no token; a client holding the bearer can `POST <publicUrl>/zalo/files?name=<file>`, or send a large file in parts of about 8 MB that go on after a lost connection (`/zalo/files/parts`, see `skills/zalo-cli/references/mcp-tools.md`). Let the proxy pass request bodies up to `uploads.maxBytes` (the account's Zalo file limit, 1 GB on current settings) on `/zalo/files` and up to about 4/3 of `uploads.inlineMaxBytes` plus 1 MB (15 MB with the defaults) on the MCP endpoint, and give uploads the same read timeout as `/events/wait`. A path a remote caller passes is refused with what to send instead, unless it lies under `uploads.localPathRoots`.
- Native HTTPS (`--cert` / `--key`) without a proxy works, but the engine **also tries to listen on port 443** next to your port. Prefer the proxy.
- Add what the engine does not have: an IP allow-list at the proxy, and a log that never records the `Authorization` header. The engine limits only the OAuth endpoints' request rate. With a token the server answers most origins with `Access-Control-Allow-Origin: *` (not a `/register` answer carrying a client secret); strip or replace the header at the proxy if browsers should not call it.

#### OAuth for remote connectors (Claude.ai, Claude Desktop, Gemini)

OAuth is **off unless you turn it on** (since 3.0.1): a server with only `--auth` / `ZALO_MCP_AUTH_TOKEN` serves bearer tokens and answers `404` on every OAuth route, the discovery documents included. It is on when a client is configured (`ZALO_MCP_OAUTH_CLIENT_SECRET`, `oauth.redirectUris`, or an `oauth.clients[]` entry) or dynamic registration is.

**Before the first connection**

1. The public address: `ZALO_MCP_PUBLIC_URL=https://zalo.example.com`. It is the issuer, and the MCP endpoint is `<publicUrl>/mcp`. A base path works (`https://zalo.example.com/a/<ownId>`): the server also answers the path-inserted discovery URLs (`/.well-known/oauth-authorization-server/a/<ownId>`), and the multi-account Caddyfile (`fleet generate --domain`) routes them from the host root to the account.
2. A server secret to sign tokens with: the bearer token (`ZALO_MCP_AUTH_TOKEN`), else the first client secret. The signing key is derived from it per account, so a token of one account is refused by another. Changing it signs every OAuth client out.
3. A confirmation password: `zalo-agent mcp approver set --account <ownId>`. Every connection opens a one-time page on this server in the browser of the person connecting; it shows which client asks and where it returns, and asks for this password (with `approval.secret: "pin"`, the hidden-chat PIN instead). Only after **Approve** does the client get a code. With no confirmation secret set, `/authorize` refuses and says so.

**Static client or dynamic registration**

- **A static client** (recommended): you pick its id and secret, give both to the connector, and list the connector's callback URL. One client: `ZALO_MCP_OAUTH_CLIENT_ID`, `ZALO_MCP_OAUTH_CLIENT_SECRET`, `ZALO_MCP_OAUTH_REDIRECT_URIS`. More: `oauth.clients[]` in `mcp-config.json`, `{clientId, clientSecret, redirectUris}` each. A secret authenticates its own client at `/token` and nothing else: it is not a bearer token for `/mcp` (`oauth.secretsAsBearer: true` restores that 3.0.0 behavior). A client with `redirectUris` and no secret is a public client.
- **Dynamic registration** (`ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION=true`): a connector registers itself at `/register` (RFC 7591) and gets a client of its own, public unless it asks for a secret, which is random per client and kept only as a hash. `redirect_uris` are required. At most 100 clients (one never used is dropped after a day when the list is full) and 10 registrations an hour per address; registrations survive a restart. Every connection still needs your approval.
- Redirect URIs match exactly. Only `https`, or `http` on `127.0.0.1`, `[::1]` or `localhost`, where any port matches (RFC 8252). `javascript:`, custom schemes and `http` elsewhere are refused.

**Claude.ai custom connector, and Claude Desktop** (Claude Desktop uses the connectors of your Claude account):

1. On the server: `ZALO_MCP_OAUTH_CLIENT_ID=zalo-connector`, `ZALO_MCP_OAUTH_CLIENT_SECRET=<openssl rand -hex 20>`, `ZALO_MCP_OAUTH_REDIRECT_URIS=https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback`; restart.
2. In Claude: Settings → Connectors → Add custom connector. URL `https://zalo.example.com/mcp`; under Advanced settings, the OAuth Client ID and Client Secret above. (With dynamic registration on, leave both empty.)
3. Connect. A tab opens this server's approve page: type the confirmation password, Approve. Claude returns to the chat connected.

**Gemini** (Gemini Enterprise custom MCP connectors, Connected Apps):

1. On the server, a client for Gemini with the callback its setup form shows (Google's is `https://vertexaisearch.cloud.google.com/oauth-redirect`), e.g. in `oauth.clients[]`: `{"clientId": "gemini", "clientSecret": "<random>", "redirectUris": ["https://vertexaisearch.cloud.google.com/oauth-redirect"]}`.
2. In Gemini's form: the MCP URL `https://zalo.example.com/mcp`, authorization URL `https://zalo.example.com/authorize`, token URL `https://zalo.example.com/token`, the client id and secret, scope `mcp:tools` (or `ACCESS_VIEW_MANAGE_MCP_CONTENT` if it asks for that one).
3. Authorize: the approve page opens; type the confirmation password, Approve.

**Protocol.** Authorization code with PKCE `S256` only (`plain` and a missing challenge are refused); `redirect_uri` again at `/token`; `iss` in the authorization response (RFC 9207); an optional `resource` (RFC 8707) must be `<publicUrl>/mcp`. Scopes: `mcp:tools`, `offline_access`, `ACCESS_VIEW_MANAGE_MCP_CONTENT`; each grants this account's tools, there is no narrower scope. `client_credentials` serves a confidential client acting for itself (a backend). Routes: `/.well-known/oauth-protected-resource[/mcp]`, `/.well-known/oauth-authorization-server`, `/authorize`, `/token`, `/register` (when on), `/revoke`. There is no OpenID Connect (`/.well-known/openid-configuration` is `404`). `/register`, `/authorize`, `/token` and `/revoke` are rate limited per client address (`429` with `Retry-After`).

**Token lifetimes and revoking.** An access token lasts 1 hour (`oauth.accessTokenTtl`) and carries its issuer and audience, both checked. A refresh token lasts 30 days from its last use (`oauth.refreshTokenTtl`) and rotates on every refresh; one used twice revokes that whole connection, and the connector must be authorized again. To end a connection: `POST /revoke` (RFC 7009) with the token and the client's credentials; or remove the client from the configuration and restart (its tokens stop working at once); or, with the server stopped, delete `<account folder>/oauth-state.json` (every OAuth connection and registration). That file (`0600`) keeps the registered clients and one record per connection, with hashes only; authorization codes live in memory and do not survive a restart.

**Upgrading from 3.0.0.** `--auth` alone no longer turns OAuth on, and the OAuth client secret no longer defaults to it: set `ZALO_MCP_OAUTH_CLIENT_SECRET` (and its redirect URIs) to keep a connector. Dynamic registration is off by default. A client secret is no longer a bearer token. Tokens issued by 3.0.0 are not accepted: every connector authorizes again, through the approve page.

### 3.5 Backend for a CRM

A CRM needs three things from an account: to **hear** new messages, to **send**, and to **catch up** after its own downtime. They are three different mechanisms.

**Hear: push by webhook.** Files: [`env/crm-backend.env`](config-samples/env/crm-backend.env), [`mcp-config/crm-backend.json`](config-samples/mcp-config/crm-backend.json).

- `mcp start` posts `{event: "message", accountId, msgId, threadId, threadType, senderId, senderName, text, timestamp, type, attachment, replyTo}` for each message that passes `watchThreads`. `listen -w` posts a different, richer shape (`{accountId, event, msgId, threadId, type, isSelf, uidFrom, dName, msgType, content, …}`) and also friend, group, reaction and read events. Pick one per account.
- Every delivery carries `Authorization: Bearer <secret>` and `X-Zalo-Signature: sha256=<hex HMAC-SHA256 of the raw body>`. Verify the signature over the **raw** bytes: [`clients/crm-webhook-receiver.mjs`](config-samples/clients/crm-webhook-receiver.mjs) (Node) and [`clients/crm_webhook_receiver.py`](config-samples/clients/crm_webhook_receiver.py) (Python) do.
- **Live events first.** A message brought back after a drop (the self-heal's catch-up, gap recovery, a Zalo Bot's messages held while the account was open elsewhere) carries `recovered: true` beside `catchUp: true`, with its original `timestamp`, and waits in a second lane of the outbox that is sent only while no live event waits: a backlog of thousands of old messages never holds a new one back. Both lanes survive a restart; `mcp webhook status` counts the recovered ones (`pendingRecovered`).
- **Delivery is durable, ordered and at least once.** Each event is written to `webhook-outbox.db` in the account directory before anything sends it, so a receiver that is down, slow (a POST has 10 seconds) or answering anything but 2xx costs a backlog, not messages: the sender retries with waits of 1 s doubling to 30 s (never longer, so a backlog starts leaving within half a minute of the receiver coming back), holds everything behind a failing event so order is kept, and carries on after a restart or crash. A payload the receiver refuses as malformed (400, 413, 422) is parked as a **dead letter**, and so is any event still undelivered after `ZALO_WEBHOOK_MAX_AGE` (24 h). Watch it with `zalo-agent mcp webhook status`, look with `mcp webhook list --dead`, and put events back with `mcp webhook retry`.
- **Acknowledge with 2xx at once, do the work afterwards, and de-duplicate on the message id.** At least once means a message can arrive twice (a crash after your reply, before the sender noted it). Every POST has `X-Zalo-Attempt`, and `X-Zalo-Delivery: <first>-<last>` (outbox numbers).
- **Batching.** With `ZALO_WEBHOOK_BATCH_SIZE=10` up to ten queued events go in one POST as `{"event":"batch","accountId":…,"count":N,"events":[…]}`, signed over the whole body; a lone event is still the plain payload. The sample receivers handle both. Turn it on when a backlog or many accounts make one POST per message too many.
- **System events** go through the same webhook (ids and counts only, never a name): `account_state` (the account's state: `stopped`, `idle`, `connecting`, `connected`, `kicked`, `yielded`, `login_needed`, `signed_out`, `locked`, `client_check_required`, `maintenance`; see [on-demand presence](#users-the-always-on-cap-and-on-demand-presence)), `storage_quota` ([quotas](#storage-quotas-and-retention)), `group_gone` ([leaving a group](#leaving-a-group-groupsonleave)), `conversation_gone` (a conversation deleted, a group disbanded, left or removed from: `{event, accountId, threadId, threadType, reason, at}`, [same section](#leaving-a-group-groupsonleave)), `own_moved` (with `webhookOwnMoved` on: one of the account's own messages was stored or recalled), `queue_overflow` (Zalo dropped part of the offline queue: `{event, accountId, fromTs, toTs, queues, direct, groups, pending, command}`; group messages are read back from the groups' cloud store, a 1-1 gap stays pending with the `sync --from` command that restores it), `session_expiring` (the saved login ends by itself about 90 days after its QR login, and nothing renews it: `{event, accountId, expiresAt, daysLeft, expired, threshold, command, at}`, once per threshold crossed, 14, 7, 3 and 1 days left and `threshold: 0` once ended, remembered across restarts; renew with a QR login, `zalo-agent --account <id> login` then a restart, or the fleet controller's QR add, which keeps the device id; once it has ended `account_state` `signed_out` follows; with a `publicUrl`, from 7 days before the end it carries a one-time renewal link, `renewUrl` with `renewExpiresAt`, and goes out again with each new link, see [renewing the saved login](#renewing-the-saved-login-sessionrenew)), `session_renewed` (the phone renewed the login through that link and the server uses it now: `{event, accountId, expiresAt, daysLeft, deviceKept, at}`), `login_notice` (something about the sign-in the owner should know while the session goes on: `{event, accountId, code, text, at}`; `code` `CLIENT_CHECK_ENFORCED`: Zalo turned on a check at sign-in that this client cannot pass, `CLIENT_CHECK_CHANGED`: another setting of that check changed (both with `changes`: `[{setting, from, to}]`), `DEVICE_REMOVED`: this device left the account's trusted devices, `PRIMARY_DEVICE_CHANGED`: the account's phone is another one; nothing is signed out) and, with `approval.deliver: "webhook"`, `approval_requested`. A message that arrives while the socket is parked is delivered on the next connect with `catchUp: true`. Route on `event` and ignore one you do not know.

**Hear: pull.** `GET /events/wait?timeout=55&since=<cursor>` returns every message already waiting in the buffer (`&limit=<n>` caps how many), or `{"status":"timeout"}`, with a cursor to resume from. The reply has `messages` (in order), `count`, `hasMore` and `cursor`, the **last** message's, so `since=<cursor>` continues exactly where the batch ended; `message` is the first. **Breaking in 3.0.0:** the default was one message per call; a client that reads only `message` and continues from `cursor` now skips the rest of the batch: read `messages`, or send `limit=1`. With a `limit`, drain a backlog by calling again at once while `hasMore` is true; `settle=200` (ms, at most 5000) waits that long after the first message so a burst lands in one reply. The same `limit` and `settleMs` exist on the `zalo_wait_for_message` tool and as `mcp wait --limit --settle`. The buffer behind it holds up to `limits.bufferMaxSize` messages per thread for `limits.bufferMaxAge` (the CRM sample raises both to 2,000 and 6 h). Past that, read the cache with `zalo_get_history` / `zalo_get_messages`.

**Send.** A JSON-RPC call to `POST /mcp`: [`clients/crm-send-message.sh`](config-samples/clients/crm-send-message.sh). Send `Accept: application/json, text/event-stream` (without both the server answers 406); the reply is one SSE `data:` line, and a successful send returns `{"success":true,"msgId":…,"cliMsgId":…,"threadType":…}`. `threadId` is a user id for a direct message or a group id for a group. Each `/mcp` request builds a fresh server with all 39 tools, which costs a few milliseconds of CPU: fine for a CRM, and the reason one account tops out at roughly 60–170 requests/s (see [`docs/deployment.md`](deployment.md) §1.4).

**Catch up.** After downtime, ask for what was missed: `zalo_get_history` per thread, or `zalo-agent sync --from <date>` (which can ask the owner's phone to confirm).

**Hidden chats and the secure input page.** The account's hidden chats are left out of everything a CRM reads (`hiddenChats: "exclude"`); `contentless` sends a webhook event `{event: "message", hidden: true, accountId}` with no thread id or content, the unread dot Zalo shows. Anything a person must type or approve (the hidden-chat PIN, a `confirmMode: "human"` approval) is a one-time page on the server's own port, `/zalo/secure/<token>`: the tool reply carries `secureUrl`, `ticketExpiresAt` (5 minutes) and `retryWith.ticket`; the CRM shows the link to the account owner and repeats the call with `ticket` once they are done. Route `/zalo/secure/` through the same proxy as `/mcp` and set `publicUrl` to its public address (links are never built from a request's `Host` header). The page needs no bearer token (its token is the key), sends `Cache-Control: no-store`, loads nothing from elsewhere, and its token is masked in the request log. See [`docs/deployment.md`](deployment.md) §5.6.

**Approvals in the CRM's own UI.** With `approval.deliver: "webhook"` the link never goes through the agent: the server POSTs `{event: "approval_requested", accountId, kind, action, wouldDo, target, secureUrl, expiresAt, approverSecret}` to the webhook (queued and signed like a message event), the CRM shows `wouldDo` and the link to a person, and the tool result carries only `{confirmationRequired or pinRequired: true, approvalPending: true, ticket, ticketExpiresAt, deliveredTo: "webhook"}`. The CRM repeats the call with that `ticket` once the person is done; the ticket is not the page's token, so nothing in the result opens the page. Where the link must go through the agent, set a confirmation password (`zalo-agent mcp approver set`) or `approval.secret: "pin"`, so the page asks for something only the person knows.

### 3.6 Many accounts

One account is one process, one WebSocket, one SQLite file and one port: there is no multi-account mode inside a process. Run one **systemd instance per account** with its own env file:

- [`systemd/zalo-mcp@.service`](config-samples/systemd/zalo-mcp@.service): the instance name is the account id; the token and port come from `/etc/zalo-mcp/accounts/<id>.env`, so nothing secret is on the command line. Instances spread their start-up inside the daemon (`ZALO_START_JITTER=30` in `common.env`: every start logs in and loads the account's lists; a fleet starting together is its heaviest moment) and each is capped at 600 MB (an idle one is about 100 MB). Its only `ReadWritePaths` is the service user's config dir; the key provider's passphrase comes from the drop-in [`systemd/credentials.conf`](config-samples/systemd/credentials.conf) (`LoadCredentialEncrypted=`).
- [`systemd/common.env`](config-samples/systemd/common.env) for what the units share (read by the units only: no paths in it), [`env/account.env`](config-samples/env/account.env) per account (its token, port and `ZALO_MCP_PUBLIC_URL`), and [`systemd/home.env`](config-samples/systemd/home.env), the service user's `~/.zalo-agent-cli/.env`: every command reads it, so the machine paths (`ZALO_DATA_DIR`, `ZALO_MEDIA_DIR`) go there and a CLI run by hand opens the same files as the units.
- [`systemd/za`](config-samples/systemd/za): runs the CLI as the service user, with the units' home, `common.env` and credential; [`systemd/zalo-fleet-check.*`](config-samples/systemd/zalo-fleet-check.service) (`fleet status --check` every 5 minutes) and [`systemd/zalo-backup.*`](config-samples/systemd/zalo-backup.service) (nightly `db backup`); [`systemd/zalo-policy-audit.logrotate`](config-samples/systemd/zalo-policy-audit.logrotate).
- [`systemd/zalo-mcp-purge.service`](config-samples/systemd/zalo-mcp-purge.service) and [`systemd/zalo-mcp-purge.timer`](config-samples/systemd/zalo-mcp-purge.timer): `fleet purge --yes` every hour, so an account whose daemon is stopped still has its quota and retention purge (under its `daemon.lock`), and a daemon whose own timer is behind is asked to run it.
- **`zalo-agent fleet generate --out <dir>`** writes all of the above for the accounts named, or every registered one (units, timers, env files with a generated token each, `storage.json`, the drop-in, `za`, port table, and with `--domain` the Caddyfile and each account's public URL), and prints the install steps; `fleet status` shows every daemon in one table, `fleet start` / `restart` bring them up in shuffled batches, and `fleet restart --unhealthy` restarts only the ones that are down (see [`docs/deployment.md`](deployment.md) §4.8).
- **`zalo-agent fleet serve`** is the fleet controller for a CRM or console: one admin API per host (`/zalo/admin/accounts`: list, each with the account's own Zalo `name` and `phone` as its daemon last read them, start, stop, restart, presence wake/park/resume, a guarded logout and removal, the QR add of a new account, account jobs (`/zalo/admin/accounts/<ownId>/jobs`: a sync, a media download, a purge, a zCloud key request, run as this CLI; a sync takes `force` and `stages`, a media download `retryDead`, `allHistory` and `fromZcloud` (3.17.0): [fleet.md](../skills/zalo-cli/references/fleet.md)), an SSE stream of `account_state` at `GET /zalo/admin/events`), behind the admin credential only, on `ZALO_FLEET_CONTROLLER_PORT` (default 3899), with `ZALO_FLEET_SUPERVISOR`, `ZALO_FLEET_DOMAIN`, `ZALO_FLEET_ACCOUNTS_DIR`, `ZALO_FLEET_QR_FLOWS`, `ZALO_FLEET_JOBS` and `ZALO_FLEET_WEBHOOK[_SECRET]` from the table above; sample unit [`systemd/zalo-fleet-controller.service`](config-samples/systemd/zalo-fleet-controller.service). Under on-demand presence, `ZALO_CONNECT_SLOTS` (the samples set 16) keeps many accounts from waking at once.
- A port plan, e.g. `3900 + n`, kept in one table (`fleet ports` keeps it for you). Behind one hostname: [`proxy/Caddyfile.multi-account`](config-samples/proxy/Caddyfile.multi-account) routes `/a/<ownId>/…` to the right port; use bearer tokens, one per account.
- Give each account **its own proxy** at login (`zalo-agent login --proxy …`) and its own device fingerprint (automatic): hundreds of accounts from one address is what gets accounts banned.
- Shared settings in `mcp-config.json`, per-account differences in its `accounts` block ([`mcp-config/multi-account.json`](config-samples/mcp-config/multi-account.json)).
- Read §1.4 and §3 of [`docs/deployment.md`](deployment.md) before going past a few dozen accounts.
- Whole sets per use case (desktop, LAN, VPS, CRM, SaaS), each with a README: [`config-samples/use-cases/`](config-samples/use-cases/).

---

## 4. Checklist before exposing a port

| Check | Why |
|---|---|
| a token is set (`ZALO_MCP_AUTH_TOKEN`), 32+ random bytes | with none, the server serves its own machine only (`403` for everyone else), and every local program can use the account |
| the token is in an env file at `0600`, not in a flag | a flag shows in `ps` and `/proc/<pid>/cmdline`; the daemon's own log line masks it, `ps` does not |
| `ZALO_MCP_HOST` is `127.0.0.1` behind a proxy, a specific LAN address otherwise | `0.0.0.0` listens on every interface, including a public one |
| TLS terminates at the proxy, or `--cert`/`--key` are set | a bearer token over plain HTTP is readable on the wire |
| the proxy does not log `Authorization` and does not buffer `/events/wait` | tokens in logs; long-polls cut at the proxy's timeout |
| `GET /health` and `GET /ready` are the only unauthenticated routes | they say whether the process answers and whether it can serve the account (`/ready` is 200 while the socket is connected or parked, 503 while it is down, yielded or signed out), nothing about the account itself. `/status` and `/metrics` are behind the token: do not publish them through the proxy |
| one process per account, never two for the same account, and no browser login for an account a server holds | a second session of the same login closes the first (code 3000); a QR login into Zalo in a browser revokes the server's login (`signed_out`). The phone and the Zalo desktop app are fine |

## 5. Verify a setup

```bash
# up, and the token is enforced (expect 200, 401, 401):
curl -s -o /dev/null -w '%{http_code}\n' http://HOST:PORT/health
# the account can be served (200 connected or parked; 503 down, yielded or signed out), and the detail is behind the token:
curl -s -o /dev/null -w '%{http_code}\n' http://HOST:PORT/ready
curl -s -H "Authorization: Bearer $TOKEN" http://HOST:PORT/status | head -c 400
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://HOST:PORT/mcp
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://HOST:PORT/mcp -H 'Authorization: Bearer wrong'

# the tools are served (expect 39 names):
curl -s http://HOST:PORT/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | grep -o '"name":"zalo_[a-z_]*"' | wc -l

# the daemon, its log and its socket:
zalo-agent mcp start --account 1000000000000000001 --status
tail -f ~/.zalo-agent-cli/accounts/1000000000000000001/daemon.log   # when started with -d
```

## Notes

- Claude's custom connector form has cut a 64-character client secret short (the token request then fails with `invalid_client`): keep `ZALO_MCP_OAUTH_CLIENT_SECRET` at 40 characters or fewer, e.g. `openssl rand -hex 20`.
