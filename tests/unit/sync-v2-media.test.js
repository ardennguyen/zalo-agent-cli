/**
 * src/core/sync-v2/media.js — fetching the media a transfer sync only indexed.
 *
 * Downloads run against a throwaway localhost server rather than Zalo's CDN,
 * so the suite is offline and deterministic. The case that matters most is
 * expiry: a lapsed Zalo URL answers **HTTP 200** with a small JSON error body,
 * so a downloader that trusts the status code silently writes garbage files.
 */
// The cache is encrypted under a keyring the key layer makes: the sandbox gives it its offline test provider.
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    initDb,
    insertMessage,
    upsertThread,
    getMessages,
    countPendingAttachments,
    getLinkMessages,
    getRecentThreads,
} from "../../src/core/db.js";
import {
    downloadSyncedMedia,
    DOWNLOADABLE_KINDS,
    DOWNLOAD_REASONS,
    describeDownloadReasons,
    sanitize,
    DEFAULT_REQUEST_TIMEOUT_MS,
    THROTTLE_GIVE_UP,
    pruneDownloadedMedia,
    sniffImageExt,
    jpegTwinUrl,
    fetchJpegTwin,
    fetchThumb,
    messageAttachment,
} from "../../src/core/sync-v2/media.js";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { fileState, readSealedJson } from "../../src/core/keystore/index.js";
import { DEAD_LINKS_FILE, deadLinkKey, openDeadLinks } from "../../src/core/sync-v2/dead-links.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { mediaFileState, readMediaFile, readMediaHeader } from "../../src/core/keystore/media-seal.js";
import { checkTable, checkTableSync } from "../helpers/table.js";
import { applyPolicy } from "../../src/core/policy-store.js";
import { hdCopyOf } from "../../src/core/photo-copies.js";
import { mediaInfo } from "../../src/core/media-deliver.js";

/** The plaintext of a downloaded file, which is sealed on disk (no byte of it in the clear). */
function plainOf(file, accountDir, msgId) {
    assert.equal(mediaFileState(file), "sealed", `${file} is not sealed`);
    const bytes = readMediaFile(file, scopeOfDir(accountDir), { msgId });
    assert.equal(readFileSync(file).includes(bytes.subarray(0, 64)), false, `${file} holds plaintext`);
    return bytes;
}

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-media-test-"));
const opened = [];
let server;
let base;
/** Counts requests per path so tests can assert how often a URL was asked for. */
let hits;
/** The request headers of every request the server saw, in order. */
let heads = [];

/** A recent send time: inside the CDN's window (src/core/sync-v2/media-age.js), so the CDN path is what runs. */
const T0 = Date.now() - 3_600_000;

const PHOTO_BYTES = Buffer.from("\xff\xd8\xff\xe0JFIF-pretend-jpeg", "binary");
/** A JPEG XL codestream's signature, then filler: what Zalo keeps many photos as. */
const JXL_BYTES = Buffer.from("\xff\x0a\x2a\x12-pretend-jpeg-xl", "binary");
/**
 * A 149-byte CSV, the size and shape of the two `data.csv` attachments that
 * were stuck in a live cache across four runs on 2026-09-29 while the CLI
 * called them rate limiting.
 */
const CSV_BYTES = Buffer.from(
    "thread_id,kind,label,sent_at\n2000000000000000001,group,Sample group - tests,2026-09-19T08:00:00Z\n",
);

before(async () => {
    server = createServer((req, res) => {
        // One connection per request (see media-age-zcloud.test.js): a kept-alive socket closed by
        // the keep-alive timer while a slowed client reuses it fails the request ("other side closed").
        res.setHeader("connection", "close");
        const path = req.url.split("?")[0];
        hits[path] = (hits[path] || 0) + 1;
        heads.push(req.headers);
        if (path.includes("/gone/")) {
            res.writeHead(404);
            return res.end();
        }
        if (path === "/jpg/9/abc.jpg" || path === "/jpg/9/standard.jpg") {
            res.writeHead(200, { "content-type": "image/jpeg" });
            return res.end(PHOTO_BYTES);
        }
        if (path.endsWith(".jxl")) {
            res.writeHead(200, { "content-type": "image/jxl" });
            return res.end(JXL_BYTES);
        }
        if (path === "/jxl-behind.jpg") {
            res.writeHead(200, { "content-type": "image/jpeg" });
            return res.end(JXL_BYTES);
        }
        if (path === "/ok.jpg") {
            res.writeHead(200, { "content-type": "image/jpeg" });
            return res.end(PHOTO_BYTES);
        }
        if (path === "/thumb.jpg") {
            res.writeHead(200, { "content-type": "image/jpeg" });
            return res.end(Buffer.from("thumbnail-bytes"));
        }
        if (path === "/expired.jpg") {
            // Exactly what Zalo's CDN returns for a lapsed signature: 200 + JSON.
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ err_code: "1", message: "Invalid signature" }));
        }
        if (path === "/truncated.jpg") {
            // Promise a big body, then kill the socket mid-read. undici raises
            // "terminated" from res.arrayBuffer() -- the throw that used to
            // escape the worker and abort an entire run.
            res.writeHead(200, { "content-type": "image/jpeg", "content-length": "1000000" });
            res.write(Buffer.alloc(1000));
            res.socket.on("error", () => {});
            return res.socket.destroy();
        }
        if (path === "/hang.jpg") {
            // Headers, then silence forever: the exact stall that froze a real
            // download for 20 minutes with the process still alive.
            res.writeHead(200, { "content-type": "image/jpeg", "content-length": "1000000" });
            res.write(Buffer.alloc(10));
            return; // never end()
        }
        if (path === "/forbidden.jpg") {
            res.writeHead(403);
            return res.end("");
        }
        if (path === "/ratelimit.jpg") {
            res.writeHead(429, { "content-type": "application/json" });
            return res.end(JSON.stringify({ err_code: "429", message: "Too many requests" }));
        }
        if (path === "/servererr.jpg") {
            res.writeHead(503);
            return res.end("busy");
        }
        if (path === "/vagueerr.jpg") {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ err_code: "1" }));
        }
        if (path === "/gone.jpg") {
            res.writeHead(404);
            return res.end("nope");
        }
        if (path === "/gone410.jpg") {
            res.writeHead(410);
            return res.end("gone");
        }
        if (path === "/empty.jpg") {
            res.writeHead(200, { "content-type": "image/jpeg" });
            return res.end(Buffer.alloc(0));
        }
        if (path === "/doc.pdf") {
            res.writeHead(200, { "content-type": "application/pdf" });
            return res.end(Buffer.from("%PDF-1.4 pretend"));
        }
        // A real text attachment, served exactly as Zalo's CDN serves one.
        // This is the shape that used to be discarded as "throttled".
        if (path === "/data.csv") {
            res.writeHead(200, {
                "content-type": "text/csv",
                "content-disposition": 'attachment; filename="data.csv"',
            });
            return res.end(CSV_BYTES);
        }
        // The same file with no content-disposition to lean on: the body alone
        // has to be enough to tell a document from an error envelope.
        if (path === "/bare.csv") {
            res.writeHead(200, { "content-type": "text/csv" });
            return res.end(CSV_BYTES);
        }
        if (path === "/notes.txt") {
            res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
            return res.end(Buffer.from("Meeting notes\nNothing here is an error envelope.\n"));
        }
        // A .json attachment is a payload, not a verdict about the request.
        if (path === "/payload.json") {
            res.writeHead(200, { "content-type": "application/json" });
            return res.end(JSON.stringify({ rows: [{ id: 1, label: "ok" }] }));
        }
        // A gateway that answers 200 and explains itself in HTML. Still an error.
        if (path === "/htmlbusy.jpg") {
            res.writeHead(200, { "content-type": "text/html" });
            return res.end("<html><body>429 Too Many Requests</body></html>");
        }
        if (path === "/labeled-jpg") {
            // A file server that calls a JPEG image/jpg.
            res.writeHead(200, { "content-type": "image/jpg" });
            return res.end(PHOTO_BYTES);
        }
        if (path === "/voice.mp3") {
            // A voice message whose URL and Content-Type say MP3 while its bytes are AAC in ADTS.
            res.writeHead(200, { "content-type": "audio/mpeg" });
            return res.end(Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
        }
        if (path === "/no-signature") {
            res.writeHead(200, { "content-type": "image/jpg" });
            return res.end(Buffer.from("no-known-signature-here"));
        }
        res.writeHead(500);
        res.end("boom");
    });
    // Destroying a socket mid-response (the /truncated.jpg case) makes both the
    // server and that connection emit 'error'. Unhandled, those surface as an
    // uncaught exception and fail the whole file intermittently.
    server.on("error", () => {});
    server.on("clientError", (_e, sock) => sock.destroy());
    server.on("connection", (sock) => sock.on("error", () => {}));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    for (const h of opened) {
        try {
            h.close();
        } catch {
            /* already closed */
        }
    }
    await new Promise((r) => server.close(r));
    try {
        rmSync(ROOT, { recursive: true, force: true });
    } catch {
        /* a lingering WAL handle is not worth failing the run over */
    }
});

let dir;
let n = 0;
/** A fresh account folder and cache: before every test, and before every row of a table test. */
function freshAccount() {
    hits = {};
    dir = join(ROOT, `acct${n++}`);
    opened.push(initDb(join(ROOT, `db${n}.sqlite`)));
    upsertThread({ threadId: "t1", type: "group", name: "Team Chat", lastUpdate: 1 });
}
beforeEach(freshAccount);

