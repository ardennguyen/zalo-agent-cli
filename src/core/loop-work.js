/**
 * What this process has been doing on its event loop, for the line a stall of the loop writes (./daemon-log.js): the
 * tools and jobs that ran, how many database statements each made, and how long it stood in the database for them.
 *
 * One statement is nothing, ten thousand are seconds: outside a transaction each one locks the file, looks whether
 * somebody changed it and unlocks it, and on a network file system every one of these is a request to the server. A
 * stall that only says "the loop was blocked" leaves such work to be guessed.
 *
 * Only names are kept, never an argument, an id or a text: the tool with its action, the job, the kind and table of a
 * statement.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

const names = new AsyncLocalStorage();

/** What ran since the last {@link takeWork}: name -> its statements. */
let ran = new Map();
/** Statement kind and table -> how often it ran. */
let kinds = new Map();
/** Since the process started. */
const total = { statements: 0, locks: 0 };

/** Statements told apart at most: a command has nobody who takes them. */
const KINDS_KEPT = 500;
/** Work that named itself nothing. */
const UNNAMED = "unnamed work";
const NAME = /^[a-z][\w .:'-]{0,60}$/i;

function entryOf(name) {
    let e = ran.get(name);
    if (!e) ran.set(name, (e = { statements: 0, locks: 0, ms: 0, heldMs: 0 }));
    return e;
}

/**
 * Run a tool or a job under its name: the statements it makes, also after an `await`, are counted as its own, and how
 * long it ran before it first gave the loop back (all of it, for one that awaits nothing).
 *
 * @template T
 * @param {string} name - a fixed name of ours, never built from a value a caller or Zalo gave
 * @param {() => T} fn
 * @returns {T}
 */
export function working(name, fn) {
    const said = NAME.test(name) ? name : UNNAMED;
    const from = performance.now();
    try {
        return names.run(said, fn);
    } finally {
        const e = entryOf(said);
        e.heldMs = Math.max(e.heldMs, performance.now() - from);
    }
}

/** `SELECT messages`: the verb of a statement and the first table it names. */
function kindOf(sql) {
    const verb = /^\s*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase() ?? "?";
    const table = /\b(?:FROM|INTO|UPDATE|TABLE)\s+(?!SELECT\b)([a-z_]\w*)/i.exec(sql)?.[1];
    return table ? `${verb} ${table}` : verb;
}

/**
 * The tool-layer middleware (../mcp/tool-layer.js) that runs every tool under its name, with its action when it has a
 * fixed list of them.
 *
 * @returns {{id: string, wrap: (name: string, handler: Function, meta: object) => Function}}
 */
export function loopWorkMiddleware() {
    return {
        id: "loop-work",
        wrap: (name, handler, meta) => {
            const actions = new Set(meta?.inputSchema?.shape?.action?.options ?? []);
            return (args, ...rest) =>
                working(actions.has(args?.action) ? `${name} ${args.action}` : name, () => handler(args, ...rest));
        },
    };
}

/**
 * Count one statement (./busy-wait.js).
 *
 * @param {string} sql - its text; what is bound to it is never seen here
 * @param {{alone: boolean, ms?: number}} o - `alone`: in no transaction, so it took and gave back the lock by itself
 */
export function noteStatement(sql, { alone, ms = 0 }) {
    const e = entryOf(names.getStore() ?? UNNAMED);
    const lock = alone ? 1 : 0;
    e.statements++;
    e.locks += lock;
    e.ms += ms;
    total.statements++;
    total.locks += lock;
    if (kinds.size < KINDS_KEPT || kinds.has(sql)) kinds.set(sql, (kinds.get(sql) ?? 0) + 1);
}

/**
 * Count time in the database that belongs to no statement of its own: the steps of a walk over rows.
 *
 * @param {number} ms
 */
export function noteTime(ms) {
    entryOf(names.getStore() ?? UNNAMED).ms += ms;
}

/** Count a transaction: it takes the lock once for all it holds. */
export function noteTransaction() {
    entryOf(names.getStore() ?? UNNAMED).locks++;
    total.locks++;
}

/**
 * The statements this thread has run, and how often it took the database's lock for them.
 *
 * @returns {{statements: number, locks: number}}
 */
export const statementsSoFar = () => ({ ...total });

const longest = (e) => Math.max(e.ms, e.heldMs);

/**
 * What ran since the last call, the longest first, and forget it.
 *
 * @returns {{work: Array<{name: string, statements: number, locks: number, ms: number, heldMs: number}>,
 *   most: {kind: string, times: number}|null}} `ms`: in the database; `heldMs`: at a stretch ({@link working}); `most`:
 *   the statement that ran most often
 */
export function takeWork() {
    const work = [...ran].map(([name, e]) => ({ name, ...e })).sort((a, b) => longest(b) - longest(a));
    let top = null;
    for (const [sql, times] of kinds) if (!top || times > top.times) top = { sql, times };
    ran = new Map();
    kinds = new Map();
    return { work, most: top && { kind: kindOf(top.sql), times: top.times } };
}

const seconds = (ms) => (ms / 1000).toFixed(1);

/** How many names a stall's line gives. */
const NAMED = 4;

/**
 * What ran, in words, for a stall's line: `zalo_list_conversations (12000 statements, 11.8 s in the database)`.
 *
 * @param {ReturnType<typeof takeWork>} taken
 * @returns {string} empty when nothing is known
 */
export function describeWork({ work, most }) {
    const known = work.filter((w) => w.statements || w.name !== UNNAMED);
    if (!known.length) return "";
    const said = known.slice(0, NAMED).map((w) => {
        const db = w.statements
            ? `${w.statements} statement${w.statements === 1 ? "" : "s"}, ${seconds(w.ms)} s in the database`
            : "no statement";
        return `${w.name} (${db}${w.heldMs >= 1000 ? `, ${seconds(w.heldMs)} s at a stretch` : ""})`;
    });
    if (known.length > NAMED) said.push(`${known.length - NAMED} more`);
    const often = most && most.times >= 100 ? `, most often ${most.kind} (${most.times} times)` : "";
    return `running ${said.join(", ")}${often}`;
}
