/**
 * The decryption assets a restore needs (./src/zalo/transfer-sync/assets.js `ensureAssets`): fetched once per build
 * from Zalo's chat page into a cache shared by the host, cut out of the sync worker by module id or, when a re-bundle
 * renamed them, by content, and taken from the newest complete cached build whenever the page, a download or the
 * extraction fails.
 *
 * The page, the worker bundle and the wasm here are hand-written stand-ins served by an injected fetch; nothing
 * reaches the network.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { ensureAssets, extractSyncModules, loadProtoCodecs } from "../../src/zalo/transfer-sync/assets.js";

const ORIGIN = "https://chat.zalo.me";
const WASM_FILE = "libs/libzproto_wasm_bg.0a1b2c3d4e5f.wasm";
/** A stand-in wasm: the wasm magic and version, then a marker. */
const WASM = Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), Buffer.from("FAKEWASM")]);

/** The stand-in modules of a build, each with a marker naming what it is. */
const GLUE = `function(A,e,t){var w={__wbindgen_throw:function(){}};function j(){return {sessionRecord:"FAKE_GLUE",plaintext:1}}t.d(e,"j",function(){return j})}`;
const PB_MSG = `function(A,e,t){var p=globalThis.proto;proto.Sync2.Message.SyncChunk=function(A){this.k="FAKE_PB_MSG"}}`;
const PB_CONV = `function(A,e,t){var p=globalThis.proto;proto.Sync2.Conversation.SyncChunk=function(A){this.k="FAKE_PB_CONV"}}`;
/** A module whose strings, comment and regex hold unmatched braces: a plain brace count runs past its end. */
const TRICKY = `function(A,e,t){var s="{{";var r=/[{]+/g;var c='}{';/* { */var x=a/2;e.f=function(){return s+r+c+x}}`;
/** A module that names the message namespace without defining its SyncChunk. */
const DECOY = `function(A,e,t){proto.Sync2.Message.Reference=function(){};var q=proto.Sync2.Message.SyncChunk}`;

/** A sync worker bundle holding the modules under `ids` (glue, message, conversation). */
function workerBundle({ glue = "Vox7", msg = "1y5R", conv = "Ho1Y", withGlue = true } = {}) {
    const mods = [`Aa00:${TRICKY}`, `"Bb11":${DECOY}`];
    if (withGlue) mods.push(`${glue}:${GLUE}`);
    mods.push(`"${msg}":${PB_MSG}`, `${conv}:${PB_CONV}`);
    return `(self.webpackChunk=self.webpackChunk||[]).push([[7],{${mods.join(",")}}]);var u="${WASM_FILE}";`;
}

/** The chat page announcing worker build `hash`. */
const pageFor = (hash) => `<html><script>window.__SRC_SYNC_V2_WORKER__ = 'sync-v2-worker.${hash}.js';</script></html>`;

/**
 * A fetch serving `routes` (path -> body, or a number for an error status, or an Error to reject with), counting
 * the calls by path.
 */
function fakeFetch(routes) {
    const calls = [];
    const fn = async (url) => {
        const path = url.slice(ORIGIN.length + 1);
        calls.push(path);
        const r = routes[path];
        if (r instanceof Error) throw r;
        if (r === undefined || typeof r === "number") {
            return { ok: false, status: r ?? 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
        }
        const buf = Buffer.isBuffer(r) ? r : Buffer.from(r);
        return {
            ok: true,
            status: 200,
            text: async () => buf.toString(),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
        };
    };
    fn.calls = calls;
    return fn;
}

/** Routes for a healthy page serving build `hash` with `bundle`. */
const healthy = (hash, bundle = workerBundle()) => ({
    "": pageFor(hash),
    [`sync-v2-worker.${hash}.js`]: bundle,
    [WASM_FILE]: WASM,
});

/** Put a complete cached build `name` under `root`, its files dated `secondsAgo`. */
function cacheBuild(root, name, secondsAgo, { complete = true } = {}) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const files = { "libzproto_bg.wasm": WASM, "vox7.glue.js": `"Vox7":${GLUE}`, "pb.message.js": `"1y5R":${PB_MSG}` };
    if (complete) files["pb.conversation.js"] = `"Ho1Y":${PB_CONV}`;
    const when = new Date(Date.now() - secondsAgo * 1000);
    for (const [f, body] of Object.entries(files)) {
        writeFileSync(join(dir, f), body);
        utimesSync(join(dir, f), when, when);
    }
    return dir;
}

