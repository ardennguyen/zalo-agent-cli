/**
 * src/core/zbot/worker.js, the bot worker's loops, with a scripted Bot API client and event stream: polling hands each
 * update over before the next call, the login-health gate idles every loop (and says why) and opening it resumes them,
 * a lease lost mid-poll stops everything, a 401 stops one bot, failures back off, and a switch between poll and webhook
 * is put in place at Zalo (deleteWebhook / setWebhook) and moves the bot to the account's event stream, whose events
 * are acknowledged only once stored. Nothing here reaches Zalo or a network.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { BotApiError, createBotClient } from "../../src/core/zbot/api.js";
import { BACKOFF_MIN_MS, POLL_BACKOFF_MAX_MS, createBotWorker, createEventStream } from "../../src/core/zbot/worker.js";
import { runWorkerProcess } from "../../src/core/zbot/zbot-worker.js";
import { FAKE_BOT_TOKEN, startFakeBotApi } from "../helpers/fake-bot-api.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const tick = () => new Promise((r) => setImmediate(r));
async function until(cond, what, ms = 2000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 2));
    }
}
const upd = (id) => ({ event_name: "message.text.received", message: { message_id: id, chat: { id: "c1" } } });

/** A Bot API client whose getUpdates answers from a script (each entry: a list, an error, or a promise). */
function scriptedClient(script = []) {
    const calls = [];
    const client = {
        calls,
        script,
        async getUpdates(o) {
            calls.push(["getUpdates", o.timeout]);
            const next = script.length ? script.shift() : null;
            if (next === null) return new Promise(() => {}); // holds, as a long poll with nothing to say
            if (next instanceof Error) throw next;
            return typeof next === "function" ? next() : next;
        },
        // Who holds the webhook (read before the mode is set, and by the check): none, unless a test says.
        info: { url: null, updated_at: null },
        infoCalls: 0,
        async getWebhookInfo() {
            client.infoCalls += 1;
            return client.info;
        },
        async deleteWebhook() {
            calls.push(["deleteWebhook"]);
            return { url: "" };
        },
        async setWebhook(p) {
            calls.push(["setWebhook", p.url, p.secretToken]);
            return { url: p.url, verification: { ok: true, outcome: "webhook.ok", hint: "fine" } };
        },
    };
    return client;
}

function rig({ script, deliverAnswer = () => ({ stored: true }), stream = null } = {}) {
    const client = scriptedClient(script);
    const delivered = [];
    const sleeps = [];
    const logs = [];
    const statuses = [];
    const w = createBotWorker({
        createClient: () => client,
        deliver: async (item) => {
            delivered.push(item);
            return deliverAnswer(item);
        },
        createStream: stream ? () => stream : null,
        onStatus: (s) => statuses.push(s),
        log: (l) => logs.push(l),
        sleep: (ms, signal) =>
            new Promise((resolve) => {
                sleeps.push(ms);
                if (ms >= 3600_000) signal?.addEventListener("abort", resolve, { once: true });
                else setImmediate(resolve);
            }),
    });
    return { w, client, delivered, sleeps, logs, statuses };
}
const bot = (o = {}) => ({
    slug: "shop",
    token: FAKE_BOT_TOKEN,
    tokenKey: "t1",
    mode: "poll",
    enabled: true,
    pollTimeout: 30,
    webhookUrl: null,
    webhookSecret: null,
    ...o,
});
const stateOf = (w, slug = "shop") => w.status().bots.find((b) => b.bot === slug);

