/**
 * A forwarded voice or video is re-sent by its hosted URL (`forwardMedia`). A voice goes out as Zalo
 * forwards one: its URL and the m4a URL from `params.m4a`, no size and no HEAD to the file's host. A video still
 * needs a size, which the engine asks the host for with a HEAD unless it is given one; a cached message often knows
 * it already (its params, or the copy the media downloader saved), so `msg forward` and `zalo_forward_message` hand
 * that size over (FX 10) with a bound on a HEAD that is still needed, and keep the 1280x720 fallback for a video whose
 * params have no geometry.
 *
 * The CLI cases run the real command against an offline session (./support/offline-cli.js), which logs every
 * request, the HEAD included; the MCP case runs the tool against a recording api. Every id is fake.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import { mediaTempRoot } from "../../src/core/media-deliver.js";
import { insertMessage, initDb, upsertThread } from "../../src/core/db.js";
import { FORWARD_VIDEO_FALLBACK, videoResendOptions, voiceResendOptions } from "../../src/zalo/custom/forward.js";
import { HEAD_TIMEOUT_MS } from "../../src/zalo/api/messages.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { seedAccount, checkOffline, seedThread, requestsTo } from "./support/offline-cli.js";

const PEER = "300000000000000081";
const SOURCE = "300000000000000082";
const SENDER = "500000000000000081";
const VOICE_SIZED = "7100000000081";
const VOICE_LOCAL = "7100000000082";
const VOICE_BARE = "7100000000083";
const VIDEO_NO_GEOMETRY = "7100000000084";

/** Hosts the offline session answers and logs: a HEAD to one of them shows up in the request log. */
const VOICE_URL = "https://file.offline.invalid/voice/a.aac";
const M4A_URL = "https://file.offline.invalid/voice/a.m4a";
const VIDEO_URL = "https://file.offline.invalid/video/v.mp4";
const THUMB_URL = "https://file.offline.invalid/video/v.jpg";

const DIR = mkdtempSync(join(SANDBOX_HOME, "forward-resend-"));
const LOCAL_VOICE = join(DIR, "voice.aac");
writeFileSync(LOCAL_VOICE, Buffer.alloc(4321, 1));

const J = JSON.stringify;

/**
 * One cached media message, as the listener stores it.
 *
 * @param {string} msgId
 * @param {string} type - the classifier's vocabulary ("voice", "video")
 * @param {object} content - the message's `content`
 * @param {string|null} [localPath]
 */
function seedMedia(msgId, type, content, localPath = null) {
    insertMessage({
        msgId,
        threadId: SOURCE,
        senderId: SENDER,
        senderName: "",
        text: "",
        timestamp: 1700000000800,
        type,
        raw_data: J({
            msgType: type === "voice" ? "chat.voice" : "chat.video.msg",
            cliMsgId: "1700000000081",
            content,
        }),
        has_attachment: 1,
        localPath,
    });
}

const HEADS = (requests) => requests.filter((q) => q.method === "HEAD");

describe("the re-send options read the cache", () => {
    it("voice: the URL and the m4a from params, nothing else (no size)", () => {
        assert.deepEqual(voiceResendOptions({ href: VOICE_URL, params: J({ m4a: M4A_URL, fileSize: 1200 }) }), {
            voiceUrl: VOICE_URL,
            m4aUrl: M4A_URL,
        });
        assert.deepEqual(voiceResendOptions({ href: VOICE_URL, params: "{not json" }), { voiceUrl: VOICE_URL });
    });

    it("video: geometry from params, else 1280x720; size from params or video_file_size", () => {
        const sized = videoResendOptions({
            href: VIDEO_URL,
            thumb: THUMB_URL,
            params: { duration: 4000, video_width: 640, video_height: 360, video_file_size: 9000 },
        });
        assert.deepEqual(sized, {
            videoUrl: VIDEO_URL,
            thumbnailUrl: THUMB_URL,
            duration: 4000,
            width: 640,
            height: 360,
            fileSize: 9000,
            timeoutMs: HEAD_TIMEOUT_MS,
        });
        const bare = videoResendOptions({ href: VIDEO_URL });
        assert.deepEqual([bare.width, bare.height], [1280, 720]);
        assert.deepEqual(FORWARD_VIDEO_FALLBACK, { width: 1280, height: 720 });
        assert.equal("fileSize" in bare, false);
    });

    it("video: a caller whose copy is sealed hands the plaintext size itself", () => {
        assert.equal(videoResendOptions({ href: VIDEO_URL }, 5555).fileSize, 5555);
        assert.equal("fileSize" in videoResendOptions({ href: VIDEO_URL }, null), false);
        assert.equal(videoResendOptions({ href: VIDEO_URL, params: { fileSize: 7 } }, 5555).fileSize, 7);
    });
});

