# Agent notes — the background behind `AGENTS.md`

`AGENTS.md` carries **rules**, and this file carries everything a rule points at: the annotated
tree, the lookup tables, the command sequences, and the incidents that produced each rule.
`AGENTS.md` (and its copy `CLAUDE.md`) stays under 40,000 characters, where Claude Code starts to
warn about a long `CLAUDE.md`. Until 2026-11-25 the cap was 24,000 bytes, because Google Antigravity
silently truncated a longer rule file; the owner no longer uses Antigravity, so that cap was
dropped. The split stays: a rule is read on every session, its background only when needed.

This file has no size limit. When a rule in `AGENTS.md` needs a paragraph of justification, the
rule stays there and the paragraph comes here.

---

## Repository layout (§2)

```
src/
├── index.js              # Commander entry point — registers every command group
├── commands/             # One file per command group; each exports register<X>Commands(program)
│   ├── login.js  msg.js  friend.js  group.js  conv.js  account.js  profile.js
│   ├── poll.js   reminder.js  auto-reply.js  quick-msg.js  label.js  catalog.js
│   ├── listen.js sync.js  mcp.js
│   └── oa.js     oa-init.js   oa-listen.js
├── zalo/                 # The protocol layer, a library the app uses: imports nothing from core/utils/commands/mcp
│   ├── index.js          # Its public entry (src/zalo/README.md says what the caller must inject)
│   ├── kernel/ api/ listener/  login, client (session making), socket (see below)
│   ├── custom/           # Hand-built calls: pin, forward, group history/invite/settings/visibility, gid
│   ├── transfer-sync/    # cmd 590/591 transfer sync: transfer rules, channel, downloads, assets, message types
│   ├── queues/           # Offline queue, 601 control queue, 532 queue acks
│   └── format/           # Message text: markdown, mentions, urgency, long-text split, text extraction
├── core/                 # Session, storage, and sync primitives
│   ├── zalo-client.js    # API singleton + autoLogin/clearSession (sessions are made by src/zalo/client.js)
│   ├── credentials.js    # CONFIG_DIR (~/.zalo-agent-cli), 0600 credential files
│   ├── accounts.js       # Multi-account registry + per-account data dir wipe
│   ├── oa-client.js      # Official OA REST client
│   ├── db.js             # SQLite (better-sqlite3-multiple-ciphers, WAL) message/thread cache
│   ├── sqlite.js         # the one SQLite driver import (better-sqlite3-multiple-ciphers) and the keyed opener
│   ├── sync.js           # SyncManager — socket backfill, gap tracking, freshness debounce
│   ├── sync-v2/          # transfer-sync-v2 — the REAL phone-backed history restore, over src/zalo/transfer-sync
│   │   ├── index.js      # SyncV2.restore() — socket cmd 590/591 conversation + message rounds
│   │   ├── media.js      # the ONLY media downloader
│   │   ├── zcloud.js     # the local zCloud index (the REST client is src/zalo/zcloud.js)
│   │   └── reactions.js  # the reaction backlog stored (the request is src/zalo/listener/reactions.js)
│   ├── daemon-channel.js # loopback HTTP transport to a running daemon (transport only)
│   ├── daemon-sync.js    # the sync stage bodies daemon-channel injects as runners
│   ├── lock.js           # daemon.lock — one listen/db writer per account
│   └── live-store.js     # live socket events → rows (shared by listen, mcp, sync)
├── mcp/                  # MCP server
│   ├── mcp-tools.js      # SOURCE OF TRUTH for the MCP tool list
│   ├── mcp-server.js     # stdio transport
│   ├── mcp-http-transport.js  # Express + StreamableHTTP + bearer auth + /health
│   ├── mcp-config.js     # ~/.zalo-agent-cli/mcp-config.json defaults & merge
│   └── message-buffer.js  thread-filter.js  thread-name-cache.js  notifier.js
└── utils/                # Pure helpers (bank BINs, proxy masking, QR, output, quote, …)
skills/                   # Agent Skills: skills/<name>/SKILL.md + references/, shipped in npm; zalo-cli/references/ is the command reference
docs/official-account.md  # Full OA reference (Vietnamese)
docs/agent-notes.md       # This file
tests/                    # Test suite — see tests/README.md
├── helpers/              # sandbox (temp HOME), CLI harness, target guard, live gates
├── unit/                 # Offline: accounts, credentials, lock, db, mcp-config, oa-client, helpers
├── cli/                  # Offline: full command-surface manifest + pre-network validation guards
├── e2e/                  # Live, tiered 1–5 by blast radius; gated behind ZALO_TEST_LIVE=1
├── run-e2e.js            # Orchestrator — runs tiers sequentially, one process each
└── targets.json          # Disposable live targets (GITIGNORED; template in targets.example.json)
```

### Per-account runtime storage

```
~/.zalo-agent-cli/
├── accounts.json                 # Registry (0600); changed under accounts.json.lock, replaced atomically
├── accounts.json.bak             # The registry before the last change
├── credentials/cred_<ownId>.json # Session credentials (0600)
├── mcp-config.json               # Optional MCP config
├── sync-assets/<build>/          # transfer-sync-v2 decryption assets, one folder per build, shared by every account
├── zalo-web-version.json         # The protocol version Zalo's chat page declares, read at most every 6 h (src/core/api-version.js)
├── accounts/<ownId>/
│   ├── zalo.db                   # SQLite cache (messages, threads, contacts, sync_state, sync_gaps); SQLCipher since 3.0
│   ├── trusted-device.json       # The device identity of the official QR login: private key + linking secret (0600)
│   ├── dr-config.json            # Disaster-recovery numbers the last login learned (0600)
│   ├── sock-anomaly.json         # The week's socket error history for the retry table (0600)
│   ├── unknown-acts.json         # Socket control acts this client does not know, counted
│   ├── voice-text.json           # Voice-message transcripts a running daemon heard
│   ├── cloud-key-auto.json       # The daemon's own zCloud key requests: a failed try, a phone refusal (src/core/after-login.js)
│   ├── media/                    # Auto-downloaded attachments
│   ├── sync/                     # open-sessions.json, the sessions on the phone; an older zproto-cache/ (read as a fallback)
│   ├── daemon.lock               # Held by a running `listen` daemon or `mcp start`
│   └── daemon-channel.json       # Loopback port + token of that daemon's upload channel (0600)
└── qr.png
```

---

## Windows traps that fail silently (§5)

Each of these reports success, or names the wrong cause. They were all learned the expensive way.

- **Git Bash `kill` does not work on native Windows PIDs** — both `kill -TERM` and `kill -0` report
  success while the process runs on. Use `Stop-Process -Id <pid> -Force` and verify with
  `Get-Process`. A `daemon.lock` PID is a number in a file, not proof of life.
- **MSYS rewrites any argument starting with `/`.** Every Zalo reaction code starts with `/`, so set
  `MSYS2_ARG_CONV_EXCL="*"` for `msg react` and `msg send --react`.
- **Backslashes do not survive being written through the shell.** Use forward slashes; write scripts
  to a file rather than `node -e` when they contain escapes.
- **PowerShell `Start-Process` does not inherit `$env:X` set earlier**, and its child may die with
  the session. For a daemon, use `nohup … &` from Bash.
- **git reads `.gitattributes` from the working tree, not your checked-out commit** (§13).
- **The Cowork/Claude mounted shell is slow on this tree.** A recursive `find`/`grep` over a repo
  with `node_modules` takes minutes through the mount; use the native shell (PowerShell, or
  `git grep` / `rg`) for anything recursive.

---

## Numbers repeated across docs — sources and check commands (§10)

| Invariant | Current | Source of truth | How to check |
|---|---|---|---|
| CLI commands | **362** invokable leaves (253 personal + 109 OA/ZBS/Social/Bot) | the live commander tree | walk it (see below) — counting strings in `tests/cli/surface.test.js` gives the wrong answer |
| Command groups | **45** containers — 27 top-level + 11 OA subgroups + 3 ZBS subgroups + `mcp webhook` + `account security` + `cloud key` + `bot webhook` | the live commander tree | walk it. The number of `register*` calls in `src/index.js` is neither number: `oa` registers 11 nested subgroups of its own, and `login`/`sync` register leaves, not groups |
| MCP tools | **39** | `src/mcp/mcp-tools.js` | `grep -c 'server.registerTool' src/mcp/mcp-tools.js` |
| OA/ZBS/Social/Bot commands | **109** (70 `oa` + 18 `zbs` + 6 `social` + 15 `bot`) | `src/commands/oa.js` + `src/commands/oa/*.js`, `src/commands/zbs.js`, `src/commands/social.js`, `src/commands/bot.js` | `node scripts/count-surface.mjs`. `zbs` counts with `oa`: both are the official API on the OA's OAuth token, so "personal" stays the unofficial surface |
| Offline tests | **7172** as of 2026-12-25 (7163 pass, 9 skipped, 0 todo; Linux, Node 26, CI) | `npm test` | the run's own summary line |

The test count is a snapshot, not a contract — re-measure rather than trusting it. It has been
reported wrong before: a count of 1153 came from globbing only `tests/`, omitting the suites that
then lived next to their module in `src/`. Since 2026-11-06 every test is under `tests/` (the seven from `src/` moved
to `tests/unit/` and `tests/cli/`; they had also been shipping in the npm package, which publishes `src/`).

The MCP tool list has drifted before — docs claimed 4 tools while the code registered 7.

### Counting the CLI surface — walk the tree, do not count strings

Two sessions got this wrong on the same day, in opposite directions, and both
answers looked reasonable:

- **201** came from grepping quoted strings out of `tests/cli/surface.test.js`.
  That sweeps up `FLAG_CONTRACT` keys and quoted text inside comments, which are
  not commands.
- **204** came from walking the tree but missing that `update` is registered
  inline in `src/index.js` with `.command("update")` rather than through a
  `register*Commands` function, so a walk of those functions cannot see it.

The number to quote is **invokable leaf commands**: what a user can actually
type. It excludes the 39 group containers (`msg`, `oa`, `oa follower`, `zbs`, ...),
which is the convention `command-reference.md` already uses.

To measure it, parse the import/call pairs out of `src/index.js` rather than
hardcoding them — three exports do not follow the plural pattern
(`registerListenCommand`, `registerOACommands`, `registerMCPCommands`), and
guessing those names silently drops OA's 70 commands and MCP's 3. Load each into
a fresh `Command`, walk it, count nodes with no children, and add the inline
top-level commands found by scanning `src/index.js` for `.command("...")`.

Measured (2026-10-21): **222 leaves, 24 containers, 246 nodes**. Measured again 2026-10-26, after `msg search`: **223 leaves, 24 containers, 247 nodes**; after `read`: **225 leaves, 25 containers, 250 nodes**; after `write`: **227 leaves, 26 containers, 253 nodes**; after `account status` (2026-10-28): **228 leaves**.
By group: group 35, oa 32, friend 26, msg 25, conv 21, top-level 12, profile 14,
catalog 10, account 8, poll 7, mcp 7 (`start`, `wait`, `mark-read`, and the four `webhook`
leaves), reminder 6, fleet 6, bank 5, auto-reply 4, quick-msg 4, label 2, read 2, write 2, listen 1. (Was 190 at `99d5a97` before `mcp` gained `wait` and `mark-read`, and
184 at `a719c99` before `conv` gained pin/unpin/archive/unarchive
and `msg` gained pin/unpin.) A separate audit confirmed zero drift between that live tree and the
manifest in `tests/cli/surface.test.js`, in both directions, so the manifest is
trustworthy as the *contract* even though counting its string literals is not
how you get the number.


### Why AGENTS.md says to plant a sample in the leak check

A check that only ever prints "clean" is indistinguishable from a broken one.
It is the same green-check-hiding-a-problem shape as the four commands that had
never once worked while every test passed: nothing in the output distinguishes
"looked and found nothing" from "did not look". The leak check has three
categories and a denylist it reads from disk, so it can degrade silently in at
least two ways — a regex that no longer matches, and a terms file that is
missing or empty. Planting one sample per category and confirming a non-zero
exit is what separates those. `.agents/check-wiki-leaks.sh` exits 2 rather than
0 when the terms file is absent for the same reason.

### The copyright holder's name is the one intentional leak-check exception (2026-10-13)

The 2.0.1 relicense put the author's name in `LICENSE`, `NOTICE` and the README
license line. That string had been on the confidential-terms denylist since the
2026-09-30 scrub, which treated it as identity data from chat fixtures. Two
different things share one string: a name inside test data is a leak; a
copyright holder named on the licensor's own license is the point of a license.

The maintainer confirmed it is intentional. So the entry was removed from the
gitignored `.agents/confidential-terms.txt` (one exact line, matched by
whole-line equality rather than substring), and AGENTS.md section 10 now states
the exception with its date instead of claiming "0 on every remote ref".

The removal was verified, not assumed. A page carrying the README license line
exits 0. A planted company term, a planted 19-digit id, and each of the six
remaining personal-name terms still exit 1. The point of that last check is that
editing a denylist can silently weaken it; it is cheap to prove it did not.

Any other occurrence of that name outside those three files is still worth a
second look: the exception is for the license notice, not a general permission.

### Public files name no Zalo client (2026-11-13)

Which Zalo app a behavior was read from, its build numbers, module names and capture files are
private research and stay in `agent/`. Public text says what Zalo does, or "as Zalo does"; the
user's own other session is "another Zalo session". `tests/unit/no-client-references.test.js`
scans tracked and unignored files. Commit messages are not scanned: check them by hand.

### Why the wiki check flags 12 digits and the test flags 15

They do different jobs, so they are not meant to be equal.

`tests/unit/no-real-ids.test.js` runs over code, tests and fixtures, where fake
ids must be allowed (it has a convention for them) and where 13-digit epoch
millisecond values are normal. Real Zalo ids are 18 or 19 digits, so a 15-digit
floor misses nothing real and keeps the false-positive rate near zero.

`.agents/check-wiki-leaks.sh` runs over prose. It has no allowlist and no fake
convention, and wiki pages should contain no long digit run at all, so the
stricter 12-digit floor costs nothing: the wiki currently has zero hits. If a
wiki page ever needs an epoch-millisecond example the check will flag it, which
is the right nudge toward a placeholder.

Do not "align" them by lowering the test (its convention depends on the floor)
or raising the script (the wiki has no review gate and no test run in front of it).

### What CI actually runs

AGENTS.md section 6 says CI runs "exactly these". It runs `npm run lint`,
`npm run format:check` and `npm test` (not the auto-fixing `npm run format`),
then `node src/index.js --version` and `--help`, and a final step that imports
every `tests/e2e/*.test.js` file with no live session. The sentence is left as
written because the byte budget on AGENTS.md could not afford the exact wording.

### Four commands that had never once worked

The crash-only-assertion rule in AGENTS.md section 12 comes from this: four
commands were found in a single day to have never worked at all, each hidden
the same way. Until 3.0 this CLI reported an API failure as a printed `✗` and
exited 0 (it exits 1 since), and an assertion that only checks the process did
not crash still cannot tell a working command from one answering wrongly. Assert the success the command
claims, not the absence of a stack trace.

Never scrape human-mode output for a value you will write back: the auto-login banner is the first
`●` line, and the tier-3 bio restore once wrote that banner over a real bio. Read with `--json`, and
refuse the write when the read failed.


---
## Release: how a version reaches npm (§8)

Since 2.5.x a release is a pull request, not a reset. Work lands on the version branch
(`v2.5-dev`, `v3.0-dev`), the version bump is a commit there, the branch is merged into `main` by
PR, and the tag goes on the merge commit (`v2.5.7` → PR #17, `v2.5.8` → #18, `v2.5.9` → #19). The
step-by-step checklist, including what follows in the wrapper and the wiki, is `docs/RELEASE.md`.

The earlier scheme — one branch per release reset to `main` and force-pushed, then re-tagged — is
retired. It left a branch and a tag with the same name (`v1.0.5`, `v1.1.0-beta1`, `v2.0.0`), which
made every `git` reference to that name print `refname is ambiguous`. Those branches were deleted
on 2026-11-03; the tags are the only name a release has.

### Why `v3.0-dev` must not merge `main` with `-s ours` (§7)

Between 2.5.7 and 2.5.9 every merge of `main` into `v3.0-dev` was a "keep this branch's tree"
merge (`363f139`, `e7bfadc`, `c30ba3d`). That was safe only because each 2.5.x fix was written on
v3 first and re-applied to 2.5 by hand (the duplicate pairs `04ba225`/`2c0b3a1`,
`4138a48`/`c4e558b`, `5f938d0`/`5736fb9`). An `ours` merge tells git that `main` is fully
incorporated while taking nothing, so the first time a change is made on 2.5 *first* and the next
merge is again `ours`, that change is gone from v3 and `git log --merges` will insist it arrived.
`src/zalo/format/split-message.js` was checked identical on both branches on 2026-11-03, so nothing had
been lost by then. The rule now: write a shared fix where it is found, `git cherry-pick -x` it to
the other branch, and merge `main` into v3 only as a real merge.

A GitHub Release created from the tag triggers `.github/workflows/publish.yml`, which publishes
`@ardennguyen/zalo-agent-cli` with `--provenance`. Never run `npm publish` manually.

It authenticates with **npm trusted publishing**, not a token: on npmjs.com the package lists this
repository and `publish.yml` as its trusted publisher (with "Allow npm publish"), and the job's OIDC
identity (`id-token: write`) is exchanged for a short-lived credential. That needs npm >= 11.5.1,
which older Node lines did not ship (Node 22 has npm 10), so the workflow upgrades npm to ^12.2.0 before anything else. The repository's old
`NPM_TOKEN` secret is unused. It replaced one that silently expired (set 2026-07-05; the publish of
2.0.0 on 2026-10-13 got a bare `404 Not Found - PUT`, which is how npm reports a rejected
credential). If a publish ever fails the same way now, check the trusted-publisher entry on
npmjs.com (repository, workflow filename, environment left empty) before suspecting the code.

### Things the checklist does not say (as of 2026-11)

- A release PR into `main` merges only with the owner's admin bypass (`gh pr merge --admin`), and
  only after he approved the release: the `main` ruleset's history rule and its allowed merge method
  do not let an ordinary merge through.
- `publish.yml` runs as it stands **at the tag**. Fixing the workflow means moving the tag (safe only
  before anything was published from it) and recreating the Release.
- A publish can take about 10 minutes to show: poll `npm view <pkg> version --prefer-online` and look
  for `+ <pkg>@<version>` in the job log before deciding it failed.
- Pass `-R ardennguyen/zalo-agent-cli` to `gh` where the default repo matters.
- **The package is a bundle (from 3.1.0).** npm ships `dist/` built by `scripts/build.mjs`
  (`prepack`), not `src/`. A new read of a file next to the code (`__dirname`, `import.meta.url`) or a
  spawn by path breaks only in the published package: add it to the build's defines and asset copy,
  or avoid it.


---
## The protocol layer is ours (§13)

From 3.0.0 the engine speaks Zalo's protocol with its own code. No third-party Zalo client is installed,
patched or bundled, and nothing runs at install time (the SQLite driver, `better-sqlite3-multiple-ciphers`, ships prebuilt binaries). Every request is
written to the wire format Zalo expects: reference material is read, never copied or run (D11; private notes
in `agent/docs/`), and a deliberate difference is recorded with its reason.

### Where each piece lives

- `src/zalo/kernel/` — what every call shares: the session context a login fills in (`session.js`), the session
  cipher for `params` and replies (`cipher.js`), the login cipher used before a session key exists
  (`login-cipher.js`), the cookie jar (`cookies.js`), the transport with Zalo's header sets, redirects,
  timeouts and reply envelope (`http.js`), the table runner every endpoint definition goes through
  (`endpoint.js`), the bound helpers for hand-built calls (`bound.js`), and lossless ids in JSON text
  (`json-ids.js`).
- `src/zalo/api/*.js` — the endpoints, one module per area: `messages`, `upload`, `actions`, `conversations`,
  `groups`, `people`, `profile`, `business`, `boards`, `session`. Each module's docblock lists the wire facts it
  follows and the behavior that is ours rather than Zalo's.
- `src/zalo/api.js` — composes the areas into the one api object that commands, MCP tools and the daemon read
  (the MCP tools and the daemon through `src/core/live-api.js`, so a re-login is followed).
- `src/zalo/listener/` — the chat socket: frame header and payload decoding (`frames.js`), routing to typed
  events (`dispatch.js`), the event objects (`models.js`, `group-events.js`, `friend-events.js`), and the socket
  itself (`listener.js`).
- `src/zalo/{login,qr-login,client,logout,official-logout,kickout,socket,retry,maintenance}.js` — logins, making a
  session (`client.js`: options, proxy fetch, saved and QR login), logout, the kick reason, the socket supervisor
  and its retry table. The identity this client announces (API version, type 30, device label, headers) lives
  only in `src/zalo/profile.js` (D3, D4).
- `src/zalo/{reads,writes,web-call}.js` — the `read` / `write` tables of Zalo's other endpoints. The
  answers of the two local reads are registered by the app (`src/core/local-reads.js`).
- `src/zalo/custom/`, `receipts.js`, `zcloud.js` — calls the session object does not make or makes wrong (pin,
  forward, group history, settings, invite, visibility, gid decrypt, media renewal, paced profile lookups), the
  seen/delivered receipts, and the zCloud REST client.
- `src/zalo/transfer-sync/`, `queues/`, `listener/{keepalive,socket-tap,reactions}.js` — the protocol half of
  transfer sync, the offline/control queues and their acks, and the raw socket readers. What they store is the
  app's: `src/core/sync-v2/`, `live-store.js`, `self-heal.js`.
- `src/zalo/format/` — message text (markdown, mentions, urgency, the long-text split).
- **The boundary.** Nothing under `src/zalo/` imports `src/core`, `src/utils`, `src/commands`, `src/mcp` or
  `src/index.js`; the caller injects paths, the proxy, loggers and the local reads. ESLint
  (`no-restricted-imports` on `src/zalo/**`) and `tests/unit/zalo-boundary.test.js` enforce it. Public entry:
  `src/zalo/index.js`; `src/zalo/README.md`.

### The wire-diff golden files

`tests/unit/wire-<area>.test.js` drives each area through the fake Zalo and records what went on the wire:
method, host, path, the decrypted `params` with their key order, and the reply the caller gets. Each case is
checked against `tests/helpers/wire-diff/golden/<area>.js`, a reviewed `.js` module with fake ids only (not a file
under `tests/fixtures/`, so the CRLF trap does not apply). `tests/helpers/wire-diff/allow/<area>.js` lists every
intended difference from the expected wire format with a `why`.

To change a request on purpose: change the code, run `node tests/helpers/wire-diff/record.mjs <area>`, read
`git diff tests/helpers/wire-diff/golden/<area>.js` line by line, and commit the golden file with the code. A
golden entry is a claim about the wire; a rewrite nobody read is how a wrong value would hide.

### Watching for a protocol change

Zalo changes its protocol without notice, and a change shows up first as a refused request, a new error code or an
unknown frame, not as a crash. When it changes:

1. Work out what changed (endpoint paths, the `params` each call seals and their order, command ids, the announced
   version). Reference material stays local (D11; the private notes in `agent/docs/`).
2. For each difference, change the area module, re-record its golden file and review it, and add or update the
   `allow` row if we deliberately differ.
3. If the announced version moved, update `DEFAULT_API_VERSION` in `src/zalo/profile.js` and the docs that quote it.
4. Run the gate, then the live tiers that cover the changed flows before releasing.

---

## Why the rule files are two byte-identical copies

`AGENTS.md` and `CLAUDE.md` hold the same bytes because Claude Code reads only `CLAUDE.md` and the
other agent tools read `AGENTS.md`. A pointer file was tried first and rejected: a rule an agent has
to follow a link to read is a rule it will skip. Until 2026-11-25 there were four copies, with
`.clinerules` (Cline) and `.cursor/rules/project.mdc` (Cursor); the owner decided to keep only the
two files, so those two were deleted and `tests/unit/rule-files.test.js` now checks the two that remain.

Until 2026-09-29, `.gitignore` listed `AGENTS.md`, `CLAUDE.md` and `.agents/`, so the ruleset's own
opening claim — "this file is committed and is the canonical ruleset" — was false. Every rule an
agent followed, and every correction written into it, lived on one machine and reached no clone, no
CI and no reviewer. Two sessions updated the test-count invariant on the same day and both edits
were local-only. The files are tracked now; write them as if a stranger will read them, because one
can.

### The shared section (2026-11-25)

The section "Owner's standing rules (shared across repos)" is the same text in the `AGENTS.md` of
the engine, the wrapper and the owner's two private product repos. It is the owner's working rules
(test placement, agent budget, acting while he is away, relayed approvals, secrets, identities,
git with several sessions). Before it existed those rules lived partly in one agent's memory folder,
which only sessions started in one folder ever loaded, and partly in one repo's rule file; agents
working in another repo never saw them. A public repo carries each rule without private detail:
"the owner's test server" stands for the host, whose commands are in the gitignored
`agent/docs/test-server.md`.

`.agents/` is still ignored on purpose: it holds machine-local overrides and absolute paths, which
must not follow the repo to another machine. A copy there would be redundant context, not extra coverage.

---

## Incidents behind §13

### The 2026-09-18 file-content anomaly

`zalo-agent-cli/package.json` briefly reverted to a state matching the older pinned version of
`zalo-mcp`. Git history was confirmed clean, so it was not a checkout or reset. Cause unidentified.
Hence the rule: re-read a file after writing it, especially when another agent or process may be
running in this folder tree.

### Two anomalies that turned out to be mundane (2026-09-19)

Both were traced during the test-suite work, and neither was mysterious:

1. `tests/fixtures/document.pdf` was rewritten in place by an installed PDF handler, turning a
   hand-written 453-byte PDF 1.4 into a 4674-byte linearized PDF 1.6.
2. Credential files under the test home were owned by `BUILTIN\Administrators` and undeletable,
   because `zalo-agent login` had been run from an elevated PowerShell — confirmed by the user,
   after the agent had first attributed it to something vaguer.

So before recording an anomaly as "cause unidentified", check file ownership and ACLs (`Get-Acl`),
whether an external handler or editor touched the file, and whether the command was run elevated —
then ask the user rather than guessing.

### Elevated login: diagnosis and recovery

Nothing in this tool needs elevation. Running `zalo-agent login` from an elevated shell leaves
credential files owned by `BUILTIN\Administrators`. An unelevated session can then read and rewrite
them but not delete them, so `logout --purge` and `account remove` fail with `EPERM` while
everything else appears to work. Full diagnosis and recovery steps are in the environment-gotcha
section of `agent/work/transfer-sync-v2/NOTES.md` (gitignored — local only).

### `.gitattributes` and line endings

Git's system config on this machine sets `core.autocrlf=true`. `.gitattributes` (added 2026-09-28,
commit `69b2793`) sets `* text=auto eol=lf` and marks `tests/fixtures/** -text`. Two problems it
fixed:

1. `tests/fixtures/notes.txt` and `data.csv` are pinned by size and SHA-256 in
   `tests/fixtures/index.js`. A CRLF checkout grew them from 358 to 367 and from 149 to 152 bytes,
   so `verifyFixtures()` reported "the file changed on disk" and
   `tests/unit/image-metadata.test.js` failed on every Windows clone — while `git status` stayed
   clean, hiding the cause.
