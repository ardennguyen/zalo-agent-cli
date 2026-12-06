/**
 * The secure pages' brand (`pages.brand`, src/utils/page-kit.js checkPageBrand) and the OAuth approve page's agent
 * picker (src/core/secure-page-view.js), over real HTTP on 127.0.0.1.
 *
 * What would turn each test red:
 * - a page still showing "zalo-agent-cli" while the account's policy sets a brand, or a brand changing the default
 *   page when none is set;
 * - a mark written into the page as markup (it is always an image from a data: URI, allowed by the CSP only then);
 * - a brand value the policy takes without checking (unknown fields, a script for a mark, a color that is not one);
 * - markup inside an <option> (both languages ran together in the select);
 * - the new agent's name field shown or kept for any choice but "a new agent";
 * - a password manager's user name landing in the agent's name (no hidden user name before the password);
 * - the select's options not in the browser's language when the link asks none.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { SecurePage } from "../../src/core/secure-page.js";
import { setPolicyProvider } from "../../src/core/policy-layer.js";
import { validatePolicy } from "../../src/core/policy-schema.js";
import { resolvePageBrand } from "../../src/core/deploy-policy.js";
import { BRAND, acceptedLang, checkPageBrand } from "../../src/utils/page-kit.js";

const ACCOUNT = "1000000000000000001";
const SVG = '<svg viewBox="0 0 32 32"><rect width="32" height="32" fill="#123456"/></svg>';
const BRAND_VALUE = { name: "Demo Brand", mark: SVG, color: "#123456", colorDark: "#ABCDEF" };

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
afterEach(() => setPolicyProvider(null));

const oauthSpec = (agents) => ({
    accountId: ACCOUNT,
    action: "oauth.authorize",
    target: { clientId: "connector" },
    kind: "confirm",
    secretKind: "password",
    title: "Connect an app to this Zalo account",
    description: "An app asks to use this account.",
    formActionOrigins: ["https://app.example.com"],
    view: {
        type: "oauth",
        clientName: "Test Connector",
        clientId: "connector",
        accountName: "Shop Demo",
        accountId: ACCOUNT,
        returnHost: "app.example.com",
        agents,
    },
    onSubmit: (typed) => ({
        status: "approved",
        message: JSON.stringify({ a: typed.agent, n: typed.agentNew ?? null }),
    }),
});

describe("checkPageBrand and the pages.brand policy key", () => {
    it("takes a name, an SVG or data: mark and colors; the SVG comes back as a data: URI", () => {
        const r = checkPageBrand(BRAND_VALUE);
        assert.equal(r.value.name, "Demo Brand");
        assert.equal(r.value.mark, `data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`);
        assert.equal(r.value.color, "#123456");
        assert.equal(r.value.colorDark, "#abcdef");
        assert.deepEqual(checkPageBrand({ name: " Only " }).value, { name: "Only" });
        const png = "data:image/png;base64,iVBORw0KGgo=";
        assert.equal(checkPageBrand({ name: "X", mark: png }).value.mark, png);
    });

    it("refuses what is not a brand", () => {
        for (const bad of [
            null,
            "Demo",
            [],
            {},
            { name: "" },
            { name: "x".repeat(41) },
            { name: "a\nb" },
            { name: "X", extra: 1 },
            { name: "X", mark: "<script>alert(1)</script>" },
            { name: "X", mark: "javascript:alert(1)" },
            { name: "X", mark: "data:text/html;base64,PGI+" },
            { name: "X", mark: 'data:image/png;base64,AA"onerror="x' },
            { name: "X", mark: `<svg>${"a".repeat(17 * 1024)}</svg>` },
            { name: "X", color: "red" },
            { name: "X", color: "#12345" },
            { name: "X", colorDark: "#1234567" },
        ]) {
            assert.ok(checkPageBrand(bad).error, JSON.stringify(bad)?.slice(0, 60));
        }
    });

    it("is a policy key at every level, checked and normalized", () => {
        for (const scope of ["tenant", "user", "account"]) {
            const v = validatePolicy({ pages: { brand: BRAND_VALUE } }, { scope });
            assert.deepEqual(v.errors, [], scope);
            assert.match(v.policy.pages.brand.mark, /^data:image\/svg\+xml;base64,/);
        }
        const bad = validatePolicy({ pages: { brand: { name: "X", mark: "<b>x</b>" } } });
        assert.equal(bad.errors[0]?.key, "pages.brand");
    });

    it("resolves from the policy, else the default (null)", () => {
        assert.deepEqual(resolvePageBrand(ACCOUNT, { policy: null }), { brand: null, source: "default" });
        const r = resolvePageBrand(ACCOUNT, { policy: { pages: { brand: { name: "Demo Brand" } } } });
        assert.deepEqual(r, { brand: { name: "Demo Brand" }, source: "policy:pages.brand" });
    });
});

describe("the secure pages show the account's brand", () => {
    let page;
    before(async () => {
        page = new SecurePage({ accountId: ACCOUNT });
        await page.ensureServed();
    });
    after(() => page.close());

    it("by default: zalo-agent-cli and its mark, no data: image allowed, the title unchanged", async () => {
        const t = await page.open(oauthSpec([]));
        const res = await fetch(t.url);
        const html = await res.text();
        assert.ok(html.includes(BRAND), "the default header");
        assert.doesNotMatch(res.headers.get("content-security-policy"), /img-src/);
        assert.match(html, /<title>Allow access to your Zalo account\?<\/title>/);
    });

    it("with pages.brand: its name in the header and the title, its mark as an image, its colors", async () => {
        const stored = validatePolicy({ pages: { brand: BRAND_VALUE } }).policy;
        setPolicyProvider((id) => (id === ACCOUNT ? stored : null));
        const t = await page.open(oauthSpec([]));
        const res = await fetch(t.url);
        const html = await res.text();
        assert.ok(!html.includes(BRAND), "not the default header");
        assert.doesNotMatch(html, />zalo-agent-cli</);
        assert.match(html, /<div class="brand"><img src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+" alt=""/);
        assert.ok(!html.includes("<rect"), "the mark's SVG is never markup in the page");
        assert.match(html, /<title>Allow access to your Zalo account\? · Demo Brand<\/title>/);
        assert.match(html, /data-title-vi="Cho phép truy cập tài khoản Zalo\? · Demo Brand"/);
        assert.match(html, /:root\{--brand:#123456\}@media \(prefers-color-scheme:dark\)\{:root\{--brand:#abcdef\}\}/);
        assert.match(res.headers.get("content-security-policy"), /img-src data:;/);
        // A status page of the same account shows it too.
        const gone = await (await fetch(`${t.url}x`)).text();
        assert.match(gone, /<span>Demo Brand<\/span>/);
    });
});

describe("the OAuth approve page's agent picker", () => {
    let page;
    before(async () => {
        page = new SecurePage({ accountId: ACCOUNT });
        await page.ensureServed();
    });
    after(() => page.close());

    const post = (url, fields) =>
        fetch(url, {
            method: "POST",
            body: new URLSearchParams(fields).toString(),
            headers: { "content-type": "application/x-www-form-urlencoded" },
            redirect: "manual",
        });
    const agents = [{ slug: "dev", name: "Dev" }];

    it("options hold text only, in the page's language, the other one in data-en/data-vi", async () => {
        const t = await page.open(oauthSpec(agents));
        const en = await (await fetch(t.url)).text();
        const options = [...en.matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/g)];
        assert.equal(options.length, 3);
        for (const [, inner] of options) assert.doesNotMatch(inner, /</, `no markup in an option: ${inner}`);
        assert.match(en, /<option value="" data-en="No agent[^"]*" data-vi="Không gắn agent[^"]*">No agent/);
        assert.match(en, /<option value="\+new"[^>]*>A new agent…<\/option>/);
        assert.match(en, /document\.addEventListener\('zalo-lang'[^]*option\[data-en\]/, "the switch swaps them");

        const vi = await (await fetch(t.url, { headers: { "accept-language": "vi-VN,vi;q=0.9,en;q=0.8" } })).text();
        assert.match(vi, /<html lang="vi">/);
        assert.match(vi, /<option value="" [^>]*>Không gắn agent/);
        const asked = await (await fetch(`${t.url}?lang=en`, { headers: { "accept-language": "vi" } })).text();
        assert.match(asked, /<option value="" [^>]*>No agent/, "the link's language wins");
        assert.equal(acceptedLang("fr, en;q=0.5, vi;q=0.8"), "vi");
        assert.equal(acceptedLang("de"), "en");
    });

    it("a help line under the select, in both languages; the select fits the card", async () => {
        const t = await page.open(oauthSpec(agents));
        const html = await (await fetch(t.url)).text();
        assert.match(html, /aria-describedby="agentHelp"/);
        assert.match(html, /<p class="hint" id="agentHelp"><span class="l-en" lang="en">No agent: the app works/);
        assert.match(html, /<span class="l-vi" lang="vi">Không gắn agent: ứng dụng làm việc thay bạn/);
        assert.match(html, /input,select\{display:block;width:100%;max-width:100%/);
    });

    it("the name field shows only for a new agent, and is ignored for any other choice", async () => {
        const t = await page.open(oauthSpec(agents));
        const html = await (await fetch(t.url)).text();
        assert.match(html, /<div class="field agent-new"><label for="agentLabel">/);
        assert.match(html, /\.field\.agent-new\{display:none\}form:has\(#agent option\[value="\+new"\]:checked\)/);
        const kept = await (
            await post(t.url, { decision: "approve", secret: "x", agent: "dev", agent_label: "Typed" })
        ).text();
        assert.match(kept, /\{&quot;a&quot;:&quot;dev&quot;,&quot;n&quot;:null\}/, "the name is dropped for an agent");
        const t2 = await page.open(oauthSpec(agents));
        const none = await (
            await post(t2.url, { decision: "approve", secret: "x", agent: "", agent_label: "x" })
        ).text();
        assert.match(none, /&quot;n&quot;:null/, "and for no agent");
        const t3 = await page.open(oauthSpec(agents));
        const made = await (
            await post(t3.url, { decision: "approve", secret: "x", agent: "+new", agent_label: "Ops" })
        ).text();
        assert.match(made, /\{&quot;a&quot;:&quot;\+new&quot;,&quot;n&quot;:&quot;Ops&quot;\}/);
    });

    it("a hidden user name sits before the password, so autofill does not fill the agent's name", async () => {
        const t = await page.open(oauthSpec(agents));
        const html = await (await fetch(t.url)).text();
        const user = html.indexOf('autocomplete="username"');
        const name = html.indexOf('id="agentLabel"');
        const pass = html.indexOf('type="password"');
        assert.ok(name > 0 && name < user && user < pass, "agent name, then the user name, then the password");
        assert.match(
            html,
            /<input type="text" name="username" class="hidden" autocomplete="username" value="Shop Demo"/,
        );
        assert.match(html, /name="secret" type="password" class="wide" autocomplete="current-password"/);
        assert.match(html, /name="agent_label" type="text" class="wide" maxlength="40" autocomplete="off"/);
    });
});
