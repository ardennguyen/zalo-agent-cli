/**
 * The fleet controller (`fleet serve`, WP7): the supervisor drivers (a fake `systemctl`, a spawn stand-in), and the
 * admin routes on a real port-0 server: the admin credential only (an agent token refused), start/stop/restart,
 * the guard on logout and remove (one call does nothing; the token is single-use and expires), the relay to a
 * daemon's presence, and the SSE stream in order. Nothing here starts a daemon or opens a socket.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    createSpawnDriver,
    createSystemdDriver,
    detectSupervisor,
    supervisorOf,
    unitName,
} from "../../src/core/fleet-supervisor.js";
import { CONFIRM_TTL_MS, createFleetController } from "../../src/core/fleet-controller.js";
import { adminWebhook, buildControllerApp } from "../../src/core/fleet-serve.js";
import { createSessionNotices } from "../../src/core/session-notice.js";
import { accountIdentity, addAccount, updateAccountProfile } from "../../src/core/accounts.js";

const A = "1000000000000000971";
const B = "1000000000000000972";
const ADMIN = "admin-token-fedcba9876543210";
const AGENT = "agent-token-0123456789abcdef";
const servers = [];

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
after(() =>
    servers.forEach((s) => {
        s.closeAllConnections?.();
        s.close();
    }),
);

describe("supervisor drivers", () => {
    it("systemd: exact systemctl verbs on zalo-mcp@<id>.service, nothing else can be named", async () => {
        const calls = [];
        const d = createSystemdDriver({
            run: async (args) => {
                calls.push(args);
                return args[0] === "is-active"
                    ? { code: 0, stdout: "active\n", stderr: "" }
                    : { code: 0, stdout: "", stderr: "" };
            },
        });
        assert.equal((await d.start(A)).ok, true);
        await d.stop(A);
        await d.restart(A);
        assert.deepEqual(await d.status(A), { running: true, state: "active" });
        assert.deepEqual(calls, [
            ["start", `zalo-mcp@${A}.service`],
            ["stop", `zalo-mcp@${A}.service`],
            ["restart", `zalo-mcp@${A}.service`],
            ["is-active", `zalo-mcp@${A}.service`],
        ]);
        for (const bad of ["sshd", "1;reboot", "../x", "0123"]) assert.throws(() => unitName(bad));
        await assert.rejects(() => d.start("sshd"));
    });

    it("systemd: a failing systemctl is reported, not thrown", async () => {
        const d = createSystemdDriver({ run: async () => ({ code: 4, stdout: "", stderr: "Access denied" }) });
        const r = await d.start(A);
        assert.equal(r.ok, false);
        assert.match(r.detail, /Access denied/);
    });

    it("detectSupervisor: the variable wins, else systemd when it runs", () => {
        assert.equal(detectSupervisor({ env: { ZALO_FLEET_SUPERVISOR: "spawn" }, exists: () => true }), "spawn");
        assert.equal(detectSupervisor({ env: {}, exists: () => true }), "systemd");
        assert.equal(detectSupervisor({ env: {}, exists: () => false }), "spawn");
    });

    // G3: `fleet stop` of a unit's daemon must stop the unit (Restart=always undoes a plain stop), and `fleet
    // restart` must not spawn a second daemon beside it; an account with no unit stays a spawn.
    it("supervisorOf: per account, by its unit's state; the variable wins; no systemd means spawn", async () => {
        const calls = [];
        const show = (props) => async (args) => {
            calls.push(args);
            return { code: 0, stdout: props, stderr: "" };
        };
        const on = { env: {}, exists: () => true };
        const of = (props) => supervisorOf(A, { ...on, run: show(props) });
        assert.equal(await of("LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n"), "systemd");
        assert.equal(await of("LoadState=loaded\nActiveState=failed\nUnitFileState=disabled\n"), "systemd");
        assert.equal(await of("LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled\n"), "systemd");
        assert.equal(
            await of("LoadState=loaded\nActiveState=inactive\nUnitFileState=disabled\n"),
            "spawn",
            "a template installed but never used for this account",
        );
        assert.equal(await of("LoadState=not-found\nActiveState=inactive\nUnitFileState=\n"), "spawn");
        assert.deepEqual(calls[0], ["show", `zalo-mcp@${A}.service`, "--property=LoadState,ActiveState,UnitFileState"]);
        const failing = async () => ({ code: 1, stdout: "", stderr: "Failed to connect to bus" });
        assert.equal(await supervisorOf(A, { ...on, run: failing }), "spawn");
        const never = async () => assert.fail("systemctl is not asked");
        assert.equal(await supervisorOf(A, { env: {}, exists: () => false, run: never }), "spawn");
        assert.equal(
            await supervisorOf(A, { env: { ZALO_FLEET_SUPERVISOR: "systemd" }, exists: () => false, run: never }),
            "systemd",
        );
        assert.equal(
            await supervisorOf(A, { env: { ZALO_FLEET_SUPERVISOR: "spawn" }, exists: () => true, run: never }),
            "spawn",
        );
        await assert.rejects(supervisorOf("x; rm -rf /", { ...on, run: never }), /not an account id/);
    });

    it("spawn: start, stop, restart and status through the daemon helpers", async () => {
        const log = [];
        let running = false;
        const d = createSpawnDriver({
            spawnDaemon: async ({ args }) => {
                log.push(["spawn", args.at(-1)]);
                running = true;
                return { ok: true, pid: 4242 };
            },
            stopDaemon: async () => {
                log.push(["stop"]);
                const was = running;
                running = false;
                return { stopped: was, graceful: true, pid: 4242 };
            },
            daemonStatus: () => ({ running, pid: running ? 4242 : null }),
            accountDir: (id) => `/tmp/${id}`,
            argsFor: (id) => ["mcp", "start", "--account", id],
        });
        assert.match((await d.start(A)).detail, /pid 4242/);
        assert.deepEqual(await d.status(A), { running: true, state: "active", pid: 4242 });
        await d.restart(A);
        assert.deepEqual(log, [["spawn", A], ["stop"], ["spawn", A]]);
    });
});

/** A controller on a real server, its collaborators recorded. */
async function rig({ now = Date.now, accounts = [A, B], extra = {} } = {}) {
    const calls = [];
    const probes = new Map(accounts.map((id) => [id, { running: false, pid: null, health: null }]));
    const controller = createFleetController({
        driver: {
            kind: "fake",
            start: async (id) => (calls.push(["start", id]), { ok: true, detail: "started" }),
            stop: async (id) => (calls.push(["stop", id]), { ok: true, detail: "stopped" }),
            restart: async (id) => (calls.push(["restart", id]), { ok: true, detail: "restarted" }),
            status: async (id) => ({ running: Boolean(probes.get(id)?.running), state: "inactive" }),
        },
        listAccounts: () => accounts.map((ownId) => ({ ownId })),
        probe: async (id) => probes.get(id),
        relay: async (id, path, params) => (
            calls.push(["relay", id, path, params.action]),
            { ok: false, error: "this daemon does not take presence requests" }
        ),
        runCli: async (args) => (calls.push(["cli", ...args]), { code: 0, stdout: "{}", stderr: "" }),
        forget: (id) => calls.push(["forget", id]),
        log: () => {},
        now,
        ...extra,
    });
    const agentHashes = new Set([createHash("sha256").update(AGENT).digest("hex")]);
    const { app } = buildControllerApp({
        controller,
        env: { ZALO_MCP_ADMIN_TOKEN: ADMIN },
        agentHashes,
        log: () => {},
    });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/zalo/admin`;
    const call = async (path, { method = "GET", token = ADMIN, headers = {} } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { controller, calls, probes, call, base };
}

describe("controller routes", () => {
    it("takes the admin credential only: no token 401, an agent's token 401, no admin credential set 404", async () => {
        const { call } = await rig();
        assert.equal((await call("/accounts", { token: null })).status, 401);
        const agent = await call("/accounts", { token: AGENT });
        assert.equal(agent.status, 401);
        assert.match(agent.body.error, /agent credential/);
        assert.equal((await call("/accounts")).status, 200);
        const bare = createFleetController({
            driver: { kind: "fake" },
            listAccounts: () => [],
            probe: async () => ({}),
            relay: async () => null,
            runCli: async () => ({ code: 0 }),
        });
        const { app } = buildControllerApp({ controller: bare, env: {}, log: () => {} });
        const s = app.listen(0, "127.0.0.1");
        servers.push(s);
        await once(s, "listening");
        const r = await fetch(`http://127.0.0.1:${s.address().port}/zalo/admin/accounts`, {
            headers: { Authorization: `Bearer ${ADMIN}` },
        });
        assert.equal(r.status, 404);
    });

    it("lists each account's own Zalo name and phone as the registry keeps them (null when not known)", async () => {
        addAccount(A, "Alpha");
        addAccount(B, "Beta");
        updateAccountProfile(A, { name: "Alpha Renamed", phone: "0123456789" });
        const { call } = await rig({ extra: { describe: (id) => ({ ...accountIdentity(id), port: 3900 }) } });
        const list = await call("/accounts");
        assert.deepEqual(
            list.body.accounts.map((a) => [a.accountId, a.name, a.phone, a.port]),
            [
                [A, "Alpha Renamed", "0123456789", 3900],
                [B, "Beta", null, 3900],
            ],
        );
    });

    it("lists accounts with their polled state; start/stop/restart drive the supervisor", async () => {
        const { call, calls, controller, probes } = await rig();
        probes.set(A, { running: true, pid: 77, health: { socket: { state: "up" } } });
        await controller.poll();
        const list = await call("/accounts");
        assert.deepEqual(
            list.body.accounts.map((a) => [a.accountId, a.state]),
            [
                [A, "connected"],
                [B, "stopped"],
            ],
        );
        for (const verb of ["start", "stop", "restart"])
            assert.equal((await call(`/accounts/${A}/${verb}`, { method: "POST" })).status, 200);
        assert.deepEqual(calls, [
            ["start", A],
            ["stop", A],
            ["restart", A],
        ]);
        assert.equal(
            (await call(`/accounts/1000000000000000999/start`, { method: "POST" })).status,
            404,
            "not registered",
        );
    });

    it("a daemon that ended on a refused login (exit 4) is signed_out, not stopped", async () => {
        const { controller, probes } = await rig();
        probes.set(A, { running: false, kicked: false, revoked: true });
        await controller.poll();
        assert.equal(controller.states()[A], "signed_out");
        assert.equal(controller.states()[B], "stopped", "no marker: an ordinary stop");
        probes.set(A, { running: false, kicked: false, revoked: false });
        await controller.poll();
        assert.equal(controller.states()[A], "stopped", "a login cleared the marker");
    });

    it("a daemon that ended because Zalo locked the account is locked; a running one says it from its health", async () => {
        const { controller, probes } = await rig();
        probes.set(A, { running: false, kicked: false, revoked: true, locked: true });
        await controller.poll();
        assert.equal(controller.states()[A], "locked");
        probes.set(A, { running: true, health: { socket: { state: "locked", code: 210 } } });
        await controller.poll();
        assert.equal(controller.states()[A], "locked");
        probes.set(A, { running: false, kicked: false, revoked: false, locked: false });
        await controller.poll();
        assert.equal(controller.states()[A], "stopped", "a login cleared the marker");
    });

    it("a daemon that ended on Zalo's sign-in check says that, not signed_out", async () => {
        const { controller, probes } = await rig();
        probes.set(A, { running: false, kicked: false, revoked: false, clientCheck: true });
        await controller.poll();
        assert.equal(controller.states()[A], "client_check_required");
        probes.set(A, { running: true, health: { socket: { state: "client-check-required" } } });
        await controller.poll();
        assert.equal(controller.states()[A], "client_check_required");
    });

    it("a start after a kick is a takeover, said in the reply", async () => {
        const { call, controller, probes } = await rig();
        probes.set(A, { running: false, kicked: true });
        await controller.poll();
        const r = await call(`/accounts/${A}/start`, { method: "POST" });
        assert.equal(r.body.takeover, true);
    });

    it("a kicked daemon still up for its Zalo Bots: polled as kicked, never restarted by itself; a start is a restart (takeover)", async () => {
        const { call, calls, controller, probes } = await rig();
        probes.set(A, { running: true, pid: 77, health: { socket: { state: "kicked" } } });
        await controller.poll();
        await controller.poll();
        assert.equal(controller.states()[A], "kicked");
        assert.deepEqual(calls, [], "nothing restarts it on its own");
        const r = await call(`/accounts/${A}/start`, { method: "POST" });
        assert.deepEqual([r.status, r.body.takeover], [200, true]);
        assert.deepEqual(calls, [["restart", A]], "a start of a running kicked daemon restarts it");
    });

    it("logout is guarded: one call does nothing, the token works once, for that action and account only", async () => {
        const { call, calls } = await rig();
        const first = await call(`/accounts/${A}/logout`, { method: "POST" });
        assert.equal(first.status, 409);
        assert.equal(first.body.confirmationRequired, true);
        assert.match(first.body.effect, /^Signs this device out .* at Zalo \(the phone stops listing it\)/);
        assert.deepEqual(calls, [], "the first call changes nothing");
        const t = first.body.confirmToken;
        assert.equal(
            (await call(`/accounts/${B}/logout`, { method: "POST", headers: { "X-Confirm": t } })).status,
            409,
            "another account",
        );
        const ok = await call(`/accounts/${A}/logout`, { method: "POST", headers: { "X-Confirm": t } });
        assert.equal(ok.status, 200);
        assert.deepEqual(calls, [
            ["stop", A],
            ["cli", "--json", "--account", A, "logout", "--yes"],
        ]);
        assert.equal(
            (await call(`/accounts/${A}/logout`, { method: "POST", headers: { "X-Confirm": t } })).status,
            409,
            "single-use",
        );
    });

    it("the confirm token expires", async () => {
        let t = 1_700_000_000_000;
        const { call, calls } = await rig({ now: () => t });
        const first = await call(`/accounts/${A}`, { method: "DELETE" });
        assert.equal(first.status, 409);
        t += CONFIRM_TTL_MS + 1;
        const late = await call(`/accounts/${A}`, {
            method: "DELETE",
            headers: { "X-Confirm": first.body.confirmToken },
        });
        assert.equal(late.status, 409);
        assert.deepEqual(calls, []);
    });

    it("remove: stop, account remove, forget", async () => {
        const { call, calls } = await rig();
        const first = await call(`/accounts/${B}`, { method: "DELETE" });
        const r = await call(`/accounts/${B}`, { method: "DELETE", headers: { "X-Confirm": first.body.confirmToken } });
        assert.equal(r.status, 200);
        assert.deepEqual(calls, [
            ["stop", B],
            ["cli", "--json", "--account", B, "account", "remove", B, "--yes"],
            ["forget", B],
        ]);
        assert.equal(r.body.signedOut, null);
        assert.match(r.body.note, /did not confirm/);
    });

    /** Send a guarded request with the token its first call hands out. */
    const confirmed = async (call, path, method) => {
        const first = await call(path, { method });
        return call(path, { method, headers: { "X-Confirm": first.body.confirmToken } });
    };
    /** A rig whose A runs until it is stopped, and whose commands answer `cli`. */
    const failing = async (cli, extra = {}) => {
        const events = [];
        let running = true;
        const r = await rig({
            extra: {
                driver: {
                    kind: "fake",
                    start: async () => (events.push("start"), (running = true), { ok: true, detail: "started" }),
                    stop: async () => (events.push("stop"), (running = false), { ok: true, detail: "stopped" }),
                    status: async () => ({ running }),
                },
                probe: async () => ({ running }),
                runCli: async () => (events.push("cli"), cli),
                forget: () => events.push("forget"),
                stopHold: {
                    held: () => null,
                    hold: () => events.push("hold"),
                    release: () => events.push("release"),
                },
                ...extra,
            },
        });
        return { ...r, events };
    };
    const refusal = { code: 2, stdout: JSON.stringify({ error: "Not done" }), stderr: "a progress line" };

    it("a refused command: the account is started again, and the answer carries the command's own reason", async () => {
        for (const [path, method, code] of [
            [`/accounts/${A}/logout`, "POST", "LOGOUT_FAILED"],
            [`/accounts/${A}`, "DELETE", "REMOVE_FAILED"],
        ]) {
            const { call, events } = await failing(refusal);
            const r = await confirmed(call, path, method);
            assert.equal(r.status, 500);
            assert.deepEqual([r.body.code, r.body.detail, r.body.running], [code, "Not done", true]);
            assert.deepEqual(events, ["hold", "stop", "cli", "release", "start"], "held while the command runs");
        }
    });

    it("a refused command in leased mode: no start once the lease is gone", async () => {
        const { call, events } = await failing(refusal, { lease: { holds: () => false } });
        const r = await confirmed(call, `/accounts/${A}/logout`, "POST");
        assert.equal(r.body.running, false);
        assert.match(r.body.daemon, /no pool lease/);
        assert.ok(!events.includes("start"));
    });

    it("a command that ends with no JSON: its stderr is the reason, else its exit code", async () => {
        for (const [cli, detail] of [
            [{ code: 1, stdout: "", stderr: " boom \n" }, "boom"],
            [{ code: 7, stdout: "", stderr: "" }, "the command ended with exit code 7"],
        ]) {
            const { call } = await failing(cli);
            assert.equal((await confirmed(call, `/accounts/${A}/logout`, "POST")).body.detail, detail);
        }
    });

    it("a removal that had begun is not started again; one that lost its data without saying so counts too", async () => {
        const begun = { ...refusal, stdout: JSON.stringify({ error: "halfway", partlyRemoved: true }) };
        const said = await failing(begun, { leftOf: () => ["registration"] });
        const r = await confirmed(said.call, `/accounts/${A}`, "DELETE");
        assert.deepEqual([r.body.partlyRemoved, r.body.running, r.body.left], [true, false, ["registration"]]);
        assert.deepEqual(said.events, ["hold", "stop", "cli"], "the hold stays: nothing starts a half-removed account");

        let left = ["registration", "credentials", "data"];
        const silent = await failing(null, {
            leftOf: () => left,
            runCli: async () => ((left = ["registration"]), { code: 1, stdout: "", stderr: "killed" }),
        });
        const s = await confirmed(silent.call, `/accounts/${A}`, "DELETE");
        assert.equal(s.body.partlyRemoved, true);
        assert.ok(!silent.events.includes("start"));
    });

    it("an account no longer registered with a port left: the removal finishes it, other actions are 404", async () => {
        let left = ["port"];
        const { call, calls } = await rig({
            accounts: [B],
            extra: { leftOf: (id) => (id === A ? left : []), forget: () => (left = []) },
        });
        assert.equal((await call(`/accounts/${A}/logout`, { method: "POST" })).status, 404);
        const r = await confirmed(call, `/accounts/${A}`, "DELETE");
        assert.equal(r.status, 200);
        assert.ok(!calls.some((c) => c[0] === "cli"), "no command: it would not find the account");
        assert.equal((await call(`/accounts/${A}`, { method: "DELETE" })).status, 404);
    });

    it("signedOut follows what the command found out at Zalo", async () => {
        for (const [login, signedOut] of [
            ["revoked", true],
            ["still-valid", false],
            ["unverified", null],
        ]) {
            const { call } = await failing({ code: 0, stdout: JSON.stringify({ remote: { login } }), stderr: "" });
            const r = await confirmed(call, `/accounts/${A}/logout`, "POST");
            assert.equal(r.body.signedOut, signedOut);
            assert.equal("note" in r.body, signedOut !== true);
        }
    });

    it("presence wake/park is relayed to the daemon; one without presence says so (409)", async () => {
        const { call, calls } = await rig();
        const r = await call(`/accounts/${A}/presence/wake`, { method: "POST" });
        assert.equal(r.status, 409);
        assert.match(r.body.error, /presence/);
        assert.deepEqual(calls, [["relay", A, "/presence", "wake"]]);
    });

    it("presence resume is relayed to the daemon, and its refusal keeps its code", async () => {
        const { call, calls } = await rig();
        const r = await call(`/accounts/${A}/presence/resume`, { method: "POST" });
        assert.equal(r.status, 409);
        assert.deepEqual(calls, [["relay", A, "/presence", "resume"]]);
    });

    it("SSE: a snapshot first, then each change once, in order", { timeout: 15_000 }, async () => {
        const { controller, base, probes } = await rig();
        const ac = new AbortController();
        const res = await fetch(`${base}/events`, { headers: { Authorization: `Bearer ${ADMIN}` }, signal: ac.signal });
        assert.equal(res.headers.get("content-type"), "text/event-stream");
        const reader = res.body.getReader();
        let text = "";
        const readUntil = async (n) => {
            while ((text.match(/\n\n/g) || []).length < n)
                text += new TextDecoder().decode((await reader.read()).value);
        };
        await readUntil(1);
        controller.noteState(A, "connecting");
        controller.noteState(A, "connecting");
        controller.noteState(A, "connected");
        probes.set(B, { running: true, health: { socket: { state: "idle" } } });
        await controller.poll();
        await readUntil(5);
        const events = text
            .split("\n\n")
            .filter(Boolean)
            .map((b) => ({ type: /^event: (.+)$/m.exec(b)[1], data: JSON.parse(/^data: (.+)$/m.exec(b)[1]) }));
        assert.equal(events[0].type, "snapshot");
        assert.deepEqual(
            events.slice(1).map((e) => [e.data.accountId, e.data.state]),
            [
                [A, "connecting"],
                [A, "connected"],
                [A, "stopped"],
                [B, "idle"],
            ],
            "the repeated connecting is said once; the poll's changes follow in order",
        );
        controller.stop();
        ac.abort();
    });
});

