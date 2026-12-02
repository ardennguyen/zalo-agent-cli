/**
 * Private content in logs: wrapped where it is written, removed where it leaves the process.
 *
 * A daemon's log is read by whoever has the server or its log pipeline, not only by the account's owner. The rule
 * (the owner's): messages and a user's or account's private details are logged only as the account's support access
 * allows. So a log line carries ids, kinds, counts, sizes, durations and codes; anything private in it (a message's
 * text, a name, a phone number, an email, a user's file name, a model's output) is written through {@link priv}:
 *
 *   console.error(`[listen] message ${msgId} in ${threadId}: ${priv(text)}`);
 *
 * `priv` wraps the value in two private-use characters (U+E000 ... U+E001), invisible and never typed by anyone. The
 * daemon's log sink (./log-sink.js), the one place a daemon's stdout and stderr pass through, replaces each wrapped
 * span with `‹private N chars›` ({@link applyPrivacy}). Only while the account's policy key `logging.supportContent`
 * is in force (`{"until": "<ISO-8601 UTC>", "grant": "<32 hex>"}`, checked against the clock on every line) does the
 * sink keep the content, without the marks, and start the line with {@link SUPPORT_MARK}.
 *
 * A span can name its account (`priv(text, ownId)`), for a process that serves many accounts (the fleet controller):
 * it is shown only when that account's flag is known here and in force. A span with no account takes the sink's.
 *
 * Every other path (a foreground run's stderr, a CLI) goes through {@link installStderrPrivacy}: a foreground daemon
 * redacts as the sink does; any other command removes the marks and keeps the text, which is the user's own terminal.
 *
 * This module imports nothing: src/index.js loads it before anything else.
 */

/** Opens a private span. */
export const PRIV_OPEN = "";
/** Closes a private span. */
export const PRIV_CLOSE = "";
/** Ends the account id at the start of a span that names one. */
export const PRIV_ACCOUNT = "";
/** The start of a line that shows private content under the account's support access. */
export const SUPPORT_MARK = "[support-content]";

const MARKS = /[-]/g;
const SPAN = /(?:([^-]*))?([^]*)/g;
const GRANT = /^[0-9a-f]{32}$/i;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]00:?00)$/;
/** The longest a support grant may run, from the moment it is set. */
export const SUPPORT_MAX_MS = 31 * 24 * 3600_000;

/**
 * Wrap private content for a log line. The sink shows it as `‹private N chars›` unless the account's support access
 * is in force.
 *
 * @param {unknown} value - Message text, a name, a phone number, a file name, model output...
 * @param {string|number|null} [account] - The account it belongs to, when the line is not the process's own account's
 * @returns {string}
 */
export function priv(value, account = null) {
    const text = String(value ?? "").replace(MARKS, "");
    const acct = account === null || account === undefined ? "" : String(account).replace(MARKS, "");
    return `${PRIV_OPEN}${acct ? `${acct}${PRIV_ACCOUNT}` : ""}${text}${PRIV_CLOSE}`;
}

/**
 * Whether a text holds a private span (or a stray mark).
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasPrivate(text) {
    return /[-]/.test(String(text ?? ""));
}

/** The placeholder a redacted span becomes. */
export function placeholder(content) {
    return `‹private ${[...String(content ?? "")].length} chars›`;
}

/**
 * Every private span replaced with its placeholder; a stray mark is dropped.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactPrivate(text) {
    return String(text ?? "")
        .replace(SPAN, (_m, _acct, content) => placeholder(content))
        .replace(MARKS, "");
}

/**
 * The marks removed, the content kept: for output that is the user's own (a CLI in a terminal), never a log.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripPrivateMarks(text) {
    return String(text ?? "")
        .replace(SPAN, (_m, _acct, content) => content)
        .replace(MARKS, "");
}

/**
 * Check a `logging.supportContent` value: `{until: "<ISO-8601 UTC>", grant: "<32 hex>"}`, at most
 * {@link SUPPORT_MAX_MS} ahead of now. An `until` already past is accepted: it is simply not in force.
 *
 * @param {unknown} value
 * @param {{now?: number, capAhead?: boolean}} [opts] - `capAhead: false`: skip the 31-day cap (a value already stored)
 * @returns {{value: {until: string, grant: string}}|{error: string}}
 */
