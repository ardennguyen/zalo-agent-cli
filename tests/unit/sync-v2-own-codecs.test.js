/**
 * Our own codecs for transfer-sync-v2 (src/zalo/transfer-sync/sync-schema.js, zproto-loader.js) and how
 * `loadCodecs` chooses between them and the downloaded ones (src/zalo/transfer-sync/assets.js).
 *
 * - The protobuf decoder gives the `toObject()` shape the store code reads, for every field type the schema uses, with
 *   unknown fields (every wire type, packed runs, groups) skipped and repeated sub-messages kept in order.
 * - The interface check refuses a module whose imports or exports differ from the ones the loader knows, and accepts
 *   one whose wasm-bindgen hashes alone changed when the name and signature fit one known import only.
 * - `loadCodecs` runs our own decryptor (src/zalo/transfer-sync/sync-cipher.js) and schema by default, the module
 *   (our loader, its glue standing by) for a chunk ours refuses; with `ZALO_SYNC_CODECS=wasm` our loader runs the
 *   module for every chunk, the downloaded glue when the check or the trial fails or a call of ours fails; only the
 *   downloaded ones with `ZALO_SYNC_CODECS=zalo`; it says which once.
 *
 * Every byte here is hand-written: protobuf messages encoded by the helpers below, a wasm module assembled by
 * tests/helpers/fake-zproto-wasm.js, a glue and protobuf modules written as stand-ins. The comparison with the
 * downloaded protobuf modules (and the trial of the real module) runs only when a copy of them sits in the gitignored
 * `agent/work/transfer-sync-v2/vendor/` (or `ZALO_SYNC_VENDOR_DIR`); without it those tests are skipped and say so.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    decodeConversationChunk,
    decodeMessageChunk,
    ownProtoCodecs,
} from "../../src/zalo/transfer-sync/sync-schema.js";
import { checkZprotoInterface, loadOwnZproto, wasmInterface } from "../../src/zalo/transfer-sync/zproto-loader.js";
import { loadCodecs, loadProtoCodecs, resolveSyncCodecs } from "../../src/zalo/transfer-sync/assets.js";
import { FAKE_IMPORTS, fakeZprotoWasm } from "../helpers/fake-zproto-wasm.js";

// ---- protobuf encoding, by hand ----

/** A varint (two's complement over 64 bits for a negative value). */
const varint = (v) => {
    let n = BigInt.asUintN(64, BigInt(v));
    const out = [];
    do {
        let b = Number(n & 0x7fn);
        n >>= 7n;
        if (n) b |= 0x80;
        out.push(b);
    } while (n);
    return out;
};
const tag = (field, wire) => varint((field << 3) | wire);
/** A varint field. */
const fv = (field, v) => [...tag(field, 0), ...varint(v)];
/** A length-delimited field from raw bytes. */
const fb = (field, bytes) => [...tag(field, 2), ...varint(bytes.length), ...bytes];
/** A string field. */
const fs = (field, text) => fb(field, [...Buffer.from(text, "utf8")]);
/** A sub-message field. */
const fm = (field, ...parts) => fb(field, parts.flat());
const msg = (...parts) => Buffer.from(parts.flat());

/** Values past 2^53 and 2^63, computed (a long digit run never sits in a test file). */
const BIG_U64 = 2n ** 63n + 12345n; // high bit set
const BIG_I64 = -(2n ** 40n) - 7n;
const PAST_SAFE = 2 ** 53 + 2;

/** One message with every field of the schema set. */
const fullMessage = () =>
    fm(
        2,
        fs(1, "partition-a"),
        fm(
            2,
            fs(1, "sender-1"),
            fv(2, PAST_SAFE),
            fv(3, 4),
            fv(4, -5), // a negative int32: ten bytes on the wire
            fv(5, 1_700_000_000_000),
            fv(6, BIG_I64),
            fs(7, "xin chào 👋"),
            fm(
                8,
                fm(1, fs(1, "photo"), fs(2, "{}"), fs(5, ""), fv(9, 3), fv(10, -1), fv(11, 2), fs(14, "z")),
                fm(1, fs(4, "params-2")),
                fm(2, fs(1, "user-2"), fv(2, 0), fv(3, 4), fv(4, 1)),
                fm(3, fv(1, 7), fs(2, "ref")),
                fm(
                    4,
                    fs(1, "att"),
                    fs(2, "owner-3"),
                    fv(3, -42),
                    fs(4, "from"),
                    fv(5, 99),
                    fv(6, BIG_U64),
                    fs(7, "quoted"),
                    fv(8, 1),
                    fv(9, 0),
                    fs(10, "part"),
                ),
                fm(5, fv(1, 12), fv(4, 3), fs(5, "ext")),
                fv(6, 86400),
            ),
        ),
    );

