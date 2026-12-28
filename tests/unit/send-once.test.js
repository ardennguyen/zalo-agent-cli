/**
 * A send with its caller's own id (src/core/send-once.js) goes out at most once, also after a restart; and a hold that
 * begins while a long text is going out stops the rest.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { closeDb, initDb, insertMessage } from "../../src/core/db.js";
import { SEND_ONCE_MS, sendOnce } from "../../src/core/send-once.js";
import { ZaloApiError } from "../../src/zalo/errors.js";
import { tookClientId } from "../../src/zalo/send-watch.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-once-"));
let n = 0;
let path;
beforeEach(() => {
    path = join(ROOT, `${n++}.db`);
    initDb(path);
});
after(() => {
    closeDb();
    rmSync(ROOT, { recursive: true, force: true });
});

const as = {
    read: (r) => ({ ok: !r.error, body: r, error: r.error ?? null }),
    repeat: (body) => body,
    refuse: (error) => ({ error }),
};
const id = { key: "page|a1", threadId: "7", text: "hello" };
/** A send that takes a client id and then does what it is told. */
const sender = (then) => {
    const calls = [];
    const send = async (attempt) => {
        const clientId = 1000 + calls.length;
        calls.push(clientId);
        attempt.expects(1);
        tookClientId(clientId);
        try {
            return await then(clientId);
        } catch (e) {
            attempt.failed(e);
            return { error: e.message };
        }
    };
    return { calls, send };
};

describe("a send with its caller's id", () => {
    it("the same id again gives the first answer and sends nothing, after a restart too", async () => {
        const s = sender(async () => ({ success: true, msgId: "9", text: "hello" }));
        assert.equal((await sendOnce(id, s.send, as)).msgId, "9");
        closeDb();
        initDb(path);
        assert.deepEqual(await sendOnce(id, s.send, as), { success: true, msgId: "9", repeated: true });
        assert.equal(s.calls.length, 1);
    });

    it("one that comes while the first still runs waits for it", async () => {
        let go;
        const s = sender(() => new Promise((r) => (go = () => r({ success: true, msgId: "9" }))));
        const all = [sendOnce(id, s.send, as), sendOnce(id, s.send, as), sendOnce(id, s.send, as)];
        await new Promise((r) => setTimeout(r, 5));
        go();
        assert.deepEqual(
            (await Promise.all(all)).map((r) => [r.msgId, r.repeated === true]),
            [
                ["9", false],
                ["9", true],
                ["9", true],
            ],
        );
        assert.equal(s.calls.length, 1);
    });

    it("what Zalo refused may be tried again", async () => {
        let ok = false;
        const s = sender(async () => {
            if (!ok) throw new ZaloApiError("no", 114);
            return { success: true, msgId: "9" };
        });
        assert.equal((await sendOnce(id, s.send, as)).error, "no");
        ok = true;
        assert.equal((await sendOnce(id, s.send, as)).msgId, "9");
        assert.equal(s.calls.length, 2);
    });

    it("no answer: never sent again; the message coming back from Zalo settles it", async () => {
        const s = sender(async () => {
            throw new Error("fetch failed");
        });
        await sendOnce(id, s.send, as);
        assert.match((await sendOnce(id, s.send, as)).error, /^SEND_UNSURE: /);
        insertMessage({
            msgId: "55",
            threadId: "7",
            senderId: "0",
            text: "hello",
            type: "text",
            timestamp: 5,
            raw_data: JSON.stringify({ cliMsgId: "1000" }),
        });
        const now = await sendOnce(id, s.send, as);
        assert.deepEqual([now.success, now.msgId, now.repeated], [true, "55", true]);
        assert.equal(s.calls.length, 1);
    });

    it("a repeat of one that broke half way says again what went out", async () => {
        const wentOut = { text: true, files: [{ index: 1, msgId: "10" }], unsure: false };
        const with3 = {
            ...as,
            read: (r) => ({ ok: !r.error, body: r, error: r.error ?? null, data: r.data }),
            refuse: (error, data) => ({ error, data }),
        };
        let calls = 0;
        const send = async (attempt) => {
            calls++;
            tookClientId(1);
            attempt.failed(new ZaloApiError("no", 114), 2);
            return { error: "no", data: { wentOut } };
        };
        const answers = [await sendOnce(id, send, with3), await sendOnce(id, send, with3)];
        assert.deepEqual(answers, [
            { error: "no", data: { wentOut } },
            { error: "no", data: { wentOut } },
        ]);
        assert.equal(calls, 1);
    });

    it("a server that stopped in the middle does not send it again", async () => {
        // Its own id: this process keeps waiting for a send that never ends.
        const stopped = { ...id, key: "page|stopped" };
        const s = sender(() => new Promise(() => {}));
        void sendOnce(stopped, s.send, as);
        await new Promise((r) => setTimeout(r, 5));
        // Another process with the same database: nothing runs there.
        const { sendOnce: later } = await import("../../src/core/send-once.js?restarted");
        assert.match((await later(stopped, s.send, as)).error, /^SEND_UNSURE: /);
        assert.equal(s.calls.length, 1);
    });

    it("an id of another message is refused, another caller's is his own, and an old one is forgotten", async () => {
        const s = sender(async () => ({ success: true, msgId: "9" }));
        await sendOnce(id, s.send, { ...as, now: () => 1000 });
        assert.match(
            (await sendOnce({ ...id, text: "other" }, s.send, { ...as, now: () => 1000 })).error,
            /^CLIENT_ID_USED/,
        );
        await sendOnce({ ...id, key: "agent|a1" }, s.send, { ...as, now: () => 1000 });
        assert.equal(s.calls.length, 2);
        await sendOnce(id, s.send, { ...as, now: () => 1001 + SEND_ONCE_MS });
        assert.equal(s.calls.length, 3);
    });
});

