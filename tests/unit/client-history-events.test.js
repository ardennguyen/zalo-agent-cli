/**
 * What a chat client reads from this server (#82 to #89): reaction counts, voice, file size, sticker and text styles in
 * the history rows; the `clientEvents` option and who gets its entries; the one write the owner can approve ahead of
 * time; one exact sticker; and the conversations whose videos and large files wait until opened.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    getReactionTotals,
    getReactions,
    initDb,
    insertMessage,
    upsertReaction,
    upsertThread,
} from "../../src/core/db.js";
import { storeLiveReaction } from "../../src/core/live-store.js";
import { callOf, messageExtras, stickerOfRow, withReactions } from "../../src/core/message-extras.js";
import { findSticker, fullSticker } from "../../src/core/stickers.js";
import {
    ON_OPEN_MAX_BYTES,
    mediaWaitsForOpen,
    resolveClientEvents,
    resolveMediaOnOpen,
    resolvePreapproveVoiceToText,
} from "../../src/core/deploy-policy.js";
import { parseCliValue, validatePolicy } from "../../src/core/policy-schema.js";
import { sentMessageRecorded } from "../../src/core/upload-consume.js";
import { createClientEvents } from "../../src/mcp/client-events.js";
import { MessageBuffer } from "../../src/mcp/message-buffer.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { normalizeMessage } from "../../src/commands/mcp.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const ROOT = mkdtempSync(join(tmpdir(), "zalo-client-history-"));
const opened = [];
let n = 0;
beforeEach(() => {
    opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
    upsertThread({ threadId: "t1", type: "group", name: "g", lastUpdate: 1 });
});
after(() => {
    for (const h of opened) h.close();
    rmSync(ROOT, { recursive: true, force: true });
});

const OWN = "100";

describe("reactions are counted as Zalo counts them (#82)", () => {
    const tap = (reactId, over = {}) =>
        upsertReaction({
            msgId: "m1",
            threadId: "t1",
            userId: "u1",
            icon: "/-heart",
            timestamp: Number(reactId),
            reactId: String(reactId),
            cliMsgId: `c${reactId}`,
            ...over,
        });
    const total = () => getReactionTotals(["m1"]).get("m1");

    it("every tap of one person counts, several icons stand side by side, and the icons come most first", () => {
        tap(10, { icon: "/-strong" });
        tap(11);
        tap(12);
        tap(13, { userId: "u2" });
        assert.deepEqual(total(), { num: 4, icons: { "/-heart": 3, "/-strong": 1 }, users: ["u1", "u2"] });
        assert.deepEqual(Object.keys(total().icons), ["/-heart", "/-strong"]);
    });

    it("a frame delivered twice counts once, also when only one of its ids is known", () => {
        assert.equal(tap(10).changes, 1);
        assert.equal(tap(10).changes, 0);
        assert.equal(tap(10, { cliMsgId: null }).changes, 0);
        assert.equal(tap(99, { cliMsgId: "c10" }).changes, 0);
        assert.equal(total().num, 1);
    });

    it("a removal clears that person's taps only, and one replayed later leaves the newer taps", () => {
        tap(10);
        tap(11, { icon: "/-strong" });
        tap(12, { userId: "u2" });
        tap(13, { icon: "" });
        assert.deepEqual(total(), { num: 1, icons: { "/-heart": 1 }, users: ["u2"] });
        tap(14);
        tap(15);
        // The backlog is an ordered log read from its start each time: the whole story again changes nothing.
        tap(10);
        tap(11, { icon: "/-strong" });
        tap(13, { icon: "" });
        tap(14);
        tap(15);
        assert.deepEqual(total(), { num: 3, icons: { "/-heart": 3 }, users: ["u2", "u1"] });
    });

    it("a row from before the count holds one tap, which its own frame in a replay does not add again", () => {
        opened
            .at(-1)
            .prepare(
                `INSERT INTO reactions (id, msgId, threadId, userId, icon, rType, source, timestamp)
                 VALUES ('m1:u1:/-heart', 'm1', 't1', 'u1', '/-heart', 5, 'listen', 50)`,
            )
            .run();
        assert.equal(total().num, 1);
        tap(50);
        assert.equal(total().num, 1, "the tap the row was made from");
        tap(51);
        assert.equal(total().num, 2);
    });

    it("the ids are asked for in chunks, and a removed message shows none", () => {
        const ids = Array.from({ length: 1201 }, (_, i) => `x${i}`);
        for (const id of ["x0", "x700", "x1200"]) tap(20, { msgId: id });
        assert.deepEqual([...getReactionTotals(ids).keys()].sort(), ["x0", "x1200", "x700"]);
        const list = withReactions([{ msgId: "x0" }, { msgId: "x1" }, { msgId: "x700", type: "deleted" }]);
        assert.equal(list[0].reactions.num, 1);
        assert.equal("reactions" in list[1], false);
        assert.equal("reactions" in list[2], false);
    });

    it("a live frame carries its ids to the count", () => {
        const frame = (msgId) => ({
            isGroup: true,
            threadId: "t1",
            data: {
                msgId,
                cliMsgId: `c${msgId}`,
                uidFrom: "u1",
                ts: "1000",
                content: { rIcon: "/-heart", rType: 5, rMsg: [{ gMsgID: "m1", cMsgID: "1" }] },
            },
        });
        assert.equal(storeLiveReaction(frame("70")).changed, 1);
        assert.equal(storeLiveReaction(frame("70")).changed, 0);
        assert.equal(storeLiveReaction(frame("71")).changed, 1);
        assert.equal(getReactions({ msgId: "m1" })[0].count, 2);
    });
});

describe("what a history row says besides its text (#83, #85, #88)", () => {
    const row = (type, attachments, over = {}) => ({
        msgId: "m1",
        type,
        text: "",
        raw_data: JSON.stringify({ attachments }),
        ...over,
    });

    it("voice: the address voice-to-text takes, the duration and the wave", () => {
        const params = JSON.stringify({ m4a: "https://cdn.example/a.m4a", duration: 4200, waveformSamples: [1, 9] });
        assert.deepEqual(messageExtras(row("voice", [{ kind: "voice", url: "https://cdn.example/a.aac", params }])), {
            voice: { url: "https://cdn.example/a.aac", duration: 4200, wave: [1, 9] },
        });
    });

    it("fileSize: Zalo's number, and none for a message without a file", () => {
        assert.equal(
            messageExtras(row("file", [{ kind: "file", url: "https://x.example/a", size: "2048" }])).fileSize,
            2048,
        );
        assert.deepEqual(messageExtras(row("text", [], { text: "hi" })), {});
        assert.deepEqual(messageExtras(row("deleted", [{ kind: "file", size: 5 }])), {});
    });

    it("sticker: from the attachment; from the text only when the row's type is sticker", () => {
        const att = { kind: "sticker", stickerId: 501, catId: 12, stickerType: 3 };
        const want = { stickerId: "501", catId: "12", type: 3 };
        assert.deepEqual(stickerOfRow(row("sticker", [att])), want);
        assert.deepEqual(
            stickerOfRow({ type: "sticker", raw_data: JSON.stringify({ content: { id: 501, catId: 12, type: 3 } }) }),
            want,
        );
        const text = "[sticker 12/501]";
        assert.deepEqual(stickerOfRow(row("sticker", [], { text })), { stickerId: "501", catId: "12", type: null });
        assert.equal(stickerOfRow(row("text", [], { text })), null, "somebody typed it");
    });

    it("styles: as stored, moved and cut to the text the reader gets", () => {
        const styles = [
            { start: 0, len: 5, st: "b" },
            { start: 6, len: 50, st: "i,c_db342e" },
            { start: 40, len: 3, st: "u" },
            { start: "x", len: 3, st: "u" },
        ];
        const att = { kind: "link", title: "Hello world", params: JSON.stringify({ styles, ver: 1 }) };
        assert.deepEqual(messageExtras(row("text", [att], { text: "Hello world" })).styles, [
            { start: 0, len: 5, st: "b" },
            { start: 6, len: 5, st: "i,c_db342e" },
        ]);
        assert.deepEqual(messageExtras(row("text", [att], { text: "world" })).styles, [
            { start: 0, len: 5, st: "i,c_db342e" },
        ]);
        assert.equal(messageExtras(row("text", [att], { text: "something else" })).styles, undefined);
    });

    it("mentions: as ranges on the text, @All as -1, moved with the text; live messages carry them too", () => {
        const mentions = [
            { uid: "77", pos: 3, len: 3, type: 0 },
            { uid: "-1", pos: 7, len: 4, type: 1 },
            { uid: "88", pos: 40, len: 3, type: 0 },
        ];
        const want = [
            { start: 3, len: 3, userId: "77" },
            { start: 7, len: 4, userId: "-1" },
        ];
        const text = "hi @An @All";
        const cached = (over) => messageExtras({ msgId: "m1", type: "text", text, ...over }).mentions;
        assert.deepEqual(cached({ raw_data: JSON.stringify({ content: text, mentions }) }), want);
        assert.deepEqual(cached({ raw_data: JSON.stringify({ content: `  ${text}`, mentions }) }), [
            { start: 1, len: 3, userId: "77" },
            { start: 5, len: 4, userId: "-1" },
        ]);
        assert.equal(cached({ raw_data: JSON.stringify({ content: text }) }), undefined);
        const live = (more) =>
            normalizeMessage({
                type: 1,
                threadId: "t1",
                data: {
                    msgId: "1",
                    uidFrom: "5",
                    dName: "A",
                    ts: "1790000000500",
                    msgType: "webchat",
                    content: text,
                    ...more,
                },
            });
        assert.deepEqual(live({ mentions }).mentions, want);
        assert.equal("mentions" in live({}), false);
    });

    it("album: the group, the place and the count of pictures sent together; none for one sent alone", () => {
        const photo = (params) =>
            messageExtras(row("photo", [{ kind: "photo", params: JSON.stringify(params) }])).album;
        const layout = { is_group_layout: 1, group_layout_id: 1790000000500, id_in_group: 0, total_item_in_group: 3 };
        assert.deepEqual(photo(layout), { id: "1790000000500", index: 0, count: 3 });
        assert.equal(photo({ ...layout, total_item_in_group: 1 }), undefined);
        assert.equal(photo({ ...layout, is_group_layout: 0 }), undefined);
        assert.equal(photo({}), undefined);
    });

    it("phoneCall: taken or not and why, the length and the kind, live and restored", () => {
        const call = (action, params) => messageExtras(row("link", [{ kind: "link", action, params }])).phoneCall;
        const missed = { duration: 0, reason: 2, isCaller: 0, calltype: 0 };
        const not = { missed: true, video: false, duration: null };
        assert.deepEqual(call("recommened.misscall", missed), { ...not, reason: "no_answer" });
        for (const [reason, word] of [
            [1, "busy"],
            [3, "rejected"],
            [4, "canceled"],
            [5, "canceled"],
            [undefined, null],
        ])
            assert.deepEqual(call("recommened.misscall", { ...missed, reason }), { ...not, reason: word });
        const taken = { missed: false, reason: null, video: true, duration: 217 };
        assert.deepEqual(call("recommened.calltime", JSON.stringify({ duration: 217, calltype: 1 })), taken);
        assert.deepEqual(call("recommened.receivecall", { duration: 217, calltype: 1, reason: 3 }), taken);
        assert.equal(call("recommened.link", {}), undefined);
        assert.equal(call("recommened.groupcall", { callId: 1 }), undefined);
        assert.equal(callOf(null), null);
    });

    it("phoneCall: on a live message too, and only on a call", () => {
        const live = (msgType, content) =>
            normalizeMessage({
                type: 0,
                threadId: "t2",
                data: { msgId: "1", uidFrom: "t2", dName: "A", ts: "1790000000500", msgType, content },
            });
        const bubble = {
            title: "sendBubbleMessage",
            description: "Cuộc gọi",
            href: "",
            thumb: "",
            childnumber: 0,
            action: "recommened.misscall",
            params: JSON.stringify({ duration: 0, reason: 2, isCaller: 0, calltype: 0 }),
        };
        const m = live("chat.recommended", bubble);
        assert.deepEqual(m.phoneCall, { missed: true, reason: "no_answer", video: false, duration: null });
        assert.equal("call" in m, false, "`call` is the sender's rule an agent reads: never a phone call");
        assert.equal("phoneCall" in live("webchat", "hi"), false);
    });
});

describe("one exact sticker (#89)", () => {
    const api = (detail) => {
        const asked = [];
        return { asked, getStickersDetail: async (ids) => (asked.push(ids), detail) };
    };

    it("a sticker known whole is sent as it is; what is missing comes from Zalo's record", async () => {
        const a = api([{ id: 501, cateId: 12, type: 3 }]);
        assert.deepEqual(await fullSticker(a, { id: "501", cateId: "12", type: 7 }), { id: 501, cateId: 12, type: 7 });
        assert.equal(a.asked.length, 0);
        assert.deepEqual(await fullSticker(a, { id: "501" }), { id: 501, cateId: 12, type: 3 });
        assert.deepEqual(a.asked, [[501]]);
    });

    it("nothing is guessed: no record, no id, no send", async () => {
        await assert.rejects(fullSticker(api([]), { id: 501 }), /nothing was sent/);
        await assert.rejects(fullSticker(api([{ id: 501, cateId: 12 }]), { id: 501 }), /nothing was sent/);
        await assert.rejects(fullSticker(api([]), {}), /which sticker/);
        const search = { ...api([{ cateId: 4, type: 8 }]), searchSticker: async () => [{ sticker_id: 9, cate_id: 4 }] };
        assert.deepEqual(await findSticker(search, "cat"), { id: 9, cateId: 4, type: 8 });
        assert.equal(await findSticker({ searchSticker: async () => [] }, "cat"), null);
    });
});

/** A buffer with the client events of one account on it. */
function clientEvents({ on = true, mode = "include", hidden = [], watched = () => true, size } = {}) {
    const buffer = new MessageBuffer(size);
    const events = createClientEvents({
        buffer,
        enabled: () => on,
        ownId: OWN,
        watches: watched,
        hiddenMode: () => mode,
        isHidden: (t) => hidden.includes(t),
    });
    const all = () => buffer.read(null, 0, null, { clientEvents: true }).messages;
    return { buffer, events, all };
}
const own = (over = {}) => ({
    msgId: "1",
    threadId: "t1",
    threadType: "dm",
    text: "hi",
    timestamp: Date.now(),
    ...over,
});
const reaction = (over = {}) => ({ isGroup: true, threadId: "t1", data: { uidFrom: "u1" }, ...over });
const stored = (over = {}) => ({ stored: 1, changed: 1, removing: false, msgIds: ["m1"], ...over });

