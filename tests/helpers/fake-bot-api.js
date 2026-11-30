/**
 * A local fake of Zalo's Bot API (https://bot.zapps.me/docs/), on a loopback port, for offline tests.
 *
 * It serves `/bot<token>/<method>` as the docs describe: the reply envelope `{ok, result, description, error_code}`,
 * 401 for a token it does not know, 404 for an unknown method, and `multipart/form-data` refused for every method but
 * sendPhoto, sendVoice and sendFile. Every request is recorded (method, token, content type, parsed fields, uploaded
 * files). `reply(method, …)` queues the next answer for a method, to play an error code or an odd reply.
 *
 * Hostile on purpose: its error descriptions repeat the token they were called with, so a test can prove the client
 * never lets one through. Point the CLI at it with ZALO_BOT_API_BASE=<base>.
 */

import { createServer } from "node:http";

/** Invented tokens and ids (no real bot). */
export const FAKE_BOT_TOKEN = "1000001:fakeTokenAbcDEF_123-xyz";
export const FAKE_BOT_TOKEN_2 = "1000002:fakeTokenSecondBot_456";
export const FAKE_BOT_ID = "fakebot0001";
export const FAKE_CHAT_ID = "fakechat000000000001";

const METHODS = new Set([
    "getMe",
    "getUpdates",
    "setWebhook",
    "deleteWebhook",
    "getWebhookInfo",
    "testWebhook",
    "sendMessage",
    "sendPhoto",
    "sendFile",
    "sendVoice",
    "sendSticker",
    "sendChatAction",
]);
const MULTIPART = new Set(["sendPhoto", "sendVoice", "sendFile"]);

/** The default `result` of each method. */
function defaultResult(method, fields, state) {
    const sent = { message_id: `fakemsg${String(state.sent++).padStart(4, "0")}`, date: 1767225600000 };
    switch (method) {
        case "getMe":
            return { id: FAKE_BOT_ID, account_name: "Bot Fake Shop", account_type: "BASIC", can_join_groups: false };
        case "getUpdates":
            return state.updates.length ? state.updates.shift() : null;
        case "setWebhook":
            state.webhook = { url: fields.url, updated_at: 1767225600000 };
            return {
                url: fields.url,
                updated_at: 1767225600000,
                verification: { ok: true, url: fields.url, outcome: "webhook.ok", hint: "Your endpoint responded." },
            };
        case "deleteWebhook":
            state.webhook = null;
            return { url: "" };
        case "getWebhookInfo":
            return state.webhook ?? { url: "", updated_at: null };
        case "testWebhook":
            return { ok: true, url: state.webhook?.url ?? "", outcome: "webhook.ok", hint: "Your endpoint responded." };
        case "sendChatAction":
            return true;
        default:
            return sent;
    }
}

/**
 * Start the fake.
 *
 * @param {{tokens?: string[]}} [opts] - the tokens it accepts (default: the two fakes)
 * @returns {Promise<{base: string, requests: object[], reply: Function, queueUpdate: Function, close: Function,
 *   reset: Function}>}
 */
export async function startFakeBotApi({ tokens = [FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2] } = {}) {
    const requests = [];
    const queued = new Map();
    const state = { sent: 1, updates: [], webhook: null };
    const valid = new Set(tokens);

    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks);
        const send = (status, body) => {
            const text = typeof body === "string" ? body : JSON.stringify(body);
            res.writeHead(status, { "content-type": typeof body === "string" ? "text/html" : "application/json" });
            res.end(text);
        };
        const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(new URL(req.url, "http://x").pathname);
        if (!m) return send(404, { ok: false, error_code: 404, description: "Not Found" });
        const token = decodeURIComponent(m[1]);
        const method = m[2];
        const type = String(req.headers["content-type"] ?? "");
        const rec = { method, token, httpMethod: req.method, contentType: type, fields: {}, files: {} };
        try {
            if (type.startsWith("multipart/form-data")) {
                const form = await new Response(raw, { headers: { "content-type": type } }).formData();
                for (const [k, v] of form.entries()) {
                    if (typeof v === "string") rec.fields[k] = v;
                    else rec.files[k] = { name: v.name, type: v.type, size: v.size };
                }
            } else if (type.startsWith("application/json") && raw.length) {
                rec.fields = JSON.parse(raw.toString("utf8"));
            }
        } catch {
            rec.unparsable = true;
        }
        requests.push(rec);

        if (!valid.has(token)) {
            return send(401, { ok: false, error_code: 401, description: `Unauthorized: token ${token} is invalid` });
        }
        if (!METHODS.has(method)) return send(404, { ok: false, error_code: 404, description: "Not Found" });
        if (type.startsWith("multipart/form-data") && !MULTIPART.has(method)) {
            return send(400, { ok: false, error_code: 400, description: "multipart is not accepted here" });
        }
        const next = queued.get(method)?.shift();
        if (next) {
            if (next.delayMs) await new Promise((r) => setTimeout(r, next.delayMs));
            const desc = next.description?.replaceAll("{token}", token);
            if (next.raw !== undefined) return send(next.status ?? 200, next.raw);
            if (next.errorCode) {
                return send(next.status ?? next.errorCode, {
                    ok: false,
                    error_code: next.errorCode,
                    description: desc ?? `error for bot${token}`,
                });
            }
            return send(next.status ?? 200, { ok: true, result: next.result });
        }
        return send(200, { ok: true, result: defaultResult(method, rec.fields, state) });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
        base: `http://127.0.0.1:${port}`,
        requests,
        /**
         * Queue the next answer for `method`: `{errorCode, status?, description?}` (an error; `{token}` in the
         * description is replaced by the token called with), `{result}`, `{raw, status}` (a body as is), `delayMs`.
         */
        reply(method, answer) {
            if (!queued.has(method)) queued.set(method, []);
            queued.get(method).push(answer);
        },
        /** Queue an update for the next getUpdates. */
        queueUpdate(update) {
            state.updates.push(update);
        },
        /** Forget the requests, queued answers and state. */
        reset() {
            requests.length = 0;
            queued.clear();
            state.updates.length = 0;
            state.webhook = null;
        },
        close: () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(resolve);
            }),
    };
}
