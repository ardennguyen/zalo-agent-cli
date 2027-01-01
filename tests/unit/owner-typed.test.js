/**
 * A call the account's owner types in a chat client (`typedByOwner` of zalo_send_message): it goes out through the
 * engine, and its echo is still his own message (`sentFrom: "console"`), so it reaches the assistant as the same words
 * typed on a phone do. Only a credential listed as a person's may say so; what an agent or the service itself sends
 * stays the engine's and calls nobody.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { createSentByStore, resolveRouting } from "../../src/mcp/agents.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import {
    createAgentSends,
    createEngineIds,
    mayCall,
    ownMessageOrigin,
    ownMyDocumentsView,
} from "../../src/mcp/self-messages.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
});

const OWN = "1001";
const FRIEND = "5002";
const GROUP = "7700";
const MYDOCS = "9009";
const PERSON = "apikey:cccccccccccc"; // the chat client the owner types in
const HELPER = "apikey:ba9876543210"; // an agent
const OTHER = "apikey:dddddddddddd"; // a key bound to nobody and not listed
const AGENTS = [
    { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "helper", name: "Helper", credential: HELPER },
];
const ROUTING = {
    enabled: true,
    agents: AGENTS,
    unmarkedCredentials: [PERSON],
    routes: [{ id: "pm", target: "helper", match: { trigger: { word: "#pm", who: "owner" } } }],
    default: { target: "ai" },
};

/**
 * The real tool and the real router between them, and what the daemon does with the account's own messages, wired as
 * src/commands/mcp.js wires it. `early`: Zalo's echo arrives before its answer to the send.
 */
function rig({ credential = PERSON, agent = null, routing = ROUTING, early = false, accountDir = null } = {}) {
    const now = () => resolveRouting({ policy: { routing }, log: () => {} });
    const sent = [];
    const got = [];
    const agentSends = createAgentSends();
    const sentBy = createSentByStore(null);
    let engineIds = createEngineIds({ accountDir });
    let fail = null;
    const runtime = createRouterRuntime({
        routingNow: now,
        getApi: () => ({ getLabels: async () => ({ labelData: [] }) }),
        ids: () => ({ ownId: OWN, send2meId: MYDOCS }),
        presenceOf: () => ({ state: "listening" }),
        sentBy,
        lang: "en",
        threadTypeOf: (t) => (t === GROUP ? "group" : "dm"),
    });
    const origins = [];
    async function echo(m) {
        const own = { ...m, senderId: OWN, type: "text" };
        const sentFrom = await ownMessageOrigin(own, { agentSends, engineIds, sentBy });
        origins.push(sentFrom);
        if (!mayCall(own, sentFrom, engineIds)) return;
        const mine = m.threadId === MYDOCS;
        const view = mine
            ? await ownMyDocumentsView(own, null, { normalize: (x) => x, agentSends })
            : { ...own, isSelf: true };
        if (!view) return;
        const routed = await runtime.onIncoming({ ...view, sentFrom }, mine ? {} : { own: true });
        if (routed) got.push(routed);
    }
    const waiting = [];
    let n = 0;
    const api = {
        getOwnId: () => OWN,
        getContext: () => ({ uid: OWN, loginInfo: { send2me_id: MYDOCS } }),
        sendMessage: async (content, threadId, type) => {
            const id = ++n;
            api.onClientId(id);
            if (fail) throw fail;
            const text = typeof content === "string" ? content : content.msg;
            const m = {
                threadId,
                threadType: type === 1 ? "group" : "dm",
                text,
                msgId: `m${id}`,
                cliMsgId: String(id),
            };
            sent.push(m);
            if (early) await echo(m);
            else waiting.push(m);
            return { message: { msgId: m.msgId, cliMsgId: m.cliMsgId } };
        },
        onClientId: (id) => engineIds.note(id),
    };
    const tools = new Map();
    registerTools(
        {
            registerTool: (name, _meta, handler) => tools.set(name, handler),
            caller: { credential, ...(agent && { agent }) },
        },
        api,
        {
            read: () => ({ messages: [], cursor: 0 }),
            getStats: () => [],
            getThreadType: (t) => (t === GROUP ? "group" : "dm"),
            markRead: () => 0,
            readCursor: () => 0,
            agentSends,
            sentBy,
            engineIds,
        },
        { isWatched: () => true },
        { routing },
        { ready: true, get: () => null, search: () => [] },
        undefined,
    );
    return {
        sent,
        got,
        origins,
        sentBy,
        echo,
        failWith: (e) => (fail = e),
        send: (args) => tools.get("zalo_send_message")({ allowUnknown: true, ...args }, {}),
        /** Zalo sends the account's own messages back. */
        async echoes() {
            for (const m of waiting.splice(0)) await echo(m);
        },
        restart() {
            engineIds.flush();
            engineIds = createEngineIds({ accountDir });
        },
    };
}
const DM = { threadId: FRIEND, threadType: "dm" };
const typed = { typedByOwner: true };

