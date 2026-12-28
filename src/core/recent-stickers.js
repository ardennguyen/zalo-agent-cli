/**
 * The stickers, GIFs and stickers sent as a picture that this account sent last, on any of its devices: read from the
 * messages kept here, as Zalo fills the "recent" tab of its sticker box. No call to Zalo.
 */
import { searchMessageRows } from "./db.js";
import { isGifAddress } from "./gifs.js";
import { messageDetails, stickerOfRow } from "./message-extras.js";
import { NO_BORDER_LAYOUT } from "../zalo/custom/pin.js";

/** How many Zalo keeps in that tab. */
export const RECENT_STICKERS = 12;

/** How many own messages are looked through: stickers and GIFs, and pictures, of which few are stickers. */
const LOOK_BACK = 300;

const objectOf = (v) => {
    if (v && typeof v === "object") return v;
    try {
        const parsed = JSON.parse(v);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
};

/** A sticker that went as a picture, or null for any other picture. */
function photoSticker(row) {
    const raw = objectOf(row.raw_data);
    if (Number(objectOf(raw.property).type) !== NO_BORDER_LAYOUT) return null;
    const params = objectOf(objectOf(raw.content).params ?? raw.attachments?.[0]?.params);
    const url = objectOf(params.webp).url;
    if (!isGifAddress(url)) return null;
    const { thumb = null, width = null, height = null } = messageDetails(row).media ?? {};
    return { key: `p${params.contentId || url}`, kind: "photo", msgId: String(row.msgId), url, thumb, width, height };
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
    return sticker && { key: `s${sticker.stickerId}`, kind: "sticker", ...sticker };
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
    // The account's own messages carry its id, or 0 when they came from the live connection.
    const rows = ["0", ownId]
        .filter(Boolean)
        .flatMap((senderId) => [
            ...searchMessageRows({ senderId, types: ["sticker", "gif"], limit: LOOK_BACK }),
            ...searchMessageRows({ senderId, types: ["photo"], limit: LOOK_BACK }),
        ]);
    rows.sort((a, b) => b.timestamp - a.timestamp);
    const seen = new Set();
    const list = [];
    for (const row of rows) {
        if (list.length === RECENT_STICKERS) break;
        const found = out.has(String(row.threadId)) ? null : recentOf(row);
        if (!found || seen.has(found.key)) continue;
        seen.add(found.key);
        const { key: _key, ...shown } = found;
        list.push(shown);
    }
    return list;
}
