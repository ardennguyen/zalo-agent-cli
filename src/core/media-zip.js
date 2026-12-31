/**
 * The ZIP of a media clean-up's list (./media-cleanup.js): the files as they were received, a folder for each
 * conversation, in parts that each are a ZIP of their own. Nothing is compressed: photos and videos are already.
 *
 * A part is written under another name and renamed when it is whole, so a broken run leaves the finished parts and goes
 * on with the next one. The parts are not encrypted: they are handed out and deleted soon after.
 */
import { open, rename } from "node:fs/promises";
import { crc32 } from "node:zlib";

/** The most one part holds. A file larger than this gets a part of its own. */
export const PART_BYTES = 2_000_000_000;
/** What the plain ZIP format can say of a size or a place (no ZIP64, for old tools). */
const FORMAT_MOST = 0xffffffff;
/** Files in one part, below the format's 65,535. */
const PART_FILES = 65_000;
/** What an entry takes besides the file: its two headers, and its name twice. */
export const entryOverhead = (name) => 30 + 46 + 2 * Buffer.byteLength(name);

/** A time as ZIP keeps it (UTC, two seconds fine, from 1980 on). */
function dosTime(ms) {
    const d = new Date(Number.isFinite(ms) && ms > 0 ? ms : 0);
    const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
    return {
        time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
        date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    };
}

/** The fields both headers of an entry share, from "version needed" on. */
function common({ time, date, crc, size, name }) {
    const b = Buffer.alloc(26);
    b.writeUInt16LE(20, 0);
    b.writeUInt16LE(0x0800, 2); // the name is UTF-8
    b.writeUInt16LE(0, 4); // stored
    b.writeUInt16LE(time, 6);
    b.writeUInt16LE(date, 8);
    b.writeUInt32LE(crc, 10);
    b.writeUInt32LE(size, 14);
    b.writeUInt32LE(size, 18);
    b.writeUInt16LE(name.length, 22);
    return b;
}

const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
};

/**
 * One part being written.
 *
 * @param {string} file - where it goes when it is whole
 * @param {number} [most] - {@link PART_BYTES}
 */
export async function createZipPart(file, most = PART_BYTES) {
    const partial = `${file}.partial`;
    const fh = await open(partial, "w", 0o600);
    const entries = [];
    let at = 0;
    let central = 22; // the end record
    const write = async (buf, where) => {
        let done = 0;
        while (done < buf.length)
            done += (await fh.write(buf, done, buf.length - done, where === undefined ? at + done : where + done))
                .bytesWritten;
        if (where === undefined) at += buf.length;
    };
    return {
        files: () => entries.length,
        /** Whether files of these names and sizes still go in; the first ones always do. */
        fits(files) {
            const more = files.reduce((sum, f) => sum + f.size + entryOverhead(f.name), 0);
            return !entries.length || (at + central + more <= most && entries.length + files.length <= PART_FILES);
        },
        /**
         * @param {{name: string, at: number, size: number}} f
         * @param {AsyncIterable<Buffer>} chunks - its content
         */
        async add(f, chunks) {
            if (f.size > FORMAT_MOST || at + f.size > FORMAT_MOST) throw new Error("too large for a ZIP");
            const start = at;
            const e = { ...dosTime(f.at), crc: 0, size: f.size, name: Buffer.from(f.name, "utf8") };
            const head = () => Buffer.concat([u32(0x04034b50), common(e), e.name]);
            try {
                await write(head());
                let size = 0;
                for await (const c of chunks) {
                    e.crc = crc32(c, e.crc);
                    size += c.length;
                    await write(c);
                }
                if (size !== f.size) throw new Error("the file is not as long as it says");
                await write(head(), start);
            } catch (err) {
                // Nothing of a file that cannot be read stays in the part.
                at = start;
                await fh.truncate(start);
                throw err;
            }
            entries.push({ ...e, start });
            central += 46 + e.name.length;
        },
        /** Write the list of files and give the part its name; its size. */
        async finish() {
            const start = at;
            for (const e of entries) {
                const rest = Buffer.alloc(14);
                rest.writeUInt32LE(e.start, 10);
                await write(Buffer.concat([u32(0x02014b50), Buffer.from([20, 0]), common(e), rest, e.name]));
            }
            const end = Buffer.alloc(22);
            end.writeUInt32LE(0x06054b50, 0);
            end.writeUInt16LE(entries.length, 8);
            end.writeUInt16LE(entries.length, 10);
            end.writeUInt32LE(at - start, 12);
            end.writeUInt32LE(start, 16);
            await write(end);
            await fh.sync();
            await fh.close();
            await rename(partial, file);
            return at;
        },
        close: () => fh.close().catch(() => {}),
    };
}
