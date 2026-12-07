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
 * | `brief` | a conversation's Chat history brief (the assistant's memory of it), when the owner lets this agent read it |
 * | `assistant` | the account's assistant features the caller may use (no `tool`), or one of them called (`tool`, `args`) |
 * | `calls` | the caller's open calls (the call model: a call is the permission) |
 * | `done` | the caller's turn is over: its call (`callId`), its calls in `threadId`, or all its calls close; with `msgId`, the call stays open (`kept`) when a newer message came on it |
 * | `origin` | for message ids, whether this engine sent them (an agent, a notice, a staff relay): a program serving several accounts of one owner (the Companion) tells an AI's message on another account from his own |
 *
 * Nothing here changes a setting: agents, credentials and marks are set by the owner (console or policy), never by a
 * tool, so an agent cannot raise its own rights.
 */
import { z } from "zod";
import { agentView } from "./agents.js";
import { markFor } from "../core/routing-policy.js";
import { guidelinesFor, guidelinesRev, permissionGroupOf } from "../core/agent-guidelines.js";
import { assistantReply } from "./assistant-tools.js";
import { callView } from "./router-runtime.js";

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
function guidelinesReply({ who, routing, router, threadId, senderId, threadType }) {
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
    // A conversation the caller may not read now (the call model) is not its to know about either.
    if (threadId && router) {
        const d = router.access(who, threadId, "read");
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

/** The routing state an agent is told. */
const routingSummary = (routing) =>
    routing.cfg?.enabled
        ? { enabled: true }
        : { enabled: false, note: "Routing is not on for this account: every caller sees every message." };

/** `zalo_inbox`'s metadata (mcp-tools.js registers it). */
export const INBOX_META = {
    title: "Agents on this Zalo account",
    description:
        "Who you are among the agents that share this Zalo account, and your presence. " +
        "`whoami`: your agent (name, mark, delivery), your sub-name (`consumer`), whether routing is on, your open " +
        "calls, and the other agents with their presence. `status`: tell the others you are `listening` or `away` " +
        "(with a short `note`). `agents`: every agent of the account with its presence (listening, away, onDemand, " +
        "idle, disabled). The owner sets agents, routes and marks in the console; no tool changes them. Every text you " +
        "send with zalo_send_message starts with your mark when the account shows marks, so do not add it yourself. " +
        "A call is the permission: a message that calls you (your name or tag, or a reply to your message), or that " +
        "the owner's routes hand you, carries `call` {id, level, owner}: you may read that conversation and answer " +
        "there at the caller's level (`read`: read only, do not answer; `reply`: answer; `full`: anything; `none`: " +
        "nothing), and while the call is open you may not use other conversations beyond what that caller's rule " +
        "allows. With no open call you act for the account owner. When your turn is over, `done` closes your call " +
        "(`callId`, or every call in `threadId`, or all of them); a call also ends by itself after a long silence. " +
        "`calls`: your open calls. With the account's Companion Router on, `route_test` says who would get a message " +
        "(`threadId`, `threadType`, `text`, `senderId`) and why, changing nothing. `guidelines`: the account owner's " +
        "guidelines for you, narrowest first (the account's and yours; with `threadId`, `threadType`, and `senderId` " +
        "in a group, also the conversation's, its sender's and its senders' group's), with their `rev`; when two " +
        "conflict, follow the one listed first; a routed message's `route.guidelines` lists the " +
        "ids in force there and `route.guidelinesRev` changes when they do, so read them again then. `brief` " +
        "(`threadId`): the assistant's Chat history brief of a conversation you may read, only when the owner allows it " +
        "for you (BRIEF_OFF otherwise); `status: pending` means ask again after `retryAfterSec`. `assistant`: the " +
        "account's assistant features you share (scheduled tasks, tasks, reports, workspace files, its rules): " +
        "without `tool` the tools you may use, each with its description and arguments; with `tool` and `args` one " +
        "of them is called, with the rights of the call you answer (`callId`, else your open call in `threadId`), or " +
        "the owner's when you answer none. `origin` (`msgIds`): whether this engine sent those messages (an " +
        "agent, a notice, a staff relay), so that a program serving several accounts of one owner can tell an AI's " +
        "message seen on another account from one he typed; it waits for the sends still in flight.",
    inputSchema: z
        .object({
            action: z
                .enum(INBOX_ACTIONS)
                .describe("whoami, status, agents, route_test, guidelines, brief, assistant, calls, done or origin"),
            status: z
                .enum(["listening", "away"])
                .optional()
                .describe("For `status`: listening (taking messages) or away"),
            note: z
                .string()
                .max(200)
                .optional()
                .describe("For `status`: a short note the others see (e.g. back at 14:00)"),
            threadId: z
                .string()
                .min(1)
                .optional()
                .describe("For route_test, guidelines, brief, assistant and done: the conversation"),
            threadType: z
                .enum(["dm", "group"])
                .optional()
                .describe("For route_test: try the message as a direct message (dm, the default) or in a group"),
            text: z
                .string()
                .max(4000)
                .optional()
                .describe("For route_test: the message text to try (a trigger, a hashtag, anything)"),
            senderId: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "For route_test: the sender's user id (omit it to try a message from the owner); for guidelines: " +
                        "the sender in a group, whose group of senders decides its guidelines",
                ),
            tool: z
                .string()
                .min(1)
                .max(64)
                .optional()
                .describe("For assistant: the tool to call (omit it to list the tools you may use)"),
            args: z
                .record(z.string(), z.any())
                .optional()
                .describe('For assistant: the arguments of the tool, by name, e.g. {"action": "list"}'),
            callId: z
                .string()
                .regex(/^c[0-9a-f]{12}$/, "callId is the id of a call (`call.id` on the message you answer)")
                .optional()
                .describe("For done, brief and assistant: the call (`call.id` on the message that called you)"),
            msgId: z
                .string()
                .min(1)
                .max(64)
                .optional()
                .describe(
                    "For done with callId: the last message your turn answered; the call stays open when a newer " +
                        "message came on it meanwhile (`kept`)",
                ),
            msgIds: z
                .array(z.string().min(1).max(64))
                .min(1)
                .max(ORIGIN_MAX_IDS)
                .optional()
                .describe(
                    "For origin: message ids (`msgId`, and `cliMsgId` too when you have it) as another account saw them",
                ),
            consumer: z
                .string()
                .min(1)
                .max(64)
                .regex(/^[A-Za-z0-9._:@-]+$/)
                .optional()
                .describe("Your sub-name, when several sessions share one connection (a label, not a boundary)"),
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
 * @returns {(args: object) => Promise<object>}
 */
export function inboxHandler({ callerOf, routingNow, presence, router = null, assistant = null, sentHere = null }) {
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
        callId,
        msgId,
        msgIds,
    }) => {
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
        if (action === "status") {
            if (!status) return err("`status` needs `status`: listening or away.");
            if (!presence) return err("This server keeps no presence.");
            const state = presence.setStatus(who, status, note ?? null);
            return ok({ action, agent: who.agent?.slug ?? null, sub: who.sub, presence: state });
        }
        const openCalls = () =>
            (router?.callsOf(who) ?? []).map((c) => ({
                ...callView(c),
                threadId: c.threadId,
                threadType: c.threadType,
                callerId: c.callerId,
                openedAt: new Date(c.openedAt).toISOString(),
            }));
        if (action === "calls") return ok({ action, agent: who.agent?.slug ?? null, calls: openCalls() });
        if (action === "done") {
            if (msgId && !callId) return err("done with msgId needs the callId it is the last message of.");
            const closed = router
                ? router.done(who, { callId: callId ?? null, threadId: threadId ?? null, lastMsgId: msgId ?? null })
                : [];
            if (callId && !closed.length) {
                // A newer message came on the call after the turn that ended: it stays open for that one.
                if (msgId && router?.calls?.get(callId)?.responder === who.agent?.slug)
                    return ok({ action, closed: [], kept: [callId], open: openCalls() });
                return err(`CALL_CLOSED: call ${callId} is not open for you (it ended already, or it is not yours).`);
            }
            return ok({ action, closed: closed.map((c) => c.id), open: openCalls() });
        }
        if (action === "assistant")
            return assistantReply({ who, routing, router, client: assistant, threadId, tool, args, callId });
        if (action === "guidelines") return guidelinesReply({ who, routing, router, threadId, senderId, threadType });
        if (action === "brief") {
            if (!threadId) return err("brief needs threadId.");
            if (!who.agent) return err("NOT_BOUND: your connection is not bound to an agent of this account.");
            if (who.agent.kind === "companion" || !routing.briefAgents?.includes(who.agent.slug))
                return err(
                    "BRIEF_OFF: the owner has not let this agent read the assistant's chat history (the console's AI agents page).",
                );
            if (!router) return err("NOT_ROUTED: this server routes nothing.");
            const d = router.access(who, threadId, "read", { callId: callId ?? null });
            if (!d.ok) return err(`${d.code}: ${d.message}`);
            return ok({ action, ...(await router.brief(who, threadId)) });
        }
        if (action === "route_test") {
            if (!router || !routing.cfg?.enabled)
                return err("The Companion Router is off on this account: nothing is routed.");
            if (!threadId) return err(`${action} needs threadId.`);
            await router.ready?.();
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
        const calls = openCalls();
        return ok({
            action: "whoami",
            agent: who.agent ? agentView(who.agent, routing) : null,
            sub: who.sub,
            credential: { type: credentialType, ...(who.label && { label: who.label }) },
            bound: Boolean(who.agent),
            mark: who.agent ? markFor(who.agent, { marks: routing.marks }) || null : null,
            marks: routing.marks,
            routing: routingSummary(routing),
            calls,
            actsFor: calls.length ? "callers" : "owner",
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
