/**
 * The account's own messages the engine sent are never read as the owner typing on a device (open work 3.11): not
 * when another process of the engine on this machine sent them (a CLI `msg send` beside the daemon reports its client
 * ids, `/routing` `ownSent`), and not when a catch-up brings one back long after it was sent (the record of the engine's
 * client ids is kept for days, sealed in the account folder, across a restart).
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    CLI_SEND_WINDOW_MS,
    ENGINE_IDS_FILE,
    ENGINE_ID_TTL_MS,
    createEngineIds,
    ownMessageOrigin,
} from "../../src/mcp/self-messages.js";
import { reportOwnSends } from "../../src/core/daemon-channel.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const T0 = Date.parse("2026-12-14T08:00:00Z");
const DAY = 24 * 3600_000;
const dirOf = () => {
    mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true });
    return mkdtempSync(join(SANDBOX_CONFIG_DIR, "own-sends-"));
};

describe("the engine's client ids outlive a catch-up and a restart", () => {
    it("an id the engine sent with a week ago is still the engine's (the old record forgot it after an hour)", async () => {
        let t = T0;
        const engineIds = createEngineIds({ now: () => t });
        engineIds.note(4001);
        t += 7 * DAY;
        assert.equal(await ownMessageOrigin({ msgId: "m1", cliMsgId: "4001" }, { engineIds }), "engine");
        assert.ok(ENGINE_ID_TTL_MS >= 30 * DAY);
        t = T0 + ENGINE_ID_TTL_MS + 1;
        assert.equal(await ownMessageOrigin({ msgId: "m1", cliMsgId: "4001" }, { engineIds }), "device", "forgotten");
    });

    it("is kept sealed in the account folder: a new daemon reads it back", async () => {
        const dir = dirOf();
        const first = createEngineIds({ now: () => T0, accountDir: dir });
        first.note(4002);
        first.flush();
        assert.ok(existsSync(join(dir, ENGINE_IDS_FILE)));
        const again = createEngineIds({ now: () => T0 + DAY, accountDir: dir });
        assert.equal(await ownMessageOrigin({ msgId: "m2", cliMsgId: "4002" }, { engineIds: again }), "engine");
        assert.equal(await ownMessageOrigin({ msgId: "m3", cliMsgId: "4003" }, { engineIds: again }), "device");
    });

    it("a damaged file starts a new record instead of failing the daemon", () => {
        const dir = dirOf();
        writeFileSync(join(dir, ENGINE_IDS_FILE), "not sealed");
        const lines = [];
        const ids = createEngineIds({ accountDir: dir, log: (l) => lines.push(l) });
        assert.equal(ids.size(), 0);
        assert.match(lines.join("\n"), /cannot be read/);
    });
});

describe("a send by another process of the engine beside the daemon", () => {
    it("its reported ids are the engine's", async () => {
        const engineIds = createEngineIds({ now: () => T0 });
        assert.equal(engineIds.noteOther(["5001", "", null, "x".repeat(65)]), 1);
        assert.equal(await ownMessageOrigin({ msgId: "m4", cliMsgId: "5001" }, { engineIds }), "engine");
    });

    it("an echo that overtakes the report waits for it, only while such a process reported lately", async () => {
        let t = T0;
        const engineIds = createEngineIds({ now: () => t });
        // Nothing reported yet: no wait at all, the owner's device as before.
        const started = Date.now();
        assert.equal(await ownMessageOrigin({ msgId: "m5", cliMsgId: "5002" }, { engineIds, waitMs: 5000 }), "device");
        assert.ok(Date.now() - started < 1000, "no wait without a report");
        // A CLI reported a send: the next unknown echo waits, and the report landing after it makes it the engine's.
        engineIds.noteOther(["5003"]);
        const pending = ownMessageOrigin({ msgId: "m6", cliMsgId: "5004" }, { engineIds, waitMs: 5000 });
        setTimeout(() => engineIds.noteOther(["5004"]), 20);
        assert.equal(await pending, "engine", "before the fix: device");
        // One never reported is the owner's after the wait.
        assert.equal(await ownMessageOrigin({ msgId: "m7", cliMsgId: "5005" }, { engineIds, waitMs: 30 }), "device");
        // The window closes.
        t += CLI_SEND_WINDOW_MS + 1;
        assert.equal(engineIds.expecting(), false);
    });
});

describe("reportOwnSends (the CLI's side)", () => {
    const got = [];
    let server;
    let port;
    before(async () => {
        server = http.createServer((req, res) => {
            res.setHeader("connection", "close");
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                got.push({ path: req.url, body: JSON.parse(raw) });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, noted: 1 }));
            });
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        port = server.address().port;
    });
    after(() => {
        server.closeAllConnections?.();
        server.close();
    });
    const withChannel = () => {
        const dir = dirOf();
        writeFileSync(
            join(dir, "daemon-channel.json"),
            JSON.stringify({ pid: process.pid, port, token: "t".repeat(48) }),
        );
        return dir;
    };

    it("reports every client id the session gives to the running daemon, keeping the hook already there", async () => {
        const dir = withChannel();
        const seen = [];
        const api = { onClientId: (id) => seen.push(id) };
        // The channel names this test's own pid; a CLI is another process than the daemon.
        assert.equal(reportOwnSends(api, dir, { pid: -1 }), true);
        got.length = 0;
        api.onClientId(6001);
        for (let i = 0; i < 100 && !got.length; i++) await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(seen, [6001]);
        assert.equal(got.length, 1);
        assert.equal(got[0].path, "/routing");
        assert.deepEqual([got[0].body.action, got[0].body.msgIds], ["ownSent", ["6001"]]);
    });

    it("does nothing without a daemon, or inside the daemon itself", () => {
        const none = { onClientId: null };
        assert.equal(reportOwnSends(none, dirOf(), { pid: -1 }), false);
        assert.equal(none.onClientId, null);
        const inside = {};
        assert.equal(reportOwnSends(inside, withChannel(), { pid: process.pid }), false);
        assert.equal(inside.onClientId, undefined);
    });
});