2. `npm run format` rewrote every file to LF (prettier's `endOfLine` default), leaving ~115 files
   listed as modified by `git status` with zero content change.

Two consequences that are not obvious:

- **`git add --renormalize .` or a broad `git add` stages the corruption**, because the fixtures are
  `-text`. That breaks CI for everyone, since CI runs on Linux where the bytes were always correct.
  Restore with `rm tests/fixtures/notes.txt tests/fixtures/data.csv && git checkout -- tests/fixtures/`
  and confirm with `node --test tests/unit/image-metadata.test.js`. There is no renormalization
  sweep owed: every tracked text blob is already stored LF.
- **Git reads `.gitattributes` from the working tree, not from the commit you have checked out.** A
  stray untracked copy on a branch cut before `69b2793` puts `-text` in force *there*, so CRLF
  fixture copies become a real difference against the LF blobs and `git rebase` aborts with "cannot
  rebase: You have unstaged changes" naming only those two files. Rebasing onto `69b2793` is
  otherwise fine — this is not a reason to adopt a "merge, never rebase" rule. Pre-flight such a
  branch with `git status --porcelain` empty, no untracked `.gitattributes` in the worktree, and
  `git rebase --abort` first if an earlier attempt died.

Because `eol=lf` overrides `core.autocrlf`, the working tree is LF on Windows too — so a file's
on-disk byte count equals its blob byte count, which is what makes the size of
`AGENTS.md` measurable with a plain `wc`.

### One WebSocket per account

Zalo permits one web session per account. `listen`, `mcp start`, `sync-mobile` and a Zalo session
in a browser cannot coexist; a duplicate closes the connection with code 3000, and that is fatal by
design.

A non-inline attachment can only be sent over a socket, so `msg send-file` / `send-image` used to
open their own — and Zalo evicted the running daemon, losing every message that arrived during its
~6s reconnect. The `sync` socket stages had the same collision and a worse workaround: they were
skipped outright while a daemon ran, so closing a coverage gap meant stop → sync → restart, and the
stop/restart opened a fresh ~70s hole with no repair path.

A daemon now publishes `daemon-channel.json` (loopback port + token, 0600) and does both jobs on its
own socket: `POST /send-attachments` for uploads, and `POST /sync/messages` / `POST /sync/reactions`,
which stream NDJSON progress back so the CLI prints the run as it happens. Callers fall back to
their own socket only when no daemon is up. `tests/unit/sync-socket-rules.test.js` fails the build
when a `run*` command in `sync.js` calls `connectListener` without first calling `getDaemonChannel`.

`src/core/daemon-channel.js` must stay a transport. The stage bodies live in
`src/core/daemon-sync.js` and are injected as `runners`, because `src/commands/msg.js` imports the
channel at the top level for `sendViaDaemon` — importing SyncV2 there would put the libzproto
decrypt stack, the CDN asset fetcher and the sqlite writes into every `msg` invocation.
`tests/unit/daemon-channel.test.js` enforces that the channel imports nothing but node builtins.

Routing a sync through the daemon removes the second WebSocket, not the phone confirmation. The
daemon must never start a phone-backed stage on its own — see the "How the daemon self-heals"
note in `src/commands/listen.js`: its own catch-up reads only Zalo's offline message queue, which
needs no phone, and it never starts `transfer-sync-v2`, which does.

A sync shares the daemon's live socket while messages keep arriving: the protocol carries the sync
commands in the same command table as the live pushes. The only limits are the phone's tap and our
own rule of one stage at a time (`daemon-channel.js`); running the restore and the reaction drain
together once lost the socket (1006). That is our limit, not the protocol's. A comment saying sync
cannot share the socket is a defect.

### A stage that loses its socket inside a daemon (2026-10-20)

A 100,000-message restore run by a daemon used to end as "partial" on any lost socket (close 1006 has
no close frame and is not on the server's retry list), and the next run asked the phone again. The
runner in `src/core/daemon-sync.js` now hands `SyncV2.restore()` a `reconnect` that **only
waits**: `waitForDaemonSocket()` watches `getApi()` until the daemon's own re-login has an open
socket that is not the one the stage lost, and the restore follows the new api
(`reconnectedApi()`, `src/core/sync-v2/index.js`). The rule the old test pinned still holds and is
still tested: a stage never starts, stops or logs in anything, because `listen` / `mcp` rebuild the
api themselves and a stage opening a socket would race that. A daemon allows 3 resumes (the CLI
allows 1); a resume can cost the owner one more phone tap, and the restore says so.

Not measured live: the resume needs a restore that drops mid-run. Offline tests cover the waiting
and the rebinding, not Zalo's behavior after a re-login.

The same change made the daemon log say what a stage is doing. `src/core/daemon-log.js` writes
each stage's parameters, phases (with elapsed time), a once-a-minute "still running" line, and its
result or failure; an event-loop stall monitor (the restore decodes and stores on the thread that
answers the socket's pings); and the socket's age plus the running stage on every drop. Profile
lookups (`src/zalo/custom/user-info.js`) are paced, retried on a rate limit, stopped when it persists, and
log Zalo's own code and message, which had never been captured: the pattern that recognizes a rate
limit (`isRateLimitError`) is a guess until a log shows the real text.

### One media downloader

There used to be three folder layouts for the same conversation, depending on which command
fetched it. `src/core/media-downloader.js` and `src/mcp/media-downloader.js` are both deleted;
`src/core/sync-v2/media.js` is the only downloader left, and everything routes through it —
`listen`, `msg history`, `mcp start`, `sync`, `sync-media`, `sync-mobile`, and the MCP tools.

Destination is `<accountDir>/media/<threadId>/` with filenames
`<YYYY-MM-DD-HH-mm>_<msgIdTail>[_n]_<name>.<ext>` (`destPath()` in that module).
`mcp-config.json`'s `media.downloadDir` is passed as `mediaRoot` and overrides the root for the MCP
server only; when it is null, `mcp-tools.js` passes `undefined` and the module falls through to
`resolve(accountDir, "media")` — the same per-account path as everything else. The
`// default: ~/.zalo-agent-cli/media/` comment `mcp-config.js` used to carry described the old
account-agnostic MCP downloader that no longer exists; it now names the per-account path.

Docs have repeatedly invented a second media path out of that stale comment. There is one path.

`wipeAccountDir()` in `src/core/accounts.js` removes `CONFIG_DIR/accounts/<ownId>` and nothing else,
so default media is purged along with the account. Attachments written outside that directory by a
configured `media.downloadDir` survive `logout --purge`, `logout --delete-history` and
`account remove`. That gap is documented as a warning in `Security.md` / `Bảo-Mật.md` and
`INSTALLATION.md`, and is **not** fixed in code.

**A custom `media.downloadDir` survives a purge.** `wipeAccountDir()` removes only `CONFIG_DIR/accounts/<ownId>`, so
media written to a directory named in `mcp-config.json` stays behind after `logout --purge` or `account remove`.
Documented in `INSTALLATION.md`; not fixed (moved here from AGENTS.md §13 on 2026-11-06 for the byte budget).

### Every text attachment was downloaded and thrown away (2026-09-29)

`classifyResponse()` in `src/core/sync-v2/media.js` decided whether a 200 carried the file or one of
Zalo's error envelopes. A lapsed CDN signature answers **200 with a JSON body**
(`{"err_code":"1","message":"Invalid signature"}`), so the body has to be read — but the sniff was
entered for `application/json` **and any `text/…`**, and its final branch was a bare
`return "throttled"`. An ordinary CSV matches neither error regex, so it reached that branch. Every
`.csv`/`.txt`/`.md`/`.log` attachment was fetched in full, discarded, and reported as rate limiting.

Measured: two healthy 149-byte `data.csv` rows stuck across four runs — `sync` at concurrency 4,
`sync-media` at 2, then at 1, then a fresh `sync --from`. Plain unauthenticated `curl` on one of the
stuck URLs returned `200`, `content-type: text/csv`, `content-disposition: attachment`, and the
full 149 bytes. Nothing was wrong with the link, and nothing the user could do would have helped.

Two rules came out of it:

- **A 200 is the file unless the body says otherwise about itself.** The sniff now runs only when a
  response has no `content-disposition` naming a file, and only classifies a body as an error when
  it parses as a JSON object carrying an error key, or is a sub-1 KB blob matching a known error
  phrase. `looksLikeErrorBody()` holds that test.
- **The summary may only report what was observed.** 403 was the catch-all's biggest occupant, and
  the code's own comment already said Zalo returns it "both for a lapsed signature and under load" —
  yet `sync-media` printed "almost certainly rate limiting, not expiry" and advised waiting. The
  verdicts are now four: `expired` (404/410 or a lapsed-signature body), `throttled` (429/5xx or a
  server-busy body), `unknown` (403, an unrecognized body, no response), and `failed`. `unknown`
  retries exactly like `throttled` — the split changed the reporting, not the policy — and
  `stats.reasons` carries the observed codes so the summary prints `HTTP 403 ×3` instead of a guess.
  A lapsed signature is renewable only by a fresh mobile sync, and not always even then: the
  `urlToRenew`/`thumbUrlToRenew` hints are mobile-only (see `message-types.js`), and a re-sync was
  measured returning the same URLs for two files and a video while refreshing one photo.

`tests/unit/sync-v2-media.test.js` covers both: a `text/csv` attachment must land on disk, and a 403
must not be reported as rate limiting — the latter partly as a source guard on `src/commands/sync.js`,
since the counters can be right while the sentence built from them is still wrong.

### Six agent sessions in one working tree (2026-09-28/29)

Six sessions shared this checkout with no isolation. What it cost:

- A commit went out carrying 37 lines another session was still writing, caught only because that
  session spoke up. Staging by explicit path — never `git add -A` or `git add .` — is the fix.
- Three sessions in 24 hours completed green work and exited **without committing**, because the
  file they had touched also held another session's unfinished change. Their work had to be
  recovered and committed later, with attribution to whoever wrote it. Snapshot such work before
  touching it: `git diff` to a patch plus copies of untracked files, under `agent/work/`.
- The stash stack is shared across worktrees, so one session can pop another's stash. Use a
  temporary WIP commit instead of `git stash`, and avoid `git rebase --autostash` for the same
  reason.
- A stale `.git/worktrees/<name>/rebase-merge/` from one interrupted rebase made every later attempt
  fail on the leftover state, reporting *that* rather than the original blocker. `git rebase --abort`
  clears it.
- `git diff --name-only` disagreeing with `git status --porcelain` meant something stateful was in
  play; it was worth chasing rather than ignoring.

Giving each new session its own git worktree costs minutes to merge afterwards. Recovering work from
a shared tree costs hours and depends on someone noticing.

### The wiki checkout holds several sessions' work

Sessions leave wiki pages uncommitted, so `git status` cannot tell whose work a page holds. Before
staging, list each dirty file's mtime and group them: the groups are the authorship waves. Commit
only files in your own window that were clean when you started, by path, EN/VN pairs together.
Before pushing, re-check every page against the source it documents: read the action handler, not
only `.option()`, because defaults are set there. A 2026-09-30 pass over nine pairs written nine days
earlier found six that needed fixes, including a backwards security claim and a remedy for a file
that no longer existed. Fix the harmful ones even when told "commit as is".

### Windows shell traps (§5)

All hit on 2026-09-28; each reports success, or reports an error that names the wrong cause.

- **Git Bash `kill` does not work on native Windows PIDs.** `kill -TERM` and `kill -0` both report
  success while the process keeps running — this nearly caused a redundant phone tap on a daemon
  that was still alive. Use PowerShell `Stop-Process -Id <pid> -Force`, and verify with
  `Get-Process` rather than trusting the PID in `daemon.lock`.
- **MSYS rewrites any argument starting with `/`.** The Zalo reaction code `/-strong` reached the
  API as `C:/Program Files/Git/-strong` and came back as error 114. Every reaction code starts with
  `/`, so set `MSYS2_ARG_CONV_EXCL="*"` for `msg react` and `msg send --react`.
- **Backslashes do not survive being written into a file through the shell.** `"F:\\Coding\\…"`
  landed as `"F:\Coding\…"`, which JS then read as escapes and stripped to `F:Codingzalo-mcp`. Same
  class: a regex written through `node -e` lost its backslash and `/^\d+$/` silently became
  `/^d+$/`. Use forward slashes — Windows accepts them — and write scripts to a file rather than
  `node -e` when they contain escapes.
- **PowerShell `Start-Process` does not inherit `$env:X` set in an earlier command**, and a process
  it starts may die when the session tears down. A daemon started that way died with "No active
  account" because `USERPROFILE` had not carried over. For a long-running daemon, `nohup … &` from
  Bash survived where `Start-Process` did not.

- **A Python heredoc that writes JS collapses escapes**, even when quoted: an escaped `\\n` arrives as a
  real newline and `\\b` as a backspace. Build backslashes (`B = chr(92)`) and run `node --check` on the
  result.
- **The Bash tool can reject a long heredoc** mixing apostrophes, backticks and `${…}` ("unexpected
  EOF"). Write the script to a scratch file and run it.
- **An override of `HOME`/`USERPROFILE` must be a literal absolute path.** `USERPROFILE=$(cygpath -w
  $HOME)` expands the *old* `$HOME`; on 2026-11-14 that ran two commands on the real home and logged
  an account in there. Briefs to other agents give the literal path.

### `zalo-mcp`: pass-through launcher and published engine dependency

Starting in `zalo-mcp` `2.0.0` (`2.0.1` adds leading `--account <id>` CLI pass-through), `mcp-server.js`
is a full pass-through launcher: when invoked with no CLI subcommand (`zalo-mcp` or `node mcp-server.js`),
it spawns `zalo-agent mcp start` and forwards `--account`, `--http`, `--auth`, `--host`, `--config`,
`--no-self-heal`, `--no-delivered-receipts`, and all global storage flags (`--env-file`, `--config-dir`,
`--credentials-dir`, `--data-dir`, `--media-dir`, `--oa-dir`). When invoked with any CLI subcommand
(`zalo-mcp [--account <id>] <cmd> ...`), it forwards all arguments directly to `zalo-agent`. (Historically,
`zalo-mcp` `1.0.x` forwarded only `--http` and `--auth` and silently dropped `--host` and `--config`.)

Its `package.json` depends on `@ardennguyen/zalo-agent-cli` (`^2.1.0` in `zalo-mcp` `2.0.x`). Whatever
version is installed in a deployed wrapper's `node_modules/` is what it actually serves, so an MCP tool
or flag added here is not reachable through `zalo-mcp` until the engine is published to npm and the
deployment runs `zalo-mcp.ps1 update` / `./zalo-mcp.sh update`.

### Where the official API docs come from

The developer docs site is a client-rendered shell. Its full text comes from
`https://docs.zaloplatforms.com/llms.txt`, which lists the products; each product has
`<P>/llms.txt` (index) and `<P>/llms-full.txt` (full Vietnamese text), single pages are at
`/docs/<P>/<path>.md`. Snapshots go in `agent/work/oa-docs-YYYY-MM-DD/`. Some appendix values (the
domain verification file and meta tag) appear only as images: never invent them. The ZBS bank BIN
list must stay fully covered by the personal `bank` alias table (`bank-helpers.test.js`).


---
## Four commands that had never once worked (2026-09-29)

Found in a single day, all by the same mechanism, none by reading code:

| Command | Defect |
|---|---|
| `msg forward` | The API is `forwardMessage(payload, threadIds, type)` with `payload = {message}` and `threadIds` an **array**. The CLI passed the msgId string as the payload and a bare string as the thread list, so the API threw "Missing message content" on its first line — every type, both `-t 0` and `-t 1`. |
| `msg delete` | The same shape. |
| `conv mute` | The API is `setMute(params, threadID, type)` with the **options object first**. The CLI passed `(threadId, type, duration)` positionally, so `params` got the thread id string and the request went out with `toid: 0`. |
| `conv unmute` | The same call. |

A fifth, different defect sat alongside them: **attachment sends always delivered**, but the
response carried no `cliMsgId`, and `msg undo` / `msg delete` refuse without one. So every image
and file the CLI had ever sent was permanently unrecallable. That is a missing return value, not a
broken command — worth keeping distinct when describing it.

### Why the suite could not see any of them

Until 3.0 this CLI caught API failures, printed a clean `✗ <message>` line and exited 0. An assertion
shaped like

```js
assert.doesNotMatch(r.all, /at Command\.|Unhandled/, "should not crash");
```

therefore passes whether the command worked or failed on every invocation in its history. The
forward assertion carried a comment rationalising it — "a clean error is an acceptable outcome" —
which is how it survived review. `msg delete`'s was `hasSuccess(...) || errorLineOf(...)`, true for
literally every possible outcome.

**An assertion that only checks "did not crash" is not a test.** Assert the success the command
claims. This is now a rule in AGENTS.md §12.

---

## The listener lifecycle, and five ways it lost messages (2026-09-29)

All five were invisible in normal operation, which is why none had a test. Fixed in `6e8584f` and
`db84dab`; guarded by `tests/unit/listener-lifecycle-rules.test.js`.

**A1 — the reconnect that actually happens recorded nothing, then claimed it had.** Gap filing sat
behind `if (reconnectCount > 0)`, and `reconnectCount` is incremented only in the `closed` handler.
Measured against a local `ws` server: **`closed` never fires for any code on the old listener's
`close_and_retry_codes` list** — it emits `disconnected`, retries internally, then emits
`connected`. Those codes are precisely the *recoverable* ones, so on the ordinary drop path no
`sync_gaps` row was written, nothing was printed, and `markConnected()` then asserted coverage over
the outage. Since `sync` is driven off exactly that advice, messages lost to a routine reconnect
were lost permanently and silently. It self-healed only after the first non-retryable close, which
set the counter to 1 for the rest of the process's life.

**A2 — the heartbeat stamped "connected" while the socket was down.** `markConnected()` means
"coverage is good up to now", and a 60s timer called it with no liveness check — through the
internal retry, the 5s re-login wait and the 30s retry wait. A crash mid-outage then left the next
launch computing its startup gap from a moment nothing was connected, and the outage disappeared.

**A3 — `mcp start` had no `SyncManager` at all.** No gap tracking, no `markConnected`, no startup
check. An agent-driven install that only ever ran `mcp start` — the deployment shape, since it is
the mode with the MCP tools and `/health` — had zero loss detection. And because it never wrote
`lastConnectedAt`, a later `listen` read whenever *listen* had last run and filed a bogus gap
clamped to the 14-day maximum over a window that was fully covered.

**A4 — Ctrl-C left a zombie holding the account's session.** `listener.stop()` emits `closed(1000)`,
indistinguishable from a real drop, so SIGINT ran the *recovery* path. Measured: ~5s after the user
sees "Stopped", the process re-logs in and opens a fresh socket — with `daemon.lock` already
released and `daemon-channel.json` already deleted. The next `listen`/`mcp`/`sync` then took the
free lock and the two sessions flapped over code 3000.

**C1 — `msg history` opened a second web session.** The DM path, and any group whose REST call
threw, called `listener.start()` with no daemon check and no lock, evicting the daemon with 3000.
Fixed by adding a `history` runner to `daemon-sync.js` and `/sync/history` to the channel route
table, so the scan pages on the daemon's own socket.

The shared bookkeeping now lives in `src/core/listener-lifecycle.js`: down-ness is observed rather
than inferred from a counter, the first drop of a flap wins, the heartbeat may not claim coverage
while down, and a deliberate stop is not a drop.

---

## The quota/retention purge: a fourth, delete-only writer (2026-11-08)

The owner approved (at-rest phase 2, WP9) a fourth writer next to the listener, sync and `msg history`'s fetch: the
quota/retention purge in `src/core/storage-quota.js`. It only deletes (plus the `mediaPrunedAt` marker that keeps a
purged media file from being fetched again), and only the process holding `daemon.lock` runs it: the daemon's timer
(`retention.purgeEvery`, 6h), or `db purge`, which goes through the daemon's channel (`POST /purge`) when one runs and
takes the lock itself otherwise. A purge raises `sync_state.retentionFloor`; `insertMessage` and
`insertMessageIfAbsent` refuse any row at or before it, so a later sync or history fetch cannot restore what was
purged. The row MACs and search entries go with each row through their delete triggers, so `db verify` stays clean.
Over a quota, caching goes on (zCloud's model): the purge runs only after `quota.graceDays` (45), until usage (the
database's pages in use, media files, the outbox) is at or under the limit. Since 4.9.0 it takes media only, as Zalo
frees space: never the last 14 days, never a message unless `quota.purgeMessages` is on, and what stays over says why
(`overReason`). Files also in zCloud go first; `src/core/cloud-proof.js` decides that from local data alone (plan, cloud
key, an index that was equal to Zalo's within 30 days, the item under the message's whole key). A miss proves nothing:
the file is then only later in line. `noteCloudPlan` is called where the plan is read anyway; add it to a new reader.

**Rules that cannot be read** (`storageRulesProblem`, `policyProblem`): the readers of settings (`resolveQuota`,
`resolveRetention`, `policyFor`) never throw, because usage answers need them; they fall back to defaults. So every path
that deletes asks `assertStorageRules` first. A new one must too.

**Leftover files** (`src/core/media-leftovers.js`): marked by "folder/name" from the database, only the rest is opened. Do
not decide by path alone (links, a moved folder), and keep the two refusals (an empty cache, more than half left over):
with a lost or half-restored database the files are the only copy.

A tenant spread over several hosts is summed per host only: the console reads `/zalo/admin/usage` and pushes
per-account caps.

**`db media-cleanup` (2026-12-31) deletes by a list a person agreed to** (`src/core/media-cleanup.js`): the check writes every
file down in `media_cleanup_items` (size, time, message ids, extra files, where it can be had again), and the run compares
each one with that before it goes. It and `db purge-media` remove a file through the same `createFileRemover`
(`src/core/media-purge.js`), which asks who else uses it: a change there changes both. The outcome of an entry is written in the
transaction that clears its pointers, so a killed run repeats at most one file, which it then finds gone. `stop()` of the
daemon leaves a run `running` for the next process; a person's stop makes it `stopped`. For a stopped account the
controller runs a child that holds `daemon.lock`, and `src/commands/fleet.js` ends it before any start. A row cleaned by
somebody has `mediaCleanedBy` beside `mediaPrunedAt`; a purge leaves the first NULL, and only a row with it is fetched again
by `zalo_view_media`: opening a message must not undo a retention rule. The run asks where a file can be had again once
more, page by page: nobody agreed to losing one the check found somewhere. In the controller a stop must never reach `goOn`, what a
child reads is shared for a moment (a poll must not start a process each time), and a child ends when the account's lease is lost.
A child must always be able to end: whatever it does after the last file (two walks that only measure) looks at `walks.ended`, and
`release` kills it after 3 seconds; a new long step there needs the same.

**`db purge-media` (2026-12-28) is the same writer, asked for by a console with its own storage levels**
(`src/core/media-purge.js`): files only, by a day and a number of bytes, blind to every quota clock, no retention floor.
It leaves what the quota purge leaves (`localPath` NULL, `mediaPrunedAt` set), so every reader already knows the result.
It has its own channel route, `/purge-media`, because a daemon from before it would have run the whole quota purge for
parameters on `/purge` it does not know; it answers 404 instead. Unlike the quota purge it checks who else uses a file: one
a newer message points at stays, checked again in the transaction that clears the pointer: the echo of an own message
takes over the file of the row it replaces (`insertMessage`), so a file can change hands while the purge runs. A message's
extra files (`_<n>_` names: a restored message's second attachment, `sync-media --thumbs`) are in no row; the sealed
header's account and full message id tie them to it, the name alone does not.
The quota purge still leaves them behind.
After it the folders are measured again (for a stopped account the saved usage is
dropped first), because a console plans the next deletion by that figure and an old one would delete twice.

**A purge asked for again deletes once: the operation id** (`src/core/media-purge-ledger.js`, `media-purges.json` in the
account's folder). Matching a repeat by its bounds and by whether an answer was made failed three ways: made is not
received, a count in between took the result's place, a restart forgot it. So the caller names the purge, and the record
is on disk, written **before** the files go: a run records how far it may get (at most 64 steps), and after a kill what it
was allowed and did not report counts as freed. It may then delete less than was asked, never more. A record that cannot be
read or written refuses. A run its caller left (no question for a minute) may be continued under its id; a cancelled one
may not. A caller that hears nothing says `PURGE_UNCONFIRMED`, never "stopped": the daemon deletes, not the caller.
A new caller of `/purge-media` keeps one id for one intended deletion and repeats `start` with it.

**What every deletion of stored media checks right before the file goes** (`purgeMedia`, `purgeOldestMessages` and
`purgeThrough` in `storage-quota.js`, `purgeOldestMedia`): a regular file, not sealed for another account, not used by a
message the rule does not reach; and the account's config reads (`CONFIG_UNREADABLE`), also when a daemon has older figures
in memory. The rows and the file go in one transaction. Until 4.9.0 the quota and age rules deleted a forwarded file by its
oldest message, though a newer one still showed it.

**Whose media a figure counts: `src/core/media-usage.js`, the one rule.** An account's files can be in two places at
once: `mcp start` saves into `media.downloadDir`, everything else (`listen`, `sync-media`, `msg media`) into
`accounts/<ownId>/media`. Both count, each tree once (real paths; the same folder and nested ones collapse). A folder
outside the account's may be shared, so there a file counts for the account its sealed header names (`acct`, no key
needed); one that names nobody counts only when no other account on the host uses that folder. Counting whole folders per
account counted a shared one once per member, and the purge then deleted a member's media and messages for a sum that was
under its limit. Two rules follow for new code: a figure somebody deletes by is too low in doubt, never too high; and no
measurement falls back to another folder because a config does not parse (`measureUsage` throws, a shared sum becomes
unknown and keeps its clock). A saved usage carries `mediaRule`; one without it (4.8 and older) is measured again when
the account has a second folder, or another account on the host saves into its own one. A member's saved figure of any rule
is taken only while its config reads.

Also moved here from AGENTS.md §1 to keep that file under its size budget: the unofficial-API disclaimer is
deliberately suppressed for `oa` commands.

---

## The cache has exactly two writers, by decision

The maintainer ruled on 2026-09-29, in response to a proposal that `msg send` write its own row:

> "truth write and cache coming from listener and sync only, no auto write. Even if you're sure you
> can handle all write the way live socket and sync write to db, still no."

So `zalo.db` message rows come from the listener and from sync. Nothing else writes them — not even
a command that could do it correctly.

The consequence to state honestly rather than paper over: **a message you just sent is not
quotable, forwardable or recallable until the listener observes its echo.** With a daemon running
that is near-instant; with no daemon it never happens. `msg history` cannot substitute — it was
measured returning nothing for a same-day group message, so help text pointing users there was
wrong and was corrected.

The tempting fix had a real cost behind it: Zalo's send response is `{msgId, cliMsgId}` with no
timestamp, so a self-written row's `ts` would be an approximation (`Number(cliMsgId)`, the clock
reading the send actually posted) that only self-corrects once the listener catches up. And AGENTS.md
§13 already says one db writer per account, while an audit found `msg.js` and `conv.js` writing
without taking the lock — so "just write it" would have been a decision about an existing invariant
violation, not a fresh one.

---

## The webhook outbox is its own file, and why (2026-10-21)

`mcp start -w` and `listen -w` used to `fetch` once with a 5 second timeout and forget, so a receiver
that was down lost the message and nothing said so. Both now write each event to
`accounts/<ownId>/webhook-outbox.db` first and deliver from it (`src/core/webhook-outbox.js`, one
implementation behind both entry points, as §13 requires).

- **Separate file, not a table in `zalo.db`.** The cache's message rows have three writers by decision
  (§13); an outbox in the same file would either be a fourth or blur what "writer" means. A damaged
  outbox can be deleted without touching the cache, and `mcp webhook status|list|retry|purge` open it
  directly (SQLite WAL) beside the daemon.
- **At least once, in order.** A row is deleted only after a 2xx. The head's backoff holds the whole
  queue, so a later message never overtakes an earlier one; the cost is that one sick event stalls
  the rest until it is delivered or dead-lettered. 400, 413 and 422 dead-letter at once (the
  receiver said the payload is malformed; retrying would only block), and a batch refused that way is
  split so one bad event does not take its neighbors. 401, 403, 404, 429 and 5xx are retried: a wrong
  secret or a sick receiver is the operator's to fix, not a reason to drop messages.
- **Dedupe is only for rows still queued.** `UNIQUE(event_key)` keeps a live message and its
  catch-up repeat from queuing twice, but a delivered row is deleted, so a repeat after delivery is
  sent again. The receiver de-duplicates on the message id; the sample receivers do.
- **Nothing wakes the dispatcher when another process changes the file**, so it looks at the queue
  every 30 s (`pollMs`). Without that, `mcp webhook retry` would sit until the next message arrived.
- **Live test shape.** The receiver in `agent/work/live-receiver.mjs` answers from a mode file
  (`ok`, `503`, `422`, `hang`). `listen` includes the account's own messages, so a sent message
  comes back as an event; `mcp start` skips them by design, so its enqueue path needs a message from
  a second account (the test group has one). A hard kill (`Stop-Process -Force`) mid-backlog and a
  restart is the crash test: the queued events were still delivered after it.

---

## Health and metrics: one object, two entry points, and what stays unauthenticated (2026-10-21)

`GET /health` used to answer `ok` with an uptime and a thread count whether the socket had been down
for a minute or a week, so nothing outside the process could tell which account had gone quiet.
`src/core/daemon-health.js` is now the one thing both `mcp start` and `listen` build (§13: no
asymmetry between them): the socket state machine, event ages and counts, plus sources plugged in
later (webhook outbox, message buffer, pending gaps, stage lock).

- **Two surfaces.** `mcp start --http` serves `/health`, `/ready`, `/status`, `/metrics`; both
  daemons answer `POST /status` on the loopback channel, which `--status` prints. `listen` has no
  HTTP port, so the channel is the only way its health reaches anyone.
- **What is unauthenticated, and why.** `/health` keeps its old fields and adds `socket` and
  `ready`; `/ready` is 200/503 on the socket. Both reveal only "the process answers" and "the
  socket is up". Everything with counts, account ids, backlog or error text (`/status`,
  `/metrics`) is behind the bearer token. `/health` stays HTTP 200 whatever the socket does: it is
  liveness, and a supervisor that restarts on a 503 there would restart a daemon that is already
  reconnecting by itself. Readiness is `/ready`.
- **An age with no value is omitted from `/metrics`, never 0.** 0 would read as "just now" to an
  alert like `zalo_last_event_age_seconds > 3600`. The same for NaN and Infinity.
- **`cipher_key` is never subscribed to.** `attach()` lists its events explicitly; a test fails if
  that one ever appears, because the event carries the session's key material.
- **The two ways a down socket is reported.** `noteDown` runs on both `disconnected` and `closed`
  and keeps the first drop's clock (a repeat does not restart it); `stopping` is sticky, so a late
  `connected` or `closed` during shutdown cannot flip it back. The 2-minute "socket down" warning
  exists because a reconnect in progress is normal.
- **Not live-tested: a socket that really drops.** Cutting a live account's network, or opening a
  second session to force a close, would end the test account's daemon rather than show a `down`
  state (a duplicate-session close is fatal by design), so the down paths are covered by unit tests
  that emit the listener events; the live runs covered up, event counts, the webhook backlog and
  its recovery, and `--status` on both daemons.

---

## Shared files are written atomically, and a damaged registry is an error (2026-10-21)

`accounts.json` is shared by every login, `account` command and name refresh, and a fleet of daemons
refreshes names concurrently. It was read, edited in memory and written back with a plain
`writeFileSync`. Measured with six processes: writers lost each other's changes, a reader could catch
the file truncated and not yet refilled and take it for "no accounts", and a damaged file read as an
empty list, so the next `login` replaced it with a registry of one. `src/zalo/kernel/atomic-file.js` now
holds the two guarantees, used by the registry (`src/core/accounts.js`), credentials, `mcp-config.json`
and the OA credentials:

- **`writeFileAtomic`**: a temp file beside the target, created exclusively at the final mode (a secret
  is never readable by others, even for the moment `saveCredentials` used to leave between its write
  and its `chmod`), flushed, renamed over the target. The `.bak` copy skips the flush
  (`durable: false`): it is a convenience, not the record. On Windows a rename fails with `EPERM` while
  a reader has the file open; a tight loop of readers made that exceed a quarter of a second, so it is
  retried for a second or two with jitter.
- **`withFileLock`**: an `O_EXCL` lock file holding the pid. A lock whose holder is dead, or older than
  30 s, is taken over, after re-reading it to remove only what was judged stale. The release removes the
  lock only if it is still the holder's own. The takeover has a window (two waiters judging the same
  stale lock at once) that needs a crashed holder and a three-way race, and is accepted.
- **A registry that exists but cannot be read is a `RegistryError`**, never `[]`. Reads fall back to
  `accounts.json.bak` (once-only warning); the next change replaces the damaged file and keeps it as
  `accounts.json.corrupt-<ms>`; with no good backup nothing is touched and the message says to fix it
  or move it aside. `src/index.js` turns the error into a message instead of a stack trace.
- **The name refresh must not take a daemon down.** `updateAccountName` is called from event handlers:
  it answers a name it already has without taking the lock, waits at most 3 s for it, and on any
  failure logs and returns `false`.
- **What the tests prove.** `tests/unit/registry-safety.test.js` runs real processes and was red
  against the old `accounts.js` (11 failures: lost renames, lost adds, every unreadable-file case, the
  backup). Live, on a copy of the test home with a running daemon: 60 parallel adds, five writers and
  two readers for 15 s alongside a daemon's own name refresh, then twelve rounds of hard-killing
  writers: no lost rename, no bad read, no damaged file, a dead holder's lock taken over at once, no
  leftover temp file (a sweep removes the ones a killed writer left, `sweepStaleTemps`).
- **Not covered:** other writers in this tree still use plain writes where a torn file is cheap (logs,
  the channel descriptor, `oa` token refresh outside `saveOACreds`). Several machines sharing one
  config directory over a network file system is not supported: `O_EXCL` and rename are not reliable there.

---

## Batch pull: `limit` and `settleMs` on every wait (2026-10-21)

`GET /events/wait`, `zalo_wait_for_message` and `mcp wait` returned one message per call, so a bot
behind a busy account made one round trip per message. All three now build their reply in one place
(`src/mcp/wait-result.js`) from `MessageBuffer.waitForMessages`, so they cannot drift.

- **Compatible by construction.** `limit` defaults to 1 and the old fields keep their meaning:
  `message` is the first message, `cursor` is the last one returned (for one message, its own).
  `messages`, `count` and `hasMore` are additions. A daemon from before batching answers the
  channel with only `message`; `waitViaDaemon` reads that as a batch of one.
- **`since=cursor` is the whole protocol.** The reply's `cursor` is the last message's, so the next
  call continues exactly where the batch ended, and `hasMore` says whether to call again at once.
  Measured live on 28 buffered messages: three calls at `limit=10`, every message once, in cursor order.
- **Settling.** `settleMs` waits that long after the FIRST message (or after buffered ones, if fewer than
  `limit`) so a burst lands in one reply; a full batch never waits, and an abort ends the wait at once.
- **A buffer test needs a real timestamp.** `MessageBuffer` evicts anything older than its max age on
  every push; a fixture message with `timestamp: 1` is gone before the test reads it, and so is one
  with no timestamp. This cost an hour of "the buffer returns nothing".
- **Live shape.** The test account is the owner's real account, so `mcp start` recovers real incoming
  messages into the buffer at startup (28 in seven conversations in one run); that is what the live
  batch tests drained, with nobody needing to send anything.

---

## Log levels: a filter on free text, applied where the file is written (2026-10-21)

`daemon.log` was everything a daemon printed, forever: a line per HTTP request, a line per message with
its text (`listen` prints every event), no timestamps, and a file that only grew. `src/core/log-sink.js`
sits between the daemon's stdout/stderr and the file (`attachDaemonLogIfChild`).

- **Only three kinds of line are explicitly `debug`**, marked with `DEBUG_MARK` at the call site: the
  HTTP request line, `[mcp] Buffered …`, and `listen`'s event lines when running as a daemon child
  (`emitEvent`). Everything else is classified by its wording (`classifyLine`): that is a filter on free
  text, so a missed line is merely one written as plain text, and `error`/`warn` levels are best-effort.
  Do not "fix" a misclassified line by adding more regexes; mark the noisy call site instead.
- **Default `info`** drops those lines. That is a change for anyone who grepped `daemon.log` for received
  messages; `--log-level debug` or `ZALO_LOG_LEVEL=debug` brings them back, and the message text no longer
  sits in a log by default.
- **The sink writes through its own fd, so rotation is a rename.** On POSIX the spawn now also sets
  `ZALO_DAEMON_LOG` (it only did on the Windows WMI path), so the child owns the file there too; the
  inherited stdio fd keeps pointing at the rotated file and only carries a native crash. A rename can
  be refused on Windows while another process has the file open: the daemon keeps appending and
  looks again after another megabyte (`rotateAt`).
- **The account is the log's directory name** (`<data dir>/<ownId>/daemon.log`), which is how the child
  resolves `ZALO_LOG_LEVEL_<ownId>` before the account is known; `--log-level` is applied later by
  `configureLogging`.
- **The launcher is never filtered.** `mcp start -d` and `listen -d` print their own result to the user;
  an early version filtered that parent's stderr too and put a timestamp on "MCP server started". Only a
  real foreground run (and only when a level or format is asked for) filters its stderr; stdout, which
  is the output, never is.
- **`mcp` commands write human output to stderr** (`ZALO_JSON_MODE` is set for them), so a test of the
  stdout path has to use a command outside `mcp`, such as `account list`.

## Private content in logs: `priv()`, the sink, and support access (2026-12-02)

The owner's rule: messages and a user's or account's private details are logged only as the account's support access
allows. On a production host anyone with server or log access reads the daemon logs (`daemon.log`, the journal of a
foreground `mcp start` / `listen` / `fleet serve`, an MCP client's stderr log). The debug level was not enough: it only
hid the per-message lines by default, and `--log-level debug` brought the text back.

- **Mark at the call site, decide at the sink.** A log call wraps private content in `priv(value[, ownId])`
  (`src/core/log-privacy.js`): U+E000, optionally `<ownId>` U+E002, the value, U+E001, private-use characters nobody
  types. The daemon's sink (`createLogSink`, the one place a daemon child's stdout and stderr pass) replaces each span
  with `‹private N chars›`, or, while the account's `logging.supportContent` is in force, keeps the content and starts
  the line with `[support-content]` (after `[debug] `, so the level is kept). The decision is per line against the
  clock, so `until` ends it with no push; a timer only says "off" on time when no line comes.
- **Every other stderr is filtered too.** `attachDaemonLogIfChild` puts a wrapper on any other process's stderr that
  strips the marks (a CLI in a terminal shows the text); `configureLogging` (a foreground daemon) and `fleet serve` turn
  it to redaction. stdout is output and never filtered; nothing on it carries marks.
- **Where the flag comes from.** `startPolicyRuntime` (both daemons) reads `logging.supportContent` from the effective
  policy at start and on every change that touches `logging.*`, and calls `setSupportContent(ownId, value)`. The
  registry is per process, so the fleet controller (no policy runtime) knows no grant and redacts everything, and a
  span that names another account than the sink's is decided by that account's grant.
- **What was there.** Most daemon lines were already ids only (the 3.x log work). The leaks were: `listen`'s
  per-event debug line (the whole event, text and names, as JSON or as the human line), the HTTP request line's query
  string, and the sync stage logger's `started (k=v)` / `finished: k=v`, which printed any short string field.
  `summarizeResult` / `logField` now show numbers, booleans and one-word code values under code-like keys (`reason`,
  `status`, `...Id`), and wrap any other text.
- **The guard.** `tests/unit/log-privacy.test.js` parses every file of `src/core`, `src/mcp`, `src/zalo` and the
  `listen`, `mcp` and `fleet` commands, finds each log call (`console.*`, `process.stderr.write`, `log`/`say`/`warn`/
  `info`/`warning`/`success`, `x.log`, `log?.()`), and fails on a private-looking name (`text`, `content`,
  `displayName`, `zaloName`, `dName`, `threadName`, `senderName`, `phone`, `title`, `email`, `fileName`, `caption`,
  `preview`, `humanMsg`) or a `JSON.stringify` of a whole event outside `priv()`. Its allow list is the CLI output that
  is the product (a foreground `listen`'s events, `mcp wait`); an entry that matches nothing fails too. An error's
  `e.message` is treated as diagnostic text: the engine's errors name ids, not content.

---

## `fleet`: many accounts on one machine (2026-10-21)

One account is one daemon, so a hundred accounts are a hundred of them. `src/core/fleet.js` and
`src/commands/fleet.js` do what an operator scripted by hand: a port table, one status table, batched
start/restart, and the supervisor files.

- **Fleet commands must not log in.** Every command not on a short list auto-logs in as the active
  account before it runs (`src/index.js`, `skipAutoLogin`), and `--account` pins the process to one
  account. `fleet` acts on all of them and only reads files and each daemon's loopback channel, so it
  is on both lists. The first live run found it logging in as the active account on every `fleet
  status`; the offline suite had missed it because no sandbox account has credentials, so
  `tests/cli/fleet.test.js` plants a saved login and asserts nothing logs in (red without the fix).
- **The port table is `fleet.json`, assigned once.** A port never moves and a freed one is reused, so
  adding an account cannot shift another's. `fleet status` only reads it; `ports`, `start`, `restart`
  and `generate` assign. A table that exists but cannot be read is an error that changes nothing, the
  same rule as the account registry.
- **Health is asked over the loopback channel**, not over each port, so no token or port is needed and a
  `listen` daemon (no HTTP) appears too. `unresponsive` is a lock held by a live process that does not
  answer; `down` is a socket down at least `--down-for` (180 s). `restart --unhealthy` acts on those two
  only: a webhook backlog is the receiver's problem and a restart does not fix it. A bare `restart`
  restarts nothing, on purpose.
- **Start-up is shuffled batches with a pause** (`planBatches`), the same idea as the unit's
  `sleep $((RANDOM % 30))`, for hosts without systemd. Per-account secrets go to each daemon through
  `--env-dir` into its own environment (`spawnDaemonProcess({ env })`, merged into the Windows WMI
  spawn too), never onto a command line.
- **The generated files are the documented samples.** The unit, `common.env` and the multi-account
  Caddyfile are embedded in `src/core/fleet-templates.js` because `docs/` is not in the npm package,
  and `tests/unit/fleet.test.js` asserts the embedded text equals the sample byte for byte. Edit one and
  the other fails until it follows. The generated Caddy blocks answer 404 for `/metrics` and `/status`.
- **Tokens:** 256 random bits per account, written at mode 600, never returned or printed; an existing
  env file keeps its token even under `--force`, and only `--rotate-tokens` replaces one.
- **Live run** (a copy of the test home with the real login plus three accounts that have none):
  `fleet generate`, then `fleet start --batch 2 --stagger 4 --env-dir` started the real account on its
  table port with its generated token and reported the three others as failed with the reason, in two
  shuffled batches 4 s apart; `status` showed `ok`, `--check` exited 1 then 0 for the named account;
  `restart <id>` replaced the pid and kept the kind; `stop` stopped it. Not exercised live: a daemon
  that is `down` or `unresponsive` (it would need a real outage), so `restart --unhealthy` on one is
  covered by the classification tests only.

---

## Start-up spreading inside the daemon (2026-10-21)

Every start logs in and loads the friend and group lists; a fleet that restarts together does all of it at
once against Zalo. The unit's `sleep $((RANDOM % 30))` and `fleet start`'s batches are the supervisor's
doing, and neither exists for a daemon started by hand or by another supervisor.
`src/core/startup-gate.js` puts the protection in the engine, off by default.

- **Order: lock, jitter, slot, login, lists, release.** `daemon.lock` is taken first, so a duplicate is still
  refused at once; the random wait (`ZALO_START_JITTER`) comes next, then the slot (`ZALO_LOGIN_SLOTS`), so
  arrivals are spread before they are capped. The slot is released after the thread-name cache has
  loaded in `mcp start` and after the cache is open in `listen` (which loads no lists).
- **A slot is a file, `O_EXCL`, holding the pid** — the same mechanism as every other lock here. Reclaimed
  when its owner is dead or it has been held 300 s (a start-up is seconds). A daemon that exits holding one
  gives it back through a `process.on("exit")` hook; `leave()` removes the file only if its content is
  still its own, so a daemon that was stuck long enough to be replaced cannot free the new holder's slot.
- **Waiting is bounded** (`ZALO_LOGIN_SLOT_WAIT`, 900 s) and then it goes ahead anyway, logging why. A
  slot that never frees must not keep an account offline; the cost is that the cap is a soft one.
- **Measured live** with the real daemon on the test account: another process held the only slot, the
  daemon logged `waiting for a login slot`, started when the holder exited (`got login slot 1 of 1 after
  9.9s`) and left no slot file behind. Six processes against two slots never had more than two inside
  (`tests/unit/startup-gate.test.js`, which also shows the same six overlapping without the cap).

---

## MCP naming vocabulary: one concept, one name (2026-10-29)

A Gemini-driven bot called `zalo_react` with wrong field names and a wrong `threadType`, and reported the tool as
broken. The tool was right and the names were inconsistent: the live buffer called a message's id `id`, history and
search called it `msgId`, a send reply `messageId`, `zalo_view_media` took `messageId` while every other tool took
`msgId`, and `zalo_delete_message` took `uidFrom` for what every message calls `senderId`. A model copies a name from
one reply into the next call; when the two differ it fails, and a weaker model cannot work out why. `threadType` had
the same trap in its values: an input was the number 0 or 1, while a message reply showed the text "dm" or "group".

2.5.8 fixed the names (replies carried the canonical name beside the old one; two inputs were renamed). **3.0 removed
the old names and made `threadType` the words `"dm"` / `"group"` in every MCP input and reply** (the CLI keeps `-t 0|1`).

| Concept | Name | Notes |
|---|---|---|
| a conversation | `threadId` | a user id for a DM, the group id for a group; group-only tools call it `groupId` (the same value); `me` is My Documents |
| conversation type | `threadType` | `"dm"` or `"group"`, in inputs and in replies |
| one message | `msgId` | every input and every reply; `quoteMsgId` and `lastMsgId` are msgIds with a role, `msgIds` several (zalo_conversation `seen`). Dropped in 3.0: `id` (live messages), `messageId` (send replies) |
| the sender's own id for a message | `cliMsgId` | returned by a send; react and undo need it |
| the caller's own id for one send | `clientId` | a repeat under it goes out once (`src/core/send-once.js`) |
| a file in the account's upload store | `fileId` | `f_` + 24 characters; from `zalo_file` (`upload_begin`, `upload`), `POST /zalo/files` or `file put`; every file input takes `{fileId}` |
| a Zalo user | `userId` | a message's author is `senderId` (a userId); `@[userId]` mentions. Dropped in 3.0: `uid` (group members) |
| a message's author, as an input | `senderId` | `zalo_search_messages` and `zalo_delete_message`; never `uidFrom` |
| reading position | `cursor` | from a read or wait reply, back into `since` or `zalo_mark_read` |
| the action tools' objects (3.0) | `groupIds`, `photoId(s)`, `autoReplyId`, `quickMessageId(s)`, `catalogId`, `productId(s)`, `bankAccountId`, `stickerId(s)`, `packId`, and `gifId` inside `gif` | one name per kind of object, each from the listing action that returns it; never a bare `id` (a guard's `target` uses the same names) |
| the message a tool call answers (3.11) | `forMsgId` | a msgId; a delivered message's `call.forMsgId`; an optional input of every tool and of `zalo_inbox` `brief`, `assistant`: the call is decided by that message's sender's rule |
| a phone call in a chat | `phoneCall` | `{missed, reason, video, duration, sim?}` on a history row and a live message; never `call`, which is the sender's rule an agent reads |
| a group call's line | `groupCall` | `{video, startedAt, endedAt, duration}` on a row of type `group_call`; null for what Zalo's line does not carry |
| who deleted a message for everyone | `removedBy` | `{userId, displayName, alias, zaloName}` beside `removed: "delete-for-everyone"`, null when Zalo does not say; not `deletedBy` |
| what a message shows | `media`, `file`, `link`, `contact`, `location`, `liveLocation`, `liveVideo`, `bank`, `replyTo.thumb` | only with `details: true`; built once in `src/core/message-extras.js` for history, live messages and `msg history` |
| the people a group without a picture is drawn from (4.10) | `avatarMembers` | `[{userId, name, avatarUrl}]` in the order of their places, only when the group has no picture; chosen once in `src/core/group-picture.js`, never a request for it alone |
| what a line of the board is about | `poll`, `note`, `reminder` | `{pollId, act}`, `{noteId, act, title}`, `{reminderId, act, ...}` on a history row and a live message; the id is read from the line's data, never from its words |
| a message's marks | `forwarded`, `urgency`, `countUnread`, `expiresAt` | on a history row and a live message, only when set |
| an open call (3.9 to 3.10, gone in 3.11) | `callId` | accepted and ignored one release (mapped to its message when a daemon still holds a 3.10 state's call); `call.id` is null; no longer an input of the tools in 4.0 (`zalo_inbox` still reads it) |
| a sync job (4.0) | `jobId`, `cancelJobId` | `jobId` from zalo_sync, read with zalo_sync_status; `cancelJobId` is a jobId given to zalo_sync to cancel that job |

Rules for whoever adds or changes an MCP tool:

1. **Look the concept up here before naming a parameter or a reply field.** Reuse the canonical name. A new id name is
   a decision: add a row here and to `ALLOWED` in `tests/unit/mcp-naming.test.js` in the same change.
2. **One name per concept, in inputs and in replies.** In a patch or minor release an old name may stay beside the
   canonical one in replies, because a client may already read it; remove it only in a major version, and say so in
   the release notes.
3. **Rename an input only in a major version**, or when the old name cannot have been used, and say so in the release
   notes. Never accept two spellings of one input to be kind to a model: a strict schema with a clear description is
   what keeps the tools maintainable (the owner's ruling, 2026-10-29).
4. **The same field name must mean the same kind of value in an input and in a reply.** `tests/unit/mcp-naming.test.js`
   checks `threadType` as the one value that was ever different.
5. **Every id parameter says where its value comes from** (which tool returns it, under which name). The
   description test fails a parameter with no description, and a description that names a tool that does not exist.
6. **When a model reports wrong field names or types, compare our names across tools first.** Blame the model only
   after the names agree.

`tests/unit/mcp-naming.test.js` enforces the table (banned synonyms, the allowed id names, `msgId` and `userId` in the
replies, no old names, `threadType` as the same two words everywhere); `tests/unit/mcp-descriptions.test.js` enforces the
descriptions and the server `instructions` (`src/mcp/instructions.js`, sent to every client on connect). The rules an
agent that *uses* the tools needs are in those instructions, in the Agent Skills under `skills/` (above all `zalo-messaging` and `zalo-guarded-actions`), and in the "Using the MCP tools" section of `docs/cli-guide.md`.

## Defaults follow what Zalo does, and no hidden limit (2026-11-09)

Page sizes, batch sizes, pacing, how far back history goes and what is shown follow what Zalo
itself does; how that was established is private (`agent/docs/`). No command or tool returns a
cut-down result unless the caller asked for paging: no page asked for means the full answer.
Example: zCloud lists 60 items a page and deletes a page at a time, with no page-size option.

---

## Long messages: what Zalo refuses, and how a long text is split (2026-10-29)

A companion bot on the MCP server reported sends refused with three different Vietnamese errors: "Tham số
không hợp lệ" (114), "Lỗi không xác định" (112) and, in older log lines, "Nội dung quá dài". None of them
said what was wrong. They are the server's size limits, and a sender that splits never trips them.

**Measured live, 2026-10-29, on a disposable group (plain `sendMessage`, no Markdown):**

| What was sent | Result |
|---|---|
| plain ASCII, 3000 units / 3001 units | accepted / **114** |
| plain Chinese (3 bytes each), 3000 units = 9000 bytes / 3001 | accepted / **114** |
| plain emoji text (4 bytes each), 3000 units = 4000 bytes / 3001 | accepted / **114** |
| styled, 3000 ASCII chars + 1 style | accepted |
| styled, 1000 Chinese chars (2992 bytes) + 1 style / 1200 chars (3592 bytes) | accepted / **112** |
| styled, 80 style entries (text 600 B + styles JSON 2473 B) / 90 entries (2783 B) | accepted / **112** |

So a **plain** message is limited in UTF-16 units (3000), while a **styled** one (what Markdown becomes: every
bullet is a `lst_1` entry, every bold word a `b` entry) is limited by bytes of text plus the `textProperties`
JSON, somewhere between about 3.1 and 3.5 KB. A Chinese answer or a long bulleted answer reaches that limit
at a fraction of 3000 characters. The server echoes what it accepts byte for byte (newlines after an emoji
included), so nothing is lost or rewritten in transit.

**What `src/zalo/format/split-message.js` does:** a budget of 3000 UTF-8 bytes of text plus styles JSON, counted
for both plain and styled; cut at a newline, else the strongest of `" ,;)!?."` (a full stop strongest, and only
before a space or the end), with the sentence marks of CJK, Indic, Arabic, Armenian, Ethiopic, Burmese and Khmer added (`MARKS`), a hard cut inside the budget when there is no break, never inside
a surrogate pair or an `@[uid]` mention, ranges clipped and re-based per part, whitespace at a cut dropped, parts sent in order 300 ms apart. A
message that fits is returned untouched. `msg send` and `zalo_send_message` both use it; `urgency` and the quote
go on the first part only; a part Zalo refuses stops the rest and the error says how many went out (nothing
can take those back). Captions of files and link cards are not split (a different endpoint and limit:
`edit_media_caption.max_size_in_bytes` is 2000).

Probe scripts, local only: `agent/work/live-msg-limits*.mjs`, `live-style-limits-probe*.mjs`.

## Markdown replies arrived raw (2026-10-21)

A second account that replied through the MCP server sent Markdown (`**bold**`, `- item`) and Zalo showed
it as typed. A Zalo message is plain text plus style ranges (`{ start, len, st }`, UTF-16 offsets); the apps
draw bold, bullets and sizes only from those, and `zalo_send_message` sent plain text. `msg send --md`
existed, but it was a Markdown-ish syntax of its own (`__x__` is underline there, bold in Markdown) with no
bullets or headings, and the tool had no pass at all.

- **The target shape was read from real messages**, not guessed: Zalo sends a bullet as the
  line's text with no marker, covered whole by `lst_1` (start at the line start, length of the line without
  its newline), a heading as a bold line, and bold inside an item as a second overlapping range. The cached
  `raw_data` of such a message is `action: "rtf"` with `params.styles`; a message we send with `styles`
  comes back from Zalo in exactly that shape (checked live, both senders).
- **`src/zalo/format/markdown.js` is conservative where Markdown is ambiguous**, because most text is not
  Markdown: `snake_case` (an underscore inside a word never opens emphasis), `2 * 3 * 4`, a lone `*`, an
  unclosed `**` and `5 > 3` stay as written; an emphasis marker must hug its text. A numbered
  list becomes `lst_2` only where Zalo's own count gives the numbers that were typed (`countedLines`: consecutive
  lines, from 1, in one message); any other number stays typed. Links become
  `text (url)` because Zalo links a bare URL itself. An `@[uid]` mention token passes through whole, so
  `@[123](x)` is not read as a link.
- **`src/zalo/format/ranges.js` is the other way in** (2026-12-26): `styles` and `mentions` as ranges, in the shape the
  history returns, for a client with its own editor. No conversion runs. A list item or an indent counts only for a line
  it wholly covers, so the assistant's mark on the first line grows that range instead of moving it (`shiftRight`); a
  numbered list has no start number on the wire, so its numbers start again in the next part of a split text. A caption
  carries no styles at Zalo: a styled one goes first as its own text, whatever it belongs to.
- **`src/zalo/format/to-markdown.js` is the way back** (2026-12-28): `markdown` beside `styles` on a message read, since
  `text` holds no bullet, number or color. Each line is converted again before it is returned, so what an agent copies
  back gives the same message; a random round-trip test holds the two files together.
- **A Zalo Bot takes the same ranges** as `text_styles` (`st` a list, `ind_1` where a message has `ind_10`). Its own
  `parse_mode` was dropped: a mark in front of a heading, a tag it lacks and a cut inside a mark all broke there.
- **Order: Markdown, then mentions, then `shiftStyles`.** The ranges are counted before `@[uid]` expands
  to a longer name, and `shiftStyles` (already used by `--md`) moves them across; a range spanning a
  mention grows with it.
- **Defaults differ on purpose.** The tool defaults to `markdown` (what calls it is a model); the CLI to
  plain (what types into it is a person). `ZALO_SEND_FORMAT` moves either, an explicit `format` /
  `--markdown` wins. `--md` reads the marks inside a line with the same code (`simpleMarkup`). Not converted: the
  captions of `send-image`, `send-file`, `send-link` and `send-video` on the CLI; the tool converts every caption.
- **Not verified by machine: how it looks.** The server accepts the ranges and echoes them back as
  `rtf`, which is all a test can see. That the bullets, indent (`ind_10` for a nested item) and heading
  size render as intended is for a person to confirm on a phone.

---

## v3.0 development: rules that differ from v2.5 (2026-10-24)

`v3.0-dev` is a long-lived branch in its own worktree; `v2.5-dev` stays shippable and is
never edited by v3.0 work. What differs while v3.0 is in progress:

- **Nothing observed from Zalo's own clients is committed.** Captures, reference material,
  reports, redacted samples and the scripts that make them live under `agent/`
  (gitignored). Git receives product code, tests and rules. A test that needs to know what
  Zalo expects uses a shape written by hand (`tests/helpers/replay/shapes.js`), with
  names and fixed values only.
- **No npm release, and no release candidate, until the v3.0 work is finished and approved.**
  The branch is pushed after green commits as a backup; that is not a release.
- **Compare with the expected wire format through the harness, not by eye.** The fake Zalo
  (`tests/helpers/fake-zalo/`) and the replay harness (`tests/helpers/replay/`) exist for that;
  see the "Checking requests against the expected wire format" section of `tests/README.md`.
- **Identity values live in `src/zalo/profile.js`**: the announced version and type, the computer
  name, the device label and the browser presets. Change one there, never at a call site.

## The socket supervisor, and what a phone's "no" looks like (v3.0, 2026-10-24)

**Where it lives.** `src/zalo/socket.js` keeps one socket alive (it drives the engine's `Listener`, started
with no retry of its own); `src/zalo/retry.js` is the arithmetic of "when do I try again";
`src/core/socket-host.js` is what `listen` and `mcp start` do around it, written once so the two cannot differ.

**A duplicate session ends the daemon.** The old recovery ladder (the listener's own retries, then a login after 5 s, again after
30 s, then exit) reconnected on a duplicate-session close until its retries ran out. Each reconnect evicted the
other session, which reconnected and evicted this one: the flapping §13 describes, produced by the daemon itself.
Now the duplicate frame (`cmd 3000`), a frame with `error_code 600` or an HTTP 600 puts the supervisor in a terminal
`kicked` state; the daemon releases its lock and exits with code **3**, and only a person taking the account back
(`takeover()`) leaves that state. A saved login that Zalo refuses three times in a row exits with code **4**. (3.0
on-demand presence: an on-demand daemon **yields** on a kick instead of exiting and refuses every request with
`YIELDED` until the user confirms `presence resume` (owner decision 2026-11-08: no automatic take-back); a refused
login leaves either kind of daemon up as `signed_out`, refusing with `SIGNED_OUT`, because Zalo keeps one web login
per account and a QR login into Zalo in a browser elsewhere is what revokes ours; `ZALO_EXIT_ON_SIGNED_OUT=1` keeps exit 4.) A
login that fails for lack of a network is asked again, slowly, for as long as it takes. The shipped systemd unit
has `RestartPreventExitStatus=3 4 5`, so neither is restarted into the same state.

**Retries follow the server's table.** `settings.features.socket` carries a per-key `{times, max}`; every close is
mapped to a key by Zalo's rules (1006 asks the network first, 1001-1015 is `internal`, Zalo's own
codes keep their number), the delay is spread by `retry_noise_factor` and a week of persisted error history, a
spent key rotates to the next endpoint, and after that the delay is Fibonacci and never ends. A key the server did
not describe waits the last default delay; the old listener threw a TypeError there.
Differences, all on the slow side: the counters start over only after a connection has stayed authenticated for a
minute, and a close that nobody asked for is brought back by the 10 s interval check.

**A phone's "no" is not an empty window.** The restore decided that the phone had confirmed with `status >= 4`.
Statuses 6 to 10 (rejected, cancelled, busy, low storage, signed out) are all above 4, so a rejection read as
"confirmed, and this window has nothing", and the run recorded success and closed the coverage gap it was meant to
repair. Only 4 and 5 confirm now; 6 to 10 end the run with the phone's reason, release the session with reason 2
(0 for a cancel) and record nothing. Batches that fail are failed per partition, not per shard, a batch the phone
sends twice is one batch, a session with an `isLast` batch is finished only when every earlier index has arrived,
and a run stops after ten failed batches or when more than half of ten or more have failed. The wait for a
confirmation is ten minutes. The rules are in `src/zalo/transfer-sync/transfer.js` as pure functions, so they are tested
without a phone or the decryption assets.

**Why a kick happened (L12b).** After a kick, Zalo answers why on `POST {aext}/api/session/kickout-info` (form
`token=<viewer_key>`). The `{viewer_key, enk}` pair is the getLoginInfo answer's `auth_ext_info` (not `zcloud`, which
Zalo answers with error 112); `login.js` keeps it in the context and `src/zalo/kickout.js` reads it, so the socket host
can hand every supervisor a `kickoutInfo` that needs no key from the caller. The reply is sealed with `enk`, not the
session key a kick has just ended, in the session cipher's shape. The host logs the server's own words for the source
(`kick_out_config`) and the time. The lookup returns null for any failure and never raises: the kick is already handled.

**The reason used to be lost (fixed 2026-11-06).** The supervisor emitted `kicked` and only then asked for the reason,
and the daemons' `onKicked` calls `process.exit(3)`, so the process was gone before the answer came and the "Zalo says
why" line never printed (the tests emitted `kickout-info` on a stub and could not see it). `kicked` now carries the
lookup as `reason` (a promise that resolves to the answer or null, never rejecting); the host waits for it at most
`KICK_REASON_WAIT_MS` (5 s), then writes `kicked.json` (`via`, `at`, `reason`) in the account folder and exits. The
next `connected` removes the file, and so does a successful `login` or `account login`. Without it a kicked daemon was simply gone: `fleet status` said `stopped`, the
`kicked` state of the health snapshot lived only as long as the process, and nothing on disk said a kick ended it.
There is no `--takeover` flag: the way back is to stop the other session (or accept losing it) and start the daemon,
which clears the marker when it connects.

## The saved-session login is ours, and what it sends (v3.0, 2026-10-25)

**Where it lives.** `src/zalo/login.js` logs in with a saved session and hands the result to the engine's api
object (`createApi` in `src/zalo/api.js`), which every area module and the listener read. `Zalo.login()` is no longer used for
this (the QR login still is). `src/zalo/headers.js` adds the browser headers, `src/zalo/upkeep.js` the two timers.

**What the login sends:** `getServerInfo`, then `getLoginInfo`, then `getServerInfo`
again. Both server-info calls carry `sp_mtn` and `bkt`: the `settings.features.dr_config` values the last answer
held (`supportMaintenance`, `bucketId`), kept in `accounts/<ownId>/dr-config.json`, or -1 and -1 when none are
stored. The first adds `viewerKey` when one is stored, the second `floatMenuPos` (sent as the text `null`), and the
`signkey` covers every field of its own call. `getLoginInfo` announces the version as `client_version` only: no
`zpw_ver`, no `zpw_type`. Parameters are encrypted unless the server's `authen.encryption.enable` says otherwise,
and an answer of error 19000 means "not encrypted, please": we ask once more without encryption. HTTP 500-504 on
`getLoginInfo` is asked again every 10 s for up to 120 s; every login call has a 10 s timeout; the npm registry
is never asked anything. The server's key is `setttings` (three t's) in some answers; both spellings
are read.

