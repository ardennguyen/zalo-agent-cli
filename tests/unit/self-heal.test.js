/**
 * The daemon self-heals a coverage gap from Zalo's offline queue, on its own socket.
 *
 * On every authenticated connect (after reading the handshake's `qCmds`),
 * a client asks each queue for what it missed since its
 * saved cursor -- `{first:true, reqId, lastId, preIds:[]}` on cmd 510/511 sub 1
 * -- and pages while the answer says `more`, continuing from `lastActionId`.
 * No phone is involved: that is the full restore's job
 * (cmd 590), which only a `zalo-agent sync` someone typed may start.
 *
 * These tests drive the real socket tap, the real frame decoder, the real
 * writers and a real zalo.db, through ./support/fake-socket.js: a Listener
 * stand-in whose "server" answers in the captured frame shapes. Every id is
 * made up, and short on purpose.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GroupMessage, Undo, UserMessage } from "../../src/zalo/listener/models.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    initDb,
    getMessageById,
    getPendingSyncGaps,
    getSyncState,
    recordSyncGap,
    resolveSyncGap,
    setSyncState,
    setMessageLocalPath,
    setMessageStatus,
} from "../../src/core/db.js";
import { storeLiveMessage, storeLiveUndo } from "../../src/core/live-store.js";
import { createStageLock, startDaemonChannel, syncViaDaemon } from "../../src/core/daemon-channel.js";
import { createSocketTap } from "../../src/zalo/listener/socket-tap.js";
import { createSelfHeal, OLD_GAP_DELAY_MS, OLD_GAP_PAUSE_MS, RETRY_WAITS_MS } from "../../src/core/self-heal.js";
import { coverageReport } from "../../src/core/coverage.js";
import { OLD_GAP_TRIES } from "../../src/core/old-gaps.js";
import { fakeListener } from "./support/fake-socket.js";
import { assertWellUnder, watchLoop } from "../helpers/loop-watch.js";

const ROOT = mkdtempSync(join(tmpdir(), "zalo-self-heal-"));
let dbSeq = 0;

const OWN = "900001";
const GROUP = "7301";
const PEER = "3301";
const MEMBER = "2301";
/** The handshake's queue list, as captured (agent/work/transfer-sync-v2/zalo-cap-sync.decoded.jsonl #1). */
const QCMDS = [
    { cmd: 515, subCmd: 0, queueName: "515_0" },
    { cmd: 517, subCmd: 0, queueName: "517_0" },
    { cmd: 518, subCmd: 0, queueName: "518_0" },
    { cmd: 510, subCmd: 1, queueName: "510_1" },
    { cmd: 511, subCmd: 1, queueName: "511_1" },
];
const T0 = Date.UTC(2026, 8, 1);

let idSeq = 0;
/** A msgId no other test uses; message times follow the ids, as Zalo's do. */
const nextId = () => String(5_300_000 + ++idSeq * 10);
const tsOf = (id) => T0 + (Number(id) - 5_300_000) * 1000;

/** One message row as the server sends it, in a push or an offline page. */
function row(msgId, { group = true, ...over } = {}) {
    return {
        actionId: String(Number(msgId) + 7),
        msgId,
        cliMsgId: String(tsOf(msgId) + 3),
        msgType: "webchat",
        uidFrom: group ? MEMBER : PEER,
        idTo: group ? GROUP : "0",
        dName: group ? "Member" : "Peer",
        ts: String(tsOf(msgId)),
        content: `text ${msgId}`,
        ...over,
    };
}

/** An offline-queue answer in the captured envelope (zalo-cap-sync.decoded.jsonl #15, #20). */
function page(cmd, rows, { more = 0, lastActionId, evict = 0, reqId, extra = {} } = {}) {
    const queueName = `${cmd}_1`;
    const last = lastActionId ?? rows[rows.length - 1]?.msgId ?? "0";
    return {
        error_code: 0,
        error_message: "",
        data: {
            lastActionId: last,
            more,
            msgs: cmd === 510 ? rows : [],
            groupMsgs: cmd === 511 ? rows : [],
            pageMsgs: [],
            clearUnreads: [],
            delivereds: [],
            seens: [],
            groupSeens: [],
            queueStatus: { [queueName]: { ids: rows.map((r) => r.msgId), lastId: last, evict } },
            reqId,
            eesession: [],
            ...extra,
        },
    };
}

/**
 * A fake server that answers each queue from a script of pages, echoing reqId;
 * an exhausted script answers "nothing more" at the cursor it was asked for.
 */
function scripted(pages = {}) {
    const left = { 510: [...(pages[510] || [])], 511: [...(pages[511] || [])] };
    return (payload) => {
        if (payload.cmd !== 510 && payload.cmd !== 511) return null;
        const next = left[payload.cmd].shift();
        if (next === null) return null; // scripted silence: this request times out
        const body = next ?? page(payload.cmd, [], { lastActionId: payload.data.lastId });
        body.data.reqId = payload.data.reqId;
        return body;
    };
}