describe("our protobuf schema: the toObject() shape the restore reads", () => {
    it("an empty chunk reads as its defaults, every key present", () => {
        assert.deepStrictEqual(decodeMessageChunk(Buffer.alloc(0)), { platform: 0, partitionsList: [] });
        assert.deepStrictEqual(decodeConversationChunk(new Uint8Array(0)), { platform: 0, conversationsList: [] });
    });

    it("a message with every field type reads with the names, types and defaults of toObject()", () => {
        const out = decodeMessageChunk(msg(fv(1, 2), fullMessage()));
        assert.equal(out.platform, 2);
        assert.equal(out.partitionsList.length, 1);
        const part = out.partitionsList[0];
        assert.equal(part.id, "partition-a");
        const m = part.messagesList[0];
        assert.equal(m.senderId, "sender-1");
        assert.equal(m.clientId, PAST_SAFE, "uint64 as a JS number");
        assert.equal(m.msgStatus, 4);
        assert.equal(m.msgType, -5, "a negative int32 from a ten-byte varint");
        assert.equal(m.timestamp, 1_700_000_000_000);
        assert.equal(m.globalId, BIG_I64.toString(), "int64 read as signed decimal text");
        assert.equal(m.content, "xin chào 👋");
        const meta = m.meta;
        assert.equal(meta.attachsList.length, 2);
        assert.deepStrictEqual(meta.attachsList[0], {
            type: "photo",
            extInfo: "{}",
            action: undefined,
            params: undefined,
            title: "",
            href: undefined,
            thumb: undefined,
            description: undefined,
            catId: 3,
            id: -1,
            childNumber: 2,
            remains: undefined,
            zinstantData: undefined,
            zinstantMsg: "z",
        });
        assert.equal(meta.attachsList[1].params, "params-2");
        assert.equal(meta.attachsList[1].type, undefined, "an optional field not sent is undefined");
        assert.deepStrictEqual(meta.mentionsList, [{ uid: "user-2", pos: 0, len: 4, type: 1 }]);
        assert.deepStrictEqual(meta.reference, { type: 7, data: "ref" });
        assert.deepStrictEqual(meta.quote, {
            attach: "att",
            ownerId: "owner-3",
            ts: -42,
            fromD: "from",
            cliMsgId: 99,
            globalMsgId: BIG_U64.toString(),
            msg: "quoted",
            cliMsgType: 1,
            ttl: 0,
            partialQuote: "part",
        });
        assert.deepStrictEqual(meta.property, { size: 12, color: undefined, type: undefined, subType: 3, ext: "ext" });
        assert.equal(meta.ttl, 86400);
    });

    it("absent sub-messages and plain fields read as toObject() gives them", () => {
        const m = decodeMessageChunk(msg(fm(2, fm(2)))).partitionsList[0].messagesList[0];
        assert.deepStrictEqual(m, {
            senderId: "",
            clientId: 0,
            msgStatus: 0,
            msgType: 0,
            timestamp: 0,
            globalId: "0",
            content: "",
            meta: undefined,
        });
        const meta = decodeMessageChunk(msg(fm(2, fm(2, fm(8))))).partitionsList[0].messagesList[0].meta;
        assert.deepStrictEqual(meta, {
            attachsList: [],
            mentionsList: [],
            reference: undefined,
            quote: undefined,
            property: undefined,
            ttl: undefined,
        });
    });

    it("a conversation chunk: enum, bool, uint64 and uint64 text", () => {
        const out = decodeConversationChunk(
            msg(
                fv(1, 1),
                fm(2, fs(1, "conv-1"), fv(2, 2), fv(3, 1), fv(4, 1234), fv(5, BIG_U64), fv(6, 77)),
                fm(2, fs(1, "conv-2")),
            ),
        );
        assert.deepStrictEqual(out, {
            platform: 1,
            conversationsList: [
                {
                    convId: "conv-1",
                    convType: 2,
                    respondedByMe: true,
                    lastTs: 1234,
                    lastGlobalId: BIG_U64.toString(),
                    lastClientId: 77,
                },
                { convId: "conv-2", convType: 0, respondedByMe: false, lastTs: 0, lastGlobalId: "0", lastClientId: 0 },
            ],
        });
    });

    it("small 64-bit values read as text take the short path and the exact one alike", () => {
        const conv = (v) => decodeConversationChunk(msg(fm(2, fv(5, v)))).conversationsList[0].lastGlobalId;
        assert.equal(conv(5), "5");
        assert.equal(conv(2 ** 40 + 3), String(2 ** 40 + 3));
        assert.equal(conv(2n ** 60n + 9n), (2n ** 60n + 9n).toString());
    });

    it("unknown fields of every wire type, packed runs and groups are skipped", () => {
        const unknown = [
            ...fv(15, 123456), // varint
            ...tag(16, 1),
            ...[1, 2, 3, 4, 5, 6, 7, 8], // fixed64
            ...tag(17, 5),
            ...[1, 2, 3, 4], // fixed32
            ...fb(18, [...varint(1), ...varint(300), ...varint(-1)]), // a packed varint run
            ...tag(19, 3),
            ...fv(1, 5),
            ...fs(2, "in a group"),
            ...tag(19, 4), // a group
        ];
        const plain = decodeConversationChunk(msg(fm(2, fs(1, "c"), fv(4, 9))));
        const withUnknown = decodeConversationChunk(
            msg(unknown, fm(2, unknown, fs(1, "c"), unknown, fv(4, 9)), unknown),
        );
        assert.deepStrictEqual(withUnknown, plain);
    });

    it("a known field sent with another wire type is skipped, not misread", () => {
        const out = decodeConversationChunk(msg(fm(2, fb(4, [1, 2, 3]), fv(1, 5), fs(1, "kept"))));
        assert.equal(out.conversationsList[0].lastTs, 0);
        assert.equal(out.conversationsList[0].convId, "kept");
    });

    it("repeated sub-messages keep their order, even interleaved; a value or sub-message seen twice keeps the last", () => {
        const out = decodeMessageChunk(
            msg(fm(2, fs(1, "p1")), fv(1, 1), fm(2, fs(1, "p2")), fv(1, 3), fm(2, fs(1, "p3"))),
        );
        assert.deepStrictEqual(
            out.partitionsList.map((p) => p.id),
            ["p1", "p2", "p3"],
        );
        assert.equal(out.platform, 3);
        const m = decodeMessageChunk(msg(fm(2, fm(2, fm(8, fm(3, fv(1, 1), fs(2, "a")), fm(3, fv(1, 2)))))))
            .partitionsList[0].messagesList[0];
        assert.deepStrictEqual(m.meta.reference, { type: 2, data: "" }, "the second sub-message replaces the first");
    });

    it("bytes that are not a whole message throw", () => {
        assert.throws(() => decodeMessageChunk(Buffer.from([0x12, 0x05, 0x0a])), /truncated/);
        assert.throws(() => decodeMessageChunk(Buffer.from([0x08])), /truncated/);
        assert.throws(
            () =>
                decodeMessageChunk(
                    Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
                ),
            /varint/,
        );
        assert.throws(() => decodeMessageChunk(Buffer.from([0x0e])), /wire type/);
    });

    it("the M / C classes give the same objects as the decoder, through deserializeBinary(...).toObject()", () => {
        const { M, C } = ownProtoCodecs();
        const bytes = msg(fv(1, 2), fullMessage());
        assert.deepStrictEqual(M.SyncChunk.deserializeBinary(bytes).toObject(), decodeMessageChunk(bytes));
        const conv = msg(fm(2, fs(1, "c"), fv(3, 1)));
        assert.deepStrictEqual(
            C.SyncChunk.deserializeBinary(new Uint8Array(conv)).toObject(),
            decodeConversationChunk(conv),
        );
    });
});