/** Insert a synced message row carrying attachments, as the sync path writes it. */
function row(over = {}, attachments = []) {
    const msgId = over.msgId || `m${Math.random().toString(36).slice(2)}`;
    insertMessage({
        msgId,
        threadId: "t1",
        senderId: "u1",
        senderName: "",
        text: "[photo]",
        timestamp: T0,
        type: "photo",
        has_attachment: attachments.some((a) => a.url || a.thumbUrl),
        raw_data: { src: "sync-v2", msgType: 3, cliMsgId: "999", attachments },
        ...over,
    });
    return msgId;
}

const photo = (url, extra = {}) => ({ kind: "photo", url: `${base}${url}`, ...extra });

describe("downloadSyncedMedia — happy path", () => {
    it("writes the file and records localPath", async () => {
        const id = row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 10 });
        assert.equal(stats.downloaded, 1);
        assert.equal(stats.failed, 0);
        assert.equal(stats.bytes, PHOTO_BYTES.length);

        const saved = getMessages("t1").find((m) => m.msgId === id);
        assert.ok(saved.localPath, "localPath was not recorded");
        assert.ok(existsSync(saved.localPath));
        assert.deepEqual(plainOf(saved.localPath, dir, saved.msgId), PHOTO_BYTES);
    });

    it("keeps a JPEG XL photo as Zalo serves it: fetched from its own URL, saved as .jxl", async () => {
        const id = row({}, [photo("/jxl/9/abc.jxl?jxlstatus=1")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 10 });
        assert.equal(stats.downloaded, 1);
        assert.equal(hits["/jxl/9/abc.jxl"], 1, "the JPEG XL file itself was fetched");
        const saved = getMessages("t1").find((m) => m.msgId === id);
        assert.match(saved.localPath, /\.jxl$/);
        assert.deepEqual(plainOf(saved.localPath, dir, saved.msgId), JXL_BYTES);
    });

    it("names a photo by its bytes: JPEG XL behind a .jpg link is saved as .jxl", async () => {
        const id = row({}, [photo("/jxl-behind.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, limit: 10 });
        assert.match(getMessages("t1").find((m) => m.msgId === id).localPath, /\.jxl$/);
    });

    it("records the type the bytes are in the sealed header, not the server's Content-Type", async () => {
        const photoId = row({}, [photo("/labeled-jpg")]);
        const voiceId = row({ type: "voice" }, [{ kind: "voice", url: `${base}/voice.mp3` }]);
        const oddId = row({}, [photo("/no-signature")]);
        await downloadSyncedMedia({ accountDir: dir, limit: 10 });
        const rows = getMessages("t1");
        const header = (id) => readMediaHeader(rows.find((m) => m.msgId === id).localPath).meta;
        assert.deepEqual(
            [header(photoId).mime, header(photoId).mimeFrom, header(photoId).ext],
            ["image/jpeg", "bytes", "jpg"],
        );
        assert.deepEqual(
            [header(voiceId).mime, header(voiceId).ext, header(voiceId).audioCodec],
            ["audio/aac", "aac", "aac"],
        );
        assert.match(rows.find((m) => m.msgId === voiceId).localPath, /\.aac$/);
        assert.deepEqual(
            [header(oddId).mime, header(oddId).mimeFrom],
            ["image/jpg", undefined],
            "bytes that say nothing keep the declared type, marked as not read from the bytes",
        );
    });

    it("a photo that has only an HD or only a thumbnail link is still fetched, not skipped forever", async () => {
        const hd = row({}, [{ kind: "photo", hdUrl: `${base}/ok.jpg`, thumbUrl: `${base}/thumb.jpg` }]);
        const thumbOnly = row({}, [{ kind: "photo", thumbUrl: `${base}/thumb.jpg` }]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 10 });
        assert.equal(stats.downloaded, 2, JSON.stringify(stats));
        const rows = getMessages("t1");
        const hdPath = rows.find((m) => m.msgId === hd).localPath;
        assert.ok(hdPath, "the HD-only photo was never downloaded");
        assert.deepEqual(plainOf(hdPath, dir), PHOTO_BYTES, "the thumbnail was taken over the HD photo");
        assert.ok(rows.find((m) => m.msgId === thumbOnly).localPath, "the thumbnail-only photo was never downloaded");
    });

    it("files media under the thread ID, not its display name", async () => {
        row({}, [photo("/ok.jpg")]);
        await downloadSyncedMedia({
            accountDir: dir,
            threadNames: new Map([["t1", { name: "Team Chat", type: "group" }]]),
        });
        const entries = readdirSync(join(dir, "media"));
        assert.ok(entries.includes("t1"), "expected a folder named for the thread id");
        assert.ok(!entries.includes("Team Chat"), "must not file under the display name");
    });

    it("is unmoved by a conversation name that is hostile as a path", async () => {
        // Every one of these is a real thing a group can be called, and each
        // used to reach the filesystem through sanitize(): a path traversal, a
        // separator, a reserved Windows device name, and a shell metacharacter.
        // An id is digits, so none of it applies any more.
        for (const hostile of ["../../escape", "a/b\c", "CON", "x&calc.exe", "  ", "‮gnp.exe"]) {
            const acct = join(ROOT, `hostile${Math.random().toString(36).slice(2)}`);
            row({}, [photo("/ok.jpg")]);
            await downloadSyncedMedia({
                accountDir: acct,
                threadNames: new Map([["t1", { name: hostile, type: "group" }]]),
            });
            const entries = readdirSync(join(acct, "media")).filter((f) => f !== "_conversations.json");
            assert.deepEqual(entries, ["t1"], `name ${JSON.stringify(hostile)} must not shape the path`);
        }
    });

    it("writes a readable id -> name index beside the id folders", async () => {
        // Folders are ids, which is unreadable on its own. The index is what a
        // human (or a support engineer on the box) uses to find a conversation.
        row({}, [photo("/ok.jpg")]);
        await downloadSyncedMedia({
            accountDir: dir,
            threadNames: new Map([["t1", { name: "Team Chat", type: "group" }]]),
        });
        const indexFile = join(dir, "media", "_conversations.json");
        assert.equal(readFileSync(indexFile).includes("Team Chat"), false, "the index is sealed");
        const index = readSealedJson(indexFile, scopeOfDir(dir), { kind: "media-index" });
        assert.equal(index.t1.name, "Team Chat");
        assert.equal(index.t1.type, "group");
    });

    it("takes the extension from content-type when the URL has none", async () => {
        row({}, [{ kind: "file", url: `${base}/doc.pdf`, fileName: "report" }]);
        await downloadSyncedMedia({ accountDir: dir, kinds: ["file"] });
        const [threadDir] = readdirSync(join(dir, "media")).filter((f) => f !== "_conversations.json");
        assert.ok(
            readdirSync(join(dir, "media", threadDir)).some((f) => f.endsWith(".pdf")),
            "expected a .pdf",
        );
    });

    it("stops re-fetching a row once it has a localPath", async () => {
        row({}, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir });
        const again = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(again.considered, 0, "a downloaded row should not be reconsidered");
        assert.equal(hits["/ok.jpg"], 1);
    });

    it("downloads in the account's own identity: its User-Agent and the expected Referer, no cookie", async () => {
        heads = [];
        row({}, [photo("/ok.jpg")]);
        const api = { getContext: () => ({ userAgent: "Test-UA/1.0", options: {} }) };
        const stats = await downloadSyncedMedia({ accountDir: dir, api });
        assert.equal(stats.downloaded, 1);
        const h = heads.find((x) => x.referer);
        assert.ok(h, "the download carried a Referer");
        assert.equal(h["user-agent"], "Test-UA/1.0");
        assert.equal(h.referer, "https://chat.zalo.me/");
        assert.equal(h.cookie, undefined);
    });

    it("downloads several attachments concurrently", async () => {
        for (let i = 0; i < 8; i++) row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, concurrency: 4, limit: 50 });
        assert.equal(stats.downloaded, 8);
    });

    it("fetches two at a time unless told otherwise", async () => {
        for (let i = 0; i < 6; i++) row({}, [photo("/slow.jpg")]);
        let live = 0;
        let peak = 0;
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            fetchImpl: async () => {
                peak = Math.max(peak, ++live);
                await new Promise((r) => setTimeout(r, 20));
                live--;
                return new Response(Buffer.from("x"), { status: 200, headers: { "content-type": "image/jpeg" } });
            },
        });
        // Red if the default goes back to four (peak 4) or the workers stop sharing the queue (peak 1).
        assert.equal(stats.downloaded, 6);
        assert.equal(peak, 2);
    });
});

describe("downloadSyncedMedia — media.store (text-only storage)", () => {
    it("never fetches a kind the account does not keep, and counts it in notStored", async () => {
        const voice = { kind: "voice", url: `${base}/ok.jpg` };
        row({}, [photo("/ok.jpg")]);
        row({ type: "voice" }, [voice]);
        let asked = 0;
        const fetchImpl = async () => {
            asked++;
            return new Response(Buffer.from("x"), { status: 200, headers: { "content-type": "image/jpeg" } });
        };
        const none = await downloadSyncedMedia({ accountDir: dir, limit: 10, store: [], fetchImpl, cloud: null });
        assert.equal(asked, 0, "text-only: no request at all");
        assert.equal(none.notStored, 2);
        assert.equal(none.downloaded, 0);
        const some = await downloadSyncedMedia({
            accountDir: dir,
            limit: 10,
            store: ["voice"],
            fetchImpl,
            cloud: null,
        });
        assert.equal(asked, 1);
        assert.equal(some.downloaded, 1);
        assert.equal(some.notStored, 1);
    });

    it("reads the account's media.store policy when no store is given", async () => {
        const ownId = "1000000000000000501";
        mkdirSync(getAccountDir(ownId), { recursive: true });
        applyPolicy({
            target: { kind: "account", id: ownId },
            op: "put",
            policy: { media: { store: "none" } },
            actor: "t",
        });
        row({}, [photo("/ok.jpg")]);
        let asked = 0;
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            ownId,
            limit: 10,
            cloud: null,
            fetchImpl: async () => (asked++, new Response(Buffer.from("x"), { status: 200 })),
        });
        assert.equal(asked, 0);
        assert.equal(stats.notStored, 1);
        applyPolicy({
            target: { kind: "account", id: ownId },
            op: "put",
            policy: { media: { store: "all" } },
            actor: "t",
        });
        const after = await downloadSyncedMedia({ accountDir: dir, ownId, limit: 10, cloud: null });
        assert.equal(after.downloaded, 1);
    });
});

