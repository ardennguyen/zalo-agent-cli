/**
 * One account's storage for the fleet controller (`GET /accounts/<ownId>/usage`): from its running daemon, over the
 * daemon's channel, which has the database open and the key in memory; from a child of this CLI (`db usage`, no Zalo
 * login) when no daemon answers, or when it is too old to know the request.
 *
 * With the dkey layer the data key opens only after a Zalo login, so a child cannot read the database. That gets a code
 * of its own, not USAGE_FAILED: `DATA_LOCKED` for a stopped account (a start opens its data), `DAEMON_TOO_OLD` for a
 * running one whose daemon has to be restarted to answer.
 */
import { readCliReply } from "./fleet-controller.js";

/** The channel path a daemon answers its usage on. */
export const USAGE_ROUTE = "/usage";
/** How long a daemon may take: `mediaDays` looks at every stored file. */
export const USAGE_TIMEOUT_MS = 120_000;

/**
 * @param {object} args
 * @param {(ownId: string, path: string, params: object, o: {timeoutMs: number}) => Promise<object|null>} args.relay -
 *   the account's daemon channel (./daemon-channel.js callViaDaemon)
 * @param {(args: string[]) => Promise<{code: number, stdout: string, stderr: string}>} args.runCli
 * @param {(ownId: string) => boolean} args.isRunning
 * @returns {(ownId: string, o?: {mediaDays?: boolean}) => Promise<object>} throws with `status` and `code` when the
 *   data is locked, else a plain error
 */
export function createAccountUsage({ relay, runCli, isRunning }) {
    return async (ownId, { mediaDays = false } = {}) => {
        const live = await relay(ownId, USAGE_ROUTE, { mediaDays }, { timeoutMs: USAGE_TIMEOUT_MS });
        if (live?.ok && live.account?.usage) return live.account;
        if (live && !live.ok && !live.tooOld && !live.unanswered) throw new Error(live.error ?? "the daemon refused");
        const r = await runCli(["--json", "--account", ownId, "db", "usage", ...(mediaDays ? ["--media-days"] : [])]);
        const { reply, reason } = readCliReply(r);
        if (r.code === 0 && reply?.usage) return reply;
        if (reply?.code === "LOCKED") {
            if (live?.tooOld)
                throw Object.assign(new Error("the account's daemon is too old to say its storage: restart it"), {
                    status: 409,
                    code: "DAEMON_TOO_OLD",
                });
            if (!isRunning(ownId))
                throw Object.assign(
                    new Error(
                        "the account is stopped and its data opens only after a Zalo login (the dkey layer): start it",
                    ),
                    { status: 409, code: "DATA_LOCKED" },
                );
            throw new Error("the account runs but its daemon did not answer");
        }
        throw new Error(reason);
    };
}
