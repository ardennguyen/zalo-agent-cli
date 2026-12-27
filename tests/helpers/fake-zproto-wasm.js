/**
 * A stand-in for the sync decryption module, assembled byte by byte: the same calling convention and interface as
 * the module the restore downloads (the exports our loader calls, with their signatures, a numbered wasm-bindgen
 * allocator and a few `wbg` imports), with trivial "cryptography":
 *
 *  - `zprotoEd25519GenerateKeyPair` gives a 33-byte and a 32-byte key, all zero;
 *  - `zprotoSync2DecryptMessage(chunk, record)` gives the chunk back as its plaintext; an empty chunk is an error;
 *  - `zprotoSync2DecryptMetadata(chunk, ikPub, …)` gives the chunk back as its plaintext and `ikPub` as the session
 *    record.
 *
 * Every decrypted value is a JS `Uint8Array` made through the `wbg` imports (memory -> buffer -> view -> copy), as
 * wasm-bindgen hands them back. Options make the variants the interface check must refuse.
 */

const VALUE = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c };

/** Unsigned LEB128. */
function leb(n) {
    const out = [];
    do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n) b |= 0x80;
        out.push(b);
    } while (n);
    return out;
}

/** Signed LEB128 (i32). */
function sleb(n) {
    const out = [];
    for (;;) {
        const b = n & 0x7f;
        n >>= 7;
        if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) {
            out.push(b);
            return out;
        }
        out.push(b | 0x80);
    }
}

const name = (s) => {
    const b = [...Buffer.from(s, "utf8")];
    return [...leb(b.length), ...b];
};
const vec = (items) => [...leb(items.length), ...items.flat()];
const section = (id, body) => [id, ...leb(body.length), ...body];
const sigParts = (sig) => {
    const [p, r] = sig.split("->");
    return [p ? p.split(",") : [], r ? r.split(",") : []];
};

// Instructions.
const op = {
    localGet: (i) => [0x20, ...leb(i)],
    globalGet: (i) => [0x23, ...leb(i)],
    globalSet: (i) => [0x24, ...leb(i)],
    i32: (n) => [0x41, ...sleb(n)],
    add: [0x6a],
    eqz: [0x45],
    store: (offset) => [0x36, 0x02, ...leb(offset)],
    load: (offset) => [0x28, 0x02, ...leb(offset)],
    call: (i) => [0x10, ...leb(i)],
    ifVoid: [0x04, 0x40],
    end: [0x0b],
    ret: [0x0f],
    unreachable: [0x00],
};

/** The `wbg` imports the stand-in uses, as the downloaded module names them. */
export const FAKE_IMPORTS = {
    memory: ["__wbindgen_memory", "->i32"],
    buffer: ["__wbg_buffer_609cc3eee51ed158", "i32->i32"],
    view: ["__wbg_newwithbyteoffsetandlength_d97e637ebe145a9a", "i32,i32,i32->i32"],
    copy: ["__wbg_new_a12002a7f91c75be", "i32->i32"],
    withLength: ["__wbg_newwithlength_a381634e90c276d4", "i32->i32"],
};

/**
 * Assemble the stand-in module.
 *
 * @param {object} [o]
 * @param {string[]} [o.dropExports] - exports to leave out
 * @param {Record<string, string>} [o.exportSigs] - exports given another signature (their body then traps)
 * @param {{module?: string, name: string, sig: string}[]} [o.extraImports] - imports added (never called)
 * @param {Record<string, string>} [o.renameImports] - an import of the stand-in given another name
 * @param {boolean} [o.sharedKey] - the metadata call takes one more optional byte array, as builds from December 2026
 *   do; given one, it traps
 * @param {boolean} [o.trapKeyPair] - the key pair call traps (`unreachable`)
 * @returns {Buffer} the module's bytes
 */
