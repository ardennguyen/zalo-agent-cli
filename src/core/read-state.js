/**
 * Read state that other devices report, which the listener's events leave out: how far the
 * account has read each conversation, and which conversations the human
 * marked unread by hand.
 *
 * Without it, a conversation the human already read on the phone still looks
 * unread to the cache, to `conv` and to the MCP, and a bot answers or
 * escalates a thread the human has handled. Two server messages carry it:
 *
 * 1. `clearUnreads` rows, `{idTo, isGroup, lastMsgId, lastCliMsgId, type, sct, ts}`.
 *    They arrive on their own cmds -- 504 CLEAR_UNREADS_1_1 and 524
 *    CLEAR_UNREADS_GROUP -- and as a field of every chat envelope
 *    (501/502/521/522) and offline-queue page (510/511). A row says the
 *    account has read conversation `idTo` through message `lastMsgId`, on some
 *    device: it is keyed `isGroup ? "g" + idTo : idTo`, and every
 *    message at or before `lastMsgId` is read. A row with `type`
 *    2 and `sct` 1, 2 or 3 reports a folder or the message-request box as
 *    seen, not a conversation, and a `lastMsgId` of 0 reads nothing; both
 *    are skipped.
 *
 * 2. The 601 control push with `act_type: "mark_unread"`: the manual unread
 *    flag, set on another device (`act: "add"`, content
 *    `{convsGroup: [{id, cliMsgId, fromUid, ts}], convsUser: [...]}`) or
 *    cleared (`act: "remove"`, content `{convsGroup: [id], convsUser: [id]}`).
 *    The content is a JSON string on the control's `content`. The listener's 601 events cover only
 *    the upload, `group` and `fr` controls.
 *
 * Cmd 613 carries `clearUnreads` too, on the reaction path: reactions seen,
 * not messages read. It is read separately, as the reaction marks below.
 *
 * 3. Unread reactions, for `conv read`'s react_seen (src/core/receipts.js). A reaction someone else makes
 *    (612 live, 610/611 the offline queues; `uidFrom` not "0") moves the conversation's `reactUnreadId` to the
 *    reaction's own msgId; a 613 `clearUnreads` row moves `reactSeenId`. Unverified: no live 613 after a react_seen has
 *    been captured.
 *
 * What is stored: `conv_state.lastReadMsgId`/`lastReadTs`, which only move
 * forward (db.js `recordReadWatermark`), and `unreadMarked`/`unreadMarkedAt`,
 * which the next `sync` also reconciles (./sync-v2/conv-state.js). The
 * listener is this module's only caller: it reads and stores, and never sends.
 *
 * Not yet measured live: which of these cmds a read on the phone arrives on,
 * and whether our own `conv read` is echoed back to the listener.
 */
import {
    getConvState,
    getRecentThreads,
    recordReactionMark,
    recordReadWatermark,
    runInTransaction,
    upsertConvState,
} from "./db.js";
import { behindOthers, whenFree } from "./busy-writes.js";
import { resolveLossyThreadId } from "./sync-v2/conv-state.js";

/** Every envelope that can carry `clearUnreads` rows. */
export const CLEAR_UNREADS_CMDS = Object.freeze([501, 502, 504, 510, 511, 521, 522, 524]);

/** The reaction pushes (612 live, 610 and 611 the offline queues) and the reaction-seen push (613). */
export const REACTION_CMDS = Object.freeze([610, 611, 612]);
export const CMD_REACTIONS_SEEN = 613;

/**
 * The newest reaction someone else made in each conversation of one reaction frame.
 *
 * @param {object|null} data - a decoded 610/611/612 frame's `data`
 * @param {string} [ownId]
 * @returns {Array<{threadId: string, isGroup: boolean, reactionId: string}>}
 */
export function unreadReactionsFrom(data, ownId = "") {
    const newest = new Map();
    for (const [key, isGroup] of [
        ["reacts", false],
        ["reactGroups", true],
    ]) {
        for (const r of Array.isArray(data?.[key]) ? data[key] : []) {
            const from = String(r?.uidFrom ?? "");
            if (!from || from === "0" || (ownId && from === String(ownId))) continue;
            const id = String(r?.msgId ?? "");
            if (!/^\d+$/.test(id)) continue;
            const threadId = isGroup ? String(r?.idTo ?? "") : from;
            if (!/^\d+$/.test(threadId)) continue;
            const k = `${isGroup ? "g" : "u"}${threadId}`;
            const cur = newest.get(k);
            if (!cur || BigInt(id) > BigInt(cur.reactionId)) newest.set(k, { threadId, isGroup, reactionId: id });
        }
    }
    return [...newest.values()];
}

