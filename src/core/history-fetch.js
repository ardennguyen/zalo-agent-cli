/**
 * `msg history`'s fetch and its cache write -- one code path, run by
 * whichever process holds the account.
 *
 * AGENTS.md §13: one WebSocket per account, and one db writer per account.
 * The socket scan below needs the first, and `msg history`'s fetch is one of
 * the three paths that write message rows (the listener, sync, and this), so
 * it runs only where both belong:
 *
 *   - no daemon running: in `msg history` itself, which opens the socket for
 *     the scan and closes it afterwards (`connect`);
 *   - a `listen`/`mcp` daemon running: in that daemon, as its `history` stage
 *     (./daemon-sync.js), on the socket it already holds and through the db
 *     connection it already writes with. The CLI asks for it over the loopback
 *     channel (./daemon-channel.js) and only displays what comes back.
 *
 * Both run this function, so the two cannot drift apart. They had: the
 * daemon's stage was a second copy of the socket scan that wrote nothing and
 * handed its frames to the CLI to write, and a group's cloud-message store
 * fetch never reached the daemon at all -- the CLI fetched and wrote it beside
 * the running daemon. Two writers for one account.
 *
 * The fetch, in this order:
 *
 *   1. a group: Zalo's cloud-message store (getrecentv2 then getoldv2,
 *      ../zalo/custom/group-history.js), what Zalo serves when a group is
 *      opened and scrolled: 50 a page, until the store has nothing older;
 *   2. a group whose store failed or came back empty (an empty page does not
 *      prove an empty group: Zalo gates the store on server config), and a DM
 *      only when the caller asks (`scanLimit`, `msg history --scan`): the
 *      socket's old-message stream, paged account-wide and filtered to this
 *      thread, up to the scan's own bound.
 *      Zalo keeps no 1-1 history on the server to fetch.
 *
 * Every frame found then goes through storeHistoryMessage (./live-store.js):
 * insert-if-absent, so a message
 * zalo.db already holds is left exactly as it is.
 */
import { untilFree } from "./busy-writes.js";
import { getMessageById, getMessageForAction, getMessagesAround, getOldestCachedMsgId, readTogether } from "./db.js";
import { closeHole, holeAbove, holeBelow, holesOf, noteFill, noteRefusal, noteStretch } from "./history-holes.js";
import { storeHistoryMessage } from "./live-store.js";
import { classifyServerError, errorCodeOf, errorReason } from "../zalo/errors.js";
import { RATE_LIMITED_CODE } from "../zalo/paging.js";

/** How long an answer waits for a database another process holds. */
const FREE_WAIT_MS = 30_000;

/** THREAD_TYPE.Group */
const THREAD_GROUP = 1;

/**
 * Page the account-wide old-message stream, keeping this thread's frames.
 *
 * @param {object} api - a session whose listener is running, or which `connect` starts
 * @param {string} threadId
 * @param {number} threadType
 * @param {{limit: number, scanLimit: number, timeoutMs: number, fromMsgId: string|null,
 *   connect?: () => Promise<() => void>}} opts
 * @returns {Promise<{frames: Array<object>, rawScanned: number}>}
 */
async function scanOldMessages(api, threadId, threadType, { limit, scanLimit, timeoutMs, fromMsgId, connect }) {
    const disconnect = connect ? await connect() : null;
    const frames = [];
    let rawScanned = 0;
    try {
        const listener = api?.listener;
        if (!listener) throw new Error("there is no listener to scan the old-message stream on");
        let lastMsgId = fromMsgId || null;
        let done = false;
        while (!done && rawScanned < scanLimit) {
            const page = await new Promise((resolve, reject) => {
                const settle = (fn, value) => {
                    clearTimeout(timer);
                    listener.removeListener("old_messages", onPage);
                    fn(value);
                };
                const onPage = (messages) => settle(resolve, messages);
                const timer = setTimeout(() => settle(resolve, []), timeoutMs);
                listener.on("old_messages", onPage);
                try {
                    listener.requestOldMessages(threadType, lastMsgId);
                } catch (e) {
                    settle(reject, e);
                }
            });
            if (!page || page.length === 0) break;
            rawScanned += page.length;

            for (const msg of page) {
                if (String(msg.threadId || "") !== threadId) continue;
                frames.push({ threadId: msg.threadId, type: threadType, data: msg.data });
                if (frames.length >= limit) {
                    done = true;
                    break;
                }
            }

            // The cursor is the global actionId of the last raw message.
            const last = page[page.length - 1];
            const nextId = last?.data?.actionId || last?.data?.msgId;
            if (!nextId || nextId === lastMsgId) done = true;
            lastMsgId = nextId;
        }
    } finally {
        disconnect?.();
    }
    return { frames, rawScanned };
}

