/**
 * The picture of a group that has none (src/core/group-picture.js): which members make it, how the live events keep it
 * true, and where the replies carry it.
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { noteGroupPictures, noteProfiles } from "../../src/core/contact-names.js";
import { initDb, insertMessage, upsertThread } from "../../src/core/db.js";
import {
    groupSize,
    isCommunity,
    noteMemberEvent,
    pickPictureMembers,
    pictureMembersOf,
    sendFrozen,
    sendLocked,
    FROZEN_READ_MS,
    takeFrozenRead,
} from "../../src/core/group-picture.js";
import { groupInfoFrom } from "../../src/core/group-admin.js";
import { groupFace } from "../../src/core/mutual-groups.js";
import {
    FACES_JOIN_MS,
    UNANSWERED_REST_MS,
    askGroupFaces,
    onFacesLearned,
    readGroupAgain,
    resetGroupFaces,
} from "../../src/core/member-lookup.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { groupsByMember } from "../../src/mcp/thread-name-cache.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-group-picture-"));
const opened = [];
let n = 0;
beforeEach(() => {
    resetGroupFaces();
    opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
});
after(() => {
    resetGroupFaces();
    for (const h of opened) h.close();
    rmSync(ROOT, { recursive: true, force: true });
});

const OWN = "100";
/** A group read: the members as Zalo lists them, each with its version. */
const read = (members, over = {}) =>
    noteGroupPictures({
        7: {
            memVerList: members.map((id) => `${id}_3`),
            totalMember: members.length,
            creatorId: "3",
            adminIds: ["5"],
            avt: "",
            ...over,
        },
    });
const drawn = (own = OWN) => pictureMembersOf("7", own);
const drawnOf = (id) => pictureMembersOf(id, OWN);
const event = (act, data) => noteMemberEvent({ act, threadId: "7", data });
const people = (...ids) => ids.map((id) => ({ id, dName: `P${id}` }));

describe("a group where only its admins write", () => {
    it("is locked for a member, not for the owner or an admin, and follows the live events", () => {
        const locked = () => ["3", "5", OWN].map((id) => sendLocked("7", id));
        read(["1", OWN, "3", "5"]);
        assert.deepEqual(locked(), [false, false, false]);
        read(["1", OWN, "3", "5"], { setting: { lockSendMsg: 1 } });
        assert.deepEqual(locked(), [false, false, true]);
        assert.equal(groupFace("7", OWN).sendLocked, true);
        event("add_admin", { creatorId: "3", updateMembers: people(OWN) });
        assert.deepEqual(locked(), [false, false, false]);
        event("remove_admin", { creatorId: "3", updateMembers: people(OWN, "5") });
        assert.deepEqual(locked(), [false, true, true]);
        event("update_setting", { groupSetting: { lockSendMsg: 0 } });
        assert.deepEqual(locked(), [false, false, false]);
        assert.equal(sendLocked("8", OWN), false, "a group never read");
    });
});

