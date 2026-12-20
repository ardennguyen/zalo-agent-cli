/**
 * The zCloud key fetched by a running daemon on its own, as Zalo does (src/core/after-login.js; owner decision
 * 2026-12-21): at each handshake with no login file while no key is stored and the account wants one, on the plan
 * events (cmd 601 `personal_cloud`), never again after a phone refusal until a plan event or a manual request, and
 * the manual request a `cloud key setup` beside the daemon sends (its `cloud-key` stage).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAccountDir } from "../../src/core/credentials.js";
import { createStageLock } from "../../src/core/daemon-channel.js";
import { createSyncRunners } from "../../src/core/daemon-sync.js";
import {
    CLOUD_KEY_AUTO_FILE,
    CLOUD_KEY_RETRY_AFTER_MS,
    afterLoginPath,
    attachAfterLogin,
    readCloudKeyRefusal,
} from "../../src/core/after-login.js";

const NOW = Date.UTC(2026, 11, 21, 8, 0, 0);
let n = 0;
/** A fresh account folder (repeated-digit ids: fakes by the no-real-ids convention). */
function account() {
    const ownId = String(1000000000000000900n + BigInt(n++));
    mkdirSync(getAccountDir(ownId), { recursive: true });
    return { ownId, dir: getAccountDir(ownId) };
}

before(() => assertSandboxed(SANDBOX_CONFIG_DIR));

/** A refusal as the key transfer raises it (matched by name). */
class CloudKeyRefusedError extends Error {
    constructor() {
        super("the phone refused the cloud-key request");
        this.name = "CloudKeyRefusedError";
    }
}

/**
 * A daemon with no login file: a tap that can be fed handshakes and 601 frames, and key parts whose `obtain` answers
 * from `answers` (a value, or an error to throw), storing the key on success.
 */
function rig({ stored = false, wanted = true, answers = [] } = {}) {
    const acc = account();
    const subs = new Map();
    const tap = {
        on(cmd, fn) {
            if (!subs.has(cmd)) subs.set(cmd, new Set());
            subs.get(cmd).add(fn);
            return () => subs.get(cmd)?.delete(fn);
        },
        emit(cmd, frame) {
            for (const fn of [...(subs.get(cmd) ?? [])]) fn(frame);
        },
    };
    const state = { stored, obtains: [], wantedAsked: 0, clock: NOW, log: [] };
    const queue = [...answers];
    const handle = attachAfterLogin({
        tap,
        getApi: () => ({ listener: { sendWs() {} } }),
        accountDir: acc.dir,
        ownId: acc.ownId,
        lock: createStageLock(),
        restore: async () => ({ reason: "complete" }),
        cursorOf: () => null,
        keySteps: {
            stored: async () => state.stored,
            wanted: async () => {
                state.wantedAsked++;
                return wanted;
            },
            obtain: async (o) => {
                state.obtains.push({ slot: o.slot, waitMs: o.waitMs });
                const next = queue.length ? queue.shift() : { keyVersion: 3 };
                if (next instanceof Error) throw next;
                state.stored = true;
                return next;
            },
        },
        delayMs: 0,
        eventDelayMs: 0,
        now: () => state.clock,
        log: (line) => state.log.push(line),
    });
    return { ...acc, tap, handle, state };
}

const handshake = (r) => r.tap.emit(1, { cmd: 1, subCmd: 1, data: {} });

/** A 601 frame of `personal_cloud` controls. */
const planFrame = (...controls) => ({
    cmd: 601,
    data: {
        controls: controls.map(({ act, data = {}, ts = NOW - 1000 }, i) => ({
            actionId: String(i + 1),
            content: { act_type: "personal_cloud", act, ts, data: JSON.stringify(data) },
        })),
    },
});

/** Wait (bounded) until `cond` holds, then a little longer for anything that should NOT happen. */
async function settle(cond = () => false, ms = 1500) {
    const deadline = Date.now() + ms;
    while (!cond() && Date.now() < deadline) await new Promise((x) => setTimeout(x, 5));
    await new Promise((x) => setTimeout(x, 30));
}

