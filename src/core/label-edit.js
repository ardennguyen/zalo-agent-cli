/**
 * Create, rename and delete one conversation label (`label create|rename|delete`, `zalo_label` create/rename/delete).
 *
 * Zalo keeps one label list per account, with a version, and the update sends the whole list back with the version
 * it was read at. Every edit here is the same three steps: read the list and its version, change ONE entry, send the
 * list back with that version. When the list changed in between (Zalo's error 230), the edit reads it again and
 * retries once; a second conflict fails with a plain message. Nothing else in the list is touched.
 *
 * Pure of side effects except the calls made on the api it is handed (`getLabels`, `updateLabels`).
 */
import { ZaloApiError } from "../zalo/errors.js";
import { LABEL_CONFLICT } from "../zalo/api/actions.js";

/** The most characters a label's name may have, as Zalo allows. */
export const LABEL_TEXT_MAX = 30;

/** The colors a new label takes when none is given: the first one no label uses yet, else the least used. */
export const LABEL_COLORS = Object.freeze([
    "#0068FF",
    "#FF6905",
    "#4BC377",
    "#D91B1B",
    "#9B51E0",
    "#F2C94C",
    "#00B8D4",
    "#F31BC8",
]);

/** What a second version conflict in a row says. */
export const LABEL_RETRY_FAILED =
    "The label list kept changing while it was being edited (version conflict twice): read it again and retry";

/**
 * A label name as compared for duplicates: trimmed, spaces collapsed, lower case, without Vietnamese diacritics
 * (`đ` read as `d`), so "Khách hàng" and "khach  HANG" are the same name.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function labelNameKey(text) {
    return String(text ?? "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[đĐ]/g, "d")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * A label as a reply shows it.
 *
 * @param {object} label - a `labelData` entry
 * @returns {{labelId: number, text: string, color: string, emoji: string}}
 */
export function labelSummary(label) {
    return {
        labelId: Number(label?.id),
        text: String(label?.text ?? ""),
        color: String(label?.color ?? ""),
        emoji: String(label?.emoji ?? ""),
    };
}

/**
 * Check a label name: 1 to {@link LABEL_TEXT_MAX} characters once trimmed.
 *
 * @param {unknown} text
 * @returns {string} the trimmed name
 * @throws {Error} when it is empty or too long
 */
export function checkLabelText(text) {
    const t = String(text ?? "").trim();
    if (!t) throw new Error("A label needs a name");
    if ([...t].length > LABEL_TEXT_MAX) {
        throw new Error(`A label name has at most ${LABEL_TEXT_MAX} characters ("${t}" has ${[...t].length})`);
    }
    return t;
}

/**
 * Find one label by its id (a number, or a string of digits) or, failing that, by its name (compared as
 * {@link labelNameKey} does, `textKey` too).
 *
 * @param {object[]} list - `labelData`
 * @param {number|string} ref - a label id or a label name
 * @returns {object|null}
 */
export function findLabel(list, ref) {
    const labels = Array.isArray(list) ? list.filter((l) => l && typeof l === "object") : [];
    if (typeof ref === "number" || /^\d+$/.test(String(ref ?? "").trim())) {
        const byId = labels.find((l) => Number(l.id) === Number(String(ref).trim()));
        if (byId || typeof ref === "number") return byId ?? null;
    }
    const key = labelNameKey(ref);
    if (!key) return null;
    return labels.find((l) => labelNameKey(l.text) === key || (l.textKey && labelNameKey(l.textKey) === key)) ?? null;
}

/** "Label not found (…). Available labels: 1:Work, 2:Home". */
function notFound(list, ref) {
    const available =
        (Array.isArray(list) ? list : [])
            .filter((l) => l && typeof l === "object")
            .map((l) => `${l.id}:${l.text}`)
            .join(", ") || "none";
    return new Error(`Label not found ("${ref}"). Available labels: ${available}`);
}

/** Refuse a name another label already has (`except` is the label being renamed). */
function refuseDuplicate(list, text, except = null) {
    const key = labelNameKey(text);
    const clash = list.find((l) => l && l !== except && labelNameKey(l.text) === key);
    if (clash) throw new Error(`A label named "${clash.text}" already exists (id ${clash.id})`);
}

/**
 * The color a new label takes: the first of {@link LABEL_COLORS} no label uses, else the least used one.
 *
 * @param {object[]} list - `labelData`
 * @returns {string}
 */
export function nextLabelColor(list) {
    const used = new Map(LABEL_COLORS.map((c) => [c.toLowerCase(), 0]));
    for (const l of Array.isArray(list) ? list : []) {
        const c = String(l?.color ?? "").toLowerCase();
        if (used.has(c)) used.set(c, used.get(c) + 1);
    }
    let best = LABEL_COLORS[0];
    for (const c of LABEL_COLORS) if (used.get(c.toLowerCase()) < used.get(best.toLowerCase())) best = c;
    return best;
}

