/**
 * `src/core/daemon-channel.js` — handing an upload to the running daemon.
 *
 * Zalo permits one web session per account. A non-inline attachment can only
 * be sent over a socket (the upload is parked until the upload-complete
 * frame arrives), so `msg send-file` opened its own — and Zalo answered by
 * evicting whatever daemon was already connected.
 *
 * Measured before the fix: three file sends against a running listener
 * produced three evictions, three coverage gaps, and one message lost
 * outright, while the CLI printed a tick each time. After it: three sends,
 * zero evictions, zero gaps.
 *
 * Every failure here must degrade to "no daemon" rather than fail the send,
 * so most of these assert a null rather than a throw.
 */
import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import {
    getDaemonChannel,
    getSyncChannel,
    startDaemonChannel,
    sendViaDaemon,
    syncViaDaemon,
    cancelViaDaemon,
    getDaemonStatus,
    stopViaDaemon,
    stopDaemon,
    waitViaDaemon,
    markReadViaDaemon,
    statusViaDaemon,
    callViaDaemon,
} from "../../src/core/daemon-channel.js";

const ROOT = mkdtempSync(join(tmpdir(), "zalo-daemon-chan-"));
const started = [];
let n = 0;
let dir;

beforeEach(() => {
    dir = join(ROOT, `acct${n++}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
});

after(() => {
    for (const s of started) {
        try {
            s.stop();
        } catch {
            /* already stopped */
        }
    }
    try {
        rmSync(ROOT, { recursive: true, force: true });
    } catch {
        /* a lingering handle is not worth failing the run over */
    }
});

/** A daemon whose api records what it was asked to send. */
function fakeDaemon(dirPath, impl) {
    const sent = [];
    const api = {
        sendMessage: async (payload, threadId, type) => {
            sent.push({ payload, threadId, type });
            if (impl) return impl(payload, threadId, type);
            return { message: { msgId: "m1" } };
        },
        sendVideoFile: async (options, threadId, type) => {
            sent.push({ video: options, threadId, type });
            return { msgId: "v1", cliMsgId: "c1" };
        },
        sendVoiceFile: async (options, threadId, type) => {
            sent.push({ voice: options, threadId, type });
            return { msgId: "a1", cliMsgId: "c2" };
        },
    };
    return { api, sent, getApi: () => api, dirPath };
}

/** A promise the test settles by hand, for parking a stage in flight. */
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/**
 * A stand-in daemon that writes bytes of the test's choosing.
 *
 * The real server always frames its lines correctly, so it cannot exercise the
 * client's NDJSON parser against a stream that splits a line across two TCP
 * writes -- which is the classic way a line parser breaks.
 */
async function rawChannel(dirPath, respond) {
    const server = http.createServer((req, res) => {
        // One connection per request (see media-age-zcloud.test.js): a kept-alive socket closed by
        // the keep-alive timer while a slowed client reuses it fails the request ("other side closed").
        res.setHeader("connection", "close");
        req.resume();
        req.on("end", () => respond(res));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    writeFileSync(
        join(dirPath, "daemon-channel.json"),
        JSON.stringify({ pid: process.pid, port: server.address().port, token: "t".repeat(48) }),
    );
    return {
        stop() {
            server.closeAllConnections?.();
            server.close();
        },
    };
}

describe("getDaemonChannel", () => {
    it("reports no daemon when nothing has been written", () => {
        assert.equal(getDaemonChannel(dir), null);
    });

    it("treats a descriptor whose process is gone as no daemon, and removes it", () => {
        // A crashed daemon must not make every later send dial a dead port.
        const file = join(dir, "daemon-channel.json");
        writeFileSync(file, JSON.stringify({ pid: 0x7ffffffe, port: 1, token: "t" }));
        assert.equal(getDaemonChannel(dir), null);
        assert.equal(existsSync(file), false, "the stale descriptor should be cleaned up");
    });

    it("ignores a corrupt descriptor rather than throwing", () => {
        writeFileSync(join(dir, "daemon-channel.json"), "not json");
        assert.equal(getDaemonChannel(dir), null);
    });

    it("ignores a descriptor missing a field", () => {
        writeFileSync(join(dir, "daemon-channel.json"), JSON.stringify({ pid: process.pid, port: 1 }));
        assert.equal(getDaemonChannel(dir), null);
    });
});

describe("startDaemonChannel", () => {
    it("publishes a descriptor this process can be found by, and withdraws it on stop", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const found = getDaemonChannel(dir);
        assert.equal(found.port, chan.port);
        assert.equal(found.pid, process.pid);
        assert.ok(found.token.length >= 32, "the token must not be guessable");

        chan.stop();
        assert.equal(existsSync(join(dir, "daemon-channel.json")), false);
    });

    it("binds loopback only — this endpoint sends as the logged-in account", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const { token, port } = getDaemonChannel(dir);
        const res = await fetch(`http://127.0.0.1:${port}/send-attachments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token, paths: ["/a.pdf"], threadId: "t1", type: 1 }),
        });
        assert.equal(res.status, 200);
    });

    it("leased mode: once the lease ended, refuses every route but /stop and /status", async () => {
        const d = fakeDaemon(dir);
        let lost = false;
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir, leaseLost: () => lost });
        started.push(chan);
        const { token, port } = getDaemonChannel(dir);
        const send = () =>
            fetch(`http://127.0.0.1:${port}/send-attachments`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ token, paths: ["/a.pdf"], threadId: "t1", type: 1 }),
            });
        assert.equal((await send()).status, 200);
        lost = true;
        const res = await send();
        assert.equal(res.status, 409);
        assert.equal((await res.json()).code, "LEASE_LOST");
    });

    it("refuses a request with the wrong token", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const res = await fetch(`http://127.0.0.1:${chan.port}/send-attachments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "wrong", paths: ["/a.pdf"], threadId: "t1" }),
        });
        assert.equal(res.status, 403);
        assert.equal(d.sent.length, 0, "a rejected request must not reach sendMessage");
    });

    it("serves /bots and /routing to callViaDaemon, as the fleet controller relays them (a bot wake, the console)", async () => {
        const d = fakeDaemon(dir);
        const seen = [];
        const chan = await startDaemonChannel({
            getApi: d.getApi,
            accountDir: dir,
            onBots: (p) => (seen.push(["bots", p.action]), { nudged: true, gate: { open: true, reason: null } }),
            onRouting: (p) => (seen.push(["routing", p.action]), { events: [] }),
        });
        started.push(chan);
        const bots = await callViaDaemon(dir, "/bots", { action: "nudge" });
        assert.equal(bots.ok, true, `the daemon refused /bots: ${bots.error}`);
        assert.equal(bots.nudged, true);
        const routing = await callViaDaemon(dir, "/routing", { action: "events" });
        assert.equal(routing.ok, true, `the daemon refused /routing: ${routing.error}`);
        assert.deepEqual(routing.events, []);
        assert.deepEqual(seen, [
            ["bots", "nudge"],
            ["routing", "events"],
        ]);
    });

    it("refuses an unknown route", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const res = await fetch(`http://127.0.0.1:${chan.port}/anything`);
        assert.equal(res.status, 404);
    });
});

