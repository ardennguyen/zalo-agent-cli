/**
 * What the fleet controller gets from a real child of this CLI for a stopped account, over its real HTTP app:
 * - a password export opens with exactly the password the controller accepted: with spaces at both ends, with a line
 *   break, with letters outside ASCII (the child's `--password-stdin` trims a typed line);
 * - the usage of an account under the dkey layer is refused as DATA_LOCKED, not as a failure.
 *
 * - the child leaves out the chats the controller names, not the ones hidden when it looks.
 *
 * Red if the password changes on its way to the child: the customer's file would open with nothing. Red if the child
 * reads the hidden list itself, or writes a file without being told what to leave out.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_DIR, getAccountDbPath, getAccountDir } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage } from "../../src/core/db.js";
import { decryptExportFile } from "../../src/core/export-crypt.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import { createFleetExports } from "../../src/core/fleet-export.js";
import { buildControllerApp, runSelf } from "../../src/core/fleet-serve.js";
import { createAccountUsage } from "../../src/core/fleet-usage.js";
import { HiddenChats } from "../../src/core/hidden-chats.js";
import { attachLoginSession } from "../../src/core/keystore/index.js";
import { Database } from "../../src/core/sqlite.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ADMIN = "admin-token-fedcba9876543210";
const OWN = "1000000000000000701";
const LOCKED = "1000000000000000702";
const PASSWORDS = {
    "spaces at both ends": "  two spaces around  ",
    "a line break": "the first line\nand the second",
    "a line break at the end, a quote and a backslash": '\tquote " and \\ then\r\n',
    "letters outside ASCII": "m\u1eadt kh\u1ea9u r\u1ea5t d\u00e0i \u{1f511}",
};

let server;
let root;
const argv1 = process.argv[1];

/** The controller's own way to start its child, held in the sandbox and off the network. */
const runCli = (args, o = {}) =>
    runSelf(args, {
        ...o,
        env: {
            ...(o.env ?? process.env),
            USERPROFILE: SANDBOX_HOME,
            HOME: SANDBOX_HOME,
            ZALO_SANDBOX_ACTIVE: "1",
            ZALO_AGENT_NO_UPDATE_CHECK: "1",
            NODE_OPTIONS: `--import=${pathToFileURL(join(ROOT, "tests", "helpers", "no-network.mjs")).href}`,
        },
    });

const call = async (path, body) => {
    const res = await fetch(`${root}/zalo/admin/accounts/${path}`, {
        method: body ? "POST" : "GET",
        headers: { Authorization: `Bearer ${ADMIN}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    return res;
};

before(async () => {
    assertSandboxed(CONFIG_DIR);
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(
        join(CONFIG_DIR, "accounts.json"),
        JSON.stringify([
            { ownId: OWN, name: "Tester", active: true },
            { ownId: LOCKED, name: "Tester 2", active: false },
        ]),
    );
    const store = (id) => {
        mkdirSync(getAccountDir(id), { recursive: true });
        initDb(getAccountDbPath(id));
        insertMessage({ msgId: "m1", threadId: "t1", senderId: "u", text: "hello", timestamp: 1, type: "text" });
        closeDb();
    };
    store(OWN);
    new HiddenChats({ accountId: OWN, stateDir: getAccountDir(OWN) }).setFromServer({ pin: "", threads: [] });
    // Under the dkey layer: this process has the login's key, a child does not.
    process.env.ZALO_STORAGE_DKEY_LAYER = "1";
    const session = { getContext: () => ({ loginInfo: { dkey: "0123456789abcdef0123456789abcdef" } }) };
    attachLoginSession(LOCKED, session, { log: () => {} });
    store(LOCKED);
    delete process.env.ZALO_STORAGE_DKEY_LAYER;

    process.argv[1] = join(ROOT, "src", "index.js"); // what runSelf starts
    const exports = createFleetExports({ runCli, isRunning: () => false });
    const { app } = buildControllerApp({
        controller: createFleetController({
            driver: { kind: "fake", status: async () => ({}) },
            listAccounts: () => [{ ownId: OWN }, { ownId: LOCKED }],
            probe: async () => ({ running: false }),
            relay: async () => null,
            runCli,
            exports,
            usageOf: createAccountUsage({ relay: async () => null, runCli, isRunning: () => false }),
        }),
        env: { ZALO_MCP_ADMIN_TOKEN: ADMIN },
        log: () => {},
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    root = `http://127.0.0.1:${server.address().port}`;
    server.exports = exports;
});

after(() => {
    process.argv[1] = argv1;
    server?.closeAllConnections?.();
    server?.close();
});

describe("an export made by the controller's child", () => {
    const child = (input) => {
        const out = join(SANDBOX_HOME, `child-${input.length}.db`);
        const args = ["--json", "--account", OWN, "db", "export", "--no-login", "--out", out, "--plaintext", "--yes"];
        return runCli(args, { input, env: { ...process.env, ZALO_EXPORT_JOB: "1" } }).then((r) => ({ ...r, out }));
    };

    it("leaves out the chats it is told to, whatever the list here says now", async () => {
        const r = await child(JSON.stringify({ hiddenIds: ["t1"] }));
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.deepEqual([JSON.parse(r.stdout).messages, JSON.parse(r.stdout).hiddenChats], [0, "excluded"]);
    });

    it("writes nothing when it is not told", async () => {
        for (const input of ["", "{}", '{"hiddenIds":"t1"}', '{"hiddenIds":[1]}']) {
            const r = await child(input);
            assert.equal(r.code, 1, r.stdout + r.stderr);
            assert.match(JSON.parse(r.stdout).error, /which chats are hidden/);
            assert.equal(existsSync(r.out), false);
        }
    });

    for (const [what, password] of Object.entries(PASSWORDS))
        it(`opens with exactly the accepted password: ${what}`, async () => {
            const started = await (await call(`${OWN}/export`, { encryption: "password", password })).json();
            await server.exports.idle();
            const job = await (await call(`${OWN}/export/${started.jobId}`)).json();
            assert.equal(job.state, "ready", job.error ?? started.error);
            const file = join(SANDBOX_HOME, `${job.jobId}.zaexport`);
            writeFileSync(file, Buffer.from(await (await call(`${OWN}/export/${job.jobId}/file`)).arrayBuffer()));
            const plain = join(SANDBOX_HOME, `${job.jobId}.db`);
            await decryptExportFile(file, plain, password);
            const db = new Database(plain, { readonly: true, fileMustExist: true });
            try {
                assert.equal(db.prepare("SELECT text FROM messages").get().text, "hello");
            } finally {
                db.close();
            }
        });
});

describe("the usage of a stopped account", () => {
    it("is read by a child; under the dkey layer it is DATA_LOCKED", async () => {
        const open = await call(`${OWN}/usage?media=days`);
        const body = await open.json();
        assert.equal(open.status, 200, JSON.stringify(body));
        assert.ok(body.accounts[0].usage.db > 0);
        const locked = await call(`${LOCKED}/usage`);
        const refused = await locked.json();
        assert.deepEqual([locked.status, refused.code], [409, "DATA_LOCKED"], JSON.stringify(refused));
    });
});
