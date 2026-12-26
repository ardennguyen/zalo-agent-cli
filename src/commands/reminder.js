/**
 * Reminder commands — create, list, info, edit, remove reminders in users/groups.
 */

import { getApi } from "../core/zalo-client.js";
import { success, error, info, output, warning } from "../utils/output.js";
import { parseIntAtLeast } from "../utils/parse-options.js";
import { groupReminderPage, PAGE_SIZE } from "../zalo/api/boards.js";
import { allReminders } from "../core/list-all.js";
import { THREAD_TYPE } from "../zalo/enums.js";
import { REPEAT_MODES, repeatFields, repeatOf, weekdays } from "../zalo/repeat-rule.js";
import { ENUMS, callWrite } from "../zalo/writes.js";
import { describeZaloError } from "../core/sync-v2/board.js";
import { guardSubcommand } from "../core/confirm-guard.js";

/** How a reminder repeats, for a person: "Weekly (MO, WE)", "None"; and whether only its maker is reminded. */
function repeatLabel(reminder) {
    const { mode, days, onlyMe } = repeatOf(reminder);
    const name = mode[0].toUpperCase() + mode.slice(1);
    return `${name}${days.length ? ` (${days.join(", ")})` : ""}${onlyMe ? " | Only me" : ""}`;
}

/**
 * The repeat fields of `create` and `edit` from their options.
 *
 * @param {{repeat?: string, days?: string, onlyMe?: boolean}} opts
 * @returns {{repeat?: number, days?: string[], onlyMe?: boolean}}
 * @throws {Error} for a repeat or a day that does not exist
 */
function repeatOptions(opts) {
    const out = {};
    if (opts.repeat !== undefined) {
        if (!Object.hasOwn(REPEAT_MODES, opts.repeat))
            throw new Error(`Invalid repeat mode: "${opts.repeat}". Valid: ${Object.keys(REPEAT_MODES).join(", ")}`);
        out.repeat = REPEAT_MODES[opts.repeat];
    }
    if (opts.days !== undefined) out.days = weekdays(String(opts.days).split(","));
    if (opts.onlyMe !== undefined) out.onlyMe = opts.onlyMe;
    return out;
}

/** Parse a datetime string into Unix timestamp (ms). Accepts ISO or "YYYY-MM-DD HH:mm". */
function parseTime(str) {
    // Try "YYYY-MM-DD HH:mm" format
    const match = str.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})$/);
    if (match) {
        const [, y, mo, d, h, mi] = match;
        return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)).getTime();
    }
    // Fallback to Date.parse (ISO, etc.)
    const ts = Date.parse(str);
    if (isNaN(ts)) return null;
    return ts;
}

