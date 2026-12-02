/**
 * The check of the live policy's `routing.assistant` (`{url}`): where the agents' calls of the account's assistant
 * features go (src/mcp/assistant-tools.js). Imports nothing of the engine, so the policy schema can use it.
 */

const URL_MAX = 2048;

/**
 * Check `routing.assistant`.
 *
 * @param {unknown} value
 * @returns {{value: {url: string}}|{error: string}}
 */
export function checkAssistant(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "is not an object {url}" };
    const extra = Object.keys(value).filter((k) => k !== "url");
    if (extra.length) return { error: `has an unknown field "${extra[0]}"` };
    const url = typeof value.url === "string" ? value.url.trim() : "";
    if (!url || url.length > URL_MAX) return { error: `url is not an address of 1-${URL_MAX} characters` };
    let u;
    try {
        u = new URL(url);
    } catch {
        return { error: "url is not an address" };
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "url is not an http(s) address" };
    if (u.username || u.password) return { error: "url carries a login; the request is signed instead" };
    return { value: { url } };
}
