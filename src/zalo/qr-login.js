/**
 * The QR login, as Zalo does it (plan item L15).
 *
 * The previous engine's `loginQR` differed from what the server expects: it announces `continue=https://zalo.me/pc`
 * to three calls, makes a `verify-client` call Zalo never makes, leaves out `cliGenQR`, and
 * ends with a request to `jr/userinfo`. This is the verified sequence instead, all on `id.zalo.me` until the
 * last hop:
 *
 *  1. `GET /account?continue=https://chat.zalo.me/`: the login page; its script name carries the build `v`.
 *  2. `POST /account/logininfo`, form `{continue, v}`.
 *  3. `POST /account/authen/qr/generate`, form `{continue, cliGenQR, v}`: the first QR (an image the server draws)
 *     and its `code`. `cliGenQR=1` says the client can make a QR itself, which this client can (see below).
 *  4. `POST /account/authen/qr/waiting-scan`, form `{continue, code, v}`: a long poll, asked again until the
 *     phone scans (error 8 means "not yet").
 *  5. An account that has a trusted device answers that scan with `status 4`, `new_qr_supported`, and a new `code`
 *     and `token`, no name: the phone must scan a second QR, which the client makes itself from that token with
 *     the page's trusted-device module (./trust-wasm.js, ./qr-image.js). This is the QR that is "swapped" on the
 *     login page after the first scan. The long poll is then asked again on the new code, and its answer carries
 *     the name and `link_data`, which the module turns into a proof of this device.
 *     The same `status 4` with `new_qr_supported: false` (the older trusted-device scheme) also asks for a second
 *     scan, of a plain QR: the text `http://zaloapp.com/qr/l?tk=<token>`, drawn by the client like any other
 *     (the `image` that comes with the answer is not what is shown). The long poll is asked again on the new code,
 *     which carries the name, and the confirm goes on that code with no proof. A `status 4` can follow another.
 *     `options.enabledCheckOCR` only adds a caption under the QR ("only for logging in to Zalo on a computer").
 *  6. `POST /account/authen/qr/waiting-confirm`, form `{continue, code, bundle, v}`: a long poll, asked again
 *     until the phone confirms. `bundle` is the proof (base64 of `{encLinkMetaData, encAccSign, encDeviceSign,
 *     encCompPubKey}`); an account without a trusted device has none and confirms the first QR, with no bundle.
 *     The code is the one whose scan was answered last. Once the scan is in, no QR is on screen, so the QR's own
 *     expiry no longer runs: the confirm has a limit of its own (`CONFIRM_LIMIT_MS`).
 *  7. `GET /account/checksession?continue=...` and the redirects it starts: `jr.zaloapp.com/jr/syncsession`,
 *     `jr.chat.zalo.me/jr/pushsession` (which sets `zpw_sek`), and the chat page.
 *
 * Every wait ends by the real clock too, looked at once a second: a computer that slept, or a connection that died,
 * ends as "expired, get a new code" (`QR_EXPIRED`), never as a wait without end, and the saved device identity stays.
 *
 * A saved identity links again only to the phone it was linked to: the phone's key and the account id are compared with
 * the saved ones before the confirm goes out (./trust-errors.js).
 *
 * The session this returns is a cookie jar; {@link loginWithSession} turns it into a logged-in API. Events
 * keep the shape the callbacks have always had (the numbers of `QR_EVENT`), so the commands that show the QR did not
 * change; the second QR is one more `QR_GENERATED` event, with `data.layer` 2.
 *
 * Why the first version of this sequence failed on 2026-10-27, after it worked on 2026-10-25: the phone answered
 * "QR is not valid" to it twice, and the scan answer carried no name. The step it was missing: the scan of the
 * first QR is answered with `status 4` and a new code, and the client makes and shows a second
 * QR. That version took the answer for the scan and confirmed on the first code. Why it was not asked for on the 25th
 * is not known. See `docs/agent-notes.md`.
 */
