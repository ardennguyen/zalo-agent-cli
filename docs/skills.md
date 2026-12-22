# Agent Skills for AI clients

[Tiếng Việt](skills.vi.md)

The package ships small [Agent Skills](https://agentskills.io) in `skills/`: one folder per task, each a `SKILL.md` an AI client loads when the task comes up, written for the `zalo_*` MCP tools. A client reads only each skill's name and description up front, and the rest when it needs it, so the tool descriptions can stay short and the guidance costs context only when used.

| Skill | Use it for |
|---|---|
| `zalo-messaging` | reading new messages, replying, quoting, mentions, reactions, files, voice, video, cards, VietQR |
| `zalo-history-search` | finding chats and people, history, text search, coverage before saying "no message" |
| `zalo-sync-media` | `zalo_sync` stages and jobs, received media, the zCloud index and cleanup |
| `zalo-groups-friends` | groups, friends, conversation state, labels, polls, notes, pins, reminders |
| `zalo-guarded-actions` | `dryRun` / `confirm` / `ticket`, approval links, `zalo_read` and `zalo_write` |
| `zalo-routing-agents` | several agents on one account: `zalo_inbox`, call levels and `forMsgId`, marks, guidelines, handoff |
| `zalo-official` | the official APIs through `zalo_official`: OA, ZBS, Social API, Zalo Bot |
| `zalo-account-settings` | the account's profile, auto-replies, quick messages, catalog, bank accounts |
| `zalo-cli` | using the `zalo-agent` CLI from a shell (also the OpenClaw / ClawHub skill) |

## Install

The skills are in the npm package (`node_modules/@ardennguyen/zalo-agent-cli/skills/`) and in this repository. The wrapper copies them for you:

```bash
zalo-mcp init --skills claude                 # <project>/.claude/skills  (Claude Code)
zalo-mcp init --skills agents                 # <project>/.agents/skills  (Codex, Antigravity)
zalo-mcp init --skills both --scope user      # ~/.claude/skills and ~/.agents/skills
zalo-mcp init --skills agents --only zalo-messaging,zalo-guarded-actions
```

`--dir <path>` names the project folder (default: the current one). Running it again replaces the copies with the installed engine's; a folder of the same name that is not that skill is left alone unless `--force`.

By hand, copy the folders you want:

| Client | Project | User |
|---|---|---|
| Claude Code | `.claude/skills/<name>/` | `~/.claude/skills/<name>/` |
| Codex | `.agents/skills/<name>/` | `~/.agents/skills/<name>/` |
| Antigravity | `.agents/skills/<name>/` | `~/.gemini/config/skills/<name>/` or `~/.agents/skills/<name>/` |
| OpenClaw | its skills folder: `zalo-cli` (published to ClawHub) | |

Antigravity shares one 20,000-token budget among skills, subagents, workflows and MCP tools, and evicts the largest first: install only the skills its agent needs (`--only`).

## Over MCP

The MCP specification of 2026-07-28 lets a server offer skills itself (the skills extension), and Claude loads them on demand. This engine serves the 2025-11-25 protocol for now, so install the skills on disk; once it serves the newer protocol it will offer the same `skills/` folder over MCP to clients that ask for it. A headless Claude Code run (`claude -p`) does not load skills over MCP either way: keep them on disk there.

## The CLI reference is not a skill

`skill/` (the old single skill) is the CLI's reference documentation: [`skill/README.md`](../skill/README.md) is the CLI guide and [`skill/references/command-reference.md`](../skill/references/command-reference.md) the exhaustive command reference. They are too large to load into an AI client's context and are no longer installed as a skill; the `zalo-cli` skill points to them.

## Writing or changing a skill

- `name` in the frontmatter is the folder name (lowercase letters, digits, hyphens, `zalo-` first); `description` says what the skill does and when to use it ("Use it when …"), at most 1,024 characters.
- Keep `SKILL.md` near 8 KB (the test allows 10 KB) and a whole skill under 32 KB; put long lists in `references/*.md`, linked from `SKILL.md`.
- Write for the MCP tools, by their exact names; `tests/unit/skills.test.js` fails on a tool the server does not register, on a tool no skill teaches, and on ids, phone numbers, emails, tokens or internal hosts.
