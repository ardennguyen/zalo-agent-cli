/**
 * What a send takes from its conversation: the auto-delete time (`ttl`) and, in a group, the group's `visibility`.
 *
 * Every message carries the auto-delete time its conversation is set to, 0 when there is none, so a message sent from
 * here disappears when the ones sent from the phone do. A group message carries the group's own `visibility`.
 *
 * An old auto-delete time would make a message vanish after the owner turned that off, so the list is kept for
 * {@link TTL_MAX_AGE_MS} only, and never used past it. A change made in this process or pushed by Zalo goes in through
 * `setTtl` and wins over a read that was already under way; `forget` drops everything when a change may have been missed
 * (a new connection, a queue Zalo dropped).
 *
 * Nothing here can fail a send, and a Zalo that does not answer holds up one send for {@link WAIT_MS}, not each of them:
 * for {@link RETRY_MS} after that no send waits, while the read finishes by itself. Until it has, a setting counts as
 * not set.
 */
import { groupVisibility } from "./group-visibility.js";

/** How long the auto-delete list, and one change to it, are believed: another process may change it unseen. */
export const TTL_MAX_AGE_MS = 300_000;

/** How long a group's visibility is kept. */
export const VISIBILITY_MAX_AGE_MS = 3_600_000;

/** How long a send waits for them. */
export const WAIT_MS = 3000;

/** How long no send waits, and nothing that failed is asked again, after a read failed or took too long. */
export const RETRY_MS = 60_000;

const bare = (id) => String(id ?? "").replace(/^g(?=\d+$)/, "");
const keyOf = (threadId, group) => `${group ? "g" : ""}${bare(threadId)}`;
const isGroupFlag = (v) => v === true || Number(v) === 1 || v === "true";

/** Whether `promise` settled within `ms`. It never rejects here: the reads below answer for themselves. */
async function settledWithin(promise, ms) {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, ms, false)));
    try {
        return await Promise.race([promise.then(() => true), late]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * A pause on waiting for reads of one kind: `wait` starts the read unless one runs or has just failed, and waits for it
 * unless one was just too slow.
 *
 * @param {{now: () => number, waitMs: number}} opts
 * @returns {{wait: (key: string, read: () => Promise<boolean>) => Promise<void>, clear: () => void}} `read` says whether
 *   it got an answer
 */
function createReader({ now, waitMs }) {
    const running = new Map(); // key -> {promise, at}
    const failedAt = new Map(); // key -> ms
    let slowAt = -Infinity;
    const start = (key, read) => {
        const run = { at: now(), promise: null };
        run.promise = Promise.resolve()
            .then(read)
            .catch(() => false)
            .then((ok) => {
                if (running.get(key) !== run) return; // forgotten, or given up on, meanwhile
                running.delete(key);
                if (ok) failedAt.delete(key);
                else failedAt.set(key, now());
            });
        running.set(key, run);
        return run;
    };
    return {
        async wait(key, read) {
            let run = running.get(key);
            if (run && now() - run.at >= RETRY_MS) run = null; // that one is not coming back
            if (!run) {
                if (now() - (failedAt.get(key) ?? -Infinity) < RETRY_MS) return;
                run = start(key, read);
            }
            if (now() - slowAt < RETRY_MS) return;
            if (!(await settledWithin(run.promise, waitMs))) slowAt = now();
        },
        clear() {
            running.clear();
            failedAt.clear();
        },
    };
}

/**
 * The send settings of one session; the engine reads them through `api.sendSettings`.
 *
 * @param {object} api - a logged-in session
 * @param {{now?: () => number, waitMs?: number}} [opts]
 * @returns {{of: (threadId: string, group: boolean, given?: {ttl?: number}) => Promise<{ttl: number,
 *   visibility: number}>, setTtl: (threadId: string, group: boolean, ttl: number|null) => void, forget: () => void}}
 */
export function createSendSettings(api, { now = Date.now, waitMs = WAIT_MS } = {}) {
    let step = 0; // orders changes and reads
    let forgottenAt = 0;
    let list = null; // {step, at, map}: at and step of when its read began
    const changes = new Map(); // key -> {step, at, ttl}
    const lists = createReader({ now, waitMs });
    const visibilities = new Map(); // group id -> {at, value}
    const groups = createReader({ now, waitMs });
    const fresh = (x, maxAge) => Boolean(x) && now() - x.at < maxAge;

    const readList = async () => {
        const mine = { step: ++step, at: now(), map: new Map() };
        const convers = (await api.getAutoDeleteChat())?.convers;
        if (!Array.isArray(convers)) return false;
        for (const c of convers) {
            const ttl = Number(c?.ttl);
            if (c?.destId && ttl > 0) mine.map.set(keyOf(c.destId, isGroupFlag(c.isGroup)), ttl);
        }
        // A read from before a `forget`, or overtaken by a later one, may hold an old time.
        if (mine.step > forgottenAt && mine.step > (list?.step ?? 0)) list = mine;
        return true;
    };

    /** The time known now, or undefined: the newer of the last change and the list, while either is believed. */
    const knownTtl = (key) => {
        const change = changes.get(key);
        const listed = fresh(list, TTL_MAX_AGE_MS);
        if (change && (listed ? change.step > list.step : fresh(change, TTL_MAX_AGE_MS))) return change.ttl;
        return listed ? (list.map.get(key) ?? 0) : undefined;
    };
    const ttlOf = async (threadId, group) => {
        const key = keyOf(threadId, group);
        // Twice: what was read across a `forget` is thrown away. A read that failed or is slow is not waited for again.
        for (let i = 0; i < 2 && knownTtl(key) === undefined; i++) await lists.wait("", readList);
        return knownTtl(key) ?? 0;
    };
    const visibilityOf = async (threadId) => {
        const gid = bare(threadId);
        if (!fresh(visibilities.get(gid), VISIBILITY_MAX_AGE_MS)) {
            await groups.wait(gid, async () => {
                const value = await groupVisibility(api, gid);
                if (value === undefined) return false;
                visibilities.set(gid, { at: now(), value });
                return true;
            });
        }
        return visibilities.get(gid)?.value ?? 0;
    };
    const forget = () => {
        forgottenAt = ++step;
        list = null;
        changes.clear();
        lists.clear();
    };

    return {
        async of(threadId, group, { ttl } = {}) {
            const [known, visibility] = await Promise.all([
                ttl === undefined || ttl === null ? ttlOf(threadId, group) : ttl,
                group ? visibilityOf(threadId) : 0,
            ]);
            return { ttl: known, visibility };
        },
        setTtl(threadId, group, ttl) {
            const n = ttl === null || ttl === undefined ? NaN : Number(ttl);
            if (!threadId || !Number.isFinite(n)) return forget(); // something changed, and not known what
            changes.set(keyOf(threadId, group), { step: ++step, at: now(), ttl: Math.max(0, n) });
        },
        forget,
    };
}

/**
 * The settings of one send: what the caller gave, else the conversation's (`api.sendSettings`), else 0.
 *
 * @param {{api?: object}} s - the session handle
 * @param {string} threadId
 * @param {boolean} group
 * @param {number} [ttl] - the caller's own; 0 is a choice too
 * @returns {Promise<{ttl: number, visibility: number}>}
 */
export async function settingsForSend(s, threadId, group, ttl) {
    const own = s.api?.sendSettings;
    if (!own) return { ttl: ttl ?? 0, visibility: 0 };
    try {
        return await own.of(String(threadId), group, { ttl });
    } catch {
        return { ttl: ttl ?? 0, visibility: 0 };
    }
}
