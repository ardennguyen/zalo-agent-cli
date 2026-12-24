/**
 * lookupCloudBackup for a restored row whose sender was never looked up (a rate limit): its opaque sender id is in no
 * queue key, so it takes the only backup of its client message id in its conversation.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, upsertCloudItem } from "../../src/core/db.js";
import { lookupCloudBackup, messageZKey } from "../../src/core/sync-v2/zcloud.js";

const OWN = "3000000000000000001";
const PEER = "3000000000000000101";
const OPAQUE = "9A".repeat(16);

describe("lookupCloudBackup with an unresolved sender", () => {
    let db;
    before(() => {
        assertSandboxed(CONFIG_DIR);
        db = initDb(join(SANDBOX_CONFIG_DIR, "zcloud-opaque-sender.sqlite"));
        const item = (noiseId, zKey) => upsertCloudItem({ noiseId, zKey, threadId: PEER, msgId: "0", raw_data: {} });
        item("n1", `100_${PEER}_${OWN}`);
        item("n2", `200_${PEER}_${OWN}`);
        item("n3", `200_${PEER}_${PEER}`);
        item("n4", `300_${OWN}_${OWN}`);
        item("n5", `4000_${PEER}_${OWN}`);
    });
    after(() => db.close());

    const find = (cliMsgId, senderId) => {
        const row = { threadId: PEER, senderId, raw_data: JSON.stringify({ cliMsgId }) };
        const r = lookupCloudBackup("m1", messageZKey(row, OWN));
        return r.found ? r.item.noiseId : null;
    };

    it("takes the conversation's only backup of that client message id", () => {
        assert.equal(find("100", OPAQUE), "n1");
    });
    it("takes none when two people's messages share it, or another conversation or a longer id holds it", () => {
        assert.equal(find("200", OPAQUE), null);
        assert.equal(find("300", OPAQUE), null);
        assert.equal(find("400", OPAQUE), null);
    });
    it("a sender that is known must match", () => {
        assert.equal(find("100", PEER), null);
        assert.equal(find("100", "0"), "n1");
        assert.equal(find("200", PEER), "n3");
    });
});
