/**
 * The account's assistant features for the agents bound to it (`zalo_inbox` action `assistant`): the account's own
 * assistant (the agent of kind `companion`) answers them, so an agent shares its scheduled tasks, tasks, reports, files
 * and rules instead of getting a second set. The engine holds none of them: it passes the call, with who made it and
 * for whom it acts, to the address the live policy's `routing.assistant` names, and gives back the answer.
 *
 *     "routing": {"assistant": {"url": "https://example.com/hooks/assistant"}}
 *
 * Each request is a JSON POST signed like the account's webhook (`Authorization: Bearer <secret>`, `X-Zalo-Signature:
 * sha256=<HMAC-SHA256 of the body>`, with the account's webhook secret):
 *
 *     {"op": "list", "accountId", "agent": "<slug>", "sub"?, "threadId"?, "actingFor": {...}}
 *         -> {"tools": [{"name", "description", "inputSchema"}], ...}
 *     {"op": "call", "accountId", "agent": "<slug>", "sub"?, "threadId"?, "actingFor": {...}, "tool": "<name>",
 *      "args": {...}}
 *         -> {"result": <any>, "isError"?: true}
 *     a refusal, either op: {"code": "<CODE>", "message": "..."}
 *
 * `actingFor` is the engine's own access decision (src/core/access.js), never something the caller sent:
 * `{owner, callId: null, forMsgId, level, group, callerId, threadId}`. Answering a message (`forMsgId`): that sender's
 * rule (`owner` true for the owner's own message). Naming none: the owner (`owner` true, `forMsgId` null) on an owner
 * connection, else the rule for the people in the conversation named (`owner` false, `threadId` that conversation; none
 * named: `level` read). The receiver gives exactly those rights. `callId` is always null (kept one release for
 * receivers written for the calls of 3.9 to 3.11). The owner-proof machinery of 3.8 (`ownerRequest`, the `verify` op,
 * proving messages) is gone.
 *
 * A connection bound to no agent is passed as `agent: null` with `connection: {credential, name}`.
 */
import { createHmac } from "node:crypto";

export { checkAssistant } from "../core/assistant-policy.js";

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

/** The caller as the receiver sees it: its agent, or for a connection bound to none, the connection. */
const callerFields = (who) =>
    who.agent
        ? { agent: who.agent.slug, ...(who.sub && { sub: who.sub }) }
        : {
              agent: null,
              connection: { credential: String(who.credential ?? "open"), name: who.label ?? null },
              ...(who.sub && { sub: who.sub }),
          };

/**
 * `zalo_inbox` `assistant`: list the assistant's tools the caller may use (no `tool`), or call one, for whom the
 * engine's access decision says the caller acts.
 *
 * @param {object} o
 * @param {ReturnType<import("./agents.js").resolveCaller>} o.who
 * @param {ReturnType<import("./agents.js").resolveRouting>} o.routing
 * @param {object|null} o.router - the routing runtime (the access decision)
 * @param {ReturnType<typeof createAssistantClient>|null} o.client
 * @param {string|undefined} o.threadId
 * @param {string|undefined} o.tool
 * @param {object|undefined} o.args
 * @param {string|null} [o.forMsgId] - the message the caller answers
 * @param {string|null} [o.callId] - an older client's call id (one release; mapped to its message when known)
 * @param {Function|null} [o.noteWork] - notes the use of an agent's `work` power (./inbox-tool.js noteWork)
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
    forMsgId = null,
    callId = null,
    noteWork = null,
}) {
    if (who.agent?.kind === "companion")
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
    const op = tool === undefined ? "list" : "call";
    // For whom the caller acts: the message it answers (forMsgId), else the owner (every signed-in connection) or,
    // for an agent on a server that asks for no token, lookups only (FOR_MSG_REQUIRED in a conversation).
    let actingFor = {
        owner: true,
        callId: null,
        forMsgId: null,
        level: "full",
        group: null,
        callerId: null,
        threadId: null,
    };
    if (router) {
        // Naming the message only, the decision is made in its own conversation.
        const where = threadId ?? (forMsgId ? (router.messageThread?.(forMsgId) ?? null) : null);
        const d = router.access(who, where, "read", { forMsgId, callId });
        // With the owner's rights, which an agent has by its `work` power only.
        const used = d.byWork === true || d.actingFor?.owner === true;
        noteWork?.(router, who, d, { action: "zalo_inbox assistant", threadId: where, read: op === "list", used });
        if (!d.ok) return err(`${d.code}: ${d.message}`);
        actingFor = d.actingFor;
    }
    const r = await client.request(routing.assistant.url, {
        op,
        ...callerFields(who),
        ...(threadId && { threadId: String(threadId) }),
        actingFor,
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
            agent: who.agent?.slug ?? null,
            threadId: threadId ?? null,
            actingFor: {
                owner: actingFor.owner,
                level: actingFor.level,
                callId: null,
                forMsgId: actingFor.forMsgId ?? null,
            },
            ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "tools")),
            tools: Array.isArray(a.tools) ? a.tools : [],
        });
    const out = { action: "assistant", tool, result: a.result ?? null };
    return a.isError === true ? { ...ok(out), isError: true } : ok(out);
}
