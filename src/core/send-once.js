/**
 * A send that carries its caller's own id (`clientId`) goes out at most once: the same id again gives the first call's
 * answer, waits for it while it still runs, and sends nothing.
 *
 * The record is written before the request leaves, in the account's database, so it holds over a restart of the server.
 * It says from when on Zalo was asked for a message: a server stopped before that (a file was still going up) sent
 * nothing, and the same id may be tried again.
 * What it cannot know is whether Zalo took a request that got no answer (the connection broke, the server stopped). Then
 * the account's own message, once it is back from Zalo, settles it; until then a repeat is refused as SEND_UNSURE and
 * never sent.
 *
 * Kept for {@link SEND_ONCE_MS}, per account and caller ({@link sendKey}). Not covered: an id used again after that, the same words under
 * another id, and a power cut that loses the last moments of the database.
 */
import { createHash } from "node:crypto";
import { isBusyError } from "./busy-wait.js";
import { storeWhenFree, untilFree } from "./busy-writes.js";
import { dropSend, findMessageByClientId, getSend, isDbOpen, putSend, sweepSends } from "./db.js";
import { isRefusal } from "../zalo/errors.js";
import { watchClientIds } from "../zalo/send-watch.js";

/** How long an id is remembered. */
export const SEND_ONCE_MS = 24 * 60 * 60_000;
/** The shape of a caller's id. */
export const CLIENT_ID_SHAPE = /^[\w.:-]{1,40}$/;

/**
 * What a caller's id is filed under: whose it is, by a name that outlives the credential, so a try with a renewed API key
 * is the same send. An agent has its short name, an API key the name the owner gave it (keys of one name are one caller);
 * any other connection is its credential: an app chooses its own name, which proves nothing. Another caller's equal id is
 * another id: neither learns of the other's.
 *
 * @param {{credential: string, label?: string|null, agent?: {slug: string}|null, sub?: string|null}} who
 * @param {string} clientId
 * @returns {string}
 */
export function sendKey({ credential, label, agent, sub }, clientId) {
    const caller = agent
        ? ["agent", agent.slug]
        : label && String(credential).startsWith("apikey:")
          ? ["key", label]
          : ["connection", credential];
    return JSON.stringify([...caller, sub ?? null, clientId]);
}

/** What of a reply is kept: ids and kinds, never the words. */
const KEPT = ["success", "kind", "msgId", "cliMsgId", "threadId", "threadType", "splitInto", "parts", "sent"];

