/**
 * Our own decryptor for transfer-sync-v2 chunks: the same results as the decryption module downloaded with the sync
 * assets, on node:crypto (HKDF-SHA256, SHA-256, ChaCha20, ChaCha20-Poly1305) and ../e2ee/curve.js (X25519, XEdDSA).
 *
 * A session is opened by its METADATA chunk, a protobuf:
 *
 *   1 session_id (32)   2 sealed session key (below)   3 signature (64)   4 the phone's identity key (0x05 || 32)
 *   5 sealed plaintext: nonce (12) || ciphertext || tag (16)   6 version (1)   7 a 64-bit seed
 *
 *   sealed session key = salt (32) || version 0x01 || the phone's ephemeral key (32) || nonce (12) || ciphertext (32)
 *                        || tag (16)
 *
 *   - field 3 is the phone's XEdDSA signature over 0x06 0x03 || seed (u64 LE) || field 2;
 *   - d1, d2 = the first two 64-bit outputs of a ChaCha20 generator seeded from the seed (a PCG32 expansion of the seed
 *     into the 32-byte key, block counter and stream 0);
 *   - ikm = SHA-256(X25519(ek, phone identity) || X25519(ik, phone identity) || X25519(ek, phone ephemeral));
 *   - wrapping key = HKDF-SHA256(ikm, salt 32 zero bytes, info 0x01 || phone identity || our ik public key
 *     || our ek public key || phone ephemeral || d1);
 *   - seed key = ChaCha20-Poly1305 open of the sealed session key, AAD 0x01 || "ZaloTrustedSync";
 *   - session_key = HKDF-SHA256(seed key, salt = the 32-byte salt, info "ZaloSyncKey");
 *   - plaintext = ChaCha20-Poly1305 open of field 5 under session_key, AAD session_id || d2 || 0x01.
 *
 * Its result is the plaintext and the SESSION RECORD, a protobuf {1 session_id, 2 session_key, 3 the seed}, encoded
 * exactly as the downloaded module encodes it, so either side can decrypt the message chunks with the other's record.
 *
 * A MESSAGE chunk is salt (32) || nonce (12) || ciphertext || tag (16), under the key HKDF-SHA256(session_key, salt,
 * "ZaloSyncMsgSecure"), AAD session_id || seed (u64 LE) || 0x01 || salt.
 *
 * Every tag and the signature are checked: a chunk that does not authenticate throws, and the caller decides (the
 * restore retries it on the downloaded module, ./assets.js). Errors name the step, never the bytes.
 *
 * The encrypting side (createMetadataCipher, encryptMessage) is here for known-answer and round-trip tests only.
 */
import crypto from "node:crypto";
import { calculateAgreement, generateKeyPair as curveKeyPair, xeddsaSign, xeddsaVerify } from "../e2ee/curve.js";

const MESSAGE_INFO = Buffer.from("ZaloSyncMsgSecure");
const SESSION_KEY_INFO = Buffer.from("ZaloSyncKey");
const WRAP_AAD = Buffer.concat([Buffer.from([1]), Buffer.from("ZaloTrustedSync")]);
const SIGNATURE_PREFIX = Buffer.from([0x06, 0x03]);
const VERSION = 1;
const SEALED_KEY_LENGTH = 32 + 1 + 32 + 12 + 32 + 16;
const M64 = (1n << 64n) - 1n;

const buf = (x) => (Buffer.isBuffer(x) ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length));

/** A failure of our decryptor: `step` says where, never the bytes. */
export class SyncCipherError extends Error {
    constructor(step) {
        super(`sync decrypt: ${step}`);
        this.name = "SyncCipherError";
        this.step = step;
    }
}

// ---- protobuf, the few shapes used here ----

function readVarint(b, o) {
    let r = 0n;
    let s = 0n;
    for (;;) {
        if (o >= b.length || s > 63n) throw new SyncCipherError("malformed protobuf");
        const x = b[o++];
        r |= BigInt(x & 0x7f) << s;
        s += 7n;
        if (!(x & 0x80)) return [r, o];
    }
}

function varintBytes(v) {
    let n = BigInt.asUintN(64, BigInt(v));
    const out = [];
    do {
        let b = Number(n & 0x7fn);
        n >>= 7n;
        if (n) b |= 0x80;
        out.push(b);
    } while (n);
    return Buffer.from(out);
}

