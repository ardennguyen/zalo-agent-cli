/**
 * The ids a phone's copy of a message names people by. The phone does not send user ids but 32 characters that stand for
 * them: for the sender, for each person a message tags, for the author of a quoted message, for the person a contact
 * card is about. Zalo tells whose they are (src/zalo/custom/gid.js). The stored record keeps them as they came; the
 * table `opaque_ids` (./db.js) holds whose they are, and `parseRawData` puts the user id in their place at each read,
 * so a row stored before its ids were known is right as soon as they are.
 */

import { createHash } from "node:crypto";

/** Such an id, whole. */
export const OPAQUE_ID = /^[0-9A-V]{32}$/;

/** What the ids of tags without one begin with ({@link withTagIds}). Zalo is never asked for these: they are not its ids. */
const BY_NAME = "NAMEDTAG";

/**
 * Whether an id stands for "whoever has this name in this group": made here, for a tag that came without an id.
 *
 * @param {unknown} id
 * @returns {boolean}
 */
export const isNameId = (id) => typeof id === "string" && id.startsWith(BY_NAME) && OPAQUE_ID.test(id);

/** The id of a name in one message of a group: each message is matched on its own, for a name may pass to another. */
const nameId = (threadId, name, msgId) =>
    BY_NAME +
    [...createHash("sha256").update(`${threadId}\0${name}\0${msgId}`).digest().subarray(0, 24)]
        .map((b) => (b & 31).toString(32).toUpperCase())
        .join("");

/** The words of a record its tags are ranges of. */
const wordsOf = (raw) => (typeof raw?.content === "string" ? raw.content : raw?.attachments?.[0]?.title);

/** The name a tag shows, without its "@"; null when the range holds none. */
function tagName(words, m) {
    const tag = typeof words === "string" ? words.slice(Number(m?.pos), Number(m?.pos) + Number(m?.len)) : "";
    return tag.startsWith("@") && tag.length > 1 ? tag.slice(1) : null;
}

/**
 * A phone's record whose tags all have an id. A tag may come without one: then it takes the phone's other id of the
 * person where there is one, `-1` when it names everybody, and else an id made of the message and the name it shows, which
 * the members of the group are searched for (./sync-v2/deferred-names.js). One that shows no name stays as it came.
 *
 * @param {object|null} raw
 * @param {string} threadId
 * @param {string} msgId
 * @returns {object|null} the record itself when it has no such tag
 */
export function withTagIds(raw, threadId, msgId) {
    const empty = (m) => m && typeof m === "object" && ["", "0"].includes(String(m.uid ?? ""));
    if (raw?.src !== "sync-v2" || !Array.isArray(raw.mentions) || !raw.mentions.some(empty)) return raw;
    const words = wordsOf(raw);
    const idFor = (m) => {
        if (Number(m.type) === 1) return "-1";
        if (OPAQUE_ID.test(String(m.gUid ?? ""))) return m.gUid;
        const name = tagName(words, m);
        return name ? nameId(threadId, name, msgId) : m.uid;
    };
    return { ...raw, mentions: raw.mentions.map((m) => (empty(m) ? { ...m, uid: idFor(m) } : m)) };
}

/**
 * The opaque ids of a record with what is needed to find each by its name.
 *
 * @param {object} raw
 * @param {string} threadId
 * @param {number} [sentAt] - when the message was sent, epoch ms
 * @returns {{id: string, threadId: string, name: string|undefined, sentAt: number|undefined}[]}
 */
export function namedIdsIn(raw, threadId, sentAt) {
    const names = new Map();
    for (const m of Array.isArray(raw.mentions) ? raw.mentions : []) {
        const name = tagName(wordsOf(raw), m);
        if (name) names.set(m.uid, name);
    }
    return opaqueIdsIn(raw).map((id) => ({ id, threadId, name: names.get(id), sentAt }));
}

/**
 * The opaque ids a record names people by, in the places a reader shows: tags, the quoted author, a contact card.
 *
 * @param {{mentions?: object[], quote?: object, attachments?: object[]}} o
 * @returns {string[]}
 */
export function opaqueIdsIn({ mentions, quote, attachments }) {
    const ids = [
        ...(Array.isArray(mentions) ? mentions : []).map((m) => m?.uid),
        quote?.ownerId,
        Array.isArray(attachments) ? attachments[0]?.params : null,
    ];
    return ids.filter((id) => typeof id === "string" && OPAQUE_ID.test(id));
}

