/**
 * Leftover files (src/core/media-leftovers.js): stored media no message uses. Counted at most once a day and shown as
 * `leftover`; deleted only with `retention.leftovers`, and only when old enough, the account's own, and still unused.
 *
 * Red if a file a message uses is counted or goes, if anything is deleted by default or for another account, if a cache
 * that lost its messages leads to a deletion, or if a walk that was cut short counts a folder twice.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import {
    clearMessageLocalPath,
    closeDb,
    initDb,
    insertMessage,
    setMessageLocalPath,
    upsertCloudItem,
} from "../../src/core/db.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import { COUNT_EVERY_MS, createLeftoverJob, leftoverOf } from "../../src/core/media-leftovers.js";
import { fleetPurge } from "../../src/core/fleet-purge.js";
import { applyPolicy } from "../../src/core/policy-store.js";
import { describeStorage, hostUsage, resolveRetention, startStorageJobs } from "../../src/core/storage-quota.js";

const DAY = 86_400_000;
let n = 0;
const freshId = () => String(1000000000000000300n + BigInt(n++));

/** An account with `used` photos its messages use, in two conversations; its db stays open. */
function account({ used = 6, downloadDir = null } = {}) {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(join(dir, "media"), { recursive: true });
    if (downloadDir) writeFileSync(join(dir, "mcp-config.json"), JSON.stringify({ media: { downloadDir } }));
    const db = initDb(getAccountDbPath(id));
    const a = { id, dir, db, media: join(dir, "media"), log: [] };
    /** A file of 1000 bytes, `age` days old; sealed for `owner` when `meta` is given. */
    a.put = (rel, { age = 100, root = a.media, meta = null, owner = dir } = {}) => {
        const file = join(root, rel);
        mkdirSync(dirname(file), { recursive: true });
        if (meta) writeSealedMedia(file, scopeOfDir(owner), meta, Buffer.alloc(1000, 1));
        else writeFileSync(file, Buffer.alloc(1000, 1));
        const at = new Date(Date.now() - age * DAY);
        utimesSync(file, at, at);
        return file;
    };
    a.message = (msgId, localPath, timestamp = Date.now() - 100 * DAY) => {
        insertMessage({ msgId, threadId: "t1", senderId: "1", text: "x", timestamp, type: "photo" });
        if (localPath) setMessageLocalPath(msgId, localPath);
    };
    a.used = [...Array(used).keys()].map((i) => {
        const file = a.put(`t${i % 2}/used${i}.jpg`);
        a.message(`m${i}`, file);
        return file;
    });
    a.job = (o = {}) =>
        createLeftoverJob({ ownId: id, days: () => null, rest: async () => {}, log: (l) => a.log.push(l), ...o });
    a.intact = () => a.used.every((f) => existsSync(f));
    return a;
}

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => closeDb());

