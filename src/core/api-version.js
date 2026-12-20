/**
 * The protocol version this host announces, kept in step with Zalo's web client (owner 2026-12-21, as other Zalo
 * libraries do it): read from Zalo's public chat page (src/zalo/web-version.js), kept in
 * `<config dir>/zalo-web-version.json` and used for every session built after it (src/zalo/profile.js). A read is at
 * most every REFRESH_MS, runs in the background and never holds a login: a session starts with the version last kept
 * (or the built-in default) and the next session takes a newer one. `ZALO_API_VERSION` still wins;
 * `ZALO_API_VERSION_AUTO=0` turns the reading off (the built-in default then).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "./credentials.js";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import { DEFAULT_API_VERSION, useDetectedApiVersion } from "../zalo/profile.js";
import { detectWebApiVersion, VERSION_RANGE } from "../zalo/web-version.js";

/** The file that keeps the version read last. */
export const API_VERSION_FILE = "zalo-web-version.json";

/** How often Zalo's page is read at most. */
export const REFRESH_MS = 6 * 3600_000;

const fileOf = (dir) => join(dir ?? CONFIG_DIR, API_VERSION_FILE);
let inflight = null;

/** Whether the reading is on (`ZALO_API_VERSION_AUTO` not 0/false/off, and no `ZALO_API_VERSION` set). */
export function autoApiVersionOn(env = process.env) {
    if (String(env.ZALO_API_VERSION ?? "").trim() !== "") return false;
    // The offline suites never reach Zalo (tests/helpers/sandbox.js sets this), unless a test turns the reading on.
    if (env.ZALO_SANDBOX_ACTIVE === "1" && env.ZALO_API_VERSION_AUTO !== "1") return false;
    return !/^(0|false|off|no)$/i.test(String(env.ZALO_API_VERSION_AUTO ?? "").trim());
}

/**
 * The version kept, or null (no file, unreadable, or outside the accepted range).
 *
 * @param {string} [dir] - the config dir
 * @returns {{apiVersion: number, checkedAt: number, source: string|null}|null}
 */
export function readKeptApiVersion(dir) {
    try {
        const s = JSON.parse(readFileSync(fileOf(dir), "utf8"));
        const v = Number(s?.apiVersion);
        if (!Number.isSafeInteger(v) || v < VERSION_RANGE[0] || v > VERSION_RANGE[1]) return null;
        return { apiVersion: v, checkedAt: Number(s.checkedAt) || 0, source: s.source ?? null };
    } catch {
        return null;
    }
}

/**
 * Use the kept version for the sessions of this process (synchronous: the login calls it before building a session),
 * and start a background read when the kept one is older than REFRESH_MS. A version below the built-in default is not
 * used (a stale page or cache never moves the engine back).
 *
 * @param {object} [opts]
 * @param {object} [opts.env]
 * @param {string} [opts.dir]
 * @param {() => number} [opts.now]
 * @param {Function} [opts.detect] - the page read (tests)
 * @param {(line: string) => void} [opts.log]
 * @returns {number|null} the version now in use from the web client, or null (the default)
 */
export function applyApiVersion({
    env = process.env,
    dir,
    now = Date.now,
    detect = detectWebApiVersion,
    log = () => {},
} = {}) {
    if (!autoApiVersionOn(env)) {
        useDetectedApiVersion(null);
        return null;
    }
    const kept = readKeptApiVersion(dir);
    const use = kept && kept.apiVersion >= DEFAULT_API_VERSION ? kept.apiVersion : null;
    useDetectedApiVersion(use);
    if (!kept || now() - kept.checkedAt >= REFRESH_MS) void refreshApiVersion({ dir, now, detect, log });
    return use;
}

/**
 * Read Zalo's page now (one read at a time) and keep the result. A failed read keeps what was there and tries again
 * after REFRESH_MS (its time is recorded).
 *
 * @param {object} [opts] - as {@link applyApiVersion}
 * @returns {Promise<number|null>} the version read, or null
 */
export function refreshApiVersion({ dir, now = Date.now, detect = detectWebApiVersion, log = () => {} } = {}) {
    if (inflight) return inflight;
    inflight = (async () => {
        const kept = readKeptApiVersion(dir);
        let found = null;
        try {
            found = await detect();
        } catch {
            found = null;
        }
        const apiVersion = found?.apiVersion ?? kept?.apiVersion ?? null;
        try {
            if (apiVersion)
                writeFileAtomic(
                    fileOf(dir),
                    JSON.stringify({ apiVersion, checkedAt: now(), source: found?.source ?? kept?.source ?? null }) +
                        "\n",
                    { mode: 0o600 },
                );
        } catch {
            // a read-only config dir: the version is used in memory only
        }
        if (found?.apiVersion && found.apiVersion !== kept?.apiVersion)
            log(`[api-version] Zalo's web client announces ${found.apiVersion} (was ${kept?.apiVersion ?? "none"})`);
        if (found?.apiVersion && found.apiVersion >= DEFAULT_API_VERSION) useDetectedApiVersion(found.apiVersion);
        return found?.apiVersion ?? null;
    })().finally(() => {
        inflight = null;
    });
    return inflight;
}