export function checkSupportContent(value, { now = Date.now(), capAhead = true } = {}) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return { error: 'is not {"until": "<ISO-8601 UTC time>", "grant": "<32 hex characters>"} (null turns it off)' };
    const extra = Object.keys(value).filter((k) => k !== "until" && k !== "grant");
    if (extra.length) return { error: `has a field it does not take: ${extra.join(", ")} (only until and grant)` };
    const until = typeof value.until === "string" ? value.until.trim() : "";
    const ms = ISO_UTC.test(until) ? Date.parse(until) : NaN;
    if (!Number.isFinite(ms)) return { error: 'until is not an ISO-8601 UTC time (e.g. "2026-12-31T18:00:00Z")' };
    if (capAhead && ms - now > SUPPORT_MAX_MS) return { error: "until is more than 31 days ahead" };
    const grant = typeof value.grant === "string" ? value.grant.trim().toLowerCase() : "";
    if (!GRANT.test(grant)) return { error: "grant is not a grant id of 32 hex characters" };
    return { value: { until: new Date(ms).toISOString(), grant } };
}

/** accountId -> {untilMs, until, grant, announcedOff, timer, log} */
const support = new Map();

const announce = (log, line) => {
    if (typeof log !== "function") return;
    // Never from inside a sink's write: the line goes out once the write in progress is done.
    queueMicrotask(() => {
        try {
            log(line);
        } catch {
            /* a broken logger must not break the daemon */
        }
    });
};

const offLine = () => "[logging] support content off for this account";

function turnedOff(id, entry) {
    if (!entry || entry.announcedOff) return;
    entry.announcedOff = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    announce(entry.log, offLine());
}

function arm(id, entry, now) {
    if (entry.timer) clearTimeout(entry.timer);
    const left = entry.untilMs - now;
    // setTimeout holds 2^31-1 ms (about 24.8 days): a longer wait is armed again when it fires.
    entry.timer = setTimeout(
        () => {
            entry.timer = null;
            if (Date.now() >= entry.untilMs) turnedOff(id, entry);
            else arm(id, entry, Date.now());
        },
        Math.min(Math.max(left, 0), 2 ** 31 - 1),
    );
    entry.timer.unref?.();
}

/**
 * Set (or clear, with null) one account's support access, as its policy says now. Says once, without content, when it
 * turns on and when it turns off (cleared, or its `until` passed). An invalid value is off.
 *
 * @param {string|number} accountId
 * @param {unknown} value - `logging.supportContent`
 * @param {{log?: (line: string) => void, now?: number}} [opts]
 * @returns {{until: string, grant: string}|null} What is in force now
 */
export function setSupportContent(accountId, value, { log = null, now = Date.now() } = {}) {
    const id = String(accountId);
    const before = support.get(id) ?? null;
    const wasOn = Boolean(before && !before.announcedOff && now < before.untilMs);
    const checked = value === null || value === undefined ? null : checkSupportContent(value, { capAhead: false });
    const next = checked && !checked.error ? checked.value : null;
    const untilMs = next ? Date.parse(next.until) : 0;
    const on = Boolean(next && now < untilMs);

    if (before?.timer) clearTimeout(before.timer);
    if (!next) {
        support.delete(id);
        if (wasOn) announce(log ?? before.log, offLine());
        return null;
    }
    const same = before && before.until === next.until && before.grant === next.grant;
    const entry = { untilMs, until: next.until, grant: next.grant, announcedOff: !on, timer: null, log };
    support.set(id, entry);
    if (on) {
        if (!(same && wasOn))
            announce(
                log,
                `[logging] support content on for this account until ${next.until} (grant ${next.grant.slice(0, 8)})`,
            );
        arm(id, entry, now);
    } else if (wasOn) {
        announce(log, offLine());
    }
    return on ? { until: next.until, grant: next.grant } : null;
}

/**
 * The support access in force for one account at this moment, or null. An expired one is turned off here (and said
 * once), so the clock alone ends it: no policy change is needed.
 *
 * @param {string|number|null} accountId
 * @param {number} [now]
 * @returns {{until: string, grant: string}|null}
 */
