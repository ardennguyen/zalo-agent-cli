/**
 * What Zalo tells about a person besides the name: the picture, the birthday, the business and official marks, and
 * where a friend request came from. The MCP tools add these when the caller asks for `details`; without it their
 * replies stay as they were, since an agent rarely needs a picture's address.
 *
 * Only fields Zalo sends are here: one it left out is `null`, never a guess.
 */

/**
 * The word for where a friend request or a suggestion came from, by Zalo's number. Zalo shows several numbers with the
 * same words ("From phone number"), so they share one word here too.
 */
const REQUEST_SOURCES = new Map([
    [21, "group"],
    [31, "group"],
    [30, "chat"],
    [32, "card"],
    [40, "phone"],
    [85, "phone"],
    [91, "phone"],
    [93, "phone"],
    [94, "phone"],
    [41, "phonebook"],
    [42, "zing_me"],
    [43, "facebook"],
    [44, "google"],
    [47, "qr"],
    [80, "nearby"],
    [83, "radar"],
    [84, "wifi"],
    [86, "username"],
    [92, "username"],
    [90, "suggestion"],
    [96, "suggestion"],
    [95, "coworker"],
    [342, "couple"],
]);

/**
 * Where a request came from: `source` is a stable word, `null` when Zalo did not say. A number with no word yet is
 * `source: "other"` with the number in `sourceCode`.
 *
 * @param {unknown} code - Zalo's number (`recommInfo.source` of a received request, `fReqInfo.src` of a sent one)
 * @returns {{source: string|null, sourceCode?: number}}
 */
export function requestSource(code) {
    const n = Number(code);
    if (!Number.isInteger(n) || n <= 0) return { source: null };
    const word = REQUEST_SOURCES.get(n);
    return word ? { source: word } : { source: "other", sourceCode: n };
}

/** A non-empty string, else null. */
const text = (v) => (typeof v === "string" && v.trim() ? v : null);

/**
 * A person's picture.
 *
 * @param {object|null|undefined} p - any person Zalo describes
 * @returns {string|null}
 */
export const avatarOf = (p) => text(p?.avatar);

/**
 * Whether Zalo marks the person as a business account: a package with an id and a label, as Zalo decides it.
 *
 * @param {object|null|undefined} p
 * @returns {boolean}
 */
export const isBusiness = (p) => Number(p?.bizPkg?.pkgId) > 0 && Boolean(p.bizPkg.label);

/**
 * The details of one entry of the friend list. `birthday` is Zalo's own text (`DD/MM/YYYY`), `null` when the friend
 * does not show it; `official` is an Official Account; `closed` is an account Zalo no longer has in use.
 *
 * @param {object} f
 * @returns {{avatar: string|null, birthday: string|null, business: boolean, official: boolean, status: string|null,
 *   gender: "male"|"female"|null, phoneNumber: string|null, globalId: string|null, isBlocked: boolean, closed: boolean}}
 */
export const friendDetails = (f) => ({
    avatar: avatarOf(f),
    birthday: text(f?.sdob),
    business: isBusiness(f),
    official: Number(f?.type) >= 1,
    status: text(f?.status),
    gender: f?.gender === 0 ? "male" : f?.gender === 1 ? "female" : null,
    phoneNumber: text(f?.phoneNumber),
    globalId: text(f?.globalId),
    isBlocked: Boolean(Number(f?.isBlocked)),
    closed: Number(f?.accountStatus) > 0,
});

/**
 * The details of a friend request or suggestion.
 *
 * @param {object} p - the person
 * @param {unknown} code - Zalo's number for where it came from
 * @returns {{avatar: string|null, business: boolean, source: string|null, sourceCode?: number}}
 */
export const requestDetails = (p, code) => ({ avatar: avatarOf(p), business: isBusiness(p), ...requestSource(code) });
