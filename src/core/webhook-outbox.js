/**
 * Durable webhook delivery: an on-disk outbox and the dispatcher that drains it.
 *
 * `mcp start -w` and `listen -w` used to POST once, with a 5 second timeout, and forget: a receiver
 * that was down, restarting or slow lost that message with nothing to show for it. Both now write
 * the event here first, then deliver from this queue, so a receiver outage becomes a backlog that is
 * visible (`mcp webhook status`, /health, /metrics) and drains by itself when the receiver returns.
 *
 * Guarantees, and what they are not:
 *  - **At least once.** A row is deleted only after a 2xx. A crash between the receiver's reply and
 *    the delete re-sends it, so a receiver de-duplicates on the event's message id.
 *  - **In order, live first.** Two lanes: live events, and recovered ones (a message a self-heal or gap
 *    recovery brought back after a drop, flagged `recovered: true` with its original `timestamp`). The
 *    recovered lane is drained only while the live lane is empty, so a backlog of thousands of old
 *    messages never holds a new one back. Within a lane rows go out oldest first, and the head's retry
 *    backoff holds the whole queue, so a later message never overtakes an earlier one of its lane. A
 *    payload the receiver rejects for being malformed (400, 413, 422) is dead-lettered instead, or one
 *    poison event would block everything behind it. Both lanes are on disk: a restart keeps them.
 *  - **Bounded.** A row older than `maxAgeMs` is dead-lettered (kept, never silently dropped) so a
 *    receiver that never returns cannot grow the file without end unnoticed.
 *  - Not exactly once, and not shared between processes: one daemon per account owns the dispatcher.
 *
 * The file is `accounts/<ownId>/webhook-outbox.db`, separate from `zalo.db`: it holds no message rows
 * (AGENTS.md section 13 limits those to three writers) and a damaged outbox can be deleted without
 * touching the cache.
 *
 * At rest it is encrypted like `zalo.db` (SQLCipher v4, src/core/sqlite.js) under its own subkey of the account's data
 * key (purpose `outbox`): the queued bodies are message content. A 2.x plaintext outbox is migrated by the first
 * writer: one with nothing queued or dead-lettered is simply removed and recreated encrypted (it holds only counters),
 * one with rows is copied, encrypted and verified like the database. A read-only opener (`mcp webhook status`) never
 * migrates: it fails closed with the reason.
 */

import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { KeystoreError } from "./keystore/container.js";
import { assertLeaseCurrent, leaseLost } from "./fleet-lease.js";
import { checkLock } from "./lock.js";
import { Database, dbFileState, migratePlaintextDatabase, openDatabase, shredFile } from "./sqlite.js";

export const OUTBOX_FILE = "webhook-outbox.db";
const DAY_MS = 24 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 1000;
/**
 * The longest wait between two tries at a receiver that is down. It bounds how late a backlog starts draining once
 * the receiver is back, so it stays short: one small POST per account every half minute is nothing to a receiver, and
 * a 5 minute cap held a backlog for up to 5 more minutes after every restart of the receiver.
 */
export const BACKOFF_CAP_MS = 30 * 1000;
/** Why a row left the queue at the end of its retention window (`expireOlderThan`); `requeueExpired` finds it by this. */
const EXPIRED_ERROR = "expired: not delivered within the retention window";
/** The events `requeueExpired` brings back: messages and recalls. An old notice (a quota, a session) is of no use late. */
const RESENT_EVENTS = new Set(["message", "undo"]);
/** A receiver saying "this payload is malformed" will say it again; retrying only blocks the queue. */
const PAYLOAD_REJECTED = new Set([400, 413, 422]);

/**
 * @param {string} accountDir - `accounts/<ownId>`
 * @returns {string}
 */
export function outboxPath(accountDir) {
    return join(accountDir, OUTBOX_FILE);
}

/**
 * Sign a webhook body the way every webhook sender here does: `Authorization: Bearer <secret>` and
 * `X-Zalo-Signature: sha256=<hex HMAC of the exact bytes sent>`.
 *
 * @param {string} body
 * @param {string|null} secret
 * @returns {Record<string, string>}
 */
export function webhookHeaders(body, secret) {
    const headers = { "Content-Type": "application/json" };
    if (typeof secret === "string" && secret.trim()) {
        const s = secret.trim();
        headers["Authorization"] = `Bearer ${s}`;
        headers["X-Zalo-Signature"] = `sha256=${createHmac("sha256", s).update(body).digest("hex")}`;
    }
    return headers;
}

