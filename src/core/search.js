/**
 * Searching the local message cache, the way Zalo does (plan items F3 to F9).
 *
 * Zalo searches messages in the device's own store: there is no server endpoint, and this does not call one either.
 * What it does follow from Zalo (see docs/agent-notes.md, "Search"): the keyword and the text are folded
 * alike (src/utils/vn-text.js), the keyword is cut to 100 characters, a hit is shown as a preview of 70 characters
 * before the match and 30 after, results come in pages, and the footer says how far back the local data reaches.
 *
 * A search never writes a message. It may fill in the folded text of rows an older version wrote
 * ({@link backfillTextNorm}); that is derived data.
 */
import {
    countSearchMatchesByType,
    getMessagesAround,
    getOldestCachedTimestamp,
    getSyncState,
    iterateSearchRows,
    searchMessageRows,
} from "./db.js";
import { coverageReport } from "./coverage.js";
import { foldWithMap, normalizeKeyword } from "../utils/vn-text.js";

/** Characters of a hit's preview before the match and after it (Zalo's `max_preview_len` 70 and `bonus_preview_len` 30). */
export const SNIPPET_BEFORE = 70;
export const SNIPPET_AFTER = 30;
/** The most messages shown around a hit. (A page has no size cap: no `limit` means every hit.) */
export const MAX_CONTEXT = 10;

/** Names for groups of message types, for `--type`. */
const TYPE_ALIASES = Object.freeze({
    media: ["photo", "video"],
    images: ["photo"],
    image: ["photo"],
    files: ["file"],
    links: ["link"],
    messages: ["text"],
});

/**
 * The message types a `types` option names.
 *
 * @param {string|string[]|null|undefined} input - `"text,file"`, `["photo"]`, or an alias (`media`, `files`, `links`)
 * @returns {string[]|undefined} undefined for no filter
 */
export function resolveTypes(input) {
    const names = (Array.isArray(input) ? input : String(input ?? "").split(","))
        .map((s) => String(s).trim().toLowerCase())
        .filter(Boolean);
    if (!names.length || names.includes("all")) return undefined;
    return [...new Set(names.flatMap((n) => TYPE_ALIASES[n] ?? [n]))];
}

/**
 * A page cursor, as text: the last hit of the page before.
 *
 * @param {{timestamp: number, msgId: string}} last
 * @returns {string}
 */
export function encodeCursor(last) {
    return Buffer.from(JSON.stringify({ t: Number(last.timestamp), m: String(last.msgId) })).toString("base64url");
}

/**
 * @param {string|null|undefined} cursor
 * @returns {{timestamp: number, msgId: string}|null} null for none
 * @throws {Error} for a cursor that is not one of ours
 */
export function decodeCursor(cursor) {
    if (cursor === undefined || cursor === null || cursor === "") return null;
    try {
        const o = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
        if (Number.isFinite(o?.t) && typeof o?.m === "string") return { timestamp: o.t, msgId: o.m };
    } catch {
        /* falls through */
    }
    throw new Error("Invalid cursor: pass the nextCursor of a previous page, unchanged.");
}

/**
 * A preview of a text around the keyword: up to `before` characters ahead of the match, the match, up to `after`
 * after, with an ellipsis where the text goes on. Line breaks become spaces one for one, so positions stay true.
 *
 * @param {string} text
 * @param {string} norm - the folded keyword
 * @param {{before?: number, after?: number}} [opts]
 * @returns {{text: string, matchStart: number, matchEnd: number}|{text: string, matchStart: null, matchEnd: null}}
 *   `matchStart` and `matchEnd` locate the keyword in `text` (the preview) for highlighting
 */
