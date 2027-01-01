import { mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname } from "node:path";
import { isOpenOn, openDatabase, openWriterConnection, writerSecretsOf } from "./sqlite.js";
import { assertLeaseCurrent } from "./fleet-lease.js";
import { albumOf } from "./album.js";
import { DAEMON_WRITE_WAIT_MS, installBusyWaits, isBusyError } from "./busy-wait.js";
import { stripVietnamese } from "../utils/vn-text.js";
import {
    DEVICE_PATH_TYPES,
    OUTDATED_TYPES,
    classifyStored,
    extractSyncText,
    isDevicePath,
    isPathName,
    liveEndOf,
} from "../zalo/transfer-sync/message-types.js";
import { dmTitle, preferredNameFor } from "./contact-names.js";
import { OPAQUE_ID, idPairs, isNameId, namedIdsIn, underLive, withTagIds } from "./opaque-ids.js";
import { deriveDataKey, readKeyring, scopeOfDir } from "./keystore/keyring.js";
import { readStorageFile } from "./keystore/config.js";
import {
    RowIntegrityError,
    checkRow,
    ephemeralRowMacKey,
    installRowMac,
    registerRowMacFunction,
    verifyOnReadMode,
    verifyRows,
} from "./row-mac.js";

let db;
/** The open database's row-MAC keys (./row-mac.js): the current one, and how to get retired ones. */
let rowMacKeys = null;
/** Is the search index of the open database complete? Reset by {@link initDb}. */
let searchReady = false;
/**
 * The retention floor (`sync_state.retentionFloor`, epoch ms): the quota/retention purge (./storage-quota.js) deleted
 * every message at or before it, and no writer may store one there again: a re-sync or a history fetch would
 * otherwise bring back what was purged.
 */
let retentionFloor = 0;
/** Bumped whenever a database is opened or closed, so per-account caches elsewhere know to reload. */
let dbGeneration = 0;
/** How long one search may spend building the index before it answers by scanning. */
let searchBudgetMs = 2000;
/** Told how the first search's preparation is going (a command shows it; nothing else needs to). */
let searchProgress;

/**
 * Change how a search prepares its index: how much it may build per search (default 2 s; 0 builds nothing, so every
 * search scans), and who is told of progress.
 *
 * @param {{budgetMs?: number, onProgress?: ((p: {phase: string, done: number, total: number|null}) => void)|null}} opts
 */
export function configureSearchIndex({ budgetMs, onProgress } = {}) {
    if (Number.isFinite(budgetMs)) searchBudgetMs = budgetMs;
    if (onProgress !== undefined) searchProgress = onProgress ?? undefined;
}

/**
 * The client-side id a message's sender generated, read out of raw_data. Guarded with json_valid() because an older
 * writer stored the bare content string in raw_data on six figures of rows, and an unguarded json_extract over this
 * table raises "malformed JSON". Indexed (idx_messages_cli): a lookup by this expression must be written exactly
 * this way to use the index.
 */
const CLIENT_ID_EXPR = "CASE WHEN json_valid(raw_data) THEN json_extract(raw_data, '$.cliMsgId') END";

/**
 * A message's id as a number when the message counts as unread for whoever has not read up to it: not removed, not
 * marked by Zalo as not counting (`countUnread` 0), and with an id of Zalo's own (digits). NULL otherwise. The indexes
 * below hold it, so a query must use this very text to be answered by them.
 */
const COUNTED_ID_EXPR = `(CASE WHEN COALESCE(type, '') != 'deleted'
  AND instr(COALESCE(raw_data, ''), '"countUnread":0') = 0
  AND msgId NOT GLOB '*[^0-9]*' AND msgId != '' THEN CAST(msgId AS INTEGER) END)`;
/** A message that names somebody (`mentions` with an entry, as JSON.stringify writes it). */
const HAS_MENTIONS_EXPR = `instr(COALESCE(raw_data, ''), '"mentions":[{') > 0`;
/** A message marked important or urgent (`urgency`, written only then). */
const HAS_URGENCY_EXPR = `instr(COALESCE(raw_data, ''), '"urgency":') > 0`;
const ASKS_EXPR = `(${HAS_MENTIONS_EXPR} OR ${HAS_URGENCY_EXPR})`;
const SQL_INTEGER_MAX = 2n ** 63n - 1n;
/** Ids as one parameter, which `json_each` reads as rows. */
const idList = (ids) => JSON.stringify([...new Set([...ids].map(String))]);

/** A message id as an SQLite integer (a longer one: the largest there is, as CAST gives). */
const sqlInteger = (id) => {
    const n = BigInt(id);
    return n > SQL_INTEGER_MAX ? SQL_INTEGER_MAX : n;
};

/** A message text as the `text_norm` column holds it: folded, or null when the message has no text. */
function foldedText(text) {
    return text === undefined || text === null ? null : stripVietnamese(text);
}

/**
 * Add a column an older version's table has not. Only a missing one asks for the file, and one that cannot be added (the
 * database held by another process) fails the opening: this version must not run without it.
 *
 * @param {string} table
 * @param {string} column - its name and type
 */
function addColumn(table, column) {
    const name = column.split(" ")[0];
    const there = () => db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, name);
    if (there()) return;
    try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    } catch (e) {
        // Another process that opened the database at the same moment may have added it.
        if (!there()) throw e;
    }
}

/**
 * Open (creating if needed) the account's message cache and bring its schema up to date. The account is the folder
 * the file is in (`accounts/<ownId>/zalo.db`): its key comes from that account's keyring.
 *
 * The same database again (a daemon's start, then its SyncManager, then every restore) is the connection that is open:
 * no second one, no schema work that would have to wait for another process.
 *
 * @param {string} dbPath
 * @param {{freeFirst?: boolean}} [o] - `freeFirst`: ask for the file before the schema work, so that one another process
 *   holds is found out at once (`SQLITE_BUSY`, {@link initDbWhenFree}) and not after a wait per statement
 * @returns {import("better-sqlite3-multiple-ciphers").Database}
 * @throws {import("./keystore/container.js").KeystoreError} when the database's key cannot be had (fail closed)
 */
export function initDb(dbPath, { freeFirst = false } = {}) {
    if (isOpenOn(db, dbPath)) {
        // After a rekey in this process the keys are read anew.
        const keyId = rowMacKeys?.keyId;
        if (keyId && rowMacKeysFor(dbPath).keyId === keyId) return db;
    }
    const before = db;
    try {
        return openAndUpgrade(dbPath, freeFirst);
    } catch (e) {
        // Never a connection whose schema was left half done.
        if (db !== before) {
            db.close();
            db = undefined;
            dbGeneration++;
        }
        throw e;
    }
}

/** How long a start asks for the file before it says that another process holds it. */
const FREE_TRY_MS = 1000;
/** How long a start waits for a database another process holds, before it ends (and is started again, to wait again). */
const START_WAIT_MS = 30 * 60_000;

/**
 * {@link initDb} for a daemon's start: while another process holds the database (a backup reads it on a network
 * filesystem) it waits, and says so, instead of ending. To be called before the login, so that a start that has to wait,
 * or gives up, does not log in for nothing.
 *
 * @param {string} dbPath
 * @param {{log?: (line: string) => void, maxMs?: number, stepMs?: number}} [o]
 * @returns {Promise<import("better-sqlite3-multiple-ciphers").Database>}
 * @throws {Error} `SQLITE_BUSY` when it was still held after `maxMs`
 */
export async function initDbWhenFree(
    dbPath,
    { log = (l) => console.error(l), maxMs = START_WAIT_MS, stepMs = 2000 } = {},
) {
    const began = Date.now();
    let said = 0;
    for (;;) {
        try {
            const opened = initDb(dbPath, { freeFirst: true });
            if (said) log(`the message database is free after ${Math.round((Date.now() - began) / 1000)} s: starting`);
            return opened;
        } catch (e) {
            if (!isBusyError(e)) throw e;
            const waited = Date.now() - began;
            if (waited >= maxMs) {
                throw Object.assign(
                    new Error(
                        `another process has held the message database (${dbPath}) for ${Math.round(waited / 1000)} s ` +
                            "(a backup, an export or a check?): the start gave up before logging in",
                    ),
                    { code: e.code, cause: e },
                );
            }
            if (!said || Date.now() - said >= 60_000) {
                said = Date.now();
                log(
                    `waiting for the message database: another process holds it (a backup, an export or a check of ` +
                        `${dbPath}?). No login until it is free; the start gives up after ${Math.round(maxMs / 60_000)} min`,
                );
            }
            await new Promise((r) => setTimeout(r, stepMs));
        }
    }
}

