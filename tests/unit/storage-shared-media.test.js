/**
 * Which media counts toward a limit (src/core/media-usage.js, src/core/storage-quota.js): accounts that share a media
 * folder, a member whose config cannot be read, and an account with files in two folders. Real passes over real
 * databases and files.
 *
 * Red if a shared folder is counted twice in one sum or for an account whose files it does not hold, if a broken
 * config of one member lets another member's media or messages be deleted, if a sum really over its limit does not
 * purge, or if the daemon, `db usage` and the controller say different figures.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { closeDb, dbUsedBytes, getMessageById, initDb, insertMessage, setMessageLocalPath } from "../../src/core/db.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { mediaFileAccount, writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import { fleetPurge } from "../../src/core/fleet-purge.js";
import {
    createUsageCache,
    describeStorage,
    hostUsageAsync,
    measurePeersAsync,
    measureUsage,
    measureUsageAsync,
    memberUsage,
    memberUsageAsync,
    readQuotaState,
    runStoragePass,
    setTenantLookup,
    setUserLookup,
    startStorageJobs,
} from "../../src/core/storage-quota.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 8);
const FILE = 100_000;
const QUOTA = { graceDays: 1, warnAt: 1 };
const POLICY = { quota: QUOTA, retention: {} };
const globalConfig = join(CONFIG_DIR, "mcp-config.json");
let n = 0;
const freshId = () => String(1000000000000000700n + BigInt(n++));
const freshDir = () => join(CONFIG_DIR, `folder-${n++}`);

/** An account whose config saves media in `downloadDir`, with `files` messages that each have a file in `dir`. */
function account({ downloadDir = null, dir = downloadDir, files = 5, sealed = true } = {}) {
    const id = freshId();
    const home = getAccountDir(id);
    mkdirSync(home, { recursive: true });
    const a = { id, home, config: join(home, "mcp-config.json"), paths: [] };
    if (downloadDir) writeFileSync(a.config, JSON.stringify({ media: { downloadDir } }));
    initDb(getAccountDbPath(id));
    a.add = (i, folder) => {
        const file = join(folder, "t1", `${id}-${i}.bin`);
        mkdirSync(dirname(file), { recursive: true });
        const msg = { msgId: `m${i}`, threadId: "t1", senderId: "1", text: `text ${i}`, type: "photo" };
        insertMessage({ ...msg, timestamp: NOW - (100 - i) * DAY });
        if (sealed) writeSealedMedia(file, scopeOfDir(home), { msgId: `m${i}` }, Buffer.alloc(FILE, i));
        else writeFileSync(file, Buffer.alloc(FILE, i));
        setMessageLocalPath(`m${i}`, file);
        a.paths.push(file);
    };
    for (let i = 0; i < files; i++) a.add(i, dir ?? join(home, "media"));
    a.db = dbUsedBytes();
    closeDb();
    a.media = a.paths.reduce((sum, f) => sum + statSync(f).size, 0);
    a.left = () => a.paths.filter((f) => existsSync(f)).length;
    a.messages = () => {
        initDb(getAccountDbPath(id));
        const kept = a.paths.filter((_, i) => getMessageById(`m${i}`)?.text === `text ${i}`).length;
        closeDb();
        return kept;
    };
    return a;
}

/** One pass of an account at `at`, as its daemon (or `db purge`) runs it. */
function pass(a, { at = NOW, ...o } = {}) {
    initDb(getAccountDbPath(a.id));
    try {
        return runStoragePass({ ownId: a.id, now: at, policy: POLICY, ...o });
    } finally {
        closeDb();
    }
}

/** Two passes, the second one after the grace period: what is over its limit is purged by then. */
function passes(a, o = {}) {
    return [pass(a, o), pass(a, { ...o, at: NOW + 3 * DAY })];
}

const share = (limit, ...accounts) =>
    setUserLookup((id) => {
        const ids = accounts.map((a) => a.id);
        return ids.includes(id) ? { id: "owner", limit: String(limit), accounts: ids } : null;
    });
