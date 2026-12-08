/**
 * The restore's bulk database work hands the event loop back (src/core/sync-v2/slices.js). On a large account (1,305
 * conversations, 601 of them non-friends) a full sync wrote one title per friend and group, and later one per resolved
 * conversation, each in its own transaction: on a shared disk that held the loop for 8 s and then about 30 s, the
 * leased daemon's guard judged its lease by a deadline its starved timer had not refreshed, and the daemon stopped
 * itself mid-sync.
 *
 * Each case runs one of those writers on a synthetic large input, under a 1 ms timer that reads how many rows the
 * connection has written (tests/helpers/loop-watch.js `watchProgress`). It goes red when the writer runs as one
 * synchronous stretch again: then the timer never sees it part of the way along, and its one step is every row. That
 * is a matter of order, not time, so a slow CI runner cannot turn it red; only the ceiling on the longest hold is
 * wall-clock, and it is scaled for a CI runner (`TIME_SCALE`). Before, the check was "no stretch held the loop for a
 * third of the run", which one GC pause or runner hiccup of 200-300 ms in a run under a second broke.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    fillOpaqueSender,
    getRecentThreads,
    initDb,
    insertMessage,
    runInTransaction,
    upsertThread,
} from "../../src/core/db.js";
import { SyncV2 } from "../../src/core/sync-v2/index.js";
import { createSenderResolver } from "../../src/core/sync-v2/senders.js";
import { fillDeferredNames, queueDeferredNames } from "../../src/core/sync-v2/deferred-names.js";
import { eachInTransactions } from "../../src/core/sync-v2/slices.js";
import { assertHandedBack, watchProgress } from "../helpers/loop-watch.js";

before(() => assertSandboxed(CONFIG_DIR));

/**
 * The longest the loop may be held by one slice in these runs (x `TIME_SCALE` on a CI runner). A slice is 50 ms of
 * work; the rest is headroom for a test host running many suites at once (a slice measured 310 ms there). Run as one
 * stretch, these writers hold the loop for their whole run (1 to 6 s on that host).
 */
const MAX_LAG_MS = 750;

/** A user id and an opaque (noised) id for item `i`; generated, never real. */
const uid = (i) => String(5000000 + i);
const opaque = (i) => "VNOISED" + String(i).padStart(25, "0");

describe("the restore's bulk writes hand the event loop back", () => {
    let db;
    let seq = 0;
    let accountDir;
    beforeEach(() => {
        accountDir = join(SANDBOX_CONFIG_DIR, "loop-yield", `acct-${seq++}`);
        mkdirSync(accountDir, { recursive: true });
        db = initDb(join(accountDir, "zalo.db"));
    });
    afterEach(() => db.close());

    /**
     * Run `work` under {@link watchProgress}, its progress the rows this connection has written so far (SQLite's
     * `total_changes()`): between two slices the timer reads part of the rows written.
     */
    const underProbe = (work) => {
        const changes = db.prepare("SELECT total_changes()").pluck();
        return watchProgress(work, () => changes.get());
    };
    const assertYielded = (probe, what) => assertHandedBack(what, probe, { maxLagMs: MAX_LAG_MS });

    it("the thread titles of a large friend and group list (one per entry)", async () => {
        const N = 20000;
        const threadMap = new Map();
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                upsertThread({ threadId: uid(i), type: "dm", name: "", lastUpdate: 0 });
                threadMap.set(opaque(i), { id: uid(i), type: "dm", name: `Title ${i}` });
            }
        });
        const sync = new SyncV2({}, uid(999999));
        const probe = await underProbe(() => sync._refreshThreadNames(threadMap.values()));
        const titles = new Map(getRecentThreads(-1, "dm").map((t) => [String(t.threadId), t.name]));
        assert.equal(titles.get(uid(0)), "Title 0");
        assert.equal(titles.get(uid(N - 1)), `Title ${N - 1}`);
        assert.equal([...titles.values()].filter((n) => /^Title /.test(n)).length, N, "every title written");
        assertYielded(probe, "thread titles");
    });

    it("the non-friend DM titles of the name refresh (one per peer)", async () => {
        const N = 20000;
        const threadMap = new Map();
        for (let i = 0; i < N; i++)
            threadMap.set(opaque(i), { id: uid(i), type: "dm", name: "", zaloName: `Peer ${i}` });
        // No profile lookup on this api: the titles come from the thread map alone.
        const sync = new SyncV2({}, uid(999999));
        const probe = await underProbe(() => sync._refreshDmNames(threadMap));
        const titles = new Map(getRecentThreads(-1, "dm").map((t) => [String(t.threadId), t.name]));
        assert.equal(titles.size, N);
        assert.equal(titles.get(uid(N - 1)), `Peer ${N - 1}`);
        assertYielded(probe, "name refresh");
    });

    it("the rows of senders one lookup round resolved (one fill per sender)", async () => {
        const N = 5000;
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                insertMessage({
                    msgId: `m-${i}`,
                    threadId: "group-1",
                    senderId: opaque(i),
                    senderName: "",
                    text: "example",
                    timestamp: 1000 + i,
                    type: "text",
                    raw_data: {},
                });
            }
        });
        const resolved = new Map(Array.from({ length: N }, (_, i) => [opaque(i), { id: uid(i), name: `Member ${i}` }]));
        let rounds = 0;
        const resolver = createSenderResolver({}, new Map(), {
            resolveUsers: async () => resolved,
            // As the restore wires it (src/core/sync-v2/index.js).
            onResolvedAll: (fills) => {
                rounds++;
                return eachInTransactions(fills, ([o, user]) => fillOpaqueSender(o, user.id, user.name));
            },
        });
        const probe = await underProbe(() =>
            resolver.prepare(Array.from({ length: N }, (_, i) => ({ senderId: opaque(i) }))),
        );
        assert.equal(rounds, 1, "one round, filled at once");
        const left = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE senderId LIKE 'VNOISED%'").get().n;
        assert.equal(left, 0, "every row took its sender's user id");
        assert.equal(
            db.prepare("SELECT senderName FROM messages WHERE senderId = ?").get(uid(N - 1)).senderName,
            `Member ${N - 1}`,
        );
        assertYielded(probe, "resolved senders");
    });

    it("the deferred-name fill-in (one fill per queued id)", async () => {
        const N = 5000;
        runInTransaction(() => {
            for (let i = 0; i < N; i++) {
                insertMessage({
                    msgId: `d-${i}`,
                    threadId: "group-2",
                    senderId: opaque(i),
                    senderName: "",
                    text: "example",
                    timestamp: 1000 + i,
                    type: "text",
                    raw_data: {},
                });
            }
        });
        queueDeferredNames(accountDir, { opaque: Array.from({ length: N }, (_, i) => opaque(i)) });
        const probe = await underProbe(() =>
            fillDeferredNames({}, accountDir, {
                resolveUsers: async (_api, ids) =>
                    new Map(ids.map((o) => [o, { id: uid(Number(o.slice(7))), name: "n" }])),
                lookupNames: async () => new Map(),
            }),
        );
        assert.equal(probe.result.filled, N);
        assert.equal(probe.result.left, 0);
        assertYielded(probe, "deferred names");
    });
});
