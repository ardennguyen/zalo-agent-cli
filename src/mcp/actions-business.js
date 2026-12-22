/**
 * The account's business tools as MCP actions: auto-replies (`zalo_auto_reply`), quick messages
 * (`zalo_quick_message`), the Zalo Shop catalog (`zalo_catalog`) and saved bank accounts (`zalo_bank`). Each action
 * makes the call its CLI command makes (`auto-reply`, `quick-msg`, `catalog`, `bank`).
 */

import { z } from "zod";
import { activeWindow, AUTO_REPLY_SCOPES } from "../core/auto-reply.js";
import { findBankAccount, filterBanks } from "../core/bank-accounts.js";
import { setQuickMessageStatus } from "../core/profile-settings.js";
import { bankName, resolveBank } from "../core/bank-directory.js";
import { confirmInput, dryRunInput, ticketInput } from "./action-tool.js";
import { fileInput, singleFileCheck, withSingleFile } from "./file-input.js";
import { allBankAccounts, allCatalogs, allProducts } from "../core/list-all.js";

/**
 * A bank name or BIN as the BIN Zalo wants (`prepare`: VietQR's list, live and kept a day, the alias table or the
 * committed snapshot, src/core/bank-directory.js), or the refusal (as `bank add` words it).
 */
async function bankBin(a) {
    const bank = await resolveBank(String(a.bank));
    if (!bank) throw new Error(`Unknown bank: '${a.bank}'. zalo_bank 'banks' lists the banks Zalo supports.`);
    return { bin: bank.bin };
}

/** One saved bank account, without Zalo's snake_case. */
function savedAccount(b) {
    return {
        bankAccountId: String(b.account_id),
        bank: b.bin ? bankName(b.bin) : "",
        bin: b.bin ?? null,
        accountNumber: b.bank_number ?? null,
        holderName: b.holder_name ?? null,
        isDefault: Boolean(b.default),
    };
}

/** The auto-reply payload `auto-reply create` / `update` send. */
function autoReplyPayload(a) {
    return {
        content: a.content,
        isEnable: a.enabled ?? true,
        ...activeWindow({ start: a.startTime, end: a.endTime }),
        scope: AUTO_REPLY_SCOPES[a.scope ?? "all"],
        ...(a.userIds && { uids: a.userIds }),
    };
}

// --- zalo_auto_reply ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const AUTO_REPLY_ACTIONS = {
    list: {
        async run(_a, { api }) {
            return { data: (await api.getAutoReplyList()) ?? null };
        },
    },
    create: {
        needs: ["content"],
        async run(a, { api }) {
            const res = await api.createAutoReply(autoReplyPayload(a));
            return { success: true, data: res ?? null };
        },
    },
    update: {
        needs: ["autoReplyId", "content"],
        async run(a, { api }) {
            const res = await api.updateAutoReply({ id: Number(a.autoReplyId), ...autoReplyPayload(a) });
            return { success: true, autoReplyId: a.autoReplyId, data: res ?? null };
        },
    },
    delete: {
        needs: ["autoReplyId"],
        guard: (a) => ({ key: "autoReply.delete", target: { autoReplyId: a.autoReplyId } }),
        async run(a, { api }) {
            await api.deleteAutoReply(Number(a.autoReplyId));
            return { success: true, autoReplyId: a.autoReplyId };
        },
    },
};

