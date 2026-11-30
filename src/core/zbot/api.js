/**
 * Zalo Bot API client (official, https://bot.zapps.me/docs/): one bot, one token.
 *
 * Per Zalo's Bot API docs ("Gọi API", the method pages and "Mã lỗi"):
 *
 * - Every call goes to `https://bot-api.zaloplatforms.com/bot<BOT_TOKEN>/<method>`: the token is in the URL path.
 *   GET or POST; parameters by query string, form or JSON; `multipart/form-data` only for `sendPhoto`, `sendVoice`
 *   and `sendFile`. Method names are case-sensitive.
 * - Every reply is `{ok, result, description, error_code}`.
 * - Error codes: 400, 401 (token invalid), 403 (a system error, retry later), 404, 408 (`getUpdates` saw no event),
 *   410 (invalid chat_id), 422 (the bot may not message this chat_id), 423 (forbidden words), 424-433 (media), 426
 *   (`testWebhook`'s daily limit), 429 (the bot's monthly message quota), 503 (maintenance).
 *
 * **The token never leaves this module in any text.** The URL holding it is built here and used only by `fetch`;
 * every message this module produces (Zalo's own description included) passes {@link redactBotToken}, and no error
 * carries the URL, the request or a network error object. A caller must still never log the token itself.
 */

import fs from "node:fs";
import { basename, extname } from "node:path";
import { randomBytes } from "node:crypto";

/** Zalo's Bot API host. */
export const BOT_API_BASE = "https://bot-api.zaloplatforms.com";

/** The only methods that take `multipart/form-data` (an uploaded file). */
export const MULTIPART_METHODS = Object.freeze(new Set(["sendPhoto", "sendVoice", "sendFile"]));

/** Text and caption length (sendMessage `text` 1-2000, captions at most 2000). */
export const MAX_TEXT = 2000;
/** `sendFile` `file_name`. */
export const MAX_FILE_NAME = 255;
/** `setWebhook` `secret_token`: 8 to 256 characters. */
export const SECRET_MIN = 8;
export const SECRET_MAX = 256;
/** `getUpdates` `timeout` default, in seconds (Zalo's own default). */
export const DEFAULT_POLL_TIMEOUT = 30;
/**
 * `getUpdates` `timeout` ceiling, in seconds: Zalo's gateway ends a wait of about 60 s or more with HTTP 504, so a
 * longer one never returns an event.
 */
export const MAX_POLL_TIMEOUT = 50;
/** The HTTP statuses of Zalo's gateway giving up on a long poll: no event, poll again. */
const GATEWAY_TIMEOUTS = new Set([502, 504]);

const MB = 1024 * 1024;

/** Per method: the upload field, the URL field, the upload size limit, and the extensions accepted. */
export const MEDIA_RULES = Object.freeze({
    sendPhoto: {
        uploadField: "photo",
        urlField: "photo",
        maxUpload: 10 * MB,
        extensions: [".jpg", ".jpeg", ".png", ".webp"],
        what: "a JPEG, PNG or WebP image",
    },
    sendVoice: {
        uploadField: "voice",
        urlField: "voice_url",
        maxUpload: 16 * MB,
        extensions: [".aac"],
        what: "an AAC audio file (.aac)",
    },
    sendFile: {
        uploadField: "file",
        urlField: "file_url",
        maxUpload: 50 * MB,
        extensions: [
            ".pdf",
            ".doc",
            ".docx",
            ".xls",
            ".xlsx",
            ".ppt",
            ".pptx",
            ".odt",
            ".ods",
            ".odp",
            ".rtf",
            ".txt",
            ".csv",
            ".zip",
            ".rar",
            ".7z",
            ".gz",
            ".png",
            ".jpg",
            ".jpeg",
            ".gif",
            ".webp",
            ".mp3",
            ".m4a",
            ".aac",
            ".wav",
            ".mp4",
            ".mov",
        ],
        what: "a file of a type Zalo accepts",
    },
});