describe("zalo_send_message", () => {
    function tool({ heldAfter = Infinity, caller, fail } = {}) {
        const sent = [];
        const api = {
            getOwnId: () => "1",
            getContext: () => ({}),
            sendMessage: async (m) => {
                tookClientId(sent.length + 1);
                sent.push(m);
                if (fail) throw fail();
                return { message: { msgId: `m${sent.length}`, cliMsgId: `${sent.length}` } };
            },
        };
        const router = {
            access: () =>
                sent.length >= heldAfter ? { ok: false, code: "CONVERSATION_HELD", message: "held" } : { ok: true },
            noteRefused() {},
            markFor: () => "",
        };
        const map = new Map();
        registerTools(
            { registerTool: (name, _meta, h) => map.set(name, h), caller },
            api,
            {
                read: () => ({ messages: [], cursor: 0 }),
                getStats: () => [],
                getThreadType: () => "dm",
                markRead: () => 0,
                readCursor: () => 0,
                router,
            },
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [] },
            undefined,
        );
        return { sent, call: (args) => map.get("zalo_send_message")(args, {}) };
    }

    it("takes `clientId`", async () => {
        const t = tool();
        const args = { threadId: "7", threadType: "dm", text: "hi", clientId: "x-1" };
        const [a, b] = [await t.call(args), await t.call(args)];
        assert.equal(t.sent.length, 1);
        assert.equal(JSON.parse(b.content[0].text).msgId, JSON.parse(a.content[0].text).msgId);
        assert.equal(JSON.parse(b.content[0].text).repeated, true);
    });

    it("knows a caller whose API key was made again, and tells another caller nothing", async () => {
        const args = { threadId: "7", threadType: "dm", text: "hi", clientId: "x-1" };
        const as = async (credential, label = null) => {
            const t = tool({ caller: { credential, label } });
            const r = JSON.parse((await t.call(args)).content[0].text);
            return [t.sent.length, r.repeated === true];
        };
        assert.deepEqual(await as("apikey:aa", "Console"), [1, false]);
        assert.deepEqual(await as("apikey:bb", "Console"), [0, true], "the same key made again");
        assert.deepEqual(await as("apikey:cc", "Other"), [1, false]);
        assert.deepEqual(await as("oauth:Console", "Console"), [1, false], "an app's own name proves nothing");
        assert.deepEqual(await as("apikey:dd"), [1, false], "a key without a name is itself");
    });

    it("a text Zalo did not answer is unsure, the first time and again; one it refused is not", async () => {
        const args = { threadId: "7", threadType: "dm", text: "hi" };
        const unsure = { text: false, files: [], unsure: true };
        const broke = () => new Error("fetch failed");
        const plain = await tool({ fail: broke }).call(args);
        assert.equal(plain.isError, true);
        assert.deepEqual(plain.structuredContent.wentOut, unsure);
        const t = tool({ fail: broke });
        const own = { ...args, clientId: "x-2" };
        assert.deepEqual((await t.call(own)).structuredContent.wentOut, unsure);
        const again = await t.call(own);
        assert.match(again.content[0].text, /SEND_UNSURE/);
        assert.deepEqual(again.structuredContent.wentOut, unsure);
        assert.equal(t.sent.length, 1);
        const no = await tool({ fail: () => new ZaloApiError("no", 114) }).call(args);
        assert.equal(no.isError, true);
        assert.equal(no.structuredContent, undefined);
    });

    it("a hold that begins between two parts stops the rest, and the answer names what went", async () => {
        const t = tool({ heldAfter: 1 });
        const r = await t.call({ threadId: "7", threadType: "dm", format: "plain", text: "word ".repeat(1500) });
        assert.equal(t.sent.length, 1);
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /CONVERSATION_HELD/);
        assert.match(r.content[0].text, /m1/);
        const { text, files, unsure, parts } = r.structuredContent.wentOut;
        assert.deepEqual([text, files, unsure, parts.map((p) => p.msgId)], ["part", [], false, ["m1"]]);
    });
});
