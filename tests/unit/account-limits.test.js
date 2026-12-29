/**
 * What Zalo allows an account (src/core/account-limits.js): the numbers per zBusiness package and zCloud state, where
 * each came from, and the checks before a request that use them. Every number in the settings here is invented, and
 * differs from the default, so a value taken from the wrong place is seen.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countMarkedSince, initDb, insertMessage } from "../../src/core/db.js";
import {
    accountLimits,
    assertAutoDeleteTime,
    assertRecall,
    assertWithin,
    sessionSettings,
} from "../../src/core/account-limits.js";
import { readAccountStatus, describeAccountStatus } from "../../src/core/account-status.js";
import { createAutoReplyRule, updateAutoReplyRule } from "../../src/core/auto-reply.js";
import {
    addProduct,
    addQuickMessage,
    createCatalog,
    editProduct,
    editQuickMessage,
    renameCatalog,
} from "../../src/core/business-edits.js";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { AUTO_DELETE_TTLS, setAutoDelete } from "../../src/core/conversation-actions.js";
import { addPollOptions, newPollError } from "../../src/core/polls.js";
import { FRIEND_EXTRA_ACTIONS, GROUP_EXTRA_ACTIONS } from "../../src/mcp/actions-social.js";
import { CONVERSATION_ACTIONS } from "../../src/mcp/actions-conversation.js";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GIB = 1024 ** 3;
const PACKAGES = [0, 1, 2, 3, 4, 5, 6];
const byPkg = (f) => Object.fromEntries(PACKAGES.map((p) => [p, f(p)]));
const LONG = [DAY, 7 * DAY, 14 * DAY, 0];

/** A table for every package: only package 5 has 1 hour, package 0 has no auto-reply and no product. */
const TABLE = {
    qm: { enable: byPkg(() => 1), config: { limit_template_create: byPkg((p) => 2 + 10 * p) } },
    ar: { config: { limit_template_create: byPkg((p) => 3 * p), limit_template_active: byPkg((p) => 2 * p) } },
    contact: { config: { limit_num_friend: byPkg((p) => 700 + p) } },
    group: { config: { limit_group_joined: byPkg((p) => 200 + p), quota_community_owner: byPkg((p) => p) } },
    chat: { config: { chat_privacy_ttl_durations: byPkg((p) => (p === 5 ? [HOUR, ...LONG] : LONG)) } },
    catalog: {
        config: {
            limit_total_product_create: byPkg((p) => 4 * p),
            limit_total_catalog_create: byPkg((p) => 5 * p),
            limit_photo_per_product: byPkg((p) => (p ? 6 : 0)),
        },
    },
    profile: { config: { limit_search_friend_by_phone_monthly: byPkg((p) => 33 + p) } },
    search: { config: { limit_search_friend_by_phone_per_hour: byPkg(() => 4) } },
};
/** Settings that name every limit, each other than its default. */
const settings = () => ({
    chat: { time_undomsg: 7200 },
    common: { limit_pin_messages: 6 },
    group: { max_member: 90, max_invited_users: 3 },
    group_poll: { min_options: 2, max_options: 5 },
    multi_group_settings: { max_invite: 2 },
    features: {
        ba_config: { ba_pkg_config: TABLE },
        ttl: { durations: [HOUR, ...LONG] },
        quick_message: {
            max_creation_quantity: 1,
            max_keyword_length: 8,
            max_msg_content_size: 40,
            max_a_photo_size: 7,
        },
        groupPoll: { max_question_length: 30, max_option_length: 12 },
        forward_conv_limit: 11,
        common_settings: { forward_group_limit_mem: 12 },
        sharefile: { max_size_share_file_v3: 512, max_file: 13 },
        multi_site_upload: { zcloud_upload_file_max_size: 4 * GIB },
        file_photo_limit: { enable_upload_original: 1 },
        pin_setting: { maxPinOther: 7 },
        group_topics: { pin_limit: 4 },
        product_catalog: {
            limit_length_name_catalog: 9,
            limit_length_name_prod: 10,
            limit_price_num: 6,
            limit_length_des: 25,
        },
        report_v2: { max_msg_attach: 2 },
        important_msg_config: { limit_send_11: 21, gap_send_11: 1234 },
    },
});
it("the largest group messages may disappear in, when Zalo names one", () => {
    const max = (ttl) => accountLimits({ features: { ttl } }).autoDelete.groupMembers;
    assert.deepEqual(max({ support_group_size: 40 }), { value: 40, source: "zalo" });
    assert.deepEqual(max({}), { value: null, source: "default" });
});

