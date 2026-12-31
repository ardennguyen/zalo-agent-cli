/**
 * Every CLI command has an MCP action, or is on the CLI-only list below with its reason.
 *
 * The owner's rule for 3.0: an agent on the MCP server can do whatever the CLI can. This walks the commander
 * tree the way tests/unit/docs-contract.test.js does (every `register*` that src/index.js calls, plus the inline
 * commands) and the tools `registerTools` registers, and fails when:
 * - a command is neither mapped to an MCP tool (and action) nor listed as CLI-only;
 * - a mapping names a tool that does not exist, or an action (an `action`, a zalo_read/zalo_write `name`, a zalo_sync
 *   `stage`) that tool does not take;
 * - a mapped or CLI-only command no longer exists, so the lists cannot rot.
 * The official-API commands (`oa …`, `zbs …`, `social …`) all run through zalo_official, whose `command` is the CLI
 * path itself; the ones it leaves out are its OFFICIAL_CLI_ONLY list, with their reasons.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { z } from "zod";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { tool } from "./support/mcp-send-harness.js";
import { OFFICIAL_CLI_ONLY } from "../../src/mcp/official-tool.js";

const ROOT = resolve(import.meta.dirname, "..", "..");

/** Personal command -> [MCP tool, its action (or read/write name, or sync stage) when the tool has several]. */
const MCP_FOR = {
    whoami: ["zalo_lookup_user"],
    "msg search": ["zalo_search_messages"],
    "msg send": ["zalo_send_message"],
    "presence resume": ["zalo_profile", "presence_resume"],
    "msg send-image": ["zalo_send_message"],
    "msg send-file": ["zalo_send_message"],
    "msg send-card": ["zalo_send_message"],
    "msg send-bank": ["zalo_send_message"],
    "msg send-qr-transfer": ["zalo_send_message"],
    "msg sticker": ["zalo_send_message"],
    "msg send-voice": ["zalo_send_message"],
    "msg send-link": ["zalo_send_message"],
    "msg send-video": ["zalo_send_message"],
    "file put": ["zalo_file", "upload"],
    "file list": ["zalo_file", "list"],
    "file info": ["zalo_file", "info"],
    "file delete": ["zalo_file", "delete"],
    "msg sticker-list": ["zalo_sticker", "search"],
    "msg sticker-detail": ["zalo_sticker", "detail"],
    "mcp agents": ["zalo_inbox", "agents"],
    "msg sticker-category": ["zalo_read", "sticker-category"],
    "msg react": ["zalo_react"],
    "msg delete": ["zalo_delete_message"],
    "msg undo": ["zalo_undo"],
    "msg forward": ["zalo_forward_message"],
    "msg pin": ["zalo_note", "pin_message"],
    "msg unpin": ["zalo_note", "unpin_message"],
    "msg pin-top": ["zalo_note", "pin_top"],
    "msg pins": ["zalo_note", "list"],
    "msg history": ["zalo_get_history"],
    "msg media": ["zalo_view_media"],
    "msg typing": ["zalo_conversation", "typing"],
    "msg seen": ["zalo_conversation", "seen"],
    "msg report": ["zalo_conversation", "report"],
    "msg link-preview": ["zalo_link", "preview"],
    "msg scan-url": ["zalo_link", "scan"],
    "friend list": ["zalo_friend", "list"],
    "friend online": ["zalo_friend", "online"],
    "friend search": ["zalo_search_threads"],
    "friend find": ["zalo_lookup_user"],
    "friend info": ["zalo_lookup_user"],
    "friend add": ["zalo_friend", "send"],
    "friend accept": ["zalo_friend", "accept"],
    "friend remove": ["zalo_friend", "remove"],
    "friend block": ["zalo_friend", "block"],
    "friend blocked": ["zalo_friend", "blocked"],
    "friend unblock": ["zalo_friend", "unblock"],
    "friend last-online": ["zalo_friend", "last_online"],
    "friend find-username": ["zalo_lookup_user"],
    "friend alias": ["zalo_friend", "alias"],
    "friend alias-list": ["zalo_friend", "alias_list"],
    "friend alias-remove": ["zalo_friend", "alias"],
    "friend reject": ["zalo_friend", "reject"],
    "friend undo-request": ["zalo_friend", "undo"],
    "friend sent-requests": ["zalo_friend", "sent_requests"],
    "friend request-status": ["zalo_friend", "status"],
    "friend close": ["zalo_friend", "close"],
    "friend recommendations": ["zalo_friend", "received_requests"],
    "friend find-phones": ["zalo_friend", "find_phones"],
    "friend qr": ["zalo_friend", "qr"],
    "friend common-groups": ["zalo_friend", "common_groups"],
    "friend biz": ["zalo_friend", "biz"],
    "friend block-feed": ["zalo_friend", "block_feed"],
    "group list": ["zalo_list_threads"],
    "group create": ["zalo_group", "create"],
    "group info": ["zalo_group", "info"],
    "group history": ["zalo_get_history"],
    "group members": ["zalo_get_group_members"],
    "group add-member": ["zalo_group", "add_members"],
    "group remove-member": ["zalo_group", "remove_member"],
    "group rename": ["zalo_group", "rename"],
    "group leave": ["zalo_group", "leave"],
    "group note-create": ["zalo_note", "create"],
    "group note-edit": ["zalo_note", "edit"],
    "group note-remove": ["zalo_note", "remove"],
    "group pin-item": ["zalo_note", "pin_item"],
    "group unpin-item": ["zalo_note", "unpin_item"],
    "conv recent": ["zalo_list_conversations"],
    "account status": ["zalo_read", "account-status"],
    "account devices": ["zalo_profile", "devices"],
    "db usage": ["zalo_profile", "usage"],
    "profile me": ["zalo_lookup_user"],
    "poll create": ["zalo_poll", "create"],
    "poll info": ["zalo_poll", "info"],
    "poll vote": ["zalo_poll", "vote"],
    "poll unvote": ["zalo_poll", "unvote"],
    "poll add-option": ["zalo_poll", "add_options"],
    "poll lock": ["zalo_poll", "lock"],
    "poll share": ["zalo_poll", "share"],
    "reminder create": ["zalo_reminder", "create"],
    "reminder list": ["zalo_reminder", "list"],
    "reminder info": ["zalo_reminder", "info"],
    "reminder responses": ["zalo_reminder", "responses"],
    "reminder answer": ["zalo_reminder", "answer"],
    "reminder edit": ["zalo_reminder", "edit"],
    "reminder remove": ["zalo_reminder", "remove"],
    "label list": ["zalo_label", "list"],
    "label create": ["zalo_label", "create"],
    "label rename": ["zalo_label", "rename"],
    "label assign": ["zalo_label", "assign"],
    "label unassign": ["zalo_label", "unassign"],
    "label reorder": ["zalo_write", "label-reorder"],
    "label delete": ["zalo_label", "delete"],
    "label update": ["zalo_label", "update"],
    "read list": ["zalo_read"],
    "read run": ["zalo_read"],
    "write list": ["zalo_write"],
    "write run": ["zalo_write"],
    "bank list": ["zalo_bank", "banks"],
    "mcp wait": ["zalo_wait_for_message"],
    "mcp mark-read": ["zalo_mark_read"],
    sync: ["zalo_sync", "messages"],
    "sync-mobile": ["zalo_sync", "messages"],
    "sync-reactions": ["zalo_sync", "reactions"],
    "sync-media": ["zalo_sync", "media"],
    "sync-boards": ["zalo_sync", "boards"],
    "sync-cloud": ["zalo_sync", "cloud"],
    "cloud ls": ["zalo_cloud", "summary"],
    "cloud plan": ["zalo_cloud", "plan"],
    "cloud apply": ["zalo_cloud", "apply"],
};

