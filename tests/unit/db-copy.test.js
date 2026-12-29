/**
 * src/core/db-copy.js: the copy behind `db backup` / `db export` of a rollback-journal database (network filesystems).
 * A reader there keeps every commit out, so the file is read in pieces, each under a lock of its own: a writer gets in
 * between two pieces and the copy begins again; only a writer that never pauses is held, once, for one whole read. Also
 * here: the unfinished copy a killed command left is removed by the next one, whatever its name, and nothing else is.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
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
        initDb(file);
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
        const r = snapshotDatabase(file, out, { pieceBytes: PIECE, between: () => setSyncState("beat", ++wrote) });
        assert.deepEqual([r.method, r.restarts], ["held", COPY_TRIES]);
        assert.ok(wrote >= COPY_TRIES);
        assert.equal(inCopy(out, "SELECT value FROM sync_state WHERE key = 'beat'"), String(wrote));
    });

    it("a daemon's process, which has the database open for writing, copies through SQLite alone", () => {
        assert.equal(snapshotDatabase(file, out, { raw: false }).method, "vacuum");
        assert.equal(inCopy(out, COUNT), 150);
    });

    it("a WAL database is copied in one read transaction, as before", () => {
        closeDb();
        process.env[SQLITE_JOURNAL_ENV] = "wal";
        initDb(file);
        const r = snapshotDatabase(file, out);
        assert.deepEqual([r.method, r.heldMs], ["vacuum", 0]);
        assert.equal(inCopy(out, COUNT), 150);
    });

    it("a backup and a decrypted copy say how long a writer waited, and the decrypted one opens anywhere", () => {
        const r = copyDatabase(file, out);
        assert.deepEqual([r.messages, r.quickCheck, r.restarts, r.encrypted], [150, "ok", 0, true]);
        assert.ok(Number.isInteger(r.heldMs));
        const plain = copyDatabase(file, `${out}.plain.db`, { plaintext: true });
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
            snapshotDatabase(file, p);
            truncateSync(p, 64 * 1024);
        });
        const whole = left("backup-00.db.partial", (p) => snapshotDatabase(file, p));
        const foreign = left("film.partial", (p) => writeFileSync(p, Buffer.alloc(9000, 7)));
        const fresh = join(folder, "running.db.partial");
        snapshotDatabase(file, fresh);
        const other = getAccountDbPath(String(BigInt(OWN) + 50n + BigInt(n)));
        closeDb();
        initDb(other);
        const theirs = left("other.db.partial", (p) => snapshotDatabase(other, p));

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
