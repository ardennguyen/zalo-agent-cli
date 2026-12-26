/**
 * Input-validation logic paths that resolve *before* any network call.
 *
 * The commands run in the in-process CLI worker (tests/helpers/cli-fast.js `checkCli`): a case whose check fails
 * there is re-run as a real child process, and only that result can fail the test. The exit-code test below
 * spawns for real every time, as the smoke check that the worker and a real process agree.
 *
 * Each of these guards sits ahead of `getApi()` in its action handler, so
 * they are fully testable offline against a throwaway HOME. Together they
 * are the CLI's whole "reject bad input early" surface.
 *
 * Two behaviors are pinned down here as characterization tests — marked
 * inline — because they are surprising and a change to either should be a
 * deliberate decision rather than an accident:
 *   · API/validation failures exit 0, not 1.
 *   · `--json` mode still prints the human `✗` line on failure.
 */

import { SANDBOX_HOME } from "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCli, errorLineOf } from "../helpers/cli.js";
import { checkCli } from "../helpers/cli-fast.js";

// Per-spawn timeout: ZALO_TEST_CLI_TIMEOUT_MS when set (a loaded box), 30 s otherwise.
const opts = { home: SANDBOX_HOME, timeout: Number(process.env.ZALO_TEST_CLI_TIMEOUT_MS) || 30_000 };
const TID = "1234567890123456789";

describe("bank resolution guards", () => {
    it("refuses an unknown bank name, a BIN not in the table, and (send-qr-transfer) before generating anything", async () => {
        const rows = [
            ["msg", "send-bank", "notabank"],
            ["msg", "send-bank", "123456"],
            ["msg", "send-qr-transfer", "nope"],
        ];
        const failed = [];
        for (const [group, cmd, bank] of rows) {
            const label = `${cmd} -b ${bank}`;
            await checkCli([group, cmd, TID, "12345", "-b", bank], opts, ({ all }) => {
                assert.match(all, new RegExp(`Unknown bank: '${bank}'`));
            }).catch((e) => failed.push(`${label}: ${e.message.split("\n")[0]}`));
        }
        assert.deepEqual(failed, [], `${failed.length} bank refusal(s) wrong:\n${failed.join("\n")}`);
    });

    it("a valid bank gets past resolution and only then hits the missing session", async () => {
        await checkCli(["msg", "send-bank", TID, "12345", "-b", "ocb"], opts, ({ all }) => {
            assert.doesNotMatch(all, /Unknown bank/);
            assert.match(all, /Bank: OCB \(BIN 970448\)/);
            assert.match(all, /Not logged in/);
        });
    });

    it("--bank is mandatory for send-bank (commander exits non-zero)", async () => {
        await checkCli(["msg", "send-bank", TID, "12345"], opts, (r) => {
            assert.notEqual(r.code, 0);
            assert.match(r.all, /required option .*--bank/i);
        });
    });

    it("--bank is mandatory for send-qr-transfer", async () => {
        await checkCli(["msg", "send-qr-transfer", TID, "12345"], opts, (r) => {
            assert.notEqual(r.code, 0);
        });
    });
});

describe("VietQR content-length guard", () => {
    it("rejects transfer content longer than 50 characters", async () => {
        const long = "x".repeat(51);
        await checkCli(["msg", "send-qr-transfer", TID, "12345", "-b", "ocb", "-m", long], opts, ({ all }) => {
            assert.match(all, /Content too long \(51 chars\)\. VietQR max is 50\./);
        });
    });

    it("accepts content of exactly 50 characters", async () => {
        const exact = "x".repeat(50);
        await checkCli(["msg", "send-qr-transfer", TID, "12345", "-b", "ocb", "-m", exact], opts, ({ all }) => {
            assert.doesNotMatch(all, /Content too long/);
        });
    });

    it("reports the actual length so the user knows how much to trim", async () => {
        await checkCli(["msg", "send-qr-transfer", TID, "1", "-b", "ocb", "-m", "y".repeat(73)], opts, ({ all }) => {
            assert.match(all, /73 chars/);
        });
    });
});

