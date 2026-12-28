/**
 * src/core/conversation-state.js: what the owner set on a conversation, read again after a handshake, kept current from
 * the 601 controls, and shown with a list (zalo_list_conversations `include: ["state"]`). Ids and names are invented.
 */
import { SANDBOX_HOME } from "../helpers/sandbox.js";
import { harness, sessionOk } from "../helpers/web-call.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { storedBlockSharing } from "../../src/core/block-sharing.js";
import { getConvState, getSyncState, initDb, upsertConvState, upsertThread } from "../../src/core/db.js";
import {
    conversationStateReader,
    createConversationStateSync,
    isArchived,
    muteDetails,
    muteUntil,
    noteConversationState,
} from "../../src/core/conversation-state.js";
import { muteDuration } from "../../src/core/conversation-actions.js";

const G = "4123456789012345678";
const G2 = "3000000000000000002";
const U = "7000000000000000003";
const nowS = () => Math.round(Date.now() / 1000);

const opened = [];
const syncs = [];
beforeEach(() => {
    for (const s of syncs.splice(0)) s.stop();
    opened.push(initDb(join(mkdtempSync(join(SANDBOX_HOME, "conv-state-")), "zalo.sqlite")));
    upsertThread({ threadId: G, type: "group", name: "Team", lastUpdate: 3 });
    upsertThread({ threadId: G2, type: "group", name: "Team 2", lastUpdate: 2 });
    upsertThread({ threadId: U, type: "dm", name: "Lan", lastUpdate: 1 });
});
after(() => {
    for (const s of syncs) s.stop();
    for (const h of opened) {
        try {
            h.close();
        } catch {
            /* already closed */
        }
    }
});

/** An account's lists; each may be replaced. The list of conversations that block sharing is a raw request. */
const account = (over = {}) => ({
    ...harness(() => sessionOk({ convers: [{ destId: G2, isGroup: 1, isActor: 1 }] })).api,
    getOwnId: () => "100",
    getPinConversations: async () => ({ conversations: [`g${G2}`], otherTabConvs: [`g${G}`] }),
    getUnreadMark: async () => ({ data: { convsGroup: [], convsUser: [{ id: U, ts: 5 }] } }),
    getArchivedChatList: async () => ({ items: [{ id: G, type: 1 }], version: 9 }),
    getMute: async () => ({
        chatEntries: [{ id: U, duration: -1, systemTime: 1 }],
        groupChatEntries: [{ id: G, duration: 3600, systemTime: nowS() - 7200, currentTime: nowS() }],
    }),
    getLabels: async () => ({
        labelData: [{ id: 2, text: "VIP", color: "#0068FF", emoji: "", conversations: [`g${G}`, U] }],
        version: 4,
    }),
    getAutoDeleteChat: async () => ({ convers: [{ destId: U, isGroup: false, ttl: 86400000 }] }),
    ...over,
});

/** A running sync on a fake tap: `push(cmd, data)` is a frame, `changes` what consumers were told. */
function running(api, opts = {}) {
    const subs = new Map();
    const changes = [];
    const tap = {
        on(cmd, fn) {
            subs.set(cmd, [...(subs.get(cmd) ?? []), fn]);
            return () => {};
        },
    };
    const logs = [];
    const sync = createConversationStateSync({
        tap,
        getApi: () => api,
        onChange: (c) => changes.push(c),
        log: (l) => logs.push(l),
        delayMs: 1,
        rereadMs: 1,
        gapMs: 0,
        ...opts,
    });
    syncs.push(sync);
    const push = (cmd, data) => (subs.get(cmd) ?? []).forEach((fn) => fn({ cmd, data }));
    const control = (act_type, act, data, ts) => push(601, { controls: [{ content: { act_type, act, data, ts } }] });
    return { sync, changes, logs, push, control };
}
const until = async (ok) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), "in time");
};

