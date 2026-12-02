/**
 * The fake phone's stand-in codecs (./phone.js `fakeCodecs`) as a module the restore's store worker can load
 * (src/core/sync-v2/store-worker.js `codecsModule`): a test cannot hand functions to a thread.
 *
 * `data.decryptDelayMs` makes every message decrypt take that long; `data.failToLoad` makes the codecs fail to load;
 * `data.exitOnMessage` ends the thread that decrypts the first message batch (a worker that dies mid-restore).
 */
import { fakeCodecs } from "./phone.js";

/**
 * @param {{decryptDelayMs?: number, failToLoad?: boolean, exitOnMessage?: boolean}} [data]
 * @returns {Promise<object>} the codecs
 */
export async function loadCodecs(data = {}) {
    if (data?.failToLoad) throw new Error("no codecs here");
    const codecs = fakeCodecs({ decryptDelayMs: Number(data?.decryptDelayMs) || 0 });
    if (data?.exitOnMessage) {
        codecs.zproto = {
            ...codecs.zproto,
            // The conversation list decodes; the first batch of messages ends the thread.
            decryptMessage: (chunk) => {
                if (Buffer.from(chunk).includes("partitionsList")) process.exit(7);
                return { plaintext: Buffer.from(chunk) };
            },
        };
    }
    return codecs;
}
