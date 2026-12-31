/**
 * The Companion Router in a running daemon. It decides each incoming message once ({@link decide}): who answers it is
 * delivery, never access (owner, 2026-12-09: no conversation is assigned, claimed or owned). Each message it hands on
 * carries its sender's rule result (`calls`, one entry per responder it reaches: `{level, owner, group, callerId, by,
 * forMsgId}`, src/core/access.js), and a tool call that names the message it answers (`forMsgId`) is decided by that
 * sender's rule ({@link access}), with nothing opened, kept or closed. It also answers `@agents`, forwards to staff on
 * their own Zalo and relays their replies back, posts the fallback notices, and gives the tools the per-caller view of
 * messages. With routing off nothing is routed and every caller sees every message, as before; the account's Companion
 * still gets each message with its sender's rule, and the owner's own calls (`@dev …` typed on his phone) still reach
 * the responder they name.
 */
import {
    AI_MARK,
    agentsListText,
    aiFromOwnerAccount,
    createRoutingMemory,
    decide,
    isOwnerSender,
    nameCalled,
    peerAnswers,
    markName,
    nameWords,
} from "../core/message-router.js";
import { groupRole } from "../core/group-departure.js";
import { defaultMark, voiceFor as agentVoiceFor } from "../core/routing-policy.js";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connectionState, isOwnerPrincipal, isSignedIn, presenceState } from "./agents.js";
import { NO_WORK_MESSAGE, NO_WORK_POWER, powersInEffect } from "../core/agent-powers.js";
import { readSealedJson, scopeOfDir, writeSealedJson } from "../core/keystore/index.js";
import { guidelinesFor, guidelinesRev, permissionGroupOf } from "../core/agent-guidelines.js";
import { callerLevel, decideAccess, ownerLevelOf } from "../core/access.js";
import { CONVERSATION_HELD, HOLD_CALLS, heldMessage, holdOf } from "../core/conversation-holds.js";

/**
 * How long a message that may be an AI's sent through another account of the service waits for the report of that
 * send (src/mcp/ai-sends.js): it travels from the sending daemon through its host's fleet controller (read every few
 * seconds) and, across hosts, the control plane. Only such messages wait: one from an account seen sending an AI's
 * message before, or one that starts with an AI mark.
 */
export const AI_SETTLE_MS = 8000;
/** How long a routing decision waits for the owner's phone numbers the first time they are looked up. */
export const OWNERS_WAIT_MS = 5000;
/** The messages remembered for an AI send reported after they were decided (ids -> thread, sender, responders). */
const AI_RECENT_MAX = 5000;
/** The conversations where an AI of another account wrote since a person last did (the loop guard). */
const AI_THREADS_MAX = 5000;
/** The senders seen sending an AI's message (user ids as this account sees them). */
const AI_SENDERS_MAX = 5000;
/**
 * The names other users' assistants go by in a group, learned from their own messages there (src/core/message-router.js
 * `ctx.peerNames`): kept this long since the assistant last wrote there, at most this many per group and groups.
 */
export const PEER_NAMES_TTL_MS = 30 * 24 * 60 * 60_000;
const PEER_NAMES_PER_GROUP = 20;
const PEER_NAMES_GROUPS = 2000;

/**
 * The rule results of the messages handed on (msgId -> its sender's rule), memory only: a tool call's `forMsgId` is
 * found here first, then in the cache. A memo of a message's facts, never a permission that opens or closes.
 */
const SENDERS_MAX = 20_000;

/** What routing remembers, kept across a restart (sealed, in the account folder). */
export const ROUTING_STATE_FILE = "routing-state.json";
const STATE_SPEC = Object.freeze({ kind: "routing-state", use: "boot" });
/** The routing events, kept across restarts for the plan's Activity retention (sealed, in the account folder). */
export const ROUTING_EVENTS_FILE = "routing-events.json";
const EVENTS_SPEC = Object.freeze({ kind: "routing-events", use: "boot" });
const DAY_MS = 24 * 60 * 60_000;
const STATE_WRITE_DELAY_MS = 2000;

const LABELS_TTL_MS = 5 * 60_000;
/** How long a routing decision waits for the account's labels the first time (a route naming a label matches by them). */
const LABELS_WAIT_MS = 5000;
/** After a failed read of the labels, the next try. */
const LABELS_RETRY_MS = 30_000;
const NOTICE_GAP_MS = 10 * 60_000;
const STAFF_HANDOFF_MS = 30 * 60_000;
const STAFF_PREFIX = "📩";
/** The most routing events a daemon keeps for the console's Activity view and the staff inbox (ids only, no text). */
export const ROUTING_EVENTS_MAX = 5000;
const STAFF_ID = /^[A-Za-z0-9_-]{1,64}$/;
const THREAD_ID = /^[0-9]{1,30}$/;
const MAX_STAFF_TEXT = 4000;
/** How long an agent's `zalo_inbox` `brief` waits for the provider's answer before it says `pending`. */
export const BRIEF_WAIT_MS = 20_000;
/** How long an asked brief stays open for its answer; how long an answer is kept (memory only, never on disk). */
const BRIEF_REQUEST_TTL_MS = 10 * 60_000;
const BRIEF_CACHE_MS = 5 * 60_000;
/** The largest brief (UTF-8 bytes): its answer must fit the admin and fleet APIs' 64 KB JSON bodies. */
export const MAX_BRIEF_BYTES = 48 * 1024;
export const BRIEF_CODES = Object.freeze(["NO_BRIEF", "COMPANION_DID_NOT_ANSWER", "TOO_LARGE", "COMPANION_ERROR"]);
/**
 * The conversations routed to each agent (short name -> conversation -> until): an agent whose `work` power is off
 * answers in these only. Kept for every agent, so one whose power is turned off can go on answering what it was sent.
 */
const REACHED_MS = 30 * DAY_MS;
const REACHED_THREADS_MAX = 5000;
/** A work read is in the events at most once this often per agent, tool and conversation; the reads remembered. */
export const POWER_READ_EVERY_MS = 60 * 60_000;
export const POWER_READS_MAX = 2000;
/** A conversation as an event may name it: an id, never what a caller typed in its place. */
const EVENT_THREAD = /^(\d{1,30}|zb:[A-Za-z0-9_-]{1,64}:[A-Za-z0-9._-]{1,64})$/;
const NOT_AGENTS = new Set(["human", "nobody", "system"]);

/**
 * The owner's notice of a fallback, in My Documents: which agent could not take a message, why, and where it went.
 *
 * @param {{before: string, to: string, reason?: string}} d - the router's decision
 * @param {string} threadId
 * @param {"vi"|"en"} [lang]
 * @returns {string}
 */
export function fallbackNoticeText(d, threadId, lang = "vi") {
    const off = d.reason === "disabled";
    if (lang === "en") {
        const why = off ? "is turned off" : "is away";
        return d.to === "human"
            ? `⚠️ ${d.before} ${why}: a message waits for you (conversation ${threadId}).`
            : `⚠️ ${d.before} ${why}: a message went to ${d.to} (conversation ${threadId}).`;
    }
    const why = off ? "đang tắt" : "đang vắng";
    return d.to === "human"
        ? `⚠️ ${d.before} ${why}: có tin chờ bạn (cuộc trò chuyện ${threadId}).`
        : `⚠️ ${d.before} ${why}: tin đã chuyển cho ${d.to} (cuộc trò chuyện ${threadId}).`;
}

/**
 * A message's sender's rule as the responder it reaches sees it (`call` on the message): the level the owner's
 * Behaviour rules give the sender, whether he is the owner, his group and id, how the message reached this responder
 * (`by`), and `forMsgId`, the id to name in the tool calls that answer it. `id` is null: kept one release for clients
 * written for the calls of 3.9 to 3.11 (nothing is opened any more). `voice` is how this responder speaks to the
 * sender (`assistant`, its mark in front, or `me`, none, or a bare `🤖` with `routing.aiMarkRequired`:
 * src/core/routing-policy.js voiceFor and markFor; the owner always gets `assistant`). A message for an agent that is
 * turned off reaches the next responder with the call it was: `by` unchanged (`trigger`, `mention`, `reply`, …) and
 * `before`, the agent it was for (owner, 2026-12-22).
 *
 * @param {{msgId?: string|null, level: string, owner: boolean, group?: string|null, callerId?: string|null,
 *   by?: string|null}|null} c - a sender's rule result
 * @param {string|null} [by] - how the message reached the responder
 * @param {{voice?: string|null, before?: string|null}} [extra]
 * @returns {object|null}
 */
export const callView = (c, by = null, { voice = null, before = null } = {}) =>
    c
        ? {
              id: null,
              level: c.level,
              owner: Boolean(c.owner),
              group: c.group ?? null,
              callerId: c.callerId ?? null,
              by: by ?? c.by ?? null,
              forMsgId: c.msgId ?? null,
              ...(voice ? { voice } : {}),
              ...(before ? { before } : {}),
          }
        : null;

/**
 * @param {object} deps
 * @param {() => object} deps.routingNow - resolveRouting's answer (agents, marks, presenceWindowMs, cfg, access)
 * @param {() => object} deps.getApi - the live session
 * @param {() => {ownId: string|null, send2meId: string|null}} deps.ids
 * @param {ReturnType<import("./agents.js").createAgentPresence>|null} [deps.presence]
 * @param {ReturnType<import("./agents.js").createSentByStore>|null} [deps.sentBy]
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 * @param {"vi"|"en"} [deps.lang] - the language of the notices and the `@agents` answer
 * @param {(slug: string) => object} [deps.presenceOf] - stands in for the presence store (tests)
 * @param {(slug: string) => {online: boolean, since: number}} [deps.connectionOf] - stands in for the clients'
 *   connections (tests)
 * @param {string|null} [deps.accountDir] - where the routing state is saved (null: memory only)
 * @param {(threadId: string, limit: number) => object[]} [deps.history] - a conversation's cached messages, newest
 *   first (the staff inbox reads a conversation through it)
 * @param {() => Map<string, {name: string}>} [deps.threadNames] - the cached conversations' names (the staff inbox
 *   shows them; nothing else leaves the daemon about a conversation)
 * @param {(threadId: string, msgId: string) => object|null} [deps.findBuffered] - a message still in the agents' buffer
 * @param {(message: object) => void} [deps.deliver] - put a message in the agents' buffer (a rule's `pass`)
 * @param {((req: {requestId: string, threadId: string, agent: string}) => Promise<{text?: string, rev?: string,
 *   code?: string}>)|null} [deps.briefProvider] - answers a Chat history brief in the process; without it the request
 *   goes out as a `briefRequest` routing event and its answer comes back through `serve` action `brief`
 * @param {number} [deps.briefWaitMs] - how long `brief` waits for an answer before it says `pending`
 * @param {(msgId: string) => {threadId: string, threadType?: string|null, senderId?: string|null}|null}
 *   [deps.lookupMessage] - a cached message by id (a `forMsgId` the memo no longer holds, e.g. after a restart)
 * @param {(threadId: string) => string|null} [deps.threadTypeOf] - a cached conversation's type (`dm`/`user` or
 *   `group`), for the rule of the people in it
 * @param {ReturnType<import("./ai-sends.js").createAiSends>|null} [deps.aiSends] - the ids of the messages an AI sent
 *   through the other accounts of the service, as their engines report them
 * @param {number} [deps.aiSettleMs] - how long a message that may be such an AI's waits for its report
 */