describe("downloadSyncedMedia — a photo's addresses and its HD copy", () => {
    const run = (o = {}) => downloadSyncedMedia({ accountDir: dir, limit: 10, cloud: null, ...o });
    const saved = (id) => getMessages("t1").find((m) => m.msgId === id).localPath;
    const HD = { hdUrl: "/jpg/9/abc.jpg", params: { convertible: "jxl" } };
    /** A photo message with these addresses on the test server. */
    const picture = (url, { hdUrl, ...rest } = {}) =>
        row({}, [photo(url, { ...(hdUrl && { hdUrl: `${base}${hdUrl}` }), ...rest })]);

    it("a dead address does not stop the photo's other ones, and is not asked again", async () => {
        const old = { timestamp: T0 - 7_200_000 };
        const id = row(old, [photo("/gone/standard.jpg", { hdUrl: `${base}/ok.jpg` })]);
        const twin = row(old, [photo("/gone/jxl/a.jxl", { hdUrl: `${base}/jpg/9/abc.jpg` })]);
        assert.equal((await run()).downloaded, 2);
        assert.deepEqual(plainOf(saved(id), dir), PHOTO_BYTES);
        assert.ok(saved(twin));
        assert.equal(hits["/gone/standard.jpg"], 1);
        assert.equal(existsSync(hdCopyOf(saved(id))), false, "one copy unless both are asked for");
    });

    it("both: the standard picture as a JPEG, the HD one as JPEG XL beside it", async () => {
        const id = picture("/jpg/9/standard.jpg", HD);
        const same = picture("/jxl/9/abc.jxl?jxlstatus=1", { ...HD, hdUrl: "/jxl/9/abc.jxl?jxlstatus=1" });
        const stats = await run({ photosBoth: true });
        assert.deepEqual([stats.downloaded, stats.hdSaved, stats.hdMissed], [2, 2, 0]);
        for (const m of [id, same]) {
            assert.deepEqual(plainOf(saved(m), dir, m), PHOTO_BYTES);
            const hd = hdCopyOf(saved(m));
            assert.deepEqual(plainOf(hd, dir, m), JXL_BYTES);
            assert.equal(readMediaHeader(hd).meta.hd, true);
            assert.match(mediaInfo(hd).name, /_photo\.jxl$/);
        }
        assert.equal(stats.bytes, 2 * (PHOTO_BYTES.length + JXL_BYTES.length));
        assert.equal((await run({ photosBoth: true })).considered, 0, "a saved photo is not fetched again");
    });

    it("both: one picture without an HD address or without a second form is kept once", async () => {
        picture("/jpg/9/standard.jpg", { params: { convertible: "jxl" } });
        picture("/jpg/9/abc.jpg", { hdUrl: "/jpg/9/abc.jpg" });
        const stats = await run({ photosBoth: true });
        assert.deepEqual([stats.downloaded, stats.hdSaved, stats.hdMissed], [2, 0, 0]);
    });

    it("both: an HD picture that is gone or too large leaves the photo saved", async () => {
        const gone = picture("/jpg/9/standard.jpg", { hdUrl: "/gone/hd.jpg" });
        const large = picture("/jpg/9/standard.jpg", { ...HD, params: { convertible: "jxl", hdSize: 5000 } });
        const stats = await run({ photosBoth: true, maxBytes: 1000 });
        assert.deepEqual([stats.downloaded, stats.failed, stats.hdSaved, stats.hdMissed], [2, 0, 0, 1]);
        for (const m of [gone, large]) assert.equal(existsSync(hdCopyOf(saved(m))), false);
    });

    it("both copies go when the media is pruned", async () => {
        const id = picture("/jpg/9/standard.jpg", HD);
        await run({ photosBoth: true });
        const main = saved(id);
        const stats = await pruneDownloadedMedia({ all: true });
        assert.equal(stats.bytes, PHOTO_BYTES.length + JXL_BYTES.length);
        assert.deepEqual([main, hdCopyOf(main)].map(existsSync), [false, false]);
    });
});

describe("downloadSyncedMedia — media.onOpen (videos and large files wait until opened)", () => {
    const onOpen = { threads: new Set(["t1"]), maxBytes: 1000 };

    it("leaves them pending, never lets them use up a small limit, and fetches one by its message id", async () => {
        const video = row({ type: "video", timestamp: T0 + 9 }, [{ kind: "video", url: `${base}/ok.jpg` }]);
        row({ type: "file", timestamp: T0 + 8 }, [{ kind: "file", url: `${base}/ok.jpg`, size: 5000 }]);
        const small = row({}, [photo("/ok.jpg")]);
        const run = await downloadSyncedMedia({ accountDir: dir, limit: 1, onOpen, cloud: null });
        assert.deepEqual([run.downloaded, run.waiting], [1, 2]);
        const saved = (id) => getMessages("t1").find((m) => m.msgId === id).localPath;
        assert.ok(saved(small));
        assert.equal(saved(video) ?? null, null);
        assert.equal(countPendingAttachments(), 2, "still pending, not marked gone");
        const opened = await downloadSyncedMedia({ accountDir: dir, msgIds: [video], limit: 1, onOpen, cloud: null });
        assert.equal(opened.downloaded, 1);
        assert.ok(saved(video));
    });

    it("another conversation is fetched as before", async () => {
        row({ type: "video" }, [{ kind: "video", url: `${base}/ok.jpg` }]);
        const run = await downloadSyncedMedia({
            accountDir: dir,
            onOpen: { ...onOpen, threads: new Set(["t2"]) },
            cloud: null,
        });
        assert.deepEqual([run.downloaded, run.waiting], [1, 0]);
    });
});

describe("downloadSyncedMedia — maxFiles", () => {
    it("downloads at most that many and counts the rest as deferred, still pending for the next run", async () => {
        for (let i = 0; i < 5; i++) row({}, [photo("/ok.jpg")]);
        const first = await downloadSyncedMedia({ accountDir: dir, limit: 50, maxFiles: 2 });
        assert.equal(first.downloaded, 2);
        assert.equal(first.considered, 2);
        assert.equal(first.deferred, 3);

        // Nothing was marked done for what was left out: the next run takes it.
        const second = await downloadSyncedMedia({ accountDir: dir, limit: 50, maxFiles: 2 });
        assert.equal(second.downloaded, 2);
        assert.equal(second.deferred, 1);
        const third = await downloadSyncedMedia({ accountDir: dir, limit: 50, maxFiles: 2 });
        assert.equal(third.downloaded, 1);
        assert.equal(third.deferred, 0);
    });

    it("is no cap at all when unset or larger than what is pending", async () => {
        for (let i = 0; i < 3; i++) row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 50, maxFiles: 10 });
        assert.equal(stats.downloaded, 3);
        assert.equal(stats.deferred, 0);
        const none = await downloadSyncedMedia({ accountDir: dir, limit: 50 });
        assert.equal(none.deferred, 0);
    });
});

