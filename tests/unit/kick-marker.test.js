/**
 * The kick marker (src/core/kick-marker.js): what `fleet status` reads to say an account was kicked, not stopped.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    clearKickMarker,
    endedBy,
    endedByMarker,
    heldAtStart,
    kickFile,
    readKickMarker,
    readRevokedMarker,
    revokedFile,
    writeKickMarker,
    writeRevokedMarker,
} from "../../src/core/kick-marker.js";

describe("kick marker", () => {
    let dir;
    before(() => {
        assertSandboxed(CONFIG_DIR);
        dir = mkdtempSync(join(tmpdir(), "zalo-kick-"));
    });
    after(() => rmSync(dir, { recursive: true, force: true }));

    it("a start after a kick or a refused login stays off Zalo until a take-back (owner, 2026-12-09)", () => {
        const acc = mkdtempSync(join(tmpdir(), "zalo-held-"));
        try {
            assert.equal(heldAtStart(acc, { env: {} }), null, "no marker: an ordinary start");
            writeKickMarker(kickFile(acc), { via: "frame-3000", at: 7 });
            assert.deepEqual(heldAtStart(acc, { env: {} }), { state: "kicked", at: 7 });
            for (const v of ["1", "true", "YES"])
                assert.equal(heldAtStart(acc, { env: { ZALO_TAKE_BACK: v } }), null, `take-back ${v}`);
            assert.deepEqual(heldAtStart(acc, { env: { ZALO_TAKE_BACK: "0" } }), { state: "kicked", at: 7 });
            writeRevokedMarker(revokedFile(acc), { at: 9 });
            assert.deepEqual(heldAtStart(acc, { env: {} }), { state: "signed_out", at: 9 }, "the later end wins");
            clearKickMarker(kickFile(acc));
            assert.equal(heldAtStart(acc, { env: {} }), null, "a login or a QR add clears both");
        } finally {
            rmSync(acc, { recursive: true, force: true });
        }
    });

    it("round-trips a kick and forgets it", () => {
        const file = kickFile(dir);
        assert.equal(readKickMarker(file), null);
        assert.equal(writeKickMarker(file, { via: "error-600", reason: { kickoutSrc: 2 }, at: 5 }), true);
        assert.deepEqual(readKickMarker(file), { at: 5, via: "error-600", reason: { kickoutSrc: 2 } });
        clearKickMarker(file);
        assert.equal(readKickMarker(file), null);
        clearKickMarker(file); // twice is fine
    });

    it("reads a damaged marker as none", () => {
        const file = join(dir, "bad.json");
        writeFileSync(file, "{not json");
        assert.equal(readKickMarker(file), null);
        writeFileSync(file, JSON.stringify({ at: 1 }));
        assert.equal(readKickMarker(file), null);
    });

    it("never throws when it cannot write", () => {
        const blocker = join(dir, "a-file");
        writeFileSync(blocker, "x");
        assert.equal(writeKickMarker(join(blocker, "k.json"), { via: "x" }), false);
    });

    it("a refused login (exit 4) leaves revoked.json, and a login forgets it with the kick", () => {
        const acc = mkdtempSync(join(dir, "acc-"));
        assert.equal(endedByMarker(acc), null, "no marker: an ordinary stop");
        assert.equal(writeRevokedMarker(revokedFile(acc), { at: 7 }), true);
        assert.deepEqual(readRevokedMarker(revokedFile(acc)), { at: 7, via: "session-revoked" });
        assert.equal(endedByMarker(acc), "signed_out");
        // What a login, a QR add, a renewal and a connect call: both ends are forgotten.
        clearKickMarker(kickFile(acc));
        assert.equal(readRevokedMarker(revokedFile(acc)), null);
        assert.equal(endedByMarker(acc), null);
    });

    it("with both markers the later end wins", () => {
        const acc = mkdtempSync(join(dir, "both-"));
        writeKickMarker(kickFile(acc), { via: "frame-3000", at: 10 });
        writeRevokedMarker(revokedFile(acc), { at: 20 });
        assert.equal(endedByMarker(acc), "signed_out", "kicked, started again, then the saved login was refused");
        writeKickMarker(kickFile(acc), { via: "frame-3000", at: 30 });
        assert.equal(endedByMarker(acc), "kicked");
        assert.equal(endedBy(null, null), null);
        assert.equal(endedBy({ at: 1 }, null), "kicked");
        assert.equal(endedBy(null, { at: 1 }), "signed_out");
    });
});
