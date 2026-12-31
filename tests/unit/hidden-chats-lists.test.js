/**
 * A list leaves the account's hidden chats out, and what is written back from such a list loses none of them: labels
 * (both ways Zalo takes a label update), and the search history. Red if a hidden conversation is taken off a label or
 * out of the history by a caller that was never shown it, or if a reply shows one.
 *
 * Every id here is fake (tests/unit/no-real-ids.test.js).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { harness, sent, sessionOk } from "../helpers/web-call.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, initDb, upsertCloudItem, upsertThread } from "../../src/core/db.js";
import { hiddenChatsFor, resetHiddenChatsRegistry } from "../../src/core/hidden-chats.js";
import { keepUnseen } from "../../src/core/label-edit.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { hiddenChatsMiddleware, keepHiddenSearches } from "../../src/mcp/own-conversation.js";
import { actionMethods } from "../../src/zalo/api/actions.js";

const OWN = "1000000000000000001";
const HIDDEN = "1000000000000000002";
const VISIBLE = "1000000000000000004";
const HIDDEN_GROUP = "2000000000000000003";
const GROUP = "2000000000000000005";
const ROOT = mkdtempSync(join(tmpdir(), "zalo-hidden-lists-"));
const hide = (...ids) =>
    hiddenChatsFor(OWN, { stateDir: ROOT }).setFromServer({ threads: ids.map((thread_id) => ({ thread_id })) });

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    initDb(join(ROOT, "zalo.sqlite"));
    for (const [threadId, type] of [
        [HIDDEN, "dm"],
        [VISIBLE, "dm"],
        [HIDDEN_GROUP, "group"],
        [GROUP, "group"],
    ])
        upsertThread({ threadId, type, name: `T${threadId.slice(-1)}`, lastUpdate: 1 });
});
after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(() => {
    resetHiddenChatsRegistry();
    hide(HIDDEN, HIDDEN_GROUP);
});

const LABELS = [
    { id: 1, text: "Work", color: "#0068FF", offset: 0, conversations: [`g${HIDDEN_GROUP}`, VISIBLE, `g${GROUP}`] },
    { id: 2, text: "Home", color: "#D91B1B", offset: 1, conversations: [HIDDEN] },
];

/** The server's tools over a session that keeps labels the way `flow` says; `asked` has what it was asked. */
function server({ flow = 1, hiddenChats = "exclude", reply } = {}) {
    const asked = [];
    const list = () => ({ labelData: structuredClone(LABELS), version: 5, lastUpdateTime: 9 });
    const session = {
        ctx: { uid: OWN, settings: { features: { chat_label: { api: { update_label_version: flow } } } } },
        call: async (def, args) => {
            if (def.method === "post") asked.push([def.path.split("/").slice(-2).join("/"), structuredClone(args)]);
            return list();
        },
    };
    const { getLabels, updateLabels } = actionMethods(session);
    const web = harness(reply);
    const map = new Map();
    registerTools(
        { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
        { ...web.api, getOwnId: () => OWN, getLabels, updateLabels },
        { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], getThreadType: () => null },
        { isWatched: () => true },
        { hiddenChats },
        { ready: true, get: () => null, search: () => [] },
        ROOT,
    );
    const call = async (name, args) => {
        const { meta, handler } = map.get(name);
        const res = await handler(meta.inputSchema.parse(args), {});
        const text = res.content.map((c) => c.text).join("\n");
        return { text, isError: res.isError === true, body: res.isError ? null : JSON.parse(res.content[0].text) };
    };
    return { call, asked, web: web.calls };
}

const showsHidden = (text) => text.includes(HIDDEN) || text.includes(HIDDEN_GROUP);

