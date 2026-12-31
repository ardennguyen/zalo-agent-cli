/**
 * Smaller MCP action tools: stickers (`zalo_sticker`, `msg sticker-list` / `sticker-detail`), links (`zalo_link`,
 * `msg link-preview` / `scan-url`) and the local zCloud index (`zalo_cloud`, `cloud ls` / `cloud plan`). Each action
 * makes its command's call; the cloud actions read only the local cache, as their commands do.
 */

import { z } from "zod";
import { findMessageByClientId, getCloudItems, getThreadNames, stickerIndexReady } from "../core/db.js";
import { CLEANUP_WARNING, applyCloudCleanup, planCloudCleanup } from "../core/cloud-plan.js";
import { confirmInput, dryRunInput, ticketInput } from "./action-tool.js";
import { findGifs } from "../core/gifs.js";
import { recentStickers } from "../core/recent-stickers.js";
import { searchStickers, stickerDetails, stickerPack, stickerPacks, suggestedStickers } from "../core/stickers.js";

const MB = 1024 * 1024;

// --- zalo_sticker ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const STICKER_ACTIONS = {
    search: {
        needs: ["keyword"],
        async run(a, { api }) {
            const stickers = await searchStickers(api, a.keyword, { pictures: a.details === true });
            if (a.details) return { keyword: a.keyword, count: stickers.length, stickers };
            return { keyword: a.keyword, count: stickers.length, stickerIds: stickers.map((s) => s.stickerId) };
        },
    },
    suggest: {
        needs: ["keyword"],
        async run(a, { api }) {
            const stickers = await suggestedStickers(api, a.keyword);
            return { keyword: a.keyword, count: stickers.length, stickers };
        },
    },
    packs: {
        async run(_a, { api }) {
            const packs = await stickerPacks(api);
            return { count: packs.length, packs };
        },
    },
    recent: {
        run(_a, ctx) {
            const hidden = ctx.hiddenMode?.() === "include" ? [] : (ctx.hidden?.().ids ?? []);
            const recent = recentStickers(ctx.ownId() ?? null, hidden);
            // Until the index of the stickers sent is built, once per account, some of them may be missing.
            return { count: recent.length, recent, ...(!stickerIndexReady() && { preparing: true }) };
        },
    },
    pack: {
        needs: ["packId"],
        run: (a, { api }) => stickerPack(api, a.packId),
    },
    detail: {
        needs: ["stickerIds"],
        async run(a, { api }) {
            return { data: await stickerDetails(api, a.stickerIds) };
        },
    },
    gifs: {
        async run(a, { api }) {
            const { gifs, nextOffset } = await findGifs(api, a);
            return { ...(a.keyword && { keyword: a.keyword }), count: gifs.length, gifs, nextOffset };
        },
    },
};

/** zalo_sticker's metadata. */
export const STICKER_META = {
    title: "Find Zalo Stickers",
    description:
        "Find stickers: search (keyword to sticker ids), suggest (while a text is typed), packs, pack (its stickers) and detail (stickerIds), recent (last sent); or `gifs` (trending, or by keyword). Send one with zalo_send_message `sticker`, `stickerId` or `gif`.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(STICKER_ACTIONS)).describe("Sticker operation"),
            keyword: z.string().min(1).max(100).optional().describe("search, suggest, gifs: keyword"),
            details: z.boolean().optional().describe("search: add categoryId, type, url, motion"),
            stickerIds: z.array(z.string().min(1)).min(1).max(50).optional().describe("detail: ids from search"),
            packId: z.string().min(1).optional().describe("pack: from packs"),
            offset: z.number().int().min(0).optional().describe("gifs: the last `nextOffset`"),
            limit: z.number().int().min(1).max(50).optional().describe("gifs: page size"),
        })
        .strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

// --- zalo_link ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const LINK_ACTIONS = {
    preview: {
        needs: ["url"],
        async run(a, { api }) {
            const d = (await api.parseLink(a.url))?.data ?? {};
            return {
                url: a.url,
                title: d.title ?? null,
                description: d.desc ?? null,
                source: d.src || d.href || null,
                thumbnail: d.thumb ?? null,
            };
        },
    },
    scan: {
        needs: ["url"],
        async run(a, { api }) {
            const res = await api.scanURL(a.url);
            return { url: a.url, isSafe: res?.isSafe === undefined ? null : Boolean(res.isSafe), data: res ?? null };
        },
    },
};

/** zalo_link's metadata. */
export const LINK_META = {
    title: "Check a Link with Zalo",
    description:
        "Ask Zalo about a link without sending it: preview (title, description, thumbnail) or scan (whether Zalo deems it safe). Send a link card with zalo_send_message `link`.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(LINK_ACTIONS)).describe("Link operation"),
            url: z.string().url().optional().describe("The link to check"),
        })
        .strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

// --- zalo_cloud ---

