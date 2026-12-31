/**
 * `zalo_conversation`: the `conv` commands (and `msg typing`, `msg report`) as MCP actions. Each action makes the
 * call its command makes: pinning and archiving through src/core/conversation-actions.js, marking read through
 * src/core/receipts.js, the rest through the session's own methods.
 */

import { z } from "zod";
import { MUTE_ACTION } from "../zalo/enums.js";
import { assertWithin } from "../core/account-limits.js";
import { storeWhenFree } from "../core/busy-writes.js";
import { getMessages, getOrphanThreads, markThreadGone } from "../core/db.js";
import { emitConversationGone } from "../core/conversation-gone.js";
import { markConversationRead, seenMessages, unreadMarkAnchor } from "../core/receipts.js";
import { reportMessages, reportPictures } from "../core/report-evidence.js";
import { sendTyping } from "../core/typing.js";
import { setBlockSharing } from "../core/block-sharing.js";
import { pinnedEntries } from "../core/sync-v2/conv-state.js";
import { muteDetails, muteUntil, noteConversationState } from "../core/conversation-state.js";
import { parseReportReason, REPORT_REASONS } from "../utils/cli-args.js";
import {
    AUTO_DELETE_TTLS,
    setAutoDelete,
    SEEN_ANCHOR_SCAN_DEPTH,
    forgetConversation,
    newestMessageAnchor,
    setConversationArchived,
    setConversationPinned,
} from "../core/conversation-actions.js";
import { confirmInput, dryRunInput, ticketInput } from "./action-tool.js";
import { fileIdSchema, withFiles } from "./file-input.js";
import { allowUnknownInput } from "./known-id-guard.js";
import { hiddenKey, pinFailureLine, pinRefusal, withoutHidden } from "../core/hidden-chats.js";
import { changeHiddenPin, readHidden, resetHiddenPinAndDelete } from "../core/hidden-chat-actions.js";
import { askOnSecurePage } from "../core/secure-page.js";
import { resolveAllowPinArgument, resolveApproval } from "../core/deploy-policy.js";

/** Cached rows of a thread, or none when this process has no cache open. */
function cachedRows(threadId, depth) {
    try {
        return getMessages(String(threadId), depth);
    } catch {
        return [];
    }
}

/**
 * The one thread type of several conversations: the caller's, else each one's cached type. Zalo takes one type for
 * the whole list (as `conv hide -t` does), so a list that mixes DMs and groups is refused.
 *
 * @param {object} ctx
 * @param {string[]} threadIds
 * @param {"dm"|"group"} [explicit]
 * @returns {number|{error: string}}
 */
function oneType(ctx, threadIds, explicit) {
    const types = new Set(threadIds.map((id) => ctx.threadType(id, explicit)));
    if (types.size > 1) {
        return { error: "threadIds mixes DMs and groups; Zalo takes one type per call, so send each kind separately." };
    }
    return [...types][0];
}

/**
 * What an asked-for read mark says when the account's read marks are off (`readMarks`, src/core/deploy-policy.js): the
 * chat was marked read because the caller asked, and nothing marks one on its own.
 */
export const READ_MARKS_OFF_NOTE =
    "This account's read marks are off (readMarks): nothing marks its chats read on its own, so the owner keeps them " +
    "unread on the phone and computers. This call marked the chat read because it was asked to; do not mark chats read " +
    "unless the owner wants it.";

/**
 * A `read` or `seen` reply with the account's read-marks setting (`readMarks`, `readMarksSource`), and the note when it is
 * off. The setting never stops an asked-for mark.
 *
 * @param {object} r - the reply of markConversationRead or seenMessages
 * @param {object} ctx
 * @returns {object}
 */
export function withReadMarks(r, ctx) {
    const rm = typeof ctx.readMarks === "function" ? ctx.readMarks() : null;
    if (!rm) return r;
    const out = { ...r, readMarks: rm.mode, readMarksSource: rm.source };
    if (rm.mode === "off") out.note = [r.note, READ_MARKS_OFF_NOTE].filter(Boolean).join(" ");
    return out;
}

