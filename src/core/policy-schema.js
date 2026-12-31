/**
 * The runtime policy's schema: every key the policy store (./policy-store.js) takes, how its value is checked, and the
 * keys it refuses because they only take effect at a restart.
 *
 * A policy document is nested JSON, keyed like mcp-config.json and storage.json (`{"media": {"linkAuth": "bearer"}}`);
 * a key is named by its dotted path (`media.linkAuth`) in the CLI, the admin API's errors and the audit log. A leaf
 * whose value is itself an object (`media.deliver`) is one key.
 *
 * Secrets never go in a policy (a webhook signing secret, tokens, key material): those keys are refused like the
 * restart-only ones, so a policy file and the audit log never hold one.
 */
import {
    APPROVAL_DELIVERIES,
    APPROVAL_SECRETS,
    HIDDEN_CHAT_MODES,
    READ_MARK_MODES,
    MEDIA_DELIVER_MODES,
    MEDIA_KINDS,
    MEDIA_PHOTOS,
    MEDIA_LINK_AUTHS,
    UPLOAD_INLINE_CEILING,
    durationMs,
} from "./deploy-policy.js";
import { ACCOUNT_MARKS, checkAgents, checkUnmarkedCredentials } from "./routing-policy.js";
import { checkBriefAgents, checkGuidelines } from "./agent-guidelines.js";
import { checkAssistant } from "./assistant-policy.js";
import { checkRouting } from "./message-router.js";
import { checkAccess } from "./access.js";
import { checkHeld } from "./conversation-holds.js";
import { checkBotEvents, checkBots } from "./zbot/settings.js";
import { checkSupportContent } from "./log-privacy.js";
import { checkPageBrand } from "../utils/page-kit.js";

const CONFIRM_MODES = ["agent", "human", "off"];
const TRUE = ["1", "true", "on", "yes"];
const FALSE = ["0", "false", "off", "no"];
const UNITS = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };

/**
 * A storage size: a whole number of bytes, or `"2GB"`, `"500MB"`, `"1.5TB"` (1 KB = 1024 bytes); `"unlimited"` is
 * no limit (an explicit one, which beats a lower layer's limit). Null when it is not one.
 *
 * @param {unknown} value
 * @returns {number|"unlimited"|null}
 */
