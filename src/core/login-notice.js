/**
 * `login_notice`: something about the account's sign-in that its owner should know, while the session goes on as it is.
 *
 *   CLIENT_CHECK_ENFORCED    Zalo's server turned on a check at sign-in that only its own app can pass
 *                            (src/zalo/client-check.js). Everything goes on as before; a new sign-in may be refused.
 *   CLIENT_CHECK_CHANGED     another setting of that check changed, or came or went; nothing to do. Both carry
 *                            `changes`: `[{setting, from, to}]`
 *   DEVICE_REMOVED           this device is no longer on the account's list of trusted devices
 *   PRIMARY_DEVICE_CHANGED   the list names another phone than the one this device was linked to
 *
 * Each is sent once, to the places a daemon's other system events go (the log, the webhook, `listen`'s output and
 * JSONL, the MCP live buffer), and stays a warning in the daemon's health while it is true. Nothing here signs out,
 * signs in or changes what is saved. Events carry ids only, never a name:
 * `{event: "login_notice", accountId, code, text, at}`.
 *
 * `listen` and `mcp start` both build one (AGENTS.md section 13).
 */
import { clientCheckStoreFor, watchClientCheck } from "./client-check.js";

/** The codes, and what each one says. */
export const LOGIN_NOTICES = Object.freeze({
    CLIENT_CHECK_ENFORCED:
        "Zalo has turned on a check at sign-in that only its own app can pass. This session keeps working and sign-in " +
        "goes on as before, but a new sign-in may be refused: do not log out without need",
    CLIENT_CHECK_CHANGED:
        "Zalo changed its settings of the sign-in check that only its own app can pass; nothing to do",
    DEVICE_REMOVED:
        "this device was removed from the account's trusted devices (on the phone). The session goes on until Zalo ends " +
        "it; if you did not remove it, check the account's devices on the phone, then add the account again by QR",
    PRIMARY_DEVICE_CHANGED:
        "the account's main phone changed: it is not the phone this device was linked to. The session goes on until " +
        "Zalo ends it; if you did not change phones, check the account's devices on the phone at once",
});

/**
 * What a new device list says about this device.
 *
 * @param {{masterId?: unknown, companions?: unknown}|null|undefined} devices - the control's list
 * @param {{masterId?: string|null, companionId?: number|string|null}|null} saved - this device's saved identity
 * @returns {{DEVICE_REMOVED: boolean, PRIMARY_DEVICE_CHANGED: boolean}|null} null when it cannot be told: no list, or
 *   this device was never linked
 */
export function deviceListVerdict(devices, saved) {
    if (!saved || !Array.isArray(devices?.companions)) return null;
    const known = (v) => v !== undefined && v !== null && v !== "";
    return {
        DEVICE_REMOVED:
            known(saved.companionId) && !devices.companions.some((c) => String(c?.id) === String(saved.companionId)),
        PRIMARY_DEVICE_CHANGED:
            known(saved.masterId) && known(devices.masterId) && String(devices.masterId) !== String(saved.masterId),
    };
}

/**
 * One line for a person.
 *
 * @param {{accountId: string, text: string}} e
 * @returns {string}
 */
export const describeLoginNotice = (e) => `account ${e.accountId}: ${e.text}`;

/**
 * One `login_notice` as the MCP buffer carries it (a system event, as `account_state`).
 *
 * @param {object} e
 * @returns {object}
 */
export function loginNoticeSystemEvent(e) {
    const rest = { ...e };
    delete rest.event;
    return { type: "login_notice", ...rest, text: describeLoginNotice(e) };
}

/**
 * A daemon's notices.
 *
 * @param {object} args
 * @param {string} args.accountId
 * @param {(event: object) => void} args.emit
 * @param {() => (object|null)} [args.loadIdentity] - this device's saved identity, null when it has none
 * @param {{load: Function, markTold: Function}|null} [args.checkStore]
 * @param {(fn: () => void) => () => void} [args.watch] - hear of a change of the check's value
 * @param {() => number} [args.now]
 * @returns {{start: () => void, noteDevices: (devices: object|null, ts?: number|null) => void,
 *   active: () => string[], stop: () => void}}
 *   `active`: the codes that are true now, for the health warnings
 */
export function createLoginNotices({
    accountId,
    emit,
    loadIdentity = () => null,
    checkStore = clientCheckStoreFor(accountId),
    watch = (fn) => watchClientCheck(accountId, fn),
    now = Date.now,
}) {
    const active = new Set();
    let off = () => {};

    const send = (code, extra = {}) => {
        try {
            emit({
                event: "login_notice",
                accountId: String(accountId),
                code,
                text: LOGIN_NOTICES[code],
                ...extra,
                at: new Date(now()).toISOString(),
            });
        } catch {
            /* a failing receiver never takes the daemon down */
        }
    };
    /** Set or clear a code; sent when it becomes true (once). */
    const set = (code, on) => {
        if (!on) return void active.delete(code);
        if (active.has(code)) return;
        active.add(code);
        send(code);
    };
    /** Tell what changed in the check's settings and was not told yet (kept across restarts): one notice. */
    const check = () => {
        const v = checkStore?.load() ?? null;
        if (v?.enforced) active.add("CLIENT_CHECK_ENFORCED");
        else active.delete("CLIENT_CHECK_ENFORCED");
        if (!v?.untold) return;
        checkStore.markTold();
        send(v.untold.enforced ? "CLIENT_CHECK_ENFORCED" : "CLIENT_CHECK_CHANGED", { changes: v.untold.changes });
    };

    return {
        start() {
            off();
            off = watch(check);
            check();
        },
        /**
         * A new device list arrived (./control-events.js): compare it with what this device saved when it was linked.
         * One from before the link (`ts`, ms; an offline queue brings old ones) says nothing about it.
         */
        noteDevices(devices, ts = null) {
            let saved = null;
            try {
                saved = loadIdentity();
            } catch {
                saved = null;
            }
            if (ts && saved?.savedAt && ts < saved.savedAt) return;
            const verdict = deviceListVerdict(devices, saved);
            if (verdict) for (const [code, on] of Object.entries(verdict)) set(code, on);
        },
        active: () => [...active],
        stop() {
            off();
            off = () => {};
        },
    };
}
