import { basename, join } from "path";
import { noteCloudPlan } from "../core/cloud-proof.js";
import { getApi } from "../core/zalo-client.js";
import { getActive, updateAccountName } from "../core/accounts.js";
import { getAccountDir } from "../core/credentials.js";
import { acquireLock, releaseLock, checkLock } from "../core/lock.js";
import { reasonCode } from "../core/reason-codes.js";
import { error, info, success, warning, output } from "../utils/output.js";
import { parseIntAtLeast, parseIntOption } from "../utils/parse-options.js";
import { whileInterruptible } from "../utils/interrupt.js";
import { promptSecret, readSecretFromStream } from "../utils/secret-input.js";
import { importCloudPrivateKey } from "../zalo/zcloud-e2ee.js";
import { loadCloudKey } from "../core/cloud-key-store.js";
import { zcloudState } from "../core/account-status.js";
import { SyncManager } from "../core/sync.js";
import { SyncV2, resolveSyncWindow, FULL_HISTORY_FROM } from "../core/sync-v2/index.js";
import { CONFIRM_WAIT_MS } from "../zalo/transfer-sync/transfer.js";
import {
    downloadSyncedMedia,
    pruneDownloadedMedia,
    describeDownloadReasons,
    DOWNLOADABLE_KINDS,
} from "../core/sync-v2/media.js";
import { runBoardPass } from "../core/board-pass.js";
import { drainReactions, placeUnresolvedReactions } from "../core/sync-v2/reactions.js";
import { getCloudSettings, getCloudUsage, getMyCloudUsage, summarizeCloudQuota } from "../zalo/zcloud.js";
import { syncCloudIndex } from "../core/sync-v2/zcloud.js";
import { syncConvState } from "../core/sync-v2/conv-state.js";
import { planSyncRun } from "../core/sync-v2/plan.js";
import { pingPayload, startKeepAlive } from "../zalo/listener/keepalive.js";
import { cancelViaDaemon, getSyncChannel, syncViaDaemon } from "../core/daemon-channel.js";
import { JOB_PROGRESS_MARK } from "../core/fleet-jobs.js";
import { attachLiveStore } from "../core/live-store.js";
import {
    initDb,
    getThreadNames,
    countPendingAttachments,
    countGoneAttachments,
    getSyncState,
    setSyncState,
    getOrphanThreads,
    recordConversationList,
} from "../core/db.js";

/** Zalo close code for a duplicate web session (Zalo is open in a browser elsewhere). */
const CLOSE_DUPLICATE = 3000;

/**
 * Reaction-drain budget for the unified run.
 *
 * Named because the daemon path has to ask for exactly the same thing: the
 * stage runs in another process there, and a page bound that differed between
 * the two would make the same command truncate in one setup and not the other.
 */
const DRAIN_PAGES = undefined; // no page cap: until the server says no more, or its cursor stops moving
const DRAIN_WAIT_MS = 15000;

/**
 * Human-friendly relative age for the "already synced …" skip message.
 *
 * @param {number|null} ms - age in milliseconds, or null.
 * @returns {string}
 */
