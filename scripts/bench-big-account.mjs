#!/usr/bin/env node
/**
 * Dev tool (not shipped): what the conversation list, one page of messages and a search by name cost on an INVENTED big
 * account, against a stand-in Zalo that answers every request after --latency ms.
 *
 *     node scripts/bench-big-account.mjs [--conversations 3000] [--messages 1000000] [--aliases 3000]
 *         [--latency 200] [--runs 7] [--json] [--check]
 *
 * It builds an encrypted account database in a throwaway home (the real schema, triggers and keys of src/core/db.js),
 * registers the MCP tools on it and times the calls a chat client makes. Reported per call: the first one after the
 * database was opened again, the median and the slowest of --runs, and how many requests went to the stand-in Zalo.
 * `parts` times the store's own reads apart, so an improvement goes where the time is. --check exits 1 when a call
 * misses its aim or asks Zalo anything. Every id, name and text is made up; everything it wrote is removed.
 */
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

const { values } = parseArgs({
    options: {
        conversations: { type: "string", default: "3000" },
        messages: { type: "string", default: "1000000" },
        aliases: { type: "string", default: "3000" },
        latency: { type: "string", default: "200" },
        runs: { type: "string", default: "7" },
        json: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
    },
});
const N = {
    conversations: Number(values.conversations),
    messages: Number(values.messages),
    aliases: Number(values.aliases),
    latency: Number(values.latency),
    runs: Math.max(1, Number(values.runs)),
};
/** What a call may take (ms). */
const AIMS = { list: 300, history: 150 };

// The offline tests' throwaway home: imported before any src/ module, removed at exit.
const { SANDBOX_CONFIG_DIR, cleanupSandbox } = await import("../tests/helpers/sandbox.js");
let open = null;
/** Close the database, so its file can be removed. */
const done = () => {
    if (open?.open) open.close();
    cleanupSandbox();
};
process.on("exit", done);

const db = await import("../src/core/db.js");
const { registerTools } = await import("../src/mcp/mcp-tools.js");
const { MessageBuffer } = await import("../src/mcp/message-buffer.js");
const { ThreadNameCache } = await import("../src/mcp/thread-name-cache.js");
const { recentConversations } = await import("../src/core/recent-conversations.js");
const { conversationDetails, listMarks } = await import("../src/core/conversation-list.js");
const { startDaemonAliases } = await import("../src/core/contact-names.js");

/** Open the database anew: the next read finds nothing in the connection's own page cache. */
const reopen = () => {
    if (open?.open) open.close();
    open = db.initDb(dbFile);
};
const id = (kind, n) => String(BigInt(kind) * 10n ** 17n + BigInt(n));
const OWN = id(91, 1);
const START = Date.UTC(2025, 0, 1);
const STEP_MS = 30_000;
/** A repeatable random number in [0, 1). */
let seed = 42;
const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
};

const groups = Math.floor(N.conversations / 3);
const threads = Array.from({ length: N.conversations }, (_, i) => {
    const group = i % 3 === 0;
    return { n: i, group, id: group ? id(92, i) : id(93, i), last: null };
});
const people = threads.filter((t) => !t.group).map((t) => t.id);
const members = Array.from({ length: 5000 }, (_, i) => id(94, i));

/** Messages fall on conversations as in life: a few busy groups hold most of them, every conversation has some. */
const weights = [];
let sum = 0;
for (const t of threads) weights.push((sum += (t.group ? 3 : 1) / (1 + ((t.n * 7919) % N.conversations)) ** 0.8));
const pickThread = () => {
    const x = rand() * sum;
    let lo = 0;
    let hi = weights.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (weights[mid] < x) lo = mid + 1;
        else hi = mid;
    }
    return threads[lo];
};

const accountDir = join(SANDBOX_CONFIG_DIR, "accounts", OWN);
mkdirSync(accountDir, { recursive: true });
const dbFile = join(accountDir, "zalo.db");

