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
 * | `owner_access` | with the owner's proof, the conversation `threadId` opened to the caller for 30 minutes |
 *
 * Nothing here changes a setting: agents, credentials and marks are set by the owner (console or policy), never by a
 * tool, so an agent cannot raise its own rights.
 */
import { z } from "zod";
import { agentView } from "./agents.js";
import { markFor } from "../core/routing-policy.js";
import { guidelinesFor, guidelinesRev, permissionGroupOf } from "../core/agent-guidelines.js";
import { assistantReply, ownerAccessReply } from "./assistant-tools.js";

export const INBOX_ACTIONS = Object.freeze([
    "whoami",
    "status",
    "agents",
    "route_test",
    "guidelines",
    "brief",
    "assistant",
    "owner_access",
]);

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
function guidelinesReply({ who, routing, router, threadId, senderId }) {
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
    // Under per-agent privacy a conversation never routed to this agent is not its to know about either.
    if (threadId && router?.enabled() && !router.mayRead(who, threadId))
        return err("NOT_ROUTED: this conversation was not routed to you.");
    const t = threadId ?? null;
    let r;
    if (router) r = router.guidelinesOf(who.agent, { threadId: t, senderId: senderId ?? null });
    else {
        const owners = new Set(routing.cfg?.owners ?? []);
        const group =
            t === null
                ? null
                : permissionGroupOf(routing.guidelines?.groups ?? [], {
                      userId: senderId ?? t,
                      groupId: t,
                      isOwner: (uid) => owners.has(uid),
                  });
        const list = guidelinesFor(routing.guidelines, who.agent, { threadId: t, group });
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
        ? { enabled: true, claims: routing.cfg.claims, isolation: routing.cfg.isolation }
        : { enabled: false, note: "Routing is not on for this account: every caller sees every message." };

/** `zalo_inbox`'s metadata (mcp-tools.js registers it). */
export const INBOX_META = {
    title: "Agents on this Zalo account",
    description:
        "Who you are among the agents that share this Zalo account, and your presence. " +
        "`whoami`: your agent (name, mark, delivery), your sub-name (`consumer`), whether routing is on, and the " +
        "other agents with their presence. `status`: tell the others you are `listening` or `away` (with a short " +
        "`note`). `agents`: every agent of the account with its presence (listening, away, onDemand, idle, " +
        "disabled). The owner sets agents, routes and marks in the console; no tool changes them. Every text you send " +
        "with zalo_send_message starts with your mark when the account shows marks, so do not add it yourself. " +
        "With the account's Companion Router on, `route_test` says who would get a message (`threadId`, `text`, " +
        "`senderId`) and why, changing nothing. Routing holds no conversation: each message goes to the agent its " +
        "route, trigger or quoted message names. `guidelines`: the account owner's guidelines for you (the " +
        "account's and yours; with `threadId`, and `senderId` in a group, also the conversation's and its senders' " +
        "group's), with their `rev`; a routed message's `route.guidelines` lists the ids in force there and " +
        "`route.guidelinesRev` changes when they do, so read them again then. `brief` (`threadId`): the " +
        "assistant's Chat history brief of a conversation routed to you, only when the owner allows it for you " +
        "(BRIEF_OFF otherwise); `status: pending` means ask again after `retryAfterSec`. `assistant`: the account's " +
        "assistant features you share (scheduled tasks, tasks, reports, workspace files, its rules): without `tool` " +
        "the tools you may use, each with its description and arguments; with `tool` and `args` one of them is " +
        "called. In a conversation (`threadId`) you get exactly what the assistant would get there for its people; " +
        "without `threadId`, what anyone else gets. " +
        "The owner's rights (and, for an agent, acting in a conversation outside its routes) need his proof, " +
        "checked by the server: your connection itself when it is OAuth and the owner confirmed it in the console " +
        "as his own (nothing to pass), or `msgId` of his request at most 30 minutes old: his message in My " +
        "Documents tagged for the assistant, his message to one of the account's Zalo Bots that links him as the " +
        "owner, or (an agent) his message routed to you by your trigger. Each message proves one request " +
        "(PROOF_USED after). An API key alone never proves anything." +
        " `owner_access` (`threadId`, with the proof): opens that conversation to you for 30 minutes, for the Zalo " +
        "tools even outside your routes and for `assistant` with the owner's rights; a proving call of `assistant` " +
        "opens its conversation the same way.",
    inputSchema: z
        .object({
            action: z
                .enum(INBOX_ACTIONS)
                .describe("whoami, status, agents, route_test, guidelines, brief, assistant or owner_access"),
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
                .describe("For route_test, guidelines, brief, assistant and owner_access: the conversation"),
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
            msgId: z
                .string()
                .min(1)
                .max(64)
                .optional()
                .describe(
                    "For assistant and owner_access: the owner's message (msgId) that proves his request: in My " +
                        "Documents tagged for the assistant, to a Zalo Bot that links him, or routed to you by your " +
                        "trigger; at most 30 minutes old, one request each",
                ),
            args: z
                .record(z.string(), z.any())
                .optional()
                .describe('For assistant: the arguments of the tool, by name, e.g. {"action": "list"}'),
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
 * @param {((msgId: string) => object|null)|null} [ctx.lookup] - a buffered message by id (an owner's request)
 * @param {() => string|null} [ctx.ownId]
 * @param {(threadId: string) => boolean} [ctx.myDocs] - whether a conversation is the account's My Documents
 * @param {(bot: string) => string[]} [ctx.botOwnersOf] - the owner's ids as each Zalo Bot sees him
 * @param {((credential: string) => object|null)|null} [ctx.ownerGrantOf] - the owner's vouch on an OAuth grant
 * @param {ReturnType<import("./owner-access.js").createOwnerAccess>|null} [ctx.ownerAccess]
 * @returns {(args: object) => Promise<object>}
 */
export function inboxHandler({
    callerOf,
    routingNow,
    presence,
    router = null,
    assistant = null,
    lookup = null,
    ownId = () => null,
    myDocs = () => false,
    botOwnersOf = () => [],
    ownerGrantOf = null,
    ownerAccess = null,
}) {
    return async ({ action, status, note, consumer, threadId, text, senderId, tool, args, msgId }) => {
        const routing = routingNow();
        const who = callerOf(consumer ?? null);
        // A route naming a label grants by the account's labels: read them first after a start.
        if (threadId && router?.enabled()) await router.ready?.(who);
        if (action === "status") {
            if (!status) return err("`status` needs `status`: listening or away.");
            if (!presence) return err("This server keeps no presence.");
            const state = presence.setStatus(who, status, note ?? null);
            return ok({ action, agent: who.agent?.slug ?? null, sub: who.sub, presence: state });
        }
        const proofDeps = {
            who,
            routing,
            router,
            threadId,
            requestMsgId: msgId,
            lookup,
            ownId: ownId(),
            myDocs,
            botOwnersOf,
            ownerGrantOf,
            access: ownerAccess,
        };
        if (action === "assistant") return assistantReply({ ...proofDeps, client: assistant, tool, args });
        if (action === "owner_access") return ownerAccessReply({ ...proofDeps, client: assistant });
        if (action === "guidelines") return guidelinesReply({ who, routing, router, threadId, senderId });
        if (action === "brief") {
            if (!threadId) return err("brief needs threadId.");
            if (!who.agent) return err("NOT_BOUND: your connection is not bound to an agent of this account.");
            if (who.agent.kind === "companion" || !routing.briefAgents?.includes(who.agent.slug))
                return err(
                    "BRIEF_OFF: the owner has not let this agent read the assistant's chat history (the console's AI agents page).",
                );
            if (!router || !router.covers(who, threadId))
                return err("NOT_ROUTED: this conversation was not routed to you.");
            return ok({ action, ...(await router.brief(who, threadId)) });
        }
        if (action === "route_test") {
            if (!router || !routing.cfg?.enabled)
                return err("The Companion Router is off on this account: nothing is routed.");
            if (!threadId) return err(`${action} needs threadId.`);
            const d = router.test({
                threadId,
                threadType: "dm",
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
            mark: who.agent ? markFor(who.agent, { marks: routing.marks }) || null : null,
            marks: routing.marks,
            routing: routingSummary(routing),
            ...(who.agent
                ? {}
                : {
                      note: routing.agents.length
                          ? "Your connection is not bound to an agent of this account; the owner binds it in the console."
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
