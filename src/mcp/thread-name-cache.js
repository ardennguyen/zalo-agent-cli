import { readUserAliases, resolveCurrentUserNames } from "../core/current-user-names.js";
import { noteGroupPictures, noteProfiles, pickName } from "../core/contact-names.js";
import { groupsWithMembers } from "../core/group-picture.js";
import { storedUserName } from "../core/stored-names.js";
import { rememberFriends } from "../core/typing.js";
import { goneGroupMap, noteGroupInfo } from "../core/group-exit.js";
import { recordGroupInfoMembers } from "../core/known-ids.js";

/**
 * In-memory cache mapping threadId → {name, type, memberCount}.
 * Built on startup by fetching all groups + friends from Zalo API.
 * Provides fuzzy Vietnamese-aware search for thread discovery.
 */

/**
 * Normalize Vietnamese text for fuzzy matching.
 * Strips diacritics and lowercases for accent-insensitive comparison.
 * @param {string} text
 * @returns {string}
 */
function normalizeVietnamese(text) {
    return text
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase();
}

/**
 * The conversations whose name holds `query` (case and accents ignored), the ones starting with it first, then by
 * name.
 *
 * @param {Iterable<[string, {name: string, type: string}]>} entries - threadId -> {name, type, …}
 * @param {string} query
 * @param {"group"|"dm"|"all"} [type="all"]
 * @param {number|null} [limit] - omitted, null or <= 0 = every match
 * @returns {Array<{threadId: string, name: string, type: string}>}
 */
export function matchThreads(entries, query, type = "all", limit = null) {
    const normalizedQuery = normalizeVietnamese(query);
    const results = [];
    for (const [threadId, info] of entries) {
        if (type !== "all" && info.type !== type) continue;
        if (normalizeVietnamese(String(info.name ?? "")).includes(normalizedQuery)) results.push({ threadId, ...info });
    }
    // Sort: exact prefix match first, then alphabetical
    results.sort((a, b) => {
        const aNorm = normalizeVietnamese(a.name);
        const bNorm = normalizeVietnamese(b.name);
        const aPrefix = aNorm.startsWith(normalizedQuery) ? 0 : 1;
        const bPrefix = bNorm.startsWith(normalizedQuery) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
        return aNorm.localeCompare(bNorm);
    });
    return Number(limit) > 0 ? results.slice(0, limit) : results;
}

/**
 * The groups with a member of this name whose own name does not hold the query, each with who it is: of all members the
 * group lists gave, those the store can name.
 *
 * @param {{get: (id: string) => {name: string}|null}} names - the groups' names
 * @param {string} query
 * @returns {Array<{threadId: string, name: string, type: "group", member: {userId: string, name: string}}>} by name
 */
