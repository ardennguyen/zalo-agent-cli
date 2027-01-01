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
 * `{stickersError}`) and the same of `kinds` (the messages stored under a kind that has another name now), `paths` (phone paths stored as captions), `ids` and `gallery` (`{galleryReady: true}`, or `{galleryError}`) at the end, then closes its connection. A database another process holds ends no build: the step is
 * tried again after a pause (`busyMs`, twice as long each time up to 5 minutes), told by `{waiting: ms}`.
 */
import { parentPort, workerData } from "node:worker_threads";
import {
    attachWriterDb,
    buildGalleryIndex,
    buildQueueIndex,
    buildStickerIndex,
    closeDb,
    ensureSearchIndex,
    noteStoredOpaqueIds,
    queueIndexReady,
    readMessagesAhead,
    repairDevicePaths,
    repairMessageKinds,
} from "./db.js";
import { isBusyError } from "./busy-wait.js";
import { createMainFirst } from "./worker-heartbeat.js";

const data = workerData || {};
const stepMs = Number.isFinite(data.stepMs) ? data.stepMs : 20;
const gapMs = Number.isFinite(data.gapMs) ? data.gapMs : 2;
const { mainFirst, stats } = createMainFirst(data.heartbeat);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const busyMs = Number.isFinite(data.busyMs) ? data.busyMs : 1000;
const BUSY_MOST_MS = 5 * 60_000;

/** One step, when the main thread has let go; again, later each time, while another process holds the database. */
async function step(fn) {
    for (let pause = busyMs; ; pause = Math.min(pause * 2, BUSY_MOST_MS)) {
        await mainFirst();
        try {
            return fn();
        } catch (e) {
            if (!isBusyError(e)) throw e;
            parentPort.postMessage({ waiting: pause });
        }
        await sleep(pause);
    }
}

async function build() {
    await step(() => attachWriterDb(data.db));
    try {
        let last = null;
        for (;;) {
            const r = await step(() =>
                ensureSearchIndex({
                    budgetMs: stepMs,
                    sliceRows: 1000,
                    foldRows: 500,
                    onProgress: (p) => {
                        last = p;
                    },
                }),
            );
            if (last) parentPort.postMessage({ progress: last });
            if (r.ready) break;
            await sleep(gapMs);
        }
        parentPort.postMessage({ ready: true, heldOffForMain: { ...stats } });
        try {
            // One statement that holds the write lock: what it reads is read before, a step at a time without the lock.
            let at = (await step(queueIndexReady)) ? null : 0;
            while (at !== null) {
                await sleep(gapMs);
                const from = at;
                at = await step(() => readMessagesAhead(from));
            }
            await step(buildQueueIndex);
            parentPort.postMessage({ queueReady: true });
        } catch (e) {
            // The queue is read without it, as before; the next start tries again.
            parentPort.postMessage({ queueError: e?.message || String(e) });
        }
        for (const [name, buildStep] of [
            ["kinds", repairMessageKinds],
            ["paths", repairDevicePaths],
            ["ids", noteStoredOpaqueIds],
            ["stickers", buildStickerIndex],
            ["gallery", buildGalleryIndex],
        ]) {
            try {
                for (let missing = true; missing;) {
                    await sleep(gapMs);
                    missing = await step(() => buildStep());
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
