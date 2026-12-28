# Tests

Everything about testing `zalo-agent-cli` lives in this folder. There are two
separate suites with very different risk profiles:

| Suite                            | Needs a Zalo session? | Touches real conversations?  | Command            |
| -------------------------------- | :-------------------: | :--------------------------: | ------------------ |
| **Offline** — unit + CLI surface |          no           |              no              | `npm test`         |
| **Live E2E** — tiered, gated     |          yes          | yes, disposable targets only | `npm run test:e2e` |

`npm test` is what CI runs and what the pre-commit gate requires. It never
contacts Zalo or reads your real `~/.zalo-agent-cli/`. Some tests use disposable
loopback servers and subprocess transports.

```bash
npm test                      # 7749 offline tests — no Zalo session needed
npm run test:unit             # just tests/unit/
npm run test:cli              # just tests/cli/
npm run lint                  # ESLint over src/ and tests/
npm run format                # Prettier auto-fix
npm run format:check          # Prettier verify (what CI runs)
```

> This file is how to run and write the tests.

`tests/unit/mcp-sync.test.js` covers sync jobs, retry deduplication, the lock by
data class (a messages job beside a media one), partial/failure results, current API selection and real SDK/stdin/HTTP
transports with fake runners. See [manual sync validation](../docs/mcp-sync.md)
/ [Tiếng Việt](../docs/mcp-sync.vi.md). A live phone restore remains untested
by the offline suite.

### Pre-commit gate

Before every commit, all four must pass (see [AGENTS.md](../AGENTS.md) §6):

```bash
npm run format && npm run lint && npm run format:check && npm test
```

---

## Layout

```
tests/
├── README.md                    # this file — how to run and write the tests
├── targets.example.json         # live-target template (committed)
├── targets.json                 # your real targets (GITIGNORED)
├── run-e2e.js                   # live orchestrator — enforces tier order
├── fixtures/                    # committed sample media (see fixtures/README.md)
│   ├── image-64x48.{png,jpg,gif,bmp,tiff}  image-200x120.jpg  image-200x120-rot90.jpg  image-1x1.webp
│   ├── notes.txt  data.csv  document.pdf  archive.zip
│   ├── index.js                 # paths, expected dimensions, SHA-256 integrity check
│   └── checksums.js             # regenerate the checksum table
├── helpers/
│   ├── sandbox.js               # throwaway HOME for offline tests
│   ├── cli.js                   # subprocess harness (runCli / runJson)
│   ├── cli-batch-worker.mjs     # runs many CLI invocations in one process (the --json contract walk; --serve for cli-fast.js)
│   ├── cli-fast.js              # checkCli: a CLI run in the in-process worker, re-run as a real child when its check fails
│   ├── fake-api.js              # a fake logged-in session: any method answers a canned or empty reply
│   ├── no-network.mjs           # `--import` preload: fetch fails instead of reaching the network
│   ├── fake-zalo/child.mjs      # preload: a real `fleet serve`, its daemons and commands on the fake Zalo
│   ├── targets.js               # disposable-target registry + blast-radius guard
│   ├── live.js                  # session probe, tier gates, write helpers
│   ├── fake-zalo/               # an offline Zalo: HTTP via fetch, plus a real local WebSocket server
│   ├── replay/                  # replay harness: our requests diffed against hand-written official shapes
│   ├── wire-diff/               # differential wire harness: each request against the expected wire format (allow rows with reasons)
│   ├── web-call.js              # a stand-in session for the read/write tables
│   ├── api-call-{shapes,sites,compare}.js  # every session call site and the shape it must use
│   ├── id-scan.js               # the real-id scanner behind no-real-ids.test.js
│   ├── use-case-manifest.js     # the file set each docs/config-samples/use-cases/ folder must hold
│   └── {registry,slot}-worker.mjs  # child processes for the registry-lock and start-up slot races
├── unit/                        # offline, pure logic + filesystem (279 test files; a sample below)
│   ├── accounts.test.js              credentials.test.js           daemon-channel.test.js
│   ├── db.test.js                    image-metadata.test.js        listener-lifecycle-rules.test.js
│   ├── live-store.test.js            lock.test.js                  mcp-config.test.js
│   ├── mcp-normalize.test.js         mcp-tools.test.js             mentions.test.js
│   ├── msg-forward.test.js           oa-client.test.js             output-latch.test.js
│   ├── packaging.test.js             parse-options.test.js         pure-helpers.test.js
│   ├── qr-display.test.js            quote-sender.test.js          security-surfaces.test.js
│   ├── send-client-id.test.js        sync-backfill.test.js         sync-freshness.test.js
│   ├── sync-gap-advice.test.js       sync-live-parity.test.js      sync-poll-status.test.js
│   ├── sync-socket-rules.test.js     sync-v2-board.test.js         sync-v2-conv-state.test.js
│   ├── sync-v2-decode.test.js        sync-v2-keepalive.test.js     sync-v2-media.test.js
│   ├── sync-v2-message-types.test.js  sync-v2-plan.test.js          sync-v2-reactions.test.js
│   ├── sync-v2-restore-success.test.js  sync-v2-resume.test.js        sync-v2-window.test.js
│   └── sync-v2-zcloud.test.js        thread-type.test.js           api-surface.test.js
├── cli/                         # offline, drives the real binary (25 test files; a sample below)
│   ├── surface.test.js          # every command/subcommand/flag is registered (one test per group, collect-all)
│   ├── json-contract.test.js    # every personal command, run with --json against a fake session
│   ├── validation.test.js       # every guard that fires before a network call
│   ├── confirm-guard.test.js    # destructive commands: exit 2 without --yes, --dry-run reports
│   ├── db.test.js  db-hidden.test.js  db-purge.test.js  # the db group on an encrypted sandbox cache
│   ├── policy.test.js  presence.test.js  fleet.test.js  # policy files, presence without a daemon, fleet
│   ├── sandbox-discipline.test.js  # no offline test may touch the real ~/.zalo-agent-cli/
│   └── run-e2e-args.test.js     # the live runner refuses unknown flags before any tier
└── e2e/                         # live, tiered — see below
    ├── tier1-readonly.test.js         tier1-web-reads.test.js
    ├── tier2-create.test.js
    ├── tier3-mutate-restore.test.js   tier4-cleanup.test.js
    └── tier5-destructive.test.js
```

Every test lives here: none sit next to their module in `src/` (the seven
that did moved to `tests/unit/` and `tests/cli/` on 2026-11-06), so the npm
package, which publishes `src/`, carries no tests. See [AGENTS.md](../AGENTS.md) §12.

---

## Offline suite

### Sandboxing — how tests avoid your real credentials

`src/core/credentials.js` computes `CONFIG_DIR` **once**, at module-evaluation
time, from `os.homedir()`. `os.homedir()` reads `USERPROFILE` (Windows) /
`HOME` (POSIX) on every call, so redirecting those before the module is first
imported points the whole config tree at a temp directory.

`tests/helpers/sandbox.js` does that redirect at import time. ESM evaluates
dependencies in the order their `import` declarations appear, so **the sandbox
import must come first** in any test file that touches config state:

```js
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { CONFIG_DIR, saveCredentials } from "../../src/core/credentials.js"; // ← after

it("operates inside the test sandbox", () => assertSandboxed(CONFIG_DIR));
```

That `assertSandboxed()` call is not ceremony: it makes a future reordering
fail loudly instead of silently writing to the developer's real
`~/.zalo-agent-cli/`. Every suite that touches the filesystem has one.

`node --test` forks a process per file, so each test file gets its own
isolated home for free.

### Two CLI behaviors every assertion has to account for

**1. A failure exits 1 (since 3.0.0).** Nearly every action handler is
`try { … } catch (e) { error(e.message) }`; `error()` sets exit code 1 and
writes `  ✗ <msg>` to _stdout_ in human mode, `{"error": …}` with `--json`.
A confirmation refusal exits 2, a kicked daemon 3, a refused login 4. Until
3.0.0 most failures exited 0, so older tests assert on output text, not `$?`.

**2. `--json` stdout is one JSON object or array.** Human lines go to stderr,
and a command whose Zalo answer is empty prints `{"success": true, …its
arguments}` (`jsonReply()` in `src/utils/output.js`). `cli/json-contract.test.js`
holds every personal command to this. `runJson()` still reports a failure as
`{ok: false, error}` and extracts the first complete JSON value, exposing any
leftover as `trailing`.

### The `--json` contract test and the fake session

`cli/json-contract.test.js` runs **every personal CLI command** (OA excluded)
with `--json`, five times: once with plausible replies and once in each "empty
reply" mode, where every Zalo call answers `""`, `null`, `{}` or `undefined`.
Per command and mode it asserts that stdout is exactly one JSON object or array
(never `""`, `null` or a bare value), that no `✓ ● ⚠ ✗` line is on stdout, that
a success exits 0 without an `error` key, and that a failure prints `error` as
the first key and exits non-zero. With plausible replies every command must
succeed, except the few listed in `FAILS_OFFLINE` (each needs something no fake
provides, such as a running MCP server), which must fail in that shape. The few
commands it does not run (`EXCLUDED`: QR logins, daemons, phone-backed restores,
`update`) are listed with their reasons.

The commands run against a fake session instead of a login:
`ZALO_TEST_FAKE_API=<module>` makes `autoLogin()` use the session the module
returns (`tests/helpers/fake-api.js`). It is refused (exit 1) unless
`ZALO_SANDBOX_ACTIVE=1`, the home is a `zalo-agent-test-*` folder in the OS
temp folder, the config directory is inside it, and the module is under this
package's `tests/` folder, which the npm package does not ship
(`src/core/test-fake-session.js`, `unit/test-fake-session.test.js`). To answer
one command's call in a particular way, pass `ZALO_TEST_FAKE_API_REPLIES` (JSON,
by method name).

The cases run in a worker that loads the CLI once (`helpers/cli-batch-worker.mjs`,
about 20 ms a command instead of 1.4 s a spawn; the five walks take about 20 s),
and every violation it reports is re-run as a real child process before it
fails the suite.

### Most CLI tests run in one process (the in-process worker)

A spawned `node src/index.js` pays about 1.4 s of module loading on Windows,
and far more on a loaded machine, so most CLI tests do not spawn one per case.
`helpers/cli-fast.js` keeps one long-lived worker per sandbox home
(`helpers/cli-batch-worker.mjs --serve`) that loads the CLI once and runs each
case as a fresh Commander program, resetting the module state a new process
would not have (session, open cache, unwrapped keys, policy and alias caches).

The worker is a harness, not the CLI, so only a real process can fail a test:

