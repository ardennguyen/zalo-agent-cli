/**
 * Markdown to Zalo rich text.
 *
 * Zalo shows `**bold**` and `- item` as typed: a message is plain text plus a list of style ranges
 * (`{ start, len, st }`, offsets in UTF-16 code units, the same unit mentions use), and the apps draw bold,
 * bullets and sizes only from those ranges. An AI agent writes Markdown, so its replies arrived with the
 * asterisks and hyphens still in them. This turns the Markdown into the text Zalo should show and the
 * ranges that make it look right.
 *
 * What Zalo sends, measured on real rich-text messages in a local cache, decides the mapping:
 *
 *   - a bullet is the line's text with NO marker, covered whole by `lst_1` (start at the line start, length
 *     of the line without its newline);
 *   - a heading is a bold line (the numbers in "1. Heading" are literal text);
 *   - bold inside a list item is a second, overlapping range.
 *
 * Supported: `**bold**` / `__bold__`, `*italic*` / `_italic_`, `***both***`, `~~strike~~`, `# headings`
 * (bold; `#` and `##` also big), `- * +` bullet lists with nesting, ordered lists (kept as typed, numbers
 * included), `> quotes` (indented, one level for each `>`), `` `code` `` and fenced blocks (markers dropped, content
 * kept as is, its leading spaces as fixed spaces), `[text](url)` (becomes `text (url)`), images, `---` rules
 * (dropped), backslash escapes, and Zalo's own tags: `{red}text{/red}`, orange, yellow, green, big, huge, small and
 * underline, which hold each other and Markdown and may run over several lines. The older `{red:text}` is the same on
 * one line. Tables and anything else are left as typed.
 *
 * It is deliberately conservative where Markdown is ambiguous, because most of what is sent is not
 * Markdown at all: `snake_case_names`, `2 * 3 * 4`, a lone `*`, an unclosed `**` and a `5 > 3` stay exactly
 * as written, and so do `{name}`, `{"red":1}` and a tag that is not closed.
 */

export const STYLE = Object.freeze({
    bold: "b",
    italic: "i",
    underline: "u",
    strike: "s",
    red: "c_db342e",
    orange: "c_f27806",
    yellow: "c_f7b503",
    green: "c_15a85f",
    small: "f_13",
    big: "f_18",
    huge: "f_20",
    list: "lst_1",
    numbers: "lst_2",
    indent: "ind_$",
});

/** The tags, by name: `{red}…{/red}`, and `{red:…}` as `msg send --md` first had them. */
export const TAG_ST = Object.freeze({
    red: STYLE.red,
    orange: STYLE.orange,
    yellow: STYLE.yellow,
    green: STYLE.green,
    small: STYLE.small,
    big: STYLE.big,
    huge: STYLE.huge,
    underline: STYLE.underline,
});

