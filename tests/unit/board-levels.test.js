/**
 * A conversation's board (reminders, notes, polls), action by action (owner, 2026-12-18: "Read and reply" includes
 * notes, polls and reminders; the actions that change or delete need more; reminders are for DMs and groups). Each
 * action's level is one table (BOARD_ACTION_NEEDS, src/mcp/routed-threads.js): this checks that table against the
 * tools' own action lists, and the access decision a `reply` caller gets for each action, in a DM and in a group.
 */
import { SANDBOX_CONFIG_DIR, assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { levelAllows } from "../../src/core/access.js";
import { BOARD_ACTION_NEEDS, accessRefusal, toolNeed } from "../../src/mcp/routed-threads.js";
import { tool } from "./support/mcp-send-harness.js";

before(() => {
    assertSandboxed(CONFIG_DIR, SANDBOX_CONFIG_DIR);
});

const { tools } = tool();
/** The `action` enum a registered tool takes. */
const actionsOf = (name) => tools.get(name).meta.inputSchema.shape.action.options;

const DM = "1000000001";
const GROUP = "2000000002";

/** A caller at `level` everywhere, recording the conversations and needs it was asked about. */
function callerAt(level) {
    const asked = [];
    return {
        asked,
        check: (threadId, need) => {
            asked.push([threadId, need]);
            return levelAllows(level, need)
                ? { ok: true }
                : { ok: false, code: "CALLER_LEVEL", message: `needs ${need}, the caller is ${level}` };
        },
    };
}
const look = { messageThread: () => null, pollThreads: () => [GROUP], reminderThreads: () => [DM] };

describe("the board tools' levels", () => {
    it("names every action of zalo_reminder, zalo_note and zalo_poll, and nothing else", () => {
        for (const name of ["zalo_reminder", "zalo_note", "zalo_poll"]) {
            assert.deepEqual(
                Object.keys(BOARD_ACTION_NEEDS[name]).sort(),
                [...actionsOf(name)].sort(),
                `${name}: the table and the tool's actions differ`,
            );
        }
    });

    it("reads at read, adds at reply, changes and removes at full", () => {
        const expected = {
            zalo_reminder: {
                list: "read",
                info: "read",
                responses: "read",
                create: "reply",
                edit: "full",
                remove: "full",
            },
            zalo_note: {
                list: "read",
                create: "reply",
                edit: "full",
                pin_message: "full",
                unpin_message: "full",
                pin_top: "full",
                star: "full",
                unstar: "full",
            },
            zalo_poll: {
                info: "read",
                create: "reply",
                vote: "reply",
                unvote: "reply",
                add_options: "reply",
                share: "reply",
                lock: "full",
            },
        };
        for (const [name, actions] of Object.entries(expected))
            for (const [action, need] of Object.entries(actions))
                assert.equal(toolNeed(name, { action }), need, `${name} ${action}`);
    });

    it("needs full for an action the table does not know, and for no action at all", () => {
        assert.equal(toolNeed("zalo_poll", { action: "delete" }), "full");
        assert.equal(toolNeed("zalo_reminder", { action: "toString" }), "full");
        assert.equal(toolNeed("zalo_note", {}), "full");
    });

    it("leaves the other action tools as they were", () => {
        assert.equal(toolNeed("zalo_group", { action: "info" }), "read");
        assert.equal(toolNeed("zalo_group", { action: "create" }), "full");
        assert.equal(toolNeed("zalo_auto_reply", { action: "update" }), "full");
        assert.equal(toolNeed("zalo_conversation", { action: "typing" }), "reply");
    });
});

describe("a reply caller on the board", () => {
    it("creates a reminder in a DM and in a group, and is refused editing or removing one", () => {
        for (const threadId of [DM, GROUP]) {
            const c = callerAt("reply");
            assert.equal(
                accessRefusal("zalo_reminder", { action: "create", threadId, title: "x" }, { ...c, look }),
                null,
            );
            assert.deepEqual(c.asked, [[threadId, "reply"]]);
            for (const action of ["edit", "remove"]) {
                const refusal = accessRefusal(
                    "zalo_reminder",
                    { action, threadId, reminderId: "301" },
                    { ...callerAt("reply"), look },
                );
                assert.match(refusal ?? "", /^CALLER_LEVEL: needs full/, `${action} in ${threadId}`);
            }
        }
    });

    it("reads a reminder's responses by the conversation the cache knows for it", () => {
        const c = callerAt("read");
        assert.equal(accessRefusal("zalo_reminder", { action: "responses", reminderId: "301" }, { ...c, look }), null);
        assert.deepEqual(c.asked, [[DM, "read"]]);
    });

    it("creates, votes, unvotes, adds options to and shares a poll, and is refused locking it", () => {
        const args = {
            create: { groupId: GROUP, question: "q", options: ["a", "b"] },
            vote: { pollId: 7, optionIds: [1] },
            unvote: { pollId: 7 },
            add_options: { pollId: 7, options: ["c"] },
            share: { pollId: 7 },
        };
        for (const [action, a] of Object.entries(args))
            assert.equal(
                accessRefusal("zalo_poll", { action, ...a }, { ...callerAt("reply"), look }),
                null,
                `poll ${action}`,
            );
        assert.match(
            accessRefusal("zalo_poll", { action: "lock", pollId: 7 }, { ...callerAt("reply"), look }) ?? "",
            /^CALLER_LEVEL: needs full/,
        );
    });

    it("creates a note, and is refused editing one or pinning a message", () => {
        assert.equal(
            accessRefusal(
                "zalo_note",
                { action: "create", groupId: GROUP, title: "t" },
                { ...callerAt("reply"), look },
            ),
            null,
        );
        for (const [action, a] of [
            ["edit", { groupId: GROUP, noteId: "5", title: "t" }],
            ["pin_message", { groupId: GROUP, msgId: "9" }],
        ])
            assert.match(
                accessRefusal("zalo_note", { action, ...a }, { ...callerAt("reply"), look }) ?? "",
                /^CALLER_LEVEL: needs full/,
                action,
            );
    });

    it("a read caller is refused creating a reminder", () => {
        assert.match(
            accessRefusal(
                "zalo_reminder",
                { action: "create", threadId: DM, title: "x" },
                { ...callerAt("read"), look },
            ) ?? "",
            /^CALLER_LEVEL: needs reply/,
        );
    });
});
