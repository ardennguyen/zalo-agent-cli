/**
 * Attachments: local files uploaded to Zalo and the messages that carry them (spec-send 2, design 1.4).
 *
 * `sendAttachments(message, threadId, type)` is the half of `sendMessage` that `createApi` calls when
 * `message.attachments` is non-empty; `uploadAttachment(paths, threadId, type)` is the upload alone.
 *
 * What goes on the wire, as the server expects it (the legacy upload path, design 6.1 item 9):
 *
 * - Routing by lowercase extension: `jpg jpeg png webp` are photos (`photo_original/*`), `gif` its own path
 *   (`upthumb`, then `gif` in chunks of 512000 bytes, up to six in flight), everything
 *   else, `mp4` included, a file (`asyncfile/*`).
 * - A local video sent as a video (`sendVideoFile`), in Zalo's order: the video through its own chunk path
 *   (`video/file/upload`, its URL from the `video_done`/`file_done` push), then a local thumbnail through
 *   `video/thumb/upload` (a photo-like upload: `photoId`, URLs from the reply or `photo_success`; the thumbnail
 *   address is the original form to a group, the HD form to a user), then, while the account's `async_forward`
 *   setting is on (it is unless the server says otherwise), `message/renewlink` for the video and the thumbnail
 *   (`renewType` 1 and 0; an `async` answer waits for the `video` / `renew_link` push and asks again after 30, 60
 *   and 90 s), then the forward-video send (`msgType` 5) with `{videoUrl, thumbUrl, duration (|| 1), width,
 *   height, fileSize, properties: null, title}`.
 * - Limits from the login's `settings.features.sharefile`, all checked before the first request (the caption
 *   included): `max_file` (count), `max_size_share_file_v3` (MB), `restricted_ext_file` (denied extensions).
 * - A photo's embedded metadata (EXIF with its GPS position, camera and times, XMP, comments, text chunks) is
 *   removed before upload, as Zalo does (`stripImageMetadata`, src/zalo/strip-metadata.js); the photo is
 *   held in memory and the stripped bytes are what goes up, `totalSize` included. A GIF and a file go up untouched.
 * - Upload: `POST {file}/api/{message|group}/{photo_original|asyncfile}/upload?zpw_ver&zpw_type&params&type`, `type`
 *   2 for a user and 11 for a group, a multipart body with one part `chunkContent` (the chunk's bytes, named after
 *   the file). `params` per chunk: `{totalChunk, fileName, clientId, totalSize, imei, chunkId, toid|grid}`, without
 *   the `isE2EE: 0`/`jxl: 0` the previous engine added (a non-E2EE chunk carries neither). The chunk size is
 *   `chunk_size_file` when it is a number of at least 64000, else 256000. At most three chunks are in flight; the
 *   last chunk goes once every other one has answered, so its reply is the one that says whether the upload
 *   finished. An inner `error_code` 1 on a chunk is Zalo's "already uploaded", an answer, not an error.
 * - A photo's reply carries its URLs. A file's does not: Zalo pushes them later in a 601 control (`file_done`,
 *   `video_done`; `photo_success` for a photo whose reply had none), which the listener hands to
 *   `ctx.uploadCallbacks.settle(fileId, {url, kind, data})` (kernel/session.js). A settlement that came before the
 *   wait is kept for it. While a file waits, a callback stands under its id in `ctx.uploadCallbacks` too, so a
 *   listener that only calls the entry it finds with `{fileUrl, fileId}` settles it as well. When nothing comes,
 *   the last chunk is sent again after a size-bucketed delay (a valid reply carries the URL), and once more
 *   at the overall wait (120 s); the upload fails when that replay gives nothing, or at the latest
 *   {@link FINAL_REPLAY_GRACE_MS} later. No chunk request waits longer than {@link CHUNK_TIMEOUT_MS}.
 * - Send: `photo_original/send` with `{photoId, clientId, desc, width, height, rawUrl, thumbUrl, hdUrl,
 *   normalUrl|oriUrl, (layout), toid|grid, language, (extMsgProp), zsource, ttl, imei}`; `asyncfile/msg` with
 *   `{fileId, checksum, checksumSha, extension, totalSize, fileName, clientId, fType, fileCount, fdata, toid|grid,
 *   fileUrl, zsource, ttl, imei (to a user)}`, spelled `extension` (not `extention`).
 * - Everything is uploaded before the first message goes out, so an upload that breaks has sent nothing: a GIF's last
 *   chunk, which makes its message, is held back until the messages before it are out.
 * - Each photo and GIF may have words of its own (`desc`, `msg`), in an album too.
 * - A caption rides on a single photo as its `desc`; otherwise it goes first, as its own text message through
 *   `s.api.sendMessage`. The reply is `{message, attachment}`, `attachment[i]` carrying the `cliMsgId` it was sent
 *   with, files in the order given and GIFs last.
 *
 * Every message clientId comes from the session's monotonic generator (`s.draftClientId()`), so no two sends of one
 * session share one: a photo's upload and its send use the same id.
 *
 * Waits read the session clock (`s.now()`), checked every {@link TICK_MS}, so a test moves them by moving the clock.
 */
import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { imageSizeFromFile } from "image-size/fromFile";
import { THREAD_TYPE } from "../enums.js";
import { ZaloApiError, isRefusal } from "../errors.js";
import { FORWARD_TYPE, mentionsOf } from "./messages.js";
import { stripImageMetadata } from "../strip-metadata.js";
import { settingsForSend } from "../custom/send-settings.js";
import { albumLayout } from "../format/album-layout.js";
import { photoLimit } from "../photo-limit.js";
import { folderFields } from "../folder-zip.js";
import { tookClientId } from "../send-watch.js";
import { uploadWatcher } from "../upload-watch.js";

/** The chunk size when the server names none we can use. */
export const DEFAULT_CHUNK_SIZE = 256000;

/** The smallest server chunk size accepted; anything below falls back to {@link DEFAULT_CHUNK_SIZE}. */
export const MIN_CHUNK_SIZE = 64000;

/** Chunks of one file in flight at once. */
export const MAX_CHUNKS_IN_FLIGHT = 3;

/** How long to wait for the server's word on an uploaded file before giving up (the default). */
export const DEFAULT_WAIT_MS = 120000;

/**
 * Seconds before the last chunk is sent again, by `floor(size / 30 MB)` (the default when the server sends no
 * `upload_file_timeout_replay_last_chunk`).
 */
export const DEFAULT_REPLAY_SECONDS = Object.freeze([30, 35, 40, 45, 50, 60]);

/** The size step of {@link DEFAULT_REPLAY_SECONDS}. */
export const REPLAY_SIZE_STEP = 31457280;

/**
 * How long one chunk request may take before it fails. A multipart call has no timeout of its own (kernel
 * endpoint.js), so without this a chunk the server never answers would hold the upload forever.
 */
export const CHUNK_TIMEOUT_MS = 60000;

/**
 * How long past the overall wait the last replay may still answer before the upload fails whatever the replay is
 * doing (the replay's own request timeout is {@link CHUNK_TIMEOUT_MS}, so this is the same length).
 */
export const FINAL_REPLAY_GRACE_MS = CHUNK_TIMEOUT_MS;

/** How often a wait looks at the clock, in real milliseconds. */
export const TICK_MS = 100;

/** Extensions sent as a photo. */
const PHOTO_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
/** The audio files `sendVoiceFile` sends as a voice message (Zalo's own voice notes are AAC). */
const VOICE_EXTS = new Set([".aac", ".m4a"]);

/** How much of a file the checksum reads at a time. */
const READ_MD5_STEP = 2 * 1024 * 1024;

/**
 * The lowercase extension of a path, without the dot.
 *
 * @param {string} p
 * @returns {string}
 */
function extOf(p) {
    return path.extname(p).slice(1).toLowerCase();
}