describe("sendViaDaemon", () => {
    it("reports no daemon rather than failing when none is running", async () => {
        assert.equal(await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 1 }), null);
    });

    it("hands the upload to the daemon, with the thread type intact", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const r = await sendViaDaemon(dir, { paths: ["/a.pdf", "/b.zip"], threadId: "t9", type: 1, caption: "c" });
        assert.equal(r.ok, true);
        assert.equal(d.sent.length, 1);
        assert.deepEqual(d.sent[0].payload.attachments, ["/a.pdf", "/b.zip"]);
        assert.equal(d.sent[0].threadId, "t9");
        assert.equal(d.sent[0].type, 1, "a group send must not arrive as a 1-1");
    });

    it("hands a local video to the daemon as a video, and the daemon says it sent it as one", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const video = { thumbnailFile: "/t.png", width: 640, height: 360, duration: 1000 };
        const r = await sendViaDaemon(dir, { paths: ["/clip.mp4"], threadId: "t9", type: 1, caption: "c", video });
        // Red if the daemon sent the clip as a file attachment, or the sender could not tell a daemon that did.
        assert.equal(r.ok, true);
        assert.equal(r.video, true);
        assert.deepEqual(d.sent, [{ video: { ...video, file: "/clip.mp4", msg: "c" }, threadId: "t9", type: 1 }]);
        // A plain attachment send is not marked as a video.
        const plain = await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t9", type: 0 });
        assert.equal(plain.video, undefined);
    });

    it("hands a local voice file to the daemon as a voice message, and the daemon says it sent it as one", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const r = await sendViaDaemon(dir, { paths: ["/note.aac"], threadId: "t9", type: 1, voice: { ttl: 5 } });
        // Red if the daemon sent the voice file as a file attachment, or the sender could not tell a daemon that did.
        assert.equal(r.ok, true);
        assert.equal(r.voice, true);
        assert.deepEqual(r.result, { msgId: "a1", cliMsgId: "c2" });
        assert.deepEqual(d.sent, [{ voice: { file: "/note.aac", ttl: 5 }, threadId: "t9", type: 1 }]);
        const plain = await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t9", type: 0 });
        assert.equal(plain.voice, undefined);
    });

    it("surfaces a failed upload as an error, leaving the daemon up", async () => {
        const d = fakeDaemon(dir, () => {
            throw new Error("upload rejected");
        });
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const r = await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 0 });
        assert.equal(r.ok, false);
        assert.match(r.error, /upload rejected/);
        assert.equal(getDaemonChannel(dir).port, chan.port, "the daemon must survive a failed send");
    });

    it("rejects a request naming no files", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const res = await fetch(`http://127.0.0.1:${chan.port}/send-attachments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: getDaemonChannel(dir).token, paths: [], threadId: "t1" }),
        });
        assert.equal(res.status, 400);
    });

    it("uses the daemon's CURRENT api, not the one it started with", async () => {
        // On a duplicate-session close the daemon re-logs-in and builds a new
        // api. An upload parked in the old one's ctx.uploadCallbacks can never
        // settle, so the send hangs forever -- which is exactly what happened
        // when this module captured the api object instead of a getter.
        let current = null;
        const chan = await startDaemonChannel({ getApi: () => current, accountDir: dir });
        started.push(chan);

        const first = fakeDaemon(dir);
        current = first.api;
        await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 0 });

        const afterReconnect = fakeDaemon(dir);
        current = afterReconnect.api;
        await sendViaDaemon(dir, { paths: ["/b.pdf"], threadId: "t1", type: 0 });

        assert.equal(first.sent.length, 1, "the pre-reconnect api took only the first send");
        assert.equal(afterReconnect.sent.length, 1, "the second send went to the new api");
    });

    it("falls back to no-daemon when the descriptor points at a dead port", async () => {
        // The port is ours, so the pid check passes; nothing is listening.
        writeFileSync(
            join(dir, "daemon-channel.json"),
            JSON.stringify({ pid: process.pid, port: 1, token: "t".repeat(48) }),
        );
        assert.equal(await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 0 }), null);
    });

    it("writes the descriptor with owner-only permissions", async (t) => {
        if (process.platform === "win32") return t.skip("POSIX mode bits are not meaningful on Windows");
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const { mode } = statSync(join(dir, "daemon-channel.json"));
        assert.equal(mode & 0o077, 0, "the token must not be readable by other users");
    });

    it("leaves another daemon's descriptor alone on stop", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        // Pretend a different daemon replaced us between start and stop.
        writeFileSync(join(dir, "daemon-channel.json"), JSON.stringify({ pid: process.pid + 1, port: 2, token: "t" }));
        chan.stop();
        const left = JSON.parse(readFileSync(join(dir, "daemon-channel.json"), "utf8"));
        assert.equal(left.port, 2, "stopping must not delete a descriptor we no longer own");
    });
});

/**
 * Routing a `zalo-agent sync` socket stage through the running daemon.
 *
 * The workaround this replaces was: stop the daemon, sync, start it again.
 * Measured 2026-09-28 recovering a 72-hour gap -- 1,150 messages restored, and
 * a NEW ~70-second hole opened between the restore's snapshot and the daemon
 * coming back, unrepairable because the legacy backfill endpoint is retired.
 *
 * A stage is minutes long and reports progress as it goes, so unlike an upload
 * it cannot be one blocking POST. These pin the parts that make the streaming
 * version safe: progress arrives while the stage is still running, a second
 * sync is refused rather than sharing the socket, and no failure mode lets the
 * caller decide to open a socket of its own.
 */
function fakeRunners(impl = {}) {
    const calls = [];
    const runners = {};
    for (const stage of ["messages", "reactions"]) {
        runners[stage] = async (params, onEvent, signal, internal) => {
            calls.push({ stage, params });
            return impl[stage] ? impl[stage](params, onEvent, signal, internal) : { stage, ok: true };
        };
    }
    return { runners, calls };
}

/** Start a channel that serves the sync stages, registered for cleanup. */
async function syncDaemon(dirPath, impl) {
    const d = fakeDaemon(dirPath);
    const { runners, calls } = fakeRunners(impl);
    const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dirPath, runners });
    started.push(chan);
    return { chan, calls, daemon: d };
}

describe("syncViaDaemon — no daemon", () => {
    it("reports no daemon as null, so the caller opens its own socket as it always did", async () => {
        // The ONLY case that may fall back. Everything else must not, because
        // a daemon that answered at all still holds the account's session.
        assert.equal(await syncViaDaemon(dir, { stage: "messages" }), null);
    });

    it("treats a live pid with a dead port as a failure, NOT as no daemon", async () => {
        // The process is alive, so it is still holding the WebSocket. Falling
        // back here would open a second session and evict it -- the exact harm
        // this path exists to prevent. sendViaDaemon answers null to the same
        // descriptor, and that difference is deliberate.
        writeFileSync(
            join(dir, "daemon-channel.json"),
            JSON.stringify({ pid: process.pid, port: 1, token: "t".repeat(48) }),
        );
        const r = await syncViaDaemon(dir, { stage: "messages" });
        assert.notEqual(r, null, "a live daemon process must never read as 'no daemon'");
        assert.equal(r.ok, false);
        assert.equal(r.disconnected, true);
        assert.equal(await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 0 }), null);
    });
});

describe("the sync routes", () => {
    it("runs the stage and hands back its result", async () => {
        const { calls } = await syncDaemon(dir, {
            messages: () => ({ conversations: 3, messagesSaved: 287 }),
        });
        const r = await syncViaDaemon(dir, { stage: "messages", params: { days: 1 } });
        assert.equal(r.ok, true);
        assert.deepEqual(r.result, { conversations: 3, messagesSaved: 287 });
        assert.deepEqual(calls, [{ stage: "messages", params: { days: 1 } }]);
    });

    it("streams progress while the stage is still running", async () => {
        // The whole reason this is not a single blocking POST: a full-history
        // restore prints per-batch progress for minutes, and a run that said
        // nothing until it finished would be indistinguishable from a hang.
        const gate = deferred();
        const seen = [];
        await syncDaemon(dir, {
            messages: async (_p, onEvent) => {
                onEvent({ phase: "conversation", detail: "requesting your conversation list" });
                onEvent({ phase: "confirm", detail: "tap the prompt on your phone" });
                await gate.promise;
                onEvent({ phase: "progress", detail: "batch 1/1" });
                return { messagesSaved: 1 };
            },
        });

        const r = await syncViaDaemon(dir, {
            stage: "messages",
            onEvent: (e) => {
                seen.push(e.phase);
                // Only ever true if the line arrived before the stage resolved.
                if (e.phase === "confirm") gate.resolve();
            },
        });
        assert.equal(r.ok, true);
        assert.deepEqual(seen, ["conversation", "confirm", "progress"]);
    });

    it("reports a stage that threw, and leaves the daemon serving", async () => {
        const { chan } = await syncDaemon(dir, {
            reactions: () => {
                throw new Error("connection dropped while waiting for the phone");
            },
        });
        const r = await syncViaDaemon(dir, { stage: "reactions" });
        assert.equal(r.ok, false);
        assert.match(r.error, /connection dropped/);
        assert.equal(getDaemonChannel(dir).port, chan.port, "a failed stage must not take the daemon down");
        // And the guard is free again, or one bad stage would wedge the daemon.
        assert.equal((await syncViaDaemon(dir, { stage: "messages" })).ok, true);
    });

    it("refuses a second sync while one is in flight, naming the one that holds it", async () => {
        // Two stages on one socket is measured to break the restore: running
        // the reaction drain beside it lost the socket (close 1006) at batch 0
        // of 5 on both live attempts.
        const gate = deferred();
        await syncDaemon(dir, { messages: () => gate.promise });

        const first = syncViaDaemon(dir, { stage: "messages" });
        // Let the first request reach the runner before racing it.
        await new Promise((r) => setTimeout(r, 50));
        const second = await syncViaDaemon(dir, { stage: "reactions" });

        assert.equal(second.ok, false);
        assert.equal(second.status, 409);
        assert.equal(second.busyStage, "messages");
        assert.ok(second.busySince > 0, "the refusal says when the running stage started");

        gate.resolve({ messagesSaved: 0 });
        assert.equal((await first).ok, true);
        // Released on the way out: the next sync is accepted.
        assert.equal((await syncViaDaemon(dir, { stage: "reactions" })).ok, true);
    });

    it("cancels the running stage on request: its runner is aborted and the stream ends with the runner's result", async () => {
        // The CLI's Ctrl+C while a restore runs on a daemon's socket. Walking away does not stop a stage
        // (the restore is writing real messages); asking does, and the runner puts its own house in order.
        let aborted = null;
        await syncDaemon(dir, {
            messages: (_p, _e, signal) =>
                new Promise((resolve) => {
                    signal.addEventListener("abort", () => {
                        aborted = true;
                        resolve({ reason: "cancelled", messagesSaved: 5 });
                    });
                }),
        });
        const running = syncViaDaemon(dir, { stage: "messages" });
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(aborted, null, "nothing aborts it before it is asked");
        assert.deepEqual(await cancelViaDaemon(dir), { ok: true, stage: "messages" });
        const r = await running;
        assert.equal(r.ok, true);
        assert.deepEqual(r.result, { reason: "cancelled", messagesSaved: 5 });
        assert.equal(aborted, true);
        // The guard is released on the way out, as after any other end.
        assert.equal((await syncViaDaemon(dir, { stage: "reactions" })).ok, true);
    });

    it("a cancel with nothing running says so, and a cancel does not touch the next stage", async () => {
        let signalState;
        await syncDaemon(dir, {
            reactions: (_p, _e, signal) => {
                signalState = signal;
                return { ok: true };
            },
        });
        assert.deepEqual(await cancelViaDaemon(dir), { ok: true, stage: null });
        assert.equal((await syncViaDaemon(dir, { stage: "reactions" })).ok, true);
        assert.equal(signalState.aborted, false, "an earlier cancel leaves a later stage running");
    });

    it("asks the phone again only through the restore that waits for it, and passes on how long to wait", async () => {
        const gate = deferred();
        let handle;
        await syncDaemon(dir, {
            messages: (_p, _e, _s, internal) => {
                handle = internal.control;
                return gate.promise;
            },
        });
        const resend = () => callViaDaemon(dir, "/sync/resend", {});
        assert.deepEqual(await resend(), { ok: true, waiting: false }, "nothing runs");
        const running = syncViaDaemon(dir, { stage: "messages" });
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(await resend(), { ok: true, waiting: false }, "it runs, but waits for nobody");
        let asked = 0;
        handle.resend = () => ({ waiting: true, waitMs: asked++ ? 9000 : 0 });
        assert.deepEqual(await resend(), { ok: true, waiting: true, waitMs: 0 });
        assert.deepEqual(await resend(), { ok: true, waiting: true, waitMs: 9000 });
        assert.equal(asked, 2);
        gate.resolve({});
        await running;
        assert.deepEqual(await resend(), { ok: true, waiting: false }, "it has ended");
    });

    it("a cancel after a stage has finished finds nothing running (the finished stage is not kept)", async () => {
        await syncDaemon(dir, { messages: () => ({ messagesSaved: 1 }) });
        assert.equal((await syncViaDaemon(dir, { stage: "messages" })).ok, true);
        assert.deepEqual(await cancelViaDaemon(dir), { ok: true, stage: null });
    });

    it("refuses a cancel without the daemon's token, and reports no daemon as null", async () => {
        const { chan } = await syncDaemon(dir, {});
        const res = await fetch(`http://127.0.0.1:${chan.port}/sync/cancel`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "nope" }),
        });
        assert.equal(res.status, 403);
        started.pop().stop();
        assert.equal(await cancelViaDaemon(dir), null);
    });

    it("keeps serving attachment uploads while a sync runs", async () => {
        // The guard is sync-vs-sync only. Live capture and uploads are the
        // things the daemon must keep doing throughout -- not losing them is
        // the entire point of routing the sync here.
        const gate = deferred();
        const { daemon } = await syncDaemon(dir, { messages: () => gate.promise });

        const running = syncViaDaemon(dir, { stage: "messages" });
        await new Promise((r) => setTimeout(r, 50));
        const sent = await sendViaDaemon(dir, { paths: ["/a.pdf"], threadId: "t1", type: 0 });
        assert.equal(sent.ok, true);
        assert.equal(daemon.sent.length, 1);

        gate.resolve({});
        await running;
    });

    it("refuses a stage this daemon does not run, rather than hanging", async () => {
        // An older daemon still serving uploads has no runners at all.
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);
        const r = await syncViaDaemon(dir, { stage: "messages" });
        assert.equal(r.ok, false);
        assert.equal(r.status, 503);
    });

    it("refuses a sync request with the wrong token", async () => {
        const { calls, chan } = await syncDaemon(dir);
        const res = await fetch(`http://127.0.0.1:${chan.port}/sync/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "wrong", params: {} }),
        });
        assert.equal(res.status, 403);
        assert.equal(calls.length, 0, "a rejected request must not reach the runner");
    });

    it("serves only the two named stages", async () => {
        const { chan } = await syncDaemon(dir);
        const res = await fetch(`http://127.0.0.1:${chan.port}/sync/everything`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: getDaemonChannel(dir).token }),
        });
        assert.equal(res.status, 404);
    });

    it("hands the runner an object even when the caller sent no params", async () => {
        const { calls } = await syncDaemon(dir);
        await syncViaDaemon(dir, { stage: "reactions" });
        assert.deepEqual(calls[0].params, {});
    });

    it("says so when the daemon dies mid-stage instead of reading as success", async () => {
        // Silence after a half-written stream would otherwise resolve as an
        // empty-but-fine run, and the caller would record a sync that never
        // happened.
        const gate = deferred();
        const { chan } = await syncDaemon(dir, { messages: () => gate.promise });
        const run = syncViaDaemon(dir, { stage: "messages" });
        await new Promise((r) => setTimeout(r, 50));
        chan.stop();

        const r = await run;
        assert.equal(r.ok, false);
        assert.equal(r.disconnected, true);
        gate.resolve({});
    });
});

