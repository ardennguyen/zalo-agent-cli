/**
 * Connected apps and API keys: last use (written at most hourly), the automatic clean-up (grants and registered
 * clients unused for 30 days, API keys for 90), the removals list and its audit lines (ids only), and a new sign-in of
 * the same app replacing its earlier one. Every time here is a faked clock.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, getAccountDir } from "../../src/core/credentials.js";
import { policyAuditFile } from "../../src/core/policy-store.js";
import { OAUTH_STATE_FILE, createOAuthStore, redirectSetKey } from "../../src/mcp/mcp-oauth.js";
import {
    createApiKey,
    createApiKeyChecker,
    listApiKeys,
    setApiKeyKeep,
    sweepApiKeys,
} from "../../src/core/api-keys.js";
import { ACCESS_REMOVALS_FILE, listRemovals, recordRemovals } from "../../src/core/access-removals.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-10T08:00:00.000Z");
let n = 0;
function account() {
    const id = String(1000000000000000900n + BigInt(n++));
    mkdirSync(getAccountDir(id), { recursive: true });
    return { id, dir: getAccountDir(id) };
}
/** A clock the test moves. */
function clock(start = T0) {
    let t = start;
    const now = () => t;
    now.add = (ms) => {
        t += ms;
    };
    return now;
}
const dynClient = (clientId, createdAt, extra = {}) => ({
    clientId,
    name: "Code Editor",
    authMethod: "none",
    redirectUris: ["http://127.0.0.1:40001/callback"],
    secretHash: null,
    createdAt: new Date(createdAt).toISOString(),
    lastUsedAt: null,
    ...extra,
});
const family = (store, cid, extra = {}) =>
    store.createFamily({
        cid,
        scp: "mcp:tools",
        aud: "https://mcp.example/mcp",
        iss: "https://mcp.example",
        accessExp: 0,
        refreshTtlSec: 30 * 24 * 3600,
        ...extra,
    }).fam;

describe("OAuth grants: last use, written at most once an hour", () => {
    it("touchFamily writes the grant's and its client's last use, then not again within the hour", () => {
        const { dir } = account();
        const now = clock();
        const store = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now });
        store.addClient(dynClient("dyn_a", T0));
        const fam = family(store, "dyn_a");
        assert.equal(store.listGrants()[0].lastUsedAt, null, "not used since it was approved");

        now.add(5 * 60_000);
        assert.equal(store.touchFamily(fam), true);
        const first = new Date(now()).toISOString();
        assert.equal(store.listGrants()[0].lastUsedAt, first);
        assert.equal(store.listClients()[0].lastUsedAt, first);

        now.add(30 * 60_000);
        assert.equal(store.touchFamily(fam), false, "a second use within the hour writes nothing");
        assert.equal(store.listGrants()[0].lastUsedAt, first);

        now.add(HOUR);
        assert.equal(store.touchFamily(fam), true);
        assert.equal(store.listGrants()[0].lastUsedAt, new Date(now()).toISOString());
        // Read back from disk by another store (as the access API does).
        const other = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now });
        assert.equal(other.listGrants()[0].lastUsedAt, new Date(now()).toISOString());
        assert.equal(
            Date.parse(other.listGrants()[0].removeAfter),
            Math.min(Date.parse(other.listGrants()[0].expiresAt), now() + 30 * DAY),
        );
    });
});

