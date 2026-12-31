/**
 * The media use, and the check, deletion and ZIP of a choice of stored media (src/core/media-cleanup.js). It deletes a
 * customer's files by a list a person agreed to, so most of this is what must stay:
 * - everything that is not on that list: what arrived after the check, a file a message outside the choice uses, one
 *   that was replaced or changed hands since, another account's, hidden conversations, media without a date when an age
 *   was given;
 * - every message with its text;
 * - in doubt a file counts as lost, never as one that can be had again.
 * And what must go on: a run stopped in the middle, a process killed between a file and its row, a second start.
 *
 * Red if a file outside the list goes, if two starts delete twice or side by side, if `again` takes a file nobody can
 * give back, or if a ZIP part is no ZIP.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { cloudKeyFile } from "../../src/core/cloud-key-store.js";
import { noteCloudIndexCurrent, noteCloudPlan } from "../../src/core/cloud-proof.js";
import * as cacheDb from "../../src/core/db.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import {
    ZIP_KEEP_MS,
    createMediaCleanup,
    mediaCleanedOf,
    placer,
    sweepZips,
    zipDir,
    zipPartFile,
} from "../../src/core/media-cleanup.js";

const { getMessageById, initDb, insertMessage, setMessageLocalPath, verifyMessageRows } = cacheDb;
const DAY = 86_400_000;
const NOW = Date.now();
let n = 0;
const freshId = () => String(1000000000000000700n + BigInt(n++));

/** An account whose messages are added with {@link add}; `hidden` holds the hidden conversations. */
function account() {
    const id = freshId();
    const dir = getAccountDir(id);
    mkdirSync(dir, { recursive: true });
    initDb(getAccountDbPath(id));
    const a = { id, dir, hidden: new Set(), known: true };
    a.seal = (path, meta, bytes = 1000) => {
        mkdirSync(join(path, ".."), { recursive: true });
        writeSealedMedia(path, scopeOfDir(dir), meta, Buffer.alloc(bytes, 7));
        return path;
    };
    /** A message `age` days old (null: without a date) with its file. */
    a.add = (msgId, age, { thread = "t1", type = "photo", path, url = "https://files.invalid/x", hdUrl } = {}) => {
        insertMessage({
            msgId,
            threadId: thread,
            senderId: "1",
            text: `text of ${msgId}`,
            timestamp: age === null ? null : NOW - age * DAY,
            type,
            has_attachment: 1,
            raw_data: { cliMsgId: `c-${msgId}`, attachments: [{ kind: type, url, hdUrl }] },
        });
        const file = path ?? join(dir, "media", thread, `${msgId}.jpg`);
        if (!existsSync(file)) a.seal(file, { msgId, att: 0, mime: "image/jpeg" });
        setMessageLocalPath(msgId, file);
        return file;
    };
    a.open = (o = {}) => {
        const hidden = () => ({ known: a.known, isHidden: (t) => a.hidden.has(String(t)) });
        return (a.c = createMediaCleanup({ ownId: id, hidden, configProblem: () => null, ...o }));
    };
    a.open();
    a.get = (cid) => a.c.serve({ action: "get", id: cid }).cleanup;
    a.done = async (r) => {
        await a.c.idle();
        return a.get(r.cleanup.id);
    };
    a.check = (p = {}) => a.done(a.c.serve({ action: "check", all: true, kinds: ["photo"], olderThanDays: 0, ...p }));
    a.start = (r, what = "all") => a.done(a.c.serve({ action: "start", id: r.id, what, by: "An" }));
    a.zip = (r, what = "all") => a.done(a.c.serve({ action: "zip", id: r.id, what }));
    return a;
}

const items = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.items]));

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => cacheDb.closeDb());

describe("media clean-up: the use", () => {
    it("by conversation, kind and age; a shared file once, hidden conversations as one sum", async () => {
        const a = account();
        const shared = a.add("m1", 100);
        a.add("m2", 20, { thread: "t2", path: shared });
        a.add("m3", 1, { type: "voice" });
        a.add("m4", null, { type: "file" });
        a.add("m5", 400, { thread: "t3" });
        a.hidden.add("t3");
        assert.equal(a.c.serve({ action: "use" }).use.state, "none");
        assert.equal(a.c.serve({ action: "use", measure: true }).use.state, "measuring");
        await a.c.idle();
        const { use } = a.c.serve({ action: "use" });
        assert.equal(use.state, "ready");
        const of = (t) => use.conversations.find((c) => c.threadId === t)?.kinds;
        const counts = (cell) => cell.byAge.map((x) => x.items);
        assert.deepEqual(counts(of("t2").photo), [1, 1, 0, 0], "with its newest message");
        assert.equal(of("t1").photo, undefined);
        assert.deepEqual(counts(of("t1").voice), [1, 0, 0, 0]);
        assert.deepEqual(counts(of("t1").file), [1, 0, 0, 0], "without a date it has no age");
        assert.equal(of("t1").file.oldest, null);
        assert.equal(of("t3"), undefined);
        assert.deepEqual(counts(use.hidden), [1, 1, 1, 1]);
        assert.ok(!JSON.stringify(use).includes("t3"));
        // Hidden after it was measured: into the sum at once.
        a.hidden.add("t2");
        assert.equal(a.c.serve({ action: "use" }).use.hidden.byAge[0].items, 2);
        // Not known which are hidden: none is named.
        a.known = false;
        const blind = a.c.serve({ action: "use" }).use;
        assert.deepEqual([blind.hiddenKnown, blind.conversations.length], [false, 0]);
    });
});