function openAndUpgrade(dbPath, freeFirst) {
    // A fresh login has no accounts/<ownId>/ yet: only a daemon taking its
    // lock (lock.js) used to create it, so every command that opened the
    // cache before a listener had ever run crashed (sync-cloud, live
    // 2026-09-30: "Cannot open database because the directory does not exist").
    mkdirSync(dirname(dbPath), { recursive: true });
    // Encrypted at rest (SQLCipher, keyed from the account's data key; src/core/sqlite.js). A plaintext database from
    // 2.x is encrypted here, once, before anything reads it. WAL and secure_delete are set by the opener.
    db = openDatabase(dbPath);
    busyWaits = installBusyWaits(db);
    // A daemon opens the file more than once (SyncManager does too): the limit is the process's, not one connection's.
    applyBusyLimit();
    dbGeneration++;
    if (freeFirst) {
        const usual = db.pragma("busy_timeout", { simple: true });
        db.pragma(`busy_timeout = ${FREE_TRY_MS}`);
        db.exec("BEGIN EXCLUSIVE");
        db.exec("COMMIT");
        db.pragma(`busy_timeout = ${usual}`);
    }
    // Row MACs (./row-mac.js): the triggers that keep them call this function, so it is registered before any
    // statement below that could fire one.
    rowMacKeys = rowMacKeysFor(dbPath);
    registerRowMacFunction(db, rowMacKeys.current);

    // Create tables
    db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      msgId TEXT PRIMARY KEY,
      threadId TEXT,
      senderId TEXT,
      senderName TEXT,
      text TEXT,
      timestamp INTEGER,
      type TEXT,
      raw_data TEXT,
      localPath TEXT,
      has_attachment INTEGER DEFAULT 0,
      msgStatus INTEGER,
      mediaPrunedAt INTEGER,
      mediaGoneAt INTEGER
    );

    CREATE TABLE IF NOT EXISTS threads (
      threadId TEXT PRIMARY KEY,
      type TEXT,
      name TEXT,
      lastUpdate INTEGER,
      sync_timestamp INTEGER DEFAULT 0,
      respondedByMe INTEGER,
      lastGlobalId TEXT,
      lastClientId TEXT,
      leftAt INTEGER,
      deleteMarkerAt INTEGER
    );

    CREATE TABLE IF NOT EXISTS contacts (
      userId TEXT PRIMARY KEY,
      name TEXT,
      phone TEXT
    );

    -- Small key/value store for sync bookkeeping: lastConnectedAt,
    -- lastDisconnectedAt, lastFullSyncAt, etc. One row per key, per-account
    -- (this whole DB file is already per-account under accounts/<ownId>/zalo.db).
    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    -- Tracks time windows where we know (or suspect) messages may have been
    -- missed (id/convId/fromTs/toTs/reason/status), kept account-wide rather than per-conversation, since
    -- pullMobileMsg/getCrossDB operate on the whole account, not a single thread.
    CREATE TABLE IF NOT EXISTS sync_gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fromTs INTEGER,
      toTs INTEGER,
      reason TEXT,
      status TEXT DEFAULT 'pending',
      createdAt INTEGER,
      resolvedAt INTEGER
    );

    -- What the phone-backed restore has settled, per conversation partition (oneone/<id> or group/<id>):
    -- the window [fromTs, toTs] it asked for, and whether that is done, failed or still pending. This is
    -- what lets a run that was killed pick up where it stopped, lets a later run ask only for what came
    -- after the last one, and keeps a partly failed run from counting as a success. The ids are the phone's
    -- opaque conversation ids, never a real thread id.
    CREATE TABLE IF NOT EXISTS sync_ranges (
      partition TEXT PRIMARY KEY,
      fromTs INTEGER NOT NULL,
      toTs INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      updatedAt INTEGER NOT NULL
    );

    -- Board items: notes ("Ghi chú"), pinned messages and polls. These are NOT
    -- in the transfer-sync message stream at all — Zalo keeps them behind
    -- /api/board/list, one call per thread — so they are synced separately and
    -- stored here. boardType mirrors Zalo's board types: 1=Note, 2=PinnedMessage,
    -- 3=Poll. The id column is scoped by thread because item ids repeat across
    -- threads. (No backticks anywhere in this SQL: it sits inside a JS template
    -- literal, so one would close it and break the whole module.)
    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      threadId TEXT,
      threadType TEXT,
      boardType INTEGER,
      itemId TEXT,
      title TEXT,
      creatorId TEXT,
      createTime INTEGER,
      editTime INTEGER,
      startTime INTEGER,
      duration INTEGER,
      repeat INTEGER,
      emoji TEXT,
      color INTEGER,
      raw_data TEXT,
      sync_timestamp INTEGER
    );

    -- Reminders ("Nhắc hẹn"). Also out-of-stream: /api/board/oneone/list for
    -- DMs, /api/board/listReminder for groups. The conversation *events* that
    -- announce them do arrive as messages (msgType 24), but the reminder
    -- objects themselves only exist here.
    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      reminderId TEXT,
      threadId TEXT,
      threadType TEXT,
      title TEXT,
      creatorId TEXT,
      createTime INTEGER,
      editTime INTEGER,
      startTime INTEGER,
      duration INTEGER,
      repeatMode INTEGER,
      emoji TEXT,
      color INTEGER,
      eventType INTEGER,
      raw_data TEXT,
      sync_timestamp INTEGER
    );

    -- zCloud / "Cloud cua toi" media index. Populated from the cloud verify
    -- queue (cmd 621 -> /cloudmedia/queue/pc/verify) and from the per-thread
    -- media store, and keyed by Zalo's noiseId. Each row records where the
    -- backup lives and the per-item encryptKey; the blob itself stays on
    -- Zalo's side until something fetches and decrypts it.
    CREATE TABLE IF NOT EXISTS cloud_items (
      noiseId TEXT PRIMARY KEY,
      threadId TEXT,
      msgId TEXT,
      msgType INTEGER,
      mediaType INTEGER,
      cloudUrl TEXT,
      encryptKey TEXT,
      checksum TEXT,
      mediaSize INTEGER,
      timestamp INTEGER,
      localPath TEXT,
      raw_data TEXT,
      sync_timestamp INTEGER
    );

    -- Reactions. NOT in the mobile sync payload at all -- the Sync2 protobuf
    -- has no reaction field. They are NOT unrecoverable, though: the socket
    -- serves them on cmd 610 (1-1) and 611 (group), which is how a client shows
    -- them after a fresh login, so they arrive either live (cmd 612) or from
    -- the sync-reactions command. (No backticks in this SQL: it sits inside a
    -- JS template literal, so one would close it and break the module.)
    --
    -- Keyed by (msgId, userId, ICON), because Zalo ACCUMULATES: one person can
    -- hold several different reactions on the same message at once, and all of
    -- them are displayed. Confirmed against the app -- three icons sent to one
    -- message show as three. A (msgId, userId) key kept only the last one and
    -- silently discarded the rest.
    CREATE TABLE IF NOT EXISTS reactions (
      id TEXT PRIMARY KEY,
      msgId TEXT,
      threadId TEXT,
      userId TEXT,
      icon TEXT,
      rType INTEGER,
      source TEXT,
      timestamp INTEGER,
      -- How many times this person tapped this icon, and which taps those were (JSON, upsertReaction).
      count INTEGER NOT NULL DEFAULT 1,
      seen TEXT
    );

    -- Conversation-level state: pinned, unread-marked. Like reactions, none of
    -- this travels in the sync payload; it comes from REST reads and live
    -- events. Applies to 1-1 conversations as much as to groups.
    CREATE TABLE IF NOT EXISTS conv_state (
      threadId TEXT PRIMARY KEY,
      pinned INTEGER,
      pinnedAt INTEGER,
      unreadMarked INTEGER,
      unreadMarkedAt INTEGER,
      updatedAt INTEGER
    );

    -- Whose the ids of the phone's copies are (./opaque-ids.js). uid NULL: to be found out; asked: how often Zalo was
    -- asked in vain; byName: Zalo did not tell, a group had one member of the tag's name. threadId, name: where a
    -- message tags them, and as whom.
    CREATE TABLE IF NOT EXISTS opaque_ids (
      id TEXT PRIMARY KEY,
      uid TEXT,
      asked INTEGER NOT NULL DEFAULT 0,
      byName INTEGER NOT NULL DEFAULT 0,
      threadId TEXT,
      name TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_opaque_ids_open ON opaque_ids(asked) WHERE uid IS NULL;

    -- When somebody was first seen joining a group: a tag from before that does not mean them.
    CREATE TABLE IF NOT EXISTS group_joins (
      threadId TEXT,
      userId TEXT,
      at INTEGER NOT NULL,
      PRIMARY KEY (threadId, userId)
    ) WITHOUT ROWID;

    -- The checks and clean-ups of stored media (./media-cleanup.js), and the exact list of files each one goes by.
    CREATE TABLE IF NOT EXISTS media_cleanups (
      id TEXT PRIMARY KEY,
      createdAt INTEGER NOT NULL,
      record TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS media_cleanup_items (
      cleanupId TEXT,
      n INTEGER,
      threadId TEXT,
      place TEXT,
      bytes INTEGER NOT NULL,
      outcome TEXT,
      item TEXT NOT NULL,
      PRIMARY KEY (cleanupId, n)
    ) WITHOUT ROWID;
    -- What a list comes to, without reading its files.
    CREATE INDEX IF NOT EXISTS idx_media_cleanup_sums ON media_cleanup_items(cleanupId, place, outcome, bytes);

    CREATE INDEX IF NOT EXISTS idx_reactions_msg ON reactions(msgId);
    CREATE INDEX IF NOT EXISTS idx_reactions_msg_user ON reactions(msgId, userId);
    CREATE INDEX IF NOT EXISTS idx_reactions_thread ON reactions(threadId);
    CREATE INDEX IF NOT EXISTS idx_cloud_thread ON cloud_items(threadId);
    CREATE INDEX IF NOT EXISTS idx_cloud_msg ON cloud_items(msgId);
    CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages(threadId, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_attach ON messages(has_attachment) WHERE has_attachment = 1;
    -- The repairs below run on every open. With the cache encrypted (SQLCipher) a full scan of messages decrypts every
    -- page, about 0.7 s per 100,000 messages, and there were four of them: these two indexes answer all four.
    CREATE INDEX IF NOT EXISTS idx_messages_type ON messages(type);
    CREATE INDEX IF NOT EXISTS idx_messages_sender_thread ON messages(senderId, threadId);
    -- Without this, every lookup by client id read and parsed the JSON of every row of the thread: 190 ms per
    -- message on a 42,000-row thread, which stalled the event loop for minutes during a restore and got the
    -- socket closed (1006).
    CREATE INDEX IF NOT EXISTS idx_messages_cli ON messages((${CLIENT_ID_EXPR}), threadId);
    CREATE INDEX IF NOT EXISTS idx_board_thread ON board_items(threadId, boardType);
    CREATE INDEX IF NOT EXISTS idx_reminders_thread ON reminders(threadId);
  `);

    // Migration for existing DBs
    addColumn("messages", "localPath TEXT");
    addColumn("messages", "has_attachment INTEGER DEFAULT 0");
    addColumn("threads", "sync_timestamp INTEGER DEFAULT 0");
    // Conversation-round fields from the mobile sync. Nullable: the listener
    // never learns them, so only a transfer sync fills them in.
    addColumn("threads", "respondedByMe INTEGER");
    addColumn("threads", "lastGlobalId TEXT");
    addColumn("threads", "lastClientId TEXT");
    // Sync2.Message.MessageStatus: 0 unspecified, 1 fail, 2 sending, 3 sent,
    // 4 received, 5 seen. The mobile sync carries this per message -- it is the
    // only place delivery/read state arrives -- so it gets a real column rather
    // than living unnamed inside raw_data.
    addColumn("messages", "msgStatus INTEGER");
    // When media was deliberately pruned. Pruning clears localPath, which would
    // otherwise put the row straight back in the download queue -- so the next
    // sync would re-fetch exactly what was just deleted on purpose. This marks
    // the decision so automatic fetches skip it.
    addColumn("messages", "mediaPrunedAt INTEGER");
    // Who had it cleaned, as the caller named them (./media-cleanup.js); NULL when a rule or a purge removed it.
    addColumn("messages", "mediaCleanedBy TEXT");
    // When a media download sorted a row's file as gone: past the CDN's window by its age and not in the local zCloud
    // index. Like mediaPrunedAt it keeps the row out of the automatic queue, so a later run spends nothing on it; a
    // run that re-checks (zCloud, every age) still sees it.
    addColumn("messages", "mediaGoneAt INTEGER");
    // The rows that point at a downloaded file, a few hundred of several hundred thousand: what the media migration
    // (media-store.js referencedMedia) and the retention purge (getDownloadedMediaBefore) read, on a daemon's own
    // thread. Without it each was a walk of the whole table, which on the encrypted database (every page decrypted and
    // checked) MEASURED 1.8 s and 2.5 s on 436,000 rows: an event-loop stall the socket felt. Built once (about 2 s on
    // that database, here at the start, before any socket is open).
    db.exec("CREATE INDEX IF NOT EXISTS idx_messages_localpath ON messages(timestamp) WHERE localPath IS NOT NULL");
    // The text a search matches: `text` folded the way Zalo folds it (lowercase, Vietnamese vowels to
    // bare letters, đ to d; src/utils/vn-text.js). Kept by the message writers below. Rows written before the column
    // existed are filled in, and the indexes a search wants are built, the first time a search runs
    // ({@link ensureSearchIndex}): adding a column is instant, building an index on 400,000 messages is not, and no
    // other command should pay for it.
    addColumn("messages", "text_norm TEXT");
    // What the zCloud queue needs to apply a removal: `zKey` (`cliMsgId_conversation_sender`, the key a remove entry
    // names its victims by), `seenAt` (the start time of the last walk that listed the item, for a full walk's sweep)
    // and the key/algorithm versions the item's `encryptInfo` carries. All nullable; `sync-cloud` fills the first two
    // for rows written before they existed.
    for (const col of ["zKey TEXT", "seenAt INTEGER", "keyVersion INTEGER", "algoVersion INTEGER"]) {
        addColumn("cloud_items", col);
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_cloud_zkey ON cloud_items(zKey)");
    // The fold as an SQL function, for the rows that have none yet.
    db.function("vn_strip", { deterministic: true }, (s) =>
        s === null || s === undefined ? null : stripVietnamese(s),
    );
    searchReady = false;
    // An older listener stored the raw live msgType as the row type, so
    // removals landed as 'chat.undo'/'chat.delete' and media as
    // 'chat.photo'/'share.file'/... Every query keyed on the shared vocabulary
    // (starting with the removal ones) is short by exactly those rows, so
    // normalize them once. Idempotent: matches only the legacy spellings.
    try {
        db.prepare(
            `UPDATE messages SET type = CASE type
               WHEN 'chat.undo' THEN 'deleted'
               WHEN 'chat.delete' THEN 'deleted'
               WHEN 'webchat' THEN 'text'
               WHEN 'chat.photo' THEN 'photo'
               WHEN 'chat.video.msg' THEN 'video'
               WHEN 'share.file' THEN 'file'
               WHEN 'chat.gif' THEN 'gif'
               WHEN 'chat.sticker' THEN 'sticker'
               WHEN 'chat.voice' THEN 'voice'
               WHEN 'chat.doodle' THEN 'doodle'
               WHEN 'chat.ecard' THEN 'card'
               WHEN 'chat.recommended' THEN 'link'
               WHEN 'chat.link' THEN 'link'
               -- msgType 18 had no sync mapping, so the same shared location
               -- was stored as 'location' by the listener and 'type_18' by a
               -- mobile sync. The classifier now agrees; these are the rows
               -- written before it did.
               WHEN 'type_18' THEN 'location'
               -- zinstant content (a bank card): msgType 24 from a sync, stored
               -- under its raw live spelling until the live map learned it.
               WHEN 'chat.webcontent' THEN 'event'
               -- msgType 2 is a doodle: live says chat.doodle for the same message.
               WHEN 'type_2' THEN 'doodle'
               -- Stored under Zalo's own names until the maps learned them.
               WHEN 'chat.livelocation' THEN 'live_location'
               WHEN 'type_32' THEN 'live_location'
               WHEN 'chat.sync.theme' THEN 'theme'
               WHEN 'type_29' THEN 'theme'
               ELSE type END
             WHERE type IN ('chat.undo','chat.delete','webchat','chat.photo','chat.video.msg','share.file',
                            'chat.gif','chat.sticker','chat.voice','chat.doodle','chat.ecard',
                            'chat.recommended','chat.link','type_18','chat.webcontent','type_2',
                            'chat.livelocation','type_32','chat.sync.theme','type_29')`,
        ).run();
    } catch {
        /* a fresh database has nothing to normalize */
    }
    // Voice notes a mobile sync stored before msgType 6 was mapped. The row
    // type alone is not enough: the downloader keys on the kind stored INSIDE
    // each attachment, and that also read type_6 -- so without rewriting it
    // (and has_attachment) the audio would stay unfetchable forever.
    try {
        db.prepare(
            "UPDATE messages SET type = 'voice', " +
                "raw_data = json_set(raw_data, '$.attachments[0].kind', 'voice'), " +
                "has_attachment = CASE WHEN json_extract(raw_data, '$.attachments[0].url') IS NOT NULL " +
                "THEN 1 ELSE has_attachment END " +
                "WHERE type = 'type_6' AND json_valid(raw_data)",
        ).run();
    } catch {
        /* nothing to repair */
    }
    // Repair threads an earlier listener downgraded to "dm" (see the sticky
    // type rule in upsertThread). The evidence is a group event the LISTENER
    // saw (a `ge:` row, written only for cmd 601 group controls). It used to be
    // any `group_event` row, but that type is also a pin notice
    // (msginfo.actionlist), which a 1-1 carries too: measured live 2026-09-30,
    // pinning a message in a DM flipped the DM to "group" here on every open,
    // and every default-typed command on it then went out as a group command.
    try {
        db.prepare(
            "UPDATE threads SET type = 'group' WHERE type = 'dm' AND threadId IN " +
                "(SELECT threadId FROM messages WHERE type = 'group_event' AND msgId LIKE 'ge:%')",
        ).run();
    } catch {
        /* no messages table yet, or nothing to repair */
    }
    // Heal a 1-1 that rule (or anything else) wrongly made a group. In a DM the
    // conversation id IS the other person's uid, so a real message sent by the
    // conversation id itself proves a 1-1; a group id never sends one. System
    // lines are excluded: their sender is whoever acted.
    try {
        db.prepare(
            // EXISTS per group thread (by idx_messages_sender_thread), not IN over a scan of every message.
            "UPDATE threads SET type = 'dm' WHERE type = 'group' AND EXISTS " +
                "(SELECT 1 FROM messages m WHERE m.senderId = threads.threadId AND m.threadId = threads.threadId " +
                "AND m.msgId NOT LIKE 'ge:%' AND COALESCE(m.type, '') NOT IN ('group_event', 'event', 'poll_event', 'deleted'))",
        ).run();
    } catch {
        /* no messages table yet, or nothing to heal */
    }
    // When the conversation stopped being ours: dispersed, deleted, or we were
    // removed. Nothing else records this, so without it a vanished group keeps
    // its messages and media forever with no code path that would revisit them.
    addColumn("threads", "leftAt INTEGER");
    // The cutoff `msg history` honors, split out of leftAt. leftAt used to be
    // both "this conversation is not ours" and "nothing at or before this
    // comes back from history". The first is now cleared when the account is
    // seen in the conversation again; the second must not be -- a DM you
    // deleted keeps its old messages deleted after the contact writes again.
    // Copied once, in the same transaction that adds the column: from then on
    // leftAt is also set by a conversation list, which is not a deletion and
    // must never become a cutoff.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('threads') WHERE name = 'deleteMarkerAt'").get()) {
        db.transaction(() => {
            db.exec("ALTER TABLE threads ADD COLUMN deleteMarkerAt INTEGER");
            db.exec("UPDATE threads SET deleteMarkerAt = leftAt WHERE leftAt IS NOT NULL");
        })();
    }
    // Why a group stopped being ours (./group-exit.js): leave, removed, blocked or disbanded. Set with leftAt by a
    // group exit only; a conversation list or `conv delete` leaves it null. While it is set, only a `join` naming us
    // (or a message dated after leftAt) brings the group back.
    addColumn("threads", "goneReason TEXT");
    // The read watermark: the newest message this account has read in the
    // conversation, on any device, as the server reports it (./read-state.js).
    // Nullable: nothing is known until the listener sees a report.
    addColumn("conv_state", "lastReadMsgId TEXT");
    addColumn("conv_state", "lastReadTs INTEGER");
    // Unread reactions (./read-state.js): the newest reaction someone else made in the conversation (its own msgId,
    // from the reaction pushes) and the newest one reported seen (cmd 613 clearUnreads). `conv read` sends
    // react_seen when the first is newer than the second.
    addColumn("conv_state", "reactUnreadId TEXT");
    addColumn("conv_state", "reactSeenId TEXT");
    // Archived ("Other"), muted until (epoch ms, -1 until unmuted, 0 not muted), what a mute lets through (bits: 1 a
    // mention of the account, 2 one of everyone, 4 reminders) and the auto-delete time (ms, 0 off), as
    // the account's own lists say (./conversation-state.js). Nullable: a row without one was in no list that was read.
    for (const column of CONV_FACETS) {
        addColumn("conv_state", `${column} INTEGER`);
    }
    // Repeated taps of one icon by one person count, as in Zalo; a row from before counts as one tap (upsertReaction).
    addColumn("reactions", "count INTEGER NOT NULL DEFAULT 1");
    addColumn("reactions", "seen TEXT");
    // Messages deleted for this account ("delete for me"), by id only (owner, 2026-11-30): Zalo removes such a message
    // outright, so the row goes too; this guard keeps a sync or a history fetch from writing it back. No content, sender
    // or time of the message is kept.
    db.exec(
        "CREATE TABLE IF NOT EXISTS removed_messages (msgId TEXT PRIMARY KEY, threadId TEXT, cliMsgId TEXT, removedAt INTEGER)",
    );
    // End-to-end encrypted messages stored without their text (./e2ee-notice.js), by id only: a count for the client
    // without a walk of every message. A row whose text a later sync brought is no longer counted (countUnreadable).
    db.exec("CREATE TABLE IF NOT EXISTS unreadable_messages (msgId TEXT PRIMARY KEY, at INTEGER)");
    // The messages whose files the repair of zCloud files (./cloud-tail-repair.js) read and is done with; empty once all is.
    db.exec("CREATE TABLE IF NOT EXISTS cloud_tails_settled (msgId TEXT PRIMARY KEY) WITHOUT ROWID");
    // When each user was last online, as the listener hears it (602 online_status) (./last-online.js). Read by
    // `friend last-online --cached` and zalo_friend `last_online` with `cached`, without a request.
    db.exec(
        "CREATE TABLE IF NOT EXISTS last_online (userId TEXT PRIMARY KEY, lastOnline INTEGER, updatedAt INTEGER, source TEXT)",
    );
    // How far each person has read, and been sent, a conversation: the newest message a receipt named for them. One row
    // per person and conversation, not per message: a receipt covers every message up to the one it names.
    db.exec(
        `CREATE TABLE IF NOT EXISTS receipts (threadId TEXT NOT NULL, userId TEXT NOT NULL, seenMsgId TEXT,
           deliveredMsgId TEXT, updatedAt INTEGER, PRIMARY KEY (threadId, userId))`,
    );
    // The account owner's aliases for other users, as the last complete alias-list read gave them
    // (./contact-names.js). A snapshot: a row absent from it means no alias. Read by every command that names a person.
    db.exec(
        "CREATE TABLE IF NOT EXISTS user_aliases (userId TEXT PRIMARY KEY, alias TEXT NOT NULL, updatedAt INTEGER)",
    );
    // The name this account's profile reads give a user when it differs from the user's own Zalo name (the name the
    // owner's contacts give them, as Zalo shows it after the alias) (./contact-names.js). Kept by daemons, read by every
    // command that names a person.
    db.exec(
        "CREATE TABLE IF NOT EXISTS user_contact_names (userId TEXT PRIMARY KEY, name TEXT NOT NULL, updatedAt INTEGER)",
    );
    // The user's own Zalo name (or the only name the profile had), as the last profile read gave it, so a list or a page
    // of messages names a person without a request (./stored-names.js). A profile that carries nothing else about names
    // is a row too: the person was read. Kept by daemons.
    db.exec(
        "CREATE TABLE IF NOT EXISTS user_profile_names (userId TEXT PRIMARY KEY, zaloName TEXT, displayName TEXT, updatedAt INTEGER)",
    );
    // Each user's profile `type`, as the last profile read gave it: what tells a person from an Official Account and a
    // bot (./account-kind.js). Kept by daemons.
    db.exec(
        "CREATE TABLE IF NOT EXISTS user_profile_types (userId TEXT PRIMARY KEY, type INTEGER NOT NULL, updatedAt INTEGER)",
    );
    // An Official Account's own word on its place in the list, `oaInfo.group_msg` (./conversation-list.js).
    addColumn("user_profile_types", "groupMsg INTEGER");
    // When the oldest and the newest message that name them were sent. A member who joined after the oldest is not
    // meant, and a newer one than those a name was compared for asks for the comparison again.
    addColumn("opaque_ids", "sentAt INTEGER");
    addColumn("opaque_ids", "lastAt INTEGER");
    // The picture's address of each user (bare id) and group (`g<id>`), as the last read that carried it gave it
    // (./pictures.js). Kept by daemons.
    db.exec("CREATE TABLE IF NOT EXISTS profile_pictures (id TEXT PRIMARY KEY, url TEXT NOT NULL, updatedAt INTEGER)");
    // The messages the owner starred (./stars.js): this device's own list, as Zalo keeps it. Ids and times only.
    db.exec(
        "CREATE TABLE IF NOT EXISTS starred_messages (msgId TEXT PRIMARY KEY, threadId TEXT NOT NULL, starredAt INTEGER NOT NULL)",
    );
    // The sends that carry their caller's own id (./send-once.js): ids, times and a hash, never the words.
    db.exec(
        "CREATE TABLE IF NOT EXISTS sends_once (key TEXT PRIMARY KEY, threadId TEXT NOT NULL, record TEXT NOT NULL, at INTEGER NOT NULL)",
    );
    // The unread count of every row of a conversation list, and which unread message names the account: reading (and
    // decrypting) each unread message took seconds with tens of thousands of them. After the repairs that add columns
    // and rewrite rows; built once on an existing database, in one pass over the messages.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages(threadId, ${COUNTED_ID_EXPR}, senderId)`);
    db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_mentions ON messages(threadId, ${COUNTED_ID_EXPR}) WHERE ${HAS_MENTIONS_EXPR}`,
    );
    db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_urgent ON messages(threadId, ${COUNTED_ID_EXPR}) WHERE ${HAS_URGENCY_EXPR}`,
    );
    // The messages that ask for the account, over all conversations (./focus-lists.js).
    db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_focus ON messages(timestamp DESC, msgId DESC) WHERE ${ASKS_EXPR}`);
    // Last, after the repairs above: the MAC table and triggers, and (once per database) the MACs of the rows written
    // before they existed.
    installRowMac(db, rowMacKeys.current, { log: (l) => console.error(l) });
    retentionFloor = Number(db.prepare("SELECT value FROM sync_state WHERE key = 'retentionFloor'").get()?.value) || 0;

    return db;
}

/**
 * What a second writer of the open database needs (the restore's store worker, src/core/sync-v2/store-worker.js): its
 * file, its key and its row-MAC key. Stays in this process; never logged.
 *
 * @returns {{path: string, key: Buffer, rowMacKey: Buffer}|null} null without an open file database
 */
export function writerSecrets() {
    const s = db ? writerSecretsOf(db) : null;
    return s && rowMacKeys ? { ...s, rowMacKey: rowMacKeys.current } : null;
}

/**
 * How many WAL pages a commit on this connection may leave before it checkpoints them into the database file (SQLite's
 * default is 1000). The connection that commits past the mark does the checkpoint, on its own thread: while the
 * restore's store worker fills the WAL, a live message's commit here would copy the worker's pages, so the store
 * worker turns it off here (0) for the run and checkpoints on its own connection.
 *
 * @param {number} pages
 * @returns {number} what it was
 */
export function setWalAutocheckpoint(pages) {
    if (!db) throw new Error("Database not initialized");
    const was = Number(db.pragma("wal_autocheckpoint", { simple: true }));
    db.pragma(`wal_autocheckpoint = ${Math.max(0, Math.floor(Number(pages) || 0))}`);
    return was;
}

/**
 * Open this thread's connection to a database another thread opened with {@link initDb}, with what
 * {@link writerSecrets} gave: no schema work, no repairs, no migration (the first open did them). For a worker thread,
 * whose module state is its own.
 *
 * @param {{path: string, key: Uint8Array, rowMacKey: Uint8Array}} secrets
 * @returns {import("better-sqlite3-multiple-ciphers").Database}
 */
export function attachWriterDb({ path, key, rowMacKey }) {
    if (db?.open) db.close();
    db = openWriterConnection(path, key);
    dbGeneration++;
    rowMacKeys = { current: Buffer.from(rowMacKey), retired: () => [] };
    registerRowMacFunction(db, rowMacKeys.current);
    retentionFloor = Number(db.prepare("SELECT value FROM sync_state WHERE key = 'retentionFloor'").get()?.value) || 0;
    return db;
}

/** True when a message at this time is at or before the retention floor: a purge removed it and it stays removed. */
function belowFloor(msg) {
    const ts = Number(msg?.timestamp);
    return retentionFloor > 0 && Number.isFinite(ts) && ts > 0 && ts <= retentionFloor;
}

/**
 * True when a message is at or before its conversation's delete marker (threads.deleteMarkerAt): `conv delete` or a
 * group exit removed everything up to it, and no writer -- the listener, a phone restore, a history or cloud fetch --
 * stores one there again (Zalo's per-conversation `deleteAllPrior` tombstone). Read from the table on every write, not
 * cached: another process (`group leave` beside a daemon) may have just set it.
 */
function belowDeleteMarker(threadId, timestamp) {
    const ts = Number(timestamp);
    if (threadId === undefined || threadId === null || !Number.isFinite(ts) || ts <= 0) return false;
    const at = Number(
        db.prepare("SELECT deleteMarkerAt FROM threads WHERE threadId = ?").get(String(threadId))?.deleteMarkerAt,
    );
    return Number.isFinite(at) && at > 0 && ts <= at;
}

/**
 * The retention floor (epoch ms), 0 when nothing was ever purged.
 *
 * @returns {number}
 */
export function getRetentionFloor() {
    return retentionFloor;
}

/**
 * The bytes the database's pages in use take (page count less the free pages, times the page size). A purge lowers it
 * at once; the file keeps its size until a VACUUM, and SQLite reuses the free pages first.
 *
 * @returns {number}
 */
export function dbUsedBytes() {
    if (!db) throw new Error("Database not initialized");
    const pages = Number(db.pragma("page_count", { simple: true })) || 0;
    const free = Number(db.pragma("freelist_count", { simple: true })) || 0;
    const size = Number(db.pragma("page_size", { simple: true })) || 0;
    return Math.max(0, pages - free) * size;
}

/**
 * The timestamp of the n-th oldest cached message (1-based), or null when there are fewer.
 *
 * @param {number} n
 * @returns {number|null}
 */
export function nthOldestMessageTimestamp(n) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare("SELECT timestamp FROM messages WHERE timestamp > 0 ORDER BY timestamp ASC LIMIT 1 OFFSET ?")
        .get(Math.max(0, Math.floor(n) - 1));
    return row ? Number(row.timestamp) : null;
}

/**
 * Count what a purge through `cutoff` would remove: the messages at or before it and the media files they hold.
 *
 * @param {number} cutoff - epoch ms
 * @returns {{rows: number, files: number}}
 */
export function countMessagesThrough(cutoff) {
    if (!db) throw new Error("Database not initialized");
    const r = db
        .prepare(
            "SELECT count(*) AS rows, count(localPath) AS files FROM messages WHERE timestamp > 0 AND timestamp <= ?",
        )
        .get(Number(cutoff));
    return { rows: Number(r.rows) || 0, files: Number(r.files) || 0 };
}

/**
 * Delete every message at or before `cutoff` (and its reactions; its row MAC and search entry go with it through
 * their triggers), and raise the retention floor to `cutoff` so no writer stores one there again. Delete-only: the
 * quota/retention purge, run by the daemon holding daemon.lock (./storage-quota.js). With `secure_delete` on, the
 * freed pages are zeroed.
 *
 * @param {number} cutoff - epoch ms
 * @returns {{rows: number, reactions: number, files: string[], floor: number}} `files`: the media files those
 *   messages held, for the caller to delete
 */
export function purgeMessagesThrough(cutoff) {
    if (!db) throw new Error("Database not initialized");
    const at = Number(cutoff);
    if (!Number.isFinite(at) || at <= 0) throw new Error("a purge needs a cutoff time");
    return db.transaction(() => {
        const files = db
            .prepare("SELECT localPath FROM messages WHERE timestamp > 0 AND timestamp <= ? AND localPath IS NOT NULL")
            .all(at)
            .map((r) => r.localPath);
        const reactions = db
            .prepare(
                "DELETE FROM reactions WHERE msgId IN (SELECT msgId FROM messages WHERE timestamp > 0 AND timestamp <= ?)",
            )
            .run(at).changes;
        const rows = db.prepare("DELETE FROM messages WHERE timestamp > 0 AND timestamp <= ?").run(at).changes;
        if (at > retentionFloor) {
            retentionFloor = at;
            db.prepare(
                "INSERT INTO sync_state (key, value) VALUES ('retentionFloor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run(String(at));
        }
        return { rows, reactions, files, floor: retentionFloor };
    })();
}

/** What the WAL steps of stepped work did on this thread's connection ({@link walStep}). */
const walSteps = { steps: 0, maxMs: 0, totalMs: 0 };

/**
 * One small step of writing the WAL back into the database file, between two steps of stepped work (a large delete,
 * a fill, a purge, an offline backlog, a restore's batches): a `PASSIVE` checkpoint, which never waits for another
 * connection. Taken after every step, each copies the pages of one step only. Left to SQLite, the commit that takes
 * the WAL past 1000 pages copies all of them at once, on the thread of whoever commits: 200-380 ms of a daemon's main
 * loop in one stretch, every ~16 steps of a delete.
 *
 * Skipped, by default, while this connection's automatic checkpoints are off: a restore's store worker then owns the
 * checkpoints of the WAL it fills (./sync-v2/store-client.js), and a step here would copy its pages. The store worker
 * itself passes `always`.
 *
 * @param {{always?: boolean}} [opts]
 * @returns {{ms: number, log: number, checkpointed: number, busy: number}|null} null when skipped
 */
export function walStep({ always = false } = {}) {
    if (!db) return null;
    try {
        if (!always && Number(db.pragma("wal_autocheckpoint", { simple: true })) === 0) return null;
        const t0 = performance.now();
        const [r] = db.pragma("wal_checkpoint(PASSIVE)");
        const ms = performance.now() - t0;
        walSteps.steps++;
        walSteps.totalMs += ms;
        if (ms > walSteps.maxMs) walSteps.maxMs = ms;
        return { ms, log: Number(r?.log) || 0, checkpointed: Number(r?.checkpointed) || 0, busy: Number(r?.busy) || 0 };
    } catch {
        return null; // the database was closed meanwhile, or is not in WAL mode
    }
}

/**
 * The WAL steps taken on this thread's connection since the last reset: how many, the longest and the total time.
 *
 * @param {{reset?: boolean}} [opts]
 * @returns {{steps: number, maxMs: number, totalMs: number}}
 */
export function walStepStats({ reset = false } = {}) {
    const out = { ...walSteps };
    if (reset) Object.assign(walSteps, { steps: 0, maxMs: 0, totalMs: 0 });
    return out;
}

/**
 * Write the WAL back into the database file, after a purge (the deleted rows' old pages leave the WAL): `TRUNCATE`
 * (the default) also empties the file, and waits for other writers to do it; `PASSIVE` never waits (a daemon, whose
 * restore may be writing on another connection).
 *
 * @param {"TRUNCATE"|"PASSIVE"} [mode]
 */
export function checkpointDb(mode = "TRUNCATE") {
    if (!db) throw new Error("Database not initialized");
    db.pragma(`wal_checkpoint(${mode === "PASSIVE" ? "PASSIVE" : "TRUNCATE"})`);
}

/**
 * The row-MAC keys of the database at `dbPath`: the account's `row-mac` data key, and its retired ones on demand (a
 * rekey that has not finished). A database that belongs to no account (`:memory:`) gets a key for this process only.
 */
function rowMacKeysFor(dbPath) {
    if (!dbPath || dbPath === ":memory:" || String(dbPath).startsWith("file::memory:")) {
        return { current: ephemeralRowMacKey().key, retired: () => [] };
    }
    const scope = scopeOfDir(dirname(dbPath));
    const { key, keyId } = deriveDataKey(scope, "row-mac");
    let retired;
    return {
        current: key,
        keyId,
        retired: () =>
            (retired ??= (readKeyring(scope.dir)?.retired ?? [])
                .filter((k) => k.use === "data" && k.id !== keyId)
                .flatMap((k) => {
                    try {
                        return [deriveDataKey(scope, "row-mac", { keyId: k.id }).key];
                    } catch {
                        return [];
                    }
                })),
    };
}

/** Close the open cache, if any (tests; a process that is done with the account). */
export function closeDb() {
    if (db?.open) db.close();
    db = undefined;
    busyLimit = null;
    dbGeneration++;
    rowMacKeys = null;
    searchReady = false;
    retentionFloor = 0;
}

/**
 * Check one cached message row against its row MAC (./row-mac.js).
 *
 * @param {object} row - a `SELECT *` row of messages
 * @returns {"ok"|"bad"|"missing"}
 */
export function checkMessageRow(row) {
    if (!db) throw new Error("Database not initialized");
    const state = checkRow(db, [rowMacKeys.current], row);
    if (state !== "bad") return state;
    // An unfinished rekey leaves rows under the old key: still the account's own writes.
    return checkRow(db, rowMacKeys.retired(), row) === "ok" ? "ok" : "bad";
}

/**
 * One cached message for an action that acts on it (quote, forward, delete, recall, pin, media), checked against its
 * row MAC unless storage.json's `rowMac.verifyOnRead` is `off`. Null when it is not cached.
 *
 * @param {string} msgId
 * @returns {object|null}
 * @throws {RowIntegrityError} (`code` ROW_MAC) when the row fails its check: the action must not go ahead
 */
export function getMessageForAction(msgId) {
    const row = getMessageById(msgId);
    if (!row || verifyOnReadMode(readStorageFile()) === "off") return row;
    const state = checkMessageRow(row);
    if (state !== "ok") throw new RowIntegrityError(String(msgId), state);
    return row;
}

/**
 * Check the row MAC of every cached message, or one thread's, or those since a time (`db verify`).
 *
 * @param {{threadId?: string, since?: number, listMax?: number}} [opts]
 * @returns {ReturnType<typeof verifyRows>}
 */
export function verifyMessageRows(opts = {}) {
    if (!db) throw new Error("Database not initialized");
    return verifyRows(db, [rowMacKeys.current, ...rowMacKeys.retired()], opts);
}

export { RowIntegrityError };

/** Get a bookkeeping value (e.g. "lastConnectedAt"). Returns null if unset. */
export function getSyncState(key) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key);
    return row ? row.value : null;
}

/** Set a bookkeeping value. Value is stringified on write, so callers get
 * strings back from getSyncState() and should Number()/JSON.parse() as needed. */
export function setSyncState(key, value) {
    if (!db) throw new Error("Database not initialized");
    db.prepare(
        `
    INSERT INTO sync_state (key, value) VALUES (@key, @value)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `,
    ).run({ key, value: String(value) });
}

/**
 * Remove a bookkeeping value.
 *
 * Needed because some keys are per-thread flags rather than durable state:
 * `boardStale:<threadId>` says "this conversation's board moved, refetch it",
 * and a flag that is never cleared is indistinguishable from one that was
 * never set. Without this, every thread that ever saw a pin stayed "stale"
 * forever and the prioritization it exists for degraded to a no-op.
 *
 * @param {string} key
 */
export function clearSyncState(key) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("DELETE FROM sync_state WHERE key = ?").run(key);
}

/**
 * The keys of `sync_state` that begin so.
 *
 * @param {string} prefix - a fixed one of ours
 * @returns {string[]}
 */
export function syncStateKeys(prefix) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("SELECT key FROM sync_state WHERE key GLOB ? || '*'").pluck().all(prefix);
}

/** Record a window of time we may have missed messages in (reason: e.g.
 * "startup-gap", "reconnect-gap", "manual"). Returns the new gap's id. */
export function recordSyncGap(fromTs, toTs, reason) {
    if (!db) throw new Error("Database not initialized");
    const stmt = db.prepare(`
    INSERT INTO sync_gaps (fromTs, toTs, reason, status, createdAt)
    VALUES (@fromTs, @toTs, @reason, 'pending', @createdAt)
  `);
    const info = stmt.run({ fromTs, toTs, reason, createdAt: Date.now() });
    return info.lastInsertRowid;
}

/** All gaps not yet confirmed synced, oldest first. */
export function getPendingSyncGaps() {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("SELECT * FROM sync_gaps WHERE status = 'pending' ORDER BY fromTs ASC").all();
}

/**
 * The newest messages of one kind, 1-1 or group, that came over this account's own socket (live, or from its offline
 * queue) up to a time: their numeric server ids, the highest first. At most the five newest rows of a conversation are
 * looked at, each through its index, so a large cache costs one short seek per conversation and never a scan. Left out:
 * rows a phone restore or a history fetch wrote (they were never in this device's queue), group events (their id is
 * made here), removed messages (their row no longer says where it came from) and Zalo Bot conversations.
 *
 * @param {boolean} isGroup
 * @param {number} until - epoch ms, inclusive
 * @param {number} [limit=20]
 * @returns {Array<{id: string, ts: number}>}
 */
export function newestSocketMessages(isGroup, until, limit = 20) {
    if (!db) throw new Error("Database not initialized");
    const newerFirst = (a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1);
    return db
        .prepare(
            `SELECT m.msgId AS id, m.timestamp AS ts FROM threads t JOIN messages m ON m.rowid IN (
                 SELECT x.rowid FROM messages x WHERE x.threadId = t.threadId AND x.timestamp <= @until
                 ORDER BY x.timestamp DESC LIMIT 5)
             WHERE (t.type = 'group') = @isGroup AND t.threadId NOT LIKE 'zb:%'
               AND m.msgId <> '' AND m.msgId NOT GLOB '*[^0-9]*' AND m.type NOT IN ('group_event', 'deleted')
               AND CASE WHEN json_valid(m.raw_data) THEN json_extract(m.raw_data, '$.src') END IN ('listen', 'offline')
             ORDER BY m.timestamp DESC LIMIT @limit`,
        )
        .all({ until, isGroup: isGroup ? 1 : 0, limit })
        .sort(newerFirst);
}

/** Mark a gap resolved after a sync round-trip has actually covered it. */
export function resolveSyncGap(id) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("UPDATE sync_gaps SET status = 'resolved', resolvedAt = ? WHERE id = ?").run(Date.now(), id);
}

/** Mark every currently-pending gap resolved (used after a full sync cycle
 * completes successfully — we don't currently track gaps per-thread, so a
 * successful round-trip is treated as covering everything outstanding). */
export function resolveAllPendingSyncGaps() {
    if (!db) throw new Error("Database not initialized");
    db.prepare("UPDATE sync_gaps SET status = 'resolved', resolvedAt = ? WHERE status = 'pending'").run(Date.now());
}

/**
 * How many recorded coverage gaps are still pending, and how many have been
 * resolved (by a restore that covered them, or by the self-heal). Read-only.
 *
 * @returns {{pending: number, resolved: number}}
 */
export function countSyncGaps() {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            "SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, " +
                "SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved FROM sync_gaps",
        )
        .get();
    return { pending: Number(row?.pending) || 0, resolved: Number(row?.resolved) || 0 };
}

/**
 * Record the ranges a restore is about to ask for, as pending. An existing row for the partition is replaced and
 * its attempt count goes up by one.
 *
 * @param {Array<{partition: string, fromTs: number, toTs: number}>} ranges
 */
export function markSyncRangesPending(ranges) {
    if (!db) throw new Error("Database not initialized");
    const stmt = db.prepare(`
    INSERT INTO sync_ranges (partition, fromTs, toTs, status, reason, attempts, updatedAt)
    VALUES (@partition, @fromTs, @toTs, 'pending', NULL, 1, @now)
    ON CONFLICT(partition) DO UPDATE SET
      fromTs = excluded.fromTs, toTs = excluded.toTs, status = 'pending', reason = NULL,
      attempts = sync_ranges.attempts + 1, updatedAt = excluded.updatedAt
  `);
    const now = Date.now();
    db.transaction(() => {
        for (const r of ranges) stmt.run({ partition: r.partition, fromTs: r.fromTs, toTs: r.toTs, now });
    })();
}

/**
 * Settle one range: done (the window it covers), failed (with why), or back to pending.
 *
 * @param {string} partition
 * @param {"done"|"failed"|"pending"} status
 * @param {{fromTs?: number, toTs?: number, reason?: string|null}} [extra] - for `done`, the window now covered
 */
export function setSyncRangeStatus(partition, status, { fromTs, toTs, reason = null } = {}) {
    if (!db) throw new Error("Database not initialized");
    db.prepare(
        `INSERT INTO sync_ranges (partition, fromTs, toTs, status, reason, attempts, updatedAt)
     VALUES (@partition, COALESCE(@fromTs, 0), COALESCE(@toTs, 0), @status, @reason, 1, @now)
     ON CONFLICT(partition) DO UPDATE SET
       fromTs = COALESCE(@fromTs, sync_ranges.fromTs), toTs = COALESCE(@toTs, sync_ranges.toTs),
       status = @status, reason = @reason, updatedAt = @now`,
    ).run({ partition, fromTs: fromTs ?? null, toTs: toTs ?? null, status, reason, now: Date.now() });
}

/**
 * The recorded ranges, optionally of one status.
 *
 * @param {"done"|"failed"|"pending"} [status]
 * @returns {Array<{partition: string, fromTs: number, toTs: number, status: string, reason: string|null, attempts: number, updatedAt: number}>}
 */
export function getSyncRanges(status) {
    if (!db) throw new Error("Database not initialized");
    return status
        ? db.prepare("SELECT * FROM sync_ranges WHERE status = ? ORDER BY partition").all(status)
        : db.prepare("SELECT * FROM sync_ranges ORDER BY partition").all();
}

/** How many ranges are in each state. */
export function countSyncRanges() {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            "SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, " +
                "SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed, " +
                "SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done FROM sync_ranges",
        )
        .get();
    return { pending: Number(row?.pending) || 0, failed: Number(row?.failed) || 0, done: Number(row?.done) || 0 };
}

/** Forget the given ranges (or every range, with no argument). */
export function deleteSyncRanges(partitions) {
    if (!db) throw new Error("Database not initialized");
    if (partitions === undefined) return db.prepare("DELETE FROM sync_ranges").run().changes;
    const stmt = db.prepare("DELETE FROM sync_ranges WHERE partition = ?");
    return db.transaction(() => partitions.reduce((n, p) => n + stmt.run(p).changes, 0))();
}

/**
 * Run `fn` inside a single SQLite transaction.
 *
 * Bulk restores insert tens of thousands of rows; without this each statement
 * is its own transaction and pays a WAL commit, which is both slow and -- worse
 * for the mobile sync -- blocks the event loop long enough that the Zalo socket
 * keepalive ping is missed and the connection is dropped mid-run.
 *
 * @param {() => T} fn
 * @returns {T}
 * @template T
 */
export function runInTransaction(fn) {
    if (!db) throw new Error("Database not initialized");
    return db.transaction(fn)();
}

/**
 * Run `fn` in a transaction that has the database file to itself from the start: another connection that holds it is
 * met before `fn` ran (`SQLITE_BUSY`), never inside it. Inside a transaction already begun it just runs.
 *
 * @param {() => void} fn - synchronous
 */
export function runExclusive(fn) {
    if (!db) throw new Error("Database not initialized");
    if (db.inTransaction) fn();
    else db.transaction(fn).exclusive();
}

/**
 * Run a synchronous piece of reading in one read transaction. A statement outside one locks the file, looks whether
 * somebody changed it, and unlocks it: on a network file system that is several requests to the server, so a thousand
 * statements hold the event loop for seconds. Together they do it once, and see one state of the database.
 *
 * Keep it short: in a rollback journal a writer (another process, a worker) waits as long as it lasts. Work over many
 * rows goes through ./read-slices.js. Inside a transaction already begun, or without a database, `fn` just runs.
 *
 * @template T
 * @param {() => T} fn - synchronous; it only reads (a write in it ends the transaction first, and goes in by itself)
 * @returns {T}
 */
export function readTogether(fn) {
    return db?.open ? busyWaits.read(fn) : fn();
}

/** The short waits of this connection's writes (./busy-wait.js). @type {ReturnType<typeof installBusyWaits>|null} */
let busyWaits = null;
/** What {@link limitBusyWaits} was last asked for (ms); null: no limit. */
let busyLimit = null;

/**
 * For a daemon: a held database never stops this thread for long (./busy-wait.js). To be called once after
 * {@link initDb}. It changes nothing for a database with a write-ahead log.
 *
 * @param {number} [waitMs]
 */
export function limitBusyWaits(waitMs = DAEMON_WRITE_WAIT_MS) {
    busyLimit = waitMs;
    applyBusyLimit();
}

function applyBusyLimit() {
    if (busyLimit === null || !db?.open) return;
    if (String(db.pragma("journal_mode", { simple: true })).toLowerCase() !== "wal") busyWaits.limit(busyLimit);
}

/** Whether a write goes in now; a held database is only tried shortly (./busy-wait.js). True without a database. */
export function databaseFree() {
    return db?.open ? busyWaits.free() : true;
}

/** What the storage refused of this process's writes to the database so far (./busy-wait.js). */
export const storageFaults = () => (db?.open ? busyWaits.faults() : { count: 0, damaged: false });

/** The file of the open database; null without one. */
export const openDatabaseFile = () => (db?.open ? db.name : null);

/** Whether the last write was refused because another connection holds the database ({@link limitBusyWaits}). */
export function databaseHeld() {
    return Boolean(busyWaits?.held());
}

/** insertMessage's statement, and the database generation it was compiled for. */
let insertStmt = null;
let insertStmtGen = -1;

/**
 * The fill-in for a sender a restore could not look up (src/core/sync-v2/deferred-names.js): every row still under
 * the opaque id takes the user id, and the name where the row has none. Only an opaque id is replaced, as a replay
 * would (insertMessage's `canResolveSender`); a name is only ever filled, never replaced.
 *
 * @param {string} opaqueId
 * @param {string} uid - numeric
 * @param {string} name
 * @param {{limit?: number}} [o] - at most this many rows (a sender of tens of thousands of messages is filled in
 *   steps: call again while it returns `limit`)
 * @returns {number} rows changed
 */
export function fillOpaqueSender(opaqueId, uid, name, { limit } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (!/^[1-9][0-9]*$/.test(String(uid)) || !/[^0-9]/.test(String(opaqueId))) return 0;
    assertLeaseCurrent();
    rememberOpaqueIds([[opaqueId, uid]]);
    const params = { uid: String(uid), name: String(name || ""), opaque: String(opaqueId) };
    const set = `UPDATE messages SET senderId = @uid,
               senderName = CASE WHEN COALESCE(senderName, '') = '' THEN @name ELSE senderName END`;
    if (Number.isFinite(limit) && limit > 0) {
        return db
            .prepare(
                `${set} WHERE rowid IN (SELECT rowid FROM messages WHERE senderId = @opaque LIMIT ${Math.floor(limit)})`,
            )
            .run(params).changes;
    }
    return db.prepare(`${set} WHERE senderId = @opaque`).run(params).changes;
}

/**
 * The fill-in for a sender whose name a restore could not look up: rows of that sender with no name take it.
 *
 * @param {string} uid
 * @param {string} name
 * @param {{limit?: number}} [o] - at most this many rows (call again while it returns `limit`)
 * @returns {number} rows changed
 */
export function fillBlankSenderName(uid, name, { limit } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (!name) return 0;
    assertLeaseCurrent();
    const params = { uid: String(uid), name: String(name) };
    const which = "senderId = @uid AND COALESCE(senderName, '') = ''";
    if (Number.isFinite(limit) && limit > 0) {
        return db
            .prepare(
                `UPDATE messages SET senderName = @name WHERE rowid IN (SELECT rowid FROM messages WHERE ${which} LIMIT ${Math.floor(limit)})`,
            )
            .run(params).changes;
    }
    return db.prepare(`UPDATE messages SET senderName = @name WHERE ${which}`).run(params).changes;
}

/** The prefix of a 1-1 conversation a restore stored before it knew whose it is: the phone's own partition id. */
export const OPAQUE_DM_PREFIX = "oneone/";

/**
 * The 1-1 conversations still stored under the phone's opaque id, because the restore that brought them could not look
 * up whose they are (Zalo was limiting lookups).
 *
 * @returns {string[]} opaque ids, without the prefix
 */
export function listOpaqueDms() {
    if (!db) throw new Error("Database not initialized");
    // A range, not LIKE: the primary key answers it.
    return db
        .prepare("SELECT threadId FROM threads WHERE threadId >= 'oneone/' AND threadId < 'oneone0'")
        .all()
        .map((r) => r.threadId.slice(OPAQUE_DM_PREFIX.length));
}

/**
 * A name this database holds for a user, found quickly: the contact's, else one of a few of their messages. Not the
 * latest ({@link getStoredName}): sorting a sender of hundreds of thousands of messages holds the loop for seconds.
 *
 * @param {string} uid
 * @returns {string} "" when none is at hand
 */
export function anyStoredName(uid) {
    if (!db) throw new Error("Database not initialized");
    return (
        db.prepare("SELECT name FROM contacts WHERE userId = ?").get(String(uid))?.name ||
        db
            .prepare(
                `SELECT senderName FROM (SELECT senderName FROM messages WHERE senderId = ? LIMIT 50)
                  WHERE COALESCE(senderName, '') <> '' LIMIT 1`,
            )
            .get(String(uid))?.senderName ||
        ""
    );
}

/**
 * The 1-1 conversations with a user that have no title: that user's name was never looked up.
 *
 * @returns {string[]} user ids
 */
export function listUntitledDms() {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "SELECT threadId FROM threads WHERE type = 'dm' AND COALESCE(name, '') = '' AND threadId NOT GLOB '*[^0-9]*'",
        )
        .all()
        .map((r) => r.threadId);
}

/**
 * Move a conversation stored under its opaque id into the one of the user it turned out to be with. Bounded: at most
 * `limit` messages a call, call again while it returns `limit`; the last call moves what hangs on the conversation and
 * drops the opaque one. What the user's own conversation already says (name, state, receipts) is kept, and messages at
 * or before its delete marker are dropped, as {@link insertMessage} would refuse them.
 *
 * @param {string} opaqueId - without the prefix
 * @param {string} uid - numeric
 * @param {string} name - used only when the conversation has none
 * @param {{limit?: number}} [o]
 * @returns {number} messages moved (or dropped)
 */
export function rekeyOpaqueDm(opaqueId, uid, name, { limit = 500 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (!/^[1-9][0-9]*$/.test(String(uid)) || !/^[0-9A-V]{32}$/.test(String(opaqueId))) return 0;
    assertLeaseCurrent();
    const p = { from: OPAQUE_DM_PREFIX + opaqueId, to: String(uid), cut: getThreadDeleteMarker(uid) ?? 0 };
    const some = (which = "") =>
        `rowid IN (SELECT rowid FROM messages WHERE threadId = @from ${which} LIMIT ${Math.max(1, Math.floor(limit))})`;
    return db.transaction(() => {
        const { cut, ...ids } = p;
        // Every message the marker covers goes first, over as many calls as it takes: only then may any be moved.
        const dropped = cut
            ? db.prepare(`DELETE FROM messages WHERE ${some("AND timestamp <= @cut")}`).run({ from: p.from, cut })
                  .changes
            : 0;
        if (dropped >= limit) return dropped;
        const moved = db.prepare(`UPDATE messages SET threadId = @to WHERE ${some()}`).run(ids).changes;
        if (moved + dropped >= limit) return moved + dropped;
        for (const table of ["reactions", "board_items", "reminders", "cloud_items", "removed_messages"])
            db.prepare(`UPDATE ${table} SET threadId = @to WHERE threadId = @from`).run(ids);
        for (const table of ["conv_state", "receipts"]) {
            db.prepare(`UPDATE OR IGNORE ${table} SET threadId = @to WHERE threadId = @from`).run(ids);
            db.prepare(`DELETE FROM ${table} WHERE threadId = @from`).run({ from: p.from });
        }
        const old = db.prepare("SELECT * FROM threads WHERE threadId = ?").get(p.from);
        if (old) {
            const has = db.prepare("SELECT 1 FROM threads WHERE threadId = ?").get(p.to);
            upsertThread({
                threadId: p.to,
                type: "dm",
                name: String(name || ""),
                nameHint: true,
                lastUpdate: old.lastUpdate,
                sync_timestamp: old.sync_timestamp,
                ...(old.respondedByMe && { respondedByMe: true }),
                ...(!has && {
                    lastGlobalId: old.lastGlobalId ?? undefined,
                    lastClientId: old.lastClientId ?? undefined,
                }),
            });
            db.prepare("DELETE FROM threads WHERE threadId = ?").run(p.from);
        }
        return moved + dropped;
    })();
}

/**
 * Whether a message was deleted for this account ("delete for me"): its id is in the guard table.
 *
 * @param {string|number|null|undefined} msgId
 * @returns {boolean}
 */
export function removedForMe(msgId) {
    if (!db || msgId === undefined || msgId === null || msgId === "") return false;
    return Boolean(db.prepare("SELECT 1 FROM removed_messages WHERE msgId = ?").get(String(msgId)));
}

export function insertMessage(msg) {
    if (!db) throw new Error("Database not initialized");
    // Leased mode (src/core/fleet-lease.js): a holder whose pool lease ended stores nothing more.
    assertLeaseCurrent();
    // Purged by quota or retention: never stored again (the listener, sync and history alike).
    if (belowFloor(msg)) return { changes: 0, belowRetentionFloor: true };
    // Deleted or left: nothing up to the conversation's delete marker comes back.
    if (belowDeleteMarker(msg?.threadId, msg?.timestamp)) return { changes: 0, belowDeleteMarker: true };
    // Deleted for this account: never written back.
    if (removedForMe(msg?.msgId)) return { changes: 0, removedForMe: true };

    // A replay may resolve an opaque sender from an older sync. Never let an
    // unresolved replay replace a canonical live UID, or a different numeric
    // sender overwrite an already established identity.
    const canResolveSender = `(
      COALESCE(messages.senderId, '') = '' OR
      (messages.senderId GLOB '*[^0-9]*' AND
       excluded.senderId <> '' AND excluded.senderId <> '0' AND
       excluded.senderId NOT GLOB '*[^0-9]*')
    )`;
    // Compiled once per open database, not per row: a restore stores tens of thousands of rows in a few
    // transactions, and compiling this statement for each one adds up on the event loop.
    if (insertStmtGen !== dbGeneration) {
        insertStmt = null;
        insertStmtGen = dbGeneration;
    }
    const stmt = (insertStmt ??= db.prepare(`
    INSERT INTO messages (msgId, threadId, senderId, senderName, text, text_norm, timestamp, type, raw_data, localPath, has_attachment, msgStatus)
    VALUES (@msgId, @threadId, @senderId, @senderName, @text, @text_norm, @timestamp, @type, @raw_data, @localPath, @has_attachment, @msgStatus)
    ON CONFLICT(msgId) DO UPDATE SET
      senderId = CASE WHEN ${canResolveSender} THEN excluded.senderId ELSE messages.senderId END,
      senderName = CASE
        WHEN COALESCE(messages.senderName, '') = '' AND
             (messages.senderId = excluded.senderId OR ${canResolveSender})
        THEN COALESCE(NULLIF(excluded.senderName, ''), messages.senderName)
        ELSE messages.senderName END,
      -- A removal is terminal. Once a row is a tombstone, a later write of the
      -- same msgId -- a re-sync, a history replay, a backfill -- must not bring
      -- the message back or replace the tombstone's record of HOW it was
      -- removed (raw_data.removedAs: recall vs delete-for-me, originalType).
      -- The phone keeps its own tombstone, so a sync arriving after a live
      -- recall used to overwrite ours with a poorer one.
      text = CASE WHEN messages.type = 'deleted' THEN messages.text ELSE excluded.text END,
      text_norm = CASE WHEN messages.type = 'deleted' THEN messages.text_norm ELSE excluded.text_norm END,
      timestamp = excluded.timestamp,
      type = CASE WHEN messages.type = 'deleted' THEN messages.type ELSE excluded.type END,
      raw_data = CASE WHEN messages.type = 'deleted' THEN messages.raw_data ELSE excluded.raw_data END,
      localPath = COALESCE(excluded.localPath, messages.localPath),
      has_attachment = CASE WHEN messages.type = 'deleted' THEN messages.has_attachment ELSE excluded.has_attachment END,
      -- Never regress delivery state: a re-sync of an older snapshot must not
      -- turn a seen message back into merely received. NULL is preserved as
      -- NULL, because "we were never told" is not the same as status 0, and
      -- with read receipts switched off it is the normal state.
      msgStatus = CASE
        WHEN excluded.msgStatus IS NULL AND messages.msgStatus IS NULL THEN NULL
        ELSE MAX(COALESCE(excluded.msgStatus, 0), COALESCE(messages.msgStatus, 0)) END
  `));

    const rawObj =
        typeof msg.raw_data === "object" && msg.raw_data !== null
            ? msg.raw_data
            : (() => {
                  try {
                      return typeof msg.raw_data === "string" && msg.raw_data.startsWith("{")
                          ? JSON.parse(msg.raw_data)
                          : null;
                  } catch {
                      return null;
                  }
              })();
    const cliMsgId = rawObj?.cliMsgId;
    let inheritedLocalPath = msg.localPath || null;
    let inheritedStatus = Number.isFinite(Number(msg.msgStatus)) ? Number(msg.msgStatus) : null;
    if (
        cliMsgId !== undefined &&
        cliMsgId !== null &&
        String(cliMsgId) !== "" &&
        String(cliMsgId) !== "0" &&
        String(cliMsgId) !== String(msg.msgId) &&
        msg.threadId
    ) {
        const tempRow = db
            .prepare("SELECT localPath, msgStatus, type FROM messages WHERE msgId = ? AND threadId = ?")
            .get(String(cliMsgId), String(msg.threadId));
        if (tempRow && tempRow.type !== "deleted") {
            if (!inheritedLocalPath && tempRow.localPath) inheritedLocalPath = tempRow.localPath;
            if (Number.isFinite(Number(tempRow.msgStatus))) {
                inheritedStatus =
                    inheritedStatus === null
                        ? Number(tempRow.msgStatus)
                        : Math.max(inheritedStatus, Number(tempRow.msgStatus));
            }
            db.prepare("DELETE FROM messages WHERE msgId = ? AND threadId = ?").run(
                String(cliMsgId),
                String(msg.threadId),
            );
            db.prepare("UPDATE OR IGNORE reactions SET msgId = ? WHERE msgId = ?").run(
                String(msg.msgId),
                String(cliMsgId),
            );
        }
    }

    const beside =
        msg.type === "deleted"
            ? { record: rawObj }
            : besideStored(msg, withTagIds(rawObj, String(msg.threadId), String(msg.msgId)));
    const record = beside.record;
    msg = { ...msg, ...beside.columns };
    if (record?.src === "sync-v2" && record.mentions?.length)
        wantOpaqueIds(namedIdsIn(record, String(msg.threadId), Number(msg.timestamp) || undefined));
    const raw_data = record ? JSON.stringify(record) : msg.raw_data;
    if (rawObj?.undecryptable === true) noteUnreadable(msg.msgId, msg.timestamp);

    return stmt.run({
        msgId: msg.msgId,
        threadId: msg.threadId,
        senderId: msg.senderId,
        senderName: msg.senderName,
        text: msg.text,
        text_norm: foldedText(msg.text),
        timestamp: msg.timestamp,
        type: msg.type,
        raw_data: raw_data,
        localPath: inheritedLocalPath,
        has_attachment: msg.has_attachment ? 1 : 0,
        msgStatus: inheritedStatus,
    });
}

/**
 * The record a message is stored with when it is stored already: the phone's copy does not take away what the live one
 * says, in the record or in the columns beside it. The two together also tell whose the copy's ids are.
 *
 * @returns {{record: object|null, columns?: object}} `columns`: what the stored row keeps
 */
function besideStored(msg, raw) {
    if (!raw || !(raw.src === "sync-v2" || raw.src === "listen")) return { record: raw };
    const row = db
        .prepare("SELECT senderId, text, type, timestamp, has_attachment, raw_data FROM messages WHERE msgId = ?")
        .get(String(msg.msgId));
    if (!row || row.type === "deleted") return { record: raw };
    let stored;
    try {
        stored = JSON.parse(row.raw_data);
    } catch {
        return { record: raw }; // an old record, or none
    }
    learnIds({ senderId: row.senderId, raw: stored }, { senderId: msg.senderId, raw });
    // That a live location or video ended came with an update of its own, which no later copy repeats.
    if (stored?.liveEndedAt && !raw.liveEndedAt) raw = { ...raw, liveEndedAt: stored.liveEndedAt };
    if (raw.src !== "sync-v2") return { record: raw };
    const record = underLive(stored, raw);
    return record === raw ? { record } : { record, columns: keptColumns(row, msg) };
}

/** The columns of a stored row that a copy says nothing for: no text (or only its kind, "[photo]"), no known type. */
function keptColumns(row, msg) {
    const says = (text) => Boolean(text) && !/^\[[\w.]+\]$/.test(text);
    const wordless = !says(msg.text) && Boolean(row.text) && (says(row.text) || !msg.text);
    const named = msg.type && !/^type_/.test(msg.type);
    // A kind stored before today's names were known gives way to the copy's.
    const typeless = !named || (!says(msg.text) && !msg.has_attachment && !OUTDATED_TYPES.includes(row.type));
    return {
        ...(wordless && { text: row.text }),
        ...(typeless && row.type && { type: row.type }),
        ...(!(Number(msg.timestamp) > 0) && row.timestamp && { timestamp: row.timestamp }),
        ...(row.has_attachment && { has_attachment: 1 }),
    };
}

/** Keep whose the opaque ids of a message are, when two records of it say so ({@link rememberOpaqueIds}). */
function learnIds(a, b) {
    const sender = idPairs({ quote: { ownerId: a.senderId } }, { quote: { ownerId: b.senderId } });
    const pairs = [...sender, ...idPairs(a.raw, b.raw)];
    if (pairs.length) rememberOpaqueIds(pairs);
}

/** User ids by opaque id, of the open database: what was looked up before. */
let knownIds = { gen: -1, map: new Map() };

/**
 * The user id an opaque id stands for, or null while it is not known.
 *
 * @param {string} id
 * @returns {string|null}
 */
export const userOfOpaqueId = (id) => knownUser(id)?.uid ?? null;

/**
 * {@link userOfOpaqueId} with whether only a name told it: such a person is shown, and nothing is decided by it.
 *
 * @param {string} id
 * @returns {{uid: string, byName: number}|null}
 */
export function knownUser(id) {
    if (!db) return null;
    if (knownIds.gen !== dbGeneration || knownIds.map.size > 50_000) knownIds = { gen: dbGeneration, map: new Map() };
    let user = knownIds.map.get(id);
    if (user) return user;
    try {
        user = db.prepare("SELECT uid, byName FROM opaque_ids WHERE id = ? AND uid IS NOT NULL").get(id);
    } catch {
        return null; // a database opened to be read only, before this table was made
    }
    // What only a name told may change, in another process too.
    if (user && !user.byName) knownIds.map.set(id, user);
    return user ?? null;
}

/**
 * Remember whose opaque ids are. What Zalo said is never changed; what only a name told is, by what Zalo says.
 *
 * @param {Iterable<[string, string]>} pairs - opaque id, user id; others are left out
 * @param {{byName?: boolean}} [o] - told by a name alone
 * @returns {number} how many were not known
 */
export function rememberOpaqueIds(pairs, { byName = false } = {}) {
    if (!db) throw new Error("Database not initialized");
    const has = db.prepare("SELECT 1 FROM opaque_ids WHERE id = ? AND uid IS NOT NULL AND byName <= ?");
    const fresh = [...pairs].filter(
        ([id, uid]) => OPAQUE_ID.test(String(id)) && /^[1-9]\d*$/.test(String(uid)) && !has.get(id, byName ? 1 : 0),
    );
    if (!fresh.length) return 0;
    const put = db.prepare(
        `INSERT INTO opaque_ids (id, uid, byName) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET uid = excluded.uid, byName = excluded.byName`,
    );
    runInTransaction(() => {
        for (const [id, uid] of fresh) {
            put.run(id, String(uid), byName ? 1 : 0);
            knownIds.map.delete(id);
        }
    });
    return fresh.length;
}

/** How often Zalo is asked whose an id is before the name of its tag decides. */
export const ASK_TIMES = 2;

/**
 * Note ids to find out ({@link openOpaqueIds}). One made of a name (./opaque-ids.js) counts as asked for already: only
 * the members of its group tell. One that is known stays so, unless only a name told it and this is another message than
 * those it was compared for: then it is open again until today's members are compared.
 * One noted without the conversation and the name it is tagged by gets them when they come together.
 *
 * @param {{id: string, threadId?: string|null, name?: string|null, sentAt?: number|null}[]} ids
 */
export function wantOpaqueIds(ids) {
    if (!db) throw new Error("Database not initialized");
    const settled = db.prepare(
        `SELECT 1 FROM opaque_ids WHERE id = @id AND (@name IS NULL OR (uid IS NOT NULL AND byName = 0)
         OR (@sentAt IS NULL AND (@threadId IS NULL OR uid IS NOT NULL OR (threadId IS NOT NULL AND name IS NOT NULL)))
         OR (sentAt <= @sentAt AND lastAt >= @sentAt))`,
    );
    const fresh = ids
        .filter(({ id }) => OPAQUE_ID.test(id))
        .map(({ id, threadId = null, name = null, sentAt = null }) => ({ id, threadId, name, sentAt }))
        .filter((row) => !settled.get(row));
    if (!fresh.length) return;
    const put = db.prepare(
        `INSERT INTO opaque_ids (id, asked, threadId, name, sentAt, lastAt)
         VALUES (@id, @asked, @threadId, @name, @sentAt, @sentAt)
         ON CONFLICT(id) DO UPDATE SET
             asked = CASE WHEN uid IS NOT NULL OR asked > ${ASK_TIMES} THEN ${ASK_TIMES} ELSE asked END,
             uid = NULL, byName = 0,
             threadId = CASE WHEN lastAt >= excluded.lastAt THEN threadId ELSE excluded.threadId END,
             name = CASE WHEN lastAt >= excluded.lastAt THEN name ELSE excluded.name END,
             sentAt = MIN(COALESCE(sentAt, excluded.sentAt), excluded.sentAt),
             lastAt = MAX(COALESCE(lastAt, excluded.lastAt), excluded.lastAt)
         WHERE excluded.name IS NOT NULL AND (uid IS NULL OR (byName = 1 AND excluded.sentAt IS NOT NULL))`,
    );
    runInTransaction(() => {
        for (const row of fresh) put.run({ ...row, asked: isNameId(row.id) ? ASK_TIMES : 0 });
    });
}

/**
 * The ids to find out, those asked for least first.
 *
 * @param {{most: number, limit: number}} o - `most`: asked for fewer times than this
 * @returns {{id: string, asked: number, threadId: string|null, name: string|null, sentAt: number|null}[]}
 */
export function openOpaqueIds({ most, limit }) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "SELECT id, asked, threadId, name, sentAt FROM opaque_ids WHERE uid IS NULL AND asked < ? ORDER BY asked LIMIT ?",
        )
        .all(most, limit);
}

/**
 * Zalo was asked for these and did not tell.
 *
 * @param {string[]} ids
 * @param {number} [times] - counted as so many
 */
export function askedInVain(ids, times = 1) {
    if (!db) throw new Error("Database not initialized");
    const put = db.prepare("UPDATE opaque_ids SET asked = asked + ? WHERE id = ? AND uid IS NULL");
    runInTransaction(() => {
        for (const id of ids) put.run(times, id);
    });
}

/**
 * Somebody was seen joining a group. The first time counts.
 *
 * @param {string} threadId
 * @param {string} userId
 * @param {number} at - epoch ms
 */
export function noteGroupJoin(threadId, userId, at) {
    if (!db) throw new Error("Database not initialized");
    db.prepare(
        `INSERT INTO group_joins (threadId, userId, at) VALUES (?, ?, ?)
         ON CONFLICT(threadId, userId) DO UPDATE SET at = MIN(at, excluded.at)`,
    ).run(String(threadId), String(userId), at);
}

/**
 * When somebody was first seen joining a group, or null when nobody saw it.
 *
 * @param {string} threadId
 * @param {string} userId
 * @returns {number|null} epoch ms
 */
export function firstJoinOf(threadId, userId) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT at FROM group_joins WHERE threadId = ? AND userId = ?");
    return row.pluck().get(String(threadId), String(userId)) ?? null;
}

// The pass before this one, which gave a tag without an id none, had `opaqueIdsNoted` and `opaqueIdsCursor`: where that
// one stopped says nothing of this one.
const IDS_NOTED = "tagIdsNoted";
const IDS_CURSOR = "tagIdsCursor";

/** Whether the ids of the messages stored before were all noted ({@link noteStoredOpaqueIds}). */
export const storedOpaqueIdsNoted = () => getSyncState(IDS_NOTED) === "1";

/**
 * Note the ids of the messages stored before this table was there, a step at a time, in the index builder's thread
 * (./search-index-worker.js): of those that tag somebody, which their index names without reading the others. The
 * author of a quote elsewhere is noted when it is read. A tag stored without an id gets one here. A database an earlier
 * version did is gone through once more for those, from the start.
 *
 * @param {{rows?: number}} [o] - messages read in one step
 * @returns {boolean} whether more is to do
 */
export function noteStoredOpaqueIds({ rows = 200 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (storedOpaqueIdsNoted()) return false;
    const [thread, after] = JSON.parse(getSyncState(IDS_CURSOR) ?? "[null,0]");
    const page = thread
        ? db
              .prepare(
                  `SELECT ${COUNTED_ID_EXPR} AS n, msgId, timestamp, raw_data FROM messages
                   WHERE threadId = ? AND ${COUNTED_ID_EXPR} > ? AND ${HAS_MENTIONS_EXPR} ORDER BY n LIMIT ?`,
              )
              .safeIntegers()
              .all(thread, BigInt(after), rows)
        : [];
    const found = [];
    const changed = [];
    for (const { msgId, timestamp, raw_data } of page) {
        let raw;
        try {
            raw = JSON.parse(raw_data);
        } catch {
            continue;
        }
        const full = withTagIds(raw, thread, String(msgId));
        if (full !== raw) changed.push([JSON.stringify(full), msgId, raw_data]);
        found.push(...namedIdsIn(full, thread, Number(timestamp) || undefined));
    }
    // Only the record that was read is replaced: another connection may have stored the message again meanwhile.
    const put = db.prepare("UPDATE messages SET raw_data = ? WHERE msgId = ? AND raw_data = ?");
    runInTransaction(() => {
        for (const row of changed) put.run(...row);
        wantOpaqueIds(found);
        if (page.length === rows) {
            setSyncState(IDS_CURSOR, JSON.stringify([thread, String(page.at(-1).n)]));
            return;
        }
        const next = db
            .prepare(`SELECT MIN(threadId) FROM messages WHERE threadId > ? AND ${HAS_MENTIONS_EXPR}`)
            .pluck()
            .get(thread ?? "");
        if (next) setSyncState(IDS_CURSOR, JSON.stringify([next, "0"]));
        else {
            setSyncState(IDS_NOTED, "1");
            clearSyncState(IDS_CURSOR);
            clearSyncState("opaqueIdsCursor");
        }
    });
    return !storedOpaqueIdsNoted();
}

/**
 * Note on a stored live location or live video that it ended before its time (`liveEndedAt` in its record).
 *
 * @param {{type: string, msgId: string|null, cliMsgId: string|null}} end - src/zalo/transfer-sync/message-types.js
 *   `liveEndOf`
 * @param {string|null} threadId
 * @param {number} at - epoch ms
 * @returns {{msgId: string, threadId: string}|null} the message, when this changed it
 */
export function markLiveEnded({ type, msgId, cliMsgId }, threadId, at) {
    if (!db) throw new Error("Database not initialized");
    const row = (msgId && getMessageById(msgId)) || (cliMsgId && findMessageByClientId(cliMsgId, threadId)) || null;
    if (row?.type !== type || (threadId && String(row.threadId) !== String(threadId))) return null;
    const { changes } = db
        .prepare(
            `UPDATE messages SET raw_data = json_set(raw_data, '$.liveEndedAt', CAST(? AS INTEGER))
             WHERE msgId = ? AND json_valid(raw_data) AND json_extract(raw_data, '$.liveEndedAt') IS NULL`,
        )
        .run(Number(at) || Date.now(), row.msgId);
    return changes ? { msgId: String(row.msgId), threadId: String(row.threadId) } : null;
}

const KINDS_REPAIRED = "messageKindsRepaired";
const KINDS_CURSOR = "messageKindsAt";

/** Whether the rows of {@link OUTDATED_TYPES} were stored again under today's kinds. */
export const messageKindsRepaired = () => Boolean(db) && getSyncState(KINDS_REPAIRED) === "1";

/**
 * Give the messages stored under a kind this version names otherwise ({@link OUTDATED_TYPES}) the right one, a step at a
 * time, in the index builder's thread (./search-index-worker.js), and once: one kind after the other, in the order the
 * type index has them, so no step reads more than its own messages; each step is one short transaction, and what was cut
 * short goes on after the last message done. A stored update of a live location or live video ends that one and goes, for
 * it is no message; any other update stays as it is.
 *
 * @param {{rows?: number}} [o] - messages of one step
 * @returns {boolean} whether more is to do
 */
export function repairMessageKinds({ rows = 100 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (messageKindsRepaired()) return false;
    const [kind, after] = JSON.parse(getSyncState(KINDS_CURSOR) ?? "[0,0]");
    const page = db
        .prepare("SELECT rowid AS at, msgId FROM messages WHERE type = ? AND rowid > ? ORDER BY rowid LIMIT ?")
        .all(OUTDATED_TYPES[kind] ?? null, after, rows);
    const ids = page.map((r) => r.msgId);
    // The page cache first: the reading is not done under the write lock.
    const read = db.prepare("SELECT msgId, threadId, timestamp, type, text, raw_data FROM messages WHERE msgId = ?");
    for (const id of ids) read.get(id);
    const write = db.prepare(
        `UPDATE messages SET type = @type, text = @text, text_norm = @norm, raw_data = @raw,
         has_attachment = CASE WHEN @type = 'deleted' THEN 0 ELSE MAX(COALESCE(has_attachment, 0), @media) END
         WHERE msgId = @msgId`,
    );
    db.transaction(() => {
        for (const id of ids) {
            const row = read.get(id);
            if (!row || !OUTDATED_TYPES.includes(row.type)) continue;
            let raw = null;
            try {
                raw = JSON.parse(row.raw_data);
            } catch {
                // an old record, or none
            }
            const now = classifyStored(row.type, raw && typeof raw === "object" ? raw : null, row.text);
            if (now.type === row.type) {
                const act = raw?.content && typeof raw.content === "object" ? raw.content : raw?.attachments?.[0];
                const end = liveEndOf({ msgType: "chat.msg.update", content: act });
                if (!end) continue;
                markLiveEnded(end, row.threadId, row.timestamp);
                db.prepare("DELETE FROM messages WHERE msgId = ?").run(id);
                continue;
            }
            write.run({
                ...{ msgId: id, type: now.type, text: now.text, norm: foldedText(now.text) },
                raw: now.raw ? JSON.stringify(now.raw) : row.raw_data,
                media: now.hasAttachment ? 1 : 0,
            });
        }
        if (page.length === rows) setSyncState(KINDS_CURSOR, JSON.stringify([kind, page.at(-1).at]));
        else if (kind + 1 < OUTDATED_TYPES.length) setSyncState(KINDS_CURSOR, JSON.stringify([kind + 1, 0]));
        else {
            setSyncState(KINDS_REPAIRED, "1");
            clearSyncState(KINDS_CURSOR);
        }
    }).immediate();
    return !messageKindsRepaired();
}

const PATHS_REPAIRED = "devicePathsRepaired";
const PATHS_CURSOR = "devicePathsAt";

/** Whether the phone paths stored as captions were taken out. */
export const devicePathsRepaired = () => Boolean(db) && getSyncState(PATHS_REPAIRED) === "1";

/**
 * Take a phone's own file path out of the text of the photos, videos, voice messages and files stored with one
 * (`isDevicePath`), a step at a time and once, as {@link repairMessageKinds} does: one kind after the other by the index of
 * the kinds, each step one short transaction. The record (`raw_data`) keeps what the phone sent.
 *
 * @param {{rows?: number}} [o] - messages of one step
 * @returns {boolean} whether more is to do
 */
export function repairDevicePaths({ rows = 200 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (devicePathsRepaired()) return false;
    const [kind, after] = JSON.parse(getSyncState(PATHS_CURSOR) ?? "[0,0]");
    const type = DEVICE_PATH_TYPES[kind] ?? null;
    const page = db
        .prepare("SELECT rowid AS at, msgId, text FROM messages WHERE type = ? AND rowid > ? ORDER BY rowid LIMIT ?")
        .all(type, after, rows);
    // A file's own ending decides too, and only the whole record has it.
    const ids = page
        .filter((r) => (type === "file" ? r.text?.includes("/") : isDevicePath(type, r.text)))
        .map((r) => r.msgId);
    const read = db.prepare("SELECT type, text, raw_data FROM messages WHERE msgId = ?");
    const write = db.prepare("UPDATE messages SET text = ?, text_norm = ? WHERE msgId = ?");
    db.transaction(() => {
        for (const id of ids) {
            const row = read.get(id);
            let attachments = [];
            try {
                attachments = JSON.parse(row?.raw_data)?.attachments ?? [];
            } catch {
                // an old record, or none
            }
            if (!Array.isArray(attachments)) attachments = [];
            const [first] = attachments;
            if (!row || !(isDevicePath(row.type, row.text, first) || isPathName(row.type, row.text, first))) continue;
            const text = extractSyncText({}, row.type, attachments);
            write.run(text, foldedText(text), id);
        }
        if (page.length === rows) setSyncState(PATHS_CURSOR, JSON.stringify([kind, page.at(-1).at]));
        else if (kind + 1 < DEVICE_PATH_TYPES.length) setSyncState(PATHS_CURSOR, JSON.stringify([kind + 1, 0]));
        else {
            setSyncState(PATHS_REPAIRED, "1");
            clearSyncState(PATHS_CURSOR);
        }
    }).immediate();
    return !devicePathsRepaired();
}

/**
 * Which of these messages the repair of zCloud files is done with.
 *
 * @param {string[]} msgIds
 * @returns {Set<string>}
 */
export function settledTails(msgIds) {
    if (!db) throw new Error("Database not initialized");
    return new Set(
        db
            .prepare("SELECT msgId FROM cloud_tails_settled WHERE msgId IN (SELECT value FROM json_each(?))")
            .pluck()
            .all(JSON.stringify(msgIds.map(String))),
    );
}

/** Remember messages the repair of zCloud files is done with. @param {string[]} msgIds */
export function settleTails(msgIds) {
    if (!db) throw new Error("Database not initialized");
    const add = db.prepare("INSERT OR IGNORE INTO cloud_tails_settled (msgId) VALUES (?)");
    for (const id of msgIds) add.run(String(id));
}

/** Forget them: the repair is over. */
export function forgetSettledTails() {
    if (!db) throw new Error("Database not initialized");
    db.exec("DELETE FROM cloud_tails_settled");
}

/** Remember that a message was stored without its text. */
function noteUnreadable(msgId, timestamp) {
    db.prepare("INSERT OR IGNORE INTO unreadable_messages (msgId, at) VALUES (?, ?)").run(
        String(msgId),
        Number(timestamp) || 0,
    );
}

/**
 * How many stored messages still lack their text because they were end-to-end encrypted: those noted when they were
 * stored, less the ones a later sync brought in full or that were deleted since. Messages an older version stored were
 * not noted.
 *
 * @returns {{count: number, oldest: number|null}} `oldest`: epoch ms of the first of them
 */
export function countUnreadable() {
    if (!db) throw new Error("Database not initialized");
    // CROSS JOIN fixes the order: from the few ids to their messages. Left to itself SQLite walks every message to look
    // for its id among them: 12 s of a held event loop on 2.5 million rows with none to count.
    const row = db
        .prepare(
            `SELECT count(*) AS n, min(m.timestamp) AS oldest FROM unreadable_messages u
             CROSS JOIN messages m ON m.msgId = u.msgId
             WHERE COALESCE(m.type, '') <> 'deleted' AND json_valid(m.raw_data) AND json_extract(m.raw_data, '$.undecryptable') = 1`,
        )
        .get();
    return { count: Number(row?.n) || 0, oldest: Number(row?.oldest) || null };
}

/**
 * Insert a message only if its msgId is not stored yet -- never update one.
 *
 * msg history's write-back (storeHistoryMessage in ./live-store.js). A stored
 * row keeps every column, which is the point: the listener and later events put things on it that a re-fetch cannot
 * know -- the media downloader's localPath, a receipt's msgStatus, a recall's tombstone, the st/at/cmd a seen receipt
 * echoes back. {@link insertMessage}, the listener's upsert, would replace most of them.
 *
 * Same columns and value mapping as insertMessage.
 *
 * @param {object} msg - the row, as for insertMessage
 * @returns {{changes: number}} 1 when inserted, 0 when the msgId was already stored
 */
export function insertMessageIfAbsent(msg) {
    if (!db) throw new Error("Database not initialized");
    // Leased mode (src/core/fleet-lease.js): a holder whose pool lease ended stores nothing more.
    assertLeaseCurrent();
    if (belowFloor(msg)) return { changes: 0, belowRetentionFloor: true };
    if (belowDeleteMarker(msg?.threadId, msg?.timestamp)) return { changes: 0, belowDeleteMarker: true };
    if (removedForMe(msg?.msgId)) return { changes: 0, removedForMe: true };
    // The stored row stays, but the two may tell whose its ids are.
    if (msg?.raw_data && typeof msg.raw_data === "object") besideStored(msg, { ...msg.raw_data, src: "listen" });

    const stmt = db.prepare(`
    INSERT INTO messages (msgId, threadId, senderId, senderName, text, text_norm, timestamp, type, raw_data, localPath, has_attachment, msgStatus)
    VALUES (@msgId, @threadId, @senderId, @senderName, @text, @text_norm, @timestamp, @type, @raw_data, @localPath, @has_attachment, @msgStatus)
    ON CONFLICT(msgId) DO NOTHING
  `);

    const raw_data =
        typeof msg.raw_data === "object" && msg.raw_data !== null ? JSON.stringify(msg.raw_data) : msg.raw_data;

    return stmt.run({
        msgId: msg.msgId,
        threadId: msg.threadId,
        senderId: msg.senderId,
        senderName: msg.senderName,
        text: msg.text,
        text_norm: foldedText(msg.text),
        timestamp: msg.timestamp,
        type: msg.type,
        raw_data: raw_data,
        localPath: msg.localPath || null,
        has_attachment: msg.has_attachment ? 1 : 0,
        msgStatus: Number.isFinite(Number(msg.msgStatus)) ? Number(msg.msgStatus) : null,
    });
}

/**
 * When a conversation stopped being ours, or null while it is ours.
 *
 * The gone marker. Set by `conv delete` and our own leave, removal or block
 * event ({@link markThreadGone}) and by a full-history conversation list that
 * no longer holds the thread ({@link recordConversationList}); cleared when
 * the account is seen in the conversation again ({@link markThreadBack}).
 * What `sync-media --prune-orphans` and `conv forget --orphans` act on, via
 * {@link getOrphanThreads}.
 *
 * Not the history cutoff: that is {@link getThreadDeleteMarker}, which a
 * return does not clear.
 *
 * @param {string} threadId
 * @returns {number|null} epoch ms
 */
export function getThreadLeftAt(threadId) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT leftAt FROM threads WHERE threadId = ?").get(String(threadId));
    const at = Number(row?.leftAt);
    return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The conversation's delete marker: nothing at or before this time may come
 * back from fetched history. Null when there is none.
 *
 * This cache's per-conversation delete marker. Set with the gone marker by
 * `conv delete` and by our own leave, removal or block ({@link markThreadGone}), and kept when the account comes
 * back -- a deleted DM's old messages stay deleted after the contact writes
 * again, while the conversation itself stops being an orphan.
 *
 * @param {string} threadId
 * @returns {number|null} epoch ms
 */
export function getThreadDeleteMarker(threadId) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT deleteMarkerAt FROM threads WHERE threadId = ?").get(String(threadId));
    const at = Number(row?.deleteMarkerAt);
    return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * Whether the account wrote in a conversation since it was last deleted: one of its own messages here, or the phone's
 * copy said so.
 *
 * @param {string} threadId
 * @param {string} ownId
 * @returns {boolean}
 */
export function hasOwnMessage(threadId, ownId) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    const row = db.prepare("SELECT respondedByMe, deleteMarkerAt FROM threads WHERE threadId = ?").get(id);
    const since = Number(row?.deleteMarkerAt) || 0;
    if (!since && row?.respondedByMe) return true;
    return Boolean(
        db
            .prepare("SELECT 1 FROM messages WHERE senderId IN ('0', ?) AND threadId = ? AND timestamp > ? LIMIT 1")
            .get(String(ownId), id, since),
    );
}

/**
 * How many messages the account sent as important or urgent since a time, on any device this copy hears of.
 *
 * @param {string} ownId
 * @param {number} since - epoch ms
 * @returns {number}
 */
export function countMarkedSince(ownId, since) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            `SELECT COUNT(*) AS n FROM messages WHERE ${ASKS_EXPR} AND timestamp >= ? AND +senderId IN ('0', ?)
             AND json_valid(raw_data) AND json_extract(raw_data, '$.urgency') > 0`,
        )
        .get(since, String(ownId));
    return Number(row?.n) || 0;
}

export function getMessages(threadId, limit = 50, fromTimestamp = null) {
    if (!db) throw new Error("Database not initialized");

    let query = "SELECT * FROM messages WHERE threadId = ?";
    const params = [threadId];

    if (fromTimestamp) {
        query += " AND timestamp < ?";
        params.push(fromTimestamp);
    }

    query += " ORDER BY timestamp DESC LIMIT ?";
    params.push(limit);

    return db.prepare(query).all(...params);
}

/**
 * A conversation's cached messages, newest first, read a few at a time: for a reader that stops early (a list preview,
 * which nearly always needs only the first).
 *
 * @param {string} threadId
 * @param {number} [first=1] - rows read at first
 * @param {number} [page=20] - rows read at a time after that
 * @returns {Generator<object>}
 */
export function* newestMessages(threadId, first = 1, page = 20) {
    if (!db) throw new Error("Database not initialized");
    const read = db.prepare(
        "SELECT * FROM messages WHERE threadId = ? ORDER BY timestamp DESC, msgId DESC LIMIT ? OFFSET ?",
    );
    for (let from = 0, size = first; ; from += size, size = page) {
        const rows = read.all(String(threadId), size, from);
        yield* rows;
        if (rows.length < size) return;
    }
}

/**
 * The newest cached message of each of some conversations, in one statement.
 *
 * @param {Iterable<string>} threadIds
 * @returns {Map<string, object>} those that have one
 */
export function newestMessagesOf(threadIds) {
    if (!db) throw new Error("Database not initialized");
    const rows = db
        .prepare(
            `SELECT m.* FROM json_each(?) AS j CROSS JOIN messages AS m ON m.rowid =
               (SELECT rowid FROM messages WHERE threadId = j.value ORDER BY timestamp DESC, msgId DESC LIMIT 1)`,
        )
        .all(idList(threadIds));
    return new Map(rows.map((r) => [String(r.threadId), r]));
}

/**
 * A thread's cached messages in a time window, oldest first, one page at a time (bug-reports #5: a date range instead
 * of paging back 200 at a time to reach one day).
 *
 * A page never ends inside a run of messages that share one millisecond, so `nextSince` (the last timestamp + 1) starts
 * the next page without skipping or repeating any. A page whose every row shares one millisecond takes that whole run,
 * even past `limit`.
 *
 * @param {string} threadId
 * @param {{since?: number|null, until?: number|null, limit?: number}} [o] - epoch-ms bounds, both inclusive
 * @returns {{rows: object[], nextSince: number|null}} `nextSince` is null when nothing is left in the window
 */
export function getMessagesInRange(threadId, { since = null, until = null, limit = 200 } = {}) {
    if (!db) throw new Error("Database not initialized");
    const where = ["threadId = ?"];
    const params = [String(threadId)];
    if (since !== null && since !== undefined) {
        where.push("timestamp >= ?");
        params.push(Number(since));
    }
    if (until !== null && until !== undefined) {
        where.push("timestamp <= ?");
        params.push(Number(until));
    }
    const sql = `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY timestamp ASC, msgId ASC`;
    const rows = db.prepare(`${sql} LIMIT ?`).all(...params, limit + 1);
    if (rows.length <= limit) return { rows, nextSince: null };

    let page = rows.slice(0, limit);
    const lastTs = Number(page[page.length - 1].timestamp);
    if (Number(rows[limit].timestamp) === lastTs) {
        const before = page.filter((r) => Number(r.timestamp) !== lastTs);
        page = before.length
            ? before
            : db
                  .prepare("SELECT * FROM messages WHERE threadId = ? AND timestamp = ? ORDER BY msgId ASC")
                  .all(String(threadId), lastTs);
    }
    const next = Number(page[page.length - 1].timestamp) + 1;
    const more = until === null || until === undefined || next <= Number(until);
    return { rows: page, nextSince: more ? next : null };
}

/**
 * Every cached message of a thread in a time window, oldest first, read in pages of 1000 (`getMessagesInRange`), up
 * to `cap` messages.
 *
 * @param {string} threadId
 * @param {{since?: number|null, until?: number|null, cap?: number}} [o]
 * @returns {{rows: object[], hasMore: boolean}} `hasMore`: the cap left messages of the window out
 */
export function getAllMessagesInRange(threadId, { since = null, until = null, cap = Infinity } = {}) {
    const rows = [];
    let next = since;
    for (;;) {
        const page = getMessagesInRange(threadId, { since: next, until, limit: Math.min(1000, cap - rows.length) });
        rows.push(...page.rows);
        if (rows.length >= cap)
            return { rows: rows.slice(0, cap), hasMore: rows.length > cap || page.nextSince !== null };
        if (page.nextSince === null) return { rows, hasMore: false };
        next = page.nextSince;
    }
}

/**
 * One message by its global id, or null.
 *
 * Callers that hold a msgId and nothing else (the MCP media tool, a delete
 * that needs the row's cliMsgId) had to scan a thread's messages to find it.
 *
 * @param {string} msgId
 * @returns {object|null}
 */
export function getMessageById(msgId) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("SELECT * FROM messages WHERE msgId = ?").get(String(msgId)) || null;
}

/**
 * The conversations of some messages, in one statement and without reading the rows' content.
 *
 * @param {Array<string|number>} msgIds
 * @returns {Map<string, string>} msgId -> threadId, for the messages known here
 */
export function getThreadsOfMessages(msgIds) {
    if (!db) throw new Error("Database not initialized");
    const rows = db
        .prepare("SELECT msgId, threadId FROM messages WHERE msgId IN (SELECT value FROM json_each(?))")
        .all(idList(msgIds));
    return new Map(rows.filter((r) => r.threadId).map((r) => [String(r.msgId), String(r.threadId)]));
}

/**
 * Fill in `text_norm` for the rows that have a `text` and no fold yet (rows written before the column existed).
 *
 * One way only: the fold comes from `text` and never from `raw_data`, and a row that already has one is not
 * touched, so running it again, or beside a live writer, changes nothing it should not. It is derived data, not a
 * message write: no `text`, `type` or any other column changes.
 *
 * @param {object} [opts]
 * @param {number} [opts.chunk=5000] - rows per transaction (a live writer waits at most one chunk)
 * @param {number} [opts.maxRows=Infinity] - stop after this many rows
 * @param {(done: number) => void} [opts.onProgress]
 * @returns {{updated: number, remaining: boolean}}
 */
export function backfillTextNorm({ chunk = 5000, maxRows = Infinity, onProgress } = {}) {
    if (!db) throw new Error("Database not initialized");
    // Lists exactly the rows still to fill, so "any left?" and "the next chunk" cost nothing once most are done.
    db.exec(
        "CREATE INDEX IF NOT EXISTS idx_messages_norm_todo ON messages(msgId) WHERE text_norm IS NULL AND text IS NOT NULL",
    );
    const pick = db.prepare("SELECT msgId, text FROM messages WHERE text_norm IS NULL AND text IS NOT NULL LIMIT ?");
    const fill = db.prepare("UPDATE messages SET text_norm = ? WHERE msgId = ? AND text_norm IS NULL");
    let updated = 0;
    while (updated < maxRows) {
        const rows = pick.all(Math.min(chunk, maxRows - updated));
        if (!rows.length) break;
        db.transaction(() => {
            for (const r of rows) fill.run(stripVietnamese(r.text), r.msgId);
        })();
        updated += rows.length;
        onProgress?.(updated);
    }
    const remaining = Boolean(
        db.prepare("SELECT 1 FROM messages WHERE text_norm IS NULL AND text IS NOT NULL LIMIT 1").get(),
    );
    return { updated, remaining };
}

/**
 * Make the search fast, a slice at a time: fold the rows that have no fold, then build a trigram full-text index
 * (FTS5) of the folded text and a timestamp index. On 421,000 messages this turns a search for a rare word from 6 s into
 * 3 ms, and the tab counts of a common one from 1.9 s into 0.14 s.
 *
 * Built so a live daemon is never stopped by it: every step is a short transaction, the triggers that keep the index
 * current go in before the existing rows are indexed (so no row falls between), indexing a row twice is harmless
 * (`INSERT OR REPLACE`), and a run that stops half way (a budget, Ctrl+C, a crash) carries on where it was. Until it is
 * done a search still answers correctly, by scanning; {@link searchMessageRows} asks for a slice before each search.
 *
 * @param {object} [opts]
 * @param {number} [opts.budgetMs=Infinity] - stop after about this long (0: do nothing)
 * @param {boolean} [opts.foldOnly=false] - stop once every row has its fold
 * @param {number} [opts.sliceRows=20000] - rows indexed per transaction
 * @param {number} [opts.foldRows=5000] - rows folded per transaction
 * @param {(p: {phase: string, done: number, total: number|null}) => void} [opts.onProgress] - called after each slice
 *   is committed
 * @returns {{ready: boolean, phase: "ready"|"fold"|"index"}}
 */
export function ensureSearchIndex({
    budgetMs = Infinity,
    sliceRows = 20000,
    foldRows = 5000,
    foldOnly = false,
    onProgress,
} = {}) {
    if (!db) throw new Error("Database not initialized");
    if (searchReady) return { ready: true, phase: "ready" };
    if (String(getSyncState("searchIndexReady")) === "1") {
        searchReady = true;
        return { ready: true, phase: "ready" };
    }
    if (budgetMs <= 0) return { ready: false, phase: "fold" };
    const deadline = Date.now() + budgetMs;

    // 1. Fold what has no fold.
    let folded = 0;
    let total = null;
    for (;;) {
        const r = backfillTextNorm({
            chunk: Math.min(5000, foldRows),
            maxRows: foldRows,
            onProgress: (d) => onProgress?.({ phase: "fold", done: folded + d, total }),
        });
        if (total === null) total = r.updated + (r.remaining ? foldTodoCount() : 0);
        folded += r.updated;
        if (!r.remaining) break;
        if (Date.now() >= deadline) return { ready: false, phase: "fold" };
    }
    if (foldOnly) return { ready: false, phase: "index" };

    // 2. The index and the triggers that keep it. Triggers first: a row written from now on is indexed by its own
    //    trigger, and every row written before is at or below the highest rowid read in step 3.
    db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text_norm, tokenize='trigram');
        CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages WHEN new.text_norm IS NOT NULL BEGIN
            INSERT INTO messages_fts(rowid, text_norm) VALUES (new.rowid, new.text_norm);
        END;
        CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
            DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF text_norm ON messages BEGIN
            DELETE FROM messages_fts WHERE rowid = old.rowid;
            INSERT INTO messages_fts(rowid, text_norm) SELECT new.rowid, new.text_norm WHERE new.text_norm IS NOT NULL;
        END;
    `);
    if (Date.now() >= deadline) return { ready: false, phase: "index" };
    // The newest-first order of every search, so a common word is answered by the first rows of this index.
    db.exec("CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp DESC, msgId DESC)");

    // 3. Index the rows that exist, in slices.
    const max = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get().m;
    let cursor = Number(getSyncState("searchIndexCursor")) || 0;
    const slice = db.prepare(
        "INSERT OR REPLACE INTO messages_fts(rowid, text_norm) SELECT rowid, text_norm FROM messages WHERE rowid > ? AND rowid <= ? AND text_norm IS NOT NULL",
    );
    while (cursor < max) {
        if (Date.now() >= deadline) return { ready: false, phase: "index" };
        const to = Math.min(max, cursor + sliceRows);
        db.transaction(() => {
            slice.run(cursor, to);
            setSyncState("searchIndexCursor", to);
        })();
        cursor = to;
        onProgress?.({ phase: "index", done: cursor, total: max });
    }
    setSyncState("searchIndexReady", "1");
    searchReady = true;
    return { ready: true, phase: "ready" };
}

