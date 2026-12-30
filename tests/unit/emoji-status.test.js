/**
 * The emoji status people show beside the picture (src/core/emoji-status.js) and the control that says one changed.
 * Every id, address and word is invented; nothing goes to a network.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    emojiStatusFields,
    noteEmojiStatus,
    onEmojiStatuses,
    refreshEmojiStatuses,
    resetEmojiStatuses,
} from "../../src/core/emoji-status.js";
import { attachControlEvents, describeControlEvent } from "../../src/core/control-events.js";
import { createClientEvents } from "../../src/mcp/client-events.js";
import { MessageBuffer } from "../../src/mcp/message-buffer.js";

const OWN = "1001";
const ANN = "1002";
const BEN = "1003";
const T0 = 1_750_000_000_000;
const HOUR = 3_600_000;
/** The pause after a read that failed. */
const FAILED_MS = 5 * 60_000;

const session = (emoji_status = { enable: 1 }) => ({
    getOwnId: () => OWN,
    getContext: () => ({ settings: { features: { emoji_status } } }),
});
const status = (who, more = {}) => ({
    emojiStatusId: `s-${who}`,
    noisedOwnerId: who,
    emojiId: 7,
    caption: "Away",
    createdTime: T0,
    duration: HOUR,
    ...more,
});
/** A stand-in for the two reads, which counts them. */
function zalo(pages) {
    const asked = [];
    return {
        asked,
        readAll: async (_api, name) => {
            asked.push(name);
            const page = pages.shift();
            if (page instanceof Error) throw page;
            return { data: { type: 3, expireTime: 600, ...page }, paging: { complete: true } };
        },
        read: async (_api, name) => {
            asked.push(name);
            return { expireTime: 600, config: { emojis: [{ id: 7, thumb: "https://example.invalid/7.png" }] } };
        },
    };
}
const ANN_SHOWN = {
    emoji: "7",
    pictureUrl: "https://example.invalid/7.png",
    text: "Away",
    endsAt: new Date(T0 + HOUR).toISOString(),
};

before(() => assertSandboxed(SANDBOX_CONFIG_DIR));
beforeEach(() => resetEmojiStatuses());
after(() => resetEmojiStatuses());

describe("the statuses of friends", () => {
    it("asks nothing, and says nothing, where Zalo has it switched off", async () => {
        // null: the settings of the login do not name it at all.
        for (const setting of [{ enable: 0 }, {}, null]) {
            const z = zalo([{ emojiStatuses: [status(ANN)] }]);
            await refreshEmojiStatuses(session(setting), z);
            assert.deepEqual(z.asked, []);
            assert.deepEqual(emojiStatusFields(session(setting), ANN, T0), {});
        }
    });

    it("shows a person's until its time is over, null for one who has none, and nothing before the list was read", async () => {
        const z = zalo([{ emojiStatuses: [status(ANN)] }]);
        assert.deepEqual(emojiStatusFields(session(), ANN, T0), {});
        await refreshEmojiStatuses(session(), { ...z, now: () => T0 });
        assert.deepEqual(emojiStatusFields(session(), ANN, T0), { emojiStatus: ANN_SHOWN });
        assert.deepEqual(emojiStatusFields(session(), BEN, T0), { emojiStatus: null });
        assert.deepEqual(emojiStatusFields(session(), ANN, T0 + HOUR), { emojiStatus: null });
        assert.deepEqual(emojiStatusFields(session(), "0", T0), {}, "the list does not name the account itself");
    });

    it("reads again only when Zalo's time is over, once for all who ask, and tells when something changed", async () => {
        let told = 0;
        onEmojiStatuses(() => told++);
        const z = zalo([{ emojiStatuses: [status(ANN)] }, { emojiStatuses: [status(ANN)] }, { emojiStatuses: [] }]);
        const at = (ms) => ({ ...z, now: () => T0 + ms });
        await Promise.all([refreshEmojiStatuses(session(), at(0)), refreshEmojiStatuses(session(), at(0))]);
        await refreshEmojiStatuses(session(), at(599_000));
        assert.deepEqual([z.asked.length, told], [2, 1]);
        await refreshEmojiStatuses(session(), at(600_000));
        assert.equal(told, 1, "the same list again is no news");
        await refreshEmojiStatuses(session(), at(1_200_000));
        assert.equal(told, 2);
        assert.deepEqual(emojiStatusFields(session(), ANN, T0), { emojiStatus: null });
    });

    it("keeps what it holds when Zalo says nothing changed or a read fails, and waits before it tries again", async () => {
        const z = zalo([{ emojiStatuses: [status(ANN)] }, { type: 1 }, new Error("down"), { emojiStatuses: [] }]);
        const at = (ms) => ({ ...z, now: () => T0 + ms });
        await refreshEmojiStatuses(session(), at(0));
        await refreshEmojiStatuses(session(), at(600_000));
        await refreshEmojiStatuses(session(), at(1_200_000));
        const asked = z.asked.length;
        await refreshEmojiStatuses(session(), at(1_260_000));
        assert.equal(z.asked.length, asked);
        assert.deepEqual(emojiStatusFields(session(), ANN, T0), { emojiStatus: ANN_SHOWN });
    });
});

