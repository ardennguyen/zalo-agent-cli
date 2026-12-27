/**
 * Our own loader for the sync decryption module (`libzproto`, a wasm-bindgen module downloaded with the other
 * decryption assets, never shipped here), written for exactly the three calls a restore makes:
 *
 *  - `zprotoEd25519GenerateKeyPair()` a key pair (a 33-byte public key, a type byte then the key, and a 32-byte
 *    private key);
 *  - `zprotoSync2DecryptMetadata(chunk, ikPub, ikPriv, ekPriv, none)` the session record and the plaintext of a
 *    session's metadata chunk;
 *  - `zprotoSync2DecryptMessage(chunk, sessionRecord)` the plaintext of a message chunk.
 *
 * It follows the wasm-bindgen calling convention: a table of JS values behind small integers, byte arrays copied
 * through the module's own allocator, a `Result` returned through a slot on the module's stack, the decrypted values
 * handed back as objects behind a pointer, read with getters and freed. The module's imports are answered by the
 * functions below, each known by its name and signature.
 *
 * Before anything is instantiated, {@link checkZprotoInterface} compares what the module imports and exports with what
 * this loader knows (names and signatures, read from the binary's own sections and from `WebAssembly.Module`). A
 * module that differs is not run here: ./assets.js `loadCodecs` then loads it with the glue downloaded beside it.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Value types of the wasm binary format, by their byte. */
const VALUE_TYPES = {
    0x7f: "i32",
    0x7e: "i64",
    0x7d: "f32",
    0x7c: "f64",
    0x7b: "v128",
    0x70: "funcref",
    0x6f: "externref",
};

/** Import and export kinds, by their byte. */
const KINDS = ["function", "table", "memory", "global", "tag"];

/**
 * Read the import and export sections of a wasm binary, with each function's signature (`"i32,i32->i32"`).
 *
 * @param {Uint8Array} bytes - the module's bytes
 * @returns {{imports: {module: string, name: string, kind: string, sig?: string}[],
 *   exports: {name: string, kind: string, sig?: string}[]}}
 * @throws on bytes that are not a wasm module this reader can walk
 */
export function wasmInterface(bytes) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (buf.length < 8 || buf[0] !== 0 || buf[1] !== 0x61 || buf[2] !== 0x73 || buf[3] !== 0x6d)
        throw new Error("not a wasm module");
    if (buf[4] !== 1 || buf[5] !== 0 || buf[6] !== 0 || buf[7] !== 0) throw new Error("unknown wasm version");
    let pos = 8;
    const u32 = () => {
        let result = 0;
        let shift = 0;
        for (;;) {
            if (pos >= buf.length) throw new Error("truncated wasm module");
            const b = buf[pos++];
            result += (b & 0x7f) * 2 ** shift;
            if (b < 0x80) return result;
            shift += 7;
            if (shift > 35) throw new Error("malformed wasm integer");
        }
    };
    const name = () => {
        const n = u32();
        if (pos + n > buf.length) throw new Error("truncated wasm module");
        const text = Buffer.from(buf.buffer, buf.byteOffset + pos, n).toString("utf8");
        pos += n;
        return text;
    };
    const valueType = () => {
        const t = VALUE_TYPES[buf[pos++]];
        if (!t) throw new Error("unknown wasm value type");
        return t;
    };
    const limits = () => {
        const flags = u32();
        u32();
        if (flags & 1) u32();
    };

    const types = [];
    const imports = [];
    const functionTypes = [];
    const exports = [];
    while (pos < buf.length) {
        const id = buf[pos++];
        const size = u32();
        const end = pos + size;
        if (end > buf.length) throw new Error("truncated wasm section");
        if (id === 1) {
            for (let i = u32(); i > 0; i--) {
                if (buf[pos++] !== 0x60) throw new Error("unknown wasm type form");
                const params = [];
                for (let n = u32(); n > 0; n--) params.push(valueType());
                const results = [];
                for (let n = u32(); n > 0; n--) results.push(valueType());
                types.push(`${params.join(",")}->${results.join(",")}`);
            }
        } else if (id === 2) {
            for (let i = u32(); i > 0; i--) {
                const module = name();
                const field = name();
                const kind = KINDS[buf[pos++]];
                const entry = { module, name: field, kind };
                if (kind === "function") {
                    entry.type = u32();
                    functionTypes.push(entry.type);
                } else if (kind === "table") {
                    pos++;
                    limits();
                } else if (kind === "memory") limits();
                else if (kind === "global") pos += 2;
                else if (kind === "tag") {
                    pos++;
                    u32();
                } else throw new Error("unknown wasm import kind");
                imports.push(entry);
            }
        } else if (id === 3) {
            for (let i = u32(); i > 0; i--) functionTypes.push(u32());
        } else if (id === 7) {
            for (let i = u32(); i > 0; i--) {
                const field = name();
                const kind = KINDS[buf[pos++]];
                exports.push({ name: field, kind, index: u32() });
            }
        }
        pos = end;
    }
    const sigOf = (typeIndex) => {
        const sig = types[typeIndex];
        if (sig === undefined) throw new Error("wasm function type out of range");
        return sig;
    };
    return {
        imports: imports.map(({ type, ...entry }) =>
            entry.kind === "function" ? { ...entry, sig: sigOf(type) } : entry,
        ),
        exports: exports.map(({ index, ...entry }) => {
            if (entry.kind !== "function") return entry;
            if (functionTypes[index] === undefined) throw new Error("wasm function index out of range");
            return { ...entry, sig: sigOf(functionTypes[index]) };
        }),
    };
}

