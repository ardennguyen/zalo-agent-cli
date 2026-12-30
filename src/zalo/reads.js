/**
 * The read-only endpoints Zalo offers that this client did not call (plan track S, 6.1).
 *
 * Every entry is one GET or POST of Zalo's API, with its service-map host, path, command id and the body it
 * encrypts. They all ride the session cipher: the body is JSON, AES-encrypted with the session key
 * into `params`, in the query of a GET or the form body of a POST, beside `zpw_ver` and `zpw_type`; the reply is the
 * ordinary session envelope. `check-update` is the exception, a plain query with no encryption.
 *
 * Reads only. A call here changes nothing on the account: no entry sends a message, a receipt, a seen mark or a
 * setting. The state-changing endpoints of the same API (plan 6.2) are in ./writes.js, behind a dry run and a
 * confirmation.
 *
 * `verified` says whether the entry's reply has been seen on a live account. An entry that is not verified has its
 * request shape unconfirmed, so a
 * failure of it says "not accepted", not "broken".
 */
import { CallError, CallUsageError, arg, buildCall, list, num, runCall } from "./web-call.js";
import { errorCodeOf } from "./errors.js";
import { callEndpoint } from "./kernel/endpoint.js";
import { sealParams } from "./kernel/http.js";
import { readAllPages } from "./paging.js";

/**
 * The answers of the local reads, registered by the application ({@link registerLocalRead}): what they read lives
 * on the caller's machine (the listener's records, the account's folder), which this layer knows nothing about.
 *
 * @type {Map<string, (a: object, api: object) => any>}
 */
const LOCAL_HANDLERS = new Map();

/**
 * Give a local read (an entry whose `host` is "local") its answer.
 *
 * @param {string} name - a key of {@link READS} whose `host` is "local"
 * @param {(a: object, api: object) => any} handler - the arguments and the session; returns (or resolves to) the answer
 * @throws {Error} for a name that is not a local read
 */
export function registerLocalRead(name, handler) {
    if (READS[name]?.host !== "local") throw new Error(`"${name}" is not a local read`);
    if (typeof handler !== "function") throw new Error(`the handler for "${name}" must be a function`);
    LOCAL_HANDLERS.set(name, handler);
}

/**
 * The `local` of a local read entry: the registered handler, called when the read is made.
 *
 * @param {string} name
 * @returns {(a: object, api: object) => any}
 */
function localRead(name) {
    return (a, api) => {
        const handler = LOCAL_HANDLERS.get(name);
        if (!handler)
            throw new CallUsageError(`"${name}" is a local read and this application registered no answer for it`);
        return handler(a, api);
    };
}

/** The avatar size asked of profile endpoints. */
const AVATAR_SIZE = 160;

/** The largest signed 64-bit id, past every real message id: a "page back from" read then starts at the newest. */
const NEWEST_PAGE_ID = String(2n ** 63n - 1n);

/**
 * @typedef {object} ReadDef
 * @property {string} host - service-map key, or "auth"
 * @property {string} path
 * @property {number|null} cmd - Zalo's command id (documentation; it is not sent)
 * @property {"get"|"post"|"query"} [method="get"] - "query": a GET whose body is the plain query, unencrypted
 * @property {"session"|"plain"} [reply="session"] - "plain": the reply is `{error_code, data}` with `data` unencrypted
 * @property {number[]} [okCodes] - error codes besides 0 that are an answer, not a failure
 * @property {string} what - one line for a person
 * @property {Array<{name: string, type: string, required?: boolean, desc: string}>} args
 * @property {(a: object, ctx: object) => (object|null)} [body] - what is encrypted into `params`; absent: no `params`
 * @property {(a: object) => Record<string,string>} [headers]
 * @property {(a: object) => Record<string,string>} [extraQuery]
 * @property {(a: object, api: object) => any} [local] - a read answered here, with no request of its own: what the
 *   listener recorded on this machine (`voice-transcript`), or an answer composed from several reads (`account-status`,
 *   which makes its own calls). `host` and `path` are "local" and "-"; the application registers the answer
 *   ({@link registerLocalRead})
 * @property {boolean} [swapHosts] - an HTTP 4xx/5xx is asked again of the service map's next host, as Zalo does
 * @property {string[]} [bigIdKeys] - ids of the reply read as text (./kernel/json-ids.js)
 * @property {(data: any) => any} [transform] - the reply as this read answers it
 * @property {boolean} verified - whether a live account has answered it
 */

/** The ids of a gallery item, some past 2^53, read as text. */
const GALLERY_ID_KEYS = ["id", "global_msg_id", "client_msg_id", "owner_id", "group_id", "last_id"];

/** What a gallery lists, by Zalo's name (`media`: photos and videos). */
const GALLERY_KINDS = Object.freeze({ media: "media", photo: "media", video: "media", file: "file", link: "link" });

