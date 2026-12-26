/**
 * Watching an upload: how much of its files Zalo has taken, and stopping it.
 *
 * The caller of a send wraps it in {@link watchUploads}; the upload code (./api/upload.js) finds the watcher by itself,
 * however many functions lie between, so no send option has to be passed along.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * @typedef {object} UploadWatch
 * @property {(p: {fileName: string, sent: number, total: number}) => void} [onProgress] - after each accepted part:
 *   bytes of all the call's files taken so far, and their size together
 * @property {AbortSignal} [signal] - stops the upload; nothing is sent when it comes before the first message
 */

/** @type {AsyncLocalStorage<UploadWatch>} */
const watching = new AsyncLocalStorage();

/**
 * Run `fn` with its uploads watched.
 *
 * @template T
 * @param {UploadWatch} watch
 * @param {() => T} fn
 * @returns {T}
 */
export function watchUploads(watch, fn) {
    return watching.run(watch, fn);
}

/**
 * The watcher of the running call, for the upload code: `took(fileName, bytes)` counts an accepted part, `signal` is
 * the caller's. Both do nothing when nobody watches.
 *
 * @param {number} total - bytes of all the files of the call
 * @returns {{signal: AbortSignal|undefined, took: (fileName: string, bytes: number) => void}}
 */
export function uploadWatcher(total) {
    const watch = watching.getStore();
    let sent = 0;
    return {
        signal: watch?.signal,
        took(fileName, bytes) {
            if (!watch?.onProgress) return;
            sent = Math.min(total, sent + bytes);
            try {
                watch.onProgress({ fileName, sent, total });
            } catch {
                // A watcher that fails must not fail the upload.
            }
        },
    };
}
