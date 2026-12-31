/**
 * What the owner set on a conversation, kept in the cache: archived (Zalo's "Other"), muted, labelled, an auto-delete
 * time, next to the pins and unread marks of `conv_state`. None of it travels with the messages, so a list of
 * conversations could only show it by asking Zalo five questions per call.
 *
 * - **Read again on every handshake**, at most once per {@link REFRESH_EVERY_MS}, some seconds after it: the lists of
 *   pins, unread marks, archived chats, mutes, labels, auto-delete times and block sharing, one after the other. All are plain requests:
 *   the phone is not asked. A list that could not be read changes nothing. Writing the pins in the list's order also
 *   repairs an order an earlier version stored upside down.
 * - **Kept current** by the `601` controls about changes on another device: a mute and an auto-delete time carry their
 *   new value; a label or archive change is a reason to read that list again, as Zalo does. Pins and unread marks are
 *   stored by ./read-state.js. A control older than the last read of its list (a replayed one) is passed over, and a list
 *   whose state changed while it was being read is read again.
 * - **This process's own changes** (an MCP tool) are stored with {@link noteConversationState}.
 *
 * `listen` and `mcp start` both build one (AGENTS.md section 13). Every stored change is told once to `onChange`:
 * `{threadId, threadType, ...the changed fields}`, the fields named as {@link conversationStateReader} names them.
 */
import { CMD_AUTHEN } from "../zalo/listener/socket-tap.js";
import { fetchBlockSharing, noteBlockSharing, storeBlockSharing } from "./block-sharing.js";
import { storeWhenFree, untilFree, whenFree } from "./busy-writes.js";
import { applyControlEvents, CMD_PUSH_CONTROLS } from "./control-events.js";
import {
    getConvState,
    getRecentThreads,
    getSyncState,
    getThreadType,
    setSyncState,
    storeConvFacet,
    upsertConvState,
} from "./db.js";
import { resolveLossyThreadId, syncConvState } from "./sync-v2/conv-state.js";
import { readControls } from "../zalo/queues/control-queue.js";

/** How far this clock may run ahead of Zalo's when a control's time is compared with a read's. */
const CLOCK_MARGIN_MS = 60_000;

/** A handshake within this time of the last full read starts none: the replayed controls carry what changed. */
export const REFRESH_EVERY_MS = 10 * 60_000;

/** The facets, in the order they are read. Pins and unread marks are read together. */
export const STATE_FACETS = Object.freeze(["pins", "archived", "muted", "labels", "autoDelete", "blockSharing"]);

/** The fields a list row carries when its state is asked for: {@link conversationStateReader}'s, and `listMarks`'. */
export const STATE_FIELDS = Object.freeze([
    "archived",
    "mutedUntil",
    "muteExcept",
    "labels",
    "markedUnread",
    "autoDeleteTtl",
    "accountKind",
    "accountVerified",
    "officialAccount",
    "emojiStatus",
    "isFriend",
    "mention",
    "urgent",
    "reaction",
]);

/** `sync_state` keys: when each facet was last read whole (without it the facet is unknown, not empty). */
const readKey = (facet) => `convStateRead:${facet}`;
const LABELS_KEY = "convStateLabels";

const threadTypeName = (isGroup) => (isGroup ? "group" : "dm");
const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * When a mute ends, from an entry of the mute list or a `mute` control: `duration` seconds after `systemTime`.
 *
 * @param {{duration?: unknown, systemTime?: unknown, startTime?: unknown, currentTime?: unknown}} entry - times in seconds
 * @param {number} [nowMs] - used when the entry has no `currentTime` of its own
 * @returns {number} epoch ms; -1 until unmuted; 0 when it has run out (or says nothing)
 */
export function muteUntil(entry, nowMs = Date.now()) {
    const duration = num(entry?.duration);
    if (duration === null) return 0;
    if (duration < 0) return -1;
    const from = num(entry.systemTime) ?? num(entry.startTime);
    if (from === null) return 0;
    const now = num(entry.currentTime) ?? Math.round(nowMs / 1000);
    return now - from > duration ? 0 : (from + duration) * 1000;
}