export function fakeZprotoWasm(o = {}) {
    const imports = Object.entries(FAKE_IMPORTS).map(([role, [n, sig]]) => ({
        role,
        module: "wbg",
        name: o.renameImports?.[n] ?? n,
        sig,
    }));
    for (const extra of o.extraImports ?? []) imports.push({ module: "wbg", ...extra });
    const fi = (role) => imports.findIndex((i) => i.role === role);

    // A getter: the `[ptr, len]` pair at `offset` of the struct its argument points at, as a new Uint8Array.
    const field = (offset) => [
        ...op.call(fi("memory")),
        ...op.call(fi("buffer")),
        ...op.localGet(0),
        ...op.load(offset),
        ...op.localGet(0),
        ...op.load(offset + 4),
        ...op.call(fi("view")),
        ...op.call(fi("copy")),
    ];
    // Store `value` (instructions) at `addr + offset`.
    const storeAt = (addr, offset, value) => [...addr, ...value, ...op.store(offset)];
    const ok = (structAddr) => [
        ...storeAt(op.localGet(0), 0, op.i32(structAddr)),
        ...storeAt(op.localGet(0), 4, op.i32(0)),
        ...storeAt(op.localGet(0), 8, op.i32(0)),
    ];
    const noop = [];

    const funcs = [
        ["__wbindgen_export_0", "i32->", noop], // the exception slot
        ["__wbindgen_export_1", "i32,i32,i32->", noop], // free
        // malloc: a bump allocator (global 1)
        [
            "__wbindgen_export_2",
            "i32,i32->i32",
            [...op.globalGet(1), ...op.globalGet(1), ...op.localGet(0), ...op.add, ...op.globalSet(1)],
        ],
        ["__wbindgen_export_3", "i32,i32,i32,i32->i32", op.localGet(0)], // realloc (unused)
        [
            "__wbindgen_add_to_stack_pointer",
            "i32->i32",
            [...op.globalGet(0), ...op.localGet(0), ...op.add, ...op.globalSet(0), ...op.globalGet(0)],
        ],
        [
            "zprotoEd25519GenerateKeyPair",
            "i32->",
            o.trapKeyPair
                ? op.unreachable
                : [
                      // struct at 1024: public key [0, 33], private key [0, 32] (zeroed memory)
                      ...storeAt(op.i32(1024), 0, op.i32(0)),
                      ...storeAt(op.i32(1024), 4, op.i32(33)),
                      ...storeAt(op.i32(1024), 8, op.i32(0)),
                      ...storeAt(op.i32(1024), 12, op.i32(32)),
                      ...ok(1024),
                  ],
        ],
        ["zprotoed25519keypair_publicKey", "i32->i32", field(0)],
        ["zprotoed25519keypair_privateKey", "i32->i32", field(8)],
        ["__wbg_zprotoed25519keypair_free", "i32,i32->", noop],
        [
            "zprotoSync2DecryptMessage",
            "i32,i32,i32,i32,i32->",
            [
                // An empty chunk is an error: the slot's second word a JS value, its third word set.
                ...op.localGet(2),
                ...op.eqz,
                ...op.ifVoid,
                ...storeAt(op.localGet(0), 4, [...op.i32(0), ...op.call(fi("withLength"))]),
                ...storeAt(op.localGet(0), 8, op.i32(1)),
                ...op.ret,
                ...op.end,
                // struct at 2048: plaintext = the chunk
                ...storeAt(op.i32(2048), 0, op.localGet(1)),
                ...storeAt(op.i32(2048), 4, op.localGet(2)),
                ...ok(2048),
            ],
        ],
        ["zprotosyncmessagedecrypted_plaintext", "i32->i32", field(0)],
        ["__wbg_zprotosyncmessagedecrypted_free", "i32,i32->", noop],
        [
            "zprotoSync2DecryptMetadata",
            `i32,i32,i32,i32,i32,i32,i32,i32,i32,i32,i32${o.sharedKey ? ",i32,i32" : ""}->`,
            [
                ...(o.sharedKey ? [...op.localGet(11), ...op.ifVoid, ...op.unreachable, ...op.end] : []),
                // struct at 3072: plaintext = the chunk, session record = ikPub
                ...storeAt(op.i32(3072), 0, op.localGet(1)),
                ...storeAt(op.i32(3072), 4, op.localGet(2)),
                ...storeAt(op.i32(3072), 8, op.localGet(3)),
                ...storeAt(op.i32(3072), 12, op.localGet(4)),
                ...ok(3072),
            ],
        ],
        ["zprotosyncmetadatadecrypted_plaintext", "i32->i32", field(0)],
        ["zprotosyncmetadatadecrypted_sessionRecord", "i32->i32", field(8)],
        ["__wbg_zprotosyncmetadatadecrypted_free", "i32,i32->", noop],
    ]
        .filter(([n]) => !(o.dropExports ?? []).includes(n))
        .map(([n, sig, body]) => (o.exportSigs?.[n] ? [n, o.exportSigs[n], op.unreachable] : [n, sig, body]));

    const sigs = [...new Set([...imports.map((i) => i.sig), ...funcs.map((f) => f[1])])];
    const typeOf = (sig) => sigs.indexOf(sig);
    const typeSection = sigs.map((sig) => {
        const [p, r] = sigParts(sig);
        return [0x60, ...vec(p.map((t) => [VALUE[t]])), ...vec(r.map((t) => [VALUE[t]]))];
    });
    const importSection = imports.map((i) => [...name(i.module), ...name(i.name), 0x00, ...leb(typeOf(i.sig))]);
    const functionSection = funcs.map((f) => leb(typeOf(f[1])));
    const memorySection = [[0x00, ...leb(2)]]; // two pages: data below 64 KiB, the stack just under it
    const globalSection = [
        [VALUE.i32, 0x01, ...op.i32(65536), ...op.end], // stack pointer
        [VALUE.i32, 0x01, ...op.i32(4096), ...op.end], // allocator
    ];
    const exportSection = [
        [...name("memory"), 0x02, 0x00],
        ...funcs.map((f, k) => [...name(f[0]), 0x00, ...leb(imports.length + k)]),
    ];
    const codeSection = funcs.map((f) => {
        const body = [0x00, ...f[2], ...op.end]; // no locals
        return [...leb(body.length), ...body];
    });
    return Buffer.from([
        0x00,
        0x61,
        0x73,
        0x6d,
        0x01,
        0x00,
        0x00,
        0x00,
        ...section(1, vec(typeSection)),
        ...section(2, vec(importSection)),
        ...section(3, vec(functionSection)),
        ...section(5, vec(memorySection)),
        ...section(6, vec(globalSection)),
        ...section(7, vec(exportSection)),
        ...section(10, vec(codeSection)),
    ]);
}