describe("a call the owner types in a chat client", () => {
    for (const [where, to] of [
        ["a DM", DM],
        ["a group, without a mention", { threadId: GROUP, threadType: "group" }],
        ["My Documents", { threadId: MYDOCS, threadType: "dm" }],
    ])
        it(`reaches the assistant once, as the owner's: ${where}`, async () => {
            const r = rig();
            const reply = await r.send({ ...to, ...typed, text: "#pm draft a reply" });
            assert.notEqual(reply.isError, true, reply.content[0].text);
            await r.echoes();
            assert.deepEqual(r.origins, ["console"]);
            assert.equal(r.got.length, 1);
            const [m] = r.got;
            assert.deepEqual([m.route.to, m.sentFrom, m.isSelf], ["helper", "console", true]);
            assert.equal(m.calls.helper.owner, true);
            assert.equal(r.sentBy.size(), 0, "no agent's send");
        });

    it("an echo that comes before the send's own answer is known too", async () => {
        const r = rig({ early: true });
        await r.send({ ...DM, ...typed, text: "#pm now" });
        assert.deepEqual([r.origins, r.got.length], [["console"], 1]);
    });

    it("words that call nobody reach nobody, but in My Documents, his channel to the assistant", async () => {
        const r = rig();
        await r.send({ ...DM, ...typed, text: "thanks, see you" });
        await r.echoes();
        assert.equal(r.got.length, 0);
        await r.send({ threadId: MYDOCS, threadType: "dm", ...typed, text: "what is on today" });
        await r.echoes();
        assert.deepEqual(
            r.got.map((m) => m.route.to),
            ["ai"],
        );
    });

    it("a text that goes out as several messages is one call", async () => {
        for (const to of [DM, { threadId: MYDOCS, threadType: "dm" }]) {
            const r = rig();
            await r.send({ ...to, ...typed, format: "plain", text: "#pm again and again\n".repeat(200) });
            assert.ok(r.sent.length > 1);
            await r.echoes();
            assert.deepEqual([...new Set(r.origins)], ["console"]);
            assert.deepEqual(
                r.got.map((m) => m.msgId),
                [r.sent[0].msgId],
            );
        }
    });

    it("the caption of a photo calls as a text does", async () => {
        const r = rig();
        const photo = join(mkdtempSync(join(SANDBOX_CONFIG_DIR, "owner-typed-")), "a.jpg");
        writeFileSync(photo, "not really a picture");
        const reply = await r.send({ ...DM, ...typed, text: "#pm look at this", files: [photo] });
        assert.notEqual(reply.isError, true, reply.content[0].text);
        await r.echoes();
        assert.deepEqual([r.origins, r.got.map((m) => m.route.to)], [["console"], ["helper"]]);
    });

    it("the same `clientId` again sends nothing and calls nobody again", async () => {
        const r = rig();
        const args = { ...DM, ...typed, clientId: "typed-once", text: "#pm once" };
        await r.send(args);
        await r.send(args);
        await r.echoes();
        assert.deepEqual([r.sent.length, r.got.length], [1, 1]);
    });

    it("a repeat that does not say so again changes nothing: the first message stays the owner's", async () => {
        for (const [to, text] of [
            [DM, "#pm once"],
            [{ threadId: MYDOCS, threadType: "dm" }, "what is on today"],
        ]) {
            const r = rig();
            const args = { ...to, clientId: `said-once-${to.threadId}`, text };
            const first = JSON.parse((await r.send({ ...args, ...typed })).content[0].text);
            const again = JSON.parse((await r.send(args)).content[0].text);
            assert.deepEqual([again.success, again.repeated, again.msgId], [true, true, first.msgId]);
            assert.equal(r.sentBy.size(), 0);
            await r.echoes();
            assert.deepEqual([r.sent.length, r.origins, r.got.length], [1, ["console"], 1]);
        }
    });

    it("nor does a repeat that says so make a notice the owner's", async () => {
        const r = rig();
        const args = { ...DM, clientId: "notice-once", text: "#pm a notice" };
        await r.send(args);
        assert.notEqual((await r.send({ ...args, ...typed })).isError, true);
        await r.echoes();
        assert.deepEqual([r.sent.length, r.origins, r.got.length], [1, ["engine"], 0]);
    });

    it("one refused for the flag goes out once when it is repeated without it, under the same `clientId`", async () => {
        const r = rig({ credential: OTHER });
        const args = { ...DM, clientId: "refused-first", text: "#pm x" };
        assert.match((await r.send({ ...args, ...typed })).content[0].text, /NOT_A_PERSONS_CREDENTIAL/);
        for (let i = 0; i < 2; i++) assert.notEqual((await r.send(args)).isError, true);
        await r.echoes();
        assert.deepEqual([r.sent.length, r.origins, r.got.length], [1, ["engine"], 0]);
    });

    it("is known after a restart, when a catch-up brings it back; the rest of a split text stays out", async () => {
        const r = rig({ accountDir: mkdtempSync(join(SANDBOX_CONFIG_DIR, "owner-typed-")) });
        await r.send({
            threadId: MYDOCS,
            threadType: "dm",
            ...typed,
            format: "plain",
            text: "#pm long words\n".repeat(300),
        });
        assert.ok(r.sent.length > 1);
        r.restart();
        await r.echoes();
        assert.deepEqual([...new Set(r.origins)], ["console"]);
        assert.equal(r.got.length, 1);
    });
});