/** zalo_auto_reply's metadata. */
export const AUTO_REPLY_META = {
    title: "Manage Zalo Auto-Replies",
    description:
        "This account's auto-reply rules. Actions: list (read-only), create (content; optional enabled, startTime, endTime, scope, userIds), update (the same, with autoReplyId), delete (guarded). A rule with no window runs for a year from now.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(AUTO_REPLY_ACTIONS)).describe("Auto-reply operation"),
            autoReplyId: z.string().min(1).optional().describe("Rule id from list (update, delete)"),
            content: z.string().min(1).max(2000).optional().describe("Reply text (create, update)"),
            enabled: z.boolean().optional().describe("Rule on (default true)"),
            startTime: z.number().int().min(0).optional().describe("Start, epoch ms (default now)"),
            endTime: z.number().int().min(0).optional().describe("End, epoch ms (default a year later)"),
            scope: z.enum(Object.keys(AUTO_REPLY_SCOPES)).optional().describe("all (default), friends or strangers"),
            userIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Only these users"),
            confirm: confirmInput("'delete'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'delete'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

// --- zalo_quick_message ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const QUICK_MESSAGE_ACTIONS = {
    list: {
        async run(_a, { api }) {
            return { data: (await api.getQuickMessageList()) ?? null };
        },
    },
    add: {
        needs: ["keyword", "title"],
        async run(a, { api }) {
            const res = await api.addQuickMessage({ keyword: a.keyword, title: a.title });
            return { success: true, keyword: a.keyword, data: res ?? null };
        },
    },
    update: {
        needs: ["quickMessageId", "keyword", "title"],
        async run(a, { api }) {
            await api.updateQuickMessage({ keyword: a.keyword, title: a.title }, Number(a.quickMessageId));
            return { success: true, quickMessageId: a.quickMessageId, keyword: a.keyword };
        },
    },
    remove: {
        needs: ["quickMessageIds"],
        guard: (a) => ({ key: "quickMsg.remove", target: { quickMessageIds: a.quickMessageIds } }),
        async run(a, { api }) {
            await api.removeQuickMessage(a.quickMessageIds.map(Number));
            return { success: true, quickMessageIds: a.quickMessageIds };
        },
    },
    // The same reply as `quick-msg enable|disable` (src/core/profile-settings.js).
    enable: {
        async run(_a, { api }) {
            return setQuickMessageStatus(api, true);
        },
    },
    disable: {
        async run(_a, { api }) {
            return setQuickMessageStatus(api, false);
        },
    },
};

/** zalo_quick_message's metadata. */
export const QUICK_MESSAGE_META = {
    title: "Manage Zalo Quick Messages",
    description:
        "This account's quick messages (texts inserted on `/keyword`). Actions: list (read-only), add and update (keyword, title; update needs quickMessageId), remove (quickMessageIds; guarded), enable and disable (the feature).",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(QUICK_MESSAGE_ACTIONS)).describe("Quick-message operation"),
            quickMessageId: z.string().min(1).optional().describe("Id from list (update)"),
            quickMessageIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Ids from list (remove)"),
            keyword: z.string().min(1).max(50).optional().describe("Shortcut after / (add, update)"),
            title: z.string().min(1).max(2000).optional().describe("The saved text (add, update)"),
            confirm: confirmInput("'remove'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'remove'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

// --- zalo_catalog ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const CATALOG_ACTIONS = {
    list: {
        async run(a, { api }) {
            if (a.limit !== undefined || a.page !== undefined) {
                return { data: (await api.getCatalogList({ limit: a.limit ?? 20, page: a.page ?? 0 })) ?? null };
            }
            // No page asked: every catalog, page by page (src/core/list-all.js).
            const { paging, ...data } = await allCatalogs(api);
            return { data: Object.keys(data).length ? data : null, ...(paging.note && { note: paging.note }) };
        },
    },
    create: {
        needs: ["name"],
        async run(a, { api }) {
            return { success: true, name: a.name, data: (await api.createCatalog(a.name)) ?? null };
        },
    },
    rename: {
        needs: ["catalogId", "name"],
        async run(a, { api }) {
            await api.updateCatalog({ catalogId: a.catalogId, catalogName: a.name });
            return { success: true, catalogId: a.catalogId, name: a.name };
        },
    },
    delete: {
        needs: ["catalogId"],
        guard: (a) => ({ key: "catalog.delete", target: { catalogId: a.catalogId } }),
        async run(a, { api }) {
            await api.deleteCatalog(a.catalogId);
            return { success: true, catalogId: a.catalogId };
        },
    },
    products: {
        needs: ["catalogId"],
        async run(a, { api }) {
            if (a.limit === undefined && a.page === undefined) {
                // No page asked: every product, page by page (src/core/list-all.js).
                const { paging, ...data } = await allProducts(api, a.catalogId);
                return {
                    catalogId: a.catalogId,
                    data: Object.keys(data).length ? data : null,
                    ...(paging.note && { note: paging.note }),
                };
            }
            const res = await api.getProductCatalogList({
                catalogId: a.catalogId,
                limit: a.limit ?? 100,
                page: a.page ?? 0,
            });
            return { catalogId: a.catalogId, data: res ?? null };
        },
    },
    product: {
        needs: ["productId"],
        async run(a, { api }) {
            return { productId: a.productId, data: (await api.getProductInfo(a.productId)) ?? null };
        },
    },
    add_product: {
        needs: ["catalogId", "name", "price", "description"],
        async run(a, { api }) {
            const payload = { catalogId: a.catalogId, productName: a.name, price: a.price, description: a.description };
            if (a.photoUrls) payload.product_photos = a.photoUrls;
            return { success: true, catalogId: a.catalogId, data: (await api.createProductCatalog(payload)) ?? null };
        },
    },
    update_product: {
        needs: ["catalogId", "productId", "name", "price", "description"],
        async run(a, { api }) {
            const payload = {
                catalogId: a.catalogId,
                productId: a.productId,
                productName: a.name,
                price: a.price,
                description: a.description,
                createTime: Date.now(),
            };
            if (a.photoUrls) payload.product_photos = a.photoUrls;
            await api.updateProductCatalog(payload);
            return { success: true, catalogId: a.catalogId, productId: a.productId };
        },
    },
    delete_product: {
        needs: ["catalogId", "productIds"],
        guard: (a) => ({ key: "catalog.deleteProduct", target: { catalogId: a.catalogId, productIds: a.productIds } }),
        async run(a, { api }) {
            await api.deleteProductCatalog({ catalogId: a.catalogId, productIds: a.productIds });
            return { success: true, catalogId: a.catalogId, productIds: a.productIds };
        },
    },
    upload_photo: {
        check: singleFileCheck,
        async run(a, ctx) {
            const res = await withSingleFile(a, ctx, (path) => ctx.api.uploadProductPhoto({ file: path }));
            return { success: true, data: res ?? null };
        },
    },
    register: {
        needs: ["enabled"],
        async run(a, { api }) {
            await api.registerCatalog(a.enabled);
            return { success: true, enabled: a.enabled };
        },
    },
};

/** zalo_catalog's metadata. */
export const CATALOG_META = {
    title: "Manage the Zalo Shop Catalog",
    description:
        "Zalo Shop catalogs and products. Read-only: list, products, product. Changing: create, rename, add_product, update_product, upload_photo (returns a URL for photoUrls), register. Guarded: delete (with its products), delete_product.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(CATALOG_ACTIONS)).describe("Catalog operation"),
            catalogId: z.string().min(1).optional().describe("Catalog id from list"),
            productId: z.string().min(1).optional().describe("Product id (product, update_product)"),
            productIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Product ids (delete_product)"),
            name: z.string().min(1).max(200).optional().describe("Catalog or product name"),
            price: z.string().min(1).max(30).optional().describe("Price as Zalo shows it, e.g. '150000'"),
            description: z.string().max(5000).optional().describe("Product description"),
            photoUrls: z
                .array(z.string().url())
                .min(1)
                .max(5)
                .optional()
                .describe("Up to 5 photo URLs from upload_photo"),
            filePath: z.string().min(1).optional().describe("upload_photo: local image path (local callers only)"),
            file: fileInput("'upload_photo'"),
            enabled: z.boolean().optional().describe("register: on (true) or off"),
            limit: z.number().int().min(1).max(200).optional().describe("Page size (list 20, products 100)"),
            page: z.number().int().min(0).optional().describe("This page only, from 0"),
            confirm: confirmInput("'delete' and 'delete_product'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'delete' and 'delete_product'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

// --- zalo_bank ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const BANK_ACTIONS = {
    banks: {
        async run(a, { api }) {
            const banks = filterBanks((await api.getListBank())?.banks, a.query).map((b) => ({
                bin: b.bin ?? null,
                shortName: b.short_name ?? null,
                name: b.name ?? null,
            }));
            return { count: banks.length, banks };
        },
    },
    accounts: {
        async run(a, { api }) {
            // No page asked: every saved account, page by page (src/core/list-all.js).
            const res =
                a.page === undefined && a.limit === undefined
                    ? await allBankAccounts(api)
                    : await api.getListBankAccount(a.page ?? 0, a.limit ?? 20);
            const accounts = (res?.myBanks ?? []).map(savedAccount);
            return {
                count: accounts.length,
                total: res?.total ?? accounts.length,
                hasMore: Boolean(res?.hasMore),
                accounts,
                ...(res?.paging?.note && { note: res.paging.note }),
            };
        },
    },
    add: {
        needs: ["bank", "accountNumber", "holderName"],
        prepare: bankBin,
        async run(a, { api }) {
            const { bin } = a;
            await api.createBankAccount({ binBank: bin, numAccBank: a.accountNumber, nameAccBank: a.holderName });
            return { success: true, bank: bankName(bin), accountNumber: a.accountNumber };
        },
    },
    update: {
        needs: ["bankAccountId", "bank", "accountNumber", "holderName"],
        prepare: bankBin,
        async run(a, { api }) {
            await api.updateBankAccount({
                accountId: Number(a.bankAccountId),
                binBank: a.bin,
                numAccBank: a.accountNumber,
                nameAccBank: a.holderName,
            });
            return { success: true, bankAccountId: a.bankAccountId };
        },
    },
    remove: {
        needs: ["bankAccountId"],
        guard: (a) => ({ key: "bank.remove", target: { bankAccountId: a.bankAccountId } }),
        async run(a, { api }) {
            // Zalo wants to know whether it is the default account, and only the list knows (as `bank remove`).
            const found = await findBankAccount(api, Number(a.bankAccountId));
            if (!found) throw new Error(`No saved bank account with id ${a.bankAccountId}; 'accounts' lists them.`);
            await api.deleteBankAccount({ accountId: Number(a.bankAccountId), isDefault: Boolean(found.default) });
            return { success: true, bankAccountId: a.bankAccountId };
        },
    },
};

/** zalo_bank's metadata. */
export const BANK_META = {
    title: "Manage Saved Zalo Bank Accounts",
    description:
        "Banks Zalo supports and bank accounts saved on this account. Read-only: banks (`query` filters), accounts. Changing: add, update (bankAccountId). Guarded: remove. To send a bank card or VietQR image use zalo_send_message.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(BANK_ACTIONS)).describe("Bank operation"),
            query: z.string().min(1).optional().describe("banks: part of a name, short name or BIN"),
            bankAccountId: z.string().min(1).optional().describe("Saved account id (update, remove)"),
            bank: z.string().min(1).optional().describe("Bank short name (vcb, ocb, bidv) or BIN"),
            accountNumber: z.string().min(1).max(40).optional().describe("Bank account number"),
            holderName: z.string().min(1).max(100).optional().describe("Account holder's name"),
            page: z.number().int().min(0).optional().describe("accounts: this page only, from 0"),
            limit: z.number().int().min(1).max(100).optional().describe("accounts: page size (20)"),
            confirm: confirmInput("'remove'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'remove'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};