// ---- the downloaded protobuf modules, when a copy is at hand ----

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const VENDOR = process.env.ZALO_SYNC_VENDOR_DIR || join(REPO, "agent", "work", "transfer-sync-v2", "vendor");
const vendorFile = (name) => join(VENDOR, name);
const HAVE_PB = existsSync(vendorFile("pb.1y5R.js")) && existsSync(vendorFile("pb.Ho1Y.js"));
const HAVE_WASM = existsSync(vendorFile("libzproto_bg.wasm"));
const HAVE_GLUE = existsSync(vendorFile("vox7.module.js"));
const NO_COPY = "no copy of the downloaded modules in agent/work (gitignored) or ZALO_SYNC_VENDOR_DIR";

describe("our schema against the downloaded protobuf modules, on the same bytes", () => {
    let savedProto;
    let jspb;
    before(() => {
        if (!HAVE_PB) return;
        savedProto = globalThis.proto;
        globalThis.proto = {};
        jspb = loadProtoCodecs({ pbMsg: vendorFile("pb.1y5R.js"), pbConv: vendorFile("pb.Ho1Y.js") });
    });
    after(() => {
        if (HAVE_PB) globalThis.proto = savedProto;
    });

    const corpus = {
        M: [
            msg(),
            msg(fv(1, 2), fullMessage()),
            msg(fm(2, fm(2)), fm(2, fs(1, "p"), fm(2, fs(1, "s"), fm(8, fm(1)))), fv(15, 9)),
            msg(fm(2, fm(2, fv(2, 2n ** 64n - 1n), fv(5, 2n ** 63n), fv(6, -1)))),
        ],
        C: [
            msg(),
            msg(fv(1, 1), fm(2, fs(1, "a"), fv(2, 2), fv(3, 1), fv(4, 5), fv(5, BIG_U64), fv(6, PAST_SAFE))),
            msg(fm(2, fs(1, "b"), fv(16, 3)), fm(2)),
        ],
    };

    for (const cls of ["M", "C"]) {
        it(`${cls}: every hand-encoded chunk reads the same`, { skip: HAVE_PB ? false : NO_COPY }, () => {
            const own = ownProtoCodecs();
            for (const bytes of corpus[cls]) {
                assert.deepStrictEqual(
                    own[cls].SyncChunk.deserializeBinary(bytes).toObject(),
                    jspb[cls].SyncChunk.deserializeBinary(new Uint8Array(bytes)).toObject(),
                );
            }
        });
    }
});

