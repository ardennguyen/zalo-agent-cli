/**
 * A daemon's storage usage never walks its folders on the event loop (src/core/storage-quota.js createUsageCache), and
 * the media downloader hands the loop back on a long run of skipped links (src/core/sync-v2/media.js).
 *
 * On an account folder on a shared network volume, `GET /zalo/admin/usage` walked thousands of media files with
 * readdirSync/statSync and held an idle daemon's loop for 6-8 s at every call; a `media` stage that skipped two thousand
 * known-dead links in a row asked the disk for room before each one and held it for minutes. Each case here runs that
 * path on a synthetic large tree or queue under a probe that measures the loop's lag on the monotonic clock: run as one
 * synchronous stretch again, the probe never ticks while it runs, and the one gap it sees is the whole run (each walk
 * test checks that on the synchronous walk of the same tree). The walks run on a tree large enough that a loaded host's
 * odd held stretch (100-700 ms) is a small part of the run.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { CONFIG_DIR, getAccountDbPath, getAccountDir, resolveMediaRoot } from "../../src/core/credentials.js";
import { initDb, insertMessage, runInTransaction, setMessageLocalPath, upsertThread } from "../../src/core/db.js";
import {
    QUOTA_STATE_FILE,
    createUsageCache,
    describeStorage,
    describeStorageAsync,
    folderSize,
    folderSizeAsync,
    noteUsageBytes,
    runStoragePass,
    startUsageCache,
} from "../../src/core/storage-quota.js";
import { downloadSyncedMedia } from "../../src/core/sync-v2/media.js";
import { LOAD_CEILING_MS } from "../helpers/loop-watch.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const DAY = 86_400_000;

let n = 0;
const freshId = () => String(2000000000000000100n + BigInt(n++));

/** The loop's longest stall while `work` runs (a 1 ms timer on the monotonic clock). */
async function underProbe(work) {
    const start = performance.now();
    let last = start;
    let maxGapMs = 0;
    let ticks = 0;
    const id = setInterval(() => {
        const t = performance.now();
        maxGapMs = Math.max(maxGapMs, t - last);
        last = t;
        ticks++;
    }, 1);
    let result;
    try {
        result = await work();
    } finally {
        clearInterval(id);
    }
    const end = performance.now();
    maxGapMs = Math.max(maxGapMs, end - last);
    return { maxGapMs, ticks, totalMs: end - start, result };
}

/** `probe` handed the loop back while it ran, no stretch of it long; `sync`, the same walk synchronously, did not. */
function assertYielded(probe, sync, what) {
    const ms = (v) => `${v.toFixed(0)} ms`;
    console.error(
        `[loop] ${what}: synchronously ${ms(sync.totalMs)} in ${sync.ticks + 1} stretch(es); async ${ms(probe.totalMs)}, ` +
            `${probe.ticks} ticks, the longest stretch ${ms(probe.maxGapMs)}`,
    );
    assert.ok(sync.ticks <= 1, `${what}: the probe sees a synchronous walk as one stretch (${sync.ticks} ticks)`);
    assert.ok(probe.ticks >= 2, `${what}: the loop was handed back while it ran (${probe.ticks} ticks)`);
    assert.ok(
        probe.maxGapMs < probe.totalMs / 3,
        `${what}: no single stretch held the loop for a third of the run (${ms(probe.maxGapMs)} of ${ms(probe.totalMs)})`,
    );
    assert.ok(probe.maxGapMs < LOAD_CEILING_MS, `${what}: the loop was held for ${ms(probe.maxGapMs)} at most`);
}

/** The tree the walks are timed on: large enough that a loaded host's odd held stretch is a small part of the walk. */
const LARGE_TREE = { folders: 200, files: 100 };

/** An account folder with `folders` media folders of `files` files each (sizes 1..97 bytes), and its database. */
function accountWithMedia({ folders = 80, files = 50 } = {}) {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(dir, { recursive: true });
    const media = resolveMediaRoot(dir);
    for (let f = 0; f < folders; f++) {
        const sub = join(media, `thread-${f}`);
        mkdirSync(sub, { recursive: true });
        for (let i = 0; i < files; i++)
            writeFileSync(join(sub, `file-${i}.bin`), Buffer.alloc(1 + ((f * files + i) % 97)));
    }
    mkdirSync(join(media, "thread-0", "nested", "deeper"), { recursive: true });
    writeFileSync(join(media, "thread-0", "nested", "deeper", "late.bin"), Buffer.alloc(1234));
    return { id, dir, media };
}

const caches = [];
afterEach(() => {
    while (caches.length) caches.pop().stop?.();
});

describe("the async folder walk", () => {
    it("counts what the synchronous walk counts, and hands the loop back while it walks", async () => {
        const a = accountWithMedia(LARGE_TREE);
        const sync = await underProbe(() => folderSize(a.media));
        assert.ok(sync.result > 4000, "the tree has thousands of files");
        const probe = await underProbe(() => folderSizeAsync(a.media));
        assert.equal(probe.result, sync.result);
        assertYielded(probe, sync, "folder walk");
        assert.equal(await folderSizeAsync(join(a.dir, "no-such-folder")), 0, "a missing folder counts 0");
    });
});