describe("important and urgent messages", () => {
    it("a day's most, the time between two, and how many went out since midnight", () => {
        const { marked } = accountLimits(settings(), { markedToday: 4 });
        assert.deepEqual(marked, {
            day: { value: 21, source: "zalo" },
            gapMs: { value: 1234, source: "zalo" },
            today: { value: 4, source: "cache" },
        });
        const none = accountLimits({ features: { important_msg_config: { limit_send_11: -1 } } }).marked;
        assert.deepEqual([none.day.value, none.gapMs.value, none.today.value], [-1, 600_000, null]);
    });

    it("counts the account's own ones only, of every conversation", () => {
        const dir = mkdtempSync(join(tmpdir(), "zalo-marked-"));
        const handle = initDb(join(dir, "a.db"));
        const add = (msgId, senderId, timestamp, urgency) =>
            insertMessage({
                msgId,
                threadId: "7",
                senderId,
                text: "x",
                type: "text",
                timestamp,
                raw_data: JSON.stringify({ urgency }),
            });
        add("1", "0", 5000, 1);
        add("2", "100", 6000, 2);
        add("3", "200", 6000, 2);
        add("4", "0", 6000, undefined);
        add("5", "0", 4000, 1);
        assert.equal(countMarkedSince("100", 5000), 2);
        handle.close();
        rmSync(dir, { recursive: true, force: true });
    });
});

/** A session holding `s`, on a package; every other call is recorded and answered with `{}` or from `replies`. */
function session(s, { pkgId, replies = {} } = {}) {
    const sent = [];
    const api = new Proxy(
        {},
        {
            get(_t, name) {
                if (typeof name !== "string" || name === "then") return undefined;
                if (name === "getContext") return () => ({ settings: s });
                return async (...args) => {
                    if (name === "fetchAccountInfo") {
                        sent.push(["fetchAccountInfo"]);
                        if (pkgId instanceof Error) throw pkgId;
                        return { profile: pkgId === undefined ? {} : { bizPkg: { pkgId } } };
                    }
                    sent.push([name, ...args]);
                    if (replies[name] instanceof Error) throw replies[name];
                    return replies[name] ?? {};
                };
            },
        },
    );
    return { api, sent };
}
const live = (value) => ({ value, source: "zalo" });
const assumed = (value) => ({ value, source: "default" });
const unknown = { value: null, source: null };

