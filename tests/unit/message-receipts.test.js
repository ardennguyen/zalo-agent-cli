/** Who read the account's own messages, as `details` shows it (src/core/message-receipts.js). */
import "../helpers/sandbox.js";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { closeDb, initDb, recordReceipt } from "../../src/core/db.js";
import { withReceipts } from "../../src/core/message-receipts.js";

const ME = "9";

describe("withReceipts", () => {
    before(() => {
        initDb(":memory:");
        recordReceipt({ threadId: "g1", userId: "21", msgId: "200", seen: true });
        recordReceipt({ threadId: "g1", userId: "22", msgId: "100", seen: true });
        recordReceipt({ threadId: "g1", userId: "22", msgId: "200", seen: false });
        recordReceipt({ threadId: "g1", userId: ME, msgId: "200", seen: true });
    });
    after(() => closeDb());

    const rows = () => [
        { msgId: "100", senderId: ME },
        { msgId: "200", senderId: "0" },
        { msgId: "300", senderId: ME },
        { msgId: "150", senderId: "21" },
        { msgId: "120", senderId: ME, type: "deleted" },
    ];

    it("counts a receipt for every message up to it, and a reader never also as delivered", () => {
        const got = withReceipts(rows(), { threadId: "g1", ownId: ME, details: true });
        assert.deepEqual(
            got.map((m) => [m.seenBy, m.deliveredTo]),
            [
                [["21", "22"], undefined],
                [["21"], ["22"]],
                [undefined, undefined],
                [undefined, undefined],
                [undefined, undefined],
            ],
        );
    });

    it("adds nothing without details, or in a conversation with no receipt", () => {
        assert.deepEqual(withReceipts(rows(), { threadId: "g1", ownId: ME, details: false }), rows());
        assert.deepEqual(withReceipts(rows(), { threadId: "g2", ownId: ME, details: true }), rows());
    });
});