/** The data-key purpose the outbox is encrypted under. */
export const OUTBOX_PURPOSE = "outbox";

/**
 * Encrypt a plaintext (2.x) outbox in place. Nothing queued and nothing dead-lettered: the file holds only counters,
 * so it is shredded and removed (the next open recreates it encrypted). Otherwise it is migrated like the message
 * database (copy, `PRAGMA rekey`, verify, swap, shred). Idempotent: an absent or encrypted outbox is left alone.
 *
 * @param {string} file - `accounts/<ownId>/webhook-outbox.db`
 * @param {{log?: (line: string) => void, hooks?: object}} [opts]
 * @returns {"absent"|"already-encrypted"|"recreated"|"encrypted"}
 * @throws {import("./keystore/container.js").KeystoreError} `IN_USE`, `NO_SPACE`, and the key layer's codes
 */
export function migratePlaintextOutbox(file, { log = (l) => console.error(l), hooks } = {}) {
    const state = dbFileState(file);
    if (state === "absent" || state === "empty") return "absent";
    if (state !== "plaintext") return "already-encrypted";
    let rows = 0;
    const plain = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
    try {
        const has = plain.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outbox'").get();
        if (has) rows = plain.prepare("SELECT count(*) AS n FROM outbox WHERE status IN ('pending', 'dead')").get().n;
    } finally {
        plain.close();
    }
    if (rows === 0) {
        const holder = checkLock(dirname(file));
        if (holder.locked && holder.pid !== process.pid) {
            throw new KeystoreError(
                `${file} is still plaintext and must be encrypted, but process ${holder.pid} holds this account ` +
                    "(daemon.lock): stop it (an older version cannot read the encrypted outbox), then run again",
                "IN_USE",
            );
        }
        // Only counters: nothing worth a verified copy. A writer still in WAL has nothing queued either.
        shredFile(file);
        for (const s of ["-wal", "-shm", "-journal"]) rmSync(file + s, { force: true });
        log(`[outbox] ${file} held nothing queued: removed, it is recreated encrypted`);
        return "recreated";
    }
    const res = migratePlaintextDatabase(file, { purpose: OUTBOX_PURPOSE, log, ...(hooks ? { hooks } : {}) });
    return res.migrated ? "encrypted" : "already-encrypted";
}

/**
 * Open (creating if needed) the outbox of one account.
 *
 * @param {string} accountDir - `accounts/<ownId>`
 * @param {{ now?: () => number, readonly?: boolean, log?: (line: string) => void }} [options] - `readonly` for
 *   status commands: never creates or migrates the file (a plaintext one is `KeystoreError` `PLAINTEXT`)
 * @returns {object} Outbox handle
 * @throws {import("./keystore/container.js").KeystoreError} when the outbox's key cannot be had (fail closed)
 */