describe("clientEvents: own messages, reactions and reads elsewhere (#83, #87)", () => {
    it("is off by default, and set by the policy, the environment or the config file, in that order", () => {
        for (const [resolve, env, key] of [
            [resolveClientEvents, "ZALO_MCP_CLIENT_EVENTS", "clientEvents"],
            [resolvePreapproveVoiceToText, "ZALO_MCP_PREAPPROVE_VOICE_TO_TEXT", "preapproveVoiceToText"],
        ]) {
            const at = (o) => resolve({ env: {}, policy: null, accountId: OWN, ...o }).enabled;
            assert.equal(at({}), false);
            assert.equal(at({ config: { [key]: true } }), true);
            assert.equal(at({ config: { [key]: true }, env: { [env]: "0" } }), false);
            assert.equal(at({ env: { [env]: "0", [`${env}_${OWN}`]: "1" } }), true);
            assert.equal(at({ env: { [env]: "1" }, policy: { [key]: false } }), false);
            assert.equal(at({ env: { [env]: "maybe" } }), false);
        }
    });

    it("off: nothing is added", () => {
        const { events, all } = clientEvents({ on: false });
        assert.equal(events.own(own()), false);
        assert.equal(events.reaction(reaction(), stored()), false);
        assert.equal(events.readState({ kind: "read", threadId: "t1", lastReadMsgId: "5" }), false);
        assert.deepEqual(all(), []);
    });

    it("on: an own message, a reaction and a read reach a chat client, ids only for the events", () => {
        const { events, all } = clientEvents();
        events.own(own(), { sentFrom: "engine" });
        events.reaction(reaction(), stored());
        events.reaction(reaction({ isSelf: true }), stored({ removing: true }));
        events.readState({ kind: "read", threadId: "t1", isGroup: false, lastReadMsgId: "5" });
        events.readState({ kind: "unread_mark", threadId: "t1", isGroup: true, marked: true });
        const [m, r, gone, read, mark] = all();
        assert.deepEqual([m.isSelf, m.senderId, m.sentFrom, m.text], [true, OWN, "engine", "hi"]);
        assert.deepEqual(
            [r.system, r.type, r.threadId, r.threadType, r.msgIds, r.userId, r.isSelf, r.removed],
            [true, "reaction", "t1", "group", ["m1"], "u1", false, false],
        );
        assert.deepEqual([gone.userId, gone.isSelf, gone.removed], [OWN, true, true]);
        assert.deepEqual(
            [read.type, read.lastReadMsgId, read.marked, read.threadType],
            ["read_state", "5", null, "dm"],
        );
        assert.deepEqual([mark.lastReadMsgId, mark.marked], [null, true]);
    });

    it("no event for a tap already counted, a pin, or a conversation not watched", () => {
        const { events, all } = clientEvents();
        assert.equal(events.reaction(reaction(), stored({ changed: 0 })), false);
        assert.equal(events.reaction(reaction(), { stored: false, reason: "x" }), false);
        assert.equal(events.readState({ kind: "pin", threadId: "t1" }), false);
        assert.equal(clientEvents({ watched: () => false }).events.own(own()), false);
        assert.deepEqual(all(), []);
    });

    it("typing: who, where and what, only the latest of each person, and gone after Zalo's own time", (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: 1_790_000_000_000 });
        const typing = (uid, over = {}) => ({ type: 1, threadId: "t1", data: { uid }, action: "typing", ...over });
        const { events, all, buffer } = clientEvents();
        assert.equal(clientEvents({ on: false }).events.typing(typing("u1")), false);
        assert.equal(clientEvents({ mode: "contentless", hidden: ["t1"] }).events.typing(typing("u1")), false);
        events.typing(typing("u1"));
        events.typing(typing("u1"));
        events.typing(typing("u2", { type: 0, threadId: "u2", action: "fsending" }));
        const [a, b, ...rest] = all();
        assert.deepEqual(rest, []);
        assert.deepEqual(
            [a.type, a.threadId, a.threadType, a.userId, a.action, a.forClient, a.system],
            ["typing", "t1", "group", "u1", "typing", true, true],
        );
        assert.deepEqual([b.threadType, b.userId, b.action], ["dm", "u2", "fsending"]);
        assert.deepEqual(buffer.read(null, 0).messages, [], "an agent never sees them");
        t.mock.timers.tick(10_000);
        assert.deepEqual(
            all().map((e) => e.userId),
            ["u2"],
        );
        t.mock.timers.tick(10_000);
        assert.deepEqual(all(), []);
    });

    it("a hidden chat: nothing under exclude, its message only under contentless, all under include", () => {
        const run = (mode) => {
            const { events } = clientEvents({ mode, hidden: ["t1"] });
            return [
                events.own(own()),
                events.reaction(reaction(), stored()),
                events.readState({ kind: "read", threadId: "t1", lastReadMsgId: "5" }),
            ];
        };
        assert.deepEqual(run("exclude"), [false, false, false]);
        assert.deepEqual(run("contentless"), [true, false, false]);
        assert.deepEqual(run("include"), [true, true, true]);
    });

    it("any other reader neither gets them, nor wakes for them, nor counts or loses a message to them", async () => {
        const { buffer, events } = clientEvents({ size: 3 });
        const waiting = buffer.waitForMessages({ timeoutMs: 2000 });
        const client = buffer.waitForMessages({ timeoutMs: 2000, clientEvents: true });
        events.own(own({ msgId: "o0" }));
        assert.equal((await client).messages[0].msgId, "o0");
        for (let i = 1; i < 10; i++) events.own(own({ msgId: `o${i}` }));
        buffer.push("t1", own({ msgId: "in1", senderId: "u1" }));
        assert.deepEqual(
            (await waiting).messages.map((m) => m.msgId),
            ["in1"],
        );
        for (let i = 0; i < 10; i++) events.own(own({ msgId: `p${i}` }));
        assert.deepEqual(
            buffer.read("t1").messages.map((m) => m.msgId),
            ["in1"],
        );
        assert.deepEqual(
            buffer.read("t1", 0, null, { clientEvents: true }).messages.map((m) => m.msgId),
            ["in1", "p7", "p8", "p9"],
        );
        const [s] = buffer.getStats(0);
        assert.deepEqual([s.unread, s.total], [1, 1]);
        assert.equal(buffer.markRead(buffer.read("t1", 0, null, { clientEvents: true }).cursor), 1);
    });

    it("zalo_get_messages gives them to the owner's connection, and not to one bound to an agent", async () => {
        const { buffer, events } = clientEvents();
        events.own(own());
        buffer.push("t1", own({ msgId: "in1", senderId: "u1" }));
        const routing = { agents: [{ slug: "helper", name: "Helper", credential: "apikey:0123456789ab" }] };
        const ids = async (caller) => {
            const map = new Map();
            registerTools(
                { caller, registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
                { getOwnId: () => OWN, getContext: () => ({}) },
                buffer,
                { isWatched: () => true },
                { routing },
                { ready: true, get: () => null, search: () => [] },
            );
            const { meta, handler } = map.get("zalo_get_messages");
            const res = await handler(meta.inputSchema.parse({}), {});
            assert.notEqual(res.isError, true, res.content[0].text);
            return JSON.parse(res.content[0].text).messages.map((m) => m.msgId);
        };
        assert.deepEqual(await ids(null), ["1", "in1"]);
        assert.deepEqual(await ids({ credential: "apikey:0123456789ab" }), ["in1"]);
    });
});