describe("downloadSyncedMedia — expiry", () => {
    it("treats a 200 JSON error body as expired, not as a file", async () => {
        row({}, [photo("/expired.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(stats.downloaded, 0, "an error body must not be written as media");
        assert.equal(stats.expired, 1);
        assert.equal(stats.failed, 1);
    });

    it("asks once for an expired link and moves on: no renewal call, no second request", async () => {
        // A per-download renewal answered "invalid parameters" every time, and
        // with no deadline of its own one hung call held its worker forever.
        row({}, [photo("/expired.jpg")]);
        row({}, [photo("/gone.jpg")]);
        let other = 0;
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            api: {
                getContext: () => ({ userAgent: "Test-UA/1.0", options: {} }),
                // Anything that reached for the session's request machinery would land here.
                get zpwServiceMap() {
                    other++;
                    return { file: ["http://127.0.0.1:9"] };
                },
            },
        });
        assert.equal(stats.expired, 2);
        assert.equal(stats.failed, 2);
        assert.equal(stats.attempted, 2);
        assert.equal(stats.renewed, 0);
        assert.equal(hits["/expired.jpg"], 1);
        assert.equal(hits["/gone.jpg"], 1);
        assert.equal(other, 0, "no renewal endpoint is consulted");
        assert.deepEqual(stats.reasons, { "lapsed-signature": 1, "not-found": 1 });
    });

    it("counts a gone file that the local zCloud index lists as cloud-backed, and one it does not list as not", async () => {
        row({ msgId: "m-in-cloud" }, [photo("/expired.jpg")]);
        row({ msgId: "m-not-in-cloud" }, [photo("/expired.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            cloudLookup: (msgId) => ({ found: msgId === "m-in-cloud" }),
        });
        assert.equal(stats.expired, 2);
        assert.equal(stats.failed, 2);
        assert.equal(stats.cloudBacked, 1, "only the one the index lists");
    });

    it("asks the index with the queue key of the message, which is how most of its entries can be found", async () => {
        // The queue's global message id is "0" for most entries; only cliMsgId_conversation_sender finds them.
        row({ msgId: "m-zero" }, [photo("/expired.jpg")]);
        let asked;
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            cloudLookup: (msgId, zKey) => {
                asked = { msgId, zKey };
                return { found: zKey === "999_t1_u1" };
            },
        });
        assert.deepEqual(asked, { msgId: "m-zero", zKey: "999_t1_u1" });
        assert.equal(stats.cloudBacked, 1);
    });

    it("counts only files that are gone: a refusal the index also lists is a different problem", async () => {
        row({ msgId: "m-refused" }, [photo("/servererr.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            backoffBaseMs: 0,
            cloudLookup: () => ({ found: true }),
        });
        assert.equal(stats.expired, 0, "a 503 is not a gone file");
        assert.equal(stats.cloudBacked, 0);
    });

    it("takes a lookup that cannot run for no verdict, not for a failure of the download pass", async () => {
        row({ msgId: "m1" }, [photo("/expired.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            cloudLookup: () => {
                throw new Error("no database open");
            },
        });
        assert.equal(stats.expired, 1);
        assert.equal(stats.cloudBacked, 0);
    });

    it("counts a 404 as expired", async () => {
        row({}, [photo("/gone.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(stats.expired, 1);
        assert.equal(stats.downloaded, 0);
    });

    it("rejects an empty body", async () => {
        row({}, [photo("/empty.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(stats.downloaded, 0);
        assert.equal(stats.failed, 1);
    });

    it("records a bounded list of failures", async () => {
        for (let i = 0; i < 30; i++) row({}, [photo(`/gone.jpg?n=${i}`)]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 50, backoffBaseMs: 0 });
        assert.equal(stats.failed, 30);
        assert.ok(stats.failures.length <= 20, "failure list should stay bounded");
    });
});

describe("downloadSyncedMedia — filtering", () => {
    it("honours the kind filter", async () => {
        row({}, [photo("/ok.jpg")]);
        row({}, [{ kind: "file", url: `${base}/doc.pdf` }]);
        const stats = await downloadSyncedMedia({ accountDir: dir, kinds: ["file"] });
        assert.equal(stats.considered, 1);
        assert.equal(stats.downloaded, 1);
    });

    it("skips attachments over maxBytes", async () => {
        row({}, [photo("/ok.jpg", { size: 50_000_000 })]);
        const stats = await downloadSyncedMedia({ accountDir: dir, maxBytes: 1_000_000 });
        assert.equal(stats.considered, 0);
    });

    it("restricts to one thread", async () => {
        upsertThread({ threadId: "t2", type: "dm", name: "Someone", lastUpdate: 1 });
        row({}, [photo("/ok.jpg")]);
        row({ threadId: "t2" }, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, threadId: "t2" });
        assert.equal(stats.considered, 1);
    });

    it("fetches a message asked for by id, however many newer ones are pending (zalo_view_media)", async () => {
        // The old view_media scan took the thread's 50 newest pending rows: an older message never downloaded.
        const old = row({ timestamp: T0 - 600_000 }, [photo("/ok.jpg")]);
        for (let i = 0; i < 60; i++) row({ timestamp: T0 + i }, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, threadId: "t1", msgIds: [old], limit: 1 });
        assert.equal(stats.considered, 1);
        assert.equal(stats.downloaded, 1);
        assert.ok(getMessages("t1", 100).find((m) => m.msgId === old).localPath, "the asked message has its file");
        assert.equal((await downloadSyncedMedia({ accountDir: dir, msgIds: [], dryRun: true })).considered, 0);
    });

    it("honours a time window", async () => {
        row({ timestamp: T0 - 600_000 }, [photo("/ok.jpg")]);
        row({ timestamp: T0 }, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, since: T0 - 300_000 });
        assert.equal(stats.considered, 1);
    });

    it("skips stickers, which have no URL: only the byte-bearing kinds are downloadable", async () => {
        for (const k of ["photo", "video", "file", "gif"]) assert.ok(DOWNLOADABLE_KINDS.has(k), k);
        assert.ok(!DOWNLOADABLE_KINDS.has("sticker"));
        assert.ok(!DOWNLOADABLE_KINDS.has("meta"));
        row({ type: "sticker", has_attachment: false }, [{ kind: "sticker", catId: 1, stickerId: 2 }]);
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(stats.considered, 0);
    });

    it("leaves thumbnails alone unless asked", async () => {
        row({}, [{ kind: "photo", url: `${base}/ok.jpg`, thumbUrl: `${base}/thumb.jpg` }]);
        const without = await downloadSyncedMedia({ accountDir: dir, dryRun: true });
        assert.equal(without.considered, 1);
        const withThumbs = await downloadSyncedMedia({ accountDir: dir, thumbs: true, dryRun: true });
        assert.equal(withThumbs.considered, 2);
    });

    it("dry run writes nothing", async () => {
        row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, dryRun: true });
        assert.equal(stats.considered, 1);
        assert.equal(stats.downloaded, 0);
        assert.equal(hits["/ok.jpg"], undefined, "dry run must not hit the network");
        assert.ok(!existsSync(join(dir, "media")));
    });
});

describe("downloadSyncedMedia — robustness", () => {
    it("ignores rows whose raw_data is unparseable", async () => {
        insertMessage({
            msgId: "bad",
            threadId: "t1",
            senderId: "u1",
            senderName: "",
            text: "x",
            timestamp: 1,
            type: "photo",
            has_attachment: true,
            raw_data: "{not json",
        });
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.equal(stats.considered, 0);
    });

    it("reports nothing to do on an empty database", async () => {
        const stats = await downloadSyncedMedia({ accountDir: dir });
        assert.deepEqual([stats.considered, stats.downloaded, stats.failed], [0, 0, 0]);
    });

    it("countPendingAttachments tracks what is left", async () => {
        row({}, [photo("/ok.jpg")]);
        row({}, [photo("/gone.jpg")]);
        assert.equal(countPendingAttachments(), 2);
        await downloadSyncedMedia({ accountDir: dir });
        assert.equal(countPendingAttachments(), 1, "only the successful one should clear");
    });
});

describe("sanitize", () => {
    // Built with fromCharCode so no escape sequence appears in this source:
    // written literally, the formatter rewrites them to raw control bytes.
    const BS = String.fromCharCode(92);
    const NUL = String.fromCharCode(0);
    const US = String.fromCharCode(31);

    it("replaces what is illegal, keeps what is readable, never returns an empty name, caps the length", () => {
        // [what, input, expected]
        const ROWS = [
            ["replaces every character illegal in a filename", "a/b" + BS + 'c:d*e?f"g<h>i|j', "a_b_c_d_e_f_g_h_i_j"],
            ["strips control characters", "a" + NUL + "b" + US + "c", "a_b_c"],
            // Over-aggressive sanitizing turns readable thread names into mush.
            ["leaves ordinary punctuation and spacing alone", "Team Chat - Q4 (2026)", "Team Chat - Q4 (2026)"],
            ["keeps non-ASCII names intact", "Nhóm Kế Toán", "Nhóm Kế Toán"],
            ...["", "   ", null, undefined].map((v) => [
                `never returns an empty name: ${JSON.stringify(v)}`,
                v,
                "unknown",
            ]),
        ];
        checkTableSync(
            ROWS,
            ([what]) => what,
            ([, input, expected]) => assert.equal(sanitize(input), expected),
        );
        assert.equal(sanitize("x".repeat(300)).length, 80, "caps the length");
    });
});

describe("getLinkMessages", () => {
    const link = (url, over = {}) => ({ kind: "link", url, ...over });

    it("returns the links a sync recorded", () => {
        row({}, [link("https://example.com/a", { title: "A", description: "D" })]);
        row({}, [link("https://example.com/b", { title: "B" })]);
        const links = getLinkMessages();
        assert.equal(links.length, 2);
        assert.ok(links.every((l) => l.url.startsWith("https://example.com/")));
        assert.equal(links.find((l) => l.title === "A").description, "D");
    });

    it("ignores media and cards", () => {
        // A card and a photo both carry a URL; neither belongs in the link list.
        row({}, [photo("/ok.jpg")]);
        row({}, [{ kind: "card", url: "https://zalo.me/notification" }]);
        row({}, [link("https://example.com/real")]);
        const links = getLinkMessages();
        assert.equal(links.length, 1);
        assert.equal(links[0].url, "https://example.com/real");
    });

    it("returns one row per link when a message carries several", () => {
        row({}, [link("https://example.com/1"), link("https://example.com/2")]);
        assert.equal(getLinkMessages().length, 2);
    });

    it("filters by thread", () => {
        upsertThread({ threadId: "t2", type: "dm", name: "Other", lastUpdate: 1 });
        row({}, [link("https://example.com/a")]);
        row({ threadId: "t2" }, [link("https://example.com/b")]);
        assert.equal(getLinkMessages({ threadId: "t2" }).length, 1);
        assert.equal(getLinkMessages({ threadId: "t2" })[0].url, "https://example.com/b");
    });

    it("is newest first and honours the limit", () => {
        row({ timestamp: 1000 }, [link("https://example.com/old")]);
        row({ timestamp: 2000 }, [link("https://example.com/new")]);
        const links = getLinkMessages({ limit: 1 });
        assert.equal(links.length, 1);
        assert.equal(links[0].url, "https://example.com/new");
    });

    it("survives rows whose raw_data is not sync-shaped", () => {
        insertMessage({
            msgId: "legacy",
            threadId: "t1",
            senderId: "u1",
            senderName: "",
            text: "x",
            timestamp: 1,
            type: "text",
            raw_data: '{"data":{"content":"plain"}}',
        });
        row({}, [link("https://example.com/a")]);
        assert.equal(getLinkMessages().length, 1);
    });
});

describe("conversation-round fields on threads", () => {
    it("stores respondedByMe, lastGlobalId and lastClientId", () => {
        // These come only from the cmd 590 conversation round; the message
        // rounds never repeat them, so losing them loses them for good.
        upsertThread({
            threadId: "c1",
            type: "dm",
            name: "Peer",
            lastUpdate: 5,
            respondedByMe: true,
            lastGlobalId: "999888777",
            lastClientId: "111222333",
        });
        const t = getRecentThreads(50).find((x) => x.threadId === "c1");
        assert.equal(t.respondedByMe, 1);
        assert.equal(t.lastGlobalId, "999888777");
        assert.equal(t.lastClientId, "111222333");
    });

    it("records respondedByMe false as 0, not as unknown", () => {
        upsertThread({ threadId: "c2", type: "dm", name: "", lastUpdate: 1, respondedByMe: false });
        assert.equal(getRecentThreads(50).find((x) => x.threadId === "c2").respondedByMe, 0);
    });

    it("a later listener write does not erase them", () => {
        // listen.js calls upsertThread without these fields on every message.
        upsertThread({ threadId: "c3", type: "dm", name: "X", lastUpdate: 1, respondedByMe: true, lastGlobalId: "g1" });
        upsertThread({ threadId: "c3", type: "dm", name: "X", lastUpdate: 2 });
        const t = getRecentThreads(50).find((x) => x.threadId === "c3");
        assert.equal(t.respondedByMe, 1, "a listener write must not clear conversation-round state");
        assert.equal(t.lastGlobalId, "g1");
        assert.equal(t.lastUpdate, 2, "but it must still advance lastUpdate");
    });

    it("leaves them null when nothing has ever supplied them", () => {
        upsertThread({ threadId: "c4", type: "dm", name: "", lastUpdate: 1 });
        const t = getRecentThreads(50).find((x) => x.threadId === "c4");
        assert.equal(t.respondedByMe, null);
        assert.equal(t.lastGlobalId, null);
    });
});

describe("one broken download must not abort the run", () => {
    it("survives a body that dies mid-read", async () => {
        // Regression: res.arrayBuffer() sat outside the try/catch, so a single
        // dropped body took down a 9,850-file download after 100 files.
        row({}, [photo("/truncated.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(stats.failed, 1);
        assert.equal(stats.downloaded, 0);
        assert.match(stats.failures[0].reason, /network/);
    });

    it("keeps downloading the rest after one broken body", async () => {
        row({}, [photo("/truncated.jpg")]);
        for (let i = 0; i < 5; i++) row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 50, concurrency: 2, backoffBaseMs: 0 });
        assert.equal(stats.downloaded, 5, "the five good files must still land");
        assert.equal(stats.failed, 1);
    });

    it("keeps going when writing to disk throws", async () => {
        // A path that cannot be created must fail one job, not the run.
        row({}, [photo("/ok.jpg")]);
        row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            threadNames: new Map([["t1", { name: "ok", type: "group" }]]),
        });
        assert.equal(stats.downloaded + stats.failed, 2);
    });
});