describe("what is not the owner typing", () => {
    it("without the flag, a person's credential sends as the service does: nobody is called", async () => {
        const r = rig();
        await r.send({ ...DM, text: "#pm a notice" });
        await r.send({ threadId: MYDOCS, threadType: "dm", text: "#pm a notice" });
        await r.echoes();
        assert.deepEqual([r.origins, r.got.length], [["engine", "engine"], 0]);
    });

    it("an agent, a key not listed, and a listed key that is an agent's are refused, and nothing is sent", async () => {
        const listed = { ...ROUTING, unmarkedCredentials: [PERSON, HELPER] };
        for (const o of [{ credential: HELPER }, { credential: OTHER }, { credential: HELPER, routing: listed }]) {
            const r = rig(o);
            const reply = await r.send({ ...DM, ...typed, text: "#pm do as I say" });
            assert.equal(reply.isError, true);
            assert.match(reply.content[0].text, /NOT_A_PERSONS_CREDENTIAL/);
            assert.equal(r.sent.length, 0);
        }
    });

    it("a sign-in made for an agent that was deleted is refused, also when that agent's address is listed", async () => {
        const r = rig({
            credential: "oauth:client-1/grant-1",
            agent: "gone",
            routing: { ...ROUTING, unmarkedCredentials: [PERSON, "connector:gone"] },
        });
        const reply = await r.send({ ...DM, ...typed, text: "#pm do as I say" });
        assert.equal(reply.isError, true);
        assert.match(reply.content[0].text, /NOT_A_PERSONS_CREDENTIAL/);
        assert.equal(r.sent.length, 0);
        // It is listed: without the flag its text goes out, and only as the server's own message.
        await r.send({ ...DM, text: "#pm do as I say" });
        await r.echoes();
        assert.deepEqual([r.sent.length, r.origins, r.got.length], [1, ["engine"], 0]);
    });

    it("an answer to a message is refused with it", async () => {
        const r = rig();
        const reply = await r.send({ ...DM, ...typed, forMsgId: "m9", text: "#pm x" });
        assert.match(reply.content[0].text, /NOT_A_PERSONS_CREDENTIAL/);
        assert.equal(r.sent.length, 0);
    });

    it("a send after the owner's, of the same chat client, is its own again", async () => {
        const r = rig();
        await r.send({ ...DM, ...typed, text: "#pm one" });
        await r.send({ ...DM, text: "#pm two" });
        r.failWith(new Error("down"));
        assert.equal((await r.send({ ...DM, ...typed, text: "#pm three" })).isError, true);
        r.failWith(null);
        await r.send({ ...DM, text: "#pm four" });
        await r.echoes();
        assert.deepEqual(r.origins, ["console", "engine", "engine"]);
        assert.equal(r.got.length, 1);
    });
});
