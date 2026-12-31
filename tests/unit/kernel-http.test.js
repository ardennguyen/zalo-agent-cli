/**
 * The transport (src/zalo/kernel/http.js): URLs, default headers by kind, cookies in and out, redirects followed as
 * a browser navigation, the timeout, and the reply envelope. Every request goes to a recording fake fetch; every
 * id, key and cookie is fake.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { ReadableStream } from "node:stream/web";
import { Worker } from "node:worker_threads";

// The transport's timeout is an unref'd timer on purpose (a request must never keep a daemon alive). With a
// fake server that never answers and nothing else running, Linux lets the event loop drain before the timer fires,
// and node:test cancels the pending tests ("Promise resolution is still pending but the event loop has already
// resolved"); Windows passed. A ref'd interval for the file's length stands in for the daemon's socket, as in
// tests/unit/receipts.test.js.
let keepAlive;
before(() => {
    keepAlive = setInterval(() => {}, 25);
});
after(() => clearInterval(keepAlive));
import { ZaloApiError, isRefusal } from "../../src/zalo/errors.js";
import { sealSession } from "../../src/zalo/kernel/cipher.js";
import { cookieHeader, loadJar } from "../../src/zalo/kernel/cookies.js";
import {
    ACCEPT_LANGUAGE,
    DEFAULT_TIMEOUT_MS,
    MAX_REDIRECTS,
    buildUrl,
    decodeReply,
    httpRequest,
    multipartBody,
    sealParams,
} from "../../src/zalo/kernel/http.js";

const KEY = Buffer.alloc(16, 7).toString("base64");
const UA = "Mozilla/5.0 (offline test)";

/** A session whose fetch records each request and answers from `answer(url, init, i)`. */
function session(answer = () => new Response("{}", { status: 200 }), extra = {}) {
    const seen = [];
    const ctx = {
        API_TYPE: 30,
        API_VERSION: 695,
        secretKey: KEY,
        imei: "fake-imei",
        userAgent: UA,
        cookie: loadJar([{ key: "zpw_sek", value: "fake-sek", domain: "chat.zalo.me", path: "/" }]),
        options: {
            polyfill: async (url, init) => {
                seen.push({ url: String(url), ...init });
                return answer(String(url), init, seen.length - 1);
            },
        },
        ...extra,
    };
    return { ctx, seen };
}

const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("buildUrl", () => {
    const ctx = { API_VERSION: 695, API_TYPE: 30 };

    it("writes zpw_ver and zpw_type first, then the params in order (D1), escaped per value", () => {
        const url = buildUrl(ctx, "https://chat.zalo.invalid/keepalive", { params: "a+b/c=", note: "x y~" });
        assert.equal(
            url,
            "https://chat.zalo.invalid/keepalive?zpw_ver=695&zpw_type=30&params=a%2Bb%2Fc%3D&note=x%20y~",
        );
    });

    it("keeps a query the base already has, adds no second version pair, leaves undefined out", () => {
        const url = buildUrl(ctx, "https://h.invalid/p?zpw_ver=1&a=1", { b: undefined, c: null, d: 0 });
        assert.equal(url, "https://h.invalid/p?zpw_type=30&zpw_ver=1&a=1&c=null&d=0");
    });

    it("carries no version pair for the login host (version: false) and always ends with a query otherwise", () => {
        assert.equal(
            buildUrl(ctx, "https://wpa.invalid/api/login/x", { a: 1 }, { version: false }),
            "https://wpa.invalid/api/login/x?a=1",
        );
        assert.equal(buildUrl(ctx, "https://h.invalid/p"), "https://h.invalid/p?zpw_ver=695&zpw_type=30");
    });
});

