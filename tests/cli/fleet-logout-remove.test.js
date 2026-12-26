/**
 * The fleet controller's guarded logout and removal, end to end: the real `fleet serve`, the real daemons it starts and
 * the real `logout` and `account remove` it runs, all on the fake Zalo (tests/helpers/fake-zalo/child.mjs). A faked CLI
 * hid that both commands were refused for want of `--yes`.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONFIG_DIR, getAccountDbPath, getAccountDir, saveCredentials } from "../../src/core/credentials.js";
import { addAccount, listAccounts } from "../../src/core/accounts.js";
import { closeDb, initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import { getDaemonStatus, stopDaemon } from "../../src/core/daemon-channel.js";
import { assignPorts, loadPortTable } from "../../src/core/fleet.js";
import { startFakeSocket } from "../helpers/fake-zalo/socket.js";
import { installQueuePulls } from "../helpers/fake-zalo/sync.js";
import { freePort } from "../helpers/free-port.js";

const CLI = resolve(import.meta.dirname, "..", "..", "src", "index.js");
const PRELOAD = pathToFileURL(resolve(import.meta.dirname, "..", "helpers", "fake-zalo", "child.mjs")).href;
const ADMIN = "admin-token-fedcba9876543210";
const PEER = "1000000000000000801";
const STORAGE_KEY = Buffer.alloc(32, 5).toString("base64");
// One account per scenario, all registered; the last one added is the active one.
const [TOKENS, LOGOUT, HALF_LOGOUT, NO_KEY, REMOVE, HALF_REMOVE, HALF_FORGET, REFUSED, ACTIVE] = Array.from(
    { length: 9 },
    (_, i) => String(1000000000000000811n + BigInt(i)),
);
/** A folder without the write permission stops a delete for everyone but root, and not on Windows. */
const NO_CHMOD = process.platform === "win32" || process.getuid?.() === 0 ? "needs a non-root POSIX user" : false;

const state = join(SANDBOX_HOME, "fake-zalo");
const envDir = join(SANDBOX_HOME, "env");
const credDir = join(CONFIG_DIR, "credentials");
const credFile = (id) => join(credDir, `cred_${id}.json`);
const envFile = (id) => join(envDir, `${id}.env`);
const mediaFile = (id) => join(getAccountDir(id), "media", PEER, "photo.jpg");

let sock;
let controller;
let base;
let output = "";

function seed(id) {
    addAccount(id, `Shop ${id.slice(-2)}`);
    mkdirSync(join(mediaFile(id), ".."), { recursive: true });
    saveCredentials(id, {
        imei: `offline-imei-${id}`,
        cookie: [{ key: "zpw_sek", value: `offline-${id}`, domain: "chat.zalo.me", path: "/" }],
        userAgent: "Mozilla/5.0 (offline test)",
        language: "vi",
    });
    writeFileSync(mediaFile(id), "photo");
    initDb(getAccountDbPath(id));
    upsertThread({ threadId: PEER, type: "dm", name: "Fake Friend", lastUpdate: 1_700_000_000_000 });
    insertMessage({
        msgId: "1000000000000000899",
        threadId: PEER,
        senderId: PEER,
        senderName: "Fake Friend",
        text: "kept message",
        timestamp: 1_700_000_000_000,
        type: "webchat",
        raw_data: {},
        has_attachment: false,
    });
    closeDb();
    writeFileSync(envFile(id), `ZALO_MCP_AUTH_TOKEN=agent-token-${id}\n`);
}

const messagesOf = (id) => {
    const db = initDb(getAccountDbPath(id));
    try {
        return db.prepare("SELECT text FROM messages").all();
    } finally {
        closeDb();
    }
};