/** Which mentions a muted group still tells, by the number of its advanced setting; any other number: none. */
const MENTIONS_TOLD = Object.freeze({ 2: ["me"], 3: ["me", "all"], 4: ["all"] });
/** The number that lets reminders through. */
const REMINDERS_TOLD = 2;

/** What a mute lets through, as one number to store (./db.js) and as words. */
const LET_THROUGH = Object.freeze({ me: 1, all: 2, reminders: 4 });
const letThrough = (bits) => Object.keys(LET_THROUGH).filter((k) => bits & LET_THROUGH[k]);

/** The same number from the advanced settings Zalo sends. */
function letBits(advanced) {
    const told = MENTIONS_TOLD[num(advanced?.groupMention)] ?? [];
    const reminders = num(advanced?.reminder) === REMINDERS_TOLD ? LET_THROUGH.reminders : 0;
    return told.reduce((bits, k) => bits | LET_THROUGH[k], reminders);
}

/**
 * One entry of the mute list as `conv muted` and `zalo_conversation` `muted` report it.
 *
 * @param {object} entry - `{id, duration, startTime, systemTime, currentTime, muteMode, advanced}`
 * @param {number} [nowMs]
 * @returns {{mutedUntil: number|null, mentionsMuted?: Array<"me"|"all">, remindersMuted?: boolean}} `mutedUntil`: epoch
 *   ms, -1 until unmuted, null when the time has run out; the other two only where Zalo sent advanced settings
 */
export function muteDetails(entry, nowMs = Date.now()) {
    const adv = entry?.advanced;
    const mention = num(adv?.groupMention);
    const reminder = num(adv?.reminder);
    return {
        mutedUntil: muteUntil(entry, nowMs) || null,
        ...(mention !== null && {
            mentionsMuted: ["me", "all"].filter((k) => !MENTIONS_TOLD[mention]?.includes(k)),
        }),
        ...(reminder !== null && { remindersMuted: reminder !== REMINDERS_TOLD }),
    };
}

/** An id of a list as an exact string; one already rounded is matched to a cached conversation, or dropped. */
function exactId(raw, type, threads) {
    const s = String(raw ?? "");
    if (typeof raw === "string" || Number.isSafeInteger(raw)) return /^\d+$/.test(s) ? s : null;
    return resolveLossyThreadId(raw, threads(), type).threadId;
}

function cachedThreads() {
    let list = null;
    return () => (list ??= getRecentThreads(100000).map((t) => ({ threadId: String(t.threadId), type: t.type })));
}

/** The stored labels: `[{id, name, color, emoji, conversations: ["g<id>"|"<uid>"]}]`, or null when never read. */
function storedLabels() {
    try {
        const list = JSON.parse(getSyncState(LABELS_KEY) ?? "null");
        return Array.isArray(list) ? list : null;
    } catch {
        return null;
    }
}

/** Labels by conversation (`threadId` -> `[{id, name, color, emoji}]`, in the list's order). */
function labelsByThread(labels) {
    const out = new Map();
    for (const { conversations = [], ...label } of labels ?? []) {
        for (const raw of conversations) {
            const id = String(raw).replace(/^g/, "");
            if (!out.has(id)) out.set(id, []);
            out.get(id).push(label);
        }
    }
    return out;
}

/**
 * The stored state of the conversations, read once for a whole list.
 *
 * @param {number} [nowMs] - a mute past its time reads as not muted
 * @returns {(threadId: string, read?: {unreadMarked: boolean}) => {archived?: boolean, mutedUntil?: number|null,
 *   muteExcept?: Array<"me"|"all"|"reminders">, markedUnread?: boolean, autoDeleteTtl?: number,
 *   labels?: Array<{id: number, name: string, color: string|null, emoji: string|null}>}} a facet that was never
 *   read is left out; `mutedUntil`: epoch ms, -1 until unmuted, null not muted; `muteExcept`: what a muted one still
 *   tells, left out for nothing; `autoDeleteTtl`: ms, 0 off. `read`: the conversation's read state, read later than
 *   this list: its mark counts
 */
