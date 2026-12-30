/**
 * The first web address in a text, for the list of links of a conversation: Zalo lists there every text and caption that
 * holds one, with or without `https://`.
 */

/** Endings of an address written without `http` or `www.`; any other word with a dot in it is not taken for one. */
const ENDINGS =
    "com|net|org|vn|edu|gov|info|biz|io|me|co|app|dev|ai|xyz|top|shop|store|online|site|tech|link|live|news|club|blog|" +
    "cloud|asia|tv|cc|gg|ly|be|to|gl|us|uk|eu|sg|jp|kr|cn|tw|hk|th|my|id|ph|in|au|ca|de|fr|nl|ru|mobi|pro|page|world";
const URL_RE = new RegExp(
    `(?:https?://|www\\.)[^\\s<>"']+|(?<![\\w@.-])(?:[a-z0-9-]+\\.)+(?:${ENDINGS})(?![\\w-])(?:[/?#:][^\\s<>"']*)?`,
    "gi",
);
/** What closes a sentence, not an address. */
const TAIL = /[.,;:!?)\]}'"…]+$/;

/** Every web address in a text: where it is, and the address with `https://` in front when the text has no scheme. */
function* addresses(text) {
    for (const m of text.matchAll(URL_RE)) {
        // The host of an e-mail address is not a link.
        if (text[m.index - 1] === "@") continue;
        const found = m[0].replace(TAIL, "");
        const url = /^https?:\/\//i.test(found) ? found : `https://${found}`;
        try {
            const { hostname, username } = new URL(url);
            if (hostname.includes(".") && !username) yield { start: m.index, len: found.length, url };
        } catch {
            /* not an address */
        }
    }
}

/**
 * @param {unknown} text
 * @returns {string|null} the address, with `https://` in front when the text has no scheme; null when there is none
 */
export function firstUrl(text) {
    if (typeof text !== "string" || text.length < 4) return null;
    return addresses(text).next().value?.url ?? null;
}

/**
 * Where the web addresses of a text are.
 *
 * @param {string} text
 * @returns {Array<{start: number, len: number}>}
 */
export const urlRanges = (text) => [...addresses(text)].map(({ start, len }) => ({ start, len }));