describe("the limits of an account", () => {
    for (const pkgId of PACKAGES) {
        it(`package ${pkgId}: its own row of Zalo's table, and the general numbers`, () => {
            const l = accountLimits(settings(), { pkgId });
            assert.deepEqual(l.quickMessages.max, live(2 + 10 * pkgId));
            assert.deepEqual(l.autoReplies, {
                max: live(3 * pkgId),
                active: live(2 * pkgId),
                people: assumed(50),
            });
            assert.deepEqual(l.friends, live(700 + pkgId));
            assert.deepEqual(l.groupsJoined, live(200 + pkgId));
            assert.deepEqual(l.communitiesOwned, live(pkgId));
            assert.deepEqual(l.autoDeleteMs, live(pkgId === 5 ? [HOUR, ...LONG] : LONG));
            assert.deepEqual(l.catalog.products, live(4 * pkgId));
            assert.deepEqual(l.catalog.catalogs, live(5 * pkgId));
            assert.deepEqual(l.catalog.photos, live(pkgId ? 6 : 0));
            assert.deepEqual(l.phoneSearch, { perCall: live(4), perHour: live(4), perMonth: live(33 + pkgId) });
            // The same on every package.
            assert.deepEqual(l.recallSeconds, live(7200));
            assert.deepEqual(l.poll, {
                question: live(30),
                option: live(12),
                minOptions: live(2),
                maxOptions: live(5),
            });
        });
    }

    it("takes every general number from the settings when they name it", () => {
        const l = accountLimits(settings(), { pkgId: 1 });
        assert.deepEqual(
            [l.quickMessages.keyword, l.quickMessages.text, l.quickMessages.photoMb],
            [live(8), live(40), live(7)],
        );
        assert.deepEqual(l.forward, { conversations: live(11), groupMembers: live(12) });
        assert.deepEqual(l.pins, { main: live(6), other: live(7), board: live(4) });
        assert.deepEqual(l.invite, { people: live(3), groups: live(2) });
        assert.deepEqual([l.group.members, l.file.count, l.report.messages], [live(90), live(13), live(2)]);
        assert.deepEqual(
            [l.catalog.name, l.catalog.productName, l.catalog.priceDigits, l.catalog.description],
            [live(9), live(10), live(6), live(25)],
        );
    });

    it("the largest photo that goes as one: the larger of the settings' two numbers, else 10 MB", () => {
        const of = (sharefile) => accountLimits({ features: { sharefile } }).photo.bytes;
        assert.deepEqual(of({ max_size_photo: 12 }), live(12 * 1024 * 1024));
        assert.deepEqual(of({ max_size_photo: 12, max_resize_photo: 20 }), live(20 * 1024 * 1024));
        assert.deepEqual(of({}), assumed(10 * 1024 * 1024));
    });

    it("says default for what the settings leave out, and null for what only a plan could tell", () => {
        for (const empty of [{}, null, { features: { quick_message: { max_keyword_length: 0 } } }]) {
            const l = accountLimits(empty, { pkgId: 1 });
            assert.deepEqual(l.recallSeconds, assumed(300));
            assert.deepEqual([l.recall.messages, l.select.messages], [assumed(50), assumed(100)]);
            assert.deepEqual(l.autoDeleteMs, assumed([HOUR, ...LONG]), "no row: Zalo leaves nothing out");
            assert.deepEqual(l.quickMessages, {
                max: assumed(50),
                keyword: assumed(20),
                text: assumed(2800),
                photoMb: assumed(10),
            });
            assert.deepEqual(l.poll, {
                question: assumed(200),
                option: assumed(120),
                minOptions: assumed(2),
                maxOptions: assumed(30),
            });
            assert.deepEqual(l.forward, { conversations: assumed(100), groupMembers: assumed(100) });
            assert.deepEqual(l.pins, { main: assumed(5), other: assumed(5), board: assumed(10) });
            assert.deepEqual(l.invite, { people: assumed(50), groups: assumed(10) });
            assert.deepEqual(l.phoneSearch, { perCall: assumed(30), perHour: unknown, perMonth: unknown });
            assert.deepEqual([l.friends, l.autoReplies.max, l.catalog.products], [unknown, unknown, unknown]);
            assert.deepEqual(l.file.bytes, unknown);
        }
    });

    it("an unknown package: null where the package decides, never 0 and never another package's number", () => {
        const l = accountLimits(settings());
        for (const v of [
            l.autoDeleteMs,
            l.quickMessages.max,
            l.autoReplies.max,
            l.autoReplies.active,
            l.friends,
            l.groupsJoined,
            l.communitiesOwned,
            l.catalog.products,
            l.catalog.catalogs,
            l.phoneSearch.perMonth,
        ])
            assert.deepEqual(v, unknown);
        assert.deepEqual(l.recallSeconds, live(7200), "what no plan decides is still known");
    });

    it("a package the table does not list has no row: nothing is made up for it", () => {
        const l = accountLimits(settings(), { pkgId: 9 });
        assert.deepEqual([l.friends, l.autoReplies.max], [unknown, unknown]);
        assert.deepEqual(l.quickMessages.max, live(1), "the general number is all there is");
    });

    it("reads the settings sent after sign-in over what the sign-in answer carried, and survives a session without", () => {
        const api = {
            getContext: () => ({ loginInfo: { settings: { a: 1, b: 1 } }, settings: { b: 2 } }),
        };
        assert.deepEqual(sessionSettings(api), { a: 1, b: 2 });
        assert.deepEqual(sessionSettings({}), {});
        assert.deepEqual(sessionSettings(null), {});
    });

    describe("the features of the two answers", () => {
        const merged = (signIn, server) => {
            const ctx = { loginInfo: { settings: signIn }, settings: server };
            const before = structuredClone(ctx);
            const settings = sessionSettings({ getContext: () => ctx });
            assert.deepEqual(ctx, before, "the session's own settings are left as they were");
            return settings;
        };
        const features = (signIn, server) => merged({ features: signIn }, { features: server }).features;

        it("a switch only one of them names keeps that one's value, a 0 and a false too", () => {
            assert.deepEqual(features({ a: 0, b: false }, { c: 1 }), { a: 0, b: false, c: 1 });
            assert.deepEqual(features({ a: 1 }, { c: 0, d: false }), { a: 1, c: 0, d: false });
        });

        it("a switch both name has the value sent after sign-in", () => {
            assert.deepEqual(features({ a: 1, b: 0 }, { a: 0, b: 1 }), { a: 0, b: 1 });
        });

        it("a feature that is an object is merged one level deep, no deeper", () => {
            assert.deepEqual(
                features(
                    { x: { only: 1, both: 1, inner: { a: 1 }, list: [1, 2] } },
                    { x: { both: 2, more: 3, inner: { b: 2 }, list: [3] } },
                ),
                { x: { only: 1, both: 2, more: 3, inner: { b: 2 }, list: [3] } },
            );
        });

        it("what is not an object does not replace one, an object replaces anything else", () => {
            assert.deepEqual(features({ x: { a: 1 }, y: 1, z: [1] }, { x: null, y: { b: 2 }, z: [2] }), {
                x: { a: 1 },
                y: { b: 2 },
                z: [2],
            });
        });

        it("one answer without features leaves the other's", () => {
            assert.deepEqual(merged({ features: { a: 1 } }, {}).features, { a: 1 });
            assert.deepEqual(merged({ features: { a: 1 } }, { features: null }).features, { a: 1 });
            assert.deepEqual(merged({}, { features: { a: 1 } }).features, { a: 1 });
            assert.deepEqual(merged(undefined, { features: { a: 1 } }).features, { a: 1 });
            assert.deepEqual(merged({ features: { a: 1 } }, undefined).features, { a: 1 });
        });

        it("every other group of settings is taken whole", () => {
            assert.deepEqual(merged({ chat: { a: 1 }, group: { b: 1 } }, { chat: { c: 1 } }), {
                chat: { c: 1 },
                group: { b: 1 },
            });
        });

        it("a limit only the sign-in answer names is used", () => {
            const l = accountLimits(
                merged(
                    { features: { max_msg_per_recall: 7, report_v2: { max_msg_attach: 4, max_img_attach: 2 } } },
                    { features: { forward_conv_limit: 9, report_v2: { max_img_attach: 3 } } },
                ),
            );
            assert.deepEqual(l.recall.messages, live(7));
            assert.deepEqual(l.forward.conversations, live(9));
            assert.deepEqual([l.report.messages, l.report.pictures], [live(4), live(3)]);
        });
    });
});

