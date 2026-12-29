/**
 * A second process with an account's database open, for tests of what two processes do to one file
 * (tests/unit/db-process-locks.test.js). It opens the database only with the engine's own functions, on the paths the
 * parent names, and answers every message `{op, ...}` with `{ok, value}` or `{error}`.
 */
import { closeDb, initDb, insertMessage } from "../../src/core/db.js";
import { referencedMedia } from "../../src/core/media-store.js";
import { openDatabase } from "../../src/core/sqlite.js";

const open = [];
const ops = {
    open: ({ file, readonly }) => void open.push(openDatabase(file, { readonly })),
    exec: ({ sql }) => void open[0].exec(sql),
    get: ({ sql }) => open[0].prepare(sql).pluck().get(),
    initDb: ({ file }) => void initDb(file),
    referencedMedia: ({ ownId }) => referencedMedia(ownId).size,
    message: ({ msgId }) =>
        void insertMessage({ msgId, threadId: "t1", senderId: "1", text: "x", timestamp: 1000, type: "text" }),
    closeDb: () => closeDb(),
};

process.on("message", (m) => {
    try {
        process.send({ ok: true, value: ops[m.op](m) });
    } catch (e) {
        process.send({ error: `${e.code ?? ""} ${e.message}` });
    }
});
process.on("disconnect", () => process.exit(0));
process.send({ ok: true });
