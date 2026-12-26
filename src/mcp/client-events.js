/**
 * What a chat client on this server needs beside the incoming messages (`clientEvents`, src/core/deploy-policy.js; off
 * by default), added to the live buffer and to nothing else:
 *
 * - every message the account sends itself, on a device or through the engine, as a message marked `isSelf: true` with
 *   its `sentFrom`;
 * - a live reaction, as a system event `reaction` (ids only: the counts are in zalo_get_history);
 * - a conversation read or marked unread on another device, as a system event `read_state` (ids only);
 * - someone typing or sending a file, as a system event `typing` (ids only), which is gone after Zalo's own time;
 * - after a catch-up, how many messages came back and whether some may still be missing, as a system event `coverage`
 *   (counts and times only, #86). A client reads the messages themselves from the history.
 *
 * The router, the agents' calls and the webhook go on as without it: each entry is marked `forClient`, and the buffer
 * gives those only to a reader that asks for them (src/mcp/message-buffer.js): the account owner's own connection, bound
 * to no agent, and `mcp wait --client-events`. Any other reader neither gets them nor wakes for them. A message the
 * router put in the buffer itself (My Documents, a call by the owner) is not added a second time.
 *
 * The watch filter applies; the noise filter (stickers, a lone emoji) does not, as it spares agents. A hidden chat's
 * message is left out under `exclude`, and the tools show it without content under `contentless`; its events come only
 * under `include`, and its messages count in `coverage` only then.
 */
import { isAlarmingGap } from "../core/listener-lifecycle.js";

/** How long Zalo shows someone as typing, or as sending a file, after the last word of it. */
export const TYPING_MS = Object.freeze({ typing: 10_000, fsending: 20_000 });

const iso = (ts) => new Date(ts).toISOString();

/**
 * @param {object} o
 * @param {{push: Function, pushSystem: Function}} o.buffer
 * @param {() => boolean} o.enabled - read at each event, so a policy change counts from the next one
 * @param {string} o.ownId
 * @param {(threadId: string, threadType: "dm"|"group") => boolean} o.watches
 * @param {() => "exclude"|"contentless"|"include"} o.hiddenMode
 * @param {(threadId: string) => boolean} o.isHidden
 * @returns {{own: (view: object, more?: object) => boolean, reaction: (reaction: object, stored: object) => boolean,
 *   readState: (change: object) => boolean, typing: (event: object) => boolean,
 *   coverage: (told: {messages?: Array<{threadId: string, isGroup: boolean, ts: number}>, pending?: object[]}) => boolean}}
 *   each says whether it added something
 */
export function createClientEvents({ buffer, enabled, ownId, watches, hiddenMode, isHidden }) {
    const shown = (threadId, threadType) =>
        watches(threadId, threadType) && (hiddenMode() === "include" || !isHidden(threadId));
    /** The gaps the last `coverage` event named, so the same ones are not told after every catch-up. */
    let toldPending = "";

    return {
        /** One of the account's own messages, as normalizeMessage gives it. */
        own(view, more = {}) {
            if (!enabled() || !watches(view.threadId, view.threadType)) return false;
            if (hiddenMode() === "exclude" && isHidden(view.threadId)) return false;
            buffer.push(view.threadId, {
                ...view,
                ...more,
                isSelf: true,
                senderId: String(ownId),
                forClient: true,
            });
            return true;
        },

        /** A live reaction, with what storing it did: a tap already counted changed nothing and is no event. */
        reaction(reaction, stored) {
            const threadId = String(reaction?.threadId ?? "");
            const threadType = reaction?.isGroup ? "group" : "dm";
            if (!enabled() || !threadId || !stored?.stored || !stored.changed || !shown(threadId, threadType))
                return false;
            const from = reaction?.data?.uidFrom ?? reaction?.uidFrom ?? null;
            const isSelf = Boolean(reaction.isSelf) || String(from) === "0" || String(from) === String(ownId);
            const msgIds = (stored.msgIds ?? []).filter((id) => id && String(id) !== "0").map(String);
            buffer.pushSystem({
                type: "reaction",
                threadId,
                threadType,
                msgIds,
                userId: isSelf ? String(ownId) : from === null ? null : String(from),
                isSelf,
                removed: Boolean(stored.removing),
                forClient: true,
                text: `Reaction ${stored.removing ? "removed from" : "on"} message ${msgIds.join(", ") || "?"} in ${threadId}`,
            });
            return true;
        },

        /** A stored change of the read state (src/core/read-state.js); a pin is not one. */
        readState(change) {
            if (!enabled() || (change?.kind !== "read" && change?.kind !== "unread_mark")) return false;
            const threadId = String(change.threadId);
            const threadType = change.isGroup ? "group" : "dm";
            if (!shown(threadId, threadType)) return false;
            const read = change.kind === "read";
            buffer.pushSystem({
                type: "read_state",
                threadId,
                threadType,
                lastReadMsgId: read ? String(change.lastReadMsgId) : null,
                marked: read ? null : Boolean(change.marked),
                forClient: true,
                text: read
                    ? `Read up to message ${change.lastReadMsgId} in ${threadId}`
                    : `${change.marked ? "Marked unread" : "Unread mark cleared"}: ${threadId}`,
            });
            return true;
        },

        /** Someone else typing or sending a file (the listener's `typing` event; this account's own never comes). */
        typing(event) {
            const threadId = String(event?.threadId ?? "");
            const userId = String(event?.data?.uid ?? "");
            const threadType = event?.type === 1 ? "group" : "dm";
            if (!enabled() || !threadId || !userId || event.isSelf || !shown(threadId, threadType)) return false;
            const action = event.action === "fsending" ? "fsending" : "typing";
            buffer.pushMoment(
                `typing:${threadId}:${userId}`,
                {
                    type: "typing",
                    threadId,
                    threadType,
                    userId,
                    action,
                    forClient: true,
                    text: `${action === "fsending" ? "Sending a file" : "Typing"}: ${userId} in ${threadId}`,
                },
                TYPING_MS[action],
            );
            return true;
        },

        /**
         * A catch-up is over (src/core/self-heal.js `onCoverage`): an event when messages came back, or when the gaps
         * still pending are not those of the last event. A planned idle window is no gap to tell of.
         */
        coverage({ messages = [], pending = [] } = {}) {
            if (!enabled()) return false;
            const times = messages
                .filter((m) => shown(m.threadId, m.isGroup ? "group" : "dm"))
                .map((m) => Number(m.ts) || 0);
            const gaps = pending.filter(isAlarmingGap);
            const key = gaps.map((g) => `${g.fromTs}-${g.toTs}`).join(",");
            if (!times.length && key === toldPending) return false;
            toldPending = key;
            const known = times.filter((t) => t > 0);
            const span = (list, pick) => (list.length ? list.reduce((a, b) => pick(a, b)) : null);
            const pendingFromTs = span(
                gaps.map((g) => Number(g.fromTs)),
                Math.min,
            );
            const pendingToTs = span(
                gaps.map((g) => Number(g.toTs)),
                Math.max,
            );
            buffer.pushSystem({
                type: "coverage",
                recovered: times.length,
                recoveredFromTs: span(known, Math.min),
                recoveredToTs: span(known, Math.max),
                pending: gaps.length,
                pendingFromTs,
                pendingToTs,
                forClient: true,
                text:
                    `${times.length} missed message(s) came back; ` +
                    (gaps.length
                        ? `messages between ${iso(pendingFromTs)} and ${iso(pendingToTs)} may still be missing (${gaps.length} gap(s))`
                        : "no gap is left"),
            });
            return true;
        },
    };
}
