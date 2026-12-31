/**
 * `read`: the read-only endpoints of Zalo's API that have no command of their own (plan track S, 6.1).
 *
 * `read list` says what there is; `read run <name>` asks Zalo and prints the answer. Both are in `src/zalo/reads.js`,
 * where each read's host, path and request body are written out beside the method they come from. Nothing
 * here changes anything on the account: the table holds reads only (a test keeps it that way).
 */
import chalk from "chalk";
import { getApi } from "../core/zalo-client.js";
import { callReadAll, describeReads, READS, ReadUsageError } from "../zalo/reads.js";
import { readConversations, readMessageId } from "../core/local-reads.js";
import { error, info, output, warning } from "../utils/output.js";
import { getActive } from "../core/accounts.js";
import { getAccountDbPath } from "../core/credentials.js";
import { initDb } from "../core/db.js";
import { TranslateError } from "../core/translate.js";
import { IdError, sameRawIds } from "../core/same-ids.js";
import { addHiddenOptions, hiddenAccess, PIN_REQUIRED_EXIT_CODE } from "../utils/hidden-access.js";

/**
 * Turn what a person typed into the arguments of a read or a write: `--args` as JSON, then each `--arg key=value`
 * coerced by the type the entry declares. A string stays a string (a Zalo id has 19 digits, more than a number keeps
 * exactly), a number is a number, a boolean is true/false/1/0, and "json" is parsed.
 *
 * @param {{args: Array<{name: string, type: string}>}} def - the table entry
 * @param {string} name - its name, for messages
 * @param {{args?: string, arg?: string[]}} opts
 * @returns {Record<string, any>}
 * @throws {ReadUsageError} for JSON that is not JSON, an `--arg` with no `=`, a number that is not one, or an id that is
 *   not one
 */
export function argsFromDef(def, name, opts) {
    let args = {};
    if (opts.args !== undefined) {
        try {
            args = JSON.parse(opts.args);
        } catch (e) {
            throw new ReadUsageError(`--args is not JSON: ${e.message}`);
        }
        if (args === null || typeof args !== "object" || Array.isArray(args)) {
            throw new ReadUsageError('--args must be a JSON object, e.g. \'{"id":"123"}\'');
        }
    }
    for (const pair of opts.arg || []) {
        const at = pair.indexOf("=");
        if (at < 1) throw new ReadUsageError(`--arg "${pair}" is not key=value`);
        const key = pair.slice(0, at);
        const raw = pair.slice(at + 1);
        const spec = def.args.find((a) => a.name === key);
        if (!spec) {
            throw new ReadUsageError(
                `"${name}" has no argument "${key}"; it takes: ${def.args.map((a) => a.name).join(", ") || "none"}`,
            );
        }
        if (spec.type === "number" && spec.values && /[A-Za-z]/.test(raw)) {
            const hit = Object.entries(spec.values).find(([k]) => k.toLowerCase() === raw.toLowerCase());
            if (!hit) {
                throw new ReadUsageError(
                    `--arg ${key}: "${raw}" is not one of: ${Object.keys(spec.values).join(", ")}`,
                );
            }
            args[key] = hit[1];
        } else if (spec.type === "number") {
            const n = Number(raw);
            if (raw.trim() === "" || !Number.isFinite(n))
                throw new ReadUsageError(`--arg ${key}: "${raw}" is not a number`);
            args[key] = n;
        } else if (spec.type === "boolean") {
            if (!["true", "false", "1", "0"].includes(raw))
                throw new ReadUsageError(`--arg ${key}: "${raw}" is not true or false`);
            args[key] = raw === "true" || raw === "1";
        } else if (spec.type === "json") {
            try {
                args[key] = JSON.parse(raw);
            } catch (e) {
                throw new ReadUsageError(`--arg ${key}: not JSON (${e.message})`);
            }
        } else {
            args[key] = raw;
        }
    }
    // The ids in one form, before anything looks at them.
    try {
        return sameRawIds(args, name);
    } catch (e) {
        throw e instanceof IdError ? new ReadUsageError(e.message) : e;
    }
}