/** The exports the loader calls, by name, with their signature (a list where builds differ and each is known). */
const REQUIRED_EXPORTS = {
    __wbindgen_add_to_stack_pointer: "i32->i32",
    zprotoEd25519GenerateKeyPair: "i32->",
    zprotoed25519keypair_publicKey: "i32->i32",
    zprotoed25519keypair_privateKey: "i32->i32",
    __wbg_zprotoed25519keypair_free: "i32,i32->",
    // Four byte arrays and an optional text; builds from December 2026 take one more optional byte array (a shared key).
    zprotoSync2DecryptMetadata: [
        "i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32->",
        "i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32->",
    ],
    zprotosyncmetadatadecrypted_plaintext: "i32->i32",
    zprotosyncmetadatadecrypted_sessionRecord: "i32->i32",
    __wbg_zprotosyncmetadatadecrypted_free: "i32,i32->",
    zprotoSync2DecryptMessage: "i32,i32,i32,i32,i32->",
    zprotosyncmessagedecrypted_plaintext: "i32->i32",
    __wbg_zprotosyncmessagedecrypted_free: "i32,i32->",
};

/**
 * The module's own allocator and exception slot. wasm-bindgen exports them as `__wbindgen_malloc` / `_free` /
 * `_exn_store`, or numbered (`__wbindgen_export_<n>`); each is told apart by its signature.
 */
const ALLOCATOR_ROLES = {
    malloc: { names: ["__wbindgen_malloc"], sig: "i32,i32->i32" },
    free: { names: ["__wbindgen_free"], sig: "i32,i32,i32->" },
    exnStore: { names: ["__wbindgen_exn_store"], sig: "i32->" },
};

/**
 * The imports this loader answers: `[name, signature, implementation factory]`. A wasm-bindgen import of a JS binding
 * carries a hash after its name (`__wbg_<name>_<16 hex>`); it is matched by its full name, or, when only the hash
 * changed, by its name and signature if exactly one entry has both.
 */
