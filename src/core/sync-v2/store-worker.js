/**
 * The restore's store worker: decodes and stores a restore's batches on a thread of its own, with a database
 * connection of its own, so the main thread (the socket's pings and reads, live messages, MCP calls, the daemon
 * channel) never waits on a sync.
 *
 * Started by ./store-client.js with `workerData`:
 *   - `db`: `{path, key, rowMacKey}` from the main thread's connection (src/core/db.js `writerSecrets`)
 *   - `assets`: the cached decryption assets (src/zalo/transfer-sync/assets.js), or `codecsModule` + `codecsData`: a
 *     module whose `loadCodecs(data)` gives stand-in codecs (tests only)
 *   - `decodeWorkers`, `decodeWorkerUrl`, `decodeWorkerData`: the decode pool it runs batches through (0: decode here)
 *   - `sliceMs`, `gapMs`: how long one write transaction may run, and the pause between two
 *   - `heartbeat`: a SharedArrayBuffer the main thread writes `Date.now()` into every few ms while its event loop
 *     turns (`staleMs`, `maxHoldOffMs`: see below)
 *
 * **The main thread goes first.** A live write on the main connection that finds this worker's transaction in its
 * way waits in SQLite's busy handler, which sleeps in growing steps; were the next transaction here to start in the
 * short gap between two, the main thread could sleep through gap after gap (measured: 1.4 s). So no transaction
 * starts here while the main thread's heartbeat is stale (its loop is held: by us, or by anything), up to
 * `maxHoldOffMs`: the main thread then takes the database at its next try, after one transaction at most.
 *
 * Messages in, each with an `id` (answered `{id, ok: true, ...}` or `{id, ok: false, error}`):
 *   - `{op: "decode", blob, ctx, cls, keep}`: decode a batch; `keep` holds the decoded chunks here under a `handle` and
 *     answers their summary (./store-core.js `summarizeChunks`), else answers the chunks themselves; either way with
 *     the batch's decode statistics (`stats`, ../../zalo/transfer-sync/decode.js `decodeBatch`)
 *   - `{op: "store", handle, plan}`: store held chunks (./store-core.js `storeChunks`), then drop them
 *   - `{op: "names", name, items}`: one of the restore's name writes (./store-core.js `runNameWrites`)
 *   - `{op: "drop", handle}`: drop held chunks unstored
 *   - `{op: "abort"}`: stop the store in progress before its next transaction, and every later one (name writes go on:
 *     a cancelled restore still keeps the names it learned)
 *   - `{op: "close"}`: close the connection; answered, then the thread ends
 *
 * Writes run one after another, in the order they arrived (a sender's fill-in never runs before the store that wrote
 * its rows); decoding runs beside them.
 */
import { parentPort, workerData } from "node:worker_threads";
import { attachWriterDb, closeDb, setWalAutocheckpoint, walStep } from "../db.js";
import { createMainFirst } from "../worker-heartbeat.js";
import { decodeBatch } from "../../zalo/transfer-sync/decode.js";
import { createDecodePool } from "../../zalo/transfer-sync/decode-pool.js";
import { loadCodecs } from "../../zalo/transfer-sync/assets.js";
import { createStoreState, runNameWrites, storeChunks, summarizeChunks } from "./store-core.js";

const data = workerData || {};
let aborted = false;
const held = new Map();
let nextHandle = 0;
const state = createStoreState();
const gapMs = Number.isFinite(data.gapMs) ? data.gapMs : 2;
const sliceMs = Number.isFinite(data.sliceMs) ? data.sliceMs : undefined;
/** Between two write transactions: long enough for a writer on another connection to take the database. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Wait while the main thread's event loop is not turning (../worker-heartbeat.js); `holdOff` counts it. */
const { mainFirst, stats: holdOff } = createMainFirst(data.heartbeat, {
    ...(Number.isFinite(data.staleMs) && { staleMs: data.staleMs }),
    ...(Number.isFinite(data.maxHoldOffMs) && { maxHoldOffMs: data.maxHoldOffMs }),
});

