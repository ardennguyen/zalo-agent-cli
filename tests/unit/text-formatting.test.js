/**
 * Zalo's own tags in a text (`{red}…{/red}`), the quote's indent, code blocks and the marks of `msg send --md`
 * (src/zalo/format/markdown.js). Plain Markdown is in markdown.test.js.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { expandMentions, shiftStyles } from "../../src/zalo/format/mentions.js";
import { STYLE, looksLikeMarkdown, markdownToZalo, simpleMarkup } from "../../src/zalo/format/markdown.js";
import { checkRanges } from "../../src/zalo/format/ranges.js";
import { checkTableSync } from "../helpers/table.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

const { red, green, big, small, huge, underline } = STYLE;
/** The code as it is sent: `ind_20` for two levels. */
const codeOf = (s) => (s.st === STYLE.indent ? `ind_${s.indentSize}0` : s.st);
/** The words each style covers: [["b", "bold"], ...]. */
const covered = ({ text, styles }) => styles.map((s) => [codeOf(s), text.slice(s.start, s.start + s.len)]);
/** Rows of [what, written, text, covered words], through one of the converters. */
const check = (convert, rows) =>
    checkTableSync(
        rows,
        ([what]) => what,
        ([, written, text, styles]) => {
            const r = convert(written);
            assert.equal(r.text, text);
            assert.deepEqual(covered(r), styles);
            const sent = r.styles.map((s) => ({ start: s.start, len: s.len, st: codeOf(s) }));
            assert.equal(checkRanges(r.text, { styles: sent }).error, null, "ranges Zalo's rules accept");
        },
    );

describe("tags", () => {
    it("each tag is its style, alone, nested and around Markdown", () => {
        check(markdownToZalo, [
            ["a color", "a {red}b{/red} c", "a b c", [[red, "b"]]],
            [
                "sizes and underline",
                "{small}s{/small} {big}b{/big} {huge}h{/huge} {underline}u{/underline}",
                "s b h u",
                [
                    [small, "s"],
                    [big, "b"],
                    [huge, "h"],
                    [underline, "u"],
                ],
            ],
            [
                "tags and Markdown inside a tag",
                "{red}**a** {big}b{/big}{/red}",
                "a b",
                [
                    ["b", "a"],
                    [big, "b"],
                    [red, "a b"],
                ],
            ],
            [
                "a tag inside bold",
                "**a {red}b{/red} c**",
                "a b c",
                [
                    [red, "b"],
                    ["b", "a b c"],
                ],
            ],
            [
                "the inner color holds, the outer one is cut around it",
                "{red}a {green}b{/green} c{/red}",
                "a b c",
                [
                    [green, "b"],
                    [red, "a "],
                    [red, " c"],
                ],
            ],
            [
                "a size inside a heading",
                "# a {small}b{/small}",
                "a b",
                [
                    [small, "b"],
                    [big, "a "],
                    ["b", "a b"],
                ],
            ],
            ["an emoji beside it", "😀{red}đỏ 😀{/red}😀", "😀đỏ 😀😀", [[red, "đỏ 😀"]]],
        ]);
    });

    it("the older {red:text} still works, and may hold another tag", () => {
        check(markdownToZalo, [
            ["as before", "{red:stop} now", "stop now", [[red, "stop"]]],
            [
                "another one inside",
                "{red:a {big:b} c}",
                "a b c",
                [
                    [big, "b"],
                    [red, "a b c"],
                ],
            ],
            ["a brace inside", "{red:a { b}", "a { b", [[red, "a { b"]]],
        ]);
    });

    it("what is not a closed tag stays as typed", () => {
        for (const text of [
            "{red}open",
            "closed{/red}",
            '{"red":1}',
            "{name} and {blue}x{/blue}",
            "{red}{/red}",
            "{Red}x{/Red}",
            "a\n{red}{/red}\nb",
        ])
            assert.deepEqual(markdownToZalo(text), { text, styles: [] });
        check(markdownToZalo, [
            ["in code", "`{red}x{/red}`", "{red}x{/red}", []],
            ["escaped", "\\{red}x{/red}", "{red}x{/red}", []],
            ["one never closed inside a closed one", "{red}a {big}b{/red}", "a {big}b", [[red, "a {big}b"]]],
        ]);
    });

    it("a tag over several lines colors each, and the lists and headings in it stay", () => {
        check(markdownToZalo, [
            [
                "in front of a list",
                "{red}- a\n- b{/red}\nc",
                "a\nb\nc",
                [
                    [red, "a"],
                    ["lst_1", "a"],
                    [red, "b"],
                    ["lst_1", "b"],
                ],
            ],
            [
                "on lines of its own, which are not shown",
                "{red}\n### T\n\nx\n{/red}\ny",
                "T\n\nx\ny",
                [
                    [red, "T"],
                    ["b", "T"],
                    [red, "x"],
                ],
            ],
            ["the number is held too", "{red}5. a{/red}", "5. a", [[red, "5. a"]]],
            [
                "a code block between is left alone",
                "{red}a\n```\n{/red}\n```\nb{/red}",
                "a\n{/red}\nb",
                [
                    [red, "a"],
                    [red, "b"],
                ],
            ],
        ]);
    });

    it("a tag around a mention covers the name put in", () => {
        const r = markdownToZalo("{red}Chào @[123]{/red} 😀 {big}ạ{/big}");
        const named = expandMentions(r.text, () => "Trần Bích Ngọc");
        const styles = shiftStyles(r.styles, named.edits);
        assert.deepEqual(covered({ text: named.text, styles }), [
            [red, "Chào @Trần Bích Ngọc"],
            [big, "ạ"],
        ]);
    });

    it("a text of thousands of tags, open or nested, is read in linear time", () => {
        const n = 20_000;
        const started = Date.now();
        assert.equal(markdownToZalo("{red}".repeat(n)).text.length, 5 * n);
        markdownToZalo("{red:".repeat(n) + "}");
        markdownToZalo("{red}".repeat(n) + "{/red}".repeat(n));
        assert.ok(Date.now() - started < 5000);
    });

    it("looksLikeMarkdown knows them", () => {
        assert.equal(looksLikeMarkdown("{red}x{/red}"), true);
        assert.equal(looksLikeMarkdown("{red:x}"), true);
        assert.equal(looksLikeMarkdown("{red} x {name}"), false);
    });
});

