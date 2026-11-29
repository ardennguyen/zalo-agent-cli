/**
 * Messages from end-to-end encrypted chats (owner, 2026-11-30): they keep their ordinary type and carry an `e2ee`
 * field, or arrive on the Signal pushes; each is marked unreadable rather than stored as ciphertext text.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { isE2eeMessage } from "../../src/zalo/listener/dispatch.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

describe("isE2eeMessage", () => {
    it("knows an encrypted message by its e2ee field or an e2ee type, never by the push alone", () => {
        assert.equal(isE2eeMessage({ msgType: "webchat", content: "x" }, 551), false, "a plain message keeps its text");
        assert.equal(isE2eeMessage({ msgType: "webchat", e2ee: '{"v":1}' }, 552), true, "e2ee field on a Signal push");
        assert.equal(isE2eeMessage({ msgType: "webchat", e2ee: '{"v":1}' }, 501), true, "e2ee field, plain push");
        assert.equal(isE2eeMessage({ msgType: "chat.photo", e2ee: { v: 1 } }, 501), true);
        assert.equal(isE2eeMessage({ msgType: "chat.e2ee.replace" }, 501), true);
    });

    it("leaves a plain message alone", () => {
        assert.equal(isE2eeMessage({ msgType: "webchat", content: "hello" }, 501), false);
        assert.equal(isE2eeMessage({ msgType: "webchat", e2ee: "" }, 521), false);
        assert.equal(isE2eeMessage({ msgType: "webchat" }), false);
    });
});