const queueRequests = (listener) => listener.sent.filter((p) => p.cmd === 510 || p.cmd === 511);
const pending = () => getPendingSyncGaps().map((g) => ({ fromTs: g.fromTs, toTs: g.toTs, reason: g.reason }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A daemon's wiring, minus the command around it: the storing handler first,
 * then the tap and the self-heal, exactly as listen/mcp attach them.
 */
function daemon({
    respond = scripted(),
    enabled = true,
    lock = createStageLock(),
    now,
    store = storeLiveMessage,
    acks,
    storeUndo,
    deviceSince,
    groupRepair,
    timeoutMs = 150,
} = {}) {
    const listener = fakeListener({ respond });
    // The waits before a retry and an old gap: kept here, and over only when a test says so (`fire`).
    const waits = [];
    const timers = {
        setTimeout: (fn, ms) => {
            const t = { fn, ms };
            waits.push(t);
            return t;
        },
        clearTimeout: (t) => {
            if (waits.includes(t)) waits.splice(waits.indexOf(t), 1);
        },
    };
    const old = [];
    const told = [];
    const notices = [];
    const tap = createSocketTap();
    const logs = [];
    const recovered = [];
    const api = { listener, getOwnId: () => OWN };
    const heal = createSelfHeal({
        getApi: () => api,
        tap,
        lock,
        enabled,
        log: (line) => logs.push(line),
        onRecovered: (items, how) => (how?.old ? old : recovered).push(...items),
        onCoverage: (c) => told.push(c),
        timers,
        timeoutMs,
        maxPages: 4,
        now,
        acks,
        storeUndo,
        deviceSince,
        groupRepair,
        onNotice: (e) => notices.push(e),
    });
    listener.on("message", (m) => store(m));
    tap.attach(listener);
    heal.attach(listener);
    listener.emit("connected");
    /** The one wait under way is over: how long it was, once what it started is done. */
    const fire = async () => {
        assert.equal(waits.length, 1, "one wait at a time");
        const [t] = waits.splice(0);
        t.fn();
        await sleep(0);
        await heal.settled();
        return t.ms;
    };
    return { listener, tap, heal, logs, recovered, lock, api, notices, waits, fire, old, told };
}

/** A `storeUndo` that notes each recall's `[type, isGroup, threadId]`, then stores it as the daemon does. */
const recording = (into) => (undo) => {
    into.push([undo.type, undo.isGroup, undo.threadId]);
    return storeLiveUndo(undo);
};

/** A message the listener received live, as the listener hands it over. */
const live = (listener, r, group = true) =>
    listener.emit("message", group ? new GroupMessage(OWN, { ...r }) : new UserMessage(OWN, { ...r }));

/** Connect and authenticate, then wait for the catch-up it triggers. */
async function connectAndSettle(d, qCmds = QCMDS) {
    d.listener.auth({ qCmds });
    await sleep(0);
    await d.heal.settled();
}

beforeEach(() => {
    initDb(join(ROOT, `db${dbSeq++}.sqlite`));
});

describe("self-heal: catch up from the offline queue on the daemon's own socket", () => {
    let savedFetch;
    let httpCalls;

    before(() => {
        assertSandboxed(CONFIG_DIR);
    });

    beforeEach(() => {
        // Nothing here may reach the network: the phone-backed restore starts with
        // a REST call (transfer-sync-v2/request-sync) as well as cmd 590.
        savedFetch = globalThis.fetch;
        httpCalls = [];
        globalThis.fetch = async (url) => {
            httpCalls.push(String(url));
            throw new Error("offline test: no HTTP");
        };
    });

    afterEach(() => {
        globalThis.fetch = savedFetch;
    });

    it("(a) after a drop and reconnect, it pulls each queue from the last message stored, on the same listener", async () => {
        const d = daemon();
        const g1 = nextId();
        live(d.listener, row(g1));
        assert.ok(getMessageById(g1), "seed: the listener stored it");

        d.listener.reconnect(); // a NEW ws object, as the listener makes on retry
        await connectAndSettle(d);

        const asked = queueRequests(d.listener);
        // Red if the tap does not re-arm on the new ws (nothing sent), the
        // cursor is not the last stored message, or other queues are asked.
        assert.deepEqual(
            asked.map((p) => ({ cmd: p.cmd, subCmd: p.subCmd, first: p.data.first, lastId: p.data.lastId })),
            [
                { cmd: 510, subCmd: 1, first: true, lastId: g1 },
                { cmd: 511, subCmd: 1, first: true, lastId: g1 },
            ],
            "510 has no cursor of its own, so it starts where 511 is -- the shared lastActionId",
        );
        for (const p of asked) {
            assert.deepEqual(p.data.preIds, []);
            assert.match(String(p.data.reqId), /^req_\d+$/, "the expected reqId shape");
        }
    });

    it("(b) a large offline backlog is stored with the event loop handed back: the socket is served meanwhile", async () => {
        // Hours offline: thousands of rows in a page. Each is written as the listener would have (its own commit); the
        // loop is handed back between slices of them, so it is never held for the whole backlog.
        // The old way, on a twin database, measured on the same host: every row of the page stored in one stretch.
        const twinRows = Array.from({ length: 3000 }, () => row(nextId()));
        const twin = daemon();
        const whole = await watchLoop(() => {
            for (const r of twinRows) live(twin.listener, r);
        });
        assert.ok(getMessageById(twinRows.at(-1).msgId), "the twin stored its rows");
        initDb(join(ROOT, `db${dbSeq++}.sqlite`));
        const seed = nextId();
        const rows = Array.from({ length: 3000 }, () => row(nextId()));
        const d = daemon({ respond: scripted({ 511: [page(511, rows)] }) });
        live(d.listener, row(seed));
        const watched = await watchLoop(() => connectAndSettle(d));
        for (const r of [rows[0], rows[1500], rows.at(-1)]) assert.ok(getMessageById(r.msgId), "every row is stored");
        assertWellUnder(`an offline backlog of ${rows.length} rows, in one stretch / in slices`, watched, whole);
    });

    it("(a) it asks one queue at a time, controls last: asked at once, Zalo answered only the first", async () => {
        const g1 = nextId();
        const order = [];
        const answers = scripted();
        const respond = (payload) => {
            order.push(`ask ${payload.cmd}`);
            if (payload.cmd === 603) {
                const data = { lastActionId: "0", more: 0, controls: [], queueStatus: {}, reqId: payload.data.reqId };
                return { error_code: 0, error_message: "", data };
            }
            return answers(payload);
        };
        const d = daemon({ respond });
        for (const cmd of [510, 511, 603]) d.tap.on(cmd, () => order.push(`answer ${cmd}`));
        live(d.listener, row(g1));
        setSyncState("offlineCursor:603_1", JSON.stringify({ id: "40", ts: 1 }));

        d.listener.auth({ qCmds: QCMDS, ctrl_qCmds: [{ cmd: 603, subCmd: 1, queueName: "603_1" }] });
        await sleep(0);
        await d.heal.settled();

        // Red on asking at once (5c99017): every first page would go out before any
        // answer, and live Zalo then left 511_1 and 603_1 unanswered (2026-11-12).
        assert.deepEqual(
            order,
            ["ask 510", "answer 510", "ask 511", "answer 511", "ask 603", "answer 603"],
            "each queue is asked only once the one before it has answered",
        );
        const result = await d.heal.run("check");
        assert.deepEqual(
            result.queues.map((q) => [q.queueName, q.complete]),
            [
                ["510_1", true],
                ["511_1", true],
            ],
        );
        assert.deepEqual(
            result.controls.map((c) => [c.queueName, c.complete]),
            [["603_1", true]],
        );
    });

    it("(a) at start-up with no saved cursor, each queue starts from its newest stored message", async () => {
        // Stored before any self-heal existed, so no cursor was ever saved.
        const dm = nextId();
        const gr = nextId();
        storeLiveMessage(new UserMessage(OWN, row(dm, { group: false })));
        storeLiveMessage(new GroupMessage(OWN, row(gr)));

        const d = daemon();
        await connectAndSettle(d);

        assert.deepEqual(
            queueRequests(d.listener).map((p) => [p.cmd, p.data.lastId]),
            [
                [510, dm],
                [511, gr],
            ],
        );
    });

    it("(a) the cursor never passes a message the listener failed to write", async () => {
        const written = nextId();
        const lost = nextId();
        // The daemon's writer fails on one message (a locked db, a crash mid-handler).
        const d = daemon({ store: (m) => (m.data.msgId === lost ? { stored: false } : storeLiveMessage(m)) });
        live(d.listener, row(written));
        live(d.listener, row(lost));
        assert.equal(getMessageById(lost), null, "seed: that write failed");

        d.listener.reconnect();
        await connectAndSettle(d);

        // Red if the cursor follows every message seen rather than every row
        // written: the pull would then start after `lost` and skip it for good.
        assert.equal(queueRequests(d.listener).find((p) => p.cmd === 511).data.lastId, written);
    });

    it("(a) it follows the handshake's qCmds, and never asks a queue it cannot read", async () => {
        const d = daemon();
        live(d.listener, row(nextId()));
        await connectAndSettle(d, [
            { cmd: 515, subCmd: 0, queueName: "515_0" },
            { cmd: 511, subCmd: 1, queueName: "511_1" },
        ]);
        // 515/517/518 are the E2EE queues (default-embed-render …js SignalCommands).
        assert.deepEqual(
            d.listener.sent.map((p) => p.cmd),
            [511],
        );
    });

    it("(b) recovered rows are written insert-if-absent; a row already cached is left exactly as it was", async () => {
        const keptId = nextId();
        const newId = nextId();
        const respond = scripted({
            511: [page(511, [row(keptId, { content: "a different copy", dName: "Member (renamed)" }), row(newId)])],
        });
        const d = daemon({ respond });
        live(d.listener, row(keptId, { msgType: "chat.photo", content: { href: "https://p.invalid/a.jpg" }, st: 3 }));
        setMessageLocalPath(keptId, join(ROOT, "media", "a.jpg"));
        setMessageStatus(keptId, 3);
        const kept = getMessageById(keptId);

        await connectAndSettle(d);

        const fresh = getMessageById(newId);
        assert.ok(fresh, "the missed message was not stored");
        assert.equal(fresh.threadId, GROUP);
        assert.equal(fresh.text, `text ${newId}`);
        assert.equal(JSON.parse(fresh.raw_data).src, "offline", "its provenance must say where it came from");
        // Red if the catch-up writes through the listener's upsert.
        assert.deepEqual(getMessageById(keptId), kept, "a cached row was modified");
        // What a bot is shown: only the message it never saw.
        assert.deepEqual(
            d.recovered.map((r) => r.msg.data.msgId),
            [newId],
        );
    });

    it("(b) a recall that happened during the drop is applied, not stored as a message", async () => {
        const said = nextId();
        const undoId = nextId();
        const undo = row(undoId, {
            msgType: "chat.undo",
            content: {
                globalMsgId: said,
                cliMsgId: String(tsOf(said) + 3),
                deleteMsg: 0,
                srcId: MEMBER,
                destId: GROUP,
            },
        });
        const undos = [];
        const d = daemon({ respond: scripted({ 511: [page(511, [undo])] }), storeUndo: recording(undos) });
        live(d.listener, row(said));

        await connectAndSettle(d);

        // Red if removals are skipped, as a history fetch skips them: the
        // sender withdrew it, and the cache would still show it.
        assert.equal(getMessageById(said).type, "deleted", "the recall was not applied");
        assert.equal(getMessageById(undoId), null, "the recall notification was stored as a message");
        // Red if self-heal builds the group queue's recall as a 1-1 one (the isGroup flag swapped).
        assert.deepEqual(undos, [[1, true, GROUP]]);
    });

    it("(b) a 1-1 recall from the user queue (510) is applied too, read as a 1-1 recall", async () => {
        const said = nextId();
        const undoId = nextId();
        const undo = row(undoId, {
            group: false,
            msgType: "chat.undo",
            content: { globalMsgId: said, cliMsgId: String(tsOf(said) + 3), deleteMsg: 0, srcId: PEER, destId: OWN },
        });
        const undos = [];
        const d = daemon({ respond: scripted({ 510: [page(510, [undo])] }), storeUndo: recording(undos) });
        live(d.listener, row(said, { group: false }), false);

        await connectAndSettle(d);

        // Red if the user queue's recalls are skipped.
        assert.equal(getMessageById(said).type, "deleted", "the 1-1 recall was not applied");
        assert.equal(getMessageById(undoId), null, "the recall notification was stored as a message");
        // The recall's thread type does not reach zalo.db (a recall is matched by its message ids), so it is read off
        // the Undo self-heal hands the store. Red if the user queue's recall is built as a group one.
        assert.deepEqual(undos, [[0, false, PEER]]);
    });

    it("(c) a gap inside the covered window is resolved", async () => {
        const d = daemon();
        const g1 = nextId();
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");

        await connectAndSettle(d);

        // Red if a drained queue does not count as coverage.
        assert.deepEqual(pending(), [], "a fully covered gap is still pending");
    });

    it("(c) a gap that starts before the cursor keeps its uncovered start pending", async () => {
        const d = daemon();
        const g1 = nextId();
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) - 60_000, tsOf(g1) + 60_000, "startup-gap");

        await connectAndSettle(d);

        // Red if coverage is claimed from before the cursor, or the remainder
        // is dropped instead of kept for `sync`.
        assert.deepEqual(pending(), [{ fromTs: tsOf(g1) - 60_000, toTs: tsOf(g1), reason: "uncovered:startup-gap" }]);
        assert.ok(
            d.logs.some((l) => l.includes("zalo-agent sync --from")),
            "the remainder must be named with the command that closes it",
        );
    });

    it("(c) a queue that reports evict keeps everything before the oldest message it returned", async () => {
        const g1 = nextId();
        const survivor = nextId();
        const d = daemon({ respond: scripted({ 511: [page(511, [row(survivor)], { evict: 1 })] }) });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 1_000, tsOf(survivor) + 60_000, "reconnect-gap");

        await connectAndSettle(d);

        assert.ok(getMessageById(survivor), "what the queue still held must be stored");
        // Red if evict is ignored and full coverage is claimed (M2).
        assert.deepEqual(pending(), [
            { fromTs: tsOf(g1) + 1_000, toTs: tsOf(survivor), reason: "queue-evicted:511_1" },
        ]);
    });

    it("(c) a queue that does not answer leaves every gap exactly as it was", async () => {
        const d = daemon({ respond: scripted({ 510: [null] }) });
        const g1 = nextId();
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");
        const before = getPendingSyncGaps();

        await connectAndSettle(d);

        // Red if one drained queue is taken as coverage for the account.
        assert.deepEqual(getPendingSyncGaps(), before);
        assert.ok(d.logs.some((l) => /510_1/.test(l) && /zalo-agent sync --from/.test(l)));
    });

    it("(c) it pages on `more` from lastActionId, and claims coverage only once a queue is drained", async () => {
        const g1 = nextId();
        const a = nextId();
        const b = nextId();
        const respond = scripted({ 511: [page(511, [row(a)], { more: 1, lastActionId: a }), page(511, [row(b)])] });
        const d = daemon({ respond });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(b) + 5_000, "reconnect-gap");

        await connectAndSettle(d);

        const asked = queueRequests(d.listener).filter((p) => p.cmd === 511);
        assert.deepEqual(
            asked.map((p) => [p.data.first, p.data.lastId]),
            [
                [true, g1],
                [false, a],
            ],
            "the second page continues from the first page's lastActionId, first:false",
        );
        assert.ok(getMessageById(a) && getMessageById(b));
        assert.deepEqual(pending(), []);
    });

    it("(c) a queue still saying `more` at the page cap is not coverage", async () => {
        const g1 = nextId();
        const pages = [];
        for (let i = 0; i < 6; i++) {
            const id = nextId();
            pages.push(page(511, [row(id)], { more: 1, lastActionId: id }));
        }
        const d = daemon({ respond: scripted({ 511: pages }) });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");
        const before = getPendingSyncGaps();

        await connectAndSettle(d);

        assert.equal(queueRequests(d.listener).filter((p) => p.cmd === 511).length, 4, "maxPages is the runaway stop");
        assert.deepEqual(getPendingSyncGaps(), before, "a truncated drain claimed coverage");
    });

    it("(c) a queue answering with messages from before the cursor is not taken as coverage", async () => {
        // lastId means "after this"; an answer that
        // contradicts it cannot vouch for the window after the cursor either.
        const older = nextId();
        const g1 = nextId();
        const d = daemon({ respond: scripted({ 511: [page(511, [row(older)])] }) });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");
        const before = getPendingSyncGaps();

        await connectAndSettle(d);

        assert.ok(getMessageById(older), "what came back is still stored, insert-if-absent");
        assert.deepEqual(getPendingSyncGaps(), before, "an out-of-order answer claimed coverage");
        assert.ok(d.logs.some((l) => /before the cursor/.test(l)));
    });

    it("(c) only the answer to its own request counts -- another reader's page on the same cmd is ignored", async () => {
        // zalo_get_history pages the same 510/511 stream through the listener, outside
        // the stage lock, with its own reqId (src/zalo/pulls.js buildPull), which the
        // server echoes. Taking one as a queue page would store the wrong rows and
        // claim coverage from them.
        const foreign = nextId();
        const g1 = nextId();
        const answers = scripted();
        const respond = (payload, listener) => {
            if (payload.cmd === 511) {
                listener.push(511, 1, page(511, [row(foreign)], { lastActionId: foreign, reqId: "history-scan-7" }));
            }
            return answers(payload);
        };
        const d = daemon({ respond });
        live(d.listener, row(g1));

        await connectAndSettle(d);

        assert.equal(getMessageById(foreign), null, "a page answering someone else was taken as the queue's");
        assert.equal(d.heal.cursor("511_1").id, g1, "the cursor moved on someone else's page");
    });

    it("(d) no phone-backed request is ever sent -- no cmd 590/592 and no HTTP at all", async () => {
        const g1 = nextId();
        const d = daemon({ respond: scripted({ 511: [page(511, [row(nextId())], { evict: 1 })] }) });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) - 60_000, tsOf(g1) + 60_000, "startup-gap");

        await connectAndSettle(d);
        d.listener.reconnect();
        await connectAndSettle(d);

        // Red if a remainder or an eviction ever reaches for the phone restore.
        const cmds = [...new Set(d.listener.sent.map((p) => p.cmd))].sort();
        assert.deepEqual(cmds, [510, 511]);
        assert.deepEqual(httpCalls, []);
        assert.ok(getPendingSyncGaps().length > 0, "this scenario must leave work for `sync`, or it proves nothing");
    });

    it("(e) it waits behind a running sync stage, and a stage is refused while it runs", async () => {
        const accountDir = join(ROOT, `acct${dbSeq}`);
        mkdirSync(accountDir, { recursive: true });
        const order = [];
        let open;
        const gate = new Promise((r) => (open = r));
        let entered;
        const inStage = new Promise((r) => (entered = r));
        const lock = createStageLock();

        let hold = false;
        const held = [];
        const answers = scripted();
        const respond = (payload) => {
            if (!hold) return answers(payload);
            held.push(payload); // answered by hand below, once the refusal is checked
            return null;
        };
        const d = daemon({ lock, respond });
        live(d.listener, row(nextId()));
        const wrapped = d.listener.sendWs;
        d.listener.sendWs = (p) => {
            order.push(`send ${p.cmd}`);
            wrapped(p);
        };
        const channel = await startDaemonChannel({
            getApi: () => d.api,
            accountDir,
            lock,
            runners: {
                messages: async () => {
                    entered();
                    await gate;
                    order.push("stage done");
                    return { messagesSaved: 0 };
                },
            },
        });
        try {
            const stage = syncViaDaemon(accountDir, { stage: "messages" });
            await inStage;
            d.listener.auth({ qCmds: QCMDS });
            await sleep(60);
            // Red if the catch-up shares the socket with a running stage.
            assert.deepEqual(order, [], "the catch-up started beside a running stage");

            open();
            assert.equal((await stage).ok, true);
            await d.heal.settled();
            assert.deepEqual(order, ["stage done", "send 510", "send 511"]);

            // The other direction: a stage arriving mid-catch-up is refused, named.
            hold = true;
            d.listener.reconnect();
            d.listener.auth({ qCmds: QCMDS });
            await sleep(10);
            const refused = await syncViaDaemon(accountDir, { stage: "messages" });
            assert.equal(refused.status, 409);
            assert.equal(refused.busyStage, "self-heal");
            for (const p of held) d.listener.push(p.cmd, p.subCmd, answers(p));
            await d.heal.settled();
        } finally {
            channel.stop();
        }
    });

    it("with --no-self-heal it asks nothing and writes nothing", async () => {
        const d = daemon({ enabled: false });
        const g1 = nextId();
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");

        d.listener.reconnect();
        await connectAndSettle(d);

        // Red if the opt-out is ignored anywhere: a request, a cursor, a gap touched.
        assert.deepEqual(d.listener.sent, []);
        assert.equal(getSyncState("offlineCursor:511_1"), null);
        assert.equal(getPendingSyncGaps().length, 1);
    });
});