// ---- the interface check ----

describe("the interface check before our loader runs a module", () => {
    it("reads a module's imports and exports with their signatures", () => {
        const iface = wasmInterface(fakeZprotoWasm());
        assert.deepStrictEqual(
            iface.imports.map((i) => [i.module, i.name, i.sig]),
            Object.values(FAKE_IMPORTS).map(([n, sig]) => ["wbg", n, sig]),
        );
        const exp = new Map(iface.exports.map((e) => [e.name, e]));
        assert.equal(exp.get("memory").kind, "memory");
        assert.equal(exp.get("zprotoSync2DecryptMetadata").sig, "i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32->");
        assert.equal(exp.get("__wbindgen_export_2").sig, "i32,i32->i32");
    });

    it("accepts the interface it knows, the allocator found by signature", async () => {
        const bytes = fakeZprotoWasm();
        const check = checkZprotoInterface(bytes, await WebAssembly.compile(bytes));
        assert.deepStrictEqual(check.problems, []);
        assert.equal(check.ok, true);
        assert.deepStrictEqual(check.allocator, {
            malloc: "__wbindgen_export_2",
            free: "__wbindgen_export_1",
            exnStore: "__wbindgen_export_0",
        });
    });

    it("refuses a module missing an export it calls, naming it", () => {
        const check = checkZprotoInterface(fakeZprotoWasm({ dropExports: ["zprotoSync2DecryptMessage"] }));
        assert.equal(check.ok, false);
        assert.deepStrictEqual(check.problems, ["export zprotoSync2DecryptMessage missing"]);
    });

    it("refuses an export whose signature changed", () => {
        const check = checkZprotoInterface(
            fakeZprotoWasm({ exportSigs: { zprotoSync2DecryptMessage: "i32,i32,i32->" } }),
        );
        assert.equal(check.ok, false);
        assert.match(check.problems.join("\n"), /export zprotoSync2DecryptMessage i32,i32,i32->, expected/);
    });

    it("refuses an import it cannot answer: unknown, another signature, another module", () => {
        const unknown = checkZprotoInterface(
            fakeZprotoWasm({ extraImports: [{ name: "__wbg_somethingNew_0123456789abcdef", sig: "->i32" }] }),
        );
        assert.deepStrictEqual(unknown.problems, ["import __wbg_somethingNew_0123456789abcdef ->i32"]);
        const resig = checkZprotoInterface(
            fakeZprotoWasm({ extraImports: [{ name: "__wbindgen_is_string", sig: "i32,i32->i32" }] }),
        );
        assert.deepStrictEqual(resig.problems, ["import __wbindgen_is_string i32,i32->i32"]);
        const other = checkZprotoInterface(
            fakeZprotoWasm({ extraImports: [{ module: "env", name: "__wbindgen_is_string", sig: "i32->i32" }] }),
        );
        assert.deepStrictEqual(other.problems, ["import env.__wbindgen_is_string (function)"]);
    });

    it("a new wasm-bindgen hash alone is accepted when one known import has that name and signature", () => {
        const bumped = checkZprotoInterface(
            fakeZprotoWasm({ renameImports: { __wbg_buffer_609cc3eee51ed158: "__wbg_buffer_aaaaaaaaaaaaaaaa" } }),
        );
        assert.equal(bumped.ok, true, bumped.problems.join("; "));
        // Three known `new` imports take no argument (an array, an error, an object): a new hash cannot say which.
        const ambiguous = checkZprotoInterface(
            fakeZprotoWasm({ extraImports: [{ name: "__wbg_new_bbbbbbbbbbbbbbbb", sig: "->i32" }] }),
        );
        assert.deepStrictEqual(ambiguous.problems, ["import __wbg_new_bbbbbbbbbbbbbbbb ->i32"]);
    });

    it("bytes that are not a module are refused, not thrown", () => {
        const check = checkZprotoInterface(Buffer.from("not wasm at all"));
        assert.equal(check.ok, false);
        assert.match(check.problems[0], /unreadable/);
    });
});