/** The control push; `mark_unread` is one of its `act_type`s. */
export const CMD_PUSH_CTRL = 601;

/**
 * JSON.parse that keeps long integers exact.
 *
 * A thread id is 19 digits, past Number.MAX_SAFE_INTEGER, and a bare number
 * that long comes out of JSON.parse already rounded -- the unread-mark list's
 * trap (./sync-v2/conv-state.js). Every integer literal of 16 or more digits
 * outside a string is read as a string instead.
 *
 * @param {string} text
 * @returns {*}
 */
export function parseKeepingIds(text) {
    // Strings are matched first and kept as they are, so digits inside one are
    // never touched; the lookarounds keep a fraction or exponent intact.
    const quoted = String(text).replace(/("(?:[^"\\]|\\.)*")|(?<![\d.])(-?\d{16,})(?![.eE\d])/g, (m, str, num) =>
        str === undefined ? `"${num}"` : str,
    );
    return JSON.parse(quoted);
}

/**
 * A conversation id as an exact string, or null when it cannot be known.
 *
 * A number the JSON already rounded is matched against the cached threads,
 * as the unread-mark sync does, and dropped when no single thread matches.
 *
 * @param {*} raw
 * @param {boolean} isGroup
 * @param {() => Array<{threadId: string, type: string}>} threads
 * @returns {string|null}
 */
function exactThreadId(raw, isGroup, threads) {
    if (typeof raw === "string") return /^\d+$/.test(raw) ? raw : null;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
    if (Number.isSafeInteger(raw)) return String(raw);
    return resolveLossyThreadId(raw, threads(), isGroup ? "group" : "dm").threadId;
}

/** Cached threads, loaded once per frame and only when a rounded id needs them. */
function lazyThreads() {
    let list = null;
    return () => {
        if (!list) list = getRecentThreads(100000).map((t) => ({ threadId: String(t.threadId), type: t.type }));
        return list;
    };
}

/**
 * The conversation reads in one envelope.
 *
 * @param {object|null} data - a decoded frame's `data`
 * @param {() => Array<{threadId: string, type: string}>} [threads] - cached threads, for a rounded id
 * @returns {Array<{threadId: string, isGroup: boolean, lastMsgId: string, lastCliMsgId: string|null, ts: number|null}>}
 */
export function readMarksFrom(data, threads = lazyThreads()) {
    const rows = Array.isArray(data?.clearUnreads) ? data.clearUnreads : [];
    const out = [];
    for (const row of rows) {
        if (!row || typeof row !== "object") continue;
        // A folder or the request box being seen, not a conversation.
        if (Number(row.type) === 2 && [1, 2, 3].includes(Number(row.sct))) continue;
        const lastMsgId = String(row.lastMsgId ?? "");
        if (!/^\d+$/.test(lastMsgId) || BigInt(lastMsgId) === 0n) continue;
        const isGroup = Number(row.isGroup) === 1;
        const threadId = exactThreadId(row.idTo, isGroup, threads);
        if (!threadId) continue;
        const ts = Number(row.ts);
        out.push({
            threadId,
            isGroup,
            lastMsgId,
            lastCliMsgId: row.lastCliMsgId === undefined || row.lastCliMsgId === null ? null : String(row.lastCliMsgId),
            ts: Number.isFinite(ts) && ts > 0 ? ts : null,
        });
    }
    return out;
}

/**
 * The manual unread marks set or cleared in one 601 control push.
 *
 * @param {object|null} data - a decoded 601 frame's `data`
 * @param {() => Array<{threadId: string, type: string}>} [threads] - cached threads, for a rounded id
 * @returns {Array<{threadId: string, isGroup: boolean, marked: boolean, ts: number|null}>}
 */
