/**
 * Decoding a downloaded transfer-sync batch: split, decrypt, decompress, protobuf-decode.
 *
 *   batch bytes -> [u32 LE len][payload] chunks -> decrypt (metadata: the session record and a plaintext;
 *   message: a plaintext, with the session record) -> Zstd (or inflate, gunzip) -> `SyncChunk.toObject()`
 *
 * Pure functions over a `codecs` object (`{zproto, M, C}`, see ./assets.js `loadCodecs`), so the same code runs on
 * the main thread and in a decode worker (./decode-worker.js), and the two cannot drift apart.
 */
import zlib from "node:zlib";

/**
 * Split a downloaded batch blob into its length-prefixed payload chunks.
 *
 * @param {Uint8Array} input
 * @returns {Buffer[]}
 */
export function splitChunks(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const out = [];
    let o = 0;
    while (o + 4 <= buf.length) {
        const n = buf.readUInt32LE(o);
        o += 4;
        if (o + n > buf.length) break;
        out.push(buf.subarray(o, o + n));
        o += n;
    }
    return out;
}

/**
 * Zstd, else inflate, else gunzip, else the bytes as they are.
 *
 * @param {Uint8Array} p
 * @returns {Uint8Array}
 */
export function decompress(p) {
    try {
        return zlib.zstdDecompressSync(p);
    } catch {}
    try {
        return zlib.inflateSync(p);
    } catch {}
    try {
        return zlib.gunzipSync(p);
    } catch {}
    return p;
}

/**
 * Decode one chunk of a batch.
 *
 * @param {Uint8Array} chunk
 * @param {object} ctx
 * @param {number} ctx.batchType - 2 for the metadata batch, which carries the session record
 * @param {{ikPub: Uint8Array, ikPriv: Uint8Array, ekPriv: Uint8Array}} ctx.keys - this run's identity key pair and
 *   the session's ephemeral private key
 * @param {Uint8Array|null} ctx.sessionRecord - from the metadata batch; a message chunk without one is skipped
 * @param {{zproto: object, M: object, C: object}} codecs
 * @param {"M"|"C"} cls - the message or the conversation protobuf
 * @returns {{sessionRecord: Uint8Array|null, obj: object|null, error?: string, path?: string}} `obj` null for a chunk
 *   that did not decode, with `error` saying why; `path` which decryptor answered ("own" or "fallback"), when the
 *   codecs say (./assets.js `ownDecryptorFirst`)
 */
export function decodeChunk(chunk, ctx, codecs, cls) {
    let sessionRecord = ctx.sessionRecord ?? null;
    let decrypted;
    if (ctx.batchType === 2) {
        decrypted = codecs.zproto.decryptMetadata(chunk, ctx.keys.ikPub, ctx.keys.ikPriv, ctx.keys.ekPriv);
        sessionRecord = decrypted.sessionRecord;
    } else {
        if (!sessionRecord) return { sessionRecord, obj: null, error: "no session record to decrypt with" };
        decrypted = codecs.zproto.decryptMessage(chunk, sessionRecord);
    }
    const path = decrypted.path;
    const said = path ? { path } : {};
    try {
        const obj = codecs[cls].SyncChunk.deserializeBinary(decompress(decrypted.plaintext)).toObject();
        return { sessionRecord, obj, ...said };
    } catch (e) {
        return { sessionRecord, obj: null, error: errorText(e), ...said };
    }
}

/**
 * Count which decryptor answered a chunk into a batch's statistics (`decrypt: {own, fallback}`, added the first time
 * a chunk says).
 *
 * @param {DecodeStats} stats
 * @param {string|undefined} path
 */
export function countDecryptPath(stats, path) {
    if (path !== "own" && path !== "fallback") return;
    stats.decrypt ??= { own: 0, fallback: 0 };
    stats.decrypt[path]++;
}

/** The module's error numbers that have a meaning of their own here. */
const CODE_NAMES = Object.freeze({ 19: "UnexpectedSenderIdentity" });

/**
 * The text of a decode error: its type, message and code only (never the bytes it failed on).
 *
 * @param {unknown} e
 * @returns {string}
 */
export function errorText(e) {
    const msg = String(e?.message ?? e).slice(0, 200);
    const said = e?.name && e.name !== "Error" ? `${e.name}: ${msg}` : msg;
    const code = ["string", "number"].includes(typeof e?.code) ? (CODE_NAMES[e.code] ?? String(e.code)) : null;
    return code && !said.includes(code) ? `${said} (${code})` : said;
}

/**
 * Decode statistics, kept across batches: how many chunks there were, how many did not decode, and the first reason;
 * `decrypt`, once a chunk said, how many our decryptor and its fallback decrypted.
 *
 * @typedef {{chunks: number, failed: number, firstError: string|null, decrypt?: {own: number, fallback: number}}}
 *   DecodeStats
 */

/** @returns {DecodeStats} */
export function emptyDecodeStats() {
    return { chunks: 0, failed: 0, firstError: null };
}

/**
 * Add one batch's statistics to a running total.
 *
 * @param {DecodeStats} into
 * @param {Partial<DecodeStats>|null|undefined} add
 * @returns {DecodeStats} `into`
 */
export function addDecodeStats(into, add) {
    if (!add) return into;
    into.chunks += add.chunks || 0;
    into.failed += add.failed || 0;
    into.firstError ??= add.firstError ?? null;
    if (add.decrypt) {
        into.decrypt ??= { own: 0, fallback: 0 };
        into.decrypt.own += add.decrypt.own || 0;
        into.decrypt.fallback += add.decrypt.fallback || 0;
    }
    return into;
}

/**
 * Did decoding fail as a whole, rather than one bad chunk among good ones? True when every chunk failed, or a clear
 * majority (more than half) did. Such a session has not been read: it must never count as empty or settled.
 *
 * @param {Partial<DecodeStats>|null|undefined} st
 * @returns {boolean}
 */
export function decodeFailedSystematically(st) {
    const chunks = st?.chunks || 0;
    const failed = st?.failed || 0;
    return chunks > 0 && failed > 0 && failed * 2 > chunks;
}

/**
 * Decode a whole batch. A chunk that cannot be decrypted or decoded is skipped, as one bad frame must not drop the
 * rest of the batch; the batch's statistics count it, so a caller can tell one bad chunk from a batch that did not
 * decode at all ({@link decodeFailedSystematically}).
 *
 * @param {Uint8Array} blob - the downloaded batch
 * @param {{batchType: number, keys: object, sessionRecord?: Uint8Array|null}} ctx - see {@link decodeChunk}
 * @param {{zproto: object, M: object, C: object}} codecs
 * @param {"M"|"C"} cls
 * @returns {{sessionRecord: Uint8Array|null, objs: object[], stats: DecodeStats}} the session record after this
 *   batch, its objects in order, and its decode statistics
 */
export function decodeBatch(blob, ctx, codecs, cls) {
    let sessionRecord = ctx.sessionRecord ?? null;
    const objs = [];
    const stats = emptyDecodeStats();
    for (const chunk of splitChunks(blob)) {
        stats.chunks++;
        let error = null;
        try {
            const r = decodeChunk(chunk, { ...ctx, sessionRecord }, codecs, cls);
            sessionRecord = r.sessionRecord;
            countDecryptPath(stats, r.path);
            if (r.obj) objs.push(r.obj);
            else error = r.error || "the chunk did not decode";
        } catch (e) {
            error = errorText(e);
        }
        if (error !== null) {
            stats.failed++;
            stats.firstError ??= error;
        }
    }
    return { sessionRecord, objs, stats };
}
