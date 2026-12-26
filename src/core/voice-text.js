/**
 * Voice-message transcripts, kept as they arrive.
 *
 * `write run voice-to-text` asks Zalo to transcribe a voice message and gets back only a request id. The text comes
 * later, as a `601` control on the socket: `act_type "voice2text"`, `act "convert_finish"`, its data `{req_id, err,
 * text, url, has_more}` (seen live, 2026-10-27; the key names are Zalo's own). A command that is not the
 * daemon has no socket to hear it on, so the daemon (`listen`, `mcp start`) writes each answer into a small file in the
 * account folder, and `read run voice-transcript` reads it from there.
 *
 * A long message can arrive in pieces: `has_more` says another piece follows, and the pieces are joined in the order
 * they come. The file holds the text of voice messages, like the message cache does, at 0600 and in the account
 * folder, sealed under the account's data key (src/core/keystore/); it keeps the last {@link MAX_ITEMS} requests and
 * nothing else (not the voice file's address).
 */
import { dirname, join } from "node:path";
import { openFile, scopeOfDir, sealFile } from "./keystore/index.js";
import { readControls } from "../zalo/queues/control-queue.js";

/** The control push that carries it. */
export const CMD_PUSH_CONTROLS = 601;
/** The control's own names. */
export const VOICE_ACT_TYPE = "voice2text";
export const VOICE_ACT = "convert_finish";
/** How many requests the file keeps: older ones are dropped first. */
export const MAX_ITEMS = 100;

/**
 * Where an account's transcripts are kept.
 *
 * @param {string} accountDir
 * @returns {string}
 */
export function voiceTextFile(accountDir) {
    return join(accountDir, "voice-text.json");
}

const SPEC = { kind: "voice-text", use: "data" };

/**
 * The saved transcripts: `{reqId: {at, err, text, done}}`, empty when there is no usable file.
 *
 * @param {string} file
 * @returns {Record<string, {at: number, err: number, text: string, done: boolean}>}
 * @throws {Error} a KeystoreError when the file is there but its key is not (locked, no provider): "no transcript"
 *   would be the wrong answer
 */
export function loadTranscripts(file) {
    try {
        const bytes = openFile(file, scopeOfDir(dirname(file)), SPEC);
        const items = bytes === null ? null : JSON.parse(bytes.toString("utf8"))?.items;
        return items && typeof items === "object" && !Array.isArray(items) ? { ...items } : {};
    } catch (e) {
        if (e?.name === "KeystoreError") throw e;
        return {};
    }
}

/** What Zalo answers with instead of a text, on the push (`err`). */
const RESULT_ERRORS = { 212: "VOICE_FILE_NOT_FOUND", 810: "VOICE_SERVICE_ERROR" };
/** What it refuses the request itself with. */
const REQUEST_ERRORS = { 114: "VOICE_INVALID_REQUEST", 221: "VOICE_RATE_LIMITED" };
/** Asking again gives the same answer: nothing was said in the message, or Zalo no longer has the file. */
const FINAL = new Set(["VOICE_NO_TEXT", "VOICE_FILE_NOT_FOUND"]);
/** How long Zalo itself waits for the text before it calls the request failed (ask again then). */
export const VOICE_ANSWER_MS = 10_000;

const failure = (code) => ({ code, canRetry: !FINAL.has(code) });

/**
 * Why a finished transcript has no text, and whether asking again can help (as Zalo offers it): `VOICE_NO_TEXT` (it was
 * read and holds no words), `VOICE_FILE_NOT_FOUND`, `VOICE_SERVICE_ERROR`, `VOICE_SERVER_ERROR`.
 *
 * @param {{err: number, text: string, done: boolean}} v
 * @returns {{code: string, canRetry: boolean}|null} null for one with a text, or not finished
 */
export function transcriptFailure(v) {
    if (Number(v.err)) return failure(RESULT_ERRORS[Number(v.err)] ?? "VOICE_SERVER_ERROR");
    return v.done && !String(v.text ?? "").trim() ? failure("VOICE_NO_TEXT") : null;
}

/**
 * Why the request to transcribe was refused, and whether asking again can help: `VOICE_RATE_LIMITED` (too many in a
 * short time: wait first), `VOICE_INVALID_REQUEST`, `VOICE_SERVER_ERROR` (another code of Zalo's) or
 * `VOICE_NETWORK_ERROR` (no answer from Zalo).
 *
 * @param {{code?: number|string|null}} error - what the call threw (src/zalo/errors.js)
 * @returns {{code: string, canRetry: boolean}}
 */
export function voiceRequestFailure(error) {
    const n = Number(error?.code);
    if (error?.code === null || error?.code === undefined || !Number.isFinite(n)) return failure("VOICE_NETWORK_ERROR");
    return failure(REQUEST_ERRORS[n] ?? "VOICE_SERVER_ERROR");
}

