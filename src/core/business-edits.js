/**
 * Changes to a quick message, a product and a catalog that keep what the caller did not name.
 *
 * Zalo's update calls replace the whole item: a field left out is a field cleared. Zalo sends back what it already has,
 * and so do these: they read the item first, put the changes over it, and change nothing when it cannot be read. Shared
 * by `quick-msg` and `catalog` and by `zalo_quick_message` and `zalo_catalog`.
 */
import { assertWithin } from "./account-limits.js";
import { allCatalogs } from "./list-all.js";

const ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'", "#x2f": "/", "#47": "/", amp: "&" };

/**
 * Text as it was typed: Zalo returns a product's name, price and description HTML-escaped, and takes them plain.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function unescapeHtml(text) {
    return String(text ?? "").replace(
        /&(lt|gt|quot|apos|#39|#x27|#x2f|#47|amp);/gi,
        (_m, name) => ENTITIES[name.toLowerCase()],
    );
}

/**
 * Save a new quick message.
 *
 * @param {object} api - logged-in session
 * @param {{keyword: string, title: string, media?: string|object}} item
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} before anything is sent, when the shortcut or the text is too long
 */
export async function addQuickMessage(api, item) {
    assertWithin(api, { quickKeyword: item.keyword, quickText: item.title });
    return api.addQuickMessage(item);
}

/**
 * Create a catalog.
 *
 * @param {object} api - logged-in session
 * @param {string} name
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} before anything is sent, when the name is too long
 */
export async function createCatalog(api, name) {
    assertWithin(api, { catalogName: name });
    return api.createCatalog(name);
}

/**
 * Add a product to a catalog.
 *
 * @param {object} api - logged-in session
 * @param {{catalogId: string, productName: string, price: string, description: string, product_photos?: string[]}} item
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} before anything is sent, when a field is too long
 */
export async function addProduct(api, item) {
    assertWithin(api, { productName: item.productName, priceDigits: item.price, description: item.description });
    return api.createProductCatalog(item);
}

/** Read what an update would replace; a failure says that nothing was changed. */
async function readFirst(what, read) {
    try {
        return await read();
    } catch (e) {
        throw new Error(`${what} could not be read first, so nothing was changed: ${e.message}`, { cause: e });
    }
}

/**
 * Change a quick message, keeping its picture, and its shortcut or text when not given.
 *
 * @param {object} api - logged-in session
 * @param {string|number} id
 * @param {{keyword?: string, title?: string, removePhoto?: boolean, media?: string|object}} change - `media`: a new
 *   picture in place of the old one
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} when nothing is given, the item cannot be read, or nothing would be left of it
 */
export async function editQuickMessage(api, id, change) {
    if (change.keyword === undefined && change.title === undefined && !change.removePhoto && !change.media) {
        throw new Error("Nothing to change: give the keyword, the text, a photo or the photo's removal.");
    }
    if (change.media && change.removePhoto) throw new Error("Give a new photo or its removal, not both.");
    assertWithin(api, { quickKeyword: change.keyword, quickText: change.title });
    const list = (await readFirst("The quick message", () => api.getQuickMessageList()))?.items;
    if (!Array.isArray(list)) throw new Error("The quick message could not be read first, so nothing was changed.");
    const item = list.find((q) => String(q?.id) === String(id));
    if (!item) throw new Error(`No quick message with id ${id}; the list shows them.`);
    const media = !change.removePhoto && item.media?.items?.length ? item.media : undefined;
    const title = change.title ?? item.message?.title ?? "";
    if (!title.trim() && !media && !change.media) throw new Error("A quick message needs a text or a picture.");
    return api.updateQuickMessage(
        {
            keyword: change.keyword ?? item.keyword,
            title,
            ...(change.media ? { media: change.media } : media && { mediaBlock: media, type: item.type }),
        },
        Number(id),
    );
}

/**
 * Change a product, keeping its creation time, and every field not given: the pictures too.
 *
 * @param {object} api - logged-in session
 * @param {{catalogId: string, productId: string, name?: string, price?: string, description?: string,
 *   photoUrls?: string[]}} change - an empty `photoUrls` takes the pictures away
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} when nothing is given, or the product cannot be read
 */
export async function editProduct(api, change) {
    const { catalogId, productId, name, price, description, photoUrls } = change;
    if ([name, price, description, photoUrls].every((v) => v === undefined)) {
        throw new Error("Nothing to change: give a name, a price, a description or photos.");
    }
    assertWithin(api, { productName: name, priceDigits: price, description });
    const now = await readFirst("The product", () => api.getProductInfo(productId));
    if (String(now?.product_id ?? "") !== String(productId)) {
        throw new Error("The product could not be read first, so nothing was changed.");
    }
    if (photoUrls === undefined && now.product_photos !== null && !Array.isArray(now.product_photos)) {
        throw new Error("Zalo's answer does not list the product's photos, so nothing was changed: give them too.");
    }
    return api.updateProductCatalog({
        catalogId,
        productId,
        productName: name ?? unescapeHtml(now.product_name),
        price: price ?? unescapeHtml(now.price),
        description: description ?? unescapeHtml(now.description),
        createTime: now.create_time,
        product_photos: photoUrls ?? now.product_photos ?? [],
    });
}

/**
 * Rename a catalog, keeping its cover.
 *
 * @param {object} api - logged-in session
 * @param {string} catalogId
 * @param {string} name
 * @returns {Promise<object>} Zalo's answer
 * @throws {Error} when the catalog cannot be read
 */
export async function renameCatalog(api, catalogId, name) {
    assertWithin(api, { catalogName: name });
    const list = (await readFirst("The catalog", () => allCatalogs(api)))?.items ?? [];
    const now = list.find((c) => String(c?.id ?? c?.catalog_id) === String(catalogId));
    if (!now) throw new Error(`No catalog with id ${catalogId}; the list shows them.`);
    return api.updateCatalog({ catalogId, catalogName: name, catalogPhoto: now.catalog_photo || "" });
}
