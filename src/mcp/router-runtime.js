/**
 * The Companion Router in a running daemon: it decides each incoming message once ({@link decide}), applies the decision's
 * effects (claims, sticky focus), keeps the owner's human pause from his own sends, answers `@agents`, forwards to staff
 * on their own Zalo and relays their replies back, posts the fallback notices, and gives the tools what they need: the
 * per-caller view of messages, the send guard and the per-agent privacy filter. Off (`routing.enabled` false), it does
 * nothing and every caller sees every message, as before.
 */
import { agentsListText, createClaims, decide, guardSend, routeGrants, settingOf } from "../core/message-router.js";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connectionState, presenceState } from "./agents.js";
import { readSealedJson, scopeOfDir, writeSealedJson } from "../core/keystore/index.js";
import { guidelinesFor, guidelinesRev, permissionGroupOf } from "../core/agent-guidelines.js";

/** No time limit (owner, 2026-11-30): a conversation an agent was given, and a reply's way back to it, never expire. */
const FOREVER = 100 * 365 * 24 * 3600_000;

/** Claims, the human pause and sticky focus, kept across a restart (sealed, in the account folder). */
export const ROUTING_STATE_FILE = "routing-state.json";
const STATE_SPEC = Object.freeze({ kind: "routing-state", use: "boot" });
/** The routing events, kept across restarts for the plan's Activity retention (sealed, in the account folder). */
export const ROUTING_EVENTS_FILE = "routing-events.json";
const EVENTS_SPEC = Object.freeze({ kind: "routing-events", use: "boot" });
const DAY_MS = 24 * 60 * 60_000;
const STATE_WRITE_DELAY_MS = 2000;