export function conversationStateReader(nowMs = Date.now()) {
    const known = Object.fromEntries(STATE_FACETS.map((f) => [f, getSyncState(readKey(f)) !== null]));
    const rows = new Map(getConvState().map((r) => [String(r.threadId), r]));
    const labels = known.labels ? labelsByThread(storedLabels()) : null;
    return (threadId, read) => {
        const id = String(threadId);
        const row = rows.get(id);
        const until = Number(row?.mutedUntil) || 0;
        const muted = until === -1 || until > nowMs;
        const has = (facet, column) => known[facet] || (row?.[column] ?? null) !== null;
        return {
            ...(has("archived", "archived") && { archived: Boolean(row?.archived) }),
            ...(has("muted", "mutedUntil") && { mutedUntil: muted ? until : null }),
            ...(muted && row.muteExcept > 0 && { muteExcept: letThrough(row.muteExcept) }),
            ...(labels && { labels: labels.get(id) ?? [] }),
            ...((has("pins", "unreadMarked") || read?.unreadMarked) && {
                markedUnread: Boolean((read ?? row)?.unreadMarked),
            }),
            ...(has("autoDelete", "autoDeleteTtl") && { autoDeleteTtl: Number(row?.autoDeleteTtl) || 0 }),
        };
    };
}

/** The stored facets as the fields a reader and an event name. */
const FIELD_OF = Object.freeze({
    archived: (v) => ({ archived: Boolean(v) }),
    mutedUntil: (v) => ({ mutedUntil: v || null }),
    muteExcept: (v) => ({ muteExcept: letThrough(v) }),
    autoDeleteTtl: (v) => ({ autoDeleteTtl: v }),
});

/** Store values of one column and name what changed, with the type where a list said it. */
function storeFacet(column, values, types, opts) {
    return storeConvFacet(column, values, opts).map(({ threadId, value }) => ({
        threadId,
        ...(types.has(threadId) && { threadType: types.get(threadId) }),
        ...FIELD_OF[column](value),
    }));
}

/**
 * Store the labels as `getLabels()` answered them.
 *
 * @param {{labelData?: object[]}} res
 * @returns {Array<{threadId: string, labels: object[]}>} the conversations whose labels are not what they were
 */
export function storeLabels(res) {
    const next = (Array.isArray(res?.labelData) ? res.labelData : []).map((l) => ({
        id: Number(l.id),
        name: String(l.text || l.textKey || ""),
        color: l.color || null,
        emoji: l.emoji || null,
        conversations: (Array.isArray(l.conversations) ? l.conversations : []).map(String),
    }));
    const before = labelsByThread(storedLabels());
    const after = labelsByThread(next);
    setSyncState(LABELS_KEY, JSON.stringify(next));
    const changes = [];
    for (const id of new Set([...before.keys(), ...after.keys()])) {
        const labels = after.get(id) ?? [];
        if (JSON.stringify(before.get(id) ?? []) !== JSON.stringify(labels)) changes.push({ threadId: id, labels });
    }
    return changes;
}

