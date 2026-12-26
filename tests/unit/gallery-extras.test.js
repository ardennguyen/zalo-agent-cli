/** What a gallery shows of a stored message (src/core/message-extras.js `galleryExtras`). */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { galleryExtras } from "../../src/core/message-extras.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";

assertSandboxed(CONFIG_DIR);

const row = (type, attachment) => ({ type, raw_data: JSON.stringify({ attachments: attachment ? [attachment] : [] }) });

describe("galleryExtras", () => {
    it("a photo's size and that it has a small picture; never the address of either", () => {
        assert.deepEqual(
            galleryExtras(
                row("photo", {
                    url: "https://cdn.example/a.jpg",
                    thumbUrl: "https://cdn.example/s.jpg",
                    width: "800",
                    height: 600,
                }),
            ),
            { width: 800, height: 600, hasThumb: true },
        );
    });

    it("a file's name, a video's duration; zero and missing values are left out", () => {
        assert.deepEqual(galleryExtras(row("file", { fileName: "plan.pdf", width: 0 })), { fileName: "plan.pdf" });
        assert.deepEqual(galleryExtras(row("video", { duration: 12 })), { duration: 12 });
    });

    it("a link's preview", () => {
        assert.deepEqual(galleryExtras(row("link", { url: "https://example.com/a", title: "A" })), {
            link: { url: "https://example.com/a", title: "A", description: null, thumbUrl: null },
        });
        assert.deepEqual(galleryExtras(row("link", { title: "A" })), {});
    });

    it("nothing for a message without an attachment, a recalled one, or a row that cannot be read", () => {
        assert.deepEqual(galleryExtras(row("photo")), {});
        assert.deepEqual(galleryExtras(row("deleted", { width: 5 })), {});
        assert.deepEqual(galleryExtras({ type: "photo", raw_data: "x" }), {});
    });
});