/**
 * How a file travels: "photo", "gif" or "file", and the type name of its upload result.
 *
 * @param {string} ext
 * @returns {{route: "photo"|"gif"|"file", fileType: "image"|"gif"|"video"|"others"}}
 */
function routeOf(ext) {
    if (PHOTO_EXTS.has(ext)) return { route: "photo", fileType: "image" };
    if (ext === "gif") return { route: "gif", fileType: "gif" };
    return { route: "file", fileType: ext === "mp4" ? "video" : "others" };
}

/**
 * The upload settings of the session, with the defaults.
 *
 * @param {object} ctx
 * @returns {{maxFile: number|null, maxBytes: number|null, maxMb: number|null, photoBytes: number, denied: string[], chunkSize: number,
 *   waitMs: number, replaySeconds: number[], replay: boolean}}
 */
export function uploadSettings(ctx) {
    const share = ctx?.settings?.features?.sharefile ?? {};
    const retry = ctx?.settings?.features?.retry_upload_file_configs ?? {};
    const maxMb = Number(share.max_size_share_file_v3);
    const chunk = Number(share.chunk_size_file);
    const wait = parseInt(retry.upload_file_timeout_wait_ctrl_event, 10);
    const replaySeconds =
        Array.isArray(retry.upload_file_timeout_replay_last_chunk) && retry.upload_file_timeout_replay_last_chunk.length
            ? retry.upload_file_timeout_replay_last_chunk.map(Number)
            : [...DEFAULT_REPLAY_SECONDS];
    return {
        maxFile: Number.isFinite(Number(share.max_file)) ? Number(share.max_file) : null,
        maxMb: Number.isFinite(maxMb) ? maxMb : null,
        maxBytes: Number.isFinite(maxMb) ? maxMb * 1024 * 1024 : null,
        photoBytes: photoLimit(share).mb * 1024 * 1024,
        denied: Array.isArray(share.restricted_ext_file) ? share.restricted_ext_file.map(String) : [],
        chunkSize: Number.isFinite(chunk) && chunk >= MIN_CHUNK_SIZE ? Math.floor(chunk) : DEFAULT_CHUNK_SIZE,
        waitMs: Number.isFinite(wait) ? wait : DEFAULT_WAIT_MS,
        replaySeconds,
        replay: retry.enable_resend_lastchunk === undefined ? true : !!retry.enable_resend_lastchunk,
    };
}

/**
 * Milliseconds before the last chunk of a `size`-byte upload is sent again.
 *
 * @param {number} size
 * @param {number[]} [seconds] - the server's table
 * @returns {number}
 */
export function replayDelayMs(size, seconds = DEFAULT_REPLAY_SECONDS) {
    const i = Math.min(Math.floor(Math.max(0, Number(size) || 0) / REPLAY_SIZE_STEP), seconds.length - 1);
    return seconds[i] * 1000;
}

/**
 * An image's size and display dimensions: the session's `imageMetadataGetter` when the engine gave one, else
 * image-size with the EXIF 90-degree rotations (orientations 5-8) swapping width and height.
 *
 * @param {object} ctx
 * @param {string} file
 * @returns {Promise<{width: number, height: number, size: number}>}
 */
async function imageMeta(ctx, file) {
    const getter = ctx?.options?.imageMetadataGetter;
    if (typeof getter === "function") {
        const meta = await getter(file);
        if (!meta) throw new ZaloApiError("Failed to get image metadata");
        return meta;
    }
    const { size } = await stat(file);
    const dims = await imageSizeFromFile(file);
    const turned = dims.orientation >= 5 && dims.orientation <= 8;
    return { width: turned ? dims.height : dims.width, height: turned ? dims.width : dims.height, size };
}

/**
 * The MD5 of a file, lowercase hex, read in steps.
 *
 * @param {string} file
 * @param {number} size
 * @returns {Promise<string>}
 */
async function md5Of(file, size) {
    const hash = createHash("md5");
    const fh = await open(file, "r");
    try {
        const buf = Buffer.alloc(Math.min(READ_MD5_STEP, Math.max(1, size)));
        for (let at = 0; at < size;) {
            const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - at), at);
            if (bytesRead === 0) break;
            hash.update(buf.subarray(0, bytesRead));
            at += bytesRead;
        }
    } finally {
        await fh.close();
    }
    return hash.digest("hex");
}

/**
 * Bytes `[start, start + length)` of a file.
 *
 * @param {string} file
 * @param {number} start
 * @param {number} length
 * @returns {Promise<Buffer>}
 */
async function readRange(file, start, length) {
    const fh = await open(file, "r");
    try {
        const buf = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
            const { bytesRead } = await fh.read(buf, got, length - got, start + got);
            if (bytesRead === 0) break;
            got += bytesRead;
        }
        return got === length ? buf : buf.subarray(0, got);
    } finally {
        await fh.close();
    }
}

/** A photo's bytes without its metadata. */
const photoBytes = async (file) => stripImageMetadata(await readFile(file));

/**
 * Look at every file before anything is sent: it exists, its extension is allowed, its size is within the limit.
 * Messages are the ones the engine has always shown.
 *
 * @param {object} ctx
 * @param {string[]} files
 * @param {ReturnType<typeof uploadSettings>} cfg
 * @param {Iterable<string>} [asFiles] - the photos and GIFs among them to send as files
 * @param {Iterable<string>} [folders] - the .zip files among them to send as folders
 * @returns {Promise<Array<{file: string, fileName: string, ext: string, size: number, route: string,
 *   fileType: string, width?: number, height?: number, metadataStripped?: boolean}>>} a photo's `size` is without its
 *   metadata; its bytes are read again when its turn comes ({@link photoBytes}), so an album is never held whole
 * @throws {ZaloApiError} for the first file that fails
 */
async function inspect(ctx, files, cfg, asFiles = [], folders = []) {
    const plain = new Set(asFiles);
    const whole = new Set(folders);
    const out = [];
    for (const file of files) {
        if (typeof file !== "string" || !file) throw new ZaloApiError("Invalid source type");
        let st;
        try {
            st = await stat(file);
        } catch {
            throw new ZaloApiError("File not found");
        }
        if (!st.isFile()) throw new ZaloApiError("File not found");
        const ext = extOf(file);
        const fileName = path.basename(file);
        if (cfg.denied.includes(ext)) throw new ZaloApiError(`File extension "${ext}" is not allowed`);
        const natural = routeOf(ext);
        // A photo or GIF Zalo does not take as one goes as a file, and is never read into memory.
        const isFile = natural.route !== "file" && (plain.has(file) || st.size > cfg.photoBytes);
        const { route, fileType } = isFile ? { route: "file", fileType: "others" } : natural;
        const item = { file, fileName, ext, size: st.size, route, fileType };
        if (route === "photo" || route === "gif") {
            const meta = await imageMeta(ctx, file);
            item.size = Number(meta.size ?? st.size);
            item.width = meta.width;
            item.height = meta.height;
        }
        if (cfg.maxBytes !== null && item.size > cfg.maxBytes) {
            throw new ZaloApiError(`File ${fileName} size exceed maximum size of ${cfg.maxMb}MB`);
        }
        if (item.size === 0) throw new ZaloApiError(`File ${fileName} is empty`);
        if (whole.has(file)) item.folder = await folderFields(file);
        if (route === "photo") {
            const clean = await photoBytes(file);
            item.size = clean.bytes.length;
            item.metadataStripped = clean.stripped;
        }
        out.push(item);
    }
    return out;
}

/**
 * A thread's id as the upload and send params carry it.
 *
 * @param {string} threadId
 * @param {boolean} group
 * @returns {{toid: string}|{grid: string}}
 */
function threadParam(threadId, group) {
    return group ? { grid: String(threadId) } : { toid: String(threadId) };
}

/**
 * The chunk paths and command ids by what goes up: `[path, user cmd, group cmd]`. A video and its thumbnail have
 * their own (`video/file/upload`, `video/thumb/upload`); everything else is a photo or a file.
 */
