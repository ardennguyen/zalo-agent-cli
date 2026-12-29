/**
 * Watching an upload: how much of its files Zalo has taken, and stopping it.
 *
 * The caller of a send wraps it in {@link watchUploads}; the upload code (./api/upload.js) finds the watcher by itself,
 * however many functions lie between, so no send option has to be passed along.
 *
 * A send uploads everything it has before its first message goes out. That moment is the only one a watcher has to know:
 * before it nothing was sent and the send can be stopped, after it a message may be in the conversation. So `sent`
 * reaches `total` then and not before, also when Zalo has had all bytes for a while or had the files already.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * @typedef {object} UploadWatch
 * @property {(p: {fileName: string, sent: number, total: number}) => void} [onProgress] - after each accepted part:
 *   bytes of all the call's files taken so far, and their size together; `sent` is `total` when the first message goes out
 * @property {AbortSignal} [signal] - stops the send until then; later it changes nothing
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
 * The watcher of the running call, for the upload code: `took(fileName, bytes)` counts an accepted part, `sending()`
 * comes right before the first message (it throws when the caller has stopped the send), `began` says whether that was,
 * `signal` is the caller's. Without a watcher only `began` does anything.
 *
 * @param {number} total - bytes of all the files of the call
 * @returns {{signal: AbortSignal|undefined, began: boolean, took: (fileName: string, bytes: number) => void,
 *   sending: () => void}}
 */
export function uploadWatcher(total) {
    const watch = watching.getStore();
    let sent = 0;
    let last = "";
    const tell = () => {
        try {
            watch?.onProgress?.({ fileName: last, sent, total });
        } catch {
            // A watcher that fails must not fail the upload.
        }
    };
    return {
        signal: watch?.signal,
        began: false,
        took(fileName, bytes) {
            if (this.began) return;
            last = fileName;
            sent = Math.max(0, Math.min(total - 1, sent + bytes));
            tell();
        },
        sending() {
            if (this.began) return;
            watch?.signal?.throwIfAborted();
            this.began = true;
            sent = total;
            tell();
        },
    };
}
