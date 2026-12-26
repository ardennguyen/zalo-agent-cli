/**
 * src/core/friend-requests.js -- how friend requests are read, for `friend` and `zalo_friend` alike.
 *
 * Zalo has no list of incoming requests: they ride in the recommendations feed
 * as items of type 2, among type-1 suggestions, so the filter is the whole
 * feature. These pin it, the timestamp-unit handling (not yet measured on a
 * live account) and the error wording shared with `friend add`.
 */
import "../helpers/sandbox.js"; // first: the name helpers now reach the account db (src/core/contact-names.js)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    RECEIVED_FRIEND_REQUEST,
    NO_SENT_REQUESTS,
    describeFriendAddError,
    describeFriendUndoError,
    extractErrorCode,
    friendAddFailure,
    friendStatusFrom,
    friendsFrom,
    readSentRequests,
    receivedRequestsFrom,
    sentRequestsFrom,
    sendRequest,
    suggestionsFrom,
    toIso,
} from "../../src/core/friend-requests.js";
import { requestSource } from "../../src/core/people-details.js";

describe("toIso", () => {
    it("reads a small number as seconds and a large one as milliseconds", () => {
        assert.equal(toIso(1790000000), "2026-09-21T14:13:20.000Z");
        assert.equal(toIso(1790000000000), "2026-09-21T14:13:20.000Z");
    });

    it("is null for anything that is not a time", () => {
        for (const bad of [undefined, null, "", 0, -5, "abc", NaN]) assert.equal(toIso(bad), null, String(bad));
    });
});

describe("receivedRequestsFrom", () => {
    const item = (userId, recommType, extra = {}) => ({ dataInfo: { userId, recommType, ...extra } });

    it("keeps type-2 items only, newest first, with the sender's message", () => {
        assert.equal(RECEIVED_FRIEND_REQUEST, 2);
        const out = receivedRequestsFrom({
            recommItems: [
                item("s1", 1, { recommTime: 9e12 }),
                item("a", 2, { recommTime: 1000, recommInfo: { message: "first" }, displayName: "A" }),
                item("b", 2, {
                    recommTime: 2000,
                    recommInfo: { message: "second" },
                    zaloName: "B",
                    isSeenFriendReq: true,
                }),
            ],
        });
        assert.deepEqual(
            out.map((r) => [r.userId, r.displayName, r.message, r.seen]),
            [
                ["b", "B", "second", true],
                ["a", "A", "first", false],
            ],
        );
        assert.ok(!("_t" in out[0]), "the sort key is not part of the result");
    });

    it("survives an empty, malformed or id-less feed", () => {
        assert.deepEqual(receivedRequestsFrom(null), []);
        assert.deepEqual(receivedRequestsFrom({ recommItems: "x" }), []);
        assert.deepEqual(receivedRequestsFrom({ recommItems: [null, {}, item("", 2), item(undefined, 2)] }), []);
    });
});

describe("sentRequestsFrom", () => {
    it("reads the object keyed by user id, falling back to the key when the entry has no id", () => {
        const out = sentRequestsFrom({
            u1: { userId: "u1", zaloName: "Z", fReqInfo: { message: "hello", time: 1790000000 } },
            u2: { displayName: "D" },
        });
        assert.deepEqual(out, [
            {
                userId: "u1",
                displayName: "Z",
                alias: null,
                zaloName: "Z",
                message: "hello",
                requestedAt: "2026-09-21T14:13:20.000Z",
            },
            { userId: "u2", displayName: "D", alias: null, zaloName: "D", message: "", requestedAt: null },
        ]);
        assert.deepEqual(sentRequestsFrom(null), []);
    });
});

describe("friendStatusFrom and friendsFrom", () => {
    it("turns Zalo's 0/1 flags into booleans", () => {
        assert.deepEqual(friendStatusFrom({ is_friend: 1, is_requested: 0, is_requesting: 1 }, 55), {
            userId: "55",
            is_friend: true,
            is_requested: false,
            is_requesting: true,
        });
        assert.deepEqual(friendStatusFrom(null, "7"), {
            userId: "7",
            is_friend: false,
            is_requested: false,
            is_requesting: false,
        });
    });

    it("sorts by recent activity, caps, and reports the total", () => {
        const out = friendsFrom(
            [
                { userId: 1, displayName: "a", lastActionTime: 1 },
                { userId: 2, zaloName: "b", lastActionTime: 3 },
                { userId: 3, displayName: "c" },
            ],
            2,
        );
        assert.equal(out.total, 3);
        assert.deepEqual(
            out.friends.map((f) => [f.userId, f.displayName, f.lastActionTime]),
            [
                ["2", "b", 3],
                ["1", "a", 1],
            ],
        );
        assert.deepEqual(friendsFrom(undefined, 5), { total: 0, friends: [] });
    });

    it("names a friend with no alias by the name the account knows them by, their Zalo name beside it", () => {
        const out = friendsFrom([{ userId: "41", displayName: "Chi Lan Ke Toan", zaloName: "Lan Nguyen" }]);
        assert.deepEqual(out.friends, [
            {
                userId: "41",
                displayName: "Chi Lan Ke Toan",
                alias: null,
                zaloName: "Lan Nguyen",
                lastActionTime: null,
            },
        ]);
    });
});

