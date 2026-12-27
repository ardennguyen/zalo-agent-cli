/**
 * Releasing the phone sync sessions a dead run left open, as Zalo does: when the socket connects and no sync runs.
 *
 * A crash, a sleep or a lost connection ends a restore without its releases, and the phone goes on holding the sync
 * open. The sessions are written down (src/zalo/transfer-sync/channel.js); this sends their release, and nothing else:
 * no request, so the phone is never asked for anything. It holds the daemon's stage lock while it sends (one try per
 * session, and it stops at the first silence), so it never runs beside a sync and never keeps one waiting for long.
 *
 * `listen` and `mcp start` both attach it (AGENTS.md section 13).
 */
import { resolve } from "node:path";
import { codecForDir } from "../keystore/index.js";
import { createSessionStore, createSyncChannel } from "../../zalo/transfer-sync/channel.js";
import { decodeFrame } from "../../zalo/listener/frames.js";
import { CMD_AUTHEN } from "../../zalo/listener/socket-tap.js";

/** The answer to a release. */
const CMD_RELEASE = 591;

/** How long after a handshake the clean-up starts: what must go first on a new socket goes first. */
export const CLEANUP_DELAY_MS = 3_000;

/** The file an account's open sync sessions are written in. */
export const openSessionsFile = (accountDir) => resolve(accountDir, "sync", "open-sessions.json");

/**
 * Release what is left over at each handshake.
 *
 * @param {object} args
 * @param {{on: (cmd: number, fn: (frame: object) => void) => () => void}} args.tap - the daemon's socket tap
 * @param {() => object} args.getApi - the logged-in session, or throws
 * @param {string} args.accountDir
 * @param {ReturnType<import("../daemon-channel.js").createStageLock>} args.lock
 * @param {(line: string) => void} [args.log]
 * @param {number} [args.delayMs]
 * @param {() => number} [args.now]
 * @param {object} [args.store] - where the sessions are written down (tests)
 * @param {object} [args.channelOptions] - more options for the channel (tests)
 * @returns {{run: () => Promise<number>, stop: () => void}} `run` cleans up now and resolves to how many were released
 */
export function attachSyncSessionCleanup({
    tap,
    getApi,
    accountDir,
    lock,
    log = (line) => console.error(line),
    delayMs = CLEANUP_DELAY_MS,
    now = Date.now,
    store = createSessionStore(openSessionsFile(accountDir), { codec: codecForDir(accountDir) }),
    channelOptions = {},
}) {
    let running = null;
    let timer = null;
    let stopped = false;

    async function clean() {
        if (!store.load().length) return 0;
        // Behind a running sync or catch-up, never beside it.
        const release = await lock.acquire("sync-cleanup");
        let off = () => {};
        try {
            if (stopped) return 0;
            const listener = getApi().listener;
            if (listener?.ws?.readyState !== 1) return 0;
            const channel = createSyncChannel({
                getListener: () => listener,
                decode: (parsed) => decodeFrame(parsed, listener.cipherKey),
                store,
                now,
                log: (line) => log(`sync clean-up: ${line}`),
                ...channelOptions,
            });
            off = tap.on(CMD_RELEASE, (frame) => channel.handleFrame(frame.raw));
            return await channel.cleanLeftovers();
        } finally {
            off();
            release();
        }
    }

    const run = () => {
        running ??= clean()
            .catch((e) => {
                log(`sync clean-up: failed: ${e?.message || e}`);
                return 0;
            })
            .finally(() => {
                running = null;
            });
        return running;
    };

    const offConnect = tap.on(CMD_AUTHEN, () => {
        clearTimeout(timer);
        timer = setTimeout(() => void run(), delayMs);
        timer.unref?.();
    });

    return {
        run,
        stop() {
            stopped = true;
            clearTimeout(timer);
            offConnect();
        },
    };
}