describe("a group where nobody may write for a time", () => {
    it("is one by any reason in its status, for the owner too, until a read says otherwise", () => {
        for (const status of [1, 2, 3]) {
            read(["1", OWN, "3"], { status });
            assert.equal(sendFrozen("7"), true, String(status));
        }
        for (const id of ["3", OWN]) assert.equal(groupFace("7", id).sendFrozen, true);
        assert.equal(groupInfoFrom({ gridInfoMap: { 7: { status: 1 } } }, "7").sendFrozen, true);
        for (const status of [0, undefined, null, -1, 1.5, "x", true]) {
            read(["1", OWN, "3"], { status });
            assert.equal(sendFrozen("7"), false, String(status));
            assert.equal("sendFrozen" in groupFace("7", OWN), false);
            assert.equal("sendFrozen" in groupInfoFrom({ gridInfoMap: { 7: { status } } }, "7"), false);
        }
        assert.equal(sendFrozen("8"), false, "a group never read");
    });

    it("follows the live event, and asks for a read when that does not say", () => {
        read(["1", OWN, "3"], { status: 0 });
        assert.equal(event("update_status", { status: 2 }), false);
        assert.equal(sendFrozen("7"), true);
        for (const data of [undefined, {}, { status: null }, { status: "x" }, { status: -1 }, { status: 0.5 }]) {
            assert.equal(event("update_status", data), true, JSON.stringify(data));
            assert.equal(sendFrozen("7"), true, "what was known stays until then");
        }
        assert.equal(event("update_status", { status: 0 }), false);
        assert.equal(sendFrozen("7"), false);
        assert.equal(event("join", { updateMembers: people("8") }), false);
    });

    it("is due to be read again an hour after the last word of it, once; any other group never", () => {
        read(["1", OWN, "3"], { status: 1 });
        const now = Date.now();
        assert.equal(takeFrozenRead("7", now + FROZEN_READ_MS - 60_000), false);
        const later = now + FROZEN_READ_MS + 60_000;
        assert.equal(takeFrozenRead("7", later), true);
        assert.equal(takeFrozenRead("7", later + FROZEN_READ_MS - 1), false, "also when that read failed");
        assert.equal(takeFrozenRead("7", later + FROZEN_READ_MS), true);
        read(["1", OWN, "3"], { status: 0 });
        assert.equal(takeFrozenRead("7", later * 2), false);
        assert.equal(takeFrozenRead("8", later * 2), false, "a group never read");
    });

    it("ends by a read that does not list the members", () => {
        read(["1", OWN, "3"], { status: 1 });
        read([], { status: 0 });
        assert.deepEqual([sendFrozen("7"), groupSize("7")], [false, 3]);
    });

    it("opening it reads it again beside the answer; an older page, and one read lately, do not", async (t) => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        insertMessage({
            msgId: "71",
            threadId: "7",
            senderId: "1",
            senderName: "",
            text: "hi",
            timestamp: 1_000,
            type: "text",
            raw_data: {},
        });
        const asked = [];
        const api = {
            getOwnId: () => OWN,
            getContext: () => ({}),
            listener: {},
            getGroupInfo: async (ids) => {
                asked.push(ids);
                return { gridInfoMap: { 7: { memVerList: ["1_0", "3_0"], totalMember: 2, status: 0 } } };
            },
        };
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            api,
            { readSince: () => ({ messages: [], cursor: 0, hasMore: false }), getStats: () => [] },
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [] },
        );
        const { meta, handler } = map.get("zalo_get_history");
        const open = async (args = {}) => {
            const res = await handler(
                meta.inputSchema.parse({ threadId: "7", threadType: "group", limit: 1, ...args }),
                {},
            );
            assert.notEqual(res.isError, true, res.content[0].text);
            await new Promise((r) => setImmediate(r));
        };
        read(["1", OWN, "3"], { status: 1 });
        await open();
        assert.deepEqual(asked, [], "it was read just now");
        const later = Date.now() + FROZEN_READ_MS + 1;
        t.mock.method(Date, "now", () => later);
        await open({ before: 5_000 });
        assert.deepEqual(asked, []);
        await open();
        assert.deepEqual([asked, sendFrozen("7")], [[["7"]], false]);
        await open();
        assert.equal(asked.length, 1);
    });

    it("read again, it is known, whoever shows it is told, and a failure is only logged", async () => {
        read(["1", OWN, "3"], { status: 1 });
        const asked = [];
        let release;
        const api = {
            getGroupInfo: async (ids) => {
                asked.push(ids);
                await new Promise((r) => (release = r));
                return { gridInfoMap: { 7: { memVerList: ["1_0", "3_0"], totalMember: 2, status: 0 } } };
            },
        };
        const told = [];
        onFacesLearned(() => told.push(1));
        const first = readGroupAgain(api, "7", { ownId: null });
        assert.equal(await readGroupAgain(api, "7", { ownId: null }), false, "one at a time");
        release();
        assert.equal(await first, true);
        assert.deepEqual([asked, told.length, sendFrozen("7")], [[["7"]], 1, false]);
        const lines = [];
        const down = { getGroupInfo: async () => Promise.reject(new Error("down")) };
        assert.equal(await readGroupAgain(down, "7", { ownId: null, log: (l) => lines.push(l) }), false);
        assert.deepEqual([lines.length, told.length], [1, 1]);
    });
});