describe("httpRequest: headers", () => {
    it("sends an API GET as an XHR from chat.zalo.me, with no content type (D2) and no Accept-Encoding (D4)", async () => {
        const { ctx, seen } = session();
        await httpRequest(ctx, "https://tt-chat1-wpa.chat.zalo.me/api/x?zpw_ver=695");
        const h = seen[0].headers;
        assert.equal(seen[0].method, "GET");
        assert.equal(h.accept, "application/json, text/plain, */*");
        assert.equal(h.origin, "https://chat.zalo.me");
        assert.equal(h.referer, "https://chat.zalo.me/");
        assert.equal(h["user-agent"], UA);
        assert.equal(h["accept-language"], ACCEPT_LANGUAGE);
        assert.equal(h.cookie, "zpw_sek=fake-sek");
        assert.equal("content-type" in h, false);
        assert.equal("accept-encoding" in h, false);
        assert.ok(
            Object.keys(h).every((k) => k === k.toLowerCase()),
            "one spelling per header",
        );
    });

    it("adds the form content type to a form POST only, never to a multipart one", async () => {
        const { ctx, seen } = session();
        await httpRequest(ctx, "https://h.zalo.me/a", { method: "POST", body: new URLSearchParams({ params: "x" }) });
        assert.equal(seen[0].headers["content-type"], "application/x-www-form-urlencoded");
        assert.ok(seen[0].body instanceof URLSearchParams, "the body reaches fetch as it was given");
        const form = multipartBody({
            field: "fileContent",
            filename: "blob",
            type: "image/png",
            bytes: new Uint8Array([1, 2]),
        });
        await httpRequest(ctx, "https://h.zalo.me/b", { method: "POST", body: form });
        assert.equal("content-type" in seen[1].headers, false, "fetch writes multipart/form-data and its boundary");
        const part = seen[1].body.get("fileContent");
        assert.equal(part.name, "blob");
        assert.equal(part.type, "image/png");
    });

    it("lets a caller's header replace the default whatever its letter case, so no value is sent twice", async () => {
        const { ctx, seen } = session();
        await httpRequest(ctx, "https://id.zalo.me/x", {
            method: "POST",
            body: new URLSearchParams(),
            headers: { Origin: "https://id.zalo.me", ACCEPT: "a", "Cloud-Viewer-Key": "fake-vk" },
        });
        const h = seen[0].headers;
        assert.equal(h.origin, "https://id.zalo.me");
        assert.equal(h.accept, "a");
        assert.equal(h["cloud-viewer-key"], "fake-vk");
        assert.equal("Origin" in h, false);
    });

    it("sends the jar's cookies for the full URL (D5) and keeps what the answer sets, host-only included (D6)", async () => {
        const { ctx, seen } = session((url) =>
            url.includes("/set")
                ? new Response("", { status: 200, headers: { "set-cookie": "fresh=fake-2; Path=/" } })
                : new Response("", { status: 200 }),
        );
        ctx.cookie = loadJar([{ key: "api_only", value: "fake-1", domain: "chat.zalo.me", path: "/api" }]);
        await httpRequest(ctx, "https://chat.zalo.me/api/x");
        await httpRequest(ctx, "https://chat.zalo.me/other");
        assert.equal(seen[0].headers.cookie, "api_only=fake-1");
        assert.equal("cookie" in seen[1].headers, false, "the /api cookie stays on /api, no empty Cookie header");
        await httpRequest(ctx, "https://wpa.chat.zalo.me/set");
        assert.equal(cookieHeader(ctx.cookie, "https://wpa.chat.zalo.me/"), "fresh=fake-2");
        assert.equal(cookieHeader(ctx.cookie, "https://chat.zalo.me/"), "", "host-only: that host only");
    });

    it("refuses a session with no User-Agent, and gives a session with no jar an empty one", async () => {
        const { ctx } = session();
        await assert.rejects(httpRequest({ ...ctx, userAgent: undefined }, "https://h.zalo.me/"), /User agent/);
        const bare = session().ctx;
        bare.cookie = undefined;
        await httpRequest(bare, "https://h.zalo.me/");
        assert.equal(typeof bare.cookie.getCookieStringSync, "function");
    });
});

