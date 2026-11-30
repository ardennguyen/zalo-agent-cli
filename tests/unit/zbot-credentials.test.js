/**
 * src/core/zbot/credentials.js: bot tokens stored per name in the official folder (`<oa dir>/bots/bots.json`),
 * sealed by the key layer so the file on disk holds no token, and shown only as a four-character hint.
 */
import { SANDBOX_HOME, SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { isSealed } from "../../src/core/keystore/index.js";
import {
    botNames,
    botsDir,
    botsFile,
    checkBotSlug,
    loadBot,
    loadBotToken,
    publicBot,
    removeBot,
    resolveBot,
    saveBot,
} from "../../src/core/zbot/credentials.js";
import { FAKE_BOT_TOKEN, FAKE_BOT_TOKEN_2 } from "../helpers/fake-bot-api.js";

delete process.env.ZALO_OA_DIR;

before(() => assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR));
beforeEach(() => rmSync(botsDir(), { recursive: true, force: true }));

describe("bot credentials", () => {
    it("live in the official folder, not the personal one", () => {
        assert.equal(botsFile(), join(SANDBOX_HOME, ".zalo-agent", "bots", "bots.json"));
        assert.equal(botsFile().startsWith(CONFIG_DIR), false);
    });

    it("are sealed on disk: the file holds no token, and reads back", () => {
        saveBot("shop", { token: FAKE_BOT_TOKEN, name: "Bot Fake Shop" });
        const raw = readFileSync(botsFile());
        assert.equal(isSealed(raw), true);
        assert.equal(raw.includes(Buffer.from(FAKE_BOT_TOKEN)), false);
        assert.equal(raw.includes(Buffer.from(FAKE_BOT_TOKEN.split(":")[1])), false);
        assert.equal(loadBotToken("shop"), FAKE_BOT_TOKEN);
        assert.equal(loadBot("shop").name, "Bot Fake Shop");
        assert.ok(existsSync(join(botsDir(), "keyring.json")), "the folder has its own keyring");
        if (process.platform !== "win32") assert.equal(statSync(botsFile()).mode & 0o777, 0o600);
    });

    it("keep several bots by name; a field set to null is removed", () => {
        saveBot("shop", { token: FAKE_BOT_TOKEN, webhookUrl: "https://hooks.example.com/a" });
        saveBot("support", { token: FAKE_BOT_TOKEN_2 });
        assert.deepEqual(botNames(), ["shop", "support"]);
        saveBot("shop", { webhookUrl: null });
        assert.equal(loadBot("shop").webhookUrl, undefined);
        assert.equal(loadBot("shop").token, FAKE_BOT_TOKEN, "a merge keeps the token");
        assert.equal(removeBot("shop"), true);
        assert.equal(removeBot("shop"), false);
        assert.deepEqual(botNames(), ["support"]);
    });

    it("resolveBot: the one named, else the only one; none or several without --bot is refused", () => {
        assert.throws(() => resolveBot(undefined), /No bot on this machine/);
        saveBot("shop", { token: FAKE_BOT_TOKEN });
        assert.equal(resolveBot(undefined), "shop");
        saveBot("support", { token: FAKE_BOT_TOKEN_2 });
        assert.throws(() => resolveBot(undefined), /Several bots are stored \(shop, support\)/);
        assert.equal(resolveBot("support"), "support");
        assert.throws(() => resolveBot("other"), /No bot named 'other'/);
    });

    it("names are slugs", () => {
        for (const ok of ["shop", "a", "shop-2", "my_bot", "0bot"]) assert.equal(checkBotSlug(ok), ok);
        for (const bad of ["", "Shop", "-shop", "shop bot", "../x", "a".repeat(33), "shop/1"]) {
            assert.throws(() => checkBotSlug(bad), /not a bot name/, bad);
        }
    });

    it("publicBot shows hints, never the token or the webhook secret", () => {
        const rec = saveBot("shop", {
            token: FAKE_BOT_TOKEN,
            botId: "fakebot0001",
            webhookUrl: "https://hooks.example.com/a",
            webhookSecret: "fakeWebhookSecret_0123456789",
        });
        const shown = publicBot("shop", rec);
        const text = JSON.stringify(shown);
        assert.equal(text.includes(FAKE_BOT_TOKEN), false);
        assert.equal(text.includes("fakeWebhookSecret"), false);
        assert.equal(shown.tokenHint, `…${FAKE_BOT_TOKEN.slice(-4)}`);
        assert.equal(shown.webhookSecretHint, "…6789");
        assert.equal(shown.botId, "fakebot0001");
    });
});
