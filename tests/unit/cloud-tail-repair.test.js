/**
 * The one-time repair of the files an engine before 4.1.0 fetched from zCloud and scrambled at their end
 * (src/core/cloud-tail-repair.js, `replaceMediaEndSteps` in src/core/keystore/media-seal.js).
 *
 * Every file, key and id is made here. `scrambled` is the old routine itself (the cipher over every block, the short last
 * one too), run over a blob encrypted as Zalo does it, so the damage is the real one and not the repair run backwards.
 *
 * Red if a scrambled file does not come back to its very bytes, if any file without proof changes by a byte, if a crash
 * leaves no readable copy, if it is over while a file may still be put right (its drive away, its key not here, no room),
 * if it never ends for one that cannot, if it reads a settled file twice, or if a second start works again.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    constants,
    createCipheriv,
    createDecipheriv,
    createHash,
    generateKeyPairSync,
    publicEncrypt,
    randomBytes,
} from "node:crypto";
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
import { dirname, join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import * as cacheDb from "../../src/core/db.js";
import {
    LOST_MS,
    TAILS_AT,
    TAILS_DONE,
    repairCloudTails,
    startCloudTailRepair,
} from "../../src/core/cloud-tail-repair.js";
import { rekeyAccount } from "../../src/core/keystore/index.js";
import "../../src/core/keystore/stores.js";
import { walkMedia } from "../../src/core/media-store.js";
import { measureUsage, measureUsageAsync } from "../../src/core/storage-quota.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import {
    copyWithNewEnd,
    openMedia,
    readMediaFile,
    readMediaHeader,
    writeSealedMedia,
} from "../../src/core/keystore/media-seal.js";
import { decryptCloudBlob } from "../../src/zalo/zcloud-e2ee.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const BLOCK = 4096;
const md5 = (b) => createHash("md5").update(b).digest("hex");
const room = () => ({ ok: true, reason: null });
const DAY = 86_400_000;
const none = { keyClosed: 0, noChecksum: 0, notListed: 0, away: 0, lost: 0, failed: 0 };
const isOver = () => cacheDb.getSyncState(TAILS_DONE) === "1";
/** The zCloud index was read to its end `ms` from now. */
const walked = (ms = 60_000) => cacheDb.setSyncState("cloudIndexAt", Date.now() + ms);
/** A run with a room check that counts the files about to be read. */
const counting = () => {
    const seen = { reads: 0 };
    seen.room = () => (seen.reads++, { ok: true, reason: null });
    return seen;
};

/** A file as it is, its blob as zCloud keeps it, and what the old routine made of that blob. */
function cloudFile(size) {
    const plain = randomBytes(size);
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const blob = Buffer.from(plain);
    for (let at = 0; at + BLOCK <= size; at += BLOCK) {
        createCipheriv("aes-256-ctr", key, iv)
            .update(plain.subarray(at, at + BLOCK))
            .copy(blob, at);
    }
    const scrambled = Buffer.alloc(size);
    for (let at = 0; at < size; at += BLOCK) {
        createDecipheriv("aes-256-ctr", key, iv)
            .update(blob.subarray(at, Math.min(at + BLOCK, size)))
            .copy(scrambled, at);
    }
    const wrapped = publicEncrypt(
        { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
        Buffer.concat([key, iv]),
    ).toString("base64");
    return { plain, blob, scrambled, wrapped };
}

let n = 0;
function account() {
    const id = String(1000000000000000900n + BigInt(n++));
    const dir = getAccountDir(id);
    mkdirSync(dir, { recursive: true });
    cacheDb.initDb(getAccountDbPath(id));
    const scope = scopeOfDir(dir);
    // What a download run keeps in the real media root; and the index is read to its end soon after the repair began.
    const index = join(dir, "media", "_conversations.json");
    mkdirSync(dirname(index), { recursive: true });
    writeFileSync(index, "{}");
    walked();
    const a = { id, dir, scope, index };
    /** A message whose stored file holds `bytes`, listed in zCloud as `f`. */
    a.add = (msgId, f, bytes, { type = "photo", checksum = md5(f.plain), algoVersion = 2, listed = true, at } = {}) => {
        const file = join(dir, "media", "t1", `${msgId}.bin`);
        mkdirSync(dirname(file), { recursive: true });
        writeSealedMedia(
            file,
            scope,
            { msgId, att: 0, mime: "image/jpeg", ext: "bin", mimeFrom: "bytes", animated: true },
            bytes,
        );
        const timestamp = at === undefined ? 1_700_000_000_000 + n++ : at;
        cacheDb.insertMessage({
            msgId,
            threadId: "t1",
            senderId: "7",
            text: "",
            timestamp,
            type,
            has_attachment: 1,
            raw_data: { cliMsgId: `c${msgId}`, attachments: [{ kind: type, url: "https://files.invalid/x" }] },
        });
        cacheDb.setMessageLocalPath(msgId, file);
        if (listed) a.list(msgId, f, { checksum, algoVersion });
        return file;
    };
    /** The message's file as zCloud's index has it. */
    a.list = (msgId, f, { checksum = md5(f.plain), algoVersion = 2 } = {}) =>
        cacheDb.upsertCloudItem({
            noiseId: `n${msgId}`,
            zKey: `c${msgId}_t1_7`,
            threadId: "t1",
            msgId: "0",
            checksum,
            mediaSize: f.plain.length,
            timestamp: 1_700_000_000_000,
            encryptKey: f.wrapped,
            algoVersion,
            raw_data: { noiseId: `n${msgId}`, encryptInfo: { encryptKey: f.wrapped, algoVersion } },
        });
    a.read = (file) => readMediaFile(file, scope);
    a.run = (o = {}) => repairCloudTails({ ownId: id, privateKey, room, ...o });
    return a;
}

/** Until `ok()` holds, at most 5 s. */
async function until(ok) {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(ok(), "did not happen in time");
}

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => cacheDb.closeDb());

