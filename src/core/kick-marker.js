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
 *
 * The same file, with `via` {@link LOCKED_VIA} and Zalo's `code`, says that Zalo locked or restricted the Zalo account
 * itself (its login answer 210: the account is locked, or 212: its identity is not valid; src/zalo/errors.js
 * `invalid-account`): the daemon is `locked`, held off Zalo until a person acts, and a new login (a QR add) clears it.
 *
 * With `via` {@link CLIENT_CHECK_VIA} it says that a sign-in was refused while Zalo asks for a check only its own app can
 * pass (src/zalo/client-check.js): the daemon is `client_check_required`, held off Zalo until a take-back or a new login.
 */

import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";

const REVOKED_FILE = "revoked.json";

/** The revoked marker's `via` when Zalo locked or restricted the account itself, not a refused saved login. */
export const LOCKED_VIA = "account-locked";

/** The revoked marker's `via` when the sign-in was refused while Zalo asks for a check this client cannot pass. */
export const CLIENT_CHECK_VIA = "client-check";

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
 * Record that Zalo locked or restricted the Zalo account itself (its login answer 210 or 212): the account is held
 * `locked` until a person acts (a new login clears it, as it clears a refused one). Best effort, like the kick.
 * @param {string} file - the revoked marker's path ({@link revokedFile})
 * @param {{ code?: number|null, at?: number }} [o] - `code`: Zalo's code (210, 212)
 * @returns {boolean} whether it was written
 */
export function writeLockedMarker(file, { code = null, at = Date.now() } = {}) {
    try {
        writeFileAtomic(file, JSON.stringify({ at, via: LOCKED_VIA, code: Number.isInteger(code) ? code : null }), {
            mode: 0o600,
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Record that a sign-in was refused while Zalo asks for a check only its own app can pass. Best effort, like the kick.
 * @param {string} file - the revoked marker's path ({@link revokedFile})
 * @param {{ code?: number|null, at?: number }} [o] - `code`: Zalo's code, when it gave one
 * @returns {boolean} whether it was written
 */
export function writeClientCheckMarker(file, { code = null, at = Date.now() } = {}) {
    try {
        writeFileAtomic(
            file,
            JSON.stringify({ at, via: CLIENT_CHECK_VIA, code: Number.isInteger(code) ? code : null }),
            {
                mode: 0o600,
            },
        );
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
 * How a daemon that no longer runs ended, from the markers it left: `kicked`, `signed_out` (a refused login), `locked`
 * (Zalo locked or restricted the account: the revoked marker with `via` {@link LOCKED_VIA}), `client_check_required`
 * (the same marker with `via` {@link CLIENT_CHECK_VIA}), or null (an ordinary stop). When both are there the later one
 * wins: a kicked account started again whose saved login is then refused needs a QR login, not a take-back.
 * @param {{at?: number}|null} kicked
 * @param {{at?: number, via?: string}|null} revoked
 * @returns {"kicked"|"signed_out"|"locked"|"client_check_required"|null}
 */
export function endedBy(kicked, revoked) {
    const refused =
        { [LOCKED_VIA]: "locked", [CLIENT_CHECK_VIA]: "client_check_required" }[revoked?.via] ?? "signed_out";
    if (kicked && revoked) return (revoked.at ?? 0) > (kicked.at ?? 0) ? refused : "kicked";
    if (kicked) return "kicked";
    if (revoked) return refused;
    return null;
}

/** Set to 1 to take a kicked, signed-out or locked account back at the daemon's start (the fleet controller does it). */
export const TAKE_BACK_ENV = "ZALO_TAKE_BACK";

/**
 * Whether a daemon starting now stays off Zalo (owner, 2026-12-09): the account was taken by another session (kicked
 * or yielded: the kick marker) or Zalo refused its saved login (the revoked marker) when its daemon last ran, and
 * nobody took it back since. A start after a rebuild, a crash or a reboot then comes up with no Zalo connection, its
 * Zalo Bots answering with a notice, until an explicit take-back: `ZALO_TAKE_BACK=1` (the fleet controller's start or
 * restart of such an account, `fleet start|restart --take-back`), a login or a QR add (which clear the markers). Zalo
 * locking or restricting the account itself (`locked`) holds it the same way.
 *
 * @param {string} accountDir
 * @param {{env?: NodeJS.ProcessEnv}} [o]
 * @returns {{state: "kicked"|"signed_out"|"locked"|"client_check_required", at: number|null, code?: number|null}|null}
 *   `code`: Zalo's code, for `locked` and `client_check_required`
 */
export function heldAtStart(accountDir, { env = process.env } = {}) {
    const state = endedByMarker(accountDir);
    if (!state) return null;
    if (/^(1|true|yes)$/i.test(String(env[TAKE_BACK_ENV] ?? "").trim())) return null;
    const marker =
        state === "kicked" ? readKickMarker(kickFile(accountDir)) : readRevokedMarker(revokedFile(accountDir));
    const at = Number(marker?.at) > 0 ? Number(marker.at) : null;
    if (state === "locked" || state === "client_check_required")
        return { state, at, code: Number.isInteger(marker?.code) ? marker.code : null };
    return { state, at };
}

/**
 * Whether a take-back brings this account back: it was kicked, or its sign-in was refused by Zalo's check, which a new
 * version may handle. A refused login or a locked account needs a new login instead.
 * @param {string} accountDir
 * @returns {boolean}
 */
export function canTakeBack(accountDir) {
    return readKickMarker(kickFile(accountDir)) !== null || endedByMarker(accountDir) === "client_check_required";
}

/**
 * {@link endedBy} for an account folder.
 * @param {string} accountDir
 * @returns {"kicked"|"signed_out"|"locked"|"client_check_required"|null}
 */
export function endedByMarker(accountDir) {
    return endedBy(readKickMarker(kickFile(accountDir)), readRevokedMarker(revokedFile(accountDir)));
}