/**
 * Whole groups whose subcommands map one to one onto a tool's actions, the CLI name with `_` for `-`: listed by group
 * so a new subcommand there needs its action (or an entry above) and nothing else.
 */
const BY_NAME = {
    group: "zalo_group",
    conv: "zalo_conversation",
    profile: "zalo_profile",
    "auto-reply": "zalo_auto_reply",
    "quick-msg": "zalo_quick_message",
    catalog: "zalo_catalog",
    bank: "zalo_bank",
};

/**
 * Personal commands that stay CLI-only, and why. Mirrored in skills/zalo-cli/references/mcp-tools.md and
 * INSTALLATION.{md,vi.md}.
 */
const CLI_ONLY = {
    ...OFFICIAL_CLI_ONLY,
    login: "logging in is a QR scan by the owner; the MCP server serves an account already logged in",
    logout: "ends the session the MCP server itself runs on",
    status: "local login state; zalo_lookup_user `self` reads the account",
    "account list": "the accounts on this machine: the server serves one",
    "account login": "a QR login, as `login`",
    "account switch": "the server serves one account; switching is a restart",
    "account remove": "deletes the account's credentials and data on this machine",
    "account info": "local account registry",
    "account export": "exports credentials: never handed to an agent",
    "account security status":
        "how this machine protects the account's files at rest: an operator's question, not an agent's; it names local paths and the key provider",
    "cloud key status":
        "whether a cloud key and an end-to-end-encryption device are stored on this machine: an operator's view",
    "cloud key forget": "forgets the stored cloud key or device identity on this machine: an operator's step",
    "cloud key devices":
        "lists the account's end-to-end-encryption devices: an operator's check before registering one, not an agent's",
    "cloud key setup":
        "registers an account-visible end-to-end-encryption device and fetches the cloud key from the phone (owner approves on the phone): an operator's step, never an agent's; agents open stored items through zalo_view_media with the sealed key",
    "account security migrate": "seals this machine's files at rest: an operator's step, run once after an upgrade",
    "account security rekey": "replaces the keys protecting this machine's files: an operator's step, never an agent's",
    "account security provider": "moves the account's keys to another key store on this machine: an operator's step",
    "db query":
        "raw SQL over the cache (hidden chats only with the PIN): an operator's or a bot's tool on the machine; agents read through zalo_get_history / zalo_search_messages",
    "db backup": "writes a copy of the encrypted database to a path on this machine: an operator's step",
    "db export": "writes the database to a path on this machine, decrypted with --plaintext: never handed to an agent",
    "db verify":
        "a full integrity scan of the cache: an operator's check; the actions an agent takes already check the row they act on",
    "policy get": "reads the runtime policy an operator or console sets: an agent never sees or changes its own limits",
    "policy set":
        "changes the runtime policy (limits, confirm mode, links): never an agent's, so it cannot raise its own",
    "policy unset": "changes the runtime policy: never an agent's, so it cannot lift its own limits",
    "policy token": "makes the admin API's own credential: an operator's step, never handed to an agent",
    "db purge":
        "deletes cached data for good under the quota and retention rules: an operator's step, never an agent's",
    "db purge-media": "deletes stored photos and files for good: an operator's or a console's step, never an agent's",
    "db media-use":
        "a console's storage page asks for it (the fleet controller's /media-use); an agent has no use for it",
    "db media-cleanup":
        "deletes stored photos and files for good, or packs them unencrypted: an operator's or a console's step, never an agent's",
    "profile lost-focus": "a client-presence signal, meaningless for a server",
    listen: "the MCP server is itself the listener (zalo_get_messages, zalo_wait_for_message)",
    "mcp start": "starts the MCP server",
    "mcp webhook status": "operates the webhook outbox of the daemon, from the machine",
    "mcp webhook list": "operates the webhook outbox of the daemon, from the machine",
    "mcp webhook retry": "operates the webhook outbox of the daemon, from the machine",
    "mcp webhook purge": "operates the webhook outbox of the daemon, from the machine",
    "mcp approver": "sets the human approver's password: an agent must never hold or change it",
    "fleet ports": "manages several daemons on the machine",
    "fleet status": "manages several daemons on the machine",
    "fleet start": "manages several daemons on the machine",
    "fleet stop": "manages several daemons on the machine",
    "fleet restart": "manages several daemons on the machine",
    "fleet generate": "writes service files on the machine",
    "fleet purge": "a machine's timer job across every account, beside their daemons",
    "fleet serve": "the host's account-lifecycle admin API: an operator's or a console's, behind the admin credential",
    "presence status": "the daemon's socket presence on the machine: an operator's view",
    "presence wake": "opens the daemon's socket on purpose: an operator's override, never an agent's",
    "presence park": "closes the daemon's socket on purpose: an operator's override, never an agent's",
    "session renew":
        "opens a link that logs the account in again: an operator's step, done by scanning with the account's phone; the agent sees the link in session_expiring",
    update: "updates the installed package",
    "cloud get":
        "needs the account's cloud key (a secret derived from the owner's PIN), which must never pass through an agent or a tool input",
};

