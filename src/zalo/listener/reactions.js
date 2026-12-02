/**
 * Retrieve existing reactions from Zalo's server over the socket.
 *
 * Reactions are the one thing a transfer sync cannot restore — the Sync2
 * payload has no reaction field — which this project long read as "a reaction
 * not captured live is gone for good". That conclusion was wrong: they can be
 * fetched over the SAME socket with cmd 610 (1-1) and cmd 611 (group), asked
 * right after every connect. Measured live on a real account, one request
 * pair returned 28 DM and 50 group reactions with full detail — target msgId,
 * icon, rType and the reacting user — while the local cache held one row.
 *
 * The listener already speaks the request (`listener.requestOldReactions`) and
 * emits the objects (`old_reactions`). Two things it does not
 * do, which is why this module exists:
 *
 *  1. It surfaces neither `lastActionId` nor `more`, so a caller using only the
 *     event gets exactly one page and cannot tell whether more exist. The
 *     server said `more: 1` for groups on the very first probe. We read those
 *     fields off the raw socket, the same way SyncV2 taps cmd 601.
 *  2. Its old-reactions handler omits the `JSON.parse(content)` its live
 *     handler performs, so `content` arrives as a string.
 *     The caller's `store` absorbs both forms.
 *
 * Storing is the caller's: this module requests, pages and hands every reaction to `opts.store`. The CLI's
 * wrapper (src/core/sync-v2/reactions.js) passes its live-store writer.
 */

import { decodeFrame } from "./frames.js";

/** Thread type values. */
const THREAD_USER = 0;
const THREAD_GROUP = 1;

/** Socket commands carrying the reaction backlog. */
const CMD_DM = 610;
const CMD_GROUP = 611;

/** Default per-request deadline. A queue that has nothing to say says nothing. */
export const DEFAULT_TIMEOUT_MS = 15000;

/** Pages per thread type: none. The server pages with `more`; the runaway stop is an anchor (`lastActionId`) that
 * does not move, reported as `stalled`. A caller may still pass a bound. */
export const DEFAULT_MAX_PAGES = Infinity;

/**
 * Drain the reaction backlog for both thread types and hand what comes back to `opts.store`.
 *
 * The caller owns the socket: it must hold `daemon.lock`, start the listener
 * and stop it afterwards — same contract as {@link backfillOverSocket}.
 *
 * @param {object} opts
 * @param {import("./listener.js").Listener} opts.listener - a started listener
 * @param {(reaction: object) => {stored: boolean, changed?: number, reason?: string}} opts.store - writes one
 *   reaction; `reason: "reaction target not resolvable"` puts it in `unresolved`
 * @param {(writePage: () => void) => void} [opts.inOnePage] - runs one page's writes (the app gives a transaction,
 *   so a page of hundreds of reactions is one commit, not one each); by default they just run
 * @param {number} [opts.timeoutMs=15000] - per-page deadline
 * @param {number} [opts.maxPages=Infinity] - opt-in bound per thread type
 * @param {boolean} [opts.applyRemovals=true] - apply backlog entries with an empty
 *   icon (un-reacts). ON by default, because the backlog is an ordered ACTION
 *   LOG, not a snapshot of current state: it replays adds and removals in
 *   sequence, so skipping the removals leaves reactions the user already took
 *   off. Measured — one message came back with four reaction events where the
 *   app showed one; replaying in order reproduced the one.
 * @param {(p: object) => void} [opts.onProgress]
 * @returns {Promise<{pages: number, received: number, stored: number, changed: number,
 *   skippedRemovals: number, byType: object, truncated: boolean, stalled: boolean, unresolved: object[]}>}
 *   `unresolved` holds the reactions whose target message was not in the cache
 *   when they arrived. The backlog reaches further back than a windowed
 *   restore, and when the drain runs beside a restore its target may simply
 *   not be written yet -- so a caller that has since stored more messages can
 *   pass these back through its store once more.
 */
