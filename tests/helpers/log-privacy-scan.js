/**
 * Find log calls in a daemon's code paths that write private content outside `priv()` (src/core/log-privacy.js).
 *
 * A log call is `console.error|log|warn|info(...)`, `process.stderr.write(...)`, or a call of an injected logger
 * (`log(...)`, `say(...)`, `warn(...)`, `warnOnce(...)`, `daemonLog(...)`, `x.log(...)`, `log?.(...)`). Inside its
 * arguments, outside any `priv(...)` and outside the literal text, an identifier or property named like private
 * content (a message's `text` or `content`, `displayName`, `zaloName`, `dName`, `threadName`, `senderName`, `phone`,
 * `title`, `email`, `fileName`, `caption`, `preview`), or `JSON.stringify` of a whole event, is a finding.
 */
import { readFileSync } from "node:fs";
import * as acorn from "acorn";
import { walkAst } from "./api-call-sites.js";

/** Names that are private content wherever they appear in a log call. */
export const PRIVATE_NAMES = new Set([
    "text",
    "content",
    "displayName",
    "display_name",
    "zaloName",
    "zalo_name",
    "dName",
    "threadName",
    "senderName",
    "groupName",
    "phone",
    "phoneNumber",
    "title",
    "email",
    "fileName",
    "filename",
    "caption",
    "preview",
    "humanMsg",
]);

/** Variables that hold a whole event or message: a `JSON.stringify` of one prints everything it holds. */
const WHOLE_EVENT = new Set(["data", "msg", "message", "event", "ev", "update", "m", "n", "normalized"]);

const CONSOLE_METHODS = new Set(["error", "log", "warn", "info", "debug"]);
const LOGGER_NAMES = new Set(["log", "say", "warn", "warnOnce", "daemonLog", "logLine", "info", "warning", "success"]);

/** Whether a call is a log call. */
function isLogCall(node) {
    const c = node.callee;
    if (c.type === "Identifier") return LOGGER_NAMES.has(c.name);
    if (c.type !== "MemberExpression" || c.computed || c.property.type !== "Identifier") return false;
    const prop = c.property.name;
    if (c.object.type === "Identifier" && c.object.name === "console") return CONSOLE_METHODS.has(prop);
    if (
        prop === "write" &&
        c.object.type === "MemberExpression" &&
        c.object.object.type === "Identifier" &&
        c.object.object.name === "process" &&
        c.object.property.name === "stderr"
    )
        return true;
    return prop === "log" && !(c.object.type === "Identifier" && c.object.name === "Math");
}

const isPriv = (n) => n?.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "priv";

/** The private names an expression reads, outside priv(...). */
function privateReads(node, out = []) {
    if (!node || typeof node !== "object") return out;
    if (isPriv(node)) return out;
    if (node.type === "Literal" || node.type === "TemplateElement") return out;
    if (node.type === "Identifier" && PRIVATE_NAMES.has(node.name)) out.push(node.name);
    if (node.type === "MemberExpression" && !node.computed && PRIVATE_NAMES.has(node.property.name)) {
        out.push(node.property.name);
        privateReads(node.object, out);
        return out;
    }
    if (node.type === "MemberExpression" && !node.computed) {
        privateReads(node.object, out);
        return out;
    }
    if (
        node.type === "CallExpression" &&
        node.callee.type === "MemberExpression" &&
        node.callee.object.name === "JSON" &&
        node.callee.property.name === "stringify" &&
        node.arguments[0]?.type === "Identifier" &&
        WHOLE_EVENT.has(node.arguments[0].name)
    ) {
        out.push(`JSON.stringify(${node.arguments[0].name})`);
    }
    if (node.type === "Property" && !node.computed) {
        privateReads(node.value, out);
        return out;
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
        if (Array.isArray(value)) for (const v of value) privateReads(v, out);
        else if (value && typeof value === "object" && typeof value.type === "string") privateReads(value, out);
    }
    return out;
}

/**
 * The findings in one source text.
 *
 * @param {string} src
 * @returns {Array<{line: number, names: string[], snippet: string}>}
 */
export function scanLogPrivacy(src) {
    const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module", locations: true });
    const out = [];
    walkAst(ast, (n) => {
        if (n.type !== "CallExpression" || !isLogCall(n)) return;
        const names = [...new Set(n.arguments.flatMap((a) => privateReads(a)))];
        if (!names.length) return;
        out.push({
            line: n.loc.start.line,
            names,
            snippet: src.slice(n.start, Math.min(n.end, n.start + 160)).replace(/\s+/g, " "),
        });
    });
    return out;
}

/**
 * The findings in one file.
 *
 * @param {string} file
 * @returns {Array<{line: number, names: string[], snippet: string}>}
 */
export function scanLogPrivacyFile(file) {
    return scanLogPrivacy(readFileSync(file, "utf8"));
}
