/**
 * Where the messages and board items a tool call names are, asked of the cache once per call: the steps of the tool
 * layer (./routed-threads.js, ./own-conversation.js) each need it, and share what the first of them found. All the
 * messages of a call are looked up in one statement.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { rawMessages } from "../core/same-ids.js";

/** @type {AsyncLocalStorage<{named: string[], messages: Map<string, string|null>, board: Map<string, string[]>}>} */
const calls = new AsyncLocalStorage();

/** The messages a call names. */
const messagesOf = (a) =>
    [a?.msgId, a?.quoteMsgId, ...(Array.isArray(a?.msgIds) ? a.msgIds : []), ...rawMessages(a?.args)]
        .filter((v) => v !== undefined && v !== null && v !== "")
        .map(String);

/**
 * The lookups of the tool layer, over the cache's own. Outside a call each one asks the cache.
 *
 * @param {object} cache
 * @param {(msgIds: string[]) => Map<string, string>} cache.messageThreads - the conversations of the messages it knows
 * @param {(kind: "poll"|"note"|"reminder", itemId: string) => string[]} cache.boardThreads
 * @returns {{messageThread: (msgId: string) => string|null, pollThreads: Function, noteThreads: Function,
 *   reminderThreads: Function}}
 */
export function callLookups({ messageThreads, boardThreads }) {
    const board = (kind) => (itemId) => {
        const seen = calls.getStore()?.board;
        const key = `${kind}:${itemId}`;
        if (seen?.has(key)) return seen.get(key);
        const threads = boardThreads(kind, String(itemId));
        seen?.set(key, threads);
        return threads;
    };
    return {
        messageThread: (msgId) => {
            const key = String(msgId);
            const call = calls.getStore();
            const seen = call?.messages ?? new Map();
            if (!seen.has(key)) {
                const ids = [...new Set([key, ...(call?.named ?? [])])].filter((id) => !seen.has(id));
                const found = messageThreads(ids);
                for (const id of ids) seen.set(id, found.get(id) ?? null);
            }
            return seen.get(key);
        },
        pollThreads: board("poll"),
        noteThreads: board("note"),
        reminderThreads: board("reminder"),
    };
}

/**
 * The step of the tool layer that makes the later ones share their lookups.
 *
 * @returns {{id: string, wrap: (name: string, handler: Function) => Function}}
 */
export function callLookupMiddleware() {
    return {
        id: "call-lookup",
        wrap:
            (_name, handler) =>
            (args, ...rest) =>
                calls.run({ named: messagesOf(args), messages: new Map(), board: new Map() }, () =>
                    handler(args, ...rest),
                ),
    };
}