/** Raw stream messages a group's fallback scan reads when the caller gave no bound. */
export const DEFAULT_SCAN_LIMIT = 2000;

/**
 * The number of messages a caller asked for: a positive number, or Infinity for "everything" (also what an unset
 * limit, or one that crossed the daemon channel as JSON `null`, means).
 *
 * @param {unknown} v
 * @returns {number}
 */
function wanted(v) {
    const n = Number(v);
    return v === undefined || v === null || !Number.isFinite(n) || n <= 0 ? Infinity : n;
}

/** Messages shown around one when the caller names no number: a page of Zalo's. */
export const AROUND_LIMIT = 50;

/**
 * The cached messages around one of a conversation's, itself included, oldest first. They end at a hole
 * (./history-holes.js), one Zalo withholds too, with `hasOlder` or `hasNewer`: what is stored behind it is no neighbor.
 *
 * @param {string} threadId
 * @param {string} msgId
 * @param {number} [limit] - how many in all, about half of them older
 * @returns {{rows: object[], hasOlder: boolean, hasNewer: boolean}|null} null when that message is not cached here
 */
export function cachedAround(threadId, msgId, limit = AROUND_LIMIT) {
    const row = getMessageForAction(String(msgId));
    if (!row || String(row.threadId) !== String(threadId)) return null;
    return readTogether(() => aroundOf(threadId, row, limit));
}

function aroundOf(threadId, row, limit) {
    const older = Math.floor((limit - 1) / 2);
    const newer = limit - 1 - older;
    // One more on each side says whether the conversation goes on there.
    const around = getMessagesAround(threadId, row, older + 1, newer + 1);
    const at = Number(row.timestamp);
    const below = holeBelow(threadId, at, { refused: true })?.to.ts ?? -Infinity;
    const above = holeAbove(threadId, at + 1, { refused: true })?.from.ts ?? Infinity;
    const before = older ? around.before.slice(-older).filter((r) => Number(r.timestamp) >= below) : [];
    const after = around.after.slice(0, newer).filter((r) => Number(r.timestamp) <= above);
    return {
        rows: [...before, row, ...after],
        hasOlder: around.before.length > before.length,
        hasNewer: around.after.length > after.length,
    };
}

/** Whether a conversation is this session's My Documents. */
function isMyDocuments(api, threadId) {
    try {
        return String(api.getContext().loginInfo?.send2me_id ?? "") === threadId;
    } catch {
        return false;
    }
}

/** Zalo answered, and would not give it: not a request that got no answer, nor one of too many. */
function refusedByZalo(e) {
    const code = errorCodeOf(e);
    const status = Number(e?.status) || 0;
    return (code !== null || status > 0) && code !== RATE_LIMITED_CODE && status !== 429;
}

/**
 * Zalo will not give these messages, now or in a moment: a group that was left, a request it does not take. Not a
 * limit, nor a session, a server or a connection in trouble, after which the same request may well be answered.
 */
function refusedForGood(e) {
    if (e?.noStore) return true;
    if (!refusedByZalo(e) || errorReason(errorCodeOf(e)) === "rate_limited") return false;
    if (classifyServerError(errorCodeOf(e)).kind !== "unknown") return false;
    const status = Number(e?.status) || 0;
    return status < 500 && status !== 401 && status !== 408;
}

/**
 * The page of the store with a message and its neighbors on both sides. Where Zalo refuses that request, the page that
 * ends with the message: the same one a scroll up asks for, from just after it.
 */
async function pageAround(api, thread, msgId, { count, myDocuments }) {
    const { getOlderGroupMessages, getStoredMessagesAround } = await import("../zalo/custom/group-history.js");
    try {
        return await getStoredMessagesAround(api, thread, msgId, { count, myDocuments });
    } catch (e) {
        if (!refusedByZalo(e)) throw e;
        return getOlderGroupMessages(api, thread, String(BigInt(msgId) + 1n));
    }
}

/**
 * Ask Zalo for the messages around one and cache what zalo.db does not hold: how Zalo jumps to an old message. Only a
 * group's and My Documents' messages are kept there; for another conversation nothing is asked.
 */
