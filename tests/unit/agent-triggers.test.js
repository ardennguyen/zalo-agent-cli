/**
 * How a responder is called (owner, 2026-12-08): a route's trigger is a list of words, like the Companion's names; each
 * word calls as `@word` when it is a tag at the start or among the first few words (after a trail of tags), and as
 * `#word` anywhere in the message (in the route's `#` form). The AI-to-AI guards come first and stay as they were: an
 * AI's message through one of the owner's other accounts, or an AI answering an AI again, calls nobody, whatever it
 * names; a quoted `#word` is never a call. In a group a typed call counts from the account itself, or after a real
 * mention of the account from anyone else, the owner's other accounts included (owner, 2026-12-22).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    MAX_TRIGGER_WORDS,
    checkRouting,
    decide,
    hashtagsOutsideQuotes,
    tagCalledAnywhere,
} from "../../src/core/message-router.js";
import { checkAgents } from "../../src/core/routing-policy.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const OWNER = "9001";
/** The account itself: `OWNER` writing from it (`isSelf`). */
const ACCOUNT = "1001";
const OTHER_OWN_ACCOUNT = "9002";
const CUSTOMER = "5001";
const GROUP = "g1";

const agents = checkAgents([
    { slug: "assistant", name: "Shop AI", credential: "apikey:0123456789ab", kind: "companion" },
    { slug: "coder", name: "Coder", credential: "apikey:ba9876543210" },
    { slug: "builder", name: "Builder", credential: "apikey:aaaaaaaaaaaa" },
]).value;

const routing = (patch = {}) => {
    const r = checkRouting({
        enabled: true,
        owners: [OWNER, OTHER_OWN_ACCOUNT],
        routes: [
            // The owner's two routed agents, each called by a list of words, `@` and `#`.
            { id: "r-dev", target: "coder", match: { trigger: { word: "dev", words: ["code"], forms: ["@", "#"] } } },
            { id: "r-sa", target: "builder", match: { trigger: { words: ["sagent", "build"], forms: ["@", "#"] } } },
            // Only `@`: the `#` option off.
            { id: "r-ops", target: "builder", match: { trigger: { word: "ops", forms: ["@"] } } },
        ],
        default: { target: "assistant" },
        callNames: { assistant: ["AI", "Shop AI"] },
        ...patch,
    });
    assert.equal(r.error, undefined, r.error);
    return r.value;
};

/** A group message typed on the account itself, unless `o` names another sender. */
const fromOwner = (text, o = {}) => {
    const m = { threadId: GROUP, threadType: "group", senderId: OWNER, text, type: "text", ...o };
    return { ...m, isSelf: o.isSelf ?? m.senderId === OWNER };
};
/** A real mention of the account at the start of a text ("@Shop "), and the text without it. */
const tagged = (text) => ({ mentions: [{ uid: ACCOUNT, pos: 0, len: 5 }], bareText: text });
const route = (m, ctx = {}) => decide(m, { cfg: routing(), agents, ownId: ACCOUNT, ...ctx });
const who = (text, o, ctx) => {
    const d = route(fromOwner(text, o), ctx);
    return [d.to, d.by];
};

describe("a route's trigger is a list of words", () => {
    it("keeps the words, checks each, and refuses more than the cap", () => {
        const t = routing().routes.find((r) => r.id === "r-sa").match.trigger;
        assert.deepEqual(t.bares, ["sagent", "build"]);
        assert.equal(t.word, "sagent");
        const tooMany = Array.from({ length: MAX_TRIGGER_WORDS + 1 }, (_, i) => `w${i}`);
        const bad = checkRouting({ routes: [{ id: "x", target: "coder", match: { trigger: { words: tooMany } } }] });
        assert.match(bad.error, /trigger\.words/);
        const two = checkRouting({
            routes: [{ id: "x", target: "coder", match: { trigger: { words: ["ok", "two words"] } } }],
        });
        assert.match(two.error, /trigger\.words\[1\] is not one word/);
    });

    it("every word calls, in both forms: @dev, #dev, @code, #code, @sagent, #build", () => {
        for (const text of ["@dev hi", "#dev hi", "@code hi", "hi #code"])
            assert.deepEqual(who(text), ["coder", "trigger"], text);
        for (const text of ["@sagent hi", "#sagent hi", "@build please", "please #build"])
            assert.deepEqual(who(text), ["builder", "trigger"], text);
    });

    it("an older single-word trigger still works", () => {
        const c = routing({
            routes: [{ id: "x", target: "coder", match: { trigger: { word: "#ticket", who: "anyone" } } }],
        });
        const d = decide(fromOwner("@Shop hello #ticket", { senderId: CUSTOMER }), {
            cfg: c,
            agents,
            ownId: ACCOUNT,
            ...tagged("hello #ticket"),
        });
        assert.deepEqual([d.to, d.by], ["coder", "trigger"]);
    });
});

