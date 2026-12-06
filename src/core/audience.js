/**
 * One audience model (3.9.0): the two questions every setting that picks people asks. **Who** wrote the message (the
 * owner, some people, people whose DM carries a Zalo label, everyone) and **where** it was written (any conversation,
 * every DM, every group, some conversations, conversations that carry a Zalo label). The Behaviour groups
 * (`routing.access`), the guideline groups and scopes (`routing.guidelines`) and the routes (`routing.routes`) read
 * them with the helpers here, so a label or a conversation is matched the same way everywhere.
 *
 *     "where": {"kind": "any" | "dm" | "group" | "threads" | "labels", "threads": ["<id>"], "labels": [{"id": "3", "text": "VIP"}]}
 *
 * A Zalo label is named by its id, with its text as the fallback: `{id, text}`, or a plain string for the text alone.
 * A label is matched by id first, so renaming it in Zalo keeps every setting that names it; by its text (any case) when
 * the setting has no id, or when the id is not one of the account's labels (a label made again after it was removed).
 * A label whose id the account still has never matches by text: another label of the same name is not it.
 *
 * Pure: imports nothing.
 */

export const WHERE_KINDS = Object.freeze(["any", "dm", "group", "threads", "labels"]);
export const MAX_LABELS = 50;
export const MAX_THREADS = 5000;
export const LABEL_TEXT_MAX = 100;

const LABEL_ID = /^[A-Za-z0-9_-]{1,40}$/;
const CHAT = /^[A-Za-z0-9:._%-]{1,80}$/;
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * One label read: `{id?, text?}` from an object or a string (the text). Null when it names nothing.
 *
 * @param {unknown} v
 * @returns {{id?: string, text?: string}|null}
 */
export function labelOf(v) {
    if (typeof v === "string" || typeof v === "number") {
        const text = String(v).trim();
        return text ? { text } : null;
    }
    if (!isObj(v)) return null;
    const id = v.id === undefined || v.id === null ? "" : String(v.id).trim();
    const text = String(v.text ?? v.name ?? "").trim();
    if (!id && !text) return null;
    return { ...(id ? { id } : {}), ...(text ? { text } : {}) };
}

/**
 * Check a list of labels: each `{id, text}` (either may be left out, not both) or a string (the text).
 *
 * @param {unknown} v
 * @param {string} at - the field's name, for the error
 * @returns {{value: Array<{id?: string, text?: string}>} | {error: string}}
 */
export function checkLabels(v, at) {
    if (v === undefined || v === null) return { value: [] };
    if (!Array.isArray(v) || v.length > MAX_LABELS) return { error: `${at} is not a list of at most ${MAX_LABELS}` };
    const out = [];
    const seen = new Set();
    for (const [i, raw] of v.entries()) {
        if (!(typeof raw === "string" || isObj(raw)))
            return { error: `${at}[${i}] is not a label ({id, text} or its text)` };
        const l = labelOf(raw);
        if (!l) return { error: `${at}[${i}] names no label (an id or a text is needed)` };
        if (l.id !== undefined && !LABEL_ID.test(l.id))
            return { error: `${at}[${i}].id is not 1 to 40 letters, digits, _ or -` };
        if (l.text !== undefined && l.text.length > LABEL_TEXT_MAX)
            return { error: `${at}[${i}].text is more than ${LABEL_TEXT_MAX} characters` };
        const key = l.id !== undefined ? `#${l.id}` : `=${l.text.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(l);
    }
    return { value: out };
}

/**
 * Check a `where`: `{kind, threads?, labels?}`. Left out (or null): `{kind: "any"}`.
 *
 * @param {unknown} v
 * @param {string} at
 * @returns {{value: {kind: string, threads?: string[], labels?: object[]}} | {error: string}}
 */
export function checkWhere(v, at) {
    if (v === undefined || v === null) return { value: { kind: "any" } };
    if (!isObj(v)) return { error: `${at} is not an object {kind, threads?, labels?}` };
    const bad = Object.keys(v).find((k) => !["kind", "threads", "labels"].includes(k));
    if (bad) return { error: `${at} has an unknown field "${bad}"` };
    const kind = String(v.kind ?? "any");
    if (!WHERE_KINDS.includes(kind)) return { error: `${at}.kind is not one of ${WHERE_KINDS.join(", ")}` };
    if (kind === "threads") {
        const t = v.threads ?? [];
        if (!Array.isArray(t) || t.length > MAX_THREADS)
            return { error: `${at}.threads is not a list of at most ${MAX_THREADS}` };
        const threads = [];
        for (const x of t) {
            const s = String(x ?? "").trim();
            if (!CHAT.test(s))
                return { error: `${at}.threads holds "${s.slice(0, 40)}", which is not a conversation id` };
            threads.push(s);
        }
        if (v.labels !== undefined) return { error: `${at}.labels goes with kind labels, not threads` };
        return { value: { kind, threads: [...new Set(threads)] } };
    }
    if (kind === "labels") {
        if (v.threads !== undefined) return { error: `${at}.threads goes with kind threads, not labels` };
        const l = checkLabels(v.labels, `${at}.labels`);
        if (l.error) return l;
        return { value: { kind, labels: l.value } };
    }
    if (v.threads !== undefined || v.labels !== undefined)
        return { error: `${at}.${v.threads !== undefined ? "threads" : "labels"} goes with kind threads or labels` };
    return { value: { kind } };
}

/**
 * Whether one wanted label is among a conversation's labels (by id first, then by text in any case).
 *
 * @param {{id?: string, text?: string}|string} wanted
 * @param {Array<{id?: string|number, text?: string}|string>} have - the conversation's labels
 * @param {Set<string>|null} [known] - the ids of every label of the account (null: unknown)
 * @returns {boolean}
 */
export function labelHit(wanted, have, known = null) {
    const w = labelOf(wanted);
    if (!w) return false;
    const list = (have ?? []).map(labelOf).filter(Boolean);
    if (w.id !== undefined && list.some((h) => h.id !== undefined && h.id === w.id)) return true;
    // The label the setting names by id still exists: a label of the same text is another label.
    if (w.id !== undefined && known?.has?.(w.id)) return false;
    if (w.text === undefined) return false;
    const t = w.text.toLowerCase();
    return list.some((h) => h.text !== undefined && h.text.toLowerCase() === t);
}

/** Whether any of some wanted labels is among a conversation's labels. */
export const anyLabel = (wanted, have, known = null) => (wanted ?? []).some((w) => labelHit(w, have, known));

/**
 * Whether a message's conversation is in a `where`.
 *
 * @param {{kind: string, threads?: string[], labels?: object[]}|null|undefined} where - checkWhere's value
 * @param {{threadId?: string|null, threadType?: string|null, labelsOf?: (threadId: string) => Array<object|string>,
 *   labelIds?: Set<string>|null}} at - `threadType`: `dm` or `group` (unknown: neither `dm` nor `group` matches)
 * @returns {boolean}
 */
export function whereMatches(where, { threadId = null, threadType = null, labelsOf = () => [], labelIds = null } = {}) {
    const kind = where?.kind ?? "any";
    if (kind === "any") return true;
    if (kind === "dm" || kind === "group") return threadType === kind;
    if (threadId === null || threadId === undefined) return false;
    const t = String(threadId);
    if (kind === "threads") return (where.threads ?? []).includes(t);
    if (kind === "labels") return anyLabel(where.labels, labelsOf(t) ?? [], labelIds);
    return false;
}
