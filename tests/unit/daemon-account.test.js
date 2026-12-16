import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, saveCredentials, deleteCredentials, loadCredentials } from "../../src/core/credentials.js";
import { getActive, setActive } from "../../src/core/accounts.js";
import {
    parseAccountId,
    selectDaemonAccount,
    loginDaemonAccount,
    isStartLoginRefused,
    accountLockedCode,
} from "../../src/core/daemon-account.js";
import { ZaloApiError } from "../../src/zalo/errors.js";

before(() => assertSandboxed(CONFIG_DIR));
beforeEach(() => {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(
        join(CONFIG_DIR, "accounts.json"),
        JSON.stringify([
            { ownId: "101", name: "Example One", proxy: "http://127.0.0.1:1101", active: true },
            { ownId: "202", name: "Example Two", proxy: "http://127.0.0.1:1202", active: false },
        ]),
    );
    saveCredentials("101", { exampleUid: "101" });
    saveCredentials("202", { exampleUid: "202" });
});

function fakeLogin(overrides = {}) {
    const calls = [];
    const state = { uid: "unrelated-session" };
    const deps = {
        read: (id) => {
            calls.push({ read: id });
            return loadCredentials(id);
        },
        reset: () => {
            calls.push({ reset: true });
            state.uid = null;
        },
        login: async (credentials, proxy) => {
            calls.push({ credentials: credentials.exampleUid, proxy });
            state.uid = credentials.exampleUid;
            return { ownId: credentials.exampleUid, api: {} };
        },
        ...overrides,
    };
    return { deps, calls, state };
}

describe("exact daemon account selection", () => {
    it("keeps large IDs as exact strings beyond Number.MAX_SAFE_INTEGER", () => {
        const id = "1234567890123456789";
        assert.equal(parseAccountId(id), id);
    });

    it("rejects names, malformed values, empty values and numeric coercion", () => {
        for (const value of ["", "Example One", "01", "-1", "1.0", "1e3", " 101 ", "../101", 101, null]) {
            assert.throws(() => parseAccountId(value), /full numeric account ID/);
        }
    });

    it("selects the exact inactive ID without changing the global active account", () => {
        const account = selectDaemonAccount("202");
        assert.equal(account.ownId, "202");
        assert.equal(getActive().ownId, "101");
    });

    it("does not accept a numeric prefix or fall back to the active account", () => {
        assert.throws(() => selectDaemonAccount("10"), /not registered/);
        assert.throws(() => selectDaemonAccount("999"), /not registered/);
        assert.equal(getActive().ownId, "101");
    });

    it("freezes the implicit active-account snapshot across a registry switch", () => {
        const account = selectDaemonAccount();
        setActive("202");
        assert.equal(account.ownId, "101");
        assert.equal(account.proxy, "http://127.0.0.1:1101");
        assert.equal(Object.isFrozen(account), true);
        assert.throws(() => {
            account.ownId = "202";
        }, TypeError);
    });

    it("an explicit selection never consults the active account", () => {
        const account = selectDaemonAccount("101", {
            active: () => assert.fail("must not read active selection"),
            lookup: (id) => ({ ownId: id, proxy: null }),
        });
        assert.equal(account.ownId, "101");
    });

    it("rejects an account lookup that returns a different identity", () => {
        assert.throws(() => selectDaemonAccount("101", { lookup: () => ({ ownId: "202" }) }), /different ID/);
    });

    it("requires either an explicit registered account or an active account", () => {
        writeFileSync(join(CONFIG_DIR, "accounts.json"), "[]");
        assert.throws(() => selectDaemonAccount(), /No active account/);
        assert.throws(() => selectDaemonAccount("101"), /not registered/);
    });
});

