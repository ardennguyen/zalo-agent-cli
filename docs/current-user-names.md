# Sender identities and current names

[Tiếng Việt](current-user-names.vi.md)

How this client names a person in every output. Where this page and [the command reference](../skills/zalo-cli/references/commands.md) differ, the command reference is current.

## How names work in 3.0: alias first, everywhere

Every output names a person the way Zalo does: **the alias the account owner set for them**, then their phonebook
name (only when a caller supplies one: this client reads no phonebook list), then **their contact name**, then their
Zalo name, then their display name, then the uid (`src/core/contact-names.js`). The contact name is the profile's
`displayName` when it differs from its `zaloName`: Zalo's friend list and profile reads give the name the account
knows the person by there (with no alias, typically the name the owner's phone contacts give them), and that is the
name Zalo shows the owner. Daemons keep the contact names and the Zalo names the profile reads gave in `zalo.db`
(`user_contact_names`, `user_profile_names`), and what kind of account each is (`user_profile_types`) and their pictures (`profile_pictures`),
so a message, a mention or a member list names the person the same way without a request, and a stored 1-1 title
follows a contact name that changed. This covers `listen` lines, JSONL and webhooks, the MCP
buffer, notifier and wait results, every `zalo_*` reply, `msg history` / `msg search`, `conv` lists, `friend`
and `group` commands, mentions, quoted messages (`replyTo`), reactions, typing and group events.

| Field | On a message | Meaning |
|---|---|---|
| `senderName` | yes | the name to show: the owner's alias when one is set, else the contact name, else the name the message carried, else the current profile name. **Changed in 3.0:** in 2.x it was the name the message carried |
| `senderAlias` | yes | the alias, or `null` |
| `senderZaloName` | yes | the name the message carried (the stored snapshot, never rewritten) |
| `senderDisplayName`, `senderDisplayNameSource` | yes | the current label and where it came from: `alias`, `phonebook`, `contact`, `zalo`, `display` or `uid` |
| `displayName` / `dName` / `dpn` / `inviterName` | a person, a `listen` event, a pending member, an invitation | the same alias-first value in the field that already existed |
| `alias`, `zaloName` | a person | the raw values beside it |

**Stored rows are never rewritten.** `zalo.db` keeps the name each message carried; the alias is applied when a row
is shown or returned. A 1-1 conversation is titled by the alias when shown; a group's title never is.

**Where the aliases come from.** A `listen` or `mcp start` daemon reads the account's alias list at start, again
about 1.5 s after Zalo's `alias` control (an alias set, changed or removed on any device) and every 7 days.
A read that failed is tried again up to three times. It keeps the snapshot in the account's database (`user_aliases`, carried by `db export`) so one-shot commands use it
without a request, and it retitles the stored 1-1s whose alias changed. A failed or partial read never replaces the
snapshot (an absent entry means the owner removed that alias, so only a complete read counts). A `profile` control
(the account's own name changed on another device) rereads the account's name. An incoming direct message costs no
alias request: the daemon's snapshot answers it.

## Lists and messages never wait for Zalo

The MCP replies that show many people (`zalo_list_conversations`, `zalo_get_history`, `zalo_get_messages`,
`zalo_list_threads`, `zalo_search_threads`) are named from the store alone (`src/core/stored-names.js`): alias, contact
name, Zalo name, else the name the messages carried. What the store cannot name is asked beside the reply, and that
reply carries `namesPending: true`: read again a few seconds later for the names.

| Who is asked | When |
|---|---|
| A person no profile was ever read of | when shown, once for all callers together |
| A person whose kind of account no profile said yet (`accountKind`) | when `zalo_list_conversations` shows kinds (`include: ["state"]`), once per server start |
| The other person of a 1-1 conversation | when its newest page is read, if last asked more than 5 minutes ago |
| People of a request Zalo refused as too many (221), or whose profile it did not give | not within the next hour; the stored names stay |

With [`clientEvents`](configuration.md) on, an `account_state_changed` event says `aliases` or `names` once the store has a
changed name. `zalo_lookup_user` still asks Zalo at once.

## Messages restored from the phone

A phone-backed restore (`zalo-agent sync`) resolves each sender before it stores a batch: a 1-1 conversation's
identity comes from the conversation map, anyone else's from a batched profile lookup. Group identities never become
sender names, and no identity is guessed from message text or the conversation name. A sender that cannot be
resolved keeps its id with an empty name and is tried again by a later restore; a later restore can also fill a
missing id or an empty name, but never replaces a known id or a name already stored.

## Notes

- A restored message that did not carry its sender's original name gets the name the profile has at restore time;
  past names are not reconstructed.
- Profile lookups are best-effort: with no alias or profile available, a person is shown by their id.
- One-shot commands show current names with batched alias and profile requests, never one request per message, and
  open no second listener.
- Existing rows are enriched only by a later restore; restarting the MCP server or reading history does not rewrite
  them. Back up the account database first (`zalo-agent db backup -o <file>`); a restore needs a tap on the phone.