const whole = (a) => assert.deepEqual([a.left(), a.messages()], [a.paths.length, a.paths.length]);

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => {
    closeDb();
    setUserLookup(null);
    setTenantLookup(null);
    rmSync(globalConfig, { force: true });
});

describe("accounts that share a media folder", () => {
    for (const [name, sealed, inner] of [
        ["one folder", true, false],
        ["one folder inside the other", true, true],
        ["one folder with files that name no account", false, false],
    ]) {
        it(`${name}: counted once for a user's sum, so nothing of either is deleted`, () => {
            const root = freshDir();
            const a = account({ downloadDir: root, sealed });
            const b = account({ downloadDir: inner ? join(root, "inner") : root, sealed });
            const sum = a.db + b.db + a.media + b.media;
            share(sum + 50_000, a, b);
            for (const [x, y] of [
                [a, b],
                [b, a],
            ]) {
                for (const r of passes(x)) assert.deepEqual(r.events, [], name);
                // Its daemon runs, and says its own figure.
                writeFileSync(join(x.home, "daemon.lock"), String(process.pid));
                for (const r of passes(y)) assert.deepEqual(r.events, [], name);
                rmSync(join(x.home, "daemon.lock"));
            }
            whole(a);
            whole(b);
        });
    }

    it("a sum that really is over its limit purges each one's share, oldest first", () => {
        const root = freshDir();
        const a = account({ downloadDir: root });
        const b = account({ downloadDir: root });
        const sum = a.db + b.db + a.media + b.media;
        share(sum - 150_000, a, b);
        const [first, second] = passes(a);
        assert.deepEqual(
            first.events.map((e) => [e.level, e.usedBytes]),
            [["over", sum]],
        );
        assert.equal(second.quota.media.files, 1, "half of the excess, in whole files");
        assert.equal(existsSync(a.paths[0]), false);
        assert.deepEqual([a.left(), a.messages()], [4, 5]);
        whole(b);
    });

    it("another account's files never put this one over its own limit; its own files do", () => {
        const root = freshDir();
        const a = account({ downloadDir: root, files: 2 });
        const b = account({ downloadDir: root, files: 8 });
        const limited = (limit) => ({ policy: { ...POLICY, quota: { ...QUOTA, account: { limit } } } });
        for (const r of passes(a, limited(String(a.db + a.media + 50_000)))) assert.deepEqual(r.events, []);
        whole(a);
        passes(a, limited(String(a.db + a.media - 50_000)));
        assert.deepEqual([a.left(), a.messages()], [1, 2]);
        whole(b);
    });

    it("a purge of files the figure did not count does not go on to the messages", () => {
        const root = freshDir();
        const a = account({ downloadDir: root, sealed: false });
        account({ downloadDir: root, files: 0 });
        const limit = String(a.db - 1);
        const [, second] = passes(a, { policy: { ...POLICY, quota: { ...QUOTA, account: { limit } } } });
        assert.equal(second.quota.media.files, 1);
        assert.deepEqual([a.left(), a.messages()], [4, 5]);
    });

    it("the controller, a member's figure and the async walk say the same", async () => {
        const root = freshDir();
        const a = account({ downloadDir: root, files: 2 });
        const b = account({ downloadDir: join(root, "inner"), files: 3 });
        share(1e9, a, b);
        const host = await hostUsageAsync([a.id, b.id]);
        assert.deepEqual(
            host.accounts.map((x) => x.media),
            [a.media, b.media],
        );
        assert.equal(host.users[0].totalBytes, host.totalBytes);
        for (const x of [a, b]) {
            assert.equal(measureUsage(x.id).media, x.media);
            assert.equal((await measureUsageAsync(x.id)).media, x.media);
            assert.equal(memberUsage(x.id).media, x.media);
            assert.equal((await memberUsageAsync(x.id)).media, x.media);
            assert.equal(await mediaFileAccount(x.paths[0]), x.id);
        }
    });

    it("a figure saved by 4.8, of the whole folder, is measured again", async () => {
        const root = freshDir();
        const a = account({ downloadDir: root, files: 2 });
        const b = account({ downloadDir: root, files: 3 });
        const old = { db: b.db, media: a.media + b.media, outbox: 0, uploads: 0, measuredAt: NOW };
        const save = (usage) => writeFileSync(join(b.home, "quota-state.json"), JSON.stringify({ usage }));
        save({ ...old, total: old.db + old.media });
        writeFileSync(join(b.home, "daemon.lock"), String(process.pid));
        for (const u of [memberUsage(b.id), await memberUsageAsync(b.id)])
            assert.deepEqual([u.method, u.media, u.total], ["daemon", b.media, b.db + b.media]);
        assert.equal((await hostUsageAsync([b.id])).accounts[0].media, b.media);
        assert.equal(createUsageCache({ ownId: b.id }).measured(), false);
        // By today's rule: taken as it is.
        save({ ...old, media: 1, total: old.db + 1, mediaRule: 2 });
        assert.equal(memberUsage(b.id).media, 1);
    });

    it("so is one of an account whose own folder another one saves into; alone in it, the figure is taken", async () => {
        const a = account({ files: 2 });
        const save = (x, media) => {
            const usage = { db: x.db, media, outbox: 0, uploads: 0, total: x.db + media, measuredAt: NOW };
            writeFileSync(join(x.home, "quota-state.json"), JSON.stringify({ usage }));
            writeFileSync(join(x.home, "daemon.lock"), String(process.pid));
        };
        save(a, 7);
        assert.equal(memberUsage(a.id).media, 7);
        assert.equal(createUsageCache({ ownId: a.id }).measured(), true);
        const b = account({ downloadDir: join(a.home, "media"), files: 3 });
        save(a, a.media + b.media);
        for (const u of [memberUsage(a.id), await memberUsageAsync(a.id), (await hostUsageAsync([a.id])).accounts[0]])
            assert.equal(u.media, a.media);
        assert.equal(createUsageCache({ ownId: a.id }).measured(), false);
    });

    it("a file cut short after its account's name counts for nobody, whichever way it is read", async () => {
        const root = freshDir();
        const a = account({ downloadDir: root, files: 1 });
        account({ downloadDir: root, files: 1 });
        const whole = readFileSync(a.paths[0]);
        const cut = join(root, "t1", "cut.bin");
        // Magic, version, length, then the header without its key slots.
        writeFileSync(cut, whole.subarray(0, 13 + whole.readUInt32BE(9)));
        assert.equal(await mediaFileAccount(cut), null);
        assert.equal(await mediaFileAccount(a.paths[0]), a.id);
        assert.equal(measureUsage(a.id).media, a.media);
        assert.equal((await measureUsageAsync(a.id)).media, a.media);
    });
});

