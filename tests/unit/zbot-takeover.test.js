/**
 * A Zalo Bot taken over by another app (3.9.0): a bot has one webhook URL at Zalo and a new setWebhook replaces it with
 * no word to the previous holder. The worker reads getWebhookInfo before it sets the mode and on a timer, stops the bot
 * (state `taken_over`) on a URL that is not its own, never sets or deletes anything then, and only the owner's claim (a
 * first link, a new token, `reclaim`) takes the bot back. The daemon keeps the mark in the bot's sealed record (host
 * only). Also: a `message.unsupported.received` message (content Zalo withholds) is never a call. Nothing here reaches
 * Zalo or a network; ids, hosts and tokens are invented.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import {
    CHECK_EVERY_MS,
    CHECK_JITTER_MS,
    RECHECK_MISSING_MS,
    SILENCE_MS,
    createBotWorker,
    webhookHost,
    webhookUrlHash,
} from "../../src/core/zbot/worker.js";
import {
    accountBots,
    linkAccountBot,
    markBotApplied,
    markBotTakenOver,
    publicAccountBot,
    requestBotClaim,
} from "../../src/core/zbot/account-bots.js";
import { BotApiError } from "../../src/core/zbot/api.js";
import { createBotChannel } from "../../src/core/zbot/channel.js";
import { checkBots } from "../../src/core/zbot/settings.js";
import { createAccessApi } from "../../src/core/access-api.js";
import { policyAuditFile } from "../../src/core/policy-store.js";
import { checkRouting, decide } from "../../src/core/message-router.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { resolveRouting } from "../../src/mcp/agents.js";
import { FAKE_BOT_TOKEN } from "../helpers/fake-bot-api.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OURS = "https://edge.example.com/hooks/zbot/r1";
const THEIRS = "https://builder.example.net/hook/abc123?key=othersecret";
const SECRET = "s".repeat(48);

async function until(cond, what, ms = 2000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 2));
    }
}

/** A Bot API client: getWebhookInfo answers `info` (or a scripted list), every call is recorded. */
function fakeClient({ info = { url: null }, updates = [] } = {}) {
    const c = {
        calls: [],
        info,
        infos: null,
        async getWebhookInfo() {
            c.calls.push("getWebhookInfo");
            return c.infos?.length ? c.infos.shift() : c.info;
        },
        async setWebhook(p) {
            c.calls.push("setWebhook");
            c.info = { url: p.url };
            return { url: p.url, verification: { ok: true, outcome: "webhook.ok" } };
        },
        async deleteWebhook() {
            c.calls.push("deleteWebhook");
            c.info = { url: null };
            return { removed: true };
        },
        async getUpdates() {
            c.calls.push("getUpdates");
            const next = updates.length ? updates.shift() : null;
            if (next === null) return new Promise(() => {});
            if (next instanceof Error) throw next;
            return next;
        },
    };
    return c;
}

/** A worker with a fake client, clock and check timer (the timers are only recorded, a test fires them). */
function rig(client) {
    const clock = { t: 1_800_000_000_000 };
    const timers = [];
    const applied = [];
    const taken = [];
    const logs = [];
    const w = createBotWorker({
        createClient: () => client,
        deliver: async () => ({ stored: true }),
        onApplied: (m) => applied.push(m),
        onTakenOver: (m) => taken.push(m),
        log: (l) => logs.push(l),
        now: () => clock.t,
        random: () => 0.5,
        schedule: (fn, ms) => {
            const t = { fn, ms, cancelled: false, cancel: () => (t.cancelled = true) };
            timers.push(t);
            return t;
        },
        sleep: (ms, signal) =>
            new Promise((resolve) => {
                if (ms >= 3600_000) signal?.addEventListener("abort", resolve, { once: true });
                else setImmediate(resolve);
            }),
    });
    w.setGate({ open: true });
    const live = () => timers.filter((t) => !t.cancelled && !t.fired);
    const fire = async () => {
        const t = live().at(-1);
        t.fired = true;
        t.fn();
        await new Promise((r) => setTimeout(r, 5));
    };
    return { w, clock, timers, live, fire, applied, taken, logs };
}
const hookBot = (o = {}) => ({
    slug: "shop",
    token: FAKE_BOT_TOKEN,
    tokenKey: "t1",
    mode: "webhook",
    enabled: true,
    pollTimeout: 30,
    webhookUrl: OURS,
    webhookSecret: SECRET,
    secretKey: "k1",
    ...o,
});
const pollBot = (o = {}) => hookBot({ mode: "poll", webhookUrl: null, webhookSecret: null, secretKey: null, ...o });
const stateOf = (w) => w.status().bots.find((b) => b.bot === "shop");

