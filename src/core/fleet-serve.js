/**
 * `zalo-agent fleet serve`: the fleet controller's HTTP server (built around ./fleet-controller.js) and what it is built from on a
 * real host: the supervisor driver (./fleet-supervisor.js), each daemon's loopback channel, the CLI for a logout or a
 * removal, the admin credential (./admin-api.js), and the admin webhook.
 *
 * It holds no account lock and opens no Zalo socket. Binds 127.0.0.1 unless told otherwise; put a reverse proxy with
 * TLS in front (`publicUrl`) for a CRM on another machine.
 */
import express from "express";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createAdminApi, resolveAdminCredentials } from "./admin-api.js";
import { assignPorts } from "./fleet.js";
import { JOB_PROGRESS_MARK } from "./fleet-jobs.js";
import { LOCAL_PROXY, accountPublicUrl, renderAccountEnv } from "./fleet-templates.js";
import { applyPolicy, getPolicy } from "./policy-store.js";
import { DATA_DIR } from "./credentials.js";
import { placeAccountData } from "./fleet-account-data.js";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";

/** The default port of the controller. */
export const DEFAULT_CONTROLLER_PORT = 3899;

/**
 * The SHA-256 of every agent token in an env dir (`<dir>/<ownId>.env`, `ZALO_MCP_AUTH_TOKEN`): refused by the
 * controller even if an admin token were set to the same value.
 *
 * @param {string|null} dir
 * @returns {Set<string>} hex digests
 */
export function agentTokenHashes(dir) {
    const out = new Set();
    if (!dir || !existsSync(dir)) return out;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".env"))) {
        try {
            const env = parseEnv(readFileSync(join(dir, f), "utf8"));
            for (const [k, v] of Object.entries(env)) {
                if (/^ZALO_MCP_AUTH_TOKEN(_\d+)?$/.test(k) && v)
                    out.add(createHash("sha256").update(v, "utf8").digest("hex"));
            }
        } catch {
            /* an unreadable file holds no token we can check */
        }
    }
    return out;
}

/**
 * Run this CLI as a child (`account remove`, `logout`): the same guards and code paths a person gets.
 *
 * @param {string[]} args
 * @param {{env?: NodeJS.ProcessEnv}} [o]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export function runSelf(args, { env = process.env, input = null } = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [process.argv[1], ...args], {
            env: { ...env, ZALO_JSON_MODE: "1" },
            stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        if (input !== null) {
            // A child that ended before reading it (EPIPE) says why with its exit code.
            child.stdin.on("error", () => {});
            child.stdin.end(input);
        }
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", (e) => resolve({ code: 1, stdout, stderr: stderr + e.message }));
        child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

/**
 * Start this CLI as a child for an account job (./fleet-jobs.js): like {@link runSelf}, and it can be interrupted.
 * SIGINT is the Ctrl+C the commands stop cleanly on (a re-run resumes).
 *
 * @param {string[]} args
 * @param {{env?: NodeJS.ProcessEnv, onProgress?: (event: object) => void, input?: string, keep?: number}} [o] - `input`:
 *   its standard input; `keep`: how many characters of its output are kept, the last ones
 * @returns {{done: Promise<{code: number, stdout: string, stderr: string}>, cancel: (signal?: string) => void}}
 */
export function startSelf(args, { env = process.env, onProgress = null, input = null, keep = 262_144 } = {}) {
    const child = spawn(process.execPath, [process.argv[1], ...args], {
        env: { ...env, ZALO_JSON_MODE: "1", ...(onProgress ? { ZALO_JOB_PROGRESS: "1" } : {}) },
        stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    if (input !== null) {
        child.stdin.on("error", () => {});
        child.stdin.end(input);
    }
    const done = new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        // Keep the end of long outputs: the result is the last JSON line, the error the last lines.
        const cap = (s) => (s.length > keep ? s.slice(-keep) : s);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (d) => (stdout = cap(stdout + d)));
        // Progress lines (JOB_PROGRESS_MARK + JSON) are handed over as they come and kept out of the error text.
        let partial = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (d) => {
            if (!onProgress) {
                stderr = cap(stderr + d);
                return;
            }
            const lines = (partial + d).split("\n");
            partial = lines.pop() ?? "";
            for (const line of lines) {
                if (line.startsWith(JOB_PROGRESS_MARK)) {
                    try {
                        onProgress(JSON.parse(line.slice(JOB_PROGRESS_MARK.length)));
                    } catch {
                        /* a broken line is dropped */
                    }
                } else stderr = cap(`${stderr}${line}\n`);
            }
        });
        child.on("error", (e) => resolve({ code: 1, stdout, stderr: stderr + e.message }));
        const over = (code, signal) => resolve({ code: code ?? (signal ? 130 : 1), stdout, stderr });
        // Its last words may still be on their way when it exits; a child of its own may hold them open.
        child.on("close", over);
        child.on("exit", (code, signal) => setTimeout(over, 5000, code, signal).unref?.());
    });
    return {
        done,
        cancel: (signal = "SIGINT") => {
            try {
                child.kill(signal);
            } catch {
                /* gone */
            }
        },
    };
}