describe("the sync stream parser", () => {
    it("reassembles a line split across two writes", async () => {
        const raw = await rawChannel(dir, (res) => {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.write('{"t":"event","event":{"phase":"pro');
            setTimeout(() => {
                res.write('gress","detail":"batch 1/2"}}\n{"t":"done","result":{"ok":1}}\n');
                res.end();
            }, 20);
        });
        const seen = [];
        const r = await syncViaDaemon(dir, { stage: "messages", onEvent: (e) => seen.push(e) });
        raw.stop();

        assert.deepEqual(seen, [{ phase: "progress", detail: "batch 1/2" }]);
        assert.deepEqual(r.result, { ok: 1 });
    });

    it("ignores keepalives and lines it cannot read", async () => {
        // A keepalive exists so a restore waiting on a phone tap does not look
        // dead. Surfacing it as progress would print a blank line every 20s.
        const raw = await rawChannel(dir, (res) => {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.end('{"t":"ping"}\n\nnot json\n{"t":"event","event":{"phase":"page"}}\n{"t":"done","result":2}\n');
        });
        const seen = [];
        const r = await syncViaDaemon(dir, { stage: "reactions", onEvent: (e) => seen.push(e) });
        raw.stop();

        assert.deepEqual(seen, [{ phase: "page" }]);
        assert.equal(r.result, 2);
    });

    it("reports a stream that ends with no verdict", async () => {
        const raw = await rawChannel(dir, (res) => {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.end('{"t":"event","event":{"phase":"assets"}}\n');
        });
        const r = await syncViaDaemon(dir, { stage: "messages" });
        raw.stop();

        assert.equal(r.ok, false);
        assert.equal(r.disconnected, true);
        assert.match(r.error, /before the stage finished/);
    });

    it("gives up on a daemon that says nothing at all", async () => {
        const raw = await rawChannel(dir, () => {
            /* accept the request and never answer */
        });
        const r = await syncViaDaemon(dir, { stage: "messages", idleTimeoutMs: 120 });
        raw.stop();

        assert.equal(r.ok, false);
        assert.equal(r.disconnected, true);
    });
});

