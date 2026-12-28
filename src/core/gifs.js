/**
 * The GIFs of Zalo's own picker: what is trending, what a word finds, page by page, and what a send needs of one.
 */
import { callRead } from "../zalo/reads.js";

/** The first page of trending GIFs, and every other page, as Zalo asks for them. */
export const GIF_TRENDING_FIRST = 50;
export const GIF_PAGE = 10;

/**
 * Whether an address of a GIF can be sent: https only. The list and the send ask the same, so what is listed is sent.
 *
 * @param {unknown} v
 * @returns {boolean}
 */
export const isGifAddress = (v) => typeof v === "string" && /^https:\/\/\S+$/i.test(v);
const address = (v) => (isGifAddress(v) ? v : null);
const size = (v) => (Number(v) > 0 ? Number(v) : null);

/**
 * A GIF of Zalo's answer, as a picker shows it and a send names it: the original's address and size, the copy the
 * picker plays, and the still picture shown before it.
 */
function shownGif(g) {
    const url = address(g?.original?.url);
    const thumb = address(g?.normal?.url);
    return {
        gifId: g?.id === undefined || g?.id === null || g.id === "" ? null : String(g.id),
        url,
        thumb,
        preview: address(g?.preview?.url) ?? thumb,
        width: size(g?.original?.width),
        height: size(g?.original?.height),
    };
}

/**
 * One page of GIFs: those a word finds, or the trending ones without a word.
 *
 * @param {object} api
 * @param {{keyword?: string, offset?: number, limit?: number}} [options] - `limit`: 50 for the first trending page and
 *   10 for any other, unless given
 * @returns {Promise<{gifs: Array<{gifId: string|null, url: string, thumb: string, preview: string, width: number,
 *   height: number}>, nextOffset: number|null}>} `nextOffset`: where the next page starts; null after an empty page
 */
export async function findGifs(api, { keyword, offset = 0, limit } = {}) {
    const word = String(keyword ?? "").trim();
    const ask = { offset, limit: limit ?? (word || offset ? GIF_PAGE : GIF_TRENDING_FIRST) };
    const res = await (word
        ? callRead(api, "gif-search", { keyword: word, ...ask })
        : callRead(api, "gif-trending", ask));
    const found = res?.data_list ?? res?.data?.data_list;
    const list = Array.isArray(found) ? found : [];
    return {
        // One without an address or a size cannot be sent.
        gifs: list.map(shownGif).filter((g) => g.url && g.thumb && g.width && g.height),
        nextOffset: list.length ? offset + list.length : null,
    };
}
