/**
 * The stickers, GIFs and stickers sent as a picture that this account sent last, on any of its devices: read from the
 * messages kept here, as Zalo fills the "recent" tab of its sticker box. No call to Zalo.
 */
import { readTogether, sentStickerRows } from "./db.js";
import { isGifAddress } from "./gifs.js";
import { motionField } from "./sticker-motion.js";
import { messageDetails, photoStickerOf, stickerOfRow } from "./message-extras.js";

/** How many Zalo keeps in that tab. */
export const RECENT_STICKERS = 12;

/** How many own messages are looked through: stickers and GIFs, and pictures, of which few are stickers. */
const LOOK_BACK = 300;

/** A sticker that went as a picture, or null for any other picture. */
function photoSticker(row) {
    const sent = photoStickerOf(row);
    if (!isGifAddress(sent?.webpUrl)) return null;
    const { thumb = null, width = null, height = null } = messageDetails(row).media ?? {};
    const { id, webpUrl: url } = sent;
    return { key: `p${id || url}`, kind: "photo", msgId: String(row.msgId), url, thumb, width, height };
}

/** What a row holds for the list, with the key that tells it from the others; null when it cannot be sent again. */
function recentOf(row) {
    if (row.type === "photo") return photoSticker(row);
    if (row.type === "gif") {
        const { url, thumb, width, height } = messageDetails(row).media ?? {};
        if (!isGifAddress(url) || !isGifAddress(thumb) || !width || !height) return null;
        return { key: `g${url}`, kind: "gif", url, thumb, width, height };
    }
    const sticker = stickerOfRow(row);
    return sticker && { key: `s${sticker.stickerId}`, kind: "sticker", ...sticker, ...motionField(sticker.stickerId) };
}

/**
 * The last ones sent, newest first, each once.
 *
 * @param {string|null} ownId
 * @param {Iterable<string>} [excludeThreadIds] - the hidden conversations
 * @returns {object[]} `kind` `sticker` (`stickerId`, `catId`, `type`), `gif` (what a send takes as `gif`) or `photo`
 *   (a sticker sent as a picture: forward `msgId` to send it again)
 */
export function recentStickers(ownId, excludeThreadIds = []) {
    const out = new Set([...excludeThreadIds].map(String));
    return readTogether(() => {
        const seen = new Set();
        const list = [];
        for (const row of ownStickerRows(ownId)) {
            const found = out.has(String(row.threadId)) ? null : recentOf(row);
            if (!found || seen.has(found.key)) continue;
            seen.add(found.key);
            delete found.key;
            list.push(found);
            if (list.length === RECENT_STICKERS) break;
        }
        return list;
    });
}

/** The account's own messages carry its id, or 0 when they came from the live connection: both, newest first. */
function* ownStickerRows(ownId) {
    const walks = ["0", ownId]
        .filter(Boolean)
        .flatMap((id) => [false, true].map((pictures) => sentStickerRows(id, { pictures, most: LOOK_BACK })));
    const heads = walks.map((w) => w.next().value);
    for (;;) {
        const next = heads.reduce((a, h, i) => (h && (a < 0 || h.timestamp > heads[a].timestamp) ? i : a), -1);
        if (next < 0) return;
        yield heads[next];
        heads[next] = walks[next].next().value;
    }
}
