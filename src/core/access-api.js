/**
 * The access and secrets of one account, for an operator's console: what may reach the account's MCP server and with
 * which secrets. Served by the admin API (./admin-api.js) behind the admin credential, on the fleet controller and on
 * each daemon's HTTP server alike: every route reads and writes the account's files, and a running daemon picks each
 * change up at its next request (no restart).
 *
 *     GET    /access/<ownId>                              everything below at once (no secret, no hash)
 *     GET    /access/<ownId>/oauth/settings               {mode, source, approverSet, publicUrl}
 *     PUT    /access/<ownId>/oauth/settings               {mode: off|automatic|specific}, applied live
 *     GET    /access/<ownId>/oauth/clients                OAuth clients: configured, registered and made here (each
 *                                                  with lastUsedAt and removeAfter: when the clean-up removes it)
 *     POST   /access/<ownId>/oauth/clients                {name, clientId?, redirectUris} -> 201, the secret once
 *     DELETE /access/<ownId>/oauth/clients/<clientId>     remove a registered or made client and its grants
 *     GET    /access/<ownId>/oauth/grants                 live grants (token families), with lastUsedAt and removeAfter
 *     DELETE /access/<ownId>/oauth/grants/<grantId>       revoke one grant: its refresh and access tokens stop
 *     PUT    /access/<ownId>/oauth/grants/<grantId>/owner retired in 3.9 (every approved connection acts for the
 *                                                  owner when it answers no call): 200 {retired: true}, nothing kept
 *     POST   /access/<ownId>/oauth/revoke-all             {clientId?} revoke every grant (of one client)
 *     GET    /access/<ownId>/api-keys                     named keys: id, label, dates (lastUsedAt, removeAfter), keep
 *     POST   /access/<ownId>/api-keys                     {label, expiresAt?, keep?} -> 201, the key shown once
 *     PUT    /access/<ownId>/api-keys/<keyId>             {keep: true|false}: whether the clean-up may revoke it
 *     DELETE /access/<ownId>/api-keys/<keyId>             revoke one key
 *     GET    /access/<ownId>/removals                     what the automatic clean-up removed lately, newest first
 *                                                  (./access-removals.js)
 *     PUT    /access/<ownId>/webhook                      {url|null}: the account's `webhook` policy key
 *     POST   /access/<ownId>/webhook/secret               rotate: the new signing secret shown once
 *     DELETE /access/<ownId>/webhook/secret               back to the flag, environment or config secret
 *     POST   /access/<ownId>/webhook/test                 send one signed `webhook_test` event now
 *     PUT    /access/<ownId>/approver                     {password}: set the approver password (hashed)
 *     DELETE /access/<ownId>/approver                     clear it
 *     GET    /access/<ownId>/agents                       the account's agents (routing.agents), their presence and
 *                                                  marks, and its credentials with the agent each is bound to
 *     POST   /access/<ownId>/routing                      {action, ...}: the running daemon's routing for the console:
 *                                                  events, a companion rule's hand-off
 *                                                  (pass: one message and the one it quotes), the staff inbox
 *                                                  (inbox, thread, send); `calls` answers an empty list
 *                                                  (3.11: there are no open calls any more);
 *                                                  409 when no daemon
 *     POST   /access/<ownId>/route-test                   {message, routing?, agents?}: who would get the message and
 *                                                  why (the routes as saved, or the unsaved ones given); changes nothing
 *     GET    /access/<ownId>/bots                         the account's Zalo Bots: linked, configured, and how each runs
 *                                                  (the daemon's status; `running: false` and the stored view when
 *                                                  no daemon runs). Never a token or a webhook secret.
 *     POST   /access/<ownId>/bots                         {bot, token, webhookSecret?, check?}: link a bot to the account
 *                                                  (or replace its token after a reset in Zalo): checked with getMe
 *                                                  unless check is false, sealed in the account folder; 201 new,
 *                                                  200 replaced. How it runs is the `bots` policy block. A new
 *                                                  token takes the bot for this engine even when another app holds
 *                                                  its webhook (the owner's act), and clears a takeover.
 *     POST   /access/<ownId>/bots/check                   {token}: the bot a token belongs to, before linking it (getMe;
 *                                                  nothing stored): {botId, name (its Zalo name), accountType,
 *                                                  canJoinGroups, suggestedBot, linkedAs}
 *     POST   /access/<ownId>/bots/<bot>/reclaim           take the bot back from another app that set its webhook
 *                                                  (state `taken_over`): its mode set at Zalo once more, the answer
 *                                                  the bot's new state ({bot, reclaimed, applied, state, ...})
 *     DELETE /access/<ownId>/bots/<bot>                   unlink it (its webhook removed at Zalo first, best effort;
 *                                                  never while another app holds it)
 *     GET    /access/<ownId>/cloud-key                    whether a zCloud key is stored (never the key)
 *     DELETE /access/<ownId>/cloud-key                    delete it
 *
 * Every change is one line in the policy audit log (./policy-store.js audit): the account, an action code and the id it
 * touched, never a value. Every refusal carries a stable `code` beside the English `error`.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAccountDir } from "./credentials.js";
import { ApiKeyError, createApiKey, listApiKeys, revokeApiKey, setApiKeyKeep } from "./api-keys.js";
import { listRemovals } from "./access-removals.js";
import { approverPasswordProblem, approverStatus, removeApproverPassword, setApproverPassword } from "./approval.js";
import { cloudKeyStatus, forgetCloudKey } from "./cloud-key-store.js";
import { PolicyError, applyPolicy, audit } from "./policy-store.js";
import { clearWebhookSecret, readWebhookSecret, rotateWebhookSecret, webhookSecretStatus } from "./webhook-secret.js";
import { describeWebhookUrl, webhookHeaders } from "./webhook-outbox.js";
import { envForAccount, resolvePrimaryOAuthClient, resolveWebhookUrl } from "../mcp/mcp-config.js";
import { resolvePublicUrl } from "./deploy-policy.js";
import { agentsReport, resolveRouting } from "../mcp/agents.js";
import { asSpan, checkRouting, decide, leadingMentions, mentionSpans, withoutMentions } from "./message-router.js";
import { labelOf } from "./audience.js";
import { checkAgents } from "./routing-policy.js";
import { BotApiError, checkBotToken, checkWebhookSecret, createBotClient } from "./zbot/api.js";
import {
    accountBots,
    linkAccountBot,
    publicAccountBot,
    requestBotClaim,
    unlinkAccountBot,
} from "./zbot/account-bots.js";
import { checkBotSlug, suggestBotSlug } from "./zbot/credentials.js";
import { resolveBots } from "./zbot/settings.js";
import { callViaDaemon } from "./daemon-channel.js";
import {
    MAX_ACCOUNT_CLIENTS,
    OAUTH_STATE_FILE,
    configuredOAuthClients,
    createOAuthStore,
    hashClientSecret,
    redirectUriProblem,
} from "../mcp/mcp-oauth.js";
import {
    OAUTH_MODES,
    configDynamicRegistration,
    defaultOAuthMode,
    readOAuthSettings,
    writeOAuthSettings,
} from "../mcp/oauth-settings.js";

const ACCOUNT_ID = /^[1-9][0-9]{0,30}$/;
const ID = /^[A-Za-z0-9_.-]{1,128}$/;
/** What the console may ask a daemon's Companion Router (src/mcp/router-runtime.js `serve`). */
const ROUTING_ACTIONS = Object.freeze(["events", "calls", "pass", "inbox", "thread", "send", "brief"]);
/** A client id the owner chooses for a client made here. */
const NEW_CLIENT_ID = /^[A-Za-z0-9._-]{3,64}$/;