export function openOutbox(accountDir, { now = Date.now, readonly = false, log } = {}) {
    if (!readonly) {
        mkdirSync(accountDir, { recursive: true });
        migratePlaintextOutbox(outboxPath(accountDir), log ? { log } : {});
    }
    const db = openDatabase(outboxPath(accountDir), { purpose: OUTBOX_PURPOSE, readonly, ...(log ? { log } : {}) });
    db.pragma("busy_timeout = 5000");
    if (!readonly) {
        db.exec(`
            CREATE TABLE IF NOT EXISTS outbox (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                event_key TEXT UNIQUE,
                body TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'pending',
                last_error TEXT,
                last_attempt_at INTEGER,
                dead_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS outbox_status_seq ON outbox (status, seq);
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
        `);
        // The lane (0 live, 1 recovered): an outbox made before lanes gets the column, its rows live.
        const cols = db.prepare("PRAGMA table_info(outbox)").all();
        if (!cols.some((c) => c.name === "lane"))
            db.exec("ALTER TABLE outbox ADD COLUMN lane INTEGER NOT NULL DEFAULT 0");
    }
    const hasLane = db
        .prepare("PRAGMA table_info(outbox)")
        .all()
        .some((c) => c.name === "lane");

    const stmt = (sql) => db.prepare(sql);
    const insert = readonly
        ? null
        : stmt("INSERT OR IGNORE INTO outbox (event_key, body, created_at, lane) VALUES (?, ?, ?, ?)");
    const getMeta = stmt("SELECT value FROM meta WHERE key = ?");
    const setMeta = readonly
        ? null
        : stmt("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    const meta = (key) => getMeta.get(key)?.value ?? null;
    const inList = (seqs) => seqs.map(() => "?").join(",");

    return {
        path: outboxPath(accountDir),

        /**
         * Persist one event before anything tries to send it.
         * @param {string|null} eventKey - Dedupes while the event is still queued; null never dedupes
         * @param {string} body - The exact JSON text a receiver will be sent
         * @param {{ recovered?: boolean }} [o] - `recovered`: the recovered lane, drained only while no live event waits
         * @returns {{ queued: boolean, seq: number|null }} `queued: false` when the same key is already waiting
         */
        enqueue(eventKey, body, { recovered = false } = {}) {
            // Leased mode: a holder whose pool lease ended writes nothing more into the shared folder.
            assertLeaseCurrent();
            const r = insert.run(eventKey ?? null, body, now(), recovered ? 1 : 0);
            return r.changes ? { queued: true, seq: Number(r.lastInsertRowid) } : { queued: false, seq: null };
        },

        /**
         * The next rows to send: the oldest live ones, and only when none is left the oldest recovered ones (a POST
         * never mixes the lanes).
         * @param {number} limit
         * @returns {Array<{seq:number,body:string,created_at:number,attempts:number}>} Oldest pending rows
         */
        head(limit) {
            const n = Math.max(1, limit);
            if (!hasLane)
                return stmt(
                    "SELECT seq, body, created_at, attempts FROM outbox WHERE status = 'pending' ORDER BY seq LIMIT ?",
                ).all(n);
            const live = stmt(
                "SELECT seq, body, created_at, attempts FROM outbox WHERE status = 'pending' AND lane = 0 ORDER BY seq LIMIT ?",
            ).all(n);
            if (live.length) return live;
            return stmt(
                "SELECT seq, body, created_at, attempts FROM outbox WHERE status = 'pending' AND lane = 1 ORDER BY seq LIMIT ?",
            ).all(n);
        },

        /** @param {number[]} seqs */
        markDelivered(seqs) {
            if (!seqs.length) return;
            db.transaction(() => {
                db.prepare(`DELETE FROM outbox WHERE seq IN (${inList(seqs)})`).run(...seqs);
                const total = Number(meta("delivered_total") || 0) + seqs.length;
                setMeta.run("delivered_total", String(total));
                setMeta.run("last_success_at", String(now()));
                setMeta.run("last_error", "");
            })();
        },

        /**
         * @param {number[]} seqs
         * @param {{ error: string, status?: number|null }} failure
         */
        markFailed(seqs, { error, status = null }) {
            if (!seqs.length) return;
            db.transaction(() => {
                db.prepare(
                    `UPDATE outbox SET attempts = attempts + 1, last_error = ?, last_attempt_at = ? WHERE status = 'pending' AND seq IN (${inList(seqs)})`,
                ).run(error, now(), ...seqs);
                setMeta.run("last_error", error);
                setMeta.run("last_error_at", String(now()));
                setMeta.run("last_status", status === null ? "" : String(status));
            })();
        },

        /**
         * Park rows that will not be retried on their own. They stay until `retryDead` or `purgeDead`.
         * @param {number[]} seqs
         * @param {string} reason
         */
        markDead(seqs, reason) {
            if (!seqs.length) return;
            db.prepare(
                `UPDATE outbox SET status = 'dead', last_error = ?, dead_at = ? WHERE seq IN (${inList(seqs)})`,
            ).run(reason, now(), ...seqs);
        },

        /**
         * Dead-letter every pending row created before `cutoff`.
         * @param {number} cutoff - Epoch ms
         * @returns {number} Rows moved
         */
        expireOlderThan(cutoff) {
            const r = db
                .prepare(
                    "UPDATE outbox SET status = 'dead', last_error = ?, dead_at = ? WHERE status = 'pending' AND created_at < ?",
                )
                .run(EXPIRED_ERROR, now(), cutoff);
            return r.changes;
        },

        /**
         * Put back the messages and recalls that only the retention window took out of the queue (a receiver that was
         * away longer than `webhookMaxAge`), in their original order, with a fresh clock, in the recovered lane and
         * flagged `recovered: true`, so the receiver knows they are late and no live event waits behind them. Rows the
         * receiver refused stay dead: it would refuse them again.
         * @returns {number} Rows requeued
         */
        requeueExpired() {
            assertLeaseCurrent();
            const put = db.prepare(
                "UPDATE outbox SET status = 'pending', attempts = 0, created_at = ?, dead_at = NULL, last_error = NULL, lane = 1, body = ? WHERE seq = ? AND status = 'dead'",
            );
            return db.transaction(() => {
                let n = 0;
                const seqs = db
                    .prepare("SELECT seq FROM outbox WHERE status = 'dead' AND last_error = ? ORDER BY seq")
                    .all(EXPIRED_ERROR);
                const bodyOf = db.prepare("SELECT body FROM outbox WHERE seq = ?");
                for (const { seq } of seqs) {
                    let event;
                    try {
                        event = JSON.parse(bodyOf.get(seq).body);
                    } catch {
                        continue;
                    }
                    if (!RESENT_EVENTS.has(event?.event)) continue;
                    n += put.run(now(), JSON.stringify({ ...event, recovered: true }), seq).changes;
                }
                return n;
            })();
        },

        /**
         * Put dead rows back in the queue with a fresh clock, in their original order.
         * @param {{ seq?: number }} [filter]
         * @returns {number} Rows requeued
         */
        retryDead({ seq } = {}) {
            const r = seq
                ? db
                      .prepare(
                          "UPDATE outbox SET status = 'pending', attempts = 0, created_at = ?, dead_at = NULL WHERE status = 'dead' AND seq = ?",
                      )
                      .run(now(), seq)
                : db
                      .prepare(
                          "UPDATE outbox SET status = 'pending', attempts = 0, created_at = ?, dead_at = NULL WHERE status = 'dead'",
                      )
                      .run(now());
            return r.changes;
        },

        /**
         * Delete dead rows for good.
         * @param {{ seq?: number }} [filter]
         * @returns {number} Rows removed
         */
        purgeDead({ seq } = {}) {
            const r = seq
                ? db.prepare("DELETE FROM outbox WHERE status = 'dead' AND seq = ?").run(seq)
                : db.prepare("DELETE FROM outbox WHERE status = 'dead'").run();
            return r.changes;
        },

        /**
         * Delete the dead rows that died before `cutoff` (`retention.outboxDead`, src/core/storage-quota.js).
         * @param {number} cutoff - Epoch ms
         * @returns {number} Rows removed
         */
        purgeDeadBefore(cutoff) {
            return db
                .prepare("DELETE FROM outbox WHERE status = 'dead' AND COALESCE(dead_at, created_at) < ?")
                .run(Number(cutoff)).changes;
        },

        /**
         * @param {{ status?: 'pending'|'dead', limit?: number|null }} [filter] - no `limit` = every row
         * @returns {Array<object>} Rows, oldest first; `body` is the JSON text
         */
        list({ status, limit = null } = {}) {
            const where = status ? "WHERE status = ?" : "";
            const n = Number(limit) > 0 ? Math.floor(Number(limit)) : -1; // SQLite: LIMIT -1 = no limit
            const args = status ? [status, n] : [n];
            return stmt(
                `SELECT seq, status, attempts, created_at, last_attempt_at, last_error, dead_at, body FROM outbox ${where} ORDER BY seq LIMIT ?`,
            ).all(...args);
        },

        /**
         * @returns {{ pending:number, pendingRecovered:number, dead:number, oldestPendingAt:number|null, deliveredTotal:number, lastSuccessAt:number|null, lastError:string|null, lastErrorAt:number|null, lastStatus:number|null }}
         */
        stats() {
            const c = stmt("SELECT status, COUNT(*) AS n, MIN(created_at) AS oldest FROM outbox GROUP BY status").all();
            const by = Object.fromEntries(c.map((r) => [r.status, r]));
            const num = (k) => (meta(k) ? Number(meta(k)) : null);
            const recovered = hasLane
                ? stmt("SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending' AND lane = 1").get().n
                : 0;
            return {
                pending: by.pending?.n ?? 0,
                pendingRecovered: recovered,
                dead: by.dead?.n ?? 0,
                oldestPendingAt: by.pending?.oldest ?? null,
                deliveredTotal: Number(meta("delivered_total") || 0),
                lastSuccessAt: num("last_success_at"),
                lastError: meta("last_error") || null,
                lastErrorAt: num("last_error_at"),
                lastStatus: num("last_status"),
            };
        },

        close() {
            try {
                db.close();
            } catch {
                /* already closed */
            }
        },
    };
}

/**
 * Backoff for the Nth consecutive failed attempt: 1 s, 2 s, 4 s ... +/-20%, never more than 30 s
 * (`BACKOFF_CAP_MS`; at the cap the jitter only shortens the wait, 24-30 s).
 *
 * @param {number} attempts - Attempts so far (>= 1)
 * @param {() => number} [random]
 * @returns {number} Milliseconds
 */
export function backoffMs(attempts, random = Math.random) {
    const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
    return Math.min(BACKOFF_CAP_MS, Math.round(base * (0.8 + random() * 0.4)));
}

/**
 * Keep a URL's origin and path for status output; its query string can carry a token.
 * @param {string} url
 * @returns {string}
 */
export function describeWebhookUrl(url) {
    try {
        const u = new URL(url);
        return `${u.origin}${u.pathname}`;
    } catch {
        return "(invalid URL)";
    }
}

/**
 * Drain an outbox to one receiver.
 *
 * @param {object} options
 * @param {ReturnType<typeof openOutbox>} options.outbox
 * @param {string} options.url
 * @param {string|null|(() => string|null)} [options.secret] - or a function asked at every POST
 * @param {string} [options.accountId]
 * @param {number} [options.batchSize=1] - Events per POST. 1 sends each event exactly as before; more sends `{event:"batch", events:[...]}`
 * @param {number} [options.maxAgeMs] - A queued event older than this is dead-lettered
 * @param {number} [options.timeoutMs=10000]
 * @param {number} [options.batchWindowMs=250] - With batching on, how long a new event waits for company
 * @param {number} [options.pollMs=30000] - Look at the queue this often even when nothing was enqueued: rows another process put back (`mcp webhook retry`) have no one to wake the dispatcher
 * @param {(line: string) => void} [options.log]
 * @param {Function} [options.fetchFn]
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @returns {{ start: () => void, notify: () => void, stop: (o?: {graceMs?: number}) => Promise<void>, status: () => object, drain: () => Promise<void> }}
 */
export function createWebhookDispatcher({
    outbox,
    url,
    secret = null,
    accountId = null,
    batchSize = 1,
    maxAgeMs = DAY_MS,
    timeoutMs = 10_000,
    batchWindowMs = 250,
    pollMs = 30_000,
    log = () => {},
    fetchFn = fetch,
    now = Date.now,
    random = Math.random,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
}) {
    let size = Math.max(1, Math.floor(batchSize) || 1);
    let timer = null;
    let poller = null;
    let timerAt = 0;
    let running = null;
    let stopped = false;
    let aborter = null;
    let backoffUntil = 0;
    let failures = 0;
    let lastFailureLogAt = 0;
    let sentSinceRecovery = 0;
    // A function is asked at every POST: a secret rotated through the admin API signs the next delivery.
    const secretNow = () => (typeof secret === "function" ? secret() : secret);

    function schedule(delay) {
        if (stopped) return;
        const at = now() + delay;
        if (timer && timerAt <= at) return;
        if (timer) clearTimer(timer);
        timerAt = at;
        timer = setTimer(() => {
            timer = null;
            // A pump already draining picks up whatever was enqueued meanwhile on its next pass.
            if (running) return;
            running = pump().finally(() => {
                running = null;
            });
        }, delay);
        timer.unref?.();
    }

    /** One POST. Never throws. */
    async function post(rows) {
        const events = rows.map((r) => JSON.parse(r.body));
        const body =
            rows.length === 1
                ? rows[0].body
                : JSON.stringify({ event: "batch", accountId, count: rows.length, events });
        const headers = {
            ...webhookHeaders(body, secretNow()),
            "X-Zalo-Delivery": `${rows[0].seq}-${rows[rows.length - 1].seq}`,
            "X-Zalo-Attempt": String(Math.max(...rows.map((r) => r.attempts)) + 1),
        };
        aborter = new AbortController();
        const timeout = setTimer(() => aborter?.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
        timeout.unref?.();
        try {
            const res = await fetchFn(url, { method: "POST", headers, body, signal: aborter.signal });
            // The receiver's reply body is not read: draining it would let a slow body hold the queue.
            res.body?.cancel?.().catch?.(() => {});
            return res.status >= 200 && res.status < 300
                ? { ok: true, status: res.status }
                : { ok: false, status: res.status, error: `HTTP ${res.status}` };
        } catch (e) {
            const cause = aborter?.signal?.reason;
            return {
                ok: false,
                status: null,
                error: (cause?.message || e?.cause?.code || e?.message || String(e)).slice(0, 300),
            };
        } finally {
            clearTimer(timeout);
            aborter = null;
        }
    }

    function logFailure(error, queued, delay, attempt) {
        const t = now();
        if (failures > 1 && t - lastFailureLogAt < 60_000) return;
        lastFailureLogAt = t;
        log(
            `Webhook delivery failed (${error}); ${queued} queued, retrying in ${Math.round(delay / 1000)}s (attempt ${attempt})`,
        );
    }

    /** Send one event alone after a batch it was part of was refused as malformed. */
    async function sendEach(rows) {
        for (const row of rows) {
            const r = await post([row]);
            if (r.ok) {
                outbox.markDelivered([row.seq]);
                sentSinceRecovery++;
            } else if (r.status !== null && PAYLOAD_REJECTED.has(r.status)) {
                outbox.markDead([row.seq], `rejected by the receiver: ${r.error}`);
                log(`Webhook event ${row.seq} dead-lettered (${r.error}); see: zalo-agent mcp webhook list --dead`);
            } else {
                return r;
            }
        }
        return { ok: true };
    }

    async function pump() {
        // Leased mode: an engine whose pool lease ended delivers nothing more (the new holder does).
        if (stopped || leaseLost()) return;
        try {
            while (!stopped && !leaseLost()) {
                const expired = outbox.expireOlderThan(now() - maxAgeMs);
                if (expired)
                    log(
                        `${expired} undelivered webhook event(s) older than ${Math.round(maxAgeMs / 3600000)}h dead-lettered`,
                    );
                const rows = outbox.head(size);
                if (!rows.length) return;
                if (now() < backoffUntil) {
                    schedule(backoffUntil - now());
                    return;
                }
                let r = await post(rows);
                if (!r.ok && rows.length > 1 && r.status !== null && PAYLOAD_REJECTED.has(r.status))
                    r = await sendEach(rows);
                else if (r.ok) {
                    outbox.markDelivered(rows.map((x) => x.seq));
                    sentSinceRecovery += rows.length;
                } else if (r.status !== null && PAYLOAD_REJECTED.has(r.status)) {
                    outbox.markDead(
                        rows.map((x) => x.seq),
                        `rejected by the receiver: ${r.error}`,
                    );
                    log(
                        `Webhook event ${rows[0].seq} dead-lettered (${r.error}); see: zalo-agent mcp webhook list --dead`,
                    );
                    r = { ok: true };
                }
                if (stopped) return;
                if (r.ok) {
                    if (failures > 0) {
                        const left = outbox.stats().pending;
                        log(`Webhook receiver is back: ${sentSinceRecovery} delivered, ${left} still queued`);
                    }
                    failures = 0;
                    backoffUntil = 0;
                    if (outbox.stats().pending === 0) sentSinceRecovery = 0;
                    continue;
                }
                failures++;
                outbox.markFailed(
                    rows.map((x) => x.seq),
                    { error: r.error, status: r.status },
                );
                const attempt = Math.max(failures, ...rows.map((x) => x.attempts + 1));
                const delay = backoffMs(attempt, random);
                backoffUntil = now() + delay;
                logFailure(r.error, outbox.stats().pending, delay, attempt);
                schedule(delay);
                return;
            }
        } catch (e) {
            // A broken outbox must not take the daemon with it; try again shortly.
            log(`Webhook outbox error: ${e.message}`);
            schedule(30_000);
        }
    }

    return {
        /** Resume whatever a previous run left queued. */
        start() {
            const s = outbox.stats();
            if (s.pending || s.dead) {
                log(`Webhook outbox: ${s.pending} queued, ${s.dead} dead-lettered from before this start`);
            }
            schedule(0);
            if (!poller && pollMs > 0) {
                poller = setInterval(() => schedule(0), pollMs);
                poller.unref?.();
            }
        },
        /**
         * A live policy change (src/core/policy-store.js): a new receiver, batch size or max age, from the next POST on.
         * @param {{ url?: string, batchSize?: number, maxAgeMs?: number }} [o]
         */
        reconfigure(o = {}) {
            if (o.url) url = o.url;
            if (o.batchSize) size = Math.max(1, Math.floor(o.batchSize) || 1);
            if (o.maxAgeMs) maxAgeMs = o.maxAgeMs;
            schedule(0);
        },
        /** An event was just enqueued. */
        notify() {
            schedule(size > 1 ? batchWindowMs : 0);
        },
        /** Resolve once the queue is empty or delivery is waiting out a backoff (tests, shutdown). */
        async drain() {
            if (timer) {
                clearTimer(timer);
                timer = null;
            }
            if (running) await running;
            running = pump().finally(() => {
                running = null;
            });
            await running;
        },
        /**
         * @param {{ graceMs?: number }} [o] - How long an in-flight POST may finish before it is cut
         */
        async stop({ graceMs = 2000 } = {}) {
            stopped = true;
            if (poller) clearInterval(poller);
            poller = null;
            if (timer) clearTimer(timer);
            timer = null;
            if (!running) return;
            const cut = setTimer(() => aborter?.abort(new Error("shutdown")), graceMs);
            cut.unref?.();
            await running;
            clearTimer(cut);
        },
        status() {
            const s = outbox.stats();
            return {
                url: describeWebhookUrl(url),
                signed: Boolean(secretNow()),
                batchSize: size,
                ...s,
                consecutiveFailures: failures,
                nextAttemptAt: backoffUntil > now() ? backoffUntil : null,
                oldestPendingAgeMs: s.oldestPendingAt ? Math.max(0, now() - s.oldestPendingAt) : 0,
            };
        },
    };
}

/**
 * What `mcp start` and `listen` call: open the account's outbox, resume whatever an earlier run left
 * queued, and hand back the one function an event handler needs.
 *
 * @param {object} options
 * @param {string} options.accountDir
 * @param {string} options.accountId
 * @param {string} options.url
 * @param {string|null} [options.secret]
 * @param {number} [options.batchSize]
 * @param {number} [options.maxAgeMs]
 * @param {number} [options.pollMs]
 * @param {(line: string) => void} options.log
 * @returns {{ enqueue: (eventKey: string|null, payload: object) => void, status: () => object, stop: () => void }}
 */
export function startWebhookDelivery({
    accountDir,
    accountId,
    url,
    secret = null,
    batchSize = 1,
    maxAgeMs,
    pollMs,
    log,
}) {
    const outbox = openOutbox(accountDir);
    const dispatcher = createWebhookDispatcher({ outbox, url, secret, accountId, batchSize, maxAgeMs, pollMs, log });
    dispatcher.start();
    return {
        /**
         * Persist an event and wake the dispatcher. Never throws into the listener loop. A payload flagged
         * `recovered: true` (a message brought back after a drop) goes to the recovered lane, behind every live event.
         * @param {string|null} eventKey - Dedupes while queued; null for events with no stable id
         * @param {object} payload
         */
        enqueue(eventKey, payload) {
            try {
                const recovered = payload?.recovered === true;
                if (outbox.enqueue(eventKey, JSON.stringify(payload), { recovered }).queued) dispatcher.notify();
            } catch (e) {
                log(`Webhook event could not be queued: ${e.message}`);
            }
        },
        status: () => dispatcher.status(),
        /**
         * Send again the messages set aside because the receiver was away longer than the retention window
         * (`requeueExpired`); the receiver itself asks for them (`zalo_inbox` `resend`).
         * @returns {number} Events back in the queue
         */
        resendExpired() {
            const n = outbox.requeueExpired();
            if (n) {
                log(`Webhook: ${n} expired event(s) back in the queue, asked for by the receiver`);
                dispatcher.notify();
            }
            return n;
        },
        /** A live policy change: the receiver, batch size or max age (createWebhookDispatcher reconfigure). */
        reconfigure: (o) => dispatcher.reconfigure(o),
        /** Stop sending and release the file. Queued events stay for the next start. */
        stop() {
            dispatcher.stop({ graceMs: 0 }).finally(() => outbox.close());
        },
    };
}

/**
 * Delete an account's dead webhook deliveries older than `cutoff` (the retention purge). An account with no outbox
 * file has none, and none is created.
 *
 * @param {string} accountDir
 * @param {number} cutoff - Epoch ms
 * @returns {number} Rows removed
 */
export function purgeDeadDeliveries(accountDir, cutoff) {
    if (!existsSync(outboxPath(accountDir))) return 0;
    const outbox = openOutbox(accountDir);
    try {
        return outbox.purgeDeadBefore(cutoff);
    } finally {
        outbox.close();
    }
}