describe("a stalled connection must not block the run forever", () => {
    it("times out a server that sends headers then goes silent", async () => {
        // fetch() has no built-in timeout. Without an explicit signal a hung
        // request blocks its worker indefinitely; four of them froze a real
        // 9,713-file download at 225 with the process still alive.
        row({}, [photo("/hang.jpg")]);
        const t0 = Date.now();
        const stats = await downloadSyncedMedia({ accountDir: dir, timeoutMs: 700, backoffBaseMs: 0 });
        assert.equal(stats.downloaded, 0);
        assert.equal(stats.failed, 1);
        assert.match(stats.failures[0].reason, /timed out/);
        assert.ok(Date.now() - t0 < 8000, "must give up promptly, not hang");
        // And without timeoutMs, the default deadline is a sane one.
        assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 0 && DEFAULT_REQUEST_TIMEOUT_MS <= 120000);
    });

    it("keeps draining the queue past a hung request", async () => {
        row({}, [photo("/hang.jpg")]);
        for (let i = 0; i < 4; i++) row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 2,
            timeoutMs: 700,
            backoffBaseMs: 0,
        });
        assert.equal(stats.downloaded, 4, "the healthy files must still arrive");
        assert.equal(stats.failed, 1);
    });

    it("cannot stall every worker at once", async () => {
        // With concurrency 2 and three hung URLs, a missing timeout means the
        // run never returns at all.
        for (let i = 0; i < 3; i++) row({}, [photo("/hang.jpg")]);
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 2,
            timeoutMs: 700,
            backoffBaseMs: 0,
        });
        assert.equal(stats.failed, 3);
    });
});

describe("every wait is bounded, and the run keeps going", () => {
    /** A server that accepts the connection and never answers a byte: no status line, no headers. */
    let silent;
    let silentBase;
    before(async () => {
        const held = new Set();
        silent = createTcpServer((sock) => {
            held.add(sock);
            sock.on("error", () => {});
            sock.on("close", () => held.delete(sock));
        });
        silent.held = held;
        await new Promise((r) => silent.listen(0, "127.0.0.1", r));
        silentBase = `http://127.0.0.1:${silent.address().port}`;
    });
    after(async () => {
        for (const sock of silent.held) sock.destroy();
        await new Promise((r) => silent.close(r));
    });
    const mute = (name) => ({ kind: "photo", url: `${silentBase}/${name}.jpg` });

    it("times out a server that accepts the connection and never sends headers, and keeps going", async () => {
        row({}, [mute("a")]);
        for (let i = 0; i < 3; i++) row({}, [photo("/ok.jpg")]);
        const t0 = Date.now();
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 1,
            timeoutMs: 500,
            backoffBaseMs: 0,
        });
        // Red if the wait for headers is unbounded: the run never returns and the test times out.
        assert.equal(stats.downloaded, 3);
        assert.equal(stats.failed, 1);
        assert.equal(stats.attempted, 4);
        assert.deepEqual(stats.reasons, { timeout: 1 });
        assert.equal(stats.unknown, 1, "no answer is not evidence of throttling");
        assert.ok(Date.now() - t0 < 8000, "gave up within the deadline");
        assert.equal(countPendingAttachments(), 1, "the timed-out file stays pending for the next run");
    });

    it("times out headers-then-silence and counts it as a timeout", async () => {
        row({}, [photo("/hang.jpg")]);
        row({}, [photo("/ok.jpg")]);
        const stats = await downloadSyncedMedia({ accountDir: dir, limit: 50, timeoutMs: 500, backoffBaseMs: 0 });
        assert.equal(stats.downloaded, 1);
        assert.equal(stats.failed, 1);
        assert.equal(stats.reasons.timeout, 1);
        assert.match(stats.failures[0].reason, /timed out after 500ms/);
    });

    it("still returns on time when the fetch underneath ignores its abort signal", async () => {
        // The deadline cannot depend on every transport honoring `signal`: one
        // that does not (a proxy layer, a wrapper) used to hold its worker forever.
        for (let i = 0; i < 3; i++) row({}, [photo("/x.jpg")]);
        const t0 = Date.now();
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 2,
            timeoutMs: 300,
            backoffBaseMs: 0,
            fetchImpl: () => new Promise(() => {}),
        });
        assert.equal(stats.failed, 3);
        assert.equal(stats.reasons.timeout, 3);
        assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
    });

    it("reports progress per file attempted, even when every file fails", async () => {
        for (let i = 0; i < 4; i++) row({}, [photo(`/gone.jpg?n=${i}`)]);
        const seen = [];
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            onProgress: (p) => p.phase === "attempted" && seen.push(p),
        });
        // Red if progress comes only from saved files: a run of dead links then looks frozen.
        assert.equal(stats.downloaded, 0);
        assert.deepEqual(
            seen.map((p) => p.attempted),
            [1, 2, 3, 4],
        );
        assert.equal(seen.at(-1).failed, 4);
        assert.equal(seen.at(-1).total, 4);
    });

    it("stops promptly on abort, mid-request, and leaves what was not saved pending", async () => {
        row({ timestamp: T0 + 3 }, [photo("/ok.jpg")]);
        for (let i = 0; i < 5; i++) row({ timestamp: T0 - i }, [mute(`s${i}`)]);
        const ctl = new AbortController();
        const t0 = Date.now();
        const run = downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 2,
            timeoutMs: 60000,
            backoffBaseMs: 0,
            signal: ctl.signal,
            onProgress: (p) => {
                // Once the healthy file is in, the workers sit on the silent server: stop then.
                if (p.phase === "saved") setTimeout(() => ctl.abort(), 200);
            },
        });
        const stats = await run;
        // Red if the in-flight requests ignore the stop: they would wait out the 60 s deadline.
        assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
        assert.equal(stats.interrupted, true);
        assert.equal(stats.downloaded, 1);
        assert.equal(stats.failed, 0, "a request cut short by the stop is not a failure");
        assert.equal(stats.attempted, 1);
        assert.equal(countPendingAttachments(), 5, "everything not saved is still pending");

        // The next run resumes from exactly there.
        const again = await downloadSyncedMedia({ accountDir: dir, limit: 50, timeoutMs: 300, backoffBaseMs: 0 });
        assert.equal(again.considered, 5);
        assert.equal(again.attempted, 5);
    });

    it("wakes from a backoff when stopped, instead of sleeping it out", async () => {
        for (let i = 0; i < 3; i++) row({}, [photo("/ratelimit.jpg")]);
        const ctl = new AbortController();
        const t0 = Date.now();
        const stats = await downloadSyncedMedia({
            accountDir: dir,
            limit: 50,
            concurrency: 1,
            backoffBaseMs: 20000,
            signal: ctl.signal,
            onProgress: (p) => p.phase === "throttled" && setTimeout(() => ctl.abort(), 50),
        });
        assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
        assert.equal(stats.interrupted, true);
        assert.equal(stats.attempted, 1);
        assert.equal(countPendingAttachments(), 3);
    });

    it("an already-aborted signal starts nothing", async () => {
        row({}, [photo("/ok.jpg")]);
        const ctl = new AbortController();
        ctl.abort();
        const stats = await downloadSyncedMedia({ accountDir: dir, signal: ctl.signal });
        assert.equal(hits["/ok.jpg"], undefined);
        assert.equal(stats.interrupted, true);
        assert.equal(stats.attempted, 0);
    });
});