import { writeFile } from "node:fs/promises";
import { QR_EVENT } from "./enums.js";
import { QrLoginAborted, QrLoginDeclined, ZaloApiError } from "./errors.js";
import { withBrowserHeaders } from "./headers.js";
import { qrPng } from "./qr-image.js";
import { signInPageCheckOf } from "./client-check.js";
import { assertSamePhone, deviceLinkError } from "./trust-errors.js";
import { TRUST_PLATFORM_WEB, loadTrustWasm, wasmUrlOf } from "./trust-wasm.js";
import { makeImei } from "./kernel/cipher.js";
import { loadJar, saveJar } from "./kernel/cookies.js";
import { httpRequest } from "./kernel/http.js";
import { createSession } from "./kernel/session.js";

const ID = "https://id.zalo.me";
const CHAT = "https://chat.zalo.me/";
const CONTINUE_QUERY = encodeURIComponent(CHAT);
const PAGE_URL = `${ID}/account?continue=${CONTINUE_QUERY}`;

/** The build number sits in the page's script name. */
const BUILD_PATTERN = /https:\/\/stc-zlogin\.zdn\.vn\/main-([\d.]+)\.js/;

/**
 * What the server answers a first scan with when the account has a trusted device: `status` 4, and a second code.
 */
const SECOND_LAYER_STATUS = 4;

/** The text of the plain second QR (a `status 4` answer without `new_qr_supported`), before its token. */
const PLAIN_QR_PREFIX = "http://zaloapp.com/qr/l?tk=";

/** A scan answer's `status` when the login cannot go on. */
const SCAN_FAILED = 5;

/** Zalo's answer when a saved device identity is refused (the phone side was reset): link as a new device. */
const RELINK_REFUSED = -21;

/** The wasm files already fetched, by URL: they are 400 KB and the build changes about monthly. */
const wasmCache = new Map();

/** A QR code is shown for this long before a new one is made. */
export const QR_LIFETIME_MS = 100_000;

/** How long the phone has to confirm once it scanned. */
export const CONFIRM_LIMIT_MS = 180_000;

/** How long the last step, fetching the session of a confirmed login, may take. */
export const SESSION_LIMIT_MS = 60_000;

/** How far past its limit a wait may be by the real clock: further means the computer slept or the timer stood still. */
export const CLOCK_GRACE_MS = 5_000;

/** How often the real clock is looked at during a wait. */
const CLOCK_CHECK_MS = 1_000;

/** The pause before a long poll is asked again when its "not yet" came back at once. */
export const NOT_YET_PAUSE_MS = 1_000;

/** The clock and timers of a login; a test passes its own. */
const REAL_CLOCK = Object.freeze({
    now: () => Date.now(),
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
    setInterval: (...a) => globalThis.setInterval(...a),
    clearInterval: (...a) => globalThis.clearInterval(...a),
});

/** Zalo's answer to a long poll that has nothing yet. */
const NOT_YET = 8;

/** Zalo's answer when the phone declined. */
const DECLINED = -13;

/** Headers of a call the page's script makes to its own origin (names in any case: the transport merges by name). */
const POST_HEADERS = {
    Accept: "application/json, text/plain, */*",
    "content-type": "application/x-www-form-urlencoded",
    Origin: ID,
    Referer: PAGE_URL,
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
};

/** Headers of a page load (and of the redirects it starts). */
const NAVIGATION_HEADERS = {
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    priority: "u=0, i",
    "upgrade-insecure-requests": "1",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
};

/**
 * The login page's build number.
 *
 * @param {string} html
 * @returns {string|null}
 */
export function buildOf(html) {
    return BUILD_PATTERN.exec(String(html))?.[1] ?? null;
}

/**
 * The login page's script, as a URL.
 *
 * @param {string} html
 * @returns {string|null}
 */
export function scriptUrlOf(html) {
    return BUILD_PATTERN.exec(String(html))?.[0] ?? null;
}

/**
 * Whether a scan answer asks for the second QR.
 *
 * @param {object|null|undefined} data
 * @returns {boolean}
 */
export function wantsSecondQr(data) {
    return data?.status === SECOND_LAYER_STATUS && data?.new_qr_supported === true && !!data?.token && !!data?.code;
}

