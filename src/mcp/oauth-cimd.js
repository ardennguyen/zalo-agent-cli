/**
 * OAuth client ID metadata documents (CIMD, the MCP authorization spec's successor to dynamic client registration): a
 * client names itself with an https URL as its `client_id`, and the authorization server reads the client's metadata
 * (its name and redirect URIs) from that URL instead of the client registering first. Used by src/mcp/mcp-oauth.js in
 * the `automatic` mode, beside `/register` (kept for the clients that still register).
 *
 * The server fetches a URL a stranger names, so the fetch is fenced: https only, on the default port or one given,
 * never to a loopback, private, link-local or otherwise non-public address (each address the name resolves to is
 * checked), no redirects, at most {@link CIMD_MAX_BYTES}, within {@link CIMD_TIMEOUT_MS}. The document must name the
 * same URL as its `client_id`, list https (or loopback http) redirect URIs, and be a public client (no secret).
 * The owner still approves every sign-in, with PKCE: a metadata document grants nothing by itself.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** The largest metadata document read. */
export const CIMD_MAX_BYTES = 16 * 1024;
/** How long one fetch may take. */
export const CIMD_TIMEOUT_MS = 5_000;
/** How long a fetched document is used before it is read again (its Cache-Control max-age wins, up to a day). */
export const CIMD_DEFAULT_TTL_MS = 3600_000;
const CIMD_MAX_TTL_MS = 24 * 3600_000;

/**
 * Whether a client_id is a metadata document URL: https, a host, a path other than `/`, no fragment, no credentials.
 *
 * @param {unknown} id
 * @returns {boolean}
 */
export function isClientIdUrl(id) {
    if (typeof id !== "string" || id.length > 2048 || !id.startsWith("https://")) return false;
    try {
        const u = new URL(id);
        return (
            u.protocol === "https:" &&
            Boolean(u.hostname) &&
            u.pathname !== "/" &&
            !u.hash &&
            !u.username &&
            !u.password &&
            !id.includes("#")
        );
    } catch {
        return false;
    }
}

/**
 * Whether an IP address is one the server must never fetch from (not a public unicast address).
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isNonPublicIp(ip) {
    const v = isIP(ip);
    if (v === 4) {
        const [a, b] = ip.split(".").map(Number);
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 192 && b === 0) ||
            (a === 198 && (b === 18 || b === 19)) ||
            a >= 224
        );
    }
    if (v === 6) {
        const x = ip.toLowerCase();
        if (x === "::" || x === "::1") return true;
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
        if (mapped) return isNonPublicIp(mapped[1]);
        return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x) || x.startsWith("64:ff9b:") || x.startsWith("2001:db8:");
    }
    return true;
}

/** The Cache-Control max-age of a response, in ms, or null. */
function maxAgeMs(cacheControl) {
    const m = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(String(cacheControl ?? ""));
    return m ? Number(m[1]) * 1000 : null;
}

/** A redirect URI a metadata document may list: https, or http on a loopback host (a native app). */
function redirectUriOk(uri) {
    try {
        const u = new URL(uri);
        if (u.hash) return false;
        if (u.protocol === "https:") return true;
        return u.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);
    } catch {
        return false;
    }
}

/**
 * Check a fetched metadata document and turn it into the client record the OAuth store keeps.
 *
 * @param {string} url - the client_id
 * @param {object} doc - the parsed document
 * @param {{now: number, ttlMs: number}} o
 * @returns {{client: object}|{error: string}}
 */
export function clientFromMetadata(url, doc, { now, ttlMs }) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { error: "the document is not a JSON object" };
    if (doc.client_id !== url) return { error: "the document's client_id is not its own URL" };
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === "string"))
        return { error: "redirect_uris must list 1 to 10 URIs" };
    if (!uris.every(redirectUriOk)) return { error: "every redirect URI must be https (or http on a loopback host)" };
    const method = doc.token_endpoint_auth_method ?? "none";
    if (method !== "none") return { error: "only public clients (token_endpoint_auth_method none) are accepted" };
    if (doc.client_secret !== undefined) return { error: "a metadata document carries no secret" };
    const grants = doc.grant_types ?? ["authorization_code"];
    if (!Array.isArray(grants) || grants.some((g) => !["authorization_code", "refresh_token"].includes(g)))
        return { error: "grant_types: authorization_code, refresh_token" };
    const name = typeof doc.client_name === "string" ? doc.client_name.slice(0, 80) : "";
    return {
        client: {
            clientId: url,
            name,
            authMethod: "none",
            redirectUris: uris,
            secretHash: null,
            source: "cimd",
            metadataExpiresAt: now + Math.min(Math.max(ttlMs, 60_000), CIMD_MAX_TTL_MS),
        },
    };
}

/**
 * Fetch and check a client's metadata document.
 *
 * @param {string} url - the client_id
 * @param {{fetchImpl?: typeof fetch, lookup?: Function, now?: () => number}} [o] - stand-ins for tests
 * @returns {Promise<{client: object}|{error: string}>}
 */
export async function fetchClientMetadata(url, { fetchImpl = fetch, lookup = dnsLookup, now = () => Date.now() } = {}) {
    if (!isClientIdUrl(url)) return { error: "client_id is not a metadata document URL" };
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    try {
        const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
        if (!addrs.length || addrs.some((a) => isNonPublicIp(a.address)))
            return { error: "the client_id's host is not a public address" };
    } catch {
        return { error: "the client_id's host could not be resolved" };
    }
    let res;
    try {
        res = await fetchImpl(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
            headers: { accept: "application/json" },
        });
    } catch (e) {
        return {
            error: `the metadata document could not be fetched (${e?.name === "TimeoutError" ? "timeout" : "network"})`,
        };
    }
    if (res.status !== 200) return { error: `the metadata document answered HTTP ${res.status}` };
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) return { error: "the metadata document is too large" };
    let text = "";
    try {
        const reader = res.body?.getReader?.();
        if (reader) {
            const chunks = [];
            let size = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > CIMD_MAX_BYTES) {
                    reader.cancel().catch(() => null);
                    return { error: "the metadata document is too large" };
                }
                chunks.push(value);
            }
            text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
        } else {
            text = await res.text();
            if (Buffer.byteLength(text) > CIMD_MAX_BYTES) return { error: "the metadata document is too large" };
        }
    } catch {
        return { error: "the metadata document could not be read" };
    }
    let doc;
    try {
        doc = JSON.parse(text);
    } catch {
        return { error: "the metadata document is not JSON" };
    }
    const ttlMs = maxAgeMs(res.headers.get("cache-control")) ?? CIMD_DEFAULT_TTL_MS;
    return clientFromMetadata(url, doc, { now: now(), ttlMs });
}