describe("the stored state of a conversation", () => {
    it("is unknown until the lists were read, then complete for every conversation", async () => {
        assert.deepEqual(conversationStateReader()(G), {});
        const { sync, logs } = running(account());
        await sync.refresh();
        assert.deepEqual(logs, []);
        const of = conversationStateReader();
        const vip = { id: 2, name: "VIP", color: "#0068FF", emoji: null };
        // A mute whose time ran out is not one.
        assert.deepEqual(of(G), {
            archived: true,
            mutedUntil: null,
            labels: [vip],
            markedUnread: false,
            autoDeleteTtl: 0,
        });
        assert.deepEqual(of(U), {
            archived: false,
            mutedUntil: -1,
            labels: [vip],
            markedUnread: true,
            autoDeleteTtl: 86400000,
        });
        assert.deepEqual(of(G2).labels, []);
    });

    it("says what a mute lets through, while it lasts", async () => {
        const muted = (id, duration, advanced) => ({
            id,
            duration,
            systemTime: nowS() - 7200,
            currentTime: nowS(),
            advanced,
        });
        const { sync } = running(
            account({
                getMute: async () => ({
                    chatEntries: [],
                    groupChatEntries: [
                        muted(G, -1, { groupMention: 2, reminder: 2 }),
                        muted(G2, 60, { groupMention: 3, reminder: 1 }),
                    ],
                }),
            }),
        );
        await sync.refresh(["muted"]);
        const of = conversationStateReader();
        assert.deepEqual([of(G).muteExcept, of(G2).muteExcept], [["me", "reminders"], undefined]);
    });

    it("keeps the pins of both tabs", async () => {
        const { sync } = running(account());
        await sync.refresh(["pins"]);
        // Red when only the main tab's list is read: a pinned archived chat reads as unpinned.
        assert.equal(getConvState(G).pinned, 1);
        assert.ok(getConvState(G2).pinnedAt > getConvState(G).pinnedAt);
    });

    it("repairs pins an earlier version stored upside down, after a handshake and with no phone sync", async () => {
        upsertConvState({ threadId: G, pinned: true, pinnedAt: 1000 });
        upsertConvState({ threadId: G2, pinned: true, pinnedAt: 1001 });
        const { push } = running(
            account({ getPinConversations: async () => ({ conversations: [`g${G}`, `g${G2}`] }) }),
        );
        push(1, {});
        await until(() => getConvState(G).pinnedAt > getConvState(G2).pinnedAt);
    });

    it("clears what a list no longer has, and keeps what a failed one said", async () => {
        const lists = account();
        const { sync, changes, logs } = running(lists);
        await sync.refresh();
        changes.length = 0;
        lists.getArchivedChatList = async () => ({ items: [], version: 10 });
        lists.getMute = async () => {
            throw new Error("refused");
        };
        lists.getLabels = async () => null;
        await sync.refresh();
        assert.deepEqual(changes, [{ threadId: G, threadType: "group", archived: false }]);
        assert.equal(conversationStateReader()(U).mutedUntil, -1);
        assert.equal(conversationStateReader()(U).labels.length, 1);
        assert.equal(logs.length, 2);
    });

    it("reads the lists again after a handshake, but not after every one", async () => {
        let reads = 0;
        const { push } = running(account({ getAutoDeleteChat: async () => (reads++, { convers: [] }) }));
        push(1, {});
        await until(() => getSyncState("convStateRead:autoDelete") !== null);
        await new Promise((r) => setTimeout(r, 10));
        push(1, {});
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(reads, 1);
    });

    it("reads a list again when a change arrived while it was being read", async () => {
        let round = 0;
        const lists = account();
        const { sync, control } = running(lists);
        lists.getMute = async () => {
            round++;
            if (round > 1) return { chatEntries: [], groupChatEntries: [] };
            control("mute", "unset", { toId: U, muteType: 1, systemTime: nowS() });
            return { chatEntries: [{ id: U, duration: -1, systemTime: 1 }], groupChatEntries: [] };
        };
        await sync.refresh(["muted"]);
        // Red when the first answer, older than the change, is what is stored.
        assert.equal(round, 2);
        assert.equal(conversationStateReader()(U).mutedUntil, null);
    });
});

