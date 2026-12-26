/**
 * Conversation-level state: which conversations are pinned, which are marked
 * unread. None of it travels in the transfer-sync payload, and until this
 * module nothing wrote the `conv_state` table at all -- `conv pinned` fetched
 * the list and only printed it.
 *
 * Two traps, both measured against a live account and both invisible offline:
 *
 * 1. Pinned ids are PREFIXED. getPinConversations() answers
 *    `{conversations: ["g4546...", ...]}` -- `g` for a group, `u` for a user.
 *    Taken as-is, 0 of 2 pinned conversations resolved against the cache;
 *    with the prefix stripped, 2 of 2 did.
 *
 * 2. Unread-mark ids arrive as JSON NUMBERS. A thread id is 19 digits, far
 *    past Number.MAX_SAFE_INTEGER, so `4123456789012345678` comes back as
 *    `4123456789012346000` before the call even returns it. Written with
 *    String(id), the mark lands on a thread that does not exist. The exact id
 *    cannot be recovered from the number, but it can be MATCHED: a cached
 *    thread whose id rounds to the same double is the one -- provided exactly
 *    one does. Two ids differing only in their last digits would collide, so
 *    an ambiguous match is reported and never guessed.
 */
import { getConvState, getRecentThreads, upsertConvState } from "../db.js";

/**
 * A pinned-conversation id without its type prefix.
 *
 * @param {string|number} raw - e.g. "g4123456789012345678" or "u123..."
 * @returns {{threadId: string, type: "group"|"dm"|null}}
 */
export function parsePinnedId(raw) {
    const s = String(raw ?? "");
    if (/^g\d+$/.test(s)) return { threadId: s.slice(1), type: "group" };
    if (/^u\d+$/.test(s)) return { threadId: s.slice(1), type: "dm" };
    return { threadId: s, type: null };
}

/**
 * The pinned-list entry that is not a conversation: `m1` is skipped when the list is read (spec-actions
 * 7.3), so it is neither a pin nor an unresolved id here.
 */
export const PINNED_NOT_A_CONVERSATION = "m1";

/**
 * The entries of a pinned-conversation list that are conversations: the list without {@link
 * PINNED_NOT_A_CONVERSATION}. `conv pinned` and the pin sync both read the list through this.
 *
 * @param {unknown} list - `getPinConversations().conversations`
 * @returns {Array<string|number>} the entries kept, in order ([] for anything not an array)
 */
export function pinnedConversations(list) {
    return (Array.isArray(list) ? list : []).filter((raw) => String(raw ?? "") !== PINNED_NOT_A_CONVERSATION);
}

/**
 * Resolve a precision-lost numeric id to the one cached thread it came from.
 *
 * @param {number|string} lossy - the id as the call returned it
 * @param {Array<{threadId: string, type: string}>} threads - cached threads to match against
 * @param {"group"|"dm"} [type] - restrict the match to one kind
 * @returns {{threadId: string|null, why?: "unknown"|"ambiguous"}}
 */
export function resolveLossyThreadId(lossy, threads, type) {
    // A string id was never rounded; take it literally if the cache has it.
    if (typeof lossy === "string" && /^\d+$/.test(lossy)) {
        const exact = threads.find((t) => String(t.threadId) === lossy && (!type || t.type === type));
        if (exact) return { threadId: String(exact.threadId) };
    }
    const target = Number(lossy);
    if (!Number.isFinite(target)) return { threadId: null, why: "unknown" };
    const hits = threads.filter((t) => (!type || t.type === type) && Number(t.threadId) === target);
    if (hits.length === 1) return { threadId: String(hits[0].threadId) };
    return { threadId: null, why: hits.length ? "ambiguous" : "unknown" };
}

/**
 * Both lists of a pinned-conversation answer in one, as Zalo reads them: the main tab's (`conversations`), then the
 * pinned ones of the Other tab (`otherTabConvs`). The first is the top one of its tab.
 *
 * @param {object|null|undefined} res - what `getPinConversations()` answered
 * @returns {Array<{raw: string, threadId: string, type: "group"|"dm"|null, tab: "main"|"other"}>}
 */
export function pinnedEntries(res) {
    const seen = new Set();
    const out = [];
    for (const [list, tab] of [
        [res?.conversations, "main"],
        [res?.otherTabConvs, "other"],
    ]) {
        for (const raw of pinnedConversations(list)) {
            const { threadId, type } = parsePinnedId(raw);
            if (seen.has(threadId)) continue;
            seen.add(threadId);
            out.push({ raw: String(raw), threadId, type, tab });
        }
    }
    return out;
}

