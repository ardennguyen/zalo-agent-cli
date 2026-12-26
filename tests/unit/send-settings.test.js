/**
 * What a send takes from its conversation (src/zalo/custom/send-settings.js): the auto-delete time and a group's
 * visibility. An old auto-delete time is never used, and a Zalo that does not answer does not hold up every send.
 * Every id is fake.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { RETRY_MS, TTL_MAX_AGE_MS, createSendSettings, settingsForSend } from "../../src/zalo/custom/send-settings.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { conversationMethods } from "../../src/zalo/api/conversations.js";
import { attachControlEvents } from "../../src/core/control-events.js";

before(() => assertSandboxed(CONFIG_DIR));

const PEER = "300000000000000071";
const OTHER = "300000000000000072";
const GROUP = "300000000000000073";
const DAY = 86400000;

const list = (ttl = DAY) => ({ convers: [{ destId: PEER, isGroup: false, ttl }] });
const never = () => new Promise(() => {});

/** Settings on a fake session whose clock the test moves; `api.answer` and `api.group` are what Zalo says. */
function setup({ answer = list, waitMs = 5 } = {}) {
    const clock = { ms: 1_000_000 };
    const api = {
        asked: 0,
        groupsAsked: 0,
        answer,
        group: () => ({ gridInfoMap: { [GROUP]: { visibility: 2 } } }),
        getAutoDeleteChat: async () => (api.asked++, api.answer()),
        getGroupInfo: async () => (api.groupsAsked++, api.group()),
    };
    const settings = createSendSettings(api, { now: () => clock.ms, waitMs });
    api.sendSettings = settings;
    const ttl = async (id = PEER) => (await settings.of(id, false)).ttl;
    return { api, clock, settings, ttl };
}

/** A read the test answers by hand. */
function held() {
    let give;
    const promise = new Promise((resolve) => (give = resolve));
    return { answer: () => promise, give };
}

describe("send settings: the auto-delete time", () => {
    it("is the conversation's, read again after five minutes", async () => {
        const { api, clock, ttl } = setup();
        assert.equal(await ttl(), DAY);
        assert.equal(await ttl(OTHER), 0);
        assert.equal(api.asked, 1);
        assert.ok(TTL_MAX_AGE_MS <= 300_000, "a change made by another process is not seen for this long");
        clock.ms += TTL_MAX_AGE_MS;
        api.answer = () => list(0);
        assert.equal(await ttl(), 0);
        assert.equal(api.asked, 2);
    });

    it("keeps what the caller chose, 0 included, without asking", async () => {
        const { api, settings } = setup();
        assert.equal((await settings.of(PEER, false, { ttl: 0 })).ttl, 0);
        assert.equal(api.asked, 0);
    });

    it("an expired time is not used when the next read fails or does not answer", async () => {
        for (const bad of [() => Promise.reject(new Error("no")), never]) {
            const { api, clock, ttl } = setup();
            assert.equal(await ttl(), DAY);
            clock.ms += TTL_MAX_AGE_MS;
            api.answer = bad;
            assert.equal(await ttl(), 0);
        }
    });

    it("a change wins over the list, and over a read already under way", async () => {
        const { settings, ttl } = setup();
        await ttl();
        settings.setTtl(PEER, false, 0);
        settings.setTtl(OTHER, false, DAY);
        assert.deepEqual([await ttl(), await ttl(OTHER)], [0, DAY]);

        const read = held();
        const slow = setup({ answer: read.answer, waitMs: 1000 });
        const sending = slow.ttl();
        await new Promise(setImmediate);
        slow.settings.setTtl(PEER, false, 0);
        read.give(list(DAY));
        assert.equal(await sending, 0);
        assert.equal(await slow.ttl(), 0);
    });

    it("forget: the list is read again, and a read from before it does not count", async () => {
        const { api, settings, ttl } = setup();
        await ttl();
        api.answer = () => list(0);
        settings.forget();
        assert.equal(await ttl(), 0);
        assert.equal(api.asked, 2);

        const read = held();
        const slow = setup({ answer: read.answer, waitMs: 1000 });
        const sending = slow.ttl();
        await new Promise(setImmediate);
        slow.settings.forget();
        slow.api.answer = () => list(0);
        read.give(list(DAY));
        assert.equal(await sending, 0, "the old answer must not be used");
        assert.equal(slow.api.asked, 2);
    });

    it("a change with no readable time forgets instead of guessing", async () => {
        const { api, settings, ttl } = setup();
        await ttl();
        settings.setTtl(PEER, false, null);
        assert.equal(await ttl(), DAY);
        assert.equal(api.asked, 2);
    });

    it("updateAutoDeleteChat sets it itself; one that fails makes the list be read again", async () => {
        const { api, ttl } = setup();
        await ttl();
        let reply = async () => null;
        const { updateAutoDeleteChat } = conversationMethods({ api, ctx: {}, call: () => reply(), now: Date.now });
        await updateAutoDeleteChat(0, PEER, 0);
        assert.equal(await ttl(), 0);
        assert.equal(api.asked, 1);
        reply = async () => {
            throw new Error("socket hang up");
        };
        await assert.rejects(updateAutoDeleteChat(DAY, PEER, 0), /hang up/);
        await ttl();
        assert.equal(api.asked, 2);
    });

    it("a new connection and a dropped control queue forget it", async () => {
        const { api, ttl } = setup();
        const subs = new Map();
        const tap = { on: (cmd, fn) => (subs.set(cmd, fn), () => subs.delete(cmd)) };
        const h = attachControlEvents({ tap, getApi: () => api, log: () => {} });
        await ttl();
        subs.get(1)({ cmd: 1, data: {} });
        await ttl();
        assert.equal(api.asked, 2);
        subs.get(601)({ cmd: 601, data: { controls: [], queueStatus: { "603_1": { evict: 0 } } } });
        await ttl();
        assert.equal(api.asked, 2, "an ordinary control frame forgets nothing");
        subs.get(601)({ cmd: 601, data: { controls: [], queueStatus: { "603_1": { evict: 1 } } } });
        await ttl();
        assert.equal(api.asked, 3);
        h.stop();
        assert.equal(subs.size, 0);
    });
});