describe("M2: the server saying it dropped or reset a queue is a gap, not coverage", () => {
    it("a live push reporting evict records the window the queue lost", async () => {
        const d = daemon();
        const g1 = nextId();
        live(d.listener, row(g1));
        await connectAndSettle(d);
        assert.deepEqual(pending(), []);

        const after = nextId();
        d.listener.push(521, 0, page(511, [row(after)], { evict: 1 }));
        await sleep(0);

        // Red if a live evict is ignored: we would go on claiming coverage.
        assert.deepEqual(pending(), [{ fromTs: tsOf(g1), toTs: tsOf(after), reason: "queue-evicted:511_1" }]);
    });

    it("resetLastActionId moves the cursor and leaves the gap pending", async () => {
        const g1 = nextId();
        const resetTo = nextId();
        const d = daemon({
            respond: scripted({ 511: [page(511, [], { extra: { resetLastActionId: resetTo } })] }),
        });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 5_000, tsOf(g1) + 60_000, "reconnect-gap");

        await connectAndSettle(d);

        assert.equal(JSON.parse(getSyncState("offlineCursor:511_1")).id, resetTo);
        assert.ok(
            getPendingSyncGaps().some((g) => g.reason === "reconnect-gap" || g.reason.startsWith("queue-reset")),
            "a reset queue cannot vouch for the window it was asked about",
        );
    });
});