/** The index of the download queue: the files not downloaded yet, newest first ({@link getAttachmentMessages}). */
const QUEUE_INDEX = "idx_messages_queue";
let queueIndexGen = -1;

/**
 * Whether the download queue's index is there. It is built beside a daemon ({@link buildQueueIndex}), so a database no
 * daemon has served yet has none; a yes is remembered, a no is asked again.
 *
 * @returns {boolean}
 */
export function queueIndexReady() {
    if (!db) return false;
    if (queueIndexGen === dbGeneration) return true;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(QUEUE_INDEX)) return false;
    queueIndexGen = dbGeneration;
    return true;
}

/**
 * Read a stretch of the messages, and nothing else: what an index build that follows would wait for the disk for, with
 * the write lock held, is then in memory.
 *
 * @param {number} after - the row to go on after; 0 at first
 * @param {{rows?: number}} [o] - row numbers read in one step
 * @returns {number|null} the next `after`; null at the end
 */
export function readMessagesAhead(after, { rows = 2000 } = {}) {
    if (!db) throw new Error("Database not initialized");
    const { m } = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get();
    if (after >= m) return null;
    const read = "SELECT COUNT(mediaGoneAt), COUNT(mediaPrunedAt), COUNT(has_attachment) FROM messages";
    db.prepare(`${read} WHERE rowid > ? AND rowid <= ?`).get(after, after + rows);
    return after + rows;
}