/** How each facet is read and stored: `read(api, once)` answers the changes. `once` runs the request. */
const FACETS = {
    async pins(api, once) {
        // The two lists are one facet: each failure is named, and neither undoes the other.
        const st = await syncConvState({ api, read: (_facet, fetch) => once(fetch) });
        const changes = st.changes.map(({ unreadMarked, ...c }) =>
            unreadMarked === undefined ? c : { ...c, markedUnread: unreadMarked },
        );
        return { changes, failed: st.failures.map((f) => `${f.what}: ${f.reason}`).join("; ") || null };
    },
    async archived(api, once) {
        const res = await once(() => api.getArchivedChatList());
        if (!Array.isArray(res?.items)) return { changes: [], failed: "the answer has no list" };
        const threads = cachedThreads();
        const values = new Map();
        const types = new Map();
        for (const item of res.items) {
            const type = threadTypeName(num(item?.type) === 1);
            const id = exactId(item?.id, type, threads);
            if (!id) continue;
            values.set(id, 1);
            types.set(id, type);
        }
        return { changes: storeFacet("archived", values, types, { whole: true }) };
    },
    async muted(api, once) {
        const res = await once(() => api.getMute());
        if (!res || typeof res !== "object") return { changes: [], failed: "the answer has no list" };
        const threads = cachedThreads();
        const values = new Map();
        const lets = new Map();
        const types = new Map();
        for (const [list, type] of [
            [res.chatEntries, "dm"],
            [res.groupChatEntries, "group"],
        ]) {
            for (const entry of Array.isArray(list) ? list : []) {
                const id = exactId(entry?.id, type, threads);
                if (!id) continue;
                values.set(id, muteUntil(entry));
                lets.set(id, letBits(entry.advanced));
                types.set(id, type);
            }
        }
        const except = storeFacet("muteExcept", lets, types, { whole: true });
        return { changes: [...storeFacet("mutedUntil", values, types, { whole: true }), ...except] };
    },
    async labels(api, once) {
        const res = await once(() => api.getLabels());
        if (!Array.isArray(res?.labelData)) return { changes: [], failed: "the answer has no list" };
        return { changes: storeLabels(res) };
    },
    async autoDelete(api, once) {
        const res = await once(() => api.getAutoDeleteChat());
        if (!Array.isArray(res?.convers)) return { changes: [], failed: "the answer has no list" };
        const threads = cachedThreads();
        const values = new Map();
        const types = new Map();
        for (const c of res.convers) {
            const type = threadTypeName(c?.isGroup === true || num(c?.isGroup) === 1);
            const id = exactId(c?.destId, type, threads);
            if (!id) continue;
            values.set(id, num(c.ttl) ?? 0);
            types.set(id, type);
        }
        return { changes: storeFacet("autoDeleteTtl", values, types, { whole: true }) };
    },
    async blockSharing(api, once) {
        return { changes: storeBlockSharing(await once(() => fetchBlockSharing(api))) };
    },
};

/**
 * Read facets from Zalo and store them, one request at a time. A facet that failed keeps what was stored.
 *
 * @param {object} args
 * @param {object} args.api - logged-in session
 * @param {string[]} [args.facets] - of {@link STATE_FACETS}; all by default
 * @param {(facet: string) => number} [args.changesSeen] - a counter that moves when a change of the facet arrives: a list
 *   it moved under is read again (up to three times)
 * @param {(facet: string, changes: object[]) => void} [args.onStored] - told after each facet, with what changed
 * @param {number} [args.gapMs] - pause between two facets
 * @returns {Promise<{read: string[], failures: Array<{what: string, reason: string}>}>}
 */
export async function refreshConversationState({
    api,
    facets = STATE_FACETS,
    changesSeen = () => 0,
    onStored = () => {},
    gapMs = 0,
}) {
    const out = { read: [], failures: [] };
    for (const [i, facet] of facets.entries()) {
        if (i && gapMs) await new Promise((r) => setTimeout(r, gapMs));
        const startedAt = Date.now();
        const once = async (fetch) => {
            for (let round = 1; ; round++) {
                const before = changesSeen(facet);
                const res = await fetch();
                if (changesSeen(facet) !== before && round < 3) continue;
                // Another process may hold the database (./busy-writes.js): the answer is stored when it lets go.
                await untilFree();
                return res;
            }
        };
        try {
            const { changes, failed = null } = await FACETS[facet](api, once);
            if (failed) out.failures.push({ what: facet, reason: failed });
            else {
                setSyncState(readKey(facet), startedAt);
                out.read.push(facet);
            }
            if (changes.length) onStored(facet, changes);
        } catch (e) {
            out.failures.push({ what: facet, reason: e?.message || String(e) });
        }
    }
    return out;
}

/** The running sync of this process (one account per process), for the process's own changes. */
let current = null;

/**
 * Store a change this process made itself, so the lists show it at once, and tell the consumers. Never throws, and does
 * nothing without an open cache.
 *
 * @param {{threadId: string, threadType?: "dm"|"group", pinned?: boolean, archived?: boolean, mutedUntil?: number|null,
 *   autoDeleteTtl?: number}} change
 */
export function noteConversationState(change) {
    try {
        storeWhenFree("a conversation's state", () => storeOwnChange(change));
    } catch {
        /* never throws */
    }
}