describe("the saved session's end", () => {
    const END = "2026-12-01T00:00:00.000Z";

    it("lists each account's session end and relays session_expiring once per threshold", async () => {
        const hooked = [];
        const saved = new Map();
        const sessions = new Map([
            [A, { expiresAt: END, daysLeft: 40, expired: false }],
            [B, { expiresAt: END, daysLeft: 6, expired: false }],
        ]);
        const { call, controller, probes } = await rig({
            extra: {
                session: (id) => sessions.get(id) ?? null,
                sessionNotices: createSessionNotices({
                    load: (k) => saved.get(k) ?? null,
                    save: (k, v) => saved.set(k, v),
                }),
                webhook: (e) => hooked.push(e),
            },
        });
        // A running daemon's own reading wins over the jar.
        probes.set(A, {
            running: true,
            pid: 7,
            health: { socket: { state: "up" }, session: { expiresAt: END, daysLeft: 12, expired: false } },
        });
        await controller.poll();
        const list = await call("/accounts");
        assert.deepEqual(
            list.body.accounts.map((a) => [a.accountId, a.session]),
            [
                [A, { expiresAt: END, daysLeft: 12, expired: false }],
                [B, { expiresAt: END, daysLeft: 6, expired: false }],
            ],
        );
        const relayed = () => hooked.filter((e) => e.event === "session_expiring");
        assert.deepEqual(
            relayed().map((e) => [e.accountId, e.threshold, e.daysLeft, e.expiresAt]),
            [
                [A, 14, 12, END],
                [B, 7, 6, END],
            ],
        );
        for (const e of relayed())
            assert.deepEqual(Object.keys(e).sort(), [
                "accountId",
                "at",
                "command",
                "daysLeft",
                "event",
                "expired",
                "expiresAt",
                "threshold",
            ]);
        await controller.poll();
        assert.equal(relayed().length, 2, "the same threshold is not relayed again");
        sessions.set(B, { expiresAt: END, daysLeft: 2, expired: false });
        await controller.poll();
        assert.deepEqual(relayed().at(-1).threshold, 3);
        controller.stop();
    });

    it("SSE carries session_expiring like account_state", { timeout: 15_000 }, async () => {
        const { controller, base } = await rig({
            accounts: [A],
            extra: {
                session: () => ({ expiresAt: END, daysLeft: 1, expired: false }),
                sessionNotices: createSessionNotices({ load: () => null, save: () => {} }),
            },
        });
        const ac = new AbortController();
        const res = await fetch(`${base}/events`, { headers: { Authorization: `Bearer ${ADMIN}` }, signal: ac.signal });
        const reader = res.body.getReader();
        let text = "";
        await controller.poll();
        while (!/event: session_expiring\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
        const block = text.split("\n\n").find((b) => b.startsWith("event: session_expiring"));
        const data = JSON.parse(/^data: (.+)$/m.exec(block)[1]);
        assert.equal(data.accountId, A);
        assert.equal(data.threshold, 1);
        controller.stop();
        ac.abort();
    });
});

describe("admin webhook", () => {
    it("posts each event, signed when a secret is set", async () => {
        const sent = [];
        const hook = adminWebhook("https://crm.example.com/hook", "s3cret-s3cret", async (url, init) =>
            sent.push([url, init]),
        );
        hook({ event: "account_state", accountId: A, state: "idle" });
        await new Promise((r) => setImmediate(r));
        assert.equal(sent.length, 1);
        assert.match(sent[0][1].headers["X-Zalo-Signature"], /^sha256=[0-9a-f]{64}$/);
        assert.equal(adminWebhook(null, null)({}), undefined);
    });
});

describe("routing events", () => {
    it(
        "SSE carries a daemon's new routing events once, read only when its head moves",
        { timeout: 15_000 },
        async () => {
            const events = [
                {
                    id: "b1-1",
                    seq: 1,
                    at: "2026-11-18T10:00:00.000Z",
                    kind: "routed",
                    threadId: "5001",
                    to: "staff:lan",
                },
                {
                    id: "b1-2",
                    seq: 2,
                    at: "2026-11-18T10:00:01.000Z",
                    kind: "claimed",
                    threadId: "5001",
                    by: "staff:lan",
                },
            ];
            const asked = [];
            const hooked = [];
            const { controller, probes, base } = await rig({
                accounts: [A],
                extra: {
                    relay: async (id, path, params) => {
                        asked.push([path, params.action, params.since]);
                        return { ok: true, bootId: "b1", seq: 2, events: events.filter((e) => e.seq > params.since) };
                    },
                    webhook: (e) => hooked.push(e.event),
                },
            });
            const ac = new AbortController();
            const res = await fetch(`${base}/events`, {
                headers: { Authorization: `Bearer ${ADMIN}` },
                signal: ac.signal,
            });
            const reader = res.body.getReader();
            let text = "";
            probes.set(A, { running: true, health: { socket: { state: "idle" }, routing: { bootId: "b1", seq: 2 } } });
            await controller.poll();
            await controller.poll();
            while ((text.match(/event: routing\n/g) || []).length < 2)
                text += new TextDecoder().decode((await reader.read()).value);
            const routing = text
                .split("\n\n")
                .filter((b) => b.startsWith("event: routing"))
                .map((b) => JSON.parse(/^data: (.+)$/m.exec(b)[1]));
            assert.deepEqual(
                routing.map((e) => [e.event, e.accountId, e.id, e.kind]),
                [
                    ["routing", A, "b1-1", "routed"],
                    ["routing", A, "b1-2", "claimed"],
                ],
            );
            // The second poll saw the same head: nothing is read again. Routing events stay off the admin webhook.
            assert.deepEqual(asked, [["/routing", "events", 0]]);
            assert.equal(hooked.includes("routing"), false);
            controller.stop();
            ac.abort();
        },
    );
});

describe("AI sends across the host's accounts", () => {
    it(
        "an `aiSent` routing event is told at once to every other daemon here; POST /ai-sent to every daemon",
        { timeout: 15_000 },
        async () => {
            const told = [];
            const { controller, probes, call, base } = await rig({
                accounts: [A, B],
                extra: {
                    relay: async (id, path, params) => {
                        if (params.action === "events")
                            return id === A
                                ? {
                                      ok: true,
                                      bootId: "b1",
                                      seq: 1,
                                      events: [
                                          {
                                              id: "b1-1",
                                              seq: 1,
                                              at: "2026-12-07T06:13:00.000Z",
                                              kind: "aiSent",
                                              msgIds: ["7001", "7002"],
                                              threadId: "g1",
                                          },
                                      ],
                                  }
                                : { ok: true, bootId: "b2", seq: 0, events: [] };
                        told.push([id, path, params.action, params.msgIds]);
                        return { ok: true, learned: params.msgIds.length };
                    },
                },
            });
            probes.set(A, { running: true, health: { socket: { state: "idle" }, routing: { bootId: "b1", seq: 1 } } });
            probes.set(B, { running: true, health: { socket: { state: "idle" } } });
            await controller.poll();
            await new Promise((r) => setImmediate(r));
            // B learns A's AI send; A, which sent it, is not told its own.
            assert.deepEqual(told, [[B, "/routing", "aiSent", ["7001", "7002"]]]);

            told.length = 0;
            const res = await fetch(`${base}/ai-sent`, {
                method: "POST",
                headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
                body: JSON.stringify({ msgIds: ["8001"] }),
            });
            assert.equal(res.status, 200);
            assert.deepEqual(await res.json(), { delivered: 2 });
            assert.deepEqual(told.map((t) => t[0]).sort(), [A, B].sort());
            assert.equal((await call("/ai-sent")).status, 405);
            const bad = await fetch(`${base}/ai-sent`, {
                method: "POST",
                headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
                body: JSON.stringify({ msgIds: [] }),
            });
            assert.equal(bad.status, 400);
            // An agent's token never reaches it.
            const agent = await fetch(`${base}/ai-sent`, {
                method: "POST",
                headers: { Authorization: `Bearer ${AGENT}`, "Content-Type": "application/json" },
                body: JSON.stringify({ msgIds: ["8002"] }),
            });
            assert.notEqual(agent.status, 200);
            controller.stop();
        },
    );
});