describe("pinned startup and reconnect authentication", () => {
    it("startup and repeated reconnects use the pinned credentials/proxy after account switch", async () => {
        const account = selectDaemonAccount("101");
        const { deps, calls, state } = fakeLogin();
        await loginDaemonAccount(account, deps);
        setActive("202");
        await loginDaemonAccount(account, deps);
        await loginDaemonAccount(account, deps);
        assert.deepEqual(
            calls.filter((c) => c.read),
            [{ read: "101" }, { read: "101" }, { read: "101" }],
        );
        assert.deepEqual(
            calls.filter((c) => c.credentials),
            Array.from({ length: 3 }, () => ({ credentials: "101", proxy: "http://127.0.0.1:1101" })),
        );
        assert.equal(state.uid, "101");
        assert.equal(getActive().ownId, "202");
    });

    it("the default active-at-startup account is also pinned on reconnect", async () => {
        const account = selectDaemonAccount();
        setActive("202");
        const { deps, state } = fakeLogin();
        await loginDaemonAccount(account, deps);
        assert.equal(state.uid, "101");
    });

    it("uses the selected inactive account's proxy, not the active account's proxy", async () => {
        const { deps, calls } = fakeLogin();
        await loginDaemonAccount(selectDaemonAccount("202"), deps);
        assert.deepEqual(
            calls.find((c) => c.credentials),
            { credentials: "202", proxy: "http://127.0.0.1:1202" },
        );
        assert.equal(getActive().ownId, "101");
    });

    it("missing pinned credentials fail without logging in to another account", async () => {
        const account = selectDaemonAccount("101");
        deleteCredentials("101");
        setActive("202");
        const { deps, calls, state } = fakeLogin({ login: async () => assert.fail("must not authenticate") });
        await assert.rejects(loginDaemonAccount(account, deps), /No saved credentials/);
        assert.deepEqual(
            calls.filter((c) => c.read),
            [{ read: "101" }],
        );
        assert.equal(state.uid, null);
    });

    it("a login failure clears the session and never falls back to active credentials", async () => {
        const { deps, calls, state } = fakeLogin({
            login: async () => {
                throw new Error("expired session");
            },
        });
        await assert.rejects(loginDaemonAccount(selectDaemonAccount("101"), deps), /expired session/);
        assert.equal(calls.filter((c) => c.reset).length, 2);
        assert.equal(state.uid, null);
        assert.deepEqual(
            calls.filter((c) => c.read),
            [{ read: "101" }],
        );
    });

    it("rejects mismatched or missing authenticated UIDs before any listener can attach", async () => {
        for (const ownId of ["202", null]) {
            const { deps, calls, state } = fakeLogin({ login: async () => ({ ownId }) });
            await assert.rejects(loginDaemonAccount(selectDaemonAccount("101"), deps), /does not match the pinned ID/);
            assert.equal(calls.filter((c) => c.reset).length, 2);
            assert.equal(state.uid, null);
        }
    });
});

describe("a start-up login Zalo refused (the user's issue, not a fault)", () => {
    it("is told from the error the pinned login rejects with", async () => {
        // The shape the login step throws when Zalo answers with no login (src/zalo/login.js).
        const refused = new ZaloApiError(
            "Đăng nhập thất bại: The session key was improperly submitted or has reached its timeout. Direct the user " +
                "to log in again.",
            102,
        );
        const { deps } = fakeLogin({
            login: async () => {
                throw refused;
            },
        });
        const e = await loginDaemonAccount(selectDaemonAccount("101"), deps).catch((err) => err);
        assert.equal(e, refused);
        assert.equal(isStartLoginRefused(e), true);
        assert.equal(isStartLoginRefused(new ZaloApiError("Đăng nhập thất bại", 600)), true);
        assert.equal(isStartLoginRefused(new Error("refused: zpw_sek no longer valid")), true);
    });

    it("leaves every other start failure a fault (the daemon exits and is restarted)", async () => {
        const { deps } = fakeLogin({ read: () => null });
        const missing = await loginDaemonAccount(selectDaemonAccount("101"), deps).catch((err) => err);
        assert.match(missing.message, /No saved credentials/);
        for (const e of [
            missing,
            Object.assign(new Error("this engine does not hold the account's lease"), { code: "LEASE_NOT_HELD" }),
            new ZaloApiError("Failed to fetch login info: Bad Gateway"),
            new ZaloApiError("Đăng nhập thất bại: internal error", 1),
            new Error("fetch failed"),
            null,
        ]) {
            assert.equal(isStartLoginRefused(e), false, String(e?.message));
        }
    });
});

describe("a start-up login of an account Zalo locked or restricted (UI-22's user side)", () => {
    it("is told by Zalo's code, 210 or 212, from the error the pinned login rejects with", async () => {
        for (const code of [210, 212]) {
            const locked = new ZaloApiError("Đăng nhập thất bại: the account is not available", code);
            const { deps } = fakeLogin({
                login: async () => {
                    throw locked;
                },
            });
            const e = await loginDaemonAccount(selectDaemonAccount("101"), deps).catch((err) => err);
            assert.equal(e, locked);
            assert.equal(accountLockedCode(e), code);
            // Not a refused saved login: a new QR login alone does not fix it.
            assert.equal(isStartLoginRefused(e), false);
        }
        assert.equal(accountLockedCode(new ZaloApiError("x", "210")), 210, "a code given as text");
    });

    it("is nothing else: a refused login, a kick, a network error or no code", () => {
        for (const e of [
            new ZaloApiError("Đăng nhập thất bại", 102),
            new ZaloApiError("Đăng nhập thất bại", 600),
            new ZaloApiError("Failed to fetch login info: Bad Gateway"),
            new ZaloApiError("x", 211),
            new Error("account 210 is locked"),
            null,
        ]) {
            assert.equal(accountLockedCode(e), null, String(e?.message));
        }
    });
});
