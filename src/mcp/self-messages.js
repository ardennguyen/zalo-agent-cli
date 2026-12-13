/**
 * The account's own messages, and which of them reach the agents.
 *
 * `mcp start` keeps every message the account sends itself away from the agents (the buffer that zalo_get_messages and
 * zalo_wait_for_message read, the notifier, the webhook): they are the owner's own words or the agent's own replies.
 * One exception, opt-in per account (`ownMyDocuments`, src/core/deploy-policy.js): the owner's messages in their own
 * My Documents, the self-chat, so that an owner can talk to an assistant there. Such a message is marked
 * `isSelf: true`, the name the listener and `listen`'s webhook already use.
 *
 * My Documents is the conversation whose id is the session's `loginInfo.send2me_id` (src/utils/my-documents.js); a
 * 1-1 whose id is the account's own uid can only be the same chat, so it counts too. Nothing else does: a message the
 * account sends to anyone else, from any device, stays out whatever the setting says.
 *
 * With the setting on, the agent's own replies in My Documents would come back to it as new messages and it could
 * answer itself without end. A zalo_send_message call is therefore tracked ({@link createAgentSends}): the ids its
 * reply names are remembered, and a My Documents message waits for every send still in flight before it is compared
 * with them, so an echo that arrives before the send's reply is still recognized.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readSealedJson, scopeOfDir, writeSealedJson } from "../core/keystore/index.js";

/** How long the ids of an agent's send are remembered: far longer than an echo ever takes. */
const AGENT_SEND_TTL_MS = 10 * 60_000;
/** The longest a My Documents message waits for the sends in flight (an upload can take a while). */
const IN_FLIGHT_WAIT_MS = 60_000;

/**
 * Whether a listener message is in the account's own My Documents.
 *
 * @param {{threadId?: unknown, type?: number}} msg - a listener message (`type` 0 for a 1-1)
 * @param {{ownId?: string|null, send2meId?: string|null}} ids
 * @returns {boolean}
 */
export function isMyDocumentsMessage(msg, { ownId = null, send2meId = null } = {}) {
    if (!msg || Number(msg.type) !== 0) return false;
    const threadId = String(msg.threadId ?? "");
    if (!threadId) return false;
    return (Boolean(send2meId) && threadId === String(send2meId)) || (Boolean(ownId) && threadId === String(ownId));
}

/**
 * What happens to a message the account sent itself: `"drop"` (the rule since the start), or `"agents"` for one in
 * its own My Documents while `ownMyDocuments` is on. A message from anyone else is `"pass"`: the usual filters decide.
 *
 * @param {{isSelf?: boolean, threadId?: unknown, type?: number}} msg - a listener message
 * @param {{enabled: boolean, ownId?: string|null, send2meId?: string|null}} opts
 * @returns {"pass"|"drop"|"agents"}
 */
export function selfMessageRoute(msg, { enabled, ownId = null, send2meId = null }) {
    if (!msg?.isSelf) return "pass";
    if (!enabled) return "drop";
    return isMyDocumentsMessage(msg, { ownId, send2meId }) ? "agents" : "drop";
}

/**
 * The ids a tool reply names (`msgId`, `cliMsgId`, and each split part's).
 *
 * @param {object} result - an MCP tool result (`{content: [{type: "text", text: "<json>"}]}`)
 * @returns {string[]}
 */
function idsOfToolResult(result) {
    if (!result || result.isError) return [];
    const ids = [];
    for (const c of result.content ?? []) {
        if (c?.type !== "text" || typeof c.text !== "string") continue;
        let body;
        try {
            body = JSON.parse(c.text);
        } catch {
            continue;
        }
        for (const m of [body, ...(Array.isArray(body?.parts) ? body.parts : [])]) {
            for (const v of [m?.msgId, m?.cliMsgId]) if (v !== undefined && v !== null && v !== "") ids.push(String(v));
        }
    }
    return ids;
}

/**
 * The agents' own sends, so that their echo in My Documents is not handed back to them as a new message.
 *
 * @param {{ttlMs?: number, maxWaitMs?: number, now?: () => number}} [opts]
 * @returns {{track: <T>(run: () => Promise<T>) => Promise<T>, remember: (ids: string[]) => void,
 *   wasSentByAgent: (msg: {msgId?: unknown, cliMsgId?: unknown}) => Promise<boolean>}}
 */