describe("Y10: queue items are acknowledged (532) only after their rows are stored", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    /** The 532 frames sent so far. */
    const acksOf = (listener) => listener.sent.filter((p) => p.cmd === 532);
    const idsIn = (frame) => frame.data.ids.map((i) => i.actionId);

    /** A live push envelope for one group message, as the server sends it (ids as the queue names them). */
    const envelope = (r, queueIds = [r.msgId]) => ({
        error_code: 0,
        error_message: "",
        data: {
            msgs: [],
            groupMsgs: [r],
            pageMsgs: [],
            queueStatus: { "511_1": { ids: queueIds, lastId: r.msgId, evict: 0 } },
        },
    });

    it("a live push is acknowledged once its message is stored", async () => {
        const d = daemon();
        const id = nextId();
        const r = row(id);
        d.listener.push(521, 0, envelope(r));
        assert.equal(d.heal.flushAcks(), 0, "nothing is stored yet, so nothing may be acknowledged");
        live(d.listener, r);
        assert.ok(getMessageById(id), "seed: the listener stored it");
        assert.equal(d.heal.flushAcks(), 1);
        const [ack] = acksOf(d.listener);
        assert.equal(ack.data.queueName, "511_1");
        assert.deepEqual(idsIn(ack), [id]);
        assert.equal(ack.data.nretry, 0);
        assert.match(ack.data.reqId, /^req_\d+$/);
    });

    it("a live push whose message was already stored when its frame was read is acknowledged at once", async () => {
        const d = daemon();
        const id = nextId();
        const r = row(id);
        live(d.listener, r);
        d.listener.push(521, 0, envelope(r));
        assert.equal(d.heal.flushAcks(), 1);
        assert.deepEqual(idsIn(acksOf(d.listener)[0]), [id]);
    });

    it("a push whose message the writer failed to store is never acknowledged: the server must send it again", async () => {
        const lost = nextId();
        const d = daemon({ store: () => ({ stored: false }) });
        const r = row(lost);
        d.listener.push(521, 0, envelope(r));
        live(d.listener, r);
        assert.equal(getMessageById(lost), null, "seed: that write failed");
        assert.equal(d.heal.flushAcks(), 0);
        assert.equal(acksOf(d.listener).length, 0);
        assert.equal(d.heal.queueAcks().pending, 0);
    });

    it("a push naming several items waits for every one of its messages", async () => {
        const a = nextId();
        const b = nextId();
        const d = daemon();
        const ra = row(a);
        const rb = row(b);
        d.listener.push(521, 0, {
            ...envelope(ra, [a, b]),
            data: { ...envelope(ra, [a, b]).data, groupMsgs: [ra, rb] },
        });
        live(d.listener, ra);
        assert.equal(d.heal.flushAcks(), 0, "one of two is stored: not yet");
        live(d.listener, rb);
        assert.equal(d.heal.flushAcks(), 1);
        assert.deepEqual(idsIn(acksOf(d.listener)[0]).sort(), [a, b].sort());
    });

    it("an offline page is stored and moves the cursor, but is never acknowledged", async () => {
        const g1 = nextId();
        const next = nextId();
        const d = daemon({ respond: scripted({ 511: [page(511, [row(next)])] }) });
        live(d.listener, row(g1));
        await connectAndSettle(d);
        assert.ok(getMessageById(next), "seed: the page's row was written");
        assert.equal(d.heal.cursor("511_1").id, next, "the cursor still moves past a stored offline row");
        // Red if the drained page's ids are handed to the verifier: a 532 flood scaled to the backlog.
        assert.equal(d.heal.queueAcks().pending, 0, "the page's ids were queued for an ack");
        assert.equal(d.heal.flushAcks(), 0);
        assert.equal(acksOf(d.listener).length, 0);
    });

    it("a live push during the catch-up is acknowledged only once the catch-up is over (verify_on_done_offline)", async () => {
        const g1 = nextId();
        const old = nextId();
        const held = [];
        const answers = scripted({ 511: [page(511, [row(old)])] });
        const respond = (payload) => {
            held.push(payload); // nothing answers until the live push below is in
            return null;
        };
        // The queues share one catch-up deadline; this test answers them by hand, so give it room (150 ms ran out
        // under a loaded full run and released the hold early, which is the deadline working, not a leak).
        const d = daemon({ respond, timeoutMs: 10_000 });
        live(d.listener, row(g1));
        d.listener.auth({ qCmds: QCMDS });
        await sleep(0);
        assert.equal(held.length, 1, "seed: the first queue is being drained");

        const id = nextId();
        const r = row(id);
        live(d.listener, r);
        d.listener.push(521, 0, envelope(r));
        // Red if the verifier sends while the offline queues drain: it must not have started yet.
        assert.equal(d.heal.flushAcks(), 0, "an ack went out mid-drain");
        assert.equal(acksOf(d.listener).length, 0);
        assert.equal(d.heal.queueAcks().held, true);

        // Answer each queue as it is asked: the next one goes out only after the one before has its answer.
        for (let i = 0; i < held.length; i++) {
            if (i > 0) assert.equal(d.heal.queueAcks().held, true, "still held between queues");
            d.listener.push(held[i].cmd, held[i].subCmd, answers(held[i]));
            await sleep(5);
        }
        assert.equal(held.length, 2, "both queues were asked");
        await d.heal.settled();
        assert.equal(d.heal.queueAcks().held, false);
        assert.equal(d.heal.flushAcks(), 1, "the held live ack goes out after the catch-up");
        assert.deepEqual(idsIn(acksOf(d.listener)[0]), [id], "only the live push's id, never the offline page's");
    });

    it("an offline page whose rows could not be written is not acknowledged: the server must deliver it again", async () => {
        const g1 = nextId();
        const next = nextId();
        const db = initDb(join(ROOT, `db-fail-${dbSeq++}.sqlite`));
        const d = daemon({ respond: scripted({ 511: [page(511, [row(next)])] }) });
        live(d.listener, row(g1));
        // the writer breaks after the cursor exists: every insert now throws, while reads still work, so the
        // failure is the write's own and nothing else in the run can account for it
        db.exec("CREATE TRIGGER no_inserts BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        await connectAndSettle(d);
        assert.equal(d.heal.flushAcks(), 0, "a failed write holds back the acknowledgement");
        assert.equal(acksOf(d.listener).length, 0);
    });

    it("a re-sent message (534) whose write failed is neither handed on nor acknowledged", async () => {
        const db = initDb(join(ROOT, `db-fail-${dbSeq++}.sqlite`));
        const d = daemon();
        db.exec("CREATE TRIGGER no_inserts BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        const id = nextId();
        d.listener.push(534, 0, envelope(row(id)));
        await sleep(0);
        assert.equal(getMessageById(id), null);
        assert.deepEqual(d.recovered, []);
        assert.equal(d.heal.flushAcks(), 0);
    });

    it("a re-sent row that is deliberately not written (already cached, no content) is still acknowledged: it is handled", async () => {
        const cached = nextId();
        const empty = nextId();
        const d = daemon();
        live(d.listener, row(cached));
        const rc = row(cached);
        const re = row(empty, { content: "" });
        d.listener.push(534, 0, {
            ...envelope(rc, [cached, empty]),
            data: { ...envelope(rc, [cached, empty]).data, groupMsgs: [rc, re] },
        });
        await sleep(0);
        assert.equal(d.heal.flushAcks(), 1);
        assert.deepEqual(idsIn(acksOf(d.listener)[0]).sort(), [cached, empty].sort());
    });

    it("a message the server re-sends (534) is stored, handed on, and then acknowledged", async () => {
        const d = daemon();
        const id = nextId();
        const r = row(id);
        d.listener.push(534, 0, envelope(r));
        await sleep(0);
        assert.ok(getMessageById(id), "the re-sent message is in zalo.db");
        assert.deepEqual(
            d.recovered.map((x) => x.msg.data.msgId),
            [id],
        );
        assert.equal(d.heal.flushAcks(), 1);
        assert.deepEqual(idsIn(acksOf(d.listener)[0]), [id]);
        assert.ok(d.logs.some((l) => /Zalo re-sent 1 message/.test(l)));
    });

    it("a new connection forgets what was waiting on the old one", async () => {
        const d = daemon();
        const id = nextId();
        const r = row(id);
        live(d.listener, r);
        d.listener.push(521, 0, envelope(r));
        assert.equal(d.heal.queueAcks().pending, 1);
        d.listener.reconnect();
        await connectAndSettle(d);
        assert.equal(d.heal.queueAcks().pending, 0);
        assert.equal(d.heal.flushAcks(), 0);
    });

    it("the server's answer is read: done, and then the count shows it", async () => {
        const d = daemon();
        const id = nextId();
        const r = row(id);
        live(d.listener, r);
        d.listener.push(521, 0, envelope(r));
        d.heal.flushAcks();
        const [ack] = acksOf(d.listener);
        d.listener.push(532, 0, { error_code: 0, error_message: "", data: { reqId: ack.data.reqId, error: 0 } });
        const stats = d.heal.queueAcks();
        assert.equal(stats.acked, 1);
        assert.equal(stats.inFlight, 0);
    });

    it("sends nothing of the kind with acks off or self-heal off", async () => {
        for (const opts of [{ acks: false }, { enabled: false }]) {
            const d = daemon(opts);
            const id = nextId();
            const r = row(id);
            d.listener.push(521, 0, envelope(r));
            live(d.listener, r);
            assert.equal(d.heal.queueAcks(), null);
            assert.equal(d.heal.flushAcks(), 0);
            assert.equal(acksOf(d.listener).length, 0);
        }
    });
});

describe("X4: the 601 control queues", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    const controlFrame = (controls, queueStatus) => ({
        error_code: 0,
        error_message: "",
        data: { lastActionId: "0", more: 0, controls, reacts: [], reactGroups: [], queueStatus },
    });
    const ctl = (id, act_type, act) => ({ actionId: id, controlId: id, content: { act, act_type, data: "{}" } });

    it("keeps the control queues' cursors, forward only, for the pull that will use them", async () => {
        const d = daemon();
        d.listener.push(
            601,
            0,
            controlFrame([], { "603_1": { ids: [], lastId: "500" }, "603_0": { ids: [], lastId: "40" } }),
        );
        await sleep(0);
        assert.equal(d.heal.cursor("603_1").id, "500");
        assert.equal(d.heal.cursor("603_0").id, "40");
        assert.equal(JSON.parse(getSyncState("offlineCursor:603_1")).id, "500", "persisted, like the message queues'");

        d.listener.push(601, 0, controlFrame([], { "603_1": { ids: [], lastId: "300" } }));
        await sleep(0);
        assert.equal(d.heal.cursor("603_1").id, "500", "never back");
        d.listener.push(601, 0, controlFrame([], { "603_1": { ids: [], lastId: "900" } }));
        await sleep(0);
        assert.equal(d.heal.cursor("603_1").id, "900");
    });

    it("names a control it has no handler for once, and says nothing of one it handles", async () => {
        const d = daemon();
        d.listener.push(
            601,
            0,
            controlFrame(
                [ctl("1", "transfer_sync2", "transfer_status"), ctl("2", "board_update", "topic_changed")],
                {},
            ),
        );
        d.listener.push(601, 0, controlFrame([ctl("3", "board_update", "topic_changed")], {}));
        await sleep(0);
        const lines = d.logs.filter((l) => /no handler for/.test(l));
        assert.equal(lines.length, 1, "once, however often it comes");
        assert.match(lines[0], /act_type "board_update", act "topic_changed"/);
        assert.ok(!d.logs.some((l) => /transfer_sync2/.test(l)));
    });

    it("no longer names the controls seen live that are now handled or known to need nothing", async () => {
        const d = daemon();
        const seenLive = [
            ["mute", "set"],
            ["mute", "unset"],
            ["label_convers", "update"],
            ["archived_chat", "update"],
            ["quick_message", "create"],
            ["quick_message", "update"],
            ["quick_message", "delete"],
            ["conv_settings", "update_ttl"],
            ["media_send2me", "remove_media"],
            ["photo", "renew_link"],
            ["file", "renew_link"],
            ["emoji_status", "add"],
            ["emoji_status", "delete"],
            ["contact_tab", "clicked"],
            ["transfer_msg", "transfer_after_login"],
        ];
        d.listener.push(
            601,
            0,
            controlFrame(
                seenLive.map(([t, a], i) => ctl(String(i + 1), t, a)),
                {},
            ),
        );
        await sleep(0);
        // Red if any of them loses its entry in the control map: it would be named here again.
        assert.deepEqual(
            d.logs.filter((l) => /no handler for/.test(l)),
            [],
        );
    });

    it("sends nothing in answer to a control frame", async () => {
        const d = daemon();
        d.listener.push(
            601,
            0,
            controlFrame([ctl("2", "board_update", "x")], { "603_1": { ids: ["1"], lastId: "5" } }),
        );
        await sleep(0);
        assert.deepEqual(d.listener.sent, []);
    });
});

