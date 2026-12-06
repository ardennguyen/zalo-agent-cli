/**
 * The bot worker's own process: forked by an account's daemon (./channel.js) beside its personal session, so a slow
 * Bot API or a long poll never holds the listener, and a crash here never takes the personal session down. It talks
 * to the daemon over the fork's IPC channel only, and ends when the daemon does (its channel closes).
 *
 * From the daemon:  {type: "config", bots, events}   the bots to run, with their tokens (never in argv or env)
 *                   {type: "gate", open, reason}     the login-health gate
 *                   {type: "nudge"}                  pull the event stream now
 *                   {type: "delivered", id, stored, leaseLost}   the answer to one update
 *                   {type: "stop"}
 * To the daemon:    {type: "ready"}
 *                   {type: "update", id, slug, update, source, eventId?}
 *                   {type: "status", status}
 *                   {type: "applied", slug, tokenKey, mode, urlHash, claim}   the mode was set at Zalo
 *                   {type: "takenOver", slug, tokenKey, host, claimDone}      another app holds the bot
 *                   {type: "log", line}
 *
 * Nothing it says holds a token: the client redacts every message it makes (./api.js), and the status names none.
 */
import { createBotClient } from "./api.js";
import { createBotWorker, createEventStream } from "./worker.js";

/** How long the daemon may take to store one update before it counts as not stored. */
const DELIVER_TIMEOUT_MS = 60_000;

/**
 * Run the worker on this process's IPC channel.
 *
 * @param {{send: (m: object) => void, on: (ev: string, fn: Function) => void, exit: (code: number) => void,
 *   accountId: string}} io
 * @returns {ReturnType<typeof createBotWorker>}
 */
export function runWorkerProcess(io) {
    const pending = new Map(); // id -> resolve
    let seq = 0;
    const send = (m) => {
        try {
            io.send(m);
        } catch {
            /* the daemon is gone: the disconnect ends this process */
        }
    };
    const worker = createBotWorker({
        createClient: (token) => createBotClient({ token }),
        createStream: ({ url, secret }) => createEventStream({ url, secret, accountId: io.accountId }),
        deliver: (item) =>
            new Promise((resolve) => {
                const id = ++seq;
                const timer = setTimeout(() => {
                    pending.delete(id);
                    // Never silent: a busy daemon (a long sync stage) looked exactly like a lost event.
                    send({
                        type: "log",
                        line: `[bots] ${item.slug}: the daemon did not store an update within ${DELIVER_TIMEOUT_MS / 1000}s; it counts as not stored`,
                    });
                    resolve({ stored: false });
                }, DELIVER_TIMEOUT_MS);
                timer.unref?.();
                pending.set(id, (r) => {
                    clearTimeout(timer);
                    resolve(r);
                });
                send({ type: "update", id, ...item });
            }),
        onStatus: (status) => send({ type: "status", status }),
        onApplied: (m) => send({ type: "applied", ...m }),
        onTakenOver: (m) => send({ type: "takenOver", ...m }),
        log: (line) => send({ type: "log", line }),
    });
    io.on("message", (m) => {
        if (!m || typeof m !== "object") return;
        if (m.type === "config") worker.configure({ bots: m.bots ?? [], events: m.events ?? null });
        else if (m.type === "gate") worker.setGate({ open: m.open, reason: m.reason });
        else if (m.type === "nudge") worker.nudge();
        else if (m.type === "delivered") {
            const done = pending.get(m.id);
            pending.delete(m.id);
            done?.({ stored: m.stored === true, leaseLost: m.leaseLost === true });
        } else if (m.type === "stop") {
            worker.stop();
            io.exit(0);
        }
    });
    io.on("disconnect", () => {
        worker.stop();
        io.exit(0);
    });
    send({ type: "ready" });
    return worker;
}

// Run when forked (an IPC channel is there); imported by a test, it does nothing.
if (typeof process.send === "function" && process.env.ZALO_ZBOT_WORKER === "1") {
    runWorkerProcess({
        send: (m) => process.send(m),
        on: (ev, fn) => process.on(ev, fn),
        exit: (code) => process.exit(code),
        accountId: String(process.env.ZALO_ZBOT_ACCOUNT ?? ""),
    });
}
