/**
 * What is left behind when another session takes the account.
 *
 * A kicked daemon exits at once (exit code 3) and never reconnects, so the `kicked` state its health reported was
 * gone with it: `fleet status` showed `stopped`, and nothing said that a kick, not an operator, ended it. The socket
 * host writes this marker as the daemon ends on a kick and removes it on the next connect; `fleet status` reads it.
 *
 * Its twin `revoked.json` is left by a daemon that ends with exit 4 (`SESSION_REVOKED`: Zalo keeps refusing the saved
 * login and the daemon was told to exit rather than stay up signed out). Without it the controller saw only a stopped
 * daemon and the "add the account again by QR" was lost; with it the stopped daemon is `signed_out`. Ids and a time
 * only. Whatever clears the kick marker (a login, a QR add, a renewal, a connect) clears this one too.
 */

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";

const REVOKED_FILE = "revoked.json";

/**
 * The marker's path for one account.
 * @param {string} accountDir
 * @returns {string}
 */
export function kickFile(accountDir) {
    return join(accountDir, "kicked.json");
}

/**
 * Record a kick. Best effort: a daemon on its way out must not fail on this.
 * @param {string} file
 * @param {{ via: string, reason?: unknown, at?: number }} kick
 * @returns {boolean} whether it was written
 */
export function writeKickMarker(file, { via, reason = null, at = Date.now() }) {
    try {
        writeFileAtomic(file, JSON.stringify({ at, via, reason: reason ?? null }), { mode: 0o600 });
        return true;
    } catch {
        return false;
    }
}

/**
 * The recorded kick, or null when there is none (or it cannot be read).
 * @param {string} file
 * @returns {{ at: number, via: string, reason: unknown }|null}
 */
export function readKickMarker(file) {
    try {
        const k = JSON.parse(readFileSync(file, "utf8"));
        return k && typeof k === "object" && typeof k.via === "string" ? k : null;
    } catch {
        return null;
    }
}

/**
 * Forget a kick, and a refused login with it (the revoked marker beside it): the account is signed in again.
 * @param {string} file
 */
export function clearKickMarker(file) {
    for (const f of [file, join(dirname(file), REVOKED_FILE)]) {
        try {
            rmSync(f, { force: true });
        } catch {
            /* nothing to forget, or not ours to remove */
        }
    }
}

/**
 * The revoked-login marker's path for one account.
 * @param {string} accountDir
 * @returns {string}
 */
export function revokedFile(accountDir) {
    return join(accountDir, REVOKED_FILE);
}

/**
 * Record that the daemon ended because Zalo keeps refusing the saved login (exit 4). Best effort, like the kick.
 * @param {string} file
 * @param {{ at?: number }} [o]
 * @returns {boolean} whether it was written
 */
export function writeRevokedMarker(file, { at = Date.now() } = {}) {
    try {
        writeFileAtomic(file, JSON.stringify({ at, via: "session-revoked" }), { mode: 0o600 });
        return true;
    } catch {
        return false;
    }
}

/**
 * The recorded refused login, or null.
 * @param {string} file
 * @returns {{ at: number, via: string }|null}
 */
export function readRevokedMarker(file) {
    return readKickMarker(file);
}

/**
 * How a daemon that no longer runs ended, from the markers it left: `kicked`, `signed_out` (a refused login), or null
 * (an ordinary stop). When both are there the later one wins: a kicked account started again whose saved login is then
 * refused needs a QR login, not a take-back.
 * @param {{at?: number}|null} kicked
 * @param {{at?: number}|null} revoked
 * @returns {"kicked"|"signed_out"|null}
 */
export function endedBy(kicked, revoked) {
    if (kicked && revoked) return (revoked.at ?? 0) > (kicked.at ?? 0) ? "signed_out" : "kicked";
    if (kicked) return "kicked";
    if (revoked) return "signed_out";
    return null;
}

/**
 * {@link endedBy} for an account folder.
 * @param {string} accountDir
 * @returns {"kicked"|"signed_out"|null}
 */
export function endedByMarker(accountDir) {
    return endedBy(readKickMarker(kickFile(accountDir)), readRevokedMarker(revokedFile(accountDir)));
}
