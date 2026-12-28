/**
 * The album a picture or video was sent in, read from a message's own record. Its own module, so that the database can
 * keep it when the message is recalled.
 */

const objectOf = (v) => {
    if (v && typeof v === "object") return v;
    try {
        const o = JSON.parse(v);
        return o && typeof o === "object" ? o : {};
    } catch {
        return {};
    }
};

/**
 * The album a picture or video was sent in, as Zalo groups them: `id` is the same for all of one album (of one sender),
 * `index` is the item's place in it from 0, `count` how many were sent. Null when it was sent on its own. The record of
 * a recalled one holds it as `album`.
 *
 * @param {object} raw - the row's record
 * @returns {{id: string, index: number|null, count: number}|null}
 */
export function albumOf(raw) {
    if (raw?.album?.id) return raw.album;
    const att = Array.isArray(raw?.attachments) ? raw.attachments[0] : null;
    const params = objectOf(raw?.content?.params ?? att?.params);
    const count = Number(params.total_item_in_group);
    const id = params.group_layout_id;
    if (!Number(params.is_group_layout) || !(count > 1) || !id) return null;
    const index = Number(params.id_in_group ?? NaN);
    return { id: String(id), index: Number.isInteger(index) && index >= 0 ? index : null, count };
}
