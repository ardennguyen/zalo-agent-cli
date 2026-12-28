/**
 * zalo_send_message's further kinds of content, as `msg sticker`, `send-voice`, `send-video`, `send-bank` and
 * `send-qr-transfer` send them; zalo_sync's stages beyond `messages` and `reactions`; and the HTTP transport telling
 * the guard it is stateless.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { createSyncJobs } from "../../src/mcp/sync-jobs.js";
import { createStageLock } from "../../src/core/daemon-channel.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

/** A session whose every method call is recorded and answered from `answers`. */
function fakeApi(answers = {}) {
    const calls = [];
    const api = new Proxy(
        { getOwnId: () => "100", getContext: () => ({ loginInfo: {} }) },
        {
            get(target, prop) {
                if (prop in target) return target[prop];
                if (typeof prop !== "string" || prop === "then") return undefined;
                return async (...args) => {
                    calls.push({ method: prop, args });
                    const a = answers[prop];
                    return typeof a === "function" ? a(...args) : (a ?? { msgId: "m1", cliMsgId: "c1" });
                };
            },
        },
    );
    return { api, calls };
}

/** The real tools; `call` parses the input with the tool's schema first, as the MCP SDK does. */
function tools(api, syncJobs) {
    const map = new Map();
    registerTools(
        { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
        api,
        { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], readCursor: () => 0, markRead: () => 0 },
        { isWatched: () => true },
        {},
        { ready: true, get: () => null, search: () => [] },
        undefined,
        undefined,
        syncJobs,
    );
    const schema = (name) => map.get(name).meta.inputSchema;
    const call = async (name, args) => {
        const res = await map.get(name).handler(schema(name).parse(args), {});
        return {
            raw: res,
            isError: res.isError === true,
            text: res.content[0].text,
            body: res.isError ? null : JSON.parse(res.content[0].text),
        };
    };
    return { call, schema };
}

const send = (fa, args) => tools(fa.api).call("zalo_send_message", { threadId: "777", threadType: "dm", ...args });

