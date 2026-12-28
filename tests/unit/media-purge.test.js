/**
 * The media purge and the count per day (src/core/media-purge.js). It deletes a customer's files, so most of this is what
 * must stay:
 * - every message with its text; media from the day itself on; a file a newer message still uses, with every pointer to
 *   it; another account's file in a shared media folder; media without a date; everything, when an argument is bad;
 * - the quota's clock, grace period and retention floor are not touched;
 * - what a removed file leaves is what the quota purge leaves: `localPath` null and `mediaPrunedAt`, no new download.
 * And what must go: the oldest first, until maxBytes are freed. Stopped halfway or run twice it goes on correctly; one
 * runs at a time per account, in the daemon when one runs, else under its lock; the usage is measured again after it.
 *
 * Red if a bound is off by a day, if a shared or foreign file goes, if a bad argument removes anything, if a second
 * purge starts beside the first, or if a stopped account keeps the usage figure from before the purge.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import {
    closeDb,
    getMessageById,
    getRetentionFloor,
    initDb,
    insertMessage,
    setMessageLocalPath,
    storedMediaOldestFirst,
    verifyMessageRows,
} from "../../src/core/db.js";
import { callViaDaemon, startDaemonChannel } from "../../src/core/daemon-channel.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import { checkMediaPurge, utcDayStart } from "../../src/core/media-purge-args.js";
import {
    MEDIA_PURGE_ROUTE,
    createMediaPurgeRunner,
    mediaByDay,
    purgeMediaHere,
    purgeMediaViaDaemon,
    purgeOldestMedia,
} from "../../src/core/media-purge.js";
import { hostUsage, readQuotaState, startStorageJobs } from "../../src/core/storage-quota.js";

const DAY = 86_400_000;
const D0 = Date.UTC(2026, 0, 1);
const KB = 1000;
let n = 0;
const freshId = () => String(1000000000000000500n + BigInt(n++));
const row = (id) => getMessageById(id);

/** An account with one photo of 1000 bytes at noon of each of `days` days from 2026-01-01 on; its db stays open. */
function account(days = 5) {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(join(dir, "media", "t1"), { recursive: true });
    const db = initDb(getAccountDbPath(id));
    const a = { id, dir, db, file: (name) => join(dir, "media", "t1", `${name}.bin`) };
    a.add = (msgId, timestamp, path = a.file(msgId)) => {
        insertMessage({ msgId, threadId: "t1", senderId: "1", text: `text of ${msgId}`, timestamp, type: "photo" });
        if (!existsSync(path)) writeFileSync(path, Buffer.alloc(KB, 1));
        setMessageLocalPath(msgId, path);
        return path;
    };
    for (let i = 0; i < days; i++) a.add(`m${i}`, D0 + i * DAY + DAY / 2);
    a.purge = (o = {}) => purgeOldestMedia({ ownId: id, before: "2026-01-04", maxBytes: 100 * KB, ...o });
    a.left = () => [...Array(days).keys()].filter((i) => existsSync(a.file(`m${i}`)));
    return a;
}

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => closeDb());

describe("media purge: arguments", () => {
    it("a day is a real UTC day in one spelling", () => {
        assert.equal(utcDayStart("2026-01-02"), D0 + DAY);
        assert.equal(utcDayStart("2028-02-29"), Date.UTC(2028, 1, 29));
        for (const bad of [
            "2026-02-29",
            "2026-13-01",
            "2026-1-2",
            " 2026-01-02",
            "2026-01-02Z",
            "",
            null,
            undefined,
            5,
        ])
            assert.equal(utcDayStart(bad), null, String(bad));
    });

    it("both bounds are required, and a day past tomorrow is refused", () => {
        const now = D0 + DAY / 2;
        assert.deepEqual(checkMediaPurge({ before: "2026-01-02", maxBytes: 1 }, now).value.dryRun, false);
        assert.ok(checkMediaPurge({ before: "2026-01-05", maxBytes: 1 }, now).error);
        for (const maxBytes of [undefined, null, 0, -5, 0.5, NaN, Infinity, "10", 2 ** 60])
            assert.ok(checkMediaPurge({ before: "2026-01-01", maxBytes }, now).error, String(maxBytes));
        assert.ok(checkMediaPurge(undefined, now).error);
    });

    it("the purge itself refuses them too, and removes nothing", async () => {
        const a = account();
        for (const bad of [
            { before: undefined },
            { before: "" },
            { before: "2026-02-30" },
            { maxBytes: undefined },
            { maxBytes: 0 },
            { maxBytes: "5000" },
            { dryRun: "no" },
        ])
            await assert.rejects(a.purge(bad), { code: "INVALID_MEDIA_PURGE" }, JSON.stringify(bad));
        assert.throws(() => storedMediaOldestFirst({ before: undefined, limit: 5 }), /needs that time/);
        assert.deepEqual(a.left(), [0, 1, 2, 3, 4]);
    });
});

