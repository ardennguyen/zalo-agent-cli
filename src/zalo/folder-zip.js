/**
 * A whole folder sent as one: Zalo sends the folder's .zip as a file, marked as a folder, with what is in it. The zip's own
 * index says that; nothing is unpacked.
 */
import { open } from "node:fs/promises";
import path from "node:path";
import { ZaloApiError } from "./errors.js";

/** What Zalo counts as a picture in a folder. */
const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "bmp"]);
/** More pictures than this, or a larger part of the files, make the folder an album. */
const ALBUM_PICTURES = 50;
const ALBUM_PART = 0.8;
/** The largest index read, and the end record with the longest comment it can have. */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const END_BYTES = 22;
const MAX_END_BYTES = END_BYTES + 0xffff;
const END_SIGN = 0x06054b50;
const ENTRY_SIGN = 0x02014b50;
const ENTRY_BYTES = 46;

/** The names in a zip, from its index at the end; null when it has none that can be read. */
async function zipNames(file) {
    const handle = await open(file, "r");
    try {
        const { size } = await handle.stat();
        const read = async (at, length) => {
            const buf = Buffer.alloc(length);
            return (await handle.read(buf, 0, length, at)).bytesRead === length ? buf : null;
        };
        const tail = await read(Math.max(0, size - MAX_END_BYTES), Math.min(size, MAX_END_BYTES));
        let end = (tail?.length ?? 0) - END_BYTES;
        while (end >= 0 && tail.readUInt32LE(end) !== END_SIGN) end--;
        if (end < 0) return null;
        const [bytes, at] = [tail.readUInt32LE(end + 12), tail.readUInt32LE(end + 16)];
        if (bytes > MAX_INDEX_BYTES || at + bytes > size) return null;
        const index = await read(at, bytes);
        const names = [];
        for (let i = 0; index && i + ENTRY_BYTES <= bytes && index.readUInt32LE(i) === ENTRY_SIGN;) {
            const [name, extra, comment] = [28, 30, 32].map((o) => index.readUInt16LE(i + o));
            names.push(index.toString("utf8", i + ENTRY_BYTES, i + ENTRY_BYTES + name));
            i += ENTRY_BYTES + name + extra + comment;
        }
        return names.length === tail.readUInt16LE(end + 10) ? names : null;
    } finally {
        await handle.close();
    }
}

/**
 * What the message of a folder says of it, as Zalo sends it.
 *
 * @param {string} file - path of its .zip
 * @returns {Promise<{fType: 2, fileCount: number, fdata: string}>}
 * @throws {ZaloApiError} for a file that is no such zip, or one with no file in it
 */
export async function folderFields(file) {
    const name = path.basename(file);
    const names = /\.zip$/i.test(file) ? await zipNames(file) : null;
    if (!names) throw new ZaloApiError(`${name} cannot be sent as a folder: it is not a .zip that can be read`);
    const files = names.filter((n) => !/[\\/]$/.test(n));
    const total = files.length;
    if (!total) throw new ZaloApiError(`${name} cannot be sent as a folder: there is no file in it`);
    const cntImg = files.filter((n) => PICTURES.has(path.extname(n).slice(1).toLowerCase())).length;
    const album = cntImg > ALBUM_PICTURES || cntImg / total > ALBUM_PART;
    return { fType: 2, fileCount: total, fdata: JSON.stringify({ type: album ? 2 : 1, cntImg, total, ver: 2 }) };
}