/** Fields of a flat protobuf message: number -> Buffer (length-delimited) or bigint (varint). */
function readFields(bytes) {
    const b = buf(bytes);
    const f = {};
    let o = 0;
    while (o < b.length) {
        let k;
        [k, o] = readVarint(b, o);
        const field = Number(k >> 3n);
        const wire = Number(k & 7n);
        if (wire === 0) [f[field], o] = readVarint(b, o);
        else if (wire === 2) {
            let n;
            [n, o] = readVarint(b, o);
            const end = o + Number(n);
            if (end > b.length) throw new SyncCipherError("malformed protobuf");
            f[field] = b.subarray(o, end);
            o = end;
        } else if (wire === 1) o += 8;
        else if (wire === 5) o += 4;
        else throw new SyncCipherError("malformed protobuf");
    }
    return f;
}

const bytesField = (n, v) => Buffer.concat([varintBytes((n << 3) | 2), varintBytes(v.length), v]);
const varintField = (n, v) => Buffer.concat([varintBytes(n << 3), varintBytes(v)]);

/**
 * Read a session record.
 *
 * @param {Uint8Array} bytes
 * @returns {{sessionId: Buffer, sessionKey: Buffer, seed: bigint}}
 */
export function parseSessionRecord(bytes) {
    const f = readFields(bytes);
    if (!Buffer.isBuffer(f[1]) || !Buffer.isBuffer(f[2]) || f[2].length !== 32)
        throw new SyncCipherError("malformed session record");
    return { sessionId: Buffer.from(f[1]), sessionKey: Buffer.from(f[2]), seed: BigInt.asUintN(64, f[3] ?? 0n) };
}

/**
 * Encode a session record as the downloaded module does (fields 1, 2, 3 in order).
 *
 * @param {{sessionId: Uint8Array, sessionKey: Uint8Array, seed: bigint}} rec
 * @returns {Buffer}
 */
export function encodeSessionRecord(rec) {
    return Buffer.concat([
        bytesField(1, buf(rec.sessionId)),
        bytesField(2, buf(rec.sessionKey)),
        varintField(3, BigInt.asUintN(64, rec.seed)),
    ]);
}

// ---- primitives ----

const u64le = (v) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt.asUintN(64, v));
    return b;
};

const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32));

function open(key, nonce, ciphertext, tag, aad, step) {
    try {
        const d = crypto.createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
        d.setAAD(aad, { plaintextLength: ciphertext.length });
        d.setAuthTag(tag);
        return Buffer.concat([d.update(ciphertext), d.final()]);
    } catch {
        throw new SyncCipherError(`${step} did not authenticate`);
    }
}

function seal(key, nonce, plaintext, aad) {
    const c = crypto.createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    c.setAAD(aad, { plaintextLength: plaintext.length });
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return { ct, tag: c.getAuthTag() };
}

/**
 * The first two 64-bit outputs (as 8 little-endian bytes each) of a ChaCha20 generator seeded from a u64: the seed is
 * expanded to a 32-byte key by PCG32 (multiplier 0x5851f42d4c957f2d, increment 0xa17654e46fbe17f3), then block 0 of
 * ChaCha20 with a zero counter and stream gives the outputs in order.
 *
 * @param {bigint} seed
 * @returns {[Buffer, Buffer]}
 */
export function seededDraws(seed) {
    const key = Buffer.alloc(32);
    let state = BigInt.asUintN(64, seed);
    for (let i = 0; i < 8; i++) {
        state = (state * 0x5851f42d4c957f2dn + 0xa17654e46fbe17f3n) & M64;
        const xs = Number((((state >> 18n) ^ state) >> 27n) & 0xffffffffn) >>> 0;
        const rot = Number(state >> 59n);
        key.writeUInt32LE(((xs >>> rot) | (xs << ((32 - rot) & 31))) >>> 0, 4 * i);
    }
    const block = crypto.createCipheriv("chacha20", key, Buffer.alloc(16)).update(Buffer.alloc(16));
    return [block.subarray(0, 8), block.subarray(8, 16)];
}

const raw = (pub33) => buf(pub33).subarray(1);
const withType = (pub32) => Buffer.concat([Buffer.from([5]), buf(pub32)]);
const publicOf = (priv) => Buffer.from(curveKeyPair(buf(priv)).pubKey);

// ---- the calls a restore makes ----

/**
 * A key pair for a restore: a 33-byte public key (type byte 0x05, then the X25519 key) and the 32-byte private key.
 *
 * @returns {{publicKey: Buffer, privateKey: Buffer}}
 */
export function generateKeyPair() {
    const { pubKey, privKey } = curveKeyPair();
    return { publicKey: Buffer.from(pubKey), privateKey: Buffer.from(privKey) };
}