describe("the worker: another app's webhook at start", () => {
    it("a bot applied here before finds a foreign URL: taken_over, nothing set or deleted, host only", async () => {
        const client = fakeClient({ info: { url: THEIRS } });
        const { w, taken, applied, logs } = rig(client);
        w.configure({ bots: [hookBot()] });
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        assert.deepEqual(client.calls, ["getWebhookInfo"], "no setWebhook, no deleteWebhook");
        assert.equal(stateOf(w).reason, "another_app");
        assert.deepEqual(stateOf(w).takenOver.host, "builder.example.net");
        assert.deepEqual(taken, [{ slug: "shop", tokenKey: "t1", host: "builder.example.net", claimDone: null }]);
        assert.deepEqual(applied, []);
        const said = JSON.stringify([w.status(), logs, taken]);
        assert.equal(said.includes("othersecret"), false, "never the other URL's query");
        assert.equal(said.includes("/hook/abc123"), false, "never its path");
        w.stop();
    });

    it("poll mode likewise: a foreign webhook is never deleted", async () => {
        const client = fakeClient({ info: { url: THEIRS } });
        const { w } = rig(client);
        w.configure({ bots: [pollBot()] });
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        assert.deepEqual(client.calls, ["getWebhookInfo"]);
        w.stop();
    });

    it("a restart with the daemon's mark calls Zalo for nothing", async () => {
        const client = fakeClient({ info: { url: THEIRS } });
        const { w, live } = rig(client);
        w.configure({
            bots: [hookBot({ takenOver: { at: "2026-12-06T00:00:00.000Z", host: "builder.example.net" } })],
        });
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(client.calls, []);
        assert.equal(live().length, 0, "no check timer for a bot taken over");
        w.stop();
    });

    it("our own URL (configured, or the one registered last) or none: applied as before", async () => {
        for (const info of [{ url: OURS }, { url: `${OURS}/?x=1` }, { url: null }]) {
            const client = fakeClient({ info });
            const { w, applied } = rig(client);
            w.configure({ bots: [hookBot()] });
            await until(() => stateOf(w).state === "webhook", "webhook");
            assert.deepEqual(client.calls, ["getWebhookInfo", "setWebhook"]);
            assert.deepEqual(applied, [
                { slug: "shop", tokenKey: "t1", mode: "webhook", urlHash: webhookUrlHash(OURS), claim: null },
            ]);
            w.stop();
        }
        // The edge URL changed in the config: the old one, registered here, is still ours.
        const old = "https://old-edge.example.com/hooks/zbot/r1";
        const client = fakeClient({ info: { url: old } });
        const { w } = rig(client);
        w.configure({ bots: [hookBot({ appliedUrlHash: webhookUrlHash(old) })] });
        await until(() => stateOf(w).state === "webhook", "webhook");
        assert.deepEqual(client.calls, ["getWebhookInfo", "setWebhook"]);
        w.stop();
    });

    it("the owner's claim (first link, new token) applies over a foreign URL, once", async () => {
        const client = fakeClient({ info: { url: THEIRS } });
        const { w, applied } = rig(client);
        const claim = "2026-12-06T01:00:00.000Z";
        w.configure({ bots: [hookBot({ pendingClaim: claim })] });
        await until(() => stateOf(w).state === "webhook", "webhook");
        assert.deepEqual(client.calls, ["getWebhookInfo", "setWebhook"]);
        assert.equal(applied[0].claim, claim);
        // The daemon's next config still carries the claim (not yet written), then drops it: no second setWebhook.
        w.configure({ bots: [hookBot({ pendingClaim: claim })] });
        w.configure({ bots: [hookBot({ appliedUrlHash: webhookUrlHash(OURS) })] });
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(client.calls.filter((c) => c === "setWebhook").length, 1);
        w.stop();
    });
});