/** The kind of a gallery read. @throws {CallUsageError} for another word */
function galleryKind(v) {
    const kind = GALLERY_KINDS[String(v ?? "media").toLowerCase()];
    if (!kind) throw new CallUsageError(`"${v}" is not one of: media, file, link`);
    return kind;
}

/**
 * One item of a gallery (`group-media`, `mydocs-media` and their `-recent` reads), its fields named as a message's.
 *
 * @param {object} it - Zalo's item
 * @returns {{mediaId: string|null, msgId: string|null, cliMsgId: string|null, senderId: string|null,
 *   kind: "photo"|"video"|"file"|"link", name: string|null, url: string|null, thumbUrl: string|null,
 *   fileSize: number|null, ext: string|null, width: number|null, height: number|null, duration: number|null,
 *   timestamp: number|null}} `senderId` is null for one of the account's own in My Documents; `duration` as Zalo sent it
 */
export function galleryItem(it) {
    const id = (v) => (v === undefined || v === null || v === "" || String(v) === "0" ? null : String(v));
    const n = (...vs) => vs.map(Number).find((v) => v > 0) ?? null;
    const kind = it?.type === "media" ? (Number(it.sub_type) === 2 ? "video" : "photo") : (it?.type ?? null);
    return {
        mediaId: id(it?.id),
        msgId: id(it?.global_msg_id),
        cliMsgId: id(it?.client_msg_id),
        senderId: id(it?.owner_id),
        kind,
        name: it?.file_name || it?.title || null,
        url: it?.src_url || null,
        thumbUrl: it?.thumb_url || it?.previewThumb || null,
        fileSize: n(it?.file_size),
        ext: it?.fileExt || null,
        width: n(it?.width, it?.tWidth),
        height: n(it?.height, it?.tHeight),
        duration: n(it?.duration),
        timestamp: n(it?.created_time),
    };
}

const itemsOf = (data) => (Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []);

/** One page of a gallery. */
const galleryPage = (data) => ({
    items: itemsOf(data).map(galleryItem),
    hasMore: moreFlag(data?.has_more),
    lastId: data?.last_id === undefined || data?.last_id === null ? null : String(data.last_id),
});

const GALLERY_PAGE_ARGS = [
    arg("kind", "string", "media (photos and videos; the default), file or link"),
    arg("limit", "number", "items per page (default 50)"),
    arg("lastId", "string", "the page after this one: `lastId` of the page before (leave out for every page)"),
];

/** The body of a gallery page. */
const galleryBody = (a) => ({
    media_type: galleryKind(a.kind),
    limit: num(a.limit, 50),
    ...(a.lastId && { last_id: String(a.lastId) }),
});

