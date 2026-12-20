/**
 * The protocol version Zalo's own web client announces now, read from its public chat page.
 *
 * Zalo raises its version every few weeks; an engine that announces an old one is behind until someone edits
 * `DEFAULT_API_VERSION`. As Zalo's web client knows its own version from its bundle, this reads the same number from
 * the page's scripts: the app shell, then its config script (`default-embed-render.<hash>.js` first, the others after),
 * the first `apiVersion:<n>` found. Cookie-less GETs of public files only; no session, nothing sent about the account.
 *
 * Protocol layer: the fetch is injected (the app's proxy-aware one, or the global `fetch`); nothing is written here.
 */

/** Zalo's chat page. */
export const WEB_ORIGIN = "https://chat.zalo.me";

/** The lowest and highest version accepted from a page (anything outside is a parse mistake, not a version). */
export const VERSION_RANGE = Object.freeze([600, 4999]);

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36";

/**
 * The script URLs of the chat page that may carry the version, the config script first.
 *
 * @param {string} html - the chat page
 * @returns {string[]}
 */
export function scriptUrls(html) {
    const out = [];
    const re = /<script[^>]+src=["']([^"']+\.js)["']/g;
    let m;
    while ((m = re.exec(String(html ?? ""))) !== null) {
        try {
            const u = new URL(m[1], `${WEB_ORIGIN}/`);
            if (u.protocol === "https:" && /(^|\.)zalo\.me$|(^|\.)zadn\.vn$|^zalo-chat-static\./.test(u.hostname))
                out.push(u.href);
        } catch {
            // not a URL: skipped
        }
    }
    const config = (u) => /\/default-embed-render\.[0-9a-f]+\.js$/.test(u);
    return [...out.filter(config), ...out.filter((u) => !config(u))];
}

/**
 * The version a script or page announces (`apiVersion:699`, `apiVersion: 699` or `"apiVersion":699`), or null.
 *
 * @param {string} text
 * @returns {number|null}
 */
export function parseApiVersion(text) {
    const m = /["']?apiVersion["']?\s*:\s*(\d{3,4})\b/.exec(String(text ?? ""));
    if (!m) return null;
    const n = Number(m[1]);
    return n >= VERSION_RANGE[0] && n <= VERSION_RANGE[1] ? n : null;
}

/**
 * Read the version Zalo's web client announces now.
 *
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetch] - default: the global fetch
 * @param {number} [opts.timeoutMs=8000] - for each request
 * @param {number} [opts.maxScripts=6] - scripts read at most
 * @returns {Promise<{apiVersion: number, source: string}|null>} null when no version was found or a request failed
 */
export async function detectWebApiVersion({
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
    maxScripts = 6,
} = {}) {
    const get = async (url, accept) => {
        try {
            const r = await fetchImpl(url, {
                headers: { "User-Agent": UA, Accept: accept },
                signal: AbortSignal.timeout(timeoutMs),
            });
            return r.ok ? await r.text() : null;
        } catch {
            return null;
        }
    };
    const html = await get(`${WEB_ORIGIN}/`, "text/html");
    if (!html) return null;
    const inPage = parseApiVersion(html);
    if (inPage) return { apiVersion: inPage, source: `${WEB_ORIGIN}/` };
    for (const url of scriptUrls(html).slice(0, maxScripts)) {
        const v = parseApiVersion(await get(url, "*/*"));
        if (v) return { apiVersion: v, source: new URL(url).pathname.split("/").pop() };
    }
    return null;
}