describe("leftover files: the count", () => {
    it("is null before the first one, then what no message uses, in every usage answer", async () => {
        const a = account();
        assert.equal(leftoverOf(a.id), null);
        assert.equal(describeStorage(a.id).leftover, null);
        a.put("t1/a.jpg");
        a.put("t9/deep/b.jpg");
        const r = await a.job().count();
        assert.deepEqual([r.files, r.bytes], [2, 2000]);
        assert.match(r.measuredAt, /^\d{4}-\d\d-\d\dT.*Z$/);
        assert.deepEqual(describeStorage(a.id).leftover, r);
        assert.deepEqual(hostUsage([a.id]).accounts[0].leftover, r);
        assert.deepEqual(a.log, []);
    });

    it("knows a message without a date, the cloud index, an extra file, the index files and a file being written", async () => {
        const a = account();
        a.message("undated", a.put("t1/undated.jpg"));
        a.db.prepare("UPDATE messages SET timestamp = 0 WHERE msgId = 'undated'").run();
        upsertCloudItem({ noiseId: "n1", threadId: "t1", msgId: "0", localPath: a.put("t1/cloud.jpg"), raw_data: {} });
        a.message("main", a.put("t1/main.jpg", { meta: { msgId: "main", att: 0 } }));
        a.put("t1/main_1.jpg", { meta: { msgId: "main", att: 1 } });
        a.put("_conversations.json");
        a.put("_dead-links.json");
        a.put("t1/new.jpg.tmp");
        assert.equal((await a.job().count()).files, 0);
        // Once the message's media was purged, its extra files are leftovers.
        clearMessageLocalPath("main", Date.now());
        assert.equal((await a.job().count({ force: true })).files, 2);
    });

    it("an HD copy is one only without the photo it lies beside", async () => {
        const a = account();
        a.message("main", a.put("t1/main.jpg", { meta: { msgId: "main", att: 0 } }));
        a.put("t1/main.jpg.hd", { meta: { msgId: "main", att: 0, hd: true } });
        assert.equal((await a.job().count()).files, 0);
        a.put("t1/older.jpg.hd", { meta: { msgId: "main", att: 0, hd: true } });
        assert.equal((await a.job().count({ force: true })).files, 1);
        clearMessageLocalPath("main", null);
        assert.equal((await a.job().count({ force: true })).files, 3);
    });

    it("runs once a day", async () => {
        const a = account();
        let at = Date.now();
        const job = a.job({ now: () => at });
        assert.equal((await job.count()).files, 0);
        a.put("t1/a.jpg");
        at += COUNT_EVERY_MS - 1;
        assert.equal(await job.count(), null);
        assert.equal(leftoverOf(a.id).files, 0);
        at += 1;
        assert.equal((await job.count()).files, 1);
    });

    it("cut short, it goes on where it was; the last result stays meanwhile", async () => {
        const a = account();
        for (const t of ["t0", "t1", "t2", "t3"]) a.put(`${t}/left.jpg`);
        let rests = 0;
        let stop = false;
        const cut = a.job({ stopped: () => stop, rest: async () => void (stop = ++rests === 3) });
        assert.equal(await cut.count(), null);
        assert.equal(leftoverOf(a.id), null);
        const { run } = JSON.parse(readFileSync(join(a.dir, "media-leftovers.json"), "utf8"));
        assert.deepEqual([run.after, run.files], ["t1", 2]);
        // What the first part has seen is not looked at again.
        a.put("t0/later.jpg");
        assert.equal((await a.job().count()).files, 4);
    });

    it("in a folder outside the account's own, only files sealed for this account", async () => {
        const root = mkdtempSync(join(CONFIG_DIR, "shared-"));
        const other = account({ downloadDir: root });
        closeDb();
        const a = account({ downloadDir: root });
        const mine = a.put("t1/mine.jpg", { root, meta: { msgId: "x", att: 0 } });
        const theirs = a.put("t1/theirs.jpg", { root, meta: { msgId: "x", att: 0 }, owner: other.dir });
        const plain = a.put("holiday.jpg", { root });
        const job = a.job({ mediaRoot: root, days: () => 30 });
        assert.equal((await job.count()).files, 1);
        assert.equal((await job.clean()).files, 1);
        assert.deepEqual([mine, theirs, plain].map(existsSync), [false, true, true]);
        assert.ok(a.intact());
    });
});

