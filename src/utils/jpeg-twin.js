/** The JPEG and the JPEG XL address of one picture: its own file, so that a reader of urls loads nothing else. */

/**
 * The JPEG copy Zalo serves of a JPEG XL picture, for a reader that cannot decode JPEG XL: `…/jxl/…/x.jxl?jxlstatus=1`
 * is also served as `…/jpg/…/x.jpg`. Null for any other URL, and for an end-to-end encrypted session's URL (its
 * picture has no plain twin).
 *
 * @param {unknown} url
 * @returns {string|null}
 */
export function jpegTwinUrl(url) {
    if (typeof url !== "string" || !/^https?:\/\/[^?#]*\/jxl\/[^?#]*\.jxl(?:[?#]|$)/i.test(url)) return null;
    let u;
    try {
        u = new URL(url);
    } catch {
        return null;
    }
    if (u.searchParams.has("e2esession")) return null;
    u.searchParams.delete("jxlstatus");
    u.pathname = u.pathname.replace(/\/jxl\//i, "/jpg/").replace(/\.jxl$/i, ".jpg");
    return u.href;
}

/**
 * The other way round: the JPEG XL form of a picture's JPEG address, for a message that says it has one
 * (`convertible: "jxl"`). Null for any other URL.
 *
 * @param {unknown} url
 * @returns {string|null}
 */
export function jxlTwinUrl(url) {
    if (typeof url !== "string" || !/^https?:\/\/[^?#]*\/jpg\/[^?#]*\.jpg(?:[?#]|$)/i.test(url)) return null;
    let u;
    try {
        u = new URL(url);
    } catch {
        return null;
    }
    if (u.searchParams.has("e2esession")) return null;
    u.pathname = u.pathname.replace(/\/jpg\//i, "/jxl/").replace(/\.jpg$/i, ".jxl");
    u.searchParams.set("jxlstatus", "1");
    return u.href;
}