describe("error wording shared with `friend add`", () => {
    it("extracts the numeric code from an error message", () => {
        assert.equal(extractErrorCode("Zalo said no (225)"), 225);
        assert.equal(extractErrorCode("bad id (-1)"), -1);
        assert.equal(extractErrorCode("no code here"), null);
    });

    it("keeps the CLI's original wording and names the codes Zalo itself names", () => {
        assert.match(describeFriendAddError(225, "9"), /Already friends with 9/);
        assert.match(describeFriendAddError("215", "9"), /blocked you/);
        assert.match(describeFriendAddError(222, "9"), /already sent you a friend request.*not confirmed.*accept 9/);
        assert.match(describeFriendAddError(-1, "9"), /Invalid userId "9"/);
        for (const code of [210, 216, 221, 223, 224, 231, 232, 233, 234, 235, 251])
            assert.ok(describeFriendAddError(code, "9"), `code ${code}`);
        assert.equal(describeFriendAddError(999, "9"), undefined, "an unknown code is left for the caller to report");
        assert.equal(describeFriendAddError(null, "9"), undefined);
    });

    it("friend add's failure line names a code only when the error has one", () => {
        // Red if the line is built as `(code ${code})` whatever the error: a network error printed "(code null)".
        assert.equal(friendAddFailure(new Error("fetch failed"), "9"), "Friend request failed: fetch failed");
        const coded = Object.assign(new Error("odd"), { code: 999 });
        assert.equal(friendAddFailure(coded, "9"), "Friend request failed (code 999): odd");
        assert.match(friendAddFailure(Object.assign(new Error("x"), { code: 225 }), "9"), /Already friends with 9/);
    });
});

describe("a request to someone who had already asked", () => {
    const refusal = (code) => Object.assign(new Error("refused"), { code });
    const api = (code, status) => ({
        sendFriendRequest: async () => {
            if (code) throw refusal(code);
            return "";
        },
        getFriendRequestStatus: async () => {
            if (status instanceof Error) throw status;
            return status;
        },
    });

    it("is done only when the status read again says the two are friends", async () => {
        assert.deepEqual(await sendRequest(api(222, { is_friend: 1 }), "9", ""), { result: null, nowFriends: true });
        // Red if the answer alone were taken as success, or a failed status read hid the refusal.
        for (const status of [{ is_friend: 0 }, null, new Error("offline")])
            await assert.rejects(sendRequest(api(222, status), "9", ""), { code: 222 });
        await assert.rejects(sendRequest(api(225, { is_friend: 1 }), "9", ""), { code: 225 });
        assert.deepEqual(await sendRequest(api(null), "9", "hi"), { result: "", nowFriends: false });
    });
});

describe("undo wording and the sent-requests read", () => {
    it("names Zalo's 301 (too many requests taken back) and leaves other codes to the caller", () => {
        assert.match(describeFriendUndoError(301, "9"), /request to 9: too many requests were taken back/);
        assert.match(describeFriendUndoError("301", "9"), /24 hours/);
        assert.equal(describeFriendUndoError(999, "9"), undefined);
        assert.equal(describeFriendUndoError(null, "9"), undefined);
    });

    it("reads Zalo's 'none sent' as {}, by the error's code, never by its text", async () => {
        const api = (answer) => ({
            getSentFriendRequest: async () => {
                if (answer instanceof Error) throw answer;
                return answer;
            },
        });
        assert.equal(NO_SENT_REQUESTS, 112);
        assert.deepEqual(await readSentRequests(api({})), {});
        assert.deepEqual(await readSentRequests(api(null)), {});
        assert.deepEqual(await readSentRequests(api(Object.assign(new Error("x"), { code: 112 }))), {});
        assert.deepEqual(await readSentRequests(api(Object.assign(new Error("x"), { code: "112" }))), {});
        await assert.rejects(readSentRequests(api(new Error("Zalo error (112)"))), /Zalo error \(112\)/);
        await assert.rejects(readSentRequests(api(Object.assign(new Error("other"), { code: 500 }))), /other/);
        const one = { 1: { userId: "1" } };
        assert.deepEqual(await readSentRequests(api(one)), one);
    });
});