function formatAge(ms) {
    if (!Number.isFinite(ms) || ms < 1000) return "moments";
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec} seconds`;
    const min = Math.round(sec / 60);
    if (min < 60) return min === 1 ? "1 minute" : `${min} minutes`;
    const hr = Math.round(min / 60);
    if (hr < 24) return hr === 1 ? "1 hour" : `${hr} hours`;
    const day = Math.round(hr / 24);
    return day === 1 ? "1 day" : `${day} days`;
}

export function registerSyncCommands(program) {
    program
        .command("sync")
        .description(
            "Pull ALL message state in one run: message history (one phone prompt), the reaction backlog, " +
                "pinned and unread conversations, notes/pins/polls/reminders, the zCloud index, and media. " +
                "One lock and one socket window for the socket stages, then the REST stages. The sync-* " +
                "commands remain for re-running a single stage",
        )
        .option(
            "-F, --force",
            "Restore messages even when already synced and nothing is missing since (asks the phone)",
        )
        .option("-d, --days <n>", "Restore only the last N days of messages", parseIntAtLeast(1))
        .option("--from <date>", "Restore messages from this date onward (YYYY-MM-DD); overrides --days")
        .option(
            "-w, --wait <seconds>",
            "How long to wait for the phone confirmation (floored at 600, as Zalo waits)",
            parseIntOption,
            600,
        )
        .option("--no-messages", "Skip the message restore (no phone prompt)")
        .option("--no-reactions", "Skip the reaction backlog")
        .option("--no-conv-state", "Skip pinned and unread conversations")
        .option("--no-boards", "Skip notes, pinned messages, polls and reminders")
        .option("--no-cloud", "Skip the zCloud index")
        .option("--no-media", "Skip downloading attachments")
        .option(
            "--media-limit <n>",
            "Download at most this many attachments in this run, two at a time; the rest wait for `sync-media`. Default: all of them",
            parseIntAtLeast(1),
        )
        .option(
            "--no-removals",
            "Do not apply un-react entries from the reaction backlog (see sync-reactions --no-removals)",
        )
        .option(
            "--shard-size <n>",
            "Conversations per message batch (1-30, default 30). Fewer means more, smaller batches: " +
                "the first one comes back sooner and less is lost if the connection drops, at the cost of " +
                "more sync sessions. The server rejects a batch of more than 30",
            parseIntAtLeast(1),
        )
        .option(
            "--full-resync",
            "Ask the phone for every conversation in full, ignoring what earlier runs settled (by default a run asks only for conversations an earlier run did not finish, or that have new messages since)",
        )
        .option("--plan", "Print which stages would run, in what order and why, then exit. Sends nothing")
        .action(async (opts) => {
            // Only the message restore carries a window; accepting one with the
            // restore switched off would silently mean nothing.
            if ((opts.days !== undefined || opts.from !== undefined || opts.fullResync) && opts.messages === false) {
                error("--days/--from/--full-resync apply to the message restore, which --no-messages switches off.");
                process.exit(1);
            }
            await runUnifiedSync(requireAccount(), opts, Boolean(program.opts().json));
        });

    program
        .command("sync-mobile")
        .description(
            "Restore message history from your phone into the local cache (zalo.db). " +
                "This IS the real phone-backed restore (transfer-sync-v2) by default: it sends one " +
                "sync request your phone confirms, then decrypts and stores your history. " +
                "--socket asks for the older server backfill instead.",
        )
        .option(
            "-t, --transfer",
            "Accepted and ignored — the phone-backed restore is the default now. Kept so the scripts, docs and muscle memory that pass it keep working",
        )
        .option(
            "--socket",
            "Ask for the old best-effort server socket backfill (cmd 510/511) instead of the phone-backed restore. Zalo answers it empty, so it is a cheap probe, not a data path",
        )
        .option(
            "-F, --force",
            "Ask the phone even when already synced and nothing is missing. By default, once a restore has completed, the phone is asked again only for a recorded gap (the listener was down or dropped messages), an unfinished restore or a wider window — as Zalo does",
        )
        .option(
            "-d, --days <n>",
            "Restore only the last N days of history instead of everything. " +
                "A narrower window asks the phone for fewer conversations, so the run is much shorter. " +
                "Default: full history",
            parseIntAtLeast(1),
        )
        .option(
            "--from <date>",
            "Restore everything from this date onward (YYYY-MM-DD). Overrides --days. " +
                "The default is already everything your phone still holds, so this is for deliberately " +
                "narrowing a run, not widening it",
        )
        .option(
            "-M, --messages-only",
            "Restore messages but do NOT fetch their media. By default a transfer sync downloads the attachments it " +
                "recorded once the messages are stored, because a message whose photo or file is missing is only half " +
                "restored. Use this when you want the history quickly and will run `sync-media` later",
        )
        .option("-w, --wait <seconds>", "Give up after this long", parseIntOption, 30)
        .option(
            "--shard-size <n>",
            "Conversations per message batch (1-30, default 30). Fewer means more, " +
                "smaller batches: the first one comes back sooner and less is lost if the connection " +
                "drops, at the cost of more sync sessions. The server rejects a batch of more than 30",
            parseIntAtLeast(1),
        )
        .option(
            "--full-resync",
            "Ask the phone for every conversation in full, ignoring what earlier runs settled (by default a run asks only for conversations an earlier run did not finish, or that have new messages since)",
        )
        .action(async (opts) => {
            // --days is a property of the cmd 590 query the phone answers, so
            // it only means anything on the transfer path. Say so instead of
            // accepting the flag and quietly ignoring it.
            // These shape the cmd 590 query the phone answers, so they mean
            // nothing to the socket probe. They used to be an error WITHOUT
            // --transfer; now that the restore is the default, the only way to
            // pass one where it does not apply is to ask for --socket as well.
            const restoreOnly = [
                [opts.messagesOnly, "--messages-only"],
                [opts.from !== undefined, "--from"],
                [opts.days !== undefined, "--days"],
                [opts.shardSize !== undefined, "--shard-size"],
                [opts.fullResync, "--full-resync"],
            ]
                .filter(([passed]) => passed)
                .map(([, flag]) => flag);
            if (opts.socket && restoreOnly.length) {
                const verb = restoreOnly.length === 1 ? "shapes" : "shape";
                error(`${restoreOnly.join(", ")} ${verb} the phone-backed restore, which --socket switches off.`);
                info("Drop --socket to use them.");
                process.exit(1);
            }

            const activeAcc = getActive();
            if (!activeAcc) {
                error("No active account. Please login first.");
                process.exit(1);
            }

            if (opts.socket) {
                await runSocketBackfill(activeAcc, opts);
                return;
            }
            await runTransferSync(activeAcc, opts);
        });

    program
        .command("sync-media")
        .description(
            "Download the attachments a mobile sync recorded. transfer-sync carries only CDN " +
                "references, never file bytes, so this is the separate fetch step. Needs no phone " +
                "confirmation. A link that is gone is reported, not retried; Ctrl+C stops cleanly and a re-run resumes",
        )
        .option("-T, --thread <threadId>", "Only this conversation")
        .option("--msg <msgId>", "Only this message, also one whose media waits until opened (`media.onOpen`)")
        .option(
            "-k, --kind <kinds>",
            `Comma-separated kinds to fetch (${[...DOWNLOADABLE_KINDS].join(", ")}). Default: all of them`,
        )
        .option(
            "-n, --limit <n>",
            "Consider at most this many messages (default: every one still missing its file)",
            parseIntAtLeast(1),
        )
        .option("-d, --days <n>", "Only attachments from the last N days", parseIntAtLeast(1))
        .option("-c, --concurrency <n>", "Parallel downloads", parseIntAtLeast(1), 2)
        .option(
            "--media-limit <n>",
            "Download at most this many attachments in this run; the rest stay pending for the next run. Default: all of them",
            parseIntAtLeast(1),
        )
        .option("-m, --max-size <mb>", "Skip attachments larger than this many MB", parseIntAtLeast(1))
        .option(
            "--timeout <seconds>",
            "Give up on a single download after this long. Guards against a server that sends headers " +
                "then stops writing, which would otherwise block a worker forever",
            parseIntAtLeast(5),
            60,
        )
        .option("--thumbs", "Also save thumbnails alongside the full media")
        .option(
            "--prune <days|all>",
            "Delete downloaded media instead of downloading it: either attached to messages older than " +
                "N days, or `all` for every downloaded file. Message text is never touched. Always " +
                "preview with --dry-run first",
        )
        .option("--all", "With --prune, delete every downloaded file regardless of age")
        .option(
            "--prune-orphans",
            "Delete downloaded media belonging to conversations the account no longer has — dispersed " +
                "groups, deleted chats, groups you were removed from. Message text is kept; use " +
                "`conv forget --orphans` to remove that too",
        )
        .option(
            "--all-history",
            "Consider every attachment, not just those inside the window the last mobile sync covered",
        )
        .option(
            "--include-pruned",
            "Also re-fetch media you previously pruned. Pruning is treated as a decision, so it is " +
                "skipped by automatic fetches until you ask for it back",
        )
        .option(
            "--all-ages",
            "Kept for scripts: every file is asked for whatever its age (a link that answered 404 is not asked again; " +
                "--retry-dead asks)",
        )
        .option(
            "--from-zcloud",
            "Insist on zCloud: check the plan and use the account's cloud key, the stored one or one given with " +
                "--key-stdin / --key-prompt. Without it, a stored key is used on its own",
        )
        .option(
            "--key-stdin",
            "With --from-zcloud: read the account's cloud key (base64 PKCS#8 RSA) from standard input",
        )
        .option("--key-prompt", "With --from-zcloud: type the account's cloud key at a prompt that does not echo")
        .option(
            "--retry-dead",
            "Ask again for links that answered 404/410 on an earlier run. They are remembered and skipped " +
                "without a request by default; a new link a later sync hands out is always tried",
        )
        .option("--dry-run", "Report what would be fetched without downloading anything")
        .action(async (opts) => {
            if (opts.pruneOrphans) {
                await runPruneOrphans(requireAccount(), opts);
                return;
            }
            if (opts.prune !== undefined) {
                // Validate the argument BEFORE anything else, so a typo is
                // reported as a typo rather than as "no active account".
                const wantsAll = Boolean(opts.all) || String(opts.prune).toLowerCase() === "all";
                const n = Number(opts.prune);
                if (!wantsAll && (!Number.isInteger(n) || n < 1)) {
                    error(`--prune needs a whole number of days (1 or more), or "all". Got: ${opts.prune}`);
                    info("Run: zalo-agent sync-media --prune 90 --dry-run");
                    process.exit(1);
                }
                await runMediaPrune(requireAccount(), opts);
                return;
            }
            if (opts.all) {
                error("--all only means anything together with --prune.");
                info("Run: zalo-agent sync-media --prune all --dry-run");
                process.exit(1);
            }
            await runMediaDownload(requireAccount(), opts);
        });

    program
        .command("sync-reactions")
        .description(
            "Retrieve existing reactions from Zalo's servers into the local cache. Reactions are the one " +
                "thing a transfer sync cannot restore — the Sync2 payload has no reaction field — but they " +
                "ARE served over the socket (cmd 610 for 1-1, 611 for groups), which is how Zalo shows " +
                "them after a fresh login. Needs no phone confirmation",
        )
        .option("-w, --wait <seconds>", "Per-page deadline", parseIntAtLeast(1), 15)
        .option(
            "-p, --pages <n>",
            "Stop after this many pages per thread type (default: until the server says no more)",
            parseIntAtLeast(1),
        )
        .option(
            "--no-removals",
            "Do not apply un-react entries from the backlog. The default DOES apply them, because the " +
                "backlog is an ordered action log rather than a snapshot: skipping them leaves reactions " +
                "that were later taken off. Use this only to see every reaction a message ever had",
        )
        .action(async (opts) => {
            await runReactionSync(requireAccount(), opts);
        });

    program
        .command("sync-boards")
        .description(
            "Sync notes, pinned messages, polls and reminders into the local cache. These are NOT " +
                "part of the message stream — Zalo keeps them behind per-thread board endpoints — so " +
                "they need this separate pass. Needs no phone confirmation",
        )
        .option("-T, --thread <threadId>", "Only this conversation")
        .option(
            "-n, --limit <n>",
            "Visit at most this many threads, most recent first (default: every thread)",
            parseIntAtLeast(1),
        )
        .option("-c, --concurrency <n>", "Threads fetched in parallel", parseIntAtLeast(1), 3)
        .option("--no-reminders", "Skip reminders")
        .option("--no-boards", "Skip notes/pinned messages/polls")
        .action(async (opts) => {
            await runBoardSync(requireAccount(), opts);
        });

    program
        .command("sync-cloud")
        .description(
            "Walk the zCloud ('Cloud của tôi') media index and record it locally — the same " +
                "reconciliation Zalo runs when it receives a cloud verify event. Records where " +
                "each backup lives; it does not download or decrypt cloud blobs",
        )
        .option(
            "-p, --pages <n>",
            "Stop after this many pages (default: until the server says the walk is done)",
            parseIntAtLeast(1),
        )
        .option("-s, --page-size <n>", "Items per page (Zalo uses 300)", parseIntAtLeast(1), 300)
        .option("-r, --resume <noiseId>", "Resume from this cursor instead of the saved one")
        .option(
            "--full",
            "Walk from the top and, once the server says it is done, delete every local item no page listed " +
                "(corrects an index the incremental walks left stale)",
        )
        .option(
            "--dry-run",
            "Walk the queue and report what it would change, writing nothing: which conversations a " +
                "'delete conversation' entry would clear and how many cached messages each holds (ids and counts only)",
        )
        .action(async (opts) => {
            await runCloudSync(requireAccount(), opts);
        });
}

/**
 * Whether stdout is reserved for one JSON value (`--json`; set by src/index.js). The single-stage commands below
 * print their human lines either way -- in JSON mode those go to stderr -- and then their result through
 * `output()`, which prints only in JSON mode when given no human formatter of its own.
 */
const jsonMode = () => Boolean(process.env.ZALO_JSON_MODE);

/** Print `data` as the command's JSON result; a no-op in human mode, whose lines are already out. */
const jsonResult = (data) => output(data, jsonMode(), () => {});

/** The active account, or exit with the same message every command uses. */
function requireAccount() {
    const acc = getActive();
    if (!acc) {
        error("No active account. Please login first.");
        process.exit(1);
    }
    return acc;
}

const MB = 1024 * 1024;

/** Download attachments recorded by an earlier sync. No phone, no socket. */
async function runMediaDownload(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    let kinds;
    if (opts.kind) {
        kinds = String(opts.kind)
            .split(",")
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean);
        const unknown = kinds.filter((k) => !DOWNLOADABLE_KINDS.has(k));
        if (unknown.length) {
            error(`Unknown kind(s): ${unknown.join(", ")}`);
            info(`Valid kinds: ${[...DOWNLOADABLE_KINDS].join(", ")}`);
            process.exit(1);
        }
    }

    // Follow the window the last mobile sync covered. Fetching media for
    // messages outside it is pointless work: those rows were never refreshed,
    // so their links are the oldest and likeliest to be dead. --all-history
    // opts out, and an explicit --days still wins.
    let since = opts.days ? Date.now() - opts.days * 86400000 : undefined;
    if (since === undefined && !opts.allHistory && !opts.msg) {
        const covered = Number(getSyncState("lastSyncOkFrom"));
        if (Number.isFinite(covered) && covered > 0) {
            since = covered;
            info(
                `Limiting to the window the last sync covered (since ${new Date(covered).toISOString().slice(0, 10)}).`,
            );
            info("Pass --all-history to consider everything in the cache.");
        }
    }

    const pending = countPendingAttachments(opts.thread || null);
    // Files sorted as gone are looked at again: a link that really answered 404 is skipped without a request.
    const recheck = countGoneAttachments(opts.thread || null);
    if (!pending && !recheck) {
        success("No attachments waiting to be downloaded.");
        info("Run `zalo-agent sync-mobile --transfer` first if you have not synced yet.");
        jsonResult({ pending: 0, considered: 0, downloaded: 0, ...(opts.dryRun && { dryRun: true }) });
        process.exit(0);
    }
    info(`${pending} attachment(s) not yet downloaded.`);
    const goneBefore = countGoneAttachments(opts.thread || null);
    if (goneBefore) {
        info(
            `${goneBefore} more were sorted as gone by an earlier run; they are looked at again (a link that ` +
                "answered 404 is not asked twice; `--retry-dead` asks).",
        );
    }

    // The session gives the downloads the account's proxy and User-Agent. The
    // media links are signed, so a missing session degrades to the plain fetch
    // rather than failing outright.
    let api = null;
    try {
        api = getApi();
    } catch {
        warning("No active session — downloading without the account's proxy and identity.");
    }

    // The zCloud source. --from-zcloud insists on it (plan checked, the stored key or one given now); without it the
    // source is left unset, so the downloader uses the account's stored key on its own (an explicit null would turn
    // that off). A key given now lives in this variable only: never written, never logged, never in the JSON result.
    let cloud;
    if (opts.fromZcloud) {
        cloud = await openCloudSource(api, opts, activeAcc.ownId);
        if (!cloud) process.exit(1);
    } else if (opts.keyStdin || opts.keyPrompt) {
        error("--key-stdin and --key-prompt go with --from-zcloud.");
        process.exit(1);
    }

    const progress = mediaProgressPrinter();
    const stats = await whileInterruptible(
        (signal) =>
            downloadSyncedMedia({
                api,
                accountDir,
                threadId: opts.thread,
                msgIds: opts.msg ? [String(opts.msg)] : undefined,
                kinds,
                limit: opts.limit,
                since,
                concurrency: opts.concurrency,
                maxFiles: opts.mediaLimit,
                maxBytes: opts.maxSize ? opts.maxSize * MB : undefined,
                timeoutMs: (opts.timeout || 60) * 1000,
                thumbs: Boolean(opts.thumbs),
                includePruned: Boolean(opts.includePruned),
                retryDead: Boolean(opts.retryDead),
                allAges: Boolean(opts.allAges),
                cloud,
                dryRun: Boolean(opts.dryRun),
                threadNames: getThreadNames(),
                signal,
                onProgress: (p) => {
                    if (p.phase === "dry-run") info(p.detail);
                    progress(p);
                },
            }),
        { onStop: mediaStoppingNotice },
    );

    if (opts.dryRun) {
        success(`Dry run: ${stats.considered} attachment(s) would be fetched.`);
        jsonResult({ dryRun: true, pending, ...stats });
        process.exit(0);
    }
    success(`Downloaded ${stats.downloaded}/${stats.considered} attachment(s) (${formatBytes(stats.bytes)}).`);
    if (stats.outOfRoom) {
        warning(
            `Stopped: ${stats.outOfRoom.message}. The rest are still pending; free some space or raise the limit, then run it again.`,
        );
    }
    if (stats.interrupted) {
        warning(
            `Stopped after ${stats.attempted} of ${stats.considered}; the rest are still pending — run it again to continue.`,
        );
    }
    if (stats.deferred) {
        info(
            `${stats.deferred} more attachment(s) are waiting (this run was capped at ${opts.mediaLimit}); run it again to continue.`,
        );
    }
    if (stats.dead) {
        info(
            `${stats.dead} link(s) known dead from an earlier run (HTTP 404/410) were skipped without a request; ` +
                "`zalo-agent sync-media --retry-dead` asks again.",
        );
    }
    reportAgeAndCloud(stats, activeAcc.ownId);
    if (stats.expired) {
        warning(`${stats.expired} link(s) are gone (${describeDownloadReasons(stats.reasons, "expired")}).`);
        if (stats.cloudBacked) {
            info(
                `${stats.cloudBacked} of the files that are gone are listed in your zCloud index: ` +
                    "`zalo-agent sync-media --from-zcloud` fetches them with the account's cloud key.",
            );
        }
        info("Zalo only keeps media for a limited time; past that the file exists only on the sending device.");
    }
    if (stats.throttled) {
        warning(
            `${stats.throttled} request(s) were rate limited (${describeDownloadReasons(stats.reasons, "throttled")}).`,
        );
        info("Those attachments are still marked pending, so re-running picks them up. Wait a while first.");
        info("A lower --concurrency makes a long run far less likely to trip it.");
    }
    // Deliberately not called rate limiting. Zalo answers 403 for a lapsed
    // signature and under load alike, and nothing in the response says which.
    // This bucket used to be merged into the one above and announced as near-
    // certain throttling, which sent people off to wait and retry a link that
    // no amount of waiting would bring back.
    if (stats.unknown) {
        warning(
            `${stats.unknown} request(s) failed without saying why (${describeDownloadReasons(stats.reasons, "unknown")}).`,
        );
        info("A 403 from Zalo means either a lapsed signature or load — the response does not distinguish them.");
        info("They stay pending, so a re-run retries them; if the same ones keep failing, waiting will not help.");
        info("Only a fresh mobile sync can hand back a new link: `zalo-agent sync --from <YYYY-MM-DD>`.");
        info("(It does not always issue one — the renewal hints Zalo sends are mobile-only.)");
    }
    if (stats.abortedEarly) {
        warning("Stopped early: too many requests in a row came back unusable. Nothing is lost — re-run to continue.");
    }
    const other = stats.failed - stats.expired - stats.throttled - stats.unknown;
    if (other > 0) {
        warning(`${other} attachment(s) failed for other reasons.`);
        for (const f of stats.failures.slice(0, 5)) info(`  ${f.msgId}: ${f.reason}`);
    }
    jsonResult({ pending, ...stats });
    process.exit(0);
}

/** Reclaim media held by conversations the account no longer has. */
async function runPruneOrphans(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    // The recorded definition: the same set `sync`'s warning counts and
    // `conv forget --orphans` removes.
    const orphans = getOrphanThreads().filter((t) => t.files > 0);
    if (!orphans.length) {
        success("No orphaned conversations are holding downloaded media.");
        info(
            "Orphans come from leave/removal events, `conv delete`, and the conversation list a full-history sync returns.",
        );
        jsonResult({ orphans: [], deleted: 0, bytes: 0, ...(opts.dryRun && { dryRun: true }) });
        process.exit(0);
    }

    // The dry run goes through the same function, over the same rows, as the
    // real one -- so what it lists and counts is what the real run deletes.
    const dryRun = Boolean(opts.dryRun);
    const total = { deleted: 0, present: 0, bytes: 0, missing: 0, failed: 0, failures: [] };
    for (const t of orphans) {
        const st = await pruneDownloadedMedia({ all: true, threadId: t.threadId, dryRun });
        total.deleted += st.deleted;
        total.present += st.considered - st.missing;
        total.bytes += st.bytes;
        total.missing += st.missing;
        total.failed += st.failed;
        total.failures.push(...st.failures);
    }

    if (dryRun) {
        success(
            `Dry run: ${total.present} file(s) (${formatBytes(total.bytes)}) across ${orphans.length} orphaned conversation(s).`,
        );
        // Every one of them. A preview that stops at a page does not show what
        // the real run is about to remove.
        for (const t of orphans) {
            info(`  ${t.threadId}${t.name ? ` (${t.name})` : ""} — ${t.files} file(s)`);
        }
        if (total.missing)
            info(`${total.missing} row(s) point at files already gone; a real run clears those pointers.`);
        info("Message text is kept. Use `conv forget --orphans` to remove that too.");
        jsonResult({ dryRun: true, orphans: orphanList(orphans), ...total });
        process.exit(0);
    }

    success(
        `Deleted ${total.deleted} file(s) (${formatBytes(total.bytes)}) from ${orphans.length} orphaned conversation(s).`,
    );
    if (total.missing) info(`${total.missing} row(s) pointed at files already gone — those pointers were cleared.`);
    if (total.failed) {
        warning(`${total.failed} file(s) could not be deleted.`);
        for (const f of total.failures.slice(0, 5)) info(`  ${f.msgId}: ${f.reason}`);
    }
    info("Their message text is still here — `conv forget --orphans` removes that too.");
    jsonResult({ orphans: orphanList(orphans), ...total });
    process.exit(0);
}

/** The orphaned conversations a prune covered, as its JSON result lists them. */
const orphanList = (orphans) => orphans.map((t) => ({ threadId: t.threadId, name: t.name || "", files: t.files }));

/** Delete downloaded media older than N days. Never removes message rows. */
async function runMediaPrune(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    // "all" is a mode, not a very large number of days: a cutoff computed from
    // a bad date could silently become delete-everything, a named mode cannot.
    const wantsAll = Boolean(opts.all) || String(opts.prune).toLowerCase() === "all";
    const days = wantsAll ? 0 : Number(opts.prune);
    if (!wantsAll && (!Number.isInteger(days) || days < 1)) {
        error(`--prune needs a whole number of days (1 or more), or "all". Got: ${opts.prune}`);
        info("Run: zalo-agent sync-media --prune 90 --dry-run");
        process.exit(1);
    }

    const scope = wantsAll ? "every downloaded file" : `media older than ${days} day(s)`;
    const stats = await pruneDownloadedMedia({
        olderThanDays: days,
        all: wantsAll,
        threadId: opts.thread,
        dryRun: Boolean(opts.dryRun),
    });

    const cutoff = stats.all ? "any date" : new Date(stats.cutoff).toISOString().slice(0, 10);
    const result = { scope, cutoff, ...(opts.dryRun && { dryRun: true }), ...stats };
    if (!stats.considered) {
        success(`Nothing to prune — no downloaded media matched ${scope}.`);
        jsonResult(result);
        process.exit(0);
    }
    if (opts.dryRun) {
        success(`Dry run: ${stats.considered} file(s), ${formatBytes(stats.bytes)} — ${scope}.`);
        info("Message text is untouched; pruned files can be re-downloaded while their links live.");
        info("Re-run without --dry-run to delete them.");
        jsonResult(result);
        process.exit(0);
    }
    success(`Deleted ${stats.deleted} file(s), reclaiming ${formatBytes(stats.bytes)} (${scope}, before ${cutoff}).`);
    if (stats.missing) info(`${stats.missing} row(s) pointed at files already gone — those pointers were cleared.`);
    if (stats.failed) {
        warning(`${stats.failed} file(s) could not be deleted.`);
        for (const f of stats.failures.slice(0, 5)) info(`  ${f.msgId}: ${f.reason}`);
    }
    // mediaPrunedAt keeps them out of every automatic fetch: a prune is a
    // decision, not a gap to refill (db.js getAttachmentMessages).
    info(
        "Message history is unchanged. These attachments are not fetched again on their own; " +
            "`zalo-agent sync-media --include-pruned` re-downloads them while their links still work.",
    );
    jsonResult(result);
    process.exit(0);
}

/** Sync board items + reminders for the cached threads. No phone, no socket. */
async function runBoardSync(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    let api;
    try {
        api = getApi();
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    const r = await boardPass(api, opts);
    if (r.status === "skipped") {
        warning(opts.thread ? `Thread ${opts.thread} is not in the local cache.` : "No threads in the local cache.");
        info("Run `zalo-agent sync-mobile --transfer` first.");
    }
    jsonResult(r);
    process.exit(0);
}

/**
 * One board pass over the cached threads. Exit-free, so `sync` can run it as a
 * stage and `sync-boards` as a command.
 *
 * @param {object} api
 * @param {{limit?: number, thread?: string, boards?: boolean, reminders?: boolean, concurrency?: number}} opts
 * @returns {Promise<{status: "ok"|"skipped", reason?: string, stats?: object}>}
 */
async function boardPass(api, opts) {
    // The pass itself (which threads, stale-first order, the per-thread flag, the 221 stop and resume) is the one the
    // MCP server runs too (src/core/board-pass.js); this only prints.
    let last = 0;
    let announced = false;
    const r = await runBoardPass(api, {
        ...opts,
        onNote: (m) => info(`${m}.`),
        onProgress: (p) => {
            if (!announced) {
                announced = true;
                info(`Checking ${p.total} thread(s) — paced deliberately, at most 3 at a time.`);
            }
            if (p.done === p.total || p.done - last >= 25) {
                last = p.done;
                info(`  ${p.done}/${p.total} threads`);
            }
        },
    });
    if (r.status !== "ok") return r;
    const stats = r.stats;

    success(
        `Stored ${stats.boardItems} board item(s) and ${stats.reminders} reminder(s) from ${stats.threads} thread(s).`,
    );
    if (stats.gone) {
        info(
            `${stats.gone} conversation(s) have no board for this account (a group left, removed from or gone, a ` +
                "peer not a friend or blocking): left out of later passes until they come back.",
        );
    }
    if (stats.skipped) info(`${stats.skipped} conversation(s) the account no longer has, or with no board, skipped.`);
    if (stats.failed) {
        warning(`${stats.failed} thread(s) failed.`);
        for (const f of stats.failures.slice(0, 5)) info(`  ${f.threadId} (${f.what}): ${f.reason}`);
    }
    if (stats.stalled) info(`${stats.stalled} board(s) ended early: the server repeated a page (cursor did not move).`);
    if (r.note) warning(r.note);
    return r;
}

/**
 * Retrieve the reaction backlog over the socket. No phone confirmation.
 *
 * Reactions were long documented here as unrecoverable, which conflated two
 * things: the transfer-sync payload genuinely has no reaction field, but the
 * socket serves them on cmd 610/611 and Zalo asks for both on every
 * connect. Measured on a real account, one request pair returned 28 direct and
 * 50 group reactions while the local cache held one row.
 *
 * @param {{ownId: string, name?: string}} activeAcc
 * @param {{wait?: number, pages?: number, applyRemovals?: boolean}} opts
 */
async function runReactionSync(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    let api;
    try {
        api = getApi();
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    const waitMs = Math.max(1, Number(opts.wait) || 15) * 1000;

    // A daemon holding the account's session can drain on it. Nothing is
    // stopped and nothing is evicted, so this is no longer a reason to refuse.
    const chan = getSyncChannel(accountDir, "reactions");
    if (chan) {
        info("A listen/mcp daemon holds this account's session — draining on its socket.");
        info("Requesting the reaction backlog (cmd 610 for 1-1, 611 for groups)…");
        const r = await syncViaDaemon(accountDir, {
            stage: "reactions",
            params: { waitMs, maxPages: opts.pages, applyRemovals: opts.removals !== false },
            onEvent: reactionProgress,
        });
        if (!r?.ok) {
            error(`Failed: ${daemonStageError(r)}`);
            process.exit(1);
        }
        jsonResult(reportReactionStage(r.result, r.result.placed || 0, r.result.unresolvedLeft || 0, opts.pages));
        process.exit(0);
    }

    // One socket and one db writer per account, same as every other path that
    // opens the WebSocket.
    if (!acquireLock(accountDir)) {
        error(`A listen daemon (or MCP server) is already running for account ${activeAcc.ownId}.`);
        // It holds the lock but published no channel, so it cannot run the
        // drain for us either. Restarting it is what makes that possible.
        info("Stop it first — Zalo permits one web session per account.");
        info("(A daemon started with a working sync channel would have run this drain on its own socket.)");
        process.exit(1);
    }

    let exitCode = 1;

    try {
        info("Connecting…");
        const connected = await connectListener(api, waitMs);

        if (!connected.ok) {
            if (connected.reason === "duplicate") {
                error("Zalo closed this connection: another web session is already open on this account.");
                info("Zalo allows one web session per account. Sign out of Zalo in your browser, then run this again.");
            } else {
                error(`Could not open a connection: ${connected.reason}`);
            }
        } else {
            const stats = await drainPass(api, { waitMs, pages: opts.pages, removals: opts.removals });
            reportReactionDrain(stats, opts);
            // The shape the daemon path prints (reportReactionStage), without its retry pass.
            jsonResult({
                status: stats.truncated || stats.stalled ? "partial" : "ok",
                reason: `${stats.stored} stored`,
                stats: { received: stats.received, stored: stats.stored },
            });
            exitCode = 0;
        }
    } catch (err) {
        error(`Failed: ${err.message}`);
    } finally {
        try {
            api.listener.stop();
        } catch {
            // Already closed — nothing to clean up.
        }
        releaseLock(accountDir);
    }

    process.exit(exitCode);
}

/**
 * Drain the reaction backlog on an already-open socket. Exit-free.
 *
 * @param {object} api - with a started listener
 * @param {{waitMs: number, pages?: number, removals?: boolean}} opts
 * @returns {Promise<object>} drainReactions stats
 */
function drainPass(api, opts) {
    info("Requesting the reaction backlog (cmd 610 for 1-1, 611 for groups)…");
    return drainReactions({
        listener: api.listener,
        timeoutMs: opts.waitMs,
        maxPages: opts.pages,
        applyRemovals: opts.removals !== false,
        onProgress: reactionProgress,
    });
}

/**
 * Print one drain progress callback.
 *
 * Shared with the daemon path, where the identical callbacks arrive as events
 * off the channel rather than from a local `drainReactions` — the run must
 * look the same to the person watching it either way.
 *
 * @param {{phase: string, type?: string, page?: number, received?: number,
 *   more?: number, detail?: string}} p
 */
function reactionProgress(p) {
    if (p.phase === "page") {
        info(`  ${p.type} page ${p.page}: ${p.received} reaction(s)${p.more ? " (more)" : ""}`);
    } else if (p.phase === "timeout") {
        warning(`  ${p.type}: ${p.detail}`);
    } else if (p.phase === "warn") {
        warning(`  ${p.detail}`);
    }
}

/**
 * Report and classify a finished reaction stage, whichever socket it ran on.
 *
 * The retry pass runs in whichever process owns the db — here when this
 * process holds the socket, inside the daemon when the stage ran there — so
 * the two paths hand in `placed`/`left` already counted and share everything
 * downstream of that.
 *
 * @param {object} stats - drainReactions stats
 * @param {number} placed - unresolved reactions placed on the retry pass
 * @param {number} left - still unplaceable
 * @param {number} [pages=DRAIN_PAGES] - the cap that was asked for, so a
 *   truncation message names the number the caller would have to raise
 * @returns {{status: string, reason: string, stats: object}}
 */
function reportReactionStage(stats, placed, left, pages = DRAIN_PAGES) {
    reportReactionDrain(stats, { pages });
    if (placed) info(`Placed ${placed} reaction(s) whose message is now stored.`);
    return {
        status: stats.truncated || stats.stalled ? "partial" : "ok",
        reason: `${stats.stored + placed} stored`,
        stats: { received: stats.received, stored: stats.stored + placed, unresolved: left },
    };
}

/**
 * Say why a stage the daemon was asked to run did not produce a result.
 *
 * Every one of these ends the stage. None of them may fall back to opening a
 * socket here: a daemon that answered at all still holds the account's one web
 * session, and a second would evict it — which is the harm this whole path
 * exists to avoid.
 *
 * @param {object|null} r - syncViaDaemon() result; null means it vanished
 * @returns {string}
 */
function daemonStageError(r) {
    if (!r) return "the daemon went away before the request — re-run `zalo-agent sync`";
    if (r.status === 409) {
        const since = r.busySince ? ` (started ${formatAge(Date.now() - Number(r.busySince))} ago)` : "";
        return `a ${r.busyStage || "sync"} is already running on that daemon${since} — wait for it to finish`;
    }
    // 404 is the daemon that predates these routes entirely; 503 is a newer
    // one wired without that stage. `getSyncChannel()` normally keeps us out
    // of both by reading the descriptor first, so reaching here means the
    // daemon was replaced between the plan and the request.
    if (r.status === 404 || r.status === 503) {
        return "that daemon does not run sync stages — restart it to pick the capability up";
    }
    if (r.disconnected) return `${r.error} — the daemon may have restarted; re-run \`zalo-agent sync\``;
    return r.error || "the daemon reported no result";
}

/**
 * Report a finished drain in the words `sync-reactions` has always used.
 *
 * @param {object} stats - drainReactions stats
 * @param {{pages?: number}} opts
 */
function reportReactionDrain(stats, opts) {
    if (stats.received === 0) {
        warning("The server returned no reactions.");
        info(
            "That is a caught-up queue, not a missing feature: this channel is what Zalo itself " +
                "asks on every connect. Reactions arriving from now on are captured by `zalo-agent listen`.",
        );
        return;
    }
    success(
        `Stored ${stats.stored} of ${stats.received} reaction(s) ` +
            `(${stats.byType.dm} direct, ${stats.byType.group} group; ${stats.changed} row(s) changed).`,
    );
    if (stats.skippedRemovals) {
        warning(
            `Skipped ${stats.skippedRemovals} un-react entr(y/ies) because of --no-removals, so the ` +
                "cache now holds reactions that were later taken off.",
        );
    }
    if (stats.truncated) {
        warning(`Stopped at the ${opts.pages}-page bound you asked for; re-run without --pages for the rest.`);
    }
    if (stats.stalled) {
        warning("Stopped early: the server said more follows but its cursor did not advance.");
    }
}

/** Walk the zCloud index. No phone, no socket. */
async function runCloudSync(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    let api;
    try {
        api = getApi();
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    // A dry run writes nothing, so it walks here even beside a daemon (the walk is REST, not a second socket) and
    // never asks a daemon, which might be one that predates the option and would write.
    const route = opts.dryRun ? { via: "local", reason: "" } : routeCloudWalk(accountDir);
    if (route.via === "skip") {
        error(`Not walking the cloud queue: ${route.reason}.`);
        process.exit(1);
    }
    if (route.via === "daemon") info("A listen/mcp daemon holds this account — walking the cloud queue in it.");
    let r;
    try {
        r = await cloudPass(api, { ...opts, walk: route.walk });
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }
    if (r.status === "skipped") {
        info("Pass --full to walk the queue anyway.");
        jsonResult(r);
        process.exit(0);
    }
    if (r.status === "unavailable") {
        error("Could not read the cloud index.");
        for (const f of r.stats.failures.slice(0, 3)) info(`  ${f.reason}`);
        info("This account may not have zCloud enabled, or the endpoint may have changed.");
        process.exit(1);
    }
    if (r.stats.lastNoiseId && !r.stats.complete) info(`Resume cursor: ${r.stats.lastNoiseId}`);
    info("Cloud blobs are stored encrypted; this pass records where they live, it does not download them.");
    jsonResult(r);
    process.exit(0);
}

/**
 * What the account's zCloud plan is, read in the order and with the calls Zalo makes at start-up: the settings, then
 * `usage-mycloud`, which carries the plan; the full `v2/usage` only when that plan is not the free one (-1), as
 * Zalo does. A free account therefore never asks for `v2/usage`. Null when the plan could not be read.
 *
 * @param {object} api
 * @param {{settings?: () => Promise<object>, myCloud?: () => Promise<object>, usage?: () => Promise<object>}} [opts]
 *   test seams: the settings, `usage-mycloud` and `v2/usage` reads
 * @returns {Promise<ReturnType<typeof summarizeCloudQuota>|null>}
 */
export async function readCloudPlan(api, opts = {}) {
    try {
        let settings = {};
        try {
            settings = (await (opts.settings ? opts.settings() : getCloudSettings(api))) ?? {};
        } catch {
            /* the settings add the opt-in and file limits; the plan stands without them */
        }
        let mine = null;
        try {
            mine = (await (opts.myCloud ? opts.myCloud() : getMyCloudUsage(api))) ?? null;
        } catch {
            /* the plan can still come from v2/usage */
        }
        const free = mine !== null && Number(mine.plan) === -1;
        const usage = free ? mine : await (opts.usage ? opts.usage() : getCloudUsage(api));
        return summarizeCloudQuota(usage ?? {}, settings);
    } catch {
        return null;
    }
}

/**
 * One line that says what the plan is.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof readCloudPlan>>>} plan
 * @returns {string}
 */
export function describeCloudPlan(plan) {
    if (plan.planCode === -1 && !plan.usageBytes) {
        return "zCloud: no plan on this account (free), so the cloud holds nothing to index.";
    }
    const used = plan.usageBytes === null ? "?" : formatBytes(plan.usageBytes);
    const quota = plan.quotaBytes === null ? "?" : formatBytes(plan.quotaBytes);
    return `zCloud: ${plan.plan ?? "unknown plan"}, ${used} of ${quota} used.`;
}

/**
 * Where a cloud walk may run (D31, ZP-09). The daemon walks the same queue on its own when the server sends cmd 621,
 * under its stage lock, and two walkers at once can write the saved place out of order or sweep what the other just
 * recorded. So with a daemon up the walk runs in it, through its channel; a process that holds the account but cannot
 * run the walk (a daemon older than the route, or another `sync` holding the lock) means no walk here.
 *
 * @param {object} args
 * @param {boolean} args.locked - whether another live process holds `daemon.lock`
 * @param {object|null} args.chan - the daemon's channel when it runs the `cloud` stage (`getSyncChannel(dir, "cloud")`)
 * @returns {{via: "local"|"daemon"|"skip", reason: string}}
 */
export function cloudWalkRoute({ locked, chan }) {
    if (chan) return { via: "daemon", reason: "" };
    if (locked) {
        return {
            via: "skip",
            reason:
                "another process holds this account (a listen/mcp daemon that cannot run the cloud walk, or another " +
                "sync), and it may walk the cloud queue itself; restart the daemon to pick the capability up",
        };
    }
    return { via: "local", reason: "" };
}

/**
 * The `walk` that runs a cloud walk in the daemon, for {@link cloudPass}. A daemon that did not run it throws, with
 * the reason the other daemon stages give.
 *
 * @param {string} accountDir
 * @returns {(params: object) => Promise<object>}
 */
function daemonCloudWalk(accountDir) {
    return async ({ onProgress, ...params }) => {
        const r = await syncViaDaemon(accountDir, { stage: "cloud", params, onEvent: onProgress });
        if (!r?.ok) throw new Error(daemonStageError(r));
        return r.result;
    };
}

/**
 * {@link cloudWalkRoute} for this account, with the `walk` it implies.
 *
 * @param {string} accountDir
 * @returns {{via: "local"|"daemon"|"skip", reason: string, walk?: (params: object) => Promise<object>}}
 */
function routeCloudWalk(accountDir) {
    const route = cloudWalkRoute({
        locked: checkLock(accountDir).locked,
        chan: getSyncChannel(accountDir, "cloud"),
    });
    return route.via === "daemon" ? { ...route, walk: daemonCloudWalk(accountDir) } : route;
}

/**
 * One walk of the zCloud index. Exit-free.
 *
 * The cursor is saved after every page and kept when the walk is complete, as Zalo keeps its last noise id: the
 * next walk starts there and reads only what is new (a killed or capped walk carries on from its last page, not from
 * the top). `full` ignores the saved place, walks from the top and sweeps what no page listed; an explicit `resume`
 * wins over the saved place.
 *
 * The walk itself runs where {@link cloudWalkRoute} says: here, or in the running daemon (`walk`), which also walks
 * this queue on its own and must not do it beside us.
 *
 * @param {object} api
 * @param {{resume?: string, full?: boolean, pageSize?: number, pages?: number,
 *   walk?: (params: {resume: string, full: boolean, pageSize?: number, maxPages?: number,
 *     onProgress: (p: object) => void}) => Promise<object>,
 *   verify?: (params: object) => Promise<object>, usage?: () => Promise<object>, myCloud?: () => Promise<object>,
 *   settings?: () => Promise<object>}} opts - `walk` runs the walk elsewhere (the daemon) and returns its stats;
 *   `verify`, `usage`, `myCloud` and `settings` replace the network calls (tests)
 * @returns {Promise<{status: "ok"|"unavailable"|"skipped", plan: object|null, stats: object}>} `skipped`: the account
 *   has no zCloud plan and nothing in the cloud, so no page was asked for (a `full` or `resume` walk is never skipped)
 */
export async function cloudPass(api, opts) {
    // The plan first: an account without zCloud has nothing in the cloud to index, and says so here instead of
    // walking an empty queue and leaving the person to wonder. A failed read is not a verdict: the walk goes on.
    const plan = await readCloudPlan(api, opts);
    if (plan) info(describeCloudPlan(plan));
    if (plan && plan.planCode === -1 && !plan.usageBytes && !opts.full && !opts.resume) {
        return { status: "skipped", plan, stats: { items: 0, pages: 0, failures: [], complete: true } };
    }
    const saved = getSyncState("cloudCursor");
    const resume = opts.resume || saved || "";
    const dryRun = Boolean(opts.dryRun);
    if (!opts.full && !opts.resume && saved) info("Reading the cloud queue from where the last walk stopped.");
    info(opts.full ? "Walking the whole zCloud queue…" : "Walking the zCloud media index…");
    if (dryRun) info("Dry run: nothing is written (no index change, no saved place, no message removed).");
    const onProgress = dryRun
        ? (p) => info(`  page ${p.page}`)
        : (p) => info(`  page ${p.page}: ${p.items} item(s) so far`);
    const stats =
        opts.walk && !dryRun
            ? await opts.walk({
                  resume: opts.resume || "",
                  full: !!opts.full,
                  pageSize: opts.pageSize,
                  maxPages: opts.pages,
                  onProgress,
              })
            : await syncCloudIndex({
                  api,
                  lastNoiseId: resume,
                  full: !!opts.full,
                  verify: opts.verify,
                  pageSize: opts.pageSize,
                  maxPages: opts.pages,
                  onProgress,
                  dryRun,
                  onPage: (p) => setSyncState("cloudCursor", p.cursor),
              });
    if (stats.failed && (dryRun ? !stats.pages : !stats.items && !stats.removed)) {
        return { status: "unavailable", plan, stats };
    }
    if (dryRun) {
        const convs = stats.conversations || [];
        success(
            `Dry run over ${stats.pages} page(s): ${stats.conversationDeletes || 0} 'delete conversation' ` +
                `entr${stats.conversationDeletes === 1 ? "y" : "ies"} for ${convs.length} conversation(s); ` +
                `${stats.messagesCleared || 0} cached message(s) in ${stats.conversationsCleared || 0} of them ` +
                "would be removed.",
        );
        for (const c of convs.filter((x) => x.messages)) {
            info(`  ${c.threadId} (${c.group ? "group" : "dm"}): ${c.messages} message(s) at or before ${c.cut}`);
        }
        return { status: "ok", plan, stats };
    }
    const bits = [`Recorded ${stats.items} cloud item(s) across ${stats.pages} page(s)`];
    if (stats.removed) bits.push(`removed ${stats.removed} the cloud no longer holds`);
    if (stats.swept) bits.push(`swept ${stats.swept} no page listed`);
    if (stats.messagesCleared) {
        bits.push(
            `cleared ${stats.messagesCleared} cached message(s) from ${stats.conversationsCleared} deleted conversation(s)`,
        );
    }
    success(`${bits.join(", ")}.`);
    if (stats.stalled) warning("Stopped early: zCloud said more follows but its cursor did not advance.");
    return { status: "ok", plan, stats };
}

/** Human-readable byte count for the download summary. */
function formatBytes(n) {
    if (!n) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Open the listener socket and resolve once the server's hello has been processed (or on close/error/timeout).
 *
 * @param {object} api
 * @param {number} waitMs
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export function connectListener(api, waitMs) {
    return new Promise((res) => {
        let settled = false;
        // Zalo sends nothing until the server's hello (cmd 1/1, which carries the key) has been processed, and
        // then pings at once before anything else. "Open" is therefore not "connected": a reconnect
        // that asked for sessions 1 ms ahead of the hello was closed again within seconds.
        const onHello = () => {
            try {
                api.listener.sendWs(pingPayload());
            } catch {
                /* a socket that cannot take a ping is reported by the close that follows */
            }
            done({ ok: true });
        };
        const onClosed = (code) =>
            done({ ok: false, reason: code === CLOSE_DUPLICATE ? "duplicate" : `closed (${code})` });
        const onError = (e) => done({ ok: false, reason: e && e.message ? e.message : "socket error" });
        // Every handler comes off again when this settles. It used to leave all
        // three behind, which was harmless while a process connected exactly
        // once -- a reconnect makes them accumulate, and a stale "closed"
        // handler would resolve the NEXT connect attempt with the PREVIOUS
        // socket's close code.
        const done = (v) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            api.listener.removeListener("cipher_key", onHello);
            api.listener.removeListener("closed", onClosed);
            api.listener.removeListener("error", onError);
            res(v);
        };
        const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), waitMs);
        api.listener.on("cipher_key", onHello);
        api.listener.on("closed", onClosed);
        api.listener.on("error", onError);
        api.listener.start({ retryOnClose: false });
    });
}

