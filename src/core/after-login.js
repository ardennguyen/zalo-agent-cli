/**
 * What a QR login left for the account's daemon to finish: the phone's "sync messages" offer and the zCloud key.
 *
 * A person's `zalo-agent login` does both itself, on a socket of its own (src/commands/login.js). A login that ends
 * at the saved session (`login --session-only`, as `fleet serve`'s QR add runs it) opens no socket, because the
 * account's daemon starts right after and holds the account's one socket. So the login writes what the person chose
 * into `<account dir>/after-login.json` (0600):
 *
 *     {"v": 1, "at": <login time, ms>, "newDevice": bool,
 *      "offer": {"restore": bool, "days": number|null},   // present while the offer is still to be read
 *      "cloudKey": true}                                   // present while the key is still to be fetched
 *
 * `restore` is false only for `--no-sync` (report, do not restore). Nothing in it is a secret: the offer's key is
 * read by the daemon from the account's control queue, never written here.
 *
 * The daemon (`listen` and `mcp start` alike, AGENTS.md section 13) runs the steps on its handshake, each under the
 * stage lock, the offer first because its key is short-lived:
 *
 * - **offer**: read the control queues as the login would ({@link readLoginOffer}). Ticked, with a key fresh enough
 *   that the phone does not ask again: restore through the daemon's own `messages` stage with that key (no tap: the
 *   tick was the person's consent at the login). Ticked but too old, or a key for another client, or not ticked: the
 *   daemon starts nothing and logs the `sync` to run (the daemon never starts a phone prompt on its own).
 * - **cloudKey**: when the account keeps files in zCloud and no key is stored, register this engine's device and fetch
 *   the key over the daemon's socket, as the login would; zCloud files open at once.
 *
 * The zCloud key is also fetched without any login file, as Zalo does on every session (owner decision 2026-12-21):
 *
 * - **each handshake**: no key stored and the account wants one (a paid plan, or files still in zCloud): fetch it. A
 *   try that failed is not repeated for {@link CLOUD_KEY_RETRY_AFTER_MS} unless a plan event or a manual request comes.
 * - **plan events** (cmd 601 `personal_cloud`): `pcloud_setup_completed` fetches the key even when one is held (a new
 *   plan may bring a new key); `pcloud_change_plan` to a paid plan fetches it when none is held. A free plan keeps the
 *   key while zCloud still holds files (Zalo drops it; the key is still what opens those files).
 * - **manual**: `cloud key setup --confirm` beside a running daemon runs the same step on the daemon's socket (its
 *   `cloud-key` stage, src/core/daemon-sync.js).
 *
 * The phone answers a registered device without a prompt. When it refuses (`user_action` 0), the refusal is kept in
 * `<account dir>/cloud-key-auto.json` and the handshake check does not ask again until a plan event or a manual
 * request. Each request is one content-free line in daemon.log.
 *
 * A step that finished (whatever it found) is removed from the file, and the file goes with the last one; a step that
 * failed (no answer from a queue, the restore or the key request threw) stays for the next handshake. A step is never
 * run twice: one run at a time, and a removed step is gone. A person's own login (without `--session-only`) removes
 * the file, since it does both steps itself.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import { noteCloudPlan } from "./cloud-proof.js";
import { classifyLoginOffer, collectControls, readLoginOffer } from "./sync-v2/auto-sync.js";
import { CMD_AUTHEN } from "../zalo/listener/socket-tap.js";
import { readControls } from "../zalo/queues/control-queue.js";

/** The control push that carries the zCloud plan events. */
const CMD_PUSH_CONTROLS = 601;

/** After a failed automatic key request, the handshake check waits this long (a plan event or a request does not). */
export const CLOUD_KEY_RETRY_AFTER_MS = 6 * 3600_000;
/** How long an automatic key request waits for the phone's answer (it is re-sent 3 times, 5 s apart, meanwhile). */
export const CLOUD_KEY_AUTO_WAIT_MS = 60_000;
/** A plan event older than this (replayed from the queue after a long stop) starts nothing. */
export const PLAN_EVENT_MAX_AGE_MS = 24 * 3600_000;
/** The plan codes a `pcloud_change_plan` names for a paid plan or its grace period (as cloudKeyWanted reads them). */
const PAID_PLANS = new Set([0, 100]);
/** The wait asked for, else the manual default (the request's own), else {@link CLOUD_KEY_AUTO_WAIT_MS}. */
const waitFor = (reason, waitMs) =>
    Number(waitMs) > 0 ? Number(waitMs) : reason === "manual" ? undefined : CLOUD_KEY_AUTO_WAIT_MS;
