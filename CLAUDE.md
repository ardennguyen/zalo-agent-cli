# AGENTS.md — zalo-agent-cli Project Rules

Rules for any AI coding agent working in this repository (Claude Code/Cowork, Codex and any tool that reads `AGENTS.md`).

**This file is the instructor: it states rules, not reasons.** Every rule that has a story behind it — the incident that produced it, how to recover, the measured numbers, the lookup tables — lives in **[`docs/agent-notes.md`](docs/agent-notes.md)**, which is committed, has **no size limit**, and is read on demand. Read it when a rule here surprises you, when you are about to work around one, or when you need the detail a rule points at. It is where this file's evidence went.

**`AGENTS.md` and `CLAUDE.md` are byte-identical copies of this text.** Claude Code reads `CLAUDE.md`, other agents `AGENTS.md`. Edit `AGENTS.md`, copy it over `CLAUDE.md` in the same commit, never hand-edit the copy.

**Keep this file under 40,000 characters** — Claude Code warns about a longer `CLAUDE.md`. Long background belongs in `docs/agent-notes.md`, not here.

```bash
cp AGENTS.md CLAUDE.md   # then: wc -m AGENTS.md < 40000
```

---

## 0. Non-negotiables

If you read nothing else, read these.

1. **Run the pre-commit gate before every commit** — `npm run format && npm run lint && npm run format:check` all green. **Tests run in this repo's CI** (push the branch), never on this PC and never on the owner's servers. → §6
2. **Every commit is immediately followed by a push.** → §7
3. **Never run `npm publish` by hand.** → §8
4. **Never ask the user to run something you can run yourself**, except a Zalo network flow your sandbox cannot reach — then hand back one copy-pasteable command. → §5
5. **Back up gitignored files before any `git reset --hard` / `git checkout` / `git clean -fd`.** They do not survive. → §7
6. **Never commit a real person's or account's identifiers** — Zalo ids (plain or noised), names, phone numbers, credentials — in code, comments, tests, fixtures or docs. `npm test` fails on a real-looking id. → §12
7. **In MCP mode stdout is the JSON-RPC transport.** Every diagnostic uses `console.error()`. → §4
8. **Re-read a file after writing it.** Concurrent agents work in this tree. → §5, §7
9. **The command reference `skills/zalo-cli/references/` wins** when docs disagree. → §10
10. **Bilingual docs come in pairs.** Update both sides in the same change. → §3, §10
11. **Three writers to `zalo.db`: the listener (the daemon's bot channel is part of it), sync, and `msg history`'s fetch, plus delete-only purges (quota, group exit).** Nothing else writes rows. → §13

### First commands in a new session

```bash
git branch --show-current      # v2.5-dev (2.5.x) or v3.0-dev (3.0) — never main
git status --short             # another agent may have left uncommitted work
git fetch && git log --oneline -5 @{u}   # what landed since your brief
```

Uncommitted work in any checkout here is probably another session's. Read it before overwriting it.

---

## Owner's standing rules (shared across repos)

This section is byte-identical in the `AGENTS.md` of all four repos; change it in all four in one go. A repo's own sections add detail and never weaken it. Private detail (hosts, commands) lives in the private repos' own sections or in a public repo's gitignored `agent/docs/`.

**Related repos** (read a repo's `AGENTS.md` before working in it): engine `F:\Coding\zalo-mcp\zalo-agent-cli` (public) · wrapper `F:\Coding\zalo-mcp\zalo-mcp` (public) · SAGENT `F:\Coding\social-agent` (private) · companion `F:\Coding\zagent-companion` (private, GitHub `social-companion`) · workspace map and rules `F:\Coding\zalo-mcp\README.md`, `F:\Coding\zalo-mcp\CLAUDE.md`.

**Knowledge and artifacts**
- **Agent knowledge lives in the repo, never in an agent's own memory folder** (Claude's `~/.claude/projects/*/memory/`, a `brain` directory). Standing rule → `AGENTS.md`; its background → `docs/agent-notes.md`; plans, decisions, current state, private detail → `agent/docs/`; scripts, captures, backups → `agent/work/`; scratch → the session scratch directory. `agent/` is gitignored. A document covering two repos goes into `agent/docs/` of each, named so the copies do not collide.
- **Two rule files per repo: `AGENTS.md` and its byte-identical copy `CLAUDE.md`** (`cp AGENTS.md CLAUDE.md`, same commit). Keep them under 40,000 characters (Claude Code warns past that); long background belongs in `docs/agent-notes.md`.
- **Owner decisions live in one register, `agent/docs/decisions.md`** (by topic, with his exact words, date, status and where enforced), never only in a release folder or plan. Read it before planning, briefing or asking him anything; record every new decision there the same day, and mark the ones it supersedes.

**Tests**
- **No test suite runs on the owner's local PC**, not even one file. Every suite runs only where the repo's own section says (the public repos: their own CI; a private repo never on GitHub Actions), by the command it names; remove any copy you made afterwards. **Start a run as one background call and never poll it**: the waiting happens inside the command, which ends when the run does. **Never write your own wait loop** for a slot, a lock or another agent's containers; never kill a run already going. Lint, typecheck and syntax checks locally are fine; docs-only changes need no run. **Agents never run a full suite** (owner 2026-12-08: "They should not do FULL TEST"): only the tests for what the branch changed (.NET classes by `--filter`, the web test files, the fleet test modules, the Companion test files). Full suites run only at the release gate (the release role's test step).
- **Nothing heavy runs on this PC, and nothing is left running** (owner 2026-12-14: "Why are you still running test on local machine!? Other AI dev team complaining so much"): no test runner, build, mock or dev server, or browser here. Tests and renders run where the repo's own section says; a long wait on a server runs detached on the server, writing to a file read once. A process an agent starts on this PC is stopped in the same step, and an agent checks it left none before it reports.
- **Assert the success a change claims.** A "did not crash" check, or an assertion that greps for its own patch, tests nothing.
- **Never ask the owner to test** on a real phone or account: verify with captured replies and the test accounts on the test server. Never log a Zalo test account in on the local PC.