export function parseBytes(value) {
    if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
    const text = String(value ?? "")
        .trim()
        .toLowerCase();
    if (text === "unlimited") return "unlimited";
    const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/.exec(text);
    if (!m) return null;
    const n = Math.floor(Number(m[1]) * UNITS[m[2] || "b"]);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * A number of days, `"30d"` (or a bare whole number); null when it is not one.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function parseDays(value) {
    const m = /^\s*(\d+)\s*d?\s*$/i.exec(String(value ?? ""));
    if (!m) return null;
    const n = Number(m[1]);
    return n >= 1 && n <= 36500 ? n : null;
}

/** `keep`, or a number of days. */
function keepOrDays(value) {
    if (
        String(value ?? "")
            .trim()
            .toLowerCase() === "keep"
    )
        return { value: "keep" };
    const d = parseDays(value);
    return d ? { value: `${d}d` } : { error: 'is not "keep" or a number of days (e.g. "90d")' };
}

const oneOf = (allowed) => (value) => {
    const v = String(value ?? "")
        .trim()
        .toLowerCase();
    return allowed.includes(v) ? { value: v } : { error: `is not one of ${allowed.join(", ")}` };
};
const bool = (value) => {
    if (value === true || value === false) return { value };
    const v = String(value ?? "")
        .trim()
        .toLowerCase();
    if (TRUE.includes(v)) return { value: true };
    if (FALSE.includes(v)) return { value: false };
    return { error: "is not true or false" };
};
const wholeNumber =
    (min, max = Number.MAX_SAFE_INTEGER) =>
    (value) => {
        const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
        return Number.isInteger(n) && n >= min && n <= max
            ? { value: n }
            : { error: `is not a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : " up"}` };
    };
const duration = (minMs) => (value) => {
    const ms = durationMs(value);
    return ms && ms >= minMs
        ? { value: typeof value === "number" ? value : String(value).trim() }
        : {
              error: `is not a duration of at least ${minMs >= 60_000 ? `${minMs / 60_000}m` : `${minMs / 1000}s`} (e.g. "10m")`,
          };
};
const bytes = (value) => {
    const b = parseBytes(value);
    return b === null ? { error: 'is not a size (bytes, or e.g. "2GB", or "unlimited")' } : { value };
};
/** A size with an upper bound: no "unlimited". */
const sizeUpTo = (max) => (value) => {
    const b = parseBytes(value);
    return typeof b === "number" && b <= max
        ? { value }
        : { error: `is not a size (bytes, or e.g. "10MB")${max < Number.MAX_SAFE_INTEGER ? " of at most 32MB" : ""}` };
};
const reserve = (value) => {
    if (value === 0 || String(value ?? "").trim() === "0") return { value: 0 };
    const b = parseBytes(value);
    return typeof b === "number" ? { value } : { error: 'is not a size (bytes, or e.g. "2GB", or 0 for none)' };
};
const deliverMap = (value) => {
    if (typeof value === "string") {
        const v = value.trim().toLowerCase();
        if (MEDIA_DELIVER_MODES.includes(v)) return { value: v };
        const out = {};
        for (const pair of v.split(",")) {
            const [k, m] = pair.split("=").map((s) => s?.trim());
            if (!MEDIA_KINDS.includes(k) || !MEDIA_DELIVER_MODES.includes(m))
                return { error: `"${pair}" is not <kind>=<inline|link|tempfile>` };
            out[k] = m;
        }
        return { value: out };
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
        return { error: "is not a mode or a {kind: mode} object" };
    const out = {};
    for (const [k, m] of Object.entries(value)) {
        const mode = String(m ?? "")
            .trim()
            .toLowerCase();
        if (!MEDIA_KINDS.includes(k)) return { error: `names an unknown media kind "${k}"` };
        if (!MEDIA_DELIVER_MODES.includes(mode)) return { error: `.${k} is not inline, link or tempfile` };
        out[k] = mode;
    }
    return { value: out };
};
const modeList = (value) => {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",");
    const modes = list.map((m) => String(m).trim().toLowerCase()).filter(Boolean);
    if (!modes.length || modes.some((m) => !MEDIA_DELIVER_MODES.includes(m)))
        return { error: "is not a list of inline, link, tempfile" };
    return { value: [...new Set(modes)] };
};
const webhookUrl = (value) => {
    try {
        const u = new URL(String(value));
        if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "is not an http(s) URL" };
        return { value: String(value).trim() };
    } catch {
        return { error: "is not an absolute URL" };
    }
};
const fraction = (value) => {
    const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
    return n > 0 && n <= 1 ? { value: n } : { error: "is not a fraction above 0 and at most 1 (e.g. 0.8)" };
};
const durationOrOff = (minMs) => (value) =>
    String(value ?? "")
        .trim()
        .toLowerCase() === "off"
        ? { value: "off" }
        : duration(minMs)(value).error
          ? { error: `is "off" or a duration of at least ${minMs / 60_000}m (e.g. "6h")` }
          : duration(minMs)(value);
const accountIds = (value) => {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",");
    const ids = list.map((s) => String(s).trim()).filter(Boolean);
    if (ids.some((id) => !/^[1-9][0-9]{0,30}$/.test(id))) return { error: "is not a list of account ids" };
    return { value: [...new Set(ids)] };
};

/** Conversation ids. A number past 2^53 already lost digits when it was parsed, so it is refused and not kept wrong. */
const threadIds = (value) => {
    const list = Array.isArray(value) ? value : String(value ?? "").split(",");
    if (typeof value === "number" || list.some((v) => typeof v === "number" && !Number.isSafeInteger(v)))
        return { error: 'is not a list of conversation ids as text (["<id>", "<id>"] or <id>,<id>)' };
    const ids = list.map((s) => String(s).trim()).filter(Boolean);
    if (ids.some((id) => !/^[1-9][0-9]{0,30}$/.test(id))) return { error: "is not a list of conversation ids" };
    return { value: [...new Set(ids)] };
};