describe("media clean-up: the check", () => {
    it("everything is required: a missing argument never means everything", () => {
        const a = account();
        const good = { action: "check", all: true, kinds: ["photo"], olderThanDays: 0 };
        for (const bad of [
            { all: undefined },
            { all: "yes" },
            { threadIds: ["t1"] },
            { all: undefined, threadIds: [] },
            { all: undefined, threadIds: [5] },
            { all: undefined, threadIds: ["t1"], exceptThreadIds: ["t2"] },
            { all: undefined, threadIds: ["1 001"] },
            { all: undefined, threadIds: ["me"] },
            { exceptThreadIds: ["01001"] },
            { exceptThreadIds: ["1001", " Me"] },
            { kinds: undefined },
            { kinds: [] },
            { kinds: ["photo", "sticker"] },
            { olderThanDays: undefined },
            { olderThanDays: "5" },
            { olderThanDays: -1 },
            { olderThanDays: 1.5 },
        ])
            assert.throws(() => a.c.serve({ ...good, ...bad }), { code: "INVALID" }, JSON.stringify(bad));
        assert.deepEqual(a.c.serve({ action: "list" }).cleanups, []);
    });

    it("says where each file can be had again; in doubt it is lost", async () => {
        const a = account();
        a.add("young", 2);
        a.add("old", 60);
        a.add("undated", null);
        a.add("noAddress", 2, { url: null });
        a.add("mine", 300, { thread: a.id });
        a.add("video", 2, { type: "video" });
        const { totals, byConversation } = await a.check();
        const { zalo, zcloud, lost, free, kept, chosen } = totals;
        assert.deepEqual(items({ zalo, zcloud, lost, free, kept, chosen }), {
            zalo: 2,
            zcloud: 0,
            lost: 3,
            free: 5,
            kept: 0,
            chosen: 5,
        });
        assert.equal(zalo.noDate, 1, "My Documents has no end");
        assert.ok(Date.parse(zalo.until) > NOW);
        // The day the first of them is over, not the last.
        a.add("younger", 1);
        assert.equal((await a.check()).totals.zalo.until, zalo.until);
        assert.equal(byConversation.find((c) => c.threadId === "t1").lost.items, 3);
    });

    it("a voice message counts as kept in zCloud once its own item is proven, whatever its age", async () => {
        const a = account();
        for (const id of ["m1", "m2", "m3"]) a.add(id, 60, { type: "voice" });
        const item = (msgId, over = {}) =>
            cacheDb.upsertCloudItem({
                noiseId: `n-${msgId}`,
                zKey: `c-${msgId}_t1_1`,
                threadId: "t1",
                msgId: "0",
                mediaSize: 1000,
                checksum: "abc",
                encryptKey: "wrapped",
                timestamp: NOW,
                raw_data: { action: 1 },
                ...over,
            });
        item("m1");
        item("m2", { checksum: null });
        const choice = { kinds: ["voice"] };
        assert.equal((await a.check(choice)).totals.zcloud.items, 0, "no plan, no key, no index read");
        noteCloudPlan(0);
        noteCloudIndexCurrent(NOW);
        writeFileSync(cloudKeyFile(a.id), "{}");
        const { totals } = await a.check(choice);
        assert.deepEqual([totals.zcloud.items, totals.lost.items], [1, 2]);
        assert.equal(totals.zcloud.comparedAt, new Date(NOW).toISOString());
    });

    it("an HD copy that nobody can give back makes its photo lost, in zCloud too", async () => {
        const a = account();
        const hd = (id, o = {}) => a.seal(`${a.add(id, 2, o)}.hd`, { msgId: id, att: 0, hd: true }, 3000);
        const copies = ["none", "listed"].map((id) =>
            hd(id, { hdUrl: id === "listed" ? "https://files.invalid/hd" : undefined }),
        );
        const { totals } = await a.check();
        // The account keeps one picture of a photo: the HD copy beside it would not be fetched again.
        assert.deepEqual([totals.zalo.items, totals.lost.items], [0, 2]);
        const item = (msgId, mediaSize) =>
            cacheDb.upsertCloudItem({
                noiseId: `n-${msgId}`,
                zKey: `c-${msgId}_t1_1`,
                threadId: "t1",
                msgId: "0",
                mediaSize,
                checksum: "abc",
                encryptKey: "wrapped",
                timestamp: NOW,
                raw_data: { action: 1 },
            });
        item("none", 1000);
        item("listed", 3000);
        noteCloudPlan(0);
        noteCloudIndexCurrent(NOW);
        writeFileSync(cloudKeyFile(a.id), "{}");
        const of = placer(a.id);
        assert.equal(of(["none"], { extras: [copies[0]] }).place, "lost", "the cloud has the standard one");
        assert.equal(of(["listed"], { extras: [copies[1]] }).place, "zcloud");
    });

    it("an age leaves out what is younger and what has no date", async () => {
        const a = account();
        for (const [id, age] of [
            ["a", 1],
            ["b", 29],
            ["c", 31],
            ["d", null],
        ])
            a.add(id, age);
        const r = await a.check({ olderThanDays: 30 });
        assert.equal(r.totals.free.items, 1);
        await a.start(r);
        assert.equal(getMessageById("c").localPath, null);
        for (const id of ["a", "b", "d"]) assert.ok(getMessageById(id).localPath, id);
    });

    it("a conversation written another way is the same one, taken or left out", async () => {
        const a = account();
        a.add("m1", 1, { thread: "1001" });
        a.add("m2", 1, { thread: "1002" });
        const taken = async (p) => (await a.check(p)).byConversation.map((c) => c.threadId);
        assert.deepEqual(await taken({ all: undefined, threadIds: [" g1001"] }), ["1001"]);
        assert.deepEqual(await taken({ exceptThreadIds: ["g1001 "] }), ["1002"]);
        a.hidden.add("1001");
        const named = { action: "check", threadIds: ["g1001"], kinds: ["photo"], olderThanDays: 0 };
        assert.throws(() => a.c.serve(named), { code: "HIDDEN_CHAT" });
    });

    it("hidden conversations: left out of all, refused by name, and nothing is guessed", async () => {
        const a = account();
        a.add("m1", 1);
        a.add("m2", 1, { thread: "t2" });
        a.hidden.add("t2");
        assert.equal((await a.check()).totals.chosen.items, 1);
        const named = { action: "check", threadIds: ["t2"], kinds: ["photo"], olderThanDays: 0 };
        assert.throws(() => a.c.serve(named), { code: "HIDDEN_CHAT" });
        a.known = false;
        assert.throws(() => a.c.serve({ ...named, threadIds: ["t1"] }), { code: "HIDDEN_UNKNOWN" });
    });
});

