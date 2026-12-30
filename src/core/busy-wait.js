/**
 * How long a daemon's own thread waits for a database that somebody else holds.
 *
 * SQLite waits for a lock inside the call: the thread, and with it the event loop (the socket's ping, the health
 * route, a lease's renewal), stands still for the connection's `busy_timeout`. One wait of a few seconds is fine; one
 * after another for as long as another process holds the file is a frozen daemon. In a rollback journal (network
 * filesystems, src/core/sqlite.js `journalModeFor`) a single long reader is enough: no commit goes in while it reads.
 *
 * So the first write that finds the database held waits up to {@link DAEMON_WRITE_WAIT_MS}. From then on, until a write
 * goes in again, writes are refused at once with the same `SQLITE_BUSY`, but for one short try
 * ({@link PROBE_WAIT_MS}) every {@link PROBE_EVERY_MS}. Whoever must not lose a write keeps it and stores it later
 * (./busy-writes.js). Reads are not touched.
 *
 * With a write-ahead log (a local disk) none of this is on: no reader keeps a writer out there, and another writer lets
 * go within the usual wait, so a write waits as long as it always did.
 */
import { performance } from "node:perf_hooks";
import { noteStatement, noteTime, noteTransaction } from "./loop-work.js";

/** The first wait of a daemon's write, and the longest its loop stands still for a held database at a stretch. */
export const DAEMON_WRITE_WAIT_MS = 2000;
/** While the database is held: how long one try waits, and how long after it the next one may start. */
export const PROBE_WAIT_MS = 50;
export const PROBE_EVERY_MS = 250;

/**
 * Whether an error says that another connection held the database for longer than the write waited.
 *
 * @param {any} e
 * @returns {boolean}
 */
export const isBusyError = (e) => /^SQLITE_BUSY/.test(e?.code ?? "");

/** The storage did not take the write: the disk is full, the file cannot be written or reached. It may take it later. */
const isStorageError = (e) => /^SQLITE_(FULL|IOERR|READONLY|CANTOPEN|NOMEM|PROTOCOL)/.test(e?.code ?? "");
/** The database itself is damaged: trying again does not help. */
const isDamage = (e) => /^SQLITE_(CORRUPT|NOTADB)/.test(e?.code ?? "");

/**
 * Whether a write failed for a reason that may pass (a held database, a full disk, a storage that is away), so that it
 * can be stored later and must not be taken for handled.
 *
 * @param {any} e
 * @returns {boolean}
 */
export const mayPass = (e) => isBusyError(e) || isStorageError(e);

/** Busy for another reason than a held file: the transaction read an older state of a write-ahead log. */
const isStaleRead = (e) => e?.code === "SQLITE_BUSY_SNAPSHOT";

/** The error of a write that was refused without asking SQLite. */
function heldError() {
    return Object.assign(new Error("database is locked"), { name: "SqliteError", code: "SQLITE_BUSY" });
}

/**
 * Put the short waits into a connection: every later `prepare().run()` (and a `get`/`all` that writes), `exec` and
 * `transaction` goes through them once `limit()` was called; before that nothing changes.
 *
 * @param {import("better-sqlite3-multiple-ciphers").Database} db - before its first statement is prepared
 * @param {{now?: () => number}} [o]
 * @returns {{limit: (waitMs?: number) => void, held: () => boolean, free: () => boolean, read: <T>(fn: () => T) => T,
 *   faults: () => {count: number, damaged: boolean}}} `held`: the last write was
 *   refused, and none went in since; `free`: whether a write goes in now. Found held, it is a short try, and none at all
 *   right after the last one, limited or not; `faults`: how many writes the storage refused, also those whose error a
 *   caller caught, and whether the last said that the file is damaged; `read`: run a synchronous piece of reading in one
 *   transaction, so it takes the file's lock once and not once per statement (db.js `readTogether`)
 *
 * Every statement is counted for a stall's log line (./loop-work.js).
 */
