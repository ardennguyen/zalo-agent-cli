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
import { initDb, upsertThread } from "../../src/core/db.js";
import { groupSize, noteMemberEvent, pickPictureMembers, pictureMembersOf } from "../../src/core/group-picture.js";
import { groupFace } from "../../src/core/mutual-groups.js";
import { JOIN_MS, resetAskedNames } from "../../src/core/stored-names.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

assertSandboxed(CONFIG_DIR);
const ROOT = mkdtempSync(join(tmpdir(), "zalo-group-picture-"));
const opened = [];
let n = 0;
beforeEach(() => {
    resetAskedNames();
    opened.push(initDb(join(ROOT, `db${n++}.sqlite`)));
});
after(() => {
    resetAskedNames();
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
const event = (act, data) => noteMemberEvent({ act, threadId: "7", data });
const people = (...ids) => ids.map((id) => ({ id, dName: `P${id}` }));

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

    it("people the store does not know are asked about in one request for all the rows", async () => {
        for (const id of ["7", "8"]) upsertThread({ threadId: id, type: "group", name: id, lastUpdate: 10 });
        read(["3", "1"]);
        noteGroupPictures({ 8: { memVerList: ["4_0", "6_0"], totalMember: 2, creatorId: "4", avt: "" } });
        const asked = [];
        const api = {
            getUserInfo: async (ids) => {
                asked.push([ids].flat().map((id) => String(id).split("_")[0]));
                return { changed_profiles: Object.fromEntries(asked.at(-1).map((id) => [id, profile(id)])) };
            },
        };
        const first = await list(api);
        assert.equal(first.namesPending, true);
        assert.deepEqual(first.conversations.find((r) => r.threadId === "8").avatarMembers[0], {
            userId: "4",
            name: null,
            avatarUrl: null,
        });
        await new Promise((r) => setTimeout(r, JOIN_MS + 100));
        assert.deepEqual(
            asked.map((a) => a.sort()),
            [["1", "3", "4", "6"]],
        );
        assert.equal(
            (await list(api)).conversations.every((r) => r.avatarMembers.every((m) => m.avatarUrl)),
            true,
        );
    });
});
