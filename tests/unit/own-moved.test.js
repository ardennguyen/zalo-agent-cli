/**
 * `webhookOwnMoved` (src/mcp/own-moved.js): the webhook is told that one of the account's own messages was stored, by
 * ids only and only when asked for. The part inside the `mcp start` action needs a live login, so its order (after the
 * store) and its reach (no agent) are read from the syntax tree, as in self-heal-wiring.test.js.
 */
import "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as acorn from "acorn";
import { createOwnMoved } from "../../src/mcp/own-moved.js";
import { resolveWebhookOwnMoved } from "../../src/core/deploy-policy.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { walkAst } from "../helpers/api-call-sites.js";

const OWN = "100";
const msg = (over = {}, data = {}) => ({
    isSelf: true,
    threadId: "7",
    type: 0,
    ...over,
    data: { msgId: "1", cliMsgId: "2", content: "private words", dName: "Somebody", uidFrom: "0", ...data },
});

function made({ on = true, mode = "exclude", hidden = [], watches = () => true } = {}) {
    const sent = [];
    const moved = createOwnMoved({
        accountId: OWN,
        enabled: () => on,
        watches,
        hiddenMode: () => mode,
        isHidden: (id) => hidden.includes(id),
        enqueue: (key, payload) => sent.push({ key, payload }),
    });
    return { moved, sent };
}

describe("webhookOwnMoved: the setting", () => {
    it("is off by default, and set by the policy, the environment or the config file, in that order", () => {
        const at = (o) => resolveWebhookOwnMoved({ env: {}, policy: null, accountId: OWN, ...o }).enabled;
        assert.equal(at({}), false);
        assert.equal(at({ config: { webhookOwnMoved: true } }), true);
        assert.equal(at({ config: { webhookOwnMoved: true }, env: { ZALO_WEBHOOK_OWN_MOVED: "0" } }), false);
        assert.equal(at({ env: { ZALO_WEBHOOK_OWN_MOVED: "0", [`ZALO_WEBHOOK_OWN_MOVED_${OWN}`]: "1" } }), true);
        assert.equal(at({ env: { ZALO_WEBHOOK_OWN_MOVED: "1" }, policy: { webhookOwnMoved: false } }), false);
        assert.equal(at({ config: { clientEvents: true } }), false, "clientEvents does not turn it on");
    });

    it("is a policy key that takes true or false", () => {
        const { policy, errors } = validatePolicy({ webhookOwnMoved: true });
        assert.deepEqual([policy.webhookOwnMoved, errors], [true, []]);
        assert.deepEqual(
            validatePolicy({ webhookOwnMoved: "sometimes" }).errors.map((e) => e.key),
            ["webhookOwnMoved"],
        );
    });
});