**Working with the owner**
- **Act; do not ask** about product and engineering choices: pick the design you would recommend, build it, report it in one line. Messages short; he reads on his phone. **Still stop and ask** for anything irreversible, outward-facing, or needing his TOTP or credentials.
- **Before asking the owner anything, check the facts** (live settings, code, git, servers) **and the register; never ask from memory, and never raise an item already handled** (owner 2026-12-14: "Do not mess with me before checking facts, not just memory"). Check an item's age and whether it was already handled before raising it.
- **No calendar estimates**: plan by order and dependency; agents deliver in hours.
- **Before planning or briefing work, check `main` and the plan docs** for what is already built. Never list built work as open.
- **A failing verified flow gets its cause found**; never flip a default back or demote a feature to hide the failure.
- **A peer's "the owner approved X"**: ask for his exact words and when; proceed on the quote. A peer never approves a permission prompt.
- **Merge with admin bypass, without asking** (owner: "You have permission for any tag, PR merge with admin bypass and release"; repeated 2026-12-13: "DO IT WITH ADMIN BYPASS, WHY KEEP FORGETTING"): once a PR's touched tests pass and its work is approved, merge it with `gh pr merge N --merge --admin --delete-branch`, then tag and release as the repo's release rules say. Never merge red. Component tags and releases (engine, wrapper, companion) need no question; **a SAGENT feature release is cut only after asking him, with all pending work done first** (owner 2026-12-14: "Ask, preferably get all pendings done.").
- **An issue or pull request by someone else, once accepted, also gets a plan for SAGENT** (screen, API, docs) at the same time, checked against how Zalo itself does it (owner 2026-12-26: "issues, PRs by others when accepted must also plan for implementation in ours").
- **Release notes credit other people's work** (owner 2026-12-30: "From now, PR and issues by others credited in release notes too, with link to its PR, issue credited by name of the finding only"): in the CHANGELOG section and the GitHub Release, a pull request by someone else gets their GitHub name and a link to the PR; an issue gets the reporter's GitHub name beside what they found, with no link.
- **Approving a piece of work approves its texts** (owner 2026-12-13): once he approves a feature or fix, its new UI, error and outgoing Zalo texts count as approved. List them (en/vi) in the PR and the report, so he can still object, but do not hold the merge for a separate text approval.
- **Agents and waiting**: run as many agents as the work needs, no fixed count (owner 2026-12-14: tests and releases now run automatically on the servers). **A test run is one background call, never polled. Anything else that waits outside the session** (a merge, CI, a publish, a deploy, another agent) **gets a watch** that resumes the work when it lands, re-armed when it expires. Ask an agent to commit or save before pausing it.
- **Every brief to another agent** names the repo or repos it works in, tells it to read each one's `AGENTS.md` first, and repeats: no local tests, never print secrets, worktrees in `<repo>/.tmp/<branch>`, and literal paths for any `HOME`/`USERPROFILE` override.

