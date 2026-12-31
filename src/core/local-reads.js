/**
 * The answers of the local reads of src/zalo/reads.js, registered on import.
 *
 * The protocol layer lists `voice-transcript`, `account-status` and `translate` beside the reads that go to Zalo, but
 * what they answer from is this application's: the transcripts the listener records in the account's folder, the plan
 * summary `account status` prints, and the cached message whose text Zalo translates. Every module that calls `callRead` imports this one first.
 */
import { registerLocalRead } from "../zalo/reads.js";
import { getAccountDir } from "./credentials.js";
import { readTranscript, voiceTextFile } from "./voice-text.js";
import { readAccountStatus } from "./account-status.js";
import { getMessageById } from "./db.js";
import { readThreadIds } from "./hidden-chats.js";
import { translateMessage } from "./translate.js";

/** The reads whose `msgId` names a message of the local copy. */
const MESSAGE_READS = new Set(["translate"]);

/**
 * The message a read is about, or null for a read that names none.
 *
 * @param {string|undefined} name
 * @param {object|undefined} args
 * @returns {string|null}
 */
export const readMessageId = (name, args) => (MESSAGE_READS.has(name) && args?.msgId ? String(args.msgId) : null);

/**
 * The conversations a read is about: the ones its arguments name, and the one of the message it names.
 *
 * @param {string} name
 * @param {object|undefined} args
 * @returns {string[]}
 */
export function readConversations(name, args) {
    const msgId = readMessageId(name, args);
    const threadId = msgId ? getMessageById(msgId)?.threadId : null;
    return [...readThreadIds(args, name), ...(threadId ? [String(threadId)] : [])];
}

registerLocalRead("voice-transcript", (a, api) =>
    readTranscript(voiceTextFile(getAccountDir(String(api.getOwnId()))), a.reqId),
);
registerLocalRead("account-status", (_a, api) => readAccountStatus(api, { ownId: String(api.getOwnId()) }));
registerLocalRead("translate", (a, api) => translateMessage(api, a));