describe("OAuth clean-up after 30 days unused", () => {
    it("revokes unused grants, removes a registered client left with none, keeps clients made here and recent use", () => {
        const { dir } = account();
        const now = clock();
        const store = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now });
        store.addClient(dynClient("dyn_old", T0));
        store.addClient(dynClient("dyn_busy", T0, { name: "Other App" }));
        store.addClient(dynClient("dyn_never", T0, { name: "Probe" }));
        store.addClient({ ...dynClient("app_console", T0), name: "Console", source: "account", secretHash: "x" });
        const old = family(store, "dyn_old");
        const busyFamily = store.createFamily({
            cid: "dyn_busy",
            scp: "mcp:tools",
            aud: "https://mcp.example/mcp",
            iss: "https://mcp.example",
            accessExp: 0,
            refreshTtlSec: 30 * 24 * 3600,
        });
        const busy = busyFamily.fam;
        const mine = family(store, "app_console");
        store.touchClient("dyn_old");

        // The 7-day notice: removeAfter says when, before anything goes.
        now.add(23 * DAY);
        // In use: its app refreshes (each access token lives an hour) and calls /mcp.
        assert.equal(store.rotateRefresh(busyFamily.refreshToken, 30 * 24 * 3600).ok, true);
        store.touchFamily(busy);
        const grants = Object.fromEntries(store.listGrants().map((g) => [g.grantId, g]));
        assert.equal(Date.parse(grants[old].removeAfter), T0 + 30 * DAY);
        assert.equal(Date.parse(grants[old].removeAfter) - now(), 7 * DAY);
        const clients = Object.fromEntries(store.listClients().map((c) => [c.clientId, c]));
        assert.equal(Date.parse(clients.dyn_old.removeAfter), T0 + 30 * DAY);
        assert.equal(clients.app_console.removeAfter, null, "a client made here is never removed");
        assert.deepEqual(store.sweepUnused(), [], "nothing is due yet");

        now.add(7 * DAY + 60_000);
        const removed = store.sweepUnused();
        const ids = removed.map((r) => `${r.kind}:${r.id}`).sort();
        assert.deepEqual(ids, [`client:dyn_never`, `client:dyn_old`, `grant:${mine}`, `grant:${old}`].sort());
        for (const r of removed) assert.ok(["unused", "expired"].includes(r.reason), r.reason);
        assert.equal(removed.find((r) => r.id === old).name, "Code Editor");

        const left = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now });
        assert.deepEqual(
            left.listGrants().map((g) => g.grantId),
            [busy],
            "the grant used 7 days ago stays",
        );
        assert.deepEqual(
            left
                .listClients()
                .map((c) => c.clientId)
                .sort(),
            ["app_console", "dyn_busy"],
        );
    });

    it("a client_credentials token that ran out goes without a removal entry", () => {
        const { dir } = account();
        const now = clock();
        const store = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now });
        store.createFamily({
            cid: "backend",
            scp: "mcp:tools",
            aud: "a",
            iss: "i",
            accessExp: Math.floor(now() / 1000) + 3600,
        });
        const families = () => Object.keys(JSON.parse(readFileSync(join(dir, OAUTH_STATE_FILE), "utf8")).families);
        assert.equal(families().length, 1);
        now.add(2 * HOUR);
        assert.deepEqual(store.sweepUnused(), []);
        assert.equal(families().length, 0);
    });
});

describe("Signing in again with the same app", () => {
    it("finds the app's client again (a loopback redirect on any port), never a confidential or another one", () => {
        const { dir } = account();
        const store = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now: clock() });
        store.addClient(dynClient("dyn_one", T0));
        store.addClient(dynClient("dyn_secret", T0, { secretHash: "h", authMethod: "client_secret_post" }));
        const again = store.reusableClient({ name: "Code Editor", redirectUris: ["http://127.0.0.1:52999/callback"] });
        assert.equal(again?.clientId, "dyn_one");
        assert.equal(store.reusableClient({ name: "Other", redirectUris: ["http://127.0.0.1:1/callback"] }), null);
        assert.equal(store.reusableClient({ name: "Code Editor", redirectUris: ["http://127.0.0.1:1/other"] }), null);
        assert.equal(store.reusableClient({ name: "", redirectUris: ["http://127.0.0.1:1/callback"] }), null);
        assert.equal(
            redirectSetKey(["https://a.example/cb", "http://localhost:1/cb"]),
            redirectSetKey(["http://localhost:2/cb", "https://a.example/cb"]),
        );
        assert.notEqual(redirectSetKey(["https://a.example:1/cb"]), redirectSetKey(["https://a.example:2/cb"]));
    });

    it("the new grant replaces the client's earlier grant for the same agent only", () => {
        const { dir } = account();
        const store = createOAuthStore({ file: join(dir, OAUTH_STATE_FILE), now: clock() });
        store.addClient(dynClient("dyn_one", T0));
        const first = family(store, "dyn_one");
        const forDev = family(store, "dyn_one", { agt: "dev" });
        const second = family(store, "dyn_one");
        const removed = store.replaceEarlierGrants(second);
        assert.deepEqual(
            removed.map((r) => [r.id, r.reason]),
            [[first, "replaced"]],
        );
        assert.deepEqual(
            store
                .listGrants()
                .map((g) => g.grantId)
                .sort(),
            [forDev, second].sort(),
        );
    });
});

