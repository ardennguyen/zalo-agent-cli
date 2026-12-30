/**
 * A server with no credential serves its own machine only (src/mcp/open-access.js): issue #161. Its own machine includes
 * the containers and virtual machines it runs; a web page of another site, another machine and a proxy are refused.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hostname, tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { resolveLocalPeers } from "../../src/core/deploy-policy.js";
import { createHTTPServer } from "../../src/mcp/mcp-http-transport.js";
import { writeOAuthSettings } from "../../src/mcp/oauth-settings.js";
import {
    defaultGateway,
    isOwnMachine,
    localPeerList,
    missingAdapters,
    whyNotLocal,
} from "../../src/mcp/open-access.js";

const TOKEN = "open-access-test-token-0001";

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));

const v4 = (address, bits) => ({ address, family: "IPv4", cidr: `${address}/${bits}` });
/** A machine with a LAN, Docker, WSL, Hyper-V and VMware networks, and a bridge onto the LAN. */
const interfaces = () => ({
    lo: [v4("127.0.0.1", 8)],
    eth0: [v4("192.168.1.20", 24)],
    br0: [v4("192.168.5.20", 24)],
    docker0: [v4("172.17.0.1", 16)],
    "br-0123456789ab": [v4("172.18.0.1", 16)],
    "vEthernet (WSL (Hyper-V firewall))": [v4("172.25.16.1", 20)],
    "vEthernet (Default Switch)": [v4("172.23.0.1", 20)],
    "vEthernet (External)": [v4("192.168.7.20", 24)],
    "VMware Network Adapter VMnet8": [v4("192.168.80.1", 24)],
    vboxnet0: [v4("192.168.56.1", 24)],
    "Ethernet 3": [{ ...v4("192.168.57.1", 24), mac: "0a:00:27:00:00:0b" }],
    "Ethernet 4": [{ ...v4("192.168.58.1", 24), mac: "02:00:00:00:00:01" }],
    "vEthernet (WSL Bridge)": [v4("192.168.91.1", 24)],
    vmnet3: [v4("192.168.83.1", 24)],
    "vEthernet (Lab)": [v4("192.168.90.1", 24)],
});
const request = (remoteAddress, headers = {}) => ({
    socket: { remoteAddress },
    headers: { host: "127.0.0.1:3847", ...headers },
});

