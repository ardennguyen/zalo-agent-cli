/**
 * `bot …`: Zalo Bot (official Bot API, https://bot.zapps.me/docs/). A bot is a separate "Bot …" account made in
 * Zalo; its token comes as a Zalo message to the person who made it. Several bots can be stored, each under a name
 * (`--bot <name>`); with one stored, it is used.
 *
 * The client is in src/core/zbot/ (the token is in the URL path there, and redacted from every message); tokens are
 * stored sealed by src/core/zbot/credentials.js. No command prints a token: `tokenHint` shows its last four
 * characters. A token is never a flag's value (it would sit in the shell history and the process list): `bot login`
 * reads it from ZALO_BOT_TOKEN, standard input (`--token-stdin`) or a prompt that does not echo.
 */

import {
    DEFAULT_POLL_TIMEOUT,
    MAX_POLL_TIMEOUT,
    checkBotToken,
    checkWebhookSecret,
    createBotClient,
    newWebhookSecret,
    redactBotToken,
} from "../core/zbot/api.js";
import {
    DEFAULT_BOT,
    botNames,
    checkBotSlug,
    loadBot,
    loadBotToken,
    publicBot,
    removeBot,
    resolveBot,
    saveBot,
    secretHint,
} from "../core/zbot/credentials.js";
import { error, info, output, success, warning } from "../utils/output.js";
import { promptSecret, readSecretFromStream } from "../utils/secret-input.js";
import { readJsonInput } from "../utils/json-input.js";

const BOT_OPT = ["--bot <name>", "Which stored bot (default: the only one stored)"];

/**
 * A secret for a command: the environment variable, else standard input when asked, else a prompt on a terminal.
 *
 * @param {{envName: string, stdin: boolean, prompt?: string}} p - no prompt: none is shown
 * @returns {Promise<string|null>}
 */
async function readSecret({ envName, stdin, prompt }) {
    if (stdin) return (await readSecretFromStream(process.stdin)) || null;
    const fromEnv = typeof process.env[envName] === "string" ? process.env[envName].trim() : "";
    if (fromEnv) return fromEnv;
    if (!prompt || !process.stdin.isTTY) return null;
    return (await promptSecret(prompt)) || null;
}

/** The fields kept from `getMe`. */
function meFields(me) {
    return {
        botId: me?.id !== undefined && me?.id !== null ? String(me.id) : null,
        name: me?.account_name ?? null,
        accountType: me?.account_type ?? null,
        canJoinGroups: typeof me?.can_join_groups === "boolean" ? me.can_join_groups : null,
    };
}

/**
 * Register the top-level `bot` command group.
 * @param {import("commander").Command} program
 * @returns {import("commander").Command} the `bot` command
 */