describe("the worker: detection while running, and reclaim", () => {
    it("checks every 5 minutes ± 30 s; a foreign URL stops the bot, and the stream drops it", async () => {
        const client = fakeClient();
        const { w, live, fire, taken } = rig(client);
        w.configure({ bots: [hookBot()] });
        await until(() => stateOf(w).state === "webhook", "webhook");
        const t = live()[0];
        assert.ok(t.ms >= CHECK_EVERY_MS - CHECK_JITTER_MS && t.ms <= CHECK_EVERY_MS + CHECK_JITTER_MS, `${t.ms}`);
        await fire();
        assert.equal(stateOf(w).state, "webhook", "still ours");
        assert.ok(stateOf(w).webhookCheckedAt);
        client.info = { url: THEIRS };
        await fire();
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        assert.equal(taken.length, 1);
        assert.equal(client.calls.filter((c) => c === "setWebhook").length, 1, "never set again");
        w.stop();
    });

    it("a silence of 30 minutes after updates brings the check forward", async () => {
        const client = fakeClient({ updates: [[{ event_name: "message.text.received", message: {} }], null] });
        const { w, live, fire, clock } = rig(client);
        w.configure({ bots: [pollBot()] });
        await until(() => stateOf(w).lastEventAt !== null, "an update");
        assert.equal(live().length, 1);
        assert.ok(live()[0].ms > 60_000, "armed before the update: the regular cadence");
        // 29 minutes on, the regular check runs; the next one aims at the end of the 30-minute silence.
        clock.t += SILENCE_MS - 60_000;
        await fire();
        assert.equal(live().at(-1).ms, 60_000);
        w.stop();
    });

    it("webhook mode: no URL at all twice in a row (60 s apart) is a takeover; once is not", async () => {
        const client = fakeClient();
        const { w, live, fire } = rig(client);
        w.configure({ bots: [hookBot()] });
        await until(() => stateOf(w).state === "webhook", "webhook");
        client.info = { url: null };
        await fire();
        assert.equal(stateOf(w).state, "webhook");
        assert.equal(live().at(-1).ms, RECHECK_MISSING_MS);
        await fire();
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        assert.equal(stateOf(w).takenOver.host, null);
        w.stop();
    });

    it("poll mode: a getUpdates refusal reads getWebhookInfo; a webhook set stops the bot, nothing deleted", async () => {
        const refused = new BotApiError("Bot API getUpdates failed (400): refused", { code: 400 });
        const client = fakeClient({ updates: [refused, null] });
        // None at start (the mode is set), then another app's, set meanwhile.
        client.infos = [{ url: null }, { url: THEIRS }];
        const { w } = rig(client);
        w.configure({ bots: [pollBot()] });
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        assert.deepEqual(client.calls, ["getWebhookInfo", "deleteWebhook", "getUpdates", "getWebhookInfo"]);
        w.stop();
    });

    it("reclaim: a new claim in the config applies once over the other app; a later check finds it ours", async () => {
        const client = fakeClient({ info: { url: THEIRS } });
        const { w, applied, live, fire } = rig(client);
        w.configure({ bots: [hookBot()] });
        await until(() => stateOf(w).state === "taken_over", "taken_over");
        // The daemon's mark arrives, then the owner's claim replaces it.
        w.configure({ bots: [hookBot({ takenOver: { at: "x", host: "builder.example.net" } })] });
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(client.calls.includes("setWebhook"), false);
        const claim = "2026-12-06T02:00:00.000Z";
        w.configure({ bots: [hookBot({ pendingClaim: claim })] });
        await until(() => stateOf(w).state === "webhook", "webhook again");
        assert.deepEqual(
            client.calls.filter((c) => c === "setWebhook"),
            ["setWebhook"],
        );
        assert.equal(applied.at(-1).claim, claim);
        assert.equal(stateOf(w).takenOver, undefined);
        await fire();
        assert.equal(stateOf(w).state, "webhook");
        assert.ok(live().length >= 1);
        w.stop();
    });
});

