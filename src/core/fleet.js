/**
 * Running many accounts on one machine: which port each gets, which are healthy, and the files that
 * supervise them.
 *
 * One account is one process (AGENTS.md section 13), so hundreds of accounts are hundreds of daemons, each
 * with a port, a token and a systemd unit. Until this module the only tooling was the template unit in the
 * docs: the operator kept the port table by hand, found a dead account by probing each one, and a whole
 * fleet restarting at once was the heaviest moment of its life. `zalo-agent fleet ...` (src/commands/fleet.js)
 * is built on these.
 *
 *  - The port table (`fleet.json` in the config directory) gives each account a stable port. It is
 *    assigned once and never reshuffled, so adding an account never moves another one's port.
 *  - {@link classifyAccount} turns a daemon's health snapshot into one word, the one `fleet status` shows
 *    and `fleet restart --unhealthy` acts on.
 *  - {@link planBatches} orders a start-up: shuffled, in groups, so accounts that were set up together do
 *    not all log in together.
 *  - {@link generateFleetFiles} writes the systemd unit, env files with generated tokens, and a proxy.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./credentials.js";
import { endedBy } from "./kick-marker.js";
import { EXPIRY_FAIL_DAYS, EXPIRY_WARN_DAYS } from "./session-expiry.js";
import { withFileLock, writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import {
    BACKUP_TIMER_TEMPLATE,
    CHECK_TIMER_TEMPLATE,
    PURGE_TIMER_TEMPLATE,
    renderAccountEnv,
    accountPublicUrl,
    renderBackupService,
    renderCaddyfile,
    renderCheckService,
    renderCommonEnv,
    renderCredentialsDropin,
    renderHomeEnv,
    renderLogrotate,
    renderPolkitRule,
    renderPurgeService,
    renderStorageJson,
    renderUnit,
    renderZa,
} from "./fleet-templates.js";

export const DEFAULT_BASE_PORT = 3900;

/** The fleet's port table could not be read or used. Nothing was changed. */
export class FleetError extends Error {
    constructor(message) {
        super(message);
        this.name = "FleetError";
    }
}

/** @returns {string} */
export function fleetFile() {
    return join(CONFIG_DIR, "fleet.json");
}

/**
 * @returns {{ basePort: number, ports: Record<string, number> }}
 * @throws {FleetError} when the file exists but is not a usable table
 */
export function loadPortTable() {
    const file = fleetFile();
    if (!existsSync(file)) return { basePort: DEFAULT_BASE_PORT, ports: {} };
    let data;
    try {
        data = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
        throw new FleetError(
            `${file} exists but cannot be read (${e.message}). It was left untouched; fix or remove it.`,
        );
    }
    const ports = data?.ports;
    if (!ports || typeof ports !== "object" || Array.isArray(ports)) {
        throw new FleetError(`${file} has no "ports" table. It was left untouched; fix or remove it.`);
    }
    for (const [id, p] of Object.entries(ports)) {
        if (!Number.isInteger(p) || p < 1 || p > 65535) {
            throw new FleetError(
                `${file}: account ${id} has port ${JSON.stringify(p)}, which is not a port. It was left untouched.`,
            );
        }
    }
    return { basePort: Number.isInteger(data.basePort) ? data.basePort : DEFAULT_BASE_PORT, ports };
}

/**
 * Give every account in `ownIds` a port, keeping the ones it already has.
 *
 * A new account takes the lowest port at or above the base that no account holds, so a port freed by a
 * removed account is reused and an existing assignment never moves. The table is changed under a lock and
 * written atomically, as the registry is.
 *
 * @param {string[]} ownIds
 * @param {{ basePort?: number }} [options] - Only used while the table is still empty
 * @returns {{ basePort: number, ports: Record<string, number>, added: string[] }}
 */
export function assignPorts(ownIds, { basePort } = {}) {
    mkdirSync(CONFIG_DIR, { recursive: true });
    return withFileLock(`${fleetFile()}.lock`, () => {
        const table = loadPortTable();
        const hasAny = Object.keys(table.ports).length > 0;
        const base = !hasAny && Number.isInteger(basePort) ? basePort : table.basePort;
        if (base < 1 || base > 65535) throw new FleetError(`base port ${base} is not a port`);
        const taken = new Set(Object.values(table.ports));
        const added = [];
        for (const id of [...ownIds].sort()) {
            if (table.ports[id] !== undefined) continue;
            let p = base;
            while (taken.has(p)) p++;
            if (p > 65535) throw new FleetError("no free port left above the base port");
            table.ports[id] = p;
            taken.add(p);
            added.push(id);
        }
        if (added.length || !existsSync(fleetFile())) {
            writeFileAtomic(fleetFile(), JSON.stringify({ version: 1, basePort: base, ports: table.ports }, null, 2), {
                mode: 0o644,
            });
        }
        return { basePort: base, ports: table.ports, added };
    });
}