describe("the control `emoji_status`", () => {
    const push = (action, s) => ({ userId: s.noisedOwnerId, action, status: s, waitSec: null });

    it("sets and removes the account's own, a removal only of the status it names", () => {
        const api = session();
        noteEmojiStatus(api, push("set", status(OWN)), T0);
        assert.equal(emojiStatusFields(api, "0", T0).emojiStatus.text, "Away");
        noteEmojiStatus(api, push("removed", status(OWN, { emojiStatusId: "older" })), T0);
        assert.equal(emojiStatusFields(api, OWN, T0).emojiStatus.text, "Away");
        assert.deepEqual(noteEmojiStatus(api, push("removed", status(OWN)), T0), { emojiStatus: null });
        assert.deepEqual(emojiStatusFields(api, OWN, T0), { emojiStatus: null });
    });

    it("lets the list be read again a little later, never within a minute of the last read nor in the pause after a failure", async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        let clock = T0;
        const pass = async (ms) => {
            clock += ms;
            t.mock.timers.tick(ms);
            for (let i = 0; i < 20; i++) await Promise.resolve();
        };
        const api = session();
        const z = zalo([{ emojiStatuses: [] }, { emojiStatuses: [] }, new Error("down"), { emojiStatuses: [] }]);
        const how = { ...z, now: () => clock };
        const pushed = () => noteEmojiStatus(api, push("set", status(ANN)), clock, how);
        const reads = () => z.asked.filter((name) => name === "emoji-status-friends").length;
        pushed();
        await pass(10_000);
        assert.equal(reads(), 0, "nobody asked for it before");
        await refreshEmojiStatuses(api, how);
        pushed();
        await pass(59_000);
        pushed();
        assert.equal(reads(), 1);
        await pass(1_000);
        assert.equal(reads(), 2);

        await pass(120_000);
        pushed();
        await pass(4_000);
        assert.equal(reads(), 2);
        await pass(1_000);
        assert.equal(reads(), 3, "this one fails");
        pushed();
        await pass(FAILED_MS - 1_000);
        assert.equal(reads(), 3);
        await pass(1_000);
        assert.equal(reads(), 4);
    });

    it("becomes one event, for `listen` and for a chat client", () => {
        const subs = new Map();
        const tap = { on: (cmd, fn) => (subs.set(cmd, fn), () => subs.delete(cmd)) };
        const events = [];
        attachControlEvents({
            tap,
            ownId: OWN,
            getApi: () => session(),
            onEvent: (e) => events.push(e),
            log: () => {},
        });
        const now = Date.now();
        const control = (id, act, data) => ({
            content: { act_type: "emoji_status", act, act_id: id, data },
            actionId: id,
        });
        subs.get(601)({
            cmd: 601,
            data: {
                controls: [
                    control("1", "add", { emojiStatus: status(ANN, { createdTime: now }), debounceTime: 5 }),
                    control("2", "delete", { emojiStatus: status(ANN, { createdTime: now }) }),
                    control("3", "other", { emojiStatus: status(ANN) }),
                    control("4", "add", {}),
                ],
            },
        });
        assert.deepEqual(
            events.map((e) => [e.event, e.action, e.userId, e.emojiStatus?.text ?? null]),
            [
                ["emoji_status", "set", ANN, "Away"],
                ["emoji_status", "removed", ANN, null],
            ],
        );
        assert.match(describeControlEvent(events[0]), /Emoji status set: 1002 "Away"/);

        for (const [hidden, count] of [
            [false, 2],
            [true, 0],
        ]) {
            const buffer = new MessageBuffer();
            const client = createClientEvents({
                buffer,
                enabled: () => true,
                ownId: OWN,
                watches: () => true,
                hiddenMode: () => "exclude",
                isHidden: () => hidden,
            });
            for (const e of events) client.control(e);
            const told = buffer.read(null, 0, null, { clientEvents: true }).messages;
            assert.equal(told.length, count);
            if (count) assert.deepEqual([told[0].type, told[0].userId, told[0].isSelf], ["emoji_status", ANN, false]);
        }
    });
});
