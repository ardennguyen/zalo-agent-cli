/**
 * transfer-sync-v2 crypto/codec assets.
 *
 * Sync batches are decrypted with a wasm-bindgen module (`libzproto`) and
 * decoded with google-protobuf ("jspb") message classes, both served by Zalo's
 * public chat page. Rather than vendor Zalo's proprietary binary into this
 * package, we fetch those pieces from Zalo's own CDN on first use and cache the
 * extracted modules locally (they are ~350 KB total and change only when Zalo
 * updates its chat page). Everything runs in-process in Node — no browser.
 *
 * Pipeline these assets serve (see src/core/sync-v2/index.js):
 *   msgUrl bytes -> [u32 LE len][payload] chunk -> zproto decrypt
 *     (metadata: it.j(chunk, ikPub, ikPriv, ekPriv) -> sessionRecord + plaintext;
 *      message:  it.i(chunk, sessionRecord) -> plaintext)
 *   -> Zstd (node:zlib) -> protobuf SyncChunk.
 */
import fs from "node:fs";
import { basename, resolve } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const APP_ORIGIN = "https://chat.zalo.me";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";

/** Extract one webpack module body `"<id>":function(A,e,t){...}` (or `<id>:function…`) by brace matching. */
function extractModule(src, id) {
    let start = src.indexOf(`"${id}":function(`);
    let sliceFrom = start;
    if (start < 0) {
        start = src.indexOf(`${id}:function(`);
        sliceFrom = start;
    }
    if (start < 0) throw new Error(`sync-v2 module ${id} not found (Zalo's chat page changed?)`);
    const braceStart = src.indexOf("{", src.indexOf("function(", start));
    let depth = 0;
    for (let i = braceStart; i < src.length; i++) {
        const c = src[i];
        if (c === "{") depth++;
        else if (c === "}") {
            depth--;
            if (depth === 0) return src.slice(sliceFrom, i + 1);
        }
    }
    throw new Error(`sync-v2 module ${id} not brace-balanced`);
}

async function fetchText(url) {
    const r = await fetch(url, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
    return r.text();
}
async function fetchBytes(url) {
    const r = await fetch(url, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
}

/**
 * Ensure the extracted assets exist under `cacheDir`, fetching from the CDN
 * once and caching by the sync worker's file hash. Returns absolute paths.
 *
 * @param {string} cacheDir
 * @param {(m: string) => void} [log]
 * @returns {Promise<{dir: string, wasm: string, glue: string, pbMsg: string, pbConv: string}>}
 */
export async function ensureAssets(cacheDir, log = () => {}) {
    // Discover the sync-v2 worker filename from the app shell.
    const html = await fetchText(`${APP_ORIGIN}/`);
    const wm = /__SRC_SYNC_V2_WORKER__\s*=\s*'([^']+)'/.exec(html) || /(sync-v2-worker\.[0-9a-f]+\.js)/.exec(html);
    if (!wm) throw new Error("could not locate sync-v2 worker in Zalo's chat page");
    const workerFile = wm[1];
    const hash = (/\.([0-9a-f]{6,})\.js$/.exec(workerFile) || [, "unknown"])[1];
    const dir = resolve(cacheDir, hash);
    const paths = {
        dir,
        wasm: resolve(dir, "libzproto_bg.wasm"),
        glue: resolve(dir, "vox7.glue.js"),
        pbMsg: resolve(dir, "pb.message.js"),
        pbConv: resolve(dir, "pb.conversation.js"),
    };
    if (
        fs.existsSync(paths.wasm) &&
        fs.existsSync(paths.glue) &&
        fs.existsSync(paths.pbMsg) &&
        fs.existsSync(paths.pbConv)
    )
        return paths;

    log(`fetching transfer-sync-v2 assets (build ${hash}) from ${APP_ORIGIN}…`);
    fs.mkdirSync(dir, { recursive: true });
    const worker = await fetchText(`${APP_ORIGIN}/${workerFile}`);
    // The libzproto glue module id is "Vox7"; message/conversation protobufs are "1y5R"/"Ho1Y".
    fs.writeFileSync(paths.glue, extractModule(worker, "Vox7"));
    fs.writeFileSync(paths.pbMsg, extractModule(worker, "1y5R"));
    fs.writeFileSync(paths.pbConv, extractModule(worker, "Ho1Y"));
    const wasmRef = /libs\/libzproto_wasm_bg\.[0-9a-f]+\.wasm/.exec(worker);
    if (!wasmRef) throw new Error("could not locate libzproto wasm filename in worker");
    fs.writeFileSync(paths.wasm, await fetchBytes(`${APP_ORIGIN}/${wasmRef[0]}`));
    log(`cached sync-v2 assets in ${dir}`);
    return paths;
}