const MIME = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".aac": "audio/aac",
    ".pdf": "application/pdf",
    ".txt": "text/plain",
    ".csv": "text/csv",
    ".zip": "application/zip",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
};

/** Zalo's error table: code → [kind, meaning, retry later?]. */
export const BOT_ERRORS = Object.freeze({
    400: ["bad_request", "bad request: a required parameter is missing or invalid", false],
    401: ["token_invalid", "the bot token is invalid or was reset: log in again with `bot login`", false],
    403: ["server_error", "Zalo's system error: try again later", true],
    404: ["not_found", "no such method or path", false],
    408: ["no_updates", "no new event within the wait", false],
    410: ["invalid_chat", "invalid chat_id", false],
    422: ["not_allowed", "the bot may not message this chat_id", false],
    423: ["content_refused", "Zalo refused the wording (sensitive or forbidden words)", false],
    424: ["invalid_photo", "invalid image", false],
    425: ["invalid_sticker", "invalid sticker", false],
    426: ["test_limit", "testWebhook's daily limit is reached: try again tomorrow", false],
    428: ["invalid_voice", "invalid audio file", false],
    429: ["quota_exceeded", "the bot's monthly message quota is used up", false],
    431: ["invalid_file_url", "invalid file_url", false],
    432: ["unsupported_file", "unsupported file format", false],
    433: ["file_too_large", "the file is larger than Zalo allows", false],
    503: ["maintenance", "Zalo's bot platform is under maintenance: try again later", true],
});

/** An error from the Bot API or from a check before the call. Its message never holds the token. */
export class BotApiError extends Error {
    /**
     * @param {string} message
     * @param {{code?: number|null, kind?: string, retryable?: boolean, status?: number|null, method?: string}} [info]
     */
    constructor(message, { code = null, kind = "error", retryable = false, status = null, method = null } = {}) {
        super(message);
        this.name = "BotApiError";
        this.code = code;
        this.kind = kind;
        this.retryable = retryable;
        this.status = status;
        this.method = method;
    }
}

const REDACTED = "<redacted>";

/**
 * Remove bot tokens from a text: any `/bot<token>` path segment, every token given, and anything shaped like a bot
 * token (`<digits>:<letters>`).
 *
 * @param {unknown} text
 * @param {...(string|null|undefined)} tokens - the tokens in play (removed wherever they appear, encoded or not)
 * @returns {string}
 */