**Cookies are written back.** When a login changed the cookie jar (name, value, domain, path or expiry; access times
are ignored) the saved credentials are rewritten atomically at 0600. Whether Zalo rotates cookies is unverified (it
needs days of use, see the P7a notes); the write is harmless when it does not. A login that does not know its account (a first QR login) saves nothing.

**Browser headers.** `sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`, `priority: u=1, i` and
`sec-fetch-dest/mode/site` are derived from the saved User-Agent, so a session shows one coherent browser. A
User-Agent that is not Chromium (an old login made with a Firefox one) gets the `sec-fetch-*` headers only.
`cache-control`, `pragma` and `dnt` are not sent.

**Upkeep.** Settings are asked again every hour. A keepalive runs only when the server's `settings.keepalive` asks
for one (`alway_keepalive`, or a `keepalive_duration`; 120 s when 0), is reset by other requests and stops after
`time_deactive` seconds (300) without one. The settings seen so far asked for neither, so by default we add no
keepalive traffic.

**The offline CLI preload stubs the login calls, not a login method.** `tests/unit/support/offline-session.js`
used to replace `Zalo.prototype.login`; our login never calls it, so the preload now answers `getServerInfo` and
`getLoginInfo` at the fetch level and the real login code runs in every offline CLI test.

## `logout` signs the device out, and says so only after looking (v3.0, 2026-10-25)

