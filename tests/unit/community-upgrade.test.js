/**
 * Making a community of a group (src/core/community-upgrade.js): what is looked at first, that one call is one request,
 * what an answer that never came says, the verification message with its waits, who may ask for either over MCP, and a
 * large group's members read page by page (src/core/group-members.js). Every id, name and number is invented.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { accountLimits } from "../../src/core/account-limits.js";
import {
    CHECK_LIMIT_MS,
    DONE_KEPT_MS,
    communityCheck,
    sendVerificationMessage,
    upgradeToCommunity,
    upgradeUnderWay,
    verificationStatus,
} from "../../src/core/community-upgrade.js";
import { noteProfiles } from "../../src/core/contact-names.js";
import { groupMemberUids } from "../../src/core/group-members.js";
import { NAMED_GROUP_MAX, namedMembers } from "../../src/core/sync-v2/deferred-names.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";
import { OWNERS_READS, PERSONS_ONLY } from "../../src/mcp/actions-social.js";
import { READ_NAMES } from "../../src/zalo/reads.js";
import { WRITES } from "../../src/zalo/writes.js";
import { ZaloApiError } from "../../src/zalo/errors.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

let next = 1000;
/** A new own id each time: a verified account is remembered by its id. */
const newOwn = () => String(++next);
const GROUP = "555";
const PERSON = "apikey:cccccccccccc";
const AGENT = "apikey:0123456789ab";

/** A session that owns GROUP; `over` replaces a method (a value, an Error, or a function). */
function session({ own = newOwn(), group = {}, settings = {}, pkgId = 0, max = 2, others = {}, ...over } = {}) {
    const calls = [];
    const groups = {
        [GROUP]: {
            groupId: GROUP,
            name: "Orchard",
            type: 1,
            creatorId: own,
            totalMember: 2,
            memVerList: [`${own}_0`, "77_0"],
            ...group,
        },
        ...others,
    };
    const answers = {
        getGroupInfo: (ids) => ({
            gridInfoMap: Object.fromEntries(ids.filter((id) => groups[id]).map((id) => [id, groups[id]])),
        }),
        getAllGroups: () => ({ gridVerMap: Object.fromEntries(Object.keys(groups).map((id) => [id, "1"])) }),
        fetchAccountInfo: () => ({ profile: { bizPkg: { pkgId } } }),
        getVerificationStatus: () => ({ status: 1 }),
        getCommunityQuota: () => ({ canUpgr: 1 }),
        upgradeGroupToCommunity: () => "",
        sendVerificationMessage: () => "",
        ...over,
    };
    const table = { group: { config: { quota_community_owner: { [pkgId]: max } } } };
    const api = {
        getOwnId: () => own,
        getContext: () => ({
            uid: own,
            settings: { ...settings, features: { ba_config: { ba_pkg_config: table } } },
        }),
    };
    for (const [name, answer] of Object.entries(answers))
        api[name] = async (...args) => {
            calls.push(name);
            const a = typeof answer === "function" ? answer(...args) : answer;
            if (a instanceof Error) throw a;
            return a;
        };
    return {
        api,
        own,
        calls,
        where: { groupId: GROUP, ownId: own },
        times: (n) => calls.filter((c) => c === n).length,
    };
}
const CHANGES = ["upgradeGroupToCommunity", "sendVerificationMessage"];
const sentNothing = (s) =>
    assert.deepEqual(
        s.calls.filter((c) => CHANGES.includes(c)),
        [],
    );