/** The file that keeps the phone's refusal of an automatic key request, in the account folder. */
export const CLOUD_KEY_AUTO_FILE = "cloud-key-auto.json";

/**
 * When the phone last refused a zCloud key request, or null.
 *
 * @param {string} accountDir
 * @returns {number|null}
 */
export function readCloudKeyRefusal(accountDir) {
    try {
        const at = Number(JSON.parse(readFileSync(join(accountDir, CLOUD_KEY_AUTO_FILE), "utf8"))?.refusedAt);
        return Number.isFinite(at) && at > 0 ? at : null;
    } catch {
        return null;
    }
}

/**
 * Keep the phone's refusal, so the handshake check does not ask again.
 *
 * @param {string} accountDir
 * @param {number} at
 */
export function recordCloudKeyRefusal(accountDir, at) {
    const body = JSON.stringify({ v: 1, refusedAt: at }, null, 2) + "\n";
    writeFileAtomic(join(accountDir, CLOUD_KEY_AUTO_FILE), body, { mode: 0o600 });
}

/** Forget a refusal (the key was fetched). @param {string} accountDir */
export function clearCloudKeyRefusal(accountDir) {
    try {
        rmSync(join(accountDir, CLOUD_KEY_AUTO_FILE), { force: true });
    } catch {
        /* gone */
    }
}

/** The file, in the account folder. */
export const AFTER_LOGIN_FILE = "after-login.json";

/** @param {string} accountDir */
export const afterLoginPath = (accountDir) => join(accountDir, AFTER_LOGIN_FILE);

/**
 * Leave the offer check and the key fetch to the daemon.
 *
 * @param {string} accountDir
 * @param {{at: number, newDevice?: boolean, restore?: boolean, days?: number|null, cloudKey?: boolean}} o -
 *   `restore` false: `--no-sync`; `cloudKey` false: `--no-cloud-key` (then no key step)
 * @returns {object} what was written
 */
