/**
 * The file inputs of the MCP tools: one shape everywhere a tool takes a file (src/core/file-inputs.js resolves it).
 *
 * A file is a path on the machine the server runs on (a string: for a caller on that machine), or an object with
 * exactly one of `fileId` (an upload, zalo_file), `url` (the server downloads it) or `data` (base64, with `name`).
 */

import { z } from "zod";
import { resolveUploads } from "../core/deploy-policy.js";
import { getUploadStore } from "../core/upload-store.js";
import { FileInputError, materializeFiles } from "../core/file-inputs.js";
import { knownAccountFileLimit, readAccountFileLimit } from "../core/zalo-file-limit.js";
import { sentMessageRecorded } from "../core/upload-consume.js";

/** What every file input's description ends with: how a caller on another machine sends a file. */
export const REMOTE_FILE_HINT =
    "A caller on another machine sends {data, name}, {url} or {fileId} (zalo_file upload_begin), not a path";

/** `fileId`: an upload kept in the account's upload store. */
export const fileIdSchema = () =>
    z
        .string()
        .regex(/^f_[A-Za-z0-9_-]{24}$/, "a fileId from zalo_file (f_ and 24 letters, digits, _ or -)")
        .describe("From zalo_file");

/**
 * A file given as itself rather than a path: `{fileId}`, `{url, name?}` or `{data, name, mimeType?}`. One flat object
 * (no `anyOf` in the tools' schemas, which every tool with a file would repeat), checked to be exactly one of the
 * three forms, strictly. Its keys say what they are: a description here is repeated by every tool that takes a file.
 *
 * @returns {import("zod").ZodType}
 */
export function fileSourceSchema() {
    return z
        .object({
            fileId: fileIdSchema().optional(),
            url: z.string().url().optional(),
            data: z.string().min(1).optional().describe("base64, with name"),
            name: z.string().min(1).max(200).optional(),
            mimeType: z.string().min(3).max(100).optional(),
        })
        .strict()
        .superRefine((v, ctx) => {
            const forms = ["fileId", "url", "data"].filter((k) => v[k] !== undefined);
            const problem =
                forms.length !== 1
                    ? "give exactly one of fileId, url or data"
                    : v.fileId !== undefined && (v.name !== undefined || v.mimeType !== undefined)
                      ? "a fileId takes nothing else"
                      : v.url !== undefined && v.mimeType !== undefined
                        ? "a url takes only name"
                        : v.data !== undefined && v.name === undefined
                          ? "data needs name"
                          : null;
            if (problem) ctx.addIssue({ code: "custom", message: problem });
        });
}

/**
 * One file: a path on the server's machine (a string), or {@link fileSourceSchema}.
 *
 * @returns {import("zod").ZodType}
 */
export function fileItemSchema() {
    return z.union([z.string().min(1), fileSourceSchema()]);
}

/**
 * `file`, the single-file input of an action tool (beside its `filePath`).
 *
 * @param {string} which - the actions it applies to, for the description
 * @returns {import("zod").ZodOptional<import("zod").ZodType>}
 */
export const fileInput = (which) =>
    fileSourceSchema().optional().describe(`${which}: the image as {fileId}, {url} or {data, name}`);

/**
 * The refusal when an action that takes one file got none or both of `filePath` and `file`.
 *
 * @param {{filePath?: string, file?: object}} a
 * @returns {string|undefined}
 */
export function singleFileCheck(a) {
    if (a.filePath === undefined && a.file === undefined)
        return `Give the image as \`file\` ({fileId}, {url} or {data, name}) or, for a caller on the server's machine, \`filePath\`.`;
    if (a.filePath !== undefined && a.file !== undefined) return "Give `file` or `filePath`, not both.";
    return undefined;
}

/**
 * The one file of an action as a file item.
 *
 * @param {{filePath?: string, file?: object}} a
 * @returns {string|object}
 */
export const singleFileOf = (a) => (a.file !== undefined ? a.file : a.filePath);