describe("the check before an upgrade", () => {
    it("says yes, with what Zalo gives, and changes nothing", async () => {
        const s = session({ settings: { group_privacy: { max_expand_member: 700 } } });
        const c = await communityCheck(s.api, s.where);
        assert.equal(c.allowed, true);
        assert.deepEqual([c.name, c.members, c.owned, c.ownedMax, c.maxMembers], ["Orchard", 2, 0, 2, 700]);
        assert.equal(c.verification.state, "verified");
        assert.equal(s.times("getCommunityQuota"), 0, "there is room by the account's own numbers");
        sentNothing(s);
    });

    it("names no number of members Zalo did not give", async () => {
        const s = session();
        assert.equal((await communityCheck(s.api, s.where)).maxMembers, null);
    });

    it("another's group, a community and a bot in the group end it at once", async () => {
        noteProfiles(new Map([["88", { zaloName: "Helper", type: 8 }]]));
        for (const [group, reason] of [
            [{ creatorId: "77" }, "NOT_OWNER"],
            [{ type: 2 }, "ALREADY_COMMUNITY"],
            [{ memVerList: ["88_0"] }, "BOT_IN_GROUP"],
        ]) {
            const s = session({ group });
            const c = await communityCheck(s.api, s.where);
            assert.deepEqual([c.allowed, c.reason], [false, reason]);
            assert.deepEqual(s.calls, ["getGroupInfo"], `${reason}: nothing more is asked`);
        }
    });

    it("as many communities as allowed: Zalo's own count decides, in its own words", async () => {
        const own = newOwn();
        const others = { 901: { groupId: "901", type: 2, creatorId: own, totalMember: 5 } };
        const no = { canUpgr: 0, error_message_localize: "No more communities." };
        const s = session({ own, max: 1, others, getCommunityQuota: no });
        const c = await communityCheck(s.api, s.where);
        assert.deepEqual([c.reason, c.owned, c.ownedMax], ["COMMUNITIES_FULL", 1, 1]);
        assert.equal(c.zaloMessage, "No more communities.");
        const plan = session({ max: 0, getCommunityQuota: no });
        assert.equal((await communityCheck(plan.api, plan.where)).reason, "COMMUNITY_NOT_ALLOWED");
        const yes = session({ own: newOwn(), max: 0 });
        assert.equal((await communityCheck(yes.api, yes.where)).allowed, true);
    });

    it("a business account is always asked about", async () => {
        const s = session({ fetchAccountInfo: { profile: { bizPkg: { pkgId: 0 }, isEnterpriseAccount: true } } });
        await communityCheck(s.api, s.where);
        assert.equal(s.times("getCommunityQuota"), 1);
    });

    it("every state of the verification; only a verified account, or a state not known, goes on", async () => {
        for (const [status, state, allowed] of [
            [1, "verified", true],
            [-5, "needed", false],
            [-4, "needed", false],
            [-3, "pending", false],
            [-2, "pending", false],
            [-1, "failed", false],
            [-6, "failed", false],
            [9, "unknown", true],
        ]) {
            const s = session({ getVerificationStatus: { status } });
            const c = await communityCheck(s.api, s.where);
            assert.deepEqual([c.verification.state, c.allowed], [state, allowed], String(status));
            if (!allowed) assert.equal(c.reason, "ACCOUNT_NOT_VERIFIED");
        }
    });

    it("what could not be read is named and left to Zalo", async () => {
        const s = session({ getVerificationStatus: new Error("no answer") });
        const c = await communityCheck(s.api, s.where);
        assert.equal(c.allowed, true);
        assert.deepEqual(
            c.notRead.filter((r) => r.what !== "bots"),
            [{ what: "verification", reason: "no answer" }],
        );
    });

    it("members whose kind is not known, or who are not listed, are said as not looked at", async () => {
        const own = newOwn();
        noteProfiles(new Map([["66", { zaloName: "Ann", type: 0 }]]));
        const bots = async (group) => {
            const c = await communityCheck(session({ own, group }).api, { groupId: GROUP, ownId: own });
            assert.equal(c.allowed, true);
            return (c.notRead ?? []).map((r) => r.what);
        };
        assert.deepEqual(await bots({ memVerList: [`${own}_0`, "66_0"] }), []);
        assert.deepEqual(await bots({ memVerList: [`${own}_0`, "65_0"] }), ["bots"]);
        assert.deepEqual(await bots({ memVerList: [`${own}_0`, "66_0"], totalMember: 3 }), ["bots"]);
    });

    it("a verified account is not asked about again", async () => {
        const s = session();
        await verificationStatus(s.api, s.own);
        await verificationStatus(s.api, s.own);
        assert.equal(s.times("getVerificationStatus"), 1);
    });
});