const TAG_NAMES = Object.keys(TAG_ST).join("|");
const TAG = new RegExp(`\\{(/?)(${TAG_NAMES})\\}`, "y");
const OLD_TAG = new RegExp(`\\{(${TAG_NAMES}):`, "y");
const ESCAPE = /[\\`*_{}[\]()#+\-.!~|><]/;
/** Tags inside tags: far more than anyone writes, few enough that a text of nothing but tags costs little. */
const MAX_NESTING = 16;
/** A list goes three levels deep under its first, as in Zalo; an indent may be up to five. */
const MAX_LIST_DEPTH = 3;
const MAX_INDENT = 5;

const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c) => c === undefined || /\s/.test(c);

/** A sticky pattern's match at `at`, or null. */
function matchAt(re, src, at) {
    re.lastIndex = at;
    return re.exec(src);
}

/**
 * Where a thing that is read literally ends, or `at` when none starts there: an escaped character, a code span.
 */
function literalEnd(src, at) {
    if (src[at] === "\\") return at + 1 < src.length && ESCAPE.test(src[at + 1]) ? at + 2 : at;
    if (src[at] !== "`") return at;
    const run = matchAt(/`+/y, src, at)[0];
    const close = src.indexOf(run, at + run.length);
    return close > at + run.length ? close + run.length : at + run.length;
}

/**
 * The tags of one line, in order. The old form's braces are listed too: where its text ends.
 *
 * @param {string} src
 * @param {boolean} literal - whether escapes and code spans are read
 * @returns {{tags: Array<{at: number, len: number, name: string, close: boolean}>, old: Map<number, number>}}
 */
function scanTags(src, literal) {
    const tags = [];
    const old = new Map();
    if (!src.includes("{")) return { tags, old };
    const braces = [];
    for (let i = 0; i < src.length;) {
        const past = literal ? literalEnd(src, i) : i;
        if (past > i) {
            i = past;
            continue;
        }
        if (src[i] === "}" && braces.length) old.set(braces.pop(), i);
        if (src[i] === "{") {
            const m = matchAt(TAG, src, i);
            if (m) {
                tags.push({ at: i, len: m[0].length, name: m[2], close: m[1] === "/" });
                i += m[0].length;
                continue;
            }
            const o = matchAt(OLD_TAG, src, i);
            if (o) {
                braces.push(i);
                i += o[0].length;
                continue;
            }
        }
        i++;
    }
    return { tags, old };
}

/**
 * Which tags belong together: a closing one ends the nearest open one of its name, and one opened in between and not
 * closed is no tag.
 *
 * @template {{name: string, close: boolean}} T
 * @param {T[]} tags - in order
 * @returns {Map<T, T>} the closing tag of each opening one
 */
function pairTags(tags) {
    const pairs = new Map();
    const open = [];
    for (const t of tags) {
        if (!t.close) {
            open.push(t);
            if (open.length > MAX_NESTING) open.shift();
            continue;
        }
        const i = open.findLastIndex((o) => o.name === t.name);
        if (i === -1) continue;
        pairs.set(open[i], t);
        open.length = i;
    }
    return pairs;
}

/** A line's tags as the inline reader wants them: where a closed tag's text begins and ends, by where it opens. */
function readTags(src, literal) {
    const { tags, old } = scanTags(src, literal);
    const closed = new Map(
        [...pairTags(tags)].map(([o, c]) => [o.at, { from: o.at + o.len, to: c.at, end: c.at + c.len }]),
    );
    return { closed, old };
}

const kindOf = (st) => (/^c_/.test(st) ? "c_" : /^f_/.test(st) ? "f_" : null);

/**
 * A style over `[start, start + len)`, cut around the styles of its kind already there (from `since` on): one text has
 * one color and one size, and the inner tag's holds.
 */
function pushAround(styles, since, { start, len, st }) {
    const kind = kindOf(st);
    let at = start;
    const end = start + len;
    if (kind)
        for (const s of styles
            .slice(since)
            .filter((x) => x.st.startsWith(kind))
            .sort((a, b) => a.start - b.start)) {
            if (s.start > at) styles.push({ start: at, len: s.start - at, st });
            at = Math.max(at, s.start + s.len);
        }
    if (end > at) styles.push({ start: at, len: end - at, st });
}

/**
 * One line (or paragraph run) of inline Markdown.
 *
 * @param {string} src
 * @param {{simple?: boolean, depth?: number}} [o] - `simple`: the marks of `msg send --md` only ({@link simpleMarkup});
 *   `depth`: how many old-form tags hold it
 * @returns {{ text: string, styles: Array<{ start: number, len: number, st: string }> }} offsets relative to `text`
 */
export function convertInline(src, { simple = false, depth = 0 } = {}) {
    let out = "";
    const styles = [];
    let i = 0;
    let tags = null;
    /** The tags of `src`, read once and only when it has a brace. */
    const tagsOf = () => (tags ??= readTags(src, !simple));
    const inside = (text, more = 0) => convertInline(text, { simple, depth: depth + more });

    /** Append already-converted text, shifting the styles that came with it. */
    const append = (piece) => {
        for (const s of piece.styles) styles.push({ ...s, start: s.start + out.length });
        out += piece.text;
    };
    const wrap = (inner, ...sts) => {
        const piece = inside(inner);
        const start = out.length;
        const since = styles.length;
        append(piece);
        if (piece.text.length) for (const st of sts) pushAround(styles, since, { start, len: piece.text.length, st });
        return piece.text.length > 0;
    };

    while (i < src.length) {
        const c = src[i];
        const rest = src.slice(i);

        // An @[uid] mention token passes through whole: its brackets are not a link, whatever follows them.
        if (c === "@") {
            const token = /^@\[-?\d+\]/.exec(rest);
            if (token) {
                out += token[0];
                i += token[0].length;
                continue;
            }
        }

        // Backslash escape: the next character is literal.
        if (!simple && c === "\\" && i + 1 < src.length && ESCAPE.test(src[i + 1])) {
            out += src[i + 1];
            i += 2;
            continue;
        }

        // `code`: the content is literal, the backticks go.
        if (!simple && c === "`") {
            const run = /^`+/.exec(rest)[0];
            const close = src.indexOf(run, i + run.length);
            if (close > i + run.length) {
                out += src.slice(i + run.length, close).replace(/^ (.*) $/, "$1");
                i = close + run.length;
                continue;
            }
            out += run;
            i += run.length;
            continue;
        }

        // ![alt](url) and [text](url): Zalo links a bare URL by itself, so the URL stays in the text.
        if (!simple && (c === "!" || c === "[")) {
            const m = /^(!?)\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/.exec(rest);
            if (m) {
                const label = inside(m[2]);
                const url = m[3];
                if (!label.text || label.text === url) out += url;
                else {
                    append(label);
                    out += ` (${url})`;
                }
                i += m[0].length;
                continue;
            }
        }

        // <https://example.com>
        if (!simple && c === "<") {
            const m = /^<((?:https?|mailto):[^>\s]+)>/.exec(rest);
            if (m) {
                out += m[1];
                i += m[0].length;
                continue;
            }
        }

        // {red}text{/red}, and {red:text} on one line. One with nothing in it, or not closed, is text.
        if (c === "{") {
            const tag = matchAt(TAG, src, i);
            const at = tag && !tag[1] ? tagsOf().closed.get(i) : null;
            if (at && wrap(src.slice(at.from, at.to), TAG_ST[tag[2]])) {
                i = at.end;
                continue;
            }
            const old = depth < MAX_NESTING ? matchAt(OLD_TAG, src, i) : null;
            const close = old ? (tagsOf().old.get(i) ?? -1) : -1;
            if (close > i + old?.[0].length && wrap(src.slice(i + old[0].length, close), TAG_ST[old[1]])) {
                i = close + 1;
                continue;
            }
        }

        // Emphasis: *** ** * __ _ ~~
        if (c === "*" || c === "_" || c === "~") {
            const run = /^(\*{1,3}|_{1,2}|~~)/.exec(rest)?.[0];
            if (run) {
                const before = src[i - 1];
                const after = src[i + run.length];
                // An opener has text hugging it on the inside; `_` also must not be inside a word.
                const opens =
                    !isSpace(after) &&
                    !(c === "_" && !simple && isWord(before)) &&
                    !(c === "~" && run.length !== 2) &&
                    !(simple && run === "_");
                if (opens) {
                    const close = findCloser(src, i + run.length, run, tagsOf, simple);
                    if (close !== -1) {
                        const inner = src.slice(i + run.length, close);
                        if (run === "***") wrap(inner, STYLE.bold, STYLE.italic);
                        else if (run === "**") wrap(inner, STYLE.bold);
                        else if (run === "__") wrap(inner, simple ? STYLE.underline : STYLE.bold);
                        else if (run === "~~") wrap(inner, STYLE.strike);
                        else wrap(inner, STYLE.italic);
                        i = close + run.length;
                        continue;
                    }
                }
                out += run;
                i += run.length;
                continue;
            }
        }

        out += c;
        i++;
    }
    return { text: out, styles };
}

/**
 * The index of the delimiter `run` that closes an emphasis opened just before `from`, or -1.
 * A closer has text hugging it on the inside, `_` must not be inside a word, and a code span, a closed tag or a longer
 * run of the same character is skipped.
 */
function findCloser(src, from, run, tagsOf, simple) {
    const ch = run[0];
    for (let j = from; j < src.length; j++) {
        if (!simple && src[j] === "\\") {
            j++;
            continue;
        }
        if (!simple && src[j] === "`") {
            const ticks = matchAt(/`+/y, src, j)[0];
            const end = src.indexOf(ticks, j + ticks.length);
            if (end !== -1) j = end + ticks.length - 1;
            continue;
        }
        if (src[j] === "{") {
            const tag = tagsOf().closed.get(j);
            if (tag) j = tag.end - 1;
            continue;
        }
        if (src[j] !== ch) continue;
        let len = 1;
        while (src[j + len] === ch) len++;
        if (len === run.length && !isSpace(src[j - 1]) && !(ch === "_" && !simple && isWord(src[j + len]))) return j;
        // `**bold *and italic* still bold**`: a nested shorter run opens and closes inside; step over it.
        j += len - 1;
    }
    return -1;
}

const FENCE = /^\s*(```+|~~~+)/;
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})([.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const QUOTES = /^(?:\s{0,3}>\s?)+/;
/** What stands in front of a line's own words: quote marks, then a bullet, a number or a heading's `#`. */
const MARKER = /^(?:\s{0,3}>\s?)*(?:\s*(?:[-*+]|\d{1,9}[.)])\s+|#{1,6}\s+)?/;

/**
 * The lines with every closed tag closed on the line it opened: one that runs over several lines is closed at the end
 * of each and opened again after the next one's marker, so a list or a heading in it is still one. A tag in front of a
 * marker goes behind it, and a line of nothing but tags goes.
 *
 * `plain` is the same line with the tags left in front of its marker, for a number that is sent as it is typed.
 *
 * @param {string[]} lines
 * @param {{fenced?: Set<number>, simple?: boolean}} [o] - `fenced`: the lines of code blocks, left alone
 * @returns {Array<{at: number, text: string, plain: string}>} `at`: the line's place in `lines`
 */
function spreadTags(lines, { fenced = new Set(), simple = false } = {}) {
    const out = lines.map((text, at) => ({ at, text, plain: text }));
    if (!lines.some((l) => l.includes("{/"))) return out;
    const perLine = lines.map((l, at) => (fenced.has(at) ? [] : scanTags(l, !simple).tags));
    const pairs = pairTags(perLine.flat());
    const ends = new Set(pairs.values());
    const used = (t) => pairs.has(t) || ends.has(t);
    const open = [];
    return out.flatMap((row, at) => {
        const line = lines[at];
        const tags = perLine[at];
        const carried = open.map((name) => `{${name}}`).join("");
        if (!tags.some(used) && !carried) return [row];
        if (fenced.has(at) || (!simple && RULE.test(line)) || !line.trim()) return [row];

        // The words with the tags that count, and the others kept from being read as tags.
        const lead = /^\s*/.exec(line)[0];
        let first = lead.length;
        let opened = "";
        while (tags.length && tags[0].at === first && pairs.has(tags[0])) {
            const t = tags.shift();
            open.push(t.name);
            opened += line.slice(t.at, t.at + t.len);
            first += t.len;
        }
        const rest = lead + line.slice(first);
        const marker = simple ? lead : MARKER.exec(rest)[0] || lead;
        let body = "";
        let bare = "";
        let from = first;
        for (const t of tags) {
            const before = line.slice(from, t.at);
            const word = line.slice(t.at, t.at + t.len);
            bare += before + (used(t) ? "" : word);
            body += before + (used(t) || simple ? word : `\\${word}`);
            from = t.at + t.len;
            if (pairs.has(t)) open.push(t.name);
            else if (ends.has(t)) open.pop();
        }
        body += line.slice(from);
        bare += line.slice(from);
        // On its own line, a tag that holds other lines is not shown; `{red}{/red}` holds nothing and stays.
        if (!bare.trim()) return carried || open.length ? [] : [row];
        const closing = open.map((name) => `{/${name}}`).toReversed();
        const whole = lead + body;
        const quote = QUOTES.exec(rest)?.[0] ?? lead;
        return [
            {
                at,
                text: marker + carried + opened + whole.slice(marker.length) + closing.join(""),
                plain: quote + carried + opened + whole.slice(quote.length) + closing.join(""),
            },
        ];
    });
}

/**
 * The marks of `msg send --md`: `**bold**`, `*italic*`, `***both***`, `__underline__`, `~~strike~~` and the tags. Lists,
 * headings, links, code and backslashes stay as typed, unlike in {@link markdownToZalo}, and `__` counts inside a word.
 *
 * @param {string} text
 * @returns {{ text: string, styles: Array<{ start: number, len: number, st: string }> }}
 */
export function simpleMarkup(text) {
    let out = "";
    const styles = [];
    for (const [i, line] of spreadTags(String(text ?? "").split("\n"), { simple: true }).entries()) {
        const piece = convertInline(line.text, { simple: true });
        if (i > 0) out += "\n";
        for (const s of piece.styles) styles.push({ ...s, start: s.start + out.length });
        out += piece.text;
    }
    return { text: out, styles };
}

/** Which lines are code blocks' (their fences and what is between), and which of them are the fences. */
function fencesOf(lines) {
    const inside = new Set();
    const marks = new Set();
    let fenced = false;
    for (const [at, line] of lines.entries()) {
        const mark = FENCE.test(line);
        if (mark) {
            marks.add(at);
            fenced = !fenced;
        }
        if (mark || fenced) inside.add(at);
    }
    return { inside, marks };
}

const spacesOf = (s) => s.replaceAll("\t", "  ").length;

/**
 * The list a line opens, at its quote level: `{quotes, depth, number, words}` (`number` null for a bullet), or null for
 * a line that is none, `2)` included: Zalo writes its numbers with a dot.
 */
function listLine(raw) {
    let line = raw;
    let quotes = 0;
    for (let m; (m = QUOTE.exec(line)); quotes++) line = m[1];
    if (RULE.test(line)) return null;
    const bullet = BULLET.exec(line);
    const m = bullet ?? ORDERED.exec(line);
    if (!m || (!bullet && m[3] !== ".")) return null;
    const depth = quotes + Math.min(Math.floor(spacesOf(m[1]) / 2), MAX_LIST_DEPTH);
    return { quotes, depth, number: bullet ? null : Number(m[2]), words: bullet ? m[2] : m[4] };
}

/**
 * The lines sent as Zalo's own numbered list. Zalo counts such a list itself, from 1, so only list lines right under
 * each other whose typed numbers are the ones it will show, up to 2 at least, become one; any other number stays typed.
 *
 * @param {Array<{at: number, text: string}>} rows
 * @param {Set<number>} fenced - lines of code blocks
 * @returns {Set<number>} their `at`
 */
function countedLines(rows, fenced) {
    const counted = new Set();
    let run = [];
    const end = () => {
        const numbers = [];
        const holds = run.every(({ item }) => {
            numbers.length = Math.min(numbers.length, item.depth + (item.number === null ? 0 : 1));
            if (item.number === null) return true;
            numbers[item.depth] = (numbers[item.depth] ?? 0) + 1;
            // An item without words has no line for Zalo to number.
            return numbers[item.depth] === item.number && Boolean(convertInline(item.words).text);
        });
        if (holds && run.some(({ item }) => item.number > 1))
            for (const { at, item } of run) if (item.number !== null) counted.add(at);
        run = [];
    };
    for (const { at, text } of rows) {
        const item = fenced.has(at) ? null : listLine(text);
        if (!item || (run.length && (run.at(-1).at !== at - 1 || run[0].item.quotes !== item.quotes))) end();
        if (item) run.push({ at, item });
    }
    end();
    return counted;
}

/**
 * Markdown to the text Zalo should show and the style ranges that dress it.
 *
 * @param {string} markdown
 * @param {{numbers?: boolean}} [o] - `numbers: false` leaves every list number typed, never Zalo's own numbered list: for
 *   a text that goes out in several messages (Zalo counts each from 1) and for a caption, which has no lists
 * @returns {{ text: string, styles: Array<{ start: number, len: number, st: string, indentSize?: number }> }}
 */
export function markdownToZalo(markdown, { numbers = true } = {}) {
    const lines = String(markdown ?? "")
        .replace(/\r\n?/g, "\n")
        .split("\n");
    let text = "";
    const styles = [];
    let wroteLine = false;

    /** Write a line. `whole`: the styles of all of it; `indent`: its levels. */
    const emit = (line, lineStyles = [], whole = [], indent = 0) => {
        if (wroteLine) text += "\n";
        wroteLine = true;
        const start = text.length;
        const since = styles.length;
        for (const s of lineStyles) styles.push({ ...s, start: s.start + start });
        if (line.length) {
            for (const st of whole) pushAround(styles, since, { start, len: line.length, st });
            if (indent > 0)
                styles.push({ start, len: line.length, st: STYLE.indent, indentSize: Math.min(indent, MAX_INDENT) });
        }
        text += line;
    };

    const fences = fencesOf(lines);
    // The list item a line stands under: its line, and the indent of a line that goes on with it.
    let item = null;
    const rows = [...spreadTags(lines, { fenced: fences.inside })];
    const counted = numbers ? countedLines(rows, fences.inside) : new Set();
    for (const { at, text: raw, plain } of rows) {
        if (fences.marks.has(at)) continue; // the fence line itself is not shown
        if (fences.inside.has(at)) {
            // Fixed spaces: ordinary ones at a line's start may be dropped.
            emit(raw.replace(/^[ \t]+/, (w) => "\u00a0".repeat(w.replaceAll("\t", "    ").length)));
            continue;
        }

        let line = raw;
        let quotes = 0;
        for (let m; (m = QUOTE.exec(line)); quotes++) line = m[1];
        if (RULE.test(line)) continue;

        let m = HEADING.exec(line);
        if (m) {
            const inline = convertInline(m[2]);
            emit(inline.text, inline.styles, m[1].length <= 2 ? [STYLE.big, STYLE.bold] : [STYLE.bold], quotes);
            continue;
        }
        m = BULLET.exec(line);
        if (m) {
            const inline = convertInline(m[2]);
            const depth = quotes + Math.min(Math.floor(spacesOf(m[1]) / 2), MAX_LIST_DEPTH);
            emit(inline.text, inline.styles, [STYLE.list], depth);
            item = { at, under: depth + 1 };
            continue;
        }
        m = ORDERED.exec(line);
        if (m && counted.has(at)) {
            const inline = convertInline(m[4]);
            const depth = quotes + Math.min(Math.floor(spacesOf(m[1]) / 2), MAX_LIST_DEPTH);
            emit(inline.text, inline.styles, [STYLE.numbers], depth);
            item = { at, under: depth + 1 };
            continue;
        }
        if (m) {
            // The number is sent as typed, so tags in front of it hold it too.
            let body = plain;
            for (let q; (q = QUOTE.exec(body));) body = q[1];
            const inline = convertInline(body.replace(/^((?:\{[^}]*\})*\s*\d+[.)])\s+/, "$1 "));
            emit(inline.text, inline.styles, [], quotes);
            item = { at, under: quotes + Math.min(Math.floor(spacesOf(m[1]) / 2), MAX_LIST_DEPTH) + 1 };
            continue;
        }
        // An indented line right under a list item goes on with it.
        const goesOn = item?.at === at - 1 && quotes === 0 ? /^(?: {2,}|\t+)(?=\S)/.exec(line) : null;
        const inline = convertInline(goesOn ? line.slice(goesOn[0].length) : line);
        emit(inline.text, inline.styles, [], goesOn ? item.under : quotes);
        if (goesOn) item = { ...item, at };
    }
    return { text, styles: dropEmpty(styles) };
}

