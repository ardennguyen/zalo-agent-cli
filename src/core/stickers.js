/**
 * One exact sticker, as Zalo sends it: its id, its category and its type, all three from the sticker's own record.
 * A send names the type, and it is not the same for every sticker, so a missing one is looked up and never assumed.
 */
import { callRead } from "../zalo/reads.js";
import { forgetMotions, keepMotion, motionField } from "./sticker-motion.js";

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

const text = (v) => (v === undefined || v === null || v === "" ? null : String(v));

const stickerIdOf = (s) => text(s?.sticker_id ?? s?.stickerId ?? s?.id);

/** A sticker of Zalo's answer, as a picker shows it and a send names it; `motion` where it is known. */
function shownSticker(s) {
    const stickerId = stickerIdOf(s);
    keepMotion(stickerId, s);
    return {
        stickerId,
        categoryId: text(s?.cate_id ?? s?.cateId),
        type: Number(s?.type) > 0 ? Number(s.type) : null,
        url: text(s?.stickerWebpUrl || s?.url || s?.stickerUrl),
        ...motionField(stickerId),
    };
}

/**
 * Zalo's records of some stickers, as it sends them, each with its `motion` (./sticker-motion.js).
 *
 * @param {object} api
 * @param {string[]} stickerIds
 * @returns {Promise<object[]|null>}
 */
export async function stickerDetails(api, stickerIds) {
    const found = await api.getStickersDetail(stickerIds.map(Number));
    if (!Array.isArray(found)) return found ?? null;
    return found.map((record) => {
        keepMotion(stickerIdOf(record), record);
        return { ...record, ...motionField(stickerIdOf(record)) };
    });
}

/** How many packs are read at once, and how long a pack's name is kept. */
const PACKS_AT_ONCE = 5;
const PACK_KEEP_MS = 6 * 3_600_000;
/** packId -> `{pack, at}`: a name and a picture, the same for every account. */
const packs = new Map();

/** A pack's `{packId, name, icon}`, or null when Zalo no longer has it. */
async function packInfo(api, packId, now = Date.now()) {
    const kept = packs.get(packId);
    if (kept && now - kept.at < PACK_KEEP_MS) return kept.pack;
    const d = await callRead(api, "sticker-category", { cid: Number(packId) });
    const pack = d?.id ? { packId, name: text(d.name), icon: text(d.iconUrl) } : null;
    packs.set(packId, { pack, at: now });
    return pack;
}

/**
 * The account's sticker packs, in its own order. A pack Zalo no longer has is left out; one it did not answer for has
 * no name and no icon.
 *
 * @param {object} api
 * @returns {Promise<Array<{packId: string, name: string|null, icon: string|null}>>}
 */
export async function stickerPacks(api) {
    const res = await callRead(api, "sticker-personalized");
    const ids = (Array.isArray(res?.sticker_cates) ? res.sticker_cates : [])
        .map((c) => text(typeof c === "object" ? c?.id : c))
        .filter(Boolean);
    const out = new Array(ids.length);
    const queue = ids.entries();
    const worker = async () => {
        for (const [i, packId] of queue) {
            out[i] = await packInfo(api, packId).catch(() => ({ packId, name: null, icon: null }));
        }
    };
    await Promise.all(Array.from({ length: PACKS_AT_ONCE }, worker));
    return out.filter(Boolean);
}

/**
 * One sticker pack and its stickers.
 *
 * @param {object} api
 * @param {string} packId
 * @returns {Promise<{packId: string, name: string|null, count: number, stickers: object[]}>}
 * @throws {Error} starting with STICKER_PACK_GONE when Zalo no longer has it
 */
export async function stickerPack(api, packId) {
    const pack = await packInfo(api, packId);
    if (!pack) throw new Error(`STICKER_PACK_GONE: Zalo no longer has sticker pack ${packId}.`);
    const found = await api.getStickerCategoryDetail(Number(packId));
    const stickers = (Array.isArray(found) ? found : []).map(shownSticker).filter((s) => s.stickerId !== null);
    return { packId, name: pack.name, count: stickers.length, stickers };
}

/** How many stickers a search asks for, as Zalo's own search box does. */
export const STICKER_SEARCH_LIMIT = 40;

/** stickerId -> its picture's address: the same for every account, and it does not change. */
const pictures = new Map();
const PICTURES_KEPT = 3000;

function keepPicture(sticker) {
    if (!sticker.stickerId || !sticker.url) return;
    pictures.delete(sticker.stickerId);
    pictures.set(sticker.stickerId, sticker.url);
    if (pictures.size > PICTURES_KEPT) pictures.delete(pictures.keys().next().value);
}

/** Forget every known picture (tests). */
export function forgetStickerPictures() {
    pictures.clear();
    forgetMotions();
}

/**
 * Stickers with the address of each one's picture, which Zalo's search answer does not name. A known one is not asked
 * for again; two or more of one pack are read with their pack, in one request; the rest one by one.
 */
async function withPictures(api, stickers) {
    stickers.forEach(keepPicture);
    const missing = () => stickers.filter((s) => !pictures.has(s.stickerId));
    const byPack = new Map();
    for (const s of missing()) {
        if (s.categoryId !== null) byPack.set(s.categoryId, (byPack.get(s.categoryId) ?? 0) + 1);
    }
    const shared = [...byPack].filter(([, n]) => n > 1).map(([packId]) => packId);
    await Promise.all(
        shared.map(async (packId) => {
            const found = await api.getStickerCategoryDetail(Number(packId)).catch(() => []);
            (Array.isArray(found) ? found : []).map(shownSticker).forEach(keepPicture);
        }),
    );
    const alone = missing().map((s) => Number(s.stickerId));
    if (alone.length) {
        const found = await api.getStickersDetail(alone);
        (Array.isArray(found) ? found : []).map(shownSticker).forEach(keepPicture);
    }
    return stickers.map((s) => ({ ...s, url: pictures.get(s.stickerId) ?? null, ...motionField(s.stickerId) }));
}

/**
 * The stickers Zalo's search box finds for a keyword, with what a picker shows and a send names.
 *
 * @param {object} api
 * @param {string} keyword
 * @param {{limit?: number, pictures?: boolean}} [options] - `pictures: false`: without asking for their pictures
 * @returns {Promise<Array<{stickerId: string, categoryId: string|null, type: number|null, url: string|null}>>} `url`:
 *   its picture, null when Zalo does not say it
 */
export async function searchStickers(api, keyword, { limit = STICKER_SEARCH_LIMIT, pictures: wanted = true } = {}) {
    const found = await api.searchSticker(keyword, limit);
    const stickers = (Array.isArray(found) ? found : []).map(shownSticker).filter((s) => s.stickerId !== null);
    return wanted ? withPictures(api, stickers) : stickers;
}

/**
 * The stickers Zalo suggests while a text is typed, with their pictures: far fewer words have any than in a search.
 *
 * @param {object} api
 * @param {string} keyword
 * @returns {Promise<Array<{stickerId: string, categoryId: null, type: null, url: string|null}>>}
 */
export async function suggestedStickers(api, keyword) {
    const ids = await api.getStickers(keyword);
    const stickers = (Array.isArray(ids) ? ids : []).map((id) => shownSticker({ id })).filter((s) => s.stickerId);
    return withPictures(api, stickers);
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
