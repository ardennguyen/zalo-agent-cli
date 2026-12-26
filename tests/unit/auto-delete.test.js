/** Setting a conversation's auto-delete time (src/core/conversation-actions.js `setAutoDelete`). */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { AUTO_DELETE_TTLS, setAutoDelete } from "../../src/core/conversation-actions.js";
import { ZaloApiError } from "../../src/zalo/errors.js";

assertSandboxed(CONFIG_DIR);

/** An api that refuses with each code in turn, then accepts. */
function refusing(...codes) {
    const sent = [];
    const updateAutoDeleteChat = async (...args) => {
        sent.push(args);
        const code = codes.shift();
        if (code) throw new ZaloApiError("refused", code);
        return "";
    };
    return { api: { updateAutoDeleteChat }, sent };
}
const opts = { ttl: AUTO_DELETE_TTLS["1h"], threadId: "4123456789012345678", type: 0, pauseMs: 1 };

describe("setAutoDelete", () => {
    it("sends it once more when Zalo is busy, and only once", async () => {
        const once = refusing(112);
        await setAutoDelete(once.api, opts);
        assert.deepEqual(once.sent, [
            [3600000, opts.threadId, 0],
            [3600000, opts.threadId, 0],
        ]);
        const twice = refusing(272, 272);
        await assert.rejects(setAutoDelete(twice.api, opts), { code: 272 });
        assert.equal(twice.sent.length, 2);
    });

    it("names the other person's old Zalo as the reason, and passes other refusals on at once", async () => {
        await assert.rejects(setAutoDelete(refusing(276).api, opts), /too old for auto-delete/);
        const group = refusing(276);
        await assert.rejects(setAutoDelete(group.api, { ...opts, type: 1 }), { code: 276 });
        assert.equal(group.sent.length, 1);
    });
});
