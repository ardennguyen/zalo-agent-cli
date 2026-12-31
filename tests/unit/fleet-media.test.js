/**
 * The controller's routes for an account's media use and clean-ups (src/core/fleet-media.js): what each one asks, where
 * it is asked (the running daemon, or a child for a stopped account), and that a child is ended before the account
 * starts, or once this engine lost the account's lease.
 *
 * Red if a stopped account gets two children at once, if a start does not wait for the child, if a stop makes a deletion
 * go on, if a refusal loses its code, if a long answer is cut, or if a path or a part that is not there is handed out.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { addAccount } from "../../src/core/accounts.js";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import * as cacheDb from "../../src/core/db.js";
import { createFleetMedia } from "../../src/core/fleet-media.js";
import { startSelf } from "../../src/core/fleet-serve.js";
import { zipDir, zipPartFile } from "../../src/core/media-cleanup.js";

const A = "1000000000000000801";
const ID = "check-0001";
let server;
let base;
let media;
let live; // the daemon's answer to a request; null: none runs
let children;
let daemonAsked;
let leased;
let locked; // whether the account counts as running while a child works on it: the child holds its lock
let deaf; // whether the children go on whatever they are told, until they are killed

/** A child as startSelf gives it, ended by the test. */
function startCli(args, { input, onProgress }) {
    const c = { args, params: JSON.parse(input), onProgress, signals: [] };
    c.done = new Promise(
        (resolve) => (c.end = (reply, code = 0) => resolve({ code, stdout: JSON.stringify(reply), stderr: "" })),
    );
    children.push(c);
    return {
        done: c.done,
        cancel: (s) => (c.signals.push(s), (deaf && s !== "SIGKILL") || c.end({}, s === "SIGKILL" ? 130 : 0)),
    };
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
    leased = true;
    deaf = false;
    locked = false;
    media = createFleetMedia({
        relay: async (_ownId, path, params) => {
            daemonAsked.push([path, JSON.parse(JSON.stringify(params))]); // as it goes over the channel
            return live;
        },
        startCli,
        isRunning: () => live !== null || locked,
        mayWork: () => leased,
        leaseEveryMs: 5,
        endMs: 50,
        stopMs: 50,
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

    it("a stop of a run whose process is gone writes it down, and nothing goes on with it", async () => {
        const stop = call(`/media-cleanups/${ID}/stop`, "POST");
        const running = { id: ID, state: "running", run: { what: "all", by: "An" } };
        const c = await child(0);
        assert.deepEqual(c.params, { action: "stop", id: ID });
        // However the record looks by now, a stop is no reason to go on.
        c.end({ cleanup: running });
        assert.equal((await stop).status, 202);
        const got = call(`/media-cleanups/${ID}`);
        (await child(1)).end({ cleanup: running });
        await got;
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(children.length, 2);
    });

    it("the lock of its own child is no daemon: a look and a stop reach the work", async () => {
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        const running = { id: ID, state: "running", run: { what: "all", by: "An" } };
        c.onProgress({ cleanup: running });
        await started;
        locked = true;
        void c.done.then(() => (locked = false));
        const got = call(`/media-cleanups/${ID}`);
        (await child(1)).end({ cleanup: running });
        assert.equal((await got).body.cleanup?.state, "running");
        const stop = call(`/media-cleanups/${ID}/stop`, "POST");
        (await child(2)).end({ cleanup: { id: ID, state: "stopped" } });
        assert.equal((await stop).body.cleanup.state, "stopped");
        assert.deepEqual(c.signals, ["SIGINT"]);
        // Somebody else's lock is one.
        locked = true;
        assert.equal((await call(`/media-cleanups/${ID}`)).status, 503);
        assert.equal(children.length, 3);
    });

    it("a stop ends the child at work first, also one that had not begun", async () => {
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        const stop = call(`/media-cleanups/${ID}/stop`, "POST");
        const s = await child(1);
        assert.deepEqual([c.signals, s.params], [["SIGINT"], { action: "stop", id: ID }]);
        s.end({ cleanup: { id: ID, state: "stopped" } });
        assert.equal((await stop).body.cleanup.state, "stopped");
        await started;
        assert.equal(children.length, 2);
    });

    it("the same question asked at once or again right after takes one child; a change is seen at once", async () => {
        const asked = [1, 2, 3].map(() => call(`/media-cleanups/${ID}`));
        (await child(0)).end({ cleanup: { id: ID, state: "checked" } });
        for (const r of await Promise.all(asked)) assert.equal(r.body.cleanup.state, "checked");
        assert.equal((await call(`/media-cleanups/${ID}`)).status, 200);
        assert.equal(children.length, 1);
        const zip = call(`/media-cleanups/${ID}/zip`, "POST", { what: "all" });
        (await child(1)).end({ cleanup: { id: ID, state: "checked", zip: { state: "ready", parts: [] } } });
        await zip;
        const after = call(`/media-cleanups/${ID}`);
        (await child(2)).end({ cleanup: { id: ID, state: "checked", zip: { state: "ready", parts: [] } } });
        assert.equal((await after).body.cleanup.zip.state, "ready");
    });

    it("a lost lease ends the child, and nothing begins without one", async () => {
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        c.onProgress({ cleanup: { id: ID, state: "running", run: { what: "all", by: "An" } } });
        await started;
        assert.deepEqual(c.signals, []);
        leased = false;
        await c.done;
        assert.deepEqual(c.signals, ["SIGTERM"]);
        assert.equal((await call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" })).status, 503);
        assert.equal(children.length, 1);
    });

    it("a child that does not end is killed, so a start never waits for good", { timeout: 10_000 }, async () => {
        deaf = true;
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        c.onProgress({ cleanup: { id: ID, state: "done", run: { what: "all", by: "An" } } });
        await started;
        await media.release(A);
        assert.deepEqual(c.signals, ["SIGTERM", "SIGKILL"]);
    });

    it("a stop answers although the child takes long, and is asked again", { timeout: 10_000 }, async () => {
        deaf = true;
        const started = call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        const c = await child(0);
        const stop = () => call(`/media-cleanups/${ID}/stop`, "POST");
        const [first, second] = [await stop(), await stop()];
        assert.deepEqual([first.status, first.body.code, second.status], [503, "ACCOUNT_BUSY", 503]);
        assert.deepEqual(c.signals, ["SIGINT"], "a second one would end it in the middle of a file");
        c.end({});
        await started;
        const third = stop();
        (await child(1)).end({ cleanup: { id: ID, state: "stopped" } });
        assert.equal((await third).body.cleanup.state, "stopped");
    });

    it("while an account is being removed nothing begins, however long that takes", async () => {
        const reading = call(`/media-cleanups/${ID}`);
        const reader = await child(0);
        const free = await media.release(A, { hold: true });
        assert.deepEqual([reader.signals, (await reading).status], [["SIGKILL"], 503]);
        // A page that goes on asking does not open the database either.
        assert.equal((await call(`/media-cleanups/${ID}`)).status, 503);
        const start = () => call(`/media-cleanups/${ID}/start`, "POST", { what: "all", by: "An" });
        assert.equal((await start()).status, 503);
        (await media.release(A, { hold: true }))();
        free();
        assert.equal((await start()).status, 503, "a moment longer");
        assert.equal(children.length, 1);
    });

    it("the answer of an account with 5,000 conversations arrives whole, from a real child", async () => {
        addAccount(A, "An");
        mkdirSync(getAccountDir(A), { recursive: true });
        writeFileSync(join(getAccountDir(A), "hidden-threads.json"), JSON.stringify({ threadIds: [], hasPin: false }));
        cacheDb.initDb(getAccountDbPath(A));
        const some = { items: 3, bytes: 123_456 };
        const none = { items: 0, bytes: 0 };
        const by = { free: some, zalo: some, zcloud: none, lost: none };
        cacheDb.putMediaCleanup({
            id: ID,
            state: "checked",
            createdAt: Date.now(),
            expiresAt: Date.now() + 86_400_000,
            scope: { conversations: "all", kinds: ["photo"], olderThanDays: 0, before: null },
            totals: { ...by, chosen: some, kept: none },
            byConversation: Array.from({ length: 5000 }, (_, i) => ({
                threadId: String(2000000000000000000n + BigInt(i)),
                type: "group",
                ...by,
            })),
        });
        cacheDb.closeDb();
        const script = process.argv[1];
        process.argv[1] = fileURLToPath(new URL("../../src/index.js", import.meta.url));
        try {
            media = createFleetMedia({ relay: async () => null, startCli: startSelf, isRunning: () => false });
            const { status, body } = await call(`/media-cleanups/${ID}`);
            assert.equal(status, 200, JSON.stringify(body).slice(0, 300));
            assert.equal(body.cleanup.byConversation.length, 5000);
            assert.ok(JSON.stringify(body).length > 262_144);
        } finally {
            process.argv[1] = script;
        }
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

    it("an account whose ZIPs cannot be looked at ends neither the sweep nor the controller", () => {
        const [bad, file] = [zipDir("1000000000000000802"), zipPartFile(A, "check-0004", 1)];
        mkdirSync(join(bad, ".."), { recursive: true });
        writeFileSync(bad, "a file where the folder should be");
        mkdirSync(zipDir(A, "check-0004"), { recursive: true });
        writeFileSync(file, "x");
        const old = new Date(Date.now() - 25 * 3_600_000);
        utimesSync(file, old, old);
        utimesSync(zipDir(A, "check-0004"), old, old);
        media.start(() => ["1000000000000000802", A]);
        media.stop();
        assert.ok(!existsSync(file));
        const none = () => {
            throw new Error("the accounts cannot be read");
        };
        assert.doesNotThrow(() => (media.start(none), media.stop()));
        rmSync(bad);
    });
});
