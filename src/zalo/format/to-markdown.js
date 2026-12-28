/**
 * A styled Zalo text as Markdown: the way back of ./markdown.js, for a reader that sees only words.
 *
 * Zalo keeps bullets, numbers, indents and styles beside the text (`styles`), so `text` alone does not show a list or
 * what is red. This writes them in, in the syntax an agent writes itself (Markdown and Zalo's tags), so sending the
 * result gives the same message back. A character that would be read as a mark is escaped; a style code nobody can
 * write is left out. What cannot be written at all: an empty list item's bullet, and a list item of several lines,
 * whose further lines come back as indented ones.
 *
 * Pure: no I/O.
 */
import { STYLE, TAG_ST, markdownToZalo } from "./markdown.js";

/** The tag each code is written with. */
const TAG_OF = new Map(Object.entries(TAG_ST).map(([name, st]) => [st, name]));
/** What a character can have, the outer mark first. */
const KINDS = ["f", "c", "u", "s", "b", "i"];
const EMPHASIS = new Set(["s", "b", "i"]);
const MAX_LIST_DEPTH = 3;
/** Far past what one Zalo message holds (3000 bytes with its styles): a made-up giant must not keep the daemon busy. */
const MAX_LENGTH = 20_000;
const MAX_STYLES = 1000;
/** Anything that could make a line read as more than its words. */
const MARKS = /[\\`*_{[<~]|^\s*(?:[-+#>|=]|\d+[.)])/;
const TAG_WORD = new RegExp(`\\{(?=/?(?:${[...TAG_OF.values()].join("|")})[:}])`, "g");

/** A line that starts with a number as typed, behind an indent's marks and the tags around it. */
const TYPED_NUMBER = /^((?:>|\s|\{\w+\})*)(\d{1,9})(?=\.(?:\s|$))/;
const LIST_LINE = /^(?:>|\s|\{\w+\})*(?:[-*+]|\d{1,9}\.)(?:\s|$)/;

const codesOf = (s) =>
    s.st === STYLE.indent
        ? [`ind_${s.indentSize ?? 1}0`]
        : String(s.st ?? "")
              .split(",")
              .map((c) => c.trim())
              .filter(Boolean);

/** Which of {@link KINDS} a code is, or null: one that no mark writes. */
function kindOf(code) {
    if (code.length === 1) return KINDS.includes(code) && code !== "f" && code !== "c" ? code : null;
    return TAG_OF.has(code) ? code[0] : null;
}

/**
 * What each character has: `{kind: code}` by place. Of two colors (or sizes) on one, the shorter range's holds.
 *
 * @param {number} length
 * @param {object[]} styles
 * @returns {Record<string, Array<string|undefined>>}
 */
function looksOf(length, styles) {
    const looks = {};
    for (const s of styles.toSorted((a, b) => b.len - a.len))
        for (const code of codesOf(s)) {
            const kind = kindOf(code);
            if (!kind) continue;
            looks[kind] ??= new Array(length);
            looks[kind].fill(code, s.start, s.start + s.len);
        }
    return looks;
}

/** The runs of one line: `{kind, code, from, to}` in the line's own places; emphasis without the spaces at its ends. */
function runsOf(line, at, looks) {
    const runs = [];
    for (const [kind, by] of Object.entries(looks))
        for (let from = 0; from < line.length;) {
            const code = by[at + from];
            let to = from + 1;
            while (to < line.length && by[at + to] === code) to++;
            if (code) {
                const run = { kind, code, from, to };
                if (EMPHASIS.has(kind)) {
                    while (run.from < run.to && /\s/.test(line[run.from])) run.from++;
                    while (run.to > run.from && /\s/.test(line[run.to - 1])) run.to--;
                }
                if (run.to > run.from) runs.push(run);
            }
            from = to;
        }
    return runs;
}

/** The words of a line with the marks of its runs around them. */
function marked(line, runs, { escape, italic }) {
    const open = ({ kind, code }) =>
        kind === "b" ? "**" : kind === "i" ? italic : kind === "s" ? "~~" : `{${TAG_OF.get(code)}}`;
    const close = (r) => (EMPHASIS.has(r.kind) ? open(r) : open(r).replace("{", "{/"));
    const cuts = [...new Set([0, line.length, ...runs.flatMap((r) => [r.from, r.to])])].sort((a, b) => a - b);
    const stack = [];
    let out = "";
    for (const [i, at] of cuts.entries()) {
        // Close down to the outermost run that ends here, then open again what goes on.
        const ends = stack.findIndex((r) => r.to === at);
        const again = ends === -1 ? [] : stack.splice(ends);
        for (const r of again.toReversed()) out += close(r);
        const starts = [...again.filter((r) => r.to > at), ...runs.filter((r) => r.from === at)];
        starts.sort((a, b) => b.to - a.to || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
        for (const r of starts) {
            out += open(r);
            stack.push(r);
        }
        if (i < cuts.length - 1) out += escape(line.slice(at, cuts[i + 1]), !line.slice(0, at).trim());
    }
    return out;
}

const plainTags = (s) => s.replace(TAG_WORD, "\\{");
/** A mark at the line's start kept as a character: `\- `, `1\. `. */
const lineStart = (s) => s.replace(/^(\s*)(?:(\d+)(?=[.)])|(?=[-+*#>|~`_=]))/, (_, space, n) => `${space}${n ?? ""}\\`);
const ESCAPES = [
    plainTags,
    (s, first) => (first ? lineStart(plainTags(s)) : plainTags(s)),
    (s, first) => {
        const all = s.replace(/[\\`*_{[<~]/g, "\\$&");
        return first && !/^\s*[\\`*_{[<~]/.test(s) ? lineStart(all) : all;
    },
];

/** Whether `written`, read as a line, gives these words with these looks (spaces aside). */
function readsAs(written, prefix, line, at, looks) {
    const back = markdownToZalo(prefix + written);
    if (back.text !== line) return false;
    const got = looksOf(line.length, back.styles);
    return KINDS.every((k) => {
        for (let i = 0; i < line.length; i++)
            if (!/\s/.test(line[i]) && looks[k]?.[at + i] !== got[k]?.[i]) return false;
        return true;
    });
}

/**
 * One line's words as Markdown: the plainest writing that reads back as they are. Should none do (marks that touch in
 * a way Markdown cannot tell apart), the italics go, then all emphasis.
 */
function wordsOf(line, at, looks, prefix) {
    const runs = runsOf(line, at, looks);
    if (!runs.length && !MARKS.test(line)) return line;
    for (const escape of ESCAPES)
        for (const italic of ["_", "*"]) {
            const out = marked(line, runs, { escape, italic });
            if (readsAs(out, prefix, line, at, looks)) return out;
            if (!runs.some((r) => r.kind === "i")) break;
        }
    const escape = ESCAPES.at(-1);
    const upright = marked(
        line,
        runs.filter((r) => r.kind !== "i"),
        { escape, italic: "" },
    );
    if (markdownToZalo(prefix + upright).text === line) return upright;
    return marked(
        line,
        runs.filter((r) => !EMPHASIS.has(r.kind)),
        { escape, italic: "" },
    );
}

/**
 * How each line is laid out: its list, indent level and number, and whether it goes on with the item above it.
 *
 * Zalo numbers a list itself: from 1, again after a line outside any list, and a deeper list again under each item.
 */
function layoutOf(lines, styles) {
    const ranges = styles
        .map((s) => ({ from: s.start, to: s.start + s.len, codes: codesOf(s) }))
        .filter((r) => r.codes.some((c) => /^(lst_[12]|ind_[1-5]0|br)$/.test(c)))
        .sort((a, b) => a.to - a.from - (b.to - b.from));
    const numbers = [];
    let before = null;
    return lines.map(({ from, to }) => {
        // The shortest range that covers the line decides, for each kind.
        const over = ranges.filter((r) => r.from <= from && r.to >= to && (r.to > r.from ? r.to > from : from === to));
        const find = (re) => {
            const r = over.find((x) => x.codes.some((c) => re.test(c)));
            return r ? { r, code: r.codes.find((c) => re.test(c)) } : null;
        };
        const list = find(/^lst_/);
        const level = Number(find(/^ind_/)?.code.slice(4, 5) ?? 0);
        const goesOn = before?.list ? Boolean(find(/^br$/)) || (list && list.r === before.range) : false;
        const own = list && !goesOn;
        const row = { list: Boolean(list) || goesOn, range: list?.r ?? null, level, goesOn, bullet: false, number: 0 };
        if (own) {
            numbers.length = Math.min(numbers.length, level + (list.code === "lst_2" ? 1 : 0));
            if (list.code === "lst_2") row.number = numbers[level] = (numbers[level] ?? 0) + 1;
            else row.bullet = true;
        } else if (!row.list) numbers.length = 0;
        before = row;
        return row;
    });
}

/**
 * A text and its styles, as `zalo_get_history` gives them, as Markdown; null when no style of it can be written (or it is far too
 * large to be a message).
 *
 * @param {string} text
 * @param {Array<{start: number, len: number, st: string}>} styles
 * @returns {string|null}
 */
export function zaloToMarkdown(text, styles) {
    if (text.length > MAX_LENGTH || styles.length > MAX_STYLES) return null;
    let at = 0;
    const lines = text.split("\n").map((line) => {
        const from = at;
        at += line.length + 1;
        return { line, from, to: from + line.length };
    });
    const looks = looksOf(text.length, styles);
    const layout = layoutOf(lines, styles);
    if (!Object.keys(looks).length && !layout.some((l) => l.list || l.level)) return null;
    const out = lines.map(({ line, from }, i) => {
        const { bullet, number, goesOn, level } = layout[i];
        if (bullet || number) {
            const quotes = level > MAX_LIST_DEPTH ? `${">".repeat(level - MAX_LIST_DEPTH)} ` : "";
            const lead = quotes + "  ".repeat(Math.min(level, MAX_LIST_DEPTH));
            return `${lead}${bullet ? "-" : `${number}.`} ${wordsOf(line, from, looks, "- ")}`;
        }
        if (!line) return line;
        if (goesOn) return "  ".repeat(level + 1) + wordsOf(line, from, looks, "> ");
        const lead = level ? `${">".repeat(level)} ` : "";
        const all = (kind, code) => {
            for (let c = from; c < from + line.length; c++) if (looks[kind]?.[c] !== code) return false;
            return true;
        };
        if (all("b", STYLE.bold) && all("f", STYLE.big)) {
            const rest = { ...looks, b: [], f: [] };
            const title = `# ${wordsOf(line, from, rest, "- ")}`;
            if (readsAs(title, lead, line, from, looks)) return lead + title;
        }
        return lead + wordsOf(line, from, looks, lead);
    });
    // A typed number beside a list, or a typed 1. with another number under it, would become part of a list Zalo counts.
    const isList = (i) => Boolean(layout[i]?.bullet || layout[i]?.number);
    return out
        .map((line, i) => {
            const typed = isList(i) ? null : TYPED_NUMBER.exec(line);
            if (!typed) return line;
            const joins =
                isList(i - 1) || isList(i + 1) || (Number(typed[2]) === 1 && LIST_LINE.test(out[i + 1] ?? ""));
            return joins ? `${typed[1]}${typed[2]}\\${line.slice(typed[0].length)}` : line;
        })
        .join("\n");
}