describe("clientEvents: what came back and what may be missing (#86)", () => {
    const at = Date.UTC(2026, 8, 1);
    const gap = (over = {}) => ({ fromTs: at, toTs: at + 5_000, reason: "reconnect-gap", ...over });
    const msg = (over = {}) => ({ threadId: "t1", isGroup: false, ts: at + 1_000, ...over });

    it("counts and times, only when something came back or the pending gaps changed", () => {
        const { events, all } = clientEvents();
        assert.equal(events.coverage({ messages: [], pending: [] }), false);
        assert.equal(events.coverage({ messages: [], pending: [gap({ reason: "idle" })] }), false, "a planned window");
        assert.equal(events.coverage({ messages: [], pending: [gap(), gap({ toTs: at + 9_000 })] }), true);
        assert.equal(events.coverage({ messages: [], pending: [gap(), gap({ toTs: at + 9_000 })] }), false, "told");
        assert.equal(events.coverage({ messages: [msg(), msg({ ts: at + 3_000 })], pending: [] }), true);
        const got = all().map(({ _cursor, timestamp: _at, text, ...e }) => {
            assert.ok(text);
            return e;
        });
        const common = { type: "coverage", threadId: null, msgId: null, system: true, forClient: true };
        assert.deepEqual(got, [
            {
                ...common,
                recovered: 0,
                recoveredFromTs: null,
                recoveredToTs: null,
                pending: 2,
                pendingFromTs: at,
                pendingToTs: at + 9_000,
            },
            {
                ...common,
                recovered: 2,
                recoveredFromTs: at + 1_000,
                recoveredToTs: at + 3_000,
                pending: 0,
                pendingFromTs: null,
                pendingToTs: null,
            },
        ]);
    });

    it("off, it says nothing; a hidden or unwatched chat's messages are not counted", () => {
        assert.equal(clientEvents({ on: false }).events.coverage({ messages: [msg()], pending: [gap()] }), false);
        for (const mode of ["exclude", "contentless"])
            assert.equal(clientEvents({ mode, hidden: ["t1"] }).events.coverage({ messages: [msg()] }), false);
        assert.equal(clientEvents({ watched: () => false }).events.coverage({ messages: [msg()] }), false);
    });

    it("wakes only a reader that asked for client events", async () => {
        const { buffer, events } = clientEvents();
        const agent = buffer.waitForMessages({ timeoutMs: 60 });
        const client = buffer.waitForMessages({ timeoutMs: 2000, clientEvents: true });
        events.coverage({ messages: [msg()] });
        assert.equal((await client).messages[0].type, "coverage");
        assert.deepEqual((await agent).messages, []);
        assert.deepEqual(buffer.read(null).messages, []);
    });
});