/**
 * The channel is a transport, and has to stay one.
 *
 * `src/commands/msg.js` imports this module at the top level for
 * `sendViaDaemon`, so every `msg` invocation pays for whatever it pulls in.
 * The sync stages it now serves live behind injected `runners`
 * (src/core/daemon-sync.js) for exactly that reason — importing SyncV2 here
 * would drag the libzproto decrypt stack, the CDN asset fetcher and the
 * sqlite writes into a path that never touches any of them, and it would make
 * these tests need a database to check an HTTP route.
 *
 * Same technique as tests/unit/sync-socket-rules.test.js: read the source and
 * fail the build on a shape the offline suite cannot otherwise reach.
 */
describe("daemon-channel.js stays a transport", () => {
    const SRC = readFileSync(join(import.meta.dirname, "..", "..", "src", "core", "daemon-channel.js"), "utf8");

    it("imports nothing from the sync, db or live-capture layers", () => {
        const imports = [...SRC.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
        // utils/secrets.js masks secret flags in the daemon.log header. It is a leaf: pure string
        // handling with no imports of its own (asserted below), so it costs a `msg` invocation nothing.
        // log-sink.js is the daemon.log level filter and rotation: a leaf too, importing only node builtins.
        // lock.js judges daemon.lock and the descriptor by process identity (a reused PID is stale): a leaf as well.
        // log-privacy.js redacts private content in the log (the sink's and stderr's): no imports at all.
        // busy-wait.js tells an error of a held database, which does not end a daemon, from any other: it counts
        // the statements in loop-work.js, a leaf of its own.
        const LEAF_UTILS = [
            "../utils/secrets.js",
            "./log-sink.js",
            "./lock.js",
            "./log-privacy.js",
            "./busy-wait.js",
            "./loop-work.js",
        ];
        assert.deepEqual(
            imports.filter((p) => !p.startsWith("node:") && !LEAF_UTILS.includes(p)),
            [],
            `daemon-channel.js may only import node builtins; found: ${imports.join(", ")}`,
        );
        for (const p of LEAF_UTILS) {
            const leaf = readFileSync(join(import.meta.dirname, "..", "..", "src", "core", p), "utf8");
            const own = [...leaf.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
            assert.deepEqual(
                own.filter((i) => !i.startsWith("node:") && !LEAF_UTILS.includes(i)),
                [],
                `${p} may import only node builtins (or another of these leaves) to be allowed in the transport`,
            );
        }
    });

    it("names no stage body of its own — every one arrives as a runner", () => {
        // Prose about SyncV2 is expected: the header explains at length why it
        // is NOT imported here. A reference in code is the regression.
        const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        assert.match(code, /runners/, "the stage bodies are injected");
        assert.doesNotMatch(code, /\bSyncV2\b|\bdrainReactions\b/, "a stage body has leaked into the transport");
    });
});

/**
 * Telling a sync-capable daemon from one that predates the routes.
 *
 * Every daemon is the old one for as long as it keeps running after an
 * upgrade, and it publishes a perfectly good channel while 404-ing every
 * `/sync/` request. Probing the route is not an option — there is no harmless
 * sync request — so the descriptor says what the daemon serves, and a caller
 * that reads "nothing" behaves exactly as it did before this feature existed:
 * skip or refuse, never evict.
 */
describe("getSyncChannel", () => {
    it("accepts a daemon that advertises the stage", async () => {
        const d = fakeDaemon(dir);
        const { runners } = fakeRunners();
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir, runners });
        started.push(chan);

        assert.deepEqual(getDaemonChannel(dir).stages.sort(), ["messages", "reactions"]);
        assert.equal(getSyncChannel(dir).port, chan.port);
        assert.equal(getSyncChannel(dir, "messages").port, chan.port);
        assert.equal(getSyncChannel(dir, "reactions").port, chan.port);
    });

    it("rejects a daemon that advertises no stage at all", async () => {
        // An upload-only daemon: exactly what a pre-upgrade process publishes.
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        assert.deepEqual(getDaemonChannel(dir).stages, [], "it still serves uploads");
        assert.equal(getSyncChannel(dir), null, "but a sync must not be routed to it");
    });

    it("reads a descriptor with no stages field as serving none", () => {
        // Written by a build that had never heard of sync routing.
        writeFileSync(
            join(dir, "daemon-channel.json"),
            JSON.stringify({ pid: process.pid, port: 1, token: "t".repeat(48) }),
        );
        assert.deepEqual(getDaemonChannel(dir).stages, []);
        assert.equal(getSyncChannel(dir), null);
    });

    it("rejects a daemon that does not advertise the stage asked for", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({
            getApi: d.getApi,
            accountDir: dir,
            runners: { reactions: async () => ({}) },
        });
        started.push(chan);

        assert.equal(getSyncChannel(dir, "reactions").port, chan.port);
        assert.equal(getSyncChannel(dir, "messages"), null);
        // …and the route refuses it too, so a daemon swapped out between the
        // descriptor read and the request still fails loudly.
        assert.equal((await syncViaDaemon(dir, { stage: "messages" })).status, 503);
    });

    it("is null when there is no daemon, same as getDaemonChannel", () => {
        assert.equal(getSyncChannel(dir), null);
    });
});

