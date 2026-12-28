/**
 * Text sent with its `styles` and `mentions` as ranges, in the shape the history returns: checked against the text,
 * moved for the assistant's mark, cut when the text is split, and handed to Zalo unchanged otherwise.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { findNonMembers } from "../../src/core/known-ids.js";
import { messageExtras } from "../../src/core/message-extras.js";
import { prefixMark } from "../../src/mcp/agents.js";
import { botSendRefusal } from "../../src/mcp/bot-threads.js";
import { ID_GUARDS } from "../../src/mcp/known-id-guard.js";
import { checkRanges, numberingRestarts } from "../../src/zalo/format/ranges.js";
import { splitMessage } from "../../src/zalo/format/split-message.js";
import { IMAGES } from "../fixtures/index.js";
import { checkOffline, requestsTo, seedAccount, seedThread } from "./support/offline-cli.js";
import { tool } from "./support/mcp-send-harness.js";

const PEER = "300000000000000051";
const GROUP = "200000000000000051";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
    seedAccount();
    seedThread(PEER, "dm");
    seedThread(GROUP, "group");
});

const s = (start, len, st) => ({ start, len, st });
const errorOf = (text, ranges) => checkRanges(text, ranges).error;

describe("checkRanges", () => {
    it("takes every style Zalo has, joined codes and an empty list item, and changes none of them", () => {
        const text = "one\ntwo\n\nfour";
        const styles = [
            s(0, 3, "b,i,u,s,c_db342e,f_20"),
            s(4, 3, "lst_1"),
            s(8, 0, "lst_2"),
            s(9, 4, "lst_2,ind_10"),
            s(9, 2, "c_15a85f"),
            s(11, 2, "f_13"),
        ];
        const out = checkRanges(text, { styles });
        assert.equal(out.error, null);
        assert.deepEqual(out.styles, styles);
    });

    it("refuses a range outside the text, inside an emoji, empty, or with an unknown code, and names it", () => {
        assert.match(errorOf("hello", { styles: [s(0, 5, "b"), s(3, 5, "b")] }), /^styles\[1\]: it ends at 8, past/);
        assert.match(errorOf("a😀b", { styles: [s(0, 2, "b")] }), /^styles\[0\]: it cuts an emoji/);
        assert.equal(errorOf("a😀b", { styles: [s(1, 2, "b")] }), null, "an emoji counts as 2");
        assert.match(errorOf("hello", { styles: [s(1, 0, "b")] }), /len is 0/);
        for (const st of ["bold", "b,zz", "f_40", "ind_15", "ind_$", "lst_3", "c_red"])
            assert.match(errorOf("hello", { styles: [s(0, 5, st)] }), /unknown style code/, st);
        assert.match(errorOf("hello", { styles: [s(0, 5, " , ")] }), /names no style/);
        assert.match(errorOf("hello", { styles: [s(-1, 2, "b")] }), /whole numbers/);
    });

    it("a list or an indent covers a whole line", () => {
        assert.match(errorOf("one two\nthree", { styles: [s(0, 3, "lst_1")] }), /whole lines/);
        assert.equal(errorOf("one two\nthree", { styles: [s(4, 9, "ind_10,b")] }), null, "covers the second line");
        assert.equal(errorOf("one two\nthree", { styles: [s(0, 13, "lst_1")] }), null, "one item of two lines");
    });

    it("styles may overlap, two colors, sizes, list kinds or indents of the same text may not", () => {
        assert.equal(errorOf("hello", { styles: [s(0, 4, "b"), s(2, 3, "i"), s(0, 5, "c_db342e")] }), null);
        assert.equal(errorOf("hello", { styles: [s(0, 2, "c_db342e"), s(2, 3, "c_15a85f")] }), null, "side by side");
        assert.match(errorOf("hello", { styles: [s(0, 3, "c_db342e"), s(2, 3, "c_15a85f")] }), /two colors/);
        assert.match(errorOf("hello", { styles: [s(0, 5, "f_13"), s(2, 1, "f_18")] }), /two sizes/);
        assert.match(errorOf("hello", { styles: [s(0, 5, "lst_1"), s(0, 5, "lst_2")] }), /two list kinds/);
        assert.match(errorOf("hello", { styles: [s(0, 5, "ind_10,ind_20")] }), /two indents/);
    });

    it("a mention covers an @name, names a user, and overlaps no other", () => {
        const m = (start, len, userId) => ({ start, len, userId });
        assert.deepEqual(checkRanges("hi @An @All", { mentions: [m(7, 4, "-1"), m(3, 3, "12")] }).mentions, [
            { pos: 3, len: 3, uid: "12" },
            { pos: 7, len: 4, uid: "-1" },
        ]);
        assert.match(errorOf("hi @An", { mentions: [m(0, 2, "12")] }), /covers "@"/);
        assert.match(errorOf("hi @An", { mentions: [m(3, 9, "12")] }), /^mentions\[0\]: it ends/);
        assert.match(errorOf("hi @An", { mentions: [m(3, 3, "An")] }), /userId/);
        assert.match(errorOf("@An@Bo", { mentions: [m(0, 5, "1"), m(3, 3, "2")] }), /overlap/);
    });
});

describe("the mark and the split", () => {
    it("the mark moves inline styles; the first line's list item grows over it, or it would lose its number", () => {
        const styles = [s(0, 3, "lst_2,b"), s(4, 3, "lst_2")];
        const out = prefixMark({ text: "one\ntwo", styles, mentions: [] }, "🤖 Dev:");
        const n = "🤖 Dev: ".length;
        assert.deepEqual(out.styles, [s(0, n + 3, "lst_2"), s(n, 3, "b"), s(n + 4, 3, "lst_2")]);
        assert.equal(checkRanges(out.text, { styles: out.styles }).error, null);
    });

    it("each part's ranges name the same words, and an empty item survives", () => {
        const lines = Array.from({ length: 120 }, (_, i) => (i === 3 ? "" : `item number ${i}`));
        const text = lines.join("\n");
        let at = 0;
        const styles = lines.map((l) => {
            const r = s(at, l.length, "lst_2");
            at += l.length + 1;
            return r;
        });
        const parts = splitMessage({ text, styles });
        assert.ok(parts.length > 1);
        for (const p of parts) {
            assert.equal(checkRanges(p.text, { styles: p.styles }).error, null);
            assert.equal(p.styles.length, p.text.split("\n").length);
        }
        assert.equal(numberingRestarts(parts), true);
        assert.equal(numberingRestarts([{ text: "a", styles: [s(0, 1, "lst_2")] }]), false);
        assert.equal(
            numberingRestarts([
                { text: "a", styles: [s(0, 1, "lst_1")] },
                { text: "b", styles: [s(0, 1, "lst_1")] },
            ]),
            false,
        );
    });
});

describe("zalo_send_message with styles and mentions", () => {
    const text = "**as is** @An 😀 @[123]";
    const styles = [s(2, 5, "b,c_db342e"), s(14, 2, "f_20")];
    const mentions = [{ start: 10, len: 3, userId: "77" }];

    it("sends the text as written with the ranges, whatever the default format", async () => {
        const { sent, call } = tool();
        const { body, text: raw } = await call({ threadId: "g1", text, styles, mentions });
        assert.ok(body, raw);
        assert.equal(sent[0].content.msg, text);
        assert.deepEqual(sent[0].content.styles, styles);
        assert.deepEqual(sent[0].content.mentions, [{ pos: 10, len: 3, uid: "77" }]);
    });

    it("what the history returns goes back out unchanged", async () => {
        const raw_data = JSON.stringify({
            content: { title: text, params: JSON.stringify({ styles, ver: 0 }) },
            mentions: [{ uid: "77", pos: 10, len: 3, type: 0 }],
        });
        const read = messageExtras({ msgId: "m1", type: "text", text, raw_data });
        assert.deepEqual(read.styles, styles);
        assert.deepEqual(read.mentions, mentions);
        const { sent, call, tools } = tool();
        const args = { threadId: "g1", text, styles: read.styles, mentions: read.mentions };
        assert.equal(tools.get("zalo_send_message").meta.inputSchema.safeParse(args).success, true);
        await call(args);
        assert.deepEqual(sent[0].content.styles, styles);
    });

    it("a bad range and a mention in a DM are refused, and nothing is sent", async () => {
        const { sent, call } = tool();
        const bad = await call({ threadId: "g1", text: "hi", styles: [s(0, 9, "b")] });
        assert.match(bad.text, /styles\[0\].*Nothing was sent/);
        const dm = await call({ threadId: "u1", threadType: "dm", text, mentions });
        assert.match(dm.text, /only work in a group/);
        assert.equal(sent.length, 0);
    });

    it("someone who is not in the group is refused, unless the list is short or allowUnknown says so", async () => {
        const list = (memVerList, totalMember) => ({
            getOwnId: () => "1",
            getGroupInfo: async () => ({ gridInfoMap: { g7: { memVerList, totalMember } } }),
        });
        const short = tool({ api: list(["5_0"], 3) });
        await short.call({ threadId: "g7", text, mentions });
        assert.equal(short.sent.length, 1, "Zalo listed 1 of 3: nothing is proven");
        // A new account id, so the member list above is not reused.
        const whole = tool({ api: { ...list(["5_0"], 1), getOwnId: () => "2" } });
        assert.match((await whole.call({ threadId: "g7", text, mentions })).text, /Not in this group: 77/);
        assert.equal(whole.sent.length, 0);
        await whole.call({ threadId: "g7", text, mentions, allowUnknown: true });
        assert.equal(whole.sent.length, 1);
    });

    it("a member who joined after the list was read is found by a second read", async () => {
        let reads = 0;
        const api = {
            getGroupInfo: async () => {
                const memVerList = reads++ ? ["5_0", "77_0"] : ["5_0"];
                return { gridInfoMap: { g8: { memVerList, totalMember: memVerList.length } } };
            },
        };
        assert.deepEqual(await findNonMembers(api, "3", "g8", ["5", "-1", "3"]), []);
        assert.deepEqual(await findNonMembers(api, "3", "g8", ["77"]), []);
        assert.equal(reads, 2);
    });

    it("the schema refuses what cannot go together", () => {
        const { tools } = tool();
        const { inputSchema } = tools.get("zalo_send_message").meta;
        const why = (args) => {
            const r = inputSchema.safeParse({ threadId: "g1", ...args });
            return r.success ? null : r.error.issues.map((i) => i.message).join(" ");
        };
        assert.equal(why({ text, styles, mentions, format: "plain" }), null);
        assert.match(why({ text, styles, format: "markdown" }), /format "markdown"/);
        assert.match(why({ sticker: "hi", styles }), /need `text`/);
        assert.equal(why({ text, link: "https://example.com", styles }), null, "they go first, as their own message");
        assert.equal(why({ text, link: "https://example.com", mentions }), null);
        assert.notEqual(why({ text, styles: [{ start: 0, len: 1, st: "b", extra: 1 }] }), null);
    });

    it("a styled caption of a picture asks for its own message; an unstyled one stays on the picture", async () => {
        const { sent, call } = tool();
        const files = [IMAGES.png.path];
        const styled = await call({ threadId: "g1", text: "look", styles: [s(0, 4, "b")], files });
        assert.ok(styled.body, styled.text);
        assert.equal(sent[0].content.captionApart, true);
        assert.deepEqual(sent[0].content.styles, [s(0, 4, "b")]);
        await call({ threadId: "g1", text: "look", files });
        assert.equal(sent[1].content.captionApart, undefined);
    });

    it("a numbered list cut in two says its numbers start again", async () => {
        const { call } = tool();
        const lines = Array.from({ length: 120 }, (_, i) => `item number ${i}`);
        let at = 0;
        const list = lines.map((l) => {
            const r = s(at, l.length, "lst_2");
            at += l.length + 1;
            return r;
        });
        const { body } = await call({ threadId: "g1", text: lines.join("\n"), styles: list });
        assert.ok(body.splitInto > 1);
        assert.match(JSON.stringify(body.warnings), /numbers start again/);
    });

    it("the known-id guard checks each mention, and a bot conversation refuses ranges", () => {
        const ids = ID_GUARDS.zalo_send_message({ threadId: "9", text, mentions });
        assert.ok(ids.some((i) => i.id === "77" && i.group === "9"));
        assert.match(botSendRefusal({ text, styles }), /BOT_UNSUPPORTED.*styles/);
        assert.match(botSendRefusal({ text, mentions }), /BOT_UNSUPPORTED.*mentions/);
    });
});

describe("msg send --md", () => {
    it("puts each style on its own words when two kinds are mixed", async () => {
        await checkOffline(["msg", "send", PEER, "*it* **b** {red}c{/red}", "--md"], {}, (r) => {
            const [hit] = requestsTo(r.requests, "/api/message/sms");
            assert.ok(hit, r.all);
            assert.equal(hit.params.message, "it b c");
            assert.deepEqual(JSON.parse(hit.params.textProperties).styles, [
                s(0, 2, "i"),
                s(3, 1, "b"),
                s(5, 1, "c_db342e"),
            ]);
        });
    });
});

describe("msg send --styles / --mentions", () => {
    it("puts the ranges on the wire and leaves the text alone", async () => {
        const styles = [s(0, 2, "b"), s(0, 6, "lst_2,ind_10")];
        await checkOffline(["msg", "send", PEER, "**ab**", "--styles", JSON.stringify(styles)], {}, (r) => {
            const [hit] = requestsTo(r.requests, "/api/message/sms");
            assert.ok(hit, r.all);
            assert.equal(hit.params.message, "**ab**");
            assert.deepEqual(JSON.parse(hit.params.textProperties).styles, styles);
        });
    });

    it("tags @All in a group", async () => {
        const mentions = JSON.stringify([{ start: 3, len: 4, userId: "-1" }]);
        await checkOffline(["msg", "send", GROUP, "hi @All", "-t", "1", "--mentions", mentions], {}, (r) => {
            const [hit] = requestsTo(r.requests, "/api/group/mention");
            assert.ok(hit, r.all);
            assert.deepEqual(JSON.parse(hit.params.mentionInfo), [{ pos: 3, uid: "-1", len: 4, type: 1 }]);
        });
    });

    it("refuses a bad range and a mix with --markdown, with nothing sent", async () => {
        for (const extra of [
            ["--styles", '[{"start":0,"len":9,"st":"b"}]'],
            ["--styles", '[{"start":0,"len":2,"st":"b"}]', "--markdown"],
            ["--styles", "{}"],
            ["--mentions", '[{"start":0,"len":2,"userId":"-1"}]'],
        ])
            await checkOffline(["msg", "send", PEER, "@a", ...extra], {}, (r) => {
                assert.notEqual(r.code, 0, r.all);
                assert.deepEqual(requestsTo(r.requests, "/api/message/sms"), []);
            });
    });
});
