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
 * The cache is one folder per sync protocol build (`<cacheDir>/<build>/`, written to a temporary folder and renamed
 * into place, so a half-written set is never read). When the page, a download or the extraction fails, the newest
 * complete set already cached (in `cacheDir` or a fallback folder the caller names) is used instead, with one log
 * line saying which build and why; only with nothing cached does the restore fail.
 *
 * Pipeline these assets serve (see src/core/sync-v2/index.js):
 *   msgUrl bytes -> [u32 LE len][payload] chunk -> zproto decrypt
 *     (metadata: it.j(chunk, ikPub, ikPriv, ekPriv) -> sessionRecord + plaintext;
 *      message:  it.i(chunk, sessionRecord) -> plaintext)
 *   -> Zstd (node:zlib) -> protobuf SyncChunk.
 *
 * `loadCodecs` decrypts with our own decryptor (./sync-cipher.js) and reads chunks with our own protobuf schema
 * (./sync-schema.js). The downloaded decryption module, run by our own loader (./zproto-loader.js) with the downloaded
 * glue standing by, decrypts a chunk ours cannot; `ZALO_SYNC_CODECS=wasm` makes the module decrypt everything, and
 * `ZALO_SYNC_CODECS=zalo` uses only the downloaded glue and protobuf modules.
 */
import fs from "node:fs";
import { basename, resolve } from "node:path";
import { createRequire } from "node:module";
import { ownProtoCodecs } from "./sync-schema.js";
import { loadOwnZproto } from "./zproto-loader.js";
import * as ownCipher from "./sync-cipher.js";

const require = createRequire(import.meta.url);
const APP_ORIGIN = "https://chat.zalo.me";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";
/** How long one page or file download may take before the cached set is used instead. */
const FETCH_TIMEOUT_MS = 30_000;

/** The four files of one cached build, by role, and the file each is kept in. */
const ASSET_FILES = {
    wasm: "libzproto_bg.wasm",
    glue: "vox7.glue.js",
    pbMsg: "pb.message.js",
    pbConv: "pb.conversation.js",
};

/**
 * The webpack modules a build is cut into, each found first by the id it has carried so far and, when a re-bundle
 * renamed it, by what it contains: the wasm-bindgen glue whose decrypt functions hand back `sessionRecord` and
 * `plaintext` (what `loadCodecs` reads), and the protobuf modules that define the `SyncChunk` class of the message
 * and conversation namespaces (what the decoder deserializes). The file is saved under the id below whatever the
 * module was called, so loading never depends on the id.
 */
const MODULES = {
    glue: {
        id: "Vox7",
        matches: (body) => body.includes("__wbindgen") && body.includes("sessionRecord") && body.includes("plaintext"),
    },
    pbMsg: { id: "1y5R", matches: (body) => /Sync2\.Message\.SyncChunk\s*=\s*function/.test(body) },
    pbConv: { id: "Ho1Y", matches: (body) => /Sync2\.Conversation\.SyncChunk\s*=\s*function/.test(body) },
};

/** Characters after which a `/` starts a regular expression literal rather than a division. */
const REGEX_AFTER = new Set([
    "(",
    ",",
    "=",
    ":",
    "[",
    "!",
    "&",
    "|",
    "?",
    "{",
    "}",
    ";",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
    "~",
    "^",
]);

/** Does the word just before index `at` make a following `/` start a regular expression (`return /x/`)? */
function keywordBefore(src, at) {
    const m = /(?:^|[^\w$])(return|typeof|case|in|of|void|delete|throw|else|do|yield|await)\s*$/.exec(
        src.slice(Math.max(0, at - 12), at),
    );
    return Boolean(m);
}

/**
 * The index just past the brace that closes the one opening at `braceStart`, or -1. Braces inside strings, template
 * text, comments and regular expression literals are not counted.
 */
