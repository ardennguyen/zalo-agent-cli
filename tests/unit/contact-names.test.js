/**
 * The owner's alias first, everywhere a person is named (src/core/contact-names.js): the precedence, the snapshot
 * a daemon keeps, a live alias change, a group message from an aliased friend, and the MCP/webhook payloads.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import {
    ALIAS_REFRESH_MS,
    aliasFirst,
    aliasFor,
    contactNameFor,
    dmTitle,
    groupEventNames,
    noteProfiles,
    preferredNameFor,
    nameFor,
    personLabel,
    personNameFields,
    pickName,
    resetAliasBook,
    senderNameFields,
    setAliasPersistence,
    startAliasRefresh,
    startDaemonAliases,
    noteAliasSnapshot,
    onAliasChange,
} from "../../src/core/contact-names.js";
import {
    closeDb,
    getDisplayName,
    getRecentThreads,
    getThreadNames,
    getUserAliases,
    initDb,
    upsertThread,
} from "../../src/core/db.js";
import { recentConversations } from "../../src/core/recent-conversations.js";
import { dispatchCtrl } from "../../src/zalo/listener/dispatch.js";
import { readControls } from "../../src/zalo/queues/control-queue.js";
import { buildMCPWebhookPayload, normalizeMessage } from "../../src/commands/mcp.js";
import { quotedReply } from "../../src/core/cached-message.js";
import { createUnknownActs } from "../../src/core/unknown-acts.js";

const FRIEND = "700000000000000101";
const OTHER = "700000000000000102";
const GROUP = "800000000000000201";

before(() => assertSandboxed(CONFIG_DIR));

let seq = 0;
beforeEach(() => {
    closeDb();
    resetAliasBook();
});

/** A session whose alias list and profiles the test changes. */
function fakeApi(aliases = { [FRIEND]: "Minh Sales" }) {
    const state = { aliases: { ...aliases }, reads: 0, profile: "Zalo Profile" };
    return {
        state,
        getAliasList: async () => {
            state.reads++;
            return {
                items: Object.entries(state.aliases).map(([userId, alias]) => ({ userId, alias })),
                hasMore: false,
            };
        },
        getUserInfo: async (ids) => ({
            changed_profiles: Object.fromEntries([ids].flat().map((id) => [id, { zaloName: state.profile }])),
        }),
    };
}

const until = async (check, ms = 2000) => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error("condition not met in time");
        await new Promise((r) => setTimeout(r, 10));
    }
};

describe("pickName", () => {
    it("is alias, then contact name, then Zalo name, then display name, then uid", () => {
        assert.deepEqual(pickName("1", { alias: "A", zaloName: "Z", displayName: "D" }), {
            name: "A",
            alias: "A",
            contactName: "D",
            zaloName: "Z",
            displayName: "D",
            source: "alias",
        });
        // A display name that differs from the Zalo name is the name the account knows the person by: Zalo shows it.
        assert.deepEqual(pickName("1", { alias: null, zaloName: "Z", displayName: "D" }), {
            name: "D",
            alias: null,
            contactName: "D",
            zaloName: "Z",
            displayName: "D",
            source: "contact",
        });
        assert.equal(pickName("1", { alias: null, zaloName: "Z", displayName: "Z" }).source, "zalo");
        assert.equal(pickName("1", { alias: null, displayName: "D" }).source, "display");
        assert.equal(pickName("1", { alias: null, dName: "Group Member" }).name, "Group Member");
        assert.deepEqual(pickName("1", { alias: null }).source, "uid");
        assert.equal(pickName(null, {}).name, null);
    });

    it("looks the alias up in the held snapshot when none is given", () => {
        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        assert.equal(pickName(FRIEND, { zaloName: "Raw" }).name, "Minh Sales");
        assert.deepEqual(personNameFields(FRIEND, { zaloName: "Raw" }), {
            displayName: "Minh Sales",
            alias: "Minh Sales",
            zaloName: "Raw",
        });
        assert.deepEqual(personNameFields(OTHER, { zaloName: "Raw" }), {
            displayName: "Raw",
            alias: null,
            zaloName: "Raw",
        });
        assert.equal(nameFor(OTHER, "Carried"), "Carried");
        assert.equal(personLabel(FRIEND, "Raw"), `Minh Sales (${FRIEND})`);
        assert.equal(personLabel(OTHER), OTHER);
        assert.deepEqual(aliasFirst({ userId: FRIEND, displayName: "Raw", zaloName: "Raw" }), {
            userId: FRIEND,
            displayName: "Minh Sales",
            zaloName: "Raw",
            alias: "Minh Sales",
        });
    });
});