describe("httpRequest: redirects", () => {
    const redirect = (location, status = 302, headers = {}) =>
        new Response(null, { status, headers: { location, ...headers } });

    it('follows a chain with an absolute and a relative Location in "jar" mode, keeping each hop\'s cookie', async () => {
        const { ctx, seen } = session((url) => {
            if (url.startsWith("https://id.zalo.me/account/checksession")) {
                return redirect("https://jr.zaloapp.com/jr/syncsession?token=fake-t1");
            }
            if (url.startsWith("https://jr.zaloapp.com/jr/syncsession")) {
                return redirect("https://jr.chat.zalo.me/jr/pushsession?token=fake-t2", 302, {
                    "set-cookie": "zsync=fake-s; Path=/",
                });
            }
            if (url.startsWith("https://jr.chat.zalo.me/jr/pushsession")) {
                return redirect("/jr/done", 303, {
                    "set-cookie": "zpw_sek=fake-new; Domain=chat.zalo.me; Path=/",
                });
            }
            return new Response("ok", { status: 200 });
        });
        ctx.cookie = loadJar([]);
        const page = "https://id.zalo.me/account?continue=https%3A%2F%2Fchat.zalo.me%2F";
        const res = await httpRequest(ctx, "https://id.zalo.me/account/checksession?continue=x", {
            headers: { referer: page, accept: "text/html" },
            follow: "jar",
        });
        assert.equal(res.status, 200);
        assert.deepEqual(
            seen.map((r) => new URL(r.url).host + new URL(r.url).pathname),
            [
                "id.zalo.me/account/checksession",
                "jr.zaloapp.com/jr/syncsession",
                "jr.chat.zalo.me/jr/pushsession",
                "jr.chat.zalo.me/jr/done",
            ],
        );
        assert.ok(
            seen.every((r) => r.redirect === "manual"),
            "fetch never follows by itself, or hop cookies are lost",
        );
        assert.equal(seen[0].headers.referer, page);
        // Hops: navigation headers; the Referer stays the initiating page, cut to its origin cross-origin.
        for (const hop of seen.slice(1)) {
            assert.equal(hop.method, "GET");
            assert.equal(hop.headers["sec-fetch-mode"], "navigate");
            assert.equal(hop.headers["sec-fetch-dest"], "document");
            assert.equal(hop.headers.referer, "https://id.zalo.me/");
            assert.equal(hop.headers["sec-fetch-site"], "cross-site", "once cross-site, the chain stays cross-site");
            assert.equal("origin" in hop.headers, false, "a navigation GET has no Origin");
        }
        assert.equal(seen[2].headers.cookie, undefined, "zsync belongs to jr.zaloapp.com, not to jr.chat.zalo.me");
        assert.equal(cookieHeader(ctx.cookie, "https://jr.zaloapp.com/"), "zsync=fake-s");
        assert.equal(cookieHeader(ctx.cookie, "https://chat.zalo.me/"), "zpw_sek=fake-new");
    });

    it("turns a POST answered 302 into a GET without a body, and keeps method and body on a 307", async () => {
        for (const [status, method, hasBody] of [
            [302, "GET", false],
            [303, "GET", false],
            [307, "POST", true],
            [308, "POST", true],
        ]) {
            const { ctx, seen } = session((url) =>
                url.endsWith("/start") ? redirect("https://id.zalo.me/next", status) : new Response("ok"),
            );
            await httpRequest(ctx, "https://id.zalo.me/start", {
                method: "POST",
                body: new URLSearchParams({ token: "fake" }),
                headers: { referer: "https://id.zalo.me/" },
                follow: "jar",
            });
            assert.equal(seen[1].method, method, `${status}`);
            assert.equal("body" in seen[1], hasBody, `${status} body`);
            assert.equal("content-type" in seen[1].headers, hasBody, `${status} content type`);
        }
    });

    it("drops a caller's own content type on the GET a 302 turns a POST into, and keeps it on a 307", async () => {
        // The case above leaves the content type to the transport. Here the caller writes it, in its own spelling:
        // the hop builds its headers from the caller's, so a GET hop that kept it would carry a content type for a
        // body it does not have. Red if the 302 hop keeps "Content-Type", or if the 307 hop loses it.
        for (const [status, kept] of [
            [302, false],
            [307, true],
        ]) {
            const { ctx, seen } = session((url) =>
                url.endsWith("/start") ? redirect("https://id.zalo.me/next", status) : new Response("ok"),
            );
            await httpRequest(ctx, "https://id.zalo.me/start", {
                method: "POST",
                body: new URLSearchParams({ token: "fake" }),
                headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
                follow: "jar",
            });
            assert.equal(seen.length, 2, `${status}: one hop`);
            assert.equal(
                seen[0].headers["content-type"],
                "application/x-www-form-urlencoded;charset=UTF-8",
                `${status}: the POST carries the caller's value`,
            );
            const hopTypes = Object.keys(seen[1].headers).filter((k) => k.toLowerCase() === "content-type");
            if (kept) {
                assert.equal(seen[1].method, "POST");
                assert.deepEqual(hopTypes, ["content-type"], "a 307 keeps the body and its type");
            } else {
                assert.equal(seen[1].method, "GET");
                assert.deepEqual(hopTypes, [], "a GET hop sends no content type in any spelling");
                assert.equal("body" in seen[1], false);
            }
        }
    });

    it("gives up after the hop limit instead of looping", async () => {
        const { ctx, seen } = session((url) => redirect(url.endsWith("/a") ? "/b" : "/a"));
        await assert.rejects(httpRequest(ctx, "https://id.zalo.me/a", { follow: "jar" }), /Too many redirects/);
        assert.equal(seen.length, MAX_REDIRECTS + 1);
    });

    it('returns a 3xx as it is in "manual" mode, and lets fetch follow in the default mode', async () => {
        const { ctx, seen } = session(() => redirect("https://id.zalo.me/next"));
        const res = await httpRequest(ctx, "https://id.zalo.me/a", { follow: "manual" });
        assert.equal(res.status, 302);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].redirect, "manual");
        await httpRequest(ctx, "https://id.zalo.me/a");
        assert.equal(seen[1].redirect, undefined, "the default leaves redirects to fetch");
    });
});