describe("ensureAssets: the decryption assets of a restore", () => {
    let root;
    let hostCache;
    let accountCache;
    let lines;
    const log = (m) => lines.push(m);

    before(() => assertSandboxed(CONFIG_DIR));
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "zalo-sync-assets-"));
        hostCache = join(root, "sync-assets");
        accountCache = join(root, "accounts", "acct", "sync", "zproto-cache");
        lines = [];
    });
    after(() => {
        if (root) rmSync(root, { recursive: true, force: true });
    });

    it("fetches the current build once into the host cache, every file in place, no temporary folder left", async () => {
        const fetch = fakeFetch(healthy("abc123def456"));
        const paths = await ensureAssets(hostCache, log, { fetch, fallbackDirs: [accountCache] });
        assert.equal(paths.dir, join(hostCache, "abc123def456"));
        assert.deepEqual(readFileSync(paths.wasm), WASM);
        assert.equal(readFileSync(paths.glue, "utf8"), `"Vox7":${GLUE}`);
        assert.equal(readFileSync(paths.pbMsg, "utf8"), `"1y5R":${PB_MSG}`);
        assert.equal(readFileSync(paths.pbConv, "utf8"), `"Ho1Y":${PB_CONV}`);
        assert.deepEqual(readdirSync(hostCache), ["abc123def456"]);

        // The next restore finds the build cached: only the page is read.
        const again = fakeFetch(healthy("abc123def456"));
        assert.deepEqual(await ensureAssets(hostCache, log, { fetch: again }), paths);
        assert.deepEqual(again.calls, [""]);
    });

    it("the current build already in an account's older cache is used from there, nothing downloaded", async () => {
        const dir = cacheBuild(accountCache, "abc123def456", 60);
        const fetch = fakeFetch(healthy("abc123def456"));
        const paths = await ensureAssets(hostCache, log, { fetch, fallbackDirs: [accountCache] });
        assert.equal(paths.dir, dir);
        assert.deepEqual(fetch.calls, [""]);
    });

    it("module ids renamed by a re-bundle: each module is found by what it holds and saved under the known id", async () => {
        const bundle = workerBundle({ glue: "Zq9X", msg: "Aa1B", conv: "Cc2D" });
        const paths = await ensureAssets(hostCache, log, { fetch: fakeFetch(healthy("fedcba987654", bundle)) });
        assert.equal(readFileSync(paths.glue, "utf8"), `"Vox7":${GLUE}`);
        assert.equal(readFileSync(paths.pbMsg, "utf8"), `"1y5R":${PB_MSG}`);
        assert.equal(readFileSync(paths.pbConv, "utf8"), `"Ho1Y":${PB_CONV}`);
    });

    it("a module whose strings and regex hold braces does not swallow the module after it", () => {
        // The glue follows the tricky module directly and is looked for by content only.
        const out = extractSyncModules(workerBundle({ glue: "Zq9X" }));
        assert.equal(out.glue, `"Vox7":${GLUE}`);
    });

    it("the page is down: the newest complete cached build is used, said in one log line", async () => {
        cacheBuild(accountCache, "111111aaaaaa", 3600);
        cacheBuild(hostCache, "222222bbbbbb", 600);
        cacheBuild(hostCache, "333333cccccc", 10, { complete: false }); // newest, but a file is missing
        const fetch = fakeFetch({ "": 503 });
        const paths = await ensureAssets(hostCache, log, { fetch, fallbackDirs: [accountCache] });
        assert.equal(paths.dir, join(hostCache, "222222bbbbbb"));
        assert.ok(existsSync(paths.pbConv));
        assert.equal(lines.length, 1);
        assert.match(lines[0], /222222bbbbbb/);
        assert.match(lines[0], /503/);
    });

    it("the page unreachable: an account's older cache is enough", async () => {
        const dir = cacheBuild(accountCache, "111111aaaaaa", 3600);
        const fetch = fakeFetch({ "": new TypeError("fetch failed") });
        const paths = await ensureAssets(hostCache, log, { fetch, fallbackDirs: [accountCache] });
        assert.equal(paths.dir, dir);
        assert.match(lines.at(-1), /111111aaaaaa.*fetch failed/);
    });

    it("the worker or the wasm download fails: the cached build is used and nothing half-written is left", async () => {
        cacheBuild(hostCache, "222222bbbbbb", 600);
        for (const routes of [
            { ...healthy("444444dddddd"), "sync-v2-worker.444444dddddd.js": 500 },
            { ...healthy("444444dddddd"), [WASM_FILE]: 404 },
            { ...healthy("444444dddddd"), [WASM_FILE]: "<html>not found</html>" },
        ]) {
            const paths = await ensureAssets(hostCache, log, { fetch: fakeFetch(routes) });
            assert.equal(paths.dir, join(hostCache, "222222bbbbbb"));
            assert.deepEqual(readdirSync(hostCache), ["222222bbbbbb"]);
        }
    });

    it("a module found neither by id nor by content is an extraction failure: the cached build is used", async () => {
        cacheBuild(hostCache, "222222bbbbbb", 600);
        const bundle = workerBundle({ withGlue: false });
        const paths = await ensureAssets(hostCache, log, { fetch: fakeFetch(healthy("555555eeeeee", bundle)) });
        assert.equal(paths.dir, join(hostCache, "222222bbbbbb"));
        assert.match(lines.at(-1), /222222bbbbbb.*Vox7/);
    });

    it("nothing cached and the page down: the restore fails with the page's error, as before", async () => {
        await assert.rejects(
            ensureAssets(hostCache, log, { fetch: fakeFetch({ "": 503 }), fallbackDirs: [accountCache] }),
            /GET https:\/\/chat\.zalo\.me\/ -> 503/,
        );
        assert.equal(existsSync(hostCache), false);
    });

    it("nothing cached and a module missing: the extraction error names the module", async () => {
        const bundle = workerBundle({ withGlue: false });
        await assert.rejects(
            ensureAssets(hostCache, log, { fetch: fakeFetch(healthy("555555eeeeee", bundle)) }),
            /module Vox7 \(glue\) not found/,
        );
        assert.deepEqual(readdirSync(hostCache), []);
    });
});