- `checkCli(args, opts, check)` (and `checkOffline` in
  `unit/support/offline-cli.js` for the offline logged-in session) runs `check`
  on the worker's result; when it throws, the command runs again as a real
  child process and `check` runs on that result instead.
- Commands that read stdin, start or stop a daemon, depend on signals or on
  the process exiting stay on `runCli` / `runOffline` (a real child).
- Each converted file keeps at least one real spawn as a smoke check
  (`cli/surface.test.js`: `--version`).
- `ZALO_TEST_CLI_FAST_LOG=<file> npm test` appends every case that was re-run
  as a real child, with the reason, to `<file>`. A case that keeps landing there
  is one the worker does not run the way a process does: fix the worker's reset
  or keep that case on a real spawn.

Table tests (`helpers/table.js` `checkTable`, and the wire error matrix in
`helpers/wire-diff/error-table.js`) check every row and fail once, listing every
failing row by its label: one test per rule, not one per case.

### Spawn timeouts are a load symptom, not a regression

The tests that still spawn a real `node` process can outlast a per-spawn
limit when something else is competing for the machine — parallel agent
sessions, a running `listen` daemon, a full rebuild. The tell is that a
**different** test fails on each run and each one dies at almost exactly the
limit. Run the file alone before chasing a regression
(`node --test tests/cli/<file>.test.js`).

`cli/validation.test.js` and `cli/fleet.test.js` take their limit from
`ZALO_TEST_CLI_TIMEOUT_MS` (30 s by default):

```bash
ZALO_TEST_CLI_TIMEOUT_MS=60000 npm test   # slow or heavily loaded box
ZALO_TEST_CLI_TIMEOUT_MS=2000 npm test    # tighten, to surface a real hang
```

### What the offline suite covers