/** "12.3 MB": the size the guard's sentence quotes, as `cloud apply` words it. */
function bytesText(n) {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = Number(n) || 0;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** A cleanup plan from the local index, with the filters 'plan' and 'apply' share (as `cloud plan` / `apply`). */
function planOf(a, ctx, index = openIndex()) {
    return planCloudCleanup({
        rows: index.rows,
        ownId: ctx.ownId(),
        filters: {
            threads: a.threadIds ?? [],
            kinds: a.kinds ?? [],
            messages: a.msgIds ?? [],
            olderThanDays: a.olderThanDays ?? null,
            largerThanBytes: a.largerThanMb === undefined ? null : a.largerThanMb * MB,
            onlySavedLocally: Boolean(a.onlySavedLocally),
            includeGroups: Boolean(a.includeGroups),
            includeMyCloud: Boolean(a.includeMyCloud),
            limit: a.limit,
        },
        savedLocally: index.savedLocally,
        nameOf: index.nameOf,
    });
}

/** What `cloud apply` would act on, as the guard's target: the listed items, their size, their conversations. */
function applyTarget(r) {
    return {
        items: r.listed,
        size: bytesText(r.items.reduce((sum, it) => sum + it.bytes, 0)),
        conversations: new Set(r.items.map((it) => it.threadId)).size,
    };
}

/** The local zCloud index and the helpers a plan needs, as `cloud` reads them. */
function openIndex() {
    const rows = getCloudItems(null, 10_000_000);
    const names = getThreadNames();
    const savedLocally = (item) => {
        if (!item.cliMsgId) return false;
        try {
            return Boolean(findMessageByClientId(item.cliMsgId, item.threadId)?.localPath);
        } catch {
            return false;
        }
    };
    return { rows, nameOf: (id) => names.get(String(id))?.name ?? null, savedLocally };
}

/** The index as a read shows it: without the account's hidden chats, unless the deployment shows them. */
function shownIndex(ctx) {
    const index = openIndex();
    if (!ctx.hidden || ctx.hiddenMode?.() === "include") return { ...index, left: false };
    const rows = index.rows.filter((r) => !ctx.hidden().isHidden(r.threadId));
    return { ...index, rows, left: rows.length < index.rows.length };
}
const HIDDEN_LEFT_OUT = "Items of hidden chats are left out here; apply covers them too (its dryRun shows them).";

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const CLOUD_ACTIONS = {
    summary: {
        async run(a, ctx) {
            const index = shownIndex(ctx);
            const r = planCloudCleanup({
                rows: index.rows,
                ownId: ctx.ownId(),
                filters: { includeGroups: true, includeMyCloud: true, limit: 1 },
                nameOf: index.nameOf,
            });
            return {
                items: r.matched + r.excluded.e2ee,
                bytes: r.bytes,
                byKind: r.byKind,
                byConversation: a.top ? r.byConversation.slice(0, a.top) : r.byConversation,
                e2eeItems: r.excluded.e2ee,
                ...(r.matched + r.excluded.e2ee === 0 && {
                    note: index.left
                        ? HIDDEN_LEFT_OUT
                        : "The local zCloud index is empty: zalo_sync stage 'cloud' fills it.",
                }),
            };
        },
    },
    plan: {
        async run(a, ctx) {
            const index = shownIndex(ctx);
            return {
                warning: CLEANUP_WARNING,
                generatedAt: new Date().toISOString(),
                ...planOf(a, ctx, index),
                ...(index.left && { note: HIDDEN_LEFT_OUT }),
            };
        },
    },
    apply: {
        // The plan is read from the local index first, so the guard, the preview and the call see the same items.
        prepare: (a, ctx) => {
            const plan = planOf(a, ctx);
            return { plan, applyTarget: applyTarget(plan) };
        },
        guard: (a) => ({ key: "cloud.delete", target: a.applyTarget }),
        // Like `cloud apply --dry-run`: the plan itself.
        preview: (a) => ({ warning: CLEANUP_WARNING, verified: true, plan: a.plan }),
        async run(a, ctx) {
            if (!a.plan.listed) return { deleted: 0, failed: [], skipped: [], bytes: 0, matched: 0, verified: true };
            // As `cloud apply`: delete the chat message behind each item, for this account on every device.
            const result = await applyCloudCleanup({
                items: a.plan.items,
                ownId: ctx.ownId(),
                deleteForMe: (t) => ctx.api.deleteMessage(t, true),
            });
            return { ...result, matched: a.plan.matched, verified: true, warning: CLEANUP_WARNING };
        },
    },
};

/** zalo_cloud's metadata. */
export const CLOUD_META = {
    title: "Zalo zCloud Index",
    description:
        "The account's zCloud index (filled by zalo_sync stage cloud). Read-only: summary (`top`), plan (what a cleanup would cover, by the filters). apply deletes the planned chat messages on every device: irreversible and guarded (`dryRun` shows the plan).",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(CLOUD_ACTIONS)).describe("zCloud operation"),
            top: z.number().int().min(1).optional().describe("summary: conversations to list"),
            threadIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Only these conversations"),
            kinds: z
                .array(z.enum(["photo", "video", "file", "voice", "gif", "other"]))
                .min(1)
                .optional()
                .describe("Only these kinds"),
            msgIds: z.array(z.string().regex(/^\d+$/)).min(1).max(100).optional().describe("Only these messages"),
            olderThanDays: z.number().min(0).optional().describe("Older than N days"),
            largerThanMb: z.number().min(0).optional().describe("At least N MB"),
            limit: z.number().int().min(1).optional().describe("At most N items"),
            onlySavedLocally: z.boolean().optional().describe("Only files saved here"),
            includeGroups: z.boolean().optional().describe("Include groups"),
            includeMyCloud: z.boolean().optional().describe("Include My Cloud"),
            confirm: confirmInput("'apply'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'apply'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};