/**
 * Free the ports of removed accounts (the fleet controller's `DELETE /accounts/<ownId>`). Other ports never move.
 *
 * @param {string[]} ownIds
 * @returns {{released: string[]}}
 */
export function releasePorts(ownIds) {
    if (!existsSync(fleetFile())) return { released: [] };
    return withFileLock(`${fleetFile()}.lock`, () => {
        const table = loadPortTable();
        const released = ownIds.filter((id) => table.ports[id] !== undefined);
        for (const id of released) delete table.ports[id];
        if (released.length) {
            writeFileAtomic(
                fleetFile(),
                JSON.stringify({ version: 1, basePort: table.basePort, ports: table.ports }, null, 2),
                {
                    mode: 0o644,
                },
            );
        }
        return { released };
    });
}

/** The states `fleet status` reports, worst last. */
export const STATES = Object.freeze([
    "ok",
    "idle",
    "degraded",
    "starting",
    "maintenance",
    "relogin",
    "yielded",
    "kicked",
    "signed_out",
    "locked",
    "client_check_required",
    "down",
    "unresponsive",
    "stopped",
]);

/** The socket states a daemon reports that are neither up nor merely down: each says why the socket is not up. */
const HELD = new Set(["maintenance", "relogin", "kicked"]);

/**
 * One word for an account.
 *
 *  - `stopped`: no daemon runs for it
 *  - `kicked` with no daemon: it ended because another session took the account (its kick marker is there)
 *  - `signed_out` with no daemon: it ended with exit 4 because Zalo keeps refusing the saved login (its revoked marker
 *    is there, newer than any kick marker); the account is added again by QR
 *  - `locked` with no daemon: it ended because Zalo locked or restricted the Zalo account itself (its revoked marker
 *    says so, with Zalo's code); a person acts (with Zalo, then a new login)
 *  - `client_check_required`: a sign-in was refused while Zalo asks for a check only its own app can pass, whether its
 *    daemon still answers (it stays up and refuses requests, `CLIENT_CHECK_REQUIRED`) or ended (its marker says so)
 *  - `unresponsive`: a daemon runs (its lock is held) but does not answer on its loopback channel
 *  - `down`: it answers, and its Zalo socket has been down at least `downForSec`
 *  - `maintenance`: it answers, and it is waiting for Zalo to come back from maintenance (nothing to do)
 *  - `relogin`: it answers, and Zalo refused its session, so it is logging in again (transient)
 *  - `kicked`: it answers, and another session took the account, so it will not reconnect (see the log; restarting it
 *    would only evict the other session in turn); with a Zalo Bot it stays up for the bot alone (notice-only), never a
 *    fault to restart
 *  - `yielded`: it answers, and (on-demand) another session of the same login took the socket; it stays up and refuses
 *    requests until a person confirms `presence resume`
 *  - `signed_out`: it answers, and Zalo keeps refusing the saved login; it stays up and refuses requests until the
 *    account is added again by QR
 *  - `locked`: it answers, and Zalo locked or restricted the Zalo account itself (a login answered 210 or 212); it
 *    stays up and refuses requests (`ACCOUNT_LOCKED`) until a person acts
 *  - `idle`: it answers, and its socket is parked by on-demand presence (it wakes on demand): never `down`
 *  - `starting`: it answers, and its socket is not up yet (or has not been down long enough to count)
 *  - `degraded`: the socket is up but it has warnings (a webhook backlog, dead letters, open gaps)
 *  - `ok`
 *
 * @param {{ running: boolean, health: object|null, kicked?: object|null, revoked?: object|null }} a - `health` is
 *   null when the daemon did not answer; `kicked` and `revoked` are the account's kick and revoked-login markers, if any
 * @param {{ downForSec?: number }} [o]
 * @returns {"ok"|"idle"|"degraded"|"starting"|"maintenance"|"relogin"|"yielded"|"kicked"|"signed_out"|"locked"|
 *   "client_check_required"|"down"|"unresponsive"|"stopped"}
 */
