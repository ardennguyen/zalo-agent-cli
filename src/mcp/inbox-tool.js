/**
 * `zalo_inbox`: the caller's own place among the account's agents (src/mcp/agents.js). Free on every plan.
 *
 * | action   | what it does |
 * |----------|--------------|
 * | `whoami` | the caller's agent, sub-name, mark, delivery; whether routing is on; the other agents and their presence |
 * | `status` | set the caller's presence: `listening` or `away`, with an optional note |
 * | `agents` | every agent of the account with its presence, and the connections seen that no agent is bound to |
 * | `route_test` | who would get a message and why (routing on), changing nothing |
 * | `guidelines` | the owner's guidelines in force for the caller: the account's and its own, and with `threadId` the conversation's and its permission group's |
 * | `brief` | a conversation's Chat history brief (the assistant's memory of it), when the rules let the caller read the conversation |
 * | `assistant` | the account's assistant features the caller may use (no `tool`), or one of them called (`tool`, `args`) |
 * | `handoff` | the assistant (the account's Companion) hands one incoming message (`threadId`, `msgId`) to another agent (`to`, an optional `reason`): it goes into that agent's queue as if routed to it, nothing is posted in the chat |
 * | `resend` | the assistant (the account's Companion), back after an absence longer than `webhookMaxAge`, asks for the messages set aside meanwhile: they go to the webhook again, behind the live ones, flagged `recovered: true` |
 * | `origin` | for message ids, whether this engine sent them (an agent, a notice, a staff relay): a program serving several accounts of one owner (the Companion) tells an AI's message on another account from his own |
 *
 * `calls` (an empty list) and `done` (nothing to do) are still accepted for one release: there are no calls any more
 * (owner, 2026-12-09), and clients written for 3.9 to 3.11 still send them.
 *
 * Nothing here changes a setting: agents, credentials and marks are set by the owner (console or policy), never by a
 * tool, so an agent cannot raise its own rights.
 */
import { z } from "zod";
import { agentView, callerMark } from "./agents.js";
import { guidelinesFor, guidelinesRev, permissionGroupOf } from "../core/agent-guidelines.js";
import { assistantReply } from "./assistant-tools.js";
import { NO_WORK_POWER } from "../core/agent-powers.js";
import { isBotId } from "../core/zbot/ingest.js";

/**
 * The input every tool takes (src/mcp/mcp-tools.js adds it to each): the message a tool call answers
 * (src/core/access.js). The call is then decided by that message's sender's rule, in his conversation and, outside it,
 * by what his rule allows there.
 */
export const FOR_MSG_ID_INPUT = z.string().min(1).max(64).optional().describe("msgId you answer (its sender's rights)");

export const INBOX_ACTIONS = Object.freeze([
    "whoami",
    "status",
    "agents",
    "route_test",
    "guidelines",
    "brief",
    "assistant",
    "calls",
    "done",
    "origin",
    "handoff",
    "resend",
]);

/** The most message ids one `origin` asks about. */
export const ORIGIN_MAX_IDS = 20;

const ok = (result) => ({ content: [{ type: "text", text: JSON.stringify(result) }] });
const err = (message) => ({ content: [{ type: "text", text: `Error: ${message}` }], isError: true });

/**
 * Every agent with its presence, and the credentials seen that are bound to none.
 *
 * @param {ReturnType<import("./agents.js").resolveRouting>} routing
 * @param {ReturnType<import("./agents.js").createAgentPresence>|null} presence
 * @returns {{agents: object[], unbound: object[]}}
 */
export function agentsWithPresence(routing, presence) {
    const windowMs = routing.presenceWindowMs;
    const agents = routing.agents.map((a) => ({
        ...agentView(a, routing),
        presence: presence ? presence.stateOf(a.slug, { agent: a, windowMs }) : { state: "idle", lastSeen: null },
        subs: presence
            ? presence
                  .list()
                  .filter((e) => e.agent === a.slug && e.sub)
                  .map((e) => e.sub)
            : [],
    }));
    const unbound = presence
        ? presence
              .list()
              .filter((e) => !e.agent && !e.sub)
              .map((e) => ({ credential: e.credential, lastSeen: e.lastSeen }))
        : [];
    return { agents, unbound };
}

/**
 * `guidelines`: the owner's guidelines in force for the caller, in a conversation when one is named.
 *
 * @returns {object} an MCP tool result
 */
