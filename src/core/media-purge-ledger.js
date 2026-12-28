/**
 * What the media purges of an account did, on disk (`media-purges.json` in the account's folder), so a purge asked for
 * twice deletes once: its caller names it (`operationId`), and a request that was lost, repeated or cut short by a
 * restart is known by that name.
 *
 * - **Finished** (or cancelled by its caller): the same id gets the recorded report, and nothing is deleted.
 * - **Unfinished** (the process ended, the purge failed, its caller went away): the same id goes on with what is left of
 *   the byte target, never with the whole of it again.
 * - **Written before the files go.** A run records how far it may get ({@link beginMediaPurge} `reserve`) before it
 *   deletes up to there. After a kill, bytes that were allowed and not reported count as freed: it may delete less than
 *   was asked, never more.
 * - A record that cannot be read or written refuses the purge. Dry runs are not recorded.
 * - The newest {@link KEEP} are kept, for {@link KEEP_MS}; an older id is a new purge again.
 *
 * Only the process that holds the account's `daemon.lock` writes it (./media-purge.js).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";
import { getAccountDir } from "./credentials.js";

const FILE = "media-purges.json";
/** How many purges are remembered. */
export const KEEP = 200;
/** For how long. */
export const KEEP_MS = 30 * 86_400_000;
/** The steps a run records its way in, as a part of its byte target: 64 writes at most, whatever the target. */
const PARTS = 64;

const refuse = (code, message) => Object.assign(new Error(message), { code });

/** The recorded purges, newest first. A missing file is none; one that cannot be read is an error. */
function readLedger(ownId) {
    const file = join(getAccountDir(String(ownId)), FILE);
    let text;
    try {
        text = readFileSync(file, "utf8");
    } catch (e) {
        if (e.code === "ENOENT") return [];
        throw refuse("PURGE_RECORD_UNREADABLE", `${FILE} cannot be read (${e.message}): nothing was deleted`);
    }
    try {
        const { purges } = JSON.parse(text);
        if (!Array.isArray(purges) || purges.some((p) => typeof p?.id !== "string")) throw new Error("no list");
        return purges;
    } catch {
        throw refuse(
            "PURGE_RECORD_UNREADABLE",
            `${FILE} in the account's folder is damaged, so which purges ran is not known: nothing was deleted. ` +
                "Look at the stored media, then remove that file",
        );
    }
}

/** Put one purge first in the record, and drop what is too old. */
function save(ownId, entry, now) {
    const rest = readLedger(ownId).filter((p) => p.id !== entry.id && now - p.at < KEEP_MS);
    const purges = [entry, ...rest].slice(0, KEEP);
    writeFileAtomic(join(getAccountDir(String(ownId)), FILE), JSON.stringify({ version: 1, purges }));
}

/**
 * One recorded purge.
 *
 * @param {string} ownId
 * @param {string} id
 * @param {number} [now]
 * @returns {object|null}
 * @throws {Error} code PURGE_RECORD_UNREADABLE
 */
export function recordedMediaPurge(ownId, id, now = Date.now()) {
    return readLedger(ownId).find((p) => p.id === id && now - p.at < KEEP_MS) ?? null;
}

/**
 * Begin a purge, or find what the one of this id did.
 *
 * @param {string} ownId
 * @param {{id: string, before: string, maxBytes: number}} purge
 * @param {() => number} [now]
 * @returns {{report: object}|{resume: {files: number, bytes: number, missing: number, uncounted: number}|null,
 *   reserve: (done: {files: number, bytes: number, missing: number}, next: number) => void,
 *   end: (state: "done"|"cancelled"|"stopped", report: object) => void}} `report`: it ended already;
 *   `resume`: what an unfinished one freed (`uncounted`: bytes a killed run may have freed without saying so)
 * @throws {Error} code PURGE_ID_USED (the id belongs to a purge with other bounds) or PURGE_RECORD_UNREADABLE
 */
export function beginMediaPurge(ownId, { id, before, maxBytes }, now = Date.now) {
    const known = recordedMediaPurge(ownId, id, now());
    if (known && (known.before !== before || known.maxBytes !== maxBytes))
        throw refuse("PURGE_ID_USED", "this operation id belongs to a purge with other bounds: nothing was deleted");
    if (known?.report && (known.state === "done" || known.state === "cancelled")) return { report: known.report };
    let done = { files: known?.files ?? 0, bytes: known?.bytes ?? 0, missing: known?.missing ?? 0 };
    // Still "running" in the record: its process ended without a word, so all it was allowed counts as freed.
    const allowed = known?.state === "running" ? known.reserved : done.bytes + (known?.uncounted ?? 0);
    const uncounted = Math.max(0, allowed - done.bytes);
    let reserved = done.bytes + uncounted;
    const write = (state, report = null) =>
        save(ownId, { id, before, maxBytes, state, at: now(), ...done, uncounted, reserved, report }, now());
    write("running");
    return {
        resume: known ? { ...done, uncounted } : null,
        reserve(so, next) {
            const at = so.bytes + uncounted;
            if (at + next <= reserved) return;
            done = { files: so.files, bytes: so.bytes, missing: so.missing };
            reserved = Math.max(at + next, Math.min(maxBytes, at + Math.ceil(maxBytes / PARTS)));
            write("running");
        },
        // Not called for a purge that failed: what it was allowed stays counted.
        end(state, report) {
            done = { files: report.files, bytes: report.bytes, missing: report.missing };
            reserved = done.bytes + uncounted;
            write(state, report);
        },
    };
}
