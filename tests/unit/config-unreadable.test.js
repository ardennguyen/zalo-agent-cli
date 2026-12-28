/**
 * Nothing is deleted while a file that protects data cannot be read: storage.json (days of grace, days of media kept, an
 * age rule, `groups.onLeave`) or a file of the runtime policy. The defaults would otherwise stand in for longer ones.
 *
 * Red if any path that deletes goes on with the defaults, or if a broken file of somebody else stops an account.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage, setMessageLocalPath } from "../../src/core/db.js";
import { fleetPurge } from "../../src/core/fleet-purge.js";
import { purgeKeptGoneGroups, resolveGroupOnLeave } from "../../src/core/group-exit.js";
import { rekeyAccount } from "../../src/core/keystore/index.js";
import { lockAll, readKeyring } from "../../src/core/keystore/keyring.js";
import "../../src/core/keystore/stores.js";
import { createMediaPurgeRunner, purgeMediaHere } from "../../src/core/media-purge.js";
import { applyPolicy, getPolicy, resetPolicyCache } from "../../src/core/policy-store.js";
import {
    QUOTA_STATE_FILE,
    describeStorage,
    resolveRetention,
    runStoragePass,
    runStoragePassSliced,
    startStorageJobs,
    storageLeftovers,
    storageRulesProblem,
} from "../../src/core/storage-quota.js";

const DAY = 86_400_000;
const STORAGE = join(CONFIG_DIR, "storage.json");
const KEPT = { quota: { graceDays: 365, keepMediaDays: 90 }, groups: { onLeave: "keep" } };
let n = 0;
const freshId = () => String(1000000000000000700n + BigInt(n++));
const quiet = { emit: () => {}, log: () => {} };

/** An account over its limit for 60 days, with three photos of 20 days ago; its db is open. */
function account() {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(join(dir, "media", "t1"), { recursive: true });
    initDb(getAccountDbPath(id));
    const files = [0, 1, 2].map((i) => {
        const file = join(dir, "media", "t1", `m${i}.jpg`);
        writeFileSync(file, Buffer.alloc(1000, 1));
        const timestamp = Date.now() - 20 * DAY - i;
        insertMessage({ msgId: `m${i}`, threadId: "t1", senderId: "1", text: "x", timestamp, type: "photo" });
        setMessageLocalPath(`m${i}`, file);
        return file;
    });
    applyPolicy({
        target: { kind: "account", id },
        op: "put",
        policy: { quota: { account: { limit: 1000 } }, retention: { leftovers: "30d" } },
        actor: "test",
    });
    const overSince = Date.now() - 60 * DAY;
    writeFileSync(join(dir, QUOTA_STATE_FILE), JSON.stringify({ account: { level: "over", overSince } }));
    return { id, files, left: () => files.filter((f) => existsSync(f)).length };
}
const setStorage = (text) => writeFileSync(STORAGE, typeof text === "string" ? text : JSON.stringify(text));
const unreadable = (e) => e.code === "CONFIG_UNREADABLE" && /nothing was deleted/.test(e.message);

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
beforeEach(() => resetPolicyCache());
afterEach(() => {
    closeDb();
    for (const f of [STORAGE, join(CONFIG_DIR, "tenants"), join(CONFIG_DIR, "users")])
        rmSync(f, { recursive: true, force: true });
    resetPolicyCache();
});

