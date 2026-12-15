/**
 * The protobuf runtime a sync protocol build's codecs run on, and what happens when a build's chunks do not decode.
 *
 * - A build whose generated code reads strings with `readStringRequireUtf8` decodes (the runtime has it, or is given
 *   it).
 * - A build that calls a reader or writer method the runtime lacks is refused at load, naming the method and the
 *   build, instead of failing every chunk it decodes.
 * - A batch whose chunks do not decode is counted, so a caller can tell one bad chunk from a batch that did not
 *   decode at all; the restore's outcome then says decode-failed, never a settled or empty window.
 *
 * The builds here are hand-written stand-ins in the webpack module form the real ones come in.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { loadProtoCodecs, missingRuntimeMethods, patchProtobufRuntime } from "../../src/zalo/transfer-sync/assets.js";
import { decodeBatch, decodeFailedSystematically } from "../../src/zalo/transfer-sync/decode.js";
import { describeRestoreOutcome } from "../../src/core/sync-v2/index.js";

const require = createRequire(import.meta.url);
const jspb = require("google-protobuf");

/**
 * A stand-in protobuf module of a build: `proto.Sync2.<ns>.SyncChunk` with one string field (1), read with
 * `readMethod`.
 */
function pbModule(id, ns, readMethod) {
    return `"${id}":function(A,e,t){var j=t("hRO2");var p=globalThis.proto;p.Sync2=p.Sync2||{};
function SyncChunk(){this.text="";}
SyncChunk.prototype.toObject=function(){return {text:this.text};};
SyncChunk.deserializeBinary=function(bytes){var reader=new j.BinaryReader(bytes);var m=new SyncChunk();
while(reader.nextField()){if(reader.isEndGroup())break;switch(reader.getFieldNumber()){
case 1:m.text=reader.${readMethod}();break;default:reader.skipField();}}return m;};
SyncChunk.prototype.serializeBinary=function(){var writer=new j.BinaryWriter();writer.writeString(1,this.text);return writer.getResultBuffer();};
p.Sync2.${ns}={SyncChunk:SyncChunk};}`;
}

/** Write a stand-in build into `<root>/<buildId>/` and give its paths. */
function writeBuild(root, buildId, readMethod) {
    const dir = join(root, buildId);
    mkdirSync(dir, { recursive: true });
    const pbMsg = join(dir, "pb.message.js");
    const pbConv = join(dir, "pb.conversation.js");
    writeFileSync(pbMsg, pbModule("1y5R", "Message", readMethod));
    writeFileSync(pbConv, pbModule("Ho1Y", "Conversation", readMethod));
    return { dir, pbMsg, pbConv };
}

/** One batch blob of `[u32 LE length][chunk]` frames. */
function blobOf(chunks) {
    return Buffer.concat(
        chunks.flatMap((c) => {
            const len = Buffer.alloc(4);
            len.writeUInt32LE(c.length);
            return [len, Buffer.from(c)];
        }),
    );
}

/** Codecs whose decryption hands the chunk back and whose protobuf class is `klass`. */
const passThrough = (klass) => ({
    zproto: {
        decryptMetadata: (chunk) => ({ sessionRecord: Buffer.from("session"), plaintext: Buffer.from(chunk) }),
        decryptMessage: (chunk) => ({ plaintext: Buffer.from(chunk) }),
    },
    M: klass,
    C: klass,
});
const keys = { ikPub: Buffer.alloc(32), ikPriv: Buffer.alloc(32), ekPriv: Buffer.alloc(32) };