export function installBusyWaits(db, { now = Date.now } = {}) {
    let waitMs = 0; // 0: not limited
    let held = false;
    let nextTry = 0;
    const prepare = db.prepare;
    const exec = db.exec;
    const transaction = db.transaction;
    let changes = null;
    const changed = () => (changes ??= prepare.call(db, "SELECT total_changes()").pluck()).get();
    const setTimeoutMs = (ms) => db.pragma(`busy_timeout = ${ms}`);

    /** Keep in mind that the file was found held; whether the error said that. */
    const note = (e) => {
        if (!isBusyError(e) || isStaleRead(e)) return false;
        held = true;
        nextTry = now() + PROBE_EVERY_MS;
        return true;
    };

    const faults = { count: 0, damaged: false };
    /** Run a write, and count a refusal of the storage. */
    const counted = (fn) => {
        try {
            return fn();
        } catch (e) {
            if (isStorageError(e) || isDamage(e)) {
                faults.count++;
                faults.damaged = isDamage(e);
            }
            throw e;
        }
    };

    let reading = false;
    /** The walks over rows (`iterate`) begun inside a {@link read} and not at their end. */
    const walks = new Set();
    /**
     * End a {@link read}'s transaction before a write in it; a storage error may have ended it already. It throws while a
     * walk is open, where no write is possible either: the transaction then stays the read's, which ends it.
     */
    const endRead = () => {
        if (db.inTransaction) exec.call(db, "COMMIT");
        reading = false;
    };
    /** Leave no transaction behind, whatever `fn` did: the next write would be part of it, and never be stored. */
    const closeRead = () => {
        for (const walk of [...walks]) {
            try {
                walk.return?.();
            } catch {
                /* the transaction's end says whether it still stands in the way */
            }
        }
        walks.clear();
        try {
            endRead();
        } catch {
            // Nothing was written in it, so nothing is lost with it.
            if (db.inTransaction) exec.call(db, "ROLLBACK");
            reading = false;
        }
    };
    const read = (fn) => {
        if (db.inTransaction) return fn();
        try {
            exec.call(db, "BEGIN");
        } catch {
            return fn(); // inside a walk over rows still open: nothing can begin there, and each read stands alone
        }
        reading = true;
        noteTransaction();
        try {
            return fn();
        } finally {
            if (reading) closeRead();
        }
    };

    /** Run one write: a statement of its own, or a whole transaction (`exclusive`: it had to have the file). */
    const write = (plain, exclusive = false) => {
        // A write among reads is one of its own: turning their lock into a write's may be refused without a wait.
        if (reading) endRead();
        const fn = () => counted(plain);
        // Inside a transaction the lock is this connection's already.
        if (db.inTransaction) return fn();
        if (!waitMs) {
            try {
                return fn();
            } catch (e) {
                note(e);
                throw e;
            }
        }
        if (held && now() < nextTry) throw heldError();
        const before = held ? changed() : null;
        const usual = db.pragma("busy_timeout", { simple: true });
        const wait = held ? Math.min(PROBE_WAIT_MS, waitMs) : Math.min(waitMs, usual);
        if (wait !== usual) setTimeoutMs(wait);
        try {
            const out = fn();
            // A write that had nothing to change proves nothing: it never needed the file.
            if (held && (exclusive || changed() !== before)) held = false;
            return out;
        } catch (e) {
            note(e);
            throw e;
        } finally {
            if (wait !== usual) setTimeoutMs(usual);
        }
    };

    const free = () => {
        if (db.inTransaction) return true;
        if (held && now() < nextTry) return false;
        const usual = db.pragma("busy_timeout", { simple: true });
        const wait = Math.min(usual, held ? PROBE_WAIT_MS : waitMs || usual);
        if (wait !== usual) setTimeoutMs(wait);
        try {
            exec.call(db, "BEGIN EXCLUSIVE");
            exec.call(db, "COMMIT");
            held = false;
            return true;
        } catch (e) {
            if (!note(e)) throw e;
            return false;
        } finally {
            if (wait !== usual) setTimeoutMs(usual);
        }
    };

    db.prepare = function (sql) {
        const stmt = prepare.call(db, sql);
        for (const method of ["run", "get", "all"]) {
            const plain = stmt[method];
            stmt[method] = function (...args) {
                const alone = !db.inTransaction || (reading && !stmt.readonly);
                const from = performance.now();
                try {
                    return stmt.readonly ? plain.apply(stmt, args) : write(() => plain.apply(stmt, args));
                } finally {
                    noteStatement(sql, { alone, ms: performance.now() - from });
                }
            };
        }
        const iterate = stmt.iterate;
        stmt.iterate = function (...args) {
            noteStatement(sql, { alone: !db.inTransaction });
            const rows = iterate.apply(stmt, args);
            const step = (fn) => {
                const from = performance.now();
                try {
                    const r = fn();
                    if (r.done) walks.delete(rows);
                    return r;
                } finally {
                    noteTime(performance.now() - from);
                }
            };
            if (reading) walks.add(rows);
            return {
                next: () => step(() => rows.next()),
                return: (value) => step(() => ({ ...rows.return(), done: true, value })),
                [Symbol.iterator]() {
                    return this;
                },
            };
        };
        return stmt;
    };
    db.exec = function (sql) {
        write(() => exec.call(db, sql));
        return db;
    };
    db.transaction = function (fn) {
        const t = transaction.call(db, fn);
        const kinds = {};
        for (const kind of ["default", "deferred", "immediate", "exclusive"]) {
            const plain = t[kind];
            kinds[kind] = function (...args) {
                if (reading || !db.inTransaction) noteTransaction();
                return write(() => plain.apply(this, args), kind === "exclusive");
            };
        }
        const wrapped = kinds.default;
        for (const kind of Object.keys(kinds)) Object.defineProperty(wrapped, kind, { value: kinds[kind] });
        return Object.defineProperty(wrapped, "database", { value: db, enumerable: true });
    };
    return {
        limit(ms = DAEMON_WRITE_WAIT_MS) {
            waitMs = Math.max(0, ms);
            held = false;
        },
        held: () => held,
        free,
        read,
        faults: () => ({ ...faults }),
    };
}

/** Whether this process is a daemon whose start is over ({@link keepRunningWhenBusy}). */
let up = false;

/**
 * In a daemon that is up: a write somewhere that met a held database and that nobody caught must not end the process.
 * Any other uncaught error ends it, as before, and so does this one while the daemon is still starting: half started it
 * would hold the account and do nothing, ended it is started again. ./busy-writes.js is what keeps the writes; this is
 * the last net.
 *
 * @param {any} e
 * @returns {boolean} whether the error was only that (it is logged)
 */
export function survivesBusy(e) {
    if (!up || !isBusyError(e)) return false;
    console.error(`[db] a write met a held database and was skipped: ${e?.stack || e}`);
    return true;
}

/**
 * Put {@link survivesBusy} under a daemon, to be called when its start is over: from here on a background one's handler
 * (./daemon-channel.js) asks it, a foreground one gets a handler here.
 */
export function keepRunningWhenBusy() {
    if (up) return;
    up = true;
    if (process.listenerCount("uncaughtException") > 0) return;
    process.on("uncaughtException", (e) => {
        if (survivesBusy(e)) return;
        console.error(e?.stack || e);
        process.exit(1);
    });
}