describe("the contact name (a profile name that differs from the Zalo name)", () => {
    // A friend the owner set no alias for, whose friend-list entry carries the name Zalo shows the owner.
    const friendEntry = { userId: OTHER, displayName: "Chi Lan Ke Toan", zaloName: "Lan Nguyen" };

    it("names the person everywhere once a friend list gave it, the alias still first", () => {
        assert.deepEqual(noteProfiles([friendEntry]), [OTHER]);
        assert.equal(contactNameFor(OTHER), "Chi Lan Ke Toan");
        assert.equal(preferredNameFor(OTHER), "Chi Lan Ke Toan");
        // A message carries the sender's own name: the name shown is the contact name, the carried one beside it.
        assert.deepEqual(senderNameFields(OTHER, "Lan Nguyen"), {
            senderName: "Chi Lan Ke Toan",
            senderAlias: null,
            senderZaloName: "Lan Nguyen",
        });
        assert.equal(nameFor(OTHER, "Lan Nguyen"), "Chi Lan Ke Toan");
        assert.equal(dmTitle(OTHER, "Lan Nguyen"), "Chi Lan Ke Toan");
        assert.equal(personLabel(OTHER), `Chi Lan Ke Toan (${OTHER})`);
        assert.equal(
            groupEventNames({ updateMembers: [{ id: OTHER, dName: "Lan Nguyen" }] }).updateMembers[0].dName,
            "Chi Lan Ke Toan",
        );
        // A group member object carries only the Zalo name: the contact book names it.
        assert.equal(aliasFirst({ userId: OTHER, dName: "Lan Nguyen" }).dName, "Chi Lan Ke Toan");
        assert.deepEqual(personNameFields(OTHER, { zaloName: "Lan Nguyen" }), {
            displayName: "Chi Lan Ke Toan",
            alias: null,
            zaloName: "Lan Nguyen",
        });
        // A friend-list entry keeps its own contact name, and the zaloName beside it.
        assert.deepEqual(aliasFirst(friendEntry), { ...friendEntry, alias: null });

        noteAliasSnapshot(new Map([[OTHER, "Lan (alias)"]]));
        assert.equal(senderNameFields(OTHER, "Lan Nguyen").senderName, "Lan (alias)");
        assert.equal(pickName(OTHER, { zaloName: "Lan Nguyen", displayName: "Chi Lan Ke Toan" }).name, "Lan (alias)");
    });

    it("is cleared by a profile read whose names agree, and never taken from a name equal to the alias", () => {
        noteProfiles([friendEntry]);
        assert.deepEqual(noteProfiles([{ userId: OTHER, displayName: "Lan Nguyen", zaloName: "Lan Nguyen" }]), [OTHER]);
        assert.equal(contactNameFor(OTHER), null);
        assert.equal(senderNameFields(OTHER, "Lan Nguyen").senderName, "Lan Nguyen");
        // A profile with only one of the names says nothing.
        noteProfiles([friendEntry]);
        assert.deepEqual(noteProfiles([{ userId: OTHER, zaloName: "Lan Nguyen" }]), []);
        assert.equal(contactNameFor(OTHER), "Chi Lan Ke Toan");

        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        assert.deepEqual(noteProfiles([{ userId: FRIEND, displayName: "Minh Sales", zaloName: "Minh" }]), []);
        assert.equal(contactNameFor(FRIEND), null);
        // Read before the alias list: dropped once the alias list shows it was the alias.
        noteProfiles([{ userId: OTHER, displayName: "New Alias", zaloName: "Lan Nguyen" }]);
        noteAliasSnapshot(
            new Map([
                [FRIEND, "Minh Sales"],
                [OTHER, "New Alias"],
            ]),
        );
        assert.equal(contactNameFor(OTHER), null);
    });

    it("is kept by a daemon in the db, read back by a one-shot command, and retitles the stored 1-1", async () => {
        const path = join(SANDBOX_CONFIG_DIR, `contact-names-cn-${process.pid}-${seq++}.sqlite`);
        initDb(path);
        upsertThread({ threadId: OTHER, type: "dm", name: "Lan Nguyen", lastUpdate: 2 });
        const titles = [];
        const daemon = startDaemonAliases({
            getApi: () => null,
            intervalMs: 0,
            onRetitled: (t) => titles.push(...t),
        });
        noteProfiles([friendEntry]);
        daemon.stop();
        assert.deepEqual(titles, [[OTHER, "Chi Lan Ke Toan"]]);
        assert.equal(getRecentThreads().find((t) => t.threadId === OTHER).name, "Chi Lan Ke Toan");

        // A new process: nothing in memory, the stored book names the person (mentions read getDisplayName).
        resetAliasBook();
        closeDb();
        initDb(path);
        assert.equal(getDisplayName(OTHER), "Chi Lan Ke Toan");
        assert.equal(senderNameFields(OTHER, "Lan Nguyen").senderName, "Chi Lan Ke Toan");
        assert.equal(getThreadNames().get(OTHER).name, "Chi Lan Ke Toan");
        closeDb();
    });
});