export function classifyAccount({ running, health, kicked = null, revoked = null }, { downForSec = 180 } = {}) {
    if (!running) return endedBy(kicked, revoked) ?? "stopped";
    if (!health) return "unresponsive";
    const socket = health.socket ?? {};
    // The daemon says yielded / signed out in its socket state; its account state and presence block say it too.
    const held = [socket.state, health.accountState?.state, health.presence?.state];
    if (held.includes("yielded")) return "yielded";
    if (held.some((s) => s === "signed-out" || s === "signed_out")) return "signed_out";
    if (held.includes("locked")) return "locked";
    if (held.some((s) => s === "client-check-required" || s === "client_check_required"))
        return "client_check_required";
    if (HELD.has(socket.state)) return socket.state;
    if (socket.state === "idle") return "idle";
    if (socket.state === "down" && (socket.forSec ?? 0) >= downForSec) return "down";
    if (socket.state !== "up") return "starting";
    return health.warnings?.length ? "degraded" : "ok";
}

/** The states `fleet status --check` passes: the account serves, or wakes on demand. */
export const CHECK_PASSES = Object.freeze(["ok", "idle", "degraded"]);

/** What a person does about each state `fleet status --check` fails, one line each. */
export const STATE_ADVICE = Object.freeze({
    starting: "its socket is not up yet; if this stays, read the daemon log",
    maintenance: "Zalo is in maintenance; the daemon reconnects by itself when it ends",
    relogin: "Zalo refused the session and the daemon is logging in again; if this stays, read the daemon log",
    yielded:
        "another session of this login took the account; close it, then confirm `zalo-agent presence resume --yes` " +
        "(requests are refused until then; a restart does not help)",
    kicked:
        "another session took the account and the daemon will not reconnect (with a Zalo Bot it stays up for the bot " +
        "alone); close the other session, then start it again (`fleet restart <account>` when it still runs)",
    signed_out:
        "Zalo keeps refusing the saved login (another browser or device took the web login); add the account again by " +
        "QR (requests are refused until then; a restart does not help)",
    locked:
        "Zalo locked or restricted this Zalo account (its login answered 210 or 212); its owner contacts Zalo support, " +
        "then adds the account again by QR (requests are refused until then; a restart does not help)",
    client_check_required:
        "Zalo refused a sign-in while it asks for a check only its own app can pass, which may be the reason. The saved " +
        "login and device are kept. Look for a newer zalo-agent-cli, then try once more with a take-back (`fleet " +
        "restart <account> --take-back`, or ZALO_TAKE_BACK=1); if another browser signed in to this account instead, " +
        "add it again by QR. Requests are refused until then",
    down: "its Zalo socket has been down for a while; `fleet restart --unhealthy` restarts it",
    unresponsive: "the daemon holds its lock but does not answer; `fleet restart --unhealthy` restarts it",
    stopped: "no daemon runs for it; `fleet start` starts it",
});

/**
 * The command that renews an account's login on a fleet host: a QR login as the service user (it keeps the device
 * id, so the offline queue survives), then a restart of its daemon. A CRM uses the fleet controller's QR add instead.
 *
 * @param {string} accountId
 * @returns {string}
 */
export function fleetReloginCommand(accountId) {
    return `za --account ${accountId} login, then za fleet restart ${accountId} (or the fleet controller's QR add)`;
}

/**
 * What an account's saved session says to `fleet status --check`: `fail` at {@link EXPIRY_FAIL_DAYS} days left or
 * once ended, `warn` at {@link EXPIRY_WARN_DAYS}, else null; with the line to print.
 *
 * @param {{ accountId: string, session?: {expiresAt: string, daysLeft: number, expired: boolean}|null }} row
 * @returns {{ level: "fail"|"warn", line: string }|null}
 */
export function sessionCheck(row) {
    const s = row.session;
    if (!s?.expiresAt) return null;
    const date = s.expiresAt.slice(0, 10);
    // An open renewal link (src/core/session-renew.js) is the easier way: its link went out in session_expiring.
    const how = s.renewal?.open
        ? `open the renewal link sent in session_expiring (or: za --account ${row.accountId} session renew)`
        : fleetReloginCommand(row.accountId);
    if (s.expired) {
        return { level: "fail", line: `${row.accountId}: session ended on ${date} - log in again now: ${how}` };
    }
    if (s.daysLeft > EXPIRY_WARN_DAYS) return null;
    return {
        level: s.daysLeft <= EXPIRY_FAIL_DAYS ? "fail" : "warn",
        line: `${row.accountId}: session ends ${date} (${s.daysLeft} day(s) left) - log in again by ${date}: ${how}`,
    };
}

