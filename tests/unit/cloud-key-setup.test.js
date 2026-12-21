/**
 * When a login fetches the zCloud key (src/core/cloud-key-setup.js): only for an account that has something the key
 * opens; and a reply that does not decrypt is asked for once more on the same device. Offline.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { cloudKeyWanted, obtainCloudKey } from "../../src/core/cloud-key-setup.js";
import { CloudKeyDecryptError } from "../../src/zalo/e2ee/index.js";

// Every test in this file runs in the sandbox: a failing hook fails them all.
before(() => assertSandboxed(SANDBOX_CONFIG_DIR));

describe("cloudKeyWanted", () => {
    it("wants the key on a zCloud plan or in its grace period", () => {
        assert.equal(cloudKeyWanted({ planCode: 0, usageBytes: 0 }), true);
        assert.equal(cloudKeyWanted({ planCode: 100, usageBytes: 0 }), true);
    });

    it("wants it after the plan lapsed while files are still kept, and not on a free account that never used zCloud", () => {
        assert.equal(cloudKeyWanted({ planCode: 69, usageBytes: 1024 }), true);
        assert.equal(cloudKeyWanted({ planCode: -1, usageBytes: 0 }), false);
        assert.equal(cloudKeyWanted({ planCode: -1, usageBytes: null }), false);
    });

    it("treats an unreadable answer as no", () => {
        assert.equal(cloudKeyWanted(null), false);
        assert.equal(cloudKeyWanted({}), false);
    });
});

/**
 * obtainCloudKey over fake parts: a device already stored and still served for the slot, a registration that records
 * the store it ran on, and a key request that answers from `replies` (an error to throw, or the result).
 */
function fakeParts(replies) {
    const calls = { register: [], receive: 0, saved: 0, loaded: 0 };
    const stored = { deviceId: 1, registrationId: 77, store: { tag: "stored" } };
    const parts = {
        hasDevice: () => true,
        loadDevice: () => {
            calls.loaded++;
            return { ...stored, store: { tag: `loaded-${calls.loaded}` } };
        },
        createDevice: async () => assert.fail("the stored device is reused"),
        saveDevice: () => calls.saved++,
        markSubmitted: () => {},
        bundleOf: (d) => ({ of: d.store.tag }),
        getKeyId: async () => ({ data: { keyId: 77 } }),
        register: async (o) => {
            calls.register.push(o.store.tag);
            return { keyMatches: true, subdevices: { built: [] } };
        },
        receive: async () => {
            calls.receive++;
            const next = replies.shift();
            if (next instanceof Error) throw next;
            return next;
        },
        subscribe: () => () => () => {},
    };
    return { parts, calls };
}

describe("obtainCloudKey: a reply that does not decrypt", () => {
    const args = (parts, extra = {}) => ({ api: {}, ownId: "1001", send: () => {}, tap: {}, slot: 1, parts, ...extra });

    it("is asked for once more on the same stored device, its sessions built again first", async () => {
        const { parts, calls } = fakeParts([new CloudKeyDecryptError("bad MAC"), { keyVersion: 6 }]);
        let retried = 0;
        const out = await obtainCloudKey(args(parts, { onDecryptRetry: () => retried++ }));
        assert.equal(out.keyVersion, 6);
        assert.equal(out.decryptRetried, true);
        assert.equal(retried, 1);
        assert.equal(calls.receive, 2);
        // The first registration on the stored device, the second on the same device as stored after the first try.
        assert.deepEqual(calls.register, ["loaded-1", "loaded-2"]);
        assert.ok(calls.saved >= 2);
    });

    it("fails when the second reply does not decrypt either, and never retries another error", async () => {
        const twice = fakeParts([new CloudKeyDecryptError("bad MAC"), new CloudKeyDecryptError("bad MAC")]);
        await assert.rejects(obtainCloudKey(args(twice.parts)), CloudKeyDecryptError);
        assert.equal(twice.calls.receive, 2);

        const timeout = new Error("no reply from the phone");
        const other = fakeParts([timeout, { keyVersion: 1 }]);
        await assert.rejects(obtainCloudKey(args(other.parts)), (e) => e === timeout);
        assert.equal(other.calls.receive, 1);
        assert.equal(other.calls.register.length, 1);
    });

    it("a reply that decrypts at once is not asked for again", async () => {
        const { parts, calls } = fakeParts([{ keyVersion: 2 }]);
        const out = await obtainCloudKey(args(parts));
        assert.deepEqual([out.keyVersion, out.decryptRetried, calls.receive], [2, false, 1]);
    });
});
