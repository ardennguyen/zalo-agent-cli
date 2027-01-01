/**
 * The media container (at-rest phase 2): every downloaded attachment is stored as a chunked AES-256-GCM container,
 * readable at any byte range without decrypting the rest, and re-keyed by rewriting a few dozen bytes.
 *
 *     "ZACMEDIA" | version u8 | static length u32be | static header (JSON, UTF-8)
 *                | key slot 0 | key slot 1                         each: kid (16 bytes, ASCII) | wrapped DEK (60)
 *                | chunk 0 | chunk 1 | …                           each: AES-256-GCM(DEK, plaintext ≤ 64 KiB) | tag (16)
 *
 * - The static header names the file: `acct` (the account), `msgId` (the message it belongs to, or null for a file
 *   migrated without one), `att` (attachment index), `thumb`, `mime`, `ext`, `size` (plaintext bytes), `chunk` (65536)
 *   and a random `salt`. Its SHA-256 (over everything before the slots) is bound into every chunk and every key wrap,
 *   so an edited header, or a chunk moved to another file, does not open.
 * - The DEK is random per file and is wrapped (AES-256-GCM, 12-byte nonce | 32-byte key | tag = 60 bytes) under the
 *   account's media key, `getDataKey(ownId, "media")`, whose id is the slot's `kid`. A rekey writes the new wrap into
 *   the slot it did not open the DEK from (one positioned write + fsync), so a crash during it leaves the old slot
 *   valid: the gigabytes are never re-encrypted.
 * - Chunk `i` uses nonce `0^4 ‖ u64be(i)` (the DEK is unique per file) and AAD `SHA256(static) ‖ u64be(i) ‖ final`.
 *   A reordered, dropped or appended chunk fails, and so does a file cut at a chunk boundary (the size and the final
 *   flag disagree).
 *
 * File names never change: the first 8 bytes tell a sealed file from a plaintext one (written by 2.x), which is
 * still read, and sealed in place on the way ({@link sealMediaFileInPlace}: written beside, verified, swapped, the
 * plaintext overwritten with zeros and removed; a crash at any step leaves one readable copy).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
    closeSync,
    existsSync,
    fstatSync,
    fsyncSync,
    futimesSync,
    mkdirSync,
    openSync,
    readSync,
    renameSync,
    rmSync,
    statSync,
    writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { writeFileAtomic } from "../../zalo/kernel/atomic-file.js";
import { KeystoreError, SealError } from "./container.js";
import { deriveDataKey, scopeOfDir } from "./keyring.js";

/** The first bytes of every sealed media file. */
export const MEDIA_MAGIC = Buffer.from("ZACMEDIA", "ascii");
/** The container's format version. */
export const MEDIA_VERSION = 1;
/** Plaintext bytes per chunk. */
export const MEDIA_CHUNK = 65536;
/** The data-key purpose media is sealed under. */
export const MEDIA_PURPOSE = "media";

const TAG = 16;
const NONCE = 12;
const KID = 16;
const WRAPPED = NONCE + 32 + TAG;
const SLOT = KID + WRAPPED;
const PREFIX = MEDIA_MAGIC.length + 1 + 4;
const MAX_STATIC = 64 * 1024;
const EMPTY_KID = Buffer.alloc(KID);

/** Suffixes of an in-place seal that stopped part way (see {@link recoverMediaFile}). */
const SEALING = ".sealing";
const PLAINTEXT_OLD = ".plaintext-old";
/** Suffix of the copy {@link copyWithNewEnd} makes: another one, since every reader removes the `.sealing` of its file. */
const REPAIRING = ".repairing";
/** A copy nobody has written to for this long is of a process that died. */
const REPAIR_COPY_MS = 86_400_000;

const asScope = (s) =>
    typeof s === "string" ? scopeOfDir(resolve(s)) : { id: String(s.id), dir: resolve(String(s.dir)) };

const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return b;
};

/** Number of chunks for a plaintext size (an empty file still has one, final, chunk). */
const chunkCount = (size) => Math.max(1, Math.ceil(size / MEDIA_CHUNK));

/**
 * Whether bytes start like a sealed media file.
 *
 * @param {Buffer|Uint8Array|null|undefined} bytes
 * @returns {boolean}
 */
export function isSealedMedia(bytes) {
    return Boolean(bytes && bytes.length >= MEDIA_MAGIC.length && MEDIA_MAGIC.equals(bytes.subarray(0, 8)));
}

/**
 * What a media file is on disk, from its first 8 bytes (no key needed).
 *
 * @param {string} file
 * @returns {"absent"|"sealed"|"plaintext"}
 */
export function mediaFileState(file) {
    let fd;
    try {
        fd = openSync(file, "r");
    } catch (e) {
        if (e.code === "ENOENT" || e.code === "EISDIR") return "absent";
        throw e;
    }
    try {
        const head = Buffer.alloc(MEDIA_MAGIC.length);
        const n = readSync(fd, head, 0, head.length, 0);
        return n === head.length && head.equals(MEDIA_MAGIC) ? "sealed" : "plaintext";
    } finally {
        closeSync(fd);
    }
}