export function registerBotCommands(program) {
    const bot = program
        .command("bot")
        .description("Zalo Bot (official Bot API): log a bot in, send as the bot, poll or set its webhook");
    const json = () => program.opts().json;
    // Every message is redacted again here: a token must never reach the output, whatever produced the message.
    const run =
        (fn) =>
        async (...args) => {
            try {
                await fn(...args);
            } catch (e) {
                let token = null;
                try {
                    const o = args.at(-2);
                    const name = o?.bot ?? (botNames().length === 1 ? botNames()[0] : null);
                    token = name ? (loadBot(name)?.token ?? null) : null;
                } catch {
                    token = null;
                }
                error(redactBotToken(e?.message ?? String(e), token));
            }
        };
    /** The client for the bot `--bot` names (or the only one). */
    const clientFor = (opts) => {
        const name = resolveBot(opts.bot);
        return { name, botClient: createBotClient({ token: loadBotToken(name) }) };
    };

    // ─── Login and the stored bots ────────────────────────────────────

    bot.command("login")
        .description(
            "Store a bot's token (checked with getMe first). The token comes from ZALO_BOT_TOKEN, standard input " +
                "(--token-stdin) or a prompt that does not echo; never a flag",
        )
        .option("--bot <name>", "The name to store it under", DEFAULT_BOT)
        .option("--token-stdin", "Read the token from standard input")
        .option("--no-check", "Store it without calling getMe")
        .action(
            run(async (opts) => {
                const name = checkBotSlug(opts.bot);
                const raw = await readSecret({
                    envName: "ZALO_BOT_TOKEN",
                    stdin: Boolean(opts.tokenStdin),
                    prompt: "Zalo Bot token: ",
                });
                if (!raw) {
                    throw new Error(
                        "No token: set ZALO_BOT_TOKEN, pipe it with --token-stdin, or run this on a terminal to be asked",
                    );
                }
                const token = checkBotToken(raw);
                let fields = {};
                if (opts.check) {
                    const botClient = createBotClient({ token });
                    fields = meFields(await botClient.getMe());
                }
                const replaced = Boolean(loadBot(name));
                const rec = saveBot(name, { token, ...fields });
                const reply = { ok: true, ...publicBot(name, rec), replaced, checked: Boolean(opts.check) };
                output(reply, json(), () => {
                    success(`Bot '${name}' ${replaced ? "updated" : "stored"}${rec.name ? `: ${rec.name}` : ""}`);
                    if (rec.botId) info(`Bot id: ${rec.botId}`);
                    info(`Token: ${reply.tokenHint}`);
                    if (!opts.check) warning("Not checked with Zalo (--no-check): `bot me` checks it");
                });
            }),
        );

    bot.command("list")
        .description("The bots stored on this machine (no tokens shown)")
        .action(
            run(async () => {
                const rows = botNames().map((n) => publicBot(n, loadBot(n)));
                output(rows, json(), () => {
                    if (!rows.length) return info("No bot stored. Run: zalo-agent bot login");
                    for (const r of rows) {
                        info(
                            `${r.bot}  ${r.name ?? "(name unknown)"}  token ${r.tokenHint}` +
                                (r.webhookUrl ? `  webhook ${r.webhookUrl}` : "  no webhook stored"),
                        );
                    }
                });
            }),
        );

    bot.command("logout")
        .description(
            "Forget a bot's token on this machine (Zalo keeps the bot and its webhook; reset the token in Zalo)",
        )
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const name = resolveBot(opts.bot);
                removeBot(name);
                output({ ok: true, bot: name, removed: true }, json(), () =>
                    success(`Bot '${name}' forgotten on this machine`),
                );
            }),
        );

    bot.command("me")
        .description("The bot as Zalo sees it (getMe): id, name, account type, whether it can join groups")
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const { name, botClient } = clientFor(opts);
                const me = await botClient.getMe();
                saveBot(name, meFields(me));
                output({ ok: true, bot: name, result: me }, json(), () => {
                    info(`${me?.account_name ?? "?"} (id ${me?.id ?? "?"})`);
                    info(`Account type: ${me?.account_type ?? "?"}`);
                    info(`Can join groups: ${me?.can_join_groups ? "yes" : "no"}`);
                });
            }),
        );

    // ─── Sending ──────────────────────────────────────────────────────

    const sent = (name, chatId, result) => {
        output({ ok: true, bot: name, chatId: String(chatId), result }, json(), () =>
            success(`Sent: message_id ${result?.message_id ?? "?"}`),
        );
    };

    bot.command("send <chat-id> <text>")
        .description("Send a text (1-2000 characters; each send counts toward the bot's monthly quota)")
        .option("--parse-mode <mode>", "markdown or html (Zalo reads the formatting from the text)")
        .option("--text-styles <json>", "Style runs [{start, len, st}] (inline JSON or a file); --parse-mode wins")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, text, opts) => {
                const { name, botClient } = clientFor(opts);
                const textStyles = opts.textStyles ? readJsonInput(opts.textStyles, "text styles") : undefined;
                sent(
                    name,
                    chatId,
                    await botClient.sendMessage({ chatId, text, parseMode: opts.parseMode, textStyles }),
                );
            }),
        );

    bot.command("send-photo <chat-id> <file>")
        .description("Send an image: a JPEG/PNG/WebP file (at most 10 MB) or a public https URL (at most 2 MB)")
        .option("--caption <text>", "Caption, at most 2000 characters")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, file, opts) => {
                const { name, botClient } = clientFor(opts);
                sent(name, chatId, await botClient.sendPhoto({ chatId, photo: file, caption: opts.caption }));
            }),
        );

    bot.command("send-file <chat-id> <file>")
        .description(
            "Send a file (at most 50 MB, or a public https URL of at most 20 MB): documents, archives, images, " +
                "audio and video of the types Zalo lists",
        )
        .option("--name <file-name>", "The name shown (at most 255 characters; its extension must match the file)")
        .option("--caption <text>", "Caption, at most 2000 characters")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, file, opts) => {
                const { name, botClient } = clientFor(opts);
                sent(
                    name,
                    chatId,
                    await botClient.sendFile({ chatId, file, fileName: opts.name, caption: opts.caption }),
                );
            }),
        );

    bot.command("send-voice <chat-id> <file>")
        .description("Send a voice message: an AAC file (.aac, at most 16 MB) or a public https URL ending in .aac")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, file, opts) => {
                const { name, botClient } = clientFor(opts);
                sent(name, chatId, await botClient.sendVoice({ chatId, voice: file }));
            }),
        );

    bot.command("send-sticker <chat-id> <sticker-id>")
        .description("Send a sticker by its id (from Zalo's sticker site)")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, sticker, opts) => {
                const { name, botClient } = clientFor(opts);
                sent(name, chatId, await botClient.sendSticker({ chatId, sticker }));
            }),
        );

    bot.command("typing <chat-id>")
        .description("Show the bot as typing in a chat (sendChatAction)")
        .option("--action <action>", "typing (upload_photo: Zalo lists it as coming)", "typing")
        .option(...BOT_OPT)
        .action(
            run(async (chatId, opts) => {
                const { name, botClient } = clientFor(opts);
                const result = await botClient.sendChatAction({ chatId, action: opts.action });
                output({ ok: true, bot: name, chatId: String(chatId), action: opts.action, result }, json(), () =>
                    success(`Shown as ${opts.action}`),
                );
            }),
        );

    // ─── Receiving ────────────────────────────────────────────────────

    bot.command("poll")
        .description(
            "Wait for the bot's next updates (getUpdates, long poll). Works only while no webhook is set; " +
                "Zalo advises a webhook in production",
        )
        .option(
            "--timeout <seconds>",
            `How long Zalo holds the call, 1-${MAX_POLL_TIMEOUT} (its gateway ends a longer wait)`,
            String(DEFAULT_POLL_TIMEOUT),
        )
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const { name, botClient } = clientFor(opts);
                let updates;
                try {
                    updates = await botClient.getUpdates({ timeout: Number(opts.timeout) });
                } catch (e) {
                    if (loadBot(name)?.webhookUrl && e?.kind !== "bad_input") {
                        e.message +=
                            " (a webhook is set for this bot: `bot webhook delete` first, polling and a webhook exclude each other)";
                    }
                    throw e;
                }
                output({ ok: true, bot: name, updates }, json(), () => {
                    if (!updates.length) return info(`No update within ${opts.timeout} s`);
                    for (const u of updates) {
                        const m = u?.message ?? {};
                        info(
                            `${u?.event_name ?? "?"}  chat ${m.chat?.id ?? "?"}  from ${m.from?.display_name ?? m.from?.id ?? "?"}` +
                                (m.text ? `: ${m.text}` : ""),
                        );
                    }
                });
            }),
        );

    const webhook = bot.command("webhook").description("The bot's webhook: set, delete, info, test");

    webhook
        .command("set <url>")
        .description(
            "Set the webhook (https, public). Zalo sends the secret in the X-Bot-Api-Secret-Token header of every " +
                "call; it comes from ZALO_BOT_WEBHOOK_SECRET or --secret-stdin, else a new one is made and shown once",
        )
        .option("--secret-stdin", "Read the secret (8-256 characters) from standard input")
        .option(...BOT_OPT)
        .action(
            run(async (url, opts) => {
                const { name, botClient } = clientFor(opts);
                const given = await readSecret({
                    envName: "ZALO_BOT_WEBHOOK_SECRET",
                    stdin: Boolean(opts.secretStdin),
                });
                const generated = !given;
                const secret = checkWebhookSecret(given ?? newWebhookSecret());
                const result = await botClient.setWebhook({ url, secretToken: secret });
                saveBot(name, { webhookUrl: result?.url ?? url, webhookSecret: secret });
                const reply = {
                    ok: true,
                    bot: name,
                    result,
                    secretHint: secretHint(secret),
                    secretGenerated: generated,
                    ...(generated && { secretToken: secret }),
                };
                output(reply, json(), () => {
                    success(`Webhook set: ${result?.url ?? url}`);
                    const v = result?.verification;
                    if (v) info(`Zalo's test: ${v.outcome ?? "?"}${v.hint ? ` (${v.hint})` : ""}`);
                    if (generated) info(`Secret (shown once; check it in X-Bot-Api-Secret-Token): ${secret}`);
                });
            }),
        );

    webhook
        .command("delete")
        .description("Delete the webhook (the bot can then poll); none set is reported as such, not as a failure")
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const { name, botClient } = clientFor(opts);
                const result = await botClient.deleteWebhook();
                saveBot(name, { webhookUrl: null, webhookSecret: null });
                output({ ok: true, bot: name, removed: result.removed, result }, json(), () =>
                    result.removed ? success("Webhook deleted") : info("No webhook was set: nothing to delete"),
                );
            }),
        );

    webhook
        .command("info")
        .description("The webhook Zalo has for the bot: url, updated_at")
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const { name, botClient } = clientFor(opts);
                const result = await botClient.getWebhookInfo();
                output({ ok: true, bot: name, result }, json(), () => {
                    info(result?.url ? `Webhook: ${result.url}` : "No webhook set");
                    if (result?.updated_at) info(`Updated: ${result.updated_at}`);
                });
            }),
        );

    webhook
        .command("test")
        .description("Ask Zalo to call the webhook now and report the outcome (a few times a day per bot)")
        .option(...BOT_OPT)
        .action(
            run(async (opts) => {
                const { name, botClient } = clientFor(opts);
                const result = await botClient.testWebhook();
                output({ ok: true, bot: name, result }, json(), () => {
                    const line = `${result?.outcome ?? "?"}${result?.hint ? `: ${result.hint}` : ""}`;
                    if (result?.ok) success(line);
                    else warning(line);
                });
            }),
        );

    return bot;
}