describe("our loader on a module of the interface it knows", () => {
    it("makes a key pair, decrypts a message and a metadata chunk, through the module's own allocator and getters", async () => {
        const own = await loadOwnZproto(fakeZprotoWasm());
        assert.equal(own.ok, true, own.reason);
        const pair = own.zproto.generateKeyPair();
        assert.ok(Buffer.isBuffer(pair.publicKey));
        assert.deepStrictEqual([pair.publicKey.length, pair.privateKey.length], [33, 32]);
        const chunk = Buffer.from("chunk bytes");
        assert.deepStrictEqual(own.zproto.decryptMessage(chunk, Buffer.from("record")).plaintext, chunk);
        const ikPub = Buffer.from([5, 1, 2, 3]);
        const meta = own.zproto.decryptMetadata(Buffer.from("meta"), ikPub, Buffer.alloc(32), Buffer.alloc(32, 1));
        assert.deepStrictEqual(meta.plaintext, Buffer.from("meta"));
        assert.deepStrictEqual(meta.sessionRecord, ikPub);
        // Many calls in a row: the slot on the module's stack is given back each time.
        for (let k = 0; k < 50; k++) {
            assert.deepStrictEqual(own.zproto.decryptMessage(Buffer.from([k]), ikPub).plaintext, Buffer.from([k]));
        }
    });

    it("runs a build whose metadata call takes an optional shared key, and answers the error import it brought", async () => {
        const own = await loadOwnZproto(
            fakeZprotoWasm({ sharedKey: true, extraImports: [{ name: "__wbindgen_error_new", sig: "i32,i32->i32" }] }),
        );
        assert.equal(own.ok, true, own.reason);
        const chunk = Buffer.from("metadata");
        const out = own.zproto.decryptMetadata(chunk, Buffer.alloc(33, 5), Buffer.alloc(32), Buffer.alloc(32));
        assert.deepEqual(out.plaintext, chunk);
        assert.deepEqual(out.sessionRecord, Buffer.alloc(33, 5));
    });

    it("an error the module answers is thrown as an Error", async () => {
        const own = await loadOwnZproto(fakeZprotoWasm());
        assert.throws(() => own.zproto.decryptMessage(Buffer.alloc(0), Buffer.from("r")), Error);
        // and the next call still works
        assert.deepStrictEqual(
            own.zproto.decryptMessage(Buffer.from("ok"), Buffer.from("r")).plaintext,
            Buffer.from("ok"),
        );
    });

    it("a module whose trial fails is refused, with the reason", async () => {
        const own = await loadOwnZproto(fakeZprotoWasm({ trapKeyPair: true }));
        assert.equal(own.ok, false);
        assert.match(own.reason, /^trial failed/);
    });

    it("a module of another interface is not run, the reason naming the difference", async () => {
        const own = await loadOwnZproto(fakeZprotoWasm({ dropExports: ["zprotoSync2DecryptMetadata"] }));
        assert.equal(own.ok, false);
        assert.match(own.reason, /^interface differs: export zprotoSync2DecryptMetadata missing/);
    });
});

// ---- loadCodecs: which codecs run ----