describe("a member whose config cannot be read", () => {
    /** `a` saves into the folder of the common config; `b` has its own setting, in a file that breaks. */
    const pair = () => {
        const common = freshDir();
        const a = account({ dir: common });
        const b = account({ downloadDir: freshDir() });
        writeFileSync(globalConfig, JSON.stringify({ media: { downloadDir: common } }));
        writeFileSync(b.config, "{ broken");
        return { a, b, sum: a.db + b.db + a.media + b.media };
    };

    it("the shared sums stand still: no clock, no event, nothing deleted, one line that names it", async () => {
        const { a, b, sum } = pair();
        const limit = Math.floor(sum / 2);
        share(limit, a, b);
        setTenantLookup(() => [
            { id: "team", accounts: [a.id, b.id], policy: { quota: { tenant: { limit: String(limit) } } } },
        ]);
        const lines = [];
        const log = (l) => lines.push(l);
        for (const r of passes(a, { log })) assert.deepEqual(r.events, []);
        assert.equal(lines.filter((l) => l.includes(b.id)).length, 2, "one a pass, for both sums");
        assert.match(lines[0], /not valid JSON.*deletes nothing/);
        assert.deepEqual(readQuotaState(a.home).users.owner, {});
        whole(a);
        // As the daemon does it: the members measured first, without holding its loop.
        const peers = await measurePeersAsync(a.id);
        assert.deepEqual([peers.get(b.id).method, peers.get(b.id).total], ["unknown", null]);
        for (const r of passes(a, { peers })) assert.deepEqual(r.events, []);
        whole(a);
        whole(b);
    });

    it("nor is its last saved figure taken while its daemon runs", async () => {
        const { a, b, sum } = pair();
        share(sum - 150_000, a, b);
        const usage = { db: b.db, media: b.media, outbox: 0, uploads: 0, total: b.db + b.media, mediaRule: 2 };
        writeFileSync(join(b.home, "quota-state.json"), JSON.stringify({ usage }));
        writeFileSync(join(b.home, "daemon.lock"), String(process.pid));
        for (const u of [memberUsage(b.id), await memberUsageAsync(b.id)]) assert.equal(u.total, null);
        for (const r of passes(a)) assert.deepEqual(r.events, []);
        whole(a);
    });

    it("a running daemon's own pass deletes nothing while its config cannot be read", async () => {
        const { b } = pair();
        const policy = { quota: {}, retention: { media: "1d" } };
        initDb(getAccountDbPath(b.id));
        const good = dirname(dirname(b.paths[0]));
        const jobs = startStorageJobs({ ownId: b.id, mediaRoot: good, policy, now: NOW, firstDelayMs: 1e8 });
        try {
            await assert.rejects(jobs.runNow(), { code: "CONFIG_UNREADABLE" });
            assert.equal(b.left(), 5);
            writeFileSync(b.config, JSON.stringify({ media: { downloadDir: good } }));
            await jobs.runNow();
            assert.equal(b.left(), 0);
        } finally {
            jobs.stop();
        }
    });

    it("a clock that ran before goes on once the file is mended, and only then deletes", () => {
        const { a, b, sum } = pair();
        const good = JSON.stringify({ media: { downloadDir: dirname(dirname(b.paths[0])) } });
        share(sum - 150_000, a, b);
        writeFileSync(b.config, good);
        assert.equal(pass(a).events[0].level, "over");
        const clock = readQuotaState(a.home).users.owner;
        writeFileSync(b.config, "{ broken");
        pass(a, { at: NOW + 3 * DAY });
        assert.deepEqual(readQuotaState(a.home).users.owner, clock);
        whole(a);
        writeFileSync(b.config, good);
        pass(a, { at: NOW + 3 * DAY });
        assert.deepEqual([a.left(), a.messages()], [4, 5]);
        whole(b);
    });

    it("the account's own limit goes on beside it", () => {
        const { a, b } = pair();
        share(1000, a, b);
        const quota = { ...QUOTA, account: { limit: String(a.db + a.media - 50_000) } };
        const [, second] = passes(a, { policy: { ...POLICY, quota } });
        assert.ok(second.events.every((e) => e.scope === "account"));
        assert.deepEqual([a.left(), a.messages()], [4, 5]);
    });

    it("its own pass is refused, also with an old figure in memory; a fleet pass and the report go on", async () => {
        const { a, b } = pair();
        const usageCache = { snapshot: () => ({ db: 1e9, media: 0, outbox: 0, uploads: 0, total: 1e9 }) };
        const policy = { quota: { graceDays: 1, account: { limit: "1000" } }, retention: { media: "1d" } };
        assert.throws(() => pass(b, { usageCache, policy }), /not valid JSON/);
        assert.throws(() => measureUsage(b.id), /not valid JSON/);
        await assert.rejects(measureUsageAsync(b.id), /not valid JSON/);
        const swept = await fleetPurge({ accounts: [b.id, a.id] });
        assert.deepEqual(
            swept.map((r) => r.action),
            ["failed", "purged"],
        );
        const host = await hostUsageAsync([a.id, b.id]);
        const [ofA, ofB] = [a, b].map((x) => host.accounts.find((r) => r.accountId === x.id));
        assert.deepEqual([ofA.media, ofA.error], [a.media, undefined]);
        assert.equal(ofB.media, 0, "never the common folder's figure");
        assert.match(ofB.error, /not valid JSON/);
        whole(a);
        whole(b);
    });
});

