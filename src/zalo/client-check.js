/**
 * The server settings of a check at sign-in that only Zalo's own app can pass.
 *
 * The check is off by default. This client sends nothing for it, neither an answer nor a word that it is missing: a
 * browser's sign-in sends nothing either, also while the check is on. So the setting being on does not mean that a
 * sign-in fails, and it stops nothing here. The settings are recorded (at each sign-in and each settings refresh), a
 * change is told once, and only a sign-in Zalo really refuses while the check is on is named ({@link
 * markClientCheck}): it may be the reason, so nobody signs in again and again.
 */
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "./kernel/atomic-file.js";
import { classifyServerError, errorCodeOf } from "./errors.js";

/** The `reason` of a sign-in refused while the check is on. */
export const CLIENT_CHECK_REQUIRED = "CLIENT_CHECK_REQUIRED";

/** What it means, for a person. */
export const CLIENT_CHECK_TEXT =
    "Zalo refused this sign-in. It has turned on a check that only its own app can pass, and that may be the reason. " +
    "Automatic sign-in is paused. The saved login and device are kept.";

/** How many refused sign-ins are remembered. */
const MAX_REFUSALS = 5;
/** Bounds on what a server can make this file hold. */
const MAX_KEYS = 40;
const MAX_NAME = 64;
const MAX_TEXT = 300;

/** Whether a server switch is on: `true` or 1, as Zalo reads it. */
const isOn = (v) => v === true || v === 1;

/** A value as it is recorded: a switch as it came, anything else only as "other". */
const recorded = (v) => (typeof v === "boolean" || v === 0 || v === 1 ? v : "other");

/** Whether two recorded values mean the same (1 is true, 0 is false). */
const same = (a, b) =>
    a === b || (typeof a !== "string" && typeof b !== "string" && a !== null && b !== null && !a === !b);

/** The keys of the check's settings blocks, as `<block>.<key>`: the block's name now, and its name before. */
function keysOf(parent) {
    const keys = {};
    for (const block of ["app_helper", "attest"]) {
        const values = parent?.[block];
        if (!values || typeof values !== "object") continue;
        for (const [key, value] of Object.entries(values).slice(0, MAX_KEYS)) {
            keys[`${block}.${key.slice(0, MAX_NAME)}`] = recorded(value);
        }
    }
    return keys;
}

/**
 * What the server's settings say about the check.
 *
 * @param {object|null|undefined} settings - a server-info answer's settings
 * @param {{whole?: boolean}} [o] - `whole`: these are the session's full settings, where a missing block means the
 *   default (off); the answer before the sign-in may simply leave it out
 * @returns {{enforced: boolean, keys: Record<string, boolean|number|string>, whole: boolean}|null} null when the answer
 *   says nothing
 */
export function clientCheckOf(settings, { whole = false } = {}) {
    const features = settings?.features;
    if (!features || typeof features !== "object") return null;
    const keys = keysOf(features);
    if (!Object.keys(keys).length && !whole) return null;
    return { enforced: isOn(keys["app_helper.enforce"]) || isOn(keys["attest.enforce"]), keys, whole };
}

/**
 * The same block in the settings of the sign-in page, when an answer of the page carries it.
 *
 * @param {object|null|undefined} data - the `data` of an answer
 * @returns {Record<string, boolean|number|string>|null}
 */
export function signInPageCheckOf(data) {
    const keys = keysOf(data?.authentication ?? data?.settings?.authentication ?? data?.setttings?.authentication);
    return Object.keys(keys).length ? keys : null;
}

/** The server's words with every long number (an id, a phone) taken out. */
const withoutIds = (text) =>
    String(text ?? "")
        .replace(/\d{6,}/g, "#")
        .slice(0, MAX_TEXT);

/**
 * The file that records the check for one account: no identity, no credential, no request.
 *
 *   enforced    whether the check was on when last seen
 *   looked      whether a session's settings were recorded yet: the first look is the starting point, not a change
 *   settings    `<block>.<key>` -> `{value, firstSeen, lastChange}` (epoch ms; `value` null: no longer sent)
 *   signInPage  the same for the sign-in page's own block, when it was ever there
 *   refusals    the last refused sign-ins: `{at, code, text, enforced, apiVersion}`
 *   untold      `{enforced, changes: [{setting, from, to}]}`: a change nobody was told of yet, else null
 *
 * @param {string} file
 * @param {{now?: () => number}} [o]
 * @returns {{load: () => (object|null), save: (check: {enforced: boolean, keys: object}) => boolean,
 *   saveSignInPage: (keys: object|null) => boolean, noteRefusal: (refusal: object) => void, markTold: () => void}}
 *   the two saves answer whether there is something new to tell
 */