async function fetchAround(api, thread, type, msgId, { limit, cache, onProgress }) {
    const none = { rawScanned: 0, more: 0, pages: 0, stalled: false, scanned: false };
    const own = isMyDocuments(api, thread);
    if (type !== THREAD_GROUP && !own) {
        return { frames: [], source: "none", cached: cache, added: 0, untouched: 0, filtered: false, ...none };
    }
    const { CM_PAGE_SIZE } = await import("../zalo/custom/group-history.js");
    const count = Math.min(Number.isFinite(limit) ? limit : AROUND_LIMIT, CM_PAGE_SIZE);
    const got = await pageAround(api, thread, msgId, { count, myDocuments: own });
    const frames = got.groupMsgs.map((m) => ({ threadId: thread, type, data: m.data }));
    onProgress({ phase: "store", detail: `Fetched ${frames.length} message(s) around ${msgId}.` });
    let added = 0;
    if (cache) {
        const ids = frames.map((f) => String(f.data.msgId));
        const held = new Set(ids.filter((id) => getMessageById(id)));
        // Still held: nothing of the page is kept, so nothing is noted of it either.
        if (await untilFree({ maxMs: FREE_WAIT_MS })) {
            for (const f of frames) if (storeHistoryMessage(f).stored) added++;
            noteStretch(thread, ids, held, { filtered: got.filtered });
        }
    }
    return {
        frames,
        source: "store",
        cached: cache,
        added,
        untouched: frames.length - added,
        filtered: got.filtered,
        ...none,
        more: got.more,
        pages: 1,
    };
}

/** How long an answer "nothing older" is believed before Zalo is asked again. */
export const OLDER_END_MS = 15 * 60 * 1000;

/** Conversations whose last answer is remembered. */
const OLDER_KEPT = 1000;

/** `<account>:<conversation>` -> where the last request for older messages ended (see {@link fetchOlder}). */
const olderState = new Map();

const olderKey = (api, thread) => {
    let ownId = "";
    try {
        ownId = String(api.getContext().uid ?? "");
    } catch {
        /* no session context: one account's process */
    }
    return `${ownId}:${thread}`;
};

/**
 * Whether Zalo keeps a conversation's messages where a client can ask for older ones: a group, My Documents.
 *
 * @param {object} api
 * @param {string} threadId
 * @param {number} type
 * @returns {boolean}
 */
export function hasStore(api, threadId, type) {
    const thread = String(threadId);
    return /^\d+$/.test(thread) && (Number(type) === THREAD_GROUP || isMyDocuments(api, thread));
}

/** The remembered end of a conversation's history, while it still holds: `none`, `withheld`, `kept-out`, or null. */
function knownEnd(api, thread, anchor, now) {
    const s = olderState.get(olderKey(api, thread));
    return s && s.end && s.anchor === anchor && now - s.at < OLDER_END_MS ? s.end : null;
}

/**
 * Whether asking Zalo for messages older than the oldest cached one of a conversation could bring any: it has a store
 * there, and Zalo has not just said that nothing older follows.
 *
 * @param {object} api
 * @param {string} threadId
 * @param {number} threadType
 * @param {{now?: number, before?: number|null}} [opts] - `before`: the reader holds everything from there on
 * @returns {boolean}
 */
export function mayHaveOlder(api, threadId, threadType, { now = Date.now(), before = null } = {}) {
    const thread = String(threadId);
    if (!hasStore(api, thread, threadType)) return false;
    if (holeBelow(thread, before)) return true;
    return knownEnd(api, thread, getOldestCachedMsgId(thread), now) === null;
}

/**
 * Why asking for messages older than the oldest cached one of a conversation would bring none, as Zalo just said; null
 * when it has not said so, or that was too long ago.
 *
 * @param {object} api
 * @param {string} threadId
 * @param {{now?: number}} [opts]
 * @returns {"none"|"withheld"|"kept-out"|null}
 */
export function olderEnd(api, threadId, { now = Date.now() } = {}) {
    const thread = String(threadId);
    return knownEnd(api, thread, getOldestCachedMsgId(thread), now);
}