/**
 * Build the download queue's index, once. One statement that reads every message (about as long as the timestamp index
 * of the search takes), so it runs in the index builder's thread (./search-index-worker.js), never when a database
 * opens. `mediaGoneAt` and `mediaPrunedAt` are in it so the rows a download skips are passed over in the index.
 */
export function buildQueueIndex() {
    if (!db) throw new Error("Database not initialized");
    db.exec(
        `CREATE INDEX IF NOT EXISTS ${QUEUE_INDEX} ON messages(timestamp DESC, msgId DESC, mediaGoneAt, mediaPrunedAt) ` +
            "WHERE has_attachment = 1 AND localPath IS NULL",
    );
}

/** What the gallery of a conversation lists by the message's own type: pictures and films, and files; `p`: the row. */
const galleryTypes = (p) => `${p}.type IN ('photo', 'video', 'doodle', 'gif', 'file')`;
const galleryKind = (p) => `CASE ${p}.type WHEN 'file' THEN 2 ELSE 1 END`;
/**
 * A message that may hold a link: a link's card, and a text or caption with something like an address in it. The reader
 * then looks for the address itself (src/core/gallery.js), so a word with a dot in it costs an entry, never a wrong hit.
 */
const galleryLink = (p) =>
    `(${p}.type = 'link' OR (${p}.type IN ('text', 'photo', 'video', 'doodle') AND (instr(${p}.text, '://') > 0 ` +
    `OR ${p}.text GLOB '*[0-9A-Za-z].[A-Za-z][A-Za-z]*')))`;
const GALLERY_KINDS = Object.freeze({ media: 1, file: 2, link: 3 });
/** The gallery's entries of the messages `from` gives as `p`, a row per kind. */
const galleryEntries = (p, from) => {
    const place = `SELECT COALESCE(${p}.threadId, ''),`;
    const rest = `COALESCE(${p}.timestamp, 0), ${p}.msgId, ${p}.senderId ${from} ${p}.msgId IS NOT NULL AND`;
    return [`${place} ${galleryKind(p)}, ${rest} ${galleryTypes(p)}`, `${place} 3, ${rest} ${galleryLink(p)}`];
};
/** The most messages one page reads through while the gallery's index is not built yet. */
const GALLERY_WALK_ROWS = 4000;
let galleryIndexGen = -1;

/**
 * Whether the gallery's index is there: as {@link queueIndexReady}, it is built beside a daemon.
 *
 * @returns {boolean}
 */
export function galleryIndexReady() {
    if (!db) return false;
    if (galleryIndexGen === dbGeneration) return true;
    if (String(getSyncState("galleryIndexReady")) !== "1") return false;
    galleryIndexGen = dbGeneration;
    return true;
}

/**
 * Build the gallery's index a step at a time, in the index builder's thread (./search-index-worker.js). It is a table of
 * its own (`message_gallery`), not an index of `messages`: `CREATE INDEX` reads every message in one statement and holds
 * the write lock all the while, seconds on a slow disk, and a live message waits for it on the daemon's thread. As with
 * the search index the triggers that keep it go in first, on an empty table; then the messages that were there are read
 * in short transactions, each slice into the page cache before the lock is taken. What was cut short goes on.
 *
 * @param {{sliceRows?: number}} [o] - messages read in one step
 * @returns {boolean} whether more is to do
 */
export function buildGalleryIndex({ sliceRows = 500 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (galleryIndexReady()) return false;
    const max = Number(getSyncState("galleryIndexMax") ?? NaN);
    if (!Number.isFinite(max)) {
        const remove =
            "DELETE FROM message_gallery WHERE threadId = COALESCE(old.threadId, '') AND kind IN (1, 2, 3) " +
            "AND timestamp = COALESCE(old.timestamp, 0) AND msgId = old.msgId;";
        // Never a conflict: a trigger that fails would take the message with it.
        const add = [
            remove.replaceAll("old.", "new."),
            ...galleryEntries("new", "WHERE").map((e) => `INSERT INTO message_gallery ${e};`),
        ].join(" ");
        const changed = ["threadId", "timestamp", "msgId", "senderId", "type", "text"];
        db.transaction(() => {
            // `immediate`, here and below: a write that has to wait for another one waits, it does not fail.
            db.exec(`
                CREATE TABLE IF NOT EXISTS message_gallery (
                    threadId TEXT NOT NULL, kind INTEGER NOT NULL, timestamp INTEGER NOT NULL, msgId TEXT NOT NULL,
                    senderId TEXT, PRIMARY KEY (threadId, kind, timestamp, msgId)
                ) WITHOUT ROWID;
                -- Of builds before 4.9.0 was released.
                DROP INDEX IF EXISTS idx_messages_gallery;
                DROP INDEX IF EXISTS idx_messages_links;
                CREATE TRIGGER IF NOT EXISTS message_gallery_ai AFTER INSERT ON messages BEGIN ${add} END;
                CREATE TRIGGER IF NOT EXISTS message_gallery_ad AFTER DELETE ON messages BEGIN ${remove} END;
                CREATE TRIGGER IF NOT EXISTS message_gallery_au AFTER UPDATE OF ${changed.join(", ")} ON messages
                WHEN ${changed.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")} BEGIN ${remove} ${add} END;
            `);
            const { m } = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get();
            setSyncState("galleryIndexCursor", 0);
            setSyncState("galleryIndexMax", m);
        }).immediate();
        return true;
    }
    const cursor = Number(getSyncState("galleryIndexCursor")) || 0;
    if (cursor >= max) {
        setSyncState("galleryIndexReady", "1");
        return false;
    }
    const to = Math.min(max, cursor + sliceRows);
    db.prepare("SELECT SUM(LENGTH(text)) + COUNT(senderId) FROM messages WHERE rowid > ? AND rowid <= ?").get(
        cursor,
        to,
    );
    db.transaction(() => {
        for (const e of galleryEntries("m", "FROM messages m WHERE m.rowid > ? AND m.rowid <= ? AND"))
            db.prepare(`INSERT OR REPLACE INTO message_gallery ${e}`).run(cursor, to);
        setSyncState("galleryIndexCursor", to);
    }).immediate();
    return true;
}

/**
 * The stored messages of one conversation with a picture or film (`media`), a file (`file`) or, perhaps, a link
 * (`link`), newest first, from an index of just those: a long stretch of plain text costs nothing. Until the index
 * is built ({@link buildGalleryIndex}) one call reads through at most {@link GALLERY_WALK_ROWS} messages and says where
 * it stopped, so it is short on any account.
 *
 * @param {object} spec
 * @param {string} spec.threadId
 * @param {"media"|"file"|"link"} spec.kind
 * @param {string} [spec.senderId]
 * @param {number|null} [spec.since] - epoch ms, inclusive
 * @param {number|null} [spec.until] - epoch ms, inclusive
 * @param {{timestamp: number, msgId: string}|null} [spec.after] - go on after this one
 * @param {number} [spec.limit=50]
 * @returns {{rows: object[], last: {timestamp: number, msgId: string}|null, more: boolean}} `last`: where the next call
 *   goes on; `more`: older ones may follow it
 */
export function galleryRows({ threadId, kind, senderId, since = null, until = null, after = null, limit = 50 }) {
    if (!db) throw new Error("Database not initialized");
    const what =
        kind === "link"
            ? galleryLink("m")
            : `${galleryTypes("m")} AND ${galleryKind("m")} = ${GALLERY_KINDS[kind === "file" ? "file" : "media"]}`;
    const place = ["threadId = ?"];
    const at = [String(threadId)];
    if (Number.isFinite(since)) (place.push("timestamp >= ?"), at.push(since));
    if (Number.isFinite(until)) (place.push("timestamp <= ?"), at.push(until));
    if (after) {
        place.push("timestamp <= ? AND (timestamp < ? OR msgId < ?)");
        at.push(Number(after.timestamp), Number(after.timestamp), String(after.msgId));
    }
    const bySender = senderId ? " AND senderId = ?" : "";
    const sender = senderId ? [String(senderId)] : [];
    const order = "ORDER BY timestamp DESC, msgId DESC LIMIT ?";
    const placeOf = (r) => (r ? { timestamp: Number(r.timestamp) || 0, msgId: String(r.msgId) } : null);
    if (galleryIndexReady()) {
        const g = place.map((p) => `(${p.replace(/\b(threadId|timestamp|msgId)\b/g, "g.$1")})`).join(" AND ");
        // The message has the last word: an entry whose message is another now is passed over.
        const rows = db
            .prepare(
                `SELECT m.* FROM message_gallery g CROSS JOIN messages m ON m.msgId = g.msgId WHERE g.kind = ? AND ${g} ` +
                    `AND m.threadId = g.threadId AND COALESCE(m.timestamp, 0) = g.timestamp AND ${what}` +
                    `${senderId ? " AND g.senderId = ?" : ""} ORDER BY g.timestamp DESC, g.msgId DESC LIMIT ?`,
            )
            .all(GALLERY_KINDS[kind] ?? GALLERY_KINDS.media, ...at, ...sender, limit);
        return { rows, last: placeOf(rows.at(-1)), more: rows.length >= limit };
    }
    const walked = db
        .prepare(
            `SELECT msgId, timestamp, (${what}${bySender}) AS hit FROM messages m WHERE ${place.join(" AND ")} ${order}`,
        )
        .all(...sender, ...at, GALLERY_WALK_ROWS);
    const read = db.prepare("SELECT * FROM messages WHERE msgId = ?");
    const rows = [];
    let last = null;
    for (const r of walked) {
        last = r;
        if (r.hit) rows.push(read.get(r.msgId));
        if (rows.length >= limit) break;
    }
    return { rows, last: placeOf(last), more: rows.length >= limit || walked.length >= GALLERY_WALK_ROWS };
}

/** What may be a sticker or a GIF, by the message's own fields; `p`: the row. A picture sent as a sticker names a webp. */
const STICKER_TYPES = Object.freeze(["sticker", "gif", "photo"]);
const mayBeSticker = (p) =>
    `(${p}.type IN ('sticker', 'gif') OR (${p}.type = 'photo' AND instr(${p}.raw_data, 'webp') > 0))`;
const stickerEntries = (p, from) =>
    `SELECT COALESCE(${p}.senderId, ''), ${p}.type = 'photo', COALESCE(${p}.timestamp, 0), ${p}.msgId ${from} ` +
    `${p}.msgId IS NOT NULL ` +
    `AND ${mayBeSticker(p)}`;
let stickerIndexGen = -1;

/**
 * Whether the index of the stickers and GIFs each person sent is there: as {@link galleryIndexReady}, built beside a
 * daemon.
 *
 * @returns {boolean}
 */
export function stickerIndexReady() {
    if (!db) return false;
    if (stickerIndexGen === dbGeneration) return true;
    if (String(getSyncState("stickerIndexReady")) !== "1") return false;
    stickerIndexGen = dbGeneration;
    return true;
}

/**
 * Build the index of the stickers and GIFs by who sent them and when, a step at a time, as {@link buildGalleryIndex}: a
 * table with triggers, then the messages that were there. Only the stickers, GIFs and pictures are read, by the index
 * of the types. Without it the last stickers an account sent took a read of every message it ever sent.
 *
 * @param {{sliceRows?: number}} [o] - messages read in one step
 * @returns {boolean} whether more is to do
 */
export function buildStickerIndex({ sliceRows = 200 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (stickerIndexReady()) return false;
    const at = /^(\d+):(\d+)$/.exec(getSyncState("stickerIndexCursor") ?? "");
    if (!at) {
        const remove =
            "DELETE FROM message_stickers WHERE senderId = COALESCE(old.senderId, '') AND picture = (old.type = 'photo') " +
            "AND timestamp = COALESCE(old.timestamp, 0) AND msgId = old.msgId;";
        const add =
            remove.replaceAll("old.", "new.") + ` INSERT INTO message_stickers ${stickerEntries("new", "WHERE")};`;
        const changed = ["senderId", "timestamp", "msgId", "type", "raw_data"];
        db.transaction(() => {
            db.exec(`
                CREATE TABLE IF NOT EXISTS message_stickers (
                    senderId TEXT NOT NULL, picture INTEGER NOT NULL, timestamp INTEGER NOT NULL, msgId TEXT NOT NULL,
                    PRIMARY KEY (senderId, picture, timestamp, msgId)
                ) WITHOUT ROWID;
                CREATE TRIGGER IF NOT EXISTS message_stickers_ai AFTER INSERT ON messages
                WHEN ${mayBeSticker("new")} BEGIN ${add} END;
                CREATE TRIGGER IF NOT EXISTS message_stickers_ad AFTER DELETE ON messages
                WHEN ${mayBeSticker("old")} BEGIN ${remove} END;
                CREATE TRIGGER IF NOT EXISTS message_stickers_au AFTER UPDATE OF ${changed.join(", ")} ON messages
                WHEN (${mayBeSticker("old")} OR ${mayBeSticker("new")})
                    AND (${changed.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")})
                BEGIN ${remove} ${add} END;
            `);
            setSyncState("stickerIndexCursor", "0:0");
        }).immediate();
        return true;
    }
    const [type, after] = [Number(at[1]), Number(at[2])];
    if (type >= STICKER_TYPES.length) {
        setSyncState("stickerIndexReady", "1");
        return false;
    }
    const ids = db
        .prepare("SELECT rowid AS id FROM messages WHERE type = ? AND rowid > ? ORDER BY rowid LIMIT ?")
        .all(STICKER_TYPES[type], after, sliceRows)
        .map((r) => r.id);
    const some = JSON.stringify(ids);
    const from = "FROM json_each(?) AS j CROSS JOIN messages AS m ON m.rowid = j.value WHERE";
    // Read before the lock is taken, as the gallery's.
    if (ids.length) db.prepare(`SELECT COUNT(*) FROM (${stickerEntries("m", from)})`).get(some);
    db.transaction(() => {
        if (ids.length) db.prepare(`INSERT OR REPLACE INTO message_stickers ${stickerEntries("m", from)}`).run(some);
        setSyncState("stickerIndexCursor", ids.length < sliceRows ? `${type + 1}:0` : `${type}:${ids.at(-1)}`);
    }).immediate();
    return true;
}

/** Rows read at a time by {@link sentStickerRows}. */
const STICKER_PAGE = 12;

/**
 * The cached messages of one sender that may be a sticker or a GIF, newest first, read a few at a time: the stickers and
 * GIFs, or the pictures, of which few are one, so that they take no place from the others. Until their index is built
 * ({@link buildStickerIndex}, {@link stickerIndexReady}) only those among the last stored ones of all senders are found.
 *
 * @param {string} senderId
 * @param {{pictures: boolean, most: number}} o - `most`: how many at most
 * @returns {Generator<object>}
 */
export function* sentStickerRows(senderId, { pictures, most }) {
    if (!db) throw new Error("Database not initialized");
    const sender = String(senderId);
    if (!stickerIndexReady()) {
        const last = db.prepare("SELECT * FROM messages WHERE type = ? ORDER BY rowid DESC LIMIT ?");
        const rows = STICKER_TYPES.filter((t) => (t === "photo") === pictures)
            .flatMap((t) => last.all(t, most))
            .filter((m) => String(m.senderId) === sender);
        yield* rows.sort((a, b) => b.timestamp - a.timestamp || (a.msgId < b.msgId ? 1 : -1)).slice(0, most);
        return;
    }
    // The message has the last word, as in galleryRows.
    const page = db.prepare(
        `SELECT m.*, s.timestamp AS at FROM message_stickers AS s CROSS JOIN messages AS m ON m.msgId = s.msgId
         WHERE s.senderId = ? AND s.picture = ? AND s.timestamp <= ? AND (s.timestamp < ? OR s.msgId < ?)
         AND m.senderId = s.senderId AND ${mayBeSticker("m")} ORDER BY s.timestamp DESC, s.msgId DESC LIMIT ?`,
    );
    let from = [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, ""];
    for (let left = most; left > 0; left -= STICKER_PAGE) {
        const rows = page.all(sender, pictures ? 1 : 0, ...from, STICKER_PAGE);
        for (const { at, ...row } of rows.slice(0, left)) {
            yield row;
            from = [at, at, String(row.msgId)];
        }
        if (rows.length < STICKER_PAGE) return;
    }
}

/** How many rows still have a text and no fold. */
function foldTodoCount() {
    return db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text_norm IS NULL AND text IS NOT NULL").get().n;
}

/** A keyword in more messages than this is "common": see {@link isCommonKeyword}. */
const COMMON_KEYWORD_ROWS = 5000;
/** The most messages a page of a common keyword reads newest first before it asks the index for the older ones. */
const WALK_ROWS = 4000;

/** The keyword as the trigram index takes it: one phrase. */
const ftsPhrase = (text) => `"${text.replace(/"/g, '""')}"`;

/**
 * Whether so many messages hold the keyword that a page is found sooner by walking the messages newest first than by
 * collecting every match and sorting them. The index answers it, reading no more than the threshold.
 *
 * @param {string} text - the folded keyword
 * @returns {boolean}
 */
function isCommonKeyword(text) {
    if (!searchReady || [...text].length < 3) return false;
    const { n } = db
        .prepare("SELECT COUNT(*) AS n FROM (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? LIMIT ?)")
        .get(ftsPhrase(text), COMMON_KEYWORD_ROWS + 1);
    return n > COMMON_KEYWORD_ROWS;
}

/**
 * The WHERE of a search: what a message must be to be a hit, apart from where the page starts. `walk` leaves the
 * trigram index out, for a page read newest first until it is full.
 */
function searchWhere({ norm, threadId, senderId, since, until, types, walk = false }) {
    const text = String(norm ?? "");
    const like = `%${text.replace(/[\\%_]/g, "\\$&")}%`;
    const where = ["COALESCE(type, '') != 'deleted'"];
    const params = [];
    if (!text) {
        // No word: the messages of a type, whatever they say (a photo has no text at all).
    } else if (searchReady) {
        // The trigram index narrows to the rows holding the keyword (it needs three characters); the LIKE then makes
        // the match exact, so the index can only ever make a search faster, never change what it finds.
        if (!walk && [...text].length >= 3) {
            where.push("rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)");
            params.push(ftsPhrase(text));
        }
        where.push("text_norm LIKE ? ESCAPE '\\'");
        params.push(like);
    } else {
        // Not indexed yet: scan, and fold on the fly the rows that have no fold, so nothing is missed.
        where.push(
            "(text_norm LIKE ? ESCAPE '\\' OR (text_norm IS NULL AND text IS NOT NULL AND vn_strip(text) LIKE ? ESCAPE '\\'))",
        );
        params.push(like, like);
    }
    if (threadId) {
        where.push("threadId = ?");
        params.push(String(threadId));
    }
    if (senderId) {
        where.push("senderId = ?");
        params.push(String(senderId));
    }
    if (Number.isFinite(since)) {
        where.push("timestamp >= ?");
        params.push(Number(since));
    }
    if (Number.isFinite(until)) {
        where.push("timestamp <= ?");
        params.push(Number(until));
    }
    if (Array.isArray(types) && types.length) {
        where.push(`type IN (${types.map(() => "?").join(",")})`);
        params.push(...types.map(String));
    }
    return { where, params };
}

/**
 * What a search does before it runs: a slice of the index per search until it is complete, so the cost is bounded and
 * the search is correct whether or not the slice finished. One exception: when many rows still have no fold, finishing
 * the fold costs about what scanning them with the fold done on the fly would (18 s against 27 s on 421,000 messages),
 * and only the first search ever meets it, so it is finished first, with progress.
 */
function prepareSearch() {
    const first = ensureSearchIndex({ budgetMs: searchBudgetMs, onProgress: searchProgress });
    if (!first.ready && first.phase === "fold" && searchBudgetMs > 0) {
        ensureSearchIndex({ budgetMs: Infinity, foldOnly: true, onProgress: searchProgress });
    }
}

/** The statement of one page of a search, and its parameters. */
function searchStatement(spec, { walk = false, from = null, before = null } = {}) {
    const { where, params } = searchWhere({ ...spec, walk });
    if (spec.after) {
        const ts = Number(spec.after.timestamp);
        where.push("(timestamp < ? OR (timestamp = ? AND msgId < ?))");
        params.push(ts, ts, String(spec.after.msgId));
        if (walk) {
            // Says nothing new, but the walk can start at it: a pair cannot be looked up in the index.
            where.push("timestamp <= ?");
            params.push(ts);
        }
    }
    if (from !== null) {
        where.push("timestamp >= ?");
        params.push(from);
    }
    if (before !== null) {
        // The `+` keeps this a check on the matches found, not a reason to walk the older messages one by one.
        where.push("(+timestamp < ? OR timestamp IS NULL)");
        params.push(before);
    }
    params.push(Number.isFinite(spec.limit) ? spec.limit : -1);
    return {
        stmt: db.prepare(
            `SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, msgId DESC LIMIT ?`,
        ),
        params,
    };
}

/**
 * How far back a walk of {@link WALK_ROWS} messages reaches from where a page starts: the timestamp of the last one, or
 * null when there are not that many. Answered by the index alone, without reading a message.
 *
 * @param {object} spec - as {@link searchMessageRows}
 * @returns {number|null}
 */
function walkEnd({ threadId, until, after }) {
    const where = ["timestamp <= ?"];
    const params = [Math.min(...[until, after?.timestamp].filter(Number.isFinite), Number.MAX_SAFE_INTEGER)];
    if (threadId) {
        where.push("threadId = ?");
        params.push(String(threadId));
    }
    const row = db
        .prepare(
            `SELECT timestamp AS ts FROM messages WHERE ${where.join(" AND ")} ORDER BY timestamp DESC LIMIT 1 OFFSET ?`,
        )
        .get(...params, WALK_ROWS - 1);
    return row?.ts ?? null;
}

/**
 * The rows of a search, newest first, one at a time. For a page of a common keyword the newest messages are read
 * directly, which usually fills it at once; when they do not (the word was common long ago, or in other
 * conversations), the index gives the older ones, so a page never costs more than that bounded walk on top of a plain
 * search.
 *
 * @param {object} spec - as {@link iterateSearchRows}
 */
function* searchRows(spec) {
    if (spec.norm) prepareSearch();
    // A filter by sender or type can leave few hits however common the word is, so those go straight to the index.
    const walk =
        spec.paged && spec.norm && !spec.senderId && !spec.types?.length && isCommonKeyword(String(spec.norm ?? ""));
    if (!walk) {
        const { stmt, params } = searchStatement(spec);
        yield* stmt.iterate(...params);
        return;
    }
    const from = walkEnd(spec);
    const near = searchStatement(spec, { walk: true, from });
    let left = Number.isFinite(spec.limit) ? spec.limit : Infinity;
    for (const row of near.stmt.iterate(...near.params)) {
        left -= 1;
        yield row;
    }
    if (from === null || left <= 0) return;
    const older = searchStatement({ ...spec, limit: Number.isFinite(left) ? left : undefined }, { before: from });
    yield* older.stmt.iterate(...older.params);
}

/**
 * The rows of one page of a search, newest first, by the folded text.
 *
 * Purely local SQLite: it never touches the Zalo network. Recalled and deleted tombstones are left out. A match is a
 * substring of `text_norm`; the caller folds the keyword (src/utils/vn-text.js) and decides what an "exact" match
 * adds. Pages are keyed on `(timestamp, msgId)`, so a new message arriving between two pages cannot shift one.
 *
 * @param {object} spec
 * @param {string} [spec.norm] - the folded keyword; without one, every message the other filters leave
 * @param {string} [spec.threadId]
 * @param {string} [spec.senderId]
 * @param {number} [spec.since] - epoch ms, inclusive
 * @param {number} [spec.until] - epoch ms, inclusive
 * @param {string[]} [spec.types] - message types (`text`, `photo`, `file`, ...)
 * @param {{timestamp: number, msgId: string}|null} [spec.after] - the last row of the previous page
 * @param {number} [spec.limit=50]
 * @returns {Array<object>}
 */
export function searchMessageRows(spec = {}) {
    if (!db) throw new Error("Database not initialized");
    const limit = Number.isFinite(spec.limit) ? spec.limit : 50;
    return [...searchRows({ ...spec, limit, paged: limit > 0 })];
}

/**
 * The same rows, one at a time and with no limit: for a caller that checks each row itself (the exact-accents mode)
 * and stops when it has enough, which a fixed-size page cannot do without asking again from the start.
 *
 * @param {object} spec - as {@link searchMessageRows}, without `limit`
 * @param {boolean} [spec.paged=false] - the caller stops at a page, so a common keyword is read newest first
 * @returns {IterableIterator<object>}
 */
export function* iterateSearchRows(spec = {}) {
    if (!db) throw new Error("Database not initialized");
    yield* searchRows({ ...spec, limit: undefined });
}

/**
 * How many messages match, by message type: the numbers on a search's tabs. Ignores `types` and `after`, so the tabs
 * count the whole result whichever one is open.
 *
 * @param {object} spec - as {@link searchMessageRows}
 * @returns {Record<string, number>}
 */
export function countSearchMatchesByType(spec = {}) {
    if (!db) throw new Error("Database not initialized");
    if (spec.norm) prepareSearch();
    const { where, params } = searchWhere({ ...spec, types: undefined });
    const rows = db
        .prepare(
            `SELECT COALESCE(type, '') AS type, COUNT(*) AS n FROM messages WHERE ${where.join(" AND ")} GROUP BY 1`,
        )
        .all(...params);
    return Object.fromEntries(rows.map((r) => [r.type, r.n]));
}

/**
 * The messages around one in its conversation: up to `before` older and `after` newer, oldest first, the message
 * itself left out. Tombstones are left out too.
 *
 * @param {string} threadId
 * @param {{timestamp: number, msgId: string}} anchor
 * @param {number} before
 * @param {number} after
 * @returns {{before: object[], after: object[]}}
 */
export function getMessagesAround(threadId, anchor, before = 2, after = 2) {
    if (!db) throw new Error("Database not initialized");
    const ts = Number(anchor.timestamp);
    const id = String(anchor.msgId);
    const older = db
        .prepare(
            `SELECT * FROM messages WHERE threadId = ? AND COALESCE(type, '') != 'deleted'
             AND (timestamp < ? OR (timestamp = ? AND msgId < ?)) ORDER BY timestamp DESC, msgId DESC LIMIT ?`,
        )
        .all(String(threadId), ts, ts, id, Math.max(0, before));
    const newer = db
        .prepare(
            `SELECT * FROM messages WHERE threadId = ? AND COALESCE(type, '') != 'deleted'
             AND (timestamp > ? OR (timestamp = ? AND msgId > ?)) ORDER BY timestamp ASC, msgId ASC LIMIT ?`,
        )
        .all(String(threadId), ts, ts, id, Math.max(0, after));
    return { before: older.reverse(), after: newer };
}

/**
 * The oldest message in the cache, for one conversation or (with none) for the whole account: how far back a search
 * can reach.
 *
 * @param {string} [threadId]
 * @returns {number|null} epoch ms
 */
export function getOldestCachedTimestamp(threadId) {
    if (!db) throw new Error("Database not initialized");
    if (threadId) {
        const row = db.prepare("SELECT MIN(timestamp) AS ts FROM messages WHERE threadId = ?").get(String(threadId));
        return Number.isFinite(row?.ts) ? row.ts : null;
    }
    // One index lookup per conversation, instead of a scan of every message.
    const row = db
        .prepare(
            "SELECT MIN(first) AS ts FROM (SELECT (SELECT MIN(timestamp) FROM messages WHERE threadId = t.threadId) AS first FROM threads t)",
        )
        .get();
    return Number.isFinite(row?.ts) ? row.ts : null;
}

/**
 * The oldest cached message of a conversation that Zalo knows by its id (a row made here has another kind of id): where
 * a request for older ones starts.
 *
 * @param {string} threadId
 * @returns {string|null}
 */
export function getOldestCachedMsgId(threadId) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            "SELECT msgId FROM messages WHERE threadId = ? AND msgId != '' AND msgId NOT GLOB '*[^0-9]*' " +
                "ORDER BY timestamp ASC, msgId ASC LIMIT 1",
        )
        .get(String(threadId));
    return row ? String(row.msgId) : null;
}

