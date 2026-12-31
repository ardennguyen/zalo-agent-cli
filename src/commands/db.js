/**
 * `db`: the account's message database, which is encrypted at rest (SQLCipher, src/core/sqlite.js), for the people and
 * programs that used to open `zalo.db` themselves. The key never leaves: these read the database for them.
 *
 * - `db query <sql>`: one read-only statement, rows out (`--json` for programs). Safe beside a running daemon.
 * - Hidden chats stay hidden: `query` and `export` work on a copy without them unless `--include-hidden` and the
 *   hidden-chat PIN (asked at a prompt that does not echo, or `--pin-stdin`; checked as `conv hidden` checks it, with
 *   its lockout). `backup` keeps them: it is the account's restore image, encrypted under its key, and opens only
 *   through these commands, which leave them out again.
 * - `db backup --out <file>`: an encrypted, verified copy; it opens only with this account's keyring and provider.
 * - `db export --out <file>`: the same copy; with `--password` (a prompt) or `--password-stdin` encrypted under a
 *   password the person chooses (src/core/export-crypt.js: it opens anywhere with that password, no keyring); with
 *   `--plaintext` decrypted, for other SQLite tools: guarded like `account export` (`--yes` to write it, `--dry-run`
 *   to preview, exit 2 without either). An export marks the hidden chats it holds (`export_hidden_threads`).
 * - `db verify`: every cached message checked against its row MAC (src/core/row-mac.js); exit 1 on any finding.
 *
 * - `db usage`: the account's storage (database, media, outbox), its quota and retention rules, and the quota state.
 * - `db purge`: the quota/retention purge (src/core/storage-quota.js), delete-only: `--dry-run` counts, `--yes` runs
 *   it, exit 2 without either. Run by the daemon that holds the account (over its channel) when one runs, else here
 *   under daemon.lock: one writer.
 *
 * - `db purge-media`: the oldest stored media of messages before a day, until so many bytes are freed, and never a
 *   message (src/core/media-purge.js); guarded and run where `db purge` is.
 *
 * The others read the local database only: no login (unless the dkey layer needs one to open the key), and none goes
 * through a daemon: a reader beside the daemon's writer is what the database's WAL is for.
 *
 * CLI-only: raw SQL and a decrypted copy are an operator's tools, never an agent's (tests/unit/mcp-cli-parity.test.js).
 */
import { getActive } from "../core/accounts.js";
import { autoLogin, getApi } from "../core/zalo-client.js";
import { CONFIRM_EXIT_CODE, guardSubcommand } from "../core/confirm-guard.js";
import { getAccountDbPath, getAccountDir } from "../core/credentials.js";
import { callViaDaemon } from "../core/daemon-channel.js";
import { closeDb, dbUsedBytes, initDb, verifyMessageRows } from "../core/db.js";
import { acquireLock, releaseLock } from "../core/lock.js";
import {
    OVER_REASONS,
    describeQuotaEvent,
    describeStorage,
    runStoragePass,
    storageLeftovers,
} from "../core/storage-quota.js";
import { purgeDeadDeliveries } from "../core/webhook-outbox.js";
import { copyDatabase, runReadOnlyQuery } from "../core/db-tools.js";
import { JOB_PROGRESS_MARK } from "../core/fleet-jobs.js";
import { countedProgress } from "../core/job-progress.js";
import { checkMediaPurge } from "../core/media-purge-args.js";
import { CLEANUP_KINDS, MEDIA_CLEANUP_ROUTE, mediaCleanupHere, zipDir } from "../core/media-cleanup.js";
import {
    MEDIA_PURGE_ROUTE,
    mediaByDay,
    newOperationId,
    purgeMediaHere,
    purgeMediaViaDaemon,
} from "../core/media-purge.js";
import { accountStorageConfig } from "../mcp/mcp-config.js";
import { buildExport } from "../core/data-export.js";
import { passwordProblem } from "../core/export-crypt.js";
import { promptSecret, readSecretFromStream } from "../utils/secret-input.js";
import { parseDateBound, parsePeriod } from "../utils/date-range.js";
import { error, info, output, success, warning } from "../utils/output.js";
import { parseIntAtLeast } from "../utils/parse-options.js";
import { addHiddenOptions, hiddenAccess, hiddenSetForCli } from "../utils/hidden-access.js";

