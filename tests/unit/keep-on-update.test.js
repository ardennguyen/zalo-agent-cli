/**
 * Zalo's update calls replace the whole item. These hold that a change sends back what the caller did not name, that a
 * read that fails changes nothing, and that an auto-reply for friends never answers strangers.
 *
 * Every assertion reads what reaches the session call, so it goes red when a field is dropped, reset or made up.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    audienceOf,
    createAutoReplyRule,
    describeAutoReplies,
    updateAutoReplyRule,
} from "../../src/core/auto-reply.js";
import { editProduct, editQuickMessage, renameCatalog } from "../../src/core/business-edits.js";
import { profileUpdatePayload } from "../../src/core/profile-settings.js";

const LAN = "1000000000000000002";
const HOA = "1000000000000000003";

/** A session that answers `replies` and keeps what each call was given. */
function session(replies = {}) {
    const calls = [];
    const api = new Proxy(
        {},
        {
            get:
                (_t, method) =>
                async (...args) => {
                    calls.push({ method, args });
                    const r = replies[method];
                    if (r instanceof Error) throw r;
                    return r ?? {};
                },
        },
    );
    const sent = (method) => calls.filter((c) => c.method === method).map((c) => c.args);
    return { api, calls, sent };
}

const RULE = {
    id: 7,
    enable: false,
    content: "Away",
    startTime: 1700000000000,
    endTime: 1700086400000,
    recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;"],
    scope: 2,
    uids: [LAN],
};
const withRule = (over = {}) => session({ getAutoReplyList: { item: [{ ...RULE, ...over }], version: 3 } });

describe("whom an auto-reply answers", () => {
    const created = async (input) => {
        const s = session();
        await createAutoReplyRule(s.api, { content: "Away", ...input });
        const [[p]] = s.sent("createAutoReply");
        return { scope: p.scope, uids: p.uids };
    };

    it("each word sends Zalo's code; friends is 'friends except' nobody, never strangers", async () => {
        assert.deepEqual(await created({}), { scope: 0, uids: [] });
        assert.deepEqual(await created({ scope: "all" }), { scope: 0, uids: [] });
        assert.deepEqual(await created({ scope: "strangers" }), { scope: 1, uids: [] });
        assert.deepEqual(await created({ scope: "friends" }), { scope: 3, uids: [] });
        assert.deepEqual(await created({ scope: "friends_include", userIds: [LAN] }), { scope: 2, uids: [LAN] });
        assert.deepEqual(await created({ scope: "friends_except", userIds: [LAN] }), { scope: 3, uids: [LAN] });
    });

    it("Zalo's own number is sent as given", async () => {
        assert.deepEqual(await created({ scope: "1" }), { scope: 1, uids: [] });
        assert.deepEqual(await created({ scope: "3" }), { scope: 3, uids: [] });
        assert.deepEqual(await created({ scope: "2", userIds: [LAN] }), { scope: 2, uids: [LAN] });
    });

    it("people named with no scope are the only ones answered", async () => {
        assert.deepEqual(await created({ userIds: [LAN] }), { scope: 2, uids: [LAN] });
    });

    it("an audience that does not hold together is refused and nothing is sent", async () => {
        for (const [input, why] of [
            [{ scope: "friends_include" }, /needs the user ids/],
            [{ scope: "2" }, /needs the user ids/],
            [{ scope: "friends_except" }, /for every friend use scope friends/],
            [{ scope: "friends", userIds: [LAN] }, /friends_include .* or friends_except/],
            [{ scope: "strangers", userIds: [LAN] }, /only with scope/],
            [{ scope: "4" }, /Unknown scope/],
            [{ scope: "toString" }, /Unknown scope/],
            [{ content: "   " }, /text is empty/],
            [{ startTime: 2000, endTime: 1000 }, /end must be after/],
        ]) {
            const s = session();
            await assert.rejects(createAutoReplyRule(s.api, { content: "Away", ...input }), why);
            assert.equal(s.calls.length, 0);
        }
    });

    it("a stored rule's audience is named, its number kept", () => {
        const item = [
            { id: 1, scope: 0, uids: [] },
            { id: 2, scope: 1 },
            { id: 3, scope: 2, uids: [LAN] },
            { id: 4, scope: 3, uids: [LAN] },
            { id: 5, scope: 3, uids: [] },
            { id: 6, scope: 9 },
        ];
        const out = describeAutoReplies({ item, version: 1 });
        assert.deepEqual(
            out.item.map((r) => [r.scope, r.audience]),
            [
                [0, "all"],
                [1, "strangers"],
                [2, "friends_include"],
                [3, "friends_except"],
                [3, "friends"],
                [9, null],
            ],
        );
        assert.equal(out.version, 1);
        assert.equal(audienceOf({}), null);
    });
});

