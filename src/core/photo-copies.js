/**
 * A photo's addresses and its copies on disk.
 *
 * A message names a photo's standard address and, for an HD one, an HD address, often the same. Where it says so
 * (`convertible: "jxl"`) each address has two forms: a JPEG, and a JPEG XL of about half the size.
 *
 * `messages.localPath` is the main copy, always. With the policy `media.photos: "both"` an HD photo has a second one
 * beside it: the HD picture as JPEG XL, while the main copy is the standard picture as a JPEG that anything can draw. Its
 * name is the main copy's plus {@link HD_SUFFIX} and its sealed header says `hd: true`, so no row has to name it:
 * whatever removes the main copy removes it too ({@link removeMediaCopies}).
 */
import { existsSync, rmSync } from "node:fs";
import { jpegTwinUrl, jxlTwinUrl } from "../utils/jpeg-twin.js";

/** What the HD copy's name has after the main copy's. */
export const HD_SUFFIX = ".hd";

/** Where a photo's HD copy lies, whether or not there is one. */
export const hdCopyOf = (localPath) => localPath + HD_SUFFIX;

/** Whether a file's name is an HD copy's. */
export const isHdCopy = (file) => String(file).endsWith(HD_SUFFIX);

/**
 * The file to show of a message: its HD copy when there is one, else the main copy.
 *
 * @param {string} localPath - the main copy
 * @param {{standard?: boolean}} [opts] - `standard`: the main copy, whatever else there is
 * @returns {string}
 */
export function bestCopyOf(localPath, { standard = false } = {}) {
    const hd = hdCopyOf(localPath);
    return !standard && existsSync(hd) ? hd : localPath;
}

/** Delete a message's file and the HD copy beside it. Throws as `rmSync` does; a file that is not there is no error. */
export function removeMediaCopies(localPath) {
    // The HD copy first: when that fails the row keeps its main copy, and the removal is tried again.
    rmSync(hdCopyOf(localPath), { force: true });
    rmSync(localPath, { force: true });
}

/** Each address once, the empty ones left out. */
const each = (urls) => [...new Set(urls.filter(Boolean))];

/** A photo's `params`, which may be stored as JSON text. */
function paramsOf(att) {
    if (typeof att?.params !== "string") return att?.params ?? {};
    try {
        return JSON.parse(att.params) ?? {};
    } catch {
        return {};
    }
}

/**
 * The addresses to ask for a photo, in order: the next one is asked only when the one before is gone.
 *
 * @param {object} att - the attachment (`url`, `hdUrl`, `params`)
 * @param {{both?: boolean}} [opts] - `both`: keep the standard picture and the HD one
 * @returns {{main: string[], hd: string[], hdSize: number}} `hd`: empty when there is nothing to keep beside the main copy;
 *   `hdSize`: its bytes as the message gives them, 0 when it does not
 */
export function photoAddresses(att, { both = false } = {}) {
    const url = att?.url || null;
    const hdUrl = att?.hdUrl || null;
    const params = paramsOf(att);
    const convertible = String(params.convertible ?? "").toLowerCase() === "jxl";
    const jpeg = (u) => jpegTwinUrl(u) ?? u;
    // An address that is a JPEG XL already stays as it is.
    const jxl = (u) => (convertible ? (jxlTwinUrl(u) ?? u) : u);
    const forms = (u) => (u ? [u, jpegTwinUrl(u) ?? (convertible ? jxlTwinUrl(u) : null)] : []);
    const asGiven = each([url || hdUrl, hdUrl, ...forms(url), ...forms(hdUrl)]);
    if (!both || !hdUrl) return { main: asGiven, hd: [], hdSize: 0 };
    const main = each([jpeg(url || hdUrl), ...asGiven]);
    const hd = each([jxl(hdUrl), jpeg(hdUrl)]);
    return { main, hd: hd[0] === main[0] ? [] : hd, hdSize: Number(params.hdSize) || 0 };
}
