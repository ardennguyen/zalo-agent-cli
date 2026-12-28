/**
 * A zip of empty files with these names.
 *
 * @param {string[]} names
 * @param {string} [comment]
 * @returns {Buffer}
 */
export function zipOf(names, comment = "") {
    const locals = [];
    const index = [];
    let at = 0;
    for (const n of names) {
        const name = Buffer.from(n);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(name.length, 26);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0);
        entry.writeUInt16LE(name.length, 28);
        entry.writeUInt32LE(at, 42);
        locals.push(local, name);
        index.push(entry, name);
        at += local.length + name.length;
    }
    const middle = Buffer.concat(index);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(names.length, 8);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(middle.length, 12);
    end.writeUInt32LE(at, 16);
    end.writeUInt16LE(Buffer.byteLength(comment), 20);
    return Buffer.concat([...locals, middle, end, Buffer.from(comment)]);
}
