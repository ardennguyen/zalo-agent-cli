/**
 * The Official Account login file (`<oa dir>/oa-credentials.json`) is sealed by the key layer: nothing in it can be
 * read from the disk, a plain file of an older version is taken over once without losing a refresh token, and a file
 * that cannot be opened is left as it is with an error that says what to do.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { isSealed } from "../../src/core/keystore/index.js";
import { lockAll } from "../../src/core/keystore/keyring.js";
import { refreshStoredToken } from "../../src/core/oa/oauth.js";
import { getOACredsFile, loadOACreds, saveOACreds } from "../../src/core/oa/transport.js";

const DIR = join(SANDBOX_HOME, ".zalo-agent");
const OTHER = join(SANDBOX_HOME, "other-oa");
const FILE = join(DIR, "oa-credentials.json");
const SECRETS = ["fake-secret-key", "fake-access-token", "fake-refresh-token"];
const RECORD = { appId: "123", secretKey: SECRETS[0], accessToken: SECRETS[1], refreshToken: SECRETS[2] };
const PLAIN = JSON.stringify({ default: RECORD, shop1: { appId: "456", refreshToken: "fake-refresh-shop1" } }, null, 2);

function writePlain(text = PLAIN) {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, text);
}

/** Every file of the folder that holds one of the secrets as plain text. */
const plainCopies = (dir = DIR) =>
    readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .filter((e) => /fake-(secret|access|refresh)/.test(readFileSync(join(dir, e.name), "latin1")))
        .map((e) => e.name);

const locked = (e) => e.name === "OAError" && e.code === "credentials_locked" && e.message.includes(FILE);

describe("the Official Account login file", () => {
    const realFetch = globalThis.fetch;
    let asked;

    before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
    beforeEach(() => {
        delete process.env.ZALO_OA_DIR;
        for (const dir of [DIR, OTHER]) rmSync(dir, { recursive: true, force: true });
        lockAll();
        asked = 0;
        globalThis.fetch = async () => {
            asked++;
            throw new Error("no request may be made here");
        };
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        delete process.env.ZALO_OA_DIR;
        delete process.env.ZALO_STORAGE_PROVIDER;
    });

    it("holds no secret as plain text, and reads back", () => {
        saveOACreds(RECORD);
        assert.equal(isSealed(readFileSync(FILE)), true);
        assert.deepEqual(plainCopies(), []);
        lockAll();
        const { updatedAt, ...back } = loadOACreds();
        assert.ok(updatedAt);
        assert.deepEqual(back, RECORD);
        assert.ok(existsSync(join(DIR, "keyring.json")), "the folder has its own keyring");
    });

    it("lies, with its keyring, where ZALO_OA_DIR says", () => {
        process.env.ZALO_OA_DIR = OTHER;
        saveOACreds(RECORD);
        assert.equal(getOACredsFile(), join(OTHER, "oa-credentials.json"));
        assert.equal(isSealed(readFileSync(getOACredsFile())), true);
        assert.ok(existsSync(join(OTHER, "keyring.json")));
        assert.equal(existsSync(DIR), false);
    });

    it("takes a plain file over on the first read: every login kept, no plain copy left", () => {
        writePlain();
        // What a write of an older version leaves when it is killed (its process is gone).
        writeFileSync(`${FILE}.99999999.0a1b2c3d.tmp`, PLAIN);
        assert.deepEqual(loadOACreds(), RECORD);
        assert.equal(isSealed(readFileSync(FILE)), true);
        assert.deepEqual(plainCopies(), []);
        assert.equal(loadOACreds("shop1").refreshToken, "fake-refresh-shop1");
        assert.equal(loadOACreds("none"), null);
    });

    it("a save on a plain file seals it too and keeps the other logins", () => {
        writePlain();
        saveOACreds({ refreshToken: "fake-refresh-new" }, "shop1");
        assert.deepEqual(plainCopies(), []);
        assert.equal(loadOACreds("shop1").refreshToken, "fake-refresh-new");
        assert.equal(loadOACreds("shop1").appId, "456");
        assert.deepEqual(loadOACreds(), RECORD);
    });

    it("processes that take over and save at the same time lose nothing", async () => {
        writePlain();
        const url = new URL("../../src/core/oa/transport.js", import.meta.url).href;
        const code = `const { loadOACreds, saveOACreds } = await import(${JSON.stringify(url)});
            loadOACreds();
            saveOACreds({ refreshToken: "fake-refresh-" + process.argv[1] }, "p" + process.argv[1]);`;
        const run = promisify(execFile);
        await Promise.all(
            [1, 2, 3, 4].map((n) => run(process.execPath, ["--input-type=module", "-e", code, String(n)])),
        );
        for (const n of [1, 2, 3, 4]) assert.equal(loadOACreds(`p${n}`)?.refreshToken, `fake-refresh-${n}`);
        assert.deepEqual(loadOACreds(), RECORD);
        assert.deepEqual(plainCopies(), []);
    });

    it("a missing keyring: a clear error, the file untouched, no refresh token spent", async () => {
        saveOACreds(RECORD);
        const bytes = readFileSync(FILE);
        rmSync(join(DIR, "keyring.json"));
        lockAll();
        assert.throws(() => loadOACreds(), locked);
        assert.throws(() => loadOACreds(), /keyring\.json is missing.*left as it is.*zalo-agent oa login/s);
        assert.throws(() => saveOACreds({ accessToken: "x" }), locked);
        await assert.rejects(() => refreshStoredToken(), locked);
        assert.equal(asked, 0);
        assert.deepEqual(readFileSync(FILE), bytes);
        assert.equal(existsSync(join(DIR, "keyring.json")), false, "no new keyring is put in the old one's place");
    });

    it("another folder's keyring: a clear error, and the file opens again with its own", () => {
        saveOACreds(RECORD);
        const bytes = readFileSync(FILE);
        const own = readFileSync(join(DIR, "keyring.json"));
        process.env.ZALO_OA_DIR = OTHER;
        saveOACreds({ accessToken: "y" });
        delete process.env.ZALO_OA_DIR;
        cpSync(join(OTHER, "keyring.json"), join(DIR, "keyring.json"));
        lockAll();
        assert.throws(() => loadOACreds(), locked);
        assert.throws(() => saveOACreds({ accessToken: "x" }), locked);
        assert.deepEqual(readFileSync(FILE), bytes);
        writeFileSync(join(DIR, "keyring.json"), own);
        lockAll();
        assert.equal(loadOACreds().refreshToken, RECORD.refreshToken);
    });

    it("no key provider: refused, and a plain file stays as it is", async () => {
        writePlain();
        process.env.ZALO_STORAGE_PROVIDER = "env"; // without ZALO_STORAGE_KEY
        assert.throws(() => loadOACreds(), locked);
        assert.throws(() => saveOACreds({ accessToken: "x" }), locked);
        await assert.rejects(() => refreshStoredToken(), locked);
        assert.equal(asked, 0);
        assert.equal(readFileSync(FILE, "utf8"), PLAIN);
    });

    it("a damaged plain file is reported, never sealed as it is", () => {
        writePlain('{"default": {"refreshTok');
        assert.throws(
            () => loadOACreds(),
            (e) => e.code === "bad_credentials_file",
        );
        assert.equal(readFileSync(FILE, "utf8"), '{"default": {"refreshTok');
    });
});