/** Read exactly `len` bytes at `pos`, or fewer at the end of the file. */
function readAt(fd, len, pos) {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
        const n = readSync(fd, buf, got, len - got, pos + got);
        if (n === 0) break;
        got += n;
    }
    return got === len ? buf : buf.subarray(0, got);
}

/** {@link readAt} with async calls. */
async function readAtAsync(handle, len, pos) {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
        const { bytesRead } = await handle.read(buf, got, len - got, pos + got);
        if (bytesRead === 0) break;
        got += bytesRead;
    }
    return buf.subarray(0, got);
}

const cutShort = () => new SealError("a sealed media file is cut short", "BAD_HEADER");
const damaged = () => new SealError("a sealed media header is damaged", "BAD_HEADER");

/**
 * Check a sealed file's first bytes: the magic, the version and the length of the static header that follows.
 *
 * @param {Buffer} prefix - the file's first PREFIX bytes (fewer when it is shorter)
 * @returns {number} the static header's length
 * @throws {SealError} `NOT_SEALED`, `BAD_VERSION`, `BAD_HEADER`
 */
function staticLength(prefix) {
    if (!isSealedMedia(prefix)) throw new SealError("not a sealed media file", "NOT_SEALED");
    if (prefix.length < PREFIX) throw cutShort();
    if (prefix[8] !== MEDIA_VERSION) {
        throw new SealError(`sealed media version ${prefix[8]} is not one this release reads`, "BAD_VERSION");
    }
    const len = prefix.readUInt32BE(9);
    if (len < 2 || len > MAX_STATIC) throw damaged();
    return len;
}

/**
 * Check and parse the rest of a header: every reader, with sync or async calls, takes a file for sealed by this alone.
 *
 * @param {Buffer} prefix - checked by {@link staticLength}
 * @param {Buffer} rest - the static header and the two key slots, as many bytes as the file has
 * @returns {{meta: object, staticHash: Buffer, slots: Array<{kid: string|null, wrapped: Buffer}>, slotsOffset: number,
 *   dataOffset: number}}
 * @throws {SealError} `BAD_HEADER`
 */
function parseHeader(prefix, rest) {
    const staticLen = staticLength(prefix);
    if (rest.length < staticLen + 2 * SLOT) throw cutShort();
    const json = rest.subarray(0, staticLen);
    let meta;
    try {
        meta = JSON.parse(json.toString("utf8"));
    } catch {
        throw damaged();
    }
    if (!meta || typeof meta !== "object" || !Number.isSafeInteger(meta.size) || meta.size < 0) throw damaged();
    if (meta.chunk !== MEDIA_CHUNK) throw damaged();
    const staticHash = createHash("sha256").update(prefix).update(json).digest();
    const slots = [0, 1].map((i) => {
        const s = rest.subarray(staticLen + i * SLOT, staticLen + (i + 1) * SLOT);
        const kid = s.subarray(0, KID);
        return { kid: kid.equals(EMPTY_KID) ? null : kid.toString("latin1"), wrapped: Buffer.from(s.subarray(KID)) };
    });
    return { meta, staticHash, slots, slotsOffset: PREFIX + staticLen, dataOffset: PREFIX + staticLen + 2 * SLOT };
}

/**
 * Parse a sealed file's header from an open descriptor (no key needed).
 *
 * @param {number} fd
 * @returns {ReturnType<typeof parseHeader>}
 * @throws {SealError} `NOT_SEALED`, `BAD_VERSION`, `BAD_HEADER`
 */
function headerOf(fd) {
    const prefix = readAt(fd, PREFIX, 0);
    return parseHeader(prefix, readAt(fd, staticLength(prefix) + 2 * SLOT, PREFIX));
}

/**
 * A sealed file's header, without a key: its static fields (account, message, size, mime) and its key slots' ids.
 *
 * @param {string} file
 * @returns {{meta: object, kids: Array<string|null>, dataOffset: number}}
 * @throws {SealError}
 */
export function readMediaHeader(file) {
    const fd = openSync(file, "r");
    try {
        const h = headerOf(fd);
        return { meta: h.meta, kids: h.slots.map((s) => s.kid), dataOffset: h.dataOffset };
    } finally {
        closeSync(fd);
    }
}

/**
 * What a sealed file's header says, read with async calls and without a key (a daemon asks it of every file in a folder
 * several accounts share).
 *
 * @param {string} file
 * @returns {Promise<object|null>} null: not sealed, or damaged
 */
