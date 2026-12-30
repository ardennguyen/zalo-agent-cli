/**
 * What every MCP tool tells a client besides its description, in one table: its behavior hints (annotations), the
 * shape of its result (outputSchema) for the tools that read, list, search or report, and which tools a client should
 * keep loaded. Applied by two tool-layer middleware (./tool-layer.js):
 *
 * - {@link toolMetaMiddleware}: the annotations (all five: title, readOnlyHint, destructiveHint, idempotentHint,
 *   openWorldHint), `outputSchema`, and `_meta["anthropic/alwaysLoad"]` on zalo_send_message and zalo_get_messages.
 * - {@link structuredResultMiddleware}: a tool with an outputSchema answers with `structuredContent` (its JSON reply as
 *   an object) beside the same JSON as text, plus one short summary line; a reply that names a downloadable `url` adds
 *   a `resource_link` to it.
 *
 * The hints are honest for the tools that mix reading and changing actions (zalo_group, zalo_friend, ...): such a tool
 * is not read-only, and it is destructive when any of its actions removes or overwrites something. Its read-only
 * actions are named in its description.
 */
import { z } from "zod";

/**
 * Behavior hints per tool: [readOnly, destructive, idempotent, openWorld]. openWorld: the tool reaches Zalo (or the
 * web) rather than only this server's cache and state.
 */
const HINTS = {
    zalo_get_messages: [true, false, true, false],
    zalo_wait_for_message: [true, false, true, false],
    zalo_send_message: [false, false, false, true],
    zalo_list_threads: [true, false, true, false],
    zalo_search_threads: [true, false, true, false],
    zalo_mark_read: [false, false, true, false],
    zalo_get_history: [true, false, true, true],
    zalo_view_media: [true, false, true, true],
    zalo_react: [false, false, false, true],
    zalo_undo: [false, true, false, true],
    zalo_get_group_members: [true, false, true, true],
    zalo_list_conversations: [true, false, true, true],
    zalo_coverage: [true, false, true, false],
    // A requestId names one job: repeating the call with it starts nothing new.
    zalo_sync: [false, false, true, true],
    zalo_sync_status: [true, false, true, false],
    zalo_search_messages: [true, false, true, false],
    zalo_lookup_user: [true, false, true, true],
    zalo_forward_message: [false, false, false, true],
    zalo_delete_message: [false, true, true, true],
    zalo_reminder: [false, true, false, true],
    zalo_note: [false, true, false, true],
    zalo_poll: [false, true, false, true],
    zalo_label: [false, true, false, true],
    zalo_friend: [false, true, false, true],
    zalo_group: [false, true, false, true],
    zalo_read: [true, false, true, true],
    zalo_write: [false, true, false, true],
    zalo_conversation: [false, true, false, true],
    zalo_profile: [false, true, false, true],
    zalo_auto_reply: [false, true, false, true],
    zalo_quick_message: [false, true, false, true],
    zalo_catalog: [false, true, false, true],
    zalo_bank: [false, true, false, true],
    zalo_cloud: [false, true, false, true],
    zalo_sticker: [true, false, true, true],
    zalo_link: [true, false, true, true],
    zalo_official: [false, true, false, true],
    zalo_file: [false, true, false, true],
    zalo_inbox: [false, false, false, false],
};

/** The tools a client keeps loaded even when it defers the rest (Claude's tool search). */
export const ALWAYS_LOAD = Object.freeze(["zalo_send_message", "zalo_get_messages"]);

/** The tools whose reply may name a file to download (`url`): it is also given as a `resource_link`. */
const RESOURCE_LINK_TOOLS = new Set(["zalo_view_media", "zalo_profile"]);

const any = () => z.unknown().optional();
const list = () => z.array(z.looseObject({})).optional();
const sentences = () => z.array(z.string()).optional();
const shape = (fields) => z.looseObject(fields);

const MESSAGE_LIST = {
    messages: list(),
    cursor: any(),
    hasMore: any(),
    count: any(),
};

/** The result shape of each tool that reads, lists, searches or reports: the fields are named, not constrained. */
const OUTPUT = {
    zalo_get_messages: shape(MESSAGE_LIST),
    zalo_wait_for_message: shape({
        ...MESSAGE_LIST,
        message: any(),
        timedOut: any(),
    }),
    zalo_get_history: shape({
        threadId: any(),
        threadType: any(),
        ...MESSAGE_LIST,
        source: any(),
    }),
    zalo_list_threads: shape({ threads: list() }),
    zalo_search_threads: shape({ results: list() }),
    zalo_list_conversations: shape({
        conversations: list(),
        total: any(),
        source: any(),
    }),
    zalo_search_messages: shape({
        query: any(),
        results: list(),
    }),
    zalo_get_group_members: shape({
        groupId: any(),
        name: any(),
        members: list(),
        totalMember: any(),
    }),
    zalo_coverage: shape({
        pendingCount: any(),
        pending: list(),
        command: any(),
        syncReasons: list(),
        lastRun: any(),
        unknown: sentences(),
    }),
    zalo_sync_status: shape({
        jobId: any(),
        state: any(),
        stage: any(),
        events: list(),
        result: any(),
        error: any(),
        progress: any(),
        errorCode: any(),
    }),
    zalo_lookup_user: shape({
        userId: any(),
        displayName: any(),
        zaloName: any(),
        user: any(),
    }),
    zalo_send_message: shape({
        success: any(),
        msgId: any(),
        cliMsgId: any(),
        threadId: any(),
        parts: list(),
    }),
    zalo_mark_read: shape({ success: any() }),
};

