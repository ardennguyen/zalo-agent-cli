/**
 * The Zalo Bot channel's control surfaces: the `bots` policy block (checked, read from the policy over the config, and
 * absent = nothing), routing with the `channel` condition and the bot's handler, the MCP tools' treatment of `zb:` ids
 * (sends to the bot, reads of the store, BOT_UNSUPPORTED for the rest), the agents' INBOX instructions, the admin API
 * (`/access/<ownId>/bots`) and the fleet controller (`bot` events on its stream, `bots/wake`). Ids and tokens are
 * invented; the token never appears in a reply, the audit log or an event.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { BOT_DEFAULTS, KICKED_NOTICE_DEFAULTS, checkBots, resolveBots } from "../../src/core/zbot/settings.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { checkRouting, decide } from "../../src/core/message-router.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { resolveRouting, inboxInstructions } from "../../src/mcp/agents.js";
import { BOT_READ_TOOLS, botSendRefusal, botThreadsMiddleware, namesBotId } from "../../src/mcp/bot-threads.js";
import { createToolLayer } from "../../src/mcp/tool-layer.js";
import { inboxHandler } from "../../src/mcp/inbox-tool.js";
import { createAccessApi } from "../../src/core/access-api.js";
import { accountBotMe, accountBots, linkAccountBot } from "../../src/core/zbot/account-bots.js";
import { BotApiError } from "../../src/core/zbot/api.js";
import { checkBotSlug, suggestBotSlug } from "../../src/core/zbot/credentials.js";
import { createFleetController } from "../../src/core/fleet-controller.js";
import { policyAuditFile } from "../../src/core/policy-store.js";
import { FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2 } from "../helpers/fake-bot-api.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const SECRET_PART = FAKE_BOT_TOKEN.split(":")[1];
const noToken = (what, value) => {
    const s = typeof value === "string" ? value : JSON.stringify(value);
    for (const t of [FAKE_BOT_TOKEN, SECRET_PART, FAKE_BOT_TOKEN_2]) assert.equal(s.includes(t), false, what);
};

describe("the bots block", () => {
    it("fills in the defaults, shown as such", () => {
        const c = checkBots({ shop: {} });
        assert.deepEqual(c.value, [
            {
                slug: "shop",
                mode: "poll",
                handler: "companion",
                owners: [],
                enabled: true,
                pollTimeout: 30,
                webhookUrl: null,
                perChatMs: 1000,
                perBot: 10,
                monthly: 3000,
                warnAt: 0.8,
                name: null,
                followUpMinutes: 15,
            },
        ]);
        assert.equal(BOT_DEFAULTS.monthly, 3000, "Zalo Basic's monthly sends");
        assert.equal(BOT_DEFAULTS.followUpMinutes, 15, "the owner's default follow-up window (RTE-41)");
    });

    it("name: the bot's display name, trimmed and spaced once; empty or over 100 characters refused", () => {
        assert.equal(checkBots({ shop: { name: "  Bot   Shop " } }).value[0].name, "Bot Shop");
        assert.equal(checkBots({ shop: { name: null } }).value[0].name, null);
        assert.match(checkBots({ shop: { name: "  " } }).error, /name is not a text of 1 to 100/);
        assert.match(checkBots({ shop: { name: "B".repeat(101) } }).error, /name/);
        assert.match(checkBots({ shop: { name: 7 } }).error, /name/);
    });

    it("followUpMinutes: 0 (off) to 120 whole minutes; anything else refused", () => {
        assert.equal(checkBots({ shop: { followUpMinutes: 0 } }).value[0].followUpMinutes, 0);
        assert.equal(checkBots({ shop: { followUpMinutes: 120 } }).value[0].followUpMinutes, 120);
        assert.equal(checkBots({ shop: { followUpMinutes: 30 } }).value[0].followUpMinutes, 30);
        for (const v of [-1, 121, 2.5, "x"])
            assert.match(checkBots({ shop: { followUpMinutes: v } }).error ?? "", /followUpMinutes is 0/, String(v));
        assert.deepEqual(validatePolicy({ bots: { shop: { name: "Bot Shop", followUpMinutes: 5 } } }).errors, []);
    });

    it("pollTimeout: a value over 50 s is held at 50 (Zalo's gateway ends a longer wait); 0 or a fraction refused", () => {
        assert.equal(checkBots({ shop: { pollTimeout: 120 } }).value[0].pollTimeout, 50);
        assert.equal(checkBots({ shop: { pollTimeout: 50 } }).value[0].pollTimeout, 50);
        assert.equal(checkBots({ shop: { pollTimeout: 5 } }).value[0].pollTimeout, 5);
        assert.match(checkBots({ shop: { pollTimeout: 0 } }).error, /pollTimeout is 1 to 50/);
        assert.match(checkBots({ shop: { pollTimeout: 2.5 } }).error, /pollTimeout/);
    });

    it("mode unset: webhook when the bot has a webhook URL (production), else poll (dev and test)", () => {
        const url = "https://edge.example.com/hooks/zbot/r1";
        assert.equal(checkBots({ shop: { webhookUrl: url } }).value[0].mode, "webhook");
        assert.equal(checkBots({ shop: {} }).value[0].mode, "poll");
        assert.equal(
            checkBots({ shop: { webhookUrl: url, mode: "poll" } }).value[0].mode,
            "poll",
            "an explicit mode wins",
        );
    });

    it("refuses what cannot run: a bad name, mode, handler, webhook without an https URL, odd pacing", () => {
        for (const [v, re] of [
            [{ Shop: {} }, /not a bot name/],
            [{ shop: { mode: "push" } }, /mode is poll or webhook/],
            [{ shop: { handler: "ai" } }, /handler/],
            [{ shop: { mode: "webhook" } }, /needs webhookUrl/],
            [{ shop: { mode: "webhook", webhookUrl: "http://edge.example.com/x" } }, /https/],
            [{ shop: { pacing: { perBot: 0 } } }, /perBot/],
            [{ shop: { pacing: { perChat: "soon" } } }, /perChat/],
            [{ shop: { quota: { monthly: -1 } } }, /monthly/],
            [{ shop: { token: "x" } }, /unknown key "token"/],
            [[], /not an object/],
        ])
            assert.match(checkBots(v).error ?? "", re, JSON.stringify(v));
    });

    it("is an account-scope policy key holding no secret; a webhook-mode bot keeps its URL", () => {
        const ok = validatePolicy({
            bots: { shop: { mode: "webhook", webhookUrl: "https://edge.example.com/hooks/zbot/r1" } },
            botEvents: { url: "https://edge.example.com/engine/bot-events" },
        });
        assert.deepEqual(ok.errors, []);
        assert.equal(validatePolicy({ bots: { shop: {} } }, { scope: "tenant" }).errors[0].key, "bots");
        assert.match(validatePolicy({ bots: { shop: { token: FAKE_BOT_TOKEN } } }).errors[0].error, /unknown key/);
    });

    it("absent: nothing runs; the policy wins over mcp-config.json, then the account's own config block", () => {
        assert.deepEqual(resolveBots({ config: {}, accountId: "1001", policy: null }), {
            present: false,
            bots: [],
            events: null,
            source: "default",
            error: null,
            kickedNotice: { ...KICKED_NOTICE_DEFAULTS, ownerSignedOut: KICKED_NOTICE_DEFAULTS.owner },
        });
        const config = { bots: { a: {} }, accounts: { 1001: { bots: { b: {} } } } };
        assert.equal(resolveBots({ config, accountId: "1001", policy: null }).bots[0].slug, "b");
        assert.equal(resolveBots({ config, accountId: "1002", policy: null }).bots[0].slug, "a");
        const live = resolveBots({ config, accountId: "1001", policy: { bots: { c: { handler: "routes" } } } });
        assert.equal(live.bots[0].slug, "c");
        assert.equal(live.source, "policy:bots");
        const broken = resolveBots({ config: { bots: { shop: { mode: "x" } } }, accountId: "1", policy: null });
        assert.equal(broken.present, true);
        assert.deepEqual(broken.bots, [], "a broken block runs no bot");
        assert.match(broken.error, /mode/);
    });
});

describe("routing: the channel condition and the bot's handler", () => {
    const AGENTS = [
        { slug: "ai", name: "AI", enabled: true, type: "service", kind: "companion" },
        { slug: "sales", name: "Sales", enabled: true, type: "service" },
        { slug: "dev", name: "Dev", enabled: true, type: "service" },
    ];
    const cfg = checkRouting({
        enabled: true,
        routes: [
            {
                id: "shop-orders",
                target: "sales",
                match: { channel: "bot:shop", trigger: { word: "#order", who: "anyone" } },
            },
            { id: "any-bot", target: "ai", match: { channel: "bot:*" } },
            { id: "personal-dm", target: "dev", match: { channel: ["personal"], threadType: "dm" } },
        ],
        default: { target: "human" },
    }).value;
    const botMsg = (bot, text = "hi") => ({
        threadId: `zb:${bot}:c1`,
        threadType: "dm",
        senderId: "u1",
        text,
        type: "text",
        channel: { kind: "bot", bot },
    });

    it("checks the condition: personal, bot:<name>, bot:* or a list", () => {
        assert.match(checkRouting({ routes: [{ id: "x", target: "ai", match: { channel: "bot" } }] }).error, /channel/);
        assert.match(
            checkRouting({ routes: [{ id: "x", target: "ai", match: { channel: "bot:A" } }] }).error,
            /channel/,
        );
        assert.deepEqual(cfg.routes[2].match.channel, ["personal"]);
    });

    it("routes by channel: a bot's trigger, any bot, personal only", () => {
        const d = (m, o = {}) => decide(m, { cfg, agents: AGENTS, ...o });
        assert.equal(d(botMsg("shop", "#order 2 áo")).to, "sales");
        assert.equal(d(botMsg("desk", "#order 2 áo")).to, "ai", "the trigger is bot:shop's only");
        assert.equal(d(botMsg("shop")).to, "ai");
        const personal = { threadId: "5001", threadType: "dm", senderId: "5001", text: "hi", type: "text" };
        assert.equal(d(personal).to, "dev");
        assert.equal(d({ ...personal, threadType: "group" }).to, "human");
    });

    it("a bot's handler is a route after the calls and the table, before the default (3.9.0)", () => {
        const call = decide(botMsg("shop", "#order x"), { cfg, agents: AGENTS, botTarget: "dev" });
        assert.deepEqual([call.to, call.by], ["sales", "trigger"], "a call wins over the handler");
        const rule = decide(botMsg("shop"), { cfg, agents: AGENTS, botTarget: "dev" });
        assert.deepEqual([rule.to, rule.by], ["ai", "rule"], "so does a rule of the table");
        const bare = checkRouting({ enabled: true, routes: [cfg.routes[2]], default: { target: "human" } }).value;
        const handled = decide(botMsg("shop"), { cfg: bare, agents: AGENTS, botTarget: "dev" });
        assert.deepEqual([handled.to, handled.by], ["dev", "bot"]);
        // No handler (routes): the Companion when it is on, whatever the default; with none, the default.
        assert.deepEqual(
            [
                decide(botMsg("shop"), { cfg: bare, agents: AGENTS, botTarget: null }).to,
                decide(botMsg("shop"), { cfg: bare, agents: AGENTS, botTarget: null }).by,
            ],
            ["ai", "bot"],
        );
        const noCompanion = AGENTS.filter((a) => a.kind !== "companion");
        assert.equal(decide(botMsg("shop"), { cfg: bare, agents: noCompanion, botTarget: null }).to, "human");
        // Only a bot's message takes a handler.
        const personal = { threadId: "5001", threadType: "dm", senderId: "5001", text: "hi", type: "text" };
        assert.equal(decide(personal, { cfg, agents: AGENTS, botTarget: "ai" }).to, "dev");
    });

    it("follow-up (RTE-41): a message calling nobody goes back to the agent that answered, before table and handler", () => {
        const d = (m, o = {}) => decide(m, { cfg, agents: AGENTS, botTarget: "ai", ...o });
        const f = d(botMsg("shop", "and the second one?"), { botFollowUp: "dev" });
        assert.deepEqual([f.to, f.by], ["dev", "followUp"], "before the table's bot:* rule and the handler");
        const call = d(botMsg("shop", "#order 3 more"), { botFollowUp: "dev" });
        assert.deepEqual([call.to, call.by], ["sales", "trigger"], "an explicit call still wins");
        assert.deepEqual([d(botMsg("shop")).to, d(botMsg("shop")).by], ["ai", "rule"], "no follow-up: as before");
        // The agent turned off: handed on as any message for it (the Companion first), the follow-up kept as the call.
        const off = AGENTS.map((a) => (a.slug === "dev" ? { ...a, enabled: false } : a));
        const fell = d(botMsg("shop", "still there?"), { agents: off, botFollowUp: "dev" });
        assert.deepEqual(
            [fell.to, fell.by, fell.before, fell.calledBy],
            ["ai", "fallback", "dev", "followUp"],
            "the Companion takes it, knowing whose it was",
        );
        assert.equal(d(botMsg("shop"), { botFollowUp: "gone" }).by, "rule", "an agent no longer there: no follow-up");
        const personal = { threadId: "5001", threadType: "dm", senderId: "5001", text: "hi", type: "text" };
        assert.equal(d(personal, { botFollowUp: "sales" }).to, "dev", "only a bot's message has follow-ups");
        const group = { ...botMsg("shop", "ok"), threadType: "group" };
        assert.deepEqual([d(group, { botFollowUp: "dev", mentionsMe: true }).to], ["dev"], "in a bot group too");
    });

    it("a bot group's call after the @Bot mention: read on the text without it (bareText)", () => {
        const triggers = checkRouting({
            enabled: true,
            routes: [
                { id: "t-dev", target: "dev", match: { trigger: { word: "dev", forms: ["@", "#"], who: "anyone" } } },
            ],
            default: { target: "human" },
        }).value;
        const group = (text) => ({ ...botMsg("shop", text), threadType: "group" });
        const d = (text, bareText) =>
            decide(group(text), { cfg: triggers, agents: AGENTS, mentionsMe: true, bareText, botTarget: "ai" });
        assert.deepEqual([d("@Bot Shop @dev fix", null).to], ["ai"], "read with the mention in front: no call");
        assert.deepEqual(
            [d("@Bot Shop @dev fix", "@dev fix").to, d("@Bot Shop @dev fix", "@dev fix").by],
            ["dev", "trigger"],
        );
        assert.equal(d("@Bot Shop #dev ping", "#dev ping").to, "dev");
    });

    it("a bot group's call is never checked against the owner's other accounts through the personal API", async () => {
        const looked = [];
        const runtime = createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: {
                            enabled: true,
                            ownerPhones: ["0901234567"],
                            default: { target: "ai" },
                            callNames: { ai: ["@AI"] },
                            peers: { rank: 1, accounts: [{ phone: "0901234567", rank: 0, names: ["@AI"] }] },
                            agents: [{ slug: "ai", name: "AI", kind: "companion", credential: "apikey:0123456789ab" }],
                        },
                    },
                }),
            getApi: () => ({
                findUser: async () => ({ uid: "7000333" }),
                getGroupInfo: async (ids) => {
                    looked.push(...[ids].flat().map(String));
                    return { gridInfoMap: {} };
                },
                getLabels: async () => ({ labelData: [] }),
            }),
            ids: () => ({ ownId: "1001", send2meId: null }),
            presenceOf: () => ({ state: "listening" }),
        });
        const g = { ...botMsg("shop", "@AI hello"), threadType: "group", msgId: "zb:shop:g1" };
        const routed = await runtime.onIncoming(g, { mentionsMe: true, botTarget: "ai" });
        assert.equal(routed.route.to, "ai", "the bot's own call: answered here, no other account asked about");
        assert.deepEqual(
            looked.filter((id) => id.startsWith("zb:")),
            [],
            "no zb: id reaches the personal group lookup",
        );
        // The same call in a personal group (after a mention of the account) does look the group up: the check the
        // bot path skips.
        await runtime.onIncoming(
            {
                threadId: "7000999",
                threadType: "group",
                senderId: "u9",
                text: "@Me @AI hello",
                type: "text",
                msgId: "p1",
            },
            { mentionsMe: true, mentions: [{ uid: "1001", pos: 0, len: 3 }], bareText: "@AI hello" },
        );
        assert.deepEqual(looked, ["7000999"]);
    });

    it("the daemon's router stamps the route and an event names the channel (no text)", async () => {
        const runtime = createRouterRuntime({
            routingNow: () =>
                resolveRouting({
                    policy: {
                        routing: {
                            enabled: true,
                            routes: [
                                {
                                    id: "b",
                                    target: "sales",
                                    match: { channel: "bot:*", trigger: { word: "#order", who: "anyone" } },
                                },
                            ],
                            agents: [
                                { slug: "ai", name: "AI", kind: "companion", credential: "apikey:0123456789ab" },
                                { slug: "sales", name: "Sales", credential: "apikey:ba9876543210" },
                            ],
                        },
                    },
                }),
            getApi: () => ({}),
            ids: () => ({ ownId: "1001", send2meId: null }),
            presenceOf: () => ({ state: "listening" }),
        });
        const routed = await runtime.onIncoming({ ...botMsg("shop", "#order secret words"), msgId: "zb:shop:m1" });
        assert.equal(routed.route.to, "sales");
        const handled = await runtime.onIncoming({ ...botMsg("shop"), msgId: "zb:shop:m2" }, { botTarget: "ai" });
        assert.deepEqual([handled.route.to, handled.route.by], ["ai", "bot"]);
        const ev = await runtime.serve({ action: "events" });
        assert.deepEqual(
            ev.events.filter((e) => e.kind === "routed").map((e) => [e.to, e.channel]),
            [
                ["sales", "bot:shop"],
                ["ai", "bot:shop"],
            ],
        );
        assert.equal(JSON.stringify(ev).includes("secret words"), false);
    });
});

describe("zalo_inbox route_test on a Zalo Bot conversation", () => {
    const reply = (r) => (r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text));
    const handler = (botRoute) => {
        const tested = [];
        const h = inboxHandler({
            callerOf: () => ({ agent: null, credential: "owner", sub: null }),
            routingNow: () => ({ cfg: { enabled: true }, agents: [] }),
            presence: null,
            router: {
                ready: async () => {},
                test: (m, o = {}) => {
                    tested.push([m, o]);
                    return {
                        to: o.botFollowUp ?? (m.channel ? "ai" : "human"),
                        by: o.botFollowUp ? "followUp" : "x",
                        ruleId: null,
                        trace: [],
                    };
                },
            },
            botRoute,
        });
        return { h, tested };
    };

    it("decides it as the bot channel hands it on (its kind, bare text, owner, handler, follow-up), not as a DM", async () => {
        const asked = [];
        const { h, tested } = handler((p) => {
            asked.push(p);
            return {
                message: {
                    threadId: p.threadId,
                    threadType: "group",
                    channel: { kind: "bot", bot: "shop" },
                    text: p.text,
                },
                opts: { mentionsMe: true, bareText: "dev: go", botOwner: true, botTarget: "ai", botFollowUp: "dev" },
            };
        });
        const r = reply(await h({ action: "route_test", threadId: "zb:shop:zgr-x1", text: "@Bot Shop dev: go" }));
        assert.deepEqual([r.to, r.by], ["dev", "followUp"]);
        assert.deepEqual(asked, [
            { threadId: "zb:shop:zgr-x1", threadType: null, senderId: undefined, text: "@Bot Shop dev: go" },
        ]);
        assert.equal(tested[0][0].channel.kind, "bot");
        assert.equal(tested[0][1].bareText, "dev: go");
        // A personal conversation is tested as before.
        const p = reply(await h({ action: "route_test", threadId: "5001", text: "hi", senderId: "5001" }));
        assert.equal(p.to, "human");
        assert.equal(tested[1][0].channel, undefined);
    });

    it("a bot that does not run here: refused, nothing decided", async () => {
        const { h, tested } = handler(() => null);
        assert.match(reply(await h({ action: "route_test", threadId: "zb:gone:c1", text: "x" })).error, /BOT_UNKNOWN/);
        assert.equal(tested.length, 0);
    });
});

describe("the MCP tools and zb: ids", () => {
    function fakeServer() {
        const tools = new Map();
        return { tools, registerTool: (name, meta, handler) => tools.set(name, handler) };
    }

    it("namesBotId and the send refusals", () => {
        assert.equal(namesBotId({ threadId: "zb:shop:c1" }), true);
        assert.equal(namesBotId({ msgId: "zb:shop:m1" }), true);
        assert.equal(namesBotId({ threadIds: ["1", "zb:shop:c"] }), true);
        assert.equal(namesBotId({ threadId: "123" }), false);
        assert.match(botSendRefusal({ quoteMsgId: "zb:shop:m1", text: "x" }), /BOT_UNSUPPORTED.*quoteMsgId/);
        assert.match(botSendRefusal({ link: "https://x.example.com" }), /link/);
        assert.match(botSendRefusal({ text: "hi @[123]" }), /mention/);
        assert.match(botSendRefusal({ urgency: "urgent", text: "x" }), /urgency/);
        assert.equal(botSendRefusal({ text: "x", urgency: "normal" }), null);
    });

    it("a send goes to the bot path, a read passes with its known-id check off, anything else is refused", async () => {
        const server = fakeServer();
        const calls = [];
        const layer = createToolLayer(server, [
            botThreadsMiddleware({
                send: async (args) => (calls.push(["send", args.threadId]), { ok: "sent" }),
                history: async (args) => (calls.push(["history", args.threadId]), { ok: "history" }),
                err: (m) => ({ isError: true, text: m }),
            }),
        ]);
        const inner = (name) => async (args) => (calls.push([name, args.allowUnknown ?? null]), { ok: name });
        for (const name of ["zalo_send_message", "zalo_get_history", "zalo_get_messages", "zalo_react", "zalo_undo"])
            layer.registerTool(name, {}, inner(name));
        const t = (name) => server.tools.get(name);
        assert.deepEqual(await t("zalo_send_message")({ threadId: "zb:shop:c1", text: "x" }), { ok: "sent" });
        assert.deepEqual(await t("zalo_get_history")({ threadId: "zb:shop:c1" }), { ok: "history" });
        assert.deepEqual(await t("zalo_get_messages")({ threadId: "zb:shop:c1" }), { ok: "zalo_get_messages" });
        const react = await t("zalo_react")({ threadId: "zb:shop:c1", msgId: "zb:shop:m1" });
        assert.equal(react.isError, true);
        assert.match(react.text, /^BOT_UNSUPPORTED: zalo_react/);
        assert.deepEqual(
            await t("zalo_undo")({ threadId: "123", msgId: "9" }),
            { ok: "zalo_undo" },
            "personal: as before",
        );
        assert.deepEqual(calls, [
            ["send", "zb:shop:c1"],
            ["history", "zb:shop:c1"],
            ["zalo_get_messages", true],
            ["zalo_undo", null],
        ]);
        assert.ok(BOT_READ_TOOLS.has("zalo_wait_for_message"));
    });

    it("zalo_conversation typing in a bot conversation goes to the bot; its other actions are refused", async () => {
        const server = fakeServer();
        const calls = [];
        const layer = createToolLayer(server, [
            botThreadsMiddleware({
                send: async () => ({ ok: "sent" }),
                history: async () => ({ ok: "history" }),
                typing: async (args) => (calls.push(["typing", args.threadId]), { ok: "typing" }),
                err: (m) => ({ isError: true, text: m }),
            }),
        ]);
        layer.registerTool("zalo_conversation", {}, async (args) => (calls.push(["personal", args.action]), {}));
        const conv = server.tools.get("zalo_conversation");
        assert.deepEqual(await conv({ action: "typing", threadId: "zb:shop:c1" }), { ok: "typing" });
        const pin = await conv({ action: "pin", threadId: "zb:shop:c1" });
        assert.match(pin.text, /^BOT_UNSUPPORTED: zalo_conversation/);
        await conv({ action: "typing", threadId: "123" });
        assert.deepEqual(calls, [
            ["typing", "zb:shop:c1"],
            ["personal", "typing"],
        ]);
    });

    it("the INBOX instructions say what a bot can do, with or without agents", () => {
        const none = resolveRouting({ policy: { routing: {} } });
        assert.equal(inboxInstructions({ agent: null }, none, []), "");
        const text = inboxInstructions({ agent: null }, none, ["shop"]);
        assert.match(text, /INBOX/);
        assert.match(text, /zb:<bot>:<chat>/);
        assert.match(text, /2000 characters/);
        assert.match(text, /BOT_NO_CONTACT/);
        assert.match(text, /BOT_IDLE/);
    });
});

describe("the admin API: /access/<ownId>/bots", () => {
    const OWN = "3001";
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
    function api({ daemon = null } = {}) {
        const relayed = [];
        const zalo = [];
        const a = createAccessApi({
            config: { bots: { shop: { handler: "routes" } } },
            relay: async (ownId, path, params) => (relayed.push([path, params.action, params.bot ?? null]), daemon),
            botClient: (token) => ({
                getMe: async () => {
                    zalo.push(["getMe"]);
                    if (token === FAKE_BOT_TOKEN_2)
                        throw new BotApiError("Bot API getMe failed (401): invalid", { code: 401 });
                    return {
                        id: "fakebot0001",
                        account_name: "Bot Fake Shop",
                        account_type: "BASIC",
                        can_join_groups: false,
                    };
                },
                deleteWebhook: async () => (zalo.push(["deleteWebhook"]), { url: "" }),
            }),
        });
        const call = async (method, path, body) => {
            const r = res();
            await a.handle({ method, body }, r, { who: "admin", ip: "127.0.0.1", path });
            return r;
        };
        return { call, relayed, zalo };
    }

    it("links a bot (getMe checked, sealed in the account folder), shows no token, and tells the daemon", async () => {
        const { call, relayed, zalo } = api({ daemon: { ok: true } });
        const r = await call("POST", `/access/${OWN}/bots`, {
            bot: "shop",
            token: FAKE_BOT_TOKEN,
            webhookSecret: "w".repeat(48),
        });
        assert.equal(r.code, 201);
        assert.equal(r.body.bot, "shop");
        assert.equal(r.body.botId, "fakebot0001");
        assert.equal(r.body.tokenHint, `…${FAKE_BOT_TOKEN.slice(-4)}`);
        assert.equal(r.body.applied, true);
        noToken("the reply", r.body);
        assert.equal(JSON.stringify(r.body).includes("w".repeat(48)), false, "nor the webhook secret");
        assert.deepEqual(zalo, [["getMe"]]);
        assert.deepEqual(relayed, [["/bots", "reload", null]]);
        assert.equal(accountBots(dir).shop.token, FAKE_BOT_TOKEN);
        const raw = readFileSync(`${dir}/bots.json`);
        assert.equal(raw.includes(Buffer.from(SECRET_PART)), false, "sealed on disk");
        // Again under the same name: the token is replaced.
        const again = await call("POST", `/access/${OWN}/bots`, { bot: "shop", token: FAKE_BOT_TOKEN, check: false });
        assert.equal(again.code, 200);
        assert.equal(again.body.replaced, true);
        assert.equal(again.body.checked, false);
        if (existsSync(policyAuditFile())) noToken("the audit log", readFileSync(policyAuditFile(), "utf8"));
    });

    it("refuses a token Zalo refuses (401), a bad name, a new bot without a token", async () => {
        const { call } = api();
        const bad = await call("POST", `/access/${OWN}/bots`, { bot: "desk", token: FAKE_BOT_TOKEN_2 });
        assert.deepEqual([bad.code, bad.body.code], [400, "BOT_TOKEN_INVALID"]);
        noToken("the refusal", bad.body);
        assert.equal(
            (await call("POST", `/access/${OWN}/bots`, { bot: "Desk", token: FAKE_BOT_TOKEN })).body.code,
            "INVALID_BOT",
        );
        assert.equal((await call("POST", `/access/${OWN}/bots`, { bot: "desk" })).body.code, "INVALID_BOT_TOKEN");
        assert.equal(accountBots(dir).desk, undefined);
    });

    it("GET: the daemon's status when it runs, else the stored view (running: false)", async () => {
        const live = api({ daemon: { ok: true, present: true, bots: [{ bot: "shop", state: "polling" }] } });
        const r1 = await live.call("GET", `/access/${OWN}/bots`);
        assert.deepEqual([r1.body.running, r1.body.bots[0].state], [true, "polling"]);
        const off = api({ daemon: null });
        const r2 = await off.call("GET", `/access/${OWN}/bots`);
        assert.equal(r2.body.running, false);
        assert.equal(r2.body.bots[0].state, "stopped");
        assert.equal(r2.body.bots[0].handler, "routes");
        noToken("the status", r2.body);
    });

    it("DELETE: the webhook removed at Zalo first, then unlinked, and the daemon forgets it", async () => {
        const { call, zalo, relayed } = api({ daemon: { ok: true } });
        const r = await call("DELETE", `/access/${OWN}/bots/shop`);
        assert.deepEqual(r.body, { bot: "shop", removed: true, webhookRemoved: true, applied: true });
        assert.deepEqual(zalo, [["deleteWebhook"]]);
        assert.deepEqual(relayed, [["/bots", "forget", "shop"]]);
        assert.equal(accountBots(dir).shop, undefined);
        assert.equal((await call("DELETE", `/access/${OWN}/bots/shop`)).code, 404);
    });

    it("POST bots/check: the bot's Zalo name before linking, a bot name made from it, nothing stored", async () => {
        const { call, relayed, zalo } = api({ daemon: { ok: true } });
        assert.equal(accountBots(dir).shop, undefined, "the DELETE above left no bot");
        const before = existsSync(`${dir}/bots.json`) ? readFileSync(`${dir}/bots.json`) : null;
        const r = await call("POST", `/access/${OWN}/bots/check`, { token: FAKE_BOT_TOKEN });
        assert.equal(r.code, 200);
        assert.deepEqual(r.body, {
            botId: "fakebot0001",
            name: "Bot Fake Shop",
            accountType: "BASIC",
            canJoinGroups: false,
            suggestedBot: "bot-fake-shop",
            linkedAs: null,
        });
        noToken("the reply", r.body);
        assert.deepEqual(zalo, [["getMe"]]);
        assert.deepEqual(relayed, [], "the daemon is not told: nothing changed");
        const after = existsSync(`${dir}/bots.json`) ? readFileSync(`${dir}/bots.json`) : null;
        assert.deepEqual(after, before, "nothing stored");
        // Linked under a name of the caller's choosing: the same token now says which.
        assert.equal((await call("POST", `/access/${OWN}/bots`, { bot: "desk", token: FAKE_BOT_TOKEN })).code, 201);
        const again = await call("POST", `/access/${OWN}/bots/check`, { token: FAKE_BOT_TOKEN });
        assert.equal(again.body.linkedAs, "desk");
        assert.equal((await call("DELETE", `/access/${OWN}/bots/desk`)).code, 200);
    });

    it("POST bots/check refuses a token Zalo refuses (401), a missing token, and any other method", async () => {
        const { call } = api();
        const bad = await call("POST", `/access/${OWN}/bots/check`, { token: FAKE_BOT_TOKEN_2 });
        assert.deepEqual([bad.code, bad.body.code], [400, "BOT_TOKEN_INVALID"]);
        noToken("the refusal", bad.body);
        assert.equal((await call("POST", `/access/${OWN}/bots/check`, {})).body.code, "INVALID_BOT_TOKEN");
        assert.equal((await call("GET", `/access/${OWN}/bots/check`)).code, 405);
    });

    it("suggestBotSlug: accents dropped, lowercase, one dash between words, at most 32; null when nothing is left", () => {
        assert.equal(suggestBotSlug("Cửa Hàng Đồ Gỗ"), "cua-hang-do-go");
        assert.equal(suggestBotSlug("  Shop AI 24/7 "), "shop-ai-24-7");
        assert.equal(suggestBotSlug("🤖 Trợ lý"), "tro-ly");
        assert.equal(suggestBotSlug("🤖🤖"), null);
        assert.equal(suggestBotSlug(null), null);
        const long = suggestBotSlug("Một cái tên rất dài cho một con bot bán hàng online");
        assert.ok(long.length <= 32 && !long.endsWith("-"), long);
        assert.doesNotThrow(() => checkBotSlug(long));
    });

    it("route-test takes a bot channel", async () => {
        const a = createAccessApi({
            config: {
                routing: {
                    enabled: true,
                    agents: [{ slug: "sales", name: "Sales", credential: "apikey:0123456789ab" }],
                    routes: [{ id: "b", target: "sales", match: { channel: "bot:shop" } }],
                },
            },
        });
        const r = res();
        await a.handle(
            { method: "POST", body: { message: { threadId: "zb:shop:c1", channel: "bot:shop", text: "hi" } } },
            r,
            { who: "admin", ip: "127.0.0.1", path: `/access/${OWN}/route-test` },
        );
        assert.equal(r.body.to, "sales");
    });
});

describe("the fleet controller: bot events and bots/wake", () => {
    const A = "4001";
    const res = () => {
        const r = { code: null, body: null };
        r.status = (c) => ((r.code = c), r);
        r.set = () => r;
        r.json = (b) => ((r.body = b), r);
        return r;
    };
    function controller({ health = null, relay = async () => null, running = true, kicked = false } = {}) {
        const published = [];
        const starts = [];
        const c = createFleetController({
            driver: {
                kind: "spawn",
                start: async (id) => (starts.push(id), { ok: true, detail: "started" }),
                stop: async () => ({ ok: true, detail: "" }),
                restart: async () => ({ ok: true, detail: "" }),
                status: async () => ({ running }),
            },
            listAccounts: () => [{ ownId: A }],
            probe: async () => ({ running, health: health?.(), kicked }),
            relay,
            runCli: async () => ({ code: 0, stdout: "", stderr: "" }),
            webhook: (e) => published.push(e),
        });
        const wake = async () => {
            const r = res();
            await c.handle({ method: "POST", headers: {} }, r, {
                who: "admin",
                ip: "127.0.0.1",
                path: `/accounts/${A}/bots/wake`,
            });
            return r;
        };
        return { c, published, starts, wake };
    }

    it("publishes one `bot` event per change of a bot's state, never a token", async () => {
        let bots = { bots: [{ bot: "shop", state: "polling", mode: "poll", tokenState: "ok" }] };
        const { c, published } = controller({ health: () => ({ socket: { state: "up" }, bots }) });
        await c.poll();
        await c.poll();
        bots = { bots: [{ bot: "shop", state: "idle", reason: "yielded", mode: "poll", tokenState: "ok" }] };
        await c.poll();
        const ev = published.filter((e) => e.event === "bot");
        assert.deepEqual(
            ev.map((e) => [e.bot, e.state, e.previous, e.reason ?? null]),
            [
                ["shop", "polling", null, null],
                ["shop", "idle", "polling", "yielded"],
            ],
        );
        noToken("the events", ev);
    });

    it("wake: a running daemon pulls now; an idle gate keeps the event queued; a stopped one is started", async () => {
        const running = controller({
            relay: async () => ({ ok: true, nudged: true, gate: { open: true, reason: null } }),
        });
        const r1 = await running.wake();
        assert.deepEqual([r1.code, r1.body.running, r1.body.nudged], [200, true, true]);
        const idle = controller({
            relay: async () => ({ ok: true, nudged: true, gate: { open: false, reason: "signed_out" } }),
        });
        const r2 = await idle.wake();
        assert.deepEqual([r2.code, r2.body.code, r2.body.reason], [409, "BOT_IDLE", "signed_out"]);
        // Open elsewhere, the daemon's bots still receive (notice-only): the event is pulled now.
        const elsewhere = controller({
            relay: async () => ({
                ok: true,
                nudged: true,
                gate: { open: false, reason: "yielded", noticeOnly: true },
            }),
        });
        const r2b = await elsewhere.wake();
        assert.deepEqual([r2b.code, r2b.body.running, r2b.body.nudged], [200, true, true]);
        const stopped = controller({ running: false });
        const r3 = await stopped.wake();
        assert.deepEqual([r3.code, r3.body.started], [202, true]);
        assert.deepEqual(stopped.starts, [A]);
        const kicked = controller({ running: false, kicked: true });
        const r4 = await kicked.wake();
        assert.deepEqual([r4.code, r4.body.reason], [409, "kicked"]);
        assert.deepEqual(kicked.starts, [], "a bot event never takes an account back from another session");
        const noBots = controller({
            relay: async () => ({ ok: false, error: "this daemon does not take bots requests" }),
        });
        assert.equal((await noBots.wake()).body.code, "BOTS_NOT_RUNNING");
    });
});

describe("accountBotMe: getMe for a bot linked to the account", () => {
    it("asks Zalo with the account's token, keeps what it says (no claim), and returns no secret", async () => {
        const dir = getAccountDir("3091");
        mkdirSync(dir, { recursive: true });
        linkAccountBot(dir, "shop", { token: FAKE_BOT_TOKEN, botId: "fakebot0001" });
        const before = accountBots(dir).shop;
        const used = [];
        const r = await accountBotMe(dir, "shop", (token) => {
            used.push(token === FAKE_BOT_TOKEN);
            return {
                getMe: async () => ({
                    id: "fakebot0001",
                    account_name: "bot.FAKEHANDLE",
                    account_type: "BASIC",
                    can_join_groups: true,
                }),
            };
        });
        assert.deepEqual(used, [true], "the account's own token");
        assert.deepEqual(
            [r.bot.bot, r.bot.name, r.bot.accountType, r.bot.canJoinGroups],
            ["shop", "bot.FAKEHANDLE", "BASIC", true],
        );
        const after = accountBots(dir).shop;
        assert.equal(after.canJoinGroups, true, "kept in the bot's record");
        assert.equal(after.pendingClaim, before.pendingClaim, "no new claim: the token did not change");
        noToken("the reply", r);
        assert.equal(await accountBotMe(dir, "desk", () => assert.fail("no client for a bot not linked")), null);
    });
});
