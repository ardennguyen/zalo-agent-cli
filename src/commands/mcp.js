/**
 * MCP server command — starts a Model Context Protocol server over stdio transport.
 * Allows Claude Code and other MCP clients to read/send Zalo messages via tool calls.
 *
 * IMPORTANT: All diagnostic output uses console.error() — stdout is the MCP transport channel.
 */

import { createWebhookSecretSource } from "../core/webhook-secret.js";
import { createHmac } from "crypto";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { getApi, clearSession, renewLoginWithQR } from "../core/zalo-client.js";
import { leadingMentions, mentionSpans, withoutMentions } from "../core/message-router.js";
import { liveApi } from "../core/live-api.js";
import { cachedReplyTo, quotedReply, resolveReplyTo } from "../core/cached-message.js";
import {
    parseAccountId,
    selectDaemonAccount,
    loginDaemonAccount,
    isStartLoginRefused,
    accountLockedCode,
} from "../core/daemon-account.js";
import { getAccount, updateAccountName, updateAccountProfile } from "../core/accounts.js";
import { CONFIG_DIR, getAccountDir, MEDIA_DIR, readSavedDevice, saveCredentials } from "../core/credentials.js";
import { createStartupGate, resolveStartupSettings } from "../core/startup-gate.js";
import { acquireLock, releaseLock } from "../core/lock.js";
import { leaseLost, startDaemonLease } from "../core/fleet-lease.js";
import { exitIfStopHeld } from "../core/stop-hold.js";
import { startMediaMigration } from "../core/media-store.js";
import { startSearchIndexBuilder } from "../core/search-index.js";
import {
    createStageLock,
    startDaemonChannel,
    getDaemonStatus,
    stopDaemon,
    spawnDaemonProcess,
    waitViaDaemon,
    markReadViaDaemon,
    statusViaDaemon,
    configureLogging,
} from "../core/daemon-channel.js";
import { success, error, info, output } from "../utils/output.js";
import { resolveWebhookSecret } from "../utils/secrets.js";
import { createAssistantClient } from "../mcp/assistant-tools.js";
import { createSyncRunners } from "../core/daemon-sync.js";
import { createSocketContext, startEventLoopMonitor } from "../core/daemon-log.js";
import { setUserInfoLogger } from "../zalo/custom/user-info.js";
import { SYNC_JOBS_FILE, createSyncJobs } from "../mcp/sync-jobs.js";
import { createMcpStageRunners } from "../mcp/sync-stages.js";
import { createSocketTap } from "../zalo/listener/socket-tap.js";
import { createSelfHeal } from "../core/self-heal.js";
import { createUndecryptableNotice } from "../core/e2ee-notice.js";
import { clientCheckRecord } from "../core/client-check.js";
import { createLoginNotices, describeLoginNotice, loginNoticeSystemEvent } from "../core/login-notice.js";
import { attachSyncSessionCleanup } from "../core/sync-v2/session-cleanup.js";
import { createTrustStore } from "../zalo/trust-store.js";
import { isClientCheckRefusal } from "../zalo/client-check.js";
import { errorCodeOf } from "../zalo/errors.js";
import { createCloudVerifier } from "../core/cloud-verify.js";
import { attachUnknownActs } from "../core/unknown-acts.js";
import { attachVoiceText, voiceTextFile } from "../core/voice-text.js";
import { createReadStateSync } from "../core/read-state.js";
import { createConversationStateSync } from "../core/conversation-state.js";
import { attachLastOnline, createOnlineGate } from "../core/last-online.js";
import { attachControlEvents, reminderDueOf } from "../core/control-events.js";
import { attachHiddenChatControls, hiddenChatsFor, hiddenEventView } from "../core/hidden-chats.js";
import {
    resolveApproval,
    resolveHiddenChats,
    resolveClientEvents,
    resolveWebhookOwnMoved,
    resolveOwnMyDocuments,
    resolveMediaDelivery,
    resolveMediaLinkAuth,
    resolvePublicUrl,
    resolveLocalPeers,
    resolveTrustedProxies,
    resolveUploads,
} from "../core/deploy-policy.js";
import { getMediaLinks, linkForCachedMessage, startTempfileSweeper } from "../core/media-deliver.js";
import { startUploadSweeper } from "../core/upload-store.js";
import { sentMessageRecorded } from "../core/upload-consume.js";
import { readAccountFileLimit } from "../core/zalo-file-limit.js";
import { getCloudUsage } from "../zalo/zcloud.js";
import { ensureMediaServed } from "../core/media-route.js";
import { scopeOfDir } from "../core/keystore/keyring.js";
import { approverFor, approverStatus } from "../core/approval.js";
import { resolveConfirmMode } from "../core/confirm-guard.js";
import { getSecurePage } from "../core/secure-page.js";
import { getQrPage } from "../utils/qr-http-server.js";
import { readControls } from "../zalo/queues/control-queue.js";
import {
    clearSyncState,
    dbUsedBytes,
    initDb,
    initDbWhenFree,
    limitBusyWaits,
    runExclusive,
    getMessageById,
    getThreadType,
    getMessages,
    getPendingSyncGaps,
    getReactionTotals,
    getSyncState,
    getThreadNames,
    getThreadNamesOf,
    insertMessageIfAbsent,
    setSyncState,
    upsertThread,
} from "../core/db.js";
import { createBotChannel } from "../core/zbot/channel.js";
import { SyncManager } from "../core/sync.js";
import { keepRunningWhenBusy } from "../core/busy-wait.js";
import { storeWhenFree, whenFree } from "../core/busy-writes.js";
import {
    alarmingGapCount,
    createGapTracker,
    HEARTBEAT_MS,
    IDLE_GAP_REASON,
    PARKED_AT_KEY,
    startupGapReason,
} from "../core/listener-lifecycle.js";
import { createDaemonPresence, presenceTransport, resolveDaemonPresence } from "../core/daemon-presence.js";
import {
    accountStateSystemEvent,
    createAccountStateTracker,
    createBufferStateFilter,
    describeAccountState,
} from "../core/account-state.js";
import {
    againWhenBusy,
    storeLiveMessage,
    refreshLiveMessageIdentities,
    storeLiveReaction,
    storeLiveUndo,
    storeGroupEvent,
    storeGroupEventRow,
    noteBoardChange,
    notePollMessage,
    storeReceipts,
} from "../core/live-store.js";
import { downloadSyncedMedia } from "../core/sync-v2/media.js";
import { classifyLiveMessage } from "../zalo/transfer-sync/message-types.js";
import { createDeliveredReceipts } from "../zalo/receipts.js";
import { MessageBuffer } from "../mcp/message-buffer.js";
import { ThreadFilter } from "../mcp/thread-filter.js";
import {
    createAgentSends,
    createEngineIds,
    ownMessageOrigin,
    ownMyDocumentsView,
    selfMessageRoute,
} from "../mcp/self-messages.js";
import { createClientEvents } from "../mcp/client-events.js";
import { createOwnMoved } from "../mcp/own-moved.js";
import {
    PRESENCE_FILE,
    createAgentPresence,
    createSentByStore,
    inboxInstructions,
    resolveCaller,
    resolveRouting,
} from "../mcp/agents.js";
import { createRouterRuntime } from "../mcp/router-runtime.js";
import { createAiSends } from "../mcp/ai-sends.js";
import {
    readMCPConfig,
    resolveAccountMCPConfig,
    envForAccount,
    parseDuration,
    resolvePrimaryOAuthClient,
    resolveWebhookDelivery,
    resolveWebhookUrl,
} from "../mcp/mcp-config.js";
import { purgeDeadDeliveries, startWebhookDelivery } from "../core/webhook-outbox.js";
import { batchParams, waitResult, MAX_SETTLE_MS } from "../mcp/wait-result.js";
import { createDaemonHealth, describeHealth } from "../core/daemon-health.js";
import { describeSessionExpiry, sessionExpiryFor } from "../core/session-expiry.js";
import {
    describeSessionExpiring,
    sessionExpiringEvent,
    sessionExpiringSystemEvent,
    sessionThreshold,
    startSessionExpiryWatch,
} from "../core/session-notice.js";
import {
    createSessionRenewal,
    describeSessionRenewed,
    resolveRenewSettings,
    saveRenewedLogin,
    sessionRenewedEvent,
    switchToRenewedSession,
    sessionRenewedSystemEvent,
} from "../core/session-renew.js";
import { createSocketHost, EXIT_CODE } from "../core/socket-host.js";
import {
    clearKickMarker,
    heldAtStart,
    kickFile,
    revokedFile,
    writeClientCheckMarker,
    writeLockedMarker,
    writeRevokedMarker,
} from "../core/kick-marker.js";
import { DEBUG_MARK, LOG_LEVELS, messageLineContent, messageLineMark } from "../core/log-sink.js";
import { registerMCPWebhookCommands } from "./mcp-webhook.js";
import { registerMCPApproverCommand } from "./mcp-approver.js";
import { registerMCPAgentsCommand } from "./mcp-agents.js";
import { createMCPServer } from "../mcp/mcp-server.js";
import { registerTools } from "../mcp/mcp-tools.js";
import { createHTTPServer } from "../mcp/mcp-http-transport.js";
import { localPeerList, missingAdapters } from "../mcp/open-access.js";
import { oauthStartCheck } from "../mcp/mcp-oauth.js";
import { createAdminApi, resolveAdminCredentials } from "../core/admin-api.js";
import { createExportApi } from "../core/data-export.js";
import { servePolicyRequest, startPolicyRuntime, touches } from "../core/policy-store.js";
import {
    checkDiskRoom,
    describeQuotaEvent,
    describeStorage,
    quotaSystemEvent,
    startStorageJobs,
    startUsageCache,
} from "../core/storage-quota.js";
import { createMediaCleanup } from "../core/media-cleanup.js";
import { createMediaPurgeRunner, createUsageAnswer } from "../core/media-purge.js";
import { attachAfterLogin } from "../core/after-login.js";
import { applyGroupExit, describeGroupGone, groupGoneSystemEvent, setGroupGoneSink } from "../core/group-exit.js";
import { daemonConversationGoneSink, setConversationGoneSink } from "../core/conversation-gone.js";
import { ZaloNotifier } from "../mcp/notifier.js";
import { deviceSinceOf, loginDeviceChange } from "../core/device-since.js";
import { describeQueueOverflow, queueOverflowSystemEvent } from "../core/overflow-repair.js";
import { ThreadNameCache } from "../mcp/thread-name-cache.js";
import { nameFor, noteGroupPictures, senderNameFields, startDaemonAliases } from "../core/contact-names.js";
import { forgetGroupMembers, noteMemberEvent } from "../core/group-picture.js";
import { onFacesLearned, readGroupAgain } from "../core/member-lookup.js";
import { onEmojiStatuses } from "../core/emoji-status.js";
import { onNamesLearned } from "../core/stored-names.js";
import { startDeferredNames } from "../core/sync-v2/deferred-names.js";
import { messageExtras } from "../core/message-extras.js";

// __ZALO_PKG_VERSION__ is substituted by esbuild in the published bundle (scripts/build.mjs); undefined from source.
const PKG_VERSION =
    typeof __ZALO_PKG_VERSION__ !== "undefined"
        ? __ZALO_PKG_VERSION__
        : JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8")).version;

/** Sync2.Message.MessageStatus values carried by live receipts. */
const STATUS_RECEIVED = 4;
const STATUS_SEEN = 5;

/**
 * Normalize a raw listener message event into the buffer's message shape.
 *
 * Classification comes from the shared `classifyLiveMessage`, the same
 * function the listener and the mobile sync use, so an agent reading
 * `zalo_get_messages` sees the same `type` vocabulary (`photo`, `video`,
 * `file`) as `msg history` and the same attachment fields — rather than the
 * raw `chat.photo` strings this used to emit, which never matched anything
 * else in the tool.
 *
 * @param {object} msg - Raw listener message event
 * @param {object} [info] - Pre-computed classification, when the caller has one
 * @returns {object} Normalized message
 */
export function normalizeMessage(msg, info = null) {
    const data = msg.data || {};
    const cls = info || classifyLiveMessage(data);
    const media = cls.attachments.find((a) => a.url || a.thumbUrl) || null;
    // The message's own timestamp, not the moment we happened to process it: buffer eviction is age-based, and
    // Date.now() made every message look brand new.
    const timestamp = data.ts ? Number(data.ts) : Date.now();
    return {
        // `msgId`, the name every tool takes and every reply uses (3.0 dropped the older `id`).
        msgId: data.msgId,
        // The id the sender's client gave it: a reply from the phone names the message it quotes by this one.
        cliMsgId: data.cliMsgId ? String(data.cliMsgId) : null,
        threadId: msg.threadId,
        threadType: msg.type === 0 ? "dm" : "group",
        senderId: data.uidFrom || null,
        // Alias first, as Zalo shows the sender to this account; `senderZaloName` is the name the message carried.
        ...senderNameFields(data.uidFrom, data.dName),
        text: cls.text,
        timestamp,
        type: cls.type,
        attachment: media
            ? {
                  type: cls.type,
                  url: media.url || media.thumbUrl || null,
                  description: media.title || null,
              }
            : null,
        // What this message replies to, so an agent can tell what "look at this" points at (bug-reports #8).
        replyTo: resolveReplyTo(quotedReply(data.quote), msg.threadId),
        // What zalo_get_history says of it too, only when the message has it: `voice`, `sticker`, `styles`, `markdown`,
        // `mentions`, `phoneCall` (`call` is the sender's rule, set per agent), `forwarded`, `urgency`, ...
        ...messageExtras({ type: cls.type, text: cls.text, timestamp, raw_data: cls.raw }),
    };
}

/**
 * Normalize a listener `undo` (recall) event into the same shape as a buffered message, so a
 * long-poll waiter wakes for it and zalo_get_messages lists it in order with the messages.
 *
 * `msgId` is the RECALLED message (what every tool calls a message), not the notification's own
 * id: an agent reading `{ type: "undo", msgId }` knows which earlier message is gone. The
 * target is named inside `content` (see storeLiveUndo); a recall that names neither a global nor
 * a client id cannot be attributed and is not normalized.
 *
 * @param {object} undo - Raw listener undo event
 * @returns {object|null} Normalized recall event, or null when it names no message
 */
export function normalizeUndo(undo) {
    const data = undo?.data || {};
    const content = data.content || {};
    const target = content.globalMsgId && Number(content.globalMsgId) !== 0 ? String(content.globalMsgId) : null;
    const cliMsgId = content.cliMsgId && Number(content.cliMsgId) !== 0 ? String(content.cliMsgId) : null;
    if (!target && !cliMsgId) return null;
    return {
        msgId: target,
        cliMsgId,
        threadId: undo.threadId,
        threadType: undo.type === 0 ? "dm" : "group",
        senderId: data.uidFrom || null,
        // Alias first, as Zalo shows the sender to this account; `senderZaloName` is the name the message carried.
        ...senderNameFields(data.uidFrom, data.dName),
        text: "",
        timestamp: data.ts ? Number(data.ts) : Date.now(),
        type: "undo",
        attachment: null,
        replyTo: null,
    };
}

/**
 * The JSON a webhook receiver gets for one buffered message.
 *
 * @param {object} message - Normalized message object
 * @param {object} [extra] - Additional top-level fields (e.g. `{ accountId }`)
 * @returns {object}
 */
export function buildMCPWebhookPayload(message, extra = {}) {
    return { event: message?.type === "undo" ? "undo" : "message", ...extra, ...message };
}

/**
 * Fire-and-forget HTTP POST for an incoming buffered MCP message when a
 * webhook URL is configured (`-w, --webhook <url>` or `webhook` in
 * `mcp-config.json`). Never blocks or throws into the listener loop.
 *
 * @param {string|null} webhookUrl
 * @param {object} message - Normalized message object
 * @param {object} [extra] - Additional top-level fields (e.g. `{ accountId }`)
 * @param {Function} [fetchFn=fetch] - Injectable fetch for unit testing
 * @param {string|null} [webhookSecret=null] - Optional shared secret for Bearer auth & X-Zalo-Signature HMAC-SHA256
 * @returns {Promise<boolean>} True when dispatched, false when skipped or failed
 */