export function createAgentSends({ ttlMs = AGENT_SEND_TTL_MS, maxWaitMs = IN_FLIGHT_WAIT_MS, now = Date.now } = {}) {
    const seen = new Map(); // id -> when it is forgotten
    const inFlight = new Set();

    const prune = () => {
        const t = now();
        for (const [id, until] of seen) if (until <= t) seen.delete(id);
    };
    const remember = (ids) => {
        prune();
        const until = now() + ttlMs;
        for (const id of ids) seen.set(String(id), until);
    };

    return {
        remember,
        /**
         * Run one send tool call, and remember the ids its reply names before anyone waiting on it goes on.
         */
        async track(run) {
            let done;
            const settled = new Promise((resolve) => (done = resolve));
            inFlight.add(settled);
            try {
                const result = await run();
                remember(idsOfToolResult(result));
                return result;
            } finally {
                inFlight.delete(settled);
                done();
            }
        },
        /**
         * Whether a message is the echo of an agent's send: waits for the sends in flight first.
         */
        async wasSentByAgent(msg) {
            if (inFlight.size) {
                let timer;
                const timeout = new Promise((resolve) => {
                    timer = setTimeout(resolve, maxWaitMs);
                    timer.unref?.();
                });
                await Promise.race([Promise.all([...inFlight]), timeout]);
                clearTimeout(timer);
            }
            prune();
            return [msg?.msgId, msg?.cliMsgId].some((v) => v !== undefined && v !== null && seen.has(String(v)));
        },
    };
}

/**
 * The agents' view of the account's own message in its own My Documents: the normalized message marked
 * `isSelf: true`, or null when it is the echo of an agent's own send.
 *
 * @param {object} msg - the listener message
 * @param {object|null} info - its classification
 * @param {object} deps
 * @param {(msg: object, info: object|null) => object} deps.normalize - normalizeMessage (src/commands/mcp.js)
 * @param {ReturnType<typeof createAgentSends>|null} [deps.agentSends]
 * @returns {Promise<object|null>}
 */
export async function ownMyDocumentsView(msg, info, { normalize, agentSends = null }) {
    const normalized = normalize(msg, info);
    if (agentSends && (await agentSends.wasSentByAgent(normalized))) return null;
    return { ...normalized, isSelf: true };
}

/**
 * How long the client ids of the engine's own sends are remembered. An echo comes back in seconds, but a catch-up
 * after a drop or a restart replays what Zalo kept queued for days: an id forgotten by then would make the engine's
 * own message read as typed on a device (open work 3.11), so the record outlives Zalo's offline queue.
 */
export const ENGINE_ID_TTL_MS = 30 * 24 * 60 * 60_000;
const ENGINE_ID_MAX = 20_000;
/** The file the record is kept in across restarts (sealed, in the account folder). */
export const ENGINE_IDS_FILE = "engine-ids.json";
const ENGINE_IDS_SPEC = Object.freeze({ kind: "engine-ids", use: "boot" });
/**
 * After another process of the engine on this machine (a CLI `msg send` beside the daemon) reported a send, how long
 * the account's own messages with an id not known yet wait for such a report, and how long each waits: the report
 * leaves before the send's request does, so it nearly always comes first; this covers an echo that overtakes it.
 */
export const CLI_SEND_WINDOW_MS = 2 * 60_000;
export const CLI_SEND_WAIT_MS = 3000;

/**
 * The client ids the engine gave everything it sent (src/zalo/api.js `onClientId`): a message the account sent that
 * carries one of them was sent by the engine (an agent's tool call, a notice, a staff relay), whatever tool or path
 * sent it. Ids another process of the engine on this machine reports (a CLI `msg send` beside the daemon, `/routing`
 * `ownSent`) count the same. Kept sealed in the account folder (`accountDir`), so a restart forgets none.
 *
 * @param {{now?: () => number, ttlMs?: number, max?: number, accountDir?: string|null, writeDelayMs?: number,
 *   cliWindowMs?: number, log?: (line: string) => void}} [o]
 * @returns {{note: (id: unknown) => void, has: (id: unknown) => boolean, noteOther: (ids: unknown) => number,
 *   expecting: () => boolean, waitFor: (ids: unknown[], ms: number) => Promise<boolean>, flush: () => void,
 *   size: () => number}}
 */