export function unreadMarksFrom(data, threads = lazyThreads()) {
    const controls = Array.isArray(data?.controls) ? data.controls : [];
    const out = [];
    for (const control of controls) {
        const c = control?.content;
        if (!c || c.act_type !== "mark_unread" || (c.act !== "add" && c.act !== "remove")) continue;
        const marked = c.act === "add";
        let payload = c.content ?? c.data;
        if (typeof payload === "string") {
            try {
                payload = parseKeepingIds(payload);
            } catch {
                continue;
            }
        }
        if (!payload || typeof payload !== "object") continue;
        for (const [list, isGroup] of [
            [payload.convsGroup, true],
            [payload.convsUser, false],
        ]) {
            for (const entry of Array.isArray(list) ? list : []) {
                // "add" names each conversation as {id, cliMsgId, fromUid, ts}; "remove" as a bare id.
                const raw = entry && typeof entry === "object" ? entry.id : entry;
                const threadId = exactThreadId(raw, isGroup, threads);
                if (!threadId) continue;
                const ts = Number(entry?.ts);
                out.push({ threadId, isGroup, marked, ts: marked && Number.isFinite(ts) && ts > 0 ? ts : null });
            }
        }
    }
    return out;
}

/**
 * The pins and unpins of a `pinned_convers` control (act `update`, data `{tab, action, pinIds, ts}`).
 *
 * `pinIds` are conversation ids: `g` + the group id, or one letter + the user id.
 * `action` 1 pins the conversation, anything else unpins it. When one frame names a conversation twice the last one
 * stands (the controls are walked newest first, keeping the first one met).
 *
 * @param {object|null|undefined} data - a decoded 601 frame's `data`
 * @returns {Array<{threadId: string, isGroup: boolean, pinned: boolean, ts: number|null}>}
 */
export function pinMarksFrom(data) {
    const controls = Array.isArray(data?.controls) ? data.controls : [];
    const latest = new Map();
    for (const control of controls) {
        const c = control?.content;
        if (!c || c.act_type !== "pinned_convers" || c.act !== "update") continue;
        let payload = c.data ?? c.content;
        if (typeof payload === "string") {
            try {
                payload = parseKeepingIds(payload);
            } catch {
                continue;
            }
        }
        if (!payload || typeof payload !== "object" || !Array.isArray(payload.pinIds)) continue;
        const ts = Number(payload.ts);
        for (const [i, id] of payload.pinIds.entries()) {
            const raw = String(id ?? "");
            if (raw.length < 2) continue;
            const isGroup = raw.startsWith("g");
            const threadId = raw.slice(1);
            if (!/^\d+$/.test(threadId)) continue;
            latest.set(threadId, {
                threadId,
                isGroup,
                pinned: Number(payload.action) === 1,
                // Several pinned at once keep their order, as in Zalo: a later one is above an earlier one.
                ts: Number.isFinite(ts) && ts > 0 ? ts + i : null,
            });
        }
    }
    return [...latest.values()];
}

/**
 * A conversation's read state as `conv recent` and the MCP report it: the
 * account's own reading on Zalo -- what the human read on the phone or in
 * another Zalo session -- not any bot's cursor.
 *
 * @param {{lastReadMsgId: string|null, lastReadTs: number|null, unreadMarked: boolean,
 *   unreadAfter: number|null}|undefined} st - one entry of db.js `getReadStates`
 * @returns {{lastReadMsgId: string|null, lastReadAt: string|null, unreadAfter: number|null,
 *   markedUnread: boolean}|null} null when nothing is known
 */
export function describeReadState(st) {
    if (!st || (st.lastReadMsgId === null && !st.unreadMarked)) return null;
    return {
        lastReadMsgId: st.lastReadMsgId,
        lastReadAt: st.lastReadTs ? new Date(st.lastReadTs).toISOString() : null,
        unreadAfter: st.unreadAfter,
        markedUnread: st.unreadMarked,
    };
}

/**
 * The READ column of `conv recent`.
 *
 * @param {ReturnType<typeof describeReadState>} rs
 * @returns {string} "read", "3 unread", "marked unread", "3 unread, marked", or "-" when nothing is known
 */
export function readStateLabel(rs) {
    if (!rs) return "-";
    const n = rs.unreadAfter;
    if (rs.markedUnread) return n > 0 ? `${n} unread, marked` : "marked unread";
    if (n > 0) return `${n} unread`;
    return n === 0 ? "read" : "-";
}

/**
 * Whether the account has read one message on Zalo, on any device.
 *
 * @param {string} msgId
 * @param {string|null|undefined} lastReadMsgId - the conversation's watermark
 * @returns {boolean|null} true at or before the watermark, false after it, null when either id is unknown
 */