describe("msg undo requires a cliMsgId", () => {
    it("refuses without --cli-msg-id when the cache cannot supply one, and says where to get one", async () => {
        // The sandboxed cache is empty, so the lookup `msg undo` now shares
        // with `msg delete` finds nothing and the guard still fires.
        await checkCli(["msg", "undo", "9999", TID, "--yes"], opts, ({ all }) => {
            assert.match(all, /cliMsgId is required to recall a message/);
            assert.match(all, /not in the local cache/);
            assert.match(all, /listen --json/);
            // `send --json` is no longer offered: the previous engine never returns the
            // clientId it stamped, so the value send printed was a second
            // Date.now() that matched only by luck.
            assert.doesNotMatch(all, /send --json/);
        });
    });

    it("gets past the guard when --cli-msg-id is supplied", async () => {
        await checkCli(["msg", "undo", "9999", TID, "-c", "1700000000000", "--yes"], opts, ({ all }) => {
            assert.doesNotMatch(all, /cliMsgId is required/);
            assert.match(all, /Not logged in/);
        });
    });
});

describe("conv read needs a message to anchor the seen event on", () => {
    // `sendSeenEvent(messages, type)` takes a message DESCRIPTOR. `conv read`
    // used to pass the bare threadId string: truthy, so the previous engine wrapped it in an
    // array, read `.uidFrom` off a string (undefined), compared
    // `undefined !== undefined` so did NOT throw, and dropped every id field in
    // JSON.stringify. The request reached Zalo as
    // {"data":[{"st":-1,"at":0,"cmd":-1,"ts":-1}]} with the thread id nowhere in
    // it. The command reported success and had never marked anything as read.
    //
    // Zalo marks a MESSAGE seen, not a thread, so a cold cache genuinely has
    // nothing to anchor on — and per AGENTS.md the cache is written by `listen`
    // and `sync` only. The command must say that rather than appear to work.

    it("refuses on a cold cache instead of reporting success", async () => {
        await checkCli(["conv", "read", "1234567890123456789"], opts, (r) => {
            assert.notEqual(r.code, 0, "must not exit 0 when it cannot mark anything");
            assert.doesNotMatch(r.all, /Marked as read/i, "must never claim success it did not achieve");
        });
    });

    it("exits before any network contact", async () => {
        await checkCli(["conv", "read", "1234567890123456789"], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /No active account/i);
            assert.doesNotMatch(r.all, /seen|seenv2/i, "must not reach the API without an account");
        });
    });

    // NOT COVERED OFFLINE: the cold-cache branch itself. Reaching it needs an
    // authenticated account, so the sandbox exits one step earlier at "No active
    // account". The message it prints there — naming `listen` and `sync` as the
    // only cache writers, deliberately NOT `msg history`, which was measured
    // returning nothing for a same-day group message and is not a writer — is
    // verifiable only against a live session. Left to the live suite rather than
    // asserted here with a fixture that would prove nothing.
});

describe("conv auto-delete TTL guard", () => {
    for (const bad of ["3d", "forever", "0", "", "1D"]) {
        it(`rejects TTL ${JSON.stringify(bad)} and lists the valid values`, async () => {
            await checkCli(["conv", "auto-delete", TID, bad], opts, ({ all }) => {
                assert.match(all, /Invalid TTL/);
                assert.match(all, /Valid: off, 1h, 1d, 7d, 14d/);
            });
        });
    }

    for (const good of ["off", "1h", "1d", "7d", "14d"]) {
        it(`accepts TTL ${good} and proceeds to the API call`, async () => {
            await checkCli(["conv", "auto-delete", TID, good], opts, ({ all }) => {
                assert.doesNotMatch(all, /Invalid TTL/);
            });
        });
    }
});