/** What Ctrl+C says while a restore lets go of the sessions it opened on the phone. */
function stoppingNotice() {
    warning("Stopping: releasing the sync on your phone. Press Ctrl+C again to quit at once.");
}

/**
 * Run the message restore on the daemon's socket, and let Ctrl+C stop it there: the first press asks the daemon
 * to cancel (it keeps what arrived and releases the sessions on the phone), a second quits at once and leaves the
 * cancel to finish by itself.
 *
 * @param {string} accountDir
 * @param {object} req - as for syncViaDaemon
 * @param {{proc?: object}} [opts] - the process, replaceable in a test
 * @returns {Promise<object|null>} syncViaDaemon's answer
 */
export function restoreViaDaemon(accountDir, req, { proc = process } = {}) {
    return whileInterruptible(
        (signal) => {
            signal.addEventListener("abort", () => void cancelViaDaemon(accountDir, { stage: req?.stage }), {
                once: true,
            });
            return syncViaDaemon(accountDir, req);
        },
        { onStop: stoppingNotice, proc },
    );
}

/** The shortest pause Zalo puts before retrying a socket that closed abnormally (its table: 2, 3, 5, 8 s). */
export const RECONNECT_DELAY_MS = 2000;

/**
 * Re-open the socket after it dropped mid-stage.
 *
 * Handed to `SyncV2.restore()` as its `reconnect`: that class never starts or
 * stops the listener itself, so the decision to reconnect is the caller's. A
 * 1006 is NOT in the server's own `close_and_retry_codes`
 * (`settings.features.socket`, measured: 5008 5007 3003 3000 5014 4002 5015
 * 5017 5016), so the supervisor will never retry one for us -- without this, a dropped
 * wire ends the run and the phone confirmation it already spent is gone.
 *
 * @param {object} api
 * @param {number} [waitMs=30000]
 * @param {number} [delayMs=RECONNECT_DELAY_MS] - how long to wait before opening the new socket
 * @returns {Promise<boolean>} true once a live socket is back
 */