describe("bot worker: polling", () => {
    it("removes the webhook once, then hands every update over before the next getUpdates", async () => {
        const { w, client, delivered } = rig({ script: [[upd("1"), upd("2")], [upd("3")], null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => delivered.length === 3, "three updates");
        assert.deepEqual(
            delivered.map((d) => [d.slug, d.update.message.message_id, d.source]),
            [
                ["shop", "1", "poll"],
                ["shop", "2", "poll"],
                ["shop", "3", "poll"],
            ],
        );
        assert.deepEqual(client.calls.slice(0, 2), [["deleteWebhook"], ["getUpdates", 30]]);
        assert.equal(client.calls.filter((c) => c[0] === "deleteWebhook").length, 1);
        assert.equal(stateOf(w).state, "polling");
        w.stop();
    });

    it("the login-health gate: closed, nothing is polled and the status says why; opened, polling resumes", async () => {
        const { w, client, delivered } = rig({ script: [[upd("1")], null] });
        w.configure({ bots: [bot()] });
        await tick();
        assert.equal(client.calls.length, 0, "the gate starts closed (starting)");
        assert.equal(stateOf(w).state, "idle");
        assert.equal(stateOf(w).reason, "starting");
        for (const reason of ["login_broken", "yielded", "signed_out"]) {
            w.setGate({ open: false, reason });
            await tick();
            assert.equal(stateOf(w).reason, reason);
            assert.equal(w.status().gate.reason, reason);
        }
        assert.equal(client.calls.length, 0);
        w.setGate({ open: true });
        await until(() => delivered.length === 1, "the update after the gate opened");
        assert.equal(stateOf(w).state, "polling");
        assert.equal(w.status().gate.open, true);
        w.stop();
    });

    it("a gate that closes during a poll stops the next getUpdates", async () => {
        let release;
        const held = new Promise((r) => (release = r));
        const { w, client } = rig({ script: [() => held, [upd("x")]] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => client.calls.some((c) => c[0] === "getUpdates"), "the first poll");
        w.setGate({ open: false, reason: "kicked" });
        release([]);
        await tick();
        await tick();
        assert.equal(client.calls.filter((c) => c[0] === "getUpdates").length, 1, "no poll after the gate closed");
        assert.equal(stateOf(w).state, "idle");
        assert.equal(stateOf(w).reason, "kicked");
        w.stop();
    });

    it("a lease lost mid-poll: the result is offered once, then the worker stops and polls no more", async () => {
        const { w, client, delivered } = rig({
            script: [[upd("1"), upd("2")], [upd("3")]],
            deliverAnswer: () => ({ stored: false, leaseLost: true }),
        });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => w.status().leaseLost, "the lease loss");
        await tick();
        assert.equal(delivered.length, 1, "nothing after the daemon said the lease ended");
        assert.equal(client.calls.filter((c) => c[0] === "getUpdates").length, 1);
    });

    it("401: that bot stops (token invalid) until its token changes", async () => {
        const e401 = new BotApiError("Bot API getUpdates failed (401): the bot token is invalid", { code: 401 });
        const { w, client } = rig({ script: [e401] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => stateOf(w)?.state === "token_invalid", "token_invalid");
        assert.equal(stateOf(w).tokenState, "invalid");
        await tick();
        assert.equal(client.calls.filter((c) => c[0] === "getUpdates").length, 1);
        client.script.push([upd("after")]);
        w.configure({ bots: [bot({ tokenKey: "t2" })] });
        await until(() => client.calls.filter((c) => c[0] === "getUpdates").length >= 2, "a poll with the new token");
        w.stop();
    });

    it("a failure backs off 1 s doubling, and a success resets it", async () => {
        const e503 = new BotApiError("maintenance", { code: 503, retryable: true });
        const { w, sleeps, delivered } = rig({ script: [e503, e503, e503, [upd("ok")], null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => delivered.length === 1, "the update after the failures");
        assert.deepEqual(
            sleeps.filter((ms) => ms < 3600_000),
            [BACKOFF_MIN_MS, 2 * BACKOFF_MIN_MS, 4 * BACKOFF_MIN_MS],
        );
        assert.equal(stateOf(w).state, "polling");
        w.stop();
    });

    it("Zalo keeps no queue: every reply (updates or none) opens the next poll at once, with no pause", async () => {
        const { w, client, delivered, sleeps } = rig({ script: [[], [upd("1")], [], [], [upd("2")], null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => client.calls.filter((c) => c[0] === "getUpdates").length === 6, "six polls");
        assert.equal(delivered.length, 2);
        assert.deepEqual(
            sleeps.filter((ms) => ms < 3600_000),
            [],
            "no wait between two polls: an event that comes while none is open is lost",
        );
        w.stop();
    });

    it("the gateway's 504 (a long wait cut off) and Zalo's 400 on deleteWebhook with none set: polling goes on", async () => {
        const api = await startFakeBotApi();
        try {
            api.reply("deleteWebhook", { errorCode: 400, description: "Bad Request" });
            api.reply("getUpdates", { status: 504, raw: "<html>504 Gateway Time-out</html>" });
            api.reply("getUpdates", { status: 504, raw: "<html>504 Gateway Time-out</html>" });
            api.reply("getUpdates", { result: upd("after-504") });
            const delivered = [];
            const sleeps = [];
            const w = createBotWorker({
                createClient: (token) => createBotClient({ token, base: api.base }),
                deliver: async (item) => (delivered.push(item), { stored: true }),
                sleep: (ms, signal) =>
                    new Promise((resolve) => {
                        sleeps.push(ms);
                        if (ms >= 3600_000) signal?.addEventListener("abort", resolve, { once: true });
                        else setImmediate(resolve);
                    }),
            });
            w.setGate({ open: true });
            w.configure({ bots: [bot()] });
            await until(() => delivered.length === 1, "the update after two 504s", 5000);
            w.stop();
            assert.equal(delivered[0].update.message.message_id, "after-504");
            const methods = api.requests.map((r) => r.method);
            assert.deepEqual(methods.slice(0, 5), [
                "getWebhookInfo",
                "deleteWebhook",
                "getUpdates",
                "getUpdates",
                "getUpdates",
            ]);
            assert.deepEqual(
                sleeps.filter((ms) => ms < 3600_000),
                [],
                "a 504 is polled again at once, a 400 for no webhook is no failure",
            );
        } finally {
            await api.close();
        }
    });

    it("a real failure backs off briefly: 1 s doubling, never past 5 s", async () => {
        const net = new BotApiError("no answer", { kind: "network", retryable: true });
        const { w, sleeps, delivered } = rig({ script: [net, net, net, net, net, [upd("ok")], null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot()] });
        await until(() => delivered.length === 1, "the update after the failures");
        assert.deepEqual(
            sleeps.filter((ms) => ms < 3600_000),
            [1000, 2000, 4000, POLL_BACKOFF_MAX_MS, POLL_BACKOFF_MAX_MS],
        );
        assert.equal(POLL_BACKOFF_MAX_MS, 5000);
        w.stop();
    });

    it("a pollTimeout over 50 s is held at 50 (Zalo's gateway ends a longer wait)", async () => {
        const { w, client } = rig({ script: [null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot({ pollTimeout: 120 })] });
        await until(() => client.calls.some((c) => c[0] === "getUpdates"), "the poll");
        assert.deepEqual(
            client.calls.find((c) => c[0] === "getUpdates"),
            ["getUpdates", 50],
        );
        w.stop();
    });

    it("a disabled bot is not polled; a removed one stops", async () => {
        const { w, client } = rig({ script: [null] });
        w.setGate({ open: true });
        w.configure({ bots: [bot({ enabled: false })] });
        await tick();
        assert.equal(stateOf(w).state, "disabled");
        assert.equal(client.calls.length, 0);
        w.configure({ bots: [] });
        assert.equal(w.status().bots.length, 0);
        w.stop();
    });
});

describe("bot worker: webhook mode and the account's event stream", () => {
    function fakeStream(batches) {
        const s = { pulls: [], acks: [] };
        s.pull = async (p) => {
            s.pulls.push(p);
            const next = batches.length ? batches.shift() : null;
            if (next === null) return new Promise(() => {});
            return next;
        };
        s.ack = async (id) => {
            s.acks.push(id);
        };
        return s;
    }
    const hook = {
        mode: "webhook",
        webhookUrl: "https://edge.example.com/hooks/zbot/r1",
        webhookSecret: "s".repeat(48),
    };

    it("poll -> webhook: setWebhook with the URL and secret, events pulled, stored, then acknowledged", async () => {
        const stream = fakeStream([[{ id: "e1", bot: "shop", update: upd("w1") }], null]);
        const { w, client, delivered } = rig({ script: [null], stream });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => stream.acks.length === 1, "the ack");
        assert.deepEqual(client.calls[0], ["setWebhook", hook.webhookUrl, hook.webhookSecret]);
        assert.deepEqual(
            delivered.map((d) => [d.source, d.eventId]),
            [["webhook", "e1"]],
        );
        assert.deepEqual(stream.acks, ["e1"]);
        assert.deepEqual(stream.pulls[0].bots, ["shop"]);
        assert.equal(stateOf(w).state, "webhook");
        assert.equal(stateOf(w).webhook.outcome, "webhook.ok");
        w.stop();
    });

    it("the stream says once that the edge answers, and reports each pull's events to the daemon's status", async () => {
        const stream = fakeStream([[], [{ id: "e1", bot: "shop", update: upd("w1") }], null]);
        const { w, logs, statuses } = rig({ script: [null], stream });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => stream.acks.length === 1, "the ack");
        await until(() => statuses.at(-1).bots[0].lastEventAt !== null, "the reported lastEventAt");
        assert.equal(
            logs.filter((l) => l.startsWith("[bots] event stream: pulling")).length,
            1,
            "said once, not per pull",
        );
        assert.ok(statuses.at(-1).stream.lastPullAt, "the last pull reaches the status");
        w.stop();
    });

    it("an event the daemon did not store is said in the log, with how many stay queued", async () => {
        const stream = fakeStream([
            [
                { id: "e1", bot: "shop", update: upd("a") },
                { id: "e2", bot: "shop", update: upd("b") },
            ],
            null,
        ]);
        const { w, logs } = rig({ script: [null], stream, deliverAnswer: () => ({ stored: false }) });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => logs.some((l) => l.includes("was not stored")), "the log line");
        assert.ok(logs.some((l) => l.includes("an event of shop was not stored; it and the 1 after it stay queued")));
        assert.deepEqual(stream.acks, []);
        w.stop();
    });

    it("webhook -> poll: deleteWebhook first, then getUpdates", async () => {
        const stream = fakeStream([null]);
        const { w, client } = rig({ script: [null], stream });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => client.calls.some((c) => c[0] === "setWebhook"), "setWebhook");
        w.configure({ bots: [bot()], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => client.calls.some((c) => c[0] === "getUpdates"), "getUpdates");
        const order = client.calls.map((c) => c[0]);
        assert.deepEqual(order, ["setWebhook", "deleteWebhook", "getUpdates"]);
    });

    it("an event the daemon did not store is not acknowledged (it stays queued at the edge)", async () => {
        const stream = fakeStream([
            [
                { id: "e1", bot: "shop", update: upd("a") },
                { id: "e2", bot: "shop", update: upd("b") },
            ],
            null,
        ]);
        const { w, delivered } = rig({
            script: [null],
            stream,
            deliverAnswer: (item) => ({ stored: item.eventId === "e1" }),
        });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => stream.acks.length === 1, "the ack");
        assert.deepEqual(stream.acks, ["e1"], "acknowledged up to the last stored one only");
        assert.equal(delivered.length, 2);
        w.stop();
    });

    it("the gate closing during a pull leaves its events unhandled and unacknowledged", async () => {
        let release;
        const stream = fakeStream([() => {}]);
        stream.pull = async (p) => {
            stream.pulls.push(p);
            if (stream.pulls.length > 1) return new Promise(() => {});
            return new Promise((r) => (release = r));
        };
        const { w, delivered } = rig({ script: [null], stream });
        w.setGate({ open: true });
        w.configure({ bots: [bot(hook)], events: { url: "https://edge.example.com/ev", secret: "x" } });
        await until(() => typeof release === "function", "the pull");
        w.setGate({ open: false, reason: "yielded" });
        release([{ id: "e1", bot: "shop", update: upd("late") }]);
        await tick();
        await tick();
        assert.equal(delivered.length, 0);
        assert.deepEqual(stream.acks, []);
        assert.equal(w.status().stream.state, "idle");
        w.stop();
    });

    it("webhook mode without the bot's secret is a configuration error, nothing is set at Zalo", async () => {
        const { w, client } = rig({ script: [null], stream: fakeStream([null]) });
        w.setGate({ open: true });
        w.configure({
            bots: [bot({ ...hook, webhookSecret: null })],
            events: { url: "https://e.example.com", secret: "x" },
        });
        await until(() => stateOf(w)?.state === "error", "the error state");
        assert.match(stateOf(w).error, /secret/);
        assert.equal(client.calls.length, 0);
        w.stop();
    });
});

describe("the event stream's requests", () => {
    it("pull and ack are signed JSON POSTs, like the account's webhook", async () => {
        const seen = [];
        const server = createServer(async (req, res) => {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = Buffer.concat(chunks).toString("utf8");
            seen.push({ headers: req.headers, body: JSON.parse(body), raw: body });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
                JSON.stringify(JSON.parse(body).op === "pull" ? { events: [{ id: "1", bot: "shop" }] } : { ok: 1 }),
            );
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        try {
            const s = createEventStream({
                url: `http://127.0.0.1:${server.address().port}/ev`,
                secret: "edge-secret-0123456789",
                accountId: "1001",
            });
            const events = await s.pull({ after: null, waitSec: 1, bots: ["shop"] });
            await s.ack("1");
            assert.deepEqual(events, [{ id: "1", bot: "shop" }]);
            assert.deepEqual(seen[0].body, { op: "pull", after: null, waitSec: 1, bots: ["shop"], accountId: "1001" });
            assert.deepEqual(seen[1].body, { op: "ack", upTo: "1", accountId: "1001" });
            for (const r of seen) {
                assert.equal(r.headers.authorization, "Bearer edge-secret-0123456789");
                const mac = createHmac("sha256", "edge-secret-0123456789").update(r.raw).digest("hex");
                assert.equal(r.headers["x-zalo-signature"], `sha256=${mac}`);
            }
        } finally {
            server.close();
        }
    });
});

describe("the worker process's IPC", () => {
    it("takes the gate from the daemon, reports it, and ends when the daemon's channel closes", async () => {
        const handlers = {};
        const sent = [];
        let exited = null;
        const worker = runWorkerProcess({
            send: (m) => sent.push(m),
            on: (ev, fn) => (handlers[ev] = fn),
            exit: (c) => (exited = c),
            accountId: "1001",
        });
        assert.deepEqual(sent[0], { type: "ready" });
        handlers.message({ type: "gate", open: false, reason: "signed_out" });
        assert.equal(worker.status().gate.reason, "signed_out");
        assert.ok(
            sent.some((m) => m.type === "status") || sent.some((m) => m.type === "log"),
            "the daemon hears about the gate",
        );
        for (const m of sent) assert.equal(JSON.stringify(m).includes(FAKE_BOT_TOKEN), false);
        handlers.disconnect();
        assert.equal(exited, 0, "the worker ends with its daemon");
    });

    it("as its own process: polls the Bot API, hands an update over, waits for the answer, stops on request", async () => {
        const api = await startFakeBotApi();
        const child = fork(fileURLToPath(new URL("../../src/core/zbot/zbot-worker.js", import.meta.url)), [], {
            env: { ...process.env, ZALO_ZBOT_WORKER: "1", ZALO_ZBOT_ACCOUNT: "1001", ZALO_BOT_API_BASE: api.base },
            stdio: ["ignore", "ignore", "pipe", "ipc"],
            serialization: "json",
        });
        const got = [];
        let stderr = "";
        child.stderr.on("data", (c) => (stderr += c));
        child.on("message", (m) => {
            got.push(m);
            if (m.type === "update") child.send({ type: "delivered", id: m.id, stored: true });
        });
        try {
            api.queueUpdate(upd("proc1"));
            child.send({ type: "gate", open: true });
            child.send({
                type: "config",
                bots: [bot()],
                events: null,
            });
            await until(() => got.some((m) => m.type === "update"), "the update from the worker process", 10_000);
            const u = got.find((m) => m.type === "update");
            assert.deepEqual([u.slug, u.source, u.update.message.message_id], ["shop", "poll", "proc1"]);
            assert.ok(api.requests.some((r) => r.method === "deleteWebhook"));
            const exited = new Promise((r) => child.once("exit", r));
            child.send({ type: "stop" });
            assert.equal(await exited, 0);
            for (const m of got)
                assert.equal(JSON.stringify(m).includes(FAKE_BOT_TOKEN), false, "a message held the token");
            assert.equal(stderr.includes(FAKE_BOT_TOKEN), false);
        } finally {
            child.kill();
            await api.close();
        }
    });
});
