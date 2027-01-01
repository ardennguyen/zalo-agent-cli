/**
 * Unified listener — combines message, friend, and group events in one WebSocket connection.
 * Production-ready with auto-reconnect and re-login.
 */

import { createWebhookSecretSource } from "../core/webhook-secret.js";
import { appendFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { resolve, join } from "path";
import { getApi, clearSession } from "../core/zalo-client.js";
import { attachHiddenChatControls, hiddenEventView } from "../core/hidden-chats.js";
import { hiddenSetForCli, unlockOrExit } from "../utils/hidden-access.js";
import { readControls } from "../zalo/queues/control-queue.js";
import { success, error, info, warning, output } from "../utils/output.js";
import { resolveWebhookSecret } from "../utils/secrets.js";
import {
    parseAccountId,
    selectDaemonAccount,
    loginDaemonAccount,
    isStartLoginRefused,
    accountLockedCode,
} from "../core/daemon-account.js";
import { updateAccountName, updateAccountProfile } from "../core/accounts.js";
import { CONFIG_DIR, getAccountDir } from "../core/credentials.js";
import { createStartupGate, resolveStartupSettings } from "../core/startup-gate.js";
import { acquireLock, releaseLock } from "../core/lock.js";
import { leaseLost, startDaemonLease } from "../core/fleet-lease.js";
import { exitIfStopHeld } from "../core/stop-hold.js";
import { startMediaMigration } from "../core/media-store.js";
import { startSearchIndexBuilder } from "../core/search-index.js";
import { getMediaLinks, linkForCachedMessage, startTempfileSweeper } from "../core/media-deliver.js";
import { ensureMediaServed } from "../core/media-route.js";
import { resolveMediaDelivery } from "../core/deploy-policy.js";
import { scopeOfDir } from "../core/keystore/keyring.js";
import {
    createStageLock,
    statusViaDaemon,
    configureLogging,
    startDaemonChannel,
    getDaemonStatus,
    stopDaemon,
    spawnDaemonProcess,
} from "../core/daemon-channel.js";
import { createSyncRunners } from "../core/daemon-sync.js";
import { createSocketContext, startEventLoopMonitor } from "../core/daemon-log.js";
import { setUserInfoLogger } from "../zalo/custom/user-info.js";
import { createSocketTap } from "../zalo/listener/socket-tap.js";
import { createSelfHeal } from "../core/self-heal.js";
import { createUndecryptableNotice } from "../core/e2ee-notice.js";
import { clientCheckRecord } from "../core/client-check.js";
import { createLoginNotices, describeLoginNotice } from "../core/login-notice.js";
import { attachSyncSessionCleanup } from "../core/sync-v2/session-cleanup.js";
import { createTrustStore } from "../zalo/trust-store.js";
import { isClientCheckRefusal } from "../zalo/client-check.js";
import { errorCodeOf } from "../zalo/errors.js";
import { createCloudVerifier } from "../core/cloud-verify.js";
import { attachUnknownActs } from "../core/unknown-acts.js";
import { attachVoiceText, voiceTextFile } from "../core/voice-text.js";
import { createReadStateSync, readStateEvent } from "../core/read-state.js";
import { createConversationStateSync } from "../core/conversation-state.js";
import { attachLastOnline } from "../core/last-online.js";
import { groupEventNames, nameFor, personLabel, senderNameFields, startDaemonAliases } from "../core/contact-names.js";
import {
    CONTROL_EVENT_KINDS,
    attachControlEvents,
    describeControlEvent,
    reminderDueOf,
} from "../core/control-events.js";
import {
    clearSyncState,
    dbUsedBytes,
    initDb,
    initDbWhenFree,
    limitBusyWaits,
    getMessageById,
    getPendingSyncGaps,
    getSyncState,
    setSyncState,
} from "../core/db.js";
import {
    againWhenBusy,
    storeLiveMessage,
    refreshLiveMessageIdentities,
    storeLiveDelete,
    deletedForEveryone,
    storeLiveReaction,
    storeLiveUndo,
    storeGroupEvent,
    storeGroupEventRow,
    noteBoardChange,
    notePollMessage,
    storeReceipts,
    isRemovalMessage,
    storeLiveUpdate,
} from "../core/live-store.js";
import { isUpdateMessage } from "../zalo/transfer-sync/message-types.js";
import { downloadSyncedMedia } from "../core/sync-v2/media.js";
import { SyncManager } from "../core/sync.js";
import { keepRunningWhenBusy } from "../core/busy-wait.js";
import { storeWhenFree, whenFree } from "../core/busy-writes.js";
import { describeGap } from "../core/sync-v2/gap-advice.js";
import { createDeliveredReceipts } from "../zalo/receipts.js";
import { envForAccount, resolveWebhookDelivery, resolveWebhookUrl } from "../mcp/mcp-config.js";
import { servePolicyRequest, startPolicyRuntime, touches } from "../core/policy-store.js";
import { checkDiskRoom, describeQuotaEvent, startStorageJobs, startUsageCache } from "../core/storage-quota.js";
import { createMediaCleanup } from "../core/media-cleanup.js";
import { startCloudTailRepair } from "../core/cloud-tail-repair.js";
import { createMediaPurgeRunner, createUsageAnswer } from "../core/media-purge.js";
import { attachAfterLogin } from "../core/after-login.js";
import { applyGroupExit, describeGroupGone, setGroupGoneSink } from "../core/group-exit.js";
import { describeConversationGone, setConversationGoneSink } from "../core/conversation-gone.js";
import { purgeDeadDeliveries, startWebhookDelivery } from "../core/webhook-outbox.js";
import { createDaemonHealth, describeHealth } from "../core/daemon-health.js";
import { describeSessionExpiry, sessionExpiryFor } from "../core/session-expiry.js";
import { describeSessionExpiring, startSessionExpiryWatch } from "../core/session-notice.js";
import { createSocketHost, EXIT_CODE } from "../core/socket-host.js";
import {
    alarmingGapCount,
    createGapTracker,
    HEARTBEAT_MS,
    IDLE_GAP_REASON,
    PARKED_AT_KEY,
    startupGapReason,
} from "../core/listener-lifecycle.js";
import {
    createDaemonPresence,
    presenceConfigFiles,
    describeSocketPolicy,
    presenceTransport,
    resolveDaemonPresence,
} from "../core/daemon-presence.js";
import { createAccountStateTracker, describeAccountState } from "../core/account-state.js";
import {
    kickFile,
    revokedFile,
    writeClientCheckMarker,
    writeLockedMarker,
    writeRevokedMarker,
} from "../core/kick-marker.js";
import { LOG_LEVELS, messageLineMark } from "../core/log-sink.js";
import { priv } from "../core/log-privacy.js";
import { deviceSinceOf } from "../core/device-since.js";
import { describeQueueOverflow } from "../core/overflow-repair.js";

// __ZALO_PKG_VERSION__ is substituted by esbuild in the published bundle (scripts/build.mjs); undefined from source.
const PKG_VERSION =
    typeof __ZALO_PKG_VERSION__ !== "undefined"
        ? __ZALO_PKG_VERSION__
        : JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8")).version;

/** Thread types matching the engine's THREAD_TYPE (src/zalo/enums.js) */
const THREAD_USER = 0;
const THREAD_GROUP = 1;

/** Friend event type → readable label (the listener's FRIEND_EVENT_TYPE numbers) */
const FRIEND_EVENT_LABELS = {
    0: "friend_added",
    1: "friend_removed",
    2: "friend_request",
    3: "undo_request",
    4: "reject_request",
    5: "seen_request",
    6: "blocked",
    7: "unblocked",
    8: "call_blocked",
    9: "call_unblocked",
    10: "unpinned",
    11: "pinned",
    13: "close_friend_added",
    14: "close_friend_removed",
    15: "request_sent",
    16: "friend_list_changed",
    17: "pins_reordered",
    18: "pins_changed",
    19: "phone_number_searched",
    20: "phone_number_search_reminder",
};
const FRIEND_REQUEST_TYPE = 2;

export function registerListenCommand(program) {
    program
        .command("listen")
        .option(
            "--account <id>",
            "Pin this daemon to an exact registered account ID (default: active at startup)",
            parseAccountId,
        )
        .description(
            "Listen for all Zalo events (messages, friend requests, group events) via one WebSocket. In the foreground it stays connected; with --daemon it follows the presence settings (on-demand by default: parks when idle, wakes on demand).",
        )
        .option(
            "-e, --events <types>",
            "Comma-separated event types: message,friend,group,reaction,read (default), plus the opt-in typing (someone is typing), upload (Zalo finished processing a video or file you uploaded), catalog (a product catalog changed on another device), reminder (a DM reminder was created, updated or removed on another device, or a reminder falls due), devices (the account's device list changed), online (a user's last-online time, as Zalo pushes it), settings (this account's own settings, bank accounts, stickers or blocked official accounts changed on another device), conversation (a conversation muted or unmuted, archived or back, its auto-delete time, its block on copying and forwarding, a group's poll or the labels changed on another device), quick-message (a quick message created, edited or deleted on another device), auto-reply (the auto-reply rules changed on another device), emoji-status (a friend, or this account, set or removed the emoji beside the picture) and receipt (how far a person read, or was sent, a conversation)",
            "message,friend,group,reaction,read",
        )
        .option("-f, --filter <type>", "Message filter: user (DM only), group (groups only), all", "all")
        .option("-w, --webhook <url>", "POST each event as JSON to this URL (for n8n, Make, etc.)")
        .option(
            "--webhook-secret <secret>",
            "Sign webhook POSTs: sent as `Authorization: Bearer <secret>` and `X-Zalo-Signature: sha256=<HMAC of the body>`. Prefer the ZALO_WEBHOOK_SECRET[_<ownId>] environment variable: a flag is visible in the process list",
        )
        .option("--no-self", "Exclude self-sent messages")
        .option("--auto-accept", "Auto-accept incoming friend requests")
        .option("--save <dir>", "Save messages locally as JSONL files (one file per thread, e.g. --save ./zalo-logs)")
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
        .option(
            "--include-hidden",
            "Show events of hidden conversations too: asks for the hidden-chat PIN at start (foreground only)",
        )
        .option(
            "--hidden-contentless",
            "Report an event in a hidden conversation as {event, hidden: true}, with no thread id or content",
        )
        .option("--pin-stdin", "Read the hidden-chat PIN for --include-hidden from standard input")
        .option("-d, --daemon", "Run in the background (logs to <accountDir>/daemon.log)")
        .option("--stop", "Stop the running background daemon for this account")
        .option("--status", "Show background daemon status for this account")
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            if (opts.logLevel !== undefined && !LOG_LEVELS.includes(String(opts.logLevel).trim().toLowerCase())) {
                error(`Invalid --log-level "${opts.logLevel}": use one of ${LOG_LEVELS.join(", ")}.`);
                process.exit(1);
            }
            // An empty secret is refused before anything else: see resolveWebhookSecret().
            let cliWebhookSecret;
            try {
                if (opts.webhookSecret !== undefined)
                    cliWebhookSecret = resolveWebhookSecret({ flag: opts.webhookSecret });
            } catch (e) {
                error(e.message);
                process.exit(1);
            }
            let activeAcc;
            try {
                const requestedAccount =
                    opts.account ?? program.opts().account ?? (process.env.ZALO_ACCOUNT?.trim() || undefined);
                activeAcc = selectDaemonAccount(requestedAccount);
            } catch (e) {
                error(e.message);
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
            if (!process.env.ZALO_DAEMON_CHILD)
                for (const w of logging.warnings) console.error(`[listen] [logging] ${w}`);

            // The PIN is asked in the foreground only: a background daemon has no terminal, and a PIN must never
            // ride on its command line.
            if (opts.includeHidden && opts.daemon) {
                error(
                    "--include-hidden asks for the hidden-chat PIN, which a background daemon cannot do. Run " +
                        "`listen --include-hidden` in the foreground, or use --hidden-contentless.",
                );
                process.exit(1);
            }

            // On-demand presence (src/core/daemon-presence.js): a foreground `listen` prints to stdout and is always-on;
            // a background one (`--daemon`) follows the settings. On-demand without the self-heal would lose what
            // arrives while parked, so that pair is refused before anything starts.
            const presenceRole = presenceTransport({
                command: "listen",
                background: Boolean(opts.daemon || process.env.ZALO_DAEMON_CHILD),
            });
            // The settings come from the same layers as `mcp start`: mcp-config.json (`presence`,
            // `accounts.<ownId>.presence`, `<accountDir>/mcp-config.json`) < env < policy. A file a background
            // listener cannot use is refused, as `mcp start` refuses it: the defaults would silently run on-demand.
            const presenceFiles = presenceConfigFiles({ ownId: activeAcc.ownId, accountDir });
            if (presenceFiles.problem && presenceRole !== "stdout") {
                error(`Refusing to start: ${presenceFiles.problem} (its presence settings would be ignored).`);
                process.exit(1);
            }
            const presenceConfig = presenceFiles.config;
            const presenceCheck = resolveDaemonPresence({
                config: presenceConfig,
                ownId: activeAcc.ownId,
                transport: presenceRole,
                selfHeal: opts.selfHeal !== false,
            });
            if (presenceCheck.problem) {
                error(`Refusing to start: ${presenceCheck.problem}`);
                process.exit(1);
            }

            if (opts.daemon && !process.env.ZALO_DAEMON_CHILD) {
                const spawned = await spawnDaemonProcess({ accountDir, args: process.argv.slice(1) });
                if (!spawned.ok) {
                    if (spawned.alreadyRunning) {
                        error(
                            `Another listen daemon is already running for account ${activeAcc.ownId} (PID ${spawned.pid}).`,
                        );
                        info("Stop it first with: zalo-agent listen --stop");
                    } else {
                        error(`Failed to start background listener: ${spawned.error}`);
                        info(`Log file: ${spawned.logPath}`);
                    }
                    process.exit(1);
                }
                output(
                    {
                        accountId: activeAcc.ownId,
                        pid: spawned.pid,
                        channelPort: spawned.channelPort,
                        logPath: spawned.logPath,
                    },
                    jsonMode,
                    () => {
                        success(`Listener started in background for account ${activeAcc.ownId} (PID ${spawned.pid})`);
                        info(`Log file: ${spawned.logPath}`);
                        info("Stop with: zalo-agent listen --stop");
                    },
                );
                return;
            }

            // Leased mode (a pool engine, src/core/fleet-lease.js): only with this engine's lease of the account, and
            // before the lock: a lock another engine holds in the shared folder looks stale from here.
            // Stopped on purpose (src/core/stop-hold.js): a unit's start (a reboot, Restart=always) does not undo it.
            if (exitIfStopHeld({ ownId: activeAcc.ownId, accountDir, log: (m) => console.error(`[listen] ${m}`) }))
                return;
            const daemonLease = startDaemonLease({
                ownId: activeAcc.ownId,
                accountDir,
                log: (m) => console.error(`[listen] ${m}`),
            });
            if (!acquireLock(accountDir)) {
                error(`Another listen daemon is already running for account ${activeAcc.ownId}.`);
                process.exit(1);
            }
            /**
             * Stop the daemon channel and release the lock before an exit that
             * skips the SIGINT path, as `mcp start`'s dropLock() does -- so no
             * channel file or lock is left for the next start to reclaim.
             */
            const dropLock = () => {
                try {
                    channel?.stop();
                } catch {
                    /* not started yet: the socket closed during start-up */
                }
                try {
                    releaseLock(accountDir);
                } catch (e) {
                    console.error(`[listen] Failed to release lock: ${e.message}`);
                }
            };
            daemonLease?.onRelease(dropLock);
            // Spread a fleet's start-up: a random delay and a cap on daemons logging in at once
            // (ZALO_START_JITTER, ZALO_LOGIN_SLOTS; src/core/startup-gate.js). Both off by default.
            const startup = resolveStartupSettings({ env: process.env, ownId: activeAcc.ownId });
            for (const w of startup.warnings) console.error(`[listen] ${w}`);
            const gate = createStartupGate({
                configDir: CONFIG_DIR,
                ownId: activeAcc.ownId,
                settings: startup,
                log: (m) => console.error(`[listen] ${m}`),
            });
            // The cache first, and before the login: a start that has to wait for a database another process holds (a
            // backup), or that gives up, does not sign in to Zalo again and again. A new account's is made after it.
            try {
                const file = join(accountDir, "zalo.db");
                if (existsSync(file)) await initDbWhenFree(file, { log: (l) => console.error(`[listen] ${l}`) });
            } catch (err) {
                releaseLock(accountDir);
                error(`Failed to initialize local DB: ${err.message}`);
                process.exit(1);
            }
            await gate.enter();
            try {
                await loginDaemonAccount(activeAcc);
            } catch (e) {
                gate.leave();
                releaseLock(accountDir);
                const lockedCode = accountLockedCode(e);
                if (lockedCode !== null) {
                    // Zalo locked or restricted the Zalo account itself: exit 4 with the locked marker (a unit does not
                    // restart it; `fleet status` says locked until a person acts).
                    error(`Pinned account login failed: account locked by Zalo (code ${lockedCode}): ${e.message}`);
                    writeLockedMarker(revokedFile(accountDir), { code: lockedCode });
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                }
                error(`Pinned account login failed: ${e.message}`);
                if (isClientCheckRefusal(e)) {
                    // Refused while Zalo asks for a check this client cannot pass: exit 4 with that marker, so a unit
                    // does not try again and again (`fleet status` says client_check_required).
                    writeClientCheckMarker(revokedFile(accountDir), { code: errorCodeOf(e) });
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                }
                if (isStartLoginRefused(e)) {
                    // Zalo refused the saved login: as when it refuses it while listening, exit 4 with the revoked
                    // marker (a unit does not restart it; `fleet status` says signed_out). Anything else: exit 1.
                    writeRevokedMarker(revokedFile(accountDir));
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                }
                process.exit(1);
            }
            // The account's hidden chats (src/core/hidden-chats.js): left out of every event unless --include-hidden
            // (and the PIN, asked now) or --hidden-contentless.
            const listenHidden = await hiddenSetForCli(activeAcc.ownId, getApi());
            if (opts.includeHidden)
                await unlockOrExit(listenHidden, { pinStdin: Boolean(opts.pinStdin), json: jsonMode });
            const listenHiddenMode = opts.includeHidden
                ? "include"
                : opts.hiddenContentless
                  ? "contentless"
                  : "exclude";
            // Media links this daemon hands out over its channel (`msg media --deliver link`): capability links on a
            // 127.0.0.1 listener; `listen` has no config file, so the policy is the environment's and the defaults.
            let listenMediaPolicy = resolveMediaDelivery({ accountId: activeAcc.ownId });
            const mediaLinks = getMediaLinks().configure({
                linkAuth: "capability",
                ttlMs: listenMediaPolicy.linkTtlMs,
                rateLimit: listenMediaPolicy.linkRateLimit,
                log: (line) => console.error(line),
            });
            listenHidden.onChange?.((set) => {
                if (listenHiddenMode === "include") return;
                mediaLinks.revokeWhere((l) => l.threadId !== null && set.isHidden(l.threadId), "its chat was hidden");
            });
            try {
                // Another process that holds the database (a backup) does not stop this loop.
                initDb(join(accountDir, "zalo.db"));
                limitBusyWaits();
                info(`Local database initialized at ${accountDir}/zalo.db`);
                // The search index is built beside the daemon, never inline in a search (src/core/search-index.js).
                startSearchIndexBuilder({ log: (l) => console.error(`[listen] ${l}`) });
                // Media a 2.x install downloaded is sealed in the background, a batch at a time (media-store.js).
                startMediaMigration(activeAcc.ownId, { log: (l) => console.error(`[listen] ${l}`) });
                // Decrypted copies (msg media) expire on time while this daemon runs (src/core/media-deliver.js).
                startTempfileSweeper({ ttlMs: listenMediaPolicy.tempfileTtlMs, accountId: activeAcc.ownId });
                // Logged in and the cache open: the heavy part of start-up is over.
                gate.leave();
            } catch (err) {
                gate.leave();
                releaseLock(accountDir);
                error(`Failed to initialize local DB: ${err.message}`);
                process.exit(1);
            }
            // The runtime policy (src/core/policy-store.js), as `mcp start` reads it: a file that cannot be used stops
            // the start; a change (`policy set`, a file drop) counts at once.
            let onPolicyChanged = () => {};
            let policyRuntime;
            try {
                policyRuntime = startPolicyRuntime({
                    ownId: activeAcc.ownId,
                    onChange: (changed) => onPolicyChanged(changed),
                    log: (l) => console.error(`[listen] ${l}`),
                });
                info(`Runtime policy: ${policyRuntime.describe()}`);
            } catch (err) {
                releaseLock(accountDir);
                error(`The runtime policy cannot be used: ${err.message}`);
                process.exit(1);
            }

            // Gap tracking: a small per-account SyncManager shares zalo.db with
            // this listener so a crash, manual close, or WS drop gets its window
            // recorded, and the owner is told which `sync` run closes it —
            // instead of silently losing whatever arrived while we weren't
            // connected. See reportGap() for why the daemon reports rather than
            // backfilling on its own.
            const syncManager = new SyncManager(getApi(), activeAcc.ownId);
            // Set by SIGINT before anything is torn down. listener.stop() emits
            // closed(1000), which is indistinguishable from a real drop, so
            // without this the shutdown path runs the RECOVERY path: five
            // seconds after the user sees "Stopped", the process re-logged in
            // and opened a fresh socket -- with daemon.lock already released and
            // daemon-channel.json already deleted. The next listen/mcp/sync then
            // took the free lock and the two sessions flapped over code 3000.
            let stopping = false;
            // markConnected() means "coverage is good up to now"; the shared tracker stamps it on a beat only while
            // the socket is actually up (not down, not parked), so a crash mid-outage keeps its window.
            function heartbeat() {
                lifecycle.heartbeat();
            }

            /**
             * Record a window we were not connected for, and tell the owner how
             * to close it.
             *
             * How the daemon self-heals
             * -------------------------
             * A window the socket was down for is first RECORDED here, then
             * closed from Zalo's offline queue -- the way Zalo closes it on
             * every connect. After each handshake the daemon asks each message
             * queue (510_1, 511_1) for everything after the last message it
             * stored, pages until the server says there is no more, and writes
             * what comes back insert-if-absent (src/core/self-heal.js). The gap
             * is resolved only for the window that pull covered; whatever it
             * could not reach stays pending, named with the `sync` command that
             * closes it.
             *
             * Three facts shape it:
             *
             *  - The socket is shared fine. The catch-up runs on this daemon's
             *    own socket while live traffic keeps arriving and being stored;
             *    nothing is stopped or reopened.
             *  - One of OUR stages at a time. It holds the daemon channel's
             *    stage lock, so it waits behind a running `zalo-agent sync`
             *    stage or `msg history` fetch, and a stage arriving meanwhile is
             *    refused (409) rather than run beside it. Two stages sharing the
             *    socket is what is measured to break the restore (the ordering
             *    note in src/commands/sync.js).
             *  - The phone tap is only for the full restore. The offline queue
             *    is served by Zalo's servers; `transfer-sync-v2` (cmd 590) is
             *    the one step that needs "ĐỒNG BỘ NGAY" on the owner's phone,
             *    and the daemon never starts it on its own -- only a
             *    `zalo-agent sync` someone typed does. (The self-heal this
             *    replaces called the retired pullMobileMsg/getCrossDB pair,
             *    MEASURED 2026-09-20 to be unused by Zalo itself: it
             *    announced an attempt, said nothing more, and the gap stayed
             *    pending forever.)
             *
             * With `--no-self-heal` a gap is recorded and reported as before,
             * and closes only when a `sync` run does, via
             * `recordRestoreSuccess(win, {resolveGaps: true})`.
             */
            /** @returns {number|null} the recorded gap's id, or null when none was filed. */
            function reportGap(fromTs, reason, toTs = Date.now()) {
                if (!fromTs) return null;
                const gapId = syncManager.recordGap(fromTs, toTs, reason);
                if (!gapId) return null; // under recordGap's 1-second floor
                // A parked window (on-demand presence) is planned: one quiet line, the self-heal closes it.
                if (reason === IDLE_GAP_REASON) {
                    info(`Parked since ${new Date(fromTs).toISOString()}: catching up from Zalo's offline queue`);
                    return gapId;
                }
                let pendingGaps = [];
                try {
                    pendingGaps = getPendingSyncGaps();
                } catch {
                    // Advice degrades to this gap alone — never worth crashing a listener.
                }
                // recordGap() clamps to MAX_GAP_MS, so re-read the stored row
                // rather than trusting fromTs: a 30-day-old lastConnectedAt is
                // filed as a 14-day gap, and `--from` must match what was filed.
                const stored = pendingGaps.find((g) => String(g.id) === String(gapId));
                const advice = describeGap({
                    fromTs: stored ? Number(stored.fromTs) : fromTs,
                    toTs: stored ? Number(stored.toTs) : toTs,
                    reason,
                    pendingGaps,
                });

                warning(`Coverage gap (${advice.reason}, ${advice.span}): ${advice.from} → ${advice.to}`);
                if (opts.selfHeal !== false) {
                    // The self-heal runs on the next handshake and reports what
                    // it recovered, and what it could not, on its own.
                    info("  Recovering it now from Zalo's offline queue on this socket (no phone tap needed).");
                    info(`  Whatever that cannot reach stays pending for:  ${advice.command}`);
                    return gapId;
                }
                info("  Messages that arrived in that window are not in the local cache.");
                info(`  To restore them:  ${advice.command}`);
                // No longer "stop this daemon first". That run asks this daemon
                // to perform the restore on the socket it already holds, so
                // nothing is torn down -- which matters here more than anywhere,
                // because the stop/start recipe opened a fresh gap of its own
                // while closing this one. The phone tap is NOT removed by that;
                // only the second WebSocket is.
                info("  That run uses this daemon's own socket while it keeps listening, so nothing");
                info('  needs stopping. It does need a tap on "ĐỒNG BỘ NGAY" on your phone.');
                // Load-bearing: recordRestoreSuccess() only clears a gap lying
                // wholly inside the restored window, so a run started from a
                // later date succeeds and leaves this gap pending anyway.
                info("  The gap stays pending until such a run completes.");
                if (advice.allCommand) {
                    info(
                        `  ${advice.otherPending} other gap(s) are also pending — ` +
                            `${advice.allCommand} covers all ${advice.pendingCount}.`,
                    );
                }
                return gapId;
            }

            // On startup, report whatever window we were not connected for.
            //
            // This used to fire only when the process had been down longer than
            // ~30s, on the theory that a quick restart is not worth reporting.
            // That theory is wrong in the one case that matters: a crash under a
            // supervisor restarts in seconds, lands inside the old threshold,
            // and the listener then called markConnected() -- asserting it was
            // caught up over a window it never saw. Messages lost to a 5-second
            // restart are just as lost as messages lost to a 5-minute one, and
            // nothing else would ever have flagged them.
            //
            // The reconnect path never had this gate. recordGap's own 1-second
            // floor is the only threshold worth keeping, so use it here too.
            // Deliberate restarts stay quiet on their own merits: SIGINT stamps
            // markConnected() on the way out, so a clean stop/start reports the
            // true downtime rather than a heartbeat-rounded guess.
            // The coverage bookkeeping `mcp start` uses (src/core/listener-lifecycle.js): down-ness observed from the
            // listener's own events (first drop wins), a park's close planned, the parked window filed on the wake.
            const lifecycle = createGapTracker({
                syncManager,
                reportGap,
                setState: setSyncState,
                deleteState: clearSyncState,
            });
            const lastConnectedAt = syncManager.getLastConnectedAt();
            // A stop or crash while parked left lastConnectedAt at the park stamp: that window is a planned one.
            const parkedStamp = Number(getSyncState(PARKED_AT_KEY)) || null;
            const startupReason = parkedStamp
                ? startupGapReason({ lastConnectedAt, parkedAt: parkedStamp })
                : "startup-gap";
            storeWhenFree(
                "the start-up coverage",
                () => {
                    if (parkedStamp) clearSyncState(PARKED_AT_KEY);
                    if (!reportGap(lastConnectedAt, startupReason)) {
                        // Nothing filed -- no prior connection on record, or a gap under
                        // the floor. Either way we are caught up as of now.
                        syncManager.markConnected();
                    }
                },
                { always: true },
            );
            const heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS);

            const startTime = Date.now();
            let reconnectCount = 0;
            let eventCount = 0;
            const enabledEvents = new Set(opts.events.split(",").map((e) => e.trim()));

            // Delivered receipts (deliveredv2): what Zalo sends when a
            // message arrives -- for our own echoes too. Built
            // once and shared with `mcp start` through src/zalo/receipts.js, so the
            // two listeners cannot drift apart (AGENTS.md §13). `getApi`, not an
            // api: a re-login replaces it. Seen receipts are never sent from here.
            const deliveredReceipts = createDeliveredReceipts({
                getApi,
                enabled: opts.deliveredReceipts !== false,
                log: (line) => console.error(`[listen] ${line}`),
            });

            function uptime() {
                const s = Math.floor((Date.now() - startTime) / 1000);
                const h = Math.floor(s / 3600);
                const m = Math.floor((s % 3600) / 60);
                return h > 0 ? `${h}h${m}m` : `${m}m${s % 60}s`;
            }

            const webhookUrl = resolveWebhookUrl({ accountId: activeAcc.ownId, flag: opts.webhook });
            const webhookSecret = resolveWebhookSecret({
                flag: cliWebhookSecret,
                env: envForAccount("ZALO_WEBHOOK_SECRET", activeAcc.ownId),
            });
            if (webhookSecret && !webhookUrl) {
                warning("A webhook secret is set but no webhook URL: nothing will be signed or sent. Pass -w <url>.");
            }

            // The same durable outbox `mcp start` uses (src/core/webhook-outbox.js): an event is
            // written to disk first and delivered from there, so a receiver that is down costs a
            // backlog (zalo-agent mcp webhook status), not events.
            let webhookDelivery = null;
            /** Start the delivery, or move a running one to the current receiver and settings (a live policy change). */
            const applyWebhook = (url) => {
                const delivery = resolveWebhookDelivery(activeAcc.ownId);
                for (const w of delivery.warnings) warning(w);
                if (!url) {
                    webhookDelivery?.stop();
                    webhookDelivery = null;
                    return;
                }
                if (webhookDelivery) {
                    webhookDelivery.reconfigure({ url, batchSize: delivery.batchSize, maxAgeMs: delivery.maxAgeMs });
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
                        flag: cliWebhookSecret !== undefined ? webhookSecret : null,
                        fallback: webhookSecret,
                    }),
                    batchSize: delivery.batchSize,
                    maxAgeMs: delivery.maxAgeMs,
                    log: (line) => console.error(`[listen] ${line}`),
                });
            };
            if (webhookUrl) applyWebhook(webhookUrl);
            // A policy change counts at once: the media link limits and the webhook are set up again.
            onPolicyChanged = (changed) => {
                console.error(`[listen] Policy changed: ${changed.join(", ")}`);
                if (touches(changed, ["media"])) {
                    listenMediaPolicy = resolveMediaDelivery({ accountId: activeAcc.ownId });
                    mediaLinks.configure({
                        ttlMs: listenMediaPolicy.linkTtlMs,
                        rateLimit: listenMediaPolicy.linkRateLimit,
                    });
                    startTempfileSweeper({ ttlMs: listenMediaPolicy.tempfileTtlMs, accountId: activeAcc.ownId });
                }
                if (touches(changed, ["quota", "retention"])) storageJobs.reschedule();
                if (touches(changed, ["webhook", "webhookBatchSize", "webhookMaxAge"]))
                    applyWebhook(resolveWebhookUrl({ accountId: activeAcc.ownId, flag: opts.webhook }));
                // presence.*: live (a switch to always-on holds the socket now; one to on-demand starts the idle clock).
                daemonPresence?.applyPolicy(changed);
            };

            /** Queue an event for the webhook — never blocks event processing */
            function postWebhook(data) {
                // Only a message has an id that stays the same on a repeat (live, then catch-up);
                // two reactions to one message must both be delivered.
                const key = data.event === "message" && data.msgId ? `message:${data.msgId}` : null;
                webhookDelivery?.enqueue(key, { accountId: activeAcc.ownId, ...data });
            }

            // Setup save directory if --save flag provided
            let saveDir = null;
            if (opts.save) {
                saveDir = resolve(opts.save);
                if (!existsSync(saveDir)) mkdirSync(saveDir, { recursive: true });
                info(`Saving messages to: ${saveDir}`);
            }

            /** Append event to JSONL file (one file per threadId) */
            function saveEvent(data) {
                if (!saveDir || !data.threadId) return;
                const filename = `${data.threadId}.jsonl`;
                const filepath = join(saveDir, filename);
                const line = JSON.stringify({ ...data, savedAt: new Date().toISOString() }) + "\n";
                try {
                    appendFileSync(filepath, line, "utf-8");
                } catch (e) {
                    console.error(`[listen] Save failed: ${e.message}`);
                }
            }

            /** Output event as JSON or human-readable, save locally, then post to webhook */
            function emitEvent(data, humanMsg) {
                // Hidden chats, as the flags say: left out (default), contentless, or shown after the PIN.
                // One without a conversation is about the person it names.
                const view = hiddenEventView(data, listenHidden, listenHiddenMode, {
                    name: data?.event,
                    idOf: (e) => e?.threadId ?? e?.userId,
                });
                if (!view) return;
                if (view.hidden) {
                    data = view;
                    humanMsg = `Something arrived in a hidden conversation (${view.event})`;
                }
                eventCount++;
                if (process.env.ZALO_DAEMON_CHILD === "1") {
                    // In daemon.log an event line is a per-message line: debug, or info while the account's support
                    // access is in force (messageLineMark). What it says (the message text, the names) is private: ids
                    // and the kind in the clear, the rest through priv() (src/core/log-privacy.js).
                    const ids = [
                        data?.threadId ? `in ${data.threadId}` : "",
                        data?.msgId ? `msg ${data.msgId}` : "",
                    ].filter(Boolean);
                    console.error(
                        `${messageLineMark(activeAcc.ownId)}[listen] ${data?.event ?? "event"}${ids.length ? ` ${ids.join(" ")}` : ""}: ` +
                            priv(jsonMode ? JSON.stringify(data) : humanMsg),
                    );
                } else if (jsonMode) {
                    console.log(JSON.stringify(data));
                } else {
                    info(humanMsg);
                }
                saveEvent(data);
                postWebhook(data);
            }

            // Quotas and retention (src/core/storage-quota.js): this daemon holds daemon.lock, so it purges, on its
            // timer and for `db purge` over its channel. A storage_quota event is reported like any other event.
            // group_gone (src/core/group-exit.js): our own exit seen live, a disband found by group info, a
            // keep -> purge switch acted on. Reported like any other event (stdout, webhook, JSONL), never gated.
            setGroupGoneSink((event) => emitEvent(event, describeGroupGone(event)));
            // conversation_gone (src/core/conversation-gone.js): a conversation deleted, a group disbanded, left or
            // removed from; ids only, reported like any other event.
            setConversationGoneSink((e) => {
                const { event, accountId = activeAcc.ownId, ...rest } = e;
                const out = { event, accountId: String(accountId), ...rest };
                emitEvent(out, describeConversationGone(out));
            });
            // The usage, kept in memory and walked in the background (never on this loop), as `mcp start` keeps it. No
            // mediaRoot: `listen` saves into the account's own folder, but a server run for it may have saved into
            // `media.downloadDir`, so the account's config says which folders count (src/core/media-usage.js).
            const usageCache = startUsageCache({
                ownId: activeAcc.ownId,
                dbBytes: () => dbUsedBytes(),
                log: (l) => console.error(`[listen] ${l}`),
            });
            const usageNow = createUsageAnswer({ ownId: activeAcc.ownId });
            const storageJobs = startStorageJobs({
                ownId: activeAcc.ownId,
                emit: (event) => emitEvent(event, describeQuotaEvent(event)),
                log: (l) => console.error(`[listen] ${l}`),
                purgeOutboxDead: (cutoff) => purgeDeadDeliveries(accountDir, cutoff),
                usageCache,
            });
            // `db purge-media` (src/core/media-purge.js): never beside a quota pass.
            const mediaPurge = createMediaPurgeRunner({
                ownId: activeAcc.ownId,
                usageCache,
                exclusive: storageJobs.exclusive,
                log: (l) => console.error(`[listen] ${l}`),
            });
            // "Manage photos and files" (src/core/media-cleanup.js): what an earlier process left goes on now.
            const mediaCleanup = createMediaCleanup({
                ownId: activeAcc.ownId,
                usageCache,
                exclusive: storageJobs.exclusive,
                log: (l) => console.error(`[listen] ${l}`),
            });
            mediaCleanup.resume();
            // Files an engine up to 4.0 fetched from zCloud and scrambled at their end, once (src/core/cloud-tail-repair.js).
            const cloudTailRepair = startCloudTailRepair({
                ownId: activeAcc.ownId,
                exclusive: storageJobs.exclusive,
                log: (l) => console.error(`[listen] ${l}`),
            });
            // account_state (src/core/account-state.js): one word per change, reported like any other event (stdout,
            // webhook, JSONL) and in /status, the same as `mcp start`; detail.presence is the mode presence runs in.
            let daemonPresence = null;
            const accountState = createAccountStateTracker({
                accountId: activeAcc.ownId,
                emit: (event) => emitEvent(event, describeAccountState(event)),
                detail: () => daemonPresence?.detail() ?? { presence: presenceCheck.settings.mode },
            });

            // session_expiring (src/core/session-notice.js): the saved login ends by itself; once per threshold (14, 7,
            // 3, 1 days, ended), reported like any other event (stdout, webhook, JSONL), the same as `mcp start`.
            const sessionWatch = startSessionExpiryWatch({
                ownId: activeAcc.ownId,
                accountDir,
                emit: (event) => emitEvent(event, describeSessionExpiring(event)),
            });

            // login_notice (src/core/login-notice.js): Zalo's sign-in check was turned on, this device was removed, or the
            // account's phone changed; once each, whatever --events says, the same as `mcp start`. Never a sign-out.
            const loginNotices = createLoginNotices({
                accountId: activeAcc.ownId,
                loadIdentity: () => createTrustStore(getAccountDir).load(activeAcc.ownId),
                emit: (event) => emitEvent(event, describeLoginNotice(event)),
            });

            /** Whether --events, --filter or --no-self keep a message off stdout, the webhook and the JSONL. */
            function isMuted(msg) {
                const filteredOut =
                    (opts.filter === "user" && msg.type !== THREAD_USER) ||
                    (opts.filter === "group" && msg.type !== THREAD_GROUP);
                // --no-self hides our own messages from stdout, the
                // webhook and the JSONL -- it does not delete them from
                // the cache. They are half of every conversation.
                return !enabledEvents.has("message") || filteredOut || (!opts.self && msg.isSelf);
            }

            /** " (Name, Name)" for a group event's members, alias first; "" when it names none. */
            function groupEventWho(data) {
                const named =
                    groupEventNames(data)
                        ?.updateMembers?.map((m) => m?.dName || m?.id)
                        .filter(Boolean) ?? [];
                return named.length ? ` (${named.join(", ")})` : "";
            }

            /**
             * A message as `listen` reports it: the event object, and its one-line human form.
             *
             * @param {object} msg - the listener's message event
             * @param {object} [extra] - fields to add, e.g. `{catchUp: true}`
             * @returns {{data: object, human: string}}
             */
            function messageEvent(msg, extra = {}) {
                const rawContent = msg.data.content;
                const isText = typeof rawContent === "string";
                const msgType = msg.data.msgType || null;
                const sender = senderNameFields(msg.data.uidFrom, msg.data.dName);
                // Build readable display: show type + title/href for non-text
                let displayContent;
                if (isText) {
                    displayContent = rawContent;
                } else if (rawContent && typeof rawContent === "object") {
                    const parts = [msgType || "attachment"];
                    if (rawContent.title) parts.push(`"${rawContent.title}"`);
                    if (rawContent.href) parts.push(rawContent.href);
                    displayContent = `[${parts.join(" | ")}]`;
                } else {
                    displayContent = `[${msgType || "non-text"}]`;
                }
                const data = {
                    event: "message",
                    msgId: msg.data.msgId,
                    cliMsgId: msg.data.cliMsgId,
                    threadId: msg.threadId,
                    type: msg.type,
                    isSelf: msg.isSelf,
                    uidFrom: msg.data.uidFrom || null,
                    // The sender as Zalo shows them to this account: the owner's alias first (src/core/contact-names.js);
                    // `senderZaloName` is the name the message carried.
                    dName: sender.senderName,
                    ...sender,
                    msgType,
                    content: rawContent,
                    ...extra,
                };
                const dir = msg.isSelf ? "→" : "←";
                const typeLabel = msg.type === THREAD_USER ? "DM" : "GR";
                const tag = extra.catchUp ? " [catch-up]" : "";
                const who = !msg.isSelf && sender.senderName ? `${sender.senderName}: ` : "";
                return {
                    data,
                    human: `${dir} [${typeLabel}]${tag} [${msg.threadId}] ${who}${displayContent}  (msgId: ${msg.data.msgId})`,
                };
            }

            // One stage at a time on this socket -- the lock the daemon
            // channel's routes hold, shared with this daemon's own catch-up --
            // and one raw reader on the socket for the fields the listener's events drop.
            // Built once, like the receipter: they outlive every re-login.
            const stageLock = createStageLock();
            // See mcp.js: stage progress, event-loop stalls and refused lookups belong in the log too.
            const daemonLog = (m) => console.error(`[listen] ${m}`);
            const loopMonitor = startEventLoopMonitor({
                log: daemonLog,
                context: () => {
                    const held = stageLock.current();
                    return held ? `the ${held.stage} stage was running` : "";
                },
            });
            const socketContext = createSocketContext({ lock: stageLock, monitor: loopMonitor });
            setUserInfoLogger(daemonLog);
            // The owner's aliases, which every line and payload names people by: read at start, on an `alias`
            // control and every 7 days, kept in the account's db. Same in `mcp start` (src/core/contact-names.js).
            const daemonAliases = startDaemonAliases({
                getApi,
                log: daemonLog,
                onOwnProfile: (profile) => updateAccountProfile(activeAcc.ownId, profile),
            });
            // Same health object `mcp start` builds (src/core/daemon-health.js): `listen --status` prints it.
            const health = createDaemonHealth({ kind: "listen", accountId: activeAcc.ownId, version: PKG_VERSION });
            // Planned idle windows (on-demand presence) are not worth a warning; everything else is.
            health.setSource("gaps", () => alarmingGapCount(getPendingSyncGaps()));
            health.setSource("stage", () => stageLock.current());
            health.setSource("accountState", () => accountState.current());
            health.setSource("webhook", () => webhookDelivery?.status() ?? null);
            health.setSource("session", () => sessionExpiryFor(activeAcc.ownId));
            health.setSource("presence", () => daemonPresence?.snapshot() ?? null);
            health.setSource("loginNotices", () => loginNotices.active());
            // What was recorded about Zalo's sign-in check (src/core/client-check.js).
            health.setSource("clientCheck", () => clientCheckRecord(activeAcc.ownId));
            const sessionLine = describeSessionExpiry(sessionExpiryFor(activeAcc.ownId));
            if (sessionLine) console.error(`[listen] ${sessionLine}`);
            // On-demand presence: when this daemon holds the account's socket (src/core/daemon-presence.js, shared
            // with `mcp start`). Built before the socket host, which it drives through park/wake.
            try {
                daemonPresence = createDaemonPresence({
                    ownId: activeAcc.ownId,
                    config: presenceConfig,
                    transport: presenceRole,
                    selfHeal: opts.selfHeal !== false,
                    configDir: CONFIG_DIR,
                    log: (line) => console.error(`[listen] ${line}`),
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
                error(`Refusing to start: ${e.message}`);
                process.exit(1);
            }
            {
                const p = daemonPresence.settings;
                info(
                    `Presence: ${p.mode}${daemonPresence.forced ? ` (${daemonPresence.forced})` : ""}` +
                        (p.mode === "on-demand"
                            ? `: parks after ${Math.round(p.idleTimeoutMs / 1000)}s with no demand, ` +
                              `never within ${Math.round(p.minConnectedMs / 1000)}s of a connect`
                            : ""),
                );
                info(describeSocketPolicy(p, { exitOnSignedOut: daemonPresence.exitOnSignedOut }));
            }
            const socketTap = createSocketTap({ log: (line) => console.error(`[listen] ${line}`) });
            // The socket stages this daemon runs: the channel's (`zalo-agent sync`) and its own after-login restore.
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
                onSelfName: (name) => updateAccountName(activeAcc.ownId, name),
            });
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
            // Read state other devices report -- a conversation read on the
            // phone, an unread mark set or cleared there -- which the listener's events
            // drop. Stored always, like reactions; printed only with
            // `--events read`. It rides the tap, which re-arms on every socket.
            createReadStateSync({
                tap: socketTap,
                ownId: activeAcc.ownId,
                log: (line) => console.error(`[listen] ${line}`),
                onChange: (change) => {
                    if (!enabledEvents.has("read")) return;
                    const { data, human } = readStateEvent(change);
                    emitEvent(data, human);
                },
            });
            // Archived, muted, labelled, auto-delete, pins and unread marks: read again after a handshake and kept
            // current from the controls (src/core/conversation-state.js). `--events conversation` prints the controls
            // themselves. Same in `mcp start`.
            createConversationStateSync({ tap: socketTap, getApi, log: (line) => console.error(`[listen] ${line}`) });
            // The cloud queue, kept current when the server says it may be stale (cmd 621): bounded, read-only,
            // never beside another stage (src/core/cloud-verify.js). Same in `listen` and `mcp start`.
            // Sync sessions a dead run left open on the phone, released when the socket connects and no sync runs.
            // Same in `listen` and `mcp start` (src/core/sync-v2/session-cleanup.js).
            const syncCleanup = attachSyncSessionCleanup({
                tap: socketTap,
                getApi,
                accountDir,
                lock: stageLock,
                log: (line) => console.error(`[listen] ${line}`),
            });
            createCloudVerifier({
                tap: socketTap,
                getApi,
                lock: stageLock,
                log: (line) => console.error(`[listen] ${line}`),
            });
            // The control actions the server sends that nobody handles, named once in the account folder
            // (src/core/unknown-acts.js). Same in `listen` and `mcp start`.
            attachUnknownActs({
                tap: socketTap,
                file: join(accountDir, "unknown-acts.json"),
                log: (line) => console.error(`[listen] ${line}`),
            });
            // The text of a voice message Zalo transcribed arrives as a control push; it is kept in the account
            // folder for `read run voice-transcript` (src/core/voice-text.js). Same in `listen` and `mcp start`.
            attachVoiceText({
                tap: socketTap,
                file: voiceTextFile(accountDir),
                log: (line) => console.error(`[listen] ${line}`),
            });
            // A catalog changed, a DM reminder created, edited or removed, the device list changed, a conversation
            // muted, archived, labeled or its auto-delete changed, a quick message changed, on another device
            // (src/core/control-events.js): the reminder is stored or dropped in the cache whatever --events says;
            // the events are printed only when asked for (`catalog`, `reminder`, `devices`, `settings`,
            // `conversation`, `quick-message`). Same in `mcp start`.
            // Hidden chats hidden, unhidden or their PIN changed or removed on another device (601 `hidden_chat`).
            // Same in `listen` and `mcp start`.
            attachHiddenChatControls({ tap: socketTap, set: listenHidden, getApi, readControls });
            attachControlEvents({
                tap: socketTap,
                ownId: activeAcc.ownId,
                getApi,
                log: (line) => console.error(`[listen] ${line}`),
                onEvent: (ev) => {
                    if (ev.event === "devices_changed") loginNotices.noteDevices(ev.control?.devices, ev.ts);
                    const kind = CONTROL_EVENT_KINDS[ev.event];
                    if (kind && enabledEvents.has(kind)) emitEvent(ev, describeControlEvent(ev));
                },
            });
            // A user's last-online time as Zalo pushes it (602 online_status): kept in the cache whatever --events
            // says, for `friend last-online --cached`; printed with `--events online`. Same in `mcp start`.
            attachLastOnline({
                tap: socketTap,
                log: (line) => console.error(`[listen] ${line}`),
                onEvent: (ev) => {
                    if (!enabledEvents.has("online")) return;
                    emitEvent(ev, `Online: ${ev.userId} at ${new Date(ev.lastOnline).toLocaleString()}`);
                },
            });
            // End-to-end encrypted messages this client cannot read: the first is named in the log, the rest counted.
            const undecryptable = createUndecryptableNotice({ log: (line) => console.error(`[listen] ${line}`) });
            /** How far people read, or were sent, a conversation, one event each. */
            const emitReceipts = (moved) => {
                if (!enabledEvents.has("receipt")) return;
                for (const { msgId, ...r } of moved) {
                    emitEvent(
                        { event: "receipt", ...r, upToMsgId: msgId },
                        `${r.status === "seen" ? "Seen" : "Delivered"} by ${personLabel(r.userId)} up to ${msgId} in ${r.threadId}`,
                    );
                }
            };
            const selfHeal = createSelfHeal({
                getApi,
                tap: socketTap,
                lock: stageLock,
                enabled: opts.selfHeal !== false,
                log: (line) => console.error(`[listen] ${line}`),
                // Coverage never spans a device change (src/core/device-since.js): read on each run, so a
                // re-login's new device id counts from the next handshake. Same in `mcp start`.
                deviceSince: () => deviceSinceOf(activeAcc.ownId, getApi()),
                // Zalo dropped part of a queue: reported like any other event (stdout, webhook, JSONL).
                onNotice: (event) => emitEvent(event, describeQueueOverflow(event)),
                // What was read meanwhile, here on another device and by others, asked again after such a loss.
                onRefreshed: ({ reads, moved }) => {
                    for (const change of enabledEvents.has("read") ? reads : []) {
                        const { data, human } = readStateEvent(change);
                        emitEvent(data, human);
                    }
                    emitReceipts(moved);
                },
                // A catch-up finished: on-demand presence ends its start-up and pulse holds. Same in `mcp start`.
                onRun: ({ ms }) => daemonPresence?.noteCatchUpDone({ ms }),
                // A message recovered after a drop reaches stdout, the JSONL and
                // the webhook as a live one would, marked so a consumer can tell.
                // One from an old gap (`old`) is only stored: nobody is to answer it now (#86).
                onRecovered: (items, { old = false } = {}) => {
                    for (const { msg } of items) notePollMessage(msg);
                    if (old) return;
                    for (const { msg } of items) {
                        if (isMuted(msg)) continue;
                        // `recovered` with its original time: the webhook sends it behind every live event.
                        const ts = Number(msg.data?.ts);
                        const { data, human } = messageEvent(msg, {
                            catchUp: true,
                            recovered: true,
                            ...(Number.isFinite(ts) && ts > 0 ? { timestamp: ts } : {}),
                        });
                        emitEvent(data, human);
                    }
                },
            });

            /** Attach ALL handlers (data + lifecycle) to current API listener */
            function attachAllHandlers(api) {
                health.attach(api.listener);
                daemonAliases.attach(api.listener);
                // --- Message events ---
                // Registered unconditionally. --events, --filter and --no-self
                // decide what is PRINTED, forwarded and saved as JSONL -- never
                // what is stored. They used to gate the handler itself, so
                // `listen --filter group` silently kept every DM out of the
                // cache and `listen --events group` stored no messages at all,
                // while the docs promised the flags only shaped the output.
                // A message missed live has no reliable way back: the phone
                // hands a transfer sync only what a web session was NOT
                // connected for.
                {
                    api.listener.on("message", async (msg) => {
                        // A message Zalo re-sent (534) that is already stored was announced when it was stored;
                        // self-heal owns re-pushes, so it is not printed or posted twice.
                        if (selfHeal.isRepeatedRepush(msg)) {
                            heartbeat();
                            return;
                        }
                        undecryptable.note(msg);
                        const mute = isMuted(msg);

                        // A "delete for me" frame rides the message channel but
                        // removes a message rather than adding one, so it is
                        // reported as the removal it is -- never as an incoming
                        // message, which would have a webhook receiver acting on
                        // a msgId that names only the notification.
                        if (isRemovalMessage(msg.data)) {
                            const remove = (tries) => {
                                const r = storeLiveDelete(msg, { inOrder: true });
                                if (againWhenBusy(r, tries, remove)) return;
                                // Someone (a group's owner or admin) deleted it for the whole conversation.
                                const { everyone, removedBy } = deletedForEveryone(msg.data);
                                if (!mute) {
                                    emitEvent(
                                        {
                                            event: everyone ? "deleted_for_everyone" : "deleted_for_me",
                                            threadId: msg.threadId,
                                            msgId: r.msgId ?? null,
                                            ...(everyone && { removedBy }),
                                            applied: r.stored,
                                        },
                                        r.stored
                                            ? `${everyone ? `Deleted for everyone by ${removedBy ?? "?"}` : "Deleted for me"}: ${r.msgId} in ${msg.threadId}` +
                                                  (r.mediaRemoved ? " (media removed)" : "")
                                            : `Delete for me could not be applied: ${r.reason}`,
                                    );
                                }
                                if (!r.stored) console.error(`[listen] delete-for-me not applied: ${r.reason}`);
                            };
                            remove(0);
                            heartbeat();
                            return;
                        }

                        // Nor is an update of an earlier message (a live location ended) a message.
                        if (isUpdateMessage(msg.data)) {
                            const update = (tries) => {
                                const r = storeLiveUpdate(msg, { inOrder: true });
                                if (againWhenBusy(r, tries, update) || !r.stored || mute) return;
                                const { msgId, change } = r;
                                emitEvent(
                                    { event: "message_changed", threadId: msg.threadId, msgId, change },
                                    `Changed: ${msgId} in ${msg.threadId} (${change.replaceAll("_", " ")})`,
                                );
                            };
                            update(0);
                            heartbeat();
                            return;
                        }

                        if (!mute) {
                            const { data, human } = messageEvent(msg);
                            emitEvent(data, human);
                        }
                        heartbeat();

                        // One writer for live traffic: storeLiveMessage is the
                        // same function a running mobile sync uses, so a row
                        // written here is indistinguishable from a restored one,
                        // and the type vocabulary (photo, not chat.photo) is
                        // shared with it.
                        const store = (tries) => {
                            const stored = storeLiveMessage(msg, { inOrder: true });
                            if (!stored.stored) {
                                const later = againWhenBusy(stored, tries, store);
                                console.error(`[listen] message not stored${later ? " yet" : ""}: ${stored.reason}`);
                                return;
                            }
                            if (stored.removed) return;
                            notePollMessage(msg);
                            refreshLiveMessageIdentities(api, msg, {
                                onSelfName: (name) => updateAccountName(activeAcc.ownId, name),
                                log: (line) => console.error(`[listen] ${line}`),
                            }).catch((err) => console.error(`[listen] identity refresh failed: ${err.message}`));
                            // Fetch through the SAME downloader the mobile sync
                            // uses: it brings the request deadline, the
                            // expiry-vs-throttling classification and the shared
                            // per-conversation folders. The row is already stored
                            // with has_attachment, so the downloader finds it by
                            // query. Fire and forget -- a slow CDN must never stall
                            // event processing.
                            if (stored.info.hasAttachment) {
                                downloadSyncedMedia({
                                    api,
                                    accountDir,
                                    threadId: String(msg.threadId),
                                    limit: 5,
                                    concurrency: 2,
                                }).catch((err) => console.error(`[listen] media download failed: ${err.message}`));
                            }
                        };
                        store(0);
                    });
                }

                // Subscribed AFTER the storing handler above, so the write has
                // always happened first; the receipt handler only queues, and
                // can neither throw into the socket loop nor hold the write up.
                // Here rather than at start-up because re-login calls this
                // function again with a new listener.
                deliveredReceipts.attach(api.listener);

                // Also after the storing handler, and here for the same reason:
                // the tap reads the envelope fields the listener's events drop, and the
                // self-heal moves its cursor only past a row already written,
                // then catches up on every handshake this listener makes.
                socketTap.attach(api.listener);
                selfHeal.attach(api.listener);

                // A pin of a 1-1 conversation comes as a friend event; its board is then stale, whatever --events says.
                api.listener.on(
                    "friend_event",
                    whenFree("a friend event", (event) => noteBoardChange(event)),
                );

                // --- Friend events ---
                if (enabledEvents.has("friend")) {
                    api.listener.on("friend_event", async (event) => {
                        const label = FRIEND_EVENT_LABELS[event.type] || "friend_unknown";
                        const data = {
                            event: label,
                            act: event.act ?? null,
                            // The other person, whoever of the two did it.
                            threadId: event.threadId,
                            isSelf: event.isSelf,
                            ...(event.catchUp ? { catchUp: true } : {}),
                            data: event.data,
                            // Alias first, as Zalo shows the person (src/core/contact-names.js).
                            name: nameFor(event.threadId, event.data?.dName ?? event.data?.displayName ?? null),
                        };
                        const humanMsg =
                            event.type === FRIEND_REQUEST_TYPE
                                ? `Friend request ${event.isSelf ? "to" : "from"} ${personLabel(event.threadId, event.data.dName ?? event.data.displayName)}: "${event.data.message || ""}"`
                                : `${label} — ${personLabel(event.threadId)}`;
                        emitEvent(data, humanMsg);

                        // Auto-accept incoming friend requests
                        if (opts.autoAccept && event.type === FRIEND_REQUEST_TYPE && !event.isSelf) {
                            try {
                                await api.acceptFriendRequest(event.data.fromUid);
                                success(`Auto-accepted friend request from ${event.data.fromUid}`);
                            } catch (e) {
                                error(`Auto-accept failed: ${e.message}`);
                            }
                        }
                    });
                }

                // --- Typing and upload events (opt-in) ---
                // Not in the default --events: typing is constant noise, and upload
                // only matters to a caller that is uploading. Neither is stored.
                // the listener also emits `cipher_key`, the session's key material; it is
                // deliberately never subscribed to, so it can reach no log, file or webhook.
                if (enabledEvents.has("typing")) {
                    api.listener.on("typing", (t) => {
                        emitEvent(
                            {
                                event: "typing",
                                // "typing", or "fsending": the peer is sending a file. Our own devices' typing never
                                // arrives here (the listener drops it, as Zalo does).
                                action: t.action ?? "typing",
                                threadId: t.threadId,
                                isGroup: t.type === THREAD_GROUP,
                                uid: t.data?.uid ?? null,
                                name: nameFor(t.data?.uid),
                                isSelf: Boolean(t.isSelf),
                                isPC: Boolean(t.data?.isPC),
                                data: t.data,
                            },
                            `${t.action === "fsending" ? "Sending a file" : "Typing"}: ${personLabel(t.data?.uid)} in ${t.threadId}`,
                        );
                    });
                }
                if (enabledEvents.has("upload")) {
                    api.listener.on("upload_attachment", (u) => {
                        emitEvent(
                            { event: "upload_attachment", fileId: u?.fileId ?? null, fileUrl: u?.fileUrl ?? null },
                            `Upload finished: ${u?.fileId ?? "?"}`,
                        );
                    });
                }

                // --- Group events ---
                // Also ungated for storage, for the same reason: with the
                // default --events, being removed from a group was never
                // recorded, so its local copy stayed invisible to `conv forget
                // --orphans`, and a pin or note change never marked its board
                // stale. Both are durable state; only the printing is optional.
                const onGroupEvent = (event) => {
                    // Pin, unpin, note, poll and reminder changes: flag the
                    // board stale so the next sync-boards refetches it. The
                    // event carries a delta, not the item's full shape.
                    const board = noteBoardChange(event);
                    // Leaving or being removed means this conversation is no
                    // longer ours. Flag it so it surfaces as an orphan;
                    // deleting the local copy stays an explicit decision. Any
                    // later event about it (a rejoin) clears the flag. Our uid
                    // is what tells being removed from removing someone else
                    // -- mcp.js passes it too.
                    const gone = storeGroupEvent(event, { ownId: activeAcc.ownId });
                    // A gone group's later events are skipped until a join names us (as Zalo does).
                    if (gone.ignored) return;
                    // Our own exit: purge the group's history, or keep it flagged (groups.onLeave, read now). The
                    // group_gone event goes out through the sink set at start.
                    if (gone.gone) {
                        applyGroupExit({
                            ownId: activeAcc.ownId,
                            threadId: gone.threadId,
                            reason: gone.reason,
                            at: gone.at,
                        }).catch((e) => console.error(`[listen] group exit of ${gone.threadId} failed: ${e.message}`));
                    }
                    // The system line itself, as the row a sync would restore (not for an exit: the delete
                    // marker covers it). Stored whatever --events says: output flags never gate storage.
                    const row = gone.gone ? { stored: false } : storeGroupEventRow(event, { ownId: activeAcc.ownId });
                    if (!row.stored && row.reason && row.reason !== "not a system-line event") {
                        console.error(`[listen] group event not stored: ${row.reason}`);
                    }
                    if (event.act === "remind_topic" && enabledEvents.has("reminder")) {
                        const due = reminderDueOf(event.data, { threadId: event.threadId, threadType: "group" });
                        emitEvent({ ...due, ...(event.catchUp ? { catchUp: true } : {}) }, describeControlEvent(due));
                    }
                    if (!enabledEvents.has("group")) return;
                    emitEvent(
                        {
                            event: `group_${event.type}`,
                            // The server's own name of the change, for one with no `type` of its own here.
                            act: event.act ?? null,
                            threadId: event.threadId,
                            isSelf: event.isSelf,
                            ...(event.catchUp ? { catchUp: true } : {}),
                            // Members and actor named alias first; the stored system line keeps what Zalo sent.
                            data: groupEventNames(event.data),
                        },
                        `Group: ${event.type === "unknown" ? event.act : event.type} — ${event.threadId}${groupEventWho(event.data)}`,
                    );
                    if (board.stale) {
                        emitEvent(
                            { event: "board_changed", threadId: board.threadId, type: event.type },
                            `Board changed in ${board.threadId} (${event.type}) — run sync-boards to refresh`,
                        );
                    }
                };
                // Said once: while another process holds the database it waits (src/core/busy-writes.js), as do the
                // reactions and the receipts below.
                api.listener.on("group_event", whenFree("a group event", onGroupEvent));

                // --- Reaction events ---
                // Storage is NOT gated on --events. Reactions exist only on
                // this socket -- the mobile sync payload has no reaction field
                // -- and the default
                // --events value does not include them, so gating the write
                // meant a plain `zalo-agent listen` permanently lost every
                // reaction it watched go past. --events decides what you SEE.
                const onReaction = (reaction) => {
                    const r = storeLiveReaction(reaction);
                    if (!r.stored && r.reason) console.error(`[listen] reaction not stored: ${r.reason}`);
                    if (!enabledEvents.has("reaction")) return;
                    if (!opts.self && reaction.isSelf) return;
                    // Name the icon and the message. "Reaction in <thread>" was
                    // true of a reaction stored against the wrong message, a
                    // removal that deleted nothing, and a working one alike.
                    const on = r.msgIds?.filter(Boolean).join(",") || "?";
                    const what = r.removing
                        ? `Reactions cleared on ${on} (${r.changed} removed)`
                        : `Reaction ${r.icon} on ${on}`;
                    emitEvent(
                        {
                            event: "reaction",
                            threadId: reaction.threadId,
                            isSelf: reaction.isSelf,
                            isGroup: reaction.isGroup,
                            removing: r.removing ?? null,
                            changed: r.changed ?? null,
                            // Who reacted, alias first (src/core/contact-names.js).
                            ...senderNameFields(reaction.data?.uidFrom, reaction.data?.dName),
                            data: reaction.data,
                        },
                        `${what} in ${reaction.threadId}${reaction.data?.uidFrom ? ` by ${personLabel(reaction.data.uidFrom, reaction.data.dName)}` : ""}`,
                    );
                };
                api.listener.on("reaction", whenFree("a reaction", onReaction));

                // --- Delivery receipts ---
                // The sync establishes msgStatus per message; without these it
                // goes stale the moment the restore finishes. Always on: this is
                // durable state, not the typing/presence noise it resembles.
                // Printed with `--events receipt`: how far each person read, or was sent, a conversation.
                const receipts = whenFree("a receipt", (m, status) =>
                    emitReceipts(storeReceipts(m, status, { ownId: activeAcc.ownId }).moved),
                );
                api.listener.on("delivered_messages", (m) => receipts(m, 4));
                api.listener.on("seen_messages", (m) => receipts(m, 5));

                // --- Undo / recall ---
                // Always on, regardless of --events. A recall is the sender
                // withdrawing a message; a cache that keeps the text readable
                // afterwards is retaining something they took back. This is the
                // one event that must never be opt-in.
                api.listener.on("undo", function onUndo(u, tries = 0) {
                    const r = storeLiveUndo(u, { inOrder: true });
                    if (againWhenBusy(r, tries, (n) => onUndo(u, n))) return;
                    // The recalled id comes from content, not from the
                    // notification's own msgId -- printing the latter named a
                    // message nobody had ever seen.
                    const target = r.msgId ?? String(u?.data?.content?.globalMsgId ?? "");
                    emitEvent(
                        { event: "undo", threadId: u?.threadId, isSelf: u?.isSelf, msgId: target, applied: r.stored },
                        `Recalled message ${target} in ${u?.threadId}${r.mediaRemoved ? " (media removed)" : ""}`,
                    );
                    if (!r.stored && r.reason) console.error(`[listen] recall not applied: ${r.reason}`);
                });

                // --- Lifecycle events (MUST be on same listener for reconnect to work) ---
                api.listener.on("connected", () => {
                    socketContext.markUp();
                    if (reconnectCount > 0) {
                        info(`Reconnected (#${reconnectCount}, uptime: ${uptime()}, events: ${eventCount})`);
                    }
                    // Driven by observed socket state, NOT by reconnectCount.
                    // reconnectCount is incremented only in the `closed` handler,
                    // and `closed` never fires for a code on the server's
                    // close_and_retry_codes list -- the listener emits `disconnected`,
                    // retries internally, then emits `connected`. Those codes ARE
                    // the recoverable ones, so on the common drop path the old
                    // guard was always false: no gap was filed, and markConnected()
                    // below then asserted coverage over the whole outage. Messages
                    // lost to an ordinary reconnect were lost silently and for
                    // good, because `sync` is driven off exactly this advice. The tracker files
                    // the outage (reportGap from when it went down) before it claims coverage.
                    lifecycle.noteUp();
                });

                api.listener.on("disconnected", (code, _reason) => {
                    if (stopping) return;
                    // A park's close (on-demand presence) is planned, like a shutdown's.
                    if (socketHost.isParking() || socketHost.isParked()) return;
                    // After a kick the socket host has already said why it is not reconnecting.
                    if (socketHost.kicked()) return;
                    warning(`Disconnected (code: ${code}). Auto-retrying... (${socketContext.describe()})`);
                    // First drop wins: a flapping socket that emits several
                    // `disconnected` before one `connected` is ONE outage, and the
                    // gap must span from the start of it (the tracker keeps the first).
                    if (!lifecycle.isDown()) reconnectCount++;
                    lifecycle.noteDown();
                });

                // There is no `closed` handler on purpose. Keeping this socket alive is the socket
                // host's job (src/core/socket-host.js, shared with `mcp start`): it retries by Zalo's own
                // rules, treats a duplicate session as the end, and logs in again only when the session
                // was refused. The `closed` ladder this replaced reconnected on a duplicate session and
                // so evicted the other one again and again.

                api.listener.on("error", (_err) => {
                    // WS errors are followed by close/disconnect — don't crash
                });
            }

            // The one place that keeps the socket alive, shared with `mcp start`.
            const socketHost = createSocketHost({
                log: (level, message) =>
                    level === "error" ? error(message) : level === "warn" ? warning(message) : info(message),
                // The supervisor's states reach presence, health and account_state through one place.
                health: { noteSocketState: (state) => daemonPresence.noteSocketState(state) },
                // On-demand: a kick by another session of this login yields (the daemon stays up, refusing requests
                // until `presence resume`); a park marks its close as planned before the supervisor stops.
                yieldOnKick: () => daemonPresence.yieldOnKick(),
                onParking: () => daemonPresence.onParking(),
                isStopping: () => stopping,
                anomalyFile: join(accountDir, "sock-anomaly.json"),
                kickFile: kickFile(accountDir),
                relogin: async () => {
                    clearSession();
                    await loginDaemonAccount(activeAcc);
                    const newApi = getApi();
                    // Attach ALL handlers to the NEW api (including lifecycle), and repoint the
                    // SyncManager at it so its bookkeeping runs against a live, authenticated client.
                    syncManager.api = newApi;
                    attachAllHandlers(newApi);
                    return newApi;
                },
                onKicked: () => {
                    // Said before the exit: the account is not coming back by itself.
                    accountState.note("kicked", { exitCode: EXIT_CODE.KICKED });
                    mediaLinks.revokeAll("the session ended");
                    dropLock();
                    process.exit(EXIT_CODE.KICKED);
                },
                onRevoked: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    error(
                        `Zalo keeps refusing the saved login (${e?.message ?? e}): another browser or device took ` +
                            "the web login. Add the account again by QR (`zalo-agent login`).",
                    );
                    // Signed out: the daemon stays up (status, a QR re-add) and refuses requests; exit 4 only with
                    // ZALO_EXIT_ON_SIGNED_OUT[_<ownId>]=1.
                    if (daemonPresence.signOut(e)) return;
                    accountState.note("login_needed", { exitCode: EXIT_CODE.SESSION_REVOKED });
                    // Left for `fleet status` and the fleet controller: this stop is a refused login (`signed_out`).
                    writeRevokedMarker(revokedFile(accountDir));
                    dropLock();
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                },
                onLocked: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    const code = accountLockedCode(e);
                    error(
                        `Zalo locked or restricted this Zalo account (code ${code ?? "?"}): ${e?.message ?? e}. Its ` +
                            "owner contacts Zalo support, then adds the account again by QR (`zalo-agent login`).",
                    );
                    // Kept for the next start either way: `fleet status` says locked until a new login.
                    writeLockedMarker(revokedFile(accountDir), { code });
                    // Locked: the daemon stays up (status, a QR re-add) and refuses requests; exit 4 only with
                    // ZALO_EXIT_ON_SIGNED_OUT[_<ownId>]=1.
                    if (daemonPresence.lock(code)) return;
                    accountState.note("locked", { exitCode: EXIT_CODE.SESSION_REVOKED, ...(code ? { code } : {}) });
                    dropLock();
                    process.exit(EXIT_CODE.SESSION_REVOKED);
                },
                onClientCheck: (e) => {
                    mediaLinks.revokeAll("the session ended");
                    const code = errorCodeOf(e) ?? null;
                    error(e?.message ?? String(e));
                    // Kept for the next start either way: `fleet status` says client_check_required until a take-back.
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

            // --- Initial start ---
            try {
                loginNotices.start();
                const api = getApi();
                attachAllHandlers(api);
                // The host takes the session; presence opens the socket now (always-on, the start-up catch-up) or
                // on the first demand.
                daemonPresence.start(api);
                daemonAliases.refreshNow("start").catch(() => {});

                info("Listening for Zalo events... Press Ctrl+C to stop.");
                info(`Events: ${opts.events}`);
                if (opts.filter !== "all") info(`Message filter: ${opts.filter}`);
                if (webhookUrl) info(`Webhook: ${webhookUrl}${webhookSecret ? " (signed)" : ""}`);
                if (saveDir) info(`Save dir: ${saveDir} (JSONL per thread)`);
                if (opts.autoAccept) info("Auto-accept friend requests: ON");
                info(
                    opts.deliveredReceipts !== false
                        ? "Delivered receipts: ON (opt out with --no-delivered-receipts). Seen receipts: never sent."
                        : "Delivered receipts: OFF. Seen receipts: never sent.",
                );
                info(
                    opts.selfHeal !== false
                        ? "Self-heal: ON — after a drop or restart, missed messages come back from Zalo's offline queue on this socket, no phone tap (opt out with --no-self-heal)."
                        : "Self-heal: OFF — a coverage gap stays pending until `zalo-agent sync` closes it.",
                );
            } catch (e) {
                error(`Listen failed: ${e.message}`);
                process.exit(1);
            }

            // This daemon owns the account's one permitted WebSocket, so it
            // also does the work that needs one: a `msg send-file` in another
            // terminal, or the socket stages of `zalo-agent sync`, would
            // otherwise open a second session and Zalo would evict this one
            // mid-conversation. The sync stages are the reason the gap advice
            // above no longer says "stop this daemon first".
            //
            // Failing to open the channel is not fatal, but it is not free
            // either: senders fall back to their own socket as before, and a
            // sync goes back to refusing to run while this daemon is up.
            //
            // `createSyncRunners` is handed `getApi`, not an api: this daemon
            // rebuilds one on a duplicate-session close, and a stage bound to
            // the old object would tap a socket the listener has already nulled.
            let channel = null;
            const shutdown = () => {
                // First, before anything can emit a close event.
                stopping = true;
                lifecycle.setStopping();
                health.noteStopping();
                // What still waits for the database, while the webhook can take it.
                lifecycle.storeLast();
                daemonPresence?.stop();
                channel?.stop();
                policyRuntime.stop();
                storageJobs.stop();
                mediaCleanup.stop();
                cloudTailRepair.stop();
                usageCache.stop();
                sessionWatch.stop();
                loginNotices.stop();
                syncCleanup.stop();
                webhookDelivery?.stop();
                mediaLinks.revokeAll("the daemon stopped");
                deliveredReceipts.stop();
                // The supervisor first, so the close that follows is read as a stop and not as a drop.
                socketHost.stop().catch(() => {});
                try {
                    getApi().listener.stop();
                } catch (e) {
                    console.error(`[listen] Stop failed: ${e.message}`);
                }
                clearInterval(heartbeatTimer);
                // Stamp "last known connected" at the moment we stop, so a
                // deliberate close (or the process simply exiting) gives
                // the NEXT launch an accurate window to backfill from,
                // rather than treating this whole downtime as unknown.
                // Not while something still waits for the database: it is lost with this process.
                try {
                    lifecycle.stampLast();
                } catch (e) {
                    console.error(`[listen] Failed to stamp shutdown state: ${e.message}`);
                }
                releaseLock(accountDir);
                info(`Stopped. Uptime: ${uptime()}, events: ${eventCount}, reconnects: ${reconnectCount}`);
                const receipts = deliveredReceipts.stats();
                if (receipts.calls) {
                    info(`Delivered receipts: ${receipts.sent} acknowledged, ${receipts.failed} failed`);
                }
                if (saveDir) info(`Messages saved to: ${saveDir}`);
                // Resolving the keep-alive promise is not enough: an async
                // `closed` handler already in flight resumes after the action
                // function has returned and keeps the process alive. mcp.js
                // already exits explicitly here for the same reason.
                process.exit(0);
            };

            try {
                channel = await startDaemonChannel({
                    leaseLost,
                    getApi,
                    accountDir,
                    onLog: (m) => info(m),
                    runners: syncRunners,
                    // The self-heal's lock: a stage and a catch-up never share the socket.
                    lock: stageLock,
                    onStop: shutdown,
                    onStatus: () => health.snapshot(),
                    // `policy set|unset`: applied here, so it counts at once (src/core/policy-store.js).
                    onPolicy: servePolicyRequest,
                    // `db purge`: this daemon is the account's one writer, so the purge runs here.
                    onPurge: async ({ dryRun }) => ({ report: await storageJobs.runNow({ dryRun: dryRun !== false }) }),
                    // `db purge-media`: the oldest stored media alone.
                    onMediaPurge: (p) => mediaPurge.serve(p),
                    onMediaCleanup: (p) => mediaCleanup.serve(p),
                    // The fleet controller's usage route.
                    onUsage: async (p) => ({ account: await usageNow(p) }),
                    // `presence status|wake|park|resume`, and the fleet controller's relay.
                    onPresence: (p) => daemonPresence.serve(p),
                    // An upload or a sync stage holds the socket (refused while yielded or signed out).
                    presenceGate: (o) => daemonPresence.admit(o),
                    // `msg media --deliver link`: a link this daemon serves on 127.0.0.1 while it runs.
                    onMediaLink: ({ msgId }) =>
                        linkForCachedMessage({
                            row: getMessageById(msgId),
                            scope: scopeOfDir(accountDir),
                            accountId: activeAcc.ownId,
                            hidden: listenHiddenMode === "include" ? null : listenHidden,
                            links: mediaLinks,
                            ensureServed: ensureMediaServed,
                            policy: listenMediaPolicy,
                        }),
                });
                info(`Sync & upload channel ready on 127.0.0.1:${channel.port} — this socket is reused for both.`);
                info("`zalo-agent sync` will run its socket stages here; it still needs your phone tap.");
            } catch (e) {
                warning(`Daemon channel unavailable (${e.message}).`);
                warning("Attachment sends will open their own session, and `zalo-agent sync` will refuse to run.");
            }

            // Started: from here on a write that meets a held database does not end this process.
            keepRunningWhenBusy();

            // Keep alive until Ctrl+C or `listen --stop`
            await new Promise(() => {
                process.on("SIGINT", () => {
                    // First, before anything can emit a close event.
                    stopping = true;
                    shutdown();
                    process.exit(0);
                });
                process.on("SIGTERM", shutdown);
            });
        });
}
