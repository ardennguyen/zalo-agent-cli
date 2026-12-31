/**
 * The controller's routes for an account's media use and clean-ups (src/core/fleet-media.js): what each one asks, where
 * it is asked (the running daemon, or a child for a stopped account), and that a child is ended before the account
 * starts.
 *
 * Red if a stopped account gets two children at once, if a start does not wait for the child, if a refusal loses its code, or if a path or a
 * part that is not there is handed out.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import express from "express";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createFleetMedia } from "../../src/core/fleet-media.js";
import { zipDir, zipPartFile } from "../../src/core/media-cleanup.js";

const A = "1000000000000000801";
const ID = "check-0001";
let server;
let base;
let media;
let live; // the daemon's answer to a request; null: none runs
let children;
let daemonAsked;

/** A child as startSelf gives it, ended by the test. */
function startCli(args, { input, onProgress }) {
    const c = { args, params: JSON.parse(input), onProgress, signals: [] };
    c.done = new Promise(
        (resolve) => (c.end = (reply, code = 0) => resolve({ code, stdout: JSON.stringify(reply), stderr: "" })),
    );
    children.push(c);
    return { done: c.done, cancel: (s) => (c.signals.push(s), c.end({})) };
}
const call = async (path, method = "GET", body = undefined, headers = {}) => {
    const r = await fetch(`${base}${path}`, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        body: body && JSON.stringify(body),
    });
    const type = r.headers.get("content-type") ?? "";
    return { status: r.status, headers: r.headers, body: type.includes("json") ? await r.json() : await r.text() };
};
const child = async (i) => {
    while (children.length <= i) await new Promise((r) => setTimeout(r, 5));
    return children[i];
};

before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    const app = express();
    app.use(express.json());
    app.use((req, res) => media.handle(A, req.path, req, res, { who: "test", ip: "127.0.0.1" }));
    await new Promise((resolve) => (server = app.listen(0, "127.0.0.1", resolve)));
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
    live = null;
    children = [];
    daemonAsked = [];
    media = createFleetMedia({
        relay: async (_ownId, path, params) => {
            daemonAsked.push([path, JSON.parse(JSON.stringify(params))]); // as it goes over the channel
            return live;
        },
        startCli,
        isRunning: () => live !== null,
    });
});

describe("fleet media: a running account", () => {
    it("asks its daemon, and passes answers and refusals on", async () => {
        live = { ok: true, cleanup: { id: ID, state: "checking" } };
        const choice = { all: true, kinds: ["photo"], olderThanDays: 30 };
        const r = await call("/media-cleanups", "POST", { ...choice, action: "start", id: "sneaked-in" });
        assert.deepEqual([r.status, r.body], [202, { cleanup: live.cleanup }]);
        const [[path, { id, ...asked }]] = daemonAsked;
        assert.deepEqual([path, asked], ["/media-cleanup", { action: "check", ...choice }]);
        assert.notEqual(id, "sneaked-in");
        live = { ok: false, code: "NO_ROOM", error: "no room", status: 507, neededBytes: 9, freeBytes: 1 };
        const no = await call(`/media-cleanups/${ID}/zip`, "POST", { what: "all" });
        assert.deepEqual(
            [no.status, no.body],
            [507, { error: "no room", code: "NO_ROOM", neededBytes: 9, freeBytes: 1 }],
        );
        live = { ok: false, tooOld: true, error: "old" };
        assert.equal((await call("/media-use")).body.code, "DAEMON_TOO_OLD");
        live = { ok: false, unanswered: true, error: "timeout" };
        assert.equal((await call("/media-use")).status, 503);
        assert.equal(children.length, 0);
    });

    it("unknown paths and methods", async () => {
        live = { ok: true };
        for (const p of [
            "/media-use/x",
            "/media-cleanups/short",
            `/media-cleanups/${ID}/run`,
            `/media-cleanups/${ID}/stop/1`,
        ])
            assert.equal((await call(p)).status, 404, p);
        for (const [m, p] of [
            ["DELETE", "/media-use"],
            ["GET", `/media-cleanups/${ID}/start`],
            ["POST", `/media-cleanups/${ID}`],
        ])
            assert.equal((await call(p, m)).status, 405, p);
        assert.equal(daemonAsked.length, 0);
    });
});

