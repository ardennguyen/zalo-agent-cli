/**
 * How complete the local message cache is, in the terms the daemon already
 * records it in: coverage gaps.
 *
 * A gap is a window in which this account's socket was down (`listen` and
 * `mcp start` file one through src/core/listener-lifecycle.js), so whatever
 * arrived in it may be missing from zalo.db. The self-heal closes what Zalo's
 * offline queue still holds; what it cannot reach stays `pending` until a
 * phone-backed `zalo-agent sync` covers it. This module reads that bookkeeping
 * and says it in plain words, with the exact `sync --from` run that restores
 * the gaps — the same advice `listen` prints, from src/core/sync-v2/gap-advice.js.
 *
 * Read-only: nothing here writes zalo.db or contacts Zalo.
 */

import { getPendingSyncGaps, countSyncGaps, countSyncRanges, countUnreadable, getSyncState } from "./db.js";
import { isAlarmingGap } from "./listener-lifecycle.js";
import { describeGap } from "./sync-v2/gap-advice.js";
import { lastRun } from "./sync-v2/progress.js";
import { oldGapAsk } from "./old-gaps.js";

/**
 * The coverage report for the account whose db is open.
 *
 * `command` restores every pending gap in one run: gaps are listed oldest
 * first, and a restore resolves each gap lying wholly inside its window, so
 * the window has to start on the oldest gap's (UTC) day — which is how
 * `describeGap` dates it. A later date would run, succeed, and leave the
 * older gaps pending.
 *
 * Throws "Database not initialized" when no db is open, as db.js does.
 *
 * @returns {{
 *   pendingCount: number,
 *   resolvedCount: number,
 *   pending: Array<{id: number, reason: string, from: string, to: string, fromTs: number, toTs: number,
 *     span: string, recordedAt: string|null, askedAgainAt?: string, command: string}>,
 *   command: string|null,
 *   hint: string
 * }}
 */
export function coverageReport() {
    const rows = getPendingSyncGaps();
    const { resolved } = countSyncGaps();

    const pending = rows.map((g) => {
        const advice = describeGap({
            fromTs: g.fromTs,
            toTs: g.toTs,
            reason: g.reason || undefined,
            pendingGaps: rows,
        });
        const asked = oldGapAsk(g);
        return {
            id: g.id,
            reason: advice.reason,
            from: advice.from,
            to: advice.to,
            fromTs: Number(g.fromTs) || 0,
            toTs: Number(g.toTs) || 0,
            span: advice.span,
            recordedAt: g.createdAt ? new Date(Number(g.createdAt)).toISOString() : null,
            // Zalo's offline queue was asked again for it (./old-gaps.js) and could not prove it whole.
            ...(asked && { askedAgainAt: new Date(asked.at).toISOString() }),
            // Restores this gap alone (and any later one).
            command: advice.command,
        };
    });

    if (rows.length === 0) {
        return {
            pendingCount: 0,
            resolvedCount: resolved,
            pending,
            command: null,
            hint:
                "No coverage gap is pending: no window in which this account's connection to Zalo was down is " +
                "waiting to be restored.",
        };
    }

    const oldest = describeGap({ ...rows[0], reason: rows[0].reason || undefined, pendingGaps: rows });
    const command = oldest.allCommand ?? oldest.command;
    return {
        pendingCount: rows.length,
        resolvedCount: resolved,
        pending,
        command,
        hint:
            `${rows.length} coverage gap(s) pending: windows in which this account's connection to Zalo was down, ` +
            "so messages from them may be missing from the local cache. " +
            `\`${command}\` restores them from the owner's phone — the phone asks for a tap on "ĐỒNG BỘ NGAY" — ` +
            "and a run that completes resolves every gap that starts on or after that date. Nothing has to be " +
            "stopped first: a running `mcp start` or `listen` performs the restore on its own socket.",
    };
}

/** Why a sync would help, by code ({@link syncReasons}). */
export const SYNC_REASON_CODES = Object.freeze([
    "COVERAGE_GAPS",
    "QUEUE_OVERFLOW",
    "LAST_SYNC_UNFINISHED",
    "NEVER_SYNCED",
    "UNREADABLE_MESSAGES",
]);

/** A gap Zalo itself reported: it dropped messages from this device's offline queue (./self-heal.js). */
const DROPPED_BY_ZALO = /^queue-(evicted|reset)/;

/**
 * Why a sync from the phone would help this account now, and what is known about the last one. Only what this machine
 * knows: `unknown` says in words what it does not, and nothing is inferred from it.
 *
 * | code | when |
 * |---|---|
 * | `COVERAGE_GAPS` | windows in which the connection was down are pending (`count`, `since`) |
 * | `QUEUE_OVERFLOW` | some of them are messages Zalo dropped from the offline queue |
 * | `LAST_SYNC_UNFINISHED` | the last sync stopped before it had everything (`count`: conversations left, if known) |
 * | `NEVER_SYNCED` | no sync from the phone has finished on this machine |
 * | `UNREADABLE_MESSAGES` | end-to-end encrypted messages are stored without their text (`count`) |
 *
 * @param {number} [now]
 * @returns {{syncReasons: Array<{code: string, count: number|null, since: string|null}>, lastSync: object,
 *   lastRun: object|null, lastConnectedAt: string|null, sinceLastConnectedMs: number|null, unknown: string[]}}
 */
export function syncReasons(now = Date.now()) {
    const iso = (t) => (Number(t) > 0 ? new Date(Number(t)).toISOString() : null);
    const reasons = [];
    const add = (code, count = null, since = null) => reasons.push({ code, count, since: iso(since) });
    const unknown = [];

    // A daemon's planned idle windows are not a loss: they are read back when it wakes.
    const gaps = getPendingSyncGaps().filter(isAlarmingGap);
    const dropped = gaps.filter((g) => DROPPED_BY_ZALO.test(String(g.reason)));
    if (gaps.length) add("COVERAGE_GAPS", gaps.length, gaps[0].fromTs);
    if (dropped.length) add("QUEUE_OVERFLOW", dropped.length, dropped[0].fromTs);

    const okAt = Number(getSyncState("lastSyncOkAt")) || null;
    const okFrom = getSyncState("lastSyncOkFrom");
    // An older version kept only the last run's window: one that began at the start was a full one.
    const fullAt =
        Number(getSyncState("fullSyncOkAt")) || (okAt && okFrom !== null && Number(okFrom) <= 0 ? okAt : null);
    const run = lastRun(now);
    const ranges = countSyncRanges();
    const left = ranges.pending + ranges.failed;
    if (run ? run.unfinished : left > 0)
        add("LAST_SYNC_UNFINISHED", left || null, run?.askedAt && Date.parse(run.askedAt));
    if (!okAt) add("NEVER_SYNCED");
    else if (!fullAt) unknown.push("Whether the full history was ever synced: only that a sync of a period finished.");

    const unreadable = countUnreadable();
    if (unreadable.count) add("UNREADABLE_MESSAGES", unreadable.count, unreadable.oldest);
    unknown.push(
        "Encrypted messages stored without their text by an older version are not counted.",
        "After how long away Zalo itself suggests a sync: compare sinceLastConnectedMs with a limit of your own.",
    );

    const connectedAt = Number(getSyncState("lastConnectedAt")) || null;
    return {
        syncReasons: reasons,
        lastSync: { at: iso(okAt), from: okFrom === null ? null : iso(okFrom), fullAt: iso(fullAt) },
        lastRun: run,
        lastConnectedAt: iso(connectedAt),
        sinceLastConnectedMs: connectedAt ? Math.max(0, now - connectedAt) : null,
        unknown,
    };
}