describe("commander-level argument requirements", () => {
    const missingArgs = [
        ["msg", "send", TID],
        ["msg", "react", "1", TID],
        ["group", "create", "name-only"],
        ["group", "rename", "gid"],
        ["friend", "alias", "uid"],
        ["conv", "auto-delete", TID],
        ["catalog", "add-product", "cid", "name", "100"],
        ["reminder", "create", TID],
    ];

    for (const args of missingArgs) {
        it(`\`${args.join(" ")}\` exits non-zero on a missing argument`, async () => {
            await checkCli(args, opts, (r) => {
                assert.notEqual(r.code, 0, `expected a parse error, got: ${r.all.slice(0, 200)}`);
            });
        });
    }

    it("msg send-video requires --thumb", async () => {
        await checkCli(["msg", "send-video", TID, "https://example.com/v.mp4"], opts, (r) => {
            assert.notEqual(r.code, 0);
            assert.match(r.all, /--thumb/);
        });
    });
});

describe("no-active-account guards", () => {
    it("conv recent exits 1 with a friendly login pointer", async () => {
        await checkCli(["conv", "recent"], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /No active account\. Please login first\./);
            assert.doesNotMatch(r.all, /at Command\./, "must not leak a stack trace");
        });
    });

    // REGRESSION GUARD — this used to print a raw Node stack trace.
    //
    // `msg history` called `const api = getApi()` ABOVE its
    // `getActive()` / "No active account" guard, on a line outside any
    // try/catch. With no session the guard was unreachable: getApi() threw,
    // the rejection went unhandled, and the user saw a stack trace. Fixed by
    // moving the guard first and wrapping getApi() — matching `conv recent`.
    it("msg history exits 1 with a friendly login pointer, not a stack trace", async () => {
        await checkCli(["msg", "history", TID], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /No active account\. Please login first\./);
            assert.doesNotMatch(r.all, /at getApi|at Command\./, "must not leak a stack trace");
        });
    });

    it("commands that only need the API report 'Not logged in'", async () => {
        for (const args of [["whoami"], ["friend", "list"], ["group", "list"], ["conv", "pinned"]]) {
            await checkCli(args, opts, ({ all }) => {
                assert.match(all, /Not logged in\. Run: zalo-agent login/, `\`${args.join(" ")}\` should say so`);
            });
        }
    });
});

describe("logout on a clean machine", () => {
    it("succeeds, and never claims credentials were kept", async () => {
        await checkCli(["logout", "--yes"], opts, ({ all }) => {
            assert.match(all, /Logged out/);
            // `logout` deletes the saved credentials since 2026-09-30: with them
            // kept, the next command logged straight back in (measured live).
            // Red if it goes back to "credentials kept — will auto-login".
            assert.doesNotMatch(all, /credentials kept|will auto-login/);
        });
    });

    it("--purge with nothing to purge still reports success rather than throwing", async () => {
        await checkCli(["logout", "--purge", "--yes"], opts, (r) => {
            assert.equal(r.code, 0);
            assert.doesNotMatch(r.all, /Error|stack/i);
        });
    });
});

// ---------------------------------------------------------------------------
// The --json stdout contract.
//
// REGRESSION GUARD. `--json` used to be unusable with `jq` on any failure:
// error() wrote `  ✗ <msg>` to stdout regardless of mode, and commands that
// call success() after output() (msg send --react) appended a human line
// AFTER the JSON. Both are fixed; stdout now carries exactly one JSON value
// and human chatter goes to stderr.
// ---------------------------------------------------------------------------