/** Objects with their keys in order, so that the same content always reads the same. */
const inOrder = (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v;
const hashOf = (content) =>
    createHash("sha256")
        .update(JSON.stringify(content ?? null, inOrder))
        .digest("hex");

/**
 * Records that wait for a database another process holds, by key: the newest state of each, null for one to be dropped.
 * They count as stored for this process; one that ends before they are leaves the record from before the send.
 */
const unsaved = new Map();
/** Where records go while no database is open: this process only. */
const inMemory = new Map();
const store = {
    get: (key) => {
        if (unsaved.has(key)) return unsaved.get(key);
        return isDbOpen() ? getSend(key) : (inMemory.get(key) ?? null);
    },
    /** On disk when it returns. */
    put: (key, rec) => {
        if (isDbOpen()) putSend(key, rec);
        else inMemory.set(key, { ...rec });
        unsaved.delete(key);
    },
    drop: (key) => (isDbOpen() ? dropSend(key) : inMemory.delete(key)),
    sweep: (before) => {
        if (isDbOpen()) return sweepSends(before);
        for (const [k, r] of inMemory) if (r.at < before) inMemory.delete(k);
    },
};

/** How long a send waits for a database another process holds, before it is refused (nothing was sent then). */
const FREE_WAIT_MS = 5000;
/**
 * What a send that Zalo was asked for leaves in its record (null: no record), stored as soon as the database is free. Only
 * for what can no longer send a message twice: that it was asked for is written before it is.
 */
function later(key, rec) {
    unsaved.set(key, rec && { ...rec });
    storeWhenFree(
        "a send's record",
        () => {
            // Written meanwhile, by a newer send with the id or an entry before this one.
            if (!unsaved.has(key)) return;
            const newest = unsaved.get(key);
            if (newest) store.put(key, newest);
            else store.drop(key);
            unsaved.delete(key);
        },
        { always: true },
    );
}

const NOT_RECORDED =
    "SEND_NOT_STARTED: the message database is in use by another process, and a message with a `clientId` is sent only " +
    "once that is recorded. Nothing was sent: try again with the same `clientId`.";

/** The same when not even the earlier record could be read: whether an earlier call sent it is not known. */
const NOT_READ =
    "SEND_NOT_STARTED: the message database is in use by another process, so it cannot be told whether this `clientId` was " +
    "sent before. This call sent nothing: try again with the same `clientId`.";

/** A record that must be on disk before the send goes on; the send ends here when it cannot be written. */
function putNow(key, rec) {
    try {
        store.put(key, rec);
    } catch (e) {
        throw isBusyError(e) ? Object.assign(new Error(NOT_RECORDED), { code: "SEND_NOT_STARTED", cause: e }) : e;
    }
}

/** Sends still running in this process: key -> their answer. */
const running = new Map();

/**
 * Whether nothing of a failed send went out: no request left, or Zalo itself said no. A failure while files were still
 * going up says so (`partial.began` false).
 */
function wentNowhere(e, out, rec, asked = null) {
    if (out > 0 || e?.partial?.attachment?.length || e?.partial?.message) return false;
    if (asked !== null) return !asked;
    if (e?.partial?.began === false) return true;
    return !rec.asked || isRefusal(e);
}

/**
 * A caller's id for one send, and what the send says of itself while it runs.
 *
 * @typedef {object} Attempt
 * @property {boolean} accepted - an earlier call with the id and the same message was let through here, and the server
 *   stopped before Zalo was asked
 * @property {(n: number) => void} expects - how many messages the send makes, when that is known
 * @property {() => void} asks - a message may reach Zalo from here on, from a sender without client ids (a Zalo Bot's)
 * @property {(e: unknown, out?: number, asked?: boolean|null) => void} failed - it threw, after `out` of its messages were
 *   out; `asked`: whether the one that failed may have reached Zalo, from a sender that knows (a Zalo Bot's)
 */

/**
 * Run a send once for its id.
 *
 * @template R
 * @param {{key: string, threadId: string, content?: unknown}} id - `key`: the caller and its id; `content`: all that makes
 *   the message what it is (its words, files, quote), so that the id of another message is told from a repeat
 * @param {(attempt: Attempt) => Promise<R>} send
 * @param {{read: (r: R) => {ok: boolean, body: object|null, error: string|null, data?: object|null},
 *   repeat: (body: object) => R, refuse: (message: string, data?: object|null) => R, now?: () => number}} as - how the tool's replies are read and made
 * @returns {Promise<R>}
 */
export async function sendOnce({ key, threadId, content }, send, { read, repeat, refuse, now = Date.now }) {
    const hash = hashOf(content);
    const mine = (r) => r.threadId === String(threadId) && r.content === hash;
    const other = () =>
        refuse(
            "CLIENT_ID_USED: this `clientId` belongs to another message; give each message its own. Nothing was sent.",
        );
    let accepted = false;
    /** The recorded answer of an earlier send with the id; null when there is none (or it never left). */
    const earlier = () => {
        const before = store.get(key);
        if (!before || before.at < now() - SEND_ONCE_MS) return null;
        if (!mine(before)) return { reply: other() };
        if (before.state === "done") return { reply: repeat({ ...before.reply, repeated: true }) };
        if (before.state === "failed") return { reply: refuse(before.reply.error, before.reply.data) };
        if (before.asked) return { reply: settle(key, before, { repeat, refuse }) };
        accepted = true;
        return null;
    };
    // Read first: a held database can still be read, and a message that went out is never answered "nothing was sent".
    for (let free = false; ; free = true) {
        for (let live; (live = running.get(key));) {
            if (!mine(live)) return other();
            await live.done;
        }
        let known = null;
        let unread = false;
        try {
            known = earlier();
        } catch (e) {
            if (!isBusyError(e)) throw e;
            unread = true;
        }
        if (known) return known.reply;
        // Nothing is awaited from the look at `running` to the entry made in it below: of two calls one sends.
        if (free && !unread) break;
        // Only a new record needs the file. Not for what others wait to store: it has nothing to do with it. Another call
        // with the id may come meanwhile, so all is looked at again.
        if (free || !(await untilFree({ maxMs: FREE_WAIT_MS, others: false })))
            return refuse(unread ? NOT_READ : NOT_RECORDED);
    }
    try {
        store.sweep(now() - SEND_ONCE_MS);
    } catch (e) {
        if (!isBusyError(e)) throw e; // swept by a later send
    }
    const rec = {
        threadId: String(threadId),
        content: hash,
        state: "unsure",
        asked: false,
        ids: [],
        expected: null,
        reply: null,
        at: now(),
    };
    let end;
    running.set(key, { ...rec, done: new Promise((r) => (end = r)) });
    try {
        putNow(key, rec);
        let failure = null;
        const attempt = {
            accepted,
            expects: (n) => (rec.expected = n),
            asks: () => {
                if (rec.asked) return;
                putNow(key, { ...rec, asked: true });
                rec.asked = true;
            },
            failed: (e, out = 0, asked = null) => (failure = { e, out, asked }),
        };
        const note = (clientId, { left = false } = {}) => {
            const ids = [...new Set([...rec.ids, String(clientId)])];
            // Before the first request: a process that ends right after it must not send the message again. The ids of
            // further parts only help to find them. What left already is noted, never refused.
            if (rec.asked || left) later(key, { ...rec, ids, asked: true });
            else putNow(key, { ...rec, ids, asked: true });
            Object.assign(rec, { ids, asked: true });
        };
        let answer;
        try {
            answer = await watchClientIds(note, () => send(attempt));
        } catch (e) {
            if (wentNowhere(e, 0, rec)) later(key, null);
            throw e;
        }
        const { ok, body, error, data } = read(answer);
        if (ok) {
            const reply = Object.fromEntries(KEPT.filter((k) => body?.[k] !== undefined).map((k) => [k, body[k]]));
            later(key, { ...rec, state: "done", reply });
        } else if (!failure || wentNowhere(failure.e, failure.out, rec, failure.asked)) {
            // Nothing went out: the same id may be tried again.
            later(key, null);
        } else if (failure.out > 0 || failure.e?.partial?.attachment?.length) {
            later(key, { ...rec, state: "failed", reply: { error, data: data ?? null } });
        }
        return answer;
    } finally {
        running.delete(key);
        end();
    }
}

/** A send nobody answered: out when all its messages came back from Zalo, else not known. */
function settle(key, rec, { repeat, refuse }) {
    const back = rec.ids
        .map((clientId) => ({ clientId, row: isDbOpen() ? findMessageByClientId(clientId, rec.threadId) : null }))
        .filter((m) => m.row?.msgId)
        .map((m) => ({ msgId: String(m.row.msgId), cliMsgId: m.clientId }));
    if (rec.expected && back.length >= rec.expected) {
        const reply = { success: true, ...back[0], ...(back.length > 1 && { splitInto: back.length, parts: back }) };
        later(key, { ...rec, state: "done", reply });
        return repeat({ ...reply, repeated: true });
    }
    const seen = back.length ? ` Of it, ${back.map((b) => b.msgId).join(", ")} is there.` : "";
    const why =
        "SEND_UNSURE: this message was given to Zalo, which did not say whether it took it, so it is not sent again." +
        `${seen} Look in the conversation; if it is not there, send it as a new message (another \`clientId\`).`;
    // As the failed send itself says it (src/mcp/mcp-tools.js).
    const text = back.length > 0 && rec.expected ? "part" : false;
    return refuse(why, {
        error: why,
        wentOut: { text, files: [], unsure: true, ...(back.length > 0 && { parts: back }) },
    });
}