/** A stand-in glue: decrypts by prefixing "G" (so a test can tell it ran), keys filled with 7. */
const GLUE = `"Vox7":function(A,e,t){
var g=function(c){var m=new Uint8Array(c.length+1);m[0]=71;m.set(c,1);return m;};
e.b=async function(){};
e.e=function(){return {publicKey:new Uint8Array(33).fill(7),privateKey:new Uint8Array(32).fill(7),free:function(){}};};
e.j=function(c,p){return {plaintext:g(c),sessionRecord:p,free:function(){}};};
e.i=function(c){return {plaintext:g(c),free:function(){}};};
}`;
/** The same glue, refusing an empty message chunk as the stand-in module does. */
const STRICT_GLUE = GLUE.replace(
    "e.i=function(c){",
    'e.i=function(c){if(c.length===0)throw new Error("glue refuses");',
);
const BROKEN_GLUE = `"Vox7":function(A,e,t){e.b=async function(){throw new Error("glue cannot start");};}`;

/** A stand-in protobuf module whose SyncChunk reads any bytes as `{downloaded: <ns>, length}`. */
const pbStandIn = (id, ns) => `"${id}":function(A,e,t){var p=globalThis.proto;p.Sync2=p.Sync2||{};
p.Sync2.${ns}={SyncChunk:{deserializeBinary:function(b){return {toObject:function(){return {downloaded:"${ns}",length:b.length};}};}}};}`;

