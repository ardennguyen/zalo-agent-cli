/**
 * Our own decoder for the protobuf messages of transfer-sync-v2: the message chunks (`Sync2.Message.SyncChunk`) and the
 * conversation chunks (`Sync2.Conversation.SyncChunk`), as Zalo's sync data is laid out.
 *
 * It produces exactly the plain object the rest of the restore reads (src/core/sync-v2/store-core.js, index.js,
 * ./message-types.js): the shape a google-protobuf message's `toObject()` gives. Field names in camelCase, a repeated
 * field as `<name>List`, an absent plain field as its default (`""`, `0`, `false`; a 64-bit id read as text `"0"`), an
 * absent field that has presence (`optional`) or an absent sub-message as `undefined`, 64-bit numbers as JS numbers
 * except the ones read as decimal text. A repeated sub-message keeps the order it came in, a sub-message or a value
 * seen twice keeps the last one, and a field this schema does not know (or one sent with a wire type it does not
 * expect) is skipped.
 *
 * Pure JavaScript, no protobuf runtime: it replaces the downloaded protobuf modules, whose generated code and runtime
 * dialect are the one part of the decryption assets that has broken a restore so far. ./assets.js `loadCodecs` keeps
 * those modules as a fallback for a chunk this decoder cannot read.
 */

const TWO_32 = 4294967296;

/**
 * Field kinds:
 *  - `string`: UTF-8 text, default `""`
 *  - `int32`, `enum`: a varint read as a signed 32-bit number, default `0`
 *  - `uint64`, `int64`: a varint read as a JS number (unsigned or two's complement), default `0`
 *  - `uint64s`, `int64s`: a varint read as decimal text, default `"0"`
 *  - `bool`: a varint, default `false`
 *  - `message`: a nested message (`of`), default `undefined`
 *
 * `opt`: the field has presence, `undefined` when absent. `list`: repeated (only sub-messages are repeated here).
 */
const SCHEMA = {
    MessageChunk: [
        [1, "platform", "enum"],
        [2, "partitionsList", "message", { of: "Partition", list: true }],
    ],
    Partition: [
        [1, "id", "string"],
        [2, "messagesList", "message", { of: "Message", list: true }],
    ],
    Message: [
        [1, "senderId", "string"],
        [2, "clientId", "uint64"],
        [3, "msgStatus", "enum"],
        [4, "msgType", "int32"],
        [5, "timestamp", "uint64"],
        [6, "globalId", "int64s"],
        [7, "content", "string"],
        [8, "meta", "message", { of: "MetaData" }],
    ],
    MetaData: [
        [1, "attachsList", "message", { of: "Attach", list: true }],
        [2, "mentionsList", "message", { of: "Mention", list: true }],
        [3, "reference", "message", { of: "Reference" }],
        [4, "quote", "message", { of: "Quote" }],
        [5, "property", "message", { of: "Properties" }],
        [6, "ttl", "uint64", { opt: true }],
    ],
    Attach: [
        [1, "type", "string", { opt: true }],
        [2, "extInfo", "string", { opt: true }],
        [3, "action", "string", { opt: true }],
        [4, "params", "string", { opt: true }],
        [5, "title", "string", { opt: true }],
        [6, "href", "string", { opt: true }],
        [7, "thumb", "string", { opt: true }],
        [8, "description", "string", { opt: true }],
        [9, "catId", "int32", { opt: true }],
        [10, "id", "int32", { opt: true }],
        [11, "childNumber", "int32", { opt: true }],
        [12, "remains", "string", { opt: true }],
        [13, "zinstantData", "string", { opt: true }],
        [14, "zinstantMsg", "string", { opt: true }],
    ],
    Mention: [
        [1, "uid", "string"],
        [2, "pos", "int32"],
        [3, "len", "int32"],
        [4, "type", "int32"],
    ],
    Quote: [
        [1, "attach", "string"],
        [2, "ownerId", "string"],
        [3, "ts", "int64"],
        [4, "fromD", "string"],
        [5, "cliMsgId", "uint64"],
        [6, "globalMsgId", "uint64s"],
        [7, "msg", "string"],
        [8, "cliMsgType", "int32"],
        [9, "ttl", "uint64", { opt: true }],
        [10, "partialQuote", "string", { opt: true }],
    ],
    Properties: [
        [1, "size", "int32", { opt: true }],
        [2, "color", "int32", { opt: true }],
        [3, "type", "int32", { opt: true }],
        [4, "subType", "int32", { opt: true }],
        [5, "ext", "string", { opt: true }],
    ],
    Reference: [
        [1, "type", "int32"],
        [2, "data", "string"],
    ],
    ConversationChunk: [
        [1, "platform", "enum"],
        [2, "conversationsList", "message", { of: "Conversation", list: true }],
    ],
    Conversation: [
        [1, "convId", "string"],
        [2, "convType", "enum"],
        [3, "respondedByMe", "bool"],
        [4, "lastTs", "uint64"],
        [5, "lastGlobalId", "uint64s"],
        [6, "lastClientId", "uint64"],
    ],
};

