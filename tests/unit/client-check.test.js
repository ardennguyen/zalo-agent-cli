/**
 * The sign-in check only Zalo's own app can pass (src/zalo/client-check.js), and the notices a daemon's owner gets
 * about the sign-in (src/core/login-notice.js).
 *
 * What must hold: the setting is read and remembered, a refusal under it is named once with the login kept, nothing is
 * ever sent for the check, and a notice never signs anything out.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { clientCheckRecord, clientCheckStoreFor, watchClientCheck } from "../../src/core/client-check.js";
import { LOGIN_NOTICES, createLoginNotices, deviceListVerdict } from "../../src/core/login-notice.js";
import { reasonCode } from "../../src/core/reason-codes.js";
import { clearSession, loginWithCredentials } from "../../src/core/zalo-client.js";
import {
    CLIENT_CHECK_TEXT,
    clientCheckOf,
    createClientCheckStore,
    isClientCheckRefusal,
    signInPageCheckOf,
} from "../../src/zalo/client-check.js";
import { FAKE, FAKE_CREDENTIALS, installFakeZalo } from "./fake-zalo-session.js";

const ON = { features: { app_helper: { enforce: true } } };
const OFF = { features: { app_helper: { enforce: false } } };
const fileOf = () => join(getAccountDir(FAKE.ownId), "client-check.json");

before(() => {
    assertSandboxed(CONFIG_DIR);
    assert.equal(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    process.env.ZALO_JSON_MODE = "1";
});

describe("the settings", () => {
    it("are read under both names of the block, off by default, and unknown when the answer says nothing", () => {
        assert.equal(clientCheckOf(ON).enforced, true);
        assert.equal(clientCheckOf({ features: { attest: { enforce: 1 } } }).enforced, true);
        assert.equal(
            clientCheckOf({ features: { app_helper: { enforce: "on" } } }).enforced,
            false,
            "as Zalo reads it",
        );
        assert.equal(clientCheckOf({ features: {} }), null);
        assert.equal(clientCheckOf({ features: {} }, { whole: true }).enforced, false);
        for (const s of [null, undefined, {}]) assert.equal(clientCheckOf(s, { whole: true }), null);
    });

    it("keep every key by name, and a value only when it is a switch", () => {
        const { keys } = clientCheckOf({ features: { app_helper: { enable: 1, enforce: false, later: "secret" } } });
        assert.deepEqual(keys, { "app_helper.enable": 1, "app_helper.enforce": false, "app_helper.later": "other" });
        assert.deepEqual(signInPageCheckOf({ authentication: { app_helper: { enforce: 0 } } }), {
            "app_helper.enforce": 0,
        });
        assert.equal(signInPageCheckOf({}), null);
        assert.equal(signInPageCheckOf(undefined), null);
    });
});

describe("the record", () => {
    let file;
    let t;
    const at = (settings, o = { whole: true }) => clientCheckOf(settings && { features: { app_helper: settings } }, o);
    beforeEach(() => {
        mkdirSync(CONFIG_DIR, { recursive: true });
        file = join(mkdtempSync(join(CONFIG_DIR, "check-")), "client-check.json");
        t = 1000;
    });
    const open = () => createClientCheckStore(file, { now: () => t });

    it("starts without a notice, then has first seen and last change per key, and one notice per change", () => {
        const store = open();
        assert.equal(store.save(at({ enable: true, enforce: false })), false, "the first look is no change");
        assert.equal(store.load().untold, null);
        t = 2000;
        assert.equal(store.save(at({ enable: 1, enforce: 0 })), false, "1 is true and 0 is false");
        assert.equal(store.save(at({ enable: false, enforce: false, extra: 1 })), true);
        assert.equal(store.save(at({ enable: false, enforce: false, extra: 1 })), false);
        const v = open().load();
        assert.deepEqual(v.settings["app_helper.enable"], { value: false, firstSeen: 1000, lastChange: 2000 });
        assert.deepEqual(v.settings["app_helper.enforce"], { value: false, firstSeen: 1000, lastChange: null });
        assert.deepEqual(v.untold, {
            enforced: false,
            changes: [
                { setting: "app_helper.enable", from: true, to: false },
                { setting: "app_helper.extra", from: null, to: 1 },
            ],
        });
        store.markTold();
        assert.equal(store.load().untold, null);
    });

    it("tells at the first look when the check is on already, and a leaner answer takes no key away", () => {
        const store = open();
        assert.equal(store.save(at({ enable: true, enforce: true })), true);
        assert.equal(store.load().untold.enforced, true);
        store.markTold();
        assert.equal(store.save(at({ enforce: true }, {})), false);
        assert.equal(store.load().settings["app_helper.enable"].value, true);
        assert.equal(store.save(at({ enforce: true })), true, "a full answer without it does");
        assert.equal(store.load().settings["app_helper.enable"].value, null);
    });

    it("keeps the sign-in page's block apart, and says when the page starts to carry it", () => {
        const store = open();
        assert.equal(store.saveSignInPage(null), false);
        assert.equal(store.load(), null, "nothing to write");
        assert.equal(store.saveSignInPage({ "app_helper.enforce": true }), true);
        const v = store.load();
        assert.equal(v.enforced, false, "the session's own setting decides");
        assert.equal(v.signInPage["app_helper.enforce"].value, true);
        assert.equal(v.untold.changes[0].setting, "signInPage.app_helper.enforce");
        store.markTold();
        assert.equal(store.save(at({ enforce: false })), false, "still the first look at the session's settings");
    });

    it("keeps the last refusals, with no long number in the server's words", () => {
        const store = open();
        for (let i = 0; i < 7; i++) {
            store.noteRefusal({ code: i, text: "no 123456789 here", enforced: true, apiVersion: 700 });
        }
        const { refusals } = store.load();
        assert.equal(refusals.length, 5);
        assert.deepEqual(refusals.at(-1), { at: 1000, code: 6, text: "no # here", enforced: true, apiVersion: 700 });
    });
});

describe("a sign-in", () => {
    let fake;
    const signIn = () => loginWithCredentials({ ...FAKE_CREDENTIALS }, null, { ownId: FAKE.ownId });
    const refused = (code) => ({ sealedEnvelope: { error_code: code, error_message: "refused", data: null } });

    beforeEach(() => {
        rmSync(fileOf(), { force: true });
        clearSession();
    });
    afterEach(() => {
        clearSession();
        fake?.uninstall();
        fake = null;
        rmSync(fileOf(), { force: true });
    });

    it("that works remembers the value and goes on; back to off is remembered too", async () => {
        const told = [];
        const stop = watchClientCheck(FAKE.ownId, () => told.push(clientCheckRecord(FAKE.ownId)?.enforced));
        fake = installFakeZalo({ settings: ON });
        await signIn();
        assert.equal(clientCheckRecord(FAKE.ownId)?.enforced, true);
        clearSession();
        await signIn();
        assert.deepEqual(told, [true], "told of the change, once");
        clearSession();
        fake.uninstall();
        fake = installFakeZalo({ settings: OFF });
        await signIn();
        assert.deepEqual(told, [true, false]);
        stop();
    });

    it("on an account without the setting records a starting point and tells nothing", async () => {
        fake = installFakeZalo();
        await signIn();
        const v = clientCheckStoreFor(FAKE.ownId).load();
        assert.equal(v.enforced, false);
        assert.equal(v.untold, null);
    });

    it("refused while it is on is named, asked once, keeps the server's code, and sends nothing for the check", async () => {
        fake = installFakeZalo({ settings: ON, loginScript: [refused(102)] });
        await assert.rejects(signIn(), (e) => {
            assert.ok(isClientCheckRefusal(e));
            assert.equal(e.code, 102);
            assert.ok(e.message.startsWith(CLIENT_CHECK_TEXT));
            assert.equal(reasonCode("failed", e.message), "CLIENT_CHECK_REQUIRED");
            return true;
        });
        assert.equal(fake.calls("getLoginInfo").length, 1);
        const [refusal] = clientCheckRecord(FAKE.ownId).refusals;
        assert.equal(refusal.code, 102);
        assert.equal(refusal.text, "refused");
        assert.equal(refusal.enforced, true);
        assert.ok(refusal.apiVersion > 0);
        const text = readFileSync(fileOf(), "utf8");
        for (const secret of [FAKE.ownId, FAKE_CREDENTIALS.imei])
            assert.ok(!text.includes(secret), "no id in the record");
        for (const r of fake.requests)
            assert.ok(!Object.keys(r.query ?? {}).some((k) => /attest|helper|app_meta/i.test(k)), r.path);
    });

    it("refused with the value only remembered from before is named too", async () => {
        clientCheckStoreFor(FAKE.ownId).save({ enforced: true, keys: {} });
        const silent = { body: { error_code: 0, error_message: "", data: { settings: {}, extra_ver: {} } } };
        fake = installFakeZalo({ serverInfoScript: [silent], loginScript: [refused(102)] });
        await assert.rejects(signIn(), isClientCheckRefusal);
    });

    it("refused while it is off, or for a reason of its own (a kick, a locked account), keeps its own meaning", async () => {
        for (const [settings, code] of [
            [OFF, 102],
            [ON, 600],
            [ON, 210],
        ]) {
            fake = installFakeZalo({ settings, loginScript: [refused(code)] });
            await assert.rejects(signIn(), (e) => !isClientCheckRefusal(e) && e.code === code, String(code));
            fake.uninstall();
            clearSession();
            rmSync(fileOf(), { force: true });
        }
    });
});

describe("login_notice", () => {
    const store = (value) => {
        let v = value;
        return {
            load: () => v,
            markTold: () => (v = { ...v, untold: null }),
            set: (next) => (v = next),
        };
    };
    const notices = (over = {}) => {
        const sent = [];
        let changed = () => {};
        const n = createLoginNotices({
            accountId: FAKE.ownId,
            emit: (e) => sent.push(e),
            checkStore: store(null),
            watch: (fn) => {
                changed = fn;
                return () => {};
            },
            now: () => 0,
            ...over,
        });
        n.start();
        return { n, sent, change: () => changed() };
    };

    it("tells once what changed, with its own code when the check was turned on, and warns while it is", () => {
        const checkStore = store({ enforced: false, untold: null });
        const a = notices({ checkStore });
        assert.deepEqual(a.sent, []);
        const changes = [{ setting: "app_helper.enforce", from: false, to: true }];
        checkStore.set({ enforced: true, untold: { enforced: true, changes } });
        a.change();
        a.change();
        assert.deepEqual(a.sent, [
            {
                event: "login_notice",
                accountId: FAKE.ownId,
                code: "CLIENT_CHECK_ENFORCED",
                text: LOGIN_NOTICES.CLIENT_CHECK_ENFORCED,
                changes,
                at: "1970-01-01T00:00:00.000Z",
            },
        ]);
        const b = notices({ checkStore });
        assert.deepEqual(b.sent, [], "not again after a restart");
        assert.deepEqual(b.n.active(), ["CLIENT_CHECK_ENFORCED"]);
        checkStore.set({ enforced: false, untold: { enforced: false, changes } });
        b.change();
        assert.deepEqual(b.n.active(), []);
        assert.deepEqual(
            b.sent.map((e) => e.code),
            ["CLIENT_CHECK_CHANGED"],
        );
    });

    it("tells when this device left the list, or the list names another phone", () => {
        const saved = { masterId: "m1", companionId: 5, savedAt: 1000 };
        const { n, sent } = notices({ loadIdentity: () => saved });
        n.noteDevices({ masterId: "m1", companions: [{ id: "5" }] }, 2000);
        assert.deepEqual(sent, []);
        n.noteDevices({ masterId: "m1", companions: [] }, 900);
        assert.deepEqual(sent, [], "a list from before the link says nothing");
        n.noteDevices({ masterId: "m2", companions: [{ id: 6 }] }, 2001);
        n.noteDevices({ masterId: "m2", companions: [{ id: 6 }] }, 2002);
        assert.deepEqual(
            sent.map((e) => e.code),
            ["DEVICE_REMOVED", "PRIMARY_DEVICE_CHANGED"],
        );
    });

    it("cannot tell without a list or a linked identity", () => {
        assert.equal(deviceListVerdict(null, { companionId: 5 }), null);
        assert.equal(deviceListVerdict({ companions: [] }, null), null);
        assert.deepEqual(deviceListVerdict({ companions: [] }, { companionId: null, masterId: null }), {
            DEVICE_REMOVED: false,
            PRIMARY_DEVICE_CHANGED: false,
        });
    });
});