/**
 * `media.store`: which media kinds are kept on disk. `all` (the default), `none` (text-only storage: messages are
 * stored, no attachment is downloaded) or a list of kinds (`["photo", "voice"]`, or `"photo,voice"`).
 */
const mediaStore = (value) => {
    if (typeof value === "string" && ["all", "none"].includes(value.trim().toLowerCase()))
        return { value: value.trim().toLowerCase() };
    const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
    if (!list) return { error: 'is not "all", "none" or a list of media kinds' };
    const kinds = list.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
    const bad = kinds.find((k) => !MEDIA_KINDS.includes(k));
    if (bad) return { error: `names an unknown media kind "${bad}" (one of ${MEDIA_KINDS.join(", ")})` };
    return kinds.length ? { value: [...new Set(kinds)].sort() } : { value: "none" };
};

/** One key of a routing block, checked by checkRouting and kept as given (the reader normalizes it). */
const routingPart = (key) => (value) => {
    const r = checkRouting({ [key]: value });
    return r.error ? { error: r.error } : { value };
};

/** The presence modes (src/core/presence.js). */
export const PRESENCE_MODES = Object.freeze(["on-demand", "always-on"]);

/**
 * Every policy key: its check, and where it may be set (`tenant`: only in a tenant's file; `scopes`: only in these
 * kinds of file). A user's file (`users/<userId>.json`) takes the account keys, minus the tenant-only ones.
 * The values are read by the same resolvers that read mcp-config.json and storage.json, with the policy on top.
 */