/** A "needs X" reply (src/mcp/action-tool.js turns it into the error reply with these fields). */
const needs = (reply) => ({ needsReply: reply });

/** The refusal of a `pin`/`newPin` input on a server that does not take one. */
const PIN_INPUT_OFF =
    "The pin and newPin inputs are off on this server (allowPinArgument is false): a PIN passed as an input lands " +
    "in the MCP client's logs and the model's context. Leave them out: the reply gives a one-time page where the " +
    "account owner types it.";

/**
 * The PIN for one hidden-chat action, without the agent ever seeing it: an approved `ticket` from the secure page, the
 * `pin` input where the deployment allows it (allowPinArgument), or else a one-time page (URL elicitation on a live
 * connection, a link in the reply otherwise).
 *
 * @returns {Promise<{ok: true} | {error: string} | {needsReply: object}>}
 */
async function pinGate(a, ctx, extra, { action, target, description, lead = null, heading = null }) {
    const set = ctx.hidden();
    await set.refresh(ctx.api);
    if (!set.hasPin) return { error: pinFailureLine({ reason: "no-pin" }) };
    const page = ctx.securePage();
    const expect = { accountId: ctx.ownId(), action, target };
    if (a.ticket) {
        const used = page.store.consume(String(a.ticket), expect);
        return used.ok ? { ok: true } : { error: used.message };
    }
    if (a.pin !== undefined) {
        if (!resolveAllowPinArgument({ config: ctx.config, accountId: ctx.ownId() }).allowed) {
            return { error: PIN_INPUT_OFF };
        }
        const r = set.verifyPin(a.pin);
        return r.ok ? { ok: true } : { error: pinFailureLine(r) };
    }
    const asked = await askOnSecurePage({
        page,
        server: ctx.server,
        extra,
        stateless: ctx.stateless,
        needs: "pinRequired",
        deliver: resolveApproval({ config: ctx.config, accountId: ctx.ownId() }).deliver,
        spec: {
            ...expect,
            kind: "pin",
            title: "Zalo hidden chats",
            description,
            ...(lead && { view: { lead, heading } }),
            lockedMs: () => set.lockoutStatus().retryAfterMs,
            onSubmit: ({ pin }) => {
                const r = set.verifyPin(pin);
                if (r.ok) return { status: "approved", message: "Unlocked. The agent can go on now." };
                return pinRefusal(r);
            },
        },
    });
    if (asked.token) {
        const used = page.store.consume(asked.token, expect);
        return used.ok ? { ok: true } : { error: used.message };
    }
    if (asked.error) return { error: asked.error };
    if (asked.declined) return { error: `The account owner did not complete the PIN page (${asked.declined}).` };
    return needs(asked.reply);
}

/**
 * A list of conversations with the hidden ones left out, as the deployment's hiddenChats policy says (every policy but
 * `include`: a list never shows a contentless row).
 *
 * @param {object} ctx
 * @param {object[]} list
 * @param {(item: object) => unknown} idOf
 * @returns {Promise<object[]>}
 */