async function call(path, { method = "GET", token = null } = {}) {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${ADMIN}`, ...(token ? { "X-Confirm": token } : {}) },
    });
    return { status: res.status, body: await res.json() };
}
/** Ask, take the confirm token, and send it: what a console does. */
async function confirmed(path, method) {
    const asked = await call(path, { method });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    return call(path, { method, token: asked.body.confirmToken });
}
const logout = (id) => confirmed(`/accounts/${id}/logout`, "POST");
const remove = (id) => confirmed(`/accounts/${id}`, "DELETE");
async function start(id) {
    const r = await call(`/accounts/${id}/start`, { method: "POST" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = getDaemonStatus(getAccountDir(id));
    assert.equal(s.running, true);
    return s.pid;
}
const runs = (id) => getDaemonStatus(getAccountDir(id)).running;
const registered = (id) => listAccounts().some((a) => a.ownId === id);
/** The logout pages this account asked Zalo for. */
const signOuts = (id) => {
    const log = join(state, "calls.log");
    if (!existsSync(log)) return 0;
    return readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((c) => c.account === id && c.path === "/account/logout").length;
};
/** Every file name under the config and env folders that names the account. */
const namedAfter = (id) =>
    [CONFIG_DIR, envDir].flatMap((d) =>
        readdirSync(d, { recursive: true })
            .map(String)
            .filter((f) => f.includes(id)),
    );

function assertGone(id) {
    assert.equal(registered(id), false, "registration");
    assert.equal(existsSync(credFile(id)), false, "credentials");
    assert.equal(existsSync(getAccountDir(id)), false, "database, media and keys");
    assert.equal(loadPortTable().ports[id], undefined, "port");
    assert.equal(existsSync(envFile(id)), false, "env file");
    assert.deepEqual(namedAfter(id), []);
}

before(
    async () => {
        assertSandboxed(CONFIG_DIR);
        for (const d of [state, envDir]) mkdirSync(d, { recursive: true });
        const ids = [TOKENS, LOGOUT, HALF_LOGOUT, NO_KEY, REMOVE, HALF_REMOVE, HALF_FORGET, REFUSED, ACTIVE];
        for (const id of ids) {
            // This one's key is in its env file only: its daemon can open the login, the controller's commands cannot.
            if (id === NO_KEY)
                Object.assign(process.env, { ZALO_STORAGE_PROVIDER: "env", ZALO_STORAGE_KEY: STORAGE_KEY });
            seed(id);
            delete process.env.ZALO_STORAGE_PROVIDER;
            delete process.env.ZALO_STORAGE_KEY;
        }
        writeFileSync(envFile(NO_KEY), `ZALO_MCP_AUTH_TOKEN=agent-token-${NO_KEY}\nZALO_STORAGE_KEY=${STORAGE_KEY}\n`);
        assignPorts(ids);
        sock = await startFakeSocket();
        installQueuePulls(sock);
        const port = await freePort();
        controller = spawn(process.execPath, [CLI, "fleet", "serve", "--http", String(port), "--env-dir", envDir], {
            env: {
                ...process.env,
                NODE_OPTIONS: `--import=${PRELOAD}`,
                ZALO_TEST_ZALO_STATE: state,
                ZALO_TEST_ZALO_WS: sock.url,
                ZALO_FLEET_SUPERVISOR: "spawn",
                ZALO_MCP_ADMIN_TOKEN: ADMIN,
                ZALO_AGENT_NO_UPDATE_CHECK: "1",
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        for (const s of [controller.stdout, controller.stderr]) s.on("data", (d) => (output += d));
        base = `http://127.0.0.1:${port}/zalo/admin`;
        const until = Date.now() + 60_000;
        for (;;) {
            const up = await call("/accounts").catch(() => null);
            if (up?.status === 200) break;
            assert.ok(Date.now() < until && controller.exitCode === null, `the controller is not up:\n${output}`);
            await new Promise((r) => setTimeout(r, 200));
        }
    },
    { timeout: 120_000 },
);

after(async () => {
    controller?.kill();
    for (const { ownId } of listAccounts()) await stopDaemon(getAccountDir(ownId));
    await sock?.close();
});

