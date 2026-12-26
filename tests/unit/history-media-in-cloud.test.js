/**
 * zalo_get_history: `mediaInCloud` marks a file that is not downloaded but listed in the local zCloud index, so a client
 * can tell a picture zalo_view_media can still fetch from one that is gone. Without a stored cloud key it can fetch none.
 * `mediaCloud` says which cloud keeps a file, downloaded or not.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cloudPlaceOf } from "../../src/core/cloud-place.js";
import { cloudKeyFile } from "../../src/core/cloud-key-store.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage, setMessageLocalPath, upsertCloudItem } from "../../src/core/db.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

const OWN = "3000000000000000001";
const PEER = "3000000000000000101";
/** My Documents' own conversation id. */
const SELF = "3000000000000000201";

describe("zalo_get_history mediaInCloud", () => {
    let db;
    before(() => {
        assertSandboxed(CONFIG_DIR);
        db = initDb(join(SANDBOX_CONFIG_DIR, "history-media-in-cloud.sqlite"));
        const put = (msgId, n, o = {}) =>
            insertMessage({
                msgId,
                threadId: PEER,
                senderId: PEER,
                senderName: "P",
                text: "[photo]",
                timestamp: 1_000_000 + n,
                type: "photo",
                has_attachment: true,
                raw_data: {
                    cliMsgId: `c-${msgId}`,
                    attachments: [{ kind: "photo", url: `https://cdn.example/${msgId}` }],
                },
                ...o,
            });
        put("by-key", 1);
        put("own", 2, { senderId: "0" });
        put("by-id", 3);
        put("gone", 4);
        put("saved", 5);
        put("text", 6, { type: "text", text: "hi", has_attachment: false });
        put("recalled", 7, { type: "deleted", text: "" });
        setMessageLocalPath("saved", join(SANDBOX_CONFIG_DIR, "saved.jpg"));
        const item = (noiseId, o) => upsertCloudItem({ noiseId, threadId: PEER, raw_data: {}, ...o });
        item("n1", { zKey: `c-by-key_${PEER}_${PEER}`, msgId: "0" });
        item("n2", { zKey: `c-own_${PEER}_${OWN}`, msgId: "0" });
        item("n3", { msgId: "by-id" });
        item("n5", { zKey: `c-saved_${PEER}_${PEER}`, msgId: "0" });
        item("n6", { zKey: `c-text_${PEER}_${PEER}`, msgId: "0" });
        item("n7", { zKey: `c-recalled_${PEER}_${PEER}`, msgId: "0" });
        mkdirSync(dirname(cloudKeyFile(OWN)), { recursive: true });
    });
    after(() => {
        rmSync(cloudKeyFile(OWN), { force: true });
        db.close();
    });

    /** The conversation's messages as the tool lists them. */
    const rows = async () => (await pages())[0];
    const marked = async () =>
        (await pages()).map((messages) =>
            messages
                .filter((m) => m.mediaInCloud)
                .map((m) => m.msgId)
                .sort(),
        );
    const pages = async () => {
        const handlers = new Map();
        const api = {
            getOwnId: () => OWN,
            getAliasList: async () => ({ items: [] }),
            getUserInfo: async () => ({ changed_profiles: {} }),
            listener: { on() {}, removeListener() {} },
        };
        registerTools({ registerTool: (n, _m, h) => handlers.set(n, h) }, api, {}, {}, {}, { get: () => null });
        const out = [];
        for (const args of [{}, { since: 1_000_000 }]) {
            const r = JSON.parse(
                (await handlers.get("zalo_get_history")({ threadId: PEER, threadType: "dm", ...args })).content[0].text,
            );
            assert.equal(r.count, 7);
            out.push(r.messages);
        }
        return out;
    };

    it("is never set without a stored cloud key", async () => {
        assert.deepEqual(await marked(), [[], []]);
    });

    it("mediaCloud says which cloud keeps a file, downloaded or not, with no key needed", async () => {
        const places = Object.fromEntries(
            (await rows()).filter((m) => m.mediaCloud).map((m) => [m.msgId, m.mediaCloud]),
        );
        assert.deepEqual(places, { "by-id": "zcloud", "by-key": "zcloud", own: "zcloud", saved: "zcloud" });
    });

    it("mediaCloud in My Documents, whichever id the conversation goes by, only for a file the index lists", () => {
        const row = (msgId, threadId) => ({
            msgId,
            threadId,
            senderId: "0",
            type: "photo",
            has_attachment: 1,
            raw_data: JSON.stringify({ cliMsgId: `c-${msgId}` }),
        });
        upsertCloudItem({ noiseId: "d1", threadId: OWN, raw_data: {}, zKey: `c-doc_${OWN}_${OWN}`, msgId: "0" });
        const account = { ownId: OWN, selfIds: [SELF] };
        assert.equal(cloudPlaceOf(row("doc", OWN), account), "my-documents");
        assert.equal(cloudPlaceOf(row("doc", SELF), account), "my-documents");
        assert.equal(cloudPlaceOf(row("unlisted", SELF), account), null, "not known, not a no");
        assert.equal(cloudPlaceOf({ ...row("doc", SELF), has_attachment: 0 }, account), null);
    });

    it("is set for a missing file the index lists, by queue key or by message id, and for nothing else", async () => {
        writeFileSync(cloudKeyFile(OWN), "{}"); // only its presence is asked for
        const found = ["by-id", "by-key", "own"];
        assert.deepEqual(await marked(), [found, found]);
    });
});
