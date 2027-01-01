/**
 * Leftover files: stored media that no message of the account uses (a download written twice, a message that went without
 * its file). They count toward the account's usage, and nothing else ever removes them.
 *
 * As Zalo does it: mark, then delete, and deleting is off unless `retention.leftovers` names an age.
 *
 * - **Counted** at most once a day, by the daemon beside its purges (`fleet purge` for a stopped account), and shown as
 *   `leftover: {files, bytes, measuredAt}` in every storage answer. The files messages use are known by name from the
 *   database; only the others are opened, for their header. Folder by folder with a rest between them: the disk may be a
 *   slow one, and the daemon's loop stays free.
 * - **Deleted** at most once a day, only what is older than the days set. The walk that finds them counts every file
 *   anew, from its start to its end, and nothing goes before it is through: an older count, or a walk another process
 *   began, may be of another database. A batch is looked up in the database again right before it goes. Never while
 *   messages are missing: with an empty cache, or when more than half of the account's files look left over, the
 *   database is what is incomplete, and the files may be the only copy.
 * - **Whose file it is:** in the account's own folder every file not sealed for another account; in a folder outside it,
 *   or one other accounts save into, only a file sealed for this account. `media.downloadDir` may be a person's own folder.
 * - **What is no leftover:** a message's extra files (a second attachment, a thumbnail) while the message is here and its
 *   media was not purged, the index files, a file being written or sealed.
 * - **Cut short** (a restart, a stop), a walk that only counts goes on at the folder it had reached, with its sums
 *   (`media-leftovers.json` in the account's folder).
 */
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAccountDir } from "./credentials.js";
import * as cacheDb from "./db.js";
import { isRepairCopy, isSealLeftover, mediaFileMeta } from "./keystore/media-seal.js";
import { anothersFile, hostMediaRootsSteps, mediaWalks } from "./media-usage.js";
import { hdCopyOf } from "./photo-copies.js";
import { DEAD_LINKS_FILE } from "./sync-v2/dead-links.js";
import { stepPause } from "./sync-v2/slices.js";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";

const FILE = "media-leftovers.json";
const DAY_MS = 86_400_000;
/** How long a count is good for, and how long a walk that was cut short may be continued. */
export const COUNT_EVERY_MS = DAY_MS;
/** The rest after each folder, and after each batch of files looked at. */
const REST_MS = 20;
/** Files looked at, or deleted, in one step. */
const BATCH = 50;
/** Files one clean-up deletes at most: the next pass takes the rest. */
const CLEAN_MOST = 20_000;
/** How often a walk writes down where it is. */
const SAVE_EVERY_MS = 5000;
/** The conversation index beside the folders (./media-store.js). */
const INDEX_FILE = "_conversations.json";

/** A file by its folder's and its own name: the same however the way there is spelled (a link, a moved folder). */
const tailOf = (file) => `${basename(dirname(file))}/${basename(file)}`.toLowerCase();

function readState(ownId) {
    try {
        const s = JSON.parse(readFileSync(join(getAccountDir(String(ownId)), FILE), "utf8"));
        return s && typeof s === "object" ? s : {};
    } catch {
        return {}; // never counted, or not readable: counted again
    }
}

const writeState = (ownId, state) =>
    writeFileAtomic(join(getAccountDir(String(ownId)), FILE), JSON.stringify({ version: 1, ...state }));

/**
 * The account's last count.
 *
 * @param {string} ownId
 * @returns {{files: number, bytes: number, measuredAt: string}|null} null: never counted
 */
export function leftoverOf(ownId) {
    const c = readState(ownId).count;
    if (!Number.isFinite(c?.files) || !Number.isFinite(c?.bytes) || !Number.isFinite(c?.at)) return null;
    return { files: c.files, bytes: c.bytes, measuredAt: new Date(c.at).toISOString() };
}

/** The names of every file a row points at; `more()` adds what was stored since. */
async function markUsed(db, pause) {
    let { last } = db.mediaPointersAfter();
    const used = new Set([...db.undatedMediaPaths(), ...db.cloudItemPaths()].map(tailOf));
    let below = null;
    for (;;) {
        const rows = db.storedMediaNewestFirst({ below, limit: 200 });
        if (!rows.length) break;
        below = rows[rows.length - 1];
        for (const r of rows) used.add(tailOf(r.localPath));
        await pause();
    }
    return {
        has: (file) => used.has(tailOf(file)),
        more() {
            const since = db.mediaPointersAfter(last);
            last = since.last;
            for (const r of since.rows) used.add(tailOf(r.localPath));
        },
    };
}

