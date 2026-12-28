/**
 * What pinning a cached message sends, for `msg pin` and `zalo_note pin_message`: Zalo keeps a copy of what the pin
 * shows (the text, or a picture's address, a file's name) in the pin itself, so all of it comes from the cached row.
 */
import { cachedCliMsgId, cachedText, parseRawData, resolveSenderUid } from "./cached-message.js";
import { callOf, stickerOfRow } from "./message-extras.js";
import { jpegTwinUrl } from "../utils/jpeg-twin.js";
import { NO_BORDER_LAYOUT, pinParams } from "../zalo/custom/pin.js";

/** The kinds a pin can show, by the row's `type`. */
const KIND_OF = Object.freeze({
    text: "text",
    photo: "photo",
    image: "photo",
    doodle: "doodle",
    gif: "gif",
    video: "video",
    file: "file",
    link: "link",
    voice: "voice",
    sticker: "sticker",
    location: "location",
});

/** The cards of a person a `link` row may be: pinned as a contact. */
const CONTACT_ACTIONS = new Set(["recommened.user", "recommened.vip"]);

/** The kinds that show a picture: without its address the pin would be empty. */
const PICTURES = new Set(["photo", "doodle", "gif", "video"]);

/**
 * The content of a row that is not a text: the live message's own object, or the attachment a restore kept.
 *
 * @param {object} row
 * @returns {{title?: string, href?: string, thumb?: string, action?: string, params?: unknown}|null}
 */
function contentOf(row) {
    const data = parseRawData(row?.raw_data);
    if (data.content && typeof data.content === "object") return data.content;
    const kept = Array.isArray(data.attachments) ? data.attachments[0] : null;
    if (!kept) return null;
    return { ...kept, href: kept.href ?? kept.url, thumb: kept.thumb ?? kept.thumbUrl };
}

/**
 * The pin of a cached message, or why it cannot be pinned.
 *
 * @param {object} api - a logged-in session (asked only for a restored row's sender)
 * @param {object} row - the cached row
 * @param {string|null} ownId
 * @returns {Promise<{params: string, emoji: string}|{error: string}>} for `pinMessage` (src/zalo/custom/pin.js)
 */
export async function pinOfRow(api, row, ownId) {
    const id = String(row.msgId);
    let kind = Object.hasOwn(KIND_OF, row.type ?? "") ? KIND_OF[row.type] : null;
    const c = kind && kind !== "text" ? contentOf(row) : null;
    if (kind === "link" && CONTACT_ACTIONS.has(c?.action)) kind = "contact";
    // A call is a link row too; Zalo pins no call.
    else if (kind === "link" && c?.action && callOf(c)) kind = null;
    if (!kind)
        return {
            error:
                `Message ${id} is a ${row.type || "message of unknown kind"}: only a text, photo, GIF, doodle, video, ` +
                `file, link, contact, voice message, sticker or place can be pinned.`,
        };
    const cliMsgId = cachedCliMsgId(row);
    if (!cliMsgId) return { error: `Message ${id}'s cliMsgId was never cached, and a pin must name it.` };

    let shown = { title: cachedText(row) };
    if (kind === "sticker") {
        const sticker = stickerOfRow(row);
        if (!sticker) return { error: `Message ${id}'s sticker is not in the cache, and the pin shows it.` };
        const { stickerId, catId, type } = sticker;
        shown = { sticker: { id: Number(stickerId), catId: Number(catId) || 0, type: type ?? 0 } };
    } else if (kind === "location") {
        shown = { title: c?.title || c?.desc || c?.description || "" };
    } else if (kind === "contact") {
        shown = { title: c.title ?? "", href: c.href, thumb: c.thumb, action: c.action };
    } else if (kind === "voice") {
        shown = {};
    } else if (kind !== "text") {
        const picture = c?.thumb || c?.href;
        const missing = PICTURES.has(kind) ? !picture : kind === "link" ? !c?.href : !c?.title;
        if (missing) return { error: `Message ${id}'s ${kind} is not in the cache, and the pin shows it.` };
        // A photo in JPEG XL is pinned as its JPEG copy, as Zalo pins it.
        const jpeg = kind === "photo" || kind === "doodle" ? jpegTwinUrl(picture) : null;
        shown = {
            title: c.title ?? "",
            href: c.href,
            thumb: kind === "link" ? c.thumb : (jpeg ?? picture),
            converted: jpeg !== null,
            params: c.params,
            sticker: kind === "photo" && Number(parseRawData(row.raw_data).property?.type) === NO_BORDER_LAYOUT,
        };
    }
    const sender = await resolveSenderUid(api, row.senderId, ownId);
    if (sender.error) return { error: `Cannot pin message ${id}: ${sender.error}.` };
    return pinParams({ cliMsgId, msgId: id, senderUid: sender.uid, senderName: row.senderName, kind, ...shown });
}