export function makeSnippet(text, norm, { before = SNIPPET_BEFORE, after = SNIPPET_AFTER } = {}) {
    const source = String(text ?? "");
    const { norm: folded, map } = foldWithMap(source);
    const at = norm ? folded.indexOf(norm) : -1;
    if (at < 0) {
        const cut = source.length > before + after;
        return {
            text: source.slice(0, before + after).replace(/\s/g, " ") + (cut ? "…" : ""),
            matchStart: null,
            matchEnd: null,
        };
    }
    const start = map[at];
    const end = map[at + norm.length - 1] + 1;
    const from = Math.max(0, start - before);
    const to = Math.min(source.length, end + after);
    const lead = from > 0 ? "…" : "";
    return {
        text: lead + source.slice(from, to).replace(/\s/g, " ") + (to < source.length ? "…" : ""),
        matchStart: lead.length + (start - from),
        matchEnd: lead.length + (end - from),
    };
}

/** Does the text hold the keyword with its accents, ignoring case only (the `exact` mode)? */
function matchesExact(text, keyword) {
    return String(text ?? "")
        .normalize("NFC")
        .toLowerCase()
        .includes(keyword.normalize("NFC").toLowerCase());
}

/**
 * What the search could not see, in the terms of the sync that fills the cache: how far back the cache reaches, when a
 * phone-backed restore last finished, and the coverage gaps still pending with the command that closes them.
 *
 * @param {object} [opts]
 * @param {string} [opts.threadId] - the conversation searched, or none for the whole account
 * @returns {{oldestCachedAt: string|null, lastSyncAt: string|null, pendingGaps: number, command: string|null, note: string}}
 */
export function searchCoverage({ threadId } = {}) {
    const oldest = getOldestCachedTimestamp(threadId);
    const lastSync = Number(getSyncState("lastSyncOkAt"));
    const gaps = coverageReport();
    const oldestCachedAt = oldest ? new Date(oldest).toISOString() : null;
    const lastSyncAt = Number.isFinite(lastSync) && lastSync > 0 ? new Date(lastSync).toISOString() : null;
    const parts = [
        oldestCachedAt
            ? `Searched the local cache only, which holds messages since ${oldestCachedAt.slice(0, 10)}${threadId ? " in this conversation" : ""}.`
            : "Searched the local cache only, which holds no messages yet.",
    ];
    if (!lastSyncAt) parts.push("No phone restore has finished: older history is on your phone (`zalo-agent sync`).");
    if (gaps.pendingCount > 0)
        parts.push(`${gaps.pendingCount} coverage gap(s) pending: \`${gaps.command}\` restores them.`);
    return { oldestCachedAt, lastSyncAt, pendingGaps: gaps.pendingCount, command: gaps.command, note: parts.join(" ") };
}

/**
 * One page of a search of the local cache.
 *
 * @param {object} opts
 * @param {string} [opts.query] - the keyword (cut to 100 characters, folded); left out with `types`, the page lists the
 *   messages of those types (a conversation's photos, files or links), whatever they say
 * @param {"fold"|"exact"} [opts.accents="fold"] - `fold`: "duoc" finds "được"; `exact`: accents must match (case may not)
 * @param {string} [opts.threadId]
 * @param {string} [opts.senderId]
 * @param {number} [opts.since] - epoch ms
 * @param {number} [opts.until] - epoch ms
 * @param {string|string[]} [opts.types] - see {@link resolveTypes}
 * @param {number} [opts.limit] - hits per page; omitted (or not a positive number) = every hit, in one page
 * @param {string} [opts.cursor] - `nextCursor` of the page before
 * @param {number} [opts.context=0] - messages shown before and after each hit, at most {@link MAX_CONTEXT}
 * @param {boolean} [opts.counts] - the tabs' numbers (default: on the first page only, and never without a keyword)
 * @param {string[]} [opts.excludeThreadIds] - conversations left out of the hits and the counts (hidden chats,
 *   src/core/hidden-chats.js); a page is still filled to `limit`
 * @returns {{
 *   query: string, accents: string, truncatedKeyword: boolean, count: number,
 *   hits: Array<{row: object, snippet: object, context?: {before: object[], after: object[]}}>,
 *   hasMore: boolean, nextCursor: string|null, counts: Record<string, number>|null, coverage: object
 * }}
 * @throws {Error} for no keyword and no types, or a cursor that is not ours
 */