describe("files zCloud gave, scrambled at their end", () => {
    it("come back to the very bytes, of every kind and size, under the same name, time and header", async () => {
        const a = account();
        const sizes = { photo: 200_001, video: 65536 * 3 + 4095, file: 65536 + 1, voice: 4097, gif: 10 };
        const made = Object.entries(sizes).map(([type, size], i) => {
            const f = cloudFile(size);
            // The same damage whether the blob is read by the old routine or the plain file's end goes through the cipher.
            assert.deepEqual(decryptCloudBlob(f.blob, f.wrapped, 2, privateKey), f.plain);
            assert.notDeepEqual(f.scrambled, f.plain);
            const file = a.add(`m${i}`, f, f.scrambled, { type });
            // Times with digits below a millisecond: a clean-up's list compares them exactly.
            utimesSync(file, 1_700_000_000, 1_700_000_000.1234567 + i);
            const { mtimeMs } = statSync(file);
            const { salt, ...header } = readMediaHeader(file).meta;
            return { f, file, salt, header, mtimeMs, bytes: statSync(file).size };
        });
        const { finished, over, settled, open } = await a.run();
        assert.deepEqual([finished, over], [true, true]);
        assert.deepEqual(settled, { repaired: 5, right: 0, noMatch: 0 });
        assert.deepEqual(open, none);
        for (const { f, file, salt, header, mtimeMs, bytes } of made) {
            assert.deepEqual(a.read(file), f.plain);
            const { salt: now, ...after } = readMediaHeader(file).meta;
            assert.deepEqual(after, header);
            assert.notEqual(now, salt, "sealed under a key of its own, never two contents under one");
            assert.equal(statSync(file).size, bytes);
            assert.equal(statSync(file).mtimeMs, mtimeMs);
        }
        assert.ok(readdirSync(dirname(made[0].file)).every((name) => name.endsWith(".bin")));
        assert.equal(cacheDb.getSyncState(TAILS_DONE), "1");
        assert.equal(cacheDb.getSyncState(TAILS_AT), null);
    });

    it("a second attachment's file and a message without a date are repaired too", async () => {
        const a = account();
        const f = cloudFile(5000);
        a.add("10000001", f, f.plain);
        const extra = join(a.dir, "media", "t1", "2023-11-14-22-13_10000001_1_photo.bin");
        writeSealedMedia(extra, a.scope, { msgId: "10000001", att: 1, mime: "image/jpeg", ext: "bin" }, f.scrambled);
        const g = cloudFile(6000);
        const undated = a.add("10000002", g, g.scrambled, { at: null });
        const { settled } = await a.run();
        assert.deepEqual(settled, { repaired: 2, right: 1, noMatch: 0 });
        assert.deepEqual(a.read(extra), f.plain);
        assert.deepEqual(a.read(undated), g.plain);
    });
});

