/**
 * An account stopped on purpose stays stopped until it is started on purpose.
 *
 * The fleet controller's `POST /accounts/<ownId>/stop` and `fleet stop` write `stopped.json` in the account's folder;
 * an explicit start (`POST .../start|restart`, `fleet start|restart`, a QR add that starts the account) removes it.
 * While it is there nothing starts the account on its own:
 *
 * - the controller's `bots/wake` answers 409 BOT_IDLE `{reason: "stopped"}` (the edge keeps the event);
 * - the lease reconciler (./fleet-lease.js) does not start it, though this engine holds its lease;
 * - a daemon systemd starts (a reboot, `Restart=always`, a hand-run `systemctl start`) exits at once with
 *   {@link EXIT_CODE}.STOP_HELD, which the unit neither restarts nor counts as a failure.
 *
 * On disk, so it outlives the controller, the daemon and the machine. Ids and a time only.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import { EXIT_CODE } from "./exit-codes.js";

/** The hold's file name in the account's folder. */
export const STOP_HOLD_FILE = "stopped.json";

/**
 * @param {string} accountDir
 * @returns {string}
 */
export function stopHoldFile(accountDir) {
    return join(accountDir, STOP_HOLD_FILE);
}

/**
 * Hold the account stopped.
 *
 * @param {string} accountDir
 * @param {{via: string, at?: number}} hold - `via`: what stopped it (`admin-api`, `fleet-stop`)
 * @returns {{at: number, via: string}}
 * @throws when the hold cannot be written (the caller says the stop does not hold)
 */
export function writeStopHold(accountDir, { via, at = Date.now() }) {
    const hold = { at: Number(at), via: String(via) };
    writeFileAtomic(stopHoldFile(accountDir), JSON.stringify(hold), { mode: 0o600 });
    return hold;
}

/**
 * The hold, or null when the account is not held stopped. A file that cannot be parsed still holds: it was written
 * by a stop, and only a start removes it.
 *
 * @param {string} accountDir
 * @returns {{at: number|null, via: string|null}|null}
 */
export function readStopHold(accountDir) {
    let text;
    try {
        text = readFileSync(stopHoldFile(accountDir), "utf8");
    } catch (e) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
        return { at: null, via: null };
    }
    try {
        const h = JSON.parse(text);
        return {
            at: Number.isFinite(Number(h?.at)) ? Number(h.at) : null,
            via: typeof h?.via === "string" ? h.via : null,
        };
    } catch {
        return { at: null, via: null };
    }
}

/**
 * Release the hold (an explicit start). True when there was one.
 *
 * @param {string} accountDir
 * @returns {boolean}
 */
export function clearStopHold(accountDir) {
    if (!readStopHold(accountDir)) return false;
    rmSync(stopHoldFile(accountDir), { force: true });
    return true;
}

/**
 * Whether this process was started by systemd (a service manager sets `INVOCATION_ID` for every unit it runs).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function startedBySystemd(env = process.env) {
    return Boolean(String(env.INVOCATION_ID ?? "").trim());
}

/**
 * A daemon's (`mcp start`, `listen`) first look at its account: started by systemd while the account is held stopped,
 * it says so and exits with {@link EXIT_CODE}.STOP_HELD before it takes the lock or logs in. Started any other way
 * (the fleet controller's spawn, a person at a shell) it runs: those starts are explicit, and the controller's and
 * `fleet start`'s release the hold first.
 *
 * @param {object} o
 * @param {string} o.ownId
 * @param {string} o.accountDir
 * @param {(line: string) => void} o.log
 * @param {(code: number) => void} [o.exit]
 * @param {NodeJS.ProcessEnv} [o.env]
 * @returns {boolean} true when it exited (or would have, with a test's `exit`)
 */
export function exitIfStopHeld({ ownId, accountDir, log, exit = (code) => process.exit(code), env = process.env }) {
    if (!startedBySystemd(env)) return false;
    const hold = readStopHold(accountDir);
    if (!hold) return false;
    const since = hold.at ? ` since ${new Date(hold.at).toISOString()}` : "";
    log(
        `Account ${ownId} was stopped on purpose${since}: not started (exit ${EXIT_CODE.STOP_HELD}). ` +
            `Start it with the fleet controller's start, or \`fleet start ${ownId}\`.`,
    );
    exit(EXIT_CODE.STOP_HELD);
    return true;
}