describe("a label list written back", () => {
    /** The list as the caller got it, changed by `change`, written back. */
    async function saved(flow, change, o = {}) {
        const s = server({ flow, ...o });
        const { labelData, version } = (await s.call("zalo_label", { action: "list" })).body;
        await o.between?.();
        const written = change(labelData);
        const r = await s.call("zalo_label", { action: "update", labelData: written, version, confirm: true });
        assert.equal(r.isError, false, r.text);
        return { ...r, asked: s.asked, listed: labelData };
    }
    const recolored = (labels) => labels.map((l) => (l.id === 2 ? { ...l, color: "#4BC377" } : l));

    it("in one request: another label's new color takes no hidden chat off any label", async () => {
        const { asked, text, listed } = await saved(1, recolored);
        assert.deepEqual(
            listed.map((l) => l.conversations),
            [[VISIBLE, `g${GROUP}`], []],
        );
        const [[path, args]] = asked;
        assert.equal(path, "convlabel/update");
        assert.equal(asked.length, 1);
        assert.equal(args.version, 5);
        assert.equal(args.labelData[1].color, "#4BC377");
        for (const i of [0, 1])
            assert.deepEqual([...args.labelData[i].conversations].sort(), [...LABELS[i].conversations].sort());
        assert.equal(showsHidden(text), false, "nor does the reply show one");
    });

    it("label by label: the plan has the color, and removes nothing", async () => {
        const { asked, text } = await saved(2, recolored);
        assert.deepEqual(
            asked.map(([path, a]) => [path, a.labelInfo.id, a.labelInfo.color, a.add, a.remove]),
            [["manage/update", 2, "#4BC377", [], []]],
        );
        assert.equal(showsHidden(text), false);
    });

    it("what the caller saw and took off goes, alone", async () => {
        const without = (labels) =>
            labels.map((l) => ({ ...l, conversations: l.conversations.filter((c) => c !== VISIBLE) }));
        const { asked } = await saved(2, without);
        assert.deepEqual(
            asked.map(([path, a]) => [path, a.labelInfo.id, a.add, a.remove]),
            [["manage/update", 1, [], [VISIBLE]]],
        );
    });

    it("a label left out is deleted with all it has", async () => {
        const first = (labels) => labels.filter((l) => l.id === 1);
        const one = await saved(1, first);
        assert.deepEqual(
            one.asked[0][1].labelData.map((l) => l.id),
            [1],
        );
        const each = await saved(2, first);
        assert.deepEqual(each.asked, [["manage/delete", { labelIds: [2] }]]);
    });

    it("a chat that is shown again between the two keeps its label too", async () => {
        for (const flow of [1, 2]) {
            const { asked } = await saved(flow, recolored, { between: () => hide() });
            if (flow === 1)
                assert.ok(asked[0][1].labelData[0].conversations.includes(`g${HIDDEN_GROUP}`), "in one request");
            else assert.deepEqual(asked[0][1].remove, []);
            hide(HIDDEN, HIDDEN_GROUP);
        }
    });

    it("a list that labels a hidden chat anew is refused, and nothing is written", async () => {
        const s = server();
        const moved = LABELS.map((l) => (l.id === 1 ? { ...l, conversations: [...l.conversations, HIDDEN] } : l));
        const fresh = [...LABELS, { text: "New", color: "#4BC377", conversations: [`g${HIDDEN_GROUP}`] }];
        for (const labelData of [moved, fresh]) {
            const r = await s.call("zalo_label", { action: "update", labelData, version: 5, confirm: true });
            assert.match(r.text, /^Error: That conversation is one of the account's hidden chats/);
        }
        assert.deepEqual(s.asked, []);
        // One already there, in a list read before the chat was hidden, is no news.
        const same = { action: "update", labelData: recolored(LABELS), version: 5 };
        assert.equal((await s.call("zalo_label", same)).isError, false);
    });

    it("where the server shows hidden chats, the list is written as given", async () => {
        const none = (labels) => labels.map((l) => (l.id === 2 ? { ...l, conversations: [] } : l));
        const { asked, listed } = await saved(2, none, { hiddenChats: "include" });
        assert.deepEqual(listed[1].conversations, [HIDDEN]);
        assert.deepEqual(
            asked.map(([, a]) => [a.labelInfo.id, a.remove]),
            [[2, [HIDDEN]]],
        );
    });

    it("assigning a label writes its hidden chats too and shows none; deleting one does not count them", async () => {
        const s = server();
        const r = await s.call("zalo_label", { action: "assign", labelId: 2, threadId: VISIBLE });
        assert.equal(r.isError, false, r.text);
        assert.deepEqual(s.asked[0][1].labelData[1].conversations, [HIDDEN, VISIBLE]);
        assert.deepEqual(r.body.conversations, [VISIBLE]);
        assert.equal(showsHidden(r.text), false);
        const held = await s.call("zalo_label", { action: "delete", labelId: 1, dryRun: true });
        assert.match(held.text, /its 2 conversations/);
    });

    it("a label without conversations given, one given as something else, one Zalo does not have", () => {
        const now = [{ id: 1, conversations: ["a", "h"] }];
        const isUnseen = (c) => c === "h";
        const kept = (label) => keepUnseen(now, [label], isUnseen)[0].conversations;
        assert.deepEqual(kept({ id: "1" }), ["a", "h"]);
        assert.deepEqual(kept({ id: 1, conversations: "a" }), ["h"]);
        assert.deepEqual(kept({ id: 1, conversations: ["h"] }), ["h"]);
        assert.deepEqual(kept({ id: 2, conversations: ["a"] }), ["a"]);
        assert.deepEqual(keepUnseen(null, now, isUnseen), now);
    });
});

describe("the search history written back", () => {
    const recent = {
        version: 3,
        listRecent: [
            { id: HIDDEN, type: 0, last_update_time: 5 },
            { id: VISIBLE, type: 0, last_update_time: 4 },
            { id: HIDDEN_GROUP, type: 1 },
        ],
    };
    const reply = () => sessionOk(recent);

    it("keeps the hidden chats the list left out, and says nothing of them", async () => {
        const s = server({ reply });
        const read = await s.call("zalo_read", { name: "recent-searches" });
        assert.equal(showsHidden(read.text), false);
        assert.deepEqual(read.body.data.listRecent, [recent.listRecent[1]]);
        const args = { listRecent: read.body.data.listRecent, version: 3 };
        s.web.length = 0;
        const dry = await s.call("zalo_write", { name: "recent-search-update", args, dryRun: true });
        assert.deepEqual([s.web.length, showsHidden(dry.text)], [0, false]);
        const done = await s.call("zalo_write", { name: "recent-search-update", args, confirm: true });
        assert.equal(done.isError, false, done.text);
        assert.equal(showsHidden(done.text), false);
        const write = s.web.find((c) => c.path === "/api/recentsearch/update");
        assert.deepEqual(sent(write).list_recent, [
            recent.listRecent[1],
            recent.listRecent[0],
            { id: HIDDEN_GROUP, type: 1 },
        ]);
    });

    it("in whatever way the list names them, each once", () => {
        const kept = (current, wanted = []) =>
            keepHiddenSearches(
                current,
                wanted,
                (id) => String(id).endsWith("9"),
                () => 1,
            );
        assert.deepEqual(kept({ a: { b: [{ userId: "19", isGroup: 0 }, { id: "18" }] } }), [
            { userId: "19", isGroup: 0, id: "19" },
        ]);
        assert.deepEqual(kept(["g19", "18"]), [{ id: "19", type: 1 }]);
        assert.deepEqual(kept({ 19: { type: 0 } }), [{ type: 0, id: "19" }]);
        assert.deepEqual(kept([{ id: "19" }], [{ id: "g19" }]), [{ id: "g19" }]);
        assert.deepEqual(kept([{ id: "19", type: 0 }], '[{"id":"18"}]'), [{ id: "18" }, { id: "19", type: 0 }]);
        assert.deepEqual(kept(null), []);
        const asText = { version: 3, listRecent: '[{"id":"19","type":0},{"id":"18"}]' };
        assert.deepEqual(kept(asText, [{ id: "18" }]), [{ id: "18" }, { id: "19", type: 0 }]);
        assert.deepEqual(kept(JSON.stringify(asText)), [{ id: "19", type: 0 }]);
        assert.deepEqual(kept({ listRecent: [], version: 3 }), []);
        assert.deepEqual(kept({ version: 3 }), []);
        assert.deepEqual(kept({ listRecent: "", version: "3" }), []);
        assert.deepEqual(kept('[{"id":2000000000000000009,"type":1}]'), [{ id: "2000000000000000009", type: 1 }]);
    });

    it("words that look like a list, or name a chat, neither stop the update nor get lost on reading", async () => {
        const words = ["[2026] report", "{1", "[draft"];
        for (const listKeyword of [words, JSON.stringify(words), words.map((text) => ({ text }))]) {
            const s = server({ reply: () => sessionOk({ ...recent, listKeyword }) });
            const read = await s.call("zalo_read", { name: "recent-searches" });
            assert.deepEqual(read.body.data.listKeyword, listKeyword);
            const args = { ...read.body.data, version: 3 };
            const done = await s.call("zalo_write", { name: "recent-search-update", args, confirm: true });
            assert.equal(done.isError, false, done.text);
            assert.equal(sent(s.web.find((c) => c.path === "/api/recentsearch/update")).list_recent.length, 3);
        }
        const named = server({ reply: () => sessionOk({ ...recent, list_keyword: [`to ${HIDDEN}`, "lunch"] }) });
        const read = await named.call("zalo_read", { name: "recent-searches" });
        assert.deepEqual(read.body.data.list_keyword, ["lunch"]);
        const args = { listRecent: read.body.data.listRecent, version: 3 };
        const done = await named.call("zalo_write", { name: "recent-search-update", args, confirm: true });
        assert.equal(done.isError, false, done.text);
    });

    it("a long damaged list is given up at once, not looked through string by string", (t) => {
        const long = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ id: `${i}8`, name: "a name" })));
        const { replace } = String.prototype;
        let searched = 0;
        t.mock.method(String.prototype, "replace", function (...args) {
            if (this.length > 1000) searched++;
            return replace.apply(this, args);
        });
        const read = (text) =>
            keepHiddenSearches(
                { listRecent: text },
                [],
                () => false,
                () => 1,
            );
        assert.throws(() => read(long.slice(0, -8)), /a form this server does not know/);
        assert.equal(searched, 0);
        assert.deepEqual(read(long), []);
        assert.equal(searched, 1);
    });

    it("a list given as text: read without the hidden chats, written back with them", async () => {
        const s = server({ reply: () => sessionOk({ ...recent, listRecent: JSON.stringify(recent.listRecent) }) });
        const read = await s.call("zalo_read", { name: "recent-searches" });
        assert.equal(showsHidden(read.text), false);
        assert.deepEqual(JSON.parse(read.body.data.listRecent), [recent.listRecent[1]]);
        const args = { listRecent: read.body.data.listRecent, version: 3 };
        const done = await s.call("zalo_write", { name: "recent-search-update", args, confirm: true });
        assert.equal(done.isError, false, done.text);
        assert.deepEqual(
            sent(s.web.find((c) => c.path === "/api/recentsearch/update")).list_recent.map((x) => x.id),
            [VISIBLE, HIDDEN, HIDDEN_GROUP],
        );
    });

    it("in a form nobody knows, nothing is written", async () => {
        const forms = [
            "something else",
            { listRecent: "eJyLjgUAARUAuQ==", version: 3 },
            { listRecent: JSON.stringify(recent.listRecent).slice(0, -1), version: 3 },
            { version: 3, entries: "eJyLjgUAARUAuQ==" },
            { listRecent: [{ who: { person: HIDDEN } }], version: 3 },
        ];
        for (const form of forms) {
            const s = server({ reply: () => sessionOk(form) });
            const args = { listRecent: [{ id: VISIBLE, type: 0 }], version: 3 };
            const r = await s.call("zalo_write", { name: "recent-search-update", args, confirm: true });
            assert.equal(r.isError, true, JSON.stringify(form));
            assert.match(r.text, /a form this server does not know, so it was not changed/);
            assert.equal(showsHidden(r.text), false);
            assert.equal(
                s.web.some((c) => c.path === "/api/recentsearch/update"),
                false,
            );
        }
    });
});