describe("the daemon's zCloud key check on each session", () => {
    it("a handshake with no login file fetches the key when none is stored and the account wants one", async () => {
        const r = rig();
        assert.equal(existsSync(afterLoginPath(r.dir)), false);
        handshake(r);
        await settle(() => r.state.obtains.length > 0);
        assert.equal(r.state.obtains.length, 1);
        assert.equal(r.state.stored, true);
        assert.ok(r.state.obtains[0].waitMs > 0, "an automatic request waits a bounded time");
        assert.ok(r.state.log.some((l) => /zCloud key \(session\): fetched and sealed, version 3/.test(l)));
        // The next handshake finds the key stored: nothing is asked.
        handshake(r);
        await settle();
        assert.equal(r.state.obtains.length, 1);
    });

    it("asks nothing when a key is stored, or when the account has no plan and no files in zCloud", async () => {
        const held = rig({ stored: true });
        assert.deepEqual(await held.handle.keyCheck("session"), { status: "stored-already" });
        assert.equal(held.state.wantedAsked, 0);
        const free = rig({ wanted: false });
        assert.deepEqual(await free.handle.keyCheck("session"), { status: "not-wanted" });
        assert.equal(free.state.obtains.length, 0);
        // "not-wanted" is not final: the account that buys a plan later is fetched on a later session.
        const later = rig({ wanted: false });
        await later.handle.keyCheck("session");
        assert.equal(later.state.wantedAsked, 1);
        await later.handle.keyCheck("session");
        assert.equal(later.state.wantedAsked, 2);
    });

    it("waits 6 hours after a failed try, unless a plan event comes", async () => {
        const r = rig({ answers: [new Error("no answer"), { keyVersion: 4 }] });
        assert.equal((await r.handle.keyCheck("session")).status, "failed");
        assert.ok(r.state.log.some((l) => l.endsWith("zCloud key (session): failed (Error)")));
        assert.deepEqual(await r.handle.keyCheck("session"), { status: "backing-off" });
        r.state.clock += CLOUD_KEY_RETRY_AFTER_MS;
        assert.deepEqual(await r.handle.keyCheck("session"), { status: "fetched", keyVersion: 4 });
        assert.equal(r.state.obtains.length, 2);

        const e = rig({ answers: [new Error("no answer")] });
        await e.handle.keyCheck("session");
        assert.equal((await e.handle.keyCheck("plan-paid")).status, "fetched", "a plan event does not wait");
    });

    it("a phone refusal is kept and not asked again on a session; a plan event or a manual request asks again", async () => {
        const r = rig({ answers: [new CloudKeyRefusedError()] });
        assert.equal((await r.handle.keyCheck("session")).status, "refused");
        assert.equal(readCloudKeyRefusal(r.dir), NOW);
        assert.ok(existsSync(join(r.dir, CLOUD_KEY_AUTO_FILE)));
        r.state.clock += 7 * CLOUD_KEY_RETRY_AFTER_MS;
        assert.deepEqual(await r.handle.keyCheck("session"), { status: "refused-before" });
        assert.equal(r.state.obtains.length, 1);
        // A plan event asks again; a key fetched forgets the refusal.
        assert.equal((await r.handle.keyCheck("plan-paid")).status, "fetched");
        assert.equal(readCloudKeyRefusal(r.dir), null);

        const m = rig({ answers: [new CloudKeyRefusedError()] });
        await m.handle.keyCheck("session");
        const res = await m.handle.cloudKeyStage({});
        assert.deepEqual(res, { stored: true, keyVersion: 3, status: "fetched" });
    });
});

describe("the zCloud plan events", () => {
    it("pcloud_setup_completed fetches the key even when one is held", async () => {
        const r = rig({ stored: true });
        r.tap.emit(601, planFrame({ act: "pcloud_setup_completed" }));
        await settle(() => r.state.obtains.length > 0);
        assert.equal(r.state.obtains.length, 1);
        assert.ok(r.state.log.some((l) => /zCloud key \(setup-completed\): fetched/.test(l)));
    });

    it("pcloud_change_plan to a paid plan fetches it when none is held, and not when one is", async () => {
        const r = rig({ wanted: false });
        r.tap.emit(601, planFrame({ act: "pcloud_change_plan", data: { plan: 0 } }));
        await settle(() => r.state.obtains.length > 0);
        assert.equal(r.state.obtains.length, 1, "the event says the plan is paid: no quota check needed");
        assert.equal(r.state.wantedAsked, 0);

        const held = rig({ stored: true });
        held.tap.emit(601, planFrame({ act: "pcloud_change_plan", data: { plan: 100 } }));
        await settle();
        assert.equal(held.state.obtains.length, 0);
    });

    it("a free plan, a paid plan changed back to free in the same frame, or an old replayed event starts nothing", async () => {
        const r = rig();
        r.tap.emit(601, planFrame({ act: "pcloud_change_plan", data: { plan: -1 } }));
        r.tap.emit(
            601,
            planFrame(
                { act: "pcloud_change_plan", data: { plan: 0 } },
                { act: "pcloud_change_plan", data: { plan: 69 } },
            ),
        );
        r.tap.emit(601, planFrame({ act: "pcloud_setup_completed", ts: NOW - 3 * 24 * 3600_000 }));
        r.tap.emit(601, { cmd: 601, data: { controls: [{ content: { act_type: "other", act: "x" } }] } });
        await settle();
        assert.equal(r.state.obtains.length, 0);
        assert.equal(r.state.stored, false, "a free plan does not delete anything either");
    });
});

describe("the manual request beside a running daemon (its `cloud-key` stage)", () => {
    it("runs the key step even with a key held, with the slot and wait asked for, and says why when none came", async () => {
        const r = rig({ stored: true, answers: [{ keyVersion: 5 }, new Error("x")] });
        const runners = createSyncRunners({
            getApi: () => ({ listener: {} }),
            accountName: r.ownId,
            cloudKey: (p) => r.handle.cloudKeyStage(p),
        });
        assert.deepEqual(await runners["cloud-key"]({ slot: 2, wait: 30 }), {
            stored: true,
            keyVersion: 5,
            status: "fetched",
        });
        assert.deepEqual(r.state.obtains[0], { slot: 2, waitMs: 30_000 });
        const failed = await runners["cloud-key"]({});
        assert.deepEqual(failed, { stored: false, keyVersion: null, status: "failed", error: "Error" });
    });

    it("a daemon without the key step runs no `cloud-key` stage", () => {
        const runners = createSyncRunners({ getApi: () => ({}), accountName: "1001" });
        assert.equal(runners["cloud-key"], undefined);
    });
});
