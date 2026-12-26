/**
 * Styles and mentions given as ranges over a plain text, the way Zalo sends them and `zalo_get_history` returns them:
 *
 *     styles:   [{ start, len, st }]        st: style codes, comma-joined ("b", "b,c_db342e", "lst_2,ind_10")
 *     mentions: [{ start, len, userId }]    userId "-1" is @All; the range covers "@Name"
 *
 * Offsets are UTF-16 code units (a JavaScript string's own): most emoji count as 2, one joined of several counts more.
 *
 * The codes:
 *
 *   - `b` bold, `i` italic, `u` underline, `s` strike;
 *   - `c_<rrggbb>` color: `c_db342e` red, `c_f27806` orange, `c_f7b503` yellow, `c_15a85f` green;
 *   - `f_<px>` size: `f_13` small, `f_18` large, `f_20` very large (15 is the normal size, which has no range);
 *   - `lst_1` bullet, `lst_2` numbered: one range per list item. Zalo writes the bullet or the number itself; it is not
 *     in the text. A range over several lines is one item of several lines;
 *   - `ind_<n>0` indent by n levels (a nested list item, or an indented paragraph);
 *   - `br` a line that goes on with the list item above it.
 *
 * The last three dress whole lines. Zalo ignores them on a line they do not cover from its start to its end.
 *
 * Pure: no I/O.
 */

/** A code that dresses a whole line. `ind_$` is the converter's own form (./markdown.js), sized when it is sent. */
const LINE_CODE = /^(lst_[12]|ind_([1-5]0|\$)|br)$/;
const LIST_CODE = /^lst_[12]$/;
const INLINE_CODE = /^([bius]|c_[0-9a-f]{6}|f_(1[2-9]|20))$/i;