function stripModulePrefix(src, id) {
    src = src.trim();
    if (src.startsWith(`"${id}":`)) return src.slice(`"${id}":`.length);
    if (src.startsWith(`${id}:`)) return src.slice(`${id}:`.length);
    return src;
}

/**
 * The package depends on the google-protobuf release Zalo's sync protocol build is written for (4.x, whose generated
 * code reads strings with `readStringRequireUtf8`). Should an older 3.x runtime be resolved instead (a hoisted or
 * pinned install), these are the 4.x reader and writer methods it lacks, each with the 3.x method that does the same
 * work. `readStringRequireUtf8` reads a length-delimited UTF-8 string, as `readString` does (a 3.x reader decodes a
 * malformed sequence leniently instead of throwing; what Zalo sends is valid UTF-8).
 */
const RUNTIME_ALIASES = {
    BinaryReader: { readStringRequireUtf8: "readString" },
    BinaryWriter: { writeStringRequireUtf8: "writeString" },
};

/**
 * Give the protobuf runtime the methods a newer sync protocol build calls and it lacks ({@link RUNTIME_ALIASES}).
 * Adds only what is missing, so a runtime that has them keeps its own.
 *
 * @param {object} jspb - the google-protobuf module
 * @returns {object} the same module
 */
export function patchProtobufRuntime(jspb) {
    for (const [cls, aliases] of Object.entries(RUNTIME_ALIASES)) {
        const proto = jspb?.[cls]?.prototype;
        if (!proto) continue;
        for (const [name, target] of Object.entries(aliases)) {
            if (typeof proto[name] !== "function" && typeof proto[target] === "function") proto[name] = proto[target];
        }
    }
    return jspb;
}

/** The protobuf runtime the codecs run on: the bundled google-protobuf, patched once. */
function protobufRuntime() {
    return patchProtobufRuntime(require("google-protobuf"));
}

/**
 * The reader and writer methods a build's protobuf sources call (`x.readString(`, `x.writeMessage(`, …) that the
 * runtime has not. A build that calls one would fail every chunk it decodes, so it must fail loudly at load instead.
 *
 * @param {string[]} sources - the build's protobuf module sources
 * @param {object} jspb - the protobuf runtime (google-protobuf)
 * @returns {string[]} the missing method names, sorted
 */
