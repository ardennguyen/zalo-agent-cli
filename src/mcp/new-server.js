/**
 * The one place an MCP server instance is made, for both transports (stdio and HTTP) and both protocol eras
 * (2026-07-28 and the 2025-11-25 family), so every client is told the same thing: the server's instructions
 * (src/mcp/instructions.js), what the caller is told about itself among the account's agents (src/mcp/agents.js
 * inboxInstructions), the extensions it serves (src/mcp/server-extensions.js), and how long a client may keep its
 * lists.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { ELICIT_TIMEOUT_MS } from "../core/confirm-guard.js";
import { requestStateCodec, serverSkills, tasksExtensionFor } from "./server-extensions.js";

/**
 * How long a client may keep each list (2026-07-28 `ttlMs`/`cacheScope`): the tools and the discovery answer do not
 * change while a server runs; they are this caller's own (private).
 */
export const CACHE_HINTS = Object.freeze({
    "server/discover": { ttlMs: 3600_000, cacheScope: "private" },
    "tools/list": { ttlMs: 3600_000, cacheScope: "private" },
    "resources/list": { ttlMs: 300_000, cacheScope: "private" },
    "resources/templates/list": { ttlMs: 3600_000, cacheScope: "private" },
});

/**
 * A tools/list result made shorter for the model reading it, saying the same: no `$schema` key on each tool's schemas
 * (the dialect is the protocol's own), no `minLength: 1` on a string (the server still refuses an empty one, with a
 * reply that says so), and no bound of a whole number that is only the largest one JavaScript counts to. 39 tools would
 * repeat them a few hundred times.
 *
 * @param {object} result
 * @returns {object}
 */
export function compactToolList(result) {
    if (!Array.isArray(result?.tools)) return result;
    const compact = (node) => {
        if (Array.isArray(node)) return node.map(compact);
        if (!node || typeof node !== "object") return node;
        const out = {};
        for (const [k, v] of Object.entries(node)) {
            if (k === "$schema") continue;
            if (k === "minLength" && v === 1 && node.type === "string") continue;
            if (k === "maximum" && v === Number.MAX_SAFE_INTEGER) continue;
            if (k === "minimum" && v === Number.MIN_SAFE_INTEGER) continue;
            out[k] = compact(v);
        }
        return out;
    };
    return {
        ...result,
        tools: result.tools.map((t) => ({
            ...t,
            ...(t.inputSchema && { inputSchema: compact(t.inputSchema) }),
            ...(t.outputSchema && { outputSchema: compact(t.outputSchema) }),
        })),
    };
}

/**
 * @param {string} version - the package version, reported as the server's version
 * @param {string} [callerInstructions] - lines about this caller, after the server's own ("" for none)
 * @param {{accountDir?: string|null, tasks?: boolean, skills?: boolean}} [o] - the account folder (where tasks are
 *   kept); `tasks`/`skills` false leave that extension out
 * @returns {McpServer} a server with no tools registered yet
 */
export function newMcpServer(
    version,
    callerInstructions = "",
    { accountDir = null, tasks = true, skills = true } = {},
) {
    const extensions = [];
    if (tasks) extensions.push(tasksExtensionFor(accountDir));
    const catalog = skills ? serverSkills() : null;
    if (catalog) extensions.push(catalog);
    const server = new McpServer(
        { name: "zalo-agent", version },
        {
            instructions: callerInstructions ? `${SERVER_INSTRUCTIONS}\n${callerInstructions}` : SERVER_INSTRUCTIONS,
            capabilities: { tools: {} },
            cacheHints: CACHE_HINTS,
            // A guarded action's form answer comes back with the state this server sealed (src/core/confirm-guard.js).
            requestState: { verify: (state, ctx) => requestStateCodec.verify(state, ctx) },
            // On a 2025-era connection the SDK asks the form itself; a person gets as long as an elicitation always had.
            inputRequired: { roundTimeoutMs: ELICIT_TIMEOUT_MS },
            extensions,
        },
    );
    // The tool list a client reads, without the keys that only repeat (compactToolList).
    server.server.use("tools/list", async (request, ctx, next) => compactToolList(await next(request, ctx)));
    server.tasks = tasks ? extensions[0] : null;
    return server;
}