**Why it changed.** The old logout (the production `GET api/login/logOut`, then `logoutV2`) ended only the session
*key*. The saved cookie kept logging in and the phone kept listing the device (measured 2026-09-30). Zalo's own
sign-out is six calls, and on a test account the saved cookie was refused after them. `src/zalo/official-logout.js`
makes those calls in the official order: a token from `id.zalo.me/jr/logout-token`, `profile/deactive`, the `v2`
logout on `stg-wpa` (time in unix seconds), `id.zalo.me/account/logout` with the token, each `setsid` URL the answer
lists, and the login page. The same six run whether local data is kept or deleted; that choice is local.

**What the code does not trust.** The `setsid` URLs come out of a page Zalo served, so only `https` URLs on
`jr.zaloapp.com` and `jr.chat.zalo.me`, path `/jr/setsid`, are followed. A failing step does not stop the others (the
key can be ended without the token); steps that need the token are skipped without one.

**"Signed out" is claimed after a look.** `serverLogout` probes the session key (as before) and, when the caller gives
it the saved login, tries that login once in a login of its own (`probeSavedLogin` in `src/core/zalo-client.js`:
no session is set, no timers run, nothing is rewritten). Zalo refusing it (error 600, or a login that fails) is the
only success line; a login that works is a warning; anything else (no network, a timeout, nothing saved to try) is
"unverified". `--keep-session` is the pre-v3.0 key-only logout, unchanged, and still deletes the credentials locally.
`account remove` uses the official sequence too.

**Seen live, 2026-10-25.** On the test account: a QR login with the official flow, `whoami`, a 274 s `listen` with no
drop, then `logout --delete-history`. All six steps answered; the same saved cookie, tried again afterwards, was refused
with error **102** ("the session key was improperly submitted or has reached its timeout"), where the old logout left it
valid. Zalo wraps that refusal in a *sealed envelope* (`{error_code, error_message, data: null}` inside the encrypted
`data`), and the first version read the envelope as login data, which printed "context init failed" and an
"unverified" verdict. `unseal` in `src/zalo/login.js` now tells the two apart; 102 and 600 both count as a refusal.

**Left for the release:** the public wiki still describes the old logout. It is updated with the v3.0 release,
not before: a wiki push is public immediately.

## The official QR login (v3.0, 2026-10-25; the second QR added 2026-10-27)

`src/zalo/qr-login.js` is the official QR login sequence. The legacy flow (removed in 3.0.0) differed: it announces
`continue=https://zalo.me/pc` to three calls, calls `verify-client` (which the official sequence never does), leaves out
`cliGenQR`, and ends with a `jr/userinfo` request. The official sequence is the login page, `logininfo`, `generate` with `cliGenQR=1`, the `waiting-scan` long poll (asked again while the answer is 8),
**the second QR when the scan asks for it**, the `waiting-confirm` long poll with the proof as `bundle`, then `checksession`
and the redirects it starts: `syncsession`, `pushsession` (which sets `zpw_sek`) and the chat page.

**The second QR (the "swapped" QR), and why the first official version failed.** On 2026-10-25 a login with the first
version (`cliGenQR=0`, no `bundle`) worked. On 2026-10-27 the phone said "QR is not valid" to it twice, and the scan answer
carried no display name. The login page does what
this client did not: it asks for the QR with `cliGenQR=1`, shows the server's image, and when the phone scans it the server
answers `status 4` with `new_qr_supported: true`, a `master_id`, the account's `chatUid`, and a **new `code` and `token`**.
The page then makes a second QR itself, from that token, with its trusted-device WebAssembly module, shows it in place of
the first (that is the swap), and polls `waiting-scan` again on the new code. That answer carries the name and
`link_data {enc_link_hmac, enc_link_data}`; the module turns it into signatures, and `waiting-confirm` sends them as
`bundle` (base64 of `{encLinkMetaData, encAccSign, encDeviceSign, encCompPubKey}`). The confirm answer carries the device
list (`devices`). The first version took the status-4 answer for the scan, confirmed on the first code, and the phone
refused it. What is not known is why the same login worked on 2026-10-25 with `cliGenQR=0`: whether the server began to
ask every chat-domain login for a second QR, or the account's state changed. Both working logins used `cliGenQR=1`,
so that is what the code sends now.

**How this client makes the second QR.** `src/zalo/trust-wasm.js` runs the page's own module in Node: the login script
names it (`https://stc-zlogin.zdn.vn/wasm/libzproto_wasm_bg.<hash>.wasm`), so it is fetched from the page at login time
(`loadTrustFromPage`, cached by URL) and never shipped in this repository. The loader around it is ours: the
`wasm-bindgen` calling convention (a table of JS values behind small integers, strings and bytes copied through the
module's allocator, a four-word result slot on its stack), for six calls: `zprotoEd25519GenerateKeyPair` (33-byte public
key, 32-byte private key), `zprotoTrustGenerateLinkingSecretKey` (32 bytes), `zprotoTrustGenerateLinkingQr(publicKey,
secret|undefined, qrToken, timestamp, platform, relinkId|undefined)` (a 129-character text), `zprotoTrustGetRelinkId`,
and `zprotoTrustCreateCompanionLinkingProof(publicKey, privateKey, secret, primaryLinkingData, linkingHmac, platform)`.
Facts checked offline: the platform is 1, the timestamp is milliseconds (the app's
clock), the QR's error correction is H for a text under 150 characters and M above (`src/zalo/qr-image.js` draws it as a
PNG), and `link_data` is plain base64 (the module parsed a real answer to the MAC check, where
hex or UTF-8 failed at the encoding). The module throws plain `{code, message}` objects, not Errors; the loader converts
them, keeping `code` (`TrustInvalidKeyType`, `TrustInvalidDataEncoding`, `TrustInvalidLinkingMAC`, ...).

**This client becomes a companion device.** A confirmed login with a proof adds it to the account's trusted-device list,
which the phone signs. The identity (key pair, linking secret, link id, primary key, the device list the server
answered) is kept in `accounts/<ownId>/trusted-device.json` at 0600 (`src/zalo/trust-store.js`; a secret, never logged,
gone with the account's data), written only after the login went through. The next login on the same account finds it
and links again as the same device (a relink id, no secret in the QR) instead of adding a companion each time; a refusal
(`-21`) clears it and the login is run again. Before the confirm, the phone's key and the account id it proved are
compared with the saved ones (`assertSamePhone`, `src/zalo/trust-errors.js`; a newer module build is also given them): a
mismatch stops the login with nothing confirmed and the identity kept. The module's errors have plain sentences there;
one that is not known ends the login with its code.
The device list is stored as the server sent it; its signature is not verified here (the phone and the server do).

**What each way out does with the identity (decision D19, 2026-10-28, owner ratified the companion device).** `logout` and `logout --delete-history` keep `trusted-device.json` (a history delete removes `zalo.db` and `media/` only), so the next QR login keeps the same device id (and with it Zalo's offline queue for this device); `logout --purge` and `account remove` remove the account's folder with it, and say that Zalo still lists the entry on the phone until it is removed there (`describeTrustedDevice`, `src/core/logout.js`). `account devices` marks which entry is this CLI by matching the saved `companionId`. Seen live 2026-10-28: after two QR logins on one account the list holds one CLI entry, not two. Measured again 2026-11-09: each QR login adds a new entry to the phone's device list and logs the older entry out; the device id is kept, so the offline queue carries over. `describeTrustedDevice` says so.

**Status.** Offline, everything above is covered: the fake `id.zalo.me` follows the expected sequence whole (the replay
harness reports no difference), the module's calls run in tests on the real wasm when `ZALO_TRUST_WASM` points at a copy,
and a stand-in for the module is asserted on in the unit tests. **Live, 2026-10-28:** two QR logins on the same account
went through with `cliGenQR=1`: the first scan was answered with status 4, the second QR (layer 2) was scanned, the phone's
Confirm ended the login, and the saved session answered `whoami` and `status` from a separate process. The second login
found the saved identity and went through the same two scans. So the official flow is the default again
(`resolveQrFlow`, the docs that name it); `ZALO_QR_FLOW=legacy`, which selected the old flow, was removed in 3.0.0. Checked afterwards (`account devices`): the list shows one CLI entry after the two logins, so the relink works. The live run also showed that the browser tab's
keep-alive connection held the process open after the login; the QR server now unrefs its connections.

**The QR page.** `src/utils/qr-http-server.js` serves a plain login page (white card, the QR in a frame with blue corners,
one line of instruction, no script or style from elsewhere), in English and Vietnamese: the `lang` query, then a saved
choice, then the browser's language, with a switch under the card. It follows the login: it says when the code was
replaced by the second one, who scanned it, and when it is done. Text that comes from the phone is set as text, never
markup. The command-line login prints the same hint for the second QR and `--json` gives each QR a `layer`.

**A header trap that cost a real bug.** The old request helper merged headers by key, case-sensitively, and spells its
own defaults `Accept`, `Origin` and `Referer`. A caller that passes `origin` besides it sends both, and a real fetch
joins them into one value (`https://chat.zalo.me, https://id.zalo.me`). The fake records headers through `Headers`, which
joins the same way, so the tests assert the exact value. The fake also follows a redirect itself unless the caller said
`redirect: "manual"`, as fetch does, so a flow that forgets it loses the cookie each hop sets and a test fails.

## The sync request channel, and what a restore now waits for (v3.0, 2026-10-25)

**Where it lives.** `src/zalo/transfer-sync/channel.js` sends the `590` request and the `591` release and reads their
acknowledgements; `download.js` fetches the batches. `SyncV2.restore()` no longer builds frames itself.

**Every request is acknowledged, and the restore waits for it.** The ack is `{reqId, err, ts}` on the same command.
It is awaited for 10 s; a refused request (`err` not 0) is sent again after 1 s and 2 s, three attempts in all; a
timeout is not retried (the answer may only be late, and the phone may already be preparing), nor is error 211 ("this
client is not supported", reported as such). A timeout on a socket that has closed meanwhile is reported as a closed
socket, which the restore then answers with a reconnect (one then; three since 2026-10-28). Requests are ack-paced: each goes out after the one
before it was acknowledged, instead of on a 600 ms timer. The cap of four sessions in flight stays: it is ours, and a full-history run on the test account (421,000 messages)
completed with it. *(Superseded 2026-10-28: every session is now asked up front, in waves of up to 30 sessions; see
"A restore in waves".)*

**Counters.** `reqId` is `req_<n>` from one counter; `ussidx` counts the sessions of a run from 0 (it was 0 for every
session, and `reqId` carried the session id). `deviceName` stays the honest label (decision D4).

**A release names why.** 0 cancelled, 1 finished, 2 failed, 3 timed out, acknowledged within 3 s and three attempts. The
phone's own "no" releases with its reason; a run that did not settle its window releases with 2 (it always sent 1
before, and twice for a session already released). A session released before its request was acknowledged is released
the moment the ack lands. Sessions are written to `accounts/<ownId>/sync/open-sessions.json` when requested and
forgotten when their release is acknowledged; a run that died leaves them there, and the next run releases them with
reason 3 before it starts. On a dead wire releasing fails at once rather than waiting out each ack.

**Downloads.** A batch starts downloading when the phone announces it, two at a time, 60 s each, three retries one
second apart; 404 and other refusals are not retried. One that cannot be downloaded fails its scopes (they count among
the failed batches and can stop the run) instead of being skipped without a word; a conversation list with a missing
batch ends the run, because a list with a hole in it is not a list.

**Smaller parts.** A sender that does not resolve, and a `gid/decrypt` batch that fails (a rate limit excepted), are
asked for twice more after 0.5 s and 1.5 s. The restore's own heartbeat now defaults to the interval the server advised
at login (180 s), where it was a third of it: a live socket held 274 s on the server's interval alone. A daemon's
restore still runs it besides the supervisor's pings (same cadence); that is redundant, and left alone because two guard
tests pin it.

## Queue items are acknowledged after the write, and the connect-time pulls (v3.0, 2026-10-25)

**The acks (Y10, D7).** Zalo wants to be told which queue items a client holds, and repairs what it was not told
about. `src/zalo/queues/queue-verify.js` sends the `532` frame `{queueName, ids: [{actionId}], nretry, reqId}` once
`max_msg_verify + 2` ids are pending or `interval_verify` (30 s as seen) has passed, and reads the answer
(`error` 0 done, 1 some items never reached us and follow as `534` pushes, -1 stop verifying on this connection). The
rule is the order: **an id is acknowledged only after the row it names is committed to zalo.db.** A live push is
acknowledged when every message in it is stored (`noteDelivered`, after the storing handler), a `534` re-push after
it is stored and handed on. (An offline page was acknowledged too until 2026-11-10; see below.) A write that failed
(`storeHistoryMessage` now says `failed: true`, as against a row it deliberately skips) holds the acknowledgement
back, so the server delivers the item again. A new connection forgets what was waiting on the old one. Offline batches are
not verified: since 2026-11-10 this client acknowledges none (next section). **Seen live (2026-10-25):** an ack is `{queueName, ids: [{actionId}], nretry, reqId}` and Zalo
answers `{error: 0, reqId}`. **Still not seen:** the server's own settings for our identity, and the `534` payload.

**The catch-up drains every queue at once, under one deadline, and acknowledges nothing while it runs (2026-11-10;
superseded on 2026-11-12: queues are drained one at a time again, see below).**
Seen live four times out of four at a daemon start after a long offline window: `510_1` drained (267 rows), then
`511_1` got no page within the 10 s per-page wait, the server answered our acks with "stop verifying", and `603_1`
timed out too; a wake minutes later drained everything. We drained the queues one after another, sent a `532` for
every drained `510_1` row before even asking `511_1` (an ack flood the size of the backlog), and gave up on one
10 s silence.

The change (`src/core/self-heal.js`, `src/zalo/queues/offline-queue.js`, `src/core/control-replay.js`): every
message queue and control queue is asked before any answer can arrive and drained side by side, each from its own
cursor; `timeoutMs` is the whole catch-up's deadline (480 s by default), and a socket that closes ends the drain at
once (`closed`) instead of waiting it out. Offline rows are stored and move the cursor, but are never acknowledged.
A handshake puts the verifier on hold (`hold()`); live and `534` acks confirmed meanwhile wait and go out when the run
ends, finished or not (`release()`). A run past its deadline does not reconnect: the socket supervisor owns every
reconnect (AGENTS.md section 13), so it is reported "not finished", its gaps stay pending, and
the next connect or wake asks again.

**A silent queue is not waited out (2026-11-12).** The first daemon start on that build asked `510_1`, `511_1` and
`603_1` and got no accepted answer on any of them for the full 480 s: nothing recovered, the gaps left pending, the
catch-up (and the stage lock) held for 8 minutes. On the wire every queue answers in ~100 ms, an empty one included
(`more: 0`, empty arrays), so silence never means "empty"; and a reconnect is exactly what answered here before (a wake minutes later: every queue in under 300 ms). Changes:
one page is waited for at most `DEFAULT_PAGE_TIMEOUT_MS` (30 s; a
cold control answer was once seen past 10 s) inside the 480 s budget, then the queue ends `timeout` on that socket;
an answer with no `reqId` is taken (every other reader of the stream, `buildPull`, sends and
gets back its own reqId), one naming another request is logged and skipped; and the socket tap logs a frame on a
subscribed cmd it cannot read (`unreadableReason`: not JSON, or an `encrypt` body that did not decode and whether a key
was set) instead of dropping it silently. The next start's log says which of "never sent", "sent but not ours" or
"sent but undecodable" it was. Acks confirmed during a timed-out run still go out at `release()`: they are ids this
client stored, so sending them on the same socket loses nothing.

**Asked at once, Zalo answers only the first queue: drain one at a time (2026-11-12).** With those logs in, every start
and every wake on the at-once build showed `510_1` answered and `511_1` and `603_1` silent, no stray answer and no
undecodable frame: Zalo sent nothing for them. So group messages and group events (a disband included) that happened
while an on-demand daemon was parked never came back; before 5c99017 (one queue after another) every wake answered all
three in 0.1-0.3 s. Reproduced on the test daemon, restarting on the same cursors: asked one after another, `510_1` and
`511_1` drained in 21-30 ms each and `603_1` answered (twice); asked at once, `511_1` and `603_1` stayed silent until the
30 s page wait. Why the at-once ask is not answered here is not known; do not go back to it without a live run that shows every queue answering. The catch-up
now drains the message queues in `qCmds` order and then the control queues, one at a time, sharing the one 480 s
deadline (`src/core/self-heal.js`, `src/core/control-replay.js`); the rest of 5c99017 stays (no `532` for offline rows,
the verifier held until the run ends).

**The cursor waits for the drain, the messages do not (2026-12-23, #86).** Every stored live message used to move its
queue's cursor at once, and the catch-up read the cursor only once it held the stage lock. So a live message that came
between the handshake and the catch-up (milliseconds normally, minutes behind a long sync stage, the whole connection
after a queue timed out) put the cursor past the gap, and the missed messages were never asked for again. Zalo holds a
queue's live pushes back until that queue's offline pages are in, and after a timeout reconnects and asks from the old
position; its position cannot pass a gap. We keep the position rule, not the holding: a queue is *held* from the
handshake until it is drained, and while held a live message is noted in memory as the queue's head and the saved cursor
stays. Reasons not to hold the messages themselves: the cache is keyed by message id, so a page that brings one again
changes nothing; a drain may wait minutes for the stage lock; and an agent should not wait for a backlog.

- The cursor is saved at the handshake (the newest stored message when there is none), so a restart asks from there.
- `{id, ts, from, cause}`: `from` is since when the queue is unbroken up to the cursor. Without it a queue drained in one
  run and the other in the next would never close the gap, because coverage starts at the latest cursor.
- An answer that says nothing is left ends the hold even when it holds rows from before the cursor (else the queue would
  be asked from the same place forever); it is still not taken as coverage. A reset ends it too.
- A new handshake takes the hold over: a drain that finishes on the old socket does not free the cursor.
- **The control queue (603) is not held.** Its controls act in memory and in order: replaying a missed "left the group"
  after a live "joined" was already handled would run the group exit on a group the account is in. Zalo holds live
  controls back for this; we cannot, because a running sync stage waits for its own controls. Open.
- A row whose write fails in a drain is still passed, as before: a row that can never be written would otherwise stop
  its queue for good.

**Old gaps are asked for once, and only a witness closes them (2026-12-25, #86; `src/core/old-gaps.js`).** The hold
above keeps new gaps from being passed; one passed before it needs its own ask, from before the gap. Three facts shape it:
nobody knows how long Zalo keeps a queue, a queue that forgot a window answers "nothing more" exactly like a quiet one,
and nothing we have seen says whether it gives an item again once this device's position moved on.

- **Proof.** Two messages stored before the gap that came over this socket: the queue is asked from the earlier one, and
  the later one, the witness, must come back. Queues drop their oldest items first, so one that holds the witness holds
  what follows. That order is an assumption; `evict`, a reset, a row from before the ask, a failed write or an unfinished
  answer all count against it. Every message queue must prove it. A share of messages back ("90 %") proves nothing: the
  missing ones are what nobody can count.
- **Phone-restored rows are no witness** (`src` other than `listen`/`offline`): they may never have been in this queue.
- **Once per gap**, by window and not by row id, since closing a part records the rest under a new id. Noted before the
  request. Three tries only when no answer came, each on another connection.
- **The rows are old, and the catch-up has no age limit**: `onRecovered` hands everything on, the buffer wakes a waiter
  even with a message it drops as too old, and the Companion answers `recovered: true` messages. So these come with
  `old: true` and the daemon only stores them (and fetches attachments, whose links expire). Rows after the saved
  position are left out: the live push or the catch-up owns them and announces them.
- **Not asked for**: a loss the server named (`queue-evicted`, `queue-reset`) and anything before this device's login.

**An unfinished catch-up is retried on the same socket after 1, 4, 15 and 60 minutes.** An answer takes 0.1 s and the
page wait is 30 s, so a retry within a minute repeats what was just given up; queues that stayed silent did answer one
asked minutes later. Not after an error answer: it may be a limit, and pressing on is how an account gets one.
Retried messages are recent and are handed on like any catch-up's.

**Disband, removal and own leave are told apart by `extraData`'s keys (2026-11-12, corrected 2026-11-13).** All
three reach the member as one `leave` control naming it in `updateMembers`, with no `leaveType`. No event named disband or disperse exists (disperse is only the outgoing `/api/group/disperse`). Six live
samples on the test account, live and recovered from the offline queue after a park:

| What happened | `extraData` keys | `sourceId` |
|---|---|---|
| owner disbands, live | `prjName` | the owner |
| owner disbands, replayed after a park | `prjName` | **us** (the 603 replay rewrites it) |
| we leave, live and replayed | `featureId` | us |
| owner removes us, live and replayed | none (`{}`) | the owner |

The first rule (2026-11-12, "a `leave` someone else did is a disband") labeled both removals `disbanded` and the replayed
disband `left`. `exitReasonOf` now goes: explicit `leaveType`; `prjName` without `featureId` is `disbanded`, our own
disband included (the group is gone for everyone, which a leave is not); `featureId` is `leave`; no marker and `sourceId` someone
else is `removed`; otherwise `leave`. `remove_member`/`block_member` keep their act's meaning. The
`[groups] our leave of …` line records the key names and who did it relative to us and `creatorId` (never ids).

**Leave and disperse (2026-11-13).** The group is read before either. An owner (`creatorId` is us) leaving a group
with other members must choose the next owner ("Chọn trưởng nhóm mới trước khi rời"): a choice runs
`changeGroupOwner(group, newOwner)` and then `leaveGroup(group)`. The server also accepts an owner's plain leave and
picks a random owner; that is `--random-owner`. An owner alone just leaves.
Disperse ("Giải tán nhóm") deletes the group for every member and is the owner's menu item. `src/core/group-departure.js`
plans (reads, refuses before anything is sent) and runs each, so the CLI and `zalo_group` ask their confirmation in
between. Mutual groups: a profile's "Nhóm chung (N)" is `/api/social/profile/extra` `groupIds` (cmd 11864), minus groups
in hidden chats; `/api/friend/group/related` (11439) serves friend suggestions. Both answered "Tham số không
hợp lệ" for one valid-looking account id from the test account; the cause is unknown.

**One request counter, and `reqId` on every pull (X5, Y7).** `src/zalo/req-id.js` is the process-wide `req_<n>` counter
the sync channel, the offline-queue drain and the pulls share. `installOfficialPulls` makes the listener's old-message
and old-reaction pulls (510, 511, 610, 611) send `{first, reqId, lastId, preIds}`: the old listener sent `req_id`, a key Zalo does not
expect. `src/zalo/pulls.js` also has builders for the connect-time requests we do not send (the pulls of 515, 517, 518
and 603, the key-id request 564, the conversation-state request 577, the paged action list 537). They are not wired
to anything: what the server answers to them has not been decoded in a session of ours, and a pull may consume what it
returns, so sending them blind could lose items. A controlled live session is the next step.

**The control queues (X4).** Every `601` names the cursors of `603_1`, `603_0` and `604_0`. They are kept (forward
only, in `sync_state` like the message queues') and a control this client has no handler for is named once in the log.
Nothing acknowledges a control: they are acted on in memory, not stored. (Since the closing sweep the cursors are also used:
see "Connect-time pulls" at the end of this file.)

## Backfills over `messages` are one-way (2026-09-29)

`raw_data` cannot rebuild a row's text: a sync row keeps only parsed `attachments[]`, not the
original `content` or attachment list. Re-rendering every row turned good sentences into markers
(`[poll_event]`, `[event]`). A backfill may only replace a marker, a blank or a `%N$s` template with a
real sentence; it skips and prints everything else, and the skips show where the reconstruction is
lossy. Use `extractSyncText(msg, type, attachments)` (`src/zalo/transfer-sync/message-types.js`) with
the row's own stored `type`, because the numeric and string type maps do not round-trip. Before
writing: stop the daemon (one db writer), back up `zalo.db` with its `-wal` and `-shm` together, keep
a before/after JSON in `agent/work/`, and do all writes in one stop.

---

## A restore remembers what it settled, and a partial run is not a success (v3.0, 2026-10-25)

**The table.** `sync_ranges` (in `zalo.db`, `src/core/db.js`) holds, per conversation partition (the phone's opaque
`oneone/<id>` or `group/<id>`), the window a restore settled for it and whether that is `done`, `failed` (with why) or
`pending`. `src/core/sync-v2/ranges.js` is the arithmetic: a partition settled for a window that covers this one, up to
its last message, is skipped; one settled only up to an earlier last message is asked for from there (incremental); the
rest in full; an unfinished range for a conversation that is gone is dropped (an orphan). `--full-resync` ignores it all.

**What changed in a run.** Each shard's partitions are settled after the shard is stored: done when the phone served
them (or the session finished), failed when it reported them failed or a batch could not be downloaded, pending when
the session ended early (a resume asks for those). A failed partition is asked for once more in the same run, in
sessions of its own; if it fails again it stays failed for the next run. **Only a run that settled its whole window
records success** (`lastSyncOkAt`); a partial one used to, so the "synced recently" shortcut could hide the rest of
the work. `checkSyncFreshness` also refuses to skip while a range is pending or failed (`unfinished-ranges`).

**A conversation the phone no longer has** (error **502**, `PartitionNotFound`; seen
on the wire 2026-10-28, see Y8 above) has its range dropped and is not asked for again, and it is no failure. **Not done.** The client-side
`MSG_IMPORT_FAILED` (keep the range for the next run) has no equivalent here: a row that cannot be written is skipped
without a word, as it always was. Y5d is implemented as dropping orphans: what "promoting" them would mean is
not clear. The shortcut's one-hour age rule stays (readiness from ranges alone would
let `sync` never ping the phone again, a change of behavior nobody asked for); only unfinished work overrides it.
The resume asks the phone to confirm again: the conversation round is always sent first.

**The test harness.** `tests/helpers/fake-zalo/phone.js` plays a phone (acks, statuses, batches, failures, a decline)
and serves the batches from a fake download host; `SyncV2.restore` takes `opts.codecs` (the decryption and decoding),
so `tests/unit/sync-v2-restore-flow.test.js` runs the whole restore, request to released session, against it. It is
the only test that runs the real restore; the unit tests of the parts cannot see how they are put together.

## `npm run format` covers `src/` and `tests/` only

A session ran `npx prettier --write` on `skill/SKILL.md` and
`skill/references/command-reference.md` alongside its source edits. Neither has ever been
prettier-formatted, so instead of formatting the hunk it imposed prettier's markdown style on both
whole files: **115 changed lines in SKILL.md and 560 in command-reference.md**, from a one-sentence
correction.

They caught it in `git diff --stat`, confirmed both files had been clean at HEAD moments earlier,
backed them up, ran a path-scoped `git checkout --` on exactly those two paths, and re-applied the
content with anchored edits. Final diff: 10 lines and 2.

It ended there only because those two files happened to be clean that minute. With four sessions
writing to one tree, a 675-line reformat landing on someone's uncommitted work is not recoverable
by noticing. Hence the §4 rule: edit anything outside `src/` and `tests/` by hand.

## Lint warnings fail the gate (§4)

Until 2026-09-30 `npm run lint` was plain `eslint src/ tests/`, and `eqeqeq` and
`no-unused-vars` are set to `warn`. A warning prints but exits 0, so the gate passed with eight
of them standing in `src/core/db.js`, `src/core/lock.js` and `src/commands/sync.js`. Every
session saw them in its lint output and walked past, because nothing told it to stop — the
controller included, while noting them as "pre-existing". The maintainer asked why they had been left so
long; the honest answer was that no check ever failed on them.

That is the same shape as the commands that had never worked: a green check hiding a problem.
The script now runs `eslint --max-warnings 0`, verified by planting one unused variable and
watching lint exit 1 ("ESLint found too many warnings (maximum: 0)").

The eight fixes were behavior-neutral: six unused `catch (e)` bindings became `catch {`;
`ms == null ||` in `formatAge` was redundant with the `!Number.isFinite(ms)` right after it;
and `r.threadId != null`, a deliberate null-or-undefined test, was spelled out rather than
changed. `== null` is a common idiom, which is exactly why each one wants reading before
"fixing" — `=== null` alone would have let `undefined` through.

## A stand-in HTTP server answers with `Connection: close` (2026-11-27)

`tests/unit/media-age-zcloud.test.js` failed 1-4 of its cases only inside the full suite (from 3.5.0 on), never alone:
a request to its throwaway server ended as `fetch failed` (undici `UND_ERR_SOCKET` "other side closed", or
`ECONNRESET`) before it reached the handler, so a test read `network` where it asserted a 404, a zCloud fetch or a hit.
The cause is HTTP keep-alive inside one process: Node's server closes a socket idle for 5 s (`keepAliveTimeout`), and
the client's fetch pool, slowed by a loaded machine, can already be writing the next test's request to that socket. A
gap of about 5 s between two requests (RSA work, a slow test before) is what the full suite on a busy host adds. Shown
by a stress run on the test server (8 CPU burners, 6 copies of the file at once): 7 failing cases in 36 runs, each a
socket reset; with the server sending `connection: close` (no socket is reused) 0 in 60.

Rule for a test's own HTTP server that is asked more than once: send `connection: close`, or close idle connections
deliberately; never leave the reuse to the two keep-alive timers.

## Real ids in the repo, and why the rule alone did not stop them (2026-09-30)

AGENTS.md §0 #6 already forbade real user ids in tests and docs. On 2026-09-30 the tree still
held them in 24 places, found in two sweeps:

- **b0f267c** (the controller, prompted by the group-history fix agent): nine files. The owner's
  uid sat in a comment in `src/commands/group.js` (and `src/` ships in the npm tarball) and in a
  test alongside his display name. The retired disposable group's id sat in
  `src/core/sync-v2/conv-state.js` comments, in `command-reference.md`, and in a test under the
  heading "Fictional ids of the real length". A DM contact's id **and name** sat in
  `tests/fixtures/data.csv`, and again inside `archive.zip`, where no text search can see them.
- **The guard's first run**: 10 more digit-run ids and 5 *noised* ids. Two conv-state "fictional"
  ids matched a captured real thread id; the others were a captured sender id, a reminder topic id
  and an OA follower id in `eval-scenarios.md`. A noised id is the 32-character form sync stores in
  place of a uid, and `/api/gid/decrypt` turns one back into a uid and a display name, so it is an
  identifier too. One sat in a comment in `src/utils/quote.js`.

How they got in: values copied from live captures and logs into tests and comments, then called
fakes without anyone checking. Why the rule did not stop it: nothing checked the rule.
`tests/unit/no-real-ids.test.js` now does, in `npm test` and therefore in CI. Every 15+ digit
run and every 32-character noised id in tracked and unignored files, zip entries and paths must
match the fake convention documented at the top of that file. An allowlist of three entries covers
constants that are not ids (2^63, `Number.MAX_SAFE_INTEGER`, one rounded fake). It was proven by
planting a real-looking id in a file and inside a zip entry; both went red.

What a pushed leak costs: the values stay in history and in every clone. The remedy is a history
rewrite (the maintainer approved one for `main..v2.0-dev` on 2026-09-30), plus accepting that clones made in
the window keep them. Measured at the time: all three forks predate the leak; GitHub counted about
212 clone events after it. Names have no automatic check. The local leak check in `.agents/`
(§10) covers the wiki, not this repo.

### A local branch can outlive a scrub (2026-09-30)

The `main..v2.0-dev` history rewrite scrubbed every leaked value from every commit reachable
on GitHub. But a feature branch cut *before* the rewrite still has the old values in its tree
and in its own commits. On the night of the rewrite that was `fix/self-heal-backfill` (an agent
worktree, based on the pre-scrub daemon-writer branch): `git log --all -S'<noised id>'` returned
3 in that clone even though every remote ref returned 0. Verified local-only — no remote ref
contained any of the three commits.

So `git log --all -S` is a whole-object-store scan: it sees unmerged local branches, and it sees
GitHub's unreferenced-commit views until they expire. "0 on every remote ref" is the guarantee
the rewrite gives; a local non-zero from a stale branch is that branch, not a failed scrub.

The fix is never to push or merge such a branch. Take its diff, apply it onto the scrubbed tip
(where the leaked files are already fake), let `tests/unit/no-real-ids.test.js` prove the result
is clean, and delete the old branch. Merging it instead would put every scrubbed value straight
back on GitHub — exactly what the rewrite undid.

## Finishing P0 to P3: what was closed, and what was decided against (v3.0, 2026-10-25)

**Ctrl+C in a restore (Y6b).** `SyncV2.restore()` takes `opts.signal`. An abort is looked at between waits: while a
session waits for the phone, before each wave, and before the one retry round. A stopped run keeps every shard it
already stored, asks for nothing more, releases the sessions still waiting with reason 0 (cancelled) and the ones that
had finished with reason 1, records no success, and resolves `reason: "cancelled"` (not an error, so `sync` can say
what was kept). `src/utils/interrupt.js` wires SIGINT to it for `sync` and `sync-mobile`; a second Ctrl+C exits 130.
A restore routed through a daemon is not stopped by the CLI's Ctrl+C: the daemon's stage runs on, and stopping it from
the channel is a separate change.

**The maintenance question carries the stored numbers (L3).** `GET {maintenance}/api/chk?bkt=..&spt_mtn=..` takes the
`bucketId` and `supportMaintenance` of the `dr_config` the session's login learned (`maintenanceKeysOf`), for the
supervisor and for the wait after a login that failed with 70.
What 71 means is still an inference (an announced window; it does not block).

**The official QR is the only QR login** (`ZALO_QR_FLOW=legacy` was removed in 3.0.0); see the section above.

**Decided against, with the reason.**
- *Copy-then-delete when a Windows rename keeps failing (X7).* Not added. A copy over the target is not atomic: a
  reader or a crash can see half a file, and these files hold credentials and the account registry. After the
  2 s retry window the write fails loudly and the old file is intact, which is the better failure. The retry never ran
  out in any measurement.
- *Re-reading `archivedchat` and `recentsearch` on recovery (X2).* Not applicable: this client keeps no copy of
  either list (`conv archive` reads the list from Zalo each time it needs the version), so there is nothing to refresh.
- *Domain rotation and the `config_vesion` refresh (L2d, L2e).* The login has one host, and the refresh needs the
  keepalive answer, which has not been seen. Left until a live capture shows it.
- *A red-first reproduction of the old listener's TypeError on a missing `retries` entry (L11a).* The supervisor
  never lets the listener retry (`retryOnClose: false`), and the retry engine's tests pin the replacement (an
  undescribed key waits the last default delay, key 3003 included). The old listener is gone, so there is nothing
  left to reproduce.
- *Encrypt 2 and 3 on the fake socket (P0).* The fake plays plain frames. The cipher path our own code reads
  (`decodeFrame`, used by the restore and the socket tap) has unit tests for both, and the listener's frame decoder (`src/zalo/listener/frames.js`) has its own.

**Still needs a live session (a QR login).** `agent/work/probe-pulls.mjs` (local, not committed) sends the pulls 564, 537,
577, 515, 517, 518 and 603 one at a time to the test account and prints only the shape of each answer; it refuses to
run outside the test home and refuses the consuming pulls without `--i-accept-consuming`. Also open: a full-history
restore past the four-session cap (Y4b), a `532` ack with a real message (Y10), and the keepalive
question (L9).

## What the first live full-history restore found (v3.0, 2026-10-25)

Measured on an account with 2,367 conversations and about 750,000 messages; two defects, both old, neither seen by an
offline test because the fake phone's conversations are tiny.

**The restore stalled its own event loop (`findMessageByClientId`).** A synced message without a server id is stored
under the id of an already-stored live row with the same client id, found by `json_extract(raw_data, '$.cliMsgId')`.
That read and parsed the JSON of every row of the thread, once per message: 190 ms per lookup on a 42,000-row thread.
A CPU profile of the daemon (46 of 113 s in that one function, 9.6 s more re-preparing its statement) showed the
event loop blocked for 5 to 77 s at a time; pings went unanswered and Zalo closed the socket (1006). The same cause is
the likeliest reading of the September "1006 at batch 0" runs. There is now an index on the client id (`idx_messages_cli`,
with the same `json_valid` guard, so a lookup must use `CLIENT_ID_EXPR` to use it), the lookup sorts its few matches
itself because an `ORDER BY` made SQLite walk the timestamp index instead, and the statements are prepared once per
connection. 20,000 lookups take 150 ms. The index builds in 0.3 s per 57,000 rows, once, at the first open.

**The phone serves about 32 open sessions and then stops.** Message sessions were released only at the end of the run
(only the conversation session was released at once). The first full run stored 29 shards, had 3 in flight, and went
silent; the phone then showed no sync status, and the next start found 32 sessions open to release as timed out. The restore now lets go of a session when it has what it
asked for: each shard's session is released
as soon as it is stored (finished, or failed when it had an error), in the retry round too. The channel sends one
release per session however many callers ask. *(Superseded 2026-10-28: a run's sessions are released together, not
one by one as each is stored. The restore releases a wave together, in bursts of four.
What stays true is the cap: about 32 sessions open together.)*

**A live kick (L12b), 2026-10-26.** Opening Zalo in a browser on the account while the daemon ran: the socket closed with code
**3003 and the reason `KICKOUT_BY_WORKER`**; the supervisor, treating 3003 as retryable, reconnected 2 s later and the
new socket was refused at once with error 600, which ended the daemon (exit 3, "Another Zalo session took this account").
The newcomer is the one the server refuses, so the extra reconnect evicts nobody. The saved login was then refused (102):
a kick by a browser login ends the saved session, and the next start needs a QR. The `kickout-info` lookup first answered HTTP 200
`{error_code: 112, data: null}`: it had been given the zCloud viewer key, which is not the right one. The right pair is
`auth_ext_info: {viewer_key (334 characters), enk (24)}` in the **getLoginInfo** answer. With it the lookup answers error 0 and a sealed
`data` that opens, in the session cipher's shape with `enk` as a base64 key, to `{kickoutSrc: 2, kickoutTs}`;
`kickoutTs` is the second the session was replaced. What the source means is the server's own table,
`settings.features.kick_out_config[src]`: source 2 is titled "Device changed" ("You previously logged into Zalo on a
different browser"). The listener now logs that text and the time. Treating 3003 `KICKOUT_BY_WORKER` as terminal at once was considered and not done: 3003 is also in
Zalo's retry list, and a wrong guess would end a healthy daemon.

**The 3.0.0 live check, 2026-11-06.** On the new code, one browser login (a fresh QR login on the same account)
logged the kick (error 600), then `Zalo says why: Device changed …` 80 ms later, wrote `kicked.json` and `fleet status`
said `kicked`; the next connect removed the marker. A browser tab already logged in to another account kicks nothing. An
unread mark set on the phone while the daemon was stopped came back with the 603 replay (`replayed 1 control(s)`).
`friend alias` and `alias-list` are not routed through the daemon: each makes its own HTTP login, opens no socket and
does not disturb the daemon (the daemon logs the resulting `alias update` control as unhandled). **A reply sent from the
phone quotes with `globalMsgId: "0"`** and only the quoted message's `cliMsgId` (equal to that message's own
`cliMsgId` in the cache); `replyTo.msgId` is therefore resolved from the cache by thread and `cliMsgId`
(`resolveReplyTo` in `src/core/cached-message.js`), and every message carries its own `cliMsgId`.

**Auto sync at login (Y8), 2026-10-26.** With "auto sync" ticked on the phone's QR confirmation, the phone puts two
`transfer_sync2 / transfer_after_login` controls in the control queues (603_1 and 603_0), stamped at the login:
`{temp_key (64 characters), imei: null, pc: 0}`. The one to use is the latest that has a key and `pc` 0 (`pc` 1 is an offer for the
desktop app), and the key goes as `tempKey` in the conversation request. Live: the request went out
15 s after the login with that key and the phone showed no prompt (no status 3 at all); the same request with a key 765 s old
got the prompt. `login --sync` does this (`src/core/sync-v2/auto-sync.js`): it reads the control the moment the
socket is up, accepts a key up to two minutes old (our request goes out after about 15 s,
and the limit is only a guard), and puts the key in the conversation request only. It is an explicit command: the daemon
never starts a phone-backed stage by itself.

**`login --sync` seen end to end, 2026-10-28.** Official QR login with both scans, "auto sync" ticked, Confirm: the key was
in the queue 3 s after the login ("the phone offered auto sync 3 s ago"), the conversation request carried it, and the
restore ran to its summary with no prompt on the phone: 862 messages from 48 conversations (2,318 others were already
settled by earlier runs and not asked for again; the key works with the resume). One partition answered **502**
(`PartitionNotFound`): it was dropped as designed, and its session was released as failed while the other batch finished
and its 121 messages were stored. So the 502 is now seen on the wire, and the batch that holds such a partition ends
`(failed)` in the release line without anything else going wrong.

**What the phone does while Zalo is in use.** Zalo open and in use on the phone seems to pause the transfer; leave it
idle for a long restore. This is not proven (the run that went silent also had 32 sessions open).

**Other live results.** A window of 30 days (13,910 messages) restores in under a minute; a full restore stores 90,000
messages in its first shard. Every 590 and 591 is acknowledged with `err 0`; a `532` for a live push is answered
`{error: 0}`; the pulls 515, 517 and 518 answer in the shape of the old-message queues; 603/0 and 603/1 answer pages
of 50 `transfer_sync2` controls with `more`; the keepalive answers `{config_vesion}`, and a change in it now refreshes
the settings at once.

## Search: what Zalo does, what we do, and what it cost (v3.0, 2026-10-26)

**What Zalo does:**
search is local, in the client's own store. The keyword and the text are folded alike
(lowercase, every Vietnamese vowel with its marks to the bare letter, `d` for `đ`), then matched as a substring; the
keyword is at most 100 characters; a hit is shown as 70 characters before the match and 30 after; results come in
pages and the footer says how far back the local data reaches. No ranking exists in the code (F10): results are in time
order. The media tab filters by sender, by a substring of the title (folded), by extension group and by a date range
that is whole days. We follow all of that except the extension groups. The server switch `enable_matching_enhance` is
off for everyone and is not followed either.

**What we do.** `src/utils/vn-text.js` is the fold: it strips exactly the eight Vietnamese marks (grave, acute, tilde,
hook above, dot below, breve, circumflex, horn) from a, e, i, o, u, y, and leaves every other letter alone (`ñ`, `ç`
and `ü` keep theirs). It is built on decomposition, so the composed and the decomposed
spelling fold alike. `messages.text_norm` holds the fold of `text`; the three message writers keep it (every one of
them goes through `insertMessage`, `insertMessageIfAbsent` or `markMessageRecalled` in `db.js`, so nothing else had to
change). Rows written before the column existed are filled in once from `text` and never from `raw_data`, only where
the fold is empty. That backfill and the index below are **derived data, not message writes**: no `text`, `type` or other
column changes, and running them beside a live daemon changes nothing it should not.

`src/core/search.js` is the search: a keyword cut to 100 characters, `accents: "fold"` (default) or `"exact"` (the fold
finds the candidates and the accents are checked on each, case-insensitively and in either Unicode form), filters (thread,
sender, dates, types), pages keyed on `(timestamp, msgId)` so a message arriving meanwhile shifts nothing, the tabs'
numbers (matches by type), context around a hit, previews, and the coverage note (how far back the cache reaches, whether
a phone restore has finished, the pending gaps and the `sync --from` command). `msg search` and `zalo_search_messages` are
thin around it. `msg search` is marked local-only, so the program's pre-action login is skipped: it reads `zalo.db` and
nothing else.

**A page of a common keyword** (over 5,000 matches) reads the newest 4,000 messages directly, then asks the index for what is
older. Without that bound, a word common only years ago made the page read every newer message first: ten times slower
than the plain search on 80,000 made-up messages, and worse with every message added.

**The index, and why it is built the way it is.** Measured on a copy of the 421,000-message test account while the machine
was at 100% CPU for other reasons: a scan of `text_norm` costs 0.8 to 2 s, and 6 s for a keyword nobody wrote. An FTS5
trigram index of `text_norm` (+53 MB on 384 MB, 17 s to build) answers a rare keyword in 3 ms and the tab counts of a
common one in 0.14 s; a global `(timestamp DESC, msgId DESC)` index (5.5 s to build) lets a short or very common keyword
stop after its first twenty hits. They cannot be built in one go beside a live daemon (a long write lock would make its
writes fail), so `ensureSearchIndex` builds a slice per search, up to 2 s: the fold first, then the triggers that keep the
index current **before** the existing rows are indexed (so no row falls between), then the rows in slices of 20,000 with
`INSERT OR REPLACE` (indexing a row twice is harmless, and an interrupted run carries on from its saved place). Until it is
done a search scans and folds on the fly the rows that have no fold, so it is correct from the first call; the FTS only ever
narrows candidates, and the LIKE on `text_norm` still decides, so the index can change how fast a search is, never what it
finds. The first search after upgrading starts the build; `initDb` only adds the column (instant), so no other command pays. Measured on the copy: the first search folds 386,000 rows in about 22 s (one time, with a progress line in `msg search`), the next three take 3 to 5 s while the index is built in slices, and from the fifth a common keyword takes 0.25 s, two words 33 ms, a keyword nobody wrote 6 ms, an exact-accents search 0.8 s. Finishing the fold in the foreground is deliberate: when most rows have no fold, scanning them with the fold done on the fly costs as much (27 s), so a slice-sized budget would only add waiting. An MCP client sees the same 22 s once, on its first search of a cache that big.
A tombstone's text is `[deleted]`, which stays in the index and is never returned (deleted rows are filtered out).

**Not done, on purpose.** An extension filter for files (not worth a table here).
`ensureSearchIndex` is not run by a daemon at start, because a slice per search needs no coordination; a daemon that
searches little would finish the build on its first dozen searches. The wiki pages (EN and VN) are updated with the
release, like the logout pages.

## zCloud: what the queue means, and what we do (v3.0, 2026-10-26)

**How the queue works:** on each cmd 621 `mycloudMedia` push it walks the verify queue from its saved last noise id and applies
every page, newest reset first. An `add` entry is stored. A `remove` entry carries the messages it removes in
`msgInfo.extInfo.orgMsgs[{type, uidFrom, uidTo, clientDelMsgId}]`, and each becomes the key `cliMsgId_conversation_sender`
(a 0 standing for the account, a DM's conversation being the other side, a group's id carrying a `g` prefix in Zalo's
key). A `del_thread` entry clears a conversation's items older than its client timestamp (the first `orgMsgs` entry's
`uidTo`, or the group for a `group.leave`). Measured on a test account (2026-12-01, 666 `del_thread` entries): 632 are `group.leave`, the other 34 are `chat.delete` entries whose one `orgMsgs` item has type 2 (DM) or 4 (group), `uidTo` the conversation, `uidFrom` the anchor's sender, `clientDelMsgId`/`globalDelMsgId` the anchor and `destId` NOT the conversation (the account, its self chat or the conversation). Those sent by the account itself are conversation deletes and also clear the cached messages up to the anchor (`conversationDeleteOf`, `clearConversationUpTo`); the cut falls back to the anchor's client id as a time, never to the delete's `cliTs` (one entry's anchor was 2 hours older than the delete, and the messages in between are kept by Zalo). A `conv delete` sent by this engine produced no queue entry within 20 minutes; deletes from the phone do. A `reset_cloud` entry empties the store except the self chat (`send2me_id`),
and drops the page's entries that are older than it. `temp` and `duplicate` do nothing. The id of the last page is
saved, and the push is acted on at most once in 30 minutes. The old `sync-cloud` recorded `add` entries and only counted
the rest, so a recall, a cleared chat or a reset left items in the index for good.

**What we do.** `applyQueuePage` in `src/core/sync-v2/zcloud.js` is that page logic; `syncCloudIndex` applies each page
as it arrives and calls `onPage` with the place to resume from, which `sync-cloud` saves after every page and keeps when
the walk is complete (the old code threw it away then, so every run started from the top). The keys are computed the same
way (`cloudKeyOf`, `removalKeysOf`, `threadClearOf`), in this database's own conversation spelling (a group's id without
the `g`). `cloud_items` gained `zKey`, `seenAt`, `keyVersion` and `algoVersion`; rows written before get their key
from `raw_data` at the start of a walk. `--full` walks from the top and, only when the server has said it is done and
nothing failed, deletes every row no page of that walk stamped: the mark-and-sweep for an index the incremental walks left
stale. It never deletes before the end, so an interrupted full walk loses nothing. The store is not wiped first, because a
failed walk would then leave nothing.

