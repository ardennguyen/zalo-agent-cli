/**
 * Zalo Bot tokens on this machine: several bots, each under a name (a slug) the owner picks.
 *
 * Stored in the official credentials folder (`<oa dir>/bots/bots.json`, default `~/.zalo-agent/bots/`), never in the
 * personal account's `~/.zalo-agent-cli/`. Unlike the OA's file, it is sealed by the key layer (src/core/keystore/)
 * under the folder's own keyring and the machine's key provider: a bot token never expires until it is reset in
 * Zalo, so a copied file must be useless without this machine's key. The boot key is used, so it opens without any
 * Zalo login.
 *
 * Nothing here prints or returns a token except {@link loadBotToken}, for the client; {@link publicBot} is what
 * commands show (the last four characters as `tokenHint`).
 */

import fs from "node:fs";
import { join } from "node:path";
import { getOADataDir } from "../oa/transport.js";
import { readSealedJson, writeSealedJson } from "../keystore/index.js";
import { withFileLock } from "../../zalo/kernel/atomic-file.js";
import { BotApiError } from "./api.js";

/** A bot's name on this machine: lowercase letters, digits, `-` and `_`, at most 32. */
export const BOT_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** The name `bot login` uses when none is given. */
export const DEFAULT_BOT = "default";

const SPEC = Object.freeze({ kind: "zalo-bots", use: "boot" });

/** @returns {string} the bots folder: `<oa dir>/bots` (it holds its own keyring) */
export function botsDir() {
    return join(getOADataDir(), "bots");
}

/** @returns {string} the sealed bots file */
export function botsFile() {
    return join(botsDir(), "bots.json");
}

const scope = () => ({ id: "zalo-bots", dir: botsDir() });

function readAll() {
    const all = readSealedJson(botsFile(), scope(), SPEC);
    return all && typeof all === "object" && all.bots && typeof all.bots === "object" ? all : { bots: {} };
}

/**
 * Check a bot name.
 *
 * @param {unknown} slug
 * @returns {string}
 */
export function checkBotSlug(slug) {
    const s = String(slug ?? "").trim();
    if (!BOT_SLUG.test(s)) {
        throw new BotApiError(
            `'${s}' is not a bot name: lowercase letters, digits, - and _, at most 32, starting with a letter or digit`,
            { kind: "bad_input" },
        );
    }
    return s;
}

/**
 * A bot name (slug) made from the bot's Zalo name, for a caller to offer as the default: accents dropped ("đ" is
 * "d"), lowercase, every other run of characters one "-", at most 32. Null when nothing is left (a name of emoji or
 * another script only). The caller still picks the name it links under; this only suggests one.
 *
 * @param {string|null|undefined} zaloName - The bot's `account_name` from getMe
 * @returns {string|null}
 */
export function suggestBotSlug(zaloName) {
    const s = String(zaloName ?? "")
        .replace(/[đĐ]/g, "d")
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+/, "")
        .slice(0, 32)
        .replace(/-+$/, "");
    return BOT_SLUG.test(s) ? s : null;
}

/**
 * Merge `fields` into one bot's record (under a lock; sealed, atomic, 0600). A key set to `null` is removed.
 *
 * @param {string} slug
 * @param {object} fields
 * @returns {object} the record as stored
 */
export function saveBot(slug, fields) {
    const name = checkBotSlug(slug);
    fs.mkdirSync(botsDir(), { recursive: true, mode: 0o700 });
    let saved;
    withFileLock(`${botsFile()}.lock`, () => {
        const all = readAll();
        const now = new Date().toISOString();
        const next = { addedAt: now, ...all.bots[name], ...fields, updatedAt: now };
        for (const [k, v] of Object.entries(next)) if (v === null) delete next[k];
        all.bots[name] = next;
        writeSealedJson(botsFile(), scope(), SPEC, all);
        saved = next;
    });
    return saved;
}

/**
 * One bot's record, or null.
 *
 * @param {string} slug
 * @returns {object|null}
 */
export function loadBot(slug) {
    return readAll().bots[checkBotSlug(slug)] ?? null;
}

/** @returns {string[]} the stored bot names, sorted */
export function botNames() {
    if (!fs.existsSync(botsFile())) return [];
    return Object.keys(readAll().bots).sort();
}

/**
 * Forget a bot on this machine.
 *
 * @param {string} slug
 * @returns {boolean} whether there was one
 */
export function removeBot(slug) {
    const name = checkBotSlug(slug);
    if (!fs.existsSync(botsFile())) return false;
    let had = false;
    withFileLock(`${botsFile()}.lock`, () => {
        const all = readAll();
        had = Boolean(all.bots[name]);
        if (!had) return;
        delete all.bots[name];
        writeSealedJson(botsFile(), scope(), SPEC, all);
    });
    return had;
}

/**
 * The bot a command acts on: the one named, else the only one stored.
 *
 * @param {string|undefined} given - `--bot`
 * @returns {string}
 */
export function resolveBot(given) {
    if (given !== undefined && given !== null && given !== "") {
        const name = checkBotSlug(given);
        if (!loadBot(name)) {
            throw new BotApiError(`No bot named '${name}' on this machine. Run: zalo-agent bot login --bot ${name}`, {
                kind: "not_configured",
            });
        }
        return name;
    }
    const names = botNames();
    if (names.length === 1) return names[0];
    if (!names.length) {
        throw new BotApiError("No bot on this machine. Run: zalo-agent bot login", { kind: "not_configured" });
    }
    throw new BotApiError(`Several bots are stored (${names.join(", ")}): pick one with --bot <name>`, {
        kind: "bad_input",
    });
}

/**
 * A bot's token, for the client only: never print, log or return it.
 *
 * @param {string} slug
 * @returns {string}
 */
export function loadBotToken(slug) {
    const rec = loadBot(slug);
    if (!rec?.token) {
        throw new BotApiError(`No token for bot '${slug}'. Run: zalo-agent bot login --bot ${slug}`, {
            kind: "not_configured",
        });
    }
    return rec.token;
}

/**
 * The last four characters of a secret, for display.
 *
 * @param {string|undefined} secret
 * @returns {string|null}
 */
export function secretHint(secret) {
    return typeof secret === "string" && secret.length >= 8 ? `…${secret.slice(-4)}` : null;
}

/**
 * What commands show of a bot: never the token or the webhook secret.
 *
 * @param {string} slug
 * @param {object} rec
 * @returns {object}
 */
export function publicBot(slug, rec) {
    return {
        bot: slug,
        botId: rec?.botId ?? null,
        name: rec?.name ?? null,
        accountType: rec?.accountType ?? null,
        canJoinGroups: rec?.canJoinGroups ?? null,
        tokenHint: secretHint(rec?.token),
        webhookUrl: rec?.webhookUrl ?? null,
        webhookSecretHint: secretHint(rec?.webhookSecret),
        addedAt: rec?.addedAt ?? null,
        updatedAt: rec?.updatedAt ?? null,
    };
}
