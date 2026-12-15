/**
 * Forgetting a whole conversation (`conv forget`, `zalo_conversation forget`) deletes its downloaded media: every
 * file of its folder `media/<threadId>/` (thumbnails and extra attachments no row points at too), the folder, and its
 * line in `_conversations.json`, and says how many files went. Before, only the files a message row still pointed at
 * were removed, so a conversation whose rows were already gone (a group-exit purge, an earlier forget) reported
 * `files: 0` and kept its whole folder.
 *
 * Also asserted: rows go before files (a forget whose rows stay touches no file; a forget stopped between the two
 * leaves files with no row, and the next forget sweeps them), a file another conversation's row points at stays, an
 * override root shared by several accounts loses only this account's files, and deleting ONE message still removes
 * that message's own file and nothing else.
 *
 * Every id here is fake.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    closeDb,
    forgetThread,
    getMessages,
    initDb,
    insertMessage,
    markThreadGone,
    upsertThread,
} from "../../src/core/db.js";
import { forgetConversation } from "../../src/core/conversation-actions.js";
import { removeConversationMedia } from "../../src/core/forget-media.js";
import { readSealedJson, writeSealedJson } from "../../src/core/keystore/index.js";
import { scopeOfDir } from "../../src/core/keystore/keyring.js";
import { writeSealedMedia } from "../../src/core/keystore/media-seal.js";
import { storeLiveDelete } from "../../src/core/live-store.js";
import { registerConvCommands } from "../../src/commands/conv.js";
import { FAKE, installFakeZalo, loginFake, runCommand } from "./fake-zalo-session.js";

const ACCOUNT_DIR = join(CONFIG_DIR, "accounts", FAKE.ownId);
const DB_PATH = join(ACCOUNT_DIR, "zalo.db");
const MEDIA = join(ACCOUNT_DIR, "media");
const INDEX = join(MEDIA, "_conversations.json");
const INDEX_SPEC = { kind: "media-index", use: "data" };
const SHARED_ROOT = join(CONFIG_DIR, "shared-media-root");
const OTHER_ACCOUNT_DIR = join(CONFIG_DIR, "accounts", "1000000000000000977");
const OLD = 1_700_000_000_000;

let fake;

before(async () => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    delete process.env.ZALO_JSON_MODE;
    fake = installFakeZalo();
    await loginFake();
});

after(() => fake?.uninstall());

beforeEach(() => {
    const h = initDb(DB_PATH);
    h.exec("DELETE FROM messages; DELETE FROM threads; DELETE FROM cloud_items;");
    rmSync(MEDIA, { recursive: true, force: true });
    rmSync(SHARED_ROOT, { recursive: true, force: true });
});

/** A file on disk under `dir`, its parent made. */
function file(dir, ...parts) {
    const p = join(dir, ...parts);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `bytes of ${parts.at(-1)}`);
    return p;
}

/** A cached message pointing at `localPath` (or none). */
function message(threadId, msgId, localPath = null, ts = OLD) {
    insertMessage({
        msgId,
        threadId,
        senderId: "2000000000000000002",
        senderName: "",
        text: "[photo]",
        timestamp: ts,
        type: "photo",
        raw_data: { src: "listen", cliMsgId: `${msgId}-cli` },
        localPath,
        has_attachment: Boolean(localPath),
    });
}

const forgetCli = (...args) => runCommand(registerConvCommands, ["conv", "forget", ...args]);