/** The active (or `--account`) account's database path, or exit 1. */
function accountDb() {
    const account = getActive();
    if (!account) {
        error("No active account. Please login first.");
        process.exit(1);
    }
    return { ownId: account.ownId, file: getAccountDbPath(account.ownId) };
}

/** Print a failure and exit 1. */
function fail(e) {
    // The key layer's word (LOCKED: the data opens only after a login), for the fleet controller (fleet-usage.js).
    // And a media purge's, for its job (fleet-jobs.js).
    const told = e?.name === "KeystoreError" || /^(PURGE_[A-Z]+(_[A-Z]+)*|CONFIG_UNREADABLE)$/.test(e?.code);
    error(e?.message ?? String(e), { code: told ? e.code : undefined });
    process.exit(1);
}

/** The session, when one can be had (a login with the saved credentials); null otherwise. */
async function sessionOrNull(json) {
    try {
        await autoLogin(json);
        return getApi();
    } catch {
        return null;
    }
}

/**
 * Which threads `db query` / `db export` leave out: the hidden chats, unless `--include-hidden` and the PIN (asked,
 * then checked against the hash Zalo gives a session, with the lockout; exits on failure). Without a session at hand
 * the ids come from the mirror the listener and the hidden-chat commands keep; when no list is known yet, one login
 * reads it. When it still cannot be known, the command refuses (exit 1) rather than show hidden chats.
 *
 * @param {object} opts
 * @param {string} ownId
 * @param {boolean} json
 * @returns {Promise<{mode: "include"|"exclude"|"none", ids: string[], hiddenIds: string[]}>} `hiddenIds`: with the
 *   PIN, the hidden threads (an export marks them)
 */
async function hiddenScope(opts, ownId, json) {
    const mayLogin = opts.login !== false;
    if (opts.includeHidden) {
        if (!mayLogin) fail(new Error("--include-hidden checks the PIN with a login: leave --no-login out."));
        const api = await sessionOrNull(json);
        if (!api) {
            fail(new Error("--include-hidden checks the PIN against Zalo's answer: log in first (zalo-agent login)."));
        }
        const { set } = await hiddenAccess(opts, { ownId, api, json });
        return { mode: "include", ids: [], hiddenIds: [...set.ids] };
    }
    let set;
    try {
        set = await hiddenSetForCli(ownId, null, { preferMirror: true });
        if (!set.known && mayLogin) {
            const api = await sessionOrNull(json);
            if (api) await set.ensure(api);
        }
    } catch (e) {
        fail(new Error(`Could not read which chats are hidden (${e.message}): nothing was read.`));
    }
    if (!set.known) {
        fail(
            new Error(
                "Which chats are hidden is not known on this machine yet, and Zalo could not be asked: nothing was " +
                    "read. Log in (zalo-agent login) or start the listener once, then run this again.",
            ),
        );
    }
    const ids = [...set.ids];
    return { mode: ids.length ? "exclude" : "none", ids, hiddenIds: [] };
}

/**
 * The fleet controller's own export (fleet-export.js, `ZALO_EXPORT_JOB=1`): one JSON object on standard input with the
 * chats to leave out (`hiddenIds`) and the password, which may start or end with a space or hold a line break. Exits 1
 * when it is not that: nothing is exported without knowing what to leave out.
 *
 * @returns {Promise<{hiddenIds: string[], password?: string}|null>} null for a person's export
 */
async function exportJob() {
    if (process.env.ZALO_EXPORT_JOB !== "1") return null;
    let job = null;
    try {
        job = JSON.parse(await readSecretFromStream());
    } catch {
        /* JSON.parse quotes its input in its error: never for a password */
    }
    if (!Array.isArray(job?.hiddenIds) || job.hiddenIds.some((id) => typeof id !== "string"))
        fail(new Error("The export job does not say which chats are hidden: nothing was written."));
    return job;
}