/**
 * Ask Zalo for the messages of a conversation older than the oldest cached one, and cache them: one page, as Zalo asks
 * for one when a person scrolls up past what the device holds. A 1-1 conversation is never asked for (Zalo keeps no
 * history of it that a client can read). An answer that nothing older follows is remembered for {@link OLDER_END_MS},
 * so a caller that repeats itself does not repeat the request.
 *
 * With a hole below `before` (./history-holes.js) the page is the one that goes on into it, from its newer side. Stored
 * messages follow behind a hole, so `end` is null then.
 *
 * @param {object} api - a logged-in session; no socket is needed
 * @param {string} threadId
 * @param {number} threadType
 * @param {{now?: number, before?: number|null}} [opts] - `before`: the reader holds everything from there on (null: from
 *   the newest message)
 * @returns {Promise<{asked: boolean, added: number, hasMore: boolean, end: null|"none"|"withheld"|"kept-out",
 *   filled?: boolean, refused?: string}>} `filled`: a hole became smaller or was closed; `refused`: Zalo would not fill it,
 *   in its words, and for a while the stored messages behind it are read without it
 *   `end`: why nothing older follows: Zalo has none, Zalo withholds them (older than this login), or this device does
 *   not keep them (from before the conversation was deleted here, or purged)
 * @throws {Error} when Zalo refuses and there is no hole, gives no answer, or the messages cannot be written
 */
export async function fetchOlder(api, threadId, threadType, { now = Date.now(), before = null } = {}) {
    const thread = String(threadId);
    if (!hasStore(api, thread, threadType)) return { asked: false, added: 0, hasMore: false, end: "none" };
    const type = Number(threadType) === THREAD_GROUP ? THREAD_GROUP : 0;
    const hole = holeBelow(thread, before);
    const anchor = hole ? hole.to.id : getOldestCachedMsgId(thread);
    const known = hole ? null : knownEnd(api, thread, anchor, now);
    if (known) return { asked: false, added: 0, hasMore: false, end: known };

    const { getOlderGroupMessages, NEWEST_MSG_ID } = await import("../zalo/custom/group-history.js");
    const key = olderKey(api, thread);
    const last = olderState.get(key);
    // An earlier page that came back empty said where to go on; else from the oldest message held.
    const goOn = last && !last.end && last.anchor === anchor ? last.cursor : null;
    const from = goOn ?? anchor ?? NEWEST_MSG_ID;
    let page;
    try {
        page = await getOlderGroupMessages(api, thread, from, {
            // A hole is read from its own place: what was said further back does not count there.
            old: last?.old === true && (!hole || last.anchor === anchor),
        });
    } catch (e) {
        if (!hole || !refusedForGood(e)) throw e;
        noteRefusal(thread, hole, "older", e.message);
        return { asked: true, added: 0, hasMore: true, end: null, refused: e.message };
    }

    let added = 0;
    let deletedHere = false;
    await untilFree({ maxMs: FREE_WAIT_MS });
    for (const m of page.groupMsgs) {
        const r = storeHistoryMessage({ threadId: thread, type, data: m.data });
        if (r.failed) throw new Error(`the messages Zalo returned could not be stored: ${r.reason}`);
        if (r.stored) added++;
        else if (/delete marker/.test(r.reason ?? "")) deletedHere = true;
    }
    if (hole) {
        const ids = page.groupMsgs.map((m) => String(m.data.msgId));
        const smaller = noteFill(thread, hole, "older", ids);
        const goesOn = !ids.length && page.more && BigInt(page.cursor) > BigInt(hole.from.id);
        // Nothing came, or nothing of it may be kept here: Zalo has no more for this place.
        const done = page.filtered || deletedHere || (!smaller && !goesOn);
        if (done) closeHole(thread, hole, { withheld: page.filtered });
        const left = holesOf(thread).find((h) => h.from.id === hole.from.id);
        olderState.delete(key);
        // The next request starts from the oldest message that came, or where an empty page said to go on.
        if (left) {
            const cursor = goesOn ? page.cursor : null;
            olderState.set(key, { anchor: left.to.id, cursor, old: page.old, end: null, at: now });
        }
        return { asked: true, added, hasMore: true, end: null, filled: smaller || done };
    }
    let end = null;
    if (page.filtered) end = "withheld";
    // Everything before the marker is kept out; and a page that brought nothing new and names no older place to go on
    // from would only be asked for again.
    else if (deletedHere || (page.groupMsgs.length && !added && page.cursor === from)) end = "kept-out";
    else if (!page.more) end = "none";
    olderState.delete(key);
    // After messages came, the next request starts from the oldest of them.
    const cursor = added ? null : page.cursor;
    olderState.set(key, { anchor: getOldestCachedMsgId(thread), cursor, old: page.old, end, at: now });
    if (olderState.size > OLDER_KEPT) olderState.delete(olderState.keys().next().value);
    return { asked: true, added, hasMore: end === null, end };
}

