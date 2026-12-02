/**
 * The owner's proven requests (owner, 2026-12-02): what an owner's verified request opens to the connection that made
 * it, and which proving messages were already used.
 *
 * - **A window** per connection (agent or credential) and conversation: with the owner's proof the caller may act in
 *   the conversation the request names, outside its routes, and with the owner's rights for the assistant's tools, for
 *   {@link OWNER_ACCESS_MS}. Kept in memory only.
 * - **Used proofs**: each proving message (`msgId`) proves one request. Once used it is refused (PROOF_USED). Kept in
 *   `owner-proofs.json` in the account folder (ids and times only, 0600) so a restart does not make one usable again.
 *
 * Every window opened is logged and passed to `onOpen` (the routing events) with ids only, never a text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../zalo/kernel/atomic-file.js";

/** How long an owner's verified request opens the conversation it names to the caller. */
export const OWNER_ACCESS_MS = 30 * 60_000;
/** How long a used proof is remembered (longer than a proving message may be old). */
export const USED_PROOF_TTL_MS = 2 * 60 * 60_000;
export const OWNER_PROOFS_FILE = "owner-proofs.json";

/**
 * @param {object} [o]
 * @param {string|null} [o.accountDir] - where used proofs are kept (none: in memory only)
 * @param {() => number} [o.now]
 * @param {(line: string) => void} [o.log]
 * @param {(ids: object) => void} [o.onOpen] - an audit sink (ids only)
 * @param {(who: object, proof: object) => boolean} [o.stillValid] - whether an open window's proof still holds, asked on
 *   every use (an OAuth owner's connection: the console's mark, read live; cleared, the window closes at once)
 */
export function createOwnerAccess({
    accountDir = null,
    now = Date.now,
    log = () => {},
    onOpen = () => {},
    stillValid = () => true,
} = {}) {
    const file = accountDir ? join(accountDir, OWNER_PROOFS_FILE) : null;
    const windows = new Map(); // `${connection}\n${threadId}` -> {until, proof}
    let used = {};
    try {
        const parsed = file ? JSON.parse(readFileSync(file, "utf8")) : null;
        if (parsed && typeof parsed.used === "object" && parsed.used) used = parsed.used;
    } catch {
        used = {};
    }
    const pruneUsed = () => {
        for (const [id, at] of Object.entries(used)) if (now() - Number(at) > USED_PROOF_TTL_MS) delete used[id];
    };
    const connectionOf = (who) =>
        who?.agent ? `agent:${who.agent.slug}|${who.credential ?? ""}` : String(who?.credential ?? "open");
    const keyOf = (who, threadId) => `${connectionOf(who)}\n${String(threadId)}`;

    return {
        /** Whether a proving message was used already. */
        isUsed: (msgId) => {
            pruneUsed();
            return Object.hasOwn(used, String(msgId));
        },
        /** Record a proving message as used (one request each). */
        use(msgId) {
            pruneUsed();
            used[String(msgId)] = now();
            if (!file) return;
            try {
                writeFileAtomic(file, JSON.stringify({ v: 1, used }), { mode: 0o600 });
            } catch (e) {
                log(`[owner-access] ${OWNER_PROOFS_FILE} not written: ${e.message}`);
            }
        },
        /** The open window's proof for this caller and conversation, or null. */
        proofFor(who, threadId) {
            if (threadId === undefined || threadId === null || threadId === "") return null;
            const k = keyOf(who, threadId);
            const w = windows.get(k);
            if (!w) return null;
            if (w.until <= now() || !stillValid(who, w.proof)) {
                windows.delete(k);
                return null;
            }
            return w.proof;
        },
        /**
         * Open a conversation to the caller for one proven owner's request. Audited, ids only.
         * @returns {{threadId: string, until: string}}
         */
        open(who, threadId, proof) {
            for (const [k, w] of windows) if (w.until <= now()) windows.delete(k);
            const t = String(threadId);
            const until = now() + OWNER_ACCESS_MS;
            windows.set(keyOf(who, t), { until, proof: { ...proof, threadId: t } });
            const ids = {
                threadId: t,
                by: who?.agent?.slug ?? null,
                credential: String(who?.credential ?? "open"),
                proof: proof.kind,
                ...(proof.msgId && { msgId: String(proof.msgId) }),
                ...(proof.grantId && { grantId: String(proof.grantId) }),
                until: new Date(until).toISOString(),
            };
            log(
                `[owner-access] ${ids.by ?? ids.credential} in ${t}: ${ids.proof}` +
                    `${ids.msgId ? ` ${ids.msgId}` : ""}${ids.grantId ? ` ${ids.grantId}` : ""} until ${ids.until}`,
            );
            try {
                onOpen(ids);
            } catch {
                /* the audit sink's own problem */
            }
            return { threadId: t, until: ids.until };
        },
    };
}