/**
 * The admin webhook: every `account_state` and QR event, POSTed as JSON, signed like the daemons' webhooks when a
 * secret is set (`Authorization: Bearer <secret>`, `X-Zalo-Signature: sha256=<HMAC>`). Fire and forget.
 *
 * @param {string|null} url
 * @param {string|null} secret
 * @param {typeof fetch} [fetchFn]
 * @returns {(event: object) => void}
 */
export function adminWebhook(url, secret, fetchFn = fetch) {
    if (!url) return () => {};
    return (event) => {
        const body = JSON.stringify(event);
        const headers = { "Content-Type": "application/json" };
        if (secret) {
            headers.Authorization = `Bearer ${secret}`;
            headers["X-Zalo-Signature"] = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
        }
        fetchFn(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5000) }).catch(() => {});
    };
}

/**
 * Build the controller's express app.
 *
 * @param {object} args
 * @param {object} args.controller - ./fleet-controller.js
 * @param {object} [args.config] - the MCP config (`admin.*`)
 * @param {NodeJS.ProcessEnv} [args.env]
 * @param {Set<string>} [args.agentHashes] - refused tokens (hex SHA-256)
 * @param {{servePage: (req: object, res: object) => Promise<boolean>}|null} [args.qrPages]
 * @param {(() => object)|null} [args.usage] - `GET /usage`: the host's storage (./storage-quota.js hostUsage)
 * @param {object|null} [args.accessApi] - the `/access/<ownId>` routes (./access-api.js); default: one on `config`
 * @param {(line: string) => void} [args.log]
 * @returns {{app: object, admin: object}}
 */
export function buildControllerApp({
    controller,
    config = {},
    env = process.env,
    agentHashes = new Set(),
    qrPages = null,
    usage = null,
    accessApi = null,
    log = (l) => console.error(l),
}) {
    const creds = resolveAdminCredentials({ config, env });
    for (const p of creds.problems) log(`[fleet] ${p}`);
    const admin = createAdminApi({
        ownId: null,
        config,
        hashes: creds.hashes,
        mtls: false,
        isAgentCredential: (token) => agentHashes.has(createHash("sha256").update(token, "utf8").digest("hex")),
        routes: (req, res, ctx) => controller.handle(req, res, ctx),
        usage,
        accessApi,
        log,
    });
    const app = express();
    app.disable("x-powered-by");
    if (qrPages) {
        app.use("/zalo/qr/", (req, res, next) => {
            req.url = req.originalUrl;
            qrPages
                .servePage(req, res)
                .then((done) => {
                    if (!done && !res.headersSent) res.status(404).set("Cache-Control", "no-store").end();
                })
                .catch(next);
        });
    }
    app.use(express.json({ limit: "64kb" }));
    app.use("/zalo/admin", (req, res) => admin.handle(req, res));
    app.get("/health", (_req, res) => res.json({ status: "ok", kind: "fleet-controller" }));
    return { app, admin };
}