describe("@word: a tag at the start or among the first few words; #word: anywhere", () => {
    it("@dev at the start, after a trail of tags, or after a greeting calls", () => {
        assert.deepEqual(who("@dev hi"), ["coder", "trigger"]);
        assert.deepEqual(who("Chào anh @dev, xem giúp"), ["coder", "trigger"]);
        assert.deepEqual(who("@Lan @dev xem giúp"), ["coder", "trigger"]);
    });

    it("@dev further into a sentence is the owner talking about it, not a call", () => {
        // The owner talking to people in a group reaches no responder (owner, 2026-12-13).
        assert.deepEqual(who("can you please ask @dev to check it"), ["nobody", "own"]);
        assert.deepEqual(who("can you please ask @dev to check it", { senderId: CUSTOMER }), ["assistant", "default"]);
    });

    it("#dev anywhere calls, mid-sentence too", () => {
        assert.deepEqual(who("please look at the login bug for me later today #dev thanks"), ["coder", "trigger"]);
        assert.deepEqual(who("nhờ xem giúp cái lỗi #sagent này nhé"), ["builder", "trigger"]);
    });

    it("the # option off: #ops is no call; @ops is", () => {
        assert.deepEqual(who("@ops restart"), ["builder", "trigger"]);
        // `#ops` names no responder in a form it answers to: addressed elsewhere, nobody's (owner, 2026-12-13).
        assert.deepEqual(who("#ops restart"), ["nobody", "elsewhere"]);
        // A closing `#ops` may be a plain hashtag: not addressed elsewhere, so the owner's words (owner, 2026-12-13).
        assert.deepEqual(who("please restart it #ops"), ["nobody", "own"]);
    });

    it("a quoted #dev is never a call", () => {
        assert.deepEqual(who('reply with "#dev" when you need it'), ["nobody", "own"]);
        assert.deepEqual(who("reply with `#dev` when you need it"), ["nobody", "own"]);
        const customer = { senderId: CUSTOMER };
        assert.deepEqual(who('reply with "#dev" when you need it', customer), ["assistant", "default"]);
        assert.deepEqual(hashtagsOutsideQuotes('a "#dev" and #code.'), ["#code"]);
    });

    it("#words anywhere naming two responders call none; a call at the start wins over #words further on", () => {
        const d = route(fromOwner("tell me whether #dev or #sagent should take this"));
        assert.deepEqual([d.to, d.by], ["nobody", "own"]);
        assert.ok(d.trace.includes("#words anywhere name several responders: not a call"));
        assert.deepEqual(who("@sagent please note: customers ask #dev for code"), ["builder", "trigger"]);
    });

    it("the Companion's names work the same way: @AI at the start, #AI and #ShopAI anywhere", () => {
        const c = routing({ default: { target: "nobody" } });
        const to = (text) => {
            const d = decide(fromOwner(text), { cfg: c, agents });
            return [d.to, d.by];
        };
        assert.deepEqual(to("@AI hi"), ["assistant", "trigger"]);
        assert.deepEqual(to("Shop AI, hi"), ["assistant", "trigger"]);
        assert.deepEqual(to("summarize this thread for me please #AI"), ["assistant", "trigger"]);
        assert.deepEqual(to("summarize this thread for me #ShopAI please"), ["assistant", "trigger"]);
        assert.deepEqual(to("summarize this thread for me #Shop AI please"), ["assistant", "trigger"]);
        assert.deepEqual(to("what is AI anyway"), ["nobody", "own"]);
        assert.equal(tagCalledAnywhere('say "#AI" to call it', ["ai"]), false);
    });

    it("a customer reaches a route's #word anywhere only when the route lets anyone call", () => {
        const customer = { senderId: CUSTOMER };
        assert.deepEqual(who("my order is late #dev", customer), ["assistant", "default"]);
        const open = routing({
            routes: [
                {
                    id: "r",
                    target: "coder",
                    match: { trigger: { words: ["dev", "code"], forms: ["#"], who: "anyone" } },
                },
            ],
        });
        const d = decide(fromOwner("@Shop my order is late #code", customer), {
            cfg: open,
            agents,
            ownId: ACCOUNT,
            ...tagged("my order is late #code"),
        });
        assert.deepEqual([d.to, d.by], ["coder", "trigger"]);
        // Without the mention of the account, a customer's #code in a group is his own words (owner, 2026-12-22).
        const bare = decide(fromOwner("my order is late #code", customer), { cfg: open, agents, ownId: ACCOUNT });
        assert.deepEqual([bare.to, bare.by], ["assistant", "default"]);
    });
});

describe("the no-AI-to-AI guards come first, whatever the message names", () => {
    it("an AI's marked message through the owner's other account calls nobody, #dev anywhere or @dev first", () => {
        for (const text of ["🤖 Coder: done, ask #dev if more", "🤖 Coder: @dev hi", "🤖 Shop AI: #AI please"]) {
            const d = route(fromOwner(text, { senderId: OTHER_OWN_ACCOUNT }));
            assert.deepEqual([d.to, d.by], ["nobody", "ai"], text);
        }
    });

    it("an AI message the service reports from one of the owner's accounts calls nobody", () => {
        const d = route(fromOwner("please check #dev", { senderId: OTHER_OWN_ACCOUNT }), { ai: { by: "owner" } });
        assert.deepEqual([d.to, d.by], ["nobody", "ai"]);
    });

    it("an AI answering an AI again calls nobody (no chain), #dev anywhere included", () => {
        const d = route(fromOwner("thanks, over to #dev", { senderId: CUSTOMER }), {
            ai: { by: "service", loop: true },
        });
        assert.deepEqual([d.to, d.by], ["nobody", "aiLoop"]);
    });

    it("another service's AI is never the owner: an owner-only #word anywhere does not call", () => {
        const d = route(fromOwner("please check #dev", { senderId: CUSTOMER }), { ai: { by: "service" } });
        assert.notEqual(d.to, "coder");
    });

    it("what the owner types himself on his other account is his call after a mention of this account", () => {
        const other = { senderId: OTHER_OWN_ACCOUNT };
        assert.deepEqual(who("@Shop please check this #dev", other, tagged("please check this #dev")), [
            "coder",
            "trigger",
        ]);
        // Without it, his #dev from another of his accounts is him talking to people (owner, 2026-12-22).
        assert.deepEqual(who("please check this #dev", other), ["nobody", "own"]);
    });
});