/** @type {Record<string, ReadDef>} */
export const READS = {
    // ── session and login (S1) ──────────────────────────────────────────────
    // ── what the listener recorded (nothing is sent) ───────────────────────
    "voice-transcript": {
        host: "local",
        path: "-",
        cmd: null,
        what: "The text of a voice message Zalo transcribed (ask with `write run voice-to-text`); the listener records it when it arrives",
        args: [arg("reqId", "string", "the request id `voice-to-text` returned (leave out for the recent ones)")],
        local: localRead("voice-transcript"),
        verified: true,
    },
    // The application finds the message, refuses what may not go, and asks Zalo (./translate.js).
    translate: {
        host: "local",
        path: "-",
        cmd: null,
        what: "Zalo's translation of one cached message: its text goes to Zalo and the translation comes back, stored nowhere (only where `account-status` says `translate.enabled` true)",
        args: [
            arg("msgId", "string", "the message", true),
            arg("to", "string", "vi, en, zh-hans or ko (default: vi, or en for a Vietnamese text)"),
            arg("from", "string", "the language it is in, when it cannot be told: vi, en, zh-hans, zh-hant or ko"),
        ],
        local: localRead("translate"),
        verified: false,
    },
    "account-status": {
        host: "local",
        path: "-",
        cmd: null,
        what: "The account's plans in one answer: the zBusiness package and its limits, the zCloud plan, usage, limits and subscription expiry (composed from several reads; `zalo-agent account status` prints the same)",
        args: [],
        local: localRead("account-status"),
        verified: true,
    },
    "check-update": {
        host: "auth",
        path: "/api/login/chkUpdate",
        cmd: 11160,
        method: "query",
        reply: "plain",
        okCodes: [1001],
        what: "Whether Zalo has update information for the client version this one announces (1001: none)",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei, type: ctx.API_TYPE, client_version: ctx.API_VERSION }),
        verified: true,
    },
    "server-settings": {
        host: "auth",
        path: "/api/login/setting",
        cmd: 11329,
        reply: "plain",
        what: "The server-side client settings Zalo reads at startup (seasonal effects and the like)",
        args: [],
        verified: true,
    },

    // ── conversations and read state (S2) ──────────────────────────────────
    "last-messages": {
        host: "conversation",
        path: "/api/preloadconvers/get-last-msgs",
        cmd: 10053,
        what: "The last message of conversations, for a preview (thread id to local message id, as the client asks)",
        args: [arg("items", "json", "object or array naming the conversations and their local message ids", true)],
        body: (a, ctx) => ({ threadIdLocalMsgId: JSON.stringify(a.items), imei: ctx.imei }),
        verified: true,
    },
    "last-seen": {
        host: "chat",
        path: "/api/preloadconvers/get-last-seen",
        cmd: 12009,
        what: "How far this account has read the given group and one-to-one conversations, on any of its devices",
        args: [
            arg("group", "json", "group conversations (array)"),
            arg("oneone", "json", "one-to-one conversations (array)"),
        ],
        body: (a) => ({ param: JSON.stringify({ group: list(a.group), oneone: list(a.oneone) }) }),
        verified: true,
    },
    "offline-check": {
        host: "conversation",
        path: "/api/conv/cm/grOfl",
        cmd: 12300,
        what: "Which conversations have messages waiting offline (Zalo's startup probe; `{}`, `0`, `0` ask for all)",
        args: [
            arg("queueInfo", "json", "queue info as the client sends it", true),
            arg("lastActId", "string", "last action id"),
            arg("lastMsgId", "string", "last message id"),
        ],
        body: (a) => ({ queueInfo: a.queueInfo, lastActId: a.lastActId ?? "", lastMsgId: a.lastMsgId ?? "" }),
        verified: true,
    },
    "last-seen-react": {
        host: "reaction",
        path: "/api/react/gLastSn",
        cmd: 12450,
        what: "Where the other side has seen reactions up to",
        args: [arg("group", "json", "group conversations (array)"), arg("oneone", "json", "one-to-one (array)")],
        body: (a) => ({ group: list(a.group), oneone: list(a.oneone) }),
        verified: true,
    },
    "message-status": {
        host: "chat",
        path: "/api/message/getStatusMsg",
        cmd: 12016,
        method: "post",
        what: "Delivery and seen status of one-to-one conversations' messages",
        args: [arg("data", "json", "array of `{tId}`: the conversations (user ids) to ask about", true)],
        body: (a) => ({ param: JSON.stringify({ data: a.data }) }),
        verified: true,
    },
    "group-message-status": {
        host: "group",
        path: "/api/group/getStatusMsg",
        cmd: 12017,
        method: "post",
        what: "Delivery and seen status of group messages",
        args: [
            arg(
                "data",
                "json",
                "array of `{tId, ids}`: the group id without its `g`, and the members' user ids (needed)",
                true,
            ),
        ],
        body: (a) => ({ param: JSON.stringify({ data: a.data }) }),
        verified: true,
    },
    "important-messages": {
        host: "chat",
        path: "/api/message/fetchImportant",
        cmd: 12114,
        what: "A conversation's important messages (urgent, mentions): every page unless newestId or lastId picks one (50 a request)",
        args: [
            arg("uid", "string", "conversation id", true),
            arg("newestId", "string", "the newest id the client holds: answers what is newer than it"),
            arg("lastId", "string", "page back from this id (default: past every id, the newest page)"),
        ],
        body: (a) => {
            const b = { limit: 50, uid: String(a.uid) };
            if (a.newestId !== undefined && a.newestId !== null) b.newestId = a.newestId;
            else b.lastId = a.lastId ?? NEWEST_PAGE_ID;
            return b;
        },
        verified: true,
    },
    "recent-searches": {
        host: "recent_search",
        path: "/api/recentsearch/list",
        cmd: 12125,
        what: "The search history the account keeps on Zalo's side",
        args: [arg("version", "number", "the history version the client holds (0 for all)")],
        body: (a, ctx) => ({ version: num(a.version, 0), imei: ctx.imei }),
        verified: true,
    },

    // ── friends (S7 reads) ─────────────────────────────────────────────────
    blocklist: {
        host: "friend",
        path: "/api/friend/blocklistv2",
        cmd: 11429,
        what: "The accounts this one has blocked: every page unless page or count picks one",
        args: [arg("page", "number", "only this page, from 1"), arg("count", "number", "per page (50)")],
        body: (a) => ({ page: num(a.page, 1), count: num(a.count, 50), avatar: 75 }),
        verified: true,
    },
    "contact-tab-last-read": {
        host: "friend",
        path: "/api/friend/last-read-contact-tab",
        cmd: 12230,
        what: "When the contact tab was last read",
        args: [],
        verified: true,
    },
    "mini-profiles": {
        host: "profile",
        path: "/api/social/friend/getminiprofiles",
        cmd: 12134,
        method: "post",
        what: "Short profiles of accounts (name, avatar), including ones that are no longer valid",
        args: [arg("ids", "json", "user ids (array)", true)],
        body: (a) => ({ friend_ids: list(a.ids).map(String), avatar_size: AVATAR_SIZE, incInvalid: 1, srcReq: -1 }),
        verified: true,
    },
    "friend-verify": {
        host: "profile",
        path: "/api/social/friend/verify",
        cmd: 11138,
        method: "post",
        what: "Which of the friend profiles the client holds are out of date",
        args: [
            arg("versions", "json", "array of `userId_version` strings, the profile versions the client holds", true),
            arg("phonebookVersion", "number", "phonebook version held"),
        ],
        body: (a, ctx) => ({
            phonebook_version: num(a.phonebookVersion, 0),
            friend_pversion_map: list(a.versions).map(String),
            avatar_size: AVATAR_SIZE,
            language: ctx.language || "vi",
            imei: ctx.imei,
        }),
        verified: true,
    },
    phonebook: {
        host: "profile",
        path: "/api/social/friend/phonebook/v2",
        cmd: 12428,
        what: "The phonebook contacts Zalo matched, newer than a version",
        args: [arg("phonebookVersion", "number", "phonebook version held (0 for all)")],
        body: (a) => ({ phonebook_version: num(a.phonebookVersion, 0) }),
        verified: true,
    },
    "friend-context": {
        host: "friend",
        path: "/api/friend/context/multiget",
        cmd: 11442,
        method: "post",
        what: "Extra context the client shows for friends (how they were found, mutual details)",
        args: [arg("ids", "json", "user ids (array)", true)],
        body: (a, ctx) => ({ fids: list(a.ids).map(String), imei: ctx.imei }),
        verified: true,
    },

    // ── profile and groups (S7 reads) ──────────────────────────────────────
    "profile-extra": {
        host: "profile",
        path: "/api/social/profile/extra",
        cmd: 11864,
        what: "The extra profile fields the client shows for an account",
        args: [arg("id", "string", "user id", true)],
        body: (a, ctx) => ({ profile_id: String(a.id), imei: ctx.imei }),
        verified: true,
    },
    "profile-rank": {
        host: "profile",
        path: "/api/social/profile/getrank",
        cmd: 12012,
        what: "An account's rank and badges",
        args: [arg("id", "string", "user id", true)],
        body: (a, ctx) => ({ profile_id: String(a.id), imei: ctx.imei }),
        verified: true,
    },
    "oa-convert-ids": {
        host: "profile",
        path: "/api/social/oa/convertid",
        cmd: 11863,
        what: "Turn Official Account ids into the ids the profile service uses for them (Zalo asks before opening an OA from a link)",
        args: [arg("oaIds", "json", "OA ids without the `OA` prefix (array)", true)],
        body: (a) => ({ oa_ids: list(a.oaIds).map(String) }),
        // Answered `{}` for an id that is not an OA (2026-10-28); the shape of a real OA's answer has not been seen.
        verified: true,
    },
    aliases: {
        host: "alias",
        path: "/api/alias/list/v2",
        cmd: 12205,
        what: "The nicknames set for friends (the v2 list): every page unless page or count picks one",
        args: [arg("page", "number", "only this page, from 1"), arg("count", "number", "per page (20)")],
        body: (a, ctx) => ({ page: num(a.page, 1), count: num(a.count, 20), src: -1, imei: ctx.imei }),
        verified: true,
    },
    "noise-ids": {
        host: "profile",
        path: "/api/gid/encrypt",
        cmd: 12053,
        what: "The noised form of ids (the sync stream's opaque conversation ids)",
        args: [arg("ids", "json", "ids (array)", true)],
        body: (a) => ({ noiseUids: list(a.ids).map(String) }),
        verified: true,
    },
    "noised-uids": {
        host: "profile",
        path: "/api/znoise",
        cmd: 12390,
        what: "The noised ids of friends and groups",
        args: [arg("friends", "json", "friend ids (array)"), arg("groups", "json", "group ids (array)")],
        body: (a) => ({ fids: list(a.friends).map(String), gids: list(a.groups).map(String) }),
        verified: true,
    },
    "group-quota-community": {
        host: "group",
        path: "/api/group/quota/community",
        cmd: 12181,
        what: "How many communities an account may create or join, and how many it has",
        args: [arg("groupId", "string", "group id, when asking about one")],
        body: (a, ctx) => ({ language: ctx.language || "vi", grId: a.groupId ?? null }),
        verified: true,
    },
    "group-quota-members": {
        host: "group",
        path: "/api/group/quota/members-comm",
        cmd: 12182,
        what: "Whether a user may be added to a community (its member quota)",
        args: [arg("groupId", "string", "group id", true), arg("userId", "string", "user id", true)],
        body: (a, ctx) => ({ language: ctx.language || "vi", grId: String(a.groupId), uid: String(a.userId) }),
        verified: true,
    },
    "group-user-context": {
        host: "group",
        path: "/api/group/userctx/multiget",
        cmd: 12607,
        method: "post",
        what: "What the account is in each group (role, restrictions)",
        args: [arg("groupIds", "json", "group ids (array)", true)],
        body: (a, ctx) => ({ grids: list(a.groupIds).map(String), imei: ctx.imei }),
        verified: true,
    },

    // ── the galleries kept at Zalo: a group's, and My Documents' ───────────
    "group-media": {
        host: "media_store",
        path: "/api/mediastore/list",
        swapHosts: true,
        cmd: 11841,
        what: "A group's gallery at Zalo, newest first: its photos and videos, files or links, also from before this login (a group whose gallery Zalo does not keep answers none)",
        args: [arg("groupId", "string", "group id", true), ...GALLERY_PAGE_ARGS],
        body: (a, ctx) => ({ ...galleryBody(a), group_id: String(a.groupId).replace(/^g/, ""), imei: ctx.imei }),
        bigIdKeys: GALLERY_ID_KEYS,
        transform: galleryPage,
        verified: false,
    },
    "group-media-recent": {
        host: "media_store",
        path: "/api/mediastore/preview",
        swapHosts: true,
        cmd: 11843,
        method: "post",
        what: "The newest items of a group's gallery in one answer, photos, videos, files and links together",
        args: [arg("groupId", "string", "group id", true), arg("limit", "number", "how many (default 50)")],
        // The sealed params travel in the query of a POST with no body, as Zalo sends them.
        extraQuery: (a, ctx) => ({
            params: sealParams(ctx, {
                limit: num(a.limit, 50),
                group_id: String(a.groupId).replace(/^g/, ""),
                imei: ctx.imei,
            }),
        }),
        bigIdKeys: GALLERY_ID_KEYS,
        transform: (data) => ({ items: itemsOf(data).map(galleryItem) }),
        verified: false,
    },
    "mydocs-media": {
        host: "media_store_send2me",
        path: "/api/media/oneone/list",
        swapHosts: true,
        cmd: 12220,
        what: "The gallery of My Documents at Zalo, newest first: its photos and videos, files or links",
        args: GALLERY_PAGE_ARGS,
        body: galleryBody,
        bigIdKeys: GALLERY_ID_KEYS,
        transform: galleryPage,
        verified: false,
    },
    "mydocs-media-recent": {
        host: "media_store_send2me",
        path: "/api/media/oneone/preview",
        swapHosts: true,
        cmd: 12221,
        method: "post",
        what: "The newest items of My Documents' gallery in one answer, photos, videos, files and links together",
        args: [arg("limit", "number", "how many (default 50)")],
        extraQuery: (a, ctx) => ({ params: sealParams(ctx, { limit: num(a.limit, 50) }) }),
        bigIdKeys: GALLERY_ID_KEYS,
        transform: (data) => ({ items: itemsOf(data).map(galleryItem) }),
        verified: false,
    },

    // ── stickers and GIFs (S4 reads) ───────────────────────────────────────
    "sticker-categories": {
        host: "sticker",
        path: "/api/message/sticker/category/list/v2",
        cmd: 12020,
        what: "The sticker packs the account can use: `dataUrl` is a file with the full list, `data` the list to use when that file cannot be read, `exCateIds` the packs to leave out (one pack's stickers: `sticker-category`)",
        args: [],
        body: () => "",
        verified: false,
    },
    "sticker-category": {
        host: "sticker",
        path: "/api/message/sticker/category/detail",
        cmd: 11156,
        what: "One sticker pack and its stickers",
        args: [arg("cid", "number", "pack id", true)],
        body: (a) => ({ cid: num(a.cid) }),
        verified: true,
    },
    "blocksharing-list": {
        host: "conversation",
        path: "/api/conv/blocksharing/getConvers",
        cmd: 12178,
        what: "The conversations that have block sharing on (who turned it on: `isActor` 1 is this account)",
        args: [],
        body: () => ({}),
        verified: true,
    },
    "sticker-personalized": {
        host: "sticker",
        path: "/api/message/sticker/personalized/list",
        cmd: 11745,
        what: "The account's sticker packs in its order (`sticker_cates`), with the list's `version`",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: true,
    },
    "sticker-keywords": {
        host: "sticker",
        path: "/api/message/sticker/suggest/keywords",
        cmd: 11740,
        what: "The keywords that suggest stickers while typing",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: true,
    },
    "sticker-tenor-map": {
        host: "sticker",
        path: "/api/message/sticker/tenor/mapping",
        cmd: 12015,
        what: "The map from Tenor GIFs to stickers",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: true,
    },
    "sticker-hello": {
        host: "sticker",
        path: "/api/message/sticker/suggestion",
        cmd: 11751,
        what: "The greeting stickers Zalo suggests",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: true,
    },
    "sticker-effects": {
        host: "sticker",
        path: "/api/message/effects",
        cmd: 11742,
        what: "The effect definitions of sticker effect ids",
        args: [arg("effectIds", "json", "effect ids (array of numbers)", true)],
        body: (a) => ({ effect_ids: list(a.effectIds).map(Number) }),
        verified: true,
    },
    "sticker-effect": {
        host: "sticker",
        path: "/api/message/effect/get",
        cmd: 11743,
        what: "One sticker effect by its id",
        args: [arg("id", "number", "effect id", true)],
        body: (a) => ({ id: num(a.id), size: 130 }),
        verified: false,
    },
    "sticker-ai": {
        host: "sticker",
        path: "/api/message/sticker/ai/list",
        cmd: 12190,
        what: "The AI stickers of the account",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: false,
    },
    "gif-categories": {
        host: "sticker",
        path: "/api/message/giphy/cates",
        cmd: 11294,
        what: "The GIF categories",
        args: [arg("offset", "number", "from (0)"), arg("limit", "number", "how many (10)")],
        body: (a) => ({ offset: num(a.offset, 0), limit: num(a.limit, 10) }),
        verified: true,
    },
    "gif-trending": {
        host: "sticker",
        path: "/api/message/giphy/trending",
        cmd: 11296,
        what: "The trending GIFs",
        args: [arg("offset", "number", "from (0)"), arg("limit", "number", "how many (10)")],
        body: (a, ctx) => ({ offset: num(a.offset, 0), limit: num(a.limit, 10), imei: ctx.imei }),
        verified: true,
    },
    "gif-search": {
        host: "sticker",
        path: "/api/message/giphy/search",
        cmd: 11297,
        what: "GIFs matching a keyword",
        args: [
            arg("keyword", "string", "what to search for", true),
            arg("offset", "number", "from (0)"),
            arg("limit", "number", "how many (10)"),
        ],
        body: (a) => ({ keyword: String(a.keyword), offset: num(a.offset, 0), limit: num(a.limit, 10) }),
        verified: true,
    },

    // ── boards (S6 reads) ──────────────────────────────────────────────────
    "pin-list": {
        host: "group_board",
        path: "/api/board/pin/list",
        cmd: 12001,
        what: "A group's pinned board items and the pin board's version (the version `unpin` and `unpin-many` need)",
        args: [
            arg("groupId", "string", "group id", true),
            arg("boardVersion", "number", "the version the client holds (0 for all)"),
        ],
        body: (a, ctx) => ({
            groupId: String(a.groupId).startsWith("g") ? String(a.groupId).slice(1) : String(a.groupId),
            boardVersion: num(a.boardVersion, 0),
            imei: ctx.imei,
        }),
        verified: true,
    },
    "banner-info": {
        host: "banner",
        path: "/api/banner/v1/info",
        cmd: 16181,
        what: "The banners Zalo shows at the top of the conversation list",
        args: [],
        body: (_a, ctx) => ({ imei: ctx.imei }),
        verified: true,
    },

    // ── status (S8 reads) ──────────────────────────────────────────────────
    "emoji-status-friends": {
        host: "emoji_stt",
        path: "/api/v1/emoji-status/friends",
        cmd: 16301,
        what: "The emoji statuses friends have set",
        args: [
            arg("version", "number", "the `version` of an earlier reply (0 for all)"),
            arg("maxEmojiStatusId", "number", "the `maxEmojiStatusId` of an earlier reply"),
            arg("fromUid", "string", "the `lastUid` of the page before"),
            arg("page", "number", "only this page, from 0"),
        ],
        body: (a) => ({
            version: a.version ?? 0,
            fromUid: a.fromUid ?? "",
            maxEmojiStatusId: a.maxEmojiStatusId ?? 0,
            page: a.page ?? 0,
        }),
        // An earlier request was answered by a live account; this one, with its paging fields, not yet.
        verified: false,
    },
    "emoji-status-config": {
        host: "emoji_stt",
        path: "/api/v1/emoji-status/resource-config",
        cmd: 16300,
        what: "The emoji status resources the client may offer",
        args: [arg("version", "number", "the resource version wanted (Zalo's settings name the current one)")],
        // With no version, the request a live account has answered.
        body: (a, ctx) => (a.version === undefined ? { imei: ctx.imei } : { version: a.version }),
        verified: true,
    },
};