describe("forgetting a conversation deletes its downloaded media", () => {
    it("conv forget --orphans: a gone group whose rows were already purged loses its whole folder", async () => {
        // What production showed: the rows were gone, the folder was not, and forget said `files: 0`.
        upsertThread({ threadId: "g-gone", type: "group", name: "gone group", lastUpdate: OLD });
        markThreadGone("g-gone", OLD + 1);
        const leftovers = [
            file(MEDIA, "g-gone", "2023-11-14-22-13_m1_photo.jpg"),
            file(MEDIA, "g-gone", "2023-11-14-22-13_m1_1_photo.jpg"),
            file(MEDIA, "g-gone", "thumbs", "2023-11-14-22-13_m1_thumb.jpg"),
        ];
        // A conversation the account still has keeps everything.
        upsertThread({ threadId: "g-live", type: "group", name: "live group", lastUpdate: OLD });
        const live = file(MEDIA, "g-live", "photo.jpg");
        message("g-live", "live-m1", live);
        const scope = scopeOfDir(ACCOUNT_DIR);
        writeSealedJson(INDEX, scope, INDEX_SPEC, {
            "g-gone": { name: "gone group", type: "group" },
            "g-live": { name: "live group", type: "group" },
        });

        const r = await forgetCli("--orphans");
        assert.match(
            r.stdout,
            /Forgot 1 conversation\(s\): 0 message\(s\) and 3 file\(s\)/,
            `${r.stdout}\n${r.stderr}`,
        );
        for (const p of leftovers) assert.equal(existsSync(p), false, `${p} is left on disk`);
        assert.equal(existsSync(join(MEDIA, "g-gone")), false, "the conversation's folder is left behind");
        assert.equal(existsSync(live), true, "a conversation the account has lost a file");
        assert.deepEqual(Object.keys(readSealedJson(INDEX, scope, INDEX_SPEC)), ["g-live"], "its index line stays");
    });

    it("conv forget <threadId> --json: true counts of rows and files, thumbnails no row points at included", async () => {
        upsertThread({ threadId: "dm-1", type: "dm", name: "a contact", lastUpdate: OLD });
        const a = file(MEDIA, "dm-1", "a.jpg");
        const b = file(MEDIA, "dm-1", "b.mp4");
        const thumb = file(MEDIA, "dm-1", "b_1_thumb.jpg");
        message("dm-1", "dm-m1", a);
        message("dm-1", "dm-m2", b, OLD + 1);
        message("dm-1", "dm-m3", null, OLD + 2);

        const r = await forgetCli("dm-1", "--json");
        const body = JSON.parse(r.stdout);
        assert.equal(body.success, true, r.stdout);
        assert.equal(body.messages, 3);
        assert.equal(body.files, 3);
        assert.equal(
            body.bytes,
            ["a.jpg", "b.mp4", "b_1_thumb.jpg"].reduce((n, f) => n + `bytes of ${f}`.length, 0),
        );
        assert.equal(getMessages("dm-1").length, 0);
        for (const p of [a, b, thumb]) assert.equal(existsSync(p), false);
        assert.equal(existsSync(join(MEDIA, "dm-1")), false);
    });

    it("a file a row of another conversation points at stays (a forward can share one)", async () => {
        upsertThread({ threadId: "g-a", type: "group", name: "a", lastUpdate: OLD });
        upsertThread({ threadId: "g-b", type: "group", name: "b", lastUpdate: OLD });
        const own = file(MEDIA, "g-a", "own.jpg");
        const shared = file(MEDIA, "g-a", "shared.jpg");
        message("g-a", "a-m1", own);
        message("g-b", "b-m1", shared);

        const gone = await forgetConversation("g-a", { ownId: FAKE.ownId });
        assert.deepEqual([gone.files, gone.errors], [1, []]);
        assert.equal(existsSync(own), false);
        assert.equal(existsSync(shared), true, "the other conversation's file was deleted");
        assert.equal(existsSync(join(MEDIA, "g-a")), true, "a folder that still holds a file is kept");
    });

    it("rows go first: when they cannot be removed, no file is touched", async () => {
        upsertThread({ threadId: "g-rows", type: "group", name: "rows", lastUpdate: OLD });
        const p = file(MEDIA, "g-rows", "photo.jpg");
        message("g-rows", "rows-m1", p);
        closeDb();
        try {
            const gone = await forgetConversation("g-rows", { ownId: FAKE.ownId });
            assert.deepEqual(
                gone.errors.map((e) => e.what),
                ["rows"],
            );
            assert.equal(gone.files, 0);
            assert.equal(existsSync(p), true, "a file was deleted while its row stayed");
        } finally {
            initDb(DB_PATH);
        }
        assert.equal(getMessages("g-rows").length, 1);
    });

    it("a forget stopped after its rows leaves files with no row, and forgetting again sweeps them", async () => {
        upsertThread({ threadId: "g-crash", type: "group", name: "crash", lastUpdate: OLD });
        const p = file(MEDIA, "g-crash", "photo.jpg");
        message("g-crash", "crash-m1", p);
        // The first half alone, as a process that died between the two would leave it.
        forgetThread("g-crash");
        assert.equal(existsSync(p), true);
        const again = await forgetConversation("g-crash", { ownId: FAKE.ownId });
        assert.deepEqual([again.messages, again.files, again.errors], [0, 1, []]);
        assert.equal(existsSync(join(MEDIA, "g-crash")), false);
    });

    it("a shared override root: only this account's sealed files and the rows' own files go", () => {
        mkdirSync(OTHER_ACCOUNT_DIR, { recursive: true });
        const folder = join(SHARED_ROOT, "g-shared");
        mkdirSync(folder, { recursive: true });
        const mine = join(folder, "mine.jpg");
        writeSealedMedia(mine, scopeOfDir(ACCOUNT_DIR), { msgId: "s-m1" }, Buffer.from("mine"));
        const theirs = join(folder, "theirs.jpg");
        writeSealedMedia(theirs, scopeOfDir(OTHER_ACCOUNT_DIR), { msgId: "s-m2" }, Buffer.from("theirs"));
        const plainOfRow = file(SHARED_ROOT, "g-shared", "row.jpg");
        const plainUnknown = file(SHARED_ROOT, "g-shared", "unknown.jpg");

        const r = removeConversationMedia(FAKE.ownId, "g-shared", {
            paths: [plainOfRow],
            roots: [{ dir: SHARED_ROOT, own: false }],
        });
        assert.equal(r.files, 2);
        assert.equal(r.bytes, "mine".length + "bytes of row.jpg".length);
        assert.equal(existsSync(mine), false);
        assert.equal(existsSync(plainOfRow), false);
        assert.equal(existsSync(theirs), true, "another account's file in the shared root was deleted");
        assert.equal(existsSync(plainUnknown), true, "a plaintext file no row of this account names was deleted");
        assert.deepEqual(readdirSync(folder).sort(), ["theirs.jpg", "unknown.jpg"]);
    });
});