export const POLICY_KEYS = Object.freeze({
    confirmMode: { check: oneOf(CONFIRM_MODES) },
    hiddenChats: { check: oneOf(HIDDEN_CHAT_MODES) },
    allowPinArgument: { check: bool },
    // The account's own messages in its own My Documents reach the agents (src/mcp/self-messages.js).
    ownMyDocuments: { check: bool },
    // The account's own messages, live reactions and reads elsewhere, for a chat client (src/mcp/client-events.js).
    clientEvents: { check: bool },
    // `voice-to-text` alone runs on the call's own `confirm: true` (src/core/deploy-policy.js).
    preapproveVoiceToText: { check: bool },
    // Whether the account's chats may be marked read on Zalo on their own (src/core/deploy-policy.js resolveReadMarks).
    readMarks: { check: oneOf(READ_MARK_MODES) },
    "approval.secret": { check: oneOf(APPROVAL_SECRETS) },
    "approval.deliver": { check: oneOf(APPROVAL_DELIVERIES) },
    "media.deliver": { check: deliverMap },
    "media.inlineMaxBytes": { check: wholeNumber(1) },
    "media.allowDeliver": { check: modeList },
    "media.linkTtl": { check: duration(1000) },
    "media.tempfileTtl": { check: duration(1000) },
    "media.linkAuth": { check: oneOf(MEDIA_LINK_AUTHS) },
    "media.linkRateLimit": { check: wholeNumber(1) },
    "media.capability.maxClients": { check: wholeNumber(1) },
    "media.capability.ttl": { check: duration(1000) },
    "media.autoOpen": { check: bool },
    // Which media kinds are kept at all (text-only storage): the one downloader (src/core/sync-v2/media.js) skips the rest.
    "media.store": { check: mediaStore },
    // An HD photo kept once, or twice: as a JPEG for any device and as the HD JPEG XL (src/core/photo-copies.js).
    "media.photos": { check: oneOf(MEDIA_PHOTOS) },
    // Conversations whose videos and files over `maxBytes` (default 30MB) are fetched only when the message is opened.
    // Zalo's links expire: a file first opened much later may be gone.
    "media.onOpen.threads": { check: threadIds, scopes: ["account"] },
    "media.onOpen.maxBytes": { check: sizeUpTo(Number.MAX_SAFE_INTEGER) },
    // Files a caller hands the server (src/core/file-inputs.js, src/core/upload-store.js): read on every call. Which
    // paths the server reads from its own disk (uploads.localPaths, localPathRoots, allowPrivateUrls) is not a policy.
    "uploads.inlineMaxBytes": { check: sizeUpTo(UPLOAD_INLINE_CEILING) },
    "uploads.maxBytes": { check: sizeUpTo(Number.MAX_SAFE_INTEGER) },
    "uploads.urlMaxBytes": { check: sizeUpTo(Number.MAX_SAFE_INTEGER) },
    "uploads.urlTimeout": { check: duration(1000) },
    "uploads.quota": { check: sizeUpTo(Number.MAX_SAFE_INTEGER) },
    "uploads.ttl": { check: duration(60_000) },
    "uploads.uploadLinkTtl": { check: duration(60_000) },
    "uploads.recordWait": { check: duration(10_000) },
    "uploads.warnAt": { check: fraction },
    webhook: { check: webhookUrl },
    webhookBatchSize: { check: wholeNumber(1, 100) },
    webhookMaxAge: { check: duration(60_000) },
    // The webhook is told that one of the account's own messages was stored, ids only (src/mcp/own-moved.js).
    webhookOwnMoved: { check: bool },
    "quota.account.limit": { check: bytes },
    "quota.tenant.limit": { check: bytes, tenant: true },
    "quota.tenant.accounts": { check: accountIds, tenant: true },
    // A user's share: the sum over the accounts it owns on this host (a tenant's file sets the default per user).
    "quota.user.limit": { check: bytes, scopes: ["tenant", "user"] },
    "quota.graceDays": { check: wholeNumber(0, 3650) },
    "quota.warnAt": { check: fraction },
    "quota.purgeOrder": { check: oneOf(["media-first"]) },
    // Freeing space over a limit (src/core/storage-quota.js): messages too, and how many days of media always stay.
    "quota.purgeMessages": { check: bool },
    "quota.keepMediaDays": { check: wholeNumber(0, 3650) },
    "quota.minFree": { check: reserve },
    "retention.messages": { check: keepOrDays },
    "retention.media": { check: keepOrDays },
    // Files no message uses (src/core/media-leftovers.js).
    "retention.leftovers": { check: keepOrDays },
    "retention.outboxDead": {
        check: (v) =>
            parseDays(v) ? { value: `${parseDays(v)}d` } : { error: 'is not a number of days (e.g. "30d")' },
    },
    "retention.purgeEvery": { check: duration(60_000) },
    // The decrypted tempfile copies (src/core/media-deliver.js): above this many bytes the oldest go first.
    "retention.mediaTempCap": { check: bytes },
    // Counts a write is held to (src/core/policy-store.js): refused above, never enforced by removing anything.
    "limits.accountsPerUser": { check: wholeNumber(0, 1_000_000), scopes: ["tenant", "user"] },
    "limits.usersPerTenant": { check: wholeNumber(0, 10_000_000), scopes: ["tenant"] },
    // What a group's local history becomes when the account leaves it, is removed or blocked, or it is disbanded
    // (src/core/group-exit.js): read at each exit, no restart. keep -> purge purges the kept groups on the next pass.
    "groups.onLeave": { check: oneOf(["purge", "keep"]) },
    // On-demand presence (src/core/presence.js, src/core/presence-config.js): live, no restart.
    "presence.mode": { check: oneOf(PRESENCE_MODES) },
    "presence.idleTimeout": { check: duration(30_000) },
    "presence.minConnected": { check: duration(1000) },
    "presence.maxWakesPerHour": { check: wholeNumber(1, 1000) },
    "presence.warmWait": { check: duration(1000) },
    "presence.connectOnStart": { check: bool },
    "presence.catchUpEvery": { check: durationOrOff(5 * 60_000) },
    "presence.maxLeases": { check: wholeNumber(1, 1024) },
    "presence.leaseTtl": { check: duration(15_000) },
    "presence.leaseTtlMax": { check: duration(15_000) },
    "presence.waitHoldsSocket": { check: bool },
    "presence.onKick": { check: oneOf(["yield", "exit"]) },
    // The always-on cap (owner decision 1: over it, the oldest always-on account is demoted to on-demand).
    "presence.alwaysOn.maxPerUser": { check: wholeNumber(0, 10_000), scopes: ["tenant", "user"] },
    "presence.alwaysOn.maxPerTenant": { check: wholeNumber(0, 1_000_000), scopes: ["tenant"] },
    // What a write that would go over an always-on cap does: demote the oldest (the default) or be refused.
    "presence.alwaysOn.onCap": { check: oneOf(["demote", "refuse"]), scopes: ["tenant", "user"] },
    // Renewing the saved login before it ends (src/core/session-renew.js): read at each hourly look, no restart.
    "session.renew.enabled": { check: bool },
    "session.renew.daysBefore": { check: wholeNumber(1, 14) },
    "session.renew.linkTtl": { check: duration(10 * 60_000) },
    // The Companion Router (src/core/routing-policy.js, src/mcp/agents.js): the account's agents bound to its
    // credentials, whether their marks show, and how recently seen counts as listening. Read on every call.
    "routing.agents": { check: checkAgents, scopes: ["account"] },
    "routing.marks": { check: oneOf(ACCOUNT_MARKS) },
    // Every text an MCP caller sends starts with 🤖 (default false), and the credentials of people or of the service
    // itself that stay as they are (src/core/routing-policy.js markFor).
    "routing.aiMarkRequired": { check: bool },
    "routing.unmarkedCredentials": { check: checkUnmarkedCredentials, scopes: ["account"] },
    "routing.presenceWindow": { check: duration(10_000) },
    // How many days the daemon keeps its routing events (the console's Activity; the plan's retention, 0: a day, enough
    // to hand them to the console).
    "routing.logDays": { check: wholeNumber(0, 365) },
    // Routing itself (src/core/message-router.js): each key checked as part of a routing block.
    "routing.enabled": { check: bool },
    "routing.claims": { check: bool },
    "routing.isolation": { check: bool },
    "routing.owners": { check: routingPart("owners"), scopes: ["account"] },
    // The phone numbers of the owner's other Zalo accounts, looked up through this account (owner, 2026-11-30).
    "routing.ownerPhones": { check: routingPart("ownerPhones"), scopes: ["account"] },
    // The marks the AI agents of the owner's other accounts start their messages with: such a message from one of his
    // accounts is an AI's, never his call (src/core/message-router.js aiFromOwnerAccount; 3.9.2).
    "routing.aiMarks": { check: routingPart("aiMarks"), scopes: ["account"] },
    "routing.routes": { check: routingPart("routes"), scopes: ["account"] },
    "routing.default": { check: routingPart("default"), scopes: ["account"] },
    "routing.staff": { check: routingPart("staff"), scopes: ["account"] },
    "routing.settings": { check: routingPart("settings") },
    "routing.awayNotice": { check: routingPart("awayNotice"), scopes: ["account"] },
    "routing.myDocuments": { check: routingPart("myDocuments"), scopes: ["account"] },
    // The Companion's handle and call words, as the console shows them: each a call like a trigger
    // (src/core/message-router.js nameCalled; 3.9.2). Names listed for a routed agent call nobody since 4.0.0.
    "routing.callNames": { check: routingPart("callNames"), scopes: ["account"] },
    // The owner's other accounts of the service and the names that call their responders: one answer per call among
    // them in a group (src/core/message-router.js peerAnswers; 3.9.2).
    "routing.peers": { check: routingPart("peers"), scopes: ["account"] },
    // The forms the Companion's call names call in (`@`, `#` or both).
    "routing.callForms": { check: routingPart("callForms"), scopes: ["account"] },
    // Whether a real Zalo mention of the account by someone else (`self`, default false) or another person's @All
    // (`all`, default true) in a group calls its Companion (src/core/message-router.js decide; 3.13.0, defaults 4.0.0).
    "routing.mentionCalls": { check: routingPart("mentionCalls"), scopes: ["account"] },
    // The owner's guidelines for the routed agents, and the agents that may read the Chat history brief
    // (src/core/agent-guidelines.js; `zalo_inbox` `guidelines` and `brief`).
    "routing.guidelines": { check: checkGuidelines, scopes: ["account"] },
    "routing.briefAgents": { check: checkBriefAgents, scopes: ["account"] },
    // Where the agents' calls of the account's assistant features go (src/mcp/assistant-tools.js; `zalo_inbox`
    // `assistant`), signed with the account's webhook secret.
    "routing.assistant": { check: checkAssistant, scopes: ["account"] },
    // The Behaviour groups with their Zalo levels (src/core/access.js): what a call from each caller may do (3.9.0).
    "routing.access": { check: checkAccess, scopes: ["account"] },
    // The conversations a person has taken over: no AI connection writes there (src/core/conversation-holds.js).
    "routing.held": { check: checkHeld, scopes: ["account"] },
    // Support access to the account's private log content (src/core/log-privacy.js): while `until` is ahead, its
    // daemon's log shows what `priv()` wraps, each such line marked `[support-content]`. Live; the clock ends it.
    "logging.supportContent": { check: (v) => checkSupportContent(v), scopes: ["account"] },
    // The product the browser pages show in their header and title (src/utils/page-kit.js checkPageBrand): the one-time
    // secure pages (an app's consent, an approval, the PIN). Read on every page; unset, "zalo-agent-cli" and its mark.
    "pages.brand": { check: checkPageBrand },
    // The account's Zalo Bots (src/core/zbot/settings.js): which run and how. Live; no block, no bot worker. Each is
    // one key (a block replaces the one before), and holds no secret: tokens come through the admin API.
    bots: { check: (v) => (checkBots(v).error ? { error: checkBots(v).error } : { value: v }), scopes: ["account"] },
    botEvents: {
        check: (v) => (checkBotEvents(v).error ? { error: checkBotEvents(v).error } : { value: v }),
        scopes: ["account"],
    },
});

