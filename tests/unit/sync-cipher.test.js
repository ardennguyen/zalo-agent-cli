/**
 * Our own transfer-sync-v2 decryptor (src/zalo/transfer-sync/sync-cipher.js) and how a restore uses it
 * (src/zalo/transfer-sync/assets.js `ownDecryptorFirst`, decode.js counting).
 *
 * - Known-answer vectors (tests/fixtures/sync-cipher-kat.json): a metadata chunk and a message chunk made by the
 *   downloaded decryption module's encrypting side from TEST keys only (each private key is the SHA-256 of its label
 *   below) and test plaintexts; ours must give the same plaintexts and the same session record, byte for byte.
 * - Round trips through our own encrypting side, and a flip of any one byte refused (signature or tag).
 * - The fallback: a chunk ours refuses goes to the downloaded module, for that chunk only; each result says which
 *   side answered, and a batch counts them.
 * - When a copy of the downloaded module sits in the gitignored `agent/work/transfer-sync-v2/vendor/` (or
 *   `ZALO_SYNC_VENDOR_DIR`), it decrypts what ours encrypts and the reverse; without it those tests are skipped.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { generateKeyPair as curveKeyPair } from "../../src/zalo/e2ee/curve.js";
import {
    SyncCipherError,
    createMetadataCipher,
    decryptMessage,
    decryptMetadata,
    encodeSessionRecord,
    encryptMessage,
    generateKeyPair,
    parseSessionRecord,
} from "../../src/zalo/transfer-sync/sync-cipher.js";
import { ownDecryptorFirst } from "../../src/zalo/transfer-sync/assets.js";
import { decodeBatch, decodeChunk } from "../../src/zalo/transfer-sync/decode.js";
import { loadOwnZproto } from "../../src/zalo/transfer-sync/zproto-loader.js";

const FIXTURE = fileURLToPath(new URL("../fixtures/sync-cipher-kat.json", import.meta.url));
const kat = JSON.parse(readFileSync(FIXTURE, "utf8"));
const b64 = (s) => Buffer.from(s, "base64");

/** A test key pair from its label: the private key is the SHA-256 of the label (clamped). */
function testPair(label) {
    const k = curveKeyPair(crypto.createHash("sha256").update(label).digest());
    return { publicKey: Buffer.from(k.pubKey), privateKey: Buffer.from(k.privKey) };
}
const sender = testPair(kat.keyLabels.sender);
const ik = testPair(kat.keyLabels.ik);
const ek = testPair(kat.keyLabels.ek);

/** A length-prefixed batch of chunks. */
const batch = (...chunks) =>
    Buffer.concat(
        chunks.flatMap((c) => {
            const n = Buffer.alloc(4);
            n.writeUInt32LE(c.length);
            return [n, c];
        }),
    );

before(() => assertSandboxed(CONFIG_DIR));

describe("known-answer vectors from the downloaded module's encrypting side (test keys only)", () => {
    it("the metadata chunk gives its plaintext and the module's session record", () => {
        const out = decryptMetadata(b64(kat.metadata.chunk), ik.publicKey, ik.privateKey, ek.privateKey);
        assert.equal(out.plaintext.toString(), kat.metadata.plaintext);
        assert.deepStrictEqual(out.sessionRecord, b64(kat.metadata.sessionRecord));
        assert.deepStrictEqual(out.senderIdentity, sender.publicKey);
    });

    it("the message chunk gives its plaintext with that record", () => {
        const out = decryptMessage(b64(kat.message.chunk), b64(kat.metadata.sessionRecord));
        assert.equal(out.plaintext.toString(), kat.message.plaintext);
        assert.equal(b64(kat.message.chunk).length - out.plaintext.length, 60);
    });

    it("another receiver's keys cannot open the metadata chunk", () => {
        const other = testPair("someone else");
        assert.throws(
            () => decryptMetadata(b64(kat.metadata.chunk), ik.publicKey, ik.privateKey, other.privateKey),
            (e) => e instanceof SyncCipherError && /sealed session key did not authenticate/.test(e.message),
        );
    });

    it("the session record encodes back to the same bytes", () => {
        const rec = b64(kat.metadata.sessionRecord);
        assert.deepStrictEqual(encodeSessionRecord(parseSessionRecord(rec)), rec);
    });
});