/**
 * Ask Zalo for the messages that follow a hole's older side (./history-holes.js), and cache them: one page, as Zalo
 * asks for one when a person scrolls down from an old message they went to.
 *
 * @param {object} api - a logged-in session; no socket is needed
 * @param {string} threadId - a conversation with a store ({@link hasStore})
 * @param {number} threadType
 * @param {import("./history-holes.js").Hole} hole
 * @returns {Promise<{added: number, refused?: string}>} `refused`: as for {@link fetchOlder}
 * @throws {Error} when Zalo gives no answer, or the messages cannot be written
 */
export async function fetchNewer(api, threadId, threadType, hole) {
    const thread = String(threadId);
    const type = Number(threadType) === THREAD_GROUP ? THREAD_GROUP : 0;
    const { getNewerGroupMessages } = await import("../zalo/custom/group-history.js");
    let page;
    try {
        page = await getNewerGroupMessages(api, thread, hole.from.id, { myDocuments: isMyDocuments(api, thread) });
    } catch (e) {
        if (!refusedForGood(e)) throw e;
        noteRefusal(thread, hole, "newer", e.message);
        return { added: 0, refused: e.message };
    }
    let added = 0;
    await untilFree({ maxMs: FREE_WAIT_MS });
    for (const m of page.groupMsgs) {
        const r = storeHistoryMessage({ threadId: thread, type, data: m.data });
        if (r.failed) throw new Error(`the messages Zalo returned could not be stored: ${r.reason}`);
        if (r.stored) added++;
    }
    const ids = page.groupMsgs.map((m) => String(m.data.msgId));
    if (!noteFill(thread, hole, "newer", ids)) closeHole(thread, hole);
    return { added };
}

/**
 * Fetch a conversation's history and cache what zalo.db does not hold.
 *
 * A group: Zalo's cloud-message store, 50 messages a request, one request after the other, back until the store says
 * it has nothing older (`hasMore: 0`) -- every message unless `limit` asks for fewer.
 * Each page waits for the one before and starts strictly older than it, so a walk never sends the same request twice.
 *
 * A DM: Zalo keeps no server copy a client can page (1-1 history lives in each device's own store), so
 * nothing is fetched unless the caller asks for the socket's old-message scan with `scanLimit`, its own bound. A group
 * whose store failed or came back empty still falls back to that scan (an empty page does not prove an empty group),
 * bounded by `scanLimit` or {@link DEFAULT_SCAN_LIMIT}.
 *
 * @param {object} api - a logged-in session. Its listener must already be
 *   running unless `opts.connect` is given; the store needs no socket at all.
 * @param {string} threadId
 * @param {number} threadType - 0 a DM, 1 a group
 * @param {object} [opts]
 * @param {number|null} [opts.limit] - most-recent messages wanted; unset (or null): all of them
 * @param {number} [opts.scanLimit] - scan the socket's old-message stream, at most this many raw messages; unset: no
 *   scan for a DM, {@link DEFAULT_SCAN_LIMIT} for a group's fallback
 * @param {number} [opts.timeoutMs=15000] - wait for each stream page
 * @param {string|null} [opts.fromMsgId=null] - start the stream scan below this message
 * @param {string|null} [opts.aroundMsgId] - only the messages around this one, from Zalo's store (a group or My
 *   Documents; nothing is asked for another conversation); no scan
 * @param {boolean} [opts.cache=true] - write what was fetched; false only fetches
 * @param {() => Promise<() => void>} [opts.connect] - opens the socket for the
 *   scan and resolves the function that closes it again. Given by a process
 *   that owns the account's session for this one command; never by a daemon,
 *   whose listener is already running and must not be opened or closed here.
 * @param {(e: {phase: string, detail: string, level?: "warn"}) => void} [opts.onProgress] -
 *   one line per step, in the words `msg history` prints
 * @param {AbortSignal} [opts.signal] - the caller's cancel: once aborted, the socket scan is not started
 * @returns {Promise<{frames: Array<{threadId: string, type: number, data: object}>,
 *   source: "store"|"socket"|"none", rawScanned: number, cached: boolean, added: number, untouched: number,
 *   filtered: boolean, more: 0|1, pages: number, stalled: boolean, scanned: boolean}>}
 *   `frames` as fetched, for display; `added` rows were new and written;
 *   `untouched` were already stored, or not storable (a removal, no content);
 *   `filtered` is true when a group's store withheld older messages; `more` is 1
 *   when the store says older messages can still be fetched; `source: "none"` when
 *   nothing was asked of Zalo (a DM without `scanLimit`)
 * @throws {Error} when there is no thread id, the socket cannot be opened, or the scan fails
 */