describe("an account with files in its own folder and in media.downloadDir", () => {
    it("every reader counts both, once each", async () => {
        const other = freshDir();
        const a = account({ downloadDir: other, files: 2 });
        initDb(getAccountDbPath(a.id));
        // `listen` and the CLI save here, whatever media.downloadDir says.
        a.add(7, join(a.home, "media"));
        closeDb();
        const media = a.paths.reduce((sum, f) => sum + statSync(f).size, 0);
        assert.equal(measureUsage(a.id).media, media);
        // `mcp start` names its folder, `listen` does not.
        for (const mediaRoot of [other, undefined]) {
            const cache = createUsageCache({ ownId: a.id, mediaRoot, persist: false });
            await cache.refresh();
            assert.equal(cache.snapshot().media, media);
            assert.equal(describeStorage(a.id, { mediaRoot, dbBytes: a.db }).usage.media, media);
        }
        assert.equal((await hostUsageAsync([a.id])).accounts[0].media, media);
        // The same folder again, and folders around it: still once, and never the database or the uploads as media.
        mkdirSync(join(a.home, "uploads"));
        writeFileSync(join(a.home, "uploads", "u.bin"), "upload");
        const own = statSync(a.paths[2]).size;
        for (const downloadDir of [join(a.home, "media"), join(a.home, "media", "t1"), a.home, dirname(a.home)]) {
            writeFileSync(a.config, JSON.stringify({ media: { downloadDir } }));
            assert.equal(measureUsage(a.id).media, own, downloadDir);
            assert.equal((await measureUsageAsync(a.id)).media, own, downloadDir);
        }
    });
});