describe("fleet media: a stopped account", () => {
    it("runs one child at a time, answers with its first words, and ends it before a start", async () => {
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        assert.deepEqual(c.args, ["--json", "--account", A, "db", "media-cleanup", "request"]);
        assert.deepEqual(c.params, { action: "start", id: ID, what: "all", by: "An" });
        const running = { id: ID, state: "running", run: { what: "all", by: "An" } };
        c.onProgress({ cleanup: running });
        assert.deepEqual((await started).body, { cleanup: running });
        // The same again joins it; another one waits its turn.
        assert.equal((await call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" })).status, 202);
        const other = await call("/media-cleanups/check-0002/start", "POST", { what: "all", by: "An" });
        assert.deepEqual([other.status, other.body.code, other.body.runningId], [409, "CLEANUP_RUNNING", ID]);
        assert.equal(children.length, 1);
        await media.release(A);
        assert.deepEqual(c.signals, ["SIGTERM"]);
        // Until the daemon answers nothing new begins here.
        assert.equal((await call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" })).status, 503);
        assert.equal(children.length, 1);
    });

    it("goes on with a run whose process is gone when somebody looks", async () => {
        const got = call(`/media-cleanups/${ID}`);
        const running = { id: ID, state: "running", run: { what: "again", by: "An" } };
        (await child(0)).end({ cleanup: running });
        assert.equal((await got).body.cleanup.state, "running");
        assert.deepEqual((await child(1)).params, { action: "start", id: ID, what: "again", by: "An" });
        children[1].end({});
    });

    it("a child's refusal keeps its code; a locked key layer says what to do", async () => {
        const one = call(`/media-cleanups/${ID}`);
        (await child(0)).end({ error: "no such", code: "CLEANUP_NOT_FOUND", status: 404 }, 1);
        assert.deepEqual(
            [(await one).status, (await one).body],
            [404, { error: "no such", code: "CLEANUP_NOT_FOUND" }],
        );
        const two = call("/media-use");
        (await child(1)).end({ error: "locked", code: "LOCKED" }, 1);
        assert.deepEqual([(await two).status, (await two).body.code], [409, "DATA_LOCKED"]);
    });
});

describe("fleet media: a ZIP part", () => {
    it("byte ranges; gone, unknown and expired ones say so", async () => {
        mkdirSync(zipDir(A, ID), { recursive: true });
        writeFileSync(zipPartFile(A, ID, 1), "0123456789");
        const parts = [1, 2].map((n) => ({ n, name: `media-check-${n}.zip`, bytes: 10, items: 1 }));
        live = { ok: true, cleanup: { id: ID, state: "checked", zip: { state: "ready", parts } } };
        const at = (n) => `/media-cleanups/${ID}/zip/${n}`;
        const whole = await call(at(1));
        assert.deepEqual([whole.status, whole.body], [200, "0123456789"]);
        assert.match(whole.headers.get("content-disposition"), /media-check-1\.zip/);
        const part = await call(at(1), "GET", undefined, { Range: "bytes=4-6" });
        assert.deepEqual([part.status, part.body], [206, "456"]);
        assert.deepEqual([(await call(at(2))).status, (await call(at(3))).status], [410, 404]);
        live.cleanup.zip = { state: "expired", parts: [] };
        assert.equal((await call(at(1))).body.code, "ZIP_GONE");
    });

    it("the ZIPs of a stopped account go after their day", () => {
        const file = zipPartFile(A, "check-0003", 1);
        mkdirSync(zipDir(A, "check-0003"), { recursive: true });
        writeFileSync(file, "x");
        const sweep = () => (media.start(() => [A]), media.stop());
        sweep();
        assert.ok(existsSync(file));
        const old = new Date(Date.now() - 25 * 3_600_000);
        utimesSync(file, old, old);
        utimesSync(zipDir(A, "check-0003"), old, old);
        sweep();
        assert.ok(!existsSync(file));
    });
});
