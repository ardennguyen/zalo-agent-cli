/**
 * How the pictures of an album stand in rows, as text for `skeletonLayout`: other devices draw the album's frame from it
 * before the pictures are there.
 *
 * Sizes are parts of the bubble's width. A picture is first scaled to the row's target height; a row takes pictures
 * until it is wide enough (three at most) and is then stretched to the full width. Albums of 5, 7 and 9 start with a
 * higher first row. Two or three pictures that are all wider than high stand one under the other.
 */

/** The parts of the width a row works with. */
const ROW = Object.freeze({ height: 0.3333, full: 0.7 });
const FIRST_ROW = Object.freeze({ height: 0.4, full: 0.5 });
/** Album sizes whose first row is a {@link FIRST_ROW}. */
const HIGH_FIRST_ROW = new Set([5, 7, 9]);
const MAX_PER_ROW = 3;
const MIN_WIDTH = 0.25;
const MIN_HEIGHT = 0.35;
const MAX_HEIGHT = 9 / 16;

const round = (n) => Math.round(n * 100) / 100;

/** One row stretched to the full width: each picture's width and height, none narrower than {@link MIN_WIDTH}. */
function stretch(widths, height) {
    const total = widths.reduce((sum, w) => sum + w, 0);
    const wanted = height / total;
    const h = round(wanted < MIN_HEIGHT ? MIN_HEIGHT : Math.min(wanted, MAX_HEIGHT));
    const wide = widths.map((w) => w / total);
    // What the narrow pictures are given is taken from the first one wide enough to give it.
    let owed = wide.reduce((sum, w) => sum + Math.max(0, MIN_WIDTH - w), 0);
    let used = 0;
    return wide.map((w, i) => {
        let own = w;
        if (own < MIN_WIDTH) own = MIN_WIDTH;
        else if (owed && own - owed > MIN_WIDTH) {
            own -= owed;
            owed = 0;
        }
        const width = round(i === wide.length - 1 ? 1 - used : own);
        used += width;
        return { w: width, h };
    });
}

/**
 * The `skeletonLayout` of an album.
 *
 * @param {Array<{width: number, height: number}>} photos - in the order they are sent
 * @returns {string|null} `1,<w>|<h>,...`, one pair per picture; null for fewer than two or a picture without a size
 */
export function albumLayout(photos) {
    if (!Array.isArray(photos) || photos.length < 2) return null;
    if (!photos.every((p) => p?.width > 0 && p?.height > 0)) return null;
    const ratios = photos.map((p) => p.width / p.height);
    let rows;
    if (photos.length <= 3 && ratios.every((r) => r > 1)) {
        rows = ratios.map((r) => stretch([r * ROW.height], ROW.height));
    } else {
        rows = [];
        let kind = HIGH_FIRST_ROW.has(photos.length) ? FIRST_ROW : ROW;
        let row = [];
        for (const ratio of ratios) {
            const width = row.reduce((sum, w) => sum + w, 0);
            if (row.length && (row.length >= MAX_PER_ROW || width > kind.full)) {
                rows.push(stretch(row, kind.height));
                kind = ROW;
                row = [];
            }
            row.push(ratio * kind.height);
        }
        rows.push(stretch(row, kind.height));
    }
    return ["1", ...rows.flat().map((p) => `${p.w}|${p.h}`)].join(",");
}