function closingBrace(src, braceStart) {
    if (braceStart < 0) return -1;
    let depth = 0;
    let prev = ""; // the last significant character outside strings and comments
    for (let i = braceStart; i < src.length; i++) {
        const c = src[i];
        if (c === '"' || c === "'" || c === "`") {
            for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
            prev = c;
            continue;
        }
        if (c === "/" && src[i + 1] === "/") {
            while (i < src.length && src[i] !== "\n") i++;
            continue;
        }
        if (c === "/" && src[i + 1] === "*") {
            const end = src.indexOf("*/", i + 2);
            if (end < 0) return -1;
            i = end + 1;
            continue;
        }
        if (c === "/" && (REGEX_AFTER.has(prev) || keywordBefore(src, i))) {
            let inClass = false;
            for (i++; i < src.length; i++) {
                const r = src[i];
                if (r === "\\") i++;
                else if (r === "[") inClass = true;
                else if (r === "]") inClass = false;
                else if (r === "/" && !inClass) break;
                else if (r === "\n") return -1;
            }
            prev = "/";
            continue;
        }
        if (c === "{") depth++;
        else if (c === "}") {
            depth--;
            if (depth === 0) return i + 1;
        }
        if (!/\s/.test(c)) prev = c;
    }
    return -1;
}

/**
 * The body `function(A,e,t){...}` of the webpack module `<id>` (written `"<id>":function(` or `<id>:function(`), by
 * brace matching, or null when the bundle has no such module or it cannot be cut cleanly.
 */
function moduleById(src, id) {
    for (const key of [`"${id}":function(`, `${id}:function(`]) {
        let at = src.indexOf(key);
        // An unquoted id must not be the tail of a longer name.
        while (at > 0 && !key.startsWith('"') && /[\w$+/]/.test(src[at - 1])) at = src.indexOf(key, at + 1);
        if (at < 0) continue;
        const fnAt = at + key.length - "function(".length;
        const end = closingBrace(src, src.indexOf("{", fnAt));
        if (end < 0) return null; // not cut cleanly: found by content instead
        return src.slice(fnAt, end);
    }
    return null;
}

/**
 * The smallest webpack module `<id>:function(…){…}` within `src[from, to)` whose body `matches`, or null. A module that
 * matches is searched again inside, so one whose end was misread (swallowing the modules after it) gives way to the
 * real module it swallowed.
 */
function findModule(src, matches, from = 0, to = src.length) {
    const key = /[{,]\s*(?:"([^"\\]{1,64})"|([\w$+/]{1,64}))\s*:\s*function\s*\(/g;
    key.lastIndex = from;
    let best = null;
    let m;
    while ((m = key.exec(src)) && m.index < to) {
        const fnAt = src.indexOf("function", m.index);
        const open = src.indexOf("{", fnAt);
        const end = closingBrace(src, open);
        if (end < 0 || end > to) continue; // not cut cleanly: the scan goes on from just past its key
        const body = src.slice(fnAt, end);
        if (matches(body)) {
            const found = findModule(src, matches, open + 1, end - 1) ?? { id: m[1] ?? m[2], body };
            if (!best || found.body.length < best.body.length) best = found;
        }
        key.lastIndex = end;
    }
    return best;
}

/**
 * Cut the build's modules out of the sync worker bundle: each by its known id, else by its content
 * ({@link MODULES}). Each comes back as `"<known id>":function(…){…}`, the form the loaders read.
 *
 * @param {string} worker - the sync worker bundle's source
 * @returns {{glue: string, pbMsg: string, pbConv: string}}
 * @throws when a module is found neither way
 */
export function extractSyncModules(worker) {
    const out = {};
    for (const [role, { id, matches }] of Object.entries(MODULES)) {
        let body = moduleById(worker, id);
        if (body === null || !matches(body)) body = findModule(worker, matches)?.body ?? null;
        if (body === null) throw new Error(`sync-v2 module ${id} (${role}) not found in the sync worker`);
        out[role] = `"${id}":${body}`;
    }
    return out;
}

async function fetchOk(fetchImpl, url) {
    const r = await fetchImpl(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!r.ok) throw new Error(`GET ${url} -> ${r.status}`);
    return r;
}

/** The paths of the build cached in `dir`. */
function pathsIn(dir) {
    const paths = { dir };
    for (const [role, file] of Object.entries(ASSET_FILES)) paths[role] = resolve(dir, file);
    return paths;
}