export function groupsByMember(names, query) {
    const wanted = normalizeVietnamese(query);
    /** Each person once, however many groups they are in: their name when it matches, else null. */
    const people = new Map();
    const matched = (userId) => {
        if (!people.has(userId)) {
            const { name, source } = storedUserName(userId);
            const hit = source !== "uid" && normalizeVietnamese(String(name)).includes(wanted);
            people.set(userId, hit ? { userId, name } : null);
        }
        return people.get(userId);
    };
    const results = [];
    for (const [threadId, ids] of groupsWithMembers()) {
        const info = names.get(threadId);
        if (!info?.name || normalizeVietnamese(info.name).includes(wanted)) continue;
        for (const id of ids) {
            const member = matched(id);
            if (!member) continue;
            results.push({ threadId, ...info, member });
            break;
        }
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
}

export class ThreadNameCache {
    constructor() {
        /** @type {Map<string, { name: string, type: "group"|"dm", memberCount?: number }>} */
        this._cache = new Map();
        /** @type {Map<string, string>} the pictures the same reads gave */
        this._avatars = new Map();
        this._ready = false;
        // The groups the account is in, as Zalo's group list said at the last read (null: never read), and when.
        this._memberOf = null;
        this._memberAt = 0;
    }

    /**
     * Whether Zalo's own group list says the account is not in a group: the list was read, the group is not in it,
     * and nothing came from the group after that read (a group joined since then is not judged). A group the account
     * left, was removed from or saw disbanded while no listener watched is never marked gone by an event; this is
     * how it is known (owner, 2026-11-30).
     *
     * @param {string} threadId
     * @param {number|null} [lastActivityMs]
     * @returns {boolean}
     */
    notMember(threadId, lastActivityMs = null) {
        if (!this._memberOf) return false;
        if (this._memberOf.has(String(threadId))) return false;
        return !(Number(lastActivityMs) > this._memberAt);
    }

    /** @returns {boolean} whether Zalo's own list of the account's groups was read */
    get groupsRead() {
        return this._memberOf !== null;
    }

    /**
     * Initialize cache by fetching all groups and friends from Zalo API.
     * Batches group info requests (50 per batch) to avoid rate limits.
     * @param {object} api - session object
     * @param {{ownId?: string}} [opts] - the account: a group its info lists as removed is disbanded (group_gone)
     */
    async init(api, { ownId } = {}) {
        const start = Date.now();
        let groupCount = 0;
        let friendCount = 0;
        const friendProfiles = new Map();

        // Load groups: getAllGroups() → IDs → batched getGroupInfo()
        try {
            const groupsResult = await api.getAllGroups();
            const groupIds = Object.keys(groupsResult?.gridVerMap || {});
            if (groupsResult?.gridVerMap) {
                this._memberOf = new Set(groupIds.map(String));
                this._memberAt = Date.now();
            }
            const batchSize = 50;

            for (let i = 0; i < groupIds.length; i += batchSize) {
                const batch = groupIds.slice(i, i + batchSize);
                try {
                    const info = await api.getGroupInfo(batch);
                    // Every member listed is known to this account from now on (src/core/known-ids.js).
                    recordGroupInfoMembers(ownId, info);
                    // Disbanded: the group fetch lists it in removedsGroup (Zalo's version-map rule).
                    if (ownId && info?.removedsGroup?.length) {
                        for (const e of await noteGroupInfo({ ownId, result: info, groupIds: batch }))
                            this._cache.delete(e.threadId);
                    }
                    const map = info?.gridInfoMap || {};
                    noteGroupPictures(map);
                    for (const [gid, g] of Object.entries(map)) {
                        this._cache.set(gid, {
                            name: g.name || "?",
                            type: "group",
                            memberCount: g.totalMember || 0,
                            // A group recall sends it, as Zalo's does (src/zalo/custom/group-visibility.js).
                            ...(g.visibility !== undefined && g.visibility !== null && { visibility: g.visibility }),
                        });
                        this._noteAvatar(gid, g.fullAvt || g.avt);
                        groupCount++;
                    }
                } catch (e) {
                    console.error(`[thread-name-cache] Batch getGroupInfo failed (offset ${i}):`, e.message);
                }
            }
        } catch (e) {
            console.error("[thread-name-cache] getAllGroups failed:", e.message);
        }

        // Load friends (DM threads), honoring the owner's aliases explicitly.
        try {
            const friends = await api.getAllFriends();
            const list = Array.isArray(friends) ? friends : [];
            // The friend list zalo_conversation `typing` checks a DM against (src/core/typing.js).
            if (Array.isArray(friends)) rememberFriends(list);
            noteProfiles(list);
            for (const f of list) {
                if (f.userId) {
                    friendProfiles.set(String(f.userId), f);
                    this._cache.set(f.userId, {
                        name: pickName(f.userId, f).name || "?",
                        type: "dm",
                    });
                    this._noteAvatar(f.userId, f.avatar);
                    friendCount++;
                }
            }
        } catch (e) {
            console.error("[thread-name-cache] getAllFriends failed:", e.message);
        }

        await this.refreshUsers(api, friendProfiles);
        this.applyGone();
        this._ready = true;
        const elapsed = Date.now() - start;
        console.error(`[thread-name-cache] Ready: ${groupCount} groups, ${friendCount} friends (${elapsed}ms)`);
    }

    /**
     * Bring the cache in line with the groups the local cache records as gone (src/core/group-exit.js): one whose
     * history is kept is listed flagged (`gone`, `leftAt`, `goneReason`), one whose history was purged is left out.
     *
     * @param {Map<string, object>} [gone] - pin the gone groups (tests)
     */
    applyGone(gone = goneGroupMap()) {
        for (const [id, g] of gone) {
            if (g.messages > 0) {
                this.set(id, { name: g.name || this._cache.get(id)?.name || "?", type: "group" });
                this.set(id, { gone: true, leftAt: g.leftAt, goneReason: g.goneReason });
            } else this._cache.delete(id);
        }
    }

    /** Keep a picture's address; anything that is not one is none. */
    _noteAvatar(id, url) {
        if (/^https?:\/\//.test(String(url ?? ""))) this._avatars.set(String(id), String(url));
    }

    /**
     * The picture of a friend or a group, as the last read of the friend and group lists gave it.
     *
     * @param {string} threadId
     * @returns {string|null} its address, null when not known
     */
    avatarOf(threadId) {
        return this._avatars.get(String(threadId)) ?? null;
    }

    /**
     * Forget one thread (a gone group whose history was purged).
     *
     * @param {string} threadId
     * @returns {boolean}
     */
    drop(threadId) {
        return this._cache.delete(String(threadId));
    }

    /**
     * Get thread info by ID. Returns null if not cached.
     * @param {string} threadId
     * @returns {{ name: string, type: "group"|"dm", memberCount?: number } | null}
     */
    get(threadId) {
        return this._cache.get(threadId) || null;
    }

    /** Refresh current DM labels without modifying per-message names or group titles. */
    async refreshUsers(api, profiles = new Map()) {
        const ids = [...this._cache].filter(([, v]) => v.type === "dm").map(([id]) => id);
        const aliases = await readUserAliases(api);
        const names = await resolveCurrentUserNames(api, ids, { aliases, profiles });
        for (const [id, current] of names) this.set(id, { name: current.name, type: "dm" });
    }

    /** Name the 1-1 conversations as the store does now (alias, contact name, Zalo name): no request. */
    relabelUsers() {
        for (const [id, v] of this._cache) {
            if (v.type !== "dm") continue;
            const { name, source } = storedUserName(id);
            if (source !== "uid" && name !== v.name) this._cache.set(id, { ...v, name });
        }
    }

    /**
     * Get thread name by ID. Returns null if not cached.
     * @param {string} threadId
     * @returns {string | null}
     */
    getName(threadId) {
        return this._cache.get(threadId)?.name || null;
    }

    /**
     * Search threads by name with Vietnamese-aware fuzzy matching.
     * @param {string} query - Search keyword
     * @param {"group"|"dm"|"all"} [type="all"] - Filter by thread type
     * @param {number|null} [limit] - Max results; omitted, null or <= 0 = every match
     * @returns {Array<{ threadId: string, name: string, type: "group"|"dm", memberCount?: number }>}
     */
    search(query, type = "all", limit = null) {
        return matchThreads(this._cache, query, type, limit);
    }

    /**
     * Update a single thread entry (e.g. on group rename event).
     * @param {string} threadId
     * @param {object} info - Partial update: { name?, type?, memberCount? }
     */
    set(threadId, info) {
        // A group seen since the list was read (joined, renamed) is one the account is in, unless it is marked gone.
        if (this._memberOf && (info?.type ?? this._cache.get(threadId)?.type ?? "group") === "group")
            if (info?.gone) this._memberOf.delete(String(threadId));
            else if (info?.name || info?.memberCount !== undefined) this._memberOf.add(String(threadId));
        const existing = this._cache.get(threadId);
        if (existing) {
            this._cache.set(threadId, { ...existing, ...info });
        } else {
            this._cache.set(threadId, { name: "?", type: "group", ...info });
        }
    }

    /** @returns {boolean} Whether cache has been initialized */
    get ready() {
        return this._ready;
    }

    /** @returns {number} Total cached entries */
    get size() {
        return this._cache.size;
    }
}