describe("API keys: last use and the 90-day clean-up", () => {
    it("a key's use is written at most hourly; unused for 90 days it is revoked, unless kept", () => {
        const { dir } = account();
        const now = clock();
        const used = createApiKey(dir, { label: "crm sync", now: now() });
        const idle = createApiKey(dir, { label: "old script", now: now() });
        const kept = createApiKey(dir, { label: "service", keep: true, now: now() });
        assert.equal(kept.keep, true);
        assert.equal(kept.removeAfter, null);
        const checker = createApiKeyChecker(dir, { now });

        now.add(10 * DAY);
        assert.ok(checker.identify(used.key));
        const at = new Date(now()).toISOString();
        assert.equal(listApiKeys(dir, { now: now() }).find((k) => k.keyId === used.keyId).lastUsedAt, at);
        now.add(10 * 60_000);
        assert.ok(checker.identify(used.key));
        assert.equal(
            listApiKeys(dir, { now: now() }).find((k) => k.keyId === used.keyId).lastUsedAt,
            at,
            "not written again within the hour",
        );

        now.add(80 * DAY - 10 * 60_000 - 60_000);
        assert.deepEqual(sweepApiKeys(dir, { now: now() }), [], "89 days and 23 hours: nothing yet");
        now.add(2 * 60_000);
        const removed = sweepApiKeys(dir, { now: now() });
        assert.deepEqual(
            removed.map((r) => [r.kind, r.id, r.reason, r.name]),
            [["apiKey", idle.keyId, "unused", "old script"]],
        );
        assert.deepEqual(
            listApiKeys(dir, { now: now() })
                .map((k) => k.keyId)
                .sort(),
            [used.keyId, kept.keyId].sort(),
        );
        assert.equal(checker.identify(idle.key), null, "the revoked key no longer opens the server");

        // keep can be taken back: then the kept key, never used, is due at once.
        setApiKeyKeep(dir, kept.keyId, false);
        assert.deepEqual(
            sweepApiKeys(dir, { now: now() }).map((r) => r.id),
            [kept.keyId],
        );
    });
});

describe("The removals list and its audit lines", () => {
    it("lists newest first, audits ids only, and drops entries after 90 days", () => {
        const { id, dir } = account();
        const now = clock();
        recordRemovals(
            dir,
            [
                {
                    kind: "grant",
                    id: "a".repeat(24),
                    reason: "unused",
                    clientId: "dyn_x",
                    name: "Secret App Name",
                    agent: "dev",
                    lastUsedAt: null,
                },
            ],
            { now: now() },
        );
        now.add(DAY);
        recordRemovals(dir, [{ kind: "apiKey", id: "0123456789ab", reason: "unused", name: "Old Label" }], {
            now: now(),
        });
        const list = listRemovals(dir, { now: now() });
        assert.deepEqual(
            list.map((r) => [r.kind, r.id, r.reason]),
            [
                ["apiKey", "0123456789ab", "unused"],
                ["grant", "a".repeat(24), "unused"],
            ],
        );
        assert.equal(list[1].name, "Secret App Name", "the console gets the app's name to say what went");
        const lines = readFileSync(policyAuditFile(), "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l))
            .filter((e) => e.target === `account:${id}`);
        assert.deepEqual(
            lines.map((e) => [e.op, e.id, e.result]),
            [
                ["oauth.grant.autoRevoke", "a".repeat(24), "applied"],
                ["apiKey.autoRevoke", "0123456789ab", "applied"],
            ],
        );
        for (const e of lines) {
            assert.equal(JSON.stringify(e).includes("Secret App Name"), false);
            assert.equal(JSON.stringify(e).includes("Old Label"), false);
        }
        assert.ok(existsSync(join(dir, ACCESS_REMOVALS_FILE)));
        assert.equal(listRemovals(dir, { now: now() + 91 * DAY }).length, 0);
    });
});
