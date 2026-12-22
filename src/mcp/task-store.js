/**
 * A durable task store for the MCP tasks extension (io.modelcontextprotocol/tasks, @modelcontextprotocol/server
 * ext/tasks): the SDK's TaskStore contract, kept in a small file in the account folder (`mcp-tasks.json`), so a client
 * polling `tasks/get` after a restart of the server still reads the result of a task that finished, and reads a task
 * that was running as `failed` (the server stopped) rather than "not found".
 *
 * The writer side (`handle(taskId)`) has the SDK's InMemoryTaskStore shape: `signal` (aborted by `tasks/cancel`, the
 * TTL or `close`), `status(message)`, `complete(result)`, `fail(error)`. This server never asks for input inside a
 * task (a guarded action asks in the tool call itself), so `requireInput` refuses and `update` only acknowledges.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** The file the tasks are kept in, in the account folder. */
export const TASKS_FILE = "mcp-tasks.json";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const STOPPED = "The server stopped while this task ran; what it stored up to then is kept. Start it again.";

/**
 * @param {{file?: string|null, now?: () => number, createTaskId?: () => string}} [o] - `file`: where the tasks are
 *   kept (null: in memory only)
 */
export class FileTaskStore {
    #tasks = new Map();
    #aborts = new Map();
    #file;
    #now;
    #createTaskId;

    constructor({ file = null, now = () => Date.now(), createTaskId = () => randomUUID() } = {}) {
        this.#file = file;
        this.#now = now;
        this.#createTaskId = createTaskId;
        this.#load();
    }

    #load() {
        if (!this.#file || !existsSync(this.#file)) return;
        try {
            const list = JSON.parse(readFileSync(this.#file, "utf8"))?.tasks;
            for (const t of Array.isArray(list) ? list : []) {
                if (!t?.taskId) continue;
                if (!TERMINAL.has(t.status)) {
                    t.status = "failed";
                    t.error = { code: -32603, message: STOPPED };
                    t.statusMessage = STOPPED;
                    t.lastUpdatedAt = this.#now();
                }
                this.#tasks.set(t.taskId, t);
            }
            this.#purgeExpired();
        } catch (e) {
            console.error(`[task-store] the kept tasks could not be read (${e.message}); starting with none`);
        }
    }

    #persist() {
        if (!this.#file) return;
        try {
            const tmp = `${this.#file}.tmp`;
            writeFileSync(tmp, JSON.stringify({ v: 1, tasks: [...this.#tasks.values()] }), { mode: 0o600 });
            renameSync(tmp, this.#file);
        } catch (e) {
            console.error(`[task-store] the tasks could not be kept (${e.message})`);
        }
    }

    #purgeExpired() {
        const now = this.#now();
        for (const [id, t] of this.#tasks) {
            if (t.ttlMs !== null && t.createdAt + t.ttlMs <= now) {
                this.#aborts.get(id)?.abort(new Error(`Task "${id}" expired`));
                this.#aborts.delete(id);
                this.#tasks.delete(id);
            }
        }
    }

    #lookup(taskId, access) {
        this.#purgeExpired();
        const t = this.#tasks.get(taskId);
        if (!t) return undefined;
        if (t.principal !== undefined && t.principal !== access?.principal) return undefined;
        return t;
    }

    #snapshot(t) {
        const base = {
            taskId: t.taskId,
            status: t.status,
            ...(t.statusMessage !== undefined && { statusMessage: t.statusMessage }),
            createdAt: new Date(t.createdAt).toISOString(),
            lastUpdatedAt: new Date(t.lastUpdatedAt).toISOString(),
            ttlMs: t.ttlMs,
            ...(t.pollIntervalMs !== undefined && { pollIntervalMs: t.pollIntervalMs }),
        };
        if (t.status === "completed") return { ...base, result: t.result ?? { content: [] } };
        if (t.status === "failed") return { ...base, error: t.error ?? { code: -32603, message: "Task failed" } };
        return base;
    }

    /** @param {import("@modelcontextprotocol/server/ext/tasks").CreateTaskParams} params */
    async create(params) {
        if (params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs < 0))
            throw new RangeError(`ttlMs must be a non-negative integer or null, got ${params.ttlMs}`);
        const now = this.#now();
        const t = {
            taskId: this.#createTaskId(),
            ...(params.principal !== undefined && { principal: params.principal }),
            ...(params.context !== undefined && { context: params.context }),
            status: "working",
            createdAt: now,
            lastUpdatedAt: now,
            ttlMs: params.ttlMs,
            ...(params.pollIntervalMs !== undefined && { pollIntervalMs: params.pollIntervalMs }),
        };
        this.#tasks.set(t.taskId, t);
        this.#aborts.set(t.taskId, new AbortController());
        // Durable before it resolves: a `tasks/get` right after `create` finds it.
        this.#persist();
        return this.#snapshot(t);
    }

    async get(taskId, access) {
        const t = this.#lookup(taskId, access);
        return t ? this.#snapshot(t) : undefined;
    }

    async update(taskId, _inputResponses, access) {
        return this.#lookup(taskId, access) !== undefined;
    }

    async cancel(taskId, access) {
        const t = this.#lookup(taskId, access);
        if (!t) return false;
        if (TERMINAL.has(t.status)) return true;
        t.status = "cancelled";
        t.lastUpdatedAt = this.#now();
        this.#aborts.get(taskId)?.abort(new Error(`Task "${taskId}" was cancelled`));
        this.#aborts.delete(taskId);
        this.#persist();
        return true;
    }

    /** The context recorded at creation. */
    context(taskId) {
        return this.#tasks.get(taskId)?.context;
    }

    /**
     * The writer handle of a task this store holds.
     *
     * @param {string} taskId
     */
    handle(taskId) {
        const t = this.#tasks.get(taskId);
        if (!t) throw new Error(`Task "${taskId}" not found`);
        if (!this.#aborts.has(taskId)) {
            const ac = new AbortController();
            if (TERMINAL.has(t.status)) ac.abort(new Error(`Task "${taskId}" has ended`));
            this.#aborts.set(taskId, ac);
        }
        const signal = this.#aborts.get(taskId).signal;
        const live = () => {
            const cur = this.#tasks.get(taskId);
            return cur && !TERMINAL.has(cur.status) ? cur : undefined;
        };
        const settle = (cur) => {
            cur.lastUpdatedAt = this.#now();
            this.#aborts.delete(taskId);
            this.#persist();
        };
        return {
            taskId,
            signal,
            status: async (message) => {
                const cur = live();
                if (!cur) return;
                cur.statusMessage = String(message).slice(0, 500);
                cur.lastUpdatedAt = this.#now();
                this.#persist();
            },
            requireInput: () => Promise.reject(new Error("this server asks for no input inside a task")),
            complete: async (result) => {
                const cur = live();
                if (!cur) return;
                cur.status = "completed";
                cur.result = result;
                settle(cur);
            },
            fail: async (error) => {
                const cur = live();
                if (!cur) return;
                cur.status = "failed";
                cur.error = {
                    code: error.code,
                    message: error.message,
                    ...(error.data !== undefined && { data: error.data }),
                };
                cur.statusMessage = error.message;
                settle(cur);
            },
        };
    }

    /** Stop every running task's signal (shutdown, tests). */
    close() {
        for (const ac of this.#aborts.values()) ac.abort(new Error("the store closed"));
        this.#aborts.clear();
    }
}
