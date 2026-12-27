/**
 * The `zalo-agent sync` socket stages, and `msg history`'s fetch, as a running
 * daemon performs them.
 *
 * `listen` and `mcp start` hold the account's one permitted WebSocket, and are
 * its one db writer while they run. These are the bodies they expose over the
 * loopback channel so `sync` and `msg history` can use that socket instead of
 * opening a second one and evicting them. See the "same hand-off, for
 * `zalo-agent sync`" section of src/core/daemon-channel.js for why, and for the
 * streaming protocol these `onEvent` calls travel over.
 *
 * Kept out of daemon-channel.js on purpose. That module is the transport, and
 * `msg send` imports it for `sendViaDaemon` -- pulling SyncV2's decrypt stack,
 * its CDN asset fetcher and its db writes into every message send to serve a
 * path `msg` never takes would be a poor trade. The daemons import this; the
 * channel only ever sees functions.
 *
 * Two rules these runners exist to enforce, both of which read as ordinary
 * option-passing and are neither:
 *
 *  1. `liveStore: false`. The daemon's own handlers already store every live
 *     message, reaction and receipt. SyncV2's built-in tap is for a CLI that
 *     owns the socket alone; here it would write everything a second time.
 *  2. `getApi()` per call, never a captured api. A daemon that hits a
 *     duplicate-session close re-logs-in and builds a new api object, and a
 *     stage bound to the old one would tap a socket the listener has already
 *     nulled. This is the same lesson `/send-attachments` learned when it
 *     captured the api instead of a getter.
 */
import { SyncV2, resolveMaxResumes } from "./sync-v2/index.js";
import { drainReactions, placeUnresolvedReactions } from "./sync-v2/reactions.js";
import { fetchAndCacheHistory } from "./history-fetch.js";
import { syncCloudIndex } from "./sync-v2/zcloud.js";
import { getSyncState, setSyncState } from "./db.js";
import { createStageLogger } from "./daemon-log.js";

/**
 * True while the listener's socket is connecting or open.
 *
 * Mirrors `socketAlive()` in src/commands/sync.js, because the caller needs
 * the same fact and cannot see this socket: an empty reaction drain means "the
 * queue is caught up" on a live socket and "we lost the connection" on a dead
 * one, and those need opposite advice.
 *
 * @param {object} api
 * @returns {boolean}
 */
function socketAlive(api) {
    const ws = api?.listener?.ws;
    return Boolean(ws) && ws.readyState <= 1;
}

/**
 * Wait for the daemon's own recovery to put a live socket back.
 *
 * A stage that loses its socket must not open one itself: `listen` and `mcp`
 * answer a close by logging in again and rebuilding the api, and a stage
 * tearing the old socket down or starting a new one would race that. So this
 * only WATCHES `getApi()` -- it never starts, stops or logs in anything -- and
 * returns once the daemon's api has an OPEN socket that is not the one the
 * stage lost.
 *
 * @param {object} args
 * @param {() => object} args.getApi - the daemon's current api
 * @param {object|null} args.lostWs - the socket object the stage was using
 * @param {object|null} args.lostApi - the api object the stage was using
 * @param {number} [args.timeoutMs]
 * @param {number} [args.pollMs]
 * @param {(message: string) => void} [args.log]
 * @param {(ms: number) => Promise<void>} [args.sleep] - test seam
 * @param {() => number} [args.now] - test seam
 * @param {AbortSignal} [args.signal] - the stage's cancel: the wait ends at once, with null
 * @returns {Promise<{api: object}|null>} the api to continue on, or null when none came back in time (or the stage
 *   was cancelled)
 */
