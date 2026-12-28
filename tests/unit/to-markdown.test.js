/**
 * A styled message read back as Markdown (src/zalo/format/to-markdown.js), and the `markdown` field a reader gets.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeMessage } from "../../src/commands/mcp.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { messageExtras } from "../../src/core/message-extras.js";
import { markdownToZalo } from "../../src/zalo/format/markdown.js";
import { zaloToMarkdown } from "../../src/zalo/format/to-markdown.js";
import { checkTableSync } from "../helpers/table.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

const s = (start, len, st) => ({ start, len, st });
/** A text of lines, each `[words, line style]`, with the ranges Zalo keeps for them. */
function listed(rows) {
    const styles = [];
    let at = 0;
    for (const [words, st] of rows) {
        if (st) styles.push(s(at, words.length, st));
        at += words.length + 1;
    }
    return [rows.map(([words]) => words).join("\n"), styles];
}
/** What each character has, in an order that does not depend on how the ranges were cut; spaces aside. */
function looks({ text, styles }) {
    const has = new Set();
    for (const r of styles)
        for (let i = r.start; i < r.start + r.len; i++) {
            const st = r.st === "ind_$" ? `ind_${r.indentSize}0` : r.st;
            if (!/\s/.test(text[i])) has.add(`${i} ${st}`);
        }
    return [text, ...[...has].sort()];
}

describe("zaloToMarkdown", () => {
    it("shows the lists, indents and styles the text leaves out", () => {
        checkTableSync(
            [
                [
                    "a title and bullets",
                    ["Hôm nay\nGọi khách\nGửi giá", [s(0, 7, "b"), s(8, 9, "lst_1"), s(18, 7, "lst_1")]],
                    "**Hôm nay**\n- Gọi khách\n- Gửi giá",
                ],
                [
                    "numbers: a deeper list starts under each item, a line outside starts them again",
                    listed([
                        ["a", "lst_2"],
                        ["b", "lst_2,ind_10"],
                        ["c", "lst_2,ind_10"],
                        ["d", "lst_2"],
                        ["e", "lst_2,ind_10"],
                        ["f", ""],
                        ["g", "lst_2"],
                    ]),
                    "1. a\n  1. b\n  2. c\n2. d\n  1. e\nf\n1. g",
                ],
                [
                    "an empty item keeps its number",
                    listed([
                        ["a", "lst_2"],
                        ["", "lst_2"],
                        ["c", "lst_2"],
                    ]),
                    "1. a\n2. \n3. c",
                ],
                ["typed numbers do not become a list", ["1. a\n2. b", [s(8, 1, "b")]], "1\\. a\n2. **b**"],
                ["one item of two lines", ["one\ntwo\nx", [s(0, 7, "lst_1")]], "- one\n  two\nx"],
                [
                    "a line that goes on with an item",
                    listed([
                        ["one", "lst_1"],
                        ["two", "br"],
                    ]),
                    "- one\n  two",
                ],
                ["an indented line", ["a\nb", [s(2, 1, "ind_20")]], "a\n>> b"],
                ["a heading", ["Title\nx", [s(0, 5, "f_18"), s(0, 5, "b")]], "# Title\nx"],
                [
                    "colors, sizes, underline, joined codes",
                    ["ab cd", [s(0, 2, "b,c_db342e"), s(3, 2, "u,f_20")]],
                    "{red}**ab**{/red} {huge}{underline}cd{/underline}{/huge}",
                ],
                [
                    "styles that cross",
                    ["abc", [s(0, 2, "b"), s(1, 2, "c_15a85f")]],
                    "**a{green}b{/green}**{green}c{/green}",
                ],
                ["a space at the end of bold", ["a b", [s(0, 2, "b")]], "**a** b"],
                ["an unknown code is left out", ["ab", [s(0, 1, "b"), s(1, 1, "zz_9,c_123456")]], "**a**b"],
                ["a mark that is a character", ["*a* b", [s(4, 1, "b")]], "\\*a* **b**"],
                ["a tag that is words", ["{red} b", [s(6, 1, "b")]], "\\{red} **b**"],
                ["a line that looks like a list", ["- a\nb", [s(4, 1, "b")]], "\\- a\n**b**"],
            ],
            ([what]) => what,
            ([, [text, styles], want]) => assert.equal(zaloToMarkdown(text, styles), want),
        );
    });

    it("a text with no style, or none that can be written, has none", () => {
        assert.equal(zaloToMarkdown("a *b*", []), null);
        assert.equal(zaloToMarkdown("ab", [s(0, 2, "c_050a19")]), null);
    });

    it("sent back, it gives the same message", () => {
        const parts = [
            ..."**|*|_|~~|`|\\|[x](y)|😀|a|b |-|2.|# |> |- |  - |{|}|~".split("|"),
            ..."{red}|{/red}|{big}|{/big}|{green}|{/green}|{underline}|{/underline}|{red:|@[12]|```".split("|"),
            "\n",
            "\n",
            "1. ",
            "2. ",
            "\n1. a\n2. b",
            " ",
        ];
        // The same made-up messages in every run.
        let seed = 7;
        const next = (n) => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return (seed >> 8) % n;
        };
        const made = Array.from({ length: 4000 }, () =>
            Array.from({ length: next(12) + 1 }, () => parts[next(parts.length)]).join(""),
        );
        let styled = 0;
        checkTableSync(
            ["# T\n\n- a\n  more\n  - **b** *c*\n> q\n1. d {red}đỏ 😀{/red}\n```\n  x = *y*\n```", ...made],
            (written) => JSON.stringify(written),
            (written) => {
                const sent = markdownToZalo(written);
                const back = zaloToMarkdown(sent.text, sent.styles);
                if (back === null) return assert.deepEqual(sent.styles, []);
                styled++;
                assert.deepEqual(looks(markdownToZalo(back)), looks(sent), back);
            },
        );
        assert.ok(styled > 500, `${styled} styled messages`);
    });
});

describe("the markdown field", () => {
    const text = "Việc\nGọi khách";
    const styles = [s(0, 4, "b"), s(5, 9, "lst_1")];
    const content = { title: text, action: "rtf", params: JSON.stringify({ styles, ver: 0 }) };

    it("comes beside text and styles, which do not change, only for a styled message", () => {
        const row = { msgId: "m1", type: "text", text, raw_data: JSON.stringify({ content }) };
        assert.deepEqual(messageExtras(row), { styles, markdown: "**Việc**\n- Gọi khách" });
        assert.deepEqual(messageExtras({ ...row, raw_data: JSON.stringify({ content: text }) }), {});
    });

    it("is on a live message too", () => {
        const live = normalizeMessage({
            type: 0,
            threadId: "7",
            data: { msgId: "1", cliMsgId: "2", uidFrom: "7", dName: "An", ts: "1000", msgType: "webchat", content },
        });
        assert.equal(live.text, text);
        assert.equal(live.markdown, "**Việc**\n- Gọi khách");
    });
});
