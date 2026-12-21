// The version Zalo's web client announces, read from its chat page (src/zalo/web-version.js) and kept by the app
// (src/core/api-version.js). Offline: every page here is a hand-written fake.
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { detectWebApiVersion, parseApiVersion, scriptUrls } from "../../src/zalo/web-version.js";
import { DEFAULT_API_VERSION, resolveApiVersion, useDetectedApiVersion } from "../../src/zalo/profile.js";
import {
    API_VERSION_FILE,
    REFRESH_MS,
    applyApiVersion,
    autoApiVersionOn,
    readKeptApiVersion,
    refreshApiVersion,
} from "../../src/core/api-version.js";

const PAGE = `<html><script src="https://zalo-chat-static.example.zadn.vn/v1/main.0a1b2c.js"></script>
<script src="https://zalo-chat-static.example.zadn.vn/v1/default-embed-render.9f8e7d.js"></script>
<script src="https://evil.example.com/x.js"></script></html>`;

/** A fake fetch serving `pages` by URL (exact, else by file name), counting calls. */
function fakeFetch(pages) {
    const calls = [];
    const f = async (url) => {
        calls.push(url);
        const body = pages[url] ?? pages[url.split("/").pop()];
        return body === undefined
            ? { ok: false, status: 404, text: async () => "" }
            : { ok: true, status: 200, text: async () => body };
    };
    f.calls = calls;
    return f;
}

describe("the version Zalo's web client announces", () => {
    before(() => assertSandboxed(CONFIG_DIR));
    afterEach(() => useDetectedApiVersion(null));

    it("reads apiVersion in the shapes a bundle writes it, and refuses numbers that are no version", () => {
        assert.equal(parseApiVersion('x={apiVersion:701,apiType:"embed"===a?31:30}'), 701);
        assert.equal(parseApiVersion('{"apiVersion": 702}'), 702);
        assert.equal(parseApiVersion("apiVersion:12"), null);
        assert.equal(parseApiVersion("apiVersion:99999"), null);
        assert.equal(parseApiVersion("nothing here"), null);
    });

    it("tries the config script first and leaves other hosts out", () => {
        const urls = scriptUrls(PAGE);
        assert.match(urls[0], /default-embed-render\.9f8e7d\.js$/);
        assert.equal(urls.length, 2, "the script on another host is not read");
    });

    it("finds the version in the config script, reading nothing more", async () => {
        const f = fakeFetch({
            "https://chat.zalo.me/": PAGE,
            "default-embed-render.9f8e7d.js": "a={apiVersion:701}",
            "main.0a1b2c.js": "b={apiVersion:600}",
        });
        assert.deepEqual(await detectWebApiVersion({ fetch: f }), {
            apiVersion: 701,
            source: "default-embed-render.9f8e7d.js",
        });
        assert.equal(f.calls.length, 2);
    });

    it("answers null when the page cannot be read, never throws", async () => {
        assert.equal(await detectWebApiVersion({ fetch: fakeFetch({}) }), null);
        const boom = async () => {
            throw new Error("offline");
        };
        assert.equal(await detectWebApiVersion({ fetch: boom }), null);
    });

    it("is used by every session after it, ZALO_API_VERSION still wins", () => {
        useDetectedApiVersion(DEFAULT_API_VERSION + 2);
        assert.equal(resolveApiVersion({}), DEFAULT_API_VERSION + 2);
        assert.equal(resolveApiVersion({ ZALO_API_VERSION: "685" }), 685);
        useDetectedApiVersion(null);
        assert.equal(resolveApiVersion({}), DEFAULT_API_VERSION);
    });
});

describe("the app keeps the version and reads it again in the background", () => {
    before(() => {
        assertSandboxed(CONFIG_DIR);
        mkdirSync(SANDBOX_CONFIG_DIR, { recursive: true }); // the sandbox HOME is made empty: its config folder is not there yet
    });
    afterEach(() => useDetectedApiVersion(null));
    const ON = { ZALO_API_VERSION_AUTO: "1", ZALO_SANDBOX_ACTIVE: "1" };
    const dirOf = () => mkdtempSync(join(SANDBOX_CONFIG_DIR, "apiver-"));

    it("is off in the offline suites, with ZALO_API_VERSION set, or when turned off", () => {
        assert.equal(autoApiVersionOn({ ZALO_SANDBOX_ACTIVE: "1" }), false);
        assert.equal(autoApiVersionOn({ ZALO_API_VERSION: "699" }), false);
        assert.equal(autoApiVersionOn({ ZALO_API_VERSION_AUTO: "0" }), false);
        assert.equal(autoApiVersionOn({}), true);
    });

    it("uses the kept version at once and reads again only when it is old", async () => {
        const dir = dirOf();
        const t = 10 * REFRESH_MS;
        writeFileSync(
            join(dir, API_VERSION_FILE),
            JSON.stringify({ apiVersion: DEFAULT_API_VERSION + 1, checkedAt: t }),
        );
        let reads = 0;
        const detect = async () => {
            reads++;
            return { apiVersion: DEFAULT_API_VERSION + 3, source: "default-embed-render.0.js" };
        };
        assert.equal(applyApiVersion({ env: ON, dir, now: () => t + 1, detect }), DEFAULT_API_VERSION + 1);
        assert.equal(resolveApiVersion({}), DEFAULT_API_VERSION + 1);
        assert.equal(reads, 0, "a fresh kept version is not read again");
        applyApiVersion({ env: ON, dir, now: () => t + REFRESH_MS, detect });
        await refreshApiVersion({ dir, now: () => t + REFRESH_MS, detect }); // the same read in flight
        assert.equal(reads, 1, "one read for a stale version");
        assert.equal(readKeptApiVersion(dir).apiVersion, DEFAULT_API_VERSION + 3);
        assert.equal(resolveApiVersion({}), DEFAULT_API_VERSION + 3, "the next session takes the new version");
    });

    it("never goes below the built-in default, and a failed read keeps what was there", async () => {
        const dir = dirOf();
        writeFileSync(
            join(dir, API_VERSION_FILE),
            JSON.stringify({ apiVersion: DEFAULT_API_VERSION - 5, checkedAt: 1 }),
        );
        assert.equal(applyApiVersion({ env: ON, dir, now: () => 2, detect: async () => null }), null);
        assert.equal(resolveApiVersion({}), DEFAULT_API_VERSION);
        await refreshApiVersion({ dir, now: () => 3, detect: async () => null });
        const kept = JSON.parse(readFileSync(join(dir, API_VERSION_FILE), "utf8"));
        assert.equal(kept.apiVersion, DEFAULT_API_VERSION - 5);
    });
});