export function createClientCheckStore(file, { now = Date.now } = {}) {
    const load = () => {
        try {
            const v = JSON.parse(readFileSync(file, "utf8"));
            if (typeof v?.enforced !== "boolean") return null;
            return {
                enforced: v.enforced,
                looked: v.looked === true,
                settings: v.settings ?? {},
                signInPage: v.signInPage ?? {},
                refusals: Array.isArray(v.refusals) ? v.refusals : [],
                untold: v.untold ?? null,
            };
        } catch {
            return null;
        }
    };
    const write = (value) => {
        try {
            writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 });
        } catch {
            /* best effort: read again at the next sign-in */
        }
    };
    const blank = () => ({ enforced: false, looked: false, settings: {}, signInPage: {}, refusals: [], untold: null });

    /** Bring `into` up to `keys`; what changed. */
    const merge = (into, keys, { prefix = "", whole = true } = {}) => {
        const changes = [];
        for (const name of new Set([...Object.keys(into), ...Object.keys(keys)])) {
            const before = into[name] ?? null;
            const from = before?.value ?? null;
            const to = keys[name] ?? null;
            if (to === null && !whole) continue;
            if (before && same(from, to)) continue;
            into[name] = { value: to, firstSeen: before?.firstSeen ?? now(), lastChange: before ? now() : null };
            changes.push({ setting: `${prefix}${name}`, from, to });
        }
        return changes;
    };
    const tell = (v, changes, enforced) => {
        v.untold = {
            enforced: Boolean(v.untold?.enforced) || enforced,
            changes: [...(v.untold?.changes ?? []), ...changes].slice(-MAX_KEYS),
        };
    };

    return {
        load,
        save({ enforced, keys, whole = true }) {
            const v = load() ?? blank();
            const changes = merge(v.settings, keys, { whole });
            const first = !v.looked;
            const turnedOn = enforced && !v.enforced;
            if (!first && !changes.length && v.enforced === enforced) return false;
            v.enforced = enforced;
            v.looked = true;
            // The first look is the starting point, not a change, unless the check is on already.
            const news = turnedOn || (!first && changes.length > 0);
            if (news) tell(v, changes, turnedOn);
            // Turned off again before anybody was told that it was on.
            if (!enforced && v.untold) v.untold.enforced = false;
            write(v);
            return news;
        },
        saveSignInPage(keys) {
            const v = load() ?? blank();
            if (!keys && !Object.keys(v.signInPage).length) return false;
            const changes = merge(v.signInPage, keys ?? {}, { prefix: "signInPage." });
            if (!changes.length) return false;
            // The page did not carry the block when this was written: that it does now is news by itself.
            tell(v, changes, false);
            write(v);
            return true;
        },
        noteRefusal({ code = null, text = "", enforced = false, apiVersion = null }) {
            const v = load() ?? blank();
            v.refusals = [...v.refusals, { at: now(), code, text: withoutIds(text), enforced, apiVersion }].slice(
                -MAX_REFUSALS,
            );
            write(v);
        },
        markTold() {
            const v = load();
            if (v?.untold) write({ ...v, untold: null });
        },
    };
}

/**
 * Name a refused sign-in as one that met the check. The server's own code and words stay on it.
 *
 * @param {unknown} error
 * @returns {unknown} the same error
 */
export function markClientCheck(error) {
    if (!(error instanceof Error) || !error.loginRefused) return error;
    // An answer that says something else for sure keeps its own meaning.
    if (["kicked", "maintenance", "invalid-account"].includes(classifyServerError(errorCodeOf(error)).kind))
        return error;
    error.reason = CLIENT_CHECK_REQUIRED;
    error.message = `${CLIENT_CHECK_TEXT} (Zalo answered: ${error.message})`;
    return error;
}

/**
 * Whether a sign-in failed because Zalo refused it while the check is on.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export const isClientCheckRefusal = (error) => error?.reason === CLIENT_CHECK_REQUIRED;