describe("media purge: what goes and what stays", () => {
    it("removes the files before the day only; the messages stay as after the age purge", async () => {
        const a = account();
        const midnight = a.add("edge", D0 + 3 * DAY); // 2026-01-04T00:00Z: the day itself, exclusive
        const last = a.add("last", D0 + 3 * DAY - 1);
        const r = await a.purge({ now: D0 + 10 * DAY });
        assert.deepEqual(
            [r.files, r.bytes, r.kept, r.failed, r.reachedMax, r.stopped],
            [4, 4 * KB, 0, 0, false, false],
        );
        assert.deepEqual(a.left(), [3, 4]);
        assert.deepEqual([existsSync(midnight), existsSync(last)], [true, false]);
        for (const id of ["m0", "m1", "m2", "m3", "m4", "edge", "last"]) assert.equal(row(id).text, `text of ${id}`);
        const marks = a.db.prepare("SELECT msgId, localPath, mediaPrunedAt AS at FROM messages ORDER BY msgId").all();
        const of = (id) => marks.find((x) => x.msgId === id);
        assert.deepEqual([of("m0").localPath, of("m0").at], [null, D0 + 10 * DAY]);
        assert.deepEqual([of("m3").localPath, of("m3").at], [a.file("m3"), null]);
        const v = verifyMessageRows({});
        assert.deepEqual([v.bad, v.missing], [0, 0]);
    });

    it("oldest first, and stops with the file that reaches maxBytes", async () => {
        const a = account();
        const r = await a.purge({ maxBytes: 1500 });
        assert.deepEqual([r.files, r.bytes, r.reachedMax], [2, 2 * KB, true]);
        assert.deepEqual(a.left(), [2, 3, 4]);
        const exact = await a.purge({ maxBytes: KB });
        assert.equal(exact.files, 1);
        assert.deepEqual(a.left(), [3, 4]);
    });

    it("crosses pages in order: 450 files on one instant and their neighbors", async () => {
        const a = account(5);
        for (let i = 0; i < 450; i++) a.add(`same${i}`, D0 + DAY);
        const r = await a.purge({ before: "2026-01-03" });
        assert.equal(r.files, 452);
        assert.deepEqual(a.left(), [2, 3, 4]);
    });

    it("--dry-run counts the same and changes nothing", async () => {
        const a = account();
        const r = await a.purge({ dryRun: true });
        assert.deepEqual([r.dryRun, r.files, r.bytes], [true, 3, 3 * KB]);
        assert.deepEqual(a.left(), [0, 1, 2, 3, 4]);
        assert.equal(row("m0").localPath, a.file("m0"));
    });

    it("a file a newer message still uses stays, and so does every pointer to it", async () => {
        const a = account();
        a.add("forward", D0 + 4 * DAY, a.file("m0"));
        const r = await a.purge();
        assert.deepEqual([r.files, r.kept], [2, 1]);
        assert.deepEqual(a.left(), [0, 3, 4]);
        assert.equal(row("m0").localPath, a.file("m0"));
        assert.equal(row("forward").localPath, a.file("m0"));
    });

    it("a file shared by old messages only goes once, in the newest one's turn, and frees its bytes once", async () => {
        const a = account();
        a.add("again", D0 + 2 * DAY, a.file("m0"));
        const first = await a.purge({ maxBytes: 1 });
        assert.equal(first.files, 1);
        assert.deepEqual(a.left(), [0, 2, 3, 4], "m1 is older than the newest use of m0's file");
        const rest = await a.purge();
        assert.deepEqual([rest.files, rest.bytes], [2, 2 * KB]);
        assert.deepEqual([row("m0").localPath, row("again").localPath], [null, null]);
    });

    it("a file sealed for another account in a shared folder is never touched", async () => {
        const a = account();
        const other = freshId();
        mkdirSync(getAccountDir(other), { recursive: true });
        const shared = join(CONFIG_DIR, "shared-media");
        mkdirSync(shared, { recursive: true });
        const theirs = join(shared, "theirs.jpg");
        const mine = join(shared, "mine.jpg");
        writeSealedMedia(theirs, scopeOfDir(getAccountDir(other)), { msgId: "x" }, Buffer.from("theirs"));
        writeSealedMedia(mine, scopeOfDir(a.dir), { msgId: "y" }, Buffer.from("mine"));
        a.add("x", D0 + 1, theirs);
        a.add("y", D0 + 2, mine);
        const r = await a.purge();
        assert.equal(r.kept, 1);
        assert.deepEqual([existsSync(theirs), existsSync(mine)], [true, false]);
        assert.equal(row("x").localPath, theirs);
    });

    it("another account's own files stay", async () => {
        const b = account();
        closeDb();
        const a = account();
        await a.purge();
        assert.deepEqual(b.left(), [0, 1, 2, 3, 4]);
    });

    it("media without a date is neither counted nor removed", async () => {
        const a = account(1);
        const undated = a.add("undated", D0);
        a.db.prepare("UPDATE messages SET timestamp = 0 WHERE msgId = 'undated'").run();
        assert.equal((await a.purge()).files, 1);
        assert.equal(existsSync(undated), true);
        assert.deepEqual(await mediaByDay(), []);
    });
});

