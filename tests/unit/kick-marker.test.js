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
    canTakeBack,
    clearKickMarker,
    endedBy,
    endedByMarker,
    heldAtStart,
    kickFile,
    readKickMarker,
    readRevokedMarker,
    revokedFile,
    writeClientCheckMarker,
    writeKickMarker,
    writeLockedMarker,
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

    it("an account Zalo locked leaves the marker with its code: held locked at start until a new login", () => {
        const acc = mkdtempSync(join(tmpdir(), "zalo-locked-"));
        try {
            assert.equal(writeLockedMarker(revokedFile(acc), { code: 210, at: 11 }), true);
            assert.deepEqual(readRevokedMarker(revokedFile(acc)), { at: 11, via: "account-locked", code: 210 });
            assert.equal(endedByMarker(acc), "locked", "not signed_out: a QR login alone does not fix it");
            assert.deepEqual(heldAtStart(acc, { env: {} }), { state: "locked", at: 11, code: 210 });
            assert.equal(heldAtStart(acc, { env: { ZALO_TAKE_BACK: "1" } }), null, "a take-back tries again");
            // A kick after the lock: the later end wins; a lock after a kick: locked.
            writeKickMarker(kickFile(acc), { via: "frame-3000", at: 12 });
            assert.equal(endedByMarker(acc), "kicked");
            writeLockedMarker(revokedFile(acc), { code: 212, at: 13 });
            assert.deepEqual(heldAtStart(acc, { env: {} }), { state: "locked", at: 13, code: 212 });
            // A refused login written over it is signed out again.
            writeRevokedMarker(revokedFile(acc), { at: 14 });
            assert.equal(endedByMarker(acc), "signed_out");
            writeLockedMarker(revokedFile(acc), { code: 210, at: 15 });
            clearKickMarker(kickFile(acc));
            assert.equal(heldAtStart(acc, { env: {} }), null, "a login or a QR add clears it");
        } finally {
            rmSync(acc, { recursive: true, force: true });
        }
    });

    it("a sign-in refused by Zalo's check is held under its own name, and a take-back brings it back", () => {
        const acc = mkdtempSync(join(tmpdir(), "zalo-check-"));
        try {
            assert.equal(canTakeBack(acc), false);
            assert.equal(writeClientCheckMarker(revokedFile(acc), { at: 11, code: 102 }), true);
            assert.deepEqual(heldAtStart(acc, { env: {} }), { state: "client_check_required", at: 11, code: 102 });
            assert.equal(canTakeBack(acc), true);
            clearKickMarker(kickFile(acc));
            assert.equal(heldAtStart(acc, { env: {} }), null);
            writeRevokedMarker(revokedFile(acc), { at: 12 });
            assert.equal(canTakeBack(acc), false, "a refused login needs a QR login instead");
        } finally {
            rmSync(acc, { recursive: true, force: true });
        }
    });

    it("endedBy reads the lock from the revoked marker's via", () => {
        assert.equal(endedBy(null, { at: 1, via: "account-locked", code: 210 }), "locked");
        assert.equal(endedBy(null, { at: 1, via: "session-revoked" }), "signed_out");
        assert.equal(endedBy({ at: 0, via: "x" }, { at: 1, via: "account-locked" }), "locked");
        assert.equal(endedBy({ at: 2, via: "x" }, { at: 1, via: "account-locked" }), "kicked");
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