/** Names of every read, sorted. */
export const READ_NAMES = Object.keys(READS).sort();

/** Raised for an unknown read name or a missing argument, before any request is made. */
export const ReadUsageError = CallUsageError;

/** Zalo's own error, from a plain reply. */
export const ReadError = CallError;

/**
 * Build the request for a read without sending it (what {@link callRead} sends; the tests read it).
 *
 * @param {object} api - logged-in session
 * @param {string} name - a key of {@link READS}
 * @param {object} [args]
 * @returns {ReturnType<typeof buildCall>}
 */
export function buildRead(api, name, args = {}) {
    const def = READS[name];
    if (!def) throw new ReadUsageError(`unknown read "${name}"; known: ${READ_NAMES.join(", ")}`);
    if (def.local)
        throw new ReadUsageError(`"${name}" is a local read: nothing is sent to Zalo, so there is no request to build`);
    return buildCall(api, def, name, args);
}

/**
 * Call a read and return the decoded reply.
 *
 * @param {object} api - logged-in session
 * @param {string} name - a key of {@link READS}
 * @param {object} [args]
 * @returns {Promise<any>} the reply's data
 * @throws {ReadUsageError} for an unknown name or a missing argument, before any request
 * @throws {Error} Zalo's own error (code in `.code`) when the reply is an error
 */