export function supportContentFor(accountId, now = Date.now()) {
    if (accountId === null || accountId === undefined || accountId === "") return null;
    const id = String(accountId);
    const entry = support.get(id);
    if (!entry) return null;
    if (now < entry.untilMs) return { until: entry.until, grant: entry.grant };
    turnedOff(id, entry);
    return null;
}

/** Forget every account's support access (a daemon's stop; tests). */
export function clearSupportContent(accountId = null) {
    for (const [id, entry] of support) {
        if (accountId !== null && id !== String(accountId)) continue;
        if (entry.timer) clearTimeout(entry.timer);
        support.delete(id);
    }
}

/**
 * One log line as it may be written: each private span redacted, or shown when its account's support access is in
 * force. `revealed` says whether any content is shown (the line then gets {@link SUPPORT_MARK}).
 *
 * @param {string} line
 * @param {{accountId?: string|null, now?: number, mode?: "redact"|"strip"}} [opts] - `strip`: keep every span's content (a CLI's own terminal)
 * @returns {{line: string, revealed: boolean}}
 */
export function applyPrivacy(line, { accountId = null, now = Date.now(), mode = "redact" } = {}) {
    const text = String(line ?? "");
    if (!hasPrivate(text)) return { line: text, revealed: false };
    if (mode === "strip") return { line: stripPrivateMarks(text), revealed: false };
    let revealed = false;
    const out = text
        .replace(SPAN, (_m, acct, content) => {
            if (supportContentFor(acct || accountId, now)) {
                revealed = true;
                return content;
            }
            return placeholder(content);
        })
        .replace(MARKS, "");
    return { line: out, revealed };
}

/**
 * A line with the support mark, when it shows private content: after any leading `[debug] ` so the line keeps its level.
 *
 * @param {string} line
 * @param {boolean} revealed
 * @param {string} [debugMark]
 * @returns {string}
 */
export function markSupport(line, revealed, debugMark = "[debug] ") {
    if (!revealed) return line;
    return line.startsWith(debugMark)
        ? `${debugMark}${SUPPORT_MARK} ${line.slice(debugMark.length)}`
        : `${SUPPORT_MARK} ${line}`;
}

let stderrState = null;

/**
 * Put the privacy filter on this process's stderr (not a daemon child's: its sink does it). `strip` (the default, for a
 * CLI) keeps the text; {@link setStderrPrivacy} turns a foreground daemon or the fleet controller to `redact`.
 * Idempotent.
 *
 * @param {{mode?: "redact"|"strip", accountId?: string|null, stream?: NodeJS.WriteStream}} [opts]
 */
export function installStderrPrivacy({ mode = "strip", accountId = null, stream = process.stderr } = {}) {
    if (stderrState) {
        setStderrPrivacy({ mode, accountId });
        return;
    }
    const original = stream.write.bind(stream);
    stderrState = { mode, accountId };
    stream.write = (chunk, encoding, cb) => {
        if (typeof chunk !== "string" && !Buffer.isBuffer(chunk)) return original(chunk, encoding, cb);
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
        if (!hasPrivate(text)) return original(chunk, encoding, cb);
        const shown = text
            .split("\n")
            .map((l) => {
                const r = applyPrivacy(l, { accountId: stderrState.accountId, mode: stderrState.mode });
                return markSupport(r.line, r.revealed);
            })
            .join("\n");
        return typeof encoding === "function" ? original(shown, encoding) : original(shown, cb);
    };
}

/**
 * Change what the stderr filter does: `redact` for a process whose stderr is a log (a foreground `mcp start` or
 * `listen` under a service manager, `fleet serve`), with the account whose support access counts.
 *
 * @param {{mode?: "redact"|"strip", accountId?: string|null}} opts
 */
export function setStderrPrivacy({ mode = "redact", accountId = null } = {}) {
    if (!stderrState) {
        installStderrPrivacy({ mode, accountId });
        return;
    }
    stderrState.mode = mode;
    stderrState.accountId = accountId === null || accountId === undefined ? null : String(accountId);
}
