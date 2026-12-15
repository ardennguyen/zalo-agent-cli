/**
 * An account stopped through the admin API stays stopped until an explicit start (src/core/stop-hold.js).
 *
 * Production: `POST /zalo/admin/accounts/<id>/stop` stopped the account's unit, and within a minute a Zalo Bot event
 * (`bots/wake`) started it again. Asserted here, against the real controller on a port-0 server and the real hold file:
 * the stop writes the hold and says it holds; a bot wake, a second controller (a restart of `fleet serve`) and the lease
 * reconciler all leave the account down; a daemon systemd starts while it is held exits with STOP_HELD, which the unit
 * neither restarts nor counts as failed; and the explicit start releases the hold, after which a wake starts it again.
 *
 * Every id here is fake.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import { buildControllerApp } from "../../src/core/fleet-serve.js";
import { createLeaseReconciler } from "../../src/core/fleet-lease.js";
import { UNIT_TEMPLATE } from "../../src/core/fleet-templates.js";
import { EXIT_CODE } from "../../src/core/exit-codes.js";
import { clearStopHold, exitIfStopHeld, readStopHold, stopHoldFile, writeStopHold } from "../../src/core/stop-hold.js";

const A = "1000000000000000961";
const B = "1000000000000000962";
const ADMIN = "admin-token-stophold-abcdef";
const ROOT = mkdtempSync(join(tmpdir(), "zalo-stop-hold-"));
const dirOf = (id) => join(ROOT, id);
const servers = [];

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    for (const id of [A, B]) mkdirSync(dirOf(id), { recursive: true });
});
after(() => {
    for (const s of servers) {
        s.closeAllConnections?.();
        s.close();
    }
    rmSync(ROOT, { recursive: true, force: true });
});

/** The hold store `fleet serve` wires, over this file's account folders. */
const fileHold = {
    hold: (id, via) => writeStopHold(dirOf(id), { via }),
    release: (id) => clearStopHold(dirOf(id)),
    held: (id) => readStopHold(dirOf(id)),
};

/** A controller on a real server; no daemon runs (the relay finds none), its driver calls recorded. */
async function rig({ stopHold = fileHold } = {}) {
    const calls = [];
    const controller = createFleetController({
        driver: {
            kind: "fake",
            start: async (id) => (calls.push(["start", id]), { ok: true, detail: "started" }),
            stop: async (id) => (calls.push(["stop", id]), { ok: true, detail: "stopped" }),
            restart: async (id) => (calls.push(["restart", id]), { ok: true, detail: "restarted" }),
            status: async () => ({ running: false, state: "inactive" }),
        },
        listAccounts: () => [{ ownId: A }, { ownId: B }],
        probe: async () => ({ running: false, pid: null, health: null }),
        relay: async () => null,
        runCli: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        stopHold,
        log: () => {},
    });
    const { app } = buildControllerApp({
        controller,
        env: { ZALO_MCP_ADMIN_TOKEN: ADMIN },
        agentHashes: new Set([createHash("sha256").update("agent-token-unused-000").digest("hex")]),
        log: () => {},
    });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/zalo/admin`;
    const call = async (path, method = "POST") => {
        const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${ADMIN}` } });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { calls, call, controller };
}

describe("the stop hold file", () => {
    it("is written, read and released; a damaged one still holds", () => {
        const dir = dirOf(B);
        assert.equal(readStopHold(dir), null);
        writeStopHold(dir, { via: "admin-api", at: 1_765_000_000_000 });
        assert.deepEqual(readStopHold(dir), { at: 1_765_000_000_000, via: "admin-api" });
        writeFileSync(stopHoldFile(dir), "{not json");
        assert.ok(readStopHold(dir), "a hold whose file is damaged was dropped");
        assert.equal(clearStopHold(dir), true);
        assert.equal(readStopHold(dir), null);
        assert.equal(clearStopHold(dir), false, "nothing to release");
    });

    it("a daemon systemd starts while held exits STOP_HELD; any other start, or no hold, runs", () => {
        const dir = dirOf(B);
        const exits = [];
        const lines = [];
        const run = (env) =>
            exitIfStopHeld({ ownId: B, accountDir: dir, env, log: (l) => lines.push(l), exit: (c) => exits.push(c) });
        writeStopHold(dir, { via: "admin-api" });
        try {
            assert.equal(run({ INVOCATION_ID: "0123abcd" }), true);
            assert.deepEqual(exits, [EXIT_CODE.STOP_HELD]);
            assert.match(lines[0], /stopped on purpose/);
            assert.equal(run({}), false, "a start by hand or by the controller's spawn is explicit");
        } finally {
            clearStopHold(dir);
        }
        assert.equal(run({ INVOCATION_ID: "0123abcd" }), false, "no hold: a unit's start runs");
        assert.deepEqual(exits, [EXIT_CODE.STOP_HELD]);
    });

    it("the unit neither restarts a held daemon nor marks it failed", () => {
        assert.equal(EXIT_CODE.STOP_HELD, 6);
        const prevent = /^RestartPreventExitStatus=(.*)$/m.exec(UNIT_TEMPLATE)?.[1].split(/\s+/) ?? [];
        assert.ok(prevent.includes(String(EXIT_CODE.STOP_HELD)), `RestartPreventExitStatus=${prevent.join(" ")}`);
        const success = /^SuccessExitStatus=(.*)$/m.exec(UNIT_TEMPLATE)?.[1].split(/\s+/) ?? [];
        assert.ok(success.includes(String(EXIT_CODE.STOP_HELD)));
    });
});