describe("media clean-up: the deletion", () => {
    it("deletes the list and nothing else; the messages stay and say who, when and from where", async () => {
        const a = account();
        const files = [a.add("m1", 2), a.add("m2", 60)];
        const r = await a.check();
        const late = a.add("late", 60);
        const done = await a.start(r);
        assert.equal(done.state, "done");
        assert.deepEqual([done.run.by, done.run.freed.items, done.run.left.items], ["An", 2, 0]);
        assert.deepEqual(
            files.map((f) => existsSync(f)),
            [false, false],
        );
        assert.ok(existsSync(late), "it arrived after the check");
        const row = getMessageById("m1");
        assert.equal(row.text, "text of m1");
        assert.equal(verifyMessageRows({}).bad, 0);
        const cleaned = mediaCleanedOf(row, a.id);
        assert.deepEqual([cleaned.by, cleaned.from], ["An", "zalo"]);
        assert.equal(mediaCleanedOf(getMessageById("m2"), a.id).from, null);
        assert.equal(mediaCleanedOf(getMessageById("late"), a.id), null);
        // Had again, it says so no more.
        setMessageLocalPath("m1", a.seal(files[0], { msgId: "m1" }));
        assert.equal(mediaCleanedOf(getMessageById("m1"), a.id), null);
        assert.equal(getMessageById("m1").mediaCleanedBy, null);
    });

    it("again takes only what can be had again", async () => {
        const a = account();
        const [young, old] = [a.add("m1", 2), a.add("m2", 60)];
        const done = await a.start(await a.check(), "again");
        assert.deepEqual(
            [done.state, done.run.goal.items, existsSync(young), existsSync(old)],
            ["done", 1, false, true],
        );
    });

    it("again leaves what passed Zalo's time since the check", async () => {
        const a = account();
        const file = a.add("m1", 12.5);
        a.add("m2", 1);
        const r = await a.check();
        assert.equal(r.totals.zalo.items, 2);
        a.open({ now: () => NOW + 2.5 * DAY });
        const done = await a.start(r, "again");
        assert.deepEqual([done.state, done.run.freed.items, done.run.leftWhy.expired], ["partial", 1, 1]);
        assert.ok(existsSync(file));
    });

    it("all leaves what became lost since the check: nobody was told", async () => {
        const a = account();
        const [soon, told] = [a.add("m1", 12.5), a.add("m2", 60)];
        a.add("m3", 1);
        const r = await a.check();
        assert.deepEqual([r.totals.zalo.items, r.totals.lost.items], [2, 1]);
        a.open({ now: () => NOW + 2.5 * DAY });
        const done = await a.start(r);
        assert.deepEqual([done.state, done.run.freed.items, done.run.leftWhy.expired], ["partial", 2, 1]);
        assert.deepEqual([existsSync(soon), existsSync(told)], [true, false]);
    });

    it("where a file can be had again is looked at while the run is at work, not only when it began", async () => {
        const a = account();
        const N = 250;
        for (let i = 0; i < N; i++) a.add(`m${i}`, 12.5);
        const r = await a.check();
        assert.equal(r.totals.zalo.items, N);
        let at = NOW;
        const db = {
            ...cacheDb,
            settleCleanupItem: (...x) => ((at = NOW + 2.5 * DAY), cacheDb.settleCleanupItem(...x)),
        };
        a.open({ db, now: () => at });
        const done = await a.start(r, "again");
        assert.ok(done.run.freed.items > 0);
        assert.ok(done.run.leftWhy.expired > 0, "the pages after the first");
    });

    it("a file another message uses stays: counted at the check, and seen when it comes later", async () => {
        const a = account();
        const shared = a.add("m1", 60);
        a.add("other", 3, { thread: "t2", path: shared });
        const later = a.add("m2", 60);
        const undated = a.add("m3", 60);
        const r = await a.check({ all: undefined, threadIds: ["t1"] });
        assert.deepEqual([r.totals.kept.items, r.totals.free.items], [1, 2]);
        a.add("copy", 1, { thread: "t2", path: later });
        a.add("copy2", null, { thread: "t2", path: undated });
        const done = await a.start(r);
        assert.deepEqual([done.state, done.run.leftWhy.used], ["partial", 2]);
        for (const f of [shared, later, undated]) assert.ok(existsSync(f));
        for (const id of ["m1", "m2", "m3", "other", "copy", "copy2"]) assert.ok(getMessageById(id).localPath, id);
        // With both conversations chosen it goes once, and both rows know.
        const both = await a.start(await a.check());
        assert.equal(both.state, "done");
        assert.ok(!existsSync(shared));
        for (const id of ["m1", "other"]) assert.equal(getMessageById(id).mediaCleanedBy, "An", id);
    });

    it("a file that comes into use while the run is at work stays", async () => {
        const a = account();
        a.add("m1", 50);
        const second = a.add("m2", 60);
        const r = await a.check();
        const db = { ...cacheDb };
        // After the counts were read, right before the second file's turn.
        db.settleCleanupItem = (id, k, outcome) => {
            if (!getMessageById("new")) a.add("new", 0, { thread: "t2", path: second });
            return cacheDb.settleCleanupItem(id, k, outcome);
        };
        a.open({ db });
        const done = await a.start(r);
        assert.deepEqual([done.run.freed.items, done.run.leftWhy.used], [1, 1]);
        assert.ok(existsSync(second) && getMessageById("m2").localPath);
    });

    it("a file replaced since the check stays, and so does a row that points elsewhere", async () => {
        const a = account();
        const files = ["m1", "m2", "m3", "m4"].map((id) => a.add(id, 60));
        const r = await a.check();
        a.seal(files[0], { msgId: "m1" }, 5000);
        utimesSync(files[1], new Date(NOW), new Date(NOW + 60_000));
        const elsewhere = a.seal(join(a.dir, "media", "t1", "elsewhere.jpg"), { msgId: "m3" });
        setMessageLocalPath("m3", elsewhere);
        const done = await a.start(r);
        assert.deepEqual([done.run.freed.items, done.run.leftWhy.changed], [1, 3]);
        for (const f of [...files.slice(0, 3), elsewhere]) assert.ok(existsSync(f), f);
        assert.equal(getMessageById("m3").localPath, elsewhere);
    });

    it("an HD copy goes with its photo, and one that came since keeps both", async () => {
        const a = account();
        const [one, two] = [a.add("m1", 60), a.add("m2", 60)];
        a.seal(`${one}.hd`, { msgId: "m1", att: 0, hd: true }, 3000);
        const r = await a.check();
        assert.ok(r.totals.free.bytes >= 5000);
        a.seal(`${two}.hd`, { msgId: "m2", att: 0, hd: true }, 3000);
        const done = await a.start(r);
        assert.deepEqual(
            [one, `${one}.hd`, two, `${two}.hd`].map((f) => existsSync(f)),
            [false, false, true, true],
        );
        assert.equal(done.run.leftWhy.changed, 1);
    });

    it("another account's file and one in the cloud index stay", async () => {
        const a = account();
        const other = freshId();
        mkdirSync(getAccountDir(other), { recursive: true });
        const theirs = join(a.dir, "media", "t1", "theirs.jpg");
        mkdirSync(join(theirs, ".."), { recursive: true });
        writeSealedMedia(theirs, scopeOfDir(getAccountDir(other)), { msgId: "m1" }, Buffer.alloc(100, 1));
        a.add("m1", 60, { path: theirs });
        const r = await a.check();
        assert.deepEqual([r.totals.kept.items, r.totals.free.items], [1, 0]);
        assert.throws(() => a.c.serve({ action: "start", id: r.id, what: "all", by: "An" }), {
            code: "NOTHING_CHOSEN",
        });
    });

    it("a second start joins the first; another check waits; a done one deletes nothing more", async () => {
        const a = account();
        for (let i = 0; i < 5; i++) a.add(`m${i}`, 60);
        const [r, other] = [await a.check(), await a.check()];
        const go = (o) => a.c.serve({ action: "start", id: r.id, what: "all", by: "An", ...o }).cleanup;
        assert.throws(() => go({ by: " " }), { code: "BY_REQUIRED" });
        assert.throws(() => go({ what: undefined }), { code: "INVALID" });
        assert.equal(go().state, "running");
        assert.equal(go({ by: "Binh" }).run.by, "An");
        assert.throws(() => go({ what: "again" }), { code: "CLEANUP_STARTED" });
        assert.throws(
            () => go({ id: other.id }),
            (e) => e.code === "CLEANUP_RUNNING" && e.details.runningId === r.id,
        );
        await a.c.idle();
        const done = a.get(r.id);
        assert.deepEqual([done.state, done.run.freed.items], ["done", 5]);
        assert.equal(go().run.freed.items, 5);
        // The other list names files that are gone: nothing to delete, nothing freed twice.
        const again = await a.start(other);
        assert.deepEqual([again.state, again.run.freed.items, again.run.gone.items], ["done", 0, 5]);
    });

    it("a stop in the middle tells what is left, and the same start goes on", async () => {
        const a = account();
        for (let i = 0; i < 6; i++) a.add(`m${i}`, 60);
        const r = await a.check();
        const db = { ...cacheDb };
        let left = 2;
        db.settleCleanupItem = (...args) => {
            if (--left === 0) a.c.serve({ action: "stop", id: r.id });
            return cacheDb.settleCleanupItem(...args);
        };
        a.open({ db });
        const stopped = await a.start(r);
        assert.deepEqual([stopped.state, stopped.run.freed.items, stopped.run.left.items], ["stopped", 2, 4]);
        assert.equal(readdirSync(join(a.dir, "media", "t1")).length, 4);
        const done = await a.start(r);
        assert.deepEqual([done.state, done.run.freed.items, done.run.goal.items], ["done", 6, 6]);
    });

    it("a start while the stopped run still measures the store is not lost", async () => {
        const a = account();
        for (let i = 0; i < 6; i++) a.add(`m${i}`, 60);
        const r = await a.check();
        const db = { ...cacheDb };
        let left = 2;
        db.settleCleanupItem = (...args) => {
            if (--left === 0) a.c.serve({ action: "stop", id: r.id });
            return cacheDb.settleCleanupItem(...args);
        };
        // As the daemon does it: the deletions take turns, and the use of a large store takes a while to measure.
        let turn = Promise.resolve();
        const exclusive = (fn) => (turn = turn.then(fn));
        let measures;
        const begun = new Promise((f) => (measures = f));
        let end;
        const held = new Promise((f) => (end = f));
        const usageCache = {
            settled: () => (measures(), held),
            refresh: async () => {},
            adjust() {},
        };
        a.open({ db, exclusive, usageCache });
        const go = () => a.c.serve({ action: "start", id: r.id, what: "all", by: "An" }).cleanup;
        go();
        await begun;
        assert.deepEqual([a.get(r.id).state, a.get(r.id).run.freed.items], ["stopped", 2]);
        assert.equal(go().state, "running");
        end();
        await a.c.idle();
        const done = a.get(r.id);
        assert.deepEqual([done.state, done.run.freed.items], ["done", 6]);
    });

    it("a stop also ends what a process that is gone left at work, and nothing goes on with it", async () => {
        const a = account();
        const file = a.add("m1", 60);
        const r = await a.check();
        const rec = cacheDb.getMediaCleanup(r.id);
        cacheDb.putMediaCleanup({
            ...rec,
            state: "running",
            run: { what: "all", by: "An", startedAt: NOW, endedAt: null },
        });
        a.open();
        const stopped = a.c.serve({ action: "stop", id: r.id }).cleanup;
        assert.deepEqual([stopped.state, stopped.run.left.items], ["stopped", 1]);
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.ok(existsSync(file));
        assert.equal(a.get(r.id).state, "stopped");
        // A ZIP the same: its parts go.
        const goal = { items: 1, bytes: 1000 };
        const zip = {
            what: "all",
            state: "building",
            goal,
            done: { items: 0, bytes: 0 },
            next: 0,
            leftOut: 0,
            parts: [],
        };
        cacheDb.putMediaCleanup({ ...rec, zip });
        mkdirSync(zipDir(a.id, r.id), { recursive: true });
        writeFileSync(`${zipPartFile(a.id, r.id, 1)}.partial`, "x");
        assert.equal(a.c.serve({ action: "stop", id: r.id }).cleanup.zip.state, "stopped");
        assert.ok(!existsSync(zipDir(a.id, r.id)));
        assert.equal((await a.start(r)).state, "done");
    });

    it("a stop while it only measures ends that at once; the next process measures again", async () => {
        const a = account();
        for (let i = 0; i < 6; i++) a.add(`m${i}`, 60);
        const r = await a.check({ olderThanDays: 0 });
        const left = a.add("later", 1);
        a.c.serve({ action: "use", measure: true });
        await a.c.idle();
        const before = a.c.serve({ action: "use" }).use;
        assert.equal(before.conversations[0].kinds.photo.byAge[0].items, 7);
        for (const how of ["person", "process"]) {
            const db = { ...cacheDb };
            let walks = 0;
            db.checkpointDb = (...x) => {
                // The files are gone and the record says so: what follows only measures.
                if (how === "person") a.c.serve({ action: "stop", id: r.id });
                else a.c.stop();
                return cacheDb.checkpointDb(...x);
            };
            db.setSyncState = (...x) => (walks++, cacheDb.setSyncState(...x));
            const rec = cacheDb.getMediaCleanup(r.id);
            if (how === "process") cacheDb.putMediaCleanup({ ...rec, state: "running" });
            a.open({ db });
            if (how === "person") a.c.serve({ action: "start", id: r.id, what: "all", by: "An" });
            else a.c.resume();
            await a.c.idle();
            assert.deepEqual([a.get(r.id).state, walks], ["done", 0], how);
            assert.equal(a.c.serve({ action: "use" }).use.measuredAt, before.measuredAt, how);
        }
        assert.ok(existsSync(left));
        a.open({ now: () => Date.now() + 1000 });
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.equal(a.c.serve({ action: "use" }).use.conversations[0].kinds.photo.byAge[0].items, 1);
    });

    it("a measuring that is ended in the middle keeps nothing of it", async () => {
        const a = account();
        for (let i = 0; i < 3; i++) a.add(`m${i}`, 1);
        const db = { ...cacheDb };
        db.storedMediaNewestFirst = (...x) => (a.c.stop(), cacheDb.storedMediaNewestFirst(...x));
        a.open({ db });
        a.c.serve({ action: "use", measure: true });
        await a.c.idle();
        assert.equal(a.c.serve({ action: "use" }).use.state, "none");
    });

    it("goes on after a restart, also over a file whose row was not written", async () => {
        const a = account();
        for (let i = 0; i < 4; i++) a.add(`m${i}`, 60);
        const r = await a.check();
        // The process ended with a file deleted and its transaction undone.
        const rec = cacheDb.getMediaCleanup(r.id);
        const run = { what: "all", by: "An", startedAt: NOW, endedAt: null };
        cacheDb.putMediaCleanup({ ...rec, state: "running", run });
        rmSync(getMessageById("m2").localPath);
        a.open();
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        const done = a.get(r.id);
        assert.deepEqual([done.state, done.run.freed.items, done.run.gone.items], ["done", 3, 1]);
        for (let i = 0; i < 4; i++) assert.equal(getMessageById(`m${i}`).localPath, null);
    });

    it("a process that ends leaves the run running for the next one", async () => {
        const a = account();
        for (let i = 0; i < 4; i++) a.add(`m${i}`, 60);
        const r = await a.check();
        const db = { ...cacheDb, settleCleanupItem: (...x) => (a.c.stop(), cacheDb.settleCleanupItem(...x)) };
        a.open({ db });
        assert.equal((await a.start(r)).state, "running");
        assert.equal(readdirSync(join(a.dir, "media", "t1")).length, 3);
        a.open();
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.equal(a.get(r.id).state, "done");
    });

    it("nothing is deleted while the config cannot be read, or by a check that is too old", async () => {
        const a = account();
        const file = a.add("m1", 60);
        const r = await a.check();
        a.open({ configProblem: () => "config.json is broken" });
        const go = () => a.c.serve({ action: "start", id: r.id, what: "all", by: "An" });
        assert.throws(go, { code: "CONFIG_UNREADABLE" });
        a.open({ now: () => NOW + 4 * DAY });
        assert.throws(go, { code: "CLEANUP_EXPIRED" });
        assert.throws(() => a.get("no-such-check"), { code: "CLEANUP_NOT_FOUND" });
        assert.ok(existsSync(file));
    });

    it("a media folder that is away is no deleted file: the rows keep their pointers", async () => {
        const a = account();
        const file = a.add("m1", 60);
        const r = await a.check();
        const away = join(a.dir, "media-away");
        renameSync(join(a.dir, "media"), away);
        const failed = await a.start(r);
        assert.deepEqual([failed.state, failed.run.leftWhy.failed, failed.run.gone.items], ["partial", 1, 0]);
        assert.equal(getMessageById("m1").localPath, file);
        renameSync(away, join(a.dir, "media"));
        assert.equal((await a.start(r)).state, "done");
    });

    it("a conversation hidden after the check keeps its media", async () => {
        const a = account();
        const file = a.add("m1", 60);
        const r = await a.check();
        a.hidden.add("t1");
        assert.equal((await a.start(r)).run.left.items, 1);
        assert.ok(existsSync(file));
    });

    it("a conversation hidden after the check is named nowhere: it is in one sum", async () => {
        const a = account();
        a.add("m1", 60);
        a.add("m2", 2, { thread: "t2" });
        a.add("m3", 2, { thread: "t3" });
        const r = await a.check();
        assert.deepEqual([r.byConversation.length, r.hidden], [3, null]);
        a.hidden.add("t2").add("t3");
        const after = a.get(r.id);
        assert.deepEqual(
            after.byConversation.map((c) => c.threadId),
            ["t1"],
        );
        assert.deepEqual([after.hidden.free.items, after.hidden.zalo.items, after.hidden.lost.items], [2, 2, 0]);
        assert.ok(!/"t[23]"/.test(JSON.stringify(after)));
        assert.deepEqual(after.totals, r.totals);
        // Not known which are hidden: none is named, and nothing is started or gone on with.
        a.known = false;
        assert.equal(a.get(r.id).byConversation.length, 0);
        const go = { action: "start", id: r.id, what: "all", by: "An" };
        assert.throws(() => a.c.serve(go), { code: "HIDDEN_UNKNOWN" });
        const run = { what: "all", by: "An", startedAt: NOW, endedAt: null };
        cacheDb.putMediaCleanup({ ...cacheDb.getMediaCleanup(r.id), state: "running", run });
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.deepEqual([a.get(r.id).state, a.get(r.id).run.freed.items], ["stopped", 0]);
    });
});