describe("send settings: a Zalo that does not answer", () => {
    it("holds up one send, not the ones after it, for a minute; the late answer is used", async () => {
        const read = held();
        const { api, ttl } = setup({ answer: read.answer, waitMs: 400 });
        const timed = async () => {
            const t = Date.now();
            const value = await ttl();
            return { value, ms: Date.now() - t };
        };
        const first = await timed();
        assert.equal(first.value, 0);
        assert.ok(first.ms >= 300, `the first send waits (${first.ms} ms)`);
        const second = await timed();
        assert.equal(second.value, 0);
        assert.ok(second.ms < 200, `the second does not (${second.ms} ms)`);
        assert.equal(api.asked, 1, "the read under way is left to finish");
        read.give(list());
        await new Promise(setImmediate);
        assert.equal(await ttl(), DAY);
    });

    it("a failed read is not repeated for a minute", async () => {
        const { api, clock, ttl } = setup({ answer: () => Promise.reject(new Error("no")) });
        await ttl();
        await ttl();
        assert.equal(api.asked, 1);
        clock.ms += RETRY_MS;
        api.answer = list;
        assert.equal(await ttl(), DAY);
        assert.equal(api.asked, 2);
    });

    it("the same for a group's visibility, across groups", async () => {
        const { api, clock, settings } = setup({ waitMs: 400 });
        const visibility = async (id = GROUP) => (await settings.of(id, true, { ttl: 0 })).visibility;
        const good = api.group;
        api.group = never;
        assert.equal(await visibility(), 0);
        const t = Date.now();
        assert.equal(await visibility(OTHER), 0);
        assert.equal(await visibility(), 0);
        assert.ok(Date.now() - t < 200, "no further send waits");
        assert.equal(api.groupsAsked, 2);
        clock.ms += RETRY_MS;
        api.group = good;
        assert.equal(await visibility(), 2);
        await visibility();
        assert.equal(api.groupsAsked, 3);
    });
});

describe("settingsForSend", () => {
    it("a session without them sends what the caller gave", async () => {
        assert.deepEqual(await settingsForSend({ api: {} }, PEER, true, 5), { ttl: 5, visibility: 0 });
        assert.deepEqual(await settingsForSend({}, PEER, false), { ttl: 0, visibility: 0 });
    });
});
