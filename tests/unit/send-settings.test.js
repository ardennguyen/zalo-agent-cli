/**
 * What a send takes from its conversation (src/zalo/custom/send-settings.js): the auto-delete time and a group's
 * visibility, read once, changed by a push, and never in the way of a send. Every id is fake.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TTL_MAX_AGE_MS, createSendSettings, settingsForSend } from "../../src/zalo/custom/send-settings.js";

const PEER = "300000000000000071";
const OTHER = "300000000000000072";
const DAY = 86400000;

function fake(answer) {
    const api = { asked: 0 };
    api.getAutoDeleteChat = async () => {
        api.asked++;
        return answer();
    };
    return api;
}
const list = () => ({ convers: [{ destId: PEER, isGroup: false, ttl: DAY }] });

describe("send settings", () => {
    it("gives the conversation's auto-delete time, asking once an hour", async () => {
        let now = 1;
        const api = fake(list);
        const settings = createSendSettings(api, { now: () => now });
        assert.deepEqual(await settings.of(PEER, false), { ttl: DAY, visibility: 0 });
        assert.equal((await settings.of(OTHER, false)).ttl, 0);
        assert.equal(api.asked, 1);
        now += TTL_MAX_AGE_MS;
        await settings.of(PEER, false);
        assert.equal(api.asked, 2);
    });

    it("keeps what the caller chose, 0 included, without asking", async () => {
        const api = fake(list);
        assert.equal((await createSendSettings(api).of(PEER, false, { ttl: 0 })).ttl, 0);
        assert.equal(api.asked, 0);
    });

    it("follows a change pushed by Zalo", async () => {
        const settings = createSendSettings(fake(list));
        await settings.of(PEER, false);
        settings.setTtl(PEER, false, 0);
        settings.setTtl(OTHER, false, DAY);
        assert.equal((await settings.of(PEER, false)).ttl, 0);
        assert.equal((await settings.of(OTHER, false)).ttl, DAY);
    });

    it("never holds up or fails a send: a refusal and silence both count as not set, and are asked again", async () => {
        const refused = fake(() => Promise.reject(new Error("no")));
        const settings = createSendSettings(refused);
        assert.equal((await settings.of(PEER, false)).ttl, 0);
        await settings.of(PEER, false);
        assert.equal(refused.asked, 2);
        const silent = createSendSettings(
            fake(() => new Promise(() => {})),
            { waitMs: 5 },
        );
        assert.equal((await silent.of(PEER, false)).ttl, 0);
    });

    it("a session without them sends what the caller gave", async () => {
        assert.deepEqual(await settingsForSend({ api: {} }, PEER, true, 5), { ttl: 5, visibility: 0 });
        assert.deepEqual(await settingsForSend({}, PEER, false), { ttl: 0, visibility: 0 });
    });
});