/** The wire type each field kind is sent with: 0 varint, 2 length-delimited. */
const WIRE_OF = {
    string: 2,
    message: 2,
    int32: 0,
    enum: 0,
    uint64: 0,
    int64: 0,
    uint64s: 0,
    int64s: 0,
    bool: 0,
};

/** The default an absent plain field reads as. */
const DEFAULT_OF = { string: "", int32: 0, enum: 0, uint64: 0, int64: 0, uint64s: "0", int64s: "0", bool: false };

/**
 * The schema compiled for decoding: per message, its fields by number and the object an empty message reads as (keys
 * in field order, the order a `toObject()` gives them).
 */
const COMPILED = Object.fromEntries(
    Object.entries(SCHEMA).map(([name, fields]) => {
        const byNumber = new Map();
        const empty = [];
        for (const [number, key, kind, extra = {}] of fields) {
            byNumber.set(number, { key, kind, wire: WIRE_OF[kind], of: extra.of, list: Boolean(extra.list) });
            empty.push([key, extra.list ? null : extra.opt || kind === "message" ? undefined : DEFAULT_OF[kind]]);
        }
        return [name, { byNumber, empty }];
    }),
);

/** A protobuf reader over one buffer. A varint is read into `lo` / `hi`, its low and high 32 bits. */
class Reader {
    /** @param {Buffer} buf */
    constructor(buf) {
        this.buf = buf;
        this.pos = 0;
        this.lo = 0;
        this.hi = 0;
    }

    /** Read one varint (at most 10 bytes) into `lo` and `hi`, both unsigned 32-bit. */
    varint(end) {
        const buf = this.buf;
        let lo = 0;
        let hi = 0;
        let b;
        for (let shift = 0; shift < 28; shift += 7) {
            if (this.pos >= end) throw new Error("truncated varint");
            b = buf[this.pos++];
            lo |= (b & 0x7f) << shift;
            if (b < 0x80) {
                this.lo = lo >>> 0;
                this.hi = 0;
                return;
            }
        }
        if (this.pos >= end) throw new Error("truncated varint");
        b = buf[this.pos++];
        lo |= (b & 0x0f) << 28;
        hi = (b & 0x7f) >> 4;
        if (b >= 0x80) {
            for (let shift = 3; ; shift += 7) {
                if (shift > 31) throw new Error("malformed varint");
                if (this.pos >= end) throw new Error("truncated varint");
                b = buf[this.pos++];
                hi |= (b & 0x7f) << shift;
                if (b < 0x80) break;
            }
        }
        this.lo = lo >>> 0;
        this.hi = hi >>> 0;
    }

    /** Read a varint length and return the end of the bytes it covers. */
    lengthEnd(end) {
        this.varint(end);
        if (this.hi !== 0 || this.pos + this.lo > end) throw new Error("truncated length-delimited field");
        return this.pos + this.lo;
    }

    /** Skip one field of wire type `wire` (field number `number`, for a group). */
    skip(wire, number, end) {
        switch (wire) {
            case 0:
                this.varint(end);
                return;
            case 1:
                this.pos += 8;
                break;
            case 2:
                this.pos = this.lengthEnd(end);
                return;
            case 5:
                this.pos += 4;
                break;
            case 3:
                this.skipGroup(number, end);
                return;
            default:
                throw new Error(`unknown wire type ${wire}`);
        }
        if (this.pos > end) throw new Error("truncated fixed-width field");
    }

    /** Skip a group: its fields, up to the end-group tag of the same number. */
    skipGroup(number, end) {
        for (;;) {
            this.varint(end);
            if (this.hi !== 0) throw new Error("malformed tag");
            const w = this.lo & 7;
            const n = this.lo >>> 3;
            if (w === 4) {
                if (n !== number) throw new Error("mismatched end of group");
                return;
            }
            this.skip(w, n, end);
        }
    }
}

