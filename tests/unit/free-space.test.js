/**
 * What a storage limit may delete (src/core/storage-quota.js), and in which order (src/core/cloud-proof.js):
 * - stored media only: messages stay unless `quota.purgeMessages` is on, and an account still over its limit says why;
 * - nothing of the last `quota.keepMediaDays` (14) days, media or message;
 * - files that are also in the account's zCloud first, media of messages without a date last, the oldest first in each;
 * - a file counts as "in zCloud" only on the whole proof: plan, key, a current index, and this very message's item.
 * `db purge-media` keeps to its day and its bytes, in the same order.
 *
 * Red if a default deletes a message or a photo of yesterday, if a proof is taken for less, or if a proof makes a file go
 * that would have stayed.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { cloudKeyFile } from "../../src/core/cloud-key-store.js";
import { INDEX_MAX_AGE_MS, cloudProof, noteCloudIndexCurrent, noteCloudPlan } from "../../src/core/cloud-proof.js";
import {
    closeDb,
    getMessageById,
    getRetentionFloor,
    initDb,
    insertMessage,
    setMessageLocalPath,
    upsertCloudItem,
} from "../../src/core/db.js";
import { purgeOldestMedia } from "../../src/core/media-purge.js";
import {
    describeQuotaEvent,
    describeStorage,
    readQuotaState,
    resolveQuota,
    runStoragePass,
} from "../../src/core/storage-quota.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 8);
const SIZE = 50_000;
let n = 0;

/** An account with one photo per entry of `ages` (days before NOW; null: a message without a date). Its db stays open. */
function account(ages) {
    const id = String(1000000000000000700n + BigInt(n++));
    const dir = getAccountDir(id);
    const media = join(dir, "media", "t1");
    mkdirSync(media, { recursive: true });
    const db = initDb(getAccountDbPath(id));
    const a = { id, dir, file: (name) => join(media, `${name}.bin`) };
    a.add = (msgId, age, path = a.file(msgId)) => {
        const timestamp = NOW - (age ?? 100) * DAY;
        const raw_data = { cliMsgId: `c-${msgId}` };
        insertMessage({
            msgId,
            threadId: "t1",
            senderId: "9",
            text: `text ${msgId}`,
            timestamp,
            type: "photo",
            raw_data,
        });
        if (!existsSync(path)) writeFileSync(path, Buffer.alloc(SIZE, 1));
        const at = new Date(NOW - (age ?? 100) * DAY);
        utimesSync(path, at, at);
        setMessageLocalPath(msgId, path);
        if (age === null) db.prepare("UPDATE messages SET timestamp = 0 WHERE msgId = ?").run(msgId);
    };
    ages.forEach((age, i) => a.add(`m${i}`, age));
    /** The message's item in the cloud index, as the queue gives it. */
    a.inCloud = (msgId, over = {}, raw = {}) =>
        upsertCloudItem({
            noiseId: `n-${msgId}`,
            zKey: `c-${msgId}_t1_9`,
            threadId: "t1",
            msgId: "0",
            mediaSize: SIZE,
            checksum: "abc",
            encryptKey: "wrapped",
            timestamp: NOW,
            raw_data: { action: 1, ...raw },
            ...over,
        });
    a.zcloud = ({ plan = 0, at = NOW, key = true } = {}) => {
        noteCloudPlan(plan);
        if (at) noteCloudIndexCurrent(at);
        if (!key) return;
        mkdirSync(dirname(cloudKeyFile(id)), { recursive: true });
        writeFileSync(cloudKeyFile(id), "{}");
    };
    /** One pass over a limit that `files` files are too many for, the grace period over. */
    a.pass = (files, quota = {}, o = {}) => {
        const { total } = runStoragePass({ ownId: id, now: NOW, dryRun: true, policy: { quota: {} } }).usageBefore;
        const limit = Math.floor(total - files * SIZE + SIZE / 2);
        const events = [];
        const policy = { quota: { account: { limit }, graceDays: 0, ...quota }, retention: {} };
        const report = runStoragePass({ ownId: id, now: NOW, policy, emit: (e) => events.push(e), ...o });
        return { report, events, limit, policy };
    };
    a.gone = () => ages.map((_, i) => i).filter((i) => !existsSync(a.file(`m${i}`)));
    a.texts = () => ages.filter((_, i) => getMessageById(`m${i}`)?.text === `text m${i}`).length;
    return a;
}

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => closeDb());