describe("own_moved: what the webhook gets", () => {
    it("off: nothing", () => {
        const { moved, sent } = made({ on: false });
        assert.equal(moved.stored(msg()), false);
        assert.equal(moved.recalled({ isSelf: true, threadId: "7", data: {} }, { stored: true, msgId: "1" }), false);
        assert.equal(moved.recovered([msg()]), 0);
        assert.deepEqual(sent, []);
    });

    it("the conversation's ids, and nothing of the message", () => {
        const { moved, sent } = made();
        assert.equal(moved.stored(msg()), true);
        assert.equal(moved.stored(msg({ threadId: "8", type: 1 }, { msgId: "3" })), true);
        const [dm, group] = sent.map((s) => s.payload);
        assert.deepEqual(Object.keys(dm), ["event", "accountId", "threadId", "threadType", "at"]);
        assert.deepEqual([dm.event, dm.accountId, dm.threadId, dm.threadType], ["own_moved", OWN, "7", "dm"]);
        assert.ok(Number.isFinite(Date.parse(dm.at)));
        assert.deepEqual([group.threadId, group.threadType], ["8", "group"]);
        assert.doesNotMatch(JSON.stringify([dm, group]), /private words|Somebody|msgId/);
    });

    it("somebody else's message is not one", () => {
        const { moved, sent } = made();
        assert.equal(moved.stored(msg({ isSelf: false })), false);
        assert.equal(moved.recalled({ isSelf: false, threadId: "7", data: {} }, { stored: true, msgId: "1" }), false);
        assert.equal(moved.recovered([msg({ isSelf: false })]), 0);
        assert.deepEqual(sent, []);
    });

    it("the same message waits once, two messages of one conversation are both told", () => {
        const { moved, sent } = made();
        moved.stored(msg());
        moved.stored(msg());
        moved.stored(msg({}, { msgId: "9" }));
        const keys = sent.map((s) => s.key);
        assert.equal(keys[0], keys[1], "the outbox dedupes by the key");
        assert.notEqual(keys[0], keys[2]);
    });

    it("a recall of the account's own message, once the cache says so", () => {
        const { moved, sent } = made();
        const undo = { isSelf: true, isGroup: true, threadId: "8", data: { content: { globalMsgId: "1" } } };
        assert.equal(moved.recalled(undo, { stored: false, reason: "no cached message 1" }), false);
        assert.equal(moved.recalled(undo, { stored: true, msgId: "1" }), true);
        moved.stored(msg());
        assert.deepEqual([sent[0].payload.threadId, sent[0].payload.threadType], ["8", "group"]);
        assert.notEqual(sent[0].key, sent[1].key, "a recall does not hide behind its message's event");
    });

    it("after a catch-up, once per conversation, behind the live events", () => {
        const { moved, sent } = made();
        const back = [msg(), msg({}, { msgId: "5" }), msg({ threadId: "9" }), msg({ threadId: "3", isSelf: false })];
        assert.equal(moved.recovered(back), 2);
        assert.deepEqual(
            sent.map((s) => [s.key, s.payload.threadId, s.payload.catchUp, s.payload.recovered]),
            [
                ["own:5", "7", true, true],
                ["own:1", "9", true, true],
            ],
        );
    });

    it("not for a conversation that is not watched, nor for a hidden one unless hidden chats are shown", () => {
        const told = (o) => made(o).moved.stored(msg());
        assert.equal(told({ watches: () => false }), false);
        assert.equal(told({ hidden: ["7"], mode: "exclude" }), false);
        assert.equal(told({ hidden: ["7"], mode: "contentless" }), false);
        assert.equal(told({ hidden: ["7"], mode: "include" }), true);
    });
});

describe("own_moved: where `mcp start` tells it", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "..", "src", "commands", "mcp.js"), "utf8");
    const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const all = (root, pred) => {
        const out = [];
        walkAst(root, (n) => {
            if (pred(n)) out.push(n);
        });
        return out;
    };
    const handler = (event) =>
        all(
            ast,
            (n) =>
                n.type === "CallExpression" &&
                n.callee?.property?.name === "on" &&
                n.callee.object?.property?.name === "listener" &&
                n.arguments[0]?.value === event,
        );
    const calls = (root, name) =>
        all(root, (n) => n.type === "CallExpression" && (n.callee?.name === name || n.callee?.property?.name === name));
    const told = (root, kind) => calls(root, kind).filter((n) => n.callee.object?.name === "ownMoved");

    it("a message after it was stored and before anything that can hand it to an agent", () => {
        const [on] = handler("message");
        const [tell] = told(on, "stored");
        const [store] = calls(on, "storeLiveMessage");
        const [toAgents] = calls(on, "deliverOwn");
        assert.ok(tell && store && toAgents);
        assert.ok(store.end < tell.start && tell.start < toAgents.start);
    });

    it("a recall after it was applied, and what a catch-up brought back", () => {
        const [on] = handler("undo");
        assert.ok(calls(on, "storeLiveUndo")[0].end < told(on, "recalled")[0].start);
        assert.equal(told(ast, "recovered").length, 1);
    });

    it("the webhook outbox is the only place it goes to", () => {
        const [built] = all(ast, (n) => n.type === "CallExpression" && n.callee?.name === "createOwnMoved");
        const names = built.arguments[0].properties.map((p) => p.key.name).sort();
        assert.deepEqual(names, ["accountId", "enabled", "enqueue", "hiddenMode", "isHidden", "watches"]);
        const enqueue = built.arguments[0].properties.find((p) => p.key.name === "enqueue").value;
        assert.match(source.slice(enqueue.start, enqueue.end), /=> webhookDelivery\?\.enqueue\(key, payload\)$/);
    });
});
