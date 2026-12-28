/**
 * The account's business tools as MCP actions: auto-replies (`zalo_auto_reply`), quick messages
 * (`zalo_quick_message`), the Zalo Shop catalog (`zalo_catalog`) and saved bank accounts (`zalo_bank`). Each action
 * makes the call its CLI command makes (`auto-reply`, `quick-msg`, `catalog`, `bank`).
 */

import { z } from "zod";
import {
    AUTO_REPLY_SCOPES,
    createAutoReplyRule,
    describeAutoReplies,
    updateAutoReplyRule,
} from "../core/auto-reply.js";
import {
    addProduct,
    addQuickMessage,
    createCatalog,
    editProduct,
    editQuickMessage,
    renameCatalog,
} from "../core/business-edits.js";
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
/** A bank's own picture, as Zalo's list of banks gives it. */
const logoOf = (b) => (/^https:\/\//i.test(String(b?.logo ?? "")) ? b.logo : null);

/** The bank list changes rarely: asked again after a day. */
const LOGOS_KEPT_MS = 24 * 60 * 60 * 1000;
let logoBook = { until: 0, byBin: new Map() };

/** BIN -> the bank's picture; what is known, or nothing, when Zalo's list cannot be read. */
async function bankLogos(api) {
    if (Date.now() < logoBook.until) return logoBook.byBin;
    try {
        const banks = (await api.getListBank())?.banks ?? [];
        const byBin = new Map(banks.map((b) => [String(b.bin), logoOf(b)]));
        if (byBin.size) logoBook = { until: Date.now() + LOGOS_KEPT_MS, byBin };
    } catch (e) {
        console.error(`[mcp-tools] bank logos not read: ${e.message}`);
    }
    return logoBook.byBin;
}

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

// --- zalo_auto_reply ---

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const AUTO_REPLY_ACTIONS = {
    list: {
        async run(_a, { api }) {
            return { data: describeAutoReplies(await api.getAutoReplyList()) ?? null };
        },
    },
    create: {
        needs: ["content"],
        async run(a, { api }) {
            const res = await createAutoReplyRule(api, a);
            return { success: true, data: res ?? null };
        },
    },
    update: {
        needs: ["autoReplyId"],
        async run(a, { api }) {
            const res = await updateAutoReplyRule(api, a.autoReplyId, a);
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
        "This account's auto-reply rules. list (read-only), create (content), update (autoReplyId and what changes), delete (guarded).",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(AUTO_REPLY_ACTIONS)).describe("Rule operation"),
            autoReplyId: z.string().min(1).optional().describe("Rule id from list"),
            content: z.string().min(1).max(2000).optional().describe("Reply text"),
            enabled: z.boolean().optional().describe("New rule: true"),
            startTime: z.number().int().min(0).optional().describe("Epoch ms (new rule: now)"),
            endTime: z.number().int().min(0).optional().describe("Epoch ms (new rule: a year later)"),
            scope: z
                .enum(Object.keys(AUTO_REPLY_SCOPES))
                .optional()
                .describe("Who it answers (new rule: all); friends_*: with userIds"),
            userIds: z
                .array(z.string().min(1))
                .min(1)
                .optional()
                .describe("For friends_include or friends_except (max 50)"),
            confirm: confirmInput("'delete'"),
            ticket: ticketInput(),
            dryRun: dryRunInput("'delete'"),
        })
        .strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

// --- zalo_quick_message ---

/** Whether the action was given a picture. */
const hasPhoto = (a) => a.file !== undefined || a.filePath !== undefined;
/** A picture is not needed; both forms of one are refused. */
const photoCheck = (a) => (hasPhoto(a) ? singleFileCheck(a) : undefined);
/** Run `fn` with the picture's path, or with none. */
const withPhoto = (a, ctx, fn) => (hasPhoto(a) ? withSingleFile(a, ctx, fn) : fn(undefined));

/** The action table; see src/mcp/action-tool.js for what a row holds. */
export const QUICK_MESSAGE_ACTIONS = {
    list: {
        async run(_a, { api }) {
            return { data: (await api.getQuickMessageList()) ?? null };
        },
    },
    add: {
        needs: ["keyword", "title"],
        check: photoCheck,
        async run(a, ctx) {
            const { keyword, title } = a;
            const res = await withPhoto(a, ctx, (media) =>
                addQuickMessage(ctx.api, { keyword, title, ...(media && { media }) }),
            );
            return { success: true, keyword, data: res ?? null };
        },
    },
    update: {
        needs: ["quickMessageId"],
        check: photoCheck,
        async run(a, ctx) {
            const { quickMessageId, keyword, title, removePhoto } = a;
            await withPhoto(a, ctx, (media) =>
                editQuickMessage(ctx.api, quickMessageId, { keyword, title, removePhoto, media }),
            );
            return { success: true, quickMessageId, ...(keyword !== undefined && { keyword }) };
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
        "This account's quick messages (texts inserted on `/keyword`). list (read-only), add (keyword, title), update (quickMessageId and what changes), remove (quickMessageIds; guarded), enable and disable (the feature).",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(QUICK_MESSAGE_ACTIONS)).describe("List operation"),
            quickMessageId: z.string().min(1).optional().describe("Id from list"),
            quickMessageIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Ids from list (remove)"),
            keyword: z.string().min(1).optional().describe("Shortcut after / (max 20)"),
            title: z.string().min(1).optional().describe("The text (max 2800)"),
            filePath: z.string().min(1).optional().describe("Picture path (local callers only)"),
            file: fileInput("'add', 'update'"),
            removePhoto: z.boolean().optional().describe("update: take its picture away"),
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
            return { success: true, name: a.name, data: (await createCatalog(api, a.name)) ?? null };
        },
    },
    rename: {
        needs: ["catalogId", "name"],
        async run(a, { api }) {
            await renameCatalog(api, a.catalogId, a.name);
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
            return { success: true, catalogId: a.catalogId, data: (await addProduct(api, payload)) ?? null };
        },
    },
    update_product: {
        needs: ["catalogId", "productId"],
        async run(a, { api }) {
            await editProduct(api, a);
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
        "Zalo Shop catalogs and products. Read-only: list, products, product. Changing: create, rename, add_product, update_product (only what changes), upload_photo (returns a URL for photoUrls), register. Guarded: delete (with its products), delete_product.",
    inputSchema: z
        .object({
            action: z.enum(Object.keys(CATALOG_ACTIONS)).describe("Shop operation"),
            catalogId: z.string().min(1).optional().describe("Catalog id from list"),
            productId: z.string().min(1).optional().describe("Product id (product, update_product)"),
            productIds: z.array(z.string().min(1)).min(1).max(100).optional().describe("Product ids (delete_product)"),
            name: z.string().min(1).optional().describe("Catalog (max 36) or product name (120)"),
            price: z.string().min(1).max(30).optional().describe("As shown, e.g. '150000'; 12 digits"),
            description: z.string().optional().describe("Of the product (max 3000)"),
            photoUrls: z
                .array(z.string().url())
                .max(5)
                .optional()
                .describe("Up to 5 photo URLs from upload_photo; [] removes them"),
            filePath: z.string().min(1).optional().describe("upload_photo: image path (local callers only)"),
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
                logo: logoOf(b),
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
            const saved = res?.myBanks ?? [];
            const logos = saved.length ? await bankLogos(api) : new Map();
            const accounts = saved.map((b) => ({ ...savedAccount(b), logo: logos.get(String(b.bin)) ?? null }));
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
