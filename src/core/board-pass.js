/**
 * One board pass over the cached threads: notes, pinned messages, polls and reminders, which live behind per-thread
 * board endpoints rather than in the message stream. What `sync-boards` and `sync`'s boards stage run, and what the
 * MCP server's `boards` sync stage calls too; it reports through `onProgress` instead of printing.
 */

import { clearSyncState, getGoneThreadIds, getRecentThreads, getSyncState, getThreadType, setSyncState } from "./db.js";
import { syncBoards } from "./sync-v2/board.js";

/** Where a pass stopped by Zalo's 221 left off; the next full pass starts there. */
export const BOARD_RESUME_KEY = "boardPass:resumeFrom";

/**
 * `boardGone:<threadId>`: Zalo answered that this account has no board in the conversation (`{at, code}`, see
 * BOARD_GONE_CODES). Passes leave the thread out until it shows signs of life after `at`.
 *
 * @param {string} threadId
 * @returns {string}
 */
export const boardGoneKey = (threadId) => `boardGone:${threadId}`;

/**
 * A thread's board-gone record, or null.
 *
 * @param {string} threadId
 * @returns {{at: number, code: number|null}|null}
 */
export function getBoardGone(threadId) {
    const raw = getSyncState(boardGoneKey(threadId));
    if (!raw) return null;
    try {
        const v = JSON.parse(raw);
        const at = Number(v?.at);
        return Number.isFinite(at) ? { at, code: Number.isFinite(Number(v?.code)) ? Number(v.code) : null } : null;
    } catch {
        return null;
    }
}

/**
 * Forget a thread's board-gone record: it is visited again from the next pass. A rejoin calls this
 * (src/core/group-exit.js); a newer message or a live board event revives a thread on its own ({@link runBoardPass}).
 *
 * @param {string} threadId
 */
export function clearBoardGone(threadId) {
    clearSyncState(boardGoneKey(threadId));
}

/**
 * Whether a board-gone thread has come back: a message or event dated after the refusal (the thread's `lastUpdate`
 * moves with every stored message, a rejoin's event included), or a live board event flagged after it.
 *
 * @param {{lastUpdate?: number}} row - the thread's cached row
 * @param {{at: number}} gone
 * @param {string|null} staleAt - its `boardStale:` flag
 * @returns {boolean}
 */
function revived(row, gone, staleAt) {
    return Number(row?.lastUpdate) > gone.at || Number(staleAt) > gone.at;
}

/**
 * The threads one pass visits: exactly `thread` when one is named (whatever its age or state), else every cached
 * thread that can still have a board for this account, most recent first, or the first `limit` of them when the
 * caller asked for a bound.
 *
 * @param {{thread?: string, limit?: number}} opts
 * @returns {{threads: Array<{threadId: string, type: string, name?: string}>, skipped: number}}
 */
function threadsFor(opts) {
    if (opts.thread) {
        // Asked for by name: visited whatever is known about it, so a check can prove it back.
        const id = String(opts.thread);
        const type = getThreadType(id);
        if (!type) return { threads: [], skipped: 0 };
        const row = getRecentThreads(-1).find((t) => String(t.threadId) === id);
        return { threads: [{ threadId: id, type, name: row?.name }], skipped: 0 };
    }
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : -1;
    // A conversation the account no longer has (a group it left, was removed from or that was disbanded, a deleted
    // chat: the gone marker, src/core/db.js getOrphanThreads) has no board to read; nor has one Zalo already said so
    // about, until it comes back. Neither is asked.
    let orphans;
    try {
        orphans = getGoneThreadIds();
    } catch {
        orphans = new Set();
    }
    const threads = [];
    let skipped = 0;
    for (const t of getRecentThreads(-1)) {
        const id = String(t.threadId);
        if (orphans.has(id)) {
            skipped++;
            continue;
        }
        const gone = getBoardGone(id);
        if (gone) {
            if (!revived(t, gone, getSyncState(`boardStale:${id}`))) {
                skipped++;
                continue;
            }
            clearBoardGone(id);
        }
        threads.push({ threadId: id, type: t.type, name: t.name });
        if (limit > 0 && threads.length >= limit) break;
    }
    return { threads, skipped };
}