describe("zalo_send_message: the other kinds of content", () => {
    it("sticker: sends the first sticker Zalo finds for the keyword", async () => {
        const fa = fakeApi({ searchSticker: [{ sticker_id: 5, cate_id: 2, type: 7 }] });
        const r = await send(fa, { sticker: "mèo" });
        assert.equal(r.body.kind, "sticker");
        assert.equal(r.body.stickerId, "5");
        assert.deepEqual(fa.calls.at(-1), { method: "sendSticker", args: [{ id: 5, cateId: 2, type: 7 }, "777", 0] });
        assert.equal(r.body.msgId, "m1");
    });

    it("sticker: none found is an error, and nothing is sent", async () => {
        const fa = fakeApi({ searchSticker: [] });
        const r = await send(fa, { sticker: "zzz" });
        assert.equal(r.isError, true);
        assert.equal(
            fa.calls.some((c) => c.method === "sendSticker"),
            false,
        );
    });

    it("gif: an entry of zalo_sticker `gifs` goes out as it is, and takes no text", async () => {
        const gif = {
            url: "https://g.test/o.gif",
            thumb: "https://g.test/n.gif",
            width: 480,
            height: 270,
            gifId: "c9",
        };
        const fa = fakeApi();
        const r = await send(fa, { gif: { ...gif, preview: "https://g.test/p.gif" } });
        assert.equal(r.isError, false, r.text);
        assert.equal(r.body.kind, "gif");
        assert.deepEqual(fa.calls, [{ method: "sendGif", args: [gif, "777", 0] }]);
        const s = tools(fa.api).schema("zalo_send_message");
        assert.equal(s.safeParse({ threadId: "777", gif, text: "hi" }).success, false, "no text with a GIF");
        assert.equal(s.safeParse({ threadId: "777", gif, sticker: "a" }).success, false, "one kind per call");
        const local = { ...gif, url: "file:///etc/passwd" };
        assert.equal(s.safeParse({ threadId: "777", gif: local }).success, false, "a web address only");
    });

    it("voiceUrl and video go out through sendVoice and sendVideo, the video with its caption", async () => {
        const fa = fakeApi();
        await send(fa, { voiceUrl: "https://cdn.test.invalid/a.m4a" });
        await send(fa, {
            video: { source: "https://cdn.test.invalid/v.mp4", thumbnail: "https://cdn.test.invalid/t.jpg" },
            text: "xem nè",
        });
        assert.deepEqual(fa.calls[0], {
            method: "sendVoice",
            args: [{ voiceUrl: "https://cdn.test.invalid/a.m4a" }, "777", 0],
        });
        assert.equal(fa.calls[1].method, "sendVideo");
        assert.equal(fa.calls[1].args[0].msg, "xem nè");
        assert.equal(fa.calls[1].args[0].width, 1280);
    });

    it("video: a local file is uploaded and sent with sendVideoFile, as `msg send-video <file>` does", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-send-video-"));
        const file = join(dir, "clip.mp4");
        const thumb = join(dir, "thumb.jpg");
        writeFileSync(file, "v");
        writeFileSync(thumb, "t");
        try {
            const fa = fakeApi();
            const r = await send(fa, { video: { source: file, thumbnail: thumb }, text: "clip" });
            assert.equal(r.isError, false, r.text);
            assert.equal(fa.calls[0].method, "sendVideoFile");
            assert.equal(fa.calls[0].args[0].file, file);
            assert.equal(fa.calls[0].args[0].thumbnailFile, thumb);
            assert.equal(fa.calls[0].args[0].msg, "clip");
            const missing = await send(fakeApi(), { video: { source: join(dir, "nope.mp4"), thumbnail: thumb } });
            assert.match(missing.text, /File not found/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("voice: a local .aac file is uploaded, then sent as a voice message from the address Zalo gave", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-send-voice-"));
        const file = join(dir, "reply.aac");
        writeFileSync(file, "a");
        try {
            const fa = fakeApi({
                uploadAttachment: [{ fileType: "others", fileUrl: "https://cdn.test.invalid/up.aac" }],
            });
            const r = await send(fa, { voice: file });
            assert.equal(r.isError, false, r.text);
            assert.equal(r.body.kind, "voice");
            assert.deepEqual(fa.calls[0], { method: "uploadAttachment", args: [[file], "777", 0] });
            assert.deepEqual(fa.calls[1], {
                method: "sendVoice",
                args: [{ voiceUrl: "https://cdn.test.invalid/up.aac" }, "777", 0],
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("voice: not an .aac or .m4a file, or no address from Zalo, sends nothing", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-send-voice-"));
        const mp3 = join(dir, "reply.mp3");
        const m4a = join(dir, "reply.m4a");
        writeFileSync(mp3, "a");
        writeFileSync(m4a, "a");
        try {
            const fa = fakeApi();
            const r = await send(fa, { voice: mp3 });
            assert.equal(r.isError, true);
            assert.match(r.text, /\.aac or \.m4a/);
            assert.deepEqual(fa.calls, []);
            const none = fakeApi({ uploadAttachment: [{ fileType: "others" }] });
            const r2 = await send(none, { voice: m4a });
            assert.equal(r2.isError, true);
            assert.equal(
                none.calls.some((c) => c.method === "sendVoice"),
                false,
            );
            // A voice message carries no text, and goes alone.
            const s = tools(fakeApi().api).schema("zalo_send_message");
            assert.equal(s.safeParse({ threadId: "777", voice: m4a, text: "hi" }).success, false);
            assert.equal(
                s.safeParse({ threadId: "777", voice: m4a, voiceUrl: "https://a.test.invalid/x" }).success,
                false,
            );
            assert.equal(s.safeParse({ threadId: "777", voice: { fileId: `f_${"a".repeat(24)}` } }).success, true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("bankCard: the bank's BIN, the number and the holder", async () => {
        const fa = fakeApi();
        const r = await send(fa, { bankCard: { bank: "vcb", accountNumber: "0123456789", holderName: "A" } });
        assert.equal(r.body.kind, "bank_card");
        assert.deepEqual(fa.calls[0], {
            method: "sendBankCard",
            args: [{ binBank: 970436, numAccBank: "0123456789", nameAccBank: "A" }, "777", 0],
        });
    });

    it("qrTransfer: generates the image, sends it with the CLI's caption, and removes the temp file", async () => {
        const fetched = [];
        globalThis.fetch = async (url) => {
            fetched.push(String(url));
            return {
                ok: true,
                headers: new Headers({ "content-type": "image/png" }),
                arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            };
        };
        const fa = fakeApi();
        const r = await send(fa, { qrTransfer: { bank: "vcb", accountNumber: "0123456789", amount: 50000 } });
        assert.equal(r.isError, false, r.text);
        assert.equal(r.body.kind, "qr_transfer");
        assert.match(fetched[0], /acc=0123456789/);
        const [content] = fa.calls[0].args;
        assert.match(content.msg, /^QR chuyển khoản Vietcombank - 0123456789 - /);
        assert.equal(existsSync(content.attachments[0]), false, "the temp image is gone");
    });

    it("an unknown bank is refused before anything is sent", async () => {
        const fa = fakeApi();
        const r = await send(fa, { bankCard: { bank: "nobank", accountNumber: "1" } });
        assert.equal(r.isError, true);
        assert.match(r.text, /Unknown bank/);
        assert.deepEqual(fa.calls, []);
    });

    it("refuses two kinds at once, text with a sticker, and an input it does not take", () => {
        const s = tools(fakeApi().api).schema("zalo_send_message");
        const base = { threadId: "777" };
        assert.equal(s.safeParse({ ...base, sticker: "a", voiceUrl: "https://a.test.invalid/x" }).success, false);
        assert.equal(s.safeParse({ ...base, sticker: "a", text: "hi" }).success, false);
        assert.equal(s.safeParse({ ...base, bankCard: { bank: "vcb", accountNumber: "1" }, text: "x" }).success, false);
        assert.equal(s.safeParse({ ...base, text: "hi", messageId: "1" }).success, false);
        assert.equal(s.safeParse({ ...base, video: { source: "https://a.test.invalid/v" } }).success, false);
        assert.equal(s.safeParse({ ...base, text: "hi" }).success, true);
    });
});

describe("zalo_sync: the stages beyond messages and reactions", () => {
    it("takes cloud, media and boards, each with only its own options", () => {
        const s = tools(fakeApi().api).schema("zalo_sync");
        const ok = (v) => s.safeParse({ requestId: "r1", ...v }).success;
        assert.equal(ok({ stage: "media", kinds: ["photo"], limit: 5, days: 3, threadId: "777" }), true);
        assert.equal(ok({ stage: "boards", threadId: "777", limit: 20 }), true);
        assert.equal(ok({ stage: "cloud", full: true }), true);
        assert.equal(ok({ stage: "boards", full: true }), false);
        assert.equal(ok({ stage: "cloud", days: 1 }), false);
        assert.equal(ok({ stage: "media", from: "2026-10-01" }), false);
        assert.equal(ok({ stage: "messages", kinds: ["photo"] }), false);
        assert.equal(ok({ stage: "media", kinds: ["hologram"] }), false);
    });

    it("starts a media job on the tracker, without a phone tap", async () => {
        const ran = [];
        const lock = createStageLock();
        const jobs = createSyncJobs({
            runners: {
                media: async (params) => {
                    ran.push(params);
                    return { downloaded: 0 };
                },
            },
            lock,
        });
        const r = await tools(fakeApi().api, jobs).call("zalo_sync", { requestId: "m-1", stage: "media", limit: 2 });
        assert.equal(r.isError, false, r.text);
        assert.equal(r.body.stage, "media");
        assert.equal(r.body.phoneConfirmationRequired, false);
        await new Promise((res) => setImmediate(res));
        assert.deepEqual(ran, [{ limit: 2 }]);
    });
});

describe("the HTTP transport", () => {
    it("marks each per-request server stateless, so confirmMode human refuses there instead of hanging", async () => {
        const seen = [];
        const http = createHTTPServer((server) => seen.push(server), {}, 0, null, "127.0.0.1");
        await new Promise((r) => http.once("listening", r));
        try {
            await fetch(`http://127.0.0.1:${http.address().port}/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                        protocolVersion: "2025-03-26",
                        capabilities: {},
                        clientInfo: { name: "t", version: "0" },
                    },
                }),
            }).then((res) => res.text());
        } finally {
            http.close();
        }
        assert.equal(seen.length, 1);
        assert.equal(seen[0].statelessHttp, true);
    });
});

describe("zalo_send_message: a caption's @[userId] tags go with the media message", () => {
    const group = (fa, args) =>
        tools(fa.api).call("zalo_send_message", { threadId: "888", threadType: "group", ...args });

    it("a photo: the caption's name goes in and its mention goes with the photo (sendMessage's mentions)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-caption-tag-"));
        const photo = join(dir, "p.png");
        writeFileSync(photo, "x");
        try {
            const fa = fakeApi({ sendMessage: { message: null, attachment: [{ msgId: "m9", cliMsgId: "c9" }] } });
            const r = await group(fa, { filePath: photo, text: "hi @[555] look", format: "plain" });
            assert.equal(r.isError, false, r.text);
            const sent = fa.calls.find((c) => c.method === "sendMessage");
            assert.deepEqual(sent.args[0].attachments, [photo]);
            assert.equal(sent.args[0].msg, "hi @555 look");
            assert.deepEqual(sent.args[0].mentions, [{ pos: 3, uid: "555", len: 4 }]);
            assert.deepEqual(sent.args.slice(1), ["888", 1]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("to a person: the name goes in, and no mention (Zalo has none in a 1-1 chat)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-caption-tag-"));
        const photo = join(dir, "p.png");
        writeFileSync(photo, "x");
        try {
            const fa = fakeApi({ sendMessage: { message: null, attachment: [{ msgId: "m9", cliMsgId: "c9" }] } });
            const r = await send(fa, { filePath: photo, text: "hi @[555]", format: "plain" });
            assert.equal(r.isError, false, r.text);
            const sent = fa.calls.find((c) => c.method === "sendMessage");
            assert.equal(sent.args[0].msg, "hi @555");
            assert.equal("mentions" in sent.args[0], false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("a link: the caption's mention goes in sendLink's mentions", async () => {
        const fa = fakeApi();
        const r = await group(fa, { link: "https://example.invalid/p", text: "@[555] xem" });
        assert.equal(r.isError, false, r.text);
        const sent = fa.calls.find((c) => c.method === "sendLink");
        assert.equal(sent.args[0].msg, "@555 xem");
        assert.deepEqual(sent.args[0].mentions, [{ pos: 0, uid: "555", len: 4 }]);
    });

    it("a video: a caption that tags goes first as its own text with the tag, the video then without a caption", async () => {
        const fa = fakeApi();
        const r = await group(fa, {
            video: { source: "https://cdn.test.invalid/v.mp4", thumbnail: "https://cdn.test.invalid/t.jpg" },
            text: "@[555] xem nè",
        });
        assert.equal(r.isError, false, r.text);
        assert.deepEqual(
            fa.calls.map((c) => c.method),
            ["sendMessage", "sendVideo"],
        );
        assert.deepEqual(fa.calls[0].args[0], { msg: "@555 xem nè", mentions: [{ pos: 0, uid: "555", len: 4 }] });
        assert.equal(fa.calls[1].args[0].msg, "");
    });

    it("a video whose caption tags nobody keeps its caption, as before", async () => {
        const fa = fakeApi();
        await group(fa, {
            video: { source: "https://cdn.test.invalid/v.mp4", thumbnail: "https://cdn.test.invalid/t.jpg" },
            text: "xem nè",
        });
        assert.deepEqual(
            fa.calls.map((c) => c.method),
            ["sendVideo"],
        );
        assert.equal(fa.calls[0].args[0].msg, "xem nè");
    });
});

describe("zalo_send_message: one rule for every caption", () => {
    const cdn = (name) => `https://cdn.test.invalid/${name}`;
    const WORDS = "**Giá** mới";
    const STYLED = { msg: "Giá mới", styles: [{ start: 0, len: 3, st: "b" }] };
    let dir;
    let png;
    let pdf;
    before(() => {
        dir = mkdtempSync(join(tmpdir(), "zalo-caption-rule-"));
        png = join(dir, "p.png");
        pdf = join(dir, "d.pdf");
        writeFileSync(png, "x");
        writeFileSync(pdf, "x");
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    /** An api whose sends answer m1, m2, ...; a send with files answers for its words and each file. */
    function api(more = {}) {
        let n = 0;
        const ids = () => ({ msgId: `m${++n}`, cliMsgId: `c${n}` });
        return fakeApi({
            // As the session does: what the caller sends itself goes once the files are uploaded.
            sendMessage: async (content) => {
                await content?.beforeSend?.();
                if (!content?.attachments) return { message: ids(), attachment: [] };
                const words = content.msg && content.captionApart ? ids() : null;
                return { message: words, attachment: content.attachments.map(ids) };
            },
            sendLink: ids,
            sendVideo: ids,
            ...more,
        });
    }
    const CONTENT = {
        video: { video: { source: cdn("v.mp4"), thumbnail: cdn("t.jpg") } },
        link: { link: "https://example.invalid/p" },
        QR: { qrTransfer: { bank: "vcb", accountNumber: "0123456789" } },
    };
    const image = async () => ({
        ok: true,
        headers: new Headers({ "content-type": "image/png" }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });

    it("styled words go first as their own message, then the content without a caption; the reply has both ids", async () => {
        for (const [kind, content] of Object.entries(CONTENT)) {
            globalThis.fetch = image;
            const fa = api();
            const r = await send(fa, { ...content, text: WORDS });
            assert.equal(r.isError, false, r.text);
            assert.equal(fa.calls.length, 2, kind);
            // A QR is a picture to upload: its words are asked for from inside its own call.
            const words = kind === "QR" ? 1 : 0;
            assert.deepEqual(fa.calls[words], { method: "sendMessage", args: [STYLED, "777", 0] }, kind);
            assert.equal(fa.calls[1 - words].args[0].msg || "", "", `${kind}: no caption`);
            assert.equal(r.body.msgId, "m2", kind);
            assert.deepEqual(
                r.body.parts,
                [
                    { msgId: "m1", cliMsgId: "c1" },
                    { msgId: "m2", cliMsgId: "c2" },
                ],
                kind,
            );
        }
    });

    it("words without styles, and any words with format plain, stay the caption", async () => {
        for (const [kind, content] of Object.entries(CONTENT))
            for (const [given, shown] of [
                [{ text: "xem \\*nè\\*" }, "xem *nè*"],
                [{ text: WORDS, format: "plain" }, WORDS],
            ]) {
                globalThis.fetch = image;
                const fa = api();
                const r = await send(fa, { ...content, ...given });
                assert.equal(r.isError, false, r.text);
                assert.equal(fa.calls.length, 1, kind);
                assert.equal(fa.calls[0].args[0].msg, shown, kind);
                assert.equal(r.body.parts, undefined, kind);
            }
    });

    it("one photo: Markdown words are sent apart by the session, plain ones stay on the photo", async () => {
        const fa = api();
        const r = await send(fa, { filePath: png, text: "- a\n- b" });
        const [content] = fa.calls[0].args;
        assert.equal(content.captionApart, true);
        assert.equal(content.msg, "a\nb");
        assert.deepEqual(
            content.styles.map((s) => s.st),
            ["lst_1", "lst_1"],
        );
        assert.equal(r.body.msgId, "m1");
        assert.deepEqual(r.body.sent, [{ msgId: "m2", cliMsgId: "c2" }]);
        await send(fa, { filePath: png, text: "a, b" });
        assert.equal(fa.calls[1].args[0].captionApart, undefined);
    });

    it("words too long for one message are split before the files; a photo's own caption is not", async () => {
        const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
        const fa = api();
        const r = await send(fa, { files: [png, pdf], text: long, urgency: "important" });
        assert.equal(r.isError, false, r.text);
        // The call with the files comes first and asks for the words when all is uploaded.
        const sends = [...fa.calls.slice(1), fa.calls[0]].map((c) => c.args[0]);
        assert.ok(sends.length > 2);
        assert.ok(sends.slice(0, -1).every((c) => !c.attachments && Buffer.byteLength(c.msg) <= 3000));
        assert.deepEqual(
            sends.slice(0, -1).map((c) => c.urgency),
            [1, ...sends.slice(2).map(() => undefined)],
        );
        const { beforeSend, ...files } = sends.at(-1);
        assert.equal(typeof beforeSend, "function");
        assert.deepEqual(files, { msg: "", attachments: [png, pdf] });
        assert.equal(r.body.parts.length, sends.length - 1);
        assert.equal(r.body.msgId, "m1");
        const photo = api();
        await send(photo, { filePath: png, text: long });
        assert.equal(photo.calls[0].args[0].msg, long);
    });

    it("content that fails after its words says they are out, with their msgId", async () => {
        const refuse = () => {
            throw new Error("Zalo said no");
        };
        for (const [kind, content, more] of [
            ["link", CONTENT.link, { sendLink: refuse }],
            ["video", CONTENT.video, { sendVideo: refuse }],
        ]) {
            const r = await send(api(more), { ...content, text: WORDS });
            assert.equal(r.isError, true, kind);
            assert.match(r.text, /Zalo said no.*text went out before this.*msgId m1:/, kind);
            const plain = await send(api(more), { ...content, text: "words" });
            assert.doesNotMatch(plain.text, /went out/, `${kind}: nothing was sent`);
        }
        const session = () => {
            throw Object.assign(new Error("Zalo said no"), { partial: { message: { msgId: "m7" }, attachment: [] } });
        };
        const r = await send(api({ sendMessage: session }), { filePath: png, text: WORDS });
        assert.match(r.text, /text went out before this.*msgId m7:/);
    });

    it("captions: one per photo in the order of the files, as typed; a file has none", async () => {
        const fa = api();
        const r = await send(fa, { files: [png, pdf, png], captions: ["one *x*", "", "three"], text: "all" });
        assert.equal(r.isError, false, r.text);
        const [content] = fa.calls[0].args;
        assert.deepEqual(content.attachments, [
            { path: png, caption: "one *x*" },
            pdf,
            { path: png, caption: "three" },
        ]);
        assert.equal(content.msg, "all");
        const bad = api();
        const refused = await send(bad, { files: [png, pdf], captions: ["", "two"] });
        assert.match(refused.text, /File 2 .*no caption/);
        assert.equal(bad.calls.length, 0);
        await assert.rejects(send(bad, { files: [png], captions: ["a", "b"] }), /at most one for each/);
        await assert.rejects(send(bad, { files: [png], captions: ["ă".repeat(1001)] }), /at most 2000 bytes/);
    });

    it("folder: each .zip goes as a whole folder; nothing else can", async () => {
        const zip = join(dir, "Trip.zip");
        writeFileSync(zip, "zip");
        const fa = api();
        const r = await send(fa, { files: [zip], folder: true });
        assert.equal(r.isError, false, r.text);
        assert.deepEqual(fa.calls[0].args[0].folders, [zip]);
        const refused = await send(fa, { files: [zip, pdf], folder: true });
        assert.match(refused.text, /\.zip files only/);
        assert.equal(fa.calls.length, 1);
        await assert.rejects(send(fa, { text: "hi", folder: true }), /goes with `files`/);
    });

    it("a send of files that breaks says as data what went out: the words, which files, and whether it is sure", async () => {
        const gif = join(dir, "g.gif");
        writeFileSync(gif, "x");
        const failing = (partial) => ({
            sendMessage: () => {
                throw Object.assign(new Error("no"), { partial });
            },
        });
        const files = [gif, png, pdf];
        const nothing = await send(api(failing({ message: null, attachment: [], began: false, unsure: false })), {
            files,
            text: "words",
        });
        assert.equal(nothing.raw.structuredContent, undefined, "only an upload broke");
        const some = await send(
            api(
                failing({
                    message: { msgId: "m1" },
                    attachment: [{ msgId: "m2", cliMsgId: "c2" }, { msgId: "m3" }],
                    began: true,
                    unsure: true,
                }),
            ),
            { files, text: "words" },
        );
        // The GIF goes last: the two that went are the photo and the file, by their places in the call.
        assert.deepEqual(some.raw.structuredContent.wentOut, {
            text: true,
            files: [
                { index: 1, msgId: "m2", cliMsgId: "c2" },
                { index: 2, msgId: "m3" },
            ],
            unsure: true,
            parts: [{ msgId: "m1" }],
        });
        assert.match(some.text, /2 of 3 file\(s\) went out before this/);
    });

    it("words of several messages that break half way are told as a part, with the files still to go", async () => {
        const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
        let n = 0;
        const fa = fakeApi({
            sendMessage: async (content) => {
                if (!content?.attachments) {
                    if (++n > 1) throw new Error("no answer");
                    return { message: { msgId: "m1" }, attachment: [] };
                }
                try {
                    return await content.beforeSend();
                } catch (e) {
                    throw Object.assign(e, { partial: { message: null, attachment: [], began: true, unsure: true } });
                }
            },
        });
        const r = await send(fa, { files: [png, pdf], text: long });
        assert.deepEqual(r.raw.structuredContent.wentOut, {
            text: "part",
            files: [],
            unsure: true,
            parts: [{ msgId: "m1" }],
        });
    });

    it("styles given as ranges follow the same rule for a link and a QR", async () => {
        for (const kind of ["link", "QR"]) {
            globalThis.fetch = image;
            const fa = api();
            const styles = [{ start: 0, len: 3, st: "c_db342e" }];
            const r = await send(fa, { ...CONTENT[kind], text: "Giá mới", styles });
            assert.equal(r.isError, false, r.text);
            assert.deepEqual(fa.calls[kind === "QR" ? 1 : 0].args[0], { msg: "Giá mới", styles });
            assert.equal(fa.calls.length, 2);
        }
    });
});
