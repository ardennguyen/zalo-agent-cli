/**
 * Who may use an HTTP server that has no credential at all (no --auth token, no API key, no OAuth): only programs on
 * the machine it runs on, the machine's own virtual ones included (WSL, Docker, Podman, Hyper-V, VMware, VirtualBox,
 * libvirt, LXC). Such a server asks a caller for nothing, so a web page open in this machine's browser could call it
 * (its request comes from 127.0.0.1), and so could everyone a proxy or a published port lets through.
 *
 * The machine's own callers are: a loopback address, one of this machine's own addresses, an address on a network its
 * virtualization software made for its guests, and what `localPeers` (ZALO_MCP_LOCAL_PEERS) names. That setting is for
 * a server that itself runs in a container or a virtual machine: there the host looks like any other address, and with
 * a published port the whole LAN can arrive as the gateway, so nothing is assumed.
 *
 * Decided on each request, because API keys come, go and expire while the server runs, and networks do too.
 */
import { existsSync, readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { isLoopbackIp, normalizeIp } from "../core/media-route.js";

/** What a refused caller is told. */
export const LOCAL_ONLY_HELP =
    "This server has no token, so only programs on its own machine may use it, and no web page of another site. " +
    "Set a token (--auth <token> or ZALO_MCP_AUTH_TOKEN) and send it as Authorization: Bearer <token>. If this caller " +
    "is on the same machine (a container, WSL, a virtual machine), name its address in ZALO_MCP_LOCAL_PEERS instead.";

/**
 * Networks between a machine and its own guests, by the names their software gives them. A bridge onto the real network
 * (a Hyper-V external switch, br0) is not here: the LAN is on it. Nor is a network whose name its owner chose (a Hyper-V
 * internal switch, a Docker bridge with a name of its own) or macOS shares with others (bridge100): it cannot be told from
 * one with the LAN on it, so `localPeers` names it as `interface:<name>`.
 */
const GUEST_NETWORKS = [
    /^docker\d+$/, // Docker's default bridge
    /^docker_gwbridge$/,
    /^br-[0-9a-f]{12}$/, // a Docker network of its own
    /^(podman|cni-podman)\d+$/,
    /^virbr\d+$/, // libvirt's NAT networks
    /^(lxcbr|lxdbr|incusbr)\d+$/,
    /^vmnet\d+$/, // VMware on Linux and macOS: only its host-only and NAT networks have a host adapter
    /^VMware Network Adapter VMnet\d+$/i,
    /^vboxnet\d+$/, // VirtualBox host-only
    /^VirtualBox Host-Only (Ethernet Adapter|Network)/i,
    /^vEthernet \((WSL\b.*|Default Switch|nat|DockerNAT)\)$/i, // Hyper-V's own NAT switches, WSL 2 among them
];

/**
 * The hardware address VirtualBox gives the host's side of its host-only networks. Windows often calls that adapter
 * "Ethernet 3", so its name alone does not tell.
 */
const VBOX_HOST_ONLY = /^0a:00:27:/i;

const FORWARDED = ["x-forwarded-for", "x-forwarded-host", "x-real-ip", "forwarded"];

/** The IP family name node:net's BlockList wants, or null when it is not an address. */
const familyOf = (ip) => ({ 4: "ipv4", 6: "ipv6" })[isIP(ip)] ?? null;

/**
 * The default gateway of this (Linux) system, from /proc/net/route: for a container or a NAT virtual machine, its host.
 * @param {string} [table] - the table's text
 * @returns {string|null}
 */
export function defaultGateway(table) {
    let text = table;
    if (text === undefined) {
        try {
            text = readFileSync("/proc/net/route", "utf8");
        } catch {
            return null;
        }
    }
    for (const line of text.split("\n").slice(1)) {
        const [, destination, gateway] = line.trim().split(/\s+/);
        if (destination === "00000000" && /^[0-9A-F]{8}$/i.test(gateway ?? "") && gateway !== "00000000") {
            return gateway
                .match(/../g)
                .reverse()
                .map((x) => parseInt(x, 16))
                .join(".");
        }
    }
    return null;
}

/**
 * Whether this process runs in a container. There its own address proves nothing: some port publishers (rootless Docker
 * and Podman) pass every caller on, the LAN's too, from the container's own address.
 * @returns {boolean}
 */
export function inContainer() {
    return (
        existsSync("/.dockerenv") || existsSync("/run/.containerenv") || Boolean(process.env.KUBERNETES_SERVICE_HOST)
    );
}

/**
 * @typedef {{list: BlockList, interfaces: Set<string>}} LocalPeers
 */

/**
 * The callers `localPeers` names, as one thing to ask: addresses, networks (`172.18.0.0/16`), the word `gateway`, and
 * `interface:<name>` for the network of one of this machine's adapters, whatever its addresses are at the moment.
 * @param {string[]} entries
 * @param {{gateway?: () => string|null}} [deps]
 * @returns {{peers: LocalPeers|null, problem: string|null}}
 */
export function localPeerList(entries, { gateway = defaultGateway } = {}) {
    if (!entries?.length) return { peers: null, problem: null };
    const list = new BlockList();
    const interfaces = new Set();
    for (const entry of entries) {
        if (entry.startsWith("interface:") && entry.length > 10) {
            interfaces.add(entry.slice(10).trim().toLowerCase());
            continue;
        }
        if (entry === "gateway") {
            const ip = gateway();
            if (!ip) {
                return { peers: null, problem: "localPeers names `gateway`, and this system's gateway is not known" };
            }
            list.addAddress(ip, "ipv4");
            continue;
        }
        const [address, prefix, more] = entry.split("/");
        const ip = normalizeIp(address);
        const family = familyOf(ip);
        const bits = prefix === undefined ? null : /^\d+$/.test(prefix) ? Number(prefix) : NaN;
        const inRange = bits === null || (bits >= 8 && bits <= (family === "ipv6" ? 128 : 32));
        if (!family || more !== undefined || !inRange) {
            return {
                peers: null,
                problem:
                    `localPeers: "${entry}" is not an address, a network (172.18.0.0/16, /8 at the widest), ` +
                    "`interface:<name>` or `gateway`",
            };
        }
        if (bits === null) list.addAddress(ip, family);
        else list.addSubnet(ip, bits, family);
    }
    return { peers: { list, interfaces }, problem: null };
}

/**
 * Whether an address belongs to this machine: its loopback, one of its own addresses, a guest on a network of its
 * virtualization software, or one the settings name.
 * @param {unknown} address
 * @param {{peers?: LocalPeers|null, interfaces?: () => ReturnType<typeof networkInterfaces>, container?: boolean}} [deps]
 * @returns {boolean}
 */
export function isOwnMachine(
    address,
    { peers = null, interfaces = networkInterfaces, container = inContainer() } = {},
) {
    const ip = normalizeIp(address).split("%")[0];
    if (isLoopbackIp(ip)) return true;
    const family = familyOf(ip);
    if (!family) return false;
    if (peers?.list.check(ip, family)) return true;
    for (const [name, addresses] of Object.entries(interfaces())) {
        const chosen = Boolean(peers?.interfaces.has(name.toLowerCase()));
        if (container && !chosen) continue;
        const named = chosen || GUEST_NETWORKS.some((re) => re.test(name));
        for (const a of addresses ?? []) {
            if (normalizeIp(a.address) === ip) return true;
            const guests = named || VBOX_HOST_ONLY.test(a.mac ?? "");
            if (!guests || !a.cidr || familyOf(a.address) !== family) continue;
            const net = new BlockList();
            net.addSubnet(a.address, Number(a.cidr.split("/")[1]), family);
            if (net.check(ip, family)) return true;
        }
    }
    return false;
}

/** The parts of an http(s) address, or null when it is not one. */
function parsed(url) {
    try {
        const u = new URL(url);
        return u.protocol === "http:" || u.protocol === "https:" ? u : null;
    } catch {
        return null;
    }
}

const isLoopbackName = (name) => name === "localhost" || name === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(name);

/**
 * Whether a server may be asked for by this host name. What must not pass is a public name that somebody pointed at a
 * local address (DNS rebinding), so an address, a name without a dot (localhost, a container's name), the names Docker
 * and Podman give the host and this machine's own name as WSL and Hyper-V guests know it pass; any other does not.
 * @param {string} name
 * @returns {boolean}
 */
function isPlainHost(name) {
    if (name.startsWith("[") || isIP(name)) return true;
    if (!name.includes(".") || /^(host|gateway)\.(docker|containers)\.internal$/.test(name)) return true;
    const own = hostname().split(".")[0].toLowerCase();
    return name === `${own}.local` || name === `${own}.mshome.net`;
}

/**
 * Whether an `Origin` header is a page of this machine: served from loopback, or by this very server. `null` (a
 * sandboxed frame, a file) is not.
 * @param {import("node:http").IncomingMessage} req
 * @returns {boolean}
 */
export function isLocalOrigin(req) {
    const origin = parsed(String(req.headers?.origin ?? ""));
    if (!origin) return false;
    if (isLoopbackName(origin.hostname)) return true;
    const host = parsed(`${origin.protocol}//${req.headers.host ?? ""}`);
    return Boolean(host) && host.host === origin.host && isPlainHost(host.hostname);
}

/**
 * Why a server without a credential refuses a request, or null when the request is this machine's own.
 *
 * - `peer`: the connection comes from another machine;
 * - `forwarded`: a proxy passed it on, so its sender can be anyone;
 * - `host`: it was asked for by a public name (a site whose name was pointed at a local address);
 * - `origin`: a page of another site sent it.
 *
 * @param {import("node:http").IncomingMessage} req
 * @param {Parameters<typeof isOwnMachine>[1]} [deps]
 * @returns {"peer"|"forwarded"|"host"|"origin"|null}
 */
export function whyNotLocal(req, deps) {
    const h = req.headers ?? {};
    if (!isOwnMachine(req.socket?.remoteAddress, deps)) return "peer";
    if (FORWARDED.some((name) => h[name] !== undefined)) return "forwarded";
    const host = h.host ? parsed(`http://${h.host}`) : null;
    if (!host || !isPlainHost(host.hostname)) return "host";
    if (h.origin !== undefined) return isLocalOrigin(req) ? null : "origin";
    // A picture, a frame or a link of another site sends no Origin; the browser says it here.
    return h["sec-fetch-site"] === "cross-site" ? "origin" : null;
}