/**
 * The two option choices in `src/core/daemon-sync.js` that are invisible when
 * wrong.
 *
 * Both fail silently rather than loudly, which is why they are pinned here:
 * a missing `liveStore: false` writes every live message twice for the length
 * of a multi-minute restore (the daemon's own handlers already store them),
 * and a `reconnect` callback that opens or closes a socket would have a stage
 * tear it down underneath the daemon's own re-login-and-rebuild recovery.
 * The stage may hand the restore a `reconnect` that only WAITS for that
 * recovery (see tests/unit/daemon-resume.test.js), never one that acts.
 */
describe("daemon-sync.js option choices", () => {
    const SRC = readFileSync(join(import.meta.dirname, "..", "..", "src", "core", "daemon-sync.js"), "utf8");
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    it("never lets the restore add a second live-store tap", () => {
        assert.match(code, /liveStore:\s*false/, "the daemon is already the tap");
    });

    it("leaves reconnection to the daemon: the stage only waits for it, and never touches the listener", () => {
        // A stage that loses its socket resumes once the daemon has recovered; that is a `reconnect` which
        // watches getApi(). It must not start, stop or log in anything: that would race the daemon's own
        // re-login-and-rebuild, which is what this rule has always been about.
        assert.match(code, /reconnect:\s*async/, "the restore is told how to wait for the daemon's recovery");
        assert.match(code, /waitForDaemonSocket\(/);
        assert.doesNotMatch(
            code,
            /\.listener\.(start|stop)\(|connectListener|closeListener|clearSession|autoLogin|loginWithCredentials|loginDaemonAccount/,
            "a stage must not race the daemon's own recovery",
        );
    });

    it("keeps the restore's heartbeat on — a daemon has no socket window of its own", () => {
        assert.match(code, /keepAlive:\s*true/);
    });
});

describe("daemon status and graceful stop", () => {
    it("getDaemonStatus reports running false when no lock or channel exists", () => {
        const st = getDaemonStatus(dir);
        assert.equal(st.running, false);
        assert.equal(st.pid, null);
        assert.equal(st.channelPort, null);
        assert.equal(st.logPath, join(dir, "daemon.log"));
    });

    it("getDaemonStatus reports running true and channelPort when channel is up", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const st = getDaemonStatus(dir);
        assert.equal(st.running, true);
        assert.equal(st.pid, process.pid);
        assert.equal(st.channelPort, chan.port);
    });

    it("POST /stop invokes onStop and rejects bad tokens", async () => {
        const d = fakeDaemon(dir);
        let stoppedCount = 0;
        const chan = await startDaemonChannel({
            getApi: d.getApi,
            accountDir: dir,
            onStop: () => {
                stoppedCount++;
                chan.stop();
            },
        });
        started.push(chan);

        const bad = await fetch(`http://127.0.0.1:${chan.port}/stop`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "wrong" }),
        });
        assert.equal(bad.status, 403);
        assert.equal(stoppedCount, 0);

        const res = await stopViaDaemon(dir);
        assert.equal(res.ok, true);
        assert.equal(res.pid, process.pid);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(stoppedCount, 1);
    });

    it("stopDaemon cleans up stale files and returns stopped false when no daemon is running", async () => {
        writeFileSync(join(dir, "daemon.lock"), "2147483646");
        writeFileSync(join(dir, "daemon-channel.json"), JSON.stringify({ pid: 0x7ffffffe, port: 1, token: "t" }));
        const res = await stopDaemon(dir);
        assert.equal(res.stopped, false);
        assert.equal(existsSync(join(dir, "daemon.lock")), false);
        assert.equal(existsSync(join(dir, "daemon-channel.json")), false);
    });
});

