/**
 * What Zalo's error numbers mean, in one place (plan item L4).
 *
 * Four number spaces meet in a Zalo client, and they used to be handled by
 * matching words in an error message:
 *
 *   - **server codes**: the `error_code` of an HTTP answer or of a socket frame
 *     (70 maintenance, 600 kicked out, 102 session timeout, ...);
 *   - **socket error codes**: what the client itself raises about its own
 *     socket (a missing pong, an auth timeout, ...), numbered 5001 and up;
 *   - **close codes**: the WebSocket close code (1000 normal, 1006 abnormal,
 *     3000 and up are Zalo's);
 *   - **retry keys**: the names under which the server's retry table is keyed.
 *
 * Each is a table here, and `classifyServerError` turns a server code into what
 * the caller should DO about it, so no caller decides from a message again.
 */

/** Socket error codes the client raises about its own socket. */
export const SOCKET_ERROR = Object.freeze({
    KICKOUT: 600,
    UNKNOWN: 5000,
    WSS_ERROR: 5001,
    UNZIP: 5002,
    INVALID_DATA: 5003,
    INVALID_CMD: 5004,
    INVALID_CONFIG: 5005,
    UNCLEAN_CLOSE: 5006,
    INVALID_AUTH_DATA: 5007,
    KEY_INVALID: 5008,
    DECRYPT_FAILED: 5009,
    INVALID_GET_OFFLINE: 5010,
    PING_TIMEOUT: 5011,
    ESTABLISH_TIMEOUT: 5012,
    PING_PONG: 5013,
    OFFLINE_TIMEOUT: 5014,
    AUTH_TIMEOUT: 5015,
    ABNORMAL_STOP_PING: 5016,
    OFFLINE_CTRL_TIMEOUT: 5017,
    INVALID_GET_CTRL_OFFLINE: 5018,
    CLOSE_TIMEOUT: 5019,
    RECONNECT_ESTABLISH_TIMEOUT: 5020,
});

/** WebSocket close codes: the standard ones and Zalo's own (3000 and up). */
export const CLOSE_CODE = Object.freeze({
    NORMAL: 1000,
    GOING_AWAY: 1001,
    PROTOCOL_ERROR: 1002,
    UNSUPPORTED_DATA: 1003,
    NO_STATUS: 1005,
    ABNORMAL: 1006,
    INVALID_PAYLOAD: 1007,
    POLICY_VIOLATION: 1008,
    MESSAGE_TOO_BIG: 1009,
    MANDATORY_EXTENSION: 1010,
    RESERVED: 1004,
    INTERNAL_ERROR: 1011,
    SERVER_RESTART: 1012,
    TRY_AGAIN_LATER: 1013,
    BAD_GATEWAY: 1014,
    TLS_HANDSHAKE_FAIL: 1015,
    NOT_AUTHENTICATED: 3000,
    READ_MAX_CONNECTION: 3001,
    NOT_FOUND_WORKER: 3002,
    KICK_CONNECTION: 3003,
    // What a client closes with itself.
    RECONNECT_BY_PING_TIMEOUT: 2021,
    DECOMPRESS_FAIL: 2022,
});

/**
 * The retry keys. A key is either a number (a close or error code, looked up
 * as its decimal string in the server's retry table) or a name. The numbers
 * after the names are what Zalo logs them as.
 */
export const RETRY_KEY = Object.freeze({
    MANUAL: "manual",
    INTERNAL: "internal", // 5021: a close code 1001-1015
    INTERVAL_CHECK: "interval_check", // 5022
    CANNOT_REACH_SERVER: 4001, // a 1006 whose probe worked
    NO_NETWORK: "no_network", // 5024
    SWAP_ENDPOINT: 4002, // the endpoint went back to the first one
    SYSTEM_RESUME: "system_resume", // 5026: the machine woke up
});

/** The numbers Zalo logs the named retry keys as. */
export const RETRY_KEY_NUMBER = Object.freeze({
    internal: 5021,
    interval_check: 5022,
    cannot_reach_server: 5023,
    no_network: 5024,
    swap_endpoint: 5025,
    system_resume: 5026,
});

/**
 * What the caller should do about a server `error_code`.
 *
 * - `maintenance`: Zalo is in maintenance; wait, do not retry on a ladder
 * - `maintenance-notice`: a maintenance window was announced but has not started
 * - `kicked`: another session took this account; end, never reconnect
 * - `session-invalid`: this session is no longer valid; log in again
 * - `invalid-account`: the account itself is refused; log in again will not help
 * - `retry`: ask again after a delay
 * - `encryption-off`: the server turned parameter encryption off; resend unencrypted
 * - `stop-retry`: the server says stop asking
 * - `up-to-date`: not an error (the update check's "nothing newer")
 *
 * @typedef {"maintenance"|"maintenance-notice"|"kicked"|"session-invalid"|"invalid-account"|"retry"|"encryption-off"|"stop-retry"|"up-to-date"} ErrorKind
 */
