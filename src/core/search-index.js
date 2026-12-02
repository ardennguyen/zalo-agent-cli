/**
 * A daemon's search index, built beside it: the fold and the trigram index of the messages (src/core/db.js
 * `ensureSearchIndex`) are built in a worker thread (./search-index-worker.js) on a connection of its own, a short step
 * at a time and never while the main thread's loop is held, instead of inline in the first search (which held the
 * daemon 18 s on 421,000 messages). The daemon's searches build nothing themselves (`configureSearchIndex` budget 0):
 * a search that comes while the index is being built waits for it, without holding the loop, up to a limit, and is
 * then refused with how far the build is.
 *
 * One builder per process (a daemon serves one account).
 */
import { Worker } from "node:worker_threads";
import { configureSearchIndex, ensureSearchIndex, isDbOpen, writerSecrets } from "./db.js";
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
 * @returns {{ready: Promise<boolean>, state: () => {state: string, phase?: string, done?: number, total?: number|null,
 *   error?: string}, stop: () => Promise<void>}}
 */
export function startSearchIndexBuilder({
    log = () => {},
    workerUrl = new URL("./search-index-worker.js", import.meta.url),
    stepMs,
} = {}) {
    configureSearchIndex({ budgetMs: 0 });
    if (current) return current;
    if (!isDbOpen() || indexReady()) {
        current = { ready: Promise.resolve(true), state: () => ({ state: "ready" }), stop: async () => {} };
        return current;
    }
    const db = writerSecrets();
    if (!db) {
        // An in-memory database (a test): build inline, as a CLI does.
        configureSearchIndex({ budgetMs: 2000 });
        current = { ready: Promise.resolve(false), state: () => ({ state: "inline" }), stop: async () => {} };
        return current;
    }
    const beat = startHeartbeat();
    const worker = new Worker(workerUrl, {
        workerData: { db, heartbeat: beat.buffer, ...(Number.isFinite(stepMs) && { stepMs }) },
    });
    worker.unref();
    let status = { state: "building", phase: "fold", done: 0, total: null };
    let settle;
    const ready = new Promise((r) => {
        settle = r;
    });
    const finish = (ok, error) => {
        beat.stop();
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
    });
    worker.on("error", (e) => finish(false, e?.message || String(e)));
    worker.on("exit", (code) => {
        if (status.state === "building") finish(false, `exit ${code}`);
    });
    log("[search] building the search index beside the daemon");
    current = {
        ready,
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