/** A free loopback port (the child login's own page; never offered, but it must not collide). */
function freePort() {
    return new Promise((resolve) => {
        const srv = createServer();
        srv.listen(0, "127.0.0.1", () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on("error", () => resolve(0));
    });
}

/**
 * One QR login as a child process (`zalo-agent --json login --session-only`), for ./fleet-qr.js: its JSON lines, a
 * kill, its exit. The child is the same `login` a person runs (credentials saved, account registered); a QR login is
 * HTTP, and `--session-only` ends it once the session is saved: it neither reads the phone's "sync messages" offer
 * nor fetches the zCloud key, which would open the account's chat socket and hold its daemon lock while the
 * controller starts the daemon.
 *
 * @param {{proxy?: string|null, script?: string}} [o] - `script`: the CLI to run (this one; a stand-in in a test)
 * @returns {{onLine: (fn: (line: string) => void) => void, kill: (signal?: NodeJS.Signals) => void,
 *   exited: Promise<number>}}
 */
export function spawnLoginChild({ proxy = null, script = process.argv[1] } = {}) {
    const lines = [];
    const subscribers = [];
    let child = null;
    let killed = false;
    const exited = freePort().then(
        (port) =>
            new Promise((resolve) => {
                if (killed) return resolve(1);
                child = spawn(
                    process.execPath,
                    [
                        script,
                        "--json",
                        "login",
                        "--session-only",
                        ...(port ? ["--qr-port", String(port)] : []),
                        ...(proxy ? ["--proxy", proxy] : []),
                    ],
                    {
                        env: { ...process.env, ZALO_JSON_MODE: "1" },
                        stdio: ["ignore", "pipe", "pipe"],
                        windowsHide: true,
                    },
                );
                const rl = createInterface({ input: child.stdout });
                rl.on("line", (l) => {
                    lines.push(l);
                    for (const fn of subscribers) fn(l);
                });
                child.stderr.resume();
                child.on("error", () => resolve(1));
                child.on("exit", (code) => resolve(code ?? 1));
            }),
    );
    return {
        onLine: (fn) => {
            subscribers.push(fn);
            for (const l of lines) fn(l);
        },
        kill: (signal = "SIGTERM") => {
            killed = true;
            child?.kill(signal);
        },
        exited,
    };
}

/**
 * The QR add's finish steps, after the child login registered the account: a port, the env file with a generated
 * token (and, with a `domain`, the account's public URL as `fleet generate --domain` writes it), the user's
 * membership, the presence mode, and the start (or a deliberate restart of a daemon the new login kicked).
 *
 * @param {object} o
 * @param {string} o.ownId
 * @param {string} o.userId
 * @param {"on-demand"|"always-on"|null} o.presence
 * @param {boolean} o.start
 * @param {boolean} o.wasRunning
 * @param {string|null} o.envDir
 * @param {string|null} [o.domain] - the proxy layout's host: the env file gets `ZALO_MCP_PUBLIC_URL=https://<domain>/a/<id>`
 * @param {boolean} [o.trustProxy] - also `ZALO_MCP_TRUSTED_PROXIES=127.0.0.1` (the shared env does not trust the proxy)
 * @param {{start: Function, restart: Function}} o.driver
 * @param {boolean} [o.leased] - leased mode (./fleet-lease.js): nothing is started here; the controller starts the
 *   account once its lease arrives
 * @param {() => string} [o.makeToken]
 * @param {(ownId: string) => boolean} [o.releaseHold] - release a stop hold before the start (./stop-hold.js)
 * @param {string|null} [o.accountsDir] - the host's accounts mount (`--accounts-dir`, ./fleet-account-data.js): a new
 *   account's data folder is put there, `<DATA_DIR>/<ownId>` links to it, and its env file names it (ZALO_DATA_DIR)
 * @param {string} [o.dataDir] - DATA_DIR (a test passes its own)
 * @param {(line: string) => void} [o.log]
 * @returns {Promise<object>} what the `done` event carries
 */
export async function finishQrAdd({
    ownId,
    userId,
    presence,
    start,
    wasRunning,
    envDir,
    domain = null,
    trustProxy = false,
    driver,
    leased = false,
    makeToken = () => randomBytes(32).toString("hex"),
    accountsDir = null,
    dataDir = DATA_DIR,
    releaseHold = () => false,
    log = () => {},
}) {
    const port = assignPorts([ownId]).ports[ownId];
    const publicUrl = domain ? accountPublicUrl(domain, ownId) : null;
    let envWritten = false;
    let data = null;
    if (envDir) {
        const file = join(envDir, `${ownId}.env`);
        if (!existsSync(file)) {
            // A new account on this host: its data goes to its own folder under the accounts mount, as for an account
            // the fleet placed here, before its env file names that folder. An account seen here before (its env file
            // exists, or its daemon ran) keeps its data where it is.
            let placed = null;
            if (accountsDir && !wasRunning) {
                placed = placeAccountData({ ownId, accountsDir, dataDir });
                data = placed.placed ? "accounts-dir" : `config-dir (${placed.reason})`;
                if (!placed.placed) {
                    log(
                        `qr add: the account's data stays in the config dir (${placed.reason}); accounts dir ${accountsDir}`,
                    );
                }
            }
            mkdirSync(envDir, { recursive: true });
            const trustedProxies = publicUrl && trustProxy ? LOCAL_PROXY : null;
            writeFileAtomic(
                file,
                renderAccountEnv({
                    ownId,
                    port,
                    token: makeToken(),
                    publicUrl,
                    trustedProxies,
                    dataDir: placed?.placed ? placed.dataDir : null,
                }),
                { mode: 0o600 },
            );
            envWritten = true;
        }
    }
    const user = getPolicy({ kind: "user", id: userId });
    if (!user.accounts.includes(ownId)) {
        applyPolicy({
            target: { kind: "user", id: userId },
            op: "patch",
            policy: {},
            accounts: [...user.accounts, ownId],
            actor: "fleet-controller qr",
        });
    }
    let demoted = [];
    if (presence) {
        demoted = applyPolicy({
            target: { kind: "account", id: ownId },
            op: "patch",
            policy: { presence: { mode: presence } },
            actor: "fleet-controller qr",
        }).demoted;
    }
    const out = {
        port,
        envWritten,
        ...(data ? { data } : {}),
        userId,
        ...(envWritten && publicUrl ? { publicUrl } : {}),
        ...(demoted.length ? { demoted } : {}),
    };
    if (leased) return { ...out, started: false, leased: true };
    if (wasRunning) {
        // The new login took the session from the running daemon (it exits 3): bring it back on purpose.
        const r = await driver.restart(ownId);
        return { ...out, restarted: "relogin", started: r.ok };
    }
    if (start) {
        // Adding the account with `start` is an explicit start: a stop hold left from before is released.
        if (releaseHold(ownId)) log(`qr add: ${ownId}: its stop hold is released`);
        const r = await driver.start(ownId);
        return { ...out, started: r.ok };
    }
    return { ...out, started: false };
}