| File                                                                                                                                                  | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit/credentials.test.js`                                                                                                                            | save/load/delete, 0600 perms, corrupt-file tolerance, per-account isolation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/config-samples.test.js`                                                                                                                         | `docs/config-samples/` held to the code: every `mcp-config.json` key is one the loader merges, every env var is one a source file reads, per-account resolution gives what the sample claims, and the CRM webhook receiver verifies a signature made by the real sender (and rejects a changed byte)                                                                                                                                                                                                                                                                                                                              |
| `unit/skills.test.js`                                                                                                                                 | `skills/`: every SKILL.md has the frontmatter clients parse (`name` = its folder, a description saying when to use it), stays within its size limits, links only inside itself, names only MCP tools the server registers, and together the skills teach every tool; no ids, phones, emails, tokens or internal hosts. The Codex and Antigravity client samples are in `config-samples.test.js`                                                                                                                                                                                                                                   |
| `unit/webhook-outbox.test.js`                                                                                                                         | The durable webhook outbox: events survive a restart, leave in order, a failing head holds the queue behind its backoff, 400/413/422 dead-letter (a refused batch is split), expiry, batching and its signature, the timeout and shutdown, status without leaking the URL's query, and delivery against a real HTTP receiver                                                                                                                                                                                                                                                                                                      |
| `cli/mcp-webhook.test.js`                                                                                                                             | `mcp webhook status\|list\|retry\|purge` against a seeded outbox: the backlog and dead letters, `--json`, filters, retry and purge touching only what they say, and the no-outbox answer that creates nothing                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unit/daemon-health.test.js`                                                                                                                          | The daemon's self-report: the socket state machine (up, down, reconnects, sticky stopping), event counts and ages (null, not 0, before the first event), the warnings, well-formed Prometheus text (no NaN, labels escaped, absent samples omitted), `describeHealth`, and the HTTP routes: `/health` open and thin, `/ready` 200/503, `/status` and `/metrics` behind the token                                                                                                                                                                                                                                                  |
| `unit/registry-safety.test.js`                                                                                                                        | Atomic replace and the file lock, then the registry on top: real processes renaming and adding accounts at once lose nothing and are never read torn, every unreadable-file case errors without touching the file, the `.bak` fallback and repair, killed writers' locks and temp files, and atomic credentials                                                                                                                                                                                                                                                                                                                   |
| `cli/registry-corrupt.test.js`                                                                                                                        | A damaged `accounts.json` reaches the user as a message (exit 1, no stack trace) from `account list`, `account switch` and a pinned command, and the file is left as it was                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/batch-pull.test.js`                                                                                                                             | `limit` and `settleMs` on every way of waiting for messages: the buffer (order across threads, thread filter, settle windows, abort, timeouts), the shared reply shape (`cursor` is the last message's, `hasMore`), `GET /events/wait` (old reply kept, drain loop, clamping), the `zalo_wait_for_message` tool and `mcp wait` over the daemon channel, including a daemon that predates batching                                                                                                                                                                                                                                 |
| `unit/log-sink.test.js`                                                                                                                               | Levels, timestamps/JSON and rotation of `daemon.log`: how a line is classified (and that a stack trace follows its error), the filter at each level, chunks vs lines, settings precedence and validation, rotation on real files (keep N, the header, a refused rename, an existing file's size), foreground stderr filtering, and that the per-request line is debug                                                                                                                                                                                                                                                             |
| `unit/fleet.test.js`                                                                                                                                  | The fleet core: the port table (assigned once, never moves, reuses a freed port, refuses a table it cannot read), the one word for an account's health, shuffled start-up batches, the status table, the generated files (tokens unique, mode 600, never printed, kept unless `--rotate-tokens`), and that the embedded unit, env and Caddyfile templates are exactly the documented samples                                                                                                                                                                                                                                      |
| `cli/fleet.test.js`                                                                                                                                   | `fleet ports\|status\|start\|stop\|restart\|generate` through the real binary on throwaway accounts: stable ports, the status table and `--check` exit code, status writing nothing, dry-run plans in shuffled batches, a bare restart restarting nothing, the generated files, and that fleet never logs in as the active account                                                                                                                                                                                                                                                                                                |
| `unit/startup-gate.test.js`                                                                                                                           | Start-up spreading: settings and their validation, the random wait (covers the range, never exceeds it), login slots (the cap, waiting, announcing once, giving up after the limit and going ahead, reclaiming a dead or over-held slot, leave() touching only its own slot), and across real processes: six daemons and two slots never overlap more than two, a daemon that exits gives its slot back                                                                                                                                                                                                                           |
| `unit/markdown.test.js`                                                                                                                               | Markdown to Zalo rich text: emphasis and nesting, UTF-16 offsets with accents and emoji, what is deliberately left alone (snake_case, `2 * 3 * 4`, unclosed markers), escapes, code, links, bullets (the `lst_1` line shape), nested indent, ordered lists, headings, quotes, fences, rules, mention tokens, and styles surviving mention expansion                                                                                                                                                                                                                                                                               |
| `unit/markdown-send.test.js`                                                                                                                          | What `zalo_send_message` hands to the engine: converted by default, plain strings unchanged, `format: plain`, `ZALO_SEND_FORMAT`, styles across `@[uid]` names, file captions, the schema, and `msg send --markdown` documented                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/text-formatting.test.js`                                                                                                                        | The tags (`{red}…{/red}`: nested, over lines, unclosed), quotes and list levels, `msg send --md`, and which numbered lines become a list Zalo counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/to-markdown.test.js`                                                                                                                            | A styled message read back as Markdown, the round trip over made-up messages, and the `markdown` field on stored and live messages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `cli/daemon-log.test.js`                                                                                                                              | The daemon log through the real binary: a daemon child's stdout and stderr land in the file timestamped or as JSON, filtered by level, rotated by size, with unusable settings reported; and `--log-level` refused on both daemons when it is not a level                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/accounts.test.js`                                                                                                                               | registry CRUD, the "newest login wins" active-flag rule, `wipeAccountDir`, `removeAccount`, lock refusal, **no credential residue after purge**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/zalo-boundary.test.js`                                                                                                                          | `src/zalo/` imports nothing from the app (`src/core`, `src/utils`, `src/commands`, `src/mcp`, `src/index.js`): every static import, re-export and dynamic import of every file in the layer, a planted file per way out to prove the check can go red, and the public entry `src/zalo/index.js` loading on its own                                                                                                                                                                                                                                                                                                                |
| `unit/daemon-channel.test.js`                                                                                                                         | The loopback channel a daemon serves: descriptor lifecycle, token rejection, stale-pid cleanup, dead-port fallback, and that the daemon's _current_ api is used after a reconnect. Plus the `sync` stage routes — progress streaming while the stage is still running, the one-sync-at-a-time guard, uploads still served during a sync, NDJSON reassembly across a split write, and the rule that only a truly absent daemon reads as "no daemon"                                                                                                                                                                                |
| `unit/sync-v2-plan.test.js`                                                                                                                           | What one `zalo-agent sync` run does: at most one phone prompt across every stage combination, one socket window, a running daemon never evicted — and, when that daemon lends its socket, that the run never both hands off _and_ opens one of its own                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/sync-v2-conv-state.test.js`                                                                                                                     | Pinned/unread state with the shapes Zalo sends: `g`/`u`-prefixed pin ids, unread ids rounded past 2^53 and matched only when unique                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unit/sync-v2-restore-success.test.js`                                                                                                                | A confirmed restore records success and resolves only the gaps its window covered, so the debounce stops re-pinging the phone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unit/sync-socket-rules.test.js`                                                                                                                      | Static: `sync.js` starts a listener only in `connectListener`, the unified run never calls an exiting `run*` body, and no `run*` command opens a socket without first asking whether a daemon already holds one                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/packaging.test.js`                                                                                                                              | The published tarball carries no third-party Zalo client and runs no install step of its own; `ws` and `tough-cookie` are declared, and no install script needs a devDependency in a consumer's tree                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/api-surface.test.js`                                                                                                                            | Every `getApi().<method>()` in `src/` names a function the engine's api object really has — catches typo'd or renamed calls the offline suite otherwise cannot reach                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/thread-type.test.js`                                                                                                                            | Filling `--type` from the cache: promotion, explicit-flag precedence, threadId found by argument name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/lock.test.js`                                                                                                                                   | `daemon.lock` in every state: absent, live, stale, corrupt, foreign-owned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/db.test.js`                                                                                                                                     | schema + WAL, the "not initialized" guard on all 11 exports, upsert/COALESCE semantics, ordering, paging, `sync_state`, `sync_gaps`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unit/mcp-config.test.js`                                                                                                                             | defaults, the nested deep-merge for `notify`/`limits`/`media`, `parseDuration` (never returns NaN)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unit/oa-client.test.js`                                                                                                                              | OA storage is a _separate_ directory from personal creds, multi-OA namespacing, OAuth v4 with PKCE (verifier, `code_challenge`, `state`, code exchange, refresh body), the login callback on 127.0.0.1                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/oa-transport.test.js`                                                                                                                           | Every `oa`/`zbs` request: `access_token` header, `data=<JSON>` GETs, JSON/multipart bodies, the OA and ZBS error tables, `http_<status>` for non-JSON answers, one locked refresh-and-retry, upload limits                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `unit/oa-webhook-and-whoami.test.js`                                                                                                                  | `oa listen`'s documented event names and `sha256(app_id + body + timestamp + secret)` signature, redeliveries, `oa whoami`'s fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unit/oa-messages.test.js`                                                                                                                            | `oa msg`/`upload`/`conv`/`quota` requests asserted against Zalo's OA docs (CS sends, anonymous users, reactions, quotas, paging)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/oa-users.test.js`                                                                                                                               | `oa follower`/`userfield`/`tag`/`form`/`purchase` requests, limits and guards                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unit/oa-content.test.js`                                                                                                                             | `oa article` (create/update → verify, list, remove, video upload and status)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/oa-gmf.test.js`                                                                                                                                 | `oa group` (GMF group chats) requests and limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/oa-calls.test.js`                                                                                                                               | `oa call` consent and call-link requests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `unit/zbs.test.js`                                                                                                                                    | Every `zbs` request against Zalo's ZBS docs: templates, phone/hash/dev/RSA/journey/UID sends, status, quota, quality                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/zbs-rsa-and-rules.test.js`                                                                                                                      | ZBS RSA-OAEP encryption and the local template-rule check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/image-metadata.test.js`                                                                                                                         | `readImageMetadata()` across PNG/JPEG/GIF/WebP/BMP/TIFF, all 8 EXIF orientations, descriptive-throw contract, plus fixture SHA-256 integrity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/pure-helpers.test.js`                                                                                                                           | every bank alias round-trips, `maskProxy` never leaks, `extractMessageText` priority + circular safety, fingerprint internal consistency, `isNewerVersion` semver edges                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unit/sync-backfill.test.js`                                                                                                                          | `backfillOverSocket()` against a fake listener: batch accumulation, per-thread-type routing, timeout/`request-failed` exits, gap resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/sync-freshness.test.js`                                                                                                                         | `checkSyncFreshness()` — the one-hour debounce, the `--force` override, and the pending-gap escape hatch that defeats the debounce                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unit/sync-v2-decode.test.js`                                                                                                                         | transfer-sync-v2 pure decode path: `splitChunks()` length-framing (including a declared length that overruns the buffer), `decodeFrame()` across `encrypt` 0/1/2/3                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unit/chat-events.test.js`                                                                                                                            | A conversation's events as data and sentences: members, pins, settings, a new owner, auto-delete, block sharing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/block-sharing.test.js`                                                                                                                          | The kept list of conversations that block sharing: no forward from them, left out of an export                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `unit/stickers-and-strangers.test.js`                                                                                                                 | Sticker packs (one gone, one without an answer) and Zalo's warning about a stranger                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unit/mentions.test.js`                                                                                                                               | `@[uid]` expansion — UTF-16 (not byte) offsets on accented Vietnamese and emoji, `@[-1]` → `@All`, style shifting across an expansion — and the `--quote` payload rebuild, including the refusals for a photo/sticker/file and a cross-thread msgId                                                                                                                                                                                                                                                                                                                                                                               |
| `cli/json-contract.test.js`                                                                                                                           | **every personal command with `--json`** against a fake session, with plausible and with empty replies: one JSON object or array on stdout, no human lines on it, failures as `{"error"}` with a non-zero exit (see above). Mutation-checked: without `jsonReply()` 132 commands fail it                                                                                                                                                                                                                                                                                                                                          |
| `unit/test-fake-session.test.js`                                                                                                                      | `ZALO_TEST_FAKE_API` is refused outside the test sandbox, condition by condition, and the real binary fails (not logs in) when one does not hold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `cli/surface.test.js`                                                                                                                                 | **the full command manifest** — every group, subcommand and behavior-changing flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `cli/validation.test.js`                                                                                                                              | every guard that fires before a network call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/parse-options.test.js`                                                                                                                          | `parseIntOption` — Commander passes an option's DEFAULT as `parseInt`'s radix, so `-l 20` silently paged by 40 and `-c 100` came back `NaN`. Nine command files import this to avoid that; it had no test at all                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/mcp-tools.test.js`                                                                                                                              | the MCP tool registration contract — exactly the 25 documented names and no others, each schema's defaults and bounds, and the handlers against fakes. The machine-checkable twin of the tool list, which has drifted before                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/mcp-message-actions.test.js`                                                                                                                    | `zalo_react` / `zalo_undo` refuse, reaching no api at all, when the cliMsgId is neither passed nor cached, and otherwise hand the engine `{msgId, cliMsgId}` from the cache; `zalo_send_message`'s `urgency` maps as `msg send --urgency` does and `me` resolves to My Documents' `send2me_id` as a 1-1                                                                                                                                                                                                                                                                                                                           |
| `unit/mcp-lookup-tools.test.js`                                                                                                                       | `zalo_get_group_members` (cache names first, one batched Zalo lookup of 50 per request for the rest, a missing group is an error), `zalo_list_conversations` (newest first, `limit` per type) and `zalo_coverage` (pending gaps from a real `sync_gaps`, the resolved count, and a `sync --from` dated from the oldest gap's day)                                                                                                                                                                                                                                                                                                 |
| `unit/conv-recent-group-members.test.js`                                                                                                              | `conv recent`'s cache path and `group members` pinned as they print, through the offline session — their logic is shared with `zalo_list_conversations` and `zalo_get_group_members`, and neither command had a test that read its output                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/read-state.test.js`                                                                                                                             | read state other devices report (M4): which `clearUnreads` rows are conversation reads, the 601 `mark_unread` control, a watermark that only moves forward and compares ids as integers, all driven through the real socket tap; `listen` and `mcp start` both build it                                                                                                                                                                                                                                                                                                                                                           |
| `unit/mcp-read-state.test.js`                                                                                                                         | the account's own read state on Zalo in the MCP: `readOnZalo` on `zalo_get_messages`, `readState` on `zalo_list_threads` and `zalo_list_conversations`                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/live-api.test.js`                                                                                                                               | the MCP tools and the notifier call the current session after a re-login, not the start-up one (`liveApi`), and `mcp start` hands them that                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/license.test.js`                                                                                                                                | the license (CC BY-NC-SA 4.0 from 2.0.1): package.json, LICENSE and the published file list agree, and NOTICE keeps the MIT notices the package must carry                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `unit/secrets.test.js`                                                                                                                                | secret flags: `--webhook-secret` resolves flag, then environment, then config; an empty flag is refused; `-d`'s daemon.log header masks `--auth`, `--client-secret` and `--webhook-secret` values                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/friend-requests.test.js`                                                                                                                        | the friend-request helpers behind `zalo_friend`: received requests are the recommendation feed's type-2 items, newest first; sent requests, status flags, friend list, ISO times (seconds or milliseconds), and the CLI-worded explanation of Zalo's add errors                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/friend-search.test.js`                                                                                                                          | `friend search` matches the alias you set for a friend (it is not in the friend list, only in `getAliasList`) as well as display and Zalo name, over the engine's HTTP seam; falls back to names when the alias list fails                                                                                                                                                                                                                                                                                                                                                                                                        |
| `unit/gap-commands.test.js`                                                                                                                           | the commands added to cover the rest of Zalo's calls (`msg typing/report/link-preview/scan-url`, `friend qr/common-groups/biz/block-feed`, `group link-preview/invite-info`, `conv muted`, `profile active/lang/lost-focus`, `catalog register`, `bank …`) over the engine's HTTP seam: endpoint, method and decrypted params, plus the refusals that must send nothing                                                                                                                                                                                                                                                           |
| `unit/gap-helpers.test.js`                                                                                                                            | the argument parsers (thread type, on/off, language, report reason), the saved-bank-account lookup across pages, the bank filter, and the invitation-topic unpacking                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/listen-optin-events.test.js`                                                                                                                    | `listen`'s opt-in `typing` / `upload` events sit behind `--events`, and `cipher_key` is never subscribed to (source-structure check; `listen` needs a socket)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `unit/user-info.test.js`                                                                                                                              | profile lookups under a rate limit: paced batches, retry with growing waits, stopping when the limit persists or several batches fail in a row, Zalo's own code and message in the log; every wait injected                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/daemon-log.test.js`                                                                                                                             | what daemon.log says during a stage: parameters, phases with elapsed time, a periodic still-running line, live-event summaries, failures with code and cause, event-loop stalls, and the socket's age on a drop; fake clock and timers                                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/daemon-resume.test.js`                                                                                                                          | a restore that loses its socket inside a daemon: the reconnect only waits for the daemon's own recovery and the restore follows the new api; the resume cap                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/group-admin.test.js`                                                                                                                            | the group helpers behind `zalo_group`: the group-details reshape (members left to `zalo_get_group_members`), Zalo's misspelled `sucessMembers`, and which members Zalo refused in a create / add / remove                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/group-leave-silent.test.js`                                                                                                                     | `group leave` and `-s`/`--silent` over the engine's HTTP seam: the decrypted request carries `silent: 0` or `1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/qr-display.test.js`                                                                                                                             | JSON-mode QR output. **Lived in `src/utils/` with no sandbox**, where it created and unlinked `qr.png` inside the developer's REAL `~/.zalo-agent-cli/` on every `npm test`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/output-latch.test.js`                                                                                                                           | the once-only JSON error latch — first `error()` is the payload on stdout, every later one goes to stderr so `\| jq` keeps working. Only reachable in-process, which is why the `_resetErrorLatch` seam existed for a test nobody had written                                                                                                                                                                                                                                                                                                                                                                                     |
| `unit/security-surfaces.test.js`                                                                                                                      | the three surfaces that sat at 0% function coverage: `openFile()` refusing a shell metacharacter (the path is built from a Zalo-supplied filename and the Windows branch uses a shell), the QR server's `0.0.0.0` bind guard, and MCP bearer auth incl. `--auth ""` starting an UNAUTHENTICATED server                                                                                                                                                                                                                                                                                                                            |
| `cli/sandbox-discipline.test.js`                                                                                                                      | static guard: no offline test may reach `credentials.js` without importing `helpers/sandbox.js` **first**. `CONFIG_DIR` is frozen at module-eval from `os.homedir()`, so a later import is too late and fails silently                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/fake-zalo.test.js`                                                                                                                              | the fake Zalo itself, through the engine's real login and listener over a real local socket: handshake and key frame, ping echo (and silence), kick, server close codes, abrupt drop, connect-time queue pulls, a completed, declined and waiting transfer sync                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/replay-harness.test.js`                                                                                                                         | the replay harness goes red on each kind of drift (missing key, forbidden key, wrong value, missing, out-of-order, repeated, wrong-host, forbidden call); our login, logout, sync frames and queue pulls conforming to the official shapes                                                                                                                                                                                                                                                                                                                                                                                        |
| `unit/zalo-profile.test.js`                                                                                                                           | the protocol profile: the `ZALO_API_VERSION` rules, every browser preset through the real fingerprint generator, and agreement with what the engine sends on the wire                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/zalo-login.test.js`                                                                                                                             | the saved-session login against the fake Zalo: the three calls in order, `sp_mtn`/`bkt` stored and sent back, `signkey` over every field, no `zpw_ver` on login calls, the encryption switch and the 19000 retry, the 500-504 retry and the timeout, error 600, browser headers, cookie write-back, the `me-v2` call (mutation-checked)                                                                                                                                                                                                                                                                                           |
| `unit/zalo-qr-login.test.js`                                                                                                                          | the official QR login against the fake id.zalo.me: the calls and forms in order (an account with a trusted device matches the expected login sequence whole: the second QR, the poll on its code, the proof as `bundle`), the identity kept, relinked and cleared, headers, long polls, events, decline, retry, expiry, abort, the redirect chain and its cookie, and the `ZALO_QR_FLOW` switch (mutation-checked)                                                                                                                                                                                                                |
| `unit/trust-wasm.test.js`                                                                                                                             | finding the trusted-device module the login page names, and its calls (keys, the linking QR text, the module's own errors) on the real module when `ZALO_TRUST_WASM` points at a copy of it; skipped, and saying so, without one                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/qr-image-trust-store.test.js`                                                                                                                   | the second QR as a PNG (exactly the modules a QR encoder makes, quiet zone, the page's error correction) and the device identity kept between logins (round trip as bytes, 0600, other master or account, damaged file, clear)                                                                                                                                                                                                                                                                                                                                                                                                    |
| `unit/qr-page.test.js`                                                                                                                                | the QR login page: what it serves with or without a query, the status that follows the login (which QR, who scanned), the process not held open by a connected tab, English and Vietnamese with the same sentences, nothing fetched from elsewhere, and a hostile name staying data                                                                                                                                                                                                                                                                                                                                               |
| `unit/sync-v2-channel.test.js`                                                                                                                        | the sync request channel on the fake Zalo's real socket: the 590 in the official shape, one reqId counter, ussidx from 0, the ack retry rules (1 s, 2 s, 211 and timeouts not retried, a closed socket reported as such), the release with its reason and ack wait, the late release, sessions written down and released as outdated by the next run (mutation-checked) Also: a session is released once however many callers ask, and a release that was not acknowledged can be tried again.                                                                                                                                    |
| `unit/sync-v2-download.test.js`                                                                                                                       | the batch downloads: two at a time, 60 s, three retries a second apart, typed failures, started when announced and joined when asked for, forgotten once taken                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `unit/sync-v2-gid-retry.test.js`                                                                                                                      | the two retries (0.5 s, 1.5 s) of a failed gid/decrypt batch, and no retry for a rate limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/sync-v2-ranges.test.js`                                                                                                                         | what a restore still has to ask for: skip what is settled, continue incrementally, ask in full, drop orphans, how a partition stands after its session; and the sync_ranges table                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/sync-v2-restore-flow.test.js`                                                                                                                   | the whole restore against the fake phone (tests/helpers/fake-zalo/phone.js): acks and ack pacing, release reasons, counters, leftovers, downloads, a decline, 211, the ranges (skip, incremental, full resync, one retry, resume, orphans, a partial run recording no success, a stop through an AbortSignal: before the first request, while the phone has not answered, between shards) ; every session, the retry round's too, is released at the end of the run, once each, a failed one as failed (mutation-checked)                                                                                                         |
| `unit/sync-v2-zalo-lifecycle.test.js`                                                                                                                 | the restore's socket and sessions as Zalo runs them: nothing sent before the hello and then one ping, one ping per interval, a pause before a reconnect, the dead socket's sessions released with reason 3 before any request with `ussidx` counted again (after a drop in a wave and in the conversation round), every session held until the run is stored and released in one burst, at most thirty sessions requested ahead of the ones stored, a session the phone left incomplete and idle failed alone and asked again at the end, and the minute-by-minute note of what a waited-for session lacks (all mutation-checked) |
| `unit/sync-v2-speed.test.js`                                                                                                                          | a restore as fast as Zalo's, against the fake phone: up to N sessions consumed at once (slow decrypts in worker threads, timed one at a time against four), text stored without waiting for a slow getUserInfo and the names filled in after, the recent round first at priority 0 (10 x 100, counted once, settling nothing), the releases in one burst at the end and on a cancel with one more try for an unanswered one, and worker decode equal to main-thread decode on fixtures                                                                                                                                            |
| `unit/queue-verify.test.js`                                                                                                                           | the 532 queue acks on a hand-driven clock: when one goes out (30 s, max_msg_verify + 2, per queue, 50 ids a frame), what it carries, the server's answers (0, 1, -1), the retries, a closed socket, a new connection                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/control-queue.test.js`                                                                                                                          | the 601 controls sorted by what they are (handled or not) and the control queues' cursors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/zalo-pulls.test.js`                                                                                                                             | the shared request counter, the queue pulls with `reqId`, the connect-time request builders, the paged action list, and the listener's old-message and old-reaction pulls                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/logout-official.test.js`                                                                                                                        | the default logout against the fake Zalo: the six official calls in order with their forms and encrypted parameters, script versus navigation headers, a failing step not stopping the rest, only known hosts' `setsid` URLs followed, the saved-login probe (refused, still valid, unverified), what is claimed, `--keep-session` (mutation-checked)                                                                                                                                                                                                                                                                             |
| `unit/zalo-upkeep.test.js`                                                                                                                            | the hourly settings refresh and the keepalive that exists only when the server asks, on a hand-driven clock: idle stop, restart on a request, failures swallowed Also: the settings are asked for again at once when a keepalive answers a new `config_vesion`.                                                                                                                                                                                                                                                                                                                                                                   |
| `unit/zalo-errors.test.js`                                                                                                                            | the error-number tables: every server code Zalo acts on and what to do about it, the numbers behind socket errors, close codes and retry keys, and the exit codes of a daemon that must not be restarted blindly                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/zalo-retry.test.js`                                                                                                                             | the retry engine's arithmetic: the server's per-key table, endpoint rotation, the never-ending Fibonacci round 2, the noise and the week of error history that spread delays, and a key the server never described (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/zalo-maintenance.test.js`                                                                                                                       | the maintenance gate and the retry history's file: what each answer means, the two numbers the question carries (from the session's `dr_config`), the wait, damaged or missing history files                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/zalo-socket.test.js`                                                                                                                            | the socket supervisor on the engine's real listener against the fake Zalo's WebSocket: dead-socket detection, the close-code policy, retry and rotation, the terminal kick, maintenance, sleep and wake, stopping (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/zalo-kickout.test.js`                                                                                                                           | asking Zalo why a session ended, through the real request path: the viewer key and `enk` the login kept, both ciphers, no call without both keys (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `unit/socket-host.test.js`                                                                                                                            | what a daemon does around its supervised socket, with a scripted supervisor: kicked, refused, stuck, maintenance, the paced and bounded logins, the exit codes, the systemd unit's matching directive                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/interrupt.test.js`                                                                                                                              | Ctrl+C for a long run: the first press aborts the run's signal, the second leaves with 130, the handler is gone when the run is; and what `sync` says about a cancelled restore (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unit/vn-text.test.js`                                                                                                                                | the Vietnamese fold search uses (the same fold Zalo uses): every vowel and mark, `đ`, composed and decomposed forms, what is left alone, the position map, the 100-character keyword (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unit/search.test.js`                                                                                                                                 | the folded text kept by every message writer, the one-way backfill, the full-text index (built in slices, resumed, kept current by triggers, equal to the scan), paging, exact mode, tabs, context, previews and the coverage note (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/date-range.test.js`                                                                                                                             | the date options of search: periods (`7d`, `3m`) and dates as whole-day bounds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cli/msg-search.test.js`                                                                                                                              | `msg search` as the binary: local only (no login), accent-insensitive, `--exact`, filters, cursor, context, readable output, refusals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unit/reads.test.js`                                                                                                                                  | every read of the read-only table at the wire: host, path, GET or POST and the JSON encrypted into `params`, written out from Zalo's API, plain replies and the accepted 1001, refusals before any request, and that the table names no state change (mutation-checked)                                                                                                                                                                                                                                                                                                                                                           |
| `unit/read-command.test.js`                                                                                                                           | `read run`'s arguments: a Zalo id stays a string, numbers and json are typed by what the read declares, malformed input is refused; `list` skips the login and `run` does not (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `cli/read.test.js`                                                                                                                                    | `read` as the binary: the list as JSON and `--verified`, and the refusals (unknown read, bad argument, bad JSON) with a message and a failing exit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `unit/writes.test.js`                                                                                                                                 | every write of the state-changing table at the wire (host, path, GET or POST, the JSON encrypted into `params`, written out from Zalo's API), ids sent as strings, the dry run that sends nothing, refusals before any request, that every write has a risk and none claims a live answer, and that no write is also a read (mutation-checked)                                                                                                                                                                                                                                                                                    |
| `unit/write-command.test.js`                                                                                                                          | `write run`'s arguments (booleans, ids kept strings, numbers, json) and its guards: `list` skips the login, `run` does not, and both `--dry-run` and `--yes` exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `cli/write.test.js`                                                                                                                                   | `write` as the binary: the list as JSON with its risk, `--risk`, and that a call is refused without `--yes` (exit 1, naming `--dry-run` and `--yes`), plus the refusals (unknown write, bad argument, bad JSON, bad boolean)                                                                                                                                                                                                                                                                                                                                                                                                      |
| `helpers/web-call.js`                                                                                                                                 | the stand-in for a logged-in session that the tests of the reads and writes tables share: requests land in a list through the engine's HTTP seam, so the wire is what is asserted                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/zcloud-queue.test.js`                                                                                                                           | the zCloud queue applied to the index as Zalo applies it: adds, removes by key, cleared conversations, resets that spare the self chat, temp and duplicate entries, the saved place after every page, the full walk's sweep (and that an unfinished one deletes nothing), `sync-cloud`'s resume, the item's key fields (mutation-checked)                                                                                                                                                                                                                                                                                         |
| `unit/account-status.test.js`                                                                                                                         | the account status report (`account status`): the plan numbers and tier names, the zBusiness limits read from the server's table, the subscription reduced (no ids, no price), a paid account, a free one, the grace and unknown plans, and a read that fails costing only its own part; every network call replaced, the secrets of the real answers present in the fixtures to show they are not carried (mutation-checked)                                                                                                                                                                                                     |
| `unit/confidential-terms.test.js`                                                                                                                     | no tracked file holds a confidential term, read from the gitignored list `.agents/confidential-terms.txt` (or `ZALO_CONFIDENTIAL_TERMS`): whole words in any case, a failure naming the file and the term's number and never the term; skipped, saying so, without the list                                                                                                                                                                                                                                                                                                                                                       |
| `unit/rule-files.test.js`                                                                                                                             | `CLAUDE.md` is a byte-identical copy of `AGENTS.md`, both under 40,000 characters (where Claude Code warns), and `AGENTS.md` names exactly the MCP tools `mcp-tools.js` registers (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/cloud-verify.test.js`                                                                                                                           | what a daemon does on cmd 621: no first walk, nothing when current, once in 30 minutes, never beside another stage, a bounded walk from the saved place, forced fields ignored, and that `listen` and `mcp start` both wire it (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/control-replay.test.js`                                                                                                                         | the control events missed while away are replayed on connect: pulled from the saved cursor (never without one), handed to the listener as a 601 push (also on the engine's real listener), nothing acknowledged, the server's drops named                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/unknown-acts.test.js`                                                                                                                           | the control actions nobody handles are named once in `unknown-acts.json` (key names only, never values), counts written back at most a minute apart, bounded, never throwing into the socket, and that `listen` and `mcp start` both attach it (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/proxy-fetch.test.js`                                                                                                                            | a request through a proxy goes through undici's own fetch (the global one with a package dispatcher fails every request: every proxied account could not log in)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `unit/restore-via-daemon.test.js`                                                                                                                     | Ctrl+C during a restore that runs on a daemon's socket asks the daemon to cancel (`POST /sync/cancel`); a second press quits at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unit/session-expiry.test.js`                                                                                                                         | the end of the saved login from `creation + max-age` (never a cookie value), its wording, the health warning and metric, and that `listen` and `mcp start` both report it                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/session-notice.test.js`                                                                                                                         | the `session_expiring` event: once per threshold (14, 7, 3, 1 days, ended), not again after a restart (the account folder's marker), again after a new login; ids and dates only; and that `listen` and `mcp start` both start the watch                                                                                                                                                                                                                                                                                                                                                                                          |
| `unit/voice-text.test.js`                                                                                                                             | a transcribed voice message is kept when its control push arrives (pieces joined, bounded, never in the log), the local read `voice-transcript`, and that `listen` and `mcp start` both record it                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unit/sync-v2-zcloud-signin.test.js`                                                                                                                  | zCloud requests checked against the expected wire format (cipher, headers, params, viewer key), the retry rules (112, dropped connection, bad data, 4xx/5xx and the next domain, -201 at once), download URL batching and reuse, the read-only boot reads                                                                                                                                                                                                                                                                                                                                                                         |
| `unit/auto-sync.test.js`                                                                                                                              | auto sync after a QR login: which `transfer_after_login` key is used (web only, with a key, the latest, not too old, malformed controls), and the path from a fresh socket to a restore whose conversation request alone carries the key; nothing is started without a key (mutation-checked)                                                                                                                                                                                                                                                                                                                                     |
| `unit/db-client-id-lookup.test.js`                                                                                                                    | the lookup of a message by its sender's client id: scoped and unscoped, newest wins, a row whose raw_data is not JSON, and 40,000 rows of one thread looked up thousands of times in seconds (it took 190 ms per lookup before the index; mutation-checked)                                                                                                                                                                                                                                                                                                                                                                       |
| `unit/socket-host-live.test.js`                                                                                                                       | the same host on the real stack: a kick ends the daemon with no second socket, a refused session moves to a new login and socket, a socket that cannot authenticate gets a fresh login                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `unit/sync-v2-transfer.test.js`                                                                                                                       | the phone's status table (only 4 and 5 confirm; 6 to 10 end the sync), how one session reads its controls, completion by index set, per-scope failures, the failure budget, and the real frames of a declined, completed and waiting sync (mutation-checked)                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/sync-cipher.test.js`                                                                                                                            | the engine's own restore decryptor: known-answer vectors made from test keys only (a metadata chunk and a message chunk, same plaintexts and session record byte for byte), round trips, a flipped byte refused (signature or tag), and the per-chunk fallback to the downloaded module with each side counted                                                                                                                                                                                                                                                                                                                    |
| `unit/sync-v2-own-codecs.test.js`                                                                                                                     | the engine's own protobuf schema and wasm loader: the decoder's `toObject()` shape for every field type, unknown fields skipped, the interface check of a downloaded module, and how `ZALO_SYNC_CODECS` (`own`, `wasm`, `zalo`) picks between ours and the downloaded ones (hand-written bytes only)                                                                                                                                                                                                                                                                                                                              |
| `unit/sync-v2-assets.test.js`                                                                                                                         | the restore's decryption assets: fetched once per build into the host-wide `sync-assets/` cache, cut out by module id or by content after a re-bundle, and the newest complete cached build used when the page, a download or the extraction fails (hand-written stand-ins, no network)                                                                                                                                                                                                                                                                                                                                           |
| `unit/web-version.test.js`                                                                                                                            | the protocol version read from Zalo's chat page and kept in `zalo-web-version.json`: at most every 6 h, never below the built-in version, off with `ZALO_API_VERSION_AUTO=0` (fake pages only)                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `unit/after-login-cloud-key.test.js`                                                                                                                  | the zCloud key a running daemon fetches on its own: at each handshake while none is stored and the account wants one, on the plan events, never again after a phone refusal until a plan event or a manual request, and `cloud key setup` beside the daemon (its `cloud-key` stage)                                                                                                                                                                                                                                                                                                                                               |
| `unit/sync-*.test.js`, `unit/live-store`, `unit/daemon-channel`, `unit/msg-forward`, `unit/send-client-id`, `unit/quote-sender`, `unit/mcp-normalize` | the sync-v2 / daemon / live-capture suites, added alongside that surface. Sixteen files not individually described here — read the docblock at the top of each; they are written to be read in that order                                                                                                                                                                                                                                                                                                                                                                                                                         |

#### Added for 3.0

Grouped by area; each file's header comment says what would turn it red.

| Area                         | Files                                                                                                                                                                                                         | Covers                                                                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Own engine, wire format      | `unit/wire-*.test.js`, `unit/kernel-*.test.js`, `unit/listener-frames`, `unit/listener-own`, `unit/api-call-shapes`, `unit/people-call-sites`, `unit/protocol-version`, `unit/split-message`                  | every request against the expected wire format (`helpers/wire-diff/`), the kernel's cipher, cookies, HTTP and endpoint runner, the socket frames and listener, each session call's shape, the announced client version, the split of a long text   |
| Encryption at rest           | `unit/keystore`, `unit/db-encryption`, `unit/db-rekey`, `unit/sqlite-driver`, `unit/media-seal`, `unit/row-mac`, `unit/daemon-loop-budget`, `cli/account-security`                                            | sealed files and every key provider (faked), the one-way migration of a 2.x `zalo.db` (and a crash at each step), rekey, the SQLCipher driver, the media container, the row MAC triggers, the background media sealing handing the event loop back |
| `db` group, export           | `unit/db-tools`, `unit/export-crypt`, `unit/admin-export`, `cli/db`, `cli/db-hidden`, `cli/db-purge`, `unit/fleet-export`                                                                                     | read-only `db query`, encrypted and plaintext copies, `db verify`, `db usage` / `db purge`, hidden chats removed without the PIN, the password-encrypted export file, the CRM export job, the hidden-access grant and the download link            |
| Storage quotas               | `unit/storage-quota`, `unit/fleet-purge`, `unit/media-purge`                                                                                                                                                  | the quota clock (`warn`, `over`, `grace_ending`, `purged`, `ok`), the purge order, retention rules, `fleet purge` beside running and stopped daemons                                                                                               |
| Runtime policy, admin API    | `unit/policy-store`, `unit/policy-users`, `unit/admin-api`, `cli/policy`                                                                                                                                      | schema, revisions and `If-Match`, sealed files and file drops, restart-only keys, users and membership (`409 MEMBERSHIP`), the always-on cap, the admin credential (an agent token refused)                                                        |
| On-demand presence           | `unit/presence`, `unit/presence-park`, `unit/presence-leases`, `unit/daemon-presence`, `unit/account-state`, `unit/kick-marker`, `cli/presence`                                                               | park/wake on a fake clock, hysteresis, planned `idle` gaps, CRM leases, `WARMING` / `YIELDED` / `SIGNED_OUT`, `account_state` events, `/ready` while parked, the kick marker                                                                       |
| Fleet                        | `unit/fleet-controller`, `unit/fleet-qr`, `unit/config-samples`, `cli/fleet`, `cli/fleet-logout-remove`                                                                                                       | `fleet serve` routes and supervisors, the QR add flow, logout and removal through the real commands on the fake Zalo, the generated VPS files and the five use-case sample sets                                                                    |
| Approvals, links, public URL | `unit/confirm-guard`, `unit/approval-delivery`, `unit/secure-page`, `unit/public-url`, `unit/media-deliver`, `unit/media-route`, `cli/confirm-guard`, `cli/msg-media`                                         | the confirmation guard on both surfaces, approve pages and where their links go, the one-time secure page, `publicUrl`, media delivery modes and `/zalo/media/<token>`                                                                             |
| Hidden chats                 | `unit/hidden-chats`, `unit/hidden-conversations-view`, `unit/mcp-hidden-chats`, `cli/hidden-chats-cli`, `cli/hidden-filters-cli`                                                                              | the `hiddenChats` policy on every list, search, history and event, the PIN flow and its lockout, no PIN hash handed out                                                                                                                            |
| Names                        | `unit/contact-names`, `unit/current-user-names`, `unit/stored-names`, `unit/thread-name-cache`                                                                                                                | alias first everywhere, the daemon's alias snapshot, the `alias` and `profile` controls                                                                                                                                                            |
| Group exit                   | `unit/group-exit`                                                                                                                                                                                             | the purge on leave, removal, block or disband, `groups.onLeave: "keep"`, the delete marker, `group_gone`                                                                                                                                           |
| Offline queue, login         | `unit/device-since`, `unit/auto-sync`, `unit/qr-login-flow`, `unit/self-heal`, `unit/self-heal-wiring`, `unit/control-events`, `unit/trusted-device-logout`, `unit/logout-production`, `unit/account-devices` | coverage never spanning a device change, the device id kept on a QR re-login, the sync tick, overflow repair from the group cloud, expired QR codes, the controls from other devices                                                               |
| MCP contract                 | `unit/mcp-naming`, `unit/mcp-cli-parity`, `unit/mcp-descriptions`, `unit/mcp-action-tools`, `unit/mcp-send-*`, `unit/mcp-reply-to`, `unit/mcp-undo-event`, `unit/message-buffer`, `unit/notifier`             | one name per concept, an MCP action for every personal command, tool descriptions, send kinds and warnings, `replyTo`, recall events, the buffer's cursors                                                                                         |
| History                      | `unit/history-*`, `unit/group-history*`, `unit/msg-send-writes-nothing`                                                                                                                                       | insert-if-absent fetches, the daemon as the only writer beside a daemon, history by period, `msg send` storing nothing                                                                                                                             |
| Docs and repo rules          | `unit/docs-contract`, `unit/no-real-ids`, `unit/rule-files`                                                                                                                                                   | the counts the docs quote, no real ids in a tracked file, the four rule files identical and under 24,000 bytes                                                                                                                                     |

`cli/surface.test.js` is the machine-checkable twin of the command reference,
`skills/zalo-cli/references/` (one file per command group). When a subcommand is
added, renamed or removed, it fails until the manifest is updated, and until the
group's reference file has a row for it — the cue to update the docs in
[AGENTS.md](../AGENTS.md) §10 too.

`evals/eval-scenarios.md` holds the behavior and security scenarios for an agent
using the `zalo-cli` skill, run by hand by maintainers (no test file reads it).

---

## Live E2E suite

### Safety model

Three independent mechanisms, because the destructive tiers really are
destructive:

**1. An allowlist, not a denylist, decides what may be written to.**
`tests/targets.json` names exactly one disposable group and one disposable DM.
Every write helper in `helpers/live.js` calls `assertDisposable(threadId)`
first, which throws _before_ the network call if the id isn't blessed.

**2. A denylist for near-miss ids.** The account under test has a real group
whose name differs from the disposable one by a four-character suffix
("Việc riêng" vs "Việc riêng - AI test"). Name-based resolution is exactly the
sort of thing that quietly picks the wrong one, so the precious id is named
outright and checked first. An id appearing in both lists fails the whole run.

**4. The session is confirmed before any tier writes.** `assertDisposable()`
guards thread ids and is blind to _identity_, and tiers 5c–5e are not
thread-scoped at all — so `gate()`, which only reads env flags and the shape
of `targets.json`, was the only thing between `--tier 5 --destructive` and a
`group disperse` on an account nobody had checked. Tiers 2–5 now call
`assertSession()` first (memoised, one round trip per run).

**3. Additive env gates.** A bare `npm test` cannot reach a network call; a
bare `npm run test:e2e` cannot end your session.

`run-e2e.js` **strips all three gate variables from the environment** it
passes down and then sets them from its own flags, so an ambient
`ZALO_TEST_END_SESSION=1` left over in a shell never reaches the real-logout
tier. An inherited value is discarded and named on stderr.

| Gate                        | Unlocks                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| `ZALO_TEST_LIVE=1`          | tiers 1–4                                                                                 |
| `+ ZALO_TEST_DESTRUCTIVE=1` | tier 5a–5d (conversation wipe, group disperse + recreate, history wipe, reversible purge) |
| `+ ZALO_TEST_END_SESSION=1` | tier 5e (real logout / purge — **requires a QR re-scan**)                                 |

`run-e2e.js` sets these for you based on its flags; you rarely set them by hand.

`sync-mobile --socket` needs no phone at all, and runs in tier 3 under plain
`ZALO_TEST_LIVE=1`. It must keep the flag: the phone-backed restore is now
`sync-mobile`'s default, so a bare invocation in that tier would wake the
owner's phone and wait for a human to tap.

**`sync-mobile --transfer` has no automated coverage at any tier**, and that is
deliberate. It is the one command whose whole purpose is to wake the owner's
phone and wait for a human to tap "ĐỒNG BỘ NGAY" — there is nothing a test
harness can assert without a person holding the device, and an unattended run
just leaves an unanswered prompt. It lives in the [manual
checklist](#sync) instead. What _is_ automated:

| Layer                               | Covers                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `tests/cli/surface.test.js`         | that `--transfer` is registered at all (`FLAG_CONTRACT["sync-mobile"]`)                                 |
| `tests/unit/sync-v2-decode.test.js` | the pure decode chain — `splitChunks()` length-framing, `decodeFrame()` across all four `encrypt` modes |
| `tests/unit/sync-freshness.test.js` | the debounce that stops `--transfer` re-pinging the phone                                               |

The socket backfill logic itself is covered against a fake listener in
`tests/unit/sync-backfill.test.js`.

> **Known gap.** `tests/cli/validation.test.js` has offline guards for `--force`
> (boolean-flag parsing, unknown-flag rejection, the no-account exit) but
> **none for `--transfer`**. Nothing offline asserts that `sync-mobile --transfer`
> stops at the account guard before opening a socket, or that `--transfer --force`
> parses as two flags rather than `--transfer` swallowing the next argument. Those
> are cheap to add and belong next to the existing flag validation cases.

### Setup

```bash
cp tests/targets.example.json tests/targets.json
# then edit tests/targets.json
```

`targets.json` is gitignored. It must name:

- `home` — the throwaway config directory the live suite is allowed to drive
  (this is what `USERPROFILE`/`HOME` are set to for every CLI subprocess).
  **Required, and validated**: a missing key, a path that does not exist, or
  your real home directory all refuse the run outright, so the destructive
  tiers can never fall back to your own account.
- `accountOwnId` — the account the suite expects to be logged in as. A
  mismatch aborts before anything is written: tier 1 probes it, and tiers
  2–5 each call `assertSession()` in a `before()` hook, so a `--tier 5` run
  cannot disperse a group without first confirming whose account it is on.
- `disposable.group` — `threadId`, `name`, and `memberIds`. The name is
  asserted in tier 1 (drift means the file is stale, so stop), and both name
  and members are used to **recreate** the group after the tier-5 disperse.
- `disposable.dm` — a real friend thread. Note that self-chat does _not_
  work: Zalo rejects `msg send <ownId>` with `Tham số không hợp lệ`, so the
  DM target has to be someone else.
- `denylist` — ids that must never be written to, whatever else happens.

### Running

```bash
npm run test:e2e                          # tiers 1–4 (default)
node tests/run-e2e.js --tier 1            # a single tier
node tests/run-e2e.js --through 3         # tiers 1–3
node tests/run-e2e.js --destructive       # tiers 1–5d
node tests/run-e2e.js --end-session       # tiers 1–5e  ⚠ QR re-scan needed
node tests/run-e2e.js --keep-going        # don't stop at the first failing tier
```

Any other argument stops the runner with exit 2 before it reads `targets.json`, and
`--help` prints the usage. Without that check an unknown flag was ignored and the run
fell through to the no-flag default, tiers 1–4, which send to real chats.

`run-e2e.js` runs each tier file in **its own process, sequentially**. That is
not a style choice:

- The tiers are strictly ordered — tier 4 deletes what tier 2 created.
- **Zalo permits one WebSocket per account.** Two concurrent `msg history`
  calls would knock each other off with close code 3000. `node --test` runs
  files in parallel by default, which would break both invariants.

A failing tier stops the run before the next one can destroy anything, unless
you pass `--keep-going`.

### Tier order, and why it is what it is

The ordering is the whole safety design. Each tier can only damage what the
tiers before it already proved healthy.

**Tier 1 — read-only.** Nothing mutates. Runs first so a dead credential, the
wrong account, or a drifted target id fails the run before anything has been
created or destroyed. It asserts the group's _name_ matches `targets.json`,
which is the tripwire for a stale config pointing at someone else's group.
`tier1-web-reads.test.js` (also tier 1) asks a live account every read of the read table
(`src/zalo/reads.js`, 48 reads) and fails for a read that no longer answers: how the personal todos and the
media-store lists, which had stopped answering, would have been caught the day Zalo retired them.

**Tier 2 — send & create.** Adds only: messages, polls, reminders, a group
note, a quick message, an auto-reply rule, a catalog. Nearly every created
id is recorded in `tests/.artifacts.json` for tier 4 to clean up — the
exceptions are **polls and the pinned group note, which no command in the
product can delete**. The engine exposes `createPoll` / `lockPoll` / `vote` /
`unvote` / `share` / `addOptions` / `getPollDetail` and no delete, and
`group` has `note-create` / `note-edit` and no delete. Tier 4 therefore
_locks_ the polls it finds (the same end state tier 3 settles for) and the
only thing that truly removes them is tier 5b's disperse-and-recreate.
Running tier 2
without tier 4 deliberately leaves visible artifacts — a half-run should be
obvious, not silent.

Tier 2 also **sweeps leftovers before it creates**: quick-message keywords
must be unique per account and catalogs count against a cap, so an aborted
run would otherwise poison the next one. Keywords are per-run unique
(`e2e<base36 timestamp>`).

DM volume is kept deliberately low — the DM target is a real person, so only
the messages needed to exercise the 1:1 path are sent, and tier 4 recalls all
of them.

**Tier 3 — mutate & restore.** Each test changes state and puts it back, with
the restore in that test's own `after()` rather than at the end of the file,
so aborting mid-tier leaves the least possible drift. Per-conversation toggles
come before group-level settings, so a failure in a toggle cannot leave the
group in a state that blocks its own cleanup.

**Tier 4 — delete & wipe.** Ordered internally:

1. message deletes (`delete`, `undo`) — need the messages to still exist
2. account-artifact deletes — independent of messages
3. local cache — independent of the server

The two message deletes are **different operations** and both are asserted:
`msg delete` removes a message from your own view only
(`deleteMessage(dest, onlyMe=true)`), while `msg undo` recalls it for everyone
(what the phone app calls "Thu hồi"). Both need the message's `cliMsgId`,
which is client-generated and cannot be derived from the `msgId` — but only
`msg undo` needs it supplied: both commands fall back to
`cachedMessageById()` when `-c` is omitted, which is how an ATTACHMENT gets
recalled at all. Every send returns the `cliMsgId` it put on the wire,
attachments included, and tier 2 also forces a history fetch so the row
reaches `zalo.db`.

Step 2 also **locks** every poll the ledger holds. Locking is not deletion;
it is the only closure the product has (see the cleanup note above), so a
tier-4 run leaves polls closed but present.

`conv delete` is not in tier 4: wiping a conversation destroys history with no
undo, and tier 4 runs on a bare `npm run test:e2e`, behind the same
`ZALO_TEST_LIVE=1` gate that unlocks read-only tier 1. It runs in tier 5a.

**Tier 5 — irreversible.** Split by how hard each step is to come back from:

- **5a** `conv delete` — permanently wipes a thread's history, for the group
  and the DM. First within tier 5 because it costs messages, not the group.
  The tier then asserts the thread survived: same name, same members, still
  writable, and a second delete is idempotent.
- **5b** `group disperse` → **immediately recreate** with the same name and
  members, then write the new id back into `targets.json`. The old group id
  dies forever; the group itself is restored. If disperse succeeds but
  recreation fails, the tier prints a loud `MANUAL ACTION REQUIRED` notice.
- **5c** `logout --no-remote --delete-history` — wipes `zalo.db`, `media/`
  **and the saved credentials**, then asserts nothing auto-logs-in. Backed up
  and restored like 5d, so no QR re-scan.
- **5d** `logout --no-remote --purge` — exercises the **entire** purge
  filesystem path (credential deletion, account-dir wipe, registry drop) while
  leaving the _server_ session valid, because `--no-remote` skips the server
  call. The suite backs the credential up first and restores it after, then
  asserts the session is actually back. This proves the purge code works
  **without costing a QR re-scan** — which is why it is separate from 5e.
- **5e** real `logout` then `logout --purge` — runs the server logout and
  deletes the credentials. **Nothing restores this**; you must scan a QR code
  on your phone. Behind its own gate, last.

Every `logout` deletes the saved credentials, so none of them is safe outside
tier 5's backup. `logout --keep-session` ends only this device's session _key_:
with the credentials kept, the next command logs straight back in, and the phone
keeps listing the web session as signed in. The default `logout` makes Zalo's six
sign-out calls and then tries the saved login once; tier 5e checks that it is
refused. Tier 4 does not log out.

### Transient failures

Zalo's unofficial endpoints intermittently answer 404/5xx or drop a
connection. Tier 1 routes its reads through `retryRead()`, which retries up to
3 times on a transient-looking error only. A genuinely retired endpoint fails
every attempt, so real breakage is never masked. **Writes are never retried** —
a retried send delivers the message twice.

### Known issues

Live behaviour that is wrong or unavailable for reasons outside this code.
Each is a `todo` plus a characterization test, per **Marking a defect rather
than a failure** below. Confirmed against the live account on 2026-09-29.

| What            | Symptom                           | Why it is not a failure here                                                                                 |
| --------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `friend online` | HTTP 404                          | Zalo retired the route. CLI surface is fine.                                                                 |
| `friend close`  | HTTP 404                          | Same.                                                                                                        |
| `group history` | HTTP 404 on `getGroupChatHistory` | Same. `msg history` falls back to the socket.                                                                |
| `sync-cloud`    | `Invalid CloudViewerKey`          | zCloud appears not to be enabled on this account. The CLI reports it cleanly and names both possible causes. |
| `msg send-bank` | send returns an empty body        | Zalo answers with no payload, so there is no msgId to record — see the bank-card section above.              |

Promote an entry the moment its characterization test fails: that is the
signal the behaviour changed.

### Response shapes vary — clean up by name, not just by id

Create endpoints do not agree on where they put the new id. `catalog create`
answers `{item: {id, …}}`, not a bare `{id}`; polls use `poll_id`; reminders
vary. A tier-2 test that reads only `r.data.id` records nothing, silently
orphaning the artifact.

That is not hypothetical: an untracked catalog survived a run, and because
catalogs count against a Zalo-side cap, the leftover made the **next** run's
`catalog create` fail with `Lỗi không xác định`. Two defenses, both worth
keeping when you add a new artifact type:

- tier 2 **sweeps stale `[e2e]`-named artifacts before it creates**, so an
  aborted run cannot poison the next one;
- tier 4 **sweeps by name as a backstop**, so cleanup does not depend on
  having parsed any particular response shape correctly.

Anything unique-per-account — quick-message keywords especially — gets a
per-run unique value (`e2e<base36 timestamp>`) rather than a fixed string.

### Recalling anything you sent needs its `cliMsgId`

`msg undo` and `msg delete` both refuse to run without a `cliMsgId`, and
`cliMsgId` is client-generated — nothing derives it from a `msgId`. For a
plain text send the CLI reported it; for an **attachment** it once did not, so
tier 4 finished a run with 24 images and files it had sent itself and could
not clean up.

Two things fixed that, and both have to hold:

- every send returns the client id it put on the wire as `cliMsgId`,
  attachments included (`src/zalo/api/messages.js`, `src/zalo/api/upload.js`).
  For a single jpg/jpeg/png/webp the caption folds into the attachment, so the
  attachment's own reply is the only place the id can come from.
- `msg send-image` / `msg send-file --json` surface them as `sent: [{msgId,
cliMsgId}]`, which is what `rememberSent()` in tier 2 writes to the ledger.

### Cleanup has exactly one chance

Zalo's recall window closes. Four `[e2e]` artifacts left in the DM target on
2026-09-21 — two PDFs, a photo and a reminder card — could not be recalled on
2026-09-29: every one answered `Lỗi không xác định`, while a message sent
minutes earlier in the same thread recalled cleanly. Their `cliMsgId` was
present in the cache the whole time, so this is a server-side time limit, not
a missing id.

The consequence is that **tier 4 cannot be deferred**. A run that sends to the
DM and does not reach tier 4 leaves debris in a real person's chat
permanently; `msg delete` would only hide it from our side, which is worse.
`tests/run-e2e.js` prints `MANUAL CLEANUP REQUIRED` when the ledger survives a
run that skipped tier 4 — treat it as urgent, not advisory.

### One send type still cannot be tracked: bank cards

`msg send-bank` is the exception. Zalo answers the bank-card endpoint with an
empty body, so there is no `msgId` to record. The send still reports the
`cliMsgId` it put on the wire, but a recall needs the `msgId` too, so today a
bank card is invisible to the ledger and tier 4 cannot recall it.

Verified 2026-09-29: the message really is delivered, and a running `listen`
DOES see it (`chat.webcontent`, with both ids), so the ids exist — the `msgId`
just never comes back on the send. Recall works fine once you have them.

This is contained on purpose: tier 2 sends bank cards to the **group only**
(`-t 1`, `T.group.threadId`), never to the DM, so the one artifact type that
cannot be cleaned up can never land in a real person's chat. Tier 5a disperses
and recreates the group, which is what actually clears them. **Keep it that
way** — a bank-card test pointed at the DM would leave permanent debris.

### What a passing `undo` does and does not prove

Zalo's **group** recall endpoint keys on `msgId`: a wrong-but-plausible
`cliMsgIdUndo` still recalls the message, and still answers `{"status": 0}`.
An id shaped like a `msgId` rather than a timestamp is rejected outright. So
`status: 0` alone is not evidence that the right message went away — it was
returned for a deliberately wrong id in testing.

Ground truth is the server's own push: with `listen` running, a real recall
emits `{"event":"undo", "msgId": …, "applied":true}`, and a one-sided delete
emits `deleted_for_me`. Prefer that over the REST history, which can lag and
may not show messages sent minutes earlier.

The DM recall endpoint is a different URL (`/api/message/undo`) and may well
validate the id. It is deliberately **untested** — the only DM target is a real
person's chat, and attachments are never sent there.

---

## Writing tests — contributor guide

### Framework

Node's built-in runner (`node:test` + `node:assert/strict`). No external
framework.

```js
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
```

### Where a new test goes

| Kind                                | Location                                                      |
| ----------------------------------- | ------------------------------------------------------------- |
| Pure logic / filesystem, no session | `tests/unit/<module>.test.js`                                 |
| Drives the binary, no session       | `tests/cli/`                                                  |
| Needs a live Zalo session           | `tests/e2e/tier<N>-*.test.js` — pick the tier by blast radius |
| A new module under `src/`           | `tests/unit/<module>.test.js` — never next to the module      |

### Picking a tier

Ask what a failure mid-test would leave behind:

- nothing → tier 1
- an artifact someone would notice → tier 2
- a changed setting → tier 3, and write the restore in that test's `after()`
- something deleted → tier 4
- something unrecoverable → tier 5, behind the right gate

### Test-ordering rules

- **Never** wrap a write in `retryRead()` — it would send twice.
- Put restores in the individual test's `after()`, not the file's.
- Anything that wipes history goes last within its tier.
- If a test creates something, record it in the `artifacts` ledger so tier 4
  can clean it up.
- **Restore to state you CAPTURED, never to an assumed default**, and assert
  the restore landed. `runCli()` never rejects, so a discarded restore result
  is a restore you are not doing.

### Write an assertion that can FAIL

The most expensive class of bug in this suite is not a missing test — it is
a test that passes no matter what the command does. Two CLI behaviors make
it easy to write one by accident:

- **API failures are caught and printed, not thrown.** Every handler is
  `try { … } catch (e) { error(e.message) }`, and `error()` writes
  `  ✗ <msg>`. So `assert.doesNotMatch(r.all, /at Command\.|Unhandled/)`
  — "it didn't crash" — is true for a command that fails on every single
  invocation. `msg delete` and `msg forward` were each broken for their
  entire lives behind exactly that assertion.
- **stdout is never empty.** The unofficial-API disclaimer goes to stdout in
  human mode, so `r.stdout.trim().length > 0` is a constant. A tier-3 helper
  combined both of these and silently covered 19 call sites with nothing.

So: assert `errorLineOf(r.stdout) === null` **and** `hasSuccess(r.stdout)`,
or use `runJson()` and assert `r.ok`. When a refusal is legitimate (`conv
hide` with no PIN set), allow _that specific message_ explicitly rather than
widening the success condition. And prefer asserting an observable
consequence — the option appears in `poll info`, the id lands in the ledger —
over asserting that the command merely ran.

### Marking a defect rather than a failure

When live behavior is wrong but the cause is upstream or out of scope, use a
`todo` plus a characterization test:

```js
it("does the right thing", { todo: "one-line reason" }, async () => {
    /* the assertion you WANT to pass */
});

it("CHARACTERIZATION: currently does the wrong thing", async () => {
    /* assert what actually happens today */
});
```

`todo` reports without failing CI. The characterization test fails the moment
the behavior changes, which is the prompt to promote the todo. Add a row to
**Known issues** above.

### Checking requests against the expected wire format (v3.0)

`tests/helpers/fake-zalo/` answers HTTP through `fetch` and runs a real WebSocket
server on 127.0.0.1, so the engine's own login, listener and socket layer talk
to it over real transports. `tests/helpers/replay/` compares
what our code sent with shapes written by hand in `replay/shapes.js`.

- A comparison between our code and the expected wire format is a pair: a **pin**
  that lists today's differences exactly (it fails when one appears or goes
  away), and a `todo` test that asserts the target. The phase that closes the
  gap deletes the pin and the `todo`.
- Shapes hold names and fixed values only: no ids, tokens, cookies or payloads.
- The fake plays plain frames (`encrypt: 0`); it does not play real downloads.

### Security rules for tests

- **Never** put real credentials, user ids, or phone numbers in committed
  test code. Real ids live only in gitignored `tests/targets.json`.
- **Always** import `helpers/sandbox.js` first in offline tests that touch
  config state, and assert `assertSandboxed(CONFIG_DIR)`.
- **Never** commit `tests/targets.json`, `tests/.artifacts.json`, or
  `tests/.credential-backup/` — all three are gitignored.

---

## Manual checklist

What the automated suites genuinely cannot cover: anything needing a phone, a
second machine, a proxy, or an OA app.

### Login and QR

- [ ] `zalo-agent login` — QR renders as terminal ASCII, scan works, credentials saved
- [ ] `zalo-agent login --proxy http://user:pass@host:port` — login via proxy
- [ ] `zalo-agent login --qr-url` — QR viewable at the localhost URL
- [ ] `zalo-agent login --qr-port 9999` — honors the custom port
- [ ] `zalo-agent login --credentials ./creds.json` — skips QR
- [ ] Scan then **decline** on the phone — reports "Login declined" within one long-poll round trip, not after the ~60s QR timeout
- [ ] Scan without confirming — shows the scanning account's name/avatar first
- [ ] Let the QR expire — reports expiry rather than hanging
- [ ] The phone's "Thiết bị" label matches the generated fingerprint (Chrome + the right OS)
- [ ] A second QR login of the same account on this machine — says `Device: the same device id`; the phone lists a new device entry and the older one is logged out; a message sent to the account while it was logged out still arrives by the offline queue after the re-login
- [ ] After `logout`, a QR login says `Device: a new device id` and the window before it stays a `new-device` gap with its `sync --from` command
- [ ] QR login with the phone's "sync messages to this device" box ticked — `login` restores at once with no tap (`login_auto_sync` `restored`); unticked — `declined` and the `sync --from` advice; `--no-sync` only reports; `--verbose` lists the control queues read

### Session exclusivity (needs two clients)

Zalo allows one web session per account and this CLI occupies it. Verified
2026-09-20. Cannot be automated — it needs a second real client and a QR scan.

- [ ] With the CLI logged in and NO listener running, sign into Zalo in a browser — the next CLI API call fails with `Đăng nhập thất bại`
- [ ] The failure message explains the cause and the trade-off, not just `Run: zalo-agent login`
- [ ] The credential file on disk is unchanged (same imei, same cookies) — revocation is server-side
- [ ] `zalo-agent login` afterwards restores the CLI **and** signs the browser session out
- [ ] The phone app keeps working throughout
- [ ] `status` still reports `loggedIn: true` against a revoked session — it is a local check, not a liveness probe; use `whoami`
- [ ] With `mcp start --http` running, a QR login into Zalo in a browser for the same account — the daemon emits `account_state` `signed_out`, stays up, and answers tools with `SIGNED_OUT`; with `ZALO_EXIT_ON_SIGNED_OUT=1` it exits 4 instead
- [ ] The phone and the Zalo desktop app stay logged in beside a running daemon throughout

### On-demand presence (needs a phone or a second client)

- [ ] `mcp start --http <port> -d` — after the start-up catch-up and `presence.idleTimeout` (5 min) `presence status` says `parked`; `/ready` is 200 and `fleet status` shows `idle`
- [ ] Send the account a message while parked, then call `zalo_get_messages` — the socket wakes, the message arrives with `catchUp: true`, and the webhook gets it then
- [ ] `presence.mode: "always-on"` (`policy set presence.mode always-on`) — the socket connects at once and never parks; the webhook fires in real time
- [ ] Start a second copy of the same login elsewhere — the on-demand daemon emits `account_state` `yielded`, tools answer `YIELDED`; close the other copy, `presence resume --yes` takes the account back; an always-on daemon exits 3 instead
- [ ] A CRM lease (`POST /zalo/presence/leases`) keeps the socket connected until it expires or is deleted

### At rest and group exit

- [ ] Copy of a 2.5.9 home (never the real one): the first 3.0 command seals the saved login, encrypts `zalo.db` (`sqlite3` then says `file is not a database`), and `account security status` lists everything sealed; `db query "select count(*) from messages"` answers
- [ ] Leave a disposable group from the phone — a `group_gone` event, the group gone from `conv recent`, and `msg history` for it empty; with `groups.onLeave: "keep"` it stays listed with `gone: true`
- [ ] Set an alias for a friend on the phone — within seconds the daemon logs `aliases: 1 changed` and the friend's next message carries the alias as `senderName`

### Multi-account and proxy

- [ ] `account login --proxy URL --name "Shop"` — adds a second account
- [ ] `account switch <ID>` — re-logs in with that account's proxy
- [ ] `account export -o ./creds.json --yes` — file created with 0600 perms (without `--yes`: nothing written, exit 2)
- [ ] Import that file on another machine — session works there
- [ ] `account remove <ID>` while a `listen` daemon holds the lock — refused, PID reported, credentials untouched
- [ ] Proxy passwords never appear in any output (always `***`)

### Listener

- [ ] `listen` — messages stream live; reconnects after a network drop
- [ ] `listen --events message,friend,group,reaction` — group/reaction events appear
- [ ] `listen --events read`, then open a disposable thread on the phone — a `read` event names that thread, and `conv_state.lastReadMsgId` moves; mark it unread on the phone — an `unread_mark` event
- [ ] `listen --webhook <url>` — one JSON POST per event; a dead webhook does not stall processing
- [ ] `listen --save ./logs` — one `<threadId>.jsonl` per thread
- [ ] A second `listen` for the same account is refused (`daemon.lock`)
- [ ] Kill `listen`, restart — the stale lock is reclaimed
- [ ] `--json listen` — one JSON object per line, pipes cleanly into `jq`
- [ ] Received media lands in `accounts/<ownId>/media/`, organized by thread

### Sync

- [ ] `sync-mobile` — backfills over the socket and reports a saved/total count
- [ ] `sync-mobile` twice in a row — the second run reports "Already synced … ago"
      and exits without opening a socket; `--force` overrides it
- [ ] `sync-mobile --transfer` — one phone confirm, then restores history into zalo.db with real thread names
- [ ] `sync-mobile` while `listen` is running — refuses, naming the lock
- [ ] `sync-mobile` while Zalo is open in a browser — reports the one-web-session rule
- [ ] Kill `listen`, wait >30s, send a message to a disposable thread, restart — the gap is recorded,
      and the self-heal brings the message back (`[catch-up]`) and resolves it; with `--no-self-heal`
      it stays pending, and the printed `sync --from <date>` is what closes it

### MCP server

- [ ] `mcp start` — stdio transport; logs on stderr only, stdout carries only JSON-RPC
- [ ] `zalo_get_messages` — `since` excludes already-seen messages
- [ ] `zalo_send_message` — returns `{success, msgId}` and actually delivers
- [ ] `zalo_list_threads` — unread counts match `zalo_get_messages`
- [ ] `zalo_search_threads` — finds a Vietnamese name with accents stripped
- [ ] `zalo_mark_read` — the cursor is global, not thread-scoped
- [ ] `zalo_get_history` — paginates via `lastMsgId`
- [ ] `zalo_view_media` — a photo comes back inline, a video as a link that plays and seeks, and `deliver: "tempfile"` gives a private copy on the server's machine; an uncached attachment is downloaded first
- [ ] `zalo_send_message` with `urgency: "urgent"` shows the Urgent badge in the app; `threadId: "me"` lands in My Documents
- [ ] `zalo_react` — the reaction appears on the message for the other side (Zalo answers success for a reaction it never shows, so look at the app)
- [ ] `zalo_undo` — your message is recalled for the other side too
- [ ] `zalo_get_group_members` — names match the app's member list, including members who never posted
- [ ] `zalo_list_conversations` — the order matches the app's recent list
- [ ] `zalo_coverage` — stop `mcp start` for a minute and restart it with `--no-self-heal`: the gap is listed; once the printed `sync --from` run completes, it counts as resolved
- [x] ~~`mcp start --http <port> --auth <token>` — requests without the bearer token are rejected~~
      — now automated in `tests/unit/security-surfaces.test.js`, along with a
      wrong token, a prefix of the right one, and the empty-string case where
      `--auth ""` starts an **unauthenticated** server while logging success
- [x] ~~`GET /health` — responds **without** a token~~ — automated there too
- [ ] `mcp start --http <port>` binds `127.0.0.1` only; `--host 0.0.0.0` makes it reachable
      (the _default_ is asserted offline; that a LAN bind is genuinely
      reachable from another host still needs a second machine)
- [ ] `--config <path>` — custom `limits`/`watchThreads` take effect
- [ ] With `notify.enabled` and `notify.thread` set, messages arriving while no client is connected produce a batched summary respecting `notify.cooldown`

### Official Account and ZBS

OA and ZBS use the official APIs — safe to test on a real OA.

- [ ] `oa init --app-id <ID> --secret <KEY> --skip-webhook` — non-interactive setup
- [ ] `oa init` — interactive wizard end to end (browser opens, also on Windows)
- [ ] `oa whoami` — name, id, verification, category, package
- [ ] `oa msg text <uid> "test"`, then `oa msg text <uid> "re" --quote <messageId>`
- [ ] `oa upload image ./photo.jpg` → `oa msg image <uid> --attachment-id <id>`; `oa msg image <uid> --file ./photo.jpg`
- [ ] `oa follower list --count 10` / `oa follower list --all` / `oa tag list`
- [ ] `oa follower update <uid> --alias test` — the alias shows in `oa follower info`
- [ ] `oa article create @article.json` — waits and prints the article id
- [ ] `oa listen -p 3000 -s <OA_SECRET_KEY>` — accepts a real event; rejects a bad `X-ZEvent-Signature` with 401
- [ ] `oa listen --path /zalo` — served at `/zalo`
- [ ] `oa refresh` — new access token; the old one stops working
- [ ] A call after the token expires (~25h) refreshes once and succeeds
- [ ] Multi-OA: `--oa-id shop1` / `shop2` stay separate
- [ ] A tier-gated API surfaces `-224` with its meaning
- [ ] `oa tag remove <tag>` without `--yes` exits 2 and sends nothing
- [ ] `zbs template list` / `zbs quota` / `zbs quality` — answer on an OA with ZBS enabled
- [ ] `zbs send <phone> <templateId> <data> --dev` — a development-mode send reaches an admin; `zbs status <msgId>`

### Cross-platform

- [ ] QR ASCII renders correctly in the terminal
- [ ] `~/.zalo-agent-cli/` is created automatically
- [ ] Unix: credential files and `accounts.json` are `0600`
      (the offline suite skips these assertions on Windows, where POSIX mode bits
      are not meaningful — they must be checked by hand on Linux/macOS)
