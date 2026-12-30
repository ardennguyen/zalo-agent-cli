/**
 * How a sticker moves, as Zalo's record of it says: two frames or more side by side in one picture, or a picture that
 * moves by itself. What was read is kept, for it is the same for every account and does not change; a message or a list
 * says it from there and never asks Zalo.
 */

/** Zalo's number for a WebP sticker (`ext`), whose picture moves by itself. */
const EXT_WEBP = 2;
/** How long a frame is shown when the record does not say. */
const FRAME_MS = 250;
const KEPT = 5000;
/** stickerId -> its motion, null for one that stays still. */
const known = new Map();

/**
 * @typedef {{url: string, frames: number, frameMs: number, animated: boolean}} StickerMotion `animated`: the picture
 *   moves by itself, `frames` then says nothing and `frameMs` is one round
 */

/**
 * @param {object|null|undefined} record - Zalo's record of a sticker
 * @returns {StickerMotion|null|undefined} null: it stays still; undefined: the record does not say
 */
export function motionOf(record) {
    if (!record || (record.totalFrames ?? record.ext ?? record.stickerSpriteUrl ?? null) === null) return undefined;
    const frames = Number(record.totalFrames) || 0;
    const animated = Number(record.ext) === EXT_WEBP;
    const url = record.stickerSpriteUrl;
    if (typeof url !== "string" || !url || (frames < 2 && !animated)) return null;
    return { url, frames, frameMs: Number(record.duration) > 0 ? Number(record.duration) : FRAME_MS, animated };
}

/**
 * Remember how the sticker of a record moves.
 *
 * @param {string|null} stickerId
 * @param {object} record
 */
export function keepMotion(stickerId, record) {
    const motion = motionOf(record);
    if (!stickerId || motion === undefined) return;
    known.delete(stickerId);
    known.set(stickerId, motion);
    if (known.size > KEPT) known.delete(known.keys().next().value);
}

/**
 * `{motion}` of a sticker, or `{}` while it is not known.
 *
 * @param {string|number|null|undefined} stickerId
 * @returns {{motion?: StickerMotion|null}}
 */
export function motionField(stickerId) {
    const motion = known.get(String(stickerId));
    return motion === undefined ? {} : { motion };
}

/** Forget every sticker's motion (tests). */
export function forgetMotions() {
    known.clear();
}