function guidelinesReply({ who, routing, router, threadId, senderId, threadType, named = {} }) {
    if (!who.agent)
        return ok({
            action: "guidelines",
            bound: false,
            guidelines: [],
            note: "Your connection is not bound to an agent of this account; the owner binds it in the console.",
        });
    if (who.agent.kind === "companion")
        return ok({
            action: "guidelines",
            agent: who.agent.slug,
            guidelines: [],
            note: "The assistant's rules come with its own settings, not through this tool.",
        });
    // A conversation the rules do not let the caller read is not its to know about either.
    if (threadId && router) {
        const d = router.access(who, threadId, "read", named);
        noteWork(router, who, d, { action: "zalo_inbox guidelines", threadId, read: true });
        if (!d.ok) return err(`${d.code}: ${d.message}`);
    }
    const t = threadId ?? null;
    let r;
    if (router) r = router.guidelinesOf(who.agent, { threadId: t, senderId: senderId ?? null, threadType });
    else {
        const owners = new Set(routing.cfg?.owners ?? []);
        const group =
            t === null
                ? null
                : permissionGroupOf(routing.guidelines?.groups ?? [], {
                      userId: senderId ?? t,
                      groupId: t,
                      threadType,
                      isOwner: (uid) => owners.has(uid),
                  });
        const sender = senderId ?? null;
        const list = guidelinesFor(routing.guidelines, who.agent, {
            threadId: t,
            group,
            threadType,
            senderId: sender,
            owner: sender ? owners.has(String(sender)) : false,
        });
        r = { group, rev: guidelinesRev(list), guidelines: list };
    }
    return ok({
        action: "guidelines",
        agent: who.agent.slug,
        threadId: t,
        group: r.group,
        rev: r.rev,
        guidelines: r.guidelines.map((g) => ({ id: g.id, title: g.title, scope: g.scope, text: g.text })),
        ...(routing.guidelines?.items?.length ? {} : { note: "The owner has set no guidelines for the agents." }),
    });
}

/** Note a decision that turned on the agent's `work` power, used or missing (./router-runtime.js notePower). */
export function noteWork(router, who, d, { action, threadId = null, read, used = d.byWork === true }) {
    const outcome = d.ok ? (used ? "used" : null) : d.code === NO_WORK_POWER ? "refused" : null;
    if (outcome) router?.notePower?.(who, { power: "work", action, threadId, outcome, read });
}

/** The routing state an agent is told. */
const routingSummary = (routing) =>
    routing.cfg?.enabled
        ? { enabled: true }
        : { enabled: false, note: "Routing is not on for this account: every caller sees every message." };

/** `zalo_inbox`'s metadata (mcp-tools.js registers it). */
export const INBOX_META = {
    title: "Agents on this Zalo account",
    description:
        "Agents sharing this Zalo account. whoami (your agent, mark, consumer, routing), status (listening or away, with a note), agents (all, with presence), route_test (who would get a message; changes nothing), guidelines (the owner's guidelines for you, narrowest first), brief (a conversation's chat brief), assistant (the account assistant's tools), origin (whether this engine sent msgIds), handoff (Companion only: pass a message to another agent), resend (Companion only: get again the webhook messages that expired while it was away). A routed message carries `call` {level, forMsgId}: pass `forMsgId` in every call for it; level `read` means do not answer. Your sends get your mark automatically.",
    inputSchema: z
        .object({
            action: z.enum(INBOX_ACTIONS).describe("Inbox operation"),
            status: z.enum(["listening", "away"]).optional().describe("status: listening or away"),
            note: z.string().max(200).optional().describe("status: short note for others"),
            threadId: z
                .string()
                .min(1)
                .optional()
                .describe("Conversation (route_test, guidelines, brief, assistant, handoff)"),
            threadType: z.enum(["dm", "group"]).optional().describe("route_test: dm (default) or group"),
            text: z.string().max(4000).optional().describe("route_test: message text to try"),
            senderId: z
                .string()
                .min(1)
                .optional()
                .describe("route_test: sender (omit = owner); guidelines: group sender"),
            tool: z.string().min(1).max(64).optional().describe("assistant: tool to call (omit to list)"),
            args: z.record(z.string(), z.any()).optional().describe("assistant: its arguments by name"),
            forMsgId: FOR_MSG_ID_INPUT,
            callId: z.string().max(64).optional().describe("Deprecated; use forMsgId"),
            msgId: z.string().max(64).optional().describe("handoff: the message to hand over"),
            to: z.string().min(1).max(24).optional().describe("handoff: the receiving agent's slug"),
            reason: z.string().max(200).optional().describe("handoff: why, briefly"),
            msgIds: z
                .array(z.string().min(1).max(64))
                .min(1)
                .max(ORIGIN_MAX_IDS)
                .optional()
                .describe("origin: message ids seen on another account"),
            consumer: z
                .string()
                .min(1)
                .max(64)
                .regex(/^[A-Za-z0-9._:@-]+$/)
                .optional()
                .describe("Your sub-name when sessions share a connection"),
        })
        .strict(),
};