/**
 * Whether a scan answer asks for a second scan of a plain QR (the older trusted-device scheme): `status` 4 without
 * `new_qr_supported`.
 *
 * @param {object|null|undefined} data
 * @returns {boolean}
 */
export function wantsPlainSecondQr(data) {
    return data?.status === SECOND_LAYER_STATUS && data?.new_qr_supported !== true && !!data?.code;
}

/**
 * The text of the plain second QR: the token in Zalo's QR link, as the login page draws it.
 *
 * @param {{token?: string}} data
 * @returns {string|null}
 */
export function plainQrText(data) {
    return data?.token ? `${PLAIN_QR_PREFIX}${data.token}` : null;
}

/**
 * The trusted-device module of the login page, ready to call: the page's script names the wasm file, and both are
 * fetched as the page would.
 *
 * @param {object} ctx
 * @param {string} scriptUrl
 * @param {AbortSignal} [signal]
 */
export async function loadTrustFromPage(ctx, scriptUrl, signal) {
    const common = {
        method: "GET",
        signal,
        timeoutMs: 0,
        headers: { Accept: "*/*", Referer: `${ID}/`, "sec-fetch-site": "cross-site" },
    };
    const script = await httpRequest(ctx, scriptUrl, {
        ...common,
        headers: { ...common.headers, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" },
    });
    const wasmUrl = wasmUrlOf(await script.text());
    if (!wasmUrl) throw new ZaloApiError("The login page names no trusted-device module (its layout changed)");
    if (!wasmCache.has(wasmUrl)) {
        const wasm = await httpRequest(ctx, wasmUrl, {
            ...common,
            headers: { ...common.headers, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
        });
        wasmCache.set(wasmUrl, Buffer.from(await wasm.arrayBuffer()));
    }
    return loadTrustWasm(wasmCache.get(wasmUrl));
}

/**
 * One long-poll or JSON POST on the id domain.
 *
 * @param {object} ctx
 * @param {string} path
 * @param {Record<string, string>} fields
 * @param {AbortSignal} [signal]
 * @returns {Promise<{error_code?: number, error_message?: string, data?: any}>}
 */
async function post(ctx, path, fields, signal) {
    // A long poll is held open by the server until something happens: no client timeout but the QR's own.
    const res = await httpRequest(ctx, `${ID}${path}`, {
        method: "POST",
        headers: POST_HEADERS,
        body: new URLSearchParams(fields),
        signal,
        timeoutMs: 0,
    });
    return res.json();
}

/** Wait `ms`, or until the login is aborted. */
function pause(clock, ms, signal) {
    return new Promise((resolve) => {
        const done = () => {
            clock.clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        };
        const timer = clock.setTimeout(done, ms);
        signal.addEventListener("abort", done);
    });
}

/**
 * Ask a long poll again for as long as the answer is "not yet". The server holds a poll open; one that says "not yet"
 * at once is asked again after a pause, never in a tight loop.
 *
 * @param {object} ctx
 * @param {string} path
 * @param {Record<string, string>} fields
 * @param {AbortSignal} signal
 * @param {{clock: object, pauseMs: number}} pace
 */
async function longPoll(ctx, path, fields, signal, { clock, pauseMs }) {
    for (;;) {
        const asked = clock.now();
        const answer = await post(ctx, path, fields, signal);
        if (answer?.error_code !== NOT_YET) return answer;
        if (clock.now() - asked < pauseMs) await pause(clock, pauseMs, signal);
        signal.throwIfAborted();
    }
}

/**
 * The limit of the wait a login is in. It ends by its timer, or by the real clock when the timer stood still (a
 * computer that slept). One wait at a time: arming a new one replaces the last.
 *
 * @param {object} clock
 * @param {(step: string) => void} onEnd - told once, with the step whose wait ended
 * @returns {{arm: (ms: number, step: string) => void, clear: () => void}}
 */
export function createWaitLimit(clock, onEnd) {
    let timer = null;
    let watch = null;
    const clear = () => {
        if (timer !== null) clock.clearTimeout(timer);
        if (watch !== null) clock.clearInterval(watch);
        timer = null;
        watch = null;
    };
    return {
        clear,
        arm(ms, step) {
            clear();
            const startedAt = clock.now();
            const end = () => {
                clear();
                onEnd(step);
            };
            timer = clock.setTimeout(end, ms);
            watch = clock.setInterval(() => {
                if (clock.now() - startedAt > ms + CLOCK_GRACE_MS) end();
            }, CLOCK_CHECK_MS);
        },
    };
}

/** Run a call of the trusted-device module, its errors in plain words. */
function linking(fn) {
    try {
        return fn();
    } catch (error) {
        throw deviceLinkError(error);
    }
}

/**
 * Run one QR login attempt to the end (or until it is aborted).
 *
 * @param {object} ctx
 * @param {object} p
 * @param {AbortController} p.controller
 * @param {(event: object) => void} p.emit
 * @param {{retry: Function, abort: Function}} p.actions
 * @param {string} p.qrPath
 * @param {number} p.lifetimeMs
 * @param {number} p.confirmMs
 * @param {object} p.clock
 * @param {number} p.pauseMs
 * @param {{limit: object|null}} p.state - holds the wait's limit so the caller can clear it
 * @returns {Promise<{cookies: object[]}>}
 */
async function attempt(
    ctx,
    { controller, emit, actions, qrPath, lifetimeMs, confirmMs, clock, pauseMs, state, loadTrust, trustStore },
) {
    const { signal } = controller;
    const pace = { clock, pauseMs };
    ctx.cookie = loadJar([]);

    // 1: the login page, and the build number in its script name.
    const page = await httpRequest(ctx, PAGE_URL, {
        method: "GET",
        headers: { ...NAVIGATION_HEADERS, Referer: CHAT, "sec-fetch-site": "same-site" },
        signal,
        timeoutMs: 0,
        follow: "jar",
    });
    const html = await page.text();
    const v = buildOf(html);
    if (!v) throw new ZaloApiError("Cannot get API login version");
    const scriptUrl = scriptUrlOf(html);

    // A QR is shown for `lifetimeMs`, then the attempt ends and the caller is told it expired. `step` says which wait
    // ended: `scan` (nobody scanned), `confirm` (scanned, not confirmed) or `session` (confirmed, no session came).
    const limit = createWaitLimit(clock, (step) => {
        controller.abort();
        emit({ type: QR_EVENT.QR_EXPIRED, data: { step }, actions });
    });
    state.limit = limit;
    const armExpiry = () => limit.arm(lifetimeMs, "scan");
    const show = (qr, image, layer) =>
        emit({
            type: QR_EVENT.QR_GENERATED,
            data: { ...qr, image, layer },
            actions: {
                async saveToFile(path = qrPath) {
                    await writeFile(path, image, "base64");
                },
                ...actions,
            },
        });

    // 2 and 3: what the page asks before it shows a QR, and the first QR.
    const pageInfo = await post(ctx, "/account/logininfo", { continue: CHAT, v }, signal);
    const generated = await post(ctx, "/account/authen/qr/generate", { continue: CHAT, cliGenQR: "1", v }, signal);
    const qr = generated?.data;
    if (!qr?.code || !qr?.image) {
        throw new ZaloApiError(`Unable to generate QRCode\nResponse: ${JSON.stringify(generated, null, 2)}`);
    }
    show(qr, String(qr.image).replace(/^data:image\/png;base64,/, ""), 1);

    // A QR the caller already retried or aborted has no expiry to announce.
    if (signal.aborted) return new Promise(() => {});
    armExpiry();

    // 4: the phone scans.
    let code = qr.code;
    let scanned = await longPoll(ctx, "/account/authen/qr/waiting-scan", { continue: CHAT, code, v }, signal, pace);
    if (!scanned?.data) throw new ZaloApiError(`Cannot get scan result\nResponse: ${JSON.stringify(scanned)}`);

    // 5: an account with a trusted device asks for a second QR, which this client makes.
    let link = null;
    if (wantsSecondQr(scanned.data)) {
        const first = scanned.data;
        if (!scriptUrl) throw new ZaloApiError("Cannot find the login script (the trusted-device module is in it)");
        const trust = await loadTrust(ctx, scriptUrl, signal);
        const saved = trustStore?.load(first.chatUid, first.master_id) ?? null;
        const identity = saved
            ? { publicKey: saved.publicKey, privateKey: saved.privateKey }
            : trust.generateIdentity();
        const secret = saved ? saved.linkingSecret : trust.generateLinkingSecret();
        const relinkId = saved
            ? trust.getRelinkId({
                  primaryKey: saved.primaryPublicIdentityKey,
                  publicKey: saved.publicKey,
                  secret,
                  linkingTimestamp: saved.linkingTimestamp,
              })
            : undefined;
        const text = trust.generateLinkingQr({
            publicKey: identity.publicKey,
            secret: saved ? undefined : secret,
            qrToken: first.token,
            timestamp: Date.now(),
            platform: TRUST_PLATFORM_WEB,
            relinkId,
        });
        show(first, qrPng(text).toString("base64"), 2);
        if (signal.aborted) return new Promise(() => {});
        armExpiry();

        code = first.code;
        scanned = await longPoll(ctx, "/account/authen/qr/waiting-scan", { continue: CHAT, code, v }, signal, pace);
        if (scanned?.error_code === RELINK_REFUSED && saved) {
            trustStore.clear(first.chatUid);
            throw new ZaloApiError("The saved device identity was refused by the phone; it was cleared. Log in again.");
        }
        if (!scanned?.data) throw new ZaloApiError(`Cannot get scan result\nResponse: ${JSON.stringify(scanned)}`);
        if (!scanned.data.link_data) throw new ZaloApiError("The phone's answer to the second QR carried no link data");
        // No `nowMs`: the login page gives the module no time either, so the age of the phone's data is not checked.
        const proof = linking(() =>
            trust.createLinkingProof({
                publicKey: identity.publicKey,
                privateKey: identity.privateKey,
                secret,
                primaryLinkingData: new Uint8Array(Buffer.from(scanned.data.link_data.enc_link_data, "base64")),
                linkingHmac: new Uint8Array(Buffer.from(scanned.data.link_data.enc_link_hmac, "base64")),
                platform: TRUST_PLATFORM_WEB,
                ...(saved && {
                    expectedPrimaryPublicIdentityKey: saved.primaryPublicIdentityKey,
                    expectedMasterId: saved.masterId,
                }),
            }),
        );
        // Linked before: it must be the same phone and account, or nothing is confirmed and the identity stays.
        if (saved) assertSamePhone(saved, proof);
        link = { uid: first.chatUid, identity, secret, proof };
    }

    // 5, the older scheme: a plain second QR on a new code, scanned like the first, as often as the server asks.
    while (!link && wantsPlainSecondQr(scanned.data)) {
        const asked = scanned.data;
        const text = plainQrText(asked);
        const image = text
            ? qrPng(text).toString("base64")
            : String(asked.image ?? "").replace(/^data:image\/png;base64,/, "");
        if (!image) throw new ZaloApiError("The request for a second QR carried neither a token nor an image");
        show(asked, image, 2);
        if (signal.aborted) return new Promise(() => {});
        armExpiry();

        code = asked.code;
        scanned = await longPoll(ctx, "/account/authen/qr/waiting-scan", { continue: CHAT, code, v }, signal, pace);
        if (!scanned?.data) throw new ZaloApiError(`Cannot get scan result\nResponse: ${JSON.stringify(scanned)}`);
    }
    if (scanned.data.status === SCAN_FAILED) {
        throw new ZaloApiError(`The login cannot go on after the scan\nResponse: ${JSON.stringify(scanned)}`);
    }

    // The last QR was scanned: nothing is on screen to expire. The confirm wait has its own, longer limit.
    limit.clear();
    emit({ type: QR_EVENT.QR_SCANNED, data: scanned.data, actions });
    signal.throwIfAborted();
    limit.arm(confirmMs, "confirm");

    // 6: the phone confirms (or declines); with a proof, the proof goes with it.
    const confirmFields = { continue: CHAT, code };
    if (link) {
        const b64 = (bytes) => Buffer.from(bytes).toString("base64");
        confirmFields.bundle = b64(
            Buffer.from(
                JSON.stringify({
                    encLinkMetaData: b64(link.proof.linkingMetadata),
                    encAccSign: b64(link.proof.accountSignature),
                    encDeviceSign: b64(link.proof.deviceSignature),
                    encCompPubKey: b64(link.identity.publicKey),
                }),
            ),
        );
    }
    confirmFields.v = v;
    const confirmed = await longPoll(ctx, "/account/authen/qr/waiting-confirm", confirmFields, signal, pace);
    if (!confirmed) throw new ZaloApiError("Cannot get confirm result");
    if (confirmed.error_code === DECLINED) {
        emit({ type: QR_EVENT.QR_DECLINED, data: { code }, actions });
        throw new QrLoginDeclined();
    }
    if (confirmed.error_code !== 0) {
        throw new ZaloApiError(`An error has occurred.\nResponse: ${JSON.stringify(confirmed, null, 2)}`);
    }

    limit.arm(SESSION_LIMIT_MS, "session");

    // 7: the id domain hands the session to the chat domain through two redirects. They are followed here, one hop
    // at a time as a browser navigation follows them, so that the cookie each hop sets is kept.
    const session = await httpRequest(ctx, `${ID}/account/checksession?continue=${CONTINUE_QUERY}`, {
        method: "GET",
        headers: { ...NAVIGATION_HEADERS, Referer: PAGE_URL, "sec-fetch-site": "same-origin" },
        signal,
        timeoutMs: 0,
        follow: "jar",
    });
    if (!session) throw new ZaloApiError("Cannot get session, login failed");
    await session.text().catch(() => "");
    limit.clear();
    signal.throwIfAborted();

    // The identity is kept only once the login went through, so a failed one leaves no half-linked device behind.
    let trusted = null;
    if (link) {
        trusted = {
            uid: link.uid,
            masterId: link.proof.masterId,
            companionId: link.proof.companionId,
            linkId: link.proof.linkId,
            linkingTimestamp: link.proof.linkingTimestamp,
            publicKey: link.identity.publicKey,
            privateKey: link.identity.privateKey,
            linkingSecret: link.secret,
            primaryPublicIdentityKey: link.proof.primaryPublicIdentityKey,
            devices: confirmed.data?.devices ?? null,
        };
        trustStore?.save(trusted);
    }
    // Whose login this is: the trusted-device scan names it, and the confirm answer carries it (`chatUid`).
    const uid = link?.uid ?? confirmed.data?.chatUid ?? null;
    return {
        cookies: saveJar(ctx.cookie).cookies,
        uid: uid === null || uid === undefined || uid === "" ? null : String(uid),
        displayName: scanned.data.display_name ?? null,
        signInPage: signInPageCheckOf(pageInfo?.data),
        trusted: trusted ? { uid: trusted.uid, masterId: trusted.masterId, companionId: trusted.companionId } : null,
    };
}

/**
 * The saved imei to log in with again, or null for a new one: only for a known account whose saved device id was made
 * with this same user agent (an imei ends with the hash of its user agent, so the two must stay a pair).
 *
 * @param {string|null} uid
 * @param {string} userAgent
 * @param {((uid: string) => ({imei: string, userAgent: string}|null))|null} deviceFor
 * @returns {string|null}
 */
export function deviceImeiFor(uid, userAgent, deviceFor) {
    if (!uid || typeof deviceFor !== "function") return null;
    let saved = null;
    try {
        saved = deviceFor(String(uid));
    } catch {
        return null;
    }
    if (typeof saved?.imei !== "string" || !saved.imei || saved.userAgent !== userAgent) return null;
    return saved.imei;
}

/**
 * Log in by QR with the official sequence and return the session it produced.
 *
 * @param {object} p
 * @param {string} p.userAgent - the browser identity of this login, kept for every later call
 * @param {object} [p.zaloOptions] - the session options (`polyfill`, `agent`, ...)
 * @param {number} p.apiType
 * @param {number} p.apiVersion
 * @param {(event: object) => void} [p.onEvent] - events `{type, data, actions}`, `type` a `QR_EVENT` number
 * @param {string} [p.qrPath] - where `saveToFile()` writes by default
 * @param {number} [p.lifetimeMs] - how long a QR is shown before it expires
 * @param {number} [p.confirmMs] - how long the phone has to confirm after its scan
 * @param {object} [p.clock] - `{now, setTimeout, clearTimeout, setInterval, clearInterval}`, for tests
 * @param {number} [p.pauseMs] - the pause after a "not yet" that came back at once
 * @param {Function} [p.loadTrust] - `(ctx, scriptUrl, signal) => trust module`, the page's by default
 * @param {{load: Function, save: Function, clear: Function}|null} [p.trustStore] - where the device identity is kept
 * @param {(uid: string) => ({imei: string, userAgent: string}|null)} [p.deviceFor] - the device id this machine
 *   already uses for an account, if any. Zalo keeps one imei per browser across logout and login, and keeps
 *   the offline queue per device: an account that confirms the QR and has a saved device id with this same user agent
 *   logs in with that imei again, so its queue survives the re-login. Anything else gets a new imei.
 * @returns {Promise<{cookies: object[], imei: string, userAgent: string, language: string, trusted: object|null,
 *   uid: string|null, deviceReused: boolean}>}
 * @throws {QrLoginDeclined|QrLoginAborted|ZaloApiError}
 */
export function qrLogin({
    userAgent,
    zaloOptions = {},
    apiType,
    apiVersion,
    onEvent = null,
    qrPath = "qr.png",
    lifetimeMs = QR_LIFETIME_MS,
    confirmMs = CONFIRM_LIMIT_MS,
    clock = REAL_CLOCK,
    pauseMs = NOT_YET_PAUSE_MS,
    loadTrust = loadTrustFromPage,
    trustStore = null,
    deviceFor = null,
}) {
    return new Promise((resolve, reject) => {
        let current = null;

        const stop = () => {
            if (!current) return;
            current.state.limit?.clear();
            current.controller.abort();
            current.superseded = true;
        };
        const emit = (event) => onEvent?.(event);
        const actions = {
            retry: () => {
                stop();
                start();
            },
            abort: () => {
                stop();
                reject(new QrLoginAborted());
            },
        };

        const start = () => {
            const ctx = createSession({ apiType, apiVersion });
            Object.assign(ctx.options, zaloOptions);
            ctx.options.logging = false;
            ctx.options.polyfill = withBrowserHeaders(ctx.options.polyfill, userAgent);
            ctx.userAgent = userAgent;
            const mine = { controller: new AbortController(), state: { limit: null }, superseded: false };
            current = mine;
            attempt(ctx, {
                ...mine,
                emit,
                actions,
                qrPath,
                lifetimeMs,
                confirmMs,
                clock,
                pauseMs,
                loadTrust,
                trustStore,
            }).then(
                (result) => {
                    mine.state.limit?.clear();
                    if (mine.superseded) return;
                    const reused = deviceImeiFor(result.uid, userAgent, deviceFor);
                    const imei = reused ?? makeImei(userAgent);
                    const deviceReused = reused !== null;
                    onEvent?.({
                        type: QR_EVENT.GOT_LOGIN_INFO,
                        data: { cookie: result.cookies, imei, userAgent },
                        actions: null,
                    });
                    resolve({
                        cookies: result.cookies,
                        imei,
                        userAgent,
                        language: "vi",
                        trusted: result.trusted,
                        // The sign-in page's settings of the check only Zalo's own app can pass; null: none (today).
                        signInPage: result.signInPage,
                        uid: result.uid,
                        deviceReused,
                    });
                },
                (error) => {
                    mine.state.limit?.clear();
                    // A QR that expired (or was retried or aborted) aborts its own requests: that is not a failure.
                    if (mine.superseded) return;
                    if (error?.name === "AbortError" || error?.name === "TimeoutError") return;
                    reject(error);
                },
            );
        };

        start();
    });
}