describe("lines", () => {
    it("a quote is indented, one level for each >, with what it holds", () => {
        check(markdownToZalo, [
            [
                "levels",
                "> a\n>> b",
                "a\nb",
                [
                    ["ind_10", "a"],
                    ["ind_20", "b"],
                ],
            ],
            [
                "a list in it",
                "> - a\n>   - b",
                "a\nb",
                [
                    ["lst_1", "a"],
                    ["ind_10", "a"],
                    ["lst_1", "b"],
                    ["ind_20", "b"],
                ],
            ],
            ["no deeper than Zalo draws", ">>>>>>> a", "a", [["ind_50", "a"]]],
        ]);
    });

    it("a list goes three levels deep under the first, and an indented line stands under its item", () => {
        check(markdownToZalo, [
            [
                "depth",
                "        - a",
                "a",
                [
                    ["lst_1", "a"],
                    ["ind_30", "a"],
                ],
            ],
            [
                "a line that goes on",
                "- a\n  more\nend",
                "a\nmore\nend",
                [
                    ["lst_1", "a"],
                    ["ind_10", "more"],
                ],
            ],
            ["spaces elsewhere stay", "a\n  b", "a\n  b", []],
        ]);
    });

    it("a code block keeps its indent, as fixed spaces", () => {
        assert.equal(markdownToZalo("```\nif x:\n    y  z\n```").text, "if x:\n\u00a0\u00a0\u00a0\u00a0y  z");
    });

    it("two marks side by side are both read", () => {
        check(markdownToZalo, [
            [
                "italic beside strike",
                "~~a~~*b*",
                "ab",
                [
                    ["s", "a"],
                    ["i", "b"],
                ],
            ],
        ]);
    });
});

describe("simpleMarkup (msg send --md)", () => {
    it("two kinds in either order keep their places; __x__ is underline; the rest stays as typed", () => {
        check(simpleMarkup, [
            [
                "italic first",
                "*it* **b**",
                "it b",
                [
                    ["i", "it"],
                    ["b", "b"],
                ],
            ],
            [
                "bold first",
                "**b** *it*",
                "b it",
                [
                    ["b", "b"],
                    ["i", "it"],
                ],
            ],
            [
                "strike, underline, a tag",
                "~~s~~ __u__ {red:r} {big}g{/big}",
                "s u r g",
                [
                    ["s", "s"],
                    [underline, "u"],
                    [red, "r"],
                    [big, "g"],
                ],
            ],
            ["inside a word", "a__b__c", "abc", [[underline, "b"]]],
            ["not Markdown", "- a\n# b\n1. c `d` [e](f) _g_ C:\\*h", "- a\n# b\n1. c `d` [e](f) _g_ C:\\*h", []],
        ]);
    });
});

describe("numbered lists", () => {
    /** The text, and each line that is a list item: its line, list code and level. */
    const listOf = (written, o) => {
        const { text, styles } = markdownToZalo(written, o);
        const items = styles
            .filter((s) => s.st.startsWith("lst_"))
            .map((s) => {
                const level = styles.find((x) => x.st === "ind_$" && x.start === s.start)?.indentSize ?? 0;
                return `${text.slice(s.start, s.start + s.len)} ${s.st} ${level}`;
            });
        return [text, items];
    };

    it("consecutive lines numbered as Zalo will number them become its own list", () => {
        checkTableSync(
            [
                ["1. a\n2. **b**\n3. c", "a\nb\nc", ["a lst_2 0", "b lst_2 0", "c lst_2 0"]],
                ["1. a\n  1. x\n  2. y\n2. b", "a\nx\ny\nb", ["a lst_2 0", "x lst_2 1", "y lst_2 1", "b lst_2 0"]],
                ["1. a\n  - x\n2. b", "a\nx\nb", ["a lst_2 0", "x lst_1 1", "b lst_2 0"]],
                ["{red}1. a\n2. b{/red}", "a\nb", ["a lst_2 0", "b lst_2 0"]],
            ],
            ([written]) => written,
            ([written, text, items]) => assert.deepEqual(listOf(written), [text, items]),
        );
    });

    it("any other number stays as typed, since Zalo would show a different one", () => {
        const typed = [
            "1. one",
            "2. a\n3. b",
            "1. a\n2. b\n5. c",
            "1. a\n\n2. b",
            "1) a\n2) b",
            "1. a\n2. ",
            "1. a\n1. b",
        ];
        checkTableSync(
            [...typed, "1.5 a\n2.5 b", "2026. a\n2027. b"],
            (written) => written,
            (written) => assert.deepEqual(listOf(written), [written, []]),
        );
        assert.deepEqual(listOf("1. a\n2. b", { numbers: false }), ["1. a\n2. b", []]);
        assert.deepEqual(listOf("```\n1. a\n2. b\n```"), ["1. a\n2. b", []]);
    });
});