describe("POST /accounts/<id>/stop holds until an explicit start", () => {
    it("the stop says it holds; a bot wake, a restarted controller and GET /accounts all keep it down", async () => {
        const { calls, call } = await rig();
        const stop = await call(`/accounts/${A}/stop`);
        assert.equal(stop.status, 200);
        assert.equal(stop.body.held, true);
        assert.match(stop.body.note, new RegExp(`/zalo/admin/accounts/${A}/start`));
        assert.ok(existsSync(stopHoldFile(dirOf(A))), "the hold is not on disk");

        // The production undo: a bot event for the stopped account started it within a minute.
        const wake = await call(`/accounts/${A}/bots/wake`);
        assert.deepEqual([wake.status, wake.body.code, wake.body.reason], [409, "BOT_IDLE", "stopped"]);
        assert.deepEqual(calls, [["stop", A]], "the wake started the account");

        // `fleet serve` restarted: the hold is read from disk, not from memory.
        const second = await rig();
        const again = await second.call(`/accounts/${A}/bots/wake`);
        assert.equal(again.status, 409);
        assert.deepEqual(second.calls, []);
        const list = await second.call("/accounts", "GET");
        assert.deepEqual(
            list.body.accounts.map((a) => [a.accountId, a.held]),
            [
                [A, true],
                [B, false],
            ],
        );
    });

    it("an explicit start releases the hold; then a bot wake starts the account again", async () => {
        const { calls, call } = await rig();
        await call(`/accounts/${A}/stop`);
        const start = await call(`/accounts/${A}/start`);
        assert.deepEqual([start.status, start.body.released], [200, true]);
        assert.equal(readStopHold(dirOf(A)), null);
        await call(`/accounts/${A}/stop`);
        const restart = await call(`/accounts/${A}/restart`);
        assert.deepEqual([restart.status, restart.body.released], [200, true]);
        await call(`/accounts/${A}/stop`);
        await call(`/accounts/${A}/start`);
        const wake = await call(`/accounts/${A}/bots/wake`);
        assert.deepEqual([wake.status, wake.body.started], [202, true]);
        assert.deepEqual(calls, [
            ["stop", A],
            ["start", A],
            ["stop", A],
            ["restart", A],
            ["stop", A],
            ["start", A],
            ["start", A],
        ]);
    });

    it("a hold that cannot be written fails the stop and stops nothing", async () => {
        const { calls, call } = await rig({
            stopHold: {
                ...fileHold,
                hold: () => {
                    throw new Error("read-only file system");
                },
            },
        });
        const r = await call(`/accounts/${B}/stop`);
        assert.deepEqual([r.status, r.body.code], [500, "STOP_HOLD_FAILED"]);
        assert.deepEqual(calls, []);
    });
});

describe("the lease reconciler leaves a held account down", () => {
    it("does not start it though this engine holds its lease, and starts it once the hold is released", async () => {
        const calls = [];
        let running = false;
        const now = 1_765_000_000_000;
        const r = createLeaseReconciler({
            driver: {
                start: async (id) => (calls.push(["start", id]), (running = true), { ok: true, detail: "started" }),
                stop: async (id) => (calls.push(["stop", id]), (running = false), { ok: true, detail: "stopped" }),
                status: async () => ({ running, state: running ? "active" : "inactive" }),
            },
            listAccounts: () => [{ ownId: A }],
            readLeases: () => ({ accounts: new Map([[A, { token: 3, deadlineMs: now + 600_000 }]]) }),
            held: (id) => Boolean(readStopHold(dirOf(id))),
            now: () => now,
            refreshMs: 0,
        });
        writeStopHold(dirOf(A), { via: "admin-api" });
        await r.tick();
        await r.tick();
        assert.deepEqual(calls, [], "a held account was started by its lease");
        clearStopHold(dirOf(A));
        await r.tick();
        assert.deepEqual(calls, [["start", A]]);
    });
});