describe("round trips and tampering", () => {
    const plaintext = Buffer.from("a test plaintext, nothing real");
    const made = createMetadataCipher({
        plaintext,
        sender,
        ikPub: ik.publicKey,
        ekPub: ek.publicKey,
        seed: 2n ** 63n + 7n,
    });

    it("our metadata chunk opens, with the record our encrypting side made", () => {
        const out = decryptMetadata(made.chunk, ik.publicKey, ik.privateKey, ek.privateKey);
        assert.deepStrictEqual(out.plaintext, plaintext);
        assert.deepStrictEqual(out.sessionRecord, made.sessionRecord);
        assert.equal(parseSessionRecord(out.sessionRecord).seed, 2n ** 63n + 7n);
    });

    it("a message chunk opens with the record, and not with another session's", () => {
        const text = crypto.randomBytes(500);
        const chunk = encryptMessage(text, made.sessionRecord);
        assert.deepStrictEqual(decryptMessage(chunk, made.sessionRecord).plaintext, text);
        const other = createMetadataCipher({ plaintext, sender, ikPub: ik.publicKey, ekPub: ek.publicKey });
        assert.throws(() => decryptMessage(chunk, other.sessionRecord), /message chunk did not authenticate/);
    });

    it("any one flipped byte of a metadata chunk is refused", () => {
        const c = b64(kat.metadata.chunk);
        let refused = 0;
        for (let i = 0; i < c.length; i++) {
            const t = Buffer.from(c);
            t[i] ^= 0x01;
            try {
                decryptMetadata(t, ik.publicKey, ik.privateKey, ek.privateKey);
            } catch (e) {
                assert.ok(e instanceof SyncCipherError, `byte ${i}: ${e.message}`);
                refused++;
            }
        }
        assert.equal(refused, c.length);
    });

    it("any one flipped byte of a message chunk is refused", () => {
        const c = b64(kat.message.chunk);
        const rec = b64(kat.metadata.sessionRecord);
        for (let i = 0; i < c.length; i++) {
            const t = Buffer.from(c);
            t[i] ^= 0x80;
            assert.throws(() => decryptMessage(t, rec), SyncCipherError, `byte ${i}`);
        }
    });

    it("a truncated chunk and a malformed record are refused by name", () => {
        assert.throws(() => decryptMessage(Buffer.alloc(59), b64(kat.metadata.sessionRecord)), /too short/);
        assert.throws(() => decryptMessage(b64(kat.message.chunk), Buffer.from([0x0a, 0x05])), /malformed/);
        assert.throws(
            () => decryptMetadata(Buffer.from([0x08, 0x01]), ik.publicKey, ik.privateKey, ek.privateKey),
            /missing/,
        );
    });

    it("key pairs are a 0x05-typed 33-byte public key and a 32-byte private key that agree", () => {
        const a = generateKeyPair();
        assert.deepStrictEqual([a.publicKey.length, a.publicKey[0], a.privateKey.length], [33, 5, 32]);
        assert.deepStrictEqual(Buffer.from(curveKeyPair(a.privateKey).pubKey), a.publicKey);
    });
});