describe("the one write the owner can approve ahead of time (#83)", () => {
    const write = async (config, args) => {
        const sent = [];
        const map = new Map();
        const api = new Proxy(
            {
                getOwnId: () => OWN,
                getContext: () => ({ loginInfo: {}, secretKey: "MDEyMzQ1Njc4OWFiY2RlZg==", language: "vi" }),
                zpwServiceMap: new Proxy({}, { get: () => ["https://x.test.invalid"] }),
            },
            {
                get: (t, p) =>
                    p in t
                        ? t[p]
                        : typeof p !== "string" || p === "then"
                          ? undefined
                          : async (...a) => sent.push([p, a]),
            },
        );
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            api,
            new MessageBuffer(),
            { isWatched: () => true },
            config,
            { ready: true, get: () => null, search: () => [] },
        );
        const { meta, handler } = map.get("zalo_write");
        const res = await handler(meta.inputSchema.parse(args), {});
        return String(res.content[0].text);
    };
    // The person is asked (confirmMode human) and cannot be: whatever is gated answers confirmationRequired.
    const human = { confirmMode: "human" };
    const VOICE = { name: "voice-to-text", args: { url: "https://cdn.example/a.m4a" } };

    it("voice-to-text passes only with the setting and the call's own confirm", async () => {
        assert.match(await write(human, { ...VOICE, confirm: true }), /confirmationRequired/);
        const on = { ...human, preapproveVoiceToText: true };
        assert.match(await write(on, VOICE), /confirmationRequired/);
        assert.doesNotMatch(await write(on, { ...VOICE, confirm: true }), /confirmationRequired/);
    });

    it("every other write stays gated, the other private ones included", async () => {
        const on = { ...human, preapproveVoiceToText: true };
        const args = {
            "oa-block": { oaId: "5" },
            "oa-unblock": { oaId: "5" },
            "contact-tab-read": { ts: 5 },
            "recommend-remove": { userId: "5", src: 1, type: 1 },
            "label-add": { text: "Work", color: "#0068FF" },
            "label-reorder": { order: [{ id: 1, offset: 0 }] },
        };
        for (const [name, given] of Object.entries(args))
            assert.match(await write(on, { name, args: given, confirm: true }), /confirmationRequired/, name);
    });
});