describe("leftover files: the clean-up", () => {
    it("is off by default", async () => {
        const a = account();
        const file = a.put("t1/a.jpg");
        assert.equal(resolveRetention(a.id).leftoverDays, null);
        assert.deepEqual(await a.job().clean(), { files: 0, bytes: 0 });
        assert.ok(existsSync(file));
        assert.equal(leftoverOf(a.id), null, "and does not even look");
    });

    it("takes what is old enough and lowers the count; a dry run counts it", async () => {
        const a = account();
        const old = a.put("t1/old.jpg", { age: 31 });
        const recent = a.put("t1/recent.jpg", { age: 29 });
        const moved = [];
        const usageCache = { adjust: (part, by) => moved.push([part, by]) };
        const job = a.job({ days: () => 30, usageCache });
        assert.deepEqual(await job.clean({ dryRun: true }), { files: 1, bytes: 1000 });
        assert.ok(existsSync(old));
        assert.deepEqual(await job.clean(), { files: 1, bytes: 1000 });
        assert.deepEqual([existsSync(old), existsSync(recent), a.intact()], [false, true, true]);
        assert.equal(leftoverOf(a.id).files, 1);
        assert.equal(
            moved.reduce((sum, [, by]) => sum + by, 0),
            -1000,
        );
    });

    it("a file a message took up since the count stays", async () => {
        const a = account();
        const file = a.put("t1/a.jpg");
        const job = a.job({ days: () => 30 });
        assert.equal((await job.count()).files, 1);
        a.message("late", file);
        assert.equal((await job.clean()).files, 0);
        assert.ok(existsSync(file));
    });

    it("a file a message takes up while the walk runs stays", async () => {
        const a = account();
        const file = a.put("t0/a.jpg");
        let rests = 0;
        const rest = async () => void (++rests === 2 && a.message("late", file));
        assert.equal((await a.job({ days: () => 30, rest }).clean()).files, 0);
        assert.ok(rests > 2 && existsSync(file));
    });

    it("counts anew: a database lost since the last count, or since a walk began elsewhere, costs no file", async () => {
        const a = account();
        a.put("t1/a.jpg");
        assert.equal((await a.job().count()).files, 1);
        // Another process stopped half way, with a good ratio so far.
        const path = join(a.dir, "media-leftovers.json");
        const roots = [a.media];
        for (const kind of ["count", "clean-30"]) {
            const run = { kind, startedAt: Date.now(), roots, root: 0, after: "t0", files: 0, bytes: 0, seen: 500 };
            writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), run }));
            a.db.prepare("DELETE FROM messages").run();
            a.message("new", null);
            const r = await a.job({ days: () => 30 }).clean();
            assert.equal(r.files, 0);
            assert.match(r.reason, /more than half/);
            assert.ok(a.intact());
        }
    });

    it("runs at most once a day, and not to its end when it was stopped", async () => {
        const a = account({ used: 8 });
        const files = ["a", "b"].map((name) => a.put(`t1/${name}.jpg`));
        let stop = false;
        const stopping = a.job({ days: () => 30, stopped: () => stop, rest: async () => void (stop = true) });
        assert.equal((await stopping.clean()).files, 0);
        assert.ok(files.every((f) => existsSync(f)));
        let at = Date.now();
        const job = a.job({ days: () => 30, now: () => at });
        assert.equal((await job.clean()).files, 2);
        const later = a.put("t1/c.jpg");
        assert.equal((await job.clean()).files, 0);
        at += COUNT_EVERY_MS;
        assert.equal((await job.clean()).files, 1);
        assert.equal(existsSync(later), false);
    });

    it("nothing goes when the setting changed meanwhile", async () => {
        const a = account();
        const file = a.put("t1/a.jpg");
        let asked = 0;
        assert.equal((await a.job({ days: () => (++asked === 1 ? 30 : null) }).clean()).files, 0);
        assert.ok(asked > 1 && existsSync(file));
    });

    it("nothing goes while messages are missing", async () => {
        const empty = account({ used: 0 });
        const lone = empty.put("t1/a.jpg");
        assert.deepEqual(await empty.job({ days: () => 30 }).clean(), { files: 0, bytes: 0 });
        assert.ok(existsSync(lone));
        closeDb();
        const a = account({ used: 2 });
        const files = ["a", "b", "c"].map((name) => a.put(`t1/${name}.jpg`));
        const r = await a.job({ days: () => 30 }).clean();
        assert.equal(r.files, 0);
        assert.match(r.reason, /more than half/);
        assert.ok(files.every((f) => existsSync(f)));
    });
});

describe("leftover files: who runs it", () => {
    const rule = (id, leftovers) =>
        applyPolicy({
            target: { kind: "account", id },
            op: "put",
            policy: { retention: { leftovers } },
            actor: "test",
        });

    it("the daemon's purge (`db purge` over its channel), when the rule is on", async () => {
        const a = account();
        const file = a.put("t1/a.jpg");
        const jobs = startStorageJobs({ ownId: a.id, firstDelayMs: 1e8, emit: () => {}, log: () => {} });
        try {
            assert.equal((await jobs.runNow({})).leftovers.files, 0);
            assert.ok(existsSync(file));
            rule(a.id, "30d");
            assert.equal((await jobs.runNow({ dryRun: true })).leftovers.files, 1);
            assert.ok(existsSync(file));
            assert.equal((await jobs.runNow({})).leftovers.files, 1);
            assert.equal(existsSync(file), false);
            assert.ok(a.intact());
        } finally {
            jobs.stop();
        }
    });

    it("the daemon counts after its first check", async () => {
        const a = account();
        a.put("t1/a.jpg");
        const jobs = startStorageJobs({ ownId: a.id, firstDelayMs: 1, emit: () => {}, log: () => {} });
        try {
            for (let i = 0; i < 500 && !leftoverOf(a.id); i++) await new Promise((r) => setTimeout(r, 20));
            assert.equal(leftoverOf(a.id)?.files, 1);
        } finally {
            jobs.stop();
        }
    });

    it("`fleet purge` for a stopped account: counts, and deletes with the rule", async () => {
        const a = account();
        const file = a.put("t1/a.jpg");
        closeDb();
        const [first] = await fleetPurge({ accounts: [a.id] });
        assert.deepEqual([first.action, first.summary.leftoverFiles], ["purged", 0]);
        assert.equal(leftoverOf(a.id).files, 1);
        rule(a.id, "30d");
        const [second] = await fleetPurge({ accounts: [a.id] });
        assert.equal(second.summary.leftoverFiles, 1);
        assert.equal(existsSync(file), false);
        assert.ok(a.intact());
    });
});
