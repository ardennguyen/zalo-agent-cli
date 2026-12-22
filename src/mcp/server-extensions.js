/**
 * What each MCP request can do, decided per call from what its client declared (protocol revision 2026-07-28 carries
 * the client's capabilities on every request; a 2025-era client declared them once, at `initialize`), and the server
 * extensions this server offers:
 *
 * - **Confirmation forms** (form elicitation): a 2026-07-28 request that declares `elicitation.form` gets a guarded
 *   action's question back as `input_required` (src/core/confirm-guard.js); its `requestState` is sealed with an HMAC
 *   (the SDK's codec, a per-process key) and bound to the caller, so a client cannot forge or replay an approval for
 *   another caller, tool or set of arguments.
 * - **Tasks** (io.modelcontextprotocol/tasks): a request that declares the extension gets a long job (zalo_sync) as a
 *   task, kept in the account folder (./task-store.js); otherwise the job and zalo_sync_status, as before.
 * - **Skills** (io.modelcontextprotocol/skills): the `skills/` folder of the package, served when it holds a skill.
 *   A skill whose frontmatter metadata says `"mcp": "false"` is for shell use and is not served: `zalo-cli`
 *   teaches the `zalo-agent` commands, which an MCP client already has as the zalo_* tools (owner, 2026-12-22).
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec } from "@modelcontextprotocol/server";
import { TasksExtension, declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";
import { FileTaskStore, TASKS_FILE } from "./task-store.js";

/** How long an approval form's state is valid (a person answers within this). */
export const REQUEST_STATE_TTL_SEC = 300;

/**
 * The caller a request's state is bound to: the credential the HTTP transport found (src/mcp/mcp-http-transport.js
 * passes it as `authInfo.clientId`), else this process's one stdio caller.
 *
 * @param {object} ctx - the SDK's ServerContext
 * @returns {string}
 */
export function principalOf(ctx) {
    return String(ctx?.http?.authInfo?.clientId ?? "stdio");
}

/** The process's request-state codec: HMAC-SHA256, a random key per process, bound to the caller. */
export const requestStateCodec = createRequestStateCodec({
    key: randomBytes(32),
    ttlSeconds: REQUEST_STATE_TTL_SEC,
    bind: (ctx) => `${ctx?.mcpReq?.method ?? ""}\0${principalOf(ctx)}`,
});

/**
 * What the request's client declared: on a 2026-07-28 request its own envelope, else what the connection's client
 * declared at `initialize` (a stateless 2025-era HTTP request has neither: nothing).
 *
 * @param {object} [server] - the McpServer
 * @param {object} [ctx] - the SDK's ServerContext of the call
 * @returns {{modern: boolean, capabilities: object}}
 */
export function clientOf(server, ctx) {
    const envelope = ctx?.mcpReq?.envelope;
    if (envelope && typeof envelope === "object") {
        const caps = envelope[CLIENT_CAPABILITIES_META_KEY];
        return { modern: true, capabilities: caps && typeof caps === "object" ? caps : {} };
    }
    let caps = null;
    try {
        caps = server?.server?.getClientCapabilities?.() ?? null;
    } catch {
        caps = null;
    }
    return { modern: false, capabilities: caps && typeof caps === "object" ? caps : {} };
}

/**
 * Whether this call can be answered with a form question in the call itself (2026-07-28 `input_required`).
 *
 * @param {object} [server]
 * @param {object} [ctx]
 * @returns {boolean}
 */
export function asksInCall(server, ctx) {
    const c = clientOf(server, ctx);
    return c.modern && Boolean(c.capabilities?.elicitation?.form);
}

/**
 * Whether this call's client declared the tasks extension (2026-07-28 only).
 *
 * @param {object} [ctx]
 * @returns {boolean}
 */
export function wantsTask(ctx) {
    try {
        return Boolean(ctx?.mcpReq) && declaresTasksExtension(ctx);
    } catch {
        return false;
    }
}

const taskExtensions = new Map();

/**
 * The tasks extension of an account: one per account folder in this process (its store is the account's file), or
 * one in memory when there is no folder.
 *
 * @param {string|null} accountDir
 * @returns {TasksExtension}
 */