describe("media.onOpen: videos and large files that wait until opened (#84)", () => {
    const rule = { threads: new Set(["t1"]), maxBytes: 1000 };

    it("is off by default; the limit is Zalo's own unless one is set", () => {
        assert.equal(resolveMediaOnOpen(OWN, { policy: null }), null);
        assert.equal(resolveMediaOnOpen(OWN, { policy: { media: { onOpen: { maxBytes: "5MB" } } } }), null);
        const r = resolveMediaOnOpen(OWN, { policy: { media: { onOpen: { threads: ["7"] } } } });
        assert.deepEqual([[...r.threads], r.maxBytes], [["7"], ON_OPEN_MAX_BYTES]);
    });

    it("a video, a large file and one of unknown size wait; a photo, a small file and another conversation do not", () => {
        const waits = (kind, size, thread = "t1") => mediaWaitsForOpen(rule, thread, { kind, size });
        assert.deepEqual(
            [waits("video", 5), waits("file", 1001), waits("file"), waits("photo", 5000)],
            [true, true, true, true],
        );
        assert.deepEqual(
            [waits("photo"), waits("voice"), waits("file", 1000), waits("video", 5, "t2")],
            [false, false, false, false],
        );
    });

    it("the policy takes ids as text, and refuses one already rounded", () => {
        const check = (threads) => validatePolicy({ media: { onOpen: { threads } } });
        assert.deepEqual(check(["1000000000000000001"]).policy.media.onOpen.threads, ["1000000000000000001"]);
        assert.deepEqual(check("7, 8,7").policy.media.onOpen.threads, ["7", "8"]);
        assert.equal(check([1000000000000000001]).errors.length, 1);
        assert.equal(check(["abc"]).errors.length, 1);
        assert.equal(parseCliValue("1000000000000000001"), "1000000000000000001");
        assert.equal(parseCliValue("30"), 30);
    });

    it("a sent file that waits does not keep its upload forever", () => {
        const file = {
            msgId: "m1",
            threadId: "t1",
            type: "video",
            has_attachment: 1,
            raw_data: JSON.stringify({ attachments: [{ kind: "video", size: 5 }] }),
        };
        assert.equal(sentMessageRecorded(OWN, { getRow: () => file })("m1"), false);
    });
});