/** Does `dir` hold all four files of a build? */
function isComplete(dir) {
    return Object.values(ASSET_FILES).every((file) => {
        try {
            return fs.statSync(resolve(dir, file)).size > 0;
        } catch {
            return false;
        }
    });
}

/** The newest complete build among the folders of `roots` (by its files' time), or null. */
function newestCached(roots) {
    let best = null;
    for (const root of roots) {
        let names;
        try {
            names = fs.readdirSync(root, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const ent of names) {
            if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
            const dir = resolve(root, ent.name);
            if (!isComplete(dir)) continue;
            const time = Math.max(...Object.values(ASSET_FILES).map((file) => fs.statSync(resolve(dir, file)).mtimeMs));
            if (!best || time > best.time) best = { dir, time };
        }
    }
    return best ? pathsIn(best.dir) : null;
}

/** Fetch and extract build `hash` into `dir`, through a temporary folder renamed into place. */
async function downloadBuild(fetchImpl, workerFile, hash, cacheDir, dir) {
    const worker = await (await fetchOk(fetchImpl, `${APP_ORIGIN}/${workerFile}`)).text();
    const modules = extractSyncModules(worker);
    const wasmRef = /libs\/libzproto_wasm_bg\.[0-9a-f]+\.wasm/.exec(worker);
    if (!wasmRef) throw new Error("could not locate libzproto wasm filename in worker");
    const wasm = Buffer.from(await (await fetchOk(fetchImpl, `${APP_ORIGIN}/${wasmRef[0]}`)).arrayBuffer());
    if (wasm.length < 8 || wasm.readUInt32BE(0) !== 0x0061736d)
        throw new Error("libzproto download is not a wasm file");

    const tmp = resolve(cacheDir, `.tmp-${hash}-${process.pid}-${Date.now().toString(36)}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
        const tmpPaths = pathsIn(tmp);
        fs.writeFileSync(tmpPaths.glue, modules.glue);
        fs.writeFileSync(tmpPaths.pbMsg, modules.pbMsg);
        fs.writeFileSync(tmpPaths.pbConv, modules.pbConv);
        fs.writeFileSync(tmpPaths.wasm, wasm);
        // A half-written folder from an older version is replaced; a complete one another process just renamed
        // into place wins.
        if (fs.existsSync(dir) && !isComplete(dir)) fs.rmSync(dir, { recursive: true, force: true });
        try {
            fs.renameSync(tmp, dir);
        } catch (e) {
            if (!isComplete(dir)) throw e;
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

/**
 * Ensure a build's extracted assets exist under `cacheDir`, fetching the current one from Zalo's CDN once and caching
 * it by the sync worker's file hash. When the page, a download or the extraction fails, the newest complete build
 * cached in `cacheDir` or `opts.fallbackDirs` is used, said in one log line; with none, the error is thrown.
 *
 * @param {string} cacheDir - where builds are cached, one folder each (shared by every account of the host)
 * @param {(m: string) => void} [log]
 * @param {object} [opts]
 * @param {string[]} [opts.fallbackDirs] - older cache folders read as fallback sources only, never written
 * @param {typeof fetch} [opts.fetch] - the fetch to use (tests)
 * @returns {Promise<{dir: string, wasm: string, glue: string, pbMsg: string, pbConv: string}>}
 */
export async function ensureAssets(cacheDir, log = () => {}, opts = {}) {
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    const fallbackDirs = (opts.fallbackDirs ?? []).filter(Boolean);
    try {
        // Discover the sync-v2 worker filename from the app shell.
        const html = await (await fetchOk(fetchImpl, `${APP_ORIGIN}/`)).text();
        const wm = /__SRC_SYNC_V2_WORKER__\s*=\s*'([^']+)'/.exec(html) || /(sync-v2-worker\.[0-9a-f]+\.js)/.exec(html);
        if (!wm) throw new Error("could not locate sync-v2 worker in Zalo's chat page");
        const workerFile = wm[1];
        const hash = (/\.([0-9a-f]{6,})\.js$/.exec(workerFile) || [, "unknown"])[1];
        const dir = resolve(cacheDir, hash);
        if (isComplete(dir)) return pathsIn(dir);
        for (const other of fallbackDirs) {
            if (isComplete(resolve(other, hash))) return pathsIn(resolve(other, hash));
        }
        log(`fetching transfer-sync-v2 assets (build ${hash}) from ${APP_ORIGIN}…`);
        fs.mkdirSync(cacheDir, { recursive: true });
        await downloadBuild(fetchImpl, workerFile, hash, cacheDir, dir);
        log(`cached sync-v2 assets in ${dir}`);
        return pathsIn(dir);
    } catch (e) {
        const cached = newestCached([cacheDir, ...fallbackDirs]);
        if (!cached) throw e;
        log(`sync-v2 assets: using cached build ${basename(cached.dir)} (current build unavailable: ${e.message})`);
        return cached;
    }
}

/** Drop the leading `"<id>":` / `<id>:` key of a saved module, leaving its `function(…){…}`. */
function stripModulePrefix(src) {
    return src.trim().replace(/^(?:"[^"\\]*"|[\w$+/]+)\s*:\s*(?=function\b)/, "");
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

function runModule(srcFile, text = null) {
    const src = stripModulePrefix(text ?? fs.readFileSync(srcFile, "utf8"));
    const factory = (0, eval)("(" + src + ")");
    const mod = { exports: {} };
    factory(mod, mod.exports, makeRequire());
    return mod.exports;
}

/** The environment variable that chooses the codecs ({@link resolveSyncCodecs}). */
export const SYNC_CODECS_ENV = "ZALO_SYNC_CODECS";

/**
 * Which codecs a restore runs on, from `ZALO_SYNC_CODECS`:
 *  - `own` (the default): our own decryptor and protobuf schema; the downloaded decryption module (run by our own
 *    loader, the downloaded glue standing by) decrypts any chunk ours cannot, and the downloaded protobuf modules read
 *    any chunk our schema cannot;
 *  - `wasm`: the downloaded decryption module decrypts every chunk (run by our own loader, the glue standing by), with
 *    our own schema;
 *  - `zalo`: the downloaded glue and protobuf modules only.
 * Any other value means `own`.
 *
 * @param {object} [env] - the environment to read, `process.env` by default
 * @returns {"own"|"wasm"|"zalo"}
 */
export function resolveSyncCodecs(env = process.env) {
    const v = String(env?.[SYNC_CODECS_ENV] ?? "")
        .trim()
        .toLowerCase();
    return v === "zalo" || v === "wasm" ? v : "own";
}

/** The three calls a restore makes, on the downloaded glue's exports (`e` key pair, `j` metadata, `i` message). */
function glueZproto(it) {
    const u8 = (x) => (x instanceof Uint8Array ? x : new Uint8Array(x));
    return {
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
}

/** The decryption module run by the glue downloaded beside it (the extraction path). */
async function loadGlueZproto(paths, wasmBytes) {
    const it = runModule(paths.glue);
    await it.b(wasmBytes ?? fs.readFileSync(paths.wasm)); // e.b = init(module_or_path); accepts raw bytes
    return glueZproto(it);
}

/**
 * Our own loader's calls, each retried on the downloaded glue (`standby`) when ours throws. When the glue answers where
 * ours failed, the glue serves the rest of the run; when it fails too, its error is thrown (the chunk is bad).
 */
function withStandby(own, standby, log) {
    let active = own;
    const call = (name, args) => {
        if (active !== own) return active[name](...args);
        try {
            return own[name](...args);
        } catch (e) {
            if (!standby) throw e;
            const out = standby[name](...args);
            active = standby;
            log("sync codecs: the built-in loader failed where the downloaded one did not; using the downloaded one");
            return out;
        }
    };
    return {
        generateKeyPair: (...args) => call("generateKeyPair", args),
        decryptMetadata: (...args) => call("decryptMetadata", args),
        decryptMessage: (...args) => call("decryptMessage", args),
    };
}

/**
 * Our own decryptor (./sync-cipher.js) first, chunk by chunk: a call it fails (a chunk that does not authenticate, or a
 * shape it does not know) is made again on the downloaded module (`fallback`), for that call only. Each result says
 * which side produced it (a non-enumerable `path`: "own" or "fallback"), so a run can count them. With no fallback,
 * our error is thrown; when the fallback fails too, its error is thrown (the chunk is bad).
 *
 * @param {object|null} fallback - the downloaded module's calls (`generateKeyPair`, `decryptMetadata`, `decryptMessage`)
 * @param {object} [cipher] - our decryptor, ./sync-cipher.js by default (a test may pass a stand-in)
 * @returns {object} the same three calls
 */
export function ownDecryptorFirst(fallback, cipher = ownCipher) {
    const mark = (out, path) => Object.defineProperty(out, "path", { value: path, enumerable: false });
    const call = (name, args) => {
        let out;
        try {
            out = cipher[name](...args);
        } catch (e) {
            if (!fallback) throw e;
            return mark({ ...fallback[name](...args) }, "fallback");
        }
        return mark(out, "own");
    };
    return {
        generateKeyPair: () => call("generateKeyPair", []),
        decryptMetadata: (...args) => call("decryptMetadata", args),
        decryptMessage: (...args) => call("decryptMessage", args),
    };
}

/**
 * Our own protobuf schema (./sync-schema.js), each chunk it cannot read retried on the build's downloaded protobuf
 * modules, loaded the first time one is needed. When they read a chunk ours could not, they read the rest of the run.
 */
function schemaWithFallback(paths, log) {
    const own = ownProtoCodecs();
    /** The downloaded modules: undefined until first needed, null when they cannot load. */
    let downloaded;
    let switched = false;
    const fallback = () => {
        if (downloaded === undefined) {
            try {
                downloaded = loadProtoCodecs(paths);
            } catch {
                downloaded = null;
            }
        }
        return downloaded;
    };
    const decodeWith = (codecs, cls, bytes) => {
        const obj = codecs[cls].SyncChunk.deserializeBinary(bytes).toObject();
        return { toObject: () => obj };
    };
    const chunkClass = (cls) => ({
        SyncChunk: {
            deserializeBinary(bytes) {
                if (switched) return decodeWith(downloaded, cls, bytes);
                try {
                    return own[cls].SyncChunk.deserializeBinary(bytes);
                } catch (e) {
                    const d = fallback();
                    if (!d) throw e;
                    const out = decodeWith(d, cls, bytes);
                    switched = true;
                    log(
                        "sync codecs: the built-in schema failed where the downloaded one did not; using the downloaded one",
                    );
                    return out;
                }
            },
        },
    });
    return { M: chunkClass("M"), C: chunkClass("C") };
}

/**
 * Load the decryption and protobuf codecs from a cached build.
 *
 * By default (`own`, {@link resolveSyncCodecs}) chunks are decrypted by our own decryptor (./sync-cipher.js) and read
 * with our own protobuf schema (./sync-schema.js). The downloaded decryption module is the decryptor's fallback, chunk
 * by chunk ({@link ownDecryptorFirst}): it is run by our own loader (./zproto-loader.js), after its imports and exports
 * were checked against the ones that loader knows, and the build's downloaded glue runs it when its interface differs
 * or our loader's trial fails, and stands by for a call our loader fails; the downloaded protobuf modules read a chunk
 * our schema cannot. When the module cannot be loaded at all, our decryptor runs alone. With `wasm` the module decrypts
 * every chunk; with `zalo` only the downloaded ones are used, as before. The choice is said once, through `opts.log`
 * (no content).
 *
 * @param {{dir?: string, wasm: string, glue: string, pbMsg: string, pbConv: string}} paths
 * @param {object} [opts]
 * @param {"own"|"wasm"|"zalo"} [opts.mode] - instead of `ZALO_SYNC_CODECS`
 * @param {object} [opts.env] - where `ZALO_SYNC_CODECS` is read, `process.env` by default
 * @param {(m: string) => void} [opts.log]
 * @returns {Promise<{zproto: object, M: object, C: object, buildId: string|null,
 *   source: {crypto: "own"|"own-loader"|"downloaded", fallback?: "own-loader"|"downloaded"|null,
 *   protobuf: "own"|"downloaded", reason: string|null}}>} `buildId`: the sync protocol build the assets came from
 *   (their cache folder's name); `source`: what decrypts (`own` our decryptor, `own-loader` the downloaded module run
 *   by our loader, `downloaded` the module run by its glue), its fallback, and why the downloaded ones when they run
 */
export async function loadCodecs(paths, opts = {}) {
    const mode = opts.mode ?? resolveSyncCodecs(opts.env);
    const log = opts.log ?? (() => {});
    const buildId = paths.dir ? basename(paths.dir) : null;
    const build = buildId ? ` (build ${buildId})` : "";
    if (mode === "zalo") {
        // protobuf first: a build this runtime cannot decode is refused before anything else loads.
        const proto = loadProtoCodecs(paths);
        const zproto = await loadGlueZproto(paths);
        log(`sync codecs: the downloaded loader and protobuf modules${build} (${SYNC_CODECS_ENV}=zalo)`);
        const source = { crypto: "downloaded", protobuf: "downloaded", reason: `${SYNC_CODECS_ENV}=zalo` };
        return { zproto, ...proto, source };
    }

    let wasmZproto = null;
    let reason = null;
    let loader = "own";
    let wasmError = null;
    try {
        const wasmBytes = fs.readFileSync(paths.wasm);
        // The glue stands by beside our loader: it starts asynchronously, so it must be ready before a (synchronous)
        // decrypt may need it.
        const standby = loadGlueZproto(paths, wasmBytes).then(
            (zproto) => ({ zproto }),
            (error) => ({ error }),
        );
        const own = await loadOwnZproto(wasmBytes);
        const glue = await standby;
        if (own.ok) wasmZproto = withStandby(own.zproto, glue.zproto ?? null, log);
        else if (glue.zproto) {
            wasmZproto = glue.zproto;
            reason = own.reason;
            loader = "downloaded";
        } else throw glue.error;
    } catch (e) {
        // Without the module our decryptor still runs (`own`); `wasm` asked for the module, so it cannot.
        if (mode === "wasm") throw e;
        wasmError = String(e?.message ?? e).slice(0, 160);
    }
    const { M, C } = schemaWithFallback(paths, log);
    if (mode === "wasm") {
        log(
            loader === "own"
                ? `sync codecs: the downloaded decryption module (built-in loader), built-in protobuf schema${build} (${SYNC_CODECS_ENV}=wasm)`
                : `sync codecs: the downloaded loader, built-in protobuf schema${build} (${SYNC_CODECS_ENV}=wasm; built-in loader: ${reason})`,
        );
        return {
            zproto: wasmZproto,
            M,
            C,
            buildId,
            source: { crypto: loader === "own" ? "own-loader" : "downloaded", protobuf: "own", reason },
        };
    }
    const zproto = ownDecryptorFirst(wasmZproto);
    const fallbackSays = wasmZproto
        ? loader === "own"
            ? "the downloaded module as fallback"
            : `the downloaded module and loader as fallback (built-in loader: ${reason})`
        : `no fallback (the downloaded module did not load: ${wasmError})`;
    log(`sync codecs: built-in decryptor and protobuf schema${build}, ${fallbackSays}`);
    return {
        zproto,
        M,
        C,
        buildId,
        source: {
            crypto: "own",
            fallback: wasmZproto ? (loader === "own" ? "own-loader" : "downloaded") : null,
            protobuf: "own",
            reason: reason ?? (wasmZproto ? null : wasmError),
        },
    };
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
    runModule(paths.pbMsg, msgSrc);
    runModule(paths.pbConv, convSrc);
    const M = globalThis.proto?.Sync2?.Message;
    const C = globalThis.proto?.Sync2?.Conversation;
    if (!M?.SyncChunk || !C?.SyncChunk) throw new Error("sync-v2 protobuf codecs failed to load");
    return { M, C, buildId };
}
