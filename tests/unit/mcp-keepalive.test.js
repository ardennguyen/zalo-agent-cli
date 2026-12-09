/**
 * The MCP HTTP server keeps an idle kept-alive connection open longer than a proxy in front keeps its idle upstream
 * connections (src/mcp/mcp-http-transport.js keepAlive): a proxy reusing a socket the server already closed gets a reset,
 * then answers 502 to a POST it cannot retry. Node's default (5 s) was shorter than any proxy's.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createHTTPServer, KEEP_ALIVE_MS } from "../../src/mcp/mcp-http-transport.js";

/** One GET on the given agent: {status, reused} (reused: the request went out on a kept-alive socket). */
function get(agent, port) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port, path: "/health", agent }, (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, reused: req.reusedSocket }));
        });
        req.on("error", reject);
    });
}

describe("MCP HTTP server keep-alive", () => {
    before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

    it("keeps idle connections longer than a gate in front keeps its own (30 s)", () => {
        assert.ok(KEEP_ALIVE_MS > 30_000, `keep-alive ${KEEP_ALIVE_MS} ms must outlast the gate's 30 s`);
    });

    it("serves a second request on the same socket after more than Node's default 5 s idle", async () => {
        const server = createHTTPServer(
            () => {},
            { buffer: { getStats: () => [] } },
            0,
            "tok-0123456789abcdef",
            "127.0.0.1",
        );
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        try {
            if (!server.listening) await once(server, "listening");
            const { port } = server.address();
            assert.equal(server.keepAliveTimeout, KEEP_ALIVE_MS);
            assert.ok(server.headersTimeout > server.keepAliveTimeout, "headers timeout outlasts the idle timeout");
            const first = await get(agent, port);
            assert.equal(first.status, 200);
            await new Promise((r) => setTimeout(r, 6_000));
            const second = await get(agent, port);
            assert.equal(second.status, 200);
            assert.equal(second.reused, true, "the idle socket was still open and reused");
        } finally {
            agent.destroy();
            server.close();
        }
    });
});