**cmd 621 in the daemon** (`src/core/cloud-verify.js`, built identically in `listen` and `mcp start`). The live payload is
`{"mycloudMedia": {pageSize, lastNoiseId, forceVerify, onboardingCompleted, auditLocalCloudQueue, correctCloudKey}}`
as plain JSON in the frame's `data.data`. Rules: only after a person has run `sync-cloud` once (the first walk reads
the whole queue, megabytes for an old account); nothing when the push's `lastNoiseId` equals the saved place; at most
once in 30 minutes; never while another stage holds the lock (it takes the lock with `tryAcquire`, never waits); at most
20 pages, the next push continues; the four forcing fields are read and ignored (`sync-cloud --full` is the explicit
form); and **never an acknowledgment**: the onboarding ack after a first verify, `submitMediaExtInfo`,
`reset`, the QoS and migration calls all change what Zalo does with the account's cloud, and none of them is ours to send.

**Transport rules** (`zcloudGet`). A refused viewer key (-1, -205) is dropped, and we
fetch a new key once and repeat the GET, which is one extra request, so a stale key from the login does not fail the first
call of a run. After a refusal the login's key is never used again (it is known stale), which a first version got wrong:
the dropped key fell back to the login's. Server code 112, a dropped connection, an unreadable reply and an HTTP 4xx/5xx
are retried after 0, 5, 5 and 10 s; a 4xx/5xx moves to the next zCloud domain of the service map; every other code,
-201 included, fails at once. An error reply's own payload is decrypted and kept on the error (`error.payload`). Download
URLs are asked for through a 500 ms window (ended early by 50 waiting callers or 100 waiting ids), 100 to a request, and
reused for 60 s, no longer, because a signed URL is not something to write down.
`usage-mycloud`, `family-usage` and the family viewer key are read-only reads (`getMyCloudUsage`, `getFamilyUsage`,
`getFamilyViewerKey`). `family-usage` takes the account's own key on the zCloud host; the family's profile
(`getFamilyProfile`) is another service, `zfamily` in the service map, with the header `zfamily-viewer-key` and the
family's key pair. Its answer was not yet seen for an account with a family plan.

**Item shape.** The blob's key and versions are the item's top-level `encryptInfo {encryptKey, keyVersion, algoVersion,
cloudUrl}`. `mediaInfo.mediaExtInfo {data, encryptInfo {encryptKey, encryptVer}}` is the file-name and thumbnail
metadata under a different key; it stays in `raw_data` and is never taken for the blob's key. Nothing is decrypted.

**The key is out of scope (decision D8), and this is why it is a decision.** Reading names, thumbnails or blobs needs the
account's RSA private key, which a Zalo device gets from the phone: `GET req_cloud_key` opens a pending transfer, the phone
user approves, and the key arrives on the chat socket as a `personal_cloud` control, wrapped in a Signal-style message
addressed to the account's own E2EE session. Taking part needs a registered E2EE device identity, a state-changing step on
the account whose effect on other devices is unknown, plus secure storage, key-version and `correct_cloud_key` handling and
free-plan removal. None of it was built then. **D8 was reversed on 2026-11-15:** the device identity, the phone transfer
(no prompt for a registered device) and both blob formats were built and confirmed live; the key is sealed under the
account's data key (`accounts/<ownId>/cloud-key.json`) and a QR login fetches it for an account with zCloud
(`src/core/cloud-key-setup.js`, `login --no-cloud-key` skips it).

**A running daemon fetches the key on its own (owner decision 2026-12-21: as Zalo does).** Before, only a login (or `cloud key setup`) fetched it, and the login's step judged the plan once: an account
that bought a zCloud plan after its QR login never got a key, and its zCloud files stayed closed. Zalo asks for the key at
every session start while the plan is paid and none is held, again (even with one held) when zCloud says a plan was set
up, and when the plan changes to a paid one; it re-sends the request 3 times, 5 s apart, and does not repeat a request the
phone refused. The daemon now does the same (`src/core/after-login.js`): at each handshake with no key stored while
`accountWantsCloudKey` says yes (a failed try waits 6 hours), on cmd 601 `personal_cloud` `pcloud_setup_completed` (always)
and `pcloud_change_plan` to plan 0 or 100 (when no key is held); a refusal is kept in `cloud-key-auto.json` and asked again
only on a plan event or `cloud key setup`. Plan events older than a day (replayed from the queue after a long stop) start
nothing. One deliberate difference: Zalo drops the key on a free plan; we keep it while zCloud still holds files, because
it is still what opens them. Each request is one content-free line in `daemon.log`. Beside a running daemon, `cloud key
setup --confirm` is run by the daemon on its socket (the `cloud-key` stage), and a fleet's `cloud-key` job runs it.
A reply that did not decrypt ("bad MAC") right after a fresh device registration succeeded on a second run reusing the
same device, so `obtainCloudKey` asks once more on the stored device, its subdevice sessions built again, before failing.