function fill() {
    const handle = db.initDb(dbFile);
    handle.pragma("synchronous = OFF");
    const insert = handle.prepare(
        "INSERT INTO messages (msgId, threadId, senderId, senderName, text, timestamp, type, raw_data) VALUES (?, ?, ?, ?, ?, ?, 'text', ?)",
    );
    const words = "xin chào anh chị em gửi báo giá đơn hàng hôm nay nhé cảm ơn nhiều ạ ".repeat(4);
    const add = handle.transaction((from, to) => {
        for (let i = from; i < to; i++) {
            // The first messages go round, so no conversation is empty.
            const t = i < threads.length ? threads[i] : pickThread();
            const own = rand() < 0.2;
            const sender = own ? OWN : t.group ? members[(t.n * 13 + Math.floor(rand() * 60)) % members.length] : t.id;
            const msgId = String(7_000_000_000_000 + i);
            const text = words.slice(0, 20 + Math.floor(rand() * 180));
            const at = START + i * STEP_MS;
            const tag = t.group && rand() < 0.05 ? (rand() < 0.02 ? "-1" : members[Math.floor(rand() * 5000)]) : null;
            const raw = {
                src: "listen",
                cliMsgId: String(at),
                uidFrom: sender,
                idTo: t.id,
                notify: "1",
                ttl: 0,
                status: 1,
                paramsExt: { countUnread: 1, containType: 0, platformType: 1 },
                propertyExt: { color: 0, size: 0, type: 0, subType: 0, ext: "{}" },
                ...(tag && { mentions: [{ uid: tag, pos: 0, len: 5, type: tag === "-1" ? 1 : 0 }] }),
            };
            insert.run(
                msgId,
                t.id,
                sender,
                own ? "Toi" : `Ten Zalo ${sender.slice(-5)}`,
                text,
                at,
                JSON.stringify(raw),
            );
            t.last = { msgId, at };
        }
    });
    for (let i = 0; i < N.messages; i += 5000) add(i, Math.min(N.messages, i + 5000));
    handle.transaction(() => {
        for (const t of threads) {
            db.upsertThread({
                threadId: t.id,
                type: t.group ? "group" : "dm",
                name: t.group ? `Nhom ${t.n}` : `Ten Zalo ${t.id.slice(-5)}`,
                lastUpdate: t.last.at,
            });
            // How far the owner read: most to the end, some a while ago, some busy ones never opened again, and some
            // up to a message that is not cached.
            const kind = (t.n * 31) % 20;
            const at =
                kind < 12
                    ? t.last.msgId
                    : kind < 17
                      ? String(Number(t.last.msgId) - Math.floor(N.messages * 0.02))
                      : kind < 19
                        ? String(7_000_000_000_000 + Math.floor(N.messages * 0.3))
                        : null;
            if (at) db.recordReadWatermark({ threadId: t.id, msgId: at, ts: t.last.at });
        }
    })();
    handle.pragma("wal_checkpoint(TRUNCATE)");
    handle.close();
}

const asked = {};
const wait = () => new Promise((r) => setTimeout(r, N.latency));
const answer = async (name, value) => {
    asked[name] = (asked[name] ?? 0) + 1;
    await wait();
    return value;
};
const profile = (u) => ({ userId: u, zaloName: `Ten Zalo ${u.slice(-5)}`, displayName: `Ten Zalo ${u.slice(-5)}` });
const aliases = [...people, ...members].slice(0, N.aliases).map((u, i) => ({ userId: u, alias: `Biet danh ${i}` }));
const api = {
    getOwnId: () => OWN,
    getContext: () => ({ loginInfo: { send2me_id: id(95, 1) } }),
    getAliasList: (count, page) => answer("getAliasList", { items: aliases.slice((page - 1) * count, page * count) }),
    getUserInfo: (ids) =>
        answer("getUserInfo", { changed_profiles: Object.fromEntries(ids.map((u) => [u, profile(u)])) }),
    getAllFriends: () => answer("getAllFriends", people.slice(0, Math.floor(people.length * 0.7)).map(profile)),
    getAllGroups: () =>
        answer("getAllGroups", {
            gridVerMap: Object.fromEntries(threads.filter((t) => t.group).map((t) => [t.id, "1"])),
        }),
    getGroupInfo: (ids) =>
        answer("getGroupInfo", {
            gridInfoMap: Object.fromEntries(ids.map((g) => [g, { name: `Nhom ${g.slice(-5)}`, totalMember: 60 }])),
        }),
};
const requests = () => Object.values(asked).reduce((a, b) => a + b, 0);

const round = (x) => Math.round(x * 100) / 100;
const time = async (fn) => {
    const t0 = performance.now();
    const value = await fn();
    return { ms: performance.now() - t0, value };
};
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

const say = (line) => values.json || console.log(line);
const built = await time(fill);
say(`built in ${Math.round(built.ms / 1000)} s, ${Math.round(statSync(dbFile).size / 2 ** 20)} MB`);

const quiet = console.error;
console.error = () => {};
const opened = await time(reopen);
const daemon = startDaemonAliases({ getApi: () => api });
const names = new ThreadNameCache();
const started = await time(() => names.init(api, { ownId: OWN }));
const handlers = new Map();
registerTools(
    { registerTool: (name, _meta, handler) => handlers.set(name, handler) },
    api,
    new MessageBuffer(),
    {},
    {},
    names,
    accountDir,
);
// What the start itself still does in the background (titles) is not part of a call.
await new Promise((r) => setTimeout(r, 1500));