/**
 * The password of a password-encrypted export: the first line of standard input (`--password-stdin`), or typed twice
 * at a prompt that does not echo. Never an argument. Exits 2 when there is no way to ask, 1 when it is refused.
 *
 * @param {{passwordStdin?: boolean}} opts
 * @param {boolean} json
 * @param {{password?: string}|null} job - {@link exportJob}
 * @returns {Promise<string>}
 */
async function exportPassword(opts, json, job) {
    let password;
    try {
        if (job) password = job.password;
        else if (opts.passwordStdin) password = (await readSecretFromStream()).split(/\r?\n/)[0];
        else {
            if (!process.stdin.isTTY) {
                const why =
                    "Not done: --password asks for the password at a terminal, and there is none. Pipe it to " +
                    "standard input with --password-stdin (never pass it as an argument).";
                if (json) console.log(JSON.stringify({ error: why, passwordRequired: true }, null, 2));
                else error(why);
                process.exit(CONFIRM_EXIT_CODE);
            }
            password = await promptSecret("Export password: ");
            const again = await promptSecret("The same password again: ");
            if (again !== password) throw new Error("the two passwords differ: nothing was written");
        }
    } catch (e) {
        fail(new Error(`Could not read the password: ${e.message}`));
    }
    const problem = passwordProblem(password);
    if (problem) fail(new Error(`${problem[0].toUpperCase()}${problem.slice(1)}: nothing was written.`));
    return password;
}

/** For the fleet's account job (ZALO_JOB_PROGRESS=1): how far a media purge is, in bytes, one line on stderr. */
function purgeProgress({ done, total }) {
    if (process.env.ZALO_JOB_PROGRESS !== "1") return;
    const event = { type: "progress", progress: countedProgress(done, total) };
    try {
        process.stderr.write(`${JOB_PROGRESS_MARK}${JSON.stringify(event)}\n`);
    } catch {
        /* stderr gone: the job still ends with the command's result */
    }
}

const mib = (n) => `${(Number(n || 0) / 1024 / 1024).toFixed(1)} MiB`;

/** A cell for the human table. */
function cell(v) {
    if (v === null || v === undefined) return "NULL";
    if (typeof v === "object" && v.$blob !== undefined) return `<blob ${Buffer.from(v.$blob, "base64").length} bytes>`;
    return String(v).replace(/\s+/g, " ");
}

/**
 * Register the `db` group.
 *
 * @param {import("commander").Command} program
 * @returns {import("commander").Command}
 */