describe("loadCodecs: our codecs first, the downloaded ones as fallback", () => {
    let root;
    let savedProto;
    before(() => {
        assertSandboxed(CONFIG_DIR);
        root = mkdtempSync(join(tmpdir(), "zalo-own-codecs-"));
        savedProto = globalThis.proto;
    });
    after(() => {
        globalThis.proto = savedProto;
        rmSync(root, { recursive: true, force: true });
    });

    /** A cached build `<root>/<id>/` with the given wasm and glue and stand-in protobuf modules. */
    const build = (id, { wasm = fakeZprotoWasm(), glue = GLUE, pb = true } = {}) => {
        const dir = join(root, id);
        mkdirSync(dir, { recursive: true });
        const paths = {
            dir,
            wasm: join(dir, "libzproto_bg.wasm"),
            glue: join(dir, "vox7.glue.js"),
            pbMsg: join(dir, "pb.message.js"),
            pbConv: join(dir, "pb.conversation.js"),
        };
        writeFileSync(paths.wasm, wasm);
        writeFileSync(paths.glue, glue);
        writeFileSync(paths.pbMsg, pb ? pbStandIn("1y5R", "Message") : "not a module");
        writeFileSync(paths.pbConv, pb ? pbStandIn("Ho1Y", "Conversation") : "not a module");
        return paths;
    };
    const logged = () => {
        const lines = [];
        return { lines, log: (m) => lines.push(m) };
    };
    /** The switch that makes the downloaded module decrypt every chunk (our loader first, its glue standing by). */
    const WASM = { ZALO_SYNC_CODECS: "wasm" };

    it("wasm: our loader and schema run the module, said in one line", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(build("own-ok"), { env: WASM, log });
        assert.deepStrictEqual(codecs.source, { crypto: "own-loader", protobuf: "own", reason: null });
        assert.equal(codecs.buildId, "own-ok");
        // Our loader's answers (the stand-in module gives zero keys and the chunk back), not the glue's.
        assert.deepStrictEqual(codecs.zproto.generateKeyPair().publicKey, Buffer.alloc(33));
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("abc"), Buffer.from("r")).plaintext,
            Buffer.from("abc"),
        );
        // Our schema's answer, not the stand-in protobuf module's.
        assert.deepStrictEqual(
            codecs.C.SyncChunk.deserializeBinary(msg(fm(2, fs(1, "c")))).toObject().conversationsList[0].convId,
            "c",
        );
        assert.equal(lines.length, 1);
        assert.match(
            lines[0],
            /^sync codecs: the downloaded decryption module \(built-in loader\), built-in protobuf schema \(build own-ok\) \(ZALO_SYNC_CODECS=wasm\)$/,
        );
    });

    it("wasm, a module of another interface: the downloaded glue runs it, the reason in the one line", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(
            build("iface", { wasm: fakeZprotoWasm({ dropExports: ["zprotoSync2DecryptMessage"] }) }),
            {
                env: WASM,
                log,
            },
        );
        assert.equal(codecs.source.crypto, "downloaded");
        assert.equal(codecs.source.protobuf, "own");
        assert.match(codecs.source.reason, /interface differs: export zprotoSync2DecryptMessage missing/);
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("abc"), Buffer.from("r")).plaintext,
            Buffer.from("Gabc"),
        );
        assert.equal(lines.length, 1);
        assert.match(
            lines[0],
            /the downloaded loader, built-in protobuf schema \(build iface\) \(ZALO_SYNC_CODECS=wasm; built-in loader: interface differs/,
        );
    });

    it("wasm, our loader's trial fails: the downloaded glue runs the module", async () => {
        const codecs = await loadCodecs(build("trap", { wasm: fakeZprotoWasm({ trapKeyPair: true }) }), { env: WASM });
        assert.equal(codecs.source.crypto, "downloaded");
        assert.match(codecs.source.reason, /^trial failed/);
        assert.deepStrictEqual(codecs.zproto.generateKeyPair().publicKey, Buffer.alloc(33, 7));
    });

    it("wasm, both fail: the glue's error is thrown", async () => {
        const paths = build("both", { wasm: fakeZprotoWasm({ trapKeyPair: true }), glue: BROKEN_GLUE });
        await assert.rejects(loadCodecs(paths, { env: WASM }), /glue cannot start/);
    });

    it("by default, both module loaders fail: our decryptor runs alone, said in the one line", async () => {
        const { lines, log } = logged();
        const paths = build("alone", { wasm: fakeZprotoWasm({ trapKeyPair: true }), glue: BROKEN_GLUE });
        const codecs = await loadCodecs(paths, { env: {}, log });
        assert.equal(codecs.source.crypto, "own");
        assert.equal(codecs.source.fallback, null);
        assert.match(codecs.source.reason, /glue cannot start/);
        assert.equal(lines.length, 1);
        assert.match(lines[0], /^sync codecs: built-in decryptor and protobuf schema \(build alone\), no fallback/);
        // Our decryptor's own error, nothing to fall back on.
        assert.throws(() => codecs.zproto.decryptMessage(Buffer.from("abc"), Buffer.from("r")), /sync decrypt:/);
        assert.equal(codecs.zproto.generateKeyPair().publicKey[0], 5);
    });

    it("by default: our decryptor first, the module (our loader) for a chunk it refuses, said in one line", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(build("own-first"), { env: {}, log });
        assert.deepStrictEqual(codecs.source, { crypto: "own", fallback: "own-loader", protobuf: "own", reason: null });
        // The stand-in module answers a chunk with the chunk; ours refuses it, so the module's answer comes back.
        const out = codecs.zproto.decryptMessage(Buffer.from("abc"), Buffer.from("r"));
        assert.deepStrictEqual(out.plaintext, Buffer.from("abc"));
        assert.equal(out.path, "fallback");
        // Key pairs are ours (the stand-in module would give zero keys).
        assert.notDeepStrictEqual(codecs.zproto.generateKeyPair().publicKey, Buffer.alloc(33));
        assert.equal(lines.length, 1);
        assert.match(
            lines[0],
            /^sync codecs: built-in decryptor and protobuf schema \(build own-first\), the downloaded module as fallback$/,
        );
    });

    it("the glue cannot start but ours runs: ours serves alone, a failure of ours is thrown", async () => {
        const codecs = await loadCodecs(build("no-glue", { glue: BROKEN_GLUE }), { env: {} });
        assert.equal(codecs.source.crypto, "own");
        assert.throws(() => codecs.zproto.decryptMessage(Buffer.alloc(0), Buffer.from("r")), Error);
    });

    it("a call ours fails is answered by the glue, which then serves the rest of the run", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(build("switch"), { env: {}, log });
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("x"), Buffer.from("r")).plaintext,
            Buffer.from("x"),
        );
        // The stand-in module answers an empty chunk with an error; the glue answers it.
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.alloc(0), Buffer.from("r")).plaintext,
            Buffer.from("G"),
        );
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("y"), Buffer.from("r")).plaintext,
            Buffer.from("Gy"),
        );
        assert.equal(lines.length, 2);
        assert.match(lines[1], /built-in loader failed where the downloaded one did not/);
    });

    it("a call both fail throws the glue's error and keeps ours", async () => {
        const codecs = await loadCodecs(build("both-call", { glue: STRICT_GLUE }), { env: {} });
        // The stand-in module and this glue both refuse an empty chunk: a bad chunk, not a fault of ours.
        assert.throws(() => codecs.zproto.decryptMessage(Buffer.alloc(0), Buffer.from("r")), /glue refuses/);
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("z"), Buffer.from("r")).plaintext,
            Buffer.from("z"),
        );
    });

    it("a chunk our schema cannot read is read by the downloaded protobuf modules, which then read the rest", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(build("pb-fallback"), { env: {}, log });
        const good = msg(fm(2, fs(1, "c")));
        assert.equal(codecs.C.SyncChunk.deserializeBinary(good).toObject().conversationsList[0].convId, "c");
        const bad = Buffer.from([0x12, 0x09, 0x0a]);
        assert.deepStrictEqual(codecs.C.SyncChunk.deserializeBinary(bad).toObject(), {
            downloaded: "Conversation",
            length: 3,
        });
        assert.deepStrictEqual(codecs.C.SyncChunk.deserializeBinary(good).toObject(), {
            downloaded: "Conversation",
            length: good.length,
        });
        assert.match(lines.at(-1), /built-in schema failed where the downloaded one did not/);
    });

    it("a chunk our schema cannot read and no downloaded protobuf modules: our error is thrown", async () => {
        const codecs = await loadCodecs(build("pb-missing", { pb: false }), { env: {} });
        assert.throws(() => codecs.M.SyncChunk.deserializeBinary(Buffer.from([0x12, 0x09, 0x0a])), /truncated/);
    });

    it("ZALO_SYNC_CODECS=zalo: only the downloaded glue and protobuf modules, said in one line", async () => {
        const { lines, log } = logged();
        const codecs = await loadCodecs(build("forced"), { env: { ZALO_SYNC_CODECS: "zalo" }, log });
        assert.deepStrictEqual(codecs.source, {
            crypto: "downloaded",
            protobuf: "downloaded",
            reason: "ZALO_SYNC_CODECS=zalo",
        });
        assert.deepStrictEqual(
            codecs.zproto.decryptMessage(Buffer.from("a"), Buffer.from("r")).plaintext,
            Buffer.from("Ga"),
        );
        assert.deepStrictEqual(codecs.M.SyncChunk.deserializeBinary(Buffer.from("abcd")).toObject(), {
            downloaded: "Message",
            length: 4,
        });
        assert.equal(lines.length, 1);
        assert.match(lines[0], /the downloaded loader and protobuf modules \(build forced\) \(ZALO_SYNC_CODECS=zalo\)/);
    });

    it("the switch: `zalo` forces the downloaded ones, `wasm` the module, in any case; anything else is ours", () => {
        assert.equal(resolveSyncCodecs({}), "own");
        assert.equal(resolveSyncCodecs({ ZALO_SYNC_CODECS: "own" }), "own");
        assert.equal(resolveSyncCodecs({ ZALO_SYNC_CODECS: " Zalo " }), "zalo");
        assert.equal(resolveSyncCodecs({ ZALO_SYNC_CODECS: "WASM" }), "wasm");
        assert.equal(resolveSyncCodecs({ ZALO_SYNC_CODECS: "something" }), "own");
    });
});

