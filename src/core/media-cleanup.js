/**
 * "Manage photos and files": how much media each conversation holds by kind and age, what deleting a choice of it would
 * cost, that deletion, and a ZIP of it first (`db media-use`, `db media-cleanup`, and the fleet controller's routes in
 * ./fleet-media.js).
 *
 * - **The use** is measured in small steps and remembered with its time (`sync_state` `mediaUse`).
 * - **A check** writes down the exact files a choice of conversations, kinds and age means, in the account's database, and says of
 *   each where it could be had again: `zcloud` when the account's zCloud provably holds it (./cloud-proof.js), else
 *   `zalo` while the message is young enough for Zalo to have it (./sync-v2/media-age.js), else `lost`. In doubt it is
 *   lost: no date, no address, no current index. A file another message uses is not on the list, and counted as `kept`.
 * - **The deletion** goes by that list and nothing else: what arrived later is not on it. An item goes through the one
 *   remover of the purges (./media-purge.js) and only as it was checked: the same messages, no others, the same file by
 *   its size and time, the same extra files. What became of it is written with the pointers, in one transaction, so a run
 *   that was cut short goes on where it was. The message and its text stay, with who cleaned it and when.
 * - **Nobody has to wait for it.** Unlike a purge it goes on when nobody asks, and after a restart ({@link
 *   createMediaCleanup} `resume`). One check, deletion or ZIP at a time.
 * - **Hidden conversations** are shown and taken as the setting `hiddenChats` says: with `include` like the others, else
 *   only as one sum, and never deleted or packed.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { accountMCPConfig } from "../mcp/mcp-config.js";
import { cloudProof } from "./cloud-proof.js";
import { getAccountDbPath, getAccountDir } from "./credentials.js";
import * as cacheDb from "./db.js";
import { resolveHiddenChats, resolveMediaPhotos, resolveMediaStore } from "./deploy-policy.js";
import { hiddenChatsFor } from "./hidden-chats.js";
import { scopeOfDir } from "./keystore/keyring.js";
import { mediaFileState, mediaPlainSize, openMedia, readMediaHeader } from "./keystore/media-seal.js";
import { acquireLock, releaseLock } from "./lock.js";
import { working } from "./loop-work.js";
import { createFileRemover, extrasFinder, pathKey, sharedFiles } from "./media-purge.js";
import { anothersFile } from "./media-usage.js";
import { createZipPart } from "./media-zip.js";
import { hdCopyOf, isHdCopy, photoAddresses } from "./photo-copies.js";
import { IdError, conversationKey, oneId } from "./same-ids.js";
import {
    checkDiskRoom,
    dropSavedUsage,
    measureUsageAsync,
    recordMediaPurge,
    storageRulesProblem,
} from "./storage-quota.js";
import { openDeadLinksCached } from "./sync-v2/dead-links.js";
import { cdnKeepMs, pastCdnWindow } from "./sync-v2/media-age.js";
import { DOWNLOADABLE_KINDS, sanitize } from "./sync-v2/media.js";
import { STORE_SLICE_MS, stepPause } from "./sync-v2/slices.js";

const DAY_MS = 86_400_000;
/** The kinds a person chooses among. */
export const CLEANUP_KINDS = Object.freeze(["photo", "video", "file", "voice"]);
const KIND_OF = { photo: "photo", gif: "photo", doodle: "photo", sticker: "photo", video: "video" };
/** The kind a stored message's file counts as. */
export const kindOf = (type) => KIND_OF[type] ?? (type === "voice" || type === "audio" ? "voice" : "file");
/** The ages the use is told for, in days: older than so many; 0 is any age. */
export const USE_AGES = Object.freeze([0, 14, 90, 365]);
/** How long a list may be acted on. */
export const LIST_KEEP_MS = 3 * DAY_MS;
/** How long a ZIP is kept. */
export const ZIP_KEEP_MS = DAY_MS;
/** How many results are remembered, and for how long. */
const KEEP = 50;
const KEEP_MS = 90 * DAY_MS;
const SWEEP_EVERY_MS = 10 * 60_000;
/** Rows and list entries read in a step. */
const PAGE = 200;
/** Files sized at once. */
const STATS_AT_ONCE = 16;
const USE_KEY = "mediaUse";
const ID = /^[A-Za-z0-9_-]{8,40}$/;
/** The channel path of a daemon. */
export const MEDIA_CLEANUP_ROUTE = "/media-cleanup";
/** Requests that only read, so that no lock is needed for them. */
export const READS = Object.freeze(["use", "list", "get"]);

/** An error with its code, and the HTTP status the fleet controller answers with. */
const refuse = (code, message, details = {}) =>
    Object.assign(new Error(message), { code, details: { status: STATUS[code] ?? 409, ...details } });
const STATUS = {
    INVALID: 400,
    BY_REQUIRED: 400,
    HIDDEN_CHAT: 403,
    CLEANUP_NOT_FOUND: 404,
    ZIP_NOT_FOUND: 404,
    ZIP_GONE: 410,
    NO_ROOM: 507,
};

/** Which conversations are hidden cannot be told: never read, or not readable now. */
const hiddenUnknown = () => refuse("HIDDEN_UNKNOWN", "which conversations are hidden is not known here");

const none = () => ({ items: 0, bytes: 0 });
const add = (sum, bytes, items = 1) => {
    sum.items += items;
    sum.bytes += bytes;
};
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
export const newCleanupId = () => randomBytes(12).toString("base64url");

/** Where an account's ZIP parts lie. */
export const zipDir = (ownId, id = "") => join(getAccountDir(String(ownId)), "media-zips", id);
/** One part of a clean-up's ZIP. */
export const zipPartFile = (ownId, id, n) => join(zipDir(ownId, id), `${n}.zip`);

/**
 * Delete the ZIPs whose time is over by their files' own: nobody may be there to read their records. A folder that cannot
 * be read or deleted is tried again at the next sweep, and the others go on.
 */
export function sweepZips(ownId, { now = Date.now(), except = null } = {}) {
    const root = zipDir(ownId);
    if (!existsSync(root)) return;
    for (const id of readdirSync(root)) {
        if (id === except) continue;
        const dir = join(root, id);
        try {
            const times = [dir, ...readdirSync(dir).map((f) => join(dir, f))].map((f) => lstatSync(f).mtimeMs);
            if (now - Math.max(...times) > ZIP_KEEP_MS) rmSync(dir, { recursive: true, force: true });
        } catch {
            /* the next one */
        }
    }
}

/** A stop that leaves the work to the next process, which goes on with it. */
const LEAVE = "leave";

/** Which conversations are hidden, and whether the setting shows them all the same. */
export function hiddenViewOf(ownId) {
    const set = hiddenChatsFor(ownId, { stateDir: getAccountDir(String(ownId)) });
    const { config } = accountMCPConfig(ownId);
    const shown = resolveHiddenChats({ config, accountId: String(ownId) }).mode === "include";
    return { known: set.known || shown, isHidden: (threadId) => !shown && set.isHidden(threadId) };
}