export function readOnZalo(msgId, lastReadMsgId) {
    if (!/^\d+$/.test(String(msgId ?? "")) || !/^\d+$/.test(String(lastReadMsgId ?? ""))) return null;
    return BigInt(msgId) <= BigInt(lastReadMsgId);
}

/**
 * A stored change as a listener event: the JSON a consumer gets, and the line
 * a human reads.
 *
 * @param {{kind: "read"|"unread_mark"|"pin", threadId: string, isGroup: boolean,
 *   lastReadMsgId?: string, ts?: number|null, marked?: boolean, pinned?: boolean}} change
 * @returns {{data: object, human: string}}
 */
export function readStateEvent(change) {
    const { threadId, isGroup } = change;
    if (change.kind === "read") {
        return {
            data: {
                event: "read",
                threadId,
                isGroup,
                lastReadMsgId: change.lastReadMsgId,
                ts: change.ts ?? null,
                cmd: change.cmd ?? null,
            },
            human: `Read up to message ${change.lastReadMsgId} in ${threadId}`,
        };
    }
    if (change.kind === "pin") {
        return {
            data: { event: "pin", threadId, isGroup, pinned: change.pinned, cmd: change.cmd ?? null },
            human: change.pinned ? `Pinned: ${threadId}` : `Unpinned: ${threadId}`,
        };
    }
    return {
        data: { event: "unread_mark", threadId, isGroup, marked: change.marked, cmd: change.cmd ?? null },
        human: change.marked ? `Marked unread: ${threadId}` : `Unread mark cleared: ${threadId}`,
    };
}

/**
 * Keep `conv_state` in step with the read state other devices report.
 *
 * Subscribes to the daemon's socket tap once; the tap outlives every socket
 * and every re-login, so nothing needs re-attaching.
 *
 * @param {object} args
 * @param {ReturnType<import("../zalo/listener/socket-tap.js").createSocketTap>} args.tap
 * @param {(change: {kind: "read", threadId: string, isGroup: boolean, lastReadMsgId: string, ts: number|null,
 *   cmd: number} | {kind: "unread_mark", threadId: string, isGroup: boolean, marked: boolean, cmd: number}) => void}
 *   [args.onChange] - each change that altered what is stored, for a listener to print; `cmd` is the socket
 *   cmd that carried it, which is still to be measured live for a read on the phone
 * @param {(line: string) => void} [args.log]
 * @returns {{stop: () => void}}
 */
