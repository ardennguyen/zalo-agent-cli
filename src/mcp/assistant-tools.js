/**
 * The account's assistant features for the agents bound to it (`zalo_inbox` action `assistant`): the account's own
 * assistant (the agent of kind `companion`) answers them, so an agent shares its scheduled tasks, tasks, reports, files
 * and rules instead of getting a second set. The engine holds none of them: it passes the call, with who made it, to the
 * address the live policy's `routing.assistant` names, and gives back the answer.
 *
 *     "routing": {"assistant": {"url": "https://example.com/hooks/assistant"}}
 *
 * Each request is a JSON POST signed like the account's webhook (`Authorization: Bearer <secret>`, `X-Zalo-Signature:
 * sha256=<HMAC-SHA256 of the body>`, with the account's webhook secret):
 *
 *     {"op": "list", "accountId", "agent": "<slug>", "sub"?, "threadId"?}
 *         -> {"tools": [{"name", "description", "inputSchema"}], ...}
 *     {"op": "call", "accountId", "agent": "<slug>", "sub"?, "threadId"?, "tool": "<name>", "args": {...}}
 *         -> {"result": <any>, "isError"?: true}
 *     a refusal, either op: {"code": "<CODE>", "message": "..."}
 *
 * What an agent may do is decided by the receiver, per call: in a conversation (`threadId`), what the assistant itself
 * would get there; without one, what anyone else gets (the account's rule for everyone else), never the owner's. Owner
 * rights come only with `msgId`: a message the engine itself routed to this agent by its trigger, written by the
 * owner (or the account itself), within the last 30 minutes; the engine checks it in its own buffer and passes
 * `ownerRequest: {msgId, threadId, senderId}` on. Nothing else the agent sends widens its rights.
 */
import { createHmac } from "node:crypto";

export { checkAssistant } from "../core/assistant-policy.js";

/** How old an owner's request (`zalo_inbox` `msgId`) may be. */
export const OWNER_REQUEST_MAX_AGE_MS = 30 * 60_000;

/**
 * The owner's request an agent names, when the engine routed it to that agent: a message in the buffer routed to the
 * caller (`route.to`) by a trigger, written by the owner (routing.owners) or the account itself, not older than
 * {@link OWNER_REQUEST_MAX_AGE_MS}. Null for anything else (unknown, another agent's, not a trigger, not the owner's, too
 * old).
 *
 * @param {object} o
 * @param {string} o.msgId
 * @param {string} o.slug - the caller's agent
 * @param {(msgId: string) => object|null} o.lookup - the buffered message by id
 * @param {string[]} [o.owners]
 * @param {string|null} [o.ownId]
 * @param {number} [o.now]
 * @returns {{msgId: string, threadId: string, senderId: string}|null}
 */
export function ownerRequestOf({ msgId, slug, lookup, owners = [], ownId = null, now = Date.now() }) {
    const m = msgId ? lookup(String(msgId)) : null;
    if (!m || !m.route || m.route.to !== slug || m.route.by !== "trigger") return null;
    const sender = String(m.senderId ?? "");
    const owner = m.isSelf === true || (ownId && sender === String(ownId)) || owners.map(String).includes(sender);
    if (!owner) return null;
    const at = Number(m.timestamp ?? m.ts ?? 0);
    if (!Number.isFinite(at) || at <= 0 || now - at > OWNER_REQUEST_MAX_AGE_MS || at - now > 60_000) return null;
    return { msgId: String(m.msgId), threadId: String(m.threadId), senderId: sender };
}

/** How long a request waits for the receiver (a call may run a tool that takes a while). */
export const ASSISTANT_TIMEOUT_MS = Object.freeze({ list: 20_000, call: 90_000 });
/** The largest `args` passed on (JSON characters). */
export const MAX_ASSISTANT_ARGS = 256 * 1024;
/** The largest answer taken from the receiver (bytes). */
export const MAX_ASSISTANT_ANSWER = 4 * 1024 * 1024;
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
/**
 * The client that posts to the receiver.
 *
 * @param {object} o
 * @param {() => string|null} o.secret - the account's webhook secret now (src/core/webhook-secret.js)
 * @param {() => string} o.accountId
 * @param {typeof fetch} [o.fetch]
 * @returns {{request: (url: string, payload: object) => Promise<object>}}
 */