export async function reconnectListener(api, waitMs = 30000, delayMs = RECONNECT_DELAY_MS) {
    // The listener nulls `ws` on close and refuses to start again while it is set,
    // so a socket still hanging around has to be put down first.
    if (api?.listener?.ws) await closeListener(api);
    // Zalo's first retry after a 1006 comes after 2 s (then 3, 5, 8); this one came after 0.5 s.
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    const r = await connectListener(api, waitMs);
    return r.ok === true;
}

/**
 * Real mobile restore over transfer-sync-v2 (socket cmd 590/591): enumerate
 * conversations, request message history sharded at <=30 partitions, decrypt
 * with libzproto, decode protobuf, map opaque conv ids to real thread ids via
 * the friend/group lists, and write into zalo.db. Sends ONE sync request the
 * owner confirms on their phone. See src/core/sync-v2/index.js.
 *
 * @param {{ownId: string, name?: string}} activeAcc
 * @param {{force?: boolean, wait?: number, days?: number}} opts
 */
async function runTransferSync(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);

    let api;
    let syncManager;
    try {
        api = getApi();
        syncManager = new SyncManager(api, activeAcc.ownId);
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    const win = resolveSyncWindow(opts.days, Date.now(), opts.from);

    // Debounce: skip a redundant run so we don't re-ping the phone, unless
    // --force. Asking for a wider window than the last run covered is not
    // redundant, so that is allowed through (reason "wider-window").
    const freshness = syncManager.checkSyncFreshness({ force: opts.force, coversFrom: win.from });
    if (freshness.skip) {
        success(
            `Already synced (last restore ${formatAge(freshness.ageMs)} ago) and nothing is missing since — the phone is not asked.`,
        );
        info("Pass --force to sync anyway.");
        process.exit(0);
    }
    if (freshness.reason === "wider-window") {
        info(`Last sync covered less than this — syncing ${win.label} despite the recent run.`);
    }

    // Transfer sync needs time for the phone confirmation; use a generous window.
    const waitMs = Math.max(CONFIRM_WAIT_MS / 1000, Number(opts.wait) || 0) * 1000;
    let exitCode = 1;

    // A running daemon holds the account's one web session and can run the
    // restore on it. Stopping it to sync used to be the only option, and the
    // stop/start opened a fresh coverage gap around the very run meant to
    // close one. See src/core/daemon-channel.js.
    const chan = getSyncChannel(accountDir, "messages");
    if (chan) {
        // SyncV2 opens the db itself on the local path; here it opens the
        // daemon's copy in the daemon's process, so the media tail below has
        // nothing to read from until we open ours.
        initDb(join(accountDir, "zalo.db"));
        info("A listen/mcp daemon holds this account's session — running the restore on its socket.");
        info("Nothing is stopped: it keeps capturing live messages while the restore runs.");
        info(`Restoring ${win.label}.`);
        if (win.clamped) info("(--days reaches past the oldest history this sync can request.)");
        warning("This sends ONE sync request to your phone — confirm the 'ĐỒNG BỘ NGAY' prompt when it appears.");
        const startedAt = Date.now();
        const r = await restoreViaDaemon(accountDir, {
            stage: "messages",
            params: {
                days: opts.days ?? null,
                from: opts.from,
                shardSize: opts.shardSize,
                fullResync: Boolean(opts.fullResync),
                waitMs,
            },
            onEvent: ({ phase, detail }) => {
                if (phase === "confirm") warning(detail);
                else if (detail) info(`  ${detail}`);
            },
        });
        if (!r?.ok) {
            error(`Failed: ${daemonStageError(r)}`);
        } else {
            reportRestore(r.result, win, { startedAt, keep: ownThreadIds(api, activeAcc.ownId) });
            exitCode = 0;
        }
    } else if (!acquireLock(accountDir)) {
        error(`A listen daemon is already running for account ${activeAcc.ownId}.`);
        // It holds the lock but published no channel, so it cannot run the
        // restore for us either. Restarting it is what makes that possible.
        info("Stop it first — one socket per account.");
        info("(A daemon started with a working sync channel would have run this restore on its own socket.)");
        process.exit(1);
    } else {
        // One heartbeat for the whole socket window. `SyncV2.restore()` can
        // hold this socket idle for minutes waiting on the phone, and the
        // server-advised ping is 180000 ms -- the full width of that wait.
        let heartbeat = null;
        try {
            info("Connecting…");
            const connected = await connectListener(api, 30000);
            if (!connected.ok) {
                if (connected.reason === "duplicate") {
                    error("Zalo closed this connection: another web session is already open on this account.");
                    info(
                        "Zalo allows one web session per account. Sign out of Zalo in your browser, then run this again.",
                    );
                } else {
                    error(`Could not open a connection: ${connected.reason}`);
                }
            } else {
                syncManager.markConnected();
                heartbeat = startKeepAlive(api.listener);
                info(`Restoring ${win.label}.`);
                if (win.clamped) info("(--days reaches past the oldest history this sync can request.)");
                warning(
                    "This sends ONE sync request to your phone — confirm the 'ĐỒNG BỘ NGAY' prompt when it appears.",
                );
                const sv = new SyncV2(api, activeAcc.ownId);
                const startedAt = Date.now();
                const res = await whileInterruptible(
                    (signal) =>
                        sv.restore({
                            days: opts.days,
                            from: opts.from,
                            shardSize: opts.shardSize,
                            fullResync: Boolean(opts.fullResync),
                            waitMs,
                            signal,
                            // This command owns the socket for the whole run, so it owns
                            // the heartbeat too -- see runUnifiedSync for why.
                            keepAlive: false,
                            reconnect: () => reconnectListener(api),
                            onSelfName: (name) => updateAccountName(activeAcc.ownId, name),
                            onStatus: ({ phase, detail }) => {
                                if (phase === "confirm") warning(detail);
                                else if (detail) info(`  ${detail}`);
                            },
                        }),
                    { onStop: stoppingNotice },
                );
                reportRestore(res, win, { startedAt, keep: ownThreadIds(api, activeAcc.ownId) });
                exitCode = 0;
            }
        } catch (err) {
            error(`Failed: ${err.message}`);
        } finally {
            try {
                heartbeat?.stop();
            } catch {
                /* already stopped */
            }
            try {
                api.listener.stop();
            } catch {
                // already closed
            }
            releaseLock(accountDir);
        }
    }

    // Media is fetched only after the socket is closed and the lock released:
    // it needs neither, and holding them through a multi-thousand-file
    // download would block `listen` for no reason. A failure here never turns
    // a successful restore into a failed run -- the messages are already safe.
    if (exitCode === 0 && !opts.messagesOnly) {
        try {
            await fetchMediaAfterRestore(accountDir, api, win.from, { limit: opts.mediaLimit });
        } catch (err) {
            warning(`Media download stopped: ${err.message}`);
            info("The messages are stored. Run `zalo-agent sync-media` to retry the files.");
        }
    } else if (exitCode === 0 && opts.messagesOnly) {
        const pending = countPendingAttachments();
        if (pending)
            info(`${pending} attachment(s) left undownloaded (--messages-only). Run \`zalo-agent sync-media\`.`);
    }
    process.exit(exitCode);
}