describe("free space: media only", () => {
    it("no message goes by default; the account stays over and says why, once", () => {
        const a = account([40, 30, 20]);
        const { report, events, policy } = a.pass(5);
        assert.deepEqual([report.quota.media.files, report.quota.messages.rows], [3, 0]);
        assert.deepEqual(a.gone(), [0, 1, 2]);
        assert.equal(a.texts(), 3);
        assert.ok(!getRetentionFloor(), "a sync may still bring messages");
        const state = readQuotaState(a.dir).account;
        assert.deepEqual([state.level, state.overReason], ["over", "messages"]);
        const over = events.filter((e) => e.level === "over");
        assert.deepEqual([over.length, over[0].overReason], [1, "messages"]);
        assert.match(describeQuotaEvent(over[0]), /stays over its limit .*messages are kept/);
        const shown = describeStorage(a.id).quota;
        assert.deepEqual([shown.overReason, shown.purgeMessages, shown.keepMediaDays], ["messages", false, 14]);
        const again = [];
        runStoragePass({ ownId: a.id, now: NOW + DAY, policy, emit: (e) => again.push(e.level) });
        assert.deepEqual(again, [], "told once");
    });

    it("in the grace period the reason is `grace`, and the reason is told again when the purge falls short", () => {
        const a = account([40]);
        const first = a.pass(3, { graceDays: 1 });
        assert.deepEqual(
            first.events.map((e) => [e.level, e.overReason]),
            [["over", "grace"]],
        );
        const events = [];
        runStoragePass({ ownId: a.id, now: NOW + DAY, policy: first.policy, emit: (e) => events.push(e) });
        assert.deepEqual(events.map((e) => e.level).sort(), ["over", "purged"]);
        assert.ok(events.every((e) => e.overReason === "messages"));
    });

    it("quota.purgeMessages: the oldest messages follow, but none of the last 14 days", () => {
        const a = account([40, 30, 20, 13, 2]);
        const { report } = a.pass(5, { purgeMessages: true });
        assert.deepEqual(a.gone(), [0, 1, 2]);
        assert.equal(report.quota.messages.rows, 3);
        assert.ok(getMessageById("m3") && getMessageById("m4"));
        assert.ok(getRetentionFloor() < NOW - 14 * DAY);
        assert.equal(readQuotaState(a.dir).account.overReason, "recent-media");
    });

    it("a value that is not understood deletes no more than the default", () => {
        for (const [quota, want] of [
            [{ purgeMessages: "yes", keepMediaDays: "0" }, [false, 14]],
            [{ purgeMessages: 1, keepMediaDays: -1 }, [false, 14]],
            [{ purgeMessages: true, keepMediaDays: 0 }, [true, 0]],
        ]) {
            const q = resolveQuota("1000000000000000001", { policy: { quota } });
            assert.deepEqual([q.purgeMessages, q.keepMediaDays], want);
        }
    });
});

describe("free space: the last days stay", () => {
    it("14 days by default, to the millisecond; the reason is `recent-media`", () => {
        const a = account([20, 14 + 1 / DAY, 14, 1]);
        const { report } = a.pass(4);
        assert.deepEqual(a.gone(), [0, 1]);
        assert.equal(report.quota.messages.rows, 0);
        assert.equal(readQuotaState(a.dir).account.overReason, "recent-media");
    });

    it("quota.keepMediaDays: 0 protects nothing", () => {
        const a = account([20, 1]);
        a.pass(2, { keepMediaDays: 0 });
        assert.deepEqual(a.gone(), [0, 1]);
    });

    it("a file a message of the last days uses too stays", () => {
        const a = account([20, 19]);
        a.add("forwarded", 1, a.file("m0"));
        a.pass(2);
        assert.deepEqual(a.gone(), [1]);
        assert.equal(getMessageById("m0").localPath, a.file("m0"));
    });

    it("media without a date goes last, and only when the file itself is old", () => {
        const a = account([null, 20, null]);
        utimesSync(a.file("m2"), new Date(NOW - DAY), new Date(NOW - DAY));
        a.pass(1);
        assert.deepEqual(a.gone(), [1]);
        a.pass(2);
        assert.deepEqual(a.gone(), [0, 1]);
    });

    it("retention.media has its own days and leaves media without a date", () => {
        const a = account([20, 5, 1, null]);
        runStoragePass({ ownId: a.id, now: NOW, policy: { quota: {}, retention: { media: "3d" } } });
        assert.deepEqual(a.gone(), [0, 1]);
    });
});

