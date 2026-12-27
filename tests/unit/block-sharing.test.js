/**
 * The conversations that block sharing (src/core/block-sharing.js): the kept list, what the listener changes in it, and
 * that nothing leaves such a conversation by a forward or an export. Every id and text is made up.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { harness, sessionOk } from "../helpers/web-call.js";
import {
    SHARING_BLOCKED,
    assertSharingAllowed,
    fetchBlockSharing,
    noteBlockSharing,
    setBlockSharing,
    storeBlockSharing,
    storedBlockSharing,
} from "../../src/core/block-sharing.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { copyDatabase } from "../../src/core/db-tools.js";
import { closeDb, initDb, insertMessage, setSyncState, upsertThread } from "../../src/core/db.js";
import { forwardCached } from "../../src/core/forward.js";

assertSandboxed(CONFIG_DIR);

const BLOCKED = "1000000000000000881";
const OPEN = "1000000000000000882";
const LIST = {
    convers: [
        { destId: BLOCKED, isGroup: 0, isActor: 1, createdAt: 5 },
        { destId: "77", isGroup: 1, isActor: 0, createdAt: 6 },
    ],
};

let dir;
let file;
beforeEach(() => {
    dir = mkdtempSync(join(SANDBOX_HOME, "block-sharing-"));
    file = join(dir, "zalo.db");
    initDb(file);
});
after(() => closeDb());

describe("the kept list", () => {
    it("is unknown until it was read, then says who turned it on, and which conversations changed", async () => {
        assert.equal(storedBlockSharing(), null);
        noteBlockSharing({ threadId: OPEN, on: true, byMe: true });
        assert.equal(storedBlockSharing(), null, "one change is not the list");
        const { api } = harness(() => sessionOk(LIST));
        const changes = storeBlockSharing(await fetchBlockSharing(api));
        changes.sort((a, b) => a.threadId.length - b.threadId.length);
        assert.deepEqual(changes, [
            { threadId: "77", threadType: "group", blockSharing: true },
            { threadId: BLOCKED, threadType: "dm", blockSharing: true },
        ]);
        assert.deepEqual([storedBlockSharing().get(BLOCKED).byMe, storedBlockSharing().get("77").byMe], [true, false]);
        assert.deepEqual(
            storeBlockSharing(new Map()).map((c) => c.blockSharing),
            [false, false],
        );
        assert.equal(storedBlockSharing().size, 0, "known, and nothing blocks");
    });

    it("an answer without a list is a failure, never an empty list", async () => {
        const { api } = harness(() => sessionOk({}));
        await assert.rejects(fetchBlockSharing(api), /no list/);
    });

    it("the account's own switch is kept", async () => {
        storeBlockSharing(new Map());
        const { api } = harness(() => sessionOk({}));
        await setBlockSharing(api, { threadId: OPEN, type: 0, enabled: true });
        assert.equal(storedBlockSharing().get(OPEN).byMe, true);
        await setBlockSharing(api, { threadId: OPEN, type: 0, enabled: false });
        assert.equal(storedBlockSharing().has(OPEN), false);
    });
});

describe("a forward out of it", () => {
    const row = (threadId) => ({
        msgId: "7100000000500",
        threadId,
        senderId: "5",
        type: "text",
        text: "words",
        timestamp: 1700000000800,
        raw_data: JSON.stringify({ cliMsgId: "1700000000091", content: "words" }),
    });

    it("is refused before anything is sent, from the kept list with no request", async () => {
        storeBlockSharing(new Map([[BLOCKED, { byMe: false, threadType: "dm" }]]));
        const { api, calls } = harness();
        await assert.rejects(
            forwardCached(api, row(BLOCKED), { threadId: OPEN, type: 0, ownId: "1", resendLocal: null }),
            new RegExp(`^Error: ${SHARING_BLOCKED}: .*Nothing was sent`),
        );
        assert.equal(calls.length, 0);
        await assertSharingAllowed(api, OPEN);
        assert.equal(calls.length, 0);
    });

    it("asks Zalo while the list was never read, and lets the message go when Zalo does not say", async () => {
        const asked = harness(() => sessionOk(LIST));
        await assert.rejects(assertSharingAllowed(asked.api, BLOCKED), /^Error: SHARING_BLOCKED/);
        assert.equal(asked.calls[0].path, "/api/conv/blocksharing/getConvers");
        await assertSharingAllowed(harness(() => sessionOk({})).api, BLOCKED);
    });
});

describe("an export", () => {
    const SECRET = "words-that-may-not-leave";
    const fill = () => {
        for (const [threadId, text, msgId] of [
            [BLOCKED, SECRET, "1"],
            [OPEN, "other words", "2"],
        ]) {
            upsertThread({ threadId, type: "dm", name: threadId, lastUpdate: 5 });
            insertMessage({ msgId, threadId, senderId: "5", text, timestamp: 5, type: "text" });
        }
    };

    it("leaves them out, says how many, and does not name them", () => {
        fill();
        storeBlockSharing(new Map([[BLOCKED, { byMe: false, threadType: "dm" }]]));
        closeDb();
        const out = join(dir, "export.db");
        const r = copyDatabase(file, out, { plaintext: true, exportInfo: { hiddenIds: [] }, leaveOutBlocked: true });
        assert.equal(r.blockedSharing, 1);
        assert.equal(r.messages, 1);
        const bytes = readFileSync(out);
        assert.ok(!bytes.includes(SECRET), "no text of it");
        assert.ok(!bytes.includes(BLOCKED), "no id of it");
        assert.ok(bytes.includes("other words"));
    });

    it("says null when it is not known which block sharing; a backup is a whole copy", () => {
        fill();
        setSyncState("other", "1");
        closeDb();
        const opts = { plaintext: true, exportInfo: { hiddenIds: [] }, leaveOutBlocked: true };
        assert.equal(copyDatabase(file, join(dir, "unknown.db"), opts).blockedSharing, null);
        const whole = copyDatabase(file, join(dir, "backup.db"));
        assert.equal("blockedSharing" in whole, false);
        assert.equal(whole.messages, 2);
    });
});