/**
 * How long a conversation must have been quiet before a restore started for
 * that restore's conversation list to call it gone.
 *
 * The list is taken early in a run that can last many minutes, and a
 * conversation that starts meanwhile cannot be in it. Its messages carry
 * Zalo's clock, the run's start time carries ours, so the margin also absorbs
 * a local clock running ahead. Sparing a recently active conversation costs
 * nothing: the next full-history sync lists it or marks it.
 */
const LIST_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * What a restore's conversation list can prove gone, and for which kinds.
 *
 * The list may mark a cached conversation gone only when it is the phone's
 * WHOLE list and every conversation in it was matched to a thread id:
 *
 *  - a --days/--from run lists only what was active in its window;
 *  - a partial run lists only the shards that arrived;
 *  - a listed conversation the restore could not map keeps an opaque
 *    `oneone/…` / `group/…` id and could be ANY cached thread of that kind (a
 *    group you left, if the phone still lists it: only current groups are in
 *    the map);
 *  - a listed conversation that returned no messages is in no id list at all.
 *
 * Marking in any of those cases would have prune-orphans delete the media of
 * a conversation the account still has.
 *
 * @param {object} res - SyncV2.restore() result
 * @param {{from: number}} win - resolveSyncWindow() result
 * @returns {{present: string[], complete: boolean, markKinds: string[], unresolved: number, silent: number}}
 */
function conversationListProof(res, win) {
    const present = Array.isArray(res?.liveThreadIds) ? res.liveThreadIds.map(String) : [];
    const listed = Number(res?.conversations) || 0;
    const complete = win?.from <= FULL_HISTORY_FROM && res?.reason === "complete" && listed > 0;
    const opaque = { dm: 0, group: 0 };
    for (const id of present) {
        if (id.startsWith("oneone/")) opaque.dm++;
        else if (id.startsWith("group/")) opaque.group++;
    }
    const silent = Math.max(0, listed - present.length);
    const markKinds = complete && !silent ? ["dm", "group"].filter((k) => !opaque[k]) : [];
    return { present, complete, markKinds, unresolved: opaque.dm + opaque.group, silent };
}

/**
 * Threads a conversation list never marks gone: the account's own uid and its
 * My Documents chat (`loginInfo.send2me_id`).
 *
 * The friend list never holds the self-chat, so a restore can list it under an
 * id the cache does not use, or not map it at all -- and its media is what the
 * owner saved to themselves.
 *
 * @param {object} api
 * @param {string} ownId
 * @returns {string[]}
 */
function ownThreadIds(api, ownId) {
    let send2me = null;
    try {
        send2me = api?.getContext?.()?.loginInfo?.send2me_id ?? null;
    } catch {
        /* no session context: the own uid is still kept */
    }
    return [ownId, send2me].filter(Boolean).map(String);
}

/**
 * Record a restore's conversation list in zalo.db, so every later command
 * sees what it said -- prune-orphans and forget --orphans run long after the
 * list is gone.
 *
 * @param {object} res - SyncV2.restore() result
 * @param {{from: number}} win
 * @param {{startedAt?: number, keep?: string[]}} ctx - when the restore was started, and
 *   the threads never to mark ({@link ownThreadIds})
 * @returns {object|null} the proof and what was recorded; null when nothing was
 */
function recordRestoreList(res, win, ctx) {
    const startedAt = Number(ctx?.startedAt);
    if (!Number.isFinite(startedAt)) return null;
    const proof = conversationListProof(res, win);
    if (!proof.present.length) return null;
    const recorded = recordConversationList({
        present: proof.present,
        clearBefore: startedAt,
        markBefore: startedAt - LIST_CLOCK_SKEW_MS,
        markKinds: proof.markKinds,
        keep: ctx.keep || [],
    });
    return { ...proof, ...recorded };
}

/**
 * Report a finished restore, in the words `sync-mobile --transfer` has always
 * used. Exit-free, and says what happened so `sync` can summarize it.
 *
 * Also records the restore's conversation list first (see recordRestoreList),
 * so the orphans it reports are the ones `sync-media --prune-orphans` and
 * `conv forget --orphans` will act on.
 *
 * @param {object} res - SyncV2.restore() result
 * @param {{label: string, days: number|null, from: number}} win
 * @param {{startedAt?: number, keep?: string[]}} [ctx] - see recordRestoreList
 * @returns {{status: "ok"|"partial"|"unconfirmed", reason: string}}
 */
export function reportRestore(res, win, ctx = {}) {
    // Before the early returns: a thread IN a partial list is still present.
    let list = null;
    try {
        list = recordRestoreList(res, win, ctx);
    } catch (e) {
        warning(`Could not record the conversation list: ${e.message}`);
    }
    if (res.conversations === 0 && res.reason === "empty-window") {
        // The phone answered; the window is just empty. Different problem,
        // different advice.
        success(`Nothing to restore — no conversation activity in ${win.label}.`);
        if (win.days) info("Pass a larger --days, or drop --days for full history.");
        return { status: "ok", reason: "phone confirmed: nothing missed in this window" };
    }
    if (res.reason === "cancelled") {
        warning(`Cancelled: ${res.messagesSaved} message(s) from ${res.conversations} conversation(s) were stored.`);
        info("The sync was released on your phone. Run it again to fetch the rest.");
        return { status: "partial", reason: "cancelled by you" };
    }
    if (res.reason === "partial" || res.reason === "socket-lost") {
        const how =
            res.reason === "socket-lost"
                ? "the connection dropped"
                : res.requestFailure
                  ? "Zalo stopped answering the sync requests"
                  : res.rowErrors
                    ? "some messages could not be written"
                    : "the run was cut short";
        if (res.rowErrors) {
            warning(
                `${res.rowErrors} message(s) could not be written to the local cache (${res.firstRowError ?? "unknown error"}). ` +
                    "Their conversations are not marked as restored, so the next run asks for them again.",
            );
        }
        warning(
            `Partial restore: ${res.messagesSaved} message(s) from ${res.conversations} conversation(s) before ${how}.`,
        );
        info("What arrived is stored. Re-run with --force to fetch the rest.");
        if (res.reason === "socket-lost" && res.resumes) {
            info(`The connection was re-established ${res.resumes} time(s) and dropped again.`);
        }
        return { status: "partial", reason: `${res.messagesSaved} message(s) before ${how}` };
    }
    if (res.conversations === 0) {
        warning("No conversations returned — the phone prompt may not have been confirmed in time. Try again.");
        return { status: "unconfirmed", reason: "the phone prompt was not confirmed in time" };
    }
    success(
        `Restored ${res.messagesSaved} message(s) from ${res.conversations} conversation(s) (${win.label}) into the local cache.`,
    );
    info(
        `Threads resolved to real ids/names: ${res.threadsMapped}; unresolved (non-friend or OA): ${res.threadsUnmapped}.`,
    );
    const breakdown = Object.entries(res.typeCounts || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([t, c]) => `${t} ${c}`)
        .join(", ");
    if (breakdown) info(`By type: ${breakdown}.`);
    if (res.attachmentsSaved) info(`${res.attachmentsSaved} message(s) carry media.`);
    // The RECORDED orphans -- this restore's list included -- read exactly as
    // the two commands recommended below read them. This used to pass the
    // list straight in, which reported conversations neither command could see.
    try {
        const orphans = getOrphanThreads();
        const withData = orphans.filter((t) => (t.messages || 0) + (t.files || 0) > 0);
        if (withData.length) {
            const files = withData.reduce((n, t) => n + (t.files || 0), 0);
            warning(
                `${withData.length} conversation(s) are no longer on your account but still cached here (${files} downloaded file(s)).`,
            );
            info("Reclaim the space with `zalo-agent sync-media --prune-orphans`,");
            info("or remove them entirely with `zalo-agent conv forget --orphans`.");
        }
        if (list?.complete && list.unproven) {
            const why = [];
            if (list.unresolved)
                why.push(`${list.unresolved} listed conversation(s) could not be matched to a thread id`);
            if (list.silent) why.push(`${list.silent} listed conversation(s) returned no messages`);
            if (!why.length) why.push("their kind (DM or group) is not recorded");
            info(
                `${list.unproven} other cached conversation(s) are missing from the conversation list but were not marked gone: ${why.join("; ")}.`,
            );
        }
    } catch {
        /* orphan reporting must never fail a successful restore */
    }
    return { status: "ok", reason: `${res.messagesSaved} message(s) from ${res.conversations} conversation(s)` };
}

