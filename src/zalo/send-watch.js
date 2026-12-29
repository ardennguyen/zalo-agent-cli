/**
 * Watching a send: which client ids it gives to Zalo, told right before each request that makes a message, however many
 * functions lie between the caller and the request (as ./upload-watch.js does for uploads). What comes before that
 * request (an upload, a look at an address, the conversation's settings) sends nothing, so nothing is told of it.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** @type {AsyncLocalStorage<(clientId: number, o?: {left?: boolean}) => void>} */
const watching = new AsyncLocalStorage();

/**
 * Run `fn` and tell `onId` the client id of each message it is about to ask of Zalo.
 *
 * @template T
 * @param {(clientId: number, o?: {left?: boolean}) => void} onId - `left`: as for {@link tookClientId}; one that throws stops the send before its request; a watcher around this one
 *   hears of the id too
 * @param {() => T} fn
 * @returns {T}
 */
export function watchClientIds(onId, fn) {
    const outer = watching.getStore();
    const both = (id, o) => {
        outer?.(id, o);
        onId(id, o);
    };
    return watching.run(both, fn);
}

/**
 * The message with this client id is asked of Zalo now: by the session as it draws the id (./api.js `nextClientId`), or
 * by a sender that drew it earlier (`draftClientId`).
 *
 * @param {number} clientId
 * @param {{left?: boolean}} [o] - `left`: Zalo has it already (an upload that made the message by itself), so it is too
 *   late to stop the send
 */
export const tookClientId = (clientId, o) => watching.getStore()?.(clientId, o);
