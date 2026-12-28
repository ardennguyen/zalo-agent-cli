/** The largest file Zalo takes as a photo, from the account's settings. */

/** What Zalo assumes when the settings name none (MB). */
export const PHOTO_FALLBACK_MB = 10;

/**
 * The largest photo that goes as one, in MB: the larger of the settings' two numbers. A larger one goes as a file.
 *
 * @param {{max_size_photo?: unknown, max_resize_photo?: unknown}|null|undefined} share - `features.sharefile`
 * @returns {{mb: number, known: boolean}} `known`: the settings name it
 */
export function photoLimit(share) {
    const named = [share?.max_size_photo, share?.max_resize_photo].map(Number).filter((n) => n > 0);
    return named.length ? { mb: Math.max(...named), known: true } : { mb: PHOTO_FALLBACK_MB, known: false };
}