describe("files without proof stay byte for byte", () => {
    it("intact, from a file server, no or another checksum, another kind, a whole number of blocks, not listed", async () => {
        const a = account();
        const f = cloudFile(9000);
        const whole = cloudFile(BLOCK * 2);
        const other = cloudFile(9000);
        const files = [
            a.add("m1", f, f.plain), // right
            a.add("m2", f, randomBytes(7777)), // a file server's copy: matches neither way
            a.add("m3", f, f.scrambled, { checksum: null }),
            a.add("m4", f, f.scrambled, { checksum: "not-a-checksum" }),
            a.add("m5", f, f.scrambled, { checksum: md5(other.plain) }),
            a.add("m6", f, f.scrambled, { algoVersion: 1 }),
            a.add("m7", whole, whole.scrambled),
            a.add("m8", f, f.scrambled, { listed: false }),
        ];
        const was = files.map((x) => readFileSync(x));
        const { over, settled, open } = await a.run();
        assert.equal(over, true);
        assert.deepEqual(settled, { repaired: 0, right: 1, noMatch: 2 });
        assert.deepEqual(open, { ...none, noChecksum: 2, notListed: 1 });
        files.forEach((x, i) => assert.deepEqual(readFileSync(x), was[i], `file ${i + 1}`));
    });

    it("one whose key this account's cloud key does not open", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const { privateKey: another } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const was = readFileSync(file);
        const { open } = await a.run({ privateKey: another, keyMark: "1" });
        assert.equal(open.keyClosed, 1);
        assert.deepEqual(readFileSync(file), was);
        assert.equal(isOver(), false, "the right key may come yet");
        assert.equal((await a.run({ keyMark: "2" })).settled.repaired, 1);
        assert.deepEqual(a.read(file), f.plain);
        assert.equal(isOver(), true);
    });
});