describe("httpRequest: timeout", () => {
    /** A server that never answers, until the request is aborted. */
    const hang = (_url, init) =>
        new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));

    it("waits 10 s by default, and none when told 0", async () => {
        assert.equal(DEFAULT_TIMEOUT_MS, 10_000);
        const { ctx, seen } = session();
        await httpRequest(ctx, "https://h.zalo.me/a");
        assert.ok(seen[0].signal instanceof AbortSignal, "a default request carries a timeout signal");
        await httpRequest(ctx, "https://h.zalo.me/a", { timeoutMs: 0 });
        assert.equal(seen[1].signal, undefined);
    });

    it("says what timed out, as a ZaloApiError marked as a timeout", async () => {
        const { ctx } = session(hang);
        await assert.rejects(httpRequest(ctx, "https://h.zalo.me/api/slow", { timeoutMs: 30 }), (e) => {
            assert.ok(e instanceof ZaloApiError);
            assert.equal(e.timeout, true);
            assert.match(e.message, /did not answer within \d+ s: \/api\/slow/);
            return true;
        });
    });

    it("passes the caller's own abort through as it is, not as a timeout", async () => {
        const { ctx } = session(hang);
        const ac = new AbortController();
        const p = httpRequest(ctx, "https://h.zalo.me/a", { signal: ac.signal });
        ac.abort();
        await assert.rejects(p, (e) => e?.name === "AbortError" && e.timeout === undefined);
    });

    /** Hold the event loop, as a long synchronous piece of work does. */
    const stall = (ms) => {
        const until = performance.now() + ms;
        while (performance.now() < until);
    };

    it("an answer that lies ready when our own loop stood still is read, and nothing is sent twice", async () => {
        // Over a real socket: the answer waits in it, unread, when the time is over.
        const worker = new Worker(
            `const { parentPort } = require("node:worker_threads");
             let n = 0;
             const s = require("node:http").createServer((q, r) => {
                 if (q.url.startsWith("/count")) return r.end(String(n));
                 n++;
                 setTimeout(() => r.end('{"error_code":0,"data":{"ok":1}}'), 50);
             });
             s.listen(0, "127.0.0.1", () => parentPort.postMessage(s.address().port));`,
            { eval: true },
        );
        try {
            const port = await new Promise((resolve) => worker.once("message", resolve));
            const { ctx } = session();
            ctx.options.polyfill = globalThis.fetch;
            const url = `http://127.0.0.1:${port}`;
            await (await httpRequest(ctx, `${url}/count`)).text(); // the connection is open
            const asked = httpRequest(ctx, `${url}/a`, { method: "POST", body: "x=1", timeoutMs: 200 });
            await new Promise((resolve) => setTimeout(resolve, 20)); // it is on its way
            stall(1500);
            const reply = await decodeReply(ctx, await asked, { encrypted: false });
            assert.deepEqual(reply, { ok: 1 });
            assert.equal(await (await httpRequest(ctx, `${url}/count`)).text(), "1");
        } finally {
            await worker.terminate();
        }
    });

    /** A server in another thread that notes when each request comes and answers after `ms`. */
    const slow = async (ms, fn) => {
        const worker = new Worker(
            `const { parentPort } = require("node:worker_threads");
             const s = require("node:http").createServer((q, r) => setTimeout(() => r.end("{}"), ${ms}));
             s.listen(0, "127.0.0.1", () => parentPort.postMessage(s.address().port));`,
            { eval: true },
        );
        try {
            const port = await new Promise((resolve) => worker.once("message", resolve));
            const { ctx } = session();
            ctx.options.polyfill = globalThis.fetch;
            await fn(ctx, `http://127.0.0.1:${port}`);
        } finally {
            await worker.terminate();
        }
    };

    it("a request that leaves only after a stall has its whole time for the answer", async () => {
        await slow(2600, async (ctx, url) => {
            // Longer than the grace for an answer that lies ready; the connection is not open yet when the loop stops.
            const asked = httpRequest(ctx, `${url}/a`, { method: "POST", body: "x=1", timeoutMs: 4000 });
            await Promise.resolve();
            stall(4800);
            assert.equal((await asked).status, 200);
        });
    });

    it("an error says whether the request had left", async () => {
        const { ctx } = session();
        ctx.options.polyfill = globalThis.fetch;
        const { createServer } = await import("node:net");
        const taken = createServer().listen(0, "127.0.0.1");
        await new Promise((resolve) => taken.once("listening", resolve));
        const { port } = taken.address();
        await new Promise((resolve) => taken.close(resolve));
        const post = { method: "POST", body: "x=1" };
        await assert.rejects(httpRequest(ctx, `http://127.0.0.1:${port}/a`, post), (e) => {
            assert.equal(e.notSent, true, "refused before anything was written");
            assert.equal(isRefusal(e), true);
            return true;
        });
        await slow(5000, async (own, url) => {
            await assert.rejects(httpRequest(own, `${url}/a`, { ...post, timeoutMs: 300 }), (e) => {
                assert.equal(e.timeout, true);
                assert.match(e.message, /did not answer/);
                assert.equal(e.notSent, undefined);
                assert.equal(isRefusal(e), false, "Zalo may have taken it");
                return true;
            });
        });
        // A connection that never comes about: made slow by hand, for no address is silent on every network.
        const { Agent, fetch: fetchOf } = await import("undici");
        const dispatcher = new Agent({ connect: () => {} });
        ctx.options.polyfill = (u, init) => fetchOf(u, { ...init, dispatcher });
        await assert.rejects(httpRequest(ctx, "http://h.zalo.invalid/api/x", { ...post, timeoutMs: 100 }), (e) => {
            assert.equal(e.timeout, true);
            assert.equal(e.notSent, true);
            assert.match(e.message, /could not be reached .* not sent: \/api\/x/);
            return true;
        });
    });

    it("requests ended by one abort keep apart whether each had left", async () => {
        const { Agent, fetch: fetchOf } = await import("undici");
        const dispatcher = new Agent({ connect: () => {} });
        const { ctx } = session();
        ctx.options.polyfill = (u, init) => fetchOf(u, { ...init, dispatcher });
        const post = { method: "POST", body: "x=1" };
        await slow(5000, async (own, url) => {
            const stop = new AbortController();
            const both = Promise.allSettled([
                httpRequest(own, `${url}/a`, { ...post, signal: stop.signal }),
                httpRequest(ctx, "http://h.zalo.invalid/api/x", { ...post, signal: stop.signal }),
            ]);
            await new Promise((resolve) => setTimeout(resolve, 300));
            stop.abort();
            const [left, waited] = (await both).map((r) => r.reason);
            assert.deepEqual([left.name, waited.name], ["AbortError", "AbortError"]);
            assert.equal(left.notSent, undefined);
            assert.equal(isRefusal(left), false, "Zalo may have taken it");
            assert.equal(waited.notSent, true);
            assert.equal(isRefusal(waited), true);
            assert.equal(waited.cause?.name, "AbortError");
        });
    });

    it("what is no address is refused before the time starts to run", async () => {
        const { ctx, seen } = session();
        await assert.rejects(httpRequest(ctx, "not-a-url", { timeoutMs: 20 }), { code: "ERR_INVALID_URL" });
        assert.equal(seen.length, 0);
        await new Promise((resolve) => setTimeout(resolve, 60)); // a timer left behind would throw here
    });

    it("one that never comes is still a timeout after a stall", async () => {
        const { ctx, seen } = session(hang);
        const p = httpRequest(ctx, "https://h.zalo.me/a", { timeoutMs: 20 });
        stall(700);
        await assert.rejects(p, (e) => e.timeout === true);
        assert.equal(seen.length, 1);
    });

    it("a body cut off by the timeout is a timeout, not an unreadable answer", async () => {
        const { ctx } = session(
            (_url, init) =>
                new Response(
                    new ReadableStream({
                        start(c) {
                            c.enqueue(new TextEncoder().encode('{"error_code":0,'));
                            init.signal.addEventListener("abort", () => c.error(init.signal.reason));
                        },
                    }),
                ),
        );
        const res = await httpRequest(ctx, "https://h.zalo.me/api/half", { timeoutMs: 30 });
        await assert.rejects(decodeReply(ctx, res), (e) => {
            assert.equal(e.timeout, true);
            assert.match(e.message, /did not answer within \d+ s: \/api\/half/);
            return true;
        });
    });
});