const IMPORTS = [
    ["__wbindgen_object_drop_ref", "i32->", (c) => (i) => void c.take(i)],
    ["__wbindgen_object_clone_ref", "i32->i32", (c) => (i) => c.add(c.get(i))],
    ["__wbindgen_string_new", "i32,i32->i32", (c) => (ptr, len) => c.add(c.readString(ptr, len))],
    ["__wbindgen_error_new", "i32,i32->i32", (c) => (ptr, len) => c.add(new Error(c.readString(ptr, len)))],
    ["__wbindgen_number_new", "f64->i32", (c) => (n) => c.add(n)],
    ["__wbindgen_memory", "->i32", (c) => () => c.add(c.wasm().memory)],
    ["__wbindgen_is_object", "i32->i32", (c) => (i) => typeof c.get(i) === "object" && c.get(i) !== null],
    ["__wbindgen_is_string", "i32->i32", (c) => (i) => typeof c.get(i) === "string"],
    ["__wbindgen_is_function", "i32->i32", (c) => (i) => typeof c.get(i) === "function"],
    ["__wbindgen_is_undefined", "i32->i32", (c) => (i) => c.get(i) === undefined],
    [
        "__wbindgen_throw",
        "i32,i32->",
        (c) => (ptr, len) => {
            throw new Error(c.readString(ptr, len));
        },
    ],
    ["__wbg_new_78feb108b6472713", "->i32", (c) => () => c.add([])],
    ["__wbg_new_8a6f238a6ece86ea", "->i32", (c) => () => c.add(new Error())],
    ["__wbg_new_405e22f390576ce2", "->i32", (c) => () => c.add({})],
    ["__wbg_new_a12002a7f91c75be", "i32->i32", (c) => (i) => c.add(new Uint8Array(c.get(i)))],
    ["__wbg_newwithlength_a381634e90c276d4", "i32->i32", (c) => (n) => c.add(new Uint8Array(n >>> 0))],
    [
        "__wbg_newwithbyteoffsetandlength_d97e637ebe145a9a",
        "i32,i32,i32->i32",
        (c) => (i, offset, length) => c.add(new Uint8Array(c.get(i), offset >>> 0, length >>> 0)),
    ],
    ["__wbg_buffer_609cc3eee51ed158", "i32->i32", (c) => (i) => c.add(c.get(i).buffer)],
    [
        "__wbg_subarray_aa9065fa9dc5df96",
        "i32,i32,i32->i32",
        (c) => (i, start, end) => c.add(c.get(i).subarray(start >>> 0, end >>> 0)),
    ],
    [
        "__wbg_set_65595bdd868b3009",
        "i32,i32,i32->",
        (c) => (target, source, offset) => c.get(target).set(c.get(source), offset >>> 0),
    ],
    [
        "__wbg_set_3f1d0b984ed272ed",
        "i32,i32,i32->",
        (c) => (target, key, value) => {
            c.get(target)[c.take(key)] = c.take(value);
        },
    ],
    ["__wbg_push_737cfc8c1432c2c6", "i32,i32->i32", (c) => (array, value) => c.get(array).push(c.get(value))],
    [
        "__wbg_apply_36be6a55257c99bf",
        "i32,i32,i32->i32",
        (c) => c.guarded((f, self, args) => c.add(c.get(f).apply(c.get(self), c.get(args)))),
    ],
    ["__wbg_call_672a4d21634d4a24", "i32,i32->i32", (c) => c.guarded((f, self) => c.add(c.get(f).call(c.get(self))))],
    [
        "__wbg_call_7cccdd69e0791ae2",
        "i32,i32,i32->i32",
        (c) => c.guarded((f, self, arg) => c.add(c.get(f).call(c.get(self), c.get(arg)))),
    ],
    [
        "__wbg_newnoargs_105ed471475aaf50",
        "i32,i32->i32",
        (c) => (ptr, len) => c.add(new Function(c.readString(ptr, len))),
    ],
    [
        "__wbg_stack_0ed75d68575b0f3c",
        "i32,i32->",
        (c) => (out, i) => {
            const [ptr, len] = c.putString(String(c.get(i).stack));
            c.dv().setInt32(out + 4, len, true);
            c.dv().setInt32(out + 0, ptr, true);
        },
    ],
    // A panic message: freed, never printed (it may name what was being decrypted).
    ["__wbg_error_7534b8e9a36f1ab4", "i32,i32->", (c) => (ptr, len) => c.free(ptr, len)],
    ["__wbg_crypto_ed58b8e10a292839", "i32->i32", (c) => (i) => c.add(c.get(i).crypto)],
    ["__wbg_msCrypto_0a36e2ec3a343d26", "i32->i32", (c) => (i) => c.add(c.get(i).msCrypto)],
    ["__wbg_process_5c1d670bc53614b8", "i32->i32", (c) => (i) => c.add(c.get(i).process)],
    ["__wbg_versions_c71aa1626a93e0a1", "i32->i32", (c) => (i) => c.add(c.get(i).versions)],
    ["__wbg_node_02999533c4ea02e3", "i32->i32", (c) => (i) => c.add(c.get(i).node)],
    ["__wbg_require_79b1e9274cde3c87", "->i32", (c) => c.guarded(() => c.add(require))],
    [
        "__wbg_randomFillSync_ab2cfe79ebbf2740",
        "i32,i32->",
        (c) => c.guarded((i, array) => void c.get(i).randomFillSync(c.take(array))),
    ],
    [
        "__wbg_getRandomValues_bcb4912f16000dc4",
        "i32,i32->",
        (c) => c.guarded((i, array) => void c.get(i).getRandomValues(c.get(array))),
    ],
    ["__wbg_static_accessor_GLOBAL_88a902d13a557d07", "->i32", (c) => () => c.add(globalThis)],
    ["__wbg_static_accessor_GLOBAL_THIS_56578be7e9f832b0", "->i32", (c) => () => c.add(globalThis)],
    ["__wbg_static_accessor_SELF_37c5d418e4bf5819", "->i32", () => () => 0],
    ["__wbg_static_accessor_WINDOW_5de37043a91a9c40", "->i32", () => () => 0],
];