const LABELS_TTL_MS = 5 * 60_000;
/** How long a privacy check waits for the account's labels the first time (a route naming a label grants by them). */
const LABELS_WAIT_MS = 5000;
/** After a failed read of the labels, the next try. */
const LABELS_RETRY_MS = 30_000;
const NOTICE_GAP_MS = 10 * 60_000;
/** How long the default route's agent may send its one absence notice into a conversation another agent holds. */
const ABSENCE_PASS_MS = 30 * 60_000;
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
 * @param {object} deps
 * @param {() => object} deps.routingNow - resolveRouting's answer (agents, marks, presenceWindowMs, cfg)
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
 * @param {string|null} [deps.accountDir] - where claims, the human pause and sticky focus are saved (null: memory only)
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
 * @param {ReturnType<import("./owner-access.js").createOwnerAccess>|null} [deps.ownerAccess] - the owner's proven
 *   requests: a conversation one opened is the caller's to read and send to until it closes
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
    ownerAccess = null,
}) {
    // Saved a moment after each change, read back at start with what expired meanwhile left out (owner, 2026-11-20).
    const stateFile = accountDir ? join(accountDir, ROUTING_STATE_FILE) : null;
    let saveTimer = null;
    let claims = null;
    const save = () => {
        saveTimer = null;
        try {
            writeSealedJson(stateFile, scopeOfDir(accountDir), STATE_SPEC, claims.snapshot());
        } catch (e) {
            log(`[router] ${ROUTING_STATE_FILE} not written: ${e.message}`);
        }
    };
    claims = createClaims({
        now,
        onChange: () => {
            if (!stateFile || saveTimer) return;
            saveTimer = setTimeout(save, STATE_WRITE_DELAY_MS);
            saveTimer.unref?.();
        },
    });
    if (stateFile && existsSync(stateFile)) {
        try {
            claims.restore(readSealedJson(stateFile, scopeOfDir(accountDir), STATE_SPEC));
        } catch (e) {
            log(`[router] ${ROUTING_STATE_FILE} cannot be read (${e.message}); starting without saved claims`);
        }
    }
    // `loaded`: read at least once since the daemon started (until then a route naming a label grants nothing).
    const labels = { at: 0, byThread: new Map(), loading: null, loaded: false };
    const lastNotice = new Map();
    const staffForwards = new Map(); // forwarded msgId/cliMsgId -> {threadId, threadType, staffId}
    const staffOpen = new Map(); // staff zaloUserId -> {threadId, threadType, staffId, until}

    // Routing events (docs/agent-routing.md §4.1): ids and decisions only, never a message's text. The fleet controller
    // reads them after `seq` moves and publishes them to the console (Activity, the staff inbox and its counts).
    // They are kept sealed in the account folder (owner, 2026-11-20) for `routing.logDays` (at least a day), so a restart
    // or a deploy loses none; the stream position (bootId, seq) is kept with them, so nothing is published twice.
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

    const cfgNow = () => routingNow().cfg;
    const on = () => Boolean(cfgNow()?.enabled);
    const isMyDocuments = (threadId) => {
        const { ownId, send2meId } = ids();
        return [ownId, send2meId].some((x) => x && String(x) === String(threadId));
    };

    // The owner's other accounts, by phone (routing.ownerPhones), and the people of the guidelines' permission groups
    // named by phone: the id this account sees for each, looked up through it and kept; a number found is asked again
    // after 6 hours, one not found after 10 minutes (as the companion does).
    const ownerPhoneIds = new Map(); // phone -> {id, at}
    let ownersLoading = false;
    const guidelinePhones = () => (routingNow()?.guidelines?.groups ?? []).flatMap((g) => g.phones ?? []);
    function refreshOwners() {
        const phones = [...new Set([...(cfgNow()?.ownerPhones ?? []), ...guidelinePhones()])];
        const due = phones.filter((p) => {
            const k = ownerPhoneIds.get(p);
            return !k || now() - k.at >= (k.id ? 6 * 3600_000 : 600_000);
        });
        const api = getApi();
        if (ownersLoading || !due.length || typeof api?.findUser !== "function") return;
        ownersLoading = true;
        Promise.all(
            due.map((p) =>
                Promise.resolve(api.findUser(p))
                    .then((u) => {
                        const id = String(u?.uid ?? u?.userId ?? "");
                        ownerPhoneIds.set(p, { id: /^\d+$/.test(id) ? id : null, at: now() });
                    })
                    .catch((e) => {
                        ownerPhoneIds.set(p, { id: null, at: now() });
                        log(`[router] the owner's phone not looked up: ${e.message}`);
                    }),
            ),
        ).finally(() => {
            ownersLoading = false;
        });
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

    // An agent that left the account (deleted, or renamed: its short name is gone from routing.agents) keeps nothing
    // here: what was routed to it, held by it or focused on it is forgotten, also when it left while this daemon was
    // down (owner, 2026-11-30). Staff, `human` and `nobody` are not agents and are kept.
    let agentsSeen = "";
    function forgetGoneAgents() {
        const now = routingNow().agents.map((a) => a.slug);
        const key = now.join(",");
        if (key === agentsSeen) return;
        agentsSeen = key;
        const live = new Set(now);
        for (const slug of claims.agentsHeld())
            if (slug && !live.has(slug) && !slug.startsWith("staff:") && !["human", "nobody", "system"].includes(slug))
                if (claims.forgetAgent(slug))
                    log(`[router] agent ${slug} left the account: its routed conversations are forgotten`);
    }

    /** A conversation's Zalo labels, as last read (refreshLabels). */
    const labelOf = (t) => labels.byThread.get(String(t)) ?? [];

    function refreshLabels() {
        if (labels.loading || now() - labels.at < LABELS_TTL_MS) return;
        const api = getApi();
        if (typeof api?.getLabels !== "function") return;
        labels.loading = Promise.resolve(api.getLabels())
            .then((r) => {
                const byThread = new Map();
                for (const l of r?.labelData ?? r?.labels ?? []) {
                    for (const t of l?.conversations ?? []) {
                        const key = String(t).replace(/^g/, "");
                        if (!byThread.has(key)) byThread.set(key, []);
                        byThread.get(key).push(String(l.text ?? l.name ?? ""));
                    }
                }
                labels.byThread = byThread;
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
     * Wait for the account's labels the first time they matter (at most LABELS_WAIT_MS): when an enabled route naming a
     * Zalo label applies (to `slug` as its target or observer; null: any route) and the labels were not read yet since
     * the daemon started. Without this, right after a start a route naming a label matched no conversation: an agent's
     * calls there were refused (NOT_ROUTED) and its messages went to the default route, until the labels were read.
     *
     * @param {string|null} slug
     * @returns {Promise<void>}
     */
    async function labelsFirst(slug) {
        const cfg = cfgNow();
        if (!cfg?.enabled || labels.loaded) return;
        const byLabel = (cfg.routes ?? []).some(
            (r) =>
                r.enabled !== false &&
                (slug === null || r.target === slug || (r.observers ?? []).includes(slug)) &&
                r.match?.labels?.length,
        );
        if (!byLabel) return;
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

    /**
     * Before a privacy check (mayRead, guard, covers) for a caller: its routes naming a label grant by the labels read.
     *
     * @param {{agent: object|null}} who
     * @returns {Promise<void>}
     */
    async function ready(who) {
        if (who?.agent?.slug) await labelsFirst(who.agent.slug);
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
    // The absence notices still to be sent: notifier and conversation -> until when its one send may go out.
    const absencePass = new Map();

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
        } = {},
    ) {
        return decide(msg, {
            cfg,
            agents,
            now: at,
            mentionsMe,
            bareText,
            botTarget,
            botOwner,
            ownerIds: ownerIds(),
            myDocuments: isMyDocuments(msg.threadId),
            labelsOf: labelsOf ?? labelOf,
            sentByOf: (id) => sentBy?.lookup({ msgId: id }) ?? null,
            state: claims,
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

    /**
     * A message from someone else, before it reaches the agents. Returns the message with its `route` (and the trigger
     * removed from `text`, the original in `rawText`), or null when it is not for the agents at all (a staff member's
     * relayed reply).
     *
     * @param {object} n - a normalized message
     * @returns {Promise<object|null>}
     */
    async function onIncoming(n, { mentionsMe = false, bareText = null, botTarget = null, botOwner = false } = {}) {
        const cfg = cfgNow();
        if (!cfg?.enabled) return n;
        // A staff member answering on his own Zalo (option B): relayed to the customer, never shown to the agents. A
        // Zalo Bot's sender is never one (its ids are the bot's own).
        const staff =
            n.channel?.kind === "bot"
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
        await labelsFirst(null);
        refreshLabels();
        refreshOwners();
        forgetGoneAgents();
        const d = test(n, { cfg, mentionsMe, bareText, botTarget, botOwner });
        apply(d, n, cfg);
        const routed = {
            ...n,
            route: { to: d.to, by: d.by, ruleId: d.ruleId, observers: d.observers, ownership: d.ownership },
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
            ...(n.channel?.kind === "bot" ? { channel: `bot:${n.channel.bot}` } : {}),
            ...(d.before ? { before: d.before } : {}),
            ...(d.reason ? { reason: d.reason } : {}),
            ...(routed.route.absence ? { notifier: routed.route.absence.notifier } : {}),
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
        const notifier = routingNow().agents.find((a) => a.slug === cfg.default.target) ?? null;
        if (!notifier || notifier.slug === d.to || !notifier.enabled || presenceOf(notifier.slug).state === "disabled")
            return null;
        const key = `${d.to}\n${n.threadId}`;
        const since = d.notice?.away?.since ?? 0;
        if (absenceTold.has(key) && absenceTold.get(key) === since) return null;
        absenceTold.set(key, since);
        if (absenceTold.size > 10_000) absenceTold.delete(absenceTold.keys().next().value);
        absencePass.set(
            `${notifier.slug}
${n.threadId}`,
            now() + ABSENCE_PASS_MS,
        );
        if (absencePass.size > 10_000) absencePass.delete(absencePass.keys().next().value);
        return {
            agent: d.to,
            name: d.notice?.away?.name ?? d.to,
            notifier: notifier.slug,
            ...(cfg.awayNotice ? { guidance: cfg.awayNotice } : {}),
        };
    }

    function apply(d, n, cfg) {
        if (d.effects.sticky === "clear") claims.setSticky(n.threadId, null);
        else if (d.effects.sticky) claims.setSticky(n.threadId, d.effects.sticky, settingOf(cfg, "stickyTtl"));
        // Routing holds no conversation (owner, 2026-11-30): it remembers which agent got this message, so a reply
        // quoting it goes to the same agent; the next message is routed afresh.
        if (n.msgId && cfg.claims && d.by !== "fallback" && !["human", "nobody", "system"].includes(d.to))
            claims.noteMessage(n.msgId, d.to, FOREVER);
        for (const a of [d.to, ...(d.observers ?? [])])
            if (a && !["human", "nobody", "system"].includes(a)) claims.noteRouted(a, n.threadId, FOREVER);
    }

    async function notice(d, n) {
        const { send2meId, ownId } = ids();
        if (d.notice.autoReply && noticeOnce(`auto:${n.threadId}`))
            await send(d.notice.autoReply, n.threadId, n.threadType);
        if (d.notice.owner && noticeOnce(`owner:${d.before}:${d.to}`)) {
            await send(fallbackNoticeText(d, n.threadId, lang), send2meId || ownId, "dm");
        }
    }

    /**
     * One of the account's own messages (sent from the owner's phone, PC or web, or by an agent). A message no agent
     * sent starts the human pause on its conversation; `@agents` is answered in My Documents.
     *
     * @param {object} n - the normalized message
     * @param {{byAgent: boolean}} opts - whether it is the echo of an agent's send
     * @returns {Promise<"answered"|null>}
     */
    async function onOwn(n, { byAgent }) {
        const cfg = cfgNow();
        if (!cfg?.enabled || byAgent) return null;
        const text = String(n.text ?? "").trim();
        if (/^@agents\b/i.test(text)) {
            const r = routingNow();
            const list = r.agents.filter((a) => a.enabled).map((a) => ({ ...a, presence: presenceOf(a.slug) }));
            const { send2meId, ownId } = ids();
            // Answered in My Documents only: typed in a customer's chat, the list must not reach the customer.
            await send(agentsListText(list, lang), send2meId || ownId, "dm").catch((e) =>
                log(`[router] @agents: ${e.message}`),
            );
            return "answered";
        }
        // The owner's own send pauses nothing: agents and routes stay ready whenever he needs them (owner, 2026-11-30).
        return null;
    }

    /**
     * A companion rule's hand-off (owner, 2026-11-30): one message, and the message it quotes, go to an agent as its
     * `#tag` would send them; the agent may read the conversation, and replies quoting either come back to it. Nothing
     * is held. `human` tells the owner in My Documents instead.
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
            ownership: "thread",
        };
        for (const [id, m] of [
            [quotedId, quoted],
            [msgId, message],
        ]) {
            if (!id) continue;
            claims.noteMessage(id, to, FOREVER);
            if (m && typeof deliver === "function")
                deliver({ ...m, route: { ...route, ...(id === quotedId ? { quotedBy: msgId } : {}) } });
        }
        claims.noteRouted(to, threadId, FOREVER);
        emit("passed", { threadId, msgId, to });
        return { passed: true, to, delivered: Boolean(message), quoted: quotedId, quotedDelivered: Boolean(quoted) };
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
    function groupOf(threadId, { senderId = null, isSelf = false } = {}) {
        const groups = routingNow()?.guidelines?.groups ?? [];
        if (!groups.length || threadId === null || threadId === undefined) return null;
        const owners = new Set([...(cfgNow()?.owners ?? []), ...ownerIds()]);
        const own = ids()?.ownId;
        const ownId = own ? String(own) : null;
        const userId = isSelf && ownId ? ownId : (senderId ?? threadId);
        return permissionGroupOf(groups, {
            userId: userId === null ? null : String(userId),
            groupId: String(threadId),
            isOwner: (uid) => owners.has(uid) || (ownId !== null && uid === ownId),
            idsForPhones,
        });
    }

    /**
     * The guidelines that apply to an agent, in a conversation when one is named.
     *
     * @param {object|null} agent
     * @param {{threadId?: string|null, senderId?: string|null, isSelf?: boolean}} [where]
     * @returns {{group: string|null, rev: string, guidelines: object[]}}
     */
    function guidelinesOf(agent, { threadId = null, senderId = null, isSelf = false } = {}) {
        const all = routingNow()?.guidelines;
        if (!agent || !all?.items?.length) return { group: null, rev: "", guidelines: [] };
        const group = threadId === null ? null : groupOf(threadId, { senderId, isSelf });
        const list = guidelinesFor(all, agent, { threadId, group });
        return { group, rev: guidelinesRev(list), guidelines: list };
    }

    /**
     * Whether an agent's route covers a conversation (a brief is given only then): it was routed to it or it observes
     * it, one of its routes names the conversation or one of its labels, or it is the default route's target and no
     * other agent was routed there. With or without per-agent privacy.
     *
     * @param {{agent: object|null}} who
     * @param {string} threadId
     * @returns {boolean}
     */
    function covers(who, threadId) {
        const cfg = cfgNow();
        if (!cfg?.enabled || !who?.agent) return false;
        forgetGoneAgents();
        const slug = who.agent.slug;
        if (claims.allowedThreads(slug).has(String(threadId))) return true;
        refreshLabels();
        if (routeGrants(cfg, slug, threadId, labelOf)) return true;
        return cfg.default?.target === slug && !claims.routedElsewhere(slug, threadId);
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

    /** After an agent's send: under per-agent privacy the conversation is the agent's to read. */
    function onAgentSend(slug, threadId) {
        const cfg = cfgNow();
        if (!cfg?.enabled || !slug || isMyDocuments(threadId)) return;
        // Under per-agent privacy the conversation is this agent's to read now (the replies to its send come back to it).
        if (cfg.isolation) claims.noteRouted(slug, threadId, FOREVER);
        // Sending takes nothing: the conversation is held by no agent (owner, 2026-11-30); replies quoting this send
        // come back to it by reply affinity (sentBy).
    }

    /**
     * The caller's view of buffered messages: with routing on, a bound agent sees what is routed to it or that it
     * observes (`view: "all"` shows everything, marked `forMe`), and an unbound connection sees nothing new.
     */
    function viewFilter(messages, who, view = "mine") {
        if (!on() || !Array.isArray(messages)) return messages;
        const shown = filterView(messages, who, view);
        // The ids of the guidelines in force for this caller where each routed message is (never their text).
        if (!who.agent || !routingNow()?.guidelines?.items?.length) return shown;
        return shown.map((m) => {
            if (!m?.route || m.threadId === undefined || m.threadId === null) return m;
            const g = guidelinesOf(who.agent, {
                threadId: String(m.threadId),
                senderId: m.senderId ?? null,
                isSelf: Boolean(m.isSelf),
            });
            return { ...m, route: { ...m.route, guidelines: g.guidelines.map((x) => x.id), guidelinesRev: g.rev } };
        });
    }

    function filterView(messages, who, view) {
        const slug = who.agent?.slug ?? null;
        const mine = (m) =>
            !m.route ||
            m.system ||
            m.route.to === slug ||
            m.route.absence?.notifier === slug ||
            (m.route.observers ?? []).includes(slug);
        if (view === "all" && slug && !cfgNow().isolation)
            return messages.map((m) => (m.route ? { ...m, forMe: mine(m) } : m));
        return messages
            .filter(mine)
            .map((m) => (m.route && m.route.to !== slug && slug ? { ...m, role: "observe" } : m));
    }

    // The owner's proven request opened this conversation to the caller (src/mcp/owner-access.js), outside its routes.
    const hasOwnerAccess = (who, threadId) => Boolean(who?.agent && ownerAccess?.proofFor(who, threadId));

    /** Per-agent privacy (Pro): whether the caller may read this conversation. */
    function mayRead(who, threadId) {
        const cfg = cfgNow();
        if (!cfg?.enabled || !cfg.isolation || !who.agent) return true;
        if (hasOwnerAccess(who, threadId)) return true;
        forgetGoneAgents();
        if (claims.allowedThreads(who.agent.slug).has(String(threadId))) return true;
        refreshLabels();
        if (routeGrants(cfg, who.agent.slug, threadId, labelOf)) return true;
        // A service and the default route's agent read any conversation not routed to another agent (as they may write).
        const open = who.agent.type === "service" || cfg.default?.target === who.agent.slug;
        return open && !claims.routedElsewhere(who.agent.slug, threadId);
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
     * the routing events and the staff inbox (a staff member's routed conversations, reading one, answering from the
     * account with his mark). A staff member reaches only what was routed to him; the console checks who he is, this
     * checks what he may see.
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
        if (!cfg?.enabled) throw new Error("routing is off on this account");
        // No claims, pauses or handoffs any more (owner, 2026-11-30): routing holds no conversation.
        // A companion rule's hand-off passes one message (and the message it quotes) to an agent, as its #tag would.
        if (action === "pass") return pass(cfg, p);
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
            return { staff: me, threads: claims.routedTo(me).map((t) => ({ ...t, name: name(t.threadId) })) };
        }
        const threadId = threadOf(p);
        if (!claims.allowedThreads(me).has(threadId))
            return { refused: true, code: "NOT_ROUTED", message: "This conversation was not routed to you." };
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
            const g = guardSend({ cfg, claims, agent: { slug: me }, threadId });
            if (!g.ok) {
                emit("refusedSend", { threadId, by: me, code: g.code });
                return { refused: true, ...g };
            }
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
        claims,
        /** Write the saved state now (on shutdown). */
        flush: () => {
            if (stateFile) save();
            if (eventsFile) saveEvents();
        },
        test,
        onIncoming,
        onOwn,
        onAgentSend,
        viewFilter,
        mayRead,
        /** Whether per-agent privacy applies to this caller (routing and isolation on, an agent bound). */
        isolates: (who) => Boolean(cfgNow()?.enabled && cfgNow()?.isolation && who?.agent),
        /** My Documents: open to every agent, as its sends there are (guardSend's ownerChat). */
        isMyDocuments,
        hasOwnerAccess,
        /** Note an owner's proven request opening a conversation (src/mcp/owner-access.js), ids only. */
        noteOwnerAccess: (ids) => emit("ownerAccess", ids),
        ready,
        enabled: on,
        guard: (who, threadId, quoteMsgId) => {
            refreshLabels();
            forgetGoneAgents();
            const g = guardSend({
                cfg: cfgNow(),
                claims,
                agent: who.agent,
                threadId,
                quoteMsgId,
                ownerChat: isMyDocuments(threadId),
                labelsOf: labelOf,
            });
            // The owner's verified request opened this conversation to the caller (src/mcp/owner-access.js).
            if (!g.ok && g.code === "NOT_ROUTED" && hasOwnerAccess(who, threadId)) return { ok: true };
            // The agent telling a sender of a client's absence may send there once, though the client holds the
            // conversation (or it was never routed to it); the owner answering himself still stops it.
            const pass = `${who.agent?.slug}
${threadId}`;
            // That one notice takes nothing: the conversation stays the client's (`pass`: the caller claims nothing).
            if (!g.ok && g.code !== "HUMAN_ACTIVE" && (absencePass.get(pass) ?? 0) > now()) {
                absencePass.delete(pass);
                return { ok: true, pass: true };
            }
            return g;
        },
        presenceOf,
        connectionOf,
        groupOf,
        guidelinesOf,
        covers,
        brief,
        /** Note a refused send (the guard's answer) in the routing events. */
        noteRefused(who, threadId, code) {
            emit("refusedSend", { threadId: String(threadId), by: who.agent?.slug ?? null, code });
        },
        /** Where the events stand (the daemon's health carries it, so the controller reads new ones only). */
        eventsHead: () => (on() ? { bootId, seq } : null),
        serve,
    };
}
