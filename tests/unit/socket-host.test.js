/**
 * The socket host (src/core/socket-host.js): what a daemon does around its supervised socket.
 *
 * The supervisor is replaced by a scripted stand-in so each decision can be driven directly: a kick
 * ends the daemon and nothing retries; a refused session or a stuck socket asks for a new login, at
 * the pace of Zalo's own retry table; a login Zalo keeps refusing ends the daemon; a login that
 * fails for lack of a network is asked again; maintenance waits.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    EXIT_CODE,
    MAX_REFUSED_LOGINS,
    REVOKED_LOGIN,
    classifyLoginFailure,
    createSocketHost,
} from "../../src/core/socket-host.js";
import { UNIT_TEMPLATE } from "../../src/core/fleet-templates.js";

/** A supervisor that does what it is told and records what was done to it. */
class FakeSupervisor extends EventEmitter {
    constructor(api) {
        super();
        this.api = api;
        this.calls = [];
    }
    start() {
        this.calls.push("start");
    }
    async stop() {
        this.calls.push("stop");
    }
    dispose() {
        this.calls.push("dispose");
    }
    continueChecking(window) {
        this.calls.push("continueChecking");
        this.watched = window;
    }
    status() {
        return { kickedVia: this.kickedVia ?? null };
    }
}

const loginError = (message, code) => Object.assign(new Error(message), code === undefined ? {} : { code });