describe("media purge: halfway, twice, one at a time", () => {
    it("stopped after a file, it says so; the next run goes on", async () => {
        const a = account();
        let asked = 0;
        const r = await a.purge({ stopped: () => existsSync(a.file("m0")) === false && ++asked > 0 });
        assert.deepEqual([r.files, r.stopped], [1, true]);
        assert.deepEqual(a.left(), [1, 2, 3, 4]);
        assert.deepEqual([(await a.purge()).files, a.left()], [2, [3, 4]]);
        const again = await a.purge();
        assert.deepEqual([again.files, again.bytes, a.left()], [0, 0, [3, 4]]);
    });

    it("a pointer whose file went in a killed run is cleared and frees nothing", async () => {
        const a = account();
        rmSync(a.file("m0"));
        const r = await a.purge({ maxBytes: KB });
        assert.deepEqual([r.missing, r.files, r.bytes], [1, 1, KB]);
        assert.equal(row("m0").localPath, null);
        assert.deepEqual(a.left(), [2, 3, 4]);
    });

    it("the daemon runs it over its channel, refuses a second one and bad bounds, and measures again", async () => {
        const a = account();
        let open;
        const gate = new Promise((r) => (open = r));
        let walks = 0;
        const usageCache = { adjust: () => {}, settled: async () => {}, refresh: async () => void walks++ };
        const runner = createMediaPurgeRunner({
            ownId: a.id,
            usageCache,
            exclusive: async (fn) => (await gate, fn()),
        });
        const channel = await startDaemonChannel({
            getApi: () => null,
            accountDir: a.dir,
            onMediaPurge: (p) => runner.serve(p),
        });
        const call = (p) => callViaDaemon(a.dir, MEDIA_PURGE_ROUTE, p);
        try {
            const args = { before: "2026-01-04", maxBytes: 100 * KB };
            assert.equal((await call({ action: "start", before: "2026-01-04" })).code, "INVALID_MEDIA_PURGE");
            assert.equal((await call({ ...args })).code, "INVALID_MEDIA_PURGE", "no action starts nothing");
            const seen = [];
            const first = purgeMediaViaDaemon(call, args, { onProgress: (p) => seen.push(p), everyMs: 10 });
            while (!seen.length) await new Promise((r) => setTimeout(r, 5));
            await assert.rejects(purgeMediaViaDaemon(call, args, { everyMs: 10 }), { code: "PURGE_RUNNING" });
            assert.deepEqual(a.left(), [0, 1, 2, 3, 4], "it waits for the quota pass");
            open();
            const r = await first;
            assert.deepEqual([r.files, r.bytes], [3, 3 * KB]);
            assert.deepEqual(seen.at(-1), { done: 3 * KB, total: 100 * KB });
            assert.equal(walks, 1);
            assert.equal(readQuotaState(a.dir).lastPurge.freedBytes, 3 * KB);
        } finally {
            channel.stop();
        }
        assert.equal(await purgeMediaViaDaemon(async () => null, { before: "2026-01-04", maxBytes: 1 }), null);
    });

    it("cancelled, or with nobody asking any more, the daemon's purge stops", async () => {
        for (const how of ["cancel", "gone"]) {
            const a = account();
            let clock = D0 + 10 * DAY;
            let open;
            const gate = new Promise((r) => (open = r));
            const runner = createMediaPurgeRunner({
                ownId: a.id,
                now: () => clock,
                exclusive: async (fn) => (await gate, fn()),
            });
            const { run } = runner.serve({ action: "start", before: "2026-01-04", maxBytes: 100 * KB });
            if (how === "cancel") runner.serve({ action: "cancel", runId: run.id });
            else clock += 61_000;
            open();
            await runner.idle();
            const end = runner.serve({ action: "status", runId: run.id }).run;
            assert.deepEqual([end.state, end.report.stopped, end.report.files], ["done", true, 0], how);
            assert.deepEqual(a.left(), [0, 1, 2, 3, 4]);
            closeDb();
        }
    });

    it("the quota pass and the purge of one daemon never overlap", async () => {
        const a = account();
        const jobs = startStorageJobs({ ownId: a.id, emit: () => {}, log: () => {} });
        try {
            const order = [];
            let open;
            const gate = new Promise((r) => (open = r));
            const purge = jobs.exclusive(async () => {
                await gate;
                order.push("purge");
            });
            const pass = jobs.runNow({ dryRun: true }).then(() => order.push("pass"));
            await new Promise((r) => setTimeout(r, 30));
            assert.deepEqual(order, []);
            open();
            await Promise.all([purge, pass]);
            assert.deepEqual(order, ["purge", "pass"]);
        } finally {
            jobs.stop();
        }
    });
});