let leaves;
before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    const src = readFileSync(resolve(ROOT, "src/index.js"), "utf8");
    const imports = [...src.matchAll(/import \{ (register\w+) \} from "(\.\/commands\/[\w-]+\.js)";/g)];
    const calls = new Set([...src.matchAll(/^(register\w+)\(program\);/gm)].map((m) => m[1]));
    const program = new Command();
    for (const [, name, file] of imports) {
        if (!calls.has(name)) continue;
        (await import(pathToFileURL(resolve(ROOT, "src", file)).href))[name](program);
    }
    leaves = [...src.matchAll(/^\s*\.command\("([\w-]+)"\)/gm)].map((m) => m[1]);
    const walk = (cmd, path) => {
        for (const c of cmd.commands) {
            const p = [...path, c.name()];
            if (c.commands.length) walk(c, p);
            else leaves.push(p.join(" "));
        }
    };
    walk(program, []);
});

const { tools } = tool();

/** The input that picks a tool's action: `action`, zalo_read/zalo_write's `name`, or zalo_sync's `stage`. */
function selector(name) {
    const props = z.toJSONSchema(tools.get(name).meta.inputSchema, { io: "input", unrepresentable: "any" }).properties;
    for (const key of ["action", "name", "stage", "command"])
        if (props?.[key]?.enum) return { key, values: props[key].enum };
    return null;
}