export function createReadStateSync({ tap, ownId = "", onChange = () => {}, log = (line) => console.error(line) }) {
    const say = (line) => {
        try {
            log(`read state: ${line}`);
        } catch {
            /* a broken logger must not break the socket */
        }
    };
    const tell = (change) => {
        try {
            onChange(change);
        } catch (e) {
            say(`a change handler failed: ${e?.message || e}`);
        }
    };

    /**
     * Run one frame's writes (a frame can name hundreds of conversations) in one commit rather than one each, then tell
     * of the changes once it is in. A transaction that cannot be had runs the writes one by one, as before.
     */
    const inOneCommit = (fn) => {
        const changes = [];
        try {
            runInTransaction(() => fn(changes));
        } catch {
            changes.length = 0;
            fn(changes);
        }
        for (const c of changes) tell(c);
    };

    function onEnvelope(frame) {
        inOneCommit((changes) => readsOf(frame, changes));
    }

    function readsOf(frame, changes) {
        for (const r of readMarksFrom(frame.data)) {
            try {
                if (!recordReadWatermark({ threadId: r.threadId, msgId: r.lastMsgId, ts: r.ts })) continue;
            } catch (e) {
                say(`could not store a read of ${r.threadId}: ${e?.message || e}`);
                continue;
            }
            changes.push({
                kind: "read",
                threadId: r.threadId,
                isGroup: r.isGroup,
                lastReadMsgId: r.lastMsgId,
                ts: r.ts,
                cmd: frame.cmd,
            });
        }
    }

    function onControl(frame) {
        inOneCommit((changes) => unreadMarksOf(frame, changes));
    }

    function unreadMarksOf(frame, changes) {
        for (const m of unreadMarksFrom(frame.data)) {
            try {
                const before = getConvState(m.threadId);
                if (Boolean(before?.unreadMarked) === m.marked) continue;
                upsertConvState({
                    threadId: m.threadId,
                    unreadMarked: m.marked,
                    unreadMarkedAt: m.ts ?? Date.now(),
                });
            } catch (e) {
                say(`could not store the unread mark of ${m.threadId}: ${e?.message || e}`);
                continue;
            }
            changes.push({
                kind: "unread_mark",
                threadId: m.threadId,
                isGroup: m.isGroup,
                marked: m.marked,
                cmd: frame.cmd,
            });
        }
    }

    function onPinControl(frame) {
        inOneCommit((changes) => pinsOf(frame, changes));
    }

    function pinsOf(frame, changes) {
        for (const [i, m] of pinMarksFrom(frame.data).entries()) {
            let at;
            try {
                const before = getConvState(m.threadId);
                if (Boolean(before?.pinned) === m.pinned) continue;
                at = m.ts ?? Date.now() + i;
                upsertConvState({ threadId: m.threadId, pinned: m.pinned, pinnedAt: at });
            } catch (e) {
                say(`could not store the pin of ${m.threadId}: ${e?.message || e}`);
                continue;
            }
            changes.push({
                kind: "pin",
                threadId: m.threadId,
                isGroup: m.isGroup,
                pinned: m.pinned,
                pinnedAt: m.pinned ? at : null,
                cmd: frame.cmd,
            });
        }
    }

    function onReactions(frame) {
        inOneCommit(() => {
            for (const r of unreadReactionsFrom(frame.data, ownId)) {
                try {
                    recordReactionMark({ threadId: r.threadId, column: "reactUnreadId", msgId: r.reactionId });
                } catch (e) {
                    say(`could not store an unread reaction of ${r.threadId}: ${e?.message || e}`);
                }
            }
        });
    }

    function onReactionsSeen(frame) {
        inOneCommit(() => {
            for (const r of readMarksFrom(frame.data)) {
                try {
                    recordReactionMark({ threadId: r.threadId, column: "reactSeenId", msgId: r.lastMsgId });
                } catch (e) {
                    say(`could not store the reactions seen in ${r.threadId}: ${e?.message || e}`);
                }
            }
        });
    }

    /**
     * Whether a frame changes anything stored: most name nothing, or what is known already, and take no lock then. With
     * writes in line the stored state is not the last one yet, so all that name something wait behind them.
     */
    const changes = (marksOf, isNews) => ({
        writes: (frame) => {
            const marks = marksOf(frame.data);
            if (!marks.length || behindOthers()) return marks.length > 0;
            return marks.some((m) => isNews(m, getConvState(m.threadId)));
        },
    });
    const isNewer = (id, known) =>
        /^0*[1-9]\d*$/.test(String(id ?? "")) && !(/^\d+$/.test(known ?? "") && BigInt(known) >= BigInt(id));
    const reads = changes(readMarksFrom, (m, st) => isNewer(m.lastMsgId, st?.lastReadMsgId));
    const unreads = changes(unreadMarksFrom, (m, st) => Boolean(st?.unreadMarked) !== m.marked);
    const pins = changes(pinMarksFrom, (m, st) => Boolean(st?.pinned) !== m.pinned);
    const reacted = changes(
        (data) => unreadReactionsFrom(data, ownId),
        (m, st) => isNewer(m.reactionId, st?.reactUnreadId),
    );
    const reactionsSeen = changes(readMarksFrom, (m, st) => isNewer(m.lastMsgId, st?.reactSeenId));

    const offs = [
        // Said once each: while another process holds the database they wait (./busy-writes.js).
        ...CLEAR_UNREADS_CMDS.map((cmd) => tap.on(cmd, whenFree("a read mark", onEnvelope, reads))),
        ...REACTION_CMDS.map((cmd) => tap.on(cmd, whenFree("an unread reaction", onReactions, reacted))),
        tap.on(CMD_REACTIONS_SEEN, whenFree("the reactions seen", onReactionsSeen, reactionsSeen)),
        tap.on(CMD_PUSH_CTRL, whenFree("an unread mark", onControl, unreads)),
        tap.on(CMD_PUSH_CTRL, whenFree("a pin", onPinControl, pins)),
    ];
    return {
        stop() {
            for (const off of offs.splice(0)) off();
        },
    };
}
