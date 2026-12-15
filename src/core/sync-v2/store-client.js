/**
 * Where a restore decodes and stores its batches: in the store worker (./store-worker.js, the default), or on this
 * thread (`inline`: only when a test brings codecs, which cannot cross to a thread). One interface for both, so the
 * restore (./index.js) does not care which.
 *
 * The worker has its own database connection, so its writes never hold this thread: what reaches this thread is a
 * batch's summary (partitions, senders) and the store's counts. A worker that dies fails what it had in hand and
 * every later call with one clear error: the restore stops (keeping what was stored), and the daemon goes on.
 */
import { Worker } from "node:worker_threads";
import { setWalAutocheckpoint, writerSecrets } from "../db.js";
import { startHeartbeat } from "../worker-heartbeat.js";
import { createStoreState, runNameWrites, storeChunks, summarizeChunks } from "./store-core.js";

/** How long one write transaction of the worker may run, by default. */
export const WORKER_SLICE_MS = 25;
/** The pause between two write transactions of the worker: a live write on the main connection takes it. */
export const WORKER_GAP_MS = 2;
// How often this thread tells the worker its event loop is turning: ../worker-heartbeat.js.
export { HEARTBEAT_MS } from "../worker-heartbeat.js";

/**
 * @typedef {object} SyncStore
 * @property {"worker"|"inline"} mode
 * @property {(blob: Uint8Array, ctx: object, cls: "M"|"C", o?: {keep?: boolean}) => Promise<{sessionRecord: Uint8Array|null,
 *   handle?: number, summary?: {partitions: string[], senders: string[], messages: number}, objs?: object[],
 *   stats?: {chunks: number, failed: number, firstError: string|null}}>} decode - `stats`: the batch's decode statistics
 * @property {(handle: number, plan: object) => Promise<object>} store - see ./store-core.js `storeChunks`
 * @property {(name: string, items: unknown[]) => Promise<object>} names - see ./store-core.js `runNameWrites`
 * @property {(handle: number) => void} drop
 * @property {() => void} abort
 * @property {() => boolean} alive
 * @property {() => Promise<void>} close
 */

/**
 * Store on this thread: decoding with `decode` (the restore's own: a decode pool or this thread), the writes in
 * slices with the loop handed back between them.
 *
 * @param {object} o
 * @param {(blob: Uint8Array, ctx: object, cls: string) => Promise<{sessionRecord: Uint8Array|null, objs: object[]}>} o.decode
 * @param {() => boolean} [o.aborted]
 * @returns {SyncStore}
 */
export function createInlineStore({ decode, aborted = () => false }) {
    const held = new Map();
    const state = createStoreState();
    let next = 0;
    let stopped = false;
    const isAborted = () => stopped || aborted();
    return {
        mode: "inline",
        async decode(blob, ctx, cls, { keep = false } = {}) {
            const out = await decode(blob, ctx, cls);
            if (!keep) return out;
            const handle = ++next;
            held.set(handle, out.objs);
            return { sessionRecord: out.sessionRecord, handle, summary: summarizeChunks(out.objs), stats: out.stats };
        },
        async store(handle, plan) {
            const objs = held.get(handle);
            held.delete(handle);
            if (!objs) throw new Error(`no decoded batch ${handle}`);
            return storeChunks(objs, plan, state, { aborted: isAborted });
        },
        names: (name, items) => runNameWrites(name, items),
        drop: (handle) => held.delete(handle),
        abort: () => {
            stopped = true;
        },
        alive: () => true,
        async close() {
            held.clear();
        },
    };
}

