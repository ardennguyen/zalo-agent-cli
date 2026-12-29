/**
 * What a report of a person can carry as evidence: messages they sent, by msgId, each as the text Zalo shows for it, and
 * pictures.
 */
import { readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { imageSize } from "image-size";
import { stripImageMetadata } from "../zalo/strip-metadata.js";
import { accountLimits, assertWithin, sessionSettings } from "./account-limits.js";
import { cachedText, parseRawData } from "./cached-message.js";
import { getMessageForAction } from "./db.js";

const PICTURE_TYPE = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

/**
 * Local pictures as evidence, each without what the camera wrote into it.
 *
 * @param {object} api - logged-in session: its settings carry how many, how large and how wide they may be
 * @param {string[]} paths
 * @returns {Array<{name: string, type: string, bytes: Uint8Array}>}
 * @throws {Error} naming the first picture Zalo would not take
 */
export function reportPictures(api, paths) {
    assertWithin(api, { reportPictures: paths });
    const { pictureBytes, pictureSide } = accountLimits(sessionSettings(api)).report;
    return [...new Set(paths)].map((path) => {
        const name = basename(path);
        const refuse = (why) => new Error(`${name} ${why}. Nothing was sent.`);
        const type = PICTURE_TYPE[extname(path).toLowerCase()];
        if (!type) throw refuse("is not a jpg, png or webp picture");
        const bytes = readFileSync(resolve(path));
        if (bytes.length > pictureBytes.value) throw refuse(`is larger than ${pictureBytes.value} bytes`);
        let size;
        try {
            size = imageSize(bytes);
        } catch {
            throw refuse("is not a picture that can be read");
        }
        const side = pictureSide.value;
        if (size.width > side || size.height > side) throw refuse(`is larger than ${side}x${side}`);
        return { name, type, bytes: stripImageMetadata(bytes)?.bytes ?? bytes };
    });
}

/** The kinds whose address says more than their words. */
const BY_ADDRESS = new Set(["photo", "video", "voice"]);

/** A message as a report names it: a picture's, video's or voice message's address, a link's title, else its text. */
function evidenceText(row) {
    if (row.type === "text") return cachedText(row);
    const raw = parseRawData(row.raw_data);
    const live = raw.content && typeof raw.content === "object" ? raw.content : {};
    const att = (Array.isArray(raw.attachments) ? raw.attachments[0] : null) ?? {};
    const url = live.href || live.oriUrl || att.url;
    const title = live.title || att.title;
    return String((BY_ADDRESS.has(row.type) ? url || title : title || (row.type === "link" ? url : "")) ?? "");
}

/**
 * The messages named, ready for `api.sendReport`.
 *
 * @param {string} threadId - the conversation with the person reported
 * @param {string[]} msgIds - cached messages of it
 * @param {string|null} ownId - this account's id: its own messages are no evidence
 * @returns {Array<{msgId: string, text: string}>}
 * @throws {Error} for one that is not cached, is from another conversation, is the account's own, or has nothing to show
 */
export function reportMessages(threadId, msgIds, ownId) {
    return [...new Set(msgIds.map(String))].map((msgId) => {
        const row = getMessageForAction(msgId);
        if (!row || String(row.threadId) !== String(threadId)) {
            throw new Error(`Message ${msgId} is not in the local cache for ${threadId}. Nothing was sent.`);
        }
        if (["0", String(ownId)].includes(String(row.senderId))) {
            throw new Error(`Message ${msgId} is your own: only the other person's can be reported. Nothing was sent.`);
        }
        const text = evidenceText(row);
        if (!text) throw new Error(`Message ${msgId} (${row.type}) has nothing a report can show. Nothing was sent.`);
        return { msgId, text };
    });
}