/** The key material both sides derive for a metadata chunk. */
function sessionKeys({ ikPriv, ekPriv, ikPub, ekPub, phoneIdentity, phoneEphemeral, d1, salt }) {
    const ikm = crypto
        .createHash("sha256")
        .update(calculateAgreement(phoneIdentity, ekPriv))
        .update(calculateAgreement(phoneIdentity, ikPriv))
        .update(calculateAgreement(withType(phoneEphemeral), ekPriv))
        .digest();
    const info = Buffer.concat([
        Buffer.from([VERSION]),
        raw(phoneIdentity),
        raw(ikPub),
        raw(ekPub),
        phoneEphemeral,
        d1,
    ]);
    return hkdf(ikm, salt ?? Buffer.alloc(32), info);
}

/**
 * Decrypt a metadata chunk with this run's identity key pair and the session's ephemeral private key.
 *
 * @param {Uint8Array} chunk
 * @param {Uint8Array} ikPub - 33 bytes
 * @param {Uint8Array} ikPriv - 32 bytes
 * @param {Uint8Array} ekPriv - 32 bytes
 * @returns {{plaintext: Buffer, sessionRecord: Buffer, sessionId: Buffer, senderIdentity: Buffer}}
 * @throws {SyncCipherError} when the chunk is malformed, its signature does not verify or a tag does not authenticate
 */
export function decryptMetadata(chunk, ikPub, ikPriv, ekPriv) {
    const f = readFields(chunk);
    const sessionId = f[1];
    const sealedKey = f[2];
    const signature = f[3];
    const phoneIdentity = f[4];
    const sealedText = f[5];
    if (
        ![sessionId, sealedKey, signature, phoneIdentity, sealedText].every(Buffer.isBuffer) ||
        typeof f[7] !== "bigint"
    )
        throw new SyncCipherError("metadata fields missing");
    if (f[6] !== undefined && f[6] !== BigInt(VERSION)) throw new SyncCipherError("unknown metadata version");
    if (phoneIdentity.length !== 33 || phoneIdentity[0] !== 5) throw new SyncCipherError("bad sender identity key");
    if (sealedKey.length !== SEALED_KEY_LENGTH) throw new SyncCipherError("sealed session key has the wrong length");
    if (sealedKey[32] !== VERSION) throw new SyncCipherError("unknown sealed key version");
    if (sealedText.length < 28) throw new SyncCipherError("sealed plaintext too short");
    const seed = BigInt.asUintN(64, f[7]);
    if (!xeddsaVerify(phoneIdentity, Buffer.concat([SIGNATURE_PREFIX, u64le(seed), sealedKey]), signature))
        throw new SyncCipherError("signature did not verify");

    const [d1, d2] = seededDraws(seed);
    const salt = sealedKey.subarray(0, 32);
    const phoneEphemeral = sealedKey.subarray(33, 65);
    const wrapKey = sessionKeys({
        ikPriv: buf(ikPriv),
        ekPriv: buf(ekPriv),
        ikPub: buf(ikPub),
        ekPub: publicOf(ekPriv),
        phoneIdentity,
        phoneEphemeral,
        d1,
    });
    const seedKey = open(
        wrapKey,
        sealedKey.subarray(65, 77),
        sealedKey.subarray(77, 109),
        sealedKey.subarray(109),
        WRAP_AAD,
        "sealed session key",
    );
    const sessionKey = hkdf(seedKey, salt, SESSION_KEY_INFO);
    const plaintext = open(
        sessionKey,
        sealedText.subarray(0, 12),
        sealedText.subarray(12, sealedText.length - 16),
        sealedText.subarray(sealedText.length - 16),
        Buffer.concat([sessionId, d2, Buffer.from([VERSION])]),
        "metadata plaintext",
    );
    return {
        plaintext,
        sessionRecord: encodeSessionRecord({ sessionId, sessionKey, seed }),
        sessionId: Buffer.from(sessionId),
        senderIdentity: Buffer.from(phoneIdentity),
    };
}

const messageKey = (rec, salt) => hkdf(rec.sessionKey, salt, MESSAGE_INFO);
const messageAad = (rec, salt) => Buffer.concat([rec.sessionId, u64le(rec.seed), Buffer.from([VERSION]), salt]);

/**
 * Decrypt a message chunk with the session record.
 *
 * @param {Uint8Array} chunk
 * @param {Uint8Array} sessionRecord
 * @returns {{plaintext: Buffer}}
 * @throws {SyncCipherError}
 */