describe("the upgrade", () => {
    it("is one request, after the check", async () => {
        const s = session();
        assert.deepEqual(await upgradeToCommunity(s.api, s.where), { groupId: GROUP });
        assert.equal(s.times("upgradeGroupToCommunity"), 1);
        const no = session({ group: { creatorId: "77" } });
        await assert.rejects(upgradeToCommunity(no.api, no.where), { code: "NOT_OWNER" });
        sentNothing(no);
    });

    it("Zalo's refusal keeps its sentence and its code", async () => {
        const s = session({ upgradeGroupToCommunity: new ZaloApiError("Not now", 186) });
        await assert.rejects(upgradeToCommunity(s.api, s.where), {
            code: "ZALO_REFUSED",
            zaloMessage: "Not now",
            zaloCode: 186,
        });
        const bot = session({ upgradeGroupToCommunity: new ZaloApiError("A bot", 33333) });
        await assert.rejects(upgradeToCommunity(bot.api, bot.where), { code: "BOT_IN_GROUP" });
    });

    it("an answer that never came is not a refusal, and nothing is sent again", async () => {
        const s = session({ upgradeGroupToCommunity: new Error("socket hang up") });
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "RESULT_UNKNOWN", zaloMessage: null });
        assert.equal(s.times("upgradeGroupToCommunity"), 1);
    });
});

describe("one upgrade of a group at a time", () => {
    /** An answer that comes when it is let go. */
    const held = () => {
        let go;
        const answer = new Promise((resolve) => {
            go = resolve;
        });
        return { answer, go };
    };

    it("two calls at once: one request, the other is told", async () => {
        const wait = held();
        const s = session({ upgradeGroupToCommunity: () => wait.answer });
        const first = upgradeToCommunity(s.api, s.where);
        // While the first still looks at the group, and while its request runs.
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "UPGRADE_UNDER_WAY", retryAt: null });
        while (!s.times("upgradeGroupToCommunity")) await new Promise((r) => setImmediate(r));
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "UPGRADE_UNDER_WAY" });
        const c = await communityCheck(s.api, s.where);
        assert.deepEqual([c.allowed, c.reason, c.underWay], [false, "UPGRADE_UNDER_WAY", "running"]);
        wait.go("");
        assert.deepEqual(await first, { groupId: GROUP });
        assert.equal(s.times("upgradeGroupToCommunity"), 1);
    });

    it("after a success the group counts as a community while Zalo still lists it as a group", async () => {
        const s = session();
        await upgradeToCommunity(s.api, s.where);
        const c = await communityCheck(s.api, s.where);
        assert.deepEqual([c.allowed, c.reason, c.underWay], [false, "ALREADY_COMMUNITY", undefined]);
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "ALREADY_COMMUNITY" });
        assert.equal(s.times("upgradeGroupToCommunity"), 1);
        assert.equal(upgradeUnderWay({ ...s.where, now: Date.now() + DONE_KEPT_MS }), null);
    });

    it("another group or account is not held by it", async () => {
        const wait = held();
        const s = session({ upgradeGroupToCommunity: () => wait.answer });
        const first = upgradeToCommunity(s.api, s.where);
        assert.equal(upgradeUnderWay({ ...s.where, groupId: "556" }), null);
        const other = session();
        await upgradeToCommunity(other.api, other.where);
        wait.go("");
        await first;
    });

    it("after an unknown end none is sent for some minutes, and the check says until when", async () => {
        const s = session({ upgradeGroupToCommunity: new Error("socket hang up") });
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "RESULT_UNKNOWN" });
        const c = await communityCheck(s.api, s.where);
        assert.deepEqual([c.allowed, c.reason, c.underWay], [false, "UPGRADE_UNDER_WAY", "unknown"]);
        assert.ok(c.retryAt > Date.now());
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "UPGRADE_UNDER_WAY", retryAt: c.retryAt });
        assert.equal(s.times("upgradeGroupToCommunity"), 1);
        assert.equal(upgradeUnderWay({ ...s.where, now: c.retryAt }), null);
    });

    it("a group that did become a community ends the wait", async () => {
        const own = newOwn();
        const s = session({ own, upgradeGroupToCommunity: new Error("socket hang up") });
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "RESULT_UNKNOWN" });
        const after = session({ own, group: { type: 2 } });
        assert.equal((await communityCheck(after.api, after.where)).reason, "ALREADY_COMMUNITY");
        assert.equal(upgradeUnderWay(s.where), null);
    });

    it("a refusal leaves nothing behind", async () => {
        const s = session({ upgradeGroupToCommunity: new ZaloApiError("Not now", 186) });
        await assert.rejects(upgradeToCommunity(s.api, s.where), { code: "ZALO_REFUSED" });
        assert.equal(upgradeUnderWay(s.where), null);
    });

    it("a check that takes too long sends nothing, also not later", async () => {
        const wait = held();
        const s = session({ getAllGroups: () => wait.answer });
        await assert.rejects(upgradeToCommunity(s.api, { ...s.where, limitMs: 20 }), { code: "CHECK_TOO_SLOW" });
        assert.equal(upgradeUnderWay(s.where), null);
        wait.go({ gridVerMap: {} });
        await new Promise((r) => setTimeout(r, 20));
        sentNothing(s);
        assert.ok(CHECK_LIMIT_MS + 10_000 < 60_000, "the request ends before a client that waits a minute gives up");
    });
});