describe("zalo_get_history from the cache", () => {
    it("carries the fields a client shows, and one call sends the same sticker back", async () => {
        insertMessage({
            msgId: "m1",
            threadId: "t1",
            senderId: "u1",
            senderName: "",
            text: "[sticker 12/501]",
            timestamp: Date.now(),
            type: "sticker",
            raw_data: { attachments: [{ kind: "sticker", stickerId: 501, catId: 12, stickerType: 3 }] },
        });
        upsertReaction({ msgId: "m1", threadId: "t1", userId: "u2", icon: "/-heart", reactId: "9", timestamp: 9 });
        const sent = [];
        const api = new Proxy(
            {
                getOwnId: () => OWN,
                getContext: () => ({ loginInfo: {} }),
                getStickersDetail: async () => [{ id: 501, cateId: 12, type: 3 }],
                sendSticker: async (...a) => (sent.push(a), { msgId: "2", cliMsgId: "3" }),
            },
            { get: (t, p) => (p in t ? t[p] : typeof p !== "string" || p === "then" ? undefined : async () => null) },
        );
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            api,
            new MessageBuffer(),
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [] },
        );
        const call = async (name, args) => {
            const { meta, handler } = map.get(name);
            const res = await handler(meta.inputSchema.parse(args), {});
            assert.notEqual(res.isError, true, res.content[0].text);
            return JSON.parse(res.content[0].text);
        };
        const { messages } = await call("zalo_get_history", { threadId: "t1", threadType: "group" });
        const m = messages.find((x) => x.msgId === "m1");
        assert.deepEqual(m.sticker, { stickerId: "501", catId: "12", type: 3 });
        assert.deepEqual(m.reactions, { num: 1, icons: { "/-heart": 1 }, users: ["u2"] });
        const r = await call("zalo_send_message", {
            threadId: "t1",
            threadType: "group",
            stickerId: m.sticker.stickerId,
        });
        assert.equal(r.stickerId, "501");
        assert.deepEqual(sent[0][0], { id: 501, cateId: 12, type: 3 });
    });
});