describe("free space: what is also in zCloud goes first", () => {
    it("then the rest; the oldest first in each", () => {
        const a = account([60, 50, 40, 30]);
        a.zcloud();
        a.inCloud("m2");
        a.inCloud("m3");
        const { report } = a.pass(3);
        assert.deepEqual(a.gone(), [0, 2, 3]);
        assert.deepEqual([report.quota.media.files, report.quota.media.inCloud], [3, 2]);
    });

    it("a dry run counts the same", () => {
        const a = account([60, 50, 40]);
        a.zcloud();
        a.inCloud("m2");
        const { report } = a.pass(2, {}, { dryRun: true });
        assert.deepEqual([report.quota.media.files, report.quota.media.inCloud], [2, 1]);
        assert.deepEqual(a.gone(), []);
    });

    it("being in zCloud does not shorten the days that stay", () => {
        const a = account([20, 2]);
        a.zcloud();
        a.inCloud("m1");
        a.pass(2);
        assert.deepEqual(a.gone(), [0]);
    });

    it("without a plan, a key or a current index nothing is proven, and the oldest goes", () => {
        for (const missing of [
            { plan: -1 },
            { plan: 100 },
            { key: false },
            { at: null },
            { at: NOW - INDEX_MAX_AGE_MS - 1 },
        ]) {
            const a = account([60, 50]);
            a.zcloud(missing);
            a.inCloud("m1");
            assert.equal(cloudProof(a.id, { now: NOW }), null, JSON.stringify(missing));
            a.pass(1);
            assert.deepEqual(a.gone(), [0], JSON.stringify(missing));
            closeDb();
        }
    });

    it("an item proves its own message only, and only when it is whole", () => {
        const a = account([60, 50, 40, 30, 20, 19]);
        a.zcloud();
        a.inCloud("m0");
        a.inCloud("m1", { zKey: "c-m1_t1_8" }); // another sender
        a.inCloud("m2", { mediaSize: 0 });
        a.inCloud("m3", { checksum: null });
        a.inCloud("m4", { encryptKey: null });
        a.inCloud("m5", {}, { encryptInfo: { sessionError: true } });
        const proof = cloudProof(a.id, { now: NOW });
        assert.deepEqual(
            [0, 1, 2, 3, 4, 5].map((i) => proof(`m${i}`)),
            [true, false, false, false, false, false],
        );
        assert.equal(proof("unknown"), false);
    });

    it("a file two messages use is in zCloud when both are", () => {
        const a = account([60, 50]);
        a.add("copy", 45, a.file("m1"));
        a.zcloud();
        a.inCloud("m1");
        a.pass(1);
        assert.deepEqual(a.gone(), [0]);
        a.inCloud("copy");
        const b = a.pass(1);
        assert.equal(b.report.quota.media.inCloud, 1);
        assert.deepEqual(a.gone(), [0, 1]);
    });
});

describe("free space: db purge-media in the same order", () => {
    const purge = (a, o) => purgeOldestMedia({ ownId: a.id, before: "2026-10-20", now: NOW, ...o });

    it("zCloud first within the day and the bytes; never a file from the day on", async () => {
        const a = account([60, 50, 40, 30, 2]);
        a.zcloud();
        a.inCloud("m2");
        a.inCloud("m4");
        const one = await purge(a, { maxBytes: 1 });
        assert.deepEqual([one.files, one.reachedMax], [1, true]);
        assert.deepEqual(a.gone(), [2]);
        const two = await purge(a, { maxBytes: 2 * SIZE });
        assert.equal(two.files, 2);
        assert.deepEqual(a.gone(), [0, 1, 2]);
        await purge(a, { maxBytes: 100 * SIZE });
        assert.deepEqual(a.gone(), [0, 1, 2, 3]);
        assert.equal(a.texts(), 5);
    });

    it("each file is counted once over the two walks, in a dry run too", async () => {
        const a = account([60, 50, 40]);
        a.add("copy", 2, a.file("m0")); // used after the day: it stays
        a.zcloud();
        a.inCloud("m1");
        for (const dryRun of [true, false]) {
            const r = await purge(a, { maxBytes: 100 * SIZE, dryRun });
            assert.deepEqual([r.files, r.bytes, r.kept, r.failed], [2, 2 * SIZE, 1, 0]);
        }
        assert.deepEqual(a.gone(), [1, 2]);
    });
});