export function tasksExtensionFor(accountDir) {
    const key = accountDir || "";
    let ext = taskExtensions.get(key);
    if (!ext) {
        const store = new FileTaskStore({ file: accountDir ? join(accountDir, TASKS_FILE) : null });
        ext = new TasksExtension(store, {
            // A sync job runs for minutes to an hour: the task is kept a day, polled every 5 s.
            defaultTtlMs: 24 * 3600_000,
            defaultPollIntervalMs: 5_000,
            principal: (ctx) => principalOf(ctx),
        });
        taskExtensions.set(key, ext);
    }
    return ext;
}

/**
 * The folder the skills are served from: `ZALO_MCP_SKILLS_DIR`, else the package's own `skills/` (beside `src/` from
 * a checkout, beside `dist/` in the published package).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function skillsRoot(env = process.env) {
    if (env.ZALO_MCP_SKILLS_DIR) return env.ZALO_MCP_SKILLS_DIR;
    const here = dirname(fileURLToPath(import.meta.url));
    for (const c of [join(here, "../../skills"), join(here, "../skills")]) if (existsSync(c)) return c;
    return null;
}

/**
 * Whether a SKILL.md is served over MCP: not when its frontmatter's `metadata` (one line of JSON) has
 * `"mcp": "false"`. A skill for shell use (`zalo-cli`) says so; it would repeat the zalo_* tools as CLI commands.
 *
 * @param {string} text - the SKILL.md
 * @returns {boolean}
 */
export function servedOverMcp(text) {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    const line = fm && /^metadata:[ \t]*(\{.*\})[ \t]*$/m.exec(fm[1]);
    if (!line) return true;
    try {
        return JSON.parse(line[1])?.mcp !== "false";
    } catch {
        return true;
    }
}

/**
 * The skills folder as the SDK reads it, without the skills that are not served over MCP: they are left out of the
 * root listing and their files cannot be read.
 *
 * @param {string} root
 * @returns {{list: (dir: string) => Promise<object[]>, read: (path: string) => Promise<Uint8Array>}}
 */
export function mcpSkillFiles(root) {
    const files = nodeSkillFiles(root);
    const hidden = new Set(
        readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .filter((d) => {
                const md = join(root, d.name, "SKILL.md");
                return existsSync(md) && !servedOverMcp(readFileSync(md, "utf8"));
            })
            .map((d) => d.name),
    );
    return {
        async list(dir) {
            const entries = await files.list(dir);
            return dir === "" ? entries.filter((e) => !hidden.has(e.name)) : entries;
        },
        async read(path) {
            if (hidden.has(path.split("/")[0])) throw new Error(`${path} is not served over MCP`);
            return files.read(path);
        },
    };
}

let skillsLoad = null;
let skillsCatalog = null;

/**
 * Load the skills once (later calls return the same promise), leaving out those for shell use (`servedOverMcp`). A
 * missing or empty folder, or one that fails to load, serves no skills and is no error.
 *
 * @param {{root?: string|null}} [o]
 * @returns {Promise<object|null>} the SDK's SkillCatalog, or null
 */
export function loadServerSkills({ root = skillsRoot() } = {}) {
    if (skillsLoad) return skillsLoad;
    skillsLoad = (async () => {
        if (!root || !existsSync(root)) return null;
        try {
            const folders = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
            if (!folders.length) return null;
            const catalog = await SkillsExtension.load(mcpSkillFiles(root), {
                cacheHint: { ttlMs: 3600_000, cacheScope: "private" },
                onWarning: (w) => console.error(`[mcp-skills] ${w?.message ?? String(w)}`),
            });
            if (!catalog?.entries?.length) return null;
            skillsCatalog = catalog;
            console.error(`[mcp-skills] serving ${catalog.entries.length} skill(s) from the skills folder`);
            return catalog;
        } catch (e) {
            console.error(`[mcp-skills] the skills could not be loaded (${e.message}); serving none`);
            return null;
        }
    })();
    return skillsLoad;
}

/** The loaded skills catalog, or null (not loaded yet, or none). */
export function serverSkills() {
    return skillsCatalog;
}

/** Forget the loaded skills (tests). */
export function resetServerSkills() {
    skillsLoad = null;
    skillsCatalog = null;
}