export function createEngineIds({
    now = Date.now,
    ttlMs = ENGINE_ID_TTL_MS,
    max = ENGINE_ID_MAX,
    accountDir = null,
    writeDelayMs = 2000,
    cliWindowMs = CLI_SEND_WINDOW_MS,
    log = () => {},
} = {}) {
    const ids = new Map(); // id -> until
    const waiters = new Set(); // {ids: Set<string>, done: (found: boolean) => void}
    const file = accountDir ? join(accountDir, ENGINE_IDS_FILE) : null;
    let otherUntil = 0;
    if (file && existsSync(file)) {
        try {
            const doc = readSealedJson(file, scopeOfDir(accountDir), ENGINE_IDS_SPEC);
            const t = now();
            for (const entry of Array.isArray(doc?.ids) ? doc.ids : []) {
                const [id, until] = Array.isArray(entry) ? entry : [];
                if (typeof id === "string" && Number.isFinite(until) && until > t) ids.set(id, until);
            }
        } catch (e) {
            log(`[mcp] ${ENGINE_IDS_FILE} cannot be read (${e.message}); starting a new one`);
        }
    }
    let timer = null;
    const persist = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!file) return;
        try {
            if (!existsSync(accountDir)) mkdirSync(accountDir, { recursive: true });
            const t = now();
            for (const [id, until] of ids) if (until <= t) ids.delete(id);
            writeSealedJson(file, scopeOfDir(accountDir), ENGINE_IDS_SPEC, { v: 1, ids: [...ids] });
        } catch (e) {
            log(`[mcp] ${ENGINE_IDS_FILE} not written: ${e.message}`);
        }
    };
    const add = (id) => {
        if (id === undefined || id === null || id === "") return false;
        const key = String(id);
        if (key.length > 64) return false;
        ids.delete(key);
        ids.set(key, now() + ttlMs);
        while (ids.size > max) ids.delete(ids.keys().next().value);
        for (const w of [...waiters]) if (w.ids.has(key)) w.done(true);
        if (file && !timer) {
            timer = setTimeout(persist, writeDelayMs);
            timer.unref?.();
        }
        return true;
    };
    const has = (id) => {
        if (id === undefined || id === null || id === "") return false;
        const until = ids.get(String(id));
        if (!until) return false;
        if (until <= now()) {
            ids.delete(String(id));
            return false;
        }
        return true;
    };
    return {
        note(id) {
            add(id);
        },
        /**
         * Ids another process of the engine sent with (a CLI `msg send` beside the daemon). From now on, for
         * {@link CLI_SEND_WINDOW_MS}, the account's own messages with an id not known yet wait a moment for such a
         * report. Returns how many ids were taken.
         * @param {unknown} list
         * @returns {number}
         */
        noteOther(list) {
            otherUntil = now() + cliWindowMs;
            return (Array.isArray(list) ? list : [list]).slice(0, 100).filter((id) => add(id)).length;
        },
        /** Whether another process reported a send lately, so an id not known yet may still be reported. */
        expecting() {
            return now() < otherUntil;
        },
        has,
        /**
         * Resolves true as soon as one of these ids is noted, false after `ms`.
         * @param {unknown[]} list
         * @param {number} ms
         * @returns {Promise<boolean>}
         */
        waitFor(list, ms) {
            const want = new Set(list.filter((v) => v !== undefined && v !== null && v !== "").map(String));
            if (!want.size) return Promise.resolve(false);
            if ([...want].some((id) => has(id))) return Promise.resolve(true);
            return new Promise((resolve) => {
                const w = { ids: want };
                // Kept referenced: the wait is short (CLI_SEND_WAIT_MS) and its answer is awaited.
                const t = setTimeout(() => w.done(false), ms);
                w.done = (found) => {
                    waiters.delete(w);
                    clearTimeout(t);
                    resolve(found);
                };
                waiters.add(w);
            });
        },
        flush: persist,
        size: () => ids.size,
    };
}

/**
 * Where one of the account's own messages came from (the own-message flag, `sentFrom` on the message): `"engine"`
 * when the engine sent it (an agent through a tool, the router's notices, a staff relay, or another process of the
 * engine on this machine that reported its send: its client id is in {@link createEngineIds}, or a tool reply or the
 * sentBy record named it), else `"device"`: the owner typed it in a Zalo app on his phone, PC or web. Only a `device`
 * message can call a responder or approve anything as the owner.
 *
 * A message with an id not known yet waits for a report (`waitMs`) only while another process of the engine has
 * reported sends lately; otherwise nothing waits. Not told apart: a program other than this engine sending with the
 * account's login reports nothing, and Zalo's echo of its message is the same as one typed on a device.
 *
 * @param {{msgId?: unknown, cliMsgId?: unknown}} msg - the normalized own message
 * @param {object} deps
 * @param {ReturnType<typeof createAgentSends>|null} [deps.agentSends]
 * @param {ReturnType<typeof createEngineIds>|null} [deps.engineIds]
 * @param {{lookup: (q: {msgId: string}) => object|null}|null} [deps.sentBy]
 * @param {number} [deps.waitMs] - how long an id not known yet waits for another process's report
 * @returns {Promise<"engine"|"device">}
 */
export async function ownMessageOrigin(
    msg,
    { agentSends = null, engineIds = null, sentBy = null, waitMs = CLI_SEND_WAIT_MS } = {},
) {
    if (engineIds && (engineIds.has(msg?.cliMsgId) || engineIds.has(msg?.msgId))) return "engine";
    if (agentSends && (await agentSends.wasSentByAgent(msg))) return "engine";
    for (const id of [msg?.msgId, msg?.cliMsgId])
        if (id !== undefined && id !== null && id !== "" && sentBy?.lookup?.({ msgId: String(id) })) return "engine";
    if (engineIds?.expecting?.() && (await engineIds.waitFor([msg?.cliMsgId, msg?.msgId], waitMs))) return "engine";
    return "device";
}