describe("fleet serve: logout and removal through the real commands", { timeout: 600_000 }, () => {
    it("without a valid token nothing is stopped, signed out or deleted", async () => {
        const pid = await start(TOKENS);
        const forLogout = await call(`/accounts/${TOKENS}/logout`, { method: "POST" });
        const forRemove = await call(`/accounts/${TOKENS}`, { method: "DELETE" });
        const other = await call(`/accounts/${ACTIVE}/logout`, { method: "POST" });
        assert.deepEqual([forLogout.status, forRemove.status, other.status], [409, 409, 409]);
        for (const [path, method, token] of [
            [`/accounts/${TOKENS}/logout`, "POST", "made-up-token"],
            [`/accounts/${TOKENS}`, "DELETE", "made-up-token"],
            [`/accounts/${TOKENS}/logout`, "POST", forRemove.body.confirmToken],
            [`/accounts/${TOKENS}`, "DELETE", forLogout.body.confirmToken],
            [`/accounts/${TOKENS}/logout`, "POST", other.body.confirmToken],
        ]) {
            const r = await call(path, { method, token });
            assert.deepEqual([r.status, r.body.code], [409, "CONFIRM_TOKEN_INVALID"]);
        }
        assert.equal(getDaemonStatus(getAccountDir(TOKENS)).pid, pid, "the same daemon still runs");
        assert.equal(signOuts(TOKENS), 0);
        assert.ok(existsSync(credFile(TOKENS)) && existsSync(mediaFile(TOKENS)) && registered(TOKENS));

        const ok = await call(`/accounts/${TOKENS}/logout`, { method: "POST", token: forLogout.body.confirmToken });
        assert.equal(ok.status, 200, JSON.stringify(ok.body));
        const again = await call(`/accounts/${TOKENS}/logout`, { method: "POST", token: forLogout.body.confirmToken });
        assert.deepEqual([again.status, again.body.code], [409, "CONFIRM_TOKEN_INVALID"], "a used token");
        assert.equal(signOuts(TOKENS), 1);
    });

    it("logout: signed out at Zalo, the saved login gone, the history kept", async () => {
        await start(LOGOUT);
        const r = await logout(LOGOUT);
        assert.deepEqual(r, { status: 200, body: { loggedOut: true, accountId: LOGOUT, signedOut: true } });
        assert.equal(signOuts(LOGOUT), 1);
        assert.equal(runs(LOGOUT), false);
        assert.equal(existsSync(credFile(LOGOUT)), false);
        assert.equal(registered(LOGOUT), true);
        assert.equal(readFileSync(mediaFile(LOGOUT), "utf8"), "photo");
        assert.deepEqual(messagesOf(LOGOUT), [{ text: "kept message" }]);
        assert.equal(existsSync(join(getAccountDir(LOGOUT), "stopped.json")), false, "no stop hold stays behind");
    });

    it("a logout the command refuses: its reason, nothing changed, and the daemon runs again", async () => {
        const pid = await start(NO_KEY);
        const r = await logout(NO_KEY);
        assert.equal(r.status, 500);
        assert.equal(r.body.code, "LOGOUT_FAILED");
        assert.match(r.body.detail, /needs ZALO_STORAGE_KEY/);
        assert.equal(r.body.running, true, JSON.stringify(r.body));
        assert.equal(runs(NO_KEY), true);
        assert.notEqual(getDaemonStatus(getAccountDir(NO_KEY)).pid, pid, "a new daemon");
        assert.equal(signOuts(NO_KEY), 0);
        assert.ok(existsSync(credFile(NO_KEY)));
        assert.equal(existsSync(join(getAccountDir(NO_KEY), "stopped.json")), false);
    });

    it(
        "a logout that cannot delete the saved login says so, and a second one finishes",
        { skip: NO_CHMOD },
        async () => {
            chmodSync(credDir, 0o555);
            let r;
            try {
                r = await logout(HALF_LOGOUT);
            } finally {
                chmodSync(credDir, 0o755);
            }
            assert.equal(r.status, 500);
            assert.match(r.body.detail, /saved login could not be deleted: E(ACCES|PERM)/);
            assert.equal(r.body.signedOut, true);
            assert.equal(r.body.running, false, "it was not running before");
            assert.ok(existsSync(credFile(HALF_LOGOUT)));
            const second = await logout(HALF_LOGOUT);
            assert.equal(second.status, 200, JSON.stringify(second.body));
            assert.equal(existsSync(credFile(HALF_LOGOUT)), false);
            assert.deepEqual(messagesOf(HALF_LOGOUT), [{ text: "kept message" }]);
        },
    );

    it("remove: an account that is not the active one is signed out at Zalo too, and nothing of it is left", async () => {
        await start(REMOVE);
        assert.equal(listAccounts().find((a) => a.active).ownId, ACTIVE);
        const r = await remove(REMOVE);
        assert.deepEqual(r, { status: 200, body: { removed: true, accountId: REMOVE, signedOut: true } });
        assert.equal(signOuts(REMOVE), 1);
        assertGone(REMOVE);
        assert.equal((await call(`/accounts/${REMOVE}`, { method: "DELETE" })).status, 404, "nothing left to remove");
        assert.equal(listAccounts().find((a) => a.active).ownId, ACTIVE, "the active account stays active");
        assert.ok(existsSync(credFile(ACTIVE)) && existsSync(mediaFile(ACTIVE)));
    });

    it(
        "a removal that stops at the data says what is left, and a second one finishes",
        { skip: NO_CHMOD },
        async () => {
            const locked = join(mediaFile(HALF_REMOVE), "..");
            await start(HALF_REMOVE);
            chmodSync(locked, 0o555);
            let r;
            try {
                r = await remove(HALF_REMOVE);
            } finally {
                chmodSync(locked, 0o755);
            }
            assert.equal(r.status, 500);
            assert.equal(r.body.code, "REMOVE_FAILED");
            assert.match(r.body.detail, /stopped halfway/);
            assert.deepEqual(
                [r.body.partlyRemoved, r.body.signedOut, r.body.running],
                [true, true, false],
                JSON.stringify(r.body),
            );
            assert.deepEqual(r.body.left, ["registration", "credentials", "data", "port", "env-file"]);
            assert.equal(registered(HALF_REMOVE), true, "still registered, so the next try finds it");
            const second = await remove(HALF_REMOVE);
            assert.equal(second.status, 200, JSON.stringify(second.body));
            assert.match(second.body.note, /did not confirm/);
            assertGone(HALF_REMOVE);
        },
    );

    it("remove: an account whose saved login Zalo refuses goes all the same, and the answer says to check the phone", async () => {
        writeFileSync(join(state, `signed-out-${REFUSED}`), "");
        const r = await remove(REFUSED);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.removed, true);
        assert.equal(r.body.signedOut, null, "there was no session to sign out");
        assert.match(r.body.note, /did not confirm/);
        assert.equal(signOuts(REFUSED), 0);
        assertGone(REFUSED);
    });

    it("a removal that cannot delete the env file says so, and a second one finishes", { skip: NO_CHMOD }, async () => {
        chmodSync(envDir, 0o555);
        let r;
        try {
            r = await remove(HALF_FORGET);
        } finally {
            chmodSync(envDir, 0o755);
        }
        assert.equal(r.status, 500);
        assert.deepEqual([r.body.partlyRemoved, r.body.signedOut, r.body.left], [true, true, ["env-file"]]);
        assert.equal(registered(HALF_FORGET), false);
        const second = await remove(HALF_FORGET);
        assert.equal(second.status, 200, JSON.stringify(second.body));
        assertGone(HALF_FORGET);
    });
});