describe("msg forward of a cached voice or video", () => {
    before(() => {
        assertSandboxed(CONFIG_DIR);
        seedAccount();
        seedThread(PEER, "dm");
        seedThread(SOURCE, "dm");
        seedMedia(VOICE_SIZED, "voice", { href: VOICE_URL, params: J({ m4a: M4A_URL, fileSize: 1200 }) });
        seedMedia(VOICE_LOCAL, "voice", { href: VOICE_URL, params: J({ m4a: M4A_URL, duration: 3000 }) }, LOCAL_VOICE);
        seedMedia(VOICE_BARE, "voice", { href: VOICE_URL, params: J({ duration: 3000 }) });
        seedMedia(VIDEO_NO_GEOMETRY, "video", {
            href: VIDEO_URL,
            thumb: THUMB_URL,
            params: J({ duration: 4000, fileSize: 9000 }),
        });
    });

    for (const [name, msgId, m4aUrl] of [
        ["one whose params give a size", VOICE_SIZED, M4A_URL],
        ["one with a downloaded copy", VOICE_LOCAL, M4A_URL],
        ["one nothing knows the size of, and no m4a", VOICE_BARE, VOICE_URL],
    ]) {
        it(`a voice (${name}) makes no HEAD and sends no size`, async () => {
            await checkOffline(["msg", "forward", msgId, PEER, "-t", "0"], {}, (r) => {
                // Red when sendVoice asks the host for the size again: the bare voice would show a HEAD.
                assert.deepEqual(HEADS(r.requests), [], r.all);
                const sends = requestsTo(r.requests, "/api/message/forward");
                assert.equal(sends.length, 1, r.all);
                const { reference, ...info } = JSON.parse(sends[0].params.msgInfo);
                assert.deepEqual(info, { voiceUrl: VOICE_URL, m4aUrl });
                assert.equal(JSON.parse(reference).type, 3, "it names the message it came from");
            });
        });
    }

    it("a video with no geometry goes out as 1280x720, with its cached size and no HEAD", async () => {
        const responses = { "/api/message/renewlink": { fileUrl: `${VIDEO_URL}?new=1` } };
        await checkOffline(["msg", "forward", VIDEO_NO_GEOMETRY, PEER, "-t", "0"], { responses }, (r) => {
            assert.deepEqual(HEADS(r.requests), [], r.all);
            const sends = requestsTo(r.requests, "/api/message/forward");
            assert.equal(sends.length, 1, r.all);
            const info = JSON.parse(sends[0].params.msgInfo);
            assert.deepEqual([info.width, info.height, info.fileSize, info.duration], [1280, 720, 9000, 4000]);
            assert.equal(info.videoUrl, `${VIDEO_URL}?new=1`, "the renewed address is what goes out");
        });
    });
});

