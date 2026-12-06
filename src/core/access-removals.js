/**
 * The automatic clean-up of an account's connections, and the record of what it removed.
 *
 * Fixed product behavior, no setting: a connected app (an OAuth grant) not used for {@link UNUSED_GRANT_DAYS} days is
 * revoked; a client the app registered (RFC 7591) that is left with no live grant and was not used for as long is
 * removed (clients made through the access API never are); a named API key not used for {@link UNUSED_API_KEY_DAYS}
 * days is revoked, unless it was made with `keep`. Signing in again with the same app replaces its earlier grant for
 * the same agent. A daemon sweeps once shortly after it starts and then daily (src/mcp/mcp-http-transport.js).
 *
 * Every removal is one line in the policy audit log (ids only) and one entry in `<accountDir>/access-removals.json`
 * (0600), which the access API serves (`GET /access/<ownId>/removals` and the summary's `removals`) so a console can
 * say what was removed and why. Entries older than {@link REMOVALS_KEPT_DAYS} days are dropped.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import { audit } from "./policy-store.js";

/** A grant (and a registered client) unused this many days is removed. */
export const UNUSED_GRANT_DAYS = 30;
/** A named API key unused this many days is revoked. */
export const UNUSED_API_KEY_DAYS = 90;
/** Use is written down at most this often per grant, client or key (no write per call). */
export const LAST_USED_WRITE_EVERY_MS = 3600_000;
/** How long a removal stays listed. */
export const REMOVALS_KEPT_DAYS = 90;
/** The most removals kept. */
const REMOVALS_MAX = 500;
/** The file in the account folder. */
export const ACCESS_REMOVALS_FILE = "access-removals.json";

export const DAY_MS = 86_400_000;

/** The audit action code of each removal. */
const AUDIT_OP = Object.freeze({
    "grant:unused": "oauth.grant.autoRevoke",
    "grant:expired": "oauth.grant.autoRevoke",
    "grant:replaced": "oauth.grant.replaced",
    "client:unused": "oauth.client.autoRemove",
    "apiKey:unused": "apiKey.autoRevoke",
});

function readRemovals(accountDir) {
    try {
        const doc = JSON.parse(readFileSync(join(accountDir, ACCESS_REMOVALS_FILE), "utf8"));
        return Array.isArray(doc?.removals) ? doc.removals : [];
    } catch {
        return [];
    }
}

/**
 * Write removals down: each is audited (ids only) and added to the account's list.
 *
 * @param {string|null} accountDir
 * @param {Array<{kind: "grant"|"client"|"apiKey", id: string, reason: "unused"|"expired"|"replaced",
 *   clientId?: string|null, name?: string|null, agent?: string|null, lastUsedAt?: string|null}>} removed
 * @param {{now?: number}} [opts]
 * @returns {number} how many were written
 */
export function recordRemovals(accountDir, removed, { now = Date.now() } = {}) {
    if (!accountDir || !Array.isArray(removed) || !removed.length) return 0;
    const at = new Date(now).toISOString();
    const ownId = basename(accountDir);
    for (const r of removed) {
        audit({
            actor: "engine cleanup",
            target: `account:${ownId}`,
            op: AUDIT_OP[`${r.kind}:${r.reason}`] ?? `${r.kind}.autoRemove`,
            id: r.id,
            ...(r.kind === "grant" && r.clientId ? { clientId: r.clientId } : {}),
            result: "applied",
        });
    }
    const cutoff = now - REMOVALS_KEPT_DAYS * DAY_MS;
    const list = [
        ...readRemovals(accountDir).filter((e) => Date.parse(e?.at ?? 0) >= cutoff),
        ...removed.map((r) => ({
            at,
            kind: r.kind,
            id: r.id,
            reason: r.reason,
            clientId: r.clientId ?? null,
            name: r.name ?? null,
            agent: r.agent ?? null,
            lastUsedAt: r.lastUsedAt ?? null,
        })),
    ].slice(-REMOVALS_MAX);
    try {
        writeFileAtomic(join(accountDir, ACCESS_REMOVALS_FILE), JSON.stringify({ v: 1, removals: list }), {
            mode: 0o600,
        });
    } catch (e) {
        console.error(`[access] the removals list could not be written: ${e.message}`);
    }
    return removed.length;
}

/**
 * What the automatic clean-up removed lately, newest first.
 *
 * @param {string} accountDir
 * @param {{now?: number}} [opts]
 * @returns {Array<{at: string, kind: string, id: string, reason: string, clientId: string|null, name: string|null,
 *   agent: string|null, lastUsedAt: string|null}>}
 */
export function listRemovals(accountDir, { now = Date.now() } = {}) {
    const cutoff = now - REMOVALS_KEPT_DAYS * DAY_MS;
    return readRemovals(accountDir)
        .filter((e) => Date.parse(e?.at ?? 0) >= cutoff)
        .reverse();
}

/**
 * Start the account's clean-up: once shortly after start, then daily. The timers never keep the process up.
 *
 * @param {object} opts
 * @param {string} opts.accountDir
 * @param {Array<() => Array<object>>} opts.sweeps - each removes what is due and returns what it removed
 * @param {number} [opts.firstAfterMs=60000]
 * @param {number} [opts.everyMs=86400000]
 * @param {() => number} [opts.now]
 * @returns {{run: () => number, stop: () => void}}
 */
export function startAccessCleanup({
    accountDir,
    sweeps,
    firstAfterMs = 60_000,
    everyMs = DAY_MS,
    now = () => Date.now(),
}) {
    const run = () => {
        const removed = [];
        for (const sweep of sweeps) {
            try {
                removed.push(...(sweep() ?? []));
            } catch (e) {
                console.error(`[access] a clean-up step failed: ${e.message}`);
            }
        }
        if (removed.length) console.error(`[access] removed ${removed.length} unused connection(s) or key(s)`);
        return recordRemovals(accountDir, removed, { now: now() });
    };
    let every = null;
    const first = setTimeout(() => {
        run();
        every = setInterval(run, everyMs);
        every.unref?.();
    }, firstAfterMs);
    first.unref?.();
    return {
        run,
        stop: () => {
            clearTimeout(first);
            if (every) clearInterval(every);
        },
    };
}