describe("our decryptor first, the downloaded module for a chunk it refuses", () => {
    const rec = b64(kat.metadata.sessionRecord);
    const good = b64(kat.message.chunk);
    const fallback = (calls) => ({
        generateKeyPair: () => ({ publicKey: Buffer.alloc(33), privateKey: Buffer.alloc(32) }),
        decryptMetadata: () => {
            throw new Error("not used");
        },
        decryptMessage: (chunk) => {
            calls.push(chunk.length);
            if (chunk.length === 7) throw new Error("the fallback refuses it too");
            return { plaintext: Buffer.from("from the fallback") };
        },
    });

    it("ours answers a good chunk, the fallback is not called", () => {
        const calls = [];
        const z = ownDecryptorFirst(fallback(calls));
        const out = z.decryptMessage(good, rec);
        assert.equal(out.plaintext.toString(), kat.message.plaintext);
        assert.equal(out.path, "own");
        assert.deepStrictEqual(calls, []);
    });

    it("a chunk ours refuses goes to the fallback, for that chunk only", () => {
        const calls = [];
        const z = ownDecryptorFirst(fallback(calls));
        const bad = Buffer.alloc(100, 1);
        const out = z.decryptMessage(bad, rec);
        assert.equal(out.plaintext.toString(), "from the fallback");
        assert.equal(out.path, "fallback");
        assert.equal(z.decryptMessage(good, rec).path, "own");
        assert.deepStrictEqual(calls, [100]);
    });

    it("both refuse: the fallback's error; no fallback: ours", () => {
        assert.throws(() => ownDecryptorFirst(fallback([])).decryptMessage(Buffer.alloc(7), rec), /refuses it too/);
        assert.throws(() => ownDecryptorFirst(null).decryptMessage(Buffer.alloc(7), rec), SyncCipherError);
    });

    it("key pairs are ours", () => {
        const pair = ownDecryptorFirst(fallback([])).generateKeyPair();
        assert.notDeepStrictEqual(pair.publicKey, Buffer.alloc(33));
        assert.equal(pair.publicKey[0], 5);
    });

    it("a batch counts which side decrypted its chunks", () => {
        const z = ownDecryptorFirst(fallback([]));
        const pass = { SyncChunk: { deserializeBinary: (b) => ({ toObject: () => ({ length: b.length }) }) } };
        const codecs = { zproto: z, M: pass, C: pass };
        const out = decodeBatch(
            batch(good, Buffer.alloc(100, 1), good),
            { batchType: 1, keys: {}, sessionRecord: rec },
            codecs,
            "M",
        );
        assert.deepStrictEqual(out.stats.decrypt, { own: 2, fallback: 1 });
        assert.equal(out.stats.failed, 0);
        assert.equal(decodeChunk(good, { batchType: 1, keys: {}, sessionRecord: rec }, codecs, "M").path, "own");
    });

    it("codecs that do not say add no counts", () => {
        const plain = { decryptMessage: () => ({ plaintext: Buffer.from("x") }) };
        const pass = { SyncChunk: { deserializeBinary: () => ({ toObject: () => ({}) }) } };
        const out = decodeBatch(
            batch(good),
            { batchType: 1, keys: {}, sessionRecord: rec },
            { zproto: plain, M: pass },
            "M",
        );
        assert.deepStrictEqual(out.stats, { chunks: 1, failed: 0, firstError: null });
    });
});

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const VENDOR = process.env.ZALO_SYNC_VENDOR_DIR || join(REPO, "agent", "work", "transfer-sync-v2", "vendor");
const HAVE_WASM = existsSync(join(VENDOR, "libzproto_bg.wasm"));
const NO_COPY = "no copy of the downloaded module in agent/work (gitignored) or ZALO_SYNC_VENDOR_DIR";

describe("against the downloaded module, when a copy is at hand", { skip: HAVE_WASM ? false : NO_COPY }, () => {
    let wasm;
    before(async () => {
        const own = await loadOwnZproto(readFileSync(join(VENDOR, "libzproto_bg.wasm")));
        assert.equal(own.ok, true, own.reason);
        wasm = own.zproto;
    });

    it("it decrypts the known-answer chunks as ours does", () => {
        const m = wasm.decryptMetadata(b64(kat.metadata.chunk), ik.publicKey, ik.privateKey, ek.privateKey);
        assert.equal(m.plaintext.toString(), kat.metadata.plaintext);
        assert.deepStrictEqual(Buffer.from(m.sessionRecord), b64(kat.metadata.sessionRecord));
        assert.equal(
            wasm.decryptMessage(b64(kat.message.chunk), m.sessionRecord).plaintext.toString(),
            kat.message.plaintext,
        );
    });

    it("it decrypts what our encrypting side makes, and accepts our record", () => {
        for (let i = 0; i < 5; i++) {
            const plaintext = crypto.randomBytes(20 + i * 50);
            const made = createMetadataCipher({ plaintext, sender, ikPub: ik.publicKey, ekPub: ek.publicKey });
            const m = wasm.decryptMetadata(made.chunk, ik.publicKey, ik.privateKey, ek.privateKey);
            assert.deepStrictEqual(Buffer.from(m.plaintext), plaintext);
            assert.deepStrictEqual(Buffer.from(m.sessionRecord), made.sessionRecord);
            const text = crypto.randomBytes(300);
            assert.deepStrictEqual(
                Buffer.from(
                    wasm.decryptMessage(encryptMessage(text, made.sessionRecord), made.sessionRecord).plaintext,
                ),
                text,
            );
        }
    });

    it("ours opens a session made with the module's key pairs", () => {
        const wik = wasm.generateKeyPair();
        const wek = wasm.generateKeyPair();
        const plaintext = Buffer.from("test");
        const made = createMetadataCipher({ plaintext, sender, ikPub: wik.publicKey, ekPub: wek.publicKey });
        const out = decryptMetadata(made.chunk, wik.publicKey, wik.privateKey, wek.privateKey);
        assert.deepStrictEqual(out.plaintext, plaintext);
        const m = wasm.decryptMetadata(made.chunk, wik.publicKey, wik.privateKey, wek.privateKey);
        assert.deepStrictEqual(Buffer.from(m.sessionRecord), out.sessionRecord);
    });
});