describe("details: what Zalo tells besides the name", () => {
    const PIC = "https://pic.example/a.jpg";
    const SHOP = { pkgId: 3, label: { EN: "Business" } };

    it("a request source is a stable word, one word for the numbers Zalo words alike", () => {
        const words = (...codes) => codes.map((c) => requestSource(c));
        assert.deepEqual(words(40, 85, 91, 93, 94), Array(5).fill({ source: "phone" }));
        assert.deepEqual(words(21, 31), Array(2).fill({ source: "group" }));
        assert.deepEqual(words(32, 47, 86, 30, 41, 90), [
            { source: "card" },
            { source: "qr" },
            { source: "username" },
            { source: "chat" },
            { source: "phonebook" },
            { source: "suggestion" },
        ]);
    });

    it("an unknown number keeps the number, and none given is null", () => {
        assert.deepEqual(requestSource(777), { source: "other", sourceCode: 777 });
        assert.deepEqual(requestSource("32"), { source: "card" });
        for (const none of [undefined, null, 0, -1, "", "x"]) assert.deepEqual(requestSource(none), { source: null });
    });

    it("requests: the source is read from each side's own field", () => {
        const received = {
            recommItems: [
                { dataInfo: { userId: "1", recommType: 2, avatar: PIC, bizPkg: SHOP, recommInfo: { source: 85 } } },
            ],
        };
        const [r] = receivedRequestsFrom(received, { details: true });
        assert.deepEqual([r.avatar, r.business, r.source], [PIC, true, "phone"]);
        const [s] = sentRequestsFrom({ 2: { userId: "2", fReqInfo: { src: 555 } } }, { details: true });
        assert.deepEqual([s.avatar, s.business, s.source, s.sourceCode], [null, false, "other", 555]);
        // Red if the default reply grows.
        for (const plain of [receivedRequestsFrom(received)[0], sentRequestsFrom({ 2: { fReqInfo: { src: 1 } } })[0]]) {
            for (const k of ["avatar", "business", "source"]) assert.equal(k in plain, false, k);
        }
    });

    it("friends: picture, birthday as Zalo writes it, business and official marks", () => {
        const list = [
            { userId: "1", avatar: PIC, sdob: "02/01/1990", bizPkg: SHOP, type: 0 },
            { userId: "2", avatar: "", sdob: "", bizPkg: { pkgId: 0, label: null }, type: 1 },
            { userId: "3", bizPkg: { pkgId: 3, label: null } },
        ];
        const pick = ({ avatar, birthday, business, official }) => [avatar, birthday, business, official];
        assert.deepEqual(friendsFrom(list, null, { details: true }).friends.map(pick), [
            [PIC, "02/01/1990", true, false],
            [null, null, false, true],
            [null, null, false, false],
        ]);
        assert.deepEqual(Object.keys(friendsFrom(list).friends[0]), [
            "userId",
            "displayName",
            "alias",
            "zaloName",
            "lastActionTime",
        ]);
    });

    it("suggestions: the type-1 items only, in Zalo's order, with what removing one takes", () => {
        const d = (userId, recommType, extra) => ({
            dataInfo: { userId, recommType, zaloName: "N" + userId, ...extra },
        });
        const feed = {
            recommItems: [d("1", 1, { recommSrc: 1, recommInfo: { source: 41 } }), d("2", 2), d("3", 1), null],
        };
        const plain = suggestionsFrom(feed);
        assert.equal(plain.total, 2);
        assert.deepEqual(plain.suggestions[0], { userId: "1", displayName: "N1", alias: null, zaloName: "N1" });
        assert.equal(plain.suggestions[1].userId, "3");
        const one = suggestionsFrom(feed, { details: true, limit: 1 });
        assert.deepEqual([one.total, one.suggestions.length], [2, 1]);
        const { source, recommSrc, recommType, avatar } = one.suggestions[0];
        assert.deepEqual([source, recommSrc, recommType, avatar], ["phonebook", 1, 1, null]);
        assert.deepEqual(suggestionsFrom(null), { total: 0, suggestions: [] });
    });
});