/** An import's name without the wasm-bindgen hash: `__wbg_new_78feb108b6472713` -> `__wbg_new`. */
const baseName = (name) => name.replace(/_[0-9a-f]{16}$/, "");

const IMPORTS_BY_NAME = new Map(IMPORTS.map((entry) => [entry[0], entry]));
const IMPORTS_BY_BASE = new Map();
for (const entry of IMPORTS) {
    const key = `${baseName(entry[0])}|${entry[1]}`;
    IMPORTS_BY_BASE.set(key, [...(IMPORTS_BY_BASE.get(key) ?? []), entry]);
}

/** The entry that answers an import, or null: by full name and signature, else by a name and signature only it has. */
function importEntry(name, sig) {
    const exact = IMPORTS_BY_NAME.get(name);
    if (exact) return exact[1] === sig ? exact : null;
    const byBase = IMPORTS_BY_BASE.get(`${baseName(name)}|${sig}`) ?? [];
    return byBase.length === 1 ? byBase[0] : null;
}

/**
 * Compare a module's interface with the one this loader knows. Every import must be a function of `wbg` this loader
 * answers ({@link IMPORTS}), every export it calls must be there with its signature, and the allocator must be found.
 *
 * @param {Uint8Array} bytes - the module's bytes
 * @param {WebAssembly.Module} [module] - the same module compiled: its own list of imports and exports is compared too
 * @returns {{ok: boolean, problems: string[], allocator?: {malloc: string, free: string, exnStore: string},
 *   importSigs?: Map<string, string>}} `problems`: what differs, by import or export name (no content); `allocator`
 *   and `importSigs` (each import's signature) when it matches
 */
export function checkZprotoInterface(bytes, module) {
    let iface;
    try {
        iface = wasmInterface(bytes);
    } catch (e) {
        return { ok: false, problems: [`module unreadable: ${e.message}`] };
    }
    const problems = [];
    if (module) {
        // The binary's own sections and the engine's view of the module must agree.
        const key = (e) => `${e.module ?? ""}.${e.name}:${e.kind}`;
        const same = (a, b) => a.map(key).sort().join("\n") === b.map(key).sort().join("\n");
        if (!same(WebAssembly.Module.imports(module), iface.imports)) problems.push("import list unreadable");
        if (!same(WebAssembly.Module.exports(module), iface.exports)) problems.push("export list unreadable");
    }
    for (const imp of iface.imports) {
        if (imp.module !== "wbg" || imp.kind !== "function")
            problems.push(`import ${imp.module}.${imp.name} (${imp.kind})`);
        else if (!importEntry(imp.name, imp.sig)) problems.push(`import ${imp.name} ${imp.sig}`);
    }
    const exports = new Map(iface.exports.map((e) => [e.name, e]));
    if (exports.get("memory")?.kind !== "memory") problems.push("export memory missing");
    for (const [name, sig] of Object.entries(REQUIRED_EXPORTS)) {
        const e = exports.get(name);
        if (!e) problems.push(`export ${name} missing`);
        else if (![sig].flat().includes(e.sig))
            problems.push(`export ${name} ${e.sig}, expected ${[sig].flat().join(" or ")}`);
    }
    const allocator = {};
    for (const [role, { names, sig }] of Object.entries(ALLOCATOR_ROLES)) {
        const candidates = iface.exports.filter(
            (e) =>
                e.kind === "function" &&
                e.sig === sig &&
                (names.includes(e.name) || /^__wbindgen_export_\d+$/.test(e.name)),
        );
        if (candidates.length === 1) allocator[role] = candidates[0].name;
        else problems.push(`allocator ${role}: ${candidates.length} candidates`);
    }
    if (problems.length) return { ok: false, problems };
    const importSigs = new Map(iface.imports.map((i) => [i.name, i.sig]));
    return { ok: true, problems, allocator, importSigs };
}

