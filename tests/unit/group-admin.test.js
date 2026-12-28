/**
 * src/core/group-admin.js -- how `zalo_group` reads Zalo's answers.
 *
 * Zalo reports a partial failure inside a successful reply (`errorMembers`),
 * and Zalo spells one of its fields `sucessMembers`. These pin both, plus the
 * group-details reshape that deliberately leaves the member list to
 * `zalo_get_group_members`.
 */
import "../helpers/sandbox.js"; // first: the name helpers now reach the account db (src/core/contact-names.js)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    NOT_A_MEMBER_CODES,
    REMOVE_NOT_IN_GROUP,
    createdGroupFrom,
    groupAdminError,
    groupInfoFrom,
    memberChangeFrom,
} from "../../src/core/group-admin.js";

const G = "7000000000000000001";
const A = "9100000000000000001";
const B = "9100000000000000002";

describe("groupInfoFrom", () => {
    const full = {
        gridInfoMap: {
            [G]: {
                groupId: G,
                name: "Team",
                desc: "",
                type: 1,
                creatorId: A,
                adminIds: [A, B],
                memVerList: [`${A}_0`, `${B}_0`],
                totalMember: 2,
                maxMember: 200,
                createdTime: 1790000000000,
                fullAvt: "https://example.invalid/full.jpg",
                avt: "https://example.invalid/small.jpg",
                visibility: 0,
                pendingApprove: { time: 1, uids: [B] },
                setting: { joinAppr: 1 },
            },
        },
    };

    it("reports the group's details and leaves the member list to zalo_get_group_members", () => {
        const info = groupInfoFrom(full, G);
        assert.deepEqual(info, {
            groupId: G,
            name: "Team",
            description: null,
            type: 1,
            creatorId: A,
            adminIds: [A, B],
            totalMember: 2,
            maxMember: 200,
            createdAt: new Date(1790000000000).toISOString(),
            avatar: "https://example.invalid/full.jpg",
            visibility: 0,
            pendingApproval: 1,
            settings: { joinAppr: 1 },
        });
        assert.ok(!("members" in info) && !("memVerList" in info));
    });

    it("is null for a group Zalo's answer does not include, and survives a thin answer", () => {
        assert.equal(groupInfoFrom({ gridInfoMap: {} }, G), null);
        assert.equal(groupInfoFrom(undefined, G), null);
        const thin = groupInfoFrom({ gridInfoMap: { [G]: { name: "N" } } }, G);
        assert.equal(thin.groupId, G);
        assert.deepEqual(thin.adminIds, []);
        assert.equal(thin.pendingApproval, 0);
        assert.equal(thin.createdAt, null);
    });
});

describe("createdGroupFrom", () => {
    it("says when Zalo gave the group these people already have", () => {
        assert.equal(createdGroupFrom({ groupId: G, sucessMembers: [A], existGroup: 1 }, [A]).existed, true);
        assert.equal("existed" in createdGroupFrom({ groupId: G, sucessMembers: [A], existGroup: 0 }, [A]), false);
    });

    it("does not count the creator as an added member (Zalo lists the creator too)", () => {
        // Measured live: asking for one member returned two ids in sucessMembers, one of them our own.
        const OWNER = "9100000000000000099";
        assert.deepEqual(createdGroupFrom({ groupId: G, sucessMembers: [OWNER, A], errorMembers: [] }, [A]).added, [A]);
    });

    it("reads the misspelled sucessMembers, and the corrected spelling too", () => {
        assert.deepEqual(createdGroupFrom({ groupId: G, sucessMembers: [A], errorMembers: [B] }, [A, B]), {
            groupId: G,
            added: [A],
            failed: [B],
        });
        // Zalo's own list wins over the inference: B is neither added nor listed as failed here, so
        // only reading `sucessMembers` gives [A] (inferring from the requested ids would give [A, B]).
        assert.deepEqual(createdGroupFrom({ groupId: G, sucessMembers: [A], errorMembers: [] }, [A, B]).added, [A]);
        assert.deepEqual(createdGroupFrom({ groupId: G, successMembers: [A, B], errorMembers: [] }, [A, B]).added, [
            A,
            B,
        ]);
    });

    it("works out who was added when Zalo lists no successes, and has no group id when none came back", () => {
        assert.deepEqual(createdGroupFrom({ groupId: G, errorMembers: [B] }, [A, B]).added, [A]);
        assert.equal(createdGroupFrom({}, [A]).groupId, null);
        assert.equal(createdGroupFrom(undefined, [A]).groupId, null);
    });
});

describe("memberChangeFrom", () => {
    it("separates the members Zalo took from the ones it refused", () => {
        assert.deepEqual(memberChangeFrom({ errorMembers: [B], error_data: { 270: [B] } }, [A, B]), {
            done: [A],
            failed: [B],
            errorData: { 270: [B] },
        });
    });

    it("treats an empty error list and an empty error_data as success", () => {
        assert.deepEqual(memberChangeFrom({ errorMembers: [], error_data: {} }, [A]), {
            done: [A],
            failed: [],
            errorData: null,
        });
        assert.deepEqual(memberChangeFrom(undefined, [A]).done, [A]);
    });

    it("says a refusal in words when its code is known", () => {
        const data = { 178: [A], 999: [B] };
        assert.deepEqual(memberChangeFrom({ errorMembers: [A, B], error_data: data }, [A, B]).reasons, {
            178: "already a member",
        });
        assert.equal("reasons" in memberChangeFrom({ errorMembers: [B], error_data: { 999: [B] } }, [B]), false);
        assert.match(groupAdminError(Object.assign(new Error("Failed"), { code: 33333 })), /^Failed: a bot is in/);
        assert.equal(groupAdminError(new Error("Failed (1)")), "Failed (1)");
    });

    it("knows the codes Zalo gives for leaving a group you are not in (167 measured live, 166 documented) and for removing a non-member (165)", () => {
        assert.deepEqual([...NOT_A_MEMBER_CODES], [166, 167]);
        assert.equal(REMOVE_NOT_IN_GROUP, 165);
    });
});