function storeOwnChange({ threadId, threadType, ...fields }) {
    try {
        const id = String(threadId);
        const changed = {};
        if (fields.pinned !== undefined && Boolean(getConvState(id)?.pinned) !== fields.pinned) {
            const pinnedAt = Date.now();
            upsertConvState({ threadId: id, pinned: fields.pinned, pinnedAt });
            Object.assign(changed, { pinned: fields.pinned, pinnedAt: fields.pinned ? pinnedAt : null });
        }
        for (const [field, value] of [
            ["archived", fields.archived === undefined ? undefined : Number(fields.archived)],
            ["mutedUntil", fields.mutedUntil === undefined ? undefined : (fields.mutedUntil ?? 0)],
            ["autoDeleteTtl", fields.autoDeleteTtl],
        ]) {
            if (value === undefined) continue;
            for (const c of storeConvFacet(field, new Map([[id, value]]))) {
                Object.assign(changed, FIELD_OF[field](c.value));
            }
        }
        const facets = { pinned: "pins", archived: "archived", mutedUntil: "muted", autoDeleteTtl: "autoDelete" };
        for (const [field, facet] of Object.entries(facets)) if (fields[field] !== undefined) current?.moved(facet);
        if (Object.keys(changed).length) current?.tell([{ threadId: id, threadType, ...changed }]);
    } catch (e) {
        if (e?.message !== "Database not initialized") {
            console.error(`[conversations] could not store a change: ${e?.message ?? e}`);
        }
    }
}

/** Read one facet again soon, after this process changed it (`labels`: the update answers no list). */
export function rereadConversationState(facet) {
    current?.reread(facet);
}

/**
 * Whether a conversation is archived, for a pin (Zalo keeps the pins of the Other tab apart): the stored answer when
 * the list was read, else Zalo's list. False when neither can say.
 *
 * @param {object} api
 * @param {string} threadId
 * @returns {Promise<boolean>}
 */
export async function isArchived(api, threadId) {
    try {
        const stored = conversationStateReader()(threadId).archived;
        if (stored !== undefined) return stored;
    } catch {
        /* no cache open in this process */
    }
    try {
        const res = await api.getArchivedChatList();
        return (Array.isArray(res?.items) ? res.items : []).some((i) => String(i?.id) === String(threadId));
    } catch {
        return false;
    }
}

/**
 * Keep the stored state in step with Zalo for a daemon.
 *
 * @param {object} args
 * @param {{on: (cmd: number, fn: (frame: object) => void) => () => void}} args.tap
 * @param {() => object|null} args.getApi - the current session
 * @param {(change: {threadId: string, threadType: "dm"|"group"|null}) => void} [args.onChange] - with the changed fields
 *   only. A pin or unread mark set on another device is told by ./read-state.js instead
 * @param {(line: string) => void} [args.log]
 * @param {number} [args.delayMs] - from a handshake to the read
 * @param {number} [args.rereadMs] - from a label or archive control to the read of its list
 * @param {number} [args.gapMs] - between two lists
 * @param {number} [args.everyMs]
 * @returns {{refresh: (facets?: string[]) => Promise<object|null>, stop: () => void}}
 */