export function writeAfterLogin(accountDir, { at, newDevice = false, restore = true, days = null, cloudKey = true }) {
    const state = {
        v: 1,
        at,
        newDevice: Boolean(newDevice),
        offer: { restore: restore !== false, days: Number.isInteger(days) && days > 0 ? days : null },
        ...(cloudKey !== false ? { cloudKey: true } : {}),
    };
    writeFileAtomic(afterLoginPath(accountDir), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    return state;
}

/**
 * The steps still to do, or null when there are none (no file, or one that cannot be read).
 *
 * @param {string} accountDir
 * @returns {{at: number, newDevice: boolean, offer?: {restore: boolean, days: number|null}, cloudKey?: true}|null}
 */
export function readAfterLogin(accountDir) {
    try {
        const s = JSON.parse(readFileSync(afterLoginPath(accountDir), "utf8"));
        if (!s || typeof s !== "object" || (!s.offer && !s.cloudKey)) return null;
        return s;
    } catch {
        return null;
    }
}

/**
 * Remove one finished step; the file goes with the last.
 *
 * @param {string} accountDir
 * @param {"offer"|"cloudKey"} step
 */
export function clearAfterLoginStep(accountDir, step) {
    const s = readAfterLogin(accountDir);
    if (!s) return clearAfterLogin(accountDir);
    delete s[step];
    if (!s.offer && !s.cloudKey) return clearAfterLogin(accountDir);
    writeFileAtomic(afterLoginPath(accountDir), JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}

/** Remove the file (a person's own login does both steps itself). @param {string} accountDir */
export function clearAfterLogin(accountDir) {
    try {
        rmSync(afterLoginPath(accountDir), { force: true });
    } catch {
        /* gone */
    }
}

/** The saved cursor of a control queue, as `listen` keeps it (src/core/self-heal.js), or null. */
async function savedCursorOf() {
    const { getSyncState } = await import("./db.js");
    const { cursorKey } = await import("./self-heal.js");
    return (queueName) => {
        try {
            const saved = JSON.parse(getSyncState(cursorKey(queueName)) ?? "null");
            return /^\d+$/.test(String(saved?.id ?? "")) ? String(saved.id) : null;
        } catch {
            return null;
        }
    };
}

/** The key step's default parts: lazy, so a daemon with nothing to do loads none of the key stack. */
const defaultKeySteps = {
    stored: async (ownId) => (await import("./cloud-key-store.js")).cloudKeyStatus(ownId).stored,
    wanted: async (api) => (await import("./cloud-key-setup.js")).accountWantsCloudKey(api),
    obtain: async (o) => (await import("./cloud-key-setup.js")).obtainCloudKey(o),
};

/**
 * Run what a `login --session-only` left, on this daemon's socket, on every handshake while anything is left.
 *
 * @param {object} p
 * @param {{on: Function, auth?: Function}} p.tap - the daemon's socket tap
 * @param {() => object} p.getApi - the daemon's current api
 * @param {string} p.accountDir
 * @param {string} p.ownId
 * @param {{acquire: (stage: string) => Promise<() => void>}} p.lock - the daemon's stage lock
 * @param {(params: object, onEvent: Function, signal: undefined, internal: {tempKey: string}) => Promise<object>}
 *   p.restore - the daemon's `messages` stage (src/core/daemon-sync.js)
 * @param {(line: string) => void} [p.log]
 * @param {(ownId: string) => {ok: boolean, message?: string}} [p.checkRoom] - the disk/quota check before a restore
 * @param {(queueName: string) => string|null} [p.cursorOf] - default: the saved cursors in the account's cache
 * @param {{stored: Function, wanted: Function, obtain: Function}} [p.keySteps] - replaceable in a test
 * @param {object} [p.offerTiming] - `authWaitMs`, `pageTimeoutMs`, `pullWaitMs` for {@link readLoginOffer}
 * @param {number} [p.delayMs] - after a handshake, before the steps (the socket settles)
 * @param {() => number} [p.now]
 * @param {number} [p.eventDelayMs] - after a plan event, before the key request (the phone finishes its side)
 * @returns {{run: () => Promise<{offer?: string, cloudKey?: string}|null>,
 *   keyCheck: (reason: "session"|"setup-completed"|"plan-paid") => Promise<object>,
 *   cloudKeyStage: (params?: {slot?: number, waitMs?: number}) => Promise<object>}} `run` is the login's steps a
 *   handshake schedules (null with no file); `keyCheck` the automatic key step, under the stage lock;
 *   `cloudKeyStage` the manual request, for the daemon's `cloud-key` stage (the channel holds the lock)
 */
export function attachAfterLogin({
    tap,
    getApi,
    accountDir,
    ownId,
    lock,
    restore,
    log = () => {},
    checkRoom = null,
    cursorOf = null,
    keySteps = defaultKeySteps,
    offerTiming = {},
    delayMs = 1000,
    now = () => Date.now(),
    eventDelayMs = 2000,
}) {
    const say = (m) => log(`[after-login] ${m}`);
    let running = null;
    // The last automatic key request that failed (not a refusal): the handshake check waits after it.
    let keyFailedAt = null;
    // The controls the socket brings, from the first handshake on: the offer can arrive as a push, or in a page the
    // daemon's own catch-up reads, before this step reads the queues itself.
    let collector = readAfterLogin(accountDir)?.offer ? collectControls(tap) : null;

    /** @returns {Promise<{done: boolean, status: string}>} */
    async function offerStep(state, api) {
        collector ??= collectControls(tap);
        const { offer, pulls } = await readLoginOffer({
            listener: api.listener,
            tap,
            entries: collector.entries,
            cursorOf: cursorOf ?? (await savedCursorOf()),
            now,
            ...offerTiming,
        });
        if (offer.status !== "ticked") {
            // Not ticked is only known when the queues answered; a read that got no answer is tried again.
            const unread = pulls.length > 0 && pulls.every((p) => p.reason === "timeout" || p.reason === "error");
            if (offer.status === "none" && unread) {
                say("the control queues did not answer; the 'sync messages' check is tried again on the next start");
                return { done: false, status: "unread" };
            }
            say(
                {
                    none: "'sync messages' was not ticked at the login: nothing to restore (`zalo-agent sync` restores later, with a tap on the phone)",
                    late: "'sync messages' was ticked, but too long ago to restore without a tap; nothing was started (run `zalo-agent sync`)",
                    "other-client": "the phone's 'sync messages' offer was for another client; nothing was started",
                }[offer.status] ?? `offer: ${offer.status}`,
            );
            return { done: true, status: offer.status };
        }
        if (!state.offer.restore) {
            say("'sync messages' was ticked; not restored (the login said --no-sync)");
            return { done: true, status: "declined" };
        }
        const room = checkRoom?.(ownId);
        if (room && !room.ok) {
            say(
                `'sync messages' was ticked; not restored: ${room.message} (run \`zalo-agent sync\` once there is room)`,
            );
            return { done: true, status: "no-room" };
        }
        // Checked again right before the request: a key the phone no longer honors would make it ask, and this
        // daemon never starts a phone prompt on its own.
        const fresh = classifyLoginOffer(
            collector.entries.map((e) => e.control),
            { now: now() },
        );
        if (fresh.status !== "ticked") {
            say(
                "'sync messages' was ticked, but its key is too old now to restore without a tap; run `zalo-agent sync`",
            );
            return { done: true, status: "late" };
        }
        say(`'sync messages' was ticked ${Math.round(fresh.ageMs / 1000)} s ago: restoring with its key (no tap)`);
        const result = await restore({ days: state.offer.days ?? null }, (e) => e?.detail && say(e.detail), undefined, {
            tempKey: fresh.tempKey,
        });
        say(`restore: ${result?.reason ?? "done"}, ${result?.messagesSaved ?? 0} message(s) saved`);
        return { done: true, status: "restored" };
    }

    /**
     * The one zCloud key step behind every trigger; the caller holds the stage lock. Writes one content-free line to
     * the log for each request it sends.
     *
     * - `login` / `session`: only with no key stored, the account wanting one and no refusal kept (`session` also
     *   waits {@link CLOUD_KEY_RETRY_AFTER_MS} after a failed try)
     * - `plan-paid`: with no key stored; `setup-completed` and `manual`: always (the key is fetched again)
     *
     * @param {object} api
     * @param {"login"|"session"|"plan-paid"|"setup-completed"|"manual"} reason
     * @param {{slot?: number, waitMs?: number}} [o]
     * @returns {Promise<{status: string, keyVersion?: number|null, error?: string}>} status: fetched, refused,
     *   failed, or why nothing was asked (stored-already, not-wanted, refused-before, backing-off)
     */
    async function fetchKey(api, reason, o = {}) {
        const force = reason === "setup-completed" || reason === "manual";
        const auto = reason === "login" || reason === "session";
        if (!force && (await keySteps.stored(ownId))) return { status: "stored-already" };
        if (auto && readCloudKeyRefusal(accountDir)) return { status: "refused-before" };
        if (reason === "session" && keyFailedAt !== null && now() - keyFailedAt < CLOUD_KEY_RETRY_AFTER_MS)
            return { status: "backing-off" };
        if (auto && !(await keySteps.wanted(api))) return { status: "not-wanted" };
        try {
            const { keyVersion = null } =
                (await keySteps.obtain({
                    api,
                    ownId,
                    send: (payload) => api.listener.sendWs(payload),
                    tap,
                    ...(Number.isInteger(o.slot) ? { slot: o.slot } : {}),
                    waitMs: waitFor(reason, o.waitMs),
                    onDecryptRetry: (e) => say(`zCloud key (${reason}): the reply did not decrypt (${e?.name}); again`),
                })) ?? {};
            keyFailedAt = null;
            clearCloudKeyRefusal(accountDir);
            say(`zCloud key (${reason}): fetched and sealed, version ${keyVersion ?? "?"}; zCloud files open now`);
            return { status: "fetched", keyVersion };
        } catch (e) {
            const name = e?.name || "Error";
            if (name === "CloudKeyRefusedError") {
                recordCloudKeyRefusal(accountDir, now());
                say(`zCloud key (${reason}): the phone refused; asked again on a plan event or \`cloud key setup\``);
                return { status: "refused", error: name };
            }
            keyFailedAt = now();
            say(`zCloud key (${reason}): failed (${name})`);
            return { status: "failed", error: name };
        }
    }

    /** @returns {Promise<{done: boolean, status: string}>} a failed request stays for the next start */
    async function keyStep(api) {
        const r = await fetchKey(api, "login");
        // A failed request stays for the next start; anything else is settled here, and the handshake check takes
        // over from now on (a plan bought later is still fetched: "not-wanted" is not final).
        return { done: r.status !== "failed", status: r.status };
    }

    async function runOnce() {
        const state = readAfterLogin(accountDir);
        if (!state) {
            collector?.stop();
            collector = null;
            return null;
        }
        const out = {};
        for (const [step, body] of [
            ["offer", (api) => offerStep(state, api)],
            ["cloudKey", (api) => keyStep(api)],
        ]) {
            if (!state[step]) continue;
            const api = getApi();
            if (!api?.listener) return out;
            const release = await lock.acquire(step === "offer" ? "after-login-sync" : "after-login-cloud-key");
            try {
                const r = await body(api);
                out[step] = r.status;
                if (r.done) clearAfterLoginStep(accountDir, step);
            } catch (e) {
                out[step] = "failed";
                say(
                    `${step === "offer" ? "the 'sync messages' step" : "the zCloud key"} failed: ${e?.message || e}; tried again on the next start`,
                );
            } finally {
                release();
            }
            if (step === "offer" && !readAfterLogin(accountDir)?.offer) {
                collector?.stop();
                collector = null;
            }
        }
        return out;
    }

    const run = () => {
        // One run at a time: a handshake while one runs joins it.
        running ??= runOnce().finally(() => {
            running = null;
        });
        return running;
    };

    // A key check asked while the same one waits for the lock joins it.
    const waiting = new Map();
    /** The automatic key step under the stage lock. @param {"session"|"setup-completed"|"plan-paid"} reason */
    const keyCheck = (reason) => {
        if (waiting.has(reason)) return waiting.get(reason);
        const leave = () => waiting.get(reason) === p && waiting.delete(reason);
        const p = (async () => {
            if (!getApi()?.listener) return { status: "no-socket" };
            const release = await lock.acquire("after-login-cloud-key");
            leave();
            try {
                const api = getApi();
                return api?.listener ? await fetchKey(api, reason) : { status: "no-socket" };
            } finally {
                release();
            }
        })().finally(leave);
        waiting.set(reason, p);
        return p;
    };

    /**
     * The manual request (`cloud key setup --confirm` beside this daemon): the channel's `cloud-key` stage holds the
     * stage lock already.
     *
     * @param {{slot?: number, waitMs?: number}} [params]
     * @returns {Promise<{stored: boolean, keyVersion: number|null, status: string, error?: string}>}
     */
    const cloudKeyStage = async (params = {}) => {
        const api = getApi();
        if (!api?.listener) throw new Error("this daemon has no listener to request the zCloud key on");
        const r = await fetchKey(api, "manual", params);
        return {
            stored: r.status === "fetched",
            keyVersion: r.keyVersion ?? null,
            status: r.status,
            ...(r.error ? { error: r.error } : {}),
        };
    };

    // Every handshake: the login's steps when its file is there, then (unless the login's key step just ran) the
    // session's key check, as Zalo checks at every start.
    tap.on(CMD_AUTHEN, () => {
        const t = setTimeout(async () => {
            try {
                const out = existsSync(afterLoginPath(accountDir)) ? await run() : null;
                if (out && "cloudKey" in out) return;
                await keyCheck("session");
            } catch (e) {
                say(`the zCloud key check failed: ${e?.name || "Error"}`);
            }
        }, delayMs);
        t.unref?.();
    });

    // Plan events (cmd 601 `personal_cloud`): the last `pcloud_change_plan` of a frame counts, as Zalo reads them.
    tap.on(CMD_PUSH_CONTROLS, (frame) => {
        let reason = null;
        for (const c of readControls(frame?.data)) {
            if (c.actType !== "personal_cloud") continue;
            if (c.ts !== null && now() - c.ts > PLAN_EVENT_MAX_AGE_MS) continue;
            if (c.act === "pcloud_setup_completed") reason = "setup-completed";
            if (c.act === "pcloud_change_plan") noteCloudPlan(c.data?.plan);
            if (c.act === "pcloud_change_plan" && reason !== "setup-completed")
                reason = PAID_PLANS.has(Number(c.data?.plan)) ? "plan-paid" : null;
        }
        if (!reason) return;
        say(`zCloud plan event: ${reason}`);
        const t = setTimeout(() => void keyCheck(reason).catch(() => {}), eventDelayMs);
        t.unref?.();
    });

    return { run, keyCheck, cloudKeyStage };
}