describe("the limits in account-status", () => {
    const read = async (plan, { pkgId = 0, s = settings() } = {}) => {
        const asked = [];
        const answer = (name, value) => async () => {
            asked.push(name);
            if (value instanceof Error) throw value;
            return value;
        };
        const status = await readAccountStatus(
            { getContext: () => ({ settings: s }) },
            {
                now: Date.UTC(2026, 11, 26),
                read: {
                    profile: answer("profile", pkgId instanceof Error ? pkgId : { profile: { bizPkg: { pkgId } } }),
                    usage: answer(
                        "usage",
                        plan instanceof Error ? plan : { plan, quota: GIB, usage: 1, service_usage: {} },
                    ),
                    settings: answer("settings", {}),
                    subscription: answer("subscription", {}),
                },
            },
        );
        return { status, asked, limits: status.limits };
    };

    for (const [name, plan, paid] of [
        ["free", -1, false],
        ["paid", 0, true],
        ["in its grace time", 100, false],
        ["ended", 69, false],
        ["of a number Zalo does not name, which counts as paid there", 42, true],
    ]) {
        it(`zCloud ${name}: file size and original photos`, async () => {
            const { limits } = await read(plan);
            assert.deepEqual(limits.file.bytes, live(GIB / 2), "what this engine can send");
            assert.deepEqual(limits.file.planBytes, live(paid ? 4 * GIB : GIB / 2));
            assert.deepEqual(limits.photo.original, live(paid));
        });
    }

    it("zCloud not read: the plan's file size and original photos are null", async () => {
        const { limits } = await read(new Error("offline"));
        assert.deepEqual([limits.file.planBytes, limits.photo.original], [unknown, unknown]);
        assert.deepEqual(limits.file.bytes, live(GIB / 2));
    });

    it("the profile not read: the package's limits are null, and the text leaves them out", async () => {
        const { status, limits } = await read(-1, { pkgId: new Error("offline") });
        assert.deepEqual([limits.autoDeleteMs, limits.quickMessages.max, limits.friends], [unknown, unknown, unknown]);
        const text = describeAccountStatus(status).join("\n");
        assert.match(text, /Limits: recall within 2 h; files up to 512\.0 MB, 13 per send\./);
    });

    it("asks Zalo nothing more, and says the limits in words", async () => {
        const { status, asked } = await read(-1, { pkgId: 5 });
        assert.deepEqual(asked, ["profile", "usage", "settings"]);
        assert.match(
            describeAccountStatus(status).join("\n"),
            /Limits: recall within 2 h; auto-delete off, 1 h, 1 d, 7 d, 14 d; 52 quick message\(s\); 15 auto-reply rule\(s\); files/,
        );
    });

    it("original photos are off, not unknown, when the settings switch them off", async () => {
        const s = settings();
        s.features.file_photo_limit.enable_upload_original = 0;
        assert.deepEqual((await read(0, { s })).limits.photo.original, live(false));
        delete s.features.file_photo_limit;
        assert.deepEqual((await read(0, { s })).limits.photo.original, assumed(false));
    });
});