/**
 * Run an action's call with its one file as a path; a refusal of the file is thrown as the action's error.
 *
 * @template T
 * @param {object} a - the action's input
 * @param {{files: ReturnType<typeof fileResolver>}} ctx
 * @param {(path: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSingleFile(a, ctx, fn) {
    return withFiles([singleFileOf(a)], a.file !== undefined ? "file" : "filePath", ctx, ([path]) => fn(path));
}

/**
 * Run a call with its files as paths; a refusal of one is thrown as the action's error.
 *
 * @template T
 * @param {Array<string|object>} items
 * @param {string} label - the input's name, for a refusal
 * @param {{files: ReturnType<typeof fileResolver>}} ctx
 * @param {(paths: string[]) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withFiles(items, label, ctx, fn) {
    const out = await ctx.files.run(items, label, async (files) => {
        const value = await fn(files.map((f) => f.path));
        // Used: an uploaded image goes now (an avatar or a product photo is no message to record).
        ctx.files.consume?.(files, { needsRecord: false });
        return { value };
    });
    if (out.fileError) throw new Error(out.fileError);
    return out.value;
}

/**
 * Whether the MCP server serving this call is talking to a caller on another machine: an HTTP request from an
 * address that is not this machine's. A stdio client always runs here.
 *
 * @param {object} server - the per-request McpServer (mcp-http-transport.js sets statelessHttp and clientLoopback)
 * @returns {boolean}
 */
export function isRemoteCaller(server) {
    return server?.statelessHttp === true && server?.clientLoopback !== true;
}

/**
 * The file resolver a tool's handler uses: items in, paths out for one call, removed afterwards.
 *
 * @param {{server: object, config: object, accountDir?: string|null, accountId: () => string|undefined}} deps
 * @returns {{run: <T>(items: Array<string|object>, label: string, fn: (files: object[]) => Promise<T>) => Promise<T|
 *   {fileError: string}>, policy: () => object, remote: () => boolean}}
 */
export function fileResolver({ server, config, accountDir, accountId, api = null }) {
    // The account's Zalo file limit, read from the session on every call (src/core/zalo-file-limit.js).
    const policy = () =>
        resolveUploads({
            config,
            accountId: accountId() || undefined,
            zaloLimitBytes:
                (api ? readAccountFileLimit(api, accountDir ?? null) : null)?.bytes ??
                (accountDir ? knownAccountFileLimit(accountDir)?.bytes : null) ??
                null,
        });
    return {
        policy,
        remote: () => isRemoteCaller(server),
        /**
         * The uploads among `files` were sent: they go once the message is recorded (or at once with nothing to
         * record). Files of a failed send are never passed here, so the caller can retry with the same fileId.
         *
         * @param {object[]} files - from {@link materializeFiles}
         * @param {{msgIds?: string[], threadId?: string|null, needsRecord?: boolean}} [sent]
         */
        consume(files, { msgIds = [], threadId = null, needsRecord = true } = {}) {
            if (!accountDir) return;
            const store = getUploadStore(accountDir);
            let waiting = false;
            for (const f of files) {
                if (f?.from !== "fileId" || !f.fileId) continue;
                const marked = store.markSent(f.fileId, { msgIds, threadId, needsRecord });
                if (marked && needsRecord && msgIds.length) waiting = true;
            }
            if (waiting) store.watchSent(sentMessageRecorded(accountId() || null), policy().recordWaitMs);
        },
        /**
         * Resolve the items and run `fn` with them; a refusal of an item comes back as `{fileError}`.
         */
        async run(items, label, fn) {
            let resolved;
            try {
                resolved = await materializeFiles(items, {
                    store: accountDir ? getUploadStore(accountDir) : null,
                    policy: policy(),
                    remote: isRemoteCaller(server),
                    label,
                });
            } catch (e) {
                if (e instanceof FileInputError) return { fileError: e.message };
                throw e;
            }
            try {
                return await fn(resolved.files);
            } finally {
                resolved.cleanup();
            }
        },
    };
}
