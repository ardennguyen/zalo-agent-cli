/** An upload's progress and stop, from the MCP call to the upload code (src/zalo/upload-watch.js, zalo_send_message). */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb } from "../../src/core/db.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { uploadWatcher, watchUploads } from "../../src/zalo/upload-watch.js";

assertSandboxed(CONFIG_DIR);
const PEER = "4123456789012345678";
let root;
let db;
before(() => {
    root = mkdtempSync(join(tmpdir(), "zalo-upload-watch-"));
    db = initDb(join(root, "db.sqlite"));
    writeFileSync(join(root, "plan.txt"), "text");
});
after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
});

describe("watchUploads", () => {
    it("counts the parts of all files, and a failing watcher does not fail the upload", async () => {
        const told = [];
        await watchUploads({ onProgress: (p) => told.push(p) }, async () => {
            const w = uploadWatcher(10);
            await null;
            w.took("a", 6);
            w.took("b", 4);
            assert.equal(w.began, false);
            w.sending();
            w.sending();
            assert.equal(w.began, true);
        });
        // Red when all bytes taken reads as sent: `total` says that the first message goes out.
        assert.deepEqual(told, [
            { fileName: "a", sent: 6, total: 10 },
            { fileName: "b", sent: 9, total: 10 },
            { fileName: "b", sent: 10, total: 10 },
        ]);
        const bad = () => {
            throw new Error("x");
        };
        watchUploads({ onProgress: bad }, () => uploadWatcher(1).took("a", 1));
        uploadWatcher(1).took("a", 1); // nobody watches
    });

    it("a send stopped before its first message throws there, and never says that it began", () => {
        const told = [];
        watchUploads({ onProgress: (p) => told.push(p), signal: AbortSignal.abort(new Error("stopped")) }, () => {
            const w = uploadWatcher(10);
            assert.throws(() => w.sending(), /stopped/);
            assert.equal(w.began, false);
        });
        assert.deepEqual(told, []);
    });
});

describe("zalo_send_message with a file", () => {
    it("tells a caller with a progress token how far it is, and hands the call's signal to the upload", async () => {
        let seen;
        const api = {
            getOwnId: () => "100",
            getContext: () => ({}),
            sendMessage: async () => {
                const w = uploadWatcher(1000);
                seen = w.signal;
                for (let i = 0; i < 1000; i++) w.took("plan.txt", 1);
                w.sending();
                return { message: null, attachment: [{ msgId: "1", cliMsgId: "2" }] };
            },
        };
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            api,
            { getStats: () => [], getThreadType: () => "dm", readCursor: () => 0 },
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [] },
        );
        const { meta, handler } = map.get("zalo_send_message");
        const notes = [];
        const signal = new AbortController().signal;
        const args = meta.inputSchema.parse({
            threadId: PEER,
            threadType: "dm",
            allowUnknown: true,
            files: [join(root, "plan.txt")],
        });
        const res = await handler(args, {
            mcpReq: { signal, _meta: { progressToken: "p1" }, notify: async (n) => notes.push(n) },
        });
        assert.notEqual(res.isError, true, res.content[0].text);
        assert.equal(seen, signal);
        assert.deepEqual(notes.at(-1), {
            method: "notifications/progress",
            params: { progressToken: "p1", progress: 1000, total: 1000, message: "plan.txt" },
        });
        // Red when every part is told: a large file has thousands.
        assert.ok(notes.length > 50 && notes.length <= 101, String(notes.length));
    });
});