describe("a community, and a group found by a member's name", () => {
    it("is one by its type, or by an event when it becomes one", () => {
        read(["1", "3"]);
        assert.equal(isCommunity("7"), false);
        assert.equal(event("group_type", { groupType: 2 }), false, "known: nothing to read again");
        assert.equal(isCommunity("7"), true);
        read(["1", "3"], { type: 2 });
        assert.equal(isCommunity("7"), true);
        assert.equal(isCommunity("8"), false);
        const unread = noteMemberEvent({ act: "group_type", threadId: "8", data: { groupType: 2 } });
        assert.equal(unread, true, "one never read is read now");
    });

    it("a group of type 0 is one above 100 members, and follows who comes and goes; no other type is", () => {
        const sized = (type, totalMember) => read(["1", "3"], { type, totalMember });
        const both = (type, totalMember) => {
            sized(type, totalMember);
            const info = groupInfoFrom({ gridInfoMap: { 7: { type, totalMember } } }, "7");
            assert.equal(info.community === true, isCommunity("7"), "the list and the details agree");
            return isCommunity("7");
        };
        assert.deepEqual(
            [both(0, 100), both(0, 101), both(1, 500), both(undefined, 500), both(2, 3)],
            [false, true, false, false, true],
        );
        sized(0, 100);
        event("join", { updateMembers: people("8"), totalMembers: 101 });
        assert.equal(isCommunity("7"), true);
        event("leave", { updateMembers: people("8"), totalMembers: 100 });
        assert.equal(isCommunity("7"), false);
    });

    it("names the member that matched; a group whose own name matches is left to the search by name", () => {
        noteProfiles(new Map([["1", { userId: "1", zaloName: "Đặng Thu", displayName: "Đặng Thu" }]]));
        read(["1", "3"]);
        const names = (name) => ({ get: (id) => (id === "7" ? { name, type: "group" } : null) });
        assert.deepEqual(groupsByMember(names("Work"), "dang"), [
            { threadId: "7", name: "Work", type: "group", member: { userId: "1", name: "Đặng Thu" } },
        ]);
        assert.deepEqual(groupsByMember(names("Dang's group"), "dang"), []);
        assert.deepEqual(groupsByMember(names("Work"), "3"), [], "a person without a name is not found by the id");
        event("leave", { updateMembers: people("1") });
        assert.deepEqual(groupsByMember(names("Work"), "dang"), []);
    });
});

describe("who makes the picture", () => {
    it("up to four members: all of them, the owner first, then the admins", () => {
        read(["1", OWN, "3", "5"]);
        assert.deepEqual([drawn(), groupSize("7")], [["3", "5", "1", OWN], 4]);
    });

    it("more than four: three, without this account, and the number is shown", () => {
        read([OWN, "1", "2", "3", "5"]);
        assert.deepEqual([drawn(), groupSize("7")], [["3", "5", "1"], 5]);
        read(["1", "2", "3", OWN, "6"], { adminIds: [OWN] });
        assert.deepEqual(drawn(), ["3", "1", "2"]);
    });

    it("the owner's own picture has the owner in it", () => {
        read([OWN, "1", "2", "3", "5"], { creatorId: OWN });
        assert.deepEqual(drawn(), [OWN, "5", "1"]);
    });

    it("no more members than Zalo listed", () => {
        assert.deepEqual(pickPictureMembers({ ids: ["1", OWN], total: 9, creatorId: "3" }, OWN), ["1", OWN]);
        assert.deepEqual(pickPictureMembers({ ids: ["1"], total: 0, creatorId: "3" }, OWN), []);
        read([]);
        assert.deepEqual([drawn(), groupSize("7")], [[], null]);
    });

    it("an answer without a member list takes nothing away, and another account's groups are not this one's", () => {
        read(["1", "2"]);
        noteGroupPictures({ 7: { fullAvt: "https://cdn.example/g.jpg" } });
        assert.deepEqual(drawn(), ["1", "2"]);
        opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
        assert.deepEqual([drawn(), groupSize("7")], [[], null]);
    });
});

