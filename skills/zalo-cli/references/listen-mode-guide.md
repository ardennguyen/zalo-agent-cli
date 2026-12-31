# Listen Mode — Real-Time Event Monitoring

WebSocket-based event listener for one account. In the foreground (printing to stdout) it keeps the socket connected and reconnects after a drop; as a background daemon (`-d`) it runs **on-demand** by default since 3.0: it parks the socket when nothing needs it and catches up from Zalo's offline queue on the next connect (see "On-demand in the background" below). Neither retries a kick or a revoked login.

## Usage
```bash
zalo-agent listen                                          # Default: all event types (message,friend,group,reaction,read)
zalo-agent listen -d                                       # Start detached in background (logs to <accountDir>/daemon.log)
zalo-agent listen --status                                 # Check background daemon status (PID, channel port, log path)
zalo-agent listen --stop                                   # Stop background daemon gracefully
zalo-agent listen --filter user --no-self                  # DM only, no self
zalo-agent listen --filter group                           # Groups only
zalo-agent listen --events message,friend                  # Narrow output to messages + friends only
zalo-agent listen --auto-accept                            # Auto-accept friend requests
```

## Options
| Flag | Description | Default |
|------|-------------|---------|
| `--account <id>` | Full registered numeric account ID, pinned across startup/reconnect/retry; does not switch global active | Active at startup, then pinned |
| `-e, --events <types>` | message,friend,group,reaction,read (opt-in extras: `typing`, `upload`, `catalog`, `reminder`, `devices`, `online`, `settings`) | message,friend,group,reaction,read |
| `-f, --filter <type>` | user, group, all | all |
| `-w, --webhook <url>` | POST events as JSON to URL | — |
| `--webhook-secret <secret>` | Sign webhook POSTs (`Authorization: Bearer` + `X-Zalo-Signature: sha256=<hmac>`, or `ZALO_WEBHOOK_SECRET[_<ownId>]`; the flag wins and an empty flag is refused; prefer the environment variable, since a flag is visible in the process list) | — |
| `--no-self` | Hide your own messages from the OUTPUT (they are still cached) | false |
| `--auto-accept` | Auto-accept friend requests | false |
| `--save <dir>` | Save as JSONL (1 file/thread) | — |
| `--no-delivered-receipts` | Do not acknowledge received messages and reactions as delivered (as Zalo does; seen receipts are never sent) | receipts on |
| `--no-self-heal` | Do not pull what a dropped or parked socket missed from Zalo's offline queue. **Refused with on-demand presence** (the catch-up is how a parked window comes back) | self-heal on |
| `--log-level <level>` | `error`, `warn`, `info` or `debug` for `daemon.log` (stderr in the foreground); env `ZALO_LOG_LEVEL[_<ownId>]`, plus `ZALO_LOG_FORMAT=json`, `ZALO_LOG_MAX_SIZE` (50m), `ZALO_LOG_KEEP` (3) | info |
| `--include-hidden` | Show events of hidden conversations too: asks for the hidden-chat PIN at start (foreground only) | hidden left out |
| `--hidden-contentless` | Report an event in a hidden conversation as `{event, hidden: true}`, with no thread id or content | — |
| `--pin-stdin` | Read the PIN for `--include-hidden` from standard input (never an argument) | — |
| `-d, --daemon` | Run detached in background (`<accountDir>/daemon.log`); on-demand presence by default | false |
| `--stop` | Gracefully stop the running background daemon | false |
| `--status` | Show background daemon status for this account | false |

> The default for `-e/--events` is `message,friend,group,reaction,read` (all five event types). Pass `-e` with a subset (e.g., `-e message,friend`) to narrow what is printed/forwarded.
>
> **Your own messages are captured.** With `selfListen` off, the listener would drop every event your account authored — from your phone, from Zalo in a browser, from this CLI — before any handler runs. The CLI turns it on, so the cache holds both sides of a conversation instead of only what other people said. `--no-self` hides them from stdout/webhook/JSONL; it does not keep them out of `zalo.db`.
>
> `--events` controls what you **see** (stdout, JSONL, webhook), not what is **stored**. Reactions, recalls, delivery receipts, board changes, read state reported by your other devices and "you left this group" are written to `zalo.db` on every run, because none of them can be recovered afterwards — the mobile sync payload has no reaction field at all. Earlier builds gated the writes too, so a filtered `zalo-agent listen` silently discarded reactions it saw.