describe("the protobuf runtime of a sync protocol build", () => {
    let root;
    let savedProto;

    before(() => {
        assertSandboxed(CONFIG_DIR);
        root = mkdtempSync(join(tmpdir(), "zalo-codec-compat-"));
        savedProto = globalThis.proto;
    });
    after(() => {
        globalThis.proto = savedProto;
        rmSync(root, { recursive: true, force: true });
    });

    it("the runtime has readStringRequireUtf8, which newer builds read every string with", () => {
        assert.equal(typeof jspb.BinaryReader.prototype.readStringRequireUtf8, "function");
    });

    it("a runtime without readStringRequireUtf8 is given it, reading as readString does; one with it keeps its own", () => {
        function OldReader() {}
        OldReader.prototype.readString = function () {
            return "read-as-string";
        };
        function OldWriter() {}
        OldWriter.prototype.writeString = function () {};
        const old = { BinaryReader: OldReader, BinaryWriter: OldWriter };
        patchProtobufRuntime(old);
        assert.equal(new OldReader().readStringRequireUtf8(), "read-as-string");
        assert.equal(typeof OldWriter.prototype.writeStringRequireUtf8, "function");

        const own = () => "own";
        function NewReader() {}
        NewReader.prototype.readString = () => "string";
        NewReader.prototype.readStringRequireUtf8 = own;
        patchProtobufRuntime({ BinaryReader: NewReader });
        assert.equal(NewReader.prototype.readStringRequireUtf8, own);
    });

    it("a build that reads strings with readStringRequireUtf8 loads and decodes them, UTF-8 intact", () => {
        globalThis.proto = {};
        const paths = writeBuild(root, "fakebuildnew", "readStringRequireUtf8");
        const { M, C, buildId } = loadProtoCodecs(paths);
        assert.equal(buildId, "fakebuildnew");
        const text = "xin chào — fake text ✓";
        const msg = new M.SyncChunk();
        msg.text = text;
        const bytes = msg.serializeBinary();
        assert.deepEqual(M.SyncChunk.deserializeBinary(bytes).toObject(), { text });
        assert.deepEqual(C.SyncChunk.deserializeBinary(bytes).toObject(), { text });

        // And through the batch decoder, as a restore runs it: every chunk decoded, none failed.
        const out = decodeBatch(blobOf([bytes, bytes]), { batchType: 2, keys }, passThrough(M), "M");
        assert.deepEqual(
            out.objs.map((o) => o.text),
            [text, text],
        );
        assert.deepEqual(out.stats, { chunks: 2, failed: 0, firstError: null });
    });

    it("a build that calls a reader method the runtime lacks is refused at load, naming the method and the build", () => {
        globalThis.proto = {};
        const paths = writeBuild(root, "fakebuildodd", "readSomethingNewer");
        assert.throws(
            () => loadProtoCodecs(paths),
            (e) => {
                assert.equal(e.reason, "decode-failed");
                assert.equal(e.buildId, "fakebuildodd");
                assert.deepEqual(e.missingMethods, ["readSomethingNewer"]);
                assert.match(e.message, /fakebuildodd/);
                assert.match(e.message, /readSomethingNewer/);
                return true;
            },
        );
        assert.equal(globalThis.proto?.Sync2, undefined, "nothing of the refused build was loaded");
    });

    it("the scan finds reader and writer calls only, and only the missing ones", () => {
        const src =
            'a.readString();b.readStringRequireUtf8();w.writeString(1,x);w.writeOddThing(2,y);c.readerOf();"readNope("';
        assert.deepEqual(missingRuntimeMethods([src], jspb), ["writeOddThing"]);
    });
});

describe("chunks that do not decode", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    const ok = { SyncChunk: { deserializeBinary: (b) => ({ toObject: () => JSON.parse(Buffer.from(b).toString()) }) } };
    const throwing = {
        SyncChunk: {
            deserializeBinary: () => {
                throw new TypeError("reader.readSomethingNewer is not a function");
            },
        },
    };

    it("a batch none of whose chunks decode is counted as failed throughout, with the first reason", () => {
        const out = decodeBatch(
            blobOf(["{}", '{"a":1}', '{"b":2}']),
            { batchType: 2, keys },
            passThrough(throwing),
            "C",
        );
        assert.deepEqual(out.objs, []);
        assert.equal(out.stats.chunks, 3);
        assert.equal(out.stats.failed, 3);
        assert.match(out.stats.firstError, /TypeError: reader\.readSomethingNewer is not a function/);
        assert.equal(decodeFailedSystematically(out.stats), true);
    });

    it("one bad chunk among good ones is skipped and counted, and is not a failed batch", () => {
        const out = decodeBatch(
            blobOf(['{"a":1}', "not json", '{"b":2}']),
            { batchType: 2, keys },
            passThrough(ok),
            "C",
        );
        assert.deepEqual(out.objs, [{ a: 1 }, { b: 2 }]);
        assert.equal(out.stats.chunks, 3);
        assert.equal(out.stats.failed, 1);
        assert.equal(decodeFailedSystematically(out.stats), false);
    });

    it("a clear majority failing is systematic; half, or an empty batch, is not", () => {
        assert.equal(decodeFailedSystematically({ chunks: 10, failed: 6 }), true);
        assert.equal(decodeFailedSystematically({ chunks: 10, failed: 5 }), false);
        assert.equal(decodeFailedSystematically({ chunks: 0, failed: 0 }), false);
        assert.equal(decodeFailedSystematically(null), false);
    });

    it("a restore whose message sessions did not decode ends decode-failed, never complete", () => {
        const base = { finished: 3, total: 3, confirmed: true, messagesSaved: 0 };
        const failed = describeRestoreOutcome({
            ...base,
            decodeFailedSessions: 3,
            decodeError: "TypeError: x is not a function",
            buildId: "fakebuild02",
        });
        assert.equal(failed.reason, "decode-failed");
        assert.match(failed.error, /could not be decoded/);
        assert.match(failed.error, /fakebuild02/);
        assert.match(failed.error, /x is not a function/);
        // What did decode is kept, but the run is not a success.
        assert.equal(describeRestoreOutcome({ ...base, messagesSaved: 5, decodeFailedSessions: 1 }).reason, "partial");
        assert.equal(describeRestoreOutcome(base).reason, "complete");
    });
});
