# Changelog

All notable changes to `@ardennguyen/zalo-agent-cli`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are the npm versions and git tags.

A release's section is added under `[Unreleased]` as the work lands and renamed in the version-bump
commit; the GitHub Release body is a copy of that section (see `docs/RELEASE.md`). Entries before
2.0.0 were never written down and are not reconstructed here — `git log v1.6.2` is the record.

## [Unreleased]

#### Changed

- **Only the account's owner in person makes a community of a group.** `zalo_group` `upgrade_community` is refused
  (`ONLY_THE_OWNER`) to every agent and app, with `confirm` or without and in every confirm mode: it cannot be undone. The
  owner does it in Zalo, in a chat client that uses this server (`typedByOwner: true` from a credential in
  `routing.unmarkedCredentials`), or with `group upgrade-community --yes`. **A chat client made before this has to send
  `typedByOwner` for it, also for a group it has just created.**
- `group upgrade-community` asks for `--yes`, as the other steps that cannot be undone do.
- The upgrade is checked first and asked for once. When Zalo's answer does not come, the reply says that the result is not
  known (`RESULT_UNKNOWN`) instead of a plain failure: read the group before anything else. While one upgrade of a group
  runs, and for five minutes after one without an answer, another is refused (`UPGRADE_UNDER_WAY`) and nothing is sent;
  for two minutes after a success the answer is `ALREADY_COMMUNITY`. Each process knows only its own: the CLI does not see
  a running server's upgrade. What
  is looked at first may take 25 seconds together (`CHECK_TOO_SLOW`), so the request never goes out after a client that
  waits a minute has given up.
- **A group of type 0 with more than 100 members counts as a community**, as Zalo counts it: in `group info`, when leaving,
  and in the upgrade, which answers `ALREADY_COMMUNITY` for it.
- A community is always left quietly, as Zalo does: only its owner and admins are told.

#### Added

- **Whether Zalo would make a group a community now, and why not**: `group community-check` and `zalo_group`
  `community_check` (the owner, a bot in the group, the communities owned, Zalo's own count with its sentence, the
  account's verification). It changes nothing, and says what could not be checked (`notRead`) and whether an upgrade is
  under way (`underWay`). It and `verify_status` tell about the owner's account: an agent that answers somebody else's
  message is refused.
- **Verifying the account for it**: `group verify-status` / `verify_status`, and `group verify-message --yes` /
  `verify_message`, which has Zalo send the owner the message to verify with. A refusal says when the next message is
  allowed (`retryAt`). Like the upgrade, the message is for the owner in person only.
- `limits.community` in `account status`: from how many members Zalo offers the upgrade, whether it offers it, and how many
  members a community may have when Zalo says so.
- A group that becomes a community leaves a line in its history.

#### Fixed

- **All members of a large group are listed.** Zalo's one answer may hold only some of them; the others are now read page
  by page. Where Zalo still lists fewer than the group has (a community can hide its members), the reply says
  `complete: false`. Only user ids are listed. The names of a restore's tags are no longer looked up by reading all members
  of a group of more than 300.
- An invitation to a community, and a message forwarded from one, say so. A block of sharing that ended because the group
  became a community gives that reason.
- After a gap in the connection the groups are read again, so one that became a community meanwhile is known as one.

## [4.11.1] — 2027-01-01

#### Fixed

- **Files fetched from zCloud by 3.0.2 to 4.0.x were damaged at their end, and are now repaired.** Those versions scrambled
  the last bytes (fewer than 4096) of photos, videos, files and voice messages that came from zCloud in its block-by-block
  kind; 4.1.0 stopped that for new files only. The daemon now goes through the stored files once, in the background and
  without asking Zalo for anything, and puts the end right. A file is changed only when the checksum zCloud gave for it
  proves the result; every other file stays as it is. It needs the account's stored cloud key and waits for one, and what
  it cannot settle yet (another key needed, a zCloud index not read to its end, a drive that is not mounted, no room on the
  disk) is looked at again when that changes. The log says how many files were checked and repaired. **A repaired file keeps
  its size and date, so a backup tool that compares only these skips it: make one backup that compares contents after the
  log says the repair is done.**
- **A stored file that is no longer on the disk is fetched again when its message is opened** (`zalo_view_media`, and
  `sync-media --msg`) instead of "the cached media file is missing" each time. One that somebody cleaned or a retention
  rule removed is treated as before, and nothing is fetched while the media folder's drive is not mounted.
- **`account security rekey` holds the account while it works**, so a daemon started meanwhile does not write files under
  the keys that are about to go: that daemon says the account is in use and exits.
- **A photo, video, GIF, voice message or file no longer shows a file path of the sender's phone as its caption**
  (`/storage/emulated/0/…`), which the phone's copy of a message may carry in that place. Messages stored before are
  corrected once, in the background. A caption with words of its own stays, also when it mentions a path. A file whose name
  is such a path shows its name only.
- **A call the owner types in a chat client on this server now reaches the assistant**, as the same words typed on a phone
  do; until now everything sent through the server counted as the server's own message. The client says so with the new
  `typedByOwner: true` of `zalo_send_message`. It is taken only from a credential in `routing.unmarkedCredentials` that is
  bound to no agent, and refused from any other, so an agent never passes as the owner. Such a message has
  `sentFrom: "console"`, a new value beside `device` and `engine`; without the flag nothing changes.

## [4.11.0] — 2026-12-31

#### Security

- **Unless `hiddenChats` is `include`, nothing can be sent or changed in a hidden chat over MCP:** it is refused as reading
  it is. Hiding and showing a chat, and `zalo_sync`, work as before, and so do
  the actions on a person (alias, block, unfriend, answering a request), which name no chat. A poll or reminder the server does
  not know yet cannot be compared. A zCloud cleanup leaves the items of hidden chats alone.
- **A friend request with words, a raw recall of several messages, and the inbox's `assistant`, `handoff` and `brief`** follow
  the setting too.

#### Added

- **An HD photo can be kept twice** (policy `media.photos: "both"`; off by default): the standard picture as a JPEG that any
  device can show, and beside it the HD one as JPEG XL. `zalo_view_media` with `deliver: "link"` then gives the HD copy
  (`hd: true`), and `size: "standard"` the other; `msg media --hd` on the command line. It takes more storage (docs/configuration.md).
- **`db backup` says how long it took, how long it held up a writer and how often it began again**, so the journal of a
  nightly run shows it.
- **Clean up stored photos and files by choice** (`db media-use`, `db media-cleanup`; for a console the fleet controller's
  `/accounts/<ownId>/media-use` and `/media-cleanups`): the storage each conversation takes by kind and age; a check of a
  choice that deletes nothing and says what Zalo or zCloud still has and what would be lost for good; the deletion of exactly
  that list, which can be stopped and goes on after a restart; and a ZIP of it first, in parts of 2 GB kept for 24 hours.
  Messages and their text stay and show `mediaCleaned: {at, by, from}` in `zalo_get_history`.
- **Zalo's translation of one message** (`read run translate --arg msgId=…`, MCP `zalo_read` `translate`): between
  Vietnamese and English, Chinese or Korean, with mentions, links and emoji put back in their places. The text of a message
  goes to Zalo only when a person or a tool asks for exactly that message; the translation is stored nowhere. Only where
  Zalo switched it on for the account: `account-status` says so in `translate.enabled`, for an app to show or hide its
  button. Each refusal has a stable `code` (too long, too many, language, zCloud needed, …) and `canRetry`. Not yet seen
  answered by a live account.
- **Two kinds of message that were stored under Zalo's raw names are known**: a live location somebody shares (type
  `live_location`; with `details` also `liveLocation`: the place, `state` `live` or `ended`, when it began and ends) and a
  changed background (type `theme`, "Đã đổi hình nền"). Messages stored before get the new type. They are only read:
  nothing sends, forwards or pins them. Written from Zalo's format, not yet seen on a live account.
- **A group where nobody may write for a time:** `sendFrozen: true` on its row in `zalo_list_conversations` and in
  `zalo_group` `info` (the CLI's `group info` shows the raw `status`), before anything is written there. It follows
  the live change of the group's status (the `group` event `status`, with `sendFrozen` true or false) and each read of the
  group, and opening such a group with `zalo_get_history` reads it again, at most once an hour. A send is still tried and
  Zalo's answer counts. Not yet seen on a live account.
- **An invitation to a community** has `community: true` in `zalo_group` `invite_boxes` with `details`.
- **More kinds of message are known by name**, live and from the phone alike: a group call (type `group_call`, "Cuộc gọi
  nhóm", with `groupCall`), the card of a live broadcast (`live_video`, with `details` also `liveVideo`), a short round
  video (`video`), a third kind of photo (`photo`: downloaded like any other), a newer form of Zalo's cards (`event`), an
  Official Account's card (`card`), and a message a group's admin deleted (`deleted`). A greeting card or profile card
  from the phone has the type its live copy has, `card`, no longer `profile_card`. Messages stored before are corrected
  once by the daemon, in short steps in the background; old group calls keep the type `link` until a sync stores them again. Written from Zalo's format, not yet seen on a live account.
- **A live location or live video stopped before its time** shows `state: "ended"`. Zalo's word of it is no longer stored
  as a message; with `clientEvents` apps get the event `message_changed` (`msgIds`, `change`), and `listen` prints it.
- **`phoneCall.sim: true`** on a call made over the phone's own line, not over Zalo.
- **Who deleted a message for everyone** is told for messages from the phone too: `removed: "delete-for-everyone"` with
  `removedBy`, where Zalo's line names them. While it is not known whom the line names, the message is a `recall`.
- **What Zalo says about an Official Account's place in the list:** `officialAccount: {groupMsg, topOut}` on its row in
  `zalo_list_conversations` with `include: ["state"]` (`conv recent --state`), for an app to keep promotion apart as Zalo
  does. Nothing is left out here. `topOut` is known from messages received live from now on. Such a row says `answered: true`
  when the account wrote there itself, as rows of strangers do.
- **The emoji status a friend shows beside the picture:** `emojiStatus: {emoji, pictureUrl, text, endsAt}` (null for none)
  in `zalo_lookup_user` (the account's own with `self: true`), `zalo_friend` `list` with `details`, and a person's row in
  `zalo_list_conversations` with `include: ["state"]`. With `clientEvents` apps get the event `emoji_status` when one is
  set or removed, and `listen --events emoji-status` prints it. Read only when wanted, and only where Zalo switched it on
  for the account. Not yet seen with real statuses.
- **Who shares a zCloud plan** and the space each person uses: `zcloud.family` in `account status --json` and the read
  `account-status` (`owner`, `members` with `userId`, `name`, `avatar`, `usedBytes`, `accepted`, `totalBytes`,
  `usedBytes`; null when the plan is not shared). Not yet seen for an account with a family plan.
- **The largest file zCloud takes, in bytes:** `zcloud.limits.perFileBytes` (0 = no limit); Zalo's own number is in MB.
- **"Accept calls from" has a name for its two old values** (0 and 1), which some accounts still hold. They cannot be set.
- **A community by its size:** a group of type 0 with more than 100 members counts as one, as on Zalo: `community: true`
  on its row in `zalo_list_conversations` (`include: ["state"]`) and now in `zalo_group` `info` too, for either kind.

#### Fixed

- **A photo whose address is dead is fetched from its other one** (HD, or the JPEG for the JPEG XL), before it counts as gone.
- **`listen --events online` follows the hidden-chats setting:** it named the person of a hidden chat.
- **A tag that comes from the phone without any id names its person too:** it is matched by its name among the group's
  members, and one that names everybody counts as `@All`. A person told only by a name is a guess: the mention says
  `byName: true` and never counts as a mention of the account, each message is compared with the group's members anew, and a
  member who was seen joining after the message is not taken.

## [4.10.3] — 2026-12-31

#### Security

- **Ids are read the same way everywhere, and an id written in an unusual way is refused with `BAD_ID`.** Before, such an id could get past a conversation hold or the hidden-chats setting.
- **A message, reminder, poll or note is checked in the conversation it is in**, and naming another one is refused with `WRONG_CONVERSATION`. An item the
  server does not know yet cannot be compared; forwarding names another conversation on purpose. Before, an agent limited to one
  conversation could view media or a reminder of another by naming its own beside it.
- **Reminders, polls, notes, group info and members, labels, auto-delete, the zCloud index, the search history and `mcp wait` follow the hidden-chats setting**, as message history does. The
  raw label calls and the search history follow it too when Zalo sends the list as text.
- If agents limited to some conversations, a conversation hold or the hidden-chats setting matter to you, update. Nothing has to be configured.

#### Added

- **How a sticker moves** (`motion`: `url`, `frames`, `frameMs`, `animated`, or null for one that stays still) in the
  `sticker` of a message and in the lists of `zalo_sticker` (`search` with `details`, `suggest`, `pack`, `recent`, `detail`).
  Left out while it is not known; `detail` asks Zalo and has it where Zalo's record of the sticker says how it moves.
- **`lastMessage.text` of the conversation lists names the people it tags** as the account calls them now, and `@All`.

#### Fixed

- **A daemon of a large account no longer stands still for seconds when its conversations are listed**, above all with its
  data on a network file system, where every statement outside a transaction locks the file over the network.
  `zalo_list_conversations` over all of 5,000 conversations made 23,750 of them in one go; it now takes the lock about 30
  times, in slices with the loop free in between. The last stickers an account sent were found by reading every message it
  ever sent: they have an index of their own now, built once in the background, in short steps (`preparing: true` in the
  answer of `zalo_sticker` `recent` until then: some may be missing). The name of a person known only from messages no longer
  takes a read of all they wrote. The read state asked again after Zalo dropped part of a queue is
  read in slices too. All while the loop stood still, answers from Zalo were thrown away.
- **A request to Zalo no longer fails because this process itself stood still past its 10 seconds**: an answer that came
  meanwhile is read, and a request that could leave only then has its whole time from that moment. A body cut off by the
  time limit is reported as a timeout, not as "Failed to parse response data". Nothing is sent twice.
- **A message whose request never left this machine** (no connection to Zalo) is reported as `SEND_NOT_STARTED` and no longer
  as `unsure`, and its `clientId` may be used again.
- **Tags and quotes of messages from the phone name their person again.** The phone does not send user ids but ids of its
  own; only the sender's was translated, so `mentions[].userId`, `replyTo.senderId` and the user of a contact card were null
  in every synced message, and a tag of the account was missing from its unread mentions and the `mentions` list. They are
  translated now, also in messages already stored, without a new sync: the daemon asks Zalo whose they are in the
  background. Where Zalo does not tell, a tag takes the group's member of exactly its name when there is only one, else it
  stays null.
- **A sync no longer takes from a message what its live copy said**: the user ids, the urgency, whether it counts as
  unread, and what a read receipt needs.
- **Saving a label list or the search history keeps the hidden chats that are in it.** A search history in a form the server does not know is not overwritten.
- **A message restored from the phone no longer loses its text, type, time or attachment mark** when the phone's copy lacks them.
- **`zalo_coverage` over MCP** failed for a client that checks answers: its `unknown` is a list of sentences, and the
  output schema said objects.
- **Messages Zalo withholds between two stored stretches of a group are told.** Where Zalo serves nothing older than this
  login, a page around a message put the last message of an earlier login directly before the first one of this, with no
  word. Such a page ends there now, and a page that goes on over it says between which times messages may be missing, until
  a sync from the phone brings them.

#### Changed

- The log line of a blocked event loop names the tools and jobs that ran, their statements, the time in the database and
  the processor time of the main thread (of all threads where Node cannot tell it apart). Never an argument, an id or content.

## [4.10.2] — 2026-12-30

#### Security

- **An HTTP server with no token serves its own machine only** (#161, reported by @xuci-LAY). With no `--auth` token, API key or OAuth, `mcp start --http` answered every origin with
  `Access-Control-Allow-Origin: *`, so any web page open in a browser on the machine could read the account's messages and send as it; with `--host 0.0.0.0` so could every machine that reached the port. Such a server now
  answers `403` (`local_only`, with the reason) to a web page of another site, a request under a public host name (DNS rebinding), a request that carries a proxy's headers, and another machine. **If you connect from another machine or
  through a proxy or tunnel without a token, set one** (a proxy that adds no headers cannot be told from a local program): `--auth <token>` or `ZALO_MCP_AUTH_TOKEN`. With a token, an API key or OAuth nothing changes.
- Its own machine includes its containers and virtual machines: the networks Docker, Podman, WSL 2, Hyper-V, VMware, VirtualBox, libvirt and LXC make for their guests are known to it. A server that itself runs in a container or
  a virtual machine takes its host's requests with `ZALO_MCP_LOCAL_PEERS=gateway` (or `localPeers` in the config: addresses, networks, `interface:<name>` or `gateway`); the table per kind of network is in `docs/configuration.md` 3.2.

## [4.10.1] — 2026-12-30

#### Fixed

- **A daemon that is up no longer ends with `SQLITE_BUSY` while another process reads its message database for long** (a backup, an export). It happened on a network filesystem,
  where the database keeps a rollback journal and a reader keeps every commit out. The coverage stamp is skipped and made at a later beat; messages, recalls, reactions, receipts,
  read marks, group events and polled bot messages wait in memory, in order, and are stored and handed on when the database is free. Up to 20,000 entries of any kind wait; past that the
  window is filed as a gap. No coverage is claimed while one of them waits. The daemon's thread stands still for 2 seconds when it meets the lock, then only for a 50 ms try now and then.
  A daemon that ends meanwhile, or that is stopped and cannot store them within 5 seconds, loses what was only in its memory; its next start reports that window as a gap (a Zalo Bot's polled message cannot be fetched
  again). With a write-ahead
  log (a local disk) a write waits as long as before.
- **`db backup`, and `db export` run by the command, no longer keep a daemon from writing for minutes on a network filesystem.** The encrypted file is copied in steps of 8 MB (a write waits for
  one step); when the daemon writes meanwhile the copy begins again, and after three times it reads the file once in one go, during which writes wait: its size divided by the storage's reading
  speed. The check and an export's changes run on the copy. `--json` says `heldMs` (the longest one read could keep a write waiting) and `restarts`. A backup made this way keeps the file's free
  pages, so it can be larger than before. An export a running daemon makes itself still holds the file as long as before.
- **A backup of an account whose daemon was killed in the middle of a commit is made** where the database keeps a rollback journal: it failed until the daemon ran again. While a daemon holds the
  account it is left to that daemon, and the backup says so.
- **A daemon keeps its locks on its message database (macOS and Linux).** It opened the file a second time at its start and read its first bytes with a descriptor of its own; closing that dropped
  every lock of the process. With a rollback journal (a network filesystem) another process could then write into a transaction that was under way, or roll it back. With a write-ahead log a program with
  an older SQLite could delete the log the daemon was writing. The database is opened once, and a file the process has open is never opened beside SQLite.
- **A daemon that starts while another process reads the database waits for it,** up to 30 minutes, before it logs in, and says so in its log. It ended with `SQLITE_BUSY`, after the login.
- **A message a full disk or an unreachable storage refuses is kept and stored later,** and no coverage is claimed over it; what cannot be kept becomes a gap.
- **A stop while the connection is down or parked no longer claims coverage up to the stop.**
- **What a killed backup left (`<file>.partial`) is removed** by the account's next backup or export into the same folder, whatever its name, when it is an hour old and opens with the account's key.
- **`db verify` reads in steps,** so a daemon beside it goes on writing (with `--thread` it reads that conversation at once).
- **A new version's column that cannot be added because another process holds the database fails the opening,** instead of running without it.
- **A catch-up waits for a held database** instead of counting the messages it could not store as done, and a repair of the groups that could not store one says so (the gap stays pending).
- **A message with a `clientId` is sent only once that is on disk;** when the database cannot take it the call is refused with `SEND_NOT_STARTED`, nothing was sent, and the same id may be tried
  again. An id already sent is answered from its record, also while the database is held. A sent message is not reported as failed because its answer could not be written: that is written when the database is free.
- **`conversation_gone` is said once the conversation is deleted in the cache,** not before.
- **A Zalo Bot's message is stored whole or not at all,** so one the event stream delivers again reaches the agents.

## [4.10.0] — 2026-12-29

#### Added

- **`zalo_get_history` `around` with `scan: 0` answers from the cache alone, at once.** A client that jumps to an old message
  shows it without waiting for Zalo when it is stored, and asks without `scan` only when it is not (`count: 0`). An `around` reply says `olderOnZalo: true` when Zalo may have
  older ones than those held, and an error that begins with `MESSAGE_NOT_FOUND` says that the message is nowhere to be had,
  apart from one that says Zalo could not be asked. Where Zalo refuses the request for the messages on both sides of one,
  the page that ends with it is asked for instead.
- **A file's `details` say its address.** `file.url` is the one Zalo sent with the message, as pictures already have theirs
  (`null` when it sent none). It is not fetched or renewed, and only those who can read the message get it, with `details: true`.
- **A message sent at most once:** `zalo_send_message` takes `clientId`, the caller's own id for the message. The same id again within 24 hours, also after a restart of the
  server and while a person has the conversation, gives the first answer (`repeated: true`), or waits for it, and sends nothing. The id with other words, files or another quote is refused as `CLIENT_ID_USED`: a retry names the same files by the same ids, and "Nothing was sent" there is about the retry only, the first send may have gone out. What Zalo refused, and what broke
  before Zalo was asked (an upload, a server that stopped meanwhile), may be tried again under the same id. When a connection broke before Zalo
  answered, the repeat is refused as `SEND_UNSURE` until the message itself comes back. It holds per account and caller, for Zalo Bot conversations too; an API key made again under the same name is the same caller.
- **A hold stops a long message half way:** when a person takes the conversation over (`routing.held`) while a text goes out in parts, the rest is not sent, nor the file or link behind its words; the error names the parts that went.
- **Cards with stickers and stickers sent as a picture:** with `details` a message has `ecard` (`{kind, title, text, picture, userId, stickers}`; `kind` `friend`, `birthday` or
  `stickers`: what the card offers to send back, each `{stickerId, catId, type}`) and `photoSticker` (`{id, url, webpUrl, width, height}`; forwarding its `msgId` sends it on as a sticker).
- **Who may write:** `sendLocked: true` on a group of `zalo_list_conversations` where only the owner and admins may write and this account is neither; it follows the live events.
- **Important and urgent messages:** `account-status` `limits.marked` has the day's most (`day`, -1: no limit), the time between two to one person (`gapMs`) and how many this account
  sent since midnight in Vietnam (`today`, counted in the cache, so on any device; a message only the phone's copy brought does not say it was one).
- **Bank logos:** `zalo_bank` `banks` and `accounts` give each bank's `logo`, from Zalo's own list.
- **More on a row of the conversation list** (`include: ["state"]`): `urgent` (the highest mark among its unread messages), `reaction` (the newest one somebody gave a message of the
  account that it has not looked at yet: `{msgId, userId, name, icon, at}`), `community`, and `muteExcept` (what a muted group still tells: `me`, `all`, `reminders`).
- **Two lists over every conversation:** `zalo_search_messages` `focus: "mentions"` (messages that name the account or everyone, or are important or urgent) and `focus: "reactions"`
  (its own messages others reacted to, with who gave what), from the cache. A row of the first says `readOnZalo`, one of the second `reaction` (`{userId, name, icon, at, seen}`, the newest, which
  the list is sorted by); `readOnZalo` and `seen` are left out when not known.
- **A group by a member's name:** `zalo_search_threads` with `members: true` adds the groups with a member of that name (`member: {userId, name}`).
- **`zalo_group` `create` says `existed: true`** when Zalo gave the group these people already have instead of a new one. A hidden one is not named: the call is refused.
- **Phone look-ups used up:** the refusal of `zalo_lookup_user` has `structuredContent.retryAt`, until when, if Zalo said it.
- **`account-status` `limits.autoDelete.groupMembers`:** the largest group messages may disappear in.
- **A caption for each photo:** `zalo_send_message` `captions`, in the order of `files`, for photos and GIFs, in an album too (2000 bytes each);
  `text` still goes before them all. In the library `attachments` takes `{path, caption, mentions}` beside a path.
- **A whole folder:** `zalo_send_message` with `folder: true` sends each .zip of `files` as a folder, which opens as one on the other side and says how many files it has.
- **`zalo_sticker` `recent`: the stickers and GIFs the account sent last,** on any of its devices, 12 at most, from the cache. A sticker
  sent as a picture is among them (`kind: "photo"`), and forwarding one now keeps it a sticker.
- **The picture of a group that has none.** Zalo draws it from the group's first members. `zalo_list_conversations` gives them as
  `avatarMembers` (`userId`, `name`, `avatarUrl`), and so do `zalo_group` `info` and `invite_boxes` with `details`, and the groups in
  `zalo_friend` `common_groups`, which now also have `avatarUrl` and `memberCount`. Up to four members: all of them. More: three, the
  owner first and this account left out unless it is the owner; the fourth place is for `memberCount`. The members come from the
  group lists that are read anyway and follow the live member events, `memberCount` too. People the store does not know yet are asked about
  together, beside the reply (`namesPending`), up to 300 in one request and only for the rows given; `name` and `avatarUrl` are `null`
  until then. Who Zalo gives nothing about is not asked for again for a day. A group joined meanwhile is read once.
- **Report a person with pictures:** `zalo_conversation` `report` takes `files` (each a fileId from `zalo_file`, or a path), beside `msgIds`. Too many pictures (5), one over
  1 MB or over 2560 pixels a side is refused before anything is sent, by the account's own limits; `msg report --image` checks the same.
- **Hidden chats ask the PIN before a chat is hidden**, as they do before one is shown: `zalo_conversation` `hide` answers `pinRequired` with a `secureUrl`, then takes the `ticket`, and `conv hide`
  asks it (`--pin-stdin`). Six wrong PINs in a row lock it for 3 minutes, six more for 6, then 9, until a right one (it was one try per growing wait); the PIN page counts the time down and stays open.
- **Who is typing:** the `typing` event says `onComputer`, `folder` for a folder on its way and `ended` when the sending was stopped; photos on their way as an album are no longer called a file.
- **Conversation list:** `answered` on a stranger this account wrote to on any device (with `include: ["state"]`), and `hidden: true` on a hidden chat where the policy lists it.
- **A pin to the top:** `zalo_note` `pin_top` (and `msg pin-top`) moves a pinned message, or a group's pinned note, poll or reminder, to the first place, for everyone.
- **Pins:** a voice message, a sticker, a place, a contact and a photo shown as a sticker can be pinned too (`msg pin`, `zalo_note` `pin_message`).
- **Reply to a part of a message:** `zalo_send_message` takes `quotePart` (`{start, len}`, UTF-16 offsets in the quoted text) beside `quoteMsgId`, for a text and
  the words of a picture, a film, a link or a card; at most 3000 bytes. A message that quotes a part already says so in `replyTo.part`.
- **Starred messages:** `zalo_note` `star` and `unstar` (`msgId`, or `msgIds` for an album), `zalo_search_messages` with `starred: true` lists them, last
  starred first, and `details` give a message's `starredAt`. The list is this device's own, as at Zalo: nothing is sent.
- **A person's profile:** `zalo_lookup_user` also gives `cover`, `photos` (`{total, urls}`, those the person shares), `isBlocked`, and for an
  Official Account `official` (category, address, hotline, open time, website, description, `noMessages` when it takes none). `zalo_friend` `biz`
  names the `category` (`{id, vi, en}`). No request more than before.
- **Large files in parts.** `POST /zalo/files/parts` opens an upload of a known size, `PUT /zalo/files/parts/<fileId>?offset=N`
  adds to it, `GET` says how far it is and `DELETE` drops it, all with the server's own bearer. What arrived is kept when the
  connection breaks off and over a restart, so a file of a gigabyte goes on where it stopped. It counts in full against
  `uploads.quota` from its start, at least 1 GB of the disk stays free, 60 may be open at once, and one nobody went on with is removed
  after 6 hours. With `asFile: true` a photo or GIF is sent as a file, untouched.
- **`zalo_read` `account-status` says the largest photo:** `limits.photo.bytes`.
- **A person takes a conversation over:** `routing.held` in an account's live policy lists conversations (`{threadId, since, until}`) in which no AI
  connection writes: every tool that sends, reacts, types, marks as read or changes something there is refused with `CONVERSATION_HELD`, Zalo Bot
  conversations, the automatic absence text and a friend request to that person and a label set by `zalo_write` included; so is one that names a poll or reminder whose conversation is not known here, and the refusal says so. The credentials of `routing.unmarkedCredentials` (people) write as before, and so does an
  agent the owner calls himself (by name, a mention, a reply to it, or in My Documents). Messages are delivered and read as always. A hold
  ends by its `until`, by this machine's clock, or when the policy no longer names the conversation.
- **A guideline that is not used in some conversations:** `except` (conversation ids, at most 200) on an item of `routing.guidelines`.
- **Until when Zalo keeps a file:** `file.keptUntil` (epoch ms) in a message's `details`: 14 days after it was sent, 7 for one over 100 MB.

#### Changed

- **The first start after the update takes a little longer, once.** Two indexes are built over the stored messages: some seconds for a very large account (about 2 s each for 400,000 messages), in
  which the server does not answer.
- **Files are uploaded before anything of their message goes out.** The words beside them (also a reply's, a video's and a
  bank QR's) went first, so an upload that broke left them in the conversation alone, and sending again sent them twice; a
  GIF was uploaded after the other files had gone out. Now an upload that breaks, or is stopped, has sent nothing. The order in
  the conversation is the same: words, photos and files, GIFs. The progress of an upload reaches its total when the first message goes out, not when
  the last byte is taken, and from then on a cancelled call no longer stops the send.
- **A send that breaks half way says as data what went out:** `structuredContent.wentOut` of the error, beside the sentence:
  `text` (`true`, `false`, or `"part"` of a long one), `files` (`index` among the call's files, with the ids) and `unsure` when Zalo
  never said whether the message that failed went out, a plain text too: look in the conversation before sending that one again.
- **A photo or GIF over Zalo's photo limit goes as a file,** as Zalo does it (10 MB unless the account's settings say otherwise), and
  the photos of an album are read into memory one at a time.

#### Fixed

- **Settings Zalo sends only in its sign-in answer are no longer lost.** Zalo sends an account's switches and limits twice, in the
  answer to the sign-in and once more after it, and the second list replaced the first. The two are now merged as Zalo does it: a
  switch only one of them names counts, and for one both name the later value does.
- **Nothing is passed over after a jump to an old message.** The messages around it were stored far from the newest ones,
  and paging back (`before`) or on (`since` with a `limit`) then went straight from the one stretch to the other, as if
  nothing lay between them. The place is now remembered (also over a restart). A reader who comes to it, from either side,
  gets the messages that lie there: one page asked of Zalo, stored, and given. When Zalo has none, or withholds them, the two
  stretches are read as neighbors. When it refuses them (a group that was left), the stored messages behind the place are given with a
  `note` that says between which times others may be missing, and Zalo is asked again after 15 minutes. When it cannot be asked now (a limit, a broken
  connection), the page ends there with `hasMore: true` and a `note`, or the call is refused when it would be empty.
  A page cut short at such a place always says `hasMore: true`.
  A `gallery` waits at such a place too, so an item from between is not left out. Nothing changes for a 1-1 conversation:
  Zalo keeps no history of it.
- **`conv muted` says the right way round what a mute silences.** `mentionsMuted` and `remindersMuted` named what the group still tells as silent, and the other way round.
- **`zalo_view_media` gives a sticker to a client that asks for a link or a file.** A sticker is fetched and not stored, so it
  has neither; the call was refused. Its picture now comes inline instead, where the server allows inline media.

## [4.9.0] — 2026-12-28

#### Changed

These defaults apply to every account that has a storage limit (`quota.account.limit`, or a user's or tenant's). Without
one, nothing changes.

- **A storage limit no longer deletes messages.** After the grace period it frees space with stored photos and files only.
  Until now the oldest messages followed. An account that has no more to give stays `over`, keeps caching, and says why in
  `overReason` (in `db usage`, the usage answers and the `storage_quota` events). To have messages deleted again:
  `quota.purgeMessages: true`.
- **A storage limit never deletes anything of the last 14 days** (`quota.keepMediaDays: 14`; `0` turns it off, as before).
- **What goes first:** files that are also in the account's zCloud, then the others, the oldest first in each, and media of
  messages without a date last. `db purge-media` uses the same order (without the media that has no date). Nothing is asked
  of Zalo for it; without a paid zCloud plan, a stored cloud key or a current index the order is by age, as before.

#### Added

- **Free space without losing a message: `db purge-media --before <day> --max-bytes <n>`**, and the account job
  `{"kind": "purge-media", "before": "2026-01-02", "maxBytes": 500000000}` on the fleet controller. It deletes the
  oldest stored photos and files of messages before a UTC day until so many bytes are freed. Messages and their text
  stay, and no quota, grace period or retention rule is looked at. A file that a newer message still uses is kept. A
  message's extra files (a second attachment, a thumbnail of `sync-media --thumbs`) go with its main one.
  `--dry-run` (`dryRun: true`) counts. Both arguments are required, and a wrong one is refused.
- **A repeated media purge deletes once.** `--operation-id <id>` (`operationId` in the job) names the purge. The same id
  again joins the purge that still runs, gives the result of one that ended, or finishes one that was cut short with what
  is left of its bytes, also after a restart (the newest 200 purges, for 30 days). Without an id each request is a purge of
  its own. A job whose purge was not seen to end has `errorCode: "PURGE_UNCONFIRMED"`: it may still be deleting, and the
  same id tells how it ended.
- **Stored media of the messages of each day.** `GET /zalo/admin/usage?media=days` and `db usage --media-days` add
  `mediaByDay: [{day, bytes, files}]`. Without the parameter the answer is unchanged.
- **Stopped accounts, on the fleet controller, without logging in to Zalo.** `GET /zalo/admin/accounts/<ownId>/usage`
  (also with `?media=days`) reads one account's storage, running or stopped, and
  `POST /zalo/admin/accounts/<ownId>/export` exports a stopped account's data; the controller hands out the file.
  Hidden chats are always left out of such an export. The usage of a stopped account whose data opens only after a
  Zalo login (the dkey layer) is `409 DATA_LOCKED`.
- **A conversation's photos and videos, files or links, a page at a time.** `zalo_get_history` takes `gallery`: `media`,
  `file` or `link`. The answer is newest first, 50 a page (`limit`), with each message's details, and `cursor` goes back as
  `lastMsgId` for the next page. `senderId`, a period, `query` (a file's name, a link's title or host, accents ignored)
  and `ext` (types of file) narrow it. Links are cards and every text or caption with an address in it.
  - The stored messages come first, from an index the running server builds once in the background, in short steps, so a
    long stretch of plain text costs nothing. Only past the oldest of them is Zalo asked, one request a page: the gallery it
    keeps of some groups and of My Documents, else the conversation's older messages. An item only Zalo has carries
    `onlyOnZalo: true`. With `scan: 0` Zalo is asked nothing.
  - `end` says why nothing follows: `all` (every one was read), `phone` (older ones are only on the phone, as in every
    1-1 conversation) or `cleared` (they are from before the conversation was deleted). A request that fails hides
    nothing: the stored items come back with `hasMore: true`, a `note` and `retryAfterMs`.
- `db export --no-login` never starts a Zalo session: which chats are hidden comes from the list kept on this machine.
- **Files no message uses are counted**, at most once a day: `leftover: {files, bytes, measuredAt}` in `db usage`, the
  `usage` of `zalo_profile` and the usage answers of the admin API (`null` before the first count). They are kept, unless
  `retention.leftovers` names an age (`"30d"`): then the daemon, `db purge` and `fleet purge` delete the older ones, at
  most once a day and only after counting every file anew: when more than half belong to no message, nothing goes.
- **GIFs, found and sent as Zalo's picker does.** `zalo_sticker` `gifs` lists the trending GIFs, or those for a `keyword`,
  page by page (`offset` takes the last `nextOffset`), and `zalo_send_message` takes one as `gif`, to a person or a
  group. Nothing is uploaded, and the message is stored and shown as a GIF. A GIF carries no text, quote or urgency:
  Zalo's own GIF send has no place for them. For a script: `read run gif-search` and `write run gif-send`.
- **What kind of account a 1-1 conversation is with.** `accountKind` (`person`, `official`, `bot`, `myDocuments`) and, on a
  verified Official Account, `accountVerified: true`, in `zalo_list_conversations` with `include: ["state"]`,
  `conv recent --state --json` and `zalo_lookup_user`. Left out while it is not known. The server keeps it with the names,
  and asks Zalo in batches, beside the reply, about the accounts it does not know yet.
- **`avatarUrl` in `zalo_list_conversations` for everybody**: people who are no friends, Official Accounts, bots and My
  Documents, not only friends and groups. It comes from the profiles and group information that pass by anyway, follows
  a group's new picture as it happens, and is kept over a restart. No request is made for it.
- **`zalo_react` gives a reaction several times in one request, and reacts to a whole album.** `count` (1 to 10) sends the
  taps together, as Zalo does; `msgIds` names the pictures of one album, which count as one tap. When Zalo answers "try
  again" the request is sent once more after a second, and no tap counts twice.
- **Who gave which reaction.** With `details` (`--details` in the CLI) `reactions` also has `by` (each person's own
  counts per icon) and `mine` (what this account gave, and the icon it gave last).
- **`zalo_forward_message` forwards an album as one**: `msgIds` names its pictures and videos, and they stand together in
  the other conversation. `results` says which of them did not go.

#### Fixed

- **My Documents, Official Accounts and Zalo Bots are not strangers**, as Zalo has it. The conversation list no longer says
  `isFriend: false` of them, nor of a `zb:` conversation; `msg typing` and `zalo_conversation` `typing` send there instead
  of refusing, to an Official Account or a bot as to a page; and no stranger's rank is asked for them.
- **The gallery reads ask Zalo's next host when one answers HTTP 4xx or 5xx**, as Zalo does: `group-media`,
  `mydocs-media` and their `-recent` reads. My Documents' files were answered 404 by the first host. After "too many
  requests" (429) no other host is asked, by these reads or by the one of who is online.
- **A recalled picture keeps its `album`**, so a reader can show its place among the others. One recalled before 4.9.0 has
  lost it.
- **A picture forwarded alone no longer carries its old album's id**, as Zalo sends it.
- **Media kept outside the account's folder is counted, and only the account's own.** With `media.downloadDir` in
  `mcp-config.json`, or in the account's own config, `db usage`, `db purge`, `fleet purge` and the sums per user and
  tenant measured the account's own folder, and its MCP server only the other one. Now all of them, `listen` and the
  fleet controller count both: the MCP server saves into `media.downloadDir`, every other command into the account's
  folder. In a folder that several accounts use, each account counts the files sealed for it, so a sum counts the folder
  once and one account's files never use up another's quota. A plaintext file there (from 2.x, not sealed yet) counts
  for nobody.
- **A config file that cannot be read never leads to a deletion.** The `db` and `fleet` commands that measure or purge
  refuse that account, and so do the quota pass and the media purge of a running `listen` or MCP server. In a limit it
  shares with other accounts, the sum is not known: nothing is deleted for it, the log names the account, and every other
  limit goes on. A grace period that had begun keeps its end date meanwhile, so a purge can follow as soon as the file is
  mended. `GET /zalo/admin/usage` still answers, with the reason in the account's `error`.
  - The same for `storage.json` and the files of the runtime policy (the account's, a tenant's, its user's). One that could
    not be read counted as empty, so a purge used 45 days of grace and 14 days of media although the file said more. Now
    every purge refuses (`CONFIG_UNREADABLE`), also when `quota.graceDays` or `quota.keepMediaDays` in `storage.json`
    is no whole number of days. A policy file that breaks while a daemon runs keeps counting as it was last read,
    and one that could not be read is tried again at the next purge, without a restart.
  - A left group's history is kept while the file that may say `groups.onLeave: "keep"` cannot be read, and when the value
    is neither `purge` nor `keep`. Before, it was deleted.
  - A `retention.outboxDead` in `storage.json` that is not understood keeps the dead webhook deliveries, as the log said.
- **`account security rekey` keeps the account's policy and bots.** Their files stayed under the old keys, which the
  command then deletes, so the policy counted as empty and the account's Zalo Bots were gone. A sealed file that no key opens is left as it is and named (`skipped`); one that
  cannot be read stops the command with the old keys in place, and the next run finishes.
- **A live message is not lost when the database is busy.** When another writer held it for more than 5 seconds, the message
  was dropped with a line in the log. Now it is stored a second later, for up to 30 tries.
  A recall or a delete that finds the database busy is tried again too. A message recalled or deleted while it waits is
  stored as that and shown to no agent, and one that a catch-up brought meanwhile is not shown twice.
- **A message of a hidden chat cannot be forwarded** with `zalo_forward_message`, by `msgId` or `msgIds`, unless the
  deployment shows hidden chats (`hiddenChats: "include"`).
- **A file that a newer message still uses stays.** The quota purge and the age rules deleted a photo with its oldest
  message, also when it had been forwarded since. They also leave a file alone that was sealed for another account.
- **Sticker search finds what Zalo's own search box finds.** `zalo_sticker` `search` and `msg sticker-list` asked Zalo for
  the stickers it suggests while a text is typed, which is nothing for most words. With `details` they asked the right
  question, but the stickers came without a picture. Each now has its `url`: stickers of one pack are read in one request,
  and a known picture is not asked for again. A search gives at most 40 stickers, as in Zalo. What Zalo suggests while
  a text is typed is now `zalo_sticker` `suggest`.
- The quota purge no longer deletes messages for bytes that the media it just removed has freed already.

#### Removed

- **ClawHub is not supported any more.** The skill `zalo-cli` is not published there, and its OpenClaw metadata is gone. It
  still ships in the npm package: `zalo-mcp init --skills claude --cli` installs it.

## [4.8.0] — 2026-12-28

#### Added

- **Zalo's own tags in a message written as Markdown:** `{red}text{/red}`, `{orange}`, `{yellow}`, `{green}`, `{big}`,
  `{huge}`, `{small}` and `{underline}`. They hold each other and Markdown, may run over several lines, and one that is
  not closed stays as typed. The older `{red:text}` still works and may hold another tag. A backslash keeps a character:
  `\{`, `\*`.

- **An assistant can read a list.** Zalo keeps bullets, numbers and styles beside a message's text, so `text` alone does
  not show them. A styled message now also has `markdown`, the same words with their lists and styles written in, in the
  syntax `zalo_send_message` takes: in `zalo_get_history`, `zalo_get_messages`, `zalo_wait_for_message`, the webhook and
  `msg history --json`. `text` and `styles` do not change, and a message without styles has no such field.

- An assistant learns the tags and `markdown` from the server's instructions, the tool texts and the `zalo-messaging`
  skill, which has a new page with every mark, code and limit (`references/formatting.md`). On an account with agents and
  a Zalo Bot, the rule about whose rights an agent acts with now comes before the bot's lines, so a client that cuts the
  instructions at 4,096 characters keeps it.

- **Older messages of a group over MCP.** `zalo_get_history` with `before` past the oldest cached message now asks Zalo
  for one older page, stores it and returns it, as Zalo does when you scroll up (groups and My Documents; Zalo keeps no
  history of 1-1 chats). `hasMore` says whether to go on, `note` why it stopped, and `olderOnZalo: true` on an answer
  from the cache that there may be more. Until now such a call fetched the group's newest messages again.
- **`zalo_official` says when a send can cost money:** `cost` in the command list and in the answer, for messages of an
  Official Account, group messages and ZBS templates. `dryRun: true` on them shows it and sends nothing.
- **`ZALO_OFFICIAL_LOGINS`** (`ZALO_OFFICIAL_LOGINS_<ownId>` for one account): which stored official logins an account's
  `zalo_official` may use, e.g. `oa:shop1,bot:helper`, or `none`.

#### Changed

- **Numbered lists.** Consecutive lines typed 1., 2., 3. become Zalo's own numbered list in `zalo_send_message` and
  `msg send --markdown` (and for a Zalo Bot), with lists inside their items. Any other number stays as you typed it, and
  so do the numbers of a caption and of a text too long for one message, since Zalo counts each message from 1.
- **A `> quote` is indented**, one level for each `>` (before, the `>` was removed and nothing showed). A line that
  starts with two spaces under a list item is indented under it, a list goes three levels deep under the first as in Zalo, and a code block
  keeps its indent.
- **One rule for every caption, as Zalo has it** (`zalo_send_message`): Markdown in the caption of a video, a link or a
  transfer QR is converted too, not only in that of files. A caption has no styles at Zalo, so styled words go out first
  as a message of their own, then the content without a caption; words without styles stay the caption (of several files,
  or of a file that is not a photo, they go first as before). For a video, a link and a QR the reply's `msgId` is the
  content's and `parts` lists every message sent; for files `sent` lists the files, and `msgId` is that of the first
  message sent. `styles` and `format: "markdown"` are now taken with a link and a QR. When the content fails after its
  words went out, the error says so and gives their `msgId`.
- **The Official Account login file is encrypted.** `oa-credentials.json` (app secret, access and refresh tokens) is
  sealed with the machine's key provider, like the personal account's files. A plain file is sealed the first time a
  command reads it; nothing is lost and no plain copy stays. Before you update:
  - **An older version cannot read the sealed file.** Stop and update every program that uses the folder. To go back,
    move `oa-credentials.json` and `keyring.json` away and run `oa login` on the older version.
  - **A Linux server without a desktop keyring needs a key provider** (`docs/security.md` §4). Without one the `oa` and
    `zbs` commands stop with an error and leave the file as it is. Cron jobs need the same key settings.
  - **Back up `keyring.json` together with the file.**
- **On a host that serves several users, `zalo_official` reaches no stored login until the operator assigns it** with
  `ZALO_OFFICIAL_LOGINS_<ownId>`. Every account's agent could use every Official Account of the machine. A host counts as
  one when it has files in `users/` or `tenants/`; on your own machine nothing changes.

#### Fixed

- One photo with a Markdown caption lost its styles, and list bullets vanished ("- a" arrived as "a"). The caption of
  files longer than one message is now split instead of refused.
- **A Zalo Bot's formatting** is converted by the engine now, like the account's own messages, and sent as `text_styles`:
  the tags and an agent's mark in front of a heading or a list work, a cut at 2000 characters no longer breaks a mark in
  two, and a styled text sent with a photo or file goes before it as its own message. When a later message of a split
  text is refused, the error says which ones went out.
- `msg send --md` put styles in the wrong place when two kinds were mixed (`*it* **b**` made nothing bold). It reads its
  marks with the same code as `--markdown` now; `__x__` is still underline there, and lists, headings and links are still
  left as typed. `--style` takes `huge`.
- A color tag that held another one was cut at the first `}`: `{red:a {big:b} c}` showed `a {big:b c}`.
- **The look for plaintext media no longer slows every request after a start.** It opened every media file with no rest
  between slices, so an account with a hundred thousand files kept the daemon's thread busy for minutes, on every start.
  It now rests between slices, and once every file was found sealed later starts skip it for 30 days
  (`media-sealed.json` in the account's folder), unless the media
  folders changed. A look that missed something (a drive not mounted, an unreadable folder) is not counted.

## [4.7.0] — 2026-12-28

#### Added

- **A chat client behind the webhook hears of the account's own messages:** with `webhookOwnMoved: true`
  (`ZALO_WEBHOOK_OWN_MOVED`, a live policy key, off by default) `mcp start` sends an `own_moved` event (`accountId`,
  `threadId`, `threadType`, `at`) once one of them is stored or recalled, sent on any device or through the server. Ids
  only; it needs no `clientEvents`, and agents get nothing new.
- **Ready for a sign-in check that this client cannot pass.** Zalo's server has settings for it, off by default. They
  are recorded per account at every sign-in and settings refresh (each key with its value, first seen and last change;
  `/status` `clientCheck`, `client-check.json`), and a change is told once. The check being on stops nothing. Only when
  Zalo refuses a sign-in while it is on is automatic sign-in paused, after one try instead of three: the daemon stays up
  in the new account state `client_check_required` (requests answer `CLIENT_CHECK_REQUIRED`), says that the check may be
  the reason, keeps the saved login and device, and records the refusal. `--take-back` tries again. The check itself is
  never answered or imitated.
- **`login_notice`** (`listen`, webhook, MCP system event): `CLIENT_CHECK_ENFORCED` and `CLIENT_CHECK_CHANGED` for the check
  above, `DEVICE_REMOVED` when this device left the account's trusted devices, `PRIMARY_DEVICE_CHANGED` when the
  account's phone is another one. Nothing is signed out.
- Reason codes `CLIENT_CHECK_REQUIRED` and `UPDATE_NEEDED` (what the phone sent cannot be read by this version).

#### Changed

- **The conversation list, a page of messages and the search by name no longer wait for Zalo.** On an account with
  thousands of conversations and aliases each of these calls read the whole alias list and every shown profile again,
  for seconds. Names now come from the store; a person it does not know is asked for beside the reply, which then
  carries `namesPending: true` (`docs/current-user-names.md`). A new table, `user_profile_names`, keeps the Zalo names.
- **The unread count and the unread mention of a list no longer read the messages.** Two new indexes on `messages`
  answer them. They are built once, when the database is first opened by this version.
- **A daemon reads the whole alias list every 7 days instead of every 30 minutes,** as Zalo does: a change still comes
  with Zalo's `alias` control, and a read that failed is tried again up to three times.
- **`clientEvents`: `account_state_changed` with `aliases` comes once the new names are stored,** no longer before, and
  `names` says that contact names or Zalo names changed.
- **Linking again as the same device checks that it is the same phone and account** before anything is confirmed. On a
  mismatch the login stops, says so, and keeps the saved device. The trusted-device module's errors are plain sentences
  with what to do; one that is not known is shown with its code and ends the login.
- **A sync session the phone still holds open after a crash, a sleep or a lost connection is closed when the daemon
  connects** and no sync runs, every 30 s at most, until Zalo accepts it or it is 24 h old. It was tried once, at the
  next sync, and then forgotten.
- **The protocol version announced to Zalo is 700** (`zpw_ver`, `client_version`; `ZALO_API_VERSION` still overrides).
- **The built-in loaders of the restore's decryption module and of the trusted-device sign-in module know Zalo's newest
  build of them.** Its calls take new optional values and its memory functions moved to other numbers. The loaders find
  them by signature now, so the QR sign-in of an account with a trusted device keeps working when Zalo's sign-in page
  moves to that build, and a shape they do not know is refused with a clear error.

#### Fixed

- **A QR login always ends.** A computer that slept or a connection that died left it waiting without end; every wait now
  has a limit by the real clock, the confirm on the phone its own (3 minutes), and ends as an expired code (`qr_expired`
  with `step`). A server that answers "not yet" at once is asked again after a second, not in a tight loop.
- **A restore no longer asks the phone again when no conversation can be decrypted.** It stops after the second one, says
  an update is needed, and keeps the messages already saved.
- **A restore that meets Zalo's lookup limit no longer leaves 1-1 conversations under an internal id for good.** Such a
  conversation (`oneone/<id>`) stood beside the person's real one, with no name, and nothing could be sent to it. It is
  now moved into the conversation of the user it belongs to once the id resolves: messages, reactions, board items,
  reminders and state. The names of 1-1 conversations that never got a title are filled in too.
- **The MCP server fills deferred names in by itself,** a minute after it starts and every half hour, sooner while a long
  queue is being worked through, instead of only at the next restore. It asks in steps and keeps each one, takes the
  names from `getminiprofiles`, and rests on its own when Zalo limits it.
- **`zalo_coverage` no longer walks the whole history to count the messages that could not be read.** On a cache of 2.5
  million messages it held the event loop for 12 s with nothing to count; now it takes about 1 ms.

## [4.6.0] — 2026-12-27

#### Added

- **A poll's or a note's line in a chat names it:** `poll` (`pollId`, `act`: `created`, `voted`, `changed`, `locked`,
  `shared`) and `note` (`noteId`, `act`, `title`) on the rows of `zalo_get_history` and `msg history --json` and on
  live messages. `act` is null when the line does not say one of these.
- **A bank card says it is one:** with `details`, `bank` (`bank`, `bin`, `accountNumber`, `holderName`, `amount`,
  `content`, `qr`). Every part is null for now: the message holds only the address of the page that draws the card.

#### Fixed

- A line about a note or a pinned message is no longer given as a `reminder`, and a long reminder id keeps every digit.

## [4.5.0] — 2026-12-27

#### Added

- **What happened in a conversation, as data.** A `group_event` row of `zalo_get_history` and `msg history --json` carries
  `event` (`kind`, `by`, `byMe`, and the members, name, setting or pinned item), and its text is a full sentence also for
  settings, pins, the avatar, the join link and a new owner. Auto-delete and block sharing turned on or off are kept as
  rows of a new type, `conv_event`. Only for what the listener heard live.
- **Conversations that block sharing are respected.** `zalo_list_conversations` and `conv recent --json` mark them
  (`blockSharing: {on, byMe}`); forwarding from one is refused with `SHARING_BLOCKED`, and an export leaves them out and
  says how many (`blockedSharing`).
- **Recall several messages at once:** `zalo_undo` `msgIds`, asked once, with a result for each. `RECALL_TOO_MANY` and
  `RECALL_TOO_LATE` refuse before anything is sent; `limits` has `recall.messages` and `select.messages`.
- **Sticker packs:** `zalo_sticker` `packs` (the account's, in its order) and `pack` (one pack's stickers).
- **Ask the phone again:** `zalo_sync` `{resend: <jobId>}`, and `POST .../jobs/<id>/resend` for an account job, while a
  restore waits for the phone; `progress.resendAt` says from when. `PHONE_OUTDATED` is the code for a phone whose Zalo is
  too old to sync.
- **A contact card with the phone number:** `cardPhone: true` with `cardUserId`; `CARD_NO_PHONE` when Zalo does not show
  the number to this account. A received card's `contact` has `qr`, the address of its QR picture.
- **More on a conversation's last message:** `removed` with `removedBy`, `expired`, `undecryptable`; and `notSynced` on a
  conversation whose newest message Zalo knows and the cache does not hold. History marks `undecryptable` messages too.
- **A reminder in a chat names its reminder:** `reminder` (`reminderId`, `act`, and what the cached board knows).
- **`zalo_lookup_user` says when Zalo warns about a stranger:** `abnormal` (`caution` or `danger`).
- **`zalo_conversation` `hidden` with `countOnly: true`:** how many chats are hidden and whether a PIN is set, without
  asking for the PIN.

#### Changed

- **A refusal by Zalo has a more exact word.** `strangers_refused` is now only code 122; 120 is `stranger_banned`, 124
  `request_pending`, 206 `file_to_stranger`. New: `file_to_page` (205), `file_type` (204), `group_locked` (182),
  `not_authorized` (166), `not_member` (164), `old_app` (211), `pins_full` (268), and `stranger_quota` (804) with the
  time it ends when Zalo says it.
- The page that sets or changes the PIN of hidden chats has clearer words, in Vietnamese and English.

## [4.4.0] — 2026-12-26

The slow download queue was reported and first fixed by [@kenshei](https://github.com/kenshei) (#124).

#### Added

- **A sync says where it is, as data.** `zalo_sync_status` and an account job carry `progress`: `phase`
  (`waiting-for-phone`, `preparing`, `running`, `paused`, `done`, `nothing-to-do`, `cancelled`, `failed`), `percent`
  counted from the conversations the phone has answered for (`null` until it is known), when the phone was asked
  (`askedAt`) and when that request ends (`askEndsAt`), and `code`. It is `paused` while the phone says Zalo is idle there
  and goes on when it is active again. A failed `zalo_sync` job also has `errorCode`.
- **A code for each thing the phone can answer:** `PHONE_REJECTED`, `PHONE_CANCELLED`, `PHONE_BUSY`,
  `PHONE_LOW_STORAGE`, `PHONE_IDLE`, `PHONE_SIGNED_OUT`; `NO_SPACE` when the disk here is full. `PHONE_NOT_CONFIRMED` is
  now only a request nobody answered in time.
- **`zalo_coverage` says why a sync would help** (`syncReasons`): pending gaps, messages Zalo dropped from the offline
  queue, a last run that did not finish, no finished sync yet, encrypted messages stored without their text. With it
  `lastSync`, `lastRun`, `lastConnectedAt`, `sinceLastConnectedMs`, and `unknown`: what this server cannot tell.
- **Which cloud keeps a file:** `mediaCloud` (`my-documents` or `zcloud`) in `zalo_get_history` and `msg history --json`,
  also for a file already downloaded. `mediaInCloud` is unchanged.
- **Voice to text says whether asking again can help:** `failure` (`{code, canRetry}`) on a transcript with no text, and
  the same on a refused request (`VOICE_RATE_LIMITED` when Zalo was asked too often). `account status` says whether Zalo
  offers it on the account.
- **What Zalo allows the account, in one place:** `limits` in `account status --json` and `zalo_read` `account-status`:
  recall time, auto-delete times, quick messages, polls, forwards, files, original photos, pins, invitations and the
  numbers of the zBusiness package. Each is `{value, source}`: Zalo's own number for this account (`zalo`), or the one
  Zalo assumes when the login does not carry it (`default`); a number that depends on a plan not known is `null`. It
  comes from the settings the login already received: no further request.
- **A message a group's owner or admin deleted for everyone is kept as such.** It stays as a `deleted` placeholder with
  `removed: "delete-for-everyone"` and `removedBy` (who, when Zalo says) in `zalo_get_history`; before, it left the cache
  like one deleted for this account only. `listen` reports it as `deleted_for_everyone`.
- **`join_invite` and `group join-invite` say whether the account joined:** `status` is `joined`, or `waiting_approval`
  when an admin has to approve first, which was an error before.

#### Changed

- **Limits checked here are now Zalo's, and the account's own when the login carries them.** A quick message takes a
  shortcut of 20 characters (was 50) and a text of 2,800 (was 2,000); a product a name of 120 (200), a price of 12 digits
  and a description of 3,000 (5,000); a catalog a name of 36 (200); a poll question 200 characters and an option 120, also
  when added later (no check before); `find_phones` 30 numbers a call (50); a group 50 new people a call (100); one person
  10 groups a call (100); an auto-reply rule 50 chosen people (100); a report 10 messages (50). The commands check the
  same as the tools.
- **1 hour auto-delete is refused when the account's zBusiness package does not have it**, before anything is changed.
  When the package is not known, Zalo decides.
- **Finding the attachments still to download no longer reads every message with one.** The queue has an index of its
  own, built once by a running daemon beside the search index; until then it is read as before. On 300,000 made-up
  messages a page took 40-50 ms and now takes 0.01-3 ms.

#### Fixed

- **An active phone is no longer taken for an idle one.** Zalo's status 1 means active; it started the clock that ends a
  sync when the phone stays idle.
- **"Your phone is signed out of Zalo" is no longer reported as this account's own sign-out** (`NOT_SIGNED_IN`).
- **The fleet controller's logout and removal work again.** Since 3.0.0 the commands behind them need `--yes`, which the
  controller did not send: the account was stopped, and nothing was signed out or deleted. It now sends it, once its own
  confirm token was accepted.
- **A failed logout or removal no longer leaves the account stopped.** The controller starts its daemon again and answers
  with the command's own reason. A removal that stopped halfway says what is left (`left`), and the same request finishes
  it; before, an account already off the list could not be finished.
- **Removing any account through the fleet controller signs its device out at Zalo**, not only the active account. Both
  answers say whether Zalo confirmed it (`signedOut`). The question before a logout says so too: it said the phone would
  still list the device.
- **`account remove` finishes for an account whose saved login can no longer be opened** (its key is gone).

## [4.3.1] — 2026-12-26

#122 and #123 came from [@kenshei](https://github.com/kenshei).

#### Fixed

- **A picture just sent can be opened again.** For the first seconds Zalo's file server may answer 404 for a new
  picture's link. That answer was remembered as final, so the picture could not be fetched later either. A 404 is now
  remembered only for a message more than an hour old, or one whose time is unknown. A picture already remembered as
  gone this way is asked for again by `sync-media --retry-dead`.
- **Messages restored from the phone show their text styles.** `zalo_get_history` and `msg history --json` left out
  `styles` for them, because their text sits in another place in the stored record.

## [4.3.0] — 2026-12-26

#105 to #109 came from [@kenshei](https://github.com/kenshei).

#### Added

- **Styles and mentions can be sent as ranges**, for a chat client with its own editor. `zalo_send_message` takes
  `styles` (`[{start, len, st}]`) and `mentions` (`[{start, len, userId}]`), `msg send` takes `--styles` and
  `--mentions`, in the shape the history returns, so a message can be read and sent again unchanged: bold, italic,
  underline, strike, four colors, small, large and very large, bullet and numbered lists, indents. The text goes exactly
  as written; a range that does not fit it is refused with the reason and nothing is sent. The library exports
  `checkRanges`.
- **Messages say whom they tag, and pictures which album they belong to.** `zalo_get_history` and `msg history --json`
  carry `mentions` (also on live messages) and `album` (`{id, index, count}`).
- **Contacts can be shown as Zalo shows them.** `details: true` (off by default, so an agent's replies do not grow) adds:
  - `zalo_friend` `list`: `avatar`, `birthday`, `business`, `official`; `received_requests` and `sent_requests`:
    `avatar`, `business` and `source`, where the request came from (`phone`, `group`, `card`, `qr`, `username`, ...; a
    number with no word yet is `other` with `sourceCode`).
  - `zalo_get_group_members`: `avatar` and `role` (`owner`, `admin`, `member`).
  - `zalo_group` `invite_boxes`: `avatar`, `totalMember`, `inviterId`, `inviterAvatar`, `expiresAt`; `pending`: `avatar` and
    `addedBy`.

  `group members --details` gives the same as the tool, and `friend recommendations` and `friend sent-requests` with
  `--json` carry `source` beside the fields they already had.
- **Messages carry what a chat screen draws**, the same in `zalo_get_history`, `zalo_get_messages`,
  `zalo_wait_for_message`, the webhook and `msg history --json`:
  - always, only when set: `forwarded` (`true`), `urgency` (`important`, `urgent`), `countUnread` (`false` when Zalo does
    not count the message as unread; the unread counts leave it out too), `expiresAt` (epoch ms, for a message with an
    auto-delete time; the cache still keeps it), and in `replyTo` the quoted message's `type` and the quoted `part`.
  - with `details: true` (`msg history --details`): `media` (address, small picture, width, height, a video's duration),
    `file` (`name` with its extension, `ext`, `folder`), `link` (`url`, `title`, `description`, `thumb`, `site`,
    `caption`), `contact` (`userId`, `name`, `phone`, `avatar`), `location` (`lat`, `lng`, `title`, `address`) and
    `replyTo.thumb`; and on this account's own messages `seenBy` and `deliveredTo` (user ids; someone who read a message
    is only in `seenBy`), kept from the receipts the listener saw.
- **Live messages say as much as the history**: `voice`, `fileSize`, `sticker`, `styles` and `album` too.
  `msg history --json` carries `cliMsgId`, `msgStatus`, `replyTo` and `hasAttachment`, as the tool.
- **`zalo_friend` `suggestions`** lists the people Zalo suggests as friends (`limit`, `details`).
- **`clientEvents` also tells who is typing**: a `typing` event (`threadId`, `userId`, `action` `typing` or `fsending`),
  gone after the time Zalo shows it. Off by default, as the others.
- **`clientEvents` tells a chat client what changed elsewhere**, off by default as before: `receipt` (delivered or seen,
  up to which message), `recall` (the account's own), `message_deleted`, `conversation_deleted`, `friend`, `group`,
  `board` (pins, notes, polls, reminders), `reminder_due`, `conversation_state`, `account_state_changed`, `presence` and
  `resync`. `reaction` gains `icon` and `count`. One shape for all, in docs/configuration.md under "Client events". Never
  for a hidden chat, unless `hiddenChats` is `include`.
- **An event that happened while the client was away says so**: `catchUp: true` on friend, group and control events read
  back on connect, in `listen` and in `clientEvents`.
- **`listen --events receipt`** and **`auto-reply`**, and `reminder_due` under `reminder`: a reminder now, in 30 minutes
  or in a day. Friend and group events carry `act`, Zalo's own name of the change.
- **More changes made elsewhere have a name**: `bank_accounts_changed`, `oa_block_changed` and `stickers_changed`
  (`listen --events settings`), `block_sharing_changed` and `poll_changed` (`--events conversation`); in `clientEvents`
  they are `account_state_changed`, `conversation_state` (`blockSharing`) and `board`.
- **A refusal says why in one word**: `blocked`, `you_blocked_them`, `strangers_refused`, `not_allowed`,
  `account_deactivated`, `rate_limited`, `spam_flagged`, `banned`, `file_too_large`, `file_too_small`, `image_too_small`,
  `auto_reply_limit`, `active_auto_reply_limit`, `duplicate_keyword` or `size_not_supported`, in the error text with Zalo's number and on the
  library error's `reason`. On `spam_flagged` and `banned`, stop sending. Zalo's own words come in the session's language
  when it sends them so.
- **A quick message can have a picture**: `quick-msg add|update --photo <path>`, and `file` or `filePath` in
  `zalo_quick_message`.
- **Reactions received are acknowledged as delivered** every half hour, as Zalo does; `--no-delivered-receipts` turns it
  off with the others, and a refusal from Zalo ends it until the next start.
- **A reaction can be taken back**: `zalo_react` `remove: true`, `msg react <msgId> <threadId> --remove`.
- **A picture can be quoted** (#107). `msg send --quote` and `zalo_send_message`'s `quoteMsgId` accept a photo, GIF or
  doodle, in a 1-1 conversation or a group, sent as Zalo does it, so the reply shows the picture.
- **Every other kind Zalo quotes can be quoted too**: voice messages, videos, files, stickers, links, contact cards and
  locations.
- **Jump to an old message**: `zalo_get_history` `around` and `msg history --around <msgId>` give the messages on both
  sides of one, with `hasMore` and `hasNewer`. For a group and My Documents Zalo is asked for them, so the message need not
  be in the cache.
- **"Sending a file" can be shown** like typing: `msg typing --file` or `--folder` (`--client-id`, `--cancel`),
  `zalo_conversation` `typing` with `file: true`.
- **A report of a person can carry evidence**: their messages (`msg report --msg-id`, `zalo_conversation` `report`
  `msgIds`) and pictures (`--image`).
- **A phone call says whether it was missed** (#109). Its text is "Cuộc gọi" either way. `zalo_get_history`,
  `msg history --json` and the live messages (`zalo_get_messages`, `zalo_wait_for_message`, the webhook) now carry
  `phoneCall`: `{missed, reason, video, duration}`. `missed` means nobody took the call and `reason` says why
  (`busy`, `no_answer`, `rejected`, `canceled`, else `null`); `duration` is in seconds, `null` for a missed call. Only
  one-to-one calls have it.
- **`zalo_search_messages` takes `counts`** (#106): `false` leaves out the matches per type, the slow part of a search
  for a common word (the reply then has no `counts`). The default does not change.
- **The conversation list can say what the account set on each conversation.** `zalo_list_conversations`
  `include: ["state"]` and `conv recent --state` add `archived`, `mutedUntil`, `labels`, `markedUnread` and
  `autoDeleteTtl`. A running `listen` or `mcp start` reads them after it connects and follows changes made on other
  devices, so the list stays right after a reconnect. `zalo.db` gets three columns by itself.
- **A chat's photos, files and links without a search word.** `zalo_search_messages` with `types` and no `query`, or
  `msg search --type media`, pages them newest first, with the sender and date filters, each with its size, album and the
  `media`, `file` or `link` that `details` gives in the history.
- **Zalo's own galleries of a group and of My Documents** as the reads `group-media`, `group-media-recent`,
  `mydocs-media` and `mydocs-media-recent`, and the sticker packs as `sticker-categories` (`read run`, `zalo_read`).
  Not yet seen answering on a live account, and marked so.
- **Only the small picture**: `zalo_view_media` `size: "thumb"`, without downloading the media.
- **A sticker search with what a picker needs**: `zalo_sticker` `search` `details: true`, `msg sticker-list --details`
  (category, type, picture).
- **How far an upload is, and stopping it.** A `zalo_send_message` call with a progress token hears
  `notifications/progress` in bytes while its files go up; cancelling the call stops the upload and nothing is sent. On a
  terminal `msg send-file` and its kin show a percentage. The library exports `watchUploads`.
- **A row's state also says `isFriend` and which unread message names the account** (`mention: {msgId, kind}`, `me` or
  `all`), so a client can jump to it.
- **Labels**: `zalo_label` `rename` and `label rename` also change the color and emoji; new `label assign`,
  `label unassign` and `label reorder`.
- **Auto-delete after 1 hour** (`1h`), as Zalo offers. A refusal because the other person's Zalo is too old says so.
- Reads `sticker-effect` and `sticker-ai`, write `sticker-sets-update`; not yet run on a live account.
- **`conv mute -d` takes `1h`, `4h` and `8am`**, the times Zalo offers. `conv muted` and `zalo_conversation` `muted` say
  `mutedUntil` and whether mentions and reminders are silent too.
- **Friends**: `friend blocked` and `zalo_friend` `blocked` list the people you blocked. A request can say where you know
  the person from (`friend add --source`, `--group`; `zalo_friend` `send` `source`, `groupId`). With `details: true`,
  `list` adds `status`, `gender`, `phoneNumber`, `globalId`, `isBlocked`, `closed`; `status` adds `requestSeen` and
  `addFriendPrivacy`; `received_requests` adds `expired`; `find_phones` adds `avatar` and `isFriend`.
- **Reminders can repeat on chosen weekdays or every year, remind only you, and be answered**: `reminder create` and
  `edit` take `--days`, `--repeat yearly` and `--only-me`, and `reminder answer` accepts, rejects or takes the answer
  back; `zalo_reminder` has `days`, `onlyMe`, `repeat: "yearly"` and the action `answer` (groups only).
- **Pins of every common kind.** `msg pin` and `zalo_note` `pin_message` take photos, GIFs, doodles, videos, files and
  links as well as texts. `group pin-item` / `unpin-item` and `zalo_note` `pin_item` / `unpin_item` (`kind`) do a
  group's notes, polls and reminders. `msg pins` lists what is pinned, and `zalo_note` `list` takes a DM's `threadId`.
- **A group note can be removed**: `group note-remove`, `zalo_note` `remove`. It is asked about first, as every removal.
- **Polls**: `--pin` / `pin` pins a new poll (`pinError` says so when it was created but not pinned); `poll info --details` and
  `zalo_poll` `info` `details` name the voters.
- **Groups**: `zalo_group` `info` with `details` adds `approvalOn`, `globalId`, `subType`, `status`, `version` and
  `e2ee`; `blocked` adds `avatar`.

#### Changed

- **Forwards go out as Zalo sends them.** Photos, files, GIFs, voice messages, videos, locations, stickers and links are
  now shown as forwarded, keep their first source and go by the address they already have: nothing is uploaded, and a
  photo or file no longer has to be downloaded first. The downloaded copy is uploaded only when Zalo no longer renews the
  address (`uploaded: true`). The reply lists `sent` (`[{msgId, cliMsgId}]`).
- **A message sent to a conversation with auto-delete on disappears like the ones sent from the phone.** Every send
  carries the conversation's auto-delete time (`msg send-voice --ttl` still overrides it, 0 for none) and the group's
  visibility.
- **Photos carry their sizes and an album its layout**, so the receiver sees the album in shape while it loads.
- **A friend request event names the other person.** In `listen`, `threadId` of `friend_request`, `undo_request` and
  `reject_request` is now whoever is on the other side; a received request named the account itself. `isSelf` says who
  acted. **A script that read `threadId` there must use it as the other person.**
- **More group events have a name in `listen`** instead of `group_unknown`: `group_join_accept`, `group_invite_multi`,
  `group_remove_multi`, `group_group_type`, `group_update_status`, `group_new_group_invitation`,
  `group_update_group_invitation`, `group_remove_group_invitation`, `group_add_media`, `group_remove_media`,
  `group_suggest_groupboard`, `group_force_sync`. **A script that read them as `group_unknown` must read the new name.**
- **More friend events have a name in `listen`** instead of `friend_unknown`: `call_blocked`, `call_unblocked`, `pinned`,
  `unpinned`, `close_friend_added`, `close_friend_removed`, `request_sent`, `friend_list_changed`, `pins_reordered`,
  `pins_changed`, `phone_number_searched`, `phone_number_search_reminder`.
- **`friend add` to someone who had already asked you** reads the status again and answers `nowFriends: true` when you
  are friends by now; when that is not confirmed it is still an error, in clearer words.
- **`group invite-boxes` and `zalo_group` `invite_boxes` read every page** instead of the first; `page` picks one.
- **`group add-member`, `group create` and their actions say why someone was not added.** The tool's reply adds
  `reasons` beside `errorData`, only when a code's meaning is known.
- **`reminder list` and `zalo_reminder` `list` report a refusal from Zalo as an error** instead of an empty list.
- **`read run emoji-status-friends` reads every page** and takes `version`, `maxEmojiStatusId`, `fromUid` and `page`;
  `emoji-status-config` takes `version`. The whole avatar gallery is paged by the photo the page before ended at.
- A poll with more than 30 options and a report text over 1000 characters are refused before anything is sent.
- **A page of a search for a common word comes back in milliseconds** (#106). With a `limit`, the newest messages are read
  first instead of collecting and sorting every match; a word common only long ago still comes from the index. The
  results and their order are the same.
- **`conv pinned` and `zalo_conversation` `pinned` list the pins of both tabs**; those of archived conversations are also
  named apart (`otherTabConvs`, `otherTab`).
- **`conv archive --json` says `needSync`** instead of `needResync`, which looked for a field Zalo does not send; the
  list is then read again, and `archived` is what it says.

#### Removed

- The library export `renewLink`: nothing used it, and the request it made was not the one Zalo expects.

#### Fixed

- **A reaction to a photo, sticker, file or other media names its kind**; it was always sent as one to a text.
- **What was read while Zalo dropped part of a queue is asked again**, so chats read on the phone do not stay unread here.
- **A message the other side read shows as read.** A delivery that also says "seen" was stored as delivered only, and a
  receipt changed only the message it names, not the account's earlier ones. One that only the account's own devices sent
  no longer counts as delivered.
- **A 1-1 pin, a poll and a forced board refresh mark the stored board stale**, so the next `sync-boards` reads it again.
- **Editing a reminder keeps what you did not name.** The days of a weekly reminder and "only me" are read first and sent
  back, where an edit left them out before.
- **A pin too many is refused before it is sent**, with the number Zalo keeps in that tab.
- **An upload that ran into `--upload-timeout` stops**, so a send reported as failed no longer goes out later.
- **Pinned conversations in Zalo's order.** A list an earlier version stored upside down is put right by itself after the
  next connect, and several conversations pinned at once keep their order.
- **Pinning an archived conversation** pins it in the Other tab, where it is.
- **`zalo_send_message` no longer drops an option without a word.** `quoteMsgId` and `urgency` now also work with the
  `text` of files (it goes out as its own message before them); with a sticker, voice message, video, link, card or QR,
  and with files that have no `text`, the call is refused and nothing is sent. So are a `text` with `cardUserId`, and
  `format: "markdown"` for the caption of a link or a QR. Mentions in a QR's caption are sent as mentions.
- **A forwarded text keeps its styles**, and a message that was itself forwarded keeps its first source, as Zalo does.
- **`zalo_get_history` names a message's kind the same way whether it comes from the cache or from Zalo** (`photo`, not
  `chat.photo`).
- **An auto-reply for friends no longer answers strangers.** `zalo_auto_reply` `scope: "friends"` sent Zalo's code for
  strangers, and `"strangers"` the code for chosen friends with nobody chosen. The words now send what they say:
  `friends` is every friend, `strangers` only people who are not friends, and the new `friends_include` and
  `friends_except` take `userIds`. `auto-reply --scope` takes the same words. **Its numbers mean what Zalo means by
  them: 0 everyone, 1 strangers, 2 chosen friends, 3 friends except the chosen** (the help said 1 friends, 2
  strangers; the number sent has not changed). User ids with no scope make a rule for those friends only, not for
  everyone; an audience that does not hold together is refused. The list names each rule's `audience`. **Check rules
  made for friends or strangers with an earlier version.**
- **Changing one thing no longer resets the rest.** Zalo's updates replace the whole item, so each is now read first, what
  is not given is sent back as it was, and nothing is changed when it cannot be read:
  - an auto-reply rule keeps its text, window, days, audience and on or off state (an update used to turn a disabled rule
    on, for everyone, for a year);
  - a quick message keeps its picture (`--remove-photo`, `removePhoto` take it away);
  - a product keeps its photos, creation time and other fields (`--no-photos`, `photoUrls: []` take the photos away);
  - a renamed catalog keeps its cover.

  In these updates every field is now optional.
- **`profile update` never makes up a birthday or a gender.** With none in the profile it sent 2000-01-01 and male; it is
  now refused and says what to give. A business account's description, category, address, website and email are sent back
  with the change instead of being left empty.
- **A live group event names its people** (#105). Someone joining, being added, leaving, being removed or blocked, or
  becoming or ceasing to be a deputy is stored as the sentence Zalo shows ("A được B thêm vào nhóm") instead of
  `[group_event join]`. Where Zalo shows no line (someone left quietly) or a name is missing, the marker stays.
- **`friend block-feed` and `zalo_friend` `block_feed` say what they do** (#108). They were described as hiding a user's
  posts from your feed. Zalo's call does the reverse: it stops that user from seeing your posts ("Chặn người này xem nhật
  ký của tôi"). Only the descriptions and the CLI's success line change; the call, its inputs and its reply are the same.

## [4.2.0] — 2026-12-25

**4.2 lets the owner say what each agent may do on its own, and goes back for messages an older engine missed.**
Everything new is off or additive: an upgrade from 4.1.0 needs no change.

#### Added

- **`routing.agents[i].powers`** (optional): what one agent may do on its own. `work: false` lets it only answer: in the
  conversations whose messages were sent to it, naming the message, the owner's included; anything else is refused
  `NO_WORK_POWER`. `risky` says who confirms the actions asked about first: `ask` (the owner, each time, whatever
  `confirmMode` says), `account` (as `confirmMode` says) or a list of kinds the agent may confirm itself. `workUntil`
  and `riskyUntil` end a power at a time, read at each call. The agent is told its powers on connect and by `zalo_inbox`
  `whoami`; each use is a `power` routing event (ids only). An agent without `powers` works as in 4.1.0. See
  `docs/configuration.md`.
- **`coverage` system event** for a chat client that turned `clientEvents` on (#86, asked for by
  [@kenshei](https://github.com/kenshei)): after a catch-up, how many missed messages came back and whether some may
  still be missing, as counts and times. It reaches nobody else and wakes no agent.
- **`zalo_coverage` says `askedAgainAt`** on a pending gap that Zalo's offline queue was asked for again.

#### Fixed

- **A gap left behind by an engine before 4.1.0 is asked for again** (#86, reported by
  [@kenshei](https://github.com/kenshei)). 4.1.0 stopped new gaps from being skipped; one the saved position had already
  passed still waited for a phone sync. The daemon now asks Zalo's offline queue for it, once per gap, after the normal
  catch-up. What comes back is stored and handed to no agent, webhook or notifier, because it is old. The gap closes only
  when the queue proves it still held all of it; else it stays pending and `zalo-agent sync` is still offered.
- **A catch-up that did not finish is tried again on the same connection** (#86), after 1, 4, 15 and 60 minutes, instead
  of only at the next connect. It stops when the connection drops or Zalo answers with an error.
- **`zalo_cloud` `plan` and `apply` accept `msgIds`.** The input check refused every real message id.

## [4.1.0] — 2026-12-25

**4.1 gives a chat client what it needs to draw a conversation, and stops losing messages around a dropped
connection.** History says who reacted, which sticker, how a text is formatted; the conversation list comes with last
messages, unread counts and pins. Everything new is off or additive: an upgrade from 4.0.0 needs no change.

#### Added

Asked for by [@kenshei](https://github.com/kenshei), who builds a chat client on this server and sent patches for each:

- **`zalo_get_history` and `msg history --json` say more about a message**, each only where it has it: `reactions`
  (`num`, `icons`, `users`; #82), `voice` (`url`, `duration`, `wave`) and `fileSize` (#83), `sticker` (#85) and
  `styles`, the text's formatting ranges (#88).
- **`clientEvents`** (`ZALO_MCP_CLIENT_EVENTS`, default off; #83, #87): the live buffer also carries the messages the
  account sends itself and the events `reaction` and `read_state`, for the owner's connection bound to no agent and
  `mcp wait --client-events`. Agents, the Companion and the webhook get what they got before.
- **`preapproveVoiceToText`** (`ZALO_MCP_PREAPPROVE_VOICE_TO_TEXT`, default off; #83): the owner approves `voice-to-text`,
  and no other write, ahead of time; the call still says `confirm: true`.
- **`media.onOpen.threads` and `media.onOpen.maxBytes`** (runtime policy, default off; #84): in the listed conversations,
  videos and files over 30 MB wait until the message is opened. Zalo's links expire, so one opened much later may be gone.
  `sync-media --msg <msgId>` fetches one message's media.
- **One exact sticker** (#89): `stickerId` in `zalo_send_message`, `msg sticker <threadId> --id <stickerId>`.

Also new:

- **`routing.aiMarkRequired`** (default `false`: no change): with `true`, every text an MCP caller sends starts with
  `🤖`. The voice `assistant` puts the agent's mark, with `🤖 ` in front of a custom one that lacks it; the voice `me`, a
  connection bound to no agent and one bound to an agent turned off put a bare `🤖`. Also on notes, reminder titles, poll
  questions and added options, friend request messages, auto-replies, and OA and Zalo Bot texts through `zalo_official`.
  Each later message of a text split into several starts with a bare `🤖`.
  The agents are told on connect that it is always there and never to deny being an AI when sincerely asked.
- **`zalo_inbox` `resend`**: a Companion that was away longer than `webhookMaxAge` asks for the messages that were
  dead-lettered meanwhile. The expired messages and recalls go to the webhook again, in order, behind the live events and
  flagged `recovered: true`; what the receiver refused stays dead-lettered. Answers `{resent}`; refused to other agents
  (`NOT_COMPANION`) and without a webhook (`NO_WEBHOOK`). `mcp webhook retry` is unchanged.
- **`routing.unmarkedCredentials`** (default empty): the credentials through which people or the service itself write;
  their texts stay as they are. See `docs/configuration.md`, "Agents sharing one account".
- **`zalo_list_conversations` and `conv recent --json` show what a chat list shows**, from the cache with no extra
  request, each field only where it is known: `lastMessage` (`msgId`, `senderId`, `senderName`, `fromMe`, `type`, one line
  of `text`, `at`), `unreadCount`, `mentioned` (an unread @ of the account or @All, groups) and `pinned`; the tool also
  `avatarUrl` and `memberCount`. A caller who may only see a conversation's name gets no `lastMessage`.
- **`mediaInCloud` in `zalo_get_history`** (by [@kenshei](https://github.com/kenshei), #98): the message's file is not
  downloaded, the local zCloud index lists it and the account's cloud key is stored, so `zalo_view_media` can still
  fetch it. A client can tell an old picture it may open from one that is gone.

#### Changed

- **Repeated reactions count** (#82): one person tapping an icon three times counts three, as Zalo shows it, and a removal
  clears that person's. The stored reactions get a count (old rows: 1); a frame delivered twice still counts once.
- A sticker is sent and forwarded with its own category and type, looked up where the message or the search does not say;
  before, a missing type was guessed. A sticker Zalo says too little about is refused.
- **Pinned conversations come first** in `zalo_list_conversations` and `conv recent`, the last pinned on top, then the
  others by their last message, as Zalo lists them; a `limit` counts them too. A sync no longer resets when a
  conversation was pinned.
- **The Companion's call names match without accents and with their words run together** in groups and DMs, as in My
  Documents: `@BeNa`, `@Bé Na` and `#bena` all call "Bé Na". Two assistants in a group whose names differ only that way
  now count as sharing a name, and the names of `routing.peers` compare the same way. Route trigger words are unchanged.
- `zalo_inbox` `whoami` gives `mark: null` for an agent that is turned off, as its texts carry none (with
  `aiMarkRequired`: `🤖`).

#### Fixed

- **A file fetched from zCloud is no longer damaged at its end** (by [@kenshei](https://github.com/kenshei), #96). In
  the block-by-block kind only full 4096-byte blocks are encrypted; the shorter last one was decrypted all the same,
  which scrambled it. Files fetched before keep the damage until they are fetched again.
- **A message missed in a drop is no longer skipped when a new one arrives before the catch-up** (reported by
  [@kenshei](https://github.com/kenshei), #86). From the moment the socket is back until a queue's missed messages are
  all in, the saved position stays where it was before the gap, as Zalo keeps it: a live message no longer moves it.
  It survives a catch-up that failed, several reconnects and a restart, so the next connect asks from the same place.
  Live messages are still stored, announced and acknowledged at once.
- **Media of a restored message whose sender is still unknown is found in zCloud** (by
  [@kenshei](https://github.com/kenshei), #97). Such a row keeps an opaque sender id, which no zCloud key spells; it
  now takes the only backup of its client message id in its conversation, and none when there are two.
- A gap closes when one queue was read in one catch-up and the other in the next, or one queue in parts; before, it
  stayed pending until a phone sync although every message was back.
- **A restore knows the account's own messages at once** (by [@kenshei](https://github.com/kenshei), #95). Its opaque
  sender id is read from its profile, so its messages no longer wait for a sender lookup, nor stay under that id when
  Zalo limits lookups. Rows restored before are not changed.
- A message the catch-up brought is not announced a second time if Zalo also pushes it live, and what one queue brought
  is handed on as soon as it is stored, not after the other queue answered.
- **Listing conversations no longer holds up the server on a large cache** (by [@kenshei](https://github.com/kenshei),
  #94). The unread count read every cached message of every conversation with a read mark; it now starts at the
  message the mark names, less a day. The counts are the same.

## [4.0.0] — 2026-12-22

**4.0 moves the MCP server to the 2.x MCP library and changes how a message calls an agent.** The server speaks
protocol revision 2026-07-28 beside 2025-11-25 and older on the same stdio and HTTP endpoints, asks a guarded action's
question inside the call, runs `zalo_sync` as a cancellable task, serves the Agent Skills over MCP, and lists its tools
in half the size. The Companion Router calls an agent by its routes' trigger words only, wants a real mention of the
account before a typed call in a group, and gives every responder a voice per audience. The command reference is now
the `zalo-cli` skill's `references/`, and the `skill/` folder is gone.

#### ⚠️ Breaking changes at a glance

Each one is described in its section below.

- **`callId` is no longer a tool input** (deprecated since 3.12): send `forMsgId`, the id of the message being
  answered. Only `zalo_inbox` still reads `callId`.
- **The engine needs `@modelcontextprotocol/server` 2.x** in place of `@modelcontextprotocol/sdk` 1.x. A program that
  embeds the engine and imported the 1.x SDK through it moves too; `createMCPServer` resolves to the stdio connection's
  handle (`close()`), not an `McpServer`.
- **In a group, a typed call needs a real Zalo mention of the account first** (`@Account #dev …`), from anyone but the
  account itself. A bare `#dev`, or `@dev` in call position, no longer calls in a group. DMs, a reply quoting a
  responder's message, and a call typed on the account itself work as before.
- **A routed agent is called by its routes' trigger words only.** Its short name (`@dev`, `#dev`) and any name listed
  for it in `routing.callNames` call nobody; `routing.callNames` and `routing.callForms` now apply to the Companion only.
- **`routing.mentionCalls` defaults to `{self: false, all: true}`** (it was `{self: true, all: false}`): a mention of the
  account no longer calls the Companion unless `self` is on, and another person's @All calls it.
- **An agent that is turned off hands its message to the Companion first**, before the default route's target, and the
  Companion's `call.by` is the call the message was (`trigger`, `mention`, `reply`, …), no longer `fallback`.
- **A connection bound to no agent sees every message** with routing on (the owner's own key, the account's CLI or
  stdio), routed or not; before, only the messages no route had taken.
- **`skill/` is removed.** The command reference is `skills/zalo-cli/references/` (one file per command group, index
  `commands.md`), the CLI guide `docs/cli-guide.md`; the Vietnamese MCP guide is gone (the wiki's MCP Server pages hold
  it).

#### Upgrading from 3.x

1. **MCP clients keep working without a change.** A client that opens with `initialize` (protocol 2025-11-25 or older)
   is served as before, over stdio and over HTTP on the same `/mcp` and `/mcp/a/<slug>` with the same bearer token or
   OAuth. A client on 2026-07-28 (`server/discover`) gets the new parts on its own: confirmation forms in the call,
   `zalo_sync` as a task, skills over MCP. Reload the tool list after updating: the descriptions are shorter (the
   guidance moved into the skills), and a file input is one flat object, a path string or exactly one of `{fileId}`,
   `{url, name?}` or `{data, name, mimeType?}`.
2. **Agents and bots answering a message send `forMsgId`** (the message's `msgId`) where they sent `callId`.
3. **Check how people call your agents** (`docs/configuration.md`, "Agents sharing one account"):
   - Give each routed agent the trigger words people type, on its routes (`word` / `words`), and take agents' names out
     of `routing.callNames`: an agent's short name and its call names no longer call it.
   - In groups, people mention the account first (`@Account #dev …`). A reply to an agent's own message still reaches
     it without a mention.
   - To keep 3.x's mention behavior, set `routing.mentionCalls` to `{"self": true, "all": false}`.
   - `voice` (`assistant` or `me`) on an agent (`routing.agents[i].voice`) or a Behaviour group
     (`routing.access.groups[j].voice`) says how it speaks to people. An agent with none keeps what `routing.marks` and
     `markDisplay` said (both still accepted, mapped on read); set `voice` to make it explicit.
4. **Skills:** install them with the wrapper's `zalo-mcp init --skills claude|agents|both` (`--cli` adds `zalo-cli` for
   a shell agent), and remove an older copy of `skill/` from a client's skills folder. Links or scripts that read
   `skill/…` move to `skills/zalo-cli/references/…` or `docs/cli-guide.md`.
5. **A program that embeds the engine** depends on `@modelcontextprotocol/server` 2.x instead of
   `@modelcontextprotocol/sdk`, and treats `createMCPServer`'s result as the stdio connection's handle.
6. **Nothing on disk is migrated.** 4.0 reads a 3.x home, `zalo.db` and `mcp-config.json` as they are; each account
   folder gains `mcp-sync-jobs.json` (the last ten sync jobs) and, for a client using tasks, `mcp-tasks.json`.

#### Added

- **The MCP server speaks protocol revision 2026-07-28 as well as 2025-11-25 and older** (`@modelcontextprotocol/server` 2.x, replacing `@modelcontextprotocol/sdk` 1.x). Over stdio (`serveStdio`) a client that opens with `server/discover` gets 2026-07-28 and one that opens with `initialize` the 2025 protocol; over HTTP (`createMcpHandler`) both are served on the same `/mcp` and `/mcp/a/<slug>`, stateless, with the bearer, OAuth and every side route as before. Lists carry `ttlMs`/`cacheScope: private` for 2026-07-28 clients.
- **Guarded actions ask in the call.** A 2026-07-28 client that declares form elicitation gets a guarded action's question (one "Yes, do it" checkbox) back as `input_required` and repeats the call with the answer; the action runs only on an accepted `confirm: true`. The question's state is sealed (HMAC) and bound to the caller, the tool, its arguments and five minutes, so an answer counts only for the call it was asked in. In `agent` mode such a client is asked instead of refused when `confirm` is missing. Every other client keeps `dryRun` / `confirm` / `secureUrl`; secrets (the hidden-chat PIN, the approver password) are still asked only on the secure page.
- **`zalo_sync` as an MCP task.** A 2026-07-28 client that declares the tasks extension (`io.modelcontextprotocol/tasks`) gets the sync job as a task: `tasks/get` reads its progress line and, when it ends, the job as `zalo_sync_status` returns it; `tasks/cancel` cancels the job. Tasks are kept in the account folder (`mcp-tasks.json`), so a result outlives a restart.
- **Sync jobs survive a restart and can be cancelled.** The last ten jobs are kept in the account folder (`mcp-sync-jobs.json`); a job that was running when the server stopped reads `interrupted`. `zalo_sync` takes `cancelJobId`: `messages` and `media` stop at once and keep what they stored; the other stages finish what they started and report `cancelRequested`.
- **Skills over MCP.** The package's `skills/` folder is served with the skills extension (`io.modelcontextprotocol/skills`: `skills/list`, `skills/get`, files as resources) to clients that support it; `ZALO_MCP_SKILLS_DIR` points elsewhere. A missing or empty folder serves none. The eight MCP skills are served; `zalo-cli` is not (its commands are already the `zalo_*` tools): a skill whose frontmatter `metadata` says `"mcp": "false"` is left out of `skills/list` and its files are not readable.
- **Every tool carries all five behavior hints** (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), honest for the tools that mix reading and changing actions. The read, list, search, history and status tools declare an `outputSchema` and answer with `structuredContent` beside the same JSON text and a one-line summary; `zalo_view_media` and `zalo_profile` add a `resource_link` when the reply names a download `url`. `zalo_send_message` and `zalo_get_messages` carry `_meta["anthropic/alwaysLoad"]`.
- **Cancel and progress.** `zalo_wait_for_message` ends when the client cancels the call and, given a progress token, sends a progress heartbeat every 20 s; `zalo_get_history`'s fetch stops before its socket scan on a cancel and reports its steps as progress.
- **OAuth: client ID metadata documents (CIMD) beside dynamic registration.** In `automatic` mode a client may name itself with an https `client_id`; the server reads its name and redirect URIs from that URL (https only, never a loopback, private or link-local address, no redirects, 16 KiB, 5 s) and keeps it like a registered public client. The authorization server metadata says `client_id_metadata_document_supported: true`; `/register` stays.
- **Agent Skills for AI clients, in the npm package: `skills/<name>/SKILL.md`.** Eight small skills written for the MCP tools, one per task: `zalo-messaging`, `zalo-history-search`, `zalo-sync-media`, `zalo-groups-friends`, `zalo-guarded-actions`, `zalo-routing-agents`, `zalo-official`, `zalo-account-settings`; and `zalo-cli` for an agent in a shell (it carries the OpenClaw metadata, is published to ClawHub as `zalo-agent`, and holds the command reference in its `references/`). Each has a `name` equal to its folder and a description that says when to use it, stays near 8 KB (long lists in `references/`), and together they teach every MCP tool. Claude Code reads them from `.claude/skills`, Codex and Antigravity from `.agents/skills`; the wrapper's `zalo-mcp init --skills claude|agents|both` installs the MCP skills, and `zalo-cli` with `--cli` ([docs/skills.md](docs/skills.md)). `tests/unit/skills.test.js` checks frontmatter, sizes, links, tool names and coverage, and that no id, phone number, email, token or internal host is in them.
- **Codex and Antigravity client samples** in `docs/config-samples/clients/`: `codex-stdio.toml`, `codex-http.toml` (`tool_timeout_sec = 330` above the 300-second wait, `startup_timeout_sec`, `default_tools_approval_mode = "writes"` with the read-only tools approved, `enabled_tools`, the token by `bearer_token_env_var`), `antigravity-stdio.json`, `antigravity-http.json` (`serverUrl`, `timeoutSeconds: 330`) and `antigravity-permissions.json` (`permissions.allow` for the reads). `config-samples.test.js` holds them to the real tool list and keeps the guarded tools out of every auto-approval. `docs/configuration.md` §3.1 (and `.vi`) has a table per client.

- **Voice per responder and per audience: `routing.agents[i].voice` and `routing.access.groups[j].voice`** (`assistant` or `me`). An agent speaks to everyone but the owner in its `voice`: `assistant`, as the owner's assistant, with its mark in front of what it sends (`🤖 <name>:` or its own `mark`), or `me`, as the owner, with no mark. A Behaviour group's `voice` wins for its senders; the owner always gets `assistant` (the owner's group takes no voice). Every responder's `call` on a message now carries `voice` for that message's sender, and a send answering a message (`forMsgId`) is marked by that sender's voice (naming none: by the Behaviour group of the conversation's people; My Documents is the owner). `zalo_inbox` `whoami` and `mcp agents` show each agent's `voice`. An agent with no `voice` keeps what the older settings said, mapped on read: `markDisplay` `everywhere`, or `inherit` under `routing.marks: "shown"`, is `assistant`; `none`, `owner`, or `inherit` under `"hidden"`, is `me`. `routing.marks` and `markDisplay` stay accepted.

- **Zalo Bot follow-ups (`bots.<name>.followUpMinutes`, default 15, 0 off, at most 120).** The Bot API gives no reply or quote data, so in a bot's chat a message that calls nobody goes back to the agent that last answered that person there (a DM's one person; in a group the sender of the message the agent answered, its `forMsgId`) within the window, before the routes table and the bot's handler: `route.by: "followUp"`. An explicit call still wins; past the window the usual order applies; an agent turned off hands it on as any message for it (the Companion first, `calledBy: "followUp"`). Kept in memory only: who answered whom and when, no content.
- **A bot's name (`bots.<name>.name`).** The name people see (set in Zalo Bot Creator; `getMe` has only the `bot.…` handle), 1-100 characters, sent by the product that runs the bot. A group message's call is read without its leading "@<name>" mention, so "@Bot Shop @dev …" and "@Bot Shop dev: …" call `dev` as "@Bot Shop #dev …" did; with no name set, "@Bot" and up to four words of the name are left out (ending before a word starting `@`/`#` or ending `:`).
- **`zalo_official` `bot me` on a bot linked to the account** reads `getMe` through the account's bot store (the CLI's own `bot login` store is separate and empty on a server), returning `canJoinGroups` and `accountType` and keeping them in the bot's record.
- **`zalo_wait_for_message` takes `consumer`**, like `zalo_get_messages`: its read cursor is the one a timeout's `cursor` and a bot conversation's wait (below) start from.

#### Changed

- **The command reference is the `zalo-cli` skill's `references/`, in the Agent Skills layout; the `skill/` folder is gone.** The 308 KB `skill/references/command-reference.md` is now one self-contained file per command group in `skills/zalo-cli/references/` (`msg.md`, `group.md`, `conv.md`, `sync.md`, `mcp.md`, `mcp-tools.md`, `fleet.md`, `official.md`, …) with the index `commands.md`, still the source of truth; `login-flow.md`, `listen-mode-guide.md` and `oa-command-reference.md` moved beside them, and `skills/zalo-cli/SKILL.md` links each one. What is for people moved to `docs/`: the CLI guide (`skill/README.md`) is `docs/cli-guide.md`, and the eval scenarios are `tests/evals/eval-scenarios.md`. The Vietnamese MCP guide (`skill/references/mcp-guide.md`) is removed: the wiki's MCP Server pages (English and Vietnamese), `docs/configuration.{md,vi.md}`, `INSTALLATION.{md,vi.md}` and `mcp-tools.md` already held what it said; the CLI-only list in INSTALLATION now names `bot login`, `bot webhook set`, `session renew` and `cloud key …` too. `tests/cli/surface.test.js` now also fails when a command has no row in its group's reference file.
- **Shorter tool descriptions and server instructions.** Descriptions are keyword-first; the guidance they carried is in the `skills/` (and `docs/tool-guidance-moved.md` for what no skill holds yet). The instructions are 2,857 characters (the core rules in the first 512, which Codex reads; Claude Code reads 4,096). The tool list a client loads went from 152,175 to about 77,800 characters (`$schema` and `minLength: 1` are left out of the listed schemas; the server still checks them), and a file input is one flat object instead of three alternatives.
- **⚠️ Breaking: `callId` is no longer an input of the tools** (deprecated since 3.12; `forMsgId` replaces it). `zalo_inbox` still reads it.
- **⚠️ Breaking: the engine needs `@modelcontextprotocol/server` 2.x;** an embedder that imported `@modelcontextprotocol/sdk` through it must move too. `createMCPServer` resolves to the stdio connection's handle (`close()`), not an `McpServer`.
- **One explicit tool middleware layer** (`src/mcp/tool-layer.js`) replaces the five stacked `server.registerTool` patches: Zalo Bot conversations, the fleet lease, the daemon's presence, the caller's access, the per-account id check, in that order. The lease is now checked before presence, as its comment always said, so a tool whose lease ended wakes nothing.
- **docs: Claude Code reads MCP servers from `.mcp.json` or `claude mcp add`**, not `~/.claude/settings.json` as INSTALLATION, configuration, the MCP guide and the CLI guide said; INSTALLATION (and `.vi`) adds Codex and Antigravity.
- **⚠️ Behavior change: in a group, a typed call needs a real mention of the account first.** From anyone but the account itself (the owner's other accounts and ids included), a route's trigger, the Companion's call name or a `#word` counts only when the message carries a Zalo mention span of this account (`@Account #dev …`); typed on the account itself, the trigger alone still calls. A typed call that does not count leaves the message an uncalled one (the routes table and the default; never `by: "trigger"`). In a DM no mention is needed and anyone may call: the Companion by its call names (what it may do for the sender stays his Behaviour level on `call`), an agent when its route trigger's `who` lets the sender use it. A reply quoting a responder's tracked message still calls, mention or not. Before (since 3.9.0), a bare `#dev` anywhere or `@dev` in call position called in a group.
- **⚠️ Behavior change: a routed agent is called by its routes' trigger words only.** Its short name (`@dev`, `#dev`) is its MCP address and calls nobody, from the owner either; names listed for it in `routing.callNames` call nobody. `routing.callNames` and `routing.callForms` now apply to the account's Companion only (its handle and call words), and the Companion's own short name is no call either. In My Documents an `agent:<slug>` handler still takes its agent's names. `@agents` lists each agent with its routes' trigger words and the Companion with its call names, each with its forms once (`build · @ or #`).
- **⚠️ Behavior change: `routing.mentionCalls` defaults to `{self: false, all: true}`.** A mention of the account in a group no longer calls the Companion unless `self` is on ("Let my assistant answer"); another person's @All calls it (it reads the chat and may say nothing). The owner's own @All, from this account or any of his, never calls. A mention of the account still opens a typed call after it.
- **An agent that is turned off hands its message to the Companion first, keeping the call.** After the route's own `fallback` list, the account's Companion (when on) takes it, before the default route's target; `route.by` stays `fallback` with `route.before`, while the Companion's `call.by` is the call the message was (`trigger`, `mention`, `reply`, `rule`, …) and `call.before` names the agent. Before, `call.by` said `fallback` and the chain skipped the Companion unless it was the default. An offline agent still keeps its message queued with the away notice.
- **The account's own quote of a responder's message in a DM is no call.** Typed on the account (outside My Documents), quoting the Companion's or an agent's message is the owner answering the person there; only an explicit call in it counts. In a group his quote of an agent's own message still calls it.
- **A connection bound to no agent sees every message** with routing on (the owner's own key, the account's CLI or stdio), routed or not. Before, it saw only the messages no route had taken.
- **With routing off, a DM call of the Companion says so**: its name or a reply quoting its message in a DM reaches it with `call.by` `trigger` or `reply` (before: always `companion`).
- **In a group, a typed name that two owners' assistants share calls neither.** When another owner's assistant in the group goes by a name of one of the account's responders (both Companions are "AI", learned from its mark `🤖 AI:` or its account's Zalo name once its message is known as an AI's), a typed `@AI …`, `#AI` or `AI, …` no longer calls this account's responder, the owner's own typed call included: the message goes on as one that names no one (the table and the default; `route.by` and `call.by` as for an uncalled message) and carries `route.ambiguous: {name}` (routing on) and `ambiguous: {name}` on each responder's `call`; its routing event carries `ambiguous: true`. A real Zalo mention of the account, a reply quoting one of its agents' messages and a route's own trigger still call. Names learned from the owner's own other accounts never make a call ambiguous (`routing.peers` still picks the one that answers). One log line per such message, ids only. Before, each account's own name won, so both assistants answered.

#### Fixed

- **A Zalo Bot link message keeps the words typed with it.** Its text is the caption first, then the URL and the title (the caption was dropped, and with it a group's "@Bot …" mention and any call sent with a link).
- **A link sent with words is stored with its URL once** on the personal side (it read "words URL — URL — URL").
- **The bot's own replies echoed into the account's 1-1 chat with it are held back from the agents again.** They were matched on the bot's `getMe` handle (`bot.…`), never the name its echo carries; now on the bot's `name`, or with none set any sender name starting "Bot ", with the text it sent in the last minute.
- **Bot group conversations have a name**: the account's own group of the same name when it is in it (the same message seen in both within a minute), else "<bot name> group N"; a bot chat's messages name their senders by Zalo's display name, the conversation lists name bot chats from the store, and `zalo_search_threads` finds bot conversations by name. Bot-scoped ids are no longer looked up on the personal account (`zalo_get_messages`, `zalo_list_threads`, `zalo_list_conversations`).
- **A send to a bot group reports `threadType: "group"`** from the bot channel (it said `dm` for every bot send).
- **A bot group's call never asks the personal account about a `zb:` group**: the check whether another of the owner's accounts answers it is skipped for bot messages.
- **`zalo_inbox route_test` on a `zb:` conversation decides as the live message would be** (the bot channel, its stored kind, the mention left out, the bot's owner, handler and follow-up); it answered `by: "default"` as for a personal DM.
- **`zalo_wait_for_message` on a bot conversation without `since` returns a message already waiting** there unread (it waited for the next one and timed out).

## [3.17.0] — 2026-12-22

#### Added

- **The Companion can hand a message to another agent: `zalo_inbox` `handoff`** (`threadId`, `msgId`, `to`, optional `reason`). The account's Companion, instead of answering a message that belongs to another agent of the account (a follow-up to that agent's message, a matter a guideline gives to that team), puts the original message into that agent's queue as if routed to it (`route.by: "handoff"`, `route.handoff: {from, reason}`, `call.by: "handoff"`, with its sender's rule as it is), so that agent answers as itself; nothing is posted in the chat, and a reply quoting the message then goes to that agent. An offline client keeps it queued and the sender is told of its absence as for any message routed to it. Only the Companion's own connection may hand off, with routing on, to another agent that is on, a message still in the buffer that someone else wrote, once per message; refused with `NOT_COMPANION`, `ROUTING_OFF`, `SELF`, `UNKNOWN_AGENT`, `AGENT_OFF`, `UNKNOWN_MESSAGE` or `ALREADY_HANDED_OFF`. One log line per hand-off, ids only.

- **A running `listen` / `mcp start` daemon fetches the account's zCloud key on its own**, as Zalo does: at each session start while no key is stored and the account has a zCloud plan or files in zCloud, when zCloud says a plan was set up (the key is fetched again even when one is held), and when the plan changes to a paid one. The phone answers the engine's registered device without a prompt; a request is re-sent up to 3 times, 5 s apart, and a failed try waits 6 hours unless a plan event comes. When the phone refuses, the daemon does not ask again until the next plan event or `cloud key setup`. An account that bought a plan after its QR login now gets its key without logging in again. On a free plan the key is kept while zCloud still holds files. Each request is one line in `daemon.log`.

- **`cloud key setup --confirm` works beside a running daemon**: the daemon registers the device and fetches the key on its own socket (before, the daemon had to be stopped first). With `--json` the result says `viaDaemon: true`. A fleet's account jobs take a new kind, `cloud-key`, which runs it (no options, no phone prompt).

- **The protocol version follows Zalo's current one by itself.** Unless `ZALO_API_VERSION` is set, the engine reads the version Zalo's public chat page declares (cookie-less, at most every 6 hours, in the background, never holding a login), keeps it in `<config dir>/zalo-web-version.json`, and announces it from the next session on; it never goes below the built-in 699. `ZALO_API_VERSION_AUTO=0` turns the reading off.

- **Fleet account jobs take the sync's own options.** `POST /accounts/<ownId>/jobs` accepts, for a `sync`, `force` (restore messages even when nothing is missing, `--force`) and `stages` (run only those stages, the others skipped: `messages`, `reactions`, `conv-state`, `boards`, `cloud`, `media`; the phone is asked only when `messages` is among them), and, for a `sync-media`, `retryDead`, `allHistory` and `fromZcloud`. An option that does not fit the job is refused with `400 INVALID_JOB_OPTIONS`; the options given are kept in the job's `params`. Before, a job could only set `days`, so a forced or a single-stage sync could not be started from a fleet's console.

#### Changed

- **A restore decrypts the phone's data with the engine's own decryptor**, the downloaded decryption module kept as the fallback chunk by chunk. The engine now opens the session's metadata chunk (signature, key agreement, sealed session key, sealed plaintext) and every message chunk itself, with every signature and authentication tag checked; a chunk it cannot open is decrypted by the downloaded module instead (run by the engine's own loader, the downloaded glue standing by), and when the module cannot be loaded at all the engine's decryptor runs alone. Restore key pairs are made by the engine too. One `sync decrypt: N chunk(s) by the built-in decryptor, M by the downloaded module` line per run (counts only). `ZALO_SYNC_CODECS=wasm` has the downloaded module, run by the engine's own loader, decrypt every chunk; `zalo` still uses only the downloaded glue and protobuf modules.

- **A restore decrypts and reads the phone's data with the engine's own loader and protobuf schema**, with the downloaded ones as the fallback. The decryption module is still downloaded from Zalo (never shipped); the engine now runs it with a loader of its own, after checking that the module's imports and exports are the ones that loader knows, and reads every chunk with its own protobuf schema, so a change in how the downloaded glue or protobuf modules are written (the kind of change that broke restores in December) no longer stops a restore. When the module differs, the engine's trial of it fails, or a chunk fails the engine's own path, the downloaded glue and protobuf modules take over, as before. The choice is one `sync codecs: …` line in the restore's log. `ZALO_SYNC_CODECS=zalo` uses only the downloaded ones.

#### Fixed

- **Leaving a group (purge mode) deletes its thumbnails too.** The purge removed only the files the group's messages pointed at; the thumbnails and a message's second and later attachments, which no message points at, stayed in `media/<threadId>/`. It now removes everything in the group's own folder (in a shared `--media-dir` / `media.downloadDir` root only the files sealed for this account), then the folder and its line in `_conversations.json`, as `conv forget` does, still keeping a file another conversation points at and still handing the event loop back between files.

- **The owner's own reply calls an agent only by quoting a message that agent sent.** On an account the owner and his agents share, the owner quoting his own message (even one that called the Companion), or a person's message that called it (a mention of him, a `#tag`), is him answering people: no call. Before, such a quote was taken as a call (`by: "reply"`), and the account's Companion answered the owner's reply to another user in a group. A quote is matched to an agent's tracked send by its `cliMsgId` too, when the quote names no `msgId`. Other people's replies route as before.

- **A reply to a message an agent sent goes back to that agent, even when it also mentions the account.** In a group, a person answering a routed agent's message with "@Account …" and no `#tag` was taken as a mention calling the Companion, which then answered in that agent's place. Now a reply quoting a message one of the account's agents sent (`sentBy`) routes to that agent (`route.by: "reply"`) before the mention is read; an explicit call in the reply (a trigger, `@agent`, `#agent`, a call name) still wins, a mention that quotes no agent's message still calls the Companion, and an offline or turned-off agent is handled as for any message routed to it (queued, or its fallback).

- **A restore no longer fails because Zalo's chat page or its decryption assets cannot be fetched.** The restore reads the current decryption assets from Zalo's chat page each time; when the page or a download fails, or a re-bundled page moved the pieces it cuts out, it now uses the newest complete set already cached and says so in one log line (which build, and why). It fails only when nothing is cached. The pieces are now found by what they contain when their names change, and the cache is one folder for the whole host, `<config dir>/sync-assets/<build>/`, written whole or not at all; an account's older `sync/zproto-cache/` is still read. A page that does not answer is given up on after 30 seconds.

- **A zCloud key reply that does not decrypt** ("bad MAC", seen right after a fresh device registration) is asked for once more on the same device, its sessions built again, before `cloud key setup` or the daemon gives up; before, the setup had to be run a second time by hand.

- **A running account re-measures its storage on its own** once its figure is older than 10 minutes. The fleet controller and SAGENT read the saved figure, which only changed when someone opened the account's own usage, so files written beside the daemon (a `sync-media` run from the command line) stayed uncounted (84 MB shown for 138 MB).

- **The protocol version announced to Zalo is 699** (`zpw_ver`, `client_version`; `ZALO_API_VERSION` still overrides), as Zalo's current clients send it (it was 695).

- **An attachment Zalo no longer keeps is taken from zCloud more often.** An own message restored with a sender of `0` or empty now finds its zCloud backup (the backup is keyed with the account's id, as Zalo keys it), and a link known to be dead is no longer skipped when zCloud lists the file inside the CDN's window: zCloud is asked, as Zalo falls back to it on any CDN failure. A `sync`'s media stage reports `dead` (known dead links skipped), `oldInCloud` (listed in zCloud but not fetched: no cloud key stored), `cloudBacked` and `fromCloud`, and a stage with dead or unfetched files is `partial`, not `ok`.

## [3.16.3] — 2026-12-18

#### Changed

- **Reminders, notes and polls are open to a `reply` caller for their everyday actions; changing or removing still needs `full`.** A Behaviour rule's `reply` level ("read and reply") covered sending, reacting and recalling, but every action of `zalo_reminder`, `zalo_note` and `zalo_poll` that was not a read needed `full`, so an assistant answering at `reply` could not set a reminder, add a note, start a poll or vote. Each board tool now goes action by action (`BOARD_ACTION_NEEDS` in `src/mcp/routed-threads.js`): `zalo_reminder` `create`, `zalo_note` `create` and `zalo_poll` `create`, `vote`, `unvote`, `add_options` and `share` need `reply`; `zalo_reminder` `edit` and `remove`, `zalo_note` `edit`, `pin_message` and `unpin_message`, and `zalo_poll` `lock` need `full` (`remove` and `lock` are still asked about first). `zalo_reminder` `responses` only reads now (`read`; it needed `full`). Reminders work in DMs and groups alike; notes and polls stay a group's only, as Zalo has them. The three tools' descriptions say which action needs which level.

## [3.16.2] — 2026-12-16

#### Added

- **An account Zalo locked or restricted is its own state, `locked`, held until a person acts.** When Zalo answers a login with code 210 (the account is locked) or 212 (its identity is not valid), no login fixes it: the account's owner has to contact Zalo support. Before, a daemon starting on such an account exited 1 and its unit restarted it every few minutes with its port closed, and a running daemon logged in three more times and then said `signed_out` (add the account again by QR), which does not help. Now both `mcp start` and `listen` stop at the first such answer and stay up with no Zalo connection, serving their port and status: `account_state`, `/status`'s `socket.state`, `presence status` and `fleet status` say `locked` (Zalo's code beside it), every request is refused with `ACCOUNT_LOCKED`, nothing retries, and the account's revoked marker is written with `via: "account-locked"` and the code, so a restart stays held (`fleet status` says `locked` for a stopped daemon too) until a new login (a QR add) clears it or `ZALO_TAKE_BACK=1` tries again. The start-up line reads `[mcp] Pinned account login failed: account locked by Zalo (code N): …`. `ZALO_EXIT_ON_SIGNED_OUT=1` makes a locked daemon exit 4 too, with the marker; `listen` started on a locked account exits 4 with it. A refused saved login (codes 102, 600) still ends as `signed_out`.

## [3.16.1] — 2026-12-16

#### Fixed

- **A daemon whose saved login Zalo refuses at start stays up signed out.** `mcp start` ended with exit 1 when Zalo refused the saved login as it started (`Đăng nhập thất bại: The session key was improperly submitted or has reached its timeout`, codes 102 and 600), so its systemd unit restarted it every few minutes, its port stayed closed and nothing said the account was signed out, though only a new QR login fixes it. It now does what a running daemon does when Zalo refuses its login: it stays up with no Zalo connection, serving its port, its status (`signed_out`) and its Zalo Bots (notice-only), refuses requests with `SIGNED_OUT`, and leaves the revoked marker, so a restart stays signed out until the account is added again by QR (`ZALO_EXIT_ON_SIGNED_OUT=1` still makes it exit 4). `listen` exits 4 with the marker, as when Zalo refuses its login while listening. Any other start failure (Zalo or the network not answering, the fleet lease, no saved login) still exits 1 and is retried.

## [3.16.0] — 2026-12-15

#### Fixed

- **Forgetting a conversation deletes its downloaded media.** `conv forget` and `zalo_conversation` `forget` removed only the files a message row still pointed at, so a conversation whose rows were already gone (a group-exit purge, an earlier forget), and every thumbnail or extra attachment no row names, stayed on disk while the reply said `files: 0`. Forget now deletes every file of the conversation's folder `media/<threadId>/` in each of the account's media roots (in a root shared by several accounts, only this account's own files), the folder, and its line in `_conversations.json`; a file another conversation's message points at stays. The reply counts what went: `messages`, `files` and the new `bytes`. The rows go first, in one transaction, then the files, so an interrupted forget never leaves a row pointing at a deleted file, and forgetting the same `threadId` again removes what was left. Deleting one message is unchanged: it removes that message's own file only.
- **An account stopped through the admin API stays stopped.** `POST /zalo/admin/accounts/<ownId>/stop` stopped the account's unit, and a Zalo Bot event (`bots/wake`) started it again within a minute. The stop now writes a hold (`stopped.json` in the account's folder) before it stops the account, and answers `held: true` with a note. Until `POST .../start` or `.../restart` (or `fleet start|restart <ownId>`, named) releases it, nothing starts the account on its own: `bots/wake` answers `409 BOT_IDLE` with `reason: "stopped"` (the edge keeps the event), the lease reconciler and a bare `fleet start` or `fleet restart --unhealthy|--all` skip it, and a daemon its systemd unit starts (a reboot, `Restart=always`, a hand-run `systemctl start`) exits at once with the new exit code 6 (`STOP_HELD`). The hold is on disk, so it outlives the controller and the machine. A hold that cannot be written fails the stop (`500 STOP_HOLD_FAILED`) and stops nothing. `GET /zalo/admin/accounts` shows `held` per account. The unit `fleet generate` writes has `RestartPreventExitStatus=3 4 5 6` and `SuccessExitStatus=6`: run it again on an existing host, or a held account's unit retries with its back-off after a reboot.

## [3.15.0] — 2026-12-15

#### Fixed

- **A phone restore decodes Zalo's new sync protocol build.** Zalo's sync protocol build of 2026-12-15 reads its strings with a protobuf reader method (`readStringRequireUtf8`) the bundled google-protobuf 3.x lacked, so every batch failed to decode, the restore found no conversations and reported `empty-window`, and recorded the window as synced. The engine now runs on google-protobuf 4.0.3, the runtime that build is written for (a 3.x runtime resolved instead is given the missing methods).
- **A build the engine cannot run is refused loudly.** Before loading a build's codecs, the engine checks that the protobuf runtime has every reader and writer method the build calls; a missing one ends the restore with reason `decode-failed`, naming the method and the build, before the phone is asked for anything.
- **Batches that arrive but do not decode are never an empty window.** A chunk that does not decode is still skipped when it is one among good ones, but each one is counted (the result's `decode`: `chunks`, `failed`, `firstError`, `failedSessions`, `buildId`). A session most or all of whose chunks fail is not read: a conversation list ends the run as `decode-failed`, message sessions leave their conversations failed (`decode-failed`, asked for again next run), and the run is never recorded as a success.

## [3.14.0] — 2026-12-14

#### Added

- **Another user's assistant called by its plain name is addressed elsewhere.** In a group, "Bot B, hi" (no `@` or `#`) to another user's assistant went to this account's default route, so its Companion answered a message meant for someone else. An AI's message in a group (its send reported through the service, or one of the owner's accounts) now teaches the account the names that assistant goes by there: the name its mark gives (`🤖 <name>:`) and the Zalo name of the account it wrote from. Calling one of them in call position, plain as the whole message or followed by `,` or `:`, `@` or `#`, goes to nobody here (`route.by: "elsewhere"`), with one account, several accounts of one owner, or accounts of different owners in the group. A name of this account's own responders always wins; a name further into a sentence or in quotes is no call. The names are kept in memory per group for 30 days from that assistant's last message there.

#### Fixed

- **My Documents honours `routing.callForms`.** The call words of the agent handling My Documents called in `@` and `#` form whatever the agent's call forms said. With `#` only, no `@` form calls there now, and with `@` only, no `#` form does; the plain name always calls, as everywhere else.
- **A send by a CLI command beside the daemon is the engine's, never the owner typing.** A CLI command run while the account's daemon is up (`msg send` and every other send) sent with client ids the daemon never gave, so its echo counted as `sentFrom: "device"`: the owner on his phone, able to call a responder with the owner's level. The command now reports each client id to the daemon before the send goes out (`/routing` `ownSent`), and for two minutes after such a report an own message whose id is not known yet waits up to 3 s for it.
- **The engine's own messages are still known after a catch-up or a restart.** The client ids the daemon sent with were kept in memory for an hour, and a catch-up of My Documents handed its own messages to the agents without checking them at all, so an agent's reply brought back after a drop could reach the agents again as the owner's message. The ids are now kept sealed in `engine-ids.json` for 30 days, and a catch-up's own My Documents message is checked as a live one is.

## [3.13.0] — 2026-12-13

#### Added

- **A mention of the account in a group calls its Companion.** A real Zalo mention of the account (a mention span with its own user id; a typed "@Name" without one is no mention) now calls the account's Companion as its name would (`route.by` and `call.by`: **`mention`**), with the new account setting **`routing.mentionCalls`** `{self, all}`: `self` (default `true`) for a mention of the account, `all` (default `false`) for @All. A mention of the sender's own id never counts. A reply quoting a message that called by a mention calls again, as a trigger's does. The routes test endpoint takes `mentions` with each span's `uid`.
- **A responder's call forms: `@`, `#` or both.** The new account setting **`routing.callForms`** `{<short name>: ["@", "#"]}` sets the forms a responder's own short name and its call names call in, as a route trigger's `forms` do. `@` calls in call position and `#` anywhere outside quotes. Left out, both work, as before. The plain name ("AI, …") always calls. A `#word` or `@word` in call position in a form the responder does not take names nobody here, so in a group it counts as addressed elsewhere.

#### Changed

- **In a group, each account's responders get only what is addressed to that account** (owner, 2026-12-13), with one account per person, several accounts of one owner, or accounts of different owners in the same group. After the account's own calls, a mention of it and a reply to one of its responders: a message addressed elsewhere (a leading mention of another user, an `@word` or a `#word` in call position naming none of the account's responders, a call to a name of one of the owner's other accounts in `routing.peers`, in `@` or `#` form anywhere; a hashtag later in a customer's message, `#order` or `#sale`, still takes the table and the default) goes to nobody (`route.by: "elsewhere"`), never to a route of the table without a trigger or to the default route; and any other group message from the owner (the account itself, another of his accounts, `routing.owners`, `routing.ownerPhones`) goes to nobody (`route.by: "own"`): it is him talking to people. A message that names the responder a route or the default gives it to is marked as the call it is (`by: "trigger"`), so one account of the owner's answers it (`routing.peers`). With routing off, the account's Companion gets a group message only when it is addressed to it or to nobody in particular, its call's `by` saying how (`trigger`, `mention`, `reply`, or `companion` as before); any other carries `elsewhere: true` and no `calls`. Direct messages are unchanged.

#### Fixed

- **Two accounts of one owner in a group no longer both answer his call.** His "@AI test" typed on his main account went to the main account's Companion by its name and, on his second account, to the second Companion by the default route, so both answered. The second account now sees a call of a name it does not have and routes it to nobody.
- **Another account's AI quoting this account's responder is known as an AI's without a report.** A reply quoting one of the account's responders, from an account of the service seen sending an AI's message before and starting with an AI mark, counts as an AI's message (`ai.by: "service"`) even when the report of its send never comes, so the no-AI-to-AI guard holds.

## [3.12.0] — 2026-12-13

#### Added

- **The bots' notices in any time zone, and their own text for a signed-out account.** `bots.kickedNotice` takes two more keys: **`timeZone`**, the IANA time zone `{since}` is told in (unset: `Asia/Ho_Chi_Minh`, as before; an unknown zone is refused), and **`ownerSignedOut`**, the owner's text when the account was signed out rather than opened somewhere else (unset: `owner`, as before). An engine before this refuses both keys, so a product sends them only to this version or later.

## [3.11.0] — 2026-12-10

#### Added

- **A Zalo Bot answers with a notice while its account is open elsewhere.** While the account was kicked, yielded to another session or signed out, its bots did nothing (`BOT_IDLE`): people writing to a bot got no answer, nobody was told, and for days nothing said why. With the daemon still up, the bots now keep receiving in notice-only mode: every update is stored as always and held for the agents (no agent runs, and an agent's send stays `BOT_IDLE`); each chat that writes gets the new **`bots.kickedNotice.chat`** once for the whole outage, and the bot's owner chats (its `owners`) get **`bots.kickedNotice.owner`** when it starts and once more after 30 minutes (`{account}`, the account's name, and `{since}`, `HH:mm dd/MM` Vietnam time, filled in). The engine's own texts are neutral English defaults; a product sets its wording in the policy. When the login is healthy again the held messages (at most 2,000) reach the agents in order, flagged `recovered: true` with their original `timestamp`. The outage is kept sealed with the bot state, so a restart repeats no notice and loses no held message. `GET …/bots` shows `gate.noticeOnly` and `gate.since`, and the fleet controller's `bots/wake` lets such a daemon pull at once. A daemon that ends on a kick (always-on, exit 3) still runs no bot.

#### Changed

- **An always-on daemon with a Zalo Bot stays up after a kick, for the bot alone.** A kick ended an always-on `mcp start` (exit 3), so its bots stopped with it and nobody writing to them got an answer until someone started it again. With a bot running it now stays up (owner, 2026-12-09) with no Zalo socket: it never reconnects, retries or logs in again, every request that needs the account is refused with the new presence refusal **`KICKED`**, and the bots run in notice-only mode. `kicked.json`, `account_state` `kicked` (its detail gains `botsOnly: true`) and the health's `kicked` socket state stay as before, so `fleet status` shows `kicked`; `fleet restart --unhealthy` leaves it alone; a restart takes the account back, and the fleet controller's `start` of such a running kicked daemon restarts it (`takeover: true`). Without a bot it ends with exit 3 as before.
- **A daemon started after a kick stays off Zalo until it is taken back.** A start of a kicked, yielded or signed-out account (a rebuild, a crash, a reboot) logged in again and took the account back from the other session without anyone deciding it. With the account's `kicked.json` (or `revoked.json`, the later one wins) present, `mcp start` now logs in to nothing and opens no Zalo connection: it serves its port, its status (`kicked` or `signed_out`, `account_state` detail `heldAtStart: true`) and its Zalo Bots (notice-only, the outage kept from before), every request needing the account refused. A take-back is explicit: the fleet controller's `start` or `restart` of the account (it forgets the kick first, `takeover: true`), the new **`fleet start|restart --take-back <accounts>`** (named accounts only), `ZALO_TAKE_BACK=1`, or a login or QR add (they clear the markers). A daemon that stays up signed out now leaves `revoked.json` too, so its restart stays signed out.
- **No conversation is assigned, claimed or opened any more: the Behaviour rules alone decide what an agent may do.** Since 3.9 a routed message opened a "call" for its responder, a lease that was the permission (kept 30 minutes idle, 6 hours at most, closed by `zalo_inbox` `done` or `@end`, bound to the connection that picked it up, saved across restarts), so an agent could be refused (`OUTSIDE_CALL`, `CALL_CLOSED`) or given the owner's rights depending on what was open, and observers and hand-offs changed levels. Now nothing is opened, kept, bound or closed (owner, 2026-12-09). Each message an agent gets carries its sender's rule result: `call` (and `calls.<slug>` in the buffer and the webhook) `{id: null, level, owner, group, callerId, by, forMsgId}`, the same level for every responder it reaches (observer, absence notifier and hand-off included: a hand-off no longer lifts `read` to `reply`). Every tool takes **`forMsgId`**, the message the tool call answers: in that message's conversation its sender's level decides, and outside it only what his rule allows there (the owner's level for the owner, `full` for a `full` sender, else nothing: the new refusal **`OUTSIDE_SENDER_RULE`**; an unknown message: **`UNKNOWN_MESSAGE`**). A tool call naming no message acts as the owner, at the owner's level, anywhere, My Documents included, on every signed-in connection (owner, 2026-12-10): the owner's own key, any agent's API key, any OAuth sign-in he approved, on the account's address or an agent's, the Companion's key (with or without `X-Zalo-Call: none`) and every routed agent's; none of them connects without his approval. So `zalo_inbox` `whoami` answers `actsFor: "owner"` for them, `view: "all"` shows them every message, and `zalo_inbox` `brief`, `guidelines` and `assistant` need no `forMsgId`. Only an agent bound to the `open` credential (a server that asks for no token) gets no owner rights: naming no message it may only look things up (names, profiles, lists of the conversations the rules let it read, without message text), and reading, searching or sending in any conversation, My Documents included, is refused with the new **`FOR_MSG_REQUIRED`**. Kept one release for older clients: `callId` is accepted (mapped to its message when a daemon still holds a 3.10 state's call, else ignored, never refused), `call.id` is null, `zalo_inbox` `calls` answers `[]` and `done` changes nothing; `OUTSIDE_CALL` and `CALL_CLOSED` are never sent. `zalo_inbox` `brief` is open to any agent the message it answers lets read the conversation (`routing.briefAgents` is accepted and ignored). `routing-state.json` is written as v3 without calls (v2 is read, its calls dropped); the routing events `callOpened`/`callClosed` are gone and the access API's `calls` answers an empty list; the owner's `@end` ends nothing; a route's `ownership` is accepted and ignored and no longer on `route`; the staff inbox's `claim` field is gone. The MCP instructions and `zalo_inbox`'s description say the new model.
- **Live webhook events go ahead of recovered ones.** After a long drop the self-heal can bring back thousands of messages, and the outbox sent them in arrival order, so new messages waited behind the backlog (tens of minutes). A recovered message (the self-heal's catch-up, gap recovery, a bot's held message) now carries `recovered: true` beside `catchUp: true`, keeps its original `timestamp`, and waits in a second lane of `webhook-outbox.db` that is sent only while no live event waits; a POST never mixes the two. Both lanes survive a restart (an outbox from before gets the lane column on open, its rows live); `mcp webhook status` counts `pendingRecovered`. `listen`'s recovered message events carry `recovered` and `timestamp` too.
- **A Zalo Bot's message no route takes goes to the Companion.** After the calls, the routes table and the bot's own handler, a bot's message went to the default route, the owner in his Zalo apps as a rule, where nobody answers in the bot's conversation. It now goes to the account's Companion when it is on, whatever the default's target (`route.by: "bot"`), and an agent of the bot's handler that is turned off falls to the Companion before the default. With the Companion off (or none), the default as before.

#### Fixed

- **No more 502 "connection reset" behind a proxy.** The MCP HTTP(S) server and the fleet controller kept an idle kept-alive connection only Node's default 5 s, shorter than a reverse proxy in front keeps its idle upstream connections, so now and then the proxy sent a request on a socket the server was just closing: a reset, then a 502 the caller cannot retry (a POST). They now keep idle connections 75 s (headers 80 s), longer than a proxy should keep its own.
- **My Documents takes the call forms that work elsewhere.** With `routing.myDocuments` set to an agent handler, only `@word`/`#word` of one word were compared, against the slug and the raw `words`: "@Nova AI …" (a name of two words) or a call name with capitals went to nobody, while the same call worked in any other chat. My Documents now accepts that agent's slug, its name (several words too), its `routing.callNames` and `words`: `@` in call position, `#` anywhere outside quotes, the plain name as the whole message or followed by `,`/`:`, case and Vietnamese accents ignored. `routing.myDocuments` keeps each word's words (`names`) beside `words`. `zalo_inbox` `route_test` (and the console's test) on the account's own thread or `me` now takes the same My Documents path as the live message; the self-chat id is remembered once seen, so a parked socket knows it too.

## [3.10.1] — 2026-12-08

#### Changed

- **A route's trigger is a list of words, and `#word` calls from anywhere in a message.** `match.trigger.words` (at most 10, each one word, the first being `word`; `word` alone still works) gives a route several words that call its target, in the route's forms: `@word` as a tag at the start or among the first three words (after a trail of tags), `#word` anywhere. Before, a route had one word, and a `#word` called only near the start or at the very end. Now, when nothing in call position names a responder, a `#word` anywhere outside quotes calls: a route's word in its `#` form, an agent's short name, or a responder's call name (`routing.callNames`: `#AI`, `#Shop AI` or `#ShopAI`). Two or more different responders named that way call none of them; the caller must be allowed as for any call. An engine before this one reads only `word`. The no-AI-to-AI rules come first and are unchanged: an AI's message through one of the owner's other accounts, or an AI answering an AI again, calls nobody, whatever it names.

## [3.10.0] — 2026-12-08

#### Added

- **`POST /access/<ownId>/bots/check` `{token}`: a Zalo Bot's own name before it is linked.** The admin API read a bot's Zalo name only while linking it under a name the caller had already chosen. This call reads the bot behind a token with `getMe` and answers `{botId, name, accountType, canJoinGroups, suggestedBot, linkedAs}`: `name` is the bot's Zalo name, so a console can offer it as the default name the bot is called by; `suggestedBot` is a bot name made from it (accents dropped, lowercase, words joined by `-`, at most 32; `null` when nothing is left); `linkedAs` is the name the same bot is already linked under on this account. Nothing is stored and the token is in no reply or log line; a refused token is `400 BOT_TOKEN_INVALID`, as when linking.

#### Changed

- **The owner's own request gets every guideline.** A guideline's `who` was matched against the message's sender, so the owner writing in the DM of a person a guideline names (a family member's, a customer's) got only his own and the account-wide ones, and the agent he called there did not know what the owner had written about that person. When the sender is the owner, `routing.guidelines` now gives a routed agent every guideline, whatever its `who`, `where`, permission group or label; only another agent's (`agent:`) and the assistant's own (`routed: false`) stay out. They come in three tiers, each narrowest first: what reaches the conversation (as for any sender, plus every guideline whose `where` names it), then what reaches the conversation's other person (a DM's, in that person's permission group), then the rest, so a cut leaves the rest out first. `route.guidelines` and `zalo_inbox` `guidelines` (with the owner's `senderId`) follow. Any other sender is matched as before. The shared golden cases (`docs/guideline-order.fixtures.json`) gain the owner's tiers.
- **A support grant shows the incoming messages at the default log level.** The per-message lines of `mcp start` and `listen` (each message and recall handed to the agents or reported) were `debug` only, so with the default level (`info`) an account's `logging.supportContent` grant showed no incoming message at all. While that account's grant is in force these lines are now written at `info`, and `mcp start`'s line carries the message's id, kind and sender in the clear and the sender's name and text through the privacy filter (shown under the grant, `‹private N chars›` otherwise). When the grant ends, by its time or cleared, they are `debug` again; another account's lines keep their level. A Zalo Bot's stored-message line (always `info`) carries the sender's name and text only while the grant is in force.

#### CI

- **The restore's timing tests no longer fail on a slow CI runner.** `sync-v2-loop-yield` now checks that each bulk writer handed the event loop back by order, not by time: a timer reads how many rows the connection has written, and no step between two readings may be more than half of them (one synchronous stretch is all of them in one step, on any host); before, one runner hiccup of 200-300 ms broke "no stretch held the loop for a third of the run". `sync-v2-stall` now checks that the restore stored in its store worker by counting the rows the main thread's connection wrote (none of the restore's, against all of them for the main-thread twin), and no longer compares the p99 wait of the MCP-like calls, which one hiccup decides among a hundred calls (the event loop's own p99, over hundreds of samples, is still compared with the twin's). The ceilings that must stay wall-clock are doubled on a CI runner (`TIME_SCALE` in `tests/helpers/loop-watch.js`, `TEST_TIME_SCALE` to set it). The database layer gains `connectionChanges()`, the rows its connection has written since it opened.

## [3.9.2] — 2026-12-07

#### Fixed

- **Two accounts of one owner never wake each other's AI.** A message an AI sent through one of the owner's other accounts (an agent, his Companion, a rule's reply there) counted as the owner calling: the other account opened a call with owner rights and its agents answered it, and the two could answer each other back and forth. Such a message (its sender on the owner list, never the account itself, its text starting with an AI mark: `🤖`, which every default agent mark and the Companion's own start with, one of the new **`routing.aiMarks`**, or a mark of the account's own agents) now calls nobody (`route.by: "ai"`) and opens no call, with routing on or off. What the owner types himself carries no mark and stays his.
- **The owner found by his phone number stays the owner.** A 6-hourly re-lookup of `routing.ownerPhones` that failed (a rate limit, a network error) or found no id forgot the id found before, so for up to 10 minutes the owner was a stranger, also in his own DM (his calls got the default level). A failed or empty lookup now keeps the known id and is tried again in 10 minutes. And a phone number never looked up yet (right after a start, or just added to the settings) is looked up before a message is decided (at most 5 seconds), so the owner's first message after a restart is his too. The ids found are kept sealed with the routing state, so a restart knows them at once.
- **A reply quoting a message the routes gave an agent is no call to it.** Only a message that called the agent (its trigger, a reply to it, a tagged My Documents message) makes a reply quoting it a new call; a message the table, a Zalo Bot's handler or the default route gave it called nobody, so a reply quoting it is routed like any message (before, anyone quoting a customer's message called the agent that message had gone to, the owner answering on his phone included). Messages remembered before this version count as before.
- **Tags in a caption now show as tags on the phones too.** A caption's `@[userId]` tokens in `zalo_send_message` (with `filePath`/`files`, `link` or `video`) went out as text with no mention data, so nobody was tagged. They now become the names and the tags travel the way Zalo sends them: a single photo's caption carries them in the photo's own `mentionInfo`, a link's in the link's, and a caption sent beside several files (or a file) carries them as a text message does. A video's caption has no place for tags at Zalo, so a caption that tags someone goes first as its own text, with the tags, and the video follows without one. Mentions exist in groups only: to a person the names go in as text. The protocol layer's `sendMessage` with attachments and `sendLink` take `mentions` (`{pos, uid, len}`).

#### Added

- **`routing.peers`** (account policy key): the owner's other accounts of the service, by phone, with the names that call their responders and their order (his main account first). A call several of them in one group would take (both of his Companions answer "@AI") is answered by exactly one: the account it was sent from, else the one the message @mentions, else the first of those in the group; the others observe (`route.by: "peer"`, or `elsewhere: true` with routing off).
- **`routing.callNames`** (account policy key): the other names each responder answers to, as the console shows them (the Companion's trigger "@AI", its name, its other names). Each calls it like a trigger: `@Name`/`#Name` in call position, `#Name` at the end, or the plain name as the whole message or followed by "," or ":" ("AI, …", "Shop AI: …"), names of several words too ("@Shop AI …"). A plain name that only starts a sentence ("AI là gì…") stays the sender's own words. Route triggers are unchanged. The owner's own "@AI …" typed in a chat with a contact went to nobody ("the owner's own message, no call"), because only a route's trigger or `@<short name>` counted; it now reaches the Companion. Anyone else calls by a name where a route to that agent lets him use its trigger.
- **An AI is never a person, on any account of the fleet, and two AIs never answer each other on and on.** Every AI send (an agent's or the Companion's through the tools, an absence auto-reply; a staff member's relayed words are his) is a routing event **`aiSent`** (message ids only). The fleet controller tells it at once to every other daemon of its host (`/routing` `aiSent` on the daemon channel) and takes the ones from other hosts on **`POST /zalo/admin/ai-sent`** `{msgIds}`, which the control plane relays. Message ids are the same for every member, so an incoming AI message is known exactly, marked or not, whoever owns the account that sent it: it carries **`ai`** (`{by: "owner"}` from one of the owner's accounts: nobody's call; `{by: "service"}` from anyone else's: never the owner). An AI here answers another account's AI once; the next AI message in that conversation calls nobody (`ai.loop`, `route.by: "aiLoop"`) until a person writes, with routing on or off. A message that may be an AI's (from an account seen sending one, or starting with an AI mark) waits up to 8 seconds for its report; a late report still counts and ends a call it opened with the owner's rights.
- **`zalo_inbox` `origin`** (`msgIds`): whether this engine sent those messages (an agent, a notice, a staff relay), after the sends in flight, so that a program serving several accounts of one owner (the Companion) tells exactly an AI's message on another account from one he typed.
- **`routing.aiMarks`** (account policy key, at most 200 marks): the marks the AI agents of the owner's other accounts start their messages with.
- **`msg send-voice` sends a local `.aac` or `.m4a` file** as well as a URL: the file is uploaded first (on the running daemon's socket when there is one), then sent as a voice message from the address Zalo gives back, as `zalo_send_message` `voice` does since 3.9.0. `--upload-timeout` bounds the upload. A daemon older than 3.9.2 sends the file as a file attachment, and the command says so. The protocol layer gains `sendVoiceFile({file, ttl}, threadId, type)`.

## [3.9.1] — 2026-12-07

#### Fixed

- **The Companion's own reads are no longer refused while its AI answers a customer's call.** Since 3.9.0 the account's Companion has a call open for nearly every message, and its runtime's own work (the account's and the owner's names, the owner's My Documents) shares its credential, so `OUTSIDE_CALL` refused it about every minute and a restarted Companion no longer knew who its owner was. A request from the Companion's agent with the header **`X-Zalo-Call: none`** now answers none of its calls and acts for the owner; its AI runs, which reach the engine through the runtime's relay without that header, are still limited by the calls they answer (rule 5), a `callId` named still makes a request that call's, and the header means nothing on any other agent's request.
- **`zalo_inbox` `done` with `callId` closes only that call.** The tools' wrapper took `callId` off every tool's input but the two send tools, so `zalo_inbox` never saw it: `done` with a `callId` closed every call of the agent, and `assistant` lost the call it named. `zalo_inbox` now gets its `callId`.

#### Added

- **`zalo_inbox` `done` takes `msgId`**: the last message of that call the agent handled (with `callId`). A call a newer message came on stays open and is listed in **`kept`** (`closed: []`), so a client that closes its call when a turn ends never closes one a new message is waiting on. Without `msgId`, `done` closes as before; `msgId` without `callId` is refused.

## [3.9.0] — 2026-12-06

#### Changed

- **"Approver password" is now the "confirmation password"** ("Mật khẩu xác nhận" in Vietnamese) on the secure pages (the field's label and the failed-check lines), in the `mcp approver` help and answers, the startup warnings and the docs, so it is not confused with approving an assistant's work. Only words change: the command `mcp approver`, the policy keys `approval.secret` / `approval.deliver`, the access API `PUT|DELETE /access/<ownId>/approver`, the field `approverSecret` and the error code `APPROVER_NOT_SET` keep their names.
- **The call model: a call is the permission** (replaces per-agent privacy, claims and the owner's proofs). A message that calls an agent (a route's trigger, `@agent` or `#agent`, a reply to its message) or that the routes hand to it (a route of the table, the default route, a Zalo Bot's handler, a companion rule's hand-off) opens a **call** for that agent in that conversation, at the **caller's level** from the account's Behaviour groups, the new **`routing.access`** (`{groups: [{id, who: owner|people|groups|everyone, users?, phones?, groups?, level: none|read|reply|full}], default}`; without it the owner is `full` and every other caller `reply`). While a call is open the agent acts there at that level, and elsewhere only as far as that caller's rule reaches (an owner's call the owner's level, a `full` caller `full`, anyone else nothing; the lowest open call wins). **An agent or connection answering no call acts for the owner.** An observer's call is capped at `read`, the absence notifier's at `reply`; a hand-off lifts `read` to `reply`.
- **One access decision for every tool and list.** Each conversation a tool call names (or the one the cache knows for a message, poll or reminder), account-wide calls (profiles, friend actions, lookups), the lists and searches (filtered), and the Zalo Bot conversations' history and typing all use it. Refusals: `OUTSIDE_CALL`, `CALLER_LEVEL`, `CALL_CLOSED` (they replace `NOT_ROUTED` on the tools; the staff inbox keeps it). Every tool takes an optional **`callId`**; a send's reply names the call it answered.
- **Calls close** by `zalo_inbox` **`done`**, the owner's `@end` in that conversation, the agent leaving the account, or the safety stop (30 minutes idle, 6 hours at most). Open calls are kept in `routing-state.json` (version 2); a 3.8 state is read, its permanent conversation grants and claims dropped.
- **Messages carry their calls**: `call: {id, level, owner, group, by}` for the agent reading it, `calls: {<slug>: …}` in the webhook. With routing off the account's Companion still gets a call for every message. `zalo_inbox` gains `calls` and `done`; `whoami` lists the open calls and `actsFor`. The console's routing actions add `calls`; routing events add `callOpened` and `callClosed`.
- **The account's own messages carry `sentFrom`** (`engine` for what this engine sent, `device` for what the owner typed on a device). A device message outside My Documents reaches an agent only when it calls one, routing on or off.
- **Calls in groups need no tag of the account**; with a tag, the call is read after it. A Zalo Bot's handler is now a route after the triggers and the table, before the default.
- **One owner list**: `routing.owners` also takes `bot:<bot name>:<id>` (the owner's id on one of the account's Zalo Bots), beside user ids, `ownerPhones` and a bot's own `owners`.
- **The assistant receiver gets `actingFor`** (the engine's access decision: the owner's rights for a connection answering no call, else the caller's of the call it answers) instead of `ownerRequest`.
- `POST /access/<ownId>/route-test` takes `mentionsMe`, `bareText` and `fromDevice` on its message.
- **Content Zalo withholds is never a call.** A Zalo Bot's `message.unsupported.received` (a sender in a protected group) is stored and listed as before (`type: "unsupported"`, `unsupported: true`, empty `text`) but routed to nobody: no responder's call, routing on or off (the bot's handler, a route and the account's Companion no longer get it as a turn). `zalo_get_messages` says what it means.
- Unlinking a Zalo Bot (`DELETE /access/<ownId>/bots/<bot>`) leaves another app's webhook alone when that app has taken the bot over (`webhookRemoved: null`). A Zalo Bot in poll mode no longer deletes a webhook another app set: it stops as `taken_over`.

- **Guidelines reach an agent narrowest first, and a cut drops the broadest.** `zalo_inbox` `guidelines`, `route.guidelines` and the `YOUR GUIDELINES` section list a conversation's, then a person's or a label's, a permission group's, the agent's own, and every agent's or the whole account's last (each level in the list's order); until now they went broad to narrow, so `instructionsMax` cut the narrowest. The section now also says that guidelines never widen what the sender's permission allows, and that when two conflict the narrower one, listed first, wins. The order and the cut are the assistant's too, checked by the shared golden cases `docs/guideline-order.fixtures.json`.
- The owner's **`@agents`** answer says how calls end (his `@end` ends the calls open in that conversation early, an agent ends its own with `zalo_inbox` `done`, and a call ends by itself after 30 minutes idle, 6 hours at most) instead of "@end ends the focus".
- **A trigger calls only in call position**, one rule for `@word` and `#tag`: after the mentions the message starts with (a quote-reply's @Name) and the account's tag, the first trigger among the first 3 words (`CALL_WINDOW_WORDS`) with the triggers right after it, plus a run of `#tag`s at the very end: `#dev hello`, `Hi #dev, can you…`, `Chào anh @dev …`, `hello #dev #urgent`. A trigger further into a sentence, in quotes or backticks, or in the replied-to message is talk about a route, not a call (until now a `#tag` anywhere called, so a guideline the owner wrote that mentioned the triggers went to an agent). Call-position triggers that name two or more different responders call none of them; the message goes to the routes and the default. `POST /access/<ownId>/route-test` takes `mentions`.
- **`who: "groups"` is deprecated** on the Behaviour groups (`routing.access`) and the guideline groups: it is still read, as `who: "everyone"` with `where: {kind: "threads"}`.

#### Removed

- `routing.isolation` and `routing.claims` (accepted and ignored), the human pause, sticky focus and claims (`routing.settings` durations ignored), `zalo_inbox` `owner_access` and `msgId`, the owner's proofs (`ownerRequest`, the `verify` op, `PROOF_USED`, `NOT_OWNER_REQUEST`; a leftover `owner-proofs.json` is removed), and the console's owner mark on an OAuth grant (`PUT /access/<ownId>/oauth/grants/<grantId>/owner` answers 200 `{retired: true}` and keeps nothing; grants no longer list `owner`).

#### Added

- **`zalo_send_message` sends a voice message from a file**: `voice` takes an `.aac` or `.m4a` file (a path on the server's machine, or `{fileId}` / `{url}` / `{data, name}` for a caller on another machine); the server uploads it to Zalo, then sends it as a voice message from the address Zalo gives back. `voiceUrl` still sends one from a URL. To a Zalo Bot conversation the file goes as `files` does (an `.aac` by `sendVoice`).
- **One audience model: who wrote a message and where.** The Behaviour groups (`routing.access`) and the guideline groups take **`where`** (`{kind: any | dm | group | threads | labels, threads?, labels?}`, default `any`) beside `who`, and **`who: "labels"`** (`labels`: the Zalo label on the sender's own DM, wherever he writes); first match wins, as before. Guidelines take an audience scope **`{who, where}`** beside the scope strings. Routes: a trigger's `who` takes **`people`** (`users`, `phones`) and **`labels`**, the owner always may; **`match.senders`** also takes `{users, phones}`; **`match.labels`** takes `{id, text}` as well as the text. A Zalo label is matched **by id first**, so renaming it in Zalo keeps every setting that names it, and by its text when no id is given or the id is gone. Every new key is checked like the rest (a bad one names its field). `POST /access/<ownId>/route-test` takes `senderLabels` (the labels on the sender's DM).
- The protocol layer hands every client id it issues to an app hook, `api.onClientId(id)`.
- **A Zalo Bot taken over by another app is noticed, never fought over.** A bot has one webhook URL at Zalo, and another app given the token replaced it silently: the daemon's bot went quiet with no word. The daemon now reads `getWebhookInfo` before it sets a bot's mode and while the bot runs (every 5 minutes ± 30 s, and at once after 30 minutes without updates following some; in poll mode also after a `getUpdates` refusal). A URL that is not its own (or, in webhook mode, none at all twice in a row) stops the bot: state **`taken_over`**, reason `another_app`, a `bot` event, and `takenOver: {at, host}` in `GET /access/<ownId>/bots` (the other URL's host only, never its path or query). Nothing is set or deleted at Zalo then, and a restart stays stopped (the mark is kept in the bot's sealed record). Only the owner takes the bot back: a first link or a new token through `POST /access/<ownId>/bots`, or the new **`POST /access/<ownId>/bots/<bot>/reclaim`** (sets the mode at Zalo once more, answers the bot's new state, audit `bot.reclaim`). The bot's status also shows `appliedAt` and `webhookCheckedAt`.
- **Connected apps and API keys show when they were last used, and unused ones are cleaned up automatically** (no
  setting). OAuth grants list `lastUsedAt` (an access token on `/mcp` or a refresh), clients and API keys too, written
  at most once an hour. A running daemon cleans up shortly after start and then daily: a grant unused for 30 days is
  revoked, a self-registered client with no live grant and unused for 30 days is removed (clients made through the
  access API or configured never are), an API key unused for 90 days is revoked unless made with `keep` (`POST
  .../api-keys` `{keep}`, `PUT .../api-keys/<keyId>` `{keep}`). Every grant, client and key lists `removeAfter`. Each
  removal is audited with ids only and listed by the new `GET /access/<ownId>/removals` (and the summary's `removals`).
- **Signing in again with the same app no longer leaves a stale twin.** An app that registers again with the same name
  and redirect URIs and no secret gets its earlier client back, and its new grant replaces its earlier grant for the
  same agent.
- **The browser pages take a deployment's brand: `pages.brand`** in the runtime policy (tenant < user < account, live): `{name, mark?, color?, colorDark?}`. The one-time secure pages (an app's consent, an approval, the PIN) show its name and mark in the header, its name after the title, and its colors. The mark is an SVG or a `data:image/...` URI, kept as a `data:` URI and always shown as an image (the page's CSP then allows `img-src data:`); a value that is not one of these is refused with the field it names. Unset, the pages look as before ("zalo-agent-cli" and its mark). See `docs/configuration.md`.

#### Fixed

- **The OAuth approve page's agent picker.** Both languages of an option ran together in the select ("No agent (…)Không gắn agent (…)"), since an option holds no markup, and the long option pushed the select past the card. Options now carry the page's language (the link's `?lang`, else the browser's Accept-Language) and the switch swaps them; the select fits the card. A help line under it says what "no agent" means and when to bind one. The new agent's name shows only while "a new agent" is chosen, and the server ignores a name sent with any other choice (it used to keep it beside an existing agent).
- **A password manager no longer fills the owner's login into the agent's name.** A browser takes the text field before a password as its user name and ignores `autocomplete="off"` there: the approve page now has a hidden user name (the account) before the approver password (`autocomplete="current-password"`), and the name field is `agent_label` with autocomplete off.

- **A group the account left, lost or that was disbanded no longer fails the boards stage on every pass.** Measured live on a test account: such a group's board list answers code 112, not one of the codes the stage counted as `gone` (161, 164, 166, 167, -20017, -20018, none of which a board list answered). Every such group was a failure on every pass and the stage reported `partial`. 112 on a group's board now counts as `gone` (`goneCodes` `112`, reminders not asked, left out until the group comes back); 112 anywhere else stays a failure, since there it is Zalo's general answer. Also measured: such a group's reminder list answers an empty page (code -9), a DM's board answers normally for a peer that is not a friend, and empty for a peer this account blocked (blocking empties a DM's board; it stays empty after the unblock).
- **A daemon that ends on a refused saved login (exit 4) is `signed_out`, not `stopped`.** With `ZALO_EXIT_ON_SIGNED_OUT=1` the daemon exits 4 when Zalo keeps refusing the saved login; it now leaves `revoked.json` (a time only) in the account folder, like `kicked.json` for a kick. `fleet status` shows the account as `signed_out` (`revoked` in `--json`) and the fleet controller publishes `account_state` `signed_out` for it, so "add the account again by QR" is no longer lost once the daemon is gone. A login, a QR add, a renewal or the next connect removes it with the kick marker; with both markers the later end wins. `fleet status --check` is unchanged (it still fails on `signed_out`).

## [3.8.1] — 2026-12-05

#### Added

- **`conversation_gone`: one event when a conversation stops being the account's**, for a consumer that keeps its own copy of the account's conversations (a companion): `{event: "conversation_gone", accountId, threadId, threadType: "dm"|"group", reason, at}`, ids only, `at` in ISO-8601 UTC. `reason` is `deleted` (the conversation was deleted: live, on another of the owner's devices, found in the zCloud queue, or by this server's own `zalo_conversation` `delete`), `disbanded` (the group was disbanded or dispersed), `left` (the account left it) or `removed` (removed, or removed and blocked, from it). A daemon (`mcp start`) sends it to its webhook, the same signed receiver and outbox as the message events, and to the live buffer as a system event (`zalo_get_messages`, `zalo_wait_for_message`); `listen` prints it and writes it to its JSONL and webhook. A group exit says it at once, before any purge; the same delete seen again (live, then in the cloud queue) says nothing; a hidden chat's is left out unless hidden chats are shown.
- **`zalo_lookup_user` with `self: true` returns `myDocumentsId`**: the threadId of the owner's My Documents, which `me` stands for in the tools.
- **`zalo_get_history` takes `me`** (or the account's own user id) for My Documents, as the send tools do.

#### Changed

- **Per-agent privacy covers every tool that acts in a conversation.** With `routing.isolation` on, an agent was kept out of conversations never routed to it for reading and sending only: `zalo_react`, `zalo_undo`, `zalo_delete_message`, `zalo_conversation` (pin, mute, archive, hide, read marks, delete...), `zalo_poll`, `zalo_note`, `zalo_reminder`, `zalo_group`, `zalo_label` `assign`/`unassign`, `zalo_cloud`, `zalo_sync`, `zalo_read` and `zalo_write` still acted there. Now every one of them uses the same grant as a read or a send (routed to the agent, a route naming the conversation or its label, the default route's or a service's open conversation, an `owner_access` window) and refuses any other conversation with `NOT_ROUTED` before anything reaches Zalo. A call naming a message, a poll or a reminder without its conversation (`zalo_undo` by `msgId`, `zalo_poll` `vote` by `pollId`, the source message of `zalo_forward_message`, `zalo_view_media` by `msgId`) is checked in the conversation the cache knows it in, and refused when the cache does not know it (name the conversation). My Documents stays open, as for a send. The lists of `zalo_conversation` (`pinned`, `archived`, `muted`, `hidden`) show only the caller's conversations. Without isolation nothing changes.

#### Fixed

- **WAL checkpoints no longer hold a daemon in one stretch during stepped work.** SQLite writes the WAL back inside the commit that takes it past 1000 pages, on the thread that commits: during a large conversation delete, a sender fill, a quota/retention purge, a group-exit purge or an offline backlog, every ~16th step held the main loop 200-380 ms for it. Each of those now writes back the pages of its last step between two steps (a `PASSIVE` checkpoint that never waits for another connection), with the loop handed back before and after. A restore's store worker does the same on its own connection between its transactions (its automatic checkpoints are off), and once more when it closes. Measured on a delete of 60,000 messages with SQLite's automatic checkpoints on (test server): the main loop's longest held stretch went from 588 ms to 38 ms, and the longest checkpoint step took 5 ms.
- The board errors that mark a conversation `gone` for the boards stage (161, 164, 166, 167, -20017, -20018) were checked against the protocol references: no change. 167 is the not-a-member answer measured live; a gone group's reminder list answers an empty page, so it never counts as a failure.

## [3.8.0] — 2026-12-02

#### Added

- **The routed agents share the account's assistant features.** The policy key `routing.assistant` (account, `{url}`) names where the agents' calls of the assistant's features go (its scheduled tasks, tasks, reports, workspace files, rules). Every bound agent but the assistant itself then has the new `zalo_inbox` action `assistant`: without `tool` it lists the tools the agent may use, with `tool` and `args` it calls one, and `threadId` names the conversation it acts in. The receiver decides per call what the agent may do (in a conversation what the assistant would get there; without one what anyone else gets, never the owner's); the owner's rights only with `msgId`, the owner's message the engine routed to that agent by its trigger in the last 30 minutes, checked in the engine's buffer and passed on as `ownerRequest`; the engine passes the agent and the conversation in a JSON POST signed like the webhook, and refuses a conversation never routed to the agent under per-agent privacy. Bound agents are told about it in their MCP instructions.
- **The owner's proof, and acting for him.** `zalo_inbox` `assistant` is open to every MCP connection, bound to an agent or not (routing off, an account-level key or app: passed as `agent: null` with its `connection`). The owner's rights need a proof the engine checks itself: the caller's own OAuth connection that the console marked as the account owner's (new admin route `PUT /access/<ownId>/oauth/grants/<grantId>/owner`; never an API key), or `msgId` of his request at most 30 minutes old: his tagged message in My Documents, his message to a Zalo Bot that links him as the owner (`bots.<bot>.owners`), or, for a bound agent, his message routed to it by its trigger. Each message proves one request (`PROOF_USED`). A proven call, or the new `zalo_inbox` action `owner_access`, opens that one conversation to the caller for 30 minutes, outside its routes too, audited with ids only (routing event `ownerAccess`); without a proof `NOT_ROUTED` stays. An OAuth owner's connection is confirmed by the receiver on every call and every opening (`op: "verify"`), never by the engine's mark alone, and its open windows close as soon as the mark is cleared.
- **The owner's guidelines reach the routed agents.** The policy key `routing.guidelines` (account) carries the guidelines the owner wrote for his assistant that also apply to the other agents bound to the account: scopes `all`, `agents`, `agent:<slug>`, `chat:<conversation id>` and `group:<permission group id>`, a per-guideline `routed` switch (default on), the account's permission groups (`owner`, `people` by user id or phone, `groups`, `everyone`; first match wins) and `instructionsMax` (default 4000 characters). An agent's MCP instructions get a `YOUR GUIDELINES` section with the account-wide and its own guidelines, cut at that size; the new `zalo_inbox` action `guidelines` returns those in force for a conversation (with its permission group and a `rev`); every routed message an agent reads carries `route.guidelines` (ids, never text) and `route.guidelinesRev`. The assistant itself gets none this way (its rules come with its own settings).
- **The Chat history brief for routed agents, when the owner allows it.** `routing.briefAgents` (account, default none) names the agents that may read the assistant's brief of a conversation their route covers, with the new `zalo_inbox` action `brief` (`BRIEF_OFF` for any other agent). The engine never reads the assistant's files: it asks through a `briefRequest` routing event and takes the answer through `POST /access/<ownId>/routing` action `brief` (at most 48 KB); the reply is the brief, a code (`NO_BRIEF`...) or `pending` with `retryAfterSec`. Answers are kept in memory only, five minutes.
- **The owner on a Zalo Bot.** A bot's settings take `owners`: the account owner's id as that bot sees him. His messages to the bot count as the owner's for the routes (`senders: owner`).
- **My Documents goes where the owner says, and only when tagged.** The routing block takes `myDocuments` `{handler: companion | routes | agent:<slug>, words}` (policy key `routing.myDocuments`). With it, the owner's own My Documents message goes to an agent only when tagged: with an agent handler, `@<word>` at the start or `#<word>` anywhere (the agent's slug or one of `words`); with `routes`, a route's trigger or `@<agent>`. Anything else goes to `nobody` (observed only): My Documents is also the owner's folder of notes and files. Unset: My Documents is routed like any chat, as before.
- **Support access to an account's private log content, for a limited time.** The policy key `logging.supportContent` (account; `{"until": "<ISO-8601 UTC>", "grant": "<32 hex>"}`, `until` at most 31 days ahead, `null` or absent is off) lets that account's daemon log show the private content it otherwise redacts. Every line that shows some starts with `[support-content]` (JSON: the `msg` starts with it and the object has `"supportContent": true`); a set or a clear applies at once, and redaction resumes by the clock when `until` passes, with no change or restart. The log says when it turns on (`until`, the grant's first 8 hex characters) and off, without content. Another account's grant never shows this account's content; the fleet controller shows a line's content only for an account whose grant it knows to be in force.

#### Changed

- **A daemon's log holds no private content.** Message text and previews, names of senders, contacts, groups and conversations, phone numbers, emails, users' file names and model output are written through `priv()` (`src/core/log-privacy.js`) and leave the log sink as `‹private N chars›`: `daemon.log`, and the stderr of a foreground `mcp start`, `listen` or `fleet serve` (a service manager's journal, an MCP client's log). A line still says ids, kinds, counts, sizes, durations and codes. Changed: `listen`'s per-event debug line (it was the whole event, text included) now says the event, its conversation and message id, and the rest as private; the query string of the HTTP request line is private; a sync stage's parameters and result show numbers and code words, any other text as private. A CLI in a terminal (`msg list`, `mcp wait`, a foreground `listen`'s own event output) is unchanged. `npm test` fails on a daemon log call that writes a message's text, a name, a phone number, a title, an email or a file name outside `priv()`.
- **Chats stay unread unless someone asks to mark them read.** The account owner keeps track of what he has not read himself on his phone and computers, so a read mark on Zalo is now asked for, never a side effect:
  - **CLI:** `conv read` (with `--mark-only` too) and `msg seen` need **`--read`**. Without it they send nothing, say the chat was left unread and how to mark it (`--json`: `{success: true, threadId, threadType, markedRead: false, leftUnread: true, note}`), and exit 0. A script that marks chats read adds `--read`.
  - **The policy key `readMarks`** (`off` by default, `on` for a fully automatic customer-service account; also `mcp-config.json` `readMarks` and `ZALO_MCP_READ_MARKS[_<ownId>]`, live, in the admin API's effective settings): whether the agents and add-ons working on the account may mark its chats read on their own. Nothing in the engine marks a chat read by itself either way (the listener sends delivered receipts only, as before). `zalo_conversation` `read` and `seen` still mark when called, and their reply adds `readMarks` and `readMarksSource`; with `off` its `note` says nothing marks the account's chats read on its own and to mark one only when the owner wants it. The MCP instructions tell every agent to leave chats unread unless the owner asked or turned read marks on.
  - **Not the local cursor:** `zalo_mark_read` (and `mcp mark-read`) only move a consumer's cursor in the server's buffer, as before; they never mark anything on Zalo and ignore `readMarks`.

#### Fixed

- **The boards stage (notes, pins, polls, reminders) is no longer always partial.** Every pass asked about every cached conversation, the groups the account had left, been removed from or seen disbanded and the deleted conversations included; each refusal counted as a failure and flagged its conversation to go first next time, so the same dead conversations failed on every pass. Now a conversation the account no longer has is skipped without asking Zalo, and one Zalo answers has no board for the account (group not found, not a member, not allowed, not a friend, blocked) is counted `gone`, not failed, and left out of later passes until it comes back: a newer message, a board change or a group event that reaches the account. The result says `done`, `gone`, `skipped`, `failed` (real failures only) and `rateLimited`; the stage is `partial` only for a real failure or a rate-limit stop. A daemon's `boards` stage writes one line per pass to `daemon.log`, counts and Zalo's codes only.
- **A sync never holds the daemon any more.** A full message restore decoded and stored its batches on the daemon's main thread: on a large account (89 batches) the event loop was held for up to 15 s at a time, so socket pings were missed and the socket dropped, MCP calls timed out, bot wakes went unanswered and the health check called the daemon unresponsive. A restore now runs in a worker thread of its own (the store worker), with its own database connection: it downloads on the main thread (the account's identity and proxy), then decrypts, decompresses, decodes and writes there, in transactions of at most 25 ms with a short pause between them, and holds off whenever the main thread's loop is busy, so a live write waits for one short transaction at most. The main thread only asks, acknowledges, plans each batch (its threads and senders) and keeps serving the socket, live messages (stored and readable at once), MCP calls, the daemon channel and the admin and health routes. While a restore runs, the main connection no longer checkpoints the WAL the worker fills (the worker does). The requests, batches, releases, coverage bookkeeping, retries and cancel are unchanged and the rows stored are the same; a cancel stops the worker before its next transaction; a worker that dies fails the stage with `the sync's store worker stopped (…)`, keeps what was stored, releases the phone's sessions, and leaves the daemon running. The restore's non-friend titles, resolved senders and refreshed DM titles are written by the store worker too. Measured on a synthetic restore of 178,000 messages in 178 batches (test server, the fake phone serving in the same process): the main loop's longest wait went from 515 ms (p99 397 ms) to 83 ms (p99 65 ms), and an MCP-like call made every 100 ms (a cache read, then a live message stored and read back) from 471 ms to 67 ms at worst.
- **The event-loop watchdog of a restore.** Its result, its progress events and `zalo_sync_status` (`eventLoop: {maxMs, p99Ms}`) say how long the main thread's event loop waited at worst while it ran; the stage log says it at the end (a warning from 200 ms). The result's `store` says where the batches were stored, how many transactions it took and the longest one.
- **The other background work hands the loop back too.** The quota/retention pass of a daemon (`retention.purgeEvery`, `db purge` through the daemon) purges in steps of at most 500 messages, with the event loop handed back between steps and between slices of the files it removes, and checkpoints without waiting for another writer; an age rule over a year of messages was one DELETE that held the loop for seconds. The offline backlog the self-heal fetches after a drop (thousands of rows after hours offline) is stored with the loop handed back every 50 ms. A page of the zCloud queue, a burst of delivered/seen receipts, a read-state or pin control naming many conversations, the reactions placed after a drain and a batch of contact-name titles are each written in one commit instead of one per row (every commit is a synced write); a first alias load's titles go in bounded transactions.
- **Nothing else a daemon does beside its live handling holds it either.**
  - **The search index is built beside the daemon.** On a database without it (an older engine's, or a large restore), the first search folded and indexed every message inline: 18 s on 421,000 messages. A daemon (`mcp`, `listen`) now builds it at start in a worker thread on its own connection, a short step at a time and never while the main thread is busy; its searches build nothing themselves. A `zalo_search_messages` that comes while it is built waits for it (up to 20 s, without holding the daemon) and is then refused with how far the build is ("try the search again in a minute"). `msg search` outside a daemon builds it as before.
  - **A large "delete conversation" is applied in steps.** One with more than 1,000 cached messages raises the conversation's delete marker at once (nothing at or before the cut is stored again) and removes the messages 500 at a time, with the event loop handed back between steps; a smaller one is applied at once, as before. Its `deleted` count is the messages it removes.
  - **The media download of a live attachment reads less.** The list of links known dead and the media folder's conversation index are kept in memory while their files are unchanged (read again when another process wrote them), the index is rewritten only when a name changed, and a run for one conversation reads that conversation's name only, not every conversation's.
  - **The reaction drain writes a page in one commit**, not one per reaction.
  - **A sender's rows are filled in bounded steps.** The user id and name of a sender resolved after a restore (and the deferred fill-in) update at most 500 of that sender's messages per step, so a sender of tens of thousands of messages never holds the database.
- A Zalo Bot's reply to the owner's own chat with it, which also arrives in the account's personal chats, no longer reaches the agents as a new message (it started a run answering the assistant's own reply).
- `routing.ownerPhones` reaches the router: the owner's other accounts by phone count as the owner's (the key was checked but never read).
- **A route naming a Zalo label opens its conversations at once after a start.** Under per-agent privacy, the first calls of the route's agent (or observer) after the daemon started were refused `NOT_ROUTED` in a conversation carrying the label (read, send, `zalo_inbox`), and the first message there went to the default route, until the account's labels had been read. A privacy check and the routing of a message now wait for the labels the first time a route naming one applies (at most 5 seconds); a failed read is tried again after 30 seconds. A route naming the conversation itself already granted it before any message.
- **Every Zalo Bot event is accounted for in the daemon's log.** Each stored bot message gets one line naming its conversation and where it was handed (`agent <slug>` or the routes; never its text); a repeated update, an update for a bot the daemon does not run (acknowledged, so gone at the edge), an event left queued while the bots are idle, an event the daemon did not store (with how many stay queued), and an update the daemon took longer than 60 s to store are each said. The event stream says once that the edge answers (`event stream: pulling`), the bots' status now shows `lastEventAt` and the last pull for webhook bots (both stayed empty), and a bot wake that finds no bot worker to nudge is logged by the fleet controller.

## [3.7.3] — 2026-12-01

#### Fixed

- **A webhook Zalo Bot's messages reach the daemon again, and the console's routing views answer.** The daemon's loopback channel refused `/bots` and `/routing` with a 404 (read as "the running daemon is too old"): the routes were dispatched but missing from a separate list of accepted paths. A bot wake from the edge therefore failed with `BOTS_NOT_RUNNING` and its events stayed queued. One table now decides both. The bot worker also logs each change of its event stream (`[bots] event stream: off|idle|waiting|backoff (why)`), which was silent.

## [3.7.2] — 2026-12-01

#### Fixed

- **Reading an account's storage usage no longer stalls its daemon.** With the account folder on a shared (network) volume, every `GET /zalo/admin/usage` walked the media folder (thousands of files) with synchronous calls and held an idle daemon's event loop for 6-8 s, delaying socket pings and lease renewals; a console polling usage caused it every few minutes. A daemon now keeps its usage in memory: the database's bytes are read live, and media, uploads and outbox come from a walk of the folders made with async calls in the background (one at a time, at most four folders at once) when the figure is older than 10 minutes, moved in between by the bytes each media download writes and each purge removes. The admin usage route, `zalo_profile` `usage`, `account status`, the room check before downloads and the quota/retention pass (`retention.purgeEvery`) all read it; the pass re-measures first, without holding the loop, and so do the tenant and user members whose daemon is stopped. `usage.measuredAt` says when the folders were walked, and a new `usage.stale: true` that a newer walk is under way; every other field is unchanged. The fleet controller's `GET /zalo/admin/usage` measures an account that never left a figure with async calls too. The CLI (`db usage`, `fleet purge`) measures as before.
- **The `media` stage no longer freezes its daemon on a long run of links it skips.** A stage that went through 2,000 links already known dead held the event loop for 114-166 s on a network volume: each skipped link returned without a real wait, and before each one the run asked the disk and the policy files whether there was room. The room check now runs again only after the run has written something (or 10 s later), the queue is read 500 rows at a time, and the run hands the event loop back at least every 50 ms.
- **A whole-group delete clears only that group.** The conversation is taken from the cached anchor message, else from the entry's `uidTo`; `destId`, which can name the account itself or its self chat, is no longer read first, so a group delete can never clear another thread.
- **A conversation deleted on another device before the live delete event was applied is now cleared from the cache by the cloud walk.** zCloud's queue records every "delete conversation" done on one of the account's devices as a `del_thread` entry; `sync-cloud` (and `sync`'s cloud stage, `zalo_sync` `cloud`, the daemon's own walks and pushed entries) applied it only to the zCloud index, so a conversation deleted on the phone while nothing applied the live event kept its messages here. Now such an entry (the account's own `chat.delete` of type 2 for a DM or 4 for a group) clears the conversation exactly as the live event does: every cached message at or before the anchor (the newest message the deleting device had) goes with its reactions, search entries and downloaded file, and the delete marker is raised, never lowered, so a second walk changes nothing and no sync brings them back. When the anchor is not cached its client id is read as its time; when it is not one, nothing is cleared. The moment of the delete is never the cut, so messages that arrived between the anchor and the delete stay, as on Zalo. A group-leave entry, or one another account sent, still touches only the index. Older deletes are reached by `sync-cloud --full`. The walk's stats add `messagesCleared`, `conversationsCleared`, `conversationDeletes` and `conversations` (`[{threadId, group, cut, messages}]`).

#### Added

- **`sync-cloud --dry-run`** walks the queue and writes nothing (no index change, no saved place, no message removed, no sweep), and reports which conversations a real walk would clear and how many cached messages each holds, ids and counts only. It walks in its own process even beside a daemon, which an older daemon could not be trusted to honor. Run `sync-cloud --full --dry-run` before an account's first `--full` with this version.

## [3.7.1] — 2026-12-01

#### Fixed

- **A full sync on a large account no longer stops a pool daemon on its own lease.** On an account with 1,305 conversations the messages stage held the event loop for 8 s and then about 30 s: it wrote one title per friend, group and resolved conversation, each in its own transaction, which on a shared (network) disk waits for the disk every time. In leased mode the daemon's guard then judged its lease by the deadline its starved one-second check had last read, found it passed and stopped the daemon mid-sync (exit 5), although the lease client had renewed the lease all along; the console job failed and every retry started over. Now the guard, finding its kept deadline passed, reads the lease file and the fence again before it stops: the same token with a later deadline is still this engine's lease, while a lease that is gone, re-granted with another token, fenced by a newer holder, past the file's own deadline or unreadable still stops the daemon at once. And the restore's bulk writes (thread titles, the non-friend name refresh, resolved senders, the deferred-name fill-in, a batch's range bookkeeping) go in transactions of at most 500 rows or 50 ms with the event loop handed back between them; the thread titles are written beside the restore instead of before its first message request.
- **A stall line in daemon.log says how full the heap was** (`event loop was blocked for 21.2s … (heap 1900 of 2048 MB)`): a heap near its limit stalls the loop in garbage collection.

## [3.7.0] — 2026-11-30

#### Added

- **Zalo Bot: a fourth official surface, `bot …`** (Zalo's Bot API, bot.zapps.me). `bot login|list|logout|me|send|send-photo|send-file|send-voice|send-sticker|typing|poll` and `bot webhook set|delete|info|test`: send as a Zalo Bot (text with markdown/html or style runs, photos, files, AAC voice, stickers, typing), read its updates by long polling (`getUpdates`, `--timeout` 1-50 s; a wait with no event, or the 504 Zalo's gateway answers at the end of a long one, is `[]`), and set, test, inspect or delete its webhook (the secret Zalo sends in `X-Bot-Api-Secret-Token` comes from `ZALO_BOT_WEBHOOK_SECRET`, `--secret-stdin`, or is made and shown once). Several bots are kept by name (`--bot <name>`; with one stored it is used). `bot webhook info` and `bot webhook delete` on a bot with no webhook answer `url: null` and `removed: false` (Zalo's 404 and 400 there mean "none set"). Zalo's documented limits (text and caption length, counted in UTF-16 code units as Zalo counts them, file types and sizes, https URLs, a public webhook URL, the secret's length) are checked before anything is sent, and Zalo's error codes are named (401 token invalid, 422 not allowed to message this chat, 423 forbidden words, 429 monthly quota used up, 503 maintenance). Every reply is one JSON object with `--json`. Guide: `docs/zalo-bot.md`.
- **Bot tokens are sealed and never shown.** They live in the official folder (`~/.zalo-agent/bots/bots.json`, `--oa-dir` / `ZALO_OA_DIR`), sealed by the key layer under the folder's own keyring; commands show `tokenHint` (the last four characters). A token is never a flag: `bot login` reads `ZALO_BOT_TOKEN`, standard input (`--token-stdin`) or a prompt that does not echo. The Bot API carries the token in the URL path, so no request URL is printed and every error, Zalo's own description included, has tokens removed.
- **`zalo_official` runs the `bot` commands** (all but `bot login` and `bot webhook set`, which take a secret and stay on the CLI), with `fileArgs` for `send-photo`, `send-file` and `send-voice`.
- **Zalo Bots in an account's daemon (the bot channel).** An `mcp start` daemon runs the account's Zalo Bots when the account has a `bots` block (policy, or `mcp-config.json` `bots` / `accounts.<ownId>.bots`); without one nothing starts and nothing changes. A bot is linked to the account through the admin API (`POST /access/<ownId>/bots {bot, token, webhookSecret?}`, checked with `getMe`, sealed in the account folder; `GET …/bots` its status; `DELETE …/bots/<bot>` unlinks it and removes its webhook at Zalo). Per bot: `mode` `webhook` (Default when the bot has a `webhookUrl`; Zalo posts to your edge, the engine pulls the account's events from `botEvents.url` with signed requests and acknowledges each once stored) or `poll` (Default without one; `getUpdates` by the engine, for development and tests only: Zalo keeps no queue, so an event that comes while no poll is open is lost), `handler` `companion` (Default), `agent:<slug>` or `routes`, `pollTimeout` (Default 30 s, at most 50: a larger value is held at 50), `pacing` (Default one send a second per conversation, ten a second per bot) and `quota.monthly` (Default 3,000, Zalo Basic). Guide: `docs/zalo-bot.md`.
- **The bots run in their own process, tied to a working login.** The receiving loops run in a child process the daemon forks (`dist/zbot-worker.js`), and the pool lease. A polling bot keeps a `getUpdates` call open back to back: the next one goes out at once after every reply (updates, Zalo's 408, or its gateway's 504/502 at the end of a long wait), and only a real failure waits, 1 s doubling to 5 s; the edge's event stream backs off 1 s doubling to 60 s. While the account's login is broken, signed out, yielded to another session or kicked, its bots do nothing (no polling, no event pulled, sends refused `BOT_IDLE`) and their status says why; they resume when the login is healthy. A parked on-demand account runs its bots without waking its Zalo socket.
- **Bot messages reach the agents like any message.** Each update is a message in a `zb:<bot>:<chat>` conversation with a `channel` block (`{kind: "bot", bot, botId, event}`), deduplicated, stored with its conversation (the Bot API keeps no history), its photo, voice or file downloaded at once, routed by the bot's handler and sent to the account's webhook. Routes take a new condition, `match.channel` (`personal`, `bot:<name>`, `bot:*`), and `route-test` a `message.channel`.
- **`zalo_send_message` answers in a bot conversation.** To a `zb:` threadId it sends through the bot: text (markdown, split past 2,000 characters as Zalo counts them, in UTF-16 code units, never inside an emoji), photos, AAC voice, files and stickers, paced, counted against the month's quota and stored with the agent that sent it. `BOT_UNSUPPORTED` for what a bot cannot do (quotes, mentions, cards, video, bank card, QR transfer, urgency) and for every other tool given a `zb:` id, `BOT_NO_CONTACT` to a conversation nobody wrote to the bot from, `BOT_QUOTA` past the quota or on Zalo's 429; Zalo's 401, 422 and 423 are `BOT_TOKEN_INVALID`, `BOT_NOT_ALLOWED` and `BOT_CONTENT_REFUSED`. `zalo_conversation {action: "typing"}` on a `zb:` thread shows the bot as typing (`sendChatAction`; `BOT_IDLE` while the login is unhealthy). The agents' INBOX instructions say all this when the account runs a bot.
- **`bot` events and a wake for the edge.** Each change of a bot's state (`polling`, `webhook`, `idle` with its reason, `token_invalid`, quota `warning`/`reached`) is a `bot` event on the account's webhook and the fleet controller's stream; `POST /zalo/admin/accounts/<ownId>/bots/wake` makes a running daemon pull its waiting events now, starts a stopped one, and answers `409 BOT_IDLE` while its login is unhealthy or it was kicked.

#### Fixed

- **The fleet controller publishes the routing events.** A daemon's `/status` never carried where its Companion Router's events stood (`routing`), so the controller's `routing` events never went out; it does now (and `bots`, the bots' states).

## [3.6.3] — 2026-11-30

#### Added

- **Labels can be created, renamed and deleted.** `label create <text> [--color] [--emoji]`, `label rename <idOrText> <newText>` and `label delete <idOrText>` (asked about first: `--yes`, `--dry-run`), and the same as `zalo_label` `create` (`labelText`, `color`, `emoji`), `rename` (`labelId` or `labelText`, `newText`) and `delete` (`labelId` or `labelText`; `confirm`, `dryRun`). Each changes one label: it reads the list and its version, changes that entry and sends the list back with that version, and when the list changed meanwhile it reads again and retries once, then fails plainly. A new label takes the next id and, unless one is given, the first palette color no label uses; a name another label already has (ignoring case and diacritics) is refused. Replies carry the label `{labelId, text, color, emoji}` and the new version. 334 CLI commands.
- **A code beside every sync stage's reason.** `sync --json` stages, the job progress events and the fleet's job view carry `code` (`DB_BUSY`, `ACCOUNT_HELD`, `NOT_SIGNED_IN`, `PHONE_NOT_CONFIRMED`, `RATE_LIMITED`, `CONNECTION_LOST`, `TIMED_OUT`, `NOT_A_MEMBER`, `NO_ZCLOUD`, `NOTHING_TO_DO`, `NOT_NEEDED`, `STAGE_FAILED`; `src/core/reason-codes.js`), and a failed job `errorCode`, so a console can show its own words and keep the sentence as a detail.

#### Fixed

- **A new agent never inherits a deleted agent's access.** Everything was keyed by the agent's short name, so an agent made later under a deleted one's name took over its sign-ins, the replies to its messages and the conversations routed to it. `routing.agents[].since` (when the agent was made) now bars a sign-in granted, or a reply to a message sent or routed, before that time; and the daemon forgets what was routed to, held by or focused on a short name once it leaves `routing.agents`, also when it left while the daemon was down.
- **Engines sharing account folders no longer act on each other's daemons.** A lock and a daemon's channel record now name their machine; a record written on another machine is never judged by its PID, deleted or stopped from here, and only the engine holding the account's lease replaces it. In leased mode the purge, the account jobs (sync, attachments, purge) and the check skip an account another engine holds, and `sync` refuses to run beside a daemon whose channel does not answer instead of logging in a second time (which signed the daemon out).
- **"Delete for me" removes the message, as Zalo does.** Zalo deletes such a message outright (its row, file, reactions and search entry); the cache kept a content-free row with its sender, time and type. It is now removed, its reactions with it, and only its id is kept (`removed_messages`) so a sync or a history fetch cannot write it back. A recall still keeps its content-free placeholder, as Zalo does.
- **A whole conversation deleted on another device is deleted here too.** Zalo's delete entries carry a type (1 one DM message, 2 the whole DM up to its anchor, 3 one group message, 4 the whole group); the listener read only the first entry and treated every one as a single "delete for me", so a phone's "delete conversation" removed only its newest message. Types 2 and 4 now remove every message at or before the anchor and raise the conversation's delete marker, every entry of a frame is applied, and `conv delete` removes the messages too instead of only marking the conversation.
- **A deleted conversation leaves the conversation lists.** `conv recent` and `zalo_list_conversations` leave out a conversation deleted here or on another device (its delete marker at or after its last message), and a DM Zalo's conversation list no longer has, until a newer message arrives, as Zalo shows it. A group the account left stays listed and marked gone when its history is kept.
- **`zalo_get_history` says how a removed message was removed.** A cached message of type `deleted` carries `removed`: `recall` or `delete-for-me`, so a reader shows a recalled one as Zalo does and hides one deleted for this account, instead of the stored `[deleted]`.
- **A message from an end-to-end encrypted chat is marked unreadable, not stored as text.** Zalo no longer offers encrypted chats, but conversations upgraded before still carry them: such a message keeps its ordinary type and carries an `e2ee` field. It is now announced `undecryptable` with an empty text, instead of its ciphertext being kept as the message.
- **A group the account is no longer in is listed as gone.** `zalo_list_conversations` marks a stored group that Zalo's own group list no longer has (left, removed or disbanded while no listener watched) `gone` with `goneReason: "notMember"`; a group with activity after that list was read is not judged.
- **An on-demand agent (a Claude app's connector) is never offline.** A message routed to an agent whose `delivery` is `onDemand` is no longer queued as for an absent client, and no absence notice goes to the sender: the message is there when the agent next calls. A `live` client with no open wait is still queued and its absence told.
- **Routing holds no conversation.** A route, a trigger, the default route and an agent's send no longer claim the conversation: each message is routed on its own, and a reply quoting a message goes to the agent that message was routed to (or that sent it). A `#tag` message to an agent no longer captures the rest of a direct message or group for 30 minutes, and the absence notice no longer blocks the client's answer with `CLAIMED`. Only a claim made by hand (the console, `zalo_inbox claim`/`handoff`) holds a conversation.
- **In a group, a trigger counts only after the account is tagged.** `@Account #tag …` or `@Account @agent …` routes the message; a `#tag` alone in a group goes to the default route. A direct message needs no tag. The daemon reads the trigger in the text without the account's mention.
- **A trigger names its forms.** `trigger.forms` lists `@` (the word at the start, `@word`) and `#` (a hashtag anywhere), either or both, with a bare `word`; a word saved with its sign keeps that one form.
- **`who: anyone` triggers may be any word, not only a hashtag**, and the agent's own `@name` works for anyone when a route to it lets anyone use its trigger.
- **No claims, pauses or handoffs.** `zalo_inbox` loses `claim`, `release`, `handoff` and `claims` (`route_test` stays); the console's routing API loses `claims`, `release`, `assign`, `human` and `endHuman`, and the staff inbox its `claim` and `unclaim`. No send is refused `CLAIMED` or `HUMAN_ACTIVE` any more.
- **The owner is found by phone.** `routing.ownerPhones` names the phone numbers of the owner's other Zalo accounts; the daemon looks each up through this account and counts the id it sees as the owner's.
- **No pause and no time limit.** The owner's own send no longer pauses the agents in that conversation and a reply quoting an agent's or a tagged message goes back to that agent however old it is; a conversation an agent was given stays readable by it. `sent-by.json` keeps the newest 50,000 sends with no age limit.
- **Keep the focus (`trigger.sticky`) is removed.** A trigger routes its own message only; a saved `sticky` is dropped and a focus left from before routes nothing.
- **A conversation a route names is the agent's own under per-agent privacy.** A route's target and observers may read and write in the conversations its `match.threads` lists, or that carry one of its `match.labels` Zalo labels, before any message was routed there, so an agent can post its scheduled reports to its group. A route turned off, or naming neither, grants nothing.

## [3.6.2] — 2026-11-29

#### Fixed

- **The companion is never taken for away.** An agent record carries an explicit `type`: `service` (the companion's default: woken when a message comes, always `ready`, stopped only when turned off) or `client` (every other kind's default: an interactive client). Presence no longer moves a message, so a companion woken on demand no longer loses the owner's messages to `human` a few minutes after each run.
- **A message for an offline client waits for it.** A client is online while one of its `zalo_wait_for_message` calls is open (and 10 s after the last one ended); its messages are routed to it with `route.queued: true` and read in order when it connects again, and no other agent answers in its place. The first one of each absence in a conversation carries `route.absence`, naming the default route's agent that tells the sender in its own words (`routing.awayNotice` is the owner's guidance; the engine sends no text of its own); that agent may send its one notice into the client's conversation.
- **Per-agent privacy no longer blocks the companion from a conversation nobody else has.** A service and the default route's agent are refused (`NOT_ROUTED`) only where the conversation was routed to, or is held by, another agent; a send into one nobody has goes out and makes the conversation theirs (its replies come back to them). A conversation another agent holds still refuses (`CLAIMED`); a client agent stays limited to what was routed to it.
- **Only an agent turned off hands its message on**: down its route's own `fallback` list as the owner wrote it, to the default route's target, down the default route's list, and only then to the owner. Every fallback is logged, kept as a routing event with its `reason`, and told to the owner in My Documents, an automatic-reply step included.

#### Changed

- **Node 26 (the current LTS line) is the recommended runtime.** CI runs the suite on Node 26 as well as Node 22, and releases are built and tested on Node 26. `engines` still accepts Node 22.19 or later.

## [3.6.1] — 2026-11-27

#### Fixed

- **The published package ships the decode worker.** 3.6.0 built only the CLI and the key worker into `dist/`, so an installed engine could not start its decode worker (`Cannot find module …/dist/decode-worker.js`) and every restore decrypted and decoded on the main thread, holding the event loop for seconds at a time. `dist/decode-worker.js` is built now, and a test builds the package and fails on any file the bundle loads beside itself that is not there.
- **A stall of the engine's own event loop is no longer taken for Zalo's silence.** The wait for the acknowledgement of a sync request (10 s) or a release (3 s) counts only the time the process was free to hear the answer, and reads the frames that arrived during a stall before it gives up; a busy loop can stretch a wait to at most six times its length. Storing a decoded chunk also hands the loop back every 50 ms, not only every 500 rows.
- **One unanswered sync request no longer fails the whole restore.** A message request Zalo leaves unanswered is asked again as a new session, after 2 s and then 5 s; the session given up on is released as failed. When all three tries go unanswered the run stops asking, consumes the sessions already taken, and ends `partial` with what was stored (`requestFailure` in the result says why); what was not asked for stays pending and the next run asks for it. The conversation-list request is not asked again (it is the one the phone prompts for), and without it nothing can be kept: it still fails the run.
- **Name lookups and board reads ride out a dropped connection.** A profile refresh, a user-info batch, a `gid/decrypt` batch and a board or reminder page that got no answer at all (a reset or refused connection, a connect or read timeout, a DNS failure) are sent again after 1 s and 3 s before they count as failed; a refusal Zalo did give, and a rate limit, are not. When every try fails, the log says why fetch failed (for example `fetch failed (UND_ERR_SOCKET: other side closed)`) instead of the bare `fetch failed`. None of these ever block or fail the text restore.
- **A board pass resumes on its own failures.** A thread whose notes, polls or reminders could not be read is flagged, and the next pass (`sync-boards`, `sync`'s boards stage, `zalo_sync` `boards`) reads it first.
- **An old file is no longer written off over a dropped connection.** A file past the CDN's keeping window that zCloud does not list was remembered as dead and marked gone on its first network failure (a reset or refused connection, a DNS failure, the other side closing, a timeout), so one flaky moment lost it for good. It is now asked again after 1 s and then 4 s, each time on a connection of its own; still unanswered, it is counted `old-no-answer` and left pending, and the next run asks again. Only a real answer writes a file off: a 404/410 (or a 5xx, as before) from Zalo's servers, with zCloud not listing it. A row an earlier run marked gone this way is pending again.

## [3.6.0] — 2026-11-27

#### Changed

- **The phone-backed sync gets the text in as fast as Zalo does.** The message requests go out as soon as the conversation list is in: the friend and group lists are read while the phone answers, and the name lookups (non-friend DM titles, the conversations not in the friend list, senders the account does not know, names an earlier run deferred) run beside the restore instead of before it; a message is stored at once and its sender's id and name are filled in when the lookup answers. Up to 4 sessions are consumed at once (`concurrency`, 1 to 5), up to 30 requested ahead of them, and decrypting and decoding run in two worker threads while storing stays on the main thread. A first round at priority 0 asks for the 10 most recent conversations, 100 messages each (`recentConversations`, `recentMessages`; 0 turns it off), so recent chats are readable within seconds; the full rounds follow and nothing is stored or counted twice. Every session is released together at the end of the run (or on a cancel or a failure), with one more try for a release that was not acknowledged, and no request waits on a release. A rate limit (221) still only defers names. The daemon's `messages` stage takes `concurrency`, `recentConversations` and `recentMessages` beside `waveSize`.
- **`zalo_sync`: a `messages` job runs while a `media` or `cloud` job does.** The stage lock is per data class: the socket stages (messages, reactions, history, boards, the catch-up) run one at a time as before, a media download and a cloud walk each in a class of its own, so media never blocks text. A daemon's own cloud walk (cmd 621) no longer waits for a restore either, only for another cloud walk; a CLI Ctrl+C on a restore routed to a daemon cancels that restore alone.

## [3.5.1] — 2026-11-27

#### Fixed

- **A group member who never wrote is no longer refused as `UNKNOWN_TO_ACCOUNT`.** 3.5.0 recorded the members only of a member list asked for (`group members`, `zalo_get_group_members`), so a silent member of one of the account's own groups was refused until someone listed that group. Now every group read records the members it lists (`group members`, `group info`, `group list`, `conv recent`, the MCP server's group index at start, a sync's group pass, `zalo_group` `info`), every group event records the people it names (a member added, joined or removed, who did it), and a group action naming a member (`remove_member`, `transfer_owner`, `add_admin`, `remove_admin`, `block_member`, `leave` with `newOwner`; CLI `group remove-member`, `transfer-owner`, `add-admin`, `remove-admin`, `block-member`, `leave --new-owner`) reads that group's member list on a miss. Members are kept hashed in `known-members.json` in the account folder (up to 50,000, the ones seen longest ago dropped first). A member list Zalo answers short of its own count refuses nothing. `friend sent-requests` now records the people it lists, as `zalo_friend` `sent_requests` did.
- **The id check covers search, conversation actions, group actions and media.** `zalo_search_messages` (`threadId`, `senderId`), `zalo_view_media` (`threadId`), `zalo_conversation` (`threadId`, `threadIds`; not the lists, nor `forget`, which asks Zalo nothing) and `zalo_group` (`groupId`, `groupIds` of `invite_to`, `userIds`, `userId`, `newOwner`) refuse an id the account has never seen, and take `allowUnknown`. Not checked: a join request (`approve`, `reject_member`), a blocked member (`unblock_member`), and the ids of an invitation or a link (`join`, `join_invite`, `invite_info`, `delete_invite`, `link_preview`). CLI: `msg search` (`--thread`, `--from`), `conv pin`, `unpin`, `archive`, `unarchive`, `mute`, `unmute`, `read`, `unread`, `hide`, `unhide`, `block-sharing`, `auto-delete`, `delete`, and every `group` command that takes a group or a person but those above, with `--allow-unknown`.
- **Group members and the staff inbox are named alias first.** `zalo_get_group_members` reported the name the account knows a member by (their contact name) as `zaloName` and never told the contact book; it now names each member as Zalo shows them to the account (the alias, then the contact name, then the Zalo name), with `zaloName` the member's own name, and the lookup teaches the contact book the contact name. A `@[userId]` mention of a member the cache cannot name (`msg send`) uses the same order. The staff inbox's conversation (`thread`) names each sender alias first, with `senderAlias` and `senderZaloName`, as every history path does.
- **Every bank task uses VietQR's live bank list**, not only the QR transfer: `bank add`, `bank update`, `msg send-bank`, `zalo_bank` `add`/`update` and `zalo_send_message`'s `bankCard` resolve the bank as `msg send-qr-transfer` does (the live list, kept a day, else the last list fetched, else the committed copy, plus the engine's aliases), so a bank only VietQR's list has is no longer refused with an error pointing at that very list. Bank names in replies and saved-account lists come from the same list.

## [3.5.0] — 2026-11-27

#### Added

- **An id this account has never seen is refused, not tried: `UNKNOWN_TO_ACCOUNT`.** Zalo gives the same person a different user id on each account, so an agent that reaches several accounts could pass an id read on one to another, where it named someone else or no one. The tools and commands that take a person or a conversation now check the id against the account first, with no request when it is known: its conversations, a message in one or from that sender, its contact book, the owner's aliases, a presence push, its friend list and group list (read again on a miss at most every 5 minutes), and the ids it handed out itself. A refusal names the ids, says they differ per account, and says how to find the person on this account (by phone or username, or by name). MCP: `zalo_send_message` (`threadId`, `cardUserId`, `@[userId]` mentions), `zalo_forward_message`, `zalo_react`, `zalo_get_history`, `zalo_get_messages` and `zalo_wait_for_message` with a `threadId`, `zalo_lookup_user` with `userId`, `zalo_get_group_members`, and `zalo_friend` `status`, `send`, `undo`, `alias`, `remove`, `block`, `unblock`, `last_online`, `biz`, `block_feed`, `qr`, `common_groups` (`accept` and `reject` answer a request Zalo delivered to this account); the reply is an error whose JSON has `code: "UNKNOWN_TO_ACCOUNT"` and `unknownIds`. CLI: `msg send` (and its mentions), `send-image`, `send-file`, `send-card`, `send-bank`, `send-qr-transfer`, `sticker`, `send-voice`, `send-link`, `send-video`, `react`, `forward`, `history`, `typing`, `friend info`, `add`, `remove`, `block`, `unblock`, `last-online`, `alias`, `alias-remove`, `undo-request`, `request-status`, `qr`, `common-groups`, `biz`, `block-feed` and `group members` exit 1 (`--json`: `{error, code, unknownIds}`). A phone or username lookup (`zalo_lookup_user`, `friend find`, `friend find-username`, `find_phones`), a group's member list and the friend request lists record the ids they return (hashed, in `known-ids.json` in the account folder), so a stranger found by phone can be messaged right away. `allowUnknown: true` (CLI `--allow-unknown`) skips the check for the rare id the account knows but has never shown. When the friend or group list cannot be read, nothing is refused.

- **An account added by QR on a fleet host gets the same data layout as one the host placed.** `fleet serve --accounts-dir <dir>` (or **`ZALO_FLEET_ACCOUNTS_DIR`**) names the host's accounts mount: a new account's data folder is `<dir>/<ownId>` (what the login wrote is moved there, by a rename or a copy checked file by file), `~/.zalo-agent-cli/accounts/<ownId>` becomes a link to it, and its env file gets `ZALO_DATA_DIR=<dir>`, so its daemon, the purge, check and backup timers, and the host's own backups all see one folder, and another engine that mounts the folder can run the account. Before, a QR-added account's data stayed inside the controller's config dir, out of the host's per-account backups. Without the setting nothing changes; a missing mount, or data already in both places, moves nothing (`done` says `data: "config-dir (<reason>)"`). `account remove` and `logout --purge` wipe the folder behind the link, not only the link.

#### Changed

- **A bank QR uses VietQR's live bank list.** `msg send-qr-transfer` and `zalo_send_message`'s `qrTransfer` resolve the bank with the list from `https://api.vietqr.io/v2/banks`, fetched with a 3 s timeout and kept for 24 h (in memory and in `~/.zalo-agent-cli/vietqr-banks.json`), so a fresh list costs no request. When the fetch fails or answers something that is not the list (code other than `00`, a BIN that is not six digits), the last list fetched applies, else the copy committed with the release (VietQR's list of 2026-11-26, 76 banks; `node scripts/update-vietqr-banks.mjs` refreshes it). The engine's own aliases still work, so a bank in only one of the sources resolves: wallets such as MoMo, ZaloPay or Viettel Money by their VietQR code or short name, and banks VietQR does not list by their alias. Every bank name and BIN of that committed list is also accepted by `bank add`, `bank update`, `msg send-bank` and `zalo_bank`.
- **A bank qr.sepay.vn does not draw still gets its QR.** The VietQR code is built locally (EMVCo, NAPAS 247) for any bank in the list, and also when SePay answers with a page instead of an image; before, such a bank failed with "Failed to generate QR image", and an HTML answer could be sent as the image.

## [3.4.2] — 2026-11-26

#### Changed

- **A person is named as Zalo shows them to the account: the alias, then the contact name, then the Zalo name.** A friend the owner set no alias for often has a profile `displayName` that differs from their own `zaloName` (the name the account knows them by, typically from the owner's phone contacts), and that is the name Zalo shows. It came after the Zalo name, so outputs used the person's own name instead. Now every output takes it after the alias: CLI lines and `--json`, MCP replies (`zalo_lookup_user`, `zalo_friend list`, `zalo_search_threads`, `zalo_get_group_members`, history and buffered messages), webhook payloads, `listen` lines, mentions and stored 1-1 titles. Friend lists and profile reads keep these names in a contact book that daemons store in `zalo.db` (`user_contact_names`), so a message from that friend (`senderName`), a mention or a member list names them the same way without a request, and a stored 1-1 title follows a name that changed. `senderDisplayNameSource` has a new value, `contact`; `senderZaloName`/`zaloName` keep the person's own name.

#### Fixed

- **`zalo_list_conversations` no longer names a person by their bare id.** When a DM peer's profile could not be read (a deleted account, a lookup that failed) the reply's `name` was the user id itself. It is now the name last stored for them (the conversation's title, then the name their messages carried), else `null`, so a caller can label it; a group the account left still carries `gone`, `leftAt` and `goneReason`.

## [3.4.1] — 2026-11-26

#### Changed

- **A webhook backlog leaves within half a minute of the receiver coming back.** The outbox's retry wait still starts at 1 s and doubles, but now stops at 30 s instead of 5 minutes (+/-20% jitter, never above 30 s). After a long receiver outage (a reboot, a deploy) queued events used to sit through the rest of a wait of up to 5 minutes, and every short blip afterwards (a 502 during a rolling restart) sent the queue back into multi-minute waits; now a receiver that is down sees one small POST per account about every 30 s, and the queue drains on the first try after it answers. Order, at-least-once, dedupe, dead-lettering and leased mode are unchanged.

#### Added

- **`login --session-only`**: after a QR login, stop once the session is saved, with no chat socket and no daemon lock, and leave the rest to the account's daemon. What the person chose (`--no-sync`, `--sync-days`, `--no-cloud-key`) goes to `accounts/<ownId>/after-login.json` (0600, no key in it); the next `listen` or `mcp start` reads the phone's "sync messages" offer on its own socket at its first handshake and, only when the box was ticked, restores through its `messages` stage with the offer's key, so the phone does not ask again (a key too old to spare the tap starts nothing, and the daemon logs the `sync` to run). It also fetches the zCloud key, so zCloud files open at once. Each step is cleared once done, retried at the next start when it failed, never run twice. `--json` prints `login_deferred`. A login without the flag works as before and removes the file.

#### Fixed

- **An account added by QR through `fleet serve` now starts.** The flow's `login` child kept running after `login_success`: it went on to read the phone's "sync messages" offer (and to restore when it was ticked) and to fetch the zCloud key, holding the account's daemon lock and its one web session, while the controller started the account's daemon at once. That daemon exited with "Another listener ... is already running" on every restart, and `fleet status` showed the account `unresponsive`. The child now runs `login --session-only` (the daemon then honors the "sync messages" tick and fetches the zCloud key, see Added), and the flow waits for it to exit (up to 10 s; then SIGTERM, then SIGKILL) before the account is started; a child that cannot be stopped fails the flow (`LOGIN_CHILD_STUCK`) instead of starting the daemon beside it. A failed, declined, cancelled or timed-out flow stops a child still alive as well.
- **A restore no longer loses ~22 s per batch to Zalo's lookup limit.** When Zalo answered a name lookup with code 221 ("too many requests"), every arriving batch retried its lookup after 2, 5 and 15 s (some 25 minutes over a 67-batch restore) and kept the limit hot. A 221 is no longer retried: every lookup of the process rests for 10 minutes, a restore asks no more for the rest of its run, and the names it did not get are queued (`accounts/<ownId>/sync/names-deferred.json`) and filled in at the end of the restore or the next one, once lookups rest no more. The log says it once: `names deferred: Zalo is limiting lookups`.
- **Cancelling a sync stage takes effect at once.** A cancel (`zalo-agent sync` Ctrl+C, the fleet's job cancel) was not honored while the `messages` stage waited on name lookups, and no new sync could start until the daemon restarted. The lookups, their retry pauses, the batch downloads and stores, and the wait for the daemon to reconnect now stop within a second of a cancel; the stage ends `cancelled` and frees the account for the next job.
- **A large restore batch no longer holds the event loop.** A batch's rows were stored in one transaction, tens of thousands of rows at once; they are now stored 500 per transaction, the loop handed back between, with the insert statement compiled once per database instead of per row.
- **A login no longer stays up after it is done.** When the post-login socket (the offer check, the zCloud key) did not open or hand over its key in time, it was left opening, and its late connection kept the `login` process, and the account's web session, alive. It is closed now, and a finished QR login exits within 2 s whatever a dependency still holds.

## [3.4.0] — 2026-11-23

#### Added

- **Agents sharing one account (Companion Router, first part).** An account's MCP server now knows which agent each call comes from: the credential the bearer check accepted (a named API key, an OAuth client or one grant of it, the deploy token; `stdio[:<name>]` with `ZALO_MCP_AGENT` for a local server) is bound to an agent by the new `routing` block (`mcp-config.json`, or the live policy's `routing.agents`, `routing.marks`, `routing.presenceWindow`, no restart). A bound agent's texts and captions start with its mark (`🤖 <name>:` by default; hidden per account with `routing.marks: "hidden"`, overridden per agent with `markDisplay`), every send is recorded as that agent's (sealed in `sent-by.json`; `zalo_get_history` and `zalo_search_messages` return `sentBy` on the account's own messages), each agent's presence is tracked (`listening`, `away`, `onDemand`, `idle`, `disabled`), and each caller is told on connect who it is and who the other agents are. Nothing is routed or refused yet: every caller still sees every message.
- **`zalo_inbox`** (MCP tool 38): `whoami`, `status` (`listening`/`away` with a note) and `agents`.
- **Routing (Companion Router, phases 3-6).** With `routing.enabled` each incoming message gets one handler: the owner's human pause (his own sends from any Zalo app pause the agents in that conversation), triggers (`@agent` from the owner, `#hashtag` from anyone where a route allows it), sticky focus, reply affinity, claims, the routes table (conversation, sender, Zalo labels, kinds, time windows), the default, and fallback when an agent is away (another agent, an auto-reply, or the owner with a notice in My Documents). Messages carry `route`; `zalo_get_messages` and `zalo_wait_for_message` give each agent its own (`view`); sends into a conversation the owner is answering or another agent holds are refused (`HUMAN_ACTIVE`, `CLAIMED`); staff targets answer in a console or on their own Zalo (relayed back with their mark); `@agents` from the owner is answered in My Documents; per-agent privacy (`routing.isolation`) limits reads and sends to routed conversations. `zalo_inbox` gains `claim`, `release`, `handoff`, `claims` and `route_test`; `POST /access/<ownId>/route-test` serves a console's test box. Claims, the owner's human pause and sticky focus are kept sealed in `routing-state.json` in the account folder across restarts (expired entries dropped on load); a route can match group messages that mention the account (`mentionsAccount`).
- **One connector per agent.** `/mcp/a/<slug>` serves the same MCP server under an agent's own address; OAuth for that resource shows the agent on the approve page and gives tokens whose audience is that address (refused on any other agent's address). An agent bound by `connector:<slug>` takes every such grant.
- **Routing events kept, and an agent picked when connecting.** Routing events are kept sealed in `routing-events.json` in the account folder for `routing.logDays` days (a new policy key, default 7), across restarts. The OAuth approve page for a connection on `/mcp` lets the owner bind it to one of the account's agents or name a new one; the grant keeps it (`agent` in the grants list) and its tokens act as that agent.
- **The router in a console.** `POST /access/<ownId>/routing` gives a console the running daemon's routing events (ids only), its claims and the owner's pauses (release, reassign, start or end a pause), and a staff inbox: a staff member who answers in a console lists, reads, claims and answers only the conversations routed to him, sent from the account with his mark. The fleet controller publishes new routing events on its event stream as `routing`.
- **Files work for remote MCP callers.** A caller on another machine (a cloud AI session, an app on another computer) can no longer reach the server's disk, so every MCP file input now also takes the file itself: `{data, name, mimeType?}` (base64, up to `uploads.inlineMaxBytes`, 10 MB a call), `{url, name?}` (downloaded by the server: http(s), public addresses only on every resolved address and redirect, up to the account's Zalo file limit within `uploads.urlTimeout` 60 s, no web pages) or `{fileId}`. This covers `zalo_send_message` `files` and `video.source`/`thumbnail`, `zalo_profile` and `zalo_group` `avatar` and `zalo_catalog` `upload_photo` (new `file` input beside `filePath`), and `zalo_official` (new `fileArgs`, e.g. `oa upload image`'s `file-path`).
- **`zalo_file`** (MCP tool 39) and the **`file`** commands (`put`, `list`, `info`, `delete`): the account's upload store (`accounts/<ownId>/uploads/`, files under an unguessable `fileId`). Each file may be as large as the account's Zalo file limit, read from the session's own settings (the share-file limit bounded by the zCloud upload limit: 1 GB on current settings, free and paid plans alike through the chat upload; zBusiness sets none), and a deployment's `uploads.maxBytes` / `urlMaxBytes` can only lower it; uploads and downloads are checked while they stream to disk. The store holds two such files (`uploads.quota`). **A file a send used is removed as soon as the message is recorded** (the listener stored it and the media store has its file; `uploads.recordWait`, 10 min, at the latest), a failed send keeps it for a retry, an unused one goes after `uploads.ttl` (24 h); `info` says `consumed` with the msgId. `zalo_file` `upload_begin` returns a one-time `uploadUrl` (`<publicUrl>/zalo/files/u/<token>`, `uploads.uploadLinkTtl` 15 min) to `PUT` the raw file to without a token; `POST /zalo/files` takes a raw body with the server's own bearer. Usage reports (`db usage`, the admin API, `zalo_profile` `usage`) carry an `uploads` block with a `level` (`ok`, `warn` at `uploads.warnAt`, `full`), and the account's storage total counts the store.
- **CLI parity:** `msg send-image` and `send-file` take `--url` and `--file-id` (repeatable) beside paths; `profile avatar`, `group avatar` and `catalog upload-photo` take `--url` or `--file-id` instead of a path; `msg send-video --fetch` downloads a video URL and sends it as a file.
- **`mcp-config.json` `uploads` block** (the caps also as runtime policy keys `uploads.*`); `uploads.localPaths`, `uploads.localPathRoots` and `uploads.allowPrivateUrls` are file-only.
- **`mcp agents`**: the account's agents, their marks and presence, and its credentials with the agent each is bound to; the admin API serves the same at `GET /access/<ownId>/agents`.
- **Leased mode for engine pools** (`ZALO_FLEET_LEASE_FILE`, `ZALO_FLEET_LEASE_STATE_FILE`). Several engines can now share one set of account folders without ever running an account twice: an account runs only on the engine that holds its lease. `fleet serve` starts the accounts whose lease is in the file and stops each one 5 seconds before its deadline at the latest; every daemon takes its token from the file, raises the account's fence (`lease-fence.json`), refuses to start below it, and exits with the new code **5** the moment its lease is gone, its token changes, its deadline passes or a newer holder raised the fence. Tool calls, daemon-channel requests, stored messages and webhook deliveries are refused once the lease has ended. A saved login, a start, a restart or a job is refused (`LEASE_NOT_HELD`) without a lease. The systemd unit keeps exit 5 down (`RestartPreventExitStatus=3 4 5`). Without the variable nothing changes.

#### Changed

- **A path from a remote MCP caller is refused** (`uploads.localPaths: "loopback"`, the default): over HTTP from another machine, a path in a file input is no longer read from the server's own disk; the error names the three forms to send instead. A stdio client and an HTTP client on the server's machine are unchanged; a deployment that shares a folder between containers lists it in `uploads.localPathRoots`, and `"any"` restores the old behavior.
- **The MCP endpoint's JSON body is read after the bearer check**, with a limit that follows `uploads.inlineMaxBytes` (about 14.4 MB by default, 100 KB before); a body over it is a JSON-RPC error with HTTP 413.
- **SQLite on a network filesystem uses a rollback journal** (`ZALO_SQLITE_JOURNAL`, default `auto`). WAL maps its `-shm` file into memory, and a process with a mapped page of an NFS file that switched servers dies with SIGBUS. On NFS, SMB/CIFS, 9p, FUSE and the other shared filesystems the databases now use `journal_mode=TRUNCATE` (memory mapping off); on a local disk they stay in WAL. An existing database switches when it is opened (`wal` or `truncate` decides by hand).
- **A live message is stored in one transaction**: its conversation, the message (with the placeholder row it replaces) and the sighting commit once instead of three to five times. On a rollback journal every commit is a synced write (on a network filesystem a round trip to the storage), so a busy account's intake costs a third or less; and the placeholder's removal and the message's insert can no longer be split by a crash.

## [3.3.3] — 2026-11-22

#### Fixed

- **QR login for accounts on the older trusted-device scheme.** When the first scan is answered with a request for a second scan that is not the linking QR (`status 4` without `new_qr_supported`), the login now shows that second QR (layer 2, drawn from the answer's token), waits for its scan on the new code, and confirms on it. Before, it announced the scan and waited for a confirm the phone never sent, because the phone was still waiting for the second QR. The scan is announced only once the last QR is scanned.
- **A slow confirm is no longer cut off by the QR's expiry.** The QR's 100-second expiry stops once its scan is in; each second QR gets its own full lifetime. A login waiting for the tap on the phone ends when the phone or Zalo answers, or when it is cancelled. A second QR no longer counts against the number of codes a login without a terminal may show.

## [3.3.2] — 2026-11-19

#### Added

- **Account jobs show each stage as it runs.** A console's sync job used to say only "running" until its command ended, so a sync still downloading attachments after its messages, reactions and zCloud stages looked stuck. The fleet controller's job now carries `stages` (each planned stage: queued, running, then its result with its counts) and `phone` (`waiting` while the prompt shows on the phone, `confirmed`, or `not-needed` when the run's message history is complete and the run will not ask the phone), updated live from the job's command and published as `job` events. The command's own result has the last word when it ends; stages a cancelled run did not reach show as not run. A cancel that arrives after the job ended answers 409 `JOB_ENDED` with the job as it ended.

#### Fixed

- **`mcp start` and `listen` could refuse to start forever after a container restart or a reboot**, saying another listener was already running: the account's `daemon.lock` named a PID that, after the restart, belonged to a different process (even another `zalo-agent` one). On Linux the lock now also records the process's start time and the boot it ran in, and counts as held only while that same process is alive; a lock written by an earlier version counts as stale when its PID's process started after the lock was written. The same check applies to `daemon-channel.json` and to `mcp start --stop` / `listen --stop`, which no longer signal an unrelated process that reused the PID. On Windows and macOS the PID decides, as before.

#### Changed

- **`zalo-mcp@` systemd units never give up restarting.** A start that failed for a passing reason (no network yet at boot, Zalo unreachable) used to stop the unit for good after five tries. The unit template written by the fleet controller and the sample units now have no start limit, and the pause between restarts grows from 15 seconds to 5 minutes (systemd 254 or later; older systemd keeps 15 seconds). Exit codes 3 and 4 still stop the unit.

## [3.3.1] — 2026-11-18

#### Added

- **Talk to an assistant in your own My Documents.** `mcp start` keeps every message the account sends itself away from the agents, so an owner who wrote to an AI assistant in their own My Documents was never heard. A new per-account setting, `ownMyDocuments` (`mcp-config.json`, `ZALO_MCP_OWN_MY_DOCUMENTS[_<ownId>]`, and the live runtime policy, so it changes without a restart), passes the account's own messages in its own My Documents to `zalo_get_messages`, `zalo_wait_for_message`, the notifier and the webhook, each marked `isSelf: true`. Every other message the account sends itself still stays out, the agent's own `zalo_send_message` replies there are not handed back to it, and hidden-chat rules apply as before. Off by default.

#### Fixed

- **A photo could be refused inline as "its type (image/jpg) cannot go inline".** Received media is now typed by its own bytes, not by what Zalo's file server called it: `zalo_view_media` and `msg media --deliver inline` send such a photo inline as `image/jpeg`. A download records the type its bytes are in the cached file's header; a file cached by an earlier version is typed from its first bytes once, when it is opened. The bytes also name a file on disk: a voice message that is AAC is saved as `.aac`, not `.mp3`.
- **Every reason a picture or voice message does not go inline has its own note**: an unknown size, a type its bytes do not tell, a type a client cannot render (named: JPEG XL, HEIC/HEIF, AVIF, AMR), and a size over `media.inlineMaxBytes`.

#### Changed

- **A JPEG XL photo goes inline as the JPEG copy Zalo serves of it** (fetched when asked for, not kept; the cached `.jxl` file is unchanged), and as a link with both reasons when Zalo has no copy. HEIC/HEIF and AVIF pictures, which Zalo serves only as files, go as a link. Inline sound is MP3, WAV, AAC, MP4, Ogg, WebM or FLAC; AMR goes as a link.
- `zalo_view_media` replies add `videoCodec` and `audioCodec` (such as `hevc`, `h264`, `aac`) and `animated` when the file's bytes tell them, so a caller can see an HEVC video before it fetches the link.

## [3.3.0] — 2026-11-17

#### Added

- **Per-account OAuth settings, applied live.** The access API gains `GET|PUT /zalo/admin/access/<ownId>/oauth/settings` (`{mode}`: `off`, `automatic` or `specific`) and `POST .../oauth/clients` (`{name, clientId?, redirectUris}`, the client secret shown once, kept only as a hash). A running daemon follows the saved mode at its next request, with no restart: `off` answers 404 on every OAuth route and refuses the grants already given (they are kept), `automatic` turns dynamic client registration on, `specific` admits only the configured clients and the ones made through the access API. Every connection is still approved with the approver password, so turning OAuth on needs one (`409 APPROVER_REQUIRED`) and a `publicUrl` (`409 PUBLIC_URL_REQUIRED`). With no saved mode the configuration decides as before. `GET .../oauth/clients` marks each client's `source` (`config`, `dynamic`, `account`).

## [3.2.2] — 2026-11-17

#### Fixed

- **`GET /zalo/admin/host` answered 404** on a running fleet controller: the admin API passed only `/accounts`, `/events` and `/routes` on to the controller. It now reaches it.

## [3.2.1] — 2026-11-17

#### Added

- **Host health on the fleet controller: `GET /zalo/admin/host`** answers the machine's CPU use and load, its memory, and for the controller and each account's daemon its CPU (percent of one core since the previous call) and resident memory, so a console can show live figures by calling it every few seconds.

## [3.2.0] — 2026-11-16

#### Added

- **Account jobs on the fleet controller**: `POST /zalo/admin/accounts/<ownId>/jobs {kind}` runs a `sync` (every stage; the message restore asks the owner's phone), a `sync-quick` (`sync --no-messages`, no phone prompt), a `sync-media` or a `purge` (`db purge`; `dryRun` counts only) for one account, as this CLI run as a child, so a running daemon serves it as it does for a person. One job per account, at most `ZALO_FLEET_JOBS` (2) on the host; `GET .../jobs` and `.../jobs/<jobId>` report the state, the command's `--json` result and, on failure, the end of its error output; `POST .../jobs/<jobId>/cancel` interrupts it. Each start and end is a `job` event on `/zalo/admin/events` and the admin webhook.

## [3.1.1] — 2026-11-16

#### Added

- **Each account's own Zalo name and phone on the fleet controller's `GET /zalo/admin/accounts`** (`name`, `phone`; `null` when not known yet), so a console can tell its accounts apart. `listen` and `mcp start` read the account's own profile once when they start and again after a profile change from another device, and keep the name and the phone in the account registry; `whoami` keeps the phone too. A profile reply without a phone keeps the number already stored.

#### Fixed

- **The access API lists the OAuth client an account's own environment configures.** `/zalo/admin/access/<ownId>` and `.../oauth/clients` used to show only clients from `mcp-config.json`, so a client set with `ZALO_MCP_OAUTH_CLIENT_ID` in the fleet's `<env-dir>/<ownId>.env` was missing while its grants were listed. The daemon and the access API now resolve the primary client the same way.

## [3.1.0] — 2026-11-16

Limits, text-only storage and admin surfaces for a console that manages tenants, users and accounts on one host.

#### Added

- **Limits in the runtime policy.** `limits.accountsPerUser` (tenant default or per user) and `limits.usersPerTenant` refuse a write that adds one too many (`409 ACCOUNTS_PER_USER_LIMIT` / `USERS_PER_TENANT_LIMIT`); a lowered limit removes nothing. `quota.user.limit` is a user's share, summed over the accounts it owns on the host, purged like a tenant's (`storage_quota` events with `scope: "user"`). `presence.alwaysOn.onCap: "refuse"` refuses a write over an always-on cap (`409 ALWAYS_ON_CAP`) instead of demoting the oldest account (`demote`, the default, is unchanged).
- **Text-only storage: `media.store`** (`all`, `none` or a list of kinds). The media downloader skips every other kind for the listener, `sync-media`, a restore and `zalo_view_media` (`MEDIA_NOT_STORED`); messages are stored as always.
- **`retention.mediaTempCap`**: a size cap on the decrypted tempfile copies; the oldest go first.
- **QR add refused before the login starts** for an unknown user (`404 USER_NOT_FOUND`), a user at `limits.accountsPerUser` or an always-on add over a refusing cap (`409`); `accountId` names an account the user already owns (a login again).
- **Users and tenants on the admin API:** `GET /zalo/admin/policy/users`, `GET /zalo/admin/policy/tenants`, and `DELETE` of each, refused while it has members (`409 USER_HAS_ACCOUNTS` / `TENANT_HAS_MEMBERS`).
- **Fleet controller:** `GET /zalo/admin/usage` (every account's storage, summed per user and tenant, and the disk; it used to answer 501) and `GET /zalo/admin/routes` (account id -> loopback port and path, discovery rewrites, blocked paths, and the Caddyfile with `--domain`) for a host agent that keeps the reverse proxy.
- **Access and secrets per account** under `/zalo/admin/access/<ownId>` (admin credential, on the controller and the account's server): OAuth clients and grants (list, revoke one grant by id, revoke all, remove a registered client), named API keys (hashed at rest, shown once, label, optional expiry, revoke; the `ZALO_MCP_AUTH_TOKEN` token keeps working), the webhook URL, signing secret rotation (shown once, signs the next delivery without a restart) and a signed test, the approver password (set, clear) and the zCloud key (status, delete). Every change is an audit line with ids and action codes only.
- **A stable `code` on every admin API refusal**, beside the English `error`.

#### Changed

- A running daemon re-reads its OAuth state when another process changed it, so a grant revoked through the admin API stops working at the next request.
- The fleet controller's and the QR flow's error answers carry a `code`.
- **The npm package now ships a single precompiled runtime** (`dist/`) instead of the source tree. Installing, the `zalo-agent` command and every flag are unchanged, and the download is smaller; a `node_modules` install still pulls the same runtime dependencies.

## [3.0.3] — 2026-11-16

Sync asks your phone only when something is missing, as Zalo does, and media downloads get through queues of old links.

#### Changed

- **`sync` asks the phone only when something is missing**, as Zalo does. Once a restore has completed, a new `sync` answers "already synced" with no phone prompt unless the listener recorded a gap (it was down or dropped messages), a restore is unfinished or a wider window is asked for; the age of the last restore no longer matters (it used to ask again after an hour). `--force` still asks.

#### Fixed

- **Old media links no longer stop a download run.** A file past Zalo's keeping window that zCloud does not hold, whose server answers HTTP 5xx or not at all, is counted as gone and remembered like a 404 (`--retry-dead` asks again) instead of being taken for rate limiting, which used to end the run after a few in a row and left the rest of the queue behind it.
- **`sync-media` uses the stored zCloud key without `--from-zcloud`.** In 3.0.2 a run without the flag fetched nothing from zCloud; `--from-zcloud` did.

## [3.0.2] — 2026-11-15

Files kept in zCloud now download: the account's zCloud key comes from the phone at login. Also local video sends, room checks before downloads, and photos kept in Zalo's own format.

#### Added

- **zCloud files download.** Files the account keeps in zCloud now download and open: the account's zCloud key is fetched from the phone and stored sealed under the account's data key, and `cloud get`, the media downloads of `sync` and `sync-media`, and the `zalo_view_media` MCP tool use it on their own. Both of zCloud's file formats open.
- **The key comes with the login.** After a QR login, an account that keeps files in zCloud gets its key with no phone prompt (`--no-cloud-key` skips it). `cloud key setup --confirm` fetches it for an account already logged in.
- **`cloud key` commands**: `status` (whether a key is stored; never prints it), `devices` (the account's end-to-end-encryption devices), `setup` (fetch the key now) and `forget`. Getting the key adds this engine as one of the account's end-to-end-encryption devices, in the web slot.
- **Room checks.** Media downloads stop before the disk runs low or the account passes its quota, and leave the rest pending; the restore after a QR login is skipped, with the command to run later, when there is no room. The free space kept is `quota.minFree` in `storage.json` (default `2GB`, `0` for none) or `ZALO_STORAGE_MIN_FREE`.

#### Changed

- **A refused user id says how to find the right one.** A user is known by a different id from each account, so sending to another account's own id fails with only "invalid parameter"; the error now says to look the user up with `friend list`, `friend find` or `conv list` (CLI and `zalo_send_message`).
- **No file is written off by its age.** Media downloads ask for every file, whatever its age: an old file kept in zCloud comes from zCloud when the account's zCloud key is stored, any other from Zalo's servers, and zCloud is tried again when Zalo's servers fail. A file counts as gone only once Zalo's servers say it no longer exists, and files an earlier version set aside by age alone are looked at again. The stored key is used by every download (`sync`, `sync-media`, the automatic downloads of `listen` and `mcp start`, `zalo_view_media`); `sync-media --from-zcloud` now only insists on zCloud (it checks the plan, and takes a key at run time with `--key-stdin` or `--key-prompt`), and `--all-ages` is kept for scripts but no longer needed.
- **Photos keep Zalo's format.** A photo Zalo keeps as JPEG XL is downloaded and saved as `.jxl`, no longer swapped for a JPEG copy; every picture is named by its own bytes. Over MCP a JPEG XL photo is sent as a link, since MCP clients take only JPEG, PNG, GIF and WebP inline.

#### Fixed

- **`msg send-video` with a local file.** The send no longer fails with Zalo's "invalid parameter": the video and a local thumbnail now go up through Zalo's own video upload, their addresses are renewed for the conversation, and the message is sent with them (the same applies to a local `video` in `zalo_send_message`). A video given without `--duration` is sent as 1 ms long instead of 0.

#### Dependencies

- Added `@noble/curves` 2.4.0 (MIT) for the end-to-end-encryption device. Its Signal protocol code is the engine's own; no GPL-licensed library is used.

## [3.0.1] — 2026-11-15

A security release for the MCP server's OAuth, the official-API logins and moving an account between machines, and the saved login renewed from the running server.

#### Breaking changes

- **OAuth is no longer on with `--auth` alone.** A server with only a bearer token (`--auth` / `ZALO_MCP_AUTH_TOKEN`) now answers 404 on every OAuth route, the discovery documents included. OAuth is on when a client is configured (`ZALO_MCP_OAUTH_CLIENT_SECRET`, `ZALO_MCP_OAUTH_REDIRECT_URIS`, `oauth.clients[]`) or dynamic registration is turned on, and the client secret no longer defaults to the bearer token.
- **Every OAuth connection is approved by the account owner.** `/authorize` opens a one-time page that asks for the approver password (`zalo-agent mcp approver set`), or the hidden-chat PIN with `approval.secret: "pin"`. Set one before connecting an app: without it, `/authorize` refuses.
- **Each client needs its callback URLs.** Codes go only to a redirect URI registered for that client: `ZALO_MCP_OAUTH_REDIRECT_URIS` / `oauth.redirectUris`, or `redirectUris` in an `oauth.clients[]` entry (for Claude.ai: `https://claude.ai/api/mcp/auth_callback`).
- **Dynamic client registration is off by default** (`ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION=true` turns it on).
- **A client secret is no longer a bearer token** for `/mcp`; `oauth.secretsAsBearer: true` keeps the old behavior.
- **Connectors must authorize again after the upgrade**: tokens issued by 3.0.0 are not accepted.
- **Shorter token lifetimes**: access tokens last 1 hour and refresh tokens 30 days from their last use (they used to last 30 and 365 days); both are configurable (`oauth.accessTokenTtl`, `oauth.refreshTokenTtl`).
- **PKCE with `S256` is required** for every authorization; `plain` is refused.

#### Fixed

- Photos sent through the CLI or MCP (`msg send-image`, `send-file` with a photo, `zalo_send_message` with `filePath`/`files`, a video's thumbnail, avatars, catalog and quick-message photos) no longer carry the camera's location and other metadata. EXIF (GPS position, device make and model, times, the embedded thumbnail), XMP, comments and text chunks are removed from JPEG, PNG and WebP before upload; the color profile and the image data are kept unchanged, and a JPEG's orientation is kept so the photo still shows upright. GIF, HEIC and other formats are sent as they are.
- `/register` no longer returns the server's secret. Registered clients are public, or get a secret of their own that is stored only as a hash; registration needs `redirect_uris`, is rate limited and capped, and survives a restart.
- Redirect URIs must be `https`, or `http` on `127.0.0.1`, `[::1]` or `localhost` (any port); `javascript:` and other schemes are refused.
- Refresh tokens rotate on every use, and a reused one revokes the connection; `/revoke` works; a removed client's tokens stop working.
- Tokens are bound to the account, the issuer and `<publicUrl>/mcp`, and are checked on each request: a token of one account is refused by another.
- The OAuth issuer is no longer taken from an `X-Forwarded-Host` header sent by a client that is not a trusted proxy, and a server with OAuth on and a bind address off loopback refuses to start without `publicUrl`.
- An issuer with a base path (`https://host/a/<ownId>`) serves its path-inserted discovery documents, and the multi-account Caddyfile routes them.
- OAuth errors are JSON, failed client authentication carries a `Basic` challenge, `/mcp`'s 401 follows RFC 6750, the authorization response carries `iss`, the OAuth endpoints are rate limited, and the OpenID discovery document the server could not honor is gone.
- `oa login` and `social login` no longer end on a stray request to their callback (wrong `state`, no code): it gets 400 and the login keeps waiting. `social login` requires `state`. Both wait 5 minutes by default (`--timeout`), and a token request gives up after 30 seconds.
- `oa login`, `oa init`, `social setup` and `social login` take the app secret from `ZALO_OA_APP_SECRET` / `ZALO_SOCIAL_APP_SECRET` or a prompt that does not echo, so it stays out of the process list. The OA data folder is created readable by its owner only, and DPoP proofs carry a random `jti`.
- A keyring protected with `account security provider passphrase --passphrase-file <file>` and moved to another machine now opens with the systemd credential there when the recorded file does not exist.
- `sync-media` and the media step of `sync` no longer seem to hang. A link that is gone is no longer sent for renewal (that call never succeeded and could wait forever), so a run moves through dead links in seconds; every download stops at its `--timeout` however it stalls, and the run carries on; a progress line follows every 50 files finished, failed ones included, with saved, failed and size; Ctrl+C stops at once and a re-run picks up the rest. The summary names how gone links were seen (`HTTP 404/410`, a lapsed-signature body) and counts downloads that never answered. A link that answered 404/410 is remembered (sealed, as a hash, in the account's media folder) and skipped without a request on later runs as *known dead*; a new link from a later sync is tried as usual, and `sync-media --retry-dead` asks again for all of them.
- The `za` wrapper (`fleet generate`, `docs/config-samples/systemd/za`) now passes Ctrl+C and a stop (SIGINT/SIGTERM) on to the command it runs: the one-off service gets its own name and the signal is sent to it, where before it never reached the command and a stopped `za` left it running. The command's exit code is still `za`'s. Reinstall `/usr/local/bin/za` from the new sample to get it.

#### Added

- **The saved login renews itself from the running server, with one scan.** A QR login lasts about 90 days and Zalo never renews it. An `mcp start --http` server with a public address (`publicUrl` / `ZALO_MCP_PUBLIC_URL`) now opens a one-time renewal link 7 days before the end, `<publicUrl>/zalo/qr/<token>`, and sends it in `session_expiring` as `renewUrl` and `renewExpiresAt`; when a link runs out (24 hours) a new one is sent, until the login is renewed. Opening the link shows a fresh QR code and the account it renews; the account's phone scans and confirms, and the server saves the new login (keeping the device id, so the offline queue survives) and switches to it **without a restart**, also out of `signed_out`. A new `session_renewed` event (`expiresAt`, `daysLeft`, `deviceKept`) follows, on the log, the webhook and the MCP buffer. A scan by another account is refused and changes nothing; a link works once, dies on a restart, and is never written to a log.
- `zalo-agent session renew [--account <id>] [--fresh]`: open a renewal link on the account's running server by hand and print it.
- Settings: `session.renew` `{enabled, daysBefore, linkTtl}` in `mcp-config.json` (and per account), `ZALO_SESSION_RENEW[_<ownId>]=off`, `ZALO_SESSION_RENEW_DAYS[_<ownId>]`, and `session.renew.*` in the runtime policy. Without a public address the event carries `renewHint` instead of a link.
- `fleet status` shows `renewing` in LOGIN ENDS while a renewal link is open, and `--check` points at the link.
- The approval, PIN and status pages share the QR login page's design and its English | Tiếng Việt switch. The OAuth approve page says which app asks, for which account, what it will be able to do, and the host it returns to; `?lang=vi` opens any page in Vietnamese, and a choice made on one page is kept for the others. Their style and script carry a per-response nonce: the pages no longer allow inline styles.
- **`sync-media` and the media step of `sync` no longer ask Zalo's servers for files they no longer keep.** A file is kept about 14 days after its message (7 days for a file over 100 MB); past that, a file gets no request and is sorted locally: *kept in zCloud* when the local zCloud index lists it, else *gone*, recorded so later runs skip it for free. My Cloud is exempt. A run over months of restored history now takes seconds instead of hours of 404s. `--all-ages` asks anyway; the summary and progress lines count `old in zCloud` and `old gone`.
- `sync-media --from-zcloud`: fetch the files kept in zCloud from there (those past the window first, and a fresh file whose link failed), decrypted with the account's cloud key, which is read at run time (`--key-stdin` or `--key-prompt`) and held for that run only — never written, logged or put in `--json` output. Only on a zCloud plan. Files land in the usual `media/<threadId>/` folder. `zalo_view_media` never takes the key: for such a file it names the command to run.

#### Known limits

- The zCloud source of `sync-media --from-zcloud` is tested offline only: a live test needs the account's cloud key, which only the owner's phone holds. Getting the key from the phone, as Zalo does, needs this tool to be an end-to-end-encryption device of the account, which it is not; the key has to be given by hand.


## [3.0.0] — 2026-11-15

### What's changed since v2.5.9

**3.0 replaces zca-js with our own Zalo engine.** Logins, every request, uploads and the live socket now run on code built from Zalo's current protocol (API version 695) and kept in step with it, so the CLI keeps working with the latest Zalo version without waiting for a third-party library to catch up. With it, the CLI behaves toward the Zalo service the way Zalo itself does: it logs in, keeps its socket by Zalo's rules, signs out and restores history by the same steps, and it reports what it did and what it could not do.

More headline changes:

- **Everything saved is encrypted at rest.** The saved login and the other secret files are sealed, the message database and the webhook outbox are SQLCipher databases, downloaded media is encrypted, and every cached message carries a tamper-evident row MAC. A new `db` command group (`query`, `backup`, `export`, `verify`, `usage`, `purge`) replaces opening `zalo.db` with `sqlite3`.
- **On-demand presence.** `mcp start --http` and `listen --daemon` hold Zalo's socket only while something needs it and catch up from Zalo's offline queue when they wake; `presence.mode: "always-on"` keeps it open for real-time webhooks.
- **Confirmation before destructive actions.** A destructive CLI command acts only with `--yes`; without it, it sends nothing and exits 2, and `--dry-run` shows what it would do. The matching MCP actions take `confirm` and `dryRun`, and each deployment chooses who confirms with `confirmMode` (`agent`, `human` or `off`), through approval links when a person must approve.
- **The whole CLI over MCP.** 37 tools, ten of them new: every CLI command has an MCP action, the official `oa`, `zbs` and `social` commands included through `zalo_official`, apart from a short CLI-only list (logging in, the account registry, the daemon and fleet commands, `cloud get`).
- **Running it for others.** A runtime policy changed while the server runs, an admin API with its own credential, storage quotas and retention, a data export for a CRM, the fleet controller (`fleet serve`) with QR add, and a complete config set per deployment in `docs/config-samples/use-cases/`.

The MCP tools also speak one vocabulary now, and every id a program reads is a string; those are the breaking changes for programs (see the usage notices).

#### Breaking changes at a glance

Each one is described in its section below.

- **The saved files, `zalo.db`, the webhook outbox and downloaded media are encrypted the first time 3.0 touches them, and there is no way back.** A 2.x CLI cannot read them afterwards. A Linux server without a desktop keyring needs a key provider set before the first 3.0 command. Programs that opened `zalo.db` directly must move to `db query`, the `--json` output or the MCP tools.
- **`mcp start --http` and `listen --daemon` run on-demand by default.** Events that arrive while the socket is parked reach webhooks and waits on the next connect, flagged `catchUp: true`. Set `presence.mode: "always-on"` for real time. `--no-self-heal` is refused with on-demand.
- **A kicked on-demand daemon no longer exits: it yields** and refuses every request with `YIELDED` until `zalo-agent presence resume --yes` (or the admin, fleet or MCP equivalent). Always-on keeps exit 3.
- **A login Zalo keeps refusing no longer exits with code 4: the daemon stays up `signed_out`** and refuses requests with `SIGNED_OUT` until the account is added again by QR. `ZALO_EXIT_ON_SIGNED_OUT=1` keeps the old exit 4.
- **Leaving a group (or being removed, blocked or the group disbanded) deletes its local history** by default. `groups.onLeave: "keep"` keeps it.
- **Destructive commands need `--yes`**, `account export`, `db export --plaintext`, `db purge`, `fleet purge`, `cloud apply` and `presence resume` included; without it they exit 2 and send or write nothing.
- **A failing command exits 1** (most exited 0), and `--json` always prints one JSON object or array.
- **MCP clients and webhook receivers:** one name per id (`msgId`, `userId`, `senderId`), `threadType` is `"dm"` or `"group"`, every id is a string, `zalo_view_media` delivers the media instead of a path, `localPath` is gone, and `senderName` is now alias first (the name a message carried is `senderZaloName`).
- **Hidden chats are left out everywhere** (lists, searches, history, `listen`, webhooks, MCP, `db query`, `db export`) unless unlocked with the PIN.
- **`ZALO_QR_FLOW=legacy` is removed.** Every proxy sample and the generated Caddyfile answer 404 for `/zalo/admin/*`.
- **Official Account: `oa msg` sends consultation messages only.** `-m transaction|promotion` (stopped by Zalo on the OA API on 01/03/2026) moves to the new `zbs` group; `oa store`, `oa menu`, `oa msg list` and `oa msg status` are removed (`zbs status` replaces the last); several `oa` options are renamed to the docs' names; destructive and paying `oa` commands need `--yes`.
- **A wait returns every message already waiting, not one.** `GET /events/wait`, `zalo_wait_for_message` and `mcp wait` used to default to one message per call; a client that reads only `message` and continues from `cursor` now skips the rest of the batch. Read `messages`, or pass `limit` 1.

#### Upgrading from 2.5.9

1. **Stop every 2.x process that uses the home** (`~/.zalo-agent-cli`, or the `--config-dir` you use): a `zalo-mcp` deployment, `listen` / `mcp start` daemons, scheduled `sync-media`, bots that read `zalo.db`.
2. **Back up the whole plaintext home before you run any 3.0 command.** The first 3.0 command seals the saved files and encrypts each account's `zalo.db`, the webhook outbox and, in the background, the downloaded media. Sealing is one-way: 2.5.9 cannot read the result, and that backup is the only way back.
3. **On a Linux server without a desktop keyring, choose a key provider first** (`storage.json` or `ZALO_STORAGE_PROVIDER`: `passphrase`, `systemd-creds`, `kms` or `env`; docs/security.md). Keep each account's `keyring.json` in the same backup as its credentials from now on.
4. **Never run two copies of one login at once**: not 2.x beside 3.0, not two machines with the same copied home, not the old server beside a new one while you move. Zalo allows one web session per login; the second takes the socket and the first is kicked or yields. Move an account with the steps in docs/deployment.md §4.9 (`docs/config-samples/use-cases/c-vps-few-accounts/MIGRATE.md` for a Windows home moving to a VPS).
5. **Zalo keeps one web login per account.** A QR login into Zalo in a browser elsewhere signs the server out (it then stays up `signed_out`). Use the phone or the Zalo desktop app beside the server, never a browser. Each QR login adds an entry to the phone's device list and logs the older ones out; the offline queue survives a re-login because the device id is kept.
6. **Decide on presence and group exits.** A webhook that must fire in real time needs `presence.mode: "always-on"`; a deployment that must keep the history of groups the account leaves needs `groups.onLeave: "keep"`.
7. **Scripts:** add `--yes` to destructive commands and test the exit code (1 on failure). **MCP clients and webhook receivers:** read the usage notices at the end of this section.

#### Our own protocol engine

- feat!: **zca-js is removed; the engine is our own implementation of Zalo's protocol.** Logins, every request, uploads and the live socket now run on code written to Zalo's wire format: its hosts, parameters, key order and timeouts. No third-party Zalo client is installed, patched or bundled any more, so installing the package runs no patch step. The protocol code lives in `src/zalo/`, a library with its own entry point and README that never imports the rest of the app. The engine change alone changes no command or flag; the changes you can see are listed below — [`c913adf`](https://github.com/ardennguyen/zalo-agent-cli/commit/c913adf), [`8fde64a`](https://github.com/ardennguyen/zalo-agent-cli/commit/8fde64a), [`30b7123`](https://github.com/ardennguyen/zalo-agent-cli/commit/30b7123)
- **Breaking:** `ZALO_QR_FLOW=legacy` is removed. It is refused before any request with a message that says so; leave `ZALO_QR_FLOW` unset or set it to `official` — [`7d7ed0b`](https://github.com/ardennguyen/zalo-agent-cli/commit/7d7ed0b)
- fix: **ids keep every digit.** Thread, message, reminder, poll and user ids past 2^53 are no longer rounded anywhere, and small ids arrive as strings too (a `reminderId` of 9 is `"9"`, and a reaction reply's `msgId`s are strings). Unread marks set on another device now name the exact conversation — [`8fde64a`](https://github.com/ardennguyen/zalo-agent-cli/commit/8fde64a), [`faf77d3`](https://github.com/ardennguyen/zalo-agent-cli/commit/faf77d3), [`0d38a35`](https://github.com/ardennguyen/zalo-agent-cli/commit/0d38a35)
- fix: **`listen` and `mcp start` report more of what Zalo sends**: messages carried inside group, page and catch-up lists, reactions carried inside other events or listed after a malformed one, and upload confirmations for photos and videos. A message Zalo pushes again is reported once, not twice. A recalled DM is reported with `threadType` `"dm"` (it said `"group"`). An end-to-end encrypted message this client cannot read is reported with `undecryptable: true` and empty content, and one log line says so the first time — [`8fde64a`](https://github.com/ardennguyen/zalo-agent-cli/commit/8fde64a), [`59dff1c`](https://github.com/ardennguyen/zalo-agent-cli/commit/59dff1c)
- fix: the socket reads the login's current cookies each time it starts, so a refreshed session is used without logging in again; a frame Zalo marks as an error is reported as an `error` event — [`8fde64a`](https://github.com/ardennguyen/zalo-agent-cli/commit/8fde64a)
- fix: **two sends in the same millisecond never share a `cliMsgId`** (split long texts, mixed sends), and `msg send-bank --json` prints the `cliMsgId` the card was sent with — [`88e07c1`](https://github.com/ardennguyen/zalo-agent-cli/commit/88e07c1)
- fix: **an upload cannot hang.** A file whose confirmation never comes fails with `UPLOAD_TIMEOUT` at most 60 s after the upload wait (180 s in all by default), and a chunk Zalo never answers fails the send after 60 s. `msg send-video` gives up after 8 s on a hosted URL whose host does not answer — [`c4ef074`](https://github.com/ardennguyen/zalo-agent-cli/commit/c4ef074), [`88e07c1`](https://github.com/ardennguyen/zalo-agent-cli/commit/88e07c1), [`59dff1c`](https://github.com/ardennguyen/zalo-agent-cli/commit/59dff1c)
- fix: **a voice message is sent as Zalo sends it.** `msg send-voice`, `msg forward` and `zalo_forward_message` no longer contact the voice file's host to read its size before sending (so a slow or unreachable host no longer delays or fails the send), and a forwarded voice message uses Zalo's m4a link — [`1115f9f`](https://github.com/ardennguyen/zalo-agent-cli/commit/1115f9f)
- feat: `reminder list` takes `-p, --page <n>`, as `zalo_reminder` `list` already did; pages are read as Zalo expects (see the reminder and board lists below) — [`5e0d09a`](https://github.com/ardennguyen/zalo-agent-cli/commit/5e0d09a)
- fix: links are sent with Zalo's own parameters, so the preview card can look different; `msg link-preview` and `send-link` encode a link with spaces or accents first; `msg scan-url` gives up after 5 s; `msg sticker-list` prints an empty list when Zalo suggests no sticker (it failed) — [`88e07c1`](https://github.com/ardennguyen/zalo-agent-cli/commit/88e07c1), [`59dff1c`](https://github.com/ardennguyen/zalo-agent-cli/commit/59dff1c)
- fix: **a group recall uses the group's own visibility**, as Zalo expects (a CLI group recall looks the group up first); `msg undo` past the recall window says `The recall window for this message has passed` — [`faf77d3`](https://github.com/ardennguyen/zalo-agent-cli/commit/faf77d3), [`59dff1c`](https://github.com/ardennguyen/zalo-agent-cli/commit/59dff1c)
- fix: **a thread type other than 0 or 1 is refused before anything is sent** (`Thread type is invalid`) by `msg react`, `msg undo`, `msg delete`, the reminder commands and `conv mute`, `unmute`, `mark-unread`, `hide`, `unhide`, `auto-delete` and `delete`. `msg delete` in a DM on the other person's message sends it the way Zalo expects — [`faf77d3`](https://github.com/ardennguyen/zalo-agent-cli/commit/faf77d3), [`0d38a35`](https://github.com/ardennguyen/zalo-agent-cli/commit/0d38a35)
- fix: **labels on groups show up on the group.** `zalo_label` `assign` / `unassign` store a group the way Zalo does (`g<groupId>`) and take a new optional `threadType` (`"dm"` or `"group"`) for every thread given; left out, each thread's stored type is used. Unassigning a group also removes the bare id earlier versions stored. On accounts Zalo has moved to its newer label service, label changes go through it, and a label list changed elsewhere since it was read is refused with a clear message instead of being overwritten — [`c28bea3`](https://github.com/ardennguyen/zalo-agent-cli/commit/c28bea3), [`faf77d3`](https://github.com/ardennguyen/zalo-agent-cli/commit/faf77d3)
- fix: `conv unread` marks the conversation at its newest cached message, as Zalo expects; pins removed on another device are followed by `sync` instead of failing, and the pinned list's entry that is not a conversation is no longer counted as unresolved — [`c28bea3`](https://github.com/ardennguyen/zalo-agent-cli/commit/c28bea3), [`faf77d3`](https://github.com/ardennguyen/zalo-agent-cli/commit/faf77d3)
- fix: **`group create` and `group rename` refuse an empty name** (`A group name must not be empty`; the group used to be named after a timestamp), and `group create` leaves your own id out of the member list. Member and group lookups go in batches, so a long id list no longer risks an overlong request. An HTTP failure reads `HTTP <status>` — [`67a52ea`](https://github.com/ardennguyen/zalo-agent-cli/commit/67a52ea), [`d8bb449`](https://github.com/ardennguyen/zalo-agent-cli/commit/d8bb449)
- fix: avatars in friend and group replies come at 160 px, the size Zalo asks for, `profile avatar` and `group avatar` upload at that size, and `profile avatar-url` asks for it too (it asked for 240 px) — [`67a52ea`](https://github.com/ardennguyen/zalo-agent-cli/commit/67a52ea), [`d8bb449`](https://github.com/ardennguyen/zalo-agent-cli/commit/d8bb449), [`ab21e8f`](https://github.com/ardennguyen/zalo-agent-cli/commit/ab21e8f)
- fix: **`friend sent-requests`** says `No sent friend requests` when none are open (`{}` with `--json`, and in `zalo_friend` `sent_requests`); `friend find-username` prints the name (it printed `Name: ?`); `friend undo-request` explains Zalo's limit on taking requests back (try again in 24 hours); a phone search refused for the search limit says so; `friend find` turns a leading `0` into `84` whatever the session language; the nickname list is read to its real end — [`d8bb449`](https://github.com/ardennguyen/zalo-agent-cli/commit/d8bb449), [`cbbe376`](https://github.com/ardennguyen/zalo-agent-cli/commit/cbbe376)
- fix: unpinning a 1-1 message finds its topic when Zalo sends it as text — [`d8bb449`](https://github.com/ardennguyen/zalo-agent-cli/commit/d8bb449)
- fix: **`reminder edit` changes only what you pass.** An edit without `--time` moved the reminder to the moment of the edit, without `--repeat` reset it, and without `--emoji` blanked it; the reminder's own values are kept now. New reminders get Zalo's default color — [`0d38a35`](https://github.com/ardennguyen/zalo-agent-cli/commit/0d38a35), [`c553644`](https://github.com/ardennguyen/zalo-agent-cli/commit/c553644)
- fix: **`poll add-option` keeps your votes** (it could clear them); with `--vote` on a single-choice poll it replaces your earlier vote. `poll lock` no longer fails on an empty success reply — [`0d38a35`](https://github.com/ardennguyen/zalo-agent-cli/commit/0d38a35), [`c553644`](https://github.com/ardennguyen/zalo-agent-cli/commit/c553644)
- fix: reminder and board lists show the title Zalo sends as text (they showed `?`), list only reminders (no notes), end with an empty list instead of an error, and page with Zalo's own cursor, so nothing added during a scan is skipped (`zalo_note list` and `zalo_reminder list` reach page 2 and later the same way; a short page no longer ends a list, and a group's reminder page 2 no longer repeats page 1). A DM sync also keeps DM reminders on the board as notes — [`0d38a35`](https://github.com/ardennguyen/zalo-agent-cli/commit/0d38a35), [`c553644`](https://github.com/ardennguyen/zalo-agent-cli/commit/c553644)
- fix: a catalog product with more than 5 photos is refused before any upload, and photo files given to the product calls are uploaded (they were ignored); `auto-reply` with `--scope 2` or `3` and no `--uids` sends an empty list — [`ab21e8f`](https://github.com/ardennguyen/zalo-agent-cli/commit/ab21e8f), [`c553644`](https://github.com/ardennguyen/zalo-agent-cli/commit/c553644)
- fix: `listen --json` prints only JSON event lines; the coverage-gap notice at startup goes to stderr
- fix: `logout` sends the logout form Zalo expects — [`570c5b7`](https://github.com/ardennguyen/zalo-agent-cli/commit/570c5b7), [`c553644`](https://github.com/ardennguyen/zalo-agent-cli/commit/c553644)

#### Confirmation before destructive actions

- **Breaking:** **destructive CLI commands act only with `-y, --yes`.** The actions Zalo asks about first (`msg undo`/`delete`, `group leave`/`remove-member`/`remove-admin`/`transfer-owner`/`block-member`/`disable-link`/`disperse`, `group settings --no-join-appr`, `friend remove`/`block`/`reject`/`undo-request`, `conv delete`/`hidden-pin-reset`/`unhide`/`forget`, `poll lock`, `reminder remove`, a `label update` that removes a label, `catalog delete`/`delete-product`, `bank remove`, `auto-reply delete`, `quick-msg remove`, `profile delete-avatar`, `logout`, `account remove`, `account export`, `mcp webhook purge`) send nothing without it and **exit 2**, saying what they would do; `--dry-run` shows that and exits 0. With `--json` the refusal is `{"error": "Not done: confirmation needed: …", "confirmationRequired": true, …}`. `write run` without `--yes` now exits 2 as well (it exited 1).
- feat: **`confirmMode` decides who confirms a guarded MCP action**: `agent` (default: the caller sends `confirm: true`), `human` (the server asks the user through MCP elicitation, and the caller cannot answer for them) or `off`. Set it in `mcp-config.json` or `ZALO_MCP_CONFIRM_MODE[_<ownId>]`. `zalo_undo`, `zalo_delete_message`, `zalo_group` `leave`/`remove_member`/`remove_admin`/`transfer_owner`/`block_member`/`disable_link`/`disperse` (and `settings` that turns join approval off), `zalo_friend` `reject`/`undo`/`remove`/`block`, `zalo_conversation` `delete`/`hidden_pin_reset`/`unhide`/`forget`, `zalo_reminder` `remove`, `zalo_poll` `lock`, a `zalo_label` `update` that removes a label, `zalo_catalog` `delete`/`delete_product`, `zalo_bank` `remove`, `zalo_auto_reply` `delete`, `zalo_quick_message` `remove`, `zalo_profile` `delete_avatar`, `zalo_cloud` `apply`, and `zalo_write` (guarded even when the mode is `off`) take `confirm` and `dryRun`. `groupConfirm: false` and `ZALO_MCP_GROUP_CONFIRM=0` still work and mean `off`.

#### MCP contract (breaking)

- feat!: **one name for each id, in every MCP input and reply.** A message's id is `msgId` and a user's is `userId` (a message's author is `senderId`); `threadType` is the word `"dm"` or `"group"`, in inputs and in replies. The old names are gone: a live message has no `id` (nor do the webhook and `/events/wait` payloads), a send reply has no `messageId`, a group member has no `uid`, and `zalo_list_conversations` has no separate `type`. `zalo_view_media` takes `msgId` and `zalo_delete_message` takes `senderId`. Models copy a name from one reply into the next call, and the old mix made them call tools with the wrong field names — [`c4e558b`](https://github.com/ardennguyen/zalo-agent-cli/commit/c4e558b), [`530060c`](https://github.com/ardennguyen/zalo-agent-cli/commit/530060c)
- feat: **clearer tool descriptions and server instructions.** Every tool and parameter says what it does, when to use it, where each id comes from and what it returns, and the server sends its instructions when a client connects — [`c4e558b`](https://github.com/ardennguyen/zalo-agent-cli/commit/c4e558b)

#### The CLI over MCP

- feat: **every personal CLI command has an MCP action**, making the same call, so an agent can do what the CLI can. Nine new tools: `zalo_conversation` (pin, archive, mute, hide, mark read or unread, auto-delete, delete or forget a conversation, the typing indicator, report a user or group), `zalo_profile` (avatar, bio, name, privacy settings, online status, language, linked devices), `zalo_auto_reply`, `zalo_quick_message`, `zalo_catalog`, `zalo_bank`, `zalo_cloud` (the zCloud summary, cleanup plan and the cleanup itself), `zalo_sticker` and `zalo_link` (preview, safety scan). `zalo_friend` gains `online`, `close`, `last_online`, `remove`, `block`, `unblock`, `block_feed`, `find_phones`, `qr`, `common_groups` and `biz`; `zalo_group` gains the rest of `group` (admins, owner, blocked members, settings, join requests, invite links and invitations, `disperse`, `avatar`, `members_info`). `zalo_send_message` also sends a `sticker`, a `voiceUrl`, a `video` from a URL or a local file, a `bankCard` and a `qrTransfer` image, and `zalo_sync` runs the `cloud`, `media` and `boards` stages. An action is named after its CLI subcommand, with `_` for `-`. What stays CLI-only (logging in, the account registry, the daemon and fleet commands, and `cloud get`, which takes the account's cloud key) is listed with the reason in the MCP guide, and a test fails when a new personal command has neither.
- **Breaking, MCP clients:** the new tools, `zalo_friend`, `zalo_group` and `zalo_send_message` refuse an input they do not take instead of ignoring it, and `dryRun` on an action that is not asked about first is refused instead of ignored (the action used to be done).
- fix: **`zalo_write` checks its arguments before it asks for confirmation**, so a missing argument is reported as one instead of as a confirmation refusal that could never succeed.
- fix: **`confirmMode: "human"` over the HTTP transport refuses at once and says why.** That transport is stateless (each request is a fresh server), so the question could never be answered: it said the client does not support elicitation, and a client that did would have waited five minutes. Use stdio for `human`, or `agent`.

#### MCP messages

- feat!: **nothing is cut short by default.** A command, MCP tool or HTTP route that was not asked for a limit or a page returns everything: `conv recent` / `zalo_list_conversations`, `msg search` / `zalo_search_messages`, `db query`, `cloud ls` / `zalo_cloud` `summary`, `mcp webhook list`, `zalo_get_messages`, `zalo_search_threads`, `zalo_friend` `list`, and the waits (`GET /events/wait`, `zalo_wait_for_message`, `mcp wait`: every message already waiting, was one). The lists Zalo serves in pages are read to their end, one request at a time, the way Zalo pages them: `reminder list`, `zalo_note` `list`, `friend alias-list`, `group blocked`, the members of `group link-preview` and `invite-info`, `profile avatars`, `catalog list` and `products`, `bank accounts`, `group history`, and the paged reads of `read run` / `zalo_read` (`blocklist`, `aliases`, `important-messages`). A walk ends at an empty page, at the server's "no more", or at a cursor that stops advancing (said in a `note`); Zalo's 221 (too many requests) keeps what was read and says so. `-n` / `--limit` / `limit` / `page` still bound a reply when given, now with no cap of their own; `limits.maxMessagesPerPoll` is gone from `mcp-config.json` (an old file that sets it is not refused).
- fix: **`zalo_view_media` fetches the message it is asked for.** It looked among the 50 newest attachments of the conversation still to download, so an older message's media never came; it now asks the downloader for that message by id.
- fix: **a long-poller no longer loses messages when the daemon restarts.** The buffer's cursor started again from 1 after a restart, so a client that came back with its saved `since` silently skipped every message that arrived before the new counter passed it. Cursors now start at the clock when the daemon starts (an epoch-ms-sized number), above anything an earlier run handed out, and a `since` beyond the newest buffered message is read as stale: from the start of the buffer, which can repeat a message but never skips one. `zalo_mark_read` with such a cursor marks nothing. Applies to `zalo_get_messages`, `zalo_wait_for_message`, `GET /events/wait` and `mcp wait` — [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- feat: **a reply says what it replies to.** Every message from `zalo_get_messages`, `zalo_wait_for_message`, `zalo_get_history` (cache and server) and `zalo_search_messages`, and the webhook payload, carries `replyTo`: `{ msgId, cliMsgId, senderId, senderName, text, timestamp, hasAttachment }` of the quoted message, or `null`. It was always `null`, so an agent could not tell what "look at this" pointed at. `senderId` is `null` when Zalo gives only an encrypted author id (a message restored from the phone) — [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- fix: **a reply sent from the phone names the message it quotes.** The phone quotes by the client id alone (`globalMsgId` 0), so `replyTo.msgId` was null; it is now looked up in the cache in the same conversation, and every message carries its own `cliMsgId` to match on when the quoted one is not cached — [`7c970cc`](https://github.com/ardennguyen/zalo-agent-cli/commit/7c970cc)
- fix: **a recall reaches the agent.** `zalo_wait_for_message` wakes and `zalo_get_messages` lists an entry with `type` `"undo"` whose `msgId` is the recalled message (`null` when only its `cliMsgId` is known); the webhook carries it as `event: "undo"` — [`8ffb5b9`](https://github.com/ardennguyen/zalo-agent-cli/commit/8ffb5b9)
- feat: **`zalo_group` `rename`**, and **`zalo_friend` `alias` / `alias_list`** (an empty `alias` removes the nickname; `senderDisplayName` follows at once) — [`81e2747`](https://github.com/ardennguyen/zalo-agent-cli/commit/81e2747)
- feat: **`zalo_search_messages` searches the way `msg search` does**: accent-insensitive by default (`accents: "exact"` to match them), filters by sender, period and type, pages with a cursor, and returns a highlighted snippet, optional context messages and how far back the cache reaches — [`99e17aa`](https://github.com/ardennguyen/zalo-agent-cli/commit/99e17aa)
- feat: **history by period.** `zalo_get_history` takes `since` / `until` (epoch ms) or `last` (`7d`, `2w`, …) and returns the cached messages of that period oldest first, up to 1000 per page, with `nextSince` for the rest; `msg history --since <date> --until <date>` (or `--last`) prints every cached message of the period at once. Reaching one day no longer means paging back 200 at a time — [`0094750`](https://github.com/ardennguyen/zalo-agent-cli/commit/0094750)
- feat: `zalo_send_message` warns when the text has a backslash and an `n` and no line break (Zalo shows them as typed); the text is still sent as written — [`c4e558b`](https://github.com/ardennguyen/zalo-agent-cli/commit/c4e558b)
- fix: **a long text goes out as several messages, in any script, instead of being refused** (over 3000 bytes: split at a line break, else a sentence end or a space, never inside a character, an emoji or an @-mention, 300 ms apart) — [`5736fb9`](https://github.com/ardennguyen/zalo-agent-cli/commit/5736fb9), [`2c0b3a1`](https://github.com/ardennguyen/zalo-agent-cli/commit/2c0b3a1)
- fix: **the `zalo_get_messages` and `zalo_wait_for_message` descriptions name every system event the buffer carries** (`account_state`, `group_gone`, `queue_overflow`, `storage_quota`; only `storage_quota` was named), and `zalo_get_messages` / `zalo_get_history` give `senderDisplayName`'s fallbacks in the order the code uses: alias, phonebook name, Zalo name, display name, uid.

#### Login and sessions

- fix: **a `socks5://` proxy is refused at login with a clear error.** The client speaks HTTP CONNECT proxies (`http://`, `https://`); a SOCKS URL was accepted and then failed with an unclear socket error. The error never shows the proxy's credentials.
- feat: **the official QR login is the default.** It follows Zalo's own login sequence, including the second QR an account with a trusted device is asked for (the CLI then appears in the phone's linked-device list; each QR login adds an entry there and logs the older ones out). The previous flow is removed (see above) — [`5063855`](https://github.com/ardennguyen/zalo-agent-cli/commit/5063855), [`1722efc`](https://github.com/ardennguyen/zalo-agent-cli/commit/1722efc)
- fix: **the QR page says how the login ended, and an expired code waits to be asked for, as in Zalo's QR login.** The page shows "logged in" or "login failed" with the reason (it was closed before it could). At a terminal an expired code shows "QR code expired" with **Get a new code** (or press Enter), and the login ends after 5 minutes without one; with `--json` or no terminal, up to 5 codes are shown and then the login ends with `Login timed out`. `account login` no longer waits forever on an expired code — [`7c970cc`](https://github.com/ardennguyen/zalo-agent-cli/commit/7c970cc)
- fix: **the QR login no longer prints the code as a screen of base64.** The terminal names the saved `qr.png` and the page on this machine; the `data:image/png;base64,…` URL stays in the `--json` `qr` event for agents.
- fix: **the QR login offers only an address that works.** Without `--qr-url` the page listens on this machine alone, so it says so and gives the SSH tunnel to reach it from a VPS, instead of printing a public `http://<ip>:18927/qr` that could not answer; it no longer asks an outside service (ipify) for the public IP unless `--qr-url` is given. The `--json` `qr_server` event says `lan` and has `publicUrl` only then — [`4ebcd01`](https://github.com/ardennguyen/zalo-agent-cli/commit/4ebcd01)
- feat: **`login --sync [--sync-days <n>]`** starts a phone-backed restore right after the QR login, with no extra tap on the phone when the account allows it — [`b9a2890`](https://github.com/ardennguyen/zalo-agent-cli/commit/b9a2890)
- feat: **logout signs the device out**, by the six steps Zalo's own sign-out makes, and says so only after checking that the saved login is refused. `--keep-session` keeps the old behavior — [`9405743`](https://github.com/ardennguyen/zalo-agent-cli/commit/9405743)
- feat: saved-session logins are made by this CLI itself, as Zalo expects them (API version 695, the browser's headers, the account's own profile call, cookies written back), with no call to the npm registry — [`d3c8846`](https://github.com/ardennguyen/zalo-agent-cli/commit/d3c8846)
- feat: `listen` and `mcp start` keep their socket by Zalo's rules: reconnect after a pause by Zalo's own table, never retry a kick or a login Zalo keeps refusing, wait out maintenance. An always-on daemon exits on a kick (**exit code 3**); an on-demand one yields, and a refused login leaves either one up `signed_out` (exit code 4 only with `ZALO_EXIT_ON_SIGNED_OUT=1`; see On-demand presence below). The shipped systemd unit restarts on neither exit code — [`57748d7`](https://github.com/ardennguyen/zalo-agent-cli/commit/57748d7), [`47e4360`](https://github.com/ardennguyen/zalo-agent-cli/commit/47e4360)
- fix: **a kick says why it happened.** The daemon asked Zalo for the reason but exited before the answer came, so the reason never showed. It now waits up to 5 s and logs `Zalo says why: …` before it exits, without the misleading "Auto-retrying" line that followed the kick — [`b9a2890`](https://github.com/ardennguyen/zalo-agent-cli/commit/b9a2890), [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- fix: **`logout` says what the kept device identity does.** Each QR login adds a new entry on the phone and logs the older one out, while the device id (and so Zalo's offline queue for it) is kept.
- feat: **`fleet status`, `--status` and the health endpoints say why a socket is not up**: `maintenance`, `relogin` or `kicked`. A daemon that has exited on a kick leaves `kicked.json` in the account folder (removed at its next connect or login), so `fleet status` shows the account as `kicked`, not `stopped` — [`47e4360`](https://github.com/ardennguyen/zalo-agent-cli/commit/47e4360), [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- feat: the end date of a login is shown (`whoami`, `--status`, `zalo_session_days_left` in the metrics), with a warning from 14 days before: Zalo never renews a web login, so a new QR login is then due — [`e575e90`](https://github.com/ardennguyen/zalo-agent-cli/commit/e575e90)
- feat: **whoever runs the account is told before its login ends**, in every deployment. Both daemons send a `session_expiring` event (`{event, accountId, expiresAt, daysLeft, expired, threshold, command, at}`, ids and dates only) to the log, the webhook, `listen`'s output and the MCP buffer once per threshold: 14, 7, 3 and 1 days left, and once ended; it is checked at start and hourly and not sent again after a restart. `fleet status` shows a `LOGIN ENDS` column (`session` in `--json`), filled from the moment a login is saved (no daemon has to have run), and `fleet status --check`, which the generated check timer runs every 5 minutes, now fails an account with 7 days or fewer left, with the line `log in again by <date>: za --account <id> login`; from 14 days it is a warning that passes. The fleet controller lists `session` per account and relays `session_expiring` on `/events` and `ZALO_FLEET_WEBHOOK`. The monitoring sample has two new alerts on `zalo_session_days_left` (a warning from 14 days, a page from 3). The renewal is a QR login, which keeps the device id, so the offline queue survives
- feat: `account devices` lists the linked devices readably and marks which one is this CLI; `account status` reports the zBusiness package and its limits and the zCloud plan, usage and expiry (`--json`; also `zalo_read` with `name: "account-status"`) — [`b523fbb`](https://github.com/ardennguyen/zalo-agent-cli/commit/b523fbb), [`b0f3648`](https://github.com/ardennguyen/zalo-agent-cli/commit/b0f3648)
- feat: **three more things changed on another device reach `listen` and `mcp start`**: a DM reminder deleted elsewhere is removed from the local cache (it stayed until the next `sync`), and a change to the account's device list is logged every time. `listen` prints them, with a product catalog change, only when asked: `--events catalog`, `reminder`, `devices` (opt-in; events `catalog_changed`, `reminder_removed`, `devices_changed`, each with the control's data as `control`, without the device list's signed identity material). They are no longer reported as controls this client has no handler for
- feat: **a DM reminder created or edited on another device reaches the cache at once** (it waited for the next `sync`): `listen` and `mcp start` write it as `sync-boards` would, and `listen --events reminder` prints `reminder_created` and `reminder_updated`
- feat: **every control Zalo was seen pushing that had no handler now has one, or is named as needing none**, by what Zalo does with it. A conversation muted or unmuted, moved to Other or back, its auto-delete time changed, the conversation labels changed, on another device, reach `listen --events conversation` (opt-in; `mute_changed`, `archived_changed`, `auto_delete_changed`, `labels_changed`), and a quick message created, edited or deleted reaches `listen --events quick-message` (`quick_messages_changed`), each with the control's data as `control`; nothing is cached, the matching commands read Zalo live. The rest only change what Zalo displays or are already handled elsewhere and are named as known, with the reason, so they are no longer reported as unhandled or noted in `unknown-acts.json`: `media_send2me` (the My Cloud media panel), `photo`/`file`/`video` `renew_link` (the late answer to a link renewal made while forwarding), `emoji_status`, `contact_tab`, `transfer_msg/transfer_after_login` (read by `login`, never by a daemon; its key is never logged), the 602 `recent_search` and cmd 530 (the download marks of shared files)

#### On-demand presence (breaking)

- **Breaking: `mcp start --http` and `listen --daemon` run on-demand by default.** The socket is held only while something needs it (an MCP tool call, a `zalo_wait_for_message` / `GET /events/wait`, a CRM lease, a CLI request routed to the daemon: an upload, a `sync` stage, `mcp wait`; `presence wake`) and parks after `presence.idleTimeout` (5 min, never within `presence.minConnected` of a connect). What arrives while parked comes back from Zalo's offline queue on the next connect, so webhooks and waits get it then, flagged `catchUp: true`: **real time is `presence.mode: "always-on"`** (policy, `mcp-config.json`, or `ZALO_PRESENCE_MODE[_<ownId>]`). stdio MCP and a foreground `listen` printing to stdout stay always-on. The start-up catch-up (`connectOnStart`) runs once, then the socket parks. A policy change of `presence.*` applies at once. Both daemons go through one wiring (`src/core/daemon-presence.js`).
- **Breaking: `--no-self-heal` with on-demand is refused at start** (the catch-up is how a parked window comes back); with always-on it still works.
- **Breaking: MCP tools wait for a waking socket by class.** Sends and lookups run at once beside the wake; cache reads (`zalo_get_messages`, `zalo_get_history`, `zalo_search_messages`, `zalo_list_conversations`, `zalo_coverage`) wait up to `presence.warmWait` (10 s) for the connect and its catch-up and may answer with a `presence: {state, catchUp, coveredUntil}` block; socket tools (`zalo_sync`, `zalo_forward_message`, a send with a file) may fail with the retryable `WARMING` (`retryAfterSec`). CLI requests over the daemon channel behave as socket tools.
- **Breaking: a kick no longer ends an on-demand daemon; it yields, and only the user takes the account back.** Another session of the same login taking the socket (a second copy of these credentials, a second tab of one browser; close 3000) leaves the daemon up in **`yielded`**: an `account_state` `yielded` event (webhook, MCP buffer, `/status`, `presence status`) says so, and every tool call, lease, wait and CLI request is refused with **`YIELDED`** and what to do. Nothing takes the account back on its own: **`zalo-agent presence resume --yes`** (new; guarded: exit 2 without `--yes`, `--dry-run`), `POST /zalo/admin/presence/resume` (admin API), `POST /zalo/admin/accounts/<ownId>/presence/resume` (fleet controller) or MCP `zalo_profile` `presence_resume` (confirmMode applies). Always-on (and `presence.onKick: "exit"`) keeps exit 3.
- **Breaking: a login Zalo keeps refusing no longer ends the daemon (exit 4); it stays up `signed_out`.** Zalo keeps one web login per account, so a QR login into Zalo in a browser elsewhere revokes the server's; the daemon now lets the socket go, never retries, emits `account_state` `signed_out`, refuses every request with **`SIGNED_OUT`** ("add the account again by QR"), and keeps its API, status and the fleet controller's QR re-add working. **`ZALO_EXIT_ON_SIGNED_OUT=1`** keeps exit 4 (the systemd unit's `RestartPreventExitStatus=3 4` is unchanged). Both modes.
- feat: **`ZALO_CONNECT_SLOTS`** (default 0, no cap; fleet samples 16) caps how many daemons on the machine wake at once (a slot until the first catch-up, at most 60 s; `ZALO_CONNECT_SLOT_WAIT`, default 120 s). `/status` and `/metrics` carry the presence block (`lastWakeMs`, `lastCatchUpMs`, metered connected time; `zalo_presence_last_wake_seconds`, `zalo_presence_last_catch_up_seconds`, `zalo_presence_connected_seconds_total`, `zalo_presence_wakes_total`); `account_state` detail carries the mode. `/ready` is 503 while yielded or signed out.
- fix: the first alias snapshot logs `aliases: loaded N`, not `N changed`; one control replay that carries several device-list changes logs one line with a count.
- fix: **`listen --daemon` reads its presence settings from `mcp-config.json`, as `mcp start` does** — the `presence` block, `accounts.<ownId>.presence` and `<accountDir>/mcp-config.json`, under the environment and the policy. It read only the environment and the policy, so a webhook listener configured always-on in the file ran on-demand and delivered events late. A background `listen` refuses to start when that file cannot be read or is not valid JSON, as `mcp start` does.
- feat: **`ZALO_EXIT_ON_SIGNED_OUT_<ownId>`**, the per-account form of `ZALO_EXIT_ON_SIGNED_OUT`; it wins over the global one, like the other per-account variables.
- fix: **`fleet status` names a yielded or signed-out daemon** (`yielded`, `signed_out`; it showed `starting`), and `fleet status --check` prints one line per failing account with its state and what to do (a restart helps neither); the check timer's journal shows it.
- fix: **`listen` says what its socket does** instead of `Auto-reconnect enabled.`: a `Socket:` line gives the mode, the idle park and what follows a drop, a duplicate session and a refused login.
- fix: the account env files `fleet generate` writes say the daemons run on-demand unless `ZALO_PRESENCE_MODE` is set (they said the daemons stayed connected until on-demand was switched on).
- fix: **the admin API's `PUT`/`PATCH` reply carries `notes`** when a change switches `groups.onLeave`: the same text `policy set` / `policy unset` prints (purge→keep affects later exits only; keep→purge purges the kept groups on the next pass).
- The presence core (`src/core/presence.js`): holds (a tool call, a wait, a CRM lease, a CLI request, a stage, the start-up catch-up), the park/wake state machine, the idle timeout (`5m`, never before `minConnected` `60s`), hysteresis (over `12` wakes an hour the idle timeout doubles per wake, up to an hour), always-on as one permanent hold, the catch-up pulse (**off** by default) with a per-account offset, metered connected time and wait time.
- Park and wake in the socket host: a park closes the socket on purpose (a requested close: the supervisor retries nothing, no relogin) and keeps the session, lock, HTTP port and daemon channel; a wake starts a new supervisor on the same session (a dead one goes the existing relogin way). The parked window is a **planned** coverage gap (`idle`) that self-heal closes from Zalo's offline queue on the next handshake; what the queue no longer holds becomes a real gap, `idle-evicted`, with the `sync --from` advice. Health and `fleet status` do not warn about `idle` gaps, and a parked socket shows as `idle`, never `down`.
- CRM leases (`src/core/presence-leases.js`): `POST /zalo/presence/leases {holder, ttlSec?}` (201), `PUT .../<leaseId>` (renew; 404 once expired), `DELETE .../<leaseId>` (204), `GET /zalo/presence` (counts, never a holder), behind the agent's bearer token; TTL 90 s by default, 15–600 s, at most 64 per account (429), in memory only. A yielded or signed-out account refuses a lease (409 `YIELDED` / `SIGNED_OUT`).
- feat: **users** between a tenant and its accounts: `<configDir>/users/<userId>.json` (opaque CRM ids, sealed, revisioned) with the user's one `tenant`, the `accounts` it owns and its own policy; precedence inside the policy is tenant < user < account. Admin API `GET|PUT|PATCH /zalo/admin/policy/users/<userId>` (`{tenant?, accounts?, policy?}`) and `GET /zalo/admin/presence/always-on`; CLI `policy get|set|unset ... --user <id>` (`policy set tenant <id> --user <id>`, `policy set accounts <ownId,...> --user <id>`). Quotas sum over a tenant's users' accounts too.
- feat: **`presence.*` policy keys** (live) and the `mcp-config.json` `presence` block: `mode`, `idleTimeout`, `minConnected`, `maxWakesPerHour`, `warmWait`, `connectOnStart`, `catchUpEvery` (`off` by default), `maxLeases`, `leaseTtl`, `leaseTtlMax`, `waitHoldsSocket`, `onKick`; `ZALO_PRESENCE_MODE[_<ownId>]`, `ZALO_PRESENCE_IDLE_TIMEOUT[_<ownId>]`.
- feat: **the always-on cap**: `presence.alwaysOn.maxPerUser` (default 1, tenant or user policy) and `presence.alwaysOn.maxPerTenant` (tenant). A write that goes over a cap, or a lowered cap, sets the **oldest** always-on account to `on-demand` (an account-level write by `presence-cap`, listed in the reply's `demoted`), under a host lock.
- feat: **`account_state` events** from `listen` and `mcp start`: `{event: "account_state", accountId, state, previous, at, detail}` with `state` one of `idle`, `connecting`, `connected`, `kicked` (said just before exit 3), `yielded`, `login_needed` (while logging in again), `signed_out`, `maintenance`; to the webhook, the MCP buffer (a system event, as `storage_quota`), `listen`'s output and `/status` (`accountState`); Prometheus `zalo_presence_state{state,mode}`. Ids only, never a name.
- **Breaking:** `/ready` is 200 while the socket is parked (`idle`: the process serves and wakes on demand); `/status` `socket.state` and `fleet status` gain `idle` (never `down`; `--check` accepts it); the sample alert `ZaloSocketDown` skips idle accounts.
- feat: **`fleet serve`**, the fleet controller: one account-lifecycle admin API per host (`/zalo/admin/accounts`, start/stop/restart through systemd units or spawned daemons, presence wake/park relayed to the daemon, a **guarded** logout and removal with a single-use confirm token, `GET /events` SSE of `account_state`, the host-level policy routes), admin credential only, no account lock and no Zalo socket. `ZALO_FLEET_CONTROLLER_PORT`, `ZALO_FLEET_SUPERVISOR`, `ZALO_FLEET_WEBHOOK[_SECRET]`; samples `zalo-fleet-controller.service` and a polkit rule scoped to `zalo-mcp@*.service`.
- feat: **QR add from a CRM** on the fleet controller: `POST /zalo/admin/accounts/qr` (202 with a one-time `<publicUrl>/zalo/qr/<token>` page per flow), SSE events (`qr`, `scanned`, `expired`, `done`, `failed`), the current image, cancel; each flow a child `login` (no chat socket), at most `ZALO_FLEET_QR_FLOWS` (4); the finish assigns a port, writes the account's env file with a new token, adds it to the user, sets presence and starts it (a running daemon the new login kicked is restarted: `restarted: "relogin"`). The QR page's state is per page now, so two logins never share one.
- feat: **`presence status|wake|park|resume`**: the running daemon's socket under on-demand presence, through its channel (a daemon without presence says it stays connected).
- **Breaking:** an account under two users, or under two tenants, is refused on write with `409 MEMBERSHIP` (two tenants listing one account used to warn, the later winning). `quota.tenant.accounts` still counts but is superseded by user membership.

#### Offline queue: one device per login, overflow repair

- fix: **the start-up catch-up no longer gives up on the group queue after a long offline window.** Seen at every daemon start after a long absence: the 1-1 queue drained, then the group queue and the control queue timed out after 10 s each and their gaps stayed pending until a later wake. Self-heal now drains the message queues and then the control queue one at a time, each from its own cursor, with one deadline for the whole catch-up (480 s); a socket that closes ends it at once. Not all at once: tried that way, Zalo answered only the 1-1 queue, so group messages and group events missed while a daemon was parked or stopped never came back (reproduced both ways live). A queue that does not answer at all is given up after 30 s on that socket instead of being waited out for the whole 480 s (every queue answers in about 0.1 s, an empty one included, so silence is an answer that never came). An answer that carries no request id is taken; one naming another request is skipped and logged, and a frame on a waited-for command that cannot be decoded is logged instead of dropped silently. It no longer acknowledges (`532`) the messages it pulls from the offline queue, and acknowledgements of live messages wait until the catch-up is over; the server's "stop verifying" answer to that flood is gone with it. A queue still unanswered at the deadline is reported not finished and its gaps stay pending for the next connect or wake, as before.
- fix: **a re-login no longer makes the daemon claim it caught up on what it missed.** Zalo keeps the offline queue per device (imei), and every QR login used to make a new device id: after a re-login the old queue position was answered with nothing (`more: 0`, no `evict`), and self-heal closed the whole start-up gap ("closed 1 gap(s)", "covered since" a day earlier). Coverage now never starts before the time this device id came into use: the saved credentials carry `deviceSince` (stamped whenever the imei changes, by every login path; a login saved before this change uses its file's last write time, which is never earlier), and Zalo's own `first_time_login_device`, when the login settings carry it, counts too (the later of the two). The window before it stays a pending gap, `new-device`, with the `zalo-agent sync --from <date>` command, unless a phone-backed restore finished after the login and reached back past it.
- feat: **a QR re-login keeps the account's device id** across logout and login: the active account's saved user agent is presented again, and an account that confirms the QR with a device id saved for it logs in with that imei, so Zalo's queue for it can survive the re-login. A first login, a login whose saved credentials are gone (`logout` deletes them) or unreadable, or another account gets a new device id. `login` and `account login` say which (`Device: the same device id ...` / `Device: a new device id ... (no saved login for this account here: ...)`; `--json`: `newDevice` and `device` in `login_success`).
- feat: **`login` always checks the phone's "sync messages to this device" box** after a QR login (the phone's `transfer_after_login` control, read once from the control queue) and says what it found. Ticked: the history is restored at once with the phone's key, no tap (the tick is the consent; this is what `login --sync` did, and `--sync` stays as the default's old spelling; `--sync-days <n>` limits it). Not ticked, ticked too long ago, or an offer for the desktop app: nothing is started, and a new device is told which `zalo-agent sync --from <date>` restores what it does not have. **New `--no-sync`** only reports. With a `listen`/`mcp` daemon holding the account the offer is not read (it would need a second socket), and the command is printed instead. `--json`: a `login_auto_sync` event with `status` (`restored`, `declined`, `none`, `late`, `other-client`, `same-device`, `daemon-running`, `unknown`, `failed`).
- fix: **`login` finds the "sync messages" tick again after a re-login that kept the device id.** Keeping the device id keeps its control queue, and the phone's offer is at the end of it; `login` asked once, without a cursor, and got the oldest page, so a ticked box was reported as not ticked. Each control queue is now read from the cursor `listen` saved, page by page while Zalo says there is more, then from the start. **New `login --verbose`** lists the queues read and every control seen (act type, act, `pc`, key or not, age; never the key; `--json`: `pulls` and `controls` in `login_auto_sync`).
- feat: **queue overflow is repaired for groups and announced.** When Zalo reports it dropped part of the group message queue (`evict`, or a queue reset), self-heal reads the cloud message store of the groups the account is in (most recently active first, at most 50 groups and 200 messages each; a group with nothing newer than the loss costs one request), stores what the cache lacks (insert-if-absent, `raw_data.src` `group-cloud`) and closes the group gap when every group was read back to it. A 1-1 overflow has no such path and stays pending. Either way a **`queue_overflow`** event goes out (`{event, accountId, fromTs, toTs, queues, direct, groups, pending, command}`, ids and counts only): `listen`'s output, JSONL and webhook, `mcp start`'s log, webhook and MCP buffer (a system event). A drain of 0 rows with no `evict` is a quiet queue, never an overflow.

#### Saved files and the message database are encrypted at rest (breaking)

- feat!: **the saved login and the other secret files are sealed.** `credentials/cred_<ownId>.json`, the trusted-device identity (`trusted-device.json`), the phone sessions of a history restore (`sync/open-sessions.json`) and the voice transcripts (`voice-text.json`) are encrypted with AES-256-GCM under a per-account key kept in `accounts/<ownId>/keyring.json`, and that key is itself encrypted by a key provider of the machine: Windows DPAPI by default on Windows, the login keychain on macOS, the desktop keyring on Linux. A copied file is useless on another machine or under another user. See [docs/security.md](docs/security.md).
- feat: **servers choose their provider** in `<config-dir>/storage.json` or `ZALO_STORAGE_PROVIDER`: `systemd-creds` (host key / TPM2), `kms` (AWS KMS, Google Cloud KMS, Azure Key Vault or HashiCorp Vault through the machine's identity; the cloud SDK is an optional peer dependency you install), `passphrase` (from a file or a prompt), or `env` (a key in an environment variable, warned about on every start). A Linux server without a desktop keyring and without a configured provider refuses with a message that names them: nothing is ever kept in plaintext as a fallback.
- feat: **optional dkey layer** (`"dkeyLayer": true` in storage.json, or `ZALO_STORAGE_DKEY_LAYER=1`): everything a login does not need (all but the saved login and the device identity) is also locked under a key derived from the account's data key that Zalo returns at each login. A copied disk then reads nothing without a live login; the price is that local data opens only after a login.
- feat: **`account security status | migrate | rekey | provider`**: what is sealed and by which provider (never key material), seal what is left, make new keys, move the keys to another provider.
- **Breaking:** the first 3.0.0 command that reads a saved file seals it (sealed copy written, read back and checked, then renamed over the plaintext), and every login seals the rest of its account. There is no way back to plaintext; `account export` still writes the login out as before, on purpose. A 2.x CLI cannot read the sealed files.
- feat!: **the message database is encrypted.** `accounts/<ownId>/zalo.db` (messages, conversations, contacts, the search index) and its write-ahead log are SQLCipher v4 (AES-256 with an HMAC per page), keyed from the account's data key, with deleted rows overwritten (`secure_delete`). `sqlite3`, `better-sqlite3`, DB Browser for SQLite and any bot that opened the file directly now get `file is not a database`: read through the MCP tools (`zalo_get_history`, `zalo_search_messages`) or `msg history` / `msg search --json`, or `zalo-agent db query` (read-only SQL). A copied `zalo.db` opens only with its `keyring.json` and the same key provider, so copying files or `sqlite3 .backup` alone no longer makes a usable backup.
- **Breaking:** the first 3.0.0 command that opens the cache encrypts a 2.x plaintext `zalo.db` in place, once: a copy is encrypted and verified (integrity check, every table's row count), swapped in, and only then is the plaintext overwritten and removed. No plaintext copy is kept, and 2.x cannot read the result: the only way back is a backup taken before upgrading. A crash part way is finished or undone at the next open. It takes about 1 s per 20 MB, needs free disk of about 1.1× the database, and refuses while another process holds the account (`daemon.lock`) or, on Windows, has the file open. `account security status` and `migrate` list the database; `rekey` re-encrypts it in place under the new key and keeps the old key until that is done, so an interrupted rekey is finished by running it again (its `--json` reply lists `databases` and whether each is under the new key).
- feat: **tamper evidence for cached messages (row MAC).** Each message row carries an HMAC (16 bytes) of its id, conversation, sender, time, type, text, raw data and status, keyed with the account's `row-mac` key, which is never exported, and kept by SQL triggers for every writer. Someone holding the database key cannot add or change a message without it showing: a tool without the app's function cannot write a message, and a changed row fails its check. Quote, forward, delete, recall, react, pin and `msg media` / `zalo_view_media` refuse a row that fails ("failed its integrity check"); `rowMac.verifyOnRead: "off"` in `storage.json` turns that check off. Rows cached before are sealed once by the first command that opens the cache (about 50,000 rows a second); `rekey` carries the MACs to the new key. About 20 µs more per message written. Temporary tables, sorts and statement journals of the database now stay in memory, so no decrypted page reaches a temporary file.
- feat: **`db` command group** (CLI-only, local, no login): `db query <sql> [-n, --limit <n>]` runs one read-only statement on the encrypted cache (read-only connection with `query_only`; writes, `ATTACH`, all but a few schema pragmas, `PRAGMA key` and the functions that reach outside the database are refused before anything is prepared; 1000 rows by default, `truncated` says when there were more; hidden chats are left out unless the PIN is given, see below). `db backup --out <file>` writes an encrypted, verified copy (`VACUUM INTO`, a consistent snapshot beside a running daemon, never overwriting a file); it opens only with the account's keyring and provider. `db export --out <file>` writes the same copy, or with `--plaintext` a decrypted one, guarded like `account export` (`--yes`, `--dry-run`, exit 2 without either). `db verify [-T <thread>] [--since <date> | --last <period>]` checks every cached message's row MAC and exits 1 on any finding. These replace opening `zalo.db` with `sqlite3` / `better-sqlite3` and `sqlite3 .backup` (docs/deployment.md §1.5, §4.6).
- feat!: **the webhook outbox is encrypted** like the message database (`webhook-outbox.db`, SQLCipher v4, its own subkey of the data key): queued and dead-lettered events hold message content. The first 3.0.0 writer encrypts a 2.x outbox: one with nothing queued is removed and recreated, one with a backlog is copied, encrypted and verified, so no queued event is lost. `mcp webhook status` / `list` read it with the key and fail closed when it cannot be had; `account security status`, `migrate` and `rekey` include it.
- feat!: **downloaded media is encrypted.** Every file under the media root (`accounts/<ownId>/media/`, `--media-dir` / `ZALO_MEDIA_DIR`, `media.downloadDir`) is a chunked AES-256-GCM container under a random per-file key, wrapped under the account's media key; file names do not change, any byte range reads without decrypting the rest, and `_conversations.json` is sealed too. OS viewers, scripts and anything that opened these files directly can no longer read them: use `zalo_view_media`. A custom root becomes unreadable once its account is removed (crypto-shred).
- **Breaking:** media downloaded by 2.x is sealed in place, once per file (written beside, checked, swapped, the plaintext overwritten and removed): on its first read, by `account security migrate`, and by a running `listen` / `mcp start` in the background (50 files every 30 s). About 40 MB/s. In a media root shared by several accounts only the files this account's messages point at are sealed under its key. `account security status` counts media (`sealed`, `plaintext`, `unreadable`, `staleKey`); `rekey` re-wraps each file's key in its header (76 bytes, the old wrap kept valid until the new one is written) and never re-encrypts the media; its `--json` reply has `media`.
- **Breaking:** `zalo_view_media` delivers media instead of returning a path: inline as MCP image or audio content (photos, GIFs, doodles, stickers and voice up to 5 MB), as a 10-minute link (`url`, with `auth`), or as a private decrypted copy (`path` with `expiresAt`, deleted after 10 minutes, only for a client on the server's machine), by the server's `media.deliver` or the call's new `deliver` input; the reply is `{success, msgId, mediaType, delivery, mimeType, size, …}` with `notes` when the delivery differs from the one asked for. `open` only opens a tempfile on a stdio server, and `media.autoOpen` now defaults to off over HTTP. A sticker is fetched on demand and sent inline. A hidden chat's media is refused. `msg forward` / `zalo_forward_message` upload a decrypted copy that is removed as soon as the send returns, and take a video's size from the encrypted file's header. `cloud get` writes a cached copy out decrypted. `sync-media --prune` reports the plaintext size.
- **Breaking:** `localPath` is gone from `msg history --json`, `msg search --json`, `zalo_get_history`, `zalo_search_messages` and `zalo_get_messages`' attachments; a message with downloaded media says `mediaCached: true` instead, and the text output of `msg history` shows `[Media: zalo-agent msg media <msgId>]`. The files it pointed at are encrypted.
- feat: **`msg media <msgId>`** gets a cached photo, voice message, video or file decrypted: a private copy (default, 10 minutes), `--out <file>`, `--stdout`, `--deliver link` (a link the running `listen` / `mcp start` serves, asked over its loopback channel) or `--deliver inline` (base64 under `--json`); `--open` opens the copy. It reads the cache only (no login).
- feat: **media delivery is a policy.** New `mcp-config.json` keys under `media`: `deliver` (per kind: `inline`, `link` or `tempfile`; by default photos, GIFs, doodles, stickers and voice inline, video and files as a link), `inlineMaxBytes` (5 MB), `allowDeliver` (what a call may ask for; a CRM can forbid `tempfile`), `linkTtl` and `tempfileTtl` (10 minutes), `linkAuth` (`auto`, `bearer` or `capability`), `linkRateLimit` (60 a minute) and `capability.maxClients` / `capability.ttl` (3 client addresses for 15 minutes), each also under `accounts.<ownId>.media`; `ZALO_MCP_MEDIA_DELIVER[_<ownId>]` and `ZALO_MCP_MEDIA_LINK_AUTH[_<ownId>]`. A top-level `trustedProxies` (`ZALO_MCP_TRUSTED_PROXIES`) names the reverse proxies whose `X-Forwarded-For` is believed; none by default. `media.autoOpen` is unset by default: on for stdio, off over HTTP. Decrypted copies live in a private folder and are deleted after `tempfileTtl`, on exit, or by a sweep at the next start.
- feat: **media links**: `/zalo/media/<token>` on the MCP HTTP port (or a `127.0.0.1` listener under stdio) serves a cached file from its encrypted form, one byte range at a time (`206`, `416`; video seek works), with `no-store`, `nosniff`, `no-referrer` and a `default-src 'none'; sandbox` CSP; a type off the media allow-list is a download. `bearer` links also need the server's own `Authorization`; `capability` links off this machine serve at most 3 client addresses each for 15 minutes. 60 requests a minute and 10 unknown tokens a minute per client address, then `429`. Links end on logout or kick, when their chat is hidden, on a rekey and on restart (`410`). The access log masks the token and drops the query. The proxy samples no longer compress `/zalo/media/` and pass the client's address; set `trustedProxies` behind a proxy.
- fix: opening the cache no longer reads every message: the repairs it runs at each open use two new indexes (`type`; `senderId, threadId`). On an encrypted cache of 100,000 messages an open went from 3 s to 10 ms.
- build: **the SQLite driver is now `better-sqlite3-multiple-ciphers` 13.0.3** (an exact pin), a fork of `better-sqlite3` with the same API and the same SQLite build, plus SQLite3 Multiple Ciphers so the message database can be encrypted. It ships prebuilt binaries for Linux (glibc and musl), macOS and Windows on x64 and arm64 and runs no install script, so nothing is compiled on the host.

#### Hidden chats stay hidden in db query and db export

- feat: **`db query` and `db export` (with or without `--plaintext`) leave hidden chats out** unless `--include-hidden` and the hidden-chat PIN (a prompt that does not echo, or `--pin-stdin`; never an argument), checked as `conv hidden` checks it, with the same lockout. Without the PIN they work on a snapshot with every row of those conversations removed (messages, search entries, reactions, row MACs, conversation state, boards, reminders, cloud items), so no SQL reaches them, and an exported file holds no trace of them. When this machine does not know which chats are hidden yet and Zalo cannot be asked, they read nothing. `db backup` keeps them: it is the encrypted restore image, read only through these commands.

#### Export my data (CRM)

- feat: **`POST /zalo/admin/export/<ownId>`** on the admin API (its own credential, never the agent's): builds an export of the account's messages as a job (`GET .../export/<ownId>/<jobId>` for its state, `DELETE` to drop it) and hands it out as an **expiring download link** with the media-link rules (bearer or capability as `media.linkAuth` says, byte ranges, `no-store`, an attachment, `media.linkTtl`). The file is deleted once it has been downloaded whole, when the link expires or is revoked (logout, kick, rekey, a link-policy change, a chat hidden after the export was made), and with the server.
- **Encryption is chosen per export:** `encryption: "password"` (the user's password in the JSON body; scrypt and AES-256-GCM, the parameters in the file's header; never stored or logged) or `"plaintext"` with `confirm: true` (without it: `409`, `confirmationRequired`, as the CLI's `--yes`).
- **Hidden chats are left out** unless `includeHidden: true` with either a **single-use grant** (`POST .../export/<ownId>/hidden-access` returns a secure-page link for the owner and a grant; the owner types the PIN on the engine's page, so it never reaches the CRM; the grant works once, for an export, within 2 minutes) or the **PIN in the JSON body** over https or from this machine (refused over plain http from elsewhere, and in a URL), checked once with the hidden-chat lockout and dropped. Hidden chats in the file are marked in `export_hidden_threads`; the PIN and its hash never are.
- feat: **`db export --password`** (asked twice) / **`--password-stdin`**: the same password-encrypted file from the CLI. Every export (CLI or API) now carries `export_info` and `export_hidden_threads`; with `--include-hidden` the reply says `hiddenChats: "included"` (was `null`). The file format and how to read it are in docs/security.md §7; an import command is a follow-up.

#### Storage quotas and retention

- feat: **storage quotas, the zCloud way.** `quota.account.limit`, a tenant's `quota.tenant.limit` shared by its `quota.tenant.accounts`, `quota.graceDays` (45) and `quota.warnAt` (0.8), set in the runtime policy (or `storage.json`). Over a limit, **caching goes on**: the daemon sends `storage_quota` events (`warn`, `over`, `grace_ending` 7 days and 1 day before, `purged`, `ok`) to the webhook, and `listen` prints them. Only after the grace period does it purge, oldest media first, then the oldest messages with their search entries, reactions and row MACs (`secure_delete`, WAL checkpoint), until usage is at or under the limit. Back under the limit (a raise, a renewal) clears the clock. A tenant on several hosts: each host sums only the accounts it runs; the console reads `/zalo/admin/usage` and pushes per-account caps.
- feat: **retention rules**: `retention.messages` / `retention.media` = `keep` (default) or `<N>d`, `retention.outboxDead` (30d) for dead webhook deliveries, checked every `retention.purgeEvery` (6h); `ZALO_RETENTION_MESSAGES` / `ZALO_RETENTION_MEDIA` (per account too). A purge raises the database's retention floor, so a later `sync` or `msg history` fetch never restores a purged message.
- feat: **`db usage`** (storage, quota state, rules) and **`db purge [--dry-run] [--yes]`** (guarded: exit 2 without either; run by the daemon holding the account when one runs). `account status` (and `zalo_read` `account-status`) shows this machine's storage as `storage`.
- feat: **MCP clients see their storage too** (not every MCP client is an agent): `storage_quota` events reach `zalo_get_messages`, `zalo_wait_for_message` and `GET /events/wait` as system events (`system: true`, `type: "storage_quota"`, `level`, `usedBytes`, `limitBytes`, `purgeAt`, a readable `text`), and **`zalo_profile` `usage`** returns what `db usage` prints.
- A tenant member whose daemon is down is measured at each check the way a daemon measures it (its database read-only with its own keys, from a temporary copy, and its media folder) instead of the figure its daemon last left; when its database does not open, its file sizes. The log says which; nothing in its folder is written.
- The purge is a fourth writer to `zalo.db`, **delete-only**, run only by the process holding `daemon.lock`.

#### `fleet purge` for a timer

- feat: **`fleet purge [accounts...] [--dry-run|--yes]`**, for a systemd timer or cron: for each account on this machine with **no running daemon**, the same purge as `db purge`, under the account's `daemon.lock` (so a stopped account's grace period and age rules still run out); a **running daemon** is left alone while its last check is within `retention.purgeEvery` × 2, and asked over its channel to run it when it is behind. Guarded (exit 2 without `--yes`). `fleet generate` now also writes `zalo-mcp-purge.service` and `zalo-mcp-purge.timer` (hourly, random minute, `Persistent=true`); samples in `docs/config-samples/systemd/`. Each pass records `lastPass` in `quota-state.json`.

#### Runtime policy and the admin API

- feat: **change policy while the server runs.** `confirmMode`, `hiddenChats`, `allowPinArgument`, `approval.*`, media delivery and links (`media.*` but `downloadDir`), `webhook`, `webhookBatchSize`, `webhookMaxAge`, and the coming `quota.*` / `retention.*` can be set in a **runtime policy**: a sealed, revisioned file per account (`<accountDir>/policy.json`) and per tenant (`<configDir>/tenants/<tenantId>.json`, for the accounts it lists), above the files and the environment, read on every tool call. A change counts on the next call: a link-auth change revokes the outstanding media links, a webhook change moves the delivery. Keys read only at start (port, bind address, `publicUrl`, TLS, OAuth, the key provider) and secrets are refused as `restartRequired`. `.env` stays for start-up settings.
- feat: **the admin API** on the MCP HTTP server: `GET|PUT|PATCH /zalo/admin/policy[/<ownId>|/tenants/<id>]` and `GET /zalo/admin/usage`, with `If-Match: "<rev>"` (412 on a stale rev) and `ETag`. It takes **its own credential**: an admin token (`zalo-agent policy token --rotate`, only its hash kept, sealed; or `ZALO_MCP_ADMIN_TOKEN_FILE` / `admin.tokenFile`) or a client certificate (`ZALO_MCP_ADMIN_CLIENT_CA` / `admin.clientCa`, mTLS). The agent's bearer and OAuth tokens are refused there, so an agent can never change its own limits. With no admin credential the API does not exist.
- feat: **`zalo-agent policy get|set|unset [--tenant <id>] [--if-match <rev>]`** and **`policy token [--rotate]`**: through the running daemon (applied at once) or into the file. A config-management tool can also drop the file as plain JSON: the daemon checks and seals it, and keeps the last good policy when it does not validate (`policy.json.rejected`). Every change and refusal is in `<configDir>/policy-audit.log` (keys and revs, never a value or a credential). A daemon refuses to start on a policy file it cannot use.

#### Restoring history from the phone

- feat: **a restore runs the way Zalo runs it**: the whole history in one run, conversations asked in waves and released one at a time, a dropped connection resumed (up to three times), a conversation the phone cannot serve skipped alone, what an earlier run settled not asked again (`--full-resync` asks for everything), Ctrl+C that keeps what arrived. A restore that could not save everything ends as partial, never as success — [`096308b`](https://github.com/ardennguyen/zalo-agent-cli/commit/096308b), [`f663bdc`](https://github.com/ardennguyen/zalo-agent-cli/commit/f663bdc), [`7d9838c`](https://github.com/ardennguyen/zalo-agent-cli/commit/7d9838c)
- fix: **a "no" on the phone is a no**: a declined restore prompt fails the run and records nothing as restored — [`47e4360`](https://github.com/ardennguyen/zalo-agent-cli/commit/47e4360)
- fix: queue items are acknowledged only after they are written, and sessions a stopped run left open are released at the next start — [`6f2cb70`](https://github.com/ardennguyen/zalo-agent-cli/commit/6f2cb70), [`f184097`](https://github.com/ardennguyen/zalo-agent-cli/commit/f184097)
- feat: the daemon replays what happened while it was away (group and friend events, unread marks and pins set on another device) on every connect — [`114c9e7`](https://github.com/ardennguyen/zalo-agent-cli/commit/114c9e7), [`392ea32`](https://github.com/ardennguyen/zalo-agent-cli/commit/392ea32)
- feat: **`msg search`** searches the local cache the way Zalo does: accents and case ignored, indexed — [`99e17aa`](https://github.com/ardennguyen/zalo-agent-cli/commit/99e17aa)
- fix: restore and media downloads use the account's own proxy, User-Agent and the expected Referer, and a restore stops before asking the phone when the server has sync turned off for the account — [`238d6eb`](https://github.com/ardennguyen/zalo-agent-cli/commit/238d6eb)
- fix: **a proxied account can log in again**, and a restore no longer hides messages it could not save — [`e575e90`](https://github.com/ardennguyen/zalo-agent-cli/commit/e575e90)

#### Media

- feat: **attachments download two at a time** (was four), because a burst is what the CDN answers with 403 and 429. **`sync` and `sync-media` take `--media-limit <n>`** to cap one run; what it leaves out stays pending and the run says how many — [`530060c`](https://github.com/ardennguyen/zalo-agent-cli/commit/530060c)
- fix: **a photo Zalo serves as JPEG XL is saved as a JPEG.** The download asks for the photo's JPEG twin, so `zalo_view_media` and the media folder hold a `.jpg` that viewers and models can open — [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- fix: **a photo with only an HD or a thumbnail link is downloaded.** It counted as having an attachment but was never fetched, so it stayed without a local file through every sync — [`ade58b8`](https://github.com/ardennguyen/zalo-agent-cli/commit/ade58b8)
- feat: **`msg send-video` takes a local file**: the video goes up in chunks (on the running daemon's socket when one is up), a local `--thumb` image goes up as a photo, and it arrives as a video, as Zalo sends one
- fix: **a GIF larger than 512 KB goes up in chunks** of 512000 bytes, as Zalo expects; it was sent whole in one request

#### zCloud

- feat: **a cloud item pushed live (cmd 620) reaches the zCloud index at once**, in `listen` and `mcp start`, as Zalo applies it: an add is recorded, a removal deletes the items it names, a cleared conversation drops its older items, and a removal that overtook its add cancels that add for an hour. A `reset_cloud` entry starts the forced walk from the top (after a first `sync-cloud`, at most once in 30 minutes) instead of emptying the index. A push never moves the walk's saved place, and cmd 620 is no longer noted as unknown
- feat: the zCloud index is **applied, not only read**: removals and cleared conversations are followed, a walk resumes from where it stopped, the server's "verify" notice is answered, and Zalo's retry rules are used — [`2744631`](https://github.com/ardennguyen/zalo-agent-cli/commit/2744631)
- feat: `sync` reads the zCloud plan first; an account with no zCloud skips the cloud stage and says so; media that is gone from the CDN says whether the cloud lists it — [`bfc919f`](https://github.com/ardennguyen/zalo-agent-cli/commit/bfc919f)
- feat: **`cloud ls` and `cloud plan`** report what the index holds and what a cleanup would cover and free. They delete nothing — [`b0f3648`](https://github.com/ardennguyen/zalo-agent-cli/commit/b0f3648)
- feat: **`cloud apply`** deletes what `cloud plan` lists, the way Zalo deletes a cloud item: the chat message behind each item, for this account on every device, with no undo. It asks first (`--yes`, `--dry-run`, exit 2 without either)
- feat: **`cloud get <noiseId> -o <file>`** downloads one item as Zalo opens it. An encrypted item opens with the account's cloud key, given at run time on standard input or a hidden prompt and never stored
- feat: `sync --plan` shows the cloud stage running in the daemon when one that runs it is up (`rest→daemon`, `cloudViaDaemon` in `--json`)
- fix: **the cloud walk never runs beside the daemon's own.** With a `listen` or `mcp start` daemon up, `sync`'s cloud stage and `sync-cloud` walk the zCloud queue in the daemon, one at a time with the walk it makes when Zalo says the queue may be stale; beside a daemon that cannot (an older one, or another `sync` holding the account) the walk is skipped and says why, instead of two walkers writing the index at once
- feat: **a forced verify is answered as Zalo expects.** When Zalo asks for one (`forceVerify` or `forceReset` in its cloud notice), the daemon walks the whole queue from the top and then removes what the queue no longer lists, at most once in 30 minutes and only after a first `sync-cloud`; a request to correct the cloud key or audit the local queue is logged and left

#### Everything else Zalo can do

- feat: **`read list|run`** (41 read-only calls) and **`write list|run`** (27 state-changing calls, behind a dry run and a confirmation), also as the MCP tools `zalo_read` and `zalo_write` — [`54b36c9`](https://github.com/ardennguyen/zalo-agent-cli/commit/54b36c9), [`9a98960`](https://github.com/ardennguyen/zalo-agent-cli/commit/9a98960), [`a4603c5`](https://github.com/ardennguyen/zalo-agent-cli/commit/a4603c5)
- feat: **`catalog product <productId>`** shows one product (`prodcatalog/product/view`); it needs a zBusiness catalog
- fix: `friend online` asks as Zalo expects and moves on to the next profile host after an HTTP error, so the 404 is reported only when every host gives one
- `write run blocksharing-update` needs zBusiness Max (`write list` says so); a personal account gets 829
- feat: **`conv read` marks a conversation read as Zalo's "Mark as read" does**: a seen receipt for every cached incoming message after your read position (up to 50, oldest first; end-to-end encrypted ones left out), a reaction-seen receipt when a reaction is unread, and the manual unread mark removed only when it is set. The reply says what the sender sees (`senderReceipt` from your seen-status setting): they see "Seen" unless your seen status is hidden. `conv read --mark-only` removes only the unread mark (the real unread count stays). `zalo_conversation` `read` takes `markOnly` and answers the same JSON
- feat: **`msg seen <threadId> [msgIds...]`** and `zalo_conversation` `seen` mark chosen cached messages seen (or the newest incoming one), without touching the unread mark; Zalo also moves your own read position
- feat: **`friend last-online` follows Zalo's own rules**: when your own online status is hidden it asks nothing and answers `hiddenBy: "you"` (`--ask-anyway` asks regardless), `hiddenBy: "them"` when the user hides theirs, and an Official Account is asked as one (`--oa` skips the lookup). `--cached` answers from the presence pushes a running `listen` or `mcp start` keeps, without a request. `zalo_friend` `last_online` takes `askAnyway`, `cached`, `isOA` and answers the same JSON
- feat: **`profile set` covers `add-by-card` (found through a shared contact card) and `focused-tabs`** (the Focused and Other tabs, written the way Zalo expects). `profile settings` also shows strangers' messages, two-factor and quick messages (read-only), and with `--json` every key Zalo sent that is not mapped, under `other`; `zalo_profile` `settings` answers the same JSON
- feat: **`quick-msg enable|disable`** and `zalo_quick_message` `enable` / `disable` turn quick messages on or off for the account, as Zalo's setting does
- feat: **`conv block-sharing <threadId> on|off`** and `zalo_conversation` `block_sharing`. Needs zBusiness Max
- feat: `listen --events online` prints a user's last-online time as Zalo pushes it (`online_status`), and `--events settings` prints your own settings changed on another device (`settings_changed`). `listen` and `mcp start` keep the last-online times for `friend last-online --cached` whatever `--events` says
- fix: **typing from your own other devices no longer shows as an event**, as in Zalo, and a peer sending a file shows as a `typing` event with `action: "fsending"`
- fix: **`msg typing` and `zalo_conversation` `typing` never tell a stranger you are typing**, as Zalo never does: a 1-1 conversation with someone who is not a friend is refused when the friend list is loaded (the MCP server loads it at start); a one-shot command sends and says it could not check
- docs: `profile active` is this session's presence (active or away), not the online-status privacy setting (`profile set online-status`); `friend online` returns nothing: Zalo answers 404
- feat: **hidden chats stay hidden, as in Zalo.** A hidden conversation is left out of `conv recent`/`pinned`, `msg search`, `msg history`, `listen` output, webhooks and every MCP list, search, history, buffer and wait, unless it is unlocked. The MCP server follows the new `hiddenChats` policy (`exclude` by default; `contentless` passes an event on as `{event, hidden: true}` with no thread id or content; `include` shows everything). On the command line, `--include-hidden` asks for the PIN for that one command (`conv recent`, `msg history`, `listen`), and `listen --hidden-contentless` reports the bare event. The list is kept current from the `hidden_chat` pushes of other devices
- feat: **the hidden-chat PIN never reaches the agent or the logs.** The CLI asks for it at a prompt that does not echo (or reads `--pin-stdin`); the MCP server hands out a one-time **secure input page** (`/zalo/secure/<token>`, on the `--http` port or a local listener under stdio) where the owner types it, and the call is repeated with its `ticket`. A client that declares URL-mode elicitation is sent the page directly. The PIN is checked in memory against Zalo's hash, never stored, and 6 wrong PINs start a growing back-off. `conv hidden` and `zalo_conversation` `hidden` give only the count without the PIN; `unhide` needs the PIN; `hide` needs a PIN set; `hidden-pin` asks the current PIN and the new one twice. New `mcp-config.json` keys `hiddenChats`, `allowPinArgument` (default false: a PIN input lands in the client's logs) with `ZALO_MCP_HIDDEN_CHATS` and `ZALO_MCP_ALLOW_PIN_ARGUMENT` (each also `_<ownId>`); the page's links use `publicUrl` (below)
- feat: **one public address for the whole server, `publicUrl`.** `--public-url <url>` on `mcp start` (and on `login` and `account login`), `ZALO_MCP_PUBLIC_URL[_<ownId>]`, or `publicUrl` in `mcp-config.json` (top level or an account's block), highest first in that order, is what the MCP endpoint, the OAuth issuer metadata and every link the server hands out are built from: the one-time secure page `/zalo/secure/<token>` and the QR login page. It must be `https` (`http` only on `localhost`, `127.0.0.1` and `[::1]`), may carry a base path for a proxy that strips a prefix (`https://zalo.example.com/a/<ownId>`), and has no query or fragment; a value that breaks a rule stops `mcp start --http` (and `login`) with a message saying why. Links are never built from a request's `Host` header: without `publicUrl` they use the server's own address, and only the OAuth metadata still infers its origin from the request, as before. The secure page's form now posts to its own path relatively, so it works under a base path.
- feat: **the QR login page at a one-time link.** `login --public-url https://zalo.example.com` prints `https://zalo.example.com/zalo/qr/<token>` (the image at `.../qr.png`) instead of a localhost address, served on the QR port for a reverse proxy that routes `/zalo/qr/` there (the internet proxy samples do). The token is 128 random bits, lives while a code is on screen and ends with the login; every answer is `no-store` with a CSP that allows only the page's own image, style, script and polls, `X-Frame-Options: DENY`, no referrer and `nosniff`, and the token is masked in the MCP request log. The MCP HTTP server mounts the same route ahead of the bearer check. Without a public URL, `login` serves `http://localhost:18927/qr` exactly as before (now with the same headers).
- feat: **`confirmMode: "human"` works over the stateless HTTP transport** (the CRM / SaaS case): the question becomes a one-time approve page whose link is in the reply (`confirmationRequired`, `secureUrl`, `ticketExpiresAt`, `retryWith.ticket`); once approved, the repeated call with `ticket` goes ahead, once. Every guarded tool takes `ticket`. Under stdio a client with form elicitation is asked as before, and one with only URL elicitation is sent the page
- feat: **an approve page can ask for something only the person has**, so an agent that can open the link it relays cannot approve its own action: `approval.secret` (`ZALO_MCP_APPROVAL_SECRET[_<ownId>]`) is `pin` (the hidden-chat PIN, with its lockout), `password` (an approver password set with the new **`mcp approver set`**, typed at a hidden prompt or piped with `--stdin`, kept only as a salted scrypt hash; `mcp approver status`/`remove`), `none` (a click approves: weaker), or `auto` (default: the approver password when one is set and the link travels through the agent). The reply says `approverSecret: true|false`, and `mcp start` warns once when `confirmMode` is `human` and the link reaches the agent with no secret. Six wrong secrets start the PIN's back-off
- feat: **`approval.deliver` keeps the link away from the agent** (`ZALO_MCP_APPROVAL_DELIVER[_<ownId>]`): `result` (default: the link is in the tool result), `webhook` (the link is POSTed to the MCP webhook as `{event: "approval_requested", accountId, kind, action, wouldDo, target, secureUrl, expiresAt, approverSecret}`, queued and signed like every other webhook event, for a CRM's approval UI; the tool result carries only `confirmationRequired` or `pinRequired`, `approvalPending: true`, `ticket`, `ticketExpiresAt` and `deliveredTo: "webhook"`, and that ticket is a separate claim token from which the link cannot be rebuilt), or `both`. Approve and PIN pages both follow it. With URL-mode elicitation the link goes only through the client's own prompt, and the tool result never carries it, even when the page is left unanswered
- fix: **a wrong hidden-chat PIN is refused even when no conversation is hidden.** `conv hidden --pin-stdin` with a wrong PIN printed the empty list and exited 0; with a PIN set, the PIN is now checked whatever the list holds (exit 1, counted toward the lockout), and `zalo_conversation` `hidden` asks for it the same way
- feat: **`conv archived`, `conv muted` and `read run` leave hidden chats out** (`--include-hidden` with the PIN shows them; a `read run` naming a hidden chat exits 2), and so do `zalo_conversation` `archived`/`muted` under the `hiddenChats` policy, as `zalo_read` already did
- Surface: 321 CLI commands (227 personal, 94 official: 70 `oa` + 18 `zbs` + 6 `social`) in 24 command groups, 37 MCP tools.

#### Official Account: rebuilt on Zalo's current OA docs (breaking)

Every `oa` request was checked against Zalo's current Official Account docs and rebuilt where it differed.

- fix: **the webhook signature is checked as Zalo's docs define it**: `X-ZEvent-Signature` is `sha256(app_id + body + timestamp + OA secret key)` in hex, a plain SHA-256 over the raw body, not the HMAC-SHA256 of the body the listener computed before, which rejected every genuine event when a secret was set. Compared in constant time. `oa init --oa-secret <key>` checks it in the wizard's listener too.
- fix: **the endpoints are the documented ones**: uploads, tags and article create called `v3.0` paths the docs do not have (one under the wrong name); they are on the documented `v2.0` paths now. A call to a missing endpoint reads `HTTP 404 (no such endpoint)` (`http_<status>`), not a JSON parse error.
- fix: **replies are read by the docs' field names**: `oa whoami` shows `is_verified`, `oa_type`, `cate_name`, `package_name` and `package_valid_through_date`; `follow`/`unfollow` events name the user by `follower.id`; `oa tag list` reads the documented list of tag names; `oa follower update` sends `shared_info`.
- fix: **errors say what they mean.** A Zalo error prints `OA API error <code>: <Zalo's message> (<the meaning from Zalo's OA or ZBS error table>). <What to do>` (`ZBS API error …` for a ZBS endpoint) and exits 1.
- fix: **long ids come back exact**: an integer too large for a JavaScript number in a reply (Zalo types product, beneficiary and ZCA ids as `long`) is kept as its digits, a string, instead of being rounded. The token reply's lifetime is read as `expires_in` or `expire_in` (the docs use both).
- fix: **`oa listen` and `oa init` accept the events whose body has no `app_id`** (`extension_purchased`, `change_template_quality`, `change_oa_daily_quota`): their signature is checked with the app's own id (`oa listen --app-id`, else the saved one) instead of being refused with 401, which would have made Zalo redeliver and in the end disable the webhook. Events the OA sent or acted on name the user (`recipient.id`), not the OA; group membership, tag and call-consent events name their users.
- **Breaking:** **domain verification serves what Zalo gives, unchanged**: `oa listen --verify-file <path>` (the HTML file downloaded from the app's "Xác thực domain" page, at its own name) or `--verify-meta '<meta …>'` (the tag Zalo shows, in the home page's head); `oa init` takes the same two. `--verify-domain <code>` and `--verify-code <code>` are gone: they served a page made up from the code, which Zalo's docs never describe.
- feat: **`social`, Zalo's Social API**: a Zalo user logs in to your app (`social login`: OAuth v4 with PKCE and `state`, optional DPoP that binds the tokens to a key pair) and the app reads their app-scoped ID, name and avatar (`social me`); `setup`, `refresh` (serialized; the login lasts at most 30 days), `status`, `logout`. Each login is stored per `--profile`, apart from the personal account and the OA.
- feat: **`appsecret_proof` is sent** with every OA and ZBS request made with the stored token (hex HMAC-SHA256 of the access token keyed with the app secret, as Zalo's own SDKs build it), so an app with that check turned on no longer fails with -242 / -1241.
- fix: **every bank in Zalo's BIN list can be named** in `bank add`, `msg send-bank` and `msg send-qr-transfer`: LPBank (LienVietPostBank, 970449), Citibank, Cathay United, Liobank, BNP Paribas and KEB Hana (HCM and HN branches) were missing, and each short name in that list now resolves. Error -230 says what counts as a user's interaction with the OA, per Zalo's docs.
- fix: JSON arguments and options are read one way in every `oa`/`zbs` command: inline JSON, `@file`, or a file path. Birth dates go out as `dd/MM/yyyy` (`1/2/1999` → `01/02/1999`). `zbs template create|update` no longer refuses param types past the docs' list (their own example uses 18 and 19), and a three-emotion rating may hold 3 items.
- fix: **login follows OAuth v4 with PKCE**: a fresh `code_verifier`, `code_challenge` and `state` in the permission URL, `code_verifier` on the exchange (no undocumented `redirect_uri` in the token body), a callback that refuses a foreign `state`, binds `127.0.0.1` and HTML-escapes what it reflects, a timer cleared on success (the process exits at once), and the browser opening on Windows. `oa login` saves `expiresAt`.
- fix: **refresh is single use, so it is serialized.** `oa refresh` (and the automatic refresh) runs under a file lock, re-reads the stored token inside it and saves the new pair before anything uses it. An expired token (`-216`/`-220`, ZBS `-124`) is refreshed once and the call retried once.
- feat: **the official commands over MCP: `zalo_official`.** It runs an `oa`, `zbs` or `social` command by its CLI name (`command: "oa msg text"`, `args`, `options` by flag name), as the CLI runs it, on the official logins and never the personal account; with no `command` it lists every command with its arguments and options. Guarded commands take `confirm` / `dryRun` / `ticket` through the deployment's confirm mode. `oa login`, `oa setup`, `oa init`, `oa listen`, `social setup` and `social login` stay on the CLI: they take a secret, open a browser login or run a server.
- feat: `oa listen` reads the OA secret key from **`ZALO_OA_SECRET`** when `--secret` is not given, so a long-running listener keeps it out of the process list. The hint for errors -242 and ZBS -1241 now points to `oa login --secret` or `oa init`.
- fix: documented limits are checked before anything is sent (text ≤ 2000, upload types and sizes, page sizes); `hub.challenge` is described as the listener's own convenience, not part of Zalo's webhook.
- feat: **every documented OA function**: `oa msg gif|sticker|request-info|react|anonymous|user-quota`, `--quote` on `oa msg text`, `--file` (upload, then send) on image/gif/file; `oa upload gif`; `oa conv --all`; `oa quota`; `oa follower list` filters and `--all`, `oa follower update` with named `shared_info` flags, `--alias`, `--external-id`, `delete-info`, `custom-info`, `custom-update`; `oa userfield list|create|update|delete`; `oa form get` (Zalo Ads forms); `oa purchase create-order|confirm-order`; `oa article verify|update|remove|video-upload|video-status` and `list --type video`, with `create`/`update` waiting for the article id; `oa group …` (19 commands for GMF group chats); `oa call consent-request|consent-check|outbound|inbound|mcc-info`; and every documented webhook event name in `oa listen` (79, OA and ZBS).
- **Breaking:** **removed `oa store …`** (Zalo Shop is not in Zalo's current OA docs), **`oa menu`** (no documented API: the menu is set in the OA's management page) and **`oa msg list`** (the list template exists only on the v2 message API, which Zalo shut down).
- **Breaking:** **`oa msg` sends consultation (CS) messages only.** Zalo stopped transaction and promotion messages on the OA API on 01/03/2026 in favor of ZBS Template Message, so `-m, --msg-type transaction|promotion` is gone: send them with `zbs send` / `zbs uid`. **`oa msg status`** (it read ZBS phone-message status) is replaced by `zbs status`.
- **Breaking:** **options renamed to the docs' names**: `oa msg image --url`/`--attachment-id` (were `--image-url`/`--image-id`), `oa msg file --token` (was a positional argument), `oa follower update <user-id>` with named flags or `--data <json>` (was a positional JSON).
- **Breaking:** **destructive and paying `oa` commands need `--yes`**: `oa follower delete-info`, `oa userfield delete`, `oa tag remove`, `oa purchase confirm-order`, `oa call consent-request` (440 VND a request), `oa article remove`, `oa group remove-members`, `oa group delete`. Without it they exit 2 and send nothing; `--dry-run` says what they would do.

#### ZBS Template Message: the new `zbs` group

- feat: **`zbs …`**, 18 commands for ZBS Template Message, on the OA's own token (`oa login` once; `--oa-id` picks the OA): `zbs template list|detail|sample|create|update|rating|quick-reply` (create and update checked locally against Zalo's template rules first), `zbs upload-image`, `zbs send <phone> <template-id> <data-json>` (plain, `--hash-phone`, `--dev` development mode, `--rsa` with the OA's RSA key, `--sending-mode 3`), `zbs rsa-key create|get`, `zbs journey token|check|send`, `zbs uid` (template messages by user id), `zbs status`, `zbs quota`, `zbs quality`. Errors carry the meaning from the ZBS error table. Each area needs a permission the OA grants the app (manage message templates; send by phone number; send messages), listed in `oa-command-reference.md`.

#### Names: the owner's alias first, everywhere

- feat: **every output names a person by the alias the account owner set for them**, as Zalo does, then their Zalo name, then their display name, then the uid (Zalo's order). This covers `listen` lines, JSONL and webhooks, the MCP buffer, notifier, wait results and every `zalo_*` reply, `msg history`/`msg search`, `conv list`, `friend` and `group` commands, mentions, quoted messages (`replyTo`), reactions, typing and group events. The existing name field carries the value (`senderName`, `dName`, `displayName`, `dpn`, `inviterName`); **`senderAlias`/`alias`** and **`senderZaloName`/`zaloName`** are added beside it with the raw values. **Changed meaning:** `senderName` in replies used to be the name a message carried; that name is now `senderZaloName`, and `senderName` is alias first (`senderDisplayName`/`senderDisplayNameSource` are unchanged, plus the sources `phonebook` and `display`). Stored rows are not rewritten; a 1-1 is titled by the alias when shown, a group never is.
- feat: **alias changes reach a running daemon within seconds.** `listen` and `mcp start` read the alias list at start, again after Zalo's `alias` control (an alias set, changed or removed on any device; logged as `aliases: N changed`) and every 30 minutes; they keep the snapshot in `zalo.db` (`user_aliases`, carried by `db export`) for one-shot commands, and retitle the stored 1-1s whose alias changed. A `profile` control (`update`: the account's own name changed elsewhere) rereads the account's name. Both controls, and the 602 `profile/online_status` that `last-online` reads, are no longer noted in `unknown-acts.json`.
- fix: **a direct message no longer costs a full alias-list read.** The live identity refresh used to page the whole alias list for every incoming 1-1 message; it now uses the daemon's snapshot and asks nothing for an aliased peer.
- feat: `listen`'s human lines name the sender of an incoming message (`← [GR] [threadId] Minh Sales: text`), the friend-request sender, the typer, the reactor (`by Name (uid)`) and a group event's members; `group members` prints the alias beside each uid and `group history` the sender's name.

#### Leaving a group deletes its local history, as Zalo does (breaking)

- feat: **when the account leaves a group, is removed or blocked from it, or the group is disbanded, the group's local history is deleted at once** — messages (with their search entries and row MACs; `secure_delete` zeroes the pages), reactions, pins and notes, reminders, the cloud index, the conversation state and the downloaded media no other conversation points at; media and export links into it are revoked. The purge runs in bounded chunks that hand the event loop back. A delete marker stays, so a phone restore, `msg history`, the offline catch-up or a cloud pull never brings older messages back. **Breaking:** 2.x and earlier releases kept a left group's history and only flagged it.
- feat: **`groups.onLeave: "keep"`** keeps the history instead: the group stays readable and is listed flagged (`gone: true`, `leftAt`, `goneReason`: `leave`, `removed`, `blocked`, `disbanded`) in `conv recent`, `zalo_list_conversations`, `zalo_list_threads` and `zalo_search_threads`, and sends to it are refused with the reason. Set in `storage.json` (`groups.onLeave`, `accounts.<ownId>.groups.onLeave`), `ZALO_GROUPS_ON_LEAVE[_<ownId>]`, or the runtime policy (live, tenant < user < account; read at each exit). Switching keep -> purge purges the kept groups on the next quota/retention pass (or `fleet purge`); purge -> keep changes later exits only, and `policy set` / the admin API say so (`notes`). Default `purge`.
- feat: **`group leave` / `group disperse` (and `zalo_group` `leave` / `disperse`) act on the local copy on Zalo's success, with no listener running**, still behind `--yes` / `confirmMode`; their reply adds `localHistory`.
- feat: **a disbanded group is detected** from group info: listed in `removedsGroup`, or answered 161 / not-a-member when asked alone (`group info`, `group members`, `zalo_group` `info`, `zalo_get_group_members`, the MCP thread-name cache, `sync`'s group fetch).
- feat: **leaving a group you own, as Zalo asks.** `group leave` / `zalo_group` `leave` read the group first; the owner of a group with other members must name the next owner (`--new-owner <userId>` / `newOwner`: ownership is handed over, then the account leaves) or let Zalo give it to a random member (`--random-owner` / `randomOwner: true`). Without either, or with a new owner who is not a member, nothing is sent. Members, deputies and an owner alone in the group leave as before. The confirmation names the hand-over.
- fix: **`group disperse` / `zalo_group` `disperse` are the owner's.** Disbanding deletes the group for every member, so the group is read first and a deputy or member is refused before anything is sent (it used to reach Zalo and fail there). The confirmation says how many other members lose it.
- feat: **mutual groups, as Zalo's "Nhóm chung (N)".** `friend info` / `friend find` and `zalo_lookup_user` add `mutualGroups: {count, groups: [{groupId, name}]}` for friends and strangers alike (from the profile's extra fields); `friend common-groups` / `zalo_friend` `common_groups` add a count and each group's name per user. Groups in hidden chats are left out, as Zalo leaves them out.
- fix: **a group another member disbands is reported as `disbanded`, and being removed as `removed`, no longer `left`.** Zalo sends a disband, a removal and your own leave alike as a `leave` naming the account, with no `leaveType`. The keys in the control's `extraData` tell them apart, live and when recovered after a park: `prjName` is a disband (the account's own too: a disbanded group is gone for everyone, which a leave is not), `featureId` is the account's own leave, and neither, done by someone else, is a removal. Who did it is not the signal for a disband: a disband recovered from the offline queue names the account itself. A `leaveType` in `extraData`, if Zalo ever sends one, still wins. The log line `[groups] our leave of …` keeps the control's key names and who did it (the account, the creator or someone else), never ids or values.
- feat: each exit is a **`group_gone`** event (reason, `leftAt`, mode, purged counts) to `listen`'s output, JSONL and webhook and to the MCP webhook and live buffer. It replaces `thread_gone`.
- fix: while a group is gone, its later group events are ignored until a `join` naming the account (Zalo's own rule): a late or replayed control no longer brings a left group back. The thread-name cache drops a purged group.
- fix: **a disband `mcp start` finds while it builds its thread-name cache at start-up now reaches the webhook and the live buffer.** The group was purged, but its `group_gone` event was dropped because the event route was not set up yet; exits found before the route is ready are now held (at most 200) and emitted, in order, once it is.

#### Deployment: the generated VPS fleet starts as written

- fix: **the files `fleet generate` writes now run on a stock Linux VPS.** `common.env` no longer sets `ZALO_DATA_DIR`/`ZALO_MEDIA_DIR`: they pointed outside the unit's `ReadWritePaths` (the daemon could not write its database), and a command run by hand never reads `common.env`, so it used another tree. Machine paths now go in the service user's `~/.zalo-agent-cli/.env` (the new `home.env`), which the units and every command read, and the units' `ReadWritePaths` hold the config dir plus the data or media dir that run of `generate` uses (the global `--data-dir`/`--media-dir`, or `ZALO_DATA_DIR`/`ZALO_MEDIA_DIR`). The default no longer names `/var/lib/zalo-media`, a folder that does not exist on a new host (the unit failed with 226/NAMESPACE).
- feat: **a key provider, wired:** `fleet generate --provider passphrase|systemd-creds|kms|none` (default `passphrase`) writes `storage.json` and, for the passphrase, `credentials.conf`: a drop-in with `LoadCredentialEncrypted=zalo-storage-passphrase:/etc/zalo-mcp/storage-passphrase.cred` for `zalo-mcp@.service`, the purge and the backup units. systemd decrypts it into `$CREDENTIALS_DIRECTORY`, where the provider reads it with no setting. This works for `User=zalo` on systemd 250 and later (Ubuntu 24.04 ships 255); the `systemd-creds` provider would need `"user": true` and systemd 256 (`storage/linux-server.json` now says so; new `storage/linux-vps-passphrase.json`).
- fix: **`fleet start|stop|restart` drive systemd** for an account its `zalo-mcp@<id>` unit runs (loaded and active, failed or enabled; `ZALO_FLEET_SUPERVISOR` decides for every account when set): `systemctl start|stop|restart`, instead of a daemon spawned beside the unit (it raced the unit for `daemon.lock` until the unit hit its start limit) or a stop that `Restart=always` undid 15 s later. `--json` gives each account's `supervisor`; a refused `systemctl` is a failure (exit 1) that prints the `sudo systemctl` line. `fleet status` with no registry on a fleet host says to run it as the service user.
- fix: **`fleet generate --domain`** writes each account's `ZALO_MCP_PUBLIC_URL=https://<domain>/a/<id>` (the one-time pages, media and approval links pointed at 127.0.0.1) and `ZALO_MCP_TRUSTED_PROXIES=127.0.0.1` in `common.env`, and its Caddyfile routes `/zalo/qr/*` to the login's QR port.
- feat: **an account added by QR through the fleet controller gets its public URL.** `fleet serve --domain <host>` (or **`ZALO_FLEET_DOMAIN`**, set in use case d's `common.env`) writes `ZALO_MCP_PUBLIC_URL=https://<host>/a/<id>` into the new account's env file, as `fleet generate --domain` does, and `ZALO_MCP_TRUSTED_PROXIES=127.0.0.1` too when the controller's environment and config trust no proxy (it warns at start); the `done` event carries `publicUrl`. Before, the URL had to be added by hand.
- fix: **a per-tenant KMS key now opens in every process, not only the account's daemon.** `ZALO_KMS_KEY` in an account env file reached the daemon only, so `za`, the purge and the backup units asked the machine's default key and could not open a keyring wrapped under a tenant's key. A keyring is now always unwrapped (and rekeyed) with the KMS key it records, whatever the default or `ZALO_KMS_KEY` says; and **`storage.json` takes a provider section per account** (`accounts.<ownId>.kms.key`), which beats the top level and the environment for that account and is read by every command. `account security provider kms <ownId> --key <id>` writes the key there and no longer changes the default. Use case e's samples put each tenant key in `storage.json` (its account env files are now as generated); its README's step said `--account <id>` without the argument, which moves every account.
- **Breaking (samples):** every proxy sample and the generated Caddyfile answer **404 for `/zalo/admin/*`**, with `/metrics` and `/status`: reach the admin API on loopback, over an SSH tunnel or a VPN, or through a separate admin host.
- feat: **`fleet generate [accounts...]`**, `--etc-dir`, `--backup-dir`, `--provider`, and the install steps printed with the paths it used (`--json`: `install`). It also writes `zalo-fleet-check.service`/`.timer` (`fleet status --check` every 5 minutes; add `OnFailure=` to be told), `zalo-backup.service`/`.timer` (nightly: `db backup` and `keyring.json` per account, then the config dir without databases, media and runtime files; 14 days kept), `za` (runs the CLI as the service user through `systemd-run`, with the units' home, `common.env` and credential), the polkit rule, and `zalo-policy-audit.logrotate` (`policy-audit.log` was never rotated). `common.env` sets `ZALO_FLEET_SUPERVISOR=systemd`, `ZALO_LOG_LEVEL=info` and `ZALO_START_JITTER=30`; the unit drops its `sleep $RANDOM` start-up delay (one jitter, in the daemon).
- docs: **a complete config set per use case** in `docs/config-samples/use-cases/`: `a-desktop-stdio`, `b-desktop-lan-http` (adds a WinSW service and a launchd agent), `c-vps-few-accounts` (one VPS, the passphrase provider, `za`, timers, Caddy, ufw, journald; with `MIGRATE.md` for moving accounts from a Windows 2.5.9 home), `d-crm-backend` (webhooks per account, approvals by webhook, the fleet controller, an admin host for the CRM's address only) and `e-saas-kms` (a KMS key per tenant, a tenant policy drop), each with a README in English and Vietnamese. Every shared file is byte-identical to its building block or to `fleet generate`'s output, and `config-samples.test.js` holds each folder to its full set, its env files to variables the engine reads, and the VPS sets to the rules above. New building blocks: `clients/claude-desktop.json`, `clients/claude-code-http-lan.json`, `clients/admin-policy.sh`, `env/loopback-server.env`; the Python CRM receiver binds `HOST` (default `127.0.0.1`) instead of every interface.
- docs: **the guides follow the use cases.** `docs/deployment.md` starts from the use-case table; §4.2 is the generated unit (one source, no hand-written `zalo-mcp.service`), the passphrase provider through `LoadCredentialEncrypted=` and why the `systemd-creds` provider does not fit `User=zalo` on systemd 255, `za`, and systemd-driven `fleet start|stop|restart`; §4.4 the three timers (the `sync-media --prune` timer is gone: `retention.media`); §4.6 the full backup tree; a new §4.9 on moving an account to another machine; §0 says Zalo keeps one web login per account (a QR login into Zalo in a browser signs the server out; the phone and the Zalo desktop app coexist). `docs/deployment.vi.md` is brought to full parity with it. `security.md` recommends the passphrase provider for a VPS and covers moving an install; `configuration.md` §3.6 lists the new fleet files. Examples that put the token on a command line (`--auth <token>`) or bound every interface (README, INSTALLATION, SKILL.md, deployment §5.4) now use `ZALO_MCP_AUTH_TOKEN`, a LAN address or the VPS set; INSTALLATION no longer says `confirmMode: human` is stdio only.

#### Dependencies

- fix: `undici` 8.12.4 and `zod` 4.6.7, and the MCP SDK's HTTP dependencies (`body-parser`, `hono`, `fast-uri`, `ip-address`, `qs`) updated past their published security advisories; `npm audit --omit=dev` reports none.

#### Event loop

- fix: **`listen` and `mcp start` no longer stall their socket while sealing a 2.x account's media.** The background job that seals media downloaded before 3.0 ran each batch of 50 files in one go on the thread that serves the socket — about 3 s a batch, every 30 s, logged as `event loop was blocked for 3.1s`. It now hands the event loop back every few milliseconds (between files and between 64 KiB chunks of a file; a stop waits for the file in hand), and the rows that point at downloaded files come from a new index (`idx_messages_localpath`) instead of a walk of the whole encrypted table (1.8 s on 436,000 messages, now 25 ms; the retention purge's media query likewise). The index is built once, on the first open after the update (about 2 s on such a database).

#### Exit codes and `--json` output

- **Breaking:** **a command that fails now exits 1; before, most exited 0.** Exit codes: 0 done, 1 failed, 2 confirmation needed, 3 an always-on daemon was kicked, 4 Zalo keeps refusing the saved login (a daemon only with `ZALO_EXIT_ON_SIGNED_OUT=1`; it otherwise stays up `signed_out`). `logout` and `account remove` refused while a daemon holds the account now fail (they warned and exited 0).
- fix: **`--json` always prints one JSON object or array.** Zalo answers many calls with an empty body, and 132 commands printed it as it came: `""`, `null` or `undefined`. They now print `{"success": true, …the command's arguments}` (for example `{"success": true, "userId": "…"}` for `friend block`), and keep any other bare answer under `result`; an answer that is an object or array is printed unchanged, as before. `msg send` no longer fails on an empty answer to a send that went out.
- fix: **a list command answers an empty list, not `{"success": true}`**, when Zalo's answer is empty: `[]` for `friend list`, `friend close` and `msg sticker-list`, and the command's own object with empty lists for `friend online` (`{onlines: []}`), `friend alias-list`, `friend recommendations`, `friend find-phones`, `friend common-groups`, `group members-info`, `group pending`, `group blocked`, `group invite-boxes`, `conv archived` (`{items: []}`), `conv muted` (`{chatEntries: [], groupChatEntries: []}`), `profile avatars`, `reminder responses`, `auto-reply list`, `quick-msg list`, `label list`, `catalog list`, `catalog products` and `bank accounts`
- fix: **commands that printed nothing with `--json` print their result**: `logout` and `account remove` (what was ended and deleted), `account export` (`{exported, ownId, file}`, never the credentials), `conv forget` (the `zalo_conversation` `forget` reply, or the preview with `--dry-run`), `sync-media` (including `--prune` and `--prune-orphans`), `sync-boards`, `sync-reactions` and `sync-cloud` (their stats), and `group list` with no groups (`[]`). `account info` with no active account prints `{"active": null}` (it printed `null`).
- fix: **a partial failure leads with `error`.** `conv read` when the unread mark or the seen receipt fails, and `group settings` when Zalo did not apply a setting, print `{"error": …, …the result}` and exit 1 (with `--json`, `conv read` exited 0 when only the unread mark failed).

#### Complete results: loops run until done

- **Breaking:** **`msg history` no longer scans the socket for a 1-1 conversation by default.** Zalo fetches no 1-1 history from the server; it shows the device's own store. A DM is now answered from the local cache (`note` says so), and the socket's old-message scan runs only with `--scan [n]` (alone: up to 2000 raw messages). `zalo_get_history` takes the same opt-in as `scan`. Before, any DM with fewer than 50 cached messages was scanned.
- **`msg history` and `zalo_get_history` return everything by default.** With no period and no `-n` (MCP: no `limit`) you get every cached message, or for a group with nothing cached (or `--no-cache`) everything Zalo's group message store serves: 50 a request, one request after another, until the store says there is no more. Before: the 50 most recent, and MCP pages capped at 200 (1000 with a period). `-n`/`limit` is a page with no upper cap.
- **`sync-boards` and `sync`'s boards stage cover every conversation** (it was the 200 most recent), at most 3 at a time. Board lists are paged 20 items at a time, as Zalo does, until an empty page (no 10-page cap). Zalo's 221 (too many requests) stops the pass, says how many conversations were left, and the next pass resumes there.
- fix: **`sync-boards -T <thread>` and `zalo_sync` boards with `threadId` fetch exactly that conversation.** They looked for it only among the 200 most recent and skipped an older one.
- **A restore refreshes the name of every non-friend DM peer**, in requests of 500 as Zalo does (it was at most 500 peers in all). Zalo's 221 stops the refresh for that run, the result says how many were left (`nameRefresh`), and the refused ids are parked for an hour (or until the server's `nextTs`). `ZALO_SYNC_NAME_REFRESH_MAX` is now an opt-in cap; unset means all.
- **Paged reads stop where Zalo stops, not at a page count:** `sync-reactions` (was 20 pages), the zCloud walk of `sync-cloud`, `sync` and `zalo_sync` `cloud` (was 500 pages on the CLI and 50 through MCP; now the same everywhere), the daemon's own cloud walks on cmd 621 (was 20, or 500 when forced; the 30-minute pace stays), the offline-queue catch-up (was 20 pages), the login control-queue read (was 20/40 pages) and the action-list pull. A server cursor that stops moving ends the loop and is reported (`stalled`, stage `partial`). `-p/--pages` stays as an opt-in bound.
- **The queue-overflow repair reads every group and every message back to the loss**, in batches of 50 groups (Zalo's own batch), instead of 50 groups and 200 messages each.
- **`sync-media` and `zalo_sync` `media` consider every message still missing its file** (it was the 500 most recent); `-n` bounds it.
- **`cloud plan`, `cloud apply` and `zalo_cloud` `plan`/`apply` cover every match** (it was 200, at most 2000). `apply` works as Zalo does: pages of 60 items, one delete per message, sequentially, conversation by conversation; a conversation stops at its first failure, including in later pages (`stoppedConversations`). The dry run and the confirmation show the full count and total size.

### Usage notices

- **Breaking, MCP clients and webhook receivers:** read `msgId` (not `id` or `messageId`) and `userId` (not `uid`); send `threadType` as `"dm"` or `"group"` (a number is refused); call `zalo_view_media` with `msgId` and `zalo_delete_message` with `senderId`. The CLI is unchanged (`-t 0|1`).
- **Breaking, programs reading ids:** every id in `--json` output, `listen` events and MCP replies is a string, small ones too (a `reminderId` of 9 is `"9"`). Compare and store ids as strings.
- **MCP cursors are large numbers now** (they start at the clock). A client that stores a cursor needs no change; one that assumed a small counter from 1 should not.
- **Breaking, wait clients:** `GET /events/wait`, `zalo_wait_for_message` and `mcp wait` return every message already waiting in `messages` (`cursor` is the last one's). A client that read only `message` and went on from `cursor` must read `messages`, or send `limit` 1 for the old one-message reply. **Lists are whole by default:** a script that relied on a default page or cap (`conv recent` 20, `msg search` 20, `db query` 1000 rows, `zalo_get_messages` 20, …) now gets everything; pass the limit it wants.
- **Breaking, scripts:** a failed command exits 1 (most exited 0), so a script that ran on after a failure now stops where `set -e` or `&&` is used. With `--json`, test the exit code or `.error`; stdout is always one object or array.
- **The engine is new.** Nothing to change in how you run the CLI, the MCP server or the wrapper. If something Zalo used to accept is now refused, report it with the command and the error.
- **`ZALO_QR_FLOW=legacy` is refused.** Remove it from your environment or `.env`; the official QR login is the only one.
- **MCP labels:** `zalo_label` `assign` / `unassign` take an optional `threadType`. A label an earlier version put on a group did not show in Zalo; assign it again to make it show.
- **Logging in** follows the official sequence; on an account with a trusted device you scan two QR codes in turn. The CLI shows in the phone's linked-device list, and each QR login adds an entry there and logs the older ones out; the offline queue survives a re-login because the device id is kept (a login after `logout`, which deletes the saved login, gets a new one). `logout` keeps the companion identity (`trusted-device.json`) for the next login; `logout --purge` and `account remove` delete it. **Zalo keeps one web login per account:** a QR login into Zalo in a browser elsewhere signs this one out, so use the phone or the Zalo desktop app beside a server, not a browser.
- **`logout`** signs the device out at Zalo. Use `--keep-session` for the old behavior.
- **Node.js 22.19 or later:** `engines` now says `>=22.19.0` (it said `>=22`; the dependencies already needed 22.19).
- **Scripts that run destructive commands** (`msg undo`, `group leave`, `logout`, …) add `--yes`; without it they exit 2 and nothing is sent. **MCP agents** now get a refusal from `zalo_undo`, `zalo_delete_message`, `zalo_reminder` `remove` and the other guarded actions until they send `confirm: true`; a backend that confirms nothing itself can set `confirmMode` to `off`.
- **A kicked on-demand daemon yields** (`YIELDED`): close the other session, then `zalo-agent presence resume --yes`. An always-on daemon exits with code 3 and is not restarted by the shipped systemd unit. **A refused login leaves the daemon up `signed_out`** (`SIGNED_OUT`): add the account again by QR (`login`, or the fleet controller's QR add); `ZALO_EXIT_ON_SIGNED_OUT=1` restores exit 4. Zalo keeps one web login per account, so a QR login into Zalo in a browser elsewhere is the usual cause: use the phone or the Zalo desktop app beside the server.
- `sync` and `sync-media` fetch two files at a time; pass `-c <n>` for more, or `--media-limit <n>` to stop a run early.
- `friend close` is retired by Zalo, and Zalo currently answers `friend online` with a 404; both say so.
- **Breaking, programs reading `conv read --json` or `zalo_conversation` `read`:** the reply is now `{success, threadId, threadType, markOnly, seen: {sent, msgIds, …}, reactions, unreadMark: {wasSet, removed}, senderReceipt, note}` on both surfaces (it was `seen.ok`/`seen.msgId` in the CLI and `seenMsgId`/`unreadMarkCleared` over MCP). `profile settings --json` is now `{settings, readOnly, other}` (it was Zalo's raw answer), and `friend last-online --json` and `zalo_friend` `last_online` are `{userId, lastOnline, hiddenBy, …}` (the raw answer is under `data`).
- **Reading without the sender seeing "Seen"**: there is no "red dot only" read. Turn your seen status off first (`profile set seen-status 0`); `conv read --mark-only` removes only the manual unread mark.
- **Breaking, hidden chats are excluded by default:** they no longer appear in any list, search, history, `listen` output, webhook or MCP tool. Set `hiddenChats` to `include` (or `contentless`) for an MCP server that must see them, or pass `--include-hidden` and the PIN on the command line.
- **Breaking, `conv hidden-pin` takes no PIN argument:** `conv hidden-pin 1234` is refused (exit 1) because the PIN would sit in the shell history; type it at the prompt or pipe it with `--pin-stdin`. `zalo_conversation` `hidden_pin` no longer takes the new PIN as `pin` (`pin`/`newPin` work only with `allowPinArgument: true`); without them it replies `pinRequired` with a page link.
- **Breaking, `conv hidden-pin-reset` deletes the hidden conversations:** removing the PIN now does what Zalo does on the device that asks: every hidden conversation's history is deleted for this account (each deletion is reported). It stays a guarded action (`--yes`, `confirm`).
- **Breaking, `confirmMode: "human"` over HTTP:** it no longer refuses with `statelessTransport`; it replies `confirmationRequired` with a one-time `secureUrl` and `retryWith.ticket`. A client without form elicitation under stdio gets the same link instead of the old `elicitationUnsupported` refusal.
- **Breaking, saved files are sealed:** nothing to do on a desktop. On a Linux server without a desktop keyring, set a provider before upgrading (`"provider": "systemd-creds"` in `~/.zalo-agent-cli/storage.json`, or `kms` / `passphrase`), or every command that needs the saved login stops with a message saying so. Keep `accounts/<ownId>/keyring.json` in the same backup as the credentials: without it they cannot be opened, and a new QR login is the only way back. A service running under DPAPI's CurrentUser scope must run as the user that sealed the files.
- **Before upgrading to 3.0.0, stop every 2.x process that uses the same home** (a `zalo-mcp` deployment, scheduled `sync-media`, bots that read `zalo.db`), and **back up `~/.zalo-agent-cli`**: the first 3.0.0 command encrypts each account's `zalo.db` and there is no downgrade. Do not run 2.x and 3.0 against one home, even read-only; give a test install its own `--config-dir`. A 2.x process restarted afterwards fails at login (sealed credentials) and at the database (`file is not a database`).
- **Breaking, programs that read `zalo.db`:** move them to the MCP tools or `--json` output; a server without a desktop keyring needs its key provider set first (above), or the database stays plaintext and every command that opens it stops with a message saying so.
- **The SQLite driver changed** to `better-sqlite3-multiple-ciphers`. `zalo-mcp update` installs it; an install policy that allowed `better-sqlite3`'s install script can drop that entry, as the new driver runs none.
- **Deprecated, `--issuer-url`, `ZALO_MCP_ISSUER_URL[_<ownId>]` and `oauth.issuerUrl`:** they are now names of `publicUrl` and keep working, read after every `publicUrl` source with a note once per process; move to `--public-url` / `ZALO_MCP_PUBLIC_URL` / `publicUrl`. They are now validated like `publicUrl`, so an `http://` issuer on a public host stops `mcp start --http`: use `https`. `login` does not read them (a proxy built for the OAuth issuer does not route the QR page).
- **Breaking, real-time webhooks:** `mcp start --http` and `listen --daemon` park their socket when idle, and what arrives meanwhile is delivered on the next connect (`catchUp: true`). A CRM that needs each message as it arrives sets `presence.mode: "always-on"` (or holds a lease, `POST /zalo/presence/leases`). Health checks: `/ready` is 200 while parked, and `fleet status` shows `idle`, not `down`.
- **Breaking, MCP clients:** a tool may answer `WARMING` (retry after `retryAfterSec`), `YIELDED` (another session took the account; a person must resume it) or `SIGNED_OUT` (add the account again by QR). Cache reads may carry a `presence` block; `account_state` and `storage_quota` events arrive as system events in `zalo_get_messages` and the waits.
- **Breaking, programs reading names:** `senderName` (and `dName`, `displayName`) is the owner's alias first; the name a message carried is `senderZaloName`, the alias alone `senderAlias`.
- **Breaking, group history:** leaving a group, being removed or blocked, or a disband deletes the group's local history at once; `thread_gone` is now `group_gone`. Set `groups.onLeave: "keep"` before upgrading if you must keep it.
- **Admin API:** the proxy samples and the generated Caddyfile answer 404 for `/zalo/admin/*`; reach it on loopback, an SSH tunnel, a VPN or a separate admin host.
- **Breaking, Official Account scripts:** replace `oa msg … -m transaction|promotion` with ZBS template messages (`zbs send`, `zbs uid`) and `oa msg status` with `zbs status`; drop `oa store`, `oa menu` and `oa msg list`; rename `--image-url`/`--image-id` to `--url`/`--attachment-id`, pass `oa msg file` its token with `--token`, and give `oa follower update` named flags (or `--data <json>`); add `--yes` to the guarded `oa` commands. A webhook listener started with `-s` now accepts Zalo's genuine events (the old check rejected them).
- Wrapper: `@ardennguyen/zalo-mcp` users get 3.0 with wrapper 2.1.0, which requires engine 3.0.0 (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update`).

### Known limits

- Not yet confirmed on a live account: `msg send-video` with a local file, a GIF large enough to need more than one chunk, `cloud apply`, `cloud get`, `catalog product`, `quick-msg enable` / `disable`, `conv block-sharing`, the reaction-seen step of `conv read`, `hiddenBy` in `friend last-online`, and the fields of a DM reminder created or edited on another device. Try them on something disposable first.
- `conv block-sharing` and `write run blocksharing-update` need zBusiness Max; a personal account gets 829.
- Zalo currently answers `friend online` with a 404, so it returns nothing.
- The `oa`, `zbs` and `social` commands follow Zalo's published docs and Zalo's own SDKs; they have not yet been run against a live Official Account or app. Two details Zalo's docs leave open use the most common reading: `zbs send --hash-phone` hashes the `84…` form of the number, and `--rsa` uses MGF1 over SHA-1 (`--rsa-mgf1 sha256` switches it).

## [2.5.9] — 2026-10-29

### What's changed since v2.5.8

#### Fixes

- fix: **a long text is split correctly in every script, not only Chinese.** v2.5.8 started splitting a text Zalo would refuse as one message (over 3000 bytes) into several, at a line break, else a sentence end or a space. Two things in that were tuned to the scripts tried first. The sentence marks of other scripts were not break points, so a long Hindi, Arabic, Armenian, Ethiopic, Burmese or Khmer text without spaces was cut at an arbitrary place; they are now (`।` `॥` `۔` `؟` `،` `؛` `։` `።` `။` `។` and the other marks of those scripts, besides the ASCII and Chinese/Japanese ones). And a cut could still land inside a character: between a Thai or Devanagari letter and its vowel or tone marks, inside a flag or a skin-tone emoji, or inside an emoji joined from several (a family). A cut now always falls between whole characters. Applies to `msg send` and the MCP tool `zalo_send_message` — [`04ba225`](https://github.com/ardennguyen/zalo-agent-cli/commit/04ba225)

### Usage notices

- Nothing to change in how you send. Texts that fit in one message are sent exactly as written.
- Wrapper: this fix reaches `@ardennguyen/zalo-mcp` users after this version is published and the wrapper is updated (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.8] — 2026-10-29

### What's changed since v2.5.7

#### Fixes

- fix: **a long text goes out as several messages instead of being refused.** Zalo refuses one oversized message: a plain text past 3000 characters, or a formatted one (what Markdown becomes) whose text plus formatting passes about 3 KB. A Chinese character counts 3 bytes and every bullet or bold word adds formatting, so Chinese and long bulleted answers hit the limit early, and the sender only saw "Tham số không hợp lệ" or "Lỗi không xác định". Zalo never sends such a message; it cuts the text and sends the parts in order. `msg send` and the MCP tool `zalo_send_message` now do the same: the text is split at 3000 bytes, at a line break when there is one, else at a sentence end or a space (the Chinese `。！？，` count), never inside an emoji or an @-mention, and the parts go out 300 ms apart. `--urgency` and a quote belong to the first part. If Zalo refuses a part, the rest are not sent and the error says how many already went out. A text that fits is sent exactly as written. The reply then lists every part (`splitInto`, `parts`) — [`5f938d0`](https://github.com/ardennguyen/zalo-agent-cli/commit/5f938d0)

#### MCP

- feat: **one name for each id across the MCP tools.** A message's id is `msgId` in every input and every reply (live messages also keep `id`, and a send reply keeps `messageId`, with the same value); a user is `userId` (a message's author is `senderId`; group members have `userId`, and `uid` stays). Models copy a name from one reply into the next call, and the old mix (`id`, `msgId`, `messageId`, `uidFrom`) made them call tools with the wrong field names — [`4138a48`](https://github.com/ardennguyen/zalo-agent-cli/commit/4138a48)
- feat: **clearer tool descriptions and server instructions.** Every tool and every parameter now says what it does, when to use it, where each id comes from and what it returns, and the server sends a short set of instructions when a client connects (the ids, how to read and send, the rules for `zalo_sync` and `zalo_group`) — [`4138a48`](https://github.com/ardennguyen/zalo-agent-cli/commit/4138a48)
- feat: **`zalo_send_message` warns when the text has a backslash and an `n` and no line break.** Zalo shows those two characters as typed, so a reply written that way showed a literal backslash-n between paragraphs. The text is still sent exactly as written; the reply carries a warning naming the fix (real line breaks, and `zalo_undo` for the message just sent) — [`4138a48`](https://github.com/ardennguyen/zalo-agent-cli/commit/4138a48)

### Usage notices

- **Two MCP parameters were renamed** to match the other tools: `zalo_view_media` takes `msgId` (it was `messageId`) and `zalo_delete_message` takes `senderId` (it was `uidFrom`). A client that sends the old names gets a clear "required" error; update its calls. Replies keep the old field names beside the new ones.
- Put real line breaks in the text you send; do not type a backslash followed by `n`.
- Wrapper: these changes reach `@ardennguyen/zalo-mcp` users after this version is published and the wrapper is updated (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.7] — 2026-10-28

### What's changed since v2.5.6

#### Fixes

- fix: **a proxied account can log in again.** With a proxy set, every request failed with "fetch failed": the proxy support handed one library's connection handler to another library's `fetch`, and the two versions do not work together. Logins, reads, sends and the listener's HTTP calls of a proxied account now go through the proxy as intended — [`59e6f6a`](https://github.com/ardennguyen/zalo-agent-cli/commit/59e6f6a)
- fix: **a restore no longer hides messages it could not save.** If a message could not be written to the local cache (a full disk, a locked file), the restore skipped it without a word and still reported success. It now counts them, says how many and why, and reports the run as partial, so you know to run it again — [`59e6f6a`](https://github.com/ardennguyen/zalo-agent-cli/commit/59e6f6a)

### Usage notices

- A restore that could not save some messages now ends with "Partial restore" and a line naming the count and the first reason. Re-run `sync --force` once the cause is gone.
- Wrapper: these fixes reach `@ardennguyen/zalo-mcp` users after this version is published and the wrapper is updated (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.6] — 2026-10-21

### What's changed since v2.5.5

#### Features

- feat: **the webhook no longer loses events.** `-w <url>` now writes each event to disk first and delivers it from there, in order and at least once. A receiver that is down, slow or answering with an error costs a backlog, not messages: delivery is retried with growing waits and survives a restart or a crash. An event the receiver refuses as malformed, or one that stays undelivered for 24 hours, is set aside, never dropped. `ZALO_WEBHOOK_BATCH_SIZE` sends several events in one POST. New commands `mcp webhook status`, `list`, `retry` and `purge` show and manage the backlog — [`e35c093`](https://github.com/ardennguyen/zalo-agent-cli/commit/e35c093e2c6ab8f365a640bfe6e5a54ef68158ed)
- feat: **real health and metrics.** `/health` and `/ready` are open; `/ready` answers 200 only while the Zalo connection is up. `/status` and `/metrics` (Prometheus text) need the bearer token. They report the connection state and age, the last event and message, the webhook backlog, pending gaps, memory and more. `listen --status` and `mcp start --status` print the same from the command line — [`3ef2907`](https://github.com/ardennguyen/zalo-agent-cli/commit/3ef2907116cc0a32814f249f5840564f21398712)
- feat: **batch pull.** `zalo_wait_for_message`, `GET /events/wait` and `mcp wait` take `limit` (up to 100 messages per call) and `settleMs`, so a program that was away can read its backlog in a few calls instead of one message per call — [`356b3ac`](https://github.com/ardennguyen/zalo-agent-cli/commit/356b3ac812a82f2100afb00d45a470cdae68e4f2)
- feat: **log levels for `daemon.log`.** `--log-level error|warn|info|debug` (or `ZALO_LOG_LEVEL`), timestamps on every line or one JSON object per line (`ZALO_LOG_FORMAT=json`), and rotation at 50 MB keeping 3 files — [`3e0cd27`](https://github.com/ardennguyen/zalo-agent-cli/commit/3e0cd27819ba1f952d585c2dc041d03f7b70f2de)
- feat: **`fleet` commands for many accounts on one machine:** `fleet ports`, `status`, `start`, `stop`, `restart` and `generate`. `fleet status --check` exits 1 unless every account is serving, `fleet restart --unhealthy` restarts only daemons that are down, and `fleet generate` writes systemd units, env files with a token each, and a Caddyfile — [`780ab39`](https://github.com/ardennguyen/zalo-agent-cli/commit/780ab39566745ed7260254ca12de104b4dd5974c)
- feat: **start-up jitter and a login cap.** `ZALO_START_JITTER` waits a random number of seconds before logging in, and `ZALO_LOGIN_SLOTS` lets only that many daemons on the machine log in at once, so a fleet restarting together does not log in all at once — [`205dc43`](https://github.com/ardennguyen/zalo-agent-cli/commit/205dc4314b4c34ff58f0a4a32dd041cec907e3b4)
- feat: **Markdown replies show up as formatting in Zalo.** Zalo displayed `**bold**` and `- item` exactly as typed, because bold, bullets and headings are sent as separate style ranges. `zalo_send_message` now converts Markdown (bold, italic, strike, headings, bullet and numbered lists, quotes, code, links, colors) and keeps `@` mentions working. `msg send --markdown` does the same on the command line. `format: "plain"` or `ZALO_SEND_FORMAT=plain` sends text exactly as written — [`0e17e97`](https://github.com/ardennguyen/zalo-agent-cli/commit/0e17e97134a235d610862caa73d61dc49b771fa7)

#### Fixes

- fix: the account list, saved logins and `mcp-config.json` are written atomically, and changes to the account list run under a lock. Two commands changing accounts at the same time no longer lose each other's change, and a reader never sees a half-written file — [`84151b7`](https://github.com/ardennguyen/zalo-agent-cli/commit/84151b72749d7761a83c7513ec301d52d0052444)
- fix: updated the `hono` dependency to 4.13.13, which closes a moderate advisory (GHSA-5r4p-p66f-jhc7, `serveStatic` path decoding); `npm audit --omit=dev` reports 0 vulnerabilities — [`7410cbe`](https://github.com/ardennguyen/zalo-agent-cli/commit/7410cbe31ba5fdbe4bd0c2328e487812b13b79c2)

#### Documentation

- docs: the installation guides, `.env.example`, the listener and MCP guides, the README and the wiki describe all of the above, in English and Vietnamese

### Usage notices

- `daemon.log` now logs at `info` by default: the per-request and per-message lines are only written at `--log-level debug`, and every line starts with a timestamp.
- An account list that exists but cannot be read is now an error that changes nothing. Before, it was treated as "no accounts".
- A webhook receiver should answer 2xx quickly and ignore a message id it has already seen: delivery is at least once.
- `zalo_send_message` converts Markdown by default. Text that is not Markdown is sent as it was. Use `format: "plain"` to turn it off.
- Wrapper: new features reach `@ardennguyen/zalo-mcp` users after this version is published and the wrapper is updated (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.5] — 2026-10-21

### What's changed since v2.5.4

#### Documentation

- docs: a configuration cookbook for the MCP server, in English and Vietnamese ([`docs/configuration.md`](https://github.com/ardennguyen/zalo-agent-cli/blob/main/docs/configuration.md), [`docs/configuration.vi.md`](https://github.com/ardennguyen/zalo-agent-cli/blob/main/docs/configuration.vi.md)). It says where each `.env` and `mcp-config.json` lives, which one wins, and lists every environment variable and config key. It then walks through the recommended setup for each case: on one machine (stdio or loopback HTTP), on a LAN, on the internet behind a reverse proxy, as a backend for a CRM (webhook, pull, send, catch-up), and with many accounts — [`9d6d371`](https://github.com/ardennguyen/zalo-agent-cli/commit/9d6d37147b7fe5a0f412426e073d7b7a34fa3fdf)
- docs: ready-to-copy sample files in [`docs/config-samples/`](https://github.com/ardennguyen/zalo-agent-cli/tree/main/docs/config-samples): `mcp-config.json` and `.env` files per setup, a systemd unit per account, Caddy and nginx configs, a Claude Code client config, and CRM scripts that send a message and verify the webhook signature (Node, Python, shell). A test checks every sample against the code, so a sample cannot name a setting that does nothing — [`9d6d371`](https://github.com/ardennguyen/zalo-agent-cli/commit/9d6d37147b7fe5a0f412426e073d7b7a34fa3fdf)
- docs: the bearer token for `mcp start` can be set with `ZALO_MCP_AUTH_TOKEN` (or `ZALO_MCP_AUTH_TOKEN_<ownId>` for one account) instead of `--auth`, which keeps it out of `ps`. The deployment guide's systemd unit now does this — [`9d6d371`](https://github.com/ardennguyen/zalo-agent-cli/commit/9d6d37147b7fe5a0f412426e073d7b7a34fa3fdf)
- docs: `.env.example` lists the MCP server settings — [`9d6d371`](https://github.com/ardennguyen/zalo-agent-cli/commit/9d6d37147b7fe5a0f412426e073d7b7a34fa3fdf)
- docs: removed `ZALO_OA_WEBHOOK_PORT` from the install guides and skill reference. Nothing ever read it; `zalo-agent oa listen` takes its port from `--port` (default 3000) — [`5a42b65`](https://github.com/ardennguyen/zalo-agent-cli/commit/5a42b65e97be041337eb2433dd26ae71669d4986)

### Usage notices

- There are no code changes in this release. The engine behaves as 2.5.4.
- If you used `ZALO_OA_WEBHOOK_PORT`, it never had an effect. Pass `--port` to `zalo-agent oa listen`.
- `@ardennguyen/zalo-mcp` 2.0.7 is the matching wrapper (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.4] — 2026-10-21

### What's changed since v2.5.3

#### Features

- feat: `daemon.log` now says what a sync is doing. A daemon that runs a sync stage (`zalo-agent sync`, `msg history`, the `zalo_sync` tool) writes the stage's parameters, every phase with the time since it started, a `still running` line every minute, a summary of live messages stored meanwhile, and the result or the failure with its code and cause — the same progress a direct `zalo-agent sync` prints — [`73d3e14`](https://github.com/ardennguyen/zalo-agent-cli/commit/73d3e142fa3335450da8ecc8b16380308c5ab8e4)
- feat: event-loop stalls are logged (`event loop was blocked for 6.2s while the messages stage was running`), and every `Disconnected` / `Connection closed` line ends with how long the socket had been up and which stage was running — [`73d3e14`](https://github.com/ardennguyen/zalo-agent-cli/commit/73d3e142fa3335450da8ecc8b16380308c5ab8e4)
- feat: a restore that loses its socket inside a daemon (close code 1006 and others) no longer ends as partial. The stage waits up to 2 minutes for the daemon's own re-login, then continues over the new connection and re-requests the batches that never arrived, up to 3 times per restore — [`73d3e14`](https://github.com/ardennguyen/zalo-agent-cli/commit/73d3e142fa3335450da8ecc8b16380308c5ab8e4)
- feat: profile lookups (`getUserInfo`, `gid/decrypt`) are paced and retried with growing waits when Zalo answers with a limit, and stop when the limit persists instead of repeating the refusal for every batch. Zalo's own code and message are written to the log — [`73d3e14`](https://github.com/ardennguyen/zalo-agent-cli/commit/73d3e142fa3335450da8ecc8b16380308c5ab8e4)
- feat: a restore refreshes the names of at most 500 non-friend DM peers per run (`ZALO_SYNC_NAME_REFRESH_MAX` changes the cap), those without a cached name first — [`73d3e14`](https://github.com/ardennguyen/zalo-agent-cli/commit/73d3e142fa3335450da8ecc8b16380308c5ab8e4)

#### CI

- ci: the CI workflow runs on every branch and every pull request; publish and release workflows use npm `^12.2.0`; the release-preparation workflow authors its commit as whoever runs it — [`a66848b`](https://github.com/ardennguyen/zalo-agent-cli/commit/a66848b821b8ce5a95ad6ab53abdb5f6be1e2448)

### Usage notices

- A resumed restore may ask for one more confirmation on your phone; the restore says so when it does. If the daemon does not reconnect within 2 minutes the stage ends with what it already stored, and `zalo-agent sync --from <date>` does the rest.
- Names Zalo refuses to look up stay as ids until a later restore reaches them; the log line says how many and why.
- `daemon.log` is longer during a sync: expect a line per phase and a `still running` line every minute.
- `@ardennguyen/zalo-mcp` 2.0.6 and later is the matching wrapper (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.3] — 2026-10-20

### What's changed since v2.5.1

#### Features

- feat(mcp): `zalo_friend` tool — friend status, sent and received requests, send / accept / reject / cancel a request, list friends — [`be309e4`](https://github.com/ardennguyen/zalo-agent-cli/commit/be309e4dfd64cc671cad0713c874df61db579819)
- feat(mcp): `zalo_group` tool — `leave`, `info`, `create`, `add_members`, `remove_member`; complements `zalo_get_group_members`. With `zalo_friend` the server now has 25 MCP tools — [`81b9147`](https://github.com/ardennguyen/zalo-agent-cli/commit/81b9147156c13ccb7f3c856b0f8b634112a16cd5)
- feat(mcp): `zalo_group` asks for `confirm: true` before `leave` and `remove_member`; switch the check off with `"groupConfirm": false` in `mcp-config.json` or `ZALO_MCP_GROUP_CONFIRM=0` — [`0dfac5f`](https://github.com/ardennguyen/zalo-agent-cli/commit/0dfac5f88674c0d8450e1312cc47bafbfc472c86)
- feat: `group leave -s` / `--silent` (and `silent` on the tool) — [`81b9147`](https://github.com/ardennguyen/zalo-agent-cli/commit/81b9147156c13ccb7f3c856b0f8b634112a16cd5)
- feat: `--webhook-secret` for `listen` and `mcp start`; the flag wins over `ZALO_WEBHOOK_SECRET[_<ownId>]`, which wins over `webhookSecret` in `mcp-config.json`; an empty flag is refused — [`be309e4`](https://github.com/ardennguyen/zalo-agent-cli/commit/be309e4dfd64cc671cad0713c874df61db579819)
- feat: `friend search` also matches the alias you set for a friend — [`4e83794`](https://github.com/ardennguyen/zalo-agent-cli/commit/4e837948b97488e3e0082bacb94046c20754cb73)
- feat: 20 new commands covering the zca-js methods the CLI had not exposed, including a new `bank` group (see below) — [`86683a0`](https://github.com/ardennguyen/zalo-agent-cli/commit/86683a08d64f140cddf25753540f575813bd59a0)
- feat(mcp): `mcp wait` and `mcp mark-read` CLI subcommands over the daemon channel — [`e75ccbf`](https://github.com/ardennguyen/zalo-agent-cli/commit/e75ccbf3400733fea7ea31443adaf41f1791e3df)

#### Bug Fixes

- fix: `daemon.log` no longer prints the values of `--auth`, `--client-secret` and `--webhook-secret` (they show as `***`) — [`be309e4`](https://github.com/ardennguyen/zalo-agent-cli/commit/be309e4dfd64cc671cad0713c874df61db579819)
- fix(mcp): `zalo_group` `create` lists only the members you asked for as added; leaving a group you are not in, and removing someone who is not in the group, are explained — [`51b0676`](https://github.com/ardennguyen/zalo-agent-cli/commit/51b0676bc246a5dd19cc6530c9d59686739f87fd)
- fix(deps): repair the bundled zca-js patch so a clean `npm ci` installs — [`cb4813b`](https://github.com/ardennguyen/zalo-agent-cli/commit/cb4813b8733091b99e9296ae62137ed4d88e538f)
- fix(deps): update `@modelcontextprotocol/sdk` to 1.32.1 — [`f66e698`](https://github.com/ardennguyen/zalo-agent-cli/commit/f66e698e2e72c1b2ff21887d54642cb7e9870212)

#### Removed

- refactor: the legacy sync path is gone, including `sync-mobile -L` / `--legacy` (it called an endpoint Zalo no longer uses and always answered empty); use `sync-mobile` as before — [`1558119`](https://github.com/ardennguyen/zalo-agent-cli/commit/15581199c22fd3afd85cfa95ac184b2c66db4c4c)

#### Documentation

- docs: bilingual `INSTALLATION.vi.md`, `deployment.vi.md`, English `official-account.md`, refreshed `skill/` — [`6a965e4`](https://github.com/ardennguyen/zalo-agent-cli/commit/6a965e4ea12d9ba0686ed04cff33207574421668)
- docs: every new command, tool and flag is in the command reference and the wiki, English and Vietnamese, including a new Bank page

### New commands (`86683a0`)

| Group | Commands |
|---|---|
| `msg` | `typing`, `report`, `link-preview`, `scan-url` |
| `friend` | `qr`, `common-groups`, `biz`, `block-feed [--unblock]` |
| `group` | `link-preview <link>` (see a group from its invite link before joining), `invite-info <groupId>` (a pending invitation) |
| `conv` | `muted` |
| `profile` | `active on\|off`, `lang vi\|en`, `lost-focus` |
| `catalog` | `register on\|off` |
| `bank` (new) | `list`, `accounts`, `add`, `update`, `remove` — your saved bank accounts and the bank directory |
| `listen` | `--events typing,upload` — two opt-in event types: someone is typing, and Zalo finished processing a video or file you uploaded |

The CLI now has 212 commands.

### Usage notices

- `--webhook-secret` on a command line is visible in the process list; prefer the `ZALO_WEBHOOK_SECRET` environment variable on a shared machine.
- `zalo_group` `leave` and `remove_member` cannot be undone from the tool. A call without `confirm: true` is refused and the reply says how to repeat it; a backend that makes these calls on its own can set `groupConfirm` to `false` instead.
- A silent leave hides the "left the group" notice from ordinary members, not from the group's owner. An owner who leaves hands ownership over first, so the new owner sees it; transfer ownership (`group transfer-owner`) and leave as an ordinary member to keep it quiet.
- Zalo limits how many friend requests an account can send. Use `zalo_friend` `send` sparingly.
- `msg report` sends a real report to Zalo. `bank add`, `bank update` and `bank remove` change your saved bank accounts, and `catalog register`, `profile lang` and `profile active` change account settings: run them deliberately.
- `sync-mobile --legacy` no longer exists.
- The new tools and flags reach `zalo-mcp` users with `@ardennguyen/zalo-mcp` 2.0.5 or later (`npm install -g @ardennguyen/zalo-mcp@latest`, or `zalo-mcp.ps1 update` / `zalo-mcp.sh update` for a 1-click folder).

## [2.5.1] — 2026-10-19

Adds native file and media attachment support (`filePath` and `files`) to the `zalo_send_message` MCP tool, bringing MCP message sending to full parity with `zalo-agent msg send --file`.

### What's New

#### File & Image Attachments in `zalo_send_message` (`b38ce59`)
- **New `filePath` and `files` Parameters on `zalo_send_message`**:
  - `filePath` (`string`, optional): Absolute local file path to attach (image, PDF, document, archive, video, or audio).
  - `files` (`string[]`, optional): Array of absolute local file paths to attach in a single call.
  - `message` (`string`, optional when `filePath` or `files` is provided): Optional text caption sent alongside the attachment(s), or standalone text message when no files are attached.
- **Pre-Flight File Validation**:
  - Verifies every path in `filePath` / `files` exists and is a regular file (`fs.statSync`) before invoking `api.sendMessage({ msg, attachments }, threadId, type)`, returning a clear `isError: true` response if a path is missing or is a directory.
- **No More CLI Fallback for Media**:
  - AI agents connected over stdio or remote Streamable HTTP (`/mcp`) can now send screenshots, generated images, PDFs, and documents directly through the `zalo_send_message` MCP tool without shelling out to `zalo-agent msg send -f` or opening a competing session.

## [2.5.0] — 2026-10-19

Major release bringing **OAuth 2.0 / 2.1 + PKCE Authorization Server**, **native HTTPS/TLS (`--cert`/`--key`) with automatic port 443 dual-binding**, **Google Gemini Connected Apps & Claude Custom Connectors compatibility**, **per-account OAuth & signed webhook configurations**, **headless background daemon management (`-d, --daemon`, `--stop`, `--status`)**, **two new MCP tools (`zalo_wait_for_message` and `zalo_label`)**, and **automatic name & message deduplication sync**.

### Highlights & New Features

#### 1. Built-In OAuth 2.0 / 2.1 Authorization Server for Cloud AI & CRM Connectors
- **Full MCP OAuth 2.1 Discovery & Endpoints**:
  - `GET /.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/mcp`) — RFC 9728 Protected Resource Metadata with `resource_name: "Zalo Agent MCP"` and `WWW-Authenticate: Bearer resource_metadata=".../mcp"` on `401` responses.
  - `GET /.well-known/oauth-authorization-server` — RFC 8414 Authorization Server Metadata (`authorization_code`, `refresh_token`, `S256` PKCE, `client_secret_post`, `client_secret_basic`, `none`).
  - `POST /register` — RFC 7591 Dynamic Client Registration (DCR) for zero-config clients.
  - `GET /authorize` & `POST /authorize` — Interactive dark-mode HTML consent page + auto-redirect for pre-registered clients (`client_id` + `client_secret`) and Google Account Linking (`GAL`).
  - `POST /token` — Authorization code exchange (`PKCE S256` + `client_secret` validation) and `refresh_token` rotation (`30-day` access tokens, `365-day` refresh tokens).
  - `POST /revoke` — RFC 7009 token revocation.
- **Google Gemini Connected Apps & Claude Custom Connectors Support**:
  - Supports `ACCESS_VIEW_MANAGE_MCP_CONTENT` scope alongside `mcp:tools` (`--oauth-scopes`).
  - Handles `HEAD`, `GET`, `POST`, and `DELETE` on `/mcp` for Streamable HTTP session management and connector health probes.
- **Multi-Client & Concurrent Consumer Support (`oauth.clients[]`)**:
  - Register multiple static OAuth clients (`id`, `secret`, `name`, `redirectUris`) in `mcp-config.json` alongside `--oauth-client-id` / `--oauth-client-secret` and `--auth <bearer-token>`, enabling Claude, Gemini, ChatGPT, Antigravity, and external CRM services to connect simultaneously to a single daemon.

#### 2. Native HTTPS / TLS Server (`--cert`, `--key`) & Dual-Port Binding
- **`zalo-agent mcp start --http <port> --cert <fullchain.pem> --key <privkey.pem>`**:
  - Serves MCP and OAuth endpoints directly over native Node.js `https` without requiring an external reverse proxy.
  - When TLS is enabled on a custom port (e.g., `--http 3100`), automatically attempts to bind port `443` in parallel so cloud connectors that enforce standard HTTPS port `443` and LAN clients using `:3100` work simultaneously.

#### 3. Per-Account OAuth, Auth, and HMAC-Signed Webhook Configuration
- **Per-Account Overrides in `mcp-config.json` and `.env`**:
  - Configure `accounts.<accountId>.authToken`, `accounts.<accountId>.oauth`, `accounts.<accountId>.webhook`, and `accounts.<accountId>.webhookSecret` in `mcp-config.json` so multiple `mcp start --account <id>` daemons share one config file with isolated credentials and ports.
  - Automatic `.env` loading (`~/.zalo-agent-cli/.env`, current directory `.env`, or `--env-file <path>`) with per-account suffix resolution (`ZALO_MCP_AUTH_TOKEN_<accountId>`, `ZALO_MCP_OAUTH_CLIENT_ID_<accountId>`, `ZALO_MCP_OAUTH_CLIENT_SECRET_<accountId>`, `ZALO_WEBHOOK_SECRET_<accountId>`).
- **HMAC-SHA256 Signed Webhooks (`--webhook-secret <secret>`)**:
  - Supported on both `zalo-agent listen` and `zalo-agent mcp start`.
  - Computes `HMAC-SHA256(secret, "${timestamp}.${rawBody}")` and attaches `X-Zalo-Timestamp`, `X-Zalo-Signature: sha256=<hex>`, and `X-Zalo-Account-Id` headers on every webhook `POST`.

#### 4. Two New MCP Tools (23 Total)
- **`zalo_wait_for_message`**:
  - Zero-CPU long-poll MCP tool (`timeout` `1..120s`, optional `threadId`, `since` cursor) that blocks until the next watched Zalo message arrives or returns immediately if an unread message is already buffered after `since`.
- **`zalo_label`**:
  - Full conversation label management (`action: "list" | "add" | "remove"`, `labelId`, `labelTitle`, `threadId`) for CRM tagging and workflow automation directly from MCP.

#### 5. Headless Background Daemon Management (`-d, --daemon`, `--stop`, `--status`)
- **`zalo-agent listen` & `zalo-agent mcp start --http <port>`**:
  - `-d, --daemon`: Spawns a detached background daemon, waits for health verification (`daemon.lock` + `daemon-channel.json`), and prints PID and log file path (`~/.zalo-agent-cli/accounts/<ownId>/logs/daemon.log`).
  - `--status`: Reports live daemon state, PID, mode (`listen` / `mcp`), uptime, and loopback channel port.
  - `--stop`: Cleanly stops the running daemon for the target account.

### Bug Fixes & Improvements
- **Default `listen` Event Types (`1863178`)**: Expanded default `zalo-agent listen -e, --events` from `message` only to all 5 event types (`message,friend,group,reaction,read`).
- **Profile & Account Registry Name Sync (`7f3fbe9`)**: `profile update`, `profile me`, and `whoami` automatically update the cached display name in `accounts.json`.
- **Live & Sync Name Resolution + Duplicate Message Cleanup (`7a8c0cf`)**:
  - Automatically refreshes DM, group, and self display names in `zalo.db` during live WebSocket events and `sync`.
  - Deduplicates messages sharing the same `(account_id, thread_id, client_id)` when syncing across devices.

## [2.2.2] — 2026-10-16

Real-time event-driven push and zero-CPU long-polling for `zalo-agent mcp start`, eliminating the need for AI agents or external orchestrators to poll `zalo_get_messages` in a loop.

### What's New

#### Real-Time Webhook Push on MCP (`-w, --webhook <url>`)
- **`zalo-agent mcp start -w, --webhook <url>`** (or `"webhook"` in `~/.zalo-agent-cli/mcp-config.json`):
  - Immediately `POST`s each watched incoming message (live or recovered by `self-heal`) as JSON (`{"event":"message","accountId":"<ownId>",...normalized}`) to your webhook endpoint with a 5-second timeout (fire-and-forget, never blocking the listener).
  - Lets external orchestrators (n8n, Make, LangGraph, custom CRM backends) wake up and call the MCP server only when a real Zalo message arrives.

#### Built-In Zero-CPU Long-Polling (`GET /events/wait`) on MCP HTTP
- **`GET /events/wait?timeout=<1..300>&threadId=<id>&since=<cursor>`**:
  - Exposed on the MCP HTTP server (`--http <port>`) and protected by the same `--auth <token>` bearer authentication as `POST /mcp`.
  - If a buffered message after `since` is already present (e.g., arrived while the AI agent was replying to the previous message), returns `200 OK` immediately (`0 ms`).
  - Otherwise blocks at `0%` CPU until the next watched message arrives on the Zalo WebSocket (`{"status":"message","message":{...},"cursor":N}`), or returns `{"status":"timeout","message":null,"cursor":N}` when `timeout` expires.
  - Ideal for LAN/remote MCP servers and AI coding sessions (Antigravity, Claude Code) — requires zero inbound firewall ports on the client machine and zero wasted LLM polling turns.

## [2.2.1] — 2026-10-16

Expands the built-in MCP server from **14 to 21 tools**, adding local full-text message search across `zalo.db`, user lookup (phone, username, userId, and `self` profile), message forwarding and deletion, unified reminder management, group board notes & message pinning, and group poll workflows — plus rich link preview cards and contact cards on `zalo_send_message`.

**Requires Node.js 22 or newer** (22.19 or newer in practice).

#### Highlights

- **7 new MCP tools (21 total, all enabled by default):**
  - **`zalo_search_messages`** — Full-text substring search (`LIKE`, case-insensitive) across the local SQLite cache (`zalo.db`) with optional filters (`threadId`, `senderId`, `since`, `until`, `limit`). Zero network calls; attaches cached `threadName` to each matching message.
  - **`zalo_lookup_user`** — Look up or inspect Zalo users from one tool: own account profile (`self: true`, equivalent to `whoami`), phone number (`phone`, equivalent to `friend find`), username (`username`), or user ID (`userId`, equivalent to `friend info`).
  - **`zalo_forward_message`** — Forward any cached message (`msgId`) to another DM or group (`threadId`, `threadType` inferred from cache when omitted) with full `msg forward` parity: badged text forwards (`buildForwardReference` + `sendForward`) and re-sending contact cards, stickers, links, videos, voices, and locally downloaded attachments.
  - **`zalo_delete_message`** — Delete a message from own view (`everyone: false`, default) or for everyone in a group (`everyone: true`), automatically resolving `cliMsgId` and `uidFrom` from `zalo.db` when omitted.
  - **`zalo_reminder`** — Unified reminder tool across DMs and groups (`action`: `"create" | "list" | "info" | "responses" | "edit" | "remove"`).
  - **`zalo_note`** — Unified group board & message pin tool (`action`: `"create" | "edit" | "list" | "pin_message" | "unpin_message"`), including cached text message pin/unpin parity with `msg pin` / `msg unpin`.
  - **`zalo_poll`** — Unified group poll workflow (`action`: `"create" | "info" | "vote" | "unvote" | "add_options" | "lock" | "share"`).
- **Enhanced `zalo_send_message` with link previews & contact cards:**
  - Pass `link: "https://..."` (with optional accompanying `text`) to send a rich link preview card (`api.sendLink`).
  - Pass `cardUserId: "<uid>"` to send a Zalo contact card (`api.sendCard`).
- **Database & test coverage:**
  - Added `searchMessages({ query, threadId, senderId, since, until, limit })` to `src/core/db.js`.
  - Expanded offline test suite to **2,005 tests** (including contract and handler tests for all 21 MCP tools in `tests/unit/mcp-tools.test.js` and static `zca-js` call-shape verification).

#### Upgrade

```bash
npm install -g @ardennguyen/zalo-agent-cli@2.2.1
```

Or if using `zalo-mcp`:

```bash
npm update -g @ardennguyen/zalo-mcp      # Global npm install
.\zalo-mcp.ps1 update                    # Windows 1-click folder
bash zalo-mcp.sh update                  # Linux / macOS 1-click folder
```

#### Things to know

- **`zalo-mcp` pass-through:** `zalo-mcp` spawns `zalo-agent mcp start`, so updating `@ardennguyen/zalo-agent-cli` to `2.2.1` inside a `zalo-mcp` deployment (`zalo-mcp.ps1 update` / `./zalo-mcp.sh update`) immediately exposes all 21 MCP tools to connected AI clients without needing a new wrapper release.
- **`zalo.db` three-writer rule preserved:** None of the new MCP tools write directly to `zalo.db`; `zalo_forward_message`, `zalo_delete_message`, and `zalo_note` (`pin_message` / `unpin_message`) read required message metadata from the local cache populated by `listen` / `mcp start`, `sync`, or `msg history`.
- Full MCP reference: `skill/references/mcp-guide.md` and `skill/references/command-reference.md`.

## [2.2.0] — 2026-10-16

Global `--account <id>` (`ZALO_ACCOUNT`) support across **all** personal-account CLI commands for running multiple live Zalo accounts concurrently without mutating `accounts.json`, automatic per-account daemon-channel routing (`daemon-channel.json`), and a comprehensive multi-account documentation refresh.

**Requires Node.js 22 or newer** (22.19 or newer in practice).

#### Highlights

- **Global `--account <id>` (`ZALO_ACCOUNT`) across all personal-account CLI commands.** Previously, `--account <id>` was only available on `listen` and `mcp start`, while one-shot CLI commands (`msg`, `conv`, `friend`, `group`, `sync`, `status`, `whoami`, `logout`, `profile`, `todo`, `reminder`, `poll`, `note`, `catalog`, `label`, `ar`, `zcloud`, `call`, …) always used the shared `activeAccount` in `accounts.json` — requiring `account switch <id>` and risking race conditions when multiple accounts were used concurrently. Now any personal-account CLI command accepts `--account <id>` (before or after the subcommand) or `ZALO_ACCOUNT=<id>`:
  ```bash
  # Pin one-shot CLI commands to specific accounts without touching accounts.json
  zalo-agent --account 1000000000000000001 msg send <threadId> "Hello from account 1"
  zalo-agent msg history <threadId> --account 1000000000000000002 --json
  ZALO_ACCOUNT=1000000000000000001 zalo-agent conv recent --json
  ```
- **Automatic per-account daemon channel routing (`daemon-channel.json`).** When `--account <id>` or `ZALO_ACCOUNT` is set, socket-bound operations (`msg send` media uploads, `msg history` fetches, `sync` stages) and `status` automatically inspect and route through `<DATA_DIR>/<accountId>/daemon-channel.json` and `<DATA_DIR>/<accountId>/zalo.db`, ensuring each account reuses its own running `listen` or `mcp start` WebSocket without opening a duplicate connection (code 3000).
- **Fail-closed account validation.** Just like `listen` and `mcp start`, global `--account <id>` / `ZALO_ACCOUNT` requires an exact, full numeric registered account ID (no display names, partial IDs, or leading zeros) and fails immediately before authentication if the account is not registered or if the stored credential UID does not match.
- **Concurrent multi-account live deployments (MCP & headless services).** Run multiple live accounts simultaneously on a single machine by launching one `mcp start` or `listen` process per `--account <id>`:
  - **Stdio MCP:** Register multiple MCP server entries in your client config, each with `--account <ID>`.
  - **HTTP MCP:** Run one HTTP MCP server per account on its own port (`zalo-agent mcp start --account <ID_1> --http 3847 ...`, `zalo-agent mcp start --account <ID_2> --http 3848 ...`).
  - **Headless / CRM backend:** Spawn one `zalo-agent listen --account <ID> --json` worker per account (streaming NDJSON events from stdout or Forwarding via `--webhook <url>`) and execute outbound CLI actions with `zalo-agent --account <ID> ...`.
- **Comprehensive documentation refresh.** Updated `README.md` (VN/EN), `INSTALLATION.md`, `skill/SKILL.md`, `skill/references/{command-reference,mcp-guide,login-flow,listen-mode-guide}.md`, `skill/evals/eval-scenarios.md`, and `docs/account-pinning.{md,vi.md}` to document global `--account <id>`, multi-account live topologies, and full `zalo-mcp` v2.0+ flag/command forwarding.

#### Upgrade

```bash
npm install -g @ardennguyen/zalo-agent-cli@2.2.0
```

Or if using `zalo-mcp`:

```bash
npm update -g @ardennguyen/zalo-mcp      # Global npm install
.\zalo-mcp.ps1 update                    # Windows 1-click folder
bash zalo-mcp.sh update                  # Linux / macOS 1-click folder
```

#### Things to know

- **Omitting `--account` / `ZALO_ACCOUNT` preserves default behavior:** commands fall back to the `activeAccount` in `accounts.json`. Running `zalo-agent account switch <id>` changes that default for future unpinned commands, while already-running `listen` and `mcp start` daemons stay pinned to the account they started with.
- Commands, flags, and defaults: `skill/references/command-reference.md`. Account pinning guide: `docs/account-pinning.md` (EN) / `docs/account-pinning.vi.md` (VN).

## [2.1.1] — 2026-10-16

Production-ready storage volume separation (`--config-dir`, `--credentials-dir`, `--data-dir`, `--media-dir`, `--oa-dir` and `ZALO_*_DIR`), native `.env` file loading via Node 22 `util.parseEnv`, and removal of the deprecated `node-domexception@1.0.0` dependency warning by switching `zca-js` to native Node 22 `fetch`.

**Requires Node.js 22 or newer** (22.19 or newer in practice).

#### Highlights

- **Independent storage directories for production deployments.** Separate config, credentials, the SQLite database (`zalo.db` + daemon locks), downloaded media, and Official Account credentials onto distinct volumes, network shares, or encrypted mounts via global CLI flags or environment variables:
  | Tier | Default | CLI Flag | Environment Variable |
  | :--- | :--- | :--- | :--- |
  | Config & registry (`accounts.json`, `mcp-config.json`, `qr.png`) | `~/.zalo-agent-cli` | `--config-dir <dir>` | `ZALO_CONFIG_DIR` |
  | Personal credentials (`cred_<ownId>.json`, mode `0600`) | `<CONFIG_DIR>/credentials` | `--credentials-dir <dir>` | `ZALO_CREDENTIALS_DIR` |
  | Per-account DB & locks (`<ownId>/zalo.db`, `daemon.lock`, `daemon-channel.json`) | `<CONFIG_DIR>/accounts` | `--data-dir <dir>` | `ZALO_DATA_DIR` *(or `ZALO_DB_DIR`)* |
  | Downloaded media (`<threadId>/`, `_conversations.json`) | `<DATA_DIR>/<ownId>/media` | `--media-dir <dir>` | `ZALO_MEDIA_DIR` |
  | Official Account credentials (`oa-credentials.json`, mode `0600`) | `~/.zalo-agent` | `--oa-dir <dir>` | `ZALO_OA_DIR` |
  Precedence is **CLI flag > environment variable > default**. Every command (`listen`, `msg history`, `mcp start`, `sync-mobile`, `sync-media`, `oa`, and MCP tools) honors these paths consistently.
- **Native `.env` file loading (zero external dependencies).** `zalo-agent` now loads `.env` files at startup using Node 22's built-in `util.parseEnv` before resolving storage paths, without overwriting existing shell environment variables:
  1. `--env-file <path>` (or `ZALO_ENV_FILE`)
  2. `./.env` in the current working directory
  3. `<CONFIG_DIR>/.env` (default `~/.zalo-agent-cli/.env`)
  Includes a tracked `.env.example` template shipped with the package.
- **Recommended `.env` split with `zalo-mcp`.** When using the `zalo-mcp` wrapper alongside `zalo-agent-cli`, keep `zalo-mcp/.env` for **port configuration only** (`ZALO_MCP_HTTP_PORT`, `ZALO_OA_WEBHOOK_PORT`) and place all storage directory overrides (`ZALO_*_DIR`) and engine settings in `~/.zalo-agent-cli/.env` (`<CONFIG_DIR>/.env`) so both commands share a single source of truth from any working directory.
- **Eliminated `npm warn deprecated node-domexception@1.0.0`.** Replaced `node-fetch@3.3.2` with Node 22's native global `fetch` inside the bundled `zca-js@2.1.0` patch (`patches/zca-js+2.1.0.patch`), removing `node-fetch`, `fetch-blob`, and `node-domexception@1.0.0` from the dependency tree.

#### Upgrade

```bash
npm install -g @ardennguyen/zalo-agent-cli@2.1.1
```

Or if using `zalo-mcp`:

```bash
npm update -g @ardennguyen/zalo-mcp      # Global npm install
.\zalo-mcp.ps1 update                    # Windows 1-click folder
bash zalo-mcp.sh update                  # Linux / macOS 1-click folder
```

#### Things to know

- **External media mounts survive `--purge`.** `logout --purge` and `account remove` wipe `<DATA_DIR>/<ownId>/` and the account's credential file. If you configure a custom `--media-dir` / `ZALO_MEDIA_DIR` (or `media.downloadDir` in `mcp-config.json`) outside `<DATA_DIR>/<ownId>/`, delete that external media directory manually when removing an account for privacy reasons.
- **Official Account (`oa`) media remains stateless.** `ZALO_OA_DIR` (`--oa-dir`) stores `oa-credentials.json` only; OA webhook events and conversation history return attachment URLs in JSON without auto-downloading files to disk.
- Commands, flags, and defaults: `skill/references/command-reference.md`. Installation and environment variables: `INSTALLATION.md`.

## [2.0.0] — 2026-10-13

A release-quality pass: every command was checked against what Zalo actually does, the listener no longer loses messages silently, and the MCP server is built for AI agents in production, including several bots on one account. 168 commits since 1.0.7, the last published version. Live-tested against a real account on 2026-09-30; the phone was the judge wherever a command's own success message could not be trusted.

**Requires Node.js 22 or newer** (its dependency tree needs 22.19 or newer in practice).

#### Highlights

- **The listener heals itself.** After a dropped connection or a restart, `listen` and `mcp start` pull what they missed from Zalo's offline message queue on their own socket, as Zalo does. No tap on the phone. A gap is closed only for the window the pull actually covered; anything it cannot reach stays pending with the exact `zalo-agent sync --from <date>` that restores it. `--no-self-heal` turns it off. Measured: a 75-minute outage came back in full.
- **Read state across devices.** When you read a conversation on the phone or another device, or mark it unread, the listener now records it (zca-js drops both reports). `conv recent` has a READ column, the MCP reports `readState` per conversation and `readOnZalo` per message, and `listen --events read` prints it. A bot can tell that a person already handled a thread.
- **The MCP server grows from 7 to 12 tools**: `zalo_react`, `zalo_undo`, `zalo_get_group_members`, `zalo_list_conversations`, `zalo_coverage`, plus `urgency` and `threadId: "me"` (My Documents) on `zalo_send_message`.
- **Several bots can share one MCP server.** Every bot passes a `consumer` name and gets its own read cursor; `zalo_mark_read` no longer deletes anything for everyone else.
- **Delivered receipts** are sent for every received message, as Zalo does (`--no-delivered-receipts` opts out). `conv read` sends real seen receipts and clears the unread mark.
- **Conversation and message controls**: `conv pin/unpin`, `conv archive/unarchive`, `conv forget`; `msg send --urgency`, the `me` alias, quote-replies, safe @-mentions, message pin/unpin, and forwards of every kind the app can send.
- **Group history** from Zalo's cloud-message store, and `group settings` that changes only the flags you pass and reads the group back.
- **Official Account**: `oa listen` knows all 57 documented webhook events, answers within Zalo's 2 seconds and flags redeliveries; `oa whoami` shows the package tier.
- **Production deployment guide**: `docs/deployment.md`.

#### Breaking changes

- **`logout` deletes the saved credentials**; the next command needs a new QR login. Zalo's own logout ends only the session key, never the login, so a login really ends only when you sign the device out from the phone's device list. Stopping a daemon is not a logout.
- **MCP `zalo_mark_read`** returns `{success, marked, readCursor}` and deletes nothing (it returned `{success, discarded}` before).
- **Media folders are named by thread ID**, not conversation name. Folders from earlier versions are not migrated.
- **`sync-mobile` defaults to the phone-backed restore** (one confirmation on the phone). `--transfer` is accepted and ignored; `--socket` asks Zalo's servers instead and usually returns nothing.
- **`whoami` exits 1** when it cannot get a profile; **`group settings` exits 1** when a requested change did not stick.
- **`mcp start` now refuses to start** on an empty `--auth` token or an unreadable `--config` (both used to start silently with no authentication, or with defaults that watch every thread).

#### Fixes worth knowing

- MCP tools and the notifier kept the start-up session after a re-login, so sends went through the replaced one and `zalo_get_history` scanned a closed listener.
- Pinning a message in a DM turned the cached DM into a group, so default-typed commands on it misrouted.
- `group history` claimed more messages after empty pages, and `zalo_get_history` returned nothing for an uncached group.
- Five commands had never worked and printed a clean failure with exit 0: `msg delete`, `msg forward`, `conv mute`, `conv unmute`, `conv read`.
- `sync-cloud` crashed on a fresh login; the QR page did not follow a regenerated QR; `oa login` crashed on its timeout path; the account directory was not created before the cache opened.
- `msg history` runs inside a running daemon and caches insert-if-absent; a daemon that cannot answer makes it fail instead of opening a second socket.

#### Known limits

- **History reaches back only to this device's login.** Zalo serves older messages only through the phone-backed `zalo-agent sync`.
- **Not yet verified against a live account**: which socket command a read on the phone arrives on, and the five new MCP tools (offline tests only). The next live session covers both.
- **One web session per account**: `listen`, `mcp start` and a browser session cannot run together.
- **Unofficial API.** This drives Zalo through reverse-engineered endpoints; the account can be banned.
- **The `zalo-mcp` wrapper**: `zalo-mcp` 1.0.16 and later pin engine 2.0.0 and expose the new tools; older wrapper releases pin an older engine and do not.
- Deferred to 2.1: delivery-confirmation resends, native voice and video upload, voice-to-text, repair after queue overflow, E2EE detection, a live zCloud index, and a graceful stop for a daemon on Windows.

#### Upgrade

```bash
npm install -g @ardennguyen/zalo-agent-cli@2.0.0
```

Commands, flags and defaults: `skill/references/command-reference.md`. Operating it on a server: `docs/deployment.md`.

[Unreleased]: https://github.com/ardennguyen/zalo-agent-cli/compare/v4.10.3...v3.0-dev
[4.10.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.10.3
[4.10.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.10.2
[4.10.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.10.1
[4.10.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.10.0
[4.9.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.9.0
[4.8.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.8.0
[4.7.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.7.0
[4.6.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.6.0
[4.5.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.5.0
[4.4.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.4.0
[4.3.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.3.1
[4.3.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.3.0
[4.2.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.2.0
[4.1.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.1.0
[4.0.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v4.0.0
[3.17.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.17.0
[3.16.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.16.3
[3.16.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.16.2
[3.16.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.16.1
[3.16.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.16.0
[3.15.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.15.0
[3.14.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.14.0
[3.13.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.13.0
[3.12.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.12.0
[3.11.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.11.0
[3.10.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.10.1
[3.10.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.10.0
[3.9.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.9.2
[3.9.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.9.1
[3.9.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.9.0
[3.8.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.8.1
[3.8.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.8.0
[3.7.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.7.3
[3.7.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.7.2
[3.7.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.7.1
[3.7.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.7.0
[3.6.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.6.3
[3.6.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.6.2
[3.6.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.6.1
[3.6.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.6.0
[3.5.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.5.1
[3.5.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.5.0
[3.4.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.4.2
[3.4.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.4.1
[3.4.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.4.0
[3.3.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.3.3
[3.3.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.3.2
[3.3.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.3.1
[3.3.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.3.0
[3.2.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.2.2
[3.2.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.2.1
[3.2.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.2.0
[3.1.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.1.1
[3.1.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.1.0
[3.0.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.0.3
[3.0.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.0.2
[3.0.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.0.1
[3.0.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v3.0.0
[2.5.9]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.9
[2.5.8]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.8
[2.5.7]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.7
[2.5.6]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.6
[2.5.5]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.5
[2.5.4]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.4
[2.5.3]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.3
[2.5.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.1
[2.5.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.5.0
[2.2.2]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.2.2
[2.2.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.2.1
[2.2.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.2.0
[2.1.1]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.1.1
[2.0.0]: https://github.com/ardennguyen/zalo-agent-cli/releases/tag/v2.0.0