const CHUNK_PATHS = Object.freeze({
    photo: ["photo_original/upload", 11772, 11820],
    file: ["asyncfile/upload", 11776, 13000],
    video: ["video/file/upload", 12058, 12061],
    videoThumb: ["video/thumb/upload", 12059, 12062],
});

/**
 * The endpoint of one upload chunk.
 *
 * @param {"photo"|"file"} route
 * @param {boolean} group
 * @param {"video"|"videoThumb"} [upload] - a video's or a video thumbnail's own path instead of the route's
 * @returns {object}
 */
function chunkEndpoint(route, group, upload) {
    const [where, userCmd, groupCmd] = CHUNK_PATHS[upload ?? route];
    return {
        host: "file",
        path: `/api/${group ? "group" : "message"}/${where}`,
        cmd: group ? groupCmd : userCmd,
        method: "multipart",
        body: (a) => a.params,
        query: () => ({ type: group ? 11 : 2 }),
        file: (a) => ({
            field: "chunkContent",
            filename: a.fileName,
            type: "application/octet-stream",
            bytes: a.bytes,
        }),
        reply: "session",
        okCodes: [1],
        timeoutMs: CHUNK_TIMEOUT_MS,
        transform: (data, _args, { code }) => ({ data: data && typeof data === "object" ? data : {}, code }),
    };
}

/** `POST {file}/api/{message|group}/photo_original/send`. */
const photoSendEndpoint = (group) => ({
    host: "file",
    path: `/api/${group ? "group" : "message"}/photo_original/send`,
    cmd: group ? 11826 : 11773,
    method: "post",
    body: (a) => a.params,
    reply: "session",
});

/** `POST {file}/api/{message|group}/asyncfile/msg`. */
const fileSendEndpoint = (group) => ({
    host: "file",
    path: `/api/${group ? "group" : "message"}/asyncfile/msg`,
    cmd: group ? 13001 : 11777,
    method: "post",
    body: (a) => a.params,
    reply: "session",
});

/** `POST {file}/api/message/upthumb`: a GIF's thumbnail, always on the user path. */
const UPTHUMB = Object.freeze({
    host: "file",
    path: "/api/message/upthumb",
    method: "multipart",
    body: (a) => a.params,
    file: (a) => ({ field: "fileContent", filename: "blob", type: "image/png", bytes: a.bytes }),
    reply: "session",
});

/** A local GIF's chunk size. */
export const GIF_CHUNK_SIZE = 512000;

/** GIF chunks in flight at once (sent while fewer than six are waiting). */
export const GIF_CHUNKS_IN_FLIGHT = 6;

/**
 * `POST {file}/api/{message|group}/gif`: one chunk of a local GIF. An inner code 1 or 220 is a chunk taken while the
 * upload goes on (0, 1 and 220 all mean success); the chunk that says `isFinish`, or 0,
 * carries the message.
 */
const gifEndpoint = (group) => ({
    host: "file",
    path: `/api/${group ? "group" : "message"}/gif`,
    cmd: group ? 11194 : 11292,
    method: "multipart",
    body: (a) => a.params,
    query: () => ({ type: 1 }),
    file: (a) => ({ field: "chunkContent", filename: a.fileName, type: "application/octet-stream", bytes: a.bytes }),
    reply: "session",
    okCodes: [1, 220],
    timeoutMs: CHUNK_TIMEOUT_MS,
    transform: (data, _args, { code }) => ({ data: data && typeof data === "object" ? data : {}, code }),
});

/**
 * Upload a local GIF in chunks: every chunk but the last, at most {@link GIF_CHUNKS_IN_FLIGHT} at a time. The last one
 * makes the message, so it waits for the caller.
 *
 * @param {import("../api.js").Session} s
 * @param {{item: object, bytes: Buffer}} g - the GIF and its bytes
 * @param {boolean} group
 * @param {object} params - the message params, without `totalChunk` and `chunkId`
 * @param {ReturnType<typeof uploadWatcher>} watch
 * @returns {Promise<() => Promise<object>>} sends the last chunk; the reply of the chunk that finished the upload
 */
async function uploadGif(s, g, group, params, watch) {
    const total = Math.max(1, Math.ceil(g.bytes.length / GIF_CHUNK_SIZE));
    const def = gifEndpoint(group);
    let finished = null;
    let last = null;
    const send = async (chunkId) => {
        const start = (chunkId - 1) * GIF_CHUNK_SIZE;
        const bytes = g.bytes.subarray(start, Math.min(start + GIF_CHUNK_SIZE, g.bytes.length));
        const r = await s.call(def, {
            params: { ...params, totalChunk: total, chunkId },
            fileName: g.item.fileName,
            bytes,
        });
        last = r.data;
        watch.took(g.item.fileName, bytes.length);
        if (!finished && (r.code === 0 || r.data?.isFinish)) {
            finished = r.data;
            // Zalo may have made the message already: from here on it counts as sent.
            if (chunkId < total) {
                tookClientId(g.clientId, { left: true });
                watch.sending();
            }
        }
    };
    const rest = Array.from({ length: total - 1 }, (_, i) => i + 1);
    while (rest.length) {
        watch.signal?.throwIfAborted();
        await Promise.all(rest.splice(0, GIF_CHUNKS_IN_FLIGHT).map(send));
    }
    return async () => {
        tookClientId(g.clientId);
        await send(total);
        return finished ?? last ?? {};
    };
}

/**
 * What a chunk reply says.
 *
 * @param {"photo"|"file"} route
 * @param {{data: object, code: number}} reply
 * @returns {{done: boolean, duplicate: boolean}}
 */
function chunkState(route, { data, code }) {
    const id = route === "photo" ? data.photoId : data.fileId;
    const has = id !== undefined && id !== null && String(id) !== "-1" && String(id) !== "";
    if (code === 1) return { done: false, duplicate: has };
    const finished = route === "photo" ? data.finished || data.isFinish : data.finished;
    return { done: !!finished && has, duplicate: false };
}

/**
 * Photo URLs from a chunk reply, a replayed chunk's reply, or a `photo_success` control, filling a missing one from
 * the others; null when there is no full set. The sizes Zalo made of it (`thumbSize`, `fileSize`, `hdSize`, bytes) come
 * along when it says them: the send repeats them.
 *
 * @param {{normalUrl?: string, hdUrl?: string, thumbUrl?: string, thumbSize?: unknown, fileSize?: unknown,
 *   hdSize?: unknown}} u
 * @returns {{normalUrl: string, hdUrl: string, thumbUrl: string, sizes?: object}|null}
 */
function photoUrls(u) {
    const normalUrl = u?.normalUrl || u?.hdUrl;
    const thumbUrl = u?.thumbUrl;
    if (!normalUrl || !thumbUrl) return null;
    const sizes = {};
    for (const key of ["thumbSize", "fileSize", "hdSize"]) if (Number(u[key]) > 0) sizes[key] = Number(u[key]);
    return { normalUrl, hdUrl: u.hdUrl || normalUrl, thumbUrl, ...(Object.keys(sizes).length && { sizes }) };
}

/**
 * The control's own `data` inside a settlement (our listener passes the whole control as the settlement's `data`;
 * a listener that only calls the entry under the id makes none, see {@link awaitUrls}), parsed when it came as a
 * JSON string.
 *
 * @param {import("../kernel/session.js").UploadSettlement} settlement
 * @returns {object}
 */
function controlData(settlement) {
    const raw = settlement?.data;
    const content = raw && typeof raw === "object" ? (raw.content ?? raw) : {};
    let d = content?.data;
    if (typeof d === "string") {
        try {
            d = JSON.parse(d);
        } catch {
            d = null;
        }
    }
    return d && typeof d === "object" ? d : {};
}

