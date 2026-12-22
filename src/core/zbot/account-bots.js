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
 *
 * Who holds the bot at Zalo (./worker.js) is kept here too: `pendingClaim` (the owner's act, a first link, a new token
 * or `reclaim`, not carried out yet), `appliedAt` and `appliedUrlHash` (when and with which URL, hashed, this engine
 * last set the bot's mode), `takenOver: {at, host}` (another app holds its webhook).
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
        if (fields.token && fields.token !== had?.token) {
            next.tokenAt = now;
            // A first link or a new token is the owner's act: the bot is taken for this engine even when another app
            // holds its webhook now (the one case besides `reclaim` that may replace another app's webhook).
            next.pendingClaim = now;
            delete next.takenOver;
            delete next.appliedAt;
        }
        for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
        all.bots[name] = next;
        writeSealedJson(fileOf(accountDir), scopeOfDir(accountDir), SPEC, { v: 1, bots: all.bots });
        out = { record: next, replaced: Boolean(had) };
    });
    return out;
}

/** Change a bot's ownership marks, never its `updatedAt` (that keys the webhook secret in the worker's config). */
function updateMarks(accountDir, slug, fn) {
    const name = checkBotSlug(slug);
    if (!fs.existsSync(fileOf(accountDir))) return null;
    let out = null;
    withFileLock(`${fileOf(accountDir)}.lock`, () => {
        const all = readAll(accountDir);
        const rec = all.bots[name];
        if (!rec) return;
        const next = fn({ ...rec });
        if (!next) return;
        for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
        all.bots[name] = next;
        writeSealedJson(fileOf(accountDir), scopeOfDir(accountDir), SPEC, { v: 1, bots: all.bots });
        out = next;
    });
    return out;
}

/** The key the worker knows a token by (the bot's `tokenKey`). */
export const botTokenKey = (rec) => String(rec?.tokenAt ?? rec?.linkedAt ?? "");

/**
 * The engine put the bot's mode in place at Zalo (setWebhook or deleteWebhook): `appliedAt`, the hash of the URL it
 * registered (`appliedUrlHash`, never the URL: a later edge URL change still knows the old one as its own), and the
 * owner's claim it carried out is spent. Ignored when the token changed meanwhile.
 *
 * @param {string} accountDir
 * @param {string} slug
 * @param {{tokenKey: string, urlHash?: string|null, claim?: string|null}} o
 * @returns {object|null} the record, or null when nothing changed
 */
export function markBotApplied(accountDir, slug, { tokenKey, urlHash = null, claim = null }) {
    return updateMarks(accountDir, slug, (rec) => {
        if (botTokenKey(rec) !== String(tokenKey)) return null;
        rec.appliedAt = new Date().toISOString();
        if (urlHash) rec.appliedUrlHash = urlHash;
        if (claim && rec.pendingClaim === claim) delete rec.pendingClaim;
        delete rec.takenOver;
        return rec;
    });
}

/**
 * Another app holds the bot's webhook (or removed it): `takenOver: {at, host}`, `host` the other URL's host only (never
 * its path or query, which may carry that app's secret), null when no URL is set. Ignored when the token changed
 * meanwhile, or when the owner asked to take the bot back since (a claim newer than the one the worker carried out).
 *
 * @param {string} accountDir
 * @param {string} slug
 * @param {{tokenKey: string, host?: string|null, claimDone?: string|null}} o
 * @returns {object|null}
 */
export function markBotTakenOver(accountDir, slug, { tokenKey, host = null, claimDone = null }) {
    return updateMarks(accountDir, slug, (rec) => {
        if (botTokenKey(rec) !== String(tokenKey)) return null;
        if (rec.pendingClaim && rec.pendingClaim !== claimDone) return null;
        if (rec.takenOver && rec.takenOver.host === (host ?? null)) return null;
        rec.takenOver = { at: new Date().toISOString(), host: host ?? null };
        return rec;
    });
}

/**
 * The owner takes the bot back (`POST /access/<ownId>/bots/<bot>/reclaim`): the takeover mark goes, and the worker sets
 * the bot's mode at Zalo once more as for a first link, whoever holds the webhook now.
 *
 * @param {string} accountDir
 * @param {string} slug
 * @returns {object|null} the record, or null when no such bot is linked
 */
export function requestBotClaim(accountDir, slug) {
    return updateMarks(accountDir, slug, (rec) => {
        rec.pendingClaim = new Date().toISOString();
        delete rec.takenOver;
        return rec;
    });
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
 * A linked bot as Zalo sees it now (getMe through its own token): its id, handle, account type and whether it can join
 * groups, kept in its record (no token change, so no claim) and returned as {@link publicAccountBot} shows it with
 * Zalo's answer. Null when the account has no such bot.
 *
 * @param {string} accountDir
 * @param {string} slug
 * @param {(token: string) => {getMe: () => Promise<object>}} createClient
 * @returns {Promise<{bot: object, result: object}|null>}
 */
export async function accountBotMe(accountDir, slug, createClient) {
    const name = checkBotSlug(slug);
    const token = accountBotToken(accountDir, name);
    if (!token) return null;
    const me = await createClient(token).getMe();
    const fields = {
        botId: me?.id !== undefined && me?.id !== null ? String(me.id) : null,
        name: me?.account_name ?? null,
        accountType: me?.account_type ?? null,
        canJoinGroups: typeof me?.can_join_groups === "boolean" ? me.can_join_groups : null,
    };
    const { record } = linkAccountBot(
        accountDir,
        name,
        Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null)),
    );
    return { bot: publicAccountBot(name, record), result: me ?? null };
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
        // Since when this engine holds the bot at Zalo, and whether another app took it over (host only).
        appliedAt: rec?.appliedAt ?? null,
        takenOver: rec?.takenOver ? { at: rec.takenOver.at ?? null, host: rec.takenOver.host ?? null } : null,
    };
}
