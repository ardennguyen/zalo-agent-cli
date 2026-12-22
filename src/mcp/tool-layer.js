/**
 * The one layer every MCP tool goes through: an explicit, ordered list of middleware between `registerTools` and the
 * SDK's `McpServer.registerTool`. It replaces the five `server.registerTool` monkey-patches the 3.x server stacked
 * (bot threads, presence, lease, call input and access, known ids) with the same behavior in a visible order.
 *
 * A middleware is `{ id, meta?, wrap? }`:
 * - `meta(name, meta)` returns the tool's metadata as the next middleware and the SDK see it (e.g. extra inputs);
 * - `wrap(name, handler, meta)` returns the handler that runs instead of `handler` (`(args, ctx) => result`).
 *
 * The first middleware in the list runs first (outermost) and sees the final result last; metadata is passed through
 * the list in the same order. A middleware without `wrap` for a tool returns the handler it was given.
 *
 * The layer also hands the SDK what it expects of a 2.x registration: an `inputSchema` given as a plain record of zod
 * fields is wrapped in `z.object()` (the raw-shape form is deprecated in 2.x), so every tool's schema is one flat
 * object with no root combinator.
 */
import { z } from "zod";

/**
 * @typedef {object} ToolMiddleware
 * @property {string} id - a short name, for diagnostics and tests
 * @property {(name: string, meta: object) => object} [meta]
 * @property {(name: string, handler: Function, meta: object) => Function} [wrap]
 */

/** Whether a value is a zod schema (zod 4 marks every schema with `_zod`). */
function isZodSchema(s) {
    return Boolean(s && typeof s === "object" && "_zod" in s);
}

/**
 * A tool's metadata with its input and output schemas as zod objects (a plain record of fields is wrapped).
 *
 * @param {object} meta
 * @returns {object}
 */
export function objectSchemas(meta) {
    if (!meta || typeof meta !== "object") return meta;
    const out = { ...meta };
    for (const key of ["inputSchema", "outputSchema"]) {
        const s = out[key];
        if (s && typeof s === "object" && !isZodSchema(s)) out[key] = z.object(s);
    }
    return out;
}

/**
 * The SDK's request context of a tool call with `toolCall` added: the tool's name and the arguments as the client sent
 * them (a guarded action binds its form question to both, src/core/confirm-guard.js), and the approvals given in this
 * call so far.
 *
 * @param {object|undefined} ctx
 * @param {string} name
 * @param {object} args
 * @returns {object}
 */
export function withToolCall(ctx, name, args) {
    return { ...(ctx ?? {}), toolCall: { name, args: args ?? {}, approved: new Set() } };
}

/**
 * Compose the middleware around one tool's handler and its metadata.
 *
 * @param {ToolMiddleware[]} middleware - outermost first
 * @param {string} name
 * @param {object} meta
 * @param {Function} handler
 * @returns {{meta: object, handler: Function}}
 */
export function composeTool(middleware, name, meta, handler) {
    let m = meta;
    for (const mw of middleware) if (typeof mw?.meta === "function") m = mw.meta(name, m) ?? m;
    let h = handler;
    for (let i = middleware.length - 1; i >= 0; i--) {
        const mw = middleware[i];
        if (typeof mw?.wrap === "function") h = mw.wrap(name, h, m) ?? h;
    }
    return { meta: m, handler: h };
}

/**
 * The registry `registerTools` registers through: each tool goes through `middleware` (outermost first), then to the
 * server's own `registerTool`. Middleware added with `use` after a tool was registered does not apply to it.
 *
 * @param {{registerTool: Function}} server - the McpServer, or a stand-in with `registerTool(name, meta, handler)`
 * @param {ToolMiddleware[]} [middleware]
 * @returns {{registerTool: (name: string, meta: object, handler: Function) => unknown, use: (mw: ToolMiddleware|null) => void, middleware: ToolMiddleware[]}}
 */
export function createToolLayer(server, middleware = []) {
    const list = middleware.filter(Boolean);
    return {
        middleware: list,
        use(mw) {
            if (mw) list.push(mw);
        },
        registerTool(name, meta, handler) {
            const composed = composeTool(list, name, meta, handler);
            return server.registerTool(name, objectSchemas(composed.meta), (args, ctx) =>
                composed.handler(args, withToolCall(ctx, name, args)),
            );
        },
    };
}
