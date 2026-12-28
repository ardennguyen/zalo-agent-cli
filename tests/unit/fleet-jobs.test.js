/**
 * Account jobs on the fleet controller (./src/core/fleet-jobs.js): each kind runs the exact CLI arguments, one job per
 * account, a host-wide cap, the `--json` result kept, a failure's error tail kept, cancel interrupts the child, and
 * every start and end goes out as a `job` event. A stand-in replaces the child process; nothing here runs the CLI.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import { buildControllerApp } from "../../src/core/fleet-serve.js";
import { JOB_KINDS, createFleetJobs, jobOptions, parseJobResult } from "../../src/core/fleet-jobs.js";
import { createHostMetrics } from "../../src/core/host-metrics.js";

const A = "1000000000000000981";
const B = "1000000000000000982";
const C = "1000000000000000983";
const ADMIN = "admin-token-fedcba9876543210";
const servers = [];

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
after(() =>
    servers.forEach((s) => {
        s.closeAllConnections?.();
        s.close();
    }),
);

/** A controller with jobs on a real server; each started child is a promise the test settles. */
async function rig({ maxRunning = 2, askPhoneAgain } = {}) {
    const started = [];
    const events = [];
    const jobs = createFleetJobs({
        askPhoneAgain,
        startCli: (args, { onProgress } = {}) => {
            let settle;
            const done = new Promise((r) => (settle = r));
            const child = { args, settle, onProgress, cancelled: false };
            started.push(child);
            return {
                done,
                cancel: () => {
                    child.cancelled = true;
                    settle({ code: 130, stdout: "", stderr: "interrupted" });
                },
            };
        },
        publish: (e) => events.push(e),
        maxRunning,
    });
    const controller = createFleetController({
        driver: {
            kind: "fake",
            start: async () => ({}),
            stop: async () => ({}),
            restart: async () => ({}),
            status: async () => ({}),
        },
        listAccounts: () => [A, B, C].map((ownId) => ({ ownId })),
        probe: async () => ({ running: false, pid: null, health: null }),
        relay: async () => null,
        runCli: async () => ({ code: 0, stdout: "{}", stderr: "" }),
        jobs,
        host: createHostMetrics({
            read: () => {
                throw new Error("no /proc here");
            },
        }),
        log: () => {},
    });
    const { app } = buildControllerApp({ controller, env: { ZALO_MCP_ADMIN_TOKEN: ADMIN }, log: () => {} });
    const server = app.listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/zalo/admin`;
    const call = async (path, { method = "GET", body } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: { Authorization: `Bearer ${ADMIN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const settled = () => new Promise((r) => setImmediate(r));
    return { call, started, events, settled };
}

describe("parseJobResult", () => {
    it("reads the whole output as JSON, else its last JSON line, else nothing", () => {
        assert.deepEqual(parseJobResult('{"ok":true}'), { ok: true });
        assert.deepEqual(parseJobResult('progress\n{"a":1}\n{"b":2}\n'), { b: 2 });
        assert.equal(parseJobResult("no json here"), null);
        assert.equal(parseJobResult(""), null);
    });
});

describe("account jobs", () => {
    it("runs each kind with the exact CLI arguments for that account", async () => {
        const { call, started } = await rig({ maxRunning: 10 });
        assert.equal(
            (await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync", days: 7 } })).status,
            202,
        );
        assert.equal((await call(`/accounts/${B}/jobs`, { method: "POST", body: { kind: "sync-quick" } })).status, 202);
        assert.equal(
            (await call(`/accounts/${C}/jobs`, { method: "POST", body: { kind: "purge", dryRun: true } })).status,
            202,
        );
        assert.deepEqual(
            started.map((c) => c.args),
            [
                ["--json", "--account", A, "sync", "--days", "7"],
                ["--json", "--account", B, "sync", "--no-messages"],
                ["--json", "--account", C, "db", "purge", "--yes", "--dry-run"],
            ],
        );
        assert.deepEqual(JOB_KINDS["sync-media"]({}), ["sync-media"]);
    });

    it("cloud-key runs `cloud key setup --confirm`, with no phone prompt and no options", async () => {
        const { call, started } = await rig();
        const r = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "cloud-key" } });
        assert.equal(r.status, 202);
        assert.equal(r.body.phonePrompt, false);
        assert.deepEqual(started[0].args, ["--json", "--account", A, "cloud", "key", "setup", "--confirm"]);
        for (const body of [{ days: 3 }, { force: true }, { stages: ["cloud"] }, { fromZcloud: true }]) {
            const bad = await call(`/accounts/${B}/jobs`, { method: "POST", body: { kind: "cloud-key", ...body } });
            assert.equal(bad.status, 400, JSON.stringify(body));
        }
    });

    it("purge-media runs `db purge-media` with both bounds, answers 202, and shows the bytes freed", async () => {
        const { call, started, settled } = await rig();
        const body = { kind: "purge-media", before: "2026-01-02", maxBytes: 42 };
        const r = await call(`/accounts/${A}/jobs`, { method: "POST", body });
        assert.equal(r.status, 202);
        assert.equal(r.body.state, "running");
        assert.equal(r.body.phonePrompt, false);
        // Without an id of the caller's the job's own names the purge.
        assert.deepEqual(r.body.params, { before: "2026-01-02", maxBytes: 42, operationId: r.body.id });
        const args = ["--json", "--account", A, "db", "purge-media", "--before", "2026-01-02", "--max-bytes", "42"];
        assert.deepEqual(started[0].args, [...args, "--yes", `--operation-id=${r.body.id}`]);
        started[0].onProgress({ type: "progress", progress: { phase: "running", percent: 50, done: 21, total: 42 } });
        const at = (await call(`/accounts/${A}/jobs/${r.body.id}`)).body.progress;
        assert.deepEqual([at.done, at.total, at.percent], [21, 42, 50]);
        const second = await call(`/accounts/${A}/jobs`, { method: "POST", body });
        assert.equal(second.body.code, "JOB_RUNNING", "one at a time per account");
        started[0].settle({ code: 0, stdout: '{"files":1,"bytes":42}', stderr: "" });
        await settled();
        const done = (await call(`/accounts/${A}/jobs/${r.body.id}`)).body;
        assert.deepEqual([done.state, done.result.bytes, done.progress.phase], ["succeeded", 42, "done"]);
        const dry = await call(`/accounts/${B}/jobs`, { method: "POST", body: { ...body, dryRun: true } });
        assert.equal(dry.status, 202);
        assert.equal(started[1].args.at(-1), "--dry-run");
    });

    it("purge-media passes the caller's operation id on, and never says a purge failed when that is not known", async () => {
        const { call, started, settled } = await rig();
        const body = { kind: "purge-media", before: "2026-01-02", maxBytes: 42, operationId: "limit-2026-01-02" };
        const run = async (end) => {
            const r = await call(`/accounts/${A}/jobs`, { method: "POST", body });
            assert.equal(started.at(-1).args.at(-1), "--operation-id=limit-2026-01-02");
            started.at(-1).settle({ code: 1, stdout: "", stderr: "", ...end });
            await settled();
            return (await call(`/accounts/${A}/jobs/${r.body.id}`)).body;
        };
        const lost = await run({ code: 130 });
        assert.deepEqual([lost.state, lost.errorCode], ["failed", "PURGE_UNCONFIRMED"]);
        assert.match(lost.error, /may still be deleting.*limit-2026-01-02/);
        const said = await run({ stdout: '{"error":"it stopped answering","code":"PURGE_UNCONFIRMED"}' });
        assert.deepEqual([said.error, said.errorCode], ["it stopped answering", "PURGE_UNCONFIRMED"]);
        const refused = await run({ stdout: '{"error":"before lies in the future"}' });
        assert.deepEqual([refused.error, refused.errorCode], ["before lies in the future", "STAGE_FAILED"]);
    });

    it("purge-media with a missing or wrong bound starts nothing: it never means everything", async () => {
        const { call, started } = await rig();
        const good = { before: "2026-01-02", maxBytes: 42 };
        const bad = [
            {},
            { before: good.before },
            { maxBytes: 42 },
            ...[
                null,
                "",
                "all",
                "2026-02-30",
                "2026-1-2",
                "2026-01-02T00:00:00Z",
                "9999-01-01",
                "1970-01-01",
                20260102,
                [],
            ].map((before) => ({ before, maxBytes: 42 })),
            ...[null, 0, -1, 1.5, "42", "", 1e300, true, [42]].map((maxBytes) => ({ before: good.before, maxBytes })),
            { ...good, dryRun: "yes" },
            { ...good, operationId: "short" },
            { ...good, operationId: "--yes --max" },
            { ...good, days: 3 },
            { ...good, force: true },
        ];
        for (const b of bad) {
            const r = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "purge-media", ...b } });
            assert.equal(r.status, 400, JSON.stringify(b));
        }
        // The other purge, sent with these bounds by mistake, would run by the quota's rules.
        const other = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "purge", ...good } });
        assert.equal(other.body.code, "INVALID_JOB_OPTIONS");
        assert.equal(started.length, 0);
    });

    it("a sync can be forced or run only some stages; sync-media can retry dead links and read zCloud", async () => {
        const { call, started } = await rig({ maxRunning: 3 }); // three jobs stay running here: a third slot, not a 429
        const forced = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync", force: true } });
        assert.equal(forced.status, 202);
        assert.equal(forced.body.phonePrompt, true);
        assert.deepEqual(forced.body.params, { force: true });
        assert.deepEqual(started[0].args, ["--json", "--account", A, "sync", "--force"]);

        const cloudOnly = await call(`/accounts/${B}/jobs`, {
            method: "POST",
            body: { kind: "sync", stages: ["media", "cloud"] },
        });
        assert.equal(cloudOnly.status, 202);
        assert.equal(cloudOnly.body.phonePrompt, false, "no message stage: the phone is not asked");
        assert.equal(cloudOnly.body.phone, "not-needed");
        assert.deepEqual(started[1].args, [
            "--json",
            "--account",
            B,
            "sync",
            "--no-messages",
            "--no-reactions",
            "--no-conv-state",
            "--no-boards",
        ]);

        const media = await call(`/accounts/${C}/jobs`, {
            method: "POST",
            body: { kind: "sync-media", retryDead: true, fromZcloud: true },
        });
        assert.equal(media.status, 202);
        assert.deepEqual(started[2].args, ["--json", "--account", C, "sync-media", "--retry-dead", "--from-zcloud"]);
    });

    it("refuses options that do not fit the job", () => {
        assert.match(jobOptions("sync", { force: true, stages: ["cloud"] }).error, /include the messages stage/);
        assert.match(jobOptions("sync", { stages: [] }).error, /non-empty list/);
        assert.match(jobOptions("sync", { stages: ["everything"] }).error, /non-empty list/);
        assert.match(jobOptions("sync-media", { force: true }).error, /a sync only/);
        assert.match(jobOptions("sync", { retryDead: true }).error, /sync-media only/);
        assert.match(jobOptions("purge", { stages: ["media"] }).error, /a sync only/);
        assert.match(jobOptions("sync", { force: "yes" }).error, /true or false/);
        assert.deepEqual(jobOptions("sync", { force: false, stages: null }), { value: {} });
    });

    it("keeps the result of a job that succeeds and the error tail of one that fails, with a job event for each", async () => {
        const { call, started, events, settled } = await rig();
        const ok = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync-media" } });
        assert.equal(ok.body.state, "running");
        assert.equal(ok.body.phonePrompt, false);
        started[0].settle({ code: 0, stdout: 'downloading\n{"downloaded":3,"failed":0}\n', stderr: "" });
        await settled();
        const done = await call(`/accounts/${A}/jobs/${ok.body.id}`);
        assert.equal(done.body.state, "succeeded");
        assert.deepEqual(done.body.result, { downloaded: 3, failed: 0 });
        assert.equal(done.body.error, null);

        const bad = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync" } });
        assert.equal(bad.body.phonePrompt, true);
        started[1].settle({ code: 1, stdout: "", stderr: "the phone did not confirm in time" });
        await settled();
        const failed = await call(`/accounts/${A}/jobs/${bad.body.id}`);
        assert.equal(failed.body.state, "failed");
        assert.equal(failed.body.exitCode, 1);
        assert.match(failed.body.error, /phone did not confirm/);

        assert.deepEqual(
            events.map((e) => [e.event, e.accountId, e.job.kind, e.job.state]),
            [
                ["job", A, "sync-media", "running"],
                ["job", A, "sync-media", "succeeded"],
                ["job", A, "sync", "running"],
                ["job", A, "sync", "failed"],
            ],
        );
        const list = await call(`/accounts/${A}/jobs`);
        assert.deepEqual(
            list.body.jobs.map((j) => j.kind),
            ["sync", "sync-media"],
        );
    });

    it("runs one job per account and at most the host's maximum, and refuses what it does not know", async () => {
        const { call, started, settled } = await rig({ maxRunning: 2 });
        assert.equal((await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "purge" } })).status, 202);
        const again = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync-media" } });
        assert.equal(again.status, 409);
        assert.equal(again.body.code, "JOB_RUNNING");
        assert.equal((await call(`/accounts/${B}/jobs`, { method: "POST", body: { kind: "purge" } })).status, 202);
        const busy = await call(`/accounts/${C}/jobs`, { method: "POST", body: { kind: "purge" } });
        assert.equal(busy.status, 429);
        assert.equal(busy.body.code, "JOBS_BUSY");
        started[0].settle({ code: 0, stdout: "{}", stderr: "" });
        await settled();
        assert.equal((await call(`/accounts/${C}/jobs`, { method: "POST", body: { kind: "purge" } })).status, 202);

        assert.equal(
            (await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "rm -rf" } })).body.code,
            "UNKNOWN_JOB",
        );
        assert.equal(
            (await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync", days: 0 } })).body.code,
            "INVALID_DAYS",
        );
        assert.equal(
            (await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "purge", days: 3 } })).body.code,
            "INVALID_DAYS",
        );
        assert.equal((await call(`/accounts/999/jobs`, { method: "POST", body: { kind: "purge" } })).status, 404);
        assert.equal((await call(`/accounts/${A}/jobs/nope!`)).body.code, "INVALID_JOB_ID");
        assert.equal((await call(`/accounts/${A}/jobs/abcdefghijkl`)).body.code, "JOB_NOT_FOUND");
    });

    it("cancel interrupts a running job and says the job ended when it already has", async () => {
        const { call, started, settled } = await rig();
        const j = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync" } });
        const c = await call(`/accounts/${A}/jobs/${j.body.id}/cancel`, { method: "POST" });
        assert.equal(c.status, 202);
        assert.equal(started[0].cancelled, true);
        await settled();
        const after = await call(`/accounts/${A}/jobs/${j.body.id}`);
        assert.equal(after.body.state, "cancelled");
        const again = await call(`/accounts/${A}/jobs/${j.body.id}/cancel`, { method: "POST" });
        assert.equal(again.status, 409);
        assert.equal(again.body.code, "JOB_ENDED");
    });

    it("resend has the phone asked again, only while this job waits for it", async () => {
        const asked = [];
        let answer = { ok: true, waiting: true, waitMs: 0 };
        const { call, started, settled } = await rig({
            askPhoneAgain: async (ownId) => {
                asked.push(ownId);
                if (answer instanceof Error) throw answer;
                return answer;
            },
        });
        const j = await call(`/accounts/${A}/jobs`, { method: "POST", body: { kind: "sync" } });
        const resend = async () => {
            const r = await call(`/accounts/${A}/jobs/${j.body.id}/resend`, { method: "POST" });
            return [r.status, r.body.code ?? r.body.id, r.body.waitMs];
        };
        assert.deepEqual(await resend(), [409, "RESEND_NOT_WAITING", undefined]);
        assert.deepEqual(asked, [], "a restore of someone else is left alone");
        const waiting = { phase: "waiting-for-phone", askedAt: 1000, askEndsAt: 2000, resendAt: 1000 };
        started[0].onProgress({ type: "progress", progress: waiting });
        assert.deepEqual(await resend(), [202, j.body.id, undefined]);
        assert.deepEqual(asked, [A]);
        answer = { ok: true, waiting: true, waitMs: 8200 };
        assert.deepEqual(await resend(), [409, "RESEND_TOO_SOON", 8200]);
        for (const gone of [{ ok: true, waiting: false }, { ok: false, error: "too old" }, null, new Error("no")]) {
            answer = gone;
            assert.deepEqual(await resend(), [409, "RESEND_NOT_WAITING", undefined]);
        }
        assert.equal((await call(`/accounts/${A}/jobs/${j.body.id}/resend`)).status, 405);
        started[0].settle({ code: 0, stdout: "{}", stderr: "" });
        await settled();
        assert.deepEqual(await resend(), [409, "JOB_ENDED", undefined]);
    });
});

describe("host health through the admin API", () => {
    it("is served at /zalo/admin/host behind the admin credential, naming the controller and every account", async () => {
        const { call } = await rig();
        const r = await call("/host");
        assert.equal(r.status, 200);
        assert.ok(r.body.memory.totalBytes > 0);
        assert.deepEqual(
            r.body.processes.map((p) => p.name),
            ["controller", A, B, C],
        );
    });
});