/**
 * The URL(s) a settlement gives an upload, or null when it gives none.
 *
 * @param {"photo"|"file"} route
 * @param {import("../kernel/session.js").UploadSettlement} settlement
 * @returns {{fileUrl: string}|{normalUrl: string, hdUrl: string, thumbUrl: string}|null}
 */
function fromSettlement(route, settlement) {
    const d = controlData(settlement);
    if (route === "photo") return photoUrls({ ...d, normalUrl: d.org, hdUrl: d.hd, thumbUrl: d.thumb });
    const url = settlement?.url ?? (typeof d.url === "string" ? d.url : null);
    return typeof url === "string" && url ? { fileUrl: url } : null;
}

/**
 * The URL(s) a replayed last chunk's reply gives, or null when it is not a valid answer for this upload. A video
 * thumbnail's replay is read by its `normalUrl` alone, which stands for all three sizes.
 *
 * @param {"photo"|"file"} route
 * @param {string} id - the photoId or fileId
 * @param {object} data
 * @param {"video"|"videoThumb"} [upload]
 * @returns {{fileUrl: string}|{normalUrl: string, hdUrl: string, thumbUrl: string}|null}
 */
function fromReplay(route, id, data, upload) {
    if (upload === "videoThumb") {
        const url = String(data?.photoId) === id ? data?.normalUrl : null;
        return typeof url === "string" && url ? { normalUrl: url, hdUrl: url, thumbUrl: url } : null;
    }
    if (route === "photo") return String(data?.photoId) === id ? photoUrls(data) : null;
    return String(data?.fileId) === id && typeof data?.url === "string" && data.url ? { fileUrl: data.url } : null;
}

/**
 * Wait for the server's word on an uploaded file: the listener's settlement, or a replayed last chunk.
 *
 * Two listeners can deliver the settlement. Ours calls `ctx.uploadCallbacks.settle(id, {url, kind, data})` with the
 * whole control; one that knows only the Map calls the function it finds under the id with `{fileUrl, fileId}`.
 * So while a file waits, a callback of ours stands under its id (when nothing else is registered there). The
 * callback takes only a `{fileUrl}` that is a non-empty string, and only for a file (a photo needs the whole set of
 * URLs, which only the control has). Under our listener the registry's `settle()` calls that callback and then
 * hands the waiter the control; the callback acts one macrotask later, so the control (which reached the waiter
 * first) is what the upload uses, and the callback finds the wait over and does nothing. Either way the settlement
 * was taken, so nothing is left in the registry's early cache.
 *
 * @param {import("../api.js").Session} s
 * @param {object} p
 * @param {"photo"|"file"} p.route
 * @param {string} p.id - the photoId or fileId the settlement comes under
 * @param {number} p.size - the file's size (it picks the replay delay)
 * @param {() => Promise<{data: object, code: number}>} p.replay - send the last chunk again
 * @param {ReturnType<typeof uploadSettings>} p.cfg
 * @param {string} p.fileName - for the error
 * @param {"video"|"videoThumb"} [p.upload] - a video's or a video thumbnail's own upload
 * @param {AbortSignal} [p.signal] - gives up waiting (the send failed elsewhere)
 * @returns {Promise<{fileUrl: string}|{normalUrl: string, hdUrl: string, thumbUrl: string}>}
 * @throws {ZaloApiError} code "UPLOAD_TIMEOUT" when nothing came within the wait and the last replay gave nothing,
 *   or {@link FINAL_REPLAY_GRACE_MS} after the wait whatever the last replay is doing
 */
function awaitUrls(s, { route, id, size, replay, cfg, fileName, upload, signal }) {
    return new Promise((resolve, reject) => {
        const stop = new AbortController();
        const start = s.now();
        const replayAt = cfg.replay ? start + replayDelayMs(size, cfg.replaySeconds) : Infinity;
        const deadline = start + cfg.waitMs;
        const lastChance = deadline + (cfg.replay ? FINAL_REPLAY_GRACE_MS : 0);
        let finished = false;
        let replayed = false;
        let replayedLast = false;
        let timer = null;
        const bridge = (d) => {
            const url = d?.fileUrl;
            if (route !== "file" || typeof url !== "string" || !url) return;
            setImmediate(() => finish(resolve, { fileUrl: url }));
        };
        /** Stand under the id for a Map-only listener, unless something else is registered there. */
        const plant = () => {
            if (!finished && !s.uploads.has(id)) s.uploads.set(id, bridge);
        };
        const finish = (fn, value) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            stop.abort();
            signal?.removeEventListener("abort", onAbort);
            if (s.uploads.get(id) === bridge) s.uploads.delete(id);
            fn(value);
        };
        const onAbort = () => finish(reject, signal.reason ?? new Error("aborted"));
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        const timeout = (cause) => {
            const err = new ZaloApiError(
                `Zalo did not confirm the upload of ${fileName} within ${Math.round(cfg.waitMs / 1000)} s`,
            );
            err.code = "UPLOAD_TIMEOUT";
            if (cause) err.cause = cause;
            return err;
        };
        const tryReplay = async (last) => {
            let urls = null;
            let failure = null;
            try {
                const reply = await replay();
                urls = fromReplay(route, id, reply.data, upload);
            } catch (e) {
                failure = e;
            }
            if (urls) finish(resolve, urls);
            else if (last) finish(reject, timeout(failure));
        };

        const wait = () => {
            plant();
            s.uploads
                .waitFor(id, { signal: stop.signal })
                .then((settlement) => {
                    const urls = fromSettlement(route, settlement);
                    if (urls) finish(resolve, urls);
                    else if (!finished) wait(); // a control without what we need: keep waiting
                })
                .catch(() => {});
        };
        wait();

        const check = () => {
            if (finished) return;
            const now = s.now();
            if (now >= lastChance) {
                // The last replay never answered (or there is none): give up whatever it is doing.
                finish(reject, timeout(null));
                return;
            }
            if (now >= deadline && !replayedLast) {
                replayedLast = true;
                replayed = true; // the early replay, if it was still due, is this one
                tryReplay(true);
            }
            if (!replayed && now >= replayAt) {
                replayed = true;
                tryReplay(false);
            }
            plant(); // back in place should it have expired (a server wait longer than the registry's entry life)
            timer = setTimeout(check, TICK_MS);
        };
        check();
    });
}

/**
 * Upload one photo or file in chunks and learn its URL(s).
 *
 * @param {import("../api.js").Session} s
 * @param {object} item - from {@link inspect}
 * @param {{group: boolean, threadId: string, cfg: ReturnType<typeof uploadSettings>, signal?: AbortSignal,
 *   watch?: ReturnType<typeof uploadWatcher>}} where
 * @returns {Promise<{item: object, clientId: number, reply: object, urls: object|null, wait: Promise<object>|null}>}
 *   `wait` resolves to the URL(s) when they come later (a file, or a photo whose reply had none)
 */