describe("self-heal: the recall it builds from a queue page", () => {
    // self-heal builds `new Undo(ownId, row, queue.threadType === GROUP)`: the user queue (510) gives a 1-1 recall,
    // the group queue (511) a group recall.
    const recall = (group) =>
        row(nextId(), { group, msgType: "chat.undo", content: { globalMsgId: "5300001", deleteMsg: 0 } });

    it("a row from the user queue is a 1-1 recall in the peer's thread", () => {
        const u = new Undo(OWN, recall(false), false);
        assert.deepEqual([u.type, u.isGroup, u.threadId], [0, false, PEER]);
    });

    it("a row from the group queue is a group recall in the group's thread", () => {
        const g = new Undo(OWN, recall(true), true);
        assert.deepEqual([g.type, g.isGroup, g.threadId], [1, true, GROUP]);
    });
});

describe("coverage never spans a device change (Zalo keeps the offline queue per device)", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    /** A daemon whose device logged in at `since`, with a startup gap from just after its last stored message. */
    async function startAfterRelogin({ since, ...opts }) {
        const g1 = nextId();
        const d = daemon({ deviceSince: since, ...opts });
        live(d.listener, row(g1));
        const gapFrom = tsOf(g1) + 1_000;
        recordSyncGap(gapFrom, Date.now(), "startup-gap");
        await connectAndSettle(d);
        return { d, g1, gapFrom };
    }

    it("a 0-row drain from a cursor older than the device's login does not close the window before the login", async () => {
        // The live bug of 2026-11-08: a QR re-login made a new imei, the old cursor drained 0 rows with no evict, and
        // the whole startup gap was closed ("covered since <29 h ago>").
        const since = Date.now() - 3_600_000;
        const { d, gapFrom } = await startAfterRelogin({ since: () => ({ ts: since, source: "credentials" }) });

        // Red without the floor: the gap is closed and nothing stays pending.
        assert.deepEqual(pending(), [{ fromTs: gapFrom, toTs: since, reason: "new-device" }]);
        assert.ok(d.logs.some((l) => /logged in at/.test(l) && /per device/.test(l)));
        assert.ok(d.logs.some((l) => /new-device/.test(l) && /zalo-agent sync --from/.test(l)));
        assert.ok(!d.logs.some((l) => /covered since/.test(l) && l.includes(new Date(gapFrom).toISOString())));
        assert.deepEqual(d.notices, [], "an empty answer with no evict is not an overflow");
    });

    it("a device older than the cursor changes nothing: the drain covers from the cursor", async () => {
        const { d } = await startAfterRelogin({ since: () => T0 - 60_000 });
        assert.deepEqual(pending(), []);
        assert.deepEqual(d.notices, []);
    });

    it("a phone-backed restore that finished after the login and reached past the gap lifts the floor", async () => {
        const since = Date.now() - 3_600_000;
        setSyncState("lastSyncOkKind", "transfer");
        setSyncState("lastSyncOkFrom", String(T0 - 86_400_000));
        setSyncState("lastSyncOkAt", String(since + 60_000));
        await startAfterRelogin({ since: () => since });
        assert.deepEqual(pending(), []);
    });

    it("a restore from before the login does not lift it", async () => {
        const since = Date.now() - 3_600_000;
        setSyncState("lastSyncOkKind", "transfer");
        setSyncState("lastSyncOkFrom", String(T0 - 86_400_000));
        setSyncState("lastSyncOkAt", String(since - 60_000));
        const { gapFrom } = await startAfterRelogin({ since: () => since });
        assert.deepEqual(pending(), [{ fromTs: gapFrom, toTs: since, reason: "new-device" }]);
    });

    it("a device login time that cannot be read claims nothing: the gap stays exactly as it was", async () => {
        const g1 = nextId();
        const d = daemon({
            deviceSince: () => {
                throw new Error("unreadable");
            },
        });
        live(d.listener, row(g1));
        recordSyncGap(tsOf(g1) + 1_000, Date.now() - 1_000, "startup-gap");
        const before = pending();
        await connectAndSettle(d);
        assert.deepEqual(pending(), before);
    });
});

