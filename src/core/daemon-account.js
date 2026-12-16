import { InvalidArgumentError } from "commander";
import { getActive, getAccount } from "./accounts.js";
import { getAccountDir, loadCredentials } from "./credentials.js";
import { loginWithCredentials, clearSession } from "./zalo-client.js";
import { assertLeaseHeld } from "./fleet-lease.js";
import { classifyServerError, errorCodeOf } from "../zalo/errors.js";

/**
 * Zalo's codes for a saved login it no longer accepts, as `src/zalo/logout.js` reads them: 600 (another session took
 * it) and 102 ("the session key was improperly submitted or has reached its timeout").
 */
const START_REFUSED_CODES = new Set([600, 102]);

/**
 * Whether a daemon's start-up login failed because Zalo refused the saved login (only a new QR login fixes it), as
 * opposed to anything else (Zalo not answering, a network error, the fleet lease, missing credentials): a refused one
 * is the user's issue, and the daemon stays up signed out instead of exiting and being restarted in a loop.
 * @param {unknown} e - the error `loginDaemonAccount` threw
 * @returns {boolean}
 */
export function isStartLoginRefused(e) {
    if (START_REFUSED_CODES.has(errorCodeOf(e))) return true;
    return /session key|zpw_sek/i.test(String(e?.message ?? ""));
}

/**
 * Zalo's code when a login failed because Zalo locked or restricted the Zalo account itself, else null: its login
 * answer 210 (the account is locked) or 212 (its identity is not valid), the codes src/zalo/errors.js names
 * `invalid-account`.
 * Logging in again does not help; a person acts (with Zalo, then a new login). The daemon stays up `locked`.
 * @param {unknown} e - the error a login threw
 * @returns {number|null}
 */
export function accountLockedCode(e) {
    const code = errorCodeOf(e);
    return classifyServerError(code).kind === "invalid-account" ? code : null;
}

/** Validate a full numeric account ID without number coercion, names, or prefix matching. */
export function parseAccountId(value) {
    if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
        throw new InvalidArgumentError("--account requires a full numeric account ID, not a name or partial ID");
    }
    return value;
}

/**
 * Snapshot one daemon's account at startup without changing the shared registry.
 * Even an implicit active-account selection stays pinned for this process.
 * @param {string} [id] - exact registered account ID, never a display name
 * @param {object} [deps] - offline-test collaborators
 * @returns {Readonly<object>} frozen account identity and proxy configuration
 */
export function selectDaemonAccount(id, { active = getActive, lookup = getAccount } = {}) {
    const selected = id === undefined ? active() : lookup(parseAccountId(id));
    if (!selected) {
        throw new Error(
            id === undefined
                ? "No active account. Please login first. You can also pass --account <ID>."
                : "Account ID is not registered. Use `zalo-agent account list` to find the full ID.",
        );
    }
    const ownId = parseAccountId(selected.ownId);
    if (id !== undefined && ownId !== id) throw new Error("Account lookup returned a different ID; refusing to start");
    return Object.freeze({ ...selected, ownId });
}

/**
 * Authenticate only the daemon's pinned account, including after a disconnect.
 * Never consult the active registry or retain a session for a different user.
 * The caller must hold this account's daemon lock before invoking this function. In leased mode
 * (src/core/fleet-lease.js) it refuses (LEASE_NOT_HELD / LEASE_FENCED) unless this engine holds the account's lease.
 * @param {object} account - selectDaemonAccount() snapshot
 * @param {object} [deps] - offline-test collaborators
 * @returns {Promise<object>} authenticated API/ownId result
 */
export async function loginDaemonAccount(
    account,
    {
        read = loadCredentials,
        login = loginWithCredentials,
        reset = clearSession,
        lease = (ownId) => assertLeaseHeld(ownId, { accountDir: getAccountDir(ownId) }),
    } = {},
) {
    const id = parseAccountId(account.ownId);
    reset();
    lease(id);
    const credentials = read(id);
    if (!credentials) throw new Error("No saved credentials for the pinned account. Log in to that account first.");
    try {
        const session = await login(credentials, account.proxy || null, { leaseOwnId: id });
        if (String(session?.ownId || "") !== id) {
            throw new Error("Authenticated account does not match the pinned ID; refusing to attach its listener");
        }
        return session;
    } catch (e) {
        reset();
        throw e;
    }
}