describe("decodeReply", () => {
    const ctx = { secretKey: KEY };
    const sealed = (inner) => json({ error_code: 0, error_message: "", data: sealSession(KEY, JSON.stringify(inner)) });
    const thrown = async (p) => {
        try {
            await p;
        } catch (e) {
            return { message: e.message, code: e.code, status: e.status };
        }
        assert.fail("expected a rejection");
    };

    it("returns the inner data of a session reply", async () => {
        assert.deepEqual(await decodeReply(ctx, sealed({ error_code: 0, data: { ok: [1, "2"] } })), { ok: [1, "2"] });
    });

    it("throws Zalo's message and code for an outer error and for an inner error", async () => {
        assert.deepEqual(await thrown(decodeReply(ctx, json({ error_code: 102, error_message: "timeout" }))), {
            message: "timeout",
            code: 102,
            status: undefined,
        });
        assert.deepEqual(await thrown(decodeReply(ctx, sealed({ error_code: 216, error_message: "no user" }))), {
            message: "no user",
            code: 216,
            status: undefined,
        });
    });

    it("a refusal says why in one stable word, in Zalo's own words for the session's language", async () => {
        const words = { vi: "Bạn đã bị chặn", en: "You are blocked" };
        const refusal = { error_code: 119, error_message: "raw", error_message_localized: words };
        const caught = async (session, body) =>
            decodeReply({ ...ctx, ...session }, json(body)).then(
                () => assert.fail("expected a rejection"),
                (e) => [e.message, e.code, e.reason],
            );
        assert.deepEqual(await caught({ language: "vi" }, refusal), [
            "Bạn đã bị chặn (blocked, code 119)",
            119,
            "blocked",
        ]);
        assert.deepEqual(await caught({}, refusal), ["You are blocked (blocked, code 119)", 119, "blocked"]);
        const inData = { error_code: 5, error_message: "raw", data: { error_message_localize: JSON.stringify(words) } };
        assert.deepEqual(await caught({ language: "en" }, inData), ["You are blocked", 5, undefined]);
        for (const [code, reason] of [
            [122, "strangers_refused"],
            [120, "stranger_banned"],
            [124, "request_pending"],
            [206, "file_to_stranger"],
            [205, "file_to_page"],
            [204, "file_type"],
            [182, "group_locked"],
            [166, "not_authorized"],
            [164, "not_member"],
            [211, "old_app"],
            [268, "pins_full"],
            [221, "rate_limited"],
            [129, "spam_flagged"],
            [803, "banned"],
        ]) {
            const [message, , said] = await caught({}, { error_code: code, error_message: "no" });
            assert.deepEqual([message, said], [`no (${reason}, code ${code})`, reason]);
        }
    });

    it("says when replies to a stranger start again, where Zalo says it", async () => {
        const caught = (envelope) =>
            decodeReply(ctx, json(envelope)).then(
                () => assert.fail("expected a rejection"),
                (e) => [e.message, e.reason, e.until],
            );
        const until = "2027-01-01T00:00:00.000Z";
        const data = JSON.stringify({ bannedExpireTimestamp: Date.parse(until) });
        assert.deepEqual(await caught({ error_code: 804, error_message: "no", data }), [
            `no (stranger_quota, code 804, until ${until})`,
            "stranger_quota",
            until,
        ]);
        assert.deepEqual(await caught({ error_code: 804, error_message: "no" }), [
            "no (stranger_quota, code 804)",
            "stranger_quota",
            undefined,
        ]);
    });

    it("keeps the error envelope's data on .data, outer and inner, and leaves .data off when there is none", async () => {
        const caught = async (p) => {
            try {
                await p;
            } catch (e) {
                return e;
            }
            assert.fail("expected a rejection");
        };
        // Red if the error drops the envelope's data: the boards read a list's end from an error whose data is "[]".
        const inner = await caught(decodeReply(ctx, sealed({ error_code: 7, error_message: "end", data: "[]" })));
        assert.ok(inner instanceof ZaloApiError);
        assert.equal(inner.code, 7);
        assert.equal(inner.data, "[]");
        const outer = await caught(decodeReply(ctx, json({ error_code: 8, error_message: "x", data: { why: 1 } })));
        assert.deepEqual(outer.data, { why: 1 });
        const none = await caught(decodeReply(ctx, sealed({ error_code: 9, error_message: "no data" })));
        assert.equal(Object.hasOwn(none, "data"), false);
        assert.equal(Object.hasOwn(new ZaloApiError("plain", 1), "data"), false);
    });

    it("throws HTTP <status> with no code for a non-2xx, so the status is never read as a Zalo code", async () => {
        assert.deepEqual(await thrown(decodeReply(ctx, json({}, 500))), {
            message: "HTTP 500",
            code: null,
            status: 500,
        });
    });

    it('throws "Failed to parse response data" (no code) for a body that is not JSON or a data that does not open', async () => {
        const plainText = new Response("<html>", { status: 200 });
        assert.deepEqual(await thrown(decodeReply(ctx, plainText)), {
            message: "Failed to parse response data",
            code: null,
            status: undefined,
        });
        const wrongKey = json({ error_code: 0, data: sealSession(Buffer.alloc(16, 9).toString("base64"), "{}") });
        assert.equal((await thrown(decodeReply(ctx, wrongKey))).message, "Failed to parse response data");
    });

    it("reads a plain reply's data as it is", async () => {
        const reply = json({ error_code: 0, error_message: "", data: { config_vesion: 7 } });
        assert.deepEqual(await decodeReply(ctx, reply, { encrypted: false }), { config_vesion: 7 });
    });

    it("answers okCodes and emptyOn codes instead of throwing; emptyOn hands out a fresh copy each time", async () => {
        const empty = { conversations: [], version: 0 };
        const a = await decodeReply(ctx, sealed({ error_code: 212, error_message: "none" }), {
            emptyOn: { 212: empty },
        });
        assert.deepEqual(a, empty);
        a.conversations.push("mutated");
        const b = await decodeReply(ctx, sealed({ error_code: 212 }), { emptyOn: { 212: empty } });
        assert.deepEqual(b.conversations, [], "a caller's change does not leak into the next answer");
        const dup = await decodeReply(ctx, sealed({ error_code: 1, data: { dup: true } }), {
            okCodes: [1],
            envelope: true,
        });
        assert.deepEqual(dup, { data: { dup: true }, code: 1, message: "" });
        assert.equal((await thrown(decodeReply(ctx, sealed({ error_code: 2 }), { okCodes: [1] }))).code, 2);
    });

    it("parses the opened text with the caller's parser (the lossless id path)", async () => {
        const reply = new Response(
            JSON.stringify({
                error_code: 0,
                data: sealSession(KEY, '{"error_code":0,"data":{"uid":1234567890123456789}}'),
            }),
        );
        const data = await decodeReply(ctx, reply, {
            parse: (text) => JSON.parse(text.replace(/"uid":(\d+)/, '"uid":"$1"')),
        });
        assert.equal(data.uid, "1234567890123456789", "red if the plain JSON.parse ran and rounded the id");
    });
});

describe("sealParams", () => {
    it("seals JSON with the session key and refuses a session that has none", () => {
        assert.equal(sealParams({ secretKey: KEY }, { imei: "fake" }), sealSession(KEY, '{"imei":"fake"}'));
        assert.throws(() => sealParams({ secretKey: null }, {}), /Not logged in/);
    });
});