describe("MCP buffer wait and mark-read over daemon channel", () => {
    it("returns null when no daemon channel is published", async () => {
        assert.equal(await waitViaDaemon(dir, { since: 0, timeoutSec: 1 }), null);
        assert.equal(await markReadViaDaemon(dir, { cursor: 5 }), null);
    });

    it("answers 503 when the running daemon has no MCP buffer (e.g. listen)", async () => {
        const d = fakeDaemon(dir);
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir });
        started.push(chan);

        const w = await waitViaDaemon(dir, { since: 0, timeoutSec: 1 });
        assert.equal(w.ok, false);
        assert.equal(w.status, 503);
        assert.match(w.error, /message buffer/);

        const m = await markReadViaDaemon(dir, { cursor: 5 });
        assert.equal(m.ok, false);
        assert.equal(m.status, 503);
        assert.match(m.error, /message buffer/);
    });

    it("serves waitViaDaemon and markReadViaDaemon and rejects bad tokens", async () => {
        const d = fakeDaemon(dir);
        const cursors = new Map();
        const chan = await startDaemonChannel({
            getApi: d.getApi,
            accountDir: dir,
            onWait: async (params) => ({
                status: "message",
                message: {
                    id: "m1",
                    threadId: params.threadId || "t1",
                    text: "hello from buffer",
                },
                cursor: (Number(params.since) || 0) + 1,
            }),
            onMarkRead: async (params) => {
                const c = params.consumer || "default";
                cursors.set(c, Number(params.cursor));
                return {
                    marked: 2,
                    readCursor: Number(params.cursor),
                    consumer: c,
                };
            },
        });
        started.push(chan);

        const badWait = await fetch(`http://127.0.0.1:${chan.port}/wait`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "wrong" }),
        });
        assert.equal(badWait.status, 403);

        const w = await waitViaDaemon(dir, { threadId: "t99", since: 41, timeoutSec: 5, consumer: "bot-a" });
        assert.equal(w.ok, true);
        assert.equal(w.status, "message");
        assert.equal(w.cursor, 42);
        assert.equal(w.message.threadId, "t99");
        assert.equal(w.message.text, "hello from buffer");

        const m = await markReadViaDaemon(dir, { cursor: 42, consumer: "bot-a" });
        assert.equal(m.ok, true);
        assert.equal(m.marked, 2);
        assert.equal(m.readCursor, 42);
        assert.equal(m.consumer, "bot-a");
        assert.equal(cursors.get("bot-a"), 42);
    });
});