describe("socket host", () => {
    let dir;
    let made; // every FakeSupervisor, in order
    let logs;
    let sleeps;
    let ended; // "kicked" | "revoked" | null
    let health;
    let stopping;

    beforeEach(() => {
        assertSandboxed(CONFIG_DIR);
        dir = mkdtempSync(join(tmpdir(), "zalo-host-"));
        made = [];
        logs = [];
        sleeps = [];
        ended = null;
        stopping = false;
        health = {
            states: [],
            noteSocketState(s) {
                this.states.push(s);
            },
        };
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    /** A host whose logins are scripted: each entry is an api object to return, or an Error to throw. */
    function host(script = [], extra = {}) {
        const queue = [...script];
        const h = createSocketHost({
            log: (level, message) => logs.push(`${level}: ${message}`),
            relogin: async () => {
                const next = queue.shift();
                if (next instanceof Error) throw next;
                return next ?? { id: "api-ok" };
            },
            onKicked: () => {
                ended = "kicked";
            },
            onRevoked: () => {
                ended = "revoked";
            },
            isStopping: () => stopping,
            health,
            supervise: (api) => {
                const s = new FakeSupervisor(api);
                made.push(s);
                return s;
            },
            sleep: async (ms) => void sleeps.push(ms),
            checkGate: async () => ({ state: "ok", code: null }),
            ...extra,
        });
        h.script = queue;
        return h;
    }
    const logged = (re) => logs.some((l) => re.test(l));

    describe("classifyLoginFailure", () => {
        it("reads a server code first, then the words, and calls everything else other", () => {
            assert.equal(classifyLoginFailure(loginError("x", 600)), "kicked");
            assert.equal(classifyLoginFailure(loginError("x", 70)), "maintenance");
            assert.equal(classifyLoginFailure(loginError("x", 102)), "refused");
            // Zalo locked or restricted the account itself: no login fixes it.
            for (const code of [210, 212]) assert.equal(classifyLoginFailure(loginError("x", code)), "locked");
            assert.equal(classifyLoginFailure(loginError("Đăng nhập thất bại")), "refused");
            assert.equal(classifyLoginFailure(loginError("Login failed: zpw_sek missing")), "refused");
            assert.equal(classifyLoginFailure(loginError("fetch failed")), "other");
            assert.equal(classifyLoginFailure(loginError("x", 5)), "other");
            assert.equal(classifyLoginFailure(null), "other");
        });

        it("keeps the words in step with autoLogin's own list", () => {
            assert.ok(REVOKED_LOGIN.test("Đăng nhập thất bại"));
            assert.ok(!REVOKED_LOGIN.test("getaddrinfo ENOTFOUND wpa.chat.zalo.me"));
        });
    });

    describe("starting and replacing", () => {
        it("starts a supervisor on the api it is given", () => {
            const h = host();
            const api = { id: 1 };
            const sup = h.start(api);
            assert.equal(sup.api, api);
            assert.deepEqual(sup.calls, ["start"]);
            assert.equal(h.current(), sup);
        });

        it("gives every supervisor a kickout lookup that asks with the keys its own login kept (L12b)", async () => {
            const seen = [];
            const h = host([], {
                supervise: (api, opts) => {
                    seen.push(opts);
                    return new FakeSupervisor(api);
                },
            });
            // An api that has no keys cannot ask: the lookup answers null without any call out.
            h.start({ getContext: () => ({}) });
            assert.equal(typeof seen[0].kickoutInfo, "function");
            assert.equal(await seen[0].kickoutInfo(), null);
        });

        it("closes the old supervisor, then lets go of it, when a new api takes over", async () => {
            const h = host();
            const first = h.start({ id: 1 });
            h.start({ id: 2 });
            await new Promise((r) => setImmediate(r));
            assert.deepEqual(first.calls, ["start", "stop", "dispose"]);
            assert.equal(made.length, 2);
        });

        it("tells health about every supervisor state", () => {
            const h = host();
            const sup = h.start({});
            for (const state of ["connecting", "connected", "maintenance", "kicked"]) sup.emit("state", { state });
            assert.deepEqual(health.states, ["connecting", "connected", "maintenance", "kicked"]);
        });

        it("logs each retry the supervisor is about to wait for, in words", () => {
            const h = host();
            const sup = h.start({});
            sup.emit("retrying", { key: 4001, delayMs: 2300, round: 1, rotate: false, attempt: 1 });
            sup.emit("retrying", { key: "internal", delayMs: 61000, round: 2, rotate: true, attempt: 9 });
            assert.ok(logged(/warn: Reconnecting in 2\.3s \(reason 4001, attempt 1\)/));
            assert.ok(logged(/warn: Reconnecting in 61s \(reason internal, attempt 9, round 2, next endpoint\)/));
        });
    });

    describe("a kick", () => {
        it("ends the daemon once, and the host does nothing else", async () => {
            const h = host();
            const sup = h.start({});
            sup.emit("kicked", { via: "frame-3000" });
            assert.equal(ended, "kicked");
            assert.ok(logged(/error: Another Zalo session took this account \(frame-3000\)\. Not reconnecting/));
            await new Promise((r) => setImmediate(r));
            assert.equal(made.length, 1, "a kicked daemon started another supervisor");
            assert.deepEqual(sleeps, [], "a kicked daemon asked for a new login");
        });

        it("expected while the daemon's own renewal logs in: the old socket goes, the daemon does not end", async () => {
            let expecting = true;
            const h = host([], { expectKick: () => expecting });
            const sup = h.start({ id: "old" });
            sup.emit("kicked", { via: "frame-3000" });
            assert.equal(ended, null, "the renewal's kick ended the daemon");
            assert.ok(sup.calls.includes("dispose"));
            assert.equal(h.current(), null);
            assert.ok(logged(/The renewal's new login replaced the old session/));
            // The renewal then starts the new session; a later kick is another session's again.
            const next = h.start({ id: "new" });
            expecting = false;
            next.emit("kicked", { via: "frame-3000" });
            assert.equal(ended, "kicked");
        });

        it("is asked with the kicked socket's own session, so a kick of the renewed session is never absorbed", () => {
            const asked = [];
            const renewed = { id: "new" };
            const h = host([], {
                expectKick: (api) => {
                    asked.push(api);
                    return api !== renewed;
                },
            });
            const old = { id: "old" };
            h.start(old).emit("kicked", { via: "frame-3000" });
            assert.equal(ended, null);
            h.start(renewed).emit("kicked", { via: "frame-3000" });
            assert.deepEqual(asked, [old, renewed]);
            assert.equal(ended, "kicked", "the renewed session's kick was taken for the renewal's own");
        });

        it("a broken expectKick is no renewal: the kick ends the daemon as always", () => {
            const h = host([], {
                expectKick: () => {
                    throw new Error("boom");
                },
            });
            h.start({}).emit("kicked", { via: "frame-3000" });
            assert.equal(ended, "kicked");
        });

        it("says it was kicked, so the close that follows is not logged as a drop to retry", () => {
            const h = host();
            assert.equal(h.kicked(), false, "before any supervisor");
            const sup = h.start({});
            assert.equal(h.kicked(), false);
            sup.kickedVia = "error-600";
            assert.equal(h.kicked(), true);
        });

        it("is ignored during a deliberate shutdown", () => {
            const h = host();
            const sup = h.start({});
            stopping = true;
            sup.emit("kicked", { via: "frame-3000" });
            assert.equal(ended, null);
        });

        it("passes along the reason Zalo gives", () => {
            const h = host();
            h.start({}).emit("kickout-info", { info: { reason: "another-device" } });
            assert.ok(
                logged(/info: Zalo says why: \{"reason":"another-device"\}/),
                "an answer with no words is shown as it is",
            );
            h.start({}).emit("kickout-info", {
                info: {
                    kickoutSrc: 2,
                    title: "Device changed",
                    text: "You logged in on another browser.",
                    at: "2026-10-26T07:43:33.000Z",
                },
            });
            assert.ok(
                logged(
                    /info: Zalo says why: Device changed: You logged in on another browser\. \(at 2026-10-26T07:43:33\.000Z\)/,
                ),
                "an answer with the server's words is shown in them",
            );
        });

        it("waits for Zalo's reason before it ends the daemon, so the reason reaches the log (L12b)", async () => {
            const h = host();
            const sup = h.start({});
            let answer;
            const reason = new Promise((r) => (answer = r)).then((info) => {
                sup.emit("kickout-info", { info });
                return info;
            });
            sup.emit("kicked", { via: "frame-3000", reason });
            assert.equal(ended, null, "it ended before Zalo said why");
            answer({ title: "Device changed", text: "You logged in on another browser." });
            await reason;
            await new Promise((r) => setImmediate(r));
            assert.ok(logged(/info: Zalo says why: Device changed/));
            assert.equal(ended, "kicked");
            const reasonAt = logs.findIndex((l) => /Zalo says why/.test(l));
            assert.ok(reasonAt > 0, "the reason was logged");
        });

        it("ends the daemon anyway when Zalo does not answer in time", async () => {
            const h = host([], { kickReasonWaitMs: 20 });
            h.start({}).emit("kicked", { via: "frame-3000", reason: new Promise(() => {}) });
            assert.equal(ended, null);
            await new Promise((r) => setTimeout(r, 60));
            assert.equal(ended, "kicked");
        });

        it("leaves a marker that says a kick ended it, with the reason, and the next connect clears it", async () => {
            const file = join(dir, "kicked.json");
            const h = host([], { kickFile: file });
            const sup = h.start({});
            sup.emit("kicked", { via: "frame-3000", reason: Promise.resolve({ title: "Device changed" }) });
            await until(() => ended === "kicked");
            const marker = JSON.parse(readFileSync(file, "utf8"));
            assert.equal(marker.via, "frame-3000");
            assert.deepEqual(marker.reason, { title: "Device changed" });
            assert.ok(Number.isFinite(marker.at));

            const next = host([], { kickFile: file }).start({});
            next.emit("connected", {});
            assert.equal(existsSync(file), false, "a connected account still looked kicked");
        });

        it("kept up for the account's Zalo Bots (onKicked says true): the socket is let go for good, nothing reconnects", async () => {
            const h = host([], {
                onKicked: () => {
                    ended = "kept";
                    return true;
                },
            });
            const sup = h.start({});
            sup.emit("kicked", { via: "frame-3000" });
            assert.equal(ended, "kept");
            assert.ok(sup.calls.includes("dispose"), "the kicked supervisor is let go");
            assert.equal(h.current(), null);
            assert.equal(h.isParked(), true);
            assert.ok(logged(/Staying up for this account's Zalo Bots only/));
            // Nothing after it opens a socket: no new supervisor, no login asked for.
            sup.emit("session-invalid", { kind: "session-invalid", code: 102 });
            await new Promise((r) => setImmediate(r));
            assert.equal(made.length, 1, "a kicked daemon started another supervisor");
            assert.deepEqual(sleeps, [], "a kicked daemon asked for a new login");
        });

        it("a login answered with a kick, kept up for the bots: no further login", async () => {
            const h = host([loginError("kicked", 600)], { onKicked: () => ((ended = "kept"), true) });
            await h.reloginNow("test");
            assert.equal(ended, "kept");
            assert.equal(made.length, 0);
            assert.ok(logged(/Staying up for this account's Zalo Bots only/));
        });

        it("a login that Zalo answers with a kick ends the daemon too, without asking again", async () => {
            const h = host([loginError("kicked", 600)]);
            await h.reloginNow("test");
            assert.equal(ended, "kicked");
            assert.equal(sleeps.length, 1, "it waited once, then stopped asking");
        });
    });

    describe("logging in again", () => {
        it("a refused session logs in again, after the first delay of Zalo's table, and starts a new supervisor", async () => {
            const h = host();
            const old = h.start({ id: "old" });
            old.emit("session-invalid", { kind: "session-invalid", code: 102 });
            await until(() => made.length === 2);
            assert.equal(made[1].api.id, "api-ok");
            assert.equal(sleeps.length, 1);
            assert.ok(sleeps[0] >= 2000 && sleeps[0] <= 2400, `first delay ${sleeps[0]}`);
            assert.ok(logged(/Zalo refused this session \(session-invalid, code 102\)/));
            assert.ok(logged(/Logged in again\. Restarting the socket\./));
        });

        it("a socket that is stuck does the same", async () => {
            const h = host();
            h.start({}).emit("stuck", { attempts: 8 });
            await until(() => made.length === 2);
            assert.ok(logged(/No usable socket after 8 tries/));
        });

        it("asks again, slower each time, while the login fails for lack of a network, and never gives up on that", async () => {
            const h = host([
                loginError("fetch failed"),
                loginError("fetch failed"),
                loginError("fetch failed"),
                loginError("fetch failed"),
            ]);
            await h.reloginNow("test");
            assert.equal(ended, null, "a dead network ended the daemon");
            assert.equal(made.length, 1);
            assert.equal(sleeps.length, 5, "four failures and then the success");
            assert.ok(sleeps[1] > sleeps[0] - 1 && sleeps[2] >= sleeps[1] - 500, "the delays should climb the table");
            assert.ok(sleeps[1] >= 3000 && sleeps[2] >= 5000 && sleeps[3] >= 8000);
        });

        it(`ends the daemon when Zalo refuses the login ${MAX_REFUSED_LOGINS} times in a row`, async () => {
            const h = host([
                loginError("Đăng nhập thất bại"),
                loginError("Đăng nhập thất bại"),
                loginError("Đăng nhập thất bại"),
            ]);
            await h.reloginNow("test");
            assert.equal(ended, "revoked");
            assert.equal(made.length, 0, "a refused login still started a supervisor");
            assert.equal(h.script.length, 0, "it stopped asking after the third refusal");
        });

        it("counts only unbroken refusals: a network failure in between starts the count over", async () => {
            const h = host([
                loginError("Đăng nhập thất bại"),
                loginError("Đăng nhập thất bại"),
                loginError("fetch failed"),
                loginError("Đăng nhập thất bại"),
                loginError("Đăng nhập thất bại"),
            ]);
            await h.reloginNow("test");
            assert.equal(ended, null);
            assert.equal(made.length, 1);
        });

        it("reads Zalo's codes: 102 is a refusal", async () => {
            ended = null;
            const h = host([loginError("x", 102), loginError("x", 102), loginError("x", 102)]);
            await h.reloginNow("test");
            assert.equal(ended, "revoked");
        });

        it("a login Zalo answers 210 or 212 (the account locked or restricted) holds it locked at once", async () => {
            for (const code of [210, 212]) {
                ended = null;
                let lockedWith = null;
                const h = host([loginError("x", code), { id: "never-asked" }], {
                    onLocked: (err) => {
                        ended = "locked";
                        lockedWith = err;
                    },
                });
                await h.reloginNow("test");
                assert.equal(ended, "locked", `code ${code}`);
                assert.equal(lockedWith?.code, code, "onLocked gets Zalo's answer");
                assert.equal(made.length, 0, "a locked account started a supervisor");
                assert.equal(h.script.length, 1, "it asked again after the account was locked");
                assert.ok(logged(/Zalo locked or restricted this account/));
            }
        });

        it("a login refused while Zalo asks for its own check is tried once, and reported as that", async () => {
            const refusal = Object.assign(loginError("Đăng nhập thất bại", 102), { reason: "CLIENT_CHECK_REQUIRED" });
            assert.equal(classifyLoginFailure(refusal), "client-check");
            let told = null;
            const h = host([refusal, { id: "never-asked" }], { onClientCheck: (e) => (told = e) });
            await h.reloginNow("test");
            assert.equal(told, refusal);
            assert.equal(ended, null, "not as a refused login");
            assert.equal(made.length, 0);
            assert.equal(h.script.length, 1, "no second try");
        });

        it("without an onLocked handler a locked account ends as a refused one did", async () => {
            const h = host([loginError("x", 210)]);
            await h.reloginNow("test");
            assert.equal(ended, "revoked");
            assert.equal(h.script.length, 0);
        });

        it("waits for the maintenance gate instead of retrying while Zalo is in maintenance", async () => {
            const answers = [
                { state: "maintenance", code: 70 },
                { state: "maintenance", code: 70 },
                { state: "ok", code: 0 },
            ];
            const h = host([loginError("down for maintenance", 70)], { checkGate: async () => answers.shift() });
            await h.reloginNow("test");
            assert.deepEqual(health.states, ["maintenance"]);
            assert.equal(answers.length, 0, "the gate was not polled until it answered ok");
            assert.equal(made.length, 1);
            assert.ok(sleeps.includes(60_000), "the gate is asked every minute");
        });

        it("a 71 from the gate while logging in makes the next supervisor keep asking, with the announced window", async () => {
            const window = { startTime: 10, endTime: 20 };
            const answers = [
                { state: "maintenance", code: 70 },
                { state: "notice", code: 71, window },
            ];
            const h = host([loginError("down for maintenance", 70)], { checkGate: async () => answers.shift() });
            await h.reloginNow("test");
            assert.equal(made.length, 1);
            assert.deepEqual(made[0].watched, window);
            assert.deepEqual(made[0].calls, ["start", "continueChecking"]);
            h.start({ id: "later" });
            assert.deepEqual(made[1].calls, ["start"], "the window belongs to one supervisor only");
        });

        it("asks the maintenance gate with the numbers the last session's login learned, for the supervisor and for a failed login alike (L3)", async () => {
            const asked = [];
            const apiWith = (bkt) => ({
                getContext: () => ({ settings: { features: { dr_config: { supportMaintenance: 1, bucketId: bkt } } } }),
            });
            let supOpts;
            const answers = [
                { state: "maintenance", code: 70 },
                { state: "ok", code: 0 },
            ];
            const h = host([loginError("down for maintenance", 70)], {
                checkGate: async (keys) => {
                    asked.push(keys);
                    return answers.shift() ?? { state: "ok", code: 0 };
                },
                supervise: (api, opts) => {
                    supOpts = opts;
                    return new FakeSupervisor(api);
                },
            });
            h.start(apiWith(9));
            await supOpts.maintenance.check();
            assert.deepEqual(asked.pop(), { bkt: 9, sptMtn: 1 }, "the supervisor's question");
            await h.reloginNow("test");
            assert.deepEqual(asked[0], { bkt: 9, sptMtn: 1 }, "the question while a login fails for maintenance");
            h.start(apiWith(10));
            await supOpts.maintenance.check();
            assert.deepEqual(asked.pop(), { bkt: 10, sptMtn: 1 }, "a new login's numbers replace the old ones");
        });

        it("asks the maintenance gate through the account's own fetch, so a proxied account's question leaves by its proxy", async () => {
            const polyfill = async () => {};
            const used = [];
            let supOpts;
            const h = host([loginError("down for maintenance", 70)], {
                checkGate: async (_keys, fetchFn) => {
                    used.push(fetchFn);
                    return { state: "ok", code: 0 };
                },
                supervise: (api, opts) => {
                    supOpts = opts;
                    return new FakeSupervisor(api);
                },
            });
            h.start({ getContext: () => ({ options: { polyfill } }) });
            await supOpts.maintenance.check();
            await h.reloginNow("test");
            assert.deepEqual(used, [polyfill, polyfill], "the supervisor's question and the failed login's alike");
            h.start({ id: "no-context" });
            await supOpts.maintenance.check();
            assert.equal(used.pop(), undefined, "an api with no context of its own falls back to the global fetch");
        });

        it("runs one login at a time", async () => {
            let running = 0;
            let peak = 0;
            const h = createSocketHost({
                log: () => {},
                relogin: async () => {
                    peak = Math.max(peak, ++running);
                    await new Promise((r) => setTimeout(r, 20));
                    running--;
                    return {};
                },
                onKicked: () => {},
                onRevoked: () => {},
                isStopping: () => false,
                supervise: (api) => new FakeSupervisor(api),
                sleep: async () => {},
            });
            await Promise.all([h.reloginNow("a"), h.reloginNow("b"), h.reloginNow("c")]);
            assert.equal(peak, 1);
        });

        it("does nothing once the daemon is stopping", async () => {
            let called = 0;
            stopping = true;
            const h = host([], { relogin: async () => void called++ });
            await h.reloginNow("test");
            assert.equal(called, 0);
        });

        it("stop() ends a wait for the next try, and no login follows", async () => {
            let called = 0;
            const never = (ms, signal) =>
                new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
            const h = host([], { relogin: async () => void called++, sleep: never });
            const pending = h.reloginNow("test");
            await new Promise((r) => setImmediate(r));
            await h.stop();
            await pending;
            assert.equal(called, 0);
        });

        it("stop() stops the running supervisor", async () => {
            const h = host();
            const sup = h.start({});
            await h.stop();
            assert.deepEqual(sup.calls, ["start", "stop"]);
        });
    });

    describe("the retry history", () => {
        it("is kept in the file it is given, across hosts", async () => {
            const file = join(dir, "sock-anomaly.json");
            const first = host([loginError("fetch failed")], { anomalyFile: file });
            await first.reloginNow("test");
            const saved = JSON.parse(readFileSync(file, "utf8"));
            assert.ok(
                saved.errors.some((e) => e.code === "internal"),
                "the retry was not recorded",
            );
            const before = saved.firstInstall;
            const second = host([], { anomalyFile: file });
            await second.reloginNow("test");
            assert.equal(JSON.parse(readFileSync(file, "utf8")).firstInstall, before, "the install time was lost");
        });
    });

    it("keeps the systemd unit from restarting a daemon that ended with either code", () => {
        assert.ok(
            UNIT_TEMPLATE.includes(
                `RestartPreventExitStatus=${EXIT_CODE.KICKED} ${EXIT_CODE.SESSION_REVOKED} ${EXIT_CODE.LEASE_LOST} ${EXIT_CODE.STOP_HELD}`,
            ),
            "a kicked or refused daemon would be restarted into the same state",
        );
    });

    it("exports the exit codes a supervisor can rely on", () => {
        assert.equal(EXIT_CODE.KICKED, 3);
        assert.equal(EXIT_CODE.SESSION_REVOKED, 4);
    });
});

/** Poll until `check()` is truthy. */
async function until(check, ms = 2000) {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 2));
    }
}