/** Write the pins in the list's order (the first is the top one, so it gets the latest time), when it differs. */
function storePins(ids, now) {
    const pinned = getConvState().filter((r) => r.pinned);
    const wanted = new Set(ids);
    const changes = [];
    for (const row of pinned) {
        if (wanted.has(String(row.threadId))) continue;
        upsertConvState({ threadId: row.threadId, pinned: false, pinnedAt: now });
        changes.push({ threadId: String(row.threadId), pinned: false, pinnedAt: null });
    }
    // The stored order, as the conversation list sorts it. The same order keeps its times; another one is written whole:
    // a new pin, a new order, or the upside-down order an earlier version stored.
    const times = pinned.filter((r) => wanted.has(String(r.threadId))).map((r) => Number(r.pinnedAt) || 0);
    const stored = pinned
        .filter((r) => wanted.has(String(r.threadId)))
        .sort((a, b) => (Number(b.pinnedAt) || 0) - (Number(a.pinnedAt) || 0))
        .map((r) => String(r.threadId));
    const same = new Set(times).size === ids.length && stored.join() === ids.join();
    if (!same) {
        ids.forEach((threadId, i) => {
            upsertConvState({ threadId, pinned: true, pinnedAt: now - i });
            changes.push({ threadId, pinned: true, pinnedAt: now - i });
        });
    }
    return changes;
}

/**
 * Pull pinned + unread state and write it to `conv_state`, reconciling rows
 * whose state was cleared on another device.
 *
 * @param {object} args
 * @param {object} args.api - logged-in session (REST only; no socket)
 * @param {number} [args.now] - clock, for tests
 * @param {Array<{threadId: string, type: string}>} [args.threads] - cached threads; defaults to the cache
 * @param {(facet: "pinned"|"unread", fetch: () => Promise<any>) => Promise<any>} [args.read] - runs each request (the
 *   daemon reads again when a change arrived meanwhile, src/core/conversation-state.js)
 * @returns {Promise<{pinned: number, unpinned: number, unread: number, unmarked: number,
 *   unresolved: number, ambiguous: number, failures: Array<{what: string, reason: string}>,
 *   changes: Array<{threadId: string, pinned: boolean, pinnedAt: number|null}
 *     | {threadId: string, unreadMarked: boolean}>}>} `changes`: what was not stored that way before
 */
export async function syncConvState({ api, now = Date.now(), threads, read = (_facet, fetch) => fetch() } = {}) {
    if (!api) throw new Error("syncConvState needs a logged-in api");
    const known = (threads || getRecentThreads(100000)).map((t) => ({
        threadId: String(t.threadId),
        type: t.type,
    }));
    const byId = new Map(known.map((t) => [t.threadId, t]));
    const stats = {
        pinned: 0,
        unpinned: 0,
        unread: 0,
        unmarked: 0,
        unresolved: 0,
        ambiguous: 0,
        failures: [],
        changes: [],
    };

    // A list that failed to load says nothing about what is pinned or unread, so its reconciliation is skipped entirely --
    // otherwise one failed request would unpin every conversation. Each list is written as soon as it was read.

    // --- pinned
    try {
        const res = await read("pinned", () => api.getPinConversations());
        const ids = [];
        for (const { threadId } of pinnedEntries(res)) {
            // Only conversations the cache knows: a pin for a thread we have
            // never seen has nothing to attach to, and inventing a row would
            // make it look synced.
            if (byId.has(threadId)) ids.push(threadId);
            else stats.unresolved++;
        }
        const changes = storePins(ids, now);
        stats.pinned = ids.length;
        stats.unpinned = changes.filter((c) => !c.pinned).length;
        stats.changes.push(...changes);
    } catch (e) {
        stats.failures.push({ what: "pinned", reason: e?.message || String(e) });
    }

    // --- unread marks
    try {
        const res = await read("unread", () => api.getUnreadMark());
        const d = res?.data || res || {};
        const unreadIds = new Map();
        for (const [list, type] of [
            [d.convsGroup, "group"],
            [d.convsUser, "dm"],
        ]) {
            for (const e of Array.isArray(list) ? list : []) {
                const r = resolveLossyThreadId(e?.id, known, type);
                if (!r.threadId) {
                    if (r.why === "ambiguous") stats.ambiguous++;
                    else stats.unresolved++;
                    continue;
                }
                unreadIds.set(r.threadId, Number(e?.ts) || now);
            }
        }
        const marked = new Set(
            getConvState()
                .filter((r) => r.unreadMarked)
                .map((r) => String(r.threadId)),
        );
        for (const [threadId, ts] of unreadIds) {
            upsertConvState({ threadId, unreadMarked: true, unreadMarkedAt: ts });
            stats.unread++;
            if (!marked.has(threadId)) stats.changes.push({ threadId, unreadMarked: true });
        }
        for (const threadId of marked) {
            if (unreadIds.has(threadId)) continue;
            upsertConvState({ threadId, unreadMarked: false, unreadMarkedAt: now });
            stats.unmarked++;
            stats.changes.push({ threadId, unreadMarked: false });
        }
    } catch (e) {
        stats.failures.push({ what: "unread", reason: e?.message || String(e) });
    }
    return stats;
}