describe("whose address it is", () => {
    it("takes loopback, this machine's own addresses and its guests' networks", () => {
        for (const ip of [
            "127.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "192.168.1.20",
            "172.17.0.2",
            "::ffff:172.18.0.9",
            "172.25.20.7",
            "172.23.5.5",
            "192.168.80.130",
            "192.168.56.101",
            "192.168.57.101",
            "192.168.83.5",
        ])
            assert.equal(isOwnMachine(ip, { interfaces, container: false }), true, ip);
    });

    it("refuses the LAN, bridges onto it, the internet and what is no address", () => {
        for (const ip of [
            "192.168.1.21",
            "192.168.5.21",
            "192.168.7.21",
            "192.168.58.101",
            "192.168.90.5",
            "172.19.0.2",
            "203.0.113.9",
            "",
            undefined,
            "x",
        ])
            assert.equal(isOwnMachine(ip, { interfaces, container: false }), false, String(ip));
    });

    it("does not take a link-local caller for a guest: that range is on every adapter", () => {
        const linkLocal = () => ({
            docker0: [{ address: "fe80::42:1", family: "IPv6", cidr: "fe80::42:1/64" }, v4("169.254.3.1", 16)],
        });
        for (const peers of [null, localPeerList(["interface:docker0"]).peers]) {
            const own = (ip) => isOwnMachine(ip, { interfaces: linkLocal, container: false, peers });
            assert.deepEqual(["fe80::bad%eth0", "169.254.9.9"].map(own), [false, false]);
            // Unique on one link only: the LAN can hold the very address a guest adapter has.
            assert.deepEqual(["fe80::42:1%eth0", "fe80::42:1%docker0"].map(own), [false, false]);
        }
    });

    it("does not take a switch somebody named after WSL for WSL's own", () => {
        assert.equal(isOwnMachine("192.168.91.5", { interfaces, container: false }), false);
    });

    it("names the adapters of localPeers that are not there", () => {
        const { peers } = localPeerList(["interface:docker0", "interface:nosuch"]);
        assert.deepEqual(missingAdapters(peers, interfaces), ["nosuch"]);
    });

    it("takes what localPeers names, and nothing next to it", () => {
        const { peers, problem } = localPeerList(["10.0.2.0/24", "fd00::5", "gateway"], {
            gateway: () => "172.30.0.1",
        });
        assert.equal(problem, null);
        const own = (ip) => isOwnMachine(ip, { peers, interfaces, container: false });
        assert.deepEqual(["10.0.2.2", "fd00::5", "172.30.0.1"].map(own), [true, true, true]);
        assert.deepEqual(["10.0.3.2", "fd00::6", "172.30.0.2"].map(own), [false, false, false]);
    });

    it("takes the network of an adapter named in localPeers, and no other adapter's", () => {
        const { peers } = localPeerList(["interface:vethernet (lab)"]);
        assert.equal(isOwnMachine("192.168.90.5", { peers, interfaces, container: false }), true);
        assert.equal(isOwnMachine("192.168.7.21", { peers, interfaces, container: false }), false);
    });

    it("in a container trusts loopback and localPeers only, not the container's own address", () => {
        const own = () => ({ eth0: [v4("10.88.0.5", 16)] });
        const { peers } = localPeerList(["gateway"], { gateway: () => "10.88.0.1" });
        const deps = { interfaces: own, container: true };
        assert.equal(isOwnMachine("127.0.0.1", deps), true);
        assert.equal(isOwnMachine("10.88.0.5", deps), false);
        assert.equal(isOwnMachine("10.88.0.1", deps), false);
        assert.equal(isOwnMachine("10.88.0.1", { ...deps, peers }), true);
        assert.equal(isOwnMachine("10.88.0.9", { ...deps, peers }), false);
    });

    it("refuses a localPeers entry it cannot use", () => {
        for (const bad of [
            "example.com",
            "0.0.0.0/0",
            "10.0.0.0/33",
            "10.0.0.0/",
            "10.0.0.0/8/8",
            "interface:",
            "interface: ",
            "::/8",
        ])
            assert.match(localPeerList([bad]).problem ?? "", /is not an address/, bad);
        assert.match(localPeerList(["gateway"], { gateway: () => null }).problem, /name the address instead/);
        assert.deepEqual(localPeerList([]), { peers: null, problem: null });
    });

    it("reads the default gateway from the routing table", () => {
        const head = "Iface\tDestination\tGateway\tFlags";
        assert.equal(
            defaultGateway(`${head}\neth0\t000011AC\t00000000\t0001\neth0\t00000000\t010011AC\t0003\n`),
            "172.17.0.1",
        );
        assert.equal(defaultGateway(`${head}\neth0\t000011AC\t00000000\t0001\n`), null);
    });

    it("reads localPeers from the environment, then the config", () => {
        assert.deepEqual(resolveLocalPeers({ env: {}, config: {} }), []);
        assert.deepEqual(resolveLocalPeers({ env: {}, config: { localPeers: ["gateway"] } }), ["gateway"]);
        assert.deepEqual(
            resolveLocalPeers({ env: { ZALO_MCP_LOCAL_PEERS: "Gateway, 10.0.2.2" }, config: { localPeers: ["x"] } }),
            ["gateway", "10.0.2.2"],
        );
    });
});

