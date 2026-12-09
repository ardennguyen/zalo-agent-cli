/**
 * The open calls of one account (the call-based model, src/core/access.js): a message that calls a responder, or that
 * the route rules hand to it, opens a call for that responder in that conversation, at the caller's level. The call is
 * the permission: the responder may read the conversation and answer there while the call is open. It closes when the
 * responder says its turn is done (`zalo_inbox` action `done`), or on a safety stop after a long silence
 * ({@link CALL_IDLE_MS}, never a setting), or at the latest {@link CALL_MAX_MS} after it opened. Nothing is granted
 * beyond an open call: no conversation stays a responder's after its call closed.
 *
 * A call binds the connection that picked it up (`pickedBy`: it read the call's message, or named the call), never
 * another connection of the same agent; one nobody picked up yet binds the agent's own connection (its credential),
 * the one its messages are handed to (owner, 2026-12-09: the Companion and routed agents are available any time).
 *
 * Kept with the routing state (routing-state.json) so a restart never turns an open customer's call into the owner's
 * rights (a responder with no call acts for the owner).
 */
import { randomBytes } from "node:crypto";

/** The safety stop: a call with no activity this long closes. */
export const CALL_IDLE_MS = 30 * 60_000;
/** The longest a call stays open, however busy. */
export const CALL_MAX_MS = 6 * 3600_000;
/** The most calls kept open at once (the oldest closes first past it). */
export const MAX_OPEN_CALLS = 10_000;

/**
 * @param {{now?: () => number, onChange?: () => void, onClose?: (call: object, reason: string) => void,
 *   idleMs?: number, maxMs?: number}} [o]
 */
export function createCalls({
    now = Date.now,
    onChange = () => {},
    onClose = () => {},
    idleMs = CALL_IDLE_MS,
    maxMs = CALL_MAX_MS,
} = {}) {
    const calls = new Map(); // id -> call
    const expired = (c, t = now()) => t - c.lastAt >= idleMs || t - c.openedAt >= maxMs;
    const closeOne = (c, reason) => {
        if (!calls.delete(c.id)) return;
        try {
            onClose(c, reason);
        } catch {
            /* the audit sink's own problem */
        }
    };
    const sweep = () => {
        const t = now();
        let changed = false;
        for (const c of [...calls.values()])
            if (expired(c, t)) {
                closeOne(c, "safety");
                changed = true;
            }
        if (changed) onChange();
    };
    const view = (c) => ({ ...c, msgIds: [...c.msgIds], ...(c.pickedBy ? { pickedBy: [...c.pickedBy] } : {}) });

    return {
        /**
         * Open a call (or, for the same responder, conversation and caller, keep the open one going with this
         * message: one call per caller and conversation at a time; its level follows the latest message).
         *
         * @param {{responder: string, threadId: string, threadType?: string, msgId?: string|null,
         *   callerId?: string|null, owner: boolean, level: string, group?: string|null, by?: string}} p
         * @returns {object} the call
         */
        open(p) {
            sweep();
            const t = now();
            const thread = String(p.threadId);
            const caller = p.callerId === null || p.callerId === undefined ? null : String(p.callerId);
            let c = [...calls.values()].find(
                (x) => x.responder === p.responder && x.threadId === thread && x.callerId === caller,
            );
            if (c) {
                Object.assign(c, { lastAt: t, level: p.level, owner: Boolean(p.owner), group: p.group ?? null });
                if (p.msgId) c.msgIds.push(String(p.msgId));
                if (c.msgIds.length > 50) c.msgIds.splice(0, c.msgIds.length - 50);
            } else {
                c = {
                    id: `c${randomBytes(6).toString("hex")}`,
                    responder: p.responder,
                    threadId: thread,
                    threadType: p.threadType === "group" ? "group" : "dm",
                    callerId: caller,
                    owner: Boolean(p.owner),
                    level: p.level,
                    group: p.group ?? null,
                    by: p.by ?? null,
                    msgIds: p.msgId ? [String(p.msgId)] : [],
                    openedAt: t,
                    lastAt: t,
                };
                calls.set(c.id, c);
                if (calls.size > MAX_OPEN_CALLS) closeOne(calls.values().next().value, "safety");
            }
            onChange();
            return view(c);
        },
        /** One open call, or null. */
        get(id) {
            const c = calls.get(String(id ?? ""));
            if (!c) return null;
            if (expired(c)) {
                closeOne(c, "safety");
                onChange();
                return null;
            }
            return view(c);
        },
        /** A responder's open calls. */
        ofResponder(responder) {
            sweep();
            return [...calls.values()].filter((c) => c.responder === responder).map(view);
        },
        /** A connection picked the call up (read its message, or named it): the call binds that connection. */
        pickUp(id, connection) {
            const c = calls.get(String(id ?? ""));
            if (!c || expired(c) || !connection) return;
            c.pickedBy ??= [];
            if (c.pickedBy.includes(String(connection))) return;
            c.pickedBy.push(String(connection));
            if (c.pickedBy.length > 20) c.pickedBy.shift();
            onChange();
        },
        /** The responder is working on a call: its safety stop starts again. */
        touch(id) {
            const c = calls.get(String(id ?? ""));
            if (c && !expired(c)) c.lastAt = now();
        },
        /**
         * Close a responder's calls: one (`callId`), those in one conversation (`threadId`), or all of them. With
         * `lastMsgId`, a call whose newest message is another one stays open (a message came on it after the turn
         * that is ending: the responder still has to answer it).
         *
         * @returns {object[]} the calls closed
         */
        close(responder, { callId = null, threadId = null, lastMsgId = null, reason = "done" } = {}) {
            sweep();
            const out = [];
            for (const c of [...calls.values()]) {
                if (c.responder !== responder) continue;
                if (callId && c.id !== callId) continue;
                if (threadId !== null && threadId !== undefined && c.threadId !== String(threadId)) continue;
                if (lastMsgId !== null && lastMsgId !== undefined && c.msgIds.at(-1) !== String(lastMsgId)) continue;
                closeOne(c, reason);
                out.push(view(c));
            }
            if (out.length) onChange();
            return out;
        },
        /** Close every call of a responder that left the account. */
        forgetResponder(responder) {
            return this.close(responder, { reason: "gone" }).length > 0;
        },
        /** Every responder with an open call. */
        responders() {
            sweep();
            return new Set([...calls.values()].map((c) => c.responder));
        },
        /** Every open call. */
        list() {
            sweep();
            return [...calls.values()].map(view);
        },
        sweep,
        /** What to save (open calls only). */
        snapshot() {
            sweep();
            return [...calls.values()].map(view);
        },
        /** Put saved calls back, leaving out what expired meanwhile. */
        restore(list) {
            const t = now();
            for (const c of Array.isArray(list) ? list : []) {
                if (!c || typeof c.id !== "string" || typeof c.responder !== "string") continue;
                if (!Number.isFinite(c.openedAt) || !Number.isFinite(c.lastAt)) continue;
                const call = { ...c, threadId: String(c.threadId), msgIds: Array.isArray(c.msgIds) ? c.msgIds : [] };
                if (!expired(call, t)) calls.set(call.id, call);
            }
        },
    };
}