describe("--json stdout contract", () => {
    it("a failure is emitted as JSON on stdout, not a ✗ line", async () => {
        await checkCli(["--json", "msg", "send-bank", TID, "1", "-b", "notabank"], opts, (r) => {
            const parsed = JSON.parse(r.stdout.trim()); // must not throw
            assert.equal(parsed.error, "Unknown bank: 'notabank'");
            assert.equal(errorLineOf(r.stdout), null, "no ✗ line should reach stdout");
        });
    });

    it("a success is a single parseable JSON value with nothing appended", async () => {
        await checkCli(["--json", "status"], opts, (r) => {
            assert.doesNotThrow(() => JSON.parse(r.stdout.trim()));
        });
    });

    it("every human marker is kept off stdout in --json mode", async () => {
        for (const args of [
            ["--json", "status"],
            ["--json", "msg", "send-bank", TID, "1", "-b", "notabank"],
            ["--json", "whoami"],
            ["--json", "logout", "--yes"],
        ]) {
            await checkCli(args, opts, (r) => {
                assert.doesNotMatch(r.stdout, /[✓✗●⚠]/, `\`${args.join(" ")}\` leaked a human marker to stdout`);
                assert.doesNotMatch(r.stdout, /unofficial Zalo APIs/, `\`${args.join(" ")}\` leaked the disclaimer`);
            });
        }
    });

    it("stdout stays parseable across a range of failing commands", async () => {
        for (const args of [
            ["--json", "msg", "send-qr-transfer", TID, "1", "-b", "nope"],
            ["--json", "conv", "auto-delete", TID, "3d"],
            ["--json", "msg", "undo", "9999", TID, "--yes"],
            ["--json", "whoami"],
        ]) {
            await checkCli(args, opts, (r) => {
                const parsed = JSON.parse(r.stdout.trim()); // must not throw
                assert.equal(typeof parsed.error, "string", `\`${args.join(" ")}\` should carry an .error string`);
            });
        }
    });

    it("human mode is unchanged — still a ✗ line, still no JSON", async () => {
        await checkCli(["msg", "send-bank", TID, "1", "-b", "notabank"], opts, (r) => {
            assert.equal(errorLineOf(r.stdout), "Unknown bank: 'notabank'");
            assert.throws(() => JSON.parse(r.stdout.trim()));
        });
    });

    // Until 3.0.0 this exited 0 (pinned here as a characterization test): a script could not tell from `$?`
    // that nothing was sent. error() now sets exit code 1 (src/utils/output.js), in both modes.
    // Real child processes, not the worker: the process exit code is the point.
    it("a validation failure exits 1, in both modes", async () => {
        const human = await runCli(["msg", "send-bank", TID, "1", "-b", "notabank"], opts);
        assert.equal(human.code, 1, human.all);
        const json = await runCli(["--json", "msg", "send-bank", TID, "1", "-b", "notabank"], opts);
        assert.equal(json.code, 1, json.all);
        assert.equal(JSON.parse(json.stdout).error, "Unknown bank: 'notabank'");
    });
});

describe("sync-mobile — offline surface", () => {
    // The default path restores message history using transfer-sync-v2.
    // Everything that does NOT need a session is checked here instead, for free.

    it("registers --force with a descriptive help entry", async () => {
        await checkCli(["sync-mobile", "--help"], opts, ({ stdout }) => {
            assert.match(stdout, /-F, --force/);
            assert.match(stdout, /already synced/i, "--force should explain the shortcut it skips");
        });
    });

    it("rejects an unknown flag rather than silently ignoring it", async () => {
        await checkCli(["sync-mobile", "--not-a-flag"], opts, (r) => {
            assert.notEqual(r.code, 0);
            assert.match(r.all, /unknown option/i);
        });
    });

    it("registers --days and documents that the default is full history", async () => {
        await checkCli(["sync-mobile", "--help"], opts, ({ stdout }) => {
            assert.match(stdout, /-d, --days/);
            // \s+ not a space: commander hard-wraps help at the terminal width, so
            // "full history" can straddle a line break. The assertion is about the
            // text being present, not about where the wrap lands.
            assert.match(stdout, /full\s+history/i, "--days must state the default window it narrows");
        });
    });

    it("--days now works without a flag, because the restore is the default", async () => {
        // It used to exit 1 telling you to add --transfer. A default that makes
        // a third of the command's own flags an error was the wrong default;
        // --days reaching the restore is the whole point of the inversion.
        await checkCli(["sync-mobile", "--days", "7"], opts, (r) => {
            assert.doesNotMatch(r.all, /--days only applies/i, "the old refusal must be gone");
            assert.doesNotMatch(r.all, /--transfer --days 7/, "must not hand back a corrected command");
        });
    });

    it("refuses --days alongside --socket, which switches the restore off", async () => {
        // The window is a field of the cmd 590 query only the restore sends, so
        // asking for the socket probe AND a window is a contradiction. This is
        // the same guard as before, pointed at the flag that now turns it off.
        await checkCli(["sync-mobile", "--socket", "--days", "7"], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /--days shapes the phone-backed restore/i);
            assert.match(r.all, /Drop --socket/, "should say which flag to remove");
        });
    });

    it("keeps --transfer working as a no-op so existing scripts do not break", async () => {
        await checkCli(["sync-mobile", "--help"], opts, ({ stdout }) => {
            assert.match(stdout, /-t, --transfer/, "the flag must still be accepted");
            assert.match(stdout, /Accepted and ignored/i, "and must say it is now the default");
        });
    });

    it("rejects a --days value that is not a whole number of days >= 1", async () => {
        for (const bad of ["0", "-3", "1.5", "week"]) {
            await checkCli(["sync-mobile", "--transfer", "--days", bad], opts, (r) => {
                assert.notEqual(r.code, 0, `--days ${bad} must not be accepted`);
                assert.match(r.all, /whole number/i, `--days ${bad} should fail on the value, not later`);
            });
        }
    });

    it("exits 1 with a login pointer when there is no account — before any network contact", async () => {
        await checkCli(["sync-mobile"], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /No active account\. Please login first\./);
            assert.doesNotMatch(r.all, /Waiting for sync data|pullMobileMsg/, "must not reach any sync path");
        });
    });

    it("no longer offers the retired --legacy flag", async () => {
        await checkCli(["sync-mobile", "--help"], opts, ({ stdout }) => {
            assert.doesNotMatch(stdout, /--legacy/);
        });
    });

    it("no longer advertises the retry loop that used to spam the phone", async () => {
        await checkCli(["sync-mobile", "--help"], opts, ({ stdout }) => {
            assert.doesNotMatch(stdout, /--interval/, "the repeating poll is gone, so its flag must be too");
        });
    });

    it("rejects --legacy as an unknown option", async () => {
        await checkCli(["sync-mobile", "--legacy"], opts, (r) => {
            assert.equal(r.code, 1);
            assert.match(r.all, /unknown option/i);
        });
    });
});