describe("the checks before a request", () => {
    const ids = (n) => Array.from({ length: n }, (_, i) => String(1000 + i));
    const x = (n) => "x".repeat(n);
    /** [what, how many are refused by default, the most that pass, the same for the settings above] */
    const CASES = [
        ["quickKeyword", x, 20, 8],
        ["quickText", x, 2800, 40],
        ["catalogName", x, 36, 9],
        ["productName", x, 120, 10],
        ["priceDigits", (n) => "9".repeat(n), 12, 6],
        ["description", x, 3000, 25],
        ["phones", ids, 30, 4],
        ["addPeople", ids, 50, 3],
        ["inviteGroups", ids, 10, 2],
        ["autoReplyPeople", ids, 50, 50],
        ["reportMessages", ids, 10, 2],
    ];
    for (const [check, make, byDefault, byZalo] of CASES) {
        it(`${check}: ${byDefault} when the settings do not say, else the account's own number`, () => {
            for (const [s, max] of [
                [{}, byDefault],
                [settings(), byZalo],
            ]) {
                const { api } = session(s);
                assert.doesNotThrow(() => assertWithin(api, { [check]: make(max) }));
                assert.throws(
                    () => assertWithin(api, { [check]: make(max + 1) }),
                    new RegExp(`at most ${max} .*\\(${max + 1} given\\)\\. Nothing was sent`),
                );
            }
        });
    }

    it("a live number above the default is allowed: Zalo's word, not ours", () => {
        const { api } = session({ features: { quick_message: { max_keyword_length: 60 } } });
        assert.doesNotThrow(() => assertWithin(api, { quickKeyword: x(60) }));
    });

    it("counts a price's digits, not its separators, and one person once; what is not given is not checked", () => {
        const { api } = session({});
        assert.doesNotThrow(() => assertWithin(api, { priceDigits: "999.999.999.999 đ", description: undefined }));
        assert.doesNotThrow(() => assertWithin(api, { phones: [...ids(30), ...ids(30)] }));
    });

    it("the refusal never repeats the text", () => {
        const { api } = session({});
        assert.throws(
            () => assertWithin(api, { quickKeyword: "secret-words-secret-words" }),
            (e) => !e.message.includes("secret"),
        );
    });

    /** Each action over its limit: refused, and nothing written at Zalo. */
    const over = {
        "a new quick message": (api) => addQuickMessage(api, { keyword: x(21), title: "t" }),
        "a quick message's new text": (api) => editQuickMessage(api, 1, { title: x(2801) }),
        "a new catalog": (api) => createCatalog(api, x(37)),
        "a catalog's new name": (api) => renameCatalog(api, "1", x(37)),
        "a new product": (api) => addProduct(api, { productName: x(121), price: "1", description: "" }),
        "a product's new price": (api) => editProduct(api, { catalogId: "1", productId: "2", price: "9".repeat(13) }),
        "a new auto-reply": (api) =>
            createAutoReplyRule(api, { content: "Away", scope: "friends_include", userIds: ids(51) }),
        "an auto-reply's people": (api) => updateAutoReplyRule(api, 1, { userIds: ids(51) }),
        "a poll's new option": (api) => addPollOptions(api, 1, ["ok", x(121)], false),
        find_phones: (api) => FRIEND_EXTRA_ACTIONS.find_phones.run({ phones: ids(31) }, { api }),
        invite_to: (api) => GROUP_EXTRA_ACTIONS.invite_to.run({ userId: "1", groupIds: ids(11) }, { api }),
        report: (api) =>
            CONVERSATION_ACTIONS.report.run(
                { threadId: "1", reason: "annoy", msgIds: ids(11) },
                { api, threadType: () => 0, threadTypeName: () => "dm", ownId: () => "2" },
            ),
    };
    for (const [name, run] of Object.entries(over)) {
        it(`${name} over the limit is refused before anything is sent`, async () => {
            const { api, sent } = session({});
            await assert.rejects(async () => run(api), /at most \d+/);
            assert.deepEqual(sent, []);
        });
    }

    it("within the limits the call goes out as before", async () => {
        const { api, sent } = session({});
        await addQuickMessage(api, { keyword: x(20), title: x(2800) });
        await addPollOptions(api, 7, [x(120)], true);
        assert.deepEqual(sent, [
            ["addQuickMessage", { keyword: x(20), title: x(2800) }],
            ["addPollOptions", { pollId: 7, options: [{ content: x(120), voted: true }], votedOptionIds: [] }],
        ]);
    });

    it("a new poll: its question, how many options, and each option's length, by the account's numbers", () => {
        const plain = session({}).api;
        assert.equal(newPollError(plain, { question: x(200), options: [x(120), "b"] }), null);
        assert.match(newPollError(plain, { question: x(201), options: ["a", "b"] }), /question .* at most 200/);
        assert.match(newPollError(plain, { question: "q", options: ["a", x(121)] }), /at most 120 .*option 2 has 121/);
        assert.match(newPollError(plain, { question: "q", options: ["a"] }), /at least 2/);
        assert.match(newPollError(plain, { question: "q", options: ids(31) }), /at most 30 options/);
        const other = session(settings()).api;
        assert.match(newPollError(other, { question: "q", options: ids(6) }), /at most 5 options/);
        assert.match(newPollError(other, { question: "q", options: ["a", x(13)] }), /at most 12/);
    });
});

