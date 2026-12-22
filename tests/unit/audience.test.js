/**
 * One audience model (3.9.0, src/core/audience.js): who wrote a message and where, read the same way by the Behaviour
 * groups (`routing.access`), the guidelines (`routing.guidelines`) and the routes. The golden fixtures of the guideline
 * order and cut (docs/guideline-order.fixtures.json, shared with the Companion), `where` and `who: labels` on the
 * Behaviour groups with the older `who: groups`, routes by people and labels, and what a message routed elsewhere
 * carries for the Companion (I8).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { checkLabels, checkWhere, labelHit, whereMatches } from "../../src/core/audience.js";
import { callerLevel, checkAccess } from "../../src/core/access.js";
import {
    GUIDELINE_LEVELS,
    checkGuidelines,
    cutGuidelines,
    guidelinesFor,
    guidelinesInstructions,
    permissionGroupOf,
    scopeLevel,
} from "../../src/core/agent-guidelines.js";
import { checkRouting, decide } from "../../src/core/message-router.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { createRouterRuntime } from "../../src/mcp/router-runtime.js";
import { resolveRouting } from "../../src/mcp/agents.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const FIXTURES = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../docs/guideline-order.fixtures.json", import.meta.url)), "utf8"),
);

const OWNER = "9001";
const OWN_ID = "1001";
const CUSTOMER = "5001";
const OTHER = "5003";
const GROUP = "8001";

describe("the golden fixtures: guideline order and cut (I3, docs/guideline-order.fixtures.json)", () => {
    const checked = checkGuidelines({
        items: FIXTURES.guidelines.map((g) => ({
            id: g.id,
            title: g.id,
            text: "x".repeat(g.size),
            scope: g.scope,
            ...(g.routed === undefined ? {} : { routed: g.routed }),
        })),
        groups: FIXTURES.groups,
    });

    it("check as a guidelines block", () => {
        assert.equal(checked.error, undefined);
        assert.deepEqual(GUIDELINE_LEVELS, ["triggered", "task", "chat", "person", "group", "agent", "all"]);
    });

    for (const c of FIXTURES.cases) {
        it(c.name, () => {
            const x = c.context;
            const g = checked.value;
            const labels = x.labels ?? {};
            const labelsOf = (t) => labels[t] ?? [];
            const labelIds = x.labelIds ? new Set(x.labelIds) : null;
            const phones = x.phones ?? {};
            const idsForPhones = (list) => new Set(list.map((p) => phones[p]).filter(Boolean));
            const sender = x.senderId ?? (x.threadType === "dm" ? x.threadId : null);
            const group =
                x.threadId === null
                    ? null
                    : permissionGroupOf(g.groups, {
                          userId: sender,
                          groupId: x.threadId,
                          threadType: x.threadType,
                          isOwner: (u) => x.owner === true && u === sender,
                          idsForPhones,
                          labelsOf,
                          labelIds,
                      });
            assert.equal(group, c.expected.group, "the permission group");
            const triggered = new Set(x.triggered ?? []);
            const list = guidelinesFor(
                g,
                { slug: x.agent },
                {
                    threadId: x.threadId,
                    threadType: x.threadType,
                    senderId: x.senderId ?? null,
                    group,
                    owner: x.owner === true,
                    idsForPhones,
                    labelsOf,
                    labelIds,
                    triggered: [...triggered],
                },
            );
            assert.deepEqual(
                list.map((i) => i.id),
                c.expected.order,
                "the order",
            );
            assert.deepEqual(
                list.map((i) => (triggered.has(i.id) ? "triggered" : scopeLevel(i.scope))),
                c.expected.levels,
                "the levels",
            );
            const cut = cutGuidelines(list, x.max, (i) => i.text.length);
            assert.deepEqual(
                cut.kept.map((i) => i.id),
                c.expected.kept,
                "kept",
            );
            assert.deepEqual(
                cut.left.map((i) => i.id),
                c.expected.left,
                "left out",
            );
        });
    }
});

describe("labels and where", () => {
    it("a label matches by id first, then by its text in any case; a known id never matches by text", () => {
        assert.equal(labelHit({ id: "3", text: "Old" }, [{ id: "3", text: "New" }]), true, "renamed: same id");
        assert.equal(labelHit("vip", [{ id: "4", text: "VIP" }]), true, "text only, any case");
        assert.equal(labelHit({ id: "3", text: "VIP" }, ["vip"]), true, "the conversation's labels as texts");
        assert.equal(labelHit({ id: "3", text: "VIP" }, [{ id: "7", text: "VIP" }], new Set(["3", "7"])), false);
        assert.equal(labelHit({ id: "3", text: "VIP" }, [{ id: "7", text: "VIP" }], new Set(["7"])), true, "id gone");
        assert.equal(labelHit({ id: "3" }, [{ id: "4", text: "3" }]), false);
    });

    it("checks a label list and a where, naming the bad field", () => {
        assert.deepEqual(checkLabels(["VIP", { id: 3, text: "Partner" }, "vip"], "l").value, [
            { text: "VIP" },
            { id: "3", text: "Partner" },
        ]);
        assert.match(checkLabels([{}], "l").error, /names no label/);
        assert.match(checkLabels([{ id: "bad id" }], "l").error, /l\[0\]\.id/);
        assert.deepEqual(checkWhere(undefined, "w").value, { kind: "any" });
        assert.deepEqual(checkWhere({ kind: "threads", threads: [GROUP, GROUP] }, "w").value, {
            kind: "threads",
            threads: [GROUP],
        });
        assert.match(checkWhere({ kind: "chats" }, "w").error, /w\.kind/);
        assert.match(checkWhere({ kind: "dm", threads: [GROUP] }, "w").error, /threads/);
        assert.match(checkWhere({ kind: "labels", threads: [GROUP] }, "w").error, /threads/);
    });

    it("a where takes the conversations it names, and nothing when the type is unknown", () => {
        assert.equal(whereMatches({ kind: "dm" }, { threadType: "dm" }), true);
        assert.equal(whereMatches({ kind: "group" }, { threadType: "dm" }), false);
        assert.equal(whereMatches({ kind: "group" }, { threadType: null }), false);
        assert.equal(whereMatches({ kind: "threads", threads: [GROUP] }, { threadId: GROUP }), true);
        const labelsOf = (t) => (t === GROUP ? [{ id: "3", text: "Team" }] : []);
        assert.equal(whereMatches({ kind: "labels", labels: [{ id: "3" }] }, { threadId: GROUP, labelsOf }), true);
        assert.equal(whereMatches({ kind: "labels", labels: [{ id: "3" }] }, { threadId: OTHER, labelsOf }), false);
    });
});

describe("routing.access: where, who labels, and the older who groups", () => {
    const ACCESS = {
        groups: [
            { id: "me", who: "owner", level: "full" },
            { id: "whole", who: "labels", labels: [{ id: "3", text: "Wholesale" }], level: "reply" },
            { id: "team", who: "groups", groups: [GROUP], level: "full" },
            { id: "dms", who: "everyone", where: { kind: "dm" }, level: "reply" },
            { id: "rest", who: "everyone", level: "read" },
        ],
        default: "none",
    };
    const a = checkAccess(ACCESS).value;
    const labelsOf = (t) => (t === CUSTOMER ? [{ id: "3", text: "Wholesale" }] : []);
    const level = (who) => callerLevel(a, { owner: false, labelsOf, ...who });

    it("checks the new fields and refuses the bad ones", () => {
        assert.deepEqual(a.groups[3].where, { kind: "dm" });
        assert.deepEqual(a.groups[0].where, { kind: "any" }, "where defaults to any");
        assert.deepEqual(a.groups[1].labels, [{ id: "3", text: "Wholesale" }]);
        const bad = (g, re) => assert.match(checkAccess({ groups: [{ id: "x", level: "read", ...g }] }).error, re);
        bad({ who: "everyone", where: { kind: "rooms" } }, /groups\[0\]\.where\.kind/);
        bad({ who: "groups", groups: [GROUP], where: { kind: "dm" } }, /takes no where/);
        bad({ who: "labels", labels: [{ id: "a b" }] }, /groups\[0\]\.labels\[0\]\.id/);
        assert.deepEqual(validatePolicy({ routing: { access: ACCESS } }).errors, []);
        assert.ok(
            validatePolicy({ routing: { access: { groups: [{ id: "x", who: "labels", level: "read", labels: 7 }] } } })
                .errors.length,
        );
        // A checked block checks again unchanged (the policy store keeps the checked value).
        assert.deepEqual(checkAccess(a).value, a);
    });

    it("first match wins with who and where together", () => {
        // The label on the sender's DM, wherever he writes.
        assert.deepEqual(level({ userId: CUSTOMER, threadId: GROUP, threadType: "group" }), {
            level: "reply",
            group: "whole",
        });
        // `who: groups` reads as everyone in those conversations.
        assert.deepEqual(level({ userId: OTHER, threadId: GROUP, threadType: "group" }), {
            level: "full",
            group: "team",
        });
        assert.deepEqual(level({ userId: OTHER, threadId: OTHER, threadType: "dm" }), { level: "reply", group: "dms" });
        assert.deepEqual(level({ userId: OTHER, threadId: "8002", threadType: "group" }), {
            level: "read",
            group: "rest",
        });
        // Moved below the DM group, the label group no longer catches its people's DMs (first match).
        const moved = checkAccess({
            ...ACCESS,
            groups: [ACCESS.groups[3], ...ACCESS.groups.filter((g) => g.id !== "dms")],
        }).value;
        assert.equal(
            callerLevel(moved, { owner: false, userId: CUSTOMER, threadId: CUSTOMER, threadType: "dm", labelsOf })
                .group,
            "dms",
        );
    });

    it("gives the owner the first owner group whose where takes the conversation, else full", () => {
        const o = checkAccess({
            groups: [
                { id: "me-dm", who: "owner", where: { kind: "dm" }, level: "reply" },
                { id: "rest", who: "everyone", level: "read" },
            ],
        }).value;
        assert.deepEqual(callerLevel(o, { owner: true, threadId: OWNER, threadType: "dm" }), {
            level: "reply",
            group: "me-dm",
        });
        assert.deepEqual(callerLevel(o, { owner: true, threadId: GROUP, threadType: "group" }), {
            level: "full",
            group: null,
        });
    });
});

describe("routes: callers by people and labels, labels by id, senders by phone", () => {
    const AGENTS = [{ slug: "dev", name: "Dev", enabled: true, type: "service" }];
    const base = (routes) => ({
        cfg: checkRouting({ enabled: true, owners: [OWNER], routes, default: { target: "human" } }).value,
        agents: AGENTS,
        now: Date.parse("2026-12-06T10:00:00Z"),
    });
    const msg = (o) => ({ threadId: CUSTOMER, threadType: "dm", senderId: CUSTOMER, text: "hi", type: "text", ...o });

    it("checks the new shapes and refuses the bad ones", () => {
        const ok = checkRouting({
            routes: [
                {
                    id: "a",
                    target: "dev",
                    match: { trigger: { word: "#dev", who: "people", users: [CUSTOMER], phones: ["0901234567"] } },
                },
                {
                    id: "b",
                    target: "dev",
                    match: { trigger: { word: "#vip", who: "labels", labels: [{ id: "3", text: "VIP" }] } },
                },
                { id: "c", target: "dev", match: { labels: ["VIP", { id: "4", text: "Partner" }] } },
                { id: "d", target: "dev", match: { senders: { users: [CUSTOMER], phones: ["090 123 4567"] } } },
            ],
        });
        assert.equal(ok.error, undefined);
        const [a, b, c, d] = ok.value.routes;
        assert.deepEqual([a.match.trigger.users, a.match.trigger.phones], [[CUSTOMER], ["0901234567"]]);
        assert.deepEqual(b.match.trigger.labels, [{ id: "3", text: "VIP" }]);
        assert.deepEqual(c.match.labels, [{ text: "VIP" }, { id: "4", text: "Partner" }]);
        assert.deepEqual([d.match.senders, d.match.senderPhones], [[CUSTOMER], ["0901234567"]]);
        const bad = (match, re) =>
            assert.match(checkRouting({ routes: [{ id: "x", target: "dev", match }] }).error, re);
        bad({ trigger: { word: "#a", who: "staff" } }, /trigger\.who/);
        bad({ trigger: { word: "#a", who: "people", users: ["nope"] } }, /trigger\.users/);
        bad({ trigger: { word: "#a", who: "anyone", labels: ["VIP"] } }, /go with who labels/);
        bad({ labels: [{}] }, /match\.labels\[0\]/);
        bad({ senders: { users: [CUSTOMER], groups: [] } }, /unknown field "groups"/);
        bad({ senders: { phones: ["12"] } }, /senders\.phones/);
        assert.deepEqual(
            validatePolicy({ routing: { routes: [{ id: "x", target: "dev", match: { labels: [{ id: "3" }] } }] } })
                .errors,
            [],
        );
        assert.ok(
            validatePolicy({ routing: { routes: [{ id: "x", target: "dev", match: { labels: 3 } }] } }).errors.length,
        );
    });

    it("a trigger for some people or a label: they and the owner may call, nobody else", () => {
        const routes = [
            { id: "p", target: "dev", match: { trigger: { word: "#dev", who: "people", phones: ["0901234567"] } } },
            { id: "l", target: "dev", match: { trigger: { word: "#vip", who: "labels", labels: [{ id: "3" }] } } },
        ];
        const ctx = {
            ...base(routes),
            idsForPhones: (p) => new Set(p.includes("0901234567") ? [CUSTOMER] : []),
            labelsOf: (t) => (t === CUSTOMER ? [{ id: "3", text: "VIP" }] : []),
        };
        assert.deepEqual(
            [decide(msg({ text: "#dev help" }), ctx).to, decide(msg({ text: "#dev help" }), ctx).by],
            ["dev", "trigger"],
        );
        const other = msg({ threadId: OTHER, senderId: OTHER, text: "#dev help" });
        assert.equal(decide(other, ctx).to, "human", "someone else's trigger is no call");
        assert.equal(decide(msg({ threadId: OWNER, senderId: OWNER, text: "#dev x" }), ctx).to, "dev", "the owner");
        // The label on the sender's DM, in a group too, after a real mention of the account (owner, 2026-12-22).
        const inGroup = msg({ threadId: GROUP, threadType: "group", text: "@Shop #vip price?" });
        const tagged = { ...ctx, ownId: "1001", mentions: [{ uid: "1001", pos: 0, len: 5 }], bareText: "#vip price?" };
        assert.equal(decide(inGroup, tagged).ruleId, "l");
        assert.equal(decide({ ...inGroup, senderId: OTHER }, tagged).to, "human");
        assert.equal(decide(inGroup, { ...ctx, ownId: "1001" }).ruleId, null, "no mention of the account: no call");
        // The agent's own short name calls nobody (owner, 2026-12-22): its routes' triggers only.
        assert.equal(decide(msg({ text: "@dev hi" }), ctx).to, "human");
        assert.equal(decide(msg({ threadId: OTHER, senderId: OTHER, text: "@dev hi" }), ctx).to, "human");
    });

    it("match.labels: a renamed label keeps its route; another label of the same text does not take it", () => {
        const ctx = { ...base([{ id: "vip", target: "dev", match: { labels: [{ id: "3", text: "VIP" }] } }]) };
        const renamed = { ...ctx, labelsOf: () => [{ id: "3", text: "Gold" }], labelIds: new Set(["3"]) };
        assert.equal(decide(msg({}), renamed).ruleId, "vip");
        const twin = { ...ctx, labelsOf: () => [{ id: "7", text: "VIP" }], labelIds: new Set(["3", "7"]) };
        assert.equal(decide(msg({}), twin).ruleId, null);
        // The console's test box sends texts only: matched by text.
        assert.equal(decide(msg({}), { ...ctx, labelsOf: () => ["vip"] }).ruleId, "vip");
    });

    it("match.senders: by user id or by the id found for a phone", () => {
        const ctx = {
            ...base([{ id: "boss", target: "dev", match: { senders: { phones: ["0901234567"] } } }]),
            idsForPhones: (p) => new Set(p.includes("0901234567") ? [CUSTOMER] : []),
        };
        assert.equal(decide(msg({}), ctx).ruleId, "boss");
        assert.equal(decide(msg({ threadId: OTHER, senderId: OTHER }), ctx).ruleId, null);
    });
});

describe("guidelines: audience scopes, the narrow-first order and cut, and the two sentences", () => {
    const AGENTS = [
        { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
        { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
    ];

    it("checks an audience scope and refuses a bad one", () => {
        const item = (scope) => ({ items: [{ id: "x", title: "T", text: "t", scope }] });
        const ok = checkGuidelines(item({ who: { kind: "labels", labels: ["VIP"] }, where: { kind: "group" } }));
        assert.deepEqual(ok.value.items[0].scope, {
            who: { kind: "labels", labels: [{ text: "VIP" }] },
            where: { kind: "group" },
        });
        assert.deepEqual(checkGuidelines(item({})).value.items[0].scope, {
            who: { kind: "everyone" },
            where: { kind: "any" },
        });
        assert.equal(
            checkGuidelines({ items: [{ id: "x", title: "T", text: "t", scope: {}, routed: false }] }).error,
            undefined,
        );
        assert.match(checkGuidelines(item({ who: "staff" })).error, /scope\.who\.kind/);
        assert.match(checkGuidelines(item({ who: { kind: "owner", users: [CUSTOMER] } })).error, /takes no users/);
        assert.match(
            checkGuidelines(item({ where: { kind: "threads", threads: ["a b"] } })).error,
            /scope\.where\.threads/,
        );
        assert.match(checkGuidelines(item({ when: 1 })).error, /unknown field "when"/);
        const groups = checkGuidelines({
            groups: [{ id: "g", who: "labels", labels: [{ id: "3" }], where: { kind: "dm" } }],
        });
        assert.deepEqual(groups.value.groups[0].where, { kind: "dm" });
        // A checked block checks again unchanged.
        assert.deepEqual(checkGuidelines(ok.value).value, ok.value);
    });

    it("the instructions list narrow first, cut the broadest, and say guidelines never widen and the narrower wins", () => {
        const long = "x".repeat(600);
        const g = checkGuidelines({
            items: [
                { id: "a", title: "Account", text: long, scope: "all" },
                { id: "b", title: "Mine", text: long, scope: "agent:dev" },
            ],
            instructionsMax: 700,
        }).value;
        const text = guidelinesInstructions(g, { slug: "dev" });
        assert.ok(text.includes("## Mine"), "the narrower one is kept");
        assert.equal(text.includes("## Account"), false, "the broadest is cut");
        assert.match(text, /Not shown here for length: "Account"/);
        assert.match(text, /never widen what you may do/);
        assert.match(text, /follow the narrower one/);
    });

    it("a routed message carries the ids of the guidelines in force for its sender, narrow first", async () => {
        const routing = resolveRouting({
            policy: {
                routing: {
                    enabled: true,
                    owners: [OWNER],
                    agents: AGENTS,
                    routes: [{ id: "all", target: "dev", match: {} }],
                    default: { target: "ai" },
                    guidelines: {
                        items: [
                            { id: "acct", title: "A", text: "a", scope: "all" },
                            {
                                id: "lbl",
                                title: "L",
                                text: "l",
                                scope: { who: { kind: "labels", labels: [{ id: "3" }] } },
                            },
                            { id: "grp", title: "G", text: "g", scope: { where: { kind: "group" } } },
                        ],
                    },
                },
            },
            log: () => {},
        });
        const api = {
            getLabels: async () => ({ labelData: [{ id: 3, text: "Wholesale", conversations: [CUSTOMER] }] }),
        };
        const runtime = createRouterRuntime({
            routingNow: () => routing,
            getApi: () => api,
            ids: () => ({ ownId: OWN_ID, send2meId: "9009" }),
        });
        await runtime.ready();
        const m = await runtime.onIncoming({
            threadId: GROUP,
            threadType: "group",
            senderId: CUSTOMER,
            msgId: "m1",
            text: "hi",
            type: "text",
        });
        const dev = { agent: routing.agents.find((a) => a.slug === "dev") };
        const [seen] = runtime.viewFilter([m], dev);
        // The label on the sender's DM (a person's level) before the account's, then the group audience (list order).
        assert.deepEqual(seen.route.guidelines, ["lbl", "acct", "grp"]);
        // Someone without the label gets only the account-wide ones.
        const plain = await runtime.onIncoming({
            threadId: GROUP,
            threadType: "group",
            senderId: OTHER,
            msgId: "m4",
            text: "hi",
            type: "text",
        });
        assert.deepEqual(runtime.viewFilter([plain], dev)[0].route.guidelines, ["acct", "grp"]);
    });
});

describe("I8: a message routed to another responder says so to the Companion", () => {
    it("carries route.to and route.by; the Companion's view marks it not for it", async () => {
        const routing = resolveRouting({
            policy: {
                routing: {
                    enabled: true,
                    owners: [OWNER],
                    agents: [
                        { slug: "ai", name: "AI", credential: "apikey:0123456789ab", kind: "companion" },
                        { slug: "dev", name: "Dev", credential: "apikey:ba9876543210" },
                    ],
                    routes: [{ id: "partners", target: "dev", match: { labels: [{ id: "5", text: "Partner" }] } }],
                    default: { target: "ai" },
                },
            },
            log: () => {},
        });
        const api = { getLabels: async () => ({ labelData: [{ id: 5, text: "Partner", conversations: [CUSTOMER] }] }) };
        const runtime = createRouterRuntime({
            routingNow: () => routing,
            getApi: () => api,
            ids: () => ({ ownId: OWN_ID, send2meId: "9009" }),
        });
        await runtime.ready();
        const routed = await runtime.onIncoming({
            threadId: CUSTOMER,
            threadType: "dm",
            senderId: CUSTOMER,
            msgId: "m2",
            text: "hello",
            type: "text",
        });
        assert.deepEqual([routed.route.to, routed.route.by, routed.route.ruleId], ["dev", "rule", "partners"]);
        assert.equal(routed.calls.ai, undefined, "no call for the Companion");
        const ai = { agent: routing.agents.find((a) => a.slug === "ai") };
        assert.deepEqual(runtime.viewFilter([routed], ai), [], "not in the Companion's own view");
        // With no route matching, the default route's responder (the Companion) gets it: route.by "default".
        const other = await runtime.onIncoming({
            threadId: OTHER,
            threadType: "dm",
            senderId: OTHER,
            msgId: "m3",
            text: "hi",
            type: "text",
        });
        assert.deepEqual([other.route.to, other.route.by], ["ai", "default"]);
    });
});