describe("msg send --quote guards", () => {
    it("refuses a msgId that is not cached, before any network contact", async () => {
        // `--quote` is a cache lookup, not an argument transform: cliMsgId and
        // the property blob exist nowhere else. With no account there is no
        // cache, so every id is uncached.
        await checkCli(["msg", "send", TID, "hi", "--quote", "8314033169851"], opts, (r) => {
            assert.match(r.all, /8314033169851 is not in the local cache/);
            assert.match(r.all, /msg history/, "should name the command that fills the cache");
            assert.doesNotMatch(r.all, /Not logged in/, "must resolve before getApi()");
        });
    });

    it("takes a value rather than swallowing the next flag", async () => {
        await checkCli(["msg", "send", TID, "hi", "--quote", "123", "-t", "1"], opts, (r) => {
            assert.match(r.all, /123 is not in the local cache/);
        });
    });

    it("errors when --quote is given no value", async () => {
        await checkCli(["msg", "send", TID, "hi", "--quote"], opts, (r) => {
            assert.notEqual(r.code, 0);
            assert.match(r.all, /argument missing/i);
        });
    });
});

describe("msg send mention guards", () => {
    it("warns that mentions are dropped outside a group", async () => {
        // The session drops mentions in a 1-1 conversation, so a `-t 0` send would
        // otherwise arrive with the names as plain text and nobody tagged.
        await checkCli(["msg", "send", TID, "hello @[-1]", "-t", "0"], opts, (r) => {
            assert.match(r.all, /Mentions only apply to group messages/);
        });
    });

    it("does not warn when there is nothing to mention", async () => {
        await checkCli(["msg", "send", TID, "hello", "-t", "0"], opts, (r) => {
            assert.doesNotMatch(r.all, /Mentions only apply/);
        });
    });

    it("documents the @[userId] token on --mention", async () => {
        await checkCli(["msg", "send", "--help"], opts, ({ stdout }) => {
            assert.match(stdout, /@\[userId\]/, "the safe form must be discoverable from --help");
        });
    });
});