export async function waitForDaemonSocket({
    getApi,
    lostWs,
    lostApi,
    timeoutMs = 120000,
    pollMs = 500,
    log = () => {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    signal,
}) {
    const startedAt = now();
    log(`the socket was lost mid-stage; waiting up to ${Math.round(timeoutMs / 1000)}s for the daemon to reconnect`);
    for (;;) {
        let api = null;
        try {
            api = getApi();
        } catch {
            /* the daemon is between sessions */
        }
        const ws = api?.listener?.ws;
        if (ws && ws.readyState === 1 && (api !== lostApi || ws !== lostWs)) {
            log(`the daemon reconnected after ${((now() - startedAt) / 1000).toFixed(1)}s; resuming the stage`);
            return { api };
        }
        if (signal?.aborted) {
            log("the stage was cancelled while it waited for the daemon to reconnect");
            return null;
        }
        if (now() - startedAt >= timeoutMs) {
            log(
                `the daemon did not reconnect within ${Math.round(timeoutMs / 1000)}s; the stage ends with what it has`,
            );
            return null;
        }
        await sleep(pollMs);
    }
}

/**
 * Wrap each runner so it writes to the daemon's log.
 *
 * Here, rather than in the channel route or the MCP job tracker, because both
 * of those call the same runners: the channel streams events to the CLI that
 * asked and the job tracker keeps the last twenty, and neither wrote anything
 * to daemon.log. Wrapping the runners covers `zalo-agent sync`, `msg history`
 * and the `zalo_sync` tool alike.
 *
 * @param {Record<string, Function>} runners
 * @param {{log: (message: string) => void, monitor: object|null}} deps
 * @returns {Record<string, Function>}
 */
function traceRunners(runners, { log, monitor }) {
    return Object.fromEntries(
        Object.entries(runners).map(([stage, run]) => [
            stage,
            async (params = {}, onEvent = () => {}, signal, internal) => {
                const trace = createStageLogger({ stage, log, monitor });
                trace.start(params);
                try {
                    const result = await run(
                        params,
                        (event) => {
                            try {
                                trace.event(event);
                            } catch {
                                /* a logging problem never reaches the stage */
                            }
                            onEvent(event);
                        },
                        signal,
                        internal,
                    );
                    trace.finish(result);
                    return result;
                } catch (error) {
                    trace.fail(error);
                    throw error;
                } finally {
                    trace.stop();
                }
            },
        ]),
    );
}

/**
 * Build the stage runners for `startDaemonChannel({ runners })`.
 *
 * @param {object} args
 * @param {() => object} args.getApi - resolves the daemon's CURRENT session
 * @param {string} args.accountName - ownId; picks the account data dir
 * @param {(res: object) => void|Promise<void>} [args.onMessagesRestored] - optional hook after messages restore
 * @param {(name: string) => void|Promise<void>} [args.onSelfName] - optional hook when active account's profile name is refreshed
 * @param {(message: string) => void} [args.log] - where each stage writes its parameters, every progress
 *   phase, a periodic "still running" line and its result or failure (daemon.log); silent without it
 * @param {{takeMax: () => number}} [args.monitor] - event-loop monitor; its worst stall is added to the
 *   "still running" lines
 * @param {typeof syncCloudIndex} [args.cloudWalk] - the cloud walker (tests)
 * @param {(params: {slot?: number, waitMs?: number}) => Promise<object>} [args.cloudKey] - the zCloud key request
 *   (src/core/after-login.js `cloudKeyStage`); with it the daemon runs a `cloud-key` stage
 * @returns {Record<string, (params: object, onEvent: (e: object) => void) => Promise<object>>}
 */
export function createSyncRunners({
    getApi,
    accountName,
    onMessagesRestored,
    onSelfName,
    log = () => {},
    monitor = null,
    cloudWalk = syncCloudIndex,
    cloudKey = null,
}) {
    /** The live api, or a refusal the CLI can print. */
    const liveApi = (what) => {
        const api = getApi();
        if (!api?.listener) throw new Error(`this daemon has no listener to run the ${what} on`);
        return api;
    };

    const runners = {
        /**
         * transfer-sync-v2 message restore (socket cmd 590/591).
         *
         * Still prompts the owner's phone exactly once — routing through the
         * daemon removes the second WebSocket, not the confirmation. The
         * daemon never calls this on its own; an explicit CLI sync or MCP
         * sync request authorized by the owner reaches it. The one exception
         * is a login's ticked "sync messages" offer that a `login
         * --session-only` left to this daemon (src/core/after-login.js): the
         * tick is the owner's consent at the login, and its key means the
         * phone does not ask; a key too old to spare the tap starts nothing.
         *
         * @param {{days?: number|null, from?: string|number, waitMs?: number,
         *   shardSize?: number, waveSize?: number, concurrency?: number, recentConversations?: number,
         *   recentMessages?: number, fullResync?: boolean}} params
         * @param {(e: {phase: string, detail?: string}) => void} onEvent
         * @param {AbortSignal} [signal] - aborted by `POST /sync/cancel`: the restore keeps what arrived, releases
         *   its sessions on the phone and returns `reason: "cancelled"`
         * @param {{tempKey?: string, control?: object}} [internal] - from this daemon itself, never from a
         *   channel request: the key of a ticked login offer (src/core/after-login.js); a sync job's handle on the wait for
         *   the phone (src/mcp/sync-jobs.js `resend`, the channel's `/sync/resend`)
         * @returns {Promise<object>} SyncV2.restore() result, as-is
         */
        async messages(params = {}, onEvent = () => {}, signal, internal = {}) {
            const api = liveApi("restore");
            // The api and socket the stage is on, kept current across reconnects.
            let current = { api, ws: api.listener?.ws ?? null };
            const res = await new SyncV2(api, accountName).restore({
                days: params.days ?? null,
                from: params.from,
                waitMs: Number(params.waitMs) || undefined,
                shardSize: Number(params.shardSize) || undefined,
                waveSize: Number(params.waveSize) || undefined,
                concurrency: Number(params.concurrency) || undefined,
                recentConversations: Number.isInteger(params.recentConversations)
                    ? params.recentConversations
                    : undefined,
                recentMessages: Number(params.recentMessages) || undefined,
                fullResync: params.fullResync === true,
                // The phone's key from a login's ticked "sync messages" offer (src/core/after-login.js): the phone
                // does not ask again. Only this daemon's own after-login step hands one over, as `internal` (never
                // a channel parameter, and never in the stage's logged parameters).
                tempKey: typeof internal?.tempKey === "string" ? internal.tempKey : undefined,
                signal,
                // Filled by the restore while the phone's answer is waited for (zalo_sync `resend`).
                control: internal?.control,
                // See rule 1 in this file's header: the daemon is the tap.
                liveStore: false,
                // Explicit, not left to the default: a CLI that owns the
                // socket runs one heartbeat across its whole window and turns
                // this off, but a daemon has no such window -- the listener pings on
                // the server's own 180s interval, which is the entire width of
                // the phone wait. So the restore keeps its own.
                keepAlive: true,
                // A `reconnect` that only WAITS. The CLI passes one that opens the
                // socket itself, because it owns the socket's lifecycle for the
                // length of the run; here the daemon does, and it reconnects on
                // its own terms -- `listen`/`mcp` answer a close by re-logging-in
                // and rebuilding the api, and a stage tearing the socket down or
                // starting one would race that. So this never touches the
                // listener: it watches `getApi()` until the daemon's recovery has
                // an open socket, then hands that api back and the restore
                // re-requests the batches that never arrived. Before this, any
                // lost socket (close 1006, which Zalo does not offer to retry) ended
                // a long restore as partial and the next one asked the phone again.
                // How many reconnects a restore may spend is one rule for the CLI and a daemon: `resolveMaxResumes`
                // (its default, three, since 2026-10-28; `params.maxResumes` overrides, capped).
                maxResumes: resolveMaxResumes(params.maxResumes),
                reconnect: async () => {
                    const back = await waitForDaemonSocket({
                        getApi,
                        lostWs: current.ws,
                        lostApi: current.api,
                        timeoutMs: Number(params.reconnectWaitMs) || undefined,
                        signal,
                        log: (m) => log(`[sync:messages] ${m}`),
                    });
                    if (back) current = { api: back.api, ws: back.api.listener?.ws ?? null };
                    return back;
                },
                onStatus: onEvent,
                onSelfName,
            });
            if (typeof onMessagesRestored === "function") {
                try {
                    await onMessagesRestored(res);
                } catch {
                    /* best-effort cache refresh */
                }
            }
            return res;
        },

        /**
         * `msg history`'s fetch AND its cache write, on this daemon.
         *
         * `msg history` used to open its own WebSocket for the socket scan,
         * which evicted the running daemon with code 3000; the daemon retried
         * and evicted it back, and messages arriving in the flap were lost with
         * no gap recorded. Then this stage paged the stream on the daemon's
         * socket but wrote nothing: the CLI wrote the frames it returned, and a
         * group's cloud-message store fetch never came here at all, so with a
         * daemon up the account had two db writers.
         *
         * Now the daemon does the whole job, through the same
         * fetchAndCacheHistory the CLI runs when no daemon is up: a group's
         * cloud-message store first, then the old-message stream on THIS
         * listener, then the insert-if-absent write through this process's
         * connection -- the account's one writer, under daemon.lock. The frames
         * still cross the wire, because the CLI prints them; it writes none.
         *
         * No `connect`: the listener is already running, and a stage never
         * opens or closes it.
         *
         * @param {{threadId: string, threadType: number, limit?: number,
         *   scanLimit?: number, timeoutMs?: number, fromMsgId?: string|null, aroundMsgId?: string|null}} params
         * @param {(p: object) => void} onEvent - fetchAndCacheHistory's progress lines
         * @returns {Promise<{frames: Array<object>, source: string, rawScanned: number,
         *   cached: boolean, added: number, untouched: number}>}
         */
        async history(params = {}, onEvent = () => {}) {
            const api = liveApi("history fetch");
            return fetchAndCacheHistory(api, params.threadId, params.threadType, {
                limit: params.limit,
                scanLimit: params.scanLimit,
                timeoutMs: params.timeoutMs,
                fromMsgId: params.fromMsgId || null,
                aroundMsgId: params.aroundMsgId || null,
                onProgress: onEvent,
            });
        },

        /**
         * Reaction backlog drain (socket cmd 610/611), plus the retry pass.
         *
         * The retry has to happen HERE rather than in the invoking CLI.
         * `drainReactions` hands back the reactions whose target message was
         * not in the cache when they arrived, and placing them is a WRITE —
         * the daemon holds `daemon.lock` and is the account's one db writer.
         * Sending the raw reaction objects back over the wire for the CLI to
         * write would put message content on a pipe for no reason and write to
         * a db this process owns. So: place them here, return counts.
         *
         * @param {{waitMs?: number, maxPages?: number, applyRemovals?: boolean}} params
         * @param {(p: object) => void} onEvent
         * @returns {Promise<object>} drainReactions stats, with `unresolved`
         *   replaced by the counts `placed` and `unresolvedLeft`
         */
        async reactions(params = {}, onEvent = () => {}) {
            const api = liveApi("reaction drain");
            const stats = await drainReactions({
                listener: api.listener,
                timeoutMs: Number(params.waitMs) || undefined,
                maxPages: Number(params.maxPages) || undefined,
                applyRemovals: params.applyRemovals !== false,
                onProgress: onEvent,
            });
            const placed = placeUnresolvedReactions(stats.unresolved);
            return {
                ...stats,
                // The array does not cross the wire; its size does.
                unresolved: undefined,
                placed,
                unresolvedLeft: (stats.unresolved?.length || 0) - placed,
                socketAlive: socketAlive(api),
            };
        },

        /**
         * One walk of the zCloud queue (`sync`'s cloud stage, `sync-cloud`), in this daemon (D31, ZP-09).
         *
         * The walk is REST, not socket, but it writes `cloud_items` and the `cloudCursor`, and this daemon walks the
         * same queue on its own when the server sends cmd 621 (src/core/cloud-verify.js). Two walkers at once could
         * write the cursor out of order, and a `--full` sweep could delete what the other had just recorded. Running
         * it here, under the channel's stage lock that the cmd 621 walk also takes, makes them one at a time, with
         * this process as the account's one writer.
         *
         * @param {{resume?: string, full?: boolean, pageSize?: number, maxPages?: number, dryRun?: boolean}} params -
         *   `resume` wins over the saved place; `full` walks from the top and sweeps; `dryRun` writes nothing
         * @param {(p: object) => void} onEvent - one `cloud-page` event per page
         * @returns {Promise<object>} syncCloudIndex() stats
         */
        async cloud(params = {}, onEvent = () => {}) {
            const api = getApi();
            if (!api) throw new Error("this daemon has no session to walk the cloud queue with");
            return cloudWalk({
                api,
                lastNoiseId: params.resume || getSyncState("cloudCursor") || "",
                full: params.full === true,
                pageSize: Number(params.pageSize) || undefined,
                maxPages: Number(params.maxPages) || undefined,
                dryRun: params.dryRun === true,
                onProgress: onEvent,
                onPage: (p) => setSyncState("cloudCursor", p.cursor),
            });
        },
    };

    if (typeof cloudKey === "function") {
        /**
         * `cloud key setup --confirm` beside this daemon: register the device and fetch the zCloud key on this socket,
         * the same step the daemon runs on its own (src/core/after-login.js). The phone answers a registered device
         * without a prompt. Never the key itself in the result.
         *
         * @param {{slot?: number, wait?: number}} params - `wait` in seconds
         * @returns {Promise<{stored: boolean, keyVersion: number|null, status: string, error?: string}>}
         */
        runners["cloud-key"] = async (params = {}) => {
            liveApi("zCloud key request");
            const slot = Number.isInteger(params.slot) ? params.slot : undefined;
            const waitMs = Number(params.wait) > 0 ? Number(params.wait) * 1000 : undefined;
            return cloudKey({ slot, waitMs });
        };
    }

    return traceRunners(runners, { log, monitor });
}