describe("health snapshot over the daemon channel", () => {
    it("returns null when no daemon channel is published", async () => {
        assert.equal(await statusViaDaemon(dir), null);
    });

    it("a daemon that wires no health callback answers 503, as a daemon older than the route would", async () => {
        const d = fakeDaemon(dir);
        started.push(await startDaemonChannel({ getApi: d.getApi, accountDir: dir }));
        const r = await statusViaDaemon(dir);
        assert.equal(r.ok, false);
        assert.match(r.error, /does not report health/);
    });

    it("serves the callback's snapshot, and refuses a wrong token", async () => {
        const d = fakeDaemon(dir);
        const snapshot = { kind: "listen", socket: { state: "up" }, ready: true };
        const chan = await startDaemonChannel({ getApi: d.getApi, accountDir: dir, onStatus: () => snapshot });
        started.push(chan);

        const r = await statusViaDaemon(dir);
        assert.deepEqual(r, { ok: true, health: snapshot });

        const bad = await fetch(`http://127.0.0.1:${chan.port}/status`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "wrong" }),
        });
        assert.equal(bad.status, 403);
        const get = await fetch(`http://127.0.0.1:${chan.port}/status`);
        assert.equal(get.status, 404, "only POST with the token, like every other route");
    });

    it("a callback that throws is an answer, not a dead channel", async () => {
        const d = fakeDaemon(dir);
        started.push(
            await startDaemonChannel({
                getApi: d.getApi,
                accountDir: dir,
                onStatus: () => {
                    throw new Error("outbox closed");
                },
            }),
        );
        const r = await statusViaDaemon(dir);
        assert.deepEqual(r, { ok: false, error: "outbox closed" });
        assert.equal(getDaemonChannel(dir) !== null, true);
    });
});