/**
 * `zalo_inbox`'s handler.
 *
 * @param {object} ctx
 * @param {(consumer?: string|null) => ReturnType<import("./agents.js").resolveCaller>} ctx.callerOf
 * @param {() => ReturnType<import("./agents.js").resolveRouting>} ctx.routingNow
 * @param {ReturnType<import("./agents.js").createAgentPresence>|null} ctx.presence
 * @param {ReturnType<import("./router-runtime.js").createRouterRuntime>|null} [ctx.router]
 * @param {ReturnType<import("./assistant-tools.js").createAssistantClient>|null} [ctx.assistant] - posts the
 *   `assistant` calls (null: this server cannot reach the assistant)
 * @param {((id: string) => Promise<boolean>)|null} [ctx.sentHere] - whether this engine sent a message (by its
 *   `msgId` or `cliMsgId`), after the sends in flight (src/mcp/self-messages.js ownMessageOrigin)
 * @param {((p: object) => {message: object, opts: object}|null)|null} [ctx.botRoute] - how a message in a Zalo Bot
 *   conversation is routed (src/core/zbot/channel.js `routeContext`): `route_test` on a `zb:` thread takes it
 * @param {(() => number|null)|null} [ctx.resendExpired] - puts the expired webhook messages back in the queue and
 *   counts them (src/core/webhook-outbox.js `resendExpired`); null: no webhook runs
 * @returns {(args: object) => Promise<object>}
 */
