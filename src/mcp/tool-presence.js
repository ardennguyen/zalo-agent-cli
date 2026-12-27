/**
 * Each MCP tool's presence class (on-demand presence, src/core/presence.js and src/core/daemon-presence.js): what a
 * call does when the account's socket is parked, waking, yielded or signed out. Every tool registerTools registers
 * must have one (tests/unit/tool-presence.test.js).
 *
 *   none     runs at once; the wake runs beside it (sends, lookups, everything that is plain HTTP)
 *   fresh    reads the local cache: waits up to `presence.warmWait` for the socket and its catch-up, then answers
 *            anyway, with a `presence` block {state, catchUp, coveredUntil} when it is still warming
 *   socket   needs the socket itself (a sync stage, an upload): waits up to `presence.warmWait`, then the retryable
 *            error WARMING with `retryAfterSec`
 *   wait     a long-poll: holds the socket while it waits (presence.waitHoldsSocket)
 *
 * Every class is refused while the account is yielded (YIELDED), signed out (SIGNED_OUT) locked (ACCOUNT_LOCKED) or
 * held by Zalo's sign-in check (CLIENT_CHECK_REQUIRED),
 * except the one call that ends a yield, zalo_profile `presence_resume`, and zalo_official, which never uses the
 * account's socket.
 */
import { assertLeaseCurrent, leasedMode } from "../core/fleet-lease.js";

/** A file, a video or a voice clip goes up through the socket's upload callbacks; text, links and cards do not. */
const sendClass = (a) => (a?.filePath || (Array.isArray(a?.files) && a.files.length) || a?.video ? "socket" : "none");

/** Tool name -> class, or a function of the call's arguments. */
export const TOOL_PRESENCE = Object.freeze({
    zalo_get_messages: "fresh",
    zalo_send_message: sendClass,
    zalo_list_threads: "none",
    zalo_search_threads: "none",
    zalo_mark_read: "none",
    zalo_get_history: "fresh",
    zalo_view_media: "none",
    zalo_react: "none",
    zalo_undo: "none",
    zalo_get_group_members: "none",
    zalo_list_conversations: "fresh",
    zalo_coverage: "fresh",
    zalo_sync: "socket",
    zalo_sync_status: "none",
    zalo_search_messages: "fresh",
    zalo_lookup_user: "none",
    zalo_forward_message: "socket",
    zalo_delete_message: "none",
    zalo_reminder: "none",
    zalo_note: "none",
    zalo_poll: "none",
    zalo_wait_for_message: "wait",
    zalo_label: "none",
    zalo_friend: "none",
    zalo_group: "none",
    zalo_read: "none",
    zalo_write: "none",
    zalo_conversation: "none",
    zalo_profile: "none",
    zalo_auto_reply: "none",
    zalo_quick_message: "none",
    zalo_catalog: "none",
    zalo_bank: "none",
    zalo_cloud: "none",
    zalo_sticker: "none",
    zalo_link: "none",
    zalo_official: "none",
    zalo_inbox: "none",
    zalo_file: "none",
});

/**
 * The calls that skip presence: the one that ends a yield, zalo_official, which uses the official APIs' own logins
 * and never the account's socket, zalo_inbox, which only reads and sets the caller's own agent state, and zalo_file,
 * which only touches the account's upload store on this machine.
 */
const passesRefusal = (tool, args) =>
    (tool === "zalo_profile" && args?.action === "presence_resume") ||
    tool === "zalo_official" ||
    tool === "zalo_inbox" ||
    tool === "zalo_file";

/**
 * The class of one call.
 *
 * @param {string} tool
 * @param {object} [args]
 * @returns {"none"|"fresh"|"socket"|"wait"}
 */
export function presenceClassOf(tool, args) {
    const c = TOOL_PRESENCE[tool];
    if (typeof c === "function") return c(args);
    return c ?? "none";
}

/** An MCP error reply for a refused call: the code first, then the words, as `Error: CODE: …`. */
function refusalReply(e) {
    const text =
        `Error: ${e.code}: ${e.message}` + (e.retryAfterSec !== undefined ? ` (retryAfterSec ${e.retryAfterSec})` : "");
    return {
        content: [
            { type: "text", text },
            {
                type: "text",
                text: JSON.stringify({
                    error: e.message,
                    code: e.code,
                    ...(e.state ? { state: e.state } : {}),
                    ...(e.retryAfterSec !== undefined ? { retryAfterSec: e.retryAfterSec } : {}),
                }),
            },
        ],
        isError: true,
    };
}

/** Add `presence` to a JSON reply (a warming answer); a reply that is not one JSON object is left as it is. */
function withPresence(reply, block) {
    const first = reply?.content?.[0];
    if (!block || reply?.isError || first?.type !== "text") return reply;
    try {
        const body = JSON.parse(first.text);
        if (!body || typeof body !== "object" || Array.isArray(body)) return reply;
        return { ...reply, content: [{ ...first, text: JSON.stringify({ ...body, presence: block }) }] };
    } catch {
        return reply;
    }
}

/**
 * Wrap one tool's handler in the daemon's presence: refused while yielded or signed out, a hold for the call, and the
 * warming behavior of its class.
 *
 * @param {string} tool
 * @param {Function} handler - `(args, ctx) => reply`
 * @param {{admit: Function}} daemonPresence - src/core/daemon-presence.js
 * @returns {Function}
 */
export function presenceGatedHandler(tool, handler, daemonPresence) {
    return async (args, ctx) => {
        if (passesRefusal(tool, args)) return handler(args, ctx);
        const cls = presenceClassOf(tool, args);
        let ticket;
        try {
            ticket = await daemonPresence.admit({ kind: "tool", cls });
        } catch (e) {
            if (e?.code) return refusalReply(e);
            throw e;
        }
        try {
            return withPresence(await handler(args, ctx), ticket.warming);
        } finally {
            ticket.release();
        }
    };
}

/**
 * The tool-layer middleware (./tool-layer.js) that sends every tool through the daemon's presence, or null when the
 * server runs none.
 *
 * @param {object|null} daemonPresence - src/core/daemon-presence.js; null: no presence
 * @returns {import("./tool-layer.js").ToolMiddleware|null}
 */
export function presenceMiddleware(daemonPresence) {
    if (!daemonPresence) return null;
    return { id: "presence", wrap: (name, handler) => presenceGatedHandler(name, handler, daemonPresence) };
}

/**
 * Leased mode (src/core/fleet-lease.js): the tool-layer middleware that refuses every tool with LEASE_LOST once this
 * engine's pool lease of the account has ended (a clock check, no I/O). Outside leased mode: null (nothing wrapped).
 *
 * @param {{env?: NodeJS.ProcessEnv, current?: () => void}} [o]
 * @returns {import("./tool-layer.js").ToolMiddleware|null}
 */
export function leaseMiddleware({ env = process.env, current = assertLeaseCurrent } = {}) {
    if (!leasedMode(env)) return null;
    return {
        id: "lease",
        wrap: (_name, handler) => async (args, ctx) => {
            try {
                current();
            } catch (e) {
                if (e?.code) return refusalReply(e);
                throw e;
            }
            return handler(args, ctx);
        },
    };
}