export async function drainReactionBacklog(opts = {}) {
    const {
        listener,
        store,
        inOnePage = (writePage) => writePage(),
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxPages = DEFAULT_MAX_PAGES,
        applyRemovals = true,
        onProgress = () => {},
    } = opts;
    if (!listener) throw new Error("drainReactions needs a started listener");
    if (typeof store !== "function") throw new Error("drainReactionBacklog needs a store function");

    const stats = {
        pages: 0,
        received: 0,
        stored: 0,
        changed: 0,
        skippedRemovals: 0,
        byType: { dm: 0, group: 0 },
        truncated: false,
        stalled: false,
        unresolved: [],
    };

    // The raw tap is the only place `more` and `lastActionId` exist. Without it
    // a drain stops after one page and reports success.
    const envelopes = [];
    const onRaw = (buf) => {
        if (!(buf instanceof Buffer) || buf.length < 4) return;
        const cmd = buf.readUInt16LE(1);
        if (cmd !== CMD_DM && cmd !== CMD_GROUP) return;
        try {
            const parsed = JSON.parse(buf.subarray(4).toString("utf8"));
            if (typeof parsed.data !== "string") return;
            // decodeFrame is the listener's own decoder (src/zalo/listener/frames.js).
            const data = decodeFrame(parsed, listener.cipherKey)?.data;
            envelopes.push({ cmd, lastActionId: data?.lastActionId, more: Number(data?.more) || 0 });
        } catch {
            /* a frame we cannot read is not a frame we need */
        }
    };

    /** One request/response round for a thread type. */
    const page = (threadType, anchor) =>
        new Promise((resolve) => {
            const cmd = threadType === THREAD_USER ? CMD_DM : CMD_GROUP;
            let settled = false;
            const before = envelopes.length;

            const finish = (objs) => {
                if (settled) return;
                settled = true;
                listener.removeListener("old_reactions", handler);
                clearTimeout(timer);
                // Match the envelope to this round by command.
                const env = envelopes.slice(before).find((e) => e.cmd === cmd) || {};
                resolve({ objs, more: env.more || 0, lastActionId: env.lastActionId });
            };

            const handler = (objs, isGroup) => {
                const want = threadType === THREAD_GROUP;
                if (isGroup !== want) return; // the other type's answer
                // The envelope can land after the event; give it a tick.
                setTimeout(() => finish(objs || []), 50);
            };
            const timer = setTimeout(() => finish(null), timeoutMs);

            listener.on("old_reactions", handler);
            try {
                listener.requestOldReactions(threadType, anchor ?? null);
            } catch (e) {
                onProgress({ phase: "warn", detail: `request failed: ${e.message}` });
                finish(null);
            }
        });

    listener.ws?.on("message", onRaw);
    try {
        for (const threadType of [THREAD_USER, THREAD_GROUP]) {
            const label = threadType === THREAD_USER ? "dm" : "group";
            let anchor = null;
            for (let p = 0; p < maxPages; p++) {
                const { objs, more, lastActionId } = await page(threadType, anchor);
                if (objs === null) {
                    onProgress({ phase: "timeout", type: label, detail: `no answer within ${timeoutMs}ms` });
                    break;
                }
                stats.pages++;
                stats.received += objs.length;
                // The page's results are counted once its writes are in (a transaction that is retried writes again).
                let results = [];
                inOnePage(() => {
                    results = [];
                    for (const r of objs) {
                        const icon = reactionIcon(r);
                        if (!icon && !applyRemovals) {
                            results.push({ r, skipped: true });
                            continue;
                        }
                        results.push({ r, res: store(r) });
                    }
                });
                for (const { r, res, skipped } of results) {
                    if (skipped) stats.skippedRemovals++;
                    else if (res.stored) {
                        stats.stored++;
                        stats.changed += res.changed || 0;
                        stats.byType[label]++;
                    } else if (res.reason === "reaction target not resolvable") {
                        stats.unresolved.push(r);
                    }
                }
                onProgress({
                    phase: "page",
                    type: label,
                    page: p + 1,
                    received: objs.length,
                    stored: stats.stored,
                    more,
                });
                // `more` is the server's own "there is another page"; without a
                // fresh anchor we would re-request the same one forever.
                if (!more) break;
                if (!lastActionId || String(lastActionId) === String(anchor)) {
                    // More was promised but the cursor did not move: stop instead of asking for the same page forever.
                    stats.stalled = true;
                    onProgress({ phase: "warn", detail: `${label}: the server's cursor did not advance; stopped` });
                    break;
                }
                anchor = String(lastActionId);
                if (p === maxPages - 1) stats.truncated = true;
            }
        }
    } finally {
        try {
            listener.ws?.off?.("message", onRaw);
        } catch {
            /* the socket may already be gone */
        }
    }

    return stats;
}

/**
 * The icon on a reaction object, whichever form its content arrived in.
 *
 * @param {object} reaction
 * @returns {string}
 */
function reactionIcon(reaction) {
    const c = reaction?.data?.content;
    if (typeof c === "string") {
        try {
            return JSON.parse(c)?.rIcon ?? "";
        } catch {
            return "";
        }
    }
    return c?.rIcon ?? "";
}