/** The varint just read, as a signed 64-bit JS number (two's complement). */
function int64Number(lo, hi) {
    if (hi & 0x80000000) {
        const l = (~lo + 1) >>> 0;
        let h = ~hi >>> 0;
        if (l === 0) h = (h + 1) >>> 0;
        return -(h * TWO_32 + l);
    }
    return hi * TWO_32 + lo;
}

/** The varint just read, as decimal text: unsigned, or signed (two's complement). */
function int64Text(lo, hi, signed) {
    if (hi === 0) return String(lo);
    // Exact as a JS number below 2^53.
    if (hi < 0x200000) return String(hi * TWO_32 + lo);
    const big = (BigInt(hi) << 32n) | BigInt(lo);
    return (signed ? BigInt.asIntN(64, big) : big).toString();
}

/** Decode the message `type` from `r.buf[r.pos, end)`. */
function decodeMessage(r, type, end) {
    const { byNumber, empty } = COMPILED[type];
    const obj = {};
    for (const [key, value] of empty) obj[key] = value === null ? [] : value;
    while (r.pos < end) {
        r.varint(end);
        if (r.hi !== 0) throw new Error("malformed tag");
        const wire = r.lo & 7;
        const number = r.lo >>> 3;
        if (number === 0) throw new Error("field number 0");
        // An end-group tag ends the message, as protobuf readers treat it.
        if (wire === 4) break;
        const field = byNumber.get(number);
        if (!field || field.wire !== wire) {
            r.skip(wire, number, end);
            continue;
        }
        switch (field.kind) {
            case "message": {
                const subEnd = r.lengthEnd(end);
                const sub = decodeMessage(r, field.of, subEnd);
                r.pos = subEnd;
                if (field.list) obj[field.key].push(sub);
                else obj[field.key] = sub;
                break;
            }
            case "string": {
                const strEnd = r.lengthEnd(end);
                obj[field.key] = r.buf.toString("utf8", r.pos, strEnd);
                r.pos = strEnd;
                break;
            }
            default: {
                r.varint(end);
                const { lo, hi } = r;
                switch (field.kind) {
                    case "int32":
                    case "enum":
                        obj[field.key] = lo | 0;
                        break;
                    case "uint64":
                        obj[field.key] = hi * TWO_32 + lo;
                        break;
                    case "int64":
                        obj[field.key] = int64Number(lo, hi);
                        break;
                    case "uint64s":
                        obj[field.key] = int64Text(lo, hi, false);
                        break;
                    case "int64s":
                        obj[field.key] = int64Text(lo, hi, true);
                        break;
                    case "bool":
                        obj[field.key] = (lo | hi) !== 0;
                        break;
                }
            }
        }
    }
    return obj;
}

/** The bytes as a Buffer over the same memory. */
function asBuffer(bytes) {
    if (Buffer.isBuffer(bytes)) return bytes;
    if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
    throw new TypeError("sync chunk bytes must be a Uint8Array");
}

/**
 * Decode one message chunk (`Sync2.Message.SyncChunk`).
 *
 * @param {Uint8Array} bytes - the chunk's decompressed plaintext
 * @returns {{platform: number, partitionsList: object[]}} the `toObject()` shape
 * @throws on bytes that are not a well-formed protobuf message
 */
export function decodeMessageChunk(bytes) {
    const buf = asBuffer(bytes);
    return decodeMessage(new Reader(buf), "MessageChunk", buf.length);
}

/**
 * Decode one conversation chunk (`Sync2.Conversation.SyncChunk`).
 *
 * @param {Uint8Array} bytes - the chunk's decompressed plaintext
 * @returns {{platform: number, conversationsList: object[]}} the `toObject()` shape
 * @throws on bytes that are not a well-formed protobuf message
 */
export function decodeConversationChunk(bytes) {
    const buf = asBuffer(bytes);
    return decodeMessage(new Reader(buf), "ConversationChunk", buf.length);
}

/** A `SyncChunk` class stand-in: `deserializeBinary(bytes).toObject()`, the call ./decode.js makes. */
const chunkClass = (decode) => ({
    SyncChunk: {
        deserializeBinary(bytes) {
            const obj = decode(bytes);
            return { toObject: () => obj };
        },
    },
});

/**
 * The protobuf half of the codecs, from this schema: `M` for message chunks and `C` for conversation chunks, the same
 * interface the downloaded protobuf modules give (./decode.js calls `codecs[cls].SyncChunk.deserializeBinary(b)
 * .toObject()`).
 *
 * @returns {{M: object, C: object}}
 */
export function ownProtoCodecs() {
    return { M: chunkClass(decodeMessageChunk), C: chunkClass(decodeConversationChunk) };
}