export async function mediaFileMeta(file) {
    const handle = await open(file, "r");
    const read = (len, pos) => readAtAsync(handle, len, pos);
    try {
        // One read holds the whole header of nearly every file: it is asked of each file in a shared folder.
        const head = await read(4096, 0);
        const prefix = head.subarray(0, PREFIX);
        const need = staticLength(prefix) + 2 * SLOT;
        const rest = head.length >= PREFIX + need ? head.subarray(PREFIX, PREFIX + need) : await read(need, PREFIX);
        return parseHeader(prefix, rest).meta;
    } catch {
        return null;
    } finally {
        await handle.close();
    }
}

/**
 * The account a sealed file names ({@link mediaFileMeta}).
 *
 * @param {string} file
 * @returns {Promise<string|null>} null: not sealed, damaged, or it names none
 */
export async function mediaFileAccount(file) {
    const acct = (await mediaFileMeta(file))?.acct;
    return acct === undefined || acct === null ? null : String(acct);
}

const wrapAad = (staticHash, kid) => Buffer.concat([Buffer.from("zacmedia/dek\0"), staticHash, Buffer.from(kid)]);

function wrapDek(kek, dek, staticHash, kid) {
    const nonce = randomBytes(NONCE);
    const c = createCipheriv("aes-256-gcm", kek, nonce);
    c.setAAD(wrapAad(staticHash, kid));
    const body = Buffer.concat([c.update(dek), c.final()]);
    return Buffer.concat([nonce, body, c.getAuthTag()]);
}

function unwrapDek(kek, wrapped, staticHash, kid) {
    try {
        const d = createDecipheriv("aes-256-gcm", kek, wrapped.subarray(0, NONCE));
        d.setAAD(wrapAad(staticHash, kid));
        d.setAuthTag(wrapped.subarray(WRAPPED - TAG));
        return Buffer.concat([d.update(wrapped.subarray(NONCE, WRAPPED - TAG)), d.final()]);
    } catch {
        return null;
    }
}

function slotBytes(kid, wrapped) {
    const kidBuf = Buffer.alloc(KID);
    kidBuf.write(kid, "latin1");
    return Buffer.concat([kidBuf, wrapped]);
}

/** The account's current media key (read from the keyring each time: a rekey changes it). */
function mediaKey(scope) {
    return deriveDataKey(scope, MEDIA_PURPOSE);
}

/**
 * The media key of one key id. A key id's key never changes, so a caller that opens many files (a rekey, a
 * migration) passes a Map to keep the derived keys for the length of its run; nothing is cached otherwise.
 *
 * @param {{id: string, dir: string}} scope
 * @param {string} kid
 * @param {Map<string, Buffer>} [keys]
 * @returns {Buffer}
 */
function kekFor(scope, kid, keys) {
    const k = `${kid}@${scope.dir}`;
    let kek = keys?.get(k);
    if (!kek) {
        kek = deriveDataKey(scope, MEDIA_PURPOSE, { keyId: kid }).key;
        keys?.set(k, kek);
    }
    return kek;
}

/**
 * Open the DEK of a file from whichever slot a key of the account opens (`prefer`'s slot first).
 *
 * @param {{id: string, dir: string}} scope
 * @param {object} h - {@link headerOf}
 * @param {{keys?: Map<string, Buffer>, prefer?: string}} [opts]
 * @returns {{dek: Buffer, slot: number, kid: string}}
 */
function openDek(scope, h, { keys, prefer } = {}) {
    const order = [...h.slots.entries()].sort(([, a], [, b]) => (b.kid === prefer) - (a.kid === prefer));
    for (const [i, s] of order) {
        if (!s.kid) continue;
        let kek;
        try {
            kek = kekFor(scope, s.kid, keys);
        } catch (e) {
            if (e instanceof KeystoreError && e.code !== "WRONG_KEY") throw e;
            continue; // a key this keyring no longer has
        }
        const dek = unwrapDek(kek, s.wrapped, h.staticHash, s.kid);
        if (dek) return { dek, slot: i, kid: s.kid };
    }
    throw new SealError(
        "a sealed media file does not open with any key of this account (another keyring, or the header was edited)",
        "AUTH_FAILED",
    );
}

const chunkAad = (staticHash, i, final) => Buffer.concat([staticHash, u64(i), Buffer.from([final ? 1 : 0])]);
const chunkNonce = (i) => Buffer.concat([Buffer.alloc(4), u64(i)]);