/** Conversation ids as the store has them, so one written another way is never overlooked; an {@link IdError} else. */
const conversationSet = (list, field) =>
    new Set(
        list.map((x) => {
            const id = conversationKey(oneId(x, field));
            if (id.toLowerCase() === "me") throw new IdError(field, x); // My Documents has an id of its own here
            return id;
        }),
    );

/**
 * A choice of media, checked. Everything is required: a missing argument never means "all".
 *
 * @param {object} p
 * @returns {{value: {threads: Set<string>|null, except: Set<string>, kinds: string[], olderThanDays: number}}|{error: string}}
 */
export function checkChoice({ threadIds, all, exceptThreadIds, kinds, olderThanDays } = {}) {
    const ids = (v) =>
        Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim() && x.length <= 200);
    if (all !== undefined && all !== true) return { error: "all is true, or left out" };
    if ((all === true) === (threadIds !== undefined)) return { error: "give threadIds, or all: true, and not both" };
    if (!all && !ids(threadIds)) return { error: "threadIds is a list of conversation ids, as text" };
    if (exceptThreadIds !== undefined && !(all && ids(exceptThreadIds)))
        return { error: "exceptThreadIds is a list of conversation ids beside all: true" };
    if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !CLEANUP_KINDS.includes(k)))
        return { error: `kinds is a list of: ${CLEANUP_KINDS.join(", ")}` };
    if (!Number.isInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > 36_500)
        return { error: "olderThanDays is a whole number of days; 0 is any age" };
    try {
        return {
            value: {
                threads: all ? null : conversationSet(threadIds, "threadIds"),
                except: conversationSet(exceptThreadIds ?? [], "exceptThreadIds"),
                kinds: CLEANUP_KINDS.filter((k) => kinds.includes(k)),
                olderThanDays,
            },
        };
    } catch (e) {
        if (e instanceof IdError) return { error: e.message };
        throw e;
    }
}