/**
 * Between two write transactions: a short gap, the last transaction's WAL pages written back in a small step of their
 * own (db.js `walStep`: SQLite's own checkpoint copies 1000 pages at once, inside the commit that crosses its mark, and
 * that transaction then holds the database for hundreds of ms), and none starts while the main thread is held.
 */
const pause = async () => {
    await sleep(gapMs);
    walStep({ always: true });
    await mainFirst();
};

attachWriterDb(data.db);
// This connection checkpoints in steps between its transactions (pause), never inside a commit.
try {
    setWalAutocheckpoint(0);
} catch {
    /* not essential */
}

const codecsReady = (async () => {
    if (data.codecsModule) {
        const mod = await import(data.codecsModule);
        return mod.loadCodecs(data.codecsData);
    }
    if (!data.assets) return null;
    // The same choice of codecs as the main thread (ZALO_SYNC_CODECS is inherited); said there, not here.
    return loadCodecs(data.assets);
})();
codecsReady.catch(() => {});

const pool =
    data.decodeWorkers > 0 && (data.assets || data.decodeWorkerUrl)
        ? createDecodePool({
              size: data.decodeWorkers,
              assets: data.assets,
              ...(data.decodeWorkerUrl && { workerUrl: new URL(data.decodeWorkerUrl) }),
              workerData: data.decodeWorkerData || {},
          })
        : null;

/** Decode one batch: in the pool while it works, else on this thread. */
async function decode(blob, ctx, cls) {
    if (pool && !pool.broken()) {
        try {
            return await pool.decode(blob, ctx, cls);
        } catch {
            /* the pool broke: decode here */
        }
    }
    const codecs = await codecsReady;
    if (!codecs) throw new Error("no codecs to decode with");
    return decodeBatch(blob, ctx, codecs, cls);
}

/** The writes, one after another. */
let writes = Promise.resolve();
const serial = (fn) => {
    const p = writes.then(fn);
    writes = p.catch(() => {});
    return p;
};

const handlers = {
    async decode({ blob, ctx, cls, keep }) {
        const out = await decode(blob, ctx, cls);
        if (!keep) return { sessionRecord: out.sessionRecord, objs: out.objs, stats: out.stats };
        const handle = ++nextHandle;
        held.set(handle, out.objs);
        return { sessionRecord: out.sessionRecord, handle, summary: summarizeChunks(out.objs), stats: out.stats };
    },
    store: ({ handle, plan }) =>
        serial(async () => {
            const objs = held.get(handle);
            held.delete(handle);
            if (!objs) throw new Error(`no decoded batch ${handle}`);
            await mainFirst();
            const r = await storeChunks(objs, plan, state, { aborted: () => aborted, sliceMs, pause });
            return { ...r, holdOff: { ...holdOff } };
        }),
    names: ({ name, items }) =>
        serial(async () => {
            await mainFirst();
            return runNameWrites(name, items, { ...(sliceMs !== undefined && { sliceMs }), pause });
        }),
    drop({ handle }) {
        held.delete(handle);
        return {};
    },
    abort() {
        aborted = true;
        return {};
    },
    close: () =>
        serial(async () => {
            held.clear();
            await pool?.close();
            // The last transaction's pages, before the main connection takes the checkpoints back.
            walStep({ always: true });
            closeDb();
            return {};
        }),
};

parentPort.on("message", async (msg) => {
    const { id, op } = msg || {};
    try {
        const handler = handlers[op];
        if (!handler) throw new Error(`unknown op "${op}"`);
        const out = await handler(msg);
        parentPort.postMessage({ id, ok: true, ...out });
        if (op === "close") parentPort.close();
    } catch (e) {
        parentPort.postMessage({ id, ok: false, error: e?.message || String(e) });
    }
});
