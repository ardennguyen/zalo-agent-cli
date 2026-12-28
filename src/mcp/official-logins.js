/**
 * Which of the machine's stored official logins (an OA, a Social API profile, a Zalo Bot of the CLI) one account's
 * `zalo_official` may use.
 *
 * They lie in one folder (`ZALO_OA_DIR`) that every account's server on the machine reads, so on a host that serves
 * several users the agent of one could name the login of another. The rule:
 *
 * - `ZALO_OFFICIAL_LOGINS[_<ownId>]` lists what the account may use: `oa:<--oa-id>`, `social:<--profile>`,
 *   `bot:<--bot>`, separated by commas; `none` for nothing. (`zbs` commands use the OA's login.)
 * - Without it, an installation with no host users (`users/`, `tenants/`: what the admin API of a shared host makes)
 *   reaches every login, as always. A host that has them reaches none.
 *
 * The CLI itself is not limited: who runs it can read the folder.
 */
import { readdirSync } from "node:fs";
import { tenantsDir, usersDir } from "../core/policy-store.js";
import { envForAccount } from "./mcp-config.js";

/** The option that picks the stored login, by command group. */
const SELECTOR = Object.freeze({
    oa: { kind: "oa", option: "oaId", flag: "oa-id" },
    zbs: { kind: "oa", option: "oaId", flag: "oa-id" },
    social: { kind: "social", option: "profile", flag: "profile" },
    bot: { kind: "bot", option: "bot", flag: "bot" },
});

/** Whether this host serves users of its own (made through the admin API or `policy set`). Unreadable counts as yes. */
function servesUsers() {
    return [usersDir(), tenantsDir()].some((dir) => {
        try {
            // The folders' own files (the keyring, the always-on record) are on any installation and name no user.
            return readdirSync(dir).some((f) => f.endsWith(".json") && !f.startsWith(".") && f !== "keyring.json");
        } catch (e) {
            return e.code !== "ENOENT";
        }
    });
}

/**
 * The official logins an account may use.
 *
 * @param {string|null} ownId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]|null} `oa:shop`-like names (empty: none), or null for every login
 */
export function allowedOfficialLogins(ownId, env = process.env) {
    const set = envForAccount("ZALO_OFFICIAL_LOGINS", ownId, env);
    if (set === null) return servesUsers() ? [] : null;
    return set
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== "none");
}

/**
 * Why a command may not run on the login it names, or null when it may.
 *
 * @param {string} path - e.g. "oa msg text"
 * @param {import("commander").Command} cmd
 * @param {object} opts - the parsed options, defaults included
 * @param {string[]|null} allowed - from {@link allowedOfficialLogins}
 * @returns {string|null}
 */
export function officialLoginRefusal(path, cmd, opts, allowed) {
    if (allowed === null) return null;
    const { kind, option, flag } = SELECTOR[path.split(" ")[0]];
    const has = allowed.length ? `It may use: ${allowed.join(", ")}.` : "It may use none.";
    const ask = "The operator of this server sets them in ZALO_OFFICIAL_LOGINS.";
    if (!cmd.options.some((o) => o.attributeName() === option)) {
        return `'${path}' acts on every stored login, and this account may use only its own. ${has} ${ask}`;
    }
    const name = opts[option];
    if (name === undefined || name === "") return `Name the login with the option '${flag}'. ${has} ${ask}`;
    if (allowed.includes(`${kind}:${name}`)) return null;
    return `This account may not use the official login '${kind}:${name}'. ${has} ${ask}`;
}