async function visible(ctx, list, idOf) {
    if (!Array.isArray(list) || !ctx.hidden || ctx.hiddenMode?.() === "include") return list;
    const set = ctx.hidden();
    await set.ensure(ctx.api);
    return withoutHidden(list, set, ctx.hiddenMode?.() ?? "exclude", idOf);
}

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const CONVERSATION_ACTIONS = {
    pinned: {
        async run(_a, ctx) {
            // Both tabs' pins, the top one of each tab first; Zalo's `m1` entry is not a conversation. A hidden chat is
            // left out, as `conv pinned` does.
            const all = pinnedEntries(await ctx.api.getPinConversations());
            const pins = await visible(ctx, all, (p) => p.threadId);
            const other = pins.filter((p) => p.tab === "other").map((p) => p.raw);
            return {
                count: pins.length,
                conversations: pins.map((p) => p.raw),
                ...(other.length > 0 && { otherTab: other }),
            };
        },
    },
    pin: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            await setConversationPinned(ctx.api, { threadId: a.threadId, type, pinned: true });
            noteConversationState({ threadId: a.threadId, threadType: ctx.threadTypeName(type), pinned: true });
            return { success: true, threadId: a.threadId, threadType: ctx.threadTypeName(type), pinned: true };
        },
    },
    unpin: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            await setConversationPinned(ctx.api, { threadId: a.threadId, type, pinned: false });
            noteConversationState({ threadId: a.threadId, threadType: ctx.threadTypeName(type), pinned: false });
            return { success: true, threadId: a.threadId, threadType: ctx.threadTypeName(type), pinned: false };
        },
    },
    archived: {
        async run(_a, ctx) {
            const data = (await ctx.api.getArchivedChatList()) ?? null;
            // Zalo's answer is `{items: [{id, type}], version}`; a hidden chat is left out as `conv archived` does.
            if (!Array.isArray(data?.items)) return { data };
            return { data: { ...data, items: await visible(ctx, data.items, (i) => i?.id) } };
        },
    },
    archive: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            const r = await setConversationArchived(ctx.api, { threadId: a.threadId, type, archived: true });
            noteConversationState({
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                archived: r.archived,
            });
            return {
                success: true,
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                archived: r.archived,
                needSync: r.needSync,
            };
        },
    },
    unarchive: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            const r = await setConversationArchived(ctx.api, { threadId: a.threadId, type, archived: false });
            noteConversationState({
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                archived: r.archived,
            });
            return {
                success: true,
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                archived: r.archived,
                needSync: r.needSync,
            };
        },
    },
    muted: {
        async run(_a, ctx) {
            const res = await ctx.api.getMute();
            const entries = (list, threadType) =>
                (Array.isArray(list) ? list : []).map((m) => ({
                    threadId: String(m.id),
                    threadType,
                    muteMode: m.muteMode ?? null,
                    duration: m.duration ?? null,
                    ...muteDetails(m),
                }));
            const all = [...entries(res?.chatEntries, "dm"), ...entries(res?.groupChatEntries, "group")];
            return { conversations: await visible(ctx, all, (m) => m.threadId) };
        },
    },
    mute: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            const duration = a.durationSeconds ?? -1;
            // setMute takes the options FIRST (see `conv mute`).
            await ctx.api.setMute({ duration, action: MUTE_ACTION.MUTE }, a.threadId, type);
            const mutedUntil = muteUntil({ duration, systemTime: Math.round(Date.now() / 1000) });
            noteConversationState({ threadId: a.threadId, threadType: ctx.threadTypeName(type), mutedUntil });
            return {
                success: true,
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                durationSeconds: duration,
            };
        },
    },
    unmute: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            await ctx.api.setMute({ action: MUTE_ACTION.UNMUTE }, a.threadId, type);
            noteConversationState({ threadId: a.threadId, threadType: ctx.threadTypeName(type), mutedUntil: null });
            return { success: true, threadId: a.threadId, threadType: ctx.threadTypeName(type) };
        },
    },
    read: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // The same reply as `conv read` (src/core/receipts.js); a failure is an error reply with its fields.
            const r = await markConversationRead(ctx.api, {
                threadId: a.threadId,
                type,
                ownId: ctx.ownId(),
                markOnly: a.markOnly === true,
            });
            const out = withReadMarks(r, ctx);
            return out.success ? out : { needsReply: out };
        },
    },
    seen: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // The same reply as `msg seen` (src/core/receipts.js).
            const r = await seenMessages(ctx.api, {
                threadId: a.threadId,
                type,
                ownId: ctx.ownId(),
                msgIds: a.msgIds ?? [],
            });
            const out = withReadMarks(r, ctx);
            return out.success ? out : { needsReply: out };
        },
    },
    block_sharing: {
        needs: ["threadId", "enabled"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // The same reply as `conv block-sharing` (src/core/block-sharing.js).
            return setBlockSharing(ctx.api, { threadId: a.threadId, type, enabled: a.enabled });
        },
    },
    unread: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // Zalo pins the mark to the newest cached message; with none cached its "-1" goes out instead.
            const last = unreadMarkAnchor(cachedRows(a.threadId, SEEN_ANCHOR_SCAN_DEPTH), { ownId: ctx.ownId() });
            await ctx.api.addUnreadMark(a.threadId, type, last);
            return { success: true, threadId: a.threadId, threadType: ctx.threadTypeName(type) };
        },
    },
    hidden: {
        async run(a, ctx, extra) {
            const set = ctx.hidden();
            const listed = await readHidden(ctx.api, set);
            if (a.countOnly) return { count: listed.count, hasPin: listed.hasPin };
            // With a PIN set, the PIN is checked even when nothing is hidden: a wrong one is refused (and counted)
            // whatever the list holds, as Zalo asks it before showing the (possibly empty) list.
            if (!listed.hasPin) return { count: listed.count, hasPin: false, threads: [] };
            const held = await pinGate(a, ctx, extra, {
                action: "conv.hidden",
                target: {},
                description:
                    "An agent asks to list this account's hidden conversations. Type the PIN to allow it once.",
                lead: {
                    en: "An agent asks to list this account's hidden conversations. Type the PIN to allow it once.",
                    vi: "Trợ lý AI muốn xem danh sách các cuộc trò chuyện ẩn của tài khoản này. Nhập mã PIN để cho phép một lần.",
                },
            });
            if (held.needsReply) return needs({ ...held.needsReply, count: listed.count, hasPin: true });
            if (held.error) throw new Error(held.error);
            return {
                count: listed.count,
                hasPin: true,
                threads: listed.threads.map((t) => ({
                    threadId: t.threadId,
                    threadType: t.isGroup === null ? null : t.isGroup ? "group" : "dm",
                    name: ctx.threadName?.(t.threadId) ?? null,
                })),
            };
        },
    },
    hide: {
        needs: ["threadIds"],
        async run(a, ctx, extra) {
            const type = oneType(ctx, a.threadIds, a.threadType);
            if (type?.error) throw new Error(type.error);
            // As in Zalo: a PIN has to be set first (without one a chat would be hidden from nobody), and it is asked.
            const held = await pinGate(a, ctx, extra, {
                action: "conv.hide",
                target: { threadIds: a.threadIds },
                description: `Hide ${a.threadIds.length} conversation(s). Type the PIN to allow it.`,
                heading: { en: "Enter your PIN to hide the conversation", vi: "Nhập mã PIN để ẩn trò chuyện" },
                lead: {
                    en: `${a.threadIds.length} conversation(s) will be hidden behind your PIN.`,
                    vi: `${a.threadIds.length} cuộc trò chuyện sẽ được ẩn sau mã PIN của bạn.`,
                },
            });
            if (held.needsReply) return held;
            if (held.error) throw new Error(held.error);
            await ctx.api.setHiddenConversations(true, a.threadIds, type);
            for (const id of a.threadIds) ctx.hidden().ids.add(hiddenKey(id));
            return { success: true, threadIds: a.threadIds, threadType: ctx.threadTypeName(type) };
        },
    },
    unhide: {
        needs: ["threadIds"],
        guard: (a) => ({ key: "conv.unhide", target: { threadIds: a.threadIds } }),
        async run(a, ctx, extra) {
            const type = oneType(ctx, a.threadIds, a.threadType);
            if (type?.error) throw new Error(type.error);
            // Opening a hidden chat asks the PIN in Zalo; unhiding one here does too.
            const held = await pinGate(a, ctx, extra, {
                action: "conv.unhide",
                target: { threadIds: a.threadIds },
                description: `An agent asks to unhide ${a.threadIds.length} hidden conversation(s). Type the PIN to allow it.`,
                lead: {
                    en: `An agent asks to unhide ${a.threadIds.length} hidden conversation(s). Type the PIN to allow it.`,
                    vi: `Trợ lý AI muốn bỏ ẩn ${a.threadIds.length} cuộc trò chuyện ẩn. Nhập mã PIN để cho phép.`,
                },
            });
            if (held.needsReply) return held;
            if (held.error) throw new Error(held.error);
            await ctx.api.setHiddenConversations(false, a.threadIds, type);
            for (const id of a.threadIds) ctx.hidden().ids.delete(hiddenKey(id));
            return { success: true, threadIds: a.threadIds, threadType: ctx.threadTypeName(type) };
        },
    },
    hidden_pin: {
        check: (a) =>
            a.newPin !== undefined && !/^\d{4}$/.test(String(a.newPin)) ? "newPin must be 4 digits." : undefined,
        async run(a, ctx, extra) {
            const set = ctx.hidden();
            await set.refresh(ctx.api);
            const page = ctx.securePage();
            const expect = { accountId: ctx.ownId(), action: "conv.hiddenPin", target: {} };
            if (a.ticket) {
                // The page changed the PIN itself when the owner submitted it; the ticket only reports that.
                const used = page.store.consume(String(a.ticket), expect);
                if (!used.ok) throw new Error(used.message);
                return { success: true, changed: true, hadPin: Boolean(used.ticket.outcome?.hadPin) };
            }
            if (a.pin !== undefined || a.newPin !== undefined) {
                if (!resolveAllowPinArgument({ config: ctx.config, accountId: ctx.ownId() }).allowed) {
                    throw new Error(PIN_INPUT_OFF);
                }
                const r = await changeHiddenPin(ctx.api, set, { pin: a.pin, newPin: a.newPin, newPin2: a.newPin });
                if (!r.ok) throw new Error(r.message);
                return { success: true, changed: true, hadPin: r.hadPin };
            }
            const asked = await askOnSecurePage({
                page,
                server: ctx.server,
                extra,
                stateless: ctx.stateless,
                needs: "pinRequired",
                deliver: resolveApproval({ config: ctx.config, accountId: ctx.ownId() }).deliver,
                spec: {
                    ...expect,
                    kind: "pin-change",
                    hasPin: set.hasPin,
                    title: set.hasPin ? "Change the hidden-chat PIN" : "Set a hidden-chat PIN",
                    description: set.hasPin
                        ? "Type the current PIN, then the new 4-digit PIN twice."
                        : "Type the new 4-digit PIN twice.",
                    lockedMs: () => (set.hasPin ? set.lockoutStatus().retryAfterMs : 0),
                    onSubmit: async (typed) => {
                        const r = await changeHiddenPin(ctx.api, set, typed);
                        if (r.ok)
                            return {
                                status: "done",
                                message: r.hadPin ? "The PIN was changed." : "The PIN was saved.",
                                outcome: { hadPin: r.hadPin },
                            };
                        return { status: r.retry ? "retry" : "failed", message: r.message, failure: r.failure };
                    },
                },
            });
            if (asked.token) {
                const used = page.store.consume(asked.token, expect);
                if (!used.ok) throw new Error(used.message);
                return { success: true, changed: true, hadPin: Boolean(used.ticket.outcome?.hadPin) };
            }
            if (asked.error) throw new Error(asked.error);
            if (asked.declined) throw new Error(`The account owner did not complete the PIN page (${asked.declined}).`);
            return needs(asked.reply);
        },
    },
    hidden_pin_reset: {
        guard: () => ({ key: "conv.hiddenPinReset", target: {} }),
        async run(_a, ctx) {
            // As in Zalo: removing the PIN needs no PIN, and the device that asked deletes every hidden conversation.
            const r = await resetHiddenPinAndDelete(ctx.api, ctx.hidden());
            return { success: r.conversations.every((c) => c.deleted), ...r };
        },
    },
    auto_delete_status: {
        async run(_a, { api }) {
            return { data: (await api.getAutoDeleteChat()) ?? null };
        },
    },
    auto_delete: {
        needs: ["threadId", "ttl"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            await setAutoDelete(ctx.api, { ttl: AUTO_DELETE_TTLS[a.ttl], threadId: a.threadId, type });
            noteConversationState({
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                autoDeleteTtl: AUTO_DELETE_TTLS[a.ttl],
            });
            return { success: true, threadId: a.threadId, threadType: ctx.threadTypeName(type), ttl: a.ttl };
        },
    },
    delete: {
        needs: ["threadId"],
        check: (a) => {
            const given = [a.senderId, a.cliMsgId, a.msgId].filter((v) => v !== undefined).length;
            return given === 0 || given === 3
                ? undefined
                : "Give all three of senderId, cliMsgId and msgId (the newest message to delete back from), or none.";
        },
        guard: (a) => ({ key: "conv.delete", target: { threadId: a.threadId } }),
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // deleteChat works BACKWARDS from an anchor message (see `conv delete`): the caller's, else the newest
            // the group store or the cache knows, which may lag the newest message by a little.
            const anchor =
                a.msgId !== undefined
                    ? { ownerId: String(a.senderId), cliMsgId: String(a.cliMsgId), globalMsgId: String(a.msgId) }
                    : await newestMessageAnchor(ctx.api, a.threadId, type);
            if (!anchor) {
                throw new Error(
                    "Could not find the newest message to delete backwards from: no cached message of this " +
                        "conversation carries a cliMsgId. Fetch it with zalo_get_history first, or give senderId, " +
                        "cliMsgId and msgId of its newest message.",
                );
            }
            await ctx.api.deleteChat(anchor, a.threadId, type);
            // The consumers' conversation_gone (src/core/conversation-gone.js): the echo Zalo sends back falls under
            // the marker raised below and says nothing.
            emitConversationGone({
                accountId: ctx.ownId(),
                threadId: String(a.threadId),
                threadType: ctx.threadTypeName(type),
                reason: "deleted",
            });
            // Zalo forgets it; the cache flags it, so its leftovers surface as orphaned (see `conv delete`).
            try {
                storeWhenFree("a deleted conversation", () => markThreadGone(String(a.threadId)));
            } catch {
                /* no local cache for this thread is fine */
            }
            return {
                success: true,
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                fromMsgId: anchor.globalMsgId,
            };
        },
    },
    forget: {
        check: (a) =>
            Boolean(a.threadId) === Boolean(a.orphans)
                ? "Give threadId, or orphans: true for every conversation the account no longer has (not both)."
                : undefined,
        guard: (a) => ({ key: "conv.forget", target: { threadId: a.threadId ?? null, orphans: Boolean(a.orphans) } }),
        // Like `conv forget --dry-run`: the preview lists what would go.
        preview: (a, ctx) => ({ conversations: forgetTargets(a, ctx) }),
        async run(a, ctx) {
            const targets = forgetTargets(a, ctx);
            let messages = 0;
            let files = 0;
            let bytes = 0;
            const errors = [];
            for (const t of targets) {
                const gone = await forgetConversation(t.threadId, { ownId: ctx.ownId() });
                messages += gone.messages;
                files += gone.files;
                bytes += gone.bytes;
                for (const e of gone.errors) errors.push({ threadId: t.threadId, ...e });
            }
            return {
                success: errors.length === 0,
                forgotten: targets.length,
                messages,
                files,
                bytes,
                ...(errors.length > 0 && { errors }),
                note: "Nothing was sent to Zalo; only this machine's copy was removed.",
            };
        },
    },
    typing: {
        needs: ["threadId"],
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            // The same reply as `msg typing` (src/core/typing.js): refused for a stranger in a DM.
            const file = a.file ? {} : null;
            return sendTyping(ctx.api, { threadId: a.threadId, type, ownId: ctx.ownId(), file });
        },
    },
    report: {
        needs: ["threadId", "reason"],
        check: (a) => {
            try {
                parseReportReason(a.reason, a.content);
                return undefined;
            } catch (e) {
                return e.message.replace("--reason", "reason").replace("--content", "content");
            }
        },
        async run(a, ctx) {
            const type = ctx.threadType(a.threadId, a.threadType);
            const options = parseReportReason(a.reason, a.content);
            if ((a.msgIds || a.files) && ctx.threadTypeName(type) === "group") {
                throw new Error("msgIds and files are evidence for a person's report, not a group's.");
            }
            if (a.msgIds) assertWithin(ctx.api, { reportMessages: a.msgIds });
            if (a.msgIds) options.messages = reportMessages(a.threadId, a.msgIds, ctx.ownId());
            const send = () => ctx.api.sendReport(options, a.threadId, type);
            const res = a.files
                ? await withFiles(a.files.map(asFileItem), "files", ctx, (paths) => {
                      options.images = reportPictures(ctx.api, paths);
                      return send();
                  })
                : await send();
            return {
                success: true,
                threadId: a.threadId,
                threadType: ctx.threadTypeName(type),
                reportId: res?.reportId === undefined ? null : String(res.reportId),
            };
        },
    },
};