export function createAssistantClient({ secret, accountId, fetch: fetchImpl = globalThis.fetch }) {
    return {
        async request(url, payload) {
            const body = JSON.stringify({ ...payload, accountId: String(accountId() ?? "") });
            const headers = { "Content-Type": "application/json" };
            const s = secret?.() ?? null;
            if (s) {
                headers.Authorization = `Bearer ${s}`;
                headers["X-Zalo-Signature"] = `sha256=${createHmac("sha256", s).update(body).digest("hex")}`;
            }
            const waitMs = ASSISTANT_TIMEOUT_MS[payload.op] ?? ASSISTANT_TIMEOUT_MS.call;
            let res;
            try {
                res = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(waitMs) });
            } catch (e) {
                const why = e?.name === "TimeoutError" ? "timed out" : (e?.cause?.code ?? "unreachable");
                return { unreachable: why };
            }
            let text = "";
            try {
                text = await res.text();
            } catch {
                return { unreachable: "the answer was cut off" };
            }
            if (Buffer.byteLength(text) > MAX_ASSISTANT_ANSWER) return { unreachable: "the answer is too large" };
            let json = null;
            try {
                json = text ? JSON.parse(text) : null;
            } catch {
                json = null;
            }
            if (json && typeof json === "object" && typeof json.code === "string" && CODE_RE.test(json.code))
                return {
                    code: json.code,
                    message: typeof json.message === "string" ? json.message.slice(0, 1000) : "",
                };
            if (!res.ok || !json || typeof json !== "object") return { unreachable: `HTTP ${res.status}` };
            return { answer: json };
        },
    };
}

const ok = (result) => ({ content: [{ type: "text", text: JSON.stringify(result) }] });
const err = (message) => ({ content: [{ type: "text", text: `Error: ${message}` }], isError: true });

/**
 * `zalo_inbox` `assistant`: list the assistant's tools the caller may use (no `tool`), or call one.
 *
 * @param {object} o
 * @param {ReturnType<import("./agents.js").resolveCaller>} o.who
 * @param {ReturnType<import("./agents.js").resolveRouting>} o.routing
 * @param {object|null} o.router - the routing runtime (per-agent privacy)
 * @param {ReturnType<typeof createAssistantClient>|null} o.client
 * @param {string|undefined} o.threadId
 * @param {string|undefined} o.tool
 * @param {object|undefined} o.args
 * @param {string|undefined} [o.requestMsgId] - the owner's request the agent acts on (see {@link ownerRequestOf})
 * @param {((msgId: string) => object|null)|null} [o.lookup] - the buffered message by id
 * @param {string|null} [o.ownId]
 * @returns {Promise<object>} an MCP tool result
 */
export async function assistantReply({
    who,
    routing,
    router,
    client,
    threadId,
    tool,
    args,
    requestMsgId,
    lookup = null,
    ownId = null,
}) {
    if (!who.agent) return err("NOT_BOUND: your connection is not bound to an agent of this account.");
    if (who.agent.kind === "companion")
        return err("NOT_FOR_ASSISTANT: the assistant has these tools itself, not through this action.");
    if (!routing.assistant?.url || !client)
        return err(
            "ASSISTANT_OFF: this account's assistant features are not offered to agents (no assistant, or it is too old).",
        );
    if (tool !== undefined && !TOOL_NAME_RE.test(String(tool)))
        return err("`tool` is the name of one of the tools `assistant` lists (omit it to list them).");
    if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args)))
        return err("`args` is an object of the tool's arguments.");
    if (args !== undefined && JSON.stringify(args).length > MAX_ASSISTANT_ARGS)
        return err(`\`args\` is larger than ${MAX_ASSISTANT_ARGS} characters.`);
    // Under per-agent privacy a conversation never routed to this agent is not its to act in either.
    if (threadId && router?.enabled?.() && !router.mayRead(who, threadId))
        return err("NOT_ROUTED: this conversation was not routed to you.");
    // The owner's request, only as the engine routed it to this agent; anything else gets no owner rights.
    let ownerRequest = null;
    if (requestMsgId !== undefined) {
        ownerRequest = lookup
            ? ownerRequestOf({
                  msgId: requestMsgId,
                  slug: who.agent.slug,
                  lookup,
                  owners: routing.cfg?.owners ?? [],
                  ownId,
              })
            : null;
        if (!ownerRequest)
            return err(
                "NOT_OWNER_REQUEST: msgId is not an owner's message routed to you by your trigger in the last 30 " +
                    "minutes. Leave it out to act with the rights of anyone else.",
            );
    }
    const op = tool === undefined ? "list" : "call";
    const r = await client.request(routing.assistant.url, {
        op,
        agent: who.agent.slug,
        ...(who.sub && { sub: who.sub }),
        ...(threadId && { threadId: String(threadId) }),
        ...(ownerRequest && { ownerRequest }),
        ...(op === "call" && { tool, args: args ?? {} }),
    });
    if (r.unreachable)
        return err(
            op === "list"
                ? `ASSISTANT_UNREACHABLE: the assistant did not answer (${r.unreachable}); try again in a moment.`
                : `ASSISTANT_UNREACHABLE: the assistant did not answer (${r.unreachable}). The call may or may not ` +
                      "have been done: read the state again (its list) before repeating it.",
        );
    if (r.code) return err(`${r.code}: ${r.message || "refused by the assistant."}`);
    const a = r.answer;
    if (op === "list")
        return ok({
            action: "assistant",
            agent: who.agent.slug,
            threadId: threadId ?? null,
            ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "tools")),
            tools: Array.isArray(a.tools) ? a.tools : [],
        });
    const out = { action: "assistant", tool, result: a.result ?? null };
    return a.isError === true ? { ...ok(out), isError: true } : ok(out);
}
