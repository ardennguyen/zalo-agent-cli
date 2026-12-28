/**
 * The arguments of a media purge (./media-purge.js), checked in one place for the fleet controller's job, the CLI and
 * the daemon's channel. A missing or invalid argument is always a refusal: it never means "everything".
 */

const DAY_MS = 86_400_000;
/** How far past now `before` may lie: today's media has tomorrow as its exclusive bound, plus a day of clock skew. */
const AHEAD_MS = 2 * DAY_MS;

/**
 * The start of a UTC day, in epoch ms.
 *
 * @param {unknown} day - "YYYY-MM-DD"
 * @returns {number|null} null when it is not a calendar day
 */
export function utcDayStart(day) {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const at = Date.parse(`${day}T00:00:00.000Z`);
    // A day the month does not have is refused, never moved into the next month.
    return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day ? at : null;
}

/**
 * Check a media purge's arguments.
 *
 * @param {{before?: unknown, maxBytes?: unknown, dryRun?: unknown}} args - `before`: a UTC day, exclusive;
 *   `maxBytes`: a positive whole number (a JSON number, never a string)
 * @param {number} [now]
 * @returns {{value: {before: string, beforeMs: number, maxBytes: number, dryRun: boolean}}|{error: string}}
 */
export function checkMediaPurge(args, now = Date.now()) {
    const { before, maxBytes, dryRun } = args ?? {};
    const beforeMs = utcDayStart(before);
    if (beforeMs === null || beforeMs <= 0) return { error: "before is required: a UTC day, YYYY-MM-DD (exclusive)" };
    if (beforeMs > now + AHEAD_MS) return { error: "before lies in the future" };
    if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
        return { error: "maxBytes is required: a whole number of bytes, 1 or more" };
    if (dryRun !== undefined && dryRun !== null && typeof dryRun !== "boolean")
        return { error: "dryRun is true or false" };
    return { value: { before, beforeMs, maxBytes, dryRun: dryRun === true } };
}
