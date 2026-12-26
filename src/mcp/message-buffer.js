/**
 * Ring buffer storing messages per thread with cursor-based incremental reads.
 * Shared by both stdio and HTTP MCP transports.
 *
 * Several bots can share one listener, so "read" is per consumer: each named
 * consumer has its own read cursor, and marking messages read moves only that
 * cursor. It used to delete the messages, so one bot's zalo_mark_read emptied
 * every other bot's inbox (triage M7). Messages now leave only by eviction
 * (maxSize per thread, maxAge), which bounds memory as before.
 *
 * Cursors live only as long as the process, but a long-poller keeps its cursor across a daemon restart
 * (bug-reports #10). So the daemon's buffer starts counting at the clock (`forSession`), above anything
 * an earlier run handed out, and a cursor beyond the newest message is read as stale (from the start of
 * this buffer) rather than as "nothing yet": skipping is silent, a repeat is not.
 */

import { batchParams } from "./wait-batch.js";

/** Sleep `ms`, or less if `signal` aborts. */
function sleep(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
    });
}

/** How often a settling wait looks at the buffer to see whether the batch is already full. */
const SETTLE_POLL_MS = 20;

/**
 * Let a burst land: read, and keep reading for up to `settleMs`, but stop the moment `limit` messages
 * are in hand (a full batch has nothing to wait for) or `signal` aborts.
 *
 * @param {() => { messages: object[], hasMore: boolean }} read
 * @param {number} limit
 * @param {number} settleMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ messages: object[], hasMore: boolean }>}
 */
async function settleUntilFull(read, limit, settleMs, signal) {
    const deadline = Date.now() + settleMs;
    let r = read();
    while (r.messages.length < limit && Date.now() < deadline && !signal?.aborted) {
        await sleep(Math.min(SETTLE_POLL_MS, Math.max(1, deadline - Date.now())), signal);
        r = read();
    }
    return r;
}

/**
 * The key system events are buffered under (not a conversation's messages: a `storage_quota` event). No thread id is
 * this word (they are digits), so no conversation's read returns them, and the conversation lists leave the key out.
 */
export const SYSTEM_EVENTS = "system";

/** The consumer a caller that names none reads as. */
export const DEFAULT_CONSUMER = "default";

/** Consumers remembered at most; the least recently active is forgotten first. */
const MAX_CONSUMERS = 256;

export class MessageBuffer {
    /**
     * @param {number} maxSize - Max messages per thread before eviction
     * @param {number} maxAge - Max message age in ms before eviction (default 2h)
     * @param {{ startCursor?: number }} [opts] - The cursor the first message follows
     */
    constructor(maxSize = 500, maxAge = 2 * 60 * 60 * 1000, { startCursor = 0 } = {}) {
        /** @type {Map<string, { messages: Array, lastActivity: number }>} */
        this._threads = new Map();
        this._maxSize = maxSize;
        this._maxAge = maxAge;
        this._globalCursor = startCursor;
        /** @type {Map<string, { cursor: number, at: number }>} */
        this._readCursors = new Map();
        /** Entries that hold only for a moment: until when, and the latest of each kind. */
        this._until = new WeakMap();
        /** @type {Map<string, object>} */
        this._latest = new Map();
        /** @type {Set<{ threadId: string|null, resolve: Function, timer: NodeJS.Timeout }>} */
        this._waiters = new Set();
    }

    /**
     * The buffer a daemon serves from: cursors start at the clock (epoch ms), so a cursor saved before a
     * restart is below every cursor this run hands out, as long as the earlier run buffered fewer messages
     * than it lived milliseconds.
     * @param {number} [maxSize]
     * @param {number} [maxAge]
     * @returns {MessageBuffer}
     */
    static forSession(maxSize, maxAge) {
        return new MessageBuffer(maxSize, maxAge, { startCursor: Date.now() });
    }

    /**
     * A caller's cursor, with one from beyond the newest message (an earlier run's) read as 0.
     * @param {number} since
     * @returns {number}
     */
    _fresh(since) {
        return since > this._globalCursor ? 0 : since;
    }

    /**
     * The read cursor of one consumer: messages after it are unread for them.
     * @param {string} [consumer="default"]
     * @returns {number}
     */
    readCursor(consumer = DEFAULT_CONSUMER) {
        return this._readCursors.get(consumer)?.cursor ?? 0;
    }

    /**
     * Add message to thread buffer. Auto-evicts stale messages and wakes any
     * long-poll waiters matching the thread.
     * @param {string} threadId
     * @param {object} message - Normalized message object
     */
    push(threadId, message) {
        if (!this._threads.has(threadId)) {
            this._threads.set(threadId, { messages: [], lastActivity: Date.now() });
        }
        const thread = this._threads.get(threadId);
        // Assign global cursor for incremental reads
        message._cursor = ++this._globalCursor;
        thread.messages.push(message);
        if (!message.forClient) thread.lastActivity = Date.now();
        this._evict(threadId);

        for (const waiter of [...this._waiters]) {
            if (message.forClient && !waiter.clientEvents) continue;
            if (!waiter.threadId || waiter.threadId === String(threadId)) {
                this._waiters.delete(waiter);
                clearTimeout(waiter.timer);
                waiter.resolve(message);
            }
        }
    }