async function uploadChunks(s, item, { group, threadId, cfg, signal, watch }) {
    const route = item.route;
    const def = chunkEndpoint(route, group, item.upload);
    const clientId = s.draftClientId();
    const totalChunk = Math.max(1, Math.ceil(item.size / cfg.chunkSize));
    const base = {
        totalChunk,
        fileName: item.fileName,
        clientId,
        totalSize: item.size,
        imei: s.ctx.imei,
        chunkId: 0,
        ...threadParam(threadId, group),
    };
    const photo = route === "photo" ? (await photoBytes(item.file)).bytes : null;
    if (photo && photo.length !== item.size) throw new ZaloApiError(`${item.fileName} changed while it was being sent`);
    const argsOf = async (chunkId) => {
        const start = (chunkId - 1) * cfg.chunkSize;
        const length = Math.min(cfg.chunkSize, item.size - start);
        const bytes = photo ? photo.subarray(start, start + length) : await readRange(item.file, start, length);
        return { params: { ...base, chunkId }, fileName: item.fileName, bytes };
    };
    // Chunks are read one after another, so they go out in chunkId order however the reads interleave.
    let reading = Promise.resolve();
    const post = async (chunkId) => {
        const read = reading.then(() => argsOf(chunkId));
        reading = read.catch(() => {});
        const args = await read;
        signal?.throwIfAborted();
        const reply = await s.call(def, args);
        watch?.took(item.fileName, args.bytes.length);
        return { ...reply, ...chunkState(route, reply), args };
    };

    // Every chunk but the last, at most MAX_CHUNKS_IN_FLIGHT at a time; a reply that already settles the
    // upload (finished, or "already uploaded") ends it early.
    let next = 1;
    let early = null;
    let failed = false;
    const worker = async () => {
        while (!failed && !early && next < totalChunk) {
            const chunkId = next++;
            try {
                const r = await post(chunkId);
                if (r.done || r.duplicate) early ??= r;
            } catch (e) {
                failed = true;
                throw e;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CHUNKS_IN_FLIGHT, totalChunk - 1) }, worker));
    const last = early ?? (await post(totalChunk));
    const data = last.data;

    if (!last.done && !last.duplicate) {
        throw new ZaloApiError(`Zalo did not finish the upload of ${item.fileName}`, last.code || null);
    }
    const id = String(route === "photo" ? data.photoId : data.fileId);
    const replay = () => s.call(def, last.args);

    if (route === "photo") {
        const urls = photoUrls(data);
        if (urls) return { item, clientId, reply: data, urls, wait: null };
    } else if (last.duplicate && typeof data.url === "string" && data.url) {
        return { item, clientId, reply: data, urls: { fileUrl: data.url }, wait: null };
    }
    if (last.duplicate) {
        // A duplicate with no URL is given up on (a retry would need a new clientId).
        throw new ZaloApiError(`Zalo reports ${item.fileName} as already uploaded but gave no URL for it`, 1);
    }
    const wait = awaitUrls(s, {
        route,
        id,
        size: item.size,
        replay,
        cfg,
        fileName: item.fileName,
        upload: item.upload,
        signal,
    });
    wait.catch(() => {}); // awaited by the caller; never an unhandled rejection meanwhile
    return { item, clientId, reply: data, urls: null, wait };
}

/** One signal of two, the second optional. */
const anySignal = (own, callers) => (callers ? AbortSignal.any([own, callers]) : own);

/** Bytes of all the items. */
const sizeOf = (items) => items.reduce((n, it) => n + it.size, 0);

/**
 * Upload every photo and file of a send, one file after another (a file's settlement wait does not hold up the
 * next upload), then wait for every URL.
 *
 * @param {import("../api.js").Session} s
 * @param {object[]} items
 * @param {{group: boolean, threadId: string, cfg: ReturnType<typeof uploadSettings>,
 *   watch: ReturnType<typeof uploadWatcher>}} where
 * @returns {Promise<Array<{item: object, clientId: number, reply: object, urls: object}>>}
 */
async function uploadAll(s, items, where) {
    // A failure anywhere ends the other files' waits too, so no timer outlives the call.
    const giveUp = new AbortController();
    const at = { ...where, signal: anySignal(giveUp.signal, where.watch.signal) };
    const uploads = [];
    try {
        for (const item of items) uploads.push(await uploadChunks(s, item, at));
        for (const u of uploads) if (!u.urls) u.urls = await u.wait;
        for (const u of uploads) {
            if (u.item.route === "file") u.checksum = await md5Of(u.item.file, u.item.size);
        }
        at.signal.throwIfAborted();
    } catch (e) {
        giveUp.abort(e);
        throw e;
    }
    return uploads;
}

/**
 * The result `uploadAttachment` gives for one upload, the shape its callers have always read.
 *
 * @param {object} u
 * @returns {object}
 */
function uploadResult(u) {
    const { item, reply, urls } = u;
    if (item.route === "photo") {
        return {
            fileType: "image",
            width: item.width,
            height: item.height,
            totalSize: item.size,
            hdSize: item.size,
            finished: reply.finished,
            normalUrl: urls.normalUrl,
            hdUrl: urls.hdUrl,
            thumbUrl: urls.thumbUrl,
            chunkId: reply.chunkId,
            photoId: reply.photoId,
            clientFileId: reply.clientFileId,
        };
    }
    return {
        fileType: item.fileType,
        ...reply,
        fileUrl: urls.fileUrl,
        fileId: String(reply.fileId),
        totalSize: item.size,
        fileName: item.fileName,
        checksum: u.checksum,
    };
}

/** `POST {file}/api/{message|group}/forward`: the send that makes a video message from its uploaded addresses. */
const forwardEndpoint = (group) => ({
    host: "file",
    path: `/api/${group ? "group" : "message"}/forward`,
    cmd: group ? 11818 : 11199,
    method: "post",
    body: (a) => a.params,
    reply: "session",
});

/** `POST {file}/api/message/renewlink`: a media address made good for the conversation it is forwarded to. */
const RENEW_LINK = Object.freeze({
    host: "file",
    path: "/api/message/renewlink",
    cmd: 12094,
    method: "post",
    body: (a) => a.params,
    reply: "session",
});

/** The kinds whose address is renewed before a forward. */
const { FILE: FORWARD_FILE, PHOTO: FORWARD_PHOTO, VIDEO: FORWARD_VIDEO } = FORWARD_TYPE;

/** The `zsource` of a forwarded video (the send-source tracker's value). */
const ZSOURCE_FORWARD_VIDEO = 704;

/** How long a renewal answered `async` may wait for its push before it fails (the default). */
export const RENEW_WAIT_MS = 120000;

/** The step of the renewal's ask-again delays (30, 60, 90 s: a Fibonacci run of this step). */
export const RENEW_STEP_MS = 30000;

/** The key a renewal's push settles under in the upload registry (src/zalo/listener/dispatch.js). */
export const renewKey = (url) => `renew_link:${url}`;

/**
 * Whether the account forwards through link renewal: Zalo's `async_forward` setting, on for every account
 * (`open_mode` 1) unless the server says otherwise; `open_mode` n opens it to the accounts whose id's last three
 * digits are a multiple of n.
 *
 * @param {object} ctx
 * @returns {boolean}
 */
export function renewsOnForward(ctx) {
    const cfg = ctx?.settings?.features?.async_forward ?? {};
    const on = cfg.on === undefined ? 1 : Number(cfg.on);
    const mode = cfg.open_mode === undefined ? 1 : Number(cfg.open_mode);
    if (!on || !mode || Number.isNaN(mode)) return false;
    const tail = Number(String(ctx?.uid ?? "").slice(-3));
    return String(ctx?.uid ?? "") !== "" && !Number.isNaN(tail) && tail % mode === 0;
}

/**
 * What a renewal answer (its reply, or its push) gives: `{oriUrl, hdUrl, thumbUrl}` when it names a `normal` size,
 * `{url}` when it names a `fileUrl` (`renewUrl` in the push), else null.
 *
 * @param {object} d
 * @returns {{url: string}|{oriUrl: string, hdUrl: string, thumbUrl: string}|null}
 */
function renewedOf(d) {
    if (!d || typeof d !== "object") return null;
    if (d.normal) return { oriUrl: d.normal, hdUrl: d.hd || "", thumbUrl: d.thumb || "" };
    const url = d.fileUrl || d.renewUrl;
    return typeof url === "string" && url ? { url } : null;
}

/**
 * Renew one address of a forward: `renewlink` with the whole message info plus what `extra` adds, `isE2EE` and
 * `isOriginal`. An `async` answer waits for the `renew_link` push (matched by the address) and asks again after 30, 60
 * and 90 s (each give or take up to ten seconds); it gives up once the next delay would reach the wait.
 *
 * @param {import("../api.js").Session} s
 * @param {{thread: string, group: boolean, clientId: string, msgType: number, info: object, url: string,
 *   extra?: object, isOriginal?: number, waitMs?: number}} r - `extra`: `{renewType}` for a video, `{url}` for a
 *   photo; `waitMs`: a shorter wait than Zalo's, for a caller with another way to send
 * @returns {Promise<{url: string}|{oriUrl: string, hdUrl: string, thumbUrl: string}>}
 * @throws {ZaloApiError} when Zalo refuses it or nothing comes in time
 */