export function createConversationStateSync({
    tap,
    getApi,
    onChange = () => {},
    log = (line) => console.error(line),
    delayMs = 6000,
    rereadMs = 1000,
    gapMs = 300,
    everyMs = REFRESH_EVERY_MS,
}) {
    const moves = new Map();
    const moved = (facet) => moves.set(facet, (moves.get(facet) ?? 0) + 1);
    const timers = new Map();
    const seen = new Set();
    let lastFull = 0;
    let queue = Promise.resolve();
    let stopped = false;

    const say = (line) => {
        try {
            log(`conversation state: ${line}`);
        } catch {
            /* a broken logger must not break the socket */
        }
    };
    const typeOf = (threadId) => {
        try {
            return getThreadType(threadId) ?? null;
        } catch {
            return null;
        }
    };
    const tell = (changes) => {
        for (const { threadId, threadType, ...fields } of changes) {
            try {
                onChange({ threadId, threadType: threadType ?? typeOf(threadId), ...fields });
            } catch (e) {
                say(`a change handler failed: ${e?.message || e}`);
            }
        }
    };

    /** One read at a time: a second one waits for the first. */
    const refresh = (facets = STATE_FACETS) => {
        const run = async () => {
            const api = stopped ? null : getApi();
            if (!api) return null;
            const r = await refreshConversationState({
                api,
                facets,
                gapMs,
                changesSeen: (f) => moves.get(f) ?? 0,
                onStored: (_facet, changes) => tell(changes),
            });
            for (const f of r.failures) say(`could not read ${f.what}: ${f.reason}`);
            return r;
        };
        const p = queue.then(run);
        queue = p.catch(() => {});
        return p;
    };
    const later = (key, ms, fn) => {
        clearTimeout(timers.get(key));
        const t = setTimeout(() => {
            timers.delete(key);
            Promise.resolve(fn()).catch((e) => say(`the read failed: ${e?.message || e}`));
        }, ms);
        t.unref?.();
        timers.set(key, t);
    };
    const reread = (facet) => {
        moved(facet);
        later(facet, rereadMs, () => refresh([facet]));
    };

    /** A control sent before its list was last read whole says nothing new (`ts` in ms; unknown counts as new). */
    const isOld = (facet, ts) => ts !== null && ts < (Number(getSyncState(readKey(facet))) || 0) - CLOCK_MARGIN_MS;

    const onControls = (frame) => {
        if (readControls(frame?.data).some((c) => c.kind === "pin-state" || c.kind === "read-state")) moved("pins");
        // The same reading of the controls as ./control-events.js; its reminder rows are not this module's to write.
        const events = applyControlEvents({
            data: frame?.data,
            seen,
            remove: () => ({ removed: 0, threadIds: [] }),
            upsert: () => {},
        });
        for (const ev of events) {
            if (ev.event === "labels_changed") {
                reread("labels");
            } else if (ev.event === "archived_changed") {
                reread("archived");
            } else if (ev.event === "mute_changed") {
                const at = num(ev.control?.systemTime);
                if (isOld("muted", at === null ? ev.ts : at * 1000)) continue;
                moved("muted");
                const value = ev.muted ? muteUntil(ev.control) : 0;
                const types = new Map([[ev.threadId, ev.threadType]]);
                tell(storeFacet("mutedUntil", new Map([[ev.threadId, value]]), types));
                // A push that names no advanced settings leaves the ones of the last list.
                if (ev.muted && ev.control?.advanced)
                    tell(storeFacet("muteExcept", new Map([[ev.threadId, letBits(ev.control.advanced)]]), types));
            } else if (ev.event === "auto_delete_changed" && ev.threadId && ev.ttl !== null) {
                if (isOld("autoDelete", ev.ts)) continue;
                moved("autoDelete");
                const types = new Map([[ev.threadId, ev.threadType]]);
                tell(storeFacet("autoDeleteTtl", new Map([[ev.threadId, ev.ttl]]), types));
            } else if (ev.event === "block_sharing_changed") {
                if (isOld("blockSharing", ev.ts)) continue;
                moved("blockSharing");
                // The clients are told by the control itself (src/mcp/client-events.js).
                const own = getApi()?.getOwnId?.();
                const byMe = ev.by && own ? String(ev.by) === String(own) : null;
                noteBlockSharing({ ...ev, on: ev.blocked, byMe });
            }
        }
    };

    const offs = [
        tap.on(CMD_AUTHEN, () => {
            if (lastFull && Date.now() - lastFull < everyMs) return;
            later("all", delayMs, async () => {
                const r = await refresh();
                if (r?.read.length) lastFull = Date.now();
            });
        }),
        tap.on(
            CMD_PUSH_CONTROLS,
            whenFree(
                "a control",
                (frame) => {
                    try {
                        onControls(frame);
                    } catch (e) {
                        say(`could not store a control: ${e?.message || e}`);
                    }
                },
                { writes: (frame) => readControls(frame?.data).length > 0 },
            ),
        ),
    ];
    const self = { moved, tell, reread };
    current = self;
    return {
        refresh,
        stop() {
            stopped = true;
            for (const off of offs.splice(0)) off();
            for (const t of timers.values()) clearTimeout(t);
            timers.clear();
            if (current === self) current = null;
        },
    };
}