describe("the other lists", () => {
    it("mini-profiles: a person of a hidden chat is not found, the others are", async () => {
        const s = server();
        const some = await s.call("zalo_read", { name: "mini-profiles", args: { ids: [HIDDEN, VISIBLE] } });
        assert.equal(some.isError, false, some.text);
        assert.deepEqual(sent(s.web[0]).friend_ids, [VISIBLE]);
        s.web.length = 0;
        const none = await s.call("zalo_read", { name: "mini-profiles", args: { ids: HIDDEN } });
        assert.deepEqual([none.body, s.web.length], [{ name: "mini-profiles", data: {} }, 0]);
        const shown = server({ hiddenChats: "include" });
        await shown.call("zalo_read", { name: "mini-profiles", args: { ids: [HIDDEN] } });
        assert.deepEqual(sent(shown.web[0]).friend_ids, [HIDDEN]);
    });

    it("the raw reads that list conversations, and the uploads", async () => {
        const isHidden = (id) => String(id).replace(/^g/, "") === HIDDEN;
        let settingRead = 0;
        const through = async (name, args, body, anyHidden = true) => {
            const layer = hiddenChatsMiddleware({
                look: { messageThread: () => null, pollThreads: () => [], reminderThreads: () => [] },
                err: (text) => ({ isError: true, content: [{ type: "text", text }] }),
                hiddenNow: () => (settingRead++, isHidden),
                isHiddenTarget: isHidden,
                anyHidden: () => anyHidden,
                hiddenText: "hidden",
            });
            const handler = async () => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
            return JSON.parse((await layer.wrap(name, handler)(args)).content[0].text);
        };
        const entry = (id) => ({ destId: id, isGroup: 0 });
        const data = { convers: [entry(HIDDEN), entry(VISIBLE)] };
        for (const name of ["blocksharing-list", "offline-check", "recent-searches", "group-quota-community"]) {
            assert.deepEqual((await through("zalo_read", { name }, { name, data })).data.convers, [entry(VISIBLE)]);
            assert.deepEqual((await through("zalo_read", { name }, { name, data }, false)).data, data);
        }
        settingRead = 0;
        const many = Array.from({ length: 200 }, () => entry(VISIBLE));
        await through("zalo_read", { name: "blocksharing-list" }, { data: many });
        assert.equal(settingRead, 1, "the setting is read once for a reply, not once per id");
        const byId = { data: { [HIDDEN]: 5, [VISIBLE]: 6 } };
        assert.deepEqual((await through("zalo_read", { name: "offline-check" }, byId)).data, { [VISIBLE]: 6 });
        const files = [HIDDEN, VISIBLE].map((threadId, i) => ({ fileId: `f${i}`, sent: { at: 1, threadId } }));
        assert.deepEqual((await through("zalo_file", { action: "list" }, { count: 2, files })).files, [
            { fileId: "f0", sent: { at: 1 } },
            files[1],
        ]);
        const answer = { name: "label-update", data: { labelData: LABELS, version: 6 } };
        const written = await through("zalo_write", { name: "label-update", args: { id: 2 } }, answer);
        assert.deepEqual(written.data.labelData[1].conversations, []);
        const bare = { data: `{"convers":[{"destId":${HIDDEN}},{"destId":${VISIBLE}}]}` };
        assert.equal(
            (await through("zalo_conversation", { action: "auto_delete_status" }, bare)).data,
            JSON.stringify({ convers: [{ destId: VISIBLE }] }),
            "a list given as text, its ids as numbers",
        );
        const unread = { data: { convers: `[{"destId":"${VISIBLE}"`, note: "as it is" } };
        assert.deepEqual((await through("zalo_read", { name: "blocksharing-list" }, unread)).data, {
            note: "as it is",
        });
    });

    it("the raw label writes: Zalo's list as text shows no hidden chat, and one that cannot be read is left out", async () => {
        const writes = {
            "label-add": { text: "New", color: "#0068FF" },
            "label-update": { id: 1, text: "Work", color: "#0068FF", offset: 0 },
            "label-delete": { ids: [3] },
            "label-reorder": {
                order: [
                    { id: 1, offset: 1 },
                    { id: 2, offset: 0 },
                ],
            },
        };
        for (const [name, args] of Object.entries(writes)) {
            const answered = async (labelData, o = {}) => {
                const s = server({ reply: () => sessionOk({ labelData, version: 6 }), ...o });
                const r = await s.call("zalo_write", { name, args, confirm: true });
                assert.equal(r.isError, false, r.text);
                assert.equal(s.web.length, 1, name);
                return r;
            };
            const r = await answered(JSON.stringify(LABELS));
            assert.equal(showsHidden(r.text), false, name);
            assert.equal(r.body.data.version, 6);
            assert.deepEqual(
                JSON.parse(r.body.data.labelData).map((l) => [l.id, l.conversations]),
                [
                    [1, [VISIBLE, `g${GROUP}`]],
                    [2, []],
                ],
                name,
            );
            const broken = await answered(JSON.stringify(LABELS).slice(0, -1));
            assert.deepEqual(broken.body.data, { version: 6 }, name);
            assert.deepEqual((await answered("")).body.data, { labelData: "", version: 6 }, name);
            const all = await answered(JSON.stringify(LABELS), { hiddenChats: "include" });
            assert.equal(all.body.data.labelData, JSON.stringify(LABELS), name);
        }
    });

    it("what may name a hidden chat: hiding and showing it, syncing this machine's copy; nothing else", async () => {
        const layer = hiddenChatsMiddleware({
            look: { messageThread: () => HIDDEN, pollThreads: () => [], reminderThreads: () => [] },
            err: () => "refused",
            hiddenNow: () => (id) => id === HIDDEN,
            isHiddenTarget: (id) => id === HIDDEN,
            anyHidden: () => true,
            hiddenText: "hidden",
        });
        const through = (name, args) => layer.wrap(name, async () => "done")(args);
        for (const [name, args] of [
            ["zalo_conversation", { action: "hide", threadIds: [HIDDEN] }],
            ["zalo_conversation", { action: "unhide", threadIds: [HIDDEN] }],
            ["zalo_sync", { threadId: HIDDEN }],
            ["zalo_mark_read", { cursor: 1 }],
            ["zalo_label", { action: "delete", labelId: 1 }],
            ["zalo_react", { threadId: VISIBLE }],
        ])
            assert.equal(await through(name, args), "done", `${name} ${args.action ?? ""}`);
        for (const [name, args] of [
            ["zalo_conversation", { action: "auto_delete", threadId: HIDDEN }],
            ["zalo_cloud", { action: "apply", threadIds: [HIDDEN] }],
            ["zalo_group", { action: "invite_to", userId: VISIBLE, groupIds: [HIDDEN] }],
            // By a message in it, another conversation named beside it.
            ["zalo_note", { action: "star", msgIds: ["1"], threadId: VISIBLE }],
        ])
            assert.equal(await through(name, args), "refused", `${name} ${args.action}`);
    });

    it("a long text where the search history should be is refused at once", () => {
        const from = performance.now();
        const recent = `${" ".repeat(60_000)}x`;
        assert.throws(
            () =>
                keepHiddenSearches(
                    { recent },
                    [],
                    () => false,
                    () => 0,
                ),
            /was not changed/,
        );
        assert.ok(performance.now() - from < 1000);
    });

    it("the zCloud index: a summary, a plan and a cleanup have no item of a hidden chat", async () => {
        const add = (threadId, i) =>
            upsertCloudItem({
                noiseId: `NOISED${i}`,
                threadId,
                msgId: `710000000000${i}`,
                msgType: "2",
                mediaType: "photo",
                cloudUrl: `https://cloud.example/${i}`,
                mediaSize: 1000 + i,
                timestamp: 1_700_000_000_000,
                raw_data: "{}",
                zKey: `z${i}`,
            });
        const noteOf = async () => (await server().call("zalo_cloud", { action: "summary" })).body.note;
        assert.match(await noteOf(), /index is empty: zalo_sync/);
        add(HIDDEN, 0);
        assert.match(await noteOf(), /^Items of hidden chats are left out/, "a sync would not bring more");
        add(VISIBLE, 1);
        assert.equal(await noteOf(), undefined);
        for (const args of [{ action: "summary" }, { action: "plan" }, { action: "apply", dryRun: true }]) {
            const r = await server().call("zalo_cloud", args);
            assert.equal(r.isError, false, r.text);
            assert.equal(r.text.includes(HIDDEN), false, args.action);
            assert.equal(r.text.includes(VISIBLE), true, args.action);
            const all = await server({ hiddenChats: "include" }).call("zalo_cloud", args);
            assert.equal(all.text.includes(HIDDEN), true, args.action);
        }
    });
});
