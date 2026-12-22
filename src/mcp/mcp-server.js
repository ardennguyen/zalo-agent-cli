/**
 * The MCP server over stdio. `serveStdio` (SDK 2.x) owns the connection: a 2026-07-28 client opens with
 * `server/discover`, a 2025-era client with `initialize`, and one server instance from the factory below is pinned to
 * the connection either way (plus a discarded probe instance when a client tries discovery first).
 */

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { registerTools } from "./mcp-tools.js";
import { newMcpServer } from "./new-server.js";
import { loadServerSkills } from "./server-extensions.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// __ZALO_PKG_VERSION__ is substituted by esbuild in the published bundle (scripts/build.mjs); undefined from source.
const pkg = {
    version:
        typeof __ZALO_PKG_VERSION__ !== "undefined"
            ? __ZALO_PKG_VERSION__
            : JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")).version,
};

/**
 * Create and start MCP server with stdio transport.
 * All logs MUST use console.error() — stdout is reserved for MCP protocol.
 * @param {object} api - session object
 * @param {import("./message-buffer.js").MessageBuffer} buffer
 * @param {import("./thread-filter.js").ThreadFilter} filter
 * @param {object} config - MCP config
 * @param {import("./thread-name-cache.js").ThreadNameCache} [nameCache] - Thread name cache
 * @param {string} [accountDir] - account data dir, for cache reads and media paths
 * @param {object} [stageLock] - the daemon's one-stage-at-a-time lock (daemon-channel.js)
 * @param {object} [syncJobs] - account-local sync tracker shared by all MCP requests
 * @param {{presence?: object|null}} [extras] - the daemon's presence (src/core/daemon-presence.js)
 * @returns {Promise<import("@modelcontextprotocol/server/stdio").StdioServerHandle>} the connection (its `close()`)
 */
export async function createMCPServer(
    api,
    buffer,
    filter,
    config,
    nameCache,
    accountDir,
    stageLock,
    syncJobs,
    extras = {},
) {
    // A local stdio server has one caller: `stdio`, or `stdio:<name>` with ZALO_MCP_AGENT (src/mcp/agents.js).
    const name = String(process.env.ZALO_MCP_AGENT ?? "")
        .trim()
        .toLowerCase();
    const caller = { credential: /^[a-z0-9][a-z0-9-]{0,23}$/.test(name) ? `stdio:${name}` : "stdio" };
    // The skills are read once, before the first client connects (src/mcp/server-extensions.js).
    await loadServerSkills();
    const factory = () => {
        const server = newMcpServer(pkg.version, extras?.instructionsFor ? extras.instructionsFor(caller) : "", {
            accountDir: accountDir ?? null,
        });
        server.caller = caller;
        registerTools(server, api, buffer, filter, config, nameCache, accountDir, stageLock, syncJobs, extras);
        return server;
    };
    const handle = serveStdio(factory, {
        onerror: (e) => console.error("[mcp-server] stdio:", e?.message ?? String(e)),
    });

    console.error("[mcp-server] MCP server connected via stdio transport");

    return handle;
}