describe("what may still change is no end", () => {
    it("no checksum, or not in the index: another look once the index was read to its end, no file read twice", async () => {
        const a = account();
        walked(-DAY);
        const f = cloudFile(5000);
        const g = cloudFile(6000);
        const h = cloudFile(7000);
        a.add("m1", f, f.plain);
        const bare = a.add("m2", g, g.scrambled, { checksum: null });
        const unlisted = a.add("m3", h, h.scrambled, { listed: false });
        const first = counting();
        const r = await a.run({ room: first.room });
        assert.deepEqual([r.finished, r.over, r.open.noChecksum, r.open.notListed], [true, false, 1, 1]);
        assert.equal(first.reads, 1);
        // The walk brings both.
        a.list("m2", g);
        a.list("m3", h);
        walked();
        const second = counting();
        const again = await a.run({ room: second.room });
        assert.deepEqual([again.over, again.settled], [true, { repaired: 2, right: 1, noMatch: 0 }]);
        assert.equal(second.reads, 2, "the one proven right was not read again");
        assert.deepEqual([a.read(bare), a.read(unlisted)], [g.plain, h.plain]);
    });

    it("a database that does not answer is no file that cannot be written: the pass goes on, as often as it takes", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        // Held by somebody else whenever the copy of a file is noted.
        let asked = 0;
        const held = {
            ...cacheDb,
            setSyncState: (key, value) => {
                if (key === TAILS_AT && JSON.parse(value).copy) {
                    asked++;
                    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
                }
                return cacheDb.setSyncState(key, value);
            },
        };
        for (let i = 0; i < 4; i++) await assert.rejects(() => a.run({ db: held }), { code: "SQLITE_BUSY" });
        assert.equal(asked, 4, "asked once a time");
        const at = JSON.parse(cacheDb.getSyncState(TAILS_AT));
        assert.deepEqual([at.running, at.failedPasses, at.open], [true, 0, none]);
        assert.equal(isOver(), false);
        assert.deepEqual(a.read(file), f.scrambled);
        const r = await a.run();
        assert.deepEqual([r.over, r.settled.repaired], [true, 1]);
        assert.deepEqual(a.read(file), f.plain);
    });

    it("a message cut short after its first file: that one is counted then, and not again", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("10000001", f, f.scrambled);
        const extra = join(a.dir, "media", "t1", "2023-11-14-22-13_10000001_1_photo.bin");
        writeSealedMedia(extra, a.scope, { msgId: "10000001", att: 1, mime: "image/jpeg", ext: "bin" }, f.scrambled);
        let n = 0;
        const once = () => (n++ ? { ok: false, reason: "disk" } : room());
        const cut = await a.run({ room: once });
        assert.deepEqual([cut.noRoom, cut.settled], [true, { repaired: 1, right: 0, noMatch: 0 }]);
        assert.deepEqual([a.read(file), a.read(extra)], [f.plain, f.scrambled]);
        const r = await a.run();
        assert.deepEqual([r.over, r.settled], [true, { repaired: 2, right: 0, noMatch: 0 }]);
        assert.deepEqual(a.read(extra), f.plain);
    });

    it("no room: nothing is read, the pass waits where it is, as often as it takes", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const full = () => ({ ok: false, reason: "disk", message: "full" });
        for (let i = 0; i < 5; i++) {
            const r = await a.run({ room: full });
            assert.deepEqual([r.finished, r.noRoom, r.open], [false, true, none]);
        }
        assert.equal(isOver(), false);
        assert.deepEqual(a.read(file), f.scrambled);
        assert.equal((await a.run()).settled.repaired, 1);
        assert.equal(isOver(), true);
    });

    it("a media root that is not there, or is an empty mount point: no end until it is back", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const media = join(a.dir, "media");
        renameSync(media, `${media}-away`);
        for (const mount of [false, true]) {
            if (mount) mkdirSync(media);
            const r = await a.run({ now: () => Date.now() + 100 * DAY });
            assert.deepEqual([r.finished, r.over, r.open], [true, false, { ...none, away: 1 }]);
        }
        rmSync(media, { recursive: true });
        renameSync(`${media}-away`, media);
        assert.equal((await a.run()).over, true);
        assert.deepEqual(a.read(file), f.plain);
    });

    it("a file missing in its real root is looked for a week, then given up; one no row points at is nobody's", async () => {
        const a = account();
        const f = cloudFile(5000);
        a.add("m0", f, f.plain);
        rmSync(a.add("m1", f, f.scrambled));
        const first = Date.now();
        for (const [at, over] of [
            [first, false],
            [first + LOST_MS - 1, false],
            [first + LOST_MS, true],
        ]) {
            const r = await a.run({ now: () => at });
            assert.deepEqual([r.open.lost, r.over], [1, over]);
        }
        cacheDb.closeDb();
        const b = account();
        rmSync(b.add("m1", f, f.scrambled));
        cacheDb.clearMessageLocalPath("m1", null);
        const r = await b.run();
        assert.deepEqual([r.open, r.over], [none, true]);
    });

    it("an index and new files in an empty mount point do not make it the drive: the older files are away", async () => {
        const a = account();
        const f = cloudFile(5000);
        const files = ["m1", "m2"].map((id) => a.add(id, f, f.scrambled));
        const media = join(a.dir, "media");
        renameSync(media, `${media}-away`);
        const late = a.add("m3", f, f.plain);
        writeFileSync(a.index, "{}");
        for (const days of [0, 100]) {
            const r = await a.run({ now: () => Date.now() + days * DAY });
            assert.deepEqual([r.over, r.open], [false, { ...none, away: 2 }]);
        }
        renameSync(late, join(`${media}-away`, "t1", "m3.bin"));
        rmSync(media, { recursive: true });
        renameSync(`${media}-away`, media);
        const r = await a.run();
        assert.deepEqual([r.over, r.settled], [true, { repaired: 2, right: 1, noMatch: 0 }]);
        for (const file of files) assert.deepEqual(a.read(file), f.plain);
    });

    it("a file that cannot be read ends it after three passes", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const torn = readFileSync(file).subarray(0, 3000);
        writeFileSync(file, torn);
        for (let i = 1; i <= 3; i++) {
            const r = await a.run();
            assert.deepEqual([r.open.failed, r.over], [1, i === 3]);
        }
        assert.deepEqual(readFileSync(file), torn);
    });
});