**Secrets, identities, public text**
- **Never print a secret**, not even to filter it afterwards (no `bash -x` on scripts that read secrets, no `claude mcp get`, no `cat` of a settings or secrets file): query only the fields you need. Say at once if one leaked.
- **No real Zalo ids** (plain or noised), **names, phone numbers, emails, credentials, company, tenant or customer names** in any tracked file, test, fixture or commit message. Invent values.
- **No reference to Zalo's own client apps** (browser or desktop), their code, builds or captures, in any tracked file, help text, error, commit or release note: write the behavior, or "as Zalo does". Research stays in `agent/`. Public repos also name no internal host or address.
- **Grep the staged diff before every commit** with the repo's leak check.

**Product rules**
- **Names are alias-first**: the owner's alias for a contact, else the name Zalo shows for them on that account (a profile `displayName` that differs from the Zalo name, often his phone-contact name), else the Zalo name. User ids are per account: look a person up on the account in question, never with an id from another.
- **Visible defaults**: a setting shows the value in effect, never a hidden built-in value. A field at its default shows the default as grey placeholder text inside it (empty = use the default); a select names its default choice "X (default)". No "Default: X" line is printed per option. A value changed from its default gets a small reset action whose tooltip names the default; each card or settings page has one "Reset all" that lists what goes back. A new config key goes into every sample and doc that lists keys.
- **Never delete what you did not create**: host-wide installs, paid subscription lines, other sessions' worktrees or uncommitted work.

**Git with several sessions**
- **Stage by explicit path**; never `git add -A`, `git add .`, `git stash` or `--autostash`.
- **Rebase onto the remote branch right before you push; push after every commit.** Never force-push a shared branch.
- **A tag is never moved or reused, in private repos too; never bump a version that is not truly needed** (owner 2026-12-14: "A tag is no less than a tag on a PRIVATE/INTERNAL repo; do not bump if totally not necessary").
- `git checkout -- .`, `git reset --hard`, `git clean -fd` destroy other sessions' work: path-scope them, after backing up gitignored files (`agent/`, `.env*`).
- **Never commit for a session that is still active.** Orphaned work: check it stands alone, snapshot it to `agent/work/`, attribute it.
- **Worktrees go in `<repo>/.tmp/<branch>`** (gitignored), never a sibling folder; never touch another agent's. Right after the merge, as separate commands (never chained onto the merge), remove the worktree and the branch, locally and on the remote.

---

## 1. What this project is

`@ardennguyen/zalo-agent-cli` — a Node.js CLI that automates Zalo, plus an MCP server so AI agents can read and send Zalo messages.

Two separate API surfaces live in one binary, and **must never be conflated**:

| Surface | API | Credentials | Risk |
|---|---|---|---|
| Personal (`msg`, `friend`, `group`, `listen`, `mcp`, …) | **Unofficial** (own protocol layer), QR login | `~/.zalo-agent-cli/` | Account can be banned |
| Official (`oa`, `zbs`, `social`, `bot`) | **Official** APIs (OA, ZBS, Social: OAuth 2.0; Zalo Bot: a bot token) | `~/.zalo-agent/` (no `-cli`) | None — sanctioned |

One parent folder (locally `F:/Coding/zalo-mcp/`, its `README.md` is the map): **`zalo-agent-cli`** (this repo, the engine), **`zalo-mcp`** (thin wrapper, no engine code, pins a *published* version — §13), **`zalo-agent-cli-wiki`** (public wiki, EN + VN pairs). Live account state lives **outside** the workspace (`F:/zalo-live-state/`) — never copy from it.

---

## 2. Repository layout

Annotated `src/` tree and runtime storage layout: [`docs/agent-notes.md`](docs/agent-notes.md). What you cannot guess from a directory listing:

