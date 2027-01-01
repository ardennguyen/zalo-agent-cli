/**
 * A daemon's search index, built beside it: the fold and the trigram index of the messages (src/core/db.js
 * `ensureSearchIndex`) are built in a worker thread (./search-index-worker.js) on a connection of its own, a short step
 * at a time and never while the main thread's loop is held, instead of inline in the first search (which held the
 * daemon 18 s on 421,000 messages). The daemon's searches build nothing themselves (`configureSearchIndex` budget 0):
 * a search that comes while the index is being built waits for it, without holding the loop, up to a limit, and is
 * then refused with how far the build is.
 *
 * The same thread then builds the index the attachment download queue reads (src/core/db.js `buildQueueIndex`); until it
 * is there the queue is read the old way. Last come the index of the stickers each person sent (`buildStickerIndex`) and
 * that of a conversation's pictures, files and links (`buildGalleryIndex`), in short steps like the search's.
 *
 * One builder per process (a daemon serves one account).
 */
import { Worker } from "node:worker_threads";
import {
    configureSearchIndex,
    devicePathsRepaired,
    ensureSearchIndex,
    galleryIndexReady,
    isDbOpen,
    messageKindsRepaired,
    queueIndexReady,
    stickerIndexReady,
    storedOpaqueIdsNoted,
    writerSecrets,
} from "./db.js";
import { wantStoredIds } from "./opaque-ids.js";
import { startHeartbeat } from "./worker-heartbeat.js";

/** How long a search waits for the index being built before it is refused, by default. */
export const SEARCH_WAIT_MS = 20_000;

let current = null;

/**
 * Is the open database's search index complete? Reads only (a budget of 0 builds nothing).
 *
 * @returns {boolean}
 */
function indexReady() {
    try {
        return ensureSearchIndex({ budgetMs: 0 }).ready;
    } catch {
        return false;
    }
}

/**
 * Start building the open database's search index beside the daemon, unless it is complete. From then on this
 * process's searches build nothing inline.
 *
 * @param {object} [o]
 * @param {(line: string) => void} [o.log]
 * @param {URL|string} [o.workerUrl] - the builder's entry (tests may bring their own)
 * @param {number} [o.stepMs] - how long one step of the builder may run
 * @param {number} [o.busyMs] - its first pause when another process holds the database
 * @returns {{ready: Promise<boolean>, queue: Promise<boolean>, gallery: Promise<boolean>, state: () => {state: string, phase?: string, done?: number, total?: number|null,
 *   error?: string}, stop: () => Promise<void>}}
 */