describe("auto-delete after 1 hour", () => {
    const set = (api, ttl) => setAutoDelete(api, { ttl: AUTO_DELETE_TTLS[ttl], threadId: "1", type: 0, pauseMs: 1 });

    for (const pkgId of PACKAGES) {
        it(`package ${pkgId}: ${pkgId === 5 ? "allowed, its row has it" : "refused, its row leaves it out"}`, async () => {
            const { api, sent } = session(settings(), { pkgId });
            if (pkgId === 5) {
                await set(api, "1h");
                assert.deepEqual(sent.at(-1), ["updateAutoDeleteChat", HOUR, "1", 0]);
            } else {
                await assert.rejects(set(api, "1h"), /not part of this account's zBusiness package/);
                assert.deepEqual(sent, [["fetchAccountInfo"]], "nothing was changed");
            }
        });
    }

    it("Zalo decides when the package, or its row, is not known", async () => {
        for (const [s, pkgId] of [
            [settings(), undefined],
            [settings(), new Error("offline")],
            [settings(), 9],
            [{}, 0],
        ]) {
            const { api, sent } = session(s, { pkgId });
            await set(api, "1h");
            assert.equal(sent.at(-1)[0], "updateAutoDeleteChat");
        }
    });

    it("the other times, and off, ask for no profile", async () => {
        for (const ttl of ["off", "1d", "7d", "14d"]) {
            const { api, sent } = session(settings(), { pkgId: 0 });
            await set(api, ttl);
            assert.deepEqual(
                sent.map(([m]) => m),
                ["updateAutoDeleteChat"],
            );
        }
        await assertAutoDeleteTime(session(settings(), { pkgId: 0 }).api, 0);
    });
});

describe("a recall is refused before anything is sent", () => {
    const api = (settings) => ({ getContext: () => ({ settings }) });
    const now = 10_000_000;

    it("for more messages than Zalo takes at once", () => {
        const two = api({ features: { max_msg_per_recall: 2 } });
        assertRecall(two, [null, null], now);
        assert.throws(() => assertRecall(two, [null, null, null], now), /^Error: RECALL_TOO_MANY: at most 2 /);
    });

    it("for one sent too long ago, only where Zalo's settings carry the time", () => {
        const hour = api({ chat: { time_undomsg: 3600 } });
        assertRecall(hour, [now - 3_600_000, null], now);
        assert.throws(() => assertRecall(hour, [now, now - 3_600_001], now), /^Error: RECALL_TOO_LATE: .* 1 of 2 /);
        assertRecall(api({}), [now - 9_000_000], now);
    });
});