describe("a daemon's usage cache", () => {
    it("walks a stale figure again on its own, not only when it is read (2026-12-21: 84 MB shown for 138 MB)", async () => {
        const a = accountWithMedia(LARGE_TREE);
        let t = 1_000_000;
        const cache = startUsageCache({ ownId: a.id, dbBytes: () => 0, now: () => t, ttlMs: 50, checkEveryMs: 20 });
        caches.push(cache);
        await cache.settled?.();
        while (cache.measuring()) await new Promise((r) => setTimeout(r, 5));
        const first = cache.walks();
        t += 1000; // the figure is now older than the TTL, and nobody reads it
        const until = Date.now() + 2000;
        while (cache.walks() === first && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
        assert.ok(cache.walks() > first, "the timer started a walk");
    });

    it("answers the usage route without blocking: the first figure is walked async, then served from memory", async () => {
        const a = accountWithMedia(LARGE_TREE);
        // The old way, measured on the same tree: the usage route walked the folders synchronously.
        const sync = await underProbe(() => describeStorage(a.id, { dbBytes: 4096 }));
        const cache = startUsageCache({ ownId: a.id, dbBytes: () => 4096 });
        caches.push(cache);
        const first = await underProbe(() => describeStorageAsync(a.id));
        assertYielded(first, sync, "first usage");
        const u = first.result.usage;
        assert.equal(u.media, folderSize(a.media), "the media folder, measured exactly");
        assert.equal(u.db, 4096, "the database's bytes are live");
        assert.equal(u.total, u.db + u.media + u.outbox + u.uploads);
        assert.equal(u.stale, false);
        assert.ok(Number.isFinite(u.measuredAt));
        assert.equal(cache.walks(), 1);
        // Saved for the readers outside the daemon (the fleet controller, a tenant's other members).
        const saved = JSON.parse(readFileSync(join(a.dir, QUOTA_STATE_FILE), "utf8")).usage;
        assert.equal(saved.media, u.media);
        assert.equal(saved.stale, undefined, "the flag is not saved");
        // From memory now: a new file is not seen until the next walk, and no walk starts while the figure is fresh.
        writeFileSync(join(a.media, "thread-1", "new.bin"), Buffer.alloc(5000));
        const again = await underProbe(() => describeStorageAsync(a.id));
        assert.equal(again.result.usage.media, u.media);
        assert.equal(cache.walks(), 1);
    });

    it("two readers in quick succession start one walk", async () => {
        const id = freshId();
        mkdirSync(getAccountDir(id), { recursive: true });
        let release;
        let calls = 0;
        const cache = createUsageCache({
            ownId: id,
            persist: false,
            measure: () => {
                calls++;
                return new Promise((r) => {
                    release = () => r({ db: 1, media: 100, outbox: 0, uploads: 0 });
                });
            },
        });
        assert.equal(cache.snapshot(), null, "nothing measured yet");
        assert.equal(cache.snapshot(), null);
        const joined = cache.refresh();
        assert.equal(calls, 1, "one walk for three readers");
        assert.equal(cache.walks(), 1);
        release();
        await joined;
        assert.equal(cache.snapshot().media, 100);
        assert.equal(calls, 1);
    });

    it("downloads and purges move the cached figure; the next walk sets it exactly", async () => {
        const a = accountWithMedia({ folders: 3, files: 10 });
        const cache = startUsageCache({ ownId: a.id, dbBytes: () => 0 });
        caches.push(cache);
        await cache.settled();
        const base = cache.snapshot().media;
        noteUsageBytes(10_000, { ownId: a.id }); // what the downloader notes per saved file
        assert.equal(cache.snapshot().media, base + 10_000);
        noteUsageBytes(-4_000); // what a prune notes (the daemon's one cache)
        assert.equal(cache.snapshot().media, base + 6_000);
        noteUsageBytes(-1e12);
        assert.equal(cache.snapshot().media, 0, "never below zero");
        await cache.refresh();
        assert.equal(cache.snapshot().media, folderSize(a.media), "the walk corrects the drift");
    });

    it("the storage pass reads the cache and its purge moves it, walking no folder", async () => {
        const id = freshId();
        const dir = getAccountDir(id);
        mkdirSync(dir, { recursive: true });
        initDb(getAccountDbPath(id));
        const media = join(resolveMediaRoot(dir), "t1");
        mkdirSync(media, { recursive: true });
        const now = Date.UTC(2026, 10, 8);
        for (let i = 0; i < 10; i++) {
            insertMessage({
                msgId: `m${i}`,
                threadId: "t1",
                senderId: "1",
                text: `text ${i}`,
                timestamp: now - (20 - i) * DAY,
                type: "text",
            });
            const f = join(media, `m${i}.bin`);
            writeFileSync(f, Buffer.alloc(1000));
            setMessageLocalPath(`m${i}`, f);
        }
        // A figure that is not what the disk holds: a pass that walked would report the disk instead.
        const cache = createUsageCache({
            ownId: id,
            persist: false,
            measure: async () => ({ db: 0, media: 50_000, outbox: 0, uploads: 0 }),
        });
        await cache.refresh();
        const r = runStoragePass({
            ownId: id,
            now,
            usageCache: cache,
            policy: { quota: {}, retention: { media: "10d" } },
        });
        assert.equal(r.usageBefore.media, 50_000, "the cached figure, not a walk");
        assert.equal(r.retention.media.files, 10);
        assert.equal(r.usageAfter.media, 50_000 - r.retention.media.bytes, "the purge moved the figure");
        assert.equal(cache.snapshot().media, r.usageAfter.media);
        assert.ok(r.retention.media.bytes > 0);
    });

    it("a stale figure is served at once, marked stale, and starts one background walk", async () => {
        const a = accountWithMedia({ folders: 2, files: 5 });
        writeFileSync(
            join(a.dir, QUOTA_STATE_FILE),
            JSON.stringify({ usage: { db: 1, media: 77, outbox: 0, uploads: 0, total: 78, measuredAt: 1000 } }),
        );
        let clock = 1000 + 11 * 60_000;
        const cache = startUsageCache({ ownId: a.id, dbBytes: () => 1, now: () => clock });
        caches.push(cache);
        assert.equal(cache.walks(), 0, "a saved figure: no walk at start");
        const st = describeStorage(a.id);
        assert.equal(st.usage.media, 77, "the saved figure, at once");
        assert.equal(st.usage.stale, true);
        assert.equal(st.usage.measuredAt, 1000);
        assert.equal(cache.walks(), 1, "one background walk started");
        describeStorage(a.id);
        cache.snapshot();
        assert.equal(cache.walks(), 1, "not a second one while it runs");
        await cache.settled();
        const fresh = describeStorage(a.id).usage;
        assert.equal(fresh.media, folderSize(a.media));
        assert.equal(fresh.stale, false);
        assert.equal(cache.walks(), 1);
        clock += 11 * 60_000;
        assert.equal(describeStorage(a.id).usage.stale, true);
        assert.equal(cache.walks(), 2, "older than the TTL again: one more walk");
        await cache.settled();
    });

    it("outside a daemon (no cache) the CLI still measures synchronously", () => {
        const a = accountWithMedia({ folders: 2, files: 5 });
        const u = describeStorage(a.id, { dbBytes: 0 }).usage;
        assert.equal(u.media, folderSize(a.media));
        assert.equal(u.stale, undefined);
        rmSync(a.dir, { recursive: true, force: true });
    });
});

describe("the media downloader on a long run of known-dead links", () => {
    it("hands the loop back and asks for room once, not before every skipped link", async () => {
        const id = freshId();
        const dir = getAccountDir(id);
        mkdirSync(dir, { recursive: true });
        initDb(getAccountDbPath(id));
        upsertThread({ threadId: "t1", type: "group", name: "Team", lastUpdate: 1 });
        const N = 3000;
        const now = Date.now();
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                insertMessage({
                    msgId: `d${i}`,
                    threadId: "t1",
                    senderId: "u1",
                    senderName: "",
                    text: "[photo]",
                    timestamp: now - DAY - i * 1000,
                    type: "photo",
                    has_attachment: true,
                    raw_data: {
                        src: "sync-v2",
                        cliMsgId: `c-${i}`,
                        attachments: [{ kind: "photo", url: `https://media.invalid/dead/${i}.jpg` }],
                    },
                });
            }
        });
        let roomChecks = 0;
        // A room check that costs what statfs and the policy files cost on a network volume.
        const room = () => {
            roomChecks++;
            const until = performance.now() + 2;
            while (performance.now() < until) {
                /* the disk answering */
            }
            return { ok: true, reason: null, message: null };
        };
        const probe = await underProbe(() =>
            downloadSyncedMedia({
                accountDir: dir,
                ownId: id,
                now,
                cloud: null,
                cloudLookup: () => ({ found: false }),
                deadLinks: { has: () => true, add() {}, flush() {} },
                fetchImpl: async () => {
                    throw new Error("a known-dead link is never asked");
                },
                room,
            }),
        );
        const stats = probe.result;
        assert.equal(stats.considered, N);
        assert.equal(stats.dead, N, "every link skipped as known dead");
        assert.equal(stats.failed, 0);
        assert.equal(stats.attempted, N);
        assert.ok(
            roomChecks <= 2 + Math.floor(probe.totalMs / 10_000),
            `room asked ${roomChecks} times for ${N} skipped links (nothing was written)`,
        );
        // The run is short once it stops asking for room per link, so it is held to the bound, not to a third of it;
        // the old run asked 3,001 times (6 s of disk here) in one stretch, and the probe never ticked.
        assert.ok(probe.ticks >= 2, `media stage: the loop was handed back while it ran (${probe.ticks} ticks)`);
        assert.ok(
            probe.maxGapMs < LOAD_CEILING_MS,
            `media stage: the loop was held for ${probe.maxGapMs.toFixed(0)} ms (the old run: 6 s in one stretch)`,
        );
    });
});