- `src/index.js` — Commander entry point; each command group exports one `register<X>Commands(program)`.
- `src/zalo/` — the protocol layer, a library: it never imports `src/core`, `utils`, `commands`, `mcp` or `index.js` (ESLint and `zalo-boundary.test.js` enforce it); the app injects paths, proxy, loggers. Entry: `src/zalo/index.js`.
- `src/core/sync-v2/` — transfer-sync-v2, the **real** phone-backed restore (cmd 590/591; wire half in `src/zalo/transfer-sync/`). `src/core/sync.js` is the *older* SyncManager — not the same thing. `sync-v2/media.js` is the **only** media downloader.
- `src/core/daemon-channel.js` — loopback transport to a running daemon; `daemon-sync.js` holds the stage bodies. `lock.js` is `daemon.lock`. `src/mcp/mcp-tools.js` is the **source of truth** for the MCP tool list.
- `tests/unit/` and `tests/cli/` are offline; `tests/e2e/` is live, tiered 1–5 by blast radius, behind `ZALO_TEST_LIVE=1`.
- Runtime state: `~/.zalo-agent-cli/` (registry + credentials at 0600), per account `accounts/<ownId>/`.

---

## 3. Language

- All **English text** uses **American English (US)** spelling — docs, READMEs, commit messages, code comments, agent responses.
- Vietnamese content in bilingual artifacts is correct as written. Do **not** remove or "fix" it unless asked.
- Bilingual docs come in pairs (README VN/EN; wiki `Messages.md` ⇄ `Tin-Nhắn.md`). Update both sides in the same change.

---

## 4. Code style

Enforced by Prettier + ESLint — do not hand-format.

**`npm run format` covers `src/` and `tests/` only.** Never run prettier by hand on `skills/`, `docs/` or the wiki: those have never been prettier-formatted, so it reformats the whole file instead of your hunk and lands on whatever someone else has uncommitted. Edit them by hand.

| Setting | Value |
|---|---|
| Module system | ESM (`"type": "module"`), `.js` extensions required in imports |
| Node | `>=22.19.0` for users (`engines`); we run, test and release on **Node 26** (LTS) |
| Indent / width | 4 spaces / 120 columns |
| Quotes / semicolons | Double quotes, semicolons on, trailing commas everywhere |
| Lint | `no-var`, `no-debugger`, `no-duplicate-imports` = error; `prefer-const`, `eqeqeq`, `no-unused-vars` (ignore `^_`) = warn |

- **A lint warning fails the gate like an error** (`--max-warnings 0`). Fix it; never raise the limit.
- JSDoc every exported function.
- All output goes through `src/utils/output.js` so `--json` stays clean.
- **In MCP mode stdout is the JSON-RPC transport.** Every diagnostic uses `console.error()`. `src/commands/mcp.js` reassigns `console.log` to `console.error` as a safety net — do not undo it.
- Never log proxy passwords, cookies, IMEI, or tokens. `maskProxy()` exists for this.
- **Never log private content (message text, names, phones, emails, user file names, model output) outside `priv()`** (`src/core/log-privacy.js`); it is shown only while the account's `logging.supportContent` is active, marked `[support-content]`. Agents diagnosing production never print message content. `tests/unit/log-privacy.test.js` enforces it; background: `docs/agent-notes.md`.

---

## 5. Development environment

This project is developed through AI coding agents — the user does not write code by hand.

- The agent does **all** operations it can perform directly: format, lint, test, install, debug, edit, and with shell access `git add`/`commit`/`push`. **Never ask the user to run a command you can run yourself.** The one exception is a real Zalo network flow your environment cannot reach (blocked egress, a QR scan): say so explicitly and hand back a **single copy-pasteable command**.
- Multiple agent tools work here across sessions. Re-check file state before trusting in-memory assumptions, and re-read a file after writing it.

### Windows traps that fail silently