/**
 * The leftover files of one account: {@link createLeftoverJob} `count` and `clean`, one at a time.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {string|null} [args.mediaRoot] - as ./media-usage.js `otherMediaRoots`
 * @param {() => number|null} args.days - `retention.leftovers`; null: delete nothing
 * @param {object} [args.db] - the db module's functions, on the open database
 * @param {object|null} [args.usageCache] - the daemon's usage figure, moved as files go
 * @param {(line: string) => void} [args.log]
 * @param {() => boolean} [args.stopped] - end at the next step; the next walk goes on there
 * @param {() => number} [args.now]
 * @param {() => Promise<void>} [args.rest] - between two folders (tests)
 * @returns {{count: (o?: {force?: boolean}) => Promise<object|null>,
 *   clean: (o?: {dryRun?: boolean}) => Promise<{files: number, bytes: number, reason?: string}>}} `count`: null when it
 *   was not due or did not reach the end; `clean`: what was deleted (`dryRun`: what would be). It rejects when `days` throws; else neither fails
 */
export function createLeftoverJob({
    ownId,
    mediaRoot,
    days,
    db = cacheDb,
    usageCache = null,
    log = () => {},
    stopped = () => false,
    now = Date.now,
    rest = () => new Promise((r) => setTimeout(r, REST_MS)),
}) {
    const id = String(ownId);

    /** Whether a file no row points at is this account's leftover. */
    const isLeftover = async (file, strict) => {
        const meta = await mediaFileMeta(file).catch(() => null);
        const acct = meta?.acct === undefined || meta?.acct === null ? null : String(meta.acct);
        if (strict ? acct !== id : acct !== null && acct !== id) return false;
        const row = meta?.msgId ? db.getMessageById(String(meta.msgId)) : null;
        if (!row) return true;
        if (row.localPath && basename(row.localPath) === basename(file)) return false;
        if (meta.hd && !(Number(meta.att) > 0))
            return !row.localPath || basename(hdCopyOf(row.localPath)) !== basename(file);
        return !((Number(meta.att) > 0 || meta.thumb) && !row.mediaPrunedAt);
    };

    /** Delete a batch, each file looked at once more: nothing runs between the look and the removal. */
    const removeBatch = (files, before, used) => {
        used.more();
        const pointed = db.referencedMediaPaths(files);
        const out = { files: 0, bytes: 0 };
        for (const f of files) {
            try {
                const st = lstatSync(f);
                if (pointed.has(f) || used.has(f) || !st.isFile() || st.mtimeMs >= before || anothersFile(f, id))
                    continue;
                rmSync(f);
                out.files++;
                out.bytes += st.size;
            } catch {
                /* it stays */
            }
        }
        usageCache?.adjust("media", -out.bytes);
        return out;
    };

    /**
     * Walk the account's folders and count every leftover file. With `before`, those last changed before it are
     * listed too; such a walk always begins at the start and leaves no trace.
     *
     * @returns {Promise<{files: number, bytes: number, seen: number, due: Array<{file: string, size: number,
     *   strict: boolean}>, used: object}|null>} null: it did not reach the end
     */
    const walk = async ({ before = null } = {}) => {
        const kind = "count";
        const keep = before === null;
        const due = [];
        const steps = hostMediaRootsSteps();
        let host;
        for (;;) {
            const s = steps.next();
            if (s.done) {
                host = s.value;
                break;
            }
            await stepPause();
        }
        const walks = mediaWalks(id, { mediaRoot, host });
        const roots = walks.map((w) => w.dir);
        const known = keep ? readState(id).run : null;
        const same =
            known?.kind === kind &&
            now() - known.startedAt < COUNT_EVERY_MS &&
            JSON.stringify(known.roots) === JSON.stringify(roots);
        const run = same ? known : { kind, startedAt: now(), roots, root: 0, after: null, files: 0, bytes: 0, seen: 0 };
        const used = await markUsed(db, stepPause);
        let savedAt = now();
        const save = () => {
            savedAt = now();
            if (keep) writeState(id, { ...readState(id), run });
        };
        /** One folder's files; the folders in it too, except for the root's (`deep` false), which are walked by name. */
        const folder = async (dir, w, strict, deep) => {
            if (w.skipDir?.(dir)) return;
            const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
            const names = w.skipFilesOf?.(dir) ? [] : entries.filter((e) => e.isFile()).map((e) => e.name);
            used.more();
            let looked = 0;
            for (const name of names) {
                if (!deep && (name.startsWith(INDEX_FILE) || name.startsWith(DEAD_LINKS_FILE))) continue;
                if (name.endsWith(".tmp") || isSealLeftover(name) || isRepairCopy(name)) continue;
                const file = join(dir, name);
                if (used.has(file)) {
                    run.seen++;
                    continue;
                }
                if (++looked % BATCH === 0) {
                    if (stopped()) return;
                    await rest();
                }
                const st = await lstat(file).catch(() => null);
                if (!st?.isFile() || !(await isLeftover(file, strict))) continue;
                run.seen++;
                run.files++;
                run.bytes += st.size;
                if (before !== null && st.mtimeMs < before) due.push({ file, size: st.size, strict });
            }
            if (deep) for (const e of entries) if (e.isDirectory()) await folder(join(dir, e.name), w, strict, true);
        };
        for (; run.root < walks.length; run.root++, run.after = null) {
            const w = walks[run.root];
            const strict = run.root > 0 || Boolean(w.counts);
            const entries = await readdir(w.dir, { withFileTypes: true }).catch(() => []);
            const units = ["", ...entries.filter((e) => e.isDirectory()).map((e) => e.name)].sort();
            for (const name of units) {
                if (run.after !== null && name <= run.after) continue;
                if (stopped()) {
                    save();
                    return null;
                }
                const at = { files: run.files, bytes: run.bytes, seen: run.seen };
                await folder(name ? join(w.dir, name) : w.dir, w, strict, name !== "");
                if (stopped()) {
                    // This folder is walked again.
                    Object.assign(run, at);
                    save();
                    return null;
                }
                run.after = name;
                if (now() - savedAt >= SAVE_EVERY_MS) save();
                await rest();
            }
        }
        return { files: run.files, bytes: run.bytes, seen: run.seen, due, used };
    };

    const writeCount = ({ files, bytes, seen }, cleaned = readState(id).cleaned) =>
        writeState(id, { count: { files, bytes, seen, at: now() }, ...(cleaned && { cleaned }) });

    const countNow = async ({ force = false } = {}) => {
        const last = readState(id).count;
        if (!force && Number.isFinite(last?.at) && now() - last.at < COUNT_EVERY_MS) return null;
        if (!db.hasMessages()) return null;
        const r = await walk();
        if (!r) return null;
        writeCount(r);
        return leftoverOf(id);
    };

    const cleanNow = async (age, { dryRun = false } = {}) => {
        const none = { files: 0, bytes: 0 };
        const { cleaned } = readState(id);
        if (!dryRun && cleaned?.days === age && now() - cleaned.at < COUNT_EVERY_MS) return none;
        if (!db.hasMessages()) return none;
        const before = now() - age * DAY_MS;
        const found = await walk({ before });
        if (!found) return none;
        writeCount(found);
        if (found.files > found.seen / 2) {
            const reason =
                "more than half of the stored files belong to no message: the message cache looks incomplete";
            log(`[storage] leftover files: nothing deleted, ${reason}`);
            return { ...none, reason };
        }
        if (dryRun) return { files: found.due.length, bytes: found.due.reduce((sum, d) => sum + d.size, 0) };
        // The walk may have taken long: the setting is asked once more, and each file looked at again.
        const due = days() === age ? found.due.slice(0, CLEAN_MOST) : [];
        const gone = { files: 0, bytes: 0 };
        let at = 0;
        for (; at < due.length && !stopped() && db.hasMessages(); at += BATCH) {
            const batch = [];
            for (const d of due.slice(at, at + BATCH)) if (await isLeftover(d.file, d.strict)) batch.push(d.file);
            const r = removeBatch(batch, before, found.used);
            gone.files += r.files;
            gone.bytes += r.bytes;
            await rest();
        }
        const left = { ...found, files: found.files - gone.files, bytes: Math.max(0, found.bytes - gone.bytes) };
        writeCount(left, at >= found.due.length ? { at: now(), days: age } : undefined);
        if (gone.files) log(`[storage] removed ${gone.files} leftover file(s), ${Math.round(gone.bytes / 1024)} KiB`);
        return gone;
    };

    let last = Promise.resolve();
    /** One walk at a time; a walk that fails is told in the log and tried again with the next pass. */
    const alone = (fn, otherwise) => {
        const run = last.then(fn).catch((e) => {
            log(`[storage] looking for leftover files failed: ${e.message}`);
            return otherwise;
        });
        last = run;
        return run;
    };
    return {
        count: (o) => alone(() => countNow(o), null),
        clean: async (o) => {
            const age = days();
            const none = { files: 0, bytes: 0 };
            // Without the setting there is nothing to wait for.
            return age ? alone(() => cleanNow(age, o), none) : none;
        },
    };
}
