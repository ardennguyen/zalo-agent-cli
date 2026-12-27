/**
 * A short, stable code for why a sync stage ended as it did, beside its sentence (`reason`). A console shows the code's
 * own words in the user's language and keeps the sentence (English, with ids and internal names) for its details only
 * (owner, 2026-11-30: raw engine text in the console).
 *
 * | code                | when |
 * |---------------------|------|
 * | `DB_BUSY`           | the account's message database was busy (another writer held it) |
 * | `ACCOUNT_HELD`      | another process or machine holds the account (its daemon, another sync) |
 * | `NOT_SIGNED_IN`     | the account has no usable login |
 * | `CLIENT_CHECK_REQUIRED` | a sign-in was refused while Zalo asks for a check only its own app can pass |
 * | `UPDATE_NEEDED`     | what the phone sent cannot be read by this version (Zalo changed the sync) |
 * | `PHONE_REJECTED`    | the person refused the sync on the phone |
 * | `PHONE_CANCELLED`   | the person cancelled the sync on the phone |
 * | `PHONE_BUSY`        | the phone is syncing or backing up something else |
 * | `PHONE_LOW_STORAGE` | the phone has no room to prepare the sync |
 * | `PHONE_IDLE`        | Zalo went idle on the phone and stopped answering |
 * | `PHONE_SIGNED_OUT`  | the phone is signed out of Zalo (not this account's login here: `NOT_SIGNED_IN`) |
 * | `PHONE_OUTDATED`    | Zalo on the phone (or this engine) is too old for this sync |
 * | `PHONE_NOT_CONFIRMED` | nobody confirmed on the phone before the request ended |
 * | `NO_SPACE`          | the disk on this side is full |
 * | `RATE_LIMITED`      | Zalo asked to slow down |
 * | `CONNECTION_LOST`   | the connection closed before the stage finished |
 * | `TIMED_OUT`         | the stage ran out of time |
 * | `NOT_A_MEMBER`      | a group the account is no longer in |
 * | `NO_ZCLOUD`         | the account has no zCloud plan |
 * | `NOTHING_TO_DO`     | nothing was waiting |
 * | `NOT_NEEDED`        | skipped on purpose (fresh enough, switched off) |
 * | `STAGE_FAILED`      | any other failure |
 */

const PATTERNS = [
    // What the phone said (src/zalo/transfer-sync/transfer.js) comes first: "signed out" there is the phone, not this
    // account's login.
    ["CLIENT_CHECK_REQUIRED", /a check (that )?only its own app can pass/i],
    ["PHONE_REJECTED", /you rejected the sync request|declined on the phone/i],
    ["PHONE_CANCELLED", /sync request was cancelled on your phone/i],
    ["PHONE_BUSY", /your phone is busy/i],
    ["PHONE_LOW_STORAGE", /your phone is low on storage/i],
    ["PHONE_SIGNED_OUT", /your phone is signed out of Zalo/i],
    ["PHONE_OUTDATED", /protocol version is not supported/i],
    ["UPDATE_NEEDED", /could not be decoded|update zalo-agent-cli/i],
    ["PHONE_IDLE", /your phone went idle/i],
    ["NO_SPACE", /ENOSPC|no space left|SQLITE_FULL|database or disk is full/i],
    ["DB_BUSY", /database is locked|SQLITE_BUSY|database is busy/i],
    [
        "ACCOUNT_HELD",
        /another process holds|holds this account|daemon\.lock is held|already running for account|another (listener|zalo session)|held by another/i,
    ],
    [
        "NOT_SIGNED_IN",
        /not logged in|no active account|no saved (login|session)|session (expired|is gone)|signed out|login (required|expired)/i,
    ],
    [
        "PHONE_NOT_CONFIRMED",
        /phone (did not|didn't|never) (confirm|answer the sync prompt)|no confirmation from the phone/i,
    ],
    ["RATE_LIMITED", /\b221\b|rate.?limit|too many requests|slow down/i],
    ["CONNECTION_LOST", /socket closed|connection (closed|reset|lost)|ECONNRESET|socket hang up/i],
    ["TIMED_OUT", /timed? ?out|timeout|confirmed but served no messages/i],
    ["NOT_A_MEMBER", /not in it|does not include group|not a member|no longer in the group/i],
    ["NO_ZCLOUD", /no zcloud plan/i],
    ["NOTHING_TO_DO", /nothing (waiting|to do|new)|0 waiting/i],
];

/**
 * The code of one stage's outcome.
 *
 * @param {string} status - ok, partial, skipped, unavailable, failed, …
 * @param {string|null|undefined} reason - the stage's sentence
 * @returns {string|null} null for a plain success with nothing to say
 */
export function reasonCode(status, reason) {
    const text = String(reason ?? "");
    for (const [code, re] of PATTERNS) if (re.test(text)) return code;
    if (status === "failed") return "STAGE_FAILED";
    if (status === "skipped" || status === "unavailable") return "NOT_NEEDED";
    return null;
}