/** A range over nothing is not a style. */
function dropEmpty(styles) {
    return styles.filter((s) => s.len > 0);
}

/**
 * Whether `text` looks like it was written as Markdown, so a caller can tell a plain message from a formatted one.
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeMarkdown(text) {
    const t = String(text ?? "");
    return (
        /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```)/.test(t) ||
        /\*\*\S|__\S|~~\S|`[^`\n]+`|\[[^\]]+\]\([^)]+\)/.test(t) ||
        new RegExp(`\\{(${TAG_NAMES})(?:\\}[^]*\\{/\\1\\}|:[^}\\n]+\\})`).test(t)
    );
}

/**
 * How a text message is sent: as Markdown to be converted ("markdown") or exactly as typed ("plain").
 *
 * The MCP tool defaults to Markdown, because what calls it is a model and models write Markdown; the CLI
 * defaults to plain, because what types into it is a person. `ZALO_SEND_FORMAT` changes either default, and
 * an explicit choice (the tool's `format`, the CLI's `--markdown`) wins over it.
 *
 * @param {object} args
 * @param {"markdown"|"plain"|null|undefined} [args.explicit]
 * @param {"markdown"|"plain"} args.fallback - The surface's own default
 * @param {NodeJS.ProcessEnv} [args.env]
 * @returns {"markdown"|"plain"}
 */
export function resolveSendFormat({ explicit, fallback, env = process.env }) {
    if (explicit === "markdown" || explicit === "plain") return explicit;
    const fromEnv = String(env.ZALO_SEND_FORMAT ?? "")
        .trim()
        .toLowerCase();
    return fromEnv === "markdown" || fromEnv === "plain" ? fromEnv : fallback;
}
