/**
 * A restore knows the account's own sender id from its profile: its messages are never looked up, so a rate limit
 * cannot leave them under the opaque id.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { SyncV2 } from "../../src/core/sync-v2/index.js";
import { createSenderResolver } from "../../src/core/sync-v2/senders.js";

assertSandboxed(CONFIG_DIR);

const OWN = "3000000000000000001";
const GID = "9A".repeat(16);
const OTHER = "7B".repeat(16);
const profile = { userId: OWN, globalId: GID, zaloName: "Me", displayName: "Me too" };

describe("the account's own sender in a restore", () => {
    it("is known at once and never asked for; others still are", async () => {
        const asked = [];
        const r = createSenderResolver({}, new Map(), {
            self: { globalId: GID, id: OWN, name: "Me" },
            sleep: async () => {},
            resolveUsers: async (_api, ids) => (asked.push(...ids), new Map()),
        });
        await r.prepare([{ senderId: GID }, { senderId: OTHER }]);
        assert.deepEqual(r.get(GID), { id: OWN, name: "Me" });
        assert.deepEqual([...new Set(asked)], [OTHER]);
        assert.equal(r.get(OTHER).id, OTHER);
    });

    it("is read from the profile; without one the restore goes on as before", async () => {
        const identity = (api) => SyncV2.prototype._selfIdentity.call({ api, accountName: OWN }, () => {});
        assert.deepEqual(await identity({ fetchAccountInfo: async () => ({ profile }) }), {
            globalId: GID,
            id: OWN,
            name: "Me",
        });
        assert.equal(await identity({ fetchAccountInfo: async () => ({ profile: { userId: OWN } }) }), null);
        assert.equal(await identity({ fetchAccountInfo: async () => Promise.reject(new Error("offline")) }), null);
        assert.equal(await identity({}), null);
    });

    it("an unusable identity is ignored", () => {
        const r = createSenderResolver({}, new Map(), { self: { globalId: GID, id: "" } });
        assert.deepEqual(r.get(GID), { id: GID, name: "" });
    });
});
