/**
 * The messages a report carries (src/core/report-evidence.js): the text Zalo shows for each kind, and only the other
 * person's messages of that conversation. Every id and address is fake.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage } from "../../src/core/db.js";
import { reportMessages } from "../../src/core/report-evidence.js";

const OWN = "100000000000000061";
const PEER = "300000000000000061";
const URL_ = "https://media.example/r";

describe("reportMessages", () => {
    before(() => {
        assertSandboxed(CONFIG_DIR);
        initDb(join(SANDBOX_HOME, "report.sqlite"));
        const add = (msgId, type, content, senderId = PEER, text = "") =>
            insertMessage({
                msgId,
                threadId: PEER,
                senderId,
                senderName: "",
                text,
                timestamp: 1700000000000,
                type,
                raw_data: JSON.stringify({ content }),
            });
        add("71", "text", "pay me first", PEER, "pay me first");
        add("72", "photo", { href: URL_, title: "cap" });
        add("73", "link", { href: URL_, title: "A shop" });
        add("74", "text", "no", OWN, "no");
        add("75", "photo", {});
    });

    it("names a text by its words, a picture by its address, a link by its title, each once", () => {
        assert.deepEqual(reportMessages(PEER, ["71", "72", "73", "71"], OWN), [
            { msgId: "71", text: "pay me first" },
            { msgId: "72", text: URL_ },
            { msgId: "73", text: "A shop" },
        ]);
    });

    it("refuses what is no evidence", () => {
        assert.throws(() => reportMessages(PEER, ["79"], OWN), /not in the local cache/);
        assert.throws(() => reportMessages("300000000000000062", ["71"], OWN), /not in the local cache/);
        assert.throws(() => reportMessages(PEER, ["74"], OWN), /your own/);
        assert.throws(() => reportMessages(PEER, ["75"], OWN), /nothing a report can show/);
    });
});