export function inboxHandler({
    callerOf,
    routingNow,
    presence,
    router = null,
    assistant = null,
    sentHere = null,
    botRoute = null,
    resendExpired = null,
}) {
    return async ({
        action,
        status,
        note,
        consumer,
        threadId,
        threadType,
        text,
        senderId,
        tool,
        args,
        forMsgId,
        callId,
        msgId,
        msgIds,
        to,
        reason,
    }) => {
        const named = { forMsgId: forMsgId ?? null, callId: callId ?? null };
        const routing = routingNow();
        const who = callerOf(consumer ?? null);
        if (action === "origin") {
            // Any connection of the account may ask (the Companion's): the answer names no agent and no content, only
            // whether the ids it already has are this engine's sends.
            if (!Array.isArray(msgIds) || !msgIds.length) return err("`origin` needs `msgIds`.");
            if (!sentHere) return err("NOT_KEPT: this server keeps no record of its sends.");
            const messages = [];
            for (const id of [...new Set(msgIds.map(String))].slice(0, ORIGIN_MAX_IDS))
                messages.push({ msgId: id, byEngine: (await sentHere(id)) === true });
            return ok({ action, messages });
        }
        if (action === "handoff") {
            if (!router) return err("NOT_ROUTED: this server routes nothing.");
            const r = router.handOff(who, { threadId, msgId, to, reason });
            if (r.refused) return err(`${r.code}: ${r.message}`);
            return ok({ action, ...r });
        }
        if (action === "resend") {
            // The webhook's receiver asks, never another agent: with routing on, only the Companion's own connection;
            // on an account that names no agents, its connection is bound to none.
            if (who.agent && who.agent.kind !== "companion")
                return err("NOT_COMPANION: only the account's assistant (its Companion) asks for its messages again.");
            const n = resendExpired ? resendExpired() : null;
            if (n === null) return err("NO_WEBHOOK: this server sends no webhook.");
            return ok({ action, resent: n });
        }
        if (action === "status") {
            if (!status) return err("`status` needs `status`: listening or away.");
            if (!presence) return err("This server keeps no presence.");
            const state = presence.setStatus(who, status, note ?? null);
            return ok({ action, agent: who.agent?.slug ?? null, sub: who.sub, presence: state });
        }
        // No calls any more (owner, 2026-12-09): kept one release for clients written for 3.9 to 3.11.
        if (action === "calls") return ok({ action, agent: who.agent?.slug ?? null, calls: [] });
        if (action === "done") return ok({ action, closed: [], open: [] });
        if (action === "assistant")
            return assistantReply({
                who,
                routing,
                router,
                client: assistant,
                threadId,
                tool,
                args,
                noteWork,
                ...named,
            });
        if (action === "guidelines")
            return guidelinesReply({ who, routing, router, threadId, senderId, threadType, named });
        if (action === "brief") {
            if (!threadId) return err("brief needs threadId.");
            if (!who.agent) return err("NOT_BOUND: your connection is not bound to an agent of this account.");
            // The assistant writes the briefs: it has them itself.
            if (who.agent.kind === "companion")
                return err(
                    "NOT_FOR_ASSISTANT: the assistant has its Chat history briefs itself, not through this action.",
                );
            if (!router) return err("NOT_ROUTED: this server routes nothing.");
            // Whoever the rules let read the conversation may read its brief (owner, 2026-12-09: no switch per agent).
            const d = router.access(who, threadId, "read", named);
            noteWork(router, who, d, { action: "zalo_inbox brief", threadId, read: true });
            if (!d.ok) return err(`${d.code}: ${d.message}`);
            return ok({ action, ...(await router.brief(who, threadId)) });
        }
        if (action === "route_test") {
            if (!router || !routing.cfg?.enabled)
                return err("The Companion Router is off on this account: nothing is routed.");
            if (!threadId) return err(`${action} needs threadId.`);
            await router.ready?.();
            // A Zalo Bot conversation is decided as its ingest hands it on: the bot channel, the mention left out in a
            // group, the bot's owner, its handler and a follow-up (no sender named: the bot's owner).
            if (isBotId(threadId)) {
                const b = botRoute ? botRoute({ threadId, threadType: threadType ?? null, senderId, text }) : null;
                if (!b) return err(`BOT_UNKNOWN: no Zalo Bot of this account runs ${threadId}.`);
                const d = router.test(b.message, b.opts);
                return ok({ action, to: d.to, by: d.by, ruleId: d.ruleId, before: d.before ?? null, trace: d.trace });
            }
            const d = router.test({
                threadId,
                threadType: threadType === "group" ? "group" : "dm",
                senderId: senderId ?? null,
                isSelf: !senderId,
                text: text ?? "",
            });
            return ok({ action, to: d.to, by: d.by, ruleId: d.ruleId, before: d.before ?? null, trace: d.trace });
        }
        const all = agentsWithPresence(routing, presence);
        if (action === "agents") {
            return ok({
                action,
                routing: routingSummary(routing),
                marks: routing.marks,
                presenceWindowSec: Math.round(routing.presenceWindowMs / 1000),
                ...all,
            });
        }
        const credentialType = who.credential.split(":")[0];
        return ok({
            action: "whoami",
            agent: who.agent ? agentView(who.agent, routing) : null,
            sub: who.sub,
            credential: { type: credentialType, ...(who.label && { label: who.label }) },
            bound: Boolean(who.agent),
            mark: callerMark(who, routing) || null,
            marks: routing.marks,
            routing: routingSummary(routing),
            // `calls` is always empty (kept one release). `actsFor`: with no message named, `owner` (every signed-in
            // connection) or `rules` (an agent on a server that asks for no token, or whose `work` power is off:
            // lookups only).
            calls: [],
            actsFor: !router || router.isOwnerConnection(who) ? "owner" : "rules",
            ...(who.agent
                ? {}
                : {
                      note: routing.agents.length
                          ? "Your connection is not bound to an agent of this account; it acts for the owner."
                          : "This account names no agents yet.",
                  }),
            presence: presence
                ? presence.stateOf(who.agent?.slug ?? who.credential, {
                      agent: who.agent,
                      windowMs: routing.presenceWindowMs,
                  })
                : null,
            others: all.agents
                .filter((a) => a.slug !== who.agent?.slug)
                .map((a) => ({ slug: a.slug, name: a.name, presence: a.presence })),
        });
    };
}