/**
 * Search cached messages by text across one or all conversations, newest first. Accent-insensitive: the keyword and
 * the text are folded alike (src/utils/vn-text.js), so "duoc" finds "được". Kept for callers that want a plain
 * array; {@link searchMessageRows} and src/core/search.js give pages, tabs, snippets and the exact mode.
 *
 * @param {object} opts
 * @param {string} opts.query - What to look for (cut to 100 characters)
 * @param {string} [opts.threadId] - Restrict to one conversation
 * @param {string} [opts.senderId] - Restrict to one sender UID
 * @param {number} [opts.since] - Only messages at or after this epoch-ms timestamp
 * @param {number} [opts.until] - Only messages at or before this epoch-ms timestamp
 * @param {number} [opts.limit=50] - Max messages to return
 * @returns {Array<object>}
 */
export function searchMessages(opts = {}) {
    if (!db) throw new Error("Database not initialized");
    const { query, threadId, senderId, since, until, limit = 50 } = opts;
    const norm = stripVietnamese(
        String(query ?? "")
            .trim()
            .slice(0, 100),
    );
    return searchMessageRows({ norm, threadId, senderId, since, until, limit });
}

/**
 * Most recently active threads, newest first.
 *
 * `type` filters in SQL rather than after the fact. That distinction is the
 * whole point: `getRecentThreads(5)` followed by a JS filter returns the
 * groups *among the newest five threads of any kind* — frequently none —
 * whereas asking for 5 groups should return the 5 newest groups.
 *
 * No limit (or a non-positive one) means every thread: nothing returns a
 * capped list unless the caller asked for a cap.
 *
 * @param {number|null} [limit] - max threads; omitted, null or <= 0 = all
 * @param {"dm"|"group"|null} [type=null] - null means both
 */
export function getRecentThreads(limit = null, type = null) {
    if (!db) throw new Error("Database not initialized");
    const n = Number(limit) > 0 ? Math.floor(Number(limit)) : -1; // SQLite: LIMIT -1 = no limit
    if (type) {
        return db.prepare("SELECT * FROM threads WHERE type = ? ORDER BY lastUpdate DESC LIMIT ?").all(type, n);
    }
    return db.prepare("SELECT * FROM threads ORDER BY lastUpdate DESC LIMIT ?").all(n);
}

/**
 * One conversation's kind, or null when the cache has never seen it.
 *
 * Callers use this to answer "is this a group?" without loading the thread, so
 * they must be able to tell "not a group" from "don't know" -- hence null
 * rather than a default of "dm".
 *
 * @param {string} threadId
 * @returns {"dm"|"group"|null}
 */
export function getThreadType(threadId) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT type FROM threads WHERE threadId = ?").get(String(threadId));
    return row?.type || null;
}

export function upsertThread(thread) {
    if (!db) throw new Error("Database not initialized");

    const stmt = db.prepare(`
    INSERT INTO threads (threadId, type, name, lastUpdate, sync_timestamp, respondedByMe, lastGlobalId, lastClientId)
    VALUES (@threadId, @type, @name, @lastUpdate, @sync_timestamp, @respondedByMe, @lastGlobalId, @lastClientId)
    ON CONFLICT(threadId) DO UPDATE SET
      -- Group-ness is durable, so it is sticky. A live message is classified by
      -- the socket command that carried it -- cmd 501 builds a UserMessage, cmd
      -- 521 a GroupMessage -- and the server echoes the sender's own message
      -- back on whichever channel matches the thread type the SEND declared.
      -- Send to a group with the wrong type and the echo returns on the DM
      -- channel, and a blind assignment here rewrote a synced group to "dm".
      -- Measured: two threads holding group_event rows were stored as "dm".
      -- A group id is never later a user id, so promoting dm -> group is a
      -- correction worth taking and the reverse is wrong for a LIVE write.
      -- An authoritative write is the exception: the phone sync reads the type
      -- from its own partition (oneone/ vs group/), which no wrong-type send
      -- can skew, so it may undo a "group" that weak evidence put on a 1-1.
      type = CASE
        WHEN @authoritative = 1 AND excluded.type IN ('dm', 'group') THEN excluded.type
        WHEN threads.type = 'group' THEN 'group'
        WHEN excluded.type IS NULL OR excluded.type = '' THEN threads.type
        ELSE excluded.type END,
      -- Never overwrite a known name with a blank one: the sync upserts threads
      -- per message and only some of those carry a display name.
      --
      -- A nameHint write is weaker still: it fills a name in but never replaces
      -- one. A live message carries the SENDER's display name (dName), which is
      -- not the conversation's name -- a group has exactly one name, and a 1-1
      -- is titled by the contact's alias when we set one. Letting a per-message
      -- field win renamed a synced group after its next message and replaced a
      -- deliberate alias with whatever the contact currently calls themselves.
      name = CASE
        WHEN excluded.name IS NULL OR excluded.name = '' THEN threads.name
        WHEN @nameHint = 1 AND threads.name IS NOT NULL AND threads.name != '' THEN threads.name
        ELSE excluded.name END,
      -- MAX, not assignment. A sync calls this once per message, and messages
      -- do not arrive newest-first, so a plain assignment left every thread
      -- stamped with whichever message happened to be processed last -- which
      -- is what made conv recent order wrongly after a sync. (No backticks:
      -- this sits inside a JS template literal.)
      lastUpdate = MAX(COALESCE(excluded.lastUpdate, 0), COALESCE(threads.lastUpdate, 0)),
      sync_timestamp = COALESCE(excluded.sync_timestamp, threads.sync_timestamp),
      respondedByMe = COALESCE(excluded.respondedByMe, threads.respondedByMe),
      lastGlobalId = COALESCE(excluded.lastGlobalId, threads.lastGlobalId),
      lastClientId = COALESCE(excluded.lastClientId, threads.lastClientId)
  `);

    return stmt.run({
        threadId: thread.threadId,
        type: thread.type,
        name: thread.name,
        lastUpdate: thread.lastUpdate,
        sync_timestamp: thread.sync_timestamp || null,
        // Only a mobile sync knows these; a listener write leaves them alone.
        respondedByMe: thread.respondedByMe === undefined ? null : thread.respondedByMe ? 1 : 0,
        lastGlobalId: thread.lastGlobalId === undefined ? null : String(thread.lastGlobalId),
        lastClientId: thread.lastClientId === undefined ? null : String(thread.lastClientId),
        nameHint: thread.nameHint ? 1 : 0,
        // Only the phone sync passes this (see the type rule above).
        authoritative: thread.authoritative ? 1 : 0,
    });
}

/**
 * threadId -> {name, type} for every cached conversation.
 *
 * One map, one definition of a conversation's folder and label, shared by the
 * sync, the listener and `msg history`. They each used to derive it
 * differently -- the sync from this table, the listener from the arriving
 * message's `dName`, `msg history` not at all -- so one conversation's media
 * could land in three different folders depending on which command fetched it.
 *
 * @param {number|null} [limit] - max threads; omitted = every cached thread
 * @returns {Map<string, {name: string, type: string}>}
 */
export function getThreadNames(limit = null) {
    const map = new Map();
    try {
        for (const t of getRecentThreads(limit)) {
            // A 1-1 is titled by the owner's alias as it is now (./contact-names.js); the stored title can predate it.
            const name = t.type === "dm" ? dmTitle(t.threadId, t.name) : t.name;
            map.set(String(t.threadId), { name: name || String(t.threadId), type: t.type });
        }
    } catch {
        /* an empty or unopened cache just means folders fall back to thread ids */
    }
    return map;
}

/**
 * The account's Zalo Bot conversations (`zb:` thread ids) with their stored names and kinds: they are not in the
 * personal account's lists, so a search by name reads them here.
 *
 * @returns {Map<string, {name: string, type: string|null}>}
 */
export function getBotThreads() {
    const map = new Map();
    try {
        // `zb:` sorts between "zb9" and "zb;": a range on the primary key, no LIKE scan of every conversation.
        const rows = db
            .prepare("SELECT threadId, name, type FROM threads WHERE threadId >= 'zb:' AND threadId < 'zb;'")
            .all();
        for (const t of rows) map.set(String(t.threadId), { name: t.name || String(t.threadId), type: t.type });
    } catch {
        /* no cache: no bot conversations known */
    }
    return map;
}

/**
 * {@link getThreadNames} for some conversations only: one indexed read each, not a read of every conversation.
 *
 * @param {Iterable<string>} threadIds
 * @returns {Map<string, {name: string, type: string|null}>}
 */
export function getThreadNamesOf(threadIds) {
    const map = new Map();
    try {
        const stmt = db.prepare("SELECT threadId, name, type FROM threads WHERE threadId = ?");
        for (const id of threadIds) {
            const t = stmt.get(String(id));
            if (!t) continue;
            const name = t.type === "dm" ? dmTitle(t.threadId, t.name) : t.name;
            map.set(String(t.threadId), { name: name || String(t.threadId), type: t.type });
        }
    } catch {
        /* an empty or unopened cache just means folders fall back to thread ids */
    }
    return map;
}

/**
 * Messages carrying at least one downloadable attachment, newest first.
 *
 * Reads the `has_attachment` flag rather than scanning `raw_data`, which is
 * why the sync path must set it — a JSON scan over a six-figure message table
 * is not something a CLI command can afford to do per run.
 *
 * @param {object} [opts]
 * @param {string} [opts.threadId] - restrict to one thread
 * @param {string[]} [opts.msgIds] - restrict to these messages (one asked for by id, however old)
 * @param {number} [opts.since] - only messages at/after this epoch ms
 * @param {number} [opts.until] - only messages at/before this epoch ms
 * @param {boolean} [opts.onlyMissing=true] - skip rows already downloaded
 * @param {boolean} [opts.includePruned=false] - also consider media deliberately pruned
 * @param {number} [opts.limit=500]
 * @param {{timestamp: number, msgId: string}|null} [opts.before] - the page after this row (newest first)
 */
export function getAttachmentMessages(opts = {}) {
    if (!db) throw new Error("Database not initialized");
    const {
        threadId,
        msgIds,
        since,
        until,
        onlyMissing = true,
        includePruned = false,
        includeGone = false,
        limit = 500,
        before = null,
    } = opts;
    // The queue across every conversation reads its own index, once it is built: SQLite does not choose it by itself.
    const indexed = onlyMissing && !threadId && !msgIds && queueIndexReady();
    const where = ["has_attachment = 1"];
    const params = [];
    if (onlyMissing) where.push("localPath IS NULL");
    // A file a download already sorted as gone costs nothing again unless the caller asks to look once more.
    if (!includeGone) where.push("mediaGoneAt IS NULL");
    // A deliberate prune is a decision, not a gap to be refilled. Automatic
    // fetches respect it; an explicit re-fetch can opt back in.
    if (!includePruned) where.push("mediaPrunedAt IS NULL");
    if (threadId) (where.push("threadId = ?"), params.push(String(threadId)));
    if (Array.isArray(msgIds)) {
        if (!msgIds.length) return [];
        where.push(`msgId IN (${msgIds.map(() => "?").join(", ")})`);
        params.push(...msgIds.map(String));
    }
    if (Number.isFinite(since)) (where.push("timestamp >= ?"), params.push(since));
    if (Number.isFinite(until)) (where.push("timestamp <= ?"), params.push(until));
    // The next page after the last row of the previous one (newest first, the message id breaking ties).
    if (before && Number.isFinite(Number(before.timestamp))) {
        // The same rows both ways: an index in time order can start from a plain bound, not from the OR.
        where.push(
            indexed
                ? "timestamp <= ? AND (timestamp < ? OR msgId < ?)"
                : "(timestamp < ? OR (timestamp = ? AND msgId < ?))",
        );
        params.push(Number(before.timestamp), Number(before.timestamp), String(before.msgId));
    }
    params.push(limit);
    const from = indexed ? ` INDEXED BY ${QUEUE_INDEX}` : "";
    return db
        .prepare(
            `SELECT * FROM messages${from} WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, msgId DESC LIMIT ?`,
        )
        .all(...params);
}

/**
 * Links shared in conversations, newest first — the local equivalent of the
 * "Link" tab in Zalo's media store, which is a third media kind alongside
 * images and files rather than something separate.
 *
 * Kept as a query over `raw_data` rather than its own table: a link has no
 * bytes to download and no lifecycle of its own, so the message row is already
 * the record. One row per link, so a message carrying several yields several.
 *
 * @param {object} [opts]
 * @param {string} [opts.threadId]
 * @param {number} [opts.limit=200]
 * @returns {Array<{msgId: string, threadId: string, timestamp: number, url: string, title: string|null, description: string|null, thumbUrl: string|null}>}
 */
export function getLinkMessages(opts = {}) {
    if (!db) throw new Error("Database not initialized");
    const { threadId, limit = 200 } = opts;
    const where = ["json_extract(a.value, '$.kind') = 'link'", "json_extract(a.value, '$.url') IS NOT NULL"];
    const params = [];
    if (threadId) {
        where.push("m.threadId = ?");
        params.push(String(threadId));
    }
    params.push(limit);
    return db
        .prepare(
            `SELECT m.msgId, m.threadId, m.senderId, m.timestamp,
              json_extract(a.value, '$.url') AS url,
              json_extract(a.value, '$.title') AS title,
              json_extract(a.value, '$.description') AS description,
              json_extract(a.value, '$.thumbUrl') AS thumbUrl
       FROM messages m, json_each(CASE WHEN json_valid(m.raw_data) THEN json_extract(m.raw_data, '$.attachments') END) a
       WHERE ${where.join(" AND ")}
       ORDER BY m.timestamp DESC LIMIT ?`,
        )
        .all(...params);
}

/**
 * Downloaded attachments older than `before`, for pruning.
 *
 * Returns the rows rather than deleting anything: the caller has to see what it
 * is about to remove from disk, and a dry run has to be possible.
 *
 * @param {number} before - epoch ms; rows with an older timestamp are returned
 * @param {string} [threadId] - restrict to one thread
 * @returns {Array<{msgId: string, threadId: string, timestamp: number, localPath: string}>}
 */
export function getDownloadedMediaBefore(before, threadId = null) {
    if (!db) throw new Error("Database not initialized");
    // `before === null` means every downloaded file regardless of age. It is a
    // separate mode rather than a very large cutoff so that an accidental
    // arithmetic slip on a date can never become "delete everything".
    const wherePieces = ["localPath IS NOT NULL"];
    const params = [];
    if (before !== null) {
        wherePieces.push("timestamp < ?");
        params.push(before);
    }
    if (threadId) {
        wherePieces.push("threadId = ?");
        params.push(String(threadId));
    }
    return db
        .prepare(
            `SELECT msgId, threadId, timestamp, localPath FROM messages WHERE ${wherePieces.join(" AND ")} ORDER BY timestamp ASC`,
        )
        .all(...params);
}

/**
 * The rows that point at a downloaded file and have a date, a page at a time: what the media purge and its count per day
 * walk (./media-purge.js). Both orders are searches of the partial index `idx_messages_localpath`, never of the table.
 */
export const STORED_MEDIA_SQL = Object.freeze({
    oldestFirst:
        "SELECT rowid AS r, msgId, threadId, type, timestamp, localPath FROM messages WHERE localPath IS NOT NULL AND timestamp >= ? " +
        "AND timestamp < ? AND (timestamp > ? OR rowid > ?) ORDER BY timestamp ASC, rowid ASC LIMIT ?",
    newestFirst:
        "SELECT rowid AS r, msgId, threadId, type, timestamp, localPath FROM messages WHERE localPath IS NOT NULL AND timestamp > 0 " +
        "AND timestamp <= ? AND (timestamp < ? OR rowid < ?) ORDER BY timestamp DESC, rowid DESC LIMIT ?",
});

/**
 * A page of the stored media before a time, oldest first.
 *
 * @param {{after?: {timestamp: number, r: number}|null, before: number, limit: number}} o - `after`: the last row of
 *   the page before; `before`: epoch ms, exclusive
 * @returns {Array<{r: number, msgId: string, timestamp: number, localPath: string}>}
 */
export function storedMediaOldestFirst({ after = null, before, limit }) {
    if (!db) throw new Error("Database not initialized");
    // Never "no bound": a bound that is not a time is a mistake of the caller's, not a wish for everything.
    if (!Number.isFinite(before)) throw new Error("the stored media before a time needs that time");
    const at = after?.timestamp ?? 1;
    return db.prepare(STORED_MEDIA_SQL.oldestFirst).all(at, before, at, after?.r ?? -1, limit);
}

/**
 * A page of the stored media, newest first.
 *
 * @param {{below?: {timestamp: number, r: number}|null, limit: number}} o - `below`: the last row of the page before
 * @returns {Array<{r: number, msgId: string, timestamp: number, localPath: string}>}
 */
export function storedMediaNewestFirst({ below = null, limit }) {
    if (!db) throw new Error("Database not initialized");
    const at = below?.timestamp ?? Number.MAX_SAFE_INTEGER;
    return db.prepare(STORED_MEDIA_SQL.newestFirst).all(at, at, below?.r ?? Number.MAX_SAFE_INTEGER, limit);
}

/**
 * The files of messages that have no date.
 *
 * @returns {string[]}
 */
export function undatedMediaPaths() {
    return undatedMedia().map((r) => r.localPath);
}

/**
 * The messages that have a file and no date.
 *
 * @returns {Array<{msgId: string, threadId: string, type: string, timestamp: number|null, localPath: string}>}
 */
export function undatedMedia() {
    if (!db) throw new Error("Database not initialized");
    const read = (where) =>
        db
            .prepare(
                `SELECT msgId, threadId, type, timestamp, localPath FROM messages WHERE localPath IS NOT NULL AND ${where}`,
            )
            .all();
    return [...read("timestamp IS NULL"), ...read("timestamp <= 0")];
}

/**
 * Whether a message from a time on has a stored file.
 *
 * @param {number} since - epoch ms
 * @returns {boolean}
 */
export function hasStoredMediaSince(since) {
    if (!db) throw new Error("Database not initialized");
    return Boolean(
        db.prepare("SELECT 1 FROM messages WHERE localPath IS NOT NULL AND timestamp >= ? LIMIT 1").get(Number(since)),
    );
}

/** Whether the cache holds any message at all. */
export function hasMessages() {
    if (!db) throw new Error("Database not initialized");
    return Boolean(db.prepare("SELECT 1 FROM messages LIMIT 1").get());
}

/** The files the local zCloud index points at. */
export function cloudItemPaths() {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("SELECT localPath FROM cloud_items WHERE localPath IS NOT NULL")
        .all()
        .map((r) => String(r.localPath));
}

/**
 * The rows stored after a rowid that point at a file, and the last rowid now: with the `last` of the call before, each
 * new message is read once, however many were stored in between and by whichever connection.
 *
 * @param {number|null} [after] - null: only where the table ends now
 * @returns {{last: number, rows: Array<{msgId: string, localPath: string}>}}
 */
export function mediaPointersAfter(after = null) {
    if (!db) throw new Error("Database not initialized");
    const last = Number(db.prepare("SELECT max(rowid) AS r FROM messages").get().r) || 0;
    if (after === null || last <= after) return { last, rows: [] };
    // NOT INDEXED: by rowid, the new rows alone; the index of downloaded files would be read from its start.
    const rows = db
        .prepare(
            "SELECT msgId, localPath FROM messages NOT INDEXED WHERE rowid > ? AND rowid <= ? AND localPath IS NOT NULL",
        )
        .all(after, last);
    return { last, rows };
}

/**
 * The messages that point at one downloaded file. Reads every row that has a file: for a file known to be shared.
 *
 * @param {string} localPath
 * @returns {Array<{msgId: string, timestamp: number|null}>}
 */
export function messagesWithFile(localPath) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("SELECT msgId, timestamp FROM messages WHERE localPath IS NOT NULL AND localPath = ?")
        .all(localPath);
}

/**
 * {@link clearMessageLocalPath} for a row that is still what the caller read: it points at this file and is from before
 * a time.
 *
 * @param {{msgId: string, localPath: string, before: number, prunedAt: number}} o
 * @returns {boolean} false when the row changed or is gone; nothing was written then
 */
export function clearMediaPointer({ msgId, localPath, before, prunedAt }) {
    if (!db) throw new Error("Database not initialized");
    return (
        db
            .prepare(
                "UPDATE messages SET localPath = NULL, mediaPrunedAt = ? " +
                    "WHERE msgId = ? AND localPath = ? AND timestamp > 0 AND timestamp < ?",
            )
            .run(prunedAt, String(msgId), localPath, before).changes > 0
    );
}

/**
 * {@link clearMediaPointer} for a clean-up a person asked for: the row must be the one that was checked, date and all.
 *
 * @param {{msgId: string, localPath: string, timestamp: number|null, at: number, by: string}} o
 * @returns {boolean} false when the row changed or is gone; nothing was written then
 */
export function clearCleanedPointer({ msgId, localPath, timestamp, at, by }) {
    if (!db) throw new Error("Database not initialized");
    return (
        db
            .prepare(
                "UPDATE messages SET localPath = NULL, mediaPrunedAt = ?, mediaCleanedBy = ? " +
                    "WHERE msgId = ? AND localPath = ? AND timestamp IS ?",
            )
            .run(at, by, String(msgId), localPath, timestamp).changes > 0
    );
}

/** One media clean-up's record, or null. */
export function getMediaCleanup(id) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT record FROM media_cleanups WHERE id = ?").get(String(id));
    return row ? JSON.parse(row.record) : null;
}

/** Store a media clean-up's record (`id` and `createdAt` with it). */
export function putMediaCleanup(record) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("INSERT OR REPLACE INTO media_cleanups (id, createdAt, record) VALUES (?, ?, ?)").run(
        record.id,
        record.createdAt,
        JSON.stringify(record),
    );
}

/** The records of the media clean-ups, newest first, without `byConversation` (it can be long: read one for it). */
export function listMediaCleanups() {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "SELECT json_remove(record, '$.byConversation') AS record FROM media_cleanups ORDER BY createdAt DESC, id",
        )
        .all()
        .map((r) => JSON.parse(r.record));
}

