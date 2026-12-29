/**
 * Two processes on one database file, both through the engine's own openers (src/core/sqlite.js, src/core/db.js).
 *
 * On POSIX a process that closes any descriptor of a file loses every lock it holds on it, and SQLite does not notice.
 * A daemon that opened its database a second time and looked at the file's first bytes with a descriptor of its own did
 * that: the next command took itself for the last user, wrote the log back and deleted it, and the daemon went on
 * writing into a deleted file; in a rollback journal a transaction under way was taken for a dead one and rolled back.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDbPath } from "../../src/core/credentials.js";
import { SQLITE_JOURNAL_ENV, openDatabase } from "../../src/core/sqlite.js";

assertSandboxed(CONFIG_DIR);

const HOLDER = join(import.meta.dirname, "..", "helpers", "db-holder.mjs");
const OWN = "1000000000000000300";
let n = 0;
const children = [];

/** Another process that holds the database, as a daemon does. */
async function holder(env = {}) {
    const child = fork(HOLDER, [], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(child);
    await once(child, "message");
    return async (op, args = {}) => {
        const answer = once(child, "message");
        child.send({ op, ...args });
        const [m] = await answer;
        if (m.error) throw new Error(`the other process: ${op}: ${m.error}`);
        return m.value;
    };
}

async function kill(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    await gone;
}

/**
 * The locks the other process holds on a file, as the kernel lists them (`READ`, `WRITE`); null where it does not.
 *
 * @returns {string[]|null}
 */
function locksOf(child, file) {
    if (!existsSync("/proc/locks")) return null;
    const { ino } = statSync(file);
    return readFileSync("/proc/locks", "utf8")
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter((f) => f[1] === "POSIX" && f[4] === String(child.pid) && f[5]?.endsWith(`:${ino}`))
        .map((f) => f[3]);
}

/** What a command does: open for writing, write, close. */
function command(file, sql) {
    const db = openDatabase(file);
    try {
        db.exec(sql);
    } finally {
        db.close();
    }
}
const read = (file, sql) => {
    const db = openDatabase(file, { readonly: true });
    try {
        assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
        return db.prepare(sql).pluck().get();
    } finally {
        db.close();
    }
};

const posix = { skip: process.platform === "win32" && "a lock belongs to the handle there" };

describe("a process keeps its locks on a database it opens again", posix, () => {
    afterEach(async () => {
        for (const child of children.splice(0)) await kill(child);
    });
    const next = () => {
        const id = String(BigInt(OWN) + BigInt(n++));
        return { id, file: getAccountDbPath(id) };
    };

    it("write-ahead log: a command that closes leaves the log to the process that still writes", async () => {
        const { file } = next();
        const daemon = await holder({ [SQLITE_JOURNAL_ENV]: "wal" });
        await daemon("open", { file });
        await daemon("exec", { sql: "CREATE TABLE t (x); INSERT INTO t VALUES ('first')" });
        const held = locksOf(children[0], file);
        await daemon("open", { file });
        assert.deepEqual(locksOf(children[0], file), held, "opening it again dropped the lock of the first connection");
        if (held) assert.deepEqual(held, ["READ"]);

        command(file, "INSERT INTO t VALUES ('command')");
        assert.ok(existsSync(`${file}-wal`), "the log of a process that still has the database open was deleted");

        await daemon("exec", { sql: "INSERT INTO t VALUES ('daemon')" });
        assert.equal(read(file, "SELECT count(*) FROM t"), 3, "written into a file nobody else sees");
    });

    it("the daemon's start opens it twice, and what it stores afterwards outlives it", async () => {
        const { id, file } = next();
        const daemon = await holder({ [SQLITE_JOURNAL_ENV]: "wal" });
        await daemon("initDb", { file });
        await daemon("message", { msgId: "m1" });
        await daemon("initDb", { file });
        await daemon("referencedMedia", { ownId: id });

        command(file, "INSERT INTO sync_state (key, value) VALUES ('a', '1')");
        await daemon("message", { msgId: "m2" });
        assert.equal(read(file, "SELECT count(*) FROM messages"), 2);
        await kill(children[0]);
        assert.equal(read(file, "SELECT count(*) FROM messages"), 2, "lost with the process");
    });

    it("rollback journal: a transaction under way is not rolled back by another process", async () => {
        const was = process.env[SQLITE_JOURNAL_ENV];
        process.env[SQLITE_JOURNAL_ENV] = "truncate";
        try {
            const { file } = next();
            const daemon = await holder();
            await daemon("open", { file });
            await daemon("exec", { sql: "CREATE TABLE t (x); INSERT INTO t VALUES ('first')" });
            await daemon("exec", { sql: "BEGIN IMMEDIATE; UPDATE t SET x = 'changed'; INSERT INTO t VALUES ('new')" });
            await daemon("open", { file, readonly: true });
            assert.ok(statSync(`${file}-journal`).size > 0, "the test wrote no journal");

            // A command that only reads: with the transaction's lock in place it sees the state before it.
            const db = openDatabase(file);
            try {
                assert.equal(db.prepare("SELECT x FROM t").pluck().get(), "first");
                db.pragma("busy_timeout = 0");
                assert.throws(() => db.exec("BEGIN IMMEDIATE"), { code: "SQLITE_BUSY" });
            } finally {
                db.close();
            }
            assert.ok(statSync(`${file}-journal`).size > 0, "the journal of a live transaction was rolled back");
            await daemon("exec", { sql: "COMMIT" });
            assert.equal(read(file, "SELECT group_concat(x) FROM t"), "changed,new");
        } finally {
            if (was === undefined) delete process.env[SQLITE_JOURNAL_ENV];
            else process.env[SQLITE_JOURNAL_ENV] = was;
        }
    });
});