/**
 * @param {object} [args]
 * @param {object} [args.config] - the MCP config: its configured OAuth clients, its webhook URL and secret fallbacks
 * @param {(ownId: string) => Record<string, string>} [args.accountEnv] - the account's own environment (the fleet's
 *   `<envDir>/<ownId>.env`), read for the legacy token and the webhook's environment fallbacks
 * @param {(ownId: string) => string|null|undefined} [args.publicUrlOf] - the account's publicUrl as its server knows it
 *   (a daemon passes its own, which may come from a flag); undefined falls back to the environment and config
 * @param {typeof fetch} [args.fetchFn]
 * @param {(ownId: string, path: string, params: object) => Promise<object|null>} [args.relay] - the account's running
 *   daemon (its channel); null answer: no daemon runs
 * @param {(token: string) => object} [args.botClient] - a Zalo Bot API client (src/core/zbot/api.js; tests: a fake)
 * @param {(line: string) => void} [args.log]
 * @returns {{handle: (req: object, res: object, ctx: {who: string, ip: string, path: string}) => Promise<boolean>}}
 */
export function createAccessApi({
    config = {},
    accountEnv = () => ({}),
    publicUrlOf = () => undefined,
    fetchFn = fetch,
    relay = (ownId, path, params) => callViaDaemon(getAccountDir(ownId), path, params),
    botClient = (token) => createBotClient({ token }),
    log = () => {},
} = {}) {
    const send = (res, code, body) => {
        res.status(code).set({ "Cache-Control": "no-store" }).json(body);
        return true;
    };
    const fail = (res, status, code, error, extra = {}) => send(res, status, { error, code, ...extra });
    const envOf = (ownId) => ({ ...process.env, ...(accountEnv(ownId) ?? {}) });

    const oauthOf = (dir) => createOAuthStore({ file: join(dir, OAUTH_STATE_FILE) });
    // The account's configured clients as its daemon serves them: the primary one from its own environment
    // (`ZALO_MCP_OAUTH_CLIENT_ID_<ownId>`, the env dir's file, then mcp-config.json), plus `oauth.clients[]`.
    const configured = (ownId) => [
        ...configuredOAuthClients({
            ...(config?.oauth ?? {}),
            ...resolvePrimaryOAuthClient({ config, accountId: ownId, env: envOf(ownId) }),
        }).clients.values(),
    ];

    function clientsOf(ownId, dir) {
        return [
            ...configured(ownId).map((c) => ({
                clientId: c.clientId,
                name: c.name ?? null,
                redirectUris: c.redirectUris,
                confidential: Boolean(c.secret),
                kind: "configured",
                source: "config",
                createdAt: null,
                lastUsedAt: null,
                removeAfter: null,
            })),
            ...oauthOf(dir)
                .listClients()
                .map((c) => ({ ...c, kind: c.source === "account" ? "account" : "registered" })),
        ];
    }

    /** The account's publicUrl: what its server says, else its environment and the config; null when none. */
    function publicUrlFor(ownId) {
        const known = publicUrlOf(ownId);
        if (known !== undefined) return known || null;
        const r = resolvePublicUrl({ config, env: envOf(ownId), accountId: ownId, note: () => {} });
        return r.error ? null : r.publicUrl;
    }

    /** The account's OAuth mode, where it comes from, and what turning it on needs. */
    function oauthSettingsView(ownId, dir) {
        const savedMode = readOAuthSettings(dir);
        const mode =
            savedMode?.mode ??
            defaultOAuthMode({
                dynamic: configDynamicRegistration({ config, accountId: ownId, env: envOf(ownId) }),
                configuredClients: configured(ownId).length,
            });
        return {
            mode,
            source: savedMode ? "account" : "config",
            approverSet: Boolean(approverStatus(dir).set),
            publicUrl: publicUrlFor(ownId),
        };
    }

    /** Make a confidential client for this account: its secret is returned once, only its hash is kept. */
    function createClient(ownId, dir, body) {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (name.length < 1 || name.length > 60) return { error: [400, "INVALID_NAME", "name: 1 to 60 characters"] };
        let clientId = body.clientId;
        if (clientId !== undefined && clientId !== null && clientId !== "") {
            if (typeof clientId !== "string" || !NEW_CLIENT_ID.test(clientId))
                return { error: [400, "INVALID_CLIENT_ID", "clientId: 3 to 64 characters of A-Z a-z 0-9 . _ -"] };
        } else clientId = null;
        const uris = body.redirectUris;
        if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10)
            return { error: [400, "INVALID_REDIRECT_URIS", "redirectUris: 1 to 10 https URLs"] };
        for (const u of uris) {
            const why =
                typeof u === "string" && !u.startsWith("https://") ? "it must be an https URL" : redirectUriProblem(u);
            if (why)
                return { error: [400, "INVALID_REDIRECT_URIS", `redirectUris: ${why}: ${String(u).slice(0, 200)}`] };
        }
        const store = oauthOf(dir);
        const taken = (id) => configured(ownId).some((c) => c.clientId === id) || Boolean(store.client(id));
        if (clientId && taken(clientId))
            return { error: [409, "CLIENT_EXISTS", `an OAuth client ${clientId} already exists on this account`] };
        if (store.accountClientCount() >= MAX_ACCOUNT_CLIENTS)
            return { error: [409, "CLIENT_LIMIT", `at most ${MAX_ACCOUNT_CLIENTS} clients can be made per account`] };
        while (!clientId || taken(clientId)) clientId = `app_${randomBytes(12).toString("hex")}`;
        const clientSecret = `zmcp_cs_${randomBytes(32).toString("base64url")}`;
        const createdAt = new Date().toISOString();
        store.addClient({
            clientId,
            name,
            authMethod: "client_secret_post",
            redirectUris: [...uris],
            secretHash: hashClientSecret(clientSecret),
            createdAt,
            lastUsedAt: null,
            source: "account",
        });
        return { made: { clientId, clientSecret, name, redirectUris: [...uris], createdAt } };
    }

    function webhookView(ownId, dir) {
        const env = envOf(ownId);
        const url = resolveWebhookUrl({ accountId: ownId, config, env });
        const admin = webhookSecretStatus(dir);
        const fallback = envForAccount("ZALO_WEBHOOK_SECRET", ownId, env) || config?.webhookSecret || null;
        return {
            url: url ? describeWebhookUrl(url) : null,
            secret: {
                source: admin.set ? "admin" : fallback ? "environment-or-config" : null,
                rotatedAt: admin.rotatedAt,
            },
        };
    }

    function summary(ownId, dir) {
        const cloud = cloudKeyStatus(ownId);
        return {
            accountId: ownId,
            apiKeys: listApiKeys(dir),
            legacyToken: { set: Boolean(envForAccount("ZALO_MCP_AUTH_TOKEN", ownId, envOf(ownId))) },
            oauth: {
                settings: oauthSettingsView(ownId, dir),
                clients: clientsOf(ownId, dir),
                grants: oauthOf(dir).listGrants(),
            },
            // What the automatic clean-up removed lately (./access-removals.js), newest first.
            removals: listRemovals(dir),
            webhook: webhookView(ownId, dir),
            approver: approverStatus(dir),
            cloudKey: {
                stored: cloud.stored,
                locked: cloud.locked,
                keyVersion: cloud.keyVersion,
                savedAt: cloud.savedAt ? new Date(cloud.savedAt).toISOString() : null,
            },
        };
    }

    const note = (ctx, ownId, op, id = null, result = "applied") =>
        audit({
            actor: `admin-api ${ctx.who} ${ctx.ip}`,
            target: `account:${ownId}`,
            op,
            ...(id ? { id } : {}),
            result,
        });

    async function testWebhook(ownId, dir) {
        const env = envOf(ownId);
        const url = resolveWebhookUrl({ accountId: ownId, config, env });
        if (!url) return null;
        let secret = null;
        try {
            secret = readWebhookSecret(dir)?.secret ?? null;
        } catch {
            secret = null;
        }
        secret = secret || envForAccount("ZALO_WEBHOOK_SECRET", ownId, env) || config?.webhookSecret || null;
        const body = JSON.stringify({ event: "webhook_test", accountId: ownId, at: new Date().toISOString() });
        const started = Date.now();
        try {
            const r = await fetchFn(url, {
                method: "POST",
                headers: webhookHeaders(body, secret),
                body,
                signal: AbortSignal.timeout(10_000),
            });
            return { delivered: r.ok, status: r.status, signed: Boolean(secret), ms: Date.now() - started };
        } catch (e) {
            return {
                delivered: false,
                status: null,
                signed: Boolean(secret),
                ms: Date.now() - started,
                reason: e?.name === "TimeoutError" ? "timeout" : "unreachable",
            };
        }
    }

    /** The account's bots as stored and configured, when no daemon answers (`running: false`). */
    function botsOffline(ownId, dir) {
        const settings = resolveBots({ config, accountId: ownId });
        const recs = accountBots(dir);
        const names = [...new Set([...settings.bots.map((b) => b.slug), ...Object.keys(recs)])].sort();
        return {
            accountId: ownId,
            running: false,
            present: settings.present,
            ...(settings.error ? { error: settings.error } : {}),
            bots: names.map((slug) => {
                const b = settings.bots.find((x) => x.slug === slug) ?? null;
                return {
                    ...(recs[slug] ? publicAccountBot(slug, recs[slug]) : { bot: slug }),
                    // Another app holding the bot is said with no daemon too (the mark is in the bot's record).
                    state: !recs[slug]
                        ? "not_linked"
                        : !b
                          ? "not_configured"
                          : recs[slug].takenOver && !recs[slug].pendingClaim
                            ? "taken_over"
                            : "stopped",
                    mode: b?.mode ?? null,
                    handler: b?.handler ?? null,
                };
            }),
        };
    }

    /** A bot's getMe, or the refusal to answer with: Zalo's 401 is the caller's bad token, anything else a 502. */
    async function botMe(token) {
        try {
            return { me: await botClient(token).getMe() };
        } catch (e) {
            if (e instanceof BotApiError && e.code === 401)
                return { error: [400, "BOT_TOKEN_INVALID", "Zalo refused the token (401): check it, or reset it"] };
            return { error: [502, "BOT_CHECK_FAILED", e.message] };
        }
    }

    /** The fields of a getMe answer that a bot's record and view carry. */
    const meView = (me) => ({
        botId: me?.id !== undefined && me?.id !== null ? String(me.id) : null,
        name: me?.account_name ?? null,
        accountType: me?.account_type ?? null,
        canJoinGroups: typeof me?.can_join_groups === "boolean" ? me.can_join_groups : null,
    });

    /**
     * The bot a token belongs to, before it is linked: its Zalo name (`name`, the default for the name it is called
     * by), a bot name made from it (`suggestedBot`), and the name it is already linked under on this account, if any
     * (`linkedAs`). Reads getMe only: nothing is stored, the token is not kept.
     */
    async function checkBot(dir, body) {
        let token;
        try {
            token = checkBotToken(body.token);
        } catch (e) {
            return { error: [400, "INVALID_BOT_TOKEN", e.message] };
        }
        const got = await botMe(token);
        if (got.error) return got;
        const view = meView(got.me);
        const linked = Object.entries(accountBots(dir)).find(([, rec]) => view.botId && rec?.botId === view.botId);
        return { ...view, suggestedBot: suggestBotSlug(view.name), linkedAs: linked ? linked[0] : null };
    }

    /** Link (or re-link) a bot: its token checked with getMe, then sealed in the account folder. */
    async function linkBot(dir, body) {
        let slug;
        try {
            slug = checkBotSlug(body.bot);
        } catch (e) {
            return { error: [400, "INVALID_BOT", e.message] };
        }
        const had = accountBots(dir)[slug] ?? null;
        const fields = {};
        if (body.token !== undefined && body.token !== null) {
            try {
                fields.token = checkBotToken(body.token);
            } catch (e) {
                return { error: [400, "INVALID_BOT_TOKEN", e.message] };
            }
        } else if (!had) return { error: [400, "INVALID_BOT_TOKEN", "token is required to link a new bot"] };
        if (body.webhookSecret !== undefined) {
            if (body.webhookSecret === null) fields.webhookSecret = null;
            else {
                try {
                    fields.webhookSecret = checkWebhookSecret(body.webhookSecret);
                } catch (e) {
                    return { error: [400, "INVALID_WEBHOOK_SECRET", e.message] };
                }
            }
        }
        let me = null;
        if (fields.token && body.check !== false) {
            const got = await botMe(fields.token);
            if (got.error) return got;
            me = got.me;
            Object.assign(fields, meView(me));
        }
        let out;
        try {
            out = linkAccountBot(dir, slug, fields);
        } catch (e) {
            if (e instanceof BotApiError) return { error: [e.kind === "limit" ? 409 : 400, "BOT_LIMIT", e.message] };
            throw e;
        }
        return { slug, replaced: out.replaced, checked: Boolean(me), view: publicAccountBot(slug, out.record) };
    }

    /**
     * Serve `/access/...` (already authorized). False for any other path.
     *
     * @param {object} req
     * @param {object} res
     * @param {{who: string, ip: string, path: string}} ctx
     * @returns {Promise<boolean>}
     */
    async function handle(req, res, ctx) {
        const m = /^\/access\/([^/]+)(\/.*)?$/.exec(ctx.path);
        if (!m) return false;
        const ownId = decodeURIComponent(m[1]);
        if (!ACCOUNT_ID.test(ownId)) return fail(res, 400, "INVALID_ACCOUNT_ID", "not an account id");
        const dir = getAccountDir(ownId);
        if (!existsSync(dir)) return fail(res, 404, "ACCOUNT_NOT_FOUND", `account ${ownId} has no folder on this host`);
        const rest = m[2] ?? "";
        const method = req.method;
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
        const only = (...allowed) =>
            allowed.includes(method)
                ? false
                : (res.set("Allow", allowed.join(", ")),
                  fail(res, 405, "METHOD_NOT_ALLOWED", `${allowed.join(" or ")} only`));

        try {
            if (rest === "") return only("GET") || send(res, 200, summary(ownId, dir));

            // ── OAuth ──
            if (rest === "/oauth/settings") {
                if (only("GET", "PUT")) return true;
                if (method === "GET") return send(res, 200, oauthSettingsView(ownId, dir));
                const mode = body.mode;
                if (!OAUTH_MODES.includes(mode))
                    return fail(res, 400, "INVALID_OAUTH_MODE", `mode is one of ${OAUTH_MODES.join(", ")}`);
                if (mode !== "off") {
                    if (!approverStatus(dir).set)
                        return fail(
                            res,
                            409,
                            "APPROVER_REQUIRED",
                            "connecting an app asks the owner for the approver password: set one first (PUT approver)",
                        );
                    if (!publicUrlFor(ownId))
                        return fail(
                            res,
                            409,
                            "PUBLIC_URL_REQUIRED",
                            "OAuth needs a fixed issuer: set the account's publicUrl first",
                        );
                }
                writeOAuthSettings(dir, mode);
                note(ctx, ownId, `oauth.mode.${mode}`);
                return send(res, 200, oauthSettingsView(ownId, dir));
            }
            if (rest === "/oauth/clients") {
                if (only("GET", "POST")) return true;
                if (method === "GET") return send(res, 200, { clients: clientsOf(ownId, dir) });
                const out = createClient(ownId, dir, body);
                if (out.error) return fail(res, ...out.error);
                note(ctx, ownId, "oauth.client.create", out.made.clientId);
                log(`[admin] OAuth client ${out.made.clientId} made for ${ownId} (${ctx.who} ${ctx.ip})`);
                return send(res, 201, out.made);
            }
            let r = /^\/oauth\/clients\/([^/]+)$/.exec(rest);
            if (r) {
                if (only("DELETE")) return true;
                const clientId = decodeURIComponent(r[1]);
                if (!ID.test(clientId)) return fail(res, 400, "INVALID_CLIENT_ID", "not a client id");
                const n = oauthOf(dir).removeClient(clientId);
                if (n < 0) {
                    if (configured(ownId).some((c) => c.clientId === clientId))
                        return fail(
                            res,
                            409,
                            "CLIENT_CONFIGURED",
                            "this client comes from the server's configuration (oauth.clients): remove it there; " +
                                "its grants can be revoked with oauth/revoke-all {clientId}",
                        );
                    return fail(res, 404, "CLIENT_NOT_FOUND", `no OAuth client ${clientId} on this account`);
                }
                note(ctx, ownId, "oauth.client.remove", clientId);
                return send(res, 200, { clientId, removed: true, grantsRevoked: n });
            }
            // ── Agents (the Companion Router's free part): read-only here, set through the policy ──
            if (rest === "/agents") {
                if (only("GET")) return true;
                const credentials = [
                    ...listApiKeys(dir).map((k) => ({
                        credential: `apikey:${k.keyId}`,
                        label: k.label,
                        kind: "mcp-key",
                        expired: k.expired,
                    })),
                    ...clientsOf(ownId, dir).map((c) => ({
                        credential: `oauth:${c.clientId}`,
                        label: c.name ?? c.clientId,
                        kind: "mcp-oauth",
                    })),
                ];
                return send(res, 200, agentsReport({ accountId: ownId, accountDir: dir, config, credentials }));
            }
            if (rest === "/routing") {
                if (only("POST")) return true;
                const action = typeof body.action === "string" ? body.action : "";
                if (!ROUTING_ACTIONS.includes(action))
                    return fail(res, 400, "INVALID_ROUTING_ACTION", `action is one of ${ROUTING_ACTIONS.join(", ")}`);
                const params = { action };
                for (const k of [
                    "threadId",
                    "msgId",
                    "ruleId",
                    "to",
                    "staff",
                    "text",
                    "threadType",
                    "bootId",
                    "requestId",
                    "rev",
                    "code",
                ])
                    if (typeof body[k] === "string") params[k] = body[k];
                for (const k of ["since", "limit"]) if (Number.isInteger(body[k])) params[k] = body[k];
                const r = await relay(ownId, "/routing", params);
                if (!r) return fail(res, 409, "DAEMON_NOT_RUNNING", "the account's daemon is not running");
                if (!r.ok) return fail(res, 409, "ROUTING_REFUSED", r.error || "the daemon refused the request");
                const out = { ...r };
                delete out.ok;
                if (out.refused) return fail(res, 409, out.code || "ROUTING_REFUSED", out.message || "refused", out);
                if (!["events", "calls", "inbox", "thread"].includes(action)) note(ctx, ownId, `routing.${action}`);
                return send(res, 200, out);
            }
            if (rest === "/route-test") {
                if (only("POST")) return true;
                const saved = resolveRouting({ config, accountId: ownId });
                let cfg = saved.cfg;
                let agents = saved.agents;
                if (body.routing && typeof body.routing === "object") {
                    const c = checkRouting({ ...body.routing, enabled: true });
                    if (c.error) return fail(res, 400, "INVALID_ROUTING", c.error);
                    cfg = c.value;
                }
                if (Array.isArray(body.agents)) {
                    const a = checkAgents(body.agents);
                    if (a.error) return fail(res, 400, "INVALID_AGENTS", a.error);
                    agents = a.value;
                }
                const m = body.message && typeof body.message === "object" ? body.message : {};
                if (typeof m.threadId !== "string" || !m.threadId)
                    return fail(res, 400, "INVALID_MESSAGE", "message.threadId is required");
                const at = typeof body.at === "string" && Date.parse(body.at) ? Date.parse(body.at) : Date.now();
                const d = decide(
                    {
                        threadId: m.threadId,
                        threadType: m.threadType === "group" ? "group" : "dm",
                        senderId: typeof m.senderId === "string" ? m.senderId : null,
                        isSelf: m.fromOwner === true,
                        text: typeof m.text === "string" ? m.text.slice(0, 4000) : "",
                        type: typeof m.kind === "string" ? m.kind : "text",
                        replyTo: null,
                        // `channel: "bot:<name>"`: as a message to that Zalo Bot (the routes' channel condition).
                        ...(typeof m.channel === "string" && /^bot:[a-z0-9][a-z0-9_-]{0,31}$/.test(m.channel)
                            ? { channel: { kind: "bot", bot: m.channel.slice(4) } }
                            : {}),
                    },
                    {
                        cfg,
                        agents,
                        now: at,
                        // `me` names the account's own My Documents, as in the tools (`route_test`).
                        myDocuments: m.myDocuments === true || m.threadId.toLowerCase() === "me",
                        // A group message tagging the account: its calls are read without the tag (3.9).
                        mentionsMe: m.mentionsMe === true,
                        // `mentions` ({pos, len} spans): the ones the text starts with are left out before the call
                        // is read, as the daemon does (a quote-reply's @Name); `bareText` wins when given.
                        bareText:
                            typeof m.bareText === "string"
                                ? m.bareText.slice(0, 4000)
                                : Array.isArray(m.mentions) && typeof m.text === "string"
                                  ? withoutMentions(
                                        m.text.slice(0, 4000),
                                        leadingMentions(m.text.slice(0, 4000), m.mentions.slice(0, 50).map(asSpan)),
                                    )
                                  : null,
                        // The owner typing on a device outside My Documents: only a call goes anywhere (3.9).
                        ownCallsOnly: m.fromOwner === true && m.fromDevice === true && m.myDocuments !== true,
                        // `mentions` with the user each names: a group mention of the account calls its Companion, a
                        // leading one of another user addresses the message elsewhere (3.13).
                        // A console that says only `mentionsMe` (no spans) tags the account: in a group a typed call
                        // from anyone but the account counts only after a real mention of it (4.0.0).
                        ownId,
                        mentions:
                            Array.isArray(m.mentions) && m.mentions.length
                                ? mentionSpans(m.mentions.slice(0, 50))
                                : m.mentionsMe === true && ownId
                                  ? [{ uid: String(ownId), pos: 0, len: 0 }]
                                  : [],
                        // `labels`: the conversation's Zalo labels; `senderLabels`: those on the sender's DM (a
                        // trigger for people with a label). Each `{id, text}` or the text.
                        labelsOf: (t) => {
                            const list = (v) => (Array.isArray(v) ? v.slice(0, 50).map(labelOf).filter(Boolean) : []);
                            const out = [];
                            if (t === m.threadId) out.push(...list(m.labels));
                            if (typeof m.senderId === "string" && t === m.senderId) out.push(...list(m.senderLabels));
                            return out;
                        },
                    },
                );
                return send(res, 200, {
                    to: d.to,
                    by: d.by,
                    ruleId: d.ruleId,
                    observers: d.observers,
                    text: d.text ?? null,
                    trace: d.trace,
                });
            }
            if (rest === "/oauth/grants") return only("GET") || send(res, 200, { grants: oauthOf(dir).listGrants() });
            r = /^\/oauth\/grants\/([^/]+)\/owner$/.exec(rest);
            if (r) {
                if (only("PUT")) return true;
                // Retired (3.9): an approved connection acts for the owner unless it answers a call, so the
                // console's mark means nothing now. An older console still gets its 200.
                const grantId = decodeURIComponent(r[1]);
                return send(res, 200, { grantId, owner: false, retired: true });
            }
            r = /^\/oauth\/grants\/([^/]+)$/.exec(rest);
            if (r) {
                if (only("DELETE")) return true;
                const grantId = decodeURIComponent(r[1]);
                if (!/^[0-9a-f]{24}$/.test(grantId) || !oauthOf(dir).revokeFamily(grantId))
                    return fail(res, 404, "GRANT_NOT_FOUND", `no grant ${grantId} on this account`);
                note(ctx, ownId, "oauth.grant.revoke", grantId);
                return send(res, 200, { grantId, revoked: true });
            }
            if (rest === "/oauth/revoke-all") {
                if (only("POST")) return true;
                const clientId = typeof body.clientId === "string" && body.clientId ? body.clientId : null;
                if (clientId !== null && !ID.test(clientId))
                    return fail(res, 400, "INVALID_CLIENT_ID", "not a client id");
                const n = oauthOf(dir).revokeAll({ clientId });
                note(ctx, ownId, "oauth.grant.revokeAll", clientId);
                return send(res, 200, { revoked: n, ...(clientId ? { clientId } : {}) });
            }

            // ── API keys ──
            if (rest === "/api-keys") {
                if (only("GET", "POST")) return true;
                if (method === "GET") return send(res, 200, { keys: listApiKeys(dir) });
                if (body.keep !== undefined && typeof body.keep !== "boolean")
                    return fail(res, 400, "API_KEY_INVALID", "keep must be true or false");
                const made = createApiKey(dir, {
                    label: body.label,
                    expiresAt: body.expiresAt ?? null,
                    keep: body.keep === true,
                });
                note(ctx, ownId, "apiKey.create", made.keyId);
                log(`[admin] API key ${made.keyId} made for ${ownId} (${ctx.who} ${ctx.ip})`);
                return send(res, 201, made);
            }
            r = /^\/api-keys\/([^/]+)$/.exec(rest);
            if (r) {
                if (only("PUT", "DELETE")) return true;
                const keyId = decodeURIComponent(r[1]);
                if (!/^[0-9a-f]{12}$/.test(keyId))
                    return fail(res, 404, "API_KEY_NOT_FOUND", `no API key ${keyId} on this account`);
                if (method === "PUT") {
                    if (typeof body.keep !== "boolean")
                        return fail(res, 400, "API_KEY_INVALID", 'the body is {"keep": true} or {"keep": false}');
                    const out = setApiKeyKeep(dir, keyId, body.keep);
                    note(ctx, ownId, "apiKey.keep", keyId);
                    return send(res, 200, out);
                }
                const out = revokeApiKey(dir, keyId);
                note(ctx, ownId, "apiKey.revoke", keyId);
                return send(res, 200, out);
            }

            // ── What the automatic clean-up removed ──
            if (rest === "/removals") return only("GET") || send(res, 200, { removals: listRemovals(dir) });

            // ── Webhook ──
            if (rest === "/webhook") {
                if (only("GET", "PUT")) return true;
                if (method === "GET") return send(res, 200, webhookView(ownId, dir));
                if (!("url" in body))
                    return fail(res, 400, "INVALID_BODY", 'the body is {"url": "<https URL>"} or {"url": null}');
                applyPolicy({
                    target: { kind: "account", id: ownId },
                    op: "patch",
                    policy: { webhook: body.url === "" ? null : body.url },
                    actor: `admin-api ${ctx.who} ${ctx.ip}`,
                });
                return send(res, 200, webhookView(ownId, dir));
            }
            if (rest === "/webhook/secret") {
                if (only("POST", "DELETE")) return true;
                if (method === "POST") {
                    const out = rotateWebhookSecret(dir);
                    note(ctx, ownId, "webhook.secret.rotate");
                    return send(res, 200, out);
                }
                const had = clearWebhookSecret(dir);
                if (!had)
                    return fail(res, 404, "WEBHOOK_SECRET_NOT_SET", "no admin-set webhook secret on this account");
                note(ctx, ownId, "webhook.secret.clear");
                return send(res, 200, { cleared: true });
            }
            if (rest === "/webhook/test") {
                if (only("POST")) return true;
                const out = await testWebhook(ownId, dir);
                if (!out) return fail(res, 409, "WEBHOOK_NOT_SET", "this account has no webhook URL");
                note(ctx, ownId, "webhook.test", null, out.delivered ? "delivered" : "failed");
                return send(res, 200, out);
            }

            // ── Approver password ──
            if (rest === "/approver") {
                if (only("GET", "PUT", "DELETE")) return true;
                if (method === "GET") return send(res, 200, approverStatus(dir));
                if (method === "PUT") {
                    const problem =
                        typeof body.password === "string" ? approverPasswordProblem(body.password) : "password missing";
                    if (problem) return fail(res, 400, "APPROVER_PASSWORD_INVALID", problem);
                    const out = setApproverPassword(dir, body.password);
                    note(ctx, ownId, "approver.set");
                    return send(res, 200, { set: true, setAt: out.setAt });
                }
                if (!removeApproverPassword(dir))
                    return fail(res, 404, "APPROVER_NOT_SET", "this account has no approver password");
                note(ctx, ownId, "approver.clear");
                return send(res, 200, { cleared: true });
            }

            // ── Zalo Bots ──
            if (rest === "/bots") {
                if (only("GET", "POST")) return true;
                if (method === "GET") {
                    const st = await relay(ownId, "/bots", { action: "status" });
                    if (st?.ok) {
                        const out = { accountId: ownId, running: true, ...st };
                        delete out.ok;
                        return send(res, 200, out);
                    }
                    return send(res, 200, botsOffline(ownId, dir));
                }
                const out = await linkBot(dir, body);
                if (out.error) return fail(res, ...out.error);
                note(ctx, ownId, out.replaced ? "bot.relink" : "bot.link", out.slug);
                log(
                    `[admin] bot ${out.slug} ${out.replaced ? "re-linked" : "linked"} to ${ownId} (${ctx.who} ${ctx.ip})`,
                );
                const daemon = await relay(ownId, "/bots", { action: "reload" });
                return send(res, out.replaced ? 200 : 201, {
                    ...out.view,
                    replaced: out.replaced,
                    checked: out.checked,
                    applied: Boolean(daemon?.ok),
                });
            }
            if (rest === "/bots/check") {
                if (only("POST")) return true;
                const out = await checkBot(dir, body);
                if (out.error) return fail(res, ...out.error);
                return send(res, 200, out);
            }
            r = /^\/bots\/([^/]+)\/reclaim$/.exec(rest);
            if (r) {
                if (only("POST")) return true;
                let slug;
                try {
                    slug = checkBotSlug(decodeURIComponent(r[1]));
                } catch (e) {
                    return fail(res, 400, "INVALID_BOT", e.message);
                }
                if (!accountBots(dir)[slug])
                    return fail(res, 404, "BOT_NOT_FOUND", `no bot ${slug} is linked to this account`);
                // The owner's claim, kept in the record: the running worker applies it now, a daemon that starts later
                // applies it then.
                const rec = requestBotClaim(dir, slug);
                note(ctx, ownId, "bot.reclaim", slug);
                log(`[admin] bot ${slug} of ${ownId}: taken back from another app (${ctx.who} ${ctx.ip})`);
                const daemon = await relay(ownId, "/bots", { action: "reclaim", bot: slug });
                const live = daemon?.ok ? (daemon.bots ?? []).find((b) => b.bot === slug) : null;
                const view = live ?? botsOffline(ownId, dir).bots.find((b) => b.bot === slug) ?? null;
                return send(res, 200, {
                    ...(view ?? publicAccountBot(slug, rec)),
                    reclaimed: true,
                    applied: Boolean(daemon?.ok),
                });
            }
            r = /^\/bots\/([^/]+)$/.exec(rest);
            if (r) {
                if (only("DELETE")) return true;
                let slug;
                try {
                    slug = checkBotSlug(decodeURIComponent(r[1]));
                } catch (e) {
                    return fail(res, 400, "INVALID_BOT", e.message);
                }
                const rec = accountBots(dir)[slug];
                if (!rec) return fail(res, 404, "BOT_NOT_FOUND", `no bot ${slug} is linked to this account`);
                // A webhook left at Zalo would keep sending to the edge for a bot nobody runs: removed first.
                let webhookRemoved = null;
                if (rec.takenOver) {
                    // Another app holds the bot's webhook now: it is that app's, never removed from here.
                    log(`[admin] bot ${slug}: another app holds its webhook; left as it is`);
                } else
                    try {
                        // `removed: false`: Zalo had none set (its 400), not a failure.
                        const r = await botClient(rec.token).deleteWebhook();
                        webhookRemoved = r?.removed !== false;
                    } catch (e) {
                        webhookRemoved = false;
                        log(`[admin] bot ${slug}: the webhook was not removed at Zalo (${e.message})`);
                    }
                unlinkAccountBot(dir, slug);
                note(ctx, ownId, "bot.unlink", slug);
                const daemon = await relay(ownId, "/bots", { action: "forget", bot: slug });
                return send(res, 200, { bot: slug, removed: true, webhookRemoved, applied: Boolean(daemon?.ok) });
            }

            // ── zCloud key ──
            if (rest === "/cloud-key") {
                if (only("GET", "DELETE")) return true;
                const st = cloudKeyStatus(ownId);
                if (method === "GET")
                    return send(res, 200, {
                        stored: st.stored,
                        locked: st.locked,
                        keyVersion: st.keyVersion,
                        savedAt: st.savedAt ? new Date(st.savedAt).toISOString() : null,
                    });
                if (!forgetCloudKey(ownId))
                    return fail(res, 404, "CLOUD_KEY_NOT_FOUND", "this account has no stored cloud key");
                note(ctx, ownId, "cloudKey.delete");
                return send(res, 200, { deleted: true });
            }
            return fail(res, 404, "NOT_FOUND", "not found");
        } catch (e) {
            if (e instanceof ApiKeyError)
                return fail(
                    res,
                    e.code === "API_KEY_NOT_FOUND" ? 404 : e.code === "API_KEY_LIMIT" ? 409 : 400,
                    e.code,
                    e.message,
                );
            if (e instanceof PolicyError)
                return fail(
                    res,
                    e.code === "INVALID" ? 400 : 409,
                    e.code,
                    e.message,
                    e.errors?.length ? { errors: e.errors } : {},
                );
            log(`[admin] ${method} ${ctx.path} failed: ${e.message}`);
            return fail(res, 500, "INTERNAL", "the request failed on the server");
        }
    }

    return { handle };
}
