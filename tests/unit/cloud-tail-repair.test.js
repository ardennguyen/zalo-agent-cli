/**
 * The one-time repair of the files an engine before 4.1.0 fetched from zCloud and scrambled at their end
 * (src/core/cloud-tail-repair.js, `replaceMediaEndSteps` in src/core/keystore/media-seal.js).
 *
 * Every file, key and id is made here. `scrambled` is the old routine itself (the cipher over every block, the short last
 * one too), run over a blob encrypted as Zalo does it, so the damage is the real one and not the repair run backwards.
 *
 * Red if a scrambled file does not come back to its very bytes, if any file without proof changes by a byte, if a crash
 * leaves no readable copy, if it is marked done without a key, or if a second start works again.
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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import * as cacheDb from "../../src/core/db.js";
import { TAILS_AT, TAILS_DONE, repairCloudTails, startCloudTailRepair } from "../../src/core/cloud-tail-repair.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import {
    openMedia,
    readMediaFile,
    readMediaHeader,
    replaceMediaEndSteps,
    writeSealedMedia,
} from "../../src/core/keystore/media-seal.js";
import { decryptCloudBlob } from "../../src/zalo/zcloud-e2ee.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const BLOCK = 4096;
const md5 = (b) => createHash("md5").update(b).digest("hex");
const room = () => ({ ok: true, reason: null });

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
    const a = { id, dir, scope };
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
        if (listed) {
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
        }
        return file;
    };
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
        const { finished, counts } = await a.run();
        assert.equal(finished, true);
        assert.deepEqual(counts, { checked: 5, repaired: 5, right: 0, noChecksum: 0, noMatch: 0, failed: 0 });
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
        const { counts } = await a.run();
        assert.deepEqual([counts.checked, counts.right, counts.repaired], [3, 1, 2]);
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
        const { finished, counts } = await a.run();
        assert.equal(finished, true);
        assert.deepEqual(counts, { checked: 5, repaired: 0, right: 1, noChecksum: 2, noMatch: 2, failed: 0 });
        files.forEach((x, i) => assert.deepEqual(readFileSync(x), was[i], `file ${i + 1}`));
    });

    it("one whose key this account's cloud key does not open", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const { privateKey: another } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const was = readFileSync(file);
        const { counts } = await a.run({ privateKey: another });
        assert.equal(counts.noMatch, 1);
        assert.deepEqual(readFileSync(file), was);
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
            const steps = replaceMediaEndSteps(file, a.scope, change(f));
            for (let i = 0; i < chunks; i++) assert.equal(steps.next().done, false);
            // Left as a dead process leaves it: the unfinished copy is on the disk.
            assert.ok(existsSync(`${file}.sealing`));
            const torn = readFileSync(`${file}.sealing`);
            assert.deepEqual(a.read(file), f.scrambled);
            steps.return();
            writeFileSync(`${file}.sealing`, torn);
        }
        assert.equal((await a.run()).counts.repaired, 1);
        assert.deepEqual(a.read(file), f.plain);
        assert.equal(existsSync(`${file}.sealing`), false);
    });

    it("a reader that had the file open reads the old one to its end", () => {
        if (process.platform === "win32") return; // a file open there is not replaced: the repair tries again
        const a = account();
        const f = cloudFile(65536 + 100);
        const file = a.add("m1", f, f.scrambled);
        const reader = openMedia(file, a.scope);
        for (const steps = replaceMediaEndSteps(file, a.scope, change(f)); !steps.next().done;);
        assert.deepEqual(reader.read(), f.scrambled);
        reader.close();
        assert.deepEqual(a.read(file), f.plain);
    });

    it("a file removed or replaced during the work is left as it is then, never brought back", () => {
        const a = account();
        const f = cloudFile(65536 + 100);
        const file = a.add("m1", f, f.scrambled);
        const through = (meanwhile) => {
            const steps = replaceMediaEndSteps(file, a.scope, change(f));
            steps.next();
            meanwhile();
            for (;;) {
                const r = steps.next();
                if (r.done) return r.value;
            }
        };
        const replaced = randomBytes(300);
        assert.equal(
            through(() => writeSealedMedia(file, a.scope, { msgId: "m1", att: 0 }, replaced)),
            "changed",
        );
        assert.deepEqual(a.read(file), replaced);
        writeSealedMedia(file, a.scope, { msgId: "m1", att: 0 }, f.scrambled);
        assert.equal(
            through(() => rmSync(file)),
            "changed",
        );
        assert.equal(existsSync(file), false);
        assert.equal(existsSync(`${file}.sealing`), false);
    });

    it("an end that does not make the file expected is never put in", () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const was = readFileSync(file);
        const steps = replaceMediaEndSteps(file, a.scope, { ...change(f), md5: md5("another") });
        assert.throws(() => {
            while (!steps.next().done);
        }, /does not make the file expected/);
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
        assert.deepEqual([second.finished, second.counts.checked, second.counts.repaired], [true, 3, 3]);
        for (const { f, file } of made) assert.deepEqual(a.read(file), f.plain);
    });

    it("a file that could not be written leaves the pass undone, at most three times", async () => {
        const a = account();
        const f = cloudFile(5000);
        const file = a.add("m1", f, f.scrambled);
        const full = () => ({ ok: false, reason: "disk", message: "full" });
        for (let i = 0; i < 2; i++) {
            assert.equal((await a.run({ room: full })).counts.failed, 1);
            assert.equal(cacheDb.getSyncState(TAILS_DONE), null);
        }
        assert.equal((await a.run({ room: full })).counts.failed, 1);
        assert.equal(cacheDb.getSyncState(TAILS_DONE), "1");
        assert.deepEqual(a.read(file), f.scrambled);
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
        assert.match(lines[0], /1 checked, 1 repaired at their end, 0 already right, 0 without proof .* 0 failed/);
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
});