describe("a storage.json that cannot be read", () => {
    const BROKEN = `${JSON.stringify(KEPT).slice(0, -1)},}`;

    it("(the days in it protect the files, the defaults do not)", () => {
        const a = account();
        setStorage(KEPT);
        assert.equal(storageRulesProblem(a.id), null);
        runStoragePass({ ownId: a.id, ...quiet });
        assert.equal(a.left(), 3);
        rmSync(STORAGE);
        runStoragePass({ ownId: a.id, ...quiet });
        assert.ok(a.left() < 3, "without the file the defaults rule");
    });

    it("stops the pass, in one go and in slices, and a dry run", async () => {
        const a = account();
        setStorage(BROKEN);
        assert.throws(() => runStoragePass({ ownId: a.id, ...quiet }), unreadable);
        assert.throws(() => runStoragePass({ ownId: a.id, dryRun: true, ...quiet }), unreadable);
        await assert.rejects(runStoragePassSliced({ ownId: a.id, ...quiet }), unreadable);
        assert.equal(a.left(), 3);
    });

    it("stops a daemon's pass, whatever the daemon itself checks", async () => {
        const a = account();
        setStorage(BROKEN);
        const jobs = startStorageJobs({ ownId: a.id, firstDelayMs: 1e8, configProblem: () => null, ...quiet });
        try {
            await assert.rejects(jobs.runNow({}), { code: "CONFIG_UNREADABLE" });
            assert.equal(a.left(), 3);
            setStorage(KEPT);
            await jobs.runNow({});
            assert.equal(a.left(), 3);
        } finally {
            jobs.stop();
        }
    });

    it("stops `fleet purge` for that account", async () => {
        const a = account();
        closeDb();
        setStorage(BROKEN);
        const [r] = await fleetPurge({ accounts: [a.id] });
        assert.equal(r.action, "failed");
        assert.equal(a.left(), 3);
    });

    it("stops the media purge, of a daemon and of a stopped account", async () => {
        const a = account();
        setStorage(BROKEN);
        const bounds = { before: new Date().toISOString().slice(0, 10), maxBytes: 5000 };
        const runner = createMediaPurgeRunner({ ownId: a.id, configProblem: () => null });
        assert.throws(() => runner.serve({ action: "start", ...bounds }), unreadable);
        closeDb();
        await assert.rejects(purgeMediaHere({ ownId: a.id, ...bounds }), unreadable);
        assert.equal(a.left(), 3);
    });

    it("stops the clean-up of leftover files, which runs before the pass", async () => {
        const a = account();
        setStorage(BROKEN);
        await assert.rejects(storageLeftovers({ ownId: a.id, log: () => {} }).clean(), unreadable);
    });

    it("keeps a left group's history, unless the policy or the environment says purge", async () => {
        const a = account();
        setStorage(BROKEN);
        assert.equal(resolveGroupOnLeave(a.id).mode, "keep");
        assert.deepEqual(await purgeKeptGoneGroups(a.id), []);
        assert.equal(resolveGroupOnLeave(a.id, { env: { ZALO_GROUPS_ON_LEAVE: "purge" } }).mode, "purge");
        assert.equal(resolveGroupOnLeave(a.id, { env: { ZALO_GROUPS_ON_LEAVE: "kep" } }).mode, "keep");
        setStorage({});
        assert.equal(resolveGroupOnLeave(a.id).mode, "purge");
    });

    it("still answers what is used", () => {
        const a = account();
        setStorage(BROKEN);
        assert.equal(describeStorage(a.id).usage.media, 3000);
    });

    it("so does a value there that is no number of days, or a part that is no object", () => {
        const a = account();
        for (const bad of [
            { quota: { graceDays: "a year" } },
            { quota: { keepMediaDays: "90" } },
            { quota: [] },
            { accounts: { [a.id]: { quota: { graceDays: -1 } } } },
            { accounts: "x" },
        ]) {
            setStorage(bad);
            assert.throws(() => runStoragePass({ ownId: a.id, ...quiet }), unreadable, JSON.stringify(bad));
        }
        assert.equal(a.left(), 3);
        for (const good of [
            { quota: { graceDays: "365", keepMediaDays: 90 } },
            { accounts: { 5: { quota: 1 } } },
            {},
        ]) {
            setStorage(good);
            assert.equal(storageRulesProblem(a.id), null, JSON.stringify(good));
        }
    });

    it("dead webhook deliveries stay when their age is not understood", () => {
        assert.equal(resolveRetention("1", { policy: null }).outboxDeadDays, 30);
        assert.equal(resolveRetention("1", { policy: { retention: { outboxDead: "soon" } } }).outboxDeadDays, null);
    });
});