export function decryptMessage(chunk, sessionRecord) {
    const c = buf(chunk);
    if (c.length < 60) throw new SyncCipherError("message chunk too short");
    const rec = parseSessionRecord(sessionRecord);
    const salt = c.subarray(0, 32);
    const plaintext = open(
        messageKey(rec, salt),
        c.subarray(32, 44),
        c.subarray(44, c.length - 16),
        c.subarray(c.length - 16),
        messageAad(rec, salt),
        "message chunk",
    );
    return { plaintext };
}

// ---- the encrypting side, for tests ----

/**
 * Encrypt a message chunk (tests and known-answer vectors).
 *
 * @param {Uint8Array} plaintext
 * @param {Uint8Array} sessionRecord
 * @param {(n: number) => Uint8Array} [random]
 * @returns {Buffer}
 */
export function encryptMessage(plaintext, sessionRecord, random = crypto.randomBytes) {
    const rec = parseSessionRecord(sessionRecord);
    const salt = Buffer.from(random(32));
    const nonce = Buffer.from(random(12));
    const { ct, tag } = seal(messageKey(rec, salt), nonce, buf(plaintext), messageAad(rec, salt));
    return Buffer.concat([salt, nonce, ct, tag]);
}

/**
 * Make a metadata chunk as the sending side does (tests and known-answer vectors).
 *
 * @param {object} p
 * @param {Uint8Array} p.plaintext
 * @param {{publicKey: Uint8Array, privateKey: Uint8Array}} p.sender - the sender's identity key pair (33/32 bytes)
 * @param {Uint8Array} p.ikPub - the receiver's identity public key (33 bytes)
 * @param {Uint8Array} p.ekPub - the receiver's ephemeral public key (33 bytes)
 * @param {bigint} [p.seed]
 * @param {(n: number) => Uint8Array} [p.random]
 * @returns {{chunk: Buffer, sessionRecord: Buffer}}
 */
export function createMetadataCipher({ plaintext, sender, ikPub, ekPub, seed, random = crypto.randomBytes }) {
    const s = BigInt.asUintN(64, seed ?? Buffer.from(random(8)).readBigUInt64LE());
    const sessionId = Buffer.from(random(32));
    const salt = Buffer.from(random(32));
    const eph = curveKeyPair(Buffer.from(random(32)));
    const phoneIdentity = buf(sender.publicKey);
    const phoneEphemeral = Buffer.from(eph.pubKey).subarray(1);
    const [d1, d2] = seededDraws(s);
    // The receiver computes X25519(ek, identity), X25519(ik, identity), X25519(ek, ephemeral); the sender gets the same
    // secrets from its own private keys and the receiver's public keys.
    const ikm = crypto
        .createHash("sha256")
        .update(calculateAgreement(ekPub, sender.privateKey))
        .update(calculateAgreement(ikPub, sender.privateKey))
        .update(calculateAgreement(ekPub, eph.privKey))
        .digest();
    const info = Buffer.concat([
        Buffer.from([VERSION]),
        raw(phoneIdentity),
        raw(ikPub),
        raw(ekPub),
        phoneEphemeral,
        d1,
    ]);
    const wrapKey = hkdf(ikm, Buffer.alloc(32), info);
    const seedKey = Buffer.from(random(32));
    const nonce1 = Buffer.from(random(12));
    const wrapped = seal(wrapKey, nonce1, seedKey, WRAP_AAD);
    const sealedKey = Buffer.concat([salt, Buffer.from([VERSION]), phoneEphemeral, nonce1, wrapped.ct, wrapped.tag]);
    const sessionKey = hkdf(seedKey, salt, SESSION_KEY_INFO);
    const nonce2 = Buffer.from(random(12));
    const sealed = seal(sessionKey, nonce2, buf(plaintext), Buffer.concat([sessionId, d2, Buffer.from([VERSION])]));
    const signature = xeddsaSign(sender.privateKey, Buffer.concat([SIGNATURE_PREFIX, u64le(s), sealedKey]), (n) =>
        Buffer.from(random(n)),
    );
    const chunk = Buffer.concat([
        bytesField(1, sessionId),
        bytesField(2, sealedKey),
        bytesField(3, Buffer.from(signature)),
        bytesField(4, phoneIdentity),
        bytesField(5, Buffer.concat([nonce2, sealed.ct, sealed.tag])),
        varintField(6, VERSION),
        varintField(7, s),
    ]);
    return { chunk, sessionRecord: encodeSessionRecord({ sessionId, sessionKey, seed: s }) };
}
