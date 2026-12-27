/**
 * What the trusted-device module (./trust-wasm.js) says no with, as plain sentences with what to do.
 *
 * The module throws a name or a number (`TrustLinkingDataExpired`, 124). The ones known here get their own words and a
 * stable `reason`; one that is not known keeps its own words and ends the login, naming its code. None of them clears
 * the saved device identity: only the server's refusal of it on the second code does (./qr-login.js).
 */
import { ZaloApiError } from "./errors.js";

const KEEP = "Nothing was confirmed and the saved device is kept.";

/** The reasons, and what each one says. */
const WORDS = Object.freeze({
    PHONE_KEY_MISMATCH:
        `The phone that scanned has another key than the phone this device was linked to. ${KEEP} Scan with the phone ` +
        "that is logged in to this account. If that phone was replaced or Zalo was installed on it again, remove this " +
        "device in the phone's list of logged-in devices and scan again; if this comes back, `zalo-agent logout --purge` " +
        "forgets the device here (and the account's local data), and the next login links a new one.",
    ACCOUNT_MISMATCH: `The phone's answer is for another account or phone than the one this device was linked to. ${KEEP} Scan again with this account's own phone.`,
    LINK_DATA_EXPIRED: `The phone's answer is too old, or this computer's clock is wrong. ${KEEP} Check the clock, then scan a new code.`,
    DEVICE_LIST_INVALID: `The phone's list of devices could not be checked. ${KEEP} Try again with a new code.`,
    DEVICE_LIST_OUTDATED: `The phone answered with an older list of devices. ${KEEP} Open Zalo on the phone, wait a moment, then try again with a new code.`,
});

/** The module's names and numbers, each to its reason. */
const REASON_OF = new Map([
    ["TrustInvalidDeviceListSignature", "DEVICE_LIST_INVALID"],
    ["115", "DEVICE_LIST_INVALID"],
    ["TrustInvalidPrimaryIK", "PHONE_KEY_MISMATCH"],
    ["118", "PHONE_KEY_MISMATCH"],
    ["TrustLinkingMetadataMismatch", "ACCOUNT_MISMATCH"],
    ["120", "ACCOUNT_MISMATCH"],
    ["TrustDeviceListOutdated", "DEVICE_LIST_OUTDATED"],
    ["123", "DEVICE_LIST_OUTDATED"],
    ["TrustLinkingDataExpired", "LINK_DATA_EXPIRED"],
    ["124", "LINK_DATA_EXPIRED"],
    ["TrustInvalidTimestamp", "LINK_DATA_EXPIRED"],
    ["127", "LINK_DATA_EXPIRED"],
    ["TrustInvalidInputDeviceListStruct", "DEVICE_LIST_INVALID"],
    ["128", "DEVICE_LIST_INVALID"],
]);

/** A device link that was stopped on this side, before anything was confirmed. */
export class DeviceLinkError extends ZaloApiError {
    /**
     * @param {string} reason - a key of the table above, or `LINK_FAILED`
     * @param {string} [message]
     * @param {string|null} [moduleCode] - the module's own code or name, when it gave one
     */
    constructor(reason, message = WORDS[reason], moduleCode = null) {
        super(message);
        this.name = "DeviceLinkError";
        this.reason = reason;
        this.moduleCode = moduleCode;
    }
}

/**
 * What a call of the module threw, as a {@link DeviceLinkError}.
 *
 * @param {unknown} error
 * @returns {DeviceLinkError}
 */
export function deviceLinkError(error) {
    if (error instanceof DeviceLinkError) return error;
    const code = error?.code === undefined || error?.code === null ? null : String(error.code);
    const reason = code === null ? undefined : REASON_OF.get(code);
    if (reason) return new DeviceLinkError(reason, `${WORDS[reason]} (${code})`, code);
    const said = String(error?.message ?? error);
    return new DeviceLinkError(
        "LINK_FAILED",
        `The device link stopped on an error this version does not know: ${said}${code ? ` (${code})` : ""}. ${KEEP}`,
        code,
    );
}

/** Whether two byte arrays hold the same bytes. */
const sameBytes = (a, b) => Buffer.compare(Buffer.from(a ?? []), Buffer.from(b ?? [])) === 0;

/**
 * Compare what the phone proved with what this device saved when it was linked. The older module cannot do it, so it
 * is always done here too.
 *
 * @param {{primaryPublicIdentityKey: Uint8Array, masterId?: string}} saved
 * @param {{primaryPublicIdentityKey: Uint8Array, masterId?: string}} proof
 * @throws {DeviceLinkError} when the phone's key or the account differs
 */
export function assertSamePhone(saved, proof) {
    if (!sameBytes(saved.primaryPublicIdentityKey, proof.primaryPublicIdentityKey)) {
        throw new DeviceLinkError("PHONE_KEY_MISMATCH");
    }
    if (saved.masterId && String(saved.masterId) !== String(proof.masterId)) {
        throw new DeviceLinkError("ACCOUNT_MISMATCH");
    }
}