    /**
     * Add one system event: every read and wait that names no conversation gets it, in order with the messages
     * (it moves the same cursor), marked `system: true` with `threadId` and `msgId` null.
     * @param {object} event - `{type, ...}`
     */
    pushSystem(event) {
        this.push(SYSTEM_EVENTS, { threadId: null, msgId: null, timestamp: Date.now(), ...event, system: true });
    }

    /**
     * Add a system event that holds only for `ttlMs` (someone is typing). It replaces the one before it with the same
     * `key`, and once its time is over no read returns it.
     * @param {string} key
     * @param {object} event - `{type, ...}`
     * @param {number} ttlMs
     */
    pushMoment(key, event, ttlMs) {
        const now = Date.now();
        const thread = this._threads.get(SYSTEM_EVENTS);
        const over = new Set();
        for (const [k, e] of this._latest) {
            if (k !== key && this._until.get(e) > now) continue;
            over.add(e);
            this._latest.delete(k);
        }
        if (thread && over.size) thread.messages = thread.messages.filter((m) => !over.has(m));
        const entry = { threadId: null, msgId: null, timestamp: now, ...event, system: true };
        this._until.set(entry, now + ttlMs);
        this._latest.set(key, entry);
        this.push(SYSTEM_EVENTS, entry);
    }

    /**
     * Wait for the next buffered message (or return immediately if `since` is
     * provided and a newer message is already in the buffer).
     *
     * @param {object} [opts]
     * @param {string} [opts.threadId] - Optional thread filter
     * @param {number} [opts.since] - Optional cursor; if a message > since already exists, resolves immediately
     * @param {number} [opts.timeoutMs=60000] - Max wait duration in milliseconds
     * @param {AbortSignal} [opts.signal] - Optional abort signal (e.g. when HTTP client disconnects)
     * @returns {Promise<object|null>} The message object, or null on timeout/abort
     */
    async waitForMessage(opts = {}) {
        const { messages } = await this.waitForMessages({ ...opts, limit: 1, settleMs: 0 });
        return messages[0] ?? null;
    }

    /**
     * Wait for buffered messages and return up to `limit` of them at once, in cursor order.
     *
     * With `since`, messages already buffered after it are returned at once; otherwise the call waits for
     * the next message to arrive. `settleMs` then gives a burst that long to land, so the reply holds it
     * whole instead of the first message alone. Nothing is waited for once `limit` is reached.
     *
     * @param {object} [opts]
     * @param {string} [opts.threadId] - Optional thread filter
     * @param {number} [opts.since] - Optional cursor (exclusive)
     * @param {number} [opts.timeoutMs=60000] - Max wait for the FIRST message
     * @param {AbortSignal} [opts.signal]
     * @param {number|null} [opts.limit] - Most messages to return; omitted = every one already waiting
     * @param {number} [opts.settleMs=0] - After the first message, wait this long for more (0-5000)
     * @param {boolean} [opts.clientEvents=false] - Also the entries kept for a chat client (./client-events.js)
     * @returns {Promise<{ messages: object[], hasMore: boolean }>} `messages` is empty on timeout or abort
     */
    async waitForMessages({
        threadId = null,
        since = undefined,
        timeoutMs = 60000,
        signal = undefined,
        limit = null,
        settleMs = 0,
        clientEvents = false,
    } = {}) {
        const { limit: asked, settleMs: settle } = batchParams({ limit, settleMs });
        const max = asked ?? Infinity;
        const from = (cursor) => this.read(threadId || undefined, this._fresh(cursor), max, { clientEvents });

        if (since !== undefined && since !== null && Number.isFinite(Number(since))) {
            let r = from(Number(since));
            if (r.messages.length > 0) {
                if (settle > 0 && r.messages.length < max) {
                    r = await settleUntilFull(() => from(Number(since)), max, settle, signal);
                }
                return { messages: r.messages, hasMore: r.hasMore };
            }
        }
        if (signal?.aborted) return { messages: [], hasMore: false };

        const first = await this._waitNext({ threadId, timeoutMs, signal, clientEvents });
        if (!first) return { messages: [], hasMore: false };
        // From the first message on: it, and whatever arrived with it or while settling.
        const r =
            settle > 0 && max > 1
                ? await settleUntilFull(() => from(first._cursor - 1), max, settle, signal)
                : from(first._cursor - 1);
        return r.messages.length ? { messages: r.messages, hasMore: r.hasMore } : { messages: [first], hasMore: false };
    }

