/**
 * Watching a send: which client ids it gives to Zalo, told before each request goes out, however many functions lie
 * between the caller and the request (as ./upload-watch.js does for uploads).
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** @type {AsyncLocalStorage<(clientId: number) => void>} */
const watching = new AsyncLocalStorage();

/**
 * Run `fn` with no watcher: for an upload that is only the preparation of a send and has client ids of its own.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export const unwatched = (fn) => watching.exit(fn);

/**
 * Run `fn` and tell `onId` each client id its sends take.
 *
 * @template T
 * @param {(clientId: number) => void} onId - one that throws stops the send before its request; a watcher around this one
 *   hears of the id too
 * @param {() => T} fn
 * @returns {T}
 */
export function watchClientIds(onId, fn) {
    const outer = watching.getStore();
    const both = (id) => {
        outer?.(id);
        onId(id);
    };
    return watching.run(both, fn);
}

/** A client id was taken, by the session (./api.js). */
export const tookClientId = (clientId) => watching.getStore()?.(clientId);