export function searchPage(opts = {}) {
    const kw = normalizeKeyword(opts.query);
    const types = resolveTypes(opts.types);
    if (!kw.norm && !types) throw new Error("A search query is required (or `types`, to list messages of a type).");
    const accents = kw.norm && opts.accents === "exact" ? "exact" : "fold";
    // No limit asked = every hit: nothing is capped unless the caller asked for a cap.
    const limit = Math.trunc(Number(opts.limit)) > 0 ? Math.trunc(Number(opts.limit)) : Infinity;
    const context = Math.min(MAX_CONTEXT, Math.max(0, Math.trunc(Number(opts.context)) || 0));
    const filters = {
        norm: kw.norm,
        threadId: opts.threadId,
        senderId: opts.senderId,
        since: opts.since,
        until: opts.until,
        types,
    };
    const after = decodeCursor(opts.cursor);
    const firstPage = after === null;

    // Fold mode: the SQL is the whole answer. Exact mode: the SQL finds the candidates, newest first, and the accents
    // are checked here, one row at a time until the page is full (and one more, to know whether there is a next).
    const hits = [];
    const excluded = new Set((opts.excludeThreadIds ?? []).map(String));
    if (excluded.size && opts.threadId !== undefined && excluded.has(String(opts.threadId))) {
        return emptyPage(kw, accents);
    }
    if (accents === "exact" || excluded.size || limit === Infinity) {
        // Exact accents can turn most candidates down, so only a folded page is known to fill up soon.
        const paged = accents === "fold" && limit !== Infinity;
        for (const row of iterateSearchRows({ ...filters, after, paged })) {
            if (excluded.has(String(row.threadId))) continue;
            if (accents === "exact" && !matchesExact(row.text, kw.keyword)) continue;
            hits.push(row);
            if (hits.length > limit) break;
        }
    } else {
        hits.push(...searchMessageRows({ ...filters, after, limit: limit + 1 }));
    }
    const hasMore = hits.length > limit;
    const page = hits.slice(0, limit);

    let counts = null;
    if (opts.counts ?? (firstPage && Boolean(kw.norm))) {
        counts = accents === "exact" ? exactCounts(filters, kw.keyword) : countSearchMatchesByType(filters);
        // Take a left-out conversation's own matches back off the numbers, so they show nothing of it.
        for (const id of excluded) {
            const less =
                accents === "exact"
                    ? exactCounts({ ...filters, threadId: id }, kw.keyword)
                    : countSearchMatchesByType({ ...filters, threadId: id });
            for (const [type, n] of Object.entries(less)) {
                if (counts[type] === undefined) continue;
                counts[type] -= n;
                if (counts[type] <= 0) delete counts[type];
            }
        }
    }

    return {
        query: kw.keyword,
        accents,
        truncatedKeyword: kw.truncated,
        count: page.length,
        hits: page.map((row) => ({
            row,
            snippet: makeSnippet(row.text, kw.norm),
            ...(context > 0 && {
                context: getMessagesAround(
                    row.threadId,
                    { timestamp: row.timestamp, msgId: row.msgId },
                    context,
                    context,
                ),
            }),
        })),
        hasMore,
        nextCursor: hasMore && page.length ? encodeCursor(page.at(-1)) : null,
        counts,
        coverage: searchCoverage({ threadId: opts.threadId }),
    };
}

/** A page with no hits (a search confined to a left-out conversation). */
function emptyPage(kw, accents) {
    return {
        query: kw.keyword,
        accents,
        truncatedKeyword: kw.truncated,
        count: 0,
        hits: [],
        hasMore: false,
        nextCursor: null,
        counts: {},
        coverage: searchCoverage({}),
    };
}

/** The tabs' numbers for the exact mode: every candidate, checked for its accents. */
function exactCounts(filters, keyword) {
    const counts = {};
    for (const r of iterateSearchRows({ ...filters, types: undefined })) {
        if (matchesExact(r.text, keyword)) counts[r.type ?? ""] = (counts[r.type ?? ""] ?? 0) + 1;
    }
    return counts;
}