describe("changing an auto-reply rule", () => {
    it("sends back everything not given, the days and the people too", async () => {
        const s = withRule();
        await updateAutoReplyRule(s.api, "7", { content: " Back soon " });
        assert.deepEqual(s.sent("updateAutoReply"), [
            [
                {
                    id: 7,
                    content: "Back soon",
                    isEnable: false,
                    startTime: RULE.startTime,
                    endTime: RULE.endTime,
                    recurrence: RULE.recurrence,
                    scope: 2,
                    uids: [LAN],
                },
            ],
        ]);
    });

    it("changes only what is given", async () => {
        const s = withRule();
        await updateAutoReplyRule(s.api, 7, { enabled: true, userIds: [HOA] });
        const [[p]] = s.sent("updateAutoReply");
        assert.deepEqual([p.isEnable, p.uids, p.scope, p.content], [true, [HOA], 2, "Away"]);
    });

    it("the stored people do not follow a rule into another audience", async () => {
        const s = withRule();
        await updateAutoReplyRule(s.api, 7, { scope: "friends" });
        const [[p]] = s.sent("updateAutoReply");
        assert.deepEqual([p.scope, p.uids], [3, []]);
        const t = withRule();
        await assert.rejects(updateAutoReplyRule(t.api, 7, { scope: "friends_except" }), /needs the user ids/);
        assert.deepEqual(t.sent("updateAutoReply"), []);
    });

    it("a rule that cannot be read whole is not changed", async () => {
        for (const [s, input, why] of [
            [session({ getAutoReplyList: new Error("offline") }), { content: "x" }, /nothing was changed: offline/],
            [session({ getAutoReplyList: {} }), { content: "x" }, /nothing was changed/],
            [session({ getAutoReplyList: { item: [] } }), { content: "x" }, /No auto-reply rule with id 7/],
            [withRule({ enable: undefined }), { content: "x" }, /on or off state/],
            [withRule({ scope: undefined }), { content: "x" }, /audience/],
            [withRule({ scope: 0 }), { userIds: [HOA] }, /also give the scope/],
            [withRule(), {}, /Nothing to change/],
        ]) {
            await assert.rejects(updateAutoReplyRule(s.api, 7, input), why);
            assert.deepEqual(s.sent("updateAutoReply"), []);
        }
    });
});

describe("changing a quick message", () => {
    const media = {
        items: [{ type: 0, photoId: "5000000000000000001", normalUrl: "https://photo.zalo.invalid/a.jpg" }],
    };
    const list = { items: [{ id: 3, keyword: "hi", type: 1, message: { title: "Hello", params: "" }, media }] };

    it("keeps its picture and what is not given", async () => {
        const s = session({ getQuickMessageList: list });
        await editQuickMessage(s.api, "3", { title: "Hello again" });
        assert.deepEqual(s.sent("updateQuickMessage"), [
            [{ keyword: "hi", title: "Hello again", mediaBlock: media, type: 1 }, 3],
        ]);
    });

    it("takes the picture away only when asked", async () => {
        const s = session({ getQuickMessageList: list });
        await editQuickMessage(s.api, 3, { removePhoto: true });
        assert.deepEqual(s.sent("updateQuickMessage"), [[{ keyword: "hi", title: "Hello" }, 3]]);
    });

    it("takes a new picture in place of the old one", async () => {
        const s = session({ getQuickMessageList: list });
        await editQuickMessage(s.api, 3, { media: "/tmp/new.jpg" });
        assert.deepEqual(s.sent("updateQuickMessage"), [[{ keyword: "hi", title: "Hello", media: "/tmp/new.jpg" }, 3]]);
    });

    it("refuses an unread or unknown item, and one left with nothing", async () => {
        const photoOnly = { items: [{ ...list.items[0], message: { title: "" } }] };
        for (const [replies, id, change, why] of [
            [{ getQuickMessageList: new Error("offline") }, 3, { title: "x" }, /nothing was changed: offline/],
            [{}, 3, { title: "x" }, /nothing was changed/],
            [{ getQuickMessageList: list }, 4, { title: "x" }, /No quick message with id 4/],
            [{ getQuickMessageList: photoOnly }, 3, { removePhoto: true }, /needs a text or a picture/],
            [{ getQuickMessageList: list }, 3, {}, /Nothing to change/],
            [{ getQuickMessageList: list }, 3, { media: "/tmp/a.jpg", removePhoto: true }, /not both/],
        ]) {
            const s = session(replies);
            await assert.rejects(editQuickMessage(s.api, id, change), why);
            assert.deepEqual(s.sent("updateQuickMessage"), []);
        }
    });
});