describe("the account's alias snapshot", () => {
    it("is kept in the db by a daemon and read back by a one-shot command, account by account", () => {
        const dbA = join(SANDBOX_CONFIG_DIR, `contact-names-${process.pid}-${seq++}.sqlite`);
        initDb(dbA);
        setAliasPersistence(true);
        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        assert.deepEqual([...getUserAliases()], [[FRIEND, "Minh Sales"]]);
        upsertThread({ threadId: FRIEND, type: "dm", name: "Old Title", lastUpdate: 2 });
        upsertThread({ threadId: GROUP, type: "group", name: "Team", lastUpdate: 1 });

        // A new process: nothing in memory, the stored snapshot names the person.
        closeDb();
        resetAliasBook();
        initDb(dbA);
        assert.equal(aliasFor(FRIEND), "Minh Sales");
        assert.equal(getThreadNames().get(FRIEND).name, "Minh Sales", "a 1-1 is titled by the alias at display time");
        assert.equal(getThreadNames().get(GROUP).name, "Team", "a group is never retitled by an alias");
        assert.equal(recentConversations(10, "dm")[0].name, "Minh Sales");
        assert.equal(getRecentThreads(10, "dm")[0].name, "Old Title", "the stored title is not rewritten by a read");
        assert.equal(getDisplayName(FRIEND), "Minh Sales", "a mention uses the alias");

        // Another account's database holds none of it.
        closeDb();
        initDb(join(SANDBOX_CONFIG_DIR, `contact-names-${process.pid}-${seq++}.sqlite`));
        assert.equal(aliasFor(FRIEND), null);
    });
});