describe("changes made on another device", () => {
    it("a mute and an auto-delete time are stored from the control itself, and told once", async () => {
        const { changes, control } = running(account());
        const at = nowS();
        control("mute", "set", { toId: G, muteType: 2, duration: 3600, startTime: at, systemTime: at });
        control("conv_settings", "update_ttl", { threadId: U, isGroup: false, ttl: 604800000 });
        control("conv_settings", "update_ttl", { threadId: U, isGroup: false, ttl: 604800000 });
        assert.deepEqual(changes, [
            { threadId: G, threadType: "group", mutedUntil: (at + 3600) * 1000 },
            { threadId: U, threadType: "dm", autoDeleteTtl: 604800000 },
        ]);
    });

    it("block sharing is kept, by whom, and told by the control's own event only", async () => {
        const { sync, changes, control } = running(account());
        await sync.refresh(["blockSharing"]);
        assert.deepEqual(changes, [{ threadId: G2, threadType: "group", blockSharing: true }]);
        assert.equal(storedBlockSharing().get(G2).byMe, true);
        changes.length = 0;
        const at = Date.now() + 1000;
        const change = (d) => control("conv_settings", "update_block_sharing", { isGroup: 0, ts: at, ...d }, at);
        change({ threadId: U, isEnabled: 1, fromId: "200" });
        assert.equal(storedBlockSharing().get(U)?.byMe, false);
        assert.deepEqual(changes, []);
    });

    it("a replayed control older than the list says nothing", async () => {
        const { sync, changes, control } = running(account());
        await sync.refresh(["muted"]);
        changes.length = 0;
        control("mute", "unset", { toId: U, muteType: 1, systemTime: nowS() - 86400 });
        assert.deepEqual(changes, []);
        assert.equal(conversationStateReader()(U).mutedUntil, -1);
    });

    it("a label or archive change reads that list again", async () => {
        const { changes, control } = running(account());
        control("label_convers", "update", null);
        control("archived_chat", "update", { version: 10, actionType: 0, items: [{ id: G, type: 1 }] });
        await until(() => changes.some((c) => c.archived) && changes.filter((c) => c.labels).length === 2);
        assert.deepEqual(
            changes.find((c) => c.threadId === U),
            {
                threadId: U,
                threadType: "dm",
                labels: [{ id: 2, name: "VIP", color: "#0068FF", emoji: null }],
            },
        );
    });
});

describe("changes made by this process", () => {
    it("are stored and told at once", () => {
        const { changes } = running(account());
        noteConversationState({ threadId: U, threadType: "dm", archived: true });
        noteConversationState({ threadId: U, threadType: "dm", archived: true });
        noteConversationState({ threadId: U, threadType: "dm", pinned: true });
        assert.equal(changes.length, 2);
        assert.deepEqual(changes[0], { threadId: U, threadType: "dm", archived: true });
        assert.equal(changes[1].pinned, true);
        assert.equal(getConvState(U).pinned, 1);
    });

    it("isArchived answers from the stored list, else from Zalo's", async () => {
        const asked = [];
        const api = { getArchivedChatList: async () => (asked.push(1), { items: [{ id: G, type: 1 }] }) };
        assert.equal(await isArchived(api, G), true);
        noteConversationState({ threadId: G, archived: false });
        assert.equal(await isArchived(api, G), false);
        assert.equal(asked.length, 1);
    });
});

describe("mute times", () => {
    it("muteUntil: counted from the server's time; -1 until unmuted; 0 once it ran out", () => {
        assert.equal(muteUntil({ duration: 100, systemTime: 1000, currentTime: 1050 }), 1_100_000);
        assert.equal(muteUntil({ duration: 100, systemTime: 1000, currentTime: 1101 }), 0);
        assert.equal(muteUntil({ duration: -1, systemTime: 1000 }), -1);
    });

    it("muteDetails names the advanced settings Zalo sends as numbers", () => {
        const entry = { duration: -1, systemTime: 1, advanced: { groupMention: 3, reminder: 2 } };
        assert.deepEqual(muteDetails(entry), { mutedUntil: -1, mentionsMuted: [], remindersMuted: false });
        const none = { duration: -1, systemTime: 1, advanced: { groupMention: 1, reminder: 1 } };
        assert.deepEqual(muteDetails(none).mentionsMuted, ["me", "all"]);
        assert.equal(muteDetails(none).remindersMuted, true);
        const me = muteDetails({ duration: -1, systemTime: 1, advanced: { groupMention: 2 } });
        assert.deepEqual(me.mentionsMuted, ["all"], "a mention of the account is still told");
        assert.deepEqual(muteDetails({ duration: -1 }), { mutedUntil: -1 });
    });

    it("muteDuration takes the times Zalo offers, seconds, or nothing", () => {
        assert.deepEqual(["1h", "4h", "8AM", "90", -1, undefined, "soon", "0"].map(muteDuration), [
            3600,
            14400,
            "until8AM",
            90,
            -1,
            -1,
            null,
            null,
        ]);
    });
});