export async function callRead(api, name, args = {}) {
    const def = READS[name];
    if (def?.local) {
        for (const a of def.args) {
            if (a.required && (args[a.name] === undefined || args[a.name] === null || args[a.name] === "")) {
                throw new ReadUsageError(`"${name}" needs "${a.name}" (${a.desc})`);
            }
        }
        return def.local(args, api);
    }
    // The arguments are checked first, whichever way the request goes out.
    const req = buildRead(api, name, args);
    return def.swapHosts ? callEndpoint(api, def, args) : runCall(api, req);
}

/** Whether a page's "more" flag (a boolean or 0/1) says there is more. */
const moreFlag = (v) => v === true || Number(v) > 0;

/** A message id as a BigInt, or null. */
function msgIdOf(v) {
    try {
        return v === undefined || v === null || v === "" ? null : BigInt(String(v));
    } catch {
        return null;
    }
}

/** A whole gallery, page after page. @param {(extra: object) => Promise<{items: object[], hasMore: boolean, lastId: string|null}>} call */
async function walkGallery(call) {
    const r = await readAllPages({
        fetch: (_page, lastId) => call({ limit: 50, lastId }),
        items: (reply) => reply?.items ?? [],
        more: (reply) => Boolean(reply?.hasMore),
        next: (reply) => reply?.lastId,
        key: (it) => it.mediaId ?? it.msgId ?? JSON.stringify(it),
    });
    return { data: { items: r.items, hasMore: !r.complete, lastId: r.last?.lastId ?? null }, paging: r };
}