const attachmentsOf = (row) => {
    try {
        const list = JSON.parse(row.raw_data || "{}")?.attachments;
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
};

/**
 * Where a stored file could be had again, by what this machine knows; nothing is asked of Zalo.
 *
 * @param {string} ownId
 * @param {{db?: object, now?: number}} [o]
 * @returns {(msgIds: string[], o?: {size?: number, extras?: string[], held?: object}) =>
 *   {place: "zcloud"|"zalo"|"lost", until: number|null}} `held`: the row of a message the caller has already; `until`: when
 *   Zalo's time for it ends; null for My Documents, which has none
 */
export function placer(ownId, { db = cacheDb, now = Date.now() } = {}) {
    const inCloud = cloudProof(ownId, { db, now });
    const kept = resolveMediaStore(ownId).kinds;
    const both = resolveMediaPhotos(ownId) === "both";
    let links = null;
    /** Whether an address is left that did not answer "not found" before. */
    const answers = (urls) => {
        const dir = getAccountDir(String(ownId));
        links ??= openDeadLinksCached(join(dir, "media"), scopeOfDir(dir));
        return urls.some((u) => u && !links.has(u));
    };
    const lost = { place: "lost", until: null };
    return (msgIds, { size = 0, extras = [], held = null } = {}) => {
        const rowOf = (id) => (held && String(held.msgId) === String(id) ? held : db.getMessageById(id));
        // The cloud keeps one file of a message: with an HD copy beside it, that one counts, told by its size.
        const hdCopies = extras.filter(isHdCopy);
        if (inCloud && hdCopies.length === extras.length) {
            const bytes = hdCopies.map(plainSizeOf);
            if (msgIds.every((id) => inCloud(id, { held: rowOf(id), bytes }))) return { place: "zcloud", until: null };
        }
        let until = Infinity;
        for (const id of msgIds) {
            const row = rowOf(id);
            if (!row || !(Number(row.timestamp) > 0) || row.mediaGoneAt || !row.has_attachment) return lost;
            const atts = attachmentsOf(row).filter((a) => DOWNLOADABLE_KINDS.has(a?.kind));
            if (!atts.length) return lost;
            for (const a of atts) {
                if (!(a.url || a.hdUrl) || !kept.has(a.kind)) return lost;
                const att = { size: Math.max(Number(a.size) || 0, size) };
                if (pastCdnWindow(row, att, { now, ownId })) return lost;
                const photo = a.kind === "photo" ? photoAddresses(a, { both }) : { main: [a.url || a.hdUrl], hd: [] };
                if (!answers(photo.main)) return lost;
                // The HD copy comes back only while Zalo has it and the account keeps both.
                if (hdCopies.length && a.kind === "photo" && !answers(photo.hd)) return lost;
                if (String(row.threadId) !== String(ownId))
                    until = Math.min(until, Number(row.timestamp) + cdnKeepMs(att));
            }
        }
        return { place: "zalo", until: Number.isFinite(until) ? until : null };
    };
}

/** A stored file's size as it was received; null when it cannot be read. */
function plainSizeOf(file) {
    try {
        return mediaPlainSize(file);
    } catch {
        return null;
    }
}

let placed = { ownId: null, at: 0, of: null };
/**
 * What a message says of its media once somebody had it cleaned: when, by whom, and where it can be had again.
 *
 * @param {object} row - a cached message
 * @param {string|null} ownId
 * @returns {{at: string, by: string, from: "zalo"|"zcloud"|null}|null}
 */
export function mediaCleanedOf(row, ownId) {
    if (!row?.mediaCleanedBy || !row.mediaPrunedAt || row.localPath || row.type === "deleted") return null;
    let from = null;
    if (ownId) {
        const now = Date.now();
        // A page of history asks for each of its rows.
        if (placed.ownId !== ownId || Math.abs(now - placed.at) > 5000)
            placed = { ownId, at: now, of: placer(ownId, { now }) };
        const { place } = placed.of([row.msgId], { held: row });
        from = place === "lost" ? null : place;
    }
    return { at: iso(row.mediaPrunedAt), by: row.mediaCleanedBy, from };
}

/** Gives the loop back once a slice of work is over. */
function slicer(pause) {
    let from = performance.now();
    return async () => {
        if (performance.now() - from < STORE_SLICE_MS) return;
        await pause();
        from = performance.now();
    };
}

/**
 * Every stored file with the messages that point at it, newest message first; each file once, when all of its messages
 * were met. Files whose messages changed during the walk come last, with `whole: false`.
 */
async function* storedFiles(db, { pause, stopped }) {
    const { uses, all } = await sharedFiles(db, { pause, stopped });
    const undated = db.undatedMedia();
    for (const r of undated) {
        const k = pathKey(r.localPath);
        if (all.has(k)) uses.set(k, (uses.get(k) ?? 1) + 1);
        else all.add(k);
    }
    const waiting = new Map();
    const group = (r) => {
        const k = pathKey(r.localPath);
        if (!uses.has(k)) return { rows: [r], whole: true };
        const rows = [...(waiting.get(k) ?? []), r];
        waiting.set(k, rows);
        if (rows.length < uses.get(k)) return null;
        waiting.delete(k);
        return { rows, whole: rows.every((x) => x.localPath === r.localPath) };
    };
    let below = null;
    while (!stopped()) {
        const rows = db.storedMediaNewestFirst({ below, limit: PAGE });
        if (!rows.length) break;
        below = rows[rows.length - 1];
        for (const r of rows) {
            const g = group(r);
            if (g) yield { ...g, all };
        }
        await pause();
    }
    for (const r of stopped() ? [] : undated) {
        const g = group(r);
        if (g) yield { ...g, all };
    }
    for (const rows of stopped() ? [] : waiting.values()) yield { rows, whole: false, all };
}

const sizeOf = async (file) => {
    const st = await lstat(file).catch(() => null);
    return st?.isFile() ? st : null;
};

/** The use of an account's stored media, by conversation, kind and age (the shape is told in the reply of `use`). */
async function measureUse({ ownId, db, now, hidden, pause, stopped }) {
    const extrasOf = extrasFinder(ownId, pause);
    const limits = USE_AGES.map((d) => (d ? now - d * DAY_MS : Infinity));
    const threads = new Map();
    const hiddenSum = { oldest: null, byAge: USE_AGES.map(none) };
    const step = slicer(pause);
    const count = async ({ rows }) => {
        const [row] = rows;
        const main = await sizeOf(row.localPath);
        if (!main) return;
        let bytes = main.size;
        for (const r of rows) for (const x of await extrasOf(r)) bytes += (await sizeOf(x))?.size ?? 0;
        const id = String(row.threadId);
        let cells = hiddenSum;
        // While it is not known which are hidden, none is named.
        if (hidden.known && !hidden.isHidden(id)) {
            const kinds = threads.get(id) ?? {};
            threads.set(id, kinds);
            cells = kinds[kindOf(row.type)] ??= { oldest: null, byAge: USE_AGES.map(none) };
        }
        const at = Number(row.timestamp) > 0 ? Number(row.timestamp) : null;
        if (at !== null) cells.oldest = Math.min(cells.oldest ?? at, at);
        limits.forEach((limit, i) => {
            if (limit === Infinity || (at !== null && at < limit)) add(cells.byAge[i], bytes);
        });
    };
    let batch = [];
    for await (const g of storedFiles(db, { pause, stopped })) {
        batch.push(g);
        if (batch.length < STATS_AT_ONCE) continue;
        await Promise.all(batch.map(count));
        batch = [];
        await step();
    }
    await Promise.all(batch.map(count));
    if (stopped()) return null;
    return { measuredAt: now, hidden: hiddenSum, threads: [...threads].map(([id, kinds]) => ({ id, kinds })) };
}

/** Two sums of the same shape as one. */
function merged(a, b) {
    return {
        oldest: a.oldest === null ? b.oldest : b.oldest === null ? a.oldest : Math.min(a.oldest, b.oldest),
        byAge: a.byAge.map((x, i) => ({ items: x.items + b.byAge[i].items, bytes: x.bytes + b.byAge[i].bytes })),
    };
}

/**
 * The media use, checks, clean-ups and ZIPs of one account, in the process that holds its database.
 *
 * @param {object} args
 * @param {string} args.ownId
 * @param {object} [args.db] - the db module's functions, on the open database
 * @param {object|null} [args.usageCache] - the daemon's usage figure, moved as files go
 * @param {string|null} [args.mediaRoot] - where media goes, when not under the account's folder
 * @param {(fn: () => Promise<any>) => Promise<any>} [args.exclusive] - runs a deletion apart from the quota's pass
 * @param {() => string|null} [args.configProblem] - why the account's config cannot be read now; nothing is deleted then
 * @param {() => {known: boolean, isHidden: (threadId: string) => boolean}} [args.hidden] - {@link hiddenViewOf}
 * @param {(line: string) => void} [args.log]
 * @param {() => number} [args.now]
 * @param {() => Promise<void>} [args.pause]
 * @param {(bytes: number) => {ok: boolean, freeBytes: number|null}} [args.room] - whether the disk has room for a ZIP
 * @param {number} [args.partBytes] - (tests)
 * @returns {{serve: (p: object) => object, resume: () => void, stop: () => void, idle: () => Promise<void>}} `serve`: one
 *   request (`action`: use, check, list, get, start, stop, zip, zip-drop); it answers at once and throws with a `code`;
 *   `resume`: go on with what the last process left, and keep the lists swept; `stop`: end that
 *   timer, and leave the work to the next process
 */
export function createMediaCleanup({
    ownId,
    db = cacheDb,
    usageCache = null,
    mediaRoot = null,
    exclusive = (fn) => fn(),
    configProblem = () => accountMCPConfig(ownId).problem,
    hidden = () => hiddenViewOf(ownId),
    log = () => {},
    now = Date.now,
    pause = stepPause,
    room = (bytes) => {
        // The account's quota is not asked: a full account is why somebody cleans up.
        const r = checkDiskRoom(ownId, { addedBytes: bytes, usedBytes: 0 });
        return { ok: r.reason !== "disk" && !(r.freeBytes < bytes && r.freeBytes !== null), freeBytes: r.freeBytes };
    },
    partBytes,
}) {
    const me = String(ownId);
    let live = null; // {id, what: "check"|"run"|"zip", cancelled, sums?, promise}
    /** The deletion that is over and only measures what is stored now: it holds up nothing new, but {@link idle} waits. */
    let tidying = null;
    let measuring = null;
    /** What the walks that only measure look at; {@link endWalks} ends those that run and those that wait. */
    let walks = { ended: false };
    const endWalks = () => {
        walks.ended = true;
        walks = { ended: false };
    };
    let sweeping = null;
    let timer = null;

    const save = (rec) => db.putMediaCleanup(rec);
    const known = (id) => {
        const rec = typeof id === "string" && ID.test(id) ? db.getMediaCleanup(id) : null;
        if (!rec) throw refuse("CLEANUP_NOT_FOUND", "no such media clean-up here");
        return rec;
    };
    const listGone = (rec) => rec.listGone || (rec.expiresAt <= now() && live?.id !== rec.id);

    // ---- what a caller sees

    /** What the list's outcomes come to for a run. */
    const runSums = (rec) => {
        const sums = live?.id === rec.id && live.sums ? live.sums : db.cleanupItemSums(rec.id);
        const r = { goal: none(), freed: none(), gone: none(), left: none(), why: {} };
        for (const s of sums) {
            if (rec.run.what === "again" && s.place === "lost") continue;
            add(r.goal, s.bytes, s.items);
            const to = s.outcome === "removed" ? r.freed : s.outcome === "gone" ? r.gone : r.left;
            add(to, s.bytes, s.items);
            if (to === r.left && s.outcome) r.why[s.outcome] = (r.why[s.outcome] ?? 0) + s.items;
        }
        return r;
    };

    const viewRun = (rec) => {
        if (!rec.run) return {};
        const s = rec.run.sums ?? runSums(rec);
        const why = { used: 0, changed: 0, expired: 0, foreign: 0, failed: 0, ...s.why };
        const { what, by, startedAt, endedAt } = rec.run;
        const run = { what, by, startedAt: iso(startedAt), endedAt: iso(endedAt), goal: s.goal, freed: s.freed };
        return { run: { ...run, left: s.left, leftWhy: why, gone: s.gone } };
    };

    const viewZip = (rec) => {
        if (!rec.zip) return {};
        const { state, what, code, goal, done, leftOut, parts, expiresAt } = rec.zip;
        const over = state === "ready" && expiresAt <= now() ? "expired" : revokedBy(rec) ? "revoked" : state;
        const shown = over === "ready" || over === "building" || over === "stopped" ? parts : [];
        return {
            zip: {
                state: over,
                what,
                ...(code ? { code } : {}),
                goal,
                done,
                leftOut,
                expiresAt: iso(expiresAt),
                parts: shown.map(({ n, bytes, items }) => ({
                    n,
                    name: `media-${rec.id.slice(0, 6)}-${n}.zip`,
                    bytes,
                    items,
                })),
            },
        };
    };

    /** What a check comes to by conversation; the ones that are hidden by now are one sum. */
    const viewConversations = (rec) => {
        const h = hidden();
        const shown = [];
        let sum = null;
        for (const c of rec.byConversation) {
            if (h.known && !h.isHidden(c.threadId)) {
                shown.push(c);
                continue;
            }
            sum ??= { free: none(), zalo: none(), zcloud: none(), lost: none() };
            for (const [k, into] of Object.entries(sum)) add(into, c[k].bytes, c[k].items);
        }
        return { byConversation: shown, hidden: sum };
    };

    const view = (rec, { brief = false } = {}) => ({
        id: rec.id,
        state: rec.state,
        ...(rec.code ? { code: rec.code, error: rec.error } : {}),
        createdAt: iso(rec.createdAt),
        expiresAt: iso(rec.expiresAt),
        scope: rec.scope,
        totals: rec.totals,
        ...(brief ? {} : viewConversations(rec)),
        ...viewRun(rec),
        ...viewZip(rec),
    });

    const savedUse = () => {
        try {
            return JSON.parse(db.getSyncState(USE_KEY) ?? "null");
        } catch {
            return null; // measured again
        }
    };

    const viewUse = () => {
        const h = hidden();
        const saved = savedUse();
        const state = measuring ? "measuring" : saved ? "ready" : "none";
        const out = { state, measuredAt: iso(saved?.measuredAt), ages: USE_AGES, hiddenKnown: h.known };
        const cell = (c) => ({ oldest: iso(c.oldest), byAge: c.byAge });
        let sum = saved?.hidden ?? { oldest: null, byAge: USE_AGES.map(none) };
        const shown = [];
        for (const t of saved?.threads ?? []) {
            // Hidden since it was measured: into the sum with it.
            if (h.known && !h.isHidden(t.id)) shown.push(t);
            else for (const c of Object.values(t.kinds)) sum = merged(sum, c);
        }
        const types = db.getThreadNamesOf(shown.map((t) => t.id));
        const conversations = shown.map((t) => ({
            threadId: t.id,
            type: types.get(t.id)?.type === "group" ? "group" : "dm",
            ...(t.id === me ? { me: true } : {}),
            kinds: Object.fromEntries(Object.entries(t.kinds).map(([k, c]) => [k, cell(c)])),
        }));
        return { ...out, conversations, hidden: sum.byAge[0].items || !h.known ? cell(sum) : null };
    };

    // ---- one at a time

    /** Run a check, a deletion or a ZIP in the background. `fail` puts an error into the record. */
    const begin = (rec, what, name, fn, fail) => {
        const mine = { id: rec.id, what, cancelled: false };
        live = mine;
        const run = async () => {
            try {
                await working(name, () => fn(mine));
            } catch (e) {
                // The process is ending: the record stays as it is, and the next one goes on.
                if (!cacheDb.isDbOpen()) return;
                log(`[storage] ${name} failed: ${e.code ?? e.message}`);
                // Its record is written, and may be at work again.
                if (mine.over) return;
                try {
                    fail(e);
                    save(rec);
                } catch {
                    /* the same database again */
                }
            }
        };
        mine.promise = (what === "run" ? exclusive(run) : run()).finally(() => {
            if (live === mine) live = null;
            if (tidying === mine.promise) tidying = null;
        });
    };
    const free = () => {
        if (live)
            throw refuse("CLEANUP_RUNNING", "a check, clean-up or ZIP runs for this account already", {
                runningId: live.id,
            });
    };

    const measure = (mine = walks) => {
        const stopped = () => mine.ended || !cacheDb.isDbOpen();
        if (stopped()) return;
        measuring ??= working("measuring the media use", () =>
            measureUse({ ownId: me, db, now: now(), hidden: hidden(), pause, stopped }),
        )
            .then((use) => use && db.setSyncState(USE_KEY, JSON.stringify(use)))
            .catch((e) => cacheDb.isDbOpen() && log(`[storage] measuring the media use failed: ${e.message}`))
            .finally(() => (measuring = null));
    };

    // ---- the check

    const check = (p) => {
        const c = checkChoice(p);
        if (c.error) throw refuse("INVALID", c.error);
        const id = p.id ?? newCleanupId();
        if (typeof id !== "string" || !ID.test(id)) throw refuse("INVALID", "id is 8 to 40 letters, digits, - or _");
        const { threads, except, kinds, olderThanDays } = c.value;
        const h = hidden();
        if (!h.known) throw hiddenUnknown();
        if (threads && [...threads].some((t) => h.isHidden(t)))
            throw refuse("HIDDEN_CHAT", "a hidden conversation is only taken when the setting shows hidden ones");
        free();
        if (db.getMediaCleanup(id)) throw refuse("INVALID", "this id is used already");
        const at = now();
        const before = olderThanDays ? at - olderThanDays * DAY_MS : null;
        const rec = {
            id,
            state: "checking",
            createdAt: at,
            expiresAt: at + LIST_KEEP_MS,
            scope: { conversations: threads ? threads.size : "all", kinds, olderThanDays, before: iso(before) },
            totals: null,
            byConversation: [],
        };
        save(rec);
        const chosen = (r) =>
            kinds.includes(kindOf(r.type)) &&
            (threads ? threads.has(String(r.threadId)) : !except.has(String(r.threadId))) &&
            (before === null || (Number(r.timestamp) > 0 && Number(r.timestamp) < before)) &&
            !h.isHidden(r.threadId);
        begin(
            rec,
            "check",
            "checking a media clean-up",
            (mine) => makeList(rec, chosen, mine),
            (e) => Object.assign(rec, { state: "failed", code: "FAILED", error: e.message }),
        );
        return view(rec);
    };

    async function makeList(rec, chosen, mine) {
        const stopped = () => mine.cancelled || !cacheDb.isDbOpen();
        const placeOf = placer(me, { db, now: rec.createdAt });
        const extrasOf = extrasFinder(me, pause);
        const inIndex = new Set(db.cloudItemPaths().map(pathKey));
        const step = slicer(pause);
        const t = { chosen: none(), free: none(), zalo: none(), zcloud: none(), lost: none(), kept: none() };
        const threads = new Map();
        let until = null;
        let noDate = 0;
        let n = 0;
        let batch = [];
        const flush = () => {
            if (batch.length) db.addCleanupItems(rec.id, batch);
            batch = [];
        };
        for await (const { rows, whole, all } of storedFiles(db, { pause, stopped })) {
            if (!rows.some(chosen)) continue;
            const [{ localPath: file }] = rows;
            const main = await sizeOf(file);
            if (!main) continue; // no file, nothing to free
            if (!whole || !rows.every(chosen) || inIndex.has(pathKey(file)) || anothersFile(file, me)) {
                add(t.chosen, main.size);
                add(t.kept, main.size);
                continue;
            }
            const extras = [];
            for (const r of rows)
                for (const x of await extrasOf(r)) {
                    const st = all.has(pathKey(x)) ? null : await sizeOf(x);
                    if (st) extras.push([x, st.size, st.mtimeMs]);
                }
            const bytes = extras.reduce((sum, x) => sum + x[1], main.size);
            const where = placeOf(
                rows.map((r) => r.msgId),
                { size: main.size, extras: extras.map((x) => x[0]) },
            );
            const threadId = String(rows[0].threadId);
            const by = threads.get(threadId) ?? { free: none(), zalo: none(), zcloud: none(), lost: none() };
            threads.set(threadId, by);
            for (const sum of [t.chosen, t.free, t[where.place], by.free, by[where.place]]) add(sum, bytes);
            if (where.until) until = Math.min(until ?? Infinity, where.until);
            else if (where.place === "zalo") noDate++;
            batch.push({
                n: ++n,
                threadId,
                place: where.place,
                bytes,
                item: {
                    file,
                    size: main.size,
                    mtime: main.mtimeMs,
                    msgs: rows.map((r) => [String(r.msgId), r.timestamp]),
                    threads: [...new Set(rows.map((r) => String(r.threadId)))],
                    extras,
                    hd: existsSync(hdCopyOf(file)),
                },
            });
            if (batch.length >= PAGE) flush();
            await step();
        }
        if (!cacheDb.isDbOpen() || mine.cancelled === LEAVE) return;
        flush();
        if (mine.cancelled) {
            Object.assign(rec, { state: "failed", code: "STOPPED", error: "the check was stopped" });
            save(rec);
            return;
        }
        const types = db.getThreadNamesOf([...threads.keys()]);
        const comparedAt = t.zcloud.items ? iso(Number(db.getSyncState("cloudIndexAt"))) : null;
        rec.totals = { ...t, zalo: { ...t.zalo, until: iso(until), noDate }, zcloud: { ...t.zcloud, comparedAt } };
        rec.byConversation = [...threads]
            .map(([threadId, by]) => ({
                threadId,
                type: types.get(threadId)?.type === "group" ? "group" : "dm",
                ...by,
            }))
            .sort((a, b) => b.free.bytes - a.free.bytes);
        rec.state = "checked";
        save(rec);
    }

    // ---- the deletion

    const usable = (rec) => {
        if (rec.state === "checking" || !rec.totals)
            throw refuse("CLEANUP_NOT_READY", "this choice was not checked to the end");
        // What runs, or was cut short while it ran, goes on whatever its age.
        if (rec.listGone || (listGone(rec) && rec.state !== "running" && rec.zip?.state !== "building"))
            throw refuse("CLEANUP_EXPIRED", "this check is too old: check the choice again");
    };

    const start = (p) => {
        const rec = known(p.id);
        const { what } = p;
        if (what !== "all" && what !== "again") throw refuse("INVALID", "what is all or again");
        const by = typeof p.by === "string" ? p.by.trim() : "";
        if (!by || by.length > 100) throw refuse("BY_REQUIRED", "by says who cleans up: 1 to 100 characters");
        if (rec.run && rec.run.what !== what)
            throw refuse("CLEANUP_STARTED", `this clean-up was started with what: ${rec.run.what}`);
        if (rec.state === "done" || (live?.id === rec.id && live.what === "run")) return view(rec);
        usable(rec);
        free();
        const { free: everything, lost } = rec.totals;
        if (everything.items - (what === "again" ? lost.items : 0) <= 0)
            throw refuse("NOTHING_CHOSEN", "there is nothing to delete in this choice");
        const problem = configProblem() ?? storageRulesProblem(me);
        if (problem) throw refuse("CONFIG_UNREADABLE", `${problem}: nothing was deleted`);
        if (!hidden().known) throw hiddenUnknown();
        rec.run = { what, by: rec.run?.by ?? by, startedAt: rec.run?.startedAt ?? now(), endedAt: null };
        rec.state = "running";
        save(rec);
        go(rec);
        return view(rec);
    };

    /** Delete what is left of a list. */
    const go = (rec) =>
        begin(
            rec,
            "run",
            "a media clean-up",
            (mine) => clean(rec, mine),
            (e) => {
                const code = e.code === "HIDDEN_UNKNOWN" ? e.code : "FAILED";
                Object.assign(rec, { state: "stopped", code, error: e.message });
            },
        );

    async function clean(rec, mine) {
        const problem = configProblem() ?? storageRulesProblem(me);
        if (problem) throw new Error(problem);
        const after = walks;
        delete rec.code;
        delete rec.error;
        const stopped = () => mine.cancelled || !cacheDb.isDbOpen();
        /** Which conversations are hidden, and where a file can be had again, as it is now. */
        let isHidden;
        let placeOf;
        const lookAgain = () => {
            const h = hidden();
            if (!h.known) throw hiddenUnknown();
            isHidden = h.isHidden;
            placeOf = placer(me, { db, now: now() });
        };
        lookAgain();
        // Read before the rows are counted: a message stored from here on is looked at again before each removal.
        const { last } = db.mediaPointersAfter();
        const { uses, all } = await sharedFiles(db, { pause, stopped });
        const inIndex = new Set(db.cloudItemPaths().map(pathKey));
        const undated = db.undatedMedia();
        const remover = createFileRemover({ ownId: me, db, last, all, undated, usageCache });
        const pointed = new Set(undated.map((r) => pathKey(r.localPath)));
        const extrasOf = extrasFinder(me, pause);
        // Without a daemon the saved figure would stay as it was before, even when this process is killed.
        if (!usageCache) dropSavedUsage(me);
        const step = slicer(pause);
        mine.sums = db.cleanupItemSums(rec.id);
        /** Move one entry's figures from its outcome before to the one it has now. */
        const moved = (entry, outcome) => {
            const find = (o) => {
                let s = mine.sums.find((x) => x.place === entry.place && x.outcome === o);
                if (!s) mine.sums.push((s = { place: entry.place, outcome: o, items: 0, bytes: 0 }));
                return s;
            };
            add(find(entry.outcome), -entry.bytes, -1);
            add(find(outcome), entry.bytes);
        };
        let freed = 0;

        const take = async (entry) => {
            const { file, size, mtime, msgs, threads, extras, hd } = entry.item;
            const rows = msgs.map(([msgId, timestamp]) => ({ msgId, timestamp, localPath: file }));
            const key = pathKey(file);
            const dated = rows.filter((r) => Number(r.timestamp) > 0).length;
            if (threads.some(isHidden)) return "changed";
            // Its whole folder is away, as with a volume that is not mounted: that is no file somebody deleted.
            if (!existsSync(dirname(file))) return "failed";
            // Another message with a date uses it by now; the remover knows those without one and those stored since.
            if ((uses.get(key) ?? (all.has(key) ? 1 : 0)) > dated || inIndex.has(key)) return "used";
            // One the check found somewhere else goes only while it is there: nobody was told it would be lost.
            if (entry.place !== "lost") {
                const ids = rows.map((r) => r.msgId);
                if (placeOf(ids, { size, extras: extras.map((x) => x[0]) }).place === "lost") return "expired";
            }
            const listed = new Map(extras.map(([x, xsize, xmtime]) => [x, { size: xsize, mtime: xmtime }]));
            const found = [];
            let away = false;
            for (const r of rows)
                for (const x of await extrasOf(r)) if (!all.has(pathKey(x)) && !pointed.has(pathKey(x))) found.push(x);
            const r = remover.remove(file, rows, [...listed.keys()], {
                clear: (row) => db.clearCleanedPointer({ ...row, localPath: file, at: now(), by: rec.run.by }),
                same: (st) => {
                    if (st === null) {
                        // It went, and its pointer did not: a run that was cut short. Not so when its folder went.
                        away = !existsSync(dirname(file));
                        return !away;
                    }
                    if (st.size !== size || st.mtimeMs !== mtime) return false;
                    if (found.some((x) => !listed.has(x))) return false;
                    if (!hd && existsSync(hdCopyOf(file))) return false;
                    return [...listed].every(([x, was]) => {
                        const xst = lstatSync(x, { throwIfNoEntry: false });
                        return !xst || (xst.size === was.size && xst.mtimeMs === was.mtime);
                    });
                },
                settle: (gone) => db.settleCleanupItem(rec.id, entry.n, gone === "removed" ? "removed" : "gone"),
            });
            freed += r.bytes;
            if (away) return "failed";
            if (r.outcome === "missing") return "gone";
            // Nothing points at it and it is not there: somebody else removed it since the check.
            if (r.outcome === "changed" && !existsSync(file)) return "gone";
            return r.outcome;
        };

        let upTo = 0;
        walk: for (;;) {
            const page = stopped() ? [] : db.cleanupItems(rec.id, { after: upTo, limit: PAGE });
            if (!page.length) break;
            upTo = page[page.length - 1].n;
            lookAgain();
            for (const entry of page) {
                if (stopped()) break walk;
                if (entry.outcome === "removed" || entry.outcome === "gone") continue;
                if (rec.run.what === "again" && entry.place === "lost") continue;
                const outcome = await take(entry);
                if (!cacheDb.isDbOpen()) return;
                if (outcome !== "removed") db.settleCleanupItem(rec.id, entry.n, outcome);
                moved(entry, outcome);
                await step();
            }
            await pause();
        }
        if (!cacheDb.isDbOpen() || mine.cancelled === LEAVE) return;
        const sums = runSums(rec);
        Object.assign(rec.run, { endedAt: now(), sums });
        rec.state = mine.cancelled && sums.left.items ? "stopped" : sums.left.items ? "partial" : "done";
        save(rec);
        // From here on it only measures, which takes a while in a large store: a start that comes now is not lost in it.
        mine.over = true;
        tidying = mine.promise;
        if (live === mine) live = null;
        log(
            `[storage] media clean-up ${rec.id} ${rec.state}: ${sums.freed.items} item(s), ` +
                `${Math.round(sums.freed.bytes / 1024)} KiB; ${sums.left.items} left`,
        );
        db.checkpointDb("PASSIVE");
        // A walk that began before files went would put the old figure back: let it end, then measure again.
        await usageCache?.settled().catch(() => {});
        await usageCache?.refresh().catch(() => {});
        let usage = null;
        const stopWalk = () => after.ended;
        if (!usageCache && !stopWalk()) {
            usage = await measureUsageAsync(me, { mediaRoot, dbBytes: db.dbUsedBytes(), stopped: stopWalk });
            // Ended early: the saved figure was dropped, and whoever needs it measures.
            if (stopWalk()) usage = null;
        }
        recordMediaPurge(me, { freedBytes: freed, now: now(), usage });
        // One that began before the files went is out of date.
        void Promise.resolve(measuring).then(() => measure(after));
    }

    // ---- the ZIP

    /** Whether a conversation that is hidden by now is in a ZIP that is there. */
    function revokedBy(rec) {
        if (!rec.zip || rec.zip.state === "revoked") return false;
        const list = rec.byConversation ?? db.getMediaCleanup(rec.id)?.byConversation ?? [];
        if (!list.length) return false;
        const { known: knows, isHidden } = hidden();
        return !knows || list.some((c) => isHidden(c.threadId));
    }

    const dropZip = (rec) => {
        rmSync(zipDir(me, rec.id), { recursive: true, force: true });
        if (rec.zip) rec.zip.parts = [];
    };

    /** End a ZIP that is not finished: nothing of it stays on the disk, and the next one begins anew. */
    const quitZip = (rec, state, code = null) => {
        Object.assign(rec.zip, { state, code, done: none(), next: 0, leftOut: 0, parts: [] });
        try {
            dropZip(rec);
        } catch (e) {
            log(`[storage] the files of an unfinished ZIP stay until the next sweep: ${e.code ?? e.message}`);
        }
    };

    const zip = (p) => {
        const rec = known(p.id);
        const { what } = p;
        if (what !== "all" && what !== "lost") throw refuse("INVALID", "what is all or lost");
        if (live?.id === rec.id && live.what === "zip" && rec.zip?.what === what) return view(rec);
        usable(rec);
        if (rec.state === "done") throw refuse("NOTHING_CHOSEN", "the files of this choice were deleted");
        const there = rec.zip?.what === what && !revokedBy(rec) ? rec.zip : null;
        if (there?.state === "ready" && there.expiresAt > now()) return view(rec);
        free();
        const h = hidden();
        if (!h.known) throw hiddenUnknown();
        if (rec.byConversation.some((c) => h.isHidden(c.threadId)))
            throw refuse("HIDDEN_CHAT", "a conversation of this choice was hidden meanwhile: check the choice again");
        const goal = what === "lost" ? rec.totals.lost : rec.totals.free;
        if (!goal.items) throw refuse("NOTHING_CHOSEN", "there is nothing to pack in this choice");
        const goesOn = there?.state === "building";
        const left = goal.bytes - (goesOn ? there.done.bytes : 0);
        const r = room(left + goal.items * 600);
        if (!r.ok)
            throw refuse("NO_ROOM", "the machine has too little free space for this ZIP: nothing was written", {
                neededBytes: left,
                freeBytes: r.freeBytes,
            });
        if (!goesOn) {
            dropZip(rec);
            rec.zip = {
                what,
                goal: { items: goal.items, bytes: goal.bytes },
                done: none(),
                next: 0,
                leftOut: 0,
                parts: [],
            };
        }
        Object.assign(rec.zip, { state: "building", code: null, expiresAt: null });
        rec.expiresAt = Math.max(rec.expiresAt, now() + ZIP_KEEP_MS);
        save(rec);
        pack(rec);
        return view(rec);
    };

    const pack = (rec) =>
        begin(
            rec,
            "zip",
            "packing stored media",
            (mine) => build(rec, mine),
            (e) => quitZip(rec, "failed", e.code === "ENOSPC" ? "NO_ROOM" : (e.code ?? "FAILED")),
        );

    async function build(rec, mine) {
        const z = rec.zip;
        const stopped = () => mine.cancelled || !cacheDb.isDbOpen();
        const dir = zipDir(me, rec.id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (z.parts.some((x) => !existsSync(zipPartFile(me, rec.id, x.n))))
            Object.assign(z, { done: none(), next: 0, leftOut: 0, parts: [] });
        // What a run that was cut short left besides its finished parts.
        const whole = new Set(z.parts.map((x) => `${x.n}.zip`));
        for (const f of readdirSync(dir)) if (!whole.has(f)) rmSync(join(dir, f), { force: true });
        const scope = scopeOfDir(getAccountDir(me));
        const folders = foldersOf(rec);
        let part = null;
        let inPart = none();
        let left = 0;
        let reached = z.next;
        const finish = async () => {
            if (!part) return;
            if (!part.files()) {
                // Nothing of it could be read.
                await part.close();
                part = null;
                return;
            }
            const n = z.parts.length + 1;
            const bytes = await part.finish();
            part = null;
            if (!cacheDb.isDbOpen()) return;
            z.parts.push({ n, bytes, items: inPart.items });
            add(z.done, inPart.bytes, inPart.items);
            z.leftOut += left;
            z.next = reached;
            [inPart, left] = [none(), 0];
            save(rec);
        };
        try {
            let after = z.next;
            for (;;) {
                const page = stopped() ? [] : db.cleanupItems(rec.id, { after, limit: PAGE });
                if (!page.length) break;
                for (const entry of page) {
                    if (stopped()) break;
                    after = entry.n;
                    if (z.what === "lost" && entry.place !== "lost") continue;
                    const files = filesOf(entry, folders.get(entry.threadId));
                    if (files.length && part && !part.fits(files)) await finish();
                    if (files.length && !part) {
                        const rest = z.goal.bytes - z.done.bytes;
                        const r = room(Math.min(rest, partBytes ?? rest));
                        if (!r.ok) throw Object.assign(new Error("too little free space"), { code: "NO_ROOM" });
                        part = await createZipPart(zipPartFile(me, rec.id, z.parts.length + 1), partBytes);
                    }
                    let packed = files.length > 0;
                    for (const f of files) {
                        try {
                            // One kept from before files were sealed stays as it is: sealing it would change it.
                            const plain = mediaFileState(f.path) === "plaintext";
                            await part.add(f, plain ? createReadStream(f.path) : openMedia(f.path, scope).stream());
                        } catch (e) {
                            if (e.code === "ENOSPC") throw e;
                            packed = false;
                        }
                        if (stopped()) break;
                    }
                    if (stopped()) break;
                    if (packed) add(inPart, entry.bytes);
                    else left++;
                    reached = entry.n;
                }
            }
            if (!cacheDb.isDbOpen() || mine.cancelled === LEAVE) return;
            if (!mine.cancelled) {
                await finish();
                z.leftOut += left;
                z.state = "ready";
                z.expiresAt = now() + ZIP_KEEP_MS;
                rec.expiresAt = Math.max(rec.expiresAt, z.expiresAt);
                save(rec);
                return;
            }
        } finally {
            await part?.close();
        }
        quitZip(rec, "stopped");
        save(rec);
    }

    /** A folder name for each conversation of a list: its name, with the end of its id where two are the same. */
    function foldersOf(rec) {
        const names = db.getThreadNamesOf(rec.byConversation.map((c) => c.threadId));
        const wanted = new Map(
            rec.byConversation.map((c) => [c.threadId, sanitize(names.get(c.threadId)?.name ?? c.threadId)]),
        );
        const seen = new Map();
        for (const n of wanted.values()) seen.set(n.toLowerCase(), (seen.get(n.toLowerCase()) ?? 0) + 1);
        for (const [id, n] of wanted)
            if (seen.get(n.toLowerCase()) > 1) wanted.set(id, `${n} (${sanitize(id.slice(-6))})`);
        return wanted;
    }

    /** The files of a list entry that are there, as they go into the ZIP. */
    function filesOf(entry, folder) {
        const { file, msgs, extras } = entry.item;
        const [[, at]] = msgs;
        const out = [];
        for (const path of [file, ...extras.map((x) => x[0])]) {
            try {
                // An HD copy has no ending of its own; it is a JPEG XL, or a JPEG where Zalo has no other.
                const name = isHdCopy(path)
                    ? basename(path).replace(/(\.[^.]*)?\.hd$/, "_HD") + hdEnding(path)
                    : basename(path);
                const f = { path, at: Number(at) || 0, size: mediaPlainSize(path) };
                f.name = `${folder}/${name}`;
                if (f.size !== null) out.push(f);
            } catch {
                /* deleted since the check */
            }
        }
        return out.some((f) => f.path === file) ? out : [];
    }

    // ---- keeping it small

    /** Delete ZIPs that are over, lists that are too old, and results nobody needs any more. */
    const sweep = () =>
        (sweeping ??= (async () => {
            let kept = 0;
            for (const { id } of db.listMediaCleanups()) {
                // Read at its turn: it may have been run since the list was.
                const rec = live?.id === id ? null : db.getMediaCleanup(id);
                if (!rec) continue;
                const revoked = ["ready", "building"].includes(rec.zip?.state) && revokedBy(rec);
                if (revoked || (rec.zip?.state === "ready" && rec.zip.expiresAt <= now())) {
                    dropZip(rec);
                    rec.zip.state = revoked ? "revoked" : "expired";
                    save(rec);
                }
                const old = ++kept > KEEP || now() - rec.createdAt > KEEP_MS;
                if ((old || listGone(rec) || rec.state === "failed") && !rec.listGone) {
                    // An unfinished ZIP goes with its list.
                    if (rec.zip && rec.zip.state !== "ready") dropZip(rec);
                    if (rec.run && !rec.run.sums) rec.run.sums = runSums(rec);
                    rec.listGone = true;
                    save(rec);
                    while (db.dropCleanupItems(rec.id, PAGE)) await pause();
                }
                if (old) {
                    dropZip(rec);
                    db.dropMediaCleanup(rec.id);
                }
                await pause();
            }
            sweepZips(me, { now: now(), except: live?.id });
        })()
            .catch((e) => cacheDb.isDbOpen() && log(`[storage] sweeping media clean-ups failed: ${e.message}`))
            .finally(() => (sweeping = null)));

    const actions = {
        use(p) {
            if (p.measure === true) measure();
            return { use: viewUse() };
        },
        check: (p) => ({ cleanup: check(p) }),
        list: () => ({ cleanups: db.listMediaCleanups().map((rec) => view(rec, { brief: true })) }),
        get: (p) => ({ cleanup: view(known(p.id)) }),
        start: (p) => ({ cleanup: start(p) }),
        zip: (p) => ({ cleanup: zip(p) }),
        stop(p) {
            const rec = known(p.id);
            // Without a daemon this process has nothing else to do: it ends, and measures nothing more.
            if (!usageCache) endWalks();
            if (live?.id === rec.id) {
                live.cancelled = true;
                return { cleanup: view(rec) };
            }
            // What a process that is gone left at work: it ends here, and nothing goes on with it.
            const zipping = rec.zip?.state === "building";
            if (rec.state === "running") {
                const sums = runSums(rec);
                Object.assign(rec.run, { endedAt: now(), sums });
                rec.state = sums.left.items ? "stopped" : "done";
            } else if (rec.state === "checking") {
                Object.assign(rec, { state: "failed", code: "STOPPED", error: "the check was stopped" });
            } else if (!zipping) return { cleanup: view(rec) };
            if (zipping) quitZip(rec, "stopped");
            save(rec);
            return { cleanup: view(rec) };
        },
        "zip-drop"(p) {
            const rec = known(p.id);
            if (live?.id === rec.id) free();
            if (!rec.zip) throw refuse("ZIP_NOT_FOUND", "this clean-up has no ZIP");
            dropZip(rec);
            delete rec.zip;
            save(rec);
            return { cleanup: view(rec) };
        },
    };

    /** A check that a process left unfinished cannot go on: its files were not all read. */
    const settle = () => {
        const cut = { state: "failed", code: "INTERRUPTED", error: "the check was cut short" };
        for (const { id, state } of db.listMediaCleanups())
            if (state === "checking" && live?.id !== id) save({ ...db.getMediaCleanup(id), ...cut });
    };

    return {
        settle,
        serve(p = {}) {
            const fn = Object.hasOwn(actions, p.action ?? "") ? actions[p.action] : null;
            if (!fn) throw refuse("INVALID", `action is one of: ${Object.keys(actions).join(", ")}`);
            return fn(p);
        },
        resume() {
            settle();
            for (const { id, state, zip: left } of db.listMediaCleanups()) {
                if (live) break;
                if (state !== "running" && left?.state !== "building") continue;
                const rec = db.getMediaCleanup(id);
                if (state === "running") go(rec);
                else if (!revokedBy(rec)) pack(rec);
            }
            // The last deletion ended before the use was measured again (a process that had to go).
            const ended = Math.max(0, ...db.listMediaCleanups().map((r) => r.run?.endedAt ?? 0));
            const { measuredAt } = savedUse() ?? {};
            if (!live && measuredAt && measuredAt < ended) measure();
            void sweep();
            timer = setInterval(() => void sweep(), SWEEP_EVERY_MS);
            timer.unref?.();
        },
        stop() {
            clearInterval(timer);
            endWalks();
            if (live) live.cancelled = LEAVE;
        },
        async idle() {
            while (live || tidying || measuring || sweeping) await (live?.promise ?? tidying ?? measuring ?? sweeping);
        },
    };
}

/** The ending an HD copy gets in a ZIP, by its first bytes as its header tells them. */
function hdEnding(file) {
    try {
        return readMediaHeader(file).meta.mime === "image/jpeg" ? ".jpg" : ".jxl";
    } catch {
        return ".jxl";
    }
}

/**
 * One request of a media clean-up, in the daemon that has the account's database, else here under the account's
 * `daemon.lock` (what only reads needs no lock). Here a started check, deletion or ZIP is waited for.
 *
 * @param {string} ownId
 * @param {object} params - `action` and its fields ({@link createMediaCleanup})
 * @param {object} o
 * @param {(params: object) => Promise<object|null>} o.call - reaches the daemon; null when none runs
 * @param {string|null} [o.mediaRoot] - where media goes, when not under the account's folder
 * @param {(answer: object) => void} [o.said] - told the first answer, before the work is waited for
 * @param {AbortSignal} [o.signal] - ends the work after the file it is at; with the reason `leave` the next process goes
 *   on with it
 * @returns {Promise<object>} the answer
 * @throws {Error} with a `code`
 */
export async function mediaCleanupHere(ownId, params, { call, mediaRoot, said = () => {}, signal }) {
    const r = await call(params);
    if (r) {
        if (r.ok) return r;
        if (r.tooOld) throw refuse("DAEMON_TOO_OLD", r.error);
        const { ok, error, code, ...details } = r;
        throw Object.assign(new Error(error || "the daemon did not answer"), { code: code ?? "FAILED", details, ok });
    }
    const dir = getAccountDir(String(ownId));
    const file = getAccountDbPath(String(ownId));
    if (!existsSync(file))
        throw refuse("NO_DATA", "there is no message database for this account here", { status: 404 });
    if (signal?.aborted) throw refuse("INTERRUPTED", "ended before it began", { status: 503 });
    const reads = READS.includes(params.action) && params.measure !== true;
    if (!reads && !acquireLock(dir))
        throw refuse("ACCOUNT_BUSY", "another process works on this account's data", { status: 503 });
    try {
        cacheDb.initDb(file);
        const cleanup = createMediaCleanup({ ownId, mediaRoot });
        if (reads) return cleanup.serve(params);
        cleanup.settle();
        const answer = cleanup.serve(params);
        said(answer);
        const id = answer.cleanup?.id;
        const stop = () => (signal.reason === LEAVE || !id ? cleanup.stop() : cleanup.serve({ action: "stop", id }));
        signal?.addEventListener("abort", stop, { once: true });
        await cleanup.idle();
        signal?.removeEventListener("abort", stop);
        cacheDb.checkpointDb();
        return cleanup.serve(id ? { action: "get", id } : { action: "use" });
    } finally {
        cacheDb.closeDb();
        if (!reads) releaseLock(dir);
    }
}