/**
 * {@link argsFromDef} for a read, by name.
 *
 * @param {string} name - a key of READS
 * @param {{args?: string, arg?: string[]}} opts
 * @returns {Record<string, any>}
 */
export function argsFromOptions(name, opts) {
    const def = READS[name];
    if (!def) throw new ReadUsageError(`unknown read "${name}"; \`read list\` shows them`);
    return argsFromDef(def, name, opts);
}

/** One line per read, for a person. */
function printList(reads) {
    const width = Math.max(...reads.map((r) => r.name.length));
    for (const r of reads) {
        const args = r.args.map((a) => (a.required ? a.name : `[${a.name}]`)).join(" ");
        const mark = r.verified ? chalk.green("✓") : chalk.yellow("?");
        console.log(`  ${mark} ${chalk.bold(r.name.padEnd(width))}  ${r.what}${args ? chalk.dim(`  (${args})`) : ""}`);
    }
    info(`${chalk.green("✓")} answered by a live account; ${chalk.yellow("?")} request built, not yet seen answered.`);
}

/**
 * Register `read list` and `read run`.
 *
 * @param {import("commander").Command} program
 */
export function registerReadCommands(program) {
    const read = program
        .command("read")
        .description(
            "Read-only endpoints of Zalo's API that have no command of their own (stickers, GIFs, profile rank, …)",
        );

    const list = read
        .command("list")
        .description("List the reads, what each takes, and whether a live account has answered it")
        .option("-v, --verified", "Only the reads a live account has answered")
        .action((opts) => {
            const reads = describeReads().filter((r) => !opts.verified || r.verified);
            output(reads, program.opts().json, () => printList(reads));
        });
    // The table is local: listing it needs no session.
    list.zaloLocalOnly = true;

    addHiddenOptions(
        read
            .command("run <name>")
            .description(
                'Ask Zalo one read and print the answer (arguments: --args \'{"id":"123"}\' or --arg id=123); a read ' +
                    "naming a hidden chat is refused unless --include-hidden",
            )
            .option("--args <json>", "Arguments as a JSON object")
            .option("-a, --arg <key=value>", "One argument; repeatable. Typed by what the read declares", collect, []),
    ).action(async (name, opts) => {
        const json = program.opts().json;
        try {
            const args = argsFromOptions(name, opts);
            // A read about one conversation names it in its args; a hidden one is refused as `msg history` does,
            // unless --include-hidden and the PIN (zalo_read refuses it the same way).
            const active = getActive();
            if (readMessageId(name, args) && active) initDb(getAccountDbPath(active.ownId));
            const named = readConversations(name, args);
            if (named.length && active) {
                const hidden = await hiddenAccess(opts, { ownId: active.ownId, api: getApi(), json });
                const hit = hidden.mode === "include" ? undefined : named.find((id) => hidden.set.isHidden(id));
                if (hit !== undefined) {
                    const why =
                        `Not read: ${hit} is one of the account's hidden chats. Run again with --include-hidden ` +
                        "and type the PIN at the prompt (or --pin-stdin).";
                    if (json) {
                        console.log(JSON.stringify({ error: why, hidden: true, pinRequired: true }, null, 2));
                    } else error(why);
                    process.exit(PIN_REQUIRED_EXIT_CODE);
                }
            }
            // A paged read with no page chosen is read to its end (READ_PAGERS in src/zalo/reads.js).
            const { data: result, paging } = await callReadAll(getApi(), name, args);
            if (paging?.note) warning(paging.note);
            output(result ?? null, program.opts().json);
        } catch (e) {
            if (json && e instanceof TranslateError) {
                const { message, code, canRetry } = e;
                console.log(JSON.stringify({ error: message, code, canRetry }, null, 2));
            } else error(e instanceof ReadUsageError ? e.message : `${name} failed: ${e.message}`);
            process.exit(1);
        }
    });
}

/** commander: gather a repeatable option into an array. */
export function collect(value, previous) {
    return [...previous, value];
}