export function dropMediaCleanup(id) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("DELETE FROM media_cleanups WHERE id = ?").run(String(id));
}

/**
 * Add files to a clean-up's list.
 *
 * @param {string} id
 * @param {Array<{n: number, threadId: string, place: string, bytes: number, item: object}>} items
 */
export function addCleanupItems(id, items) {
    if (!db) throw new Error("Database not initialized");
    const put = db.prepare(
        "INSERT INTO media_cleanup_items (cleanupId, n, threadId, place, bytes, item) VALUES (?, ?, ?, ?, ?, ?)",
    );
    db.transaction(() => {
        for (const i of items) put.run(String(id), i.n, i.threadId, i.place, i.bytes, JSON.stringify(i.item));
    })();
}

/** A page of a clean-up's list, in its order: `{n, threadId, place, bytes, outcome, item}`. */
export function cleanupItems(id, { after = 0, limit }) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("SELECT * FROM media_cleanup_items WHERE cleanupId = ? AND n > ? ORDER BY n LIMIT ?")
        .all(String(id), after, limit)
        .map((r) => ({ ...r, item: JSON.parse(r.item) }));
}

/** What became of one file of the list; null: to be tried again. */
export function settleCleanupItem(id, n, outcome) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("UPDATE media_cleanup_items SET outcome = ? WHERE cleanupId = ? AND n = ?").run(outcome, String(id), n);
}

/** Items and bytes of a clean-up's list by place and outcome. */
export function cleanupItemSums(id) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "SELECT place, outcome, COUNT(*) AS items, SUM(bytes) AS bytes FROM media_cleanup_items " +
                "WHERE cleanupId = ? GROUP BY place, outcome",
        )
        .all(String(id));
}

/** Delete at most `limit` entries of a clean-up's list; how many went. */
export function dropCleanupItems(id, limit) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "DELETE FROM media_cleanup_items WHERE cleanupId = ? AND n IN " +
                "(SELECT n FROM media_cleanup_items WHERE cleanupId = ? ORDER BY n LIMIT ?)",
        )
        .run(String(id), String(id), limit).changes;
}

/**
 * Conversations the account no longer has that are still cached here: a
 * dispersed group, a deleted chat, a group you left or were removed from.
 *
 * One definition, read alike by `sync`'s orphan warning, `sync-media
 * --prune-orphans` and `conv forget --orphans`: a thread is an orphan when its
 * gone marker (threads.leftAt) is set and nothing in it is newer. Every signal
 * that a conversation is gone records that marker -- our own leave, removal or
 * block event, `conv delete`, and a full-history conversation list that no
 * longer holds it -- so every reader sees the same set however long after the
 * signal it runs. `sync` used to take its warning from the list it had just
 * restored, which nothing recorded, and then recommend a prune that could not
 * see that list.
 *
 * A message newer than the marker means the account is back, whichever writer
 * stored it. The listener clears the marker itself; a restore or a history
 * fetch does not, and this is what keeps them from leaving a conversation you
 * are in marked gone. System lines do not count: the phone's row for our own
 * leave is dated after the leave itself.
 *
 * @param {string[]|null} [liveThreadIds] - PREVIEW ONLY: also count every
 *   thread missing from this list, recording nothing. No command passes one --
 *   an unrecorded list is exactly how the warning and the prune came to
 *   disagree. Recording a list is {@link recordConversationList}.
 * @returns {Array<{threadId: string, name: string, type: string, leftAt: number|null, messages: number, files: number, lastSeenAt: number|null}>}
 */
export function getOrphanThreads(liveThreadIds = null) {
    if (!db) throw new Error("Database not initialized");
    const rows = db
        .prepare(
            `SELECT t.threadId, t.name, t.type, t.leftAt,
              COUNT(m.msgId) AS messages,
              SUM(CASE WHEN m.localPath IS NOT NULL THEN 1 ELSE 0 END) AS files,
              MAX(CASE WHEN m.type = 'group_event' THEN NULL ELSE m.timestamp END) AS lastSeenAt
       FROM threads t LEFT JOIN messages m ON m.threadId = t.threadId
       GROUP BY t.threadId, t.name, t.type, t.leftAt`,
        )
        .all();
    const gone = (r) => Boolean(r.leftAt) && !(Number(r.lastSeenAt) > Number(r.leftAt));
    if (!Array.isArray(liveThreadIds)) return rows.filter(gone);
    const live = new Set(liveThreadIds.map(String));
    return rows.filter((r) => gone(r) || !live.has(String(r.threadId)));
}

/**
 * The ids of the conversations the account no longer has, by the rule {@link getOrphanThreads} reads (the gone marker
 * set, no chat message newer), without its per-thread message counts: one indexed look per marked thread, cheap
 * enough for a pass that only needs to leave them out (the board pass).
 *
 * @returns {Set<string>}
 */
export function getGoneThreadIds() {
    if (!db) throw new Error("Database not initialized");
    const rows = db
        .prepare(
            "SELECT t.threadId FROM threads t WHERE t.leftAt IS NOT NULL AND t.leftAt > 0 AND NOT EXISTS " +
                "(SELECT 1 FROM messages m WHERE m.threadId = t.threadId AND m.timestamp > t.leftAt " +
                "AND COALESCE(m.type, '') <> 'group_event')",
        )
        .all();
    return new Set(rows.map((r) => String(r.threadId)));
}

/**
 * Record what a conversation list says about which cached threads are ours.
 *
 * A restore's conversation round is the phone's list of the conversations the
 * account has. Recording it, rather than holding it for one report, is what
 * lets `sync-media --prune-orphans` and `conv forget --orphans` -- run any time
 * later -- act on the same conversations `sync` said were gone.
 *
 * One transaction, two writes:
 *
 *  - a listed thread whose gone marker predates the list is back: a group
 *    rejoined since we left it, a deleted DM the contact wrote to again. Any
 *    list counts, windowed or partial -- a thread IN it is present, however
 *    little else the list covers.
 *  - where the caller vouches the list is complete for a kind of thread, a
 *    cached thread of that kind missing from it is gone -- unless it was active
 *    at or after `markBefore`, because a list cannot hold a conversation that
 *    started while it was being taken.
 *
 * The delete marker is never touched. A list is evidence of absence, not a
 * deletion, and must not stop `msg history` from filling a thread in.
 *
 * @param {object} list
 * @param {string[]} list.present - every thread id the list accounted for
 * @param {number} list.clearBefore - a present thread's marker is cleared only if older than this
 * @param {number} list.markBefore - only threads quiet since before this are marked, and at this time
 * @param {string[]} [list.markKinds=[]] - thread types ("dm", "group") the list is complete for
 * @param {string[]} [list.keep=[]] - ids a list never marks: the account's own threads
 * @returns {{cleared: string[], marked: string[], unproven: number}} `unproven` counts the cached
 *   conversations with messages that are missing from the list and were left unmarked, because
 *   the list is not complete for their kind
 */
export function recordConversationList({ present, clearBefore, markBefore, markKinds = [], keep = [] }) {
    if (!db) throw new Error("Database not initialized");
    const params = {
        present: JSON.stringify((present || []).map(String)),
        kinds: JSON.stringify(markKinds.map(String)),
        keep: JSON.stringify(keep.filter(Boolean).map(String)),
        clearBefore: Number(clearBefore),
        markBefore: Number(markBefore),
    };
    // Not an orphan right now, by the rule getOrphanThreads reads with.
    const notGone =
        "(threads.leftAt IS NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.threadId = threads.threadId " +
        "AND m.timestamp > threads.leftAt AND COALESCE(m.type, '') <> 'group_event'))";
    const missingAndQuiet =
        "threads.threadId NOT IN (SELECT value FROM json_each(@present)) " +
        "AND threads.threadId NOT IN (SELECT value FROM json_each(@keep)) " +
        `AND COALESCE(threads.lastUpdate, 0) < @markBefore AND ${notGone}`;
    return db.transaction(() => {
        const cleared = db
            .prepare(
                // A listed group is one the account is in now (the list was mapped through the CURRENT group list):
                // like a join naming us, it ends a group exit too. Events of a gone group never do (./group-exit.js).
                "UPDATE threads SET leftAt = NULL, goneReason = NULL WHERE leftAt IS NOT NULL AND leftAt < @clearBefore " +
                    "AND threadId IN (SELECT value FROM json_each(@present)) RETURNING threadId",
            )
            .all(params)
            .map((r) => r.threadId);
        const marked = db
            .prepare(
                `UPDATE threads SET leftAt = @markBefore WHERE ${missingAndQuiet} ` +
                    "AND threads.type IN (SELECT value FROM json_each(@kinds)) RETURNING threadId",
            )
            .all(params)
            .map((r) => r.threadId);
        const { unproven } = db
            .prepare(
                `SELECT COUNT(*) AS unproven FROM threads WHERE ${missingAndQuiet} ` +
                    "AND (threads.type IS NULL OR threads.type NOT IN (SELECT value FROM json_each(@kinds))) " +
                    "AND EXISTS (SELECT 1 FROM messages m WHERE m.threadId = threads.threadId)",
            )
            .get(params);
        return { cleared, marked, unproven };
    })();
}

/**
 * Id prefix of a group-event row the LISTENER wrote.
 *
 * A group system line (a rename, a member joining, a pin) reaches the socket
 * only as a cmd 601 control, and that control carries no message id: its
 * actionId/controlId are queue sequence numbers. The row a mobile sync
 * restores for the same event is keyed by the PHONE's own clientId -- a local
 * timestamp taken when the phone processed the event, 0.3-5.7 s after it
 * happened (measured). No shared key exists, so the listener writes under this
 * prefix and a sync replaces it.
 */
export const LIVE_GROUP_EVENT_PREFIX = "ge:";

/**
 * Delete the listener's placeholder for a group event a sync just restored.
 *
 * Matches on thread and time only, because nothing else is shared: the synced
 * row's timestamp landed 1 and 4 ms from the live event's time on the two
 * events measured. Only the single closest placeholder is removed, so two
 * events a few seconds apart each keep their own row.
 *
 * @param {string} threadId
 * @param {number} timestamp - the synced row's timestamp
 * @param {number} [windowMs=2000]
 * @returns {number} rows deleted (0 or 1)
 */
export function replaceLiveGroupEventPlaceholder(threadId, timestamp, windowMs = 2000) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "DELETE FROM messages WHERE msgId = (SELECT msgId FROM messages WHERE threadId = @threadId " +
                "AND type = 'group_event' AND msgId LIKE @prefix AND abs(timestamp - @ts) <= @win " +
                "ORDER BY abs(timestamp - @ts) LIMIT 1)",
        )
        .run({
            threadId: String(threadId),
            ts: Number(timestamp),
            win: windowMs,
            prefix: `${LIVE_GROUP_EVENT_PREFIX}%`,
        }).changes;
}

/**
 * The name a member last wrote under in this conversation, or null.
 *
 * @param {string} threadId
 * @param {string} senderId
 * @returns {string|null}
 */
export function lastSenderNameIn(threadId, senderId) {
    if (!db) throw new Error("Database not initialized");
    return (
        db
            .prepare(
                "SELECT senderName FROM messages WHERE threadId = ? AND senderId = ? AND COALESCE(senderName, '') <> '' " +
                    "ORDER BY timestamp DESC LIMIT 1",
            )
            .get(String(threadId), String(senderId))?.senderName ?? null
    );
}

/**
 * Whether a sync has already stored the system line for an event at this time.
 *
 * @param {string} threadId
 * @param {number} timestamp
 * @param {number} [windowMs=2000]
 * @returns {boolean}
 */
export function hasSyncedGroupEventNear(threadId, timestamp, windowMs = 2000) {
    if (!db) throw new Error("Database not initialized");
    return Boolean(
        db
            .prepare(
                "SELECT 1 FROM messages WHERE threadId = ? AND type = 'group_event' AND msgId NOT LIKE ? " +
                    "AND abs(timestamp - ?) <= ? LIMIT 1",
            )
            .get(String(threadId), `${LIVE_GROUP_EVENT_PREFIX}%`, Number(timestamp), windowMs),
    );
}

/**
 * Record that a conversation is no longer ours: deleted, or we left, were
 * removed or were blocked.
 *
 * Sets the gone marker and the delete marker together, because both callers
 * -- `conv delete` and our own leave/removal/block event -- are a deletion as
 * far as fetched history goes. A conversation list is not, and records the
 * gone marker alone ({@link recordConversationList}).
 *
 * @param {string} threadId
 * @param {number} [at=Date.now()] - epoch ms; the event's own time when it has one
 */
export function markThreadGone(threadId, at = Date.now()) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "UPDATE threads SET leftAt = @at, deleteMarkerAt = MAX(COALESCE(deleteMarkerAt, 0), @at) " +
                "WHERE threadId = @threadId",
        )
        .run({ at: Number(at), threadId: String(threadId) });
}

/** Why a group stopped being ours (threads.goneReason). */
export const GONE_REASONS = Object.freeze(["leave", "removed", "blocked", "disbanded"]);

/**
 * Record a group exit (./group-exit.js): the gone marker, the delete marker and why. Unlike
 * {@link markThreadGone}, a group never cached gets a row, so the delete marker holds for a restore that brings
 * the group's history in later.
 *
 * @param {string} threadId
 * @param {{at?: number, reason: string}} opts - `at`: the exit's time (epoch ms)
 * @returns {{leftAt: number, deleteMarkerAt: number, reason: string}}
 */
export function markGroupGone(threadId, { at = Date.now(), reason }) {
    if (!db) throw new Error("Database not initialized");
    if (!GONE_REASONS.includes(reason)) throw new Error(`not a group exit reason: ${reason}`);
    const id = String(threadId);
    const when = Number(at);
    return db.transaction(() => {
        db.prepare(
            "INSERT INTO threads (threadId, type, lastUpdate) VALUES (?, 'group', 0) ON CONFLICT DO NOTHING",
        ).run(id);
        db.prepare(
            "UPDATE threads SET leftAt = @at, goneReason = @reason, " +
                "deleteMarkerAt = MAX(COALESCE(deleteMarkerAt, 0), @at) WHERE threadId = @id",
        ).run({ at: when, reason, id });
        const row = db.prepare("SELECT leftAt, deleteMarkerAt FROM threads WHERE threadId = ?").get(id);
        return { leftAt: Number(row.leftAt), deleteMarkerAt: Number(row.deleteMarkerAt), reason };
    })();
}

/**
 * Raise a conversation's delete marker (never lowers it).
 *
 * @param {string} threadId
 * @param {number} at - epoch ms
 */
export function raiseDeleteMarker(threadId, at) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("UPDATE threads SET deleteMarkerAt = MAX(COALESCE(deleteMarkerAt, 0), ?) WHERE threadId = ?")
        .run(Number(at), String(threadId));
}

/**
 * Delete a conversation up to a moment, as Zalo's "delete conversation" does (owner, 2026-11-30): every cached message
 * at or before `at` is removed (the full-text rows go with them, by trigger), and the delete marker is raised so none
 * comes back from a sync or a history fetch. A message after `at` stays, and a later one is stored as usual: the
 * conversation shows again with it alone. Safe to run twice.
 *
 * @param {string} threadId
 * @param {number} at - epoch ms: the anchor message's time
 * @returns {{deleted: number, localPaths: string[]}} the media files of the removed messages, for the caller to drop
 */
export function clearThreadUpTo(threadId, at) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    const cut = Number(at);
    if (!Number.isFinite(cut) || cut <= 0) return { deleted: 0, localPaths: [] };
    return db.transaction(() => {
        db.prepare("INSERT OR IGNORE INTO threads (threadId) VALUES (?)").run(id);
        raiseDeleteMarker(id, cut);
        const localPaths = db
            .prepare("SELECT localPath FROM messages WHERE threadId = ? AND timestamp <= ? AND localPath IS NOT NULL")
            .all(id, cut)
            .map((r) => r.localPath);
        db.prepare(
            "DELETE FROM reactions WHERE msgId IN (SELECT msgId FROM messages WHERE threadId = ? AND timestamp <= ?)",
        ).run(id, cut);
        const deleted = db.prepare("DELETE FROM messages WHERE threadId = ? AND timestamp <= ?").run(id, cut).changes;
        return { deleted, localPaths };
    })();
}

/**
 * The start of a "delete conversation" cleared in steps (src/core/live-store.js `clearConversationUpTo`): the
 * conversation's delete marker raised to `at` (never lowered), so from here on no writer stores a message at or before
 * it, while the rows already cached go a chunk at a time ({@link deleteThreadChunkUpTo}).
 *
 * @param {string} threadId
 * @param {number} at - epoch ms
 */
export function markThreadCleared(threadId, at) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    db.transaction(() => {
        db.prepare("INSERT OR IGNORE INTO threads (threadId) VALUES (?)").run(id);
        raiseDeleteMarker(id, Number(at));
    })();
}

/**
 * One step of a "delete conversation" cleared in steps: at most `limit` of the conversation's messages at or before
 * `at`, with their reactions (their search entries and row MACs go by trigger), in one short transaction.
 *
 * @param {string} threadId
 * @param {number} at - epoch ms
 * @param {number} [limit]
 * @returns {{deleted: number, localPaths: string[]}} the media files of the removed messages, for the caller to drop
 */
export function deleteThreadChunkUpTo(threadId, at, limit = 500) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    const cut = Number(at);
    if (!Number.isFinite(cut) || cut <= 0) return { deleted: 0, localPaths: [] };
    return db.transaction(() => {
        const rows = db
            .prepare("SELECT rowid AS r, msgId, localPath FROM messages WHERE threadId = ? AND timestamp <= ? LIMIT ?")
            .all(id, cut, Math.max(1, Math.floor(limit)));
        const delReaction = db.prepare("DELETE FROM reactions WHERE msgId = ?");
        const delMessage = db.prepare("DELETE FROM messages WHERE rowid = ?");
        for (const row of rows) {
            delReaction.run(row.msgId);
            delMessage.run(row.r);
        }
        return { deleted: rows.length, localPaths: rows.map((r) => r.localPath).filter(Boolean) };
    })();
}

/**
 * How many cached messages {@link clearThreadUpTo} would remove: the conversation's messages at or before `at`.
 * Reads only.
 *
 * @param {string} threadId
 * @param {number} at - epoch ms
 * @returns {number}
 */
export function countThreadUpTo(threadId, at) {
    if (!db) throw new Error("Database not initialized");
    const cut = Number(at);
    if (!Number.isFinite(cut) || cut <= 0) return 0;
    return db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE threadId = ? AND timestamp <= ?")
        .get(String(threadId), cut).n;
}

/** A group is gone while leftAt is set and no chat message is newer (the rule {@link getOrphanThreads} reads). */
const STILL_GONE =
    "t.leftAt IS NOT NULL AND t.goneReason IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m " +
    "WHERE m.threadId = t.threadId AND m.timestamp > t.leftAt AND COALESCE(m.type, '') <> 'group_event')";

/**
 * A group this account left, was removed or blocked from, or that was disbanded -- or null while it is ours.
 *
 * @param {string} threadId
 * @returns {{threadId: string, leftAt: number, goneReason: string, deleteMarkerAt: number|null, messages: number}|null}
 */
export function getGroupGone(threadId) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            `SELECT t.threadId, t.leftAt, t.goneReason, t.deleteMarkerAt,
               (SELECT COUNT(*) FROM messages m WHERE m.threadId = t.threadId) AS messages
             FROM threads t WHERE t.threadId = ? AND ${STILL_GONE}`,
        )
        .get(String(threadId));
    if (!row) return null;
    return {
        threadId: String(row.threadId),
        leftAt: Number(row.leftAt),
        goneReason: row.goneReason,
        deleteMarkerAt: Number(row.deleteMarkerAt) || null,
        messages: Number(row.messages) || 0,
    };
}

/**
 * Every gone group (see {@link getGroupGone}), with what is still cached of it.
 *
 * @returns {Array<{threadId: string, name: string|null, leftAt: number, goneReason: string, deleteMarkerAt: number|null, messages: number}>}
 */
export function listGoneGroups() {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            `SELECT t.threadId, t.name, t.leftAt, t.goneReason, t.deleteMarkerAt,
               (SELECT COUNT(*) FROM messages m WHERE m.threadId = t.threadId) AS messages
             FROM threads t WHERE ${STILL_GONE}`,
        )
        .all()
        .map((r) => ({
            threadId: String(r.threadId),
            name: r.name ?? null,
            leftAt: Number(r.leftAt),
            goneReason: r.goneReason,
            deleteMarkerAt: Number(r.deleteMarkerAt) || null,
            messages: Number(r.messages) || 0,
        }));
}

/**
 * A `join` naming us: the group is ours again. Clears the gone marker and the reason; the delete marker stays, so
 * what was purged stays purged.
 *
 * @param {string} threadId
 * @returns {{changes: number}}
 */
export function clearGroupGone(threadId) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "UPDATE threads SET leftAt = NULL, goneReason = NULL WHERE threadId = ? AND " +
                "(leftAt IS NOT NULL OR goneReason IS NOT NULL)",
        )
        .run(String(threadId));
}

/**
 * Delete one bounded chunk of a conversation's messages (their reactions with them; the row MACs and search entries
 * go through their triggers), in one transaction. The purge of a gone group calls it until it returns no rows,
 * handing the event loop back between chunks (./group-exit.js).
 *
 * @param {string} threadId
 * @param {number} [limit=500]
 * @returns {{rows: number, reactions: number, files: string[], newest: number}} `files`: the media paths the rows
 *   held; `newest`: the latest timestamp deleted (0 when none)
 */
export function purgeThreadMessagesChunk(threadId, limit = 500) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    return db.transaction(() => {
        const rows = db
            .prepare("SELECT msgId, localPath, timestamp FROM messages WHERE threadId = ? LIMIT ?")
            .all(id, Math.max(1, Math.floor(limit)));
        if (!rows.length) return { rows: 0, reactions: 0, files: [], newest: 0 };
        const ids = JSON.stringify(rows.map((r) => String(r.msgId)));
        const reactions = db
            .prepare("DELETE FROM reactions WHERE msgId IN (SELECT value FROM json_each(?))")
            .run(ids).changes;
        const deleted = db
            .prepare("DELETE FROM messages WHERE threadId = ? AND msgId IN (SELECT value FROM json_each(?))")
            .run(id, ids).changes;
        return {
            rows: deleted,
            reactions,
            files: rows.map((r) => r.localPath).filter(Boolean),
            newest: rows.reduce((m, r) => Math.max(m, Number(r.timestamp) || 0), 0),
        };
    })();
}

/**
 * Delete what else a conversation holds besides its messages: reactions, board items (pins, notes, polls),
 * reminders, the cloud index and the conversation state (pin, unread mark, read watermark). The thread row stays: it
 * carries the delete marker.
 *
 * @param {string} threadId
 * @returns {{reactions: number, boardItems: number, reminders: number, cloudItems: number, convState: number, files: string[]}}
 *   `files`: the cloud index's local copies, for the caller to delete when nothing else holds them
 */
export function purgeThreadSideRows(threadId) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    return db.transaction(() => {
        const files = db
            .prepare("SELECT localPath FROM cloud_items WHERE threadId = ? AND localPath IS NOT NULL")
            .all(id)
            .map((r) => r.localPath);
        const run = (sql) => db.prepare(sql).run(id).changes;
        run("DELETE FROM receipts WHERE threadId = ?");
        run("DELETE FROM starred_messages WHERE threadId = ?");
        run("DELETE FROM sends_once WHERE threadId = ?");
        return {
            reactions: run("DELETE FROM reactions WHERE threadId = ?"),
            boardItems: run("DELETE FROM board_items WHERE threadId = ?"),
            reminders: run("DELETE FROM reminders WHERE threadId = ?"),
            cloudItems: run("DELETE FROM cloud_items WHERE threadId = ?"),
            convState: run("DELETE FROM conv_state WHERE threadId = ?"),
            files,
        };
    })();
}

/**
 * The media paths of `files` that a cached row still points at (a message or a cloud item of another conversation).
 *
 * @param {string[]} files
 * @returns {Set<string>}
 */
export function referencedMediaPaths(files) {
    if (!db) throw new Error("Database not initialized");
    if (!files.length) return new Set();
    const list = JSON.stringify([...new Set(files.map(String))]);
    const rows = db
        .prepare(
            "SELECT localPath FROM messages WHERE localPath IS NOT NULL AND localPath IN (SELECT value FROM json_each(?)) " +
                "UNION SELECT localPath FROM cloud_items WHERE localPath IN (SELECT value FROM json_each(?))",
        )
        .all(list, list);
    return new Set(rows.map((r) => String(r.localPath)));
}

/**
 * Record that the account was seen in a conversation: clear its gone marker,
 * if that marker predates the sighting.
 *
 * Zalo delivers a conversation's traffic only to the people in it, so a
 * message or group event dated after we left means we are back. One dated
 * before it proves nothing -- a backlog replay, or a late delivery of
 * something said before we left, must not undo the departure. The delete
 * marker stays either way ({@link getThreadDeleteMarker}).
 *
 * @param {string} threadId
 * @param {number} seenAt - epoch ms of the sighting
 * @returns {{changes: number}} 1 when a marker was cleared
 */
export function markThreadBack(threadId, seenAt) {
    if (!db) throw new Error("Database not initialized");
    const at = Number(seenAt);
    if (!Number.isFinite(at)) return { changes: 0 };
    return db
        .prepare(
            "UPDATE threads SET leftAt = NULL, goneReason = NULL WHERE threadId = ? AND leftAt IS NOT NULL AND leftAt < ?",
        )
        .run(String(threadId), at);
}

/**
 * Delete every local trace of one conversation.
 *
 * Deliberately explicit and never automatic. Files on disk are the caller's
 * job (src/core/conversation-actions.js `forgetConversation`): this clears the
 * rows, in one transaction, and hands back the paths they held, so the caller
 * deletes the files only once no row can point at them any more. It reports
 * what it removed so the caller can say so rather than claim a silent success.
 *
 * @returns {{messages:number, threads:number, boardItems:number, reminders:number, reactions:number,
 *   cloudItems:number, convState:number, paths:string[]}} `paths`: the media files the removed rows pointed at
 */
export function forgetThread(threadId) {
    if (!db) throw new Error("Database not initialized");
    const id = String(threadId);
    const counts = {};
    const run = (key, sql) => {
        counts[key] = db.prepare(sql).run(id).changes;
    };
    db.transaction(() => {
        counts.paths = db
            .prepare(
                "SELECT localPath FROM messages WHERE threadId = ? AND localPath IS NOT NULL " +
                    "UNION SELECT localPath FROM cloud_items WHERE threadId = ? AND localPath IS NOT NULL",
            )
            .all(id, id)
            .map((r) => String(r.localPath));
        db.prepare(
            "DELETE FROM cloud_tails_settled WHERE msgId IN (SELECT msgId FROM messages WHERE threadId = ?)",
        ).run(id);
        run("messages", "DELETE FROM messages WHERE threadId = ?");
        run("reactions", "DELETE FROM reactions WHERE threadId = ?");
        run("boardItems", "DELETE FROM board_items WHERE threadId = ?");
        run("reminders", "DELETE FROM reminders WHERE threadId = ?");
        run("cloudItems", "DELETE FROM cloud_items WHERE threadId = ?");
        run("convState", "DELETE FROM conv_state WHERE threadId = ?");
        db.prepare("DELETE FROM receipts WHERE threadId = ?").run(id);
        db.prepare("DELETE FROM starred_messages WHERE threadId = ?").run(id);
        db.prepare("DELETE FROM sends_once WHERE threadId = ?").run(id);
        run("threads", "DELETE FROM threads WHERE threadId = ?");
    })();
    return counts;
}

/**
 * Forget where an attachment was stored, after its file has been removed.
 *
 * Clearing `localPath` is what puts the row back in the download queue, so a
 * pruned message can be fetched again later if its link is still alive.
 *
 * @param {string} msgId
 * @param {number|null} [prunedAt]
 * @param {string|null} [localPath] - only while the row still points at this file
 */
export function clearMessageLocalPath(msgId, prunedAt = null, localPath = null) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "UPDATE messages SET localPath = NULL, mediaPrunedAt = ? WHERE msgId = ? AND localPath IS ifnull(?, localPath)",
        )
        .run(prunedAt === null ? null : Number(prunedAt), String(msgId), localPath);
}

/**
 * Record where an attachment was written to disk.
 *
 * Clears any prune marker: the file is back, so the earlier decision to remove
 * it no longer applies.
 */
export function setMessageLocalPath(msgId, localPath) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "UPDATE messages SET localPath = ?, mediaPrunedAt = NULL, mediaCleanedBy = NULL, mediaGoneAt = NULL WHERE msgId = ?",
        )
        .run(localPath, String(msgId));
}

/**
 * Record that a message's file is gone: past the CDN's window by its age and not in the local zCloud index. Set by
 * the media downloader only; a later download that saves the file clears it ({@link setMessageLocalPath}).
 *
 * @param {string} msgId
 * @param {number} [at=Date.now()]
 */
export function markMediaGone(msgId, at = Date.now()) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("UPDATE messages SET mediaGoneAt = ? WHERE msgId = ? AND localPath IS NULL")
        .run(Number(at), String(msgId));
}

/**
 * Take back a gone mark: the file is pending again (an old file whose server gave no answer at all, which says nothing
 * about the file). Set by the media downloader only.
 *
 * @param {string} msgId
 */
export function clearMediaGone(msgId) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("UPDATE messages SET mediaGoneAt = NULL WHERE msgId = ? AND mediaGoneAt IS NOT NULL")
        .run(String(msgId));
}

/** How many attachment-bearing messages a download already sorted as gone. */
export function countGoneAttachments(threadId = null) {
    if (!db) throw new Error("Database not initialized");
    const sql =
        "SELECT count(*) AS n FROM messages WHERE has_attachment = 1 AND localPath IS NULL AND mediaGoneAt IS NOT NULL" +
        (threadId ? " AND threadId = ?" : "");
    return (threadId ? db.prepare(sql).get(String(threadId)) : db.prepare(sql).get()).n;
}

/** How many attachment-bearing messages are still undownloaded. */
export function countPendingAttachments(threadId = null) {
    if (!db) throw new Error("Database not initialized");
    const sql =
        "SELECT count(*) AS n FROM messages WHERE has_attachment = 1 AND localPath IS NULL AND mediaPrunedAt IS NULL " +
        "AND mediaGoneAt IS NULL" +
        (threadId ? " AND threadId = ?" : "");
    return (threadId ? db.prepare(sql).get(String(threadId)) : db.prepare(sql).get()).n;
}

export function upsertBoardItem(item) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            `INSERT INTO board_items
       (id, threadId, threadType, boardType, itemId, title, creatorId, createTime, editTime,
        startTime, duration, repeat, emoji, color, raw_data, sync_timestamp)
     VALUES (@id, @threadId, @threadType, @boardType, @itemId, @title, @creatorId, @createTime, @editTime,
             @startTime, @duration, @repeat, @emoji, @color, @raw_data, @sync_timestamp)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title, editTime = excluded.editTime, startTime = excluded.startTime,
       duration = excluded.duration, repeat = excluded.repeat, emoji = excluded.emoji,
       color = excluded.color, raw_data = excluded.raw_data, sync_timestamp = excluded.sync_timestamp`,
        )
        .run({
            id: `${item.threadId}:${item.boardType}:${item.itemId}`,
            threadId: String(item.threadId),
            threadType: item.threadType || null,
            boardType: Number(item.boardType) || 0,
            itemId: String(item.itemId),
            title: item.title ?? null,
            creatorId: item.creatorId ?? null,
            createTime: Number(item.createTime) || null,
            editTime: Number(item.editTime) || null,
            startTime: Number(item.startTime) || null,
            duration: Number(item.duration) || null,
            repeat: Number(item.repeat) || null,
            emoji: item.emoji ?? null,
            color: Number(item.color) || null,
            raw_data: typeof item.raw_data === "object" ? JSON.stringify(item.raw_data) : (item.raw_data ?? null),
            sync_timestamp: item.sync_timestamp || Date.now(),
        });
}

/** Board items for a thread (or all threads), optionally one boardType. */
export function getBoardItems(threadId = null, boardType = null) {
    if (!db) throw new Error("Database not initialized");
    const where = [];
    const params = [];
    if (threadId) (where.push("threadId = ?"), params.push(String(threadId)));
    if (boardType) (where.push("boardType = ?"), params.push(Number(boardType)));
    const sql = `SELECT * FROM board_items${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY createTime DESC`;
    return db.prepare(sql).all(...params);
}