const SERVER_ERRORS = new Map([
    [70, { name: "MAINTENANCE", kind: "maintenance" }],
    // 71 is accepted by the maintenance poller beside 0 and 70. The official
    // client treats it as maintenance too; what separates it from 70 is not
    // known, so it is kept apart and polled slowly rather than blocked on.
    [71, { name: "MAINTENANCE_NOTICE", kind: "maintenance-notice" }],
    [102, { name: "SESSION_TIMEOUT", kind: "session-invalid" }],
    [112, { name: "SERVER_STOP", kind: "retry" }],
    [210, { name: "INVALID_ACCOUNT", kind: "invalid-account" }],
    [212, { name: "INVALID_ACCOUNT", kind: "invalid-account" }],
    [600, { name: "KICKED_OUT", kind: "kicked" }],
    [19000, { name: "ENCRYPTION_DISABLED", kind: "encryption-off" }],
    [-69, { name: "STOP_RETRY", kind: "stop-retry" }],
    [1001, { name: "UP_TO_DATE", kind: "up-to-date" }],
]);

/**
 * Classify a server `error_code`.
 *
 * @param {number|string|null|undefined} code
 * @returns {{code: number|null, name: string, kind: ErrorKind|"unknown"}}
 *   `kind` is "unknown" for a code this table does not name: the caller decides,
 *   and should treat it as an ordinary failure, not as a state
 */
export function classifyServerError(code) {
    const n = typeof code === "string" && code.trim() !== "" ? Number(code) : code;
    if (typeof n !== "number" || !Number.isFinite(n)) return { code: null, name: "NONE", kind: "unknown" };
    const known = SERVER_ERRORS.get(n);
    return known ? { code: n, ...known } : { code: n, name: "UNKNOWN", kind: "unknown" };
}

/**
 * Why Zalo refused, as one stable word a caller can act on, by `error_code`. `spam_flagged` and `banned` mean: stop
 * sending, since more of it raises the risk of the account being locked.
 */
const REASONS = new Map([
    [119, "blocked"], // the other person blocked this account
    [215, "blocked"],
    [136, "you_blocked_them"],
    [120, "stranger_banned"], // this account may not write to strangers for now
    [122, "strangers_refused"], // the person takes no messages from strangers
    [124, "request_pending"], // the friend request is not accepted yet
    [206, "file_to_stranger"],
    [205, "file_to_page"],
    [204, "file_type"],
    [804, "stranger_quota"], // no more replies to this person until a time the answer may name
    [164, "not_member"],
    [166, "not_authorized"],
    [182, "group_locked"],
    [211, "old_app"], // the other side's Zalo is too old for it
    [268, "pins_full"],
    [125, "not_allowed"],
    [126, "account_deactivated"],
    ...[127, 221].map((code) => [code, "rate_limited"]),
    ...[121, 123, 128, 129, 130].map((code) => [code, "spam_flagged"]),
    [803, "banned"],
    // What was sent does not fit.
    [200, "file_too_large"],
    [207, "file_too_small"],
    [208, "image_too_small"],
    [307, "auto_reply_limit"],
    [309, "active_auto_reply_limit"],
    [820, "duplicate_keyword"],
    [821, "size_not_supported"],
]);

/**
 * The stable reason word of a server `error_code`.
 *
 * @param {number|string|null|undefined} code
 * @returns {string|null} null for a code with no word of its own
 */
export function errorReason(code) {
    return code === null || code === undefined || code === "" ? null : (REASONS.get(Number(code)) ?? null);
}

/** Zalo's words for an error in one language, out of `{vi, en}` or its JSON text. */
function localizedText(value, language) {
    let words = value;
    if (typeof words === "string") {
        try {
            words = JSON.parse(words);
        } catch {
            return words.trim() || null;
        }
    }
    if (!words || typeof words !== "object") return null;
    for (const key of [language, "en", "vi"]) {
        if (typeof words[key] === "string" && words[key].trim()) return words[key].trim();
    }
    return null;
}

/**
 * When a `stranger_quota` refusal ends: the `bannedExpireTimestamp` (ms) of its `data`, which may be JSON text.
 *
 * @param {unknown} data - the envelope's `data`
 * @returns {string|null} ISO time, null when the answer names none
 */
