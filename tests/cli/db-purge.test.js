/**
 * `db usage` and `db purge` driven as the binary on a sandbox account with no daemon and no login: the purge is
 * guarded (exit 2 without --yes or --dry-run, nothing removed), --dry-run counts, --yes removes what the retention
 * policy (set with `policy set`) makes due, and `db usage` reports the result. `db purge-media`, the same way: a bad
 * bound is refused and removes nothing, --yes removes files only, and the usage after it is a new measurement.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { closeDb, getMessageById, initDb, insertMessage, setMessageLocalPath } from "../../src/core/db.js";
import { fleetPurge } from "../../src/core/fleet-purge.js";
import { hostUsageAsync, measureUsage, memberUsage, readQuotaState } from "../../src/core/storage-quota.js";
import { runCli, stripAnsi } from "../helpers/cli.js";
import { checkCli } from "../helpers/cli-fast.js";

const options = { home: SANDBOX_HOME, timeout: 120_000 };
// Commands run in the in-process CLI worker; a check that fails there is re-run as a real child process
// (tests/helpers/cli-fast.js `checkCli`), so only a real process can fail a test.

const OWN = "5353";
const DAY = 86_400_000;
const json = (r) => JSON.parse(stripAnsi(r.stdout));

describe("db usage / db purge", () => {
    before(() => {
        assertSandboxed(CONFIG_DIR);
        mkdirSync(CONFIG_DIR, { recursive: true });
        writeFileSync(
            join(CONFIG_DIR, "accounts.json"),
            JSON.stringify([{ ownId: OWN, name: "Tester", active: true }]),
        );
        mkdirSync(getAccountDir(OWN), { recursive: true });
        initDb(getAccountDbPath(OWN));
        const now = Date.now();
        for (let i = 0; i < 6; i++) {
            insertMessage({
                msgId: `m${i}`,
                threadId: "t1",
                senderId: "u",
                text: `hello ${i}`,
                // m0..m2 are 100+ days old, m3..m5 a day old.
                timestamp: i < 3 ? now - (100 + i) * DAY : now - DAY,
                type: "text",
            });
        }
        closeDb();
    });

    it("purge without --yes or --dry-run exits 2 and removes nothing", async () => {
        // A real child process: the smoke check that the worker and a real process agree.
        const set = await runCli(["policy", "set", "retention.messages", "30d"], options);
        assert.equal(set.code, 0, set.all);
        await checkCli(["db", "purge"], options, (r) => {
            assert.equal(r.code, 2, r.all);
            initDb(getAccountDbPath(OWN));
            assert.ok(getMessageById("m0"));
            closeDb();
        });
    });

    it("--dry-run counts what is due; --yes removes it; usage shows the purge", async () => {
        await checkCli(["--json", "db", "purge", "--dry-run"], options, async (dry) => {
            assert.equal(dry.code, 0, dry.all);
            assert.equal(json(dry).retention.messages.rows, 3);
            assert.equal(json(dry).via, "local");
            await checkCli(["--json", "db", "purge", "--yes"], options, async (run) => {
                assert.equal(run.code, 0, run.all);
                assert.equal(json(run).retention.messages.rows, 3);
                initDb(getAccountDbPath(OWN));
                assert.equal(getMessageById("m0"), null);
                assert.ok(getMessageById("m5"));
                closeDb();
                await checkCli(["--json", "db", "usage"], options, (usage) => {
                    assert.equal(usage.code, 0, usage.all);
                    const u = json(usage);
                    assert.equal(u.retention.messages, "30d");
                    assert.ok(u.usage.db > 0);
                    assert.ok(u.lastPurge?.at, "the purge is recorded");
                });
            });
        });
    });
});

describe("db purge-media / db usage --media-days", () => {
    const PM = "5354";
    const at = ["--account", PM];
    const file = (i) => join(getAccountDir(PM), "media", "t1", `p${i}.bin`);
    const left = () => [0, 1, 2].filter((i) => existsSync(file(i)));

    before(() => {
        assertSandboxed(CONFIG_DIR);
        mkdirSync(CONFIG_DIR, { recursive: true });
        writeFileSync(
            join(CONFIG_DIR, "accounts.json"),
            JSON.stringify([
                { ownId: OWN, name: "Tester", active: true },
                { ownId: PM, name: "Tester 2", active: false },
            ]),
        );
        mkdirSync(join(getAccountDir(PM), "media", "t1"), { recursive: true });
        initDb(getAccountDbPath(PM));
        for (let i = 0; i < 3; i++) {
            const timestamp = Date.UTC(2026, 0, 1 + i, 12);
            insertMessage({
                msgId: `p${i}`,
                threadId: "t1",
                senderId: "u",
                text: `photo ${i}`,
                timestamp,
                type: "photo",
            });
            writeFileSync(file(i), Buffer.alloc(1000, i));
            setMessageLocalPath(`p${i}`, file(i));
        }
        closeDb();
    });

    it("a missing or wrong bound, or no --yes, removes nothing", async () => {
        const good = ["--before", "2026-01-03", "--max-bytes", "5000"];
        const cases = [
            [good, 2],
            [["--yes"], 1],
            [["--before", "2026-01-03", "--yes"], 1],
            [["--max-bytes", "5000", "--yes"], 1],
            [["--before", "2026-02-30", "--max-bytes", "5000", "--yes"], 1],
            [["--before", "", "--max-bytes", "5000", "--yes"], 1],
            ...["0", "-1", "1e9", "10MB", "", "all"].map((n) => [
                ["--before", "2026-01-03", `--max-bytes=${n}`, "--yes"],
                1,
            ]),
        ];
        for (const [args, code] of cases)
            await checkCli([...at, "db", "purge-media", ...args], options, (r) => {
                assert.equal(r.code, code, `${args.join(" ")}: ${r.all}`);
                assert.deepEqual(left(), [0, 1, 2]);
            });
    });

    it("counts by day, removes the files before the day, keeps every message, and measures again", async () => {
        const days = await runCli([...at, "--json", "db", "usage", "--media-days"], options);
        assert.deepEqual(json(days).mediaByDay, [
            { day: "2026-01-01", bytes: 1000, files: 1 },
            { day: "2026-01-02", bytes: 1000, files: 1 },
            { day: "2026-01-03", bytes: 1000, files: 1 },
        ]);
        const args = [...at, "--json", "db", "purge-media", "--before", "2026-01-03", "--max-bytes", "5000"];
        const dry = await runCli([...args, "--dry-run"], options);
        assert.deepEqual([json(dry).files, json(dry).bytes, left().length], [2, 2000, 3]);
        const run = await runCli([...args, "--yes", "--operation-id=-first-purge"], options);
        assert.equal(run.code, 0, run.all);
        const r = json(run);
        assert.deepEqual([r.files, r.bytes, r.reachedMax, r.via], [2, 2000, false, "local"]);
        assert.equal(r.operationId, "-first-purge");
        assert.deepEqual(left(), [2]);
        initDb(getAccountDbPath(PM));
        for (let i = 0; i < 3; i++) assert.equal(getMessageById(`p${i}`).text, `photo ${i}`);
        closeDb();
        const after = json(await runCli([...at, "--json", "db", "usage", "--media-days"], options));
        assert.deepEqual(after.mediaByDay, [{ day: "2026-01-03", bytes: 1000, files: 1 }]);
        assert.equal(after.usage.media, 1000);
        assert.equal(after.lastPurge.freedBytes, 2000);
    });

    it("the same --operation-id again tells what it did, with other bounds it is refused", async () => {
        const args = [...at, "--json", "db", "purge-media", "--yes", "--operation-id=-first-purge"];
        const again = await runCli([...args, "--before", "2026-01-03", "--max-bytes", "5000"], options);
        assert.deepEqual([json(again).files, json(again).bytes], [2, 2000], again.all);
        const other = await runCli([...args, "--before", "2026-01-04", "--max-bytes", "5000"], options);
        assert.deepEqual([other.code, json(other).code], [1, "PURGE_ID_USED"], other.all);
        assert.deepEqual(left(), [2]);
    });
});

describe("an account whose own config keeps its media in another folder", () => {
    const ID = "5355";
    const at = ["--account", ID, "--json"];
    const root = join(SANDBOX_HOME, "own-media");
    const configFile = join(getAccountDir(ID), "mcp-config.json");
    const day = (i) => Date.UTC(2026, 0, 1 + i, 12);

    before(() => {
        assertSandboxed(CONFIG_DIR);
        mkdirSync(getAccountDir(ID), { recursive: true });
        mkdirSync(join(root, "t1"), { recursive: true });
        writeFileSync(join(CONFIG_DIR, "accounts.json"), JSON.stringify([{ ownId: ID, name: "Tester", active: true }]));
        writeFileSync(configFile, JSON.stringify({ media: { downloadDir: root } }));
        initDb(getAccountDbPath(ID));
        for (let i = 0; i < 3; i++) {
            const file = join(root, "t1", `q${i}.bin`);
            writeFileSync(file, Buffer.alloc(1000, i));
            insertMessage({
                msgId: `q${i}`,
                threadId: "t1",
                senderId: "u",
                text: "x",
                timestamp: day(i),
                type: "photo",
            });
            setMessageLocalPath(`q${i}`, file);
        }
        closeDb();
    });

    it("db usage, db purge, fleet purge and the host's sum count that folder", async () => {
        assert.equal(measureUsage(ID).media, 3000);
        assert.equal((await hostUsageAsync([ID])).accounts[0].media, 3000);
        assert.equal(memberUsage(ID).media, 3000);
        const [swept] = await fleetPurge({ accounts: [ID], dryRun: true });
        assert.equal(swept.action, "counted", JSON.stringify(swept));
        const usage = await runCli([...at, "db", "usage"], options);
        assert.equal(json(usage).usage.media, 3000, usage.all);
        const purge = await runCli([...at, "db", "purge", "--dry-run"], options);
        assert.equal(json(purge).usageBefore.media, 3000, purge.all);
    });

    it("the usage saved after db purge-media is that folder's", async () => {
        const args = ["db", "purge-media", "--before", "2026-01-02", "--max-bytes", "5000", "--yes"];
        const r = await runCli([...at, ...args], options);
        assert.equal(json(r).files, 1, r.all);
        assert.equal(readQuotaState(getAccountDir(ID)).usage.media, 2000);
    });

    it("a config that cannot be read is refused: nothing is deleted or measured by a guess", async () => {
        writeFileSync(configFile, "{ broken");
        const bounds = ["--before", "2026-01-04", "--max-bytes", "5000", "--yes"];
        for (const args of [["usage"], ["purge", "--yes"], ["purge-media", ...bounds]]) {
            const r = await runCli([...at, "db", ...args], options);
            assert.equal(r.code, 1, r.all);
            assert.match(json(r).error, /not valid JSON/);
        }
        assert.equal((await fleetPurge({ accounts: [ID] }))[0].action, "failed");
        assert.equal(existsSync(join(root, "t1", "q1.bin")), true);
    });
});