export function registerReminderCommands(program) {
    const reminder = program.command("reminder").description("Create and manage reminders in users/groups");

    reminder
        .command("create <threadId> <title>")
        .description("Create a reminder")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--time <datetime>", 'Reminder time: "YYYY-MM-DD HH:mm" (default: now)')
        .option("--emoji <emoji>", "Emoji icon", "⏰")
        .option("--repeat <mode>", "Repeat: none, daily, weekly, monthly, yearly (default: none, weekly with --days)")
        .option("--days <list>", "Days of a weekly repeat, e.g. mo,we,fr")
        .option("--only-me", "Remind only you: nobody else in the chat sees it")
        .action(async (threadId, title, opts) => {
            try {
                const repeats = repeatOptions(opts);
                let startTime = Date.now();
                if (opts.time) {
                    startTime = parseTime(opts.time);
                    if (!startTime) {
                        error(`Invalid time format: "${opts.time}". Use "YYYY-MM-DD HH:mm" or ISO format.`);
                        return;
                    }
                }
                const result = await getApi().createReminder(
                    { title, emoji: opts.emoji, startTime, ...repeats },
                    threadId,
                    Number(opts.type),
                );
                output(result, program.opts().json, () => {
                    success(`Reminder created: "${title}"`);
                    const id = result.reminderId || result.id || "?";
                    info(`Reminder ID: ${id}`);
                    info(`Time: ${new Date(startTime).toLocaleString()}`);
                    const { repeat, extra } = repeatFields(repeats);
                    const label = repeatLabel({ repeat, ...extra });
                    if (label !== "None") info(`Repeat: ${label}`);
                });
            } catch (e) {
                error(`Create reminder failed: ${e.message}`);
            }
        });

    reminder
        .command("list <threadId>")
        .description("List reminders in a thread")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "-n, --count <n>",
            `Reminders per page (with -n or -p one page is read, ${PAGE_SIZE} a page by default)`,
            parseIntAtLeast(1),
        )
        .option("-p, --page <n>", "Read only this page (default: every page)", parseIntAtLeast(1))
        .action(async (threadId, opts) => {
            try {
                let result;
                let note = null;
                const count = opts.count ?? PAGE_SIZE;
                const page = opts.page ?? 1;
                if (opts.count === undefined && opts.page === undefined) {
                    // No page asked: every page, one request at a time (src/core/list-all.js).
                    const all = await allReminders(getApi(), threadId, Number(opts.type));
                    result = all.reminders;
                    note = all.paging.note;
                } else {
                    // A group's page 2 and later carry the last id of the page before, as Zalo pages them (and
                    // as zalo_reminder does); a DM's have no cursor (Zalo always sends 0 there).
                    result =
                        Number(opts.type) === THREAD_TYPE.GROUP
                            ? await groupReminderPage(getApi(), threadId, page, count)
                            : await getApi().getListReminder({ page, count }, threadId, Number(opts.type));
                }
                if (note) warning(note);
                const items = Array.isArray(result) ? result : [];
                output(items, program.opts().json, () => {
                    if (items.length === 0) {
                        info("No reminders found.");
                        return;
                    }
                    info(`${items.length} reminder(s):`);
                    console.log();
                    for (const r of items) {
                        const id = r.reminderId || r.id || "?";
                        const title = r.params?.title || "?";
                        const time = new Date(r.startTime).toLocaleString();
                        const repeat = repeatLabel(r);
                        const emoji = r.emoji || "";
                        console.log(`  ${emoji} [${id}] ${title}`);
                        console.log(`     Time: ${time} | Repeat: ${repeat}`);
                    }
                });
            } catch (e) {
                error(`List reminders failed: ${describeZaloError(e)}`);
            }
        });

    reminder
        .command("info <reminderId>")
        .description("View reminder details (group reminders only)")
        .action(async (reminderId) => {
            try {
                const result = await getApi().getReminder(reminderId);
                output(result, program.opts().json, () => {
                    const title = result.params?.title || "?";
                    const id = result.id || reminderId;
                    info(`Title: ${result.emoji || ""} ${title}`);
                    info(`Reminder ID: ${id}`);
                    info(`Created: ${new Date(result.createTime).toLocaleString()}`);
                    info(`Time: ${new Date(result.startTime).toLocaleString()}`);
                    info(`Repeat: ${repeatLabel(result)}`);
                    info(`Creator: ${result.creatorId}`);
                    if (result.responseMem) {
                        info(
                            `Responses: ${result.responseMem.acceptMember} accepted, ${result.responseMem.rejectMember} rejected`,
                        );
                    }
                });
            } catch (e) {
                error(`Get reminder failed: ${e.message}`);
            }
        });

    reminder
        .command("responses <reminderId>")
        .description("View who accepted/rejected a reminder (group only)")
        .action(async (reminderId) => {
            try {
                const result = await getApi().getReminderResponses(reminderId);
                output(result, program.opts().json, () => {
                    const accepted = result.acceptMember || [];
                    const rejected = result.rejectMember || [];
                    info(`Accepted (${accepted.length}):`);
                    accepted.forEach((uid) => console.log(`  ✓ ${uid}`));
                    info(`Rejected (${rejected.length}):`);
                    rejected.forEach((uid) => console.log(`  ✗ ${uid}`));
                });
            } catch (e) {
                error(`Get responses failed: ${e.message}`);
            }
        });

    reminder
        .command("answer <reminderId> <groupId> <answer>")
        .description("Answer a group reminder: accept, reject, or none to take the answer back (the group sees it)")
        .action(async (reminderId, groupId, answer) => {
            try {
                if (!Object.hasOwn(ENUMS.rsvp, answer)) {
                    error(`Invalid answer: "${answer}". Valid: ${Object.keys(ENUMS.rsvp).join(", ")}`);
                    return;
                }
                const args = { groupId, eventId: reminderId, type: answer };
                const result = await callWrite(getApi(), "topic-response", args);
                output(result, program.opts().json, () => success(`Answered reminder ${reminderId}: ${answer}`));
            } catch (e) {
                error(`Answer reminder failed: ${e.message}`);
            }
        });

    reminder
        .command("edit <reminderId> <threadId> <title>")
        .description("Edit a reminder")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--time <datetime>", 'New time: "YYYY-MM-DD HH:mm"')
        .option("--emoji <emoji>", "New emoji icon")
        .option("--repeat <mode>", "Repeat: none, daily, weekly, monthly, yearly")
        .option("--days <list>", "Days of a weekly repeat, e.g. mo,we,fr")
        .option("--only-me", "Remind only you")
        .option("--no-only-me", "Remind everyone in the chat")
        .action(async (reminderId, threadId, title, opts) => {
            try {
                const editOpts = { title, topicId: reminderId, ...repeatOptions(opts) };
                if (opts.emoji) editOpts.emoji = opts.emoji;
                if (opts.time) {
                    const ts = parseTime(opts.time);
                    if (!ts) {
                        error(`Invalid time format: "${opts.time}". Use "YYYY-MM-DD HH:mm".`);
                        return;
                    }
                    editOpts.startTime = ts;
                }
                const result = await getApi().editReminder(editOpts, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Reminder ${reminderId} updated`));
            } catch (e) {
                error(`Edit reminder failed: ${e.message}`);
            }
        });

    reminder
        .command("remove <reminderId> <threadId>")
        .description("Remove a reminder")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (reminderId, threadId, opts) => {
            try {
                const result = await getApi().removeReminder(reminderId, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Reminder ${reminderId} removed`));
            } catch (e) {
                error(`Remove reminder failed: ${e.message}`);
            }
        });
    // Asked about first, as Zalo does: --yes to act, --dry-run to preview (src/core/confirm-guard.js).
    guardSubcommand(reminder, "remove", "reminder.remove", {
        target: (reminderId, threadId) => ({ reminderId, threadId }),
    });
}