describe("media purge: a stopped account", () => {
    const old = { db: 1, media: 999_999, outbox: 0, uploads: 0, total: 1_000_000, measuredAt: 1 };
    const clocks = { account: { level: "over", overSince: D0, purgeAt: D0 + 45 * DAY }, tenants: {}, lastPass: null };

    it("runs under its lock without a login, and leaves a new usage and the same quota clock", async () => {
        const a = account();
        const floor = getRetentionFloor();
        closeDb();
        writeFileSync(join(a.dir, "quota-state.json"), JSON.stringify({ usage: old, ...clocks }));
        const r = await purgeMediaHere({ ownId: a.id, before: "2026-01-04", maxBytes: 100 * KB });
        assert.equal(r.files, 3);
        assert.equal(existsSync(join(a.dir, "daemon.lock")), false, "the lock is released");
        const state = readQuotaState(a.dir);
        assert.equal(state.usage.media, 2 * KB);
        assert.equal(state.lastPurge.freedBytes, 3 * KB);
        assert.deepEqual(state.account, clocks.account);
        const h = hostUsage([a.id]).accounts[0];
        assert.ok(h.totalBytes < old.total, "a console reads the new figure");
        initDb(getAccountDbPath(a.id));
        assert.deepEqual(getRetentionFloor(), floor);
    });

    it("stopped halfway, the usage from before it is gone already", async () => {
        const a = account();
        closeDb();
        writeFileSync(join(a.dir, "quota-state.json"), JSON.stringify({ usage: old, ...clocks }));
        let during;
        await purgeMediaHere({
            ownId: a.id,
            before: "2026-01-04",
            maxBytes: 100 * KB,
            stopped: () => {
                during ??= readQuotaState(a.dir);
                return false;
            },
        });
        assert.equal(during.usage ?? null, null);
        assert.deepEqual(during.account, clocks.account);
    });

    it("a held lock, bad bounds or no database: nothing is removed", async () => {
        const a = account();
        closeDb();
        const args = { ownId: a.id, before: "2026-01-04", maxBytes: 100 * KB };
        await assert.rejects(purgeMediaHere({ ...args, maxBytes: undefined }), { code: "INVALID_MEDIA_PURGE" });
        const lock = join(a.dir, "daemon.lock");
        writeFileSync(lock, String(process.pid));
        await assert.rejects(purgeMediaHere(args), /holds this account/);
        assert.equal(existsSync(lock), true, "a lock that is not ours stays");
        rmSync(lock);
        assert.deepEqual(a.left(), [0, 1, 2, 3, 4]);
        const none = freshId();
        await assert.rejects(purgeMediaHere({ ...args, ownId: none }), /no message database/);
        assert.equal(existsSync(getAccountDbPath(none)), false, "none is made");
    });
});

describe("stored media by day", () => {
    it("bytes and files per UTC day, oldest first; missing files and shared ones are counted right", async () => {
        const a = account(3);
        a.add("late", D0 + DAY - 1); // 23:59:59.999 of the first day
        a.add("forward", D0 + 2 * DAY + 5, a.file("m0")); // m0's file now counts with the newest message using it
        rmSync(a.file("m1"));
        insertMessage({ msgId: "t", threadId: "t1", senderId: "1", text: "no file", timestamp: D0, type: "text" });
        assert.deepEqual(await mediaByDay(), [
            { day: "2026-01-01", bytes: KB, files: 1 },
            { day: "2026-01-03", bytes: 2 * KB, files: 2 },
        ]);
    });

    it("the days before a bound are what a purge up to it frees", async () => {
        const a = account(5);
        a.add("forward", D0 + 4 * DAY, a.file("m0"));
        const days = (await mediaByDay()).filter((d) => d.day < "2026-01-04");
        const r = await a.purge();
        assert.equal(
            r.bytes,
            days.reduce((s, d) => s + d.bytes, 0),
        );
    });

    it("hands the loop back between pages", async () => {
        const a = account(1);
        for (let i = 0; i < 450; i++) a.add(`p${i}`, D0 + i);
        let pauses = 0;
        const [d] = await mediaByDay({ pause: async () => void pauses++ });
        assert.equal(d.files, 451);
        assert.equal(pauses, 3);
    });
});