export async function postMCPWebhook(webhookUrl, message, extra = {}, fetchFn = fetch, webhookSecret = null) {
    if (!webhookUrl) return false;
    const body = JSON.stringify(buildMCPWebhookPayload(message, extra));
    const headers = { "Content-Type": "application/json" };
    if (typeof webhookSecret === "string" && webhookSecret.trim()) {
        const secret = webhookSecret.trim();
        headers["Authorization"] = `Bearer ${secret}`;
        headers["X-Zalo-Signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
    }
    try {
        await fetchFn(webhookUrl, {
            method: "POST",
            headers,
            body,
            signal: AbortSignal.timeout(5000),
        });
        return true;
    } catch (e) {
        console.error(`[mcp] Webhook failed: ${e.message}`);
        return false;
    }
}

/**
 * The start-up warnings about how one-time pages reach a person (src/core/approval.js): a webhook delivery with no
 * webhook, and, under confirmMode "human", an approve link that reaches the agent and asks only for a click (an agent
 * that can open a link could approve its own action). Printed once, at start-up.
 *
 * @param {object} opts
 * @param {object} opts.config - the MCP config
 * @param {string} opts.accountId
 * @param {string|null} opts.accountDir
 * @param {boolean} opts.hasWebhook
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {(line: string) => void} [opts.log]
 * @returns {string[]} the lines printed
 */
export function warnApprovalPolicy({ config, accountId, accountDir, hasWebhook, env = process.env, log }) {
    const approval = resolveApproval({ config, env, accountId });
    const lines = [];
    if (approval.deliver !== "result" && !hasWebhook) {
        lines.push(
            `approval.deliver is "${approval.deliver}" (${approval.deliverSource}) but no webhook is set: ` +
                (approval.deliver === "webhook"
                    ? "every approve and PIN page will be refused until one is."
                    : "links go in the tool result only."),
        );
    }
    const { mode } = resolveConfirmMode({ config, env, accountId });
    const linkReachesAgent = approval.deliver !== "webhook";
    const clickOnly = approval.secret === "none" || (approval.secret === "auto" && !approverStatus(accountDir).set);
    if (mode === "human" && linkReachesAgent && clickOnly) {
        lines.push(
            'confirmMode is "human" and approve links reach the agent with no confirmation secret: an agent that can ' +
                "open a link could approve its own action. Set a confirmation password (`zalo-agent mcp approver set`), " +
                'or approval.secret "pin", or approval.deliver "webhook".',
        );
    }
    for (const line of lines) (log ?? ((l) => console.error(`[mcp] WARNING: ${l}`)))(line);
    return lines;
}

/**
 * One cached message as the staff inbox shows it: who wrote it (alias first), its text and kind, and what it quotes. No media path
 * and no raw payload leave the daemon.
 *
 * @param {object} m - a `messages` row
 * @param {string|null} [ownId] - the account's own id (its messages are `isSelf`)
 * @returns {object}
 */
export function staffInboxRow(m, ownId = null) {
    return {
        msgId: m.msgId,
        senderId: m.senderId || null,
        // Named as every history path names a sender: the alias, then the contact name, then the name the message
        // carried (src/core/contact-names.js), with `senderAlias` and `senderZaloName` beside it.
        ...senderNameFields(m.senderId, m.senderName),
        isSelf: Boolean(ownId && String(m.senderId) === String(ownId)),
        text: m.text ?? "",
        type: m.type ?? "text",
        timestamp: m.timestamp,
        replyTo: cachedReplyTo(m) ?? null,
    };
}

/** A yes/no setting: true for 1/true/yes/on, false for 0/false/no/off, else null (unset or not understood). */
function flagValue(value) {
    if (typeof value === "boolean") return value;
    const v = String(value ?? "")
        .trim()
        .toLowerCase();
    if (["1", "true", "yes", "on"].includes(v)) return true;
    if (["0", "false", "no", "off"].includes(v)) return false;
    return null;
}

/**
 * The static bearer token and the OAuth settings of one HTTP server (src/mcp/mcp-oauth.js), from the flags, the
 * environment (`NAME_<ownId>` first) and mcp-config.json. Since 3.0.1 an OAuth client secret is no longer the bearer
 * token, `--auth` alone no longer turns OAuth on, and a client secret never defaults to `--auth`.
 *
 * @param {object} args
 * @param {object} args.opts - `mcp start`'s options (`auth`, `clientId`, `clientSecret`)
 * @param {object} args.config - the resolved MCP config
 * @param {string} args.accountId
 * @param {string|null} args.publicUrl
 * @param {NodeJS.ProcessEnv} [args.env]
 * @returns {{authToken: string|null, oauth: object, warnings: string[]}}
 */
export function resolveOAuthOptions({ opts = {}, config = {}, accountId, publicUrl, env = process.env }) {
    const warnings = [];
    const authToken = opts.auth?.trim() || envForAccount("ZALO_MCP_AUTH_TOKEN", accountId, env) || null;
    const durationSec = (value, name) => {
        if (value === undefined || value === null || value === "") return null;
        const ms = parseDuration(value);
        if (ms >= 60_000) return Math.floor(ms / 1000);
        warnings.push(`${name} "${value}" is not a duration of at least 1m (e.g. 1h, 30d); using the default`);
        return null;
    };
    const flag = (envName, configValue, name) => {
        const raw = envForAccount(envName, accountId, env) ?? configValue;
        const v = flagValue(raw);
        if (v === null && raw !== undefined && raw !== null && raw !== "") {
            warnings.push(`${name} "${raw}" is not true or false; using false`);
        }
        return v === true;
    };
    const oauth = {
        ...resolvePrimaryOAuthClient({ opts, config, accountId, env }),
        clients: Array.isArray(config?.oauth?.clients) ? config.oauth.clients : [],
        issuerUrl: publicUrl || null,
        allowDynamicRegistration: flag(
            "ZALO_MCP_OAUTH_DYNAMIC_REGISTRATION",
            config?.oauth?.allowDynamicRegistration,
            "oauth.allowDynamicRegistration",
        ),
        secretsAsBearer: flag(
            "ZALO_MCP_OAUTH_SECRETS_AS_BEARER",
            config?.oauth?.secretsAsBearer,
            "oauth.secretsAsBearer",
        ),
        accessTokenTtlSec: durationSec(config?.oauth?.accessTokenTtl, "oauth.accessTokenTtl"),
        refreshTokenTtlSec: durationSec(config?.oauth?.refreshTokenTtl, "oauth.refreshTokenTtl"),
        accountId: String(accountId ?? ""),
    };
    return { authToken, oauth, warnings };
}

/**
 * Validate and load TLS certificate & private key buffers from paths.
 * @param {string|null|undefined} rawCert
 * @param {string|null|undefined} rawKey
 * @param {boolean} hasHttpPort
 * @param {(msg: string) => never} fail
 * @returns {{ cert: Buffer, key: Buffer, certPath: string, keyPath: string }|null}
 */
function loadTlsOptions(rawCert, rawKey, hasHttpPort, fail) {
    if ((rawCert === undefined || rawCert === null) && (rawKey === undefined || rawKey === null)) {
        return null;
    }
    const certPath = typeof rawCert === "string" ? rawCert.trim() : "";
    const keyPath = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!certPath || !keyPath) {
        fail("Refusing to start: --cert and --key must both be provided to enable HTTPS.");
    }
    if (!hasHttpPort) {
        fail("Refusing to start: --cert and --key require --http <port>.");
    }
    let cert;
    let key;
    try {
        cert = readFileSync(certPath);
    } catch (e) {
        fail(`Refusing to start: cannot read the TLS certificate file ${certPath} (${e.code || e.message}).`);
    }
    try {
        key = readFileSync(keyPath);
    } catch (e) {
        fail(`Refusing to start: cannot read the TLS private key file ${keyPath} (${e.code || e.message}).`);
    }
    if (!cert.length || !key.length) {
        fail("Refusing to start: TLS certificate or private key file is empty.");
    }
    return { cert, key, certPath, keyPath };
}

