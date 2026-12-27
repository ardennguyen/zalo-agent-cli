---
name: zalo-sync-media
description: Restore Zalo history and download media with the zalo_* MCP tools - zalo_sync stages and zalo_sync_status jobs, cache coverage gaps, received photos, voice, video and files, and the zCloud index and cleanup. Use it when the owner asks to sync or restore messages, when history has gaps, or when you need a received attachment.
---

# Sync, coverage and media

## The rule

`zalo_sync` runs only when the owner explicitly asks. Its `messages` stage makes the owner's phone ask for a confirmation that he must tap. Never start one on your own, not even to fill a gap you found; tell him what it would restore and let him decide.

## Is the cache complete? `zalo_coverage`

Read-only. Lists the pending gaps (windows when the connection to Zalo was down, so messages may be missing), each with from, to and reason, and names the `zalo-agent sync --from <date>` that restores them. A `queue_overflow` system event also says messages were dropped and names the sync to run. `syncReasons` lists every reason a sync would help, by code; `unknown` what the server cannot tell.

## Stages of `zalo_sync`

| `stage` | Does | Phone tap |
|---|---|---|
| `messages` | restores chat history from the phone: `days`, or `from` (a UTC date, e.g. from `zalo_coverage`), neither for the full history; every conversation in the window, no media | yes |
| `media` | downloads the attachments a restore recorded: `days`, `threadId`, `kinds`, `limit` | no |
| `boards` | stores notes, pinned messages, polls and reminders: `threadId`, `limit` | no |
| `cloud` | walks the zCloud index (`full: true` rebuilds a stale one) | no |
| `reactions` | drains Zalo's reaction backlog (`applyRemovals`, default true) | no |

- Always pass a `requestId`, and reuse the same one with the same arguments when retrying after a timeout, so a retry never starts a second sync.
- `fullResync: true` (messages) asks the phone for every conversation in full: a long run for a cache that looks incomplete, not a default. `shardSize` (1 to 30) makes smaller batches.
- It returns a job at once. Poll `zalo_sync_status` `{jobId}` every few seconds; it never starts or repeats anything. `progress.phase` `waiting-for-phone`: the owner must tap before `askEndsAt` (when they ask for it again, `zalo_sync` `{resend: <jobId>}`, not before `resendAt`); `paused`: ask him to open Zalo on the phone.
- `completed` means the runner returned, not that everything was restored: read `result.reason` (partial, timeout, socket loss).
- The last ten jobs are kept in memory until the server restarts.
- `WARMING`: the socket is waking; retry after `retryAfterSec`.
- A sync updates the local cache only, never Zalo itself.

## Received attachments: `zalo_view_media`

`{msgId}` of a message with a photo, sticker, voice message, video or file (downloaded first when needed). `deliver`:
- `inline`: the picture or voice itself (up to about 5 MB);
- `link`: a `url` valid for 10 minutes (it may need the server's Authorization);
- `tempfile`: a private decrypted copy on the server's machine, for a client on that machine only.

`size: "thumb"` gives only the small picture of a photo, video or file, inline, without downloading the media.

Default: pictures and voice inline, videos and files as a link, as the deployment allows. `open: true` also opens it on the server's own screen (local stdio only).

## zCloud: `zalo_cloud`

- `summary` (items and bytes by kind and conversation) and `plan` (what a cleanup of this shape covers and frees; groups and My Cloud only when asked: `includeGroups`, `includeMyCloud`) only read the local index that `zalo_sync` stage `cloud` fills.
- `apply` deletes the chat message behind each planned item for this account on every device. It cannot be undone and is guarded: show the plan (`dryRun: true`), and confirm only as the zalo-guarded-actions skill says.

## Storage

A `storage_quota` system event says the account's storage on the server is near or over its quota or was purged. `zalo_profile` `usage` reads the current usage, quota and retention rules.