describe("our loader on the real module, when a copy is at hand", () => {
    it("passes the interface check and the trial", { skip: HAVE_WASM ? false : NO_COPY }, async () => {
        const bytes = readFileSync(vendorFile("libzproto_bg.wasm"));
        const check = checkZprotoInterface(bytes, await WebAssembly.compile(bytes));
        assert.deepStrictEqual(check.problems, []);
        const own = await loadOwnZproto(bytes);
        assert.equal(own.ok, true, own.reason);
        const pair = own.zproto.generateKeyPair();
        assert.deepStrictEqual([pair.publicKey.length, pair.privateKey.length], [33, 32]);
    });

    it(
        "our loader and the downloaded glue refuse the same garbage chunk",
        { skip: HAVE_WASM && HAVE_GLUE ? false : NO_COPY },
        async () => {
            const bytes = readFileSync(vendorFile("libzproto_bg.wasm"));
            const own = await loadOwnZproto(bytes);
            assert.equal(own.ok, true, own.reason);
            const forced = await loadCodecs(
                {
                    wasm: vendorFile("libzproto_bg.wasm"),
                    glue: vendorFile("vox7.module.js"),
                    pbMsg: vendorFile("pb.1y5R.js"),
                    pbConv: vendorFile("pb.Ho1Y.js"),
                },
                { mode: "zalo" },
            );
            const garbage = Buffer.alloc(200, 3);
            const record = Buffer.alloc(64, 4);
            assert.throws(() => own.zproto.decryptMessage(garbage, record));
            assert.throws(() => forced.zproto.decryptMessage(garbage, record));
            // Both make keys of the same shape.
            const a = own.zproto.generateKeyPair();
            const b = forced.zproto.generateKeyPair();
            assert.deepStrictEqual(
                [a.publicKey.length, a.privateKey.length],
                [b.publicKey.length, b.privateKey.length],
            );
            assert.equal(a.publicKey[0], b.publicKey[0], "the same key type byte");
        },
    );
});
