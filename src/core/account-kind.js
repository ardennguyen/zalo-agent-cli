/**
 * What kind of account the other side of a 1-1 is, as Zalo tells them apart: the one place that says so.
 *
 *  - `myDocuments`: the account's own chat with itself, whose id the login names (`send2me_id`);
 *  - `official`: an Official Account, a profile whose `type` is above 0; `accountVerified` when Zalo verified it;
 *  - `bot`: a Zalo Bot, a `type` whose binary form has four digits or more (8 and up);
 *  - `person`: `type` 0.
 *
 * Only a person can be a stranger: the first three are never friends, and Zalo never treats them as strangers. A kind
 * that is not known is null, which is neither: nothing is said about the account then.
 *
 * A `type` comes with every profile Zalo gives; ./contact-names.js keeps the last one of each user.
 */
import { booksPersisted, profileTypeFor } from "./contact-names.js";
import { getDbGeneration, getSyncState, isDbOpen, setSyncState } from "./db.js";

/** The kinds, by the word every reply uses. */
export const ACCOUNT_KIND = Object.freeze({
    MY_DOCUMENTS: "myDocuments",
    OFFICIAL: "official",
    BOT: "bot",
    PERSON: "person",
});

/** `sync_state`: the id of My Documents, as the last login named it. */
const SELF_CHAT_KEY = "myDocumentsId";

/** The id of My Documents, held for the database open now. */
const held = { generation: -1, id: null };

/**
 * The kind a profile's `type` says.
 *
 * @param {unknown} type
 * @returns {{kind: "official"|"bot"|"person"|null, verified: boolean}}
 */
export function kindOfType(type) {
    const n = type === null || type === undefined || type === "" ? NaN : Number(type);
    if (!Number.isInteger(n)) return { kind: null, verified: false };
    if (n <= 0) return { kind: ACCOUNT_KIND.PERSON, verified: false };
    const digits = n.toString(2);
    return {
        kind: digits.length >= 4 ? ACCOUNT_KIND.BOT : ACCOUNT_KIND.OFFICIAL,
        // Zalo reads the third digit from the left, whatever the length.
        verified: digits[2] === "1",
    };
}

/**
 * The id of the account's My Documents: from the session's login, else as an earlier login named it (a session that is
 * signing in again has no login, and a command that reads the cache only never had one).
 *
 * @param {object|null} [api] - current session; one that throws while signing in again is fine
 * @returns {string|null}
 */
export function selfChatId(api = null) {
    if (held.generation !== getDbGeneration()) {
        held.generation = getDbGeneration();
        held.id = null;
        try {
            if (isDbOpen()) held.id = getSyncState(SELF_CHAT_KEY) || null;
        } catch {
            /* a database without the table: the login says it */
        }
    }
    let id = null;
    try {
        id = api?.getContext?.()?.loginInfo?.send2me_id ?? null;
    } catch {
        /* no login right now */
    }
    if (id === null || id === "" || String(id) === held.id) return held.id;
    held.id = String(id);
    if (booksPersisted() && isDbOpen()) {
        try {
            setSyncState(SELF_CHAT_KEY, held.id);
        } catch {
            /* this process still knows it */
        }
    }
    return held.id;
}

/**
 * The kind of the account with this id, from what this process and the account's store know; sends nothing.
 *
 * @param {string|number} userId
 * @param {{api?: object|null, profile?: object|null}} [o] - `profile`: one just read, before the stored `type`
 * @returns {{kind: "myDocuments"|"official"|"bot"|"person"|null, verified: boolean}}
 */
export function accountKind(userId, { api = null, profile = null } = {}) {
    const id = String(userId ?? "");
    if (id && id === selfChatId(api)) return { kind: ACCOUNT_KIND.MY_DOCUMENTS, verified: false };
    return kindOfType(profile?.type ?? profileTypeFor(id));
}

/**
 * The kind as the fields of a reply, only when it is known.
 *
 * @param {string|number} userId
 * @param {{api?: object|null, profile?: object|null}} [o] - as {@link accountKind}
 * @returns {{accountKind?: "myDocuments"|"official"|"bot"|"person", accountVerified?: true}}
 */
export function accountKindFields(userId, o) {
    const { kind, verified } = accountKind(userId, o);
    return kind ? { accountKind: kind, ...(verified && { accountVerified: true }) } : {};
}

/**
 * Whether an account of this kind can be a stranger or a friend at all.
 *
 * @param {string|null} kind
 * @returns {boolean} false for My Documents, an Official Account and a bot; true for a person and an unknown kind
 */
export const canBeStranger = (kind) => !kind || kind === ACCOUNT_KIND.PERSON;