describe("changing a product and a catalog", () => {
    const product = {
        product_id: "p1",
        product_name: "Tea &amp; cake",
        price: "25000",
        description: "&lt;green&gt;",
        product_photos: ["https://photo.zalo.invalid/p.jpg"],
        create_time: 1600000000000,
    };

    it("keeps the photos, the creation time and the other fields, as they were typed", async () => {
        const s = session({ getProductInfo: product });
        await editProduct(s.api, { catalogId: "c1", productId: "p1", price: "30000" });
        assert.deepEqual(s.sent("updateProductCatalog"), [
            [
                {
                    catalogId: "c1",
                    productId: "p1",
                    productName: "Tea & cake",
                    price: "30000",
                    description: "<green>",
                    createTime: 1600000000000,
                    product_photos: ["https://photo.zalo.invalid/p.jpg"],
                },
            ],
        ]);
    });

    it("an empty photo list takes them away", async () => {
        const s = session({ getProductInfo: product });
        await editProduct(s.api, { catalogId: "c1", productId: "p1", photoUrls: [] });
        assert.deepEqual(s.sent("updateProductCatalog")[0][0].product_photos, []);
    });

    it("a product that cannot be read whole is not changed", async () => {
        for (const reply of [new Error("offline"), {}, { ...product, product_photos: undefined }]) {
            const s = session({ getProductInfo: reply });
            await assert.rejects(
                editProduct(s.api, { catalogId: "c1", productId: "p1", name: "x" }),
                /nothing was changed/,
            );
            assert.deepEqual(s.sent("updateProductCatalog"), []);
        }
    });

    it("a renamed catalog keeps its cover; an unknown one is refused", async () => {
        const cover = "https://photo.zalo.invalid/c.jpg";
        const s = session({ getCatalogList: { items: [{ id: "c1", name: "A", catalog_photo: cover }], has_more: 0 } });
        await renameCatalog(s.api, "c1", "B");
        assert.deepEqual(s.sent("updateCatalog"), [[{ catalogId: "c1", catalogName: "B", catalogPhoto: cover }]]);
        await assert.rejects(renameCatalog(s.api, "c2", "B"), /No catalog with id c2/);
        assert.equal(s.sent("updateCatalog").length, 1);
    });
});

describe("changing the profile", () => {
    const profile = { displayName: "Lan", sdob: "09/02/1990", gender: 1 };

    it("sends back the real birthday and gender", () => {
        assert.deepEqual(profileUpdatePayload({ profile }, { name: "Lan Anh" }), {
            profile: { name: "Lan Anh", dob: "1990-02-09", gender: 1 },
        });
    });

    it("never makes up a birthday or a gender: refused, saying what to give", () => {
        const none = { displayName: "Lan", sdob: "", gender: undefined };
        assert.throws(() => profileUpdatePayload({ profile: none }, { name: "x" }), /birthday \(dob\) or gender/);
        assert.throws(
            () => profileUpdatePayload({ profile: { ...profile, sdob: "09/02" } }, { name: "x" }),
            /birthday/,
        );
        assert.throws(() => profileUpdatePayload({ profile: { ...profile, gender: null } }, { name: "x" }), /gender/);
        assert.deepEqual(profileUpdatePayload({ profile: none }, { dob: "1991-03-04", gender: 0 }).profile, {
            name: "Lan",
            dob: "1991-03-04",
            gender: 0,
        });
    });

    it("refuses an unread profile and a value that is not one", () => {
        assert.throws(() => profileUpdatePayload(undefined, { name: "x" }), /could not be read/);
        assert.throws(() => profileUpdatePayload({ profile }, { dob: "1990-02-31" }), /YYYY-MM-DD/);
        assert.throws(() => profileUpdatePayload({ profile }, { gender: "2" }), /0 \(male\) or 1/);
    });

    it("a business account's details go back with it; a personal account sends none", () => {
        const biz = { desc: "Tea", cate: 5, addr: "1 Fake Street", website: "", email: "shop@example.com" };
        assert.deepEqual(profileUpdatePayload({ profile, biz }, { name: "x" }).biz, {
            description: "Tea",
            cate: 5,
            address: "1 Fake Street",
            website: "",
            email: "shop@example.com",
        });
        for (const empty of [undefined, null, {}, { desc: "" }]) {
            assert.equal("biz" in profileUpdatePayload({ profile, biz: empty }, { name: "x" }), false);
        }
    });
});
