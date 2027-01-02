---
name: zalo-guarded-actions
description: Handle Zalo actions that are asked about first - recalls, deletes, removing or blocking people, leaving or disbanding groups, hidden chats, zCloud cleanup and every raw zalo_write - with dryRun, confirm, ticket and secure approval links. Use it before any destructive or irreversible zalo_* MCP call, when a reply says confirmationRequired, pinRequired or approvalPending, and for zalo_read and zalo_write.
---

# Guarded actions

Actions Zalo asks about before doing them are guarded. They take three extra inputs:
- `dryRun: true`: say what would happen, send nothing (`{dryRun, sent: false, action, wouldDo, target, irreversible}`);
- `confirm: true`: go ahead;
- `ticket`: only to repeat a call after the owner approved it on a secure page.

## Which actions

`zalo_undo`, `zalo_delete_message`, every real `zalo_write`, and these actions: `zalo_group` `leave`, `remove_member`, `remove_admin`, `transfer_owner`, `block_member`, `disperse`, `disable_link` (and `settings` turning join approval off); `zalo_friend` `reject`, `undo`, `remove`, `block`; `zalo_conversation` `unhide`, `hidden_pin_reset`, `delete`, `forget`; `zalo_reminder` `remove`; `zalo_note` `remove`; `zalo_poll` `lock`; `zalo_label` `delete` (and an `update` that drops a label); `zalo_catalog` `delete`, `delete_product`; `zalo_bank` `remove`; `zalo_auto_reply` `delete`; `zalo_quick_message` `remove`; `zalo_profile` `delete_avatar`, `presence_resume`; `zalo_cloud` `apply`; guarded `zalo_official` commands (deletions, `oa purchase confirm-order`, `oa call consent-request`). `dryRun` on an unguarded action is refused.

`zalo_group` `upgrade_community` and `verify_message` are not for you, confirmed or not: the owner does them in Zalo or their chat client.

## Ask the user once, then follow the answer

The first time you reach a guarded action, stop and ask the user how they want these handled:
1. always ask them first;
2. let you confirm on your own for some kinds of action (name them);
3. never do them.

Remember the answer the way you and the user agree on (your memory, the project's rules, its CLAUDE.md or AGENTS.md) so you do not ask again. Send `confirm: true` only where they allowed it. When unsure, run `dryRun: true` and show the user the `wouldDo`.

## What the server's confirm mode changes

The deployment sets `confirmMode`; a reply tells you which applies.

- **`agent`** (default): without `confirm: true` the call is refused with `confirmationRequired: true`, `wouldDo`, `target` and `retryWith: {confirm: true}`. Nothing was sent.
- **`human`**: the server asks the user itself. Your `confirm` does not answer for them.
  - A client that supports forms shows them a yes/no form in the call; a decline means do not retry.
  - Otherwise (including every HTTP call), the reply carries a one-time `secureUrl` (valid 5 minutes) and `retryWith: {ticket}`. Give the link to the user; once they approved there, repeat the same call with the `ticket` (it works once, for that account, action and target).
- **`off`**: nothing is asked, except `zalo_write`, which always needs `confirm: true`.

The owner may set this for you alone (`zalo_inbox` `whoami`, `agent.powers.risky`): `ask` works as `human` whatever the mode; a list names the kinds your own `confirm: true` settles, every other kind asks him; `account` is the mode above.

`approvalPending: true` (no link in the reply): the owner got the approval page elsewhere, for example in his console. Repeat with `ticket` once he says it is done.

The approval page may ask the owner for a password or PIN. Never ask the user for a password, a PIN or any secret in chat. The same goes for hidden-chat PINs: a `pinRequired` reply carries its own `secureUrl` and `ticket`.

## Raw endpoints: `zalo_read` and `zalo_write`

- `zalo_read`: omit `name` to list every read-only endpoint no other tool covers (sticker and GIF catalogs, profile rank, block list, nicknames, delivery and seen status, group quota and role, …) with its arguments; then `{name, args}`. It changes nothing. `translate` (`args: {msgId, to?}`) hands that one message's text to Zalo for its translation: use it only when the user asks for exactly that message.
- `zalo_write`: omit `name` to list every state-changing endpoint, each with `risk` (private, visible to others, destructive), its arguments, `verified` (a live success was seen) and a `note` when not. Always call it with `dryRun: true` first: the reply is the request that would be sent. Then `confirm: true`, even where the confirm mode is `off`. Try an unverified write on something disposable first.
- Enum-like arguments take Zalo's own names or numbers, as `list` shows them; ids are strings.

## When a call is refused

A refusal says why in its error text and names the argument to fix. Fix that; do not repeat the same call. Refusals tied to whom you act for (`CALLER_LEVEL`, `OUTSIDE_SENDER_RULE`, `FOR_MSG_REQUIRED`) are explained in the zalo-routing-agents skill.