describe("msg forward of a cached link", () => {
    it("goes through mforward with the preview it already has: no page is read again", async () => {
        seedAccount();
        seedThread(PEER, "dm");
        seedThread(SOURCE, "dm");
        const content = { href: "https://shop.example/a", title: "look", description: "D", thumb: THUMB_URL };
        seedMedia("7100000000087", "link", { ...content, params: J({ src: "shop.example" }) });
        await checkOffline(["msg", "forward", "7100000000087", PEER, "-t", "0"], {}, (r) => {
            assert.equal(requestsTo(r.requests, "/api/message/parselink").length, 0, r.all);
            const [send] = requestsTo(r.requests, "/api/message/mforward");
            assert.ok(send, r.all);
            assert.equal(String(send.params.msgType), "3");
            const info = JSON.parse(send.params.msgInfo);
            assert.deepEqual(
                [info.link, info.linkDesc, info.linkThumb, info.message],
                [content.href, "D", THUMB_URL, "look"],
            );
        });
    });
});

describe("msg forward --json", () => {
    const FORWARD = ["--json", "msg", "forward", "7100000000088", PEER, "-t", "0"];
    before(() => {
        seedAccount();
        seedThread(PEER, "dm");
        seedThread(SOURCE, "dm");
        seedMedia("7100000000088", "link", { href: "https://shop.example/b", title: "look" });
    });

    it("pairs each sent msgId with the clientId that went out, which `msg undo` needs", async () => {
        await checkOffline(FORWARD, {}, (r) => {
            const [send] = requestsTo(r.requests, "/api/message/mforward");
            const { sent } = JSON.parse(r.stdout);
            assert.equal(sent.length, 1);
            assert.match(sent[0].msgId, /^\d+$/);
            assert.equal(sent[0].cliMsgId, String(send.params.toIds[0].clientId));
        });
    });

    it("a target Zalo lists under `failed` is a failure, not a success", async () => {
        const responses = { "/api/message/mforward": { success: [], failed: [{ clientId: "1", error_code: 114 }] } };
        await checkOffline(FORWARD, { responses }, (r) => assert.match(r.all, /Forward rejected for 1 target/));
    });
});

describe("zalo_forward_message of a cached voice", () => {
    it("hands forwardMedia the URL and the m4a URL, with the source", async () => {
        initDb(join(DIR, "mcp.sqlite"));
        upsertThread({ threadId: PEER, type: "dm", name: "Peer", lastUpdate: 1700000000000 });
        upsertThread({ threadId: SOURCE, type: "dm", name: "Source", lastUpdate: 1700000000000 });
        seedMedia(VOICE_LOCAL, "voice", { href: VOICE_URL, params: J({ m4a: M4A_URL, duration: 3000 }) }, LOCAL_VOICE);
        const calls = [];
        const api = {
            getOwnId: () => "100000000000000081",
            getContext: () => ({ loginInfo: {} }),
            forwardMedia: async (media, threadId, type) => {
                calls.push({ msgType: media.msgType, info: media.info, zsource: media.zsource, threadId, type });
                return { msgId: "7100000000900", cliMsgId: "1700000000900" };
            },
        };
        const tools = new Map();
        const server = { registerTool: (name, _meta, handler) => tools.set(name, handler) };
        const buffer = { read: () => ({ messages: [] }), getStats: () => [], getThreadType: () => "dm" };
        registerTools(server, api, buffer, {}, { limits: {} }, { ready: true, get: () => null, search: () => [] });
        const r = await tools.get("zalo_forward_message")({ msgId: VOICE_LOCAL, threadId: PEER, threadType: "dm" });
        assert.equal(r.isError, undefined, r.content[0].text);
        // Red when the tool drops the m4a URL (a forward carries params.m4a) or passes size/timeout plumbing again.
        assert.deepEqual(calls, [
            {
                msgType: 3,
                info: { voiceUrl: VOICE_URL, m4aUrl: M4A_URL },
                zsource: 703,
                threadId: PEER,
                type: 0,
            },
        ]);
    });
});