describe("deleting one message keeps its old behavior", () => {
    it("removes that message's own file only; the conversation's other files and folder stay", () => {
        upsertThread({ threadId: "dm-del", type: "dm", name: "contact", lastUpdate: OLD });
        const gone = file(MEDIA, "dm-del", "gone.jpg");
        const kept = file(MEDIA, "dm-del", "kept.jpg");
        const thumb = file(MEDIA, "dm-del", "gone_1_thumb.jpg");
        message("dm-del", "del-m1", gone);
        message("dm-del", "del-m2", kept, OLD + 1);

        // Zalo's "delete for me" of one DM message (entry type 1).
        const r = storeLiveDelete({
            threadId: "dm-del",
            type: 0,
            isSelf: true,
            data: {
                ts: String(OLD + 5),
                content: [{ type: 1, globalDelMsgId: "del-m1", clientDelMsgId: "del-m1-cli" }],
            },
        });
        assert.equal(r.stored, true, JSON.stringify(r));
        assert.equal(r.mediaRemoved, true);
        assert.equal(existsSync(gone), false);
        assert.equal(existsSync(kept), true);
        assert.equal(existsSync(thumb), true, "a single delete must not sweep the folder");
        assert.deepEqual(
            getMessages("dm-del").map((m) => m.msgId),
            ["del-m2"],
        );
    });
});