/**
 * A label list to be written, without losing what its writer was not shown: each label that stays keeps the
 * conversations it has now and `isUnseen` tells. A label left out goes with all it has.
 *
 * @param {object[]|null|undefined} current - `labelData` as Zalo has it
 * @param {object[]} wanted - `labelData` as asked for
 * @param {(conversation: string) => boolean} isUnseen
 * @returns {object[]}
 */
export function keepUnseen(current, wanted, isUnseen) {
    const now = new Map((Array.isArray(current) ? current : []).map((l) => [String(l?.id), l?.conversations]));
    return wanted.map((label) => {
        const has = now.get(String(label?.id));
        if (!label || typeof label !== "object" || !Array.isArray(has)) return label;
        const unseen = has.filter((c) => isUnseen(String(c)));
        if (!unseen.length) return label;
        // A label given without its conversations keeps them all.
        const given = label.conversations ?? has;
        const asked = Array.isArray(given) ? given : [];
        const there = new Set(asked.map(String));
        return { ...label, conversations: [...asked, ...unseen.filter((c) => !there.has(String(c)))] };
    });
}

/**
 * Whether a label list to be written puts a label on a conversation `isUnseen` tells and that label does not have now.
 *
 * @param {object[]|null|undefined} current - `labelData` as Zalo has it
 * @param {object[]} wanted - `labelData` as asked for
 * @param {(conversation: string) => boolean} isUnseen
 * @returns {boolean}
 */
export function labelsUnseen(current, wanted, isUnseen) {
    const conversationsOf = (l) => (Array.isArray(l?.conversations) ? l.conversations.map(String) : []);
    const now = new Map((Array.isArray(current) ? current : []).map((l) => [String(l?.id), conversationsOf(l)]));
    return wanted.some((l) =>
        conversationsOf(l).some((c) => isUnseen(c) && !(now.get(String(l.id)) ?? []).includes(c)),
    );
}

/** True for Zalo's "the list changed since that version" error. */
const isConflict = (e) => Number(e?.code) === LABEL_CONFLICT;

/**
 * Read the list, let `change` edit it, send it back with the version it was read at; on a version conflict read
 * again and retry once.
 *
 * @param {object} api - a logged-in session (`getLabels`, `updateLabels`)
 * @param {(list: object[], version: number) => Promise<{labelData: object[], label: object}|{held: unknown}>} change
 *   - the edit, on a copy of the list; `{held}` stops before anything is sent
 * @returns {Promise<{label: object, labelData: object[], version: unknown, updated: unknown}|{held: unknown}>} `updated`:
 *   Zalo's own answer
 */
async function editLabels(api, change) {
    for (let attempt = 0; ; attempt++) {
        const current = await api.getLabels();
        const list = structuredClone(Array.isArray(current?.labelData) ? current.labelData : []);
        const version = Number(current?.version ?? 0);
        const edit = await change(list, version, attempt);
        if (edit.held !== undefined) return edit;
        try {
            const updated = await api.updateLabels({ labelData: edit.labelData, version });
            const after = Array.isArray(updated?.labelData) ? updated.labelData : edit.labelData;
            return { label: edit.label, labelData: after, version: updated?.version ?? version + 1, updated };
        } catch (e) {
            if (!isConflict(e)) throw e;
            if (attempt >= 1) throw new ZaloApiError(LABEL_RETRY_FAILED, LABEL_CONFLICT);
        }
    }
}

/**
 * The saved label as the server's list returns it (it may number or color it itself), else the one sent.
 *
 * @param {object[]} after - the list after the update
 * @param {object} sent - the label as sent
 * @param {boolean} [byName] - match by name: a new label the server numbered itself
 */
function saved(after, sent, byName = false) {
    const list = Array.isArray(after) ? after : [];
    const hit = byName
        ? list.find((l) => labelNameKey(l?.text) === labelNameKey(sent.text))
        : list.find((l) => Number(l?.id) === Number(sent.id));
    return hit ?? sent;
}

/**
 * Create a label: the next id (the largest one in the list plus one), a palette color unless one is given, no
 * conversations. A name another label already has (ignoring case and diacritics) is refused.
 *
 * @param {object} api - a logged-in session
 * @param {string} text - its name, 1 to 30 characters
 * @param {{color?: string, emoji?: string}} [opts]
 * @returns {Promise<{label: {labelId: number, text: string, color: string, emoji: string}, version: unknown}>}
 */
export async function createLabel(api, text, { color, emoji } = {}) {
    const name = checkLabelText(text);
    const res = await editLabels(api, async (list) => {
        refuseDuplicate(list, name);
        const ids = list.map((l) => Number(l?.id)).filter(Number.isFinite);
        const offsets = list.map((l) => Number(l?.offset)).filter(Number.isFinite);
        const label = {
            id: ids.length ? Math.max(...ids) + 1 : 1,
            text: name,
            textKey: "",
            color: color ? String(color).trim() : nextLabelColor(list),
            emoji: emoji ? String(emoji) : "",
            offset: offsets.length ? Math.max(...offsets) + 1 : list.length,
            conversations: [],
            createTime: Date.now(),
        };
        return { labelData: [...list, label], label };
    });
    return { label: labelSummary(saved(res.labelData, res.label, true)), version: res.version };
}