describe("a link answered 404/410 is remembered and not asked again", () => {
    const run = (extra = {}) => downloadSyncedMedia({ accountDir: dir, limit: 50, backoffBaseMs: 0, ...extra });

    it("records a 404 and a 410, then skips both on the next run without a request", async () => {
        row({ msgId: "m404" }, [photo("/gone.jpg")]);
        row({ msgId: "m410" }, [photo("/gone410.jpg")]);
        const first = await run();
        assert.equal(first.expired, 2);
        assert.equal(first.dead, 0);

        const second = await run();
        // Red if the list is not consulted: each link would be asked for a second time.
        assert.equal(hits["/gone.jpg"], 1);
        assert.equal(hits["/gone410.jpg"], 1);
        assert.equal(second.dead, 2);
        assert.equal(second.failed, 0, "a known-dead skip is not a failure");
        assert.equal(second.expired, 0);
        assert.equal(second.attempted, 2, "but it is a file finished, for progress");
        assert.deepEqual(second.reasons, { dead: 2 });
        assert.equal(countPendingAttachments(), 2, "the rows themselves stay as they are");
    });

    it("a 404 on a message just sent is not remembered: the CDN may not have the file yet", async () => {
        row({ msgId: "m-fresh", timestamp: Date.now() }, [photo("/gone.jpg")]);
        await run();
        const again = await run();
        // Red if the first 404 is final: the picture could then never be opened again.
        assert.equal(again.dead, 0);
        assert.equal(hits["/gone.jpg"], 2);
    });

    it("a 404 on a message with no usable time is remembered, as on an old one", async () => {
        const times = { none: null, text: "no time", ahead: Date.now() + 86400_000 };
        for (const [name, timestamp] of Object.entries(times)) {
            row({ msgId: `m-${name}`, timestamp }, [photo(`/gone.jpg?${name}`)]);
        }
        const first = await run();
        assert.equal(first.expired, 3);
        const again = await run();
        // Red if the age is only compared: "no time" gives NaN and a time ahead a negative age, so neither is ever old.
        assert.equal(again.dead, 3);
        assert.equal(again.expired, 0);
    });

    it("remembers nothing else: a lapsed-signature body, a 5xx, a 403 and a timeout are asked again", async () => {
        row({}, [photo("/expired.jpg")]);
        row({}, [photo("/servererr.jpg")]);
        row({}, [photo("/forbidden.jpg")]);
        row({}, [photo("/hang.jpg")]);
        await run({ timeoutMs: 300 });
        const again = await run({ timeoutMs: 300 });
        assert.equal(again.dead, 0);
        for (const path of ["/expired.jpg", "/servererr.jpg", "/forbidden.jpg", "/hang.jpg"]) {
            assert.equal(hits[path], 2, `${path} was not asked again`);
        }
    });

    it("tries a new link for the same message normally: the memory is keyed by link, not message", async () => {
        row({ msgId: "m-relinked" }, [photo("/gone.jpg")]);
        await run();
        // A later sync hands out a fresh link for the same message.
        row({ msgId: "m-relinked" }, [photo("/ok.jpg")]);
        const stats = await run();
        assert.equal(stats.dead, 0);
        assert.equal(stats.downloaded, 1);
        assert.equal(hits["/ok.jpg"], 1);
        assert.equal(countPendingAttachments(), 0);
    });

    it("retryDead asks again for every remembered link", async () => {
        row({}, [photo("/gone.jpg")]);
        await run();
        const again = await run({ retryDead: true });
        assert.equal(hits["/gone.jpg"], 2);
        assert.equal(again.dead, 0);
        assert.equal(again.expired, 1);
        // And the list still holds it afterwards.
        const later = await run();
        assert.equal(later.dead, 1);
        assert.equal(hits["/gone.jpg"], 2);
    });

    it("keeps the list sealed in the account's media folder, with no link in it", async () => {
        row({}, [photo("/gone.jpg")]);
        await run();
        const file = join(dir, "media", DEAD_LINKS_FILE);
        assert.equal(fileState(file).state, "sealed");
        const raw = readFileSync(file);
        assert.equal(raw.includes(Buffer.from("gone.jpg")), false, "the link is not in the file");
        assert.equal(raw.includes(Buffer.from("127.0.0.1")), false);
        // What it holds, once opened: the link's hash, and nothing that reads as a link.
        const saved = readSealedJson(file, scopeOfDir(dir), { kind: "media-dead-links", use: "data" });
        assert.deepEqual(saved.keys, [deadLinkKey(`${base}/gone.jpg`)]);
        assert.equal(JSON.stringify(saved).includes("http"), false);
    });

    it("caps the list, dropping the oldest first, and the cap survives a reload", () => {
        const mediaDir = join(dir, "media");
        const scope = scopeOfDir(dir);
        const list = openDeadLinks(mediaDir, scope, { cap: 3 });
        for (const u of ["https://x/1", "https://x/2", "https://x/3", "https://x/4"]) list.add(u);
        list.flush();
        assert.equal(list.size, 3);
        assert.equal(list.has("https://x/1"), false, "the oldest went");
        assert.equal(list.has("https://x/4"), true);

        const reopened = openDeadLinks(mediaDir, scope, { cap: 3 });
        assert.deepEqual(
            ["https://x/1", "https://x/2", "https://x/3", "https://x/4"].map((u) => reopened.has(u)),
            [false, true, true, true],
        );
        reopened.add("https://x/5");
        reopened.flush();
        assert.equal(openDeadLinks(mediaDir, scope, { cap: 3 }).has("https://x/2"), false);
    });

    it("an unreadable list starts empty instead of failing the run", async () => {
        const mediaDir = join(dir, "media");
        mkdirSync(mediaDir, { recursive: true });
        writeFileSync(join(mediaDir, DEAD_LINKS_FILE), "not a sealed file");
        row({}, [photo("/ok.jpg")]);
        const stats = await run();
        assert.equal(stats.downloaded, 1);
    });
});

