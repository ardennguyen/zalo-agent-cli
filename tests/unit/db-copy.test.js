/**
 * src/core/db-copy.js: the copy behind `db backup` / `db export` of a rollback-journal database (network filesystems).
 * A reader there keeps every commit out, so the file is read in pieces, each under a lock of its own: a writer gets in
 * between two pieces and the copy begins again; only a writer that never pauses is held, once, for one whole read. Also
 * here: the unfinished copy a killed command left is removed by the next one, whatever its name, and nothing else is.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage, setSyncState, verifyMessageRows } from "../../src/core/db.js";
import { COPY_TRIES, snapshotDatabase } from "../../src/core/db-copy.js";
import { copyDatabase, sweepPartials } from "../../src/core/db-tools.js";
import { Database, SQLITE_JOURNAL_ENV, openDatabase } from "../../src/core/sqlite.js";

assertSandboxed(CONFIG_DIR);

const MARKER = "copy-test-words";
const PIECE = 32 * 1024;
const OWN = "1000000000000000300";
let n = 0;
let file;
let dir;
let out;
let writer;

const add = (i, text = `${MARKER} ${i} ${"x".repeat(2000)}`) =>
    insertMessage({ msgId: `m${i}`, threadId: "t1", senderId: "1", text, timestamp: 1000 + i, type: "text" });
const inCopy = (path, sql) => {
    const db = openDatabase(path, { readonly: true, accountDir: dir });
    try {
        assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
        return db.prepare(sql).pluck().get();
    } finally {
        db.close();
    }
};
const COUNT = "SELECT count(*) FROM messages";

describe("a copy beside a writer, rollback journal", () => {
    const journal = process.env[SQLITE_JOURNAL_ENV];

    beforeEach(() => {
        process.env[SQLITE_JOURNAL_ENV] = "truncate";
        const id = String(BigInt(OWN) + BigInt(n++));
        file = getAccountDbPath(id);
        dir = getAccountDir(id);
        out = join(CONFIG_DIR, `copies-${n}`);
        writer = initDb(file);
        for (let i = 0; i < 150; i++) add(i);
        mkdirSync(out);
        out = join(out, "backup-1.db");
    });

    afterEach(() => {
        closeDb();
        if (journal === undefined) delete process.env[SQLITE_JOURNAL_ENV];
        else process.env[SQLITE_JOURNAL_ENV] = journal;
    });

    it("a writer commits between two pieces; the copy begins again and is whole", () => {
        let wrote = 0;
        const r = snapshotDatabase(file, out, {
            raw: true,
            pieceBytes: PIECE,
            between: (copied, attempt) => {
                if (attempt > 0 || copied < 4 * PIECE || wrote) return;
                // No wait at all: between two pieces nobody holds the file.
                wrote++;
                add(1000);
            },
        });
        assert.deepEqual([r.method, r.restarts, wrote], ["pieces", 1, 1]);
        assert.equal(inCopy(out, COUNT), 151);
        assert.deepEqual(readFileSync(out), readFileSync(file), "the file as it is, still encrypted");
        assert.ok(!readFileSync(out).includes(MARKER));
    });

    it("a commit that changes only a row the copy has already passed is noticed too", () => {
        let wrote = false;
        const r = snapshotDatabase(file, out, {
            raw: true,
            pieceBytes: PIECE,
            between: () => {
                if (!wrote) setSyncState("late", 1);
                wrote = true;
            },
        });
        assert.equal(r.restarts, 1);
        assert.equal(inCopy(out, "SELECT value FROM sync_state WHERE key = 'late'"), "1");
    });

    it("a writer that never pauses is held once, for one read of the file", () => {
        let wrote = 0;
        const r = snapshotDatabase(file, out, {
            raw: true,
            pieceBytes: PIECE,
            between: () => setSyncState("beat", ++wrote),
        });
        assert.deepEqual([r.method, r.restarts], ["held", COPY_TRIES]);
        assert.ok(wrote >= COPY_TRIES);
        assert.equal(inCopy(out, "SELECT value FROM sync_state WHERE key = 'beat'"), String(wrote));
    });

    it("a daemon's process, which has the database open for writing, copies through SQLite alone", () => {
        assert.equal(snapshotDatabase(file, out, { raw: false }).method, "vacuum");
        assert.equal(snapshotDatabase(file, `${out}.2`).method, "vacuum", "found out by itself");
        assert.equal(inCopy(out, COUNT), 150);
    });

    it("a WAL database is copied in one read transaction, as before", () => {
        closeDb();
        process.env[SQLITE_JOURNAL_ENV] = "wal";
        initDb(file);
        const r = snapshotDatabase(file, out, { raw: true });
        assert.deepEqual([r.method, r.heldMs], ["vacuum", 0]);
        assert.equal(inCopy(out, COUNT), 150);
    });

    it("a switch to a write-ahead log between two pieces: the copy begins again and has what is only in the log", () => {
        let switched = false;
        const r = snapshotDatabase(file, out, {
            raw: true,
            pieceBytes: PIECE,
            between: () => {
                if (switched) return;
                switched = true;
                assert.equal(writer.pragma("journal_mode = WAL", { simple: true }), "wal");
                add(1000);
            },
        });
        assert.deepEqual([r.method, r.restarts], ["vacuum", 1]);
        assert.equal(inCopy(out, COUNT), 151);
    });

    it("a switch before the first piece is seen too", () => {
        const exec = writer.constructor.prototype.exec;
        let done = false;
        // The first BEGIN of the copy's own connection: after it asked for the mode, before it reads.
        writer.constructor.prototype.exec = function (sql) {
            if (sql === "BEGIN" && this !== writer && !done) {
                done = true;
                writer.pragma("journal_mode = WAL");
                add(1000);
            }
            return exec.call(this, sql);
        };
        try {
            assert.equal(snapshotDatabase(file, out, { raw: true, pieceBytes: PIECE }).method, "vacuum");
        } finally {
            writer.constructor.prototype.exec = exec;
        }
        assert.equal(done, true);
        assert.equal(inCopy(out, COUNT), 151);
    });

    it("the journal of a writer that died in a commit is rolled back, and the backup is made", () => {
        writer.pragma("cache_size = 5");
        writer.exec("BEGIN");
        writer.exec("UPDATE messages SET senderName = 'half done'");
        const [half, journal] = [readFileSync(file), readFileSync(`${file}-journal`)];
        writer.exec("ROLLBACK");
        closeDb();
        assert.ok(journal.length > 0, "the test wrote no journal");
        writeFileSync(file, half);
        writeFileSync(`${file}-journal`, journal);
        assert.throws(() => openDatabase(file, { readonly: true }), { code: "SQLITE_READONLY_ROLLBACK" });
        // Not beside a daemon that is there: the commit may be under way (its locks do not show on every shared storage).
        const lock = join(dir, "daemon.lock");
        writeFileSync(lock, "4242\nhost=another-machine\n");
        assert.throws(() => copyDatabase(file, out), /process 4242 on another-machine.*nothing was copied/);
        assert.equal(readFileSync(`${file}-journal`).length, journal.length, "the journal is left as it was");
        rmSync(lock);
        assert.equal(copyDatabase(file, out).messages, 150);
        assert.equal(inCopy(out, "SELECT count(*) FROM messages WHERE senderName = 'half done'"), 0);
    });

    it("a backup and a decrypted copy say how long a writer waited, and the decrypted one opens anywhere", () => {
        const r = copyDatabase(file, out, { raw: true });
        assert.deepEqual([r.messages, r.quickCheck, r.restarts, r.encrypted], [150, "ok", 0, true]);
        assert.ok(Number.isInteger(r.heldMs));
        const plain = copyDatabase(file, `${out}.plain.db`, { plaintext: true, raw: true });
        assert.equal(plain.messages, 150);
        const db = new Database(plain.file, { readonly: true });
        assert.equal(db.prepare(COUNT).pluck().get(), 150);
        db.close();
        assert.deepEqual(
            readdirSync(join(out, "..")).filter((f) => !f.endsWith(".db")),
            [],
        );
    });

    it("the next backup removes what a killed one left, whatever its name, and touches nothing else", () => {
        const folder = join(out, "..");
        const old = new Date(Date.now() - 2 * 60 * 60_000);
        const left = (name, make) => {
            const path = join(folder, name);
            make(path);
            utimesSync(path, old, old);
            return path;
        };
        const cut = left("backup-0.db.partial", (p) => {
            snapshotDatabase(file, p, { raw: true });
            truncateSync(p, 64 * 1024);
        });
        const whole = left("backup-00.db.partial", (p) => snapshotDatabase(file, p, { raw: true }));
        const foreign = left("film.partial", (p) => writeFileSync(p, Buffer.alloc(9000, 7)));
        const fresh = join(folder, "running.db.partial");
        snapshotDatabase(file, fresh, { raw: true });
        const other = getAccountDbPath(String(BigInt(OWN) + 50n + BigInt(n)));
        closeDb();
        initDb(other);
        const theirs = left("other.db.partial", (p) => snapshotDatabase(other, p, { raw: true }));

        copyDatabase(file, out);
        assert.deepEqual([cut, whole].map(existsSync), [false, false]);
        assert.deepEqual([foreign, fresh, theirs].map(existsSync), [true, true, true]);
        assert.deepEqual(sweepPartials(join(folder, "nowhere"), dir), []);
    });

    it("db verify reads in steps and finds the same", () => {
        const all = verifyMessageRows();
        assert.deepEqual([all.checked, all.ok, all.orphanMacs], [150, 150, 0]);
        assert.equal(verifyMessageRows({ since: 1100 }).checked, 50);
        assert.equal(verifyMessageRows({ threadId: "t1" }).checked, 150);
        assert.equal(verifyMessageRows({ threadId: "none" }).checked, 0);
    });
});
