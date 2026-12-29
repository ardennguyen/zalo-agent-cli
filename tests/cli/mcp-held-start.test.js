/**
 * A daemon started after a kick (a rebuild, a crash, a reboot) stays off Zalo (owner, 2026-12-09): with the account's
 * `kicked.json` present, `mcp start` logs in to nothing, serves its port, and says `kicked`, until a take-back. The
 * account here has no saved login at all: any login attempt would end the start with "No saved credentials".
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { kickFile, writeKickMarker } from "../../src/core/kick-marker.js";
import { runCli } from "../helpers/cli.js";

const OWN = "1000000000000000731";
// Below the range the system gives to servers on port 0 (from 32768 on Linux): the other suites run beside this one.
const PORT = 20000 + Math.floor(Math.random() * 10000);

before(() => {
    assertSandboxed(CONFIG_DIR);
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(
        join(CONFIG_DIR, "accounts.json"),
        JSON.stringify([{ ownId: OWN, name: "Example Held", proxy: null, active: true }]),
    );
    const dir = getAccountDir(OWN);
    mkdirSync(dir, { recursive: true });
    writeKickMarker(kickFile(dir), { via: "frame-3000", at: Date.now() - 60_000 });
});

describe("mcp start with the account's kick marker present", () => {
    it("opens no Zalo connection, answers on its port, and stays kicked", async () => {
        let health = null;
        const run = runCli(
            ["--account", OWN, "mcp", "start", "--http", String(PORT), "--auth", "held-start-test-token-0001"],
            { home: SANDBOX_HOME, timeout: 45_000, env: { ZALO_PRESENCE_MODE: "always-on" } },
        );
        const t0 = Date.now();
        while (!health && Date.now() - t0 < 40_000) {
            await new Promise((r) => setTimeout(r, 500));
            try {
                // A bounded wait: a request that another server on this port took, and never answers, would hold the loop.
                const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2000) });
                if (r.ok) health = await r.json();
            } catch {
                /* not up yet */
            }
        }
        const out = await run;
        assert.ok(health, `the daemon never answered on its port:\n${out.all.slice(-3000)}`);
        assert.equal(health.socket, "kicked");
        assert.match(out.all, /starting with no Zalo connection/);
        assert.doesNotMatch(out.all, /login failed|No saved credentials/i, "a login was attempted");
        assert.match(out.all, /account_state|kicked/);
    });
});