/**
 * The lines `fleet status --check` prints for the accounts that fail it: one per account and cause, its state and
 * what to do. A saved session with {@link EXPIRY_FAIL_DAYS} days or fewer left (or ended) fails too.
 *
 * @param {Array<{ accountId: string, state: string, session?: object|null }>} rows
 * @returns {string[]}
 */
export function checkFailures(rows) {
    const out = [];
    for (const r of rows) {
        if (!CHECK_PASSES.includes(r.state)) {
            out.push(`${r.accountId}: ${r.state}${STATE_ADVICE[r.state] ? ` - ${STATE_ADVICE[r.state]}` : ""}`);
        }
        const s = sessionCheck(r);
        if (s?.level === "fail") out.push(s.line);
    }
    return out;
}

/**
 * The lines `fleet status --check` prints without failing: a saved session that ends within
 * {@link EXPIRY_WARN_DAYS} days but more than {@link EXPIRY_FAIL_DAYS}.
 *
 * @param {Array<{ accountId: string, session?: object|null }>} rows
 * @returns {string[]}
 */
export function checkWarnings(rows) {
    return rows
        .map(sessionCheck)
        .filter((s) => s?.level === "warn")
        .map((s) => s.line);
}

/** True for the states a restart can help: the account is not serving. */
export const needsRestart = (state) => state === "down" || state === "unresponsive";

/**
 * Split accounts into start-up batches: shuffled first, so accounts set up together do not log in together.
 *
 * @template T
 * @param {T[]} items
 * @param {{ size?: number, random?: () => number }} [o]
 * @returns {T[][]}
 */
export function planBatches(items, { size = 5, random = Math.random } = {}) {
    const n = Math.max(1, Math.floor(size) || 1);
    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const batches = [];
    for (let i = 0; i < shuffled.length; i += n) batches.push(shuffled.slice(i, i + n));
    return batches;
}

/** @param {number|null|undefined} sec */
function age(sec) {
    if (sec === null || sec === undefined) return "-";
    if (sec < 90) return `${sec}s`;
    if (sec < 5400) return `${Math.round(sec / 60)}m`;
    if (sec < 172800) return `${(sec / 3600).toFixed(1)}h`;
    return `${Math.round(sec / 86400)}d`;
}

/**
 * The LOGIN ENDS cell: the days the saved login has left, `!` from {@link EXPIRY_WARN_DAYS} days, `ended` once over;
 * `renewing` while its daemon has a renewal link open (src/core/session-renew.js).
 *
 * @param {{daysLeft: number, expired: boolean, renewal?: {open: boolean}|null}|null|undefined} session
 * @returns {string}
 */
function sessionCell(session) {
    if (!session) return "-";
    const renewing = session.renewal?.open ? " renewing" : "";
    if (session.expired) return `ended${renewing}`;
    return `${session.daysLeft}d${session.daysLeft <= EXPIRY_WARN_DAYS ? "!" : ""}${renewing}`;
}

/**
 * The table `fleet status` prints, one row per account.
 *
 * @param {Array<{ accountId: string, name?: string, port?: number|null, state: string, daemon: {running: boolean, pid: number|null}, health: object|null, session?: object|null }>} rows
 * @returns {string[]} Lines
 */
export function renderStatusTable(rows) {
    const header = [
        "ACCOUNT",
        "NAME",
        "PORT",
        "STATE",
        "PID",
        "SOCKET",
        "LAST EVENT",
        "WEBHOOK",
        "GAPS",
        "MEM",
        "LOGIN ENDS",
    ];
    const body = rows.map((r) => {
        const h = r.health;
        const w = h?.webhook;
        return [
            r.accountId,
            (r.name || "").slice(0, 20),
            r.port ?? "-",
            r.state,
            r.daemon.running ? (r.daemon.pid ?? "?") : "-",
            h ? `${h.socket.state} ${age(h.socket.forSec)}` : "-",
            h ? age(h.events.lastEventAgeSec) : "-",
            w ? `${w.pending}q ${w.dead}d` : h ? "off" : "-",
            h ? h.coverage.pendingGaps : "-",
            h ? `${Math.round(h.process.rssBytes / 1048576)}M` : "-",
            sessionCell(r.session),
        ].map(String);
    });
    const widths = header.map((c, i) => Math.max(c.length, ...body.map((r) => r[i].length)));
    const line = (cells) =>
        cells
            .map((c, i) => c.padEnd(widths[i]))
            .join("  ")
            .trimEnd();
    return [line(header), ...body.map(line)];
}

