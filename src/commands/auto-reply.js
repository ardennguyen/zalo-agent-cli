/**
 * Auto-reply commands — list, create, update, delete auto-reply messages.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, output } from "../utils/output.js";
import { parseIntOption } from "../utils/parse-options.js";
import { guardSubcommand } from "../core/confirm-guard.js";
import { createAutoReplyRule, describeAutoReplies, updateAutoReplyRule } from "../core/auto-reply.js";

const SCOPE_HELP =
    "Who it answers: all, friends, strangers, friends_include (only --uids), friends_except (every friend but " +
    "--uids), or Zalo's number 0=all, 1=strangers, 2=friends_include, 3=friends_except";
const UIDS_HELP = "The friends of friends_include or friends_except";

/** The options as src/core/auto-reply.js takes them. */
const ruleInput = (content, opts) => ({
    content,
    enabled: opts.enable,
    startTime: opts.start,
    endTime: opts.end,
    scope: opts.scope,
    userIds: opts.uids,
});

export function registerAutoReplyCommands(program) {
    const ar = program.command("auto-reply").description("Manage auto-reply messages");

    ar.command("list")
        .description("List all auto-reply rules")
        .action(async () => {
            try {
                const result = describeAutoReplies(await getApi().getAutoReplyList());
                output(result, program.opts().json);
            } catch (e) {
                error(`Get auto-reply list failed: ${e.message}`);
            }
        });

    ar.command("create <content>")
        .description("Create an auto-reply rule")
        .option("--enable", "Enable the rule (default: true)", true)
        .option("--no-enable", "Create disabled")
        .option("--start <ms>", "Start time (epoch ms; default: now)", parseIntOption)
        .option("--end <ms>", "End time (epoch ms; default: one year out)", parseIntOption)
        .option("--scope <who>", `${SCOPE_HELP} (default: all; with --uids friends_include)`)
        .option("--uids <ids...>", UIDS_HELP)
        .action(async (content, opts) => {
            try {
                const result = await createAutoReplyRule(getApi(), ruleInput(content, opts));
                output(result, program.opts().json, () => success("Auto-reply created"));
            } catch (e) {
                error(`Create auto-reply failed: ${e.message}`);
            }
        });

    ar.command("update <id> [content]")
        .description("Change an auto-reply rule; what is not given is kept")
        .option("--enable", "Enable the rule")
        .option("--no-enable", "Disable the rule")
        .option("--start <ms>", "Start time (epoch ms)", parseIntOption)
        .option("--end <ms>", "End time (epoch ms)", parseIntOption)
        .option("--scope <who>", SCOPE_HELP)
        .option("--uids <ids...>", UIDS_HELP)
        .action(async (id, content, opts) => {
            try {
                const result = await updateAutoReplyRule(getApi(), id, ruleInput(content, opts));
                output(result, program.opts().json, () => success(`Auto-reply ${id} updated`));
            } catch (e) {
                error(`Update auto-reply failed: ${e.message}`);
            }
        });

    ar.command("delete <id>")
        .description("Delete an auto-reply rule")
        .action(async (id) => {
            try {
                const result = await getApi().deleteAutoReply(Number(id));
                output(result, program.opts().json, () => success(`Auto-reply ${id} deleted`));
            } catch (e) {
                error(`Delete auto-reply failed: ${e.message}`);
            }
        });
    // Asked about first, as Zalo does: --yes to act, --dry-run to preview (src/core/confirm-guard.js).
    guardSubcommand(ar, "delete", "autoReply.delete", { target: (id) => ({ autoReplyId: id }) });
}