describe("whyNotLocal", () => {
    const why = (ip, headers) => whyNotLocal(request(ip, headers), { interfaces, container: false });

    it("serves this machine by the names its guests use", () => {
        const own = hostname().split(".")[0];
        const names = [
            "localhost:3847",
            "localhost.:3847",
            "[::1]:3847",
            "172.17.0.1:3847",
            "host.docker.internal:3847",
        ];
        for (const host of [...names, `${own}:3847`, `${own}.local:3847`])
            for (const ip of ["127.0.0.1", "172.17.0.2"]) assert.equal(why(ip, { host }), null, `${ip} ${host}`);
        const host = "zalo-engine:3847";
        assert.equal(why("172.17.0.2", { host }), null, "a container's name, from a guest");
        assert.equal(why("127.0.0.1", { host }), "host", "a one-word name the LAN can answer for");
        assert.equal(why("127.0.0.1", { host, origin: "http://zalo-engine:3847" }), "host");
        for (const ip of ["172.17.0.1", "192.168.1.20"])
            assert.equal(why(ip, { host }), "host", `${ip} is this machine itself, its browser included`);
    });

    it("names the reason of a refusal", () => {
        assert.equal(why("192.168.1.21"), "peer");
        assert.equal(why("127.0.0.1", { "x-forwarded-for": "127.0.0.1" }), "forwarded");
        for (const h of ["forwarded", "via", "x-forwarded-proto", "cf-connecting-ip", "true-client-ip", "x-client-ip"])
            assert.equal(why("127.0.0.1", { [h]: "x" }), "forwarded", h);
        for (const host of [
            "evil.example:3847",
            "localhost.evil.example",
            "evil.local",
            "host.evil.internal",
            "0.0.0.0:3847",
            "",
            undefined,
        ])
            assert.equal(why("127.0.0.1", { host }), "host", String(host));
        for (const origin of ["https://evil.example", "null", "http://localhost.evil.example", "file://", ""])
            assert.equal(why("127.0.0.1", { origin }), "origin", origin);
        assert.equal(why("127.0.0.1", { "sec-fetch-site": "cross-site" }), "origin");
    });

    it("serves a page of this machine", () => {
        assert.equal(why("127.0.0.1", { origin: "http://localhost:6274" }), null);
        assert.equal(why("172.17.0.2", { host: "172.17.0.1:3847", origin: "http://172.17.0.1:3847" }), null);
        assert.equal(why("172.17.0.2", { host: "172.17.0.1:3847", origin: "http://172.17.0.9" }), "origin");
    });
});

/** Runs `fn(ask)` against a server; `ask(path, {method, headers, body})` answers {status, headers, body}. */
async function withServer({ token = null, deps = {} }, fn) {
    const server = createHTTPServer(() => {}, { buffer: { getStats: () => [] }, ...deps }, 0, token, "127.0.0.1");
    if (!server.listening) await new Promise((r) => server.once("listening", r));
    const { port } = server.address();
    const ask = (path, { method = "GET", headers = {}, body = null } = {}) =>
        new Promise((resolve, reject) => {
            const r = http.request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
                let text = "";
                res.on("data", (c) => (text += c));
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
            });
            r.on("error", reject);
            r.end(body);
        });
    try {
        await fn(ask, port);
    } finally {
        server.closeAllConnections?.();
        await new Promise((r) => server.close(r));
    }
}

const EVIL = { origin: "https://evil.example" };
const init = (headers = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
});

describe("a server with no token", () => {
    it("answers a program of this machine", async () => {
        await withServer({}, async (ask) => {
            const r = await ask("/mcp", init());
            assert.equal(r.status, 200, r.body);
            assert.equal(r.headers["access-control-allow-origin"], undefined);
        });
    });

    it("refuses a page of another site everywhere, its preflight included, with no CORS permission", async () => {
        await withServer({}, async (ask) => {
            for (const [path, req] of [
                ["/mcp", init(EVIL)],
                ["/mcp", { method: "OPTIONS", headers: { ...EVIL, "access-control-request-method": "POST" } }],
                ["/events/wait", { headers: EVIL }],
                ["/status", { headers: EVIL }],
                ["/metrics", { headers: EVIL }],
                ["/zalo/files?name=a.txt", { method: "POST", headers: EVIL, body: "x" }],
                ["/zalo/files/parts?size=1", { method: "POST", headers: EVIL }],
                ["/zalo/files/u/", { method: "PUT", headers: EVIL, body: "x" }],
            ]) {
                const r = await ask(path, req);
                assert.equal(r.status, 403, `${req.method ?? "GET"} ${path}`);
                assert.equal(r.headers["access-control-allow-origin"], undefined, path);
                assert.equal(JSON.parse(r.body).reason, "origin");
                assert.match(r.body, /ZALO_MCP_AUTH_TOKEN/);
            }
        });
    });

    it("refuses a public name and a proxied request", async () => {
        await withServer({}, async (ask) => {
            assert.equal(JSON.parse((await ask("/mcp", init({ host: "evil.example" }))).body).reason, "host");
            const proxied = await ask("/mcp", init({ "x-forwarded-for": "203.0.113.9" }));
            assert.equal(JSON.parse(proxied.body).reason, "forwarded");
        });
    });

    it("gives a page of this machine its own origin back, not *", async () => {
        await withServer({}, async (ask) => {
            const origin = "http://localhost:6274";
            const r = await ask("/mcp", { method: "OPTIONS", headers: { origin } });
            assert.equal(r.status, 204);
            assert.equal(r.headers["access-control-allow-origin"], origin);
            assert.match(r.headers.vary, /Origin/);
        });
    });

    it("leaves a one-time upload link to its own token", async () => {
        const accountDir = mkdtempSync(join(tmpdir(), "open-access-"));
        try {
            await withServer({ deps: { accountDir } }, async (ask) => {
                const headers = { "x-forwarded-for": "203.0.113.9" };
                const r = await ask(`/zalo/files/u/${"a".repeat(32)}`, { method: "PUT", headers, body: "x" });
                assert.equal(r.status, 404, r.body);
                assert.match(r.body, /No such upload link/);
            });
        } finally {
            rmSync(accountDir, { recursive: true, force: true });
        }
    });

    it("keeps /health open for a probe, without letting another site's page read it", async () => {
        await withServer({}, async (ask) => {
            const r = await ask("/health", { headers: { ...EVIL, host: "zalo.example.com" } });
            assert.equal(r.status, 200);
            assert.equal(r.headers["access-control-allow-origin"], undefined);
        });
    });
});

