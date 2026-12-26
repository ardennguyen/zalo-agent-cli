/**
 * How a reminder repeats, as Zalo writes it: a legacy code (`repeat`, 0 to 4) and, beside it, a calendar rule
 * (`repeatRule`, a JSON array of one RRULE string) that alone can say which days of the week.
 *
 * Zalo keeps a reminder's "only me" mark next to the rule and takes the two together, so both are read here.
 */

/** The repeat frequencies of a reminder, and the legacy `repeat` code sent beside the rule. */
export const REPEAT_CODES = Object.freeze({ DAILY: 1, WEEKLY: 2, MONTHLY: 3, YEARLY: 4 });

/** The words the commands and tools take for a repeat, with its legacy code. */
export const REPEAT_MODES = Object.freeze({ none: 0, daily: 1, weekly: 2, monthly: 3, yearly: 4 });

/** The days of a weekly rule, in the order they are written. */
export const WEEKDAYS = Object.freeze(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);

const FREQ_OF = Object.freeze(Object.fromEntries(Object.entries(REPEAT_CODES).map(([freq, code]) => [code, freq])));

/**
 * The days in the order Zalo writes them, upper case, each once.
 *
 * @param {Iterable<string>|null|undefined} days
 * @returns {string[]}
 * @throws {Error} for a day that is not one of {@link WEEKDAYS}
 */
export function weekdays(days) {
    const given = [...(days ?? [])].map((d) => String(d).trim().toUpperCase());
    const bad = given.find((d) => !WEEKDAYS.includes(d));
    if (bad !== undefined) throw new Error(`weekday "${bad}" is not one of: ${WEEKDAYS.join(", ")}`);
    return WEEKDAYS.filter((d) => given.includes(d));
}

/**
 * The rule text of a frequency: the interval is always 1, and only a weekly rule names days.
 *
 * @param {string} freq - a key of {@link REPEAT_CODES}
 * @param {string[]} [days] - from {@link weekdays}
 * @returns {string} the JSON array of one RRULE string
 */
export function ruleText(freq, days = []) {
    const by = freq === "WEEKLY" && days.length ? `BYDAY=${days.join(",")};` : "";
    return JSON.stringify([`RRULE:FREQ=${freq};INTERVAL=1;${by}`]);
}

/** The RRULE strings in a field that may be an array, a JSON array as a string, or one bare rule. */
function rulesIn(value) {
    let v = value;
    if (typeof v === "string") {
        try {
            v = JSON.parse(v);
        } catch {
            v = [v];
        }
    }
    return (Array.isArray(v) ? v : []).filter((r) => typeof r === "string" && /FREQ=/i.test(r));
}

/** A mark Zalo writes as 1, "1" or true. */
const marked = (v) => v === true || Number(v) === 1;

/**
 * How a loaded reminder repeats and whether only its maker is reminded.
 *
 * @param {any} reminder - as Zalo returned it, `params` opened
 * @returns {{code: number, mode: string, days: string[], rule: string, onlyMe: boolean}} `rule` is the text to send
 *   back unchanged, "" when the reminder carries none
 */
export function repeatOf(reminder) {
    let rules = rulesIn(reminder?.repeatRule);
    if (rules.length === 0) rules = rulesIn(reminder?.repeatData);
    const freq = /FREQ=([A-Z]+)/i.exec(rules[0] ?? "")?.[1]?.toUpperCase();
    const by = /BYDAY=([A-Z,]+)/i.exec(rules[0] ?? "")?.[1]?.toUpperCase() ?? "";
    const code = REPEAT_CODES[freq] ?? (Number(reminder?.repeat) || 0);
    return {
        code,
        mode: FREQ_OF[code]?.toLowerCase() ?? "none",
        days: WEEKDAYS.filter((d) => by.split(",").includes(d)),
        rule: rules.length ? JSON.stringify(rules) : "",
        onlyMe: marked(reminder?.onlyMe) || marked(reminder?.params?.onlyMe),
    };
}

/**
 * What a reminder's create or edit sends for its repeat and its "only me" mark. A field not given keeps the loaded
 * reminder's value; `repeatRule` and `onlyMe` come out together, and only when one of them says something the legacy
 * code cannot (days, a yearly repeat, only me), or the loaded reminder has one that would otherwise be lost.
 *
 * @param {{repeat?: number, days?: string[], onlyMe?: boolean}} options - what the caller asked
 * @param {any} [reminder] - the loaded reminder, on an edit
 * @returns {{repeat: number, onlyMe: boolean, extra: {repeatRule: string, onlyMe: 0|1}|null}}
 * @throws {Error} for a day of the week that does not exist, or days on a repeat that is not weekly
 */
export function repeatFields(options, reminder) {
    const cur = repeatOf(reminder);
    const days = weekdays(options?.days);
    const asked = options?.repeat ?? (days.length ? REPEAT_CODES.WEEKLY : undefined);
    if (days.length && asked !== REPEAT_CODES.WEEKLY) throw new Error("days go with a weekly repeat only");
    const onlyMe = options?.onlyMe ?? cur.onlyMe;

    let repeat = cur.code;
    let rule = cur.rule;
    // The same frequency asked again without days keeps the days it has.
    if (asked !== undefined && (asked !== cur.code || days.length)) {
        repeat = asked;
        rule = FREQ_OF[asked] ? ruleText(FREQ_OF[asked], days) : "";
    } else if (!rule && FREQ_OF[repeat]) {
        rule = ruleText(FREQ_OF[repeat]);
    }
    const needed =
        days.length > 0 ||
        options?.onlyMe !== undefined ||
        repeat === REPEAT_CODES.YEARLY ||
        cur.rule !== "" ||
        cur.onlyMe;
    return { repeat, onlyMe, extra: needed ? { repeatRule: rule, onlyMe: onlyMe ? 1 : 0 } : null };
}
