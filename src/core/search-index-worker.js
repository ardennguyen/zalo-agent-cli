/**
 * The search index builder's thread: folds the messages that have no fold, then builds the trigram index and the
 * timestamp index (src/core/db.js `ensureSearchIndex`), on a database connection of its own, a short step at a time,
 * so a daemon's main thread never builds it inline (18 s on 421,000 messages). Then the download queue's index
 * (`buildQueueIndex`), that of the stickers each person sent (`buildStickerIndex`) and that of a conversation's gallery
 * (`buildGalleryIndex`), which the search does not wait for.
 *
 * Started by ./search-index.js with `workerData`: `db` (src/core/db.js `writerSecrets`), `heartbeat`
 * (./worker-heartbeat.js; no step starts while the main thread's loop is held), `stepMs` (how long one step may run)
 * and `gapMs` (the pause between two). It posts `{progress: {phase, done, total}}` as it goes, `{ready: true}` (or
 * `{error}`) when the search index is complete and `{queueReady: true}` (or `{queueError}`), `{stickersReady: true}` (or
 * `{stickersError}`) and `{galleryReady: true}` (or `{galleryError}`) at the end, then closes its connection.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
    attachWriterDb,
    buildGalleryIndex,
    buildQueueIndex,
    buildStickerIndex,
    closeDb,
    ensureSearchIndex,
    queueIndexReady,
    readMessagesAhead,
} from "./db.js";
import { createMainFirst } from "./worker-heartbeat.js";

const data = workerData || {};
const stepMs = Number.isFinite(data.stepMs) ? data.stepMs : 20;
const gapMs = Number.isFinite(data.gapMs) ? data.gapMs : 2;
const { mainFirst, stats } = createMainFirst(data.heartbeat);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function build() {
    attachWriterDb(data.db);
    try {
        let last = null;
        for (;;) {
            await mainFirst();
            const r = ensureSearchIndex({
                budgetMs: stepMs,
                sliceRows: 1000,
                foldRows: 500,
                onProgress: (p) => {
                    last = p;
                },
            });
            if (last) parentPort.postMessage({ progress: last });
            if (r.ready) break;
            await sleep(gapMs);
        }
        parentPort.postMessage({ ready: true, heldOffForMain: { ...stats } });
        try {
            // One statement that holds the write lock: what it reads is read before, a step at a time without the lock.
            for (let at = queueIndexReady() ? null : 0; at !== null; at = readMessagesAhead(at)) {
                await sleep(gapMs);
                await mainFirst();
            }
            await mainFirst();
            buildQueueIndex();
            parentPort.postMessage({ queueReady: true });
        } catch (e) {
            // The queue is read without it, as before; the next start tries again.
            parentPort.postMessage({ queueError: e?.message || String(e) });
        }
        for (const [name, step] of [
            ["stickers", buildStickerIndex],
            ["gallery", buildGalleryIndex],
        ]) {
            try {
                for (let missing = true; missing;) {
                    await sleep(gapMs);
                    await mainFirst();
                    missing = step();
                }
                parentPort.postMessage({ [`${name}Ready`]: true });
            } catch (e) {
                parentPort.postMessage({ [`${name}Error`]: e?.message || String(e) });
            }
        }
    } finally {
        closeDb();
    }
}

build().catch((e) => parentPort.postMessage({ error: e?.message || String(e) }));