/**
 * The reads that come in pages, and how to read every page of one (src/zalo/paging.js) when the caller asked for
 * no page: `asked` names the arguments that choose a page (any of them given = that one page, as before); `walk`
 * reads them all with `call` (one request with extra arguments) and returns the first page's reply with every
 * page's items in it and its "more" flag cleared. The GIF feeds (`gif-trending`, `gif-search`) are discovery feeds
 * with no end and `gif-categories` a short list whose reply has not been seen paged, so they stay one page.
 *
 * @type {Record<string, {asked: string[], walk: (call: (extra: object) => Promise<any>) => Promise<{data: any,
 *   paging: object}>}>}
 */
export const READ_PAGERS = {
    // The two galleries: on from the `lastId` of the page before while Zalo says there is more.
    "group-media": { asked: ["lastId", "limit"], walk: walkGallery },
    "mydocs-media": { asked: ["lastId", "limit"], walk: walkGallery },
    // The blocked-friend list: page after page while `has_more`, 50 a page.
    blocklist: {
        asked: ["page", "count"],
        walk: async (call) => {
            const r = await readAllPages({
                fetch: (page) => call({ page, count: 50 }),
                items: (reply) => (Array.isArray(reply?.profiles) ? reply.profiles : []),
                more: (reply) => moreFlag(reply?.has_more),
                key: (pr) => pr?.userId ?? pr?.id ?? JSON.stringify(pr),
            });
            return {
                data: r.first ? { ...r.first, profiles: r.items, has_more: r.complete ? 0 : 1 } : null,
                paging: r,
            };
        },
    },
    // The alias list: on while `hasMore` when the reply has it, else while a page is full; 212 past page 1 is
    // the end of the list.
    aliases: {
        asked: ["page", "count"],
        walk: async (call) => {
            const count = 20;
            const r = await readAllPages({
                fetch: async (page) => {
                    try {
                        return await call({ page, count });
                    } catch (e) {
                        if (page > 1 && errorCodeOf(e) === 212) return { items: [] };
                        throw e;
                    }
                },
                items: (reply) => (Array.isArray(reply?.items) ? reply.items : []),
                more: (reply, got) =>
                    reply && Object.hasOwn(reply, "hasMore") ? moreFlag(reply.hasMore) : got.length >= count,
                key: (it) => it?.userId ?? JSON.stringify(it),
            });
            const data = r.first ? { ...r.first, items: r.items } : null;
            if (data && Object.hasOwn(data, "hasMore")) data.hasMore = !r.complete;
            return { data, paging: r };
        },
    },
    // On while `loadMore`, each page after the first naming the last person of the page before. A page that adds to the
    // list (type 4) keeps the version asked with; any other kind says the version to go on with.
    "emoji-status-friends": {
        asked: ["page", "fromUid", "version", "maxEmojiStatusId"],
        walk: async (call) => {
            const PAGING = 4;
            const r = await readAllPages({
                fetch: (page, held) => call({ ...held, page }),
                items: (reply) => (Array.isArray(reply?.emojiStatuses) ? reply.emojiStatuses : []),
                more: (reply) => moreFlag(reply?.loadMore),
                next: (reply, _got, held) => ({
                    ...(Number(reply.type) === PAGING
                        ? held
                        : { version: reply.version, maxEmojiStatusId: reply.maxEmojiStatusId }),
                    fromUid: String(reply.lastUid ?? ""),
                }),
                firstPage: 0,
                firstCursor: { version: 0, maxEmojiStatusId: 0, fromUid: "" },
            });
            const data = r.first ? { ...r.first, emojiStatuses: r.items, loadMore: !r.complete } : null;
            return { data, paging: r };
        },
    },
    // Paged back from the newest: each later page asked from the oldest id of the page before, until a page is
    // empty, says there is no more, or the oldest id stops moving back.
    "important-messages": {
        asked: ["newestId", "lastId"],
        walk: async (call) => {
            const listOf = (reply) =>
                Array.isArray(reply)
                    ? reply
                    : Array.isArray(reply?.messages)
                      ? reply.messages
                      : Array.isArray(reply?.msgs)
                        ? reply.msgs
                        : [];
            const r = await readAllPages({
                fetch: (_page, lastId) => call({ lastId }),
                items: listOf,
                more: (reply, got) =>
                    reply && !Array.isArray(reply) && Object.hasOwn(reply, "hasMore")
                        ? moreFlag(reply.hasMore)
                        : got.length >= 50,
                next: (_reply, got) => {
                    const ids = got.map((m) => msgIdOf(m?.msgId ?? m?.globalMsgId)).filter((v) => v !== null);
                    if (!ids.length) return null;
                    return ids.reduce((a, b) => (b < a ? b : a)).toString();
                },
                key: (m) => m?.msgId ?? JSON.stringify(m),
                firstCursor: NEWEST_PAGE_ID,
            });
            // A page asked from an id may hold that id again: each message once.
            const seen = new Set();
            const items = r.items.filter((m) => {
                const k = String(m?.msgId ?? JSON.stringify(m));
                if (seen.has(k)) return false;
                seen.add(k);
                return true;
            });
            let data = r.first;
            if (Array.isArray(data)) data = items;
            else if (data) {
                const key = Array.isArray(data.messages) ? "messages" : Array.isArray(data.msgs) ? "msgs" : null;
                data = key ? { ...data, [key]: items } : data;
                if (key && Object.hasOwn(data, "hasMore")) data.hasMore = !r.complete;
            }
            return { data, paging: r };
        },
    },
};