describe("the live events of its members", () => {
    it("who comes is behind, who goes is out, and the count is the one Zalo gives", () => {
        read(["3", "1"]);
        event("join", { updateMembers: people("8", "1"), totalMembers: 3 });
        assert.deepEqual([drawn(), groupSize("7")], [["3", "1", "8"], 3]);
        event("remove_member", { updateMembers: people("1") });
        assert.deepEqual([drawn(), groupSize("7")], [["3", "8"], 2]);
        event("block_member", { updateMembers: people("1") });
        assert.equal(groupSize("7"), 2, "told as removed already");
        event("leave", { updateMembers: people("8"), totalMembers: 1 });
        assert.deepEqual([drawn(), groupSize("7")], [["3"], 1]);
    });

    it("a new owner goes first", () => {
        read(["3", "1", "2"]);
        event("add_admin", { creatorId: "2", updateMembers: [] });
        assert.deepEqual(drawn(), ["2", "3", "1"]);
    });

    it("a group that was never read stays unknown", () => {
        noteMemberEvent({ act: "join", threadId: "9", data: { updateMembers: people("1"), totalMembers: 5 } });
        assert.deepEqual([pictureMembersOf("9", OWN), groupSize("9")], [[], null]);
    });
});

describe("what the replies carry", () => {
    const profile = (id) => ({
        userId: id,
        displayName: `P${id}`,
        zaloName: `P${id}`,
        avatar: `https://cdn.example/${id}`,
    });
    const list = async (api = {}) => {
        const map = new Map();
        registerTools(
            { registerTool: (name, meta, handler) => map.set(name, { meta, handler }) },
            { getOwnId: () => OWN, getContext: () => ({}), ...api },
            { getStats: () => [], getThreadType: () => "dm", readCursor: () => 0 },
            { isWatched: () => true },
            {},
            { ready: true, get: () => null, search: () => [] },
        );
        const { meta, handler } = map.get("zalo_list_conversations");
        const res = await handler(meta.inputSchema.parse({}), {});
        assert.notEqual(res.isError, true, res.content[0].text);
        return JSON.parse(res.content[0].text);
    };

    it("a row of the list: the people, with the name and the picture the store has of them", async () => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        read(["3", "1"]);
        noteProfiles([profile("3"), profile("1")]);
        const { conversations, namesPending } = await list();
        assert.equal(namesPending, undefined, "nothing left to ask");
        assert.equal(conversations[0].memberCount, 2);
        assert.deepEqual(conversations[0].avatarMembers, [
            { userId: "3", name: "P3", avatarUrl: "https://cdn.example/3" },
            { userId: "1", name: "P1", avatarUrl: "https://cdn.example/1" },
        ]);
    });

    it("no people for a group that has a picture", async () => {
        upsertThread({ threadId: "7", type: "group", name: "G", lastUpdate: 10 });
        read(["3", "1"], { fullAvt: "https://cdn.example/g.jpg" });
        const [row] = (await list()).conversations;
        assert.deepEqual(
            [row.avatarUrl, row.memberCount, "avatarMembers" in row],
            ["https://cdn.example/g.jpg", 2, false],
        );
        assert.deepEqual(groupFace("7", OWN), { avatarUrl: "https://cdn.example/g.jpg", memberCount: 2 });
    });

    describe("what the store does not know", () => {
        const settled = () => new Promise((r) => setTimeout(r, FACES_JOIN_MS + 120));
        const info = (members) => ({
            memVerList: members.map((id) => `${id}_0`),
            totalMember: members.length,
            creatorId: members[0],
            avt: "",
        });
        const session = (over = {}) => {
            const asked = [];
            return {
                asked,
                getGroupMembersInfo: async (ids) => {
                    asked.push([...ids].sort());
                    return {
                        profiles: Object.fromEntries(
                            ids.filter((id) => id !== "6").map((id) => [`${id}_0`, profile(id)]),
                        ),
                    };
                },
                ...over,
            };
        };
        const ask = (api, ids, o = {}) => askGroupFaces(api, ids, { ownId: OWN, log: () => {}, ...o });

        it("is asked for together, and only for the rows given", async () => {
            for (const id of ["7", "8"]) upsertThread({ threadId: id, type: "group", name: id, lastUpdate: 10 });
            read(["3", "1"]);
            noteGroupPictures({ 8: info(["4", "5"]), 9: info(["11", "12"]) });
            const api = session();
            const told = [];
            onFacesLearned(() => told.push(1));
            const first = await list(api);
            assert.equal(first.namesPending, true);
            assert.deepEqual(first.conversations.find((r) => r.threadId === "8").avatarMembers[0], {
                userId: "4",
                name: null,
                avatarUrl: null,
            });
            await settled();
            assert.deepEqual([api.asked, told.length], [[["1", "3", "4", "5"]], 1], "not those of group 9");
            const next = await list(api);
            assert.equal(next.namesPending, undefined);
            assert.equal(
                next.conversations.every((r) => r.avatarMembers.every((m) => m.avatarUrl)),
                true,
            );
        });

        it("a person Zalo does not give is not asked again for a day, over a restart too", async () => {
            noteGroupPictures({ 8: info(["4", "6"]) });
            const api = session();
            let at = 1_000_000;
            const now = () => at;
            assert.equal(ask(api, ["8"], { now }), true);
            await settled();
            assert.equal(ask(api, ["8"], { now }), false);
            resetGroupFaces();
            at += UNANSWERED_REST_MS - 1;
            assert.equal(ask(api, ["8"], { now }), false);
            at += 2;
            assert.equal(ask(api, ["8"], { now }), true);
            await settled();
            assert.deepEqual(api.asked, [["4", "6"], ["6"]]);
        });

        it("no more than 300 people in one request", async () => {
            const groups = Array.from({ length: 80 }, (_, i) => String(1000 + i));
            noteGroupPictures(
                Object.fromEntries(groups.map((g, i) => [g, info([1, 2, 3, 4].map((k) => String(5000 + i * 4 + k)))])),
            );
            const api = session();
            ask(api, groups);
            await new Promise((r) => setTimeout(r, FACES_JOIN_MS * 2 + 200));
            assert.deepEqual(
                api.asked.map((a) => a.length),
                [300, 20],
            );
        });

        it("a refusal for asking too much ends it, and nothing is asked while other look-ups rest", async () => {
            noteGroupPictures({ 8: info(["4", "5"]) });
            let calls = 0;
            const api = {
                getGroupMembersInfo: async () => {
                    calls++;
                    throw Object.assign(new Error("too many"), { code: 221 });
                },
            };
            assert.equal(ask(api, ["8"]), true);
            await settled();
            assert.deepEqual([ask(api, ["8"]), calls], [false, 1]);
        });

        it("a group joined while the server runs is read once, then its people", async () => {
            const groups = [];
            const api = session({
                getGroupInfo: async (ids) => {
                    groups.push(ids);
                    return { gridInfoMap: { 8: info(["4", "5"]) } };
                },
            });
            assert.equal(ask(api, ["8", "9"]), false, "not while the lists at start are being read");
            assert.equal(ask(api, ["8", "9"], { readGroups: true }), true);
            await new Promise((r) => setTimeout(r, FACES_JOIN_MS * 2 + 200));
            assert.deepEqual([groups, api.asked], [[["8", "9"]], [["4", "5"]]]);
            assert.deepEqual([drawnOf("8"), groupSize("8")], [["4", "5"], 2]);
            assert.equal(ask(api, ["8", "9"], { readGroups: true }), false, "9 was not answered: it rests");
        });
    });
});