describe("queue overflow (evict): groups repaired from their cloud store, 1-1 left pending, one notice", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    const OTHER = "7302";
    /** A group's cloud store, newest first, as getGroupHistory answers. */
    const cloudStore = (byGroup) => {
        const calls = [];
        return {
            calls,
            fetchGroup: async (_api, groupId, count) => {
                calls.push([groupId, count]);
                const rows = (byGroup[groupId] || []).map((r) => new GroupMessage(OWN, { ...r }));
                rows.sort((a, b) => Number(b.data.ts) - Number(a.data.ts));
                return { groupMsgs: rows.slice(0, count), more: 0, pages: 1, filtered: false };
            },
        };
    };

    async function overflowOn511({ maxGroups = 50 } = {}) {
        const quiet = nextId(); // the other group's last message, from before the loss
        const g1 = nextId();
        const missed = nextId(); // dropped from the queue, still in the group's cloud store
        const survivor = nextId();
        const cloud = cloudStore({
            [GROUP]: [row(g1), row(missed), row(survivor)],
            [OTHER]: [row(quiet, { idTo: OTHER })],
        });
        const d = daemon({
            respond: scripted({ 511: [page(511, [row(survivor)], { evict: 1 })] }),
            groupRepair: {
                listGroups: async () => [GROUP, OTHER],
                recentGroups: () => [GROUP],
                fetchGroup: cloud.fetchGroup,
                delayMs: 0,
                maxGroups,
            },
        });
        live(d.listener, row(g1));
        await connectAndSettle(d);
        return { d, g1, missed, survivor, cloud };
    }

    it("the group loss is repaired without a tap when every group was read back to it", async () => {
        const { d, missed, cloud } = await overflowOn511();
        assert.ok(getMessageById(missed), "the dropped group message came back from the cloud store");
        assert.equal(JSON.parse(getMessageById(missed).raw_data).src, "group-cloud");
        assert.deepEqual(pending(), [], "the group gap is closed");
        assert.deepEqual(
            cloud.calls.map(([g]) => g),
            [GROUP, OTHER],
            "each group is read once; the quiet one costs one request",
        );
        assert.equal(d.notices.length, 1);
        const n = d.notices[0];
        assert.equal(n.event, "queue_overflow");
        assert.deepEqual(n.queues, ["511_1"]);
        assert.equal(n.direct, false);
        assert.deepEqual(n.groups, { checked: 2, active: 1, added: 1, complete: true });
        assert.equal(n.pending, false);
        assert.equal(n.command, null);
        assert.ok(
            d.recovered.some((r) => r.msg.data.msgId === missed),
            "a bot is shown the repaired message",
        );
    });

    it("bounded: groups past the cap are not read, and the group gap stays pending with the restore command", async () => {
        const { d, g1, survivor, cloud } = await overflowOn511({ maxGroups: 1 });
        assert.deepEqual(
            cloud.calls.map(([g]) => g),
            [GROUP],
            "the most recently active group first, then stop",
        );
        assert.deepEqual(pending(), [{ fromTs: tsOf(g1), toTs: tsOf(survivor), reason: "queue-evicted:511_1" }]);
        const [n] = d.notices;
        assert.equal(n.groups.complete, false);
        assert.equal(n.pending, true);
        assert.match(n.command, /^zalo-agent sync --from \d{4}-\d{2}-\d{2}$/);
    });

    it("a 1-1 overflow stays pending, reads no group store, and says the phone must restore it", async () => {
        const dm = nextId();
        const survivor = nextId();
        const cloud = cloudStore({});
        const d = daemon({
            respond: scripted({ 510: [page(510, [row(survivor, { group: false })], { evict: 1 })] }),
            groupRepair: { listGroups: async () => [GROUP], fetchGroup: cloud.fetchGroup, delayMs: 0 },
        });
        live(d.listener, row(dm, { group: false }), false);
        await connectAndSettle(d);

        assert.deepEqual(cloud.calls, []);
        assert.deepEqual(pending(), [{ fromTs: tsOf(dm), toTs: tsOf(survivor), reason: "queue-evicted:510_1" }]);
        assert.equal(d.notices.length, 1);
        assert.equal(d.notices[0].direct, true);
        assert.equal(d.notices[0].groups, null);
        assert.equal(d.notices[0].pending, true);
        assert.match(d.notices[0].command, /zalo-agent sync --from/);
    });

    it("a 0-row drain with no evict is not an overflow", async () => {
        const cloud = cloudStore({});
        const d = daemon({ groupRepair: { listGroups: async () => [GROUP], fetchGroup: cloud.fetchGroup } });
        live(d.listener, row(nextId()));
        await connectAndSettle(d);
        assert.deepEqual(d.notices, []);
        assert.deepEqual(cloud.calls, []);
        assert.deepEqual(pending(), []);
    });

    it("a live push reporting evict starts the same repair and notice", async () => {
        const g1 = nextId();
        const missed = nextId();
        const after = nextId();
        const cloud = cloudStore({ [GROUP]: [row(g1), row(missed), row(after)] });
        const d = daemon({
            groupRepair: { listGroups: async () => [GROUP], recentGroups: () => [], fetchGroup: cloud.fetchGroup },
        });
        live(d.listener, row(g1));
        await connectAndSettle(d);
        d.listener.push(521, 0, page(511, [row(after)], { evict: 1 }));
        await sleep(0);
        await d.heal.settled();

        assert.ok(getMessageById(missed));
        assert.deepEqual(pending(), []);
        assert.equal(d.notices.length, 1);
        assert.equal(d.notices[0].groups.complete, true);
    });
});

describe("#86: the cursor never passes a gap while a queue is not drained", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    const asked = (d, cmd) =>
        queueRequests(d.listener)
            .filter((p) => p.cmd === cmd)
            .map((p) => p.data.lastId);
    const saved = (queueName) => JSON.parse(getSyncState(`offlineCursor:${queueName}`) ?? "null");

    /**
     * A server that keeps its queues: every ask is answered with what lies after its `lastId`, unless the queue's cmd
     * is in `silent` (no answer at all). `held` is `[id, group]`.
     */
    const server = (held, silent = new Set()) => {
        const respond = (payload) => {
            if ((payload.cmd !== 510 && payload.cmd !== 511) || silent.has(payload.cmd)) return null;
            const group = payload.cmd === 511;
            const after = held.filter(([id, g]) => g === group && Number(id) > Number(payload.data.lastId));
            const rows = after.map(([id]) => row(id, { group }));
            return page(payload.cmd, rows, {
                lastActionId: rows.at(-1)?.msgId ?? payload.data.lastId,
                reqId: payload.data.reqId,
            });
        };
        return { respond, silent, held };
    };

    /** One DM and one group message stored, then a drop in which a group message is missed. */
    async function dropped(over = {}) {
        const [dm, before, missed, after] = [nextId(), nextId(), nextId(), nextId()];
        const srv = server([
            [dm, false],
            [before, true],
        ]);
        const d = daemon({ respond: srv.respond, timeoutMs: 40, ...over });
        await connectAndSettle(d);
        live(d.listener, row(dm, { group: false }), false);
        live(d.listener, row(before));
        d.listener.sent.length = 0;
        srv.held.push([missed, true], [after, true]);
        recordSyncGap(tsOf(before) + 1_000, tsOf(after) - 1_000, "reconnect-gap");
        return { d, srv, dm, before, missed, after };
    }

    it("a run waiting behind a long stage asks from before the gap, whatever came live meanwhile", async () => {
        const t = await dropped();
        const free = await t.d.lock.acquire("a long stage");
        t.d.listener.reconnect();
        t.d.listener.auth({ qCmds: QCMDS });
        live(t.d.listener, row(t.after));
        assert.ok(getMessageById(t.after), "the live message is stored at once, not held back");
        assert.equal(saved("511_1").id, t.before, "and the saved cursor still names the message before the gap");
        free();
        await t.d.heal.settled();
        assert.deepEqual(asked(t.d, 511), [t.before]);
        assert.ok(getMessageById(t.missed), "the message lost in the drop is back");
        assert.deepEqual(
            t.d.recovered.map((r) => r.msg.data.msgId),
            [t.missed],
            "only the missed one is handed on: the live one was announced when it came",
        );
        assert.deepEqual(pending(), []);
        assert.equal(saved("511_1").id, t.after, "drained: the cursor moves to the newest message");
    });

    it("a queue that failed is asked from the same place over several reconnects and a restart", async () => {
        const t = await dropped();
        t.srv.silent.add(511);
        const ids = [t.after];
        for (let i = 0; i < 2; i++) {
            t.d.listener.reconnect();
            await connectAndSettle(t.d);
            const id = nextId();
            ids.push(id);
            t.srv.held.push([id, true]);
            live(t.d.listener, row(id));
        }
        assert.deepEqual(asked(t.d, 511), [t.before, t.before]);
        assert.ok(pending().length > 0);

        // A restart: a new self-heal over the same database, and a server that answers again.
        t.srv.silent.clear();
        const again = daemon({ respond: t.srv.respond, timeoutMs: 40 });
        await connectAndSettle(again);
        assert.deepEqual(asked(again, 511), [t.before]);
        assert.ok(getMessageById(t.missed));
        assert.deepEqual(
            again.recovered.map((r) => r.msg.data.msgId),
            [t.missed, t.after],
            "what the first daemon stored live is not handed on again",
        );
        assert.deepEqual(pending(), []);
        assert.equal(saved("511_1").id, ids.at(-1));
    });

    it("a queue drained in one run and the other in the next close the gap between them", async () => {
        const t = await dropped();
        t.srv.silent.add(511);
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        // 510 was drained: live 1-1 messages move its cursor, past the gap.
        const dm2 = nextId();
        live(t.d.listener, row(dm2, { group: false }), false);
        assert.equal(saved("510_1").id, dm2);
        assert.equal(saved("511_1").id, t.before);

        t.srv.silent.clear();
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.deepEqual(asked(t.d, 510).at(-1), dm2);
        assert.deepEqual(pending(), [], "both queues brought all of the window, though not in the same run");
        assert.equal(saved("510_1").from, undefined, "claimed: the next run counts from its own cursor");
    });

    it("pages stored before a queue failed keep their progress, and the gap still closes from its start", async () => {
        const t = await dropped();
        const answers = [
            page(511, [row(t.missed)], { more: 1, lastActionId: t.missed }),
            null, // the second page never comes
        ];
        t.d.listener.respond = (p) => {
            if (p.cmd !== 511) return t.srv.respond(p);
            const body = answers.shift();
            if (body) body.data.reqId = p.data.reqId;
            return body ?? null;
        };
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.equal(saved("511_1").id, t.missed, "the cursor stands at the last page that was stored");
        assert.ok(pending().length > 0);

        t.d.listener.respond = t.srv.respond;
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.equal(asked(t.d, 511).at(-1), t.missed);
        assert.deepEqual(pending(), []);
    });

    it("with no saved cursor, the newest message at the handshake is the place, not one that came after it", async () => {
        const [before, missed, after] = [nextId(), nextId(), nextId()];
        storeLiveMessage(new GroupMessage(OWN, row(before)));
        const srv = server([
            [missed, true],
            [after, true],
        ]);
        const d = daemon({ respond: srv.respond });
        const free = await d.lock.acquire("a long stage");
        d.listener.auth({ qCmds: QCMDS });
        live(d.listener, row(after));
        free();
        await d.heal.settled();
        assert.deepEqual(asked(d, 511), [before]);
        assert.ok(getMessageById(missed));
    });

    it("first start, nothing stored: nothing is asked or held, and the first live message sets the cursor", async () => {
        const d = daemon();
        await connectAndSettle(d);
        assert.deepEqual(d.listener.sent, []);
        const first = nextId();
        live(d.listener, row(first));
        assert.equal(saved("511_1").id, first);
    });

    it("a queue the server resets starts over from there, and follows live messages again", async () => {
        const t = await dropped();
        const resetTo = nextId();
        let once = true;
        t.d.listener.respond = (p) => {
            if (p.cmd !== 511 || !once) return t.srv.respond(p);
            once = false;
            return page(511, [], { reqId: p.data.reqId, extra: { resetLastActionId: resetTo } });
        };
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.equal(saved("511_1").id, resetTo);
        const next = nextId();
        live(t.d.listener, row(next));
        assert.equal(saved("511_1").id, next);
        assert.ok(pending().length > 0, "the reset vouches for nothing before it");
    });

    it("an evict in a run that did not finish is not forgotten by the run that does", async () => {
        const t = await dropped({ groupRepair: false });
        const survivor = t.after;
        t.srv.held.length = 0;
        t.srv.silent.add(510);
        t.d.listener.respond = (p) =>
            p.cmd === 511 ? page(511, [row(survivor)], { evict: 1, reqId: p.data.reqId }) : t.srv.respond(p);
        t.d.listener.reconnect();
        await connectAndSettle(t.d);

        t.srv.silent.clear();
        t.d.listener.respond = t.srv.respond;
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.equal(getMessageById(t.missed), null);
        assert.ok(
            pending().some((g) => g.fromTs <= tsOf(t.missed) && g.toTs >= tsOf(t.missed)),
            "the message the server dropped lies in a window still named as missing",
        );
    });

    it("a drain that ends on a socket already replaced does not free the cursor for the new connection", async () => {
        const t = await dropped();
        let stage = null;
        const orig = t.srv.respond;
        t.d.listener.respond = (p, listener) => {
            const body = orig(p);
            if (p.cmd === 511 && !stage) {
                const off = t.d.tap.on(511, () => {
                    off?.();
                    if (stage) return;
                    // The answer is in; the socket drops and comes back before its rows are written, and another
                    // stage is next in line, so the new connection's own run has to wait.
                    stage = t.d.lock.acquire("a long stage");
                    queueMicrotask(() => {
                        listener.reconnect();
                        listener.auth({ qCmds: QCMDS });
                    });
                });
            }
            return body;
        };
        t.d.listener.reconnect();
        t.d.listener.auth({ qCmds: QCMDS });
        while (!stage) await sleep(1);
        const free = await stage;
        const cursor = saved("511_1").id;
        assert.equal(cursor, t.after, "the first run stored what it was given");
        const late = nextId();
        live(t.d.listener, row(late));
        assert.equal(saved("511_1").id, cursor, "the new connection's queue is not asked yet: still held");
        free();
        await t.d.heal.settled();
        assert.deepEqual(asked(t.d, 511), [t.before, t.after]);
        assert.equal(saved("511_1").id, late, "drained on the new connection: it moves on");
    });

    it("a message a catch-up brought is not announced again when Zalo also pushes it live", async () => {
        const t = await dropped();
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.ok(t.d.recovered.some((r) => r.msg.data.msgId === t.missed));
        const push = new GroupMessage(OWN, row(t.missed));
        assert.equal(t.d.heal.isRepeatedRepush(push), true);
        assert.equal(t.d.heal.isRepeatedRepush(new GroupMessage(OWN, row(nextId()))), false);
    });
});