/** What a module threw, as an Error (it may throw plain objects or strings). */
function failure(reason) {
    if (reason instanceof Error) return reason;
    return Object.assign(new Error(String(reason?.message ?? reason)), reason?.code ? { code: reason.code } : {});
}

/**
 * Instantiate the decryption module with this loader. The caller checks the interface first
 * ({@link checkZprotoInterface}); this throws on a module it cannot run.
 *
 * @param {WebAssembly.Module} module - the compiled module
 * @param {{allocator: {malloc: string, free: string, exnStore: string}, importSigs: Map<string, string>}} check -
 *   the answer of {@link checkZprotoInterface} for this module
 * @returns {Promise<{generateKeyPair: () => {publicKey: Buffer, privateKey: Buffer},
 *   decryptMetadata: (chunk: Uint8Array, ikPub: Uint8Array, ikPriv: Uint8Array, ekPriv: Uint8Array) =>
 *     {plaintext: Buffer, sessionRecord: Buffer},
 *   decryptMessage: (chunk: Uint8Array, sessionRecord: Uint8Array) => {plaintext: Buffer}}>}
 */
export async function instantiateZproto(module, { allocator, importSigs }) {
    /** The instance's exports: set once it is instantiated, read by the imports it runs with. */
    let wasm = null;

    // The table of JS values the module refers to by number: 0..127 reserved, 128..131 undefined, null, true, false;
    // a freed slot holds the next free one.
    const heap = new Array(128).fill(undefined);
    heap.push(undefined, null, true, false);
    let heapNext = heap.length;
    const get = (i) => heap[i];
    const add = (value) => {
        if (heapNext === heap.length) heap.push(heap.length + 1);
        const i = heapNext;
        heapNext = heap[i];
        heap[i] = value;
        return i;
    };
    const take = (i) => {
        const value = heap[i];
        if (i >= 132) {
            heap[i] = heapNext;
            heapNext = i;
        }
        return value;
    };

    let bytes = null;
    const mem = () => {
        if (!bytes || bytes.byteLength === 0 || bytes.buffer !== wasm.memory.buffer)
            bytes = new Uint8Array(wasm.memory.buffer);
        return bytes;
    };
    let view = null;
    const dv = () => {
        if (!view || view.buffer !== wasm.memory.buffer) view = new DataView(wasm.memory.buffer);
        return view;
    };
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
    const encoder = new TextEncoder();
    const readString = (ptr, len) => decoder.decode(mem().subarray(ptr >>> 0, (ptr >>> 0) + len));
    const malloc = (len) => wasm[allocator.malloc](len, 1) >>> 0;
    const free = (ptr, len) => wasm[allocator.free](ptr, len, 1);
    /** Copy bytes into the module's memory: `[ptr, len]`. */
    const putBytes = (array) => {
        const src = array instanceof Uint8Array ? array : new Uint8Array(array);
        const ptr = malloc(src.length);
        mem().set(src, ptr);
        return [ptr, src.length];
    };
    const putString = (text) => putBytes(encoder.encode(text));
    /** A JS call made for the module: what it throws goes to the module's exception slot. */
    const guarded = (fn) =>
        function (...args) {
            try {
                return fn.apply(this, args);
            } catch (error) {
                wasm[allocator.exnStore](add(error));
            }
        };
    const ctx = { get, add, take, readString, putString, dv, free, guarded, wasm: () => wasm };

    const wbg = {};
    for (const { name, kind } of WebAssembly.Module.imports(module)) {
        if (kind !== "function") throw new Error(`unexpected import ${name}`);
        const entry = importEntry(name, importSigs.get(name));
        if (!entry) throw new Error(`no answer for import ${name}`);
        wbg[name] = entry[2](ctx);
    }
    const instance = await WebAssembly.instantiate(module, { wbg });
    wasm = instance.exports;
    if (typeof wasm.__wbindgen_start === "function") wasm.__wbindgen_start();

    /** Call an export that answers a `Result` through a 16-byte slot on the module's stack. */
    const withSlot = (body) => {
        const slot = wasm.__wbindgen_add_to_stack_pointer(-16);
        try {
            return body(slot);
        } finally {
            wasm.__wbindgen_add_to_stack_pointer(16);
        }
    };
    const word = (slot, index) => dv().getInt32(slot + index * 4, true);
    /** The pointer a call answered, or what it threw. */
    const resultOf = (slot) => {
        if (word(slot, 2)) throw failure(take(word(slot, 1)));
        return word(slot, 0) >>> 0;
    };
    /** A getter that answers a byte array as a JS value: copied into a Buffer. */
    const bytesOf = (getter, ptr) => {
        const value = take(wasm[getter](ptr));
        if (!(value instanceof Uint8Array)) throw new Error(`${getter} answered no bytes`);
        return Buffer.from(value);
    };

    return {
        generateKeyPair() {
            const ptr = withSlot((slot) => {
                wasm.zprotoEd25519GenerateKeyPair(slot);
                return resultOf(slot);
            });
            try {
                return {
                    publicKey: bytesOf("zprotoed25519keypair_publicKey", ptr),
                    privateKey: bytesOf("zprotoed25519keypair_privateKey", ptr),
                };
            } finally {
                wasm.__wbg_zprotoed25519keypair_free(ptr, 0);
            }
        },
        decryptMetadata(chunk, ikPub, ikPriv, ekPriv) {
            const ptr = withSlot((slot) => {
                const args = [chunk, ikPub, ikPriv, ekPriv].flatMap(putBytes);
                // The optional arguments after the four byte arrays are not given: null pointers.
                const none = new Array(wasm.zprotoSync2DecryptMetadata.length - 1 - args.length).fill(0);
                wasm.zprotoSync2DecryptMetadata(slot, ...args, ...none);
                return resultOf(slot);
            });
            try {
                return {
                    plaintext: bytesOf("zprotosyncmetadatadecrypted_plaintext", ptr),
                    sessionRecord: bytesOf("zprotosyncmetadatadecrypted_sessionRecord", ptr),
                };
            } finally {
                wasm.__wbg_zprotosyncmetadatadecrypted_free(ptr, 0);
            }
        },
        decryptMessage(chunk, sessionRecord) {
            const ptr = withSlot((slot) => {
                wasm.zprotoSync2DecryptMessage(slot, ...[chunk, sessionRecord].flatMap(putBytes));
                return resultOf(slot);
            });
            try {
                return { plaintext: bytesOf("zprotosyncmessagedecrypted_plaintext", ptr) };
            } finally {
                wasm.__wbg_zprotosyncmessagedecrypted_free(ptr, 0);
            }
        },
    };
}