export function registerMCPCommands(program) {
    const mcp = program.command("mcp").description("MCP server for AI agent integration");

    mcp.command("start")
        .option(
            "--account <id>",
            "Pin this server to an exact registered account ID (default: active at startup)",
            parseAccountId,
        )
        .description("Start MCP server (stdio, HTTP, or HTTPS transport)")
        .option("--config <path>", "Config file path (default: ~/.zalo-agent-cli/mcp-config.json)")
        .option("--http <port>", "Use HTTP/HTTPS transport on specified port (default: stdio)")
        .option(
            "--auth <token>",
            "Bearer token for HTTP/HTTPS auth (or set ZALO_MCP_AUTH_TOKEN in .env); without one only this machine is served",
        )
        .option("--host <address>", "HTTP/HTTPS bind address (default: 127.0.0.1, only with --http)")
        .option("--cert <path>", "TLS certificate file path (PEM) to serve HTTPS (requires --http and --key)")
        .option("--key <path>", "TLS private key file path (PEM) to serve HTTPS (requires --http and --cert)")
        .option(
            "--client-id <id>",
            "OAuth 2.0 Client ID for remote MCP clients like Gemini (default: zalo-mcp, or ZALO_MCP_OAUTH_CLIENT_ID)",
        )
        .option(
            "--client-secret <key>",
            "OAuth 2.0 Client Secret of that client (or ZALO_MCP_OAUTH_CLIENT_SECRET); setting it turns OAuth on. Its callback URLs go in ZALO_MCP_OAUTH_REDIRECT_URIS / oauth.redirectUris",
        )
        .option(
            "--public-url <url>",
            "The one public address of this server behind a reverse proxy or TLS terminator (e.g. https://zalo.example.com): the MCP endpoint, the OAuth issuer, and the links to the one-time secure and QR pages. https, or http on localhost; an optional base path. Or ZALO_MCP_PUBLIC_URL[_<ownId>] / publicUrl in mcp-config.json. Default: links use this server's local address and OAuth infers its issuer from the request",
        )
        .option("--issuer-url <url>", "Deprecated name of --public-url (still works)")
        .option(
            "-w, --webhook <url>",
            "POST each watched incoming message as JSON to this URL (or set webhook in mcp-config.json)",
        )
        .option(
            "--webhook-secret <secret>",
            "Sign webhook POSTs: sent as `Authorization: Bearer <secret>` and `X-Zalo-Signature: sha256=<HMAC of the body>`. Prefer the ZALO_WEBHOOK_SECRET[_<ownId>] environment variable: a flag is visible in the process list (or set webhookSecret in mcp-config.json)",
        )
        .option(
            "--no-delivered-receipts",
            "Do not acknowledge received messages as delivered (as Zalo does; seen receipts are never sent)",
        )
        .option(
            "--no-self-heal",
            "Do not pull what a dropped socket missed from Zalo's offline queue on reconnect (the default does, as Zalo does, on this socket and with no phone tap)",
        )
        .option(
            "--log-level <level>",
            "Log level of daemon.log (and of stderr in the foreground): error, warn, info (default) or debug, which adds a line per HTTP request and per message. Env: ZALO_LOG_LEVEL[_<ownId>]; also ZALO_LOG_FORMAT=json, ZALO_LOG_MAX_SIZE (default 50m) and ZALO_LOG_KEEP (default 3) for rotation",
        )
        .option("-d, --daemon", "Run in the background (requires --http <port>; logs to <accountDir>/daemon.log)")
        .option("--stop", "Stop the running background daemon for this account")
        .option("--status", "Show background daemon status for this account")
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            if (opts.logLevel !== undefined && !LOG_LEVELS.includes(String(opts.logLevel).trim().toLowerCase())) {
                error(`Invalid --log-level "${opts.logLevel}": use one of ${LOG_LEVELS.join(", ")}.`);
                process.exit(1);
            }
            const isDaemonCli = Boolean(opts.status || opts.stop || (opts.daemon && !process.env.ZALO_DAEMON_CHILD));
            const failStart = (msg) => {
                if (isDaemonCli) error(msg);
                else console.error(`[mcp] ${msg}`);
                process.exit(1);
            };

            let config = null;
            let tlsOptions = null;
            if (!opts.status && !opts.stop) {
                // An empty --auth is a token that went missing -- an unset variable
                // in a unit file -- not a request for no auth, and it used to start
                // the server open, saying nothing. Refused before anything logs in.
                // The same for a webhook secret: empty must not mean "unsigned".
                if (opts.webhookSecret !== undefined) {
                    try {
                        resolveWebhookSecret({ flag: opts.webhookSecret });
                    } catch (e) {
                        failStart(e.message);
                    }
                }
                if (opts.http && opts.auth !== undefined && !String(opts.auth).trim()) {
                    failStart(
                        "--auth was given an empty token. Refusing to start: that would serve this account's " +
                            "messages with no authentication at all.",
                    );
                }

                // The config, read before anything logs in. A file it cannot use is
                // refused, not replaced by the defaults: they watch every thread, so
                // a server meant for one group would buffer every DM for its bots.
                const { config: loadedConfig, problem: configProblem } = readMCPConfig(opts.config);
                if (configProblem) {
                    failStart(`Refusing to start: ${configProblem}. Without it the defaults would watch every thread.`);
                }
                config = loadedConfig;

                const rawCert =
                    opts.cert !== undefined ? opts.cert : (process.env.ZALO_MCP_TLS_CERT ?? config?.tls?.cert);
                const rawKey = opts.key !== undefined ? opts.key : (process.env.ZALO_MCP_TLS_KEY ?? config?.tls?.key);
                tlsOptions = loadTlsOptions(rawCert, rawKey, Boolean(opts.http || config?.httpPort), failStart);
            }

            // Select account first so --status, --stop, and --daemon can use
            // standard CLI output before redirecting console.log for stdio MCP.
            let activeAcc;
            try {
                const requestedAccount =
                    opts.account ?? program.opts().account ?? (process.env.ZALO_ACCOUNT?.trim() || undefined);
                activeAcc = selectDaemonAccount(requestedAccount);
            } catch (e) {
                if (isDaemonCli) {
                    error(`Account selection failed: ${e.message}`);
                } else {
                    console.error("[mcp] Account selection failed:", e.message);
                }
                process.exit(1);
            }
            const accountDir = getAccountDir(activeAcc.ownId);

            if (opts.status) {
                const status = getDaemonStatus(accountDir);
                // What the daemon says about itself; an older daemon has the channel but not the route.
                const reported = status.running ? await statusViaDaemon(accountDir) : null;
                const health = reported?.ok ? reported.health : null;
                output({ accountId: activeAcc.ownId, ...status, health }, jsonMode, () => {
                    if (status.running) {
                        success(
                            `Daemon running for account ${activeAcc.ownId} (PID ${status.pid}${status.channelPort ? `, channel 127.0.0.1:${status.channelPort}` : ""})`,
                        );
                        info(`Log file: ${status.logPath}`);
                        if (health) for (const line of describeHealth(health)) info(line);
                        else
                            info("Health: not reported (this daemon predates the health route; restart it to see it).");
                    } else {
                        info(`No daemon running for account ${activeAcc.ownId}`);
                        info(`Log file: ${status.logPath}`);
                    }
                });
                return;
            }

            if (opts.stop) {
                const res = await stopDaemon(accountDir);
                output({ accountId: activeAcc.ownId, ...res }, jsonMode, () => {
                    if (res.stopped) {
                        success(
                            `Stopped daemon for account ${activeAcc.ownId} (PID ${res.pid}${res.graceful ? "" : ", forced"})`,
                        );
                    } else {
                        info(`No daemon running for account ${activeAcc.ownId}`);
                    }
                });
                return;
            }

            // Levels and rotation of the log, now that the account is known (src/core/log-sink.js).
            const logging = configureLogging({
                ownId: activeAcc.ownId,
                levelFlag: opts.logLevel?.trim().toLowerCase() || null,
                // The process that launches a background daemon talks to the user; only the daemon's own output is a log.
                filterStderr: !(opts.daemon && !process.env.ZALO_DAEMON_CHILD),
            });
            if (!process.env.ZALO_DAEMON_CHILD) for (const w of logging.warnings) console.error(`[mcp] [logging] ${w}`);

            // Merge per-account config (`config.accounts[ownId]` and `<accountDir>/mcp-config.json`)
            const { config: accountConfig, problem: accountProblem } = resolveAccountMCPConfig(config, {
                accountId: activeAcc.ownId,
                accountDir,
                explicitConfigPath: opts.config,
            });
            if (accountProblem) {
                failStart(`Refusing to start: ${accountProblem}.`);
            }
            config = accountConfig;

            const effectiveHttpPort =
                opts.http ?? envForAccount("ZALO_MCP_HTTP_PORT", activeAcc.ownId) ?? config?.httpPort ?? null;

            // On-demand presence (src/core/daemon-presence.js): stdio MCP is always-on, --http follows the settings.
            // On-demand without the self-heal would lose what arrives while parked, so that pair is refused here,
            // before anything logs in (and before a background daemon is spawned).
            const presenceRole = presenceTransport({ command: "mcp", http: Boolean(effectiveHttpPort) });
            const presenceCheck = resolveDaemonPresence({
                config,
                ownId: activeAcc.ownId,
                transport: presenceRole,
                selfHeal: opts.selfHeal !== false,
            });
            if (presenceCheck.problem) failStart(`Refusing to start: ${presenceCheck.problem}`);

            // One public address for the MCP endpoint, the OAuth issuer and every link this server hands out
            // (src/core/deploy-policy.js); --issuer-url, ZALO_MCP_ISSUER_URL and oauth.issuerUrl are its 2.x names.
            // Only the HTTP transport uses it; a value that cannot be used is refused here, before a daemon is spawned.
            const publicUrl = effectiveHttpPort
                ? resolvePublicUrl({
                      flag: opts.publicUrl,
                      issuerFlag: opts.issuerUrl,
                      config,
                      accountId: activeAcc.ownId,
                  })
                : { publicUrl: null, source: "default", error: null };
            if (publicUrl.error) failStart(`Refusing to start: ${publicUrl.error}.`);
            // OAuth (src/mcp/mcp-oauth.js): checked here, before a daemon is spawned, so a server that would infer its
            // issuer from a request's Host header off loopback (or has nothing to sign tokens with) never starts.
            if (effectiveHttpPort) {
                const resolved = resolveOAuthOptions({
                    opts,
                    config,
                    accountId: activeAcc.ownId,
                    publicUrl: publicUrl.publicUrl,
                });
                const check = oauthStartCheck({
                    oauth: resolved.oauth,
                    authToken: resolved.authToken,
                    host: opts.host || envForAccount("ZALO_MCP_HOST", activeAcc.ownId) || config?.host || "127.0.0.1",
                    publicUrl: publicUrl.publicUrl,
                });
                if (check.problem) failStart(`Refusing to start: ${check.problem}.`);
                const peers = localPeerList(resolveLocalPeers({ config, accountId: activeAcc.ownId }));
                // Not used then: the server refuses more, never less.
                if (peers.problem) console.error(`[mcp] WARNING: ${peers.problem}; localPeers is not used`);
                for (const name of missingAdapters(peers.peers)) {
                    console.error(
                        `[mcp] WARNING: localPeers names the adapter "${name}", which is not on this machine`,
                    );
                }
            }

            if (!tlsOptions) {
                const acctCert = envForAccount("ZALO_MCP_TLS_CERT", activeAcc.ownId) ?? config?.tls?.cert;
                const acctKey = envForAccount("ZALO_MCP_TLS_KEY", activeAcc.ownId) ?? config?.tls?.key;
                tlsOptions = loadTlsOptions(acctCert, acctKey, Boolean(effectiveHttpPort), failStart);
            }

            if (opts.daemon && !process.env.ZALO_DAEMON_CHILD) {
                if (!effectiveHttpPort) {
                    error(
                        "`mcp start --daemon` requires `--http <port>` (stdio transport cannot run detached in the background).",
                    );
                    process.exit(1);
                }
                const port = Number(effectiveHttpPort);
                if (!Number.isInteger(port) || port < 1 || port > 65535) {
                    error(`Invalid port: ${effectiveHttpPort}. Must be 1-65535.`);
                    process.exit(1);
                }
                const spawned = await spawnDaemonProcess({ accountDir, args: process.argv.slice(1) });
                if (!spawned.ok) {
                    if (spawned.alreadyRunning) {
                        error(
                            `Another listener (listen daemon or MCP server) is already running for account ${activeAcc.ownId} (PID ${spawned.pid}).`,
                        );
                        info("Stop it first with: zalo-agent mcp start --stop");
                    } else {
                        error(`Failed to start background MCP server: ${spawned.error}`);
                        info(`Log file: ${spawned.logPath}`);
                    }
                    process.exit(1);
                }
                const scheme = tlsOptions ? "HTTPS" : "HTTP";
                output(
                    {
                        accountId: activeAcc.ownId,
                        pid: spawned.pid,
                        httpPort: port,
                        https: Boolean(tlsOptions),
                        channelPort: spawned.channelPort,
                        logPath: spawned.logPath,
                    },
                    jsonMode,
                    () => {
                        success(
                            `MCP server started in background for account ${activeAcc.ownId} (PID ${spawned.pid}, ${scheme} port ${port})`,
                        );
                        info(`Log file: ${spawned.logPath}`);
                        info("Stop with: zalo-agent mcp start --stop");
                    },
                );
                return;
            }

            // Safety net: redirect ALL console.log to stderr for the entire MCP process.
            // Stdout is the MCP JSON-RPC transport — any non-JSON output corrupts the stream.
            // This catches rogue prints from dependencies (chalk, etc.) that we can't control.
            console.log = (...args) => console.error(...args);

            // This server now opens the account's WebSocket *and* writes to
            // zalo.db, which is exactly what the `listen` daemon does. Zalo
            // allows one web session per account and the cache allows one
            // writer, so the lock that used to guard only `listen` has to guard
            // this too — previously both could start, and Zalo silently killed
            // one of the two sockets.
            // Leased mode (a pool engine, src/core/fleet-lease.js): only with this engine's lease of the account, and
            // before the lock: a lock another engine holds in the shared folder looks stale from here.
            // Stopped on purpose (src/core/stop-hold.js): a unit's start (a reboot, Restart=always) does not undo it.
            if (exitIfStopHeld({ ownId: activeAcc.ownId, accountDir, log: (m) => console.error(`[mcp] ${m}`) })) return;
            const daemonLease = startDaemonLease({
                ownId: activeAcc.ownId,
                accountDir,
                log: (m) => console.error(`[mcp] ${m}`),
            });
            // With the lease held, a lock another machine left in the shared folder is replaced: that machine's daemon
            // stops on the newer lease fence (src/core/lock.js).
            if (!acquireLock(accountDir, { takeRemote: Boolean(daemonLease) })) {
                console.error(
                    `[mcp] Another listener (listen daemon or MCP server) is already running for account ${activeAcc.ownId}.`,
                );
                console.error("[mcp] Stop it first — Zalo permits one web session per account.");
                process.exit(1);
            }
            let lockHeld = true;
            // Torn down with the lock, and from the same single place, so no
            // exit path can leave a channel descriptor pointing at a dead port.
            let channel = null;
            const dropLock = () => {
                if (!lockHeld) return;
                lockHeld = false;
                try {
                    channel?.stop();
                } catch (e) {
                    console.error(`[mcp] Failed to close upload channel: ${e.message}`);
                }
                try {
                    releaseLock(accountDir);
                } catch (e) {
                    console.error(`[mcp] Failed to release lock: ${e.message}`);
                }
            };
            daemonLease?.onRelease(dropLock);

            // Spread a fleet's start-up: a random delay and a cap on daemons logging in at once
            // (ZALO_START_JITTER, ZALO_LOGIN_SLOTS; src/core/startup-gate.js). Both off by default.
            const startup = resolveStartupSettings({ env: process.env, ownId: activeAcc.ownId });
            for (const w of startup.warnings) console.error(`[mcp] ${w}`);
            const gate = createStartupGate({
                configDir: CONFIG_DIR,
                ownId: activeAcc.ownId,
                settings: startup,
                log: (m) => console.error(`[mcp] ${m}`),
            });
            // The cache first, and before the login: a start that has to wait for a database another process holds (a
            // backup), or that gives up, does not sign in to Zalo again and again. A new account's is made after it.
            try {
                const file = join(accountDir, "zalo.db");
                if (existsSync(file)) await initDbWhenFree(file, { log: (l) => console.error(`[mcp] ${l}`) });
            } catch (e) {
                dropLock();
                console.error(`[mcp] Failed to initialize local DB: ${e.message}`);
                process.exit(1);
            }
            // Kicked, yielded or signed out when its daemon last ran, and not taken back since (owner, 2026-12-09): this
            // start (a rebuild, a crash, a reboot) logs in to nothing and opens no Zalo connection; the daemon serves
            // its port, its status and its Zalo Bots (notice-only) until an explicit take-back (src/core/kick-marker.js).
            let heldStart = heldAtStart(accountDir);
            // Null-safe for the start-up reads that run without a session when held.
            const apiOrNull = () => {
                try {
                    return getApi();
                } catch {
                    return null;
                }
            };
            if (heldStart) {
                const why = {
                    kicked: "Another session took this account",
                    locked: `Zalo locked or restricted this Zalo account (code ${heldStart.code ?? "?"})`,
                    client_check_required: "Zalo refused a sign-in while it asks for a check this client cannot pass",
                }[heldStart.state];
                console.error(
                    `[mcp] ${why ?? "Zalo refused this account's saved login"} ` +
                        "when its daemon last ran: starting with no Zalo connection (its Zalo Bots answer with a notice). " +
                        "Take it back with the fleet controller's start, `fleet restart --take-back`, or ZALO_TAKE_BACK=1.",
                );
            } else {
                await gate.enter();
                try {
                    await loginDaemonAccount(activeAcc);
                } catch (e) {
                    gate.leave();
                    const lockedCode = accountLockedCode(e);
                    if (lockedCode !== null) {
                        // Zalo locked or restricted the Zalo account itself (UI-22's user side): no login fixes it, so
                        // stay up held off Zalo (`locked`, requests refused ACCOUNT_LOCKED) and leave the marker so a
                        // restart stays held until a person acts. "account locked by Zalo" is what the fleet reads.
                        console.error(
                            `[mcp] Pinned account login failed: account locked by Zalo (code ${lockedCode}): ${e.message}`,
                        );
                        writeLockedMarker(revokedFile(accountDir), { code: lockedCode });
                        heldStart = { state: "locked", at: Date.now(), code: lockedCode };
                        console.error(
                            "[mcp] Zalo locked or restricted this Zalo account: starting with no Zalo connection. Its " +
                                "owner contacts Zalo support, then adds the account again by QR.",
                        );
                    } else if (isClientCheckRefusal(e)) {
                        // Refused while Zalo asks for a check this client cannot pass: one try, then stay up held off
                        // Zalo (`client-check-required`), the login and the device kept, until a take-back.
                        console.error("[mcp] Pinned account login failed:", e.message);
                        const code = errorCodeOf(e) ?? null;
                        writeClientCheckMarker(revokedFile(accountDir), { code });
                        heldStart = { state: "client_check_required", at: Date.now(), code };
                    } else if (isStartLoginRefused(e)) {
                        // Zalo refused the saved login at start: the user's issue (a new QR login), not a fault. As
                        // when Zalo refuses it in a running daemon: stay up signed out, serving the port, the status
                        // and the Zalo Bots (notice-only), and leave the revoked marker so a restart stays signed out.
                        // Exiting 1 made the unit restart it forever with its port closed.
                        console.error("[mcp] Pinned account login failed:", e.message);
                        writeRevokedMarker(revokedFile(accountDir));
                        heldStart = { state: "signed_out", at: Date.now() };
                        console.error(
                            "[mcp] Zalo refused this account's saved login: starting with no Zalo connection (its Zalo " +
                                "Bots answer with a notice). Add the account again by QR.",
                        );
                    } else {
                        console.error("[mcp] Pinned account login failed:", e.message);
                        dropLock();
                        process.exit(1);
                    }
                }
            }
            try {
                // Another process that holds the database (a backup) does not stop this loop.
                initDb(join(accountDir, "zalo.db"));
                limitBusyWaits();
                console.error(`[mcp] Local cache: ${join(accountDir, "zalo.db")}`);
                // The search index is built beside the daemon, never inline in a search (src/core/search-index.js).
                startSearchIndexBuilder({ log: (l) => console.error(`[mcp] ${l}`) });
                // Media a 2.x install downloaded is sealed in the background, a batch at a time (media-store.js).
                startMediaMigration(activeAcc.ownId, { log: (l) => console.error(`[mcp] ${l}`) });
            } catch (e) {
                gate.leave();
                dropLock();
                console.error(`[mcp] Failed to initialize local DB: ${e.message}`);
                process.exit(1);
            }

            // The account's storage usage, kept in memory (src/core/storage-quota.js createUsageCache): the admin API's
            // usage route, zalo_profile `usage`, `account status`, the room check before downloads and the quota pass
            // read it at once; its folders are walked with async calls in the background, never on this event loop.
            const usageCache = startUsageCache({
                ownId: activeAcc.ownId,
                mediaRoot: MEDIA_DIR || config.media?.downloadDir || null,
                dbBytes: () => dbUsedBytes(),
                log: (l) => console.error(`[mcp] ${l}`),
            });
            const usageNow = createUsageAnswer({
                ownId: activeAcc.ownId,
                mediaRoot: MEDIA_DIR || config.media?.downloadDir || null,
                config,
            });

            // The runtime policy (src/core/policy-store.js): read now, watched for file drops, changed live by the admin
            // API and `policy set`. A policy file that cannot be used stops the start: it is never replaced by defaults.
            let onPolicyChanged = () => {};
            let policyRuntime;
            try {
                policyRuntime = startPolicyRuntime({
                    ownId: activeAcc.ownId,
                    onChange: (changed) => onPolicyChanged(changed),
                    log: (l) => console.error(`[mcp] ${l}`),
                });
                console.error(`[mcp] Runtime policy: ${policyRuntime.describe()}`);
            } catch (e) {
                gate.leave();
                dropLock();
                console.error(`[mcp] The runtime policy cannot be used: ${e.message}`);
                process.exit(1);
            }

            console.error("[mcp] Config loaded:", JSON.stringify(config.limits));

            // Build buffer + filter from config
            const maxAge = parseDuration(config.limits?.bufferMaxAge ?? "2h");
            const maxSize = config.limits?.bufferMaxSize ?? 500;
            const buffer = MessageBuffer.forSession(maxSize, maxAge);
            // The agents' own zalo_send_message calls, so their echo in My Documents is never handed back to them
            // (src/mcp/self-messages.js); every server this daemon builds shares the one buffer, so it lives on it.
            buffer.agentSends = createAgentSends();
            // The client ids this daemon's session gives its own sends, and those another process of the engine on
            // this machine reports (`/routing` `ownSent`): the own-message flag (`sentFrom`). Sealed in the account
            // folder, so a catch-up after a restart still knows the engine's own messages.
            buffer.engineIds = createEngineIds({ accountDir, log: (line) => console.error(line) });
            // The agents of the account (src/mcp/agents.js): each one's presence, written for the console, and which
            // agent sent which message (sealed in the account folder).
            buffer.agentPresence = createAgentPresence({ file: join(accountDir, PRESENCE_FILE) });
            buffer.sentBy = createSentByStore(accountDir);
            const filter = new ThreadFilter(config);

            // The owner's aliases, which every reply, buffer line and webhook names people by: kept in the account's
            // db, reread on an `alias` control and every 7 days (src/core/contact-names.js); the name cache's
            // init below is the read at start. Same in `listen`.
            // A chat client hears of a name once the store has it: told from `clientEvents` below, when it is there.
            let tellNames = () => {};
            const daemonAliases = startDaemonAliases({
                getApi,
                log: (line) => console.error(`[mcp] ${line}`),
                onOwnProfile: (profile) => updateAccountProfile(activeAcc.ownId, profile),
                onChanged: (what) => tellNames(what),
                onRetitled: (titles) => {
                    for (const [id, name] of titles) nameCache.set(id, { name, type: "dm" });
                },
            });
            // Build thread name cache (groups + friends → in-memory index)
            const nameCache = new ThreadNameCache();
            try {
                await nameCache.init(getApi(), { ownId: activeAcc.ownId });
            } catch (e) {
                console.error("[mcp] Thread name cache init failed (non-fatal):", e.message);
            }
            // Senders and 1-1 conversations a restore could not name (Zalo was limiting lookups): filled in from here,
            // not only by the next restore (src/core/sync-v2/deferred-names.js).
            startDeferredNames({
                getApi,
                accountDir: getAccountDir(activeAcc.ownId),
                log: (line) => console.error(`[mcp] ${line}`),
                onMoved: (moved) => {
                    for (const [id, name] of moved) if (name) nameCache.set(id, { name, type: "dm" });
                },
            });
            // The account's hidden chats (src/core/hidden-chats.js), read once now and kept current from the 601
            // `hidden_chat` controls below; the deployment's hiddenChats policy decides what agents see of them.
            const hidden = hiddenChatsFor(activeAcc.ownId, { stateDir: accountDir });
            await hidden.ensure(apiOrNull());
            let hiddenPolicy = resolveHiddenChats({ config, accountId: activeAcc.ownId });
            console.error(
                `[mcp] Hidden chats: ${hiddenPolicy.mode} (${hiddenPolicy.source})` +
                    (hidden.known ? `, ${hidden.ids.size} hidden` : ", the hidden list could not be read yet"),
            );
            /** An event list as the policy shows it: hidden ones left out, or contentless. */
            const hiddenEvents = (list) =>
                list
                    .map((m) =>
                        hiddenEventView(m, hidden, hiddenPolicy.mode, {
                            name: m?.type === "undo" ? "undo" : "message",
                        }),
                    )
                    .filter(Boolean);
            // The one-time secure input page (src/core/secure-page.js): this process's account, and, over --http,
            // the public address a person's browser reaches it at.
            const securePage = getSecurePage().configure({
                accountId: activeAcc.ownId,
                // The pages say which account they are for: its name and id, nothing else.
                accountName: () => getAccount(activeAcc.ownId)?.name ?? "",
            });
            // The QR login page, served on the HTTP port when a login runs in this process (src/utils/qr-http-server.js).
            const qrPage = getQrPage();
            // Renewing the saved login before it ends (src/core/session-renew.js): over --http with a publicUrl, a
            // one-time QR login link on this port, within session.renew.daysBefore days of the end; its new login is
            // saved and this daemon switches to it in place (renewSession, below).
            const renewSettings = () => resolveRenewSettings({ config, accountId: activeAcc.ownId });
            for (const w of renewSettings().warnings) console.error(`[mcp] ${w}`);
            const renewal = createSessionRenewal({
                ownId: activeAcc.ownId,
                accountDir,
                publicUrl: effectiveHttpPort ? publicUrl.publicUrl : null,
                settings: renewSettings,
                // The page says which account it renews: its name and id, nothing else.
                accountLabel: () => {
                    const name = getAccount(activeAcc.ownId)?.name;
                    return name && name !== activeAcc.ownId ? `${name} (${activeAcc.ownId})` : activeAcc.ownId;
                },
                login: ({ onEvent }) =>
                    renewLoginWithQR({ ownId: activeAcc.ownId, proxy: activeAcc.proxy || null, onEvent }),
                onRenewed: ({ creds }) => renewSession(creds),
                // The phone scanned: from now the current session's kick is the new login's (renewedApi, below).
                onConfirming: () => {
                    renewedApi = null;
                },
                log: (line) => console.error(`[mcp] ${line}`),
            });
            // Media links (src/core/media-deliver.js): the policy they are issued under. Over --http they are served
            // on its port and point at publicUrl (below); under stdio a 127.0.0.1 listener serves them on first use.
            let mediaPolicy = resolveMediaDelivery({ config, accountId: activeAcc.ownId });
            let mediaAuth = resolveMediaLinkAuth({
                config,
                accountId: activeAcc.ownId,
                publicUrl: effectiveHttpPort ? publicUrl.publicUrl : null,
            });
            const trustedProxies = resolveTrustedProxies({ config, accountId: activeAcc.ownId });
            const mediaLinks = getMediaLinks().configure({
                linkAuth: effectiveHttpPort ? mediaAuth.linkAuth : "capability",
                maxClients: mediaAuth.maxClients,
                clientTtlMs: mediaAuth.clientTtlMs,
                ttlMs: mediaPolicy.linkTtlMs,
                rateLimit: mediaPolicy.linkRateLimit,
                trustedProxies,
                log: (line) => console.error(line),
            });
            // A chat hidden while its links are out: they stop working at once (unless the policy shows hidden chats).
            hidden.onChange((set) => {
                // An export made before a chat was hidden holds it unmarked: its download stops (data-export.js).
                const exports = mediaLinks.revokeWhere(
                    (l) => l.kind === "export" && [...set.ids].some((id) => !l.hiddenAtExport?.has(id)),
                    "a chat was hidden after the export was made",
                );
                if (exports) console.error(`[mcp] ${exports} export link(s) revoked: a chat was hidden since`);
                if (hiddenPolicy.mode === "include") return;
                const n = mediaLinks.revokeWhere(
                    (l) => l.threadId !== null && set.isHidden(l.threadId),
                    "its chat was hidden",
                );
                if (n) console.error(`[mcp] ${n} media link(s) revoked: their chat was hidden`);
            });
            // Decrypted copies a CLI command or a crash left behind expire on time while this daemon runs.
            startTempfileSweeper({ ttlMs: mediaPolicy.tempfileTtlMs, accountId: activeAcc.ownId });
            // The upload store (src/core/upload-store.js): files past uploads.ttl, and scratch a crash left, go; a sent
            // upload goes once its message is recorded (src/core/upload-consume.js).
            startUploadSweeper(accountDir, {
                reap: {
                    isRecorded: sentMessageRecorded(activeAcc.ownId),
                    recordWaitMs: () => resolveUploads({ config, accountId: activeAcc.ownId }).recordWaitMs,
                },
            });
            // The account's Zalo file limit (src/core/zalo-file-limit.js), read from the session's settings, and its
            // zCloud plan for the report (a read Zalo makes at start; a failure leaves the tier unknown).
            if (!heldStart) {
                readAccountFileLimit(getApi(), accountDir);
                getCloudUsage(getApi())
                    .then((u) => readAccountFileLimit(getApi(), accountDir, { plan: u?.plan ?? null }))
                    .catch(() => {});
                // Logged in and the friend and group lists are loaded: the heavy part of start-up is over.
                gate.leave();
            }

            // One stage at a time on this socket, shared by the sync routes, the
            // self-heal catch-up and the tools' own history fetch. Created before
            // the server so the tools can hold it too.
            const onSelfName = (name) => updateAccountName(activeAcc.ownId, name);
            const stageLock = createStageLock();
            // What daemon.log learns beyond one-line events: every stage's progress (the restore used to
            // report only to the caller), the event loop's stalls (a blocked loop cannot answer the socket's
            // pings, and a bare close 1006 says nothing else), and what Zalo said when a lookup was refused.
            const daemonLog = (m) => console.error(`[mcp] ${m}`);
            const loopMonitor = startEventLoopMonitor({
                log: daemonLog,
                context: () => {
                    const held = stageLock.current();
                    return held ? `the ${held.stage} stage was running` : "";
                },
            });
            const socketContext = createSocketContext({ lock: stageLock, monitor: loopMonitor });
            setUserInfoLogger(daemonLog);
            // The login's steps and the zCloud key (src/core/after-login.js), attached below on the socket tap; the
            // `cloud-key` stage (`cloud key setup` beside this daemon) runs its key step.
            let afterLogin = null;
            const syncRunners = createSyncRunners({
                getApi,
                cloudKey: (params) => {
                    if (!afterLogin) throw new Error("this daemon is not ready to request the zCloud key yet");
                    return afterLogin.cloudKeyStage(params);
                },
                accountName: activeAcc.ownId,
                log: daemonLog,
                monitor: loopMonitor,
                onSelfName,
                onMessagesRestored: () => {
                    for (const [tid, info] of getThreadNames()) {
                        if (info?.name) {
                            nameCache.set(tid, { name: info.name, type: info.type === "group" ? "group" : "dm" });
                        }
                    }
                },
            });
            // The media and board stages run in this server too (src/mcp/sync-stages.js), under the same lock.
            const stageRunners = createMcpStageRunners({
                getApi,
                accountDir,
                mediaRoot: MEDIA_DIR || config.media?.downloadDir || undefined,
                log: daemonLog,
            });
            // The jobs are kept in the account folder, so a result outlives a restart (src/mcp/sync-jobs.js).
            const syncJobs = createSyncJobs({
                runners: { ...syncRunners, ...stageRunners },
                lock: stageLock,
                file: join(accountDir, SYNC_JOBS_FILE),
            });
            syncJobs.onSelfName = onSelfName;

            // What the tools and the notifier call. Not getApi()'s object:
            // a re-login after a dropped connection replaces it, and they
            // would keep the dead one (src/core/live-api.js).
            const sessionApi = liveApi(getApi, {
                unavailable:
                    "The Zalo session is logging in again after a dropped connection; try again in a few seconds.",
            });

            // On-demand presence (src/core/daemon-presence.js), built below once the socket's parts exist. The tools,
            // /events/wait and the CRM leases reach it through these doors, which the servers take now.
            let daemonPresence = null;
            const presenceDoor = {
                admit: (o) =>
                    daemonPresence ? daemonPresence.admit(o) : Promise.resolve({ release: () => {}, warming: null }),
                serve: (p) =>
                    daemonPresence
                        ? daemonPresence.serve(p)
                        : Promise.reject(new Error("presence is not running yet; try again in a moment")),
            };
            const leaseDoor = {
                handle: (req, res) =>
                    daemonPresence
                        ? daemonPresence.leaseRoutes.handle(req, res)
                        : res.status(503).json({ error: "the server is starting; try again in a moment" }),
            };

            // Start MCP server — stdio (default) or HTTP/HTTPS
            // What this daemon can say about itself: /health, /ready, /status and /metrics over HTTP, and
            // `mcp start --status` over the loopback channel (src/core/daemon-health.js). The sources that do not
            // exist yet (the webhook outbox, below) are plugged in as they are built.
            const health = createDaemonHealth({ kind: "mcp", accountId: activeAcc.ownId, version: PKG_VERSION });
            health.setSource("buffer", () => {
                const stats = buffer.getStats();
                return { threads: stats.length, messages: stats.reduce((n, t) => n + t.total, 0) };
            });
            // Planned idle windows (on-demand presence) are not worth a warning; everything else is.
            health.setSource("gaps", () => alarmingGapCount(getPendingSyncGaps()));
            health.setSource("stage", () => stageLock.current());
            // The saved login's end, and an open renewal link (never its address): `fleet status` shows it.
            health.setSource("session", () => {
                const expiry = sessionExpiryFor(activeAcc.ownId);
                const open = renewal.status();
                return expiry && open ? { ...expiry, renewal: open } : expiry;
            });
            health.setSource("presence", () => daemonPresence?.snapshot() ?? null);
            health.setSource("loginNotices", () => loginNotices.active());
            // What was recorded about Zalo's sign-in check (src/core/client-check.js).
            health.setSource("clientCheck", () => clientCheckRecord(activeAcc.ownId));
            const sessionLine = describeSessionExpiry(sessionExpiryFor(activeAcc.ownId));
            if (sessionLine) console.error(`[mcp] ${sessionLine}`);

            let httpServer = null;
            try {
                if (effectiveHttpPort) {
                    const port = Number(effectiveHttpPort);
                    if (!Number.isInteger(port) || port < 1 || port > 65535) {
                        dropLock();
                        console.error(`[mcp] Invalid port: ${effectiveHttpPort}. Must be 1-65535.`);
                        process.exit(1);
                    }
                    const host =
                        opts.host || envForAccount("ZALO_MCP_HOST", activeAcc.ownId) || config?.host || "127.0.0.1";
                    // The admin API (src/core/admin-api.js): its own credential, never the agent's.
                    const adminCreds = resolveAdminCredentials({ config, accountId: activeAcc.ownId });
                    for (const p of adminCreds.problems) console.error(`[mcp] WARNING: ${p}`);
                    let adminCa = null;
                    if (adminCreds.clientCaFile) {
                        if (!tlsOptions) {
                            console.error("[mcp] WARNING: admin.clientCa needs --cert and --key (HTTPS); mTLS is off");
                        } else {
                            try {
                                adminCa = readFileSync(adminCreds.clientCaFile);
                            } catch (e) {
                                dropLock();
                                console.error(
                                    `[mcp] Refusing to start: cannot read admin.clientCa ${adminCreds.clientCaFile} (${e.code || e.message}).`,
                                );
                                process.exit(1);
                            }
                        }
                    }
                    // "Export my data" (src/core/data-export.js): jobs, the hidden-chat grant, the download links.
                    const exportApi = createExportApi({
                        ownId: activeAcc.ownId,
                        accountDir,
                        dbFile: join(accountDir, "zalo.db"),
                        hidden,
                        getApi: () => getApi(),
                        securePage,
                        links: mediaLinks,
                        trustedProxies,
                        log: (l) => console.error(`[mcp] ${l}`),
                    });
                    const admin = createAdminApi({
                        ownId: activeAcc.ownId,
                        exportApi,
                        config,
                        hashes: adminCreds.hashes,
                        mtls: Boolean(adminCa),
                        publicUrl: publicUrl.publicUrl,
                        // From the usage cache: answered at once, `usage.measuredAt` / `usage.stale` say how old.
                        usage: async (o) => ({ accounts: [await usageNow(o)] }),
                        effectiveExtra: (id) => {
                            const st = describeStorage(id);
                            return { quota: st.quota, retention: st.retention };
                        },
                        // GET /zalo/admin/presence, POST /zalo/admin/presence/resume (after a yield).
                        presence: presenceDoor,
                        log: (l) => console.error(`[mcp] ${l}`),
                    });
                    if (admin.enabled())
                        console.error(
                            `[mcp] Admin API: on /zalo/admin${adminCreds.sources.length ? ` (${adminCreds.sources.join(", ")})` : ""}${adminCa ? ", mTLS" : ""}`,
                        );
                    const deps = {
                        // What each caller is told about itself on connect: its agent, the others (src/mcp/agents.js).
                        instructionsFor: (caller) => {
                            const routing = resolveRouting({ config, accountId: activeAcc.ownId });
                            return inboxInstructions(
                                resolveCaller(caller, routing),
                                routing,
                                buffer.bots?.botSlugs() ?? [],
                            );
                        },
                        admin,
                        api: sessionApi,
                        buffer,
                        filter,
                        config,
                        nameCache,
                        accountDir,
                        stageLock,
                        syncJobs,
                        health,
                        securePage,
                        // The process's own QR login page, and the renewal's link before it (both /zalo/qr/<token>).
                        qrPage: {
                            handle: async (req, res) =>
                                (await renewal.handle(req, res)) || (await qrPage.handle(req, res)),
                        },
                        hiddenEvents,
                        mediaLinks,
                        trustedProxies,
                        localPeers: localPeerList(resolveLocalPeers({ config, accountId: activeAcc.ownId })).peers,
                        presence: presenceDoor,
                        leases: leaseDoor,
                    };
                    // The static bearer token and OAuth (src/mcp/mcp-oauth.js): OAuth only with a configured client or
                    // dynamic registration; its approve page asks for the approver password (or the PIN).
                    const {
                        authToken,
                        oauth: oauthOptions,
                        warnings: oauthWarnings,
                    } = resolveOAuthOptions({
                        opts,
                        config,
                        accountId: activeAcc.ownId,
                        publicUrl: publicUrl.publicUrl,
                    });
                    const oauthCheck = oauthStartCheck({
                        oauth: oauthOptions,
                        authToken,
                        host,
                        publicUrl: publicUrl.publicUrl,
                    });
                    for (const w of [...oauthWarnings, ...oauthCheck.warnings]) console.error(`[mcp] WARNING: ${w}`);
                    const approvalSecret = resolveApproval({ config, accountId: activeAcc.ownId }).secret;
                    deps.oauthApprover = () =>
                        approverFor({
                            mode: approvalSecret === "pin" ? "pin" : "password",
                            throughAgent: true,
                            accountDir,
                            hidden: () => hidden,
                        });
                    const scheme = tlsOptions ? "HTTPS" : "HTTP";
                    httpServer = createHTTPServer(
                        registerTools,
                        deps,
                        port,
                        authToken,
                        host,
                        tlsOptions && adminCa ? { ...tlsOptions, ca: adminCa } : tlsOptions,
                        oauthOptions,
                    );
                    if (oauthCheck.enabled) {
                        console.error(
                            `[mcp] OAuth: on (${[
                                oauthOptions.clientSecret || oauthOptions.redirectUris.length
                                    ? "a configured client"
                                    : null,
                                oauthOptions.clients.length
                                    ? `${oauthOptions.clients.length} more in oauth.clients`
                                    : null,
                                oauthOptions.allowDynamicRegistration ? "dynamic registration" : null,
                            ]
                                .filter(Boolean)
                                .join(", ")}); each connection is approved with the ` +
                                `${approvalSecret === "pin" ? "hidden-chat PIN" : "confirmation password"}` +
                                (approvalSecret !== "pin" && !approverStatus(accountDir).set
                                    ? " (none is set: run `zalo-agent mcp approver set` before connecting an app)"
                                    : ""),
                        );
                    }
                    // The secure page (/zalo/secure/<token>) and the QR login page (/zalo/qr/<token>) are served on this
                    // port; their links use publicUrl (behind a reverse proxy or TLS) or else this server's own address,
                    // never a request's Host header.
                    const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
                    const localBaseUrl = `${tlsOptions ? "https" : "http"}://${localHost.includes(":") ? `[${localHost}]` : localHost}:${port}`;
                    securePage.configure({ publicUrl: publicUrl.publicUrl, localBaseUrl });
                    qrPage.configure({ publicUrl: publicUrl.publicUrl, localBaseUrl, mounted: true });
                    mediaLinks.configure({
                        publicUrl: publicUrl.publicUrl,
                        localBaseUrl,
                        bearerAvailable: Boolean(authToken || oauthCheck.enabled),
                    });
                    console.error(
                        `[mcp] Media links: ${mediaLinks.linkAuth} (${mediaAuth.source}), ${Math.round(mediaPolicy.linkTtlMs / 60_000)} min` +
                            (mediaLinks.linkAuth === "capability" && publicUrl.publicUrl
                                ? `, at most ${mediaAuth.maxClients} client address(es) per link`
                                : ""),
                    );
                    console.error(
                        `[mcp] Public address: ${publicUrl.publicUrl ? `${publicUrl.publicUrl} (${publicUrl.source})` : `none set: links use ${localBaseUrl} (set publicUrl behind a proxy)`}`,
                    );
                    console.error(`[mcp] ${scheme} server started on port ${port}`);
                    if (!authToken && !oauthCheck.enabled) {
                        console.error(
                            "[mcp] No --auth token: every program on this machine can read this account's messages and " +
                                "send as it. Other machines and web pages of other sites are refused, unless the account " +
                                "has API keys or OAuth. Behind a proxy or a tunnel, set a token. A container or a " +
                                "virtual machine of this machine that is refused: ZALO_MCP_LOCAL_PEERS.",
                        );
                    }
                } else {
                    await createMCPServer(
                        sessionApi,
                        buffer,
                        filter,
                        config,
                        nameCache,
                        accountDir,
                        stageLock,
                        syncJobs,
                        {
                            presence: presenceDoor,
                            instructionsFor: (caller) => {
                                const routing = resolveRouting({ config, accountId: activeAcc.ownId });
                                return inboxInstructions(
                                    resolveCaller(caller, routing),
                                    routing,
                                    buffer.bots?.botSlugs() ?? [],
                                );
                            },
                        },
                    );
                }
            } catch (e) {
                dropLock();
                console.error("[mcp] Failed to start MCP server:", e.message);
                process.exit(1);
            }

            // Setup notifier (sends to Zalo group when agent is offline)
            const notifier = new ZaloNotifier(sessionApi, config);
            const webhookUrl = resolveWebhookUrl({ accountId: activeAcc.ownId, flag: opts.webhook, config });
            const webhookSecret = resolveWebhookSecret({
                flag: opts.webhookSecret,
                env: envForAccount("ZALO_WEBHOOK_SECRET", activeAcc.ownId),
                config: config?.webhookSecret,
            });
            if (webhookSecret && !webhookUrl) {
                console.error("[mcp] A webhook secret is set but no webhook URL: nothing will be signed or sent.");
            }
            // Events are written to an on-disk outbox first and delivered from it, so a receiver
            // that is down or slow costs a backlog (mcp webhook status), not messages.
            let webhookDelivery = null;
            /** Start the delivery, or move a running one to the current receiver and settings (a live policy change). */
            const applyWebhook = (url) => {
                const delivery = resolveWebhookDelivery(activeAcc.ownId, config);
                for (const w of delivery.warnings) console.error(`[mcp] ${w}`);
                if (!url) {
                    if (webhookDelivery)
                        console.error("[mcp] Webhook disabled by the policy; queued events stay in the outbox");
                    webhookDelivery?.stop();
                    webhookDelivery = null;
                    return;
                }
                if (webhookDelivery) {
                    webhookDelivery.reconfigure({ url, batchSize: delivery.batchSize, maxAgeMs: delivery.maxAgeMs });
                    console.error(`[mcp] Webhook settings changed by the policy (${delivery.batchSize} per POST)`);
                    return;
                }
                webhookDelivery = startWebhookDelivery({
                    accountDir,
                    accountId: activeAcc.ownId,
                    url,
                    // Asked at every POST: a secret rotated through the admin API (src/core/webhook-secret.js) signs
                    // the next delivery.
                    secret: createWebhookSecretSource({
                        accountDir,
                        flag: opts.webhookSecret !== undefined ? webhookSecret : null,
                        fallback: webhookSecret,
                    }),
                    batchSize: delivery.batchSize,
                    maxAgeMs: delivery.maxAgeMs,
                    log: (line) => console.error(`[mcp] ${line}`),
                });
                console.error(
                    `[mcp] Webhook enabled: ${url}${webhookSecret ? " (signed)" : ""}, ` +
                        `durable outbox, ${delivery.batchSize === 1 ? "one event per POST" : `up to ${delivery.batchSize} events per POST`}`,
                );
            };
            if (webhookUrl) applyWebhook(webhookUrl);
            health.setSource("webhook", () => webhookDelivery?.status() ?? null);
            // `zalo_inbox` `resend`: the receiver, back after a long absence, asks for what expired meanwhile.
            buffer.resendExpired = () => webhookDelivery?.resendExpired() ?? null;
            // approval.deliver "webhook"/"both": a one-time page's link goes to the webhook as an `approval_requested`
            // event, signed and queued like the others, for a CRM's approval UI to show a person
            // (src/core/secure-page.js). No dedupe key: each request is its own event.
            securePage.configure({
                notify: webhookDelivery ? (payload) => webhookDelivery.enqueue(null, payload) : null,
            });
            warnApprovalPolicy({
                config,
                accountId: activeAcc.ownId,
                accountDir,
                hasWebhook: Boolean(webhookDelivery),
            });
            // Quotas and retention (src/core/storage-quota.js): this daemon holds daemon.lock, so it is the one process
            // that purges, on its timer (retention.purgeEvery) and for `db purge` over its channel. Over a limit,
            // caching goes on; the storage_quota events go to the webhook and, as system events, to the live buffer that
            // zalo_get_messages / zalo_wait_for_message read (not every MCP client is an agent: a person sees their usage).
            // group_gone (src/core/group-exit.js): to the log, the webhook and the live buffer, like storage_quota;
            // the thread-name cache drops a purged group and flags a kept one (zalo_search_threads).
            // conversation_gone (src/core/conversation-gone.js): a conversation deleted, a group disbanded, left or
            // removed from, ids only, for the consumers: the webhook (the same signed receiver as the messages) and
            // the live buffer (zalo_get_messages / zalo_wait_for_message).
            setConversationGoneSink(
                daemonConversationGoneSink({
                    accountId: activeAcc.ownId,
                    // Read at each event: the delivery is set up (or turned off) apart from this.
                    webhook: { enqueue: (key, payload) => webhookDelivery?.enqueue(key, payload) },
                    buffer,
                    // A hidden chat's is left out unless the policy shows hidden chats (an id is all it would carry).
                    isHidden: (id) => hiddenPolicy.mode !== "include" && hidden.isHidden(id),
                    log: (l) => console.error(`[mcp] ${l}`),
                }),
            );
            setGroupGoneSink((event) => {
                console.error(`[mcp] ${describeGroupGone(event)}`);
                webhookDelivery?.enqueue(null, event);
                buffer.pushSystem(groupGoneSystemEvent(event));
                if (event.mode === "keep") {
                    nameCache?.set?.(event.threadId, { gone: true, leftAt: event.leftAt, goneReason: event.reason });
                } else nameCache?.drop?.(event.threadId);
            });
            // The config this server started with, read again before anything is deleted.
            const storageConfigProblem = () => {
                const base = readMCPConfig(opts.config);
                const own = { accountId: activeAcc.ownId, accountDir, explicitConfigPath: opts.config };
                return base.problem ?? resolveAccountMCPConfig(base.config, own).problem;
            };
            const storageJobs = startStorageJobs({
                ownId: activeAcc.ownId,
                configProblem: storageConfigProblem,
                mediaRoot: MEDIA_DIR || config.media?.downloadDir || null,
                emit: (event) => {
                    console.error(`[mcp] ${describeQuotaEvent(event)}`);
                    webhookDelivery?.enqueue(null, event);
                    buffer.pushSystem(quotaSystemEvent(event));
                },
                log: (l) => console.error(`[mcp] ${l}`),
                purgeOutboxDead: (cutoff) => purgeDeadDeliveries(accountDir, cutoff),
                usageCache,
            });
            // `db purge-media` (src/core/media-purge.js): never beside a quota pass.
            const mediaPurge = createMediaPurgeRunner({
                ownId: activeAcc.ownId,
                configProblem: storageConfigProblem,
                usageCache,
                exclusive: storageJobs.exclusive,
                log: (l) => console.error(`[mcp] ${l}`),
            });
            // "Manage photos and files" (src/core/media-cleanup.js): what an earlier process left goes on now.
            const mediaCleanup = createMediaCleanup({
                ownId: activeAcc.ownId,
                configProblem: storageConfigProblem,
                mediaRoot: MEDIA_DIR || config.media?.downloadDir || null,
                usageCache,
                exclusive: storageJobs.exclusive,
                log: (l) => console.error(`[mcp] ${l}`),
            });
            mediaCleanup.resume();
            // account_state (src/core/account-state.js): one word per change, to the webhook, the live buffer and
            // /status, the same as `listen`; detail.presence is the mode presence runs in.
            // A park and its wake stay out of the buffer a wait reads (createBufferStateFilter says why).
            const intoBuffer = createBufferStateFilter();
            const accountState = createAccountStateTracker({
                accountId: activeAcc.ownId,
                emit: (event) => {
                    console.error(`[mcp] ${describeAccountState(event)}`);
                    webhookDelivery?.enqueue(null, event);
                    if (intoBuffer(event)) buffer.pushSystem(accountStateSystemEvent(event));
                    // The account's Zalo Bots run only while its login is healthy (src/core/zbot/channel.js).
                    buffer.bots?.noteAccountState(event.state);
                },
                detail: () => daemonPresence?.detail() ?? { presence: presenceCheck.settings.mode },
            });
            health.setSource("accountState", () => accountState.current());
            // session_expiring (src/core/session-notice.js): the saved login ends by itself; once per threshold (14, 7,
            // 3, 1 days, ended) to the log, the webhook and the live buffer, the same as `listen`.
            // With an open renewal link the event carries it (renewUrl, renewExpiresAt), and a new link sends one more;
            // the log line never has the link.
            const emitSessionExpiring = (event) => {
                console.error(`[mcp] ${describeSessionExpiring(event)}`);
                webhookDelivery?.enqueue(null, event);
                buffer.pushSystem(sessionExpiringSystemEvent(event));
            };
            const sessionWatch = startSessionExpiryWatch({
                ownId: activeAcc.ownId,
                accountDir,
                emit: emitSessionExpiring,
                renewal,
            });
            // login_notice (src/core/login-notice.js): Zalo's sign-in check was turned on, this device was removed, or the
            // account's phone changed; once each to the log, the webhook and the live buffer, the same as `listen`.
            // Never a sign-out.
            const loginNotices = createLoginNotices({
                accountId: activeAcc.ownId,
                loadIdentity: () => createTrustStore(getAccountDir).load(activeAcc.ownId),
                emit: (event) => {
                    console.error(`[mcp] ${describeLoginNotice(event)}`);
                    webhookDelivery?.enqueue(null, event);
                    buffer.pushSystem(loginNoticeSystemEvent(event));
                },
            });
            // A policy change (admin API, `policy set`, a file drop) counts from the next tool call: the per-call readers
            // (confirm mode, approval, delivery modes) read the live policy themselves; what was set up at start is set
            // up again here.
            onPolicyChanged = (changed) => {
                const id = activeAcc.ownId;
                console.error(`[mcp] Policy changed: ${changed.join(", ")}`);
                // session.renew.*: looked at again now (a link opens, or closes when renewal was turned off).
                if (touches(changed, ["session"])) sessionWatch.check();
                if (touches(changed, ["hiddenChats"])) {
                    hiddenPolicy = resolveHiddenChats({ config, accountId: id });
                    if (hiddenPolicy.mode !== "include") {
                        mediaLinks.revokeWhere(
                            (l) => l.threadId !== null && hidden.isHidden(l.threadId),
                            "its chat is hidden by the policy",
                        );
                    }
                }
                if (touches(changed, ["media"])) {
                    mediaPolicy = resolveMediaDelivery({ config, accountId: id });
                    mediaAuth = resolveMediaLinkAuth({
                        config,
                        accountId: id,
                        publicUrl: effectiveHttpPort ? publicUrl.publicUrl : null,
                    });
                    mediaLinks.configure({
                        linkAuth: effectiveHttpPort ? mediaAuth.linkAuth : "capability",
                        maxClients: mediaAuth.maxClients,
                        clientTtlMs: mediaAuth.clientTtlMs,
                        ttlMs: mediaPolicy.linkTtlMs,
                        rateLimit: mediaPolicy.linkRateLimit,
                    });
                    startTempfileSweeper({ ttlMs: mediaPolicy.tempfileTtlMs, accountId: activeAcc.ownId });
                    // Links issued under the old rule must not outlive it.
                    if (touches(changed, ["media.linkAuth", "media.capability"])) {
                        const n = mediaLinks.revokeAll("the link policy changed");
                        if (n) console.error(`[mcp] ${n} media link(s) revoked: the link policy changed`);
                    }
                }
                // A lower limit or a new rule is checked at once; a new interval counts from now.
                if (touches(changed, ["quota", "retention"])) storageJobs.reschedule();
                // bots, botEvents: the bot worker follows at once (a new bot, a mode switch, a handler); the webhook
                // secret signs the bot event stream's requests.
                if (touches(changed, ["bots", "botEvents", "webhook"])) buffer.bots?.reload();
                if (touches(changed, ["webhook", "webhookBatchSize", "webhookMaxAge"])) {
                    applyWebhook(resolveWebhookUrl({ accountId: id, flag: opts.webhook, config }));
                    securePage.configure({
                        notify: webhookDelivery ? (payload) => webhookDelivery?.enqueue(null, payload) : null,
                    });
                }
                // presence.*: live (a switch to always-on holds the socket now; one to on-demand starts the idle clock).
                daemonPresence?.applyPolicy(changed);
            };
            /**
             * Queue one buffered message for the webhook, in the shape `postMCPWebhook` always sent; a message in a
             * hidden chat goes as the policy says: not at all, or as `{event, hidden: true}` with no ids or content.
             */
            const queueWebhook = (normalized) => {
                const kind = normalized.type === "undo" ? "undo" : "message";
                const view = hiddenEventView(normalized, hidden, hiddenPolicy.mode, { name: kind });
                if (!view) return undefined;
                const key = `${kind}:${normalized.msgId ?? normalized.cliMsgId}`;
                if (view.hidden) {
                    return webhookDelivery?.enqueue(`hidden-${key}`, {
                        event: view.event,
                        hidden: true,
                        accountId: activeAcc.ownId,
                    });
                }
                return webhookDelivery?.enqueue(
                    key,
                    buildMCPWebhookPayload(normalized, { accountId: activeAcc.ownId }),
                );
            };
            /**
             * Hand one message (or recall) to the agents: the buffer, the notifier, the webhook. A hidden chat's is
             * dropped under `exclude`; under `contentless` the buffer keeps it (the tools show it without content)
             * and the notifier, whose preview names the sender, is skipped.
             */
            // The Companion Router (src/mcp/router-runtime.js): with routing on every message delivered below carries
            // its `route`; each responder it reaches gets it with its sender's rule (`calls`), and the tools give each
            // caller its own view and one access decision by the Behaviour rules. The owner-proof store of 3.8 (owner-proofs.json) is
            // gone: a leftover file is removed (it held message ids only).
            try {
                if (accountDir) rmSync(join(accountDir, "owner-proofs.json"), { force: true });
            } catch {
                /* not there, or not ours to remove: nothing reads it any more */
            }
            buffer.router = createRouterRuntime({
                // The messages an AI sent through the service's other accounts, as the fleet reports them (`/routing`
                // `aiSent` on the daemon channel): never their owner's call, and no AI-to-AI chain.
                aiSends: createAiSends(),
                routingNow: () => resolveRouting({ config, accountId: activeAcc.ownId }),
                getApi,
                ids: () => {
                    let send2meId = null;
                    try {
                        send2meId = getApi()?.getContext?.()?.loginInfo?.send2me_id ?? null;
                    } catch {
                        /* no session context */
                    }
                    return { ownId: activeAcc.ownId, send2meId: send2meId === null ? null : String(send2meId) };
                },
                presence: buffer.agentPresence,
                sentBy: buffer.sentBy,
                accountDir,
                log: (line) => console.error(line),
                // The staff inbox reads a conversation from the cache, as zalo_get_history does.
                history: (threadId, limit) =>
                    getMessages(threadId, limit).map((m) => staffInboxRow(m, activeAcc.ownId)),
                threadNames: () => getThreadNames(),
                // A companion rule's hand-off passes a message still in the buffer (and the one it quotes) to an agent.
                findBuffered: (threadId, msgId) =>
                    buffer.read(String(threadId), 0).messages.find((m) => String(m?.msgId) === String(msgId)) ?? null,
                deliver: ({ _cursor, ...m }) => buffer.push(m.threadId, m),
                // A tool call's `forMsgId` the router no longer remembers (a restart): the cached message's sender.
                lookupMessage: (msgId) => {
                    const row = getMessageById(msgId);
                    return row
                        ? { threadId: row.threadId, threadType: getThreadType(row.threadId), senderId: row.senderId }
                        : null;
                },
                // The rule for the people in a conversation needs to know a DM from a group.
                threadTypeOf: (threadId) => getThreadType(threadId),
            });
            health.setSource("routing", () => buffer.router.eventsHead());
            // The account's assistant features for its agents (`zalo_inbox` `assistant`, src/mcp/assistant-tools.js):
            // posted to `routing.assistant`'s address, signed like the account's webhook.
            buffer.assistant = createAssistantClient({
                secret: createWebhookSecretSource({
                    accountDir,
                    flag: opts.webhookSecret !== undefined ? webhookSecret : null,
                    fallback: webhookSecret,
                }),
                accountId: () => activeAcc.ownId,
            });
            // The account's Zalo Bots (src/core/zbot/channel.js): only with a `bots` block; their own worker process,
            // the login-health gate, ingest into the store and the buffer like a message the listener heard, and the
            // send path of zalo_send_message for `zb:` conversations. No block: nothing starts.
            buffer.bots = createBotChannel({
                accountId: activeAcc.ownId,
                accountDir,
                config,
                deliver: (n, o) => deliverToAgents(n, o),
                routing: () => resolveRouting({ config, accountId: activeAcc.ownId }),
                store: {
                    insert: (row) => insertMessageIfAbsent(row),
                    upsertThread: (t) => upsertThread(t),
                    inOneStep: runExclusive,
                    whenFree: storeWhenFree,
                },
                // A bot conversation's stored kind (a send reports it), and the name of the account's own group a bot
                // group is (matched by the same message seen in both).
                threadTypeOf: (threadId) => getThreadType(threadId),
                personalThreadName: (threadId) => getThreadNamesOf([threadId]).get(String(threadId))?.name ?? null,
                // Zalo's file URLs may not stay valid: fetched at once, by the one downloader, into the bot
                // conversation's own folder. A plain fetch (a Bot API file URL needs no session).
                fetchMedia: (threadId, msgId) =>
                    downloadSyncedMedia({
                        api: null,
                        accountDir,
                        threadId,
                        msgIds: [msgId],
                        concurrency: 1,
                        cloud: null,
                        fetchImpl: (url, init) => fetch(url, init),
                        mediaRoot: MEDIA_DIR || config.media?.downloadDir || undefined,
                    }).catch((e) => console.error(`[mcp] bot media download failed: ${e.message}`)),
                // The bot event stream's requests are signed like the account's webhook.
                eventSecret: createWebhookSecretSource({
                    accountDir,
                    flag: opts.webhookSecret !== undefined ? webhookSecret : null,
                    fallback: webhookSecret,
                }),
                leaseCurrent: () => !leaseLost(),
                // The owner notice's `{account}` while the account is open elsewhere (notice-only mode).
                accountName: () => activeAcc.name || null,
                onEvent: (event) => {
                    console.error(
                        `[mcp] bot ${event.bot}: ${event.previous ?? "start"} -> ${event.state}${event.reason ? ` (${event.reason})` : ""}`,
                    );
                    webhookDelivery?.enqueue(null, event);
                },
                log: (line) => console.error(`[mcp] ${line}`),
            });
            buffer.bots.noteAccountState(accountState.current().state);
            // In /status (and the fleet controller's `bot` events): each bot's state only, no hint of its token.
            health.setSource("bots", () => {
                const st = buffer.bots.status();
                if (!st.present) return null;
                return {
                    gate: st.gate,
                    worker: st.worker,
                    bots: st.bots.map((b) => ({
                        bot: b.bot,
                        state: b.state,
                        ...(b.reason ? { reason: b.reason } : {}),
                        mode: b.mode,
                        tokenState: b.tokenState,
                        lastEventAt: b.lastEventAt,
                        ...(b.quota ? { quota: b.quota } : {}),
                    })),
                };
            });
            // Resolves to whether the message is now in the live buffer.
            const deliverToAgents = (
                n,
                {
                    notify = true,
                    mentionsMe = false,
                    bareText = null,
                    botTarget = null,
                    botOwner = false,
                    botFollowUp = null,
                    own = false,
                    mentionIds = [],
                    mentions = [],
                } = {},
            ) => {
                const isHidden = hiddenPolicy.mode !== "include" && hidden.isHidden(n.threadId);
                if (isHidden && hiddenPolicy.mode === "exclude") return Promise.resolve(false);
                // Hidden chats are never routed, logged or forwarded (routing runs after the hidden-chat policy); the
                // owner's own messages there call nobody.
                if (isHidden && own) return Promise.resolve(false);
                const routed = isHidden
                    ? Promise.resolve(n)
                    : buffer.router.onIncoming(n, {
                          mentionsMe,
                          bareText,
                          botTarget,
                          botOwner,
                          botFollowUp,
                          own,
                          mentionIds,
                          mentions,
                      });
                return routed
                    .then((m) => {
                        if (!m) return false;
                        buffer.push(m.threadId, m);
                        if (notify && !isHidden) notifier.onMessage(m);
                        queueWebhook(m);
                        return true;
                    })
                    .catch((e) => {
                        console.error(`[mcp] message not routed: ${e.message}`);
                        return false;
                    });
            };

            // For a chat client on this server (`clientEvents`, off by default): the account's own messages, live
            // reactions and reads on another device, in the live buffer only (src/mcp/client-events.js).
            const clientEventsOn = () => resolveClientEvents({ config, accountId: activeAcc.ownId }).enabled;
            const clientEvents = createClientEvents({
                buffer,
                enabled: clientEventsOn,
                ownId: activeAcc.ownId,
                watches: (threadId, threadType) => filter.shouldWatch(threadId, threadType),
                hiddenMode: () => hiddenPolicy.mode,
                isHidden: (threadId) => hidden.isHidden(threadId),
                nameFor,
                countOf: (msgIds) => getReactionTotals(msgIds.slice(0, 1)).get(msgIds[0])?.num ?? 0,
            });
            // Aliases, contact names and Zalo names that changed: the client that shows them reads its lists again.
            tellNames = (what) => clientEvents.account(what);
            onNamesLearned(() => tellNames("names"));
            onFacesLearned(() => tellNames("names"));
            onEmojiStatuses(() => clientEvents.account("emoji_statuses"));
            // For a chat client behind the webhook (`webhookOwnMoved`, off by default): one of the account's own messages
            // was stored, ids only (src/mcp/own-moved.js).
            const ownMoved = createOwnMoved({
                accountId: activeAcc.ownId,
                enabled: () => resolveWebhookOwnMoved({ config, accountId: activeAcc.ownId }).enabled,
                watches: (threadId, threadType) => filter.shouldWatch(threadId, threadType),
                hiddenMode: () => hiddenPolicy.mode,
                isHidden: (threadId) => hidden.isHidden(threadId),
                // Read at each event: the delivery is set up (or turned off) apart from this.
                enqueue: (key, payload) => webhookDelivery?.enqueue(key, payload),
            });
            // Who is online is told only while the account shows its own status, as Zalo shows it.
            const mayShowOnline = createOnlineGate({ getSettings: () => getApi().getSettings() });

            // Delivered receipts: the same shared implementation `listen` uses
            // (AGENTS.md §13 -- the two listeners must not differ). Diagnostics
            // go to stderr only; stdout is the JSON-RPC stream. Seen receipts
            // are never sent from here: zalo_mark_read moves a local cursor only.
            const deliveredReceipts = createDeliveredReceipts({
                getApi,
                enabled: opts.deliveredReceipts !== false,
                log: (line) => console.error(`[mcp] ${line}`),
            });
            console.error(
                opts.deliveredReceipts !== false
                    ? "[mcp] Delivered receipts: ON (opt out with --no-delivered-receipts). Seen receipts: never sent."
                    : "[mcp] Delivered receipts: OFF. Seen receipts: never sent.",
            );

            let reconnectCount = 0;

            // `listen` and `mcp start` are two entry points to the SAME socket,
            // so `mcp start` gets the same coverage bookkeeping. Without it an
            // agent-driven install that only ever runs this command had zero
            // loss detection, and because it never wrote lastConnectedAt a later
            // `listen` filed a bogus 14-day gap over a covered window.
            const syncManager = new SyncManager(apiOrNull(), activeAcc.ownId);
            const reportGap = (fromTs, reason, toTs = Date.now()) => {
                if (!fromTs) return false;
                // recordGap(from, to, reason) -- it has a 1-second floor and
                // returns null under it, which is not a gap worth announcing.
                const gapId = syncManager.recordGap(fromTs, toTs, reason);
                if (!gapId) return false;
                // No catch-up follows to say it: a chat client is told now that messages may be missing.
                if (opts.selfHeal === false) clientEvents.coverage({ pending: getPendingSyncGaps() });
                const since = new Date(fromTs).toISOString();
                // A parked window (on-demand presence) is planned: one quiet line, the self-heal closes it.
                if (reason === IDLE_GAP_REASON) {
                    console.error(`[mcp] Parked since ${since}: catching up from Zalo's offline queue`);
                    return true;
                }
                console.error(
                    opts.selfHeal !== false
                        ? `[mcp] Coverage gap (${reason}) since ${since}: recovering it now from Zalo's offline ` +
                              "queue on this socket (no phone tap); whatever that cannot reach stays pending for: " +
                              `zalo-agent sync --from ${since.slice(0, 10)}`
                        : `[mcp] Coverage gap (${reason}): messages between ${since} and now are not in the local ` +
                              `cache. Close it with: zalo-agent sync --from ${since.slice(0, 10)}`,
                );
                return true;
            };
            const lifecycle = createGapTracker({
                syncManager,
                reportGap,
                setState: setSyncState,
                deleteState: clearSyncState,
            });

            // Same startup check `listen` does: a window between the last
            // recorded connection and now is unobserved until something says so.
            // One that ended in a park (a stop or crash while parked) is a planned window.
            const lastConnectedAt = syncManager.getLastConnectedAt();
            const parkedStamp = Number(getSyncState(PARKED_AT_KEY)) || null;
            const startupReason = parkedStamp
                ? startupGapReason({ lastConnectedAt, parkedAt: parkedStamp })
                : "startup-gap";
            storeWhenFree(
                "the start-up coverage",
                () => {
                    if (parkedStamp) clearSyncState(PARKED_AT_KEY);
                    if (!reportGap(lastConnectedAt, startupReason)) syncManager.markConnected();
                },
                { always: true },
            );
            const pending = getPendingSyncGaps();
            if (pending.length > 0) {
                console.error(
                    opts.selfHeal !== false
                        ? `[mcp] ${pending.length} coverage gap(s) pending — the self-heal closes what Zalo's offline ` +
                              "queue still holds once connected; `zalo-agent sync` closes the rest."
                        : `[mcp] ${pending.length} coverage gap(s) pending — run \`zalo-agent sync\` to close them.`,
                );
            }
            const mcpHeartbeatTimer = setInterval(() => lifecycle.heartbeat(), HEARTBEAT_MS);

            // On-demand presence: when this daemon holds the account's socket (src/core/daemon-presence.js, shared
            // with `listen`). Built before the socket host, which it drives through park/wake.
            try {
                daemonPresence = createDaemonPresence({
                    ownId: activeAcc.ownId,
                    config,
                    transport: presenceRole,
                    selfHeal: opts.selfHeal !== false,
                    configDir: CONFIG_DIR,
                    log: (line) => console.error(`[mcp] ${line}`),
                    getSocketHost: () => socketHost,
                    stageLock,
                    deliveredReceipts,
                    lifecycle,
                    health,
                    accountState,
                    coveredUntil: () => syncManager.getLastConnectedAt(),
                });
            } catch (e) {
                dropLock();
                console.error(`[mcp] Refusing to start: ${e.message}`);
                process.exit(1);
            }
            {
                const p = daemonPresence.settings;
                console.error(
                    `[mcp] Presence: ${p.mode}${daemonPresence.forced ? ` (${daemonPresence.forced})` : ""}` +
                        (p.mode === "on-demand"
                            ? `: parks after ${Math.round(p.idleTimeoutMs / 1000)}s with no demand, ` +
                              `never within ${Math.round(p.minConnectedMs / 1000)}s of a connect` +
                              `${p.connectOnStart ? "; catches up once at start" : ""}`
                            : ""),
                );
            }

            // The same catch-up `listen` runs (AGENTS.md §13): one stage at a
            // time on this socket, a raw reader for the fields the listener's events drop, and
            // the offline-queue pull on every handshake (src/core/self-heal.js).
            // `stageLock` is the one created before the server above.
            const socketTap = createSocketTap({ log: (line) => console.error(`[mcp] ${line}`) });
            // What a `login --session-only` left: the phone's "sync messages" offer and the zCloud key, done on this
            // socket at the handshake; and the zCloud key on every session and plan event, as Zalo fetches it
            // (src/core/after-login.js). Same in `listen` and `mcp start`.
            afterLogin = attachAfterLogin({
                tap: socketTap,
                getApi,
                accountDir,
                ownId: activeAcc.ownId,
                lock: stageLock,
                restore: (...a) => syncRunners.messages(...a),
                checkRoom: checkDiskRoom,
                log: daemonLog,
            });
            // The read state other devices report, stored exactly as `listen`
            // stores it, so a thread the human read on the phone stops
            // looking unread (src/core/read-state.js).
            createReadStateSync({
                tap: socketTap,
                ownId: activeAcc.ownId,
                log: (line) => console.error(`[mcp] ${line}`),
                onChange: (change) => clientEvents.readState(change),
            });
            // Archived, muted, labelled, auto-delete, pins and unread marks: read again after a handshake and kept
            // current from the controls, for zalo_list_conversations `include: ["state"]`. Same in `listen`
            // (src/core/conversation-state.js).
            createConversationStateSync({
                tap: socketTap,
                getApi,
                log: (line) => console.error(`[mcp] ${line}`),
                onChange: (change) => clientEvents.conversationState(change),
            });
            // A user's last-online time as Zalo pushes it (602 online_status), kept for zalo_friend `last_online`
            // with `cached`, as in `listen` (src/core/last-online.js).
            attachLastOnline({
                tap: socketTap,
                log: (line) => console.error(`[mcp] ${line}`),
                onEvent: (ev) => {
                    if (clientEventsOn() && mayShowOnline()) clientEvents.presence(ev);
                },
            });
            // The cloud queue, kept current when the server says it may be stale (cmd 621): bounded, read-only,
            // never beside another stage (src/core/cloud-verify.js). Same in `listen` and `mcp start`.
            // Sync sessions a dead run left open on the phone, released when the socket connects and no sync runs.
            // Same in `listen` and `mcp start` (src/core/sync-v2/session-cleanup.js).
            const syncCleanup = attachSyncSessionCleanup({
                tap: socketTap,
                getApi,
                accountDir,
                lock: stageLock,
                log: (line) => console.error(`[mcp] ${line}`),
            });
            createCloudVerifier({
                tap: socketTap,
                getApi,
                lock: stageLock,
                log: (line) => console.error(`[mcp] ${line}`),
            });
            // The control actions the server sends that nobody handles, named once in the account folder
            // (src/core/unknown-acts.js). Same in `listen` and `mcp start`.
            attachUnknownActs({
                tap: socketTap,
                file: join(accountDir, "unknown-acts.json"),
                log: (line) => console.error(`[mcp] ${line}`),
            });
            // The text of a voice message Zalo transcribed arrives as a control push; it is kept in the account
            // folder for `read run voice-transcript` (src/core/voice-text.js). Same in `listen` and `mcp start`.
            attachVoiceText({
                tap: socketTap,
                file: voiceTextFile(accountDir),
                log: (line) => console.error(`[mcp] ${line}`),
            });
            // A DM reminder created, edited or removed on another device is stored or dropped in the cache, a
            // device-list change is logged, the conversation, quick-message, catalog and settings changes are read
            // (there is no cache of them to keep), as in `listen` (src/core/control-events.js), which prints the events;
            // here a chat client hears of them (`clientEvents`).
            attachControlEvents({
                tap: socketTap,
                ownId: activeAcc.ownId,
                getApi,
                log: (line) => console.error(`[mcp] ${line}`),
                onEvent: (ev) => {
                    if (ev.event === "devices_changed") loginNotices.noteDevices(ev.control?.devices, ev.ts);
                    if (ev.event === "settings_changed") mayShowOnline.note(ev.settings);
                    clientEvents.control(ev);
                },
            });
            // Hidden chats hidden, unhidden or their PIN changed or removed on another device (601 `hidden_chat`).
            // Same in `listen` and `mcp start`.
            attachHiddenChatControls({
                tap: socketTap,
                set: hidden,
                getApi,
                readControls,
                onChange: () => clientEvents.hiddenChats(),
            });
            // End-to-end encrypted messages this client cannot read: the first is named in the log, the rest counted.
            const undecryptable = createUndecryptableNotice({ log: (line) => console.error(`[mcp] ${line}`) });
            const selfHeal = createSelfHeal({
                getApi,
                tap: socketTap,
                lock: stageLock,
                enabled: opts.selfHeal !== false,
                log: (line) => console.error(`[mcp] ${line}`),
                // Coverage never spans a device change (src/core/device-since.js). Same in `listen`.
                deviceSince: () => deviceSinceOf(activeAcc.ownId, getApi()),
                // A catch-up finished: on-demand presence ends its start-up and pulse holds. Same in `listen`.
                onRun: ({ ms, result }) => {
                    daemonPresence?.noteCatchUpDone({ ms });
                    clientEvents.resync(result?.controls);
                },
                // What came back and what may still be missing, for a chat client that asked (`clientEvents`).
                onCoverage: (told) => clientEvents.coverage(told),
                // Zalo dropped part of a queue: the log, the webhook and the live buffer, like the other notices.
                onNotice: (event) => {
                    console.error(`[mcp] ${describeQueueOverflow(event)}`);
                    webhookDelivery?.enqueue(null, event);
                    buffer.pushSystem(queueOverflowSystemEvent(event));
                },
                // What was read meanwhile, here on another device and by others, asked again after such a loss.
                onRefreshed: ({ reads, moved }) => {
                    for (const change of reads) clientEvents.readState(change);
                    clientEvents.receipts(moved);
                },
                // A bot must see what arrived while the socket was down, as it
                // would have seen it live -- same filters, flagged as catch-up and `recovered` (its original
                // `timestamp` kept): the webhook sends it in the recovered lane, behind every live event.
                // An old gap's messages (`old`) are only stored: nobody is to answer them now (#86).
                onRecovered: (items, { old = false } = {}) => {
                    if (!old) ownMoved.recovered(items.map(({ msg }) => msg));
                    for (const { msg, info } of items) {
                        notePollMessage(msg);
                        if (info?.hasAttachment) fetchMedia(String(msg.threadId));
                        if (old) continue;
                        const self = routeSelf(msg);
                        if (self !== "pass") {
                            if (self === "drop" && !clientEventsOn()) continue;
                            // Classified like a live one: the engine's own message (an agent's reply, a notice) that a
                            // catch-up brings back is never handed to the agents as the owner's (open work 3.11).
                            const own = normalizeMessage(msg, info);
                            ownMessageOrigin(own, {
                                agentSends: buffer.agentSends,
                                engineIds: buffer.engineIds,
                                sentBy: buffer.sentBy,
                            })
                                .then(async (sentFrom) => {
                                    const inBuffer =
                                        self === "agents" &&
                                        sentFrom === "device" &&
                                        (await deliverOwnMyDocuments(msg, info, { catchUp: true, sentFrom }));
                                    if (!inBuffer) clientEvents.own(own, { sentFrom, catchUp: true, recovered: true });
                                })
                                .catch((e) => console.error(`[mcp] own message not classified: ${e.message}`));
                            continue;
                        }
                        const normalized = { ...normalizeMessage(msg, info), catchUp: true, recovered: true };
                        if (!filter.shouldWatch(normalized.threadId, normalized.threadType)) continue;
                        if (!filter.shouldKeep(normalized)) continue;
                        deliverToAgents(normalized);
                    }
                },
            });
            console.error(
                opts.selfHeal !== false
                    ? "[mcp] Self-heal: ON — after a drop or restart, missed messages come back from Zalo's offline queue on this socket, no phone tap (opt out with --no-self-heal)."
                    : "[mcp] Self-heal: OFF — a coverage gap stays pending until `zalo-agent sync` closes it.",
            );

            /**
             * What becomes of a message the account sent itself (src/mcp/self-messages.js). `ownMyDocuments` is read
             * on every such message, so a policy change counts from the next one.
             * @param {object} msg - the listener message
             * @returns {"pass"|"drop"|"agents"}
             */
            function routeSelf(msg) {
                if (!msg?.isSelf) return "pass";
                const { enabled } = resolveOwnMyDocuments({ config, accountId: activeAcc.ownId });
                let send2meId = null;
                try {
                    send2meId = getApi()?.getContext?.()?.loginInfo?.send2me_id ?? null;
                } catch {
                    /* no session context: only the own uid can name the self-chat */
                }
                // With routing on, the owner's own My Documents reach the router (his channel to the agents).
                const routing = buffer.router?.enabled() ?? false;
                return selfMessageRoute(msg, { enabled: enabled || routing, ownId: activeAcc.ownId, send2meId });
            }

            /**
             * Hand the owner's own My Documents message to the agents, marked `isSelf: true`, through the same watch,
             * noise and hidden-chat rules as any other; the echo of an agent's own send is left out.
             * @param {object} msg
             * @param {object|null} info
             * @param {{catchUp?: boolean}} [opts]
             * @returns {Promise<boolean>} whether it is now in the live buffer
             */
            function deliverOwnMyDocuments(msg, info, { catchUp = false, sentFrom = "device" } = {}) {
                return ownMyDocumentsView(msg, info, { normalize: normalizeMessage, agentSends: buffer.agentSends })
                    .then(async (view) => {
                        if (!view) return false;
                        const normalized = catchUp
                            ? { ...view, sentFrom, catchUp: true, recovered: true }
                            : { ...view, sentFrom };
                        if (!filter.shouldWatch(normalized.threadId, normalized.threadType)) return false;
                        if (!filter.shouldKeep(normalized)) return false;
                        const inBuffer = await deliverToAgents(normalized);
                        console.error(
                            `${messageLineMark(activeAcc.ownId)}[mcp] Buffered own My Documents msg in ` +
                                `${normalized.threadId}${messageLineContent(normalized)}`,
                        );
                        return inBuffer;
                    })
                    .catch((e) => {
                        console.error(`[mcp] own My Documents message not delivered: ${e.message}`);
                        return false;
                    });
            }

            /**
             * One of the account's own messages, by where it came from (`sentFrom`, src/mcp/self-messages.js
             * ownMessageOrigin): `@agents` is answered in My Documents; the owner's own My Documents reach the
             * responders as before; elsewhere a message he typed on a device reaches a responder only when it calls one
             * (`@dev …`, `#sagent`, a reply to its message), as anyone's call would, in a group without tagging the
             * account. A message the engine sent reaches nobody. With `clientEvents` on, one the responders' path did not put in
             * the live buffer is added there for a chat client (src/mcp/client-events.js), whatever became of it.
             * @param {object} msg - the listener message
             * @param {object|null} info - its classification
             */
            function deliverOwn(msg, info) {
                const own = normalizeMessage(msg, info);
                ownMessageOrigin(own, {
                    agentSends: buffer.agentSends,
                    engineIds: buffer.engineIds,
                    sentBy: buffer.sentBy,
                })
                    .then(async (sentFrom) => {
                        const inBuffer = await ownToResponders(msg, info, own, sentFrom).catch((e) => {
                            console.error(`[mcp] own message not seen by the router: ${e.message}`);
                            return false;
                        });
                        if (!inBuffer) clientEvents.own(own, { sentFrom });
                    })
                    .catch((e) => console.error(`[mcp] own message not classified: ${e.message}`));
            }

            /** The responders' part of deliverOwn; resolves to whether the message is now in the live buffer. */
            async function ownToResponders(msg, info, own, sentFrom) {
                const byEngine = sentFrom === "engine";
                if ((await buffer.router?.onOwn(own, { byAgent: byEngine })) === "answered") return false;
                if (byEngine) return false;
                if (routeSelf(msg) === "agents") return deliverOwnMyDocuments(msg, info, { sentFrom });
                const view = { ...own, isSelf: true, sentFrom, senderId: String(activeAcc.ownId) };
                if (!filter.shouldWatch(view.threadId, view.threadType)) return false;
                if (!filter.shouldKeep(view)) return false;
                // The account's own tag in a group, and the mentions the text starts with (a quote-reply's
                // @Name), are left out before the call is read.
                const all = Array.isArray(msg.data?.mentions) ? msg.data.mentions : [];
                const mine = all.filter((x) => String(x?.uid) === String(activeAcc.ownId) || String(x?.uid) === "-1");
                const skip = [...new Set([...mine, ...leadingMentions(view.text, all)])];
                return deliverToAgents(view, {
                    own: true,
                    mentionIds: all.map((x) => String(x?.uid)),
                    mentions: mentionSpans(all),
                    mentionsMe: mine.length > 0,
                    bareText: skip.length ? withoutMentions(view.text, skip) : null,
                });
            }

            /**
             * Fetch a message's attachments into the same per-conversation
             * folders every other command uses. Fire-and-forget.
             * @param {string} threadId
             */
            function fetchMedia(threadId) {
                downloadSyncedMedia({
                    api: getApi(),
                    accountDir,
                    threadId,
                    limit: 5,
                    concurrency: 2,
                    mediaRoot: MEDIA_DIR || config.media?.downloadDir || undefined,
                }).catch((e) => console.error(`[mcp] media download failed: ${e.message}`));
            }

            /**
             * Attach Zalo listener handlers to the current API instance.
             * Must be called again after each re-login with the new API instance.
             * @param {object} api - session object
             */
            function attachListenerHandlers(api) {
                // Every client id this session gives a send is remembered: its echo is the engine's, not the owner's.
                api.onClientId = (id) => buffer.engineIds.note(id);
                health.attach(api.listener);
                daemonAliases.attach(api.listener);
                api.listener.on("message", function onMessage(msg, tries = 0) {
                    // A message Zalo re-sent (534) that is already stored was buffered when it was stored; self-heal
                    // owns re-pushes, so it is not buffered or posted twice.
                    // Once: tried again after a wait for the database, a message may be stored and still untold.
                    if (tries === 0) {
                        if (selfHeal.isRepeatedRepush(msg)) return;
                        undecryptable.note(msg);
                    }
                    // Persist FIRST and unconditionally. The buffer is what an
                    // agent polls; the cache is the durable record, and it must
                    // not depend on whether a thread happens to be watched or
                    // whether a message survives the noise filter. This server
                    // used to hold everything in memory only, so a restart lost
                    // every message it had ever seen.
                    const cachedThread = nameCache?.get(String(msg.threadId));
                    const threadName = cachedThread?.type === "group" ? cachedThread.name || undefined : undefined;
                    const stored = storeLiveMessage(msg, { threadName, inOrder: true });
                    // A "delete for me" frame removes a message; it must not be
                    // buffered as one for an agent to read.
                    if (stored.removal) {
                        const r = stored.removal;
                        if (againWhenBusy(r, tries, (n) => onMessage(msg, n))) return;
                        clientEvents.deleted(msg, r);
                        if (r.stored && r.conversation)
                            console.error(
                                `[mcp] conversation deleted: ${r.threadId} (${r.deleted} message(s) removed)`,
                            );
                        else if (r.stored) console.error(`[mcp] ${r.reason.replaceAll("-", " ")}: ${r.msgId}`);
                        else console.error(`[mcp] delete-for-me not applied: ${r.reason}`);
                        return;
                    }
                    // Nor is an update of an earlier message (a live location ended) a message.
                    if (stored.update) {
                        if (againWhenBusy(stored.update, tries, (n) => onMessage(msg, n))) return;
                        clientEvents.changed(msg, stored.update);
                        return;
                    }
                    if (!stored.stored) {
                        const later = againWhenBusy(stored, tries, (n) => onMessage(msg, n));
                        console.error(`[mcp] message not stored${later ? " yet" : ""}: ${stored.reason}`);
                        return;
                    }
                    if (stored.removed) return;
                    refreshLiveMessageIdentities(api, msg, {
                        onSelfName,
                        nameCache,
                        log: (line) => console.error(`[mcp] ${line}`),
                    }).catch((e) => console.error(`[mcp] identity refresh failed: ${e.message}`));
                    if (stored.info.hasAttachment) fetchMedia(String(msg.threadId));
                    clientEvents.poll(msg, notePollMessage(msg));

                    // The account's own messages (the own-message flag, src/mcp/self-messages.js): one the engine sent
                    // (an agent's tool call, a notice) never reaches the responders; one the owner typed on a device
                    // reaches them in his My Documents (ownMyDocuments, or routing on) or when it calls a responder.
                    if (msg?.isSelf) {
                        ownMoved.stored(msg);
                        deliverOwn(msg, stored.info);
                        return;
                    }

                    const normalized = normalizeMessage(msg, stored.info);

                    // Apply thread watch filter
                    if (!filter.shouldWatch(normalized.threadId, normalized.threadType)) return;

                    // Apply noise filter (stickers, system msgs, short emoji)
                    if (!filter.shouldKeep(normalized)) return;

                    // A Zalo Bot's reply to the owner's own chat with it, echoed into the account's chats: stored, never
                    // handed to the agents as a new message (src/core/zbot/channel.js echoOf).
                    const echo = !msg?.isSelf ? (buffer.bots?.echoOf?.(normalized) ?? null) : null;
                    // A group the account shares with one of its bots: the bot's conversation of it takes its name.
                    if (normalized.threadType === "group") buffer.bots?.notePersonalGroup?.(normalized);
                    if (echo) {
                        console.error(
                            `${DEBUG_MARK}[mcp] bot ${echo}: its own reply in ${normalized.threadId}, not buffered`,
                        );
                        return;
                    }

                    // Whether a group message mentions the account (or @All): a route condition, never stored.
                    // Its call is read without the account's tag and the mentions the text starts with.
                    const all = Array.isArray(msg.data?.mentions) ? msg.data.mentions : [];
                    const mine = all.filter(
                        (x) => String(x?.uid) === String(activeAcc.ownId) || String(x?.uid) === "-1",
                    );
                    const skip = [...new Set([...mine, ...leadingMentions(normalized.text, all)])];
                    deliverToAgents(normalized, {
                        mentionIds: all.map((x) => String(x?.uid)),
                        mentions: mentionSpans(all),
                        mentionsMe: mine.length > 0,
                        bareText: skip.length ? withoutMentions(normalized.text, skip) : null,
                    });
                    console.error(
                        `${messageLineMark(activeAcc.ownId)}[mcp] Buffered ${normalized.threadType} msg from ` +
                            `${normalized.threadId}${messageLineContent(normalized)}`,
                    );
                });

                // After the storing handler, exactly as in `listen`: the write
                // always runs first, and the receipt handler only queues. Here
                // because re-login calls this function again with a new listener.
                deliveredReceipts.attach(api.listener);

                // Likewise, and for the same two reasons: the self-heal moves its
                // cursor only past a row already written, and a tap left on the
                // old listener after a re-login would go deaf.
                socketTap.attach(api.listener);
                selfHeal.attach(api.listener);

                // Everything below is durable state that exists only on this
                // socket, so it is stored regardless of the watch filter — the
                // filter decides what an agent is shown, not what is kept.
                // Said once: while another process holds the database each waits (src/core/busy-writes.js).
                const onReaction = (reaction) => {
                    const r = storeLiveReaction(reaction);
                    if (!r.stored && r.reason) console.error(`[mcp] reaction not stored: ${r.reason}`);
                    clientEvents.reaction(reaction, r);
                };
                api.listener.on("reaction", whenFree("a reaction", onReaction));

                // Never stored; only a chat client hears of it (`clientEvents`).
                api.listener.on("typing", (t) => clientEvents.typing(t));

                api.listener.on("undo", function onUndo(u, tries = 0) {
                    const r = storeLiveUndo(u, { inOrder: true });
                    if (againWhenBusy(r, tries, (n) => onUndo(u, n))) return;
                    if (!r.stored && r.reason) console.error(`[mcp] recall not applied: ${r.reason}`);
                    // The cache is updated above whatever happens next; this is what an agent
                    // sees. A recall used to stop at the cache, so a waiter on
                    // zalo_wait_for_message never woke for one and zalo_get_messages never
                    // listed it (bug-reports #3). Self recalls are the agent's own zalo_undo.
                    // A chat client hears of the owner's, made on any device.
                    clientEvents.recall(u, r);
                    ownMoved.recalled(u, r);
                    if (u?.isSelf) return;
                    const recalled = normalizeUndo(u);
                    if (!recalled) return;
                    if (!filter.shouldWatch(recalled.threadId, recalled.threadType)) return;
                    deliverToAgents(recalled, { notify: false });
                    console.error(
                        `${messageLineMark(activeAcc.ownId)}[mcp] Buffered recall of ${recalled.msgId ?? recalled.cliMsgId} in ${recalled.threadId}`,
                    );
                });

                const receipts = whenFree("a receipt", (m, status) =>
                    clientEvents.receipts(storeReceipts(m, status, { ownId: activeAcc.ownId }).moved),
                );
                api.listener.on("delivered_messages", (m) => receipts(m, STATUS_RECEIVED));
                api.listener.on("seen_messages", (m) => receipts(m, STATUS_SEEN));

                // Friends, requests and blocks: a chat client hears of them. A 1-1 pin marks that board stale, as in `listen`.
                const onFriendEvent = (event) => {
                    noteBoardChange(event);
                    clientEvents.friend(event);
                };
                api.listener.on("friend_event", whenFree("a friend event", onFriendEvent));
                // The owner's aliases and profile changed on another device; daemonAliases reads the names again.
                api.listener.on("profile_change", (c) => clientEvents.account("profile", c));

                const onGroupEvent = (event) => {
                    noteBoardChange(event);
                    // Same call as `listen`: our uid tells being removed from removing someone else. A gone group's
                    // later events are skipped until a join names us (as Zalo does).
                    const gone = storeGroupEvent(event, { ownId: activeAcc.ownId });
                    if (gone.ignored) return;
                    if (event?.act === "remind_topic")
                        clientEvents.reminderDue({
                            ...reminderDueOf(event.data, { threadId: String(event.threadId), threadType: "group" }),
                            catchUp: event.catchUp,
                        });
                    else clientEvents.group(event);
                    if (gone.gone) {
                        forgetGroupMembers(gone.threadId);
                        // Purge or keep (groups.onLeave, read now); the group_gone event goes through the sink.
                        applyGroupExit({
                            ownId: activeAcc.ownId,
                            threadId: gone.threadId,
                            reason: gone.reason,
                            at: gone.at,
                        }).catch((e) => console.error(`[mcp] group exit of ${gone.threadId} failed: ${e.message}`));
                        return;
                    }
                    storeGroupEventRow(event, { ownId: activeAcc.ownId });
                    if (noteMemberEvent(event)) readGroupAgain(api, event.threadId, { ownId: activeAcc.ownId });
                    if (event?.data?.fullAvt || event?.data?.avt)
                        noteGroupPictures({ [String(event.threadId)]: event.data });
                    const groupName = typeof event?.data?.groupName === "string" ? event.data.groupName.trim() : "";
                    if (groupName && event?.threadId !== undefined && event?.threadId !== null) {
                        const tid = String(event.threadId);
                        if (String(event?.type || "").toLowerCase() === "update" || !nameCache?.get(tid)?.name) {
                            nameCache?.set(tid, { name: groupName, type: "group" });
                        }
                    }
                };
                api.listener.on("group_event", whenFree("a group event", onGroupEvent));

                api.listener.on("connected", () => {
                    socketContext.markUp();
                    if (reconnectCount > 0) {
                        console.error(`[mcp] Reconnected (#${reconnectCount})`);
                    }
                    lifecycle.noteUp();
                });

                api.listener.on("disconnected", (code) => {
                    if (lifecycle.isStopping()) return;
                    // A park's close (on-demand presence) is planned, like a shutdown's.
                    if (socketHost.isParking() || socketHost.isParked()) return;
                    // After a kick the socket host has already said why it is not reconnecting.
                    if (socketHost.kicked()) return;
                    console.error(`[mcp] Disconnected (code: ${code}). Auto-retrying... (${socketContext.describe()})`);
                    if (!lifecycle.isDown()) reconnectCount++;
                    lifecycle.noteDown();
                });

                // There is no `closed` handler on purpose; see the same place in `listen`. The socket
                // host (src/core/socket-host.js) keeps this socket alive and ends the daemon on a kick.

                api.listener.on("error", () => {
                    // WS errors are followed by close/disconnect — suppress to avoid noise
                });
            }

            const shutdown = () => {
                // First, before listener.stop() emits closed(1000) -- otherwise
                // the shutdown is indistinguishable from a drop and files a gap
                // for a window nothing was missed in.
                lifecycle.setStopping();
                health.noteStopping();
                daemonPresence?.stop();
                // What still waits for the database, while the agents, the router and the webhook can take it.
                lifecycle.storeLast();
                buffer.bots?.stop();
                // What the router and the agent records hold goes to disk now, not a moment later.
                for (const flush of [
                    buffer.router?.flush,
                    buffer.sentBy?.flush,
                    buffer.agentPresence?.flush,
                    buffer.engineIds?.flush,
                ]) {
                    try {
                        flush?.();
                    } catch (e) {
                        console.error(`[mcp] not saved at shutdown: ${e.message}`);
                    }
                }
                clearInterval(mcpHeartbeatTimer);
                deliveredReceipts.stop();
                const receipts = deliveredReceipts.stats();
                if (receipts.calls) {
                    console.error(`[mcp] Delivered receipts: ${receipts.sent} acknowledged, ${receipts.failed} failed`);
                }
                // Not while something still waits for the database: it is lost with this process.
                try {
                    lifecycle.stampLast();
                } catch (e) {
                    console.error(`[mcp] Failed to stamp shutdown state: ${e.message}`);
                }
                // The supervisor first, so the close that follows is read as a stop and not as a drop.
                socketHost.stop().catch(() => {});
                try {
                    getApi().listener.stop();
                } catch {
                    /* already stopped */
                }
                notifier?.destroy();
                policyRuntime.stop();
                storageJobs.stop();
                mediaCleanup.stop();
                usageCache.stop();
                sessionWatch.stop();
                loginNotices.stop();
                syncCleanup.stop();
                renewal.stop();
                webhookDelivery?.stop();
                mediaLinks.revokeAll("the server stopped");
                httpServer?.close();
                dropLock();
                process.exit(0);
            };

            /**
             * A renewal's new login (src/core/session-renew.js): saved as `login` saves it, then this daemon switches to
             * it in place, the way its relogin does (a new session object the listener handlers, the tools and the
             * channel follow through getApi()). Signed out or yielded, presence comes back; parked, the next wake
             * uses it. The old session's kick, which the new login causes, is expected (socket host `expectKick`).
             *
             * @param {object} creds
             */
            // The session a renewal switched to: a kick of it is another session's again, even within the grace.
            let renewedApi = null;
            async function renewSession(creds) {
                renewedApi = null;
                const { deviceKept } = saveRenewedLogin({
                    ownId: activeAcc.ownId,
                    creds,
                    deps: {
                        saveCredentials,
                        readSavedDevice,
                        loginDeviceChange,
                        clearKickMarker,
                        kickFile,
                        getAccountDir,
                    },
                });
                console.error("[mcp] Renewal: the new login is saved; switching this daemon to it.");
                const refused = Boolean(daemonPresence.presence.refusal());
                try {
                    clearSession();
                    await loginDaemonAccount(activeAcc);
                    const api = getApi();
                    renewedApi = api;
                    attachListenerHandlers(api);
                    const how = switchToRenewedSession(api, daemonPresence, socketHost);
                    console.error(`[mcp] Renewal: switched to the new session (${how}).`);
                } catch (e) {
                    if (refused) throw e;
                    // The saved login is the new one: the socket host's relogin keeps asking with it.
                    console.error(`[mcp] Renewal: the first login with it failed (${e.message}); logging in again.`);
                    void socketHost.reloginNow("renewed");
                }
                // The marker and the thresholds follow the new end.
                sessionWatch.check();
                const event = sessionRenewedEvent(activeAcc.ownId, sessionExpiryFor(activeAcc.ownId), { deviceKept });
                console.error(`[mcp] ${describeSessionRenewed(event)}`);
                webhookDelivery?.enqueue(null, event);
                buffer.pushSystem(sessionRenewedSystemEvent(event));
            }

            // The one place that keeps the socket alive, shared with `listen`.
            const socketHost = createSocketHost({
                // The renewal's own new login replaces the old session: that kick is expected, not another session's.
                expectKick: (api) => renewal.expectingKick() && (renewedApi === null || api !== renewedApi),
                log: (_level, message) => console.error(`[mcp] ${message}`),
                // The supervisor's states reach presence, health and account_state through one place.
                health: { noteSocketState: (state) => daemonPresence.noteSocketState(state) },
                // On-demand: a kick by another session of this login yields (the daemon stays up, refusing requests
                // until `presence resume`); a park marks its close as planned before the supervisor stops.
                yieldOnKick: () => daemonPresence.yieldOnKick(),
                onParking: () => daemonPresence.onParking(),
                isStopping: () => lifecycle.isStopping(),
                anomalyFile: join(accountDir, "sock-anomaly.json"),
                kickFile: kickFile(accountDir),
                relogin: async () => {
                    clearSession();
                    await loginDaemonAccount(activeAcc);
                    const newApi = getApi();
                    attachListenerHandlers(newApi);
                    return newApi;
                },
                onKicked: () => {
                    // The session ended: no media link may outlive it, even for the moments before the exit.
                    mediaLinks.revokeAll("the session ended");
                    // With a Zalo Bot running, the daemon stays up for it alone (owner, 2026-12-09): no socket, no
                    // retry, no reconnect, every request needing the account refused (KICKED); the bots answer with a
                    // notice (src/core/zbot/channel.js). The kick stays terminal for the Zalo login: only a restart (a
                    // takeover) brings the account back. Without a bot, the daemon ends as always.
                    const botsOnly = Boolean(buffer.bots?.active?.());
                    if (botsOnly) daemonPresence?.holdOnKick();
                    // Said as before (state `kicked`, its exit code), so nothing upstream reads it differently.
                    accountState.note("kicked", {
                        exitCode: EXIT_CODE.KICKED,
                        ...(botsOnly ? { botsOnly: true } : {}),
                    });
                    if (botsOnly) {
                        console.error(
                            "[mcp] Another session took this account: staying up for its Zalo Bots only (notice-only). " +
                                "Restart the daemon to take the account back.",
                        );
                        return true;
                    }
                    dropLock();
                    process.exit(EXIT_CODE.KICKED);
                },
                onRevoked: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    console.error(
                        `[mcp] Zalo keeps refusing the saved login (${e?.message ?? e}): another browser or device ` +
                            "took the web login. Add the account again by QR (`zalo-agent login`).",
                    );
                    // Signed out: the daemon stays up (status, API, a QR re-add) and refuses requests; exit 4 only with
                    // ZALO_EXIT_ON_SIGNED_OUT[_<ownId>]=1.
                    if (daemonPresence.signOut(e)) {
                        // Kept for the next start: a restart stays signed out, off Zalo, until a QR login.
                        writeRevokedMarker(revokedFile(accountDir));
                        return;
                    }
                    accountState.note("login_needed", { exitCode: EXIT_CODE.SESSION_REVOKED });
                    // Left for `fleet status` and the fleet controller: this stop is a refused login (`signed_out`).
                    writeRevokedMarker(revokedFile(accountDir));
                    dropLock();
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                },
                onLocked: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    const code = accountLockedCode(e);
                    console.error(
                        `[mcp] Zalo locked or restricted this Zalo account (code ${code ?? "?"}): ${e?.message ?? e}. ` +
                            "Its owner contacts Zalo support, then adds the account again by QR (`zalo-agent login`).",
                    );
                    // Kept for the next start either way: a restart stays held, off Zalo, until a new login.
                    writeLockedMarker(revokedFile(accountDir), { code });
                    // Locked: the daemon stays up (status, API, a QR re-add) and refuses requests; exit 4 only with
                    // ZALO_EXIT_ON_SIGNED_OUT[_<ownId>]=1.
                    if (daemonPresence.lock(code)) return;
                    accountState.note("locked", { exitCode: EXIT_CODE.SESSION_REVOKED, ...(code ? { code } : {}) });
                    dropLock();
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                },
                onClientCheck: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    const code = errorCodeOf(e) ?? null;
                    console.error(`[mcp] ${e?.message ?? e}`);
                    // Kept for the next start either way: a restart stays held, off Zalo, until a take-back.
                    writeClientCheckMarker(revokedFile(accountDir), { code });
                    // The daemon stays up and refuses requests; exit 4 only with ZALO_EXIT_ON_SIGNED_OUT[_<ownId>]=1.
                    if (daemonPresence.clientCheck(code)) return;
                    accountState.note("client_check_required", {
                        exitCode: EXIT_CODE.SESSION_REVOKED,
                        ...(code ? { code } : {}),
                    });
                    dropLock();
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                },
            });

            // Wire listener and start
            try {
                loginNotices.start();
                if (heldStart?.state === "kicked") {
                    // Held off Zalo since a kick: no session, no socket, every request refused (KICKED); `kicked` as
                    // the daemon that was kicked said it.
                    daemonPresence?.holdOnKick();
                    accountState.note("kicked", {
                        exitCode: EXIT_CODE.KICKED,
                        heldAtStart: true,
                        ...(buffer.bots?.active?.() ? { botsOnly: true } : {}),
                    });
                } else if (heldStart?.state === "locked") {
                    // Locked: as when Zalo locked the account in this run; exit 4 only when told to.
                    if (!daemonPresence?.lock(heldStart.code ?? null)) {
                        dropLock();
                        process.exit(EXIT_CODE.SESSION_REVOKED);
                    }
                } else if (heldStart?.state === "client_check_required") {
                    // As when Zalo refused a sign-in with its check in this run; exit 4 only when told to.
                    if (!daemonPresence?.clientCheck(heldStart.code ?? null)) {
                        dropLock();
                        process.exit(EXIT_CODE.SESSION_REVOKED);
                    }
                } else if (heldStart) {
                    // Signed out: as when Zalo refused the login in this run; exit 4 only when told to.
                    if (!daemonPresence?.signOut(new Error("the saved login was refused before this start"))) {
                        dropLock();
                        process.exit(EXIT_CODE.SESSION_REVOKED);
                    }
                } else {
                    const api = getApi();
                    attachListenerHandlers(api);
                    // The host takes the session; presence opens the socket now (always-on, the start-up catch-up) or
                    // on the first demand.
                    daemonPresence.start(api);
                }
                // The bot worker, when the account has a bots block and a linked bot.
                buffer.bots.reload();
                console.error(
                    heldStart
                        ? "[mcp] MCP server ready, with no Zalo connection (the account is held off Zalo)."
                        : "[mcp] Zalo listener started. MCP server ready.",
                );
                // This process holds the account's one permitted socket, so it
                // performs the work that needs one on behalf of the CLI:
                // attachment uploads, and the socket stages of `zalo-agent
                // sync`. Otherwise `msg send-file` opens a second session and
                // Zalo kills this one, and a sync cannot run at all while this
                // server is up. Best-effort: a failed channel only costs the
                // fallback. `getApi` rather than an api, because a
                // duplicate-session close rebuilds it under us.
                try {
                    channel = await startDaemonChannel({
                        leaseLost,
                        getApi,
                        accountDir,
                        onLog: (m) => console.error(`[mcp] ${m}`),
                        runners: syncRunners,
                        // The self-heal's lock: a stage and a catch-up never share the socket.
                        lock: stageLock,
                        onStop: shutdown,
                        onStatus: () => health.snapshot(),
                        // `policy set|unset`: applied here, so it counts at once (src/core/policy-store.js).
                        onPolicy: servePolicyRequest,
                        // `db purge`: this daemon is the account's one writer, so the purge runs here.
                        onPurge: async ({ dryRun }) => ({
                            report: await storageJobs.runNow({ dryRun: dryRun !== false }),
                        }),
                        // `db purge-media`: the oldest stored media alone.
                        onMediaPurge: (p) => mediaPurge.serve(p),
                        onMediaCleanup: (p) => mediaCleanup.serve(p),
                        // The fleet controller's usage route: what this server's admin API answers.
                        onUsage: async (p) => ({ account: await usageNow(p) }),
                        // `presence status|wake|park|resume`, and the fleet controller's relay.
                        onPresence: (p) => daemonPresence.serve(p),
                        // The console's routing requests (claims, the staff inbox, routing events).
                        // `ownSent`: the client ids a CLI process of this engine sent with beside the daemon
                        // (src/core/daemon-channel.js reportOwnSends): their echo is the engine's, never typed on a device.
                        onRouting: (p) =>
                            p?.action === "ownSent"
                                ? { noted: buffer.engineIds.noteOther(p.msgIds) }
                                : buffer.router.serve(p),
                        // The account's Zalo Bots: status, reload after a link or an unlink, nudge (the admin API's relay).
                        onBots: (p) => buffer.bots.serve(p),
                        // `session renew`: a renewal link opened by hand (on this port, under publicUrl).
                        onSession: (p) => {
                            if (p?.action !== "renew") throw new Error(`unknown session action "${p?.action}" (renew)`);
                            const r = renewal.openNow({ fresh: Boolean(p.fresh) });
                            const expiry = sessionExpiryFor(activeAcc.ownId);
                            // Due, the new link goes where the automatic one goes (the webhook, the buffer).
                            if (r.issued && sessionThreshold(expiry) !== null) {
                                emitSessionExpiring(
                                    sessionExpiringEvent(activeAcc.ownId, expiry, Date.now(), { fields: r }),
                                );
                            }
                            return { accountId: activeAcc.ownId, ...r, session: expiry };
                        },
                        // An upload, a sync stage, a wait: each holds the socket (refused while yielded or signed out).
                        presenceGate: (o) => daemonPresence.admit(o),
                        // `msg media --deliver link`: a link this daemon serves (on its HTTP port, or 127.0.0.1).
                        onMediaLink: ({ msgId }) =>
                            linkForCachedMessage({
                                row: getMessageById(msgId),
                                scope: scopeOfDir(accountDir),
                                accountId: activeAcc.ownId,
                                hidden: hiddenPolicy.mode === "include" ? null : hidden,
                                links: mediaLinks,
                                ensureServed: ensureMediaServed,
                                policy: mediaPolicy,
                            }),
                        onWait: async (params, signal) => {
                            const cleanThreadId =
                                typeof params?.threadId === "string" && params.threadId.trim()
                                    ? params.threadId.trim()
                                    : null;
                            const consumer =
                                typeof params?.consumer === "string" && params.consumer.trim()
                                    ? params.consumer.trim()
                                    : undefined;
                            const clampedSec = Math.max(1, Math.min(300, Number(params?.timeoutSec) || 55));
                            const explicitSince =
                                typeof params?.since === "number" && Number.isFinite(params.since)
                                    ? params.since
                                    : undefined;
                            const effectiveSince =
                                explicitSince !== undefined
                                    ? explicitSince
                                    : consumer
                                      ? buffer.readCursor(consumer)
                                      : undefined;
                            const { messages, hasMore } = await buffer.waitForMessages({
                                threadId: cleanThreadId,
                                since: effectiveSince,
                                timeoutMs: clampedSec * 1000,
                                signal,
                                clientEvents: params?.clientEvents === true,
                                ...batchParams({ limit: params?.limit, settleMs: params?.settleMs }),
                            });
                            return waitResult({
                                messages,
                                hasMore,
                                cursorWhenEmpty: Math.max(
                                    effectiveSince ?? 0,
                                    Number(buffer._globalCursor) || 0,
                                    buffer.readCursor(consumer),
                                ),
                                decorate: (msg) => {
                                    const threadName = nameCache?.get(String(msg.threadId || ""))?.name || null;
                                    return { ...msg, ...(threadName ? { threadName } : {}) };
                                },
                            });
                        },
                        onMarkRead: async (params) => {
                            const cursorNum = Number(params?.cursor);
                            if (!Number.isInteger(cursorNum) || cursorNum < 0) {
                                throw new Error("cursor must be a non-negative integer");
                            }
                            const consumer =
                                typeof params?.consumer === "string" && params.consumer.trim()
                                    ? params.consumer.trim()
                                    : undefined;
                            const marked = buffer.markRead(cursorNum, consumer);
                            return {
                                marked,
                                readCursor: buffer.readCursor(consumer),
                                consumer: consumer || "default",
                            };
                        },
                    });
                    console.error(`[mcp] Sync & upload channel ready on 127.0.0.1:${channel.port}`);
                } catch (e) {
                    console.error(`[mcp] Daemon channel unavailable: ${e.message}`);
                    console.error("[mcp] Attachment sends open their own session, and `zalo-agent sync` will refuse.");
                }
            } catch (e) {
                dropLock();
                console.error("[mcp] Failed to start listener:", e.message);
                process.exit(1);
            }

            // Started: from here on a write that meets a held database does not end this process.
            keepRunningWhenBusy();

            // Graceful shutdown on SIGINT / SIGTERM
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
            // A lock outliving its process blocks the next launch until the
            // stale-PID check reclaims it, so release it on any exit path.
            process.on("exit", dropLock);

            // Keep process alive (MCP server runs on stdio — process must not exit)
            await new Promise(() => {});
        });

    mcp.command("wait [since]")
        .description(
            "Zero-CPU long-poll on the running MCP server's live message buffer (CLI equivalent of zalo_wait_for_message)",
        )
        .option("--account <id>", "Target a specific registered account ID (default: active account)", parseAccountId)
        .option("-s, --since <cursor>", "Return immediately if a buffered message after this cursor already exists")
        .option("-t, --thread <threadId>", "Only wake on messages from this thread ID")
        .option("--timeout <seconds>", "Maximum seconds to wait before returning timeout (1-300, default: 55)", "55")
        .option(
            "-n, --limit <count>",
            "Return at most this many buffered messages, in order (default: every message already waiting)",
        )
        .option(
            "--settle <ms>",
            `After the first message, wait this long for the rest of a burst (0-${MAX_SETTLE_MS}, default: 0)`,
            "0",
        )
        .option(
            "-c, --consumer <name>",
            "Consumer name whose read cursor is used when --since is omitted (matches zalo_mark_read)",
        )
        .option("--client-events", "Also your own messages, reactions and reads elsewhere (needs `clientEvents` on)")
        .action(async (sinceArg, opts) => {
            const jsonMode = program.opts().json;
            const rawSince = opts.since !== undefined ? opts.since : sinceArg;
            let parsedSince;
            if (rawSince !== undefined) {
                const n = Number(rawSince);
                if (!Number.isInteger(n) || n < 0 || !/^\d+$/.test(String(rawSince).trim())) {
                    error(`Invalid cursor "${rawSince}": must be a non-negative integer.`);
                    process.exit(1);
                }
                parsedSince = n;
            }
            const rawTimeout = Number(opts.timeout);
            if (!Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > 300) {
                error(`Invalid --timeout "${opts.timeout}": must be an integer between 1 and 300 seconds.`);
                process.exit(1);
            }
            const consumer = opts.consumer?.trim() || undefined;
            if (consumer && !/^[A-Za-z0-9._:@-]{1,64}$/.test(consumer)) {
                error(`Invalid --consumer "${consumer}": must be 1-64 characters matching [A-Za-z0-9._:@-].`);
                process.exit(1);
            }
            const limit = opts.limit === undefined ? undefined : Number(opts.limit);
            if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
                error(`Invalid --limit "${opts.limit}": must be a whole number of at least 1.`);
                process.exit(1);
            }
            const settleMs = Number(opts.settle);
            if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > MAX_SETTLE_MS) {
                error(`Invalid --settle "${opts.settle}": must be an integer between 0 and ${MAX_SETTLE_MS} (ms).`);
                process.exit(1);
            }

            let activeAcc;
            try {
                const requestedAccount =
                    opts.account ?? program.opts().account ?? (process.env.ZALO_ACCOUNT?.trim() || undefined);
                activeAcc = selectDaemonAccount(requestedAccount);
            } catch (e) {
                error(`Account selection failed: ${e.message}`);
                process.exit(1);
            }
            const accountDir = getAccountDir(activeAcc.ownId);
            const res = await waitViaDaemon(accountDir, {
                limit,
                settleMs,
                threadId: opts.thread?.trim() || null,
                since: parsedSince,
                timeoutSec: rawTimeout,
                consumer,
                clientEvents: Boolean(opts.clientEvents),
            });
            if (!res) {
                error(
                    `No running MCP server found for account ${activeAcc.ownId}. Start one with: zalo-agent mcp start`,
                );
                process.exit(1);
            }
            if (!res.ok) {
                error(`Wait failed: ${res.error}`);
                process.exit(1);
            }
            output(
                {
                    status: res.status,
                    message: res.message,
                    messages: res.messages,
                    count: res.count,
                    hasMore: res.hasMore,
                    cursor: res.cursor,
                },
                jsonMode,
                () => {
                    if (res.status === "message" && res.messages?.length) {
                        for (const m of res.messages) {
                            // A system event (account_state, login_notice, group_gone, queue_overflow, session_expiring, session_renewed, storage_quota) is no message.
                            if (m.system) {
                                info(`[cursor ${m._cursor}] ${m.type}: ${m.text ?? ""}`);
                                continue;
                            }
                            const label = m.threadName ? `${m.threadName} (${m.threadId})` : m.threadId;
                            success(
                                `[cursor ${m._cursor}] ${m.senderName || m.senderId} in ${label}: ${m.text || `(${m.type})`}`,
                            );
                        }
                        if (res.hasMore) info(`More are waiting: run again with since ${res.cursor}`);
                    } else {
                        info(`Timeout after ${rawTimeout}s (cursor: ${res.cursor})`);
                    }
                },
            );
        });

    mcp.command("mark-read <cursor>")
        .description(
            "Advance a consumer's read cursor in the running MCP server's live buffer (CLI equivalent of zalo_mark_read)",
        )
        .option("--account <id>", "Target a specific registered account ID (default: active account)", parseAccountId)
        .option(
            "-c, --consumer <name>",
            'Consumer name whose read cursor to advance (default: "default"; deletes nothing for other consumers)',
        )
        .action(async (cursorArg, opts) => {
            const jsonMode = program.opts().json;
            const trimmedCursor = String(cursorArg ?? "").trim();
            const parsedCursor = Number(trimmedCursor);
            if (!Number.isInteger(parsedCursor) || parsedCursor < 0 || !/^\d+$/.test(trimmedCursor)) {
                error(`Invalid cursor "${cursorArg}": must be a non-negative integer.`);
                process.exit(1);
            }
            const consumer = opts.consumer?.trim() || undefined;
            if (consumer && !/^[A-Za-z0-9._:@-]{1,64}$/.test(consumer)) {
                error(`Invalid --consumer "${consumer}": must be 1-64 characters matching [A-Za-z0-9._:@-].`);
                process.exit(1);
            }

            let activeAcc;
            try {
                const requestedAccount =
                    opts.account ?? program.opts().account ?? (process.env.ZALO_ACCOUNT?.trim() || undefined);
                activeAcc = selectDaemonAccount(requestedAccount);
            } catch (e) {
                error(`Account selection failed: ${e.message}`);
                process.exit(1);
            }
            const accountDir = getAccountDir(activeAcc.ownId);
            const res = await markReadViaDaemon(accountDir, {
                cursor: parsedCursor,
                consumer,
            });
            if (!res) {
                error(
                    `No running MCP server found for account ${activeAcc.ownId}. Start one with: zalo-agent mcp start`,
                );
                process.exit(1);
            }
            if (!res.ok) {
                error(`Mark-read failed: ${res.error}`);
                process.exit(1);
            }
            output(
                {
                    success: true,
                    marked: res.marked,
                    readCursor: res.readCursor,
                    consumer: res.consumer,
                },
                jsonMode,
                () => {
                    success(
                        `Marked ${res.marked} message(s) read for consumer "${res.consumer}" (readCursor: ${res.readCursor})`,
                    );
                },
            );
        });

    registerMCPWebhookCommands(mcp, program);
    registerMCPApproverCommand(mcp, program);
    registerMCPAgentsCommand(mcp, program);
}