function quotaEnd(data) {
    let d = data;
    if (typeof d === "string") {
        try {
            d = JSON.parse(d);
        } catch {
            return null;
        }
    }
    const at = new Date(Number(d?.bannedExpireTimestamp) || NaN);
    return Number.isNaN(at.getTime()) || at.getTime() <= 0 ? null : at.toISOString();
}

/**
 * The error of an answer that says no: Zalo's own words, in the session's language when it sent them so, and for a
 * refusal with a stable reason also that word and the number, `<words> (blocked, code 119)`, with the word on `.reason`.
 * One that ends by itself says when, `<words> (stranger_quota, code 804, until <ISO time>)`, also on `.until`.
 *
 * @param {{error_code?: number|string, error_message?: string|null, error_message_localized?: object|string,
 *   data?: any}} env - the envelope
 * @param {string} [language] - the session's, `vi` or `en`
 * @returns {ZaloApiError}
 */
export function errorFromEnvelope(env, language) {
    const n = Number(env?.error_code);
    const words =
        localizedText(env?.error_message_localized, language) ??
        localizedText(env?.data?.error_message_localize, language) ??
        env?.error_message ??
        `Zalo answered error ${env?.error_code}`;
    const reason = errorReason(n);
    const until = reason === "stranger_quota" ? quotaEnd(env?.data) : null;
    const err = new ZaloApiError(
        reason ? `${words} (${reason}, code ${n}${until ? `, until ${until}` : ""})` : words,
        Number.isFinite(n) ? n : null,
        env?.data ?? undefined,
    );
    if (reason) err.reason = reason;
    if (until) err.until = until;
    return err;
}

/**
 * The code an error carries, whichever way the library reports it.
 *
 * A `ZaloApiError` puts the server's code on `.code`; a hand-built error
 * may use `.error_code`; a code can also be the only thing a message says.
 *
 * @param {unknown} err
 * @returns {number|null}
 */
export function errorCodeOf(err) {
    if (!err || typeof err !== "object") return null;
    for (const key of ["code", "error_code", "errorCode"]) {
        const v = err[key];
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v);
    }
    return null;
}

/**
 * An error Zalo answered (or the transport hit on the way), with Zalo's own `error_code` on `.code`.
 *
 * `code` is null when there is none (an HTTP failure, an undecryptable reply); a number is kept as given, 0
 * included. An HTTP failure also carries `.status`. An error envelope's own `data` is kept on `.data` when it had
 * one: some answers are read by it (a list's end is an error whose `data` is the string `"[]"`). The message
 * never holds the session context.
 */
export class ZaloApiError extends Error {
    /**
     * @param {string} message
     * @param {number|null} [code]
     * @param {unknown} [data] - the error envelope's `data`; left off the error when undefined
     */
    constructor(message, code = null, data = undefined) {
        super(message);
        this.name = "ZaloApiError";
        this.code = typeof code === "number" || typeof code === "string" ? code : null;
        if (data !== undefined) this.data = data;
    }
}

/**
 * Whether an error is Zalo's own no, or that of a request that never left (`notSent`, ./kernel/http.js), so that what was
 * asked for did not happen. Anything else (a connection that broke,
 * no answer in time, a server error, a reply that does not open) leaves open whether Zalo did it.
 *
 * @param {any} err - also one that wraps Zalo's in its `cause`
 * @returns {boolean}
 */
export function isRefusal(err) {
    if (neverSent(err)) return true;
    let e = err;
    for (let i = 0; i < 5 && e && !(e instanceof ZaloApiError); i++) e = e.cause;
    if (!(e instanceof ZaloApiError)) return false;
    return e.code !== null || (Number(e.status) >= 400 && Number(e.status) < 500);
}

/**
 * Whether the request that failed certainly never left this machine.
 *
 * @param {any} err - also one that wraps it in its `cause`
 * @returns {boolean}
 */
export function neverSent(err) {
    for (let e = err, i = 0; i < 5 && e; i++, e = e.cause) if (e.notSent === true) return true;
    return false;
}

/** The QR login was abandoned on purpose (the caller's `abort()`). */
export class QrLoginAborted extends ZaloApiError {
    /** @param {string} [message] */
    constructor(message = "Operation aborted") {
        super(message);
        this.name = "QrLoginAborted";
    }
}

/** The person declined the QR login on their phone. */
export class QrLoginDeclined extends ZaloApiError {
    /** @param {string} [message] */
    constructor(message = "Login QR request declined") {
        super(message);
        this.name = "QrLoginDeclined";
    }
}