/**
 * Whether Zalo offers voice to text on this account, from the settings its login carries.
 *
 * @param {object|null|undefined} features - `settings.features`
 * @returns {{enabled: boolean|null, formats: string[]}} `enabled` null when the login did not say
 */
export function voiceToTextSetting(features) {
    const t = features?.v2t?.transcribe;
    const on = t?.enabled;
    return {
        enabled: on === undefined || on === null ? null : on === true || Number(on) === 1,
        formats: Array.isArray(t?.supported_formats) ? t.supported_formats.map(String) : [],
    };
}

/**
 * One transcript, or all of them (newest first) when no request id is given.
 *
 * @param {string} file
 * @param {string} [reqId]
 * @returns {{reqId: string, at: string, err: number, text: string, done: boolean,
 *   failure?: {code: string, canRetry: boolean}}|null|Array<object>} `failure`: only on one that gave no text
 *   ({@link transcriptFailure})
 */
export function readTranscript(file, reqId) {
    const items = loadTranscripts(file);
    const shape = (id, v) => {
        const why = transcriptFailure(v);
        const row = { reqId: id, at: new Date(v.at).toISOString(), err: v.err, text: v.text, done: v.done };
        return why ? { ...row, failure: why } : row;
    };
    if (reqId) return items[reqId] ? shape(reqId, items[reqId]) : null;
    return Object.entries(items)
        .sort((a, b) => b[1].at - a[1].at)
        .map(([id, v]) => shape(id, v));
}

/**
 * A recorder for one account.
 *
 * @param {object} args
 * @param {string} args.file
 * @param {() => number} [args.now]
 * @param {(line: string) => void} [args.log] - told once per finished transcript (never the text)
 * @returns {{observe: (cmd: number, data: object|null|undefined) => number}} `observe` returns how many answers of this
 *   frame it recorded
 */
export function createVoiceText({ file, now = Date.now, log = () => {} }) {
    let items = {};
    // A file this process cannot open (its key is locked) is never overwritten: the recorder then keeps its answers in
    // memory only.
    let writable = true;
    try {
        items = loadTranscripts(file);
    } catch (e) {
        writable = false;
        log(`voice transcripts are not kept on disk: ${e.message}`);
    }

    function save() {
        if (!writable) return;
        try {
            sealFile(file, scopeOfDir(dirname(file)), SPEC, JSON.stringify({ items }));
        } catch {
            /* the file is a convenience: failing to write it must not disturb the socket */
        }
    }

    function record(d) {
        const reqId = String(d.req_id ?? "");
        if (!reqId) return false;
        const text = typeof d.text === "string" ? d.text : "";
        const done = !(d.has_more === true || Number(d.has_more) === 1);
        const err = Number(d.err) || 0;
        const prev = items[reqId];
        items[reqId] = {
            at: now(),
            err,
            // The pieces of a long message are joined in the order they arrive.
            text: prev && !prev.done ? prev.text + text : text,
            done,
        };
        const keep = Object.entries(items)
            .sort((a, b) => b[1].at - a[1].at)
            .slice(0, MAX_ITEMS);
        for (const id of Object.keys(items)) delete items[id];
        for (const [id, v] of keep) items[id] = v;
        if (done) {
            try {
                log(
                    `voice transcript ${err ? `failed (error ${err})` : "ready"}: request ${reqId}; read it with \`read run voice-transcript\``,
                );
            } catch {
                /* a broken logger must not break the socket */
            }
        }
        return true;
    }

    return {
        observe(cmd, data) {
            let recorded = 0;
            try {
                if (cmd !== CMD_PUSH_CONTROLS) return 0;
                for (const c of readControls(data)) {
                    if (c.actType !== VOICE_ACT_TYPE || c.act !== VOICE_ACT || !c.data) continue;
                    if (record(c.data)) recorded++;
                }
                if (recorded) save();
            } catch {
                /* a frame of a shape nobody expected is skipped */
            }
            return recorded;
        },
    };
}

/**
 * Record transcripts from a socket tap, for one account. Built the same by `listen` and `mcp start`.
 *
 * @param {object} args
 * @param {{on: (cmd: number, fn: (frame: object) => void) => () => void}} args.tap
 * @param {string} args.file
 * @param {(line: string) => void} [args.log]
 * @returns {{stop: () => void}}
 */
export function attachVoiceText({ tap, file, log }) {
    const recorder = createVoiceText({ file, log });
    const off = tap.on(CMD_PUSH_CONTROLS, (frame) => recorder.observe(CMD_PUSH_CONTROLS, frame.data));
    return {
        stop() {
            off();
        },
    };
}