/**
 * Keys a running server cannot change: they are read once at start (the port, the address, TLS, the key provider)
 * or they are secrets, which never go in a policy. A change to one is refused with `restartRequired`.
 */
export const RESTART_KEYS = Object.freeze([
    "httpPort",
    "host",
    "publicUrl",
    "tls",
    "oauth",
    "trustedProxies",
    "localPeers",
    "admin",
    "webhookSecret",
    "media.downloadDir",
    "uploads.localPaths",
    "uploads.localPathRoots",
    "uploads.allowPrivateUrls",
    "provider",
    "dkeyLayer",
    "dpapi",
    "kms",
    "passphrase",
    "systemdCreds",
    "keychain",
    "secretService",
    "env",
    "accounts",
]);

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isBranch = (path) => Object.keys(POLICY_KEYS).some((k) => k.startsWith(`${path}.`));
const restartKeyOf = (path) => RESTART_KEYS.find((k) => path === k || path.startsWith(`${k}.`)) ?? null;

/**
 * A nested policy as `{dotted: value}` leaves; a value of null is kept (it means "remove" in a patch).
 *
 * @param {object} policy
 * @returns {Record<string, unknown>}
 */
export function flattenPolicy(policy) {
    const out = {};
    const walk = (obj, prefix) => {
        for (const [k, v] of Object.entries(obj ?? {})) {
            const path = prefix ? `${prefix}.${k}` : k;
            if (!POLICY_KEYS[path] && isPlainObject(v) && (isBranch(path) || restartKeyOf(path) === null))
                walk(v, path);
            else out[path] = v;
        }
    };
    walk(policy, "");
    return out;
}

