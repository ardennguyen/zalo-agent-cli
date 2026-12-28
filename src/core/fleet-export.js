/**
 * "Export my data" for an account whose daemon is stopped: the export jobs of ./data-export.js, served by the fleet
 * controller. A running account's own server builds its exports and serves their links; a stopped one has no server, so
 * here the build is a child of this CLI (`db export --no-login`: the message database only, never a Zalo session) and
 * the file is handed out by the controller itself, behind its admin credential.
 *
 *     POST   /accounts/<ownId>/export {encryption, password?, confirm?}   202 with the job; 409 DAEMON_RUNNING while the
 *                                                       account runs (its own server exports it)
 *     GET    /accounts/<ownId>/export[/<jobId>]         the jobs, or one: `state`, and `download.path` once ready
 *     GET    /accounts/<ownId>/export/<jobId>/file      the file: byte ranges, deleted once it was downloaded whole
 *     DELETE /accounts/<ownId>/export/<jobId>           delete the file
 *
 * - **Hidden chats are always left out** (409 HIDDEN_NEEDS_SESSION when they are asked for): the PIN is checked against
 *   what Zalo gives a session. Which chats are hidden comes from the list the daemon kept; when none was ever kept,
 *   nothing is exported (503). The list is read again for every request: once it names a chat that the file was not
 *   built without, or cannot be read, the job is `revoked` and its file deleted.
 * - The file lives in the account's `exports/`, as a daemon's do, so a daemon that starts sweeps it (the job is then
 *   `revoked`, with the reason in `endedBecause`, and so is one that was being built); it is also deleted
 *   when it expires, when the account is signed out or removed, and by the next start of the controller.
 */
import { existsSync, rmSync } from "node:fs";
import { getAccountDbPath, getAccountDir } from "./credentials.js";
import { createExportApi, exportDir, sweepExportTemps } from "./data-export.js";
import { HiddenChats } from "./hidden-chats.js";
import { MEDIA_PATH_PREFIX, MediaLinks } from "./media-deliver.js";
import { handleMediaRequest } from "./media-route.js";

/** Why an export ended after a chat in it was hidden. */
export const HIDDEN_REASON = "a chat was hidden after this export was made: export it again";
/** Why an export ended whose hidden chats cannot be checked any more. */
export const HIDDEN_UNKNOWN_REASON = "which chats are hidden cannot be read any more, so the file is not handed out";

/** Why an export ended whose file the account's own server deleted, or whose build it overtook. */
export const STARTED_REASON = "the account was started, which deletes its export files: export it again";

/**
 * @param {object} args
 * @param {(args: string[], o: {input?: string, env?: object}) => Promise<{code: number, stdout: string, stderr: string}>} args.runCli
 *   run this CLI as a child, `input` on its standard input
 * @param {(ownId: string) => boolean} args.isRunning - whether the account's daemon runs
 * @param {string[]} [args.trustedProxies] - whose `X-Forwarded-Proto` counts (a password is taken over https only)
 * @param {number} [args.ttlMs] - how long a file waits for its download
 * @param {(line: string) => void} [args.log]
 * @returns {{handle: (ownId: string, rest: string, req: object, res: object, ctx: {who: string, ip: string}) =>
 *   Promise<void>, revoke: (ownId: string, reason: string) => void, sweep: (ownIds: string[]) => void,
 *   idle: () => Promise<void>}}
 */