export function upsertReminder(r) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            `INSERT INTO reminders
       (id, reminderId, threadId, threadType, title, creatorId, createTime, editTime,
        startTime, duration, repeatMode, emoji, color, eventType, raw_data, sync_timestamp)
     VALUES (@id, @reminderId, @threadId, @threadType, @title, @creatorId, @createTime, @editTime,
             @startTime, @duration, @repeatMode, @emoji, @color, @eventType, @raw_data, @sync_timestamp)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title, editTime = excluded.editTime, startTime = excluded.startTime,
       duration = excluded.duration, repeatMode = excluded.repeatMode, emoji = excluded.emoji,
       color = excluded.color, eventType = excluded.eventType, raw_data = excluded.raw_data,
       sync_timestamp = excluded.sync_timestamp`,
        )
        .run({
            id: `${r.threadId}:${r.reminderId}`,
            reminderId: String(r.reminderId),
            threadId: String(r.threadId),
            threadType: r.threadType || null,
            title: r.title ?? null,
            creatorId: r.creatorId ?? null,
            createTime: Number(r.createTime) || null,
            editTime: Number(r.editTime) || null,
            startTime: Number(r.startTime) || null,
            duration: Number(r.duration) || null,
            repeatMode: Number(r.repeatMode) || 0,
            emoji: r.emoji ?? null,
            color: Number(r.color) || null,
            eventType: Number(r.eventType) || null,
            raw_data: typeof r.raw_data === "object" ? JSON.stringify(r.raw_data) : (r.raw_data ?? null),
            sync_timestamp: r.sync_timestamp || Date.now(),
        });
}

/**
 * One cached reminder by its id, whichever conversation holds it.
 *
 * @param {string} reminderId
 * @returns {object|null} its `reminders` row
 */
export function getReminderById(reminderId) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("SELECT * FROM reminders WHERE reminderId = ? LIMIT 1").get(String(reminderId)) ?? null;
}

/**
 * Remove one reminder another device deleted (the `remove_reminder11` control), from whichever of the given
 * conversations holds it. A DM reminder is stored under the other person's id, and the control names both ends.
 *
 * @param {string} reminderId
 * @param {string[]} threadIds - the conversations it may be stored under
 * @returns {{removed: number, threadIds: string[]}} the conversations a row was removed from
 */
export function removeReminder(reminderId, threadIds) {
    if (!db) throw new Error("Database not initialized");
    const ids = [...new Set((threadIds || []).filter((t) => t !== undefined && t !== null && t !== "").map(String))];
    if (!ids.length || reminderId === undefined || reminderId === null) return { removed: 0, threadIds: [] };
    const where = `reminderId = ? AND threadId IN (${ids.map(() => "?").join(", ")})`;
    const hit = db
        .prepare(`SELECT DISTINCT threadId FROM reminders WHERE ${where}`)
        .all(String(reminderId), ...ids)
        .map((r) => r.threadId);
    const removed = db.prepare(`DELETE FROM reminders WHERE ${where}`).run(String(reminderId), ...ids).changes;
    return { removed, threadIds: hit };
}

/**
 * The conversations the cache knows a poll, a note or a reminder in (none when it does not know it). MCP per-agent privacy
 * checks them for a call that gives only the poll's or the reminder's id.
 *
 * @param {"poll"|"note"|"reminder"} kind
 * @param {string|number} itemId
 * @returns {string[]}
 */
export function getBoardThreadsOf(kind, itemId) {
    if (!db) throw new Error("Database not initialized");
    const sql =
        kind !== "reminder"
            ? `SELECT DISTINCT threadId FROM board_items WHERE boardType = ${kind === "poll" ? 3 : 1} AND itemId = ?`
            : "SELECT DISTINCT threadId FROM reminders WHERE reminderId = ?";
    return db
        .prepare(sql)
        .all(String(itemId))
        .map((r) => r.threadId)
        .filter(Boolean)
        .map(String);
}

/** Reminders for a thread, or all of them, soonest start first. */
export function getReminders(threadId = null) {
    if (!db) throw new Error("Database not initialized");
    return threadId
        ? db.prepare("SELECT * FROM reminders WHERE threadId = ? ORDER BY startTime ASC").all(String(threadId))
        : db.prepare("SELECT * FROM reminders ORDER BY startTime ASC").all();
}

/**
 * Record a zCloud media item. Keyed by Zalo's `noiseId`, which is the id the
 * cloud queue and the download endpoint both speak.
 */
export function upsertCloudItem(item) {
    if (!db) throw new Error("Database not initialized");
    // A cloud pull respects the delete marker as the message writers do.
    if (belowDeleteMarker(item?.threadId, item?.timestamp)) return { changes: 0, belowDeleteMarker: true };
    return db
        .prepare(
            `INSERT INTO cloud_items
       (noiseId, threadId, msgId, msgType, mediaType, cloudUrl, encryptKey, checksum,
        mediaSize, timestamp, localPath, raw_data, sync_timestamp, zKey, seenAt, keyVersion, algoVersion)
     VALUES (@noiseId, @threadId, @msgId, @msgType, @mediaType, @cloudUrl, @encryptKey, @checksum,
             @mediaSize, @timestamp, @localPath, @raw_data, @sync_timestamp, @zKey, @seenAt, @keyVersion, @algoVersion)
     ON CONFLICT(noiseId) DO UPDATE SET
       threadId = COALESCE(excluded.threadId, cloud_items.threadId),
       msgId = COALESCE(excluded.msgId, cloud_items.msgId),
       cloudUrl = excluded.cloudUrl,
       encryptKey = COALESCE(excluded.encryptKey, cloud_items.encryptKey),
       checksum = COALESCE(excluded.checksum, cloud_items.checksum),
       mediaSize = COALESCE(excluded.mediaSize, cloud_items.mediaSize),
       localPath = COALESCE(excluded.localPath, cloud_items.localPath),
       raw_data = excluded.raw_data,
       sync_timestamp = excluded.sync_timestamp,
       zKey = COALESCE(excluded.zKey, cloud_items.zKey),
       seenAt = COALESCE(excluded.seenAt, cloud_items.seenAt),
       keyVersion = COALESCE(excluded.keyVersion, cloud_items.keyVersion),
       algoVersion = COALESCE(excluded.algoVersion, cloud_items.algoVersion)`,
        )
        .run({
            noiseId: String(item.noiseId),
            threadId: item.threadId === undefined || item.threadId === null ? null : String(item.threadId),
            msgId: item.msgId === undefined || item.msgId === null ? null : String(item.msgId),
            msgType: Number(item.msgType) || null,
            mediaType: Number(item.mediaType) || null,
            cloudUrl: item.cloudUrl ?? null,
            encryptKey: item.encryptKey ?? null,
            checksum: item.checksum ?? null,
            mediaSize: Number(item.mediaSize) || null,
            timestamp: Number(item.timestamp) || null,
            localPath: item.localPath ?? null,
            raw_data: typeof item.raw_data === "object" ? JSON.stringify(item.raw_data) : (item.raw_data ?? null),
            sync_timestamp: item.sync_timestamp || Date.now(),
            zKey: item.zKey || null,
            seenAt: Number(item.seenAt) || null,
            keyVersion: item.keyVersion === undefined || item.keyVersion === null ? null : Number(item.keyVersion) || 0,
            algoVersion:
                item.algoVersion === undefined || item.algoVersion === null ? null : Number(item.algoVersion) || 0,
        });
}

/**
 * Remove the cloud items a queue `remove` entry names, by zKey. Returns how many rows went.
 *
 * @param {string[]} zKeys
 */
export function removeCloudItemsByZKey(zKeys) {
    if (!db) throw new Error("Database not initialized");
    const del = db.prepare("DELETE FROM cloud_items WHERE zKey = ?");
    let n = 0;
    db.transaction(() => {
        for (const k of zKeys) if (k) n += del.run(String(k)).changes;
    })();
    return n;
}

/**
 * Remove a conversation's cloud items older than `beforeTs` (a queue `del_thread` entry: the conversation was
 * cleared at that moment). Returns how many rows went.
 *
 * @param {string} threadId
 * @param {number} beforeTs - epoch ms; items with a smaller timestamp go
 */
export function removeCloudItemsBefore(threadId, beforeTs) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("DELETE FROM cloud_items WHERE threadId = ? AND timestamp < ?")
        .run(String(threadId), Number(beforeTs) || 0).changes;
}

/**
 * Remove every cloud item except the ones of the given conversations (a queue `reset_cloud` entry: the cloud was
 * emptied, and the self chat is the one conversation that survives it).
 *
 * @param {string[]} keepThreadIds
 */
export function removeCloudItemsExcept(keepThreadIds) {
    if (!db) throw new Error("Database not initialized");
    const keep = [...new Set(keepThreadIds.filter(Boolean).map(String))];
    const marks = keep.map(() => "?").join(",");
    // SQLite reads an empty `NOT IN ()` as true, so an empty list empties the table.
    return db.prepare(`DELETE FROM cloud_items WHERE threadId IS NULL OR threadId NOT IN (${marks})`).run(...keep)
        .changes;
}

/**
 * After a full walk: drop the items no page of that walk listed (`seenAt` older than the walk's start, or never
 * set). Only call it after a walk that the server said was complete.
 *
 * @param {number} walkStartedAt
 */
export function sweepCloudItemsNotSeenSince(walkStartedAt) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("DELETE FROM cloud_items WHERE seenAt IS NULL OR seenAt < ?").run(Number(walkStartedAt)).changes;
}

/**
 * Give the rows written before `zKey` existed their key: `compute(row)` is handed each such row and returns the key
 * (or null to leave it). Returns how many rows were filled.
 *
 * @param {(row: object) => string|null} compute
 */
export function backfillCloudZKeys(compute) {
    if (!db) throw new Error("Database not initialized");
    const rows = db.prepare("SELECT noiseId, raw_data, threadId FROM cloud_items WHERE zKey IS NULL").all();
    const set = db.prepare("UPDATE cloud_items SET zKey = ? WHERE noiseId = ?");
    let n = 0;
    db.transaction(() => {
        for (const row of rows) {
            let parsed = null;
            try {
                parsed = JSON.parse(row.raw_data);
            } catch {}
            const key = parsed ? compute(parsed) : null;
            if (key) {
                set.run(key, row.noiseId);
                n++;
            }
        }
    })();
    return n;
}

/** zCloud items, newest first; optionally one thread's. */
export function getCloudItems(threadId = null, limit = 500) {
    if (!db) throw new Error("Database not initialized");
    return threadId
        ? db
              .prepare("SELECT * FROM cloud_items WHERE threadId = ? ORDER BY timestamp DESC LIMIT ?")
              .all(String(threadId), limit)
        : db.prepare("SELECT * FROM cloud_items ORDER BY timestamp DESC LIMIT ?").all(limit);
}

/** What the local zCloud index holds: how many items, and the bytes of their media. */
export function summarizeCloudItems() {
    if (!db) throw new Error("Database not initialized");
    const r = db.prepare("SELECT COUNT(*) AS items, COALESCE(SUM(mediaSize), 0) AS bytes FROM cloud_items").get();
    return { items: Number(r.items), bytes: Number(r.bytes) };
}

/** The zCloud backup for one message, if the cloud queue has told us about it. */
export function getCloudItemByMsgId(msgId) {
    if (!db) throw new Error("Database not initialized");
    return cloudLookup("msgId").get(String(msgId)) || null;
}

/** The two cloud lookups' statements, compiled once per open database: a long history asks them for every file. */
let cloudLookups = { gen: -1 };
function cloudLookup(column) {
    if (cloudLookups.gen !== dbGeneration) cloudLookups = { gen: dbGeneration };
    return (cloudLookups[column] ??= db.prepare(`SELECT * FROM cloud_items WHERE ${column} = ? LIMIT 1`));
}

/**
 * The zCloud backup for one message by the key Zalo joins on (`cliMsgId_conversation_sender`, see
 * `cloudKeyOf` in sync-v2/zcloud.js). The queue's global message id is the literal "0" for most entries, so this is
 * the lookup that finds them.
 */
export function getCloudItemByZKey(zKey) {
    if (!db) throw new Error("Database not initialized");
    return cloudLookup("zKey").get(String(zKey)) || null;
}

/**
 * The only zCloud backup filed under one client message id in one conversation, whoever sent it; null when there is
 * none, or more than one.
 *
 * @param {string} prefix - `cliMsgId_conversation_`
 */
export function getOnlyCloudItemByZKeyPrefix(prefix) {
    if (!db) throw new Error("Database not initialized");
    const from = String(prefix);
    // "`" is the character after "_": the range is every key that starts with the prefix, read from the zKey index.
    const rows = db
        .prepare("SELECT * FROM cloud_items WHERE zKey >= ? AND zKey < ? LIMIT 2")
        .all(from, `${from.slice(0, -1)}\``);
    return rows.length === 1 ? rows[0] : null;
}

/**
 * Advance a message's delivery state.
 *
 * Only ever forwards: a late-arriving "delivered" must not undo a "seen" that
 * already landed, and re-syncing an older snapshot must not either.
 */
export function setMessageStatus(msgId, status) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("UPDATE messages SET msgStatus = MAX(COALESCE(msgStatus, 0), ?) WHERE msgId = ?")
        .run(Number(status) || 0, String(msgId));
}

/** How many of a conversation's newest own messages a receipt looks back over. */
const RECEIPT_REACH = 500;

/**
 * Advance the delivery state of the account's own messages of one conversation up to and including one message: whoever
 * read a message has read every one before it. Only forwards, as {@link setMessageStatus}, and over the newest 500 of
 * them (a restore gives older ones their state).
 *
 * @param {{threadId: string, ownId: string, msgId: string, status: number}} receipt
 * @returns {number} how many messages changed
 */
export function raiseOwnStatusUpTo({ threadId, ownId, msgId, status }) {
    if (!db) throw new Error("Database not initialized");
    if (!/^\d{1,19}$/.test(String(msgId)) || BigInt(msgId) >= 1n << 63n) return 0;
    const ids = db
        .prepare(
            `SELECT msgId FROM (SELECT msgId, msgStatus, type FROM messages WHERE threadId = ? AND senderId = ?
       ORDER BY timestamp DESC LIMIT ${RECEIPT_REACH})
     WHERE COALESCE(msgStatus, 0) < ? AND COALESCE(type, '') != 'deleted'
       AND msgId NOT GLOB '*[^0-9]*' AND msgId != '' AND CAST(msgId AS INTEGER) <= CAST(? AS INTEGER)`,
        )
        .all(String(threadId), String(ownId), Number(status), String(msgId));
    let changed = 0;
    for (const row of ids) changed += Number(setMessageStatus(row.msgId, status).changes) || 0;
    return changed;
}

/** Whether message id `a` is newer than `b` (ids grow; they pass 2^53, so they are compared as big integers). */
function newerId(a, b) {
    if (!/^\d+$/.test(String(a ?? ""))) return false;
    return !/^\d+$/.test(String(b ?? "")) || BigInt(a) > BigInt(b);
}

/**
 * Keep how far a person has read, or been sent, a conversation; never backwards. Whoever read a message received it.
 *
 * @param {{threadId: string, userId: string, msgId: string, seen: boolean}} receipt
 * @returns {boolean} whether it moved
 */
export function recordReceipt({ threadId, userId, msgId, seen }) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare("SELECT seenMsgId, deliveredMsgId FROM receipts WHERE threadId = ? AND userId = ?")
        .get(String(threadId), String(userId));
    const seenMsgId = seen && newerId(msgId, row?.seenMsgId) ? String(msgId) : (row?.seenMsgId ?? null);
    const deliveredMsgId = newerId(msgId, row?.deliveredMsgId) ? String(msgId) : (row?.deliveredMsgId ?? null);
    if (row && seenMsgId === row.seenMsgId && deliveredMsgId === row.deliveredMsgId) return false;
    if (!row && !seenMsgId && !deliveredMsgId) return false;
    db.prepare(
        `INSERT INTO receipts (threadId, userId, seenMsgId, deliveredMsgId, updatedAt) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(threadId, userId) DO UPDATE SET seenMsgId = excluded.seenMsgId,
       deliveredMsgId = excluded.deliveredMsgId, updatedAt = excluded.updatedAt`,
    ).run(String(threadId), String(userId), seenMsgId, deliveredMsgId, Date.now());
    // A "seen" moved, or a delivery did: a seen that only confirms an older message moved nothing.
    return seen ? seenMsgId !== (row?.seenMsgId ?? null) : deliveredMsgId !== (row?.deliveredMsgId ?? null);
}

/**
 * How far each person has read and been sent a conversation, as {@link recordReceipt} kept it.
 *
 * @param {string} threadId
 * @returns {Array<{userId: string, seenMsgId: string|null, deliveredMsgId: string|null, updatedAt: number}>}
 */
export function getReceipts(threadId) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare("SELECT userId, seenMsgId, deliveredMsgId, updatedAt FROM receipts WHERE threadId = ?")
        .all(String(threadId));
}

/** What is kept of a send that carries its caller's id (./send-once.js), or null. @param {string} key */
export function getSend(key) {
    if (!db) throw new Error("Database not initialized");
    const row = db.prepare("SELECT threadId, record, at FROM sends_once WHERE key = ?").get(key);
    return row ? { ...JSON.parse(row.record), threadId: row.threadId, at: Number(row.at) } : null;
}

/** Keep it, in place of what was kept. @param {string} key @param {{threadId: string, at: number}} send */
export function putSend(key, { threadId, at, ...record }) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("INSERT OR REPLACE INTO sends_once (key, threadId, record, at) VALUES (?, ?, ?, ?)").run(
        key,
        String(threadId),
        JSON.stringify(record),
        at,
    );
}

/** Forget one. @param {string} key */
export function dropSend(key) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("DELETE FROM sends_once WHERE key = ?").run(key);
}

/** Forget those kept from before a time. @param {number} before - epoch ms */
export function sweepSends(before) {
    if (!db) throw new Error("Database not initialized");
    db.prepare("DELETE FROM sends_once WHERE at < ?").run(before);
}

/**
 * Star messages (./stars.js); one starred before takes the new time.
 *
 * @param {{msgId: string, threadId: string}[]} messages
 * @param {number} at - epoch ms
 */
export function addStars(messages, at) {
    if (!db) throw new Error("Database not initialized");
    const put = db.prepare("INSERT OR REPLACE INTO starred_messages (msgId, threadId, starredAt) VALUES (?, ?, ?)");
    db.transaction(() => {
        for (const m of messages) put.run(String(m.msgId), String(m.threadId), at);
    })();
}

/** Take the star off messages. @param {string[]} msgIds */
export function dropStars(msgIds) {
    if (!db) throw new Error("Database not initialized");
    const drop = db.prepare("DELETE FROM starred_messages WHERE msgId = ?");
    db.transaction(() => {
        for (const id of msgIds) drop.run(String(id));
    })();
}

/** Every star: msgId -> when. @returns {Map<string, number>} */
export function getStars() {
    if (!db) throw new Error("Database not initialized");
    const rows = db.prepare("SELECT msgId, starredAt FROM starred_messages").all();
    return new Map(rows.map((r) => [String(r.msgId), Number(r.starredAt)]));
}

/**
 * The stars, newest first, from after a place in the list.
 *
 * @param {{threadId?: string|null, before?: {at: number, msgId: string}|null}} [o]
 * @returns {{msgId: string, threadId: string, starredAt: number}[]}
 */
export function starRows({ threadId = null, before = null } = {}) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            "SELECT msgId, threadId, starredAt FROM starred_messages " +
                "WHERE (@threadId IS NULL OR threadId = @threadId) " +
                "AND (@at IS NULL OR starredAt < @at OR (starredAt = @at AND msgId < @msgId)) " +
                "ORDER BY starredAt DESC, msgId DESC",
        )
        .all({ threadId, at: before?.at ?? null, msgId: before?.msgId ?? null });
}

/** Sync2.Message.MessageStatus: delivery and read state. */
export const MESSAGE_STATUS = {
    0: "unspecified",
    1: "failed",
    2: "sending",
    3: "sent",
    4: "received",
    5: "seen",
};

/**
 * A reaction type as a number, or null when Zalo did not send one.
 *
 * `Number.isFinite(Number(v))` is not enough on its own: `Number(null)` is 0,
 * and 0 is a real reaction type (HAHA), so a missing type silently became a
 * haha -- and a removal that named no type deleted the wrong row.
 *
 * @param {unknown} v
 * @returns {number|null}
 */
function reactionType(v) {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** The taps remembered per row, so that one delivered twice counts once; past this the oldest are forgotten. */
const MAX_SEEN_TAPS = 1000;

/** An id as text, or null for none (0 and "" are none). */
const tapId = (v) => (v === undefined || v === null || v === "" || String(v) === "0" ? null : String(v));

/** Whether reaction id `a` is newer than `b` (they grow); false when either is not a number. */
const newerTap = (a, b) => /^\d+$/.test(a ?? "") && /^\d+$/.test(b ?? "") && BigInt(a) > BigInt(b);

/** The taps a row holds, as `[reactionId, cliMsgId, ts]`; a row from before they were kept holds one of unknown id. */
function tapsOf(row) {
    try {
        const taps = JSON.parse(row.seen ?? "null");
        if (Array.isArray(taps)) return taps;
    } catch {
        /* unreadable: as a row from before */
    }
    return [[null, null, Number(row.timestamp) || 0]];
}

/**
 * Record one reaction, counted as Zalo counts them: every tap of an icon by a person adds one, several icons of one
 * person stand side by side, and a removal (an empty icon) clears all of that person's on the message.
 *
 * The same tap can arrive twice: live, and again from the reaction backlog, which is an ordered log replayed from its
 * start on every read. A tap is therefore known by its client id (else its own id) and counts once; a replayed removal
 * clears only the taps made before it.
 *
 * @param {{msgId: string, threadId?: string|null, userId: string, icon?: string, rType?: number|null, source?: string,
 *   timestamp?: number, reactId?: string|null, cliMsgId?: string|null}} r - `reactId` and `cliMsgId`: the reaction's
 *   own ids; without either a repeat cannot be told from a second tap, and the count stays
 * @returns {{changes: number}} 0 for a tap already counted
 */
export function upsertReaction(r) {
    if (!db) throw new Error("Database not initialized");
    const reactId = tapId(r.reactId);
    const cliMsgId = tapId(r.cliMsgId);
    const known = reactId !== null || cliMsgId !== null;
    if (!r.icon) {
        // Removal is ALL-OR-NOTHING, measured against a real frame: un-reacting
        // sends rIcon "" with rType -1 -- a sentinel, not one of the types to
        // match -- and the app offers no way to drop one of several icons. An
        // earlier build read that -1 as a type and deleted WHERE rType = -1,
        // which matched nothing, so a removal silently left the reactions in
        // place.
        const rows = db
            .prepare("SELECT id, seen, count, timestamp FROM reactions WHERE msgId = ? AND userId = ?")
            .all(String(r.msgId), String(r.userId));
        let changes = 0;
        for (const row of rows) {
            const kept = tapsOf(row).filter(([id]) => newerTap(id, reactId));
            if (!kept.length) changes += db.prepare("DELETE FROM reactions WHERE id = ?").run(row.id).changes;
            else if (kept.length < row.count) {
                changes += db
                    .prepare("UPDATE reactions SET count = ?, seen = ? WHERE id = ?")
                    .run(kept.length, JSON.stringify(kept), row.id).changes;
            }
        }
        return { changes };
    }
    const timestamp = Number(r.timestamp) || Date.now();
    // The icon is part of the identity: the same person holding both a heart and a haha on one message is two rows.
    const row = db
        .prepare("SELECT id, seen, count, timestamp FROM reactions WHERE msgId = ? AND userId = ? AND icon = ?")
        .get(String(r.msgId), String(r.userId), r.icon);
    if (row) {
        const taps = tapsOf(row);
        let count = row.count;
        if (known) {
            const tap = [reactId, cliMsgId, timestamp];
            const same = ([id, cli]) => (cli && cliMsgId ? cli === cliMsgId : id !== null && id === reactId);
            if (taps.some(same)) return { changes: 0 };
            // A tap from no later than one of unknown id is that one, now with its ids.
            const unnamed = taps.findIndex(([id, cli, ts]) => id === null && cli === null && timestamp <= ts);
            if (unnamed >= 0) taps[unnamed] = tap;
            else {
                taps.push(tap);
                count++;
            }
            if (taps.length > MAX_SEEN_TAPS) taps.splice(0, taps.length - MAX_SEEN_TAPS);
        }
        const done = db
            .prepare("UPDATE reactions SET rType = ?, source = ?, timestamp = ?, count = ?, seen = ? WHERE id = ?")
            .run(
                reactionType(r.rType),
                r.source || "listen",
                Math.max(timestamp, Number(row.timestamp) || 0),
                count,
                known ? JSON.stringify(taps) : row.seen,
                row.id,
            );
        return { changes: known && count === row.count ? 0 : done.changes };
    }
    return db
        .prepare(
            `INSERT INTO reactions (id, msgId, threadId, userId, icon, rType, source, timestamp, count, seen)
       VALUES (@id, @msgId, @threadId, @userId, @icon, @rType, @source, @timestamp, 1, @seen)`,
        )
        .run({
            id: `${r.msgId}:${r.userId}:${r.icon}`,
            msgId: String(r.msgId),
            threadId: r.threadId === null || r.threadId === undefined ? null : String(r.threadId),
            userId: String(r.userId),
            icon: r.icon,
            // 0 is a real reaction type (HAHA), and a missing one is not 0.
            rType: reactionType(r.rType),
            source: r.source || "listen",
            timestamp,
            seen: known ? JSON.stringify([[reactId, cliMsgId, timestamp]]) : null,
        });
}

/**
 * The reactions on these messages, summed as Zalo shows them: `num` taps in all, `icons` with the taps per icon (most
 * first) and `users`, who reacted. A message without any is not in the map.
 *
 * With `who`, from the same rows: `by`, each person's own taps per icon (most first), in the order of `users`, and
 * `mine`, what `ownId` gave with the icon given `last`, when it gave any.
 *
 * @param {string[]} msgIds
 * @param {{who?: boolean, ownId?: string|null}} [opts]
 * @returns {Map<string, {num: number, icons: Record<string, number>, users: string[],
 *   by?: Array<{userId: string, icons: Record<string, number>}>, mine?: {last: string, icons: Record<string, number>}}>}
 */
export function getReactionTotals(msgIds, { who = false, ownId = null } = {}) {
    if (!db) throw new Error("Database not initialized");
    const rows = [];
    for (let i = 0; i < msgIds.length; i += 500) {
        const ids = msgIds.slice(i, i + 500).map(String);
        rows.push(
            ...db
                .prepare(
                    `SELECT msgId, userId, icon, count FROM reactions WHERE msgId IN (${ids.map(() => "?").join(", ")})
                     ORDER BY timestamp`,
                )
                .all(...ids),
        );
    }
    const mostFirst = (icons) => Object.fromEntries(Object.entries(icons).sort((a, b) => b[1] - a[1]));
    const by = new Map();
    for (const r of rows) {
        const t = by.get(r.msgId) ?? { num: 0, icons: {}, people: new Map(), last: null };
        t.num += r.count;
        t.icons[r.icon] = (t.icons[r.icon] ?? 0) + r.count;
        const own = t.people.get(r.userId) ?? {};
        own[r.icon] = (own[r.icon] ?? 0) + r.count;
        t.people.set(r.userId, own);
        // The rows come oldest first.
        if (ownId !== null && r.userId === String(ownId)) t.last = r.icon;
        by.set(r.msgId, t);
    }
    for (const [msgId, t] of by) {
        const total = { num: t.num, icons: mostFirst(t.icons), users: [...t.people.keys()] };
        if (who) {
            total.by = [...t.people].map(([userId, icons]) => ({ userId, icons: mostFirst(icons) }));
            if (t.last !== null) total.mine = { last: t.last, icons: mostFirst(t.people.get(String(ownId))) };
        }
        by.set(msgId, total);
    }
    return by;
}

/** Reactions on one message, or across a thread. */
export function getReactions({ msgId = null, threadId = null, limit = 500 } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (msgId) return db.prepare("SELECT * FROM reactions WHERE msgId = ?").all(String(msgId));
    if (threadId)
        return db
            .prepare("SELECT * FROM reactions WHERE threadId = ? ORDER BY timestamp DESC LIMIT ?")
            .all(String(threadId), limit);
    return db.prepare("SELECT * FROM reactions ORDER BY timestamp DESC LIMIT ?").all(limit);
}

/**
 * Mark a message recalled without deleting the row.
 *
 * Zalo's "Thu hồi" removes the message for everyone; a cache that keeps the
 * text readable afterwards is retaining something the sender withdrew. The row
 * stays so the conversation still shows that something was there and when.
 *
 * `opts.reason` "delete-for-everyone" is a message someone deleted for the whole conversation (a group's owner or
 * admin), `opts.removedBy` their user id: the same placeholder, saying so. A message already removed keeps what its
 * first removal noted (`already`). "delete-for-me" removes the row.
 */
export function markMessageRecalled(msgId, at = Date.now(), opts = {}) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare("SELECT type, raw_data, localPath, has_attachment FROM messages WHERE msgId = ?")
        .get(String(msgId));
    // Nothing to tombstone. Reported rather than swallowed: the previous
    // version always claimed success, which is how a recall handler that
    // updated zero rows went unnoticed.
    if (!row) return { changes: 0, localPath: null, missing: true };

    const everyone = opts.reason === "delete-for-everyone";
    if (everyone && row.type === "deleted") return { changes: 0, localPath: null, missing: false, already: true };

    // Keep the identifiers, drop the content. `cliMsgId` is the only local copy
    // of a client id and `msg delete` / `msg undo` / `conv delete` all need it,
    // so replacing raw_data wholesale made a recalled message undeletable.
    // `originalType` mirrors what the phone itself preserves for a removed
    // message (params.original_type), so our tombstone is no poorer than
    // the phone's.
    let cliMsgId;
    let album = null;
    try {
        const record = JSON.parse(row.raw_data);
        cliMsgId = record?.cliMsgId;
        // A recalled picture keeps its place in its album, as Zalo keeps it: the others still stand around it.
        album = albumOf(record);
    } catch {
        /* 108k legacy rows hold the bare content string, not JSON */
    }
    const raw = JSON.stringify({
        src: "listen",
        removedAs: everyone || opts.reason === "delete-for-me" ? opts.reason : "recall",
        removedBy: everyone && opts.removedBy ? String(opts.removedBy) : undefined,
        removedAt: Number(at) || Date.now(),
        originalType: row.type,
        cliMsgId: cliMsgId === undefined || cliMsgId === null ? undefined : String(cliMsgId),
        album: album ?? undefined,
    });
    const hadMedia = row.has_attachment === 1 || !!row.localPath;

    // Deleted for this account: Zalo removes the message outright (its row, file, reactions and search entry), so the
    // cache does too, keeping only the id guard against a write-back (owner, 2026-11-30). A recall keeps the
    // content-free placeholder below, as Zalo does.
    if (opts.reason === "delete-for-me") {
        const at2 = Number(at) || Date.now();
        const thread = db.prepare("SELECT threadId FROM messages WHERE msgId = ?").get(String(msgId))?.threadId ?? null;
        const changes = db.transaction(() => {
            db.prepare(
                "INSERT INTO removed_messages (msgId, threadId, cliMsgId, removedAt) VALUES (?, ?, ?, ?) " +
                    "ON CONFLICT(msgId) DO UPDATE SET removedAt = excluded.removedAt",
            ).run(String(msgId), thread, cliMsgId === undefined || cliMsgId === null ? null : String(cliMsgId), at2);
            db.prepare("DELETE FROM reactions WHERE msgId = ?").run(String(msgId));
            db.prepare("DELETE FROM cloud_tails_settled WHERE msgId = ?").run(String(msgId));
            return db.prepare("DELETE FROM messages WHERE msgId = ?").run(String(msgId)).changes;
        })();
        return { changes, localPath: row.localPath || null, originalType: row.type, missing: false, removed: true };
    }

    const res = db
        .prepare(
            `UPDATE messages SET
         type = 'deleted',
         text = '[deleted]',
         text_norm = '[deleted]',
         raw_data = @raw,
         -- The media goes with the message. Leaving has_attachment set would
         -- queue the attachment of a just-withdrawn message for download;
         -- mediaPrunedAt is the existing "do not fetch this again" marker.
         has_attachment = 0,
         localPath = NULL,
         mediaPrunedAt = CASE WHEN @hadMedia = 1 THEN @at ELSE mediaPrunedAt END
       WHERE msgId = @msgId`,
        )
        .run({ raw, at: Number(at) || Date.now(), hadMedia: hadMedia ? 1 : 0, msgId: String(msgId) });

    return { changes: res.changes, localPath: row.localPath || null, originalType: row.type, missing: false };
}