/**
 * The tool-layer middleware that sets each tool's hints, result shape and loading hint from the tables above.
 *
 * @param {{outputSchemas?: boolean}} [o] - outputSchemas false: no `outputSchema` (a stand-in server that does not
 *   validate results)
 * @returns {import("./tool-layer.js").ToolMiddleware}
 */
export function toolMetaMiddleware({ outputSchemas = true } = {}) {
    return {
        id: "tool-meta",
        meta: (name, meta) => {
            const h = HINTS[name];
            const out = { ...meta };
            if (h) {
                out.annotations = {
                    ...(meta?.annotations ?? {}),
                    title: meta?.title ?? meta?.annotations?.title ?? name,
                    readOnlyHint: h[0],
                    destructiveHint: h[1],
                    idempotentHint: h[2],
                    openWorldHint: h[3],
                };
            }
            if (outputSchemas && OUTPUT[name] && !out.outputSchema) out.outputSchema = OUTPUT[name];
            if (ALWAYS_LOAD.includes(name)) out._meta = { ...(meta?._meta ?? {}), "anthropic/alwaysLoad": true };
            return out;
        },
    };
}

/** Whether a tool has a result shape in the table. */
export function hasOutputSchema(name) {
    return Boolean(OUTPUT[name]);
}

/** The behavior hints of every tool, for tests and docs. */
export const TOOL_HINTS = Object.freeze(
    Object.fromEntries(
        Object.entries(HINTS).map(([k, [readOnlyHint, destructiveHint, idempotentHint, openWorldHint]]) => [
            k,
            { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
        ]),
    ),
);

/** One short line about a structured reply: its lists' sizes and its state. */
export function summaryLine(name, body) {
    const parts = [];
    for (const [k, v] of Object.entries(body)) if (Array.isArray(v)) parts.push(`${v.length} ${k}`);
    if (typeof body.state === "string") parts.push(`state ${body.state}`);
    if (body.hasMore === true) parts.push("more waiting");
    if (body.msgId !== undefined && body.msgId !== null && !Array.isArray(body.messages))
        parts.push(`msgId ${body.msgId}`);
    return `${name}: ${parts.length ? parts.join(", ") : "done"}.`;
}

/** The JSON object a reply's first text block carries, or null. */
function bodyOf(result) {
    const first = result?.content?.find?.((c) => c?.type === "text");
    if (typeof first?.text !== "string" || !first.text.startsWith("{")) return null;
    try {
        const body = JSON.parse(first.text);
        return body && typeof body === "object" && !Array.isArray(body) ? body : null;
    } catch {
        return null;
    }
}

/**
 * The tool-layer middleware that gives a tool with an outputSchema its `structuredContent`, and a reply naming a
 * downloadable `url` a `resource_link`. It runs first (outermost), so it sees the reply every other middleware made.
 *
 * @returns {import("./tool-layer.js").ToolMiddleware}
 */
export function structuredResultMiddleware() {
    return {
        id: "structured-result",
        wrap: (name, handler) => {
            const structured = Boolean(OUTPUT[name]);
            const links = RESOURCE_LINK_TOOLS.has(name);
            if (!structured && !links) return handler;
            return async (...args) => {
                const result = await handler(...args);
                // Errors, input_required and task results are left as they are.
                if (!result || result.isError || result.resultType || !Array.isArray(result.content)) return result;
                const body = bodyOf(result);
                let out = result;
                if (structured && result.structuredContent === undefined) {
                    const sc = body ?? {
                        text: result.content
                            .filter((c) => c?.type === "text")
                            .map((c) => c.text)
                            .join("\n"),
                    };
                    out = {
                        ...out,
                        structuredContent: sc,
                        content: [...out.content, { type: "text", text: summaryLine(name, sc) }],
                    };
                }
                if (links && typeof body?.url === "string" && /^https?:\/\//i.test(body.url)) {
                    out = {
                        ...out,
                        content: [
                            ...out.content,
                            {
                                type: "resource_link",
                                uri: body.url,
                                name: String(body.name ?? body.msgId ?? name),
                                ...(typeof body.mimeType === "string" && { mimeType: body.mimeType }),
                                ...(Number.isFinite(body.size) && { size: body.size }),
                            },
                        ],
                    };
                }
                return out;
            };
        },
    };
}