export function createFleetExports({ runCli, isRunning, trustedProxies = [], ttlMs, log = () => {} }) {
    // The links hold the files' lifetime (expiry, whole downloads, revocation); their tokens never leave this process.
    const links = new MediaLinks().configure({
        localBaseUrl: "http://127.0.0.1",
        linkAuth: "capability",
        rateLimit: 600,
        trustedProxies,
        ttlMs,
        log,
    });
    const apis = new Map(); // ownId -> its export jobs

    const send = (res, code, body) => {
        res.status(code).set({ "Cache-Control": "no-store" }).json(body);
    };

    const build = async (ownId, { out, encryption, password, excludeThreadIds }) => {
        const secret = encryption === "password";
        const r = await runCli(
            [
                "--json",
                "--account",
                ownId,
                "db",
                "export",
                "--no-login",
                "--out",
                out,
                ...(secret ? ["--password-stdin"] : ["--plaintext", "--yes"]),
            ],
            // What the job was accepted with (src/commands/db.js exportJob): the chats it leaves out, the ones every
            // later check goes by, and the password with every character as it was typed. The child reads no list of its
            // own: a chat shown and hidden again meanwhile would be in the file and pass as left out.
            {
                input: JSON.stringify({ hiddenIds: excludeThreadIds, ...(secret ? { password } : {}) }),
                env: { ...process.env, ZALO_EXPORT_JOB: "1" },
            },
        );
        let reply = null;
        try {
            reply = JSON.parse(String(r.stdout).trim());
        } catch {
            /* it ended on its own error */
        }
        const overtaken = isRunning(ownId);
        if (overtaken || r.code !== 0 || !Number.isFinite(reply?.bytes) || !existsSync(out)) {
            // A child that was killed leaves its decrypted working copy: shred it now, not at the next export.
            sweepExportTemps(getAccountDir(ownId));
            rmSync(out, { force: true });
            // It was stopped when the export began. A server that starts empties the exports folder, and what is hidden
            // is its to say from then on: also a file that was finished just after that start is not handed out.
            if (overtaken) throw Object.assign(new Error("the account was started"), { endedBecause: STARTED_REASON });
            const why = reply?.error ?? String(r.stderr ?? "").trim();
            throw new Error(why.slice(-500) || `the export ended with exit code ${r.code}`);
        }
        return { ...reply, hiddenChats: reply.hiddenChats ?? "none" };
    };

    const apiOf = (ownId) => {
        let api = apis.get(ownId);
        if (!api) {
            const accountDir = getAccountDir(ownId);
            api = createExportApi({
                ownId,
                accountDir,
                dbFile: getAccountDbPath(ownId),
                // Read again for each export: the daemon may have run, and changed it, since the last one.
                loadHidden: async () => new HiddenChats({ accountId: ownId, stateDir: accountDir }),
                links,
                trustedProxies,
                build: (o) => build(ownId, o),
                jobPath: (jobId) => `/zalo/admin/accounts/${ownId}/export/${jobId}`,
                download: (job) => ({
                    path: `/zalo/admin/accounts/${ownId}/export/${job.id}/file`,
                    expiresAt: new Date(job.link.expiresAt).toISOString(),
                    auth: "admin",
                    fileName: job.fileName,
                }),
                log,
            });
            apis.set(ownId, api);
        }
        return api;
    };

    /** End the ready jobs whose file is gone: only a start of the account's own server deletes it behind our back. */
    const endSwept = (api) => {
        for (const job of api?.jobs.values() ?? [])
            if (job.state === "ready" && !existsSync(job.file))
                links.revokeWhere((l) => l.token === job.link.token, STARTED_REASON);
    };

    /** End the ready jobs whose file may hold a chat that is hidden by now. */
    const endHidden = (ownId, api) => {
        const ready = [...(api?.jobs.values() ?? [])].filter((job) => job.state === "ready");
        if (!ready.length) return;
        // A command can change the list without a daemon, so it is read from disk each time.
        const now = new HiddenChats({ accountId: ownId, stateDir: getAccountDir(ownId) });
        for (const job of ready) {
            const reason = !now.known
                ? HIDDEN_UNKNOWN_REASON
                : [...now.ids].some((id) => !job.hiddenAtStart.has(id))
                  ? HIDDEN_REASON
                  : null;
            if (reason) links.revokeWhere((l) => l.token === job.link.token, reason);
        }
    };

    async function handle(ownId, rest, req, res, { who, ip }) {
        const m = /^\/export(?:\/([A-Za-z0-9-]+)(\/file)?)?$/.exec(rest);
        if (!m || m[1] === "hidden-access") return send(res, 404, { error: "not found", code: "NOT_FOUND" });
        const [, jobId, file] = m;
        const known = apis.get(ownId);
        endSwept(known);
        endHidden(ownId, known);
        if (file) {
            if (req.method !== "GET" && req.method !== "HEAD")
                return send(res, 405, { error: "GET only", code: "METHOD_NOT_ALLOWED" });
            const job = known?.jobs.get(jobId);
            if (!job) return send(res, 404, { error: "no such export job here", code: "EXPORT_NOT_FOUND" });
            if (job.state !== "ready" || !existsSync(job.file))
                return send(res, 410, { error: `this export has no file (${job.state})`, code: "EXPORT_GONE" });
            const { method, headers, socket } = req;
            await handleMediaRequest({ url: `${MEDIA_PATH_PREFIX}${job.link.token}`, method, headers, socket }, res, {
                links,
            });
            return;
        }
        if (req.method === "POST" && !jobId) {
            if (isRunning(ownId))
                return send(res, 409, {
                    error: `the account runs: its own server exports it (POST /zalo/admin/export/${ownId} there)`,
                    code: "DAEMON_RUNNING",
                });
            if (req.body?.includeHidden === true)
                return send(res, 409, {
                    error: "hidden chats need the PIN, which only a running account can check; nothing was exported",
                    code: "HIDDEN_NEEDS_SESSION",
                });
        } else if (!known) {
            if (req.method === "GET" && !jobId) return send(res, 200, { jobs: [] });
            return send(res, 404, { error: "no such export job here", code: "EXPORT_NOT_FOUND" });
        }
        return apiOf(ownId).handle(req, res, { who, ip, path: `/export/${ownId}${jobId ? `/${jobId}` : ""}` });
    }

    return {
        handle,
        /** End an account's exports and delete their files (it was signed out or removed). */
        revoke(ownId, reason) {
            links.revokeWhere((l) => l.accountId === String(ownId), reason);
            for (const job of apis.get(ownId)?.jobs.values() ?? [])
                if (job.state === "building") job.endedBecause = reason;
        },
        /** Delete what a controller that was killed left behind, for the accounts whose daemon is stopped. */
        sweep(ownIds) {
            for (const id of ownIds) {
                if (isRunning(id)) continue;
                rmSync(exportDir(getAccountDir(id)), { recursive: true, force: true });
                sweepExportTemps(getAccountDir(id));
            }
        },
        /** Wait for the exports being built (tests). */
        idle: async () => {
            for (const exports of apis.values()) await exports.idle();
        },
    };
}
