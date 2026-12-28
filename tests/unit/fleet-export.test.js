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
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { callViaDaemon, startDaemonChannel } from "../../src/core/daemon-channel.js";
import { exportDir } from "../../src/core/data-export.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import {
    HIDDEN_REASON,
    HIDDEN_UNKNOWN_REASON,
    STARTED_REASON,
    createFleetExports,
} from "../../src/core/fleet-export.js";
import { createAccountUsage } from "../../src/core/fleet-usage.js";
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
            s.runs.push({ args, input: o.input, env: o.env });
            if (child) return child(args, s, o);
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
        assert.deepEqual(JSON.parse(run.input), { hiddenIds: [], password: PASSWORD });
        assert.equal(run.env.ZALO_EXPORT_JOB, "1");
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
        assert.deepEqual(JSON.parse(s.runs[0].input), { hiddenIds: [] });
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

describe("an export the account's own server overtook", () => {
    // What a server does to the folder when it starts (src/core/data-export.js createExportApi).
    const serverStarts = (s) => {
        s.running = true;
        rmSync(exportDir(getAccountDir(s.id)), { recursive: true, force: true });
    };

    it("a ready job whose file was swept is revoked with the reason, and offers no download", async () => {
        const s = await rig();
        const { jobId } = (await s.call("/export", { method: "POST", body: secret })).body;
        await s.exports.idle();
        const { path } = (await s.call(`/export/${jobId}`)).body.download;
        serverStarts(s);
        assert.equal((await s.fetch(path)).status, 410);
        const job = (await s.call(`/export/${jobId}`)).body;
        assert.deepEqual([job.state, job.endedBecause, job.download], ["revoked", STARTED_REASON, undefined]);
        assert.equal((await s.call("/export")).body.jobs[0].state, "revoked");
    });

    it("a build overtaken the same way ends with that reason, whatever the child said", async () => {
        for (const code of [0, 1]) {
            const s = await rig({
                child: (args, r) => {
                    writeFileSync(args[args.indexOf("--out") + 1], "half");
                    serverStarts(r);
                    return { code, stdout: JSON.stringify({ bytes: 4, messages: 1 }), stderr: "no such folder" };
                },
            });
            const { jobId } = (await s.call("/export", { method: "POST", body: secret })).body;
            await s.exports.idle();
            const job = (await s.call(`/export/${jobId}`)).body;
            assert.deepEqual([job.state, job.endedBecause, job.error], ["revoked", STARTED_REASON, undefined]);
        }
    });

    it("a build that ends well just after the account started gives no link, and its file goes", async () => {
        const s = await rig({
            child: (args, r) => {
                serverStarts(r);
                const out = args[args.indexOf("--out") + 1];
                mkdirSync(exportDir(getAccountDir(r.id)), { recursive: true });
                writeFileSync(out, "the export file");
                return { code: 0, stdout: JSON.stringify({ file: out, bytes: 15, messages: 3 }), stderr: "" };
            },
        });
        const { jobId } = (await s.call("/export", { method: "POST", body: secret })).body;
        await s.exports.idle();
        const job = (await s.call(`/export/${jobId}`)).body;
        assert.deepEqual([job.state, job.endedBecause, job.download], ["revoked", STARTED_REASON, undefined]);
        assert.deepEqual(readdirSync(exportDir(getAccountDir(s.id))), []);
    });
});