describe("a crash, a stop, a reader", () => {
    const change = (f) => {
        const from = f.plain.length - (f.plain.length % BLOCK);
        return { from, end: f.plain.subarray(from), md5: md5(f.plain) };
    };

    it("a process that dies at any chunk leaves the old file readable; the next pass repairs it", async () => {
        const a = account();
        const f = cloudFile(65536 * 2 + 100);
        const file = a.add("m1", f, f.scrambled);
        for (let chunks = 1; chunks <= 3; chunks++) {
            let n = 0;
            let torn;
            const stopped = () => {
                if (++n < chunks) return false;
                torn = readFileSync(`${file}.repairing`);
                return true;
            };
            assert.equal(await copyWithNewEnd(file, a.scope, change(f), { stopped }), null);
            assert.equal(existsSync(`${file}.repairing`), false, "a stop leaves nothing");
            // Left as a dead process leaves it: the unfinished copy is on the disk.
            writeFileSync(`${file}.repairing`, torn);
            assert.deepEqual(a.read(file), f.scrambled);
        }
        assert.equal((await a.run()).settled.repaired, 1);
        assert.deepEqual(a.read(file), f.plain);
        assert.equal(existsSync(`${file}.repairing`), false);
    });

    it("a process that dies between the check and the rename: the next pass removes its copy and repairs the file", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        let whole;
        const dies = a.run({
            exclusive: async () => {
                whole = readFileSync(`${file}.repairing`);
                assert.equal(JSON.parse(cacheDb.getSyncState(TAILS_AT)).copy, file, "written down before it was made");
                throw Object.assign(new Error("gone"), { code: "EIO" });
            },
        });
        await dies;
        assert.deepEqual(a.read(file), f.scrambled);
        // As that process left it, and the message deleted since: no later repair would come across the copy.
        const copy = `${file}.repairing`;
        writeFileSync(copy, whole);
        cacheDb.setSyncState(TAILS_AT, JSON.stringify({ running: true, copy: file }));
        cacheDb.clearMessageLocalPath("m1", null);
        await a.run();
        assert.equal(existsSync(copy), false);
        assert.deepEqual(a.read(file), f.scrambled);
    });

    it("the copy is no media: not counted, not listed, and a dead one goes with a walk a day later", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const media = join(a.dir, "media");
        const was = measureUsage(a.id).media;
        assert.ok(was > 5000);
        const copy = `${file}.repairing`;
        writeFileSync(copy, readFileSync(file).subarray(0, 900));
        const theirs = join(media, "t1", "my notes.repairing");
        writeFileSync(theirs, "somebody's own");
        // A file somebody uploaded under such a name is theirs, and counts.
        const uploads = join(a.dir, "uploads");
        mkdirSync(uploads, { recursive: true });
        writeFileSync(join(uploads, "notes.repairing"), Buffer.alloc(1024));
        for (const usage of [measureUsage(a.id), await measureUsageAsync(a.id)])
            assert.deepEqual([usage.media, usage.uploads], [was, 1024]);
        assert.deepEqual([...walkMedia(media)], [file]);
        assert.ok(existsSync(copy), "one being written is left");
        const old = Date.now() / 1000 - 2 * 86_400;
        for (const x of [copy, theirs]) utimesSync(x, old, old);
        assert.deepEqual([...walkMedia(media)], [file]);
        assert.equal(existsSync(copy), false);
        assert.ok(existsSync(theirs), "one that is not sealed is not ours");
    });

    it("a reader during the copy leaves it alone, and the swap waits for its turn only then", async () => {
        const a = account();
        const f = cloudFile(65536 * 3 + 100);
        const file = a.add("m1", f, f.scrambled);
        let turns = 0;
        let read = 0;
        const r = await a.run({
            sliceMs: 0,
            pause: async () => {
                if (!existsSync(`${file}.repairing`)) return;
                assert.equal(turns, 0, "the long part holds nobody up");
                assert.deepEqual(a.read(file), f.scrambled);
                assert.ok(existsSync(`${file}.repairing`));
                read++;
            },
            exclusive: (fn) => (turns++, fn()),
        });
        assert.ok(read > 0);
        assert.deepEqual([r.settled.repaired, turns], [1, 1]);
        assert.deepEqual(a.read(file), f.plain);
    });

    it("new keys for the account during the copy: the repaired file opens under them", async () => {
        const a = account();
        const f = cloudFile(65536 + 100);
        const file = a.add("m1", f, f.scrambled);
        const copy = await copyWithNewEnd(file, a.scope, change(f));
        cacheDb.closeDb();
        const { keys } = rekeyAccount(a.id);
        assert.equal(copy.commit(), "replaced");
        assert.deepEqual(a.read(file), f.plain);
        assert.ok(readMediaHeader(file).kids.includes(keys.data));
    });

    it("a reader that had the file open reads the old one to its end", async () => {
        if (process.platform === "win32") return; // a file open there is not replaced: the repair tries again
        const a = account();
        const f = cloudFile(65536 + 100);
        const file = a.add("m1", f, f.scrambled);
        const reader = openMedia(file, a.scope);
        assert.equal((await copyWithNewEnd(file, a.scope, change(f))).commit(), "replaced");
        assert.deepEqual(reader.read(), f.scrambled);
        reader.close();
        assert.deepEqual(a.read(file), f.plain);
    });

    it("a file removed or replaced during the work is left as it is then, never brought back", async () => {
        const a = account();
        const f = cloudFile(65536 + 100);
        const file = a.add("m1", f, f.scrambled);
        const through = async (meanwhile) => {
            const copy = await copyWithNewEnd(file, a.scope, change(f));
            meanwhile();
            return copy.commit();
        };
        const replaced = randomBytes(300);
        assert.equal(
            await through(() => writeSealedMedia(file, a.scope, { msgId: "m1", att: 0 }, replaced)),
            "changed",
        );
        assert.deepEqual(a.read(file), replaced);
        writeSealedMedia(file, a.scope, { msgId: "m1", att: 0 }, f.scrambled);
        assert.equal(await through(() => rmSync(file)), "changed");
        assert.equal(existsSync(file), false);
        assert.equal(existsSync(`${file}.repairing`), false);
    });

    it("one whose row was cleaned during the work is not touched, though it is still there", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const r = await a.run({
            exclusive: (fn) => {
                cacheDb.clearMessageLocalPath("m1", Date.now());
                return fn();
            },
        });
        assert.deepEqual([r.settled.repaired, r.open, r.over], [0, none, true]);
        assert.deepEqual(a.read(file), f.scrambled);
    });

    it("an end that does not make the file expected is never put in", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const was = readFileSync(file);
        const wrong = { ...change(f), md5: md5("another") };
        await assert.rejects(copyWithNewEnd(file, a.scope, wrong), /does not make the file expected/);
        assert.equal(existsSync(`${file}.repairing`), false);
        assert.deepEqual(readFileSync(file), was);
    });

    it("a stopped pass is not done, and the next one goes on behind the files finished", async () => {
        const a = account();
        const made = [1, 2, 3].map((i) => {
            const f = cloudFile(5000 + i);
            return { f, file: a.add(`m${i}`, f, f.scrambled) };
        });
        // Newest first; the stop comes while the second file waits to be written.
        let asked = 0;
        let stop = false;
        const first = await a.run({
            stopped: () => stop,
            exclusive: (fn) => {
                stop = ++asked === 2;
                return fn();
            },
        });
        assert.equal(first.finished, false);
        assert.equal(cacheDb.getSyncState(TAILS_DONE), null);
        assert.deepEqual(a.read(made[2].file), made[2].f.plain);
        assert.deepEqual(a.read(made[1].file), made[1].f.scrambled);
        const second = await a.run();
        assert.deepEqual([second.over, second.settled.repaired], [true, 3]);
        for (const { f, file } of made) assert.deepEqual(a.read(file), f.plain);
    });
});