/** The files of a ZIP without compression, read by its own list: name -> content. */
function unzip(file) {
    const b = readFileSync(file);
    const end = b.length - 22;
    assert.equal(b.readUInt32LE(end), 0x06054b50);
    let at = b.readUInt32LE(end + 16);
    const out = new Map();
    for (let i = 0; i < b.readUInt16LE(end + 10); i++) {
        assert.equal(b.readUInt32LE(at), 0x02014b50);
        const [crc, size] = [b.readUInt32LE(at + 16), b.readUInt32LE(at + 20)];
        const [len, start] = [b.readUInt16LE(at + 28), b.readUInt32LE(at + 42)];
        const name = b.toString("utf8", at + 46, at + 46 + len);
        assert.equal(b.readUInt32LE(start), 0x04034b50);
        const from = start + 30 + b.readUInt16LE(start + 26);
        const data = b.subarray(from, from + size);
        assert.equal(crc32(data), crc, name);
        out.set(name, data);
        at += 46 + len;
    }
    return out;
}

describe("media clean-up: the ZIP", () => {
    it("holds the files as they were received, and leaves the originals to be deleted", async () => {
        const a = account();
        const file = a.add("m1", 60);
        a.seal(`${file}.hd`, { msgId: "m1", att: 0, hd: true }, 3000);
        a.add("m2", 2);
        const r = await a.zip(await a.check());
        assert.deepEqual([r.zip.state, r.zip.parts.length, r.zip.done.items, r.zip.leftOut], ["ready", 1, 2, 0]);
        const files = unzip(zipPartFile(a.id, r.id, 1));
        assert.deepEqual([...files.values()].map((d) => d.length).sort(), [1000, 1000, 3000]);
        assert.ok(
            [...files.values()].every((d) => d[0] === 7),
            "not sealed any more",
        );
        assert.equal((await a.start(r)).run.freed.items, 2);
    });

    it("lost packs only what nobody else has", async () => {
        const a = account();
        a.add("m1", 60);
        a.add("m2", 2);
        const r = await a.zip(await a.check(), "lost");
        assert.deepEqual([...unzip(zipPartFile(a.id, r.id, 1)).keys()], ["t1/m1.jpg"]);
    });

    it("in parts; after a restart it goes on after the finished ones, a stop leaves nothing", async () => {
        const a = account();
        for (let i = 0; i < 5; i++) a.add(`m${i}`, 60 + i);
        const r = await a.check();
        const db = { ...cacheDb };
        a.open({ db, partBytes: 2500 });
        db.putMediaCleanup = (rec) => {
            cacheDb.putMediaCleanup(rec);
            if (rec.zip?.parts.length === 1) a.c.serve({ action: "stop", id: rec.id });
        };
        const ended = await a.zip(r);
        assert.deepEqual([ended.zip.state, ended.zip.parts, ended.zip.done.items], ["stopped", [], 0]);
        assert.ok(!existsSync(zipDir(a.id, r.id)));
        db.putMediaCleanup = (rec) => {
            cacheDb.putMediaCleanup(rec);
            if (rec.zip?.parts.length === 1) a.c.stop();
        };
        const half = await a.zip(r);
        assert.deepEqual([half.zip.state, half.zip.parts.length], ["building", 1]);
        const first = statSync(zipPartFile(a.id, r.id, 1)).mtimeMs;
        a.open({ partBytes: 2500 });
        const whole = await a.zip(r);
        assert.deepEqual([whole.zip.state, whole.zip.parts.map((p) => p.items)], ["ready", [2, 2, 1]]);
        assert.equal(statSync(zipPartFile(a.id, r.id, 1)).mtimeMs, first, "not written again");
        const names = [1, 2, 3].flatMap((k) => [...unzip(zipPartFile(a.id, r.id, k)).keys()]);
        assert.deepEqual(
            names.sort(),
            ["m0", "m1", "m2", "m3", "m4"].map((x) => `t1/${x}.jpg`),
        );
        assert.deepEqual(readdirSync(zipDir(a.id, r.id)).sort(), ["1.zip", "2.zip", "3.zip"]);
    });

    it("is refused when there is no room, and leaves out what is gone", async () => {
        const a = account();
        const file = a.add("m1", 60);
        a.add("m2", 60);
        const r = await a.check();
        a.open({ room: () => ({ ok: false, freeBytes: 5 }) });
        assert.throws(
            () => a.c.serve({ action: "zip", id: r.id, what: "all" }),
            (e) => e.code === "NO_ROOM" && e.details.freeBytes === 5 && e.details.neededBytes === r.totals.free.bytes,
        );
        assert.ok(!existsSync(zipDir(a.id, r.id)));
        a.open();
        rmSync(file);
        const z = (await a.zip(r)).zip;
        assert.deepEqual([z.state, z.done.items, z.leftOut], ["ready", 1, 1]);
    });

    it("one that fails leaves nothing on the disk", async () => {
        const a = account();
        for (let i = 0; i < 4; i++) a.add(`m${i}`, 60);
        const r = await a.check();
        let asked = 0;
        a.open({ partBytes: 2500, room: () => ({ ok: ++asked < 3, freeBytes: 5 }) });
        const { zip } = await a.zip(r);
        assert.deepEqual([zip.state, zip.code, zip.parts], ["failed", "NO_ROOM", []]);
        assert.ok(!existsSync(zipDir(a.id, r.id)));
    });

    it("a folder that cannot be looked at does not keep the others from going", () => {
        const a = account();
        const root = zipDir(a.id);
        mkdirSync(join(root, "b-old"), { recursive: true });
        writeFileSync(join(root, "a-file"), "no folder");
        sweepZips(a.id, { now: Date.now() + 2 * ZIP_KEEP_MS });
        assert.deepEqual(readdirSync(root), ["a-file"]);
    });

    it("goes after its day, when asked, and once a conversation in it is hidden", async () => {
        const a = account();
        a.add("m1", 60);
        const r = await a.zip(await a.check());
        const dir = zipDir(a.id, r.id);
        a.hidden.add("t1");
        assert.deepEqual([a.get(r.id).zip.state, a.get(r.id).zip.parts], ["revoked", []]);
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.ok(!existsSync(dir));
        a.hidden.clear();
        assert.equal((await a.zip(r)).zip.state, "ready");
        a.open({ now: () => NOW + 2 * DAY });
        assert.equal(a.get(r.id).zip.state, "expired");
        a.c.resume();
        await a.c.idle();
        a.c.stop();
        assert.ok(!existsSync(dir));
        a.open();
        assert.equal((await a.zip(r)).zip.state, "ready");
        assert.equal(a.c.serve({ action: "zip-drop", id: r.id }).cleanup.zip, undefined);
        assert.ok(!existsSync(dir));
    });
});
