/**
 * What a send takes from its conversation: the auto-delete time (`ttl`) and, in a group, the group's `visibility`.
 *
 * Every message carries the auto-delete time its conversation is set to, 0 when there is none, so a message sent from
 * here disappears when the ones sent from the phone do. A group message carries the group's own `visibility`.
 *
 * The auto-delete list is read once and kept for {@link TTL_MAX_AGE_MS}; a change pushed by Zalo
 * (`conv_settings` / `update_ttl`) goes in through `setTtl`. A group's visibility is read once per group and kept as
 * long. Nothing here can fail or hold up a send: what does not answer within {@link WAIT_MS} counts as not set, and is
 * asked for again at the next send.
 */
import { groupVisibility } from "./group-visibility.js";

/** How long the auto-delete list, and a group's visibility, are kept. */
export const TTL_MAX_AGE_MS = 3_600_000;

/** How long a send waits for them. */
export const WAIT_MS = 3000;

const bare = (id) => String(id ?? "").replace(/^g(?=\d+$)/, "");
const keyOf = (threadId, group) => `${group ? "g" : ""}${bare(threadId)}`;
const isGroupFlag = (v) => v === true || Number(v) === 1 || v === "true";

/** The value of `promise`, or null when it fails or takes longer than `ms`. */
async function within(promise, ms) {
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, ms, null)));
    try {
        return await Promise.race([promise.catch(() => null), late]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * The send settings of one session; the engine reads them through `api.sendSettings`.
 *
 * @param {object} api - a logged-in session
 * @param {{now?: () => number, waitMs?: number}} [opts]
 * @returns {{of: (threadId: string, group: boolean, given?: {ttl?: number}) => Promise<{ttl: number,
 *   visibility: number}>, setTtl: (threadId: string, group: boolean, ttl: number) => void}}
 */
export function createSendSettings(api, { now = Date.now, waitMs = WAIT_MS } = {}) {
    let ttls = null; // {at, map}
    let reading = null;
    const visibilities = new Map(); // group id -> {at, value}

    const readTtls = () => {
        reading ??= (async () => {
            try {
                const convers = (await api.getAutoDeleteChat())?.convers;
                if (!Array.isArray(convers)) return null;
                const map = new Map();
                for (const c of convers) {
                    const ttl = Number(c?.ttl);
                    if (c?.destId && ttl > 0) map.set(keyOf(c.destId, isGroupFlag(c.isGroup)), ttl);
                }
                ttls = { at: now(), map };
                return ttls;
            } finally {
                reading = null;
            }
        })();
        return reading;
    };
    const ttlOf = async (threadId, group) => {
        const known = ttls && now() - ttls.at < TTL_MAX_AGE_MS ? ttls : await within(readTtls(), waitMs);
        return (known ?? ttls)?.map.get(keyOf(threadId, group)) ?? 0;
    };
    const visibilityOf = async (threadId) => {
        const gid = bare(threadId);
        const known = visibilities.get(gid);
        if (known && now() - known.at < TTL_MAX_AGE_MS) return known.value;
        const value = await within(groupVisibility(api, gid), waitMs);
        if (value === null || value === undefined) return known?.value ?? 0;
        visibilities.set(gid, { at: now(), value });
        return value;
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
            if (!ttls || !threadId) return; // the list is read with the change in it at the next send
            const n = Number(ttl);
            if (n > 0) ttls.map.set(keyOf(threadId, group), n);
            else ttls.map.delete(keyOf(threadId, group));
        },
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