describe("expiry vs throttling — the difference is not cosmetic", () => {
    // A run once reported 4,894 "expired" links; a single request minutes later
    // pulled one of them down as a 25 MB video. Calling throttling "expired"
    // tells someone their photos are gone when they are sitting on the CDN.
    const only = async (route, extra = {}) => {
        row({}, [photo(route)]);
        return downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0, ...extra });
    };

    it("tells expiry, throttling and unknown apart, for every status and body", async () => {
        // [answer, route, the counts it must produce]
        const ROWS = [
            ["404 means gone", "/gone.jpg", { expired: 1, throttled: 0 }],
            // 403 must not be called expiry.
            [
                "403 is NOT treated as gone — Zalo returns it under load too",
                "/forbidden.jpg",
                { expired: 0, unknown: 1 },
            ],
            ["429 is throttling", "/ratelimit.jpg", { expired: 0, throttled: 1 }],
            ["5xx is throttling, not expiry", "/servererr.jpg", { expired: 0, throttled: 1 }],
            ["a documented lapsed-signature body is expiry", "/expired.jpg", { expired: 1 }],
            // err_code alone could be a rate-limit notice, and it does not say rate limiting either.
            ["a bare err_code is too vague to call expiry", "/vagueerr.jpg", { expired: 0, unknown: 1 }],
            // A short body saying 'Too Many Requests' is an error page.
            ["a 200 that explains itself in HTML is still throttling", "/htmlbusy.jpg", { expired: 0, throttled: 1 }],
            // No response is not evidence of rate limiting.
            ["a dropped connection is never expiry", "/truncated.jpg", { expired: 0, unknown: 1 }],
        ];
        await checkTable(
            ROWS,
            ([answer]) => answer,
            async ([, route, want]) => {
                freshAccount();
                const s = await only(route);
                assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, s[k]])), want);
            },
        );
    });

    it("gives up once throttling is sustained, instead of burning the queue", async () => {
        // The failing run marked 9,455 attachments failed while being throttled.
        for (let i = 0; i < THROTTLE_GIVE_UP + 20; i++) row({}, [photo("/ratelimit.jpg")]);
        const s = await downloadSyncedMedia({
            accountDir: dir,
            limit: 200,
            concurrency: 1,
            backoffBaseMs: 0,
        });
        assert.equal(s.abortedEarly, true, "a sustained throttle must stop the run");
        assert.ok(s.throttled <= THROTTLE_GIVE_UP + 5, `stopped after ${s.throttled}, expected ~${THROTTLE_GIVE_UP}`);
        assert.ok(s.considered > s.throttled, "it should not have attempted the whole queue");
    });

    it("a success resets the throttle streak", async () => {
        row({}, [photo("/ratelimit.jpg")]);
        for (let i = 0; i < 5; i++) row({}, [photo("/ok.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, limit: 50, concurrency: 1, backoffBaseMs: 0 });
        assert.equal(s.abortedEarly, false);
        assert.equal(s.downloaded, 5);
    });
});

describe("a text attachment is a file, not an error", () => {
    // The body sniff exists to catch Zalo's 200-plus-JSON expiry envelope, but
    // it was entered for any `text/…` response and ended in a catch-all called
    // "throttled". So every .csv/.txt/.md/.log ever fetched was downloaded in
    // full and then thrown away, and the run blamed rate limiting -- which no
    // amount of waiting, and no --concurrency, could ever fix. Measured on a
    // live cache 2026-09-29: two 149-byte data.csv rows stuck across four runs.
    const fileAt = (url, extra = {}) => ({ kind: "file", url: `${base}${url}`, ...extra });

    it("saves a text/csv attachment instead of discarding it", async () => {
        const id = row({ type: "file" }, [fileAt("/data.csv", { fileName: "data.csv", size: CSV_BYTES.length })]);
        const s = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(s.downloaded, 1, "a healthy CSV must not be treated as a failure");
        assert.equal(s.throttled, 0, "and above all must not be reported as rate limiting");
        assert.equal(s.unknown, 0);
        assert.equal(s.bytes, CSV_BYTES.length);

        const saved = getMessages("t1").find((m) => m.msgId === id);
        assert.ok(saved.localPath, "localPath was not recorded");
        assert.deepEqual(plainOf(saved.localPath, dir, saved.msgId), CSV_BYTES, "the bytes on disk must be the CSV");
    });

    it("saves it even with no content-disposition to lean on", async () => {
        row({ type: "file" }, [fileAt("/bare.csv", { fileName: "bare.csv" })]);
        const s = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(s.downloaded, 1, "the body itself is plainly not an error envelope");
        assert.equal(s.throttled + s.unknown, 0);
    });

    it("saves a text/plain attachment", async () => {
        row({ type: "file" }, [fileAt("/notes.txt", { fileName: "notes.txt" })]);
        const s = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(s.downloaded, 1);
        assert.equal(s.throttled + s.unknown, 0);
    });

    it("saves a .json attachment — a payload is not a verdict", async () => {
        row({ type: "file" }, [fileAt("/payload.json", { fileName: "payload.json" })]);
        const s = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(s.downloaded, 1, "JSON without an error field is the file");
        assert.equal(s.expired, 0);
    });

    it("still catches the expiry envelope it was written for", async () => {
        // The whole point of narrowing the sniff is that it must not widen it.
        row({}, [photo("/expired.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
        assert.equal(s.expired, 1, "a lapsed-signature body must still be expiry");
        assert.equal(s.downloaded, 0, "and must never be written to disk as media");
    });
});

describe("the summary reports what was observed, not what it assumes", () => {
    // A 403 was counted as throttling and then announced as "almost certainly
    // rate limiting, not expiry" -- advice to wait and retry forever, when a
    // lapsed signature is renewable only by a fresh mobile sync. The classifier
    // never knew which it was; the summary must not claim to either.
    const only = async (route) => {
        row({}, [photo(route)]);
        return downloadSyncedMedia({ accountDir: dir, backoffBaseMs: 0 });
    };

    it("a 403 is not reported as rate limiting", async () => {
        const s = await only("/forbidden.jpg");
        assert.equal(s.throttled, 0, "nothing in a 403 says the request was rate limited");
        assert.equal(s.unknown, 1);
        assert.equal(describeDownloadReasons(s.reasons, "throttled"), "", "the throttled line must not print");
        assert.equal(describeDownloadReasons(s.reasons, "unknown"), "HTTP 403 ×1");
    });

    it("a 429 still is, and says so by status", async () => {
        const s = await only("/ratelimit.jpg");
        assert.equal(s.throttled, 1);
        assert.equal(s.unknown, 0);
        assert.equal(describeDownloadReasons(s.reasons, "throttled"), "HTTP 429 ×1");
    });

    it("carries the observed status out on each failure", async () => {
        const s = await only("/forbidden.jpg");
        assert.equal(s.failures[0].status, 403, "the summary should not have to infer the status");
        assert.equal(s.failures[0].code, "forbidden");
    });

    it("tallies mixed causes separately instead of merging them", async () => {
        for (let i = 0; i < 3; i++) row({}, [photo("/forbidden.jpg")]);
        for (let i = 0; i < 2; i++) row({}, [photo("/ratelimit.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, limit: 50, concurrency: 1, backoffBaseMs: 0 });
        assert.equal(s.throttled, 2);
        assert.equal(s.unknown, 3);
        assert.equal(describeDownloadReasons(s.reasons, "throttled"), "HTTP 429 ×2");
        assert.equal(describeDownloadReasons(s.reasons, "unknown"), "HTTP 403 ×3");
    });

    it("lists the commonest cause first", async () => {
        for (let i = 0; i < 2; i++) row({}, [photo("/forbidden.jpg")]);
        for (let i = 0; i < 4; i++) row({}, [photo("/truncated.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, limit: 50, concurrency: 1, backoffBaseMs: 0 });
        assert.equal(describeDownloadReasons(s.reasons, "unknown"), "no response at all ×4, HTTP 403 ×2");
    });

    it("every reason code has a verdict and a label", () => {
        for (const [code, spec] of Object.entries(DOWNLOAD_REASONS)) {
            assert.ok(spec.label, `${code} has no label`);
            assert.ok(
                ["expired", "throttled", "unknown", "failed", "dead", "old", "cloud"].includes(spec.verdict),
                `${code} has verdict ${spec.verdict}`,
            );
        }
    });

    it("keeps the retry policy it had — unknown backs off and gives up too", async () => {
        // The split is a reporting change. A 403 storm must still stop the run
        // rather than burn the whole queue against a server that is refusing.
        for (let i = 0; i < THROTTLE_GIVE_UP + 20; i++) row({}, [photo("/forbidden.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, limit: 200, concurrency: 1, backoffBaseMs: 0 });
        assert.equal(s.abortedEarly, true, "an unexplained streak must stop the run, as a throttled one does");
        assert.ok(s.unknown <= THROTTLE_GIVE_UP + 5, `stopped after ${s.unknown}, expected ~${THROTTLE_GIVE_UP}`);
        assert.ok(s.considered > s.unknown, "it should not have attempted the whole queue");
    });
});

describe("what sync.js actually prints about a failed download", () => {
    // The counters above can be right while the sentence built from them is
    // still wrong -- that was the whole bug. Same technique as
    // tests/unit/sync-socket-rules.test.js: read the source and fail the build
    // on a claim the offline suite cannot otherwise reach.
    const SYNC_SRC = readFileSync(join(import.meta.dirname, "..", "..", "src", "commands", "sync.js"), "utf8");
    /** The `warning(...)`/`info(...)` lines inside one `if (stats.<bucket>)` block. */
    const linesFor = (bucket) => {
        const lines = SYNC_SRC.split("\n");
        const out = [];
        for (let i = 0; i < lines.length; i++) {
            if (!new RegExp(`if \\(stats\\.${bucket}\\)`).test(lines[i])) continue;
            for (let j = i; j < lines.length && !/^\s{4}\}/.test(lines[j]); j++) out.push(lines[j]);
        }
        return out.join("\n");
    };

    it("never claims a refusal is 'almost certainly rate limiting'", () => {
        assert.ok(
            !/almost certainly rate limiting/i.test(SYNC_SRC),
            "403 falls in this bucket and the response never says which cause it was",
        );
    });

    it("says nothing about rate limiting in the unexplained bucket", () => {
        const block = linesFor("unknown");
        assert.ok(block, "expected an `if (stats.unknown)` summary block");
        assert.ok(
            !/rate limited|rate limiting/i.test(block.replace(/not necessarily rate limiting/gi, "")),
            `the unknown bucket must not assert rate limiting:\n${block}`,
        );
    });

    it("points the unexplained bucket at a fresh sync, not at waiting", () => {
        const block = linesFor("unknown");
        assert.match(block, /sync --from/, "a lapsed signature is renewable only by a fresh mobile sync");
        assert.match(block, /403/, "the message should name what was actually observed");
    });

    it("keeps the wait-and-lower-concurrency advice for genuine throttling", () => {
        const block = linesFor("throttled");
        assert.match(block, /rate limited/, "429/5xx is the one case where that claim is earned");
        assert.match(block, /--concurrency/);
    });

    it("both buckets are reported, and both are subtracted from 'other reasons'", () => {
        assert.match(
            SYNC_SRC,
            /stats\.failed - stats\.expired - stats\.throttled - stats\.unknown/,
            "an unexplained failure must not also be counted as failing for another reason",
        );
    });
});

describe("pruneDownloadedMedia", () => {
    const DAY = 86400000;
    const NOW = 1_760_000_000_000;

    /** A row whose media is already on disk, aged `daysAgo`. */
    const downloaded = async (daysAgo) => {
        const id = row({ timestamp: NOW - daysAgo * DAY }, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        return id;
    };

    it("deletes media older than the cutoff and reclaims the bytes", async () => {
        await downloaded(40);
        const before = getMessages("t1")[0].localPath;
        assert.ok(existsSync(before));
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        assert.equal(s.deleted, 1);
        assert.ok(s.bytes > 0);
        assert.ok(!existsSync(before), "the file should be gone from disk");
    });

    it("leaves media inside the window alone", async () => {
        await downloaded(5);
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        assert.equal(s.considered, 0);
        assert.equal(s.deleted, 0);
    });

    it("never deletes the message itself", async () => {
        const id = await downloaded(40);
        await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        const still = getMessages("t1").find((m) => m.msgId === id);
        assert.ok(still, "the message row must survive");
        assert.equal(still.text, "[photo]", "and keep its text");
    });

    it("clears localPath but does NOT silently requeue the row", async () => {
        // Clearing localPath alone would put the row straight back in the
        // download queue, so the next sync would re-fetch exactly what was just
        // deleted on purpose. The prune is recorded so that cannot happen.
        const id = await downloaded(40);
        await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        assert.equal(getMessages("t1").find((m) => m.msgId === id).localPath, null);
        assert.equal(countPendingAttachments(), 0, "a pruned row is not pending work");
    });

    it("dry run reports without deleting", async () => {
        await downloaded(40);
        const path = getMessages("t1")[0].localPath;
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW, dryRun: true });
        assert.equal(s.considered, 1);
        assert.equal(s.deleted, 0);
        assert.ok(s.bytes > 0, "a dry run should still size the job");
        assert.ok(existsSync(path), "nothing may be removed on a dry run");
    });

    it("clears a stale pointer when the file is already gone", async () => {
        await downloaded(40);
        const path = getMessages("t1")[0].localPath;
        rmSync(path, { force: true });
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        assert.equal(s.missing, 1);
        assert.equal(getMessages("t1")[0].localPath, null);
    });

    it("can be scoped to one thread", async () => {
        upsertThread({ threadId: "t2", type: "dm", name: "Other", lastUpdate: 1 });
        await downloaded(40);
        row({ threadId: "t2", timestamp: NOW - 40 * DAY }, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW, threadId: "t2" });
        assert.equal(s.deleted, 1, "only the named thread");
    });

    it("refuses a nonsensical window instead of deleting everything", async () => {
        await downloaded(400);
        for (const bad of [0, -1, NaN, undefined, "x"]) {
            const s = await pruneDownloadedMedia({ olderThanDays: bad, now: NOW });
            assert.equal(s.deleted, 0, `olderThanDays=${String(bad)} must delete nothing`);
        }
    });
});

describe("pruning is a decision, not a gap to refill", () => {
    const DAY = 86400000;
    const NOW = 1_760_000_000_000;

    const downloadedThenPruned = async () => {
        row({ timestamp: NOW - 40 * DAY }, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
    };

    it("does not re-download pruned media on a later run", async () => {
        // Prune clears localPath to requeue the row, so without a marker the
        // very next sync silently undoes the cleanup.
        await downloadedThenPruned();
        const again = await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        assert.equal(again.considered, 0, "a pruned attachment must stay pruned");
        assert.equal(again.downloaded, 0);
    });

    it("excludes pruned media from the pending count", async () => {
        await downloadedThenPruned();
        assert.equal(countPendingAttachments(), 0, "pruned media is not 'pending'");
    });

    it("re-fetches only when explicitly asked", async () => {
        await downloadedThenPruned();
        const back = await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50, includePruned: true });
        assert.equal(back.downloaded, 1, "--include-pruned should bring it back");
    });

    it("clears the marker once the file is downloaded again", async () => {
        await downloadedThenPruned();
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50, includePruned: true });
        // The file is back, so the earlier removal no longer applies: an
        // ordinary run must now treat it like any other downloaded row.
        const after = await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        assert.equal(after.considered, 0, "already downloaded, nothing to do");
        assert.ok(getMessages("t1")[0].localPath, "and it has a path again");
    });

    it("leaves never-pruned media fetchable as normal", async () => {
        row({ timestamp: NOW - 40 * DAY }, [photo("/ok.jpg")]);
        const s = await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 50 });
        assert.equal(s.downloaded, 1);
    });
});

describe("pruneDownloadedMedia — all mode", () => {
    const DAY = 86400000;
    const NOW = 1_760_000_000_000;

    const seedAges = async (...daysAgo) => {
        for (const d of daysAgo) row({ timestamp: NOW - d * DAY }, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 100 });
    };

    it("deletes every downloaded file regardless of age", async () => {
        await seedAges(1, 40, 400);
        const s = await pruneDownloadedMedia({ all: true, now: NOW });
        assert.equal(s.deleted, 3, "recent files included too");
        assert.equal(s.all, true);
    });

    it("an age-based prune still spares recent files", async () => {
        await seedAges(1, 40);
        const s = await pruneDownloadedMedia({ olderThanDays: 30, now: NOW });
        assert.equal(s.deleted, 1, "only the old one");
    });

    it("all mode is a separate mode, not a huge cutoff", async () => {
        // A cutoff computed from a bad date could silently become
        // delete-everything; a named mode cannot be reached by arithmetic.
        await seedAges(1);
        const byDays = await pruneDownloadedMedia({ olderThanDays: 0, now: NOW });
        assert.equal(byDays.deleted, 0, "a zero window must delete nothing");
        const byAll = await pruneDownloadedMedia({ all: true, now: NOW });
        assert.equal(byAll.deleted, 1);
    });

    it("dry run in all mode deletes nothing", async () => {
        await seedAges(1, 40);
        const s = await pruneDownloadedMedia({ all: true, now: NOW, dryRun: true });
        assert.equal(s.considered, 2);
        assert.equal(s.deleted, 0);
        assert.ok(
            getMessages("t1").every((m) => m.localPath),
            "files must survive a dry run",
        );
    });

    it("all mode can still be scoped to one thread", async () => {
        upsertThread({ threadId: "t2", type: "dm", name: "Other", lastUpdate: 1 });
        await seedAges(1);
        row({ threadId: "t2", timestamp: NOW }, [photo("/ok.jpg")]);
        await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 100 });
        const s = await pruneDownloadedMedia({ all: true, now: NOW, threadId: "t2" });
        assert.equal(s.deleted, 1, "only the named thread");
    });

    it("all mode still records the prune, so a sync does not undo it", async () => {
        await seedAges(1);
        await pruneDownloadedMedia({ all: true, now: NOW });
        const again = await downloadSyncedMedia({ accountDir: dir, allAges: true, limit: 100 });
        assert.equal(again.considered, 0);
    });
});

describe("the JPEG copy Zalo serves of a JPEG XL picture", () => {
    it("jpegTwinUrl swaps the jxl path and extension and drops jxlstatus; nothing for other URLs", () => {
        assert.equal(jpegTwinUrl("https://cdn.example/jxl/9/abc.jxl?jxlstatus=1"), "https://cdn.example/jpg/9/abc.jpg");
        assert.equal(jpegTwinUrl("https://cdn.example/jxl/9/abc.jxl"), "https://cdn.example/jpg/9/abc.jpg");
        assert.equal(jpegTwinUrl("https://cdn.example/jpg/9/abc.jpg"), null);
        assert.equal(jpegTwinUrl("https://cdn.example/x/abc.heic"), null, "Zalo serves no copy of a HEIC file");
        assert.equal(
            jpegTwinUrl("https://cdn.example/jxl/9/abc.jxl?e2esession=1"),
            null,
            "an encrypted session's picture",
        );
        assert.equal(jpegTwinUrl(null), null);
    });

    it("fetchJpegTwin takes only a JPEG, under the size limit", async () => {
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
        const reply = (body) => async () =>
            new Response(body, { status: 200, headers: { "content-type": "image/jpeg" } });
        const att = { url: "https://cdn.example/jxl/9/abc.jxl?jxlstatus=1" };
        assert.deepEqual(await fetchJpegTwin(att, { fetchImpl: reply(jpeg) }), {
            bytes: jpeg,
            url: "https://cdn.example/jpg/9/abc.jpg",
        });
        assert.match((await fetchJpegTwin(att, { fetchImpl: reply(JXL_BYTES) })).error, /not a JPEG/);
        assert.match((await fetchJpegTwin(att, { fetchImpl: reply(jpeg), maxBytes: 10 })).error, /44 bytes/);
        assert.match((await fetchJpegTwin({ url: "https://cdn.example/a.jpg" })).error, /no JPEG copy/);
    });

    it("fetchThumb gives the small picture, and says why when there is none to show", async () => {
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
        const reply = (body, status = 200) => ({ fetchImpl: async () => new Response(body, { status }) });
        const att = { url: "https://cdn.example/a.mp4", thumbUrl: "https://cdn.example/a-small.jpg" };
        assert.deepEqual(await fetchThumb(att, reply(jpeg)), { bytes: jpeg, mime: "image/jpeg" });
        assert.match((await fetchThumb({ url: att.url }, reply(jpeg))).error, /no small picture/);
        assert.match((await fetchThumb(att, reply("<html>a page, not a picture</html>"))).error, /not a picture/);
        assert.match((await fetchThumb(att, reply("", 404))).error, /could not be fetched/);
        assert.match((await fetchThumb(att, { ...reply(jpeg), maxBytes: 10 })).error, /44 bytes/);
    });

    it("messageAttachment reads the cached row first, then the live message", () => {
        const row = { raw_data: JSON.stringify({ attachments: [{ url: "a" }, { url: "b" }] }) };
        assert.deepEqual(messageAttachment(row, { attachment: { url: "live" } }), { url: "a" });
        assert.deepEqual(messageAttachment(null, { attachment: { url: "live" } }), { url: "live" });
        assert.equal(messageAttachment({ raw_data: "x" }), null);
    });
});

describe("sniffImageExt: a picture is named by its own bytes", () => {
    const pad = (head) => Buffer.concat([Buffer.from(head), Buffer.alloc(16)]);
    it("knows JPEG XL (codestream and container), JPEG, PNG, GIF and WebP by their full signatures", () => {
        assert.equal(sniffImageExt(pad([0xff, 0x0a, 0x2a, 0x12])), "jxl");
        assert.equal(sniffImageExt(pad([0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a])), "jxl");
        assert.equal(sniffImageExt(pad([0xff, 0xd8, 0xff, 0xe0])), "jpg");
        assert.equal(sniffImageExt(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "png");
        assert.equal(sniffImageExt(pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "gif");
        assert.equal(sniffImageExt(pad([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50])), "webp");
    });

    it("says nothing for other bytes or too few of them", () => {
        assert.equal(sniffImageExt(pad([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70])), null);
        assert.equal(sniffImageExt(Buffer.from([0xff, 0x0a])), null);
        assert.equal(sniffImageExt(pad([0x89, 0x50, 0x4e, 0x47])), null, "half a PNG signature");
        assert.equal(sniffImageExt(pad([0xff, 0xfb, 0x90, 0x64])), null, "a sound is not a picture");
        assert.equal(sniffImageExt(null), null);
    });
});