describe("what a pass may delete of an account's own", () => {
    const point = (a, msgId, file, timestamp) => {
        initDb(getAccountDbPath(a.id));
        insertMessage({ msgId, threadId: "t2", senderId: "1", text: "forwarded", timestamp, type: "photo" });
        setMessageLocalPath(msgId, file);
        closeDb();
    };
    const pathOf = (a, msgId) => {
        initDb(getAccountDbPath(a.id));
        const { localPath } = getMessageById(msgId);
        closeDb();
        return localPath;
    };
    const rule = (retention) => ({ policy: { quota: {}, retention } });

    it("the age rule for media keeps a file a newer message uses, and the older one's pointer to it", () => {
        const a = account();
        point(a, "newer", a.paths[0], NOW - 1);
        const o = rule({ media: "50d" });
        assert.equal(pass(a, { ...o, dryRun: true }).retention.media.files, 4);
        const r = pass(a, o);
        assert.deepEqual([r.retention.media.files, a.left()], [4, 1]);
        assert.deepEqual([pathOf(a, "m0"), pathOf(a, "newer"), pathOf(a, "m1")], [a.paths[0], a.paths[0], null]);
    });

    it("the age rule for messages keeps it too, and so does the quota's purge", () => {
        const a = account();
        point(a, "newer", a.paths[0], NOW - 1);
        pass(a, rule({ messages: "50d" }));
        assert.deepEqual([a.left(), pathOf(a, "newer")], [1, a.paths[0]]);
        const b = account();
        point(b, "newer", b.paths[0], NOW - 1);
        const quota = { ...QUOTA, account: { limit: String(b.db + b.media - 50_000) } };
        passes(b, { policy: { quota, retention: {} } });
        assert.deepEqual([existsSync(b.paths[0]), existsSync(b.paths[1]), b.left()], [true, false, 4]);
    });

    it("another account's file stays, whoever points at it", () => {
        const root = freshDir();
        const a = account({ downloadDir: root, files: 1 });
        const b = account({ downloadDir: root, files: 1 });
        point(a, "odd", b.paths[0], NOW - 90 * DAY);
        pass(a, rule({ media: "1d" }));
        assert.deepEqual([a.left(), b.left()], [0, 1]);
        pass(a, rule({ messages: "1d" }));
        assert.equal(b.left(), 1);
    });
});