**The Signal slice is our own code (2026-11-15).** `cloud key setup` later built that device identity
(`src/zalo/e2ee/`). Its first version ran on a GPL-3.0 Signal library, a release blocker for this license; it was replaced
by `src/zalo/e2ee/signal-protocol.js` (X3DH both roles, the Double Ratchet, the two message types hand-coded) and
`src/zalo/e2ee/curve.js` (Curve25519 and XEdDSA on `@noble/curves`, MIT). The variant's only difference from standard
Signal v3 is the HKDF info labels: `ZaloText`, `ZaloRatchet`, `ZaloMessageKeys`. Before the library was removed, an
interop run checked every flow both ways against it under those labels (our pre-key message and our replies came out
byte-identical with the same randomness, each side decrypted the other's, 64 signatures each way); its outputs are the
known-answer vectors in `tests/unit/e2ee-signal-vectors.test.js`. Two details matter: verification takes the Edwards sign
bit from the top bit of the signature (27 of 64 signatures from the other implementation set it; a strict XEdDSA verifier
would refuse them), and the session record keeps the layout the library wrote, so a device sealed before the change keeps
its sessions with the phone and needs no new registration. The store accepts every peer identity and records the latest
(the peers are the account's own devices; the library's lookup never refused one either).

## Reads: Zalo's read-only endpoints (v3.0, 2026-10-26)

**What it is.** `src/zalo/reads.js` is a table of 49 reads (48 until `translate`, 2026-12-31; 41 until 2026-12-26, when the galleries, the sticker packs, one effect and the AI stickers were added; 42 until the todo reads were removed on 2026-10-28; 40 at first; the closing sweep added `blocksharing-list` and the local `voice-transcript`): for each, the service-map host, the path, the
command id and the body it encrypts into `params`. They all use the session cipher (a GET with `params` in the query, or a POST with `params` in the form
body); the two login-host reads (`check-update`, `server-settings`) have plain replies, with `data` unencrypted.
`callRead` sends one; `buildRead` shows the request without sending it. Surfaces: `read list` and `read run`
(`src/commands/read.js`) and the MCP tool `zalo_read` (`src/mcp/mcp-tools.js`). A test keeps the table to reads: no path
of it names an update, removal, send, seen mark or the like.

**Live check.** They were run on the test account, with shapes printed and values not. 35 answered at first; `pin-list` (added
by P7a) and `offline-check` (answered `{}`, `0`, `0` with a list of ids and `evict`) made 37. The other three, the `todo-*`
reads, answer `-69` ("stop retry"), which the zCloud report reads as a server refusal, so the account probably has no todos
feature (their request shape is untested). Nine more were in the first table and are **not offered** because Zalo
answers them with 404 or an error: `cm/getpath`, `cm/mget`, `cm/rgetv2`, `group/analyse`,
`message/get_backupmsginfo`, the sticker `category/list` and `recommended`, and the GIF by-category and by-dictionary
reads. A known method is not evidence that an endpoint is alive. The group-history reads we use (`getrecentv2`,
`getoldv2`) are the ones seen answering live. `zalo_get_history` `around` and the scroll down from an old message use
`rgetv2` (`msgJump` 1 and 0) since 4.1 and the version after 4.9; no live answer to it is recorded yet, so a refusal of the
first falls back to `getrecentv2` from just after the message (`pageAround`, `src/core/history-fetch.js`). A refused scroll down
ends the page with a `note`. The holes a jump leaves are in `src/core/history-holes.js`.

**What the live check corrected.** `check-update` answers 1001 ("Item not found") to this client's version, which is an
answer (no update information), not a failure. `server-settings` replies with plain JSON, not the session envelope, which
`resolve` cannot read, hence the `reply: "plain"` flag. `friend-verify` takes an array of `userId_version` strings, not a
map. A group's `message-status` needs `{tId, ids}`, with the message ids. `important-messages` pages back from a `lastId`;
a `newestId` of 0 is refused, so the newest page is a `lastId` past every id. `last-messages` accepted both shapes of its
argument; its answer is queue-shaped, with message arrays, so it is a read of what Zalo holds, never printed in tests.

**Not done, on purpose.** The state-changing endpoints (plan 6.2) are not in the table and are added one at a time with the
owner's approval. AI translate (`translate/v1/setting` and the rest) is dropped for now (D5): its GET goes through a transport
not yet studied. The emoji-status pair carries `{imei}` as its body, which the live account accepted.

## Writes: Zalo's state-changing endpoints (v3.0, 2026-10-26)

**What it is.** `src/zalo/writes.js` is a table of 28 writes (27 until `sticker-sets-update`, 2026-12-26; 33 until the todo writes were removed on 2026-10-28; 24 after P7a; the closing sweep added nine) on the same request path as the reads (`src/zalo/web-call.js`, which `reads.js` and `writes.js` share), each with its host, path, command id and body. Surfaces: `write list` and `write run` (`src/commands/write.js`) and the MCP tool `zalo_write`. The owner approved building all four groups of plan 6.2; the first version was written and tested offline, and P7a (2026-10-27) then ran them on a disposable group ("Việc riêng - AI test", whose members are the owner's accounts) and on the owner's companion account. **14 of the 24 were seen to work; 10 were not, for reasons recorded in each entry's `note`.** Two more (`profile/mode`, `closefr/update`) answered 404 and were removed. Guards: each entry has a `risk` (`private`, `visible`, `destructive`); `callWrite` takes `dryRun` and then sends nothing and returns the request with its body decrypted; `write run` refuses without `--yes` (or `--dry-run`) and `zalo_write` without `confirm: true` (or `dryRun: true`); tests keep the `verified` set exact and keep the table's endpoints and names disjoint from the reads, which a test holds to reads only.

**Built, with what the body is.** The multi-recall (`multi_undo`, `multi_undomsg`) sends, per message, a fresh client id,
the original's client id (`cliMsgIdUndo`) and its global id. The group note and reminder writes (`topic/createv2`,
`updatev2`) are the revamp builder's v2 branch: `pinAct` instead of `needPin`, `repeatRule` and `onlyMe` when given, `params`
as a JSON string, or `{}` (not an empty string) when absent. Pins use `pinv2` and `unpinv2` (GET), `pin/update` (POST) and
`multi_unpin` (GET). The todos are `board/personal/todo/*` and `board/personal/delete`; several of them are GETs that change
state, which is why the table carries the method per entry and `risk` does not follow it. `group/kickout/multi` removes ONE
account from several groups (`grids`, `member`), not several members from one.

**Left out, and what would be needed.** (1) The sending flows that upload or re-send content: `photo_url` is a re-send path
whose request goes through a helper (`transformParams`, then `_postSendMsg`) that adds fields; `sendpt`, `sharefile`,
`sendmp3`/`voicemp3`, the GIF and video chunk uploads and `upthumb` are multi-step uploads; the engine already sends images,
files and videos. A local mp3 as a voice message can be had by uploading the file the way `msg send-file` does and sending
the URL with `msg send-voice`. (2) `convlabel/manage/*` and
`blocksharing/*`: only their paths and command ids were known then,
and block sharing is a zBusiness feature (error 829 when not allowed). `label update` still takes a raw label payload.
(3) `voice2text`: no request shape was known. (4) The receipts: the legacy `seen`/`delivered` forms and `subtab/seen`
change what other people see, and the v2 forms are already sent.

**The numbers, traced (P7a, 2026-10-27).** They are Zalo's enums: a board item's type is
`text 0, link 1, message 2, poll 3, reminder 4` (a reminder is a `text` topic with a start time and
an emoji; `reminder 4` is the board's own label for it), an RSVP answer is `none 0, accept 1, reject 2`, a todo's status is
`waiting -1, inProcess 0, done 1`, the account's presence mode (the `user_mode` of its profile, 0 on the test account) is
`available 0, away 1, busy 2, invisible 3`, and the source of a multi-group removal is `unknown -1, profile 0,
mediaStore 1, contextMenu 2, operate 3, reviewRetry 4, suggestion 5`. A repeat rule is the RFC 5545 string Zalo
expects, `RRULE:FREQ=<DAILY|WEEKLY|MONTHLY|YEARLY>;INTERVAL=1;[BYDAY=MO,TU,..;]`, sent as a JSON array of one string in
`repeatRule`, with the legacy `repeat` code beside it (daily 1, weekly 2, monthly 3, yearly 4) and `onlyMe` as 0 or 1 (also
inside the topic's `params`); both fields go together or not at all. **Not traceable:** the close-friend action
(`closefr/update` answers 404), a suggestion's `src` and `type`.

**What the live runs corrected.** `unpinv2`, `pin/update` and `multi_unpin` name a pinned item as `{topicId, topicType}`,
not as a bare id (a bare id answers 114), and need the pin board's version from `board/pin/list` (the new `pin-list` read).
`recentsearch/update` takes `{id, type[, last_update_time]}`, not the shape `recentsearch/list` returns. A reminder is not in
`board/list` (it is in `board/listReminder`), so a cleanup that lists the board misses it. The `multi_undo` family
returns `{data: {<new client id>: <value>}, status: 0}`. `kickout/multi` really removes the member from each listed group
(checked on the disposable group; the member was added back). `topic-create` with `onlyMe` is honored (`onlyMe: 1` comes
back). `sync_action/media` accepts an empty list. The todos answer `-69` (feature off for the account). `profile/mode` and
`closefr/update` answer 404. What a send returns: `message.msgId` and `message.cliMsgId`; the recall needs both.

## P7: the live verification sweep and the hardening (v3.0, 2026-10-27)

**P7a, what was run live** (test account, a disposable group "Việc riêng - AI test" whose other members are the owner's own
accounts, and the owner's companion account as the target of anything that touches a friend; ids are never written
down). Reads and writes are in the sections above; the rest:

- **Board and message writes** all worked as recorded in the Writes section, after three corrections the live run forced
  (the pin refs, the search-history items, the repeat-rule serialization). Everything created was removed again, and the
  Companion account was removed from the group and added back.
- **`sync-cloud`**: a first walk to completion (two runs, resumed from the saved place), then `--full` over all 102 pages
  (35,994 items kept after 466 `remove` entries were applied; nothing to sweep). The queue's removals are real and numerous,
  which is what Z1 was for. Resuming from a page-100 cursor gave exactly the last two pages.
- **cmd 621**, in a real `mcp start` and a real `listen`: with the saved place behind the server's, the daemon walked two pages
  and recorded 560 items; with it level, it did nothing and said so (that line, `notice (cmd 621)`, was added by this pass:
  before it, "nothing to do" was silent and indistinguishable from "never arrived").
- **A real MCP session** (the SDK client over stdio): 27 tools, `zalo_read` listing and running, a missing argument refused,
  `zalo_write` refused without `confirm`, a dry run, and a real write.
- **Soak**: `listen` stayed up 30 minutes on the test account with no drop, no kick and no retry; self-heal recovered the
  messages missed while it was down, and the delivered receipts went out. `unknown-acts.json` was not written, which means no
  action it does not know arrived in that time.

**Not run, and why.** (1) The consuming pulls `515`, `517`, `518`, `603`: they may remove what they return from the server's
queue, and the account is the owner's real one. (2) The listener on a real network cut: it needs someone to switch the
network off and on. (3) A restore without the four-session cap: not needed, see the sync section. (4) A non-empty
`sync_action/media` list, a real `oa-block`, a real suggestion for `recommend-remove`: nothing disposable to aim them at
(`recommend-remove` and `recommend-seen` were seen working on 2026-10-28, see "The Companion checks").
(5) The three todo writes and reads: the account answers `-69`.

**P7b.** X10: `src/core/unknown-acts.js`, attached identically by `listen` and `mcp start` (a test reads both files' syntax
trees): an action the server pushes (`602`, or an unhandled `601` control) that nobody handles is named once in
`unknown-acts.json` of the account folder, with its first and last time, its count, the command that carried it and the key
NAMES of its data (never the values). Bounded (200 names), counts written back at most once a minute, never throws into
the socket. Since 2026-10-28 it also notes a socket COMMAND that is neither handled nor named in `KNOWN_COMMANDS`, as
`cmd/<cmd>_<subCmd>` in the same file (the socket tap's `onAny` gives it each frame's header; the body is decoded once, on first
sight, for its key names): 533, 570 to 578, 592, 604, 614, 620, 623 and 800 had been seen on the wire and left no trace.
L16: decided against, see below. L17: comments and notes made true (the 532 ack shape, the pulls' answers, the
four-session cap's reason, the cookie note).

**L16 (optional boot reads), decided against.** The reads exist on demand (`read run server-settings`, `blocklist`, the zCloud
usage reads); nothing of ours consumes them at boot, and a boot that makes calls nobody needs is traffic that is not free for
the account. They can be added where a feature needs one.

**Error 71 (corrected in the closing sweep).** The maintenance check (`maint.chat.zalo.me/api/chk`,
sent with the stored `bkt` and `spt_mtn`) answers `{error_code, data: {startTime, endTime}}`, the times in milliseconds. What
the answer means: 0 ends the check (the servers are fine); 70 while the app is running
reloads it into the maintenance screen, and 70 while it is starting keeps re-checking; 71, running or starting, means "continue
checking": the app stays up and the check goes on. Between checks it waits by one rule, `s(window, now)`: inside the announced
window an hour, from the window's end (or with none announced) a minute, and before the window a flat 0 ms (which asks in a
loop; this client waits a minute there instead). That rule applies in the 70 loop too, so during an announced window even a
live maintenance is asked about hourly, not every minute.

What is built (`src/zalo/maintenance.js`, `socket.js`, `core/socket-host.js`): `checkMaintenance` returns the window;
`pollDelayMs` is the rule above; `waitOutMaintenance` waits by it; and after a 71 the supervisor (or the host, when the 71 came
while logging in) starts `watchMaintenance`, which keeps asking by the same rule while the socket carries on: a 0 ends the
watch, a 70 sends the socket back into the maintenance wait. The question goes out
through the account's own fetch, so a proxied account's question leaves by its proxy. The earlier text of this note said the
poller asked hourly after a 71; it did not (a 71 only let the login proceed, and the unused hourly constant was removed).

What 71 means on Zalo's side (a notice before a window, or a degraded service) has never been observed, because Zalo was not
in maintenance during any observation; what is built is what to do with it, not why. That cannot be closed by a test and is
recorded here as such.

## The closing sweep before P8 (v3.0, 2026-10-27)

The owner asked for every open item of P0 to P7 to be closed or answered before the docs and release phase. This is what
was found and done; each item says whether it was closed by code, by a live run, by evidence, or
by a decision, and the few that need the owner's hands are listed at the end.

**Two defects found by looking, both older than 3.0 (the second is also in 2.5).**

- *Every proxied account failed to log in.* `createProxyFetch` handed an `undici` 8 `ProxyAgent` to Node's global
  `fetch`, which has its own undici (7.30 in Node 24.22): the pair fails every request with "invalid onRequestStart
  method", reported as "fetch failed". No offline test had ever sent a request through a proxy. It now uses the
  package's own `fetch`; `tests/unit/proxy-fetch.test.js` sends through a local proxy and goes red on the old pairing.
  The maintenance question and the supervisor now go out through the account's own fetch too, so a proxied account's
  question leaves by its proxy.
- *A restore wrote a row it could not write into an empty `catch`.* A full disk or a locked file left a hole, the
  conversation was marked restored and the run said "complete". The failure is now counted (`rowErrors`,
  `firstRowError`), the partition is settled as `failed` (`write-error`) so the next run asks again, the run is
  `partial`, and `sync` says how many rows and why. This closes Y2b
  (`MSG_IMPORT_FAILED`).

**Error 71 and the maintenance gate (L3).** Corrected: nothing "asks hourly after a 71". The rule is
`s(window, now)`: an hour inside the announced window, a minute from its end or with none, and (before the window) 0 ms,
which would ask in a loop, so this client waits a minute there. 71 is "continue checking": the app stays up and the
check goes on, and a later 70 reloads it into the maintenance screen. Built: `pollDelayMs`, the window read from the answer,
and `watchMaintenance`, which the supervisor (after a 71 in the maintenance wait) or the host (a 71 while logging in)
starts, and which hands a 70 back to the supervisor as a new maintenance wait. What 71 means on Zalo's side was never
observed; that cannot be closed by a test.

**The saved login never renews (cookie rotation, L8).** In every session observed (a few minutes to a long session)
the chat session cookie `zpw_sek` (90 days) is set exactly once, by `jr.chat.zalo.me/jr/pushsession`
at login, and cleared at logout; `zpsid` (a year) likewise; no API answer re-issues either. A renewal call
(`exta/rnw`) exists, but nothing calls it. So nothing extends a login, and the useful thing
to build was the date: `src/core/session-expiry.js` reads `creation + max-age` from the saved jar, `whoami` prints it
(`sessionExpiry` in `--json`), the daemons log it at start, and the health snapshot warns from 14 days before
(`session`, `zalo_session_days_left`). Never a cookie value.

**Login host rotation (L2d).** There is one `authDomain` for `getServerInfo` and `getLoginInfo`; there is no
rotation to follow. Closed by evidence.

**Ctrl+C on a restore routed through a daemon (Y6b).** The channel now has `POST /sync/cancel`: it aborts the running
stage's signal, which `traceRunners` forwards (that wrapper dropped a third argument; a test caught it) to `restore()`;
`restoreViaDaemon` in the CLI sends it on the first Ctrl+C, and a second quits at once. Walking away without asking still
does not stop a stage.

**A real network cut (the plan's open live test).** A local CONNECT proxy that can be cut and restored, with
`ZALO_NET_PROBE` pointed at it, carried a real `listen`: (1) connections reset for 25 s and for 120 s: the socket closed 1006,
one retry (`interval_check`, 1.1 s) came about 2 s (25 s case) and 6 s (120 s case) after the network returned, self-heal closed each gap, no
relogin; (2) a black hole for 60 s (sockets open, no bytes): the socket stayed up through it (no ping was due, and a network that is
down is not a reason to close a socket); the bytes the test proxy had dropped then broke the stream at its release, which
is an artifact of the test, and the reconnect and the gap recovery worked; (3) a black hole of 215 s across a ping: the echo did not come, the socket closed under 5011, then 5012
(establish timeout) every ~18 s with the endpoint rotated after the table's five, and the unanswered queue ack was dropped after
three tries; after the network came back it reconnected and recovered. The hammering the old ladder would have done did not
happen. Not tested: a cut that leaves some hosts reachable (a captive portal).

**What the live login settings say (L11, the retry table).** The server's own table for this account has the same shape as
the defaults in `src/zalo/retry.js` (5012 and 5011 `max` 5, 4001 `max` 8 with `[2000, 3000, 5000, 8000]`, `5008` with five longer
steps, `rotate_error_codes` `[5011, 5012, 4001, 5008]`, `ping_interval` 180000, `reset_endpoint` 600000); the server's values
win over the defaults whenever the login carries them, which it does. It also carries `chat_label.api.update_label_version: 2`
and `v2t.transcribe.enabled: true`, and no `task_setting` at all.

**The ping echo (L10).** A real ping is `2/1 {eventId: <number>}` and its echo is `2/1 {eventId: <number>}`, the id at the top of
the frame body: the supervisor's first reading. Closed.

**zCloud reads (Z6).** `getMyCloudUsage`, `getCloudUsage`, `getFamilyUsage` and both viewer keys were run live: all answer;
the family key is a separate pair of the same sizes; the family usage list is empty (no family plan). Closed.

**Todos.** The six todo writes and three reads answer `-69` because the todo feature needs
`settings.features.task_setting.enable`, and this account's login settings carry no `task_setting`. The request shapes
stay unverified here; another account may have the flag.

**New surface found (D5: build all but AI translate).**

| Endpoint | Result |
|---|---|
| `convlabel/manage/{add,update,delete,reorder}` | built (`label-add`, `label-update`, `label-delete`, `label-reorder`) and all four seen working live on a throwaway label; the account's settings select exactly these (`update_label_version` 2) |
| `message/gif`, `group/gif` | built (`gif-send`, `gif-send-group`), seen working in the disposable group and in the Companion DM; the arguments are what the GIF picker's result carries. `sendGif` (4.9.0, `zalo_send_message` `gif`) sends the same with `src` 1 (the picker over the message box) and the conversation's `ttl`; Zalo's GIF send has no field for a text or a quote |
| `friendboard/reorder` | built (`pin-reorder-1on1`), seen working on the Companion DM (two pins reordered, then removed) |
| `aifeatures/voice2text` | built (`voice-to-text`): the answer is only a request id; the text arrives as a `601` control `voice2text/convert_finish {req_id, err, text, url, has_more}` (the first real unknown action `unknown-acts.json` ever caught). `src/core/voice-text.js` keeps it in `voice-text.json` (both daemons, identically), and the local read `voice-transcript` returns it. Seen end to end |
| `conv/blocksharing/{getConvers,updateConvers}` | the list read answers; the write answers 829 "zBusiness accounts only" on this account |
| `recommendsv2/remove`, `read-requests` | alive, need a real suggestion or request (the `src` and `type` of a suggestion are the server's own `recommSrc` and `recommType` of the list item; `type` 1 is a suggestion, 2 an incoming request) |
| `oa/block`, `oa/unblock` | answered error 0 for a real Official Account (block, then unblock, on one the owner named); no profile, block-list or mini-profile read showed the flip, polled for three minutes (a friend block shows at once in the same read), so the effect could not be seen from the CLI. Tried on Skyline VMAC and Zalo Video (error 0, no flip) and on the system Zalo OA (error 112); only the account's own user id is accepted as `oaid` (the global id and username answer 114). The account ended as it began. Zalo for Developers was tried again after the owner marked it "Quan tam" (interest) on the phone: the profile still showed `isFr` 0 and the block still changed nothing, so the profile reads do not carry the follow state, or it had not reached them. **Settled the same day in Zalo:** a block made on Zalo for Developers persists (after a reload the chat bar reads "unblock to send messages to this OA"); the CLI's `oa-block` does the same (Zalo, opened afterwards, showed that bar and the line "cannot send, you blocked this OA" for a message sent after it), and the CLI's `oa-unblock` lifted a block made in Zalo (the next message went through). The request is `{"oaid":"<19-digit user id>"}`, params only. The profile read is blind to it, and the send call still answers success, so only Zalo itself shows the state. The OA was left unblocked |
| `sync_action/media` | each list item is `{fromUid, destId, isGroup, cmi}`, sent when a photo or video is opened or a file downloaded; its effect is unobserved |
| `closefr/update`, `profile/mode` | no replacement exists; the feature flag is off |

Closed as covered, dead code, or not worth a command: `sendpt`, `sharefile`, `sendmp3`, `voicemp3`, `upthumb`, the local GIF
chunk send (the engine makes the same request), `photo_url` (a forward's shortcut), the video chunk uploads (a local video
goes as a file), `mediastore/remove`, `sticker/personalized/update`, the v1 variants, `action/query`, and the
legacy and reaction receipts and `subtab/seen` (the owner did not pick the receipts; the v2 forms are sent). Credential and
account flows, calls, E2EE, LAN friends, zBusiness and eKYC, and the zCloud calls that cost money or acknowledge onboarding are
out on purpose (S10, Z3).

**Closed by reasoning.** Promoting orphan ranges (ranges of the conversation list that await a message sync becoming
message ranges) has no meaning here: this client's ranges exist only once a
conversation list has named the partition, so there is nothing to promote (Y5d). The two `532` acks that got no answer in
the first live runs match the black-hole run: an ack sent while the network is gone gets no answer, is dropped after three
tries, and the server delivers the item again (Y10).

**What the sweep could not close alone.** The wiring of the connect-time pulls (515, 517, 518, 603 and the 564/577/537 requests) is a design choice with a risk to the account's queues, and four checks need the owner's phone or a second account (a login with auto sync, done 2026-10-28, and the kick-reason line that follows it, a full restore past the old session cap, the todo and friend-request writes, and a real Official Account for the block calls). They are named in the sweep's report to the owner.

## Connect-time pulls: what each is, and what this client now does (v3.0, 2026-10-27)

The owner asked for the connect-time pulls (X4 to X6) to be wired. Each was studied (private notes in
`agent/docs/`), and the answer is not the same for all of them.

**What each one is.**

- **603** (the control queue, `603_0` and `603_1`): the controls the server held while the client was away: group and friend
  events, unread marks set on another device, a transcribed voice message, sync statuses. A pulled page goes
  through the same handler as a live `601` push, the cursor is persisted first, and nothing is acknowledged. A read does not consume
  it: the server repeats from the cursor the client sends.
- **515, 517, 518**: the end-to-end encryption (Signal) queues. 515 carries 1-1 messages encrypted for this device (the
  twin of 510), 517 Signal session-control items, 518 delivery records about encrypted messages this device sent. Which
  queues a client pulls is decided by the server's handshake (`qCmds`, `ctrl_qCmds`, `bk_cmds`), not by constants. 515 and
  517 cannot be used without libsignal, and a client that pulls them and advances its cursor without decrypting loses the
  items; 518 is the only cursor-less queue and is deleted by an acknowledgement (`557` for 1-1, `558` for groups), so an
  unacknowledged page comes back on the next connect, and an acknowledged one is gone.
- **564**: the Signal key id. **577**: a request for the last-read position of conversations the local store shows as unread
  and for which the offline pull produced no `clearUnreads`; its reply only clears unread badges. **537**: the list of
  media already downloaded on another device, used to prefetch the same media.

**What was done.** A daemon pulls `603` on every connect, beside the message queues (asked in the same moment since
2026-11-10), from the cursors it keeps
(`src/core/control-replay.js`, called by `src/core/self-heal.js`, so `listen` and `mcp start` do it identically and
`--no-self-heal` turns it off). Each page is handed to the listener as a `601` push: the frame's command is rewritten and
the bytes are emitted on the socket as a binary message (`ws` gives its `onmessage` consumers text unless told the frame
is binary, and the listener ignores a non-Buffer; a test on the real listener caught that). The listener then emits the same
`group_event` and `friend_event` it emits for a live push, and everything that reads `601` here (unread marks, transcripts,
the unknown-action collector, the cursor keeper) sees it. It never asks without a saved cursor (a first pull would replay
everything the server still holds), never acknowledges, and says when the server reports it dropped entries. One cold
control answer was slower than ten seconds, live; it got three times the per-page wait until the per-page wait gave way
(and came back on 2026-11-12 as a 30 s wait for one page inside that deadline, see the offline-queue section)
to the catch-up's single 480 s deadline. Seen live on the test
account: eight real controls that arrived while the daemon was off (a group join, friend requests and their rejection, a
contact-tab mark, an emoji status) were replayed from the saved cursor and the cursor moved.

**What was not done, and why.** 515, 517, 518 and 564: they belong to the Signal stack, which is out of scope on purpose
(plan S10: no E2EE message endpoints), and pulling them without it can only lose data. 577: this client keeps a read
watermark per conversation, moved by the `clearUnreads` rows of the offline pages and by `sync`, not an unread count, so
there is no list to send. 537: a prefetch hint; media is fetched by the shared downloader. The builders stay in
`src/zalo/pulls.js` for a client that has the Signal stack. The builder for 537 now reads the cursor from `id` (it
read `actionId`) and asks for 50 items.

**The pin control, found by the replay.** The first real replay named an unhandled control, `pinned_convers/update` with data
`{tab, action, pinIds, ts}`. It is the live signal that a conversation was pinned or unpinned on another device. `pinIds` are
conversation ids (`g` + group id, or one letter + user id) and `action` 1 as a pin. It is now handled
with the unread marks (`src/core/read-state.js`, `pinMarksFrom`): `conv_state.pinned` follows it, and `listen` prints a `pin`
event. Before this a pin changed on the phone reached the cache only through `sync`.

## A restore in waves (v3.0, 2026-10-28)

**What was wrong.** A full restore of the test account (2,366 conversations, 79 sessions) lost its WebSocket again and
again: **code 1006, no close frame, about 60 ms after we sent a cmd 590, before its ack**, at random (about 2 of 12
requests, 2 of 21, 1 of 60, whatever the pacing). After a drop the reconnect sometimes served one session and then went
silent for minutes. A restore of 421,000 messages had completed on 2026-10-25 with the same wave code. Refuted first, so
nobody repeats them: event-loop stalls (measured with `monitorEventLoopDelay`: nothing over 2.7 s near any drop), a
request sent before the release ack (now ack-ordered: 591, ack, 590; the drops went on), a burst of four
requests (four within 87 ms is normal), too many open sessions (one socket served 30 and more).

**What the protocol expects** (the research is local, decision D11; private notes in `agent/docs/`):

- **Nothing is sent before the server's hello (cmd 1/1) has been processed**; the first frame after it is a ping,
  then one ping every 180 s. Ours: no ping for 180 s, then two in the same millisecond (the listener's timer
  and ours), and after a reconnect the first 590 went out 1 ms *before* the hello.
- **Every socket starts by releasing the sessions of the one before** (reason 3, back to back,
  before any 590). We never released a dead socket's sessions: 39 were open on the phone at the second
  drop of one run.
- **A run's sessions are requested up front, ack-paced, consumed, and released together at the end**.
  Not one by one as each is stored, which is what we did.
- **After a 1006 the wait is at least 2 s** (2, 3, 5, 8 s) and every pending request is rejected at once; we reconnected
  after 0.5 s.
- **Nothing is sent back for a 601 or a batch**, so no acknowledgement is missing from our side.
- **The phone's "preparing data, n %" belongs to another sync**, an HTTP `pull_mobile_msg` that makes the phone build a
  snapshot, picked by a remote-config flag. This client has no such path.

**What changed** (`src/core/sync-v2/`, `src/commands/sync.js`):

- `connectListener` resolves on the hello (`cipher_key`), not on open, and pings at once; the keepalive no longer doubles
  the listener's ping on the default cadence; `reconnectListener` pauses 2 s (`RECONNECT_DELAY_MS`).
- After a reconnect the channel releases every session it still holds with reason 3 (`releaseAbandoned`, one at a time)
  and counts `ussidx` again (0 for a repeated conversation round, 1 for a resumed message round).
- A wave is up to 30 sessions (was 4), requested up front, held until the wave is stored, then released together; a 590
  also waits for the releases still unanswered. *(Superseded 2026-11-27: every session is released together at the
  end of the run, and no 590 waits on a release; see "A restore as fast as Zalo's".)* **The release is one session at a time, each after the previous ack**: a
  burst was answered only in part (two acks for thirty releases, two for each burst of four, the rest unanswered for 3 s
  and fine when sent singly).
- A message session the phone left incomplete and idle for a minute (`STALL_IDLE_MS`) fails alone,
  not the run: what arrived is stored and the conversations it never delivered are asked for once
  more at the end. Before, the run waited out the 10-minute idle timeout and stopped partial (seen live: 29 of 30
  conversations of a session covered, its last batch seen, one batch index missing, the phone idle).
- While any session is waited for, a line every minute says what it has and lacks (`still waiting for the phone: 30
  batch(es) so far, 29 of 30 conversation(s) covered, ...`).
- A restore may spend three reconnects (was one): none of the dozen or so reconnects of that day prompted the phone again.

**What the live runs showed.** Before: drops in nearly every run, restores that finished only across four to six runs and
as many taps. After: three full restores, 79 sessions on one socket for 12 min 41 s with no drop (closed with 1000), 68
sessions in six minutes, 46 in three; a fourth had one drop in the first wave's requests and resumed in 2 s (a new
socket, the dead socket's sessions released, the rest of the run), then met the incomplete session described above. **Not proven which change did it**: they went
in together, and the first drop's cause is still unknown.

**Not done, on purpose.** The fuller boot after the hello (eight queue pulls within 2 ms, the Signal pre-key upload
540, 541, 543, 563, the 4/1 activity ping, 537): the pulls of 515, 517 and 518 are the Signal queues and 518 is deleted
by an acknowledgement, so the risk to the account's queues that the connect-time-pulls section names stands. `from: 0`,
the `deviceName`, the temp key in the first message request, and the handshake's `prgama` header and parameter order
are values the server accepts (every ack was `err 0`). If a drop returns, the boot is the first thing to try, after the
pulls that are safe (510, 511, 610, 611, 603).

## A restore as fast as Zalo's (v3.5, 2026-11-27)

**What was slow.** Text from the phone-backed sync took minutes where Zalo itself takes seconds: 79 sessions in 12 min
41 s, 46 in about 3 min, the first session stored about 1 min 40 s after the start, against about 7 s of control and 11 s
of downloads for 98 conversations when Zalo does it. The wire was the same (cmd 590 per 30 conversations, `limit`
2147483647, `batchSize` 2000, the phone's encrypted Zstd batches); how we ran it was not:

- the name lookups (the non-friend DM title refresh, then the tier-3 gid/decrypt and getUserInfo of the non-friend
  conversations) ran **before** the first message request: 24 to 49 s in the live logs, and every stored chunk waited
  for its senders to be looked up (0.5 and 1.5 s retries);
- sessions were consumed one at a time: wait for session k, download, decrypt, decode and store it, then session k+1,
  and a wave of 30 was released (each 591 after the previous ack, 3 s at worst) before the next wave was asked for;
- decrypt and protobuf decode ran on the main thread, beside the socket;
- there was no quick round for the most recent conversations.

**The decryption assets and their fallback** (`src/zalo/transfer-sync/assets.js`, 2026-12-21). A restore reads
Zalo's chat page each time to find the sync worker, cuts three webpack modules out of it (the wasm-bindgen glue and the
message and conversation protobufs) and downloads the libzproto wasm, caching the four files per build. Until this
date a page that did not answer, a failed download or a re-bundle that renamed the module ids failed the restore even
with an older complete set on disk. Now the cache is host-wide (`<config dir>/sync-assets/<build>/`, written to a
`.tmp-*` folder and renamed into place; the caller passes the dirs, since `src/zalo` cannot import `src/core`), an
account's older `sync/zproto-cache/` is a read-only fallback source, and any failure of the page, a download (30 s
timeout each, a wasm checked by its magic bytes) or the extraction falls back to the newest complete cached build, with
one `sync-v2 assets: using cached build <build> (…)` log line. Modules are taken by their old ids first, then by content
(the glue holds `__wbindgen`, `sessionRecord` and `plaintext`; the protobufs assign `Sync2.Message.SyncChunk` /
`Sync2.Conversation.SyncChunk`), and saved under the old ids so the loaders never depend on the name. The content
search counts braces outside strings, comments and regex literals and takes the smallest matching module, because a
plain brace count misreads some modules of the served worker and swallows the ones after them. Only with nothing cached
does the page's or extraction's error reach the caller, as before. Tests: `tests/unit/sync-v2-assets.test.js`.

**Our own loader and schema, the downloaded ones as fallback** (`src/zalo/transfer-sync/zproto-loader.js`,
`sync-schema.js`, `assets.js` `loadCodecs`, 2026-12-21). Of the four downloaded pieces only the protobuf modules ever
broke a restore (a newer code generator called a reader method the bundled runtime lacked); the protobuf schema itself
and the wasm module's interface (names and signatures of its imports and exports) stayed the same across every build
seen. So by default (`ZALO_SYNC_CODECS` unset or `own`) the wasm, still downloaded, is run by our own wasm-bindgen
loader written for the three calls a restore makes (key pair, metadata decrypt, message decrypt), and every chunk is
read by our own pure-JS protobuf decoder, which gives exactly the `toObject()` shape the store code reads (unknown
fields skipped, last value wins, repeated sub-messages in order). Before instantiating, the loader reads the binary's
type/import/function/export sections and compares them with `WebAssembly.Module.imports/exports` and with what it
knows: every import must be a `wbg` function it answers (by full name, or by name and signature when only the
wasm-bindgen hash changed and exactly one entry fits), every export it calls present with its signature, the allocator
found by signature. Then it makes one key pair as a trial. A mismatch or a failed trial loads the downloaded glue
instead, said in the run's one `sync codecs: …` line. The glue is loaded beside our loader anyway (its start is
asynchronous, a decrypt is not), so a call ours fails is retried on it, and when the glue succeeds it serves the rest
of the run; a chunk our decoder cannot read is retried on the downloaded protobuf modules, loaded on first need, the
same way. `ZALO_SYNC_CODECS=zalo` is the old path only. Decode and store workers make the same choice from the
inherited environment and do not log it. Tests: `tests/unit/sync-v2-own-codecs.test.js` (hand-encoded protobuf,
hand-assembled wasm modules; the comparison with the downloaded protobuf modules runs only when a copy sits in the
gitignored `agent/work/`).

**What a restore does now** (`src/core/sync-v2/index.js`, `src/zalo/transfer-sync/`):

- **The friend and group lists are read while the phone is asked for the conversation list**, and the message
  requests go out as soon as the list is in. The non-friend DM refresh, the names an earlier run deferred, the own
  name and the names of the tier-3 conversations run beside the restore, one lookup at a time (`createLookupLane`), and
  the restore waits for them only before it reports. A chunk is stored at once with what is known: a sender not known
  yet keeps its opaque id until the background lookup resolves it, then its rows take the user id and name
  (`fillOpaqueSender`), and a peer's rows stored without a name take it when it comes (`fillBlankSenderName`). Only a
  chunk holding a non-friend conversation whose thread id is still being resolved (gid/decrypt, ids only) waits, for
  the id alone. A 221 still defers the names for the rest of the run, never retried hot. A 1-1 conversation whose id did
  not resolve is stored as `oneone/<id>`; `fillDeferredNames` moves it to its user later (`rekeyOpaqueDm`), and the MCP
  server runs that by itself (`startDeferredNames`).
- **A pipeline of sessions.** Requests go out one after the other, each after the previous ack, at most `waveSize`
  (30) ahead of the sessions consumed; `concurrency` (4, as Zalo does; 1 to 5) sessions are waited for, downloaded,
  decoded and stored at once, in the order they were asked for. The range bookkeeping, the retry round, the stall and
  failure rules and the resume after a dropped socket are unchanged.
- **Decrypt, decompress and protobuf decode run in two worker threads** (`decode-worker.js`, `decode-pool.js`, the
  shared code in `decode.js`); storing stays on the main thread (one db writer). A worker that fails hands its batch
  back to the main thread, which decodes chunk by chunk with the event loop handed back between chunks, as before.
  **3.6.0 shipped without `dist/decode-worker.js`** (scripts/build.mjs built only the CLI and the key worker): on a
  large account every batch decoded on the main thread, the loop stalled up to 18 s, the 590/591 ack timers fired on
  resume before the socket's frames were read ("no answer within 10 s" for an ack already on the wire), one such
  request failed the whole run, and the name lookups beside it failed with a bare "fetch failed" (a POST on a
  connection the stalled loop could not service; undici does not resend a POST). 3.6.1: every file the bundle loads
  beside itself is a build entry (`tests/unit/packaging-dist.test.js` builds and checks), acks are timed in awake time
  (`awakeWait` in `channel.js`), an unanswered message request is asked again twice as a new session and the run ends
  partial only after that, stores yield every 50 ms, and lookups and board reads resend a request that got no answer.
- **A recent round first**: one session at priority 0 for the 10 most recent conversations, 100 messages each
  (`recentConversations`, `recentMessages`; 0 conversations turns it off), when the run asks for more than 10. Its
  messages come again in the full rounds, are stored once and counted once; it settles no range. Note: the server's
  sync settings for this client type once carried a recent-round conversation count of 0; the defaults here are the
  ones Zalo uses where it runs the round.
- **Every session is released at the end of the run, together**: one burst of 591s (no 590 waits on a release any
  more), then one more try, one at a time, for each release that was not acknowledged. The conversation session is no
  longer released as soon as the list is in. A session that delivered everything is released as finished however the
  run ended; one still waited for takes the run's reason (cancelled, failed). The release of a dead socket's sessions
  on a new socket is unchanged (reason 3, one at a time, before any request).
- The MCP server's `zalo_sync` stages take the stage lock by data class (`stageClass` in `src/core/daemon-channel.js`):
  the socket stages (messages, reactions, history, boards, the self-heal catch-up) one at a time as before, a media
  download and a cloud walk each in their own class, so a `messages` job runs while `media` or `cloud` runs.

**The risk to watch live.** The phone was once seen to stop serving at about 32 sessions open together (2026-10-25,
"What the first live full-history restore found"), and a burst of releases was once answered only in part
(2026-10-28). Zalo itself keeps every session open until the end of its run and releases them together, which is what
this does now; the retry of an unanswered release covers the second. A run of more than 32 sessions with the phone
going quiet at about the 32nd is the sign that the first one still holds; the fallback is to release each wave once it
is stored, as before.

**Measured in the tests** (`tests/unit/sync-v2-speed.test.js`, fake phone): eight sessions whose batch takes 300 ms to
decrypt are stored in about 3.0 s one at a time and about 1.1 s four at once (from the first message request to the
last session stored, on the test server); with a getUserInfo that takes 1.5 s, the messages are stored about 0.4 s into
the run and the first names come back after about 1.9 s, where before every store waited for them.

## A restore stores in its own thread (3.8.0, 2026-12-02)

**What happened.** On 3.7.3 a full restore of one account (89 batches) logged `event loop was blocked for 15.3s while
the messages stage was running`, then 4.5 s: the health check saw the daemon unresponsive, MCP calls timed out, the
socket dropped (1006) and reconnected, and bot wakes got no answer for about a minute. Decoding was already in two
worker threads and the writes in 50 ms slices; what was left on the main thread was the structured clone of every
decoded batch coming back from the decode workers, the row building and the slices themselves, and, measured on the
synthetic run, the WAL checkpoints: the connection whose commit passes 1000 WAL pages copies them into the database
file, and with the restore writing in many small transactions the live path's commits did that copying too. On a
slow (shared) disk each of these costs many times what it costs on the test server.

**What a restore does now** (`src/core/sync-v2/store-worker.js`, `store-client.js`, `store-core.js`):

- The main thread downloads each batch (the account's identity and proxy live there; the bytes move to the worker
  without a copy), asks, acknowledges, releases and plans: for a decoded batch the worker sends back only its
  partitions and senders, and the main thread answers with the thread of each partition and the identity of each
  sender as known at that moment (`storeBatch` in `index.js`). Everything else (decrypt, decompress, decode through the
  worker's own decode pool, classify, write) happens in the store worker, on its own connection (`attachWriterDb`,
  opened with the main connection's key: the key layer may hold it only in that thread's memory).
- Writes are serialized in the worker in arrival order (a sender's fill-in never runs before the store that wrote its
  rows); decoding runs beside them. A transaction runs at most 25 ms, with 2 ms between two.
- **The main thread goes first.** A live write that meets the worker's transaction waits in SQLite's busy handler,
  which sleeps in growing steps (1, 2, 5, 10 ... 100 ms). With a 2 ms gap the worker kept winning: the first
  measurement had the main loop held 1.4 s. The main thread now writes `Date.now()` into a SharedArrayBuffer every
  5 ms, and the worker starts no transaction while that heartbeat is older than 25 ms (up to 1 s): a busy main thread
  takes the database at its next try. The result's `store.heldOffForMain` counts it.
- While the worker runs, the main connection's `wal_autocheckpoint` is 0 (restored at the end): the worker's connection
  checkpoints what it writes. This alone took the worst main-thread wait from about 400 ms to under 100 ms.
- A worker that dies rejects everything in hand with `the sync's store worker stopped (…)`: the stage fails, the
  sessions are released, the daemon goes on. There is no fallback to storing on the main thread: that is the stall.
- `storeWorker: false` (tests whose stand-in codecs are functions) stores on the main thread through the same
  `store-core.js`; `storeWorker: {codecs: URL, data}` gives the worker a codecs module (tests only).
- The watchdog: `monitorEventLoopDelay` for the whole restore; `eventLoop: {maxMs, p99Ms}` on the result, on each
  progress event and on the MCP job, and a stage-log line at the end (a warning from 200 ms).
- Live events are never paused or buffered while a restore runs: they are written on the main connection at once,
  between the worker's transactions. The restore's upsert keeps a tombstone and never lowers a status, as before.

**Measured** (`tests/unit/sync-v2-stall.test.js`, 89 conversations of 2000 messages, `SYNC_STALL_CONVS=89
SYNC_STALL_COMPARE=1`): storing on the main thread, the loop's longest wait 515 ms (p99 397 ms), an MCP-like call
(cache read, live message stored and read back) at worst 471 ms; in the store worker 83 ms (p99 65 ms) and 67 ms. The
residue is mostly the fake phone serving its batches in the same process. The gate runs 45 conversations against a
main-thread twin of 15 (below).

**Other background work, same rule** (an audit of the daemon's main-thread loops, 2026-12-02): the daemon's quota and
retention pass now runs in steps (`runStoragePassSliced`: 500 rows per step, file removal in 50 ms slices, a PASSIVE
checkpoint); the self-heal's offline backlog is stored with the loop handed back every 50 ms; a zCloud queue page,
a receipt burst, a read-state or pin frame, the placed reactions and a batch of contact-name titles each go in one
commit.

The second round (same day) closed what was left:

- **Search index** (`src/core/search-index.js`, `search-index-worker.js`): a daemon builds the fold and the trigram
  index in a worker on its own connection, `ensureSearchIndex` in steps of about 20 ms (500 rows folded, 1000 indexed
  per transaction), the main thread first (`src/core/worker-heartbeat.js`, shared with the store worker). The daemon's
  searches have a budget of 0; `zalo_search_messages` awaits the build up to 20 s, then answers
  `SEARCH_INDEX_BUILDING`. A builder that fails puts the searches back on the 2 s inline budget. One step the worker
  cannot cut: the two `CREATE INDEX` statements (the fold's partial index and `idx_messages_ts`) run once per database
  and hold the write lock for their length, so a live write may wait for them once.
- **Delete conversation** (`clearConversationUpTo` in `live-store.js`): over 1,000 cached messages, the marker first
  (`markThreadCleared`), then `deleteThreadChunkUpTo` 500 at a time with a yield between; `settleConversationClears()`
  waits for them. While the steps run a read may still see some of the deleted messages, for a second or two.
- **Media**: `openDeadLinksCached` (by file, checked by size and time), the conversation index cached the same way and
  written only on a change, `getThreadNamesOf([threadId])` for a one-conversation run.
- **Reactions**: `drainReactionBacklog` takes `inOnePage` (the protocol layer stays free of the database); the app
  gives a transaction.
- **Fills**: `fillOpaqueSender` / `fillBlankSenderName` take `{limit}` (a `rowid IN (… LIMIT n)` update), and
  `fillInSlices` (`slices.js`) runs them per item until an item updates fewer than the limit, in transactions of at
  most 50 ms with the loop handed back between.
- Each has a counted assertion in `tests/unit/nonblocking-stages.test.js`.
- **Download queue** (2026-12-26): `idx_messages_queue`, a partial index in the queue's order, is built by the same
  worker after the search index (which does not wait for it), once per database; `getAttachmentMessages` names it with
  `INDEXED BY` (SQLite prefers another index otherwise) only when it exists, for the queue across every conversation.
  300,000 made-up rows in memory, median of 9, a page of 500, old / index: 75,000 missing 48 / 0.9 ms, a later page 50 /
  0.6 ms, a recent period 45 / 0.6 ms; 75 missing 44 / 0.1 ms, 41 / 0.1 ms, 49 / 0.01 ms; 75 missing beside 75,000 gone
  40 / 3 ms, 40 / 1.9 ms, 44 / 0.2 ms. Built in 40-70 ms there; one statement, so a live write waits for it once. The
  worker reads the messages through first, in steps without the lock (`readMessagesAhead`), so the statement does not
  wait for a slow disk. A live message whose write still found the database busy is stored again (`againWhenBusy`).

**The timing tests on a loaded host** (2026-12-02, replaced 2026-12-26). An idle event loop on a busy host is held now
and then for 400-1200 ms (once 2 s), so a fixed 500 ms budget failed on unchanged code. The next form, the stage's
longest stretch against the old way's on a twin in the same run, failed too: on 2026-12-26 a CI runner held the loop
268 ms during the one-commit reaction page while the 2,000-commit twin took 476 ms, over the limit of half. Two
durations on a shared host prove nothing about each other, however large the data. The stages in
`nonblocking-stages`, `self-heal` and `storage-quota` now count, and no clock decides:
- `watchTurns` / `assertInSteps` (`tests/helpers/loop-watch.js`): the work's progress (rows left, rows written) read at
  every turn of the loop by a chain of `setImmediate`. Steps with the loop handed back between them are always seen
  apart; work in one stretch is one step of everything. The bound is the stage's own chunk (`CLEAR_CHUNK`,
  `FILL_CHUNK`, `PURGE_CHUNK`). A stage cut by time takes `sliceMs: 0` in the test, so a slice is one chunk or row.
- `countCommits` (`tests/helpers/commit-count.js`): the commits of a run, from the commit frames of SQLite's own WAL.
- The WAL's file size: it never shrinks, so it says whether the log ever reached the 1000 pages SQLite checkpoints.
- `total_changes()` of the main connection for the index worker, and the reads of the file for the dead-link list.
`sync-v2-stall` compares the p99s (the worker's loop p99 about 65 ms against the main thread's 650-1250 ms); its longest
single stall is about the same either way (400-2350 ms with the worker, up to 3.3 s for the twin), mostly the fake phone
serving on the same loop, so it has its own 5 s ceiling.
The usage walks run on tmpfs, where a synchronous walk of 20,000 files takes 70-230 ms: they keep "no stretch over a
third of the run" on that larger tree, and check the synchronous walk is one stretch.

**On a CI runner** (2026-12-08). GitHub's shared runners hold a loop for 200-300 ms now and then with no code change,
the size of the signal some checks compared: `sync-v2-loop-yield`'s "no stretch over a third of a run" under a second,
and `sync-v2-stall`'s MCP-like call p99 (231 ms with the worker against 147 without; on the test host their median is
14-35 ms either way and a store on the main thread shows only in the tail). Both now check by order or count where they
can: `watchProgress`/`assertHandedBack` in `loop-watch.js` read the connection's `total_changes()` on a 1 ms timer and
fail when one step between two readings is more than half the rows (one stretch is all of them, on any host; measured
largest steps 2-10%), and the stall test counts the rows the main thread's connection wrote (`connectionChanges`:
1,000-1,400 with the worker, every message for the twin). Ceilings that must stay wall-clock are multiplied by
`TIME_SCALE` (2 with `CI` set, or `TEST_TIME_SCALE`).

**A WAL checkpoint holds the loop too.** The commit that takes the WAL past 1000 pages checkpoints it on its own
thread: in a stepped delete of 40,000 rows (500 per step, `secure_delete` on) every ~16th step took 200-380 ms on the
loaded host while the others took 8-10 ms; with `wal_autocheckpoint = 0` the longest step was 13 ms
(a scratch profile). Stepped work checkpoints PASSIVE between its steps (`stepPause`), so the log never gets there.

**A drop test raced the close** (`sync-v2-zalo-lifecycle`, same day). The fake phone dropped the socket while it served
a download and answered at once; on the loaded host the client most likely sent its next request into the dead socket before it saw
the close, then (rightly) released that session on the new socket, and the test, which checks the released sessions
against what the server received, failed. The fake phone's `downloadStatus` may now return a promise, and the drop tests
answer the download only after the client's `closed` event.

Still synchronous, for later: `forgetConversation` (the explicit local wipe of `conv` and `zalo_conversation`) deletes a
thread in one transaction; `msg search` in a CLI builds the index inline with its progress shown.

## The Companion checks (v3.0, 2026-10-28)

The Companion account (the second account of the owner) was logged in with a live listener in the default config
dir, so nothing here opened a second socket on it: every call was a plain HTTP one through `--account` with
`--data-dir` pointed at a scratch folder, so nothing was written to the live listener's account folder. The output of
`friend recommendations` lists names and ids; count with `--json`, do not paste it anywhere.

- **The todos feature is off for the Companion too**: `todo-list` answers `-69` ("Stop retry"), as on the test
  account. That led to the check that removed the todo calls the same day; see "Personal todos removed".
- **`recommend-remove` works.** One suggestion removed from a list of 199: the list then held 198, without it, and
  nothing new. Its `src` and `type` are the list item's `dataInfo.recommSrc` and `dataInfo.recommType` (1 and 1 for
  every suggestion seen); the body is `{uid, src, type}`.
- **`recommend-seen` works.** On a real incoming request the item's `isSeenFriendReq` went from false to true. The id
  it takes is the one the answering account sees for the requester, the request item's `dataInfo.userId`.
- **A request is told from a suggestion by `dataInfo.recommType`**: 2 for a request (`recommSrc` 4, `recommInfo` with
  the sender's `source` and `message`), 1 for a suggestion (`recommSrc` 1). `recommItemType` is 1 for both.
- **A non-friend has a different id for each account that sees them.** The Companion's own id, given to `friend add`
  from the owner's account, answered 114 ("invalid parameter"), and the friend list of the owner's account did not
  contain that id although the two were friends (the list holds the ids that account sees). `friend find <phone>`
  returns the id the requester must use; once the two are friends, `friend add` says "Already friends".
- **Unfriending and re-adding lost nothing**: the owner's account removed the Companion, sent a request, the Companion
  accepted it, and afterwards the alias and the label that held the chat were exactly as before.

## Personal todos removed (v3.0, 2026-10-28)

The three todo reads (`todo-get`, `todo-list`, `todo-verify`) and the six todo writes (`todo-create`, `todo-update`,
`todo-status`, `todo-ding`, `todo-ding-ack`, `todo-delete`) are gone, with the todo status enum, their tests and their
lines in the docs. There are 49 reads and 28 writes now, and 26 of the 28 writes have been seen working.

**Why.** The owner reported that Zalo's To-Do mini app (`task.chat.zalo.me`) still opens but picking people no longer
works, and that the page does not load in a plain browser (which proves nothing alone: it is a mini app that loads
Zalo's app SDK). The checks that did settle it, all read-only:

- `task.chat.zalo.me` serves a small static shell (the HTML is dated 2021-12-02; its script, chunk, style and manifest
  all answer 200). The chunk calls the same paths this client did (`/api/board/personal/todo/create`, `update`,
  `status`, `ding`, `dingack`, `comment/add`, and `/api/board/personal/list`, `get`, `delete`, `friendProfiles`, the
  list of people to pick from) on `task-api.chat.zalo.me`. The other host it names, `task.api.zalo.me`, does not resolve.
- **`task-api.chat.zalo.me` answers `{"error_code":-69,"error_message":"Stop retry."}` with HTTP 200 to every request**:
  the real paths, a made-up path under `/api/board/personal/`, `/api/login/getLoginInfo`, `/nonexistent`, with no login
  at all. That is not an account setting but a service that answers the same stop to everything. The boards host
  answered only the todo paths that way, while notes, reminders and pins on it worked.
- Zalo's default settings carry `task_setting.enable_feature: 0` (the todo menu item shows only when it is on), and
  no string or code ties the feature to zBusiness; the shutdown, not a package, is what the evidence supports.

**What stays.** Everything for reminders and notes: `topic-create`, `topic-update`, `topic-response` (RSVP) and
`topic-remove`, the pins, and the `topic` and `rsvp` enums (a reminder is a `text` topic with a start time, type 4).
They are on the group-board host and share nothing with the todo calls; the writes test lists them as verified and
runs each. Also unchanged: the `chat.todo` message type and msgType 24 in the sync decoder, which describe todo events
already in chat history, not calls to the service.

**If Zalo brings it back**, the removed entries are in the history of `src/zalo/reads.js` and `src/zalo/writes.js`
(the commit that removed them), with their request shapes.

## What a sync covers, with and without zCloud (v3.0, 2026-10-28)

The owner's main account has a zCloud subscription; the Companion account has none. What `sync` covers for each, from
the code and from read-only calls on both:

| Stage | Account with zCloud | Account without zCloud | Where the data comes from |
|---|---|---|---|
| messages | all history the phone holds | the same | the phone (transfer-sync-v2, one tap); zCloud plays no part |
| reactions, pinned and unread, boards | same | same | the socket (610/611) and REST |
| cloud index | walks the queue; records where each backup lives | free plan with nothing in the cloud: no page asked for, stage reported as skipped | zCloud REST (`zcld.chat.zalo.me`) |
| media downloads | from the CDN references the messages carry | the same | the CDN, until Zalo's copy expires |
| media that expired from the CDN | listed in the cloud index; downloadable with `sync-media --from-zcloud` (the blob is end-to-end encrypted under the account's cloud key, which the login or `cloud key setup` fetches from the phone and seals; D8 was reversed on 2026-11-15) | gone: nothing else holds it | none for this client |

Live reads of the two accounts (aggregate numbers only): the usage answer is `{plan, quota, usage, service_usage}` for
both. Main: plan 0 (`zcloud`), quota 107374182400 B (100 GiB), 39,192,432,681 B used, `service_usage` keys `my_cloud`,
`cloud_media`, `message_backup`; settings `opt_in` 7, per-file limits 2147483640, `enable_offload` 1, `key_export`
`{drive, icloud}`. Companion: plan -1 (`free`), quota 0, usage 0, `service_usage` keys `my_cloud` and `message_backup`
(both 0); `opt_in` 4, per-file limits 100, `enable_offload` 0, `key_export` empty. The helpers for these reads
(`getCloudUsage`, `getCloudSettings`, `summarizeCloudQuota`) existed and had no caller; the cloud stage now reads the
plan first (`readCloudPlan`, `describeCloudPlan` in `src/commands/sync.js`).

Not tested live: a message restore on the Companion account (its listener holds the socket and the restore needs a tap
on the phone that holds that account). The restore code does not read the plan, so nothing in it differs by account.



### Sync parity audit, 2026-10-28 (decision D31)

The audit checked this code against the expected behavior (private notes in `agent/docs/`). What it found, and what
was done (items are the audit's ZP numbers):

- **The message sync is the same for both account types.** It does not depend on zCloud, the plan or `opt_in`; a
  manual sync makes batch downloads and `gid/decrypt` calls, no zcld and no media request. `settings.features.sync_2_web` is identical on the paid and the free account (read live): `enable`
  true, 300 s awaiting-mobile and paused timeouts, 30 s batch timeout. A `restore()` now stops before asking the phone
  anything when that flag is false (ZP-04); our own waits stay longer (a person has to tap).
- **Downloads go in the account's identity (ZP-01).** The batch downloads and the media downloads used the global `fetch`:
  no session User-Agent, no `Referer`, and, for a proxied account, a direct connection while everything else used the
  proxy. They now use the account's own fetch (`src/zalo/download-fetch.js`): its proxy, its User-Agent, the expected
  `Referer`, the browser's `sec-fetch-*` and client hints, and no cookie.
- **The cloud lookup joins on Zalo's key (ZP-02).** The queue's `glbMsgId` is the literal `"0"` for 74.6 percent of the
  entries seen, so looking an item up by message id found a quarter of them. The join key is
  `cliMsgId_conversation_sender`, which is stored as `zKey`: `lookupCloudBackup(msgId, zKey)` tries it first
  (`messageZKey`), and the `cloudBacked` count of the media summary follows.
- **The plan is read in Zalo's order (ZP-05).** Settings, then `usage-mycloud` (which carries the plan), then
  `v2/usage` only when the plan is not free (-1). A free account never asks for `v2/usage` from `sync`. Live: the free
  account's `usage-mycloud` quota is 524288000 B (500 MB), and the server's default cloud quota is 1 GiB.
- **`tracking_source` is 2 (ZP-06)**, the value Zalo expects; **the walk reads up to 500 pages
  (ZP-07)**, so the first sync of a 103-page queue is not cut at 50.
- **Wording (ZP-12, ZP-14)**: status 8 now says "busy (syncing or backing up)"; the media summary no longer names a PIN.
- **Not done, and why.** ZP-03 (the media stage is eager rather than lazy: a decision for the owner), ZP-09 (the CLI's
  cloud stage takes no lock beside a daemon's cmd-621 walk: both write the same index rows, a low risk), ZP-11 (forced
  verify flags stay ignored: they ask for a key change or an audit, never observed), ZP-13 (reporting downloaded
  media to the `sync_action` host: never observed), ZP-15, ZP-16.
- **My Cloud blobs (ZP-10): tried live, not retrievable.** The 11 key-less items of the paid account sum to exactly the
  `usage-mycloud` bytes. `downloadurls` gives a URL for each, and the GET with the viewer key answers 404 `NOT_FOUND`
  (without the key, 401). Until the real path is known, they stay unfetched.
- **Built 2026-11-06, all unverified (owner's "later" items, built inside 3.0.0).**
  - *Opening a cloud item* (`src/zalo/zcloud-e2ee.js`, `fetchCloudBlob`, `cloud get`): the request is
    `<downloadUrl>?zcloudurl=true` (with a trailing `&` when the item has a key: the address is cut at
    `pcloudsession=`, which carries the wrapped key for local decryption and is never sent), header
    `cloud-viewer-key` only. The 404 above came from the bare URL. A My Cloud item is opened by its chat message first.
    Live check: `cloud get` on one key-less My Cloud item of the paid account.
  - *The key*: RSA-OAEP SHA-256 (2048, PKCS#8) unwraps `encryptKey` into key(32) | IV(12) | tag(16); data is AES-256-GCM
    (the metadata, and `algoversion` 1 blobs); `algoversion` 2 is AES-256-CTR in 4096-byte blocks, each from the same IV
    (built 2026-11-15). The RSA key comes only from the phone (`personalcloud_key/req_cloud_key`, then a Signal-wrapped
    `personal_cloud` control opened with a registered device identity). No PIN path exists. Since 2026-11-15 the key is
    fetched by the login or `cloud key setup` and sealed; `--key-stdin`/`--key-prompt` still override it.
  - *Cloud delete* (`cloud apply`): Zalo's "Delete data" dialog deletes per conversation, per item,
    the delete-for-me sync (`msgId` = `glbMsgId` or `<cliMsgId>_001`, the sender `"0"` when it is the account). Live
    check: one disposable item with the owner watching.
  - *`friend online`*: asks `friend/onlines` `{imei}` and moves to the next host after an HTTP 4xx/5xx
    (`swapHosts`). Live check: still open.
  - *Local GIFs* go in 512000-byte chunks, six in flight; *local videos* as
    a file upload, a thumbnail upload and a forward-video send. Live check: one GIF over 512 KB and one local video.
  - *`catalog product`* (`product/view` `{product_id}`) and `blocksharing-update` need a zBusiness account (Max for the
    latter). *`create_reminder11` / `update_reminder11`* are stored from field names not yet seen live; live check: create and
    edit one DM reminder on the phone while `listen --events reminder` runs.
- **The phone's "back up text messages to zCloud" has no client surface.** `opt_in` bit 4 and `service_usage.message_backup`
  are used by no known client flow, the old `msgbackup` control is unsupported, and no zCloud path
  lists or restores a message backup. Messages are restored only from the phone (transfer-sync-v2). Restoring it
  would need an endpoint nobody has seen, the phone app's own traffic, and probably the account's key (D8). On the
  paid account `account status` shows the backup's size (42.6 MB at the time).
- **Read-only rechecks (2026-10-28):** `friend-active-pcweb` 404, the media-store lists (`mediastore/list`,
  `media/oneone/list`) error 114 for every body tried, `group/getlg/e2ee` "Stop retry", `friend online` 404 (unknown:
  its answer was never seen), `friend close` retired by Zalo.
- **The media-store lists again (2026-12-26).** They are back as `group-media` and `mydocs-media` with another body: the
  kind is the word `media`, `file` or `link` (the refused tries sent numbers), the list of My Documents has its own
  host, and a 1-1 conversation has no such list. No live account has answered them yet, so they are `verified: false`;
  Zalo switches the group gallery on by server setting. Owed: one run of each on the test account.
- **A conversation's gallery (2026-12-28, `src/core/gallery.js`).** On a live account `group-media` answered and
  `mydocs-media` with kind `file` was HTTP 404. Path, method and parameters are Zalo's; what differed is that Zalo asks
  the next host of the service map after any HTTP 4xx/5xx, so these reads have `swapHosts` now. Whether a second host
  answers is not proven yet; when none does, the conversation's older messages are read instead. Zalo lists GIFs in no
  gallery; ours keeps them with the photos. The index is a table of its own (`message_gallery`, a row per message and
  kind), kept by triggers and filled by the search index's worker, 500 messages a step, never when a database opens;
  until then a page walks at most 4,000 messages. Not a `CREATE INDEX`: that is one statement with the write lock held
  (2.5 s for 420,000 messages on an SSD), and a live write waits for it on the daemon's thread, 5 s at most.

## Controls with no handler: handled, or known to need nothing (v3.0, 2026-11-10)

Every `601` control and push the account's `unknown-acts.json` had recorded got one of two treatments, decided by what
each one means:

- **A handler**, where the control changes state this engine caches or exposes. `mute`, `label_convers`, `archived_chat`,
  `quick_message`, `conv_settings/update_ttl` become `listen` events (`--events conversation`, `quick-message`): this
  engine keeps no store for them (the commands read live), so an event is all there is to
  do, as for `prod_catalog`. cmd 620 is one cloud-queue entry: it is applied to `cloud_items` at
  once (src/core/cloud-verify.js), with the rule that a removal that overtook its add cancels it for an hour, and
  `reset_cloud` answered by the forced walk rather than by emptying the index from one entry.
- **Known, nothing to do**, with the reason in the map (`ignored` in src/zalo/queues/control-queue.js,
  `IGNORED_ACTIONS` and `IGNORED_COMMANDS` in src/core/unknown-acts.js): `media_send2me` (the My Cloud media panel; the
  zCloud index follows cmd 620/621, not this), `contact_tab`,
  `transfer_msg/transfer_after_login` (read by `login`'s auto sync; a daemon never starts a phone-backed restore, and
  its `temp_key` is never logged or stored), 602 `recent_search`, cmd 530 (the download marks of
  shared files).

The map is matched by `act_type/act` first, then `act_type`, then `act`, so a pair entry (`conv_settings/update_ttl`)
leaves its siblings reported as unhandled until someone decides them.

## Engine pools: leased mode and the SQLite journal on NFS (v3.4, 2026-11-22)

A hosting fleet runs several engines that see the same account folders (an NFS mount of a replicated volume), so any
of them can take an account when another dies. Two things had to change for that.

**The journal.** A rehearsal of the shared storage found that two test writers using SQLite in WAL mode with its
shared-memory file both died with SIGBUS at the first planned switch of the NFS server: WAL maps `<db>-shm` into memory,
and a mapped page of a network file whose server went away is a bus error, not an I/O error the code can catch. Three
options were weighed:

- `locking_mode=EXCLUSIVE` with WAL: the index lives in the process's own memory (no `-shm`), and the measured speed
  is WAL's. But the connection then holds the database for its whole life, and this app opens an account's database
  from several processes at once: the daemon writes, while `msg history` displays, `db backup|export` (`VACUUM INTO`),
  the fleet's jobs and `storage-quota`'s copy read. Each of those would fail with SQLITE_BUSY beside a running daemon.
- `journal_mode=DELETE`: no mapping, multi-process access through ordinary file locks (NFSv4 locks work across
  clients); but every commit creates and unlinks the journal, two metadata round trips on NFS.
- `journal_mode=TRUNCATE` (chosen): as DELETE, but the journal is truncated in place, not unlinked.

**What a rollback journal costs: a reader blocks every commit** (4.10.1). In WAL a `VACUUM INTO` beside a daemon is
free; in TRUNCATE its SHARED lock kept the daemon from committing for the minutes a large file took, a coverage stamp
threw `SQLITE_BUSY` after 5 s in a timer, and the process ended. Three things follow, and each new writer or reader has
to keep them:

- A daemon's write may fail with BUSY at any time. What can be made again later is skipped (a stamp); what the socket says
  once goes through `storeWhenFree` / `whenFree` (`src/core/busy-writes.js`) or `againWhenBusy`; async work awaits
  `untilFree()` before it stores. A handler given to `whenFree` runs in an exclusive transaction, so it must be
  synchronous, and it cannot meet BUSY half way. No coverage is stamped while something waits.
- What waits is in order: a listener's handler asks with `inOrder` (or through `whenFree`), or it would overtake what came
  before it. `untilFree()` is true only when nothing waits any more. What must be on disk before a request leaves (a send's
  `clientId`) is never put in that line: the send is refused.
- Waiting inside SQLite stops the event loop, so with a rollback journal `src/core/busy-wait.js` lets a daemon wait 2 s once
  and then makes writes fail at once until one goes in (a 50 ms try every 250 ms). In WAL a write keeps its 5 s.
- On POSIX, closing **any** descriptor of a file drops every lock the process has on it. So a database this process has
  open is never read, copied or hashed beside SQLite: `hasOpenConnection()` (`src/core/sqlite.js`) says whether it has.
  `initDb()` of the open file returns the open connection.
- A write the storage refuses (a full disk) is not "busy" but waits the same way: `mayPass()`. A handler that catches the
  error itself is found out by `storageFaults()`; it cannot run twice, so its window is noted as lost and becomes a gap.
- The net under uncaught BUSY errors goes up when the start is over: a daemon that is busy at its start must end.
- A reader takes its lock in steps (`src/core/db-copy.js` for the copy, `verifyRows`): between two statements a waiting
  writer goes first, since SQLite lets no new reader in once a writer waits. The online backup API is no way out: the
  driver opens its target unkeyed, and SQLite3MC refuses a copy between differently encrypted files.

`auto` picks TRUNCATE only where the folder is on a network filesystem (statfs magic: NFS, SMB/CIFS, 9p, FUSE, Ceph,
AFS, GFS2, OCFS2, Lustre) and keeps WAL on a local disk, where WAL is far faster (on a Windows laptop's SSD with
SQLCipher: about 7,700 single-row commits/s in WAL against 65 in TRUNCATE, which fsyncs twice per commit;
`scripts/sqlite-journal-bench.mjs` measures any folder). The engine's write rate (messages as they arrive, a sync's
batches in one transaction each) is far below either figure. `mmap_size` is set to 0 on every connection.

WAL is a property of the file; a rollback journal is not (every connection says it), which is why
`applyJournalMode` runs on every writable open. Leaving WAL needs the database to itself: while another connection
holds it, `journal_mode=TRUNCATE` answers `wal` (or SQLITE_BUSY), the open stays in WAL, and a later open switches.
An older engine opening the file puts it back in WAL by itself, so a roll back needs nothing.

**Leased mode** (`src/core/fleet-lease.js`). A Zalo login permits one client, and two writers on one account folder
would corrupt it. The control plane hands out per-account leases with a monotonic token; the engine never talks to it:
a lease client on the machine writes `ZALO_FLEET_LEASE_FILE` with each lease's `deadline` in this host's clock,
computed from the moment it *sent* the renewal (so the deadline is never later than the lease's end at the control
plane, whatever the clock offset between machines; only the clock rate matters). Defense in depth, in order:

1. `fleet serve` stops an account 5 s (`START_LEAD_MS`) before its deadline and starts only accounts whose lease is
   valid past that lead.
2. Each daemon checks the file every second and exits 5 on its own when its entry is gone, its token changed or its
   deadline passed, even if the controller is dead or the file unreadable (the last deadline stands). Exit 5 is in
   the unit's `RestartPreventExitStatus`, so systemd does not start it again behind the lease's back.
3. `assertLeaseCurrent()` is a clock check, run before every MCP tool call, daemon-channel request, stored message and
   outbox write: the instants between the deadline and the exit do nothing. It reads no file while the deadline it
   kept from the last check is ahead; once that one has passed it runs the full check (file and fence) before it
   trips. A daemon whose event loop was held longer than a renewal period (3.7.0: a full sync on a 1,305-conversation
   account held it 8 s, then about 30 s, writing one title per thread in its own transaction on the NFS-backed
   database) used to trip on its own stale copy of the deadline, while the lease client, another process, had renewed
   the file all along: the first stored message after the stall stopped the daemon mid-sync (exit 5), and the next
   run started over. The same token with a later deadline in the file means the lease is still this engine's; an
   entry gone, a changed token, a higher fence, the file's own deadline passed or an unreadable file still trip it.
   The restore's bulk writes now go in bounded transactions with the loop handed back between them
   (`src/core/sync-v2/slices.js`), and a stall line says how full the V8 heap was (garbage collection near the heap
   limit stalls the loop too, and slicing cannot help that).
4. The fence file (`lease-fence.json` in the shared account folder): a daemon raises it to its token at start and
   never starts below it; a running one that sees a higher token stops. NFS attribute caching can delay this by a few
   seconds, which is why it is the last line, not the first.
5. The lease check runs *before* `daemon.lock` is taken: a lock written by a daemon on another machine looks stale
   from here (another boot id, another pid namespace), and taking it over without the lease would be the double
   writer this mode exists to prevent.

Every saved-login path (`loginWithCredentials`, `probeSavedLogin`, the daemon's pinned login) refuses
`LEASE_NOT_HELD` in leased mode; a login of an account not named beforehand is refused there too. A QR add of a new
account is allowed (the control plane placed it on that engine) but not started by the QR flow: the controller starts
it when the lease arrives. `scripts/lease-stub.mjs` drives the real reconcile and the real daemon start with stand-in
daemons that never log in, for rehearsals on throwaway machines.

## Bank list (VietQR) and its committed copy

A bank QR task (`msg send-qr-transfer`, `zalo_send_message`'s `qrTransfer`) resolves its bank through
`src/core/bank-directory.js`: VietQR's live list (`https://api.vietqr.io/v2/banks`, 3 s timeout), kept 24 h in memory
and in `<config dir>/vietqr-banks.json`, so the request happens at most once a day per machine and never on a fresh
copy. The answer is checked before use (`parseVietQrBanks`: code `00`, 20-1000 banks, six-digit BINs, none twice,
names present). A failed fetch is retried after 15 minutes; meanwhile the last list fetched applies, else the committed
copy `src/utils/vietqr-banks.js`. The alias table in `src/utils/bank-helpers.js` stays: it carries Zalo's own BIN
appendix, including banks VietQR does not list. In the offline test sandbox (`ZALO_SANDBOX_ACTIVE=1`) the list is never
fetched unless a test hands in its own `fetchImpl`.

**Keeping the committed copy current**: the release work refreshes it before each version bump
(`node scripts/update-vietqr-banks.mjs`, then `npm run format`, review the diff, the gate), and anyone who finds a bank
missing refreshes it at once. The script checks the answer the same way and writes today's date into
`VIETQR_BANKS_AS_OF`.

The QR image: qr.sepay.vn draws the banks in `BIN_TO_SEPAY` (with logo and frame); any other bank, or a SePay answer
that is not an image, gets the VietQR payload built locally (`src/utils/vietqr.js`, EMVCo/NAPAS 247, CRC-16/CCITT-FALSE)
and drawn by `qrPng`.

## Agent Skills: `skills/` for AI clients, the command reference inside `zalo-cli` (2026-12-22)

Until 3.17 the one "skill" was `skill/SKILL.md`: 60 KB written for the CLI, plus about 550 KB of references, never in
the npm package and never served over MCP. Copied into `~/.claude/skills` it loaded the whole CLI guide for an agent
that only had the MCP tools, and Antigravity's shared 20k-token budget for skills and tools cannot hold it at all.

- **`skills/<name>/SKILL.md`** are the Agent Skills (Agent Skills / SEP-2640 format): one small skill per task, written
  for the `zalo_*` MCP tools, frontmatter `name` = the folder name, a `description` that says when to use it, short
  `references/*.md` only where a list is long. They ship in npm (`files`), `zalo-mcp init --skills` installs them into
  `.claude/skills` (Claude Code) and `.agents/skills` (Codex, Antigravity), and a later engine serves them over MCP
  with the skills extension. `zalo-cli` is the skill for shell use. No skill is published to ClawHub
  (owner, 2026-12-28: support removed).
- **`zalo-cli` is never served over MCP** (owner, 2026-12-22: keep the task skills, but the CLI skill over MCP would
  repeat the `zalo_*` tools as shell commands). Its frontmatter metadata says `"mcp": "false"`;
  `src/mcp/server-extensions.js` (`servedOverMcp`, `mcpSkillFiles`) leaves such a skill out of `skills/list` and
  refuses its files, and `zalo-mcp init --skills` installs it only when asked (`--cli`). One marker in the skill, read
  by both, rather than a name list in two repos.
- **`tests/unit/skills.test.js`** holds them to it: frontmatter the clients parse, name = folder, sizes (SKILL.md at most
  10 KB, one reference 64 KB, an MCP skill's folder 32 KB and all MCP skills 96 KB, the descriptions together 6,000
  characters, since every client reads every description up front), every reference linked from SKILL.md (one level
  deep, as the Agent Skills layout wants), links that stay inside the skill, only tool names `src/mcp/mcp-tools.js`
  registers (and the daemon's `zalo_*` metric names), every tool taught by some MCP skill, and no ids, phones, emails,
  tokens or internal hosts.
- **The old `skill/` folder is gone** (2026-12-22; owner: "Is skill\README.md standard for CLI use?"). A README.md in a
  folder named `skill` is no Agent Skill. The 308 KB `command-reference.md` became
  `skills/zalo-cli/references/`, one self-contained file per command group plus the index `commands.md` (the source of
  truth; `tests/cli/surface.test.js` checks every command has a row in its group's file, `docs-contract.test.js` reads
  the counts from the whole folder); `login-flow.md`, `listen-mode-guide.md` and `oa-command-reference.md` moved
  beside them. What is for people went to `docs/`: the CLI guide (`skill/README.md`) is `docs/cli-guide.md`, the
  Vietnamese MCP guide is under `docs/` (owner: "Why is there VN MCP docs inside cli skills?"), and the maintainers'
  eval scenarios are `tests/evals/eval-scenarios.md`. Skills hold only AI instructions.
- **Tool descriptions keep the contract, skills keep the guidance.** A description says what the tool does and what it
  returns; how to use it well (workflows, when to ask the owner, which tool when) belongs in a skill, so it costs context
  only when the task needs it.

## MCP server on SDK 2.x: eras, the tool layer, per-call capabilities (2026-12-22)

- **Library.** `@modelcontextprotocol/server` 2.x (+ `@modelcontextprotocol/node` for Express) replaced
  `@modelcontextprotocol/sdk` 1.x, whose newest protocol was 2025-11-25. Stdio is served by `serveStdio(factory)`
  (src/mcp/mcp-server.js) and HTTP by one `createMcpHandler(factory)` wrapped with `toNodeHandler`
  (src/mcp/mcp-http-transport.js). Both serve 2026-07-28 (`server/discover`, a `_meta` envelope on every request) and
  the 2025 family (`initialize`) from the same factory; HTTP is stateless either way. The HTTP caller (credential,
  loopback) reaches the factory as `authInfo.extra.zaloCall`, which the SDK passes through untouched.
- **One tool layer** (src/mcp/tool-layer.js) replaced five stacked `server.registerTool` monkey-patches. The order is
  written once in `registerTools`: structured results, tool metadata, Zalo Bot conversations, fleet lease, daemon
  presence, call access (agent presence, Behaviour rules, `forMsgId`), known ids, the tool. The patches ran the lease
  inside presence although its comment said the reverse; the layer runs the lease first, as intended. Tests build a
  layer with the one middleware they test (`createToolLayer(stub, [presenceMiddleware(door)])`).
- **Tool metadata in one table** (src/mcp/tool-meta.js): the five hints per tool, the output shapes of the reading
  tools, `anthropic/alwaysLoad` on zalo_send_message and zalo_get_messages. Mixed action tools are marked not
  read-only, destructive when any action removes or overwrites; their descriptions name the read-only actions.
  Structured results keep the JSON as the first text block (clients that read only text, and every helper here that
  parses `content[0]`), then add one summary line. A stand-in server in tests gets no outputSchema (it validates none).
- **Per-call capabilities** (src/mcp/server-extensions.js): what a request's client declared is read per call, from
  its envelope on 2026-07-28, else from `initialize`. A guarded action asks a 2026-07-28 form client in the call
  (`input_required`, src/core/confirm-guard.js `askInCall`): the `requestState` is the SDK's HMAC codec, a random key
  per process (a restart invalidates open questions, which then ask again), bound to the caller and the method, and its
  payload names the tool, a digest of its arguments and the approvals given so far in this call, so a call with two
  guarded steps asks twice and an answer never carries to other arguments. A 2025-era stdio client keeps the push
  elicitation; stateless 2025 HTTP keeps the approve page. Secrets are never asked in a form.
- **Long work.** zalo_sync is a task (io.modelcontextprotocol/tasks) for a client that declares the extension; the
  task store (src/mcp/task-store.js, `mcp-tasks.json`) and the sync jobs (`mcp-sync-jobs.json`) live in the account
  folder. Only `messages` and `media` runners take a stop signal; the others finish and report `cancelRequested`.
- **Tool list size.** 152,175 characters before (about 42k tokens), about 77.8k after. Without any description at all
  it would still be about 42k characters: the remaining weight is the number of parameters (send has dozens), the
  action enums and the hints. Going under 15k tokens needs fewer parameters per tool, which is a surface change.
- **Not built: the files extension** (io.modelcontextprotocol/files, experimental). Claude transfers files only for
  connectors in the Connectors Directory, so a self-hosted engine gains nothing yet, and SDK 2.6 has no module for it.
  Follow-up: new tools with `x-mcp-file` arguments whose upload targets are today's one-time `uploadUrl`
  (zalo_file `upload_begin`), downloads announced in `_meta`; the existing `{data|url|fileId}` inputs stay.

## A chat client on this server (2026-12-23, #82 to #89)

- **Reaction counts.** Zalo adds one per tap to `person → icon`, and a removal (type below 0) clears that person's. Our
  sources repeat themselves: a live frame can come twice, and the backlog (610/611) is an ordered log read from its start
  on every connect. So a row keeps its taps (`reactions.seen`: reaction id, client id, time) beside `count`: a known tap
  adds nothing, a replayed removal clears only the taps older than itself. A row from before holds one tap of unknown id,
  taken over by the first frame no newer than it. Without either id the count stays.
- **`clientEvents` lives in the buffer, not in the router.** Entries marked `forClient` are given only to a reader that
  asks (`read`/`waitForMessages` `clientEvents: true`): filtering after the read would still have woken a waiting agent,
  used up its `limit` and pushed messages out of the ring. `deliverOwn` runs the responders' path first and adds the entry
  only when that path did not buffer the message, so `ownMyDocuments` and an owner's call are never doubled. The noise
  filter (stickers, a lone emoji) is not applied: it spares agents, and a client must show what was sent.
- **`typing`** (`clientEvents`) is a moment, not a record: `pushMoment` keeps the latest per person and conversation and
  stops returning it after the time Zalo shows it (10 s, 20 s for a file), so a client that polls late sees nobody typing.
- **`coverage`** (`clientEvents`, #86) carries counts and times only: the client reads the messages from the history. It
  comes when something came back or the set of pending gaps changed, not after every catch-up; `idle` windows are planned
  and not counted, hidden and unwatched chats' messages neither.
- **The other client events** are pure views (`src/mcp/client-event-views.js`) of what `listen` prints, one shape for
  all. A page of a control queue replayed on connect is marked at the frame (`markReplayed`, `src/zalo/listener/frames.js`),
  so every event made from it says `catchUp: true`, whichever handler makes it. A receipt covers every message before the
  one it names: the `receipts` table keeps one row per person and conversation, and the account's own earlier messages are
  raised with it (the newest 500; Zalo names only the last one). A delivery with `seen: 1` is a read.
- **After a queue loss** (`src/core/state-refresh.js`) the read state and the receipts are asked again: `last-seen` answers
  how far *this account* read (not the other side), `message-status` who was sent and who read. Zalo also has socket
  commands for the three (575, 576, 578); the HTTP reads answer the same and need no open socket.
- **Error reasons** (`errorReason`, `src/zalo/errors.js`) are words of our own, stable whatever Zalo's text says. The
  message carries the word and the number, so an MCP caller, which sees only text, can act on it.
- **`media.onOpen`** is checked in the one downloader. A run that names messages (`msgIds`) is somebody opening them and
  fetches; every other run skips the rows and reads whole pages, or a small `limit` would find only waiting rows. The
  upload reaper counts such a message as recorded, or a sent video's upload would stay until `uploads.recordWait`.
- **Stickers** differ in type, and a send names it. The category and type come from the message, else from Zalo's detail
  record of the sticker; the old fallbacks (7 on a send, 3 on a forward) are gone, and an unknown one is refused.
- **Text styles** are counted on the title Zalo sent. `stylesOf` moves them to where our text starts and cuts what lies
  outside, so a reader can apply them to `text` without checking.

## An agent's own powers (4.2.0, 2026-12-25)

- **One function says what is in force**: `powersInEffect(who, now)` (src/core/agent-powers.js), null when nothing limits
  the caller. The access decision, the MCP guard, `whoami` and the connect text all read it at the call. Do not test
  `agent.powers` elsewhere.
- **`work` off is computed as two decisions**: today's, and the one a connection that is not the owner's would get with
  the message named counted as nobody's special (`decideAccess` `work: false`). Refused by the first: its own code.
  Refused by the second only: `NO_WORK_POWER`. Work on runs both too, and "allowed by the first only" is what a `power`
  event calls used. So the power can only narrow, never widen.
- **The conversation a call names is not enough.** Several tools act on an id alone: `zalo_view_media` with another
  conversation's `msgId` and the right `threadId` read that message. Without `work`, every `msgId`, `quoteMsgId` and
  `reminderId` is looked up and its conversation checked too (`threadsOfIds`), and the calls that no conversation can
  place are listed in `WORK_ONLY` (both src/mcp/routed-threads.js). A new tool or action that reads across conversations
  goes in that list; the walk in tests/unit/agent-powers.test.js fails for a tool it does not know.
- **`forMsgId` is whatever the caller types**, so without `work` its conversation must be one routed to the agent
  (`reached` in `routing-state.json`, 30 days, kept for every agent so that turning the power off does not cut the
  conversations it is in).
- **A bad `powers` in a config file must not refuse the whole agents list**: an agent bound to nothing acts as the
  owner's own connection. `resolveRouting` gives that one agent the least powers and says so. The live policy refuses it
  on write.
- **The CLI's guard takes no powers**: `gateMcp` alone does.

## Conversation state: pins, archive, mute, labels, auto-delete (2026-12-26)

`src/core/conversation-state.js` keeps what the account set on its conversations. Before it, pins were stored only by a
phone sync and the rest was not stored at all, so a list on screen went stale after every reconnect.

- **Where.** `conv_state` has the columns `archived`, `mutedUntil` and `autoDeleteTtl` (added with `ALTER TABLE`, NULL =
  never read); the labels are one JSON value in `sync_state` (`convStateLabels`). `convStateRead:<facet>` in `sync_state`
  says when a list was last read whole: until then a conversation's field is left out, never guessed.
- **When.** `listen` and `mcp start` read the lists after a handshake, at most every 10 minutes, one request at a time.
  A pushed control for a mute or an auto-delete time is stored directly; a label or archive change carries no usable
  state, so that list is read again. A control older than the last read is a replay and says nothing. A change that
  arrives while a list is being read makes it be read once more.
- **Order of pins.** Zalo's list has the top pin first. An earlier version stored the times the other way round, so the
  list showed upside down; the first read after a connect compares the order and rewrites it. No phone sync is needed.
- **The two tabs.** Archived conversations have pins of their own (`tab` 1). A pin of an archived conversation sent
  with `tab` 0 would go to the wrong list, so the engine looks up whether it is archived first. Owed live: pin and
  unpin an archived conversation and look at the phone.
- **`needSync`.** Zalo's reply to an archive change may say the list moved on meanwhile; the list is then read again and
  the result says what it holds.

## Watching and stopping an upload (2026-12-26)

`src/zalo/upload-watch.js`: `watchUploads({onProgress, signal}, fn)` runs a send, and the upload code finds the watcher
through an `AsyncLocalStorage`, so no send option and no tool input had to be added. `zalo_send_message` uses what MCP
already has: the call's progress token (`notifications/progress`, in bytes, about a hundred per upload) and its
cancellation. A stop counts until the first message goes out; what was sent stays sent. Everything is uploaded before
that message (2026-12-29: words that went first stayed alone when the upload broke, and a retry doubled them), a GIF up to
its last chunk, which makes its message. `sent` reaches `total` only there, so a watcher can tell "nothing was sent" from
"a message may be out". After it a failure carries `partial` (`message`, `attachment` in send order, `began`, `unsure`). `msg send-*` shows a percentage
on a terminal and stops the upload at `--upload-timeout`, so a send reported as failed cannot go out afterwards. A
sender that hands its file to a running daemon hears no progress: that channel answers once, at the end.

`custom/renewlink.js` was removed the same day: nothing called it, its request differed from the one Zalo expects, and
a media address that ran out is never renewed for the reader anyway. A video forward has its own renewal in
`api/upload.js`.

## The phone's ids of people (2026-12-31)

A message from the phone names nobody by user id: its sender, each tag, the author of a quote, the user of a contact card
and those inside a poll or a system line are 32 characters (`0-9A-V`) that stand for a user. Only the sender's was
translated. And the phone's copy replaced the whole record of a message that had come live, with its ids, urgency,
`countUnread` and `st`/`at`/`cmd`.

- **The record keeps the ids as they came; the table `opaque_ids` holds whose they are** (`src/core/opaque-ids.js`), and
  `parseRawData` puts the user ids in at each read. So nothing stored has to be rewritten, and an old row is right as soon as
  its ids are known. A reader of `raw_data` that needs ids must go through `parseRawData`.
- **Where the pairs come from**: every lookup of a restore, the same message live and from the phone (or read again from
  Zalo), and the daemon's `findOpaqueIds`, which asks for what readers and the one pass over old tags
  (`noteStoredOpaqueIds`, in the index builder) noted. An id Zalo does not tell after two answers is matched by name
  (`byName`), only with the group's whole member list and one single member of that very name.
- **A tag may come without an id** (`uid` empty or 0). `withTagIds` gives it one when the message is stored: the phone's
  other id of the person when there is one (`gUid`), `-1` for a tag of everybody (type 1), else an id made of the message
  and the name the tag shows (it begins with `NAMEDTAG`). That one is never sent to Zalo: it is noted as asked for already,
  so the members of the group decide at once, by the rule above. The pass over old tags runs once more for them, with keys
  of its own (`tagIdsNoted`, `tagIdsCursor`): where the earlier pass stopped says nothing of this one.
- **A name is a guess, and stays marked as one.** `parseRawData` gives such a mention `byName: true`, the reply's
  `mentions` too, and every check of "does it name the account" (`conversation-list.js`, `focus-lists.js`) skips it: a new
  check must as well. Rules and routes read the live message's own ids only. Each message is compared on its own: one more
  message with an id only a name told opens that id again (`wantOpaqueIds`) until today's members are compared. A member
  whose joining was seen (`group_joins`, from live events only) after the oldest message with the id is not matched.
- **`underLive`** joins the two records: the live one stays, the copy adds what is missing and its file addresses. A
  removal and a live message without its text (encrypted) are replaced as before.

## A loop that stands still (2026-12-31)

The daemon of a large account stood still for 3 to 19 seconds when its conversations were listed. Not one slow query: ten
thousand quick ones.

- **What a statement costs.** With a rollback journal on a network file system each statement outside a transaction locks
  the file, looks whether it changed and unlocks it: two or three requests to the server, 1 to 2 ms. better-sqlite3 is
  synchronous, so 10,000 statements in one go are 10 seconds in which nothing else runs. On a local disk the same code
  takes a tenth, so count statements and locks (`statementsSoFar()` in `src/core/loop-work.js`), never time.
- **`readTogether(fn)`** (`src/core/db.js`) runs a synchronous piece of reading in one transaction: one lock for all of
  it. Whatever happens in `fn`, no transaction stays open after it: later writes would be part of it and never be stored. A
  write inside ends the read transaction first, since turning a read lock into a write lock may be refused without a
  wait. No writer can commit while it is open, so it never spans an `await`.
- **`readInSlices(items, read)`** (`src/core/read-slices.js`): for a list of any length. At most 200 items or 40 ms in
  one transaction, then the loop is handed back.
- **`+CAST(...)`.** SQLite compares an expression index with another expression only by its first column when their types
  differ; a unary `+` takes the type away, and the count of unread messages reads the entries after the mark and no others.
- **`message_stickers`**: sender and time of each sticker, GIF and picture that may be one, kept by triggers and built by
  the index worker like the gallery's. Until it is there, only the last 300 rows of each type are looked at, everybody's, and the answer says `preparing`.
- **A timer that fires late** means the loop stood still. Node runs timers before it reads sockets, so an answer lying
  ready was dropped as "no answer within 10 s". `src/zalo/kernel/http.js` gives such a request 2 more seconds, at most five
  times, and never sends it again. Whether a request has left is told by fetch's diagnostics channels
  (`undici:request:create`, `undici:client:sendHeaders`): one that has not gets its whole time from the moment it does, and
  one that never does fails with `notSent`, which a send may report as "nothing was sent". Not known means it may have left.
- **The stall's line** says "running <tool or job> (n statements, s in the database, s at a stretch)" and the processor
  time: little of it in a long stall is waiting, for the disk or a lock. Give a new periodic job a name with `working()`.

## Translating a message, two kinds of message, a frozen group (2026-12-31)

All of it is written from Zalo's format and **not yet seen on a live account**.

- **Translation** (`src/zalo/translate.js` sends, `src/core/translate.js` decides): a read by message id, never by free
  text, so only what is in the cache and may be read can be handed to Zalo, and only one message a call. The hidden-chat
  and routing checks of `zalo_read` therefore look at the named message's conversation (`readMessageId` in
  `routed-threads.js`; `read run` asks `readConversations`). It is refused unless `features.ai_translation.enabled` is true: the login's settings and the later
  ones both carry `features`, and either may hold it, so read it from `sessionSettings`, never from one of them. Mentions,
  links and emoji go as ranges that Zalo gives back with new places; `putBack` puts the original words there, since the
  words of the reply at those places may differ. The language is guessed on this machine from letters and common words, and
  not guessed when unsure. A lost session is thrown as it is, not as a `TranslateError`.
- **`live_location` and `theme`**: a live location holds only the first place; how later moves arrive is not known. Its
  times may be seconds or milliseconds, so `millis` takes both.
- **`sendFrozen`**: any bit of a group's `status`, from each read of the group and from the live group event
  `update_status` (`data.status`). An event without a usable number has the group read again (`readGroupAgain`). A missed
  event leaves it out of date, so it never blocks a send, and opening such a group (the newest page of `zalo_get_history`)
  reads it again, at most once an hour (`takeFrozenRead`).

## The rarer kinds of message (2026-12-31)

Written from Zalo's format, **not yet seen on a live account**; whether a phone sends 25, 28, 29, 31, 32, 33, 44 or 53 in
a sync is not known.

- **One name for one kind.** The sync's number and the socket's name of a kind are one thing in Zalo's own table, so both
  maps in `message-types.js` must give the same word. 21 is `chat.ecard`: it was `profile_card` from a sync and `card`
  live, and a sync of a stored live card renamed it. `card` is kept, as the action (`show.profile`, stickers to send, …)
  says which card it is. A live broadcast's card is `live_video`, not `video`: its address is no file.
- **`chat.msg.update` (44) edits nothing.** It says that a live location or a live video ended, and is applied to that row
  as `liveEndedAt` in its record (`markLiveEnded`). It is never stored; an update with another action is dropped.
- **Rows under an old name** are corrected by `repairMessageKinds` in the index builder's thread: the type index finds
  them, one kind after the other and 100 a step by rowid, each step one short transaction with its place kept in
  `sync_state`, once per database. A new kind
  added later to `OUTDATED_TYPES` needs a new done-key, or databases already done never look again.
- **Who deleted a message for everyone** is read when the row is read (`removalOf`), from the line the phone keeps in the
  removed message's params, so nothing stored had to change. A line that names the sender is a recall,
  and so is, until the phone's id in it is known, a line of kind 36: that kind is both.

- **The space of a shared zCloud plan** (`zcloud.family` of `account-status`): asked only on a paid plan or in its grace
  period, as Zalo does, and the usage only when the profile names more than one person. The others' space is the family
  usage's, the account's own is the sum of its services from the ordinary usage; somebody who has not accepted counts 0.
- **The zCloud limit per file is in megabytes** (`cloud_media_file_size_limit`; 0 is no limit), and Zalo holds only
  files and videos to it. The unit of `my_cloud_file_size_limit` is taken to be the same but nothing shows it, so
  `perFileBytes` speaks of the first one only.
- **"Who may call" has two old values.** 0 reads as friends only and 1 as friends and people talked to before
  (`oldValues` in `src/core/profile-settings.js`). They are named when read and still refused when written.
- **Official Accounts apart from the list.** Zalo leaves one out of the list, the total of unread messages and the
  notifications unless `oaInfo.group_msg` of its profile is 0, or, where the profile has no such number, `topOut` of the
  conversation's last message from it is absent or 1, or the account wrote there lately. `officialAccount` passes the two
  numbers on, and `answered` says whether the account ever wrote there, not when; the engine applies no rule. `group_msg` is kept in `user_profile_types.groupMsg` and a profile without
  `oaInfo` does not clear it; `topOut` is on the live message only (0 on ordinary ones too), never on the phone's copy.
  The meaning of `topOut` 2 is not known.
- **Emoji status** (src/core/emoji-status.js). A status names its person in `noisedOwnerId`, in the id form of every other
  reply, and ends at `createdTime` + `duration` (ms). As Zalo does, the friends' list is one paged read, read again after
  its `expireTime` (seconds) or a while (`debounceTime`, seconds) after a control `emoji_status` `add`/`delete`, a push
  never sooner than a minute after the last read nor within the pause after a failed one; the
  account's own status is taken from the control itself. Whether the friends' list names the account too is not known, so
  its own status is left out until a push or the list names it. Nothing is asked before somebody wants a person's status,
  nor where `emoji_status.enable` in the login settings is not 1 (Zalo's default is off). `pictureUrl` is the `thumb` of
  `emoji-status-config`, `text` the status's own `caption`. Not yet seen with real statuses.

## A photo's copies (2026-12-31)

- **HD and standard are often one address.** In the messages looked at, `hdUrl` was the same as `url` wherever there was one: what
  is saved already is the HD picture. The two forms are what differs: `…/jpg/….jpg` and `…/jxl/….jxl?jxlstatus=1`, the latter
  where the message says `convertible: "jxl"` (`src/utils/jpeg-twin.js`).
- **`localPath` is always the main copy**, and with `media.photos: "both"` the one any client can draw. The HD copy has no column:
  it is `<localPath>.hd`, sealed with `hd: true`. Whatever deletes a message's file uses `removeMediaCopies`
  (`src/core/photo-copies.js`), or takes it as an extra file (`media-purge.js`).
- **Sizes, from real pictures** (KB for a million pixels): JPEG XL about 75, JPEG about 170. An HD picture of 3.5 million pixels is
  about 270 KB as JPEG XL and 600 KB as JPEG; a standard one of 1.5 million 110 and 210.
- **The HD copy never costs the photo.** It is fetched after the main copy is saved, within the same limits; a failure is counted
  (`hdMissed`) and not tried again.