describe("a policy file that cannot be read", () => {
    const broken = (file) => {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "{ broken");
        resetPolicyCache(); // a fresh process: no good copy in memory
    };
    /** Limit and state from storage.json, so a pass without the policy would delete. */
    const ruled = () => {
        const a = account();
        applyPolicy({ target: { kind: "account", id: a.id }, op: "put", policy: {}, actor: "test" });
        setStorage({ quota: { account: { limit: 1000 } } });
        return a;
    };

    it("the account's own, or any tenant's, stops the pass and keeps a left group", () => {
        for (const fileOf of [
            (a) => join(getAccountDir(a.id), "policy.json"),
            () => join(CONFIG_DIR, "tenants", "acme.json"),
        ]) {
            const a = ruled();
            broken(fileOf(a));
            assert.throws(() => runStoragePass({ ownId: a.id, ...quiet }), unreadable);
            assert.equal(resolveGroupOnLeave(a.id).mode, "keep");
            assert.equal(a.left(), 3);
            closeDb();
        }
    });

    it("a user's stops the accounts nobody is known to own, and no other", () => {
        const a = ruled();
        const owned = freshId();
        applyPolicy({
            target: { kind: "user", id: "anna" },
            op: "put",
            policy: {},
            tenant: "acme",
            accounts: [owned],
            actor: "test",
        });
        broken(join(CONFIG_DIR, "users", "ben.json"));
        assert.throws(() => runStoragePass({ ownId: a.id, ...quiet }), unreadable);
        assert.equal(storageRulesProblem(owned), null);
        assert.equal(a.left(), 3);
    });

    it("new keys for the account (`account security rekey`) do not make its policy unreadable", () => {
        const a = account();
        closeDb();
        rekeyAccount(a.id);
        lockAll();
        resetPolicyCache();
        assert.equal(storageRulesProblem(a.id), null);
        assert.equal(getPolicy({ kind: "account", id: a.id }).policy.quota.account.limit, 1000);
    });

    it("a sealed file no key opens is left and named; one that cannot be read keeps the old keys", (t) => {
        const a = account();
        closeDb();
        const dir = getAccountDir(a.id);
        const damaged = readFileSync(join(dir, "policy.json"));
        damaged[damaged.length - 1] ^= 1;
        writeFileSync(join(dir, "damaged.json"), damaged);
        assert.deepEqual(rekeyAccount(a.id).skipped, ["damaged.json"]);
        assert.deepEqual(readFileSync(join(dir, "damaged.json")), damaged);
        if (process.platform === "win32" || process.getuid() === 0) return t.diagnostic("no unreadable file here");
        chmodSync(join(dir, "policy.json"), 0);
        assert.throws(() => rekeyAccount(a.id), { code: "EACCES" });
        assert.ok(readKeyring(dir).retired.length > 0, "the old keys stay");
        chmodSync(join(dir, "policy.json"), 0o600);
        rekeyAccount(a.id);
        assert.equal(readKeyring(dir).retired.length, 0);
        lockAll();
        resetPolicyCache();
        assert.equal(getPolicy({ kind: "account", id: a.id }).policy.quota.account.limit, 1000);
    });

    it("what could not be read for a moment is read again, without a restart", () => {
        const a = account();
        for (const folder of ["tenants", "users"]) {
            const path = join(CONFIG_DIR, folder);
            rmSync(path, { recursive: true, force: true });
            writeFileSync(path, "in the way"); // the folder cannot be listed
            resetPolicyCache();
            assert.throws(() => runStoragePass({ ownId: a.id, dryRun: true, ...quiet }), unreadable, folder);
            rmSync(path);
            assert.equal(storageRulesProblem(a.id), null, folder);
        }
        const file = join(getAccountDir(a.id), "policy.json");
        broken(file);
        assert.equal(resolveGroupOnLeave(a.id).source, "policy cannot be read");
        writeFileSync(file, JSON.stringify({ groups: { onLeave: "keep" } }));
        // The first question after it was mended is answered by the file, not by the defaults.
        assert.deepEqual(resolveGroupOnLeave(a.id), { mode: "keep", source: "policy:groups.onLeave" });
    });

    it("one that broke after it was read keeps counting as it was", () => {
        const a = account();
        setStorage(KEPT);
        assert.equal(storageRulesProblem(a.id), null);
        writeFileSync(join(getAccountDir(a.id), "policy.json"), "{ broken");
        assert.equal(storageRulesProblem(a.id), null);
    });
});