    /**
     * Resolve with the next message pushed (any thread, or `threadId`), or null on timeout or abort.
     * @private
     */
    _waitNext({ threadId = null, timeoutMs = 60000, signal = undefined, clientEvents = false } = {}) {
        if (signal?.aborted) {
            return Promise.resolve(null);
        }
        return new Promise((resolve) => {
            const waiter = {
                threadId: threadId ? String(threadId) : null,
                clientEvents,
                resolve: (msg) => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve(msg);
                },
                timer: null,
            };
            const onAbort = () => {
                if (this._waiters.delete(waiter)) {
                    clearTimeout(waiter.timer);
                    resolve(null);
                }
            };
            waiter.timer = setTimeout(
                () => {
                    if (this._waiters.delete(waiter)) {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(null);
                    }
                },
                Math.max(1, Number(timeoutMs) || 60000),
            );
            signal?.addEventListener("abort", onAbort, { once: true });
            this._waiters.add(waiter);
        });
    }

    /**
     * Read messages from a thread, optionally since a cursor.
     * @param {string} [threadId] - If omitted, reads from all threads
     * @param {number} [since=0] - Cursor to read from (exclusive)
     * @param {number|null} [maxCount] - Max messages to return; omitted, null or <= 0 = every one buffered
     * @param {{clientEvents?: boolean}} [opts] - `clientEvents`: also the entries kept for a chat client
     * @returns {{ messages: Array, cursor: number, hasMore: boolean }}
     */
    read(threadId, since = 0, maxCount = null, { clientEvents = false } = {}) {
        since = this._fresh(since);
        if (!(Number(maxCount) > 0)) maxCount = Infinity;
        const sources = threadId ? [this._threads.get(threadId)].filter(Boolean) : Array.from(this._threads.values());

        // Collect all messages after cursor, sorted by cursor
        const now = Date.now();
        const all = [];
        for (const thread of sources) {
            for (const msg of thread.messages) {
                if (msg._cursor <= since || (msg.forClient && !clientEvents)) continue;
                if (this._until.get(msg) <= now) continue; // over
                all.push(msg);
            }
        }
        all.sort((a, b) => a._cursor - b._cursor);

        const hasMore = all.length > maxCount;
        const messages = all.slice(0, maxCount);
        const cursor = messages.length > 0 ? messages[messages.length - 1]._cursor : since;

        return { messages, cursor, hasMore };
    }

    /**
     * Advance one consumer's read cursor to `cursor`. Nothing is deleted, and no
     * other consumer's cursor moves; a cursor never moves backwards, and a stale one (beyond the newest
     * message) does not move it at all.
     * @param {number} cursor
     * @param {string} [consumer="default"]
     * @returns {number} how many buffered messages this newly marked read for that consumer
     */
    markRead(cursor, consumer = DEFAULT_CONSUMER) {
        const from = this.readCursor(consumer);
        const to = Math.max(from, this._fresh(Number(cursor) || 0));
        let marked = 0;
        for (const [, thread] of this._threads) {
            for (const m of thread.messages) if (m._cursor > from && m._cursor <= to && !m.forClient) marked++;
        }
        this._readCursors.delete(consumer); // re-insert: Map order is recency
        this._readCursors.set(consumer, { cursor: to, at: Date.now() });
        while (this._readCursors.size > MAX_CONSUMERS) {
            this._readCursors.delete(this._readCursors.keys().next().value);
        }
        return marked;
    }

    /**
     * Get stats for all threads with buffered messages.
     * @param {number} [readCursor=0] - Messages after this cursor are "unread"
     * @returns {Array<{ threadId: string, unread: number, total: number, lastActivity: number }>}
     */
    getStats(readCursor = 0) {
        const stats = [];
        for (const [threadId, thread] of this._threads) {
            // Entries kept for a chat client (./client-events.js) are nobody's unread messages.
            const messages = thread.messages.filter((m) => !m.forClient);
            if (messages.length === 0 || threadId === SYSTEM_EVENTS) continue;
            const unread = messages.filter((m) => m._cursor > readCursor).length;
            stats.push({
                threadId,
                unread,
                total: messages.length,
                lastActivity: thread.lastActivity,
            });
        }
        return stats;
    }

    /**
     * Get thread type from first buffered message.
     * @param {string} threadId
     * @returns {string|null}
     */
    getThreadType(threadId) {
        const thread = this._threads.get(threadId);
        return thread?.messages?.[0]?.threadType ?? null;
    }

    /**
     * Evict messages that exceed maxSize or maxAge for a given thread.
     * @param {string} threadId
     */
    _evict(threadId) {
        const thread = this._threads.get(threadId);
        if (!thread) return;

        const now = Date.now();
        // Remove messages older than maxAge
        thread.messages = thread.messages.filter((m) => now - m.timestamp < this._maxAge);
        // Trim to maxSize (keep newest). A chat client's entries are counted apart: they push no message out.
        for (const forClient of [false, true]) {
            const same = thread.messages.filter((m) => Boolean(m.forClient) === forClient);
            if (same.length <= this._maxSize) continue;
            const oldest = same.at(-this._maxSize)._cursor;
            thread.messages = thread.messages.filter((m) => Boolean(m.forClient) !== forClient || m._cursor >= oldest);
        }
        // Clean up empty threads
        if (thread.messages.length === 0) {
            this._threads.delete(threadId);
        }
    }
}
