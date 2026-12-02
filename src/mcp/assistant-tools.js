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
 * What a caller may do is decided by the receiver, per call: in a conversation (`threadId`), what the assistant itself
 * would get there for its people; without one, what anyone else gets (the account's rule for everyone else), never the
 * owner's. Owner rights come only with a proof the engine checked itself (owner, 2026-12-02), passed on as
 * `ownerRequest`:
 *
 * - `{kind: "message", msgId, threadId, fromThreadId, senderId, source, tagCheck?}`: the caller names `msgId`, a message no older
 *   than 30 minutes, found in the engine's own buffer, that is one of (owner, 2026-12-02):
 *   - `my-documents`: in the account's My Documents, written by the account itself (or an owner), tagged for the
 *     assistant (its trigger at the start, @name or #name). When routing judged the tag (routing.myDocuments) the
 *     engine requires it; otherwise it sends `tagCheck: true` and the receiver checks the tag by its own names;
 *   - `bot-owner`: in a DM with one of the account's Zalo Bots (`zb:<bot>:<chat>`), written by the person that bot's
 *     settings link as the owner (`bots.<bot>.owners`); an unlinked bot never proves. No tag needed;
 *   - `routed` (a caller bound to an agent only): written by the owner (or the account), routed to that agent by its
 *     trigger.
 *   Each such message proves one request: once used it is refused (PROOF_USED; src/mcp/owner-access.js).
 * - `{kind: "oauth-owner", grantId, by, threadId?, senderId}`: the caller's own OAuth connection is one the operator's
 *   console vouched for as the account owner's (src/mcp/mcp-oauth.js setOwner; `by` is the console's reference to him).
 *   No message is needed. An API key never is one.
 *
 * Nothing the caller sends widens its rights. A connection bound to no agent (routing off, or an account-level
 * connection) is passed as `agent: null` with `connection: {credential, name}` and gets the same rules.
 *
 * A proven request opens the conversation it names (`threadId`, else the proving message's) to the caller for 30
 * minutes (src/mcp/owner-access.js): there a bound agent may act outside its routes, and the assistant's tools give
 * the owner's rights. `zalo_inbox` `owner_access` opens one without calling a tool. Audited with ids only.
 */
import { createHmac } from "node:crypto";

export { checkAssistant } from "../core/assistant-policy.js";

/** How old an owner's request (`zalo_inbox` `msgId`) may be. */
export const OWNER_REQUEST_MAX_AGE_MS = 30 * 60_000;

/**
 * The owner's message a caller names, when the engine has it (see the sources above), or null for anything else
 * (unknown, too old, not the owner's, untagged My Documents, another agent's, an unlinked bot's, a group).
 *
 * @param {object} o
 * @param {string} o.msgId
 * @param {string|null} o.slug - the caller's agent (null: a connection bound to no agent)
 * @param {(msgId: string) => object|null} o.lookup - the buffered message by id
 * @param {string[]} [o.owners]
 * @param {string|null} [o.ownId]
 * @param {(threadId: string) => boolean} [o.myDocs] - whether a conversation is the account's My Documents
 * @param {(bot: string) => string[]} [o.botOwnersOf] - the owner's ids as each Zalo Bot sees him (bots.<bot>.owners)
 * @param {number} [o.now]
 * @returns {{msgId: string, threadId: string, senderId: string, source: string, tagCheck?: true}|null}
 */
export function ownerRequestOf({
    msgId,
    slug,
    lookup,
    owners = [],
    ownId = null,
    myDocs = () => false,
    botOwnersOf = () => [],
    now = Date.now(),
}) {
    const m = msgId ? lookup(String(msgId)) : null;
    if (!m) return null;
    const at = Number(m.timestamp ?? m.ts ?? 0);
    if (!Number.isFinite(at) || at <= 0 || now - at > OWNER_REQUEST_MAX_AGE_MS || at - now > 60_000) return null;
    const sender = String(m.senderId ?? "");
    const thread = String(m.threadId ?? "");
    const base = { msgId: String(m.msgId), threadId: thread };
    // A DM with one of the account's Zalo Bots, from the person that bot links as the owner.
    const bot = /^zb:([^:]+):/.exec(thread);
    if (bot) {
        if (m.threadType === "group" || !sender) return null;
        const linked = (botOwnersOf(bot[1]) ?? []).map(String);
        return linked.includes(sender) ? { ...base, senderId: String(ownId ?? sender), source: "bot-owner" } : null;
    }
    const owner = m.isSelf === true || (ownId && sender === String(ownId)) || owners.map(String).includes(sender);
    if (!owner) return null;
    if (myDocs(thread) || m.myDocuments === true) {
        // Tagged for an agent, as routing judged it; with no judgment the receiver checks the tag by its names.
        if (!m.route) return { ...base, senderId: sender, source: "my-documents", tagCheck: true };
        if (["myDocuments", "trigger"].includes(m.route.by) && m.route.to && m.route.to !== "nobody")
            return { ...base, senderId: sender, source: "my-documents" };
    }
    if (slug && m.route && m.route.to === slug && m.route.by === "trigger")
        return { ...base, senderId: sender, source: "routed" };
    return null;
}

/**
 * The owner's proof for a request, checked by the engine: `{proof, fromMessage?}` (the `ownerRequest` to pass on),
 * `{error}` (a msgId that proves nothing, or was used: refused, never downgraded), or `{}` (no proof).
 *
 * @param {object} o
 * @param {{agent: object|null, credential: string}} o.who
 * @param {ReturnType<import("./agents.js").resolveRouting>} o.routing
 * @param {string|undefined} o.threadId
 * @param {string|undefined} o.requestMsgId
 * @param {((msgId: string) => object|null)|null} o.lookup
 * @param {string|null} o.ownId
 * @param {(threadId: string) => boolean} [o.myDocs]
 * @param {(bot: string) => string[]} [o.botOwnersOf]
 * @param {((credential: string) => {grantId: string, by: string|null}|null)|null} o.ownerGrantOf
 * @param {ReturnType<import("./owner-access.js").createOwnerAccess>|null} [o.access]
 * @returns {{proof?: object, fromMessage?: boolean, fromWindow?: boolean, error?: string}}
 */
export function ownerProof({
    who,
    routing,
    threadId,
    requestMsgId,
    lookup,
    ownId,
    myDocs,
    botOwnersOf,
    ownerGrantOf,
    access = null,
}) {
    if (requestMsgId !== undefined) {
        const bound = Boolean(who.agent);
        const r = lookup
            ? ownerRequestOf({
                  msgId: requestMsgId,
                  slug: who.agent?.slug ?? null,
                  lookup,
                  owners: routing.cfg?.owners ?? [],
                  ownId,
                  myDocs,
                  botOwnersOf,
              })
            : null;
        if (!r)
            return {
                error:
                    "NOT_OWNER_REQUEST: msgId is not an owner's request of the last 30 minutes: his message in My " +
                    "Documents tagged for the assistant, his message to one of the account's Zalo Bots that links him " +
                    "as the owner" +
                    (bound ? ", or his message routed to you by your trigger" : "") +
                    ". Leave it out to act with the rights of anyone else.",
            };
        if (access?.isUsed(r.msgId))
            return { error: "PROOF_USED: this owner's message already proved a request; each proves one." };
        return {
            proof: {
                kind: "message",
                ...r,
                // The conversation the request acts in, and where the proving message is.
                threadId: threadId ? String(threadId) : r.threadId,
                fromThreadId: r.threadId,
            },
            fromMessage: true,
        };
    }
    // Only an OAuth grant can be the owner's own connection; an API key, the deploy token or stdio never is.
    if (String(who.credential ?? "").startsWith("oauth:") && ownerGrantOf && ownId) {
        const g = ownerGrantOf(who.credential);
        if (g)
            return {
                proof: {
                    kind: "oauth-owner",
                    grantId: g.grantId,
                    by: g.by ?? null,
                    ...(threadId && { threadId: String(threadId) }),
                    senderId: String(ownId),
                },
            };
    }
    // A conversation an earlier proven request opened to this caller, while it is open.
    const w = threadId && access ? access.proofFor(who, threadId) : null;
    if (w && w.kind === "message") return { proof: w, fromWindow: true };
    return {};
}

/** How long a request waits for the receiver (a call may run a tool that takes a while). */
export const ASSISTANT_TIMEOUT_MS = Object.freeze({ list: 20_000, verify: 20_000, call: 90_000 });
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
 * Use a proof for one request: a proving message is recorded as used, and the conversation the request names is
 * opened to the caller for a while (src/mcp/owner-access.js). A list (`consume` false) uses nothing.
 */
function useProof({ who, access, p, consume }) {
    if (!p?.proof || !access || !consume || p.fromWindow) return null;
    if (p.fromMessage) access.use(p.proof.msgId);
    // An OAuth owner's connection opens a conversation once per window (each opening is audited).
    else if (p.proof.threadId && access.proofFor(who, p.proof.threadId)) return null;
    return p.proof.threadId ? access.open(who, p.proof.threadId, p.proof) : null;
}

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
 * @param {string|undefined} [o.requestMsgId] - the owner's message the caller acts on (see {@link ownerRequestOf})
 * @param {((msgId: string) => object|null)|null} [o.lookup] - the buffered message by id
 * @param {string|null} [o.ownId]
 * @param {(threadId: string) => boolean} [o.myDocs]
 * @param {(bot: string) => string[]} [o.botOwnersOf] - the owner's ids as each Zalo Bot sees him
 * @param {((credential: string) => object|null)|null} [o.ownerGrantOf] - the owner's vouch on an OAuth grant
 * @param {ReturnType<import("./owner-access.js").createOwnerAccess>|null} [o.access]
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
    myDocs = () => false,
    botOwnersOf = () => [],
    ownerGrantOf = null,
    access = null,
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
    // The owner's proof, only as the engine checked it; anything else gets no owner rights.
    const p = ownerProof({
        who,
        routing,
        threadId,
        requestMsgId,
        lookup,
        ownId,
        myDocs,
        botOwnersOf,
        ownerGrantOf,
        access,
    });
    if (p.error) return err(p.error);
    const ownerRequest = p.proof ?? null;
    // A call on a proven owner's request uses the proof: the conversation it names opens to the caller, outside its
    // routes, for a while. A list changes nothing and uses nothing, but may look there.
    // A proving message is used by the call at once (one request each); the conversation opens only once the receiver
    // answered (it checks an OAuth owner's connection again, SAGENT's own check).
    if (op === "call" && p.fromMessage && access) access.use(ownerRequest.msgId);
    const proven = Boolean(ownerRequest?.threadId) && ownerRequest.threadId === String(threadId);
    // Under per-agent privacy a conversation never routed to this agent is not its to act in either (unless proven).
    if (threadId && who.agent && router?.enabled?.() && !router.mayRead(who, threadId) && !proven)
        return err("NOT_ROUTED: this conversation was not routed to you.");
    const r = await client.request(routing.assistant.url, {
        op,
        ...callerFields(who),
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
    if (op === "call") useProof({ who, access, p: { ...p, fromMessage: false }, consume: true });
    const a = r.answer;
    if (op === "list")
        return ok({
            action: "assistant",
            agent: who.agent?.slug ?? null,
            threadId: threadId ?? null,
            ...(ownerRequest && { ownerProof: ownerRequest.kind }),
            ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "tools")),
            tools: Array.isArray(a.tools) ? a.tools : [],
        });
    const out = { action: "assistant", tool, result: a.result ?? null };
    return a.isError === true ? { ...ok(out), isError: true } : ok(out);
}

/**
 * `zalo_inbox` `owner_access`: with the owner's proof (`msgId`, or the caller's own OAuth connection vouched as the
 * owner's), open the conversation `threadId` names to the caller for 30 minutes: its Zalo tools there outside its
 * routes, and the assistant's tools with the owner's rights. The proving message is used up.
 *
 * An OAuth owner's connection is confirmed by the receiver (SAGENT) on every opening (`op: "verify"`): the engine's
 * own mark is never enough; refused or unreachable, nothing opens.
 *
 * @param {object} o - as {@link assistantReply}, without tool and args
 * @returns {Promise<object>} an MCP tool result
 */
export async function ownerAccessReply({
    who,
    routing,
    router,
    client = null,
    threadId,
    requestMsgId,
    lookup = null,
    ownId = null,
    myDocs = () => false,
    botOwnersOf = () => [],
    ownerGrantOf = null,
    access = null,
}) {
    if (!threadId) return err("owner_access needs threadId: the conversation the owner's request is about.");
    if (who.agent?.kind === "companion") return err("NOT_FOR_ASSISTANT: the assistant does not need this.");
    if (!access) return err("OWNER_ACCESS_OFF: this server does not open conversations for the owner's requests.");
    const p = ownerProof({
        who,
        routing,
        threadId,
        requestMsgId,
        lookup,
        ownId,
        myDocs,
        botOwnersOf,
        ownerGrantOf,
        access: null,
    });
    if (p.error) return err(p.error);
    if (!p.proof)
        return err(
            "NOT_OWNER_REQUEST: acting for the owner needs his proof: `msgId` of his request (his message in My " +
                "Documents tagged for the assistant, his message to a Zalo Bot that links him as the owner, or one " +
                "routed to you by your trigger), or an OAuth connection he confirmed as his own in the console. An API " +
                "key never is one.",
        );
    if (p.fromMessage && access.isUsed(p.proof.msgId))
        return err("PROOF_USED: this owner's message already proved a request; each proves one.");
    if (p.proof.kind === "oauth-owner") {
        if (!routing.assistant?.url || !client)
            return err("NOT_OWNER_REQUEST: this connection cannot be confirmed as the owner's here (no assistant).");
        const v = await client.request(routing.assistant.url, {
            op: "verify",
            ...callerFields(who),
            threadId: String(threadId),
            ownerRequest: p.proof,
        });
        if (v.unreachable)
            return err(
                `NOT_OWNER_REQUEST: the owner's connection could not be confirmed (${v.unreachable}); try again.`,
            );
        if (v.code) return err(`${v.code}: ${v.message || "the owner's connection was not confirmed."}`);
    }
    // Already open (an OAuth owner's connection asking again): it stays open until its window ends.
    const opened = useProof({ who, access, p, consume: true }) ?? { threadId: String(threadId), until: null };
    const limited = Boolean(who.agent && router?.enabled?.());
    return ok({
        action: "owner_access",
        threadId: opened.threadId,
        proof: p.proof.kind,
        until: opened.until,
        ...(!limited && {
            note: "Routing does not limit this connection's Zalo tools; the owner's rights apply here.",
        }),
    });
}