describe("the bot's record: ownership marks", () => {
    const dir = () => {
        const d = getAccountDir("3101");
        mkdirSync(d, { recursive: true });
        return d;
    };

    it("a first link and a new token carry the owner's claim; applying spends it; a takeover is kept by host", () => {
        const d = dir();
        const { record } = linkAccountBot(d, "desk", { token: FAKE_BOT_TOKEN });
        assert.ok(record.pendingClaim, "a first link claims the bot");
        const key = String(record.tokenAt);
        assert.equal(markBotTakenOver(d, "desk", { tokenKey: key, host: "x.example.net" }), null, "a claim waits");
        const after = markBotApplied(d, "desk", { tokenKey: key, urlHash: "h1", claim: record.pendingClaim });
        assert.equal(after.pendingClaim, undefined);
        assert.ok(after.appliedAt);
        assert.equal(after.updatedAt, record.updatedAt, "updatedAt (the secret's key) unchanged");
        const t = markBotTakenOver(d, "desk", { tokenKey: key, host: "x.example.net" });
        assert.equal(t.takenOver.host, "x.example.net");
        assert.equal(markBotTakenOver(d, "desk", { tokenKey: "other", host: "y.example.net" }), null, "old token");
        const view = publicAccountBot("desk", accountBots(d).desk);
        assert.deepEqual(Object.keys(view.takenOver).sort(), ["at", "host"]);
        assert.equal(JSON.stringify(view).includes("h1"), false, "never the URL hash");
        // The owner takes it back: the mark goes, a claim waits.
        const back = requestBotClaim(d, "desk");
        assert.equal(back.takenOver, undefined);
        assert.ok(back.pendingClaim);
        // A new token clears a takeover too.
        markBotApplied(d, "desk", { tokenKey: key, claim: back.pendingClaim });
        markBotTakenOver(d, "desk", { tokenKey: key, host: "x.example.net" });
        const relinked = linkAccountBot(d, "desk", {
            token: `${FAKE_BOT_TOKEN.split(":")[0]}:newsecretpart0123456789`,
        });
        assert.equal(relinked.record.takenOver, undefined);
        assert.ok(relinked.record.pendingClaim);
        assert.equal(requestBotClaim(d, "nobot"), null);
    });

    it("webhookHost names the host only", () => {
        assert.equal(webhookHost(THEIRS), "builder.example.net");
        assert.equal(webhookHost(null), null);
        assert.equal(webhookHost("not a url"), null);
    });
});