async function renewLink(s, { thread, group, clientId, msgType, info, url, extra = {}, isOriginal = 0, waitMs }) {
    const allowed = Number(s.ctx?.settings?.features?.async_forward?.timeout_wait_ctrl) || RENEW_WAIT_MS;
    const limit = Math.min(allowed, waitMs ?? allowed);
    const own = thread === String(s.ctx?.loginInfo?.send2me_id ?? "");
    const params = {
        toId: thread,
        msgType,
        msgInfo: JSON.stringify({ ...info, ...extra, isE2EE: 0, isOriginal }),
        clientId,
        imei: s.ctx.imei,
        isGroup: group || own ? 1 : 0,
    };
    const stop = new AbortController();
    const pushed = s.uploads.waitFor(renewKey(url), { signal: stop.signal }).then(
        (settlement) => {
            const d = settlement?.data ?? {};
            const error = Number(d.error ?? d.errorCode ?? 0);
            return error === 0 ? (renewedOf(d) ?? { failed: "no address" }) : { failed: error };
        },
        () => null,
    );
    let pre = 0;
    let cur = 1;
    try {
        for (;;) {
            const d = await s.call(RENEW_LINK, { params });
            if (!d?.async) {
                const got = renewedOf(d);
                if (!got) throw new ZaloApiError("Zalo did not renew the media's address");
                return got;
            }
            const step = (pre + cur) * RENEW_STEP_MS;
            [pre, cur] = [cur, pre + cur];
            if (step >= limit) throw new ZaloApiError("Zalo did not renew the media's address in time");
            const delay = step >= RENEW_STEP_MS ? step + 1000 * (Math.floor(20 * Math.random()) - 9) : step;
            const until = s.now() + delay;
            let timer = null;
            const due = new Promise((resolve) => {
                const tick = () => (s.now() >= until ? resolve(null) : (timer = setTimeout(tick, TICK_MS)));
                tick();
            });
            const got = await Promise.race([pushed, due]);
            clearTimeout(timer);
            if (got?.failed !== undefined)
                throw new ZaloApiError(`Zalo did not renew the media's address (${got.failed})`);
            if (got) return got;
        }
    } finally {
        stop.abort();
    }
}

/**
 * A video's info with its two addresses renewed; a thumbnail that is not renewed keeps its own.
 *
 * @param {import("../api.js").Session} s
 * @param {{thread: string, group: boolean, clientId: string}} to
 * @param {object} info
 * @returns {Promise<object>}
 */
async function renewedVideo(s, to, info) {
    const renew = (url, renewType, isOriginal) =>
        renewLink(s, { ...to, msgType: FORWARD_VIDEO, info, url, extra: { renewType }, isOriginal });
    const [video, thumb] = await Promise.all([
        renew(info.videoUrl, 1, 0),
        info.thumbUrl ? renew(info.thumbUrl, 0, 1).catch(() => null) : null,
    ]);
    return {
        ...info,
        videoUrl: video?.url || info.videoUrl,
        thumbUrl: thumb?.oriUrl || thumb?.hdUrl || thumb?.thumbUrl || info.thumbUrl,
    };
}

/**
 * Stamp a send's reply with the clientId it went out with (Zalo answers only `msgId`).
 *
 * @param {unknown} reply
 * @param {number|string} clientId
 * @returns {object}
 */
function stamped(reply, clientId) {
    const out = reply && typeof reply === "object" ? reply : {};
    out.cliMsgId = String(clientId);
    return out;
}

/**
 * Say on a send's error what had gone out before it (`partial`), for a caller that sends the rest again.
 *
 * @param {unknown} e
 * @param {ReturnType<typeof uploadWatcher>} watch
 * @param {{message: object|null, attachment: object[]}} responses - `attachment[i]` in send order: files and photos as
 *   given, GIFs last
 * @returns {unknown} the error; `partial.began`: a message was asked for, so nothing before it was only an upload;
 *   `partial.unsure`: Zalo did not answer whether the one that failed went out
 */
function withPartial(e, watch, responses) {
    if (e && typeof e === "object") {
        e.partial = { ...responses, began: watch.began, unsure: watch.began && !isRefusal(e) };
    }
    return e;
}

/**
 * The upload calls, bound to one session handle.
 *
 * @param {import("../api.js").Session} s
 * @returns {{
 *   sendAttachments: (message: {msg?: string, attachments: string|string[], quote?: object, mentions?: object[],
 *     styles?: object[], urgency?: number, ttl?: number}, threadId: string, type?: number) =>
 *     Promise<{message: object|null, attachment: object[]}>,
 *   uploadAttachment: (sources: string|string[], threadId: string, type?: number) => Promise<object[]>,
 *   sendVideoFile: (options: object, threadId: string, type?: number) => Promise<object>,
 *   sendVoiceFile: (options: {file: string, ttl?: number}, threadId: string, type?: number) => Promise<object>,
 *   forwardMedia: (media: object, threadId: string, type?: number) => Promise<object>,
 * }}
 */
