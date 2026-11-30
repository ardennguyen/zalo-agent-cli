/**
 * What the bot channel keeps per bot for its sends: the pacing (Zalo documents no rate limit, so the engine spaces its
 * sends by visible-default settings), the month's send count against the bot's quota (Zalo Basic: 3,000 sends a
 * month; a 429 from Zalo marks it reached until the month turns), and the conversations a bot may write to (Zalo lets
 * a bot message only people who wrote to it: a first message elsewhere is refused here, BOT_NO_CONTACT).
 *
 * The counts and contacts are sealed in the account folder (`bots-state.json`), so a restart keeps them.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readSealedJson, scopeOfDir, writeSealedJson } from "../keystore/index.js";

export const BOT_STATE_FILE = "bots-state.json";
const SPEC = Object.freeze({ kind: "bots-state", use: "boot" });
const SAVE_DELAY_MS = 2000;
/** The most conversations remembered per bot (Zalo's free plan: 50 users a bot). */
const MAX_CONTACTS = 100_000;

/**
 * The month a time falls in, as Zalo bills (Vietnam's time zone): `YYYY-MM`.
 *
 * @param {number} ms
 * @returns {string}
 */
export function quotaMonth(ms) {
    const d = new Date(ms + 7 * 3600_000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Space one bot's sends: at most `perBot` in any second, and at least `perChatMs` between two sends in one chat. A send
 * waits for its turn (it is never refused for pacing).
 *
 * @param {{perChatMs?: number, perBot?: number, now?: () => number, sleep?: (ms: number) => Promise<void>}} [o]
 * @returns {{take: (chatId: string) => Promise<number>, configure: (o: {perChatMs?: number, perBot?: number}) => void}}
 *   `take` resolves with the milliseconds it waited
 */
export function createPacer({
    perChatMs = 1000,
    perBot = 10,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
    let gap = perChatMs;
    let rate = perBot;
    const recent = []; // the reserved send times of the last second, ascending
    const lastByChat = new Map();
    return {
        configure(o = {}) {
            if (Number.isFinite(o.perChatMs)) gap = o.perChatMs;
            if (Number.isFinite(o.perBot)) rate = o.perBot;
        },
        async take(chatId) {
            const t0 = now();
            let t = Math.max(t0, (lastByChat.get(String(chatId)) ?? -Infinity) + gap);
            while (recent.length && recent[0] <= t0 - 1000) recent.shift();
            // The window holds `rate` sends already: wait until the oldest of the last `rate` is a second old.
            for (;;) {
                const inWindow = recent.filter((x) => x > t - 1000);
                if (inWindow.length < rate) break;
                t = inWindow[inWindow.length - rate] + 1000;
                t = Math.max(t, (lastByChat.get(String(chatId)) ?? -Infinity) + gap);
            }
            recent.push(t);
            recent.sort((a, b) => a - b);
            lastByChat.set(String(chatId), t);
            if (lastByChat.size > 10_000) lastByChat.delete(lastByChat.keys().next().value);
            const wait = t - t0;
            if (wait > 0) await sleep(wait);
            return wait;
        },
    };
}

/**
 * The bots' send counts and contacts for one account.
 *
 * @param {{accountDir?: string|null, now?: () => number, log?: (line: string) => void}} [o]
 */
export function createBotState({ accountDir = null, now = Date.now, log = () => {} } = {}) {
    const file = accountDir ? join(accountDir, BOT_STATE_FILE) : null;
    let state = { v: 1, bots: {} };
    if (file && existsSync(file)) {
        try {
            const saved = readSealedJson(file, scopeOfDir(accountDir), SPEC);
            if (saved?.v === 1 && saved.bots && typeof saved.bots === "object") state = saved;
        } catch (e) {
            log(`[bots] ${BOT_STATE_FILE} cannot be read (${e.message}); counting from zero`);
        }
    }
    let timer = null;
    const save = () => {
        timer = null;
        if (!file) return;
        try {
            writeSealedJson(file, scopeOfDir(accountDir), SPEC, state);
        } catch (e) {
            log(`[bots] ${BOT_STATE_FILE} not written: ${e.message}`);
        }
    };
    const changed = () => {
        if (!file || timer) return;
        timer = setTimeout(save, SAVE_DELAY_MS);
        timer.unref?.();
    };
    const botOf = (slug) => {
        const b = (state.bots[slug] ??= { month: quotaMonth(now()), sent: 0, reached: null, contacts: [], users: [] });
        const m = quotaMonth(now());
        if (b.month !== m) {
            b.month = m;
            b.sent = 0;
            b.reached = null;
            changed();
        }
        return b;
    };
    const sets = new Map(); // slug -> {contacts: Set, users: Set}
    const setsOf = (slug) => {
        if (!sets.has(slug)) {
            const b = botOf(slug);
            sets.set(slug, { contacts: new Set(b.contacts), users: new Set(b.users) });
        }
        return sets.get(slug);
    };
    function quota(slug, { monthly, warnAt }) {
        const b = botOf(slug);
        const reached = b.reached === b.month || b.sent >= monthly;
        return {
            month: b.month,
            used: b.sent,
            limit: monthly,
            state: reached ? "reached" : b.sent >= Math.ceil(monthly * warnAt) ? "warning" : "ok",
            ...(b.reached === b.month ? { reachedBy: "zalo" } : {}),
        };
    }
    return {
        quota,
        /** A message from `chatId` (and its sender) reached the bot: the bot may write there from now on. */
        noteContact(slug, chatId, senderId = null) {
            const s = setsOf(slug);
            const b = botOf(slug);
            if (!s.contacts.has(String(chatId))) {
                s.contacts.add(String(chatId));
                b.contacts.push(String(chatId));
                if (b.contacts.length > MAX_CONTACTS) s.contacts.delete(b.contacts.shift());
                changed();
            }
            if (senderId && !s.users.has(String(senderId))) {
                s.users.add(String(senderId));
                b.users.push(String(senderId));
                if (b.users.length > MAX_CONTACTS) s.users.delete(b.users.shift());
                changed();
            }
        },
        /** Whether anyone in `chatId` wrote to the bot. */
        hasContact: (slug, chatId) => setsOf(slug).contacts.has(String(chatId)),
        /** How many people wrote to the bot (Zalo's free plan: 50 a bot). */
        users: (slug) => setsOf(slug).users.size,
        /**
         * One send went out: counted; returns the quota after it and whether it just crossed the warning line.
         * @returns {{quota: object, warned: boolean}}
         */
        noteSent(slug, limits) {
            const before = quota(slug, limits).state;
            botOf(slug).sent += 1;
            changed();
            const after = quota(slug, limits);
            return { quota: after, warned: before === "ok" && after.state !== "ok" };
        },
        /** Zalo answered 429: no more sends this month. */
        markReached(slug) {
            const b = botOf(slug);
            b.reached = b.month;
            changed();
        },
        /** Forget an unlinked bot's counts and contacts. */
        forget(slug) {
            if (state.bots[slug]) {
                delete state.bots[slug];
                sets.delete(slug);
                changed();
            }
        },
        flush() {
            if (timer) clearTimeout(timer);
            save();
        },
    };
}