/**
 * Leaves back into a nested policy.
 *
 * @param {Record<string, unknown>} flat
 * @returns {object}
 */
export function nestPolicy(flat) {
    const out = {};
    for (const [path, value] of Object.entries(flat)) {
        const parts = path.split(".");
        let node = out;
        for (const p of parts.slice(0, -1)) node = node[p] = isPlainObject(node[p]) ? node[p] : {};
        node[parts.at(-1)] = value;
    }
    return out;
}

/**
 * Check a policy (nested), for an account's file or a tenant's. Values are normalized (`"BEARER"` → `"bearer"`).
 *
 * @param {unknown} policy
 * @param {{scope?: "account"|"user"|"tenant", allowNull?: boolean}} [opts] - `allowNull`: a patch, where null removes a key
 * @returns {{policy: object, errors: Array<{key: string, error: string}>, restartRequired: string[]}}
 */
export function validatePolicy(policy, { scope = "account", allowNull = false } = {}) {
    const errors = [];
    const restartRequired = [];
    if (!isPlainObject(policy)) {
        return { policy: {}, errors: [{ key: "", error: "the policy must be a JSON object" }], restartRequired };
    }
    const clean = {};
    for (const [key, value] of Object.entries(flattenPolicy(policy))) {
        const restart = restartKeyOf(key);
        if (restart) {
            restartRequired.push(key);
            continue;
        }
        const spec = POLICY_KEYS[key];
        if (!spec) {
            errors.push({ key, error: "is not a policy key" });
            continue;
        }
        if (spec.tenant && scope !== "tenant") {
            errors.push({ key, error: "is set in a tenant's policy only" });
            continue;
        }
        if (spec.scopes && !spec.scopes.includes(scope)) {
            errors.push({ key, error: `is set in a ${spec.scopes.join(" or ")} policy only` });
            continue;
        }
        if (value === null) {
            if (allowNull) clean[key] = null;
            else errors.push({ key, error: "is null (leave the key out instead)" });
            continue;
        }
        const r = spec.check(value);
        if (r.error) errors.push({ key, error: r.error });
        else clean[key] = r.value;
    }
    return { policy: nestPolicy(clean), errors, restartRequired };
}