describe("loading a cached build saved under another module id", () => {
    let root;
    let savedProto;
    before(() => {
        assertSandboxed(CONFIG_DIR);
        root = mkdtempSync(join(tmpdir(), "zalo-sync-assets-load-"));
        savedProto = globalThis.proto;
    });
    after(() => {
        globalThis.proto = savedProto;
        rmSync(root, { recursive: true, force: true });
    });

    it("the module's key, quoted or not, is dropped whatever the id", () => {
        globalThis.proto = {};
        const dir = join(root, "666666ffffff");
        mkdirSync(dir);
        const mod = (ns) =>
            `function(A,e,t){var p=globalThis.proto;p.Sync2=p.Sync2||{};p.Sync2.${ns}={SyncChunk:function(){}};}`;
        writeFileSync(join(dir, "pb.message.js"), `Zz99:${mod("Message")}`);
        writeFileSync(join(dir, "pb.conversation.js"), `"Yy88":${mod("Conversation")}`);
        const { M, C, buildId } = loadProtoCodecs({
            dir,
            pbMsg: join(dir, "pb.message.js"),
            pbConv: join(dir, "pb.conversation.js"),
        });
        assert.equal(buildId, "666666ffffff");
        assert.equal(typeof M.SyncChunk, "function");
        assert.equal(typeof C.SyncChunk, "function");
    });
});