describe("the verification message", () => {
    const needed = { getVerificationStatus: { status: -5 } };

    it("is sent once, naming the group, and says when the next is allowed", async () => {
        let what = null;
        const s = session({
            ...needed,
            settings: { profile: { verification: { send_oa_delay: 5000 } } },
            sendVerificationMessage: (w) => void (what = w),
        });
        assert.deepEqual(await sendVerificationMessage(s.api, { ...s.where, now: 100 }), { sent: true, retryAt: 5100 });
        assert.deepEqual(what, { groupName: "Orchard", purpose: "UPGRADE_COMMUNITY" });
        assert.equal(s.times("sendVerificationMessage"), 1);
    });

    it("for a community it is about adding members", async () => {
        let what = null;
        const s = session({ ...needed, group: { type: 2 }, sendVerificationMessage: (w) => void (what = w) });
        await sendVerificationMessage(s.api, s.where);
        assert.equal(what.purpose, "ADD_COMMUNITY_MEMBER");
    });

    it("is not sent for a verified account, nor for another's group", async () => {
        const s = session();
        assert.deepEqual(await sendVerificationMessage(s.api, s.where), { sent: false, state: "verified" });
        sentNothing(s);
        const other = session({ ...needed, group: { creatorId: "77" } });
        await assert.rejects(sendVerificationMessage(other.api, other.where), { code: "NOT_OWNER" });
        sentNothing(other);
    });

    it("too soon and too many carry Zalo's own time; any other refusal waits the usual time", async () => {
        for (const [code, data, reason, retryAt] of [
            [827, { next_action_allowed_at: 9000 }, "MESSAGE_TOO_SOON", 9000],
            [828, { next_action_allowed_at: 9500 }, "MESSAGE_TOO_MANY", 9500],
            [1, undefined, "MESSAGE_NOT_SENT", 120_100],
        ]) {
            const s = session({ ...needed, sendVerificationMessage: new ZaloApiError("no", code, data) });
            await assert.rejects(sendVerificationMessage(s.api, { ...s.where, now: 100 }), { code: reason, retryAt });
            assert.equal(s.times("sendVerificationMessage"), 1);
        }
        const lost = session({ ...needed, sendVerificationMessage: new Error("timeout") });
        await assert.rejects(sendVerificationMessage(lost.api, lost.where), { code: "RESULT_UNKNOWN" });
    });
});

