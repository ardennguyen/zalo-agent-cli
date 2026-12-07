/**
 * The messages an AI sent through the other accounts of the service (any account of the fleet, whoever owns it): their
 * ids, as the engines that sent them report them (a routing event `aiSent`, relayed by the fleet controller on the same
 * host and by the control plane across hosts, `/routing` `aiSent` on the daemon channel).
 *
 * Message ids (`msgId`, `cliMsgId`) are the same for every member of a conversation, so an id here names exactly an
 * AI's message, whichever account sent it and however its sender's user id reads on this account. Nothing else is
 * kept: no text, no sender, no conversation.
 *
 * A message from a sender that may be an AI (one of the owner's accounts, an account seen sending an AI's message
 * before, a message starting with an AI mark) can reach this account before the report of its send: the router waits
 * for it a moment (`wait`), and an id reported later still counts for what comes after (`onLearn`).
 */

/** How long an id is kept. */
export const AI_SENDS_TTL_MS = 30 * 60_000;
/** At most this many ids are kept (the oldest go first). */
export const AI_SENDS_MAX = 50_000;
/** At most this many ids in one report. */
export const AI_SENDS_REPORT_MAX = 100;

/**
 * @param {{now?: () => number, ttlMs?: number, max?: number}} [o]
 */
export function createAiSends({ now = Date.now, ttlMs = AI_SENDS_TTL_MS, max = AI_SENDS_MAX } = {}) {
    const ids = new Map(); // id -> at
    const waiters = new Set(); // {ids: Set<string>, resolve}
    const listeners = new Set();
    const prune = () => {
        const floor = now() - ttlMs;
        for (const [id, at] of ids) {
            if (at >= floor && ids.size <= max) break;
            ids.delete(id);
        }
    };
    const clean = (list) =>
        [
            ...new Set(
                (Array.isArray(list) ? list : [list])
                    .filter((v) => v !== undefined && v !== null && v !== "")
                    .map(String)
                    .filter((v) => v.length <= 64),
            ),
        ].slice(0, AI_SENDS_REPORT_MAX);
    return {
        /**
         * Ids of messages an AI sent through another account. Returns the ids that were new.
         * @param {unknown} list
         * @returns {string[]}
         */
        learn(list) {
            const fresh = clean(list).filter((id) => !ids.has(id));
            if (!fresh.length) return [];
            const at = now();
            for (const id of fresh) ids.set(id, at);
            prune();
            for (const w of [...waiters])
                if (fresh.some((id) => w.ids.has(id))) {
                    waiters.delete(w);
                    w.resolve(true);
                }
            for (const fn of listeners) {
                try {
                    fn(fresh);
                } catch {
                    /* a listener's failure is its own */
                }
            }
            return fresh;
        },
        /** Whether any of these ids is an AI's message sent through another account. */
        has(list) {
            return clean(list).some((id) => ids.has(id));
        },
        /**
         * Resolves true as soon as one of these ids is reported, false after `ms`.
         * @param {unknown} list
         * @param {number} ms
         * @returns {Promise<boolean>}
         */
        wait(list, ms) {
            const want = clean(list);
            if (!want.length) return Promise.resolve(false);
            if (want.some((id) => ids.has(id))) return Promise.resolve(true);
            if (!(ms > 0)) return Promise.resolve(false);
            return new Promise((resolve) => {
                const w = { ids: new Set(want), resolve };
                waiters.add(w);
                // Not unref'd: the wait belongs to a message being decided and always ends (a report or the timeout);
                // an unref'd timer let a process with nothing else pending (Node 22's test runner) end before either.
                const t = setTimeout(() => {
                    waiters.delete(w);
                    resolve(false);
                }, ms);
                w.resolve = (v) => {
                    clearTimeout(t);
                    resolve(v);
                };
            });
        },
        /** Called with the new ids of each report. Returns a function that stops it. */
        onLearn(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        size: () => ids.size,
    };
}
