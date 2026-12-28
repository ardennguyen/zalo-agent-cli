/**
 * What the fleet controller answers for an account whose daemon is stopped (src/core/fleet-export.js, and
 * `GET /accounts/<id>/usage` of src/core/fleet-controller.js), over its real HTTP app. A stand-in replaces the child
 * CLI; the arguments it is given are checked.
 *
 * Red if an export starts a Zalo login (no `--no-login`), puts the password in an argument, runs beside a live daemon,
 * goes ahead with the hidden chats unknown or included, leaves its file behind after the download, or answers without
 * the admin credential.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { exportDir } from "../../src/core/data-export.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import { createFleetExports } from "../../src/core/fleet-export.js";
import { buildControllerApp } from "../../src/core/fleet-serve.js";
import { HiddenChats } from "../../src/core/hidden-chats.js";

const ADMIN = "admin-token-fedcba9876543210";
const PASSWORD = "a long export password";
const servers = [];
let n = 0;

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
after(() =>
    servers.forEach((s) => {
        s.closeAllConnections?.();
        s.close();
    }),
);

/** A controller with one stopped account; `child` stands in for the CLI. */
async function rig({ child, usageOf = null, hidden = [], leased = true } = {}) {
    const id = String(1000000000000000440n + BigInt(n++));
    mkdirSync(getAccountDir(id), { recursive: true });
    if (hidden)
        new HiddenChats({ accountId: id, stateDir: getAccountDir(id) }).setFromServer({
            pin: "",
            threads: hidden.map((thread_id) => ({ thread_id, is_group: 0 })),
        });
    const s = { id, running: false, runs: [] };
    const exports = createFleetExports({
        runCli: async (args, o) => {
            s.runs.push({ args, input: o.input });
            if (child) return child(args);
            const out = args[args.indexOf("--out") + 1];
            writeFileSync(out, "the export file");
            return { code: 0, stdout: JSON.stringify({ file: out, bytes: 15, messages: 3 }), stderr: "" };
        },
        isRunning: () => s.running,
    });
    s.exports = exports;
    const controller = createFleetController({
        driver: { kind: "fake", status: async () => ({}) },
        listAccounts: () => [{ ownId: id }],
        probe: async () => ({ running: s.running }),
        relay: async () => null,
        runCli: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        exports,
        usageOf,
        lease: leased ? null : { holds: () => false },
    });
    const { app } = buildControllerApp({ controller, env: { ZALO_MCP_ADMIN_TOKEN: ADMIN }, log: () => {} });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const root = `http://127.0.0.1:${server.address().port}`;
    s.fetch = (path, { method = "GET", body, token = ADMIN, headers = {} } = {}) =>
        fetch(`${root}${path}`, {
            method,
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(body ? { "Content-Type": "application/json" } : {}),
                ...headers,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    s.call = async (rest, o) => {
        const res = await s.fetch(`/zalo/admin/accounts/${id}${rest}`, o);
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return s;
}

const secret = { encryption: "password", password: PASSWORD };

describe("the controller exports a stopped account", () => {
    it("a child builds it without a login, the password on its standard input; the file is handed out once", async () => {
        const s = await rig();
        assert.deepEqual((await s.call("/export")).body, { jobs: [] });
        const r = await s.call("/export", { method: "POST", body: secret });
        assert.equal(r.status, 202, JSON.stringify(r.body));
        await s.exports.idle();
        const [run] = s.runs;
        assert.deepEqual(run.args.slice(0, 6), ["--json", "--account", s.id, "db", "export", "--no-login"]);
        assert.equal(run.args.at(-1), "--password-stdin");
        assert.equal(
            run.args.some((a) => a.includes(PASSWORD)),
            false,
        );
        assert.equal(run.input, `${PASSWORD}\n`);
        const job = (await s.call(`/export/${r.body.jobId}`)).body;
        assert.deepEqual([job.state, job.messages, job.bytes], ["ready", 3, 15]);
        assert.equal(job.download.path, `/zalo/admin/accounts/${s.id}/export/${job.jobId}/file`);
        assert.equal(job.download.url, undefined, "the link's token stays inside");
        assert.equal((await s.fetch(job.download.path, { token: null })).status, 401);
        const part = await s.fetch(job.download.path, { headers: { Range: "bytes=0-2" } });
        assert.deepEqual([part.status, await part.text()], [206, "the"]);
        const whole = await s.fetch(job.download.path);
        assert.deepEqual([whole.status, await whole.text()], [200, "the export file"]);
        await new Promise((done) => setTimeout(done, 50));
        assert.deepEqual(readdirSync(exportDir(getAccountDir(s.id))), []);
        assert.equal((await s.fetch(job.download.path)).status, 410);
    });

    it("plaintext needs confirm: true, then runs with --plaintext --yes", async () => {
        const s = await rig();
        assert.equal((await s.call("/export", { method: "POST", body: { encryption: "plaintext" } })).status, 409);
        assert.equal(s.runs.length, 0);
        await s.call("/export", { method: "POST", body: { encryption: "plaintext", confirm: true } });
        await s.exports.idle();
        assert.deepEqual(s.runs[0].args.slice(-2), ["--plaintext", "--yes"]);
        assert.equal(s.runs[0].input, undefined);
    });

    it("starts nothing while the account runs, with hidden chats asked for or not known, or without its lease", async () => {
        const s = await rig();
        s.running = true;
        assert.equal((await s.call("/export", { method: "POST", body: secret })).body.code, "DAEMON_RUNNING");
        s.running = false;
        const all = await s.call("/export", { method: "POST", body: { ...secret, includeHidden: true, pin: "1234" } });
        assert.equal(all.body.code, "HIDDEN_NEEDS_SESSION");
        const unknown = await rig({ hidden: null });
        const r = await unknown.call("/export", { method: "POST", body: secret });
        assert.deepEqual([r.status, r.body.code], [503, "HIDDEN_UNKNOWN"]);
        const elsewhere = await rig({ leased: false });
        assert.equal((await elsewhere.call("/export", { method: "POST", body: secret })).body.code, "LEASE_NOT_HELD");
        assert.equal(s.runs.length + unknown.runs.length + elsewhere.runs.length, 0);
    });

    it("a child that fails gives a failed job with its reason, and no file stays", async () => {
        const s = await rig({
            child: (args) => {
                writeFileSync(args[args.indexOf("--out") + 1], "half");
                return { code: 1, stdout: "", stderr: "the database key needs a login" };
            },
        });
        const r = await s.call("/export", { method: "POST", body: secret });
        await s.exports.idle();
        const job = (await s.call(`/export/${r.body.jobId}`)).body;
        assert.deepEqual([job.state, job.error], ["failed", "the database key needs a login"]);
        assert.deepEqual(readdirSync(exportDir(getAccountDir(s.id))), []);
    });

    it("DELETE and a sign-out end it; a new controller sweeps a stopped account's leftovers, never a running one's", async () => {
        const s = await rig();
        const ready = async () => {
            const { jobId } = (await s.call("/export", { method: "POST", body: secret })).body;
            await s.exports.idle();
            return jobId;
        };
        const files = () => readdirSync(exportDir(getAccountDir(s.id)));
        const first = await ready();
        assert.equal(files().length, 1);
        assert.equal((await s.call(`/export/${first}`, { method: "DELETE" })).body.state, "revoked");
        assert.deepEqual(files(), []);
        await ready();
        s.exports.revoke(s.id, "the account is signed out");
        assert.deepEqual(files(), []);
        const left = join(exportDir(getAccountDir(s.id)), "left.db");
        writeFileSync(left, "x");
        s.running = true;
        s.exports.sweep([s.id]);
        assert.equal(existsSync(left), true);
        s.running = false;
        s.exports.sweep([s.id]);
        assert.equal(existsSync(left), false);
    });
});

describe("the controller reads one account's usage", () => {
    it("with and without media=days, one read for callers at the same time", async () => {
        const asked = [];
        const s = await rig({
            usageOf: async (ownId, { mediaDays }) => {
                asked.push(mediaDays);
                await new Promise((r) => setTimeout(r, 50));
                return { accountId: ownId, usage: { total: 7 }, ...(mediaDays ? { mediaByDay: [] } : {}) };
            },
        });
        const [a, b] = await Promise.all([s.call("/usage?media=days"), s.call("/usage?media=days")]);
        assert.deepEqual(a.body, { accounts: [{ accountId: s.id, usage: { total: 7 }, mediaByDay: [] }] });
        assert.deepEqual(b.body, a.body);
        assert.equal((await s.call("/usage")).body.accounts[0].mediaByDay, undefined);
        assert.deepEqual(asked, [true, false]);
        assert.equal((await s.call("/usage?media=all")).status, 400);
        assert.equal((await s.call("/usage", { method: "POST" })).status, 405);
        assert.equal((await s.call("/usage", { token: null })).status, 401);
    });

    it("a read that fails is 502 with the reason, never a figure", async () => {
        const s = await rig({
            usageOf: async () => {
                throw new Error("no database");
            },
        });
        const r = await s.call("/usage");
        assert.deepEqual([r.status, r.body.code, r.body.detail], [502, "USAGE_FAILED", "no database"]);
    });
});