/**
 * Check a downloaded decryption module against this loader and, when it matches, run it with this loader and try it
 * once (a key pair). The caller falls back to the downloaded glue when this answers `ok: false`.
 *
 * @param {Uint8Array} bytes - the module's bytes
 * @param {WebAssembly.Module} [module] - the same bytes compiled (compiled here when not given)
 * @returns {Promise<{ok: true, zproto: object} | {ok: false, reason: string}>} `reason`: content-free, names the
 *   imports or exports that differ, or the error of the trial
 */
export async function loadOwnZproto(bytes, module) {
    try {
        module ??= await WebAssembly.compile(bytes);
    } catch (e) {
        return { ok: false, reason: `module does not compile: ${e.message}` };
    }
    const check = checkZprotoInterface(bytes, module);
    if (!check.ok) {
        const shown = check.problems.slice(0, 3).join("; ");
        const more = check.problems.length > 3 ? ` (+${check.problems.length - 3} more)` : "";
        return { ok: false, reason: `interface differs: ${shown}${more}` };
    }
    try {
        const zproto = await instantiateZproto(module, check);
        const pair = zproto.generateKeyPair();
        if (pair.publicKey.length < 32 || pair.privateKey.length < 32) throw new Error("key pair too short");
        return { ok: true, zproto };
    } catch (e) {
        return { ok: false, reason: `trial failed: ${String(e?.message ?? e).slice(0, 160)}` };
    }
}