export function uploadMethods(s) {
    /**
     * Refuse an empty list, too many files, or a missing thread before anything is read.
     *
     * @param {unknown} list
     * @param {string} threadId
     * @param {ReturnType<typeof uploadSettings>} cfg
     * @returns {string[]}
     */
    const checkList = (list, threadId, cfg) => {
        if (!threadId) throw new ZaloApiError("Missing threadId");
        const files = list === undefined || list === null ? [] : Array.isArray(list) ? list : [list];
        if (!files.length) throw new ZaloApiError("Missing sources");
        if (cfg.maxFile !== null && files.length > cfg.maxFile) {
            throw new ZaloApiError("Exceed maximum file of " + cfg.maxFile);
        }
        return files;
    };

    /**
     * Upload files to a conversation without sending them.
     *
     * @param {string|string[]} sources - local file paths
     * @param {string} threadId - the user or group the files are for
     * @param {number} [type] - 0 a user, 1 a group
     * @returns {Promise<object[]>} one result per file, in order: a photo's `{fileType: "image", width, height,
     *   totalSize, hdSize, finished, normalUrl, hdUrl, thumbUrl, chunkId, photoId, clientFileId}`, a file's upload
     *   reply plus `{fileType, fileUrl, fileId, totalSize, fileName, checksum}`
     */
    async function uploadAttachment(sources, threadId, type = THREAD_TYPE.USER) {
        const cfg = uploadSettings(s.ctx);
        const files = checkList(sources, threadId, cfg);
        const group = Number(type) === THREAD_TYPE.GROUP;
        // A GIF goes up through this call as a plain file, as it always has.
        const items = (await inspect(s.ctx, files, cfg)).map((it) =>
            it.route === "gif" ? { ...it, route: "file", fileType: "others" } : it,
        );
        const uploads = await uploadAll(s, items, {
            group,
            threadId: String(threadId),
            cfg,
            watch: uploadWatcher(sizeOf(items)),
        });
        return uploads.map(uploadResult);
    }

    /**
     * Send local files to a conversation, with an optional caption: the `attachments` half of `sendMessage`.
     *
     * @param {{msg?: string, attachments: string|Array<string|{path: string, caption?: string, mentions?: object[]}>,
     *   quote?: object, mentions?: object[], styles?: object[], urgency?: number, ttl?: number, asFiles?: string[],
     *   folders?: string[], beforeSend?: () => Promise<unknown>}} message - `attachments` are local file paths, a photo's or a GIF's with
     *   words of its own if it has some (`msg` then goes before them); `asFiles` names the photos and GIFs among them that go as files,
     *   `folders` the .zip files that are whole folders (../folder-zip.js);
     *   `beforeSend` runs once everything is uploaded, before the first message: words the caller sends itself
     * @param {string} threadId - the user or group to send to
     * @param {number} [type] - 0 a user, 1 a group
     * @returns {Promise<{message: object|null, attachment: object[]}>} `message` is the caption's own send, when it
     *   went separately; `attachment[i]` the send of each file (`{msgId, cliMsgId}`), photos and files in the order
     *   given, then GIFs
     * @throws {Error} with `.partial`: what had gone out ({@link withPartial})
     */
    async function sendAttachments(message, threadId, type = THREAD_TYPE.USER) {
        const cfg = uploadSettings(s.ctx);
        const list = checkList(message?.attachments, threadId, cfg);
        const files = list.map((f) => (typeof f?.path === "string" ? f.path : f));
        const group = Number(type) === THREAD_TYPE.GROUP;
        const thread = String(threadId);
        const items = await inspect(s.ctx, files, cfg, message.asFiles, message.folders);

        const caption = typeof message.msg === "string" ? message.msg : "";
        const asDesc = items.length === 1 && items[0].route === "photo" && !list[0]?.caption;
        // A photo's own caption has no styles at Zalo: a caller that gives some sends the caption as a text before it.
        const apart = Boolean(message.quote) || message.captionApart === true;
        const responses = { message: null, attachment: [] };
        // Every photo and GIF can have words of its own, in an album too, as Zalo sends them. A file has none.
        items.forEach((it, i) => {
            const own = list[i]?.caption;
            if (!own) return;
            if (it.route === "file") throw new ZaloApiError(`${it.fileName} goes as a file, which has no caption`);
            it.desc = own;
            it.mentions = mentionsOf(group, own, list[i].mentions);
        });
        const wordsFirst = caption.length > 0 && (!asDesc || apart);
        // A photo's caption carries its mentions in the photo's own params (`mentionInfo`, groups only), as Zalo
        // sends them: without it the phones show the names as plain text.
        const mentions = asDesc && !apart ? mentionsOf(group, caption, message.mentions) : [];
        const sendWords = async () => {
            await message.beforeSend?.();
            if (!wordsFirst) return;
            const text = { ...message };
            for (const key of ["attachments", "asFiles", "folders", "captionApart", "beforeSend"]) delete text[key];
            const sent = await s.api.sendMessage(text, threadId, type);
            responses.message = sent?.message ?? null;
        };
        const watch = uploadWatcher(sizeOf(items));
        try {
            const own = await settingsForSend(s, thread, group, message.ttl);
            const desc = wordsFirst ? "" : caption;
            return await sendItems(items, { group, thread, cfg, desc, mentions, responses, own, watch, sendWords });
        } catch (e) {
            throw withPartial(e, watch, responses);
        }
    }

    /** Upload all the items, then send the words and each item, filling `responses.attachment` as each goes out. */
    async function sendItems(items, { group, thread, cfg, desc, mentions = [], responses, own, watch, sendWords }) {
        const where = { group, threadId: thread, cfg, watch };
        const uploads = await uploadAll(
            s,
            items.filter((it) => it.route !== "gif"),
            where,
        );
        const wordsOf = (item) => item.desc ?? desc;
        const gifParams = (g) => ({
            clientId: String(g.clientId),
            fileName: g.item.fileName,
            totalSize: g.item.size,
            width: g.item.width,
            height: g.item.height,
            msg: wordsOf(g.item),
            type: 1,
            ttl: own.ttl,
            ...(group ? { visibility: own.visibility } : {}),
            ...threadParam(thread, group),
            thumb: g.thumbUrl,
            checksum: g.checksum,
            totalChunk: 1,
            chunkId: 1,
        });
        const gifs = [];
        for (const item of items.filter((it) => it.route === "gif")) {
            const clientId = s.draftClientId();
            watch.signal?.throwIfAborted();
            const bytes = await readRange(item.file, 0, item.size);
            const thumb = await s.call(UPTHUMB, { params: { clientId, imei: s.ctx.imei }, bytes });
            const g = { item, clientId, bytes, thumbUrl: thumb?.url, checksum: await md5Of(item.file, item.size) };
            gifs.push({ clientId, finish: await uploadGif(s, g, group, gifParams(g), watch) });
        }

        watch.sending();
        await sendWords();

        const photos = uploads.filter((u) => u.item.route === "photo");
        const layout = photos.length > 1 ? String(s.now()) : null;
        const skeletonLayout = layout ? albumLayout(photos.map((p) => p.item)) : null;
        const language = s.ctx.language;
        for (const u of uploads) {
            const { item, clientId, urls } = u;
            let params;
            let def;
            if (item.route === "photo") {
                const index = photos.indexOf(u);
                const tags = item.mentions ?? mentions;
                params = {
                    photoId: u.reply.photoId,
                    clientId: String(clientId),
                    desc: wordsOf(item),
                    width: item.width,
                    height: item.height,
                    rawUrl: urls.normalUrl,
                    thumbUrl: urls.thumbUrl,
                    hdUrl: urls.hdUrl,
                    ...(group ? { oriUrl: urls.normalUrl } : { normalUrl: urls.normalUrl }),
                    ...urls.sizes,
                    ...(layout
                        ? { groupLayoutId: layout, idInGroup: index, isGroupLayout: 1, totalItemInGroup: photos.length }
                        : {}),
                    ...threadParam(thread, group),
                    language,
                    ...(skeletonLayout ? { skeletonLayout } : {}),
                    ...(layout ? { extMsgProp: JSON.stringify({ groupMediaMsg: { groupLayoutId: layout } }) } : {}),
                    ...(group && tags.length ? { mentionInfo: JSON.stringify(tags) } : {}),
                    zsource: -1,
                    ttl: own.ttl,
                    imei: s.ctx.imei,
                };
                def = photoSendEndpoint(group);
            } else {
                params = {
                    fileId: String(u.reply.fileId),
                    checksum: u.checksum,
                    checksumSha: "",
                    extension: item.ext,
                    totalSize: item.size,
                    fileName: item.fileName,
                    clientId,
                    ...(item.folder ?? { fType: 1, fileCount: 0, fdata: "{}" }),
                    ...threadParam(thread, group),
                    fileUrl: urls.fileUrl,
                    zsource: -1,
                    ttl: own.ttl,
                    ...(group ? {} : { imei: s.ctx.imei }),
                };
                def = fileSendEndpoint(group);
            }
            tookClientId(clientId);
            responses.attachment.push(stamped(await s.call(def, { params }), clientId));
        }
        for (const g of gifs) responses.attachment.push(stamped(await g.finish(), g.clientId));
        return responses;
    }

    /**
     * Send a local video file as a video message, in Zalo's order: the video through its own chunk path (its URL
     * from the listener's `video_done`/`file_done`), then a local thumbnail through the video-thumbnail path, then
     * (while `async_forward` is on) the renewal of both addresses for the conversation, then the forward-video
     * send. Confirmed live.
     *
     * @param {{file: string, thumbnailFile?: string, thumbnailUrl?: string, msg?: string, duration?: number,
     *   width: number, height: number, ttl?: number, beforeSend?: () => Promise<unknown>}} options - a local thumbnail
     *   or its URL; `duration` in ms; `beforeSend` as in {@link sendAttachments}
     * @param {string} threadId
     * @param {number} [type] - 0 a user, 1 a group
     * @returns {Promise<{msgId: string, cliMsgId: string, videoUrl: string, thumbnailUrl: string}>} the addresses
     *   the message went out with
     * @throws {ZaloApiError} before any request, for no file, a file that is not a video's route (a photo or a GIF),
     *   no thumbnail, missing geometry or a thread type other than 0/1
     */
    async function sendVideoFile(options, threadId, type = THREAD_TYPE.USER) {
        const t = Number(type);
        if (t !== THREAD_TYPE.USER && t !== THREAD_TYPE.GROUP) throw new ZaloApiError("Thread type is invalid");
        if (!options?.file) throw new ZaloApiError("Missing video file");
        if (!options.thumbnailFile && !options.thumbnailUrl) {
            throw new ZaloApiError(
                "A video needs a thumbnail: a local image (thumbnailFile) or its URL (thumbnailUrl)",
            );
        }
        const width = Number(options.width);
        const height = Number(options.height);
        if (!(width > 0) || !(height > 0)) {
            throw new ZaloApiError("A video needs its width and height (Zalo refuses one without them, code 114)");
        }
        const cfg = uploadSettings(s.ctx);
        checkList([options.file], threadId, cfg);
        const [video] = await inspect(s.ctx, [options.file], cfg);
        if (video.route !== "file") throw new ZaloApiError(`${video.fileName} is not a video file`);
        let thumb = null;
        if (options.thumbnailFile && !options.thumbnailUrl) {
            [thumb] = await inspect(s.ctx, [options.thumbnailFile], cfg);
            if (thumb.route !== "photo") throw new ZaloApiError(`${thumb.fileName} is not a jpg, png or webp image`);
        }
        const group = t === THREAD_TYPE.GROUP;
        const thread = String(threadId);
        const watch = uploadWatcher(sizeOf(thumb ? [video, thumb] : [video]));
        const where = { group, threadId: thread, cfg, watch };
        // The message's clientId comes first: the uploads draw theirs after it.
        const clientId = String(s.draftClientId());

        // One upload after the other, each waiting for its address before the next begins.
        const giveUp = new AbortController();
        const upload = async (item) => {
            const u = await uploadChunks(s, item, {
                ...where,
                signal: anySignal(giveUp.signal, watch.signal),
            });
            return u.urls ?? (await u.wait);
        };
        let videoUrl;
        let thumbnailUrl = options.thumbnailUrl;
        try {
            videoUrl = (await upload({ ...video, fileType: "video", upload: "video" })).fileUrl;
            if (thumb) {
                const urls = await upload({ ...thumb, upload: "videoThumb" });
                thumbnailUrl = group ? urls.normalUrl : urls.hdUrl;
            }
        } catch (e) {
            giveUp.abort(e);
            throw e;
        }
        if (!videoUrl) throw new ZaloApiError("Zalo gave no address for the uploaded video");
        if (!thumbnailUrl) throw new ZaloApiError("Zalo gave no address for the uploaded thumbnail");

        const info = {
            videoUrl,
            thumbUrl: thumbnailUrl,
            duration: Number(options.duration) || 1,
            width,
            height,
            fileSize: video.size,
            properties: null,
            title: options.msg ?? "",
        };
        if (Number(s.ctx?.settings?.features?.forward_messages?.enable_forward_video_rotation) === 1) {
            info.videoRotation = 0;
        }
        if (renewsOnForward(s.ctx)) Object.assign(info, await renewedVideo(s, { thread, group, clientId }, info));
        const own = await settingsForSend(s, thread, group, options.ttl);
        const params = group ? { grid: thread, visibility: own.visibility } : { toId: thread, imei: s.ctx.imei };
        params.ttl = own.ttl;
        params.zsource = ZSOURCE_FORWARD_VIDEO;
        params.msgType = FORWARD_VIDEO;
        params.clientId = clientId;
        params.msgInfo = JSON.stringify(info);
        watch.sending();
        let sent;
        try {
            await options.beforeSend?.();
            tookClientId(clientId);
            sent = stamped(await s.call(forwardEndpoint(group), { params }), clientId);
        } catch (e) {
            throw withPartial(e, watch, { message: null, attachment: [] });
        }
        return { ...sent, videoUrl: info.videoUrl, thumbnailUrl: info.thumbUrl };
    }

    /**
     * Forward a message of a kind that has its own content (a file, photo, voice, GIF, video or location) by the
     * addresses it already has: nothing is uploaded. A file's, photo's and video's address is first made good for the
     * new conversation.
     *
     * @param {{msgType: number, info: object, reference?: object|null, decorLog?: object|null, zsource?: number,
     *   ttl?: number, waitMs?: number}} media - `msgType`: {@link FORWARD_TYPE}; `info`: that kind's `msgInfo`;
     *   `reference` and `decorLog`: src/zalo/custom/forward.js `buildForwardReference`; `waitMs`: at most this long for
     *   a renewed address
     * @param {string} threadId
     * @param {number} [type] - 0 a user, 1 a group
     * @returns {Promise<{msgId: string, cliMsgId: string}>}
     * @throws {ZaloApiError} when the address cannot be renewed (`nothingSent` on the error), or Zalo refuses the forward
     */
    async function forwardMedia(media, threadId, type = THREAD_TYPE.USER) {
        if (!threadId) throw new ZaloApiError("Missing threadId");
        const { msgType, reference, decorLog, waitMs } = media;
        const group = Number(type) === THREAD_TYPE.GROUP;
        const thread = String(threadId);
        const clientId = String(s.draftClientId());
        const to = { thread, group, clientId, msgType, waitMs };
        const info = { ...media.info };
        if (renewsOnForward(s.ctx)) {
            try {
                if (msgType === FORWARD_VIDEO) Object.assign(info, await renewedVideo(s, to, info));
                else if (msgType === FORWARD_FILE) {
                    info.url = (await renewLink(s, { ...to, info, url: info.url })).url ?? info.url;
                } else if (msgType === FORWARD_PHOTO) {
                    const got = await renewLink(s, { ...to, info, url: info.oriUrl, extra: { url: info.oriUrl } });
                    Object.assign(info, got.oriUrl ? got : { oriUrl: got.url });
                }
            } catch (e) {
                e.nothingSent = true;
                throw e;
            }
        }
        const own = await settingsForSend(s, thread, group, media.ttl);
        const params = group ? { grid: thread, visibility: own.visibility } : { toId: thread, imei: s.ctx.imei };
        if (info.groupLayoutId) {
            params.extMsgProp = JSON.stringify({ groupMediaMsg: { groupLayoutId: info.groupLayoutId } });
        }
        params.ttl = own.ttl;
        params.zsource = media.zsource ?? -1;
        if (reference) info.reference = JSON.stringify({ type: 3, data: JSON.stringify(reference) });
        params.msgType = msgType;
        params.clientId = clientId;
        params.msgInfo = JSON.stringify(info);
        if (decorLog) params.decorLog = JSON.stringify(decorLog);
        tookClientId(clientId);
        return stamped(await s.call(forwardEndpoint(group), { params }), clientId);
    }

    /**
     * Send a local audio file as a voice message: uploaded as a file (Zalo gives its address back), then sent as a
     * voice message from that address, as `sendVoice` sends one from a URL.
     *
     * @param {{file: string, ttl?: number}} options - an `.aac` or `.m4a` file on this machine
     * @param {string} threadId
     * @param {number} [type] - 0 a user, 1 a group
     * @returns {Promise<{msgId: string, cliMsgId: string, voiceUrl: string}>}
     * @throws {ZaloApiError} before any request for a file that is not `.aac` or `.m4a`; when Zalo gives no address
     */
    async function sendVoiceFile(options, threadId, type = THREAD_TYPE.USER) {
        const file = options?.file;
        if (!file || !VOICE_EXTS.has(path.extname(String(file)).toLowerCase())) {
            throw new ZaloApiError("A voice message is an .aac or .m4a file");
        }
        const up = (await uploadAttachment([file], threadId, type))?.[0];
        if (!up?.fileUrl) throw new ZaloApiError("Zalo gave no address for the voice file");
        const sent = await s.api.sendVoice({ voiceUrl: up.fileUrl, ttl: options.ttl }, threadId, type);
        return { ...sent, voiceUrl: up.fileUrl };
    }

    return { sendAttachments, uploadAttachment, sendVideoFile, sendVoiceFile, forwardMedia };
}