export function startSearchIndexBuilder({
    log = () => {},
    workerUrl = new URL("./search-index-worker.js", import.meta.url),
    stepMs,
    busyMs,
} = {}) {
    configureSearchIndex({ budgetMs: 0 });
    if (current) return current;
    const searchDone = !isDbOpen() || indexReady();
    const othersDone = () =>
        queueIndexReady() &&
        messageKindsRepaired() &&
        devicePathsRepaired() &&
        storedOpaqueIdsNoted() &&
        stickerIndexReady() &&
        galleryIndexReady();
    if (!isDbOpen() || (searchDone && othersDone())) {
        const yes = Promise.resolve(true);
        current = { ready: yes, queue: yes, gallery: yes, state: () => ({ state: "ready" }), stop: async () => {} };
        return current;
    }
    const db = writerSecrets();
    if (!db) {
        // An in-memory database (a test): build inline, as a CLI does.
        configureSearchIndex({ budgetMs: 2000 });
        const no = Promise.resolve(searchDone);
        current = {
            ready: no,
            queue: Promise.resolve(false),
            gallery: Promise.resolve(false),
            state: () => ({ state: "inline" }),
            stop: async () => {},
        };
        return current;
    }
    const beat = startHeartbeat();
    const worker = new Worker(workerUrl, {
        workerData: {
            db,
            heartbeat: beat.buffer,
            ...(Number.isFinite(stepMs) && { stepMs }),
            ...(Number.isFinite(busyMs) && { busyMs }),
        },
    });
    worker.unref();
    // An index complete before this start: searches do not wait, only the other indexes are built.
    let status = searchDone ? { state: "ready" } : { state: "building", phase: "fold", done: 0, total: null };
    let waited = false;
    let settle;
    const ready = new Promise((r) => {
        settle = r;
    });
    if (searchDone) settle(true);
    let settleQueue;
    const queue = new Promise((r) => {
        settleQueue = r;
    });
    let settleGallery;
    const gallery = new Promise((r) => {
        settleGallery = r;
    });
    const finish = (ok, error) => {
        if (status.state !== "building") return;
        if (ok) {
            status = { state: "ready" };
            log("[search] the search index is built");
        } else {
            // A builder that failed leaves the searches as a CLI has them: each builds a bounded slice inline.
            status = { state: "failed", error };
            configureSearchIndex({ budgetMs: 2000 });
            log(`[search] building the search index failed (${error}); searches build it a slice at a time`);
        }
        settle(ok);
    };
    worker.on("message", (m) => {
        if (m?.progress) status = { state: "building", ...m.progress };
        else if (m?.ready) finish(true);
        else if (m?.error) finish(false, m.error);
        else if (m?.queueReady) {
            log("[media] the download queue's index is built");
            settleQueue(true);
        } else if (m?.queueError) {
            log(
                `[media] the download queue's index could not be built (${m.queueError}); the queue is read without it`,
            );
            settleQueue(false);
        } else if (m?.waiting) {
            if (!waited) log("[search] the indexes wait: another process holds the message database");
            waited = true;
        } else if (m?.kindsError) {
            log(`[db] messages stored under an old kind could not be corrected (${m.kindsError})`);
        } else if (m?.pathsError) {
            log(`[db] phone paths stored as captions could not be taken out (${m.pathsError})`);
        } else if (m?.idsReady) {
            wantStoredIds();
        } else if (m?.idsError) {
            log(`[ids] the people tagged in older messages could not be noted (${m.idsError})`);
        } else if (m?.stickersReady) {
            log("[media] the index of the stickers sent is built");
        } else if (m?.stickersError) {
            log(`[media] the index of the stickers sent could not be built (${m.stickersError})`);
        } else if (m?.galleryReady) {
            log("[media] the index of pictures, files and links is built");
            settleGallery(true);
        } else if (m?.galleryError) {
            log(`[media] the index of pictures, files and links could not be built (${m.galleryError})`);
            settleGallery(false);
        }
    });
    worker.on("error", (e) => finish(false, e?.message || String(e)));
    worker.on("exit", (code) => {
        beat.stop();
        finish(false, `exit ${code}`);
        settleQueue(false);
        settleGallery(false);
    });
    if (!searchDone) log("[search] building the search index beside the daemon");
    current = {
        ready,
        queue,
        gallery,
        state: () => ({ ...status }),
        async stop() {
            beat.stop();
            await worker.terminate();
        },
    };
    return current;
}

/**
 * Before a search in a process that builds its index beside it: wait (without holding the loop) for the build, up to
 * `timeoutMs`. Resolves at once when there is no builder or the index is complete.
 *
 * @param {{timeoutMs?: number}} [o]
 * @returns {Promise<void>}
 * @throws {Error} `code: "SEARCH_INDEX_BUILDING"` when the index is still being built after `timeoutMs`
 */
export async function awaitSearchIndex({ timeoutMs = SEARCH_WAIT_MS } = {}) {
    if (!current) return;
    const s = current.state();
    if (s.state !== "building") return;
    let timer;
    const done = await Promise.race([
        current.ready.then(() => true),
        new Promise((r) => {
            timer = setTimeout(() => r(false), timeoutMs);
            timer.unref?.();
        }),
    ]);
    clearTimeout(timer);
    if (done) return;
    const now = current.state();
    const pct = now.total ? ` (${now.phase} ${Math.round((100 * (now.done || 0)) / now.total)}%)` : "";
    throw Object.assign(
        new Error(`The search index of this account is still being built${pct}; try the search again in a minute.`),
        { code: "SEARCH_INDEX_BUILDING" },
    );
}

/** Forget the builder (tests). */
export async function resetSearchIndexBuilder() {
    await current?.stop();
    current = null;
}
