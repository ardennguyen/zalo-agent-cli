# Agent Skills for AI clients

[Tiếng Việt](skills.vi.md)

The package ships small [Agent Skills](https://agentskills.io) in `skills/`: one folder per task, each a `SKILL.md` an AI client loads when the task comes up, and `references/*.md` it reads only when needed. Eight are written for the `zalo_*` MCP tools; `zalo-cli` is for an agent that runs the CLI in a shell. A client reads only each skill's name and description up front, and the rest when it needs it, so the tool descriptions can stay short and the guidance costs context only when used.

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
| `zalo-cli` | using the `zalo-agent` CLI from a shell, with the full command reference in its `references/` (also the OpenClaw / ClawHub skill). Not for MCP clients: not served over MCP, installed only with `--cli` |

## Install

The skills are in the npm package (`node_modules/@ardennguyen/zalo-agent-cli/skills/`) and in this repository. The wrapper copies them for you:

```bash
zalo-mcp init --skills claude                 # <project>/.claude/skills  (Claude Code)
zalo-mcp init --skills agents                 # <project>/.agents/skills  (Codex, Antigravity)
zalo-mcp init --skills both --scope user      # ~/.claude/skills and ~/.agents/skills
zalo-mcp init --skills agents --only zalo-messaging,zalo-guarded-actions
zalo-mcp init --skills agents --cli            # also zalo-cli, for an agent in a shell
```

`init --skills` installs the eight MCP skills; `zalo-cli` only with `--cli` or by name in `--only`. `--dir <path>` names the project folder (default: the current one). Running it again replaces the copies with the installed engine's; a folder of the same name that is not that skill is left alone unless `--force`.

By hand, copy the folders you want:

| Client | Project | User |
|---|---|---|
| Claude Code | `.claude/skills/<name>/` | `~/.claude/skills/<name>/` |
| Codex | `.agents/skills/<name>/` | `~/.agents/skills/<name>/` |
| Antigravity | `.agents/skills/<name>/` | `~/.gemini/config/skills/<name>/` or `~/.agents/skills/<name>/` |
| OpenClaw | its skills folder: `zalo-cli` (published to ClawHub as `zalo-agent`, from `skills/zalo-cli`) | |

Antigravity shares one 20,000-token budget among skills, subagents, workflows and MCP tools, and evicts the largest first: install only the skills its agent needs (`--only`).

## Over MCP

The MCP specification of 2026-07-28 lets a server offer skills itself (the skills extension), and a client that supports it loads them on demand. The server offers the eight MCP skills this way (`skills/list`); it never offers `zalo-cli`, whose commands an MCP client already has as the `zalo_*` tools. A skill whose frontmatter `metadata` says `"mcp": "false"` is kept off MCP like this, and `zalo-mcp init` installs it only when asked. A client without the extension, and a headless Claude Code run (`claude -p`), needs the skills on disk.

## The command reference

The exhaustive CLI reference is the `zalo-cli` skill's [`references/`](../skills/zalo-cli/references/commands.md): one self-contained file per command group (`msg.md`, `group.md`, `sync.md`, `fleet.md`, `official.md`, …) and the index `commands.md`, so an agent reads only the group it needs. It is the source of truth for the command surface. The CLI guide for people, by task, is [cli-guide.md](cli-guide.md).

## Writing or changing a skill

- `name` in the frontmatter is the folder name (lowercase letters, digits, hyphens, `zalo-` first); `description` says what the skill does and when to use it ("Use it when …"), at most 1,024 characters.
- Keep `SKILL.md` near 8 KB (the test allows 10 KB); put long lists in `references/*.md` (each at most 64 KB), every one linked from `SKILL.md`. An MCP skill stays under 32 KB in all.
- Only instructions for an AI agent go in a skill; guides for people belong in `docs/`.
- Write for the MCP tools, by their exact names; `tests/unit/skills.test.js` fails on a tool the server does not register, on a tool no skill teaches, and on ids, phone numbers, emails, tokens or internal hosts.