/** How often a media run prints a progress line: every this many files finished, or this often, whichever is first. */
const MEDIA_PROGRESS_EVERY = 50;
const MEDIA_PROGRESS_MS = 30000;

/**
 * The progress printer of a media run. It counts files *finished* (saved or failed), not only saved ones: a run
 * that walks through a stretch of links that are all gone used to print nothing for an hour and look frozen.
 *
 * @param {object} [o]
 * @param {number} [o.every] - files between lines
 * @param {number} [o.everyMs] - longest silence between lines while files keep finishing
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.print]
 * @returns {(p: object) => void} the `onProgress` to hand the downloader
 */
export function mediaProgressPrinter({
    every = MEDIA_PROGRESS_EVERY,
    everyMs = MEDIA_PROGRESS_MS,
    now = Date.now,
    print = info,
} = {}) {
    let lastCount = 0;
    let lastAt = now();
    return (p) => {
        if (p?.phase !== "attempted") return;
        const t = now();
        if (p.attempted !== p.total && p.attempted - lastCount < every && t - lastAt < everyMs) return;
        lastCount = p.attempted;
        lastAt = t;
        const dead =
            (p.dead ? `, ${p.dead} known dead` : "") +
            (p.oldInCloud ? `, ${p.oldInCloud} old in zCloud` : "") +
            (p.oldGone ? `, ${p.oldGone} old gone` : "") +
            (p.oldNoAnswer ? `, ${p.oldNoAnswer} old no answer` : "");
        print(
            `  ${p.attempted}/${p.total} files — ${p.downloaded} saved, ${p.failed} failed${dead} (${formatBytes(p.bytes)})`,
        );
    };
}

/**
 * Say which old files are gone (404 from Zalo's servers), which are kept in zCloud with no key here, and what the
 * zCloud source did.
 *
 * @param {object} stats - a download run's result
 * @param {string} ownId - the account, for the command it names
 */
function reportAgeAndCloud(stats, ownId) {
    if (stats.waiting) {
        info(
            `${stats.waiting} video(s) or large file(s) wait until opened (\`media.onOpen\`): ` +
                "`zalo-agent sync-media --msg <msgId>` fetches one. Zalo's links expire, so an old one may be gone.",
        );
    }
    if (stats.oldGone) {
        info(
            `${stats.oldGone} old file(s) are no longer on Zalo's servers (they answered 404) and not in zCloud. ` +
                "Later runs do not ask again (`--retry-dead` does).",
        );
    }
    if (stats.oldNoAnswer) {
        info(
            `${stats.oldNoAnswer} old file(s) not in zCloud got no answer from Zalo's servers, even after retries. ` +
                "They are not marked gone: the next run asks again.",
        );
    }
    if (stats.oldInCloud) {
        info(
            `${stats.oldInCloud} old file(s) are gone from Zalo's servers but kept in zCloud: they open with the ` +
                `account's cloud key. Store it once with \`zalo-agent cloud key setup --account ${ownId} --confirm\` ` +
                "(a QR login stores it too); the next run fetches them.",
        );
    }
    if (stats.fromCloud) info(`${stats.fromCloud} file(s) came from zCloud.`);
    if (stats.cloudFailed) {
        warning(`${stats.cloudFailed} zCloud fetch(es) failed (${describeDownloadReasons(stats.reasons, "cloud")}).`);
    }
}

/** zCloud plans whose files a download may take from zCloud: paid, and the grace period after it. */
const CLOUD_PLAN_STATES = new Set(["paid", "grace"]);

/** How long the plan check may take. */
const PLAN_CHECK_MS = 30_000;

/**
 * The zCloud source of a `sync-media --from-zcloud` run: the plan checked (zCloud must be on), then the account's
 * cloud key read from standard input or a prompt. The key is held in the returned object for this run only.
 *
 * @param {object|null} api
 * @param {{keyStdin?: boolean, keyPrompt?: boolean}} opts
 * @param {string} ownId
 * @param {object} [deps] - stand-ins (tests): `usage()`, `readStdin()`, `prompt()`, `isTTY`
 * @returns {Promise<{privateKey: import("node:crypto").KeyObject}|null>} null after saying why
 */
export async function openCloudSource(api, opts, ownId, deps = {}) {
    if (!api && !deps.usage) {
        error("--from-zcloud needs the account's session: log in first.");
        return null;
    }
    let planCode = null;
    try {
        const usage = await Promise.race([
            (deps.usage ?? (() => getCloudUsage(api)))(),
            new Promise((_, reject) => setTimeout(() => reject(new Error("no answer in 30 s")), PLAN_CHECK_MS).unref()),
        ]);
        planCode = summarizeCloudQuota(usage ?? {}, {}).planCode;
        noteCloudPlan(planCode);
    } catch (e) {
        error(`Could not read the account's zCloud plan: ${e.message}`);
        return null;
    }
    const state = zcloudState(planCode);
    if (!CLOUD_PLAN_STATES.has(state)) {
        error(
            `This account's zCloud plan is ${state} (${planCode ?? "none"}): Zalo serves files from zCloud only on a ` +
                "zCloud plan, so there is nothing to fetch from there.",
        );
        return null;
    }
    const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY);
    let text;
    try {
        if (opts.keyStdin) {
            text = await (deps.readStdin ?? readSecretFromStream)();
        } else if (opts.keyPrompt) {
            text = await (deps.prompt ?? promptSecret)("The account's zCloud key (not shown): ");
        } else {
            // No run-time key given: use a cloud key sealed by `cloud key setup`, if there is one.
            const stored = (deps.loadStoredKey ?? loadCloudKey)(ownId);
            if (stored?.privateKeyPkcs8Base64) {
                const privateKey = importCloudPrivateKey(stored.privateKeyPkcs8Base64);
                info(`Fetching files kept in zCloud for account ${ownId} with the stored cloud key.`);
                return { privateKey };
            }
            if (isTTY) {
                text = await (deps.prompt ?? promptSecret)("The account's zCloud key (not shown): ");
            } else {
                error(
                    "--from-zcloud needs the account's cloud key: store it with `cloud key setup`, give --key-stdin, " +
                        "or use --key-prompt in a terminal.",
                );
                return null;
            }
        }
        const privateKey = importCloudPrivateKey(text);
        text = null;
        info(`Fetching files kept in zCloud for account ${ownId} with the key given (held for this run only).`);
        return { privateKey };
    } catch (e) {
        error(e.message);
        return null;
    }
}

/** What the first Ctrl+C during a media run says. */
function mediaStoppingNotice() {
    warning("Stopping the download: nothing half-written is kept. Press Ctrl+C again to quit at once.");
}

/**
 * Download everything the restore just recorded.
 *
 * Scoped to the window just synced and never to pruned media, but otherwise
 * uncapped: the point of a default-on fetch is that a restored
 * conversation is complete, and a silent 500-file ceiling would leave it not
 * obviously broken. Interrupting is safe -- `sync-media` resumes from whatever
 * still has no localPath.
 *
 * @param {string} accountDir
 * @param {object|null} api - needed only to renew expired links
 * @param {number} [since] - epoch ms; only media inside the window this run covered
 * @param {{limit?: number}} [cap] - `limit`: download at most this many files in this run (`--media-limit`)
 */
async function fetchMediaAfterRestore(accountDir, api, since, { limit } = {}) {
    const pending = countPendingAttachments();
    if (!pending) return null;

    const capped = Number.isFinite(limit) && limit > 0 && limit < pending;
    info(
        `Downloading ${capped ? `up to ${limit} of ${pending}` : pending} attachment(s) — no phone confirmation needed. ` +
            "Ctrl-C is safe; it resumes.",
    );
    const progress = mediaProgressPrinter();
    const stats = await whileInterruptible(
        (signal) =>
            downloadSyncedMedia({
                api,
                accountDir,
                limit: Number.MAX_SAFE_INTEGER,
                // Only media inside the window this run actually covered, and never
                // anything deliberately pruned. Without both, a sync silently undoes a
                // `sync-media --prune`: pruning clears localPath to requeue the row, so
                // an unscoped fetch re-downloads exactly what was just deleted.
                since: Number.isFinite(since) && since > 0 ? since : undefined,
                includePruned: false,
                // Two at a time, as Zalo fetches: a burst is what the CDN answers with 403 and 429.
                concurrency: 2,
                maxFiles: limit,
                threadNames: getThreadNames(),
                signal,
                onProgress: progress,
            }),
        { onStop: mediaStoppingNotice },
    );
    success(`Downloaded ${stats.downloaded}/${stats.considered} file(s) (${formatBytes(stats.bytes)}).`);
    if (stats.outOfRoom) {
        warning(
            `Stopped: ${stats.outOfRoom.message}. The rest are still pending; free some space or raise the limit, then run it again.`,
        );
    }
    if (stats.interrupted) {
        warning(
            `Stopped after ${stats.attempted} of ${stats.considered}; the rest are still pending — \`zalo-agent sync-media\` continues.`,
        );
    }
    if (stats.deferred) {
        info(
            `${stats.deferred} more file(s) are waiting (this run was capped at ${limit}); run \`zalo-agent sync-media\` to continue.`,
        );
    }
    if (stats.dead) {
        info(
            `${stats.dead} link(s) known dead from an earlier run (HTTP 404/410) were skipped without a request; ` +
                "`zalo-agent sync-media --retry-dead` asks again.",
        );
    }
    reportAgeAndCloud(stats, basename(accountDir));
    if (stats.expired) {
        warning(`${stats.expired} link(s) are gone (${describeDownloadReasons(stats.reasons, "expired")}).`);
        if (stats.cloudBacked) {
            info(
                `${stats.cloudBacked} of the files that are gone are listed in your zCloud index: ` +
                    "`zalo-agent sync-media --from-zcloud` fetches them with the account's cloud key.",
            );
        }
        info("Zalo keeps media for a limited time; past that the file exists only on the sending device.");
    }
    if (stats.throttled) {
        warning(
            `${stats.throttled} request(s) were rate limited (${describeDownloadReasons(stats.reasons, "throttled")}).`,
        );
        info("Re-run `zalo-agent sync-media` later to pick them up; a lower --concurrency helps.");
    }
    if (stats.unknown) {
        warning(
            `${stats.unknown} request(s) failed without saying why (${describeDownloadReasons(stats.reasons, "unknown")}).`,
        );
        info("403 is ambiguous — a lapsed signature and load look identical. Re-run `zalo-agent sync-media` first;");
        info("if they keep failing, only a fresh `zalo-agent sync --from <YYYY-MM-DD>` can hand back a new link.");
    }
    if (stats.abortedEarly) warning("Media stopped early after too many unusable responses; nothing is lost.");
    return stats;
}

/**
 * Stop the listener and wait for its socket to actually close.
 *
 * stop() returns at once, but the socket's own onclose runs later and resets
 * the listener a second time. Releasing daemon.lock before that lands would let
 * a `listen` started in the gap be nulled by our late reset. Bounded, so a
 * socket that already died cannot hang the run.
 *
 * @param {object} api
 * @param {number} [ms=3000]
 * @returns {Promise<void>}
 */
function closeListener(api, ms = 3000) {
    return new Promise((res) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            res();
        };
        const timer = setTimeout(finish, ms);
        try {
            api.listener.once("closed", finish);
            api.listener.once("disconnected", finish);
            api.listener.stop();
        } catch {
            finish();
        }
    });
}

/** True while the listener's socket is connecting or open. */
function socketAlive(api) {
    const ws = api?.listener?.ws;
    return Boolean(ws) && ws.readyState <= 1;
}

/** One line per stage, for the human summary. */
const STATUS_MARK = { ok: "✓", partial: "◐", skipped: "–", unavailable: "○", unconfirmed: "?", failed: "✗" };

/**
 * Print a plan without running it.
 *
 * @param {object} plan - planSyncRun() result
 * @param {object} win - resolveSyncWindow() result
 * @param {boolean} jsonMode
 */