function encryptChunk(dek, staticHash, i, final, plain) {
    const c = createCipheriv("aes-256-gcm", dek, chunkNonce(i));
    c.setAAD(chunkAad(staticHash, i, final));
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function decryptChunk(dek, staticHash, i, final, sealed) {
    if (sealed.length < TAG) throw new SealError("a sealed media file is cut short", "TRUNCATED");
    try {
        const d = createDecipheriv("aes-256-gcm", dek, chunkNonce(i));
        d.setAAD(chunkAad(staticHash, i, final));
        d.setAuthTag(sealed.subarray(sealed.length - TAG));
        return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
    } catch {
        throw new SealError(`a sealed media file failed authentication at chunk ${i}`, "AUTH_FAILED");
    }
}

/**
 * A new header for a file of `size` plaintext bytes: its bytes, its DEK and the hash the chunks are bound to.
 *
 * @param {{id: string, dir: string}} scope
 * @param {object} meta - msgId, att, thumb, hd, mime, ext, and `mimeFrom`/`animated`/`videoCodec`/`audioCodec` when the
 *   type was read from the bytes
 * @param {number} size
 */
function newHeader(scope, meta, size) {
    const fields = {
        acct: scope.id,
        msgId: meta.msgId === null || meta.msgId === undefined ? null : String(meta.msgId),
        att: Number.isInteger(meta.att) ? meta.att : 0,
        thumb: Boolean(meta.thumb),
        // The second copy of a photo (../photo-copies.js).
        ...(meta.hd ? { hd: true } : {}),
        mime: meta.mime ? String(meta.mime) : null,
        ext: meta.ext ? String(meta.ext) : null,
        // `mimeFrom: "bytes"`: `mime` was read from the file's own bytes (src/core/media-type.js), not declared by a
        // server; then the codecs found and whether it moves are kept too, so a reader needs no key to know the type.
        ...(meta.mimeFrom === "bytes" ? { mimeFrom: "bytes" } : {}),
        ...(meta.mimeFrom === "bytes" && meta.animated ? { animated: true } : {}),
        ...(meta.mimeFrom === "bytes" && meta.videoCodec ? { videoCodec: String(meta.videoCodec) } : {}),
        ...(meta.mimeFrom === "bytes" && meta.audioCodec ? { audioCodec: String(meta.audioCodec) } : {}),
        size,
        chunk: MEDIA_CHUNK,
        salt: randomBytes(16).toString("base64"),
    };
    const json = Buffer.from(JSON.stringify(fields), "utf8");
    const prefix = Buffer.alloc(PREFIX);
    MEDIA_MAGIC.copy(prefix, 0);
    prefix[8] = MEDIA_VERSION;
    prefix.writeUInt32BE(json.length, 9);
    const staticHash = createHash("sha256").update(prefix).update(json).digest();
    const { key, keyId } = mediaKey(scope);
    const dek = randomBytes(32);
    const slots = Buffer.concat([slotBytes(keyId, wrapDek(key, dek, staticHash, keyId)), Buffer.alloc(SLOT)]);
    return { bytes: Buffer.concat([prefix, json, slots]), dek, staticHash, meta: fields };
}

/**
 * Seal a whole buffer (a download) for one account.
 *
 * @param {string|{id: string, dir: string}} scope - an account folder, or a scope
 * @param {{msgId?: string|null, att?: number, thumb?: boolean, hd?: boolean, mime?: string|null,
 *   ext?: string|null, mimeFrom?: "bytes", animated?: boolean, videoCodec?: string, audioCodec?: string}} meta
 * @param {Buffer} plaintext
 * @returns {Buffer}
 * @throws {KeystoreError} when the media key cannot be had (fail closed: nothing is written in the clear instead)
 */
export function sealMedia(scope, meta, plaintext) {
    const s = asScope(scope);
    const h = newHeader(s, meta, plaintext.length);
    const n = chunkCount(plaintext.length);
    const parts = [h.bytes];
    for (let i = 0; i < n; i++) {
        const piece = plaintext.subarray(i * MEDIA_CHUNK, Math.min(plaintext.length, (i + 1) * MEDIA_CHUNK));
        parts.push(encryptChunk(h.dek, h.staticHash, i, i === n - 1, piece));
    }
    return Buffer.concat(parts);
}

/**
 * Seal a buffer and write it atomically (tmp + fsync + rename, mode 0600): a crash leaves the old file or the new
 * one, never half of either.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {object} meta - see {@link sealMedia}
 * @param {Buffer} plaintext
 */
export function writeSealedMedia(file, scope, meta, plaintext) {
    writeFileAtomic(file, sealMedia(scope, meta, plaintext));
}

/**
 * {@link openMedia} with async reads, for work in the background: one chunk at a time. It changes nothing on the disk, and
 * a plaintext file is none to it.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @returns {Promise<{size: number, meta: object, chunks: number, chunk: (i: number) => Promise<Buffer>,
 *   close: () => Promise<void>}>} `chunk`: the plaintext of chunk `i` ({@link MEDIA_CHUNK} bytes, the last one fewer)
 * @throws {SealError|KeystoreError}
 */
export async function openMediaAsync(file, scope) {
    const s = asScope(scope);
    const handle = await open(file, "r");
    try {
        const h = headerOf(handle.fd);
        checkExpect(h.meta, s);
        const { size } = h.meta;
        const chunks = chunkCount(size);
        if ((await handle.stat()).size !== h.dataOffset + size + chunks * TAG) {
            throw new SealError("a sealed media file was cut short or appended to", "TRUNCATED");
        }
        const { dek } = openDek(s, h);
        const chunk = async (i) => {
            const len = Math.min(MEDIA_CHUNK, size - i * MEDIA_CHUNK) + TAG;
            const sealed = await readAtAsync(handle, len, h.dataOffset + i * (MEDIA_CHUNK + TAG));
            return decryptChunk(dek, h.staticHash, i, i === chunks - 1, sealed);
        };
        return { size, meta: h.meta, chunks, chunk, close: () => handle.close() };
    } catch (e) {
        await handle.close();
        throw e;
    }
}

/** Chunks written between two flushes, so that none is long. */
const FLUSH_EVERY = 64;

/**
 * Put other bytes at the end of a sealed file, its size, header fields and time unchanged (a list that names the file by
 * size and time still means it), in two parts:
 *
 * 1. this call seals the whole file again under a key of its own, beside the old one (`.repairing`, which readers leave
 *    alone), with async calls, and checks it. It takes as long as the file is large, and may run beside anything;
 * 2. `commit` looks whether the file is still the one that was copied, and renames the copy over it: short, synchronous,
 *    to be called where no clean-up runs. A reader and a crash see the old file or the new one.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {{from: number, end: Buffer, md5: string}} change - `end` replaces the plaintext from `from` to its end;
 *   `md5`: what the whole plaintext must be then, else nothing is changed
 * @param {{step?: () => Promise<void>, stopped?: () => boolean}} [o] - `step`: after each chunk
 * @returns {Promise<{commit: () => "replaced"|"changed", discard: () => void}|null>} null: stopped. `changed`: the file
 *   went or was replaced meanwhile, and is left. The copy is gone after either call
 * @throws {SealError|KeystoreError}
 */
export async function copyWithNewEnd(file, scope, { from, end, md5 }, { step, stopped = () => false } = {}) {
    const s = asScope(scope);
    const tmp = file + REPAIRING;
    const discard = () => rmSync(tmp, { force: true });
    const src = await openMediaAsync(file, s);
    const { size, meta, chunks } = src;
    let out;
    let whole = false;
    let dek;
    let staticHash;
    let slotsOffset;
    try {
        if (!(from >= 0) || from + end.length !== size) throw new RangeError("the new end does not fit the file");
        const h = newHeader(s, meta, size);
        ({ dek, staticHash } = h);
        slotsOffset = h.bytes.length - 2 * SLOT;
        const hash = createHash("md5");
        out = await open(tmp, "w", 0o600);
        await writeAll(out, h.bytes);
        for (let i = 0; i < chunks; i++) {
            const at = i * MEDIA_CHUNK;
            const plain = await src.chunk(i);
            if (at + plain.length > from) end.copy(plain, Math.max(0, from - at), Math.max(0, at - from));
            hash.update(plain);
            await writeAll(out, encryptChunk(h.dek, h.staticHash, i, i === chunks - 1, plain));
            if (i % FLUSH_EVERY === FLUSH_EVERY - 1) await out.sync();
            await step?.();
            if (stopped()) return null;
        }
        if (hash.digest("hex") !== md5) throw new SealError("the new end does not make the file expected", "MISMATCH");
        await out.sync();
        await out.close();
        out = undefined;
        const check = await openMediaAsync(tmp, s);
        try {
            await check.chunk(0);
            await check.chunk(chunks - 1);
        } finally {
            await check.close();
        }
        whole = true;
    } finally {
        await out?.close();
        await src.close();
        if (!whole) discard();
    }
    const commit = () => {
        try {
            // The salt names one version of a file: whoever wrote it anew gave it another.
            if (mediaFileState(file) !== "sealed" || readMediaHeader(file).meta.salt !== meta.salt) return "changed";
            const fd = openSync(tmp, "r+");
            try {
                // The account may have got new keys during the copy, whose walk left it out, and the old ones are gone.
                const now = mediaKey(s);
                const slot = slotBytes(now.keyId, wrapDek(now.key, dek, staticHash, now.keyId));
                if (writeSync(fd, slot, 0, SLOT, slotsOffset) !== SLOT) throw new Error("the key slot was cut short");
                keepTime(fd, statSync(file));
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(tmp, file);
            return "replaced";
        } finally {
            discard();
        }
    };
    return { commit, discard };
}

/** Give a file another's time, to the last digit `mtimeMs` shows: seconds as a number can miss it by one. */
function keepTime(fd, { atimeMs, mtimeMs }) {
    for (const off of [0, 1, -1, 2, -2, 3, -3]) {
        futimesSync(fd, atimeMs / 1000, mtimeMs / 1000 + off * 1e-7);
        if (fstatSync(fd).mtimeMs === mtimeMs) return;
    }
}

/** Write all of `bytes`: one call may take fewer. */
async function writeAll(handle, bytes) {
    for (let at = 0; at < bytes.length;) at += (await handle.write(bytes, at)).bytesWritten;
}

/**
 * Check what a reader expects of a file against its header: the account, and the message when both name one.
 *
 * @throws {SealError} `MISMATCH`
 */
function checkExpect(meta, scope, expect = {}) {
    if (String(meta.acct) !== scope.id) {
        throw new SealError("this media file belongs to another account", "MISMATCH");
    }
    if (
        expect.msgId !== null &&
        expect.msgId !== undefined &&
        meta.msgId !== null &&
        meta.msgId !== undefined &&
        String(expect.msgId) !== String(meta.msgId)
    ) {
        throw new SealError(
            `this media file belongs to message ${meta.msgId}, not ${expect.msgId}: it was swapped`,
            "MISMATCH",
        );
    }
}

/**
 * Open a sealed media file for reading at any byte range. A plaintext file (2.x) is sealed in place first.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {{msgId?: string|null}} [expect] - the message the caller looked the file up for (a swapped file fails)
 * @param {{keys?: Map<string, Buffer>}} [opts] - derived keys kept across files by a caller that opens many
 * @returns {{size: number, meta: object, read: (start?: number, end?: number) => Buffer,
 *   stream: (opts?: {start?: number, end?: number}) => Readable, close: () => void}} `end` is inclusive, as in an
 *   HTTP Range; `stream` keeps the file open until it ends or is destroyed
 * @throws {SealError|KeystoreError}
 */
export function openMedia(file, scope, expect = {}, { keys } = {}) {
    const s = asScope(scope);
    recoverMediaFile(file);
    if (mediaFileState(file) === "plaintext") {
        sealMediaFileInPlace(file, s, { msgId: expect.msgId ?? null }, keys ? { keys } : {});
    }
    const fd = openSync(file, "r");
    let closed = false;
    try {
        const h = headerOf(fd);
        checkExpect(h.meta, s, expect);
        const { size } = h.meta;
        const n = chunkCount(size);
        const fileSize = fstatSync(fd).size;
        if (fileSize !== h.dataOffset + size + n * TAG) {
            throw new SealError(
                `a sealed media file has ${fileSize} bytes where its header says ${h.dataOffset + size + n * TAG}: ` +
                    "it was cut short or appended to",
                "TRUNCATED",
            );
        }
        const { dek } = openDek(s, h, { keys });
        const chunkAt = (i) => {
            const len = Math.min(MEDIA_CHUNK, size - i * MEDIA_CHUNK) + TAG;
            const sealed = readAt(fd, Math.max(TAG, len), h.dataOffset + i * (MEDIA_CHUNK + TAG));
            return decryptChunk(dek, h.staticHash, i, i === n - 1, sealed);
        };
        const bounds = (start = 0, end = size - 1) => {
            const a = Math.max(0, Math.floor(Number(start) || 0));
            const b = Math.min(size - 1, Math.floor(Number.isFinite(Number(end)) ? Number(end) : size - 1));
            return [a, b];
        };
        function* pieces(start, end) {
            const [a, b] = bounds(start, end);
            if (size === 0 || a > b) {
                if (size === 0) chunkAt(0); // still authenticates the (empty, final) chunk
                return;
            }
            for (let i = Math.floor(a / MEDIA_CHUNK); i <= Math.floor(b / MEDIA_CHUNK); i++) {
                const plain = chunkAt(i);
                const base = i * MEDIA_CHUNK;
                yield plain.subarray(Math.max(0, a - base), Math.min(plain.length, b - base + 1));
            }
        }
        const close = () => {
            if (closed) return;
            closed = true;
            closeSync(fd);
        };
        return {
            size,
            meta: h.meta,
            read: (start, end) => Buffer.concat([...pieces(start, end)]),
            stream: ({ start, end } = {}) => {
                const it = pieces(start, end);
                return new Readable({
                    read() {
                        try {
                            const next = it.next();
                            if (next.done) {
                                this.push(null);
                                close();
                            } else this.push(next.value);
                        } catch (e) {
                            this.destroy(e);
                        }
                    },
                    destroy(err, cb) {
                        close();
                        cb(err);
                    },
                });
            },
            close,
        };
    } catch (e) {
        if (!closed) {
            closed = true;
            closeSync(fd);
        }
        throw e;
    }
}

/**
 * The whole plaintext of a media file (sealed, or plaintext from 2.x: sealed in place on the way).
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {{msgId?: string|null}} [expect]
 * @returns {Buffer}
 */
export function readMediaFile(file, scope, expect = {}) {
    const m = openMedia(file, scope, expect);
    try {
        return m.read();
    } finally {
        m.close();
    }
}

/**
 * Decrypt a media file to `dest` (mode 0600), chunk by chunk. For the callers that need a plaintext path (an upload,
 * the OS viewer, `cloud get --out`); they delete it when done.
 *
 * @param {string} file
 * @param {string} dest
 * @param {string|{id: string, dir: string}} scope
 * @param {{msgId?: string|null}} [expect]
 * @returns {number} bytes written
 */
export function decryptMediaToFile(file, dest, scope, expect = {}) {
    const m = openMedia(file, scope, expect);
    let out;
    try {
        mkdirSync(dirname(resolve(dest)), { recursive: true });
        out = openSync(dest, "w", 0o600);
        let written = 0;
        for (let off = 0; off < m.size; off += MEDIA_CHUNK) {
            const piece = m.read(off, Math.min(m.size, off + MEDIA_CHUNK) - 1);
            writeSync(out, piece);
            written += piece.length;
        }
        return written;
    } finally {
        if (out !== undefined) closeSync(out);
        m.close();
    }
}

/**
 * The plaintext size of a media file without a key: the header's `size` for a sealed file, the file size for a
 * plaintext one, null when it is not there.
 *
 * @param {string} file
 * @returns {number|null}
 */
export function mediaPlainSize(file) {
    try {
        const state = mediaFileState(file);
        if (state === "absent") return null;
        if (state === "plaintext") return fstatSizeOf(file);
        return readMediaHeader(file).meta.size;
    } catch {
        return null;
    }
}

function fstatSizeOf(file) {
    const fd = openSync(file, "r");
    try {
        return fstatSync(fd).size;
    } finally {
        closeSync(fd);
    }
}

/**
 * Re-wrap a sealed file's DEK under the account's current media key (the rekey handler's work per file): the new wrap
 * goes into the slot the DEK was not opened from, flushed, then checked. Idempotent.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {{keys?: Map<string, Buffer>, afterWrite?: Function}} [opts] - `keys`: derived keys kept across the files
 *   of one rekey; `afterWrite` (tests): a throw stands for a crash after the slot write
 * @returns {"absent"|"plaintext"|"other-account"|"current"|"rewrapped"}
 * @throws {SealError} the file does not open with any key of the account
 */
export function rewrapMediaFile(file, scope, { keys, afterWrite } = {}) {
    const s = asScope(scope);
    const state = mediaFileState(file);
    if (state !== "sealed") return state;
    const fd = openSync(file, "r+");
    try {
        const h = headerOf(fd);
        if (String(h.meta.acct) !== s.id) return "other-account";
        const current = mediaKey(s);
        keys?.set(`${current.keyId}@${s.dir}`, current.key);
        const opened = openDek(s, h, { keys, prefer: current.keyId });
        if (opened.kid === current.keyId) return "current";
        const target = 1 - opened.slot;
        const bytes = slotBytes(current.keyId, wrapDek(current.key, opened.dek, h.staticHash, current.keyId));
        writeSync(fd, bytes, 0, bytes.length, h.slotsOffset + target * SLOT);
        fsyncSync(fd);
        afterWrite?.();
        const check = openDek(s, headerOf(fd), { keys, prefer: current.keyId });
        if (check.kid !== current.keyId) {
            throw new SealError(`${file}: the new key slot did not take`, "AUTH_FAILED");
        }
        return "rewrapped";
    } finally {
        closeSync(fd);
    }
}

/**
 * Finish or undo what an in-place seal that stopped part way left behind:
 *
 *     <file>.sealing        a sealed copy being written, never swapped in   → removed
 *     <file>.plaintext-old  the plaintext, moved aside for the swap         → shredded once <file> is sealed; put
 *                                                                             back when <file> is gone
 *
 * @param {string} file
 */
export function recoverMediaFile(file) {
    if (existsSync(file + SEALING)) rmSync(file + SEALING, { force: true });
    if (existsSync(file + PLAINTEXT_OLD)) {
        const state = mediaFileState(file);
        if (state === "sealed") shred(file + PLAINTEXT_OLD);
        else if (state === "absent") renameSync(file + PLAINTEXT_OLD, file);
        else rmSync(file + PLAINTEXT_OLD, { force: true }); // two plaintext copies: the one in place is newer
    }
}

/** Whether a name is an in-place seal's leftover (never media itself). */
export const isSealLeftover = (name) => name.endsWith(SEALING) || name.endsWith(PLAINTEXT_OLD);

/** Whether a name is the copy of a file under repair (never media itself). */
export const isRepairCopy = (name) => name.endsWith(REPAIRING);

/** The repair copy a process that died left beside a file. Only for the one that repairs: nobody else knows it is dead. */
export const dropRepairCopy = (file) => rmSync(file + REPAIRING, { force: true });

/**
 * Remove a repair copy that is a dead process's by its age; one in the making is written to all the time. Only a sealed
 * file is ours: a media root may be a folder of somebody's own.
 *
 * @param {string} copy - its own path
 */
export function sweepRepairCopy(copy) {
    try {
        if (Date.now() - statSync(copy).mtimeMs > REPAIR_COPY_MS && mediaFileState(copy) === "sealed")
            rmSync(copy, { force: true });
    } catch {
        /* gone, or the next walk */
    }
}

/** The media file a leftover belongs to. */
export const leftoverTarget = (name) =>
    name.endsWith(SEALING) ? name.slice(0, -SEALING.length) : name.slice(0, -PLAINTEXT_OLD.length);

/** Overwrite with zeros, flush, remove: best effort (an SSD or a copy-on-write filesystem may keep the blocks). */
function shred(file) {
    const steps = shredSteps(file);
    while (!steps.next().done) {
        /* all at once */
    }
}

/** {@link shred}, a step per MiB overwritten. */
function* shredSteps(file) {
    let fd;
    try {
        fd = openSync(file, "r+");
    } catch (e) {
        if (e.code === "ENOENT") return;
        throw e;
    }
    try {
        const size = fstatSync(fd).size;
        const zeros = Buffer.alloc(Math.min(size, 1 << 20));
        for (let off = 0; off < size; off += zeros.length) {
            writeSync(fd, zeros, 0, Math.min(zeros.length, size - off), off);
            yield;
        }
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    rmSync(file, { force: true });
}

/**
 * Seal a plaintext (2.x) media file in place, streaming (a video is never held in memory): the sealed copy is written
 * beside it (`.sealing`), flushed and checked (length, first and last chunk), the plaintext is moved aside, the copy
 * swapped in, and only then is the plaintext overwritten with zeros and removed. Idempotent; a crash at any step is
 * finished or undone by {@link recoverMediaFile}.
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {{msgId?: string|null, att?: number, thumb?: boolean, mime?: string|null, ext?: string|null}} [meta]
 * @param {{keys?: Map<string, Buffer>, afterWrite?: Function, afterMoveAside?: Function, afterSwap?: Function}} [hooks]
 *   `keys`: derived keys kept across the files of one run; the others (tests): a throw stands for a crash there
 * @returns {"absent"|"already-sealed"|"sealed"}
 */
export function sealMediaFileInPlace(file, scope, meta = {}, hooks = {}) {
    const steps = sealMediaFileInPlaceSteps(file, scope, meta, hooks);
    for (;;) {
        const step = steps.next();
        if (step.done) return step.value;
    }
}

/**
 * {@link sealMediaFileInPlace} as steps, one per 64 KiB chunk sealed and per MiB of plaintext overwritten, so a daemon
 * can hand its event loop back inside a large file (media-store.js `migrateMediaSliced`). Run it to the end: a run
 * left part way holds the file open, with the `.sealing` copy beside it (which {@link recoverMediaFile} undoes).
 *
 * @param {string} file
 * @param {string|{id: string, dir: string}} scope
 * @param {object} [meta] - as {@link sealMediaFileInPlace}
 * @param {object} [hooks] - as {@link sealMediaFileInPlace}
 * @returns {Generator<undefined, "sealed"|"already-sealed"|"absent">}
 */
export function* sealMediaFileInPlaceSteps(file, scope, meta = {}, hooks = {}) {
    const s = asScope(scope);
    recoverMediaFile(file);
    const state = mediaFileState(file);
    if (state !== "plaintext") return state === "sealed" ? "already-sealed" : "absent";
    const src = openSync(file, "r");
    const tmp = file + SEALING;
    let out;
    try {
        const size = fstatSync(src).size;
        const ext = /\.([A-Za-z0-9]{1,8})$/.exec(file)?.[1]?.toLowerCase() ?? null;
        const h = newHeader(s, { ext, ...meta }, size);
        out = openSync(tmp, "w", 0o600);
        writeSync(out, h.bytes);
        const n = chunkCount(size);
        for (let i = 0; i < n; i++) {
            const plain = readAt(src, Math.min(MEDIA_CHUNK, size - i * MEDIA_CHUNK), i * MEDIA_CHUNK);
            writeSync(out, encryptChunk(h.dek, h.staticHash, i, i === n - 1, plain));
            yield;
        }
        fsyncSync(out);
        closeSync(out);
        out = undefined;
        hooks.afterWrite?.();
        // Check the copy before the plaintext goes: its length, and that the first and last chunks open.
        const check = openMedia(tmp, s, {}, { keys: hooks.keys });
        try {
            if (check.size !== size) throw new SealError(`${file}: the sealed copy did not verify`, "AUTH_FAILED");
            check.read(0, Math.min(size, MEDIA_CHUNK) - 1);
            if (size > MEDIA_CHUNK) check.read(size - 1, size - 1);
        } finally {
            check.close();
        }
    } catch (e) {
        if (out !== undefined) closeSync(out);
        closeSync(src);
        rmSync(tmp, { force: true });
        throw e;
    }
    closeSync(src);
    renameSync(file, file + PLAINTEXT_OLD);
    hooks.afterMoveAside?.();
    renameSync(tmp, file);
    hooks.afterSwap?.();
    yield* shredSteps(file + PLAINTEXT_OLD);
    return "sealed";
}