export function missingRuntimeMethods(sources, jspb) {
    const has = (name) =>
        typeof jspb?.BinaryReader?.prototype?.[name] === "function" ||
        typeof jspb?.BinaryWriter?.prototype?.[name] === "function" ||
        typeof jspb?.Message?.[name] === "function";
    const missing = new Set();
    for (const src of sources) {
        for (const m of String(src).matchAll(/\.((?:read|write)[A-Z][A-Za-z0-9]*)\s*\(/g)) {
            if (!has(m[1])) missing.add(m[1]);
        }
    }
    return [...missing].sort();
}

/** Minimal webpack __webpack_require__ shim covering what these modules use. */
function makeRequire(extra) {
    const t = (id) => {
        if (id === "yLpj") return globalThis; // webpack global helper
        if (id === "3UD+") return (m) => m; // wasm default-path helper (unused; we pass bytes)
        if (id === "hRO2") return protobufRuntime(); // jspb + goog runtime
        if (id === "N3ek") return {}; // base proto namespace
        if (extra && extra[id]) return extra[id];
        throw new Error(`sync-v2 asset required an unmocked module: ${id}`);
    };
    t.d = (e, name, getter) => {
        if (!Object.prototype.hasOwnProperty.call(e, name))
            Object.defineProperty(e, name, { enumerable: true, get: getter });
    };
    t.r = () => {};
    t.n = (m) => () => m;
    t.o = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    return t;
}

function runModule(srcFile, id, text = null) {
    const src = stripModulePrefix(text ?? fs.readFileSync(srcFile, "utf8"), id);
    const factory = (0, eval)("(" + src + ")");
    const mod = { exports: {} };
    factory(mod, mod.exports, makeRequire());
    return mod.exports;
}

/**
 * Load the crypto (WASM) + protobuf codecs from cached assets.
 *
 * @param {{dir?: string, wasm: string, glue: string, pbMsg: string, pbConv: string}} paths
 * @returns {Promise<{zproto: object, M: object, C: object, buildId: string|null}>} `buildId`: the sync protocol build
 *   the assets came from (their cache folder's name)
 */
export async function loadCodecs(paths) {
    // ---- protobuf (jspb) codecs first: a build this runtime cannot decode is refused before anything else loads ----
    const proto = loadProtoCodecs(paths);
    // ---- libzproto WASM via the Vox7 wasm-bindgen glue ----
    const it = runModule(paths.glue, "Vox7");
    await it.b(fs.readFileSync(paths.wasm)); // e.b = init(module_or_path); accepts raw bytes
    const u8 = (x) => (x instanceof Uint8Array ? x : new Uint8Array(x));
    const zproto = {
        generateKeyPair() {
            const a = it.e();
            const out = { publicKey: Buffer.from(a.publicKey.slice()), privateKey: Buffer.from(a.privateKey.slice()) };
            a.free();
            return out;
        },
        decryptMetadata(metaChunk, ikPub, ikPriv, ekPriv) {
            const r = it.j(u8(metaChunk), u8(ikPub), u8(ikPriv), u8(ekPriv));
            const out = {
                plaintext: Buffer.from(r.plaintext.slice()),
                sessionRecord: Buffer.from(r.sessionRecord.slice()),
            };
            r.free();
            return out;
        },
        decryptMessage(msgChunk, sessionRecord) {
            const r = it.i(u8(msgChunk), u8(sessionRecord));
            const out = { plaintext: Buffer.from(r.plaintext.slice()) };
            r.free();
            return out;
        },
    };

    return { zproto, ...proto };
}

/**
 * Load the protobuf (jspb) codecs of a build, after checking the runtime has every reader and writer method they call.
 * A build that calls a method the runtime lacks is refused here, naming the method and the build, rather than loaded
 * to fail every chunk it decodes (a restore would then read as empty).
 *
 * @param {{dir?: string, pbMsg: string, pbConv: string}} paths
 * @returns {{M: object, C: object, buildId: string|null}}
 */
export function loadProtoCodecs(paths) {
    const buildId = paths.dir ? basename(paths.dir) : null;
    const msgSrc = fs.readFileSync(paths.pbMsg, "utf8");
    const convSrc = fs.readFileSync(paths.pbConv, "utf8");
    const missing = missingRuntimeMethods([msgSrc, convSrc], protobufRuntime());
    if (missing.length) {
        throw Object.assign(
            new Error(
                `Zalo's sync protocol build ${buildId ?? "unknown"} calls protobuf method(s) this version cannot run ` +
                    `(${missing.join(", ")}) — nothing was restored; update zalo-agent-cli`,
            ),
            { reason: "decode-failed", buildId, missingMethods: missing },
        );
    }
    // The codecs register on a global `proto` namespace.
    if (!globalThis.proto) globalThis.proto = {};
    runModule(paths.pbMsg, "1y5R", msgSrc);
    runModule(paths.pbConv, "Ho1Y", convSrc);
    const M = globalThis.proto?.Sync2?.Message;
    const C = globalThis.proto?.Sync2?.Conversation;
    if (!M?.SyncChunk || !C?.SyncChunk) throw new Error("sync-v2 protobuf codecs failed to load");
    return { M, C, buildId };
}