/** The Zalo code a failure's reason names (`code 500`), else its kind, for the summary line: never its text. */
function failCode(f) {
    const reason = String(f?.reason ?? "");
    const m = /code (-?\d+)/.exec(reason);
    if (m) return m[1];
    return /\(E[A-Z_]+/.test(reason) ? "network" : "other";
}

/**
 * The pass's one line for a daemon's log: counts and Zalo's codes, never a name, an id or any text.
 *
 * @param {{status: string, outcome?: string, stats?: object}} r - what runBoardPass returned
 * @returns {string}
 */
export function boardPassSummary(r) {
    if (r.status !== "ok" || !r.stats) return "[boards] pass skipped: nothing to visit";
    const s = r.stats;
    const codes = (m) =>
        Object.entries(m || {})
            .map(([k, v]) => `${k}x${v}`)
            .join(",") || "-";
    return (
        `[boards] pass ${r.outcome}: done=${s.done} gone=${s.gone} skipped=${s.skipped} failed=${s.failed} ` +
        `rateLimited=${s.rateLimited ? `yes(left=${s.left})` : "no"} goneCodes=${codes(s.goneCodes)} ` +
        `failCodes=${codes(s.failCodes)} items=${s.boardItems} reminders=${s.reminders}`
    );
}

/**
 * Visit every cached thread that can have a board (or one, or the first `limit`), the ones a live board event or a
 * failed fetch flagged first, and store what their boards hold. A thread's "board changed" flag is cleared only once its own fetch worked,
 * and set when it failed. When Zalo answers
 * 221 the pass stops, remembers the thread it stopped at, and the next full pass starts from there.
 *
 * @param {object} api - logged-in session
 * @param {{limit?: number, thread?: string, boards?: boolean, reminders?: boolean, concurrency?: number,
 *   delayMs?: number, onProgress?: (p: object) => void, onNote?: (message: string) => void}} opts - `delayMs`: the
 *   pause between calls, default syncBoards' own
 *   `opts.log`: where the pass's one summary line goes (a daemon's log), counts and codes only
 *   ({@link boardPassSummary})
 * @returns {Promise<{status: "ok"|"skipped", outcome?: "ok"|"partial", reason?: string, stats?: object,
 *   resumed?: boolean, note?: string}>} `stats` adds to syncBoards' own: `done` (threads read), `gone` (Zalo said
 *   there is no board here for this account; recorded, and left out of later passes until the conversation comes
 *   back), `skipped` (left out without asking: a conversation the account no longer has, or one recorded gone),
 *   `failed` (real failures only), `rateLimited`, `failCodes`. `outcome` is "partial" only for a real failure or a
 *   rate-limit stop.
 */
export async function runBoardPass(api, opts = {}) {
    const r = await boardPass(api, opts);
    if (opts.log) {
        try {
            opts.log(boardPassSummary(r));
        } catch {
            /* a logging problem never reaches the pass */
        }
    }
    return r;
}

/** The pass itself; {@link runBoardPass} adds the summary line. */
async function boardPass(api, opts) {
    const onProgress = opts.onProgress ?? (() => {});
    const onNote = opts.onNote ?? (() => {});
    const { threads, skipped } = threadsFor(opts);
    if (!threads.length && !skipped) {
        return {
            status: "skipped",
            reason: opts.thread ? `thread ${opts.thread} is not in the local cache` : "no threads in the local cache",
        };
    }
    if (skipped) onNote(`${skipped} conversation(s) the account no longer has, or with no board for it, left out`);
    const whole = !opts.thread && !(Number(opts.limit) > 0);
    // A pass a 221 stopped resumes where it stopped; the threads before it come last.
    let resumed = false;
    if (whole) {
        const from = getSyncState(BOARD_RESUME_KEY);
        const at = from ? threads.findIndex((t) => t.threadId === from) : -1;
        if (at > 0) {
            threads.push(...threads.splice(0, at));
            resumed = true;
            onNote(`resuming the board pass a rate limit stopped, at thread ${from}`);
        }
    }
    // A live board event flags its thread; those go first, so a pass right after one refreshes what moved.
    if (!opts.thread) {
        const stale = threads.filter((t) => getSyncState(`boardStale:${t.threadId}`));
        if (stale.length) {
            onNote(`${stale.length} thread(s) had a board change since the last pass — doing those first`);
            const rest = threads.filter((t) => !getSyncState(`boardStale:${t.threadId}`));
            threads.splice(0, threads.length, ...stale, ...rest);
        }
    }
    const stats = await syncBoards({
        api,
        threads,
        boards: opts.boards !== false,
        reminders: opts.reminders !== false,
        concurrency: opts.concurrency,
        delayMs: opts.delayMs,
        ...(opts.networkRetryDelaysMs && { networkRetryDelaysMs: opts.networkRetryDelaysMs }),
        onProgress: (p) => {
            // A thread whose fetch failed (a network error, a refusal) stays flagged, or is flagged now: the next
            // pass does it first, so a failed pass resumes on its own threads. One Zalo said has no board for this
            // account is recorded gone and unflagged: later passes leave it out until it comes back.
            if (p.phase === "thread" && p.gone) {
                clearSyncState(`boardStale:${p.threadId}`);
                setSyncState(boardGoneKey(p.threadId), JSON.stringify({ at: Date.now(), code: p.code }));
            } else if (p.phase === "thread" && p.ok) {
                clearSyncState(`boardStale:${p.threadId}`);
                clearBoardGone(p.threadId);
            } else if (p.phase === "thread") setSyncState(`boardStale:${p.threadId}`, String(Date.now()));
            onProgress(p);
        },
    });
    const failCodes = {};
    for (const f of stats.failures) failCodes[failCode(f)] = (failCodes[failCode(f)] ?? 0) + 1;
    Object.assign(stats, {
        done: stats.threads - stats.gone - stats.failed,
        skipped,
        rateLimited: stats.stoppedBy === "rate-limit",
        failCodes,
    });
    // Partial only for a real failure or a rate-limit stop: a gone or skipped conversation is not one.
    const outcome = stats.failed || stats.stoppedBy ? "partial" : "ok";
    const out = { status: "ok", outcome, stats, ...(resumed && { resumed }) };
    if (stats.stoppedBy === "rate-limit") {
        if (whole && stats.nextThreadId) setSyncState(BOARD_RESUME_KEY, stats.nextThreadId);
        out.note =
            `Zalo answered 221 (too many requests): the pass stopped with ${stats.left} thread(s) left.` +
            (whole ? " Run it again later; it resumes where it stopped." : " Run it again later.");
    } else if (whole) {
        clearSyncState(BOARD_RESUME_KEY);
    }
    return out;
}