describe("zalo_forward_message of a cached file sealed at rest", () => {
    const OWN = "100000000000000083";
    const PHOTO = "7100000000085";
    const VIDEO_SEALED = "7100000000086";
    const scope = () => scopeOfDir(getAccountDir(OWN));

    function harness(api) {
        const tools = new Map();
        const server = { registerTool: (name, _meta, handler) => tools.set(name, handler) };
        const buffer = { read: () => ({ messages: [] }), getStats: () => [], getThreadType: () => "dm" };
        registerTools(server, api, buffer, {}, { limits: {} }, { ready: true, get: () => null, search: () => [] });
        return tools;
    }

    it("uploads a decrypted private copy, never the sealed file, and removes the copy afterwards", async () => {
        initDb(join(DIR, "mcp-sealed.sqlite"));
        upsertThread({ threadId: SOURCE, type: "dm", name: "Source", lastUpdate: 1700000000000 });
        upsertThread({ threadId: PEER, type: "dm", name: "Peer", lastUpdate: 1700000000000 });
        const plain = Buffer.from("PHOTO-PLAINTEXT-".repeat(5000));
        const sealed = join(getAccountDir(OWN), "media", SOURCE, "photo.jpg");
        writeSealedMedia(sealed, scope(), { msgId: PHOTO }, plain);
        seedMedia(PHOTO, "photo", { href: "https://file.offline.invalid/p.jpg" }, sealed);
        const seen = [];
        const tools = harness({
            getOwnId: () => OWN,
            getContext: () => ({ loginInfo: {} }),
            forwardMedia: async () => {
                throw Object.assign(new Error("the address is gone"), { nothingSent: true });
            },
            sendMessage: async (msg) => {
                const [path] = msg.attachments;
                seen.push({ path, bytes: readFileSync(path) });
                return { attachment: [{ msgId: "7100000000901" }] };
            },
        });
        const r = await tools.get("zalo_forward_message")({ msgId: PHOTO, threadId: PEER, threadType: "dm" });
        assert.equal(r.isError, undefined, r.content[0].text);
        assert.equal(seen.length, 1);
        // Red when the sealed file itself is uploaded (the receiver would get ciphertext).
        assert.deepEqual(seen[0].bytes, plain);
        assert.ok(seen[0].path.startsWith(mediaTempRoot()), seen[0].path);
        assert.match(seen[0].path, /photo\.jpg$/, "the upload keeps the file's name");
        assert.equal(existsSync(seen[0].path), false, "the decrypted copy is removed after the send");
    });

    it("a video's size comes from the sealed header (the plaintext size), with no HEAD", async () => {
        initDb(join(DIR, "mcp-sealed-video.sqlite"));
        upsertThread({ threadId: SOURCE, type: "dm", name: "Source", lastUpdate: 1700000000000 });
        upsertThread({ threadId: PEER, type: "dm", name: "Peer", lastUpdate: 1700000000000 });
        const plain = Buffer.alloc(70_000, 3);
        const sealed = join(getAccountDir(OWN), "media", SOURCE, "clip.mp4");
        writeSealedMedia(sealed, scope(), { msgId: VIDEO_SEALED }, plain);
        seedMedia(VIDEO_SEALED, "video", { href: VIDEO_URL, thumb: THUMB_URL, params: J({ duration: 1000 }) }, sealed);
        const calls = [];
        const tools = harness({
            getOwnId: () => OWN,
            getContext: () => ({ loginInfo: {} }),
            forwardMedia: async ({ info }) => {
                calls.push(info);
                return { msgId: "7100000000902" };
            },
        });
        const r = await tools.get("zalo_forward_message")({ msgId: VIDEO_SEALED, threadId: PEER, threadType: "dm" });
        assert.equal(r.isError, undefined, r.content[0].text);
        // Red when the size is read off the sealed file (ciphertext: header and tags make it larger).
        assert.equal(calls[0].fileSize, plain.length);
        assert.notEqual(readFileSync(sealed).length, plain.length);
    });
});