describe("only a person asks for either over MCP", () => {
    const ROUTING = {
        agents: [{ slug: "ai", name: "AI", credential: AGENT }],
        unmarkedCredentials: [PERSON],
    };
    function call(s, caller, args, config = {}) {
        const map = new Map();
        registerTools(
            { registerTool: (name, _meta, handler) => map.set(name, handler), caller },
            s.api,
            { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], markRead: () => 0, readCursor: () => 0 },
            { isWatched: () => true },
            { routing: ROUTING, ...config },
            { ready: true, get: () => null, search: () => [] },
            undefined,
        );
        return map.get("zalo_group")({ groupId: GROUP, allowUnknown: true, ...args }, {});
    }

    for (const action of PERSONS_ONLY) {
        it(`${action}: no agent, app or service call gets through, whatever it confirms`, async () => {
            const yes = { action, confirm: true, typedByOwner: true };
            for (const [who, caller, args, config] of [
                ["an agent", { credential: AGENT }, yes],
                ["an agent, where nothing is asked first", { credential: AGENT }, yes, { confirmMode: "off" }],
                ["an app's key", { credential: "apikey:dddddddddddd" }, yes],
                ["a local client", undefined, yes],
                ["a deleted agent's sign-in", { credential: PERSON, agent: "gone" }, yes],
                ["the chat client, for itself", { credential: PERSON }, { action, confirm: true }],
                ["the chat client, for a message", { credential: PERSON }, { ...yes, forMsgId: "1" }],
            ]) {
                const s = session({ getVerificationStatus: { status: action === "verify_message" ? -5 : 1 } });
                const r = await call(s, caller, args, config);
                assert.equal(r.isError, true, who);
                assert.match(r.content[0].text, /ONLY_THE_OWNER/, who);
                assert.deepEqual(s.calls, [], `${who}: Zalo is not asked`);
            }
        });

        it(`${action}: the owner in a chat client does, once, and confirms`, async () => {
            const typed = { action, typedByOwner: true };
            const over = { getVerificationStatus: { status: action === "verify_message" ? -5 : 1 } };
            const s = session(over);
            const asked = await call(s, { credential: PERSON }, typed);
            assert.match(asked.content[0].text, /confirmationRequired/);
            sentNothing(s);
            const r = await call(s, { credential: PERSON }, { ...typed, confirm: true });
            assert.notEqual(r.isError, true, r.content[0].text);
            assert.equal(s.calls.filter((c) => CHANGES.includes(c)).length, 1);
        });
    }

    it("a refusal tells the client its reason, Zalo's sentence and the time", async () => {
        const s = session({
            getVerificationStatus: { status: -5 },
            sendVerificationMessage: new ZaloApiError("Wait", 827, { next_action_allowed_at: 9000 }),
        });
        const args = { action: "verify_message", typedByOwner: true, confirm: true };
        const { structuredContent: said } = await call(s, { credential: PERSON }, args);
        assert.deepEqual([said.reason, said.code, said.retryAt], ["MESSAGE_TOO_SOON", 827, 9000]);
    });

    describe("what the reads say of the account", () => {
        /** A daemon's view of who sent which message: "1" is the owner's, "2" another person's. */
        const router = {
            access: () => ({ ok: true }),
            audienceOf: (_t, { forMsgId }) => ({ owner: forMsgId === "1", group: null }),
            isOwnerConnection: () => true,
        };
        const ask = (action, forMsgId) => {
            const s = session();
            const map = new Map();
            registerTools(
                {
                    registerTool: (name, _meta, handler) => map.set(name, handler),
                    caller: { credential: AGENT },
                },
                s.api,
                {
                    router,
                    read: () => ({ messages: [], cursor: 0 }),
                    getStats: () => [],
                    markRead: () => 0,
                    readCursor: () => 0,
                },
                { isWatched: () => true },
                { routing: ROUTING },
                { ready: true, get: () => null, search: () => [] },
                undefined,
            );
            const args = { action, groupId: GROUP, allowUnknown: true, ...(forMsgId && { forMsgId }) };
            return map
                .get("zalo_group")(args, {})
                .then((r) => ({ r, s }));
        };
        for (const action of OWNERS_READS)
            it(`${action}: for the owner and his agents' own work, not for another person who asks`, async () => {
                for (const forMsgId of ["1", null]) {
                    const { r } = await ask(action, forMsgId);
                    assert.notEqual(r.isError, true, r.content[0].text);
                }
                const { r, s } = await ask(action, "2");
                assert.match(r.content[0].text, /ONLY_THE_OWNER/);
                assert.deepEqual(s.calls, []);
            });
        for (const action of PERSONS_ONLY)
            it(`${action}: a message it answers refuses it, the owner's too`, async () => {
                const { r, s } = await ask(action, "1");
                assert.match(r.content[0].text, /ONLY_THE_OWNER/);
                assert.deepEqual(s.calls, []);
            });
    });

    it("the raw calls do not reach either", () => {
        const paths = Object.values(WRITES).map((w) => w.path);
        for (const path of ["/api/group/upgrade/community", "/api/social/ekyc/push-oa"])
            assert.ok(!paths.includes(path), path);
        assert.ok(!READ_NAMES.some((n) => /upgrade|ekyc/.test(n)));
    });
});