/** A picture named by one string: an upload's id, else a path. */
const asFileItem = (v) => (fileIdSchema().safeParse(v).success ? { fileId: v } : v);

/** The conversations `forget` removes: the one named, or every orphan in the cache. */
function forgetTargets(a, ctx) {
    if (!a.orphans) return [{ threadId: String(a.threadId) }];
    const all = getOrphanThreads();
    const shown = ctx?.hidden ? withoutHidden(all, ctx.hidden(), ctx.hiddenMode?.() ?? "exclude") : all;
    return shown.map((t) => ({
        threadId: String(t.threadId),
        name: t.name || null,
        messages: t.messages || 0,
        files: t.files || 0,
    }));
}

/** zalo_conversation's metadata. */
export const CONVERSATION_META = {
    title: "Manage Zalo Conversations",
    description:
        "How a conversation sits in this account's list. Read-only: pinned, archived, muted, hidden, auto_delete_status. Changing: pin, unpin, archive, unarchive, mute (durationSeconds), unmute, unread, block_sharing, hide, hidden_pin, auto_delete (ttl), typing, report; read and seen (they mark the chat read on every device: only when asked). Guarded: unhide, hidden_pin_reset (deletes every hidden chat), delete, forget (this machine's copy). Never ask for the hidden-chat PIN: the reply gives a one-time secureUrl, then repeat with `ticket`.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(CONVERSATION_ACTIONS)).describe("Conversation operation"),
            threadId: z.string().min(1).optional().describe("User id (DM) or group id"),
            threadIds: z
                .array(z.string().min(1))
                .min(1)
                .max(100)
                .optional()
                .describe("hide, unhide: all DMs or all groups"),
            threadType: z.enum(["dm", "group"]).optional().describe("dm or group (omit to infer)"),
            allowUnknown: allowUnknownInput(),
            durationSeconds: z.number().int().min(-1).optional().describe("mute: seconds (-1 = until unmuted)"),
            ttl: z.enum(Object.keys(AUTO_DELETE_TTLS)).optional().describe("auto_delete: how long"),
            countOnly: z.boolean().optional().describe("hidden: only `{hasPin, count}`, asks no PIN"),
            pin: z.string().optional().describe("Refused unless allowPinArgument; use the secureUrl"),
            newPin: z.string().optional().describe("Refused unless allowPinArgument"),
            orphans: z.boolean().optional().describe("forget: every conversation no longer the account's"),
            senderId: z.string().optional().describe("delete: sender of the newest message"),
            cliMsgId: z.string().optional().describe("delete: that message's cliMsgId"),
            msgId: z.string().optional().describe("delete: that message's msgId"),
            reason: z.enum(Object.keys(REPORT_REASONS)).optional().describe("report: sensitive, annoy, fraud or other"),
            content: z.string().optional().describe("report: details (with reason other)"),
            file: z.boolean().optional().describe("typing: show 'sending a file'"),
            markOnly: z.boolean().optional().describe("read: only remove the unread mark"),
            msgIds: z
                .array(z.string().min(1))
                .min(1)
                .max(50)
                .optional()
                .describe("seen: cached messages (default: newest); report: theirs (max 10)"),
            files: z
                .array(z.string().min(1))
                .min(1)
                .max(20)
                .optional()
                .describe("report: pictures of a person's, each a fileId (zalo_file) or a local path"),
            enabled: z.boolean().optional().describe("block_sharing: on or off"),
            confirm: confirmInput("'unhide', 'hidden_pin_reset', 'delete' and 'forget'"),
            dryRun: dryRunInput("'unhide', 'hidden_pin_reset', 'delete' and 'forget'"),
            ticket: ticketInput(),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};