describe("a server with a credential is as before", () => {
    it("the token decides, not where the request comes from", async () => {
        await withServer({ token: TOKEN }, async (ask) => {
            const far = { ...EVIL, host: "zalo.example.com", "x-forwarded-for": "203.0.113.9" };
            assert.equal((await ask("/mcp", init(far))).status, 401);
            const r = await ask("/mcp", init({ ...far, authorization: `Bearer ${TOKEN}` }));
            assert.equal(r.status, 200, r.body);
            assert.equal(r.headers["access-control-allow-origin"], "*");
        });
    });

    it("follows a key that is added and removed while the server runs", async () => {
        let on = false;
        const apiKeys = { any: () => on, verify: () => false, identify: () => null };
        await withServer({ deps: { apiKeys } }, async (ask) => {
            assert.equal((await ask("/mcp", init(EVIL))).status, 403);
            on = true;
            assert.equal((await ask("/mcp", init(EVIL))).status, 401);
            on = false;
            assert.equal((await ask("/mcp", init(EVIL))).status, 403);
        });
    });

    it("still asks for the credential when the last key goes while the body is on its way", async () => {
        let on = true;
        let asked = null;
        const apiKeys = { any: () => (asked?.(), on), verify: () => false, identify: () => null };
        await withServer({ deps: { apiKeys } }, async (_ask, port) => {
            const gate = new Promise((r) => (asked = r));
            const status = await new Promise((resolve, reject) => {
                const headers = { "content-type": "application/json", "content-length": 2, ...EVIL };
                const req = http.request(
                    { host: "127.0.0.1", port, path: "/status", method: "POST", headers },
                    (res) => {
                        res.resume();
                        resolve(res.statusCode);
                    },
                );
                req.on("error", reject);
                req.write("{");
                gate.then(() => {
                    on = false;
                    req.end("}");
                });
            });
            assert.equal(status, 401);
        });
    });

    it("asks for a credential once the account saved an OAuth mode", async () => {
        const dir = mkdtempSync(join(tmpdir(), "open-access-"));
        try {
            writeOAuthSettings(dir, "off");
            const deps = { accountDir: dir };
            const server = createHTTPServer(
                () => {},
                { buffer: { getStats: () => [] }, ...deps },
                0,
                null,
                "127.0.0.1",
                null,
                { issuerUrl: "https://zalo.example.com" },
            );
            if (!server.listening) await new Promise((r) => server.once("listening", r));
            try {
                const { port } = server.address();
                const r = await fetch(`http://127.0.0.1:${port}/status`, { headers: { connection: "close" } });
                assert.equal(r.status, 401);
            } finally {
                server.closeAllConnections?.();
                await new Promise((r) => server.close(r));
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