function printPlan(plan, win, jsonMode) {
    output(
        {
            window: win.label,
            openSocket: plan.openSocket,
            viaDaemon: plan.viaDaemon,
            cloudViaDaemon: Boolean(plan.cloudViaDaemon),
            stages: plan.stages.map((s) => ({
                stage: s.name,
                transport: s.transport,
                run: s.run,
                via: s.via,
                wakesPhone: s.phone && s.run,
                why: s.why,
            })),
        },
        jsonMode,
        () => {
            info(`Plan for \`zalo-agent sync\` — ${win.label}. Nothing has been sent.`);
            if (plan.viaDaemon) {
                info("Runs the socket stages on the running listen/mcp daemon's socket — opens no WebSocket here,");
                info("stops nothing, and the daemon keeps capturing live messages throughout.");
            } else {
                info(plan.openSocket ? "Opens the WebSocket once, for the socket stages." : "Opens no WebSocket.");
            }
            if (plan.cloudViaDaemon) {
                info("The zCloud walk runs in the running daemon (it walks the same queue on its own; two walkers");
                info("would write its saved place out of order).");
            }
            for (const s of plan.stages) {
                const tag = s.run ? (s.phone ? "RUN  (wakes your phone)" : "RUN") : "skip";
                // The transport column says HOW; this says WHOSE socket.
                const where = s.run && s.via === "daemon" ? `${s.transport}→daemon` : s.transport;
                console.log(`    ${tag.padEnd(24)} ${s.name.padEnd(10)} ${where.padEnd(14)} ${s.why || s.label}`);
            }
        },
    );
}

/**
 * One run that pulls every kind of message state the account has.
 *
 * Reactions, pinned conversations, notes, polls and reminders are all state
 * of the messages and conversations, and they were split across five
 * commands -- two of which each opened their own socket and took their own
 * lock, so a full refresh meant running five things in the right order and
 * evicting a browser Zalo session twice. This runs them as stages of one process: one lock,
 * one socket window shared by the socket stages, then the REST stages, and one
 * exit code at the end. The five commands remain for targeted re-runs.
 *
 * Order, and why:
 *   1. open the socket once, with a live-store tap throughout, so nothing
 *      that arrives during the run is lost;
 *   2. restore messages (the only phone prompt, at most once), alone and
 *      exactly as `sync-mobile --transfer` does -- running the reaction drain
 *      beside it cost the restore its socket on every live attempt;
 *   3. drain the reaction backlog on the same socket;
 *   4. retry reactions whose message was not stored when they arrived;
 *   5. close the socket, wait for it, release the lock;
 *   6. REST stages: pinned/unread, boards, cloud, then media last.
 *
 * Never calls a run* function: those end the process. Only exit-free helpers.
 *
 * @param {{ownId: string}} activeAcc
 * @param {object} opts - command options
 * @param {boolean} jsonMode
 */
/**
 * For the fleet's account jobs (ZALO_JOB_PROGRESS=1, src/core/fleet-jobs.js): one machine-readable line on stderr per
 * plan, stage result and phone step, so a console sees each stage as it happens. stdout stays the one --json result.
 *
 * @param {object} event
 */
function jobProgress(event) {
    if (process.env.ZALO_JOB_PROGRESS !== "1") return;
    try {
        process.stderr.write(`${JOB_PROGRESS_MARK}${JSON.stringify(event)}\n`);
    } catch {
        /* stderr gone: the job still ends with the command's result */
    }
}

let phoneSeen = null;

/** The restore's phases that only come once the phone has accepted (a daemon of an older version sends no `progress`). */
const AFTER_CONFIRM = new Set(["resolve", "messages", "progress"]);

/**
 * One event of a restore, for the job: the phone prompt's steps (the prompt shows, the phone accepted) and where the
 * restore is (`progress`, src/core/sync-v2/progress.js).
 *
 * @param {{phase: string, progress?: object}} event
 */
function restoreProgress({ phase, progress }) {
    if (phase === "confirm") {
        if (phoneSeen !== "waiting") jobProgress({ type: "phone", state: "waiting" });
        phoneSeen = "waiting";
    } else if (phoneSeen !== "confirmed" && (progress?.confirmedAt || AFTER_CONFIRM.has(phase))) {
        jobProgress({ type: "phone", state: "confirmed" });
        phoneSeen = "confirmed";
    }
    if (progress) jobProgress({ type: "progress", stage: "messages", progress });
}

