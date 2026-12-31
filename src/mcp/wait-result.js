/**
 * What a "wait for messages" call returns, in one place: the HTTP route `GET /events/wait`, the MCP tool
 * `zalo_wait_for_message` and `mcp wait` over the daemon channel all build it here, so they cannot drift.
 *
 * A call returns every message already waiting (up to what the buffer holds), in cursor order; `limit`
 * is an opt-in bound, and `settleMs` waits that long after the first arrives so a burst lands in one reply.
 * Until 3.0.0 the default was one message per call; a client that read only `message` and continued from
 * `cursor` now skips every message after the first: read `messages`, or pass `limit` 1.
 *
 * `message` is the first message returned and `cursor` the last one's, so `since=cursor` continues exactly
 * where the batch ended; `messages`, `count` and `hasMore` describe the whole batch.
 */

import { senderNameFields } from "../core/contact-names.js";
import { MAX_SETTLE_MS, batchParams } from "./wait-batch.js";
import { IdError, oneId } from "../core/same-ids.js";

/**
 * A buffered message with its sender named as of now: the owner's alias when one is set, else the name the message
 * carried. The buffer keeps the name from when the message arrived, and an alias set or changed since (a rename while
 * parked comes back in the same catch-up as the messages, and is read about two seconds after them) would otherwise
 * show the old name, where Zalo shows the current alias.
 *
 * @param {object} m
 * @returns {object}
 */
function withCurrentSender(m) {
    if (!m || m.system || m.senderId === undefined || m.senderId === null) return m;
    return { ...m, ...senderNameFields(m.senderId, m.senderZaloName ?? m.senderName ?? null) };
}

/**
 * Why a wait for one conversation cannot be made, or null: its id is not one, or it is a hidden chat the deployment
 * leaves out.
 *
 * @param {string|null} threadId
 * @param {((threadId: string) => boolean)|undefined} isHidden
 * @returns {{status: number, code: string, error: string}|null}
 */
export function waitRefusal(threadId, isHidden) {
    try {
        oneId(threadId, "threadId");
    } catch (e) {
        if (!(e instanceof IdError)) throw e;
        return { status: 400, code: e.code, error: e.message };
    }
    if (!threadId || !isHidden?.(threadId)) return null;
    const error = "That conversation is one of the account's hidden chats, which this server leaves out.";
    return { status: 403, code: "HIDDEN_CHAT", error };
}

export { MAX_SETTLE_MS, batchParams };

/**
 * @param {object} args
 * @param {object[]} args.messages - Buffered messages, in cursor order (empty on timeout)
 * @param {boolean} [args.hasMore] - More messages are already buffered after these
 * @param {number} args.cursorWhenEmpty - The cursor to report on a timeout, so the caller can carry on from it
 * @param {(m: object) => object} [args.decorate] - Adds what only this daemon knows, e.g. the thread name
 * @returns {{ status: "message"|"timeout", message: object|null, messages: object[], count: number, hasMore: boolean, cursor: number }}
 */
export function waitResult({ messages, hasMore = false, cursorWhenEmpty, decorate = (m) => m }) {
    const out = messages.map((m) => decorate(withCurrentSender(m)));
    return {
        status: out.length ? "message" : "timeout",
        message: out[0] ?? null,
        messages: out,
        count: out.length,
        hasMore: Boolean(hasMore) && out.length > 0,
        cursor: out.length ? messages[messages.length - 1]._cursor : cursorWhenEmpty,
    };
}

/**
 * The cursor of a reply that shows nothing. Where messages were read and all left out, it is the last one's: behind it
 * others may be waiting that nobody looked at (`limit`).
 *
 * @param {object[]} read - the messages as the buffer gave them, before any was left out
 * @param {...unknown} others - the cursors to go by when it gave none: the highest counts
 * @returns {number}
 */
export const cursorPast = (read, ...others) =>
    Number(read.at(-1)?._cursor) || Math.max(0, ...others.map((n) => Number(n) || 0));

/**
 * One wait asked over the daemon channel (`mcp wait`, `POST /wait`), with hidden chats by the deployment's policy.
 *
 * @param {object|undefined} params - threadId, consumer, since, timeoutSec, limit, settleMs, clientEvents
 * @param {AbortSignal} signal
 * @param {object} deps
 * @param {object} deps.buffer
 * @param {(list: object[]) => object[]} deps.hiddenEvents - the events as the policy shows them
 * @param {(threadId: string) => boolean} deps.isHidden
 * @param {(threadId: string) => string|null} deps.threadName
 * @returns {Promise<ReturnType<typeof waitResult>>}
 */
export async function channelWait(params, signal, { buffer, hiddenEvents, isHidden, threadName }) {
    const word = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
    const threadId = word(params?.threadId);
    const refused = waitRefusal(threadId, isHidden);
    if (refused) throw new Error(refused.error);
    const consumer = word(params?.consumer) ?? undefined;
    const clampedSec = Math.max(1, Math.min(300, Number(params?.timeoutSec) || 55));
    const explicit = typeof params?.since === "number" && Number.isFinite(params.since) ? params.since : undefined;
    const since = explicit ?? (consumer ? buffer.readCursor(consumer) : undefined);
    const { messages, hasMore } = await buffer.waitForMessages({
        threadId,
        since,
        timeoutMs: clampedSec * 1000,
        signal,
        clientEvents: params?.clientEvents === true,
        ...batchParams({ limit: params?.limit, settleMs: params?.settleMs }),
    });
    return waitResult({
        messages: hiddenEvents(messages),
        hasMore,
        cursorWhenEmpty: cursorPast(messages, since, buffer._globalCursor, buffer.readCursor(consumer)),
        decorate: (msg) => {
            const name = threadName(String(msg.threadId || ""));
            return name ? { ...msg, threadName: name } : msg;
        },
    });
}