const wanted = new Set();
/** Each is asked for once per process. */
const noted = new Set();
let sink = null;

/**
 * A reader met an id nobody knows yet: whoever listens ({@link onWantedIds}) finds out whose it is.
 *
 * @param {unknown} id - anything else than an opaque id is ignored
 */
export function wantId(id) {
    if (typeof id !== "string" || !OPAQUE_ID.test(id) || noted.has(id) || noted.size >= 50_000) return;
    noted.add(id);
    // One made of a name is in the table since its message was stored; what is left is to look for it.
    if (!isNameId(id)) wanted.add(id);
    sink?.();
}

/** The ids noted since the last call. */
export function takeWantedIds() {
    const ids = [...wanted];
    wanted.clear();
    return ids;
}

/** Say that there are ids to find out, noted elsewhere (the table). */
export const wantStoredIds = () => sink?.();

/** @param {(() => void)|null} fn - called when there is something to find out */
export function onWantedIds(fn) {
    sink = fn;
}

/** A record made by a device of this account itself: it carries user ids. */
const OWN_SOURCES = new Set(["listen", "offline", "history", "group-cloud"]);
/** Where a live message's own content names the addresses its attachment has: the first of each that it has counts. */
const CONTENT_ADDRESSES = { url: ["href", "oriUrl", "normalUrl"], thumbUrl: ["thumb", "thumbUrl"], hdUrl: ["hdUrl"] };
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/**
 * The record of a message that was stored live, when the phone's copy of it comes. The live one says more (user ids,
 * the urgency, what a receipt echoes, whether it counts as unread) and stays; the copy adds what it alone has, and its
 * addresses of the files, which may be newer, in both places a live one names them. A live message that came without its
 * text is replaced.
 *
 * @param {object|null} live - the stored record
 * @param {object} copy - the phone's
 * @returns {object}
 */
export function underLive(live, copy) {
    if (!live || !OWN_SOURCES.has(live.src) || live.undecryptable === true) return copy;
    const [mine, theirs] = [live.attachments, copy.attachments];
    const { content } = live;
    const renewed = {};
    if (content && typeof content === "object" && theirs?.[0] && theirs[0].kind === mine?.[0]?.kind)
        for (const [k, names] of Object.entries(CONTENT_ADDRESSES)) {
            const name = names.find((n) => content[n]);
            if (name && theirs[0][k]) renewed[name] = theirs[0][k];
        }
    const attachments =
        Array.isArray(mine) && Array.isArray(theirs)
            ? mine.map((a, i) => {
                  const b = theirs[i]?.kind === a?.kind ? given(theirs[i]) : {};
                  const urls = ["url", "thumbUrl", "hdUrl"].filter((k) => b[k]).map((k) => [k, b[k]]);
                  return { ...b, ...given(a ?? {}), ...Object.fromEntries(urls) };
              })
            : (mine ?? theirs);
    return {
        ...given(copy),
        ...given(live),
        ...(Object.keys(renewed).length > 0 && { content: { ...content, ...renewed } }),
        ...(attachments && { attachments }),
    };
}

/**
 * Whose the opaque ids of one record are, told by another record of the same message that has the user ids.
 *
 * @param {object|null} a
 * @param {object|null} b
 * @returns {Array<[string, string]>} opaque id, user id
 */
export function idPairs(a, b) {
    const pairs = [[a?.quote?.ownerId, b?.quote?.ownerId]];
    const tags = (r) => (Array.isArray(r?.mentions) ? r.mentions : []);
    for (const m of tags(a)) {
        const same = tags(b).filter((n) => Number(n?.pos) === Number(m?.pos) && Number(n?.len) === Number(m?.len));
        if (same.length === 1) pairs.push([m?.uid, same[0].uid]);
    }
    return (
        pairs
            .map(([x, y]) => [String(x ?? ""), String(y ?? "")])
            .map(([x, y]) => (OPAQUE_ID.test(x) ? [x, y] : [y, x]))
            // Whom one tag names says nothing of others of that name.
            .filter(([opaque, uid]) => OPAQUE_ID.test(opaque) && !isNameId(opaque) && /^[1-9]\d*$/.test(uid))
    );
}