/**
 * Write the files that supervise a fleet: the systemd unit and its credential drop-in, the maintenance units
 * (purge, health check, backup) and their timers, the env files (with a generated bearer token per account),
 * the home `.env` and `storage.json`, the polkit rule, the `za` wrapper, a logrotate rule, the port table and,
 * with a domain, a Caddyfile. An existing file is never overwritten unless `force`; an existing account env
 * file keeps its token even then unless `rotateTokens`.
 *
 * @param {object} args
 * @param {string} args.outDir
 * @param {Array<{ ownId: string, port: number }>} args.accounts
 * @param {{ user?: string, home?: string, bin?: string, etcDir?: string, dataDir?: string, mediaDir?: string,
 *   backupDir?: string }} [args.paths]
 * @param {string|null} [args.domain] - Also write a Caddyfile for this hostname, and each account's public URL
 * @param {"passphrase"|"systemd-creds"|"kms"|"none"} [args.provider] - The key provider to wire (passphrase)
 * @param {boolean} [args.force]
 * @param {boolean} [args.rotateTokens]
 * @param {() => string} [args.makeToken]
 * @returns {{ written: string[], kept: string[] }} Paths relative to outDir. Tokens are never returned.
 */
export function generateFleetFiles({
    outDir,
    accounts,
    paths = {},
    domain = null,
    provider = "passphrase",
    force = false,
    rotateTokens = false,
    makeToken = () => randomBytes(32).toString("hex"),
}) {
    const written = [];
    const kept = [];
    const put = (rel, text, { secret = false, overwrite = force, mode } = {}) => {
        const file = join(outDir, rel);
        if (existsSync(file) && !overwrite) {
            kept.push(rel);
            return false;
        }
        writeFileAtomic(file, text, { mode: mode ?? (secret ? 0o600 : 0o644) });
        written.push(rel);
        return true;
    };
    const o = { ...paths, provider };

    put("zalo-mcp@.service", renderUnit(o));
    if (provider === "passphrase") put("credentials.conf", renderCredentialsDropin(o));
    put("zalo-mcp-purge.service", renderPurgeService(o));
    put("zalo-mcp-purge.timer", PURGE_TIMER_TEMPLATE);
    put("zalo-fleet-check.service", renderCheckService(o));
    put("zalo-fleet-check.timer", CHECK_TIMER_TEMPLATE);
    put("zalo-backup.service", renderBackupService(o));
    put("zalo-backup.timer", BACKUP_TIMER_TEMPLATE);
    put("zalo-fleet-polkit.rules", renderPolkitRule(o));
    put("za", renderZa(o), { mode: 0o755 });
    put("zalo-policy-audit.logrotate", renderLogrotate(o));
    put("common.env", renderCommonEnv({ proxied: Boolean(domain) }), { secret: true });
    put("home.env", renderHomeEnv(o), { secret: true });
    const storage = renderStorageJson(provider);
    if (storage) put("storage.json", storage);
    for (const { ownId, port } of accounts) {
        const rel = join("accounts", `${ownId}.env`);
        const file = join(outDir, rel);
        // Never replace a token that is already in use just because the file is being regenerated.
        if (existsSync(file) && !rotateTokens) {
            kept.push(rel);
            continue;
        }
        const publicUrl = domain ? accountPublicUrl(domain, ownId) : null;
        put(rel, renderAccountEnv({ ownId, port, token: makeToken(), publicUrl, etcDir: paths.etcDir }), {
            secret: true,
            overwrite: true,
        });
    }
    put("ports.json", JSON.stringify(Object.fromEntries(accounts.map((a) => [a.ownId, a.port])), null, 2) + "\n", {
        overwrite: true,
    });
    if (domain) put("Caddyfile", renderCaddyfile({ domain, accounts }));
    return { written, kept };
}