export function createRouterRuntime({
    routingNow,
    getApi,
    ids,
    presence = null,
    sentBy = null,
    log = () => {},
    now = Date.now,
    lang = "vi",
    presenceOf: presenceOverride = null,
    connectionOf: connectionOverride = null,
    accountDir = null,
    history = null,
    threadNames = null,
    findBuffered = null,
    deliver = null,
    briefProvider = null,
    briefWaitMs = BRIEF_WAIT_MS,
    lookupMessage = null,
    threadTypeOf = null,
    aiSends = null,
    aiSettleMs = AI_SETTLE_MS,
}) {
    // Routing events (ids and decisions only, never a message's text). The fleet controller reads them after `seq`
    // moves and publishes them to the console (Activity, the staff inbox and its counts). They are kept sealed in the
    // account folder (owner, 2026-11-20) for `routing.logDays` (at least a day), so a restart or a deploy loses none;
    // the stream position (bootId, seq) is kept with them, so nothing is published twice.
    const eventsFile = accountDir ? join(accountDir, ROUTING_EVENTS_FILE) : null;
    let bootId = randomBytes(4).toString("hex");
    let events = [];
    let seq = 0;
    if (eventsFile && existsSync(eventsFile)) {
        try {
            const saved = readSealedJson(eventsFile, scopeOfDir(accountDir), EVENTS_SPEC);
            if (saved?.v === 1 && typeof saved.bootId === "string" && Number.isInteger(saved.seq)) {
                bootId = saved.bootId;
                seq = saved.seq;
                events = Array.isArray(saved.events) ? saved.events : [];
            }
        } catch (e) {
            log(`[router] ${ROUTING_EVENTS_FILE} cannot be read (${e.message}); starting a new event log`);
        }
    }
    const keepDays = () => Math.max(1, routingNow()?.logDays ?? 7);
    const prune = () => {
        const floor = now() - keepDays() * DAY_MS;
        const first = events.findIndex((e) => Date.parse(e.at) >= floor);
        if (first !== 0) events.splice(0, first < 0 ? events.length : first);
        if (events.length > ROUTING_EVENTS_MAX) events.splice(0, events.length - ROUTING_EVENTS_MAX);
    };
    let eventsTimer = null;
    const saveEvents = () => {
        eventsTimer = null;
        try {
            prune();
            writeSealedJson(eventsFile, scopeOfDir(accountDir), EVENTS_SPEC, { v: 1, bootId, seq, events });
        } catch (e) {
            log(`[router] ${ROUTING_EVENTS_FILE} not written: ${e.message}`);
        }
    };
    function emit(kind, fields = {}) {
        seq += 1;
        events.push({ id: `${bootId}-${seq}`, seq, at: new Date(now()).toISOString(), kind, ...fields });
        prune();
        if (eventsFile && !eventsTimer) {
            eventsTimer = setTimeout(saveEvents, STATE_WRITE_DELAY_MS);
            eventsTimer.unref?.();
        }
    }

    // What routing remembers: saved a moment after each change, read back at start (owner, 2026-11-20). Nothing about
    // access is kept: a state saved with the open calls of 3.9 to 3.11 (v2) loses them (each one's sender's rule is
    // kept in memory only, so a `callId` a client still names maps to its message for one release); one saved before
    // (v1) loses its permanent conversation grants and claims.
    const stateFile = accountDir ? join(accountDir, ROUTING_STATE_FILE) : null;
    let saveTimer = null;
    let memory = null;
    const reached = new Map(); // slug -> Map(threadId -> until), REACHED_MS
    const legacyCalls = new Map(); // callId of a v2 state -> its sender's rule (one release)
    let savedOwners = null; // the owner's ids found before, read back at start (ownerPhoneIds, below)
    const save = () => {
        saveTimer = null;
        try {
            writeSealedJson(stateFile, scopeOfDir(accountDir), STATE_SPEC, {
                v: 3,
                ...memory.snapshot(),
                owners: ownersSnapshot(),
                reached: [...reached].map(([slug, m]) => [slug, [...m].filter(([, until]) => until > now())]),
            });
        } catch (e) {
            log(`[router] ${ROUTING_STATE_FILE} not written: ${e.message}`);
        }
    };
    const changed = () => {
        if (!stateFile || saveTimer) return;
        saveTimer = setTimeout(save, STATE_WRITE_DELAY_MS);
        saveTimer.unref?.();
    };
    memory = createRoutingMemory({ now, onChange: changed });
    if (stateFile && existsSync(stateFile)) {
        try {
            const saved = readSealedJson(stateFile, scopeOfDir(accountDir), STATE_SPEC);
            memory.restore(saved);
            if (Array.isArray(saved?.owners)) savedOwners = saved.owners;
            for (const [slug, list] of Array.isArray(saved?.reached) ? saved.reached : [])
                if (typeof slug === "string" && Array.isArray(list))
                    reached.set(slug, new Map(list.filter(([, until]) => until > now())));
            if (saved?.v === 2) {
                for (const c of Array.isArray(saved.calls) ? saved.calls : []) {
                    if (!c || typeof c.id !== "string" || c.threadId === undefined || c.threadId === null) continue;
                    const last = Array.isArray(c.msgIds) && c.msgIds.length ? String(c.msgIds.at(-1)) : null;
                    legacyCalls.set(c.id, {
                        msgId: last ?? c.id,
                        threadId: String(c.threadId),
                        threadType: c.threadType === "group" ? "group" : "dm",
                        owner: c.owner === true,
                        level: typeof c.level === "string" ? c.level : "none",
                        group: c.group ?? null,
                        callerId: c.callerId ?? null,
                    });
                }
                log(
                    `[router] ${ROUTING_STATE_FILE}: the open calls of an older engine are dropped (no calls any more)`,
                );
                changed();
            } else if (saved?.v === 1) {
                log(`[router] ${ROUTING_STATE_FILE}: the permanent conversation grants and claims are dropped`);
                changed();
            }
        } catch (e) {
            log(`[router] ${ROUTING_STATE_FILE} cannot be read (${e.message}); starting without saved state`);
        }
    }
    // `loaded`: read at least once since the daemon started (until then a route naming a label matches nothing).
    // `byThread`: each conversation's labels as `{id, text}`; `ids`: every label id of the account.
    const labels = { at: 0, byThread: new Map(), ids: new Set(), loading: null, loaded: false };
    const lastNotice = new Map();
    const staffForwards = new Map(); // forwarded msgId/cliMsgId -> {threadId, threadType, staffId}
    const staffOpen = new Map(); // staff zaloUserId -> {threadId, threadType, staffId, until}

    const cfgNow = () => routingNow().cfg;
    const accessNow = () => routingNow()?.access ?? null;
    const on = () => Boolean(cfgNow()?.enabled);
    // The account's My Documents: its own id, its self-chat id (the session's `send2me_id`, remembered once seen, so a
    // parked socket without a session context still knows it), or `me` as the tools name it: `route_test` on it
    // takes the same My Documents path as a live message there (owner, 2026-12-09).
    let knownSend2me = null;
    const isMyDocuments = (threadId) => {
        const { ownId, send2meId } = ids();
        if (send2meId) knownSend2me = String(send2meId);
        const t = String(threadId ?? "");
        if (t.toLowerCase() === "me") return true;
        return [ownId, knownSend2me].some((x) => x && String(x) === t);
    };

    // The owner's other accounts, by phone (routing.ownerPhones), and the people of the access and guideline groups
    // named by phone: the id this account sees for each, looked up through it and kept; a number found is asked again
    // after 6 hours, one not found after 10 minutes (as the companion does).
    const ownerPhoneIds = new Map(); // phone -> {id, at, failed?}
    let ownersLoading = null; // the lookup going on, if any
    // The ids found before a restart are known at once (kept sealed with the routing state); each is looked up again.
    for (const o of savedOwners ?? [])
        if (typeof o?.p === "string" && /^\d+$/.test(String(o.id ?? "")))
            ownerPhoneIds.set(o.p, { id: String(o.id), at: 0 });
    function ownersSnapshot() {
        return [...ownerPhoneIds].filter(([, k]) => k.id).map(([p, k]) => ({ p, id: k.id }));
    }
    const groupPhones = () => [
        ...(routingNow()?.guidelines?.groups ?? []).flatMap((g) => g.phones ?? []),
        ...(routingNow()?.guidelines?.items ?? []).flatMap((g) => g.scope?.who?.phones ?? []),
        ...(accessNow()?.groups ?? []).flatMap((g) => g.phones ?? []),
        ...(cfgNow()?.routes ?? []).flatMap((r) => [
            ...(r.match?.senderPhones ?? []),
            ...(r.match?.trigger?.phones ?? []),
        ]),
        ...(cfgNow()?.peers?.accounts ?? []).map((a) => a.phone),
    ];
    /**
     * Look up the ids of the phone numbers the settings name (the owner's first), each again every 6 hours. A lookup
     * that fails or finds no id keeps the id found before (owner, 2026-12-07: a failed re-lookup made the owner a
     * stranger in his own DM) and is tried again in 10 minutes. Returns the lookup going on, if any.
     */
    function refreshOwners() {
        const phones = [...new Set([...(cfgNow()?.ownerPhones ?? []), ...groupPhones()])];
        const due = phones.filter((p) => {
            const k = ownerPhoneIds.get(p);
            return !k || now() - k.at >= (k.id && !k.failed ? 6 * 3600_000 : 600_000);
        });
        const api = getApi();
        if (ownersLoading || !due.length || typeof api?.findUser !== "function") return ownersLoading;
        // A lookup that failed or found no id: the id found before stays (owner, 2026-12-07), and it is tried again in
        // 10 minutes. (A global id fallback was dropped: Zalo's phone lookup gives none, and any id it could stand for
        // was found, and is kept, by the lookup that would have given it.)
        const keep = (p) => {
            const prev = ownerPhoneIds.get(p);
            ownerPhoneIds.set(p, { id: prev?.id ?? null, at: now(), failed: true });
        };
        ownersLoading = Promise.all(
            due.map((p) =>
                Promise.resolve()
                    .then(() => api.findUser(p))
                    .then((u) => {
                        const id = String(u?.uid ?? u?.userId ?? "");
                        if (!/^\d+$/.test(id)) return keep(p);
                        const prev = ownerPhoneIds.get(p);
                        ownerPhoneIds.set(p, { id, at: now() });
                        if (prev?.id !== id) changed();
                    })
                    .catch((e) => {
                        log(`[router] the owner's phone not looked up: ${e.message}`);
                        return keep(p);
                    }),
            ),
        ).finally(() => {
            ownersLoading = null;
        });
        return ownersLoading;
    }
    /**
     * Before deciding who sent a message: an owner's phone never looked up yet (a daemon just started, a number the
     * settings just added) is looked up first, for at most {@link OWNERS_WAIT_MS}, so the owner's first message is his
     * (owner, 2026-12-07: right after a restart the owner was a stranger in his own DM until the lookup ended).
     */
    async function ownersFirst() {
        const pending = refreshOwners();
        if (!pending || (cfgNow()?.ownerPhones ?? []).every((p) => ownerPhoneIds.has(p))) return;
        let timer = null;
        await Promise.race([pending, new Promise((r) => (timer = setTimeout(r, OWNERS_WAIT_MS)))]);
        clearTimeout(timer);
    }
    const ownerIds = () => {
        const phones = new Set(cfgNow()?.ownerPhones ?? []);
        return new Set([...ownerPhoneIds].filter(([p, k]) => phones.has(p) && k.id).map(([, k]) => k.id));
    };
    /** The ids found for some phone numbers (a number not looked up yet is asked for, and counts next time). */
    const idsForPhones = (phones) => {
        refreshOwners();
        const want = new Set(phones);
        return new Set([...ownerPhoneIds].filter(([p, k]) => want.has(p) && k.id).map(([, k]) => k.id));
    };
    /**
     * Whether a message's sender is the owner (rule 6: one owner list for routing, levels, guidelines and bots).
     *
     * @param {{senderId?: string|null, isSelf?: boolean, channel?: object}} m
     * @param {{botOwner?: boolean}} [o] - a Zalo Bot's own `owners` setting named the sender
     */
    const isOwner = (m, { botOwner = false } = {}) => {
        const { ownId } = ids();
        if (ownId && m?.channel?.kind !== "bot" && String(m?.senderId ?? "") === String(ownId)) return true;
        return isOwnerSender(m, { cfg: cfgNow(), ownerIds: ownerIds(), botOwner });
    };

    // The owner's other accounts in a group (routing.peers): its members, asked of Zalo at most every 10 minutes, and the
    // ones seen writing there.
    const groupMembers = new Map(); // groupId -> {ids: Set|null, complete, at}
    const seenInGroup = new Map(); // groupId -> Set of sender ids
    const notePeerSeen = (n) => {
        if (n?.threadType !== "group" || !n.senderId || !cfgNow()?.peers) return;
        const g = String(n.threadId);
        const s = seenInGroup.get(g) ?? new Set();
        s.add(String(n.senderId));
        if (s.size > 500) s.delete(s.values().next().value);
        seenInGroup.set(g, s);
        if (seenInGroup.size > 2000) seenInGroup.delete(seenInGroup.keys().next().value);
    };
    async function membersOf(groupId) {
        const g = String(groupId);
        const k = groupMembers.get(g);
        if (k && now() - k.at < 600_000) return k;
        let v = { ids: null, complete: false, at: now() };
        try {
            const r = await groupRole(getApi(), g, ids().ownId ?? null);
            if (r.found) v = { ids: new Set(r.memberIds), complete: r.memberIds.length >= r.totalMember, at: now() };
        } catch (e) {
            log(`[router] group members not read: ${e.message}`);
        }
        groupMembers.set(g, v);
        if (groupMembers.size > 2000) groupMembers.delete(groupMembers.keys().next().value);
        return v;
    }
    /**
     * The other account of the owner's that answers this call in a group instead of this one (peerAnswers), or null.
     * Its members known, an account is in the group when listed or seen writing there; a list Zalo cut short, or none,
     * counts the ones seen writing only.
     */
    async function peerTakes(n, { text, mentionIds, own }) {
        const p = cfgNow()?.peers;
        // A Zalo Bot's group is the bot's (`zb:` ids): the owner's other accounts are not in it as such, and its id is
        // never one the personal account's group lookup may be asked about.
        if (!p?.accounts?.length || n.threadType !== "group" || n.channel?.kind === "bot") return null;
        const byPhone = new Map([...ownerPhoneIds].filter(([, k]) => k.id).map(([ph, k]) => [ph, k.id]));
        const known = p.accounts.map((a) => ({ ...a, id: byPhone.get(a.phone) ?? null })).filter((a) => a.id);
        if (!known.length) return null;
        const calling = known.filter((a) => a.names.some((nm) => nameCalled(text ?? "", nm)));
        if (!calling.length) return null;
        const seen = seenInGroup.get(String(n.threadId)) ?? new Set();
        const m = calling.some((a) => !seen.has(a.id) && a.id !== String(n.senderId))
            ? await membersOf(n.threadId)
            : null;
        const peers = known.map((a) => ({ ...a, member: seen.has(a.id) || Boolean(m?.ids?.has(a.id)) }));
        return peerAnswers(n, { text, rank: p.rank, peers, mentionIds, ownId: ids().ownId ?? null, own });
    }

    const agentOf = (slug) => routingNow().agents.find((a) => a.slug === slug) ?? null;
    /** Every mark the account's own agents may start a message with, shown or not (src/core/routing-policy.js). */
    const agentMarks = () => routingNow().agents.map((a) => a.mark || defaultMark(a));
    /**
     * Whether a message is an AI's through one of the owner's other accounts (src/core/message-router.js
     * aiFromOwnerAccount): never his call, here or with routing off.
     */
    const fromOwnerAi = (m, cfg = cfgNow()) =>
        aiFromOwnerAccount(m, { cfg: cfg ?? {}, ownerIds: ownerIds(), agentMarks: agentMarks() });
    const companionOf = () => routingNow().agents.find((a) => a.kind === "companion" && a.enabled) ?? null;

    // ── AI messages of the service's other accounts (owner, 2026-12-07) ──
    // A message an AI sent through any account of the service (an agent, a Companion, a rule's reply, a notice), known
    // exactly by its ids (src/mcp/ai-sends.js), is never the owner calling, whoever owns that account: from one of the
    // owner's own accounts it calls nobody; from anyone else's, an AI here answers it once, and then nothing more from
    // an AI in that conversation until a person writes (no AI-to-AI chain, across tenants too).
    const aiRecent = new Map(); // msgId/cliMsgId -> {threadId, senderId, answered: boolean, owner, ids}
    const aiThreads = new Map(); // threadId -> {answered: boolean, at}
    const aiSenders = new Map(); // senderId -> at
    const aiSentSeen = { any: false };
    const cap = (map, max) => {
        while (map.size > max) map.delete(map.keys().next().value);
    };
    const msgIdsOf = (n) =>
        [n?.msgId, n?.cliMsgId].filter((v) => v !== undefined && v !== null && v !== "").map(String);
    const marked = (n, cfg) => {
        const text = typeof n?.text === "string" && n.text ? n.text : typeof n?.caption === "string" ? n.caption : "";
        const head = text.trimStart();
        if (!head) return false;
        return [AI_MARK, ...(cfg?.aiMarks ?? []), ...agentMarks()].some(
            (m) => typeof m === "string" && m.trim() !== "" && head.startsWith(m.trim()),
        );
    };
    const noteAiThread = (threadId, answered) => {
        const t = String(threadId);
        const prev = aiThreads.get(t);
        aiThreads.delete(t);
        aiThreads.set(t, { answered: Boolean(prev?.answered || answered), at: now() });
        cap(aiThreads, AI_THREADS_MAX);
    };
    // A send reported after its message was decided: its sender is known from now on, its conversation counts as one
    // an AI wrote in (answered already when it reached a responder), and the owner's rights its rule result gave are
    // taken back (it was never his message).
    aiSends?.onLearn((fresh) => {
        for (const id of fresh) {
            const r = aiRecent.get(id);
            if (!r) continue;
            aiRecent.delete(id);
            if (r.senderId) {
                aiSenders.set(r.senderId, now());
                cap(aiSenders, AI_SENDERS_MAX);
            }
            noteAiThread(r.threadId, r.answered);
            if (r.owner) notOwner(r.ids ?? [id]);
            log(`[router] message ${id} in ${r.threadId}: reported later as an AI's from another account`);
        }
    });
    /**
     * Whether a message is an AI's sent through another account of the service: `{by: "owner"}` from one of the
     * owner's accounts, `{by: "service"}` from anyone else's, with `loop` when an AI here answered one already since a
     * person last wrote. Null for a person's message. A message that may be an AI's waits for the report of its send.
     */
    async function aiOrigin(n, cfg) {
        if (!n || n.isSelf || n.channel?.kind === "bot" || n.type === "undo") return null;
        const idsN = msgIdsOf(n);
        const sender = n.senderId !== undefined && n.senderId !== null ? String(n.senderId) : null;
        const owner = isOwner(n);
        let ai = Boolean(aiSends?.has(idsN));
        // The mark: an AI of one of the owner's accounts names itself (the fallback where its engine reports nothing).
        if (!ai && owner && fromOwnerAi(n, cfg)) ai = true;
        else if (
            !ai &&
            aiSends &&
            idsN.length &&
            aiSettleMs > 0 &&
            ((sender && aiSenders.has(sender)) || marked(n, cfg))
        )
            ai = await aiSends.wait(idsN, aiSettleMs);
        // A reply quoting one of this account's responders, from an account of the service seen sending an AI's
        // message before and starting with an AI mark: an AI's, whoever owns that account, even with no report of its
        // send (owner, 2026-12-13), so two businesses' AIs never answer each other's quotes on the marks alone.
        if (!ai && sender && aiSenders.has(sender) && marked(n, cfg) && quotesOwnResponder(n)) ai = true;
        if (!ai) return null;
        if (sender) {
            aiSenders.delete(sender);
            aiSenders.set(sender, now());
            cap(aiSenders, AI_SENDERS_MAX);
        }
        const by = owner ? "owner" : "service";
        return by === "service" && aiThreads.get(String(n.threadId))?.answered ? { by, loop: true } : { by };
    }
    // ── Other users' assistants in a group (open work 2.7) ──
    // An AI's message in a group (known as one above: its send reported, or one of the owner's accounts) names the
    // assistant that wrote it: by its mark (`🤖 <name>:`) and by the Zalo name of the account it wrote from. Calling
    // one of those names in call position, its plain name too ("BotB, hi"), is a message addressed to that assistant,
    // not to this account's responders (decide, `ctx.peerNames`). Memory only: a restart learns them again the next
    // time that assistant writes in the group.
    const peerNamesIn = new Map(); // threadId -> Map(name key -> {words, at})
    function notePeerAssistant(n, ai) {
        if (!ai || !n || n.isSelf || n.threadType !== "group" || n.channel?.kind === "bot") return;
        const text = typeof n.text === "string" && n.text ? n.text : typeof n.caption === "string" ? n.caption : "";
        const found = [markName(text), ...[n.senderZaloName, n.senderName].map((x) => nameWords(x))].filter(
            (w) => Array.isArray(w) && w.length > 0 && w.length <= 4 && w.join(" ").length <= 40,
        );
        if (!found.length) return;
        const g = String(n.threadId);
        const names = peerNamesIn.get(g) ?? new Map();
        peerNamesIn.delete(g);
        // Whether another owner's assistant goes by it (not one of this owner's accounts): a call of such a name that
        // is also one of this account's responders' names calls neither (decide, `ctx.foreignNames`).
        const foreign = ai.by !== "owner";
        for (const w of found) {
            const key = w.join(" ");
            const was = names.get(key);
            names.delete(key);
            names.set(key, { words: w, at: now(), foreign: foreign || Boolean(was?.foreign) });
        }
        cap(names, PEER_NAMES_PER_GROUP);
        peerNamesIn.set(g, names);
        cap(peerNamesIn, PEER_NAMES_GROUPS);
    }
    /**
     * The names other users' assistants go by in a group, as learned there (their words); with `foreign`, only the
     * ones another owner's assistant goes by.
     */
    function peerNamesOf(threadId, { foreign = false } = {}) {
        const names = peerNamesIn.get(String(threadId));
        if (!names) return [];
        const floor = now() - PEER_NAMES_TTL_MS;
        for (const [key, e] of names) if (e.at < floor) names.delete(key);
        return [...names.values()].filter((e) => !foreign || e.foreign).map((e) => e.words);
    }
    /** Whether a message quotes one of this account's responders' own messages. */
    function quotesOwnResponder(n) {
        const q = n?.replyTo?.msgId ? String(n.replyTo.msgId) : null;
        const qc = n?.replyTo?.cliMsgId ? String(n.replyTo.cliMsgId) : null;
        const by = q || qc ? (sentBy?.lookup?.({ msgId: q, cliMsgId: qc }) ?? null) : null;
        return Boolean(by?.agent && agentOf(by.agent));
    }
    /** The log line of a typed call that names another owner's assistant too (ids only, never the name). */
    function logAmbiguous(n) {
        log(
            `[router] message ${n.msgId ?? "-"} in ${n.threadId}: its typed call names another user's assistant too, no call`,
        );
    }
    /** After a message was decided: a person's resets its conversation's loop guard; an AI's counts toward it. */
    function afterAi(n, ai, out) {
        const answered = Object.keys(out ?? {}).length > 0;
        if (ai) {
            if (ai.by === "service") noteAiThread(n.threadId, answered);
            return;
        }
        if (n.isSelf) return;
        aiThreads.delete(String(n.threadId));
        // Remembered a while: a report of its send arriving late still counts.
        const r = {
            threadId: String(n.threadId),
            senderId: n.senderId ? String(n.senderId) : null,
            answered,
            owner: Boolean(Object.values(out ?? {}).some((c) => c?.owner)),
            ids: msgIdsOf(n),
        };
        for (const id of msgIdsOf(n)) aiRecent.set(id, r);
        cap(aiRecent, AI_RECENT_MAX);
    }

    // An agent that left the account (deleted, or renamed: its short name is gone from routing.agents) keeps nothing
    // here: what was routed to it is forgotten, also when it left while this daemon was down (owner, 2026-11-30).
    // Staff, `human` and `nobody` are not agents and are kept.
    let agentsSeen = "";
    function forgetGoneAgents() {
        const slugs = routingNow().agents.map((a) => a.slug);
        const key = slugs.join(",");
        if (key === agentsSeen) return;
        agentsSeen = key;
        const live = new Set(slugs);
        for (const slug of reached.keys()) if (!live.has(slug) && reached.delete(slug)) changed();
        for (const slug of new Set(memory.agentsHeld()))
            if (slug && !live.has(slug) && !slug.startsWith("staff:") && !NOT_AGENTS.has(slug)) {
                if (memory.forgetAgent(slug))
                    log(`[router] agent ${slug} left the account: what was routed to it is forgotten`);
            }
    }

    /** A conversation's Zalo labels (`{id, text}`), as last read (refreshLabels). */
    const labelOf = (t) => labels.byThread.get(String(t)) ?? [];
    /** Every label id of the account, once read (null before: a label named by id may still match by its text). */
    const labelIdsNow = () => (labels.loaded ? labels.ids : null);

    function refreshLabels() {
        if (labels.loading || now() - labels.at < LABELS_TTL_MS) return;
        const api = getApi();
        if (typeof api?.getLabels !== "function") return;
        labels.loading = Promise.resolve(api.getLabels())
            .then((r) => {
                const byThread = new Map();
                const idsSeen = new Set();
                for (const l of r?.labelData ?? r?.labels ?? []) {
                    const id = l?.id === undefined || l?.id === null ? null : String(l.id);
                    if (id) idsSeen.add(id);
                    const label = { ...(id ? { id } : {}), text: String(l?.text ?? l?.name ?? "") };
                    for (const t of l?.conversations ?? []) {
                        const key = String(t).replace(/^g/, "");
                        if (!byThread.has(key)) byThread.set(key, []);
                        byThread.get(key).push(label);
                    }
                }
                labels.byThread = byThread;
                labels.ids = idsSeen;
                labels.at = now();
                labels.loaded = true;
            })
            .catch((e) => {
                log(`[router] labels not read: ${e.message}`);
                // Asked again after a short pause, not on every call.
                labels.at = now() - LABELS_TTL_MS + LABELS_RETRY_MS;
            })
            .finally(() => {
                labels.loading = null;
            });
    }

    /**
     * Whether a setting in force names a Zalo label: a route (its conversation labels or its trigger's), a Behaviour
     * group (`routing.access`), a guideline group or a guideline's audience.
     *
     * @returns {boolean}
     */
    function usesLabels() {
        const cfg = cfgNow();
        const named = (g) => g?.who === "labels" || g?.where?.kind === "labels";
        if (
            cfg?.enabled &&
            (cfg.routes ?? []).some(
                (r) => r.enabled !== false && (r.match?.labels?.length || r.match?.trigger?.who === "labels"),
            )
        )
            return true;
        if ((accessNow()?.groups ?? []).some(named)) return true;
        const g = routingNow()?.guidelines;
        if ((g?.groups ?? []).some(named)) return true;
        return (g?.items ?? []).some((x) => x.scope?.who?.kind === "labels" || x.scope?.where?.kind === "labels");
    }

    /**
     * Wait for the account's labels the first time they matter (at most LABELS_WAIT_MS): when a setting in force names
     * a Zalo label ({@link usesLabels}) and the labels were not read yet since the daemon started. Without this, right
     * after a start a route naming a label matched no conversation and its messages went to the default route.
     *
     * @returns {Promise<void>}
     */
    async function labelsFirst() {
        if (labels.loaded || !usesLabels()) return;
        refreshLabels();
        if (!labels.loading) return;
        let timer;
        await Promise.race([
            labels.loading,
            new Promise((r) => {
                timer = setTimeout(r, LABELS_WAIT_MS);
                timer.unref?.();
            }),
        ]);
        clearTimeout(timer);
    }

    const presenceOf = (slug) => {
        if (presenceOverride) return presenceOverride(slug);
        const r = routingNow();
        const agent = r.agents.find((a) => a.slug === slug) ?? null;
        if (!presence) return { state: "listening" };
        return presenceState(
            presence.list().map((e) => ({
                ...e,
                lastSeen: Date.parse(e.lastSeen ?? "") || 0,
                waits: e.waiting ? 1 : 0,
                statusAt: Date.parse(e.statusAt ?? "") || null,
            })),
            slug,
            { agent, windowMs: r.presenceWindowMs, now: now() },
        );
    };

    // A client's connection: its open waits only (src/mcp/agents.js connectionState). No presence store (a test
    // runtime): every client counts as connected.
    const connectionOf = (slug) => {
        if (connectionOverride) return connectionOverride(slug);
        if (!presence) return { online: true, since: 0 };
        return connectionState(
            presence.list().map((e) => ({
                key: e.key,
                waits: e.waiting ? 1 : 0,
                waitEndAt: Date.parse(e.waitEndAt ?? "") || null,
            })),
            slug,
            { now: now() },
        );
    };
    // Which conversations were told of which client's absence: `${slug}\n${threadId}` -> the absence (its `since`).
    const absenceTold = new Map();

    /** The decision for one message, with no side effect (the console's test box and `route_test`). */
    function test(
        msg,
        {
            cfg = cfgNow(),
            agents = routingNow().agents,
            at = now(),
            labelsOf = null,
            mentionsMe = false,
            bareText = null,
            botTarget = null,
            botOwner = false,
            botFollowUp = null,
            ownCallsOnly = false,
            ai = null,
            mentions = [],
        } = {},
    ) {
        return decide(msg, {
            peerNames: msg?.threadType === "group" ? peerNamesOf(msg.threadId) : [],
            foreignNames: msg?.threadType === "group" ? peerNamesOf(msg.threadId, { foreign: true }) : [],
            cfg,
            agents,
            now: at,
            mentionsMe,
            bareText,
            botTarget,
            botOwner,
            botFollowUp,
            ownCallsOnly,
            ai,
            mentions,
            ownId: ids().ownId ?? null,
            ownerIds: ownerIds(),
            agentMarks: agentMarks(),
            idsForPhones,
            myDocuments: isMyDocuments(msg.threadId),
            labelsOf: labelsOf ?? labelOf,
            labelIds: labelsOf ? null : labelIdsNow(),
            sentByOf: (id, cli = null) => sentBy?.lookup({ msgId: id, cliMsgId: cli }) ?? null,
            state: memory,
            presenceOf,
            connectionOf,
        });
    }

    async function send(text, threadId, threadType) {
        const api = getApi();
        return api.sendMessage(text, String(threadId), threadType === "group" ? 1 : 0);
    }

    function noticeOnce(key) {
        const t = lastNotice.get(key) ?? 0;
        if (now() - t < NOTICE_GAP_MS) return false;
        lastNotice.set(key, now());
        return true;
    }

    /** Forward a customer's message to a staff member's own Zalo (option B); his reply comes back through {@link onIncoming}. */
    async function forwardToStaff(staff, msg) {
        const who = msg.senderName || msg.senderId || "?";
        const text = `${STAFF_PREFIX} ${who}: ${msg.text || `[${msg.type || "message"}]`}\n↩ ${lang === "en" ? "Reply to this message to answer." : "Trả lời tin này để phản hồi."}`;
        const r = await send(text, staff.zaloUserId, "dm");
        const entry = { threadId: String(msg.threadId), threadType: msg.threadType, staffId: staff.id };
        for (const id of [r?.message?.msgId ?? r?.msgId, r?.message?.cliMsgId ?? r?.cliMsgId])
            if (id) staffForwards.set(String(id), entry);
        staffOpen.set(String(staff.zaloUserId), { ...entry, until: now() + STAFF_HANDOFF_MS });
    }

    /** The routing event of an AI's message that calls nobody (ids only). */
    const aiEventOf = (n, ai) => ({
        threadId: String(n.threadId),
        threadType: n.threadType === "group" ? "group" : "dm",
        msgId: n.msgId ? String(n.msgId) : null,
        to: "nobody",
        by: ai.loop ? "aiLoop" : "ai",
        ruleId: null,
    });

    /**
     * One of the account's own sends made by an AI (an agent's, the Companion's, a notice): reported to the other
     * accounts of the service as a routing event `aiSent` (ids only), and counted by the loop guard (an AI here
     * answered in a conversation where an AI of another account wrote since a person last did).
     */
    function noteAiSent(list, threadId = null) {
        const clean = [...new Set((list ?? []).filter((v) => v !== undefined && v !== null && v !== "").map(String))];
        if (!clean.length) return;
        aiSentSeen.any = true;
        emit("aiSent", {
            msgIds: clean,
            threadId: threadId === null || threadId === undefined ? null : String(threadId),
        });
        if (threadId !== null && threadId !== undefined && aiThreads.has(String(threadId)))
            noteAiThread(threadId, true);
    }

    // ── The conversations a person has taken over (src/core/conversation-holds.js) ──

    /** The hold of a conversation now, or null. */
    const heldNow = (threadId) => holdOf(routingNow()?.held, threadId, now());
    const anyHeld = () => (routingNow()?.held ?? []).some((h) => h.until === null || h.until > now());
    /** Whether a message is the owner calling a responder (by name, a mention, a reply to it, or in My Documents). */
    const ownerCalls = (s) =>
        s?.owner === true &&
        (s.called === true || isMyDocuments(s.threadId) || HOLD_CALLS.has(memory.routedMessage(s.msgId)?.by));

    // ── Each message's sender's rule (src/core/access.js) ──

    /** The sender of a message: who wrote it, whether that is the owner, and the level the Behaviour rules give him. */
    function callerOf(n, { botOwner = false, ai = null } = {}) {
        const { ownId } = ids();
        // An AI's message is never the owner's, whoever owns the account that sent it.
        const owner = !ai && isOwner(n, { botOwner });
        const callerId = n.isSelf && ownId ? String(ownId) : n.senderId ? String(n.senderId) : null;
        const { level, group } = callerLevel(accessNow(), {
            owner,
            userId: callerId ?? (n.threadType === "dm" ? String(n.threadId) : null),
            threadId: String(n.threadId),
            threadType: n.threadType === "group" ? "group" : n.threadType === "dm" ? "dm" : null,
            idsForPhones,
            labelsOf: labelOf,
            labelIds: labelIdsNow(),
        });
        return { owner, callerId, level, group };
    }

    // The sender's rule of each message handed on (msgId and cliMsgId -> rule result), memory only.
    const senders = new Map();
    /** Remember a message's sender's rule, so a tool call answering it (`forMsgId`) is decided by it. */
    function noteSender(n, caller) {
        const msgId = n?.msgId ? String(n.msgId) : null;
        if (!msgId) return null;
        const s = {
            msgId,
            threadId: String(n.threadId),
            threadType: n.threadType === "group" ? "group" : "dm",
            owner: Boolean(caller.owner),
            level: caller.level,
            group: caller.group ?? null,
            callerId: caller.callerId ?? null,
            called: senders.get(msgId)?.called === true,
        };
        for (const id of msgIdsOf(n)) {
            senders.delete(id);
            senders.set(id, s);
        }
        cap(senders, SENDERS_MAX);
        return s;
    }
    /** A message reported later as an AI's: its sender's rule never was the owner's. */
    function notOwner(msgIds) {
        for (const id of msgIds) {
            const s = senders.get(String(id));
            if (!s?.owner) continue;
            const { level, group } = callerLevel(accessNow(), {
                owner: false,
                userId: s.callerId,
                threadId: s.threadId,
                threadType: s.threadType,
                idsForPhones,
                labelsOf: labelOf,
                labelIds: labelIdsNow(),
            });
            Object.assign(s, { owner: false, level, group });
        }
    }
    /**
     * The sender's rule of the message a tool call answers: remembered when it was handed on, else worked out from the
     * cache (after a restart). From the cache only the account's own message that no agent sent is the owner's: a
     * message from one of his other accounts may be an AI's, and an AI's message is never his. Null: not known here.
     */
    function senderOf(msgId) {
        const id = String(msgId);
        const kept = senders.get(id);
        if (kept) return kept;
        let row = null;
        try {
            row = typeof lookupMessage === "function" ? lookupMessage(id) : null;
        } catch {
            row = null;
        }
        if (!row || row.threadId === undefined || row.threadId === null) return null;
        const { ownId } = ids();
        const isSelf = row.isSelf === true || Boolean(ownId && String(row.senderId ?? "") === String(ownId));
        const byAgent = isSelf && Boolean(sentBy?.lookup?.({ msgId: id }));
        const n = {
            msgId: id,
            threadId: String(row.threadId),
            threadType: row.threadType === "group" ? "group" : "dm",
            senderId: row.senderId ?? null,
            isSelf,
        };
        const caller = callerOf(n, { ai: isSelf && !byAgent ? null : { by: "cache" } });
        return noteSender(n, caller);
    }
    /** The sender's rule a tool call names: `forMsgId`, else a `callId` of an older engine's state (one release). */
    function senderFor({ forMsgId = null, callId = null } = {}) {
        if (forMsgId !== null && forMsgId !== undefined && String(forMsgId) !== "") {
            const s = senderOf(forMsgId);
            return s ? { sender: s } : { unknown: String(forMsgId) };
        }
        if (callId && legacyCalls.has(String(callId))) return { sender: legacyCalls.get(String(callId)) };
        return { sender: null };
    }
    /**
     * How a responder speaks to a sender (src/core/routing-policy.js voiceFor): the owner always `assistant`; a sender
     * in a Behaviour group with its own `voice` that one; anyone else the responder's own.
     *
     * @param {string|null} slug
     * @param {{owner?: boolean, group?: string|null}|null} caller - a sender's rule result
     * @returns {"assistant"|"me"}
     */
    function voiceOf(slug, caller) {
        const r = routingNow();
        const agent = r?.agents?.find((a) => a.slug === slug) ?? null;
        const group = caller?.group ? ((r?.access?.groups ?? []).find((g) => g.id === caller.group) ?? null) : null;
        return agentVoiceFor(agent, { owner: Boolean(caller?.owner), group, marks: r?.marks });
    }
    /** One responder's entry on a message: its sender's rule, how it reached the responder and its voice to him. */
    const reach = (n, caller, by, slug, { before = null } = {}) => {
        if (slug) noteReached(slug, n?.threadId);
        if (HOLD_CALLS.has(by)) for (const id of msgIdsOf(n)) if (senders.has(id)) senders.get(id).called = true;
        return callView({ ...caller, msgId: n?.msgId ? String(n.msgId) : null }, by, {
            voice: slug ? voiceOf(slug, caller) : null,
            before,
        });
    };
    /** A conversation a message of which went to an agent (saved again once a day, not at every message). */
    function noteReached(slug, threadId) {
        if (threadId === undefined || threadId === null) return;
        const t = String(threadId);
        const m = reached.get(slug) ?? new Map();
        reached.set(slug, m);
        const until = m.get(t) ?? 0;
        if (until - now() > REACHED_MS - DAY_MS) return;
        m.delete(t);
        m.set(t, now() + REACHED_MS);
        cap(m, REACHED_THREADS_MAX);
        changed();
    }
    /** Whether the conversation of a message (its sender's rule result) is one routed to the agent. */
    function wasRoutedTo(slug, s) {
        if ((reached.get(slug)?.get(String(s.threadId)) ?? 0) > now()) return true;
        // Kept longer than the conversations, and from before this engine kept them.
        return memory.routedMessage(s.msgId)?.agent === slug;
    }

    /**
     * A message for the responders, before it reaches them. Returns the message with its `route` (routing on; the
     * trigger removed from `text`, the original in `rawText`) and its `calls` (each responder's entry, by short name: the
     * sender's rule and how it reached it), or
     * null when it is not for the responders at all (a staff member's relayed reply; the owner's own message that
     * calls nobody).
     *
     * @param {object} n - a normalized message
     * @param {{mentionsMe?: boolean, bareText?: string|null, botTarget?: string|null, botOwner?: boolean,
     *   botFollowUp?: string|null, own?: boolean, mentionIds?: string[],
     *   mentions?: Array<{uid: string, pos: number, len: number}>}} [o] - `own`:
     *   the account's own message typed on a device, outside My Documents; `mentionIds`: the ids the message @mentions;
     *   `mentions`: its mention spans (a group mention of the account calls its Companion, a leading one of another
     *   user addresses the message elsewhere)
     * @returns {Promise<object|null>}
     */
    async function onIncoming(
        n,
        {
            mentionsMe = false,
            bareText = null,
            botTarget = null,
            botOwner = false,
            botFollowUp = null,
            own = false,
            mentionIds = [],
            mentions = [],
        } = {},
    ) {
        const cfg = cfgNow();
        notePeerSeen(n);
        const spans = Array.isArray(mentions) ? mentions : [];
        const mentioned = new Set([...(mentionIds ?? []), ...spans.map((m) => m?.uid)].filter(Boolean).map(String));
        if (!cfg?.enabled && !own) {
            // Routing off: nothing is routed; the account's Companion, when there is one, gets each message with its
            // sender's rule and answers by its rules.
            const companion = companionOf();
            // Content Zalo withheld (`unsupported`) is never a call: listed, nobody's turn. Nor is an AI's message
            // through one of the owner's other accounts: his accounts never answer each other.
            if (!companion || n.type === "undo" || n.unsupported === true || n.type === "unsupported") return n;
            await ownersFirst();
            const ai = await aiOrigin(n, cfg);
            notePeerAssistant(n, ai);
            if (ai && (ai.by === "owner" || ai.loop)) {
                log(
                    `[router] message ${n.msgId ?? "-"} in ${n.threadId}: ` +
                        (ai.loop
                            ? "an AI answering an AI answered already"
                            : "an AI's from the owner's other account") +
                        ", not handed on",
                );
                emit("routed", aiEventOf(n, ai));
                return { ...n, ai };
            }
            // A Behaviour group naming a Zalo label matches by the labels read.
            if (usesLabels()) {
                await labelsFirst();
                refreshLabels();
            }
            // In a group, the Companion gets only what is addressed to its account (owner, 2026-12-13): a call of it
            // (`trigger`), a mention of the account (`mention`), a reply to it (`reply`), or a message addressed to
            // nobody in particular (`companion`, as before). One addressed elsewhere (another user's mention, another
            // responder's or another account's name) or the owner talking to people reaches it marked `elsewhere`, with
            // no call. In a DM every message reaches it; a call of it there (its name, a reply to it) says so.
            let by = "companion";
            let ambiguous = null;
            const d =
                n.channel?.kind !== "bot"
                    ? test(n, {
                          cfg: { ...cfg, routes: [], default: { target: companion.slug, fallback: null } },
                          mentionsMe,
                          bareText,
                          botOwner,
                          ai,
                          mentions: spans,
                      })
                    : null;
            if (d && n.threadType === "group" && d.to !== companion.slug) {
                log(`[router] message ${n.msgId ?? "-"} in ${n.threadId}: not for the Companion (${d.by})`);
                emit("routed", {
                    threadId: String(n.threadId),
                    threadType: "group",
                    msgId: n.msgId ? String(n.msgId) : null,
                    to: "nobody",
                    by: d.by,
                    ...(d.ambiguous ? { ambiguous: true } : {}),
                });
                return { ...n, ...(ai ? { ai } : {}), elsewhere: true };
            }
            if (d && d.to === companion.slug && ["trigger", "mention", "reply"].includes(d.by)) by = d.by;
            if (d && n.threadType === "group") {
                ambiguous = d.ambiguous ?? null;
                if (ambiguous) logAmbiguous(n);
            }
            // Several of the owner's accounts in a group answer the Companion's call: one of them only.
            const names = cfg?.callNames?.[companion.slug] ?? [];
            if (
                n.threadType === "group" &&
                by === "trigger" &&
                names.some((nm) => nameCalled(bareText ?? n.text ?? "", nm))
            ) {
                const other = await peerTakes(n, { text: bareText ?? n.text ?? "", mentionIds: mentioned, own: false });
                if (other) {
                    log(
                        `[router] message ${n.msgId ?? "-"} in ${n.threadId}: another of the owner's accounts answers (${other.why})`,
                    );
                    emit("routed", {
                        threadId: String(n.threadId),
                        threadType: "group",
                        msgId: n.msgId ? String(n.msgId) : null,
                        to: "nobody",
                        by: "peer",
                    });
                    return { ...n, ...(ai ? { ai } : {}), elsewhere: true };
                }
            }
            const caller = callerOf(n, { botOwner, ai });
            noteSender(n, caller);
            const out = {
                [companion.slug]: { ...reach(n, caller, by, companion.slug), ...(ambiguous ? { ambiguous } : {}) },
            };
            afterAi(n, ai, out);
            return { ...n, ...(ai ? { ai } : {}), calls: out };
        }
        // A staff member answering on his own Zalo (option B): relayed to the customer, never shown to the agents. A
        // Zalo Bot's sender is never one (its ids are the bot's own).
        const staff =
            own || n.channel?.kind === "bot"
                ? null
                : cfg.staff.find((s) => s.zaloUserId && s.zaloUserId === String(n.senderId) && n.threadType === "dm");
        if (staff && String(n.threadId) === staff.zaloUserId) {
            const quoted = n.replyTo?.msgId ? staffForwards.get(String(n.replyTo.msgId)) : null;
            const open = staffOpen.get(staff.zaloUserId);
            const to = quoted ?? (open && open.until > now() ? open : null);
            if (to) {
                const mark = staff.mark || `👤 ${staff.name}:`;
                try {
                    const r = await send(`${mark} ${n.text ?? ""}`.trim(), to.threadId, to.threadType);
                    sentBy?.record(
                        [r?.message?.msgId ?? r?.msgId, r?.message?.cliMsgId ?? r?.cliMsgId]
                            .filter(Boolean)
                            .map(String),
                        { agent: { slug: `staff:${staff.id}`, name: staff.name }, sub: null, credential: "staff" },
                        to.threadId,
                    );
                    emit("staffReply", {
                        threadId: to.threadId,
                        threadType: to.threadType,
                        by: `staff:${staff.id}`,
                        channel: "zalo",
                    });
                } catch (e) {
                    log(`[router] staff reply not relayed: ${e.message}`);
                }
                return null;
            }
        }
        await labelsFirst();
        refreshLabels();
        await ownersFirst();
        forgetGoneAgents();
        const ownCall = own && !isMyDocuments(n.threadId);
        const ai = own ? null : await aiOrigin(n, cfg);
        notePeerAssistant(n, ai);
        let d = test(n, {
            cfg,
            mentionsMe,
            bareText,
            botTarget,
            botOwner,
            botFollowUp,
            ownCallsOnly: ownCall,
            ai,
            mentions: spans,
        });
        // A call several of the owner's accounts in a group would take: one of them answers, the others observe.
        if (d.by === "trigger" && agentOf(d.to) && n.threadType === "group") {
            const other = await peerTakes(n, { text: bareText ?? n.text ?? "", mentionIds: mentioned, own });
            if (other) {
                log(
                    `[router] message ${n.msgId ?? "-"} in ${n.threadId}: another of the owner's accounts answers (${other.why})`,
                );
                d = {
                    ...d,
                    to: "nobody",
                    by: "peer",
                    ruleId: null,
                    observers: [],
                    before: undefined,
                    text: undefined,
                    queued: undefined,
                    notice: undefined,
                };
            }
        }
        // The owner's own words to people stay his: only a call of his reaches a responder.
        if (ownCall && !agentOf(d.to)) return null;
        const caller = callerOf(n, { botOwner, ai });
        noteSender(n, caller);
        const routed = {
            ...n,
            ...(ai ? { ai } : {}),
            route: { to: d.to, by: d.by, ruleId: d.ruleId, observers: d.observers },
        };
        if (d.before) routed.route.before = d.before;
        if (d.queued) {
            routed.route.queued = true;
            const absence = absenceFor(d, n, cfg);
            if (absence) routed.route.absence = absence;
            log(
                `[router] ${d.to} is offline: message ${n.msgId ?? "-"} in ${n.threadId} is queued for it` +
                    (absence ? `; ${absence.notifier} tells the sender` : ""),
            );
        }
        apply(d, n, routed, caller);
        if (d.ambiguous) {
            routed.route.ambiguous = d.ambiguous;
            for (const c of Object.values(routed.calls ?? {})) if (c) c.ambiguous = d.ambiguous;
            logAmbiguous(n);
        }
        if (!own) afterAi(n, ai, routed.calls);
        // A fallback is never silent: logged here, kept as a routing event (the console's Activity) and told to the owner.
        if (d.by === "fallback")
            log(
                `[router] fallback: ${d.before} is ${d.reason ?? "unavailable"}; message ${n.msgId ?? "-"} in ${n.threadId} went to ${d.to}`,
            );
        emit(d.by === "fallback" ? "fallback" : d.queued ? "queued" : "routed", {
            threadId: String(n.threadId),
            threadType: n.threadType === "group" ? "group" : "dm",
            msgId: n.msgId ? String(n.msgId) : null,
            to: d.to,
            by: d.by,
            ruleId: d.ruleId ?? null,
            ...(n.isSelf ? { own: true } : {}),
            ...(n.channel?.kind === "bot" ? { channel: `bot:${n.channel.bot}` } : {}),
            ...(d.before ? { before: d.before } : {}),
            ...(d.reason ? { reason: d.reason } : {}),
            ...(routed.route.absence ? { notifier: routed.route.absence.notifier } : {}),
            ...(d.ambiguous ? { ambiguous: true } : {}),
        });
        if (d.text !== undefined && d.text !== n.text) Object.assign(routed, { rawText: n.text, text: d.text });
        if (d.to.startsWith("staff:")) {
            const s = cfg.staff.find((x) => `staff:${x.id}` === d.to);
            if (s?.channels.includes("zalo"))
                forwardToStaff(s, n).catch((e) => log(`[router] staff forward failed: ${e.message}`));
        }
        if (d.notice) notice(d, n).catch((e) => log(`[router] notice not sent: ${e.message}`));
        return routed;
    }

    /**
     * The absence notice for a message queued for an offline client: once per conversation and absence, the default
     * route's agent (the companion, as a rule) tells the sender, in its own words under its own rules (owner,
     * 2026-11-27); the engine sends no text of its own. Null when it was told already, or no agent can tell it.
     */
    function absenceFor(d, n, cfg) {
        const notifier = agentOf(cfg.default.target);
        if (!notifier || notifier.slug === d.to || !notifier.enabled || presenceOf(notifier.slug).state === "disabled")
            return null;
        const key = `${d.to}\n${n.threadId}`;
        const since = d.notice?.away?.since ?? 0;
        if (absenceTold.has(key) && absenceTold.get(key) === since) return null;
        absenceTold.set(key, since);
        if (absenceTold.size > 10_000) absenceTold.delete(absenceTold.keys().next().value);
        return {
            agent: d.to,
            name: d.notice?.away?.name ?? d.to,
            notifier: notifier.slug,
            ...(cfg.awayNotice ? { guidance: cfg.awayNotice } : {}),
        };
    }

    /**
     * A decision's effects: the responder a message went to is remembered (a reply quoting it reaches it again), a
     * staff member's inbox gets the conversation, and each responder the message reaches gets it with its sender's
     * rule. The rule is the same for every one of them: how a message reached a responder (target, observer, absence
     * notifier) is delivery and never changes the level (owner, 2026-12-09).
     */
    function apply(d, n, routed, caller) {
        if (n.msgId && d.by !== "fallback" && agentOf(d.to)) memory.noteMessage(n.msgId, d.to, undefined, d.by);
        if (d.to.startsWith("staff:")) memory.noteStaff(d.to, n.threadId);
        const out = {};
        // A fallback keeps the call it was (owner, 2026-12-22): `by` as it reached the agent turned off, and `before`.
        if (agentOf(d.to))
            out[d.to] =
                d.by === "fallback"
                    ? reach(n, caller, d.calledBy ?? "fallback", d.to, { before: d.before ?? null })
                    : reach(n, caller, d.by, d.to);
        for (const o of d.observers ?? []) if (agentOf(o) && !out[o]) out[o] = reach(n, caller, "observe", o);
        const notifier = routed.route.absence?.notifier;
        if (notifier && agentOf(notifier) && !out[notifier]) out[notifier] = reach(n, caller, "absence", notifier);
        if (Object.keys(out).length) routed.calls = out;
    }

    async function notice(d, n) {
        const { send2meId, ownId } = ids();
        // An automatic text is no person's: none in a conversation a person has.
        if (d.notice.autoReply && !heldNow(n.threadId) && noticeOnce(`auto:${n.threadId}`)) {
            const r = await send(d.notice.autoReply, n.threadId, n.threadType);
            noteAiSent([r?.message?.msgId ?? r?.msgId, r?.message?.cliMsgId ?? r?.cliMsgId], n.threadId);
        }
        if (d.notice.owner && noticeOnce(`owner:${d.before}:${d.to}`)) {
            await send(fallbackNoticeText(d, n.threadId, lang), send2meId || ownId, "dm");
        }
    }

    /**
     * One of the account's own messages (sent from the owner's phone, PC or web, or by an agent): `@agents` is
     * answered in My Documents.
     *
     * @param {object} n - the normalized message
     * @param {{byAgent: boolean}} opts - whether it is the echo of an agent's send
     * @returns {Promise<"answered"|null>}
     */
    async function onOwn(n, { byAgent }) {
        if (byAgent) return null;
        const text = String(n.text ?? "").trim();
        if (/^@agents\b/i.test(text)) {
            const r = routingNow();
            if (!r.agents.length) return null;
            const list = r.agents.filter((a) => a.enabled).map((a) => ({ ...a, presence: presenceOf(a.slug) }));
            const { send2meId, ownId } = ids();
            // Answered in My Documents only: typed in a customer's chat, the list must not reach the customer.
            await send(agentsListText(list, lang, cfgNow()), send2meId || ownId, "dm").catch((e) =>
                log(`[router] @agents: ${e.message}`),
            );
            return "answered";
        }
        return null;
    }

    /**
     * A companion rule's hand-off (owner, 2026-11-30): one message, and the message it quotes, go to an agent as its
     * `#tag` would send them, with the sender's rule as it is: a hand-off is delivery and never lifts a level (owner,
     * 2026-12-09: a `read` sender's message is read only). Replies quoting either come back to it. `human` tells the
     * owner in My Documents instead.
     */
    async function pass(cfg, p) {
        const threadId = threadOf(p);
        const msgId = String(p.msgId ?? "");
        if (!msgId) throw new Error("pass needs msgId");
        const to = String(p.to ?? "");
        const isAgent = routingNow().agents.some((a) => a.slug === to && a.enabled);
        const isStaff = to.startsWith("staff:") && cfg.staff.some((s) => `staff:${s.id}` === to);
        if (to === "human") {
            const { send2meId, ownId } = ids();
            const text =
                lang === "en"
                    ? `📌 A rule passed a message to you (conversation ${threadId}).`
                    : `📌 Một quy tắc chuyển cho bạn một tin (cuộc trò chuyện ${threadId}).`;
            await send(text, send2meId || ownId, "dm");
            emit("passed", { threadId, msgId, to });
            return { passed: true, to };
        }
        if (!isAgent && !isStaff) throw new Error("to is not an agent of this account or a staff member");
        const message = typeof findBuffered === "function" ? findBuffered(threadId, msgId) : null;
        const quotedId = message?.replyTo?.msgId ? String(message.replyTo.msgId) : null;
        const quoted = quotedId && typeof findBuffered === "function" ? findBuffered(threadId, quotedId) : null;
        const route = {
            to,
            by: "pass",
            ruleId: p.ruleId ? String(p.ruleId) : null,
            observers: [],
        };
        let callOut = null;
        if (isAgent) {
            const base = message ?? {
                threadId,
                threadType: p.threadType === "group" ? "group" : "dm",
                senderId: p.senderId ? String(p.senderId) : null,
                msgId,
            };
            const n = { ...base, threadId, msgId };
            // The message's own rule result when it was handed on before; else its sender's rule now.
            const caller = senders.get(msgId) ?? callerOf(n, { ai: base.ai ?? null });
            noteSender(n, caller);
            callOut = reach(n, caller, "pass", to);
        } else memory.noteStaff(to, threadId);
        for (const [id, m] of [
            [quotedId, quoted],
            [msgId, message],
        ]) {
            if (!id) continue;
            memory.noteMessage(id, to);
            if (m && typeof deliver === "function")
                deliver({
                    ...m,
                    route: { ...route, ...(id === quotedId ? { quotedBy: msgId } : {}) },
                    ...(callOut ? { calls: { [to]: callOut } } : {}),
                });
        }
        emit("passed", { threadId, msgId, to });
        return {
            passed: true,
            to,
            delivered: Boolean(message),
            quoted: quotedId,
            quotedDelivered: Boolean(quoted),
            ...(callOut ? { callId: null, forMsgId: callOut.forMsgId, level: callOut.level } : {}),
        };
    }

    // The messages the Companion handed to another agent (msgId -> the agent), memory only: once per message.
    const handedOff = new Map();

    /**
     * The Companion hands one incoming message to another agent of the account (owner, 2026-12-21): the original
     * message goes into that agent's queue as if routed to it (`route.by: "handoff"`, `route.handoff: {from, reason}`),
     * with its sender's rule as it is, so that agent answers as itself; nothing is posted in the chat. An offline client
     * keeps it queued and the sender is told of its absence as for any message routed to it. Only the account's own
     * Companion may hand off, only to another agent that is on, only a message still in the buffer that someone else
     * wrote, and only once per message; a reply quoting the message then goes to that agent too.
     *
     * @param {{agent?: object|null}} who - the caller (src/mcp/agents.js resolveCaller)
     * @param {{threadId?: string, msgId?: string, to?: string, reason?: string|null}} p
     * @returns {{handedOff: true, to: string, threadId: string, msgId: string, queued: boolean}|
     *   {refused: true, code: string, message: string}}
     */
    function handOff(who, p = {}) {
        const refuse = (code, message) => ({ refused: true, code, message });
        const from = who?.agent ?? null;
        if (!from || from.kind !== "companion")
            return refuse("NOT_COMPANION", "Only the account's assistant (its Companion) hands a message to an agent.");
        const cfg = cfgNow();
        if (!cfg?.enabled) return refuse("ROUTING_OFF", "The Companion Router is off on this account.");
        const to = String(p.to ?? "").trim();
        if (to === from.slug) return refuse("SELF", "A message cannot be handed to yourself.");
        const agent = agentOf(to);
        if (!agent) return refuse("UNKNOWN_AGENT", `No agent "${to}" on this account.`);
        if (!agent.enabled || presenceOf(agent.slug).state === "disabled")
            return refuse("AGENT_OFF", `The agent "${to}" is turned off.`);
        const threadId = String(p.threadId ?? "");
        const msgId = String(p.msgId ?? "");
        if (!THREAD_ID.test(threadId) || !msgId)
            return refuse("UNKNOWN_MESSAGE", "Name the message to hand over by its threadId and msgId.");
        const message = typeof findBuffered === "function" ? findBuffered(threadId, msgId) : null;
        // Without the work power it hands over only what was sent to it.
        if (message && workOff(who) && !sentTo(message, from.slug)) return refuse(NO_WORK_POWER, NO_WORK_MESSAGE);
        if (!message || message.isSelf === true || message.system === true)
            return refuse(
                "UNKNOWN_MESSAGE",
                "That message is not an incoming message of this conversation still kept.",
            );
        if (handedOff.has(msgId))
            return refuse("ALREADY_HANDED_OFF", `That message was handed to "${handedOff.get(msgId)}" already.`);
        handedOff.set(msgId, agent.slug);
        if (handedOff.size > 10_000) handedOff.delete(handedOff.keys().next().value);
        const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim().slice(0, 200) : null;
        // The message as it came, without the buffer's cursor or the decision it had before.
        const base = { ...message };
        for (const k of ["_cursor", "calls", "route", "call", "role", "forMe"]) delete base[k];
        const n = { ...base, threadId, msgId };
        // The message's own rule result when it was handed on before; else its sender's rule now.
        const caller = senders.get(msgId) ?? callerOf(n, { ai: base.ai ?? null });
        noteSender(n, caller);
        memory.noteMessage(msgId, agent.slug, undefined, "handoff");
        const route = {
            to: agent.slug,
            by: "handoff",
            ruleId: null,
            observers: [],
            handoff: { from: from.slug, ...(reason ? { reason } : {}) },
        };
        const calls = { [agent.slug]: reach(n, caller, "handoff", agent.slug) };
        // An offline client keeps it queued, as a message routed to it would be (an on-demand one is never offline).
        const conn = agent.type === "client" && agent.delivery !== "onDemand" ? connectionOf(agent.slug) : null;
        if (conn && !conn.online) {
            route.queued = true;
            const absence = absenceFor(
                { to: agent.slug, notice: { away: { agent: agent.slug, name: agent.name, since: conn.since } } },
                n,
                cfg,
            );
            if (absence) {
                route.absence = absence;
                if (agentOf(absence.notifier)) calls[absence.notifier] = reach(n, caller, "absence", absence.notifier);
            }
        }
        if (typeof deliver === "function") deliver({ ...n, route, calls });
        log(
            `[router] hand-off: message ${msgId} in ${threadId} from ${from.slug} to ${agent.slug}` +
                (route.queued ? " (offline: queued for it)" : ""),
        );
        emit(route.queued ? "queued" : "routed", {
            threadId,
            threadType: n.threadType === "group" ? "group" : "dm",
            msgId,
            to: agent.slug,
            by: "handoff",
            ruleId: null,
            from: from.slug,
            ...(route.absence ? { notifier: route.absence.notifier } : {}),
        });
        return { handedOff: true, to: agent.slug, threadId, msgId, queued: Boolean(route.queued) };
    }

    // ── The owner's guidelines for the agents (src/core/agent-guidelines.js) ──

    /**
     * A conversation's permission group: the first of `routing.guidelines.groups` that matches its sender (with none,
     * its DM peer) or, for `groups`, the conversation itself.
     *
     * @param {string|null} threadId
     * @param {{senderId?: string|null, isSelf?: boolean}} [opts]
     * @returns {string|null}
     */
    function groupOf(threadId, { senderId = null, isSelf = false, threadType = null } = {}) {
        const groups = routingNow()?.guidelines?.groups ?? [];
        if (!groups.length || threadId === null || threadId === undefined) return null;
        const own = ids()?.ownId;
        const ownId = own ? String(own) : null;
        const userId = isSelf && ownId ? ownId : (senderId ?? threadId);
        return permissionGroupOf(groups, {
            userId: userId === null ? null : String(userId),
            groupId: String(threadId),
            threadType,
            isOwner: (uid) => isOwner({ senderId: uid }),
            idsForPhones,
            labelsOf: labelOf,
            labelIds: labelIdsNow(),
        });
    }

    /**
     * The guidelines that apply to an agent, in a conversation when one is named.
     *
     * @param {object|null} agent
     * @param {{threadId?: string|null, senderId?: string|null, isSelf?: boolean, threadType?: string|null}} [where]
     * @returns {{group: string|null, rev: string, guidelines: object[]}}
     */
    function guidelinesOf(agent, { threadId = null, senderId = null, isSelf = false, threadType = null } = {}) {
        const all = routingNow()?.guidelines;
        if (!agent || !all?.items?.length) return { group: null, rev: "", guidelines: [] };
        const type = threadType === "group" || threadType === "dm" ? threadType : null;
        const group = threadId === null ? null : groupOf(threadId, { senderId, isSelf, threadType: type });
        const own = ids()?.ownId;
        const sender = isSelf && own ? String(own) : senderId;
        const list = guidelinesFor(all, agent, {
            threadId,
            group,
            threadType: type,
            senderId: sender,
            owner: isSelf || (sender ? isOwner({ senderId: sender }) : false),
            idsForPhones,
            labelsOf: labelOf,
            labelIds: labelIdsNow(),
        });
        return { group, rev: guidelinesRev(list), guidelines: list };
    }

    // ── The Chat history brief (`zalo_inbox` `brief`): asked of a provider, kept in memory only ──
    const briefCache = new Map(); // threadId -> {text, rev, got} | {code, got}
    const briefWaiting = new Map(); // requestId -> {threadId, agent, at, promise, resolve}
    const briefByThread = new Map(); // threadId -> requestId (one open request per conversation)
    const pruneBriefs = () => {
        for (const [t, b] of briefCache) if (now() - b.got > BRIEF_CACHE_MS) briefCache.delete(t);
        for (const [id, w] of briefWaiting)
            if (now() - w.at > BRIEF_REQUEST_TTL_MS) {
                briefWaiting.delete(id);
                if (briefByThread.get(w.threadId) === id) briefByThread.delete(w.threadId);
            }
    };
    const briefReply = (threadId, b) =>
        b.code
            ? { threadId, brief: null, code: b.code }
            : { threadId, brief: { text: b.text, rev: b.rev, at: new Date(b.got).toISOString() } };

    function takeBriefAnswer(requestId, answer) {
        const w = briefWaiting.get(requestId);
        if (!w) return false;
        briefWaiting.delete(requestId);
        if (briefByThread.get(w.threadId) === requestId) briefByThread.delete(w.threadId);
        const code = answer?.code ? String(answer.code) : null;
        const text = typeof answer?.text === "string" ? answer.text : null;
        let b;
        if (code || text === null) b = { code: BRIEF_CODES.includes(code) ? code : "COMPANION_ERROR", got: now() };
        else if (Buffer.byteLength(text, "utf8") > MAX_BRIEF_BYTES) b = { code: "TOO_LARGE", got: now() };
        else b = { text, rev: answer.rev ? String(answer.rev).slice(0, 64) : null, got: now() };
        briefCache.set(w.threadId, b);
        w.resolve(b);
        return true;
    }

    /**
     * An agent's `brief`: the conversation's Chat history brief from the provider, or `pending` when it did not answer
     * in time (asking again returns it once it came). The caller has checked who may ask.
     *
     * @param {{agent: object}} who
     * @param {string} threadId
     * @param {{waitMs?: number}} [opts]
     * @returns {Promise<object>}
     */
    async function brief(who, threadId, { waitMs = briefWaitMs } = {}) {
        pruneBriefs();
        const t = String(threadId);
        const cached = briefCache.get(t);
        if (cached) return briefReply(t, cached);
        let requestId = briefByThread.get(t);
        let w = requestId ? briefWaiting.get(requestId) : null;
        if (!w) {
            requestId = randomBytes(8).toString("hex");
            let resolve;
            const promise = new Promise((r) => {
                resolve = r;
            });
            w = { threadId: t, agent: who.agent.slug, at: now(), promise, resolve };
            briefWaiting.set(requestId, w);
            briefByThread.set(t, requestId);
            const req = { requestId, threadId: t, agent: who.agent.slug };
            if (typeof briefProvider === "function") {
                const id = requestId;
                Promise.resolve()
                    .then(() => briefProvider(req))
                    .then(
                        (a) => takeBriefAnswer(id, a),
                        (e) => {
                            log(`[router] brief provider failed: ${e.message}`);
                            takeBriefAnswer(id, { code: "COMPANION_ERROR" });
                        },
                    );
            } else emit("briefRequest", req);
        }
        let timer;
        const timeout = new Promise((r) => {
            // Not unref'd: the wait belongs to a call in progress and is always cleared below; an unref'd timer let a
            // process with nothing else pending (Node 22's test runner) end before the brief's answer or its timeout.
            timer = setTimeout(() => r(null), Math.max(0, waitMs));
        });
        const b = await Promise.race([w.promise, timeout]);
        clearTimeout(timer);
        if (b) return briefReply(t, b);
        return { threadId: t, status: "pending", requestId, retryAfterSec: 15 };
    }

    // ── Access (src/core/access.js): one decision for every tool and list, from the rules only ──

    /** The owner's level (the `owner` access group's; `full` without one). */
    const ownerLevel = () => ownerLevelOf(accessNow());

    /** Whether a connection acts as the owner when it names no message (src/mcp/agents.js isOwnerPrincipal). */
    const isOwnerConnection = (who) => isOwnerPrincipal(who, now());

    // ── The agent's own powers (src/core/agent-powers.js), read at each call ──

    /** Whether the caller is an agent whose `work` power is off now. */
    const workOff = (who) => powersInEffect(who, now())?.work === false;
    /** Whether a buffered message was sent to an agent: its target, an observer, or told of an absence. */
    const sentTo = (m, slug) =>
        Boolean(m?.calls?.[slug]) ||
        m?.route?.to === slug ||
        m?.route?.absence?.notifier === slug ||
        (m?.route?.observers ?? []).includes(slug);

    const powerReads = new Map(); // agent, tool and conversation -> when its last work read was noted
    /**
     * Note in the routing events (`power`) that an agent used one of its powers, was refused for want of it, or was
     * told to ask: ids only. Only an agent with `powers` has any. A work read is noted at most once an hour per agent,
     * tool and conversation.
     *
     * @param {object} who
     * @param {{power: "work"|"risky", action: string, threadId?: string|null, outcome: "used"|"asked"|"refused",
     *   read?: boolean}} p - `action`: the tool with its action, or the guarded action's key
     */
    function notePower(who, { power, action, threadId = null, outcome, read = false }) {
        if (!powersInEffect(who, now())) return;
        const agent = who.agent.slug;
        const t = EVENT_THREAD.test(String(threadId ?? "")) ? String(threadId) : null;
        if (read) {
            const key = [agent, String(action).split(" ")[0], t ?? ""].join("\n");
            if (now() - (powerReads.get(key) ?? -Infinity) < POWER_READ_EVERY_MS) return;
            powerReads.delete(key);
            powerReads.set(key, now());
            cap(powerReads, POWER_READS_MAX);
        }
        emit("power", { agent, power, action, ...(t && { threadId: t }), outcome });
    }

    /**
     * The rule for the people in a conversation (for a connection that is not the owner's, naming no message): the
     * Behaviour group a DM's peer or a group's members fall in, never the owner's own rights. My Documents is the
     * owner's: none (sending there is allowed anyway: that is telling him).
     */
    function conversationRule(threadId) {
        const t = String(threadId);
        if (isMyDocuments(t)) return { level: "none", group: null };
        let type = null;
        try {
            type = typeof threadTypeOf === "function" ? threadTypeOf(t) : null;
        } catch {
            type = null;
        }
        const threadType = type === "group" ? "group" : type === "dm" || type === "user" ? "dm" : null;
        return callerLevel(accessNow(), {
            owner: false,
            userId: threadType === "group" ? null : t,
            threadId: t,
            threadType,
            idsForPhones,
            labelsOf: labelOf,
            labelIds: labelIdsNow(),
        });
    }

    /**
     * Who a send in a conversation speaks to, for its voice and mark (owner, 2026-12-22): the sender of the message it
     * answers (`forMsgId`), else the people of the conversation by its rule ({@link conversationRule}); My Documents is
     * the owner.
     *
     * @param {string|null} threadId
     * @param {{forMsgId?: string|null, callId?: string|null}} [o]
     * @returns {{owner: boolean, group: object|null}}
     */
    function audienceOf(threadId, { forMsgId = null, callId = null } = {}) {
        const groupById = (id) => (id ? ((accessNow()?.groups ?? []).find((g) => g.id === id) ?? null) : null);
        const { sender } = senderFor({ forMsgId, callId });
        if (sender) return { owner: Boolean(sender.owner), group: sender.owner ? null : groupById(sender.group) };
        const t = threadId === null || threadId === undefined ? null : String(threadId);
        if (t === null) return { owner: false, group: null };
        if (t.toLowerCase() === "me" || isMyDocuments(t)) return { owner: true, group: null };
        return { owner: false, group: groupById(conversationRule(t).group) };
    }

    /**
     * May this caller do something that needs `need` in `threadId` (null: something account-wide)? The message the
     * tool call answers (`forMsgId`) decides by its sender's rule; naming none, a signed-in connection acts as the
     * owner and an agent on a server that asks for no token may only look things up (src/core/access.js decideAccess).
     * Nothing is opened, kept or closed.
     *
     * @param {{agent: object|null, noCall?: boolean}} who
     * @param {string|null} threadId
     * @param {"read"|"reply"|"full"} need
     * @param {{forMsgId?: string|null, callId?: string|null, ownChat?: boolean, listing?: boolean,
     *   local?: boolean}} [o] - `callId`: an older client's name for its call, mapped to its message when this daemon
     *   still knows it, else ignored (one release); `listing`: a list of conversations is filtered (names only, no
     *   content); `local`: it changes only what this machine keeps, so a hold does not matter
     * @returns {{ok: true, level: string, actingFor: object, byWork?: true} | {ok: false, code: string,
     *   message: string}} `byWork`: allowed only by the agent's `work` power
     */
    function access(
        who,
        threadId,
        need,
        { forMsgId = null, callId = null, ownChat = null, listing = false, local = false } = {},
    ) {
        const named = senderFor({ forMsgId, callId });
        if (named.unknown)
            return {
                ok: false,
                code: "UNKNOWN_MESSAGE",
                message:
                    `message ${named.unknown} (forMsgId) is not known here; name the msgId of a message you were ` +
                    "given. Nothing was done.",
            };
        const t = threadId === null || threadId === undefined ? null : String(threadId).trim();
        // A person has the conversation: only people write there, and an AI only when the owner calls it himself.
        const hold = need === "read" || local || who?.unmarked === true ? null : heldNow(t);
        if (hold && !ownerCalls(named.sender))
            return { ok: false, code: CONVERSATION_HELD, message: heldMessage(hold) };
        const limited = powersInEffect(who, now());
        const o = {
            sender: named.sender,
            ownerConnection: isSignedIn(who),
            threadId: t,
            need,
            ownerLevel: ownerLevel(),
            ruleOf: conversationRule,
            ownChat: ownChat ?? (t !== null && (t.toLowerCase() === "me" || isMyDocuments(t))),
            listing,
        };
        if (!limited) return decideAccess(o);
        const reachedIt = named.sender ? wasRoutedTo(who.agent.slug, named.sender) : true;
        const without = decideAccess({ ...o, work: false, reached: reachedIt });
        if (!limited.work) return without;
        const d = decideAccess(o);
        return d.ok && !without.ok ? { ...d, byWork: true } : d;
    }

    /**
     * Whether a tool call must name the message it answers before it may touch any conversation's content: a
     * connection that is not the owner's (an agent on a server that asks for no token) naming none (FOR_MSG_REQUIRED).
     */
    function needsMessage(who, { forMsgId = null, callId = null } = {}) {
        return !senderFor({ forMsgId, callId }).sender && !isOwnerConnection(who);
    }

    /**
     * What a conversation the tools cannot place (a message, poll or reminder the cache does not know) is refused with,
     * or null when the caller acts as the owner there (its rights reach every conversation).
     */
    function limitedCode(who, { forMsgId = null, callId = null, writes = false } = {}) {
        const { sender } = senderFor({ forMsgId, callId });
        // It may be one a person has.
        if (writes && who?.unmarked !== true && !ownerCalls(sender) && anyHeld()) return CONVERSATION_HELD;
        if (sender ? !sender.owner && sender.level !== "full" : !isSignedIn(who))
            return sender ? "OUTSIDE_SENDER_RULE" : "CALLER_LEVEL";
        return workOff(who) ? NO_WORK_POWER : null;
    }

    /**
     * The caller's view of buffered messages. With routing on, a bound agent sees what is routed to it or that it
     * observes; `view: "all"` adds every other message it may read (a signed-in connection: all; an agent on a server
     * that asks for no token: none, naming no message), marked
     * `forMe` false. Each message
     * carries the viewer's own entry (`call`: its sender's rule, with `forMsgId`), never another responder's; a viewer
     * the message did not reach gets the sender's rule as it was worked out, with `by` null.
     */
    function viewFilter(messages, who, view = "mine") {
        if (!Array.isArray(messages)) return messages;
        const slug = who?.agent?.slug ?? null;
        const own = (m) => {
            if (!m || typeof m !== "object") return m;
            const { calls: all, ...rest } = m;
            const mine = slug && all ? all[slug] : null;
            if (mine) return { ...rest, call: mine };
            const s = slug && m.msgId ? senders.get(String(m.msgId)) : null;
            return s ? { ...rest, call: callView(s, null, { voice: voiceOf(slug, s) }) } : rest;
        };
        // With the `work` power off, only what was sent to it (and the account's own events), routing on or off.
        if (workOff(who)) messages = messages.filter((m) => m?.system || sentTo(m, slug));
        if (!on()) return messages.map(own);
        const shown = filterView(messages, who, view).map(own);
        // The ids of the guidelines in force for this caller where each routed message is (never their text).
        if (!who.agent || !routingNow()?.guidelines?.items?.length) return shown;
        return shown.map((m) => {
            if (!m?.route || m.threadId === undefined || m.threadId === null) return m;
            const g = guidelinesOf(who.agent, {
                threadId: String(m.threadId),
                senderId: m.senderId ?? null,
                isSelf: Boolean(m.isSelf),
                threadType: m.threadType ?? null,
            });
            return { ...m, route: { ...m.route, guidelines: g.guidelines.map((x) => x.id), guidelinesRev: g.rev } };
        });
    }

    function filterView(messages, who, view) {
        const slug = who.agent?.slug ?? null;
        // The owner's own connection, or the account's, bound to no agent, sees every message: routing is always on
        // (owner, 2026-12-22), and such a view must lose nothing to the responders' routes.
        if (!slug && isOwnerConnection(who)) return messages;
        const mine = (m) =>
            !m.route ||
            m.system ||
            m.route.to === slug ||
            m.route.absence?.notifier === slug ||
            (m.route.observers ?? []).includes(slug);
        if (view === "all" && slug)
            return messages
                .filter((m) => mine(m) || access(who, m.threadId, "read").ok)
                .map((m) => (m.route ? { ...m, forMe: mine(m) } : m));
        return messages
            .filter(mine)
            .map((m) => (m.route && m.route.to !== slug && slug ? { ...m, role: "observe" } : m));
    }

    function staffOf(cfg, p) {
        const id = String(p?.staff ?? "");
        if (!STAFF_ID.test(id)) throw new Error("staff is not a staff id");
        const s = cfg.staff.find((x) => x.id === id);
        if (!s) throw new Error(`no staff member ${id} in this account's routing`);
        if (!s.channels.includes("console")) throw new Error(`staff member ${id} does not answer in the console`);
        return s;
    }

    function threadOf(p) {
        const t = String(p?.threadId ?? "");
        if (!THREAD_ID.test(t)) throw new Error("threadId is not a conversation id");
        return t;
    }

    /**
     * The console's requests, through the daemon channel (`/routing`) and the admin API (`/access/<ownId>/routing/...`):
     * the routing events, a rule's hand-off, a brief's answer, and the staff inbox (the conversations sent to a staff
     * member, reading one, answering from the account with his mark). A staff member reaches only what was sent to
     * him; the console checks who he is, this checks what he may see.
     *
     * @param {object} p - `{action, ...}`
     * @returns {Promise<object>}
     */
    async function serve(p = {}) {
        const cfg = cfgNow();
        const action = String(p.action ?? "");
        if (action === "events") {
            const since = p.bootId === bootId && Number.isInteger(p.since) ? p.since : 0;
            return { bootId, seq, events: events.filter((e) => e.seq > since) };
        }
        // The sends an AI made through other accounts of the service, as their engines reported them (ids only).
        if (action === "aiSent") return { learned: aiSends ? aiSends.learn(p.msgIds).length : 0 };
        // There are no open calls any more: an empty list for one release (older consoles ask).
        if (action === "calls") return { calls: [] };
        // The answer to a `briefRequest` event: the conversation's Chat history brief, or why there is none.
        if (action === "brief") {
            const requestId = String(p.requestId ?? "");
            if (!/^[0-9a-f]{16}$/.test(requestId)) throw new Error("requestId is not a brief request id");
            const w = briefWaiting.get(requestId);
            if (!w) return { taken: false, code: "REQUEST_GONE" };
            if (p.threadId !== undefined && p.threadId !== null && String(p.threadId) !== w.threadId)
                throw new Error("threadId is not the request's conversation");
            return { taken: takeBriefAnswer(requestId, p) };
        }
        // A companion rule's hand-off passes one message (and the message it quotes) to an agent, as its #tag would. It
        // works whether routing is on or off (18, b5).
        if (action === "pass") return pass(cfg, p);
        if (!cfg?.enabled) throw new Error("routing is off on this account");
        if (!["inbox", "thread", "send"].includes(action)) throw new Error(`unknown routing action "${action}"`);
        // ── The staff inbox (option A) ──
        const staff = staffOf(cfg, p);
        const me = `staff:${staff.id}`;
        const nameOf = () => {
            try {
                const names = typeof threadNames === "function" ? threadNames() : null;
                return (id) => names?.get(String(id))?.name ?? null;
            } catch {
                return () => null;
            }
        };
        if (action === "inbox") {
            const name = nameOf();
            return {
                staff: me,
                threads: memory.staffInbox(me).map((t) => ({ ...t, name: name(t.threadId) })),
            };
        }
        const threadId = threadOf(p);
        if (!memory.staffHas(me, threadId))
            return { refused: true, code: "NOT_ROUTED", message: "This conversation was not sent to you." };
        if (action === "thread") {
            if (typeof history !== "function") throw new Error("this daemon does not read conversations");
            const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 200);
            const rows = history(threadId, limit).map((m) => {
                const by = sentBy?.lookup({ msgId: m.msgId }) ?? null;
                return by ? { ...m, sentBy: by } : m;
            });
            return {
                threadId,
                name: nameOf()(threadId),
                messages: rows,
            };
        }
        if (action === "send") {
            const text = typeof p.text === "string" ? p.text.trim() : "";
            if (!text) throw new Error("text is empty");
            if (text.length > MAX_STAFF_TEXT) throw new Error(`text is longer than ${MAX_STAFF_TEXT} characters`);
            const threadType = p.threadType === "group" ? "group" : "dm";
            const mark = staff.mark || `👤 ${staff.name}:`;
            const r = await send(`${mark} ${text}`, threadId, threadType);
            const msgId = r?.message?.msgId ?? r?.msgId ?? null;
            const cliMsgId = r?.message?.cliMsgId ?? r?.cliMsgId ?? null;
            sentBy?.record(
                [msgId, cliMsgId].filter(Boolean).map(String),
                { agent: { slug: me, name: staff.name }, sub: null, credential: "staff" },
                threadId,
            );
            emit("staffReply", { threadId, threadType, by: me, channel: "console" });
            return {
                sent: true,
                msgId: msgId === null ? null : String(msgId),
                cliMsgId: cliMsgId === null ? null : String(cliMsgId),
            };
        }
        throw new Error(`unknown routing action "${action}"`);
    }

    return {
        memory,
        /** Write the saved state now (on shutdown). */
        flush: () => {
            if (stateFile) save();
            if (eventsFile) saveEvents();
        },
        test,
        onIncoming,
        onOwn,
        viewFilter,
        access,
        limitedCode,
        needsMessage,
        isOwnerConnection,
        workOff,
        notePower,
        /** The conversation of the message a tool call answers, by `forMsgId` or an older `callId`; null for none. */
        namedThread: (named) => senderFor(named).sender?.threadId ?? null,
        /** The conversation of a message a tool call answers (`forMsgId`), or null when it is not known here. */
        messageThread: (msgId) => senderOf(msgId)?.threadId ?? null,
        ownerLevel,
        isOwner,
        audienceOf,
        /** My Documents: the owner's own chat (a send there is telling him). */
        isMyDocuments,
        /** Before a routing decision: a setting naming a label matches by the labels read. */
        ready: () => labelsFirst(),
        enabled: on,
        presenceOf,
        connectionOf,
        groupOf,
        guidelinesOf,
        brief,
        handOff,
        /** Note a refused call (the access decision's code) in the routing events. */
        noteRefused(who, threadId, code) {
            // Its `power` event says it.
            if (code === NO_WORK_POWER) return;
            emit("refusedSend", {
                threadId: threadId === null || threadId === undefined ? null : String(threadId),
                by: who?.agent?.slug ?? null,
                code,
            });
        },
        eventsHead: () =>
            on() || companionOf() || aiSentSeen.any || routingNow().agents.some((a) => a.powers)
                ? { bootId, seq }
                : null,
        noteAiSent,
        serve,
    };
}