describe("a live alias change", () => {
    it("is a control the listener reports, answered by rereading the alias list", () => {
        const data = { controls: [{ actionId: "1", content: { act_type: "alias", act: "update", data: "{}" } }] };
        const steps = dispatchCtrl("1", 601, data);
        assert.deepEqual(steps, [{ emit: "alias_change", args: [{ act: "update" }] }]);
        assert.equal(readControls(data)[0].handled, true, "no longer noted as an unknown control");
    });

    it("rereads the aliases, renames the sender everywhere and retitles the stored 1-1", async () => {
        initDb(join(SANDBOX_CONFIG_DIR, `contact-names-${process.pid}-${seq++}.sqlite`));
        upsertThread({ threadId: FRIEND, type: "dm", name: "Zalo Profile", lastUpdate: 5 });
        const api = fakeApi();
        const titles = [];
        const listener = {
            handlers: {},
            on(n, fn) {
                this.handlers[n] = fn;
            },
        };
        const daemon = startDaemonAliases({
            getApi: () => api,
            debounceMs: 0,
            intervalMs: 0,
            onRetitled: (t) => titles.push(...t),
        });
        try {
            daemon.attach(listener);
            assert.equal(await daemon.refreshNow("start"), true);
            assert.equal(senderNameFields(FRIEND, "Zalo Profile").senderName, "Minh Sales");
            await until(() => getRecentThreads(10, "dm")[0].name === "Minh Sales");

            // Renamed on the phone: the server sends `alias`, the daemon rereads.
            api.state.aliases[FRIEND] = "Minh Support";
            listener.handlers.alias_change({ act: "update" });
            await until(() => aliasFor(FRIEND) === "Minh Support");
            await until(() => getRecentThreads(10, "dm")[0].name === "Minh Support");
            assert.deepEqual(senderNameFields(FRIEND, "Zalo Profile"), {
                senderName: "Minh Support",
                senderAlias: "Minh Support",
                senderZaloName: "Zalo Profile",
            });
            assert.deepEqual([...getUserAliases()], [[FRIEND, "Minh Support"]], "persisted for one-shot commands");

            // Removed: the stored title goes back to the profile name, read for just that user.
            delete api.state.aliases[FRIEND];
            listener.handlers.alias_change({ act: "update" });
            await until(() => getRecentThreads(10, "dm")[0].name === "Zalo Profile");
            assert.equal(aliasFor(FRIEND), null);
            assert.ok(titles.some(([id, name]) => id === FRIEND && name === "Zalo Profile"));
        } finally {
            daemon.stop();
        }
    });

    it("tells who shows the names after the read, not at the control", async () => {
        const api = fakeApi();
        const told = [];
        const daemon = startDaemonAliases({
            getApi: () => api,
            debounceMs: 0,
            intervalMs: 0,
            onChanged: (what) => told.push([what, aliasFor(FRIEND)]),
        });
        try {
            await daemon.refreshNow();
            assert.deepEqual(told, [["aliases", "Minh Sales"]]);
            await daemon.refreshNow();
            assert.equal(told.length, 1, "nothing changed");
            noteProfiles([{ userId: OTHER, zaloName: "Lan", displayName: "Lan" }]);
            assert.equal(told.length, 1, "a person first met is told by who asked");
            noteProfiles([{ userId: OTHER, zaloName: "Lan Moi", displayName: "Lan Moi" }]);
            assert.equal(told.at(-1)[0], "names");
        } finally {
            daemon.stop();
        }
    });

    it("reads the full list every 7 days, and again only after a read that failed, three times", async () => {
        assert.equal(ALIAS_REFRESH_MS, 604_800_000);
        const api = fakeApi();
        let reads = 0;
        api.getAliasList = async () => {
            reads++;
            throw new Error("offline");
        };
        const refresher = startAliasRefresh({ getApi: () => api, intervalMs: 0, retryMs: [1, 1, 1] });
        try {
            assert.equal(await refresher.refreshNow(), false);
            await until(() => reads === 4);
            await new Promise((r) => setTimeout(r, 40));
            assert.equal(reads, 4);
        } finally {
            refresher.stop();
        }
    });

    it("keeps the snapshot it holds when a reread fails", async () => {
        const api = fakeApi();
        const daemon = startDaemonAliases({ getApi: () => api, debounceMs: 0, intervalMs: 0 });
        try {
            await daemon.refreshNow();
            api.getAliasList = async () => {
                throw new Error("offline");
            };
            assert.equal(await daemon.refreshNow(), false);
            assert.equal(aliasFor(FRIEND), "Minh Sales", "a failed read is not 'every alias removed'");
        } finally {
            daemon.stop();
        }
    });
});

describe("group messages and payloads", () => {
    const groupMessage = () => ({
        type: 1,
        threadId: GROUP,
        isSelf: false,
        data: { msgId: "9001", uidFrom: FRIEND, dName: "Zalo Profile", content: "hello", msgType: "webchat", ts: "1" },
    });

    it("name an aliased friend's group message by the alias, keeping the name Zalo sent", () => {
        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        const m = normalizeMessage(groupMessage());
        assert.equal(m.threadType, "group");
        assert.equal(m.senderName, "Minh Sales");
        assert.equal(m.senderAlias, "Minh Sales");
        assert.equal(m.senderZaloName, "Zalo Profile");
        const payload = buildMCPWebhookPayload(m, { accountId: "1" });
        assert.equal(payload.senderName, "Minh Sales");
        assert.equal(payload.senderZaloName, "Zalo Profile");
    });

    it("leave a sender without an alias as Zalo named them", () => {
        const m = normalizeMessage(groupMessage());
        assert.equal(m.senderName, "Zalo Profile");
        assert.equal(m.senderAlias, null);
    });

    it("name a group event's members and actor alias first, on a copy", () => {
        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        const data = {
            sourceId: FRIEND,
            updateMembers: [
                { id: FRIEND, dName: "Zalo Profile" },
                { id: OTHER, dName: "Someone" },
            ],
        };
        const named = groupEventNames(data);
        assert.equal(named.sourceName, "Minh Sales");
        assert.deepEqual(named.updateMembers[0], {
            id: FRIEND,
            dName: "Minh Sales",
            alias: "Minh Sales",
            zaloName: "Zalo Profile",
        });
        assert.equal(named.updateMembers[1].dName, "Someone");
        assert.equal(data.updateMembers[0].dName, "Zalo Profile", "the event itself is unchanged");
    });
});