describe("msg send mention name resolution", () => {
    it("degrades to the uid when the name lookup cannot run", async () => {
        // An uncached uid in a group send triggers one getGroupMembersInfo
        // call. With no session that throws — it must fall back to the uid
        // rather than take the command down before sendMessage is reached.
        await checkCli(["msg", "send", TID, "cc @[1000000000000000001]", "-t", "1"], opts, (r) => {
            assert.match(r.all, /Not logged in/, "should fail at the send, not at the name lookup");
            assert.doesNotMatch(r.all, /getGroupMembersInfo|profiles/, "the lookup failure must stay internal");
        });
    });

    it("needs no lookup for @All", async () => {
        await checkCli(["msg", "send", TID, "@[-1] hi", "-t", "1"], opts, (r) => {
            assert.match(r.all, /Not logged in/);
            assert.doesNotMatch(r.all, /Mentions only apply/, "-t 1 is a group; no warning");
        });
    });
});

describe("mcp start --auth", () => {
    it("refuses an empty token before logging in, instead of serving with no authentication", async () => {
        // An unset variable in a unit file arrives as exactly this: `--auth ""`.
        await checkCli(["mcp", "start", "--http", "8765", "--auth", ""], opts, (r) => {
            assert.equal(r.code, 1);
            // Red if the empty token is taken as "no auth" again, or checked only after the login.
            assert.match(r.all, /--auth was given an empty token/);
            assert.doesNotMatch(r.all, /Auto-login failed/, "refused before anything logs in");
        });
    });
});

describe("mcp start --config", () => {
    it("refuses a config file it cannot read, before logging in, instead of watching every thread", async () => {
        await checkCli(["mcp", "start", "--config", "no-such-dir/mcp-config.json"], opts, (r) => {
            assert.equal(r.code, 1);
            // Red if a missing --config falls back to the defaults again.
            assert.match(r.all, /Refusing to start: cannot read the config file/);
            assert.doesNotMatch(r.all, /Auto-login failed/, "refused before anything logs in");
        });
    });
});

describe("mcp start --cert / --key (HTTPS)", () => {
    it("refuses a half or unreadable --cert/--key pair, or one without --http, before logging in", async () => {
        const rows = [
            [["--http", "8765", "--cert", "cert.pem"], /--cert and --key must both be provided/],
            [["--http", "8765", "--key", "key.pem"], /--cert and --key must both be provided/],
            [["--cert", "cert.pem", "--key", "key.pem"], /--cert and --key require --http <port>/],
            [
                ["--http", "8765", "--cert", "no-such-dir/cert.pem", "--key", "no-such-dir/key.pem"],
                /cannot read the TLS certificate file/,
            ],
        ];
        const failed = [];
        for (const [flags, message] of rows) {
            await checkCli(["mcp", "start", ...flags], opts, (r) => {
                assert.equal(r.code, 1);
                assert.match(r.all, message);
                assert.doesNotMatch(
                    r.all,
                    /Account selection failed|Auto-login failed/,
                    "refused before anything logs in",
                );
            }).catch((e) => failed.push(`${flags.join(" ")}: ${e.message.split("\n")[0]}`));
        }
        assert.deepEqual(failed, [], `${failed.length} --cert/--key case(s) wrong:\n${failed.join("\n")}`);
    });
});

describe("--webhook-secret", () => {
    it("is a real option of both listen and mcp start (it was documented long before it existed)", async () => {
        for (const args of [
            ["listen", "--help"],
            ["mcp", "start", "--help"],
        ]) {
            await checkCli(args, opts, ({ stdout }) => {
                assert.match(stdout, /--webhook-secret <secret>/, `${args.join(" ")} must offer --webhook-secret`);
            });
        }
    });

    it("an empty secret is refused before anything logs in, on both commands", async () => {
        // An unset shell variable arrives as exactly this. Red if empty falls back to "unsigned".
        for (const args of [
            ["listen", "--webhook", "https://example.invalid/hook", "--webhook-secret", ""],
            ["mcp", "start", "--webhook", "https://example.invalid/hook", "--webhook-secret", ""],
        ]) {
            await checkCli(args, opts, (r) => {
                assert.equal(r.code, 1, args.join(" "));
                assert.match(r.all, /--webhook-secret was given an empty secret/);
                assert.doesNotMatch(r.all, /No active account|Auto-login failed/, "refused before account or login");
            });
        }
    });
});