async function runUnifiedSync(activeAcc, opts, jsonMode) {
    phoneSeen = null;
    const accountDir = getAccountDir(activeAcc.ownId);
    initDb(join(accountDir, "zalo.db"));

    let api;
    let syncManager;
    try {
        api = getApi();
        syncManager = new SyncManager(api, activeAcc.ownId);
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    const win = resolveSyncWindow(opts.days, Date.now(), opts.from);
    const freshness = syncManager.checkSyncFreshness({ force: opts.force, coversFrom: win.from });
    const want = {
        messages: opts.messages !== false,
        reactions: opts.reactions !== false,
        convState: opts.convState !== false,
        boards: opts.boards !== false,
        cloud: opts.cloud !== false,
        media: opts.media !== false,
    };

    // A running listen/mcp daemon holds the account's one web session — and can
    // now run the socket stages on it. So a daemon being up no longer means
    // these stages are skipped, and the old recipe (stop it, sync, start it
    // again) is no longer the way to close a gap: the stop/start itself opened
    // a fresh ~70s hole with no repair path. See src/core/daemon-channel.js.
    const chan = getSyncChannel(accountDir);
    // A daemon holds the account but its channel did not answer (or it runs on another engine of the pool): any stage
    // here would log in a second time, and Zalo signs the daemon out for it (owner, 2026-11-30). Nothing runs.
    if (!chan && !opts.plan) {
        const held = checkLock(accountDir);
        if (held.locked) {
            error(
                `The account's daemon (pid ${held.pid}${held.host ? ` on ${held.host}` : ""}) holds it, but its sync ` +
                    "channel did not answer: nothing was synced, since a second login would sign the daemon out. " +
                    "Run the sync where the daemon runs, or restart the daemon and sync again.",
            );
            process.exit(1);
        }
    }

    if (opts.plan) {
        printPlan(
            planSyncRun({
                want,
                freshness,
                lockOk: !checkLock(accountDir).locked,
                daemonChannel: Boolean(chan),
                cloudRoute: cloudWalkRoute({
                    locked: checkLock(accountDir).locked,
                    chan: getSyncChannel(accountDir, "cloud"),
                }),
            }),
            win,
            jsonMode,
        );
        process.exit(0);
    }

    // Take the lock only if a socket stage could run HERE: REST stages need
    // neither the socket nor exclusivity, exactly as sync-boards and sync-media
    // never did, and a stage running on the daemon runs under the daemon's own
    // lock — taking it is neither possible nor wanted.
    const mightUseSocket = (want.messages && !freshness.skip) || want.reactions;
    const lockHeld = mightUseSocket && !chan ? acquireLock(accountDir) : false;
    // `lockOk` asks one thing: may THIS process open the socket? Moot when no
    // socket stage is wanted; no when a daemon is serving one (it holds the
    // lock, and `daemonChannel` is what turns that from a skip into a hand-off).
    const lockOk = !mightUseSocket ? true : chan ? false : lockHeld;
    const plan = planSyncRun({ want, freshness, lockOk, daemonChannel: Boolean(chan) });
    const runs = (name) => plan.stages.find((s) => s.name === name)?.run;

    const results = [];
    // Each result carries a code beside its sentence: a console shows the code's own words (src/core/reason-codes.js).
    const record = (stage, status, reason = "", stats = undefined) => {
        const code = reasonCode(status, reason);
        results.push({ stage, status, reason, code, stats });
        jobProgress({ type: "stage", stage, status, reason, code, stats });
    };
    jobProgress({
        type: "plan",
        stages: plan.stages.map((s) => ({ name: s.name, run: Boolean(s.run), why: s.why ?? null })),
    });
    for (const s of plan.stages) if (!s.run) record(s.name, "skipped", s.why);

    // ---- socket stages on the running daemon's socket
    //
    // Nothing here opens a connection, takes the lock or stops anything. The
    // daemon runs each stage on the session it already holds and streams the
    // same progress callbacks back, so the run reads identically -- and it
    // keeps capturing live traffic throughout, which is the entire point:
    // the stop/sync/start recipe this replaces lost every message that
    // arrived in the ~70s the daemon was down.
    if (plan.viaDaemon) {
        info("A listen/mcp daemon holds this account's session — running the socket stages on it.");
        info("Nothing is stopped, so live capture continues while they run.");

        if (runs("messages")) {
            info(`Restoring ${win.label}.`);
            if (win.clamped) info("(--days reaches past the oldest history this sync can request.)");
            // Unchanged by the hand-off. The daemon supplies the socket; only
            // the owner's phone can supply the history.
            warning("This sends ONE sync request to your phone — confirm the 'ĐỒNG BỘ NGAY' prompt when it appears.");
            const startedAt = Date.now();
            const r = await restoreViaDaemon(accountDir, {
                stage: "messages",
                params: {
                    days: opts.days ?? null,
                    from: opts.from,
                    shardSize: opts.shardSize,
                    fullResync: Boolean(opts.fullResync),
                    waitMs: Math.max(CONFIRM_WAIT_MS / 1000, Number(opts.wait) || 0) * 1000,
                },
                onEvent: (event) => {
                    const { phase, detail } = event;
                    restoreProgress(event);
                    if (phase === "confirm") warning(detail);
                    else if (detail) info(`  ${detail}`);
                },
            });
            if (!r?.ok) {
                const why = daemonStageError(r);
                warning(`Message restore failed: ${why}`);
                record("messages", "failed", why);
            } else {
                const rep = reportRestore(r.result, win, { startedAt, keep: ownThreadIds(api, activeAcc.ownId) });
                record("messages", rep.status, rep.reason, {
                    conversations: r.result.conversations,
                    messagesSaved: r.result.messagesSaved,
                });
            }
        }

        if (runs("reactions")) {
            info("Requesting the reaction backlog (cmd 610 for 1-1, 611 for groups)…");
            const r = await syncViaDaemon(accountDir, {
                stage: "reactions",
                params: { waitMs: DRAIN_WAIT_MS, maxPages: DRAIN_PAGES, applyRemovals: opts.removals !== false },
                onEvent: reactionProgress,
            });
            if (!r?.ok) {
                const why = daemonStageError(r);
                warning(`Reaction backlog failed: ${why}`);
                record("reactions", "failed", why);
            } else if (!r.result.received && r.result.socketAlive === false) {
                // Same rule as the local path: an empty drain on a dead socket
                // is a lost connection, not the caught-up queue it looks like.
                warning("Reaction backlog: the daemon's socket closed before it answered.");
                record("reactions", "failed", "socket closed before the backlog answered");
            } else {
                const rep = reportReactionStage(r.result, r.result.placed || 0, r.result.unresolvedLeft || 0);
                record("reactions", rep.status, rep.reason, rep.stats);
            }
        }
    }

    // ---- socket window
    if (plan.openSocket) {
        let detachLive = () => {};
        // ONE heartbeat for the whole socket window, covering every socket
        // stage and the gaps between them.
        //
        // The socket is not unpinged without this -- the listener sends Zalo's
        // `cmd 2/1` ping on the interval the server hands out at login, which
        // this account's login reports as 180000 ms, the same value every Zalo
        // session uses. The problem is that 180 s is the entire width
        // of the phone wait: the restore sends nothing and receives nothing for
        // minutes, so the flow can sit silent right up against the server's own
        // liveness bound with no margin, and one late ping means six minutes of
        // silence. This pings at a third of that, and counts the echoes -- a
        // ping count running ahead of the echo count is the only trace a bare
        // 1006 (no close frame) ever leaves behind.
        //
        // It reads `listener.ws` fresh on every tick, so it keeps working
        // across the reconnect `reconnectListener` performs mid-restore.
        let heartbeat = null;
        try {
            info("Connecting…");
            const connected = await connectListener(api, 30000);
            if (!connected.ok) {
                const why =
                    connected.reason === "duplicate"
                        ? "another web session is open on this account (sign out of Zalo in your browser)"
                        : `could not open a connection: ${connected.reason}`;
                warning(`Socket stages skipped — ${why}.`);
                for (const n of ["messages", "reactions"]) if (runs(n)) record(n, "failed", why);
            } else {
                syncManager.markConnected();
                heartbeat = startKeepAlive(api.listener);

                // The restore runs FIRST and ALONE, exactly as `sync-mobile
                // --transfer` runs it -- its own live-store tap included. The
                // first version drained the reaction backlog concurrently, as
                // Zalo does on connect, and the restore then lost its socket
                // (close 1006) at batch 0 of 5 on both live attempts, right after
                // the phone confirmed. The same window on the same account
                // restored 11,324 messages through the old command minutes later.
                // Each half is proven alone, so they now run one after the other
                // on the same socket.
                if (runs("messages")) {
                    info(`Restoring ${win.label}.`);
                    if (win.clamped) info("(--days reaches past the oldest history this sync can request.)");
                    warning(
                        "This sends ONE sync request to your phone — confirm the 'ĐỒNG BỘ NGAY' prompt when it appears.",
                    );
                    try {
                        const startedAt = Date.now();
                        const res = await whileInterruptible(
                            (signal) =>
                                new SyncV2(api, activeAcc.ownId).restore({
                                    days: opts.days,
                                    from: opts.from,
                                    shardSize: opts.shardSize,
                                    fullResync: Boolean(opts.fullResync),
                                    waitMs: Math.max(CONFIRM_WAIT_MS / 1000, Number(opts.wait) || 0) * 1000,
                                    signal,
                                    // The window-level heartbeat above covers this stage.
                                    keepAlive: false,
                                    reconnect: () => reconnectListener(api),
                                    onSelfName: (name) => updateAccountName(activeAcc.ownId, name),
                                    onStatus: (event) => {
                                        const { phase, detail } = event;
                                        restoreProgress(event);
                                        if (phase === "confirm") warning(detail);
                                        else if (detail) info(`  ${detail}`);
                                    },
                                }),
                            { onStop: stoppingNotice },
                        );
                        const r = reportRestore(res, win, { startedAt, keep: ownThreadIds(api, activeAcc.ownId) });
                        record("messages", r.status, r.reason, {
                            conversations: res.conversations,
                            messagesSaved: res.messagesSaved,
                        });
                    } catch (err) {
                        warning(`Message restore failed: ${err.message}`);
                        record("messages", "failed", err.message);
                    }
                }

                if (runs("reactions")) {
                    // The restore detached its own tap; keep live traffic
                    // captured for the rest of the socket window.
                    detachLive = attachLiveStore(api.listener);
                    const rx = await drainPass(api, {
                        waitMs: DRAIN_WAIT_MS,
                        pages: DRAIN_PAGES,
                        removals: opts.removals,
                    }).catch((e) => ({ error: e }));
                    if (rx.error) {
                        warning(`Reaction backlog failed: ${rx.error.message}`);
                        record("reactions", "failed", rx.error.message);
                    } else if (!rx.received && !socketAlive(api)) {
                        // An empty drain on a dead socket is a lost connection,
                        // not the "caught-up queue" an empty drain normally is.
                        warning("Reaction backlog: the socket closed before it answered.");
                        record("reactions", "failed", "socket closed before the backlog answered");
                    } else {
                        // A reaction naming only a client id is unresolvable until
                        // its message is stored. The restore has run by now, but
                        // the backlog reaches further back than a windowed one.
                        const placed = placeUnresolvedReactions(rx.unresolved);
                        const rep = reportReactionStage(rx, placed, (rx.unresolved?.length || 0) - placed);
                        record("reactions", rep.status, rep.reason, rep.stats);
                    }
                }
            }
        } catch (err) {
            warning(`Socket stages stopped: ${err.message}`);
            for (const n of ["messages", "reactions"]) {
                if (runs(n) && !results.some((r) => r.stage === n)) record(n, "failed", err.message);
            }
        } finally {
            try {
                heartbeat?.stop();
            } catch {
                /* already stopped */
            }
            try {
                detachLive();
            } catch {
                /* already detached */
            }
            await closeListener(api);
            if (lockHeld) releaseLock(accountDir);
        }
    } else if (lockHeld) {
        releaseLock(accountDir);
    }

    // ---- REST stages, after the socket is closed and the lock released
    if (runs("convState")) {
        try {
            info("Reading pinned and unread-marked conversations…");
            const st = await syncConvState({ api });
            success(
                `Pinned: ${st.pinned}${st.unpinned ? ` (${st.unpinned} unpinned elsewhere)` : ""}; ` +
                    `unread-marked: ${st.unread}${st.unmarked ? ` (${st.unmarked} cleared elsewhere)` : ""}.`,
            );
            if (st.unresolved || st.ambiguous) {
                info(
                    `${st.unresolved} conversation(s) not in the local cache` +
                        (st.ambiguous ? `, ${st.ambiguous} unread mark(s) matching more than one thread` : "") +
                        " — left alone rather than guessed.",
                );
            }
            record(
                "convState",
                st.failures.length ? (st.failures.length === 2 ? "failed" : "partial") : "ok",
                st.failures.map((f) => `${f.what}: ${f.reason}`).join("; "),
                { pinned: st.pinned, unread: st.unread, unresolved: st.unresolved, ambiguous: st.ambiguous },
            );
        } catch (err) {
            warning(`Conversation state failed: ${err.message}`);
            record("convState", "failed", err.message);
        }
    }

    if (runs("boards")) {
        try {
            const r = await boardPass(api, { concurrency: 3, boards: true, reminders: true });
            if (r.status === "skipped") record("boards", "skipped", r.reason);
            else {
                record(
                    "boards",
                    r.outcome,
                    r.note ||
                        `${r.stats.done} read, ${r.stats.gone} with no board, ${r.stats.skipped} skipped, ` +
                            `${r.stats.failed} failed`,
                    {
                        boardItems: r.stats.boardItems,
                        reminders: r.stats.reminders,
                        threads: r.stats.threads,
                        done: r.stats.done,
                        gone: r.stats.gone,
                        skipped: r.stats.skipped,
                        failed: r.stats.failed,
                        ...(r.stats.stoppedBy && { stoppedBy: r.stats.stoppedBy, left: r.stats.left }),
                        ...(r.stats.stalled && { stalled: r.stats.stalled }),
                    },
                );
            }
        } catch (err) {
            warning(`Boards failed: ${err.message}`);
            record("boards", "failed", err.message);
        }
    }

    const cloudRoute = runs("cloud") ? routeCloudWalk(accountDir) : null;
    if (cloudRoute?.via === "skip") {
        info(`zCloud index skipped: ${cloudRoute.reason}.`);
        record("cloud", "skipped", cloudRoute.reason);
    } else if (cloudRoute) {
        try {
            if (cloudRoute.via === "daemon") info("Walking the zCloud index in the running daemon.");
            const r = await cloudPass(api, { pageSize: 300, walk: cloudRoute.walk });
            if (r.status === "skipped") {
                record("cloud", "skipped", "no zCloud plan on this account", { plan: r.plan?.plan ?? null });
            } else if (r.status === "unavailable") {
                // Not a failure: an account without zCloud answers exactly like
                // this, and `sync` must not exit 1 on every such account.
                info("zCloud index unavailable (zCloud off, or the endpoint changed).");
                record("cloud", "unavailable", r.stats.failures[0]?.reason || "no items readable");
            } else {
                record(
                    "cloud",
                    r.stats.complete ? "ok" : "partial",
                    r.stats.complete ? "" : "stopped at the page cap",
                    {
                        items: r.stats.items,
                    },
                );
            }
        } catch (err) {
            warning(`Cloud index failed: ${err.message}`);
            record("cloud", "failed", err.message);
        }
    }

    if (runs("media")) {
        try {
            const since = Number(getSyncState("lastSyncOkFrom"));
            const m = await fetchMediaAfterRestore(accountDir, api, since, { limit: opts.mediaLimit });
            if (!m) record("media", "ok", "nothing waiting to download");
            else {
                const short = m.expired || m.throttled || m.unknown || m.abortedEarly || m.dead || m.oldInCloud;
                record("media", short ? "partial" : "ok", "", {
                    downloaded: m.downloaded,
                    considered: m.considered,
                    deferred: m.deferred,
                    expired: m.expired,
                    throttled: m.throttled,
                    unknown: m.unknown,
                    // known dead links skipped, zCloud items not fetched for want of the cloud key, files that are
                    // gone but listed in zCloud, and files zCloud gave: why a media stage is partial, in counts
                    dead: m.dead ?? 0,
                    oldInCloud: m.oldInCloud ?? 0,
                    cloudBacked: m.cloudBacked ?? 0,
                    fromCloud: m.fromCloud ?? 0,
                    reasons: m.reasons,
                });
            }
        } catch (err) {
            warning(`Media download stopped: ${err.message}`);
            info("The messages are stored. Run `zalo-agent sync-media` to retry the files.");
            record("media", "failed", err.message);
        }
    }

    // ---- one summary, one exit code
    const order = plan.stages.map((s) => s.name);
    results.sort((a, b) => order.indexOf(a.stage) - order.indexOf(b.stage));
    const exitCode = results.some((r) => r.status === "failed") ? 1 : 0;
    output({ window: win.label, stages: results, exitCode }, jsonMode, () => {
        info("Summary:");
        for (const r of results) {
            console.log(
                `    ${STATUS_MARK[r.status] || "·"} ${r.stage.padEnd(10)} ${r.status.padEnd(12)} ${r.reason || ""}`,
            );
        }
    });
    process.exit(exitCode);
}

/**
 * Best-effort backfill: ask Zalo's servers for old messages over the WebSocket
 * (socket cmd 510 for DMs, 511 for groups) and write whatever comes back into
 * zalo.db.
 *
 * HONEST STATUS, measured 2026-09-20: on the account this was developed
 * against, Zalo answers both commands with an EMPTY set — including when given
 * the exact `lastId` anchors Zalo itself sends. Zalo gets the same
 * empty answer and then falls back to `transfer-sync-v2` (socket cmd 590/591,
 * libsignal-encrypted), which is the only path observed carrying real data and
 * is NOT implemented here.
 *
 * DO NOT read "no phone contact" as a feature. The phone IS the data source:
 * the account owner confirmed that a real Zalo sync makes their phone show
 * a request notification, which means cmd 590 causes the server to wake the
 * phone, and the phone encrypts the payload that comes back as cmd 601. A run
 * of this command that leaves the phone silent has not synced anything.
 *
 * So this is a probe that costs nothing and occasionally may return something,
 * not a restore. What it improves on is harm, not capability: the version it
 * replaced pinged the owner's phone ~24 times per run chasing a retired REST
 * endpoint that could never answer. See agent/work/transfer-sync-v2/NOTES.md § Mobile sync.
 *
 * @param {{ownId: string, name?: string}} activeAcc
 * @param {{wait?: number}} opts
 */
async function runSocketBackfill(activeAcc, opts) {
    const accountDir = getAccountDir(activeAcc.ownId);

    // Build the SyncManager first so we can consult the local sync-freshness
    // marker BEFORE touching the network. A redundant run should neither open
    // a socket (which would evict a live browser Zalo session) nor, once the
    // transfer-sync path lands, wake the owner's phone — the same debounce Zalo
    // applies to its own "Đồng bộ tin nhắn".
    let api;
    let syncManager;
    try {
        api = getApi();
        syncManager = new SyncManager(api, activeAcc.ownId);
    } catch (err) {
        error(`Failed: ${err.message}`);
        process.exit(1);
    }

    const freshness = syncManager.checkSyncFreshness({ force: opts.force });
    if (freshness.skip) {
        success(`Already synced (last run ${formatAge(freshness.ageMs)} ago) and nothing is missing since — skipping.`);
        info(
            "Nothing looks missing since then. Pass --force to sync anyway, or run `zalo-agent listen` to keep the cache live.",
        );
        process.exit(0);
    }

    // The backfill opens a WebSocket and writes to zalo.db, which is exactly
    // what the `listen` daemon does. One socket and one db writer per account.
    //
    // This is the ONE socket path that is not routed through a running
    // daemon's channel, and deliberately: cmd 510/511 is measured to answer
    // empty (see the docblock above), so a hand-off would be a socket path
    // built for an endpoint that cannot answer -- relocating the defect, not
    // fixing it. The real restore IS routed, so say so rather than repeating
    // "stop the daemon", which is no longer the answer to anything.
    if (!acquireLock(accountDir)) {
        error(`A listen daemon is already running for account ${activeAcc.ownId}.`);
        if (getSyncChannel(accountDir)) {
            info("You do not need to stop it: `zalo-agent sync` runs the socket stages on that daemon's socket.");
            info("This default path only asks cmd 510/511, which Zalo answers empty. The real restore is:");
            info("  zalo-agent sync");
        } else {
            info("Stop it first, or let it keep the cache up to date on its own — it writes the same rows.");
            info("(A daemon started with a working sync channel would let `zalo-agent sync` run without stopping it.)");
        }
        process.exit(1);
    }

    const waitMs = Math.max(1, Number(opts.wait) || 30) * 1000;
    let exitCode = 1;

    try {
        info("Connecting…");
        const connected = await connectListener(api, waitMs);

        if (!connected.ok) {
            if (connected.reason === "duplicate") {
                error("Zalo closed this connection: another web session is already open on this account.");
                info("Zalo allows one web session per account. Sign out of Zalo in your browser, then run this again.");
            } else {
                error(`Could not open a connection: ${connected.reason}`);
            }
        } else {
            syncManager.markConnected();
            info("Requesting recent history from the server…");
            const res = await syncManager.backfillOverSocket(api.listener, {
                timeoutMs: waitMs,
                onBatch: ({ count, threadType }) => {
                    info(`  received ${count} ${threadType === 0 ? "direct" : "group"} message(s)`);
                },
            });

            if (res.total === 0) {
                warning("No history returned — and your phone was never asked.");
                info(
                    "A real Zalo sync notifies your phone, because the phone is the data source: Zalo sends " +
                        "socket cmd 590, the server wakes the phone, the phone encrypts and uploads, and the payload " +
                        "comes back as cmd 601. That handshake (transfer-sync-v2) is what `--transfer` runs; this " +
                        "default path does not, so the absence of a notification on your phone means no real sync took place.",
                );
                info("For the real restore run: zalo-agent sync  (or sync-mobile --transfer for messages alone)");
                exitCode = 0;
            } else {
                success(`Backfilled ${res.saved}/${res.total} message(s) into the local cache.`);
                if (res.reason === "timeout") {
                    warning("Stopped on the wait limit — re-run with a longer --wait if you expected more.");
                }
                exitCode = 0;
            }
        }
    } catch (err) {
        error(`Failed: ${err.message}`);
    } finally {
        try {
            api.listener.stop();
        } catch {
            // Already closed — nothing to clean up.
        }
        releaseLock(accountDir);
    }

    process.exit(exitCode);
}
