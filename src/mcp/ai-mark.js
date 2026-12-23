/**
 * Where the AI mark goes in the tools other than zalo_send_message that write text people read, when
 * `routing.aiMarkRequired` asks for it (src/core/routing-policy.js markFor): a note, a reminder's title, a poll's
 * question and the options added to one, the message of a friend request, an auto-reply, and the messages of an
 * Official Account or a Zalo Bot sent through zalo_official. zalo_send_message marks its own text and captions, always.
 *
 * What takes no mark: a send with no text of its own (a sticker, a voice message, a contact or bank card, a GIF, a file
 * without a caption on a Zalo Bot), a forward (someone else's message, as it was), a ZBS template (Zalo approved its
 * words), an OA article, a transfer note, names and profile fields (a group's, a label's, a catalog's, the account's
 * bio), a saved quick message (the owner sends it himself) and a report to Zalo.
 */

/** zalo_official's commands that send text, with the argument (by position) or option that holds it. */
const OFFICIAL_TEXT = Object.freeze({
    "oa msg text": { arg: 1 },
    "oa msg image": { option: "caption" },
    "oa msg gif": { option: "caption" },
    "oa msg request-info": { option: "title" },
    "oa msg anonymous": { option: "text" },
    "oa group send": { arg: 1 },
    "bot send": { arg: 1 },
    "bot send-photo": { option: "caption" },
    "bot send-file": { option: "caption" },
});

/** Style runs given as inline JSON, moved by `n`; anything else (a file's path) as it was. */
function shiftRuns(value, n) {
    let runs;
    try {
        runs = JSON.parse(String(value));
    } catch {
        return value;
    }
    if (!Array.isArray(runs)) return value;
    return JSON.stringify(runs.map((r) => (Number.isFinite(r?.start) ? { ...r, start: r.start + n } : r)));
}

const has = (v) => (typeof v === "string" ? v !== "" : typeof v === "number");
const bareKey = (k) => String(k).replace(/^-+/, "");

/** One field of a tool's arguments marked, when it holds text. */
const field = (args, key, put, where) => (has(args[key]) ? { ...args, [key]: put(String(args[key]), where) } : args);

/** What an answer to no one in particular is marked by: the agent's own voice, never the sender's it is working for. */
const OTHERS = Object.freeze({ others: true });

const TOOLS = {
    zalo_friend: (a, put) => (a.action === "send" ? field(a, "message", put, { threadId: a.userId }) : a),
    zalo_reminder: (a, put) =>
        a.action === "create" || a.action === "edit" ? field(a, "title", put, { threadId: a.threadId }) : a,
    zalo_note: (a, put) =>
        a.action === "create" || a.action === "edit" ? field(a, "title", put, { threadId: a.groupId }) : a,
    zalo_poll: (a, put) => {
        if (a.action === "create") return field(a, "question", put, { threadId: a.groupId });
        // An option added later stands on its own in someone's poll.
        if (a.action === "add_options" && Array.isArray(a.options))
            return { ...a, options: a.options.map((o) => put(String(o))) };
        return a;
    },
    zalo_auto_reply: (a, put) =>
        a.action === "create" || a.action === "update" ? field(a, "content", put, OTHERS) : a,
    zalo_write: (a, put) => {
        if (a.name !== "topic-create" && a.name !== "topic-update") return a;
        let params = a.args?.params;
        const asText = typeof params === "string";
        if (asText) {
            try {
                params = JSON.parse(params);
            } catch {
                return a; // refused by the call itself
            }
        }
        if (!params || typeof params !== "object" || Array.isArray(params)) return a;
        const marked = field(params, "title", put, { threadId: a.args.groupId });
        return { ...a, args: { ...a.args, params: asText ? JSON.stringify(marked) : marked } };
    },
    zalo_official: (a, put) => {
        const spec = OFFICIAL_TEXT[a.command];
        if (!spec) return a;
        if (spec.arg !== undefined) {
            const text = a.args?.[spec.arg];
            if (!has(text)) return a;
            const out = put(String(text), OTHERS);
            const n = out.length - String(text).length;
            const options = Object.fromEntries(
                Object.entries(a.options ?? {}).map(([k, v]) =>
                    n > 0 && ["text-styles", "textStyles"].includes(bareKey(k)) ? [k, shiftRuns(v, n)] : [k, v],
                ),
            );
            return { ...a, args: a.args.with(spec.arg, out), ...(a.options && { options }) };
        }
        const key = Object.keys(a.options ?? {}).find((k) => bareKey(k) === spec.option);
        return key ? { ...a, options: field(a.options, key, put, OTHERS) } : a;
    },
};

/** The tools {@link markToolArgs} knows. */
export const MARKED_TOOLS = Object.freeze(new Set(Object.keys(TOOLS)));

/**
 * A tool call's arguments with the mark in front of the text people will read.
 *
 * @param {string} name - the tool
 * @param {object} args - its arguments
 * @param {(text: string, where?: {threadId?: string|null, others?: boolean}) => string} put - marks one text, for the
 *   conversation it goes to (`others`: for anyone, whoever the caller is answering)
 * @returns {object} the same object when nothing was marked
 */
export function markToolArgs(name, args, put) {
    return args && typeof args === "object" && TOOLS[name] ? TOOLS[name](args, put) : args;
}