/**
 * Start the store worker on the account's open database (src/core/db.js `initDb` was called on this thread).
 *
 * @param {object} o
 * @param {object} [o.assets] - the cached decryption assets
 * @param {URL|string} [o.codecsModule] - instead of `assets`: a module whose `loadCodecs(data)` gives stand-in codecs
 *   (tests only)
 * @param {unknown} [o.codecsData]
 * @param {number} [o.decodeWorkers] - the decode pool the worker runs batches through (0: it decodes itself)
 * @param {URL|string} [o.decodeWorkerUrl] - the decode workers' entry (tests bring their own)
 * @param {object} [o.decodeWorkerData]
 * @param {number} [o.sliceMs]
 * @param {number} [o.gapMs]
 * @param {(m: string) => void} [o.log]
 * @returns {SyncStore}
 */
export function createWorkerStore({
    assets,
    codecsModule,
    codecsData,
    decodeWorkers = 2,
    decodeWorkerUrl,
    decodeWorkerData,
    sliceMs = WORKER_SLICE_MS,
    gapMs = WORKER_GAP_MS,
    log = () => {},
} = {}) {
    const db = writerSecrets();
    if (!db) throw new Error("the store worker needs the account's database open on this thread");
    // The worker's connection checkpoints the WAL it fills; a live commit here must not copy its pages.
    let autocheckpoint = null;
    try {
        autocheckpoint = setWalAutocheckpoint(0);
    } catch {
        /* not essential */
    }
    const restoreCheckpoint = () => {
        if (autocheckpoint === null) return;
        try {
            setWalAutocheckpoint(autocheckpoint);
        } catch {
            /* the database was closed */
        }
        autocheckpoint = null;
    };
    // The heartbeat: while it is fresh, this thread's loop turns and is not waiting on the worker's lock.
    const beating = startHeartbeat();
    const heartbeat = beating.buffer;
    const worker = new Worker(new URL("./store-worker.js", import.meta.url), {
        workerData: {
            db,
            assets,
            codecsModule: codecsModule ? String(codecsModule) : undefined,
            codecsData,
            decodeWorkers,
            decodeWorkerUrl: decodeWorkerUrl ? String(decodeWorkerUrl) : undefined,
            decodeWorkerData,
            sliceMs,
            gapMs,
            heartbeat,
        },
    });
    const pending = new Map();
    let nextId = 0;
    let dead = null;
    let closing = false;

    const fail = (why) => {
        if (dead) return;
        dead = new Error(`the sync's store worker stopped (${why}); the restore keeps what it stored`);
        if (!closing) log(dead.message);
        for (const { reject } of pending.values()) reject(dead);
        pending.clear();
    };
    worker.on("message", ({ id, ok, error, ...out }) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        if (ok) p.resolve(out);
        else p.reject(new Error(error));
    });
    worker.on("error", (e) => fail(e?.message || String(e)));
    worker.on("exit", (code) => {
        beating.stop();
        restoreCheckpoint();
        fail(`exit ${code}`);
    });

    const call = (msg, transfer) => {
        if (dead) return Promise.reject(dead);
        const id = ++nextId;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            try {
                worker.postMessage({ ...msg, id }, transfer);
            } catch (e) {
                pending.delete(id);
                reject(e);
            }
        });
    };

    return {
        mode: "worker",
        decode(blob, ctx, cls, { keep = false } = {}) {
            // The bytes move to the worker without a copy when they are a whole buffer of their own (a download is).
            const whole = blob.byteOffset === 0 && blob.byteLength === blob.buffer.byteLength;
            const bytes = whole ? blob : new Uint8Array(blob);
            return call({ op: "decode", blob: bytes, ctx, cls, keep }, [bytes.buffer]);
        },
        store: (handle, plan) => call({ op: "store", handle, plan }),
        names: (name, items) => call({ op: "names", name, items }),
        drop: (handle) => {
            call({ op: "drop", handle }).catch(() => {});
        },
        abort: () => {
            call({ op: "abort" }).catch(() => {});
        },
        alive: () => !dead,
        async close() {
            closing = true;
            beating.stop();
            restoreCheckpoint();
            if (!dead) {
                try {
                    await call({ op: "close" });
                } catch {
                    /* it ends below either way */
                }
            }
            await worker.terminate();
        },
    };
}