export function redactBotToken(text, ...tokens) {
    let s = String(text ?? "");
    for (const t of tokens) {
        if (typeof t !== "string" || t.length < 4) continue;
        for (const form of new Set([t, encodeURIComponent(t)])) s = s.split(form).join(REDACTED);
    }
    s = s.replace(/\/bot[^/\s?#"'<>]+/gi, `/bot${REDACTED}`);
    s = s.replace(/\b\d{3,}:[A-Za-z0-9_-]{6,}/g, REDACTED);
    return s;
}

/**
 * The API base: ZALO_BOT_API_BASE when set (an https URL, or http on a loopback host for a local test server), else
 * Zalo's host.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function botApiBase(env = process.env) {
    const raw = typeof env.ZALO_BOT_API_BASE === "string" ? env.ZALO_BOT_API_BASE.trim() : "";
    if (!raw) return BOT_API_BASE;
    let u;
    try {
        u = new URL(raw);
    } catch {
        throw new BotApiError("ZALO_BOT_API_BASE is not a URL", { kind: "config" });
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
        throw new BotApiError("ZALO_BOT_API_BASE must be an https URL (http only on a loopback host)", {
            kind: "config",
        });
    }
    return raw.replace(/\/+$/, "");
}

/**
 * Check a bot token's shape before it goes into a URL path: no whitespace, `/`, `?`, `#` or `%`.
 *
 * @param {unknown} token
 * @returns {string} the token, trimmed
 * @throws {BotApiError}
 */
export function checkBotToken(token) {
    const t = typeof token === "string" ? token.trim() : "";
    if (!t) throw new BotApiError("No bot token given", { kind: "bad_input" });
    if (!/^[^\s/?#%]{6,1024}$/.test(t)) {
        throw new BotApiError("That is not a bot token (Zalo's look like 12345689:abc-xyz)", { kind: "bad_input" });
    }
    return t;
}

const bad = (message) => new BotApiError(message, { kind: "bad_input" });
const chars = (s) => Array.from(String(s)).length;

/**
 * A text's length as Zalo counts it for `text` and `caption` (at most {@link MAX_TEXT}): UTF-16 code units, so an
 * emoji outside the Basic Multilingual Plane counts 2.
 *
 * @param {unknown} s
 * @returns {number}
 */
export const botTextLength = (s) => String(s ?? "").length;

/** @param {unknown} chatId */
function checkChatId(chatId) {
    const c = String(chatId ?? "").trim();
    if (!c) throw bad("No chat_id given");
    return c;
}

/** @param {unknown} caption */
function checkCaption(caption) {
    if (caption === undefined || caption === null || caption === "") return undefined;
    const n = botTextLength(caption);
    if (n > MAX_TEXT) throw bad(`A caption is at most ${MAX_TEXT} characters as Zalo counts them (UTF-16; ${n} given)`);
    return String(caption);
}

/**
 * Check a webhook URL as Zalo's setWebhook does: https, not localhost, a loopback or a private address.
 *
 * @param {unknown} url
 * @returns {string}
 */
export function checkWebhookUrl(url) {
    let u;
    try {
        u = new URL(String(url ?? ""));
    } catch {
        throw bad("The webhook URL is not a URL");
    }
    if (u.protocol !== "https:") throw bad("The webhook URL must be https (Zalo calls only https)");
    const h = u.hostname.replace(/^\[|\]$/g, "");
    const priv =
        h === "localhost" ||
        h === "::1" ||
        /^127\./.test(h) ||
        /^10\./.test(h) ||
        /^192\.168\./.test(h) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
        /^0\./.test(h);
    if (priv) throw bad("Zalo refuses a webhook on localhost or a private address: use a public https URL");
    return u.toString();
}

/**
 * Check a webhook secret (8-256 characters, as setWebhook asks).
 *
 * @param {unknown} secret
 * @returns {string}
 */
export function checkWebhookSecret(secret) {
    const s = typeof secret === "string" ? secret.trim() : "";
    if (chars(s) < SECRET_MIN || chars(s) > SECRET_MAX) {
        throw bad(`A webhook secret is ${SECRET_MIN} to ${SECRET_MAX} characters`);
    }
    return s;
}

/** A random webhook secret: 48 URL-safe characters. */
export function newWebhookSecret() {
    return randomBytes(36).toString("base64url");
}

/**
 * Where a media send's file comes from: an https URL (Zalo fetches it), or a local file (uploaded as multipart).
 *
 * @param {string} method - sendPhoto, sendVoice or sendFile
 * @param {unknown} source - an https URL, a file path, or `{path, name}` (a file checked and uploaded by `name`)
 * @param {{fileName?: string}} [opts]
 * @returns {{kind: "url", url: string, name: string|null} | {kind: "upload", path: string, name: string, size: number}}
 */
export function mediaSource(method, source, { fileName } = {}) {
    const rule = MEDIA_RULES[method];
    if (!rule) throw bad(`${method} takes no file`);
    // A file this machine holds under another name (an upload the engine kept): `{path, name}`, checked by its name.
    if (source && typeof source === "object" && typeof source.path === "string") {
        const name = basename(String(source.name ?? source.path));
        const ext = extname(name).toLowerCase();
        if (!rule.extensions.includes(ext))
            throw bad(`${method} takes ${rule.what} (${rule.extensions.join(", ")}); '${name}' is not one`);
        let st;
        try {
            st = fs.statSync(source.path);
        } catch {
            throw bad(`No such file: ${name}`);
        }
        if (!st.isFile() || st.size === 0) throw bad(`'${name}' is empty or not a file`);
        if (st.size > rule.maxUpload) {
            throw bad(
                `${method} uploads at most ${rule.maxUpload / MB} MB; '${name}' is ${(st.size / MB).toFixed(1)} MB`,
            );
        }
        return { kind: "upload", path: source.path, name, size: st.size };
    }
    const s = String(source ?? "").trim();
    if (!s) throw bad("No file or URL given");
    const checkExt = (name) => {
        const ext = extname(name).toLowerCase();
        if (!rule.extensions.includes(ext)) {
            throw bad(`${method} takes ${rule.what} (${rule.extensions.join(", ")}); '${basename(name)}' is not one`);
        }
    };
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
        let u;
        try {
            u = new URL(s);
        } catch {
            throw bad("The file URL is not a URL");
        }
        if (u.protocol !== "https:") throw bad("A file URL must be public https (Zalo fetches it)");
        const urlName = decodeURIComponent(basename(u.pathname)) || null;
        if (method === "sendVoice" && !/\.aac$/i.test(u.pathname)) throw bad("A voice URL must end in .aac");
        if (method === "sendFile" && (fileName || (urlName && extname(urlName)))) checkExt(fileName || urlName);
        return { kind: "url", url: s, name: urlName };
    }
    let st;
    try {
        st = fs.statSync(s);
    } catch {
        throw bad(`No such file: ${s}`);
    }
    if (!st.isFile()) throw bad(`Not a file: ${s}`);
    checkExt(method === "sendFile" && fileName ? fileName : s);
    if (method === "sendFile" && fileName) checkExt(s);
    if (st.size > rule.maxUpload) {
        throw bad(
            `${method} uploads at most ${rule.maxUpload / MB} MB; '${basename(s)}' is ${(st.size / MB).toFixed(1)} MB`,
        );
    }
    if (st.size === 0) throw bad(`'${basename(s)}' is empty`);
    return { kind: "upload", path: s, name: basename(s), size: st.size };
}

/**
 * The error for a reply that is not `ok`.
 *
 * @param {string} method
 * @param {number} code
 * @param {string} description - already redacted
 * @param {number} status
 * @returns {BotApiError}
 */
function replyError(method, code, description, status) {
    const known = BOT_ERRORS[code];
    const [kind, meaning, retryable] = known ?? ["error", null, status >= 500];
    const what = [meaning, description && description !== meaning ? `Zalo: ${description}` : null]
        .filter(Boolean)
        .join("; ");
    return new BotApiError(`Bot API ${method} failed (${code}): ${what || "no description"}`, {
        code,
        kind,
        retryable,
        status,
        method,
    });
}

/**
 * A client for one bot.
 *
 * @param {object} opts
 * @param {string} opts.token - the bot token (checked, kept in this closure only)
 * @param {string} [opts.base] - the API base (default {@link botApiBase})
 * @param {typeof fetch} [opts.fetch]
 * @param {number} [opts.timeoutMs] - per request (getUpdates adds its own wait)
 */
export function createBotClient({ token, base, fetch: fetchImpl = globalThis.fetch, timeoutMs = 60_000 } = {}) {
    const t = checkBotToken(token);
    const root = base ?? botApiBase();
    const clean = (s) => redactBotToken(s, t);

    /**
     * One call.
     * @param {string} method
     * @param {object} [params]
     * @param {{upload?: {field: string, path: string, name: string}, waitMs?: number}} [opts]
     */
    async function call(method, params = {}, { upload, waitMs } = {}) {
        if (upload && !MULTIPART_METHODS.has(method)) {
            throw new BotApiError(`${method} takes no upload (multipart is only for sendPhoto, sendVoice, sendFile)`, {
                kind: "bad_input",
                method,
            });
        }
        const init = { method: "POST", signal: AbortSignal.timeout(waitMs ?? timeoutMs) };
        if (upload) {
            const form = new globalThis.FormData();
            for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) form.append(k, String(v));
            const bytes = fs.readFileSync(upload.path);
            const type = MIME[extname(upload.name).toLowerCase()] ?? "application/octet-stream";
            form.append(upload.field, new globalThis.Blob([bytes], { type }), upload.name);
            init.body = form;
        } else {
            const body = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
            init.headers = { "content-type": "application/json" };
            init.body = JSON.stringify(body);
        }
        let res;
        try {
            res = await fetchImpl(`${root}/bot${t}/${method}`, init);
        } catch (e) {
            const why = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : (e?.cause?.code ?? "");
            throw new BotApiError(`Bot API ${method}: no answer from Zalo${why ? ` (${clean(why)})` : ""}`, {
                kind: "network",
                retryable: true,
                method,
            });
        }
        let text = "";
        try {
            text = await res.text();
        } catch {
            text = "";
        }
        let body = null;
        try {
            body = JSON.parse(text);
        } catch {
            body = null;
        }
        if (!body || typeof body !== "object") {
            const code = res.ok ? 0 : res.status;
            if (!res.ok && BOT_ERRORS[res.status]) throw replyError(method, res.status, "", res.status);
            throw new BotApiError(`Bot API ${method}: HTTP ${res.status} without a JSON reply`, {
                code: code || null,
                kind: "bad_reply",
                retryable: res.status >= 500,
                status: res.status,
                method,
            });
        }
        if (body.ok === true) return body.result ?? null;
        const code = Number(body.error_code ?? (res.ok ? 0 : res.status)) || res.status;
        throw replyError(method, code, clean(body.description ?? ""), res.status);
    }

    const send = (method, chatId, fields) => call(method, { chat_id: checkChatId(chatId), ...fields });

    async function sendMedia(method, chatId, source, extra = {}, { fileName } = {}) {
        const rule = MEDIA_RULES[method];
        const src = mediaSource(method, source, { fileName });
        const params = { chat_id: checkChatId(chatId), ...extra };
        if (src.kind === "url") return call(method, { ...params, [rule.urlField]: src.url });
        return call(method, params, { upload: { field: rule.uploadField, path: src.path, name: src.name } });
    }

    return {
        /** `getMe`: the bot's id, account_name, account_type, can_join_groups. */
        getMe: () => call("getMe"),

        /**
         * `getUpdates` (long poll). Zalo's 408 (no event in the wait) is an empty list here, and so is a 504 or 502
         * from Zalo's gateway (it gave up on the wait): no event, poll again.
         * @param {{timeout?: number}} [opts] - seconds Zalo holds the call (default 30, at most 50)
         * @returns {Promise<object[]>} the updates (Zalo returns one event object per call; a list is kept as is)
         */
        async getUpdates({ timeout = DEFAULT_POLL_TIMEOUT } = {}) {
            const secs = Number(timeout);
            if (!Number.isInteger(secs) || secs < 1 || secs > MAX_POLL_TIMEOUT) {
                throw bad(
                    `--timeout is 1 to ${MAX_POLL_TIMEOUT} seconds (Zalo's gateway ends a longer wait with HTTP 504)`,
                );
            }
            try {
                const r = await call("getUpdates", { timeout: String(secs) }, { waitMs: (secs + 15) * 1000 });
                if (r === null || r === undefined) return [];
                return Array.isArray(r) ? r : [r];
            } catch (e) {
                if (e instanceof BotApiError && e.code === 408) return [];
                if (e instanceof BotApiError && (GATEWAY_TIMEOUTS.has(e.status) || GATEWAY_TIMEOUTS.has(e.code)))
                    return [];
                throw e;
            }
        },

        /**
         * `setWebhook`. Zalo saves the URL even when its test request fails; `verification` says how it went.
         * @param {{url: string, secretToken: string}} p
         */
        setWebhook: ({ url, secretToken }) =>
            call("setWebhook", { url: checkWebhookUrl(url), secret_token: checkWebhookSecret(secretToken) }),
        /**
         * `deleteWebhook`: back to getUpdates. `removed` says whether one was set: Zalo answers 400 when none is,
         * which is "no webhook" here, not a failure.
         * @returns {Promise<{url?: string|null, removed: boolean}>}
         */
        async deleteWebhook() {
            try {
                const r = await call("deleteWebhook");
                return { ...(r && typeof r === "object" ? r : {}), removed: true };
            } catch (e) {
                if (e instanceof BotApiError && e.code === 400) return { url: null, removed: false };
                throw e;
            }
        },
        /**
         * `getWebhookInfo`: url, updated_at. Zalo answers 404 when no webhook is set: `{url: null}` here (an empty
         * URL likewise).
         * @returns {Promise<{url: string|null, updated_at?: number|null}>}
         */
        async getWebhookInfo() {
            try {
                const r = await call("getWebhookInfo");
                if (!r || typeof r !== "object") return { url: null, updated_at: null };
                return { ...r, url: r.url ? String(r.url) : null };
            } catch (e) {
                if (e instanceof BotApiError && e.code === 404) return { url: null, updated_at: null };
                throw e;
            }
        },
        /** `testWebhook`: Zalo calls the webhook now; a daily limit per bot (426). */
        testWebhook: () => call("testWebhook"),

        /**
         * `sendMessage`.
         * @param {{chatId: string, text: string, parseMode?: "markdown"|"html", textStyles?: object[]}} p
         */
        sendMessage({ chatId, text, parseMode, textStyles }) {
            const n = botTextLength(text);
            if (n < 1 || n > MAX_TEXT)
                throw bad(`A message is 1 to ${MAX_TEXT} characters as Zalo counts them (UTF-16; ${n} given)`);
            if (parseMode !== undefined && parseMode !== null && !["markdown", "html"].includes(parseMode)) {
                throw bad("parse mode is markdown or html");
            }
            if (textStyles !== undefined && textStyles !== null && !Array.isArray(textStyles)) {
                throw bad("text styles are a list of {start, len, st}");
            }
            return send("sendMessage", chatId, {
                text: String(text),
                parse_mode: parseMode ?? undefined,
                text_styles: textStyles ?? undefined,
            });
        },
        /** `sendPhoto`: an https URL (at most 2 MB, Zalo fetches it) or a JPEG/PNG/WebP file (at most 10 MB). */
        sendPhoto: ({ chatId, photo, caption }) =>
            sendMedia("sendPhoto", chatId, photo, { caption: checkCaption(caption) }),
        /** `sendFile`: an https URL (at most 20 MB) or a file (at most 50 MB) of an accepted type. */
        sendFile({ chatId, file, fileName, caption }) {
            if (fileName !== undefined && fileName !== null && chars(fileName) > MAX_FILE_NAME) {
                throw bad(`A file name is at most ${MAX_FILE_NAME} characters`);
            }
            const src = mediaSource("sendFile", file, { fileName });
            const name = fileName || (src.kind === "upload" ? src.name : undefined);
            return sendMedia(
                "sendFile",
                chatId,
                file,
                { file_name: name, caption: checkCaption(caption) },
                { fileName },
            );
        },
        /** `sendVoice`: AAC only, at most 16 MB, no caption. */
        sendVoice: ({ chatId, voice }) => sendMedia("sendVoice", chatId, voice),
        /** `sendSticker`: a sticker id (from Zalo's sticker site). */
        sendSticker({ chatId, sticker }) {
            const s = String(sticker ?? "").trim();
            if (!s) throw bad("No sticker id given");
            return send("sendSticker", chatId, { sticker: s });
        },
        /** `sendChatAction`: `typing` (Zalo lists `upload_photo` as coming). */
        sendChatAction({ chatId, action = "typing" }) {
            if (!["typing", "upload_photo"].includes(action)) throw bad("The action is typing or upload_photo");
            return send("sendChatAction", chatId, { action });
        },
    };
}