const weightOf = (t) => weights[t.n] - (t.n ? weights[t.n - 1] : 0);
const busiest = (group) =>
    threads.filter((t) => t.group === group).reduce((a, b) => (weightOf(b) > weightOf(a) ? b : a));
const call = async (name, args) => {
    const reply = await handlers.get(name)(args, {});
    if (reply.isError) throw new Error(`${name}: ${reply.content[0].text}`);
    return JSON.parse(reply.content[0].text);
};
const bigGroup = busiest(true);
const bigDm = busiest(false);
const calls = {
    "list 200": { aim: AIMS.list, run: () => call("zalo_list_conversations", { type: "all", limit: 200 }) },
    "list 200 + state": {
        aim: AIMS.list,
        run: () => call("zalo_list_conversations", { type: "all", limit: 200, include: ["state"] }),
    },
    "history 40, group": {
        aim: AIMS.history,
        run: () => call("zalo_get_history", { threadId: bigGroup.id, threadType: "group", limit: 40, details: true }),
    },
    "history 40, 1-1": {
        aim: AIMS.history,
        run: () => call("zalo_get_history", { threadId: bigDm.id, threadType: "dm", limit: 40, details: true }),
    },
    "search by name": { aim: null, run: () => call("zalo_search_threads", { query: "biet danh 12", type: "all" }) },
};

const results = {};
let missed = false;
for (const [label, { aim, run }] of Object.entries(calls)) {
    reopen();
    const before = requests();
    const first = await time(run);
    const rows = first.value.conversations ?? first.value.messages ?? first.value.threads ?? first.value.results ?? [];
    if (!rows.length) throw new Error(`${label}: nothing came back`);
    const ms = [];
    for (let i = 0; i < N.runs; i++) ms.push((await time(run)).ms);
    const perCall = (requests() - before) / (N.runs + 1);
    results[label] = {
        rows: rows.length,
        first: round(first.ms),
        median: round(median(ms)),
        slowest: round(Math.max(...ms)),
        requestsPerCall: round(perCall),
        aim,
    };
    if (aim !== null && (median(ms) > aim || perCall > 0)) missed = true;
}

/** The store's own share of a list, one read at a time, on a connection just opened. */
reopen();
const parts = {};
const part = async (name, fn) => {
    const { ms: first, value } = await time(fn);
    const again = [];
    for (let i = 0; i < N.runs; i++) again.push((await time(fn)).ms);
    parts[name] = { first: round(first), median: round(median(again)) };
    return value;
};
const listed = await part("which conversations", () => recentConversations(200, "all"));
const ids = listed.map((t) => String(t.threadId));
const reads = await part("read states and unread counts", () => db.getReadStates(ids, OWN));
await part("newest message of each", () => {
    for (const t of ids) db.newestMessages(t).next();
});
await part("previews and mentions", () => {
    for (const t of listed) conversationDetails(t, { ownId: OWN, read: reads.get(String(t.threadId)) });
});
await part("marks (mentions again)", () => {
    for (const t of listed) listMarks(t, { ownId: OWN, read: reads.get(String(t.threadId)) });
});
daemon.stop();

/** What the two unread indexes cost: the first open of a database that has none, and a message stored with and without. */
const INDEXES = ["idx_messages_unread", "idx_messages_mentions"];
const store = (from) => {
    for (let i = from; i < from + 2000; i++) {
        const t = threads[i % threads.length];
        db.insertMessage({
            msgId: String(8_000_000_000_000 + i),
            threadId: t.id,
            senderId: t.id,
            senderName: "Ten Zalo",
            text: "xin chao",
            timestamp: START + (N.messages + i) * STEP_MS,
            type: "text",
            raw_data: { src: "listen", cliMsgId: String(i) },
        });
    }
};
const cost = { "store a message, with the indexes": round((await time(() => store(0))).ms / 2000) };
for (const name of INDEXES) open.exec(`DROP INDEX ${name}`);
cost["store a message, without"] = round((await time(() => store(2000))).ms / 2000);
cost["first open of an older database"] = round((await time(reopen)).ms);
console.error = quiet;

const unread = [...reads.values()].map((r) => r.unreadAfter ?? 0);
const out = {
    node: process.version,
    account: { ...N, groups, unreadInList: unread.reduce((a, b) => a + b, 0), mostUnread: Math.max(...unread) },
    buildSeconds: Math.round(built.ms / 1000),
    openMs: round(opened.ms),
    startMs: round(started.ms),
    calls: results,
    parts,
    cost,
};
if (values.json) console.log(JSON.stringify(out, null, 2));
else {
    console.log(JSON.stringify(out.account));
    console.log(`open ${out.openMs} ms, names read at start ${out.startMs} ms`);
    console.table(results);
    console.table(parts);
    console.table(cost);
}
process.exit(values.check && missed ? 1 : 0);