/**
 * Call a read; one that comes in pages ({@link READ_PAGERS}) is read to its end when `args` chooses no page.
 *
 * @param {object} api - logged-in session
 * @param {string} name - a key of {@link READS}
 * @param {object} [args]
 * @returns {Promise<{data: any, paging: {pages: number, complete: boolean, stoppedBy: string, note: string|null}|null}>}
 *   `paging` is null for a read that came in one request
 * @throws {ReadUsageError} for an unknown name or a missing argument, before any request
 * @throws {Error} Zalo's own error (code in `.code`); 221 (too many requests) after the first page is not thrown but
 *   ends the walk with a note
 */
export async function callReadAll(api, name, args = {}) {
    const pager = READ_PAGERS[name];
    const chose = pager?.asked.some((k) => args[k] !== undefined && args[k] !== null && args[k] !== "");
    if (!pager || chose) return { data: await callRead(api, name, args), paging: null };
    const { data, paging } = await pager.walk((extra) => callRead(api, name, { ...args, ...extra }));
    return {
        data,
        paging: { pages: paging.pages, complete: paging.complete, stoppedBy: paging.stoppedBy, note: paging.note },
    };
}

/**
 * The reads, for a person or an agent to choose from.
 *
 * @returns {Array<{name: string, what: string, host: string, path: string, verified: boolean,
 *   args: Array<{name: string, type: string, required: boolean, desc: string}>}>}
 */
export function describeReads() {
    return READ_NAMES.map((name) => {
        const d = READS[name];
        return {
            name,
            what: d.what,
            host: d.host,
            path: d.path,
            verified: d.verified,
            args: d.args.map((a) => ({ name: a.name, type: a.type, required: !!a.required, desc: a.desc })),
        };
    });
}