describe("what the settings say of communities", () => {
    it("Zalo's numbers, the usual ones for the waits, and unknown where Zalo says nothing", () => {
        const none = accountLimits({}).community;
        assert.deepEqual(none.enabled, { value: null, source: null });
        assert.deepEqual(none.members, { value: null, source: null });
        assert.deepEqual([none.from.value, none.warnFrom.value, none.messageDelayMs.value], [100, 100, 120_000]);
        const said = accountLimits(
            {
                group_privacy: {
                    max_expand_member: 700,
                    grouptype_threshold: 60,
                    minimum_warn_upgrade: 50,
                    community: { enable_upgrade: 0 },
                },
                features: {
                    ba_config: {
                        ba_pkg_config: { group: { config: { enable_create_community_any_size: { 2: 1 } } } },
                    },
                },
            },
            { pkgId: 2 },
        ).community;
        assert.deepEqual(
            [said.enabled.value, said.members.value, said.from.value, said.warnFrom.value, said.anySize.value],
            [false, 700, 60, 50, true],
        );
    });
});

describe("a large group's members", () => {
    const ids = (from, n) => Array.from({ length: n }, (_, i) => String(from + i));
    const large = (listed, total, getGroupMemberPage) =>
        session({
            group: { memVerList: listed.map((id) => `${id}_0`), totalMember: total },
            getGroupMemberPage,
        });

    it("one answer with everybody asks for no page", async () => {
        const s = large(ids(1, 3), 3, () => assert.fail("no page"));
        const g = await groupMemberUids(s.api, GROUP);
        assert.deepEqual([g.uids.length, g.complete], [3, true]);
    });

    it("the others are read page by page, the admins of a page too", async () => {
        const all = ids(1, 230);
        const pages = [];
        const s = large(all.slice(0, 50), 230, (_id, page, count) => {
            pages.push(page);
            const people = all.slice((page - 1) * count, page * count).map((id) => ({ id }));
            return {
                admins: page === 3 ? people.slice(0, 1) : [],
                currentMems: page === 3 ? people.slice(1) : people,
                hasMoreMember: page < 3 ? 1 : 0,
            };
        });
        const g = await groupMemberUids(s.api, GROUP);
        assert.deepEqual([g.uids.length, new Set(g.uids).size, g.complete], [230, 230, true]);
        assert.deepEqual(pages, [1, 2, 3]);
    });

    it("a walk where every page names new people ends at the size Zalo gave", async () => {
        // The pages never reach the members counted: nobody of the list is in them, and Zalo always says there is more.
        let fresh = 10_000;
        const s = large(["1"], 1000, (_id, _page, count) => ({
            currentMems: ids((fresh += count), count - 1).map((id) => ({ id })),
            hasMoreMember: 1,
        }));
        const g = await groupMemberUids(s.api, GROUP);
        assert.equal(s.times("getGroupMemberPage"), 11);
        assert.equal(g.uids.length, 1 + 10 * 99 + 99);
        const slow = large(["1"], 5000, (_id, page) => ({
            currentMems: [{ id: String(20_000 + page) }],
            hasMoreMember: 1,
        }));
        assert.equal((await groupMemberUids(slow.api, GROUP)).complete, false);
        assert.equal(slow.times("getGroupMemberPage"), 51);
    });

    it("ids are digits only, without a version", async () => {
        const s = large(["1"], 4, () => ({
            admins: [{ id: "2_0" }],
            currentMems: [{ id: "3" }, { id: "x" }, {}],
            memberIds: ["4_12", "2"],
            hasMoreMember: 0,
        }));
        assert.deepEqual((await groupMemberUids(s.api, GROUP)).uids, ["1", "2", "3", "4"]);
    });

    it("work nobody waits for leaves a very large group alone after one request", async () => {
        const s = large(["1"], NAMED_GROUP_MAX + 1, () => assert.fail("no page"));
        await assert.rejects(namedMembers(s.api, GROUP), /members are not read/);
        assert.deepEqual(s.calls, ["getGroupInfo"]);
    });

    it("hidden members, a page that fails: what was read, said as not complete", async () => {
        const head = { admins: [{ id: "1" }], currentMems: [], hasMoreMember: 1 };
        const hidden = large(["1"], 500, () => head);
        const g = await groupMemberUids(hidden.api, GROUP);
        assert.deepEqual([g.uids, g.totalMember, g.complete], [["1"], 500, false]);
        assert.equal(hidden.times("getGroupMemberPage"), 2);
        const broken = large(["1"], 500, () => new Error("no"));
        assert.deepEqual((await groupMemberUids(broken.api, GROUP)).uids, ["1"]);
    });
});