export async function fetchAndCacheHistory(api, threadId, threadType, opts = {}) {
    const thread = String(threadId ?? "");
    if (!thread) throw new Error("a thread id is required");
    const type = Number(threadType) === THREAD_GROUP ? THREAD_GROUP : 0;
    const limit = wanted(opts.limit);
    const asked = Number(opts.scanLimit) > 0 ? Number(opts.scanLimit) : 0;
    const scanLimit = asked || (type === THREAD_GROUP ? DEFAULT_SCAN_LIMIT : 0);
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : () => {};

    if (opts.aroundMsgId) {
        return fetchAround(api, thread, type, String(opts.aroundMsgId), {
            limit,
            cache: opts.cache !== false,
            onProgress,
        });
    }

    let frames = [];
    let source = "none";
    let filtered = false;
    let more = 0;
    let pages = 0;
    let stalled = false;
    if (type === THREAD_GROUP) {
        try {
            // Loaded on demand: only a group needs it.
            const { getGroupHistory } = await import("../zalo/custom/group-history.js");
            const history = await getGroupHistory(api, thread, limit);
            frames = history.groupMsgs.map((m) => ({ threadId: thread, type, data: m.data }));
            filtered = history.filtered === true;
            more = history.more ? 1 : 0;
            pages = Number(history.pages) || 0;
            stalled = history.stalled === true;
            onProgress({
                phase: "store",
                detail: frames.length
                    ? `Fetched ${frames.length} message(s) of group history from Zalo's message store (${pages} page(s)).`
                    : "Zalo's message store had no messages.",
            });
            if (stalled) {
                onProgress({
                    phase: "store",
                    level: "warn",
                    detail: "Zalo's message store said more follows but its cursor did not move; stopped there.",
                });
            }
            if (filtered) {
                // Measured live 2026-09-30: the socket stream reaches no further
                // back, so only the phone-backed restore can bring these in.
                onProgress({
                    phase: "store",
                    detail:
                        "Zalo's message store serves only messages since this login; older ones are withheld. " +
                        "`zalo-agent sync` restores them from your phone (it asks for a tap).",
                });
            }
        } catch (e) {
            onProgress({ phase: "store", level: "warn", detail: `REST API failed (${e.message}).` });
        }
        if (frames.length) source = "store";
    }

    let rawScanned = 0;
    const scanned = source === "none" && scanLimit > 0;
    // The caller's cancel (an MCP client's): the socket scan is not started once it was asked to stop.
    if (scanned && opts.signal?.aborted) throw new Error("The history fetch was cancelled.");
    if (scanned) {
        const scan = await scanOldMessages(api, thread, type, {
            limit,
            scanLimit,
            timeoutMs: Number(opts.timeoutMs) || 15_000,
            fromMsgId: opts.fromMsgId || null,
            connect: opts.connect,
        });
        frames = scan.frames;
        rawScanned = scan.rawScanned;
        source = "socket";
        onProgress({
            phase: "scan",
            detail: `Scanned ${rawScanned} raw WS messages to find ${frames.length} target messages.`,
        });
    } else if (source === "none") {
        onProgress({
            phase: "scan",
            detail:
                type === THREAD_GROUP
                    ? "Nothing came from the group's message store; the socket scan runs only when asked (--scan)."
                    : "Zalo keeps no server history for a 1-1 conversation: this is the local cache. " +
                      "The socket's old-message scan runs only when asked (--scan).",
        });
    }

    // The one write-back, whichever fetch found them: only what zalo.db does
    // not have yet. A stored row keeps its localPath, receipt status, st/at/cmd
    // and tombstone; removals are never applied from here; nothing older than
    // a conversation's delete marker comes back (see storeHistoryMessage).
    const cache = opts.cache !== false;
    let added = 0;
    if (cache) {
        if (await untilFree({ maxMs: FREE_WAIT_MS }))
            for (const f of frames) if (storeHistoryMessage(f).stored) added++;
    }
    return {
        frames,
        source,
        rawScanned,
        cached: cache,
        added,
        untouched: frames.length - added,
        filtered,
        // The store's own "older messages can be fetched"; the socket stream says nothing like it.
        more: source === "store" ? more : 0,
        pages,
        stalled,
        scanned,
    };
}