describe("the daemon's bot channel: the worker's ownership messages", () => {
    it("records applied and takenOver in the sealed record, shows taken_over over an idle login, answers reclaim", async () => {
        const accountDir = getAccountDir("3103");
        mkdirSync(accountDir, { recursive: true });
        const { record } = linkAccountBot(accountDir, "shop", { token: FAKE_BOT_TOKEN });
        const tokenKey = String(record.tokenAt);
        const events = [];
        const children = [];
        const ch = createBotChannel({
            accountId: "3103",
            accountDir,
            deliver: () => {},
            onEvent: (e) => events.push(e),
            spawnWorker: () => {
                const c = { sent: [], handlers: {} };
                c.send = (m) => c.sent.push(m);
                c.on = (ev, fn) => (c.handlers[ev] = fn);
                c.kill = () => {};
                children.push(c);
                return c;
            },
            settings: () => ({ present: true, bots: checkBots({ shop: {} }).value, events: null, source: "test" }),
        });
        ch.reload();
        const child = children[0];
        const lastConfig = () => child.sent.filter((m) => m.type === "config").at(-1).bots[0];
        assert.equal(lastConfig().pendingClaim, record.pendingClaim, "a first link carries the owner's claim");
        const say = async (m) => {
            child.handlers.message(m);
            await new Promise((r) => setTimeout(r, 5));
        };
        await say({ type: "applied", slug: "shop", tokenKey, mode: "poll", urlHash: null, claim: record.pendingClaim });
        assert.equal(accountBots(accountDir).shop.pendingClaim, undefined, "the claim is spent");
        assert.ok(accountBots(accountDir).shop.appliedAt);
        assert.equal(lastConfig().pendingClaim, null, "and the worker hears it");
        await say({ type: "takenOver", slug: "shop", tokenKey, host: "builder.example.net", claimDone: null });
        assert.deepEqual(accountBots(accountDir).shop.takenOver.host, "builder.example.net");
        assert.equal(lastConfig().takenOver.host, "builder.example.net");
        // The login is not even healthy (the gate starts closed): the takeover still shows, with its host.
        const b = ch.status().bots.find((x) => x.bot === "shop");
        assert.deepEqual([b.state, b.reason, b.takenOver.host], ["taken_over", "another_app", "builder.example.net"]);
        const ev = events.filter((e) => e.state === "taken_over").at(-1);
        assert.equal(ev.takenOver.host, "builder.example.net");
        assert.equal(JSON.stringify([ch.status(), events]).includes(FAKE_BOT_TOKEN), false);
        // A stale message for an older token changes nothing.
        await say({ type: "takenOver", slug: "shop", tokenKey: "old", host: "other.example.org", claimDone: null });
        assert.equal(accountBots(accountDir).shop.takenOver.host, "builder.example.net");
        // Reclaim: the claim reaches the worker; the answer waits for the worker's status leaving taken_over.
        requestBotClaim(accountDir, "shop");
        const answer = ch.serve({ action: "reclaim", bot: "shop" });
        assert.ok(lastConfig().pendingClaim, "the claim is in the worker's config");
        assert.equal(lastConfig().takenOver, null);
        await say({ type: "status", status: { bots: [{ bot: "shop", state: "polling", tokenState: "ok" }] } });
        const st = await answer;
        assert.equal(st.bots.find((x) => x.bot === "shop").state, "idle", "the gate is closed: idle, not taken_over");
        ch.stop();
    });
});

describe("the admin API: reclaim, and unlinking a bot another app holds", () => {
    const OWN = "3102";
    let dir;
    before(() => {
        dir = getAccountDir(OWN);
        mkdirSync(dir, { recursive: true });
    });
    const res = () => {
        const r = { code: null, body: null, headers: {} };
        r.status = (c) => ((r.code = c), r);
        r.set = (h, v) => (typeof h === "string" ? (r.headers[h] = v) : Object.assign(r.headers, h), r);
        r.json = (b) => ((r.body = b), r);
        return r;
    };
    function api(daemon) {
        const relayed = [];
        const zalo = [];
        const a = createAccessApi({
            config: { bots: { shop: { handler: "routes" } } },
            relay: async (ownId, path, params) => (relayed.push([path, params.action, params.bot ?? null]), daemon),
            botClient: () => ({ deleteWebhook: async () => (zalo.push("deleteWebhook"), { removed: true }) }),
        });
        const call = async (method, path, body = {}) => {
            const r = res();
            await a.handle({ method, body }, r, { who: "admin", ip: "127.0.0.1", path });
            return r;
        };
        return { call, relayed, zalo };
    }

    it("POST .../reclaim: the claim kept, the daemon told, the bot's new state answered, one audit line", async () => {
        const { record } = linkAccountBot(dir, "shop", { token: FAKE_BOT_TOKEN });
        markBotApplied(dir, "shop", { tokenKey: String(record.tokenAt), claim: record.pendingClaim });
        markBotTakenOver(dir, "shop", { tokenKey: String(record.tokenAt), host: "builder.example.net" });
        const daemon = { ok: true, bots: [{ bot: "shop", state: "webhook", mode: "webhook", takenOver: null }] };
        const { call, relayed } = api(daemon);
        const r = await call("POST", `/access/${OWN}/bots/shop/reclaim`);
        assert.equal(r.code, 200);
        assert.deepEqual([r.body.bot, r.body.state, r.body.reclaimed, r.body.applied], ["shop", "webhook", true, true]);
        assert.deepEqual(relayed, [["/bots", "reclaim", "shop"]]);
        const rec = accountBots(dir).shop;
        assert.equal(rec.takenOver, undefined);
        assert.ok(rec.pendingClaim);
        assert.equal(JSON.stringify(r.body).includes(FAKE_BOT_TOKEN), false);
        if (existsSync(policyAuditFile())) {
            const audit = readFileSync(policyAuditFile(), "utf8");
            assert.match(audit, /bot\.reclaim/);
            assert.equal(audit.includes(FAKE_BOT_TOKEN), false);
        }
        // No daemon: the claim waits in the record, the stored view answers.
        const off = await api(null).call("POST", `/access/${OWN}/bots/shop/reclaim`);
        assert.deepEqual([off.code, off.body.applied, off.body.state], [200, false, "stopped"]);
        assert.equal((await api(null).call("POST", `/access/${OWN}/bots/nobot/reclaim`)).body.code, "BOT_NOT_FOUND");
        assert.equal((await api(null).call("GET", `/access/${OWN}/bots/shop/reclaim`)).code, 405);
    });

    it("DELETE a bot another app holds: its webhook is left alone", async () => {
        const rec = accountBots(dir).shop;
        markBotApplied(dir, "shop", { tokenKey: String(rec.tokenAt), claim: rec.pendingClaim });
        markBotTakenOver(dir, "shop", { tokenKey: String(rec.tokenAt), host: "builder.example.net" });
        // With no daemon the stored view says it too.
        const offline = await api(null).call("GET", `/access/${OWN}/bots`);
        const shop = offline.body.bots.find((b) => b.bot === "shop");
        assert.deepEqual([shop.state, shop.takenOver.host], ["taken_over", "builder.example.net"]);
        const { call, zalo } = api({ ok: true });
        const r = await call("DELETE", `/access/${OWN}/bots/shop`);
        assert.equal(r.body.removed, true);
        assert.equal(r.body.webhookRemoved, null);
        assert.deepEqual(zalo, []);
    });
});