/**
 * Change a label's name, color or emoji, found by id or name. A name another label already has is refused.
 *
 * @param {object} api - a logged-in session
 * @param {number|string} ref - the label's id or current name
 * @param {string} [newText] - its new name, 1 to 30 characters; left out, it keeps its name
 * @param {{color?: string, emoji?: string}} [look] - what is given replaces the old one
 * @returns {Promise<{label: {labelId: number, text: string, color: string, emoji: string}, previousText: string,
 *   version: unknown}>}
 */
export async function renameLabel(api, ref, newText, { color, emoji } = {}) {
    const unnamed = newText === undefined && (color !== undefined || emoji !== undefined);
    const name = unnamed ? null : checkLabelText(newText);
    let previousText = "";
    let id = null;
    const res = await editLabels(api, async (list) => {
        // A retry finds the label by the id the first read found: its name may be the one that changed.
        const label = id !== null ? findLabel(list, id) : findLabel(list, ref);
        if (!label) throw notFound(list, ref);
        id = Number(label.id);
        if (name !== null) refuseDuplicate(list, name, label);
        previousText = String(label.text ?? "");
        const next = {
            ...label,
            ...(name !== null && { text: name }),
            ...(color !== undefined && { color: String(color).trim() }),
            ...(emoji !== undefined && { emoji: String(emoji) }),
        };
        return { labelData: list.map((l) => (l === label ? next : l)), label: next };
    });
    return { label: labelSummary(saved(res.labelData, res.label)), previousText, version: res.version };
}

/**
 * Put a label on conversations, or take it off.
 *
 * @param {object} api - a logged-in session
 * @param {number|string} ref - the label's id or name
 * @param {string[]} conversations - as Zalo names them in a label: `g<groupId>` or a bare user id
 * @param {boolean} on
 * @returns {Promise<{label: object, version: unknown, updated: unknown}>} `label`: the entry as sent, with its
 *   `conversations`
 */
export async function setLabelConversations(api, ref, conversations, on) {
    const bare = (c) => String(c).replace(/^g(?=\d+$)/, "");
    // Taking off drops both spellings, so it also clears a bare group id an earlier version stored.
    const dropped = new Set(conversations.map(bare));
    return editLabels(api, async (list) => {
        const label = findLabel(list, ref);
        if (!label) throw notFound(list, ref);
        const has = Array.isArray(label.conversations) ? label.conversations.map(String) : [];
        const next = {
            ...label,
            conversations: on
                ? [...new Set([...has, ...conversations.map(String)])]
                : has.filter((c) => !dropped.has(bare(c))),
        };
        return { labelData: list.map((l) => (l === label ? next : l)), label: next };
    });
}

/**
 * The labels' order with `refs` first, in the order given, and the others after them as they are.
 *
 * @param {object[]} list - `labelData`
 * @param {Array<number|string>} refs - ids or names
 * @returns {Array<{id: number, offset: number}>} what the `label-reorder` write takes
 * @throws {Error} for a label that is not in the list
 */
export function labelOrder(list, refs) {
    const first = refs.map((ref) => {
        const label = findLabel(list, ref);
        if (!label) throw notFound(list, ref);
        return label;
    });
    const rest = [...list]
        .filter((l) => !first.includes(l))
        .sort((a, b) => (Number(a?.offset) || 0) - (Number(b?.offset) || 0));
    return [...new Set([...first, ...rest])].map((l, offset) => ({ id: Number(l.id), offset }));
}

/**
 * Delete a label, found by id or name; its conversations keep existing, untagged. Removing a label cannot be undone,
 * so it is asked about first: `guard(label)` runs after the first read and before anything is sent, and whatever it
 * returns other than undefined stops the delete (a refusal or a dry run, handed back as `held`).
 *
 * @param {object} api - a logged-in session
 * @param {number|string} ref - the label's id or name
 * @param {{guard?: (label: {labelId: number, text: string, color: string, emoji: string}, conversations: number)
 *   => Promise<unknown>|unknown, isUnseen?: (conversation: string) => boolean}} [opts] - `isUnseen`: the conversations
 *   the count leaves out
 * @returns {Promise<{held: unknown}|{label: {labelId: number, text: string, color: string, emoji: string},
 *   version: unknown}>}
 */
export async function deleteLabel(api, ref, { guard, isUnseen = () => false } = {}) {
    let id = null;
    const res = await editLabels(api, async (list) => {
        const label = id !== null ? findLabel(list, id) : findLabel(list, ref);
        if (!label) throw notFound(list, ref);
        if (id === null && guard) {
            const has = Array.isArray(label.conversations) ? label.conversations : [];
            const conversations = has.filter((c) => !isUnseen(String(c))).length;
            const held = await guard(labelSummary(label), conversations);
            if (held !== undefined && held !== null) return { held };
        }
        id = Number(label.id);
        return { labelData: list.filter((l) => l !== label), label };
    });
    if (res.held !== undefined) return res;
    return { label: labelSummary(res.label), version: res.version };
}