describe("an export whose chats are hidden later", () => {
    const hide = (s, ids) =>
        new HiddenChats({ accountId: s.id, stateDir: getAccountDir(s.id) }).setFromServer({
            pin: "",
            threads: ids.map((thread_id) => ({ thread_id, is_group: 0 })),
        });
    const ready = async (s) => {
        const { jobId } = (await s.call("/export", { method: "POST", body: secret })).body;
        await s.exports.idle();
        const { path } = (await s.call(`/export/${jobId}`)).body.download;
        return { jobId, path };
    };

    it("a chat hidden since then ends it before the next byte; one left out already, or shown again, does not", async () => {
        const s = await rig({ hidden: ["111", "222"] });
        const { jobId, path } = await ready(s);
        hide(s, ["222"]);
        const part = await s.fetch(path, { headers: { Range: "bytes=0-2" } });
        assert.deepEqual([part.status, await part.text()], [206, "the"]);
        hide(s, ["222", "333"]);
        assert.equal((await s.fetch(path)).status, 410);
        assert.deepEqual(readdirSync(exportDir(getAccountDir(s.id))), []);
        const job = (await s.call(`/export/${jobId}`)).body;
        assert.deepEqual([job.state, job.endedBecause, job.download], ["revoked", HIDDEN_REASON, undefined]);
    });

    it("a chat shown again before the child reads anything, and hidden after it, is not in the file", async () => {
        const s = await rig({
            hidden: ["111"],
            child: (args, s, o) => {
                hide(s, []); // shown again just before the child begins
                const out = args[args.indexOf("--out") + 1];
                // What the child is told to leave out is all it has to go by (tests/cli/fleet-stopped-account.test.js).
                const text = JSON.parse(o.input).hiddenIds.includes("111") ? "without it" : "with it";
                writeFileSync(out, text);
                hide(s, ["111"]);
                return { code: 0, stdout: JSON.stringify({ file: out, bytes: text.length, messages: 1 }), stderr: "" };
            },
        });
        const { path } = await ready(s);
        const file = await s.fetch(path);
        assert.deepEqual([file.status, await file.text()], [200, "without it"]);
    });

    it("a list that cannot be read ends it too", async () => {
        const s = await rig({ hidden: ["111"] });
        const { jobId, path } = await ready(s);
        writeFileSync(join(getAccountDir(s.id), "hidden-threads.json"), "{ broken");
        const job = (await s.call(`/export/${jobId}`)).body;
        assert.deepEqual([job.state, job.endedBecause], ["revoked", HIDDEN_UNKNOWN_REASON]);
        assert.equal((await s.fetch(path)).status, 410);
        assert.deepEqual(readdirSync(exportDir(getAccountDir(s.id))), []);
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

    /** The reader `fleet serve` uses, with `child` standing in for the CLI. */
    const reader = (s, child) =>
        createAccountUsage({
            relay: (id, path, params, o) => callViaDaemon(getAccountDir(id), path, params, o),
            runCli: async (args) => {
                s.runs.push(args);
                return child;
            },
            isRunning: () => s.running,
        });
    const figure = { code: 0, stdout: JSON.stringify({ accountId: "x", usage: { total: 1 } }), stderr: "" };
    const locked = { code: 1, stdout: JSON.stringify({ error: "locked", code: "LOCKED" }), stderr: "" };

    it("a running account's daemon answers, days included, and no child runs", async () => {
        const s = await rig({ usageOf: (id, o) => reader(s, locked)(id, o) });
        s.running = true;
        const asked = [];
        const channel = await startDaemonChannel({
            getApi: () => null,
            accountDir: getAccountDir(s.id),
            onUsage: async (p) => {
                asked.push(p);
                if (p.mediaDays) return { account: { accountId: s.id, usage: { total: 9 }, mediaByDay: [] } };
                throw new Error("the folder cannot be read");
            },
        });
        try {
            const r = await s.call("/usage?media=days");
            assert.deepEqual(r.body, { accounts: [{ accountId: s.id, usage: { total: 9 }, mediaByDay: [] }] });
            const failed = await s.call("/usage");
            assert.deepEqual([failed.body.code, failed.body.detail], ["USAGE_FAILED", "the folder cannot be read"]);
            assert.deepEqual(asked, [{ mediaDays: true }, { mediaDays: false }]);
            assert.deepEqual(s.runs, []);
            const old = await callViaDaemon(getAccountDir(s.id), "/not-known-to-it", {});
            assert.equal(old.tooOld, true, "what a daemon without the route answers");
        } finally {
            channel.stop();
        }
    });

    it("a child reads a stopped account; locked data has a code of its own, and an old daemon another", async () => {
        const s = await rig({ usageOf: (id, o) => reader(s, s.child)(id, o) });
        s.child = figure;
        assert.deepEqual((await s.call("/usage?media=days")).body.accounts[0].usage, { total: 1 });
        assert.deepEqual(s.runs, [["--json", "--account", s.id, "db", "usage", "--media-days"]]);
        s.child = locked;
        const stopped = await s.call("/usage");
        assert.deepEqual([stopped.status, stopped.body.code], [409, "DATA_LOCKED"]);
        s.running = true; // starting, or not answering
        assert.equal((await s.call("/usage")).body.code, "USAGE_FAILED");
        const old = createAccountUsage({
            relay: async () => ({ ok: false, error: "too old", tooOld: true }),
            runCli: async () => s.child,
            isRunning: () => true,
        });
        await assert.rejects(old(s.id), { code: "DAEMON_TOO_OLD", status: 409 });
        s.child = figure;
        assert.deepEqual((await old(s.id)).usage, { total: 1 }, "without the dkey layer the child still answers");
    });
});
