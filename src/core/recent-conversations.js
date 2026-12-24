/**
 * The conversations this account was most recently active in, from the local
 * cache — what `conv recent` lists, and what the MCP tool
 * `zalo_list_conversations` returns. Both call this, so they order and limit
 * the same way. Read-only.
 */

import { getConvState, getRecentThreads } from "./db.js";
import { dmTitle } from "./contact-names.js";
import { goneFields, goneGroupMap } from "./group-exit.js";

/**
 * The most recently active cached conversations in the order of Zalo's own list: the pinned ones first, the last pinned
 * on top, then the others by their last message.
 *
 * The limit is per kind, as `conv recent -n` documents it ("max results per
 * type"). The kinds are filtered in SQL rather than after the fact: the
 * groups among the n newest threads of any kind are usually fewer than n,
 * often none, which is not what asking for n groups means. With both kinds,
 * that is up to `limit` DMs and up to `limit` groups, merged in the same order.
 *
 * No limit means every cached conversation: nothing is capped unless the
 * caller asked for a cap.
 *
 * Throws "Database not initialized" when no db is open, as db.js does.
 *
 * @param {number|null} [limit] - max conversations of each kind; omitted, null or <= 0 = all
 * @param {"dm"|"group"|"all"} [kind="all"]
 * @param {{excludeThreadIds?: Iterable<string>}} [opts] - conversations left out (hidden chats); `limit` still holds
 * @returns {object[]} `threads` rows (`threadId`, `type`, `name`, `lastUpdate`, …), with `pinned` where it is known
 */
export function recentConversations(limit, kind = "all", { excludeThreadIds } = {}) {
    // A gone group (src/core/group-exit.js): flagged while its history is kept, left out once it was purged.
    const gone = goneGroupMap();
    const excluded = new Set([...(excludeThreadIds ?? [])].map(String));
    for (const [id, g] of gone) if (!g.messages) excluded.add(id);
    const capped = Number(limit) > 0;
    // A deleted conversation is left out until a message comes after the delete, as Zalo shows it (owner,
    // 2026-11-30): its delete marker is at or after its last activity.
    // A 1-1 a complete conversation list from Zalo no longer had (a full sync's gone marker, db.js
    // recordConversationList) is left out the same way: deleted on another device while this server did not see it.
    // A group this account left keeps its row (flagged gone) when the history is kept: its marker is the leave.
    const leftGroup = (t) => t.type === "group" && Number(t.leftAt) > 0 && Number(t.leftAt) >= Number(t.deleteMarkerAt);
    const deleted = (t) =>
        (Number(t.deleteMarkerAt) > 0 && !leftGroup(t) && (Number(t.lastUpdate) || 0) <= Number(t.deleteMarkerAt)) ||
        (t.type === "dm" && Number(t.leftAt) > 0 && (Number(t.lastUpdate) || 0) <= Number(t.leftAt));
    const keep = (t) => !excluded.has(String(t.threadId)) && !deleted(t);
    const pins = new Map(getConvState().map((s) => [String(s.threadId), s]));
    const withPin = (t) => {
        const pinned = pins.get(String(t.threadId))?.pinned;
        return pinned === null || pinned === undefined ? t : { ...t, pinned: Boolean(pinned) };
    };
    const pinTime = (t) => (t.pinned ? Number(pins.get(String(t.threadId)).pinnedAt) || 1 : 0);
    const inOrder = (rows) =>
        rows.sort((a, b) => pinTime(b) - pinTime(a) || (Number(b.lastUpdate) || 0) - (Number(a.lastUpdate) || 0));
    // Read them all and cut after the filter: how many deleted ones sit in the first `limit` is unknown, and a pinned
    // conversation belongs in it however old its last message is.
    const of = (k) => {
        const rows = inOrder(getRecentThreads(null, k).filter(keep).map(withPin));
        return capped ? rows.slice(0, limit) : rows;
    };
    // A 1-1 is titled by the owner's alias, as it is now (the stored title can be from before an alias change).
    const titled = (rows) =>
        rows.map((t) => ({
            ...(t.type === "dm" ? { ...t, name: dmTitle(t.threadId, t.name) } : t),
            ...goneFields(gone.get(String(t.threadId)) ?? null),
        }));
    if (kind === "dm" || kind === "group") return titled(of(kind));
    return titled(inOrder([...of("dm"), ...of("group")]));
}
