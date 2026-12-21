/**
 * The downloaded media of one forgotten conversation (`conv forget`, `zalo_conversation forget`): every file under its
 * folder `media/<threadId>/` in each of the account's media roots, plus any file its rows pointed at elsewhere, then
 * the folder itself and its line in the root's `_conversations.json`.
 *
 * Only whole-conversation forget calls this. Deleting one message removes that message's own file and nothing else
 * (src/core/live-store.js `dropMediaFile`).
 *
 * The rows go first (src/core/db.js `forgetThread`, one transaction) and the files after, so a crash in between leaves
 * files with no row, never a row pointing at a deleted file; forgetting the same threadId again sweeps the folder.
 *
 * In the account's own root every file of the folder is its own. An override root (`--media-dir`, `media.downloadDir`)
 * may be shared by several accounts, and a group's folder there by every account in that group, so there only a
 * sealed file whose header names this account, or a file one of the forgotten rows pointed at, is removed.
 */
import { existsSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAccountDir } from "./credentials.js";
import { referencedMediaPaths } from "./db.js";
import { mediaFileState, mediaPlainSize, readMediaHeader } from "./keystore/media-seal.js";
import { scopeOfDir } from "./keystore/keyring.js";
import { mediaRoots } from "./media-store.js";
import { noteUsageBytes } from "./storage-quota.js";
import { dropConversationIndexEntry, threadFolder } from "./sync-v2/media.js";

/** Every regular file under a folder, however deep. */
function* filesUnder(dir) {
    const stack = [dir];
    while (stack.length) {
        const d = stack.pop();
        let entries;
        try {
            entries = readdirSync(d, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const e of entries) {
            const full = join(d, e.name);
            if (e.isDirectory()) stack.push(full);
            else if (e.isFile()) yield full;
        }
    }
}

/** Remove a folder's empty subfolders and then the folder, if nothing is left in it. True when it is gone. */
function removeEmptyFolders(dir) {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return !existsSync(dir);
    }
    for (const e of entries) if (e.isDirectory()) removeEmptyFolders(join(dir, e.name));
    try {
        rmdirSync(dir);
        return true;
    } catch {
        return false;
    }
}

/** A sealed file whose header names the account (an override root's proof of ownership; no key needed). */
function sealedFor(file, ownId) {
    try {
        return mediaFileState(file) === "sealed" && String(readMediaHeader(file).meta.acct) === String(ownId);
    } catch {
        return false;
    }
}

/**
 * Delete a forgotten conversation's media. Call it after its rows are gone.
 *
 * @param {string} ownId - the account
 * @param {string} threadId
 * @param {{paths?: string[], roots?: Array<{dir: string, own: boolean}>}} [opts] - `paths`: the files the forgotten
 *   rows pointed at (`forgetThread(...).paths`); `roots`: the account's media roots (default {@link mediaRoots})
 * @returns {{files: number, bytes: number, shared: number, failed: number, folders: number, indexEntries: number,
 *   failures: Array<{file: string, reason: string}>}} `files`/`bytes`: what was deleted (bytes before sealing);
 *   `shared`: files a row of another conversation still points at, kept; `folders`: conversation folders removed
 */
export function removeConversationMedia(ownId, threadId, opts = {}) {
    const out = emptyMediaCounts();
    const steps = removeConversationMediaSteps(ownId, threadId, out, opts);
    while (!steps.next().done);
    return out;
}

/** The counts {@link removeConversationMedia} reports, all zero. */
export function emptyMediaCounts() {
    return { files: 0, bytes: 0, shared: 0, failed: 0, folders: 0, indexEntries: 0, failures: [] };
}

/** Files looked at between two yields while a conversation's folders are walked. */
const WALK_STEP = 200;

/**
 * {@link removeConversationMedia} as steps: it yields after every file removed (and every {@link WALK_STEP} files
 * walked), so a daemon can hand its event loop back between them (src/core/group-exit.js). `out` is filled in.
 *
 * @param {string} ownId
 * @param {string} threadId
 * @param {ReturnType<typeof emptyMediaCounts>} out
 * @param {{paths?: string[], roots?: Array<{dir: string, own: boolean}>}} [opts]
 * @returns {Generator<void>}
 */
export function* removeConversationMediaSteps(ownId, threadId, out, { paths = [], roots = mediaRoots(ownId) } = {}) {
    const id = String(threadId);
    // resolved path -> the path as a row may have stored it
    const candidates = new Map();
    for (const p of paths) if (p) candidates.set(resolve(String(p)), String(p));
    const folders = [];
    let walked = 0;
    for (const root of roots) {
        const dir = join(root.dir, threadFolder(id));
        if (!existsSync(dir)) continue;
        folders.push(dir);
        for (const f of filesUnder(dir)) {
            if (++walked % WALK_STEP === 0) yield;
            const key = resolve(f);
            if (candidates.has(key)) continue;
            if (root.own || sealedFor(f, ownId)) candidates.set(key, f);
        }
    }
    // A file a row of another conversation still points at stays (a forward can share one).
    const asStored = [...new Set([...candidates.keys(), ...candidates.values()])];
    const kept = new Set([...referencedMediaPaths(asStored)].map((p) => resolve(p)));
    for (const key of candidates.keys()) {
        if (kept.has(key)) {
            out.shared++;
            continue;
        }
        const size = mediaPlainSize(key);
        if (size === null) continue; // not there (already removed): nothing to count
        try {
            rmSync(key, { force: true });
            out.files++;
            out.bytes += size;
        } catch (e) {
            out.failed++;
            if (out.failures.length < 20) out.failures.push({ file: key, reason: e.message });
        }
        yield;
    }
    for (const dir of folders) if (removeEmptyFolders(dir)) out.folders++;
    const scope = scopeOfDir(getAccountDir(String(ownId)));
    for (const root of roots) {
        try {
            if (dropConversationIndexEntry(root.dir, id, scope)) out.indexEntries++;
        } catch {
            /* an index is a convenience: a name left in it names a folder that is gone */
        }
    }
    // The daemon's usage figure gives back what was removed (no-op outside a daemon).
    if (out.bytes) noteUsageBytes(-out.bytes, { ownId: String(ownId) });
}
