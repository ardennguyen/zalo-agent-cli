/**
 * Preload (`NODE_OPTIONS=--import=<this file>`) that puts every process of a run -- the fleet controller, the daemons it
 * starts and the commands it runs -- on the fake Zalo, so a test drives the real binary end to end.
 *
 *   ZALO_TEST_ZALO_STATE   a folder the processes share: `calls.log` (one JSON line per request) and one
 *                          `signed-out-<ownId>` file per account that signed out. Zalo refuses that login from then on.
 *   ZALO_TEST_ZALO_WS      the fake chat socket's address (tests/helpers/fake-zalo/socket.js, in the test's process)
 *
 * The account of a request is the one whose saved cookie the process logged in with (`offline-<ownId>`). It is refused
 * outside the offline test sandbox.
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installFakeZalo, serveOfficialLogout } from "../../unit/fake-zalo-session.js";

const state = process.env.ZALO_TEST_ZALO_STATE;
if (process.env.ZALO_SANDBOX_ACTIVE !== "1" || !state) throw new Error("fake-zalo child: only in the test sandbox");

let account = null;
const signedOut = () => join(state, `signed-out-${account}`);

const fake = installFakeZalo({
    wsUrls: [process.env.ZALO_TEST_ZALO_WS],
    extraLoginInfo: {
        get uid() {
            return account;
        },
    },
});
// First in line: it only looks, and never answers.
fake.rawRoute(
    (r) => {
        const own = /offline-([0-9]+)/.exec(r.headers.cookie ?? "")?.[1];
        if (own) account = own;
        appendFileSync(join(state, "calls.log"), `${JSON.stringify({ account, host: r.host, path: r.path })}\n`);
        if (r.host === "id.zalo.me" && r.path === "/account/logout") writeFileSync(signedOut(), "");
        return false;
    },
    () => null,
);
fake.rawRoute(
    (r) => r.path === "/api/login/getLoginInfo" && existsSync(signedOut()),
    () =>
        new Response(JSON.stringify({ error_code: 102, error_message: "the session has ended", data: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
        }),
);
serveOfficialLogout(fake);