describe("the list of messages done with", () => {
    it("forgets a conversation's with it, and a deleted message's", async () => {
        const a = account();
        walked(-DAY);
        const f = cloudFile(5000);
        const ids = ["m1", "m2", "m3"];
        for (const id of ids) a.add(id, f, f.plain);
        a.add("m4", f, f.plain, { checksum: null }); // keeps the repair open, and so its list
        await a.run();
        assert.deepEqual([...cacheDb.settledTails([...ids, "m4"])].sort(), ids);
        cacheDb.markMessageRecalled("m1", Date.now(), { reason: "delete-for-me" });
        assert.deepEqual([...cacheDb.settledTails(ids)].sort(), ["m2", "m3"]);
        cacheDb.forgetThread("t1");
        assert.equal(cacheDb.settledTails(ids).size, 0);
    });
});

describe("beside a daemon", () => {
    const quick = { firstDelayMs: 1, retryMs: 5, restMs: 1, room };

    it("waits for a cloud key, then repairs, says so once in numbers, and a second start does nothing", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m-secret", f, f.scrambled);
        const lines = [];
        let asked = 0;
        let stored = null;
        const job = startCloudTailRepair({
            ...quick,
            ownId: a.id,
            log: (l) => lines.push(l),
            loadKey: () => (asked++, stored),
        });
        try {
            await until(() => asked >= 3);
            assert.equal(cacheDb.getSyncState(TAILS_DONE), null);
            assert.deepEqual(a.read(file), f.scrambled);
            stored = { privateKeyPkcs8Base64: PKCS8 };
            await until(() => lines.length > 0);
        } finally {
            job.stop();
        }
        assert.deepEqual(a.read(file), f.plain);
        assert.equal(lines.length, 1);
        assert.match(
            lines[0],
            /1 checked, 1 repaired at their end, 0 already right, 0 that match neither way and stay; done$/,
        );
        assert.doesNotMatch(lines[0], /m-secret|media[\\/]/);

        // Damaged again by hand: a start that looked would repair it.
        writeSealedMedia(file, a.scope, { msgId: "m-secret", att: 0 }, f.scrambled);
        let again = 0;
        const second = startCloudTailRepair({
            ...quick,
            ownId: a.id,
            log: (l) => lines.push(l),
            loadKey: () => (again++, stored),
        });
        await new Promise((r) => setTimeout(r, 100));
        second.stop();
        assert.equal(again, 0);
        assert.equal(lines.length, 1);
        assert.deepEqual(a.read(file), f.scrambled);
    });

    it("asks again only when something changed: another key brings the next pass", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
        const lines = [];
        let stored = {
            savedAt: 1,
            privateKeyPkcs8Base64: other.export({ format: "der", type: "pkcs8" }).toString("base64"),
        };
        const job = startCloudTailRepair({ ...quick, ownId: a.id, log: (l) => lines.push(l), loadKey: () => stored });
        try {
            await until(() => lines.length > 0);
            assert.match(lines[0], /1 need another cloud key/);
            const { passAt } = JSON.parse(cacheDb.getSyncState(TAILS_AT));
            await new Promise((r) => setTimeout(r, 60));
            assert.equal(JSON.parse(cacheDb.getSyncState(TAILS_AT)).passAt, passAt, "no pass without a reason");
            stored = { savedAt: 2, privateKeyPkcs8Base64: PKCS8 };
            await until(isOver);
        } finally {
            job.stop();
        }
        assert.deepEqual(a.read(file), f.plain);
        assert.equal(lines.length, 2);
    });

    it("one file waiting for a key beside one given up: no pass a day for ever", async () => {
        for (const [missing, passes] of [
            [false, 3],
            [true, 8],
        ]) {
            const a = account();
            const f = cloudFile(5000);
            const torn = a.add("m1", f, f.scrambled);
            writeFileSync(torn, readFileSync(torn).subarray(0, 3000));
            a.add("m2", f, f.scrambled);
            if (missing) rmSync(a.add("m3", f, f.scrambled));
            const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
            const privateKeyPkcs8Base64 = other.export({ format: "der", type: "pkcs8" }).toString("base64");
            const first = Date.now();
            let clock = first;
            let asked = 0;
            const job = startCloudTailRepair({
                ...quick,
                ownId: a.id,
                now: () => clock,
                loadKey: () => (asked++, { savedAt: 1, privateKeyPkcs8Base64 }),
            });
            const seen = new Set();
            try {
                for (let day = 0; day < 12; day++) {
                    clock = first + day * DAY;
                    // The look under way may have the old time; the one after it is over when the third begins.
                    const from = asked;
                    await until(() => asked >= from + 3);
                    seen.add(JSON.parse(cacheDb.getSyncState(TAILS_AT)).passAt);
                }
            } finally {
                job.stop();
            }
            assert.equal(seen.size, passes);
            assert.equal(isOver(), false, "the key may still come");
            cacheDb.closeDb();
        }
    });
});
