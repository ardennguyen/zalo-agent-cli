/**
 * Where an account's record of the sign-in check (src/zalo/client-check.js) is kept, and who in this process
 * wants to hear that it changed (the daemon, which tells the owner once).
 */
import { join } from "node:path";
import { createClientCheckStore } from "../zalo/client-check.js";
import { getAccountDir } from "./credentials.js";

/** The file in the account folder. */
export const CLIENT_CHECK_FILE = "client-check.json";

/** ownId -> the functions told of a change */
const watchers = new Map();

/**
 * The store of one account, or null without an id (a first sign-in).
 *
 * @param {string|null|undefined} ownId
 * @returns {ReturnType<typeof createClientCheckStore>|null}
 */
export function clientCheckStoreFor(ownId) {
    if (!ownId) return null;
    const id = String(ownId);
    const store = createClientCheckStore(join(getAccountDir(id), CLIENT_CHECK_FILE));
    const telling = (save) => (value) => {
        const news = save(value);
        if (news) for (const fn of watchers.get(id) ?? []) fn();
        return news;
    };
    return { ...store, save: telling(store.save), saveSignInPage: telling(store.saveSignInPage) };
}

/**
 * Hear of each change of an account's value.
 *
 * @param {string} ownId
 * @param {() => void} fn
 * @returns {() => void} stop
 */
export function watchClientCheck(ownId, fn) {
    const id = String(ownId);
    if (!watchers.has(id)) watchers.set(id, new Set());
    watchers.get(id).add(fn);
    return () => watchers.get(id)?.delete(fn);
}

/**
 * The record as the daemon's health carries it (`/status` `clientCheck`), without what is only for the notices.
 *
 * @param {string} ownId
 * @returns {{enforced: boolean, settings: object, signInPage: object, refusals: object[]}|null}
 */
export function clientCheckRecord(ownId) {
    const v = clientCheckStoreFor(ownId)?.load() ?? null;
    if (!v) return null;
    const { enforced, settings, signInPage, refusals } = v;
    return { enforced, settings, signInPage, refusals };
}
