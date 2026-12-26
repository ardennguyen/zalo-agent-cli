/**
 * How many commits a piece of work made, read from SQLite's write-ahead log itself: every commit that writes ends with
 * one frame that carries the database's size, and no other frame does. A count, so a slow host cannot change it.
 */
import { readFileSync } from "node:fs";
import { checkpointDb, setWalAutocheckpoint } from "../../src/core/db.js";

const HEADER = 32;
const FRAME_HEADER = 24;

/** The commit frames of the log at `file` (only those of its current generation, which carry the header's salts). */
function commitFrames(file) {
    const wal = readFileSync(file);
    if (wal.length < HEADER) return 0;
    const step = FRAME_HEADER + wal.readUInt32BE(8);
    const salts = wal.subarray(16, 24);
    let commits = 0;
    for (let at = HEADER; at + step <= wal.length; at += step) {
        if (!wal.subarray(at + 8, at + 16).equals(salts)) break;
        if (wal.readUInt32BE(at + 4) !== 0) commits++;
    }
    return commits;
}

/**
 * Run `work` and count its commits to the open database. SQLite's own checkpoints are off meanwhile, so the log keeps
 * every commit of the run.
 *
 * @template T
 * @param {{name: string}} db - the open handle
 * @param {() => Promise<T>|T} work
 * @returns {Promise<{result: T, commits: number}>}
 */
export async function countCommits(db, work) {
    checkpointDb(); // an empty log to start from
    const was = setWalAutocheckpoint(0);
    try {
        const result = await work();
        return { result, commits: commitFrames(`${db.name}-wal`) };
    } finally {
        setWalAutocheckpoint(was);
    }
}