/**
 * Find a message by the client-side id its sender generated.
 *
 * A "delete for me" frame names its target by `clientDelMsgId` when the
 * deleting client did not know the server id, so this is the only way to
 * resolve it. Guarded with json_valid() because an older writer stored the
 * bare content string in raw_data on six figures of rows, and an unguarded
 * json_extract over this table raises "malformed JSON" and takes the whole
 * query with it.
 *
 * @param {string|number} cliMsgId
 * @param {string} [threadId] - optional thread scope for index-backed lookup
 * @returns {object|null}
 */
export function findMessageByClientId(cliMsgId, threadId = null) {
    if (!db) throw new Error("Database not initialized");
    if (cliMsgId === undefined || cliMsgId === null || cliMsgId === "") return null;
    const scoped = threadId !== undefined && threadId !== null && threadId !== "";
    // Every match, newest first, sorted here: an ORDER BY in the query made SQLite walk the thread's timestamp
    // index instead of the client-id one, which is the whole cost this lookup used to have.
    const statements = cliLookups.get(db) ?? cliLookups.set(db, {}).get(db);
    const key = scoped ? "scoped" : "any";
    statements[key] ??= db.prepare(
        scoped
            ? `SELECT * FROM messages WHERE (${CLIENT_ID_EXPR}) = ? AND threadId = ?`
            : `SELECT * FROM messages WHERE (${CLIENT_ID_EXPR}) = ?`,
    );
    const rows = scoped
        ? statements[key].all(String(cliMsgId), String(threadId))
        : statements[key].all(String(cliMsgId));
    if (!rows.length) return null;
    return rows.reduce((newest, row) => (Number(row.timestamp) > Number(newest.timestamp) ? row : newest));
}

/** Prepared client-id lookups, one set per open database (a new initDb makes a new connection). */
const cliLookups = new WeakMap();

/** The `conv_state` columns {@link storeConvFacet} writes. */
export const CONV_FACETS = Object.freeze(["archived", "mutedUntil", "muteExcept", "autoDeleteTtl"]);

/** Pinned / unread-marked state for a conversation. Applies to DMs too. */
export function upsertConvState(st) {
    if (!db) throw new Error("Database not initialized");
    return db
        .prepare(
            `INSERT INTO conv_state (threadId, pinned, pinnedAt, unreadMarked, unreadMarkedAt, updatedAt)
       VALUES (@threadId, @pinned, @pinnedAt, @unreadMarked, @unreadMarkedAt, @updatedAt)
     ON CONFLICT(threadId) DO UPDATE SET
       pinned = COALESCE(excluded.pinned, conv_state.pinned),
       pinnedAt = COALESCE(excluded.pinnedAt, conv_state.pinnedAt),
       unreadMarked = COALESCE(excluded.unreadMarked, conv_state.unreadMarked),
       unreadMarkedAt = COALESCE(excluded.unreadMarkedAt, conv_state.unreadMarkedAt),
       updatedAt = excluded.updatedAt`,
        )
        .run({
            threadId: String(st.threadId),
            pinned: st.pinned === undefined ? null : st.pinned ? 1 : 0,
            pinnedAt: st.pinned === undefined ? null : Number(st.pinnedAt) || Date.now(),
            unreadMarked: st.unreadMarked === undefined ? null : st.unreadMarked ? 1 : 0,
            unreadMarkedAt: st.unreadMarked === undefined ? null : Number(st.unreadMarkedAt) || Date.now(),
            updatedAt: Date.now(),
        });
}

/**
 * Store one facet of the conversations' state (./conversation-state.js): each entry of `values` that differs from what
 * is stored, and with `whole` 0 for every stored conversation the list no longer has. One transaction.
 *
 * @param {"archived"|"mutedUntil"|"muteExcept"|"autoDeleteTtl"} column
 * @param {Map<string, number>} values - thread id to value (0: not archived, not muted, off)
 * @param {{whole?: boolean}} [opts] - `values` is the complete list
 * @returns {Array<{threadId: string, value: number}>} what changed
 */
export function storeConvFacet(column, values, { whole = false } = {}) {
    if (!db) throw new Error("Database not initialized");
    if (!CONV_FACETS.includes(column)) throw new Error(`not a conversation state column: ${column}`);
    return db.transaction(() => {
        const stored = new Map(
            db
                .prepare(`SELECT threadId, ${column} AS v FROM conv_state WHERE ${column} IS NOT NULL`)
                .all()
                .map((r) => [String(r.threadId), Number(r.v)]),
        );
        const next = new Map([...values].map(([id, v]) => [String(id), Number(v) || 0]));
        if (whole) for (const id of stored.keys()) if (!next.has(id)) next.set(id, 0);
        const write = db.prepare(
            `INSERT INTO conv_state (threadId, ${column}, updatedAt) VALUES (?, ?, ?)
             ON CONFLICT(threadId) DO UPDATE SET ${column} = excluded.${column}, updatedAt = excluded.updatedAt`,
        );
        const changed = [];
        for (const [threadId, value] of next) {
            const before = stored.get(threadId);
            if (before === value) continue;
            write.run(threadId, value, Date.now());
            // Nothing stored read as 0: writing the 0 down is no change.
            if ((before ?? 0) !== value) changed.push({ threadId, value });
        }
        return changed;
    })();
}

/**
 * Move one of a conversation's reaction marks forward: `reactUnreadId` (the newest reaction someone else made) or
 * `reactSeenId` (the newest reported seen). Like the read watermark, it only moves forward; ids are compared as
 * integers.
 *
 * @param {{threadId: string, column: "reactUnreadId"|"reactSeenId", msgId: string}} mark
 * @returns {boolean} whether it moved
 */
export function recordReactionMark({ threadId, column, msgId }) {
    if (!db) throw new Error("Database not initialized");
    if (column !== "reactUnreadId" && column !== "reactSeenId") throw new Error(`Unknown reaction mark ${column}`);
    const id = String(msgId ?? "");
    if (!/^\d+$/.test(id) || BigInt(id) === 0n) return false;
    const now = Date.now();
    return db.transaction(() => {
        const cur = db.prepare(`SELECT ${column} AS v FROM conv_state WHERE threadId = ?`).get(String(threadId));
        if (/^\d+$/.test(cur?.v ?? "") && BigInt(cur.v) >= BigInt(id)) return false;
        db.prepare(
            `INSERT INTO conv_state (threadId, ${column}, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(threadId) DO UPDATE SET ${column} = excluded.${column}, updatedAt = excluded.updatedAt`,
        ).run(String(threadId), id, now);
        return true;
    })();
}

/**
 * Store when a user was last online, keeping the newer of what is stored and what is given.
 *
 * @param {{userId: string, lastOnline: number, source?: string}} row - `lastOnline` in epoch ms
 * @returns {boolean} whether it changed
 */
export function upsertLastOnline({ userId, lastOnline, source = "listen" }) {
    if (!db) throw new Error("Database not initialized");
    const t = Number(lastOnline);
    if (!userId || !Number.isFinite(t) || t <= 0) return false;
    const res = db
        .prepare(
            `INSERT INTO last_online (userId, lastOnline, updatedAt, source) VALUES (?, ?, ?, ?)
     ON CONFLICT(userId) DO UPDATE SET lastOnline = excluded.lastOnline, updatedAt = excluded.updatedAt,
       source = excluded.source
     WHERE excluded.lastOnline > COALESCE(last_online.lastOnline, 0)`,
        )
        .run(String(userId), t, Date.now(), String(source));
    return res.changes > 0;
}

/**
 * When a user was last online, as stored, or null.
 *
 * @param {string} userId
 * @returns {{userId: string, lastOnline: number, updatedAt: number, source: string}|null}
 */
export function getLastOnline(userId) {
    if (!db) throw new Error("Database not initialized");
    return db.prepare("SELECT * FROM last_online WHERE userId = ?").get(String(userId)) || null;
}

/**
 * Replace the stored alias snapshot with a complete one (a missing user means the owner removed that alias).
 *
 * @param {Map<string, string>} aliases - userId -> the owner's alias
 * @returns {boolean} whether the stored snapshot changed
 */
export function replaceUserAliases(aliases) {
    if (!db) throw new Error("Database not initialized");
    const now = Date.now();
    const current = getUserAliases();
    let changed = current.size !== aliases.size;
    if (!changed) for (const [id, alias] of aliases) if (current.get(id) !== alias) changed = true;
    if (!changed) return false;
    const insert = db.prepare("INSERT INTO user_aliases (userId, alias, updatedAt) VALUES (?, ?, ?)");
    db.transaction(() => {
        db.prepare("DELETE FROM user_aliases").run();
        for (const [id, alias] of aliases) insert.run(String(id), String(alias), now);
    })();
    return true;
}

/**
 * The stored alias snapshot. Small (one row per alias the owner set), read once per process and kept in memory.
 *
 * @returns {Map<string, string>} userId -> the owner's alias
 */
export function getUserAliases() {
    if (!db) throw new Error("Database not initialized");
    const map = new Map();
    for (const r of db.prepare("SELECT userId, alias FROM user_aliases").all()) map.set(String(r.userId), r.alias);
    return map;
}

/**
 * Write changes to the stored contact names (./contact-names.js): a name sets the row, null removes it.
 *
 * @param {Map<string, string|null>} changes - userId -> the contact name, or null when the user has none now
 */
export function writeUserContactNames(changes) {
    if (!db) throw new Error("Database not initialized");
    if (!changes?.size) return;
    const now = Date.now();
    const upsert = db.prepare(
        `INSERT INTO user_contact_names (userId, name, updatedAt) VALUES (?, ?, ?)
         ON CONFLICT(userId) DO UPDATE SET name = excluded.name, updatedAt = excluded.updatedAt`,
    );
    const drop = db.prepare("DELETE FROM user_contact_names WHERE userId = ?");
    db.transaction(() => {
        for (const [id, name] of changes) {
            if (name) upsert.run(String(id), String(name), now);
            else drop.run(String(id));
        }
    })();
}

/**
 * The stored contact names: one row per user whose profile name differs from their Zalo name.
 *
 * @returns {Map<string, string>} userId -> the contact name
 */
export function getUserContactNames() {
    if (!db) throw new Error("Database not initialized");
    const map = new Map();
    for (const r of db.prepare("SELECT userId, name FROM user_contact_names").all()) map.set(String(r.userId), r.name);
    return map;
}

/**
 * Write the names profile reads gave (./contact-names.js): one row per user, replaced.
 *
 * @param {Map<string, {zaloName: string|null, displayName: string|null}>} changes
 */
export function writeUserProfileNames(changes) {
    if (!db) throw new Error("Database not initialized");
    if (!changes?.size) return;
    const now = Date.now();
    const upsert = db.prepare(
        `INSERT INTO user_profile_names (userId, zaloName, displayName, updatedAt) VALUES (?, ?, ?, ?)
         ON CONFLICT(userId) DO UPDATE SET zaloName = excluded.zaloName, displayName = excluded.displayName,
           updatedAt = excluded.updatedAt`,
    );
    db.transaction(() => {
        for (const [id, p] of changes) upsert.run(String(id), p.zaloName ?? null, p.displayName ?? null, now);
    })();
}

/**
 * The names the last profile reads gave.
 *
 * @returns {Map<string, {zaloName: string|null, displayName: string|null}>}
 */
export function getUserProfileNames() {
    if (!db) throw new Error("Database not initialized");
    const map = new Map();
    for (const r of db.prepare("SELECT userId, zaloName, displayName FROM user_profile_names").all()) {
        map.set(String(r.userId), { zaloName: r.zaloName, displayName: r.displayName });
    }
    return map;
}

/**
 * Write the profile types reads gave (./contact-names.js): one row per user, replaced.
 *
 * @param {Map<string, number>} changes
 */
export function writeUserProfileTypes(changes) {
    if (!db) throw new Error("Database not initialized");
    if (!changes?.size) return;
    const now = Date.now();
    const upsert = db.prepare(
        `INSERT INTO user_profile_types (userId, type, updatedAt) VALUES (?, ?, ?)
         ON CONFLICT(userId) DO UPDATE SET type = excluded.type, updatedAt = excluded.updatedAt`,
    );
    db.transaction(() => {
        for (const [id, type] of changes) upsert.run(String(id), type, now);
    })();
}

/**
 * The profile types the last profile reads gave.
 *
 * @returns {Map<string, number>} userId -> `type`
 */
export function getUserProfileTypes() {
    if (!db) throw new Error("Database not initialized");
    const rows = db.prepare("SELECT userId, type FROM user_profile_types").all();
    return new Map(rows.map((r) => [String(r.userId), Number(r.type)]));
}

/**
 * Write the `group_msg` Official Accounts' profiles gave, beside their type.
 *
 * @param {Map<string, number>} changes
 */
export function writeOfficialGroupMsg(changes) {
    if (!db) throw new Error("Database not initialized");
    if (!changes?.size) return;
    const put = db.prepare("UPDATE user_profile_types SET groupMsg = ? WHERE userId = ?");
    db.transaction(() => {
        for (const [id, value] of changes) put.run(value, String(id));
    })();
}

/**
 * The `group_msg` of the Official Accounts whose profile gave one.
 *
 * @returns {Map<string, number>}
 */
export function getOfficialGroupMsg() {
    if (!db) throw new Error("Database not initialized");
    const rows = db.prepare("SELECT userId, groupMsg FROM user_profile_types WHERE groupMsg IS NOT NULL").all();
    return new Map(rows.map((r) => [String(r.userId), Number(r.groupMsg)]));
}

/**
 * Write the pictures reads gave (./pictures.js): one row per user or group, replaced; one without a picture goes.
 *
 * @param {Map<string, string|null>} changes - id (`g<id>` for a group) -> the address, null for none
 */
export function writeProfilePictures(changes) {
    if (!db) throw new Error("Database not initialized");
    if (!changes?.size) return;
    const now = Date.now();
    const upsert = db.prepare(
        `INSERT INTO profile_pictures (id, url, updatedAt) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET url = excluded.url, updatedAt = excluded.updatedAt`,
    );
    const drop = db.prepare("DELETE FROM profile_pictures WHERE id = ?");
    db.transaction(() => {
        for (const [id, url] of changes) {
            if (url) upsert.run(String(id), url, now);
            else drop.run(String(id));
        }
    })();
}

/**
 * The pictures the last reads gave.
 *
 * @returns {Map<string, string>} id (`g<id>` for a group) -> the address
 */
export function getProfilePictures() {
    if (!db) throw new Error("Database not initialized");
    return new Map(
        db
            .prepare("SELECT id, url FROM profile_pictures")
            .all()
            .map((r) => [String(r.id), r.url]),
    );
}

/**
 * A name some message of this sender carried, or null: any of the first few cached ones, by the sender index. Cheap
 * for a sender with a hundred thousand messages, where {@link getStoredName} sorts them all to find the newest.
 *
 * @param {string|number} userId
 * @returns {string|null}
 */
export function getCarriedName(userId) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            `SELECT senderName FROM (SELECT senderName FROM messages WHERE senderId = ? LIMIT 200)
              WHERE senderName IS NOT NULL AND senderName <> '' LIMIT 1`,
        )
        .get(String(userId));
    return row?.senderName ?? null;
}

/** Whether a database is open in this process (for display code that also runs before one is). */
export function isDbOpen() {
    return Boolean(db?.open);
}

/**
 * How many rows this thread's connection has inserted, updated or deleted since it opened (SQLite's `total_changes()`;
 * a store worker's connection counts its own). Says which connection did a store, e.g. that a restore stored in its
 * store worker and not on the main thread.
 *
 * @returns {number} 0 without an open database
 */
export function connectionChanges() {
    return db?.open ? Number(db.prepare("SELECT total_changes()").pluck().get()) : 0;
}

/** A number that changes whenever a database is opened or closed (per-account caches key on it). */
export function getDbGeneration() {
    return dbGeneration;
}

/**
 * {@link getConvState} for some conversations, in one statement.
 *
 * @param {Iterable<string>} threadIds
 * @returns {Map<string, object>} those that have any
 */
export function getConvStatesOf(threadIds) {
    if (!db) throw new Error("Database not initialized");
    const rows = db
        .prepare("SELECT c.* FROM json_each(?) AS j CROSS JOIN conv_state AS c ON c.threadId = j.value")
        .all(idList(threadIds));
    return new Map(rows.map((r) => [String(r.threadId), r]));
}

/** Conversation state for one thread, or every thread that has any. */
export function getConvState(threadId = null) {
    if (!db) throw new Error("Database not initialized");
    return threadId
        ? db.prepare("SELECT * FROM conv_state WHERE threadId = ?").get(String(threadId)) || null
        : db.prepare("SELECT * FROM conv_state ORDER BY updatedAt DESC").all();
}

/**
 * Move a conversation's read watermark: the newest message this account has
 * read in it, on any device.
 *
 * It only moves forward. The same read is reported more than once -- on its
 * own cmd and again inside the next envelope -- and an offline-queue page can
 * arrive after a newer live push, so an older or equal id changes nothing.
 * Message ids are global and increase with time, so a larger id is a later
 * message; they are compared as integers, never as strings or doubles.
 *
 * @param {{threadId: string, msgId: string, ts?: number}} read - `ts` is when
 *   the read was reported; now when the report carries none
 * @returns {boolean} whether the watermark moved
 */
export function recordReadWatermark({ threadId, msgId, ts }) {
    if (!db) throw new Error("Database not initialized");
    const id = String(msgId ?? "");
    if (!/^\d+$/.test(id) || BigInt(id) === 0n) return false;
    const now = Date.now();
    return db.transaction(() => {
        const cur = db.prepare("SELECT lastReadMsgId FROM conv_state WHERE threadId = ?").get(String(threadId));
        if (/^\d+$/.test(cur?.lastReadMsgId ?? "") && BigInt(cur.lastReadMsgId) >= BigInt(id)) return false;
        db.prepare(
            `INSERT INTO conv_state (threadId, lastReadMsgId, lastReadTs, updatedAt)
       VALUES (?, ?, ?, ?)
     ON CONFLICT(threadId) DO UPDATE SET
       lastReadMsgId = excluded.lastReadMsgId,
       lastReadTs = excluded.lastReadTs,
       updatedAt = excluded.updatedAt`,
        ).run(String(threadId), id, Number(ts) > 0 ? Number(ts) : now, now);
        return true;
    })();
}

/**
 * Where the account stands on reading each conversation: its read watermark,
 * its manual unread mark, and how many messages from others the cache holds
 * after the watermark.
 *
 * `unreadAfter` counts cached messages only -- ids after the watermark that
 * someone other than this account sent, not recalled or deleted, and not marked
 * by Zalo as not counting (`countUnread` 0 in the row's record) -- so it is a
 * floor, and null when no watermark is known yet ("never told", not "all
 * read"). Own messages are told apart as everywhere else: the listener rewrites an
 * own message's raw sender "0" to this account's uid before it is stored.
 *
 * @param {string[]} threadIds
 * @param {string} ownId
 * @returns {Map<string, {lastReadMsgId: string|null, lastReadTs: number|null,
 *   unreadMarked: boolean, unreadAfter: number|null}>} one entry per thread with any state
 */
export function getReadStates(threadIds, ownId) {
    if (!db) throw new Error("Database not initialized");
    // One statement for all of them. The index idx_messages_unread alone answers the count: no message is read (nor
    // decrypted) for it. A CAST of a larger id than SQLite's integers hold gives the largest of them; the `+` takes its type away,
    // without which SQLite would read every entry of the conversation and not only those after the mark.
    const known = "c.lastReadMsgId GLOB '[0-9]*' AND c.lastReadMsgId NOT GLOB '*[^0-9]*'";
    const rows = db
        .prepare(
            `SELECT c.threadId, c.unreadMarked, ${known} AS known, c.lastReadMsgId, c.lastReadTs,
               CASE WHEN ${known} THEN (SELECT COUNT(*) FROM messages WHERE threadId = c.threadId
                 AND ${COUNTED_ID_EXPR} > +CAST(c.lastReadMsgId AS INTEGER) AND COALESCE(senderId, '') != ?) END AS n
             FROM json_each(?) AS j CROSS JOIN conv_state AS c ON c.threadId = j.value`,
        )
        .all(String(ownId ?? ""), idList(threadIds));
    return new Map(
        rows.map((r) => [
            String(r.threadId),
            {
                lastReadMsgId: r.known ? r.lastReadMsgId : null,
                lastReadTs: r.known ? r.lastReadTs : null,
                unreadMarked: Boolean(r.unreadMarked),
                unreadAfter: r.known ? r.n : null,
            },
        ]),
    );
}

/**
 * The unread messages of a conversation that name somebody, newest first: the ones `unreadAfter` counts
 * ({@link getReadStates}), read by an index that holds only messages with mentions.
 *
 * @param {string} threadId
 * @param {string} lastReadMsgId - the read watermark
 * @param {string} ownId
 * @returns {Generator<{msgId: string, raw_data: string}>}
 */
export function* unreadWithMentions(threadId, lastReadMsgId, ownId) {
    if (!db) throw new Error("Database not initialized");
    yield* db
        .prepare(
            `SELECT msgId, raw_data FROM messages
     WHERE threadId = ? AND ${COUNTED_ID_EXPR} > ? AND ${HAS_MENTIONS_EXPR} AND COALESCE(senderId, '') != ?
     ORDER BY ${COUNTED_ID_EXPR} DESC`,
        )
        .iterate(String(threadId), sqlInteger(lastReadMsgId), String(ownId ?? ""));
}

/**
 * The highest urgency among a conversation's unread messages from somebody else: 0 none, 1 important, 2 urgent.
 *
 * @param {string} threadId
 * @param {string} lastReadMsgId
 * @param {string} ownId
 * @returns {number}
 */
export function unreadUrgency(threadId, lastReadMsgId, ownId) {
    if (!db) throw new Error("Database not initialized");
    let most = 0;
    for (const { raw_data } of db
        .prepare(
            `SELECT raw_data FROM messages WHERE threadId = ? AND ${COUNTED_ID_EXPR} > ? AND ${HAS_URGENCY_EXPR}
             AND COALESCE(senderId, '') NOT IN ('0', ?)`,
        )
        .iterate(String(threadId), sqlInteger(lastReadMsgId), String(ownId ?? "")))
        most = Math.max(most, Number(/"urgency":(\d+)/.exec(raw_data)?.[1]) || 0);
    return most;
}

/** Cached messages that name somebody or are marked important or urgent, newest first; `at` is the message's time. */
export function* focusRows({ threadId = null, before = null }) {
    if (!db) throw new Error("Database not initialized");
    yield* db
        .prepare(
            `SELECT *, timestamp AS at FROM messages WHERE ${ASKS_EXPR} AND COALESCE(type, '') != 'deleted'
             AND (@threadId IS NULL OR threadId = @threadId)
             AND (@at IS NULL OR timestamp < @at OR (timestamp = @at AND msgId < @msgId))
             ORDER BY timestamp DESC, msgId DESC`,
        )
        .iterate({ threadId, at: before?.at ?? null, msgId: before?.msgId ?? null });
}

/** The account's own cached messages others reacted to, the last reacted to first; `at` is that reaction's time. */
export function* reactedRows({ ownId, threadId = null, before = null }) {
    if (!db) throw new Error("Database not initialized");
    yield* db
        .prepare(
            `SELECT m.*, r.at AS at FROM
               (SELECT msgId, MAX(timestamp) AS at FROM reactions WHERE userId NOT IN ('0', @ownId) GROUP BY msgId) r
             JOIN messages m ON m.msgId = r.msgId
             WHERE +m.senderId IN ('0', @ownId) AND COALESCE(m.type, '') != 'deleted'
             AND (@threadId IS NULL OR m.threadId = @threadId)
             AND (@at IS NULL OR r.at < @at OR (r.at = @at AND m.msgId < @msgId))
             ORDER BY r.at DESC, m.msgId DESC`,
        )
        .iterate({ ownId: String(ownId), threadId, at: before?.at ?? null, msgId: before?.msgId ?? null });
}

/**
 * The newest reaction somebody else gave one of the account's messages in a conversation.
 *
 * @param {string} threadId
 * @param {string} ownId
 * @returns {{msgId: string, userId: string, icon: string, timestamp: number}|null}
 */
export function newestReactionToOwn(threadId, ownId) {
    if (!db) throw new Error("Database not initialized");
    return (
        db
            .prepare(
                `SELECT r.msgId, r.userId, r.icon, r.timestamp FROM reactions r JOIN messages m ON m.msgId = r.msgId
                 WHERE r.threadId = ? AND r.userId NOT IN ('0', ?) AND m.senderId IN ('0', ?)
                 AND COALESCE(m.type, '') != 'deleted' ORDER BY r.timestamp DESC LIMIT 1`,
            )
            .get(String(threadId), String(ownId), String(ownId)) ?? null
    );
}

/**
 * The newest reaction somebody else gave a message: who, the icon, its time, and Zalo's id of that tap (null when it was
 * stored without one).
 *
 * @param {string} msgId
 * @param {string} ownId
 * @returns {{userId: string, icon: string, timestamp: number, reactId: string|null}|null}
 */
export function newestReactionOn(msgId, ownId) {
    if (!db) throw new Error("Database not initialized");
    const row = db
        .prepare(
            `SELECT userId, icon, timestamp, seen FROM reactions WHERE msgId = ? AND userId NOT IN ('0', ?)
             ORDER BY timestamp DESC LIMIT 1`,
        )
        .get(String(msgId), String(ownId));
    if (!row) return null;
    const { seen, ...reaction } = row;
    const last = tapsOf({ seen, timestamp: row.timestamp }).reduce((a, b) => (b[2] > a[2] ? b : a));
    return { ...reaction, reactId: last[0] };
}

/**
 * Set only the name of a contact, creating the row when it is new and keeping its phone when it exists.
 * `upsertContact` replaces the phone too, which a caller that knows only the name must not do.
 *
 * @param {string|number} userId
 * @param {string} name
 */
export function setContactName(userId, name) {
    if (!db) throw new Error("Database not initialized");
    if (userId === undefined || userId === null || userId === "" || !name) return;
    db.prepare(
        `INSERT INTO contacts (userId, name, phone) VALUES (?, ?, NULL)
         ON CONFLICT(userId) DO UPDATE SET name = excluded.name`,
    ).run(String(userId), String(name));
}

export function upsertContact(contact) {
    if (!db) throw new Error("Database not initialized");

    const stmt = db.prepare(`
    INSERT INTO contacts (userId, name, phone)
    VALUES (@userId, @name, @phone)
    ON CONFLICT(userId) DO UPDATE SET
      name = excluded.name,
      phone = excluded.phone
  `);

    return stmt.run({
        userId: contact.userId,
        name: contact.name,
        phone: contact.phone,
    });
}

/**
 * The display name this account has seen for a user id, or null.
 *
 * Used to turn a `@[uid]` mention token into "@Display Name". The owner's
 * alias for the user wins; then two sources, in order:
 *
 *   1. `contacts` — authoritative, and the only source that can name someone
 *      who has never posted. `msg send` fills it in: any uid it has to look
 *      up through `getGroupMembersInfo` is written back here, so the next
 *      send needs no call.
 *   2. the most recent `messages.senderName` for that sender — the live
 *      listener stores Zalo's own `dName` on every row it writes, so anyone
 *      who has spoken is named here without a network call.
 *
 * Null when the uid has never been seen; the caller falls back to the uid,
 * which still produces a valid mention.
 *
 * @param {string|number} userId
 * @returns {string|null}
 */
export function getDisplayName(userId) {
    if (!db) throw new Error("Database not initialized");
    if (userId === undefined || userId === null || userId === "") return null;
    const id = String(userId);
    // The owner's alias first, then the name the account's contacts give the person, as Zalo shows them everywhere
    // (./contact-names.js).
    return preferredNameFor(id) ?? getStoredName(id);
}

/** How many of a sender's messages {@link getStoredName} reads for a name; conversations and messages in each of them. */
const NAME_ROWS = 200;
const NAME_THREADS = 2000;
const NAME_ROWS_EACH = 20;

/**
 * The name this cache holds for a user without the owner's alias: `contacts`, else the newest `senderName` (the name
 * a message carried). Null when the uid has never been seen. Of who wrote more than {@link NAME_ROWS} messages, those are
 * looked at that were stored last, over all their conversations, and the newest of their 1-1: reading them all took
 * seconds. Which ones is told by the index alone.
 *
 * @param {string|number} userId
 * @returns {string|null}
 */
export function getStoredName(userId) {
    if (!db) throw new Error("Database not initialized");
    if (userId === undefined || userId === null || userId === "") return null;
    const id = String(userId);
    const contact = db.prepare("SELECT name FROM contacts WHERE userId = ?").get(id);
    if (contact?.name) return contact.name;

    let rowids = db
        .prepare("SELECT rowid AS r FROM messages WHERE senderId = ? LIMIT ?")
        .all(id, NAME_ROWS + 1)
        .map((x) => x.r);
    if (rowids.length > NAME_ROWS) {
        // The index holds the sender, the conversation and the rowid: from one conversation to the next by a seek each.
        rowids = db
            .prepare(
                `WITH RECURSIVE t(id) AS (
                   SELECT MIN(threadId) FROM messages WHERE senderId = @id
                   UNION ALL
                   SELECT (SELECT MIN(threadId) FROM messages WHERE senderId = @id AND threadId > t.id)
                   FROM t WHERE t.id IS NOT NULL LIMIT ${NAME_THREADS})
                 SELECT m.rowid AS r FROM t CROSS JOIN messages AS m INDEXED BY idx_messages_sender_thread
                 ON m.senderId = @id AND m.threadId = t.id AND m.rowid IN (
                   SELECT rowid FROM messages WHERE senderId = @id AND threadId = t.id
                   ORDER BY rowid DESC LIMIT ${NAME_ROWS_EACH})
                 ORDER BY m.rowid DESC LIMIT ${NAME_ROWS}`,
            )
            .all({ id })
            .map((x) => x.r);
        const own = db.prepare("SELECT rowid AS r FROM messages WHERE threadId = ? ORDER BY timestamp DESC LIMIT 50");
        rowids.push(...own.all(id).map((x) => x.r));
    }
    return (
        db
            .prepare(
                `SELECT m.senderName FROM json_each(?) AS j CROSS JOIN messages AS m ON m.rowid = j.value
                 WHERE m.senderId = ? AND m.senderName <> '' ORDER BY m.timestamp DESC LIMIT 1`,
            )
            .get(JSON.stringify(rowids), id)?.senderName ?? null
    );
}

/**
 * Where this account's cache has seen an id, or null when it has not (src/core/known-ids.js): a conversation of its own
 * (`threads`, `conv_state`), a message in that conversation or from that sender, or, for a person, the contact book, the
 * owner's aliases or a presence push. Every check is a primary-key or index lookup, stopped at the first row.
 *
 * @param {string|number} id
 * @param {"user"|"group"|"thread"} [kind] - a person, a group, or a conversation of either kind
 * @returns {string|null} the table the id was found in
 */
export function knownIdSource(id, kind = "thread") {
    if (!db) throw new Error("Database not initialized");
    if (id === undefined || id === null || id === "") return null;
    const key = String(id);
    const person = kind !== "group";
    const checks = [
        ["threads", "SELECT 1 FROM threads WHERE threadId = ?"],
        ["conversation", "SELECT 1 FROM conv_state WHERE threadId = ?"],
        ["messages", "SELECT 1 FROM messages WHERE threadId = ? LIMIT 1"],
        ...(person
            ? [
                  ["sender", "SELECT 1 FROM messages WHERE senderId = ? LIMIT 1"],
                  ["contacts", "SELECT 1 FROM contacts WHERE userId = ?"],
                  ["contact names", "SELECT 1 FROM user_contact_names WHERE userId = ?"],
                  ["aliases", "SELECT 1 FROM user_aliases WHERE userId = ?"],
                  ["presence", "SELECT 1 FROM last_online WHERE userId = ?"],
              ]
            : []),
    ];
    for (const [source, sql] of checks) {
        try {
            if (db.prepare(sql).get(key)) return source;
        } catch {
            /* an older database without this table yet: the next source */
        }
    }
    return null;
}
