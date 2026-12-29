/**
 * A consistent copy of an account's database file that lets a daemon go on writing (`db backup`, `db export`,
 * `db query` without the hidden chats; ./db-tools.js).
 *
 * In WAL a reader blocks nobody: `VACUUM INTO` in one read transaction is the copy. In a rollback journal (network
 * filesystems, ./sqlite.js `journalModeFor`) a reader keeps every commit out for as long as it reads, and a
 * `VACUUM INTO` of a large file reads, decrypts and encrypts for minutes. There the file is copied as it is, bytes of
 * encrypted pages:
 *
 * - in pieces of {@link PIECE_BYTES}, each read under a read lock of its own. Between two pieces a waiting writer goes
 *   first (SQLite lets no new reader in once a writer waits), so a commit waits for one piece at most: 8 MB, 80 to
 *   160 ms at 100 to 50 MB/s;
 * - every commit rewrites the first page (its change counter; encrypted, with a new nonce), so a first page that is not
 *   the one the copy began with says that a writer came between: the copy starts again, {@link COPY_TRIES} times in all;
 * - a daemon that commits more often than the file can be read is then held once for the whole read: the size of the
 *   file divided by the reading speed of its storage, 15 to 30 s for 1.5 GB at 100 to 50 MB/s. The daemon lives with
 *   that (./busy-writes.js). Nothing else is done under the lock: the check, and an export's changes, run on the copy.
 *
 * SQLite's own online backup cannot do this here: its target would have to be keyed, and the driver opens it plain.
 *
 * Reading the file beside SQLite has one trap: on POSIX, closing any descriptor of a file drops every lock the process
 * holds on it. So the descriptor is closed only after the connection, and a process that has the database open for
 * writing (a daemon) must not use this: it passes `raw: false`.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { openDatabase } from "./sqlite.js";

/** What is read under one lock. */
export const PIECE_BYTES = 8 * 1024 * 1024;
/** How often the copy in pieces is tried before the file is held for a whole read. */
export const COPY_TRIES = 3;
/** How long a piece waits for a writer to finish its commit (synced writes of a slow storage). */
const READ_WAIT_MS = 60_000;
/** The page SQLite keeps its locks on, in a file of more than 1 GiB: never used, and not readable everywhere. */
const LOCK_BYTE = 0x40000000;

/** Read exactly `length` bytes at `pos`, less at the end of the file. */
function readAt(fd, buf, length, pos) {
    let got = 0;
    while (got < length) {
        const n = readSync(fd, buf, got, length - got, pos + got);
        if (n === 0) break;
        got += n;
    }
    return got;
}

function writeAt(fd, buf, length, pos) {
    for (let put = 0; put < length;) put += writeSync(fd, buf, put, length - put, pos + put);
}

/** Run `fn` in a read transaction: no writer commits before it returns. How long that was is added to `held`. */
function underReadLock(src, held, fn) {
    src.exec("BEGIN");
    try {
        // The lock is taken by the first read, and with it the journal of a writer that died is rolled back.
        src.prepare("SELECT count(*) AS n FROM sqlite_master").get();
        const at = performance.now();
        try {
            return fn();
        } finally {
            held.ms = Math.max(held.ms, performance.now() - at);
        }
    } finally {
        src.exec("COMMIT");
    }
}

/**
 * One copy of the file; null when a writer came between two pieces.
 *
 * @param {{from: number, to: number, pageSize: number, pieceBytes: number, lock: (fn: Function) => any,
 *   between?: (copied: number) => void}} c
 * @returns {number|null} its size
 */
function copyPieces({ from, to, pageSize, pieceBytes, lock, between }) {
    const buf = Buffer.allocUnsafe(pieceBytes);
    const first = Buffer.alloc(pageSize);
    const seen = Buffer.alloc(pageSize);
    let size = null;
    for (let pos = 0; size === null || pos < size;) {
        if (pos === LOCK_BYTE) pos += pageSize;
        const length = lock(() => {
            readAt(from, seen, pageSize, 0);
            const now = fstatSync(from).size;
            if (size === null) {
                size = now;
                seen.copy(first);
            } else if (now !== size || !seen.equals(first)) return -1;
            const want = Math.min(pieceBytes, size - pos, pos < LOCK_BYTE ? LOCK_BYTE - pos : Infinity);
            if (want <= 0) return 0;
            const got = readAt(from, buf, want, pos);
            return got === want ? got : -1;
        });
        if (length < 0) return null;
        writeAt(to, buf, length, pos);
        pos += length;
        if (length === 0) break;
        between?.(pos);
    }
    return size;
}

/**
 * Write a snapshot of an account's database to a new file, encrypted under the same key.
 *
 * @param {string} file - `accounts/<ownId>/zalo.db`
 * @param {string} out - must not exist
 * @param {{raw?: boolean, pieceBytes?: number, tries?: number, between?: (copied: number, attempt: number) => void}} [o] -
 *   `raw`: false in a process that has the database open for writing; `pieceBytes`, `tries` and `between` (called
 *   without a lock, after each piece) are for tests
 * @returns {{keyId: string, method: "vacuum"|"pieces"|"held", restarts: number, heldMs: number}} `heldMs`: the longest
 *   a writer could have been kept waiting by one read; 0 where a reader keeps nobody waiting
 */
export function snapshotDatabase(
    file,
    out,
    { raw = true, pieceBytes = PIECE_BYTES, tries = COPY_TRIES, between } = {},
) {
    let from = null;
    let to = null;
    const src = openDatabase(file, { readonly: true });
    try {
        const { keyId } = src;
        const wal = () => String(src.pragma("journal_mode", { simple: true })).toLowerCase() === "wal";
        const held = { ms: 0 };
        if (!raw || wal()) {
            const blocks = !wal();
            const at = performance.now();
            src.prepare("VACUUM INTO ?").run(out);
            const ms = blocks ? performance.now() - at : 0;
            return { keyId, method: "vacuum", restarts: 0, heldMs: Math.round(ms) };
        }
        src.pragma(`busy_timeout = ${READ_WAIT_MS}`);
        const pageSize = Number(src.pragma("page_size", { simple: true }));
        from = openSync(file, "r");
        to = openSync(out, "wx", 0o600);
        let restarts = 0;
        const done = (method, size) => {
            // An attempt before this one may have copied a longer file.
            ftruncateSync(to, size);
            fsyncSync(to);
            return { keyId, method, restarts, heldMs: Math.round(held.ms) };
        };
        const lock = (fn) => underReadLock(src, held, fn);
        for (; restarts < tries; restarts++) {
            const step = between && ((copied) => between(copied, restarts));
            const size = copyPieces({ from, to, pageSize, pieceBytes, lock, between: step });
            if (size !== null) return done("pieces", size);
        }
        const whole = lock(() => copyPieces({ from, to, pageSize, pieceBytes, lock: (fn) => fn() }));
        if (whole === null) throw new Error("the database changed while it was held for reading: nothing was copied");
        return done("held", whole);
    } finally {
        if (to !== null) closeSync(to);
        src.close();
        // Last: closing it drops the process's locks on the file (see above).
        if (from !== null) closeSync(from);
    }
}