/**
 * A server that keeps its queues and answers with what lies after `lastId`, `size` rows a page. `held` is
 * `[id, group]`, oldest first; a cmd in `silent` is not answered, one in `refused` is answered with an error.
 */
function keeping(held, { size = Infinity } = {}) {
    const srv = { held, silent: new Set(), refused: new Set() };
    srv.respond = ({ cmd, data }) => {
        if ((cmd !== 510 && cmd !== 511) || srv.silent.has(cmd)) return null;
        if (srv.refused.has(cmd)) return { error_code: 221, error_message: "too many requests", data: null };
        const group = cmd === 511;
        const after = srv.held.filter(([id, g]) => g === group && Number(id) > Number(data.lastId));
        const rows = after.slice(0, size).map(([id]) => row(id, { group }));
        return page(cmd, rows, {
            more: after.length > rows.length ? 1 : 0,
            lastActionId: rows.at(-1)?.msgId ?? data.lastId,
            reqId: data.reqId,
        });
    };
    return srv;
}
const askedFor = (d, cmd) =>
    queueRequests(d.listener)
        .filter((p) => p.cmd === cmd)
        .map((p) => p.data.lastId);
const savedCursor = (queueName) => JSON.parse(getSyncState(`offlineCursor:${queueName}`) ?? "null");
const idsIn = (items) => items.map((r) => r.msg.data.msgId);