/** Zalo's official APIs: every command is zalo_official's `command` of the same name. */
const OFFICIAL = new Set(["oa", "zbs", "social", "bot"]);

/** The MCP target of a command, from the explicit map, its group's one-to-one tool, or zalo_official. */
function targetOf(leaf) {
    if (CLI_ONLY[leaf]) return null;
    if (MCP_FOR[leaf]) return MCP_FOR[leaf];
    const [group, sub] = leaf.split(" ");
    if (OFFICIAL.has(group)) return ["zalo_official", leaf];
    if (sub && BY_NAME[group]) return [BY_NAME[group], sub.replace(/-/g, "_")];
    return null;
}

describe("every CLI command has an MCP action, or a reason it has none", () => {
    it("walks a plausible tree", () => {
        assert.ok(leaves.length > 280, `only ${leaves.length} commands`);
    });

    it("maps or excludes every command", () => {
        const unmapped = leaves.filter((l) => !targetOf(l) && !CLI_ONLY[l]);
        assert.deepEqual(unmapped, [], "add an MCP action for it, or a CLI_ONLY entry with the reason");
    });

    it("maps each one to a tool that exists, and an action that tool takes", () => {
        const bad = [];
        for (const leaf of leaves) {
            const t = targetOf(leaf);
            if (!t) continue;
            const [name, action] = t;
            if (!tools.has(name)) {
                bad.push(`${leaf} -> ${name} (no such tool)`);
                continue;
            }
            if (action === undefined) continue;
            const sel = selector(name);
            if (!sel || !sel.values.includes(action)) bad.push(`${leaf} -> ${name} ${action} (no such action)`);
        }
        assert.deepEqual(bad, []);
    });

    it("lists only commands that exist, and never one both ways", () => {
        const known = new Set(leaves);
        const stale = [...Object.keys(MCP_FOR), ...Object.keys(CLI_ONLY)].filter((l) => !known.has(l));
        assert.deepEqual(stale, [], "a renamed or removed command is still listed here");
        assert.deepEqual(
            Object.keys(CLI_ONLY).filter((l) => MCP_FOR[l]),
            [],
            "a CLI-only command must not also have an MCP mapping",
        );
    });
});