describe("content Zalo withholds (`unsupported`) is never a call", () => {
    const AGENTS = [
        { slug: "ai", name: "AI", enabled: true, type: "service", kind: "companion" },
        { slug: "dev", name: "Dev", enabled: true, type: "service" },
    ];
    const msg = {
        threadId: "zb:shop:c1",
        threadType: "group",
        senderId: "u1",
        text: "",
        type: "unsupported",
        unsupported: true,
        channel: { kind: "bot", bot: "shop" },
    };

    it("decide: nobody, ahead of the bot's handler, a channel rule and the default", () => {
        const cfg = checkRouting({
            enabled: true,
            routes: [{ id: "any-bot", target: "ai", match: { channel: "bot:*" } }],
            default: { target: "dev" },
        }).value;
        const d = decide(msg, { cfg, agents: AGENTS, botTarget: "dev", mentionsMe: true, botOwner: true });
        assert.deepEqual([d.to, d.by], ["nobody", "unsupported"]);
        // The same message with content goes where the routes say.
        assert.equal(
            decide({ ...msg, type: "text", text: "hi", unsupported: undefined }, { cfg, agents: AGENTS }).to,
            "ai",
        );
    });

    it("the daemon's router: listed with its flag and no call, routing on or off", async () => {
        const make = (enabled) =>
            createRouterRuntime({
                routingNow: () =>
                    resolveRouting({
                        policy: {
                            routing: {
                                enabled,
                                agents: [
                                    { slug: "ai", name: "AI", kind: "companion", credential: "apikey:0123456789ab" },
                                ],
                                default: { target: "ai" },
                            },
                        },
                    }),
                getApi: () => ({}),
                ids: () => ({ ownId: "1001", send2meId: null }),
                presenceOf: () => ({ state: "listening" }),
            });
        const on = await make(true).onIncoming({ ...msg, msgId: "zb:shop:m1" }, { botTarget: "ai" });
        assert.equal(on.route.to, "nobody");
        assert.equal(on.calls, undefined, "no responder's call");
        assert.equal(on.unsupported, true);
        const off = await make(false).onIncoming({ ...msg, msgId: "zb:shop:m2" });
        assert.equal(off.calls, undefined, "the companion opens no call either");
        assert.equal(off.unsupported, true);
        // A text message with routing off does open the companion's call (the check above is not vacuous).
        const text = await make(false).onIncoming({
            ...msg,
            type: "text",
            text: "hi",
            unsupported: undefined,
            msgId: "m3",
        });
        assert.ok(text.calls?.ai);
    });
});
