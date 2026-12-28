/**
 * Watching a send: which client ids it gives to Zalo, told before each request goes out, however many functions lie
 * between the caller and the request (as ./upload-watch.js does for uploads).
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** @type {AsyncLocalStorage<(clientId: number) => void>} */
const watching = new AsyncLocalStorage();

/**
 * Run `fn` and tell `onId` each client id its sends take.
 *
 * @template T
 * @param {(clientId: number) => void} onId - one that throws stops the send before its request
 * @param {() => T} fn
 * @returns {T}
 */
export const watchClientIds = (onId, fn) => watching.run(onId, fn);

/** A client id was taken, by the session (./api.js). */
export const tookClientId = (clientId) => watching.getStore()?.(clientId);