describe("what is also named alias first", () => {
    it("a quoted message's author, keeping the name the quote carried", () => {
        noteAliasSnapshot(new Map([[FRIEND, "Minh Sales"]]));
        const reply = quotedReply({ globalMsgId: "5", ownerId: FRIEND, fromD: "Zalo Profile", msg: "x" });
        assert.equal(reply.senderName, "Minh Sales");
        assert.equal(reply.senderZaloName, "Zalo Profile");
        assert.equal(quotedReply({ globalMsgId: "5", ownerId: OTHER, fromD: "Other" }).senderName, "Other");
    });

    it("puts a phonebook name after the alias and before the Zalo name", () => {
        assert.equal(pickName("1", { alias: "A", pbName: "P", zaloName: "Z" }).name, "A");
        assert.deepEqual(
            [pickName("1", { alias: null, pbName: "P", zaloName: "Z" })].map((p) => [p.name, p.source]),
            [["P", "phonebook"]],
        );
    });

    it("reads the account's own name and phone at start, and rereads them on a profile control", async () => {
        const data = { controls: [{ content: { act_type: "profile", act: "update", data: "{}" } }] };
        assert.deepEqual(dispatchCtrl("1", 601, data), [{ emit: "profile_change", args: [{ act: "update" }] }]);
        assert.equal(readControls(data)[0].handled, true);
        const seen = [];
        const listener = () => ({
            handlers: {},
            on(n, fn) {
                this.handlers[n] = fn;
            },
        });
        let profile = { zaloName: "Owner", phoneNumber: "0123456789" };
        const api = { fetchAccountInfo: async () => ({ profile }) };
        const daemon = startDaemonAliases({ getApi: () => api, intervalMs: 0, onOwnProfile: (p) => seen.push(p) });
        try {
            const first = listener();
            daemon.attach(first);
            await until(() => seen.length === 1);
            assert.deepEqual(seen[0], { name: "Owner", phone: "0123456789" }, "read once when the daemon starts");

            // A reconnect attaches a new listener: no second start read.
            const second = listener();
            daemon.attach(second);
            profile = { zaloName: "Owner Renamed" };
            second.handlers.profile_change({ act: "update_status" });
            second.handlers.profile_change({ act: "update" });
            await until(() => seen.length === 2);
            assert.deepEqual(seen[1], { name: "Owner Renamed", phone: null });
            assert.equal(seen.length, 2, "update_status and the second attach read nothing");
        } finally {
            daemon.stop();
        }
    });

    it("does not note a 602 online_status as an unknown action (last-online reads it)", () => {
        const acts = createUnknownActs({ file: join(SANDBOX_CONFIG_DIR, `unknown-${process.pid}-${seq++}.json`) });
        const frame = (act_type, act) => ({ actions: [{ act_type, act, data: "{}" }] });
        assert.equal(acts.observe(602, frame("profile", "online_status")), 0);
        assert.equal(acts.observe(602, frame("profile", "something_new")), 1, "another profile act still is");
    });
});

describe("the first alias snapshot is a load, not a change", () => {
    it("tells its listeners first: true once, then first: false for a real change", () => {
        const seen = [];
        const off = onAliasChange((ids, _aliases, info) => seen.push([ids.length, info?.first]));
        try {
            noteAliasSnapshot(
                new Map([
                    ["1000000000000000801", "Ana"],
                    ["1000000000000000802", "Ben"],
                ]),
            );
            noteAliasSnapshot(
                new Map([
                    ["1000000000000000801", "Ana"],
                    ["1000000000000000802", "Benny"],
                ]),
            );
        } finally {
            off();
        }
        assert.deepEqual(seen, [
            [2, true],
            [1, false],
        ]);
    });
});
