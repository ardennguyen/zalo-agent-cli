/**
 * Label commands — list, create, rename, delete and update conversation/contact labels.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, output } from "../utils/output.js";
import { gateCli, guardSubcommand, removedLabels } from "../core/confirm-guard.js";
import { createLabel, deleteLabel, labelOrder, renameLabel, setLabelConversations } from "../core/label-edit.js";
import { callWrite } from "../zalo/writes.js";

export function registerLabelCommands(program) {
    const label = program.command("label").description("Manage conversation labels");

    label
        .command("list")
        .description("List all labels")
        .action(async () => {
            try {
                const result = await getApi().getLabels();
                output(result, program.opts().json);
            } catch (e) {
                error(`Get labels failed: ${e.message}`);
            }
        });

    label
        .command("create <text>")
        .description("Create a label (a name no other label has, ignoring case and diacritics)")
        .option("--color <hex>", "Its color, a hex such as #0068FF (default: the first palette color no label uses)")
        .option("--emoji <emoji>", "An emoji shown with it")
        .action(async (text, opts) => {
            try {
                const result = await createLabel(getApi(), text, { color: opts.color, emoji: opts.emoji });
                output({ action: "create", ...result }, program.opts().json, () =>
                    success(
                        `Label ${result.label.labelId} "${result.label.text}" created (color ${result.label.color}, version ${result.version})`,
                    ),
                );
            } catch (e) {
                error(`Create label failed: ${e.message}`);
            }
        });

    label
        .command("rename <idOrText> [newText]")
        .description("Change a label's name, color or emoji, given its id or its current name")
        .option("--color <hex>", "Its new color, a hex such as #0068FF")
        .option("--emoji <emoji>", "Its new emoji ('' for none)")
        .action(async (idOrText, newText, opts) => {
            try {
                const result = await renameLabel(getApi(), idOrText, newText, {
                    color: opts.color,
                    emoji: opts.emoji,
                });
                output({ action: "rename", ...result }, program.opts().json, () =>
                    success(
                        result.previousText === result.label.text
                            ? `Label ${result.label.labelId} "${result.label.text}" changed (version ${result.version})`
                            : `Label ${result.label.labelId} renamed from "${result.previousText}" to "${result.label.text}" (version ${result.version})`,
                    ),
                );
            } catch (e) {
                error(`Rename label failed: ${e.message}`);
            }
        });

    for (const [name, on] of [
        ["assign", true],
        ["unassign", false],
    ]) {
        label
            .command(`${name} <idOrText> <threadIds...>`)
            .description(on ? "Put a label on conversations" : "Take a label off conversations")
            .option("-t, --type <n>", "Thread type of all of them: 0=User, 1=Group", "0")
            .action(async (idOrText, threadIds, opts) => {
                try {
                    const ids = threadIds.map((id) => (Number(opts.type) === 1 ? `g${id.replace(/^g/, "")}` : id));
                    const done = await setLabelConversations(getApi(), idOrText, ids, on);
                    const { id: labelId, text: labelText, conversations } = done.label;
                    output(
                        { action: name, labelId, labelText, threadIds, conversations, version: done.version },
                        program.opts().json,
                        () => success(`Label "${labelText}" is on ${conversations.length} conversation(s)`),
                    );
                } catch (e) {
                    error(`${on ? "Assign" : "Unassign"} label failed: ${e.message}`);
                }
            });
    }

    label
        .command("reorder <idsOrTexts...>")
        .description("Put these labels first, in this order; the others follow as they are")
        .action(async (refs) => {
            try {
                const api = getApi();
                const order = labelOrder((await api.getLabels())?.labelData ?? [], refs);
                await callWrite(api, "label-reorder", { order });
                output({ action: "reorder", order }, program.opts().json, () => success("Labels reordered"));
            } catch (e) {
                error(`Reorder labels failed: ${e.message}`);
            }
        });

    label
        .command("delete <idOrText>")
        .description("Delete a label, given its id or name (its conversations stay, untagged)")
        .action(async (idOrText, opts) => {
            try {
                const json = program.opts().json;
                // The label is found first, so the question names it; gateCli exits on a dry run or a refusal.
                const result = await deleteLabel(getApi(), idOrText, {
                    guard: (found, conversations) => {
                        gateCli(
                            "label.delete",
                            { labelId: found.labelId, labelText: found.text, conversations },
                            opts,
                            { json },
                        );
                    },
                });
                output({ action: "delete", deleted: true, ...result }, json, () =>
                    success(`Label ${result.label.labelId} "${result.label.text}" deleted (version ${result.version})`),
                );
            } catch (e) {
                error(`Delete label failed: ${e.message}`);
            }
        });

    label
        .command("update <json>")
        .description('Update labels (JSON payload: {"labelData":[...],"version":N})')
        .action(async (json, opts) => {
            try {
                const payload = JSON.parse(json);
                // The update replaces the whole list, so a label left out of it is deleted: only that is asked
                // about, and knowing it takes the current list.
                const api = getApi();
                const current = await api.getLabels();
                const removed = removedLabels(current?.labelData, payload?.labelData);
                gateCli("label.update", { removedLabels: removed, version: payload?.version ?? null }, opts, {
                    json: program.opts().json,
                    applies: removed.length > 0,
                });
                const result = await api.updateLabels(payload);
                output(result, program.opts().json, () => success("Labels updated"));
            } catch (e) {
                if (e instanceof SyntaxError) {
                    error(`Invalid JSON: ${e.message}`);
                } else {
                    error(`Update labels failed: ${e.message}`);
                }
            }
        });

    // Removing a label is asked about: --yes to act, --dry-run to preview (src/core/confirm-guard.js). The action
    // settles it itself, after reading which labels the update would remove.
    guardSubcommand(label, "update", "label.update", { target: () => ({}), deferred: true });
    // Deleting a label is always asked about; the action settles it after finding the label, so the question names it.
    guardSubcommand(label, "delete", "label.delete", {
        target: (idOrText) => ({ labelText: idOrText }),
        deferred: true,
    });
}