Each reports success, or names the wrong cause. **Read [`docs/agent-notes.md` § Windows traps](docs/agent-notes.md#windows-traps-that-fail-silently-5) before killing a process, passing a `/`-prefixed argument, writing backslashes through a shell, or starting a daemon from PowerShell.** Short form: `Stop-Process`, not `kill`; `MSYS2_ARG_CONV_EXCL="*"` for `msg react`; forward slashes only; daemons via `nohup … &` from Bash; git reads `.gitattributes` from the working tree (§13).

---

## 6. Pre-commit checklist (MANDATORY)

Before **every** commit, the first three must pass; `npm test` must pass in CI before a merge and at the release gate:

```bash
npm run format        # auto-fix first
npm run lint          # must exit 0
npm run format:check  # must exit 0
npm test              # must exit 0
```

Do **not** commit if any fail. CI runs exactly these on Node 22 and Node 26 plus `--version` and `--help`. **CI is where this repo's tests run**: push the branch and read the result. No test run, `npm ci` or measuring run goes to the owner's servers. For this repo that replaces the shared rule that sends suites to a test server. The first three commands are fine on this PC.

**Agents never start the test suite themselves** (`npm test`, `npm run test:unit`, `npm run test:cli`; owner 2026-12-08: "They should not do FULL TEST"): CI runs it on every push. A timing test that fails on a busy runner is rerun once, and the report says so.

**If another session holds files under `src/` or `tests/`, do not run `npm run format`** — it rewrites their in-flight work. Run the three read-only steps and say so in the commit message.

`npm test` never contacts Zalo or reads the real `~/.zalo-agent-cli/`. The live suite (`npm run test:e2e`) is separate and gated.

---

## 7. Git workflow

- **Work lands on the active version branch** — `v2.5-dev` for 2.5.x, `v3.0-dev` for 3.0 — **never directly on `main`.** `main` moves only by a pull request from a version branch, and that PR is a release (§8): open it and merge it with admin bypass once its work is approved and CI is green (shared rule "Merge with admin bypass, without asking").
- A feature branch only when the user asks for one; it merges into the version branch, not `main`.
- **Every `git commit` MUST be immediately followed by `git push`** to the same branch.
- **`v3.0-dev` never takes `main` with `-s ours` / "keeping this branch's tree".** That records `main` as merged without taking one hunk, so a 2.5.x change made on 2.5 first is lost on v3 while `git log` says it was merged. A change both lines need: write it where found, `git cherry-pick -x <sha>` to the other branch. `main` into `v3.0-dev` only as a real merge.
- Conventional messages: `feat:`, `fix:`, `chore:`, `style:`, `docs:`, `build:`. Differing or absent co-author trailers are expected, not something to "fix".

### More than one session in this checkout

The shared git rules above apply; the incidents are in [`docs/agent-notes.md`](docs/agent-notes.md). Here also:

- **Give a new session its own git worktree** (`.tmp/<branch>`).
- **Before rebasing, check for a stale `.git/worktrees/<name>/rebase-merge/`** — it makes every later attempt fail with a misleading error. `git rebase --abort` clears it.
- **`git diff --name-only` disagreeing with `git status --porcelain` is a signal.** Go looking.
- Before `git reset --hard`, `git checkout <branch>` or `git clean -fd`, back up `.agents/` too and restore it afterward. **Never assume gitignored files survive.**

---

## 8. Release & publish

Full checklist, including the wrapper and wiki steps after an engine release: **[`docs/RELEASE.md`](docs/RELEASE.md)**. In short:

1. On the version branch: add the `CHANGELOG.md` section, `chore: bump version to X.Y.Z`, push.
2. PR the version branch into `main` and merge it with admin bypass (shared rule; the owner's standing permission). Tag `vX.Y.Z` on the merge commit; the tag is the only name a release has — **never create a branch named after a release.**
3. A GitHub Release from the tag (body = the CHANGELOG section) triggers `.github/workflows/publish.yml`, which publishes with `--provenance` via npm trusted publishing (no token).
4. Then bump the wrapper's exact engine pin in its `package.json`, release it, and sweep the wiki (`docs/RELEASE.md`).

- **Never run `npm publish` manually.**

---

## 9. Deployment (`V:/zalo_mcp` and other `zalo-mcp` installs)

- **Never** run `npm install` in a deployed `zalo-mcp` folder — only `zalo-mcp.ps1 update` (Windows) or `bash zalo-mcp.sh update` (Linux/macOS).
- Pull from **`ardennguyen/zalo-mcp`** only — never a fork. Its scripts install the engine from npm (`@ardennguyen/zalo-agent-cli`): a deploy runs a published version, never a branch.

---

## 10. Documentation map — keep in sync with code changes

The command reference, `skills/zalo-cli/references/` (one file per command group, index `commands.md`), is the **authoritative, exhaustive** CLI reference. When any other doc disagrees with it, that doc is wrong.

| File | Update when |
|---|---|
| `skills/zalo-cli/references/<group>.md` | Any command, subcommand, flag or default (**source of truth**; `surface.test.js` wants a row per command) |
| `skills/zalo-cli/SKILL.md`, `docs/cli-guide.md` (the CLI guide for people) | Any user-visible command surface change |
| `skills/<name>/SKILL.md` (the eight MCP skills, shipped in npm and served over MCP; `zalo-cli` is not) | An MCP tool, action or behavior an agent relies on changes (`tests/unit/skills.test.js` checks frontmatter, sizes and tool names) |
| `skills/zalo-cli/references/login-flow.md`, `listen-mode-guide.md`, `tests/evals/eval-scenarios.md` | The matching login / listener / skill behavior changes |
| `skills/zalo-cli/references/oa-command-reference.md` (EN), `docs/official-account.{md,vi.md}`, `docs/zalo-bot.{md,vi.md}` | Any `oa`/`zbs`/`social`/`bot` change |
| `README.md` (VN/EN) | A command group is added/removed, or a headline feature ships |
| `INSTALLATION.{md,vi.md}`, `docs/deployment.{md,vi.md}` | Install/update flow, MCP transport/daemon flags, or config keys |
| `docs/configuration.{md,vi.md}`, `docs/config-samples/**`, wiki `Configuration` ⇄ `Cấu-Hình` | An env var, `mcp-config.json` key, or MCP HTTP/webhook behavior changes (`config-samples.test.js` enforces the samples) |
| `CHANGELOG.md` | Every user-visible change, under `## [Unreleased]` as it lands; renamed to the version in the bump commit |
| `tests/README.md` | A suite moves, a gate or the test count changes, a manual check is added |
| `docs/agent-notes.md` | The background behind a rule here changes, or a new incident is worth recording |
| `zalo-agent-cli-wiki/*.md` | A command's behavior changes — **update the EN + VN pair together** |
| `CLAUDE.md` | **Anything in this file changes** — copy it over in the same commit |

### Numbers quoted across many docs

CLI commands (**362**), command groups (**45** containers), MCP tools (**39**), OA/ZBS/Social/Bot commands (**109**), offline tests (**7890** as of 2026-12-28). Changing one means updating every doc that quotes it. **Re-measure with `node scripts/count-surface.mjs`; never trust a written number** (method: `docs/agent-notes.md`).

**Every MCP tool list must match `src/mcp/mcp-tools.js`**: `zalo_get_messages`, `zalo_send_message`, `zalo_list_threads`, `zalo_search_threads`, `zalo_mark_read`, `zalo_get_history`, `zalo_view_media`, `zalo_react`, `zalo_undo`, `zalo_get_group_members`, `zalo_list_conversations`, `zalo_coverage`, `zalo_sync`, `zalo_sync_status`, `zalo_search_messages`, `zalo_lookup_user`, `zalo_forward_message`, `zalo_delete_message`, `zalo_reminder`, `zalo_note`, `zalo_poll`, `zalo_wait_for_message`, `zalo_label`, `zalo_friend`, `zalo_group`, `zalo_read`, `zalo_write`, `zalo_conversation`, `zalo_profile`, `zalo_auto_reply`, `zalo_quick_message`, `zalo_catalog`, `zalo_bank`, `zalo_cloud`, `zalo_sticker`, `zalo_link`, `zalo_official`, `zalo_file`, `zalo_inbox`.

`tests/cli/surface.test.js` is the **machine-checkable twin** of the command reference. For the wiki, the authoritative EN⇄VN pairing is `_Sidebar.md` in that checkout.

### Leak check before every wiki push (MANDATORY)

**A wiki push publishes instantly — there is no review gate in front of it.** Run the check from the wiki checkout before every `git push`, and do not push on a non-zero exit:

```bash
bash ../zalo-agent-cli/.agents/check-wiki-leaks.sh
```

It fails the push on any of:

1. **Zalo ids** — any digit run of 12 or more. A real thread id once reached the command reference (`b0f267c`).
2. **Phone shapes** that are not the known dummies (`0123456789`, `0901234567`).
3. **Confidential terms** — company/product names and the personal names scrubbed in `b0f267c`.

The term list is `.agents/confidential-terms.txt` and is **gitignored on purpose** (this file is public, so the denylist cannot live here). If the list is missing the script exits 2 rather than passing — recreate it, never skip it. The same rule covers npm READMEs, GitHub releases, and issue comments.

**Commit only your own wiki pages** (group dirty files by mtime: other sessions leave pages uncommitted), and re-check each changed page against its `src/` handler before pushing.

**The check guards the working tree, so it runs *before* the push.** A pushed term stays in public history; remediation is a history rewrite plus rotating whatever leaked (audit and history: [`docs/agent-notes.md`](docs/agent-notes.md)). After changing the script, plant one sample per category in scratch, confirm exit 1, delete them.

---

## 11. Agent artifacts

- Long-form docs, plans and artifacts go in the project, **not** an agent's default `brain` directory: markdown → `agent/docs/`; generated code, scripts, media → `agent/work/`; temporary scratch → the session scratch directory only.
- `agent/` is gitignored. Anything that must reach another clone belongs in `docs/`. **Release notes go in `CHANGELOG.md`.** Decision records stay local in `docs/decisions/` (gitignored, like `agent/`).
- A document covering **both** repos goes into `agent/docs/` in both, named so the copies do not collide.

---

## 12. Research, planning & testing workflow

- **Research first.** Verify logic against the real API with a sub-agent or scratch scripts in `agent/work/` before writing complex features or integrating new endpoints.
- **Test before commit.** Write the test scripts before declaring a phase complete.
- **Approval checkpoints.** For large architectural changes, produce an `implementation_plan.md` flagging breaking changes and wait for user approval before modifying source.

### Testing rules

- Node built-in runner (`node:test` + `node:assert/strict`) — no external framework.
- **Every test lives under `tests/`**: `unit/` pure logic and filesystem, `cli/` drives the binary, `e2e/` needs a live session. Never put a test file in `src/` (it would ship in the npm package; `npm test` globs only `tests/unit` and `tests/cli`).
- **Never** use real credentials, user IDs, or phone numbers. Offline tests import `tests/helpers/sandbox.js` **first** and assert `assertSandboxed(CONFIG_DIR)`. Real thread ids live only in gitignored `tests/targets.json`.
- **Identity protection is enforced, not trusted.** `tests/unit/no-real-ids.test.js` fails `npm test` on any 15+-digit run, or 32-character noised id not spelling `NOISED`, in a tracked or unignored file, zip entry or path that is not a fake by its convention. Never copy a value from a live capture, log, `zalo.db` or `targets.json` into a commit; choose a fake that keeps what the test needs (length, past `MAX_SAFE_INTEGER`, a colliding twin, a fixture's byte size). Names have no automatic check — review them.
- The live suite writes only to ids blessed disposable in `targets.json`; every write helper calls `assertDisposable()`. Gated behind `ZALO_TEST_LIVE=1`, unreachable from `npm test`, destructive tiers behind additive env gates.
- **An assertion that only checks "did not crash" is not a test.** Until 3.0 a failing command printed `✗` and exited 0; even with exit 1 now, a no-crash check cannot tell a working command from a wrong reply. Assert the success the command claims.
- **Before trusting a new assertion, say what would have to change for it to go red — and check that is the thing you care about.** **An assertion that matches a string the fix itself introduces** proves the fix is present, not that it works. If an assertion greps for its own patch, it is testing the wrong thing. Worked example: [`docs/agent-notes.md`](docs/agent-notes.md).

---

## 13. Known risks

Every entry here has its diagnosis, measurements and recovery steps in [`docs/agent-notes.md`](docs/agent-notes.md). Read it before working around any of them.

- **MCP names are one vocabulary.** One concept, one name in every tool input and reply (`msgId`, `userId`, `senderId`, `threadId`, `cliMsgId`); the table is in `docs/agent-notes.md`, `tests/unit/mcp-naming.test.js` enforces it.
- **Never run `zalo-agent login` from an elevated shell**: admin-owned credentials make `logout --purge` and `account remove` fail with `EPERM`.
- **A kick is terminal, and the socket supervisor owns every retry.** `src/zalo/socket.js` and `src/core/socket-host.js` keep the socket by Zalo's own table; a duplicate session exits 3 (leaving `kicked.json`) or, on-demand, yields until `presence resume`; an always-on `mcp start` with a Zalo Bot running stays up for the bot alone, no socket, never reconnecting, requests refused `KICKED` (owner, 2026-12-09); a refused login stays up signed out. Add no reconnect loop, take-back or restart on those codes.
- **`src/zalo/` is the whole protocol layer** (kernel, endpoint modules, listener), written to Zalo's wire format: a request must match it, and a deliberate difference is an `allow` row with its reason (`tests/helpers/wire-diff/`). Zalo's own client code is a comparison reference: read it, never run or copy it (private notes: `agent/docs/`).
- **Honest identity.** What identifies this client (version, type 30, device label, headers) lives only in `src/zalo/profile.js` (D3, D4).
- **Capture findings stay local** (D11): HARs, client code, probe output live in `agent/`; tests use hand-written shapes.
- **Line endings are pinned by `.gitattributes`** (`tests/fixtures/** -text`, else LF). **Never fix a mangled fixture with `git add --renormalize .` or a broad `git add`**: it stages the corruption.
- **One WebSocket per account — including uploads, `sync` and history scans.** `listen`, `mcp start` and a browser Zalo session cannot coexist; a duplicate closes with code 3000. A running daemon publishes `daemon-channel.json` and serves uploads, sync stages and history on its own socket. **Never add a code path that opens a second listener without checking that file first** — `tests/unit/sync-socket-rules.test.js` and `listener-lifecycle-rules.test.js` enforce parts of this.
  - **Keep `src/core/daemon-channel.js` a transport** — stage bodies belong in `daemon-sync.js`, or the whole SyncV2 stack loads on every `msg` invocation.
  - **A daemon-routed sync still taps the phone.** Routing removes the second WebSocket, not the confirmation. The daemon must never start a phone-backed stage on its own; the exceptions are the restore a `login --session-only` left when the person ticked "sync messages" at the QR, run with that offer's key so the phone does not ask (`src/core/after-login.js`; a key too old starts nothing), and the zCloud key request, which the phone answers for a registered device without a prompt, made on each session and plan event as Zalo does, never again after a phone refusal until a plan event or `cloud key setup` (owner, 2026-12-21; same file).
- **`listen` and `mcp start` are two entry points to the same socket. Any asymmetry between them is a defect.** Both track coverage gaps through `src/core/listener-lifecycle.js` and self-heal them (`src/core/self-heal.js`); down-ness is observed, never inferred from a counter, and a deliberate stop is not a drop.
- **Nothing on the daemon's main thread runs long.** The socket, live messages, MCP calls and the channel share it: loop in slices (`src/core/sync-v2/slices.js`, the loop handed back every 50 ms) or move the work to a worker. A restore stores in its store worker (`src/core/sync-v2/store-worker.js`, a second connection in the daemon's process, the main thread first); a test that says a stage never stalls asserts it with `tests/helpers/loop-watch.js`.
- **One db writer per account**, enforced by `daemon.lock`. With a `listen`/`mcp` daemon up, `msg history`'s fetch and write run in the daemon (its `history` stage, `src/core/history-fetch.js`); the CLI only displays, and exits 1 rather than fetching beside a daemon that cannot answer.
- **Message rows have exactly three writers: the listener, sync, and `msg history`'s fetch** (insert-if-absent — it never modifies or removes a row already cached); the listener includes the daemon's bot channel (`src/core/zbot/channel.js`: a Zalo Bot's `zb:` conversations, insert-if-absent, its own sends too since the Bot API sends no echo), **plus the quota/retention purge: delete-only, run by the daemon holding `daemon.lock`** (`storage-quota.js`), and the group-exit purge (`group-exit.js`). Nothing else writes to `zalo.db`; `msg send` stores nothing, not even a looked-up name. A message you just sent is therefore not quotable, forwardable or recallable until the listener sees its echo or a `msg history` fetch returns it; say so plainly.
- **One media downloader, one layout.** `src/core/sync-v2/media.js` is the only one; everything writes to `accounts/<ownId>/media/<threadId>/`. **Folders are thread IDs, never names** (a Zalo Bot conversation's `zb:` id percent-encoded, `threadFolder`) — a name can carry a path separator and changes on rename. `media/_conversations.json` maps ID to name. `mcp-config.json`'s `media.downloadDir` overrides the root for the MCP server only.
- **Limits follow what Zalo does, and nothing is cut short unasked.** Page and batch sizes, pacing and history depth match Zalo's own behavior; without a page asked for, a command or tool returns the full answer.
- **A backfill over `messages` is one-way**: it replaces only a marker, a blank or a template with a real sentence, never re-renders good text from `raw_data`.
- **`zalo-mcp` is a pass-through launcher that serves a published engine**: it forwards every flag and subcommand to `zalo-agent`, so a tool or flag added here reaches it only once published to npm and updated.
