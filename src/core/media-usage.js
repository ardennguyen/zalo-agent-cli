/**
 * Which stored media counts as an account's: the one rule every usage figure, and so every purge, goes by.
 *
 * An account's files can lie in several folders at once. The CLI and `listen` save into the account's own folder
 * (`accounts/<ownId>/media`) or `--media-dir`; the MCP server saves into `media.downloadDir` when one is set. All of
 * them are counted, each folder once: the same folder under another spelling, and one inside another, are one tree.
 *
 * A folder outside the account's may be shared by several accounts, and then belongs to none of them as a whole. A
 * sealed file names its account in a header that needs no key, so there each account counts its own files: summed over
 * a user's or a tenant's accounts, a shared folder is counted once, and another account's files never make this one look
 * over its limit. A file that names nobody (plaintext, not sealed yet) counts in a shared folder for none of them: a
 * figure somebody deletes by is too low in doubt, never too high.
 */
import { readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DATA_DIR, MEDIA_DIR, getAccountDir } from "./credentials.js";
import { mediaFileAccount, mediaFileState, readMediaHeader } from "./keystore/media-seal.js";
import { accountMCPConfig, readMCPConfig, resolveAccountMCPConfig } from "../mcp/mcp-config.js";

/** The version of this rule. A saved usage carries it (`mediaRule`); one without it was measured by 4.8 or older. */
export const MEDIA_RULE = 2;

/** A folder's real path: links resolved, also when its last parts do not exist yet. */
function realDir(dir) {
    const full = resolve(String(dir));
    try {
        return realpathSync.native(full);
    } catch {
        const up = dirname(full);
        return up === full ? full : join(realDir(up), basename(full));
    }
}

const fold = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
/** Whether `dir` is `root` or lies inside it (real paths). */
const inside = (dir, root) => {
    const [d, r] = [fold(dir), fold(root)];
    return d === r || d.startsWith(r.endsWith(sep) ? r : r + sep);
};
const overlap = (a, b) => inside(a, b) || inside(b, a);

/** The folders one account's config and this process name for its media, its own first. */
function rootsOf(ownId, config) {
    const named = [MEDIA_DIR, config?.media?.downloadDir].filter(Boolean);
    return [join(getAccountDir(ownId), "media"), ...named].map(realDir);
}

/**
 * The media folders of every account on this host, one account a step (each reads a file or two).
 *
 * @returns {Generator<void, Map<string, {roots: string[], known: boolean}>>} `known`: false when the account's config
 *   cannot be read, so it may use any folder
 */
export function* hostMediaRootsSteps() {
    const out = new Map();
    let names = [];
    try {
        names = readdirSync(DATA_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
        return out;
    }
    const base = readMCPConfig();
    for (const { name } of names) {
        const own = resolveAccountMCPConfig(base.config, { accountId: name, accountDir: getAccountDir(name) });
        out.set(name, { roots: rootsOf(name, own.config), known: !base.problem && !own.problem });
        yield;
    }
    return out;
}

/** Run steps to their end at once. */
export function drain(steps) {
    for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
    }
}

/**
 * The folders to add up for an account, besides its own one.
 *
 * @param {string} ownId
 * @param {string|null} [mediaRoot] - the folder the caller's server saves into (its `--config` may name another one
 *   than the account's files do). Left out, the account's config has to be readable
 * @returns {string[]} real paths; none lies in another, or in the account's own media folder
 * @throws {Error} `mediaRoot` was left out and the config cannot be read
 */
export function otherMediaRoots(ownId, mediaRoot) {
    const { config, problem } = accountMCPConfig(ownId);
    if (problem && mediaRoot === undefined) throw new Error(problem);
    const [own, ...named] = rootsOf(String(ownId), problem ? null : config);
    const roots = [];
    for (const dir of [...named, ...(mediaRoot ? [realDir(mediaRoot)] : [])]) {
        if (inside(dir, own) || roots.some((r) => inside(dir, r))) continue;
        roots.splice(0, roots.length, ...roots.filter((r) => !inside(r, dir)), dir);
    }
    return roots;
}

/**
 * The walks that add up to an account's media.
 *
 * @param {string} ownId
 * @param {object} o
 * @param {string|null} [o.mediaRoot] - {@link otherMediaRoots}
 * @param {Map<string, {roots: string[], known: boolean}>} o.host - {@link hostMediaRootsSteps}
 * @returns {Array<{dir: string, skipDir?: (dir: string) => boolean, skipFilesOf?: (dir: string) => boolean,
 *   counts?: (account: string|null) => boolean, skipRepairs: true}>} `counts`: absent, every file counts; else it is asked with the
 *   account a file names (null: none)
 */
export function mediaWalks(ownId, { mediaRoot, host }) {
    const id = String(ownId);
    const accountDir = realDir(getAccountDir(id));
    const own = realDir(join(accountDir, "media"));
    const others = [...host].filter(([other]) => other !== id).map(([, o]) => o);
    const shared = (dir) => others.some((o) => !o.known || o.roots.some((r) => overlap(r, dir)));
    const notAnothers = (account) => account === null || account === id;
    const walks = [{ dir: own, skipRepairs: true, ...(shared(own) ? { counts: notAnothers } : {}) }];
    for (const dir of otherMediaRoots(id, mediaRoot)) {
        walks.push({
            dir,
            skipRepairs: true,
            // A folder around the account's own one: that tree has its own walk, uploads and databases their own parts.
            skipDir: (d) => fold(d) === fold(own) || inside(d, join(accountDir, "uploads")),
            skipFilesOf: (d) => fold(d) === fold(accountDir),
            counts: shared(dir) ? (account) => account === id : notAnothers,
        });
    }
    return walks;
}

/** The account a file names, or null: not sealed, damaged, or gone. */
export function accountOfFile(file) {
    try {
        const { acct } = readMediaHeader(file).meta;
        return acct === undefined || acct === null ? null : String(acct);
    } catch {
        return null;
    }
}

/**
 * Whether a file is not this account's to delete: sealed for another account, or not provably its own. Asked right
 * before each media file goes: a row can point into a folder several accounts save to.
 *
 * @param {string} file
 * @param {string} ownId
 * @returns {boolean}
 */
export function anothersFile(file, ownId) {
    try {
        if (mediaFileState(file) !== "sealed") return false;
        return String(readMediaHeader(file).meta.acct) !== String(ownId);
    } catch {
        // A header that cannot be read names nobody: only what lies in the account's own folder is certainly its own.
        return !resolve(file).startsWith(resolve(getAccountDir(String(ownId)), "media") + sep);
    }
}

/** {@link accountOfFile} without holding the event loop. */
export const accountOfFileAsync = (file) => mediaFileAccount(file).catch(() => null);
