/**
 * The messages a report carries (src/core/report-evidence.js): the text Zalo shows for each kind, and only the other
 * person's messages of that conversation. Every id and address is fake.
 */
import { SANDBOX_HOME, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { initDb, insertMessage } from "../../src/core/db.js";
import { reportMessages, reportPictures } from "../../src/core/report-evidence.js";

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

describe("reportPictures", () => {
    const session = (report_v2) => ({ getContext: () => ({ settings: { features: { report_v2 } } }) });
    /** A PNG's signature and header: what its size is read from. */
    const png = (width, height) => {
        const b = Buffer.alloc(33);
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b);
        b.writeUInt32BE(width, 16);
        b.writeUInt32BE(height, 20);
        return b;
    };
    const file = (name, bytes) => {
        const path = join(SANDBOX_HOME, name);
        writeFileSync(path, bytes);
        return path;
    };

    it("gives each picture's name, type and bytes, within the account's own limits", () => {
        const [p] = reportPictures(session({}), [file("a.png", png(600, 400))]);
        assert.deepEqual([p.name, p.type, p.bytes.length], ["a.png", "image/png", 33]);
    });

    it("refuses too many, one too large or too wide, and what is no picture", () => {
        const ok = file("b.png", png(10, 10));
        assert.throws(() => reportPictures(session({}), ["1", "2", "3", "4", "5", "6"]), /at most 5 pictures/);
        assert.throws(() => reportPictures(session({ max_img_attach: 1 }), [ok, "2"]), /at most 1 pictures/);
        assert.equal(reportPictures(session({}), [ok, ok]).length, 1, "the same one goes once");
        assert.throws(() => reportPictures(session({ max_img_file_size: 20 }), [ok]), /larger than 20 bytes/);
        assert.throws(() => reportPictures(session({}), [file("c.png", png(2561, 10))]), /larger than 2560x2560/);
        assert.throws(() => reportPictures(session({}), [file("d.txt", "x")]), /not a jpg, png or webp/);
        assert.throws(() => reportPictures(session({}), [file("e.jpg", "nothing")]), /not a picture that can be read/);
    });
});