export function registerDbCommands(program) {
    const db = program
        .command("db")
        .description(
            "The account's encrypted message database: read-only SQL, backup, export, integrity check, usage, purge",
        );

    const query = db
        .command("query <sql>")
        .description(
            "Run one read-only SQL statement on the message database (SELECT / WITH / VALUES / EXPLAIN, a few schema pragmas)",
        )
        .option("-n, --limit <n>", "Return at most n rows (default: every row)", parseIntAtLeast(1))
        .action(async (sql, opts) => {
            const jsonMode = program.opts().json;
            const { ownId, file } = accountDb();
            const hidden = await hiddenScope(opts, ownId, jsonMode);
            let result;
            try {
                result = runReadOnlyQuery(file, sql, { limit: opts.limit, excludeThreadIds: hidden.ids });
            } catch (e) {
                fail(e);
            }
            output(result, jsonMode, () => {
                console.log(result.columns.join("\t"));
                for (const row of result.rows) console.log(result.columns.map((c) => cell(row[c])).join("\t"));
                info(
                    `${result.rowCount} row(s)${result.truncated ? `, cut at --limit ${opts.limit}: there are more` : ""} ` +
                        `(${result.ms} ms)`,
                );
                if (hidden.mode === "exclude")
                    info("Hidden chats are left out (--include-hidden and the PIN show them).");
            });
        });
    addHiddenOptions(query);

    const backup = db
        .command("backup")
        .description(
            "Write an encrypted, verified copy of the message database (it opens only with this account's keyring)",
        )
        .requiredOption("-o, --out <file>", "The new file to write (never overwritten)")
        .action((opts) => {
            const jsonMode = program.opts().json;
            const { file } = accountDb();
            let r;
            try {
                r = copyDatabase(file, opts.out);
            } catch (e) {
                fail(e);
            }
            output(r, jsonMode, () => {
                success(`Wrote an encrypted copy (${r.messages} messages, ${r.bytes} bytes) to ${r.file}`);
                // For the journal of a nightly run: how long the daemon beside it may have stood still.
                info(
                    `Took ${(r.ms / 1000).toFixed(1)} s; held writers for at most ${r.heldMs} ms at a time; ` +
                        `began again ${r.restarts} time(s).`,
                );
                info(
                    "It opens only with this account's keyring.json and key provider: back those up too " +
                        "(docs/security.md, backups).",
                );
            });
        });

    const exporter = db
        .command("export")
        .description(
            "Copy the message database: encrypted like backup, or decrypted with --plaintext (asks first: --yes)",
        )
        .requiredOption("-o, --out <file>", "The new file to write (never overwritten)")
        .option(
            "--plaintext",
            "Decrypt the copy, so any SQLite tool opens it (every cached message outside hidden chats, readable by anyone)",
        )
        .option(
            "--password",
            "Encrypt the copy with a password you type (asked twice; it opens anywhere with it, no keyring needed)",
        )
        .option("--password-stdin", "Like --password, reading the password from the first line of standard input")
        .option(
            "--no-login",
            "Never log in to Zalo: which chats are hidden comes from the list kept here (without one, nothing is written)",
        )
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            const { ownId, file } = accountDb();
            const withPassword = Boolean(opts.password || opts.passwordStdin);
            if (withPassword && opts.plaintext) fail(new Error("Choose --password or --plaintext, not both."));
            if (opts.passwordStdin && opts.pinStdin) {
                fail(
                    new Error(
                        "--password-stdin and --pin-stdin both read standard input: type one of them at its prompt.",
                    ),
                );
            }
            const job = await exportJob();
            const hidden = job ? { ids: job.hiddenIds, hiddenIds: [] } : await hiddenScope(opts, ownId, jsonMode);
            const password = withPassword ? await exportPassword(opts, jsonMode, job) : null;
            let r;
            try {
                if (withPassword) {
                    r = await buildExport({
                        dbFile: file,
                        out: opts.out,
                        encryption: "password",
                        password,
                        excludeThreadIds: hidden.ids,
                        hiddenIds: hidden.hiddenIds,
                    });
                } else {
                    r = copyDatabase(file, opts.out, {
                        plaintext: Boolean(opts.plaintext),
                        excludeThreadIds: hidden.ids,
                        exportInfo: { hiddenIds: hidden.hiddenIds },
                        leaveOutBlocked: true,
                    });
                }
            } catch (e) {
                fail(e);
            }
            output(r, jsonMode, () => {
                if (r.encryption === "password") {
                    success(`Wrote a password-encrypted export (${r.messages} messages) to ${r.file}`);
                    info("It opens with that password only (docs/security.md: the export file format).");
                } else if (r.encrypted) {
                    success(`Wrote an encrypted copy (${r.messages} messages) to ${r.file}`);
                    info("For a copy other SQLite tools can open: --plaintext --yes.");
                } else {
                    success(`Wrote a decrypted copy (${r.messages} messages) to ${r.file}`);
                    warning("Anyone who can read that file reads every message in it: delete it when done.");
                }
                if (r.hiddenChats === "excluded")
                    info("Hidden chats are left out (--include-hidden and the PIN add them).");
                else if (r.hiddenChats === "included")
                    info(`${r.hiddenThreads} hidden chat(s) are in it, marked in the table export_hidden_threads.`);
                if (r.blockedSharing) info(`${r.blockedSharing} chat(s) that block sharing are left out.`);
                else if (r.blockedSharing === null)
                    warning(
                        "Which chats block sharing is not known here yet (the listener reads it): none was left out.",
                    );
            });
        });
    addHiddenOptions(exporter);

    const verify = db
        .command("verify")
        .description("Check every cached message against its row MAC (tamper evidence); exit 1 on any finding")
        .option("-T, --thread <threadId>", "Only this conversation")
        .option("--since <date>", "Only messages on or after this date (YYYY-MM-DD, local time)")
        .option("--last <period>", "Only the last 7d, 2w, 3m, 1y (instead of --since)")
        .action((opts) => {
            const jsonMode = program.opts().json;
            const { file } = accountDb();
            let since;
            try {
                if (opts.since && opts.last) throw new Error("Use --since or --last, not both.");
                if (opts.since) since = parseDateBound(opts.since, "start");
                if (opts.last) since = parsePeriod(opts.last);
            } catch (e) {
                fail(e);
            }
            let r;
            try {
                initDb(file);
                r = verifyMessageRows({ threadId: opts.thread, since });
            } catch (e) {
                fail(e);
            } finally {
                closeDb();
            }
            const findings = r.bad + r.missing;
            output({ ...r, clean: findings === 0 }, jsonMode, () => {
                const line = `${r.checked} message(s) checked in ${(r.ms / 1000).toFixed(1)} s: ${r.ok} ok`;
                if (!findings) success(line);
                else error(`${line}, ${r.bad} changed, ${r.missing} without a MAC`);
                for (const f of r.failures) info(`  ${f.state.padEnd(7)} ${f.msgId} (thread ${f.threadId})`);
                if (findings > r.failures.length) info(`  … and ${findings - r.failures.length} more`);
                if (r.oldKey)
                    info(`${r.oldKey} row(s) still under a retired key: run \`account security rekey\` again.`);
                if (r.seal !== "sealed") warning(`The seal marker is ${r.seal}: rows without a MAC were not sealed.`);
            });
            if (findings) process.exitCode = 1;
        });

    const usage = db
        .command("usage")
        .description(
            "Show the account's storage (database, media, outbox), its quota and retention rules, and its state",
        )
        .option("--media-days", "Also the stored media of the messages of each UTC day: bytes and files")
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            const { ownId, file } = accountDb();
            let r;
            try {
                initDb(file);
                const { config, mediaRoot } = accountStorageConfig(ownId);
                r = {
                    accountId: ownId,
                    ...describeStorage(ownId, { mediaRoot, dbBytes: dbUsedBytes(), config }),
                    ...(opts.mediaDays ? { mediaByDay: await mediaByDay({ ownId }) } : {}),
                };
            } catch (e) {
                fail(e);
            } finally {
                closeDb();
            }
            output(r, jsonMode, () => {
                const u = r.usage;
                info(`Used: ${mib(u.total)} (database ${mib(u.db)}, media ${mib(u.media)}, outbox ${mib(u.outbox)})`);
                const q = r.quota;
                info(
                    q.accountLimit
                        ? `Limit: ${mib(q.accountLimit)} (${q.percent}%), ${q.level ?? "not checked yet"}` +
                              (q.purgeAt ? `; over since ${q.overSince}, purge at ${q.purgeAt}` : "")
                        : "Limit: none for this account",
                );
                if (q.level === "over" && q.overReason)
                    info(`Still over: ${OVER_REASONS[q.overReason] ?? q.overReason}`);
                if (q.accountLimit || q.user || q.tenants.length)
                    info(
                        `Over a limit: ${q.purgeMessages ? "stored files go first, then the oldest messages" : "only stored files go, never a message"}` +
                            (q.keepMediaDays ? `; the last ${q.keepMediaDays} days stay` : ""),
                    );
                if (r.leftover)
                    info(
                        `Files no message uses: ${r.leftover.files}, ${mib(r.leftover.bytes)} (${r.leftover.measuredAt}); ` +
                            (r.retention.leftovers === "keep" ? "kept" : `removed after ${r.retention.leftovers}`),
                    );
                for (const t of q.tenants)
                    info(`Tenant ${t.id}: limit ${mib(t.limit)}, ${t.level ?? "not checked yet"}`);
                info(
                    `Retention: messages ${r.retention.messages}, media ${r.retention.media}, ` +
                        `dead webhook deliveries ${r.retention.outboxDead}; checked every ${r.retention.purgeEvery}`,
                );
                if (r.lastPurge) info(`Last purge: ${r.lastPurge.at}, ${mib(r.lastPurge.freedBytes)} freed`);
                for (const d of r.mediaByDay ?? [])
                    info(`  ${d.day}  ${mib(d.bytes).padStart(12)}  ${d.files} file(s)`);
            });
        });

    const purge = db
        .command("purge")
        .description(
            "Purge what the quota and retention rules make due (the oldest stored files; messages only where a rule says so); asks first: --yes",
        )
        .option("--dry-run", "Count what would be purged, and purge nothing")
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            const { ownId, file } = accountDb();
            const accountDir = getAccountDir(ownId);
            const dryRun = Boolean(opts.dryRun);
            let report;
            // The daemon holding the account is its one writer: it purges.
            const via = await callViaDaemon(accountDir, "/purge", { dryRun }, { timeoutMs: 600_000 });
            if (via) {
                if (!via.ok) fail(new Error(via.error));
                report = via.report;
            } else {
                if (!dryRun && !acquireLock(accountDir)) {
                    fail(new Error("A daemon holds this account but does not answer on its channel; stop it first."));
                }
                try {
                    initDb(file);
                    const { mediaRoot } = accountStorageConfig(ownId);
                    const leftovers = await storageLeftovers({ ownId, mediaRoot }).clean({ dryRun });
                    report = runStoragePass({
                        ownId,
                        mediaRoot,
                        dryRun,
                        purgeOutboxDead: (cutoff) => purgeDeadDeliveries(accountDir, cutoff),
                    });
                    report.leftovers = leftovers;
                } catch (e) {
                    fail(e);
                } finally {
                    closeDb();
                    if (!dryRun) releaseLock(accountDir);
                }
            }
            output({ ...report, via: via ? "daemon" : "local" }, jsonMode, () => {
                const r = report;
                const media = r.retention.media.files + r.quota.media.files;
                const msgs = r.retention.messages.rows + r.quota.messages.rows;
                const verb = dryRun ? "Would purge" : "Purged";
                (dryRun ? info : success)(
                    `${verb} ${media} media file(s) and ${msgs} message(s)` +
                        (dryRun ? "" : `, ${r.retention.outboxDead} dead webhook deliver(ies)`) +
                        `; used ${mib(r.usageBefore.total)}${dryRun ? "" : ` -> ${mib(r.usageAfter.total)}`}`,
                );
                for (const e of r.events ?? []) info(describeQuotaEvent({ accountId: ownId, ...e }));
                if (r.goneGroups?.groups)
                    info(
                        `${verb} ${r.goneGroups.messages} message(s) of ${r.goneGroups.groups} gone group(s) ` +
                            "kept until groups.onLeave became purge",
                    );
                if (r.leftovers?.files)
                    info(`${verb} ${r.leftovers.files} leftover file(s) no message uses, ${mib(r.leftovers.bytes)}`);
                if (r.leftovers?.reason) warning(`Leftover files stay: ${r.leftovers.reason}.`);
                if (!media && !msgs && !r.goneGroups?.groups && !r.leftovers?.files)
                    info("Nothing is due: no age rule removes anything and no grace period has ended.");
            });
        });

    const purgeMedia = db
        .command("purge-media")
        .description(
            "Delete the oldest stored photos and files until so many bytes are freed, never a message; asks first: --yes",
        )
        .requiredOption("--before <day>", "Only media of messages before this UTC day (YYYY-MM-DD, exclusive)")
        .requiredOption("--max-bytes <n>", "Stop once this many bytes are freed")
        .option(
            "--operation-id <id>",
            "Your name for this purge: the same one again deletes nothing twice, and finishes one that was cut short",
        )
        .option("--dry-run", "Count what would be deleted, and delete nothing")
        .action(async (opts) => {
            const jsonMode = program.opts().json;
            const { ownId } = accountDb();
            // A whole number in plain digits: "1e9", "10MB" or "" is a mistake to refuse, never a guess.
            const maxBytes = /^[1-9]\d*$/.test(opts.maxBytes) ? Number(opts.maxBytes) : NaN;
            const operationId = opts.operationId ?? newOperationId();
            const args = { before: opts.before, maxBytes, dryRun: Boolean(opts.dryRun), operationId };
            const checked = checkMediaPurge(args);
            if (checked.error) fail(new Error(`${checked.error}: nothing was deleted.`));
            // Ctrl+C (and the job's cancel) ends it after the file at hand; a second one ends the process.
            let interrupted = false;
            const interrupt = () => (interrupted = true);
            process.once("SIGINT", interrupt);
            const how = { onProgress: purgeProgress, stopped: () => interrupted };
            let report;
            let via = "daemon";
            try {
                // The daemon holding the account is its one writer: it purges.
                report = await purgeMediaViaDaemon(
                    (params) => callViaDaemon(getAccountDir(ownId), MEDIA_PURGE_ROUTE, params),
                    args,
                    how,
                );
                if (!report) {
                    via = "local";
                    report = await purgeMediaHere({
                        ...args,
                        ...how,
                        ownId,
                        mediaRoot: accountStorageConfig(ownId).mediaRoot,
                    });
                }
            } catch (e) {
                fail(e);
            } finally {
                process.off("SIGINT", interrupt);
            }
            output({ ...report, ...(report.dryRun ? {} : { operationId }), via }, jsonMode, () => {
                const r = report;
                (r.dryRun ? info : success)(
                    `${r.dryRun ? "Would delete" : "Deleted"} ${r.files} media file(s) of messages before ${r.before}, ` +
                        `${mib(r.bytes)}; the messages stay`,
                );
                if (r.kept) info(`${r.kept} file(s) kept: a newer message or another account uses them`);
                if (r.failed) warning(`${r.failed} file(s) could not be deleted`);
                if (r.stopped) warning("Stopped before the end: run it again to go on.");
            });
            if (report.stopped) process.exitCode = 130;
        });

    /** One request about the stored media, in the daemon or here; Ctrl+C ends the work after the file it is at. */
    const askMedia = async (params, { relayed = false } = {}) => {
        const { ownId } = accountDb();
        const ends = new AbortController();
        const interrupt = () => ends.abort();
        // The fleet controller starts the account: its daemon goes on with the work.
        const leave = () => ends.abort("leave");
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", leave);
        try {
            return await mediaCleanupHere(ownId, params, {
                call: (p) => callViaDaemon(getAccountDir(ownId), MEDIA_CLEANUP_ROUTE, p, { timeoutMs: 60_000 }),
                mediaRoot: accountStorageConfig(ownId).mediaRoot,
                signal: ends.signal,
                said: (answer) => {
                    if (relayed) process.stderr.write(`${JOB_PROGRESS_MARK}${JSON.stringify(answer)}\n`);
                },
            });
        } catch (e) {
            const code = e?.name === "KeystoreError" || e?.details ? e.code : undefined;
            error(e?.message ?? String(e), { code, ...(e?.details ?? {}) });
            process.exit(1);
        } finally {
            process.off("SIGINT", interrupt);
            process.off("SIGTERM", leave);
        }
    };

    const mediaUse = db
        .command("media-use")
        .description(
            "The stored photos, videos, files and voice messages by conversation, kind and age, as last measured",
        )
        .option("--measure", "Measure it again now")
        .action(async (opts) => {
            const { use } = await askMedia({ action: "use", ...(opts.measure ? { measure: true } : {}) });
            output(use, program.opts().json, () => {
                info(use.measuredAt ? `As of ${use.measuredAt}` : "Not measured yet: --measure");
                for (const c of use.conversations)
                    for (const [kind, { oldest, byAge }] of Object.entries(c.kinds))
                        info(
                            `${c.threadId}  ${kind}: ${byAge[0].items} item(s), ${mib(byAge[0].bytes)}, ` +
                                `the oldest ${oldest ?? "without a date"}`,
                        );
                if (use.hidden) info(`Hidden conversations: ${use.hidden.byAge[0].items} item(s)`);
            });
        });

    const CLEANUP_ACTIONS = ["list", "check", "show", "start", "stop", "zip"];
    const mediaCleanup = db
        .command("media-cleanup")
        .description(
            "Check what deleting a choice of stored media costs, then delete or ZIP exactly that list; messages stay",
        )
        .argument("[action]", `${CLEANUP_ACTIONS.join(", ")}`, "list")
        .argument("[id]", "The check, for show, start, stop and zip")
        .option("--thread <ids...>", "check: these conversations")
        .option("--all", "check: every conversation that is not hidden")
        .option("--except <ids...>", "check: with --all, not these")
        .option("--kind <kinds...>", `check: ${CLEANUP_KINDS.join(", ")}`)
        .option("--older-than <days>", "check: only media of messages older than so many days; 0: any age")
        .option("--what <what>", "start: all, or again (what Zalo or zCloud still has); zip: all, or lost (the rest)")
        .option("--by <name>", "start: who has it deleted, shown in the messages")
        .action(async (action, id, opts) => {
            const jsonMode = program.opts().json;
            if (action === "request") {
                // The fleet controller's (src/core/fleet-media.js): the request itself on standard input.
                if (process.env.ZALO_JOB_PROGRESS !== "1") fail(new Error("request is for the fleet controller"));
                const chunks = [];
                for await (const c of process.stdin) chunks.push(c);
                const params = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                // One line: of an account with thousands of conversations it is long.
                console.log(JSON.stringify(await askMedia(params, { relayed: true })));
                return;
            }
            if (!CLEANUP_ACTIONS.includes(action))
                fail(new Error(`The action is one of: ${CLEANUP_ACTIONS.join(", ")}`));
            const answer = await askMedia({
                action: action === "show" ? "get" : action,
                ...(action === "check"
                    ? {
                          threadIds: opts.thread,
                          all: opts.all,
                          exceptThreadIds: opts.except,
                          kinds: opts.kind,
                          olderThanDays: /^\d+$/.test(opts.olderThan ?? "") ? Number(opts.olderThan) : NaN,
                      }
                    : { id, what: opts.what, by: opts.by }),
            });
            const { cleanup } = answer;
            // Only here: over the controller a part is downloaded, and no path is told.
            const folder = cleanup?.zip?.parts.length ? { folder: zipDir(accountDb().ownId, cleanup.id) } : {};
            output(cleanup ? { ...cleanup, ...folder } : answer, jsonMode, () => {
                const sum = (s) => `${s.items} item(s), ${mib(s.bytes)}`;
                for (const c of cleanup ? [cleanup] : answer.cleanups) {
                    info(`${c.id}  ${c.state}  ${c.createdAt}${c.error ? `: ${c.error}` : ""}`);
                    if (c.totals)
                        info(
                            `  frees ${sum(c.totals.free)}: Zalo still has ${sum(c.totals.zalo)}; zCloud ` +
                                `${sum(c.totals.zcloud)}; lost for good ${sum(c.totals.lost)}`,
                        );
                    if (c.totals?.kept.items) info(`  stays, used elsewhere: ${sum(c.totals.kept)}`);
                    if (c.run) info(`  deleted ${sum(c.run.freed)} for ${c.run.by}; left ${sum(c.run.left)}`);
                    if (c.zip) info(`  ZIP ${c.zip.state}: ${sum(c.zip.done)} in ${c.zip.parts.length} part(s)`);
                }
                if (folder.folder) info(`  in ${folder.folder}`);
            });
        });

    // They read the local database only: no session needed (src/index.js preAction).
    for (const cmd of [query, backup, exporter, verify, usage, purge, purgeMedia, mediaUse, mediaCleanup])
        cmd.zaloLocalOnly = true;
    // A purge deletes for good: --yes to run it, --dry-run (its own: it counts) to preview, exit 2 without either.
    guardSubcommand(db, "purge", "db.purge", {
        target: () => ({ ownerId: getActive()?.ownId ?? null }),
        ownDryRun: true,
    });
    guardSubcommand(db, "purge-media", "db.purgeMedia", {
        target: (opts) => ({ ownerId: getActive()?.ownId ?? null, before: opts.before, maxBytes: opts.maxBytes }),
        ownDryRun: true,
    });
    guardSubcommand(db, "media-cleanup", "db.mediaCleanup", {
        target: (action, id, opts) => ({ ownerId: getActive()?.ownId ?? null, action, id, what: opts.what }),
        when: (target) => target.action === "start" || target.action === "zip",
    });
    // A decrypted copy is the whole message history in the clear: --yes to write it, --dry-run to preview.
    guardSubcommand(db, "export", "db.exportPlaintext", {
        target: (opts) => ({
            ownerId: getActive()?.ownId ?? null,
            output: opts.out,
            includeHidden: Boolean(opts.includeHidden),
        }),
        when: (_target, opts) => Boolean(opts.plaintext),
    });
    return db;
}