/**
 * One value as the CLI takes it (`policy set <key> <value>`): JSON when it parses (a number, an object, a list,
 * `true`), else the text itself.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseCliValue(text) {
    const t = String(text ?? "").trim();
    if (/^\d{16,}$/.test(t)) return t; // an id: as a number it would lose digits
    try {
        return JSON.parse(t);
    } catch {
        return t;
    }
}

/**
 * A JSON merge patch (RFC 7396) of two nested policies: null removes a key, an object merges, anything else replaces.
 *
 * @param {object} base
 * @param {object} patch
 * @returns {object}
 */
export function mergePolicy(base, patch) {
    const flat = { ...flattenPolicy(base) };
    for (const [key, value] of Object.entries(flattenPolicy(patch))) {
        if (value === null) delete flat[key];
        else flat[key] = value;
    }
    return nestPolicy(flat);
}

/**
 * The dotted keys whose value differs between two policies.
 *
 * @param {object} a
 * @param {object} b
 * @returns {string[]}
 */
export function changedKeys(a, b) {
    const fa = flattenPolicy(a ?? {});
    const fb = flattenPolicy(b ?? {});
    return [...new Set([...Object.keys(fa), ...Object.keys(fb)])]
        .filter((k) => JSON.stringify(fa[k]) !== JSON.stringify(fb[k]))
        .sort();
}

/**
 * One key's value in a nested policy, or undefined.
 *
 * @param {object|null|undefined} policy
 * @param {string} key - dotted
 * @returns {unknown}
 */
export function policyGet(policy, key) {
    let node = policy;
    for (const p of key.split(".")) {
        if (!isPlainObject(node)) return undefined;
        node = node[p];
    }
    return node;
}
