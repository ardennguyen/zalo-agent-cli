/**
 * The Zalo Bots linked to one account: their tokens (and webhook secrets), sealed in the account folder
 * (`accounts/<ownId>/bots.json`), the way the account's other secrets are. A bot belongs to an account: there is no
 * bot without one, and removing the account removes its bots with its folder.
 *
 * This is the daemon's copy, delivered by the admin API (`POST /access/<ownId>/bots`, src/core/access-api.js); the
 * CLI's own store (`bot login`, ./credentials.js, the official folder) is separate and serves the `bot` commands.
 * How each bot runs (mode, handler, pacing, quota) is the `bots` policy block (./settings.js), never here.
 *
 * Nothing here returns a token except {@link accountBotToken} and {@link accountBotSecret}, for the worker and the
 * send path; {@link publicAccountBot} is what every reply shows.
 */
import fs from "node:fs";
import { join } from "node:path";
import { readSealedJson, scopeOfDir, writeSealedJson } from "../keystore/index.js";
import { withFileLock } from "../../zalo/kernel/atomic-file.js";
import { BotApiError } from "./api.js";
import { checkBotSlug, secretHint } from "./credentials.js";
import { MAX_ACCOUNT_BOTS } from "./settings.js";

/** The sealed file, in the account folder. */
export const ACCOUNT_BOTS_FILE = "bots.json";
const SPEC = Object.freeze({ kind: "account-bots", use: "boot" });

const fileOf = (accountDir) => join(accountDir, ACCOUNT_BOTS_FILE);

function readAll(accountDir) {
    const file = fileOf(accountDir);
    if (!fs.existsSync(file)) return { v: 1, bots: {} };
    const all = readSealedJson(file, scopeOfDir(accountDir), SPEC);
    return all && typeof all === "object" && all.bots && typeof all.bots === "object" ? all : { v: 1, bots: {} };
}

/**
 * The account's bots, by slug (records with their secrets: for the daemon only).
 *
 * @param {string} accountDir
 * @returns {Record<string, object>}
 */
export function accountBots(accountDir) {
    return readAll(accountDir).bots;
}

/**
 * Link a bot to the account, or replace its token (a reset in Zalo) or webhook secret. A field set to null is
 * removed; a token given replaces the old one and marks the change (`tokenAt`).
 *
 * @param {string} accountDir
 * @param {string} slug
 * @param {{token?: string, webhookSecret?: string|null, botId?: string|null, name?: string|null,
 *   accountType?: string|null, canJoinGroups?: boolean|null}} fields
 * @returns {{record: object, replaced: boolean}}
 */
export function linkAccountBot(accountDir, slug, fields) {
    const name = checkBotSlug(slug);
    let out;
    withFileLock(`${fileOf(accountDir)}.lock`, () => {
        const all = readAll(accountDir);
        const had = all.bots[name] ?? null;
        if (!had && Object.keys(all.bots).length >= MAX_ACCOUNT_BOTS) {
            throw new BotApiError(`this account has ${MAX_ACCOUNT_BOTS} bots already`, { kind: "limit" });
        }
        if (!had && !fields.token) throw new BotApiError("a new bot needs its token", { kind: "bad_input" });
        const now = new Date().toISOString();
        const next = { linkedAt: now, ...had, ...fields, updatedAt: now };
        if (fields.token && fields.token !== had?.token) next.tokenAt = now;
        for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
        all.bots[name] = next;
        writeSealedJson(fileOf(accountDir), scopeOfDir(accountDir), SPEC, { v: 1, bots: all.bots });
        out = { record: next, replaced: Boolean(had) };
    });
    return out;
}

/**
 * Unlink a bot from the account (its stored messages stay, like any conversation's).
 *
 * @param {string} accountDir
 * @param {string} slug
 * @returns {boolean} whether there was one
 */
export function unlinkAccountBot(accountDir, slug) {
    const name = checkBotSlug(slug);
    if (!fs.existsSync(fileOf(accountDir))) return false;
    let had = false;
    withFileLock(`${fileOf(accountDir)}.lock`, () => {
        const all = readAll(accountDir);
        had = Boolean(all.bots[name]);
        if (!had) return;
        delete all.bots[name];
        writeSealedJson(fileOf(accountDir), scopeOfDir(accountDir), SPEC, { v: 1, bots: all.bots });
    });
    return had;
}

/**
 * A linked bot's token, for the worker and the send path only: never print, log or return it.
 *
 * @param {string} accountDir
 * @param {string} slug
 * @returns {string|null}
 */
export function accountBotToken(accountDir, slug) {
    return accountBots(accountDir)[checkBotSlug(slug)]?.token ?? null;
}

/**
 * A linked bot's webhook secret (what setWebhook registers), or null.
 *
 * @param {string} accountDir
 * @param {string} slug
 * @returns {string|null}
 */
export function accountBotSecret(accountDir, slug) {
    return accountBots(accountDir)[checkBotSlug(slug)]?.webhookSecret ?? null;
}

/**
 * What a reply shows of a linked bot: never the token or the webhook secret.
 *
 * @param {string} slug
 * @param {object} rec
 * @returns {object}
 */
export function publicAccountBot(slug, rec) {
    return {
        bot: slug,
        botId: rec?.botId ?? null,
        name: rec?.name ?? null,
        accountType: rec?.accountType ?? null,
        canJoinGroups: rec?.canJoinGroups ?? null,
        tokenHint: secretHint(rec?.token),
        webhookSecretHint: secretHint(rec?.webhookSecret),
        linkedAt: rec?.linkedAt ?? null,
        tokenAt: rec?.tokenAt ?? rec?.linkedAt ?? null,
        updatedAt: rec?.updatedAt ?? null,
    };
}
