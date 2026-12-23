/**
 * One exact sticker, as Zalo sends it: its id, its category and its type, all three from the sticker's own record.
 * A send names the type, and it is not the same for every sticker, so a missing one is looked up and never assumed.
 */

/**
 * A sticker's `{id, cateId, type}` from what is known of it; Zalo's record of the sticker fills in what is not.
 *
 * @param {{getStickersDetail: (ids: number[]) => Promise<object[]>}} api
 * @param {{id?: unknown, cateId?: unknown, type?: unknown}} known
 * @returns {Promise<{id: number, cateId: number, type: number}>}
 * @throws {Error} when no sticker is named, or Zalo's record does not say its category and type
 */
export async function fullSticker(api, known) {
    const id = Number(known?.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("This sticker message does not say which sticker it is.");
    // 0 is no type; a category has to be named, whatever its number.
    const pick = (cateId, type) =>
        cateId !== undefined && cateId !== null && cateId !== "" && Number(type) > 0
            ? { id, cateId: Number(cateId), type: Number(type) }
            : null;
    const given = pick(known.cateId, known.type);
    if (given) return given;
    const [detail] = (await api.getStickersDetail([id])) ?? [];
    const found = pick(detail?.cateId ?? detail?.cate_id, detail?.type);
    if (!found) throw new Error(`Zalo does not say the category and type of sticker ${id}; nothing was sent.`);
    return found;
}

/**
 * The first sticker Zalo finds for a keyword, or null.
 *
 * @param {object} api
 * @param {string} keyword
 * @returns {Promise<{id: number, cateId: number, type: number}|null>}
 */
export async function findSticker(api, keyword) {
    const first = (await api.searchSticker(keyword))?.[0];
    if (!first) return null;
    return fullSticker(api, {
        id: first.sticker_id || first.stickerId || first.id,
        cateId: first.cate_id ?? first.cateId,
        type: first.type,
    });
}
