/**
 * The reaction backlog (cmd 610/611), stored in this account's cache.
 *
 * The request and its paging are the protocol layer's (src/zalo/listener/reactions.js); this module hands it the
 * live-store writer, so every reaction the backlog returns lands in zalo.db the way a live one does.
 */

import { drainReactionBacklog, DEFAULT_MAX_PAGES, DEFAULT_TIMEOUT_MS } from "../../zalo/listener/reactions.js";
import { storeLiveReaction } from "../live-store.js";
import { runInTransaction } from "../db.js";

export { DEFAULT_MAX_PAGES, DEFAULT_TIMEOUT_MS };

/** One backlog reaction into the cache. */
const storeBacklogReaction = (r) => storeLiveReaction(r, { source: "backlog" });

/**
 * Drain the reaction backlog for both thread types and store what comes back.
 *
 * The caller owns the socket: it must hold `daemon.lock`, start the listener and stop it afterwards. Options and
 * result are those of `drainReactionBacklog` (src/zalo/listener/reactions.js), without `store`.
 *
 * @param {object} opts
 * @returns {Promise<{pages: number, received: number, stored: number, changed: number,
 *   skippedRemovals: number, byType: object, truncated: boolean, unresolved: object[]}>}
 */
export function drainReactions(opts = {}) {
    return drainReactionBacklog({ ...opts, store: storeBacklogReaction, inOnePage: inOneCommit });
}

/**
 * Run a batch of writes in one commit (every commit is a synced write); a transaction that cannot be had (no database
 * open) runs them as they are.
 */
function inOneCommit(fn) {
    let ran = false;
    try {
        return runInTransaction(() => {
            ran = true;
            return fn();
        });
    } catch (e) {
        if (ran) throw e;
        return fn();
    }
}

/**
 * Replay reactions the drain could not place when they arrived.
 *
 * `drainReactions` hands these back rather than dropping them: the backlog
 * reaches further back than a windowed restore, so a reaction's target message
 * may only be written after the drain saw it. A caller that has since stored
 * more messages — `zalo-agent sync`, which restores before it drains — replays
 * them through here.
 *
 * This WRITES, so it belongs in whichever process owns the db: the CLI when it
 * holds the socket itself, the daemon when the stage runs through its channel.
 * Shared so the two paths cannot drift.
 *
 * @param {object[]} [unresolved] - `drainReactions()` stats.unresolved
 * @returns {number} how many were placed this time
 */
export function placeUnresolvedReactions(unresolved = []) {
    const each = () => {
        let placed = 0;
        for (const r of unresolved || []) {
            if (storeBacklogReaction(r).stored) placed++;
        }
        return placed;
    };
    // Hundreds of reactions in one commit rather than one each.
    if (!unresolved?.length) return 0;
    return inOneCommit(each);
}