## Side Effects (always on)

Account selection: [English](https://github.com/ardennguyen/zalo-agent-cli/blob/main/docs/account-pinning.md) / [Tiếng Việt](https://github.com/ardennguyen/zalo-agent-cli/blob/main/docs/account-pinning.vi.md). Run one process per account; there is no automatic listen-all mode.

`listen` is not read-only. On every run it also:

- **Writes to the local SQLite cache** — every received message is inserted into `~/.zalo-agent-cli/accounts/<ownId>/zalo.db`, which is encrypted at rest since 3.0 (SQLCipher, each row with a MAC; open it only through `zalo-agent db query|export|backup|verify`, not `sqlite3`) (tables: `messages`, `threads`, `contacts`, `reactions`, `board_items`, `reminders`, `cloud_items`, `conv_state`, `sync_state`, `sync_gaps`). This is what makes `zalo-agent msg history <id>` fast and able to return more than the ~20 messages the Zalo API hands back. Writes go through the same `core/live-store.js` a running mobile sync uses, so a row captured live is byte-for-byte the row a restore would have written — including the shared type vocabulary (`photo`, not `chat.photo`).
- **Applies both kinds of removal** — Zalo has two, they arrive on different channels, and both are applied to the message they name rather than stored as new ones:

  | | Zalo | Arrives as | Names its target by |
  |---|---|---|---|
  | Recall for everyone | *Thu hồi* (`msg undo`) | the `undo` event | `content.globalMsgId`, else `content.cliMsgId` |
  | Delete for me only | *Xoá ở phía tôi* (`msg delete`) | a `message` event with `msgType: chat.delete` | `content[0].globalDelMsgId`, else `clientDelMsgId` |
  | Deleted for everyone by a group's owner or admin | `msg delete --everyone` | the same `message` event, its entry with `actionType: 1` | the same |

  A message deleted for me only goes from the cache, as Zalo removes it. The other two become the tombstone the phone itself keeps (`type = deleted`, `text = [deleted]`), the kind is recorded in `raw_data.removedAs` (`recall`, or `delete-for-everyone` with `removedBy`), and `originalType` records what was removed — mirroring the phone's `params.original_type`. `cliMsgId` is preserved, because `msg delete`, `msg undo` and `conv delete` all need it. **Downloaded media goes with the message**: `has_attachment` is cleared, `mediaPrunedAt` is set so no later `sync-media` re-fetches it, and the local file is deleted — the phone strips every CDN reference from a removed message, so keeping our copy would mean holding the one thing that was withdrawn.
- **Records the state that only exists here** — a reaction (`reactions`, keyed on `(msgId, userId, icon)`: Zalo **accumulates**, so one person holding three different icons on one message is three reactions and all three are displayed. A reaction is named by `content.rMsg[].gMsgID`, not by the event's own `msgId`, which identifies the notification. Existing reactions are **retrievable** with `zalo-agent sync-reactions` (socket cmd 610/611, the channel Zalo asks on every connect) — a transfer sync cannot restore them, but the socket can. Un-reacting is **all-or-nothing** — the frame is `rIcon: ""` with `rType: -1`, a sentinel rather than a type, and the app offers no way to drop one of several icons — so a removal clears that person's reactions on that message), a delivery/read receipt (`msgStatus`, forward-only: a late "delivered" cannot undo a "seen"), a board change (flags the conversation for the next `sync-boards`), and leaving, being removed or blocked from a group (`threads.leftAt` and `goneReason`): by default its local history is then **deleted at once**, as Zalo does (`groups.onLeave: "keep"` keeps it, flagged gone), a `group_gone` event is printed and sent, and the group's later events are ignored until a `join` naming the account.
- **Keeps read state in step with your other devices** — when the account reads a conversation anywhere (the phone, Zalo in a browser, `conv read`), Zalo reports it on the socket as a `clearUnreads` row naming the conversation and the newest message read: on cmd 504 (1-1) or 524 (group), and as a field of every chat envelope and offline-queue page. The listener stores it as the conversation's read watermark, `conv_state.lastReadMsgId` / `lastReadTs`, which only moves forward — the same read is reported more than once, and an offline page can arrive after a newer push. A row reporting a folder or the message-request box as seen is not a conversation read and is skipped. An unread mark set or cleared on another device (the cmd 601 `mark_unread` control) updates `conv_state.unreadMarked`. `--events read` prints both, as `read` and `unread_mark` events, each naming the socket `cmd` that carried it.
- **Does not rename your conversations** — a live message carries the *sender's* display name, which is not the conversation's name. A group has exactly one name and no message carries it, so the listener leaves naming to `sync` / `sync-mobile` / `sync-boards` (which read it from `getGroupInfo`) and to the MCP server's thread index. It only fills a name in when the two genuinely coincide: a 1-1 message written by the contact that 1-1 is with. A deliberate alias is never overwritten.
- **Auto-downloads media** — attachments land in `~/.zalo-agent-cli/accounts/<ownId>/media/<threadId>/<date>-<HH-mm>_<msgIdTail>_<kind>.<ext>`, fetched by the same downloader `sync-media` uses (per-request deadline, one expired-link renewal attempt, backoff on throttling) and recorded in the row's `localPath`. `listen`, `msg history`, `mcp start` and every sync command share one folder per conversation. Since 3.0 each file is sealed on disk (encrypted with the account's key); `zalo-agent msg media <msgId>` writes out a readable copy. Media downloaded by 2.x is sealed by a background job of the daemon, which hands the event loop back between files.
- **Keeps the cloud queue current, and names what it cannot handle** — when the server sends cmd 621 ("your cloud queue may be stale") it walks the zCloud queue from its saved place, within bounds and only after a person has run `sync-cloud` once (see `sync-cloud` in the command reference; it never acknowledges anything). Control actions the server pushes (`602`, and unhandled `601` controls) and socket commands that nobody handles (`cmd/<cmd>_<subCmd>`) are named once in `unknown-acts.json` in the account directory: the `act_type/act`, when first and last seen, how often, and the key names (never the values) of its data. `mcp start` does both identically. On every connect it also replays the control events it missed while it was away (group and friend events, unread marks set on another device, transcripts), from the saved control cursors and only when it has one, through the same handlers as a live push (the control queues `603_0` and `603_1`, with `--no-self-heal` turning it off like the rest of the catch-up); it does not pull the end-to-end encryption queues (`515`, `517`, `518`), which need a Signal stack. The same listener keeps the text of a voice message Zalo transcribed (`write run voice-to-text` asks; the text arrives as a control push) in `voice-text.json` in the account directory, for `read run voice-transcript`, and warns in `--status` when the saved login is within 14 days of its end.
- **Follows the changes made on another device** (cmd 601 controls) — a DM reminder created or edited elsewhere is written to the cached reminders as `sync-boards` would write it, and one deleted elsewhere is removed (the row `sync-boards` stored), whatever `--events` says; a change to the account's linked-device list is logged to stderr every time (`account devices` shows the list); a product catalog change is only reported, since nothing caches the catalog. `--events catalog,reminder,devices` prints them as `catalog_changed`, `reminder_created`, `reminder_updated`, `reminder_removed` and `devices_changed`. `mcp start` stores, removes and logs the same, and prints nothing. Your own settings changed on another device (the 601 `my_settings` control) print as `settings_changed` with `--events settings`, beside `bank_accounts_changed`, `oa_block_changed` and `stickers_changed`; nothing is stored. A conversation muted or unmuted, moved to Other or back, its auto-delete time or the conversation labels changed elsewhere print with `--events conversation` (`mute_changed`, `archived_changed`, `auto_delete_changed`, `labels_changed`, `block_sharing_changed`: copying and forwarding blocked or allowed), and so does a group's poll (`poll_changed`, which also marks that group's board stale), and a quick message created, edited or deleted with `--events quick-message` (`quick_messages_changed`), `auto-reply` (`auto_reply_changed`); nothing is stored, the matching commands read Zalo live. A cloud item pushed live (cmd 620) is applied to the zCloud index at once, in `mcp start` too.
- **Keeps presence** — Zalo pushes a user's last-online time (cmd 602, `act_type: "profile"`, `act: "online_status"`). The listener keeps the newest per user in memory and in `zalo.db` (`last_online`), whatever `--events` says, in `mcp start` too, so `friend last-online --cached` and `zalo_friend` `last_online` with `cached` answer without a request. `--events online` prints each as `online_status`.
- **Typing** — `--events typing` prints someone typing (`action: "typing"`) or sending a file (`action: "fsending"`). Typing from this account's own other devices is dropped, so `isSelf` is false on every event.
- **Unread reactions** — a reaction someone else makes (cmd 612 live, 610/611 from the offline queues) is kept as the conversation's newest unread reaction, and a 613 report clears it, so `conv read` can send Zalo's `react_seen`.
- **On-demand in the background (3.0, breaking)** — `listen --daemon` follows `presence.mode` (on-demand by default; a foreground `listen` printing to stdout is always-on whatever the setting says). With nothing asking for the socket (a CLI request routed to the daemon: an upload, a `sync` stage, a `msg history` fetch; `zalo-agent presence wake`) it parks after `presence.idleTimeout` (5 min, never sooner than `presence.minConnected`, 60 s, after a connect) and catches up from the offline queue on the next connect, so webhook and JSONL events for that window arrive then, flagged `catchUp: true`. **For real time set `presence.mode: "always-on"`** (runtime policy, `mcp-config.json`'s `presence` block, or `ZALO_PRESENCE_MODE[_<ownId>]=always-on`). The start-up catch-up runs once, then the socket parks. The parked window is a planned `idle` gap that the next connect closes; what Zalo's queue no longer holds by then becomes a real gap, `idle-evicted`, with the `zalo-agent sync --from <date>` advice. `--no-self-heal` with on-demand is refused at start. A CLI request that needs the socket waits up to `presence.warmWait` (10 s) for it and is otherwise refused with the retryable `WARMING` (retry after `retryAfterSec`). Another session of the same login taking the socket makes it **yield** (it stays up and refuses requests with `YIELDED` until `zalo-agent presence resume --yes`); a login Zalo keeps refusing leaves it up in `signed_out` (refusing with `SIGNED_OUT`: add the account again by QR) instead of exit 4, unless `ZALO_EXIT_ON_SIGNED_OUT=1`. `zalo-agent presence status|wake|park|resume` drive it; `ZALO_CONNECT_SLOTS` caps how many daemons on one machine wake at once. Every state change is an `account_state` event (below).
- **Holds an exclusive lock** — `daemon.lock` in the account directory. A second `listen` for the same account is refused, and `account remove` / `logout --purge` refuse while the lock is held. A stale lock (dead PID) is detected and reclaimed automatically.
- **Keeps names current** — every line and payload names a person by the owner's alias first. The daemon reads the alias list at start (logged as `aliases: loaded N`), again shortly after Zalo's `alias` control (an alias set, changed or removed on any device; the listener raises it internally as `alias_change`, logged as `aliases: N changed`) and every 7 days; it keeps the snapshot in `zalo.db` (`user_aliases`) for one-shot commands and retitles stored 1-1s whose alias changed. A `profile` control (`profile_change`: the account's own name changed elsewhere) rereads the account's name. Neither is an output event and neither is gated by `--events`.
- **Fetches the zCloud key on its own (3.17.0)** — as Zalo does, at each session start while no key is stored and the account has a zCloud plan or files in zCloud (a failed try waits 6 hours), and on zCloud's plan events (a plan set up fetches it again even when one is held; a change to a paid plan fetches it when none is held). The phone answers the registered device without a prompt; a refusal is kept and not asked again until the next plan event or `cloud key setup`. One line per request in `daemon.log`.
- **Re-measures the account's storage** — once its figure is older than 10 minutes (3.17.0), in the background, so `db usage`, the admin API and the fleet controller see files written beside the daemon.
- **Applies the group-exit rule** — leaving a group, being removed or blocked from it, or the group being disbanded deletes the group's local history at once, its whole media folder with the thumbnails included (`groups.onLeave: "purge"`, the default since 3.0; the thumbnails since 3.17.0; `"keep"` keeps it, listed with `gone: true`), and emits `group_gone` (below) whatever `--events` says.
- **Records coverage gaps, then heals them itself** — it records connect/disconnect timestamps, and on startup (for the time since the last known-connected moment, anything of a second or more) or after a reconnect, it files the window in `sync_gaps`. Then, on every connect, it asks Zalo's offline message queues on its own socket for everything after the newest message it stored, and writes what comes back insert-if-absent (shown as `[catch-up]`). No phone tap, and live capture continues throughout. A gap is resolved only for the window that catch-up actually covered; a queue that did not answer is asked again after 1, 4, 15 and 60 minutes and at the next connect, and an older gap the saved position had passed is asked for once more (stored, not shown). Whatever it cannot reach stays pending and is printed with the exact command that restores it, e.g. `zalo-agent sync --from 2026-09-25` (dated from the gap's own start; if older gaps are still pending it also names the single wider run that clears them all). That command is the phone-backed restore, which the daemon never starts on its own — no daemon restart should buzz the owner's phone unprompted. Run it by hand and **leave the listener running**: `sync` performs the restore on the daemon's own socket over its loopback channel. Just confirm the prompt on the phone; a completed run resolves the gap automatically. `--no-self-heal` turns the catch-up off (gaps are then only recorded and reported).
  - **Zalo keeps the offline queue per device id.** Coverage never starts before the time this device id came into use (`deviceSince` in the saved credentials, or Zalo's `first_time_login_device`, the later of the two): after a login on a new device id the window before it stays a pending **`new-device`** gap with its `sync --from` command ([login-flow.md](login-flow.md), "Device id across re-logins"). A QR re-login of an account whose saved login is still here keeps its device id, so its queue survives.
  - **Queue overflow.** When Zalo says it dropped part of a queue (`evict`, or a queue reset), the daemon repairs **groups** from Zalo's group message store (the most recently active first, at most 50 groups and 200 messages each; insert-if-absent) and closes the group gap when every group was read back far enough; a 1-1 overflow has no such path and stays pending. Either way it emits `queue_overflow` (below). Then it asks Zalo again how far the account has read the chats the cache shows unread, and who read the account's last messages in the 20 newest chats, and stores both. An empty drain with no `evict` is a quiet queue, never an overflow.

## Delivery and read state (`msgStatus`)

`messages.msgStatus` holds Zalo's own `MessageStatus`: `3` sent, `4` received, `5` seen (`0` unspecified; `1`/`2` are transient states the phone never stores). Two rules make it readable:

- **NULL means "we were never told", not "unread".** With Zalo's *Hiện trạng thái "Đã xem"* privacy toggle off, the *seen* signal is suppressed in both directions: an outgoing message can still reach `4` (received) but will never reach `5`. Outgoing `5` stops at the date the toggle was switched off while outgoing `4` keeps flowing. Never render a missing `5` as "they haven't read it".
- **Its meaning depends on direction.** On an incoming message, `5` is *your own* local read state and is unaffected by the toggle. On an outgoing one, `5` would mean the other side read it. Same column, two meanings — a consumer needs the direction to interpret it.

Sources: the mobile sync (per message) and the live `delivered_messages` / `seen_messages` receipts, applied forward-only. The listener does **not** write the live `status` field into this column — that is a different, undocumented enum, which reported `1` ("failed") for messages that had just been sent successfully.

## Webhook Integration
Forward events to n8n, Make, Zapier, or custom endpoint:
```bash
zalo-agent listen --webhook https://n8n.example.com/webhook/zalo --no-self
```

Each event is queued on disk (`accounts/<ownId>/webhook-outbox.db`) and delivered from there, in order and at least once: a receiver that is down or slow costs a backlog, not events. Retries wait 1 s, doubling to 30 s, and survive a restart; a payload the receiver refuses (400, 413, 422) or an event older than `ZALO_WEBHOOK_MAX_AGE` (24h) is dead-lettered, never dropped. Watch it with `zalo-agent mcp webhook status`, look with `mcp webhook list --dead`, put events back with `mcp webhook retry`. `ZALO_WEBHOOK_BATCH_SIZE=10` sends up to ten events per POST as `{"event":"batch","accountId":…,"count":N,"events":[…]}` (signed over the whole body); a lone event is always the plain payload. Every POST has `X-Zalo-Delivery` and `X-Zalo-Attempt` headers, and the receiver answers 2xx at once and de-duplicates on the message id.

Each event = 1 JSON body. A person is named by **the alias you set for them first** (as Zalo shows them), then their own name: `dName`/`senderName` carry it, `senderAlias` and `senderZaloName` (the name the message carried) sit beside it; a reaction adds the reactor's `senderName`, typing adds `name`, a group event's `updateMembers[].dName` is alias first with `alias` and `zaloName`. The human lines name the sender too (`← [GR] [threadId] Minh Sales: Hello`). Renaming someone on the phone takes effect within seconds (the daemon rereads its alias list on Zalo's `alias` control).
```json
{"event":"message","msgId":"...","threadId":"...","uidFrom":"...","dName":"Minh Sales","senderName":"Minh Sales","senderAlias":"Minh Sales","senderZaloName":"<their Zalo name>","content":"Hello","isSelf":false}
{"event":"friend_request","act":"req_v2","threadId":"<the other person>","isSelf":false,"name":null,"data":{"fromUid":"...","message":"Hi"}}
{"event":"group_join","act":"join","threadId":"...","data":{...}}
{"event":"reaction","threadId":"...","data":{...}}
{"event":"undo","threadId":"...","msgId":"<the RECALLED message>","isSelf":false,"applied":true}
{"event":"deleted_for_me","threadId":"...","msgId":"<the DELETED message>","applied":true}
{"event":"deleted_for_everyone","threadId":"...","msgId":"<the DELETED message>","removedBy":"<who deleted it, or null>","applied":true}
{"event":"message_changed","threadId":"...","msgId":"<the message>","change":"live_location_ended|live_video_ended"}
{"event":"board_changed","threadId":"...","type":"new_pin_topic"}
{"event":"group_gone","accountId":"...","threadId":"...","reason":"leave|removed|blocked|disbanded","leftAt":0,"mode":"purge|keep","source":"event|own-action|group-info|policy","purged":{"messages":0,"files":0,"filesShared":0}}
{"event":"catalog_changed","act":"edit_prod","catalogId":"...","productIds":["..."],"ts":0,"control":{...}}
{"event":"reminder_created","threadId":"...","reminderId":"...","by":"...","title":"...","emoji":"⏰","startTime":0,"stored":true,"control":{...}}
{"event":"reminder_updated","threadId":"...","reminderId":"...","by":"...","title":"...","emoji":"⏰","startTime":0,"stored":true,"control":{...}}
{"event":"reminder_removed","threadId":"...","reminderId":"...","removedBy":"...","title":"...","stored":true,"control":{...}}
{"event":"reminder_due","threadId":"...","threadType":"dm","reminderId":"...","when":"now|in_30_minutes|in_1_day","title":"...","startTime":0}
{"event":"receipt","threadId":"...","isGroup":false,"userId":"...","status":"seen","upToMsgId":"..."}
{"event":"auto_reply_changed","act":"...","ts":0}
{"event":"block_sharing_changed","threadId":"...","threadType":"group","blocked":true,"by":"...","ts":0,"control":{...}}
{"event":"poll_changed","threadId":"...","threadType":"group","act":"...","by":"...","ts":0}
{"event":"oa_block_changed","blocked":true,"userIds":["..."],"ts":0}
{"event":"devices_changed","companions":2,"ts":0,"control":{"devices":{...}}}
{"event":"typing","action":"fsending","threadId":"...","isGroup":false,"uid":"...","isSelf":false,"isPC":false,"data":{...}}
{"event":"online_status","userId":"...","lastOnline":0}
{"event":"settings_changed","act":"update","changed":[{"setting":"online-status","key":"show_online_status","value":0,"meaning":"hidden"}],"settings":{...},"ts":0}
```

An event with `"catchUp": true` happened while the listener was away and was read back on connect: do not treat it as news. A friend or group event with no name of its own here is `friend_unknown` or `group_unknown`; its `act` is Zalo's name for it.
A message the daemon got from the offline queue on (re)connect, rather than live, carries `"catchUp": true` (`[catch-up]` on the human line); under on-demand presence that is everything that arrived while the socket was parked.

**Daemon events (3.0)** go to stdout, the JSONL and the webhook whatever `--events` says, and carry ids and counts only, never a name or message text. `mcp start` sends the same to its webhook and to its MCP buffer as system events.
```json
{"event":"account_state","accountId":"...","state":"connected","previous":"connecting","at":"2026-01-01T00:00:00.000Z","detail":{"presence":"on-demand"}}
{"event":"queue_overflow","accountId":"...","fromTs":0,"toTs":0,"queues":["510_1"],"direct":true,"groups":{"checked":12,"active":3,"added":40,"complete":true},"pending":true,"command":"zalo-agent sync --from 2026-01-01","at":0}
{"event":"storage_quota","accountId":"...","level":"warn","scope":"account","usedBytes":0,"limitBytes":0,"overReason":null,"overSince":null,"purgeAt":null}
{"event":"conversation_gone","accountId":"...","threadId":"...","threadType":"dm|group","reason":"deleted|disbanded|left|removed","at":"2026-01-01T00:00:00.000Z"}
{"event":"login_notice","accountId":"...","code":"CLIENT_CHECK_ENFORCED|CLIENT_CHECK_CHANGED|DEVICE_REMOVED|PRIMARY_DEVICE_CHANGED","text":"...","at":"2026-01-01T00:00:00.000Z"}
```
- `account_state` `state`: `idle` (socket parked), `connecting`, `connected`, `kicked` (said just before exit 3; an `mcp start` daemon with a Zalo Bot stays up for the bot alone), `yielded`, `login_needed` (while logging in again), `signed_out`, `locked`, `client_check_required` (Zalo refused a sign-in while it has a check on that this client cannot pass), `maintenance`; `previous` is the state before; `detail.presence` the presence mode. `/status` carries the current one as `accountState`.
- `queue_overflow`: `queues` the queues Zalo dropped from, `direct` whether 1-1 messages may be missing, `groups` the group repair (`null` when no group queue overflowed), `pending` whether a gap stays open, `command` the restore to run (or `null`).
- `storage_quota` `level`: `warn` (past `quota.warnAt`), `over` (the grace period starts: `overSince`, `purgeAt`), `grace_ending` (`daysLeft`: 7, then 1), `purged` (adds `freedBytes`, `media`, `messages`), `ok` (back under the limit); a tenant's quota adds `scope: "tenant"` and `tenantId`. Caching goes on while over the limit; only after `quota.graceDays` (45) is anything purged: stored media older than `quota.keepMediaDays` (14), and messages only with `quota.purgeMessages` on. An account that has nothing more to give stays `over`: one more `over` event, with `overReason` (`recent-media`, `messages`, `recent-messages`, `other-accounts`; `grace` before the purge).
- `group_gone` (shown above): one per group exit, purged or kept.
- `conversation_gone` (3.8.1): one when a conversation stops being the account's, for a consumer keeping its own copy: `deleted` (deleted live, on another device, in the zCloud queue, or by `zalo_conversation` `delete`; the same delete seen again says nothing), `disbanded`, `left`, `removed` (removed or blocked from the group; said before any purge). `threadType` is left out when the cache does not know the conversation; `at` is when it happened.
- `login_notice`, while the session goes on: Zalo turned on a check at sign-in that this client cannot pass, or changed another setting of it (`changes`: `[{setting, from, to}]`), this device left the account's trusted devices, or the account's phone changed. Tell the owner; nothing is signed out, and sign-in goes on as before.

The catalog, reminder and device events are opt-in (`--events catalog,reminder,devices`), as are `typing`, `online_status` (`--events online`) and `settings_changed` (`--events settings`). `control` carries the control's own data whole and no other field of it is promised; the device list arrives without its signed identity material (`encIdentity`, `encAccSign`).
Route by `event` field in webhook receiver.

## JSONL Save Mode
```bash
zalo-agent listen --save ./zalo-logs
```
Creates 1 `.jsonl` file per thread. Each line = 1 event JSON. Good for analysis/archival.

## JSON Pipe Mode
```bash
zalo-agent --json listen --no-self | while IFS= read -r line; do
  echo "$line" | jq -r '.content // empty'
done
```

## Production Deployment (pm2)
```bash
npm install -g pm2

# Start
pm2 start "zalo-agent listen --webhook https://n8n.example.com/webhook/zalo --no-self" \
  --name zalo-listener

# Monitor
pm2 logs zalo-listener
pm2 status

# Auto-start on reboot
pm2 startup && pm2 save
```

## Combining Listen + Send
Both use the same WebSocket connection on the same account (pass `--account <ACCOUNT_ID>` on both when running multiple accounts simultaneously):
```bash
# Terminal 1: Listen (background)
zalo-agent listen --account <ACCOUNT_ID> --webhook http://localhost:3000/events &

# Terminal 2: Send (same account — routes uploads/history/sync through Terminal 1's daemon channel)
zalo-agent --account <ACCOUNT_ID> msg send <THREAD_ID> "reply"
```

## Reliability
- **Reconnect:** While the socket is wanted (always-on, or on-demand with a hold open), it reconnects after a drop (waiting a moment first, as Zalo does) and logs in again when the session expired. A deliberate park is not a drop: nothing is retried, and the next wake opens a new socket on the same session. It does **not** retry a kick: another session taking the account (close 3000) ends an always-on daemon with exit code 3 (an on-demand one yields and stays up until `presence resume --yes`), and a login Zalo keeps refusing leaves the daemon up as `signed_out` (exit code 4 only with `ZALO_EXIT_ON_SIGNED_OUT=1`; a service manager should not restart either; the systemd unit has `RestartPreventExitStatus=3 4 5`), and Zalo's maintenance answer parks it until the service is back.
- **1 web login, 1 WebSocket per account:** Zalo keeps one web login per account, so **a QR login into Zalo in a browser signs this daemon out** (it then stays up `signed_out`): use the phone or the Zalo desktop app beside it, which coexist, never a browser. It also cannot run beside `mcp start` on the same account. `msg send-file`/`send-image` and `zalo-agent sync` do not need a second socket — a running daemon does that work on this socket and keeps listening
- **Event dedup:** in the cache only — `messages.msgId` is the primary key, so a redelivered message updates its row instead of duplicating it. The stdout/JSONL sinks have no dedup, and the webhook is at-least-once (a crash between the receiver's reply and the outbox's note repeats an event), so a webhook receiver must tolerate seeing the same `msgId` twice
- **Gap recording:** Connection gaps are recorded in `sync_gaps`, and the daemon **heals what it can itself**: on every connect it pulls Zalo's offline message queues and resolves a gap for the window that catch-up actually covered (see Side Effects above). What it cannot reach — a queue Zalo dropped or reset, or anything from before this login — stays `pending`, printed with the `zalo-agent sync --from <date>` run that closes it; that run is phone-backed and is never started automatically. Don't tell a user a gap was filled unless it shows as resolved. A pending gap stays `pending` until a completed `sync` covering it resolves it

## `listen` vs `mcp start`

Both open the account's single WebSocket, so they cannot run at the same time for one account. Pick by consumer:

| | `listen` | `mcp start` |
|---|---|---|
| Consumer | Webhook endpoint, JSONL files, shell pipeline | MCP clients (Claude Code, Gemini, Cursor, …) + webhook endpoint (`-w/--webhook`) |
| Delivery | Push — one POST/line per event | Push (`-w/--webhook` + `--webhook-secret`) + zero-CPU long-polling (`zalo_wait_for_message` / `GET /events/wait`) + cursor polling (`zalo_get_messages`) |
| Persistence | Writes every message to `zalo.db` (+ JSONL with `--save`) | **Also writes every message to the same `zalo.db`**, plus an in-memory ring buffer for incremental polling |
| Filtering | `-f/--filter`, `--no-self` | `watchThreads` globs + noise filter in `mcp-config.json` — these filter the *buffer*, not the cache |
| Sending | Separate `msg send` command | `zalo_send_message` tool (text, local file/image attachments, link previews, contact cards) |
| Lock | Holds `daemon.lock` | Holds `daemon.lock` too |
| Presence | Foreground: always-on. `-d`: on-demand by default | stdio: always-on. `--http`: on-demand by default (a tool call, a wait or a CRM lease wakes it) |

Both hold the account's `daemon.lock`, so starting one while the other runs is refused with a clear message instead of letting Zalo silently kill one of the two sockets. Pick one per account: `mcp start` is now a superset for storage — it keeps the same durable cache `listen` does, so an agent gets both durable history (`zalo_get_history`, `msg history`) and live polling from one process.