describe("#86: a gap the position passed before the upgrade is asked for again, once", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    /**
     * What an engine before 4.1.0 left behind: messages stored before and after a drop, both positions past it, the
     * gap pending. `holds(all)` picks what the server still has of it all.
     */
    function passed({ holds = (all) => all, size, group = true, ...over } = {}) {
        const id = {};
        for (const k of ["dm0", "g0", "dm1", "g1", "lostDm", "lostG", "dm2", "g2"]) id[k] = nextId();
        const isGroup = (k) => k.includes("g") || k.includes("G");
        const all = Object.keys(id).map((k) => [id[k], isGroup(k)]);
        const srv = keeping(holds(all, id), { size });
        const d = daemon({ respond: srv.respond, ...over });
        for (const k of ["dm0", "g0", "dm1", "g1", "dm2", "g2"]) {
            if (k === "g2" && !group) continue;
            live(d.listener, row(id[k], { group: isGroup(k) }), isGroup(k));
        }
        recordSyncGap(tsOf(id.g1) + 6_000, tsOf(id.dm2) - 1_000, "reconnect-gap");
        return { d, srv, id };
    }

    it("the queue still holds it: stored, handed to nobody, closed, and the position stays", async () => {
        const t = passed();
        await connectAndSettle(t.d);
        assert.deepEqual([askedFor(t.d, 510), askedFor(t.d, 511)], [[t.id.dm2], [t.id.g2]]);
        assert.equal(getMessageById(t.id.lostG), null, "the normal catch-up asks after it");
        assert.equal(pending().length, 1);
        const kept = getMessageById(t.id.g1);
        const before = [savedCursor("510_1"), savedCursor("511_1")];
        t.d.listener.sent.length = 0;

        assert.equal(await t.d.fire(), OLD_GAP_DELAY_MS);
        assert.deepEqual([askedFor(t.d, 510), askedFor(t.d, 511)], [[t.id.dm0], [t.id.g0]]);
        for (const k of ["lostDm", "lostG"]) {
            assert.equal(JSON.parse(getMessageById(t.id[k]).raw_data).src, "offline", "marked as any recovered row");
        }
        assert.deepEqual(idsIn(t.d.old), [t.id.lostDm, t.id.lostG]);
        assert.deepEqual(t.d.recovered, [], "nothing for the agents, the Companion or the webhook");
        assert.deepEqual(pending(), []);
        assert.deepEqual([savedCursor("510_1"), savedCursor("511_1")], before);
        assert.deepEqual(getMessageById(t.id.g1), kept, "a stored row is left as it was");
        assert.deepEqual(t.d.waits, []);
        assert.equal(t.d.heal.queueAcks().held, false, "acknowledgements go on");
        assert.deepEqual(
            t.d.told.map((c) => [c.messages.length, c.pending.length]),
            [
                [0, 1],
                [2, 0],
            ],
        );
    });

    it("an empty or partial answer proves nothing: it stays pending, asked, and no restart asks again", async () => {
        for (const [what, holds, back] of [
            ["nothing at all", () => [], []],
            ["only what came after", (all) => all.slice(6), []],
            ["the lost ones, not the message before them", (all) => all.slice(4), ["lostDm", "lostG"]],
            ["one queue whole, one forgotten", (all) => all.filter(([, g]) => g), ["lostG"]],
        ]) {
            initDb(join(ROOT, `db${dbSeq++}.sqlite`));
            const t = passed({ holds });
            await connectAndSettle(t.d);
            const gaps = pending();
            await t.d.fire();
            assert.deepEqual(
                idsIn(t.d.old),
                back.map((k) => t.id[k]),
                what,
            );
            assert.deepEqual(pending(), gaps, what);
            const report = coverageReport();
            assert.match(report.pending[0].askedAgainAt, /^2\d{3}-/, what);
            assert.match(report.command, /zalo-agent sync --from/, "a sync is still offered");

            const again = daemon({ respond: t.srv.respond });
            await connectAndSettle(again);
            assert.deepEqual(again.waits, [], `${what}: once per gap, over a restart`);
        }
    });

    it("a queue that says it dropped items proves nothing, whatever came back", async () => {
        const t = passed();
        await connectAndSettle(t.d);
        t.d.listener.respond = (p) => {
            const body = t.srv.respond(p);
            if (p.cmd === 511) body.data.queueStatus["511_1"].evict = 1;
            return body;
        };
        await t.d.fire();
        assert.ok(getMessageById(t.id.lostG));
        assert.equal(pending().length, 1);
    });

    it("one message stored before the gap: asked from it, but nothing can prove the answer", async () => {
        const [g1, lost, g2] = [nextId(), nextId(), nextId()];
        const srv = keeping([g1, lost, g2].map((id) => [id, true]));
        const d = daemon({ respond: srv.respond });
        live(d.listener, row(g1));
        live(d.listener, row(g2));
        recordSyncGap(tsOf(g1) + 6_000, tsOf(g2) - 1_000, "reconnect-gap");
        await connectAndSettle(d);
        d.listener.sent.length = 0;
        await d.fire();
        assert.deepEqual([askedFor(d, 510), askedFor(d, 511)], [[], [g1]]);
        assert.ok(getMessageById(lost));
        assert.equal(pending().length, 1);
    });

    it("a quiet queue whose position never passed the gap is not asked twice", async () => {
        const t = passed({ group: false, holds: (all, id) => all.filter(([x]) => x !== id.g2) });
        await connectAndSettle(t.d);
        assert.deepEqual(askedFor(t.d, 511), [t.id.g1], "the normal catch-up asked it from before the gap");
        assert.ok(getMessageById(t.id.lostG));
        assert.deepEqual(idsIn(t.d.recovered), [t.id.lostG], "and hands on what it brought, as ever");
        t.d.listener.sent.length = 0;
        await t.d.fire();
        assert.deepEqual([askedFor(t.d, 510), askedFor(t.d, 511)], [[t.id.dm0], []]);
        assert.deepEqual(pending(), []);
    });

    it("it reads no further than the gap's end", async () => {
        const t = passed({ size: 1 });
        await connectAndSettle(t.d);
        for (let i = 0; i < 3; i++) {
            const id = nextId();
            t.srv.held.push([id, true]);
            live(t.d.listener, row(id));
        }
        t.d.listener.sent.length = 0;
        await t.d.fire();
        assert.deepEqual(askedFor(t.d, 511), [t.id.g0, t.id.g1, t.id.lostG], "g2 lies past the end");
        assert.deepEqual(pending(), []);
    });

    it("a message newer than the position is left to the live push, which announces it", async () => {
        const t = passed();
        await connectAndSettle(t.d);
        const fresh = nextId();
        t.srv.held.push([fresh, true]);
        await t.d.fire();
        assert.equal(getMessageById(fresh), null);
        const push = new GroupMessage(OWN, row(fresh));
        assert.equal(t.d.heal.isRepeatedRepush(push), false);
        live(t.d.listener, row(fresh));
        assert.equal(savedCursor("511_1").id, fresh);
        assert.deepEqual(pending(), []);
    });

    it("a recall applied long ago is not applied again", async () => {
        const recalled = [];
        const t = passed({ storeUndo: recording(recalled) });
        const undoOf = (target, id) =>
            row(id, { msgType: "chat.undo", content: { globalMsgId: Number(target), cliMsgId: 1, deleteMsg: 1 } });
        storeLiveUndo(new Undo(OWN, undoOf(t.id.g1, "1"), true));
        const kept = getMessageById(t.id.g1);
        assert.equal(kept.type, "deleted");
        await connectAndSettle(t.d);
        t.d.listener.respond = (p) => {
            const body = t.srv.respond(p);
            if (p.cmd === 511) body.data.groupMsgs.splice(2, 0, undoOf(t.id.g1, String(Number(t.id.g1) + 1)));
            return body;
        };
        await t.d.fire();
        assert.deepEqual(recalled, []);
        assert.deepEqual(getMessageById(t.id.g1), kept);
    });

    it("cut short, it is asked again on a later connection, a few times in all", async () => {
        const t = passed();
        for (let i = 0; i < OLD_GAP_TRIES; i++) {
            t.srv.silent.clear();
            t.d.listener.reconnect();
            await connectAndSettle(t.d);
            t.srv.silent.add(511);
            await t.d.fire();
            assert.deepEqual(t.d.waits, [], "a silent queue is not pressed on the same connection");
            assert.equal(pending().length, 1);
        }
        t.srv.silent.clear();
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.deepEqual(t.d.waits, []);
    });

    it("several gaps: the newest first, one at a time; what the server said it dropped is not asked for", async () => {
        const t = passed();
        const older = tsOf(t.id.dm1) + 6_000;
        recordSyncGap(older, older + 2_000, "startup-gap");
        recordSyncGap(tsOf(t.id.g1) + 6_500, tsOf(t.id.dm2) - 1_500, "queue-evicted:511_1");
        recordSyncGap(tsOf(t.id.g1) + 6_500, tsOf(t.id.dm2) - 1_500, "new-device");
        t.srv.held.length = 0;
        await connectAndSettle(t.d);
        t.d.listener.sent.length = 0;
        assert.equal(await t.d.fire(), OLD_GAP_DELAY_MS);
        assert.deepEqual(askedFor(t.d, 510), [t.id.dm0], "the newer gap");
        assert.equal(await t.d.fire(), OLD_GAP_PAUSE_MS);
        assert.equal(askedFor(t.d, 510).length, 2);
        assert.deepEqual(t.d.waits, []);
        assert.equal(pending().length, 4);
    });

    it("nothing is asked on a socket that is gone, or while a stage closes the gap", async () => {
        const t = passed();
        await connectAndSettle(t.d);
        t.d.listener.sent.length = 0;
        t.d.listener.reconnect(); // no handshake yet
        await t.d.fire();
        assert.deepEqual(queueRequests(t.d.listener), []);

        await connectAndSettle(t.d);
        t.d.listener.sent.length = 0;
        const free = await t.d.lock.acquire("a phone restore");
        const [wait] = t.d.waits.splice(0);
        wait.fn();
        await sleep(0);
        resolveSyncGap(getPendingSyncGaps()[0].id);
        free();
        await t.d.heal.settled();
        assert.deepEqual(queueRequests(t.d.listener), []);
    });
});

describe("#86: a catch-up that did not finish is tried again while the connection lasts", () => {
    before(() => assertSandboxed(CONFIG_DIR));

    async function silentGroupQueue() {
        const [before1, lost] = [nextId(), nextId()];
        const srv = keeping([
            [before1, true],
            [lost, true],
        ]);
        srv.silent.add(511);
        const d = daemon({ respond: srv.respond, timeoutMs: 20 });
        live(d.listener, row(before1));
        recordSyncGap(tsOf(before1) + 1_000, tsOf(lost) + 1_000, "reconnect-gap");
        await connectAndSettle(d);
        return { d, srv, before1, lost };
    }

    it("each wait is longer than the last, then it stops until the next connect", async () => {
        const t = await silentGroupQueue();
        const waited = [];
        while (t.d.waits.length) waited.push(await t.d.fire());
        assert.deepEqual(waited, RETRY_WAITS_MS);
        for (let i = 1; i < waited.length; i++) assert.ok(waited[i] >= 2 * waited[i - 1]);
        assert.deepEqual(askedFor(t.d, 511), Array(waited.length + 1).fill(t.before1), "always from before the gap");
        t.d.listener.reconnect();
        await connectAndSettle(t.d);
        assert.equal(t.d.waits[0].ms, RETRY_WAITS_MS[0], "a new connection counts from the start");
    });

    it("the queue answers on a later try: recovered as by any catch-up, and the gap closes", async () => {
        const t = await silentGroupQueue();
        t.srv.silent.clear();
        await t.d.fire();
        assert.deepEqual(idsIn(t.d.recovered), [t.lost]);
        assert.deepEqual(t.d.old, []);
        assert.deepEqual(pending(), []);
        assert.deepEqual(t.d.waits, []);
        assert.equal(t.d.heal.queueAcks().held, false);
    });

    it("not on a socket that dropped, and not after the server answered with an error", async () => {
        const t = await silentGroupQueue();
        t.d.listener.sent.length = 0;
        t.d.listener.reconnect(); // no handshake yet
        await t.d.fire();
        assert.deepEqual(queueRequests(t.d.listener), []);
        assert.deepEqual(t.d.waits, []);

        t.srv.silent.clear();
        t.srv.refused.add(511);
        await connectAndSettle(t.d);
        assert.deepEqual(askedFor(t.d, 511), [t.before1]);
        assert.deepEqual(t.d.waits, [], "left alone until the next connect");
        assert.equal(pending().length, 1);
    });
});