const codesOf = (st) =>
    String(st ?? "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);

/** Whether every code of a style dresses whole lines (a list item, an indent). */
export const isLineStyle = (st) => {
    const codes = codesOf(st);
    return codes.length > 0 && codes.every((c) => LINE_CODE.test(c));
};

/** The lines of a text as `[start, end)` offsets, without their newline. */
function linesOf(text) {
    const out = [];
    let at = 0;
    for (const line of text.split("\n")) {
        out.push([at, at + line.length]);
        at += line.length + 1;
    }
    return out;
}

/** Whether an offset falls between the two halves of a surrogate pair (an emoji). */
function insidePair(text, at) {
    if (at <= 0 || at >= text.length) return false;
    const a = text.charCodeAt(at - 1);
    const b = text.charCodeAt(at);
    return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
}

/** What is wrong with a range's place in the text, or null. */
function placeError(text, r) {
    if (!Number.isInteger(r?.start) || !Number.isInteger(r?.len) || r.start < 0 || r.len < 0)
        return "start and len are whole numbers from 0";
    if (r.start + r.len > text.length)
        return `it ends at ${r.start + r.len}, past the text's end (${text.length} UTF-16 units)`;
    if (insidePair(text, r.start) || insidePair(text, r.start + r.len))
        return "it cuts an emoji in two (offsets are UTF-16 units: most emoji count as 2)";
    return null;
}

/** What is wrong with one style, or null. */
function styleError(text, lines, s) {
    const place = placeError(text, s);
    if (place) return place;
    const codes = codesOf(s.st);
    if (!codes.length) return "st names no style";
    const unknown = codes.find((c) => c === "ind_$" || !(LINE_CODE.test(c) || INLINE_CODE.test(c)));
    if (unknown)
        return (
            `unknown style code "${unknown}" (b, i, u, s, c_<rrggbb>, f_12 to f_20, lst_1, lst_2, ind_10 to ind_50, ` +
            "br; comma-joined)"
        );
    const end = s.start + s.len;
    if (s.len === 0 && !isLineStyle(s.st)) return "len is 0";
    if (codes.some((c) => LINE_CODE.test(c)) && !lines.some(([a, b]) => a >= s.start && b <= end))
        return "a list or an indent covers whole lines, from a line's start to its end";
    return null;
}

/** Two styles that cannot both hold: two colors or two sizes on one character, two list kinds or indents of one item. */
function styleConflict(styles) {
    for (const [what, kind] of [
        ["colors", /^c_/i],
        ["sizes", /^f_/i],
    ]) {
        const runs = styles
            .flatMap((s, i) =>
                codesOf(s.st)
                    .filter((c) => kind.test(c))
                    .map((c) => ({ i, a: s.start, b: s.start + s.len, c: c.toLowerCase() })),
            )
            .sort((x, y) => x.a - y.a);
        const ends = new Map();
        for (const r of runs) {
            for (const [c, e] of ends)
                if (c !== r.c && e.b > r.a) return `styles[${e.i}] and styles[${r.i}] give the same text two ${what}`;
            if (!(ends.get(r.c)?.b >= r.b)) ends.set(r.c, r);
        }
    }
    for (const [what, kind] of [
        ["list kinds", LIST_CODE],
        ["indents", /^ind_/],
    ]) {
        const seen = new Map();
        for (const [i, s] of styles.entries())
            for (const c of codesOf(s.st).filter((x) => kind.test(x))) {
                const key = `${s.start}:${s.len}`;
                const had = seen.get(key);
                if (had && had.c !== c) return `styles[${had.i}] and styles[${i}] give the same lines two ${what}`;
                seen.set(key, { c, i });
            }
    }
    return null;
}

/**
 * Check styles and mentions against the text they belong to, and give them in the shape the send takes. The text is
 * never changed.
 *
 * @param {string} text
 * @param {{styles?: Array<{start: number, len: number, st: string}>,
 *   mentions?: Array<{start: number, len: number, userId: string}>}} ranges
 * @returns {{error: string}|{error: null, styles: Array<{start: number, len: number, st: string}>,
 *   mentions: Array<{pos: number, len: number, uid: string}>}} `error` names the first bad range
 */
export function checkRanges(text, { styles, mentions } = {}) {
    const t = String(text ?? "");
    const lines = linesOf(t);
    const styled = styles ?? [];
    const named = mentions ?? [];
    for (const [i, s] of styled.entries()) {
        const why = styleError(t, lines, s);
        if (why) return { error: `styles[${i}]: ${why}.` };
    }
    const conflict = styleConflict(styled);
    if (conflict) return { error: `${conflict}.` };
    for (const [i, m] of named.entries()) {
        const why =
            placeError(t, m) ??
            (!/^(-1|\d+)$/.test(String(m.userId ?? "")) ? 'userId is a user id, or "-1" for @All' : null) ??
            (m.len < 2 || t[m.start] !== "@" ? 'a mention covers "@" and the name after it' : null);
        if (why) return { error: `mentions[${i}]: ${why}.` };
    }
    const order = named.map((m, i) => ({ ...m, i })).sort((a, b) => a.start - b.start);
    for (let k = 1; k < order.length; k++)
        if (order[k].start < order[k - 1].start + order[k - 1].len)
            return { error: `mentions[${order[k - 1].i}] and mentions[${order[k].i}] overlap.` };
    return {
        error: null,
        styles: styled.map((s) => ({ start: s.start, len: s.len, st: codesOf(s.st).join(",") })),
        mentions: order.map((m) => ({ pos: m.start, len: m.len, uid: String(m.userId) })),
    };
}

/**
 * Styles moved right by `n`, for text put in front of the message. With `sameLine` (the new text joins the first line)
 * a list item or an indent of that line grows over the new text instead: one that no longer began at the line's start
 * would be ignored, and the item would lose its bullet or number.
 *
 * @template {{start: number, len: number, st: string}} S
 * @param {S[]} styles
 * @param {number} n
 * @param {{sameLine?: boolean}} [o]
 * @returns {S[]}
 */
export function shiftRight(styles, n, { sameLine = false } = {}) {
    return styles.flatMap((s) => {
        const moved = { ...s, start: s.start + n };
        const codes = codesOf(s.st);
        const line = codes.filter((c) => LINE_CODE.test(c));
        if (!sameLine || s.start !== 0 || !line.length) return [moved];
        const rest = codes.filter((c) => !LINE_CODE.test(c));
        return [
            { ...s, len: s.len + n, st: line.join(",") },
            ...(rest.length ? [{ ...moved, st: rest.join(",") }] : []),
        ];
    });
}

/**
 * Whether a numbered list runs from one part of a split text into the next. Zalo numbers each message from 1, so the
 * numbers start again there.
 *
 * @param {Array<{text: string, styles: Array<{start: number, len: number, st: string}>}>} parts
 * @returns {boolean}
 */
export function numberingRestarts(parts) {
    const numbered = (part, last) => {
        const [a, b] = linesOf(part.text).at(last ? -1 : 0);
        return part.styles.some((s) => codesOf(s.st).includes("lst_2") && s.start <= a && s.start + s.len >= b);
    };
    return parts.some((p, i) => i > 0 && numbered(parts[i - 1], true) && numbered(p, false));
}
